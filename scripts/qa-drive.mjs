#!/usr/bin/env node
// qa-drive — exploratory QA harness: loads the REPO ROOT as an unpacked
// extension into Playwright's bundled Chromium, seeds realistic state
// (settings / vocab / highlights / preview article), mocks every external
// dependency (Pinboard API + dictionary via context.route fixtures, AI
// providers via a real local HTTP server on 127.0.0.1), then walks the
// user-visible surfaces (options tabs, md-preview reader interactions,
// toolbar popup, pinboard.in site theme, the library vocab/notes page)
// taking screenshots and collecting console/pageerror evidence
// into $PBP_QA_REPORT_DIR/<label>/ (direct runs: per-worktree folder under ~/.local/share/pbp-qa-report) for human + AI review.
//
// Unlike zip-install-smoke.mjs (release gate: pass/fail) this is a REPORTER:
// surface-level breakage is recorded as a finding, not an exit code. Only
// tooling failures (launch, seed, no SW) exit non-zero. --check also fails
// when a surface reports a failed assertion or a page/console error.
//
// PREREQUISITES  (same as zip-install-smoke.mjs)
//   cd .qa-scan && npm install && npx playwright install chromium
//
// USAGE
//   node scripts/qa-drive.mjs                       # all surfaces, headed
//   node scripts/qa-drive.mjs --headless            # popup surface skipped
//   node scripts/qa-drive.mjs --surfaces options,preview
//   node scripts/qa-drive.mjs --headless --surfaces journey  # reader → notes → source + account isolation
//   node scripts/qa-drive.mjs --headless --surfaces selection --click-dismiss --check
//   node scripts/qa-drive.mjs --headless --surfaces reader-controls --check
//   FONTCONFIG_FILE="$PWD/scripts/ci-fonts.conf" node scripts/qa-drive.mjs --headless --surfaces reader-controls --reader-controls-representative --check
//   node scripts/qa-drive.mjs --surfaces themes --label themes  # 13 preset × 明暗矩阵 + default + library + popup
//   node scripts/qa-drive.mjs --site-theme dracula  # pinboard.in theme shot
//   node scripts/qa-drive.mjs --label after-fix
//
// Network model (design record 2026-08-02, cross-reviewed with Codex):
//   - context.route() fixtures serve api.pinboard.in / freedictionaryapi.com
//     / pinboard.in pages for all Playwright-tracked pages;
//   - AI chat-completions run against a REAL local HTTP server (127.0.0.1,
//     ephemeral port) so every context (page or SW) reaches it — route()
//     coverage of extension-SW fetches has no official guarantee;
//   - --host-resolver-rules="MAP * ~NOTFOUND" blackholes everything else at
//     DNS level (literal-IP loopback is unaffected), so nothing escapes.

import { guardProfile, isolateQaDisplay, startQa } from './qa-session.mjs';
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isolatedFontconfigEnv, parityProbeEnv } from "./ci-fonts-env.mjs";
import { auditSelection } from "./audit-scope.mjs";
import { QA_SCENARIOS, QA_OPTIONS_PANELS, QA_THEME_PRESETS, runQaScenarios, qaThemeCases, qaReaderControlCases, qaExpectedCases, assertQaCases } from "./audit-qa-scenarios.mjs";
import { openVocabPackPreview, installVocabPackFixture } from "./audit-vocab-pack-fixture.mjs";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(SCRIPT_DIR, "..");
const QA_SCAN = resolve(REPO, ".qa-scan");
// Reports live outside the repo: Windows Chrome loads the repo root as the unpacked extension, and a big tree
// there stalls its startup (2026-11-05). See AGENTS.md "测试与夹具".
const TIMEOUT_MS = 15_000;
const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const index = argv.findIndex(arg => arg === name || arg.startsWith(`${name}=`));
  return index < 0 ? fallback : argv[index] === name ? argv[index + 1] : argv[index].slice(name.length + 1);
};
const LEGACY_SURFACES = new Set(QA_SCENARIOS.map(row => row.driver));
const requestedLegacySurfaces = flag("--surfaces", null);
if (requestedLegacySurfaces !== null) {
  for (const surface of (requestedLegacySurfaces || "").split(",")) {
    if (!LEGACY_SURFACES.has(surface)) throw new Error(`Unknown --surfaces value: ${surface || "(empty)"}`);
  }
}
const AUDIT = argv.some(arg => arg.startsWith("--audit-"))
  ? auditSelection({ runner: "qa", scenarios: QA_SCENARIOS, argv }) : null;
for (const scenario of AUDIT?.selected || []) qaThemeCases(scenario, scenario.selectedAxes);
if (AUDIT?.maybePrintPlan()) {
  await new Promise(resolve => process.stdout.write("", resolve));
  process.exit(0);
}
const actualFont = process.env.FONTCONFIG_FILE ? "ci" : "native";
if (AUDIT?.filters.axes.font?.some(font => font !== actualFont)) {
  throw new Error(`QA font environment mismatch: requested ${AUDIT.filters.axes.font.join(",")}, actual ${actualFont}. Run each font separately with its FONTCONFIG_FILE environment.`);
}
let activeScenario = null;
let activeCases = [];
const recordCase = axes => { if (activeScenario) activeCases.push({ font: actualFont, dpr: 1, ...axes }); };
const includesStep = step => !activeScenario || activeScenario.step === step;
const axisValues = (axis, defaults) => activeScenario ? AUDIT.values(activeScenario.id, axis, defaults) : defaults;
const FONTCONFIG_ISOLATION = isolatedFontconfigEnv("qa-drive");
if (FONTCONFIG_ISOLATION) {
  if (!isAbsolute(process.env.FONTCONFIG_FILE)) throw new Error("FONTCONFIG_FILE must be an absolute path");
  const resolved = execFileSync("fc-match", ["Microsoft YaHei"], { encoding: "utf8", env: parityProbeEnv(FONTCONFIG_ISOLATION.env) }).trim();
  if (!resolved.includes("DejaVu")) throw new Error("CI font configuration did not take effect: " + resolved);
  console.log("[qa-drive] CI font parity: " + resolved);
}

// ---- CLI ----
const hasFlag = (n) => argv.includes(n);
const FAULTS = ["ai-429", "ai-500", "ai-malformed", "ai-truncated", "pb-401", "pb-500"];
const CONFIG = {
  label: flag("--label", "qa"),
  headless: hasFlag("--headless"),
  keepProfile: hasFlag("--keep-profile"),
  check: hasFlag("--check"),
  clickDismiss: hasFlag("--click-dismiss"),
  readerControlsRepresentative: hasFlag("--reader-controls-representative"),
  siteTheme: flag("--site-theme", "modern-card"),
  surfaces: (flag("--surfaces", "options,preview,popup,pinboard,library,journey")).split(",").filter(Boolean),
  // Named fault profile (error-state tour): mocks answer per the profile and
  // the `faults` surface screenshots the resulting error UI. No random fuzz.
  fault: flag("--fault", ""),
};
for (const surface of CONFIG.surfaces) {
  if (!LEGACY_SURFACES.has(surface)) throw new Error(`Unknown --surfaces value: ${surface}`);
}
if (AUDIT) {
  if (CONFIG.headless && AUDIT.selected.some(row => row.headed)) throw new Error("Selected QA scenario needs a headed browser; remove --headless or exclude toolbar/drafts");
  CONFIG.surfaces = [...new Set(AUDIT.selected.map(row => row.driver))];
}
if (!/^[A-Za-z0-9._-]+$/.test(CONFIG.label) || [".", ".."].includes(CONFIG.label)) {
  console.error("[qa-drive] --label may contain only letters, numbers, dot, underscore, hyphen");
  process.exit(2);
}
if (CONFIG.fault && !FAULTS.includes(CONFIG.fault)) {
  console.error(`[qa-drive] --fault must be one of: ${FAULTS.join(", ")}`);
  process.exit(2);
}
if (!AUDIT && CONFIG.fault && !CONFIG.surfaces.some((s) => ["faults", "translate-stop"].includes(s))) {
  console.warn(`[qa-drive] --fault ${CONFIG.fault} set — running the faults surface only`);
  CONFIG.surfaces = ["faults"];
}

let chromium;
try {
  const req = createRequire(resolve(QA_SCAN, "package.json"));
  ({ chromium } = req("playwright"));
} catch {
  console.error("[qa-drive] playwright not found. Install: cd .qa-scan && npm install && npx playwright install chromium");
  process.exit(2);
}

// ============================================================
// Fixtures
// ============================================================

const FAKE_TOKEN = "qa:0000000000000000000000000000000000000000"; // username "qa"
const FAKE_OTHER_TOKEN = "otherqa:0000000000000000000000000000000000000000";
const ARTICLE_URL = "http://127.0.0.1:43123/qa-article";
const ARTICLE_TITLE = "QA 走查用固定文章 — Serendipity in Systems";
const PREVIEW_KEY = "qa-drive-preview";

// Rich synthetic markdown: exercises headings/TOC, code block (copy button),
// table (scroll container), blockquote, footnote, list, EN+CJK mix (dict echo
// and selection-dictionary targets), and an inline data-URI image.
const TINY_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAF0lEQVQYV2NkYGD4z8DAwMgABXAGNgEAJd4DAcM0DcYAAAAASUVORK5CYII=";
const SYNTHETIC_MARKDOWN = [
  `# ${ARTICLE_TITLE}`,
  "这是 QA 走查用的固定合成文章，不含真实书签或私人信息。The word serendipity appears here so the selection dictionary has a stable English target. 混排中文与 English 以覆盖字体与词典回显。",
  "## 结构元素",
  "下面是引用块、列表与行内元素的组合，用于检查排版密度与行高。",
  "> 引用块：好的阅读器让长文变得可以呼吸。A quote with **bold**, *italic*, and `inline code`.",
  "- 列表项一：包含一个 [内部链接](#结构元素)",
  "- 列表项二：包含 English words like ephemeral and ubiquitous",
  "- 列表项三：数字 12345 与全角标点，测试标点悬挂。",
  "## 代码与表格",
  "```js\nfunction serendipity(seed) {\n  // 固定示例代码，检查复制按钮与高亮\n  return seed * 42;\n}\n```",
  "| 列 A | 列 B | 一个比较长的列标题 C |\n|---|---|---|\n| alpha | 1 | 表格滚动容器检查 |\n| beta | 2 | second row |",
  `![固定小图](${TINY_PNG})`,
  "## 长文滚动区",
  // English-dominant paragraphs: with translateTargetLang=zh-CN, blocks already
  // in the target language are skipped without a request — the translator only
  // gets exercised if most blocks are foreign-language.
  ...Array.from({ length: 12 }, (_, i) =>
    `Paragraph ${i + 1}: this section exists to create scroll depth. The reader keeps its anchor while the translator and dictionary get realistic English material to work on. 第 ${i + 1} 段的锚点提示。`),
  "## 脚注示例",
  "这一句话带一个脚注[^1]，用于检查脚注浮层。",
  "[^1]: 脚注内容：固定文本，不引用外部资源。",
].join("\n\n");

const ARTICLE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${ARTICLE_TITLE}</title></head>
<body><main><h1>${ARTICLE_TITLE}</h1><p>固定本地活动页，供 popup 抓取标题与 URL。A stable local page.</p></main></body></html>`;

// Minimal-but-structural pinboard.in bookmarks page: the ids/classes the
// 13 site themes and pinboard-sort target (banner, sub_banner, user_navbar,
// bookmark rows, right_bar tag cloud). Hand-written from the composer's
// canonical surface inventory — NOT a live-site copy.
function pinboardFixtureHtml() {
  const bookmark = (title, desc, tags, extra = "") => `
    <div class="bookmark ${extra}">
      <div class="display"><a class="bookmark_title" href="#">${title}</a></div>
      <div class="description">${desc}</div>
      <div class="tags">${tags.map((t) => `<a class="tag" href="#">${t}</a>`).join(" ")}</div>
      <a class="when" href="#">3 days ago</a> &middot; <a class="cached" href="#">cached</a>
    </div>`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>qa: bookmarks</title></head>
<body id="pinboard">
  <div id="banner"><span id="pinboard_name"><a href="#">pinboard</a></span>
    <span id="top_menu"><a href="#">popular</a> <a href="#">recent</a></span>
    <span id="banner_searchbox"><input type="text" value=""/><span class="search_button"><input type="submit" value="search"/></span></span>
  </div>
  <div id="sub_banner"><a href="#" class="selected">bookmarks</a> <a href="#">notes</a></div>
  <div class="user_navbar">
    <span class="small_username">qa</span>
    <span class="bookmark_count_box"><span class="bookmark_count" style="color:#aa5511">42</span></span>
    <div id="bmarks_page_nav">
      <a class="filter selected" href="#">all</a> <a class="filter" href="#">private</a>
      <a class="filter" href="#">unread</a> <a class="filter" href="#">untagged</a>
      <span class="rss_linkbox"><a class="rss_link" href="#">RSS</a></span>
    </div>
  </div>
  <div id="main_column">
    ${bookmark("Serendipity in Systems — 长文示例", "混排中文与 English 的描述文本。", ["reading", "systems", "中文标签"])}
    ${bookmark("A private bookmark example", "私密书签样式检查。", ["private-stuff"], "private")}
    ${bookmark("Third bookmark with a much longer title to test wrapping behaviour in narrow columns", "", ["css", "design", "qa"])}
  </div>
  <div id="right_bar">
    <table><tr onmouseover="this.style.background='#ffa'"><td><a class="tag" href="#">reading</a> <span>12</span></td></tr>
    <tr><td><a class="tag" href="#">systems</a> <span>8</span></td></tr>
    <tr><td><a class="tag" href="#">design</a> <span>5</span></td></tr></table>
  </div>
</body></html>`;
}

// Pinboard API v1 fixtures (GET, shapes per api docs / existing perf harness).
const PINBOARD_API = new Map([
  ["/v1/posts/get", '{"date":"2026-08-01T00:00:00Z","user":"qa","posts":[]}'],
  ["/v1/posts/recent", JSON.stringify({
    date: "2026-08-01T00:00:00Z", user: "qa", posts: [
      { href: "https://example.invalid/a", description: "QA 固定最近书签一", tags: "reading qa", time: "2026-08-01T10:00:00Z", shared: "yes", toread: "no", extended: "" },
      { href: "https://example.invalid/b", description: "Recent bookmark two", tags: "systems", time: "2026-07-30T10:00:00Z", shared: "no", toread: "yes", extended: "备注文本" },
      { href: "https://example.invalid/c", description: "Third recent", tags: "", time: "2026-07-29T10:00:00Z", shared: "yes", toread: "no", extended: "" },
    ],
  })],
  ["/v1/posts/suggest", '[{"popular":["reading","systems"]},{"recommended":["qa","设计","longform"]}]'],
  // Includes plural / separator near-duplicates and a run of single-use tags on
  // purpose: with none, the Tags tab only ever rendered its empty state and the
  // review queue -- the tab's whole job -- never appeared in a walkthrough.
  ["/v1/tags/get", '{"reading":212,"readings":3,"systems":88,"system":4,"design":145,"web-dev":40,"webdev":12,"web_dev":2,"javascript":96,"javascripts":1,"machine-learning":33,"machinelearning":5,"qa":3,"中文标签":2,"longform":1,"til":1,"misc-notes":1,"oldproject":1,"tmp":1,"xkcd":1,"recipes-2019":1,"conference-talk":1,"toread-later":1,"golang":1,"rustlang":1,"papers-we-love":1,"a-very-long-tag-name-that-wraps":1}'],
  ["/v1/posts/add", '{"result_code":"done"}'],
  ["/v1/posts/update", '{"update_time":"2026-08-01T00:00:00Z"}'],
  ["/v1/user/api_token", '{"result":"0000000000000000000000000000000000000000"}'],
]);

// Handwritten freedictionaryapi.com response shape (official API reference);
// license.name matches the real 2026-07/08 captures in md-dict-tests.html.
const DICT_FIXTURE = JSON.stringify({
  word: "serendipity",
  entries: [{
    language: { code: "en", name: "English" },
    partOfSpeech: "noun",
    pronunciations: [{ type: "ipa", text: "/ˌsɛɹ.ənˈdɪp.ɪ.ti/", tags: ["UK"] }],
    forms: [{ word: "serendipities", tags: ["plural"] }],
    senses: [
      { definition: "An unsought, unintended, and/or unexpected, but fortunate, discovery.", examples: ["The discovery was pure serendipity."], quotes: [], tags: [], synonyms: ["fluke", "happenstance"], antonyms: [], subsenses: [] },
      { definition: "The gift of finding valuable things not sought for.", examples: [], quotes: [], tags: ["uncountable"], synonyms: [], antonyms: [], subsenses: [] },
    ],
    synonyms: [], antonyms: [],
  }],
  source: { url: "https://en.wiktionary.org/wiki/serendipity", license: { name: "CC BY-SA 4.0", url: "https://creativecommons.org/licenses/by-sa/4.0/" } },
});

// ============================================================
// AI mock server (real HTTP on 127.0.0.1 — reachable from page AND SW)
// ============================================================

// Echo-translator: find {id,text} segment arrays anywhere in the user prompt
// (md-translate sends prompt = JSON.stringify(payload)) and answer the exact
// contract {"translations":[{"id":N,"text":"..."}]}.
function aiAnswerFor(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const system = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n");
  const user = messages.filter((m) => m.role !== "system").map((m) => m.content).join("\n");
  if (system.includes('"translations"')) {
    let segments = [];
    try {
      const payload = JSON.parse(user);
      const walk = (v) => {
        if (Array.isArray(v)) {
          if (v.length && v.every((x) => x && typeof x === "object" && "id" in x && typeof x.text === "string")) segments = v;
          else v.forEach(walk);
        } else if (v && typeof v === "object") Object.values(v).forEach(walk);
      };
      walk(payload);
    } catch { /* fall through to empty translations */ }
    // Marker goes AFTER any leading markdown structure chars: a prefix glued
    // to "- item" / "# head" / "> quote" breaks the syntax and renders the
    // echoed translation as a bare paragraph — which round one of screenshot
    // review misdiagnosed as a real "list items lose their bullets" bug
    // (blocks are whole UL/OL per PBP_AI_BLOCK_TAGS; the flaw was this mock).
    const mark = (t) => String(t).slice(0, 400).replace(/^([#>*\-+\d.\s]*)/, "$1【测译】");
    return JSON.stringify({
      translations: segments.map((s) => ({ id: s.id, text: mark(s.text) })),
    });
  }
  if (/"tags"|标签/.test(user) && /"summary"|摘要/.test(user)) {
    return '{"tags":["qa-mock","阅读","systems"],"summary":"这是 QA mock 返回的固定摘要，用于界面走查，不代表真实内容。"}';
  }
  return "这是 QA mock 的固定回答：用于 Ask/Explain 界面走查。The quick brown fox jumps over the lazy dog.";
}

function startAiMock() {
  return new Promise((resolveStart) => {
    const requests = [];
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => { raw += c; });
      req.on("end", () => {
        let body = null;
        try { body = JSON.parse(raw); } catch { /* keep null */ }
        // Fault profiles (named, deterministic): exercise the error paths the
        // happy-path mock structurally never reaches.
        if (CONFIG.fault === "ai-429") {
          requests.push({ path: req.url, model: body?.model || null, stream: !!body?.stream, fault: "ai-429" });
          res.writeHead(429, { "Content-Type": "application/json" });
          res.end('{"error":{"message":"qa-mock rate limit","type":"rate_limit_exceeded"}}');
          return;
        }
        if (CONFIG.fault === "ai-500") {
          requests.push({ path: req.url, model: body?.model || null, stream: !!body?.stream, fault: "ai-500" });
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end('{"error":{"message":"qa-mock internal error"}}');
          return;
        }
        if (CONFIG.fault === "ai-malformed") {
          requests.push({ path: req.url, model: body?.model || null, stream: !!body?.stream, fault: "ai-malformed" });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end('{"choices":[{"message":{"role":"assistant","content":"{\\"translations\\": [{oops"}}]}');
          return;
        }
        if (CONFIG.fault === "ai-truncated" && body?.stream) {
          requests.push({ path: req.url, model: body?.model || null, stream: true, fault: "ai-truncated" });
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write('data: {"choices":[{"delta":{"content":"{\\"translations\\":[{\\"id\\":1,\\"te"}}]}\n\n');
          setTimeout(() => res.destroy(), 150); // cut mid-stream, no [DONE]
          return;
        }
        const content = aiAnswerFor(body);
        const msgs = Array.isArray(body?.messages) ? body.messages : [];
        requests.push({
          path: req.url, model: body?.model || null, stream: !!body?.stream,
          systemHead: msgs.filter((m) => m.role === "system").map((m) => m.content).join("\n").slice(0, 120),
          userHead: msgs.filter((m) => m.role !== "system").map((m) => m.content).join("\n").slice(0, 300),
          answerHead: content.slice(0, 200),
        });
        if (body?.stream) {
          res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
          // This fixture leaves time to exercise keyboard Stop against a real
          // streaming HTTP response. Other tours retain their immediate mock.
          if (body.model === "qa-controls-slow") {
            res.write('data: {"choices":[{"delta":{"content":"QA controls streaming"}}]}\n\n');
            const timer = setTimeout(() => res.end("data: [DONE]\n\n"), 3000);
            res.on("close", () => clearTimeout(timer));
            return;
          }
          // Split into a few deltas so streaming parsers see realistic chunking.
          const step = Math.max(1, Math.ceil(content.length / 4));
          for (let i = 0; i < content.length; i += step) {
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: content.slice(i, i + step) } }] })}\n\n`);
          }
          res.write("data: [DONE]\n\n");
          res.end();
        } else {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }));
        }
      });
    });
    server.listen(0, "127.0.0.1", () => resolveStart({ server, port: server.address().port, requests }));
  });
}

// ============================================================
// Network routing (fixtures for page-context requests + audit trail)
// ============================================================

async function installRoutes(context, records, aiPort) {
  // Include bootstrap pages in the scope evidence, not only HTTP requests.
  context.on("page", page => page.on("framenavigated", frame => {
    if (frame.parentFrame()) return;
    const url = new URL(frame.url());
    if (url.protocol !== "chrome-extension:") return;
    records.push({ disposition: "page-navigation", origin: `chrome-extension://${url.host}`, path: url.pathname });
  }));
  await context.route(/^https?:\/\//, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const rec = { method: request.method(), origin: url.origin, path: url.pathname };
    try {
      if (url.hostname === "127.0.0.1" && url.port === String(aiPort)) {
        rec.disposition = "ai-mock-passthrough";
        records.push(rec);
        await route.continue();
        return;
      }
      if (request.url() === ARTICLE_URL) {
        rec.disposition = "article-fixture";
        records.push(rec);
        await route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: ARTICLE_HTML });
        return;
      }
      if (url.hostname === "api.pinboard.in") {
        // Fail the save itself. Faulting unrelated boot requests logs the user
        // out before the popup can exercise its save-error path.
        if (["pb-401", "pb-500"].includes(CONFIG.fault) && url.pathname === "/v1/posts/add") {
          rec.disposition = `pinboard-fault-${CONFIG.fault}`;
          records.push(rec);
          await route.fulfill({
            status: CONFIG.fault === "pb-401" ? 401 : 500,
            contentType: "application/json",
            body: CONFIG.fault === "pb-401" ? '{"result_code":"invalid token"}' : '{"result_code":"server error"}',
          });
          return;
        }
        const body = request.method() === "GET" ? PINBOARD_API.get(url.pathname) : null;
        rec.disposition = body ? "pinboard-fixture" : "blocked-pinboard";
        records.push(rec);
        if (body) await route.fulfill({ status: 200, contentType: "application/json", body });
        else await route.abort("blockedbyclient");
        return;
      }
      if (url.hostname === "pinboard.in") {
        rec.disposition = "pinboard-page-fixture";
        records.push(rec);
        await route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: pinboardFixtureHtml() });
        return;
      }
      if (url.hostname === "freedictionaryapi.com") {
        const isSerendipity = /\/entries\/en\/serendipity$/i.test(url.pathname);
        rec.disposition = isSerendipity ? "dict-fixture" : "dict-empty";
        records.push(rec);
        await route.fulfill({ status: 200, contentType: "application/json", body: isSerendipity ? DICT_FIXTURE : '{"entries":[]}' });
        return;
      }
      rec.disposition = "blocked-external";
      records.push(rec);
      await route.abort("blockedbyclient");
    } catch (e) {
      // Route teardown races (page closing) are expected; still leave a trace
      // so a genuine fixture bug can't hide in here (Codex review risk #5).
      console.warn(`[qa-drive] route handler: ${e.message}`);
    }
  });
}

// ============================================================
// Launch + host-permission grant + seed
// ============================================================

const LAUNCH_ARGS = [
  `--disable-extensions-except=${REPO}`,
  `--load-extension=${REPO}`,
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-default-apps",
  "--disable-background-networking",
  "--disable-component-update",
  "--disable-sync",
  "--metrics-recording-only",
  "--no-pings",
  "--lang=zh-CN",
  // NB: MAP * catches literal IPs too (verified empirically 2026-08-02:
  // 127.0.0.1 got ERR_NAME_NOT_RESOLVED) — loopback must be excluded.
  "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1",
];

function launchContext(profile) {
  return chromium.launchPersistentContext(profile, {
    ...(FONTCONFIG_ISOLATION ? { env: FONTCONFIG_ISOLATION.env } : {}),
    executablePath: chromium.executablePath(),
    headless: CONFIG.headless,
    locale: "zh-CN",
    colorScheme: "light",
    deviceScaleFactor: 1,
    viewport: { width: 1280, height: 900 },
    args: [...LAUNCH_ARGS, ...(CONFIG.clickDismiss ? ["--enable-blink-features=LightDismissFromClick"] : [])],
  });
}

async function getWorker(context) {
  const existing = context.serviceWorkers().find((w) => w.url().startsWith("chrome-extension://"));
  if (existing) return existing;
  return context.waitForEvent("serviceworker", {
    predicate: (w) => w.url().startsWith("chrome-extension://"),
    timeout: TIMEOUT_MS,
  });
}

// The AI layer gates every call on chrome.permissions.contains for the target
// origin; granting host permissions needs a user gesture we cannot fake, so we
// patch the profile's extension prefs between two launches (Linux Chromium
// does not enforce pref MACs). Verified by a contains() probe after relaunch.
function grantLoopbackHostInPrefs(profile, extId) {
  const prefsPath = join(profile, "Default", "Preferences");
  const prefs = JSON.parse(readFileSync(prefsPath, "utf8"));
  const settings = prefs.extensions?.settings?.[extId];
  if (!settings) throw new Error(`extension ${extId} not found in profile prefs`);
  for (const key of ["granted_permissions", "active_permissions"]) {
    const bucket = settings[key] || (settings[key] = { api: [], explicit_host: [], manifest_permissions: [], scriptable_host: [] });
    const hosts = bucket.explicit_host || (bucket.explicit_host = []);
    for (const pattern of ["http://127.0.0.1/*", "http://localhost/*", "https://freedictionaryapi.com/*"]) {
      if (!hosts.includes(pattern)) hosts.push(pattern);
    }
  }
  writeFileSync(prefsPath, JSON.stringify(prefs));
}

// status 合法值只有 new/known（pbpVocabBatchSetStatus 会把其他值归一为 new，
// Codex 评审抓出的事实），不要写 "learning" 之类幻想值。
const VOCAB_SEED = [
  { term: "serendipity", language: "en", gloss: "意外发现珍宝的运气", status: "new", note: "来自 QA 固定文章。\n" + "联想与用法提醒：记录相近词之间的区别，并保留上下文。".repeat(12), groups: ["阅读", "容易混淆", "A long group name for wrapping checks"] },
  { term: "ephemeral", language: "en", gloss: "短暂的，朝生暮死的", status: "known", group: "阅读" },
  { term: "ubiquitous", language: "en", gloss: "无处不在的", status: "known" },
  { term: "呼吸", language: "zh", gloss: "breathe; breathing room", status: "new" },
  { term: "Verhältnismäßigkeit", language: "de", gloss: "比例原则；长词检查", status: "new", group: "Deutsch" },
  ...["resilience", "ambiguity", "coherence", "inference", "constraint", "boundary", "hierarchy", "context", "pattern", "reciprocity", "persistence", "continuity", "threshold", "convergence", "divergence", "clarity", "iteration", "composition", "semantics", "affordance"].map((term, i) => ({
    term, language: "en", gloss: `固定释义 ${i + 1}：用于长列表、筛选与滚动检查`,
    status: i % 3 === 0 ? "known" : "new", group: i % 2 ? "阅读" : "复习",
  })),
];

