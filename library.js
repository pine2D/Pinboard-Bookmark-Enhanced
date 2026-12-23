// Library page glue: view switching, hash routing, cross-page freshness.
// Hash precedence: explicit #vocab/#notes in the URL > last-view memory
// (localStorage) > default #notes (2026-10-16, the page name leads with
// notes). The memory key is page-local UI state,
// never synced.
const PBP_LIB_VIEW_KEY = "pbp-lib-last-view";
const PBP_LIB_VIEWS = ["notes", "vocab", "ask"];
const PBP_LIB_PANES = {
  notes: { searchId: "notes-filter", detailClass: "lib-narrow-notes" },
  vocab: { searchId: "vocab-search", detailClass: "lib-narrow-detail" },
  ask: { searchId: "ask-library-search", detailClass: "lib-narrow-ask" },
};
// The multi-select hint is said until the first selection in either view,
// then retired for good on this device -- page-local UI state like the view
// memory above. The module flag keeps it retired for the page's life when
// localStorage is unavailable.
const PBP_LIB_SELECT_HINT_KEY = "pbp-lib-select-hint-seen";
let _pbpLibSelectHintRetired = false;

// Called from each view's selection sync (every render and every selection
// change). A list of fewer than two rows has nothing to multi-select.
function pbpLibSyncSelectHint(hint, rowCount, selectedCount) {
  if (!hint) return;
  if (!_pbpLibSelectHintRetired) {
    try { _pbpLibSelectHintRetired = localStorage.getItem(PBP_LIB_SELECT_HINT_KEY) === "1"; } catch (_) { /* swallow-ok: localStorage unavailable */ }
  }
  if (!_pbpLibSelectHintRetired && selectedCount > 0) {
    _pbpLibSelectHintRetired = true;
    try { localStorage.setItem(PBP_LIB_SELECT_HINT_KEY, "1"); } catch (_) { /* swallow-ok: localStorage unavailable */ }
    for (const id of ["vocab-select-hint", "notes-select-hint"]) {
      const el = $id(id);
      if (el) el.hidden = true;
    }
  }
  hint.hidden = _pbpLibSelectHintRetired || rowCount < 2;
}

function pbpLibReaderUrl(value) {
  const url = pbpReaderHistorySafeUrl(value);
  if (url && new URL(url).hostname.replace(/\.$/, "") === PBP_LOCAL_DOC_HOST && !pbpIsLocalDocUrl(url)) return "";
  return url;
}

// Notes and Ask open the same reader slot. Each side effect belongs to the
// library owner and revision captured by the caller from its rendered detail.
async function pbpLibOpenInReader({ url, title, askSession, checkCurrent }) {
  url = pbpLibReaderUrl(url);
  if (!url) throw new Error("invalid_source");
  const local = pbpIsLocalDocUrl(url);
  const ocr = !local && pbpIsOcrCandidateUrl(url);

  const stale = Symbol("owner changed");
  async function checked(operation) {
    const result = await operation;
    if (!await checkCurrent()) throw stale;
    return result;
  }
  let slotKey = "", previewTab;
  try {
    let tab;
    if (!local && !ocr) {
      // Start from the click. Do not query tabs or read settings ahead of the permission prompt.
      const access = { origins: [new URL(url).origin + "/*"] };
      const granted = await checked(chrome.permissions.contains(access));
      if (!granted && !await checked(chrome.permissions.request(access))) return "permission_denied";
      const tabs = await checked(chrome.tabs.query({ url }));
      tab = tabs.find(candidate => candidate.url === url && !candidate.incognito);
      if (!tab) tab = await checked(chrome.tabs.create({ url, active: false }));
      if (tab.status !== "complete") await checked(_pbpLibWaitForSourceTab(tab.id));
    } else if (!await checkCurrent()) return "stale";

    // The slot keeps the archived URL for highlights, and a separately cleaned
    // address for the bookmark service. A failed settings read leaves it intact.
    let bookmarkUrl = local ? "" : url;
    if (!local) {
      try {
        const area = await checked(getSettingsStorage());
        const { urlClean } = await checked(area.get({ urlClean: SETTINGS_DEFAULTS.urlClean }));
        bookmarkUrl = pbpBookmarkLookupUrl(url, urlClean);
      } catch (error) {
        if (error === stale) throw error;
        console.warn("[library] urlClean read failed:", error?.name);
        if (!await checkCurrent()) return "stale";
      }
    }
    let account = "";
    try { account = (await checked(pbpReadBookmarkConnection())).account || ""; }
    catch (error) {
      if (error === stale) throw error;
      console.warn("[library] bookmark connection read failed:", error?.name);
      if (!await checkCurrent()) return "stale";
    }
    if (tab) {
      const current = await checked(chrome.tabs.get(tab.id));
      if (current.url !== url || current.incognito) throw new Error("source_changed");
    }
    const key = crypto.randomUUID();
    slotKey = "md_preview_data_" + key;
    await checked(chrome.storage.local.set({ [slotKey]: {
      pending: true, engine: "local", source: local || ocr ? "ocr" : "local",
      ...(local ? { localOcrReopen: true } : ocr ? { ocrCachedReopen: true } : {}),
      tabId: tab?.id ?? null, url, baseUrl: local ? "" : url, sourceTabUrl: url, bookmarkUrl,
      title, sourceIncognito: false, account, tags: [], description: "", ts: Date.now(),
    } }));
    const sessionQuery = askSession ? "&askSession=" + encodeURIComponent(askSession) : "";
    const videoQuery = typeof pbpVideoDetect === "function" && pbpVideoDetect(url) ? "&video=1" : "";
    previewTab = await chrome.tabs.create({ url: chrome.runtime.getURL("md-preview.html") + "?k=" + key + sessionQuery + videoQuery });
    if (!await checkCurrent()) return "stale";
    slotKey = "";
    return "opened";
  } catch (error) {
    if (error === stale) return "stale";
    throw error;
  } finally {
    if (slotKey) {
      try { await chrome.storage.local.remove(slotKey); }
      catch (error) { console.warn("[library] reader slot cleanup failed:", error?.name); }
      if (previewTab?.id != null) {
        try { await chrome.tabs.remove(previewTab.id); }
        catch (error) { console.warn("[library] reader tab cleanup failed:", error?.name); }
      }
    }
  }
}

