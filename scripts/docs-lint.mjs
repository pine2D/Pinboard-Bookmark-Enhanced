#!/usr/bin/env node
// docs-lint: mechanical guardrails for the user-facing docs (2026-07).
// The judgment work lives in the content-l10n / humanizer skills at writing
// time; this lint freezes their OUTPUT CONTRACTS so later edits can't drift:
//   1. README x9 structural mirror (feature bullets, subsections, links,
//      code spans, bold pairing, the "15" claims in tagline).
//   2. Feature-bullet delimiter policy: colon-family for en/CJK/de/fr;
//      pl/ru keep the spaced dash ON PURPOSE (myslnik / tire are native
//      punctuation there, not an AI artifact -- do not "unify" them).
//   3. English prose dash ban: README.md and docs/privacy.md carry no
//      spaced em dash (the loudest AI tell; per-locale files follow their
//      own conventions and are exempt).
//   4. Temporary-item expiry (.agents/registers/expiring-items.md, moved out of
//      AGENTS.md 2026-11-05): every item under the
//      "## 临时事项" heading that carries a 到期日 must still be in the
//      future. Prose plus a human memory was the only thing retiring
//      one-time migrations; this makes the date machine-checkable.
// Run standalone (node scripts/docs-lint.mjs) or via verify.sh / CI.
// tempItems() is exported for scripts/registers-lint.mjs --due-within (the
// weekly sentinel and scripts/doctor.mjs read due dates through it); the lint
// itself only runs when this file is the entry point.
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const READMES = [
  "README.md", "README.zh-CN.md", "README.zh-TW.md", "README.zh-HK.md",
  "README.ja.md", "README.de.md", "README.fr.md", "README.pl.md", "README.ru.md",
];
const DASH_DELIM_ALLOWED = new Set(["README.pl.md", "README.ru.md"]);
const EN_PROSE_DASH_BAN = ["README.md", "SECURITY.md", "docs/privacy.md", "docs/troubleshooting.md", "docs/data-format.md"];

// ---- 4. Temporary items: expiry has a 14-day grace window ----
// One-time migrations/sweeps are registered in TEMP_FILE under "## 临时事项"
// with a 到期日 (the section left the always-loaded AGENTS.md on 2026-11-05;
// .agents/ is neither published by Pages nor packaged into the release ZIP).
// Retired items are rewritten as a parenthetical history line with no 到期日
// ("（... 已于 2026-08-26 退役 ...）"), which is why the date has to be read
// off the 到期日 marker and not off any date in the line. Grace window: an
// item overdue by 1-14 days WARNs by name (with a day count) but does not
// fail the build; overdue by more than 14 days it FAILs, same as a bullet
// whose 到期日 date is calendar-invalid, or one that carries no 到期日
// marker at all and isn't the retired parenthetical history form.
export const TEMP_FILE = ".agents/registers/expiring-items.md";
const TEMP_HEADING = "## 临时事项";
export const TEMP_GRACE_DAYS = 14;
const HISTORY_FORM = /^-\s*（.*已于\s*\d{4}-\d{2}-\d{2}\s*退役.*）\s*$/;

// Every top-level bullet of the 临时事项 section, parsed. Pure: text in.
// Returns null when the section is missing. Each item:
//   { lineNo, title, kind, due }  kind: "due" (due = "YYYY-MM-DD", valid),
//   "history", "no-marker", "no-date", "invalid-date" (due = the bad text).
export function tempItems(text) {
  const lines = text.split("\n");
  const tempStart = lines.findIndex((l) => l.startsWith(TEMP_HEADING));
  if (tempStart === -1) return null;
  const rest = lines.slice(tempStart + 1);
  const end = rest.findIndex((l) => l.startsWith("## "));
  const section = end === -1 ? rest : rest.slice(0, end);
  const items = [];
  for (const [i, line] of section.entries()) {
    if (!/^-\s/.test(line)) continue; // only top-level bullets carry 到期日
    const lineNo = tempStart + 2 + i;
    // Title: the bolded lead of the bullet, e.g. "- **`x` 可退役（到期日 ...）**：..."
    const title = (/^-\s+\*\*(.+?)\*\*/.exec(line) || [])[1] || line.trim().slice(0, 60);
    if (!line.includes("到期日")) {
      items.push({ lineNo, title, kind: HISTORY_FORM.test(line.trim()) ? "history" : "no-marker", due: null });
      continue;
    }
    const due = /到期日[：:\s]*(\d{4}-\d{2}-\d{2})/.exec(line);
    if (!due) { items.push({ lineNo, title, kind: "no-date", due: null }); continue; }
    const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(due[1]);
    const y = Number(dm[1]), mo = Number(dm[2]), d = Number(dm[3]);
    const dueUtc = Date.UTC(y, mo - 1, d);
    const calendarValid = new Date(dueUtc).getUTCFullYear() === y &&
      new Date(dueUtc).getUTCMonth() === mo - 1 && new Date(dueUtc).getUTCDate() === d;
    items.push({ lineNo, title, kind: calendarValid ? "due" : "invalid-date", due: due[1] });
  }
  return items;
}