// Local storage shape is hand-written: owner belongs to each item, not the
// page record. Mix same-page excerpts, current/foreign owners and one legacy
// ownerless item (still visible) so a title/prefix-only scan cannot look correct.
// These are local UI fixtures, not simulated remote Drive responses.
const HIGHLIGHT_SEED = [
  {
    key: "pbp_hl_qa-drive-note-1",
    url: "https://example.invalid/qa-note-1",
    title: "QA 固定笔记页一 — 用于 library 走查",
    items: [
      { id: "h1", owner: "acct_qa", ts: Date.now() - 60_000, quote: "这是第一条固定高亮的引用文本，用于 library 笔记视图走查。", note: "第一条笔记内容，检查详情面板渲染。\n" + "长笔记保留连续阅读的上下文。".repeat(30), color: 1 },
      ...Array.from({ length: 6 }, (_, i) => ({
        id: `same-page-${i}`, owner: "acct_qa", ts: Date.now() - (i + 2) * 60_000,
        quote: `同一页的第 ${i + 2} 条摘录。A longer quotation for continuous reading and same-page navigation.`,
        note: i % 2 ? "" : "固定笔记，检查有笔记和无笔记摘录交替出现。", color: i % 5 + 1,
      })),
      { id: "foreign-shared", owner: "acct_otherqa", ts: Date.now(), quote: "FOREIGN_IN_SHARED_PAGE", note: "其他账号在同一页的摘录", color: 4 },
    ],
  },
  {
    key: "pbp_hl_qa-drive-note-2",
    url: "https://example.invalid/qa-note-2",
    title: "QA 固定笔记页二 — legacy ownerless",
    items: [{ id: "h2", ts: Date.now() - 30_000, quote: "第二条固定高亮，不带笔记，检查空笔记态的渲染。", color: 3 }],
  },
  {
    key: "pbp_hl_qa-drive-foreign", url: "https://example.invalid/qa-foreign", title: "其他 QA 账号的页面",
    items: [{ id: "foreign-only", owner: "acct_otherqa", ts: Date.now(), quote: "FOREIGN_OWNER_ONLY", note: "当前 QA 账号不可见", color: 2 }],
  },
];

async function seedAll(context, worker, aiPort) {
  // 1. Settings via SW (same key set persistSettings routes to local storage).
  await worker.evaluate(async ({ token, aiBase, siteTheme }) => {
    if (typeof primeSettings === "function") await primeSettings();
    // Startup may already have read an empty owner and be about to persist
    // personal:default. Queue behind that initializer before installing this
    // scenario's explicit fixture; the secret lock also drains settings writes.
    await navigator.locks.request("pbp-personal-library", () => pbpWithSecretStorageLock(() => chrome.storage.local.set({
      optSyncEnabled: false,
      syncApiKeys: false,
      // This tour models a migrated installation. Otherwise the phase-2 SW
      // startup claims the deliberately ownerless legacy fixture for "qa".
      _hlOwnerClaimDone: true,
      pinboardToken: obfuscateKey(token), personalLibraryAccount: token.split(":")[0],
      optLang: "zh_CN",
      optTheme: "light",
      themePresetKey: siteTheme,
      optPopupFollowTheme: true,
      popupWidth: 550,
      aiProvider: "custom",
      customBaseUrl: aiBase,
      customApiKey: obfuscateKey("qa-mock-key"),
      customModel: "qa-mock",
      previewAiEnabled: true,
      previewSkimEnabled: false,
      optAiAutoTags: false,
      dictEchoEnabled: true,
      offlineQueueEnabled: true,
      optShowRecent: true,
      optShowSuggestTags: true,
      translateTargetLang: "zh-CN",
    })));
    if (await pbpPersonalLibraryAccount() !== token.split(":")[0]) throw new Error("QA fixture personal library identity was not established");
  }, { token: FAKE_TOKEN, aiBase: `http://127.0.0.1:${aiPort}/v1`, siteTheme: CONFIG.siteTheme });

  // 2. Vocabulary through the real write boundary (vocab-store.js in the SW).
  await worker.evaluate(async (words) => {
    const owner = pbpDictOwnerScope("qa");
    for (const w of words) {
      await pbpVocabSaveWord(owner, {
        term: w.term, language: w.language, gloss: w.gloss,
        context: { articleUrl: "https://example.invalid/qa", articleTitle: "QA 固定文章", quote: `……${w.term}……` },
      });
      const id = pbpDictVocabKey(owner, w.language, w.term);
      if (w.status && w.status !== "new") await pbpVocabBatchSetStatus([id], owner, w.status);
      if (w.note) await pbpVocabSetNote(id, owner, w.note);
      if (w.group) await pbpVocabBatchAddGroup([id], owner, w.group);
      for (const group of w.groups || []) await pbpVocabBatchAddGroup([id], owner, group);
    }
    await pbpVocabSaveWord(pbpDictOwnerScope("otherqa"), { term: "account-separate", language: "en", gloss: "仅其他 QA 账号可见" });
    // Revisit one word from a second source to exercise multiple contexts.
    await pbpVocabSaveWord(owner, { term: "serendipity", language: "en", context: {
      articleUrl: "https://example.invalid/qa-second-source", articleTitle: "第二个来源", quote: "A second context for serendipity.",
    } });
  }, VOCAB_SEED);

  // 3. Highlights (pbp_hl_) for the library page's Notes view.
  await worker.evaluate(async (records) => {
    const entries = {};
    for (const r of records) entries[r.key] = { url: r.url, title: r.title, items: r.items };
    await chrome.storage.local.set(entries);
  }, HIGHLIGHT_SEED);

  // 4. Preview article payload.
  await seedPreviewData(worker);

  // 5. Per-page localStorage bootstraps (theme-early/i18n fast paths).
  await finishSeed(context, worker);
}

// Preview article payload (same shape as popup writes before opening).
// Rendering can replace the handoff with a compact restore record. A live
// reader may also update its account fields. Use the same slot lock when
// supplying a fresh article before navigating or reloading a reader.
async function seedPreviewData(worker, storageKey = PREVIEW_KEY) {
  await worker.evaluate(async ({ storageKey, markdown, title, url }) => {
    const auth = await getCurrentBookmarkAuth();
    const key = "md_preview_data_" + storageKey;
    await pbpWithPreviewSlotLock(key, () => chrome.storage.local.set({
      [key]: {
        markdown, contentHtml: "", title, url, baseUrl: url,
        tags: ["reading", "qa"], tokens: 0, hasApiKey: true,
        source: "local", math: false, forum: false, account: auth.account || "", ts: Date.now(),
      },
    }));
  }, { storageKey, markdown: SYNTHETIC_MARKDOWN, title: ARTICLE_TITLE, url: ARTICLE_URL });
}

async function finishSeed(context, worker) {
  const page = await context.newPage();
  const extId = new URL(worker.url()).hostname;
  // The mirrors are origin-scoped. A packaged image gives us that origin
  // without executing an unrelated UI's startup, storage migrations or hooks.
  // Use an absolute resource URL: a non-HTML document need not expose chrome.runtime.
  try {
    await page.goto(`chrome-extension://${extId}/icons/pin-default-16.png`, { waitUntil: "load", timeout: TIMEOUT_MS });
    await page.evaluate(async (localeUrl) => {
      const response = await fetch(localeUrl);
      if (!response.ok) throw new Error(`QA locale bootstrap failed: ${response.status}`);
      const messages = await response.json();
      localStorage.setItem("pp-sync-enabled", "0");
      localStorage.setItem("pp-i18n-lang", "zh_CN");
      localStorage.setItem("pp-i18n-msgs", JSON.stringify(messages));
      localStorage.setItem("pp-logged-in", "1");
      localStorage.setItem("pp-theme", "light");
      localStorage.setItem("pp-theme-preset", "");
      localStorage.setItem("pp-theme-follow", "1");
      localStorage.setItem("pp-popup-width", "550");
      localStorage.setItem("md-preview-theme", "light");
    }, `chrome-extension://${extId}/_locales/zh_CN/messages.json`);
  } finally {
    await page.close();
  }
}

// ============================================================
// Reporter
// ============================================================

class Reporter {
  constructor(runDir) {
    this.runDir = runDir;
    this.shotDir = join(runDir, "shots");
    mkdirSync(this.shotDir, { recursive: true });
    this.surfaces = [];
    this.network = [];
    this.shotSeq = 0;
  }
  surface(name) {
    const s = { name, states: [], consoleErrors: [], pageErrors: [], notes: [], failures: [], _events: [] };
    this.surfaces.push(s);
    return s;
  }
  attach(page, s) {
    // Everything lands in _events too, so each shot can carry the DELTA of
    // evidence produced since the previous shot (per-state evidence pack —
    // lets a reviewer tie an error to the exact screenshot it belongs to).
    const ev = (kind, text) => s._events.push({ kind, text });
    const onConsole = (m) => { if (m.type() === "error") { s.consoleErrors.push(m.text()); ev("console", m.text()); } };
    const onPageError = (e) => { s.pageErrors.push(e.message); ev("pageerror", e.message); };
    // A reload right after load aborts the old document's in-flight fetches
    // (e.g. i18n.js messages.json): that is the driver's own navigation, not a
    // page error. Chromium reports no navigation request for extension pages, so
    // we key off the main-frame commit time: an ERR_ABORTED within 500ms of one
    // (or before the next one's load) is attributed to the navigation.
    let lastNavAt = 0;
    const onNavigated = (f) => { if (f === page.mainFrame()) lastNavAt = Date.now(); };
    const onRequestFailed = (r) => {
      if (r.failure()?.errorText === "net::ERR_ABORTED" && Date.now() - lastNavAt < 500) {
        const note = `aborted by navigation: ${r.url()}`;
        s.notes.push(note); ev("note", note);
        return;
      }
      const line = `requestfailed: ${r.url()} (${r.failure()?.errorText || "?"})`;
      s.consoleErrors.push(line); ev("requestfailed", line);
    };
    page.on("console", onConsole);
    page.on("pageerror", onPageError);
    page.on("requestfailed", onRequestFailed);
    page.on("framenavigated", onNavigated);
    return () => { page.off("console", onConsole); page.off("pageerror", onPageError); page.off("requestfailed", onRequestFailed); page.off("framenavigated", onNavigated); };
  }
  _record(s, state, file, page) {
    const cursor = s._lastCursor || 0;
    const events = s._events.slice(cursor);
    s._lastCursor = s._events.length;
    s.states.push({ state, file, url: page ? page.url() : undefined, events });
    console.log(`[qa-drive]   shot: ${file}${events.length ? ` (+${events.length} event)` : ""}`);
  }
  async shot(page, s, state, opts = {}) {
    const file = `${String(++this.shotSeq).padStart(2, "0")}-${s.name}-${state}.png`;
    await page.screenshot({ path: join(this.shotDir, file), fullPage: !!opts.fullPage });
    this._record(s, state, file, page);
    return file;
  }
  saveShotBuffer(buffer, s, state) {
    const file = `${String(++this.shotSeq).padStart(2, "0")}-${s.name}-${state}.png`;
    writeFileSync(join(this.shotDir, file), buffer);
    this._record(s, state, file, null);
    return file;
  }
  finish(meta) {
    const json = { schemaVersion: 1, generatedAt: new Date().toISOString(), ...meta, surfaces: this.surfaces, network: this.network };
    writeFileSync(join(this.runDir, "report.json"), JSON.stringify(json, null, 2));
    const md = [
      `# qa-drive report — ${meta.label}`,
      `生成时间：${json.generatedAt} ｜ 表面：${meta.surfaces.join(", ")} ｜ headless=${meta.headless}`,
      "",
      ...this.surfaces.flatMap((s) => [
        `## ${s.name}`,
        ...s.states.flatMap((st) => [
          `- **${st.state}** → ![${st.state}](shots/${st.file})`,
          ...(st.events || []).slice(0, 5).map((e) => `  - ⚠ ${e.kind}: \`${e.text.slice(0, 160)}\``),
          ...((st.events || []).length > 5 ? [`  - …该状态共 ${st.events.length} 条事件（见 report.json）`] : []),
        ]),
        ...(s.notes.length ? ["", "备注：", ...s.notes.map((n) => `- ${n}`)] : []),
        ...(s.failures.length ? ["", "**驱动失败（harness 层）**：", ...s.failures.map((f) => `- ${f}`)] : []),
        ...(s.pageErrors.length ? ["", "**pageerror**：", ...s.pageErrors.map((e) => `- \`${e}\``)] : []),
        ...(s.consoleErrors.length ? ["", "**console.error**：", ...s.consoleErrors.slice(0, 10).map((e) => `- \`${e}\``),
          ...(s.consoleErrors.length > 10 ? [`- …共 ${s.consoleErrors.length} 条`] : [])] : []),
        "",
      ]),
      "## 网络处置汇总",
      ...Object.entries(this.network.reduce((acc, r) => {
        const k = `${r.disposition} ${r.origin}${r.path}`;
        acc[k] = (acc[k] || 0) + 1; return acc;
      }, {})).sort().map(([k, n]) => `- ${k} ×${n}`),
      "",
    ].join("\n");
    writeFileSync(join(this.runDir, "report.md"), md);
  }
}

// ============================================================
// Surface drivers (best-effort: failures recorded, run continues)
// ============================================================

// Parsed from options.html so a new tab is covered without touching the
// harness (same auto-coverage idea as sitePresetKeys); fallback keeps the
// harness alive if the markup pattern ever changes.
function optionsTabs() {
  return QA_OPTIONS_PANELS;
}

async function driveOptions(context, extId, rep) {
  const s = rep.surface("options");
  const page = await context.newPage();
  const detach = rep.attach(page, s);
  try {
    await page.goto(`chrome-extension://${extId}/options.html#general`, { waitUntil: "load", timeout: TIMEOUT_MS });
    if (activeScenario) await page.waitForFunction(() => document.documentElement.hasAttribute("data-options-ready"));
    await page.waitForTimeout(800);
    for (const tab of optionsTabs()) {
      if (!includesStep(tab)) continue;
      try {
        await page.locator(`#tab-${tab}`).click({ timeout: activeScenario ? TIMEOUT_MS : 3000 });
        await page.waitForTimeout(tab === "vocab" ? 1200 : 400);
        await rep.shot(page, s, `tab-${tab}`, { fullPage: true });
        if (tab === "general") {
          await axeScan(page, s, "options");
          await page.emulateMedia({ reducedMotion: "reduce" });
          try {
            const busy = await page.locator("#tab-general").evaluate(el => {
              el.classList.add("tab-busy");
              const c = getComputedStyle(el, "::after");
              return { animation: c.animationName, display: c.display, width: parseFloat(c.width), opacity: parseFloat(c.opacity) };
            });
            if (busy.animation !== "none" || busy.display === "none" || busy.width <= 0 || busy.opacity <= 0) {
              throw new Error("reduced motion must keep a visible static busy dot");
            }
            s.notes.push("PASS：减少动态效果下忙碌圆点静止且可见。");
          } finally {
            await page.locator("#tab-general").evaluate(el => el.classList.remove("tab-busy"));
            await page.emulateMedia({ reducedMotion: "no-preference" });
          }
        }
        if (tab === "tags") {
          // Second shot with the low-count disclosure open: renderLowCountTags's
          // checkbox chips (and the "N selected" / Select all / Delete row below
          // them) otherwise never appear in any qa-drive screenshot. Own
          // try/catch so a failure here is recorded as a finding, same as every
          // other tab, and does not abort the rest of the tab loop.
          try {
            await page.locator("#tag-gov-lowcount > summary").click({ timeout: 3000 });
            await page.waitForTimeout(300);
            await rep.shot(page, s, "tab-tags-lowcount-open", { fullPage: true });
          } catch (e) {
            s.failures.push(`tab-tags-lowcount-open: ${e.message}`);
          }
          // Scanned state of "Leftover Entity Codes in Tags": the list exists
          // only after Scan. Hand-written tags/get body shaped like Pinboard's
          // (names verbatim); routed at the context level for this step only.
          const entityRoute = (route) => route.fulfill({ status: 200, contentType: "application/json",
            body: JSON.stringify({ "q&quot;uote": 2, "a&amp;b": 1, "q\"uote": 3, "work": 10, "book": 5, "books": 3, "misc": 1 }) });
          try {
            await context.route(/\/v1\/tags\/get/, entityRoute);
            await page.locator("#tag-gov-entities > summary").scrollIntoViewIfNeeded({ timeout: 3000 });
            if (!(await page.locator("#tag-gov-entities").evaluate(el => el.open))) await page.locator("#tag-gov-entities > summary").click({ timeout: 3000 });
            await page.locator("#tag-gov-entity-scan").click({ timeout: 3000 });
            await page.waitForSelector("#tag-gov-entity-list .tag-gov-entity-checkbox", { timeout: 5000 });
            await page.waitForTimeout(300);
            await rep.shot(page, s, "tab-tags-entity-scanned", { fullPage: true });
            const shotDir = process.env.QA_ENTITY_SHOTS_DIR;
            if (shotDir) {
              for (const lang of ["zh_CN", "en"]) for (const scheme of ["light", "dark"]) {
                await page.emulateMedia({ colorScheme: scheme });
                await page.evaluate(async (m) => { await chrome.storage.local.set({ themePresetKey: m === "dark" ? "flexoki-dark" : "", optTheme: m }); }, scheme);
                await page.evaluate(async (l) => { await chrome.storage.local.set({ optLang: l }); }, lang);
                await page.reload({ waitUntil: "load" });
                await page.waitForFunction(() => document.documentElement.hasAttribute("data-options-ready"));
                await page.locator("#tab-tags").click();
                await page.evaluate(() => { document.getElementById("tag-gov-entities").open = true; });
                await page.locator("#tag-gov-entity-scan").click();
                await page.waitForSelector("#tag-gov-entity-list .tag-gov-entity-checkbox");
                await page.waitForTimeout(400);
                await page.locator("#tag-gov-entities").scrollIntoViewIfNeeded();
                await page.screenshot({ path: `${shotDir}/entity-${lang}-${scheme}.png`, fullPage: true });
                await page.locator("#tag-gov-entities").screenshot({ path: `${shotDir}/entity-section-${lang}-${scheme}.png` });
              }
              await page.emulateMedia({ colorScheme: "light" });
              await page.evaluate(async () => { await chrome.storage.local.set({ optLang: "zh_CN", optTheme: "light" }); });
            }
          } catch (e) {
            s.failures.push(`tab-tags-entity-scanned: ${e.message}`);
          } finally {
            await context.unroute(/\/v1\/tags\/get/, entityRoute).catch(() => {});
          }
        }
        if (tab === "vocab") {
          await openVocabPackPreview(page);
          await rep.shot(page, s, "tab-vocab-pack-preview", { fullPage: true });
          await installVocabPackFixture(page);
          await rep.shot(page, s, "tab-vocab-pack-installed", { fullPage: true });
        }
      } catch (e) {
        s.failures.push(`tab-${tab}: ${e.message}`);
      }
    }
  } catch (e) {
    s.failures.push(`options open: ${e.message}`);
  } finally {
    detach();
    await page.close().catch(() => {});
  }
}

// library.html: master-detail vocab view + master-detail notes view behind
// one tab strip (library.js / library-vocab.js / library-notes.js). Vocab and
// pbp_hl_ highlight seeds are already in place (seedAll, unconditional) --
// this driver only walks the DOM, it seeds nothing of its own.
async function driveLibrary(context, extId, rep) {
  const s = rep.surface("library");
  const page = await context.newPage();
  const detach = rep.attach(page, s);
  const step = async (state, fn) => {
    if (!includesStep(state)) return;
    try { await fn(); } catch (e) { s.failures.push(`${state}: ${e.message}`); }
  };
  try {
    await page.goto(`chrome-extension://${extId}/library.html#vocab`, { waitUntil: "load", timeout: TIMEOUT_MS });
    await page.waitForSelector("#vocab-list .vocab-card", { timeout: TIMEOUT_MS }).catch(() => {});
    await page.waitForTimeout(400);
    if (includesStep("vocab-list")) {
      await rep.shot(page, s, "vocab-list", { fullPage: true });
      await axeScan(page, s, "library");
    }

    await step("vocab-detail", async () => {
      await page.locator("#vocab-list .vocab-card .notes-card-head").first().click({ timeout: 3000 });
      await page.waitForTimeout(400);
      await rep.shot(page, s, "vocab-detail", { fullPage: true });
    });

    await step("vocab-rich-detail", async () => {
      await page.locator("#vocab-list .notes-card-head").filter({ hasText: "serendipity" }).click();
      const noteLength = await page.locator("#vocab-detail .vocab-note-input").evaluate(el => el.value.length);
      if (noteLength < 200 || await page.locator("#vocab-detail .vocab-manage-groups > span").count() !== 3 ||
          await page.locator("#vocab-detail .vocab-context-quote").count() !== 2) throw new Error("rich vocabulary fixture lost its long note, groups or contexts");
      await page.waitForTimeout(400);
      await rep.shot(page, s, "vocab-rich-detail", { fullPage: true });
    });

    await step("vocab-batch-bar", async () => {
      // Capture the fixed-height selection row in the viewport with its list.
      // Ctrl+click the row heads: the per-row checkbox was removed 2026-08-06
      // and a modified click on the row is the selection gesture now.
      const rows = page.locator("#vocab-list .vocab-card .notes-card-head");
      await rows.nth(0).click({ timeout: 3000, modifiers: ["Control"] });
      await rows.nth(1).click({ timeout: 3000, modifiers: ["Control"] });
      await page.waitForTimeout(400);
      await rep.shot(page, s, "vocab-batch-bar");
      await page.locator("#vocab-clear-selection").click({ timeout: 3000 }).catch(() => {});
    });

    await step("vocab-export-menu", async () => {
      await page.locator("#vocab-export-open").click({ timeout: 3000 });
      await page.waitForSelector(".vocab-export-menu:popover-open", { timeout: TIMEOUT_MS });
      await page.waitForTimeout(200);
      await rep.shot(page, s, "vocab-export-menu");
      await page.keyboard.press("Escape");
    });

    await step("notes-two-pane", async () => {
      await page.locator("#lib-tab-notes").click({ timeout: 3000 });
      await page.waitForSelector("#notes-list .notes-hit", { timeout: TIMEOUT_MS });
      await page.waitForTimeout(300);
      await page.locator("#notes-list .notes-hit-btn").first().click({ timeout: 3000 });
      await page.waitForTimeout(400);
      await rep.shot(page, s, "notes-two-pane", { fullPage: true });
    });

    await step("notes-same-page", async () => {
      await page.locator("#lib-tab-notes").click({ timeout: 3000 });
      await page.waitForSelector("#notes-list .notes-hit", { timeout: TIMEOUT_MS });
      await page.locator("#notes-list .notes-hit-btn").filter({ hasText: "这是第一条固定高亮" }).click();
      await page.waitForSelector("#notes-detail .notes-excerpt-jump");
      if (await page.locator("#notes-detail .notes-excerpt").count() !== 7) throw new Error("same-page excerpts missing or foreign item leaked");
      await rep.shot(page, s, "notes-same-page", { fullPage: true });
      await page.locator("#notes-detail .notes-excerpt-jump").filter({ hasText: "同一页的第 2 条摘录" }).click();
      await page.locator("#notes-detail .notes-excerpt-jump").filter({ hasText: "这是第一条固定高亮" }).click();
      const note = page.locator('#notes-detail .notes-excerpt[aria-current="true"] .notes-excerpt-note');
      if ((await note.innerText()).length < 300) throw new Error("long highlight note missing");
      await page.waitForTimeout(400);
      await rep.shot(page, s, "notes-long-note");
    });

    await step("narrow", async () => {
      // Below 860px the list pane IS the whole page by default (CSS hides
      // .vocab-detail-pane until body carries .lib-narrow-detail, which only
      // a row click sets) -- no click needed to land in the single-pane state.
      // `_qa=narrow` forces a real cross-document navigation back to #vocab
      // (goto()-to-fragment-only-difference risk, same gotcha documented in
      // ui-render-audit.mjs's runLibraryTheme).
      await page.setViewportSize({ width: 420, height: 860 });
      await page.goto(`chrome-extension://${extId}/library.html?_qa=narrow#vocab`, { waitUntil: "load", timeout: TIMEOUT_MS });
      await page.waitForSelector("#vocab-list .vocab-card", { timeout: TIMEOUT_MS }).catch(() => {});
      await page.waitForTimeout(400);
      await rep.shot(page, s, "narrow-vocab-list", { fullPage: true });
      recordCase({ viewport: 420 });
    });
  } catch (e) {
    s.failures.push(`library open: ${e.message}`);
  } finally {
    detach();
    await page.close().catch(() => {});
  }
}