function _pbpLibWaitForSourceTab(tabId) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => finish(new Error("source_load_timeout")), 30000);
    const listener = (id, change) => { if (id === tabId && change.status === "complete") finish(); };
    function finish(error) {
      clearTimeout(timeout);
      chrome.tabs.onUpdated.removeListener(listener);
      if (error) reject(error); else resolve();
    }
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.get(tabId).then(current => { if (current.status === "complete") finish(); }, finish);
  });
}

function pbpLibDownloadMarkdown(filename, markdown) {
  const href = URL.createObjectURL(new Blob([markdown], { type: "text/markdown;charset=utf-8" }));
  try {
    const link = document.createElement("a");
    link.href = href;
    link.download = filename;
    link.click();
  } finally { setTimeout(() => URL.revokeObjectURL(href), 1000); }
}

// macOS reads Ctrl-click as a secondary click (the context menu), so the
// mouse half of multi-select is Cmd-click there; both lists already accept
// metaKey wherever they accept ctrlKey. The hint, the Select all titles and
// the shortcut panel's Ctrl key cap switch to their Mac strings before the
// first applyI18n, so no Ctrl wording is ever painted on a Mac.
function pbpLibIsMac() {
  try {
    const p = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || "";
    return /mac/i.test(p);
  } catch (_) {
    /* swallow-ok: navigator platform access restricted in sandboxed test realm */
    return false;
  }
}
const PBP_LIB_MAC_KEYS = { vocabSelectHint: "vocabSelectHintMac", libraryKeyCtrl: "libraryKeyCmd" };
function pbpLibUseMacStrings(root) {
  for (const attr of ["data-i18n", "data-i18n-title"]) {
    for (const el of root.querySelectorAll(`[${attr}]`)) {
      const mac = PBP_LIB_MAC_KEYS[el.getAttribute(attr)];
      if (mac) el.setAttribute(attr, mac);
    }
  }
}
if (pbpLibIsMac()) pbpLibUseMacStrings(document);

// Page-wide keys, the reader's grammar (md-reader.js): "/" goes to the open
// view's search box and "?" opens the shortcuts panel, from anywhere on the
// page except a text field (user ruling 2026-10-22: "/" used to live on the
// two lists and did nothing once focus had left them). Shift is not a
// modifier here: "?" is Shift+/ on most layouts, and "/" itself needs Shift
// on German and French ones -- e.key already tells the two apart. A
// confirmation popover owns the keyboard while it is open.
function pbpLibIsTypingTarget(el) {
  return !!el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName || ""));
}
// The list keys of the shortcuts panel -- arrows, Home / End, K, Delete,
// Escape -- are bound on the two lists, so they too used to stop working the
// moment focus left a row (a click in the reading pane, on the canvas, on a
// header button). From anywhere outside a text field or a widget with arrow
// keys of its own, they are handed to the open view's list: focus goes back
// to the row the reading pane shows (else the list's tab stop) and the key is
// replayed there, so the list's own handlers -- and their confirmations --
// decide what it does. Escape is only handed over while there is a
// selection to drop; with none it means nothing to the list.
const PBP_LIB_LIST_KEYS = new Set(["ArrowUp", "ArrowDown", "Home", "End", "Delete", "Backspace", "Escape"]);
const PBP_LIB_OWN_KEYS_SELECTOR = '[role="listbox"], [role="option"], [role="menu"], [role="menuitem"], [role="menuitemradio"], [role="tablist"], [role="tab"], [role="slider"], .listbox-btn, [aria-haspopup]';
function pbpLibRouteListKey(e) {
  if (pbpLibActiveView() === "ask") { if (typeof pbpLibAskRouteListKey === "function") pbpLibAskRouteListKey(e); return; }
  const keyK = e.key === "k" || e.key === "K" || e.code === "KeyK";
  if (!keyK && !PBP_LIB_LIST_KEYS.has(e.key)) return;
  if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.isComposing || e.defaultPrevented) return;
  const ae = document.activeElement;
  if (pbpLibIsTypingTarget(ae)) return;
  const target = e.target instanceof Element ? e.target : null;
  if (target && target.closest("#vocab-list, #notes-list, #vocab-batch-toolbar, #notes-batch-toolbar")) return;
  if (target && target !== document.body && target.closest(PBP_LIB_OWN_KEYS_SELECTOR)) return;
  if (document.querySelector(".confirm-popover, :popover-open")) return;
  const notesView = $id("view-notes");
  const notes = !!notesView && !notesView.hidden;
  const selected = notes ? (typeof _notesSelected !== "undefined" && _notesSelected.size) : (typeof _vocabSelected !== "undefined" && _vocabSelected.size);
  if (e.key === "Escape" && !selected) return;
  const list = $id(notes ? "notes-list" : "vocab-list");
  if (!list) return;
  const current = list.querySelector(notes ? ".notes-hit[aria-current] .notes-hit-btn" : ".vocab-card[aria-current] .notes-card-head");
  // A filtered-out detail or a free lookup on the cover has no row to
  // act on. Keep the tab stop for navigation and explicit batch deletion.
  // K always acts on one word, even in a selection.
  const deleteOne = !selected && (e.key === "Delete" || e.key === "Backspace");
  if (!current && (keyK || deleteOne)) {
    if ($id(notes ? "notes-detail" : "vocab-detail")?.hidden === false) return;
    if (!notes && $id("vocab-ref-result")?.dataset.refState === "other") return;
  }
  const row = current || list.querySelector(notes ? '.notes-hit-btn[tabindex="0"]' : '.notes-card-head[tabindex="0"]');
  // Not on screen (the single-pane layout showing a word, an empty list):
  // there is no row for the key to act on.
  if (!row || row.getClientRects().length === 0) return;
  e.preventDefault();
  try { row.focus({ preventScroll: true }); } catch (_) { /* swallow-ok: fallback for environments rejecting focus options */ row.focus(); }
  if (document.activeElement !== row) return;
  row.dispatchEvent(new KeyboardEvent("keydown", { key: e.key, code: e.code, bubbles: true, cancelable: true }));
}

