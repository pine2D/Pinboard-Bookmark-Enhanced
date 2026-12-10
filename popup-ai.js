// ============================================================
// Pinboard Bookmark Enhanced - AI Summary & Tags
// ============================================================

// K44 rollback switch. true = the paid LLM call runs in the service worker, so
// Chrome destroying this document (a click on the page, a tab switch, Esc) costs
// the render and not the answer — the worker parses it and files it in the
// shared IDB cache, and the next open is an instant hit. false = the pre-K44
// path, where every call ran here and died with the document. One line to flip
// for a patch build; the worker's PBP_AI_CALL branch is harmless with nobody
// sending to it.
const PBP_AI_VIA_SW = true;

// ===================== AI Progress Indicator (B3) =====================
const AI_STAGE_TIMERS = new Map();
const AI_STAGE_STARTED = new Map();
const AI_BUTTON_BASE_TEXT = new Map();

function pbpPopupAiAccount() {
  return pbpBookmarkConnection(settings).account;
}

// WONTFIX (audit L14, documented): this guard compares against the
// popup's in-memory settings snapshot, so an EXTERNAL credential change
// (sync from another device) while the popup is held open is not
// observed - stale ops can keep updating this popup's UI. Popup lifetimes
// are seconds; the save path re-reads credentials atomically
// (submitSaveIntent expectedAccount) and fails closed, so nothing crosses
// accounts at rest. Hardening this one guard would not even be
// self-consistent: existingBookmark, allUserTags and the form fields are
// exactly as stale after the same external change and none of them is
// re-read either. A storage listener that invalidates the session was
// judged over-engineering for that window.
function pbpPopupAiAccountIsCurrent(account) {
  return !!account && pbpPopupAiAccount() === account;
}

// `label` names the provider when the caller already resolved it (a custom
// entry's own name); otherwise the id's display name.
function setAiProgress(buttonId, { provider, stage, label }) {
  const btn = $id(buttonId);
  if (!btn) return;
  if (!AI_BUTTON_BASE_TEXT.has(buttonId)) {
    // Capture original button text before first stage runs
    let baseText = "";
    for (const node of btn.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) baseText += node.textContent;
    }
    AI_BUTTON_BASE_TEXT.set(buttonId, baseText.trim());
  }
  let labelEl = btn.querySelector(".ai-progress-label");
  if (!labelEl) {
    labelEl = document.createElement("span");
    labelEl.className = "ai-progress-label";
    btn.appendChild(labelEl);
  }
  btn.dataset.stage = stage;
  const tpl = t(`aiStage_${stage}`) || "";
  labelEl.textContent = " · " + tpl.replace("{provider}", label || (provider ? pbpAiProviderLabel(provider) : "AI"));
  labelEl.setAttribute("data-slow-hint", t("aiSlowHint") || "");

  const startedAt = AI_STAGE_STARTED.get(buttonId) || Date.now();
  AI_STAGE_STARTED.set(buttonId, startedAt);
  const prior = AI_STAGE_TIMERS.get(buttonId);
  if (prior) clearTimeout(prior);
  AI_STAGE_TIMERS.set(buttonId, setTimeout(() => {
    if (btn.classList.contains("loading")) btn.classList.add("slow");
  }, Math.max(0, 8000 - (Date.now() - startedAt))));
}

function clearAiProgress(buttonId) {
  const btn = $id(buttonId);
  if (!btn) return;
  btn.classList.remove("slow");
  delete btn.dataset.stage;
  btn.querySelector(".ai-progress-label")?.remove();
  const timer = AI_STAGE_TIMERS.get(buttonId);
  if (timer) { clearTimeout(timer); AI_STAGE_TIMERS.delete(buttonId); }
  AI_STAGE_STARTED.delete(buttonId);
  AI_BUTTON_BASE_TEXT.delete(buttonId);
}

// ---- Enrich page content via Jina Reader if configured ----
// Populate pageInfo.pageText on demand. Avoids Defuddle injection on popup boot — the
// content script for AI quality is only fetched when the user actually invokes AI.
// Returns the source the text ACTUALLY came from ("jina" | "local") -
// callers key the AI caches by it (Codex r2 M2): a Jina failure that
// fell back to local Defuddle must not persist local-content results
// into the jina namespace. Remembered on pageInfo for the session so a
// second op reuses the same answer.
function _pbpEffectiveSource(s) {
  return typeof pbpEffectiveExtractEngine === "function"
    ? pbpEffectiveExtractEngine(s)
    : pbpNormalizeExtractEngine(s && s.aiContentSource);
}

async function ensurePageText(s, buttonId) {
  s = s || settings;
  const effectiveEngine = _pbpEffectiveSource(s);
  if (pageInfo.pageText) {
    return pageInfo._pbpTextSource || effectiveEngine;
  }
  const ensureKey = `${pageInfo.url || ""}|${effectiveEngine}|${s.aiUseTranscript !== false ? 1 : 0}`;
  if (pageInfo._pbpEnsurePromise && pageInfo._pbpEnsureKey === ensureKey) {
    return pageInfo._pbpEnsurePromise;
  }
  const run = (async () => {
    // Video pages (T7.13): the subtitles ARE the content. Only where the
    // caption origin grant already stands (contains, never a prompt); any
    // miss falls through to the configured source untouched.
    if (s.aiUseTranscript !== false) {
      const tx = await pbpAiTranscriptText(s, buttonId);
      if (tx) { pageInfo.pageText = tx; pageInfo._pbpTextSource = "transcript"; return "transcript"; }
    }
    if (effectiveEngine === "jina") {
      // Throws only on host_permission (surface the grant flow); any other
      // failure leaves pageText empty and falls through to local Defuddle
      // below. The old code returned unconditionally here - its warn log
      // claimed "using local content" while nobody ever ran the local
      // extractor (audit A9).
      const jinaText = await enrichPageTextIfJina(s);
      if (jinaText) { pageInfo.pageText = jinaText; pageInfo._pbpTextSource = "jina"; return "jina"; }
    } else if (effectiveEngine === "deepseek") {
      const deepseekText = await enrichPageTextIfDeepseek(s);
      if (deepseekText) { pageInfo.pageText = deepseekText; pageInfo._pbpTextSource = "deepseek"; return "deepseek"; }
    }
    // Local source: lazy-inject Defuddle and pull full page text
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab) {
        const info = await getPageInfoFromTab(tab.id, { withDefuddle: true, expectedUrl: pageInfo.url });
        if (info?.pageText) { pageInfo.pageText = info.pageText; pageInfo._pbpTextSource = "local"; }
      }
    } catch (_) { /* swallow-ok: tab gone or script injection blocked; pageText stays empty and caller surfaces aiNoContent */ }
    return "local";
  })();
  pageInfo._pbpEnsurePromise = run;
  pageInfo._pbpEnsureKey = ensureKey;
  try {
    return await run;
  } finally {
    if (pageInfo._pbpEnsurePromise === run) {
      pageInfo._pbpEnsurePromise = null;
      pageInfo._pbpEnsureKey = "";
    }
  }
}

async function enrichPageTextIfJina(s) {
  s = s || settings;
  if (s.aiContentSource !== "jina") return "";
  if (!pageInfo?.url) return "";
  try {
    const jinaKey = s.jinaApiKey ? deobfuscateKey(s.jinaApiKey) : "";
    const result = await fetchJinaMarkdown(pageInfo.url, {
      apiKey: jinaKey,
      cacheDuration: s.aiCacheDuration,
      diagSurface: "popup"
    });
    if (result.code === "host_permission") {
      const origins = _aiRequiredOriginPatterns(s, [PBP_JINA_ORIGIN_PATTERN]);
      const hosts = origins
        .map(pattern => pattern.replace(/\/\*$/, "")).join(", ");
      const err = new Error(t("aiErrorHostPermission", hosts));
      err.code = "host_permission";
      err.permissionStage = "extracting";
      err.permissionOrigins = origins;
      throw err;
    }
    if (!result.error && result.markdown) {
      // markdownToPlainText lives in md-convert.js, which popup.html no longer
      // eager-loads — settle the lazy load before use (throws into the catch
      // below on load failure, which degrades to local content as before).
      await ensureMdConvert();
      const text = markdownToPlainText(result.markdown);
      if (text) {
        pageInfo.pageText = text;
        return text;
      }
    }
  } catch (e) {
    if (e?.code === "host_permission") throw e;
    console.warn("Jina content enrichment failed, using local content:", e.message);
  }
  return "";
}

async function enrichPageTextIfDeepseek(s) {
  s = s || settings;
  if (_pbpEffectiveSource(s) !== "deepseek") return "";
  if (!pageInfo?.url) return "";
  try {
    const deepseekKey = s.deepseekApiKey ? deobfuscateKey(s.deepseekApiKey) : "";
    const result = await fetchDeepseekMarkdown(pageInfo.url, {
      apiKey: deepseekKey,
      cacheDuration: s.aiCacheDuration,
      diagSurface: "popup"
    });
    if (result.code === "host_permission") {
      const origins = _aiRequiredOriginPatterns(s, [PBP_DEEPSEEK_FETCH_ORIGIN_PATTERN]);
      const hosts = origins
        .map(pattern => pattern.replace(/\/\*$/, "")).join(", ");
      const err = new Error(t("aiErrorHostPermission", hosts));
      err.code = "host_permission";
      err.permissionStage = "extracting";
      err.permissionOrigins = origins;
      throw err;
    }
    if (!result.error && result.markdown) {
      const text = pbpMarkdownToPlainText(result.markdown);
      if (text) {
        pageInfo.pageText = text;
        return text;
      }
    }
  } catch (e) {
    if (e?.code === "host_permission") throw e;
    console.warn("DeepSeek Fetch content enrichment failed, using local content:", e.message);
  }
  return "";
}

// The video page's caption grant, if it stands: the detected video, else
// null. contains() ONLY (never a prompt): the first grant belongs to the
// preview's own "Enable subtitles & load video" click, never to a popup AI
// action. Off video pages this touches no permission API at all.
async function pbpAiVideoGrant(s) {
  if (s.aiUseTranscript === false) return null;
  const det = (typeof pbpVideoDetect === "function" && pageInfo && pageInfo.url) ? pbpVideoDetect(pageInfo.url) : null;
  if (!det) return null;
  const originPat = det.provider === "bilibili" ? PBP_BILI_ORIGIN_PATTERN : PBP_YT_ORIGIN_PATTERN;
  try { return (await chrome.permissions.contains({ origins: [originPat] }) === true) ? det : null; } catch (e) { console.warn("[popup-ai] caption permission check failed:", e?.name); return null; }
}

// The ONE namespace a fast-path read may hit: the one ensurePageText would
// write to. With the caption grant standing that is "transcript" -- and
// only that: falling through to the configured source would serve a
// page-text result made before the grant and never try the captions
// (Codex r9 H2). A miss re-runs the capture (passive routes only, see
// pbpAiTranscriptText); a video without captions then finds its page-text
// result under the actual source inside fetchAIArtifacts.
async function pbpAiFastCached(kind, s, account) {
  const src = (await pbpAiVideoGrant(s))
    ? "transcript"
    : (typeof pbpEffectiveExtractEngine === "function" ? pbpEffectiveExtractEngine(s) : pbpNormalizeExtractEngine(s.aiContentSource));
  return getAICache(pageInfo.url, kind, s.aiCacheDuration, src, account, s);
}