// Continuous task through public UI. The page content and accounts are fixtures;
// creating/saving notes, searching, same-page jumps and returning to the source
// use the actual controls. Assertions are findings under the reporter contract.
async function driveJourney(context, worker, extId, rep) {
  const s = rep.surface("journey");
  const reader = await context.newPage();
  const libraries = new Map();
  const trackLibrary = page => { libraries.set(page, rep.attach(page, s)); return page; };
  let library = trackLibrary(await context.newPage());
  const detachReader = rep.attach(reader, s);
  const requireState = (ok, message) => { if (!ok) throw new Error(message); };
  const quotes = ["这是 QA 走查用的固定合成文章", "this section exists to create scroll depth"];
  const savedKeys = new Map();
  const waitForResult = async (read, message) => {
    const deadline = Date.now() + TIMEOUT_MS;
    for (;;) {
      const result = await read();
      if (result) return result;
      if (Date.now() >= deadline) throw new Error(message);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  };
  const marker = "QA 连续任务";
  try {
    const legacyOwner = await worker.evaluate(async () => {
      const rows = await chrome.storage.local.get("pbp_hl_qa-drive-note-2");
      return rows["pbp_hl_qa-drive-note-2"]?.items?.[0]?.owner;
    });
    requireState(legacyOwner === undefined, `legacy fixture was claimed before the tour: ${legacyOwner}`);
    // The tour counts exactly its own two notes on this article, and earlier
    // reader scenarios highlight the same article.
    await worker.evaluate(async url => {
      const rows = await chrome.storage.local.get(null);
      await chrome.storage.local.remove(Object.keys(rows).filter(key => key.startsWith("pbp_hl_") && rows[key]?.url === url));
    }, ARTICLE_URL);
    await seedPreviewData(worker);
    await reader.bringToFront();
    await reader.goto(`chrome-extension://${extId}/md-preview.html?k=${PREVIEW_KEY}`, { waitUntil: "load", timeout: TIMEOUT_MS });
    await reader.waitForSelector("#rendered-view [data-pb]", { timeout: TIMEOUT_MS });
    // Article paint precedes highlight binding and the asynchronous translation
    // cache restore. Wait for both before selecting; a cache hit can replace the
    // view and clear an earlier selection. Read the source via its actual toggle.
    await reader.waitForSelector("#hl-rail-section", { state: "attached", timeout: TIMEOUT_MS });
    await reader.waitForSelector("#tr-section", { state: "attached", timeout: TIMEOUT_MS });
    await reader.waitForFunction(() => !!_pbpTrState?.workReady, null, { timeout: TIMEOUT_MS });
    await reader.evaluate(() => { _pbpTrState.workReady.then(() => { window.qaReaderWorkReady = true; }); });
    await reader.waitForFunction(() => window.qaReaderWorkReady === true, null, { timeout: TIMEOUT_MS });
    const original = reader.locator('#tr-view-toggle [data-tr-mode="original"]');
    if (await original.isVisible()) {
      await original.click();
      await reader.waitForFunction(() => !document.body.classList.contains("tr-only"), null, { timeout: TIMEOUT_MS });
    }
    for (const [i, quote] of quotes.entries()) {
      requireState(await reader.evaluate(selectInRendered, quote), `reader selection ${i + 1} missing`);
      await reader.keyboard.press("n");
      const note = `${marker} ${i + 1}：通过阅读器保存，再从笔记页找回。`;
      await reader.locator("#pb-hl-card:popover-open .hl-card-note").fill(note, { timeout: TIMEOUT_MS });
      await reader.locator("#pb-hl-card .hl-card-save").click();
      const saved = await waitForResult(() => reader.evaluate(async ({ note, quote, url }) => {
        const key = pbpNotesArticleKey(url);
        const record = (await chrome.storage.local.get(key))[key];
        const item = record?.items.find(it => it.note === note && it.quote === quote && it.owner === "acct_qa");
        return record?.url === url && item?.id && key + "#" + item.id;
      }, { note, quote, url: ARTICLE_URL }), "reader did not persist the saved note");
      savedKeys.set(quote, saved);
      await reader.keyboard.press("Escape");
    }
    await rep.shot(reader, s, "reader-saved-notes");
    const titleText = await reader.locator('#preview-title').innerText();
    for (const locale of ["en","zh_CN","zh_TW","zh_HK","ja","de","fr","pl","ru"]) {
      await reader.evaluate(async lang => { await chrome.storage.local.set({optLang:lang}); initI18n(); await pbpI18nReady(); }, locale);
      await seedPreviewData(worker); // Preview handoff slots are consumed on load.
      await reader.reload();
      // The section is on the rail from the first frame (count blank while
      // storage is read, "(0)" before the restore); wait for the restored two.
      await reader.waitForFunction(()=>document.querySelector('#hl-rail-section .rail-sec-count')?.textContent==='(2)');
      for (const mode of ["light","dark"]) for (const width of [320,1280]) {
        await reader.setViewportSize({width,height:900});
        await reader.evaluate(({mode,titleText}) => { pbpReaderSchemeSet(mode); document.getElementById('preview-title').textContent=titleText+' — '+titleText; }, {mode,titleText});
        requireState(await reader.evaluate(mode => getComputedStyle(document.documentElement).colorScheme === mode, mode), 'reader color scheme was not applied');
        if (width === 320 && await reader.locator('#rail-toggle').getAttribute('aria-expanded') !== 'true') await reader.locator('#rail-toggle').click();
        const section=reader.locator('#hl-rail-section');
        // A fixed 220ms sleep can sample before the 200ms animation's finish
        // callback on a busy renderer. Wait for the actual settled fold state.
        const waitSettled=()=>reader.waitForFunction(()=>!document.getElementById('hl-rail-section').style.height,null,{timeout:2000});
        await waitSettled();
        if (await section.evaluate(el=>el.classList.contains('rail-collapsed'))) {
          await section.locator('.rail-sec-head').click();
          await waitSettled();
        }
        await section.locator('.rail-sec-head').click();
        await reader.waitForFunction(()=>{
          const el=document.getElementById('hl-rail-section');
          return el.classList.contains('rail-collapsed') && !el.style.height && el.querySelector('.hl-list').getBoundingClientRect().height===0;
        },null,{timeout:2000});
        const geometry=await section.evaluate(el=>{
          const box=selector=>el.querySelector(selector).getBoundingClientRect().toJSON();
          return {label:box('.rail-sec-label'),count:box('.rail-sec-count'),copy:box('#hl-rail-copy'),book:box('.rail-sec-open:not(#hl-rail-copy)'),list:box('.hl-list'),total:el.querySelector('.rail-sec-count').textContent};
        });
        requireState(geometry.count.left-geometry.label.right<=6 && geometry.count.left>=geometry.label.right-1, 'highlight count separated from label');
        requireState(geometry.copy.width>=20 && geometry.book.width>=20 && Math.abs(geometry.copy.top-geometry.book.top)<1 && geometry.copy.right<=geometry.book.left, 'collapsed header actions hidden, overlapping or misordered');
        requireState(geometry.total==='(2)' && geometry.list.height===0, `fold hid total or left list visible: ${locale}/${mode}/${width} total=${geometry.total} height=${geometry.list.height}`);
        requireState(await reader.locator('#rail-settings-btn').evaluate(el=>{
          const svg = el.querySelector('svg');
          return el.closest('.rail-ident') && el.getBoundingClientRect().top===document.getElementById('preview-title').getBoundingClientRect().top
            && svg?.getBoundingClientRect().width > 0 && svg.getBoundingClientRect().height > 0;
        }), 'settings icon is not visible beside the title');
        if(locale==='zh_CN') await rep.shot(reader,s,`rail-${mode}-${width}`);
        await section.locator('.rail-sec-head').click();
        await waitSettled();
      }
    }
    await reader.evaluate(() => {
      window.qaOriginalClipboard=navigator.clipboard.writeText.bind(navigator.clipboard);
      navigator.clipboard.writeText=async text=>{ if(window.qaClipboardFailure) throw new Error('QA_EXPECTED_CLIPBOARD_FAILURE'); window.qaCopiedHighlights=text; };
    });
    await reader.locator('#hl-rail-section .rail-sec-head').click();
    // Copy reads committed items through the highlight write queue first
    // (pbpHlExportItems, 326b57be), so the clipboard write and the status
    // land after the click resolves: wait for the outcome, then judge it.
    await reader.locator('#hl-rail-copy').click();
    await reader.waitForFunction(()=>typeof window.qaCopiedHighlights==='string' || !!document.getElementById('copy-status')?.textContent, null, { timeout: TIMEOUT_MS }).catch(()=>{});
    requireState(await reader.evaluate(quotes=>typeof window.qaCopiedHighlights==='string' && quotes.every(q=>window.qaCopiedHighlights.includes(q)) && !!document.querySelector('#hl-rail-copy svg') && !document.querySelector('#hl-rail-copy').textContent.trim(),quotes), 'collapsed copy omitted highlights or replaced its icon');
    await reader.evaluate(()=>{window.qaClipboardFailure=true;});
    await reader.locator('#hl-rail-copy').click();
    await reader.waitForFunction(()=>document.getElementById('copy-status')?.textContent===t('mdPreviewFailed'), null, { timeout: TIMEOUT_MS }).catch(()=>{});
    requireState(await reader.evaluate(()=>!!document.querySelector('#hl-rail-copy svg') && document.getElementById('copy-status').textContent===t('mdPreviewFailed')), 'copy failure destroyed icon or was not announced');
    await reader.evaluate(()=>{navigator.clipboard.writeText=qaOriginalClipboard;});
    await reader.waitForFunction(()=>document.querySelector('#hl-rail-copy').title===t('hlCopyMd'));
    requireState(await reader.locator('#hl-rail-section').evaluate(el=>el.classList.contains('rail-collapsed')), 'copy click toggled highlights');
    const book = reader.locator('#hl-rail-section .rail-sec-open:not(#hl-rail-copy)');
    const notesUrl = `chrome-extension://${extId}/library.html#notes`;
    const openDistinctNotes = async (quote, repeat = false) => {
      const key = savedKeys.get(quote);
      requireState(!quote || typeof key === "string" && key.length > 0, "no stored row key for the expected excerpt");
      await reader.bringToFront();
      requireState(await reader.evaluate(({ quote, key, url }) => {
        const list = document.getElementById("hl-list");
        const row = list.querySelector('[aria-current="true"]') || list.firstElementChild;
        if (!quote) return !row;
        return _pbpHlState?.url === url && !_pbpHlOwnerPending && _pbpHlOwner === "acct_qa" &&
          row?.querySelector(".hl-item-quote")?.textContent === quote && _pbpHlKey(url) + "#" + row.dataset.hlId === key;
      }, { quote, key, url: ARTICLE_URL }), "the reader rail, current owner and stored excerpt do not agree");
      const countNotesTabs = () => worker.evaluate(async () =>
        (await chrome.tabs.query({ url: chrome.runtime.getURL("library.html") + "*" })).length);
      const before = await countNotesTabs();
      const [page] = await Promise.all([context.waitForEvent("page", { timeout: TIMEOUT_MS }),
        repeat ? book.evaluate(button => { button.click(); button.click(); }) : book.click()]);
      trackLibrary(page);
      await page.waitForURL(notesUrl, { timeout: TIMEOUT_MS });
      requireState(await page.evaluate(async id => globalThis.chrome?.runtime?.id === id && !!chrome.storage?.local &&
        Number.isInteger((await chrome.tabs?.getCurrent?.())?.id), extId), "reader opened a page without extension tab APIs");
      requireState(await page.evaluate(() => {
        const opened = new URL(performance.getEntriesByType("navigation")[0].name);
        return opened.pathname === "/library.html" && (!opened.hash || opened.hash === "#notes") &&
          (!opened.search || /^\?readerNote=[\da-f-]{36}$/.test(opened.search));
      }), "reader exposed context in the initial library address");
      await page.waitForFunction(({ quote, key, url }) => {
        if (document.querySelector("#lib-tab-notes")?.getAttribute("aria-selected") !== "true" ||
            document.querySelector("#notes-list")?.getAttribute("aria-busy") !== "false") return false;
        const current = document.querySelector('#notes-detail .notes-excerpt[aria-current="true"]');
        const row = document.querySelector('#notes-list .notes-hit[aria-current="true"]');
        if (!quote) return !row && !current && !document.querySelector("#notes-detail-empty").hidden &&
          !!document.querySelector("#notes-list .notes-hit-btn");
        return current?.querySelector(".notes-excerpt-quote")?.textContent === quote &&
          current.dataset.notesKey === key && row?.dataset.notesKey === key && document.querySelector(".notes-detail-link")?.href === url;
      }, { quote, key, url: ARTICLE_URL }, { timeout: TIMEOUT_MS });
      requireState(await countNotesTabs() === before + 1, "one handoff created multiple library tabs");
      return page;
    };

    // A library opened from Ask can retain its query after switching views.
    // Leave an unsaved word form on that page before following the reader.
    const vocab = library;
    const vocabUrl = `chrome-extension://${extId}/library.html?askSession=qa-notes-journey#vocab`;
    await vocab.goto(vocabUrl);
    await vocab.locator("#vocab-list .notes-card-head").filter({ hasText: "serendipity" }).click();
    const lemma = vocab.locator(".vocab-lemma-input");
    await lemma.fill("unsaved word form");
    const vocabDocument = await vocab.evaluate(() => performance.timeOrigin);

    // A library loaded before the extension update has no receiver. Keep
    // its actual Notes document open with only that app entry point absent.
    const older = trackLibrary(await context.newPage());
    await older.goto(notesUrl);
    await older.locator("#notes-list .notes-hit-btn").first().waitFor();
    const olderDocument = await older.evaluate(() => { window.pbpAcceptReaderNote = undefined; return performance.timeOrigin; });
    const notes = await openDistinctNotes(quotes[0]);
    requireState(await reader.locator('#hl-rail-section').evaluate(el=>el.classList.contains('rail-collapsed')), 'library click toggled highlights');
    requireState(vocab.url() === vocabUrl && await vocab.evaluate(() => performance.timeOrigin) === vocabDocument &&
      await lemma.inputValue() === "unsaved word form", "reader handoff disturbed the vocabulary draft or its query");
    requireState(await older.evaluate(() => performance.timeOrigin) === olderDocument && await older.locator("#notes-detail-empty").isVisible(),
      "reader reused or reloaded the library without a receiver");

    // Put the reader in another window and leave Notes inactive behind
    // Vocabulary. Only reusing the same receiver can reactivate this tab.
    const notesId = await notes.evaluate(async () => (await chrome.tabs.getCurrent()).id);
    const notesDocument = await notes.evaluate(() => performance.timeOrigin);
    const readerId = await reader.evaluate(async () => (await chrome.tabs.getCurrent()).id);
    const readerWindow = await worker.evaluate(async tabId =>
      (await chrome.windows.create({ tabId, width: 1280, height: 900 })).id, readerId);
    await vocab.bringToFront();
    await reader.bringToFront();
    await worker.evaluate(id => chrome.windows.update(id, { focused: true }), readerWindow);
    // Headless Chrome can activate a tab without handing off the desktop window.
    // The registered, headed journey checks the actual foreground window too.
    const isForegroundTab = id => worker.evaluate(async ({ id, headless }) => {
      const tab = await chrome.tabs.get(id);
      const front = await chrome.windows.getLastFocused();
      return tab.active && (headless || (front.focused && front.id === tab.windowId));
    }, { id, headless: CONFIG.headless });
    if (CONFIG.headless) s.notes.push("The headless run checks tab activation and saved data. The headed journey also checks desktop window focus.");
    await waitForResult(() => isForegroundTab(readerId), "cross-window handoff did not start in the reader window");
    requireState(!await worker.evaluate(async id => (await chrome.tabs.get(id)).active, notesId), "cross-window Notes tab was not inactive");
    await book.click();
    await waitForResult(() => isForegroundTab(notesId), "cross-window Notes did not become the foreground tab");
    requireState(await notes.evaluate(() => performance.timeOrigin) === notesDocument && notes.url() === notesUrl,
      "cross-window reuse navigated the existing Notes document");

    // The tab can be active in a background window even when focusing that
    // window fails. Leave the reader in front and reject only its focus call.
    await reader.bringToFront();
    await worker.evaluate(id => chrome.windows.update(id, { focused: true }), readerWindow);
    await waitForResult(() => isForegroundTab(readerId), "reader window was not focused before the failed handoff");
    await notes.locator('#notes-list[aria-busy="false"] .notes-hit[aria-current="true"] .notes-hit-btn').waitFor({ timeout: TIMEOUT_MS });
    await reader.evaluate(() => {
      window.qaFocusWindow = chrome.windows.update;
      chrome.windows.update = async id => { window.qaRefusedWindow = id; throw new Error("QA focus failure"); };
    });
    try {
      const fallback = await openDistinctNotes(quotes[0]);
      const targetWindow = await notes.evaluate(async () => (await chrome.tabs.getCurrent()).windowId);
      const tab = await fallback.evaluate(() => chrome.tabs.getCurrent());
      requireState(await reader.evaluate(() => window.qaRefusedWindow) === targetWindow && tab.windowId === readerWindow,
        "focus failure did not open Notes in the reader window");
      await waitForResult(() => isForegroundTab(tab.id), "the fallback Notes tab did not reach the foreground");
      await fallback.close();
    } finally {
      await reader.evaluate(() => { chrome.windows.update = window.qaFocusWindow; delete window.qaFocusWindow; });
    }

    // The canonical Notes tab is now busy on a different article. Preserve
    // the editor, its caret, the list filters and an independent batch selection.
    const otherQuote = "第二条固定高亮";
    await notes.locator("#notes-filter").fill(otherQuote);
    await notes.locator('#notes-color-filters [data-color="3"]').click();
    const otherRow = notes.locator("#notes-list .notes-hit-btn").filter({ hasText: otherQuote });
    await otherRow.click();
    await otherRow.click({ modifiers: ["Control"] });
    await notes.locator('#notes-detail [aria-current="true"] .notes-note-edit').click();
    const draft = notes.locator("#notes-detail textarea");
    await draft.fill("unsaved excerpt note");
    await draft.evaluate(el => el.setSelectionRange(2, 6, "backward"));

    // Reload the old document to install the current receiver. Hold its real
    // storage scan so the reader must move on, then release the stale result.
    await older.reload();
    await older.locator("#notes-list .notes-hit-btn").first().waitFor();
    await older.evaluate(() => {
      const scan = _pbpNotesScan, accept = pbpAcceptReaderNote;
      const gate = new Promise(resolve => { window.qaReleaseScan = resolve; });
      _pbpNotesScan = async () => {
        const rows = await scan();
        window.qaReaderScanWaiting = true;
        await gate;
        return rows;
      };
      window.pbpAcceptReaderNote = Object.assign((...args) => (window.qaPendingAccept = accept(...args)), accept);
    });
    await reader.bringToFront();
    const rail = reader.locator("#hl-rail-section");
    await rail.locator(".rail-sec-head").click();
    await rail.locator(".hl-item-main").filter({ hasText: quotes[1] }).click();
    library = await openDistinctNotes(quotes[1], true);
    requireState(await older.evaluate(async () => {
      window.qaReleaseScan();
      return window.qaReaderScanWaiting && await window.qaPendingAccept === false && !document.getElementById("notes-detail-empty").hidden;
    }), "the delayed receiver selected a row after the reader opened another tab");
    await older.close();
    requireState(notes.url() === notesUrl && await notes.evaluate(() => performance.timeOrigin) === notesDocument &&
      await notes.locator("#notes-filter").inputValue() === otherQuote &&
      await notes.locator('#notes-color-filters [data-color="3"]').getAttribute("aria-pressed") === "true" &&
      await notes.locator('#notes-list [aria-selected="true"][aria-current="true"]').count() === 1 &&
      await draft.evaluate(el => el === document.activeElement && el.value === "unsaved excerpt note" &&
        el.selectionStart === 2 && el.selectionEnd === 6 && el.selectionDirection === "backward"),
    "reader handoff changed the other article, draft, text selection or filters");
    await reader.evaluate(()=>{document.getElementById('preview-title').textContent='QA 走查用固定文章 — Serendipity in Systems';});
    s.notes.push('PASS: 36 rail layouts, collapsed copy, and opening the default or selected excerpt while other library drafts and filters survive.');

    await library.bringToFront();
    await library.waitForSelector("#notes-list .notes-hit-btn", { timeout: TIMEOUT_MS });
    const listText = await library.locator("#notes-list").innerText();
    requireState(!listText.includes("FOREIGN_"), "foreign-owner highlight leaked into current account");
    requireState(listText.includes("第二条固定高亮"), "legacy ownerless highlight missing");
    await library.locator("#notes-filter").fill(marker);
    await library.waitForFunction(() => document.querySelectorAll("#notes-list .notes-hit").length === 2, null, { timeout: TIMEOUT_MS });
    await library.locator("#notes-list .notes-hit-btn").first().click();
    for (const quote of quotes) requireState(await library.locator("#notes-detail .notes-excerpt").filter({ hasText: quote }).count() === 1, "saved notes not shown together on the same page");
    const jump = library.locator("#notes-detail .notes-excerpt-jump").first();
    const targetQuote = await jump.innerText();
    await jump.click();
    requireState((await library.locator('#notes-detail .notes-excerpt[aria-current="true"] .notes-excerpt-quote').innerText()) === targetQuote, "same-page jump did not select the target excerpt");
    await rep.shot(library, s, "find-and-read-same-page", { fullPage: true });

    // Recolour via the real menu; the already-open reader must absorb the
    // write and repaint its Range, with the saved note/anchor unchanged.
    const target = await library.evaluate(() => {
      const h = _pbpNotesFindHit(_pbpNotesSelectedKey);
      return { key: h.key, record: h.row.key, item: h.item };
    });
    const targetTrigger = library.locator(`.notes-excerpt-color[data-notes-key="${target.key}"]`);
    await targetTrigger.click();
    await library.locator('.notes-color-menu:popover-open').waitFor();
    requireState(await library.locator('.notes-color-choice').count() === 5, "five color choices missing");
    await rep.shot(library, s, "color-menu");
    await library.keyboard.press("Escape");
    requireState(await targetTrigger.evaluate(el => document.activeElement === el), "Escape did not restore color trigger focus");
    await targetTrigger.click();
    await library.keyboard.press("End");
    await library.keyboard.press("ArrowUp");
    requireState(await library.evaluate(() => document.activeElement?.dataset.color === "4"), "keyboard color navigation failed");
    await library.keyboard.press("Enter");
    await reader.waitForFunction(id => _pbpHlState?.ranges[id]?.color === 4, target.item.id, { timeout: TIMEOUT_MS });
    const recolored = await worker.evaluate(async ({ record, id }) => (await chrome.storage.local.get(record))[record].items.find(it => it.id === id),
      { record: target.record, id: target.item.id });
    requireState(JSON.stringify({ ...recolored, color: target.item.color }) === JSON.stringify(target.item), "recolor overwrote note or anchor fields");
    await library.waitForFunction(key => document.activeElement?.dataset.notesKey === key && document.activeElement.classList.contains("notes-excerpt-color"), target.key);
    await rep.shot(library, s, "color-saved");
    await library.waitForTimeout(350); // settle the storage-driven refresh
    await library.evaluate(() => {
      window.__qaColorSet = chrome.storage.local.set;
      chrome.storage.local.set = async () => { throw new Error("QA storage failure"); };
    });
    try {
      await targetTrigger.click();
      await library.locator('.notes-color-choice[data-color="5"]').click();
      await library.waitForFunction(() => document.getElementById("notes-status")?.textContent.includes(t("notesColorFailed")));
      requireState(await library.locator('.notes-color-choice[data-color="4"]').getAttribute("aria-checked") === "true", "failed save changed the color indicator");
      requireState(await reader.evaluate(id => _pbpHlState.ranges[id]?.color === 4, target.item.id), "failed save changed reader paint");
      await rep.shot(library, s, "color-save-failed");
    } finally {
      await library.evaluate(() => { chrome.storage.local.set = window.__qaColorSet; delete window.__qaColorSet; });
    }
    await library.locator('.notes-color-choice[data-color="3"]').click();
    await reader.waitForFunction(id => _pbpHlState?.ranges[id]?.color === 3, target.item.id);
    await library.waitForFunction(() => !document.querySelector('.notes-color-menu:popover-open'));

    // Edit the same stored highlight through the library's public controls.
    // A storage failure must preserve the draft; retry only changes note.
    const excerpt = library.locator(`.notes-excerpt[data-notes-key="${target.key}"]`);
    await excerpt.locator('.notes-note-edit').click();
    const editedNote = `${marker}：在详情编辑并重试保存。`;
    await excerpt.locator('textarea').fill(editedNote);
    await library.evaluate(() => {
      window.__qaNoteSet = chrome.storage.local.set;
      chrome.storage.local.set = async () => { throw new Error("QA note storage failure"); };
    });
    try {
      await excerpt.locator('button[type="submit"]').click();
      await excerpt.locator('[role="alert"]').filter({hasText:await library.evaluate(()=>t("notesEditFailed"))}).waitFor();
      requireState(await excerpt.locator('textarea').inputValue() === editedNote, "failed note write discarded draft");
      await rep.shot(library,s,"note-edit-failed-draft-kept");
    } finally {
      await library.evaluate(() => { chrome.storage.local.set = window.__qaNoteSet; delete window.__qaNoteSet; });
    }
    const beforeEdit = await worker.evaluate(async ({record,id})=>(await chrome.storage.local.get(record))[record].items.find(it=>it.id===id),{record:target.record,id:target.item.id});
    await excerpt.locator('textarea').press('Control+Enter');
    await excerpt.locator('.notes-note-edit').waitFor();
    await reader.waitForFunction(({id,note})=>_pbpHlState?.items.some(it=>it.id===id&&it.note===note),{id:target.item.id,note:editedNote});
    const afterEdit=await worker.evaluate(async ({record,id})=>(await chrome.storage.local.get(record))[record].items.find(it=>it.id===id),{record:target.record,id:target.item.id});
    requireState(JSON.stringify({...afterEdit,note:beforeEdit.note})===JSON.stringify(beforeEdit),"note edit overwrote highlight metadata");
    const queuedNote=await worker.evaluate(async ({record,id})=>{
      const owner=await pbpVocabCurrentOwner();
      const rows=await pbpCreateNotesSyncStore().listOutbox(owner);
      return rows.find(row=>row.event.recordKey===record+"|"+encodeURIComponent(id))?.event;
    },{record:target.record,id:target.item.id});
    requireState(queuedNote?.value?.item?.note===editedNote,"library note edit did not persist its sync intent");
    await excerpt.locator('.notes-note-edit').click();
    await excerpt.locator('textarea').fill('QA cancelled draft');
    // Hold a real refresh across Escape. The returned list must reflect the
    // edit button the user just focused even when the scan started earlier.
    await library.evaluate(() => {
      const scan = _pbpNotesScan;
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      _pbpNotesScan = async () => {
        _pbpNotesScan = scan;
        await gate;
        return scan();
      };
      const refreshed = _pbpNotesRefreshPreservingState();
      window.qaFinishNoteRefresh = async () => { release(); await refreshed; };
    });
    try {
      await excerpt.locator('textarea').press('Escape');
    } finally {
      await library.evaluate(async () => {
        await window.qaFinishNoteRefresh();
        delete window.qaFinishNoteRefresh;
      });
    }
    requireState(await excerpt.locator('.notes-excerpt-note-text').innerText()===editedNote,"cancel changed saved note");
    requireState(await excerpt.locator('.notes-note-edit').evaluate(el=>document.activeElement===el),"cancel lost edit focus");
    await rep.shot(library,s,"note-edit-saved");

    const [source] = await Promise.all([
      context.waitForEvent("page", { timeout: TIMEOUT_MS }),
      library.locator(".notes-detail-link").click(),
    ]);
    const detachSource = rep.attach(source, s);
    try {
      await source.waitForURL(ARTICLE_URL, { timeout: TIMEOUT_MS });
      await source.waitForSelector("main h1", { timeout: TIMEOUT_MS });
      await rep.shot(source, s, "return-to-source");
    } finally { detachSource(); await source.close(); }

    await library.setViewportSize({ width: 420, height: 860 });
    await library.goto(`chrome-extension://${extId}/library.html?_qa=journey-narrow#notes`, { waitUntil: "load", timeout: TIMEOUT_MS });
    await library.locator("#notes-filter").fill(marker);
    await library.waitForFunction(() => document.querySelectorAll("#notes-list .notes-hit").length === 2, null, { timeout: TIMEOUT_MS });
    await library.locator("#notes-list .notes-hit-btn").first().click();
    await rep.shot(library, s, "narrow-notes-detail");
    await library.locator(".notes-detail-back").click();
    requireState(await library.locator("#notes-list .notes-hit-btn").first().isVisible(), "narrow back did not restore the index");
    requireState(await library.evaluate(() => !!document.activeElement?.matches(".notes-hit-btn")), "narrow back lost row focus");

    await library.locator('#notes-color-filters [data-color="3"]').click();
    const filteredRow = library.locator(`.notes-hit[data-notes-key="${target.key}"] .notes-hit-btn`);
    await filteredRow.click();
    await library.locator(`.notes-excerpt-color[data-notes-key="${target.key}"]`).click();
    await library.locator('.notes-color-choice[data-color="5"]').click();
    await library.waitForFunction(() => document.getElementById("notes-status")?.textContent.includes(t("notesColorFiltered")));
    requireState(await filteredRow.count() === 0, "recolored item remained in the old color filter");
    requireState(await library.evaluate(() => document.activeElement !== document.body && !!document.activeElement?.getClientRects().length), "filter disappearance lost keyboard focus");
    await rep.shot(library, s, "color-filter-disappearance");
    const backAfterColor = library.locator(".notes-detail-back");
    if (await backAfterColor.isVisible()) await backAfterColor.click();
    await library.locator('#notes-color-filters [data-color="all"]').click();

    await library.locator('#notes-color-filters [data-color="1"]').click();
    await library.locator('#notes-filter').fill('QA impossible search 20261007');
    await library.locator('#notes-empty button').click();
    requireState(await library.locator('#notes-filter').inputValue()==='',"notes search was not cleared");
    requireState(await library.locator('#notes-color-filters [data-color="all"]').getAttribute('aria-pressed')==='true',"notes colors were not cleared");
    requireState(await library.locator('#notes-filter').evaluate(el=>document.activeElement===el),"notes reset lost search focus");

    await library.setViewportSize({ width: 1280, height: 900 });
    await library.locator("#notes-filter").fill("");
    await library.locator("#lib-tab-vocab").click();
    await library.waitForSelector("#vocab-list .vocab-card", { timeout: TIMEOUT_MS });
    await library.setViewportSize({width:320,height:860});
    await library.locator('#vocab-filter-narrow').click();
    await library.locator('#vocab-stat-known').click();
    await library.keyboard.press('Escape');
    const sortBefore=await library.locator('#vocab-sort').inputValue();
    await library.locator('#vocab-search').fill('QA impossible word 20261007');
    await library.locator('#vocab-clear-filters').click();
    requireState(await library.locator('#vocab-search').inputValue()===''&&await library.locator('#vocab-status-filter').inputValue()==='',"vocab combined filters were not cleared");
    requireState(await library.locator('#vocab-sort').inputValue()===sortBefore,"filter reset changed sort");
    requireState(await library.locator('#vocab-search').evaluate(el=>document.activeElement===el),"vocab reset lost search focus");
    await library.waitForSelector('#vocab-list .vocab-card');
    await rep.shot(library,s,'narrow-filter-recovery');
    await library.setViewportSize({width:1280,height:900});
    requireState(!(await library.locator("#vocab-list").innerText()).includes("account-separate"), "foreign vocabulary leaked into current account");
    await worker.evaluate(async token => chrome.storage.local.set({ personalLibraryAccount: token.split(":")[0] }), FAKE_OTHER_TOKEN);
    await library.locator("#vocab-list .notes-card-head").filter({ hasText: "account-separate" }).waitFor({ timeout: TIMEOUT_MS });
    requireState(await library.locator("#vocab-list .vocab-card").count() === 1, "previous owner's vocabulary survived account switch");
    await library.locator("#lib-tab-notes").click();
    await library.locator("#notes-list .notes-hit-btn").filter({ hasText: "FOREIGN_OWNER_ONLY" }).waitFor({ timeout: TIMEOUT_MS });
    const otherText = await library.locator("#notes-list").innerText();
    requireState(otherText.includes("FOREIGN_IN_SHARED_PAGE") && otherText.includes("第二条固定高亮"), "foreign/legacy fixture visibility incorrect after account switch");
    requireState(!otherText.includes(marker) && !otherText.includes("这是第一条固定高亮"), "previous owner's notes survived account switch");
    await rep.shot(library, s, "other-account-isolated");
    await worker.evaluate(async token => chrome.storage.local.set({ personalLibraryAccount: token.split(":")[0] }), FAKE_TOKEN);
    await library.locator("#notes-list .notes-hit-btn").filter({ hasText: marker }).first().waitFor({ timeout: TIMEOUT_MS });
    requireState(!(await library.locator("#notes-list").innerText()).includes("FOREIGN_"), "foreign notes survived switching back");
    // Reopen the same article as a pre-ID record. Its stored order is the
    // reverse of the rail, and both rows are ownerless and have no id.
    const legacyNote = "QA legacy rail selection";
    const legacyFixture = await worker.evaluate(async ({ url, quote, note }) => {
      const key = pbpNotesArticleKey(url);
      const record = (await chrome.storage.local.get(key))[key];
      const items = [...record.items].reverse().map(item => {
        const legacy = { ...item };
        delete legacy.id;
        delete legacy.owner;
        if (legacy.quote === quote) legacy.note = note;
        return legacy;
      });
      const index = items.findIndex(item => item.note === note);
      if (index < 0) throw new Error("legacy fixture has no selected excerpt");
      await chrome.storage.local.set({ [key]: { v: 1, url, title: record.title, items } });
      return { key, rowKey: key + "#i" + index, original: record };
    }, { url: ARTICLE_URL, quote: quotes[1], note: legacyNote });
    try {
      savedKeys.set(quotes[1], legacyFixture.rowKey);
      await library.locator("#notes-filter").fill(marker);
      await reader.bringToFront();
      await rail.locator(".hl-item").filter({ hasText: legacyNote }).locator(".hl-item-main").click();
      const legacyPage = await openDistinctNotes(quotes[1]);
      requireState((await legacyPage.locator('#notes-detail .notes-excerpt[aria-current="true"]').innerText()).includes(legacyNote),
        "the library opened the wrong pre-ID note");
    } finally {
      await worker.evaluate(({ key, original }) => chrome.storage.local.set({ [key]: original }), legacyFixture);
    }
    // Both colours are present after the recolour and account round trip.
    // An empty rail has no excerpt to hand off, even if the library has notes.
    await reader.bringToFront();
    const enabledColors = rail.locator('.hl-filter-dot:visible[aria-pressed="true"]');
    await enabledColors.nth(1).waitFor();
    const colors = await enabledColors.evaluateAll(buttons => buttons.map(b => b.dataset.color));
    for (const color of colors) await rail.locator(`.hl-filter-dot[data-color="${color}"]`).click();
    requireState(await rail.locator(".hl-item").count() === 0, "rail still shows a highlight");
    await openDistinctNotes(null);
    s.notes.push("PASS：阅读器保存两条笔记 → 搜索找回 → 同页连续阅读/跳转 → 原文；窄屏返回恢复焦点；切换账号隔离生词与笔记，保留 legacy ownerless 可见性。");
  } catch (e) {
    s.failures.push(`journey: ${e.message}`);
    await rep.shot(reader, s, "reader-failure-state").catch(() => {});
    await rep.shot(library, s, "failure-state").catch(() => {});
  } finally {
    // Keep subsequent surfaces independent even if a journey assertion fails.
    await worker.evaluate(async token => chrome.storage.local.set({ personalLibraryAccount: token.split(":")[0] }), FAKE_TOKEN);
    // The tour ends on the reader's dark override, which outranks optTheme.
    await reader.evaluate(() => pbpReaderSchemeSet("auto")).catch(() => {});
    detachReader();
    await reader.close().catch(() => {});
    for (const [page, detach] of libraries) {
      detach();
      await page.close().catch(() => {});
    }
  }
}

// Select the first occurrence of `text` inside #rendered-view so keyboard
// shortcuts that read the selection (d / e / 1-5) have a target.
function selectInRendered(needle) {
  const root = document.getElementById("rendered-view");
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    const i = node.textContent.indexOf(needle);
    if (i < 0) continue;
    const range = document.createRange();
    range.setStart(node, i);
    range.setEnd(node, i + needle.length);
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    node.parentElement.scrollIntoView({ block: "center", behavior: "instant" });
    return true;
  }
  return false;
}