function pbpLibOnPageKey(e) {
  if (e.isComposing || e.keyCode === 229) return;
  pbpLibRouteListKey(e);
  if (e.key !== "/" && e.key !== "?") return;
  if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return;
  if (pbpLibIsTypingTarget(document.activeElement)) return;
  if (document.querySelector(".confirm-popover")) return;
  const keys = $id("lib-keys");
  if (e.key === "?") {
    const open = $id("lib-keys-open");
    if (!keys || !open || open.getClientRects().length === 0) return;
    e.preventDefault();
    // Through the button, so the panel opens exactly as a click opens it
    // (placement, aria-expanded); already open stays open, as in the reader.
    if (!keys.matches(":popover-open")) {
      open.click();
      if (keys.matches(":popover-open") && (!document.activeElement || document.activeElement === document.body)) {
        keys.tabIndex = -1;
        keys.focus({ preventScroll: true });
      }
    }
    return;
  }
  const { searchId, detailClass } = PBP_LIB_PANES[pbpLibActiveView()];
  const search = $id(searchId);
  if (!search || search.disabled || search.closest("[hidden], [inert]")) return;
  // Reveal the list only when the detail actually covers it. Keep the
  // selection and detail intact, including across a return to wide mode.
  const revealed = !search.getClientRects().length && document.body.classList.contains(detailClass);
  if (revealed) document.body.classList.remove(detailClass);
  search.focus({ preventScroll: true });
  if (document.activeElement !== search) {
    if (revealed) document.body.classList.add(detailClass);
    return;
  }
  e.preventDefault();
  search.select();
  // Menu anchors can now be hidden. Dismiss after moving focus so their
  // return handlers don't take focus back from the filter.
  for (const pop of document.querySelectorAll('[popover="auto"]:popover-open')) {
    if (!pop.contains(search) && pop.matches(":popover-open")) pop.hidePopover();
  }
}
document.addEventListener("keydown", pbpLibOnPageKey);

function pbpLibActiveView() {
  return PBP_LIB_VIEWS.find(name => $id("view-" + name) && !$id("view-" + name).hidden) || "notes";
}

function _pbpLibApplyView(view, pushHash) {
  const v = PBP_LIB_VIEWS.includes(view) ? view : "notes";
  for (const name of PBP_LIB_VIEWS) {
    const active = name === v;
    const pane = $id("view-" + name);
    if (!pane) continue;
    pane.hidden = !active;
    const tab = $id("lib-tab-" + name);
    tab.setAttribute("aria-selected", String(active));
    tab.classList.toggle("active", active);
    tab.tabIndex = active ? 0 : -1;
  }
  // Narrow mode (<860px) shows the vocabulary list OR its detail pane, never
  // both. Arriving at the view is a request for the list. Only genuine
  // switches route through here -- the visibilitychange re-fire dispatches
  // pbp-lib-view directly -- so alt-tabbing back does not close an open
  // detail out from under a narrow reader.
  // (The notes view runs the same contract on its own body class -- the two
  // views never share one flag, so neither can strand the other's pane.)
  document.body.classList.remove(PBP_LIB_PANES[v].detailClass);
  // The keyboard-shortcut panel lists the open view's keys.
  const keys = $id("lib-keys");
  if (keys) keys.dataset.view = v;
  try { localStorage.setItem(PBP_LIB_VIEW_KEY, v); } catch (_) { /* swallow-ok: localStorage unavailable */ }
  if (pushHash) history.replaceState(null, "", "#" + v);
  document.dispatchEvent(new CustomEvent("pbp-lib-view", { detail: { view: v } }));
}

function _pbpLibInitialView() {
  const fromHash = (location.hash || "").replace(/^#/, "");
  if (PBP_LIB_VIEWS.includes(fromHash)) return fromHash;
  try {
    const remembered = localStorage.getItem(PBP_LIB_VIEW_KEY);
    if (PBP_LIB_VIEWS.includes(remembered)) return remembered;
  } catch (_) { /* swallow-ok: localStorage unavailable */ }
  return "notes";
}

// Enable decorative transitions (.confirm-popover enter/exit) only after the
// initial paint — same double-rAF gate as options.js/popup.js/md-preview.js,
// so this adds zero first-frame cost on the cold-start path.
// Only on the library page itself: tests/library-*-tests.html and
// tests/i18n-parity-tests.html load this file for its helpers, and a
// motion-ready <html> there would arm the 180ms card-exit hold that their
// task-count timing does not wait for.
if (typeof requestAnimationFrame === "function" && document.getElementById("lib-tab-vocab")) {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    document.documentElement.classList.add("motion-ready");
  }));
}

// Scrollbar gutter width, measured (library redesign §2.4). The list regions
// bleed into the column gap by exactly their own scrollbar, so a row's fill
// ends where the index column ends. library.css styles the scrollbar at 10px,
// but a platform or zoom change can move it while the page is open, so it is
// re-measured on resize and whenever <html> is re-themed (data-theme /
// data-density -- another tab's theme switch rewrites both live).
function pbpLibMeasureScrollbar() {
  const probe = document.createElement("div");
  probe.style.cssText = "position:absolute;top:-9999px;width:100px;height:100px;overflow:scroll;visibility:hidden";
  document.body.appendChild(probe);
  const w = probe.offsetWidth - probe.clientWidth;
  probe.remove();
  document.documentElement.style.setProperty("--lib-sb-w", w + "px");
  return w;
}