// ---- Video transcript as AI content (T7.13) ----
// md-video.js is 300KB: loaded on demand, only on a video page and only
// once an AI action asks for content. Same runtime <script> shape as
// ensureTurndown (popup.js); same-origin packaged file, allowed by the
// extension CSP. Its load-time listeners all bail outside video-mode.
let _videoModulePromise = null;
function pbpEnsureVideoModule() {
  if (typeof window.pbpPrepareVideoSession === "function") return Promise.resolve();
  if (_videoModulePromise) return _videoModulePromise;
  _videoModulePromise = new Promise((resolve, reject) => {
    const el = document.createElement("script");
    el.src = "md-video.js";
    el.onload = () => resolve();
    el.onerror = () => { _videoModulePromise = null; reject(new Error("md-video.js failed to load")); };
    document.head.appendChild(el);
  });
  return _videoModulePromise;
}
// "" when this is not a video page, the caption origin is not granted
// (pbpAiVideoGrant), or no transcript came back -- the caller then uses the
// configured source.
async function pbpAiTranscriptText(s, buttonId) {
  if (!(await pbpAiVideoGrant(s))) return "";
  if (buttonId) setAiProgress(buttonId, { provider: s.aiProvider, stage: "transcript", label: _aiPopupProviderLabel(s, s.aiProvider) });
  try { await pbpEnsureVideoModule(); } catch (e) { console.warn("[pbp-video] popup transcript module:", e && e.message); return ""; }
  let sess = null;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    // passive: timedtext routes only -- the rescue tiers drive the reader's
    // own YouTube tab (caption track, transcript panel), which an AI action
    // in the popup must never do (review C8).
    sess = await window.pbpPrepareVideoSession({ pageUrl: pageInfo.url, tabId: tab ? tab.id : null, passive: true });
  } catch (e) {
    console.warn("[pbp-video] popup transcript:", e && e.name, e && e.message); // no page text, no token
    return "";
  }
  const segs = (sess && sess.segments) || [];
  if (!segs.length) return "";
  // Plain paragraphs, not the transcript markdown: no heading / source line
  // eating into the prompt's content window.
  return (typeof pbpVideoMergeParagraphs === "function") ? pbpVideoMergeParagraphs(segs).join("\n\n") : segs.map((x) => x.content).join(" ");
}

// ---- URL-edit guard (audit A1) ----
// The AI pipeline is anchored to pageInfo.url: extraction reads the tab
// that page is showing, the cache keys use it, and the save uses the
// edited url-input. Editing the URL to a NON-equivalent target used to
// produce a summary of page A cached under A but saved onto bookmark B.
// Equivalence deliberately ignores fragments and tracking params so the
// paste-clean flow (strip utm etc.) keeps AI enabled.
// The normalizer is ai-cache.js `pbpAiPageUrlNorm` (the third variant, shared
// with the summary_owner_ receipt keys; read its warning before reusing it).
function _aiUrlEquivalent(a, b) {
  return pbpAiPageUrlNorm(a) === pbpAiPageUrlNorm(b);
}

// Whether the form holds the page the popup was opened on (pageUrl, which is
// pageInfo.url unless a caller recorded it earlier). Same page = the
// equivalence above, so a fragment or a tracking parameter does not make
// another page. That check ignores only what the default cleaning removes,
// and the popup's own cleaning (aggressive mode, custom parameters) can take
// off more before it puts the page's address in the form: the address it
// cleans the page URL to is the same page too. This is the one same-page
// check of the popup: the AI guards below and the Description prefill
// (popup.js) ask it, so an address the popup cleaned itself is never mistaken
// for an edit to another page. The summary ownership snapshot asks something
// else -- whether the receipt it read is the one the save will write -- and
// compares receipt keys (_aiUrlEquivalent) instead.
// _loadUrlCleanSettings lives in popup.js; without it only the plain
// equivalence decides.
function pbpPopupFormHoldsOpenedPage(pageUrl = pageInfo.url) {
  const form = $id("url-input").value;
  if (_aiUrlEquivalent(form, pageUrl)) return true;
  if (typeof _loadUrlCleanSettings !== "function") return false;
  try { return _aiUrlEquivalent(form, stripTrackingParams(pageUrl, _loadUrlCleanSettings()).cleaned); }
  catch (e) {
    console.warn("page URL cleaning failed:", e && e.name, e && e.message);
    return false;
  }
}

// Called from the url-input "input" listener (popup.js): grey the AI
// entry points out while the URL differs from the opened page; editing
// back re-enables them. The in-op guards below stay authoritative
// (hotkey/retry paths bypass pointer-events).
function pbpAiSyncUrlEditState() {
  const edited = !pbpPopupFormHoldsOpenedPage();
  $id("ai-summary-btn")?.classList.toggle("disabled-link", edited);
  $id("ai-tags-btn")?.classList.toggle("disabled-link", edited);
  // The refusal card describes this very condition; restoring the address ends it.
  if (!edited && typeof pbpDismissRemedyStatus === "function") pbpDismissRemedyStatus("aiUrlEdited");
}

// Settle any in-flight same-URL bookmark lookup before touching the
// description (audit A2). checkExistingBookmark nulls .promise once it
// lands, so this is a no-op when the lookup already settled; the promise
// resolves status objects and never rejects, catch is belt-and-braces.
// Bounded re-await (Codex round 2, H1): a forceFresh lookup can REPLACE
// the promise while we wait - keep settling the current one instead of
// proceeding on a stale completion.
async function _aiAwaitBookmarkLookup() {
  try {
    for (let i = 0; i < 5; i++) {
      const p = (typeof bookmarkLookup !== "undefined") ? bookmarkLookup?.promise : null;
      if (!p) return;
      await p;
      const cur = (typeof bookmarkLookup !== "undefined") ? bookmarkLookup?.promise : null;
      if (cur === p || !cur) return;
    }
  } catch (_) { /* swallow-ok: bookmark lookup rejection already handled on lookup state */ }
}

// Op-liveness guard for every post-await UI/cache commit (Codex round 2,
// H1): the account can drift AND the URL field can be edited away from
// the opened page while an op is mid-flight - either way the op's result
// no longer belongs to what the form will save. Cache writes keyed by
// pageInfo.url stay legitimate either way; only the FORM commits gate.
function _aiOpStillCurrent(account) {
  return pbpPopupAiAccountIsCurrent(account)
    && pbpPopupFormHoldsOpenedPage();
}

function pbpAiWrapSummary(summary, service = "pinboard") {
  return pbpFormatSummaryBlock(summary, service);
}

function pbpAiFindLastExactSummaryRange(value, summary, service = "pinboard") {
  const wrapped = pbpAiWrapSummary(summary, service);
  if (!wrapped) return null;
  const text = String(value);
  if (service === "karakeep") {
    // Raw cached text carries no receipt. Only a unique whole paragraph can
    // restore ownership; a substring or repeated paragraph is ambiguous.
    const matches = [];
    for (let start = text.indexOf(wrapped); start >= 0; start = text.indexOf(wrapped, start + 1)) {
      const end = start + wrapped.length;
      if ((start === 0 || text.slice(0, start).endsWith("\n\n")) &&
          (end === text.length || text.slice(end).startsWith("\n\n"))) matches.push({ start, end });
    }
    return matches.length === 1 ? matches[0] : null;
  }
  const start = text.lastIndexOf(wrapped);
  return start < 0 ? null : { start, end: start + wrapped.length };
}