// Real pointer events are essential here: dispatchEvent skips the native
// popover light-dismiss that Chrome 153 moved from pointerup to click.
// Run both defaults and --click-dismiss with --check to catch that regression.
async function driveSelection(context, worker, extId, rep) {
  const s = rep.surface("selection");
  const page = await context.newPage();
  const detach = rep.attach(page, s);
  const open = () => page.evaluate(() => !!document.querySelector("#pb-hl-bar:popover-open"));
  const clear = () => page.evaluate(() => { _pbpHlHideBar(); getSelection().removeAllRanges(); });
  const check = async (name, fn) => {
    try { await fn(); s.notes.push(`PASS ${name}`); }
    catch (e) { s.failures.push(`${name}: ${e.message}`); }
  };
  const want = async (expected) => {
    // Allow the deferred task and native toggle/click processing to finish;
    // measuring synchronously in mouseup would falsely pass the old code.
    await page.waitForTimeout(120);
    if (await open() !== expected) throw new Error(`toolbar open must be ${expected}`);
  };
  const coords = (timeline) => page.evaluate((timeline) => {
    const root = document.querySelector(timeline ? ".pbv-row" : "#rendered-view");
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const i = node.textContent.indexOf("serendipity");
      if (i < 0) continue;
      // Skip text the view hides: the translation view is remembered per URL
      // (the preview surface leaves it translation-only), and a hidden
      // original measured 0 x 0, so the drag landed on the rail at (0, 0).
      if (!node.parentElement.getClientRects().length) continue;
      node.parentElement.scrollIntoView({ block: "center", behavior: "instant" });
      const range = document.createRange();
      range.setStart(node, i); range.setEnd(node, i + 11);
      const b = range.getBoundingClientRect();
      if (!(b.width > 0)) continue;
      return { x: b.x, y: b.y + b.height / 2, w: b.width };
    }
    throw new Error("selection fixture missing");
  }, timeline);
  try {
    await worker.evaluate(() => chrome.storage.local.set({ selectionTrigger: "icon" }));
    await seedPreviewData(worker);
    await page.goto(`chrome-extension://${extId}/md-preview.html?k=${PREVIEW_KEY}`);
    await page.waitForFunction(() => typeof _pbpHlState !== "undefined" && !!_pbpHlState);
    for (const timeline of [false, true]) {
      if (timeline) await page.evaluate(() => {
        _pbpHlHideBar(); getSelection().removeAllRanges();
        document.getElementById("rendered-view").hidden = true;
        const list = document.createElement("div");
        list.className = "pbv-list";
        list.style.cssText = "position:absolute;top:180px;left:350px;width:500px;padding:20px;font-size:20px;background:var(--bg)";
        const row = document.createElement("div");
        row.className = "pbv-row"; row.dataset.from = "0";
        row.textContent = "Synthetic subtitle serendipity in this caption.";
        list.append(row); document.body.append(list);
      });
      const c = await coords(timeline), host = timeline ? "caption" : "article";
      await check(`${host} drag survives click`, async () => {
        await clear(); await page.mouse.move(c.x + 1, c.y); await page.mouse.down();
        await page.mouse.move(c.x + c.w - 1, c.y, { steps: 8 }); await page.mouse.up();
        await want(true);
      });
      await check(`${host} double-click survives click`, async () => {
        await clear(); await page.mouse.dblclick(c.x + c.w / 2, c.y); await want(true);
      });
      await check(`${host} Esc dismisses`, async () => {
        await page.keyboard.press("Escape"); await want(false);
      });
      await check(`${host} right-click does not open`, async () => {
        // Keep the same noncollapsed selection: the old handler erroneously
        // opens it on any mouseup, including the context menu gesture.
        await page.mouse.click(c.x + c.w / 2, c.y, { button: "right" }); await want(false);
        await page.keyboard.press("Escape");
      });
      await check(`${host} outside click dismisses`, async () => {
        await clear(); await page.mouse.dblclick(c.x + c.w / 2, c.y); await want(true);
        await page.mouse.click(1230, 500); await want(false);
      });
      await rep.shot(page, s, host);
    }
  } catch (e) { s.failures.push(`selection setup: ${e.message}`); }
  finally { detach(); await page.close(); }
}

async function drivePreview(context, worker, extId, rep) {
  const s = rep.surface("preview");
  const page = await context.newPage();
  const detach = rep.attach(page, s);
  const step = async (state, fn) => {
    if (!includesStep(state)) return;
    try { await fn(); } catch (e) { s.failures.push(`${state}: ${e.message}`); }
  };
  try {
    await seedPreviewData(worker);
    await page.goto(`chrome-extension://${extId}/md-preview.html?k=${PREVIEW_KEY}`, { waitUntil: "load", timeout: TIMEOUT_MS });
    await page.waitForFunction(() => document.querySelectorAll("#rendered-view [data-pb]").length > 0, { timeout: TIMEOUT_MS });
    await page.waitForTimeout(800);
    if (includesStep("base")) {
      await rep.shot(page, s, "base");
      await axeScan(page, s, "preview");
    }

    await step("help-overlay", async () => {
      await page.locator("#rendered-view").click({ position: { x: 20, y: 10 } });
      await page.keyboard.press("?");
      await page.waitForTimeout(500);
      await rep.shot(page, s, "help-overlay");
      await page.keyboard.press("Escape");
      await page.waitForTimeout(300);
    });

    await step("search", async () => {
      await page.keyboard.press("/");
      await page.waitForTimeout(300);
      await page.keyboard.type("English");
      await page.waitForTimeout(600);
      await rep.shot(page, s, "search-open");
      await page.keyboard.press("Escape");
      await page.waitForTimeout(300);
    });

    await step("dictionary", async () => {
      const found = await page.evaluate(selectInRendered, "serendipity");
      if (!found) throw new Error("selection target not found");
      await page.keyboard.press("d");
      await page.waitForTimeout(2500); // dict fixture fetch + render
      await rep.shot(page, s, "dictionary-pop");
      await page.keyboard.press("Escape");
      await page.waitForTimeout(300);
    });

    await step("highlight-bar", async () => {
      const found = await page.evaluate(selectInRendered, "好的阅读器让长文变得可以呼吸");
      if (!found) throw new Error("selection target not found");
      // The creation float bar normally shows on pointerup; force it so the
      // 5-dot palette (digit legend + note button) gets a screenshot state.
      // Through _pbpHlShowBar with the live selection, so the bar is placed
      // under the selected text the way pointerup places it -- a bare
      // showPopover() left it at (0,0), over the rail title, and read as a bug.
      await page.evaluate(() => {
        const sel = window.getSelection();
        if (!sel || !sel.rangeCount) throw new Error("no selection for the highlight bar");
        _pbpHlShowBar(sel.getRangeAt(0).cloneRange(), false);
      });
      await page.waitForTimeout(400);
      await rep.shot(page, s, "highlight-bar");
      await page.evaluate(() => { const b = document.getElementById("pb-hl-bar"); b?.hidePopover?.(); });
    });

    await step("highlight", async () => {
      const excerpt = "好的阅读器让长文变得可以呼吸";
      // A blank count is the pending state. Start with the actual empty hint,
      // after the initial bookmark lookup above the highlights has settled.
      await page.waitForFunction(() => {
        const section = document.querySelector("#hl-rail-section:not(.rail-collapsed)");
        return section?.querySelector(".rail-sec-count")?.textContent === "(0)"
          && section.querySelector(".hl-start-hint")?.getClientRects().length
          && document.getElementById("toc")?.getClientRects().length
          && document.querySelector('#reader-bookmark-save[aria-busy="false"]')
          && !_pbpHlOwnerPending;
      }, null, { timeout: TIMEOUT_MS });
      const measure = () => page.evaluate(() => {
        const section = document.querySelector("#hl-rail-section:not(.rail-collapsed)");
        const toc = document.getElementById("toc");
        if (!section || !toc?.getClientRects().length) throw new Error("expanded highlights and visible Contents required");
        return {
          count: section.querySelector(".rail-sec-count").textContent,
          quote: section.querySelector(".hl-item-quote")?.textContent,
          top: toc.getBoundingClientRect().top,
        };
      });
      const found = await page.evaluate(selectInRendered, excerpt);
      if (!found) throw new Error("selection target not found");
      const before = await measure();
      if (before.count !== "(0)" || before.quote != null) throw new Error("first highlight requires an empty notebook");
      await page.keyboard.press("1");
      await page.waitForFunction(expected => {
        const section = document.getElementById("hl-rail-section");
        return section?.querySelector(".rail-sec-count")?.textContent === "(1)"
          && section.querySelector(".hl-item-quote")?.textContent === expected;
      }, excerpt, { timeout: TIMEOUT_MS });
      await page.waitForTimeout(800);
      const after = await measure();
      if (after.count !== "(1)" || after.quote !== excerpt) throw new Error("the selected highlight did not remain in the notebook");
      const delta = after.top - before.top;
      s.notes.push(`highlight: count ${before.count} -> ${after.count}, TOC top ${before.top} -> ${after.top} (delta ${delta.toFixed(2)}px)`);
      if (Math.abs(delta) > 1) throw new Error(`first highlight moved Contents by ${delta.toFixed(2)}px`);
      await rep.shot(page, s, "highlight-yellow");
    });

    await step("export-rail", async () => {
      await page.locator("#export-section button").first().click({ timeout: 3000 });
      await page.waitForTimeout(400);
      await rep.shot(page, s, "export-rail");
    });

    await step("ask-panel", async () => {
      await page.locator("#ask-open").click({ timeout: 3000 });
      await page.waitForTimeout(400);
      await page.locator("#ask-input").fill("这篇文章的主旨是什么？");
      await page.locator("#ask-send").click({ timeout: 3000 });
      await page.waitForTimeout(3000); // mock round trip + render
      await rep.shot(page, s, "ask-answer");
      await page.locator("#ask-close").click({ timeout: 3000 }).catch(() => {});
      await page.waitForTimeout(300);
    });

    // t in drawer mode (<=1000px): the rail price is off screen, so the first
    // press asks (#tr-ask) instead of spending tokens. Pressed mid-article:
    // the bar sticks to the top of the viewport, so it must be on screen.
    await step("translate-ask", async () => {
      await page.setViewportSize({ width: 900, height: 900 });
      await page.waitForTimeout(300);
      // Blur instead of clicking the article: a locator click would scroll
      // it back to the top and hide exactly the case under test.
      await page.evaluate(() => { window.scrollTo(0, 900); document.activeElement?.blur?.(); });
      await page.keyboard.press("t");
      await page.waitForTimeout(400);
      const bar = await page.evaluate(() => {
        const b = document.getElementById("tr-ask");
        if (!b) return null;
        const r = b.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, translating: document.querySelectorAll(".pb-tr").length };
      });
      s.notes.push(`translate-ask: ${JSON.stringify(bar)}`);
      if (!bar) throw new Error("t in drawer mode did not show #tr-ask");
      if (bar.top < 0 || bar.bottom > 900) throw new Error(`#tr-ask off screen mid-article (top ${bar.top})`);
      if (bar.translating) throw new Error("t in drawer mode translated without asking");
      await rep.shot(page, s, "translate-ask-drawer");
      await page.keyboard.press("Escape");
      await page.waitForTimeout(200);
      if (await page.locator("#tr-ask").count()) throw new Error("Esc left #tr-ask up");
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.waitForTimeout(300);
    });

    await step("translate", async () => {
      await page.keyboard.press("t");
      // Bilingual blocks appear as .pb-tr; give the mock round-trips time.
      try {
        await page.waitForFunction(() => document.querySelectorAll(".pb-tr").length > 0, { timeout: 20_000 });
      } catch (e) {
        const st = await page.evaluate(() => ({
          tr: document.querySelectorAll(".pb-tr").length,
          err: document.querySelectorAll(".pb-tr-err").length,
          done: document.querySelectorAll("[data-pb-tr-done]").length,
        }));
        s.notes.push(`translate 未出现 .pb-tr（tr=${st.tr} err=${st.err} done=${st.done}）`);
        await rep.shot(page, s, "translate-timeout");
        throw e;
      }
      await page.waitForTimeout(1500);
      await rep.shot(page, s, "translate-bilingual");
      await page.keyboard.press("v");
      await page.waitForTimeout(800);
      await rep.shot(page, s, "translate-view-cycle");
    });
  } catch (e) {
    s.failures.push(`preview open: ${e.message}`);
  } finally {
    detach();
    await page.close().catch(() => {});
  }
}

async function drivePinboard(context, rep) {
  const s = rep.surface("pinboard-site");
  const page = await context.newPage();
  const detach = rep.attach(page, s);
  try {
    await page.goto("https://pinboard.in/u:qa/", { waitUntil: "load", timeout: TIMEOUT_MS });
    await page.waitForTimeout(1200); // content-script theme injection
    await rep.shot(page, s, `theme-${CONFIG.siteTheme || "none"}`, { fullPage: true });
    s.notes.push(`themePresetKey=${JSON.stringify(CONFIG.siteTheme)}（--site-theme 可换）`);
  } catch (e) {
    s.failures.push(`pinboard fixture: ${e.message}`);
  } finally {
    detach();
    await page.close().catch(() => {});
  }
}

// ---- Theme matrix: user-reachable presets × light/dark UI chrome. ----
// Preset keys are parsed from options.html's preset buttons — the UMBRELLA
// keys the product actually stores ("solarized", not "solarized-dark").
// Writing variant keys into themePresetKey creates an unreachable state the
// UI never produces (the adaptive-chip "bug" a review round chased before an
// adversarial verifier traced it back to this fixture — keep it fixed).
// Adaptive umbrellas resolve their variant from optTheme at render time.

function uiPresetKeys() {
  return axisValues("theme", QA_THEME_PRESETS).map(preset => preset === "default" ? "" : preset);
}

function adaptivePresetKeys() {
  const src = readFileSync(join(REPO, "shared.js"), "utf8");
  const block = src.match(/ADAPTIVE_THEME_MAP = \{([\s\S]*?)\}/);
  return block ? [...block[1].matchAll(/([a-z0-9-]+):/g)].map((m) => m[1]) : ["flexoki", "solarized", "catppuccin"];
}

async function driveThemes(context, worker, extId, rep) {
  const s = rep.surface("themes");
  const presets = uiPresetKeys();
  const adaptive = new Set(adaptivePresetKeys());
  const themeCases = activeScenario?.axes.theme ? qaThemeCases(activeScenario, AUDIT.filters.axes) : [];
  const modesFor = (preset, legacy = ["light", "dark"]) => activeScenario
    ? themeCases.filter(item => item.theme === (preset || "default")).map(item => item.scheme) : legacy;
  const verifyScheme = async (page, mode, site = false) => {
    if (!activeScenario) return;
    await page.waitForFunction(({ mode, site }) => {
      const scheme = getComputedStyle(site ? document.body : document.documentElement).colorScheme;
      return (scheme === "normal" ? "light" : scheme) === mode;
    }, { mode, site }, { timeout: TIMEOUT_MS });
  };
  const setTheme = (preset, mode) => worker.evaluate(async ({ p, m }) => {
    await chrome.storage.local.set({ themePresetKey: p, optTheme: m });
  }, { p: preset, m: mode });

  // Options UI: preset × light/dark (double reload settles the theme-early
  // localStorage mirror so the shot has no boot-flash artifacts).
  const page = await context.newPage();
  const detach = rep.attach(page, s);
  try {
    for (const preset of includesStep("options") ? presets : []) {
      for (const mode of modesFor(preset)) {
        try {
          await setTheme(preset, mode);
          await page.goto(`chrome-extension://${extId}/options.html#appearance`, { waitUntil: "load", timeout: TIMEOUT_MS });
          await page.reload({ waitUntil: "load", timeout: TIMEOUT_MS });
          await page.waitForTimeout(350);
          await verifyScheme(page, mode);
          await rep.shot(page, s, `options-${preset || "default"}-${mode}`);
          recordCase({ theme: preset || "default", scheme: mode });
        } catch (e) {
          s.failures.push(`options-${preset || "default"}-${mode}: ${e.message}`);
        }
      }
    }
    // Library UI: preset × light/dark, one representative view (vocab list,
    // richest single view — chips/groups) per combo. `_qa=<preset>-<mode>`
    // forces a real cross-document navigation every iteration — library.js's
    // hash router does history.replaceState, so a bare goto() back to the
    // same "#vocab" fragment risks Chromium treating it as a same-document
    // navigation and silently skipping the reload (same gotcha documented in
    // ui-render-audit.mjs's runLibraryTheme, reused verbatim here).
    for (const preset of includesStep("library") ? presets : []) {
      for (const mode of modesFor(preset)) {
        try {
          await setTheme(preset, mode);
          const url = `chrome-extension://${extId}/library.html?_qa=${encodeURIComponent(preset)}-${mode}#vocab`;
          await page.goto(url, { waitUntil: "load", timeout: TIMEOUT_MS });
          await page.waitForSelector("#vocab-list .vocab-card", { timeout: TIMEOUT_MS }).catch(() => {});
          await page.waitForTimeout(350);
          // fullPage here, unlike the options shot above (debt-sweep 2026-08-07,
          // design-uplift Task 4 minor: this asymmetry was previously
          // uncommented): options' single #appearance panel fits the viewport,
          // but the vocab list's height varies with word count and routinely
          // exceeds it -- a non-fullPage shot would crop it.
          await verifyScheme(page, mode);
          await rep.shot(page, s, `library-${preset || "default"}-${mode}`, { fullPage: true });
          recordCase({ theme: preset || "default", scheme: mode });
        } catch (e) {
          s.failures.push(`library-${preset || "default"}-${mode}: ${e.message}`);
        }
      }
    }
    // md-preview follows optTheme light/dark only.
    for (const mode of includesStep("reader") ? axisValues("scheme", ["light", "dark"]) : []) {
      try {
        await setTheme("", mode);
        await seedPreviewData(worker);
        await page.goto(`chrome-extension://${extId}/md-preview.html?k=${PREVIEW_KEY}`, { waitUntil: "load", timeout: TIMEOUT_MS });
        await page.waitForFunction(() => document.querySelectorAll("#rendered-view [data-pb]").length > 0, { timeout: TIMEOUT_MS });
        await page.waitForTimeout(600);
        await verifyScheme(page, mode);
        await rep.shot(page, s, `preview-${mode}`);
        recordCase({ scheme: mode });
      } catch (e) {
        s.failures.push(`preview-${mode}: ${e.message}`);
      }
    }
    // pinboard.in site fixture: adaptive umbrellas render a different variant
    // per light/dark, so they get two shots; fixed presets get one.
    for (const preset of includesStep("site") ? presets.filter(Boolean) : []) {
      for (const mode of modesFor(preset, adaptive.has(preset) ? ["light", "dark"] : ["light"])) {
        try {
          await setTheme(preset, mode);
          await page.goto("https://pinboard.in/u:qa/", { waitUntil: "load", timeout: TIMEOUT_MS });
          await page.waitForTimeout(700);
          await verifyScheme(page, mode, true);
          await rep.shot(page, s, activeScenario || adaptive.has(preset) ? `site-${preset}-${mode}` : `site-${preset}`, { fullPage: true });
          recordCase({ theme: preset, scheme: mode });
        } catch (e) {
          s.failures.push(`site-${preset}-${mode}: ${e.message}`);
        }
      }
    }
    // ---- Unset state: SETTINGS_DEFAULTS's real values are themePresetKey:""
    // AND optTheme:"auto" (shared.js) — a plain preset×mode write above can
    // never reach "auto" since every mode there is a literal "light"/"dark".
    // Removing both keys forces *-theme-early.js's async correction through
    // its prefers-color-scheme fallback, a branch no other shot exercises.
    // Covers the three surfaces that carry generated @generated:ui-themes
    // regions (options/library/popup, AGENTS.md). Only popup also gets the
    // OS-dark variant: options/library's no-preset dark fallback resolves to
    // the literal "flexoki-dark" data-theme (options-theme-early.js:26,
    // shared verbatim by library.html), byte-identical to the
    // options/library-flexoki-dark shots the preset loop above already took.
    // Popup's own no-preset dark fallback is a plain ".dark" class instead
    // (popup-theme-early.js:33-35, no adaptive-map fallback) — a state no
    // preset combination reaches, and popup was never in this matrix before
    // this task, so it needs both light and dark captured here.
    const clearTheme = () => worker.evaluate(() => chrome.storage.local.remove(["themePresetKey", "optTheme"]));
    for (const [label, url] of [
      ["options", `chrome-extension://${extId}/options.html#appearance`],
      ["library", `chrome-extension://${extId}/library.html?_qa=unset#vocab`],
    ].filter(([label]) => includesStep(`${label}-unset`))) {
      try {
        await page.emulateMedia({ colorScheme: "light" });
        await clearTheme();
        await page.goto(url, { waitUntil: "load", timeout: TIMEOUT_MS });
        await page.reload({ waitUntil: "load", timeout: TIMEOUT_MS });
        await page.waitForTimeout(350);
        await verifyScheme(page, "light");
        await rep.shot(page, s, `${label}-unset-light`);
        recordCase({ scheme: "light" });
      } catch (e) {
        s.failures.push(`${label}-unset-light: ${e.message}`);
      }
    }
    // Popup UI: preset × light/dark, same "page-mode" navigation drivePopupPage
    // uses (no real toolbar/CDP dance needed for a static theme shot, and it
    // works headless). Task 14 addition — popup was never in this preset loop
    // before (only its unset states, captured below), and the full-matrix
    // acceptance grid needs a popup row per preset just like options/library.
    try {
      await page.setViewportSize({ width: 550, height: 680 });
      for (const preset of includesStep("popup") ? presets : []) {
        for (const mode of modesFor(preset)) {
          try {
            await setTheme(preset, mode);
            const url = `chrome-extension://${extId}/popup.html?_qa=${encodeURIComponent(preset)}-${mode}`;
            await page.goto(url, { waitUntil: "load", timeout: TIMEOUT_MS });
            await page.waitForTimeout(350);
            await verifyScheme(page, mode);
            await rep.shot(page, s, `popup-${preset || "default"}-${mode}`);
            recordCase({ theme: preset || "default", scheme: mode });
          } catch (e) {
            s.failures.push(`popup-${preset || "default"}-${mode}: ${e.message}`);
          }
        }
      }
    } catch (e) {
      s.failures.push(`popup-preset-matrix: ${e.message}`);
    }
    try {
      for (const scheme of includesStep("popup-unset") ? axisValues("scheme", ["light", "dark"]) : []) {
        await clearTheme();
        await page.emulateMedia({ colorScheme: scheme });
        await worker.evaluate(async (m) => { await chrome.storage.local.set({ themePresetKey: m === "dark" ? "flexoki-dark" : "", optTheme: m }); }, scheme);
        await page.goto(`chrome-extension://${extId}/popup.html?_qa=unset-${scheme}`, { waitUntil: "load", timeout: TIMEOUT_MS });
        // Same reload the options/library unset loop above already does
        // (debt-sweep 2026-08-07, design-uplift Task 4 minor): without it
        // this loop implicitly relied on THAT loop having already run and
        // settled popup-theme-early.js's async prefers-color-scheme
        // correction, an ordering dependency this loop shouldn't need on
        // its own page.
        await page.reload({ waitUntil: "load", timeout: TIMEOUT_MS });
        await page.waitForTimeout(600);
        await verifyScheme(page, scheme);
        await rep.shot(page, s, `popup-unset-${scheme}`);
        recordCase({ scheme });
      }
    } catch (e) {
      s.failures.push(`popup-unset: ${e.message}`);
    }
  } finally {
    await setTheme(CONFIG.siteTheme, "light").catch(() => {});
    detach();
    await page.close().catch(() => {});
  }
}

// ---- Fault tour: with --fault <profile>, mocks answer per the profile and
// this surface screenshots the resulting ERROR UI (never captured by the
// happy-path tour): translate failure pills + retry, popup save failure. ----

async function driveFaults(context, worker, extId, rep) {
  const profile = CONFIG.fault;
  const s = rep.surface(`faults-${profile || "none"}`);
  if (!profile) { s.failures.push("SETUP: no fault profile selected"); return; }
  const aiStart = aiRequests.length;
  const networkStart = rep.network.length;
  const faultHits = () => profile.startsWith("ai-")
    ? aiRequests.slice(aiStart).filter(row => row.fault === profile)
    : rep.network.slice(networkStart).filter(row => row.disposition === `pinboard-fault-${profile}`);
  const requireHit = () => {
    const count = faultHits().length;
    if (!count) throw new Error(`SETUP: ${profile} produced no matching fault response`);
    return count;
  };
  // Only after both the response and error UI are proved, exclude the exact
  // expected transport error from the verdict. Raw screenshot events remain.
  const recordExpectedErrors = () => {
    const status = { "ai-429": "429 (Too Many Requests)", "ai-500": "500 (Internal Server Error)",
      "pb-401": "401 (Unauthorized)", "pb-500": "500 (Internal Server Error)" }[profile];
    const expected = new Set(status ? [`Failed to load resource: the server responded with a status of ${status}`] : []);
    if (profile === "ai-truncated") {
      expected.add("Failed to load resource: net::ERR_INCOMPLETE_CHUNKED_ENCODING");
      expected.add(`requestfailed: http://127.0.0.1:${aiPort}/v1/chat/completions (net::ERR_INCOMPLETE_CHUNKED_ENCODING)`);
    }
    // A rejected token reloads the popup, and clearing the token reloads it
    // again through the storage listener, so one document load is cut off. The
    // login error asserted above is the outcome that matters.
    if (profile === "pb-401") expected.add(`requestfailed: chrome-extension://${extId}/popup.html (net::ERR_ABORTED)`);
    const count = s.consoleErrors.filter(message => expected.has(message)).length;
    s.consoleErrors = s.consoleErrors.filter(message => !expected.has(message));
    s.notes.push(`Verified ${profile}: ${requireHit()} matching response(s), ${count} expected transport error(s).`);
  };
  if (profile.startsWith("ai-")) {
    const page = await context.newPage();
    const detach = rep.attach(page, s);
    try {
      await seedPreviewData(worker);
      await page.goto(`chrome-extension://${extId}/md-preview.html?k=${PREVIEW_KEY}`, { waitUntil: "load", timeout: TIMEOUT_MS });
      await page.waitForFunction(() => document.querySelectorAll("#rendered-view [data-pb]").length > 0, { timeout: TIMEOUT_MS });
      await page.locator("#rendered-view").click({ position: { x: 20, y: 10 } });
      await page.keyboard.press("t");
      // Rate limiting exhausts real 2s + 8s + 32s retries before rendering
      // the failure card; the ordinary 30s wait would never reach that state.
      await page.waitForFunction(() => [...document.querySelectorAll(".pb-tr-err")].some(el => el.checkVisibility()), null,
        { timeout: profile === "ai-429" ? 60_000 : 30_000 });
      requireHit();
      await page.waitForTimeout(1500);
      await page.locator(".pb-tr-err").first().scrollIntoViewIfNeeded();
      await rep.shot(page, s, "translate-error");
      const counts = await page.evaluate(() => ({
        pills: [...document.querySelectorAll(".pb-tr-err")].filter(el => el.checkVisibility()).length,
        filled: document.querySelectorAll(".pb-tr").length,
      }));
      if (!counts.pills) throw new Error(`SETUP: ${profile} has no visible translation error pill`);
      s.notes.push(`fault=${profile}：失败 pill ×${counts.pills}，成功填充 ×${counts.filled}`);
      recordExpectedErrors();
    } catch (e) {
      s.failures.push(`translate-error: ${e.message}`);
    } finally {
      detach();
      await page.close().catch(() => {});
    }
  } else {
    const source = await context.newPage();
    const page = await context.newPage();
    await page.setViewportSize({ width: 550, height: 680 });
    const detach = rep.attach(page, s);
    try {
      // The popup needs a real saveable source tab. The existing Pinboard
      // page fixture is already inside required host permissions, so this
      // does not grant an unrelated optional origin for a Pinboard-only test.
      await source.goto("https://pinboard.in/u:qa/", { waitUntil: "load", timeout: TIMEOUT_MS });
      const sourceTab = await worker.evaluate(async url => (await chrome.tabs.query({ url }))[0], source.url());
      if (!sourceTab?.id) throw new Error("SETUP: fault fixture source tab is missing");
      await page.addInitScript(sourceTab => {
        const query = chrome.tabs.query.bind(chrome.tabs);
        chrome.tabs.query = (info, ...rest) => info.active ? Promise.resolve([sourceTab]) : query(info, ...rest);
      }, sourceTab);
      await page.goto(`chrome-extension://${extId}/popup.html`, { waitUntil: "load", timeout: TIMEOUT_MS });
      await page.waitForFunction(() => typeof _pageInfoReady !== "undefined" && _pageInfoReady && _popupDraftContext?.ready);
      await rep.shot(page, s, "popup-boot");
      const submit = page.locator("#submit-btn");
      if (!(await submit.isVisible()) || !(await submit.isEnabled())) {
        throw new Error(`SETUP: ${profile} cannot exercise save: submit is hidden or disabled`);
      }
      const saveStart = rep.network.length;
      await submit.click({ timeout: 3000 });
      await page.waitForFunction(profile => {
        const visibleMessage = el => el && el.checkVisibility() && !!el.textContent.trim();
        // A rejected token clears the session and reloads into the login form;
        // its one-shot auth-reset explanation is the expected error surface.
        if (profile === "pb-401") return visibleMessage(document.querySelector("#login-error")) &&
          document.querySelector("#login-section")?.checkVisibility() &&
          document.querySelector("#login-error").textContent === t("pinboardErrorAuth");
        return [...document.querySelectorAll(".feedback-card")].some(el =>
          ["error", "warning"].includes(el.dataset.variant) && visibleMessage(el.querySelector(".fc-message")) &&
          [t("saveQueuedServer"), t("pinboardErrorServer")].includes(el.querySelector(".fc-message").textContent));
      }, profile, { timeout: TIMEOUT_MS });
      requireHit();
      const saveHits = rep.network.slice(saveStart).filter(row => row.disposition === `pinboard-fault-${profile}` && row.path === "/v1/posts/add");
      if (!saveHits.length) throw new Error(`SETUP: ${profile} save dispatched no matching bookmark fault request`);
      await rep.shot(page, s, "popup-save-error");
      recordExpectedErrors();
    } catch (e) {
      s.failures.push(`popup-save-error: ${e.message}`);
    } finally {
      detach();
      await page.close().catch(() => {});
      await source.close().catch(() => {});
    }
  }
}