document.addEventListener("DOMContentLoaded", () => {
  if (!$id("lib-tab-vocab")) return;
  pbpInitDictDisclosures($id("vocab-ref-result"));
  // Hydrate declarative icon slots (same contract as options.js/popup.js):
  // static PBP_ICONS constants only, never page content.
  document.querySelectorAll(".btn-ic[data-ic]").forEach(s => { s.innerHTML = PBP_ICONS[s.dataset.ic] || ""; });
  pbpLibMeasureScrollbar();
  window.addEventListener("resize", pbpLibMeasureScrollbar);
  new MutationObserver(pbpLibMeasureScrollbar).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-density"] });
  // Same contract as every other page (popup.js / options.js / md-preview.js):
  // i18n.js does not self-apply data-i18n attributes, so each page must call
  // both explicitly before relying on translated markup.
  initI18n();
  applyI18n();
  document.title = t("libraryTitle");
  // library-vocab.js writes the sort trigger's face words at its own parse
  // time -- before initI18n has loaded a manually chosen locale. Re-run it
  // here, where t() is final: it rewrites each option's data-face-label, the
  // accessible-name span and the trigger's title, then redraws listbox.js's
  // ghost trigger. (applyI18n's pbp:i18n-applied already reached its listener
  // in library-vocab.js; this explicit call keeps the ordering independent of
  // that listener.)
  if (typeof _pbpVocabSyncSortFace === "function") _pbpVocabSyncSortFace();
  // Roving tabindex (active tab 0, others -1, set by _pbpLibApplyView) needs
  // its arrow-key half too -- same pattern as options.js's activateTab
  // keydown handler, ArrowLeft/ArrowRight (this tab strip is horizontal, not
  // options' vertical sidebar) with wrap-around.
  const viewNames = PBP_LIB_VIEWS.filter(name => $id("lib-tab-" + name));
  viewNames.forEach((name, i) => {
    const tab = $id("lib-tab-" + name);
    if (!tab) return;
    tab.addEventListener("click", () => _pbpLibApplyView(name, true));
    tab.addEventListener("keydown", (e) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      let n = -1;
      if (e.key === "ArrowRight") n = (i + 1) % viewNames.length;
      else if (e.key === "ArrowLeft") n = (i - 1 + viewNames.length) % viewNames.length;
      else return;
      e.preventDefault();
      const target = viewNames[n];
      _pbpLibApplyView(target, true);
      $id("lib-tab-" + target).focus();
    });
  });
  window.addEventListener("hashchange", () => {
    const v = (location.hash || "").replace(/^#/, "");
    if (PBP_LIB_VIEWS.includes(v) && v !== pbpLibActiveView()) _pbpLibApplyView(v, false);
  });
  // Words saved from the reader while this tab was hidden must show up on
  // return; view modules listen and re-read IndexedDB / storage.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      document.dispatchEvent(new CustomEvent("pbp-lib-view", { detail: { view: pbpLibActiveView() } }));
    }
  });
  pbpLibWireFilterPopover($id("vocab-filter-set"), $id("vocab-filter-narrow"), $id("vocab-list-pane"));
  // The keyboard-shortcut panel opens, places and closes the Filter panel's
  // way (its button never hides, so no index observer).
  pbpLibWireFilterPopover($id("lib-keys"), $id("lib-keys-open"));
  pbpLibWireVocabHeaderFit($id("vocab-list-pane"));
  pbpLibWireNotesHeaderFit(document.querySelector(".notes-list-pane"));
  _pbpLibApplyView(_pbpLibInitialView(), true);
});

// ---- Shared render helpers (library redesign T4, spec §3.5 / §5.3) ----------
// library-vocab.js and library-notes.js call these at RENDER time only: this
// file loads after both, so a parse-time call from either would find nothing.

// Numbers inside localized sentences. t() gets one private-use sentinel per
// value (U+E000 + slot); the result is split on them and every value comes
// back as its own part. The translator keeps the word order -- nothing is
// concatenated, nothing goes through innerHTML -- and a locale that moves the
// number to the front or the end still gets it bolded.
const PBP_LIB_SENTINEL_BASE = 0xE000;
function pbpLibSplitCount(format, values) {
  const list = Array.isArray(values) ? values : [];
  const marks = list.map((_, i) => String.fromCharCode(PBP_LIB_SENTINEL_BASE + i));
  let text = "";
  try {
    text = String(format(...marks));
  } catch (err) {
    console.warn("[library] count format failed", err && err.name, err && err.message);
  }
  const parts = [];
  let literal = "";
  for (const ch of text) {
    const slot = ch.charCodeAt(0) - PBP_LIB_SENTINEL_BASE;
    if (ch.length === 1 && slot >= 0 && slot < list.length) {
      if (literal) { parts.push({ text: literal, index: -1 }); literal = ""; }
      parts.push({ text: String(list[slot]), index: slot });
    } else {
      literal += ch;
    }
  }
  if (literal) parts.push({ text: literal, index: -1 });
  return parts;
}

// Counted nouns (T8g). chrome.i18n has no plural rules, so a counted noun ships
// as two keys -- <key> and its singular twin <key>One -- and the caller picks
// one by the real number BEFORE formatting: pbpLibSplitCount hands t()
// sentinels, never the value. A sentence with several counts takes each one as
// a phrase key ("12 highlights") instead of one sentence per combination; the
// sentinel passes through the nested t() untouched. Only en / de / fr word the
// twins differently (the other locales repeat the same text). French also puts
// zero in the singular ("0 surlignage"; CLDR fr: one = 0 and 1), en and de do
// not. Call sites spell both keys out: the dead-key guard in
// tests/ui-contract-tests.mjs looks for each key's literal.
//
// The rule follows the language of the messages t() actually prints, not the
// localStorage mirror uiLangToBCP47() reads: the two part ways when the
// mirror holds "fr" but its message copy is missing or corrupt (t() falls
// back to chrome.i18n) or when the mirror write failed. A loaded manual
// language is _i18nMessagesLang; otherwise t() goes to chrome.i18n, whose
// messages follow the browser UI language.
function _pbpLibMessagesLang() {
  try {
    if (typeof _i18nMessages !== "undefined" && _i18nMessages &&
        typeof _i18nMessagesLang === "string" && _i18nMessagesLang) return _i18nMessagesLang;
  } catch (_) { /* swallow-ok: lexical global check in isolated test realm */ }
  try { return chrome.i18n.getUILanguage() || ""; } catch (_) { /* swallow-ok: chrome.i18n unavailable in bare realm */ return ""; }
}
function pbpLibCountKey(n, oneKey, otherKey) {
  const value = Number(n);
  const lang = String(_pbpLibMessagesLang()).toLowerCase().split(/[-_]/)[0];
  return value === 1 || (value === 0 && lang === "fr") ? oneKey : otherKey;
}

