// ============================================================
// Markdown Preview Page
// ============================================================

// A confirmation takes precedence over all reader letter and punctuation
// shortcuts, including those registered by the optional video module.
// Leave native button activation, Tab, Escape and IME handling intact.
document.addEventListener("keydown", event => {
  if (event.key?.length !== 1 || event.isComposing || event.keyCode === 229
      || event.altKey || event.ctrlKey || event.metaKey) return;
  if ((typeof _activeConfirmPopover !== "undefined" && _activeConfirmPopover)
      || document.getElementById("ask-clear-confirm")) event.stopPropagation();
}, true);

// Enable decorative transitions only after the initial page has painted.
if (typeof requestAnimationFrame === "function") {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    document.documentElement.classList.add("motion-ready");
  }));
}

// This defer script starts async rendering before the later reader scripts have
// necessarily registered their pbp:rendered listeners. Capture DOMContentLoaded
// synchronously so the eventual dispatch cannot outrun those defer scripts.
const pbpDeferredScriptsReady = document.readyState === "complete"
  ? Promise.resolve()
  : new Promise((resolve) => document.addEventListener("DOMContentLoaded", resolve, { once: true }));

// md-video.js (~340KB, the largest reader module) is no longer a defer script:
// most articles are not video pages, and pbpVideoDetect is a pure URL check
// (shared.js) that can gate the load up front. Loaded lazily here the moment a
// watch page is detected; every cross-module consumer (md-ask, md-dict,
// md-highlight, md-reader) already typeof-guards the pbpVideo* globals, so a
// non-video page simply never has them — same observable state as a load
// failure before this change.
let _videoModulePromise = null;
function ensureVideoModule() {
  if (typeof pbpVideoInit === "function") return Promise.resolve();
  if (_videoModulePromise) return _videoModulePromise;
  _videoModulePromise = new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "md-video.js";
    s.onload = () => resolve();
    s.onerror = () => { _videoModulePromise = null; reject(new Error("md-video load failed")); };
    document.head.appendChild(s);
  });
  return _videoModulePromise;
}

let _pbpReaderHasDeepseekKey = false;
function _pbpReaderCanImportOcr() {
  if (typeof pbpOcrIsAvailable === "function") return pbpOcrIsAvailable();
  return _pbpReaderHasDeepseekKey;
}

// Cached and imported OCR is pure-text Markdown. Strip every <img> (external
// or inline data URI) in an inert template before attaching DOM so neither a
// linked illustration nor a legacy cached base64 image can render (Codex B6).
function _pbpReaderOfflineOcrImages(html) {
  if (!/<img\b/i.test(html)) return html;
  const template = document.createElement("template");
  template.innerHTML = html;
  for (const img of template.content.querySelectorAll("img")) {
    img.removeAttribute("srcset");
    const altText = typeof _pbpOcrCleanImageAlt === "function" ? _pbpOcrCleanImageAlt(img.alt) : (img.alt || "");
    img.replaceWith(altText);
  }
  return template.innerHTML;
}

function _pbpReaderAddEmptyOcrEntry(wrap, row) {
  if (typeof pbpOcrOpenImportEntry !== "function") return;
  row.dataset.pbpEmptyOcrRow = "1";
  const gen = String((Number(row.dataset.pbpEmptyOcrGen) || 0) + 1);
  row.dataset.pbpEmptyOcrGen = gen;
  for (const oldBtn of row.querySelectorAll('button[data-pbp-empty-ocr-btn="1"]')) oldBtn.remove();
  function add(labelKey) {
    if (row.dataset.pbpEmptyOcrGen !== gen) return;
    for (const oldBtn of row.querySelectorAll('button[data-pbp-empty-ocr-btn="1"]')) oldBtn.remove();
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.pbpEmptyOcrBtn = "1";
    button.className = row.childElementCount ? "action-btn es-quiet" : "action-btn";
    button.textContent = t(labelKey);
    button.addEventListener("click", () => pbpOcrOpenImportEntry({ forceInPlace: true }));
    row.appendChild(button);
    if (!row.parentNode) wrap.appendChild(row);
  }
  if (_pbpReaderCanImportOcr()) add("mdOcrImportBtn");
  else if (typeof pbpOcrDocsList === "function") {
    void pbpOcrDocsList({ localOnly: true }).then((items) => {
      if (wrap.isConnected && row.dataset.pbpEmptyOcrGen === gen && !_pbpReaderCanImportOcr() && items.length) {
        add("mdOcrCachedLocalDocs");
      }
    });
  }
}

window._pbpReaderSyncEmptyOcrEntry = function _pbpReaderSyncEmptyOcrEntry() {
  if (typeof document === "undefined") return;
  const wrap = document.querySelector("#rendered-view > .empty-state:not(.es-ocr)");
  if (!wrap) return;
  let row = wrap.querySelector('.row[data-pbp-empty-ocr-row="1"]');
  if (!row) {
    row = wrap.querySelector(":scope > .row");
    if (!row) {
      row = document.createElement("div");
      row.className = "row";
    }
  }
  _pbpReaderAddEmptyOcrEntry(wrap, row);
};

// Render the styled empty state and hide the rail so the page reads as
// intentional (not a half-rendered document). textContent only — no innerHTML.
function _pbpClearPreZen() {
  if (typeof window !== "undefined") window._pbpPreZenSettled = true;
  if (typeof document !== "undefined" && document.documentElement?.dataset && "readerPreZen" in document.documentElement.dataset) {
    delete document.documentElement.dataset.readerPreZen;
  }
}

function renderEmptyState(message, actionKey) {
  _pbpClearPreZen();
  const view = document.getElementById("rendered-view");
  if (view) {
    view.removeAttribute("aria-busy");
    const wrap = document.createElement("div");
    wrap.className = "empty-state";
    // The whole view is swapped out, so a screen reader parked in the old
    // content is given no reason to look: announce the outcome politely. An
    // optional close action may be present, unlike renderErrorState's retry.
    wrap.setAttribute("role", "status");
    const p = document.createElement("p");
    p.textContent = message;
    wrap.appendChild(p);
    const row = document.createElement("div");
    row.className = "row";
    if (actionKey) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "action-btn";
      button.textContent = t(actionKey);
      button.addEventListener("click", () => window.close());
      row.appendChild(button);
      wrap.appendChild(row);
    }
    _pbpReaderAddEmptyOcrEntry(wrap, row);
    view.replaceChildren(wrap);
  }
  document.body.classList.add("md-empty");
}

// Same visual shell as renderEmptyState, but for a recoverable extraction failure: keeps
// the rail (incl. the Defuddle/Jina engine-switch badge) visible/usable instead of hiding
// it, and offers a retry button that re-runs retryFn (the same reextractMarkdown flow the
// engine-switch control already uses — see the pending-extraction branch below). Bare
// renderEmptyState stays reserved for states with nothing to retry or switch (no preview
// data / no content at all); it may still offer a simple close action.
// `alt` (optional) = { label, run }: a second way out shown beside Retry --
// the other extraction engine, so a page one engine cannot read is one click
// from the engine that can, instead of a Retry that fails the same way again.
// `openUrl` (optional) = the previewed page's own address: a third way out,
// "Open original", for a page neither engine could read. http(s) only -- any
// other scheme (javascript:, data:, chrome-extension:, file:) renders nothing.
// `primary` (optional) = "alt" | "retry" (default): which of the two leads
// (pbpExtractFailPrimary decides). One action carries the button face, the
// rest read as quiet text buttons on the same row (2026-10-21 harden pass:
// three equal faces gave no answer to "what do I do now").
function pbpOriginalOpenHref(openUrl) {
  if (typeof openUrl !== "string" || !openUrl) return "";
  if (typeof pbpIsLocalDocUrl === "function" && pbpIsLocalDocUrl(openUrl)) return "";
  try {
    const u = new URL(openUrl);
    return (u.protocol === "https:" || u.protocol === "http:") ? u.href : "";
  } catch (_) { /* swallow-ok: untrusted or relative URL string fails URL parse cleanly */  return ""; }
}
// Which way out leads on the extraction-failure page. One rule, so the same
// failure always offers the same first step:
//   - a missing grant: "Grant and retry" is the fix itself;
//   - the reason points at the engine -- anything Jina reports (its servers,
//     its quota, its key, the network it needs), or a Defuddle run that found
//     no article or cannot reopen its tab: the other engine reads the page a different
//     way, so switching leads whenever it is available;
//   - otherwise (a transient or unknown Defuddle failure): retry.
function pbpExtractFailPrimary(code, engine, hasAlt, canReopen = false) {
  if (canReopen || code === "host_permission" || !hasAlt) return "retry";
  if (engine === "jina" || engine === "deepseek") return "alt";
  return (code === "empty" || code === "tab_unavailable" || code === "tab_navigated") ? "alt" : "retry";
}
// Failure copy for one reextract answer. `engine` is the engine that was
// tried; it adds the sign-in note for server-side extractors (Jina / DeepSeek)
// on an empty answer. Codes come from background.js extractForPreview /
// reextractMarkdown; anything unrecognised is the generic line, never a guess.
function pbpEngineErrText(r, engine) {
  const code = r && r.error;
  if (code === "site_target_missing") return t("mdSiteTargetMissing");
  if (code === "tab_unavailable" || code === "tab_navigated") return t("mdEngineTabGone");
  if (code === "empty") {
    if (engine === "jina") return t("mdPreviewNoContent") + " " + t("mdEngineJinaNoLogin");
    if (engine === "deepseek") return t("mdPreviewNoContent") + " " + t("mdEngineDeepseekNoLogin");
    return t("mdPreviewNoContent");
  }
  if (code === "host_permission") {
    const fallbackOrigin = engine === "deepseek" ? "https://api.deepseek.com" : "https://r.jina.ai";
    const origin = (r && typeof r.pageOrigin === "string" && r.pageOrigin) ? r.pageOrigin : fallbackOrigin;
    return t("aiErrorHostPermission", origin);
  }
  // "network" covers both this file's own sendMessage-throw catches and
  // jina.js's fetch-TypeError classification relayed unchanged through
  // background.js -- otherwise every offline failure fell into the generic
  // mdEngineExtractFailed bucket, indistinguishable from a bad API key or a
  // dead Jina service (D4-2).
  if (code === "network") return t("pinboardErrorOffline");
  if (code === "rate_limited") return t("pinboardErrorRateLimit");
  if (code === "timeout") return t("pinboardErrorTimeout");
  if (code === "jina_auth") return t("jinaAuthFailed");
  if (code === "deepseek_key_missing") return t("deepseekFetchKeyMissing");
  if (code === "deepseek_auth") return t("deepseekFetchAuthFailed");
  if (code === "invalid_url") return t("mdEngineDeepseekInvalidUrl");
  if (code === "slot_changed") return t("mdEngineExtractFailed") + " (" + t("optReloadPage") + ")";
  return t("mdEngineExtractFailed");
}
function renderErrorState(message, retryFn, permissionRequired, alt, openUrl, primary) {
  _pbpClearPreZen();
  const view = document.getElementById("rendered-view");
  if (view) {
    view.removeAttribute("aria-busy");
    const wrap = document.createElement("div");
    wrap.className = "empty-state";
    // assertive, unlike renderEmptyState: this state carries a recoverable
    // failure and (usually) a retry the reader is expected to act on.
    wrap.setAttribute("role", "alert");
    // A failure, not an empty result: the reason takes body ink behind the
    // warning icon, the grammar of a translation failure card (.pb-tr-err),
    // instead of renderEmptyState's lone muted line.
    wrap.classList.add("es-error");
    const p = document.createElement("p");
    const ico = document.createElement("span");
    ico.className = "es-ico";
    ico.setAttribute("aria-hidden", "true");
    ico.innerHTML = (typeof PBP_ICONS !== "undefined" && PBP_ICONS.warning) || ""; // static constant
    const msg = document.createElement("span");
    msg.textContent = message;
    p.append(ico, msg);
    wrap.appendChild(p);
    // One control row (.row: flex, centred items, sp-2 gap): the <a> and the
    // <button>s share a line box only by baseline otherwise, and the link's
    // leading SVG has no baseline, so it rode 2px above its neighbours.
    const row = document.createElement("div");
    row.className = "row";
    let retryBtn = null;
    if (typeof retryFn === "function") {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "action-btn";
      btn.textContent = t(permissionRequired ? "aiGrantRetry" : "askErrRetry");
      btn.addEventListener("click", async () => {
        // aria-disabled, never the disabled property: disabling the button the
        // user just activated drops focus to <body> (a cancelled permission
        // prompt returns without re-rendering the shell).
        if (btn.getAttribute("aria-disabled") === "true") return;
        btn.setAttribute("aria-disabled", "true");
        // Leave a trace before degrading: retryFn is the whole re-extraction
        // flow, and a silent swallow left a re-enabled button as the only
        // symptom. Name/message only -- no payload, no URL.
        try { await retryFn(); }
        catch (e) { console.warn("[preview] retry failed", e && e.name, e && e.message); }
        finally { btn.setAttribute("aria-disabled", "false"); }
      });
      retryBtn = btn;
    }
    let altBtn = null;
    if (alt && typeof alt.run === "function") {
      const other = document.createElement("button");
      other.type = "button";
      other.className = "action-btn";
      other.textContent = alt.label;
      other.addEventListener("click", async () => {
        if (other.getAttribute("aria-disabled") === "true") return;
        other.setAttribute("aria-disabled", "true");
        try { await alt.run(); }
        catch (e) { console.warn("[preview] engine switch failed", e && e.name, e && e.message); }
        finally { other.setAttribute("aria-disabled", "false"); }
      });
      altBtn = other;
    }
    // Leading action first in DOM and tab order; a "primary" with nothing
    // behind it falls back to whichever action exists.
    const lead = (primary === "alt" && altBtn) ? altBtn : (retryBtn || altBtn);
    if (lead) { lead.classList.add("es-primary"); row.appendChild(lead); }
    for (const b of [retryBtn, altBtn]) {
      if (b && b !== lead) { b.classList.add("es-quiet"); row.appendChild(b); }
    }
    const href = pbpOriginalOpenHref(openUrl);
    if (href) {
      // A real external link (extOpen is the true-external-link icon), new tab,
      // no opener: the reader tab stays where it is.
      const a = document.createElement("a");
      a.className = "action-btn es-quiet";
      a.href = href;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.innerHTML = (typeof PBP_ICONS !== "undefined" && PBP_ICONS.extOpen) || "";
      const lab = document.createElement("span");
      lab.textContent = t("libraryOpenOriginal");
      a.appendChild(lab);
      row.appendChild(a);
    }
    if (row.firstChild) wrap.appendChild(row);
    view.replaceChildren(wrap);
  }
  document.body.classList.remove("md-empty"); // keep the rail + reading column locked so the engine-switch badge stays reachable
}

// ---- F5-hydration gate, extracted for testability (audit E2/E3): the
// file:// test pages execute the REAL predicates instead of hand-written
// mirrors that can silently drift from this file. ----
// Acceptance: both copies of the aiPunct fact must agree (review F5), and
// the full videoState must validate against the canonical article
// (fail-closed; pbpVideoStateValidate lives in md-video.js).
function pbpVideoHydrationAccept(info, vDetected, canonicalMd) {
  if (!info || !vDetected) return false;
  const vState = info.videoState;
  const vAiPunct = info.videoAiPunct === true;
  return !!(vState && typeof pbpVideoStateValidate === "function"
    && vState.aiPunct === vAiPunct
    && pbpVideoStateValidate(vState, vDetected, canonicalMd));
}
// Descriptor whitelist: exactly what _pbpVideoTrackDescribe emits, so a
// record carrying an extra baseUrl/subtitle_url cannot smuggle an endpoint
// past the directory refresh (review F2).
function pbpVideoHydrationTracks(vState) {
  return (Array.isArray(vState && vState.tracks) ? vState.tracks : [])
    .map((tr) => ({ key: tr.key, lang: tr.lang, label: tr.label, asr: tr.asr, vssId: typeof tr.vssId === "string" ? tr.vssId : "" }));
}
// The ONE track-resolution decision hydration makes: address by exact key;
// no match (or no selection) is the honest null -- the neutral placeholder,
// never a silent fall-through to the first track.
function pbpVideoHydrationResolveTrack(vTracks, selectedTrackKey) {
  return selectedTrackKey
    ? (vTracks.find((tr) => tr && tr.key === selectedTrackKey) || null)
    : null;
}

// Server-side extraction (Jina / DeepSeek Fetch) runs in the Service Worker,
// which cannot prompt. Called only from a retrying user click after the worker
// reported host_permission.
async function pbpRequestEngineHostPermission(engine) {
  const originPattern = engine === "deepseek" ? PBP_DEEPSEEK_FETCH_ORIGIN_PATTERN : PBP_JINA_ORIGIN_PATTERN;
  try {
    return (await chrome.permissions.request({ origins: [originPattern] })) === true;
  } catch (_) { /* swallow-ok: Chrome permissions API rejection is treated as ungranted */ 
    return false;
  }
}
async function pbpRequestJinaHostPermission() {
  return pbpRequestEngineHostPermission("jina");
}

// The page's one polite announcer. Deliberately OUTSIDE #rendered-view: that
// element carries aria-busy="true" for the whole extraction wait, and an
// aria-busy subtree is precisely what assistive tech is told not to report
// changes from -- a live region parked inside it stays silent for exactly the
// window it exists to narrate. Created once and left EMPTY, then written in a
// later task: a live region that arrives with its text already in place is
// widely not announced at all, and re-announcing the same string needs a real
// mutation (hence the synchronous clear).
let _pbpAnnouncer = null;
function pbpAnnounce(text) {
  const msg = String(text == null ? "" : text).trim();
  if (!msg || !document.body) return;
  if (!_pbpAnnouncer || !_pbpAnnouncer.isConnected) {
    _pbpAnnouncer = document.createElement("div");
    _pbpAnnouncer.className = "sr-only";
    _pbpAnnouncer.setAttribute("role", "status");
    _pbpAnnouncer.setAttribute("aria-live", "polite");
    document.body.appendChild(_pbpAnnouncer);
  }
  const el = _pbpAnnouncer;
  el.textContent = "";
  setTimeout(() => { if (el.isConnected) el.textContent = msg; }, 0);
}

// A visual counterpart to the caller's live region. One quiet message, never
// another popover (which would participate in focus and shortcut handling).
let _readerNotice, _readerNoticeFade, _readerNoticeHide;
function pbpReaderNotice(source, message, tone = "info") {
  if (!message && _readerNotice?.dataset.readerNotice !== source) return;
  clearTimeout(_readerNoticeFade);
  clearTimeout(_readerNoticeHide);
  if (!message) { _readerNotice.remove(); _readerNotice = null; return; }
  if (!_readerNotice) {
    _readerNotice = document.createElement("div");
    _readerNotice.className = "msg-bar";
    _readerNotice.setAttribute("aria-hidden", "true");
    document.body.append(_readerNotice);
  }
  const el = _readerNotice;
  el.dataset.readerNotice = source;
  el.dataset.state = tone;
  delete el.dataset.fading;
  el.style.removeProperty("top");
  const icon = document.createElement("span");
  icon.innerHTML = PBP_ICONS[{ok:"check", error:"cross", busy:"clock"}[tone] || "info"];
  const label = document.createElement("span");
  label.textContent = message;
  el.replaceChildren(icon, label);
  // Sticky translation confirmation and the pinned dictionary can occupy
  // the same corner. Move below them only when their rectangles intersect.
  for (const other of document.querySelectorAll("#tr-ask:not([hidden]), #explain-pop:popover-open, #pb-hl-bar:popover-open")) {
    const a = el.getBoundingClientRect(), b = other.getBoundingClientRect();
    if (b.left < a.right && b.right > a.left && b.top < a.bottom && b.bottom > a.top && b.bottom + a.height + 16 < innerHeight) {
      el.style.top = "calc(" + Math.ceil(b.bottom) + "px + var(--sp-2))";
    }
  }
  if (tone === "busy") return;
  _readerNoticeFade = setTimeout(() => {
    el.dataset.fading = "1";
    _readerNoticeHide = setTimeout(() => pbpReaderNotice(source, ""), 200);
  }, tone === "ok" ? 2000 : 4200);
}

function renderLoadingState(message, note) {
  const view = document.getElementById("rendered-view");
  if (view) {
    const wrap = document.createElement("div");
    wrap.className = "preview-loading";
    // No role=status on this wrap: #rendered-view goes aria-busy below and
    // stays that way until a terminal state clears it, so a live region in
    // here would never be reported. The wait is narrated through the
    // page-level announcer instead (see pbpAnnounce above), which sits outside
    // the busy subtree; aria-busy keeps its own job of telling AT that the
    // region's contents are mid-flight.
    const sp = document.createElement("div");
    sp.className = "preview-spinner";
    sp.setAttribute("aria-hidden", "true");
    const p = document.createElement("p");
    p.textContent = message;
    wrap.appendChild(sp);
    wrap.appendChild(p);
    if (note) {
      const n = document.createElement("p");
      n.className = "note";
      n.textContent = note;
      wrap.appendChild(n);
    }
    view.replaceChildren(wrap);
    view.setAttribute("aria-busy", "true");
  }
  // Keep body free of .md-empty while extraction is in flight (body.md-shell):
  // hiding .rail and resetting main's margin-left to 0 shifted .doc-body 132px
  // left during "Extracting with Defuddle…" and snapped it 132px back right on
  // reload/error.
  document.body.classList.remove("md-empty");
  // Message + note, so a reader without sight of the spinner learns both which
  // engine is running and (for Jina) that it may take a while.
  pbpAnnounce(note ? message + " " + note : message);
}

// Use the same bounded prose sample for script choice and minority checks.
// A code example can be in an entirely different language from its explanation.
function pbpReaderLangSample(text) {
  const sample = String(text || "").slice(0, 4000);
  if (!/[`~<]/.test(sample)) return sample;
  const fenced = _pbpFenceTracker();
  return sample.split("\n").filter((line) => !fenced(line)).join("\n")
    .replace(/<pre\b[^>]*>[\s\S]*?<\/pre>|<code\b[^>]*>[\s\S]*?<\/code>|(`+)[\s\S]*?\1/gi, " ");
}

function detectArticleLang(text) {
  return pbpReaderScript(pbpReaderLangSample(text), "");
}

function pbpReaderScript(s, declared) {
  const kana = (s.match(/[\p{Script=Hiragana}\p{Script=Katakana}]/gu) || []).length;
  const hangul = (s.match(/\p{Script=Hangul}/gu) || []).length;
  if (kana || hangul) {
    // A borrowed name must not switch every Han glyph or suppress Translate.
    // Reuse the one-tenth minority rule within CJK. A matching declaration
    // also protects Japanese titles made almost entirely of kanji.
    const han = (s.match(/\p{Script=Han}/gu) || []).length;
    const lang = hangul > kana ? "ko" : "ja";
    if (Math.max(kana, hangul) * 10 >= han + kana + hangul || declared.split("-")[0].toLowerCase() === lang) return lang;
  }
  if (/[一-鿿]/.test(s)) {                          // Han → Simplified vs Traditional
    const simp = (s.match(/[国对见图书龙东车马门话语说题际还买卖产权观难应当么这样实现单关闭过]/g) || []).length;
    const trad = (s.match(/[國對見圖書龍東車馬門話語說題際還買賣產權觀難應當麼這樣實現單關閉過]/g) || []).length;
    if (trad > simp) return "zh-Hant";
    if (simp > trad) return "zh-Hans";
    return ""; // ambiguous → default (TC-first) stack handles it
  }
  // D9-3: Arabic / Hebrew script blocks (escaped code points, not literal RTL
  // characters, to avoid embedding bidi source in this file). Codes double as
  // the RTL signal below (renderedView.dir), unlike the LTR branches above.
  if (/[\u0600-\u06FF]/.test(s)) return "ar"; // Arabic
  if (/[\u0590-\u05FF]/.test(s)) return "he"; // Hebrew
  return ""; // Latin / Cyrillic → default stack's Latin head
}

// The lang a Latin / Cyrillic article gets, which glyphs cannot tell apart:
// the source page's own declared language (Defuddle's metadata, else its
// <html lang>), sanitized to a plain BCP 47 tag. With none, "und" -- never
// the UI language it would otherwise inherit, which made a screen reader
// speak an English article with a Chinese voice. Han text with no clear
// Simplified / Traditional majority keeps inheriting (detectArticleLang's
// "ambiguous → default stack" branch).
function pbpReaderFallbackLang(text, declared) {
  const tag = pbpReaderDeclaredLang(declared);
  if (tag) return tag;
  if (/[一-鿿]/.test(String(text || "").slice(0, 4000))) return "";
  return "und";
}

// A plain BCP 47 tag from the source page's declaration, or "".
function pbpReaderDeclaredLang(declared) {
  const tag = String(declared || "").trim().replace(/_/g, "-");
  if (!/^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i.test(tag)) return "";
  if (/^(?:und|zxx|mul|mis)(?:-|$)/i.test(tag)) return "";
  return tag;
}

// The article's lang. Glyphs decide when they can (they pick the CJK font
// and the RTL direction), with one exception: a page that DECLARES another
// language and carries the detected script only as a minority -- an English
// article quoting a Chinese or Arabic phrase -- is that declared language.
// Tagging it by the quote made a screen reader voice the whole English text
// in Chinese, and flipped the whole page right-to-left for one Arabic line.
// "Minority" = under a tenth of the sampled text, counted in word-sized units:
// a Latin / Cyrillic / Arabic / Hebrew word, or one CJK character (which
// carries about a word -- counting letters instead made a bilingual article
// look like an English one with a few Chinese words). A CJK declaration never
// overrides the detector (it picks Simplified vs Traditional glyphs better
// than a site-wide template tag). A matching ja/ko hint can corroborate
// sparse kana or Hangul in a Han-heavy passage (pbpReaderScript).
// Glyphs can only say "Arabic script" / "Hebrew script": the detector answers
// "ar" / "he" for a Persian, Urdu or Yiddish page too. A page declaring a
// language of the SAME script keeps its own tag (2026-10-19 reader critique:
// a lang="fa" page was read and voiced as Arabic). All of these are RTL.
const PBP_READER_SAME_SCRIPT_LANGS = {
  ar: ["ar", "fa", "ur", "ps", "ckb", "ku", "sd", "ug"],
  he: ["he", "yi"],
};
// Which counts the stats line shows (2026-10-19 reader critique: a Chinese
// article read "12 words · 3,400 chars", the stray Latin words of its code and
// names counted beside the characters it is written in). The unit carrying
// the text, by reading time (readingStats' 200 words / 350 chars a minute);
// both only when the minority carries at least a quarter of it.
function pbpReaderStatUnits(stats) {
  const w = (stats && stats.words) || 0, c = (stats && stats.cjkChars) || 0;
  const wt = w / 200, ct = c / 350;
  if (!ct) return ["words"];
  if (!wt) return ["cjk"];
  const minority = Math.min(wt, ct) / (wt + ct);
  if (minority >= 0.25) return ["words", "cjk"];
  return ct > wt ? ["cjk"] : ["words"];
}
function pbpReaderIsRtlLang(lang) {
  const base = String(lang || "").split("-")[0].toLowerCase();
  return PBP_READER_SAME_SCRIPT_LANGS.ar.includes(base) || PBP_READER_SAME_SCRIPT_LANGS.he.includes(base);
}
function pbpReaderArticleLang(text, declared) {
  const sample = pbpReaderLangSample(text);
  const tag = pbpReaderDeclaredLang(declared);
  const detected = pbpReaderScript(sample, tag);
  if (detected && tag && (PBP_READER_SAME_SCRIPT_LANGS[detected] || []).includes(tag.split("-")[0].toLowerCase())) return tag;
  if (detected && tag && !/^(zh|ja|ko)(-|$)/i.test(tag) && tag.split("-")[0].toLowerCase() !== detected.split("-")[0]) {
    const script = (sample.match(/[一-鿿぀-ゟ゠-ヿ가-힣]/g) || []).length
      + (sample.match(/[\u0590-\u05FF\u0600-\u06FF]+/g) || []).length;
    const latin = (sample.match(/[A-Za-zÀ-ɏЀ-ӿ]+/g) || []).length;
    if (script * 10 < script + latin) return tag;
  }
  return detected || pbpReaderFallbackLang(sample, declared);
}

// Monotonic article generation counter. renderArticleContent() captures it at
// call time and every deferred enhancer it schedules (hljs / Mermaid / KaTeX,
// all of them rAF- or promise-continuations that outlive the render call)
// re-checks it before touching the DOM, so a callback queued for article N can
// never write into article N+1's DOM. Nothing bumps it yet — the first render
// is the only render — so today every check trivially matches and the guards
// are inert; the in-place replacement path bumps it.
let _articleRevision = 0;
// Dispose handle for the scroll-spy belonging to the CURRENT article. Lives at
// module scope beside setupScrollSpy() itself; the render pipeline inside the
// IIFE calls the stored dispose before installing a new spy, so observers and
// the scroll listener can't accumulate across rebuilds.
let _scrollSpyDispose = null;

// Lazy-load the vendored highlight.js (~122KB) on demand: only articles that actually
// contain code blocks pay its parse/compile cost, and never on the blocking first-paint
// path. Cached so concurrent callers share one load; degrades to no-highlight on error.
let _hljsPromise = null;
function ensureHljs() {
  if (typeof hljs !== "undefined") return Promise.resolve();
  if (_hljsPromise) return _hljsPromise;
  _hljsPromise = new Promise((resolve) => {
    const s = document.createElement("script");
    s.src = "vendor/highlight.min.js";
    s.onload = () => resolve();
    s.onerror = () => resolve(); // degrade gracefully: page works without highlighting
    document.head.appendChild(s);
  });
  return _hljsPromise;
}

// Lazy-load KaTeX (JS + auto-render + CSS) only for math-bearing content (e.g. arXiv),
// so non-math previews never pay the ~270KB cost and currency "$" on other pages is
// never touched. CSS is injected here too so the lean first-paint isn't burdened.
let _katexPromise = null;
function ensureKatex() {
  if (typeof renderMathInElement !== "undefined") return Promise.resolve();
  if (_katexPromise) return _katexPromise;
  _katexPromise = new Promise((resolve) => {
    const css = document.createElement("link");
    css.rel = "stylesheet"; css.href = "vendor/katex/katex.min.css";
    document.head.appendChild(css);
    const s = document.createElement("script");
    s.src = "vendor/katex/katex.min.js";
    s.onload = () => {
      const a = document.createElement("script");
      a.src = "vendor/katex/auto-render.min.js";
      a.onload = () => resolve();
      a.onerror = () => resolve();
      document.head.appendChild(a);
    };
    s.onerror = () => resolve(); // degrade gracefully: math stays as $...$ source
    document.head.appendChild(s);
  });
  return _katexPromise;
}

// Fills #preview-url with "host + rest", the rail's one-line link back to the
// source page. Top-level (not inline in the render path) because BOTH shells
// need it: the fully-rendered article and the pending/error shell, which
// returns long before the render path runs and used to leave the link at its
// markup default href="#" with no text at all. One copy only -- the IDN /
// percent-encoding handling below is easy to let drift into two.
//
// Built via DOM API (textContent/createElement), never innerHTML, since `url`
// is page-supplied data (sanitize discipline). Non-absolute/unparsable URLs
// (no scheme, "about:", etc.) fall back to plain text.
function fillPreviewUrl(url, fallbackLabel) {
  const urlEl = document.getElementById("preview-url");
  if (!urlEl) return;
  if (typeof pbpIsLocalDocUrl === "function" && pbpIsLocalDocUrl(url)) {
    urlEl.removeAttribute("href");
    urlEl.removeAttribute("target");
    const label = fallbackLabel || (typeof t === "function" ? t("mdOcrLocalDocBadge") : "Local OCR");
    urlEl.textContent = label;
    urlEl.title = label;
    return;
  }
  urlEl.target = "_blank";
  urlEl.href = url || "#";
  urlEl.textContent = "";
  if (!url) { urlEl.removeAttribute("title"); return; }
  urlEl.title = url;
  // Split hostname (bold) from the rest so a long path/query still reads
  // as "example.com/…" once .preview-url's single-line ellipsis clips it.
  // Locate the parsed hostname in the ORIGINAL `url` string, not `u.href`
  // (the normalized form punycode-encodes IDN hosts and percent-encodes
  // the path) -- so the display keeps the user's original Unicode/encoding.
  // Anything before the match (scheme, userinfo, etc.) is intentionally
  // dropped; `title` already carries the full URL.
  let host = "", rest = "";
  try {
    const u = new URL(url);
    const idx = u.hostname ? url.indexOf(u.hostname) : -1;
    if (idx < 0) throw new Error("hostname not found in raw url");
    host = u.hostname;
    rest = url.slice(idx + u.hostname.length);
  } catch (_) { /* swallow-ok: untrusted or relative URL string fails URL parse cleanly */ 
    host = "";
  }
  if (host) {
    const hostSpan = document.createElement("span");
    hostSpan.className = "url-host";
    hostSpan.textContent = host;
    urlEl.appendChild(hostSpan);
    urlEl.appendChild(document.createTextNode(rest));
  } else {
    urlEl.textContent = url;
  }
}

// ============================================================
// Measured-height fold animation, shared by the rail accordion and the skim
// layer (md-skim.js loads after this file; it calls at runtime only).
// setFolded(v) must toggle ONLY the hiding class. Both endpoints are MEASURED
// from the real start/end states -- computing the collapsed target from
// head-height + paddings drifted from the truth (the head's own margins were
// missing), which snapped the box ~20px taller the instant the class landed.
// During the tween the content stays visible and is clipped away; the hiding
// class is applied on finish. Returns the Animation (pass it back as `prev`
// so a rapid reversal cancels it and resumes from the painted frame), or
// null when it fell back to an instant toggle (not motion-ready, reduced
// motion, display:none subtree, or animate=false).
// ============================================================
function pbpFoldHeightAnimate(el, next, setFolded, prev, animate) {
  const reduceMotion = pbpPrefersReducedMotion();
  const canAnimate = !!animate && !!el.animate
    && document.documentElement.classList.contains("motion-ready")
    && el.isConnected && el.getClientRects().length > 0
    && !reduceMotion;

  if (!canAnimate) {
    if (prev) prev.cancel();
    setFolded(next);
    el.style.removeProperty("height");
    el.style.removeProperty("overflow");
    return null;
  }

  // Capture the currently painted height before cancelling so a rapid
  // reversal continues from the interrupted frame instead of jumping.
  const currentHeight = el.getBoundingClientRect().height;
  if (prev) prev.cancel();

  el.style.removeProperty("height");
  setFolded(next);
  const endHeight = el.offsetHeight; // real end state, margins and all
  setFolded(false);                  // content visible while the height tweens
  el.style.height = currentHeight + "px";
  el.style.overflow = "clip";

  const cs = getComputedStyle(el);
  // Same fold language as the options/library disclosures: expand at
  // --motion-collapse, collapse at the shorter --motion-collapse-out, both
  // ease-out (the old ease-in-out sat still for its first ~60ms, then jumped).
  // The literals are last-resort fallbacks only: if one is ever the value in
  // use, the token has gone missing from md-preview.css's :root.
  const duration = next
    ? parseFloat(cs.getPropertyValue("--motion-collapse-out")) || 160
    : parseFloat(cs.getPropertyValue("--motion-collapse")) || 200;
  const easing = cs.getPropertyValue("--ease-out").trim() || "cubic-bezier(0.23, 1, 0.32, 1)";
  const animation = el.animate(
    [{ height: currentHeight + "px" }, { height: endHeight + "px" }],
    { duration, easing }
  );
  animation.onfinish = () => {
    setFolded(next);
    el.style.removeProperty("height");
    el.style.removeProperty("overflow");
  };
  return animation;
}

// ============================================================
// Rail accordion (spec: docs/superpowers/specs/2026-07-04-md-preview-hl-
// notebook-rail-design.md). pbpRailCollapseState is PURE (no DOM/chrome).
// pbpRailCollapsible touches DOM + chrome.storage.local, but only inside
// functions invoked at call time -- defining it here has no side effect.
// tests/md-ai-tests.html loads this whole file on file:// (the boot IIFE
// above early-returns without chrome), so both are directly unit-testable.
// ============================================================
const PBP_RAIL_STORAGE_KEY = "pbp_rail_collapse";

// Merge stored collapse-state against a defaults map: only defaults' own
// keys are read (unknown keys in stored are dropped), a missing/non-boolean
// value for a key falls back to defaults, and a non-object/null stored
// value yields defaults untouched. `defaults` may carry 1 key (a single
// section's own call) or all 5 (tests, or a hypothetical bulk read).
function pbpRailCollapseState(stored, defaults) {
  const out = {};
  const src = (stored && typeof stored === "object") ? stored : {};
  for (const k of Object.keys(defaults || {})) {
    out[k] = typeof src[k] === "boolean" ? src[k] : !!defaults[k];
  }
  return out;
}

// Read-modify-write a single key into the shared storage object so one
// section's toggle never clobbers another's remembered state. Best-effort:
// any failure (including no chrome.storage at all) degrades silently.
//
// The RMW is serialized through a page-local queue: two toggles landing inside
// one storage round trip would both read the same `cur` and the later write
// would drop the earlier section's new state. Deliberately NOT an onChanged
// merge -- that would put a cross-window protocol behind a single interface
// preference, which is well past what this best-effort store is for.
let _pbpRailQ = Promise.resolve();
function _pbpRailPersist(key, collapsed) {
  if (typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) return;
  // The catch sits at the tail so the chain is always handed on in a resolved
  // state: one failed write must not poison every later toggle.
  _pbpRailQ = _pbpRailQ.then(async () => {
    const r = await chrome.storage.local.get(PBP_RAIL_STORAGE_KEY);
    const cur = (r && typeof r[PBP_RAIL_STORAGE_KEY] === "object" && r[PBP_RAIL_STORAGE_KEY]) || {};
    const next = Object.assign({}, cur, { [key]: collapsed });
    await chrome.storage.local.set({ [PBP_RAIL_STORAGE_KEY]: next });
  }).catch(() => { /* swallow-ok: advisory local UI state/preference persistence degrades without interrupting reader */ });
}

// Installs a collapsible header on sectionEl. opts: {label: string|Element,
// count?: () => string|null, defaultCollapsed: boolean}.
//
// opts.count is read ONCE here to seed the header badge span (class
// .rail-sec-count). It is NOT re-polled by this engine -- a section whose
// count changes over its lifetime (the hl notebook) keeps the badge live by
// writing .rail-sec-count.textContent itself on each re-render (Task 3),
// exactly as md-translate.js writes .rail-sec-progress for the tr mini-count.
//
// HEADLESS MODE: when opts.label is an Element that is sectionEl's ONLY
// child, there is no separate content to hide (ask-section's sole content
// IS its entry button, whose aria-expanded/aria-controls already correctly
// describe "is the thing I control -- #ask-panel -- visible", which for a
// one-row section already means exactly the same thing as "is this section
// expanded"). In that case pbpRailCollapsible does NOT touch the element's
// classes/attributes at all -- any DOM change here would either duplicate
// or fight that pre-existing, already-correct wiring. It only returns the
// storage-backed expand/collapse/isCollapsed trio (collapse()/persisted
// expand() DO write pbp_rail_collapse for interface conformance, but have
// no visible effect since there is nothing to show/hide).
//
// NORMAL MODE (Export/TOC/tr/hl): opts.label is a plain string or a plain
// non-interactive label element. A new <button class="rail-sec-head">
// replaces it in place (same text, optional data-i18n carried over so live
// language switches keep working, optional count badge, a CSS-triangle
// indicator, an always-present-but-empty mini-progress slot, and
// aria-expanded/aria-controls pointing at sectionEl's own id -- assigned
// one if it doesn't have one). Collapsing toggles sectionEl.classList
// "rail-collapsed"; CSS preserves the toggle (or its action toolbar) and hides
// every OTHER direct child, so anything appended to sectionEl LATER (a
// progress span, the view-toggle wrap, a usage line) is automatically
// covered without pbpRailCollapsible tracking a separate content-wrapper
// reference.
function pbpRailCollapsible(sectionEl, key, opts) {
  opts = opts || {};
  const headless = opts.label instanceof Element
    && sectionEl.children.length === 1
    && sectionEl.children[0] === opts.label;
  let collapsed = !!opts.defaultCollapsed;
  let headBtn = null;
  let railAnimation = null;
  // Set true by a user click or an explicit expand()/collapse() call (e.g. Task 2's
  // cache-restore auto-expand). Once true, the async storage catch-up below never
  // applies its correction -- otherwise a toggle landing between install and the
  // chrome.storage.local.get() resolving gets silently reverted by a stale read.
  let overridden = false;

  function applyDom(next, animate) {
    if (headBtn) headBtn.setAttribute("aria-expanded", next ? "false" : "true");
    railAnimation = pbpFoldHeightAnimate(
      sectionEl,
      next,
      (v) => sectionEl.classList.toggle("rail-collapsed", v),
      railAnimation,
      !!animate && !!headBtn
    );
  }

  function setState(next, persist, animate) {
    const changed = next !== collapsed;
    collapsed = next;
    if (!headless) applyDom(next, changed && animate);
    if (persist) _pbpRailPersist(key, next);
  }

  if (!headless) {
    const existingLabelEl = (opts.label instanceof Element) ? opts.label : null;
    const labelText = existingLabelEl ? existingLabelEl.textContent : String(opts.label || "");
    const dataI18n = (existingLabelEl && existingLabelEl.getAttribute)
      ? existingLabelEl.getAttribute("data-i18n") : null;

    headBtn = document.createElement("button");
    headBtn.type = "button";
    headBtn.className = "rail-sec-head";

    const tri = document.createElement("span");
    tri.className = "rail-sec-tri";
    tri.setAttribute("aria-hidden", "true");
    headBtn.appendChild(tri);

    const labelSpan = document.createElement("span");
    labelSpan.className = "rail-sec-label";
    labelSpan.textContent = labelText;
    if (dataI18n) labelSpan.setAttribute("data-i18n", dataI18n);
    headBtn.appendChild(labelSpan);

    if (typeof opts.count === "function") {
      const c = opts.count();
      if (c != null) {
        const countSpan = document.createElement("span");
        countSpan.className = "rail-sec-count";
        countSpan.textContent = c;
        headBtn.appendChild(countSpan);
      }
    }

    const prog = document.createElement("span");
    prog.className = "rail-sec-progress";
    headBtn.appendChild(prog);

    if (!sectionEl.id) sectionEl.id = "rail-sec-" + key;
    headBtn.setAttribute("aria-controls", sectionEl.id);

    if (existingLabelEl) existingLabelEl.replaceWith(headBtn);
    else sectionEl.insertBefore(headBtn, sectionEl.firstChild);

    headBtn.addEventListener("click", () => { overridden = true; setState(!collapsed, true, true); });

    // Apply the default SYNCHRONOUSLY, before the async storage read below.
    // chrome.storage.local.get() is a real IPC round-trip in the extension
    // (not a same-tick resolved promise) -- without this, every collapsed-
    // by-default section (Export, tr) would render fully expanded for at
    // least one frame then visibly snap shut once the promise resolves.
    // `collapsed` already equals `!!opts.defaultCollapsed` at this point
    // (see its declaration above), so this paints the common case (no
    // stored override, or an override that matches the default) with zero
    // flash; only a genuinely different stored value causes the async
    // branch below to fix it up with one visible re-toggle.
    applyDom(collapsed, false);
  }

  if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
    chrome.storage.local.get(PBP_RAIL_STORAGE_KEY).then((r) => {
      if (overridden) return; // a click or expand()/collapse() already set the authoritative state -- don't fight it
      const merged = pbpRailCollapseState(r && r[PBP_RAIL_STORAGE_KEY], { [key]: !!opts.defaultCollapsed });
      if (merged[key] !== collapsed) setState(merged[key], false, true);
    }).catch(() => { /* swallow-ok: advisory local UI state/preference persistence degrades without interrupting reader */ });
  }

  return {
    expand(temp) { overridden = true; setState(false, !temp, true); },
    collapse() { overridden = true; setState(true, true, true); },
    isCollapsed() { return collapsed; },
  };
}

// ============================================================
// Color scheme (spec: docs/superpowers/specs/2026-07-04-md-preview-color-
// scheme-design.md). optTheme ("dark"|"light"|"auto") forces the preview
// page's color-scheme, overriding the CSS default of following the
// system (:root { color-scheme: light dark } + light-dark() tokens in
// md-preview.css). The two hljs <link>s' media attribute is the one
// thing light-dark() cannot drive (their media query targets the OS's
// prefers-color-scheme, not the page's color-scheme property) -- a
// forced mode rewrites it directly: the "off" sheet gets media="not all"
// (never matches, but the stylesheet stays in the DOM so nothing else
// has to change) and the wanted one gets media="all". "auto" restores
// the literal media strings md-preview.html ships with.
// pbpResolveColorScheme is PURE (no DOM/chrome) -- unit-tested in
// tests/md-ai-tests.html. md-preview-theme-early.js carries its own tiny
// copy of this same pair (it must run standalone, before this deferred
// file loads) -- see that file's header comment.
// ============================================================
// Must mirror the literal media attributes on the two hljs <link>s in
// md-preview.html (lines 8-9) -- "auto" mode restores exactly these.
const PBP_HLJS_AUTO_LIGHT_MEDIA = "(prefers-color-scheme: light)";
const PBP_HLJS_AUTO_DARK_MEDIA = "(prefers-color-scheme: dark)";

function pbpResolveColorScheme(mode) {
  if (mode === "dark") return { colorScheme: "dark", lightMedia: "not all", darkMedia: "all" };
  if (mode === "light") return { colorScheme: "light", lightMedia: "all", darkMedia: "not all" };
  return { colorScheme: "", lightMedia: PBP_HLJS_AUTO_LIGHT_MEDIA, darkMedia: PBP_HLJS_AUTO_DARK_MEDIA };
}

function pbpApplyColorScheme(mode) {
  try {
    const r = pbpResolveColorScheme(mode);
    document.documentElement.style.colorScheme = r.colorScheme;
    const lightLink = document.getElementById("hljs-light-link");
    const darkLink = document.getElementById("hljs-dark-link");
    if (lightLink) lightLink.media = r.lightMedia;
    if (darkLink) darkLink.media = r.darkMedia;
  } catch (_) { /* swallow-ok: advisory local UI state/preference persistence degrades without interrupting reader */  /* degrade: leave the system-following CSS default in place */ }
}

// Reader light/dark model (theme model 2026-08-25): the per-device override
// from the "Aa" panel (pbp_color_scheme, chrome.storage.local, same family
// as the typography tiers) > the "open video pages in dark" setting
// (mdVideoDarkScheme, video-mode only) > the global optTheme. Pure --
// md-preview-theme-early.js carries a verbatim twin (its video term comes
// from the opener's video=1 URL mark and the md-preview-video-dark mirror,
// this one from the body class and the authoritative read), same contract
// as pbpResolveColorScheme. Change one side, change the other. Until the
// payload decides video-mode, this side reads the same video=1 mark
// (_pbpScheme.videoHint), so the authoritative read cannot undo the early
// script's dark first frame and flip back once the body class lands.
function pbpResolveReaderScheme(input) {
  const s = input || {};
  const override = s.override === "light" || s.override === "dark" ? s.override : "auto";
  if (override !== "auto") return override;
  if (s.videoMode && s.videoDark) return "dark";
  return s.optTheme === "light" || s.optTheme === "dark" ? s.optTheme : "auto";
}

function pbpResolveReaderChrome(presetKey, follow) {
  return follow !== false && presetKey === "platinum" ? "platinum" : "";
}

function pbpApplyReaderChrome(chromeTheme) {
  if (typeof document === "undefined") return;
  const ds = document.documentElement?.dataset;
  if (!ds) return;
  if (chromeTheme) {
    if (ds.readerTheme !== chromeTheme) ds.readerTheme = chromeTheme;
  } else if ("readerTheme" in ds) {
    delete ds.readerTheme;
  }
}

const _pbpScheme = {
  optTheme: "auto", override: "auto", videoDark: false,
  presetKey: "", follow: true,
  applied: null, appliedChrome: null,
  // The opener's video=1 mark, standing in for body.video-mode until the
  // payload has been judged (pbpReaderSchemeVideoSettled clears it).
  videoHint: /(?:^|[?&])video=1(?:&|$)/.test(location.search)
};
// Stored override values are normalised on the way in (a stale or foreign
// value must never leave the "Aa" segment with no pressed button).
function pbpReaderSchemeNorm(v) { return v === "light" || v === "dark" ? v : "auto"; }
function pbpReaderSchemeApply() {
  const mode = pbpResolveReaderScheme({
    optTheme: _pbpScheme.optTheme, override: _pbpScheme.override,
    videoMode: document.body.classList.contains("video-mode") || _pbpScheme.videoHint, videoDark: _pbpScheme.videoDark
  });
  const chromeTheme = pbpResolveReaderChrome(_pbpScheme.presetKey, _pbpScheme.follow);
  if (chromeTheme !== _pbpScheme.appliedChrome) {
    _pbpScheme.appliedChrome = chromeTheme;
    pbpApplyReaderChrome(chromeTheme);
  }
  if (mode === _pbpScheme.applied) return; // body-class observer fires on every class flip
  _pbpScheme.applied = mode;
  pbpApplyColorScheme(mode);
  // Mermaid renders to a data-URI <img>, so no CSS can restyle it -- the
  // figures have to be re-rendered in the new theme. Hooked HERE rather than
  // in md-mermaid.js's own listener because this is the ONE funnel all three
  // scheme inputs pass through (the "Aa" override, the video-mode dark
  // default, global optTheme), and because pbpMermaidIsDark reads the
  // colorScheme this line just wrote. typeof guard: the file:// test page
  // loads md-preview.js without md-mermaid.js.
  if (typeof pbpMermaidRetheme === "function") pbpMermaidRetheme(document).catch(() => { /* swallow-ok: Mermaid render or retheme failure keeps existing fence or prior SVG */ });
}
// The payload has been judged: from here on body.video-mode alone says
// whether this is a video page. Called at every point that decides it, after
// the class (if any) is added, so a page the URL marked but the payload did
// not confirm falls back to the global theme.
function pbpReaderSchemeVideoSettled() {
  if (!_pbpScheme.videoHint) return;
  _pbpScheme.videoHint = false;
  pbpReaderSchemeApply();
}
// md-reader.js's "Aa" panel edits the override through these two hooks
// (exposed on window: that script loads later and must not depend on load
// order). Persists the per-device value plus its pre-paint mirror.
window.pbpReaderSchemeGet = function () { return _pbpScheme.override; };
window.pbpReaderSchemeSet = function (mode) {
  _pbpScheme.override = mode === "light" || mode === "dark" ? mode : "auto";
  try { localStorage.setItem("md-preview-scheme", _pbpScheme.override); } catch (_) { /* swallow-ok: localStorage FOUC mirror unavailable in restricted contexts */ }
  try { chrome.storage.local.set({ pbp_color_scheme: _pbpScheme.override }).catch(() => { /* swallow-ok: localStorage FOUC mirror unavailable in restricted contexts */ }); } catch (_) { /* swallow-ok: localStorage FOUC mirror unavailable in restricted contexts */ }
  pbpReaderSchemeApply();
};

// K156: the rail's only general settings entry point. A named top-level
// function (declared outside the async IIFE below, like
// pbpRailCollapseState/pbpRailCollapsible above it), matching this file's own
// convention for keeping anything a future test might want to reach outside
// the IIFE's file://-safe bailout. Idempotency guard matches the
// rail-bottom-row family's own precedent (_pbpKbdHelpInit/_pbpZenInit/
// _pbpTypoInit, md-reader.js) -- a second call must not double-bind the
// click listener; that family has no runtime mount test of its own either
// (tests/ui-contract-tests.mjs's static source/markup assertions are the
// established bar for this control family -- see the ones added for this
// button alongside it).
let _pbpRailSettingsInited = false;
function pbpRailSettingsBtnInit() {
  if (_pbpRailSettingsInited) return;
  _pbpRailSettingsInited = true;
  const btn = document.getElementById("rail-settings-btn");
  if (btn) btn.addEventListener("click", () => pbpOpenOptionsTab("reader"));
}

let _pbpCurrentReaderUrl = "";
let _pbpRetryLocalSource = null;
let _pbpCurrentReaderOcrEngine = "";
let _pbpCurrentReaderOcrPurpose = "";
let _pbpRailHistoryInited = false;
let _pbpRailHistoryPopEl = null;

function _pbpReaderHistoryMetaText(item) {
  const host = typeof pbpReaderHistoryHost === "function" ? pbpReaderHistoryHost(item) : "";
  const stamp = typeof pbpReaderHistoryFormatTime === "function" ? pbpReaderHistoryFormatTime(item && item.openedAt) : "";
  return [host, stamp].filter(Boolean).join(" · ");
}

function _pbpReaderHistoryErrText(res) {
  if (res && res.reason === "permission_denied" && res.host) return t("aiErrorHostPermission", res.host);
  return t("readerHistoryOpenFailed");
}

function _pbpBuildReaderHistoryRow(item, { isCurrent = false, onOpen, onRemove }) {
  const row = document.createElement("div");
  row.className = "rh-item";
  row.setAttribute("role", "listitem");
  if (isCurrent) row.dataset.current = "1";

  const openBtn = document.createElement("button");
  openBtn.type = "button";
  openBtn.className = "rh-open";
  openBtn.title = item.url || "";
  if (isCurrent) openBtn.setAttribute("aria-current", "true");

  const titleEl = document.createElement("span");
  titleEl.className = "rh-item-title";
  titleEl.dir = "auto";
  titleEl.textContent = item.title || item.url || t("mdPreviewUntitled");
  openBtn.appendChild(titleEl);

  const metaText = _pbpReaderHistoryMetaText(item);
  if (metaText) {
    const metaEl = document.createElement("span");
    metaEl.className = "rh-meta";
    metaEl.textContent = metaText;
    openBtn.appendChild(metaEl);
  }
  openBtn.addEventListener("click", () => onOpen(item, openBtn));

  const rmBtn = document.createElement("button");
  rmBtn.type = "button";
  rmBtn.className = "action-btn icon-only rh-remove";
  rmBtn.innerHTML = PBP_ICONS.cross;
  const rmLabel = t("readerHistoryRemoveItem", item.title || pbpReaderHistoryHost(item) || item.url || "");
  rmBtn.title = t("readerHistoryRemove");
  rmBtn.setAttribute("aria-label", rmLabel);
  rmBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    onRemove(item, rmBtn);
  });

  row.appendChild(openBtn);
  row.appendChild(rmBtn);
  return row;
}

function renderHistoryEmptyState(initialItems, currentKey, opts) {
  _pbpClearPreZen();
  const view = document.getElementById("rendered-view");
  document.body.classList.add("md-empty");
  if (!view) return;
  view.removeAttribute("aria-busy");

  function draw(items) {
    if (!Array.isArray(items) || items.length === 0) {
      renderEmptyState(t("mdPreviewEmpty"), "mdPreviewClose");
      return;
    }
    const matched = currentKey ? items.find((row) => row && row.lastKey === currentKey) : null;
    const rest = matched ? items.filter((row) => row !== matched) : items;

    const wrap = document.createElement("div");
    wrap.className = "empty-state es-history";
    wrap.setAttribute("role", "status");

    const lead = document.createElement("p");
    lead.className = "rh-empty-lead";
    lead.textContent = matched ? t("readerHistoryExpiredLead") : t("mdPreviewEmpty");
    wrap.appendChild(lead);

    const errBar = document.createElement("div");
    errBar.className = "msg-bar error";
    errBar.setAttribute("role", "alert");
    errBar.hidden = true;
    wrap.appendChild(errBar);

    const showErr = (res) => {
      errBar.textContent = _pbpReaderHistoryErrText(res);
      errBar.hidden = false;
    };

    let busy = false;
    const triggerReopen = async (targetItem) => {
      if (busy || typeof pbpOpenReaderFromHistory !== "function") return;
      busy = true;
      errBar.hidden = true;
      try {
        const reopenOpts = { reuseCurrentTab: true, currentKey };
        if (opts && typeof opts.navigate === "function") reopenOpts.navigate = opts.navigate;
        const res = await pbpOpenReaderFromHistory(targetItem, reopenOpts);
        if (!res || !res.ok) showErr(res);
      } finally {
        busy = false;
      }
    };

    if (matched) {
      const card = document.createElement("div");
      card.className = "rh-match";
      const mTitle = document.createElement("div");
      mTitle.className = "rh-item-title";
      mTitle.dir = "auto";
      mTitle.textContent = matched.title || matched.url || t("mdPreviewUntitled");
      card.appendChild(mTitle);
      const mMetaText = _pbpReaderHistoryMetaText(matched);
      if (mMetaText) {
        const mMeta = document.createElement("div");
        mMeta.className = "rh-meta";
        mMeta.textContent = mMetaText;
        card.appendChild(mMeta);
      }
      const mActions = document.createElement("div");
      mActions.className = "row";
      const reopenBtn = document.createElement("button");
      reopenBtn.type = "button";
      reopenBtn.className = "action-btn es-primary";
      reopenBtn.textContent = t("readerHistoryReopen");
      reopenBtn.addEventListener("click", () => triggerReopen(matched));
      mActions.appendChild(reopenBtn);

      const safeHref = pbpOriginalOpenHref(matched.url);
      if (safeHref) {
        const openOrig = document.createElement("a");
        openOrig.className = "action-btn es-quiet";
        openOrig.href = safeHref;
        openOrig.target = "_blank";
        openOrig.rel = "noopener noreferrer";
        openOrig.innerHTML = (typeof PBP_ICONS !== "undefined" && PBP_ICONS.extOpen) || "";
        const lab = document.createElement("span");
        lab.textContent = t("libraryOpenOriginal");
        openOrig.appendChild(lab);
        mActions.appendChild(openOrig);
      }
      card.appendChild(mActions);
      wrap.appendChild(card);
    }

    if (rest.length > 0) {
      const head = document.createElement("div");
      head.className = "panel-head";
      const h2 = document.createElement("h2");
      h2.className = "rh-title";
      h2.textContent = t("readerHistoryTitle");
      head.appendChild(h2);
      const clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.className = "action-btn rh-clear-btn";
      clearBtn.textContent = t("readerHistoryClear");
      clearBtn.addEventListener("click", async () => {
        if (typeof pbpReaderHistoryClear === "function") await pbpReaderHistoryClear();
        draw([]);
      });
      head.appendChild(clearBtn);
      wrap.appendChild(head);

      const listEl = document.createElement("div");
      listEl.className = "rh-list";
      listEl.setAttribute("role", "list");
      rest.forEach((item) => {
        listEl.appendChild(_pbpBuildReaderHistoryRow(item, {
          isCurrent: false,
          onOpen: (targetItem) => triggerReopen(targetItem),
          onRemove: async (targetItem) => {
            const next = typeof pbpReaderHistoryRemove === "function"
              ? await pbpReaderHistoryRemove(targetItem.url)
              : [];
            draw(next);
          },
        }));
      });
      wrap.appendChild(listEl);
    }

    const foot = document.createElement("div");
    foot.className = "row";
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "action-btn es-quiet";
    closeBtn.textContent = t("mdPreviewClose");
    closeBtn.addEventListener("click", () => window.close());
    foot.appendChild(closeBtn);
    _pbpReaderAddEmptyOcrEntry(wrap, foot);
    if (rest.length === 0) {
      const clearOnlyBtn = document.createElement("button");
      clearOnlyBtn.type = "button";
      clearOnlyBtn.className = "action-btn es-quiet";
      clearOnlyBtn.textContent = t("readerHistoryClear");
      clearOnlyBtn.addEventListener("click", async () => {
        if (typeof pbpReaderHistoryClear === "function") await pbpReaderHistoryClear();
        draw([]);
      });
      foot.appendChild(clearOnlyBtn);
    }
    wrap.appendChild(foot);

    view.replaceChildren(wrap);
  }

  draw(initialItems);
}

function _pbpRailHistoryEnsurePop(anchorBtn) {
  if (_pbpRailHistoryPopEl) return _pbpRailHistoryPopEl;
  const pop = document.createElement("div");
  pop.id = "rail-history-pop";
  pop.className = "pop-panel";
  pop.setAttribute("popover", "auto");
  pop.setAttribute("role", "dialog");
  pop.setAttribute("aria-label", t("readerHistoryTitle"));
  pbpBindReaderHistoryDismiss(pop, anchorBtn);
  let repositionRaf = 0;
  const scheduleReposition = (hideIfOffscreen) => {
    if (repositionRaf || !pop.matches(":popover-open")) return;
    repositionRaf = requestAnimationFrame(() => {
      repositionRaf = 0;
      if (!pop.matches(":popover-open")) return;
      if (hideIfOffscreen && anchorBtn) {
        const rail = document.getElementById("rail");
        const br = anchorBtn.getBoundingClientRect();
        const rr = rail && rail.getBoundingClientRect();
        const outOfRail = rr && (rr.width > 0 || rr.height > 0)
          && (br.bottom <= rr.top || br.top >= rr.bottom || br.right <= rr.left || br.left >= rr.right);
        if (!anchorBtn.isConnected || outOfRail || br.bottom <= 0 || br.top >= window.innerHeight) {
          try { pop.hidePopover(); } catch (_) { /* swallow-ok: popover may already be closed */ }
          return;
        }
      }
      _pbpRailHistoryPosition(pop, anchorBtn);
    });
  };
  const onScroll = (e) => {
    if (e && e.target && pop.contains(e.target)) return;
    scheduleReposition(true);
  };
  const onResize = () => scheduleReposition(false);
  pop.addEventListener("toggle", (e) => {
    const open = e.newState === "open";
    if (anchorBtn) anchorBtn.setAttribute("aria-expanded", open ? "true" : "false");
    if (open) {
      window.addEventListener("scroll", onScroll, { capture: true, passive: true });
      window.addEventListener("resize", onResize, { passive: true });
    } else {
      if (repositionRaf) { cancelAnimationFrame(repositionRaf); repositionRaf = 0; }
      window.removeEventListener("scroll", onScroll, { capture: true });
      window.removeEventListener("resize", onResize);
    }
  });
  document.body.appendChild(pop);
  _pbpRailHistoryPopEl = pop;
  return pop;
}

function _pbpRailHistoryPosition(pop, anchorBtn) {
  if (!pop || !anchorBtn) return;
  const rect = anchorBtn.getBoundingClientRect();
  pop.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - pop.offsetWidth - 8)) + "px";
  const top = rect.bottom + 8 + pop.offsetHeight <= window.innerHeight - 8
    ? rect.bottom + 8
    : Math.max(8, rect.top - pop.offsetHeight - 8);
  pop.style.top = Math.max(8, Math.min(top, window.innerHeight - pop.offsetHeight - 8)) + "px";
}

async function _pbpRailHistoryPopulate(pop, anchorBtn) {
  const items = typeof pbpReaderHistoryRead === "function" ? await pbpReaderHistoryRead() : [];
  const curKey = (() => {
    try { return new URLSearchParams(location.search).get("k") || ""; }
    catch (_) { /* swallow-ok: unavailable location search defaults to empty key */ return ""; }
  })();

  const head = document.createElement("div");
  head.className = "panel-head";
  const h2 = document.createElement("h2");
  h2.className = "rh-title";
  h2.textContent = t("readerHistoryTitle");
  head.appendChild(h2);

  const clearBtn = document.createElement("button");
  clearBtn.type = "button";
  clearBtn.className = "action-btn rh-clear-btn";
  clearBtn.textContent = t("readerHistoryClear");
  clearBtn.hidden = items.length === 0;
  clearBtn.addEventListener("click", async () => {
    if (typeof pbpReaderHistoryClear === "function") await pbpReaderHistoryClear();
    await _pbpRailHistoryPopulate(pop, anchorBtn);
    if (pop.matches(":popover-open")) _pbpRailHistoryPosition(pop, anchorBtn);
  });
  head.appendChild(clearBtn);

  const errBar = document.createElement("div");
  errBar.className = "msg-bar error";
  errBar.setAttribute("role", "alert");
  errBar.hidden = true;

  const frag = document.createDocumentFragment();
  frag.appendChild(head);
  frag.appendChild(errBar);

  if (items.length === 0) {
    const empty = document.createElement("p");
    empty.className = "rh-empty-msg";
    empty.textContent = t("readerHistoryEmpty");
    frag.appendChild(empty);
  } else {
    let busy = false;
    const listEl = document.createElement("div");
    listEl.className = "rh-list";
    listEl.setAttribute("role", "list");
    items.forEach((item) => {
      const itemIsLocal = typeof pbpIsLocalDocUrl === "function" && pbpIsLocalDocUrl(item.url);
      const itemOcrEngine = item.ocrEngine || (
        (itemIsLocal || (typeof pbpIsOcrCandidateUrl === "function" && pbpIsOcrCandidateUrl(item.url) && item.engine === "local"))
          ? "deepseek"
          : ""
      );
      const itemOcrPurpose = itemOcrEngine && item.ocrPurpose && typeof pbpOcrNormalizePurpose === "function"
        ? pbpOcrNormalizePurpose(item.ocrPurpose, itemOcrEngine)
        : (item.ocrPurpose || "");
      const sameOcrVariant = (
        (!itemOcrEngine && !_pbpCurrentReaderOcrEngine) ||
        (itemOcrEngine === _pbpCurrentReaderOcrEngine
          && (!itemOcrPurpose || !_pbpCurrentReaderOcrPurpose || itemOcrPurpose === _pbpCurrentReaderOcrPurpose))
      );
      const current = Boolean(
        sameOcrVariant && (
          (curKey && item.lastKey === curKey) ||
          (_pbpCurrentReaderUrl && typeof pbpSameBookmark === "function" && pbpSameBookmark(item.url, _pbpCurrentReaderUrl))
        )
      );
      listEl.appendChild(_pbpBuildReaderHistoryRow(item, {
        isCurrent: current,
        onOpen: async (targetItem) => {
          if (current) {
            try { pop.hidePopover(); } catch (_) { /* swallow-ok: popover may already be closed */ }
            await _pbpRetryLocalSource?.();
            return;
          }
          if (busy || typeof pbpOpenReaderFromHistory !== "function") return;
          busy = true;
          errBar.hidden = true;
          try {
            const res = await pbpOpenReaderFromHistory(targetItem, { reuseCurrentTab: false, currentKey: curKey });
            if (res && res.ok) {
              try { pop.hidePopover(); } catch (_) { /* swallow-ok: popover may already be closed */ }
            } else {
              errBar.textContent = _pbpReaderHistoryErrText(res);
              errBar.hidden = false;
              if (pop.matches(":popover-open")) _pbpRailHistoryPosition(pop, anchorBtn);
            }
          } finally {
            busy = false;
          }
        },
        onRemove: async (targetItem) => {
          if (typeof pbpReaderHistoryRemove === "function") await pbpReaderHistoryRemove(targetItem.url);
          await _pbpRailHistoryPopulate(pop, anchorBtn);
          if (pop.matches(":popover-open")) _pbpRailHistoryPosition(pop, anchorBtn);
        },
      }));
    });
    frag.appendChild(listEl);
  }

  pbpReplaceReaderHistoryRows(pop, frag, anchorBtn);
}

function pbpRailHistoryBtnInit() {
  if (_pbpRailHistoryInited) return;
  _pbpRailHistoryInited = true;
  const btn = document.getElementById("rail-history-btn");
  if (!btn) return;
  btn.addEventListener("click", async (event) => {
    const pop = _pbpRailHistoryEnsurePop(btn);
    if (pop.matches(":popover-open")) {
      try { pop.hidePopover(); } catch (_) { /* swallow-ok: popover may already be closed */ }
      return;
    }
    if (typeof _pbpReaderHideOtherPopovers === "function") _pbpReaderHideOtherPopovers(pop);
    await _pbpRailHistoryPopulate(pop, btn);
    try { pop.showPopover({ source: btn }); } catch (_) { /* swallow-ok: detached or unsupported popover state */ return; }
    _pbpRailHistoryPosition(pop, btn);
    if (event.detail === 0 && document.activeElement === btn) {
      (pop.querySelector(".rh-open:not([aria-current])") || pop.querySelector(".rh-open") || pop).focus({ preventScroll: true });
    }
  });
}

function pbpReaderScrollKey(url, view) {
  const normalized = typeof pbpAiCacheUrlNorm === "function" ? pbpAiCacheUrlNorm(url) : String(url || "");
  return (view === "timeline" ? "scroll_tl_" : "scroll_") + pbpAiHash(normalized);
}

// Only the reading view predates URL normalization. Equal hashes need no second IDB operation.
function pbpReaderScrollLegacyKey(url) {
  return "scroll_" + pbpAiHash(String(url || ""));
}

// K61: within one viewport of the end the article is considered finished.
function pbpReaderScrollNearEnd(scrollHeight, innerHeight, scrollY) {
  return scrollHeight - innerHeight - scrollY < innerHeight;
}

// Timeline rows have one box per ordinal. Leave the array sparse so the
// first visible row (or the last fallback) is the last one measured.
function pbpReaderCollectAnchorRects(blocks, rectOf) {
  const rects = new Array(blocks.length);
  for (let i = 0; i < blocks.length; i++) {
    const r = rectOf(blocks[i], i);
    if (r && r.bottom > 0) {
      rects[i] = r;
      return rects;
    }
  }
  if (blocks.length > 0) {
    rects[blocks.length - 1] = rectOf(blocks[blocks.length - 1], blocks.length - 1);
  }
  return rects;
}

// Chrome delivers resize after reflow. Remember the visible side of the
// paragraph when scrolling stops, without measuring every scroll frame.
function pbpReaderTrackResize(view) {
  let width = window.innerWidth, point = null, following = false, frame;
  const reading = () => !view.hidden && !view.classList.contains("hidden")
    && !document.body.classList.contains("raw-active");
  const remember = () => {
    cancelAnimationFrame(frame);
    if (following || window.innerWidth !== width) return;
    point = reading() && window.scrollY > 0 ? pbpReaderViewportPoint(view) : null;
  };
  const forget = () => { cancelAnimationFrame(frame); point = null; };
  document.addEventListener("scroll", () => {
    // During a zoom the new layout can be visible before our resize handler.
    if (following || window.innerWidth !== width) return;
    if (window.scrollY <= 0) return forget();
    // Native anchoring can move scrollY after scrollend while the same line
    // stays put. Keep that point available even for a zoom in this frame.
    const delta = point?.offset();
    if (delta != null && Math.abs(delta) <= 1) return;
    forget();
    // A real move may get no scrollend. Sample on the first quiet frame.
    frame = requestAnimationFrame(() => { frame = requestAnimationFrame(remember); });
  }, { passive: true });
  document.addEventListener("scrollend", remember);
  document.addEventListener("pbp:article-will-replace", forget);
  window.addEventListener("pagehide", forget);
  window.addEventListener("resize", () => {
    if (window.innerWidth === width) return;
    width = window.innerWidth;
    if (!point || following) return;
    const start = point;
    const measure = () => {
      if (point !== start || !reading() || !start.el.isConnected || pbpArticleJumpActive()) return null;
      return start.offset();
    };
    const delta = measure();
    if (delta == null) return forget();
    const position = window.scrollY + delta;
    following = true;
    if (Math.abs(delta) > 1) window.scrollBy({ top: delta, behavior: "instant" });
    pbpReaderFollowReadingPoint(position, measure, () => {
      following = false;
      remember();
    }, view);
  });
}

// Both study views scroll the window. Keep cache probes, delayed saves and layout
// corrections tied to the view that started them, including across an IDB await.
function pbpReaderInitScroll(url, renderedView, readingBlocks) {
  const handled = new Set();
  let pending = null, revision = 0, saveTimer, afterReplay, releaseReplay;
  let readingTouched = false;
  let _pbpScrollRestoreUntil = 0;
  const timeline = () => window.pbpVideoTimelineScroll?.();

  function activeView() {
    if (document.body.classList.contains("raw-active") || renderedView.classList.contains("hidden")) return null;
    if (!renderedView.hidden) return "reading";
    if (document.body.classList.contains("video-mode") && timeline()) return "timeline";
    return null;
  }

  function suppressScroll() {
    clearTimeout(saveTimer);
    saveTimer = 0;
    _pbpScrollRestoreUntil = Date.now() + 1000;
  }

  function invalidatePosition() {
    pending = null;
    afterReplay = null;
    revision++;
    // Wheel and keyboard events precede native scrolling. Let replay sample
    // the new viewport next frame, even if the abandoned IDB read is slow.
    if (releaseReplay) {
      requestAnimationFrame(releaseReplay);
      releaseReplay = null;
    }
  }

  function cancel(view = activeView()) {
    if (!view) return;
    handled.add(view);
    if (view === "reading") readingTouched = true;
    if (view === activeView()) {
      invalidatePosition();
      _pbpScrollRestoreUntil = 0;
    }
  }

  function save(view = activeView()) {
    if (!view || view !== activeView() || !handled.has(view) || Date.now() < _pbpScrollRestoreUntil || typeof pbpAiHash !== "function") return;
    // Closing a dialog can collapse its iframe before pagehide. Chromium
    // keeps the old innerHeight but reports scrollY = 0 and no article.
    if (!window.innerHeight || (window !== window.top && document.documentElement.scrollHeight <= window.innerHeight)) return;
    const tl = view === "timeline" && timeline();
    if (tl && !tl.ready) return;
    const key = pbpReaderScrollKey(url, view);
    if (window.scrollY <= window.innerHeight || pbpReaderScrollNearEnd(document.documentElement.scrollHeight, window.innerHeight, window.scrollY)) {
      void pbpAiCacheDelete(key);
      const legacy = view === "reading" && pbpReaderScrollLegacyKey(url);
      if (legacy && legacy !== key) void pbpAiCacheDelete(legacy);
      return;
    }
    if (typeof pbpReaderPickScrollAnchor !== "function") return;
    const blocks = tl ? tl.list.children : readingBlocks();
    const anchor = tl
      ? pbpReaderPickScrollAnchor(pbpReaderCollectAnchorRects(blocks, row => row.getBoundingClientRect()))
      : pbpReaderCaptureAnchor(blocks);
    if (!anchor) return;
    if (tl) {
      anchor.density = tl.density;
      const from = Number(blocks[anchor.n - 1].dataset.from);
      if (Number.isFinite(from) && from >= 0) anchor.from = from;
    }
    anchor.ts = Date.now();
    void pbpAiCacheSet(key, anchor, anchor.ts);
  }

  // Wheel/touch/keyboard intent precedes the native scroll event. It also wins
  // during a restore's suppression window, before the next-frame correction.
  window.addEventListener("wheel", () => cancel(), { capture: true, passive: true });
  window.addEventListener("touchstart", e => {
    if (!e.target.closest?.(".pbv-view-toggle [data-view]")) cancel();
  }, { capture: true, passive: true });
  window.addEventListener("keydown", e => {
    if (!e.key || e.isComposing || e.keyCode === 229) return;
    // A view-toggle key leaves an unvisited outgoing view eligible for later.
    if (e.key.toLowerCase() === "b" || ([" ", "Enter"].includes(e.key) && e.target.closest?.(".pbv-view-toggle [data-view]"))) return;
    cancel();
  }, true);
  window.addEventListener("pointerdown", e => {
    if (e.clientX >= document.documentElement.clientWidth || e.button === 1) cancel();
  }, true);
  window.addEventListener("scroll", () => {
    if (Date.now() < _pbpScrollRestoreUntil) return;
    const view = activeView();
    if (!view) return;
    cancel(view);
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { saveTimer = 0; save(view); }, 600);
  }, { passive: true });
  // A pagehide transaction can be aborted when the tab or frame disappears.
  // Commit at the end of the gesture. Keep the timer for layout-only scrolls
  // that Chromium can deliver without a matching scrollend.
  document.addEventListener("scrollend", () => {
    if (!saveTimer) return;
    clearTimeout(saveTimer);
    saveTimer = 0;
    save();
  });
  window.addEventListener("pagehide", () => { clearTimeout(saveTimer); save(); });

  async function restore(view) {
    if (!view || view !== activeView() || handled.has(view) || pending === view || typeof pbpAiHash !== "function") return;
    if (view === "timeline") {
      const tl = timeline();
      if (tl.following) { cancel(view); return; }
      if (!tl.ready) return; // rendered() retries after the last row is attached
    }
    pending = view;
    const ticket = ++revision;
    const current = () => ticket === revision && view === activeView() && !(view === "timeline" && timeline().following);
    try {
      const key = pbpReaderScrollKey(url, view);
      let entry = await pbpAiCacheGet(key);
      if (!entry && view === "reading" && current()) {
        const legacy = pbpReaderScrollLegacyKey(url);
        if (legacy !== key) entry = await pbpAiCacheGet(legacy);
      }
      if (!current()) return;
      if (entry?.result) {
        // Start the jump inside a frame so Chromium has a layout/paint between
        // scrollIntoView and the correction. A rAF queued directly from IDB
        // can still observe the pre-jump content-visibility estimates.
        await new Promise(resolve => requestAnimationFrame(resolve));
        if (!current()) return;
      }
      const tl = view === "timeline" && timeline();
      if (tl && !tl.ready) return;
      handled.add(view);
      const rec = entry && entry.result;
      if (!rec || !Number.isInteger(rec.n) || rec.n < 1) return;
      let target, frac;
      if (tl) {
        const pos = pbpReaderResolveTimelineAnchor(tl.rows, rec, tl.density);
        if (!pos) return;
        target = tl.list.children[pos.index];
        frac = pos.frac;
      } else {
        const block = readingBlocks()[rec.n - 1];
        if (!block) return;
        target = block.el;
        frac = Math.min(1, Math.max(0, Number(rec.frac) || 0));
      }

      let restoredAtY;
      const destination = () => tl ? target : pbpReaderAnchorTarget(target, rec.side);
      function land() {
        if (!current() || !target.isConnected) return;
        const el = destination();
        suppressScroll();
        el.scrollIntoView({ block: "start", behavior: "instant" });
        if (frac) window.scrollBy({ top: frac * el.getBoundingClientRect().height, behavior: "instant" });
        restoredAtY = window.scrollY;
        if (!tl && typeof pbpReaderFollowReadingPoint === "function") {
          // Reuse the view-switch correction. A saved translation takes
          // over from the provisional original as soon as it becomes visible.
          const point = () => {
            const rect = el.getBoundingClientRect();
            return rect.top + frac * rect.height;
          };
          pbpReaderFollowReadingPoint(window.scrollY + point(), () =>
            current() && el.isConnected && destination() === el && el.getClientRects().length ? point() : null, null, renderedView);
          return;
        }
        const initialDocTop = el.getBoundingClientRect().top + restoredAtY;
        // Chromium updates the nearby auto rows after the next frame's rAF
        // callbacks. Measure in that frame's post-layout task, exactly once.
        requestAnimationFrame(() => setTimeout(() => {
          if (!current() || !el.isConnected || destination() !== el) return;
          // Far content-visibility:auto rows get their real height after the jump.
          const rect = el.getBoundingClientRect();
          // Native scrollbar drags can move the viewport without a DOM pointer
          // event. A changed scrollY with an unmoved document anchor is theirs.
          if (Math.abs(window.scrollY - restoredAtY) > 4 && Math.abs(rect.top + window.scrollY - initialDocTop) < 1) return;
          const delta = rect.top + frac * rect.height;
          if (Math.abs(delta) > 24) {
            suppressScroll();
            window.scrollBy({ top: delta, behavior: "instant" });
          }
          restoredAtY = window.scrollY;
        }, 0));
      }
      land();
      if (tl) return;
      // If this fence is still rendering, its source and the final diagram
      // can have very different heights. Revisit only this saved block.
      if (target.tagName === "PRE" && !target.hidden && target.querySelector("code.language-mermaid")) {
        const diagram = new MutationObserver(() => {
          diagram.disconnect();
          // Resolve the newly inserted figure's layout before scrolling. The
          // hidden fence can still be the browser's own anchor this turn.
          requestAnimationFrame(() => {
            const figure = destination();
            if (current() && figure !== target && figure.getClientRects().length) land();
          });
        });
        diagram.observe(target, { attributes: true, attributeFilter: ["hidden"] });
        setTimeout(() => diagram.disconnect(), 5000);
      }
      // A cached translation may switch modes after the first layout. Re-anchor
      // once to the translated sibling if the reader is still where we put them.
      const classes = document.body.classList;
      const trOnly = classes.contains("tr-only"), bilingual = classes.contains("tr-bilingual");
      const mo = new MutationObserver(() => {
        if (trOnly === classes.contains("tr-only") && bilingual === classes.contains("tr-bilingual")) return;
        mo.disconnect();
        if (!current() || !target.isConnected) return;
        if (Math.abs(window.scrollY - restoredAtY) <= 4) return land();
        // Cached bilingual replay has already repositioned the source. Its
        // document offset changes as translations above it appear, so compare
        // the reading point inside that block, not the old absolute scrollY.
        if (rec.side === "tr" && !bilingual && classes.contains("tr-bilingual") && destination() !== target) {
          const r = target.getBoundingClientRect();
          if (r.height > 0 && Math.abs(r.top + frac * r.height) <= 4) land();
        }
      });
      mo.observe(document.body, { attributes: true, attributeFilter: ["class"] });
      setTimeout(() => mo.disconnect(), 5000);
      // The shorter original may run out of scroll range before translation
      // even starts. A cache-driven view restore can finish much later than
      // the observer above. Only that restore gets to reclaim the saved point.
      if (!trOnly && !bilingual) afterReplay = { n: rec.n, resume() { mo.disconnect(); land(); } };
    } finally {
      if (ticket === revision) pending = null;
    }
  }

  function leave(view, initial) {
    // The reading pane is also the mount placeholder for the default timeline.
    // It has no session position until the reader actually visits it.
    const remember = handled.has(view) && (!initial || readingTouched);
    if (remember) save(view); // geometry still belongs to the outgoing view
    invalidatePosition();
    suppressScroll();
    if (initial && !remember) handled.delete(view);
    return remember;
  }
  function translationRestored() {
    const position = afterReplay;
    afterReplay = null;
    position?.resume();
  }
  function restoreInitial() {
    return new Promise(resolve => {
      releaseReplay = resolve;
      requestAnimationFrame(() => requestAnimationFrame(async () => {
        try { await restore(renderedView.hidden ? "timeline" : "reading"); }
        catch (err) { console.warn("[reader] initial position unavailable:", pbpSafeErrorName(err)); }
        finally { releaseReplay?.(); releaseReplay = null; }
      }));
    });
  }
  return { restoreInitial, restore, leave, cancel, translationRestored, pendingBlock: () => afterReplay?.n };
}

const _pbpReaderBoot = (async function () {
  initI18n();
  applyI18n();
  // Wired here, ahead of the file://-safe bailout right below and every
  // extraction-outcome branch further down, because unlike setupDrawer()
  // (called separately on the error-shell path AND the fully-rendered path
  // below) this control has no per-render dependency at all: the button is
  // always in the initial HTML, so one call before any render attempt
  // covers every outcome, including the extraction-failure shell.
  pbpRailSettingsBtnInit();
  pbpRailHistoryBtnInit();
  // file://-safe bailout: tests/md-ai-tests.html loads this whole file (deferred
  // scripts, no extension context) to reach pbpRailCollapseState/pbpRailCollapsible
  // below -- neither needs anything past this point. Mirrors the same typeof-chrome
  // guard already used for md-highlight.js's top-level chrome.storage.onChanged wiring.
  if (typeof chrome === "undefined" || !chrome.storage) return;

  // Reader scheme: authoritative confirmation pass. md-preview-theme-early.js
  // already applied a best-effort guess (localStorage mirrors) before first
  // paint; this read is the real chrome.storage source of truth, run as early
  // as possible (before extraction/render below) so it never lags behind on a
  // slow page. Own try/catch (must never block the render path on a settings
  // hiccup) -- degrades to whatever the early script (or the CSS default)
  // already set. storage.onChanged keeps an already-open reader in sync with
  // Options and with the "Aa" panel of another reader tab; settings keys are
  // taken only from the area this device routes its settings to
  // (pbpSettingsAreaName) so another device's synced theme cannot flip a
  // local-settings device (settings batch D3).
  const _pbpSyncedTypo = { family: null, leading: null, defaultZen: false, resolved: false };
  try {
    const settingsArea = await getSettingsStorage();
    const [s, loc] = await Promise.all([
      settingsArea.get({
        optTheme: "auto", mdVideoDarkScheme: false, themePresetKey: "", optPopupFollowTheme: true,
        mdFontFamily: null, mdLeadingTier: null, mdDefaultZen: false
      }),
      chrome.storage.local.get({ pbp_color_scheme: "auto" })
    ]);
    _pbpScheme.optTheme = s.optTheme;
    _pbpScheme.videoDark = s.mdVideoDarkScheme === true;
    _pbpScheme.presetKey = s.themePresetKey || "";
    _pbpScheme.follow = s.optPopupFollowTheme !== false;
    _pbpScheme.override = pbpReaderSchemeNorm(loc.pbp_color_scheme);
    _pbpSyncedTypo.family = (s.mdFontFamily === "sans" || s.mdFontFamily === "serif") ? s.mdFontFamily : null;
    _pbpSyncedTypo.leading = (s.mdLeadingTier === -1 || s.mdLeadingTier === 0 || s.mdLeadingTier === 1) ? s.mdLeadingTier : null;
    _pbpSyncedTypo.defaultZen = s.mdDefaultZen === true;
    _pbpSyncedTypo.resolved = true;
    // Pre-paint mirrors for the next open (md-preview-theme-early.js).
    try {
      localStorage.setItem("md-preview-video-dark", _pbpScheme.videoDark ? "1" : "0");
      localStorage.setItem("pp-theme-preset", _pbpScheme.presetKey);
      localStorage.setItem("pp-theme-follow", _pbpScheme.follow ? "1" : "0");
      localStorage.setItem("md-preview-default-zen", _pbpSyncedTypo.defaultZen ? "1" : "0");
    } catch (_) { /* swallow-ok: localStorage FOUC mirror unavailable in restricted contexts */ }
    if (document.documentElement?.dataset && !window._pbpPreZenSettled) {
      if (!_pbpSyncedTypo.defaultZen || document.body.classList.contains("video-mode") || _pbpScheme.videoHint) {
        delete document.documentElement.dataset.readerPreZen;
      } else if (!document.body.classList.contains("zen")) {
        document.documentElement.dataset.readerPreZen = "1";
      }
    }
    pbpReaderSchemeApply();
  } catch (_) { /* swallow-ok: localStorage FOUC mirror unavailable in restricted contexts */  /* degrade: leave whatever md-preview-theme-early.js (or the CSS default) set */ }
  if (chrome.storage.onChanged) {
    let schemeGen = 0;
    chrome.storage.onChanged.addListener(async (changes, area) => {
      if (area !== "sync" && area !== "local") return;
      // Only events this device actually consumes advance the generation
      // (Codex r2 M1 / r3 M1): an unrelated write, or a theme write in the
      // area this device does NOT route to, must not discard a reroute
      // snapshot still in flight -- so the area filter runs BEFORE the
      // generation is taken. pbp_color_scheme and optSyncEnabled are local-
      // only keys and always count.
      const localOnly = area === "local" && !!(changes.pbp_color_scheme || changes.optSyncEnabled);
      const themed = !!(changes.optTheme || changes.mdVideoDarkScheme || changes.themePresetKey || changes.optPopupFollowTheme);
      const typoSynced = !!(changes.mdFontFamily || changes.mdLeadingTier || changes.mdDefaultZen);
      if (!localOnly && !themed && !typoSynced) return;
      if (!localOnly && area !== await pbpSettingsAreaName()) return;
      const gen = ++schemeGen;
      let touched = false;
      let nextTypo = null;
      if (area === "local" && changes.pbp_color_scheme) {
        _pbpScheme.override = pbpReaderSchemeNorm(changes.pbp_color_scheme.newValue);
        touched = true;
      }
      if (area === "local" && changes.optSyncEnabled) {
        // Routing switch (Codex review F7): the theme keys need not change at
        // all, so re-read the whole snapshot from the newly routed area
        // (shared.js's own listener has already dropped the routing cache).
        // A newer consumed event that landed while this read was in flight wins.
        try {
          const s = await (await getSettingsStorage()).get({
            optTheme: "auto", mdVideoDarkScheme: false, themePresetKey: "", optPopupFollowTheme: true,
            mdFontFamily: null, mdLeadingTier: null, mdDefaultZen: false
          });
          if (gen !== schemeGen) return;
          _pbpScheme.optTheme = s.optTheme;
          _pbpScheme.videoDark = s.mdVideoDarkScheme === true;
          _pbpScheme.presetKey = s.themePresetKey || "";
          _pbpScheme.follow = s.optPopupFollowTheme !== false;
          _pbpSyncedTypo.family = (s.mdFontFamily === "sans" || s.mdFontFamily === "serif") ? s.mdFontFamily : null;
          _pbpSyncedTypo.leading = (s.mdLeadingTier === -1 || s.mdLeadingTier === 0 || s.mdLeadingTier === 1) ? s.mdLeadingTier : null;
          _pbpSyncedTypo.defaultZen = s.mdDefaultZen === true;
          window._pbpDefaultZen = _pbpSyncedTypo.defaultZen;
          nextTypo = {
            family: _pbpSyncedTypo.family !== null ? _pbpSyncedTypo.family : "sans",
            leading: _pbpSyncedTypo.leading !== null ? _pbpSyncedTypo.leading : 0
          };
          touched = true;
        } catch (_) { /* swallow-ok: settings storage read failure degrades to safe defaults or fail-closed guard */ }
      } else {
        if (themed) {
          if (changes.optTheme) { _pbpScheme.optTheme = changes.optTheme.newValue; touched = true; }
          if (changes.mdVideoDarkScheme) { _pbpScheme.videoDark = changes.mdVideoDarkScheme.newValue === true; touched = true; }
          if (changes.themePresetKey) { _pbpScheme.presetKey = changes.themePresetKey.newValue || ""; touched = true; }
          if (changes.optPopupFollowTheme) { _pbpScheme.follow = changes.optPopupFollowTheme.newValue !== false; touched = true; }
        }
        if (typoSynced) {
          if (changes.mdDefaultZen) {
            _pbpSyncedTypo.defaultZen = changes.mdDefaultZen.newValue === true;
            window._pbpDefaultZen = _pbpSyncedTypo.defaultZen;
            try { localStorage.setItem("md-preview-default-zen", _pbpSyncedTypo.defaultZen ? "1" : "0"); } catch (_) { /* swallow-ok: localStorage FOUC mirror unavailable in restricted contexts */ }
          }
          if (changes.mdFontFamily || changes.mdLeadingTier) {
            nextTypo = {};
            if (changes.mdFontFamily) {
              const nf = changes.mdFontFamily.newValue;
              _pbpSyncedTypo.family = (nf === "sans" || nf === "serif") ? nf : "sans";
              nextTypo.family = _pbpSyncedTypo.family;
            }
            if (changes.mdLeadingTier) {
              const nl = changes.mdLeadingTier.newValue;
              _pbpSyncedTypo.leading = (nl === -1 || nl === 0 || nl === 1) ? nl : 0;
              nextTypo.leading = _pbpSyncedTypo.leading;
            }
          }
        }
      }
      if (nextTypo) {
        if (typeof window.pbpTypoSyncFromStorage === "function") window.pbpTypoSyncFromStorage(nextTypo);
        else {
          if ("family" in nextTypo && typeof pbpTypoApplyFamily === "function") pbpTypoApplyFamily(nextTypo.family);
          if ("leading" in nextTypo && typeof pbpTypoApplyVars === "function") {
            const curFont = (window._pbpTypoStored && window._pbpTypoStored.font) || 0;
            pbpTypoApplyVars(curFont, nextTypo.leading);
          }
        }
      }
      if (!touched) return;
      try {
        localStorage.setItem("md-preview-video-dark", _pbpScheme.videoDark ? "1" : "0");
        localStorage.setItem("pp-theme-preset", _pbpScheme.presetKey);
        localStorage.setItem("pp-theme-follow", _pbpScheme.follow ? "1" : "0");
        localStorage.setItem("md-preview-default-zen", _pbpSyncedTypo.defaultZen ? "1" : "0");
      } catch (_) { /* swallow-ok: localStorage FOUC mirror unavailable in restricted contexts */ }
      pbpReaderSchemeApply();
    });
  }
  // video-mode is decided after the payload read (three add sites below); one
  // observer re-resolves the scheme when the body class changes, so the
  // "open video pages in dark" default lands the moment the mode is known
  // (the body is still empty then) instead of being wired into each site.
  try {
    new MutationObserver(() => {
      if (document.body.classList.contains("video-mode")) _pbpClearPreZen();
      pbpReaderSchemeApply();
    }).observe(document.body, { attributes: true, attributeFilter: ["class"] });
  } catch (_) { /* swallow-ok: body attribute observer guard in synthetic DOM fixtures */ }

  // Per-tab token key: the opener (popup / shortcut) minted ?k=<uuid> and wrote the
  // payload to md_preview_data_<uuid>, so this tab reads ONLY its own slot and can't
  // be clobbered by a concurrent preview. No k = a pre-update tab → fall back to the
  // legacy global key so it still opens.
  const k = new URLSearchParams(location.search).get("k");
  const MP_KEY = k ? "md_preview_data_" + k : "md_preview_data";
  // Slot ownership for commit-time writes (audit B6): the slot is keyed by
  // the URL's k param, so Duplicate Tab / session restore gives two live
  // pages the SAME slot. Every record this page writes carries this nonce;
  // the committer refuses to overwrite a record another page wrote after
  // this page loaded, instead of silently clobbering it.
  const _pageNonce = (crypto && crypto.randomUUID) ? crypto.randomUUID() : String(Math.random()).slice(2);
  const _pageLoadTs = Date.now();
  // Read preview data from storage. The reader typography tiers (plan B) ride
  // this SAME read -- no extra IPC -- and are applied BEFORE the first render
  // below, so a non-default tier never paints at the default and re-lays out.
  // pbpTypoApplyVars lives in shared.js, which PRECEDES this file in
  // md-preview.html -- availability is structural, not a load-order bet
  // (defining it in the later md-reader.js was a real race: Codex acceptance
  // delayed that script 1.8s and the render shipped unstyled). The typeof
  // guard only covers shared.js failing to load at all. _pbpTypoStored hands
  // the raw tiers to md-reader.js's _pbpTypoInit so it doesn't re-read
  // storage.
  let _onDeepseekKeyChanged = null;
  let _deepseekKeyGen = 0;
  let _deepseekKeySyncPromise = Promise.resolve();
  let _ocrConfigSyncPromise = Promise.resolve();
  function _syncReaderOcrConfig(sharedSettingsPromise) {
    if (typeof pbpOcrRefreshConfig !== "function") {
      _ocrConfigSyncPromise = Promise.resolve(_pbpReaderHasDeepseekKey);
      return _ocrConfigSyncPromise;
    }
    const p = pbpOcrRefreshConfig(sharedSettingsPromise).catch(() => { /* swallow-ok: transient OCR config read keeps prior availability */ return false; });
    _ocrConfigSyncPromise = p;
    return p;
  }
  function _syncReaderDeepseekKey(isBoot, sharedSettingsPromise) {
    const gen = ++_deepseekKeyGen;
    const settingsPromise = sharedSettingsPromise !== undefined && sharedSettingsPromise !== null
      ? Promise.resolve(sharedSettingsPromise)
      : (typeof pbpReadSettingsWithSecrets === "function"
        ? pbpReadSettingsWithSecrets({ deepseekApiKey: "" })
        : null);
    const p = (settingsPromise
      ? settingsPromise.then((secrets) => (
        typeof pbpHasDeepseekKey === "function"
          ? pbpHasDeepseekKey(secrets)
          : Boolean(String(secrets?.deepseekApiKey || "").trim())
      ))
      : Promise.resolve(false)
    ).then((nextReady) => {
      if (gen !== _deepseekKeyGen) return _deepseekKeySyncPromise;
      const ready = Boolean(nextReady);
      const changed = ready !== _pbpReaderHasDeepseekKey;
      _pbpReaderHasDeepseekKey = ready;
      if ((isBoot || changed) && typeof pbpOcrRefreshConfig !== "function" && typeof pbpOcrSetKeyAvailable === "function") {
        pbpOcrSetKeyAvailable(ready);
      }
      if (!isBoot && changed) {
        if (typeof _onDeepseekKeyChanged === "function") _onDeepseekKeyChanged();
        const rhBtn = document.getElementById("rail-history-btn");
        if (_pbpRailHistoryPopEl && rhBtn && _pbpRailHistoryPopEl.matches(":popover-open")) {
          void _pbpRailHistoryPopulate(_pbpRailHistoryPopEl, rhBtn).then(() => {
            if (_pbpRailHistoryPopEl.matches(":popover-open")) _pbpRailHistoryPosition(_pbpRailHistoryPopEl, rhBtn);
          });
        }
      }
      return ready;
    }).catch(() => {
      // swallow-ok: transient storage read error keeps prior key state (false on boot)
      if (isBoot && gen === _deepseekKeyGen) {
        _pbpReaderHasDeepseekKey = false;
        if (typeof pbpOcrRefreshConfig !== "function" && typeof pbpOcrSetKeyAvailable === "function") {
          pbpOcrSetKeyAvailable(false);
        }
      }
      return _pbpReaderHasDeepseekKey;
    });
    _deepseekKeySyncPromise = p;
    return p;
  }
  function _syncReaderSecretKeys(isBoot) {
    const shared = typeof pbpReadSettingsWithSecrets === "function"
      ? pbpReadSettingsWithSecrets({ deepseekApiKey: "", mistralApiKey: "" })
      : null;
    void _syncReaderDeepseekKey(isBoot, shared);
    void _syncReaderOcrConfig(shared);
  }
  if (chrome.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "sync" && area !== "local") return;
      if (changes.deepseekApiKey || changes.optSyncEnabled || changes.syncApiKeys) {
        _syncReaderSecretKeys(false);
      } else if (changes.mistralApiKey) {
        void _syncReaderOcrConfig();
      }
    });
  }
  _syncReaderSecretKeys(true);
  const data = await chrome.storage.local.get([MP_KEY, "pbp_font_tier", "pbp_leading_tier", "pbp_font_family", "pbp_zen_width"]);
  await Promise.all([_deepseekKeySyncPromise, _ocrConfigSyncPromise]);
  const effLeading = _pbpSyncedTypo.leading !== null ? _pbpSyncedTypo.leading : data.pbp_leading_tier;
  const effFamily = _pbpSyncedTypo.family !== null ? _pbpSyncedTypo.family : data.pbp_font_family;
  window._pbpTypoStored = { font: data.pbp_font_tier, leading: effLeading, family: effFamily };
  window._pbpDefaultZen = _pbpSyncedTypo.defaultZen;
  if (typeof pbpTypoApplyVars === "function") pbpTypoApplyVars(data.pbp_font_tier, effLeading);
  if (typeof pbpTypoApplyFamily === "function") pbpTypoApplyFamily(effFamily);
  // One-time carry-over of pre-sync local pbp_leading_tier / pbp_font_family
  // into routed settings when mdLeadingTier / mdFontFamily are still unset
  // (retire by 2027-02-10, .agents/registers/expiring-items.md).
  if (_pbpSyncedTypo.resolved && typeof persistSettings === "function") {
    const legacySeed = {};
    const legacyRemove = [];
    if (_pbpSyncedTypo.leading === null && (data.pbp_leading_tier === -1 || data.pbp_leading_tier === 1)) {
      legacySeed.mdLeadingTier = data.pbp_leading_tier;
      legacyRemove.push("pbp_leading_tier");
    }
    if (_pbpSyncedTypo.family === null && data.pbp_font_family === "serif") {
      legacySeed.mdFontFamily = "serif";
      legacyRemove.push("pbp_font_family");
    }
    if (legacyRemove.length) {
      persistSettings(legacySeed).then((res) => {
        if (res && res.ok) chrome.storage.local.remove(legacyRemove).catch(() => { /* swallow-ok: best-effort legacy key cleanup */ });
      }).catch(() => { /* swallow-ok: legacy reader typography seed degrades cleanly */ });
    }
  }
  // Reading width (pbp_zen_width) rides this same read and is applied here for
  // the same reason as the tiers above: md-reader.js's _pbpZenInit only runs on
  // "pbp:rendered", long after the first paint, so a stored off-default step
  // used to paint at the CSS fallback and re-lay the whole article out once per
  // open -- .doc-body's max-width has no transition to soften it. 720 (the
  // default) is that CSS fallback, so only 880/1080 need an inline style. The
  // whitelist is written out literally instead of reading md-reader.js's
  // PBP_ZEN_WIDTHS: that file is a LATER defer script (the same load-order race
  // the tiers comment above documents). _pbpZenWidthStored hands the raw value
  // to md-reader.js's _pbpZenLoadWidth so it neither re-reads storage nor
  // re-applies.
  window._pbpZenWidthStored = { width: data.pbp_zen_width };
  if (data.pbp_zen_width === 880 || data.pbp_zen_width === 1080) {
    document.documentElement.style.setProperty("--pbp-width", data.pbp_zen_width + "px");
    document.body.style.setProperty("--pbp-width", data.pbp_zen_width + "px");
    try { localStorage.setItem("md-preview-width", String(data.pbp_zen_width)); } catch (_) { /* swallow-ok: pre-paint width mirror is best-effort */ }
  } else {
    document.documentElement.style.removeProperty("--pbp-width");
    document.body.style.removeProperty("--pbp-width");
    try { localStorage.setItem("md-preview-width", "720"); } catch (_) { /* swallow-ok: pre-paint width mirror is best-effort */ }
  }
  const info = data[MP_KEY];
  const _initialSlotNonce = (info && typeof info.nonce === "string") ? info.nonce : "";
  // Even a page refused ownership at boot can still switch engines or
  // refresh a broken image. Every extraction must carry the same snapshot.
  const _reextractSlot = {
    slotNonce: _pageNonce, initialSlotNonce: _initialSlotNonce,
    initialSlotTs: info?.ts, pageLoadTs: _pageLoadTs
  };
  // F5 keeps the reader tab id, Duplicate Tab copies even history.state and
  // sessionStorage but gets a different id. The slot's tabId is the SOURCE
  // tab, shared by both readers. Only video pages need this lookup.
  async function _videoReaderTabId() {
    try {
      const tab = await chrome.tabs?.getCurrent?.();
      if (Number.isInteger(tab?.id) && tab.id >= 0) return tab.id;
    } catch (e) {
      console.warn("[pbp-video] reader tab unavailable:", e?.name, e?.message);
    }
    return null;
  }
  const _videoSlot = info?.videoTranscript === true ||
    !!(info && typeof pbpVideoDetect === "function" && pbpVideoDetect(info.sourceTabUrl || info.url));
  const _initialVideoTabId = _videoSlot ? await _videoReaderTabId() : null;
  function _nextVideoSlotTs(cur) {
    return Math.max(Date.now(), (Number.isFinite(cur?.ts) ? cur.ts : 0) + 1);
  }
  let _slotLockChain = Promise.resolve();
  function _pbpWithPreviewSlotLock(work) {
    if (typeof pbpWithPreviewSlotLock === "function") return pbpWithPreviewSlotLock(MP_KEY, work);
    const enqueueLocal = () => {
      const run = _slotLockChain.then(work, work);
      _slotLockChain = run.catch(() => { /* swallow-ok: keep same-page slot lock queue alive after handled rejection */ });
      return run;
    };
    return enqueueLocal();
  }
  function _isStrangerSlotRecord(cur) {
    if (!cur || typeof cur.nonce !== "string" || cur.nonce === _pageNonce) return false;
    if (cur.nonce !== _initialSlotNonce) return true;
    if (_videoSlot && cur.ts !== info.ts) return true;
    // A clock rollback can put our own pre-reload video record in the future.
    // Only accept that exact revision under the lock. Another tab may have
    // committed between page start and even our FIRST read of the slot.
    if (_initialSlotNonce && _initialVideoTabId !== null && info.videoReaderTabId === _initialVideoTabId
        && cur.videoReaderTabId === _initialVideoTabId) return false;
    return (cur.ts || 0) > _pageLoadTs;
  }
  window._pbpReaderSlotInfo = () => ({
    slotKey: MP_KEY,
    pageNonce: _pageNonce,
    initialSlotNonce: _initialSlotNonce,
    pageLoadTs: _pageLoadTs,
  });
  if (info && (info.pending || info.restore)) {
    document.body.classList.add("md-shell");
  }
  if (!info) {
    _pbpClearPreZen();
    pbpReaderSchemeVideoSettled();
    let wantOcrImport = false;
    let urlIncognito = false;
    try {
      const sp = new URLSearchParams(location.search);
      wantOcrImport = sp.get("import") === "ocr";
      urlIncognito = sp.get("incognito") === "1";
    } catch (_) { /* swallow-ok: unavailable location search */ }
    window._pbpReaderSourceIncognito = urlIncognito;
    if (wantOcrImport && typeof pbpOcrRenderPanel === "function") {
      setupDrawer();
      pbpOcrRenderPanel({ mode: "local", sourceIncognito: urlIncognito });
      return;
    }
    const renderNoInfoState = async () => {
      if (document.querySelector("#rendered-view > .empty-state.es-ocr")) return;
      const historyItems = typeof pbpReaderHistoryRead === "function" ? await pbpReaderHistoryRead() : [];
      if (document.querySelector("#rendered-view > .empty-state.es-ocr")) return;
      if (historyItems.length > 0) {
        renderHistoryEmptyState(historyItems, k || "");
      } else {
        renderEmptyState(t("mdPreviewEmpty"), "mdPreviewClose");
      }
    };
    _onDeepseekKeyChanged = () => { void renderNoInfoState(); };
    await renderNoInfoState();
    return;
  }
  // Deferred cleanup (audit B5): the slot is REPLACED by the lighter restore
  // record further down in this same load, so nothing is removed here any
  // more. The old early remove opened a delete-then-rewrite window where an
  // F5, crash or Memory-Saver discard between the two landed on "no preview
  // data" -- for a committed transcript that meant silently losing a paid
  // AI-punctuation pass. A load that dies before the rewrite now re-renders
  // this same payload instead.

  const { title, url, tokens, source } = info;
  let srcTabId = info.tabId;
  const baseUrl = info.baseUrl || url || "";
  // Immutable source-tab identity (hotlink round): `url`/`baseUrl` can be
  // Jina's canonicalized d.url or (from the popup) an edited/tracker-stripped
  // input value; only this field is guaranteed to be the tab's literal URL, so
  // it alone is safe for the weak-handle guard and as the image-fix Referer
  // origin. LEGACY payloads (written before this field existed) fall back to
  // url: that reproduces the PRE-EXISTING behavior exactly -- a Jina-first
  // legacy preview still can't switch back to local (the bug this field fixes
  // going forward), but adopting the tab's CURRENT url instead would silently
  // extract a different page if the user had navigated, which is the very
  // thing the guard exists to prevent. Reloading such a preview does NOT heal
  // it (the restore record carries this same fallback value forward); only
  // opening a fresh preview from the popup/shortcut seeds the real tab URL.
  let sourceTabUrl = (typeof info.sourceTabUrl === "string" && info.sourceTabUrl) || url || "";
  _pbpCurrentReaderUrl = url || sourceTabUrl || "";
  window._pbpCurrentReaderUrl = _pbpCurrentReaderUrl;
  // The address the handoff looked this page's bookmark up under (shared.js
  // pbpBookmarkLookupUrl: the cleaned page address). The bookmark badge, the
  // reader's bookmark bar and the export metadata refresh speak in it; url
  // stays the page's own, which highlights are keyed by. Every rewrite of the
  // slot below forwards the handoff's value; a slot written before it
  // existed falls back to url, as the worker does.
  const handedBookmarkUrl = typeof info.bookmarkUrl === "string" ? { bookmarkUrl: info.bookmarkUrl } : {};
  const bookmarkUrl = handedBookmarkUrl.bookmarkUrl || url || "";
  // Common boot path for popup and shortcut, before extraction or the lazy
  // video module. This runs once per reader document, not on track/view
  // switches, and a missing source tab never delays rendering.
  void pbpPauseSourceVideo(srcTabId, sourceTabUrl);
  // Reading data uses the personal library owner. The handoff slot's account
  // owns its bookmark tags, notes and draft; switching connections retires
  // those fields together, including in any slot rewritten by this reader.
  let _bootIdentityChanges = [];
  const _onBootIdentityChange = (changes, area) => {
    if (area !== "sync" && area !== "local") return;
    if (changes.personalLibraryAccount || pbpBookmarkSettingsChanged(changes) || changes.optSyncEnabled || changes.syncApiKeys) {
      _bootIdentityChanges.push({ changes: { ...changes }, area });
    }
  };
  chrome.storage.onChanged?.addListener(_onBootIdentityChange);
  const [_initialLibraryOwner, initialConnection] = await Promise.all([
    pbpPersonalLibraryAccount(),
    pbpReadBookmarkConnection(),
  ]);
  let libraryOwner = _initialLibraryOwner;
  let bookmarkAccount = typeof info.account === "string" ? info.account : "";
  let tags = Array.isArray(info.tags) ? info.tags : [];
  let bookmarkNotes = info.description || "";
  const sourceIncognito = info.sourceIncognito === true || (() => {
    try { return new URLSearchParams(location.search).get("incognito") === "1"; }
    catch (_) { /* swallow-ok: unavailable location search */ return false; }
  })();
  window._pbpReaderSourceIncognito = sourceIncognito;
  let bookmarkDraft = info.bookmarkDraft && typeof info.bookmarkDraft === "object" ? info.bookmarkDraft : null;
  // The handoff stores notes in description. linkding also has a separate
  // Description, carried in the bookmark draft as summary.
  let bookmarkDescription = typeof bookmarkDraft?.summary === "string" ? bookmarkDraft.summary : "";
  // A handoff may outlive a service switch before this page opens. Retire its
  // private metadata before any reader module or export can consume it.
  let slotPending = false;
  async function retireBookmarkMetadata(account) {
    if (account !== bookmarkAccount) {
      bookmarkAccount = account;
      tags = []; bookmarkNotes = ""; bookmarkDraft = null; bookmarkDescription = "";
      slotPending = true;
    }
    try {
      await _pbpWithPreviewSlotLock(async () => {
        const stored = (await chrome.storage.local.get(MP_KEY))[MP_KEY];
        if (!slotPending || account !== bookmarkAccount) return;
        // A missing or reclaimed slot is no longer ours to update. A later
        // restore may already have written this connection's own metadata.
        if (stored && !_isStrangerSlotRecord(stored) && stored.account !== account) {
          await chrome.storage.local.set({[MP_KEY]:{...stored,account,tags:[],description:"",bookmarkDraft:null}});
        }
        if (account === bookmarkAccount) slotPending = false;
      });
    } catch (error) {
      // A failed cache update must still retire the old editor. The worker
      // rejects a mismatched slot; the next change will retry the write.
      console.warn("[preview] bookmark reset failed:", error?.name, error?.message);
    }
  }
  if (bookmarkAccount !== initialConnection.account) await retireBookmarkMetadata(initialConnection.account);
  // X4: raw metadata transported by popup.js/background.js's widened
  // extraction payload. Gated by buildMeta()'s exportSettings.mdExportExtendedMeta
  // check (design spec 4.2) -- this file only reads them here; T4's buildMeta()
  // consumes these consts by closure (same scope as bookmarkNotes).
  // These four stay const: they describe the ARTICLE (its byline, publisher and
  // hero image), not the reader's account, so an account switch leaves them
  // alone.
  const author = info.author || "";
  const published = info.published || "";
  const site = info.site || "";
  const image = info.image || "";
  const ocrFileName = typeof info.ocrFileName === "string" ? info.ocrFileName : "";
  const _isOcrSource = typeof pbpIsOcrSource === "function"
    ? pbpIsOcrSource(source)
    : (source === "ocr" || source === "deepseek-ocr" || source === "mistral-ocr");
  const ocrEngine = typeof pbpOcrEngineFromSource === "function"
    ? pbpOcrEngineFromSource(source, info.ocrEngine)
    : (info.ocrEngine === "mistral" || source === "mistral-ocr" ? "mistral" : (_isOcrSource ? "deepseek" : ""));
  const ocrPurpose = ocrEngine === "mistral"
    ? "text_recognition"
    : (info.ocrPurpose === "rich_layout_recognition" ? "rich_layout_recognition" : "text_recognition");
  _pbpCurrentReaderOcrEngine = (!info.pending && !info.restore && _isOcrSource) ? (ocrEngine || "deepseek") : "";
  _pbpCurrentReaderOcrPurpose = _pbpCurrentReaderOcrEngine ? ocrPurpose : "";
  const ocrSha256 = typeof info.ocrSha256 === "string" ? info.ocrSha256 : "";
  const ocrMimeType = typeof info.ocrMimeType === "string" ? info.ocrMimeType : "";
  const ocrPageCount = Number.isFinite(Number(info.ocrPageCount)) && Number(info.ocrPageCount) > 0
    ? Math.floor(Number(info.ocrPageCount))
    : 1;
  const ocrTruncatedPages = Array.isArray(info.ocrTruncatedPages)
    ? info.ocrTruncatedPages.map((n) => Math.floor(Number(n))).filter((n) => Number.isFinite(n) && n > 0)
    : [];
  const _ocrStatusLabel = (eng) => (typeof pbpOcrEngineLabel === "function"
    ? pbpOcrEngineLabel(eng)
    : (eng === "mistral" ? "Mistral OCR" : "DeepSeek OCR"));

  // Reading data and bookmark metadata have independent live identities.
  // Until the first render the reader has no bookmark bar to reset. The
  // rendered event supplies both owners, including a signed-out empty string.
  let notifiedAccount;
  if (chrome.storage.onChanged) {
    let accountGen = 0;
    let pendingIdentityChanges = Object.create(null);
    const refreshIdentities = async (changes, area) => {
      if (area !== "sync" && area !== "local") return;
      if (!(changes.personalLibraryAccount || pbpBookmarkSettingsChanged(changes) || changes.optSyncEnabled || changes.syncApiKeys)) return;
      const flags = typeof pbpReadSecretSyncState === "function" && chrome.storage?.sync
        ? await pbpReadSecretSyncState({ persistInferredState: false }).catch((error) => {
            console.warn("[preview] routing state read failed:", error?.name, error?.message);
            return null;
          })
        : null;
      const filtered = Object.create(null);
      for (const [key, change] of Object.entries(changes)) {
        if (!change) continue;
        if (key !== PBP_BOOKMARK_CONNECT_MARK_KEY && change.oldValue === change.newValue) continue;
        if (flags) {
          const mainArea = flags.optSyncEnabled ? "sync" : "local";
          const secretArea = pbpSecretRoutingActive(flags.optSyncEnabled, flags.syncApiKeys) ? "local" : mainArea;
          let keep = false;
          if (key === "optSyncEnabled" || PBP_BOOKMARK_DEVICE_KEYS.includes(key)) keep = area === "local";
          else if (key === "syncApiKeys") keep = flags.optSyncEnabled && area === "sync";
          else if (API_KEY_FIELDS.includes(key)) keep = area === secretArea;
          else if (key === "personalLibraryAccount" || PBP_BOOKMARK_SETTING_KEYS.includes(key)) keep = area === mainArea;
          if (!keep) continue;
        }
        filtered[key] = change;
      }
      if (!Object.keys(filtered).length) return;
      Object.assign(pendingIdentityChanges, filtered);
      const gen = ++accountGen;
      try {
        const [currentLibraryOwner, connection] = await Promise.all([pbpPersonalLibraryAccount(), pbpReadBookmarkConnection()]);
        if (gen !== accountGen) return;
        if (currentLibraryOwner !== libraryOwner) {
          libraryOwner = currentLibraryOwner;
          if (notifiedAccount !== undefined) document.dispatchEvent(new CustomEvent("pbp:account-changed", {detail:Object.freeze({account:libraryOwner})}));
        }
        if (connection.account !== bookmarkAccount || slotPending) await retireBookmarkMetadata(connection.account);
        if (gen !== accountGen) return;
        const mergedChanges = pendingIdentityChanges;
        pendingIdentityChanges = Object.create(null);
        if (notifiedAccount === undefined) return;
        // A superseding notification still owes the reader an undelivered
        // account change. Retrying a cache write alone must not close edits.
        if (bookmarkAccount !== notifiedAccount) {
          notifiedAccount = bookmarkAccount;
          document.dispatchEvent(new CustomEvent("pbp:bookmark-account-changed", {detail:{url,bookmarkUrl,title,account:bookmarkAccount}}));
        } else if (bookmarkAccount && pbpBookmarkConnectionChanged(mergedChanges, connection.service)) {
          // Same account, other connection settings (gateway, rotated token):
          // only the fact is passed on, never a credential. A Connect that
          // stores the same values still writes the local bookmarkConnectMark.
          document.dispatchEvent(new CustomEvent("pbp:bookmark-connection-changed", {detail:{url,bookmarkUrl,title,account:bookmarkAccount}}));
        }
      } catch (error) { console.warn("[preview] identity refresh failed:", error?.name, error?.message); }
    };
    chrome.storage.onChanged.addListener(refreshIdentities);
    chrome.storage.onChanged.removeListener?.(_onBootIdentityChange);
    // Replay only when an external identity/routing change fired during the
    // initial read (skipping pbpPersonalLibraryAccount's own first-boot seed).
    for (const evt of _bootIdentityChanges) {
      const bootKeys = Object.keys(evt.changes);
      const isSelfSeedOnly = bootKeys.length === 1
        && bootKeys[0] === "personalLibraryAccount"
        && evt.changes.personalLibraryAccount?.newValue === libraryOwner;
      if (!isSelfSeedOnly) {
        void refreshIdentities(evt.changes, evt.area);
      }
    }
    _bootIdentityChanges = [];
  } else {
    chrome.storage.onChanged?.removeListener?.(_onBootIdentityChange);
  }

  // Engine-switch plumbing, hoisted above the pending-extraction branch so a failed
  // shortcut/reload attempt can offer a working Defuddle<->Jina escape hatch (below)
  // instead of only the later "switch engine on an already-rendered article" control
  // that reuses these same functions/elements further down.
  const sourceEl = document.getElementById("source-badge");
  const engineStatusEl = document.getElementById("engine-status");
  const srcUrlForSwitch = url || "";
  function setEngineStatus(text, isError) {
    if (!engineStatusEl) return;
    engineStatusEl.textContent = text || "";
    engineStatusEl.classList.toggle("error", !!isError);
  }
  function engineLabel(e) {
    if (e === "jina") return "Jina Reader";
    if (e === "deepseek") return "DeepSeek Fetch";
    return "Defuddle";
  }
  function deepseekUnavailableReason(rawUrl) {
    if (typeof pbpIsLocalDocUrl === "function" && pbpIsLocalDocUrl(rawUrl)) return "protocol";
    if (!/^https?:\/\//i.test(rawUrl)) return "protocol";
    if (rawUrl.length > 8192) return "invalid_url";
    try {
      const u = new URL(rawUrl);
      if (!u.hostname || u.username || u.password) return "invalid_url";
      return "";
    } catch (_) {
      // swallow-ok: URL parser validates rawUrl syntax
      return "invalid_url";
    }
  }
  function engineUnavailable(e) {
    if (typeof pbpIsLocalDocUrl === "function" && pbpIsLocalDocUrl(srcUrlForSwitch)) return true;
    if (e === "jina") return !/^https?:\/\//i.test(srcUrlForSwitch);
    if (e === "deepseek") return !_pbpReaderHasDeepseekKey || !!deepseekUnavailableReason(srcUrlForSwitch);
    if (srcTabId) return false;
    return !(info.historyReopen === true &&
      typeof pbpReaderHistoryRequestableOrigin === "function" &&
      !!pbpReaderHistoryRequestableOrigin(sourceTabUrl || url));
  }
  // Top-level pbpEngineErrText owns the code -> copy table (testable on the
  // file:// pages); `engine` = the engine that was tried.
  function friendlyEngineErr(r, engine) { return pbpEngineErrText(r, engine); }
  function applyAvailability(curEngine) {
    if (!sourceEl) return;
    sourceEl.querySelectorAll(".src-seg").forEach((seg) => {
      const e = seg.getAttribute("data-engine");
      const active = e === curEngine;
      if (e === "deepseek") seg.hidden = !_pbpReaderHasDeepseekKey && !active;
      const unavail = engineUnavailable(e) && !active;
      seg.classList.toggle("active", active);
      seg.setAttribute("aria-pressed", active ? "true" : "false");
      // Structural unavailability is aria-disabled, NOT the disabled property
      // -- the same choice the img-fix button and md-reader.js's typo steps
      // already document. A disabled control gets no pointer events in
      // Chromium, so the explanatory title below never shows its tooltip, and
      // it leaves the tab order, so a screen-reader user cannot reach the
      // explanation either. Both click guards read the attribute instead.
      // Also release the temporary switch lock on every terminal path.
      seg.disabled = false;
      if (unavail) seg.setAttribute("aria-disabled", "true");
      else seg.removeAttribute("aria-disabled");
      if (!active && !unavail) seg.title = t("mdEngineSwitchTo", engineLabel(e));
      else if (unavail && e === "local") seg.title = t("mdEngineTabGone");
      else if (unavail && e === "jina") seg.title = t("mdEngineJinaNeedsHttp");
      else if (unavail && e === "deepseek") {
        const reason = deepseekUnavailableReason(srcUrlForSwitch);
        if (reason) seg.title = t(reason === "protocol" ? "mdEngineDeepseekNeedsHttp" : "mdEngineDeepseekInvalidUrl");
        else seg.removeAttribute("title");
      }
      else seg.removeAttribute("title");
    });
  }

  // Why a transcript commit happened. The reason rides BOTH lifecycle events
  // because subsystems have to tell "the same spoken words, now punctuated"
  // apart from "a different language track": an AI punctuation pass conserves
  // every non-punctuation character (so a highlight can be re-anchored across
  // it), a track switch conserves nothing. Unknown reasons collapse to
  // "legacy" -- every downstream relaxation is opt-in per reason, so an
  // unrecognized one must never unlock one.
  const VIDEO_COMMIT_REASONS = new Set(["video-track-switch", "video-ai-punctuation", "video-promotion", "legacy"]);
  // How a committed article reaches the screen ON THIS PAGE. Assigned exactly
  // once, by whichever shell finished initializing:
  //   * the full article runtime (far below, once the raw view exists)
  //     installs the in-place transaction -- no reload, so the player keeps
  //     playing and the reader keeps their position;
  //   * the pending/error shell and the empty-content shell install a reload:
  //     both RETURN before the article runtime is built, so there is no render
  //     pipeline, no TOC, no raw view and no AI index to swap into, and
  //     filling #rendered-view alone would produce a page that looks like an
  //     article while missing half its functionality. Phase 2 of the spec
  //     (docs/superpowers/codex-in-place-replace-spec-2026-08-23.md, section
  //     "首次授权 promotion") turns that into a real runtime activation and
  //     deletes the last reload.
  // null = neither has finished yet; the payload is still written, and the
  // committer says so rather than silently doing nothing.
  let _applyArticleCommit = null;
  // Serial lock, no queue: two overlapping commits would interleave A's
  // storage write with B's DOM swap and leave the page disagreeing with its
  // own payload.
  let _commitInFlight = false;

  // Single writer for "the transcript becomes this page's article". Defined
  // here, not in md-video.js, so the rewritten payload keeps this page's
  // account/tags/description contract intact (owner isolation): callers pass
  // markdown and a title only, never account/tags/description. Writes the
  // transcript as the canonical markdown and then REPLACES THE ARTICLE IN
  // PLACE -- rail, exports, Ask, and translation carry on against the new
  // text. Callers: the pending/restore branch below (extraction failed on a
  // video page but captions exist) and md-video.js's track-switch,
  // AI-punctuation and first-run promotion passes.
  // videoTranscript marks the payload as ALREADY being a transcript, so an F5
  // keeps this exact markdown instead of re-deriving one from the session
  // (which would silently drop the AI punctuation).
  // videoDescriptionMd carries the extracted description ALONGSIDE it: the
  // description is not recoverable from a transcript payload (the extraction
  // that produced it is long gone), so dropping it here would empty the
  // collapsed description block on every commit.
  // videoState carries the caption runtime's own state (segments, selected
  // track, AI paragraphs) so an F5 restores the timeline instead of re-fetching
  // a heuristic default track; undefined until the video layer passes it.
  // Returns true only when the payload was written (and, where a runtime
  // exists, the article swapped), so callers can fall back when storage
  // refuses the write.
  // opts.aiPunct=true marks the markdown as carrying a PAID AI-punctuation
  // pass: the AI button is suppressed only for those (paying twice for the
  // same track would be the bug), while heuristic-tier commits (first-run
  // promotion, track switches) keep the upgrade on offer. The third argument
  // used to be that bare boolean; legacy callers still work.
  window.pbpVideoCommitTranscript = async (transcriptMd, fallbackTitle, opts) => {
    const o = (opts && typeof opts === "object") ? opts : { aiPunct: opts === true, reason: "legacy" };
    const aiPunct = o.aiPunct === true;
    const reason = VIDEO_COMMIT_REASONS.has(o.reason) ? o.reason : "legacy";
    if (o.reason != null && reason !== o.reason) {
      console.warn("[pbp-video] commit: unknown reason", String(o.reason), "-- treated as legacy");
    }
    const md = transcriptMd == null ? "" : String(transcriptMd);
    if (!md.trim()) return false;
    if (_commitInFlight) {
      console.warn("[pbp-video] commit refused: another commit is still in flight");
      return false;
    }
    _commitInFlight = true;
    try {
      // (1) Pre-render validation, through our OWN renderMarkdown() call.
      // renderArticleContent() renders and commits in one breath and so cannot
      // serve as the validator: by the time it threw, storage would already be
      // ahead of the DOM. The extra parse buys "a throw here leaves storage AND
      // the article untouched". Same md-convert.js entry point the render uses
      // -- the single sanitize point is unchanged.
      let probe = "";
      try { probe = renderMarkdown(md); }
      catch (e) {
        console.warn("[pbp-video] commit rejected: markdown render failed:", (e && e.name) || "", (e && e.message) || e);
        return false;
      }
      if (!probe || !String(probe).trim()) {
        console.warn("[pbp-video] commit rejected: markdown rendered to nothing");
        return false;
      }
      // Read BEFORE pbpVideoDoc is rewritten below -- that object is the only
      // place the extracted description still exists.
      const descMd = (window.pbpVideoDoc && window.pbpVideoDoc.descriptionMarkdown) || "";
      // (2) Persist first, swap second: once this resolves true, storage, the
      // in-memory canonical markdown and the DOM all agree, so an F5 taken at
      // any later moment lands on exactly what is on screen. Field-for-field
      // the same record the bootstrap re-writes for a committed page (see
      // _restoreRecord below) -- the two shapes have to stay in step or a
      // reload silently drops whatever only one of them carries.
      // Same-slot stranger check (audit B6): a duplicated preview tab shares
      // this slot. If a record with a DIFFERENT page nonce landed after this
      // page loaded, that page owns the slot now -- overwriting it would
      // clobber its article and fork what an F5 restores. This page keeps
      // its in-memory article; only the persistence is refused.
      const videoReaderTabId = _initialVideoTabId ?? await _videoReaderTabId();
      const slotSaved = await _pbpWithPreviewSlotLock(async () => {
        let cur;
        try {
          cur = (await chrome.storage.local.get(MP_KEY))[MP_KEY];
        } catch (e) {
          console.warn("[pbp-video] commit refused: slot ownership read failed:", (e && e.name) || "", (e && e.message) || e);
          return false;
        }
        if (_isStrangerSlotRecord(cur)) {
          console.warn("[pbp-video] commit refused: another preview page wrote this slot after we loaded");
          return false;
        }
        try {
          await chrome.storage.local.set({
            [MP_KEY]: {
              markdown: md, title: title || fallbackTitle || "",
              videoTranscript: true, videoReaderTabId,
              videoAiPunct: aiPunct,
              videoState: o.videoState,
              videoDescriptionMd: descMd,
              url, baseUrl, sourceTabUrl, tabId: srcTabId,
              source: pbpNormalizeExtractEngine(source),
              // The article's own metadata from the handoff (byline, date, hero
              // image, page language): exports and the reading language read it
              // from the payload, so a transcript that dropped it lost all four
              // export fields and its lang on the next F5.
              author, published, site, image, lang: info.lang || "",
              sourceIncognito, ...handedBookmarkUrl, bookmarkDraft, account: bookmarkAccount, tags, description: bookmarkNotes,
              ts: _nextVideoSlotTs(cur),
              nonce: _pageNonce
            }
          });
          return true;
        } catch (e) {
          // quota / corrupt area -- keep the panel as-is; Copy still works
          console.warn("[pbp-video] commit rejected: storage write failed:", (e && e.name) || "", (e && e.message) || e);
          return false;
        }
      });
      if (!slotSaved) return false;
      // The video panel reads this doc synchronously (AI-button suppression,
      // the collapsed description, the committed auto-load branch), so it must
      // describe the article that is about to be on screen -- and must match
      // the shape the committed-payload bootstrap builds on F5, or the same
      // page would behave differently before and after a reload.
      window.pbpVideoDoc = { kind: "video-transcript", descriptionMarkdown: descMd, committed: true, aiPunct };
      // (3)-(5): revision bump, will-replace, canonical + DOM, replaced.
      if (typeof _applyArticleCommit === "function") _applyArticleCommit(md, { reason, aiPunct, videoState: o.videoState });
      else console.warn("[pbp-video] commit: no article runtime on this page yet -- payload written, the caller has to surface it");
      if (!sourceIncognito && typeof pbpReaderHistoryRecord === "function") {
        void pbpReaderHistoryRecord({
          url, sourceTabUrl, title: title || fallbackTitle || "", site,
          engine: pbpNormalizeExtractEngine(source), isVideo: true, lastKey: k || "", sourceIncognito
        });
      }
      return true;
    } finally {
      // Every exit path, throws included: a lock leaked here would refuse
      // every later commit for the life of the page.
      _commitInFlight = false;
    }
  };

  // Shortcut opens the preview INSTANTLY with a pending placeholder, then the
  // preview drives extraction via the reextract path (so the tab appears immediately
  // even when Jina needs a network round-trip). On success the SW has written the
  // full md_preview_data, so we reload into the normal render path.
  if (info.pending || info.restore) {
    // Shell mode. renderErrorState drops body.md-empty so the rail (the engine
    // switch above all) stays reachable, which also exposes md-preview.html's
    // static Export block and the Raw/Rendered toggle -- and every one of those
    // controls is wired AFTER this branch's return, so they are lit but dead.
    // The class hides exactly those two; the title, URL, engine badge, engine
    // status and the retry button are what the reader can actually act on here,
    // and the video panel (mounted onto this same shell below) stays visible
    // because it IS wired. Added once, never removed: every path out of this
    // branch reloads the page.
    document.body.classList.add("md-shell");
    const titleEl0 = document.getElementById("preview-title");
    if (titleEl0) { titleEl0.textContent = title || t("mdPreviewUntitled"); titleEl0.title = title || ""; }
    fillPreviewUrl(url, ocrFileName || title); // otherwise the shell's "open the original page" link stays href="#" with no text
    document.title = (title || "Markdown") + " — " + t("tabReader"); // the page is "Reader" everywhere now (batch 2 B4)
    // video-mode BEFORE any extraction work: the page is a watch page no
    // matter how the extraction turns out, so the shell should not spend the
    // whole (possibly slow) attempt styled as an ordinary article and then
    // reflow. pbpVideoDetect ships in shared.js (loaded before this file),
    // so the class is deterministic here; the typeof guard stays as a
    // no-cost safety net, and the post-failure path re-adds the class once
    // the barrier has passed.
    if (typeof pbpVideoDetect === "function" && pbpVideoDetect(sourceTabUrl || url)) {
      document.body.classList.add("video-mode");
      // Warm the lazy video module in parallel with extraction — by the time
      // the mount points below await it, the fetch is usually done.
      ensureVideoModule().catch(() => { /* swallow-ok: speculative video module preload; actual mount awaits and logs on failure */ });
    }
    pbpReaderSchemeVideoSettled();

    // One function drives the initial attempt, the error state's retry button, and the
    // rail's engine-switch badge clicks — all funnel back through the same
    // reextractMarkdown message, never a separate channel.
    info.engine = (!_pbpReaderHasDeepseekKey && pbpNormalizeExtractEngine(info.engine) === "deepseek")
      ? "local"
      : pbpNormalizeExtractEngine(info.engine);
    let attemptedEngine = info.engine;
    let inFlight = false;
    _onDeepseekKeyChanged = () => {
      if (!inFlight) applyAvailability(attemptedEngine);
    };
    const shellPermissionMissing = new Set();
    // An explicit history open may prepare its first tab. A failed restore
    // must wait for a click, including after another reload of the error page.
    const nonIncognito = !sourceIncognito && !chrome.extension?.inIncognitoContext;
    let needsLocalTab = nonIncognito && !srcTabId && info.historyReopen === true && !info.localSourceUnavailable;
    async function updateLocalSource(fields) {
      return _pbpWithPreviewSlotLock(async () => {
        const cur = (await chrome.storage.local.get(MP_KEY))[MP_KEY];
        if (!cur || !(cur.pending || cur.restore) || _isStrangerSlotRecord(cur) ||
            cur.tabId !== srcTabId || cur.url !== url || (cur.sourceTabUrl || cur.url) !== sourceTabUrl) return false;
        await chrome.storage.local.set({ [MP_KEY]: { ...cur, ...fields } });
        info.localSourceUnavailable = fields.localSourceUnavailable;
        return true;
      }).catch(e => {
        console.warn("[reader-history] source slot update failed:", e?.name, e?.message);
        return false;
      });
    }
    async function retryExtract(engine, failure) {
      if (inFlight) return;
      inFlight = true;
      try {
        if ((engine === "jina" || engine === "deepseek") && failure && failure.error === "host_permission") {
          if (!await pbpRequestEngineHostPermission(engine)) return;
          shellPermissionMissing.delete(engine);
        } else if (engine === "local" && needsLocalTab && typeof pbpReaderHistoryRequestableOrigin === "function") {
          const reqOrigin = pbpReaderHistoryRequestableOrigin(sourceTabUrl || url);
          if (reqOrigin && chrome.permissions?.request) {
            let granted = false;
            try { granted = await chrome.permissions.contains({ origins: [reqOrigin] }); }
            catch (e) { console.warn("[reader-history] retry permission check failed:", e?.name, e?.message); }
            if (!granted) {
              try { granted = await chrome.permissions.request({ origins: [reqOrigin] }); }
              catch (e) { console.warn("[reader-history] retry permission request failed:", e?.name, e?.message); granted = false; }
            }
            if (!granted) return;
          }
        }
      } finally {
        inFlight = false;
      }
      await attemptExtract(engine);
    }
    async function ensureHistoryLocalTab() {
      const target = sourceTabUrl || url;
      const reqOrigin = typeof pbpReaderHistoryRequestableOrigin === "function"
        ? pbpReaderHistoryRequestableOrigin(target)
        : "";
      if (!reqOrigin) return { ok: false, error: "tab_unavailable" };
      let allowed = false;
      try { allowed = await chrome.permissions.contains({ origins: [reqOrigin] }); }
      catch (e) { console.warn("[reader-history] local permission check failed:", e?.name, e?.message); allowed = false; }
      if (!allowed) return { ok: false, error: "host_permission", pageOrigin: reqOrigin.replace(/\/\*$/, "") };

      let tab = null;
      let createdTabId = null;
      try {
        // Match patterns exclude fragments. Compare the full URL below,
        // including any hash route, within the already permitted origin.
        const tabs = await chrome.tabs.query({ url: reqOrigin });
        if (Array.isArray(tabs)) tab = tabs.find((row) => row && row.url === target && !row.incognito) || null;
        if (!tab) {
          tab = await chrome.tabs.create({ url: target, active: false });
          createdTabId = tab && tab.id != null ? tab.id : null;
        }
        if (!tab || tab.id == null) return { ok: false, error: "tab_unavailable" };
        if (tab.status !== "complete") {
          await new Promise((resolve, reject) => {
            const timeout = setTimeout(() => finish(new Error("source_load_timeout")), 30000);
            const onUpdated = (id, change) => { if (id === tab.id && change.status === "complete") finish(); };
            const onRemoved = (id) => { if (id === tab.id) finish(new Error("tab_removed")); };
            function finish(err) {
              clearTimeout(timeout);
              try { chrome.tabs.onUpdated.removeListener(onUpdated); } catch (_) { /* swallow-ok: listener teardown best-effort */ }
              try { chrome.tabs.onRemoved?.removeListener?.(onRemoved); } catch (_) { /* swallow-ok: listener teardown best-effort */ }
              if (err) reject(err); else resolve();
            }
            chrome.tabs.onUpdated.addListener(onUpdated);
            chrome.tabs.onRemoved?.addListener?.(onRemoved);
            chrome.tabs.get(tab.id).then((cur) => { if (cur && cur.status === "complete") finish(); }, finish);
          });
        }
        const current = await chrome.tabs.get(tab.id);
        const curOrigin = current && typeof current.url === "string"
          ? (typeof pbpReaderHistoryRequestableOrigin === "function" ? pbpReaderHistoryRequestableOrigin(current.url) : "")
          : "";
        if (!curOrigin || curOrigin !== reqOrigin || current.incognito || (createdTabId == null && current.url !== target)) {
          if (createdTabId != null) {
            try { await chrome.tabs.remove(createdTabId); }
            catch (e) { console.warn("[reader-history] navigated temp tab close failed:", e?.name, e?.message); }
          }
          return { ok: false, error: "tab_navigated" };
        }
        if (!await updateLocalSource({ tabId: current.id, sourceTabUrl: current.url, localSourceUnavailable: false })) {
          if (createdTabId != null) await chrome.tabs.remove(createdTabId);
          return { ok: false, error: "slot_changed" };
        }
        srcTabId = current.id;
        sourceTabUrl = current.url;
        needsLocalTab = false;
        return { ok: true };
      } catch (e) {
        console.warn("[reader-history] local source tab open failed:", e?.name, e?.message);
        if (createdTabId != null) {
          try { await chrome.tabs.remove(createdTabId); }
          catch (e2) { console.warn("[reader-history] failed temp tab close failed:", e2?.name, e2?.message); }
        }
        return { ok: false, error: "tab_unavailable" };
      }
    }
    // Embedded-frame pass (2026-08-25): the top document had nothing, but the
    // extractor reported one large cross-origin https frame. The button in the
    // error shell asks for THAT exact origin (a user gesture, the only way a
    // first grant is ever requested here -- same rule as the caption origins)
    // and, once granted, re-runs extraction with the frame pass on. Declining
    // just leaves the error shell in place.
    async function grantFrameAndRetry(engine, frameOrigin) {
      if (inFlight) return;
      inFlight = true;
      let granted = false;
      try {
        granted = await chrome.permissions.request({ origins: [frameOrigin + "/*"] });
      } catch (_) { /* swallow-ok: Chrome permissions API rejection is treated as ungranted */  granted = false; }
      finally { inFlight = false; }
      if (!granted) return;
      // The origin rides along so the Service Worker binds the frame pass to
      // exactly the grant the user just made (Codex 2026-08-26).
      await attemptExtract(engine, { frame: true, frameOrigin });
    }
    async function attemptExtract(engine, opts) {
      // A committed transcript page must never be re-extracted from this
      // shell (audit B4): the reextract success path would overwrite the
      // transcript payload with a plain extraction and reload over it.
      if (window.pbpVideoDoc && window.pbpVideoDoc.committed === true) return;
      engine = pbpNormalizeExtractEngine(engine);
      inFlight = true;
      attemptedEngine = engine;
      _pbpRetryLocalSource = null;
      applyAvailability(engine);
      if (sourceEl) {
        sourceEl.setAttribute("aria-busy", "true");
        sourceEl.querySelectorAll(".src-seg").forEach((s) => {
          s.classList.toggle("loading", s.getAttribute("data-engine") === engine);
        });
      }
      renderLoadingState(
        t("mdEngineExtracting", engineLabel(engine)),
        engine === "jina" ? t("mdEngineExtractingNoteJina") : (engine === "deepseek" ? t("mdEngineExtractingNoteDeepseek") : "")
      );
      let pr;
      // Once a retry or engine switch is underway, another history click
      // should focus this reader, not replace it while extraction is pending.
      // On reload a remote attempt cannot restore the missing source. Keep
      // the local switch actionable without opening a tab in the background.
      if (engine !== "local" && info.localSourceUnavailable && nonIncognito) needsLocalTab = true;
      if (info.localSourceUnavailable && !await updateLocalSource({ localSourceUnavailable: false })) {
        pr = { ok: false, error: "slot_changed" };
      }
      if (!pr && engine === "local" && needsLocalTab) {
        const prep = await ensureHistoryLocalTab();
        if (!prep.ok) pr = prep;
      }
      if (!pr) {
        try {
          pr = await chrome.runtime.sendMessage({
            type: "reextractMarkdown", tabId: srcTabId, url, engine, sourceTabUrl,
            account: bookmarkAccount, tags, description: bookmarkNotes, k,
            ..._reextractSlot,
            frame: !!(opts && opts.frame), // embedded-frame pass, only from grantFrameAndRetry
            frameOrigin: (opts && typeof opts.frameOrigin === "string") ? opts.frameOrigin : ""
          });
        } catch (_diagErr) { console.warn("[md-preview] reextract message failed:", typeof pbpSafeErrorName === "function" ? pbpSafeErrorName(_diagErr) : "Error");  pr = { ok: false, error: "network" }; }
      }
      // inFlight stays HELD past this point (audit B4): the old release here
      // let a .src-seg retry or engine switch run concurrently with the
      // video branch's caption session and payload writes below, racing two
      // writers for MP_KEY. Non-video pages release right after detection;
      // video pages hold it until this attempt's terminal decision.
      if (pr && pr.ok) { location.reload(); return; }
      if (sourceEl) {
        sourceEl.removeAttribute("aria-busy");
        sourceEl.querySelectorAll(".src-seg").forEach((s) => s.classList.remove("loading"));
      }
      if ((engine === "jina" || engine === "deepseek") && pr && pr.error === "host_permission") shellPermissionMissing.add(engine);
      else shellPermissionMissing.delete(engine);
      // An empty top document with one dominant cross-origin https frame:
      // offer the grant-and-retry for exactly that origin (see grantFrameAndRetry)
      // instead of the bare "no content" shell. Origin string only, https only.
      const frameOrigin = (() => {
        if (!pr || pr.ok || typeof pr.frameOrigin !== "string") return "";
        // True origin form only (URL parse + origin === input): no wildcard,
        // path, query or credentials can ride into the permission request.
        try { const u = new URL(pr.frameOrigin); return (u.protocol === "https:" && u.origin === pr.frameOrigin) ? u.origin : ""; }
        catch (_) { /* swallow-ok: untrusted or relative URL string fails URL parse cleanly */  return ""; }
      })();
      if (frameOrigin) {
        let host = frameOrigin;
        try { host = new URL(frameOrigin).host; } catch (_) { /* swallow-ok: untrusted or relative URL string fails URL parse cleanly */ }
        renderErrorState(t("mdPreviewFrameHint", host), () => grantFrameAndRetry(attemptedEngine, frameOrigin), true, null, url);
      } else if (
        _pbpReaderCanImportOcr() &&
        attemptedEngine === "local" &&
        typeof pbpIsOcrCandidateUrl === "function" &&
        pbpIsOcrCandidateUrl(url) &&
        typeof pbpOcrRenderPanel === "function" &&
        !(typeof pbpVideoDetect === "function" && pbpVideoDetect(sourceTabUrl || url))
      ) {
        const sourceDetails = document.getElementById("reader-source-details");
        if (sourceDetails && (!engineUnavailable("jina") || !engineUnavailable("deepseek"))) sourceDetails.open = true;
        attemptedEngine = "";
        applyAvailability("");
        const activeOcrEngines = typeof pbpOcrGetConfiguredEngines === "function" ? pbpOcrGetConfiguredEngines() : [];
        setEngineStatus(_ocrStatusLabel(activeOcrEngines[0] || "deepseek"), false);
        pbpOcrRenderPanel({
          mode: "online", url, title, sourceTabUrl, bookmarkUrl, site,
          sourceIncognito, bookmarkDraft, account: bookmarkAccount, tags, description: bookmarkNotes
        });
        inFlight = false;
        return;
      } else {
        // A reader tab can still be open but show only this error. Tell the
        // other history entry points to heal it, preserving live articles and
        // in-progress extractions. Never reopen a private source in a normal tab.
        // A failed fallback or missing grant did not restore the lost tab.
        const canReopen = pr?.error !== "slot_changed" && (needsLocalTab ||
          (engine === "local" && (pr?.error === "tab_unavailable" || pr?.error === "tab_navigated")))
          && nonIncognito && !document.body.classList.contains("video-mode")
          && !!pbpReaderHistoryRequestableOrigin(sourceTabUrl);
        if (canReopen) {
          needsLocalTab = true;
          _pbpRetryLocalSource = () => retryExtract("local", pr);
          await updateLocalSource({ localSourceUnavailable: true });
        }
        // The other engine, when this page can use it: Defuddle needs the
        // source tab, Jina / DeepSeek an http(s) URL (engineUnavailable). The rail's
        // engine switch lives in the collapsed "Source and extraction tools"
        // section, so it is opened too -- both ways out are then on screen.
        const altCandidates = attemptedEngine === "local"
          ? ["jina", "deepseek"]
          : (attemptedEngine === "deepseek" ? ["local", "jina"] : ["local", "deepseek"]);
        const otherEngine = altCandidates.find((c) => !engineUnavailable(c)) || "";
        const alt = !otherEngine ? null
          : { label: t("mdEngineSwitchTo", engineLabel(otherEngine)), run: () => retryExtract(otherEngine, null) };
        const sourceDetails = document.getElementById("reader-source-details");
        if (alt && sourceDetails) sourceDetails.open = true;
        renderErrorState(
          friendlyEngineErr(pr, attemptedEngine),
          () => retryExtract(attemptedEngine, pr),
          pr && pr.error === "host_permission",
          alt,
          url,
          pbpExtractFailPrimary(pr && pr.error, attemptedEngine, !!alt, canReopen && engine === "local")
        );
      }
      // Video pages reach HERE, not the canonical-markdown guard further down:
      // a bilibili/YouTube watch page has no article to extract, so the
      // extraction reports "empty" and this branch renders the error and
      // returns. Mount the panel over that error shell too -- for a video page
      // the video IS the content, so "extraction failed" is not the whole
      // story. (Fixing only the later guard is why bilibili still showed a
      // bare error after the previous round.)
      // md-video.js stopped being a defer script when it went lazy
      // (ensureVideoModule above); the chain waited for here is the rest of
      // md-preview.html's defer list, which continues past this file through
      // md-ai-core / md-translate / md-dict / md-ask / md-highlight /
      // md-vocab-echo / md-reader / md-skim. This async flow can resume ahead
      // of them (storage/sendMessage round-trips vary), and the typeof guards
      // then silently skipped the mount -- the intermittent "no panel" of six
      // device rounds. The pbpVideo* globals probed below come from the lazy
      // module instead and stay typeof-guarded; ensureVideoModule() is awaited
      // before the mount itself.
      await pbpDeferredScriptsReady;
      // Extraction dead-ended, but on a video page the transcript IS the
      // article: try the capture session and, when it yields captions,
      // rebuild the page THROUGH the canonical payload + reload so the normal
      // path (rail, TOC, exports, Ask, translation) runs on the transcript.
      // Reloads exactly ONCE and only with segments: the payload written is a
      // full one, so the reloaded page never re-enters this branch.
      const vDetectedErr = typeof pbpVideoDetect === "function" ? pbpVideoDetect(sourceTabUrl || url) : null;
      if (vDetectedErr) {
        document.body.classList.add("video-mode");
        // The warm-up started at the top of this branch need not be done yet,
        // and every probe below (the capture session, the transcript and
        // state builders) is an md-video.js global: wait for it first, or a
        // late module silently skips the caption attempt.
        try { await ensureVideoModule(); }
        catch (e) { console.warn("[pbp-video] module load failed on error shell:", (e && e.name) || "", (e && e.message) || e); }
        // inFlight is still held from the dispatch above (audit B4).
        let committed = false;
        let vSession = null;
        if (pr?.error !== "slot_changed" && typeof window.pbpPrepareVideoSession === "function") {
          try { vSession = await window.pbpPrepareVideoSession({ pageUrl: sourceTabUrl || url, tabId: srcTabId }); }
          catch (e) { console.warn("[pbp-video] session failed on error shell:", (e && e.message) || e); }
        }
        if (vSession && vSession.granted && vSession.segments && vSession.segments.length
            && typeof pbpVideoTranscriptMarkdown === "function" && typeof pbpVideoTranscriptMeta === "function") {
          // audit B1: this commit used to pass no videoState at all, so the
          // committed page could never hydrate -- every later F5 re-fetched
          // captions over the network and re-derived the default track.
          // Same state constructor as the panel's promotion commit.
          const commitMeta = pbpVideoTranscriptMeta(vSession, title, sourceTabUrl || url);
          const vState = typeof pbpVideoStateBuild === "function" ? pbpVideoStateBuild({
            detected: vDetectedErr, track: vSession.track || null, tracks: vSession.tracks || [],
            segments: vSession.segments, aiParas: null, wasUnpunct: vSession.wasUnpunct === true,
            aiPunct: false, meta: commitMeta
          }) : undefined;
          committed = await window.pbpVideoCommitTranscript(
            pbpVideoTranscriptMarkdown(vSession.segments, commitMeta),
            title || "",
            { aiPunct: false, reason: "video-promotion", videoState: vState }
          );
        }
        if (committed) {
          // PHASE-1 BOUNDARY. The committer no longer reloads -- replacing the
          // article in place is the whole point of this campaign -- but this
          // shell returns long before the article runtime is built, so the
          // transcript it just persisted has no pipeline to be swapped into.
          // The reload therefore belongs to the caller, and here it is.
          location.reload();
          return; // reload under way; do not also mount the panel
        }
        // No captions in hand (audit B5b): rebuild THIS page as the
        // synthesized-article page instead of parking on the half shell. The
        // reloaded page's empty-content guard synthesizes the title+link
        // article and enters the FULL progressive runtime -- rail, exports,
        // engine-switch badges and the in-place promotion pipeline all exist
        // there, none of which this shell has. The caption auto-boot then
        // re-runs the chain with the runtime present.
        try {
          // Follow another writer only when it has supplied an article.
          // Reloading a rejected pending/restore record re-enters this shell.
          const ready = await _pbpWithPreviewSlotLock(async () => {
            const cur1 = (await chrome.storage.local.get(MP_KEY))[MP_KEY];
            if (!cur1) return false;
            if (pr?.error === "slot_changed" || _isStrangerSlotRecord(cur1)) {
              return !cur1.pending && !cur1.restore;
            }
            await chrome.storage.local.set({ [MP_KEY]: {
              markdown: "", title: title || "", url, baseUrl, sourceTabUrl, tabId: srcTabId,
              source: pbpNormalizeExtractEngine(attemptedEngine),
              sourceIncognito, ...handedBookmarkUrl, bookmarkDraft, account: bookmarkAccount, tags, description: bookmarkNotes,
              videoReaderTabId: _initialVideoTabId, ts: _nextVideoSlotTs(cur1), nonce: _pageNonce
            } });
            return true;
          });
          if (ready) location.reload();
          else {
            // A manual retry must read the new slot, not resubmit the stale nonce.
            inFlight = false;
            renderErrorState(friendlyEngineErr({ error: "slot_changed" }, attemptedEngine), () => location.reload(), false, null, url);
          }
          return;
        } catch (e) {
          console.warn("[pbp-video] shell payload rewrite failed:", (e && e.name) || "", (e && e.message) || e);
        }
        // Storage refused the rewrite: the old half shell is the fallback.
        // The panel about to mount can still promote the transcript later,
        // which needs a pbpVideoDoc to key off and a reload applier.
        if (!window.pbpVideoDoc) window.pbpVideoDoc = { kind: "video-fallback", descriptionMarkdown: "" };
        _applyArticleCommit = () => { location.reload(); };
        inFlight = false;
      } else {
        inFlight = false;
      }
      try { await ensureVideoModule(); } catch (_) { /* swallow-ok: load failure is reported once by the pbpVideoInit availability check below */ }
      if (typeof pbpVideoInit === "function") pbpVideoInit({ pageUrl: sourceTabUrl || url, title: title, tabId: srcTabId, account: libraryOwner });
      else console.warn("[pbp-video] mount unavailable: md-video.js failed to load");
      applyAvailability(attemptedEngine);
    }
    if (sourceEl) {
      sourceEl.querySelectorAll(".src-seg").forEach((seg) => {
        seg.addEventListener("click", () => {
          const e = seg.getAttribute("data-engine");
          if (inFlight || e === attemptedEngine || seg.getAttribute("aria-disabled") === "true") return;
          if (typeof pbpOcrAbortActive === "function") pbpOcrAbortActive("engine_switch");
          if (e === "local" && needsLocalTab) retryExtract(e, null);
          else if ((e === "jina" || e === "deepseek") && shellPermissionMissing.has(e)) retryExtract(e, { error: "host_permission" });
          else attemptExtract(e);
        });
      });
    }
    // The error shell (renderErrorState) drops body.md-empty so the rail --
    // engine switch above all -- stays reachable, which below 1000px also
    // paints the drawer hamburger. Wire the drawer here or that button is a
    // no-op: setupDrawer() runs only on the fully-rendered path further down,
    // and this branch returns before it. Wiring BEFORE the attempt (not before
    // the return) closes the window where the shell is on screen but dead:
    // renderErrorState paints while attemptExtract is still awaiting its own
    // video/caption follow-up. Registering twice is impossible -- a successful
    // attempt reloads the page instead of falling through.
    setupDrawer();
    const _isLocalOcr = info.localOcrReopen === true || (typeof pbpIsLocalDocUrl === "function" && pbpIsLocalDocUrl(url));
    const _isReopenedOnlineOcr = !_isLocalOcr && (
      info.ocrCachedReopen === true ||
      (_isOcrSource && info.ocrCandidate !== true)
    );
    const _isOnlineOcrCandidate = !_isLocalOcr && info.ocrCandidate === true;
    if (_isLocalOcr || _isReopenedOnlineOcr || _isOnlineOcrCandidate) {
      // Constrain lookup by explicit `info.ocrEngine` OR inferred engine from
      // legacy `source: "deepseek-ocr"` / `"mistral-ocr"` slots so an old tab
      // never silently switches to another engine's text after eviction (Codex R1-4).
      const _lookupEngine = ocrEngine;
      const _ocrLookupOpts = {};
      if (_lookupEngine === "deepseek" || _lookupEngine === "mistral") {
        _ocrLookupOpts.engine = _lookupEngine;
        if (info.ocrPurpose === "text_recognition" || info.ocrPurpose === "rich_layout_recognition") {
          _ocrLookupOpts.purpose = info.ocrPurpose;
        }
      }
      // Generic Library reopen (`source: "ocr"`, no saved ocrEngine): resolve
      // atomically in ONE IDB transaction so a concurrent variant write cannot
      // sneak between enumeration and read (Codex R1-5 + R2-6).
      let _cachedOcr = null;
      if (!_lookupEngine && (_isLocalOcr || _isReopenedOnlineOcr)
          && typeof pbpOcrDocsResolveByUrl === "function"
          && typeof pbpOcrRenderVariantChooser === "function") {
        const _resolved = await pbpOcrDocsResolveByUrl(url);
        if (_resolved.status === "multiple") {
          pbpOcrRenderVariantChooser({
            url, variants: _resolved.variants, title, sourceTabUrl, bookmarkUrl, site,
            sourceIncognito, bookmarkDraft, account: bookmarkAccount, tags, description: bookmarkNotes
          });
          return;
        }
        _cachedOcr = _resolved.doc || null;
      } else if (typeof pbpOcrDocsGet === "function") {
        _cachedOcr = Object.keys(_ocrLookupOpts).length
          ? await pbpOcrDocsGet(url, _ocrLookupOpts)
          : await pbpOcrDocsGet(url);
      }
      if (_cachedOcr && _cachedOcr.markdown) {
        const _cachedEngine = typeof pbpOcrNormalizeEngine === "function"
          ? pbpOcrNormalizeEngine(_cachedOcr.engine || _lookupEngine)
          : (_cachedOcr.engine === "mistral" ? "mistral" : "deepseek");
        const _cachedSource = typeof pbpOcrSourceForEngine === "function"
          ? pbpOcrSourceForEngine(_cachedEngine)
          : (_cachedEngine === "mistral" ? "mistral-ocr" : "deepseek-ocr");
        const _cachedMd = typeof pbpOcrSanitizeMarkdown === "function"
          ? pbpOcrSanitizeMarkdown(_cachedOcr.markdown)
          : _cachedOcr.markdown;
        const cachedMath = pbpMarkdownHasMath(_cachedMd);
        let slotRestored = false;
        let restoreWriteFailed = false;
        try {
          await _pbpWithPreviewSlotLock(async () => {
            const curOcr = (await chrome.storage.local.get(MP_KEY))[MP_KEY];
            if (_isStrangerSlotRecord(curOcr)) {
              slotRestored = Boolean(curOcr && !curOcr.pending && !curOcr.restore);
              return;
            }
            await chrome.storage.local.set({
              [MP_KEY]: {
                markdown: _cachedMd,
                math: cachedMath,
                title: title || _cachedOcr.fileName || "",
                url,
                baseUrl: _isLocalOcr ? "" : baseUrl,
                sourceTabUrl,
                ...handedBookmarkUrl,
                ocrFileName: _cachedOcr.fileName || ocrFileName,
                ocrEngine: _cachedEngine,
                ocrPurpose: _cachedOcr.purpose || ocrPurpose,
                ocrSha256: _cachedOcr.sha256 || ocrSha256,
                ocrMimeType: _cachedOcr.mimeType || ocrMimeType,
                ocrPageCount: _cachedOcr.pageCount || ocrPageCount,
                ocrTruncatedPages: Array.isArray(_cachedOcr.truncatedPages) ? _cachedOcr.truncatedPages : ocrTruncatedPages,
                ...(_isLocalOcr ? { localOcrReopen: true } : {}),
                source: _cachedSource,
                engine: "local",
                site: _isLocalOcr ? (_cachedOcr.fileName || site) : site,
                sourceIncognito,
                bookmarkDraft: _isLocalOcr ? null : bookmarkDraft,
                account: bookmarkAccount,
                tags: _isLocalOcr ? [] : tags,
                description: _isLocalOcr ? "" : bookmarkNotes,
                ts: Math.max(Date.now(), (Number.isFinite(curOcr?.ts) ? Number(curOcr.ts) : 0) + 1),
                nonce: _pageNonce
              }
            });
            slotRestored = true;
          });
        } catch (e) {
          restoreWriteFailed = true;
          console.warn("[md-preview] cached OCR slot restore failed:", (e && e.name) || "", (e && e.message) || e);
        }
        if (slotRestored) {
          location.reload();
          return;
        }
        if (restoreWriteFailed) {
          renderErrorState(t("mdPreviewFailed"), () => { location.reload(); }, false, null, _isLocalOcr ? "" : url);
          return;
        }
      }
      if (_isLocalOcr && typeof pbpOcrRenderPanel === "function") {
        pbpOcrRenderPanel({
          mode: "local",
          leadText: t("mdOcrEvictedLead"),
          preferredEngine: ocrEngine || undefined,
          preferredPurpose: info.ocrPurpose || undefined,
          sourceIncognito,
          expectedUrl: url,
        });
        return;
      }
      if ((_isReopenedOnlineOcr || (_pbpReaderCanImportOcr() && _isOnlineOcrCandidate)) && typeof pbpOcrRenderPanel === "function") {
        attemptedEngine = "";
        applyAvailability("");
        const activeOcrEngines = typeof pbpOcrGetConfiguredEngines === "function" ? pbpOcrGetConfiguredEngines() : [];
        const preferredEng = (ocrEngine && activeOcrEngines.includes(ocrEngine)) ? ocrEngine : (activeOcrEngines[0] || ocrEngine || "deepseek");
        setEngineStatus(_ocrStatusLabel(preferredEng), false);
        const sourceDetails = document.getElementById("reader-source-details");
        if (sourceDetails && (!engineUnavailable("jina") || !engineUnavailable("deepseek"))) sourceDetails.open = true;
        pbpOcrRenderPanel({
          mode: "online",
          leadText: _isReopenedOnlineOcr ? t("mdOcrEvictedOnlineLead") : "",
          preferredEngine: preferredEng,
          preferredPurpose: info.ocrPurpose || undefined,
          url, title, sourceTabUrl, bookmarkUrl, site,
          sourceIncognito, bookmarkDraft, account: bookmarkAccount, tags, description: bookmarkNotes
        });
        return;
      }
    }
    await attemptExtract(info.engine); // awaited so a synchronous throw here still reaches the IIFE's top-level .catch()
    return;
  }
  // Canonical Markdown: Defuddle HTML -> Turndown; Jina already gives MD.
  // Single source of truth for Raw view, Copy MD, Download .md, and Rendered.
  const _extractedMarkdownRaw = info.markdown || (info.contentHtml ? htmlToMarkdown(info.contentHtml, { baseUrl }) : "");
  const _extractedMarkdown0 = (_isOcrSource && typeof pbpOcrSanitizeMarkdown === "function")
    ? pbpOcrSanitizeMarkdown(_extractedMarkdownRaw)
    : _extractedMarkdownRaw;
  // Older OCR handoffs have the Markdown but no math flag.
  if (_isOcrSource && info.math === undefined) info.math = pbpMarkdownHasMath(_extractedMarkdown0);
  // Release the HTML handoff copy: it is only the fallback source for the line
  // above (markdown wins when present), and keeping it on `info` would pin a
  // string 3-5x the article's markdown size for the reader tab's lifetime.
  info.contentHtml = "";
  // Math pages only: repair scraped TeX once at the source so the live view,
  // TOC, translate blocks, and every export see the same normalized text.
  // Applied to the EXTRACTED text only -- a caption transcript carries no
  // scraped TeX, and normalizing it would only risk mangling plain speech.
  const _extractedMarkdown = (info.math && typeof pbpLatexNormalize === "function")
    ? pbpLatexNormalize(_extractedMarkdown0) : _extractedMarkdown0;

  // Video bootstrap. PROGRESSIVE (device round 3, plan 丙-甲): first paint no
  // longer waits for the caption chain. A non-committed watch page renders
  // the EXTRACTED text (the video description) as a "video-fallback" article
  // immediately -- 2s-class first paint instead of the 15s-class "Loading
  // subtitles" wall -- and pbpVideoInit's fallback auto-boot then runs the
  // caption session in the background; when captions land, the existing
  // first-run promotion commit upgrades the article IN PLACE through the
  // replacement pipeline (runtime-ready promotion is reload-free since the
  // in-place campaign). Committed payloads still hydrate synchronously (the
  // article is already decided; nothing here blocks on the network).
  {
    // md-video.js stopped being a defer script when it went lazy
    // (ensureVideoModule); the chain waited for here is the rest of
    // md-preview.html's defer list, which continues past this file (md-ai-core
    // through md-skim). This async flow can resume ahead of it, so wait before
    // probing.
    await pbpDeferredScriptsReady;
    const vDetected = typeof pbpVideoDetect === "function" ? pbpVideoDetect(sourceTabUrl || url) : null;
    if (vDetected) {
      document.body.classList.add("video-mode");
      // md-video.js's own globals come from the lazy load, and nothing on
      // this path has started it yet: the shell branch above is the only
      // early warm-up. Wait for it HERE, before the hydration gate
      // (pbpVideoStateValidate) and the placeholder title escaper below
      // probe for them -- without this they were never loaded in time, so
      // every F5 of a committed transcript declined hydration and refetched.
      // It must also finish before window.pbpVideoSession is written: the
      // module clears that global as it loads. A load failure keeps the
      // typeof guards below as the fail-closed fallback.
      try { await ensureVideoModule(); }
      catch (e) { console.warn("[pbp-video] module load failed before hydration:", (e && e.name) || "", (e && e.message) || e); }
      if (info.videoTranscript === true) {
        // This payload was written by pbpVideoCommitTranscript: the markdown
        // already IS the transcript (possibly AI-punctuated). Re-deriving one
        // from the session would throw that pass away. The description rides
        // along in the payload -- it cannot be re-extracted from here.
        window.pbpVideoDoc = { kind: "video-transcript", descriptionMarkdown: info.videoDescriptionMd || "", committed: true, aiPunct: info.videoAiPunct === true };
        // F5 HYDRATION (spec 「F5 持久化协议」). Without this the panel mounts
        // with no cached session, loadFlow() re-fetches captions over the
        // network and lands on the heuristically chosen DEFAULT track -- so a
        // reload silently threw away the track the reader chose and the
        // AI-punctuation paragraphs they paid for, while the article above the
        // timeline still showed both.
        //
        // FAIL CLOSED: pbpVideoStateValidate re-derives the transcript
        // markdown from segments + paragraphs + meta and demands it equal the
        // canonical article byte for byte (plus video identity and field
        // shapes). Anything short of that -- an older schema, a hand-edited
        // storage record, a bug in this file -- hydrates NOTHING, and the
        // panel falls back to today's refetch. A timeline that disagrees with
        // the article above it is worse than a refetch.
        //
        // Validated against _extractedMarkdown, not info.markdown: that is
        // the value canonicalMarkdown takes below, so the check is against
        // the article the reader actually gets, not against the raw record.
        const vState = info.videoState;
        // videoAiPunct (top level, what pbpVideoDoc above reads) and
        // videoState.aiPunct are two copies of one fact, written together by
        // every commit site. Nothing forces them to agree once the record is
        // on disk, and the AI-button suppression reads one while the gate
        // validates the other -- so make agreement a hydration precondition
        // and then use the top-level field as THE source (review F5).
        const vAiPunct = info.videoAiPunct === true;
        if (pbpVideoHydrationAccept(info, vDetected, _extractedMarkdown)) {
          // REBUILT, never adopted (review F2): descriptor whitelist + exact
          // key resolution live in the top-level helpers above so the test
          // pages exercise the real code (audit E2/E3). Persisted keys carry
          // the picker's #N collision suffix since audit B12, so duplicates
          // resolve to the exact committed track.
          const vTracks = pbpVideoHydrationTracks(vState);
          const vTrack = pbpVideoHydrationResolveTrack(vTracks, vState.selectedTrackKey);
          window.pbpVideoSession = {
            detected: vDetected,
            // "the payload carried caption data", NOT "the origin grant is
            // standing": pbpVideoInit's committed auto-boot re-checks the
            // permission with contains() before it loads anything, and
            // `hydrated` is what routes this session to that branch. md-video.js
            // clears the flag when it adopts a live track directory, i.e. when
            // both halves of that meaning stop being true.
            granted: true, hydrated: true,
            tracks: vTracks, track: vTrack,
            segments: vState.segments,
            wasUnpunct: vState.wasUnpunct === true,
            paragraphs: Array.isArray(vState.paragraphs) ? vState.paragraphs : null,
            aiPunct: vAiPunct,
            meta: vState.meta, error: undefined,
            // No fetch handles survive a reload (a function and a tab id are
            // not persistable); the directory refresh on the first real track
            // switch is what re-acquires them.
            ytFetchFn: null, ytFetchTabId: null, useLogin: undefined, ytHadTab: undefined
          };
        }
      } else {
        // Non-committed watch page: the description IS the first-paint
        // article ("video-fallback"); the promotion commit reads the
        // description off this object when captions arrive (an empty stash
        // silently killed the description block for the whole session --
        // final-review M1 -- so it is kept even when blank-ish).
        window.pbpVideoDoc = { kind: "video-fallback", descriptionMarkdown: _extractedMarkdown };
      }
    }
    pbpReaderSchemeVideoSettled();
  }
  // `let`, not const: an in-place article replacement reassigns this after its
  // payload is persisted, so getMarkdown() (and everything downstream of it —
  // export, Copy, Raw, reading stats) follows without a page reload.
  let canonicalMarkdown = _extractedMarkdown;
  function getMarkdown() { return canonicalMarkdown; }
  if (!canonicalMarkdown.trim()) {
    // A video page's "content" IS the video, and watch pages routinely
    // extract to nothing (background only checks contentHtml is truthy, so a
    // player-shell page converts to zero Markdown). The empty shell below
    // hides the rail (body.md-empty) and RETURNS before the article runtime
    // exists -- exactly the "video + captions, no left rail, stuck until a
    // manual refresh" page of device round 4. Synthesize a minimal article
    // (title + source link) instead and fall through into the FULL
    // progressive runtime: rail, exports and the in-place replacement
    // transaction all exist there, and the caption auto-boot's first-run
    // promotion swaps the transcript in with no reload seam (the same
    // plan-丙 path a non-empty description already takes). The description
    // stash on pbpVideoDoc stays "" on purpose -- this placeholder is not a
    // description, and promoting it into the collapsed description block
    // would preserve junk.
    if (window.pbpVideoDoc && window.pbpVideoDoc.kind === "video-fallback") {
      // Title is publisher-controlled text: escape it so a title carrying
      // Markdown syntax renders as its own characters (audit A7).
      const safeTitle = typeof pbpVideoEscapeMdText === "function"
        ? pbpVideoEscapeMdText(title || t("mdPreviewUntitled")) : (title || t("mdPreviewUntitled"));
      // A waiting line (audit U7): title + bare link alone read as a failed
      // extraction; say the transcript is on its way and will take over.
      canonicalMarkdown = "# " + safeTitle + "\n\n" + t("mdVideoAwaitingTranscript")
        + "\n\n<" + (sourceTabUrl || url) + ">";
    } else {
      // A non-video page with nothing to show: the empty-state shell is
      // still the honest answer (nothing to retry, nothing to mount).
      renderEmptyState(t("mdPreviewNoContent"));
      // Phase-1 boundary, same as the error shell above: this branch RETURNS
      // before the article runtime exists, so anything committed later could
      // only reach the screen through a reload.
      _applyArticleCommit = () => { location.reload(); };
      // md-video.js is lazy-loaded on video detection. pbpVideoInit's first
      // act is its own pbpVideoDetect (no-op on non-video pages), so gating
      // the load on the same detect preserves the old behavior exactly while
      // sparing non-video empty pages the 340KB parse.
      if (typeof pbpVideoDetect === "function" && pbpVideoDetect(sourceTabUrl || url)) {
        try { await ensureVideoModule(); } catch (_) { /* swallow-ok: load failure is reported once by the pbpVideoInit availability check below */ }
        if (typeof pbpVideoInit === "function") pbpVideoInit({ pageUrl: sourceTabUrl || url, title: title, tabId: srcTabId, account: libraryOwner });
        else console.warn("[pbp-video] mount unavailable: md-video.js failed to load");
      }
      return;
    }
  }

  // Reload/Memory-Saver recovery: replace the (now redundant) full payload with a
  // lightweight restore record — url/tabId/engine/tags, NO markdown/contentHtml (avoids
  // storage.local quota on huge articles) — so a later reload rebuilds the article via
  // the SAME reextractMarkdown path the engine-switch control uses (below), instead of
  // landing on the "no preview data" empty state. Best-effort: a write failure just
  // degrades to the pre-existing behavior (empty state on the next reload).
  //
  // A COMMITTED TRANSCRIPT is the one thing re-extraction cannot rebuild: the
  // watch page has no article, so the restore record's reextract would fail,
  // fall into the error shell, and re-derive a heuristic transcript --
  // silently throwing away an AI punctuation pass the user paid for. Keep the
  // full payload (markdown + description) for those pages instead, WITHOUT
  // restore:true so the reload lands straight back in the flag branch above.
  // Transcripts run ~100KB, well inside storage.local; the try/catch degrade
  // is unchanged.
  //
  // Field-for-field the same record pbpVideoCommitTranscript writes (both are
  // the same MP_KEY slot and both are read back by the SAME bootstrap branch),
  // so anything only one of them carries is silently lost on the F5 after the
  // other wrote last. videoState rides through unread here on purpose: this
  // page never re-derives it, it only forwards whatever the payload that
  // opened it carried, so a second F5 keeps the timeline the first one
  // restored.
  let _ocrCacheSaved = !(_isOcrSource && info.ocrCacheSaved === false);
  const _resolvedOcrEngine = ocrEngine || "deepseek";
  const _resolvedOcrSource = typeof pbpOcrSourceForEngine === "function"
    ? pbpOcrSourceForEngine(_resolvedOcrEngine)
    : (_resolvedOcrEngine === "mistral" ? "mistral-ocr" : "deepseek-ocr");
  if (!_ocrCacheSaved && typeof pbpOcrDocsPut === "function") {
    try {
      const localSha = typeof pbpLocalDocSha256 === "function" ? pbpLocalDocSha256(url) : "";
      const sha = ocrSha256 || localSha;
      const retried = await pbpOcrDocsPut({
        url,
        engine: _resolvedOcrEngine,
        sha256: sha,
        sourceUrl: localSha ? "" : url,
        fileName: ocrFileName || "document",
        mimeType: ocrMimeType,
        purpose: ocrPurpose,
        pageCount: ocrPageCount,
        truncatedPages: ocrTruncatedPages,
        // Cache the sanitized OCR source, like the initial write. A later
        // cache hit must still distinguish \(a + b\) from a literal $a + b$.
        markdown: _extractedMarkdown0,
      });
      if (retried) _ocrCacheSaved = true;
    } catch (_) { /* swallow-ok: fallback keeps markdown in MP_KEY slot below */ }
  }
  const _ocrMetaFields = _isOcrSource ? {
    source: _resolvedOcrSource,
    ocrFileName,
    ocrEngine: _resolvedOcrEngine,
    ocrPurpose,
    ocrSha256,
    ocrMimeType,
    ocrPageCount,
    ocrTruncatedPages,
  } : {};
  const _restoreRecord = info.videoTranscript === true
    ? {
        videoTranscript: true, videoReaderTabId: _initialVideoTabId, markdown: canonicalMarkdown,
        videoAiPunct: info.videoAiPunct === true,
        videoState: info.videoState,
        videoDescriptionMd: (window.pbpVideoDoc && window.pbpVideoDoc.descriptionMarkdown) || "",
        title: title || "", url, baseUrl, sourceTabUrl, tabId: srcTabId,
        source: pbpNormalizeExtractEngine(source),
        author, published, site, image, lang: info.lang || "",
        sourceIncognito, ...handedBookmarkUrl, bookmarkDraft, account: bookmarkAccount, tags, description: bookmarkNotes,
        ts: _nextVideoSlotTs(info), nonce: _pageNonce
      }
    : (_isOcrSource && !_ocrCacheSaved)
      ? {
          markdown: _extractedMarkdown0,
          math: !!info.math,
          ocrCacheSaved: false,
          ..._ocrMetaFields,
          engine: "local",
          title: title || "", url, baseUrl, sourceTabUrl, tabId: srcTabId,
          site,
          sourceIncognito, ...handedBookmarkUrl, bookmarkDraft, account: bookmarkAccount, tags, description: bookmarkNotes, ts: Date.now(),
          nonce: _pageNonce
        }
      : {
          // title rides along (a few bytes): the shell names the page with it
          // while re-extracting, and a failed attempt otherwise read "Untitled".
          restore: true, title: title || "", url, tabId: srcTabId, sourceTabUrl,
          engine: pbpNormalizeExtractEngine(source),
          ...(_videoSlot ? { videoReaderTabId: _initialVideoTabId } : {}),
          ...(_isOcrSource ? {
            ..._ocrMetaFields,
            ...(typeof pbpIsLocalDocUrl === "function" && pbpIsLocalDocUrl(url) ? { localOcrReopen: true } : { ocrCachedReopen: true })
          } : {}),
          sourceIncognito, ...handedBookmarkUrl, bookmarkDraft, account: bookmarkAccount, tags, description: bookmarkNotes,
          ts: _videoSlot ? _nextVideoSlotTs(info) : Date.now(), nonce: _pageNonce
        };
  try {
    // Same-slot stranger check as the committer (closing review H1): a
    // duplicated tab's commit landing during THIS page's first milliseconds
    // must not be overwritten by our restore record.
    await _pbpWithPreviewSlotLock(async () => {
      const cur0 = (await chrome.storage.local.get(MP_KEY))[MP_KEY];
      if (!_isStrangerSlotRecord(cur0)) {
        await chrome.storage.local.set({ [MP_KEY]: _restoreRecord });
      }
    });
  } catch (_) { /* swallow-ok: advisory local UI state/preference persistence degrades without interrupting reader */  /* degrade to current behavior: next reload hits the empty state */ }
  if (!sourceIncognito && typeof pbpReaderHistoryRecord === "function") {
    void pbpReaderHistoryRecord({
      url, sourceTabUrl, title: title || "", site: site || "",
      engine: pbpNormalizeExtractEngine(source),
      ...(_isOcrSource ? { ocrEngine: _resolvedOcrEngine, ocrPurpose } : {}),
      isVideo: document.body.classList.contains("video-mode") || info.videoTranscript === true,
      lastKey: k || "", sourceIncognito
    });
  }

  // Export-options defaults from settings (per-export overridable via the header row).
  // Read from the SAME storage area options.js writes to: sync when the user enabled
  // sync, else local (the default). md-preview.html loads shared.js for
  // SETTINGS_DEFAULTS/deobfuscate helpers, but md-preview.* and md-*.js still use
  // native document.getElementById by convention. Reading chrome.storage.sync directly
  // would miss every customization for the default (sync-off) user — including the
  // obsidianEnabled gate, the vault/folder, and the frontmatter/image/TOC defaults.
  const EXPORT_SETTINGS_DEFAULTS = {
    mdExportFrontmatter: true,
    mdExportImagePolicy: "keep",
    mdExportIncludeToc: false,
    mdExportIncludeHighlights: true,
    mdExportIncludeAsk: false,
    mdExportExtendedMeta: true,
    obsidianEnabled: false,
    obsidianVault: "",
    obsidianFolder: "",
    exportTargets: {}
  };
  // Own try/catch: a storage read failure here (sync quota hiccup, corrupt area, etc.)
  // must degrade to defaults rather than propagate and blank the whole article — the
  // extraction above already succeeded and there's real content ready to render.
  let exportSettings = EXPORT_SETTINGS_DEFAULTS;
  try {
    exportSettings = await pbpReadSettingsWithSecrets(EXPORT_SETTINGS_DEFAULTS);
  } catch (_) { /* swallow-ok: settings storage read failure degrades to safe defaults or fail-closed guard */ 
    // degrade to defaults; article rendering remains usable
  }
  const expFrontmatter = document.getElementById("exp-frontmatter");
  const expImagePolicy = document.getElementById("exp-image-policy");
  const expIncludeToc = document.getElementById("exp-include-toc");
  const expIncludeHl = document.getElementById("exp-include-hl");
  const expIncludeAsk = document.getElementById("exp-include-ask");
  const expScopeArticle = document.getElementById("exp-scope-article");
  const expScopeAsk = document.getElementById("exp-scope-ask");
  let exportScope = "article";
  let exportAskCount = 0;
  let exportAskRevision = 0;
  let exportCountRead = 0;
  let exportCollapse = null;
  // exp-frontmatter/-include-toc/-include-hl are real <button aria-pressed>
  // toggles now (rail redesign spec sec.1/4), not checkboxes -- pbpExpTglOn
  // reads the pressed state, pbpExpTglSet writes it. Same session-only
  // scope as the checkboxes they replace: initialized once from
  // exportSettings here, flipped by the click handlers below, never
  // persisted back to storage (persistence lives in options.js's own
  // opt-md-* checkboxes, a separate id space).
  function pbpExpTglOn(el) { return !!el && el.getAttribute("aria-pressed") === "true"; }
  function pbpExpTglSet(el, on) { if (el) el.setAttribute("aria-pressed", on ? "true" : "false"); }
  pbpExpTglSet(expFrontmatter, !!exportSettings.mdExportFrontmatter);
  if (expImagePolicy) expImagePolicy.value = exportSettings.mdExportImagePolicy || "keep";
  pbpExpTglSet(expIncludeToc, !!exportSettings.mdExportIncludeToc);
  pbpExpTglSet(expIncludeHl, !!exportSettings.mdExportIncludeHighlights);
  pbpExpTglSet(expIncludeAsk, !!exportSettings.mdExportIncludeAsk);
  for (const tgl of [expFrontmatter, expIncludeToc, expIncludeHl]) {
    tgl?.addEventListener("click", () => {
      pbpExpTglSet(tgl, !pbpExpTglOn(tgl));
      updateExportSummary();
    });
  }

  function pad2(n) { return n < 10 ? "0" + n : "" + n; }
  function todayIso() {
    const d = new Date();
    return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
  }
  const clippedDate = todayIso();
  // Shared export metadata + per-export option resolution (used by Copy/Download MD and Download .html).
  function buildMeta() {
    const isLocalDoc = typeof pbpIsLocalDocUrl === "function" && pbpIsLocalDocUrl(url);
    const safeExportUrl = isLocalDoc
      ? ""
      : (typeof pbpSanitizeExportUrl === "function" ? pbpSanitizeExportUrl(url || "") : (url || ""));
    const meta = {
      title: title || "",
      url: safeExportUrl,
      date: clippedDate,
      tags,
      source: _isOcrSource ? _resolvedOcrSource : (source === "jina" ? "jina" : (source === "deepseek" ? "deepseek" : "defuddle"))
    };
    if (pbpBookmarkAccountService(bookmarkAccount) === "linkding") {
      if (bookmarkDescription) meta.description = bookmarkDescription;
      if (bookmarkNotes) meta.notes = bookmarkNotes;
    } else if (bookmarkNotes) meta.description = bookmarkNotes;
    // X4: extended metadata (author/published/site/image/words), gated by the
    // mdExportExtendedMeta setting (default on). Off -> meta stays exactly the
    // six keys above, byte-identical to pre-X4 exports (spec invariant 1).
    // author/published/site/image below are the outer-scope consts Task 3
    // declared off `info` (same closure as bookmarkNotes) -- reused here,
    // not re-read from `info.*` a second time.
    if (exportSettings.mdExportExtendedMeta !== false) {
      const trimmedAuthor = author.trim();
      if (trimmedAuthor) meta.author = trimmedAuthor.slice(0, 200);
      let resolvedSite = (isLocalDoc && typeof PBP_LOCAL_DOC_HOST === "string" && site.trim() === PBP_LOCAL_DOC_HOST) ? "" : site.trim();
      if (!resolvedSite && !isLocalDoc) {
        try { resolvedSite = new URL(url).hostname; } catch (_) { /* swallow-ok: untrusted or relative URL string fails URL parse cleanly */  resolvedSite = ""; }
      }
      if (resolvedSite) meta.site = resolvedSite.slice(0, 200);
      const publishedDate = publishedIso(published);
      meta.date = publishedDate || "";
      if (publishedDate) meta.published = publishedDate;
      meta.clipped = clippedDate;
      if (image) meta.image = typeof pbpSanitizeExportUrl === "function" ? pbpSanitizeExportUrl(image) : image;
      const stats = readingStats(getViewMarkdown());
      meta.words = stats.words + stats.cjkChars;
      // (research T7.12) structured video metadata, only when this article
      // IS a verified transcript session. Fields come from the safe track
      // descriptor (never signed subtitle endpoints); downstream Send-to
      // targets can then tell provider / caption language / ASR-vs-manual /
      // punctuation tier apart without parsing the body.
      if (window.pbpVideoDoc && window.pbpVideoDoc.kind === "video-transcript"
          && window.pbpVideoSession) {
        try {
          const det = typeof pbpVideoDetect === "function" ? pbpVideoDetect(url) : null;
          if (det) {
            meta.media = "video";
            meta.video_provider = det.provider;
            const sess = window.pbpVideoSession;
            const desc = (sess.track && typeof _pbpVideoTrackDescribe === "function")
              ? _pbpVideoTrackDescribe(sess.track, det.provider) : null;
            if (desc && desc.lang) meta.subtitle_language = desc.lang;
            if (desc && desc.label) meta.subtitle_track = desc.label;
            if (desc) meta.subtitle_kind = desc.asr ? "asr" : "manual";
            meta.punctuation_tier = window.pbpVideoDoc.aiPunct === true ? "ai"
              : (sess.wasUnpunct === true ? "heuristic" : "source");
          }
        } catch (_) { /* swallow-ok: optional video metadata garnish never blocks export */  /* metadata is garnish -- never block an export */ }
      }
    }
    return meta;
  }
  function buildExportOpts() {
    return {
      frontmatter: expFrontmatter ? pbpExpTglOn(expFrontmatter) : !!exportSettings.mdExportFrontmatter,
      imagePolicy: expImagePolicy ? expImagePolicy.value : (exportSettings.mdExportImagePolicy || "keep"),
      includeToc: expIncludeToc ? pbpExpTglOn(expIncludeToc) : !!exportSettings.mdExportIncludeToc,
      // Same gate as the live-preview KaTeX pass below (info.math) — composeStyledHtml
      // only attempts renderMathInElement when this is true (audit E3 gap).
      math: !!info.math,
      // H2 export (md-highlight.js, loaded after this file — guarded because
      // buildExportOpts() only runs from click handlers, long after every deferred
      // script has executed; the typeof check just protects against md-highlight.js
      // failing to load at all). Unpressing exp-include-hl drops BOTH the inline
      // ==marks== and the "## Highlights" section (composeExport already skips
      // both for an empty array).
      highlights: (expIncludeHl ? pbpExpTglOn(expIncludeHl) : !!exportSettings.mdExportIncludeHighlights)
        ? ((typeof pbpHlCurrentItems === "function") ? pbpHlCurrentItems() : [])
        : [],
      // H5 (spec 1.6): which translation view the highlights are exported for,
      // read off the body class _pbpTrSetMode toggles (tr-only / tr-bilingual).
      hlView: document.body.classList.contains("tr-only") ? "tr"
        : (document.body.classList.contains("tr-bilingual") ? "bilingual" : "orig")
    };
  }
  // Raw view markdown, following the translation view: md-translate.js sets
  // window.pbpViewMarkdown when the view is bilingual/translated-only; it
  // returns null (or is undefined) for the original view. No frontmatter/
  // imagePolicy/TOC applied yet — composeExport/composeStyledHtml do that.
  function getViewMarkdown(richOpts = null) {
    const viewMd = (typeof window.pbpViewMarkdown === "function") ? window.pbpViewMarkdown(richOpts) : null;
    return withVideoDescription(viewMd || getMarkdown());
  }
  // (research T2.4) Exports carry the video description as a trailing
  // section: the chapter list / reference links / errata a bookmarking tool
  // should keep travel with the transcript to Obsidian/Notion/EPUB. Only for
  // committed transcript articles, only when there is one; the canonical
  // markdown itself is untouched (this is export composition).
  function withVideoDescription(md) {
    const doc = window.pbpVideoDoc;
    if (!doc || doc.kind !== "video-transcript") return md;
    const desc = String(doc.descriptionMarkdown || "").trim();
    if (!desc) return md;
    return String(md || "").replace(/\s+$/, "") + "\n\n## " + t("mdVideoDescription") + "\n\n" + desc + "\n";
  }
  // Capture the whole export before its first await. Changing the view or a
  // toggle while images/fonts load cannot splice two different exports together.
  function captureExportJob({ rich = false } = {}) {
    const opts = structuredClone(buildExportOpts());
    const askOnly = exportScope === "ask";
    if (askOnly) { opts.highlights = []; opts.includeToc = false; opts.imagePolicy = "keep"; }
    // Start at the click, before any image permission prompt or other await.
    // Capture rejection as data immediately: a permission dialog may outlive
    // the note save. prepareExportAsk consumes it before any output is built.
    const includeHighlights = !askOnly && (expIncludeHl ? pbpExpTglOn(expIncludeHl) : !!exportSettings.mdExportIncludeHighlights);
    const highlightsReady = includeHighlights && typeof pbpHlExportItems === "function"
      ? pbpHlExportItems().then(items => ({ items }), error => ({ error })) : null;
    let lang = "und";
    let dir = "";
    if (!askOnly) {
      if (document.body.classList.contains("tr-only")) {
        const rawTr = typeof window.pbpTrExportTargetLang === "function" ? window.pbpTrExportTargetLang() : "";
        const trAttr = rawTr && typeof pbpTrTargetLangAttr === "function" ? pbpTrTargetLangAttr(rawTr) : rawTr;
        const domTr = renderedView && renderedView.querySelector(".pb-tr[lang]");
        lang = trAttr || (domTr && domTr.getAttribute("lang")) || rawTr || "und";
        dir = pbpReaderIsRtlLang(lang) ? "rtl" : "";
      } else {
        const viewLang = (renderedView && renderedView.getAttribute("lang")) || "";
        lang = viewLang || "und";
        dir = (renderedView && renderedView.getAttribute("dir")) || (pbpReaderIsRtlLang(lang) ? "rtl" : "");
      }
    }
    return {
      libraryOwner, bookmarkAccount, revision: _articleRevision, askRevision: exportAskRevision,
      askOnly, includeAsk: askOnly || pbpExpTglOn(expIncludeAsk),
      md: askOnly ? "" : getViewMarkdown(rich ? opts : null), meta: structuredClone(buildMeta()), opts, highlightsReady,
      lang, dir
    };
  }
  function exportJobCurrent(job) {
    return job.libraryOwner === libraryOwner && job.bookmarkAccount === bookmarkAccount && job.revision === _articleRevision
      && (!job.includeAsk || job.askRevision === exportAskRevision);
  }
  function requireExportJob(job) {
    if (!exportJobCurrent(job)) throw new Error("export-context-changed");
  }
  async function exportJobOwnerCurrent(job) {
    if (!exportJobCurrent(job)) return false;
    // Storage events arrive asynchronously. Recheck both the personal
    // library and the bookmark connection immediately before each output.
    const currentLibraryOwner = await pbpPersonalLibraryAccount();
    const connection = await pbpReadBookmarkConnection();
    if (!exportJobCurrent(job) || currentLibraryOwner !== job.libraryOwner || connection.account !== job.bookmarkAccount) return false;
    if (job.includeAsk) {
      // Another reader can clear IDB without this document receiving its
      // notification yet. Re-read the data at the actual output boundary.
      const latest = await pbpAskExportSnapshot({ url, account: job.libraryOwner, title });
      if (JSON.stringify(latest) !== JSON.stringify(job.opts.ask)) return false;
    }
    return exportJobCurrent(job);
  }
  async function requireExportOwner(job) {
    if (!await exportJobOwnerCurrent(job)) throw new Error("export-context-changed");
  }
  async function prepareExportAsk(job) {
    requireExportJob(job);
    if (job.highlightsReady) {
      const highlights = await job.highlightsReady;
      requireExportJob(job);
      if (highlights.error) throw highlights.error;
      job.opts.highlights = highlights.items;
    }
    if (job.includeAsk) {
      job.opts.ask = await pbpAskExportSnapshot({ url, account: job.libraryOwner, title });
      requireExportJob(job);
      if (job.askOnly && !job.opts.ask.count) throw new Error("export-ask-empty");
      if (job.askOnly && typeof pbpAiContentLang === "function") {
        const sample = (job.opts.ask.rounds || []).map((r) => (r.q || "") + "\n" + (r.a || "")).join("\n");
        const inferred = pbpAiContentLang(sample, []);
        job.lang = inferred || "und";
        job.dir = pbpReaderIsRtlLang(job.lang) ? "rtl" : "";
      }
    }
  }
  const EXPORT_CONTEXT_CANCEL_CODES = new Set([
    "export-context-changed",
    "highlights-context-changed",
    "ask-history-changed",
    "account_changed",
  ]);
  function isExportContextCancelError(error) {
    const code = typeof error?.code === "string" ? error.code : "";
    const msg = typeof error?.message === "string" ? error.message : "";
    return EXPORT_CONTEXT_CANCEL_CODES.has(code) || EXPORT_CONTEXT_CANCEL_CODES.has(msg);
  }
  function exportErrorText(error) {
    return t(error?.message === "export-ask-empty" ? "mdExportAskEmpty"
      : isExportContextCancelError(error) ? "mdExportContextChanged" : "mdExportFailed");
  }
  // Every Markdown TEXT exit (Copy, Download .md, Send-to) goes through here.
  // rawMath hands formulas out as plain TeX for Obsidian/Pandoc; the HTML and
  // EPUB paths call composeExport/composeStyledHtml without it (see md-convert.js).
  function buildExportMarkdown(job, md = job.md, extra) {
    return composeExport(md, job.meta, { ...job.opts,
      imagePolicy: job.opts.imagePolicy === "embed" ? "keep" : job.opts.imagePolicy, ...extra, rawMath: true });
  }
  function updateExportSummary() {
    const askOnly = exportScope === "ask";
    pbpExpTglSet(expScopeArticle, !askOnly);
    pbpExpTglSet(expScopeAsk, askOnly);
    if (expScopeAsk) expScopeAsk.disabled = !exportAskCount;
    if (expIncludeAsk) {
      expIncludeAsk.hidden = askOnly || !exportAskCount;
      expIncludeAsk.textContent = t("mdExportIncludeAsk", String(exportAskCount));
    }
    if (expIncludeHl) expIncludeHl.disabled = askOnly;
    if (expIncludeToc) expIncludeToc.disabled = askOnly;
    if (expImagePolicy) expImagePolicy.disabled = askOnly;
    let summary = t(buildExportOpts().highlights.length ? "mdExportSummaryHighlights" : "mdExportSummaryArticle");
    if (askOnly) summary = t("mdExportSummaryAsk", String(exportAskCount));
    else if (pbpExpTglOn(expIncludeAsk) && exportAskCount) summary = t("mdExportSummaryWithAsk", summary, String(exportAskCount));
    const el = document.getElementById("export-summary");
    if (el) el.textContent = summary;
  }
  async function refreshExportCount() {
    const generation = ++exportCountRead, account = libraryOwner;
    try {
      const snapshot = await pbpAskExportSnapshot({ url, account, title });
      if (generation !== exportCountRead || account !== libraryOwner) return;
      exportAskCount = snapshot.count;
      if (!exportAskCount) exportScope = "article";
      updateExportSummary();
    } catch (e) {
      if (generation !== exportCountRead) return;
      exportAskCount = 0;
      exportScope = "article";
      updateExportSummary();
      console.warn("[export] history read failed:", e?.name, e?.message);
    }
  }
  expIncludeAsk?.addEventListener("click", async () => {
    const enabled = !pbpExpTglOn(expIncludeAsk);
    pbpExpTglSet(expIncludeAsk, enabled);
    updateExportSummary();
    const result = await persistSettings({ mdExportIncludeAsk: enabled });
    // The current export follows the live toggle even if the preference
    // could not be saved. Don't undo that choice or replace a newer result.
    if (pbpExpTglOn(expIncludeAsk) !== enabled || expIncludeAsk.hidden || _exporting) return;
    const unsaved = t("mdExportAskNotSaved");
    if (!result.ok) showExportNote(unsaved, true);
    else if (document.getElementById("export-note")?.textContent === unsaved) showExportNote("");
  });
  expScopeArticle?.addEventListener("click", () => { exportScope = "article"; updateExportSummary(); });
  expScopeAsk?.addEventListener("click", () => { exportScope = "ask"; updateExportSummary(); });
  window.pbpReaderOpenExport = function (scope) {
    if (scope === "ask") exportScope = "ask";
    updateExportSummary();
    if (document.body.classList.contains("zen")) document.getElementById("zen-exit-btn")?.click();
    exportCollapse?.expand(true);
    if (window.matchMedia("(max-width: 1000px)").matches && !document.body.classList.contains("rail-open")) {
      document.getElementById("rail-toggle")?.click();
    }
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const target = document.getElementById("btn-copy-md");
      target?.scrollIntoView({ block: "nearest" });
      target?.focus({ preventScroll: true });
    }));
  };
  document.addEventListener("pbp:export-ask", () => window.pbpReaderOpenExport("ask"));
  const exportHistoryChannel = typeof window.BroadcastChannel === "function" ? new window.BroadcastChannel("pbp-ask-history") : null;
  const sameHistoryUrl = other => typeof other === "string"
    && (typeof pbpAiCacheUrlNorm === "function" ? pbpAiCacheUrlNorm(other) === pbpAiCacheUrlNorm(url) : other === url);
  exportHistoryChannel?.addEventListener("message", e => {
    const change = e.data;
    if (!change || change.account !== libraryOwner || !sameHistoryUrl(change.url)) return;
    document.dispatchEvent(new CustomEvent("pbp:ask-history-external", { detail: change }));
    exportAskRevision++;
    refreshExportCount();
  });
  for (const name of ["pbp:ask-history-changed", "pbp:account-changed", "pbp:article-replaced"]) {
    document.addEventListener(name, e => {
      exportAskRevision++;
      if (name === "pbp:ask-history-changed") {
        exportHistoryChannel?.postMessage({ type: e.detail?.type === "clear" ? "clear" : "changed",
          account: e.detail?.account ?? libraryOwner, url: e.detail?.url ?? url });
      }
      refreshExportCount();
    });
  }
  window.addEventListener("focus", refreshExportCount);
  window.addEventListener("pagehide", () => exportHistoryChannel?.close(), { once: true });
  // A reader save or delete of THIS page's bookmark under the live bookmark
  // connection: anything else (another account's, another address's) leaves
  // the badge and the export metadata alone. A save hands the bookmark as the
  // server now holds it, which the export metadata takes over; a delete
  // hands none and the export keeps what it had.
  document.addEventListener("pbp:bookmark-changed", (e) => {
    if (e.detail?.account !== bookmarkAccount || e.detail?.url !== bookmarkUrl) return;
    const saved = e.detail.bookmark;
    if (!saved || typeof saved !== "object") return;
    if (Array.isArray(saved.tags)) tags = saved.tags.filter(tag => typeof tag === "string");
    if (typeof saved.notes === "string") bookmarkNotes = saved.notes;
    if (pbpBookmarkAccountService(bookmarkAccount) === "linkding") bookmarkDescription = typeof saved.summary === "string" ? saved.summary : "";
  });
  document.addEventListener("pbp:rendered", refreshExportCount, { once: true });
  updateExportSummary();

  // Keep recovery instructions in the export rail, where there is room
  // for the name of the fallback action even in a narrow window.
  // In the open formats list the note goes ABOVE the focused button.
  // Check visibility before it grows, so a pushed-down button is not
  // mistaken for someone scrolling away during a slow export.
  function exportFeedbackTarget() {
    const active = document.activeElement;
    const rail = active?.closest("#export-section")?.closest("#rail");
    if (!rail) return null;
    const view = rail.getBoundingClientRect(), button = active.getBoundingClientRect();
    return button.bottom > view.top && button.top < view.bottom ? active : null;
  }
  function revealExportFeedback(note, active) {
    if (!active || !note.checkVisibility()) return;
    const rail = active.closest("#rail"), view = rail.getBoundingClientRect();
    const style = getComputedStyle(rail);
    const top = view.top + (parseFloat(style.scrollPaddingTop) || 0);
    const bottom = view.bottom - (parseFloat(style.scrollPaddingBottom) || 0);
    const button = active.getBoundingClientRect(), message = note.getBoundingClientRect();
    const more = document.querySelector("#export-more > summary")?.getBoundingClientRect();
    const start = Math.min(button.top, message.top), end = Math.max(button.bottom, message.bottom, more?.bottom || 0);
    // Keep focus visible first on windows too short for all three.
    const delta = Math.max(0, end - bottom) || Math.min(0, start - top);
    if (delta) rail.scrollTop += Math.min(button.top - top, Math.max(button.bottom - bottom, delta));
  }
  // A pending bookmark lookup above Export can add several lines AFTER
  // the feedback has been displayed. Only follow a still-visible control.
  document.addEventListener("pbp:bookmark-state", () => {
    const active = exportFeedbackTarget();
    if (!active) return;
    const note = document.querySelector("#export-note:not([hidden])") || document.querySelector("#send-status.error:not([hidden])");
    if (note) revealExportFeedback(note, active);
  });
  function showExportNote(msg, reveal = false) {
    const el = document.getElementById("export-note");
    if (!el) return;
    const active = reveal && exportFeedbackTarget();
    el.hidden = !msg;
    el.textContent = msg;
    revealExportFeedback(el, active);
    // Scale visibility with content: the broken-image note carries an actual
    // instruction ("pick Embed"), and 6s was gone before anyone finished it.
    const ms = Math.min(12000, 4000 + (msg ? msg.length * 60 : 0));
    clearTimeout(el._t); el._t = setTimeout(() => { el.hidden = true; }, ms);
  }

  // Honest broken-image note (plan A, Codex-adjudicated): fires on any exit whose
  // OUTPUT keeps image links -- policy "keep", or "embed" silently degrading to
  // keep on an exit that cannot embed (Copy, Send-to; exitEmbeds=false). alt/strip
  // ship no links, and the three Download exits do real embedding with their own
  // partial note in resolveEmbed. Counting is positive evidence only: images are
  // loading="lazy", so a link that never scrolled into view has fired no error
  // yet -- hence "may not display", never a safety claim. And an error is any
  // load failure (404, network, hotlink), so the copy never says "hotlink".
  function imgFixExportNote(exitEmbeds) {
    if (exportScope === "ask") return;
    const policy = expImagePolicy ? expImagePolicy.value : (exportSettings.mdExportImagePolicy || "keep");
    const clamped = policy === "embed" && !exitEmbeds;
    if (!clamped && policy !== "keep") return;
    const msgs = [];
    if (clamped) msgs.push(t("mdImgEmbedNotHere"));
    const n = (typeof pbpEmbedBrokenCount === "function")
      ? pbpEmbedBrokenCount(getViewMarkdown(), buildMeta().url || "", imgFixObserved)
      : 0;
    // Count rides t()'s substitution args, NOT a manual .replace: with a
    // "placeholders" block in messages.json, chrome.i18n.getMessage (the t()
    // fallback when no explicit UI language is picked) consumes $COUNT$
    // BEFORE a manual replace could see it -- the number silently vanished.
    // Same latent bug fixed at the mdEmbedPartial/mdStatsProgress call sites.
    if (n > 0) msgs.push(t("mdImgBrokenNote", String(n)));
    if (msgs.length) showExportNote(msgs.join(" ")); // ONE merged call -- a second showExportNote would overwrite the first
  }

  // Embed image policy (Task 4): runs on the RAW view markdown, BEFORE either
  // composeExport or composeStyledHtml -- each export format still calls its
  // own compose function exactly once (Codex-P1). Only fires when the export
  // image policy is "embed"; every other policy is a no-op pass-through so
  // Copy MD/HTML and any other getViewMarkdown() caller are unaffected.
  // Click (user gesture) -> synchronous scan -> synchronous permissions.request
  // -> async fetch -> rewrite on the RAW md. Returns rawMd (with data URIs
  // substituted where fetched), an "unembedded" count for the UI notice, and
  // the fetched Map (kept for parity with the runtime contract; unused here).
  // opts.keepUrls (Task 6, EPUB): skip the data-URI rewrite for successfully
  // fetched images -- pbpBuildEpub needs the original absolute URL still in the
  // markdown (and in the returned `fetched` Map) so it can find the matching
  // <img> via querySelector and rewrite it to a relative images/ path itself,
  // adding a real zip entry. Blob URLs still degrade to alt text either way
  // (dead outside the page regardless of export format). No separate note
  // formula needed: pbpEmbedRewrite's outBudget is omitted in this mode, so
  // rw.dropped is always 0 and the shared formula below already reduces to
  // spec's keepUrls count (blobs + unfetched candidates + kept, no dropped).
  async function resolveEmbed(rawMd, meta, opts) {
    const policy = opts?.imagePolicy || (expImagePolicy ? expImagePolicy.value : (exportSettings.mdExportImagePolicy || "keep"));
    if (policy !== "embed") return { md: rawMd, note: 0, fetched: new Map() };
    const keepUrls = !!(opts && opts.keepUrls);
    // Codex-C1a: no separate applyImagePolicy("keep") absolutize pass here --
    // pbpEmbedScan/pbpEmbedRewrite each already absolutize relative src against
    // baseUrl internally, AND (unlike applyImagePolicy) mask inline code spans/
    // escaped \![ first. A pre-pass here would rewrite pseudo-image URLs sitting
    // inside code spans before that masking ever ran.
    const scan = pbpEmbedScan(rawMd, meta.url || "");
    // Codex-C4: EPUB (keepUrls) never touches the data URI -- pbpBuildEpub reads
    // {mime, bytes} straight off the fetched Map -- so skip building it (saves a
    // base64 string, ~4/3x the image bytes, at peak memory for large image sets).
    const embedLimits = keepUrls ? { ...PBP_EMBED_LIMITS, wantDataUri: false } : PBP_EMBED_LIMITS;
    // ONE budget across both rounds (Codex review): the hotlink retry below
    // must not get a fresh 25 MiB pool on top of round 1's.
    const embedBudget = pbpEmbedBudget(embedLimits.totalBytes);
    // A4 (Codex-adjudicated): reuse images the preview's fix flow already
    // fetched AND proved decodable, instead of re-downloading them (for the
    // hotlink subset that meant a full DNR-rule round trip). Synchronous, so
    // permissions.request below stays the click chain's FIRST await. Three-way
    // split per candidate: valid entry + budget reserved -> hit; valid entry
    // but the shared budget is exhausted -> DROPPED outright (refetching would
    // just fail the same budget -- never send it to the network or the retry
    // round); no/invalid entry -> network. Hits keyed by the SCAN url (the
    // cache key may be an alias form); EPUB (keepUrls) needs raw bytes the
    // cache doesn't hold, so it always fetches.
    const hits = new Map();
    let toFetch = scan.candidates;
    if (!keepUrls && imgFixCache.size) {
      toFetch = [];
      for (const u of scan.candidates) {
        const entry = imgFixCache.get(imgFixCacheKey(u));
        if (typeof pbpEmbedCacheEntryValid === "function" && pbpEmbedCacheEntryValid(entry)) {
          if (embedBudget.reserve(entry.byteLength)) hits.set(u, { dataUri: entry.dataUri, mime: entry.mime });
          // else: dropped -- stays out of both lists, counts as unembedded in the note
        } else {
          toFetch.push(u);
        }
      }
    }
    // Only the origins we still have to FETCH need host access -- a full cache
    // hit exports with zero prompts and zero network (the bytes are already in
    // page memory; no new origin access happens).
    const neededOrigins = [...new Set(toFetch.map((u) => { try { return new URL(u).origin; } catch (_) { /* swallow-ok: untrusted or relative URL string fails URL parse cleanly */  return ""; } }).filter(Boolean))];
    let granted = false;
    if (neededOrigins.length) {
      try { granted = await chrome.permissions.request({ origins: neededOrigins.map(o => o + "/*") }); } catch (_) { /* swallow-ok: rejected or unavailable host permission request leaves granted=false */ }
    }
    const fetched = granted ? await pbpEmbedFetchAll(toFetch, embedLimits, embedBudget) : new Map();
    // Hotlink retry (hotlink round): images that failed the plain extension
    // fetch get ONE more pass behind a tab-scoped Referer session rule --
    // empty-Referer-rejecting CDNs (verified live: cdnfile.sspai.com) refuse
    // the extension page's inherently referrerless requests, so an "embed"
    // export silently shipped without images on such sites. Host permission
    // was already granted above for exactly these origins; the rule rides it
    // (declarativeNetRequestWithHostAccess) and is removed when the run ends.
    // failedUrls comes from toFetch, NOT scan.candidates: cache hits and
    // budget-dropped entries must never reach the retry round (Codex must-fix).
    if (granted && fetched.size < toFetch.length) {
      const failedUrls = toFetch.filter((u) => !fetched.has(u));
      const retried = await pbpImgFixWithReferer(failedUrls, sourceTabUrl || meta.url || "", embedLimits, embedBudget);
      retried.forEach((v, u) => fetched.set(u, v));
    }
    hits.forEach((v, u) => fetched.set(u, v)); // after the retry merge -- hits never look like failures
    const map = {};
    scan.blobs.forEach(u => { map[u] = null; });
    if (!keepUrls) fetched.forEach((v, u) => { map[u] = v.dataUri; });
    const rw = keepUrls
      ? pbpEmbedRewrite(rawMd, map, meta.url || "")
      : pbpEmbedRewrite(rawMd, map, meta.url || "", pbpEmbedBudget(PBP_EMBED_LIMITS.outputBytes));
    // Codex-P6: a blob URL replaced with alt text is also "not embedded as-is",
    // so it counts toward the notice alongside permission/fetch/budget misses.
    const note = scan.blobs.length + (scan.candidates.length - fetched.size) + scan.kept.length + rw.dropped;
    return { md: rw.md, note, fetched };
  }

  // Fill header
  const previewTitleEl = document.getElementById("preview-title");
  previewTitleEl.textContent = title || t("mdPreviewUntitled");
  previewTitleEl.title = title || t("mdPreviewUntitled");
  const articleTitleEl = document.getElementById("article-title");
  articleTitleEl.textContent = title || t("mdPreviewUntitled");
  fillPreviewUrl(url, ocrFileName || title);

  // X2: the bookmarked badge is drawn from the bookmark bar's lookup (above).

  const tokenEl = document.getElementById("token-count");
  if (source === "jina" && tokens && info.hasApiKey) {
    tokenEl.textContent = t("mdStatTokens", String(tokens));
  } else {
    tokenEl.style.display = "none";
  }
  const curEngine = _isOcrSource ? "" : pbpNormalizeExtractEngine(source);
  let switching = false;
  const enginePermissionMissing = new Set();
  _onDeepseekKeyChanged = () => {
    if (!switching) applyAvailability(curEngine);
  };

  if (sourceEl) {
    applyAvailability(curEngine);
    if (_isOcrSource) setEngineStatus(_ocrStatusLabel(_resolvedOcrEngine), false);
    sourceEl.querySelectorAll(".src-seg").forEach((seg) => {
      seg.addEventListener("click", async () => {
        const e = seg.getAttribute("data-engine");
        if (switching || e === curEngine || seg.getAttribute("aria-disabled") === "true") return;
        switching = true;
        sourceEl.setAttribute("aria-busy", "true");
        // The switching guard rejects reentry. Keep focus on the chosen
        // engine even when a permission request or extraction fails.
        sourceEl.querySelectorAll(".src-seg").forEach(s => s.setAttribute("aria-disabled", "true"));
        if ((e === "jina" || e === "deepseek") && enginePermissionMissing.has(e)) {
          if (!await pbpRequestEngineHostPermission(e)) {
            switching = false;
            sourceEl.removeAttribute("aria-busy");
            applyAvailability(curEngine);
            return;
          }
          enginePermissionMissing.delete(e);
        }
        seg.classList.add("loading");
        setEngineStatus(t("mdEngineExtracting", engineLabel(e)), false);
        let r;
        try {
          r = await chrome.runtime.sendMessage({
            type: "reextractMarkdown",
            tabId: srcTabId, url: srcUrlForSwitch, engine: e, sourceTabUrl,
            account: bookmarkAccount, tags, description: bookmarkNotes, k,
            ..._reextractSlot
          });
        } catch (_diagErr) { console.warn("[md-preview] engine switch message failed:", typeof pbpSafeErrorName === "function" ? pbpSafeErrorName(_diagErr) : "Error");  r = { ok: false, error: "network" }; }
        if (r && r.ok) { location.reload(); return; }
        if ((e === "jina" || e === "deepseek") && r && r.error === "host_permission") enginePermissionMissing.add(e);
        // failure: keep current content, restore the control
        switching = false;
        sourceEl.removeAttribute("aria-busy");
        seg.classList.remove("loading");
        applyAvailability(curEngine);
        setEngineStatus(friendlyEngineErr(r, e), true);
        if (e === "local" && r && (r.error === "tab_unavailable" || r.error === "tab_navigated")) {
          const localSeg = sourceEl.querySelector('.src-seg[data-engine="local"]');
          if (localSeg) {
            // Same structural-unavailability shape applyAvailability writes
            // (aria-disabled + title, never the disabled property): the tab is
            // gone, and "why is Defuddle grey" has to stay readable.
            localSeg.setAttribute("aria-disabled", "true");
            localSeg.title = t("mdEngineTabGone");
          }
        }
      });
    });
  }
  document.title = `${title || "Markdown"} — ${t("tabReader")}`; // the page is "Reader" everywhere now (batch 2 B4)

  // Reading stats (header) — computed from canonical Markdown
  let queueReadingStats = null;
  // Recompute the word/CJK/minutes base from the CURRENT canonical markdown and
  // repaint. No-op when the header element is absent. Used by the in-place
  // replacement path; the first render deliberately does NOT call it (see
  // computeStatBase below).
  let refreshReadingStats = () => {};
  const statsEl = document.getElementById("reading-stats");
  if (statsEl) {
    // statBase is the article-derived half of the line ("913 words · ~5 min");
    // the scroll-progress half is appended per repaint. It used to be a const
    // captured from the FIRST markdown, which silently froze the counts for any
    // later article — hence the separate recompute step.
    let statBase = "";
    const computeStatBase = () => {
      const stats = readingStats(getMarkdown());
      const locale = uiLangToBCP47();
      const wordLabel = pbpReaderStatUnits(stats).map((u) => u === "cjk"
        ? t("mdStatCjk", stats.cjkChars.toLocaleString(locale))
        : t("mdStatWords", stats.words.toLocaleString(locale))).join(" · ");
      // (research T1.6) a transcript's "~N min read" is the wrong axis --
      // neither watch time nor honest read time. The last segment's end IS
      // the video length; md-video.js exposes it, zero when no transcript
      // has landed yet (then the ordinary reading-minutes label stands).
      // refreshReadingStats runs on every article commit, so the duration
      // appears the moment the transcript does.
      const vidSec = (document.body.classList.contains("video-mode")
        && typeof window.pbpVideoDuration === "function") ? window.pbpVideoDuration() : 0;
      statBase = (vidSec > 0 && typeof pbpVideoFmtTime === "function")
        ? `${t("mdStatVideoLen", pbpVideoFmtTime(vidSec))} · ${wordLabel}`
        : `${wordLabel} · ${t("mdStatMin", String(stats.minutes))}`;
    };
    // First render computes the base ONLY: the repaint is queued later by
    // renderArticleContent(), after the article DOM exists, so the very first
    // progress measurement isn't taken against an empty document. Callers on
    // the replacement path want both, so refreshReadingStats() below does both.
    computeStatBase();
    let statTick = false;
    const renderStats = () => {
      statTick = false;
      const doc = document.documentElement;
      const pct = readingProgressPercent(window.scrollY, window.innerHeight, doc.scrollHeight);
      // Several screens may share a percentage. Replacing even identical
      // text dirties layout before the next scroll measurement.
      const label = `${statBase} · ${t("mdStatsProgress", pct + "%")}`;
      if (statsEl.textContent !== label) statsEl.textContent = label;
    };
    const queueStats = () => {
      if (statTick) return;
      statTick = true;
      requestAnimationFrame(renderStats);
    };
    queueReadingStats = queueStats;
    refreshReadingStats = () => { computeStatBase(); queueStats(); };
    // md-video.js calls this when the player first reports its duration
    // (the stats line was computed from the caption tail until then).
    window.pbpRefreshReadingStats = () => refreshReadingStats();
    window.addEventListener("scroll", queueStats, { passive: true });
    window.addEventListener("resize", queueStats);
  }

  // Single render path: canonical Markdown -> marked() -> DOMPurify -> innerHTML.
  // renderMarkdown() is now the lone sanitize point (XSS closed here).
  const renderedView = document.getElementById("rendered-view");

  // ---- Hotlink-guard image fix (hotlink round; Codex-adjudicated design).
  // Some CDNs reject EMPTY-Referer image requests (verified live on
  // cdnfile.sspai.com; the opposite variant -- foreign referers blocked,
  // empty allowed -- is what the preview's referrerpolicy=no-referrer
  // correctly serves). An extension page can only send an empty Referer, so
  // on such sites every image 403s. Recovery: capture-phase error listener
  // (error doesn't bubble; attached BEFORE innerHTML so no error task can
  // predate it) collects failed https URLs -> count-gated note with a Fix
  // button -> the CLICK requests precise origins (first await in the gesture
  // chain, same contract as resolveEmbed) -> pbpImgFixWithReferer (md-embed:
  // tab-scoped DNR session rule sets Referer to the ARTICLE's origin, then
  // the ordinary budgeted extension fetch) -> data-URI swap in the DOM only
  // (canonical markdown and storage untouched). Origins the user already
  // granted skip the button: contains()-gated auto-fix, per the AGENTS.md
  // rule that automatic paths may only ever CHECK permissions. A session
  // url->dataUri cache makes re-renders (raw toggle, translation) swap
  // instantly without refetching; one attempt per URL, so 404s/decode
  // failures can't loop.
  // canonical absUrl -> { dataUri, mime, byteLength, decoded } (session-lived).
  // Keys go through pbpEmbedCanonicalUrl so the export path (markdown-form
  // URLs) can hit entries written from browser-form img.currentSrc (A4).
  // byteLength is the raw fetch size (NOT the ~4/3x data URI string length) so
  // resolveEmbed can charge reuse against its 25 MiB budget; decoded flips
  // true only after a real <img> proves the data URI renders.
  const imgFixCache = new Map();
  const imgFixCacheKey = (u) => (typeof pbpEmbedCanonicalUrl === "function" ? pbpEmbedCanonicalUrl(u) : u);
  const imgFixFailed = new Map();   // absUrl -> Set<img>: QUEUED, not yet sent
  const imgFixInFlight = new Map(); // absUrl -> Set<img>: sent, awaiting the fetch
  const imgFixTried = new Set();    // SETTLED (fixed, or given up on): never re-queued
  const imgFixObserved = new Set(); // every https URL SEEN failing here, any cause (404/network/hotlink) — the export honesty note reads this; never pruned (a URL that failed once stays a risk signal for this document)
  const imgFixOriginsSeen = new Set(); // origins this page has already fixed against (maxOrigins cap)
  // ONE page-level budget across every batch (Codex acceptance MEDIUM-2): a
  // per-batch budget let a long lazy-loading article punch through totalBytes
  // once per scroll batch. maxImages caps how many images a single page may
  // pull this way; both mirror the export path's ceilings.
  const imgFixBudget = pbpEmbedBudget(PBP_EMBED_LIMITS.totalBytes);
  let imgFixAttempted = 0; // URLs actually sent to a fix run (ceiling accounting)
  let imgFixFixed = 0;     // data URIs actually swapped in (what the note reports)
  let imgFixStranded = 0;  // over-ceiling URLs this page will never attempt
  let imgFixTimer = null;
  let imgFixRunning = false;
  let imgFixRerun = false; // a batch arrived DURING a run -> re-arm after it (never drop it)
  let imgRefreshRunning = false; // the refresh-the-source click is mid-flight
  let imgRefreshError = "";      // why the last refresh did not land (the row shows it)
  // The source-refresh offer needs what that path needs: the local engine (a
  // Jina / DeepSeek page is fetched server-side, with no tab to refresh), a live source
  // tab handle, an https page (the only origins the optional grant ceiling
  // covers), and not a committed video transcript (re-extracting would
  // overwrite it -- same guard as attemptExtract).
  function imgFixCanRefresh() {
    if (source === "jina" || source === "deepseek" || _isOcrSource || !srcTabId) return false;
    if (typeof pbpIsLocalDocUrl === "function" && pbpIsLocalDocUrl(sourceTabUrl)) return false;
    if (window.pbpVideoDoc && window.pbpVideoDoc.committed === true) return false;
    try { return new URL(sourceTabUrl).protocol === "https:"; } catch (_) { /* swallow-ok: untrusted or relative URL string fails URL parse cleanly */  return false; }
  }

  // Per-URL admission against the page ceilings. NOT a global "capped" latch:
  // one over-budget origin used to freeze the whole page, so a later lazy image
  // from an origin that was already granted and counted got dropped too
  // (confirm-review 3 MEDIUM). Rejected URLs are settled on the spot -- they
  // never enter the queue, so the drain loop can't spin on unfixable work.
  // imgFixAttempted already counts every in-flight URL (it is incremented when a
  // batch is SENT), so only the still-QUEUED ones may be added here -- summing
  // it with a queue that still held the in-flight URLs double-counted the live
  // batch and could park the page at the ceiling with 30 images actually fixed
  // (Codex confirm-review 4). imgFixFailed now holds queued URLs only; in-flight
  // ones live in imgFixInFlight.
  function imgFixAdmits(url) {
    if (imgFixAttempted + imgFixFailed.size >= PBP_EMBED_LIMITS.maxImages) return false;
    let o = "";
    try { o = new URL(url).origin; } catch (_) { /* swallow-ok: untrusted or relative URL string fails URL parse cleanly */  return false; }
    if (imgFixOriginsSeen.has(o)) return true;
    const pending = new Set();
    for (const u of imgFixFailed.keys()) { try { pending.add(new URL(u).origin); } catch (_) { /* swallow-ok: untrusted or relative URL string fails URL parse cleanly */ } }
    pending.add(o);
    const fresh = [...pending].filter((x) => !imgFixOriginsSeen.has(x)).length;
    return imgFixOriginsSeen.size + fresh <= PBP_EMBED_LIMITS.maxOrigins;
  }
  const imgFixNote = document.getElementById("img-fix-note");
  const imgFixSourceOrigin = (() => {
    try {
      const p = new URL(sourceTabUrl || baseUrl);
      return (p.protocol === "https:" || p.protocol === "http:") ? p.origin : "";
    } catch (_) { /* swallow-ok: untrusted or relative URL string fails URL parse cleanly */  return ""; }
  })();
  function imgFixApply(img, entry, url) {
    // Store the literal content URL before replacing the temporary display
    // resource. currentSrc may be a different responsive candidate.
    img.dataset.pbpImgSrc = img.getAttribute("src") || "";
    if (img.hasAttribute("srcset")) img.dataset.pbpImgSrcset = img.getAttribute("srcset");
    img.dataset.pbpImgFixed = "1";
    // Responsive attrs would let the browser re-pick a broken remote candidate
    // over the fixed src (Codex review) -- the data URI is the whole image now.
    img.removeAttribute("srcset");
    img.removeAttribute("sizes");
    img.classList.remove("pbp-img-broken");
    // decoded=true only once a real <img> proves the data URI renders (A4):
    // ANY node succeeding is proof for the shared entry -- same data URI. The
    // export path refuses undecoded entries, so a just-fixed image whose load
    // hasn't fired yet simply refetches (safe, conservative). Listener sits
    // BEFORE the src assignment: data URIs can decode synchronously.
    img.addEventListener("load", () => { entry.decoded = true; }, { once: true });
    // "Fetched" is not "renders": the fetch layer only checks HTTP status and
    // MIME, so a truncated/corrupt payload would count as fixed while the image
    // stays blank -- and its error would then be swallowed by the pbpImgFixed
    // guard in the listener below (Codex confirm-review LOW). If the data URI
    // fails to decode, undo the claim: the image goes back to broken, the URL
    // is settled (no refetch loop), the bad data URI leaves the cache, and the
    // success count gives the point back.
    img.addEventListener("error", () => {
      delete img.dataset.pbpImgFixed;
      img.classList.add("pbp-img-broken");
      if (url) { imgFixCache.delete(imgFixCacheKey(url)); imgFixTried.add(url); }
      imgFixFixed = Math.max(0, imgFixFixed - 1);
      const b = imgFixBlockOf(img);
      if (b) imgFixRowFor(b, img); // reappears, as "still unavailable"
      imgFixNoteSettle();
    }, { once: true });
    img.src = entry.dataUri;
  }

  // Anything the page re-renders under us (translation filling/clearing the
  // .pb-tr layer, a retry rebuilding a block, the raw/rendered toggle) can
  // DISCONNECT <img> nodes this machinery still tracks. Without a prune, the
  // rows would point at nothing AND the queue would still carry those URLs --
  // so a click would request permission, spend budget and fetch images that no
  // longer exist on the page (Codex confirm-review MEDIUM). A debounced
  // observer covers every such path, not just the three in md-translate.
  function imgFixPrune() {
    imgFixFailed.forEach((set, u) => {
      set.forEach((img) => { if (!img.isConnected) set.delete(img); });
      if (!set.size) imgFixFailed.delete(u); // not "tried": if it comes back, it may be fixable
    });
    imgFixInFlight.forEach((set) => {
      set.forEach((img) => { if (!img.isConnected) set.delete(img); });
      // The entry itself stays: its fetch is already out, and a node re-added
      // during the flight still gets the result.
    });
    imgFixRowsSync();
    imgFixNoteRender();
  }
  let imgFixPruneTimer = null;
  if (typeof MutationObserver === "function") {
    new MutationObserver(() => {
      clearTimeout(imgFixPruneTimer);
      imgFixPruneTimer = setTimeout(imgFixPrune, 200);
    }).observe(renderedView, { childList: true, subtree: true });
  }

  // ---- In-place fix rows (design round, Codex-adjudicated).
  // The affordance lives NEXT TO the broken image, not in a bar: a sticky bar
  // covered the very text it floated over, and a bar pinned to the article head
  // was already off-screen by the time lazy images failed -- which is exactly
  // how this shipped broken ("images still don't show", while the notice sat
  // above the viewport, dutifully counting). One row per LOGICAL BLOCK, never
  // per <img>:
  //   - the row is a sibling AFTER the block, never inside it, so its button
  //     text can never leak into the block's textContent -> AI context, block
  //     fingerprints, translation input, Turndown markdown;
  //   - a <div> child of #rendered-view is a CONTAINER, not a block, for
  //     pbpAiIndexBlocks (md-ai-core.js:14/19: only P/H1-6/UL/OL/BLOCKQUOTE/
  //     TABLE/PRE count), and this one holds no block tags -- so block numbering
  //     is untouched;
  //   - translation inserts .pb-tr/.pb-tr-err with afterend(block), i.e. BEFORE
  //     this row, and every sibling check there is classList-guarded -- so the
  //     row is inert to that machinery and always ends up last in the group;
  //   - N broken images in one paragraph -> ONE row, ONE tab stop.
  // Copy is deliberately not "blocked by the site": the error listener sees any
  // https image failure (404, network, decode), not a diagnosed hotlink block.
  // block -> { row, msg, btn, imgs:Set<img> }. The row owns the exact <img>
  // nodes it speaks for: inferring them from the DOM ("does this block still
  // contain a broken image?") was wrong twice -- a TRANSLATED image lives in
  // the block's .pb-tr sibling, not inside the block, and a top-level <img>
  // fallback makes block === img, which querySelector never matches (Codex
  // acceptance). State is derived from this set, never re-scanned.
  const imgFixRows = new Map();
  function imgFixBlockOf(img) {
    // A .pb-tr (translated) block maps back to its ORIGINAL block, so the row
    // never lands inside the translation layer.
    const tr = img.closest(".pb-tr");
    if (tr) {
      const n = Number(tr.dataset.pbTr);
      const orig = n && typeof pbpAiBlockEl === "function" ? pbpAiBlockEl(n) : null;
      if (orig) return orig;
    }
    const block = img.closest("[data-pb]");
    if (block) return block;
    // Unindexed (raw <img> straight under #rendered-view): anchor on the image's
    // own top-level ancestor so the row still lands next to it.
    let el = img;
    while (el.parentElement && el.parentElement !== renderedView) el = el.parentElement;
    return el.parentElement === renderedView ? el : null;
  }
  function imgFixRowFor(block, img) {
    let e = imgFixRows.get(block);
    if (!e || !e.row.isConnected) {
      const row = document.createElement("div");
      row.className = "pbp-img-fix-ui";
      const msg = document.createElement("span");
      msg.className = "pbp-img-fix-msg";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "pbp-img-fix-btn";
      btn.textContent = t("mdImgFixBtn");
      // Offered once the hotlink fix has given up on a signed (expiring)
      // image URL -- see imgFixCanRefresh. Shares the link-button look.
      const refresh = document.createElement("button");
      refresh.type = "button";
      refresh.className = "pbp-img-fix-btn pbp-img-refresh-btn";
      refresh.textContent = t("mdImgRefreshSource");
      refresh.hidden = true;
      row.append(msg, btn, refresh);
      // After the block AND after any translation companions it already has --
      // inserting between a block and its .pb-tr would break the sibling contract
      // md-translate relies on (md-translate.js:1275-1283).
      let anchor = block;
      for (let s = anchor.nextElementSibling; s; s = s.nextElementSibling) {
        if (!s.classList || !(s.classList.contains("pb-tr") || s.classList.contains("pb-tr-err"))) break;
        anchor = s;
      }
      anchor.insertAdjacentElement("afterend", row);
      e = { row, msg, btn, refresh, imgs: new Set() };
      imgFixRows.set(block, e);
    }
    if (img) e.imgs.add(img);
    imgFixRowState(block, e);
    return e;
  }
  // Move focus off a node that is about to vanish, WITHOUT leaving a permanent
  // tabindex behind and without aiming at a display:none target (tr-only hides
  // the original block, and focus() on it silently no-ops -> focus falls to
  // <body>). Pick the nearest VISIBLE sibling of the row, make it focusable for
  // exactly as long as it holds focus, then clean the attribute up.
  function imgFixMoveFocusOut(row) {
    if (!row.contains(document.activeElement)) return;
    let target = null;
    for (let s = row.previousElementSibling; s; s = s.previousElementSibling) {
      if (s.offsetParent !== null || s === renderedView) { target = s; break; }
    }
    target = target || renderedView;
    const borrowed = !target.hasAttribute("tabindex");
    if (borrowed) target.setAttribute("tabindex", "-1");
    try { target.focus({ preventScroll: true }); } catch (_) { /* swallow-ok: focus call on detached or non-focusable element is best-effort */ }
    if (borrowed) {
      target.addEventListener("blur", () => target.removeAttribute("tabindex"), { once: true });
    }
  }
  // The row's state is a pure function of the <img> nodes it owns:
  //   any still queued/in-flight -> offer the action (disabled while running)
  //   all settled but still broken -> say so, drop the button (no dead click)
  //   none broken any more -> the row is done
  function imgFixRowState(block, e) {
    e.imgs.forEach((img) => {
      if (!img.isConnected || !img.classList.contains("pbp-img-broken")) e.imgs.delete(img);
    });
    if (!e.imgs.size) {
      imgFixMoveFocusOut(e.row);
      e.row.remove();
      imgFixRows.delete(block);
      return;
    }
    const actionable = [...e.imgs].some((img) => {
      const u = img.currentSrc || img.src || "";
      return imgFixFailed.has(u) || imgFixInFlight.has(u);
    });
    // Settled and still broken, with a signed URL among them: the signature
    // most likely expired, which no Referer fixes -- say so, and offer the one
    // thing that does (a fresh copy of the source page).
    const expired = !actionable && imgFixCanRefresh()
      && [...e.imgs].some((img) => pbpImgUrlLooksSigned(img.currentSrc || img.src || ""));
    e.msg.textContent = actionable ? t("mdImgFixFailed")
      : !expired ? t("mdImgFixUnfixable")
      : imgRefreshRunning ? t("mdImgRefreshing")
      : imgRefreshError || t("mdImgFixExpired");
    if (!actionable && e.btn.contains(document.activeElement)) imgFixMoveFocusOut(e.row);
    if (!expired && e.refresh.contains(document.activeElement)) imgFixMoveFocusOut(e.row);
    e.btn.hidden = !actionable;           // never a button that would fire an empty batch
    e.refresh.hidden = !expired;
    e.refresh.setAttribute("aria-disabled", String(imgRefreshRunning));
    // aria-disabled, NOT the disabled property: disabling the very button the
    // user just activated makes it unfocusable, and the focus falls to <body>
    // mid-run (Chromium, verified). This keeps it focusable and inert, and the
    // delegated handler below refuses to act on it.
    e.btn.setAttribute("aria-disabled", String(imgFixRunning));
  }
  function imgFixRowsSync() {
    [...imgFixRows.entries()].forEach(([block, e]) => imgFixRowState(block, e));
  }
  function imgFixNoteRender() {
    if (!imgFixNote) return; // sr-only live region: announces, never paints
    const n = imgFixFailed.size;
    imgFixNote.textContent = n ? t("mdImgFixNote", String(n)) : "";
  }
  // batch: an explicit, already-permission-checked URL list (the auto path
  // freezes what it verified). Without it the auto run re-read the whole queue
  // AFTER awaiting permissions.contains, so an origin that arrived in between
  // -- one the user never granted -- rode along in an automatic fetch, which
  // the privacy policy says can never happen (Codex confirm-review 4 P1).
  async function imgFixRun(viaGesture, batch) {
    // A batch that lands mid-run must not be dropped: remember it and re-arm
    // once this run drains, instead of returning into a state where nothing
    // re-schedules and the note claims "fixed N/N" while newer images stay
    // broken.
    if (imgFixRunning) { imgFixRerun = true; return; }
    if (!imgFixSourceOrigin) return;
    imgFixPrune(); // never ask permission for, or spend budget on, images the page has since dropped
    let urls = (batch || [...imgFixFailed.keys()]).filter((u) => imgFixFailed.has(u));
    if (!urls.length) return;
    imgFixRunning = true;
    imgFixRowsSync(); // every in-place button goes disabled for the whole run
    let ok = 0;
    try {
      const origins = [...new Set(urls.map((u) => { try { return new URL(u).origin; } catch (_) { /* swallow-ok: untrusted or relative URL string fails URL parse cleanly */  return ""; } }).filter(Boolean))];
      if (viaGesture) {
        let granted = false;
        // First await in the direct click chain (same contract as resolveEmbed).
        try { granted = await chrome.permissions.request({ origins: origins.map((o) => o + "/*") }); } catch (_) { /* swallow-ok: rejected or unavailable host permission request leaves granted=false */ }
        if (!granted) return;
      }
      origins.forEach((o) => imgFixOriginsSeen.add(o));
      // Move QUEUED -> IN-FLIGHT. The queue must not keep these (imgFixAdmits
      // would then count them twice against maxImages, since imgFixAttempted
      // already does), and a late-arriving <img> for the same URL has to be
      // able to join the live set rather than be turned away as "settled"
      // (Codex confirm-review 4, both P2s). imgFixTried is only stamped when
      // the run SETTLES the URL, below -- never at dispatch.
      urls.forEach((u) => {
        const set = imgFixFailed.get(u) || new Set();
        const live = imgFixInFlight.get(u);
        if (live) set.forEach((img) => live.add(img));
        else imgFixInFlight.set(u, set);
        imgFixFailed.delete(u);
      });
      imgFixAttempted += urls.length;
      const fetched = await pbpImgFixWithReferer(urls, imgFixSourceOrigin, PBP_EMBED_LIMITS, imgFixBudget);
      urls.forEach((u) => {
        const v = fetched.get(u);
        const set = imgFixInFlight.get(u) || new Set(); // may have grown during the fetch
        if (v && v.dataUri) {
          ok++;
          // byteLength = raw fetch size off v.bytes (kept only as a number --
          // holding the buffer would double peak memory for nothing);
          // decoded flips in imgFixApply's load listener (A4).
          const entry = { dataUri: v.dataUri, mime: v.mime, byteLength: v.bytes ? v.bytes.byteLength : NaN, decoded: false };
          imgFixCache.set(imgFixCacheKey(u), entry);
          set.forEach((img) => imgFixApply(img, entry, u));
        }
        imgFixInFlight.delete(u);
        imgFixTried.add(u); // settled either way: fixed, or given up on
      });
      imgFixFixed += ok;
    } finally {
      imgFixRunning = false;
      imgFixRowsSync();
      if (imgFixRerun || imgFixFailed.size) {
        // New arrivals (errors that landed mid-run): drain them in a follow-up
        // pass rather than stranding them. Over-cap items are never left in the
        // queue (settled above), so this cannot spin against unfixable work.
        imgFixRerun = false;
        clearTimeout(imgFixTimer);
        imgFixTimer = setTimeout(imgFixAutoCheck, 300);
      } else if (urls.length || imgFixStranded) {
        imgFixNoteSettle();
      }
    }
  }

  // Final aggregate ANNOUNCEMENT (sr-only). Counts are real outcomes:
  // imgFixFixed counts data URIs actually swapped in, never attempts. The unit
  // is distinct image URLs, not <img> nodes (the same URL can appear twice).
  function imgFixNoteSettle() {
    if (!imgFixNote) return;
    const total = imgFixAttempted + imgFixStranded;
    imgFixNote.textContent = (!total || imgFixFixed === total)
      ? "" : t("mdImgFixPartial", String(imgFixFixed), String(total));
  }

  // Drop the PER-ARTICLE half of the image-fix state. renderArticleContent()
  // calls this before it swaps #rendered-view's children; on the first render
  // everything below is already at these values, so it is a no-op there.
  //
  // Without it a replaced article inherits the previous one's accounting: the
  // sr-only note would announce "N of M" summed across two documents (a wrong
  // number read aloud, not merely a stale one), and imgFixObserved -- the
  // source of the export honesty note -- would leak the OLD article's broken
  // image URLs into the NEW article's exports. imgFixFailed/imgFixTried hold
  // detached <img> nodes and settled verdicts that say nothing about the new
  // document, and a queued imgFixTimer would drain against them.
  //
  // Deliberately NOT reset, in two groups:
  //   * Page-lifetime ceilings -- imgFixBudget (bytes), imgFixOriginsSeen
  //     (maxOrigins), imgFixCache (url -> dataUri). Resetting the first two
  //     would let each replacement punch a fresh hole through the page's
  //     network budget, which is the whole point of them being page-level; the
  //     cache is a deliberate cross-render win (raw toggle / translation
  //     re-renders already reuse it, and so will a replacement).
  //   * Live async state -- imgFixInFlight / imgFixRunning / imgFixRerun are
  //     owned by a run that is mid-fetch. Clearing them would strand its
  //     completion handler. imgFixAttempted therefore carries the still-
  //     outstanding URLs forward rather than zeroing, so an in-flight batch
  //     stays charged against maxImages instead of being silently refunded.
  function imgFixResetForNewArticle() {
    imgFixFailed.clear();
    imgFixTried.clear();
    imgFixObserved.clear();
    imgFixAttempted = imgFixInFlight.size;
    imgFixFixed = 0;
    imgFixStranded = 0;
    clearTimeout(imgFixTimer);
    imgFixTimer = null;
    if (imgFixNote) imgFixNote.textContent = "";
  }
  async function imgFixAutoCheck() {
    imgFixPrune(); // renders the note too
    if (!imgFixSourceOrigin || !imgFixFailed.size) return;
    // FREEZE the batch before the first await: whatever lands in the queue while
    // permissions.contains resolves has NOT been checked, and must not ride
    // along in an automatic (no-prompt) fetch (Codex confirm-review 4 P1). It
    // stays queued and gets its own pass -- behind the button if its origin is
    // ungranted.
    const batch = [...imgFixFailed.keys()];
    const origins = [...new Set(batch.map((u) => { try { return new URL(u).origin; } catch (_) { /* swallow-ok: untrusted or relative URL string fails URL parse cleanly */  return ""; } }).filter(Boolean))];
    if (!origins.length) return;
    for (const o of origins) {
      const has = await chrome.permissions.contains({ origins: [o + "/*"] }).catch(() => /* swallow-ok: failed host permission query treats origin as ungranted */ false);
      if (!has) return; // any ungranted origin -> stay behind the button (never auto-request)
    }
    imgFixRun(false, batch);
  }
  // One delegated handler for every in-place button (they come and go with the
  // rows). Any of them fixes the WHOLE page -- one permission prompt, not one
  // per image -- so the label says so ("try to fix this page's images").
  // The click freezes its batch: chrome.permissions.request must ask for
  // exactly the origins the user is being shown, and the grant it returns must
  // not be stretched to cover an origin that arrived while the prompt was open.
  renderedView.addEventListener("click", (e) => {
    const btn = e.target.closest && e.target.closest(".pbp-img-fix-btn:not(.pbp-img-refresh-btn)");
    if (!btn || btn.getAttribute("aria-disabled") === "true") return;
    imgFixRun(true, [...imgFixFailed.keys()]);
  });
  // "Refresh the original page and reload" (2026-10-19): for images whose
  // signed URL expired. The source tab is reloaded (fresh signatures), the
  // article re-extracted from it, and this page reloads onto the new payload
  // -- the same write-then-reload the engine switch uses. Unlike that switch
  // it never swaps the article for a loading or error shell: if anything
  // fails, the article stays and the row says why.
  renderedView.addEventListener("click", async (e) => {
    const btn = e.target.closest && e.target.closest(".pbp-img-refresh-btn");
    if (!btn || btn.getAttribute("aria-disabled") === "true" || imgRefreshRunning || !imgFixCanRefresh()) return;
    let origin = "";
    try { origin = new URL(sourceTabUrl).origin; } catch (_) { /* swallow-ok: untrusted or relative URL string fails URL parse cleanly */  return; }
    imgRefreshRunning = true;
    imgRefreshError = "";
    imgFixRowsSync();
    let pr = null;
    try {
      // First await in the click chain. activeTab is revoked by the reload (a
      // navigation), so re-extracting needs this exact origin granted; asked
      // only here, from the user's click (root AGENTS.md first-grant rule).
      let granted = false;
      try { granted = await chrome.permissions.request({ origins: [origin + "/*"] }); } catch (_) { /* swallow-ok: Chrome permissions API rejection is treated as ungranted */ }
      if (!granted) return;
      try {
        pr = await chrome.runtime.sendMessage({
          type: "reextractMarkdown", tabId: srcTabId, url, engine: "local", sourceTabUrl,
          account: bookmarkAccount, tags, description: bookmarkNotes, k, reloadSource: true,
          ..._reextractSlot
        });
      } catch (_diagErr) { console.warn("[md-preview] image refresh message failed:", typeof pbpSafeErrorName === "function" ? pbpSafeErrorName(_diagErr) : "Error");  pr = { ok: false, error: "network" }; }
      if (pr && pr.ok) { location.reload(); return; }
      imgRefreshError = pr && pr.error === "host_permission" ? t("mdImgFixUnfixable") : friendlyEngineErr(pr);
    } finally {
      if (!(pr && pr.ok)) {
        imgRefreshRunning = false;
        imgFixRowsSync();
      }
    }
  });
  renderedView.addEventListener("error", (e) => {
    const img = e.target;
    if (!img || img.tagName !== "IMG" || img.dataset.pbpImgFixed) return;
    const u = img.currentSrc || img.src || "";
    if (!/^https:\/\//i.test(u)) return; // data:/blob:/http: not fixable through this channel
    imgFixObserved.add(u); // export honesty note: this link is now KNOWN to fail at least here
    img.classList.add("pbp-img-broken");
    const cached = imgFixCache.get(imgFixCacheKey(u));
    if (cached) { imgFixApply(img, cached, u); return; }
    // The row is created only AFTER the queue decision below, and always via
    // imgFixRowFor(block, img) so it OWNS this node. Creating it up-front left a
    // button that fired an empty batch for a URL that was never queued (already
    // settled, or over the page ceiling) -- Codex acceptance.
    const block = imgFixBlockOf(img);
    const row = (b) => { if (b) imgFixRowFor(b, img); };
    // A fetch for this exact URL is already out: join its set so the result is
    // applied to THIS node too. Checking imgFixTried first would have turned a
    // second lazy <img> of the same image away for good (Codex confirm-review 4).
    const live = imgFixInFlight.get(u);
    if (live) { live.add(img); row(block); return; }
    if (imgFixTried.has(u)) { row(block); return; } // settled and still broken -> row says so, no button
    let set = imgFixFailed.get(u);
    if (!set) {
      // Per-URL ceiling check AT ENTRY: an image over the page's limits is
      // settled here and never queued, so the drain loop only ever sees work it
      // can actually do.
      if (!imgFixAdmits(u)) {
        imgFixTried.add(u);
        imgFixStranded++;
        imgFixNoteSettle();
        row(block); // honest: the image failed, and this page will not retry it
        return;
      }
      set = new Set();
      imgFixFailed.set(u, set);
    }
    set.add(img);
    row(block);
    clearTimeout(imgFixTimer);
    imgFixTimer = setTimeout(imgFixAutoCheck, 400);
  }, true);

  // ---- The article render, as ONE re-callable step ----------------------
  // Markdown -> renderMarkdown() (still the lone sanitize point; this function
  // adds no second HTML-producing path) -> lazy-img attrs -> innerHTML ->
  // forum marking -> lang/dir -> stats repaint -> post-paint enhancers, in
  // exactly that order. Extracted verbatim from the inline first-render block
  // so an in-place replacement can re-run the identical sequence instead of
  // reloading the page. Two callers today: the initial render below (once per
  // page load) and _applyArticleCommit's in-place swap inside the
  // pbp:article-will-replace transaction (e.g. a video transcript commit).
  //
  // Everything it touches is scoped to #rendered-view's CHILDREN — the element
  // itself is never replaced, which is what lets the one-time ResizeObserver,
  // the image-error capture listener installed above, and the TOC click
  // delegate all survive a re-render.
  function renderArticleContent(markdown) {
    // Captured at SCHEDULING time (here), not inside the callbacks: a callback
    // that read _articleRevision itself would always see the current value and
    // never bail. CALLER CONTRACT: bump _articleRevision BEFORE calling this,
    // never inside it — the spec's transaction needs the new revision in hand
    // for pbp:article-will-replace, i.e. strictly before the render, and a
    // bump made after this line would leave the outgoing article's in-flight
    // enhancers fenced with the SAME value the new render captured, i.e. not
    // fenced at all.
    //
    // Scope of the fence, precisely: it guards enhancer ENTRY, not the
    // interiors of the multi-frame loops they start. highlightCodeBlocksChunked
    // snapshots its block list and walks it 4 blocks per rAF; pbpMermaidEnhance
    // awaits one render per fence in a for-loop. A bump mid-loop stops neither.
    // That is bounded and benign rather than a correctness hole: both snapshot
    // their nodes BEFORE the swap, so a straggler writes into elements already
    // detached from the document and nothing visible changes — wasted CPU (and
    // a Mermaid pipeline racing the new article's own), not DOM
    // corruption. Do not read the guards below as stronger than that.
    const rev = _articleRevision;
    let renderedHtml = renderMarkdown(markdown);
    if (_isOcrSource || (info.localOcrReopen === true && pbpIsLocalDocUrl(url))) renderedHtml = _pbpReaderOfflineOcrImages(renderedHtml);
    renderedHtml = pbpReaderLazyImages(renderedHtml);
    // Everything above is pure: a throw in renderMarkdown leaves the current
    // article and this state untouched. From here on we are committing, so the
    // per-article image-fix accounting is dropped in the same breath as the
    // DOM it describes (no-op on first render; see imgFixResetForNewArticle
    // for what deliberately survives).
    imgFixResetForNewArticle();
    renderedView.innerHTML = renderedHtml;
    if (renderedHtml.includes("<img")) pbpMarkFigureCaptions(renderedView);
    if (renderedHtml.includes("<ol")) pbpReaderFitListMarkers(renderedView);
    if (renderedHtml.includes("<table")) pbpReaderFitTableCells(renderedView);
    const firstHeading = renderedView.firstElementChild;
    articleTitleEl.hidden = !!(firstHeading && /^H[1-6]$/.test(firstHeading.tagName)
      && firstHeading.textContent.trim() === (title || "").trim());
    // Forum pages + any page with a nested blockquote: split into per-comment blocks
    // BEFORE the AI layer indexes (pbp:rendered). Structural detection (blockquote blockquote)
    // means Reddit and similar pages benefit without a per-site rule. Single-level quotes
    // are untouched. canonicalMarkdown (export/Copy/Raw) is unaffected — DOM-only.
    if (typeof pbpForumShouldMark === "function" && pbpForumShouldMark(info, renderedView) && typeof pbpForumMarkComments === "function") pbpForumMarkComments(renderedView);
    // Clear BEFORE detecting: on the first render #rendered-view is fresh DOM
    // and both removals are no-ops, but a re-render inherits the previous
    // article's attributes — an Arabic article followed by an English one would
    // otherwise keep dir="rtl" (and its lang) forever, since the detection
    // branches below only ever SET. Detection must therefore be idempotent.
    renderedView.removeAttribute("lang");
    renderedView.removeAttribute("dir");
    delete renderedView.dataset.pbScriptLang;
    // Script first (it picks the CJK font), except where the page declares a
    // non-CJK language and CJK is a minority; the source page's language, or
    // "und", for everything glyphs cannot place (pbpReaderArticleLang).
    const readingLang = pbpReaderArticleLang(markdown, info && info.lang);
    if (readingLang) renderedView.lang = readingLang; // article-script font + the language assistive tech reads it in
    articleTitleEl.lang = readingLang || "";
    // The script-level verdict translation keys on (entry hiding, the
    // source-script check, the section's default fold): CJK / RTL only, ""
    // for everything else -- a site-template lang="en" on a German page must
    // not hide Translate for an English target.
    const rtlArticle = pbpReaderIsRtlLang(readingLang);
    renderedView.dataset.pbScriptLang = /^(zh-Hans|zh-Hant|ja|ko)$/.test(readingLang) ? readingLang
      : rtlArticle ? readingLang.split("-")[0].toLowerCase() : "";
    // D9-3: RTL article -> container-level dir, so the text and the logical
    // (inline-start) borders/insets of blockquotes, lists and the TOC mirror.
    if (rtlArticle) renderedView.dir = "rtl";
    articleTitleEl.dir = rtlArticle ? "rtl" : "ltr";
    // First measurement runs in rAF, after article injection/layout. The
    // ResizeObserver that keeps it fresh is installed ONCE at the call site
    // below — it observes #rendered-view, which this function never replaces.
    if (queueReadingStats) queueReadingStats();
    // Syntax highlighting is OFF the critical first-paint path: the article paints
    // immediately, then — only if it actually contains code — highlight.js is lazy-loaded
    // and applied after paint (rAF). Avoids blocking the page on a 122KB compile + a
    // synchronous whole-document highlight pass (the cold-load spinner).
    if (renderedView.querySelector("pre > code")) {
      requestAnimationFrame(() => {
        if (rev !== _articleRevision) return;
        ensureHljs().then(() => { if (rev === _articleRevision) highlightCodeBlocksChunked(renderedView); });
      });
    }
    // Mermaid fences render locally into data-URI figures — lazy (module only
    // loads its 3.4MB vendor when a fence exists) and off the first paint.
    if (typeof pbpMermaidEnhance === "function" && renderedView.querySelector("pre > code.language-mermaid")) {
      requestAnimationFrame(() => {
        if (rev !== _articleRevision) return;
        pbpMermaidEnhance(renderedView).catch(() => { /* swallow-ok: Mermaid render or retheme failure keeps existing fence or prior SVG */ });
      });
    }
    // Math rendering — ONLY for LaTeX-bearing content (info.math, e.g. arXiv). Gating on
    // the flag (not just a "$") keeps KaTeX off every other page so currency like "$5"
    // is never mangled. Off the first-paint path (rAF), degrades to $...$ source on error.
    if (info.math && /\$/.test(renderedView.textContent + title)) {
      requestAnimationFrame(() => {
        if (rev !== _articleRevision) return;
        return ensureKatex().then(() => {
          if (rev !== _articleRevision) return;
          if (typeof renderMathInElement === "function") {
            try {
              [renderedView, previewTitleEl, articleTitleEl].forEach(el => pbpRenderMath(el));
            } catch (_) { /* swallow-ok: math rendering or stylesheet load failure leaves raw TeX readable */  /* leave $...$ source visible on failure */ }
          }
        });
      });
    }
  }

  window.pbpReaderScroll = pbpReaderInitScroll(url, renderedView, pbpScrollMapBlocks);
  pbpReaderTrackResize(renderedView);
  renderArticleContent(canonicalMarkdown);
  // One observer for the life of the page: #rendered-view is a stable element
  // (renderArticleContent only swaps its children), so re-installing this per
  // render would stack duplicate observers on the same target for nothing.
  if (queueReadingStats && typeof ResizeObserver === "function") new ResizeObserver(queueReadingStats).observe(renderedView);
  // md-video.js is lazy-loaded on video detection (roadmap #27). This is the
  // COMMON render path's mount (a normal video preview arrives here with its
  // markdown already in the payload, never through the pending/restore
  // branches), so it must settle the module itself — the Codex review caught
  // that leaving only the typeof guard here silently dropped the player and
  // caption panel for every ordinary video preview.
  if (typeof pbpVideoDetect === "function" && pbpVideoDetect(sourceTabUrl || url)) {
    ensureVideoModule().catch(() => { /* swallow-ok: load failure is reported once by the pbpVideoInit availability check below */ }).then(() => {
      if (typeof pbpVideoInit === "function") pbpVideoInit({ pageUrl: sourceTabUrl || url, title: title, tabId: srcTabId, account: libraryOwner });
      else console.warn("[pbp-video] mount unavailable: md-video.js failed to load");
    });
  }

  // ---- Build TOC sidebar from the canonical markdown ----
  const tocNav = document.getElementById("toc");
  const tocList = document.getElementById("toc-list");
  // Rail accordion (spec 2026-07-04): installed ONCE here, regardless of
  // whether headings exist below -- #toc's own [hidden] gate (owned by
  // rebuildToc) stays the orthogonal "does a TOC exist at all" control; this is
  // "is its content collapsed" and coexists with it. Keeping it outside
  // rebuildToc is what lets the collapsed/expanded state survive a rebuild.
  pbpRailCollapsible(tocNav, "toc", { label: tocNav.querySelector(".rail-label"), defaultCollapsed: false });
  const expSec = document.getElementById("export-section");
  if (expSec) exportCollapse = pbpRailCollapsible(expSec, "export", { label: expSec.querySelector(".rail-label"), defaultCollapsed: true });
  // ONE delegated click handler for the whole TOC, bound to the container that
  // outlives every rebuild. It used to be an anonymous listener added inside
  // the "has headings" branch, i.e. per build — harmless while there was only
  // ever one build, but a second one would have stacked a duplicate handler
  // (and every jump would fire twice). Delegation also means rebuildToc() can
  // freely discard and recreate the <a> elements it targets.
  //
  // In translated-only view the id stays on a hidden heading. Body links
  // still use native fragment history, including repeated clicks on one hash.
  function jumpToHeading(e) {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const toc = e.currentTarget === tocList;
    if (!toc && !document.body.classList.contains("tr-only")) return;
    const a = e.target.closest(toc ? "a[data-slug]" : 'a[href^="#"]');
    if (!a || a.hasAttribute("download") || (a.target && a.target !== "_self")) return;
    let slug = a.dataset.slug;
    if (!toc) {
      const href = a.getAttribute("href");
      if (href === "#" || pbpFnHrefParse(href)) return;
      try { slug = decodeURIComponent(href.slice(1)); }
      catch (_) { /* swallow-ok: leave malformed fragments to native navigation */ return; }
    }
    const headEl = renderedView.querySelector("#" + cssEscape(slug));
    if (!headEl || !headEl.matches("h1,h2,h3,h4,h5,h6")) return;
    const target = trOnlyScrollTarget(headEl);
    if (!toc && target === headEl) return;
    if (target !== headEl) {
      e.preventDefault();
      // Record the link's departure point BEFORE moving. Letting the default
      // action fire afterwards saves the destination as the Back position.
      if (!toc && location.hash !== a.hash) location.hash = a.hash;
    }
    pbpFocusArticleTarget(target);
    if (target !== headEl) pbpScrollArticleTarget(target, { block: "start" });
  }
  tocList.addEventListener("click", jumpToHeading);
  renderedView.addEventListener("click", jumpToHeading);

  // Rebuild the sidebar from whatever is currently in #rendered-view. Safe to
  // call repeatedly: it clears the list, re-hides #toc when the new article has
  // no headings (the old build could only ever REVEAL it, so a headingless
  // replacement would have left an empty TOC on screen), and swaps the
  // scroll-spy rather than stacking a second observer over the first.
  function rebuildToc() {
    // Walk the already-rendered (and sanitized) headings so each TOC anchor
    // equals a real element id (buildToc's markdown-derived slugs can diverge from
    // marked's rendered ids for headings with inline links/images or duplicates).
    const headings = Array.from(renderedView.querySelectorAll("h2[id], h3[id], h4[id]"))
      .filter(el => !el.closest("blockquote"))
      .map((el) => ({ level: +el.tagName[1], text: el.textContent, slug: el.id }))
      .filter((h) => h.slug);

    // Tear the old spy down BEFORE the links it holds leave the DOM, so its
    // IntersectionObserver and scroll listener never outlive their targets.
    if (_scrollSpyDispose) { _scrollSpyDispose(); _scrollSpyDispose = null; }
    tocList.replaceChildren();
    // The entries are the article's headings, not UI text: they take the
    // article's lang (and with it its :lang() font stack), or a Chinese
    // article read in a Japanese or English UI set its TOC in Japanese /
    // Traditional-first glyphs. No article lang: inherit the UI's.
    if (renderedView.lang) tocList.lang = renderedView.lang;
    else tocList.removeAttribute("lang");
    if (renderedView.dir) tocList.dir = renderedView.dir;
    else tocList.removeAttribute("dir");
    if (!headings.length) {
      tocNav.hidden = true; // #toc ships hidden, so this is a no-op on first render
      return;
    }
    const autoDirLinks = !renderedView.dir && (!renderedView.lang || renderedView.lang === "und");
    const frag = document.createDocumentFragment();
    headings.forEach((h) => {
      const li = document.createElement("li");
      const a = document.createElement("a");
      a.href = "#" + h.slug;
      a.textContent = h.text;
      a.title = h.text; // full heading text -- CSS ellipsis-truncates the visible line (~:13px density), title recovers it
      if (autoDirLinks) a.dir = "auto";
      a.dataset.level = String(h.level);
      a.dataset.slug = h.slug;
      li.appendChild(a);
      frag.appendChild(li);
    });
    tocList.appendChild(frag);
    tocNav.hidden = false;
    _scrollSpyDispose = setupScrollSpy(renderedView, tocList);
  }
  rebuildToc();
  setupDrawer();

  // Notify the md-ai layer (md-ai-core / md-translate / md-ask) that the
  // article DOM is final. Fires even when the TOC is absent. detail.url is
  // the cache-key source for tr_/ask_/trview_ entries (md_preview_data is
  // already removed from storage at this point; the page holds the markdown
  // in closure and md-ai reads text via the DOM blocks).
  // detail.forum: md-skim switches to the discussion-thread prompt variant on
  // it. Reuse the SAME determination the comment-marking pass above used —
  // pbpForumShouldMark covers the site-rule flag AND structural detection
  // (nested blockquotes: Reddit-likes with no per-site rule), so the prompt
  // variant and the comment styling always agree.
  const _isForumPage = (typeof pbpForumShouldMark === "function")
    ? !!pbpForumShouldMark(info, renderedView) : !!info.forum;
  await pbpDeferredScriptsReady;
  // For pbp:rendered, account is the personal library owner. The slot's
  // account is passed separately as bookmarkAccount on this event.
  notifiedAccount = bookmarkAccount;
  document.dispatchEvent(new CustomEvent("pbp:rendered", { detail: { url, bookmarkUrl, title, forum: _isForumPage, account: libraryOwner, bookmarkAccount, bookmark: { tags, notes: bookmarkNotes, sourceTabId: srcTabId, sourceTabUrl, draft: bookmarkDraft } } }));

  // Raw view populated lazily on first switch

  // View toggle
  const btnRaw = document.getElementById("btn-raw");
  const btnRendered = document.getElementById("btn-rendered");
  const rawView = document.getElementById("raw-view");
  // Has the raw <pre> ever been filled? The fill used to be guarded on
  // `!rawView.textContent`, which is the same test as this flag for a first
  // fill (canonical markdown is non-empty — the blank case returned long ago)
  // but says nothing about staleness afterwards: once populated, the old guard
  // could never refresh it, so a canonical change would silently leave the raw
  // view showing the previous article. The flag separates "not filled yet"
  // (lazy fill, below) from "filled and therefore must be kept in sync"
  // (syncRawView).
  let _rawFilled = false;
  // Push the current canonical markdown into the raw view — but only if the
  // user has ever opened it. Deliberately does NOT switch views or fill it
  // early: an untouched raw view stays lazy and gets the fresh text on its
  // first activation anyway. Nothing changes canonical markdown today, so this
  // is unreachable on the first-render path.
  //
  // Writing textContent tears the <pre>'s box down and rebuilds it, so the
  // reader is dumped at the top unless we put them back — and "silently
  // scrolled to the top" is the same felt regression as the page reload this
  // whole campaign exists to remove. Position is preserved on both axes it
  // could live on: rawView.scrollTop (zero today — the WINDOW is the scroller,
  // not this element — but correct the day the layout changes) and, when raw
  // is the view actually on screen, the window's position expressed as a
  // fraction of the raw box, reusing the same mapping the btnRaw/btnRendered
  // handlers below already use across a view switch. Approximate by design:
  // the old content's fraction lands on the new content's height.
  function syncRawView() {
    if (!_rawFilled) return;
    const onScreen = !rawView.classList.contains("hidden");
    const prevScrollTop = rawView.scrollTop;
    let frac = null;
    if (onScreen) {
      const top = rawView.getBoundingClientRect().top + window.scrollY;
      const h = rawView.scrollHeight || 1; // guard: div-by-zero if not yet laid out
      frac = Math.min(Math.max((window.scrollY - top) / h, 0), 0.999);
    }
    rawView.textContent = getMarkdown();
    rawView.scrollTop = prevScrollTop;
    if (frac !== null) {
      // getBoundingClientRect forces the layout the write invalidated, so the
      // height below is the NEW content's.
      const top = rawView.getBoundingClientRect().top + window.scrollY;
      window.scrollTo(0, top + frac * rawView.scrollHeight);
    }
  }

  // ---- In-place article replacement (spec: 最小安全渲染切口) ----
  // Everything the swap needs now exists and is re-callable: the canonical
  // markdown binding, the render pipeline, the TOC rebuild, the reading-stat
  // recompute, the raw-view sync. Installing the applier HERE (and not
  // earlier) is what makes "commit succeeded" mean "the article on screen is
  // the committed one" rather than "half of it is".
  //
  // Steps 3-5 of the commit transaction; steps 1-2 (validation, storage) ran
  // in pbpVideoCommitTranscript before this was called. Deliberately
  // SYNCHRONOUS end to end: rebuildToc() tears the old scroll spy down, and
  // that teardown sits structurally AFTER renderArticleContent() has already
  // swapped #rendered-view's children, so an await between them would leave an
  // IntersectionObserver holding links that are already detached from the
  // document. Do not make this async.
  _applyArticleCommit = (markdown, meta) => {
    // Bump BEFORE announcing and before rendering. Listeners fence their
    // in-flight work on detail.revision, and renderArticleContent() captures
    // the counter as the fence for its own deferred enhancers (its caller
    // contract: bump first, never inside).
    _articleRevision++;
    // ONE detail object for both events, so a will-replace listener and the
    // matching replaced listener cannot disagree about which revision they are
    // looking at.
    //
    // forum: the bootstrap determination, deliberately NOT recomputed. It has
    // to be known at will-replace time, i.e. before the new DOM exists, and
    // the site-rule half (info.forum) is a property of the page, not of the
    // article text. The structural half re-runs by itself inside
    // renderArticleContent (pbpForumShouldMark + pbpForumMarkComments against
    // the new DOM), so the comment MARKUP always matches the new article even
    // when this flag describes the page it was opened as.
    //
    // Not re-run here on purpose: pbpLatexNormalize. A caption transcript is
    // spoken text with no scraped TeX, so normalizing it could only mangle
    // plain speech ("$5", "100%"); info.math stays the extraction-time flag it
    // has always been, and renderArticleContent's own KaTeX gate keeps
    // deciding per render whether the new text contains any "$" at all.
    // Frozen: ONE object serves both events (T3 review F4) -- a listener
    // mutating it would silently corrupt what every later listener sees.
    const detail = Object.freeze({ revision: _articleRevision, reason: meta.reason, url, title, forum: _isForumPage, account: libraryOwner });
    document.dispatchEvent(new CustomEvent("pbp:article-will-replace", { detail }));
    // Failure containment (T3 review F1): will-replace has told every
    // subscriber to tear down; if any step below throws, article-replaced must
    // STILL fire, or the subscribers stay torn down for the session -- a page
    // with a half-rendered article and live subscribers beats one with dead
    // subscribers. The throw still propagates for traceability.
    try {
      // A failed render or TOC rebuild must not expose detached blocks
      // to the replacement listeners in finally.
      if (typeof pbpAiIndexBlocks === "function") pbpAiIndexBlocks(null);
      canonicalMarkdown = markdown;
      renderArticleContent(canonicalMarkdown);
      rebuildToc();
      refreshReadingStats();
      // Raw view: content follows canonical immediately, but the view MODE does
      // not change. A reader sitting in raw stays in raw (syncRawView keeps their
      // position); forcing them back to rendered would be its own felt reset.
      syncRawView();
      // md-ai-core's block index still points at the OLD elements until this
      // runs. The first render's index was built by md-ai-core's pbp:rendered
      // listener -- which must NOT be re-dispatched (that event means "first
      // render finished" and re-firing it would re-run every one-shot init in
      // the md-ai layer), so the index is rebuilt explicitly, and BEFORE
      // article-replaced lets any listener read it.
      if (typeof pbpAiIndexBlocks === "function") pbpAiIndexBlocks(renderedView);
    } finally {
      document.dispatchEvent(new CustomEvent("pbp:article-replaced", { detail }));
    }
  };

  // Reading-position mapping across the switch: Raw (13px <pre>) and Rendered
  // (clamp 17-22px article typography) are the same content at very different
  // heights, so keeping window.scrollY strands the reader. Map by content-block
  // index instead (approximate is fine): find the topmost visible block in the
  // view being LEFT, convert to a fraction of total blocks, land on the same
  // fraction in the view being ENTERED. Indexed lazily via md-ai-core.js's
  // pbpAiIndexBlocks — translate/ask only index when AI is configured, so this
  // can't assume it already ran.
  function pbpScrollMapBlocks() {
    if (typeof pbpAiBlocks !== "function") return [];
    if (!pbpAiBlocks().length && typeof pbpAiIndexBlocks === "function") pbpAiIndexBlocks(renderedView);
    return pbpAiBlocks();
  }

  btnRaw.addEventListener("click", () => {
    window.pbpReaderScroll.cancel();
    const blocks = pbpScrollMapBlocks();
    let frac = null;
    if (blocks.length && !renderedView.classList.contains("hidden") && !renderedView.hidden) {
      const anchor = pbpReaderCaptureAnchor(blocks);
      if (anchor) frac = (anchor.n - 1) / blocks.length;
    }
    if (!_rawFilled) { rawView.textContent = getMarkdown(); _rawFilled = true; }
    rawView.classList.remove("hidden");
    renderedView.classList.add("hidden");
    btnRaw.classList.add("active");
    btnRendered.classList.remove("active");
    btnRaw.setAttribute("aria-pressed", "true");
    btnRendered.setAttribute("aria-pressed", "false");
    document.body.classList.add("raw-active");
    if (typeof window.pbpExplainSyncImageA11y === "function") window.pbpExplainSyncImageA11y();
    if (frac !== null) {
      const top = rawView.getBoundingClientRect().top + window.scrollY;
      window.scrollTo(0, top + frac * rawView.scrollHeight);
    }
  });
  btnRendered.addEventListener("click", () => {
    let frac = null;
    if (!rawView.classList.contains("hidden")) {
      const top = rawView.getBoundingClientRect().top + window.scrollY;
      const h = rawView.scrollHeight || 1; // guard: div-by-zero if not yet laid out
      frac = Math.min(Math.max((window.scrollY - top) / h, 0), 0.999);
    }
    renderedView.classList.remove("hidden");
    rawView.classList.add("hidden");
    btnRendered.classList.add("active");
    btnRaw.classList.remove("active");
    btnRendered.setAttribute("aria-pressed", "true");
    btnRaw.setAttribute("aria-pressed", "false");
    document.body.classList.remove("raw-active");
    if (typeof window.pbpExplainSyncImageA11y === "function") window.pbpExplainSyncImageA11y();
    if (frac !== null) {
      const blocks = pbpScrollMapBlocks();
      if (blocks.length) {
        const idx = Math.min(Math.floor(frac * blocks.length), blocks.length - 1);
        pbpReaderAnchorTarget(blocks[idx].el).scrollIntoView({ block: "start", behavior: "instant" });
      }
    }
  });
  document.addEventListener("pbp:ensure-article-visible", () => {
    if (!document.body.classList.contains("raw-active")) return;
    renderedView.classList.remove("hidden");
    rawView.classList.add("hidden");
    btnRendered.classList.add("active");
    btnRaw.classList.remove("active");
    btnRendered.setAttribute("aria-pressed", "true");
    btnRaw.setAttribute("aria-pressed", "false");
    document.body.classList.remove("raw-active");
    if (typeof window.pbpExplainSyncImageA11y === "function") window.pbpExplainSyncImageA11y();
  });

  // Give the article one layout pass. Video retries its own view after the
  // final transcript batch and on first entry if it opened in the other view.
  const scroll = window.pbpReaderScroll;
  scroll.initialRestore = scroll.restoreInitial();

  // Copy buttons
  document.getElementById("btn-copy-md").addEventListener("click", async (e) => {
    if (_exporting) return;
    const btn = e.currentTarget;
    const job = captureExportJob();
    _exporting = true;
    setExportBusy(true);
    let failure = null, copied = false;
    try {
      await prepareExportAsk(job);
      const body = buildExportMarkdown(job);
      await requireExportOwner(job);
      copied = await copyToClipboard(body, btn, { exportNote: true });
    } catch (error) {
      failure = error;
      console.warn("[export] markdown copy failed:", error?.name, error?.message);
    } finally { setExportBusy(false); _exporting = false; }
    if (failure) showExportNote(exportErrorText(failure), true);
    else if (!copied) showExportNote(t("mdCopyFailed", t("mdExportMore")), true);
    else imgFixExportNote(false);
  });
  document.getElementById("btn-copy-html").addEventListener("click", async (e) => {
    // Capture the target BEFORE any await — per DOM spec, currentTarget is nulled
    // once the event dispatch that invoked this listener finishes, and this handler
    // crosses real async boundaries (ensureHljs's script load, loadHljsCss's fetches)
    // before ever touching it. Same fix already applied to btn-copy-md.
    const btn = e.currentTarget;
    // Gated like the three downloads below, for the same reason: the label
    // flash copyToClipboard gives is the LAST thing this handler does, and
    // everything ahead of it runs with the page perfectly still -- a 122KB
    // highlight.js injection, the KaTeX pair, and pbpMermaidWarmExport, which
    // is seconds on an article carrying several diagrams. A second click on
    // that silence read as "the first one missed" and ran a whole second
    // pipeline that wrote the clipboard again.
    if (_exporting) return;
    _exporting = true;
    setExportBusy(true);
    let failed = null, copied = false;
    const job = captureExportJob({ rich: true });
    try {
      // Same content as the HTML download: a complete styled doc that follows the
      // original/bilingual/translation-only view (getViewMarkdown), copied as
      // text — symmetric with Copy MD == Download MD. (Was renderedView.innerHTML,
      // which always carried every .pb-tr block regardless of the selected view.)
      // Pass RAW view markdown (no YAML frontmatter) — composeStyledHtml renders
      // the frontmatter as a styled <header>, so feeding it the YAML-prefixed
      // buildExportMarkdown() would double it into the body as plain text.
      if (renderedView.querySelector("pre > code")) await ensureHljs(); // so composeStyledHtml highlights
      const hljsCss = await loadHljsCss();
      if (info.math) await ensureKatex(); // so composeStyledHtml renders math (mirrors hljs above)
      const katexCss = info.math ? await loadKatexCss() : "";
      await prepareExportAsk(job);
      const _copyOpts = job.opts;
      // Copy cannot embed: clamp like buildExportMarkdown above (Codex, plan A).
      if (typeof pbpMermaidWarmExport === "function") await pbpMermaidWarmExport(renderedView);
      const doc = composeStyledHtml(job.md, job.meta, { ..._copyOpts, imagePolicy: _copyOpts.imagePolicy === "embed" ? "keep" : _copyOpts.imagePolicy, hljsCss, katexCss, lang: job.lang, dir: job.dir });
      await requireExportOwner(job);
      copied = await copyToClipboard(doc, btn, { exportNote: true });
    } catch (err) {
      // ensureHljs/ensureKatex reject on a failed injection and the mermaid warm
      // pass can throw on malformed diagram source; name/message only, per the
      // swallowed-exception rule.
      failed = err;
      console.warn("[export] styled HTML copy failed:", err && err.name, err && err.message);
    } finally {
      setExportBusy(false);
      _exporting = false;
    }
    if (failed) { showExportNote(exportErrorText(failed), true); return; }
    if (!copied) { showExportNote(t("mdCopyFailed", t("mdExportMore")), true); return; }
    // After the busy line is cleared, never before it -- the same ordering the
    // downloads keep for their honest notes (the busy text shares this element).
    imgFixExportNote(false);
  });

  // Download buttons
  const safeTitle = safeFilename(title);
  // Re-entrancy gate for the three download exits, the same shape doSend uses
  // for Send-to. With imagePolicy=embed a download runs a host-permission
  // prompt and then a budgeted image-fetch round (plus a Referer retry pass,
  // plus pbpMermaidWarmExport for EPUB): seconds to tens of seconds with the
  // page perfectly still, so a second click read as "the first one missed" and
  // started a whole second pass that landed a second file of the same name.
  // Copy HTML shares the gate (its handler above reads these through the
  // closure): it runs no resolveEmbed pass, but it does lazily inject hljs and
  // KaTeX and warm every mermaid diagram first, which is the same seconds of
  // stillness from the reader's side. Copy MD shares the gate now that it may
  // load a completed Ask history snapshot before composing the clipboard text.
  let _exporting = false;
  // Busy line for an export in flight. Deliberately NOT showExportNote: that
  // helper arms a 4-12s self-hide, which would drop the indicator mid-run.
  // Shares the same element (and its timer handle) so the two can never both
  // be on screen. aria-busy, never the disabled property, on the buttons --
  // disabling the control the user just pressed drops focus to <body> in
  // Chromium (the rule the img-fix button and the engine segments follow).
  const _dlButtons = ["btn-dl-md", "btn-dl-html", "btn-dl-epub", "btn-copy-md", "btn-copy-html"]
    .map((id) => document.getElementById(id)).filter(Boolean);
  function setExportBusy(on) {
    _dlButtons.forEach((b) => b.setAttribute("aria-busy", on ? "true" : "false"));
    const el = document.getElementById("export-note");
    if (!el) return;
    clearTimeout(el._t);
    // Unhide BEFORE writing the text, so the aria-live region actually
    // announces it (the same ordering showSendStatus documents).
    if (on) {
      const active = exportFeedbackTarget();
      el.hidden = false;
      el.textContent = t("mdExportRunning");
      revealExportFeedback(el, active);
    } else { el.textContent = ""; el.hidden = true; }
  }
  document.getElementById("btn-dl-md").addEventListener("click", async () => {
    if (_exporting) return;
    _exporting = true;
    setExportBusy(true); // synchronous: the gesture-sensitive await below must still be the first one
    let note = 0;
    let failed = null;
    const job = captureExportJob();
    try {
      // First await in the direct click chain: resolveEmbed()'s chrome.permissions.request()
      // must run while the user gesture is still active (same invariant as Send-to below).
      const { meta, opts } = job;
      const emb = await resolveEmbed(job.md, meta, { imagePolicy: opts.imagePolicy });
      await prepareExportAsk(job);
      note = emb.note;
      // imagePolicy is clamped to "keep" here -- the data URIs resolveEmbed already
      // substituted have a scheme, so applyImagePolicy's "keep" pass absolutizes
      // any remaining plain src and leaves data: URIs untouched (Codex-P1: one
      // composeExport pass, no double transform of the export markdown).
      const body = buildExportMarkdown(job, emb.md);
      await requireExportOwner(job);
      downloadFile(safeTitle + (job.askOnly ? "-qa" : "") + ".md", body, "text/markdown;charset=utf-8");
    } catch (e) {
      // Without this the throw escaped the async listener: finally had
      // already wiped the busy line, so the reader saw "Preparing the
      // export..." appear and vanish, with no file and no word about it --
      // indistinguishable from a finished export. resolveEmbed can throw
      // (chrome.permissions.request), and so can Blob/createObjectURL.
      // name/message only, per the swallowed-exception rule.
      failed = e;
      console.warn("[export] markdown download failed:", e && e.name, e && e.message);
    } finally {
      setExportBusy(false);
      _exporting = false;
    }
    // Ahead of the honest-notes pair below: a failed export has no image note
    // to give and no partial-embed count worth reporting, and either would
    // paint over the only word the reader gets about the failure.
    if (failed) { showExportNote(exportErrorText(failed), true); return; }
    // The honest notes speak AFTER the busy line is cleared, never before it:
    // imgFixExportNote is a single merged call by design, and the busy text
    // would have overwritten it.
    imgFixExportNote(true);
    if (note > 0) showExportNote(t("mdEmbedPartial", String(note))); // args through t() -- chrome.i18n consumes $COUNT$ before a manual replace could
  });
  document.getElementById("btn-dl-html").addEventListener("click", async () => {
    if (_exporting) return;
    _exporting = true;
    setExportBusy(true);
    let note = 0;
    let failed = null;
    const job = captureExportJob({ rich: true });
    try {
      // First await in the direct click chain: resolveEmbed()'s chrome.permissions.request()
      // must run while the user gesture is still active, so it runs before the
      // (also-awaited, but not gesture-sensitive) hljs/katex CSS loads below.
      const { meta, opts } = job;
      const emb = await resolveEmbed(job.md, meta, { imagePolicy: opts.imagePolicy });
      await prepareExportAsk(job);
      note = emb.note;
      if (renderedView.querySelector("pre > code")) await ensureHljs(); // so composeStyledHtml highlights the export
      const hljsCss = await loadHljsCss();
      if (info.math) await ensureKatex(); // so composeStyledHtml renders math (mirrors hljs above)
      const katexCss = info.math ? await loadKatexCss() : "";
      // Follow the original/bilingual/translation-only view like the Markdown export
      // does, but pass RAW view markdown (getViewMarkdown, no YAML frontmatter):
      // composeStyledHtml turns frontmatter into a styled <header>. Passing the
      // YAML-prefixed buildExportMarkdown() rendered the YAML into the body as text.
      if (typeof pbpMermaidWarmExport === "function") await pbpMermaidWarmExport(renderedView);
      const doc = composeStyledHtml(emb.md, meta, { ...opts, imagePolicy: opts.imagePolicy === "embed" ? "keep" : opts.imagePolicy, hljsCss, katexCss, lang: job.lang, dir: job.dir });
      await requireExportOwner(job);
      downloadFile(safeTitle + (job.askOnly ? "-qa" : "") + ".html", doc, "text/html;charset=utf-8");
    } catch (e) {
      // Without this the throw escaped the async listener: finally had
      // already wiped the busy line, so the reader saw "Preparing the
      // export..." appear and vanish, with no file and no word about it --
      // indistinguishable from a finished export. resolveEmbed can throw
      // (chrome.permissions.request), and so can Blob/createObjectURL.
      // name/message only, per the swallowed-exception rule.
      failed = e;
      console.warn("[export] styled HTML download failed:", e && e.name, e && e.message);
    } finally {
      setExportBusy(false);
      _exporting = false;
    }
    // Ahead of the honest-notes pair below: a failed export has no image note
    // to give and no partial-embed count worth reporting, and either would
    // paint over the only word the reader gets about the failure.
    if (failed) { showExportNote(exportErrorText(failed), true); return; }
    imgFixExportNote(true);
    if (note > 0) showExportNote(t("mdEmbedPartial", String(note))); // args through t() -- chrome.i18n consumes $COUNT$ before a manual replace could
  });
  document.getElementById("btn-dl-epub").addEventListener("click", async () => {
    if (_exporting) return;
    _exporting = true;
    setExportBusy(true);
    let note = 0;
    let failed = null;
    const job = captureExportJob({ rich: true });
    try {
      // First await in the direct click chain: resolveEmbed()'s chrome.permissions.request()
      // must run while the user gesture is still active (same invariant as above).
      // keepUrls:true (Task 6): successfully fetched images stay at their absolute
      // URL in emb.md -- pbpBuildEpub finds them via <img src="abs"> and rewrites
      // to a relative images/ path itself while adding the zip entry (emb.fetched).
      const { meta, opts } = job;
      const emb = await resolveEmbed(job.md, meta, { keepUrls: true, imagePolicy: opts.imagePolicy });
      await prepareExportAsk(job);
      note = emb.note;
      // Codex F5: EPUB gets its own composeExport call -- frontmatter/inline
      // ==marks== don't belong in content.xhtml (dc:* metadata covers title/
      // author/date/etc, and the HTML path leaves the reader's inline "==...==" highlights
      // out of the body on purpose although marked renders ==x== as <mark>; highlights go
      // in the aggregation section, same reasoning as composeStyledHtml).
      const md = composeExport(emb.md, meta, {
        ...opts, ask: null, frontmatter: false, highlightsInline: false,
        imagePolicy: opts.imagePolicy === "embed" ? "keep" : opts.imagePolicy
      });
      // dc:language (spec §3): only meaningful once the reader is actually
      // looking at a translated view; original/auto exports stay "und" (unknown)
      // rather than guessing. md-translate.js loads after this file, hence the
      // typeof guard on window.pbpTrExportTargetLang.
      // Codex-C3: pbpEpubLang canonicalizes to BCP-47 (or "und") -- the translate
      // target can be a free-text label ("Classical Chinese") that isn't a legal tag.
      meta.lang = pbpEpubLang(job.lang || "und");
      if (job.dir) meta.dir = job.dir;
      // Translations and saved Ask answers can add code absent from the live article.
      const codeBlockHint = /```|~~~|<pre\b|^[ >]*(?: {4}|\t)/im;
      const hasCode = (!job.askOnly && renderedView.querySelector("pre > code")) || codeBlockHint.test(md)
        || opts.ask?.rounds.some(round => codeBlockHint.test(round.a));
      let hljsCss = "";
      if (hasCode) {
        await ensureHljs();
        hljsCss = await loadHljsCss();
      }
      if (info.math) await ensureKatex();
      if (typeof pbpMermaidWarmExport === "function") await pbpMermaidWarmExport(renderedView);
      const epub = pbpBuildEpub({ md, meta, images: emb.fetched, ask: opts.ask, math: !!info.math, hljsCss,
        viewHeadings: opts.viewHeadings });
      await requireExportOwner(job);
      downloadFile(safeTitle + (job.askOnly ? "-qa" : "") + ".epub", epub, "application/epub+zip");
    } catch (e) {
      // Without this the throw escaped the async listener: finally had
      // already wiped the busy line, so the reader saw "Preparing the
      // export..." appear and vanish, with no file and no word about it --
      // indistinguishable from a finished export. resolveEmbed can throw
      // (chrome.permissions.request), and so can Blob/createObjectURL and
      // pbpBuildEpub on malformed content.
      // name/message only, per the swallowed-exception rule.
      failed = e;
      console.warn("[export] EPUB download failed:", e && e.name, e && e.message);
    } finally {
      setExportBusy(false);
      _exporting = false;
    }
    // Ahead of the honest-notes pair below: a failed export has no image note
    // to give and no partial-embed count worth reporting, and either would
    // paint over the only word the reader gets about the failure.
    if (failed) { showExportNote(exportErrorText(failed), true); return; }
    imgFixExportNote(true);
    if (note > 0) showExportNote(t("mdEmbedPartial", String(note))); // args through t() -- chrome.i18n consumes $COUNT$ before a manual replace could
  });

  let _sendMenuCtl = null;
  let _sendInFlight = false;
  let sendStatusTimer;
  async function setupSendMenu() {
    const split = document.getElementById("send-split");
    if (!split || typeof PBP_EXPORT_TARGETS === "undefined") return;

    // Live-update: tear down the previous render's persistent (non-menu-item) listeners
    // so a re-render on a settings change doesn't stack duplicate handlers.
    if (_sendMenuCtl) _sendMenuCtl.abort();
    _sendMenuCtl = new AbortController();
    const _sig = _sendMenuCtl.signal;
    // Re-read the send-related settings fresh so an options change (fixed token,
    // enabled/disabled target, changed vault/folder) is reflected WITHOUT reopening the preview.
    try {
      const _fresh = await pbpReadSettingsWithSecrets({ exportTargets: {}, obsidianEnabled: false, obsidianVault: "", obsidianFolder: "" });
      if (_sig.aborted) return;
      Object.assign(exportSettings, _fresh);
    } catch (_) { /* swallow-ok: settings storage read failure degrades to safe defaults or fail-closed guard */ }
    if (_sig.aborted) return;

    // Resolve enabled targets. Back-compat: if exportTargets is empty but the
    // legacy obsidian* settings exist, synthesize the obsidian row so existing
    // users keep one-click Obsidian before they re-open the options page.
    const et = Object.assign({}, exportSettings.exportTargets || {});
    if (!et.obsidian && (exportSettings.obsidianEnabled || exportSettings.obsidianVault || exportSettings.obsidianFolder)) {
      et.obsidian = {
        enabled: !!exportSettings.obsidianEnabled,
        vault: exportSettings.obsidianVault || "",
        folder: exportSettings.obsidianFolder || ""
      };
    }
    const enabledIds = pbpExportTargetIds().filter((id) => et[id] && et[id].enabled);

    const primary = document.getElementById("send-primary");
    const primaryIc = document.getElementById("send-primary-ic");
    const primaryLabel = document.getElementById("send-primary-label");
    const caret = document.getElementById("send-caret");
    const menu = document.getElementById("send-menu");
    const sendStatus = document.getElementById("send-status");
    function showSendStatus(msg, isError, url, viewLabel) {
      if (_sig.aborted || !sendStatus) return;
      const active = isError && exportFeedbackTarget();
      clearTimeout(sendStatusTimer);
      sendStatus.classList.toggle("error", !!isError);
      sendStatus.hidden = false;          // unhide before setting text so aria-live announces it
      sendStatus.textContent = msg;
      let hasLink = false;
      if (url) {
        // href comes from a network JSON response and lands in a privileged
        // extension page — only allow https: (blocks a javascript:/data: sink).
        let safe = "";
        try { if (new URL(url).protocol === "https:") safe = url; } catch (_) { /* swallow-ok: untrusted or relative URL string fails URL parse cleanly */ }
        if (safe) {
          hasLink = true;
          if (msg) sendStatus.appendChild(document.createTextNode(" "));
          const a = document.createElement("a");
          a.href = safe;
          a.target = "_blank";
          a.rel = "noopener noreferrer";
          a.textContent = viewLabel || t("mdSendViewGist");
          // Let the link open without the parent's dismiss-on-click swallowing it.
          a.addEventListener("click", (e) => e.stopPropagation());
          sendStatus.appendChild(a);
        }
      }
      revealExportFeedback(sendStatus, active);
      // Plain SUCCESS messages auto-hide. Two kinds stay until the next send or
      // a manual click-dismiss: one carrying the gist/Notion link, so the sole
      // URL isn't lost on a timer (and a focused link isn't yanked out from
      // under the user), and every failure — those are instructions to leave
      // the reader and change something elsewhere (re-paste a PAT, share the
      // Notion parent page, fill in a missing setting), which nobody reads and
      // acts on inside six seconds. Same lifetime the other .msg-bar consumer
      // gives an error: md-video.js's pbvSetStatus returns before arming any
      // fade for kind "error".
      if (!hasLink && !isError) sendStatusTimer = setTimeout(() => {
        if (_sig.aborted) return;
        sendStatus.hidden = true; sendStatus.textContent = "";
      }, 6000);
    }
    if (sendStatus) sendStatus.addEventListener("click", () => {
      clearTimeout(sendStatusTimer); sendStatus.hidden = true; sendStatus.textContent = "";
    }, { signal: _sig });

    split.classList.remove("send-empty");
    // Feedback belongs to this render. A prior label timer must not restore
    // the name of a destination that was changed or disabled in settings.
    clearTimeout(primary._copyTimer);
    primary._copyOrig = null;
    primary.classList.remove("copied");
    primary.title = "";
    const menuHadFocusBeforeRebuild = !menu.hasAttribute("hidden") && menu.contains(document.activeElement);
    const caretHadFocusBeforeRebuild = document.activeElement === caret;
    const exportSummary = split.closest("details")?.querySelector("summary") || null;
    caret.removeAttribute("hidden");
    if (menuHadFocusBeforeRebuild && enabledIds.length) {
      if (typeof pbpRestoreSurfaceFocus === "function") {
        pbpRestoreSurfaceFocus([caret, primary, exportSummary, document.getElementById("rendered-view")], menu);
      } else {
        caret.focus({ preventScroll: true });
      }
    }
    menu.setAttribute("hidden", "");
    caret.setAttribute("aria-expanded", "false");

    if (!enabledIds.length) {
      delete primary.dataset.targetId;
      caret.setAttribute("hidden", "");
      if (menuHadFocusBeforeRebuild || caretHadFocusBeforeRebuild) {
        if (typeof pbpRestoreSurfaceFocus === "function") {
          pbpRestoreSurfaceFocus([primary, document.getElementById("btn-copy-md"), exportSummary, document.getElementById("rendered-view")], menu);
        } else {
          primary.focus({ preventScroll: true });
        }
      }
      menu.innerHTML = "";
      split.classList.add("send-empty");
      // The label names what the click does (opens Settings), so the gear and
      // "Set up…" replace the "Send to…" that promised a menu this state lacks.
      primaryIc.innerHTML = (typeof PBP_ICONS !== "undefined" && PBP_ICONS.gear) || "";
      primaryLabel.textContent = t("mdSendSetupEllipsis");
      primary.title = t("mdSendNoneConfigured");
      primary.addEventListener("click", () => pbpOpenOptionsTab("markdown"), { signal: _sig });
      return;
    }

    let lastId = await pbpGetLastTarget();
    if (_sig.aborted) return;
    if (!enabledIds.includes(lastId)) lastId = enabledIds[0];

    function setPrimary(id) {
      const row = PBP_EXPORT_TARGETS[id];
      clearTimeout(primary._copyTimer);
      primary._copyOrig = null;
      primary.classList.remove("copied");
      primary.dataset.targetId = id;
      primaryIc.innerHTML = row.icon;
      primaryLabel.textContent = t("mdSendTo").replace("{name}", row.label);
    }
    setPrimary(lastId);

    async function doSend(id) {
      // The guard outlives menu renders: changing settings during a pending
      // POST must not allow a second click to create another remote resource.
      if (_sendInFlight || _sig.aborted) return;
      _sendInFlight = true;
      const job = captureExportJob();
      try {                                 // (the "mdSending" label is the affordance;
        const row = PBP_EXPORT_TARGETS[id]; // not disabling keeps the restored focus, F8)
        setPrimary(id);
        const cfg = et[id] || {};
        // First await in the direct click chain: chrome.permissions.request()
        // must run while the user gesture is still active.
        await pbpRequestTargetPermission(id, cfg);
        if (_sig.aborted) return;
        await pbpSetLastTarget(id);
        if (_sig.aborted) return;
        await prepareExportAsk(job);
        if (_sig.aborted) return;
        const meta = job.meta;
        imgFixExportNote(false);
        clearTimeout(sendStatusTimer);
        if (sendStatus) { sendStatus.hidden = true; sendStatus.textContent = ""; }
        // Send-to never runs resolveEmbed (no permission-gesture flow here) --
        // "embed" clamps to "keep" so a plain absolute link is sent instead of
        // a dangling literal "embed" policy string reaching applyImagePolicy.
        const _sendBody = buildExportMarkdown(job, job.md, { askCitationStyle: row.citationStyle || "sources", frontmatter: false }); // H5 (spec 1.6): send-to honors the exported view's tri-state too (job.opts carries hlView)
        primary.classList.add("sending");
        primaryLabel.textContent = t("mdSending");
        let res;
        let sendThrewErr = null;
        try {
          res = await pbpSendToTarget(id, { meta, rawBody: _sendBody, cfg }, { isCurrent: async () => {
            // A settings refresh invalidates the captured destination as well
            // as its UI. Fence both sides of the asynchronous owner/history
            // check so a pending precheck cannot submit the old configuration.
            if (_sig.aborted) return false;
            const current = await exportJobOwnerCurrent(job);
            return !_sig.aborted && current;
          } });
        } catch (_diagErr) {
          sendThrewErr = _diagErr;
          console.warn("[md-preview] export target send threw:", typeof pbpSafeErrorName === "function" ? pbpSafeErrorName(_diagErr) : "Error");
          res = { ok: false, fellBack: false, error: "" };
        }
        if (_sig.aborted) return;
        if (!res.ok && res.error !== "context_changed" && typeof pbpRecordDiagError === "function") {
          const errCode = typeof res.error === "string" && res.error.startsWith("missing:") ? "invalid"
            : res.error === "open-blocked" ? "open_blocked"
            : res.error === "api-perm" ? "denied"
            : res.error === "api-insecure" ? "invalid"
            : res.status === 429 ? "http"
            : res.error === "api-down" ? "network"
            : res.error === "api-token" ? "auth"
            : res.error === "api-notion-share" ? "denied"
            : res.error === "api-failed" ? "http"
            : "send_failed";
          const diagPayload = {
            surface: "md-preview",
            op: "export_send",
            code: errCode,
            errorName: sendThrewErr && typeof pbpSafeErrorName === "function" ? pbpSafeErrorName(sendThrewErr) : "Error",
          };
          if (Number.isInteger(res.status) && res.status >= 100 && res.status <= 599) diagPayload.status = res.status;
          pbpRecordDiagError(diagPayload);
        }
        primary.classList.remove("sending");
        if (!_sig.aborted) setPrimary(id);
        if (res.ok && !res.fellBack) {
          // token-api (gist/webhook) has a real HTTP receipt -- text unchanged.
          // url-scheme (obsidian) has no receipt: the OS may have silently
          // dropped the open, so the claim is scoped to what's verifiably
          // true ("opened" + "copied"), not "sent".
          if (row.mechanism === "url-scheme") {
            if (!_sig.aborted) flashButtonLabel(primary, t("mdOpenedApp").replace("{name}", row.label));
            showSendStatus(t("mdSentUrlScheme").replace("{name}", row.label), false);
          } else {
            if (!_sig.aborted) flashButtonLabel(primary, t("mdSentTo").replace("{name}", row.label)); // short -> button
            if (res.url) showSendStatus(t("mdSentTo").replace("{name}", row.label), false, res.url, row.viewLabel ? t(row.viewLabel) : undefined); // + clickable link
          }
        } else if (res.error === "context_changed") {
          showSendStatus(t("mdExportContextChanged"), true);
        } else if (res.error === "open-blocked") {
          showSendStatus(t("mdSendOpenBlocked"), true);
        } else if (res.ok) {
          // ok + fellBack: only md-export-send.js's inline url-scheme branch
          // (a row WITHOUT viaClipboard whose URI is too long) returns this.
          // No current row takes that branch (Obsidian and NotebookLM both set
          // viaClipboard), so this copy is reserved for a future inline target.
          showSendStatus(t("mdSendTooLongFellBack").replace("{name}", row.label), false); // long -> roomy block
        } else if (typeof res.error === "string" && res.error.startsWith("missing:")) {
          // isError, like every other failure code here: md-export-send.js's
          // required-settings guard returns this BEFORE any request is fired,
          // so nothing was sent. The default .send-status stripe is the success
          // green, which made a blocked send look exactly like a completed one.
          showSendStatus(t("mdSendNeedsSetup"), true);
        } else if (res.status === 429) {
          // Both precheck and send preserve the HTTP status. apiFail clears
          // the error code if the clipboard fallback also failed.
          showSendStatus(t(res.error ? "mdSendApiRateLimit" : "pinboardErrorRateLimit"), true);
        } else if (res.error === "api-perm") {
          showSendStatus(t("mdSendApiPerm"), true);
        } else if (res.error === "api-insecure") {
          showSendStatus(t("mdTargetWebhookHttpWarn"), true);
        } else if (res.error === "api-down") {
          showSendStatus(t("mdSendApiDown"), true);
        } else if (res.error === "api-token") {
          showSendStatus(t("mdSendApiBadToken"), true);
        } else if (res.error === "api-notion-share") {
          showSendStatus(t("mdSendNotionNotShared"), true);
        } else if (res.error === "api-failed") {
          showSendStatus(t("mdSendApiFailed"), true);
        } else {
          showSendStatus(t("mdSendFailed", t("mdExportMore")), true);
        }
      } catch (error) {
        if (_sig.aborted) return;
        const isExpectedGuard = error?.message === "export-ask-empty" || isExportContextCancelError(error);
        if (!isExpectedGuard) {
          console.warn("[export] send preparation failed:", error?.name, error?.message);
          if (typeof pbpRecordDiagError === "function") {
            pbpRecordDiagError({
              surface: "md-preview",
              op: "export_send",
              code: "failed",
              errorName: typeof pbpSafeErrorName === "function" ? pbpSafeErrorName(error) : "Error",
            });
          }
        }
        showSendStatus(exportErrorText(error), true);
        if (!_sig.aborted) setPrimary(id);
      } finally {
        _sendInFlight = false;
        primary.classList.remove("sending");
      }
    }

    primary.addEventListener("click", () => { if (primary.dataset.targetId) doSend(primary.dataset.targetId); }, { signal: _sig });

    function closeMenu() {
      const hadFocus = menu.contains(document.activeElement);
      if (hadFocus && typeof pbpRestoreSurfaceFocus === "function") {
        pbpRestoreSurfaceFocus([caret, primary], menu);
      } else if (hadFocus) {
        caret.focus({ preventScroll: true });
      }
      menu.setAttribute("hidden", "");
      caret.setAttribute("aria-expanded", "false");
    }
    function openMenu() {
      menu.removeAttribute("hidden");
      caret.setAttribute("aria-expanded", "true");
      const f = menu.querySelector(".send-mi");
      if (f) f.focus();
    }
    caret.addEventListener("click", (e) => { e.stopPropagation(); menu.hasAttribute("hidden") ? openMenu() : closeMenu(); }, { signal: _sig });
    document.addEventListener("click", (e) => { if (!split.contains(e.target)) closeMenu(); }, { signal: _sig });
    // Keyboard-only close: Tab-ing off the last/first menu item has no click event, so
    // without this the menu stays visually open until the next click-outside or Escape
    // (audit D5-3). relatedTarget is reliable for focus()/Tab moves within the same
    // document; it can be null when focus leaves the document entirely, so fall back to
    // an immediate re-check of document.activeElement once the change has settled.
    split.addEventListener("focusout", (e) => {
      if (menu.hidden) return;
      const next = e.relatedTarget;
      if (next !== null && next !== undefined) {
        if (!split.contains(next)) closeMenu();
        return;
      }
      setTimeout(() => { if (!split.contains(document.activeElement)) closeMenu(); }, 0);
    }, { signal: _sig });
    split.addEventListener("keydown", (e) => {
      if (menu.hidden || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeMenu();
        caret.focus({ preventScroll: true });
        return;
      }
      if (!menu.contains(e.target)) return;
      const items = [...menu.querySelectorAll(".send-mi")];
      const i = items.indexOf(document.activeElement);
      if (e.key === "ArrowDown") { e.preventDefault(); (items[i + 1] || items[0]).focus(); }
      else if (e.key === "ArrowUp") { e.preventDefault(); (items[i - 1] || items[items.length - 1]).focus(); }
    }, { signal: _sig });

    menu.innerHTML = "";
    const ordered = [lastId].concat(enabledIds.filter((id) => id !== lastId)); // last-used pinned on top
    ordered.forEach((id) => {
      const row = PBP_EXPORT_TARGETS[id];
      const item = document.createElement("button");
      item.type = "button";
      item.className = "send-mi";
      item.setAttribute("role", "menuitem");
      item.dataset.targetId = id;
      const ic = document.createElement("span");
      ic.className = "send-mi-ic"; ic.setAttribute("aria-hidden", "true"); ic.innerHTML = row.icon;
      const lb = document.createElement("span");
      lb.textContent = row.label;
      item.appendChild(ic); item.appendChild(lb);
      if (id === lastId) {
        const tag = document.createElement("span");
        tag.className = "send-mi-tag"; tag.textContent = t("mdSendLastUsed");
        item.appendChild(tag);
      }
      // Restore focus to the primary button before the menu collapses, so a
      // keyboard user isn't dropped to <body> (WCAG 2.4.3).
      item.addEventListener("click", () => { closeMenu(); primary.focus(); doSend(id); }, { signal: _sig });
      menu.appendChild(item);
    });

    const foot = document.createElement("button");
    foot.type = "button"; foot.className = "send-mi send-mi-foot"; foot.setAttribute("role", "menuitem");
    foot.textContent = t("mdManageDestinations");
    foot.addEventListener("click", () => { closeMenu(); pbpOpenOptionsTab("markdown"); }, { signal: _sig });
    menu.appendChild(foot);
  }

  if (typeof window !== "undefined" && location.protocol !== "chrome-extension:") {
    window.__PBP_readerTestHooks = {
      setupSendMenu: () => setupSendMenu(),
      resetSendMenuForTest: () => {
        if (_sendMenuCtl) { _sendMenuCtl.abort(); _sendMenuCtl = null; }
        _sendInFlight = false;
        clearTimeout(sendStatusTimer);
        sendStatusTimer = undefined;
        const p = document.getElementById("send-primary");
        if (p) { clearTimeout(p._copyTimer); p._copyOrig = null; p.classList.remove("sending", "copied"); }
        const st = document.getElementById("send-status");
        if (st) { st.hidden = true; st.textContent = ""; st.classList.remove("error"); }
        Object.assign(exportSettings, { exportTargets: {}, obsidianEnabled: false, obsidianVault: "", obsidianFolder: "" });
      },
      captureExportJob,
      prepareExportAsk,
      bumpArticleRevision: () => { _articleRevision++; },
    };
  }
  await setupSendMenu();
  // exportTargets mixes ordinary settings with credentials/capability URLs.
  // With settings sync on and credentials sync off, either area's write can
  // change the effective menu. Ignore only areas not consumed by this device.
  chrome.storage.onChanged.addListener(async (changes, area) => {
    const rerouted = area === "local" && !!changes.optSyncEnabled;
    const touched = !!(changes.syncApiKeys || changes.exportTargets
      || changes.obsidianEnabled || changes.obsidianVault || changes.obsidianFolder);
    if ((area !== "sync" && area !== "local") || !(rerouted || touched)) return;
    try {
      const flags = await pbpReadSecretSyncState({ persistInferredState: false });
      const mainArea = flags.optSyncEnabled ? "sync" : "local";
      const secretArea = flags.optSyncEnabled && !flags.syncApiKeys ? "local" : mainArea;
      const relevant = rerouted
        || (area === mainArea && touched)
        || (area === secretArea && !!changes.exportTargets);
      if (relevant) await setupSendMenu();
    } catch (e) {
      console.warn("[reader] Send-to settings refresh failed", e?.name, e?.message);
    }
  });
})().catch((e) => {
  // Top-level backstop: any unhandled throw in the init flow above (malformed HTML into
  // Turndown, a rejected storage read, marked.parse choking on the extracted markdown,
  // etc.) previously left the page mid-render — title/rail filled in, #rendered-view
  // blank, no error text, no aria-busy cleared. Fall back to the empty state instead of
  // a silent half-rendered page.
  // Deliberately does NOT mount the video panel the way the three in-flow
  // dead ends do: this backstop fires on a genuine thrown fault, and the
  // identifiers it would need (sourceTabUrl/title) live inside the IIFE scope
  // above. A video page that merely extracts to nothing never reaches here.
  console.error("md-preview init failed:", e);
  renderEmptyState(t("mdEngineExtractFailed"));
});
if (typeof window !== "undefined" && location.protocol !== "chrome-extension:") window.__pbpReaderBootPromise = _pbpReaderBoot;

// ---- Copy to clipboard with visual feedback ----
async function copyToClipboard(text, btn, { exportNote = false } = {}) {
  let copied = false;
  const label = btn.querySelector(".btn-label");
  const setLabel = (s) => { if (label) label.textContent = s; else btn.textContent = s; };
  // Persist the original label ONCE so a re-click within the revert window can't
  // capture "Copied!" as the "original" and freeze the button on success text.
  if (btn._copyOrig == null) btn._copyOrig = label ? label.textContent : btn.textContent;
  const announce = (msg) => { const el = document.getElementById("copy-status"); if (el) el.textContent = msg; };
  clearTimeout(btn._copyTimer);
  try {
    await navigator.clipboard.writeText(text);
    copied = true;
    setLabel(t("jinaCopied"));
    btn.classList.add("copied");
    announce(t("jinaCopied"));
  } catch (_diagErr) { console.warn("[md-preview] markdown copy failed:", typeof pbpSafeErrorName === "function" ? pbpSafeErrorName(_diagErr) : "Error"); if (typeof pbpRecordDiagError === "function") pbpRecordDiagError({ surface: "md-preview", op: "reader_copy", code: "denied", errorName: typeof pbpSafeErrorName === "function" ? pbpSafeErrorName(_diagErr) : "Error" }); 
    btn.classList.remove("copied");
    if (exportNote) {
      // The export rail offers a download after clearing its busy line.
      setLabel(btn._copyOrig);
      btn._copyOrig = null;
      announce("");
      return false;
    }
    // Inline code has no export rail. Keep its own timed, live feedback.
    // Use the short retry action so the label does not cover the code.
    setLabel(t("askErrRetry"));
    announce(t("mdCodeCopyFailed"));
  }
  btn._copyTimer = setTimeout(() => {
    setLabel(btn._copyOrig);
    btn.classList.remove("copied");
    btn._copyOrig = null;
    announce("");
  }, 1500);
  return copied;
}

// Brief feedback preserves icon-only geometry; text buttons keep their label.
// Repeated clicks extend the latest result without capturing it as the original.
function flashButtonLabel(btn, msg, ok = true) {
  const iconOnly = btn.classList.contains("icon-only");
  const label = btn.querySelector(".btn-label");
  const setLabel = (s) => { if (iconOnly) btn.innerHTML = s; else if (label) label.textContent = s; else btn.textContent = s; };
  if (btn._copyOrig == null) {
    btn._copyOrig = iconOnly ? btn.innerHTML : label ? label.textContent : btn.textContent;
    if (iconOnly) btn._copyOrigTitle = btn.title;
  }
  const el = document.getElementById("copy-status");
  if (el) el.textContent = msg;
  setLabel(iconOnly ? PBP_ICONS[ok ? "check" : "warning"] : msg);
  if (iconOnly) btn.title = msg;
  btn.classList.toggle("copied", ok);
  clearTimeout(btn._copyTimer);
  btn._copyTimer = setTimeout(() => {
    setLabel(btn._copyOrig);
    if (iconOnly) { btn.title = btn._copyOrigTitle; btn._copyOrigTitle = null; }
    btn.classList.remove("copied");
    btn._copyOrig = null;
    if (el) el.textContent = "";
  }, 1500);
}

// renderMarkdown + htmlToMarkdown + safeFilename + downloadFile now live in md-convert.js (single source of truth).

// Inline the vendored hljs theme so the standalone .html highlights offline.
// Light always; dark under a media query. Best-effort: "" if fetch/chrome absent.
async function loadHljsCss() {
  if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.getURL) return "";
  try {
    const light = await (await fetch(chrome.runtime.getURL("vendor/hljs-github.min.css"))).text();
    let dark = "";
    try { dark = await (await fetch(chrome.runtime.getURL("vendor/hljs-github-dark.min.css"))).text(); } catch (_) { /* swallow-ok: syntax highlight or stylesheet failure leaves plain code block readable */ }
    return light + (dark ? "\n@media (prefers-color-scheme:dark){\n" + dark + "\n}\n" : "");
  } catch (_) { /* swallow-ok: math rendering or stylesheet load failure leaves raw TeX readable */  return ""; }
}

// Same pattern as loadHljsCss: inline the vendored KaTeX stylesheet so a math
// export renders offline (audit E3 gap). Note: katex.min.css references its
// webfonts via relative "fonts/..." url()s — those don't resolve once inlined
// into a standalone exported .html (no fonts/ dir alongside it), so exported
// math falls back to the browser's default font metrics instead of KaTeX's
// web fonts. Accepted: the composed glyph layout still renders correctly,
// only the font face degrades, and we deliberately do NOT inline the font
// files themselves (would bloat every export by the whole KaTeX font set).
async function loadKatexCss() {
  if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.getURL) return "";
  try {
    return await (await fetch(chrome.runtime.getURL("vendor/katex/katex.min.css"))).text();
  } catch (_) { /* swallow-ok: math rendering or stylesheet load failure leaves raw TeX readable */  return ""; }
}

// ---- Rail drawer (narrow viewports) ----
// Off-canvas modal-style drawer: move focus in on open, trap Tab while open,
// restore focus to the opener on close. Only engaged <=1000px (toggle is
// display:none above, so setOpen(true) never fires at wide widths).
function setupDrawer() {
  const toggle = document.getElementById("rail-toggle");
  const scrim = document.getElementById("rail-scrim");
  const rail = document.getElementById("rail");
  const main = document.querySelector("main");
  if (!toggle || !scrim || !rail) return;
  let lastFocus = null;
  let toggleFocused = false;
  toggle.addEventListener("focusin", () => { toggleFocused = true; });
  document.addEventListener("focusin", (ev) => { if (ev.target !== toggle) toggleFocused = false; });
  // Popovers opened from the rail (the Aa typography panel) live on <body>,
  // outside #rail: they join the cycle right after the rail, otherwise the
  // wrap-around below keeps their controls unreachable by keyboard.
  const FOCUSABLE_SEL = 'button, a[href], input, select, textarea, summary, [tabindex]:not([tabindex="-1"])';
  const focusables = () => {
    const out = Array.from(rail.querySelectorAll(FOCUSABLE_SEL));
    for (const pop of document.querySelectorAll("[popover]")) {
      let open = false;
      try { open = pop.matches(":popover-open"); } catch (_) { /* swallow-ok: popover state transition or selector guard on detached/closed element */  /* no :popover-open */ }
      if (open && !rail.contains(pop)) out.push(...pop.querySelectorAll(FOCUSABLE_SEL));
    }
    return out.filter((el) => el.offsetParent !== null && (typeof el.checkVisibility !== "function" || el.checkVisibility()) && !el.disabled);
  };
  const isOpen = () => document.body.classList.contains("rail-open");
  const setOpen = (open) => {
    document.body.classList.toggle("rail-open", open);
    toggle.setAttribute("aria-expanded", open ? "true" : "false");
    scrim.hidden = !open;
    if (open) {
      lastFocus = document.activeElement;
      // The drawer is aria-modal over the article: a selection bar left in
      // the top layer would sit on top of it.
      if (typeof _pbpHlHideBar === "function") _pbpHlHideBar();
      const ident = rail.querySelector(".rail-ident");
      if (ident) ident.insertBefore(toggle, document.getElementById("preview-url"));
      rail.setAttribute("role", "dialog");
      rail.setAttribute("aria-modal", "true");
      if (main) main.inert = true;
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (!isOpen()) return;
        // #btn-rendered is the preferred landing spot, but it is not always
        // focusable: on the extraction-failure shell body.md-shell hides
        // `.rail > .view-toggle`, and focus() on a display:none element does
        // nothing (nor does it on #rail, which carries no tabindex) -- that
        // would open an aria-modal drawer with focus still on the hamburger
        // outside it. Same visibility test focusables() uses.
        const rendered = document.getElementById("btn-rendered");
        ((rendered && rendered.offsetParent !== null && (typeof rendered.checkVisibility !== "function" || rendered.checkVisibility()))
          ? rendered
          : (focusables()[0] || rail)).focus();
      }));
    } else {
      const hadFocus = rail.contains(document.activeElement) || !document.activeElement || document.activeElement === document.body;
      pbpRailDrawerClose();
      if (hadFocus && typeof pbpRestoreSurfaceFocus === "function") {
        pbpRestoreSurfaceFocus([lastFocus, toggle, document.getElementById("rendered-view"), document.getElementById("skip-link")], null);
      } else if (lastFocus && typeof lastFocus.focus === "function") {
        lastFocus.focus();
      } else {
        toggle.focus();
      }
    }
  };
  toggle.addEventListener("click", () => setOpen(!isOpen()));
  scrim.addEventListener("click", () => setOpen(false));
  document.addEventListener("keydown", (e) => {
    if (!isOpen() || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape") {
      // Native dismissal runs after keydown. Leave it a single layer to close.
      if (document.querySelector(":popover-open, dialog[open]")) return;
      e.preventDefault();
      setOpen(false);
      return;
    }
    if (e.key === "Tab") {
      const f = focusables();
      if (!f.length) return;
      const i = f.indexOf(document.activeElement);
      if (i < 0) return;
      const next = f[(i + (e.shiftKey ? f.length - 1 : 1)) % f.length];
      // Native order inside one container; take over only at the list ends and
      // where the cycle crosses between the rail and an open popover.
      const wraps = e.shiftKey ? i === 0 : i === f.length - 1;
      if (wraps || rail.contains(next) !== rail.contains(document.activeElement)) { e.preventDefault(); next.focus(); }
    }
  });
  window.matchMedia("(max-width: 1000px)").addEventListener("change", (e) => {
    const drawerWasOpen = !e.matches && isOpen();
    const toggleLostFocus = !e.matches && (toggleFocused || document.activeElement === toggle);
    if (!e.matches) pbpRailDrawerClose();
    if (!e.matches && (drawerWasOpen || toggleLostFocus) && typeof pbpRestoreSurfaceFocus === "function") {
      const ae = document.activeElement;
      const validNow = typeof pbpIsVisibleFocusTarget === "function" ? pbpIsVisibleFocusTarget(ae) : Boolean(ae && ae !== document.body && ae !== toggle);
      if (!validNow) {
        toggleFocused = false;
        pbpRestoreSurfaceFocus([
          focusables()[0],
          document.getElementById("btn-rendered"),
          document.getElementById("rail-history-btn"),
          document.getElementById("rail-settings-btn"),
          document.getElementById("rendered-view"),
          document.getElementById("skip-link"),
        ], null);
      }
    }
  });
}

// Closes the mobile off-canvas rail drawer if it happens to be open (R2
// zen batch, spec sec.1.2 "zen also hides the drawer toggle"). Entering
// zen while the drawer is open only CSS-hides #rail/.rail-toggle/
// .rail-scrim (md-preview.css) -- it does NOT clear the drawer's OWN
// state, which lives entirely inside setupDrawer()'s closure above
// (body.rail-open, the scrim's hidden attribute, #rail's role/aria-modal).
// Left uncleared, exiting zen hands control back to the pre-existing
// `body.rail-open .rail { transform: translateX(0); visibility: visible }`
// rule and the scrim's now-stale visible state, popping the full-screen
// drawer overlay back onto the screen even though the user only asked to
// leave zen. Declared top-level (genuinely page-global, like
// trOnlyScrollTarget right below) rather than added inside setupDrawer's
// closure, so md-reader.js's zen feature can reach it via a typeof guard,
// same as every other cross-file call in this file. Mirrors setupDrawer's
// own setOpen(false) branch (rail-open class / aria-expanded /
// scrim.hidden / role+aria-modal) but deliberately does NOT restore focus
// to setupDrawer's private `lastFocus` -- that variable isn't reachable
// from outside setupDrawer's closure, and the caller (md-reader.js's
// _pbpZenEnter) already handles its own focus target for the zen-entry
// case.
function pbpRailDrawerClose() {
  document.body.classList.remove("rail-open");
  try { document.getElementById("rail-history-pop")?.hidePopover(); } catch (_) { /* swallow-ok: popover may already be closed */ }
  const toggle = document.getElementById("rail-toggle");
  const scrim = document.getElementById("rail-scrim");
  const rail = document.getElementById("rail");
  const main = document.querySelector("main");
  if (toggle) {
    toggle.setAttribute("aria-expanded", "false");
    if (scrim && scrim.parentNode) scrim.parentNode.insertBefore(toggle, scrim);
  }
  if (scrim) scrim.hidden = true;
  if (rail) {
    rail.removeAttribute("role");
    rail.removeAttribute("aria-modal");
  }
  if (main) main.inert = false;
}

// Drawer-originated jumps must not leave focus inside hidden controls.
function pbpFocusArticleTarget(target) {
  if (!target) return;
  // Every jump INTO the article implies the article must be on screen: a
  // video workspace parked on the timeline view otherwise scrolls a hidden
  // element (audit U6 -- md-video.js's listener existed with no dispatch
  // site). Covers TOC, Ask citations and highlight jumps in one place.
  try { document.dispatchEvent(new CustomEvent("pbp:ensure-article-visible")); } catch (_) { /* swallow-ok: optional article-visibility event dispatch in partial DOM fixtures */ }
  window.pbpReaderScroll?.cancel("reading");
  pbpRailDrawerClose();
  if (!target.hasAttribute("tabindex")) target.tabIndex = -1;
  target.focus({ preventScroll: true });
}

// In tr-only mode, a translated ORIGINAL heading is display:none (md-preview.css:890
// hides every [data-pb-tr-done] unless .pb-show-orig is toggled back on) while its
// .pb-tr sibling (inserted by _pbpTrFill, md-translate.js) carries the visible text.
// Anything that scrolls to or measures the geometry of a heading element must resolve
// through this first, or it reads/targets a collapsed 0/0/0/0 box.
function trOnlyScrollTarget(headEl) {
  if (!document.body.classList.contains("tr-only")) return headEl;
  const source = headEl.closest("[data-pb-tr-done]");
  if (!source || source.classList.contains("pb-show-orig")) return headEl;
  const tr = source.nextElementSibling;
  if (!tr?.classList.contains("pb-tr")) return headEl;
  if (source === headEl) return tr;
  // A reply, quote or list can contain several headings. Match their
  // order as in _pbpTrPreparePairs, or land on the visible block itself.
  const heading = "h1,h2,h3,h4,h5,h6";
  const index = Array.from(source.querySelectorAll(heading)).indexOf(headEl);
  return tr.querySelectorAll(heading)[index] || tr;
}

// Legacy positions carry no side. Preserve the translated-only redirect and
// the original peek unless the reader was actually inside a shown translation.
function pbpReaderAnchorTarget(orig, side) {
  if (side === "tr") {
    const tr = orig.nextElementSibling;
    const classes = orig.ownerDocument.body.classList;
    if (tr?.classList.contains("pb-tr") &&
        (classes.contains("tr-bilingual") || classes.contains("tr-only") || tr.hasAttribute("data-pb-show-tr"))) return tr;
  }
  return pbpReaderSourceBox(trOnlyScrollTarget(orig));
}

// ---- Keep the active TOC entry inside the rail's viewport ----
// Deliberately OUTSIDE setupScrollSpy: that function's contract (every top-level
// exit hands back a callable dispose) is asserted by slice in
// tests/ui-contract-tests.mjs, and a helper with four early `return;`s does not
// belong under it.
//
// #toc follows the rail's primary sections -- ident, badges, translation,
// Ask, export and the Notebook list (whose .hl-list alone may take 40vh)
// all sit above it -- and .rail is the single scroller for a long
// TOC by explicit user decision (md-preview.css ~:1312: no inner max-height, two
// adjacent scrollbars are jarring). So on a 30+ heading article the entry that
// says "you are here" scrolls out of the rail and the scroll-spy stops paying
// anything back. This puts it back, by the smallest amount that works.
//
// Three shapes this deliberately does NOT have:
//   - scrollIntoView (even via pbpScrollIntoView): it walks EVERY scrollable
//     ancestor, so it can take the document -- the reader's place in the article
//     -- with it. A direct scrollTop write cannot reach past the rail, and being
//     an instant assignment it is also outside pbpScrollIntoView's
//     reduced-motion contract entirely.
//   - offsetTop: the link's offsetParent is .rail today only because no
//     .rail-section is positioned, and #hl-rail-section (css ~:1401) already
//     shows that adding `position: relative` to a rail section is routine here.
//     A rect difference is immune to that; offsetTop would silently re-base.
//   - a suppression window: a timestamp armed by a rail `scroll` listener would
//     be armed by THIS function's own scrollTop write (that fires scroll too),
//     i.e. it self-locks. The pointer/focus test below reads live state at call
//     time instead and needs no listener, no timer and no teardown.
function keepTocEntryVisible(a) {
  const rail = document.getElementById("rail");
  // Collapsed TOC (`.rail-collapsed > *:not(.rail-sec-head) { display:none }`,
  // css ~:1442) and a hidden #toc both report a degenerate 0/0/0/0 rect;
  // offsetParent is null for exactly those cases. Defense in depth: against the
  // rail's current `top: 0` geometry (css ~:1052) that rect happens to satisfy
  // neither branch below and is already a no-op -- but ANY nonzero rail top makes
  // it read as above-viewport, and the correction would then write scrollTop to 0
  // on every section change while the reader watches.
  if (!rail || !a || !a.offsetParent) return;
  // zen (css ~:413) and the <=1000px drawer (css ~:1474) hide the rail with
  // transform + visibility, NOT display:none: offsetParent and clientHeight both
  // survive that, so neither the guard above nor any geometry check catches them.
  // An off-canvas rail must not accumulate scroll offsets behind the reader's
  // back, so both states are named explicitly.
  if (document.body.classList.contains("zen")) return;
  if (typeof window.matchMedia === "function" &&
      window.matchMedia("(max-width: 1000px)").matches) return;
  // A run of the full-text translation parks its progress line in the rail
  // (md-translate.js builds #tr-progress and unhides it for the run). Scrolling
  // that out from under the reader mid-run is the single worst regression this
  // feature can cause, so it simply does not run while the line is up -- the
  // `hidden` attribute makes offsetParent null, which covers a collapsed or
  // absent translation section in the same read.
  const prog = document.getElementById("tr-progress");
  if (prog && prog.offsetParent) return;
  // Stateless deference: whoever has the pointer over the rail, or the keyboard
  // focus inside the TOC, owns its scroll position until they leave.
  //
  // The focus half is scoped to #toc, NOT to the whole rail, because focus
  // PARKED on a rail button after an action is not ownership and the user
  // never "leaves" it: _pbpAskSetOpen(false) hands focus back to #ask-open
  // (md-ask.js, a .rail-section child), the gear (#rail-settings-btn) keeps
  // focus after pbpOpenOptionsTab opens a DIFFERENT tab, and #rail-kbd-help-btn
  // / #rail-zen-btn do the same. With `rail.contains` this function became a
  // permanent no-op from the first Ask close onward. Tabbing through the TOC
  // entries themselves -- the case this guard exists for -- still defers.
  const toc = document.getElementById("toc");
  if (rail.matches(":hover") || (toc && toc.contains(document.activeElement))) return;
  const r = rail.getBoundingClientRect();
  const e = a.getBoundingClientRect();
  // scrollTop alone ignores the scroll padding reserved for the Platinum
  // title bar and the sticky tools. The tools may also grow past that inset.
  const style = getComputedStyle(rail);
  const start = r.top + rail.clientTop;
  const top = start + (parseFloat(style.scrollPaddingTop) || 0);
  const tools = rail.querySelector("#rail-bottom-row")?.getBoundingClientRect();
  const bottom = Math.min(start + rail.clientHeight - (parseFloat(style.scrollPaddingBottom) || 0),
    tools?.height ? tools.top : r.bottom);
  if (bottom <= top) return;
  // Move only this scroller, rounding outwards for fractional line boxes.
  if (e.top < top) rail.scrollTop -= Math.ceil(top - e.top);
  else if (e.bottom > bottom) {
    let delta = e.bottom - bottom;
    // Avoid leaving half the article title behind the sticky stripe.
    const header = rail.querySelector(".rail-ident")?.getBoundingClientRect();
    if (header && header.top - delta < top && header.bottom - delta > top) {
      const edge = start + (parseFloat(getComputedStyle(rail, "::before").height) || 0);
      if (e.top - (header.bottom - edge) >= top) delta = header.bottom - edge;
    }
    rail.scrollTop += Math.ceil(delta);
  }
}

// ---- Scroll-spy: highlight the TOC entry for the heading nearest the top ----
// Returns a dispose function that unhooks EVERYTHING this installs (observer,
// scroll listener, any rAF still in flight). Callers must run it before
// rebuilding the TOC: the observer and the listener are page-lifetime objects
// holding on to the old headings and old <a> elements, so without a teardown a
// second install would leave the previous spy running and fighting the new one
// over the .active class. The no-op returns keep the contract uniform — a
// caller can always store and later call whatever came back.
function setupScrollSpy(renderedView, tocList) {
  const noop = () => {};
  const links = Array.from(tocList.querySelectorAll("a"));
  if (!links.length) return noop;

  // No sticky toolbar overlays the content now (rail is beside it); a small
  // top clearance keeps the heading at the very top from flickering.
  const topClear = 16;

  // Map slug -> link for O(1) activation.
  const linkBySlug = new Map(links.map((a) => [a.dataset.slug, a]));

  // Resolve each link's target heading element by id (slug === heading id).
  const targets = links
    .map((a) => renderedView.querySelector("#" + cssEscape(a.dataset.slug)))
    .filter(Boolean);
  if (!targets.length) return noop;

  let activeSlug = null;
  const setActive = (slug) => {
    if (slug === activeSlug) return;
    if (activeSlug && linkBySlug.has(activeSlug)) {
      const prev = linkBySlug.get(activeSlug);
      prev.classList.remove("active");
      prev.removeAttribute("aria-current");
    }
    const a = linkBySlug.get(slug);
    if (a) {
      a.classList.add("active");
      // "location", not the "true" the library's row lists use: a TOC entry
      // marks WHERE IN THE PAGE the reader is, which is exactly what
      // aria-current="location" means, while "true" would claim the entry is
      // the selected item of a set. Exactly one link carries it -- the removal
      // above is the other half. rebuildToc() throws these <a> away wholesale,
      // so nothing else has to clean up.
      a.setAttribute("aria-current", "location");
      activeSlug = slug;
      // Mark AND keep reachable: the highlight buys nothing once it has scrolled
      // out of the rail. The `slug === activeSlug` early return at the top of
      // setActive is what keeps this to one call per section change -- without
      // it the tr-only scroll fallback (runFallback, once per frame) would force
      // a rail layout every frame.
      keepTocEntryVisible(a);
    }
  };

  // Track which headings are currently intersecting; the topmost wins.
  const visible = new Set();

  // Bottom-up scan for the last heading above the viewport. In tr-only mode
  // the heading itself is display:none (see trOnlyScrollTarget) and always
  // reports a degenerate 0/0/0/0 rect — measure its visible .pb-tr sibling
  // instead. Shared by the observer callback (nothing intersecting) and the
  // scroll fallback below (observer starved because all targets are
  // display:none, so it never fires again after the initial hide).
  const runFallback = () => {
    for (let i = targets.length - 1; i >= 0; i--) {
      if (trOnlyScrollTarget(targets[i]).getBoundingClientRect().top < topClear + 12) { setActive(targets[i].id); return; }
    }
  };

  const observer = new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      const id = entry.target.id;
      if (entry.isIntersecting) visible.add(id);
      else visible.delete(id);
    });
    // Pick the visible heading closest to the top of the doc order.
    let topId = null;
    for (const t of targets) {
      if (visible.has(t.id)) { topId = t.id; break; }
    }
    if (topId) { setActive(topId); return; }
    // If nothing is intersecting (scrolled past all into a long section),
    // keep the last heading above the viewport active.
    runFallback();
  }, {
    // top margin clears the (measured) sticky toolbar; -70% bottom keeps the
    // "current" heading active until the next one nears the top.
    rootMargin: "-" + topClear + "px 0px -70% 0px",
    threshold: 0,
  });
  targets.forEach((t) => observer.observe(t));

  // In tr-only view every target is display:none (md-preview.css
  // `body.tr-only #rendered-view [data-pb-tr-done]:not(.pb-show-orig)`), so
  // it never intersects and the observer callback fires once (the hide
  // transition) and then never again — the highlight freezes. Drive the
  // same fallback off scroll instead, throttled to one measure per frame.
  // In original/bilingual views `visible` stays populated by the observer,
  // so this bails out immediately and costs nothing.
  let spyRaf = 0;
  // Named (was anonymous) so dispose can remove exactly this listener.
  const onSpyScroll = () => {
    if (visible.size) return;
    if (spyRaf) return;
    spyRaf = requestAnimationFrame(() => { spyRaf = 0; runFallback(); });
  };
  window.addEventListener("scroll", onSpyScroll, { passive: true });

  return () => {
    observer.disconnect();
    window.removeEventListener("scroll", onSpyScroll);
    // A pending frame would otherwise still call runFallback() against the
    // detached old headings after teardown.
    if (spyRaf) { cancelAnimationFrame(spyRaf); spyRaf = 0; }
  };
}

// CSS.escape fallback for slugs used in querySelector("#"+id).
function cssEscape(s) {
  if (window.CSS && typeof CSS.escape === "function") return CSS.escape(s);
  return String(s).replace(/[^a-zA-Z0-9\-_ -￿]/g, (c) => "\\" + c);
}