// ---- a11y: axe scan of a live page (optional — needs @axe-core/playwright
// in .qa-scan; degrades to a note when absent). Reporter-only, no gate. ----

let _axeBuilderPromise = null;
function _axeBuilder() {
  if (!_axeBuilderPromise) {
    _axeBuilderPromise = (async () => {
      const req = createRequire(resolve(QA_SCAN, "package.json"));
      try { return req("@axe-core/playwright").default || req("@axe-core/playwright").AxeBuilder; }
      catch { /* try ESM */ }
      try { return (await import(req.resolve("@axe-core/playwright"))).AxeBuilder; }
      catch { return null; }
    })();
  }
  return _axeBuilderPromise;
}

async function axeScan(page, s, label) {
  const AxeBuilder = await _axeBuilder();
  if (!AxeBuilder) { s.notes.push(`a11y(${label})：@axe-core/playwright 未安装，跳过`); return; }
  try {
    const result = await new AxeBuilder({ page }).analyze();
    const v = result.violations;
    s.a11y = s.a11y || {};
    s.a11y[label] = v.map((x) => ({ id: x.id, impact: x.impact, nodes: x.nodes.length, help: x.help }));
    s.notes.push(`a11y(${label})：${v.length} 类违规${v.length ? " — " + v.slice(0, 5).map((x) => `${x.id}(${x.impact}×${x.nodes.length})`).join("、") : ""}`);
  } catch (e) {
    s.notes.push(`a11y(${label}) 扫描失败：${e.message}`);
  }
}

// ---- Real toolbar popup via CDP (lifted from scripts/perf-cold-sample.mjs,
// trimmed to "open, wait ready, screenshot") — headed only. ----

function createTargetSession(browserCdp, sessionId) {
  let commandId = 0;
  const pending = new Map();
  const eventHandlers = new Set();
  const onMessage = (event) => {
    if (event.sessionId !== sessionId) return;
    const message = JSON.parse(event.message);
    if (message.id && pending.has(message.id)) {
      const entry = pending.get(message.id);
      pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) entry.reject(new Error(message.error.message));
      else entry.resolve(message.result);
      return;
    }
    for (const handler of eventHandlers) handler(message);
  };
  browserCdp.on("Target.receivedMessageFromTarget", onMessage);
  return {
    onEvent(handler) { eventHandlers.add(handler); },
    async send(method, params = {}) {
      const id = ++commandId;
      const reply = new Promise((resolveReply, rejectReply) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          rejectReply(new Error(`${method} timed out`));
        }, TIMEOUT_MS);
        pending.set(id, { resolve: resolveReply, reject: rejectReply, timer });
      });
      await browserCdp.send("Target.sendMessageToTarget", { sessionId, message: JSON.stringify({ id, method, params }) });
      return reply;
    },
    close() {
      browserCdp.off("Target.receivedMessageFromTarget", onMessage);
      for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(new Error("target session closed")); }
      pending.clear();
    },
  };
}

// Tab-mode popup: popup.html as a Playwright page at popup width. Lower
// geometry fidelity than the real toolbar popup, but works headless, gets
// full console/network capture from page load (the CDP toolbar attach misses
// pre-attach errors), and its requests ride the context.route fixtures.
async function drivePopupPage(context, extId, rep, s) {
  const page = await context.newPage();
  await page.setViewportSize({ width: 550, height: 680 });
  const detach = rep.attach(page, s);
  try {
    await page.goto(`chrome-extension://${extId}/popup.html`, { waitUntil: "load", timeout: TIMEOUT_MS });
    await page.waitForTimeout(1500);
    await rep.shot(page, s, "page-mode");
    await axeScan(page, s, "popup");
    // No AI clicks here: in tab mode the popup's "current page" is the popup
    // itself (chrome-extension://), so the product rightly disables the AI
    // buttons. AI states are captured on the toolbar path instead.
    s.notes.push("page-mode 下 AI 按钮为产品的正确禁用态（当前页=扩展页），AI 态见 toolbar-ai");
  } catch (e) {
    s.failures.push(`page-mode: ${e.message}`);
  } finally {
    detach();
    await page.close().catch(() => {});
  }
}

async function drivePopup(context, worker, extId, rep) {
  const s = rep.surface("popup");
  if (includesStep("page")) await drivePopupPage(context, extId, rep, s);
  if (!includesStep("toolbar")) return;
  if (CONFIG.headless) {
    s.notes.push("headless：真实工具栏弹窗需要 headed，已跳过（page-mode 已覆盖）");
    return;
  }
  const active = await context.newPage();
  const detach = rep.attach(active, s);
  let browserCdp = null;
  let session = null;
  let targetId = null;
  try {
    await active.goto(ARTICLE_URL, { waitUntil: "load", timeout: TIMEOUT_MS });
    await active.bringToFront();
    browserCdp = await context.browser().newBrowserCDPSession();
    await browserCdp.send("Target.setDiscoverTargets", { discover: true });
    const popupUrl = `chrome-extension://${extId}/popup.html`;

    const found = new Promise((resolveFound, rejectFound) => {
      const timer = setTimeout(() => rejectFound(new Error("popup target not seen")), TIMEOUT_MS);
      const onTarget = ({ targetInfo }) => {
        if (targetInfo.type === "page" && targetInfo.url === popupUrl) {
          clearTimeout(timer);
          browserCdp.off("Target.targetCreated", onTarget);
          browserCdp.off("Target.targetInfoChanged", onTarget);
          resolveFound(targetInfo);
        }
      };
      browserCdp.on("Target.targetCreated", onTarget);
      browserCdp.on("Target.targetInfoChanged", onTarget);
    });

    await worker.evaluate((timeout) => Promise.race([
      chrome.action.openPopup(),
      new Promise((_, reject) => setTimeout(() => reject(new Error("openPopup timed out")), timeout)),
    ]), TIMEOUT_MS);
    const target = await found;
    targetId = target.targetId;
    const { sessionId } = await browserCdp.send("Target.attachToTarget", { targetId, flatten: false });
    session = createTargetSession(browserCdp, sessionId);
    session.onEvent((message) => {
      if (message.method === "Runtime.exceptionThrown") {
        s.pageErrors.push(message.params?.exceptionDetails?.exception?.description || "popup exception");
      }
    });
    await session.send("Runtime.enable");
    await session.send("Page.enable");

    const readyExpr = `(() => {
      const main = document.getElementById("main-section");
      const url = document.getElementById("url-input");
      return !!(main && !main.classList.contains("hidden") && url && url.value === ${JSON.stringify(ARTICLE_URL)});
    })()`;
    const deadline = Date.now() + TIMEOUT_MS;
    for (;;) {
      const r = await session.send("Runtime.evaluate", { expression: readyExpr, returnByValue: true });
      if (r.result?.value === true) break;
      if (Date.now() > deadline) throw new Error("popup did not become ready");
      await new Promise((r2) => setTimeout(r2, 100));
    }
    await new Promise((r2) => setTimeout(r2, 1200)); // suggest/status settle
    const image = await session.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    rep.saveShotBuffer(Buffer.from(image.data, "base64"), s, "toolbar");
    // AI tags + summary against the mock (synthetic click is fine — the AI
    // path needs no trusted gesture), then a second capture.
    try {
      await session.send("Runtime.evaluate", { expression: 'document.getElementById("ai-tags-btn")?.click(); document.getElementById("ai-summary-btn")?.click();' });
      await new Promise((r2) => setTimeout(r2, 3000));
      const image2 = await session.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
      rep.saveShotBuffer(Buffer.from(image2.data, "base64"), s, "toolbar-ai");
    } catch (e) {
      s.failures.push(`toolbar-ai: ${e.message}`);
    }
    s.notes.push("真实工具栏弹窗（chrome.action.openPopup + CDP）。popup 的 Pinboard 请求经 SW 代理；本环境实测 context.route 连 SW 请求也拦到（fixture 标签可见）——这是观测行为非官方保证，若某次回归失效会表现为失败态截图 + 处置汇总缺 pinboard-fixture 条目，不会假绿");
  } catch (e) {
    s.failures.push(`popup: ${e.message}`);
  } finally {
    try { if (session) await session.send("Runtime.evaluate", { expression: "window.close()" }).catch(() => {}); } catch {}
    if (session) session.close();
    if (browserCdp && targetId) await browserCdp.send("Target.closeTarget", { targetId }).catch(() => {});
    if (browserCdp) await browserCdp.detach().catch(() => {});
    detach();
    await active.close().catch(() => {});
  }
}

// ---- Screenshot diff vs the previous run of the same label (phase d).
// Same-machine only: font antialiasing makes cross-machine pixel baselines
// flake, so this is a local "what changed" narrator, never a CI gate. ----

async function diffAgainstPrev(runDir, prevDir) {
  const prevShots = join(prevDir, "shots");
  const curShots = join(runDir, "shots");
  if (!existsSync(prevShots)) return null;
  let PNG, pixelmatch;
  const req = createRequire(resolve(QA_SCAN, "package.json"));
  try {
    ({ PNG } = req("pngjs"));
    try { pixelmatch = req("pixelmatch"); } catch { pixelmatch = (await import(req.resolve("pixelmatch"))).default; }
  } catch {
    console.warn("[qa-drive] diff skipped: pngjs/pixelmatch not installed in .qa-scan");
    return null;
  }
  const { readdirSync } = await import("node:fs");
  const prevFiles = new Map(readdirSync(prevShots).map((f) => [f.replace(/^\d+-/, ""), f]));
  const rows = [];
  const diffDir = join(runDir, "diff");
  for (const file of readdirSync(curShots)) {
    const key = file.replace(/^\d+-/, ""); // sequence numbers shift between runs
    const prevFile = prevFiles.get(key);
    if (!prevFile) { rows.push({ shot: key, status: "new" }); continue; }
    try {
      const a = PNG.sync.read(readFileSync(join(prevShots, prevFile)));
      const b = PNG.sync.read(readFileSync(join(curShots, file)));
      if (a.width !== b.width || a.height !== b.height) {
        rows.push({ shot: key, status: "resized", from: `${a.width}x${a.height}`, to: `${b.width}x${b.height}` });
        continue;
      }
      const out = new PNG({ width: a.width, height: a.height });
      const diffPixels = pixelmatch(a.data, b.data, out.data, a.width, a.height, { threshold: 0.1 });
      const pct = (diffPixels / (a.width * a.height)) * 100;
      if (pct > 0.05) {
        mkdirSync(diffDir, { recursive: true });
        writeFileSync(join(diffDir, file), PNG.sync.write(out));
      }
      rows.push({ shot: key, file, status: pct > 0.05 ? "changed" : "same", diffPct: Math.round(pct * 100) / 100 });
    } catch (e) {
      rows.push({ shot: key, status: "error", error: e.message });
    }
  }
  for (const [key] of prevFiles) {
    if (!readdirSync(curShots).some((f) => f.replace(/^\d+-/, "") === key)) rows.push({ shot: key, status: "removed" });
  }
  writeFileSync(join(runDir, "diff.json"), JSON.stringify(rows, null, 2));
  const changed = rows.filter((r) => r.status === "changed");
  const md = [
    "", "## 与上一次同名 run 的对比",
    `同名截图 ${rows.filter((r) => ["same", "changed"].includes(r.status)).length} 张：变化 ${changed.length} 张` +
    `，新增 ${rows.filter((r) => r.status === "new").length}，消失 ${rows.filter((r) => r.status === "removed").length}`,
    ...changed.map((r) => `- **${r.shot}** 变化 ${r.diffPct}% → ![diff](diff/${r.file})`),
    "",
  ].join("\n");
  const { appendFileSync } = await import("node:fs");
  appendFileSync(join(runDir, "report.md"), md);
  console.log(`[qa-drive] diff vs prev: ${changed.length} changed / ${rows.length} tracked`);
  return rows;
}

// ============================================================
// Main
// ============================================================
async function driveReaderExport(context, worker, extId, rep) {
  const s = rep.surface("reader-export");
  const fixtureAccount = FAKE_TOKEN.split(":")[0];
  const page = await context.newPage();
  const detach = rep.attach(page, s);
  let peer = null, detachPeer = () => {};
  const requireState = (ok, message) => { if (!ok) throw new Error(message); };
  const downloadText = async (id) => {
    const pending = page.waitForEvent("download");
    await page.locator(id).click();
    const download = await pending;
    const file = await download.path();
    return readFileSync(file, "utf8");
  };
  try {
    await seedPreviewData(worker);
    await page.goto(`chrome-extension://${extId}/md-preview.html?k=${PREVIEW_KEY}`, { waitUntil: "load" });
    await page.waitForSelector("#rendered-view p");
    await page.waitForSelector("#exp-include-ask", { state: "attached", timeout: 5000 });
    await page.evaluate(async ({ url, account }) => {
      if (await pbpPersonalLibraryAccount() !== account) throw new Error("QA reader export fixture owner mismatch");
      const rounds = [
        { q: "What does serendipity mean here?", a: "A portable answer.[P2]\n\nCITES:\nP2: The word serendipity appears here", ts: 1700000000000, model: "qa-export-model" },
        { q: "Keep the code example?", a: "Keep `[P2]` literal. Another answer.[P2]\n\nCITES:\nP2: The word serendipity appears here", ts: 1700000001000, model: "qa-export-model" }
      ];
      // Since d433eabb the export reads the persistent Ask archive, and the
      // legacy cache is imported only once per article (on the first render,
      // before this seed). Write the rounds where the reader reads them, in
      // the shape that one-time import produces.
      if (typeof pbpAskArchiveAppend === "function") {
        // The export takes the article's newest conversation, so one left by an
        // earlier scenario would stand in for these rounds.
        const owner = pbpDictOwnerScope(account);
        for (const session of await pbpAskArchiveRead({ owner, url })) await pbpAskArchiveDelete({ owner, sessionId: session.id });
        for (const round of rounds) {
          await pbpAskArchiveAppend({ owner, url, title: document.title, sessionId: "qa_export_session",
            record: { ...round, blocksHash: "", cites: [], evidence: [] } });
        }
      } else await pbpAskHistSet(url, rounds, account);
      document.dispatchEvent(new CustomEvent("pbp:ask-history-changed"));
      window.pbpReaderOpenExport();
      document.getElementById("export-more").open = true;
    }, { url: ARTICLE_URL, account: fixtureAccount });
    await page.waitForFunction(() => !document.getElementById("exp-include-ask").hidden);
    requireState(await page.locator("#exp-include-ask").getAttribute("aria-pressed") === "false", "Q&A export must default off");
    const article = await downloadText("#btn-dl-md");
    requireState(article.includes("Serendipity in Systems") && !article.includes("A portable answer"), "article-only export included private Q&A");
    await page.locator("#exp-include-ask").click();
    const combined = await downloadText("#btn-dl-md");
    requireState(combined.includes("What does serendipity") && combined.includes("A portable answer") && combined.includes("qa-export-model"), "combined export omitted question, answer or model");
    requireState(combined.includes("`[P2]`"), "citation conversion rewrote code");
    const html = await downloadText("#btn-dl-html");
    requireState(html.includes("A portable answer") && !html.includes("[^ask-"), "HTML contains raw Markdown citation syntax");
    const links = await page.evaluate((htmlText) => {
      const doc = new DOMParser().parseFromString(htmlText, "text/html");
      const refs = [...doc.querySelectorAll('a[href^="#"]')].filter(a => /ask/.test(a.getAttribute("href")));
      return { count: refs.length, valid: refs.every(a => doc.getElementById(decodeURIComponent(a.getAttribute("href").slice(1)))) };
    }, html);
    requireState(links.count >= 4 && links.valid, "HTML Q&A references/backlinks do not resolve inside the downloaded document");
    await page.locator("#exp-scope-ask").click();
    const only = await downloadText("#btn-dl-md");
    requireState(only.includes("A portable answer") && !only.includes("Paragraph 12:"), "standalone Q&A export still includes article body");
    const epub = await downloadText("#btn-dl-epub");
    requireState(epub.includes("content.xhtml") && epub.includes("pbp-ask-") && epub.includes("A portable answer") && !epub.includes("Paragraph 12:"), "standalone EPUB lost Q&A anchors or retained article body");
    await rep.shot(page, s, "ask-only-scope");
    await seedPreviewData(worker, PREVIEW_KEY + "-peer");
    peer = await context.newPage();
    detachPeer = rep.attach(peer, s);
    await peer.goto(`chrome-extension://${extId}/md-preview.html?k=${PREVIEW_KEY}-peer`, { waitUntil: "load" });
    await peer.waitForFunction(() => document.getElementById("exp-scope-ask")?.disabled === false);
    let unexpectedDownloads = 0;
    page.on("download", () => { unexpectedDownloads++; });
    await page.evaluate(() => {
      window._qaExportWaiting = false;
      window._qaMermaidExport = window.pbpMermaidWarmExport;
      window.pbpMermaidWarmExport = async () => {
        window._qaExportWaiting = true;
        await new Promise(resolve => { window._qaResumeExport = resolve; });
      };
    });
    await page.locator("#btn-dl-html").click();
    await page.waitForFunction(() => window._qaExportWaiting);
    await peer.evaluate(async ({ url, account }) => {
      if (await pbpPersonalLibraryAccount() !== account) throw new Error("QA peer export fixture owner mismatch");
      // Clearing a conversation deletes its archive session (d433eabb); the
      // legacy cache is cleared as well for builds without the archive.
      if (typeof pbpAskArchiveDelete === "function") await pbpAskArchiveDelete({ owner: pbpDictOwnerScope(account), sessionId: "qa_export_session" });
      await pbpAskHistSet(url, [], account);
      _pbpAskHistoryChanged({ type: "clear", url, account });
    }, { url: ARTICLE_URL, account: fixtureAccount });
    await page.waitForFunction(() => document.getElementById("exp-scope-ask").disabled);
    await page.evaluate(() => {
      window._qaResumeExport();
      window.pbpMermaidWarmExport = window._qaMermaidExport;
    });
    await page.waitForFunction(() => document.getElementById("btn-dl-html").getAttribute("aria-busy") === "false");
    requireState(unexpectedDownloads === 0, "conversation deleted by another reader was still downloaded");
    requireState(await page.locator("#export-note").textContent() === await page.evaluate(() => t("mdExportContextChanged")), "cross-reader cancellation did not explain the changed history");
    s.notes.push("PASS: default article excludes Q&A; existing history exports without opening Ask; MD/HTML/EPUB preserve citations/code and scope; another reader clearing history cancels a pending export and refreshes counts.");
  } catch (e) { s.failures.push(e.stack); }
  finally { detachPeer(); if (peer) await peer.close(); detach(); await page.close(); }
}

async function driveReaderBookmark(context, worker, extId, rep) {
  const s = rep.surface("reader-bookmark");
  const page = await context.newPage();
  const source = await context.newPage();
  const detach = rep.attach(page, s);
  const writes = [];
  const aiBefore = aiRequests.length;
  let post = null;
  let deleteHttp = 200;
  let deletions = 0;
  const apiPattern = /^https:\/\/api\.pinboard\.in\/v1\/posts\/(?:get|add|delete)(?:\?|$)/;
  const routeBookmark = async route => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("url") !== ARTICLE_URL) return route.fallback();
    rep.network.push({ method: "GET", origin: url.origin, path: url.pathname, disposition: "reader-bookmark-fixture" });
    let body;
    if (url.pathname.endsWith("/get")) {
      body = { date: "2026-10-23T00:00:00Z", user: "qa", posts: post ? [{ ...post }] : [] };
    } else if (url.pathname.endsWith("/delete")) {
      deletions++;
      body = { result_code: post ? "done" : "item not found" };
      if (deleteHttp === 200) post = null;
      await route.fulfill({ status: deleteHttp, contentType: "application/json", body: JSON.stringify(body) });
      return;
    } else if (post && url.searchParams.get("replace") === "no") {
      body = { result_code: "item already exists" };
    } else {
      // Hand-written Pinboard wire shape. The response is independent of the
      // production intent/plan constructors; record the actual dispatched data.
      post = {
        href: url.searchParams.get("url"), description: url.searchParams.get("description"),
        extended: url.searchParams.get("extended"), tags: url.searchParams.get("tags"),
        shared: url.searchParams.get("shared"), toread: url.searchParams.get("toread"),
        time: url.searchParams.get("dt") || "2020-01-02T03:04:05Z", hash: "qa-reader-hash", meta: "qa-reader-meta",
      };
      writes.push({ ...post }); body = { result_code: "done" };
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  };
  const requireState = (ok, message) => { if (!ok) throw new Error(message); };
  const settled = async () => page.waitForFunction(() => {
    const button = document.getElementById("reader-bookmark-save");
    return button && !button.disabled && button.getAttribute("aria-busy") === "false";
  }, null, { timeout: 30_000 });
  try {
    await context.route(apiPattern, routeBookmark);
    await source.goto(ARTICLE_URL, { waitUntil: "load" });
    await seedPreviewData(worker);
    await worker.evaluate(async ({ key, sourceUrl }) => {
      const [tab] = await chrome.tabs.query({ url: sourceUrl });
      const slot = (await chrome.storage.local.get(key))[key];
      await chrome.storage.local.set({ [key]: { ...slot, tabId: tab.id, sourceTabUrl: sourceUrl, sourceIncognito: false,
        bookmarkDraft: { title: "Reader frozen title", tags: "reading qa", notes: "Frozen reader notes", private: true, toread: false } } });
    }, { key: "md_preview_data_" + PREVIEW_KEY, sourceUrl: ARTICLE_URL });
    await page.goto(`chrome-extension://${extId}/md-preview.html?k=${PREVIEW_KEY}`, { waitUntil: "load" });
    await settled();
    requireState(await page.locator("#reader-bookmark-status").isHidden(), "successful initial lookup still shows checking status");
    requireState(await page.evaluate(() => !document.getElementById("rendered-view").contains(document.getElementById("reader-bookmark-footer"))), "footer leaked into article/export DOM");
    await source.close();
    await page.keyboard.press("s"); await settled();
    requireState(writes.length === 1 && post.href === ARTICLE_URL && post.description === "Reader frozen title" && post.shared === "no", "closed-source keyboard save lost frozen URL/draft privacy");
    await page.locator("#reader-bookmark-footer-save").click(); await settled();
    requireState(writes.length === 1, "ordinary saved action rewrote server metadata");
    await page.keyboard.press("l"); await settled();
    requireState(writes.length === 2 && post.toread === "yes" && post.extended === "Frozen reader notes" && post.tags === "reading qa", "readlater changed untouched bookmark metadata");
    await page.keyboard.press("s"); await settled();
    requireState(writes.length === 3 && post.toread === "no" && post.time === "2020-01-02T03:04:05Z", "mark-read did not preserve timestamp");
    await page.keyboard.press("Shift+s");
    await page.locator("#reader-bookmark-editor:popover-open").waitFor();
    await rep.shot(page, s, "edit-bookmark");
    await page.locator("#reader-bookmark-title").fill("Reader edited title");
    await page.locator("#reader-bookmark-tags").fill("edited qa");
    await page.locator("#reader-bookmark-notes").fill("Edited notes");
    await page.locator("#reader-bookmark-apply").click(); await settled();
    requireState(writes.length === 4 && post.description === "Reader edited title" && post.tags === "edited qa" && post.extended === "Edited notes" && post.shared === "no" && post.time === "2020-01-02T03:04:05Z", "editor lost server fields or original bookmark timestamp");
    await page.locator("#reader-bookmark-footer-export").click();
    requireState(await page.locator("#export-section").isVisible(), "footer export did not reveal existing export controls");
    await page.locator("#reader-bookmark-footer-edit").click();
    const retained = await page.evaluate(() => ({ article: document.getElementById("rendered-view").innerHTML, scroll: scrollY }));
    await page.locator("#reader-bookmark-delete").click();
    await rep.shot(page, s, "delete-confirm");
    requireState(await page.locator(".confirm-popover:not(.is-closing) .confirm-no").evaluate(el => document.activeElement === el), "delete confirmation must focus Cancel");
    await page.keyboard.press("Escape");
    requireState(deletions === 0 && await page.locator("#reader-bookmark-editor:popover-open").isVisible(), "Escape deleted or closed the editor");
    await page.locator("#reader-bookmark-notes").fill("Unsaved notes retained on failure");
    deleteHttp = 500;
    await page.locator("#reader-bookmark-delete").click(); await page.locator(".confirm-popover:not(.is-closing) .confirm-yes").click(); await settled();
    requireState(post !== null && await page.locator("#reader-bookmark-notes").inputValue() === "Unsaved notes retained on failure", "failed delete discarded the bookmark or edits");
    requireState(await page.locator("#reader-bookmark-editor-status").isVisible(), "delete failure is hidden behind the editor");
    await rep.shot(page, s, "delete-error");
    deleteHttp = 200;
    await page.locator("#reader-bookmark-delete").click(); await page.locator(".confirm-popover:not(.is-closing) .confirm-yes").click(); await settled();
    requireState(post === null && deletions === 2, "delete retry did not reach Pinboard exactly once");
    requireState(await page.locator("#reader-bookmark-save").getAttribute("data-saved") === "false" && await page.locator("#reader-bookmark-footer-save").getAttribute("data-saved") === "false", "saved controls were not cleared together");
    requireState(await page.evaluate(before => document.getElementById("rendered-view").innerHTML === before.article && Math.abs(scrollY - before.scroll) <= 1, retained), "delete changed article content or reading position");
    await page.locator("#reader-bookmark-footer-edit").click();
    requireState(await page.locator("#reader-bookmark-delete").isHidden(), "new bookmark editor still offers delete");
    await page.locator("#reader-bookmark-cancel").click();
    requireState(aiRequests.length === aiBefore, "reader save/edit/readlater unexpectedly dispatched an AI request");
    await rep.shot(page, s, "saved-reader");
    s.notes.push("PASS: keyboard save/later/mark-read and Shift+S editor; flag changes preserve server metadata; closed-source save; delete confirmation/cancel/error/retry and hidden unsaved delete; rail/footer state updates preserve article and reading position; no AI requests.");
  } catch (e) { s.failures.push(e.stack); }
  finally {
    await context.unroute(apiPattern, routeBookmark);
    detach(); await source.close().catch(() => {}); await page.close().catch(() => {});
  }
}

// CSS viewport units can still reflect the preceding emulated viewport after
// innerWidth has changed. This fixture is independent of product geometry;
// registering and measuring it also causes the browser to refresh that layout.
function qaReaderViewportReady({ width, height }) {
  const box = document.getElementById("qa-reader-viewport")?.getBoundingClientRect();
  return !!box && box.width === width && box.height === height;
}