function pbpLibFillCount(host, parts, tagFor) {
  if (!host) return;
  const nodes = (Array.isArray(parts) ? parts : []).map((part) => {
    const tag = part.index >= 0 && typeof tagFor === "function" ? tagFor(part.index) : null;
    if (tag !== "b" && tag !== "span") return document.createTextNode(part.text);
    const el = document.createElement(tag);
    if (tag === "span") el.className = "lib-count-num";
    el.textContent = part.text;
    return el;
  });
  host.replaceChildren(...nodes);
}

// The count row's left segment (spec §3.5): compact items for the eye
// (aria-hidden), the full sentence -- account name included -- for the screen
// reader and the hover title. Only the FIRST item's first number is bold.
// The sentence node is rewritten only when it changes: #vocab-count /
// #notes-count are aria-live, and a rebuilt live region re-announces itself.
function pbpLibRenderCount(host, items, full) {
  if (!host) return;
  let list = host.querySelector(":scope > .lib-count-items");
  let sr = host.querySelector(":scope > .lib-count-full");
  if (!list || !sr) {
    list = document.createElement("span");
    list.className = "lib-count-items";
    list.setAttribute("aria-hidden", "true");
    sr = document.createElement("span");
    sr.className = "sr-only lib-count-full";
    host.replaceChildren(list, sr);
  }
  list.replaceChildren(...(Array.isArray(items) ? items : []).map((parts, i) => {
    const item = document.createElement("span");
    item.className = "lib-count-item";
    pbpLibFillCount(item, parts, (slot) => (i === 0 && slot === 0 ? "b" : null));
    return item;
  }));
  const sentence = full ? String(full) : "";
  if (sr.textContent !== sentence) sr.textContent = sentence;
  if (sentence) host.title = sentence;
  else host.removeAttribute("title");
}

// Typing in a search box rewrites the count sentence on every keystroke, and
// the count is a polite live region: a screen reader would queue one
// announcement per letter. While the user types the region goes quiet; a
// pause later it is live again and says the final count once. The sentence
// itself still updates with every render -- only its announcement waits.
const PBP_LIB_COUNT_QUIET_MS = 600;
const _libQuietTimers = new Map();
function pbpLibQuietCount(host) {
  if (!host) return;
  clearTimeout(_libQuietTimers.get(host));
  host.setAttribute("aria-live", "off");
  _libQuietTimers.set(host, setTimeout(() => {
    _libQuietTimers.delete(host);
    host.setAttribute("aria-live", "polite");
    const sr = host.querySelector(":scope > .lib-count-full");
    const sentence = sr ? sr.textContent : "";
    if (!sentence) return;
    // A live region speaks on a change it sees while live: blank the
    // sentence, then put it back a frame later -- unless a render wrote a
    // newer one in between, which is then the one announced.
    sr.textContent = "";
    requestAnimationFrame(() => { if (!sr.textContent) sr.textContent = sentence; });
  }, PBP_LIB_COUNT_QUIET_MS));
}

// Dates and times (spec §5.3, §11 V7). uiLangToBCP47() can hand Intl a
// malformed stored tag, which throws -- fall back to the browser default
// rather than losing the date.
function _pbpLibLocale() {
  try { return typeof uiLangToBCP47 === "function" ? uiLangToBCP47() : undefined; } catch (_) { /* swallow-ok: malformed stored UI locale degrades to default */ return undefined; }
}
function _pbpLibDateString(date, method, opts) {
  try {
    return date[method](_pbpLibLocale(), opts);
  } catch (_) {
    try {
      return date[method](undefined, opts);
    } catch (err) {
      console.warn("[library] date format failed", err && err.name, err && err.message);
      return "";
    }
  }
}
function pbpLibFormatDay(ts, now = Date.now()) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return "";
  const date = new Date(n);
  const sameYear = date.getFullYear() === new Date(Number(now)).getFullYear();
  return _pbpLibDateString(date, "toLocaleDateString",
    sameYear ? { month: "long", day: "numeric" } : { year: "numeric", month: "long", day: "numeric" });
}
function pbpLibFormatTime(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return "";
  return _pbpLibDateString(new Date(n), "toLocaleTimeString", { hour: "2-digit", minute: "2-digit" });
}
function pbpLibSameDay(a, b) {
  const x = new Date(Number(a));
  const y = new Date(Number(b));
  if (Number.isNaN(x.getTime()) || Number.isNaN(y.getTime())) return false;
  return x.getFullYear() === y.getFullYear() && x.getMonth() === y.getMonth() && x.getDate() === y.getDate();
}