// Locate one continuous textarea edit through its longest common prefix/suffix.
// Ownership fails closed when that edit crosses a summary/note boundary.
function pbpAiTrackSummaryRange(range, oldValue, newValue) {
  const oldText = String(oldValue || "");
  const newText = String(newValue || "");
  if (!pbpAiSummaryRangeValid(oldText, range)) return { kind: "merged" };

  let oldStart = 0;
  while (oldStart < oldText.length &&
         oldStart < newText.length &&
         oldText[oldStart] === newText[oldStart]) oldStart++;

  let oldEnd = oldText.length;
  let newEnd = newText.length;
  while (oldEnd > oldStart &&
         newEnd > oldStart &&
         oldText[oldEnd - 1] === newText[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }

  const delta = newEnd - oldEnd;
  if (oldEnd <= range.start) {
    return { kind: "owned", start: range.start + delta, end: range.end + delta };
  }
  if (oldStart >= range.end) {
    return { kind: "owned", start: range.start, end: range.end };
  }
  if (oldStart >= range.start && oldEnd <= range.end) {
    const end = range.end + delta;
    return end <= range.start
      ? { kind: "deleted" }
      : { kind: "owned", start: range.start, end };
  }
  return { kind: "merged" };
}

function pbpAiRemoveSummaryRange(value, range) {
  const text = String(value || "");
  if (!pbpAiSummaryRangeValid(text, range)) return { value: text, removed: false };
  let before = text.slice(0, range.start);
  let after = text.slice(range.end);
  if (before.endsWith("\n\n") && after.startsWith("\n\n")) {
    after = after.slice(2);
  } else if (before.endsWith("\n\n")) {
    before = before.slice(0, -2);
  } else if (after.startsWith("\n\n")) {
    after = after.slice(2);
  }
  return { value: before + after, removed: true };
}

// Legacy recognition only: new summaries no longer write [AI Summary].
// The regex literal lives in shared.js so old-block migration/removal cannot drift.
const AI_BQ_REGEX = _AI_BQ_REGEX_SHARED;
// pbpShouldRestoreCachedSummary is defined in shared.js (pure helper, B4).
let _aiSummaryRange = null;
let _aiSummaryValue = "";
// The bookmark (the existingBookmark object it read, null for a new page) and
// page _aiRestoreSummaryOwnership last completed its check for. Until then the
// popup cannot say whether the notes hold a block of its own: the AI summary
// UI may be off, or the check may still be waiting on the bookmark lookup or
// the receipt read.
let _aiSummaryOwnershipChecked = null;

// Where this popup's AI summary block sits in `description`: the range it owns,
// null once its ownership check completed for the bookmark and page on screen
// and it owns none, undefined when it cannot tell -- the worker then leaves the
// page's receipt alone instead of retiring one this popup never looked at.
function pbpAiSummaryOwnershipSnapshot(description) {
  // linkding's summary lives in the Description; the session range below
  // tracks that box, never the Notes this snapshot describes.
  if (pbpBookmarkServiceId(settings) === "linkding") return undefined;
  if (_aiSummaryValue === description && pbpAiSummaryRangeValid(description, _aiSummaryRange)) {
    return { start: _aiSummaryRange.start, end: _aiSummaryRange.end };
  }
  const checked = _aiSummaryOwnershipChecked;
  if (!checked) return undefined;
  const bookmark = typeof existingBookmark === "undefined" ? null : existingBookmark;
  // The worker writes (or retires) the receipt under the form's address, so
  // "none" holds only when the check read that same key; a form the popup
  // cleaned to another key is still the opened page, but its receipt was
  // never read.
  return checked.bookmark === bookmark && _aiUrlEquivalent($id("url-input").value, checked.url)
    ? null : undefined;
}

// ---- Setup AI feature listeners ----
// ---- AI Error Card ----
let _aiErrorLastOp = null; // "summary" | "tags"
let _aiErrorLastCode = "";
let _aiErrorLastPermission = null;
// Every provider one operation chain already tried, per op: Try-with never
// offers one twice, and hides once nothing is left. A fresh user-started
// operation (doAI* without a snapshot) clears its own op's chain.
const _aiFallbackTried = { tags: new Set(), summary: new Set() };
// The settings snapshot the failed op ran with: Retry reruns exactly it and
// Try-with overlays only the provider on it, never the global settings.
let _aiErrorLastSettings = null;

// Fallback provider order: stable list, current provider gets skipped.
// @generated:ai-providers start (popup-order)
const AI_PROVIDER_ORDER = ["gemini","openai","claude","deepseek","qwen","openrouter","groq","mistral","cohere","siliconflow","zhipu","kimi","minimax","ark","opencode","commandcode","ollamacloud","ollama","custom"];
const AI_PROVIDER_LABEL = {
  gemini: "Gemini", openai: "OpenAI", claude: "Claude", deepseek: "DeepSeek", qwen: "Model Studio", minimax: "MiniMax", openrouter: "OpenRouter", groq: "Groq", mistral: "Mistral", cohere: "Cohere", siliconflow: "SiliconFlow", zhipu: "Zhipu", kimi: "Kimi", ark: "Volcengine Ark", opencode: "OpenCode Zen", commandcode: "Command Code", ollamacloud: "Ollama Cloud", ollama: "Ollama", custom: "Custom",
};
// @generated:ai-providers end (popup-order)
// Display name for status/error text: brand names stay literal; the custom
// endpoint, Alibaba Cloud Model Studio (written 百炼 in Chinese) and
// Volcengine Ark (火山方舟) translate.
function pbpAiProviderLabel(key) {
  if (key === "custom") return t("provCustomShort");
  if (key === "qwen") return t("provQwenShort");
  if (key === "ark") return t("provArk");
  return AI_PROVIDER_LABEL[key] || key;
}

// Ollama needs no key, so hasAIKey() is always true for it and every
// single-provider user used to be offered "Try with Ollama" on failure.
// It only counts as set up once its origin is granted (the options Test
// button asks for it) or the user changed its URL/model from the defaults
// (ai.js's pbpAiFirstConfiguredProvider judges both; the grant is probed
// here). Probed once at setup, read-only; the card renders synchronously.
let _aiOllamaGranted = false;
async function _aiProbeOllamaGrant(s) {
  try {
    const pattern = _aiTargetOriginPattern({ ...s, aiProvider: "ollama" });
    _aiOllamaGranted = !!pattern
      && (await chrome.permissions.contains({ origins: [pattern] })) === true;
  } catch (e) { console.warn("[popup-ai] Ollama permission check failed:", e?.name); _aiOllamaGranted = false; }
}

// Find first provider OTHER than `current` that the user actually set up, by
// iterating AI_PROVIDER_ORDER with "custom" expanded in place into every
// configured entry (ai.js owns both steps; these are thin wrappers). Neither
// the provider that just failed nor any in `tried` is offered. Returns null
// if no fallback is available.
function pbpAiFallbackCandidates(s) {
  return pbpAiExpandProviderOrder(s, AI_PROVIDER_ORDER);
}
function pickFallbackProvider(s, tried = new Set()) {
  return pbpAiFirstConfiguredProvider(s, new Set([...tried, s.aiProvider || "gemini"]),
    { ollamaGranted: _aiOllamaGranted, order: AI_PROVIDER_ORDER });
}

// Status/error name for a provider: a custom entry (or a dangling entry id)
// by the resolver's name, a built-in by the popup's short brand name above.
function _aiPopupProviderLabel(s, id) {
  const target = pbpAiResolveTarget(s, id);
  return target.kind === "custom" ? target.label : pbpAiProviderLabel(id);
}

function showAIError(op, err, opSettings) {
  // opSettings = the immutable snapshot the failed op actually ran with
  // (audit A4): the error card must describe the provider that failed,
  // not whatever the global settings hold by the time it renders.
  const s = opSettings || settings;
  _aiErrorLastOp = op;
  _aiErrorLastCode = err?.code || "";
  _aiErrorLastSettings = { ...s };
  _aiErrorLastPermission = err?.code === "host_permission" ? {
    settings: { ...s },
    stage: err.permissionStage,
    origins: [...(err.permissionOrigins || _aiRequiredOriginPatterns(s))],
  } : null;
  const card = $id("ai-error-card");
  if (!card) return;
  const providerKey = (s.aiProvider || "gemini");
  const provLabel = _aiPopupProviderLabel(s, providerKey);
  $id("ai-error-title").textContent = t("aiErrorTitle", op === "tags" ? t("aiErrorOpTags") : t("aiErrorOpSummary"));
  const msgEl = $id("ai-error-message");

  const short = (err && err.message) ? err.message : String(err || t("aiUnknownError"));

  // Remove any previously inserted model-not-found hint element
  msgEl.parentElement.querySelector(".model-not-found-hint")?.remove();

  const modelListUrl = typeof pbpAiModelNotFoundUrl === "function" ? pbpAiModelNotFoundUrl(s, err) : "";
  const resolvedTarget = typeof pbpAiResolveTarget === "function" ? pbpAiResolveTarget(s) : null;
  const isOfficialModelErr = err?.code === "model_not_found" && (Boolean(modelListUrl) || !resolvedTarget);

  if (isOfficialModelErr) {
    const mnf = pbpAiModelNotFoundText(provLabel);
    msgEl.textContent = mnf.msg;
    const hintEl = document.createElement("div");
    hintEl.className = "model-not-found-hint";
    hintEl.textContent = mnf.hint;
    if (modelListUrl) {
      const link = document.createElement("a");
      link.href = modelListUrl;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = t("modelList");
      hintEl.append(" ", link);
    }
    msgEl.parentElement.insertBefore(hintEl, msgEl.nextSibling);
  } else if (_aiIsUnreachableError(err, short)) {
    // fetch()'s bare TypeError ("Failed to fetch") names neither the cause
    // nor the fix. Say which endpoint could not be reached and what to check;
    // the raw text stays under Details (critique 2026-10-21).
    msgEl.textContent = t("aiErrorUnreachable", provLabel, _aiEndpointHost(s) || provLabel);
  } else {
    // Chromium's "signal timed out" and ai.js's completion contract strings are
    // English in every UI language.
    const displayMsg = err?.name === "TimeoutError"
      ? t("trErrTimeout")
      : err?.code === "output_truncated" ? t("aiErrorOutputTruncated")
      : err?.code === "output_refused" ? t("aiErrorOutputRefused")
      : err?.code === "stream_error" ? t("aiErrorStreamFailed")
      : err?.code === "invalid_response" ? t("aiErrRequestFailed")
      : short;
    msgEl.textContent = `[${provLabel}] ${displayMsg}`;
    // The service itself may be down: point at its status page, inline after
    // the reason (a fourth button would wrap the action row at popup width).
    const statusUrl = pbpAiStatusPageUrl(s, err);
    if (statusUrl) {
      const link = document.createElement("a");
      link.href = statusUrl;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = t("aiStatusPage", provLabel);
      msgEl.append(" ", link);
    }
  }

  const detailsEl = $id("ai-error-details");
  detailsEl.textContent = (err && err.stack) ? err.stack : short;
  detailsEl.classList.add("hidden");
  $id("ai-error-details-toggle").textContent = t("aiErrorDetails");

  // Fallback button: show when another provider has a valid key
  const fallbackBtn = $id("ai-error-fallback");
  if (fallbackBtn) {
    // Pick relative to the provider that actually FAILED (Codex r2 L5),
    // skipping every one this operation chain already tried: after a
    // fallback-provider failure, choosing from the global default could
    // re-offer the provider that just failed.
    const tried = _aiFallbackTried[op];
    if (tried) tried.add(s.aiProvider || "gemini");
    const next = pickFallbackProvider(s, tried || new Set());
    if (next) {
      const nextLabel = _aiPopupProviderLabel(s, next);
      fallbackBtn.textContent = t("aiErrorTryWith", nextLabel) || `Try with ${nextLabel}`;
      // A long entry name is ellipsized on the card; the tooltip keeps it whole.
      fallbackBtn.title = fallbackBtn.textContent;
      fallbackBtn.dataset.provider = next;
      fallbackBtn.classList.remove("hidden");
    } else {
      fallbackBtn.classList.add("hidden");
      delete fallbackBtn.dataset.provider;
      fallbackBtn.removeAttribute("title");
    }
  }

  const retryBtn = $id("ai-error-retry");
  if (retryBtn) retryBtn.textContent = t(err?.code === "host_permission" ? "aiGrantRetry" : "aiErrorRetry");

  clearTimeout(_aiErrorHideTimer);
  card.classList.remove("dismissing");
  card.classList.remove("hidden");
}

// A transport failure, not a provider reply: no HTTP status, and the message
// is the browser's own wording for a connection that never opened.
function _aiIsUnreachableError(err, message) {
  if (err?.code || err?.status) return false;
  return /failed to fetch|networkerror when attempting|load failed|err_connection|err_name_not_resolved/i.test(message || "");
}

function _aiEndpointHost(s) {
  try {
    const pattern = _aiTargetOriginPattern(s);
    return pattern ? new URL(pattern.replace(/\/\*$/, "")).host : "";
  } catch (_) { /* swallow-ok: malformed endpoint pattern omits host label */ return ""; }
}

let _aiErrorHideTimer = null;
function hideAIError({ animate = false } = {}) {
  const card = $id("ai-error-card");
  if (card) {
    clearTimeout(_aiErrorHideTimer);
    if (animate && !card.classList.contains("hidden")
        && document.documentElement.classList.contains("motion-ready")) {
      // Dismiss button only, and only once motion-ready (same gate as the
      // shared confirm popover -- keeps the harness pages, which never mark
      // motion-ready, on synchronous .hidden semantics). The programmatic
      // call sites clear the card right before starting a fresh AI op; a
      // 120ms deferred .hidden there would swallow the next card.
      card.classList.add("dismissing");
      _aiErrorHideTimer = setTimeout(() => {
        card.classList.remove("dismissing");
        card.classList.add("hidden");
      }, 120);
    } else {
      card.classList.remove("dismissing");
      card.classList.add("hidden");
    }
  }
  const retryBtn = $id("ai-error-retry");
  if (retryBtn) retryBtn.textContent = t("aiErrorRetry");
  _aiErrorLastOp = null;
  _aiErrorLastCode = "";
  _aiErrorLastPermission = null;
  _aiErrorLastSettings = null;
}

async function _aiReloadLiveSettings() {
  if (typeof pbpReadSettingsWithSecrets !== "function") return null;
  try {
    const fresh = deobfuscateSettings(await pbpReadSettingsWithSecrets(SETTINGS_DEFAULTS));
    if (typeof settings === "object" && settings) Object.assign(settings, fresh);
    return fresh;
  } catch (e) {
    console.warn("[popup-ai] reload live settings failed:", e?.name, e?.message);
    return null;
  }
}

function setupAIFeatures() {
  _aiProbeOllamaGrant(settings);
  // Wire error card controls once
  $id("ai-error-dismiss")?.addEventListener("click", (e) => { e.preventDefault(); hideAIError({ animate: true }); });
  $id("ai-error-retry")?.addEventListener("click", async (event) => {
    const retryBtn = event.currentTarget;
    if (retryBtn.disabled) return;
    retryBtn.disabled = true;
    try {
      const op = _aiErrorLastOp;
      const failedCode = _aiErrorLastCode;
      const recovery = _aiErrorLastPermission;
      const failed = _aiErrorLastSettings;
      if (!op || !failed) return;
      if (recovery) {
        const providerOrigin = _aiTargetOriginPattern(recovery.settings);
        const extraOrigins = recovery.origins.filter(origin => origin !== providerOrigin);
        const granted = await requestAIHostPermissions(recovery.settings, extraOrigins);
        if (!granted) return;
      }
      hideAIError();
      // Immutable per-op snapshot (audit A4): the old code mutated the
      // GLOBAL settings.aiProvider for the await's duration, so a
      // concurrent tags/summary op could read the wrong provider
      // mid-flight and the interleaved finally could restore a stale one.
      // Retry reruns the snapshot that failed (a Try-with provider, its
      // model and the rest), except when the worker rejected a drifted
      // endpoint/protocol or removed custom entry — refresh live settings so
      // Retry picks up the updated target instead of looping on the stale one.
      let opSettings = { ...failed };
      if (failedCode === "target_changed" || failedCode === "provider_missing") {
        const fresh = await _aiReloadLiveSettings();
        if (fresh) {
          const failedTarget = failed.aiProvider ? pbpAiResolveTarget(fresh, failed.aiProvider) : null;
          const keepProvider = Boolean(
            failed.aiProvider
            && failed.aiProvider !== fresh.aiProvider
            && failedTarget && !failedTarget.error
            && (typeof hasAIKey !== "function" || hasAIKey({ ...fresh, aiProvider: failed.aiProvider }))
          );
          opSettings = keepProvider ? { ...fresh, aiProvider: failed.aiProvider } : { ...fresh };
        }
      }
      if (op === "tags") await doAITags(true, opSettings);
      else if (op === "summary") await doAISummary(true, opSettings);
    } finally {
      retryBtn.disabled = false;
    }
  });
  $id("ai-error-fallback")?.addEventListener("click", async (e) => {
    const next = e.currentTarget.dataset.provider;
    const op = _aiErrorLastOp;
    const failedCode = _aiErrorLastCode;
    const failed = _aiErrorLastSettings;
    if (!next || !op || !failed) return;
    // One-shot override via an immutable snapshot (audit A4) — never by
    // mutating the global settings: a concurrent op would read the swapped
    // provider mid-flight. Nothing to restore; the global stays untouched.
    // Only the provider changes on the snapshot that failed.
    hideAIError();
    const base = (failedCode === "target_changed" || failedCode === "provider_missing")
      ? ((await _aiReloadLiveSettings()) || failed)
      : failed;
    const opSettings = { ...base, aiProvider: next };
    if (op === "tags") await doAITags(true, opSettings);
    else if (op === "summary") await doAISummary(true, opSettings);
  });
  $id("ai-error-details-toggle")?.addEventListener("click", (e) => {
    e.preventDefault();
    const d = $id("ai-error-details");
    d.classList.toggle("hidden");
    e.target.textContent = d.classList.contains("hidden") ? t("aiErrorDetails") : t("aiErrorHideDetails");
  });

  $id("ai-summary-btn").addEventListener("click", async (e) => {
    e.preventDefault();
    await doAISummary(false);
  });

  const descriptionInput = $id(pbpBookmarkServiceId(settings) === "linkding" ? "linkding-description-input" : "description-input");
  _aiSummaryValue = descriptionInput.value;
  descriptionInput.addEventListener("input", () => _aiTrackSummaryEdit(descriptionInput.value));

  // Auto-restore cached summary only for fresh (non-bookmarked) pages whose
  // description doesn't already contain a summary. For existing bookmarks,
  // checkExistingBookmark (popup.js) restores the user's saved `extended` — we
  // must not race it (lost summary) or append on top (duplicate summary).
  const restoreAccount = pbpPopupAiAccount();
  // Same namespace rule as a click (review C9): a video summary made from
  // the captions lives under "transcript", not the configured source.
  // The user switched the AI summary UI off: do not push cached summary text
  // into the notes (and resurrect the regenerate/remove links) behind their back.
  if (settings.optShowAiSummary !== false) {
    pbpAiFastCached("summary", settings, restoreAccount).then(async (cached) => {
      await _aiAwaitBookmarkLookup();
      if (!_aiOpStillCurrent(restoreAccount)) return;
      if (existingBookmark) {
        await _aiRestoreSummaryOwnership(restoreAccount, $id("url-input").value, cached);
        return;
      }
      // The notes may already hold this summary: a restored draft carries the
      // copy inserted on the last open. Adopt it (regenerate / remove links)
      // instead of appending another -- with or without a cache entry, since
      // a legacy block is adoptable on its own. pbpShouldRestoreCachedSummary
      // only knows the legacy "[AI Summary]" block, so on its own it let every
      // reopen stack one more copy (2026-10-19 report).
      const adopted = await _aiRestoreSummaryOwnership(restoreAccount, $id("url-input").value, cached);
      if (!_aiOpStillCurrent(restoreAccount) || adopted || !cached) return;
      // A restored draft is the user's last state of the field it changed: a
      // summary missing from it was removed or rewritten on purpose -- never
      // put back. A draft that left that field alone does not speak for it.
      if (typeof pbpPopupDraftRestoredField === "function"
          && pbpPopupDraftRestoredField(pbpBookmarkServiceId(settings) === "linkding" ? "summary" : "notes")) return;
      if (pbpBookmarkServiceId(settings) === "linkding" || pbpShouldRestoreCachedSummary(existingBookmark, $id("description-input").value)) {
        if (upsertSummary(cached, { userEdit: false }) !== false) showSummaryActions(true);
      }
    });
  }

  $id("ai-tags-btn").addEventListener("click", async (e) => {
    e.preventDefault();
    await doAITags(false);
  });
}

// All complete [AI Summary] blocks in a description, in order. Callers
// operate on the LAST one (the block this popup manages); earlier ones
// are legacy duplicates the user can clean up block-by-block.
function _aiSummaryBlockMatches(text) {
  return [...String(text || "").matchAll(new RegExp(AI_BQ_REGEX.source, "g"))];
}

function _aiLastLegacySummaryRange(value) {
  const matches = _aiSummaryBlockMatches(value);
  if (!matches.length) return null;
  const last = matches[matches.length - 1];
  const lead = last[1] || "";
  return {
    start: last.index + lead.length,
    end: last.index + last[0].length
  };
}

function _aiAdoptSummaryRange(value, range, fromCache) {
  const input = $id("description-input");
  if (input.value !== value || !pbpAiSummaryRangeValid(value, range)) return false;
  _aiSummaryRange = { start: range.start, end: range.end };
  _aiSummaryValue = value;
  showSummaryActions(fromCache);
  return true;
}

// `url` is the form's address, which callers pass only while it holds the
// opened page: the worker records the receipt under the address it saves
// (intent.url), and the popup's own cleaning can make that a different
// receipt key than pageInfo.url. The AI cache stays keyed by pageInfo.url.
async function _aiRestoreSummaryOwnership(account, url, cachedSummary) {
  // linkding Description is plain text, separate from legacy Notes ownership.
  if (pbpBookmarkServiceId(settings) === "linkding") return _aiRestoreLinkdingSummary(cachedSummary);
  const input = $id("description-input");
  const value = input.value;
  const bookmark = existingBookmark;
  // From here on this popup knows which block it owns in these notes, and
  // tracks it through edits (see pbpAiSummaryOwnershipSnapshot).
  const checked = () => { _aiSummaryOwnershipChecked = { bookmark, url }; };
  if (_aiSummaryValue === value &&
      pbpAiSummaryRangeValid(value, _aiSummaryRange)) {
    showSummaryActions(false);
    checked();
    return "session";
  }

  const receiptRange = bookmark && value === bookmark.extended
    ? await pbpAiLoadSummaryOwnership(account, url, value)
    : null;
  if (!_aiOpStillCurrent(account) || input.value !== value) return null;
  checked();
  if (receiptRange && _aiAdoptSummaryRange(value, receiptRange, false)) return "receipt";

  const legacyRange = _aiLastLegacySummaryRange(value);
  if (legacyRange && _aiAdoptSummaryRange(value, legacyRange, false)) return "legacy";

  const cachedRange = cachedSummary
    ? pbpAiFindLastExactSummaryRange(value, cachedSummary, pbpBookmarkServiceId(settings))
    : null;
  if (cachedRange && _aiAdoptSummaryRange(value, cachedRange, true)) return "cache";
  return null;
}

// ---- Insert or replace AI summary in description ----
// Replace the session-owned range, migrate the last legacy block in place,
// or append a new block without rewriting surrounding notes.
function upsertSummary(summary, { userEdit = true } = {}) {
  if (pbpBookmarkServiceId(settings) === "linkding") return _aiUpsertLinkdingSummary(summary, userEdit);
  const di = $id("description-input");
  const cur = di.value;
  const wrapped = pbpAiWrapSummary(summary, pbpBookmarkServiceId(settings));
  let next;
  let start;
  if (_aiSummaryValue === cur && pbpAiSummaryRangeValid(cur, _aiSummaryRange)) {
    start = _aiSummaryRange.start;
    next = cur.slice(0, start) + wrapped + cur.slice(_aiSummaryRange.end);
  } else {
    _aiSummaryRange = null;
    const legacyRange = _aiLastLegacySummaryRange(cur);
    if (legacyRange) {
      start = legacyRange.start;
      next = cur.slice(0, legacyRange.start) + wrapped + cur.slice(legacyRange.end);
    } else {
      const separator = !cur || cur.endsWith("\n\n") ? "" : (cur.endsWith("\n") ? "\n" : "\n\n");
      start = cur.length + separator.length;
      next = cur + separator + wrapped;
    }
  }
  di.value = next;
  _aiSummaryRange = { start, end: start + wrapped.length };
  _aiSummaryValue = next;
  if (userEdit && next !== cur && typeof pbpPopupDraftFieldEdited === "function") pbpPopupDraftFieldEdited("description-input");
  updateCharCount();
  autoResizeTextarea(di);
  return true;
}

// linkding's Description is plain text (user decision 2026-11-02 #4). An
// empty box, or one holding only the page's own meta description, takes the
// summary in its place; anything else is the user's words (typed here or
// stored on the server), which the summary follows as its own paragraph after
// one blank line. The session range tracks that paragraph through edits; it
// also remembers what the box held before the first summary (before) and
// the value the popup last wrote (written), so Remove can put the box back
// exactly while nothing was edited since. Nothing of this is persisted.
function _aiLinkdingSummaryRange(value) {
  return _aiSummaryValue === value && pbpAiSummaryRangeValid(value, _aiSummaryRange) ? _aiSummaryRange : null;
}

function _aiUpsertLinkdingSummary(summary, userEdit) {
  const input = $id("linkding-description-input");
  const cur = input.value;
  const line = pbpBookmarkDescriptionLine(summary);
  if (!line) return false;
  // A restored draft's AI paragraph counts as this popup's even before the
  // restore offered Regenerate (the two finish in either order).
  const claimed = _aiLinkdingSummaryRange(cur) ? null : _aiLinkdingClaimedRange(cur, null);
  const owned = _aiLinkdingSummaryRange(cur) || (claimed && { ...claimed, written: undefined, before: undefined });
  let next, start, before;
  if (owned) {
    // Regenerate: only the summary paragraph changes. The box before the
    // first summary is kept only while the box is still what the popup
    // wrote; after an edit Remove takes out the summary paragraph alone.
    next = cur.slice(0, owned.start) + line + cur.slice(owned.end);
    start = owned.start;
    before = cur === owned.written ? owned.before : undefined;
  } else {
    const own = pbpBookmarkDescriptionLine(cur);
    const meta = pbpBookmarkDescriptionLine(typeof pageInfo === "undefined" ? "" : pageInfo?.metaDescription);
    if (!own || own === meta) {
      next = line;
      start = 0;
    } else {
      const head = cur.replace(/\s+$/, "");
      next = head + "\n\n" + line;
      start = head.length + 2;
    }
    before = { value: cur, pending: _linkdingDescriptionPending, known: _linkdingDescriptionKnown,
      dirty: typeof fieldDirtyFlags === "object" ? fieldDirtyFlags["linkding-description-input"] === true : undefined };
  }
  const changed = next !== cur;
  input.value = next;
  // An AI summary is a Description to save, also one restored from the cache.
  _linkdingDescriptionPending = true;
  _linkdingDescriptionKnown = true;
  _aiSummaryRange = { start, end: start + line.length, written: next, before };
  _aiSummaryValue = next;
  if (userEdit && changed && typeof pbpPopupDraftFieldEdited === "function") pbpPopupDraftFieldEdited("linkding-description-input");
  updateCharCount();
  return true;
}

function _aiRemoveLinkdingSummary() {
  const input = $id("linkding-description-input");
  const cur = input.value;
  const owned = _aiLinkdingSummaryRange(cur);
  // A box the popup cannot account for (the summary merged into the user's
  // edit, or rewritten by something else) is left alone.
  if (!owned) return false;
  const before = cur === owned.written ? owned.before : undefined;
  const next = before ? before.value : pbpAiRemoveSummaryRange(cur, owned).value;
  input.value = next;
  _aiSummaryRange = null;
  _aiSummaryValue = next;
  if (before && before.pending === false) {
    // Back to the box as it was before the first summary: a page or stored
    // Description is again not the user's to draft.
    _linkdingDescriptionPending = false;
    _linkdingDescriptionKnown = before.known;
    if (typeof fieldDirtyFlags === "object" && typeof before.dirty === "boolean") fieldDirtyFlags["linkding-description-input"] = before.dirty;
    if (typeof pbpPopupRenderDescriptionHint === "function") pbpPopupRenderDescriptionHint();
    if (typeof pbpRememberPopupDraft === "function") pbpRememberPopupDraft();
  } else if (typeof pbpPopupDraftFieldEdited === "function") {
    pbpPopupDraftFieldEdited("linkding-description-input");
  }
  updateCharCount();
  return true;
}

// The AI paragraph of the box as this popup tracks it, for the draft ("" when
// none): a restored draft claims it back by its text (_aiLinkdingClaimedRange).
function pbpAiLinkdingSummaryText() {
  const value = $id("linkding-description-input")?.value ?? "";
  const owned = _aiLinkdingSummaryRange(value);
  return owned ? value.slice(owned.start, owned.end) : "";
}

// A Description that still ends with a known AI paragraph -- the one a
// restored draft recorded (_popupDraftSummaryAi), or the cached summary -- as
// its own paragraph owns that paragraph again. The draft's record does not
// expire with the AI cache, so a restored summary is replaced rather than
// followed by a second copy. Returns the range and where it came from.
function _aiLinkdingClaimedRange(value, cachedSummary) {
  const drafted = typeof _popupDraftSummaryAi === "string" ? _popupDraftSummaryAi : "";
  for (const [text, from] of [[drafted, "draft"], [cachedSummary, "cache"]]) {
    const line = text ? pbpBookmarkDescriptionLine(text) : "";
    if (!line) continue;
    const start = value === line ? 0 : value.endsWith("\n\n" + line) ? value.length - line.length : -1;
    if (start >= 0) return { start, end: value.length, from };
  }
  return null;
}

// A restored draft or a stored bookmark whose Description ends with a known
// AI paragraph gets Regenerate and Remove back, so a click neither stacks a
// second copy nor loses Remove. What the box held before it is not known
// here: Remove takes out the paragraph alone.
function _aiRestoreLinkdingSummary(cachedSummary) {
  const input = $id("linkding-description-input");
  const value = input.value;
  if (_aiLinkdingSummaryRange(value)) {
    showSummaryActions(false);
    return "session";
  }
  const claimed = _aiLinkdingClaimedRange(value, cachedSummary);
  if (!claimed) return null;
  _aiSummaryRange = { start: claimed.start, end: claimed.end, written: value, before: undefined };
  _aiSummaryValue = value;
  showSummaryActions(claimed.from === "cache");
  return claimed.from;
}

// The note for a summary that can no longer be told apart from the user's
// words names the box it lives in: linkding's Description sits beside a
// Notes box the summary never touched.
function _aiSummaryMergedKey() {
  return pbpBookmarkServiceId(settings) === "linkding" ? "aiSummaryMergedDescription" : "aiSummaryMerged";
}

// The user edited the box the summary lives in (Notes, or linkding's
// Description): follow the summary range through the edit, or let it go.
function _aiTrackSummaryEdit(nextValue) {
  if (!_aiSummaryRange) {
    _aiSummaryValue = nextValue;
    if (pbpBookmarkServiceId(settings) === "linkding") _aiResetSummaryActions();
    return;
  }
  const tracked = pbpAiTrackSummaryRange(_aiSummaryRange, _aiSummaryValue, nextValue);
  _aiSummaryValue = nextValue;
  if (tracked.kind === "owned") {
    // A linkding range also carries the box before the first summary
    // (before) and the value the popup wrote (written); see upsertSummary.
    _aiSummaryRange = { ..._aiSummaryRange, start: tracked.start, end: tracked.end };
    return;
  }
  _aiSummaryRange = null;
  _aiResetSummaryActions();
  if (tracked.kind === "merged") {
    // Information, not failure: the user's own edit merged it (critique 2026-10-19).
    showStatus("status-msg", t(_aiSummaryMergedKey()), "info");
  }
}

// ---- Remove AI summary block from description ----
// Remove only the session-owned range, or the last identifiable legacy block.
function removeSummary() {
  if (pbpBookmarkServiceId(settings) === "linkding") return _aiRemoveLinkdingSummary();
  const di = $id("description-input");
  const cur = di.value;
  let removed = { value: cur, removed: false };
  if (_aiSummaryValue === cur && pbpAiSummaryRangeValid(cur, _aiSummaryRange)) {
    removed = pbpAiRemoveSummaryRange(cur, _aiSummaryRange);
  } else {
    _aiSummaryRange = null;
    const legacyRange = _aiLastLegacySummaryRange(cur);
    if (legacyRange) removed = pbpAiRemoveSummaryRange(cur, legacyRange);
  }
  if (removed.removed) di.value = removed.value;
  _aiSummaryRange = null;
  _aiSummaryValue = di.value;
  if (removed.removed && typeof pbpPopupDraftFieldEdited === "function") pbpPopupDraftFieldEdited("description-input");
  updateCharCount();
  autoResizeTextarea(di);
  return removed.removed;
}

// Unified "no AI key" prompt: one feedback card shared by AI summary and AI tags so
// both behave identically. The full standard sentence lives in the aiSetKey message,
// which marks the word linking to the options page with [[...]] — e.g.
// "Set AI API key in [[settings]]". Marking the word in place (rather than composing
// a prefix + the settings word) keeps the sentence grammatical in every locale: CJK/JA
// put the word mid-sentence and pl/ru decline it ("ustawieniach", "настройках"). The
// link label is the marked word itself, so the declension is preserved. Persistent
// (no autoHide): it's an actionable setup prompt, not a transient status.
function showSetKeyError() {
  if (window._lastStatusFeedback) window._lastStatusFeedback.dismiss();
  const raw = t("aiSetKey");
  const msg = document.createElement("span");
  const m = raw.match(/\[\[(.+?)\]\]/);
  if (m) {
    if (m.index > 0) msg.appendChild(document.createTextNode(raw.slice(0, m.index)));
    const link = document.createElement("a");
    link.href = "#";
    link.className = "go-settings";
    link.textContent = m[1];
    link.addEventListener("click", (e) => { e.preventDefault(); pbpOpenOptionsTab("ai"); });
    msg.appendChild(link);
    const rest = raw.slice(m.index + m[0].length);
    if (rest) msg.appendChild(document.createTextNode(rest));
  } else {
    msg.textContent = raw;
  }
  window._lastStatusFeedback = showFeedback({ variant: "error", messageNode: msg });
}

// Cache AI tags in their refined model form. Choose the current bookmark and
// vocabulary spelling only when rendering a result in this popup.
function finalizeAITags(rawTags, s) {
  return rawTags.map(tag => pbpCanonicalTagName(tag, pbpPopupTagContext(s || settings)));
}

// A cached result can paint before the bookmark lookup finishes. Keep only
// this popup's displayed raw result so that lookup completion can choose the
// bookmark's own spelling without another AI call or a cache rewrite.
let _aiDisplayedTagResult = null;
let _aiTagRegenerationDepth = 0;
let _aiTagRefreshAfterRegeneration = false;
function pbpShowAITagResult(rawTags, fromCache, s, account) {
  _aiDisplayedTagResult = {rawTags:rawTags.slice(), fromCache, settings:s, account, url:pageInfo.url};
  renderAITags(finalizeAITags(rawTags, s), fromCache);
}
function pbpRefreshDisplayedAITagsForBookmark() {
  const displayed = _aiDisplayedTagResult;
  if (!displayed || !_aiOpStillCurrent(displayed.account) || pageInfo.url !== displayed.url
      || bookmarkLookup.status !== "found" || bookmarkLookup.url !== displayed.url || !bookmarkLookup.formLoaded) return;
  // New set temporarily retracts adopted tags and uses the current render's
  // connected link to decide whether a refused run must roll them back.
  if (_aiTagRegenerationDepth) { _aiTagRefreshAfterRegeneration = true; return; }
  const container = $id("ai-suggest-tags");
  const chips = [...(container?.querySelectorAll(".stag.ai") || [])];
  if (!chips.length) return;
  const aligned = finalizeAITags(displayed.rawTags, displayed.settings);
  if (aligned.length === chips.length && aligned.every((name, i) => name === chips[i].dataset.tag)) return;
  const focused = document.activeElement;
  const focusedChip = chips.indexOf(focused);
  let focusedAction = "";
  if (container?.contains?.(focused)) {
    if (focused.classList.contains("add-all-link")) focusedAction = ".add-all-link";
    else if (focused.classList.contains("regen-link")) focusedAction = ".regen-link";
  }
  renderAITags(aligned, displayed.fromCache);
  if (focusedChip >= 0) {
    const replacement = container.querySelectorAll(".stag.ai")[focusedChip];
    if (replacement && !replacement.disabled) replacement.focus({preventScroll:true});
    else $id("tags-input")?.focus({preventScroll:true});
  }
  else if (focusedAction) container.querySelector(focusedAction)?.focus({preventScroll:true});
}

// The two codes the worker mints itself (everything else comes from
// handleAIError, whose message is the provider's own words). Their messages are
// log strings — "malformed AI call", "account changed" — written for a console,
// untranslated, and naming nothing the user can act on. The code survives for
// the callers that branch on it; the text the card shows does not.
const PBP_AI_WORKER_CODES = ["invalid", "account_changed"];
// Worker codes whose text the popup writes itself, from its own catalogue: the
// worker's t() may still answer in the browser language rather than the one
// chosen in Settings.
const PBP_AI_LOCALIZED_WORKER_CODES = Object.freeze({
  provider_missing: "aiErrorProviderMissing",
  target_changed: "aiErrorTargetChanged",
  invalid_response: "aiErrRequestFailed",
});

// Only a combined-JSON parse/format failure falls back to dedicated single
// calls. Auth, quota, timeout, permission, target-drift and completion-contract
// failures (output_truncated, output_refused, empty_response, stream_error)
// surface immediately instead of sending a duplicate request on one click.
function pbpAiCombinedShouldFallback(err) {
  return Boolean(err && err.code === "combined_parse_failed");
}

// Rebuild an Error from the worker's wire envelope: structured clone drops the
// Error prototype and every non-enumerable field, so the failure arrives as a
// plain object. showAIError() consumes message / code / status / paramHint, and
// its callers still add permissionStage / permissionOrigins in their catch.
function pbpAiErrorFromEnvelope(envelope) {
  const code = (envelope && typeof envelope.code === "string" && envelope.code) ? envelope.code : "";
  const wireMessage = (envelope && envelope.message) || "";
  // No envelope at all is the same class of thing: the bus answered nothing
  // (no receiver), which is not a sentence to put in front of anyone either.
  const localized = Object.hasOwn(PBP_AI_LOCALIZED_WORKER_CODES, code) ? t(PBP_AI_LOCALIZED_WORKER_CODES[code]) : "";
  const showable = localized || ((wireMessage && !PBP_AI_WORKER_CODES.includes(code)) ? wireMessage : t("aiUnknownError"));
  const err = new Error(showable);
  if (code) err.code = code;
  if (envelope && typeof envelope.providerCode === "string" && envelope.providerCode) err.providerCode = envelope.providerCode;
  if (envelope && typeof envelope.status === "number") err.status = envelope.status;
  if (envelope && typeof envelope.paramHint === "string" && envelope.paramHint) err.paramHint = envelope.paramHint;
  if (envelope && (envelope.name === "TimeoutError" || envelope.name === "AbortError")) err.name = envelope.name;
  return err;
}

// The worker re-reads the live credentials atomically right before dispatch, so
// it can know this op has been disowned while THIS document still thinks it is
// current: popup.js has no storage.onChanged, so a switch made on another
// surface never reaches _aiOpStillCurrent(). Treat it the way every other stale
// commit here is treated — drop it. Nothing was cached, nothing is rendered,
// and the finally blocks still clear the progress label.
function pbpAiOpDisowned(err) {
  return err?.code === "account_changed";
}

// Hand ONE assembled prompt plus this op's cache coordinates to the service
// worker, which runs the provider call, parses it and writes the cache whether
// or not this document is still alive to receive the answer (K44).
//
// Only the last hop moves. Extraction, prompt assembly, the combined/single
// decision, the namespace (audit A3) and the inflight key all stay here, where
// they were proven — the worker treats the key as opaque and never re-derives
// the source.
async function pbpAiCallViaSW({ s, mode, kind, prompt, url, source, account, inflightKey }) {
  // The permission gate stays in the popup: granting an origin needs a document
  // and a user gesture, so the authorization UX (and the permissionStage /
  // permissionOrigins the error card shows) is unchanged. This check itself is
  // read-only (permissions.contains) and never asks for anything.
  // callAI re-checks inside the worker, which is a harmless second door.
  await _ensureAIHostPermission(s);
  let res;
  try {
    res = await chrome.runtime.sendMessage({
      type: "PBP_AI_CALL",
      account, mode, kind, prompt, source, url, inflightKey,
      cacheDuration: s.aiCacheDuration,
      // Never a credential: the worker reads keys from its own storage. The list
      // is shared.js's, not a second copy, so every aiCacheFingerprint input this
      // snapshot froze reaches the worker and both sides compute the same key.
      aiOverrides: pbpSanitizeAiOverrides(s),
    });
  } catch (e) {
    // The worker can be unreachable (service worker asleep mid-reload/update,
    // extension update in flight): sendMessage then rejects with a raw Chrome
    // string ("Could not establish connection...") instead of an AI envelope.
    // That text is neither localized nor attributable to the provider, so it
    // must never reach showAIError. Never log the prompt or settings here.
    console.warn("[pbp] AI bus call failed:", e && e.name, e && e.message);
    throw pbpAiErrorFromEnvelope(null);
  }
  if (!res || res.ok !== true) throw pbpAiErrorFromEnvelope(res && res.error);
  // The worker reports an empty half as null (A8: empty = miss). Map it back to
  // this document's own empty vocabulary so every caller keeps its shape.
  return { tags: res.tags || [], summary: res.summary || "" };
}

// Fetch one AI artifact ("summary" | "tags") for the current page (cache-miss path only).
// If the OTHER artifact is also missing, issue ONE combined call and cache the other
// half so its later click is an instant, zero-extra-body-token cache hit. forceRefresh
// (regenerate) always does a single dedicated call. Combined failure -> single fallback.
// `s` = the caller's immutable settings snapshot (audit A4): every read
// below sees one consistent provider/model/lang for the op's whole life.
async function fetchAIArtifacts(kind, forceRefresh, account, s, source, resultMeta) {
  s = s || settings;
  source = source || _pbpEffectiveSource(s);
  const url = pageInfo.url;
  const otherKind = kind === "summary" ? "tags" : "summary";
  // Inflight identity carries the same generation fingerprint as the
  // cache keys (audit A5): two ops differing in model/lang/template must
  // not dedupe onto one request. It also carries the extraction source
  // (v2.111 terminal review M2): without it, a call that fell back to a
  // different source than an already-running one would ride that other
  // call's answer but file it under ITS OWN source's cache namespace
  // (background.js's pbpRunPopupAiCall caches by the riding message's
  // own source) -- aliasing a jina-derived answer into the local namespace.
  const combinedKey = `${account}|${aiCacheFingerprint(s, "combined")}|combined|${url}|${source}`;
  if (!pbpPopupAiAccountIsCurrent(account)) return null;

  const callSingle = () => {
    if (kind === "summary") {
      const summaryKey = `${account}|${aiCacheFingerprint(s, "summary")}|summary|${url}|${source}`;
      return getOrCreateInflight(summaryKey, async () => {
        const prompt = buildSummaryPrompt(s, $id("title-input").value, pageInfo.url, pageInfo.pageText, $id("description-input").value);
        if (!PBP_AI_VIA_SW) return callAI(s, prompt, { requireComplete: true });
        const both = await pbpAiCallViaSW({ s, mode: "single", kind: "summary", prompt, url, source, account, inflightKey: summaryKey });
        return both.summary;
      });
    }
    const tagsKey = `${account}|${aiCacheFingerprint(s, "tags")}|tags|${url}|${source}`;
    return getOrCreateInflight(tagsKey, async () => {
      const prompt = buildTagPrompt(s, $id("title-input").value, pageInfo.url, pageInfo.pageText, $id("description-input").value, pbpRelevantTagsFirst(allUserTags, $id("title-input").value, pageInfo.url));
      if (!PBP_AI_VIA_SW) {
        const resp = await callAI(s, prompt, { requireComplete: true });
        return refineTags(parseAITags(resp, s.aiTagSeparator, { requireJson: !s.customTagPrompt?.trim() }), { cap: AI_TAG_CAP, separator: s.aiTagSeparator });
      }
      // The worker already parsed and refined this half. Keep it raw here so
      // every popup cache writer stores the same value as the worker.
      const both = await pbpAiCallViaSW({ s, mode: "single", kind: "tags", prompt, url, source, account, inflightKey: tagsKey });
      return both.tags;
    });
  };

  if (forceRefresh) return callSingle();

  // Codex r2 M2: extraction may have fallen back to a different source than
  // the one the caller's fast-path cache check probed (Jina -> local; and
  // with a caption grant that probe is "transcript" alone, so a video
  // without captions lands here with source "local" -- Codex r9 H2).
  // Re-check our own kind under the ACTUAL namespace before paying for a
  // call; one local read.
  {
    const own = await getAICache(url, kind, s.aiCacheDuration, source, account, s);
    if (!pbpPopupAiAccountIsCurrent(account)) return null;
    if (own != null) {
      if (resultMeta) resultMeta.fromCache = true;
      return own;
    }
  }

  // Custom-prompt users keep their own templates -> never use the combined prompt
  // (it uses TAG_GUIDANCE, not customTagPrompt/customSummaryPrompt). Global Constraint.
  if (s.customTagPrompt?.trim() || s.customSummaryPrompt?.trim()) return callSingle();

  // A8: a combined reply may come back half-empty ({"summary":"ok",
  // "tags":[]}) - the parser deliberately tolerates that so the GOOD half
  // survives, but the requester of the EMPTY half must treat it as a
  // miss, not render/cache an empty artifact as success.
  const halfOf = (both, which) => which === "tags"
    ? (both.tags && both.tags.length ? both.tags : null)
    : (both.summary ? both.summary : null);

  // Ride an in-flight combined call if one is already running. If that call
  // rejects with a combined parse failure or came back empty for OUR half, fall
  // through to this call's own single path. Any other error (auth, quota,
  // truncation, timeout, target drift, disownment) propagates without firing a
  // second request.
  if (_inflightAI.has(combinedKey)) {
    try {
      const both = await _inflightAI.get(combinedKey);
      if (!pbpPopupAiAccountIsCurrent(account)) return null;
      if (both) {
        const mine = halfOf(both, kind);
        if (mine != null) return mine;
      }
    } catch (e) {
      if (!pbpAiCombinedShouldFallback(e)) throw e;
    }
    // Codex r2 M4: the combined attempt already ran - whatever its
    // outcome, falling through re-entered the opportunistic branch and
    // fired a SECOND combined call (reproduced: 2x combined + 1x single
    // for one half-empty reply). Go straight to the dedicated single
    // call for our half.
    if (!pbpPopupAiAccountIsCurrent(account)) return null;
    return callSingle();
  }

  // If the other half is already cached, only the requested half is missing.
  const otherCached = await getAICache(url, otherKind, s.aiCacheDuration, source, account, s);
  if (!pbpPopupAiAccountIsCurrent(account)) return null;
  if (otherCached != null) return callSingle();

  // Opportunistic combined call.
  let both = null;
  try {
    both = await getOrCreateInflight(combinedKey, async () => {
      const prompt = buildCombinedPrompt(s, $id("title-input").value, pageInfo.url, pageInfo.pageText, $id("description-input").value, pbpRelevantTagsFirst(allUserTags, $id("title-input").value, pageInfo.url));
      if (!PBP_AI_VIA_SW) {
        const resp = await callAI(s, prompt, { requireComplete: true });
        return parseAICombined(resp, s.aiTagSeparator);
      }
      return pbpAiCallViaSW({ s, mode: "combined", kind, prompt, url, source, account, inflightKey: combinedKey });
    });
  } catch (e) {
    // Only a combined format/parse failure falls back to a dedicated single
    // call. Disownment, auth, quota, timeout, target drift and completion-
    // contract failures surface directly without paying for a second request.
    if (!pbpAiCombinedShouldFallback(e)) throw e;
    both = null;
  }
  if (!pbpPopupAiAccountIsCurrent(account)) return null;
  if (!both) return callSingle();

  // Cache the OTHER half so its later click is instant + free - but only
  // when that half has content: caching a combined-parse empty would turn
  // a malformed half into a sticky fake success (A8).
  const otherVal = halfOf(both, otherKind);
  if (otherVal != null && pbpPopupAiAccountIsCurrent(account)) {
    await setAICache(url, otherKind, otherVal, s.aiCacheDuration, source, account, s);
  }
  if (!pbpPopupAiAccountIsCurrent(account)) return null;
  // Empty requested half = miss -> dedicated single call (A8).
  const mine = halfOf(both, kind);
  return mine != null ? mine : callSingle();
}

// ---- AI Summary core logic ----
// sOverride (audit A4): optional immutable settings snapshot (fallback/
// retry provider swaps). The op freezes its own copy up front - every
// read across the awaits below sees one consistent configuration.
async function doAISummary(forceRefresh, sOverride) {
  const btn = $id("ai-summary-btn");
  const s = { ...(sOverride || settings) };
  // No snapshot = an operation the user started afresh (the error card's
  // Retry / Try-with always pass one): its fallback chain starts over.
  if (!sOverride) _aiFallbackTried.summary.clear();
  const account = pbpPopupAiAccount();
  if (!account) return;
  if (!hasAIKey(s)) { showSetKeyError(); return; }
  if (!pbpPopupFormHoldsOpenedPage()) {
    showStatus("status-msg", t("aiUrlEdited"), "error", { remedy: true, key: "aiUrlEdited" });
    return;
  }
  hideAIError();
  // The button goes busy before the lookup wait, not after it: that wait is
  // a Pinboard round trip behind its 3s rate limit, and a click that shows
  // nothing for a second reads as a dead button (critique 2026-10-21).
  const showProgressOnBtn = btn && !btn.classList.contains("hidden");
  if (showProgressOnBtn) {
    btn.classList.add("loading");
  }
  try {
    // audit A2: a pending bookmark lookup rewrites the description when it
    // lands - a summary inserted before that gets clobbered (paid result
    // lost, regenerate/remove bar stranded over nothing).
    await _aiAwaitBookmarkLookup();
    if (!_aiOpStillCurrent(account)) return;

    if (!forceRefresh) {
      const cached = await pbpAiFastCached("summary", s, account);
      if (cached && _aiOpStillCurrent(account)) {
        const adopted = await _aiRestoreSummaryOwnership(account, $id("url-input").value, cached);
        if (!_aiOpStillCurrent(account)) return;
        if (adopted) return;
        if (upsertSummary(cached) === false) { showStatus("status-msg", t("aiEmptyResult"), "error", { remedy: true, key: "aiEmptyResult" }); return; }
        // A summary is in place now, so the empty-result card is over.
        if (typeof pbpDismissRemedyStatus === "function") pbpDismissRemedyStatus("aiEmptyResult");
        showSummaryActions(true);
        return;
      }
    }

    if (showProgressOnBtn) setAiProgress("ai-summary-btn", { provider: s.aiProvider, stage: "extracting", label: _aiPopupProviderLabel(s, s.aiProvider) });
    const contentSource = await ensurePageText(s, showProgressOnBtn ? "ai-summary-btn" : "");
    if (!_aiOpStillCurrent(account)) return;
    if (!pageInfo.pageText) { showStatus("status-msg", t("aiNoContent"), "error"); return; }
    if (showProgressOnBtn) setAiProgress("ai-summary-btn", { provider: s.aiProvider, stage: "calling", label: _aiPopupProviderLabel(s, s.aiProvider) });
    const resultMeta = {};
    const summary = await fetchAIArtifacts("summary", forceRefresh, account, s, contentSource, resultMeta);
    // account-only here: the result belongs to pageInfo.url and SHOULD be
    // cached even if the URL field drifted; the stillCurrent gate below
    // protects the form commit.
    if (!pbpPopupAiAccountIsCurrent(account)) return;
    if (showProgressOnBtn) setAiProgress("ai-summary-btn", { provider: s.aiProvider, stage: "parsing", label: _aiPopupProviderLabel(s, s.aiProvider) });
    // A8, now enforced on BOTH sides of the bus: an empty half is a miss. The
    // worker already declines to file one; caching "" here would re-create
    // exactly the sticky fake success it is avoiding, for the whole TTL.
    // M3: an empty single-summary result is a miss too, not a silent success
    // — skip the cache write and stop short of reporting success over
    // nothing. The error status is a UI write, so it waits for the same
    // stillCurrent gate as the form commit: a stale op (URL edited away
    // mid-flight) must not paint an error onto the page now on screen.
    // Same rule as the tags half: the worker already filed what it generated,
    // and rewriting a cache hit would restart its fixed TTL (ts = now).
    if (summary && !PBP_AI_VIA_SW && !resultMeta.fromCache) await setAICache(pageInfo.url, "summary", summary, s.aiCacheDuration, contentSource, account, s);
    if (!_aiOpStillCurrent(account)) return;
    // The page text was there (checked above); an empty reply is the model's.
    if (!summary) { showStatus("status-msg", t("aiEmptyResult"), "error", { remedy: true, key: "aiEmptyResult" }); return; }
    // Every summary paid for is written: a linkding Description the user
    // wrote is followed, not replaced (decision 2026-11-02 #4).
    if (upsertSummary(summary) === false) { showStatus("status-msg", t("aiEmptyResult"), "error", { remedy: true, key: "aiEmptyResult" }); return; }
    if (resultMeta.fromCache) {
      // Found under the extraction source's namespace: same display as the fast path.
      // A summary is in place now, so an earlier empty-result card is over.
      if (typeof pbpDismissRemedyStatus === "function") pbpDismissRemedyStatus("aiEmptyResult");
      showSummaryActions(true);
      return true;
    }
    showSummaryActions(false);
    showStatus("status-msg", forceRefresh ? t("aiSummaryRegenerated") : t("aiSummaryGenerated"), "success");
    return true;
  } catch (e) {
    if (!_aiOpStillCurrent(account)) return;
    if (pbpAiOpDisowned(e)) return;
    if (e?.code === "host_permission" && !e.permissionOrigins) {
      e.permissionStage = "calling";
      e.permissionOrigins = _aiRequiredOriginPatterns(s);
    }
    showAIError("summary", e, s);
    if (forceRefresh) showSummaryActions(false);
  } finally {
    if (showProgressOnBtn && pbpPopupAiAccountIsCurrent(account)) {
      clearAiProgress("ai-summary-btn");
      btn.classList.remove("loading");
    }
  }
}

function _aiResetSummaryActions() {
  const btn = $id("ai-summary-btn");
  btn?.parentElement?.querySelector(".cache-hint-wrap")?.remove();
  if (btn) {
    setBtnIcon(btn, "robot", t("aiSummaryBtn"));
    btn.classList.remove("loading");
    btn.classList.toggle("hidden", settings.optShowAiSummary === false);
  }
  const hint = $id("ai-summary-hint");
  if (hint && settings.optShowAiSummary !== false) hint.classList.remove("hidden");
}

// ---- Show regenerate + remove actions after summary is inserted ----
function showSummaryActions(fromCache) {
  const btn = $id("ai-summary-btn");
  const bar = btn.parentElement;
  btn.classList.add("hidden");
  $id("ai-summary-hint")?.classList.add("hidden");
  bar.querySelector(".cache-hint-wrap")?.remove();

  const wrap = document.createElement("span");
  wrap.className = "cache-hint-wrap";

  if (fromCache) {
    const hint = document.createElement("span");
    hint.className = "cache-hint";
    hint.textContent = t("aiCached");
    wrap.appendChild(hint);
  }

  // Real <button>s styled as inline links (critique 2026-10-19): as
  // <a href="#"> they ignored Space and announced as links that go nowhere.
  function createActionLink(text, action) {
    const link = document.createElement("button");
    link.type = "button";
    link.className = "regen-link";
    link.dataset.action = action;
    link.textContent = text;
    return link;
  }

  const regenLink = createActionLink(t("aiRegenerate"), "regenerate");
  const removeLink = createActionLink(t("aiRemove"), "remove");
  wrap.appendChild(regenLink);
  wrap.appendChild(removeLink);
  bar.appendChild(wrap);

  removeLink.addEventListener("click", (e) => {
    e.preventDefault();
    const removed = removeSummary();
    _aiResetSummaryActions();
    showStatus("status-msg", t(removed ? "aiSummaryRemoved" : _aiSummaryMergedKey()), removed ? "success" : "info");
  });

  regenLink.addEventListener("click", async (e) => {
    e.preventDefault();
    // Guard FIRST. doAISummary refuses on an edited URL, and
    // pbpAiSyncUrlEditState only disables #ai-summary-btn / #ai-tags-btn, so
    // this link stays clickable: swapping the label before the refusal left it
    // pinned on "Regenerating..." forever, with no request and no feedback.
    if (!pbpPopupFormHoldsOpenedPage()) {
      showStatus("status-msg", t("aiUrlEdited"), "error", { remedy: true, key: "aiUrlEdited" });
      return;
    }
    wrap.querySelectorAll(".regen-link").forEach(l => l.classList.add("loading"));
    regenLink.textContent = t("aiRegenerating");
    try {
      await doAISummary(true);
    } finally {
      // Every doAISummary path that actually ran rebuilds this bar (success and
      // catch both call showSummaryActions, which drops the old wrap), so a wrap
      // still in the document means it refused early -- no key, account drift,
      // no page text. Undo the optimistic swap, or the label stays pinned on
      // "Regenerating..." and .regen-link.loading keeps every link inert
      // (Remove included) for the life of the popup.
      if (wrap.isConnected) {
        wrap.querySelectorAll(".regen-link").forEach(l => l.classList.remove("loading"));
        regenLink.textContent = t("aiRegenerate");
      }
    }
  });
}

// ---- AI Tags core logic ----
// sOverride: same immutable-snapshot contract as doAISummary (audit A4).
async function doAITags(forceRefresh, sOverride) {
  const btn = $id("ai-tags-btn");
  const container = $id("ai-suggest-tags");
  const s = { ...(sOverride || settings) };
  // No snapshot = an operation the user started afresh (the error card's
  // Retry / Try-with always pass one): its fallback chain starts over.
  if (!sOverride) _aiFallbackTried.tags.clear();
  const account = pbpPopupAiAccount();
  if (!account) return;
  hideAIError();

  if (!hasAIKey(s)) { showSetKeyError(); return; }
  if (!pbpPopupFormHoldsOpenedPage()) {
    showStatus("status-msg", t("aiUrlEdited"), "error", { remedy: true, key: "aiUrlEdited" });
    return;
  }

  if (!forceRefresh) {
    const cached = await pbpAiFastCached("tags", s, account);
    if (cached && _aiOpStillCurrent(account)) {
      pbpShowAITagResult(cached, true, s, account);
      return;
    }
  }

  // ai-tags-btn now HIDES once chips render (renderAITags parks it instead of
  // deleting it), so drive progress the way doAISummary always has - a hidden
  // button must not collect stage labels a regenerate run would never show.
  const showProgressOnBtn = btn && !btn.classList.contains("hidden");
  if (showProgressOnBtn) {
    btn.classList.add("loading");
  }

  try {
    if (showProgressOnBtn) setAiProgress("ai-tags-btn", { provider: s.aiProvider, stage: "extracting", label: _aiPopupProviderLabel(s, s.aiProvider) });
    const contentSource = await ensurePageText(s, showProgressOnBtn ? "ai-tags-btn" : "");
    if (!_aiOpStillCurrent(account)) return;
    if (!pageInfo.pageText) { showStatus("status-msg", t("aiNoContent"), "error"); return; }
    if (showProgressOnBtn) setAiProgress("ai-tags-btn", { provider: s.aiProvider, stage: "calling", label: _aiPopupProviderLabel(s, s.aiProvider) });
    const resultMeta = {};
    const tags = await fetchAIArtifacts("tags", forceRefresh, account, s, contentSource, resultMeta);
    // Account-only here: the worker already cached its paid result, while the
    // local fallback may still need to cache it. The stillCurrent gate below
    // protects the chip render when the URL field drifts.
    if (!pbpPopupAiAccountIsCurrent(account)) return;
    if (showProgressOnBtn) setAiProgress("ai-tags-btn", { provider: s.aiProvider, stage: "parsing", label: _aiPopupProviderLabel(s, s.aiProvider) });
    // Empty result = miss, never a cached fake success (same ruling as the
    // combined-parse halves above): caching [] would make every later click
    // return "no tags" for free until the entry expired.
    // The worker wrote this half before responding. Rewriting it here also
    // turns a cache hit into a fresh write; only the local fallback owns one.
    if (tags.length && !PBP_AI_VIA_SW && !resultMeta.fromCache) await setAICache(pageInfo.url, "tags", tags, s.aiCacheDuration, contentSource, account, s);
    if (!_aiOpStillCurrent(account)) return;
    pbpShowAITagResult(tags, false, s, account);
    if (forceRefresh) {
      showStatus("status-msg", t("aiTagsRegenerated"), "success");
    }
    return tags.length > 0;
  } catch (e) {
    if (!_aiOpStillCurrent(account)) return;
    if (pbpAiOpDisowned(e)) return;
    if (e?.code === "host_permission" && !e.permissionOrigins) {
      e.permissionStage = "calling";
      e.permissionOrigins = _aiRequiredOriginPatterns(s);
    }
    _aiClearTagsOutput(container);
    container.classList.remove("muted");
    _aiParkTagsBtn(container, true); // keep a retry entry once the error card is dismissed
    pbpAssignAltNumBadges(); // AI chips gone: re-slot so suggest-row digits/hint stay truthful
    showAIError("tags", e, s);
  } finally {
    // Cleanup stays keyed on `btn`, not showProgressOnBtn: renderAITags may
    // have parked (hidden) the button between the two, and both calls are
    // idempotent no-ops when no progress was ever shown.
    if (btn && pbpPopupAiAccountIsCurrent(account)) {
      clearAiProgress("ai-tags-btn");
      btn.classList.remove("loading");
    }
  }
}

// Tags added via AI chips THIS popup session (group key). Replace-mode
// regen may only retract tags it knows the AI added here: a same-named
// tag the user typed, or that came back on an existing bookmark, has no
// AI provenance and must survive (audit A10).
const _aiSessionAddedTags = new Set();

// #ai-tags-btn is a CHILD of #ai-suggest-tags (popup.html) and nothing in the
// codebase rebuilds it, so clearing the container wholesale used to delete the
// only entry point for a rerun: once the user dismissed the error card (which
// also drops the Retry action) Shift+Enter was all that was left, and that
// fires the summary too. Remove only what a render produced, and PARK the
// button - hidden while chips are up, visible again on error/empty - rather
// than detaching it: $id drops detached nodes, so a removed button is gone
// for the life of the popup.
const AI_TAGS_OUTPUT_SEL = ".stag, .add-all-link, .cache-hint-wrap, .empty-state";
function _aiClearTagsOutput(container) {
  container.querySelectorAll(AI_TAGS_OUTPUT_SEL).forEach((n) => n.remove());
}
function _aiParkTagsBtn(container, visible) {
  const btn = $id("ai-tags-btn");
  if (!btn) return;
  btn.classList.remove("loading");
  btn.classList.toggle("hidden", !visible);
  if (visible && container.firstChild !== btn) container.prepend(btn);
}
// injectEmptyState() clears its host; build it detached and move the block in
// so the parked button above it survives.
function _aiAppendEmptyState(container, svgKey, message) {
  const holder = document.createElement("div");
  injectEmptyState(holder, svgKey, message);
  const node = holder.firstElementChild;
  if (node) container.appendChild(node);
}

function renderAITags(tags, fromCache) {
  const container = $id("ai-suggest-tags");
  _aiClearTagsOutput(container);
  container.classList.remove("muted");

  if (!tags.length) {
    // The only way here is a run that just happened and came back with nothing:
    // an empty result is never cached (see doAITags), so the cache-hit call
    // cannot land on this branch. "Click to generate" described the opposite
    // situation and invited paying for the same empty answer again.
    _aiAppendEmptyState(container, "spark", t("emptyTagSuggestions"));
    _aiParkTagsBtn(container, true);
    pbpAssignAltNumBadges();
    return;
  }
  _aiParkTagsBtn(container, false);

  // Render in the model's specificity order (most defining first); do NOT reorder
  // owned tags to the front — that would bury a new defining tag like "ai_token_relay".
  // Real <button>s like the suggest row's chips (popup-tags.js): AI chips share
  // the .stag Alt+N pipeline, and syncSuggestTagStates sets .disabled, which
  // only carries native semantics (focusability, AT state) on a button.
  tags.forEach((tag) => {
    const el = document.createElement("button");
    el.type = "button";
    el.className = "stag ai";
    el.dataset.tag = tag;
    const nameEl = document.createElement("span");
    nameEl.className = "stag-text";
    nameEl.title = tag;
    nameEl.textContent = tag;
    el.appendChild(nameEl);
    const count = allUserTagCounts[tag];
    if (count) {
      const cs = document.createElement("span");
      cs.className = "ac-count";
      cs.textContent = ` (${count})`;
      el.appendChild(cs);
    }
    el.addEventListener("click", () => {
      // K71: capture BEFORE addTag() -- syncSuggestTagStates (called inside
      // addTag -> renderTags) disables any chip whose name now matches
      // currentTags, so an `el.disabled = true` line here would already run
      // after the browser yanked focus to <body>. Only hand focus back when
      // the click actually came from this chip (Tab+Enter), never on the
      // Alt+N synthetic .click() path.
      const hadFocus = document.activeElement === el;
      const priorKeys = new Set(currentTags.map(pbpTagDedupeKey));
      const added = addTag(tag);
      if (added && !priorKeys.has(pbpTagDedupeKey(added))) {
        _aiSessionAddedTags.add(pbpTagDedupeKey(added));
      }
      el.classList.add("used");
      el.disabled = true;
      if (hadFocus) $id("tags-input")?.focus({ preventScroll: true });
    });
    container.appendChild(el);
  });

  const aa = document.createElement("button");
  aa.type = "button";
  aa.className = "add-all-link";
  aa.textContent = t("addAll");
  aa.setAttribute("aria-label", t("addAll"));
  aa.addEventListener("click", () => {
    // K71: same hadFocus guard as the chip handler above -- capture before
    // any chip (or this button) gets disabled.
    const hadFocus = document.activeElement === aa;
    container.querySelectorAll(".stag:not(.used)").forEach((el) => {
      const priorKeys = new Set(currentTags.map(pbpTagDedupeKey));
      const added = addTag(el.dataset.tag);
      if (added && !priorKeys.has(pbpTagDedupeKey(added))) {
        _aiSessionAddedTags.add(pbpTagDedupeKey(added));
      }
      el.classList.add("used");
    });
    aa.innerHTML = PBP_ICONS.check; aa.disabled = true; aa.classList.add("tag-copied-flash");
    if (hadFocus) $id("tags-input")?.focus({ preventScroll: true });
  });
  container.appendChild(aa);

  // One re-roll action, on fresh and cached results alike (critique
  // 2026-10-20): a fresh run used to offer none until the popup was reopened,
  // and the cached pair "Regenerate" (append) / "Replace" read as the
  // opposite of the summary's "Regenerate" (replace). "New set" retracts the
  // chips this round added, then asks again.
  const cachedTagSet = new Set(tags.map(pbpTagDedupeKey));
  // No inline display/margin-left here (T5 fix round F2, dropped): #ai-
  // suggest-tags is a flex row (popup.css chip-flow rule), which blockifies
  // every child regardless of its own `display` -- an explicit
  // `inline-block` was already inert -- and the container's own `gap`
  // already spaces this wrap from `.add-all-link` the same way it spaces
  // every other chip; the old literal 8px margin stacked on top of that
  // gap (12px total) instead of sharing it.
  const hintWrap = document.createElement("span");
  hintWrap.className = "cache-hint-wrap";

  const link = document.createElement("button"); // a real button, same as the summary pair
  link.type = "button";
  link.className = "regen-link";
  link.dataset.mode = "replace";
  link.textContent = t("aiReplace");
  link.addEventListener("click", async (e) => {
    e.preventDefault();
    // Codex r2 M3: the form may have been switched to another bookmark
    // (edit-from-recent) since these links rendered - doAITags would
    // refuse below, but the replace-mode removal would already have
    // fired. Gate the whole handler on op liveness first - and before the
    // label/loading swap, which otherwise pinned the link on
    // "Regenerating..." forever (these links are not covered by
    // pbpAiSyncUrlEditState's disabled-link pass), with no feedback.
    if (!pbpPopupFormHoldsOpenedPage()) {
      showStatus("status-msg", t("aiUrlEdited"), "error", { remedy: true, key: "aiUrlEdited" });
      return;
    }
    // The account this op belongs to, captured before the first await so
    // the finally below can tell whether the form still holds it.
    const opAccount = pbpPopupAiAccount();
    hintWrap.querySelectorAll(".regen-link").forEach((l) => l.classList.add("loading"));
    link.textContent = t("aiReplacing");
    // Retract only tags this session's AI chips added: a same-named
    // tag with no AI provenance (typed, or from the saved bookmark)
    // stays (audit A10).
    const wasAddedByThisRound = (t) =>
      cachedTagSet.has(pbpTagDedupeKey(t)) && _aiSessionAddedTags.has(pbpTagDedupeKey(t));
    let retracted = [];
    // A refused regeneration restores the same adopted tags. Preserve the
    // prior dirty flag across addTag's rollback pushes; duplicate chip clicks
    // never acquire AI provenance or mark an unchanged form dirty.
    let tagsUserTouchedBeforeRetract;
    if (typeof _tagsUserTouched !== "undefined") tagsUserTouchedBeforeRetract = _tagsUserTouched;
    retracted = currentTags.filter(wasAddedByThisRound);
    currentTags = currentTags.filter(t => !wasAddedByThisRound(t));
    renderTags();
    _aiTagRegenerationDepth++;
    try {
      await doAITags(true);
    } finally {
      _aiTagRegenerationDepth--;
      // Every doAITags path that actually ran rebuilds this bar (success
      // re-renders the chips, catch clears them), so a hintWrap still in the
      // document means it refused early -- no key, account drift, no page
      // text. Undo the optimistic swap: otherwise the link stays pinned on
      // its in-flight label with .regen-link.loading making it inert, and
      // replace mode has silently dropped tags that nothing will bring back.
      if (hintWrap.isConnected) {
        hintWrap.querySelectorAll(".regen-link").forEach((l) => l.classList.remove("loading"));
        link.textContent = t("aiReplace");
        // Resetting the label is pure appearance, but putting tags BACK is a
        // write to the form, and isConnected cannot tell "refused early"
        // from "the form was switched to another bookmark (or the account
        // drifted) mid-flight" -- nothing clears this bar on a URL edit, so
        // it stays connected there too. Re-check op liveness or the
        // retraction gets replayed into a DIFFERENT bookmark's tag field.
        if (_aiOpStillCurrent(opAccount)) {
          retracted.forEach((tag) => addTag(tag));
          // addTag above force-sets the flag -- restore the pre-retract
          // snapshot so a rollback that nets to a byte-identical tag
          // list does not leave the form spuriously dirty.
          if (typeof _tagsUserTouched !== "undefined" && tagsUserTouchedBeforeRetract !== undefined) {
            _tagsUserTouched = tagsUserTouchedBeforeRetract;
          }
        }
      }
      if (!_aiTagRegenerationDepth && _aiTagRefreshAfterRegeneration) {
        _aiTagRefreshAfterRegeneration = false;
        pbpRefreshDisplayedAITagsForBookmark();
      }
    }
  });
  hintWrap.appendChild(link);

  // Keep the two interactive actions ([Add all] [New set]) grouped together
  // immediately after the chips, and place the passive "cached" provenance
  // note at the trailing end rather than wedged between the two buttons.
  if (fromCache) {
    const cachedSpan = document.createElement("span");
    cachedSpan.className = "cache-hint";
    cachedSpan.textContent = t("aiCached");
    hintWrap.appendChild(cachedSpan);
  }

  container.appendChild(hintWrap);

  // LAST, not before the re-roll button above: this single call is what re-slots
  // Alt+1-9 AND (through syncSuggestTagStates -> pbpSyncRovingToolbars) what
  // pushes every focusable in this toolbar out of the tab sequence and into
  // the arrow ring. Running it while the cached-hit branch had yet to append
  // its two .regen-link anchors left them at their native tabIndex 0, i.e.
  // three tab stops for one group in the state a returning user meets most.
  // Every exit path above still ends in its own pbpAssignAltNumBadges() call,
  // so the empty-result branch is unaffected.
  pbpAssignAltNumBadges();
}