// Reader controls: real extension DOM and native interactions, with only the
// article, persisted history, player position and network supplied as fixtures.
async function driveReaderControls(context, worker, extId, rep) {
  const s = rep.surface("reader-controls");
  const page = await context.newPage();
  const detach = rep.attach(page, s);
  const beforeAi = aiRequests.length;
  const settingKeys = ["optLang", "pbp_font_tier", "pbp_leading_tier", "pbp_font_family", "mdLeadingTier", "mdFontFamily", "mdDefaultZen", "pbp_color_scheme", "customModel"];
  const original = await worker.evaluate(keys => chrome.storage.local.get(keys), settingKeys);
  const locales = activeScenario?.step === "stop" ? ["zh_CN"] : activeScenario && AUDIT.filters.axes.locale
    ? AUDIT.filters.axes.locale : CONFIG.readerControlsRepresentative ? ["zh_CN", "de"] : ["zh_CN", "en", "de", "fr", "ja", "pl", "ru", "zh_TW", "zh_HK"];
  const longModel = "qa-very-long-model-identifier-".repeat(8);
  const requireState = (ok, message) => { if (!ok) throw new Error(message); };
  const record = (label, errors) => { for (const error of errors) s.failures.push(label + ": " + error); };
  const settled = () => page.waitForFunction(() => {
    const btn = document.getElementById("reader-bookmark-save");
    return btn && !btn.disabled && btn.getAttribute("aria-busy") === "false" && !!window.pbpAskOpenPanel;
  }, null, { timeout: 30_000 });
  const arrange = async ({ mode, width, tier }) => {
    await page.setViewportSize({ width, height: 900 });
    if (includesStep("editor")) {
      await page.waitForFunction(qaReaderViewportReady, { width, height: 900 }, { timeout: TIMEOUT_MS });
    }
    await page.evaluate(({ mode, tier }) => {
      pbpReaderSchemeSet(mode); _pbpTypoSet(tier, 0);
      return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, { mode, tier });
  };
  const chosenShot = (locale, c) => CONFIG.readerControlsRepresentative || (locale === "zh_CN" && c.width === 1440 && c.tier === 0)
    || (locale === "de" && c.mode === "light" && c.width === 360 && c.tier === 2);
  let matrixCases = 0;
  const capturedLocales = new Set();
  let stoppedExpected = false;
  try {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await worker.evaluate(model => chrome.storage.local.set({ customModel: model }), longModel);
    for (const locale of locales) {
      await worker.evaluate(lang => chrome.storage.local.set({ optLang: lang }), locale);
      await seedPreviewData(worker);
      await page.goto("chrome-extension://" + extId + "/md-preview.html?k=" + PREVIEW_KEY, { waitUntil: "load" });
      await page.evaluate(async () => { initI18n(); await pbpI18nReady(); applyI18n(); });
      await settled();
      let cases = qaReaderControlCases(locale, activeScenario ? AUDIT.filters.axes : {}, {
        representative: CONFIG.readerControlsRepresentative, scoped: !!activeScenario,
      });
      if (activeScenario?.step === "history") cases = [{ mode: "dark", width: 360, tier: 2 }];
      if (!cases.length) continue;
      if (includesStep("editor")) {
      // Geometry includes the saved-only delete control. The editor and its
      // confirmation are real; only the status response is a wire fixture.
      await page.evaluate(() => {
        const send = chrome.runtime.sendMessage;
        window.qaRestoreBookmarkState = () => { chrome.runtime.sendMessage = send; };
        chrome.runtime.sendMessage = function (message, ...args) {
          if (message?.type === "mdReaderBookmarkState") return Promise.resolve({ account: message.account, known: true, bookmarked: true,
            bookmark: { title: "Saved reader bookmark", tags: "qa reader", notes: "Bookmark notes", private: true, toread: false } });
          return send.call(chrome.runtime, message, ...args);
        };
      });
      await page.keyboard.press("Shift+s");
      await page.locator("#reader-bookmark-editor:popover-open").waitFor();
      await page.evaluate(() => {
        qaRestoreBookmarkState(); delete window.qaRestoreBookmarkState;
        const probe = document.createElement("div");
        probe.id = "qa-reader-viewport";
        probe.style.cssText = "position:fixed;inset:0 auto auto 0;width:100vw;height:100vh;visibility:hidden;pointer-events:none;contain:strict";
        document.body.appendChild(probe);
      });
      requireState(await page.locator("#reader-bookmark-title").evaluate(el => document.activeElement === el), locale + ": Shift+S did not focus title");
      for (const c of cases) {
        const previousFailures = s.failures.length;
        const label = locale + "/" + c.mode + "/" + c.width + "/tier" + c.tier;
        await arrange(c);
        record(label + "/editor", await page.evaluate(({ mode, locale }) => {
          const errors = [], fail = (ok, text) => { if (!ok) errors.push(text); };
          const editor = document.getElementById("reader-bookmark-editor"), box = editor.getBoundingClientRect();
          fail(getComputedStyle(document.documentElement).colorScheme === mode, "wrong color scheme");
          fail(box.left >= 0 && box.right <= innerWidth + 1 && editor.scrollWidth <= editor.clientWidth + 1, "editor overflows");
          if (errors.at(-1) === "editor overflows") {
            errors[errors.length - 1] += " " + JSON.stringify({ viewport: [innerWidth, innerHeight], editor: box.toJSON(),
              scroll: [editor.scrollWidth, editor.scrollHeight], client: [editor.clientWidth, editor.clientHeight],
              cssViewport: document.getElementById("qa-reader-viewport").getBoundingClientRect().toJSON() });
          }
          const options = document.getElementById("reader-bookmark-options"), row = options.getBoundingClientRect();
          const labels = [...options.querySelectorAll(":scope > label")].filter(el => el.getClientRects().length);
          const expected = new Map([["reader-bookmark-private", "readerBookmarkPrivate"], ["reader-bookmark-toread", "readerBookmarkLater"]]);
          fail(labels.length === expected.size && [...expected.keys()].every(key =>
            labels.some(el => el.querySelector("input")?.id === key)), "Pinboard checkbox options missing or unexpected");
          // Count only painted groups above, and independently reject even
          // an empty Karakeep control taking up space on Pinboard.
          for (const el of [document.getElementById("reader-bookmark-star")?.closest("label"),
            document.getElementById("reader-bookmark-lists"), document.getElementById("reader-bookmark-manual-lists")]) {
            fail(el?.hidden && !el.getClientRects().length, "Karakeep control visible on Pinboard");
          }
          const gap = parseFloat(getComputedStyle(options).columnGap);
          const widths = labels.map(el => el.getBoundingClientRect().width);
          if (labels.length === 2 && (widths.reduce((a, b) => a + b, 0) + gap <= row.width + 1 || (locale === "zh_CN" && innerWidth >= 360))) {
            fail(Math.abs(labels[0].getBoundingClientRect().top - labels[1].getBoundingClientRect().top) < 1, "fitting checkbox groups unexpectedly wrap");
          }
          for (const label of labels) {
            const input = label.querySelector("input"), caption = label.lastElementChild, lb = label.getBoundingClientRect(), cb = caption.getBoundingClientRect();
            fail(input.labels.length === 1 && input.labels[0] === label, "checkbox lost associated label");
            fail(expected.has(input.id) && label.textContent.trim() === t(expected.get(input.id)), "checkbox label truncated in DOM");
            fail(lb.left >= row.left - 1 && lb.right <= row.right + 1 && cb.right <= lb.right + 1 && caption.scrollWidth <= caption.clientWidth + 1, "checkbox group or full label clips");
          }
          const icons = [...document.querySelectorAll("#reader-bookmark-section .reader-bookmark-ic,#reader-bookmark-footer .reader-bookmark-ic")];
          // This Pinboard fixture has neither a server detail ID nor an archive flag.
          // Check both conditional controls without counting hidden boxes as visible.
          const visible = new Set(["save", "later", "edit", "footer-save", "footer-later", "footer-edit", "footer-export"]);
          const optional = new Set(["open", "archive", "footer-open", "footer-archive"]);
          for (const btn of icons) {
            const name = btn.id.replace(/^reader-bookmark-/, "");
            const r = btn.getBoundingClientRect(), key = btn.getAttribute("data-i18n-aria");
            if (optional.delete(name)) fail(btn.hidden && !r.width && !r.height, btn.id + " is visible on Pinboard");
            else fail(visible.delete(name) && !btn.hidden && Math.abs(r.width - 20) < 1 && Math.abs(r.height - 20) < 1, btn.id + " missing or not 20px");
            fail(!!btn.querySelector("svg") && !btn.textContent.trim(), btn.id + " lost icon-only presentation");
            fail(!!key && btn.title === t(key) && btn.getAttribute("aria-label") === t(key), btn.id + " lacks complete localized title/name");
          }
          fail(!visible.size && !optional.size, "rail/footer icon control missing");
          const remove = document.getElementById("reader-bookmark-delete");
          fail(!remove.hidden && remove.textContent === t("readerBookmarkDelete"), "saved bookmark delete is missing or untranslated");
          for (const btn of document.querySelectorAll("#reader-bookmark-actions button")) {
            const r = btn.getBoundingClientRect();
            fail(r.left >= box.left && r.right <= box.right && btn.scrollWidth <= btn.clientWidth + 1 && r.height >= 26, btn.id + " clips or misses its height rung");
          }
          return errors;
        }, { mode: c.mode, locale }));
        await page.locator("#reader-bookmark-delete").click();
        await page.locator(".confirm-popover:popover-open").waitFor();
        record(label + "/delete-confirm", await page.evaluate(() => {
          const pop = document.querySelector(".confirm-popover"), r = pop.getBoundingClientRect(), errors = [];
          if (r.left < 0 || r.top < 0 || r.right > innerWidth + 1 || r.bottom > innerHeight + 1 || pop.scrollWidth > pop.clientWidth + 1) errors.push("confirmation overflows viewport");
          if (pop.querySelector(".confirm-msg").textContent !== t("readerBookmarkDeleteConfirm")) errors.push("confirmation is not localized");
          if (document.activeElement !== pop.querySelector(".confirm-no")) errors.push("confirmation did not focus Cancel");
          return errors;
        }));
        if (locale === "de" && c.width === 320 || locale === "zh_CN" && c.width === 1440) await rep.shot(page, s, "delete-confirm-" + label.replaceAll("/", "-"));
        await page.keyboard.press("Escape");
        requireState(await page.locator("#reader-bookmark-editor:popover-open").isVisible(), "confirmation Escape closed editor");
        if (activeScenario ? !capturedLocales.has(locale) || s.failures.length > previousFailures : chosenShot(locale, c)) {
          await rep.shot(page, s, "editor-" + label.replaceAll("/", "-"));
          capturedLocales.add(locale);
        }
        if (activeScenario) matrixCases++;
        recordCase({ locale, viewport: c.width, scheme: c.mode, density: c.tier === 2 ? "large" : "default" });
      }
      // Exercise label activation and native Space, then inspect the actual
      // keyboard focus ring instead of assuming that a CSS selector is enough.
      for (const name of ["private", "toread"]) {
        const checkbox = page.locator("#reader-bookmark-" + name);
        const initial = await checkbox.isChecked();
        await page.locator("#reader-bookmark-options > label").filter({ has: checkbox }).locator(":scope > span:last-child").click();
        requireState(await checkbox.isChecked() !== initial, locale + ": label did not toggle " + name);
        await checkbox.focus(); await page.keyboard.press("Space");
        requireState(await checkbox.isChecked() === initial, locale + ": Space did not toggle " + name);
        requireState(await checkbox.evaluate(el => el.matches(":focus-visible") && parseFloat(getComputedStyle(el).outlineWidth) >= 2), locale + ": checkbox keyboard focus is invisible");
      }
      if (locale === "zh_CN") {
        await page.emulateMedia({ forcedColors: "active" });
        requireState(await page.locator("#reader-bookmark-private").evaluate(el => getComputedStyle(el).appearance === "auto" && getComputedStyle(el.nextElementSibling).display === "none"), "forced-colors did not restore native checkbox");
        await rep.shot(page, s, "editor-forced-colors");
        await page.emulateMedia({ forcedColors: "none" });
      }
      await page.keyboard.press("Escape");
      await page.locator("#reader-bookmark-editor:popover-open").waitFor({ state: "hidden" });
      }
      if (activeScenario?.step === "editor") continue;
      await page.evaluate(() => window.pbpAskOpenPanel());
      await page.waitForFunction(() => !document.getElementById("ask-panel").hidden);
      for (const c of includesStep("ask") ? cases : []) {
        const previousFailures = s.failures.length;
        const label = locale + "/" + c.mode + "/" + c.width + "/tier" + c.tier;
        await arrange(c);
        await page.locator("#ask-input").fill("A short question?");
        const shortHeight = await page.locator("#ask-input").evaluate(el => el.getBoundingClientRect().height);
        await page.locator("#ask-input").fill(Array.from({ length: 12 }, (_, i) => "Question line " + (i + 1)).join("\n"));
        record(label + "/ask", await page.evaluate(({ shortHeight, longModel }) => {
          const errors = [], fail = (ok, text) => { if (!ok) errors.push(text); };
          const input = document.getElementById("ask-input"), style = getComputedStyle(input);
          fail(style.fontSize === "13px", "input follows prose size");
          fail(input.placeholder === t("askPlaceholder") && !/enter|shift|ctrl|cmd|⌘/i.test(input.placeholder), "placeholder includes keyboard instructions");
          fail(input.getAttribute("aria-label") === t("askTitle") && input.getAttribute("aria-describedby") === "ask-input-hint" && document.getElementById("ask-input-hint").textContent === t("askInputHint"), "input accessible name/hint missing");
          fail(input.getBoundingClientRect().height > shortHeight + 20 && input.getBoundingClientRect().height <= parseFloat(style.maxHeight) + 1 && input.scrollHeight > input.clientHeight, "long question does not auto-grow to a scrolling cap");
          const send = document.getElementById("ask-send"), r = send.getBoundingClientRect();
          fail(Math.abs(r.width - 26) < 1 && Math.abs(r.height - 26) < 1 && !!send.querySelector("svg") && !send.textContent.trim() && send.title === t("askSend") && send.getAttribute("aria-label") === t("askSend"), "submit icon size/name changed");
          const model = document.querySelector(".ask-meta-model"), ms = getComputedStyle(model), estimate = document.querySelector(".ask-meta-estimate");
          fail(model.title === model.textContent && model.title.includes(longModel) && ms.textOverflow === "ellipsis" && ms.whiteSpace === "nowrap" && model.scrollWidth > model.clientWidth, "long model lacks full title or ellipsis");
          fail(/\d/.test(estimate.textContent) && !estimate.textContent.includes("askTokenEstimate") && estimate.scrollWidth <= estimate.clientWidth + 1, "token estimate missing or clipped");
          fail(document.documentElement.scrollWidth <= innerWidth + 1, "document horizontal overflow");
          for (const selector of ["#ask-panel", "#ask-form", "#ask-input", "#ask-meta", ".ask-meta-note", "#ask-input-hint"]) {
            const el = document.querySelector(selector); if (!el) continue;
            const b = el.getBoundingClientRect();
            fail(b.left >= -1 && b.right <= innerWidth + 1 && el.scrollWidth <= el.clientWidth + 1, selector + " overflows");
          }
          return errors;
        }, { shortHeight, longModel }));
        await page.locator("#ask-input").fill("");
        if (activeScenario ? !capturedLocales.has(locale) || s.failures.length > previousFailures : chosenShot(locale, c)) {
          await rep.shot(page, s, "ask-" + label.replaceAll("/", "-"));
          capturedLocales.add(locale);
        }
        matrixCases++;
        recordCase({ locale, viewport: c.width, scheme: c.mode, density: c.tier === 2 ? "large" : "default" });
      }
      if (includesStep("history")) {
      // Restore five actual persisted rounds, then let the real near-context
      // builder derive partial coverage from timed, already-indexed paragraphs.
      await page.evaluate(async () => {
        const st = _pbpAskState;
        // The reader restores from the Ask archive and imports the legacy cache
        // once per article, so history goes to the archive. Exactly five rounds
        // are asserted below: earlier scenarios' conversations have to go first,
        // and a deleted session stays deleted, hence a new one for the seed.
        const owner = _pbpAskArchiveOwnerOf(st.account);
        await _pbpAskLoadArchive(st);
        for (const session of await pbpAskArchiveRead({ owner, url: st.url })) await pbpAskArchiveDelete({ owner, sessionId: session.id });
        _pbpAskNewConversation();
        for (let i = 0; i < 5; i++) {
          await pbpAskArchiveAppend({ owner, url: st.url, title: st.title, sessionId: st.sessionId,
            record: { q: "Fixture question " + i, a: "Fixture answer " + i, ts: 1700000000000 + i, model: "qa-mock", blocksHash: "", cites: [], evidence: [] } });
        }
        await _pbpAskRefreshArchivedView(st);
        [...document.querySelectorAll("#rendered-view > p")].forEach((el, i) => { el.dataset.t = String(i * 30); });
        document.body.classList.add("video-mode");
        window.pbpVideoCurrentTime = () => 90;
        document.dispatchEvent(new CustomEvent("pbp:video-position"));
      });
      await page.locator("#ask-scope-near").click();
      await arrange(activeScenario ? cases[0] : { mode: "dark", width: 360, tier: 2 });
      record(locale + "/disclosures", await page.evaluate(() => {
        const st = _pbpAskState, note = document.querySelector(".ask-meta-note"), scope = document.getElementById("ask-scope-near"), errors = [];
        if (!st.scopeNear || !st.ctx.near || st.ctx.sentBlocks >= st.ctx.totalBlocks || scope.getAttribute("aria-pressed") !== "true") errors.push("near-context fixture did not reach real partial scope");
        if (st.rounds.length !== 5 || !note?.textContent.includes(t("askSentPartial", String(st.ctx.sentBlocks), String(st.ctx.totalBlocks))) || !note?.textContent.includes(t("askHistWindowNote"))) errors.push("partial/history disclosure missing");
        for (const el of [note, scope, document.getElementById("ask-form")]) {
          const r = el.getBoundingClientRect();
          if (r.left < -1 || r.right > innerWidth + 1 || el.scrollWidth > el.clientWidth + 1) errors.push(el.id || el.className + " disclosure overflows");
        }
        return errors;
      }));
      if (locale === "de" || activeScenario) await rep.shot(page, s, activeScenario ? `ask-${locale}-partial-history` : "ask-de-partial-history-360");
      if (activeScenario) matrixCases++;
      recordCase({ locale, viewport: 360, scheme: "dark", density: "large" });
      await page.evaluate(() => pbpAskArchiveDelete({ owner: _pbpAskArchiveOwnerOf(_pbpAskState.account), sessionId: _pbpAskState.sessionId }));
      }
      console.log("[qa-drive]   reader-controls: " + locale + " (" + cases.length + " layout cases)");
    }
    requireState(activeScenario?.step === "stop" || matrixCases > 0, "No reader-controls matrix cases match the requested axes");
    requireState(aiRequests.length === beforeAi, "layout/history checks unexpectedly called AI");
    if (includesStep("stop")) {
    // A single deliberately slow loopback SSE response tests the native
    // keyboard Send -> Stop -> Send focus handoff, without an external model.
    await page.evaluate(() => { _pbpAskState.s.customModel = "qa-controls-slow"; });
    await page.locator("#ask-input").fill("Keyboard stop fixture");
    await page.locator("#ask-send").focus(); await page.keyboard.press("Enter");
    await page.waitForFunction(() => _pbpAskState.running && document.querySelector(".ask-a.streaming")?.textContent.includes("QA controls streaming"));
    requireState(await page.evaluate(() => document.activeElement.id === "ask-stop" && document.getElementById("ask-send").hidden), "Send did not hand keyboard focus to Stop");
    await page.keyboard.press("Space");
    await page.waitForFunction(() => !_pbpAskState.running && !!document.querySelector(".ask-stopped"));
    stoppedExpected = true;
    requireState(await page.evaluate(() => document.activeElement.id === "ask-send" && document.getElementById("ask-stop").hidden), "Stop did not return keyboard focus to Send");
    requireState(aiRequests.length === beforeAi + 1, "expected exactly one loopback AI request for Stop");
    }
    s.notes.push(activeScenario ? `PASS: ${activeScenario.id}; ${matrixCases} selected layout cases. Only the selected controls scenario ran.` : "PASS: " + matrixCases + " layout cases (" + (CONFIG.readerControlsRepresentative ? "Chinese/German × light/dark × 360px × largest prose tier" : "9 locales × light/dark × 1440/360px × default/largest prose tier, plus Chinese/German 320px") + "); real Shift+S editor, label/Space toggles, focus-visible, native forced-colors; 26px icon controls, fixed 13px Ask input, short/long auto-growth, full model title and ellipsis, no horizontal overflow; persisted five-round history and timed partial context; one real loopback SSE Send/Stop focus test. Expected Stop request cancellation is excluded from errors.");
  } catch (e) { s.failures.push(e.stack); }
  finally {
    await page.evaluate(() => _pbpAskState && pbpAskHistSet(_pbpAskState.url, [], _pbpAskState.account)).catch(() => {});
    detach(); await page.close();
    // Chromium may deliver requestfailed after the stopped UI is already
    // settled. Filter only this expected loopback abort, after detaching.
    if (stoppedExpected) s.consoleErrors = s.consoleErrors.filter(text => text !== "requestfailed: http://127.0.0.1:" + aiPort + "/v1/chat/completions (net::ERR_ABORTED)");
    await worker.evaluate(async ({ keys, values }) => {
      await chrome.storage.local.set(values);
      await chrome.storage.local.remove(keys.filter(key => !(key in values)));
    }, { keys: settingKeys, values: original });
  }
}

async function driveDiscovery(context, worker, extId, rep) {
  const s = rep.surface("discovery");
  const options = await context.newPage();
  const reader = await context.newPage();
  const popup = await context.newPage();
  const source = await context.newPage();
  const detach = [options,reader,popup].map(p=>rep.attach(p,s));
  const requireState = (ok, message) => { if (!ok) throw new Error(message); };
  const aiBefore = aiRequests.length;
  try {
    await options.goto(`chrome-extension://${extId}/options.html#general`,{waitUntil:"load"});
    await options.waitForFunction(()=>document.documentElement.hasAttribute("data-options-ready"));
    if (includesStep("appearance")) {
    await options.evaluate(() => document.querySelector('.tab-btn[data-panel="appearance"]').click());
    await options.waitForSelector('.theme-preset-btn[data-theme="flexoki"]');
    await options.locator('.theme-preset-btn[data-theme="flexoki"]').click();
    await options.locator('#preset-preview-section summary').click();
    requireState(await options.locator('#preset-preview-content').evaluate(el => el.textContent.length > 1000 && !el.isContentEditable), "preset CSS viewer no longer shows read-only CSS");
    await options.emulateMedia({colorScheme: 'light'});
    await options.evaluate(() => { const el = document.getElementById('opt-theme'); el.value = 'auto'; el.dispatchEvent(new Event('change', {bubbles: true})); });
    await options.locator('.theme-preset-btn[data-theme="solarized"]').click();
    await options.waitForFunction(() => document.getElementById('preset-preview-content').textContent === PINBOARD_THEMES['solarized-light'].css);
    await options.emulateMedia({colorScheme: 'dark'});
    await options.waitForFunction(() => document.documentElement.dataset.theme === 'solarized-dark');
    requireState(await options.locator('#preset-preview-content').evaluate(el => el.textContent === PINBOARD_THEMES['solarized-dark'].css), 'CSS viewer did not follow the system dark scheme');
    await options.emulateMedia({colorScheme: 'light'});
    await options.waitForFunction(() => document.getElementById('preset-preview-content').textContent === PINBOARD_THEMES['solarized-light'].css);
    await rep.shot(options, s, 'appearance-css-controls');
    }
    if (includesStep('reader-setup')) {
    await seedPreviewData(worker);
    await worker.evaluate(async()=>chrome.storage.local.set({aiProvider:'custom',customApiKey:'',previewAiEnabled:true,optShowAiTags:true,optShowAiSummary:true}));
    await reader.goto(`chrome-extension://${extId}/md-preview.html?k=${PREVIEW_KEY}`,{waitUntil:'load'});
    await reader.waitForSelector('#reader-ai-configure');
    requireState(await reader.locator('#reader-source-details').getAttribute('open')===null,"source tools should start secondary/collapsed");
    const order=await reader.evaluate(()=>{
      const toc=document.getElementById('toc');
      return !!(document.getElementById('export-section').compareDocumentPosition(toc)&Node.DOCUMENT_POSITION_FOLLOWING) &&
        !!(toc.compareDocumentPosition(document.getElementById('reader-source-details'))&Node.DOCUMENT_POSITION_FOLLOWING);
    });
    requireState(order,"Contents must follow export and precede source tools");
    await reader.locator('#reader-source-details summary').click();
    await reader.locator('#btn-raw').click();
    await reader.waitForSelector('#raw-view:not(.hidden)');
    await reader.locator('#btn-rendered').click();
    requireState(await reader.locator('#engine-status').evaluate(el=>!el.closest('details')),"engine errors hidden behind source disclosure");
    await worker.evaluate(async token=>chrome.storage.local.set({pinboardToken:obfuscateKey(token)}),FAKE_OTHER_TOKEN);
    await reader.waitForFunction(account=>_pbpAiSetupDetail.account===account,FAKE_TOKEN.split(':')[0]);
    await reader.locator('#reader-ai-configure').click();
    await options.waitForURL('**/options.html#ai');
    requireState(aiRequests.length===aiBefore,"configuration navigation triggered AI");
    await worker.evaluate(async base=>{
      await chrome.storage.sync.set({aiProvider:'custom',customBaseUrl:base,customModel:'qa-first',previewAiEnabled:true,translateTargetLang:'zh-CN',syncApiKeys:false,personalLibraryAccount:'qa'});
      await chrome.storage.local.set({optSyncEnabled:true});
    },`http://127.0.0.1:${aiPort}/v1`);
    await reader.waitForFunction(()=>!!document.getElementById('reader-ai-configure'));
    await reader.evaluate(()=>{
      // Hold the owner read outside pbpPersonalLibraryAccount's Web Lock:
      // holding the settings read inside it blocks every other owner read.
      const original=pbpPersonalLibraryAccount;let held=false;
      window.qaRestoreReaderRead=()=>{pbpPersonalLibraryAccount=original;};
      pbpPersonalLibraryAccount=(...args)=>{
        if(!held){
          held=true;return new Promise(resolve=>{window.qaReleaseOwnerRead=async()=>resolve(await original(...args));});
        }
        return original(...args);
      };
    });
    await worker.evaluate(async()=>chrome.storage.local.set({customApiKey:obfuscateKey('qa-mock-key')}));
    await reader.waitForFunction(()=>typeof qaReleaseOwnerRead==='function');
    await worker.evaluate(async()=>chrome.storage.sync.set({customModel:'qa-second'}));
    await reader.waitForSelector('#ask-open');
    await reader.evaluate(async()=>{await qaReleaseOwnerRead();qaRestoreReaderRead();});
    await reader.waitForFunction(()=>_pbpExplainAiOk&&_pbpExplainSettings.customModel==='qa-second');
    // Ask and translate initialize asynchronously after the settings read;
    // wait for both states to exist (not for their account) before judging.
    await reader.waitForFunction(()=>!!_pbpAskState&&!!_pbpTrState,null,{timeout:TIMEOUT_MS}).catch(()=>{});
    const account=FAKE_TOKEN.split(':')[0];
    requireState(await reader.evaluate(account=>_pbpAskState?.account===account&&_pbpTrState?.account===account,account),"live AI controls carry stale account");
    requireState(await reader.locator('#ask-open').count()===1&&await reader.locator('#btn-translate').count()===1,"split settings write duplicated AI controls");
    requireState(await reader.locator('#reader-ai-configure').count()===0,"configured reader still promotes setup");
    await rep.shot(reader,s,'reader-primary-controls');
    await worker.evaluate(async token=>chrome.storage.local.set({optSyncEnabled:false,pinboardToken:obfuscateKey(token),customApiKey:'',previewAiEnabled:false,optShowAiTags:false,optShowAiSummary:false}),FAKE_TOKEN);
    await reader.waitForFunction(account=>_pbpAiSetupDetail.account===account,FAKE_TOKEN.split(':')[0]);
    // The prior preview slot now belongs to the account used in the live
    // switch test. Reload from a fresh fixture for the restored account.
    await seedPreviewData(worker);
    await reader.reload();
    await reader.waitForSelector('#rendered-view [data-pb]');
    await reader.locator('#rendered-view [data-pb]').filter({hasText: '好的阅读器让长文变得可以呼吸'}).first().waitFor();
    requireState(await reader.locator('#reader-ai-configure,#ask-open,#btn-translate').count()===0,"reader master-off ignored");
    }
    if (includesStep('popup-setup')) {
    await worker.evaluate(async token=>chrome.storage.local.set({optSyncEnabled:false,pinboardToken:obfuscateKey(token),customApiKey:'',previewAiEnabled:false,optShowAiTags:false,optShowAiSummary:false}),FAKE_TOKEN);
    await source.goto(ARTICLE_URL,{waitUntil:'load'});
    const sourceTab=await worker.evaluate(async url=>(await chrome.tabs.query({url}))[0],ARTICLE_URL);
    await popup.addInitScript(({sourceTab})=>{const query=chrome.tabs.query.bind(chrome.tabs);chrome.tabs.query=async opts=>opts?.active?[sourceTab]:query(opts);},{sourceTab});
    await popup.goto(`chrome-extension://${extId}/popup.html`,{waitUntil:'load'});
    await popup.waitForFunction(()=>!document.getElementById('main-section').classList.contains('hidden'));
    requireState(!await popup.locator('#ai-setup-row').isVisible(),"popup disabled AI still promotes setup");
    await worker.evaluate(async()=>chrome.storage.local.set({optShowAiTags:true,optShowAiSummary:true}));
    await popup.reload();
    await popup.waitForSelector('#ai-configure-btn',{state:'visible'});
    await popup.locator('#ai-configure-btn').click();
    await options.waitForURL('**/options.html#ai');
    requireState(aiRequests.length===aiBefore,"setup/initialization dispatched paid AI");
    }
    s.notes.push(activeScenario ? "PASS: selected discovery scenario, without paid AI requests." : "PASS: read-only preset CSS follows system light/dark in auto mode; source controls/AI setup/master-off; account switch and split settings initialize controls once; no AI request.");
  } catch(e){s.failures.push(e.stack);}
  finally {for(const d of detach)d();for(const p of [options,reader,popup,source])await p.close();}
}

async function driveNarrowLayouts(context, worker, extId, rep) {
  const s = rep.surface("layouts");
  const page = await context.newPage();
  const detach = rep.attach(page, s);
  const capturedLocales = new Set();
  try {
    if (!activeScenario || activeScenario.step.startsWith("options-")) {
    await page.goto(`chrome-extension://${extId}/options.html#appearance`, {waitUntil:"load"});
    await page.waitForFunction(() => document.documentElement.hasAttribute("data-options-ready"));
    for (const locale of axisValues("locale", ["de","fr","pl","ru","en","zh_CN","zh_TW","zh_HK","ja"])) {
      await page.evaluate(async lang=>{await chrome.storage.local.set({optLang:lang});initI18n();await pbpI18nReady();},locale);
      for (const density of axisValues("density", ["comfortable","compact"])) for (const mode of axisValues("scheme", ["light","dark"])) for (const width of axisValues("viewport", [320,420])) {
        await page.setViewportSize({width,height:720});
        await page.evaluate(({density,mode})=>{document.documentElement.dataset.density=density;document.documentElement.dataset.theme=mode==='light'?'modern-card':'catppuccin-mocha';},{density,mode});
        for (const tab of await page.locator('.tabs [data-panel]').evaluateAll(els=>els.map(el=>el.dataset.panel))) {
          if (!includesStep(`options-${tab}`)) continue;
          const previousFailures = s.failures.length;
          await page.evaluate(tab=>document.querySelector('.tabs [data-panel="'+tab+'"]').click(),tab);
          // Critique 6 L10N-3: a disclosure header's readout must not squeeze
          // its title into a mid-word break. A fresh fixture leaves the
          // connection overview's readout empty, so fill it the way
          // _pbpConnectionOverviewSummary does before measuring.
          if (tab === 'general') await page.evaluate(()=>{const st=document.getElementById('connection-overview-state');if(st){st.textContent=t('connectionSummaryIssues','1');st.classList.add('bad');}});
          const brokenWords = await page.evaluate(()=>{
            const out=[];
            for(const span of document.querySelectorAll('.panel.active details.disclosure > summary > span:first-child')){
              if(!span.getBoundingClientRect().width) continue;
              const tw=document.createTreeWalker(span,NodeFilter.SHOW_TEXT);
              for(let n=tw.nextNode();n;n=tw.nextNode()){
                // Latin/Cyrillic words only: CJK lines legitimately break
                // between characters, and a hyphen is a break point.
                for(const m of n.data.matchAll(/[^\s\-\u2010-\u2014/]+/g)){
                  if(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uff00-\uffef]/.test(m[0])) continue;
                  const r=document.createRange();r.setStart(n,m.index);r.setEnd(n,m.index+m[0].length);
                  const lines=new Set([...r.getClientRects()].filter(x=>x.width>0).map(x=>Math.round(x.top)));
                  if(lines.size>1) out.push(`${m[0]} (${span.textContent.trim()})`);
                }
              }
            }
            return out;
          });
          for(const w of brokenWords) s.failures.push(`${locale}/${density}/${mode}/${width}/${tab}: disclosure header breaks mid-word: ${w}`);
          const g = await page.evaluate(()=>({viewport:innerWidth,scroll:document.documentElement.scrollWidth, controls:[...document.querySelectorAll('.panel.active input,.panel.active textarea,.panel.active .listbox-btn,.options-nav button,.panel.active .btn')].filter(el=>el.getBoundingClientRect().width).map(el=>({id:el.id||el.className,left:el.getBoundingClientRect().left,right:el.getBoundingClientRect().right}))}));
          if(g.scroll>width) s.failures.push(`${locale}/${density}/${mode}/${width}/${tab}: scrollWidth=${g.scroll}`);
          for(const c of g.controls) if(c.left<0||c.right>width+1) s.failures.push(`${locale}/${width}/${tab}: ${c.id} outside viewport`);
          if (activeScenario) {
            s.notes.push(JSON.stringify({ locale, density, scheme: mode, viewport: width, panel: tab, measuredControls: g.controls.length, scrollWidth: g.scroll }));
            if (!capturedLocales.has(locale) || s.failures.length > previousFailures) {
              await rep.shot(page, s, `${tab}-${locale}-${density}-${mode}-${width}`);
              capturedLocales.add(locale);
            }
            recordCase({ locale, density, scheme: mode, viewport: width });
          }
        }
        if(!activeScenario&&locale==='de'&&width===320&&density==='comfortable'&&mode==='light') {await page.evaluate(()=>document.querySelector('.tabs [data-panel="appearance"]').click());await rep.shot(page,s,'de-appearance-320');}
      }
    }
    s.notes.push(activeScenario ? "Selected locale/density/scheme/width cases and settings panel measured." : "9 locales × 2 densities × 2 themes × 2 widths × all settings tabs measured.");
    }
    if (includesStep("reader-ask")) {
    await seedPreviewData(worker);
    await page.setViewportSize({width:1024,height:900});
    await page.goto(`chrome-extension://${extId}/md-preview.html?k=${PREVIEW_KEY}`,{waitUntil:"load"});
    await page.waitForFunction(()=>document.querySelectorAll('#rendered-view [data-pb]').length>0);
    await page.locator('#ask-open').click();
    for(const width of axisValues("viewport", [880,1000,1001,1024,1100,1199,1200,1280,1440])) {
      await page.setViewportSize({width,height:900});
      await page.waitForTimeout(220);
      const g=await page.evaluate(()=>({width:document.querySelector('.doc-body').getBoundingClientRect().width,scroll:document.documentElement.scrollWidth,ask:document.getElementById('ask-panel').getBoundingClientRect().toJSON(), rail:document.getElementById('rail').getBoundingClientRect().toJSON()}));
      if(g.width<Math.min(460,width-70)) s.failures.push(`Ask ${width}: article only ${g.width}px`);
      if(g.scroll>width) s.failures.push(`Ask ${width}: horizontal overflow`);
      if(width>1000&&g.ask.left<g.rail.right-1) s.failures.push(`Ask ${width}: panel behind visible rail`);
      s.notes.push(JSON.stringify({viewport:width,...g}));
      if(activeScenario ? !capturedLocales.has("reader-ask") : width===1024) {
        await rep.shot(page,s,`ask-${width}`);
        capturedLocales.add("reader-ask");
      }
      recordCase({ viewport: width });
    }
    }
    if (includesStep("popup-form") || includesStep("popup-login")) {
    await page.goto(`chrome-extension://${extId}/popup.html`,{waitUntil:"load"});
    await page.waitForFunction(()=>!document.getElementById('main-section').classList.contains('hidden'));
    for(const section of ['main-section','login-section']) {
      if (!includesStep(section === 'main-section' ? 'popup-form' : 'popup-login')) continue;
      await page.evaluate(section=>{for(const id of ['main-section','login-section']) document.getElementById(id).classList.toggle('hidden',id!==section);document.documentElement.dataset.section=section==='main-section'?'main':'login';},section);
      const semantic=await page.evaluate(()=>document.querySelectorAll('main').length===1&&[...document.querySelectorAll('h1')].filter(el=>el.getBoundingClientRect().width).length===1);
      if(!semantic)s.failures.push(`${section}: visible main/heading semantics missing`);
      await axeScan(page,s,`popup-${section}`);
      if (activeScenario) await rep.shot(page, s, section);
    }
    }
  } catch(e){s.failures.push(e.stack);}
  finally {detach();await page.close();}
}