// "Filter" popover on the narrow index (spec §3.4). One DOM for both forms:
// which form shows is the index's data-header-fit (pbpLibWireVocabHeaderFit
// below, read by CSS); this only runs the popover form's open / close
// bookkeeping.
function pbpLibWireFilterPopover(set, button, indexEl) {
  if (!set || !button || set.dataset.wired) return;
  set.dataset.wired = "1";
  if (typeof pbpBindPopoverFocusReturn === "function") {
    pbpBindPopoverFocusReturn(set, () => [
      button,
      $id("vocab-group-filter-btn"),
      $id("vocab-search"),
      $id("notes-filter"),
      $id("ask-library-search"),
      document.querySelector('.lib-tab[aria-selected="true"]'),
    ]);
  }
  set.addEventListener("toggle", (e) => {
    if (e.newState === "open") {
      button.setAttribute("aria-expanded", "true");
      if (typeof window.pbpListboxPlace === "function") window.pbpListboxPlace(set, button);
      if (set.id === "lib-keys" && set.scrollHeight > set.clientHeight) {
        set.scrollTop = 0;
        set.tabIndex = -1;
        set.focus({ preventScroll: true });
      }
      return;
    }
    button.setAttribute("aria-expanded", "false");
    // pbpListboxPlace writes inline fixed placement (right / bottom "auto"
    // included); left behind, it would pin the WIDE form to the viewport the
    // next time the index widens.
    for (const prop of ["position", "left", "top", "right", "bottom", "min-width", "max-width", "--listbox-room"]) set.style.removeProperty(prop);
    if (!set.getAttribute("style")) set.removeAttribute("style");
    set.removeAttribute("data-flip");
    // A list box opened inside (T6) closes with its panel.
    for (const open of set.querySelectorAll('[aria-expanded="true"]')) {
      open.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    }
  });
  if (set.id === "lib-keys") {
    window.addEventListener("resize", () => {
      if (set.matches(":popover-open")) set.hidePopover();
    });
  }
  if (indexEl && typeof ResizeObserver === "function") {
    new ResizeObserver(() => {
      if (!set.matches(":popover-open")) return;
      if (getComputedStyle(button).display !== "none") return;
      try {
        set.hidePopover();
      } catch (err) {
        console.warn("[library] filter popover close failed", err && err.name, err && err.message);
      }
    }).observe(indexEl);
  }
}

// ---- Header fit (spec appendix, user ruling 10-04) --------------------------
// A list-header row with a wide and a narrow form switches by its own content,
// not by a fixed width: wide when the wide form's content fits the index on
// one line, narrow when it does not. The vocabulary filter row folds into the
// Filter popover; the notes colour row drops its numbers (dots only, the
// count stays in each toggle's title / accessible name). The verdict is
// written to the list pane as data-header-fit="wide|narrow" and CSS does the
// rest.
//
// No flapping: `need` is the wide form's intrinsic width, measured on a
// hidden copy of the row laid out in that form, so it is the same number
// whichever form is showing; `room` is the pane's content box, which neither
// form changes. Re-measured when the pane resizes, when the row's content
// changes (counts, labels -- a language change rewrites them), when <html>
// changes language or density, and after applyI18n.
function pbpLibHeaderFitForm(need, room) {
  return Number.isFinite(need) && Number.isFinite(room) && need <= room + 0.5 ? "wide" : "narrow";
}

// Fractional, like the need it is compared with (clientWidth rounds).
function pbpLibContentWidth(el) {
  const cs = getComputedStyle(el);
  const px = (v) => parseFloat(v) || 0;
  return el.getBoundingClientRect().width - px(cs.paddingLeft) - px(cs.paddingRight) - px(cs.borderLeftWidth) - px(cs.borderRightWidth);
}

// The width `row` needs laid out on one line at max-content, measured on a
// copy placed next to it (same ancestors, so the same rules match). The copy
// has no ids, no popover wiring, is inert and invisible, and is gone before
// this returns -- one synchronous layout, never painted. `prepare(copy,
// counterpart)` reshapes the copy into the form being measured;
// counterpart(original) finds an original descendant's copy.
function pbpLibMeasureCopyWidth(row, prepare) {
  const copy = row.cloneNode(true);
  const counterpart = (orig) => {
    const path = [];
    for (let n = orig; n && n !== row; n = n.parentElement) path.unshift([...n.parentElement.children].indexOf(n));
    let c = copy;
    for (const i of path) c = c && c.children[i];
    return c || null;
  };
  // Never two elements with one id, not even for this one layout (no rule
  // in the measured rows is keyed on an id).
  for (const el of [copy, ...copy.querySelectorAll("[id], [popover], [popovertarget], [for]")]) {
    for (const attr of ["id", "popover", "popovertarget", "for"]) el.removeAttribute(attr);
  }
  copy.setAttribute("aria-hidden", "true");
  copy.inert = true;
  Object.assign(copy.style, { position: "absolute", visibility: "hidden", left: "0", top: "0",
    width: "max-content", maxWidth: "none", flexWrap: "nowrap", pointerEvents: "none" });
  row.after(copy);
  try {
    if (prepare) prepare(copy, counterpart);
    return copy.getBoundingClientRect().width;
  } finally {
    copy.remove();
  }
}

// The vocabulary filter row's wide form: the Filter button and the
// single-pane lookup door out, the .vocab-filter-set laid out inline (the
// popover's nodes in a row, gap = the row's), and any shrinkable child with a
// px floor (the group filter's min-width) at that floor -- the wide form lets
// it shrink there. Nothing on the row moves with the counts (the status
// toggles have a row of their own since critique round 5), so the form is
// decided as soon as the row is laid out.
// Two listbox details (T6b): a listbox's popover never takes row width (it
// is a top-layer panel; in the copy it would lose [popover] and lay out in
// flow), so the copies drop every .listbox-pop. And a ghost trigger (the
// sort menu button) is measured with the widest face word any of its options
// can show -- its options' words stacked in one grid cell -- so picking
// another sort never folds or unfolds the row under the user.
function pbpLibVocabFilterNeed(row) {
  const set = row && row.querySelector(".vocab-filter-set");
  if (!set) return NaN;
  const gap = getComputedStyle(row).columnGap;
  return pbpLibMeasureCopyWidth(row, (copy, counterpart) => {
    // Resolve every copy before removing any: counterpart() walks child
    // indices, which a removal shifts.
    const doomed = [...row.querySelectorAll(":scope > [popovertarget], :scope > .vocab-lookup-narrow, .listbox-pop")].map(counterpart);
    for (const trigger of row.querySelectorAll(".listbox-trigger")) {
      const select = trigger.parentElement && trigger.parentElement.previousElementSibling;
      const copyTrigger = counterpart(trigger);
      const stack = copyTrigger && copyTrigger.lastElementChild;
      if (!select || select.tagName !== "SELECT" || !stack) continue;
      const words = new Set([...select.options].map((o) => o.dataset.faceLabel || (o.textContent || "").trim()));
      stack.replaceChildren(...[...words].map((word) => {
        const span = document.createElement("span");
        span.textContent = word;
        span.style.gridArea = "1 / 1";
        return span;
      }));
      stack.style.display = "inline-grid";
    }
    for (const c of doomed) if (c) c.remove();
    const cset = copy.querySelector(".vocab-filter-set");
    Object.assign(cset.style, { display: "flex", position: "static", inset: "auto", margin: "0", padding: "0", border: "0",
      width: "auto", height: "auto", overflow: "visible", flex: "none", minWidth: "0", alignItems: "center", gap });
    for (const kid of cset.children) {
      const cs = getComputedStyle(kid);
      const floor = parseFloat(cs.minWidth);
      if (cs.display === "none" || cs.position === "absolute" || !(parseFloat(cs.flexShrink) > 0) || !(floor > 0)) continue;
      Object.assign(kid.style, { flex: "none", width: `${floor}px` });
    }
  });
}