function checkTempItems(errors, warnings) {
  const items = tempItems(readFileSync(TEMP_FILE, "utf8"));
  if (items === null) {
    errors.push(`${TEMP_FILE}: "${TEMP_HEADING}" section is gone (expiry gate has nothing to check)`);
    return;
  }
  const now = new Date();
  const today = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
  ].join("-");
  const todayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  for (const { lineNo, title, kind, due } of items) {
    if (kind === "history") continue;
    if (kind === "no-marker") {
      errors.push(`${TEMP_FILE}:${lineNo}: 临时事项 "${title}" has no 到期日 marker and is not the retired parenthetical history form (（…已于 YYYY-MM-DD 退役…）)`);
      continue;
    }
    if (kind === "no-date") {
      errors.push(`${TEMP_FILE}:${lineNo}: 临时事项 "${title}" says 到期日 but carries no YYYY-MM-DD date`);
      continue;
    }
    if (kind === "invalid-date") {
      errors.push(`${TEMP_FILE}:${lineNo}: 临时事项 "${title}" 到期日 ${due} is not a valid calendar date`);
      continue;
    }
    const [y, mo, d] = due.split("-").map(Number);
    const overdueDays = Math.round((todayUtc - Date.UTC(y, mo - 1, d)) / 86400000);
    if (overdueDays <= 0) continue; // not yet due
    if (overdueDays <= TEMP_GRACE_DAYS) {
      warnings.push(`${TEMP_FILE}:${lineNo}: 临时事项 "${title}" 到期日 ${due} 已过期（今天 ${today}）：${overdueDays} days overdue; hard failure after ${TEMP_GRACE_DAYS} days`);
    } else {
      errors.push(`${TEMP_FILE}:${lineNo}: 临时事项 "${title}" 到期日 ${due} 已过期（今天 ${today}，超期 ${overdueDays} 天，超过 ${TEMP_GRACE_DAYS} 天宽限期），删它或改期`);
    }
  }
}