// reader-edge: the reader under the inputs the default tour never uses --
// German UI, dark scheme, a very long title, an English article whose source
// page declared its language, a block-level translation failure, the
// extraction-error shell, the <=1000px drawer, and a Chinese UI reading the
// translation-only view (CJK heading wrap). Screenshots for a human; the
// article-lang outcome is asserted.
async function driveReaderEdge(context, worker, extId, rep) {
  const s = rep.surface("reader-edge");
  const page = await context.newPage();
  const detach = rep.attach(page, s);
  const step = async (state, fn) => {
    try { await fn(); } catch (e) { s.failures.push(`${state}: ${e.message}`); }
  };
  const LONG_TITLE = "Serendipity in Distributed Systems: How Unplanned Discoveries Shape Long-Lived Software Architectures, Teams and the Documents They Leave Behind";
  const seed = (lang) => worker.evaluate(async ({ storageKey, markdown, title, url, lang }) => {
    const auth = await getCurrentBookmarkAuth();
    await chrome.storage.local.set({
      [`md_preview_data_${storageKey}`]: {
        markdown, contentHtml: "", title, url, baseUrl: url, lang,
        tags: ["reading", "qa"], tokens: 0, hasApiKey: true,
        source: "local", math: false, forum: false, account: auth.account || "", ts: Date.now(),
      },
    });
  }, { storageKey: PREVIEW_KEY, markdown: SYNTHETIC_MARKDOWN, title: LONG_TITLE, url: ARTICLE_URL, lang });
  const open = async () => {
    await page.goto(`chrome-extension://${extId}/md-preview.html?k=${PREVIEW_KEY}`, { waitUntil: "load", timeout: TIMEOUT_MS });
    await page.waitForFunction(() => document.querySelectorAll("#rendered-view [data-pb]").length > 0, { timeout: TIMEOUT_MS });
    await page.waitForTimeout(600);
  };
  const setLang = (lang) => worker.evaluate(async (lang) => { await chrome.storage.local.set({ optLang: lang }); }, lang);
  // The reader follows optTheme (seeded "light"), not the OS scheme alone.
  const setScheme = (mode) => worker.evaluate(async (mode) => { await chrome.storage.local.set({ optTheme: mode }); }, mode);
  try {
    await page.setViewportSize({ width: 1280, height: 900 });
    await setScheme("dark");
    await setLang("de");

    await step("de-dark-base", async () => {
      await seed("en-GB");
      await open();
      const lang = await page.evaluate(() => document.getElementById("rendered-view").lang);
      // The synthetic article mixes Han into its Latin text, so the script
      // detector may claim it first; when it does not, the declared tag wins.
      // The fixture is genuinely bilingual (Chinese carries the text), so the
      // declared en-GB must NOT win: zh-Hans keeps Simplified glyphs and
      // punctuation (pbpReaderArticleLang's word-unit minority rule).
      if (lang !== "zh-Hans") s.failures.push(`article lang: expected zh-Hans for the bilingual fixture, got "${lang}"`);
      s.notes.push(`article lang = "${lang}"`);
      await rep.shot(page, s, "de-dark-base");
    });

    // "Aa" panel with the reading-width row, German (longest labels), dark.
    const typoShot = async (name) => {
      await page.locator("#rail-typo-btn").click();
      await page.waitForTimeout(300);
      if (!await page.evaluate(() => document.getElementById("typo-pop")?.matches(":popover-open"))) s.failures.push(`${name}: Aa panel did not open`);
      const rows = await page.evaluate(() => [...document.querySelectorAll("#typo-pop .typo-seg-btn[data-width]")].map((b) => ({ text: b.textContent, pressed: b.getAttribute("aria-pressed"), clipped: b.scrollWidth > b.clientWidth })));
      if (rows.length !== 3 || rows.filter((r) => r.pressed === "true").length !== 1 || rows.some((r) => r.clipped)) s.failures.push(`${name}: width row ${JSON.stringify(rows)}`);
      if (await page.locator("#rail-width-btn").count()) s.failures.push(`${name}: rail-bottom width button is back`);
      await rep.shot(page, s, name);
      await page.keyboard.press("Escape");
    };
    await step("de-dark-typo", () => typoShot("de-dark-typo"));

    await step("de-dark-export", async () => {
      const head = page.locator("#export-section .rail-sec-head").first();
      if ((await head.getAttribute("aria-expanded")) !== "true") await head.click();
      await page.waitForTimeout(300);
      // The other formats and the options live one disclosure down; open it
      // the keyboard way (focus the summary, Enter) and check it took.
      await page.locator("#export-more > summary").focus();
      await page.keyboard.press("Enter");
      await page.waitForTimeout(200);
      if (!await page.evaluate(() => document.getElementById("export-more")?.open === true)) s.failures.push("de-dark-export: Enter on the summary did not open #export-more");
      await page.evaluate(() => document.getElementById("export-section").scrollIntoView({ block: "start", behavior: "instant" }));
      await rep.shot(page, s, "de-dark-export");
    });

    await step("de-dark-translate-failure", async () => {
      await page.locator("#rendered-view").click({ position: { x: 20, y: 10 } });
      await page.keyboard.press("t");
      await page.waitForFunction(() => document.querySelectorAll("#rendered-view .pb-tr").length > 2, { timeout: 30_000 });
      await page.waitForTimeout(800);
      // A real failure pill on block 2, built by the production helpers with a
      // long real-world reason, then the rail's "retry all" sync.
      await page.evaluate(() => {
        const blocks = [...document.querySelectorAll("#rendered-view [data-pb]")];
        const target = blocks[2];
        const btn = _pbpTrBuildErrCard({}, { n: Number(target.dataset.pb || 2) });
        // The production describe + split: localized headline, raw text second.
        const err = Object.assign(new Error("HTTP 500: upstream provider returned an internal error while generating the translation for this paragraph"), { status: 500 });
        const lines = pbpTrErrLines(pbpAiErrorText(err), err);
        _pbpTrSetErrTip(btn, t("trBlockFailed") + " - " + lines.reason, lines.reason, lines.raw);
        (target.nextElementSibling && target.nextElementSibling.classList.contains("pb-tr") ? target.nextElementSibling : target).insertAdjacentElement("afterend", btn);
        _pbpTrSyncRetryAll();
        btn.scrollIntoView({ block: "center", behavior: "instant" });
      });
      await page.waitForTimeout(300);
      await rep.shot(page, s, "de-dark-translate-failure");
    });

    // Drawer mode, scrolled into the article: the fixed hamburger must sit in
    // its own gutter, never on line starts (2026-10-20 critique item 5).
    const drawerGeometry = (width) => page.evaluate(() => {
      const btn = document.getElementById("rail-toggle").getBoundingClientRect();
      const lefts = [...document.querySelectorAll("#rendered-view [data-pb]")]
        .map((el) => el.getBoundingClientRect()).filter((r) => r.width > 0 && r.bottom > 0 && r.top < innerHeight).map((r) => r.left);
      return { toggleRight: btn.right, textLeft: Math.min(...lefts), scroll: document.documentElement.scrollWidth, viewport: innerWidth };
    }).then((g) => {
      s.notes.push(`drawer ${width}: ${JSON.stringify(g)}`);
      if (g.textLeft < g.toggleRight + 8) s.failures.push(`drawer ${width}: text starts at ${g.textLeft}px under the hamburger (right edge ${g.toggleRight}px)`);
      if (g.scroll > g.viewport) s.failures.push(`drawer ${width}: horizontal overflow (${g.scroll} > ${g.viewport})`);
    });
    await step("narrow-drawer", async () => {
      await page.setViewportSize({ width: 800, height: 900 });
      await page.waitForTimeout(300);
      await page.evaluate(() => window.scrollTo(0, 700));
      await page.waitForTimeout(200);
      await drawerGeometry(800);
      await rep.shot(page, s, "narrow-800");
      await page.click("#rail-toggle");
      await page.waitForTimeout(500);
      await rep.shot(page, s, "narrow-800-drawer");
      await page.keyboard.press("Escape");
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(300);
      await page.evaluate(() => window.scrollTo(0, 700));
      await page.waitForTimeout(200);
      await drawerGeometry(390);
      await rep.shot(page, s, "narrow-390");
    });

    await step("extraction-error", async () => {
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.evaluate(() => {
        const d = document.getElementById("reader-source-details");
        if (d) d.open = true;
        renderErrorState(t("mdEngineExtractFailed"), () => {}, false, { label: t("mdEngineSwitchTo", "Jina Reader"), run: () => {} }, "https://example.com/serendipity");
      });
      await page.waitForTimeout(300);
      await rep.shot(page, s, "de-dark-extraction-error");
    });

    // Ask as a bottom sheet (<=1200px): a citation jump must land the cited
    // block in the strip above the sheet, not behind it (2026-10-20 item 6).
    await step("ask-sheet-jump", async () => {
      await setScheme("light");
      await setLang("en");
      await page.setViewportSize({ width: 1024, height: 900 });
      await seed("");
      await open();
      await page.locator("#ask-open").click({ timeout: 3000 });
      await page.waitForTimeout(500);
      const res = await page.evaluate(async () => {
        const thread = document.getElementById("ask-thread");
        const blocks = [...document.querySelectorAll("#rendered-view [data-pb]")];
        const last = blocks.length;
        const a = document.createElement("div");
        a.className = "ask-a";
        a.textContent = "Early point [P2] and a late one [P" + last + "].";
        thread.appendChild(a);
        _pbpAskChipPass(a, [], new Set([2, last]));
        window.scrollTo(0, 0);
        await new Promise((r) => setTimeout(r, 300));
        const out = [];
        for (const chip of [...a.querySelectorAll(".ask-chip")]) {
          chip.click();
          await new Promise((r) => setTimeout(r, 1200));
          // The block the reader sees: in translation-only view (remembered
          // per URL) the original is hidden and its .pb-tr is on screen; a
          // hidden block measured 0 x 0 and passed the check vacuously.
          const orig = pbpAiBlockEl(Number(chip.dataset.p));
          const sib = orig && orig.nextElementSibling;
          const el = orig && orig.getClientRects().length ? orig : (sib && sib.classList.contains("pb-tr") ? sib : orig);
          const r = el.getBoundingClientRect();
          out.push({ p: chip.dataset.p, sy: scrollY, sh: document.documentElement.scrollHeight, ih: innerHeight, top: r.top, bottom: r.bottom, height: r.height, sheetTop: document.getElementById("ask-panel").getBoundingClientRect().top });
        }
        return out;
      });
      s.notes.push("ask-sheet-jump " + JSON.stringify(res));
      if (res.length < 2) s.failures.push("ask-sheet-jump: chips missing");
      for (const r of res) if (!(r.height > 0) || r.bottom > r.sheetTop + 1 || r.top < 0) s.failures.push("ask-sheet-jump: P" + r.p + " not above the sheet (or not rendered) " + JSON.stringify(r));
      // The scroll room under the sheet is the sheet's own height, not its
      // 70vh ceiling: at the end of the article no more than main's bottom
      // padding may separate the last block from the sheet.
      const tail = await page.evaluate(() => {
        window.scrollTo(0, document.documentElement.scrollHeight);
        const blocks = [...document.querySelectorAll("#rendered-view [data-pb], #rendered-view .pb-tr")].filter((b) => b.getClientRects().length);
        const last = blocks[blocks.length - 1].getBoundingClientRect();
        const main = document.querySelector("main");
        return { gap: document.getElementById("ask-panel").getBoundingClientRect().top - last.bottom,
          pad: parseFloat(getComputedStyle(main).paddingBottom), room: getComputedStyle(main).marginBottom,
          sheet: document.getElementById("ask-panel").getBoundingClientRect().height };
      });
      s.notes.push("ask-sheet-tail " + JSON.stringify(tail));
      if (tail.gap > tail.pad + 160) s.failures.push("ask-sheet-jump: " + Math.round(tail.gap) + "px of blank above the sheet at the article's end " + JSON.stringify(tail));
      await rep.shot(page, s, "ask-sheet-jump");
    });

    await step("de-light-typo", async () => {
      await setScheme("light");
      await setLang("de"); // ask-sheet-jump above leaves the UI in English
      await page.setViewportSize({ width: 1280, height: 900 });
      await seed("en-GB");
      await open();
      await typoShot("de-light-typo");
    });

    await step("zh-light-tr-only-heading", async () => {
      await setScheme("light");
      await setLang("zh_CN");
      await page.setViewportSize({ width: 900, height: 900 });
      await seed("");
      await open();
      await page.locator("#rendered-view").click({ position: { x: 20, y: 10 } });
      await page.keyboard.press("t");
      await page.waitForFunction(() => document.querySelectorAll("#rendered-view .pb-tr").length > 2, { timeout: 30_000 });
      await page.waitForTimeout(600);
      // A fresh article lands in the bilingual view and one "v" is
      // translation-only; but the view is remembered per URL (trview_), and
      // the preview surface's view-cycle step leaves this same URL in
      // translation-only, so walk the documented cycle (original -> bilingual
      // -> translated) instead of assuming where it starts.
      let mode = false;
      for (let i = 0; i < 3 && !mode; i++) {
        await page.keyboard.press("v");
        await page.waitForTimeout(600);
        mode = await page.evaluate(() => document.body.classList.contains("tr-only"));
      }
      if (!mode) s.failures.push("zh-light-tr-only: three v presses did not reach the translation-only view");
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.waitForTimeout(300);
      await rep.shot(page, s, "zh-light-tr-only");
    });
  } finally {
    await setLang("auto").catch(() => {});
    await setScheme("light").catch(() => {});
    detach();
    await page.close().catch(() => {});
  }
}

async function driveTranslateStop(context, worker, extId, rep) {
  const s = rep.surface("translate-stop");
  const page = await context.newPage();
  const detach = rep.attach(page, s);
  try {
    if (CONFIG.fault !== "ai-429") throw new Error("translate-stop requires --fault ai-429");
    await seedPreviewData(worker);
    await page.goto(`chrome-extension://${extId}/md-preview.html?k=${PREVIEW_KEY}`, { waitUntil: "load", timeout: TIMEOUT_MS });
    await page.waitForFunction(() => document.querySelectorAll("#rendered-view [data-pb]").length > 0);
    await page.locator("#btn-translate").click();
    await page.waitForFunction(() => _pbpTrState?.running && document.getElementById("tr-progress").textContent === t("trRateLimitWaiting", String(PBP_TR_BACKOFF_MS.at(-1) / 1000)));
    await rep.shot(page, s, "rate-limit-waiting");
    const requestsBefore = aiRequests.length;
    const started = Date.now();
    await page.locator("#btn-tr-stop").click();
    await page.waitForFunction(() => !_pbpTrState.running && document.getElementById("tr-progress").textContent === t("trStopped", String(Object.keys(_pbpTrState.trMd).length), String(_pbpTrState.work.length)));
    const elapsed = Date.now() - started;
    if (elapsed >= 1000) throw new Error(`Stop took ${elapsed}ms`);
    if (!await page.locator("#btn-translate").isEnabled()) throw new Error("Continue remains disabled");
    if (!await page.evaluate(()=>document.activeElement.id==="btn-translate")) throw new Error("Stop did not return keyboard focus to Continue");
    await page.waitForTimeout(250);
    if (aiRequests.length !== requestsBefore) throw new Error("AI request dispatched after Stop");
    s.notes.push(`Real HTTP 429 → Stop: ${elapsed}ms; ${requestsBefore} requests, no later dispatch; Continue enabled.`);
    await rep.shot(page, s, "stopped");
    s.consoleErrors = s.consoleErrors.filter((e) => e !== "Failed to load resource: the server responded with a status of 429 (Too Many Requests)");
  } catch (e) { s.failures.push(e.message); }
  finally { detach(); await page.close(); }
}