// The notes colour row's roomy form: every toggle with its number (the
// narrow form shows the dots alone).
function pbpLibNotesColorNeed(row) {
  if (!row || row.hidden) return NaN;
  return pbpLibMeasureCopyWidth(row, (copy) => {
    for (const num of copy.querySelectorAll(".lib-toggle-count")) num.style.display = "inline";
  });
}

// Wires one pane: decides now, then again on every trigger above. `opts`:
// narrowMedia -- a media query under which the form is always narrow (the
// <=860px single-pane layout); onChange(form) -- after the attribute flips.
// Returns the update function (also run by the triggers).
// What the measurement depends on inside the row, as one string: its text
// plus, per element, exactly the attributes the row observer below watches.
function pbpLibRowState(row) {
  let out = row.textContent;
  for (const el of row.querySelectorAll("*")) {
    out += `\u0001${el.hidden ? "h" : ""}${el.getAttribute("aria-pressed") || ""}:${el.getAttribute("class") || ""}`;
  }
  return out;
}

function pbpLibWireHeaderFit(pane, row, measureNeed, opts = {}) {
  if (!pane || !row || typeof measureNeed !== "function") return null;
  if (pane._pbpHeaderFit) return pane._pbpHeaderFit;
  const { narrowMedia = "", onChange = null } = opts;
  const html = document.documentElement;
  // Hot path: a vocabulary re-render (every keystroke in the undebounced
  // search box) rewrites the count text, which fires the row observer. The
  // measurement only runs when something it depends on changed -- the row's
  // state (pbpLibRowState: text, hidden / pressed / class),
  // <html> language / theme / density, or the room -- and otherwise only
  // re-asserts the last verdict.
  let lastSig = null, lastForm = null;
  const apply = (form) => {
    if (!form || pane.dataset.headerFit === form) return;
    pane.dataset.headerFit = form;
    if (onChange) onChange(form);
  };
  const update = (roomHint) => {
    try {
      if (narrowMedia && window.matchMedia(narrowMedia).matches) {
        lastSig = null;
        apply("narrow");
        return pane.dataset.headerFit || null;
      }
      // The room first: read while layout is still the page's own, before
      // the measuring copy dirties it.
      const room = Number.isFinite(roomHint) ? roomHint : pbpLibContentWidth(pane);
      const sig = `${pbpLibRowState(row)}\u0000${html.lang}\u0000${html.dataset.theme || ""}\u0000${html.dataset.density || ""}\u0000${room.toFixed(2)}`;
      if (sig === lastSig) {
        apply(lastForm);
        return pane.dataset.headerFit || null;
      }
      const need = measureNeed(row);
      if (Number.isFinite(need)) {
        lastSig = sig;
        lastForm = pbpLibHeaderFitForm(need, room);
        apply(lastForm);
      }
    } catch (err) {
      console.warn("[library] header fit measure failed", err && err.name, err && err.message);
    }
    return pane.dataset.headerFit || null;
  };
  // Every trigger lands here: one language change fires the <html> observer,
  // the row observer and pbp:i18n-applied in the same task -- they share one
  // microtask and one measurement. A resize hands over the observer's own
  // content-box width, so that path reads no layout at all.
  let queued = false, pendingRoom;
  const schedule = (roomHint) => {
    if (Number.isFinite(roomHint)) pendingRoom = roomHint;
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      const r = pendingRoom;
      pendingRoom = undefined;
      update(r);
    });
  };
  pane._pbpHeaderFit = update;
  if (typeof ResizeObserver === "function") {
    new ResizeObserver((entries) => {
      const box = entries[entries.length - 1];
      schedule(box && box.contentRect ? box.contentRect.width : undefined);
    }).observe(pane);
  }
  if (typeof MutationObserver === "function") {
    new MutationObserver(() => schedule()).observe(row, { subtree: true, childList: true, characterData: true,
      attributes: true, attributeFilter: ["hidden", "aria-pressed", "class"] });
    new MutationObserver(() => schedule()).observe(html, { attributes: true, attributeFilter: ["lang", "data-theme", "data-density"] });
  }
  document.addEventListener("pbp:i18n-applied", () => schedule());
  update();
  return update;
}

function pbpLibWireVocabHeaderFit(pane) {
  const row = pane && pane.querySelector(".vocab-filter-row");
  const set = row && row.querySelector(".vocab-filter-set");
  return pbpLibWireHeaderFit(pane, row, pbpLibVocabFilterNeed, {
    narrowMedia: "(max-width: 860px)",
    // Widened past the need while the popover is open: its nodes go back
    // inline, so the panel closes (its toggle handler clears the placement).
    onChange: (form) => {
      if (form !== "wide" || !set || !set.matches(":popover-open")) return;
      try {
        set.hidePopover();
      } catch (err) {
        console.warn("[library] filter popover close failed", err && err.name, err && err.message);
      }
    },
  });
}