function main() {
const errors = [];
const warnings = [];

const blocks = {};

// 5. Core features only (user rule, repeated five times by 2026-11-05; .agents/guide.md 「对外材料只讲核心」): outward-facing
//    feature lists name core features, one sentence each and two at most. The caps below hold today's copy
//    with little room; a bullet over them gets cut, the caps do not get raised. Lengths are visible
//    characters after stripping Markdown, by script: CJK runs about half the length of Latin.
const CORE_MAX_BULLETS = 15;
const CORE_MAX_CHARS = { "README.md": 140, "docs/index.md": 140, "README.zh-CN.md": 70, "README.zh-TW.md": 70,
  "README.zh-HK.md": 70, "README.ja.md": 85, "README.de.md": 180, "README.fr.md": 180, "README.pl.md": 180, "README.ru.md": 180 };
function checkCoreOnly(f, bullets) {
  if (bullets.length > CORE_MAX_BULLETS) errors.push(`${f}: ${bullets.length} feature bullets; core features only, at most ${CORE_MAX_BULLETS}`);
  for (const line of bullets) {
    const text = line.slice(2).replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[*`]/g, "").trim();
    const chars = [...text].length, sentences = (text.match(/[.!?](?=\s|$)|[。！？]/g) || []).length;
    if (chars > CORE_MAX_CHARS[f]) errors.push(`${f}: a feature bullet runs ${chars} characters (max ${CORE_MAX_CHARS[f]}); cut it to the core: ${text.slice(0, 60)}…`);
    if (sentences > 2) errors.push(`${f}: a feature bullet has ${sentences} sentences (max 2): ${text.slice(0, 60)}…`);
  }
}
{
  const index = readFileSync("docs/index.md", "utf8").split("\n");
  const firstH2 = index.findIndex(l => l.startsWith("## "));
  checkCoreOnly("docs/index.md", index.slice(0, firstH2 < 0 ? index.length : firstH2).filter(l => l.startsWith("- ")).map(l => "- **" + l.slice(2)));
}

for (const f of READMES) {
  const text = readFileSync(f, "utf8");
  const lines = text.split("\n");
  const h2 = lines.reduce((a, l, i) => (l.startsWith("## ") && a.push(i), a), []);
  if (h2.length < 2) { errors.push(`${f}: fewer than two H2 sections`); continue; }
  const block = lines.slice(h2[0] + 1, h2[1]).join("\n");
  blocks[f] = {
    bullets: (block.match(/^- \*\*/gm) || []).length,
    subs: (block.match(/^### /gm) || []).length,
  };
  if (!block.includes("](https://obsidian.md)")) errors.push(`${f}: Obsidian link missing from features`);
  if (!block.includes("](https://web.archive.org)")) errors.push(`${f}: Wayback link missing from features`);
  for (const span of ["`.md`", "`.html`", "`.epub`"]) {
    if ((block.split(span).length - 1) !== 1) errors.push(`${f}: expected exactly one ${span} span`);
  }
  if ((block.split("**").length - 1) % 2 !== 0) errors.push(`${f}: unbalanced ** in features block`);
  checkCoreOnly(f, block.split("\n").filter(l => l.startsWith("- **")));
  if (!(lines[4] || "").includes("15")) errors.push(`${f}: tagline (line 5) lost the "15 themes" claim`);
  const dashDelims = (block.match(/\*\* [—–] /g) || []).length;
  if (DASH_DELIM_ALLOWED.has(f)) {
    if (dashDelims === 0) errors.push(`${f}: pl/ru keep the native spaced-dash delimiter; found none (policy drift?)`);
  } else if (dashDelims > 0) {
    errors.push(`${f}: ${dashDelims} "** — " / "** – " bullet delimiter(s); this locale uses the colon family`);
  }
}

const counts = Object.values(blocks);
if (counts.length === READMES.length) {
  const b0 = counts[0].bullets, s0 = counts[0].subs;
  if (b0 < 10) errors.push(`README.md: only ${b0} feature bullets (structure damaged?)`);
  for (const [f, c] of Object.entries(blocks)) {
    if (c.bullets !== b0) errors.push(`${f}: ${c.bullets} feature bullets vs ${b0} in README.md (x9 mirror broken)`);
    if (c.subs !== s0) errors.push(`${f}: ${c.subs} subsections vs ${s0} in README.md`);
  }
}

for (const f of EN_PROSE_DASH_BAN) {
  const text = readFileSync(f, "utf8");
  text.split("\n").forEach((l, i) => {
    if (l.includes(" — ") || l.includes(" – ")) errors.push(`${f}:${i + 1}: spaced dash in English prose: ${l.trim().slice(0, 60)}`);
  });
}

checkTempItems(errors, warnings);

if (warnings.length) {
  console.warn(`[docs-lint] WARN (${warnings.length}):`);
  for (const w of warnings) console.warn("  - " + w);
}

if (errors.length) {
  console.error(`[docs-lint] FAIL (${errors.length}):`);
  for (const e of errors) console.error("  - " + e);
  process.exitCode = 1;
  return;
}
console.log(`[docs-lint] PASS - ${READMES.length} READMEs mirrored (${counts[0].bullets} bullets, ${counts[0].subs} subsections), delimiter policy + EN prose dash ban hold, ${TEMP_FILE} 临时事项 到期日 all in the future`);
}

// True when this file is the entry point, also when it was started through a
// symlink (argv[1] is the link; import.meta.url is the resolved file).
function isMainModule() {
  try { return !!process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; }
}

if (isMainModule()) main();