async function driveOptionsSaveFeedback(context, extId, rep) {
  const s = rep.surface("options-save");
  const page = await context.newPage();
  const detach = rep.attach(page, s);
  const requireState = (ok, message) => { if (!ok) throw new Error(message); };
  try {
    if (includesStep("locale-refresh")) {
    // Opening the default General tab does not click a category. Exercise
    // that entry with an older same-version dictionary.
    await page.goto(`chrome-extension://${extId}/options.html`);
    const waitReady = () => page.waitForFunction(() => document.documentElement.hasAttribute("data-options-ready")
      && document.getElementById("notify-errors").dataset.autosaveReady === "1");
    await waitReady();
    // Probe key: a label the merged Drive panel still renders (spec §6.1). The
    // expected text comes from the packaged dictionary, so a later copy edit
    // to zh_CN cannot turn this into a false failure.
    const freshLabel = await page.evaluate(async () => {
      const messages = await (await fetch(chrome.runtime.getURL("_locales/zh_CN/messages.json"))).json();
      return messages.driveLastSuccess?.message || "";
    });
    requireState(!!freshLabel, "zh_CN dictionary lacks driveLastSuccess, the stale-locale probe key");
    await page.evaluate(async () => {
      const oldMessages = await (await fetch(chrome.runtime.getURL("_locales/zh_CN/messages.json"))).json();
      delete oldMessages.driveLastSuccess;
      localStorage.setItem("pp-i18n-lang", "zh_CN");
      localStorage.setItem("pp-i18n-msgs", JSON.stringify(oldMessages));
      localStorage.setItem("pp-i18n-stamp", "zh_CN@" + chrome.runtime.getManifest().version);
      await chrome.storage.local.set({optLang:"zh_CN"});
    });
    await page.reload(); await waitReady(); await page.evaluate(() => pbpI18nReady());
    requireState(await page.evaluate(() => !location.hash), "default General entry unexpectedly carried a hash");
    requireState(await page.locator('[data-i18n="driveLastSuccess"]').textContent() === freshLabel,
      "same-version reload retained an older manual-language dictionary");
    // The merged panel has no per-device data-scope controls left to persist,
    // and opening General must not write the retired keys back.
    requireState(await page.evaluate(async () => !document.getElementById("drive-sync-vocabulary")
      && !document.getElementById("drive-sync-notes")
      && !Object.keys(await chrome.storage.local.get(null)).some((key) => /^driveSync/.test(key))),
      "default General tab still renders or writes the retired Drive data-scope controls");
    s.notes.push("PASS: default General entry refreshes a same-version stale locale and renders no Drive data-scope controls.");
    }
    if (includesStep("bookmark-gateway")) {
      await page.goto(`chrome-extension://${extId}/options.html#general`);
      await page.waitForFunction(() => document.documentElement.hasAttribute("data-options-ready"));
      const gatewayGeometry = (service, visibleIds) => page.evaluate(({service, visibleIds}) => {
        const rect = (e) => { const r = e.getBoundingClientRect(); return { width: r.width, height: r.height, left: r.left, right: r.right }; };
        const out = { overflow: document.documentElement.scrollWidth - innerWidth, viewport: innerWidth, boxes: {} };
        for (const id of ["opt-" + service + "-gateway-btn", "connect-" + service, ...visibleIds]) {
          const e = document.getElementById(id);
          out.boxes[id] = e ? { ...rect(e), visible: !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length) } : null;
        }
        // Rendered, not the [hidden] property: a display rule can override [hidden].
        const rendered = (e) => !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);
        const cf = document.getElementById(service + "-gateway-cloudflare"), custom = document.getElementById(service + "-gateway-custom");
        out.containers = { cloudflare: cf.hidden, custom: custom.hidden };
        out.rendered = { cloudflare: rendered(cf), custom: rendered(custom) };
        return out;
      }, {service, visibleIds});
      const assertGateway = (label, g, expectCf, expectCustom) => {
        if (g.overflow > 1) throw new Error(`${label}: horizontal overflow ${g.overflow}px`);
        if (g.rendered.cloudflare !== expectCf || g.rendered.custom !== expectCustom) throw new Error(`${label}: rendered containers wrong ${JSON.stringify(g.rendered)}`);
        if (g.containers.cloudflare !== !expectCf || g.containers.custom !== !expectCustom) throw new Error(`${label}: container [hidden] wrong ${JSON.stringify(g.containers)}`);
        for (const [id, r] of Object.entries(g.boxes)) {
          if (!r || !r.visible || r.width <= 0 || r.height <= 0 || r.left < 0 || r.right > g.viewport + 1) throw new Error(`${label}: ${id} not fully visible ${JSON.stringify(r)}`);
        }
      };
      const setGateway = async (service, type) => {
        await page.evaluate(({service, type}) => {
          const radio = document.querySelector(`input[name="bookmark-service"][value="${service}"]`);
          radio.checked = true; radio.dispatchEvent(new Event("change", { bubbles: true }));
          const gateway = document.getElementById("opt-" + service + "-gateway");
          gateway.value = type; gateway.dispatchEvent(new Event("change", { bubbles: true }));
        }, {service, type});
        await page.waitForTimeout(150);
      };
      try {
      const gatewayCases = activeScenario
        ? axisValues("locale", ["en","zh_CN","zh_TW","zh_HK","ja","de","fr","pl","ru"]).flatMap(locale => axisValues("scheme", ["light","dark"]).flatMap(mode =>
          axisValues("density", ["comfortable","compact"]).flatMap(density => axisValues("viewport", [320,420]).map(width => ({locale, mode, density, width})))))
        : [null];
      for (const gc of gatewayCases) {
      if (gc) {
        await page.evaluate(async (lang) => { await chrome.storage.local.set({optLang:lang}); initI18n(); await pbpI18nReady(); }, gc.locale);
        await page.setViewportSize({ width: gc.width, height: 640 });
        await page.evaluate(({mode,density}) => {
          document.documentElement.dataset.theme = mode === "dark" ? "catppuccin-mocha" : "modern-card";
          document.documentElement.dataset.density = density;
        }, gc);
      }
      const tag = gc ? `-${gc.locale}-${gc.density}-${gc.mode}-${gc.width}` : "";
      for (const service of ["karakeep", "linkding"]) {
        // Default state first: the gateway select and Connect are all a new user sees.
        await setGateway(service, "none");
        await page.locator("#opt-" + service + "-gateway-btn").scrollIntoViewIfNeeded();
        assertGateway(`${service} none`, await gatewayGeometry(service, []), false, false);
        await rep.shot(page, s, `bookmark-gateway-${service}-none${tag}`);
        const cases = [["cloudflare", ["opt-" + service + "-cf-id", "opt-" + service + "-cf-secret"]],
          ["custom", [1,2,3,4].flatMap(n => ["opt-" + service + "-gw-name-" + n, "opt-" + service + "-gw-value-" + n])]];
        for (const [type, ids] of cases) {
          await setGateway(service, type);
          await page.locator("#connect-" + service).scrollIntoViewIfNeeded();
          assertGateway(`${service} ${type}`, await gatewayGeometry(service, ids), type === "cloudflare", type === "custom");
          await rep.shot(page, s, `bookmark-gateway-${service}-${type}${tag}`);
        }
        await setGateway(service, "none");
      }
      if (gc) recordCase({ locale: gc.locale, scheme: gc.mode, density: gc.density, viewport: gc.width });
      }
      } finally {
        await page.evaluate(() => {
          const radio = document.querySelector('input[name="bookmark-service"][value="pinboard"]');
          radio.checked = true; radio.dispatchEvent(new Event("change", { bubbles: true }));
        }).catch(() => {});
      }
      s.notes.push("PASS: Karakeep and linkding access gateway (none, Cloudflare, custom) stay inside the viewport with the Connect button visible.");
    }
    if (!includesStep("save-failure")) return;
    await page.goto(`chrome-extension://${extId}/options.html#general`);
    await page.waitForFunction(() => document.documentElement.hasAttribute("data-options-ready")
      && document.getElementById("notify-errors").dataset.autosaveReady === "1");
    if (activeScenario) {
      await page.setViewportSize({ width: axisValues("viewport", [320,420])[0], height: 640 });
      await page.evaluate(async ({locale,mode,density}) => {
        await chrome.storage.local.set({optLang:locale}); initI18n(); await pbpI18nReady();
        document.documentElement.dataset.theme = mode === "dark" ? "catppuccin-mocha" : "modern-card";
        document.documentElement.dataset.density = density;
      }, {locale: axisValues("locale", ["en","zh_CN","zh_TW","zh_HK","ja","de","fr","pl","ru"])[0], mode: axisValues("scheme", ["light","dark"])[0], density: axisValues("density", ["comfortable","compact"])[0]});
    }
    let failureAttempt = 0;
    const fail = async () => {
      failureAttempt = await page.evaluate(() => {
        window.qaOriginalPersist ||= persistSettings;
        persistSettings = async () => { window.qaFailureAttempts = (window.qaFailureAttempts || 0) + 1; throw new Error("QA_EXPECTED_SAVE_FAILURE"); };
        const e = document.getElementById("notify-errors");
        e.checked = !e.checked; e.dispatchEvent(new Event("change", { bubbles: true }));
        // Always change a real setting so a no-op delta cannot skip the fault.
        const tags = document.getElementById("qs-default-tags");
        tags.value = `qa-failure-${window.qaFailureRevision = (window.qaFailureRevision || 0) + 1}`;
        tags.dispatchEvent(new Event("input", {bubbles:true}));
        window.scrollTo(0, document.documentElement.scrollHeight);
        return window.qaFailureAttempts || 0;
      });
    };
    const waitFailure = () => page.waitForFunction((after) => window.qaFailureAttempts > after
      && !document.getElementById("opt-global-alert").classList.contains("hidden")
      && document.getElementById("opt-global-alert").textContent === t("optSaveFailed")
      && !document.getElementById("auto-save-retry").disabled
      && document.getElementById("auto-save-retry").getAttribute("aria-disabled") !== "true", failureAttempt);
    await fail(); await waitFailure();
    const measure = () => page.evaluate(() => {
      const rect = (e) => { const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }; };
      return { alert: rect(document.getElementById("opt-global-alert")), retry: rect(document.getElementById("auto-save-retry")), header: rect(document.querySelector(".container > header")), viewport: {width:innerWidth, height:innerHeight} };
    });
    const assertVisible = (g, names = ["alert", "retry"]) => {
      for (const name of names) {
        const r = g[name];
        if (r.height <= 0 || r.width <= 0 || r.top < 0 || r.bottom > g.viewport.height + 1 || r.left < 0 || r.right > g.viewport.width + 1) throw new Error(`${name} feedback is outside viewport: ${JSON.stringify(g)}`);
      }
    };
    assertVisible(await measure());
    await rep.shot(page, s, "failure-while-scrolled");
    await page.evaluate(() => window.scrollTo(0, 0));
    assertVisible(await measure(), ["alert", "retry", "header"]);
    await rep.shot(page, s, "failure-at-title");
    await page.waitForTimeout(4500);
    if (!await page.locator("#auto-save-retry").isVisible()) throw new Error("Failure cleared without a successful save");
    await page.evaluate(() => {
      window.qaAlertMutations = 0;
      new MutationObserver((m) => { window.qaAlertMutations += m.length; }).observe(document.getElementById("opt-global-alert"), {subtree:true, childList:true, characterData:true});
    });
    failureAttempt = await page.evaluate(() => window.qaFailureAttempts);
    await page.locator("#auto-save-retry").click();
    await waitFailure();
    if (!await page.evaluate(() => document.activeElement === document.getElementById("auto-save-retry"))) throw new Error("Failed retry lost keyboard focus");
    failureAttempt = await page.evaluate(() => window.qaFailureAttempts);
    await page.keyboard.press("Enter");
    await waitFailure();
    if (!await page.evaluate(() => document.activeElement === document.getElementById("auto-save-retry"))) throw new Error("Consecutive Enter retry lost keyboard focus");
    failureAttempt = await page.evaluate(() => {
      window.qaFailingPersist=persistSettings;
      persistSettings=async()=>{window.qaFailureAttempts++;await new Promise((resolve,reject)=>{window.qaRejectHeldSave=()=>reject(new Error("QA_EXPECTED_SAVE_FAILURE"));});};
      return window.qaFailureAttempts;
    });
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.getElementById("auto-save-retry").getAttribute("aria-disabled") === "true" && !!window.qaRejectHeldSave);
    if (!await page.evaluate(() => document.activeElement === document.getElementById("auto-save-retry"))) throw new Error("Pending retry lost keyboard focus");
    await page.keyboard.press("Enter");
    await page.evaluate(() => window.qaRejectHeldSave());
    await waitFailure();
    await page.evaluate(() => new Promise(r=>setTimeout(r,0)));
    if (await page.evaluate(()=>window.qaFailureAttempts)!==failureAttempt+1) throw new Error("Busy retry enqueued duplicate saves");
    await page.evaluate(()=>{persistSettings=window.qaFailingPersist;});
    if (await page.evaluate(() => window.qaAlertMutations) !== 0) throw new Error("Same failure re-announced by rewriting the live region");
    await page.evaluate(() => { persistSettings = window.qaOriginalPersist; });
    await page.locator("#auto-save-retry").focus(); await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.getElementById("opt-global-alert").classList.contains("hidden"));
    if (!await page.evaluate(async () => (await pbpReadSettingsWithSecrets({notifyErrors:true})).notifyErrors === document.getElementById("notify-errors").checked)) throw new Error("Retry did not persist edited settings");
    await rep.shot(page, s, "retry-success");

    // A completed older snapshot cannot advertise a newer edit as saved.
    await page.evaluate(() => {
      window.qaSaveStarted = false;
      const gate = new Promise((r) => { window.qaReleaseSave = r; });
      persistSettings = async (d) => { window.qaSaveStarted = true; await gate; return window.qaOriginalPersist(d); };
      const e = document.getElementById("notify-errors"); e.checked = !e.checked; e.dispatchEvent(new Event("change", {bubbles:true}));
    });
    await page.waitForFunction(() => window.qaSaveStarted);
    await page.evaluate(() => {
      const e = document.getElementById("notify-batch-save"); e.checked = !e.checked; e.dispatchEvent(new Event("change", {bubbles:true}));
      window.qaReleaseSave();
    });
    await page.waitForFunction(() => document.getElementById("auto-save-status").textContent === t("saving"));
    await page.waitForFunction(() => document.getElementById("auto-save-status").classList.contains("saved"));
    await page.waitForFunction(() => document.getElementById("auto-save-status").textContent === t("optAutoSave") && !document.getElementById("auto-save-status").classList.contains("saved"));
    if (!await page.evaluate(async () => {
      const d = await pbpReadSettingsWithSecrets({notifyErrors:true, notifyBatchSave:true});
      return d.notifyErrors === document.getElementById("notify-errors").checked && d.notifyBatchSave === document.getElementById("notify-batch-save").checked;
    })) throw new Error("Queued newer edit did not finish saving");
    await page.evaluate(() => { persistSettings = window.qaOriginalPersist; });

    for (const locale of axisValues("locale", ["en","zh_CN","zh_TW","zh_HK","ja","de","fr","pl","ru"])) {
      await page.evaluate(async (lang) => { await chrome.storage.local.set({optLang:lang}); initI18n(); await pbpI18nReady(); }, locale);
      for (const mode of axisValues("scheme", ["light","dark"])) for (const density of axisValues("density", ["comfortable","compact"])) for (const width of axisValues("viewport", [320,420])) {
        await page.setViewportSize({width,height:640});
        await page.evaluate(({mode,density}) => {
          document.documentElement.dataset.theme = mode === "dark" ? "catppuccin-mocha" : "modern-card";
          document.documentElement.dataset.density = density;
        }, {mode,density});
        await fail(); await waitFailure();
        assertVisible(await measure());
        await page.evaluate(() => window.scrollTo(0, 0));
        const g = await measure(); assertVisible(g, ["alert", "retry", "header"]);
        await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
        const clearance = await page.evaluate(() => document.querySelector(".panel.active").getBoundingClientRect().bottom <= innerHeight + 1);
        if (!clearance) throw new Error(`${locale}/${mode}/${density}/${width}: final settings cannot scroll into view`);
        const focusVisible = await page.evaluate(() => {
          // A control inside a closed <details> still reports a box but cannot
          // take focus; the last REACHABLE control is the one to test (the
          // Account tab ends in the collapsed connection overview).
          const controls = [...document.querySelectorAll('.panel.active input:not([type="hidden"]), .panel.active button, .panel.active textarea')].filter(el=>el.getBoundingClientRect().height && !el.disabled && !el.closest("details:not([open]) > :not(summary)"));
          const el = controls.at(-1);
          if (!el) return false;
          el.blur();
          window.scrollTo(0, Math.max(0, scrollY + el.getBoundingClientRect().bottom - innerHeight + 4));
          el.focus();
          return document.activeElement === el && el.getBoundingClientRect().bottom <= innerHeight + 1;
        });
        if (!focusVisible) throw new Error(`${locale}/${mode}/${density}/${width}: keyboard focus cannot scroll into view`);
        await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
        s.notes.push(JSON.stringify({locale,mode,density,width,...g}));
        if (["en","zh_CN","de"].includes(locale) && width === 320 && density === "comfortable") await rep.shot(page,s,`${locale}-${mode}-320`);
        recordCase({ locale, scheme: mode, density, viewport: width });
      }
    }
    // Bring the edited field right up to the viewport edge before the write
    // fails. A sticky status can pass every bounds check yet cover its caret.
    await page.goto(`chrome-extension://${extId}/options.html#quick`);
    await page.waitForFunction(() => document.documentElement.hasAttribute("data-options-ready"));
    const field = page.locator("#qs-default-tags");
    await field.focus();
    await field.evaluate(el => {
      window.scrollBy(0, el.getBoundingClientRect().top - 8);
      persistSettings = async () => { throw new Error("QA_EXPECTED_SAVE_FAILURE"); };
    });
    await page.keyboard.insertText("edge-test");
    await page.waitForFunction(() => document.getElementById("opt-global-alert").dataset.autosaveFailure === "1");
    assertVisible(await measure());
    const editable = await field.evaluate(el => {
      const r = el.getBoundingClientRect();
      return document.activeElement === el && document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === el;
    });
    if (!editable) throw new Error("Save failure covered or blurred the field being edited");
    await rep.shot(page, s, "failure-beside-focused-field");
    s.notes.push("PASS: persistent visible failure, focus clearance, same-error live-region dedupe, keyboard retry, queued edit status, selected locale/theme/density/width geometries, original brief success feedback.");
  } catch (e) { s.failures.push(e.stack); }
  finally {
    detach();
    // Keep injected errors in screenshot events; exempt only this named fixture.
    s.consoleErrors = s.consoleErrors.filter((e) => !e.includes("QA_EXPECTED_SAVE_FAILURE"));
    await page.close().catch(() => {});
  }
}

async function drivePopupDrafts(context, worker, extId, rep) {
  const s=rep.surface('popup-drafts');
  const page=await context.newPage();
  let cdp,session,sourceTab,boundaryTabs=false;
  try {
    await page.goto(ARTICLE_URL); await page.bringToFront();
    sourceTab=await worker.evaluate(async(url)=>(await chrome.tabs.query({})).find(tab=>tab.url===url),ARTICLE_URL);
    cdp=await context.browser().newBrowserCDPSession();
    await cdp.send('Target.setDiscoverTargets',{discover:true});
    const evaluate = async (expression) => {
      let r;
      try { r = await session.send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true}); }
      catch (e) { throw new Error(`Popup evaluation ${expression.slice(0,100)}: ${e.message}`); }
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    };
    const open = async (ready = true) => {
      const popupUrl=`chrome-extension://${extId}/popup.html`;
      if (boundaryTabs) {
        // Repeated native popup creation is OS-focus-sensitive under Xvfb.
        // The first close/reopen pair above uses the real toolbar. Boundary
        // cases run the same popup document in disposable extension tabs,
        // with its active-tab API returning the real source tab.
        const tabPage=await context.newPage();
        await tabPage.addInitScript((source)=>{
          const query=chrome.tabs.query.bind(chrome.tabs);
          chrome.tabs.query=(info,...rest)=>info.active?Promise.resolve([source]):query(info,...rest);
        },sourceTab);
        await tabPage.goto(popupUrl);
      } else {
        await worker.evaluate(async()=>{
          const windows=await chrome.windows.getAll({windowTypes:["normal"]});
          const windowId=windows[0].id;
          await chrome.windows.update(windowId,{focused:true});
          await chrome.action.openPopup({windowId});
        });
      }
      const deadline=Date.now()+15000;let target;
      while(Date.now()<deadline) {
        const r=await cdp.send('Target.getTargets');
        target=r.targetInfos.find(t=>t.url===popupUrl && t.type==='page');
        if(target) break;
        await new Promise(r=>setTimeout(r,100));
      }
      if(!target)throw new Error('popup missing');
      const {sessionId}=await cdp.send('Target.attachToTarget',{targetId:target.targetId,flatten:false});
      session=createTargetSession(cdp,sessionId);
      await session.send('Runtime.enable');await session.send('Page.enable');
      for(let i=0;i<150;i++) {
        const r=await session.send('Runtime.evaluate',{expression:ready ? 'typeof _pageInfoReady !== "undefined" && _pageInfoReady && _popupDraftContext?.ready' : 'typeof _popupDraftContext !== "undefined" && !!_popupDraftContext',returnByValue:true});
        if(r.result.value)break;await new Promise(r=>setTimeout(r,100));
      }
      await new Promise(r=>setTimeout(r,1000));
      return target.targetId;
    };
    let id=await open();
    await session.send('Runtime.evaluate',{expression:'document.getElementById("description-input").value="UX_UNSAVED_DRAFT_20261007";document.getElementById("description-input").dispatchEvent(new Event("input",{bubbles:true}));document.getElementById("title-input").value="UX edited title";document.getElementById("title-input").dispatchEvent(new Event("input",{bubbles:true}));currentTags=["manual-one","manual-two"];_tagsUserTouched=true;renderTags();document.getElementById("tags-input").value="pending-tag";document.getElementById("tags-input").dispatchEvent(new Event("input",{bubbles:true}));for(const id of ["private-check","readlater-check"]){document.getElementById(id).checked=true;document.getElementById(id).dispatchEvent(new Event("change",{bubbles:true}));}document.getElementById("url-input").value+="?edited=1";document.getElementById("url-input").dispatchEvent(new Event("input",{bubbles:true}));'});
    let r=await session.send('Page.captureScreenshot',{format:'png'});rep.saveShotBuffer(Buffer.from(r.data,'base64'),s,'before-close');
    const before=await session.send('Runtime.evaluate',{expression:'({form:pbpPopupDraftSnapshot(),dirty:pbpPopupFormIsDirty()})',returnByValue:true});
    await cdp.send('Target.closeTarget',{targetId:id});session.close();session=null;
    await page.bringToFront();id=await open();
    const after=await session.send('Runtime.evaluate',{expression:'({form:pbpPopupDraftSnapshot(),dirty:pbpPopupFormIsDirty()})',returnByValue:true});
    r=await session.send('Page.captureScreenshot',{format:'png'});rep.saveShotBuffer(Buffer.from(r.data,'base64'),s,'after-reopen');
    s.notes.push(JSON.stringify({before:before.result.value,after:after.result.value}));
    if (JSON.stringify(before.result.value) !== JSON.stringify(after.result.value)) throw new Error("Unsaved draft did not survive popup close/reopen");
    await cdp.send('Target.closeTarget',{targetId:id});
    session.close();session=null;
    boundaryTabs=true;
    // Hold only the read response. Input writes still run in the real SW and
    // must merge into its prior row even after this document closes.
    await worker.evaluate(() => {
      self.qaDraftReadResolvers=[];
      self.qaDraftOriginalHandler=pbpRunPopupDraft;
      pbpRunPopupDraft=async(message)=>{
        const result=await self.qaDraftOriginalHandler(message);
        if(message.action==='read')await new Promise(r=>self.qaDraftReadResolvers.push(r));
        return result;
      };
    });
    await page.bringToFront();id=await open(false);
    await evaluate('document.getElementById("title-input").value="Edited before restore";document.getElementById("title-input").dispatchEvent(new Event("input",{bubbles:true}));');
    await cdp.send('Target.closeTarget',{targetId:id});session.close();session=null;
    await worker.evaluate(() => {pbpRunPopupDraft=self.qaDraftOriginalHandler;for(const r of self.qaDraftReadResolvers)r();});
    await page.bringToFront();id=await open();
    const merged=await evaluate('pbpPopupDraftSnapshot()');
    if(merged.title!=='Edited before restore'||merged.notes!==before.result.value.form.notes||merged.tags.join('|')!==before.result.value.form.tags.join('|')||!merged.private)throw new Error('Pending restore lost edited or untouched fields');
    await evaluate('document.getElementById("url-input").value="";document.getElementById("url-input").dispatchEvent(new Event("input",{bubbles:true}));document.getElementById("description-input").value="Empty URL note";document.getElementById("description-input").dispatchEvent(new Event("input",{bubbles:true}));');
    await cdp.send('Target.closeTarget',{targetId:id});session.close();session=null;
    await page.bringToFront();id=await open();
    const empty=await evaluate('({draft:pbpPopupDraftSnapshot(),editable:!document.getElementById("main-section").classList.contains("unsupported-url"),lookup:bookmarkLookup.status})');
    if(empty.draft.url!==''||empty.draft.notes!=='Empty URL note'||!empty.editable||empty.lookup!=='idle')throw new Error('Incomplete URL was lost or queried automatically');
    // Recent lookup shares Pinboard's 3.1s queue with all prior popup opens.
    // Start the actual editor and type while it waits; draft ownership must
    // already be correct, independently of that network completion.
    await evaluate('void loadBookmarkForEdit("https://example.com/qa-recent-edit",settings.pinboardToken)');
    for (let i=0;i<50;i++) {
      if(await evaluate('document.getElementById("url-input").value==="https://example.com/qa-recent-edit"'))break;
      await new Promise(r=>setTimeout(r,100));
    }
    await evaluate('document.getElementById("description-input").value="Recent edit retained";document.getElementById("description-input").dispatchEvent(new Event("input",{bubbles:true}));');
    await cdp.send('Target.closeTarget',{targetId:id});session.close();session=null;
    await page.bringToFront();id=await open();
    const recent=await evaluate('({draft:pbpPopupDraftSnapshot(),scope:_popupDraftContext.pageUrl})');
    if(recent.draft.url!=='https://example.com/qa-recent-edit'||recent.draft.notes!=='Recent edit retained'||recent.scope!==ARTICLE_URL)throw new Error('Recent edit restored under the wrong scope');
    await evaluate('pbpDiscardPopupDraft()');
    await cdp.send('Target.closeTarget',{targetId:id});session.close();session=null;
    await page.bringToFront();id=await open();
    const cleared=await evaluate('({restored:_popupDraftRestored,url:document.getElementById("url-input").value})');
    if(cleared.restored||cleared.url.includes('qa-recent-edit'))throw new Error('Discarded recent edit resurrected');
    s.notes.push('PASS: real toolbar close/reopen; disposable extension-tab boundaries with real source-tab API fixture: pending restore field merge, editable empty URL/no lookup, recent source scope, explicit discard.');
    await cdp.send('Target.closeTarget',{targetId:id});
  }catch(e){s.failures.push(e.stack);}
  finally{session?.close();await cdp?.detach().catch(()=>{});await page.close().catch(()=>{});}
}


const qaDetails = { label: CONFIG.label, surfaces: CONFIG.surfaces, check: CONFIG.check, headless: CONFIG.headless };
await isolateQaDisplay('drive', qaDetails);
startQa('drive', qaDetails);
const runDir = join(process.env.PBP_QA_REPORT_DIR, CONFIG.label);
// Same label overwrites, but the previous run survives one generation as
// <label>-prev (Codex review: silent rm of a kept baseline is a footgun).
const prevDir = `${runDir}-prev`;
if (existsSync(runDir)) {
  rmSync(prevDir, { recursive: true, force: true });
  renameSync(runDir, prevDir);
}
mkdirSync(runDir, { recursive: true });
const rep = new Reporter(runDir);
const profile = join(runDir, ".profile");
const cleanupProfile = guardProfile(profile, CONFIG.keepProfile);

const needsOptionalHosts = !AUDIT || AUDIT.selected.some(row => row.needsNetwork);
const { server: aiServer, port: aiPort, requests: aiRequests } = needsOptionalHosts
  ? await startAiMock() : { server: null, port: 0, requests: [] };
if (aiServer) console.log(`[qa-drive] AI mock on http://127.0.0.1:${aiPort}/v1 (chat/completions)`);

let context = null;
try {
  // Phase 1: create profile + seed, then close so we can patch prefs.
  console.log("[qa-drive] phase 1: launch, seed state");
  context = await launchContext(profile);
  await installRoutes(context, rep.network, aiPort);
  let worker = await getWorker(context);
  const extId = new URL(worker.url()).hostname;
  console.log(`[qa-drive] extension: ${extId}`);
  await new Promise((r) => setTimeout(r, 1200));
  await seedAll(context, worker, aiPort);
  let grants = {};
  if (needsOptionalHosts) {
  await context.close();
  context = null;

  // Phase 2: grant loopback host permission in prefs, relaunch, verify.
  console.log("[qa-drive] phase 2: grant loopback host permission, relaunch");
  grantLoopbackHostInPrefs(profile, extId);
  context = await launchContext(profile);
  await installRoutes(context, rep.network, aiPort);
  worker = await getWorker(context);
  // Probe EVERY origin the prefs patch claims to grant (Codex review: a
  // single-origin probe can green-light a half-applied grant).
  grants = await worker.evaluate(async (origins) => {
    const out = {};
    for (const o of origins) out[o] = await chrome.permissions.contains({ origins: [o] });
    return out;
  }, ["http://127.0.0.1/*", "http://localhost/*", "https://freedictionaryapi.com/*"]);
  const granted = Object.values(grants).every(Boolean);
  console.log(`[qa-drive] host permission grants: ${JSON.stringify(grants)}`);
  if (!granted) console.warn("[qa-drive] WARN: prefs grant did not (fully) stick — AI/dictionary states will fail with host_permission");
  }
  worker.on("console", (m) => {
    if (m.type() === "error") rep.network.push({ disposition: "sw-console-error", origin: "sw", path: m.text().slice(0, 160) });
  });

  const drivers = {
    options: () => driveOptions(context, extId, rep),
    library: () => driveLibrary(context, extId, rep),
    journey: () => driveJourney(context, worker, extId, rep),
    preview: () => drivePreview(context, worker, extId, rep),
    selection: () => driveSelection(context, worker, extId, rep),
    pinboard: () => drivePinboard(context, rep),
    popup: () => drivePopup(context, worker, extId, rep),
    drafts: () => drivePopupDrafts(context, worker, extId, rep),
    discovery: () => driveDiscovery(context, worker, extId, rep),
    "reader-export": () => driveReaderExport(context, worker, extId, rep),
    "reader-bookmark": () => driveReaderBookmark(context, worker, extId, rep),
    "reader-controls": () => driveReaderControls(context, worker, extId, rep),
    layouts: () => driveNarrowLayouts(context, worker, extId, rep),
    "translate-stop": () => driveTranslateStop(context, worker, extId, rep),
    "options-save": () => driveOptionsSaveFeedback(context, extId, rep),
    themes: () => driveThemes(context, worker, extId, rep),
    faults: () => driveFaults(context, worker, extId, rep),
    "reader-edge": () => driveReaderEdge(context, worker, extId, rep),
  };
  if (AUDIT) {
    const scopedDrivers = Object.fromEntries(Object.entries(drivers).map(([name, drive]) => [name, async scenario => {
      console.log(`[qa-drive] scenario: ${scenario.id}`);
      activeScenario = scenario;
      activeCases = [];
      const expectedCases = qaExpectedCases(scenario, AUDIT.filters.axes, { font: actualFont, representative: CONFIG.readerControlsRepresentative });
      CONFIG.fault = "";
      // Reset fixture settings between independently selected scenarios. No
      // scenario relies on another driver's theme, locale or account writes.
      await seedAll(context, worker, aiPort);
      CONFIG.fault = scenario.fault || "";
      const first = rep.surfaces.length;
      await drive();
      const surfaces = rep.surfaces.slice(first);
      const matrix = expectedCases.some(row => Object.keys(row).some(axis => !["font", "dpr", "fault"].includes(axis)));
      if (!matrix) recordCase(scenario.fault ? { fault: CONFIG.fault } : {});
      try { assertQaCases(expectedCases, activeCases); }
      catch (error) { surfaces[0].failures.push(error.message); }
      const failures = surfaces.flatMap(surface => surface.failures);
      const errors = surfaces.flatMap(surface => [...surface.pageErrors, ...surface.consoleErrors]);
      return { status: failures.length || errors.length ? "failed" : "passed", failures, errors, cases: activeCases,
        shots: surfaces.flatMap(surface => surface.states.map(state => state.file)) };
    }]));
    await runQaScenarios(AUDIT, scopedDrivers);
    activeScenario = null;
  } else {
    for (const surface of CONFIG.surfaces) {
      console.log(`[qa-drive] surface: ${surface}`);
      await drivers[surface]();
    }
  }

  writeFileSync(join(runDir, "ai-requests.json"), JSON.stringify(aiRequests, null, 2));
  // Provenance (Codex review: a report you can't tie to a commit/browser
  // version can't anchor comparisons later).
  const git = (args) => { try { return execFileSync("git", args, { cwd: REPO, encoding: "utf8" }).trim(); } catch { return null; } };
  rep.finish({
    label: CONFIG.label,
    surfaces: CONFIG.surfaces,
    headless: CONFIG.headless,
    siteTheme: CONFIG.siteTheme,
    extensionId: extId,
    hostPermissionGrants: grants,
    aiRequests: aiRequests.length,
    environment: {
      commit: git(["rev-parse", "--short", "HEAD"]),
      dirty: (git(["status", "--short"]) || "").split("\n").filter(Boolean).length,
      chromium: context.browser()?.version() || null,
      node: process.version,
      platform: process.platform,
      fontconfig: process.env.FONTCONFIG_FILE || null,
    },
  });
  await diffAgainstPrev(runDir, prevDir).catch((e) => console.warn(`[qa-drive] diff failed: ${e.message}`));
  console.log(`[qa-drive] report: ${join(runDir, "report.md")}`);
  const failures = rep.surfaces.reduce((n, s) => n + s.failures.length, 0);
  const errors = rep.surfaces.reduce((n, s) => n + s.pageErrors.length + s.consoleErrors.length, 0);
  console.log(`[qa-drive] done: ${rep.shotSeq} shots, ${failures} driver failure(s), ${errors} page/console error(s)`);
  if ((CONFIG.check || AUDIT) && (failures || errors)) process.exitCode = 1;
} catch (error) {
  console.error(`[qa-drive] fatal: ${error.message}`);
  process.exitCode = 2;
} finally {
  await context?.close().catch(() => {});
  aiServer?.close();
  try { AUDIT?.finish(); } catch (error) { console.error(`[qa-drive] coverage: ${error.message}`); process.exitCode = 2; }
  cleanupProfile();
}