function pbpLibWireNotesHeaderFit(pane) {
  return pbpLibWireHeaderFit(pane, pane && pane.querySelector(".notes-color-filters"), pbpLibNotesColorNeed);
}

// ---- Google Drive status (header) --------------------------------------------
// One read-only line on the right of the header, for both views: "synced at
// <time>", "connected, not synced yet", or -- when the connection or either
// dataset reports an error -- a link into General settings, where the Drive
// panel explains the error and holds every button that can fix it
// (rules/drive-sync.md: recovery always names an on-screen button, and that
// screen is settings). Not connected, unavailable or unreadable: nothing at
// all; this page never suggests connecting.
// Show the worker's Drive status only while its personal library owner
// matches the one this page reads.
let _libDriveGen = 0;
// Whether the header's Drive line is up, i.e. this device syncs the account on
// screen: a delete then travels to the user's other devices as a tombstone,
// which the confirmation says (pbpLibDeleteDetail).
let _libDriveConnected = false;

// The batch delete and the delete by article (vocabulary and notes) keep a
// restore point of the library first (restore-points.js), after the user
// confirmed and before the first write. Bounded and never rejects, so a slow
// or failing snapshot never stops the delete. Single-row deletes do not take
// one. A page without restore-points.js loaded skips it.
async function pbpLibRestorePointBeforeDelete() {
  if (typeof pbpRestorePointCreateBounded !== "function") return null;
  return pbpRestorePointCreateBounded("delete");
}

// The second line of a delete confirmation: what else goes and that it is
// final, plus the other devices when this one syncs through Google Drive.
// CJK sentences end in a full-width stop and join without a space.
function pbpLibDeleteDetail(baseKey) {
  const parts = [t(baseKey)];
  if (_libDriveConnected) parts.push(t("libraryDeleteDriveDetail"));
  return parts.join(/[\u3002\uff01\uff1f]$/.test(parts[0]) ? "" : " ");
}

function pbpLibDriveLine(status, currentOwner) {
  if (!status || status.connected !== true) return null;
  const owner = typeof status.owner === "string" && status.owner && typeof pbpDictOwnerScope === "function"
    ? pbpDictOwnerScope(status.owner) : "";
  if (!owner || owner !== currentOwner) return null;
  const errors = [status.connection, status.vocabulary, status.notes, status.dictionary, status.ask]
    .map((part) => part && part.lastError)
    .filter((code) => typeof code === "string" && code && code !== "not_connected");
  if (errors.length) return { kind: "problem", text: t("libraryDriveProblem") };
  if (Number.isFinite(status.lastSuccessAt) && status.lastSuccessAt > 0) {
    let when = "";
    try {
      const locale = typeof uiLangToBCP47 === "function" ? uiLangToBCP47() : undefined;
      when = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(new Date(status.lastSuccessAt));
    } catch (_) {
      /* swallow-ok: unsupported Intl locale falls back to default toLocaleString */
      when = new Date(status.lastSuccessAt).toLocaleString();
    }
    return { kind: "ok", text: t("libraryDriveSynced", when) };
  }
  return { kind: "ok", text: t("libraryDriveConnected") };
}

async function pbpLibRefreshDriveLine() {
  const el = $id("lib-drive");
  if (!el || typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.sendMessage) return;
  const gen = ++_libDriveGen;
  let line = null;
  try {
    if (typeof pbpI18nReady === "function") await pbpI18nReady();
    if (typeof pbpVocabDriveOAuthActive === "function" && !pbpVocabDriveOAuthActive(chrome.runtime.getManifest())) {
      line = null;
    } else {
      const owner = await pbpVocabCurrentOwner();
      const response = await chrome.runtime.sendMessage({ type: PBP_RUNTIME_MESSAGES.vocabDriveStatus });
      // Re-read after the round trip: an account switch while the worker was
      // answering must not paint the previous account's state.
      const ownerNow = await pbpVocabCurrentOwner();
      if (response && response.ok && owner === ownerNow) line = pbpLibDriveLine(response.status, owner);
    }
  } catch (err) {
    console.warn("[library] drive status read failed", err && err.name, err && err.message);
    line = null;
  }
  if (gen !== _libDriveGen) return;
  _libDriveConnected = !!line;
  const previousKind = el.hidden ? null : el.classList.contains("bad") ? "problem" : "ok";
  const kind = line?.kind || null;
  const text = line?.text || "";
  el.hidden = !line;
  el.classList.toggle("bad", kind === "problem");
  if (el.textContent !== text) el.textContent = text;
  // Keep timestamps on the link. The live message stays accurate between
  // announcements, even if the device next syncs under another account.
  if (kind !== previousKind) {
    $id("lib-drive-status").textContent = kind === "ok" ? t("vocabDriveConnected") : text;
  }
}

document.addEventListener("DOMContentLoaded", () => {
  const el = $id("lib-drive");
  if (!el) return;
  el.addEventListener("click", (e) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    if (typeof pbpOpenExtensionTab !== "function") return;
    e.preventDefault();
    pbpOpenExtensionTab("options.html", "storage");
  });
  pbpLibRefreshDriveLine();
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") pbpLibRefreshDriveLine();
  });
  if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((message) => {
      if (message && (message.type === PBP_RUNTIME_MESSAGES.PBP_VOCAB_SYNCED || message.type === PBP_RUNTIME_MESSAGES.PBP_NOTES_SYNCED || message.type === PBP_RUNTIME_MESSAGES.PBP_DICT_ARCHIVE_SYNCED || message.type === PBP_RUNTIME_MESSAGES.PBP_ASK_ARCHIVE_SYNCED)) pbpLibRefreshDriveLine();
    });
  }
  if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "sync" && area !== "local") return;
      if (changes.personalLibraryAccount || changes.optSyncEnabled || changes.syncApiKeys
        || Object.keys(changes).some((key) => key.startsWith("driveConnState:"))) pbpLibRefreshDriveLine();
    });
  }
});
