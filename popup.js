// ============================================================
// Pinboard Bookmark Enhanced - Popup (v2.3)
// ============================================================


// Override pinboardFetch to route through background service worker.
// This prevents Chrome's native credentials dialog when Pinboard returns 401.
// (function declarations on window are writable, so reassignment works)
function _pbpProxyPinboardFetch(url, immediate, options) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({
      type: "pinboard_api_call",
      url,
      immediate: immediate === true,
      fromPopup: true,
      ...(Number.isInteger(options?.priority) ? { priority: options.priority } : {}),
    })
      .then(resp => {
        if (!resp) { reject(new Error("no background response")); return; }
        if (resp.status === 401) {
          // Invalid token — redirect to login instead of letting Chrome show the auth dialog
          resetPinboardSession(new globalThis.URL(url).searchParams.get("auth_token") || "");
          // Return a dummy resolved response so call sites don't also throw
          resolve({ ok: false, status: 401, json: () => Promise.resolve({}), text: () => Promise.resolve("") });
          return;
        }
        resolve({
          ok: resp.ok,
          status: resp.status,
          // The worker owns the real fetch, so every transport failure it hits
          // comes back here as an ordinary status-0 answer -- the TypeError /
          // AbortError / TimeoutError never crosses the message boundary. Its
          // reason string is therefore the only thing separating "the token
          // changed under this request" (account_changed) from "the network is
          // down", and call sites that name failures to the user need to read
          // it. Passing it through costs nothing for the ones that don't.
          error: resp.error,
          json: () => pbpParseJsonText(resp.text),
          text: () => Promise.resolve(resp.text || "")
        });
      })
      .catch(reject);
  });
}

pinboardFetch = function(url, options) {
  return _pbpProxyPinboardFetch(url, false, options);
};

pinboardFetchImmediate = function(url) {
  return _pbpProxyPinboardFetch(url, true);
};

async function pbpPopupBookmarkApi(action, url) {
  const account = pbpBookmarkConnection(settings).account;
  const result = await chrome.runtime.sendMessage({type:"bookmark_api",action,url,account});
  return {ok:result?.ok === true, status:result?.status || 0, error:result?.error, detail:result?.detail,
    json:async () => result?.data || {}};
}

async function pbpPopupNativeRequest(account, action, params) {
  const result = await chrome.runtime.sendMessage({type:"bookmark_api",action,account,...params});
  if (!result?.ok) throw {reason:result?.error || "network", httpStatus:result?.status};
  if (result.account !== account || pbpBookmarkConnection(settings).account !== account) throw {reason:"account_changed"};
  return result.data;
}

let currentTags = [];
let allUserTags = [];
let allUserTagCounts = {};
let tagVocabIndex = pbpTagVocabIndex({});
let pageInfo = {};
let remoteGrantPattern = "";
let _popupOcrRefreshPromise = null;
let _popupOcrConfigGen = 0;
let _popupDeepseekKeyStale = false;
// Submit stays gated until page info has landed and setupSubmit() -- the only
// binder of the click / Ctrl+Enter handlers -- has run. Disabling the button once
// is not enough: updateCharCount() re-derives `disabled` from the URL and length
// alone, and renderTags() calls it on every tag the user adds, so a tag typed
// during the wait would hand back an enabled button with no handler behind it.
let _pageInfoReady = false;
let existingBookmark = null;
// The "#fragment saved without it" hint on screen (pbpProbeFragmentlessBookmark).
let _fragmentMatchFeedback = null;
let bookmarkLookup = { status: "idle", url: "", generation: 0, promise: null, formLoaded: false };
// P2: track which form fields the user has edited so the async existing-bookmark
// lookup never clobbers in-progress input. Resets naturally on each popup open
// (fresh document). Declared top-level so checkExistingBookmark() can read it.
const fieldDirtyFlags = { "title-input": false, "description-input": false, "linkding-description-input": false, "private-check": false, "readlater-check": false };
// K75: tags live in `currentTags`, a plain array with no per-field change
// event, so fieldDirtyFlags can't see them. This is the equivalent signal for
// tags specifically -- set ONLY by the user-facing entry points in
// popup-tags.js (addTag/removeTag), never by a programmatic fill
// (checkExistingBookmark, loadBookmarkForEdit, AI tag rendering). Reset
// wherever fieldDirtyFlags resets.
let _tagsUserTouched = false;
let _popupReaderHistoryPopEl = null;

// K75: has the user changed anything in the form since it was last (re)loaded?
// Gates the "discard current draft?" confirm before editing a different
// recent bookmark. Deliberately reads only these signals -- NEVER
// currentTags.length, which checkExistingBookmark fills from the server on
// every already-bookmarked page whether or not the user touched anything,
// and would make the confirm fire on every single edit-from-recent click.
function pbpPopupFormIsDirty() {
  return Object.values(fieldDirtyFlags).some(Boolean) || _tagsUserTouched || _popupDraftEdited
    || !!globalThis.pbpNativeBookmarks?.hasDraft() || !!globalThis.pbpNativeBookmarks?.changes();
}

function pbpRebasePopupTags(serverTags, submittedTags, liveTags) {
  if (Array.isArray(serverTags)) {
    const baseline = Array.isArray(submittedTags) ? submittedTags : [];
    const current = Array.isArray(liveTags) ? liveTags : [];
    const unchanged = baseline.length === current.length && baseline.every((tag,index)=>tag===current[index]);
    const controlled = new Set([...baseline,...current].map(tag=>pbpTagTwinKey(tag)));
    return [...new Set([...(unchanged ? serverTags : serverTags.filter(tag=>!controlled.has(pbpTagTwinKey(tag)))),...current])];
  }
  const baseline = Array.isArray(submittedTags) ? submittedTags : [];
  const current = Array.isArray(liveTags) ? liveTags : [];
  const unchanged = baseline.length === current.length && baseline.every((tag, index) => tag === current[index]);
  if (unchanged) return unionTags(serverTags, current.join(" ")).split(/\s+/).filter(Boolean);

  const controlled = new Set([...baseline, ...current].map((tag) => pbpTagTwinKey(tag)));
  const serverOnly = String(serverTags || "").split(/\s+/).filter((tag) => tag && !controlled.has(pbpTagTwinKey(tag)));
  return unionTags(serverOnly.join(" "), current.join(" ")).split(/\s+/).filter(Boolean);
}

// Wayback per-save toggle: defaults to the auto-decision and tracks the private
// checkbox until the user manually overrides it (then it sticks).
let _archiveUserTouched = false;
// waybackArchiveEnabled rides Chrome Sync, but the web.archive.org host grant is
// per device -- and pbpWaybackArchive (wayback.js) drops the archive at its own
// permissions gate, leaving a permDenied row only the options archive log shows.
// Mirror that gate here so neither the checkbox nor the "archive requested"
// indicator can promise an archive that never leaves this device. Probe only:
// automatic paths must never call permissions.request (AGENTS.md host rule).
let _waybackHostGranted = false;
async function refreshWaybackHostPermission() {
  try {
    _waybackHostGranted = (await chrome.permissions.contains({ origins: ["https://web.archive.org/*"] })) === true;
  } catch (e) {
    console.warn("wayback permission probe failed:", e && e.name, e && e.message);
    _waybackHostGranted = false;
  }
  return _waybackHostGranted;
}
// Only Pinboard has a Private box and Alt+P. Keep the language key in sync.
function pbpPopupServiceHints() {
  const service = pbpBookmarkServiceId(settings);
  const hint = $id("bottom-kb-hint");
  if (hint) {
    const key = service === "karakeep" || service === "linkding" ? "kbdAltCheckHintSelfHosted" : "kbdAltCheckHint";
    hint.setAttribute("data-i18n", key);
    hint.setAttribute("data-i18n-title", key);
    hint.textContent = t(key);
    hint.title = t(key);
  }
}

function pbpPopupBookmarkViews(connection, unreadLink) {
  const links = document.querySelector(".quick-links");
  const {account} = connection;
  links.replaceChildren();
  for (const [view, key] of [["all","qlAll"], ["unread","qlUnread"], ["favourites","qlFavourites"],
    ["archive","qlArchive"], ["lists","qlLists"], ["shared","qlShared"]]) {
    const url = pbpBookmarkViewUrl(connection, view);
    if (!url) continue;
    if (links.childElementCount) {
      const sep = document.createElement("span");
      sep.className = "ql-sep";
      sep.setAttribute("aria-hidden", "true");
      sep.textContent = "·";
      links.appendChild(sep);
    }
    const link = view === "unread" && unreadLink ? unreadLink : document.createElement("a");
    if (view === "unread") link.id = "unread-link";
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.dataset.i18n = key;
    link.textContent = t(key);
    pbpBindBookmarkOpen(link, active => pbpOpenBookmarkView(account, view, undefined, active));
    links.appendChild(link);
  }
}

// Self-hosted sign-out also drops the access gateway credential. linkding has no
// user ID, so reconnecting makes a new connection; Karakeep's owner includes the
// verified user ID, so the same account keeps its queue and gets no such warning.
function pbpLogoutDetailKey(service) {
  if (service === "karakeep") return "confirmLogoutDetailKarakeep";
  if (service === "linkding") return "confirmLogoutDetailLinkding";
  return "confirmLogoutDetail";
}
function pbpPopupBookmarkPrivacy() {
  const service = pbpBookmarkServiceId(settings);
  $id("private-check").closest("label").hidden = service !== "pinboard";
  $id("share-check").closest("label").hidden = service !== "linkding" || !pbpBookmarkConnection(settings).sharingEnabled;
  if (service !== "pinboard") $id("private-check").checked = true;
  $id("share-check").checked = false;
  _linkdingSharedExplicit = false;
}
// linkding writes the AI summary into the Description, so its button, hint and
// the regenerate/remove group showSummaryActions hangs off the button's parent
// sit under that field instead of under Notes. Pinboard and Karakeep keep them
// in the Notes bar. Moving the nodes (never cloning) keeps ids, listeners and
// the shortcut wiring intact.
function pbpPopupPlaceSummaryControls(linkding) {
  const btn = $id("ai-summary-btn");
  const notesBar = $id("desc-char-count")?.parentElement;
  const field = $id("linkding-description-row")?.querySelector(".field");
  if (!btn || !notesBar || !field) return;
  let target = notesBar;
  if (linkding) {
    target = $id("linkding-summary-bar");
    if (!target) {
      target = document.createElement("div");
      target.id = "linkding-summary-bar";
      target.className = "notes-bar";
      field.appendChild(target);
    }
  }
  const from = btn.parentElement;
  if (from === target) return;
  for (const node of [$id("ai-summary-hint"), btn, from.querySelector(".cache-hint-wrap")]) if (node) target.appendChild(node);
  $id("linkding-summary-bar")?.toggleAttribute("hidden", !linkding);
}
function pbpPopupPrefillDescription() {
  const linkding = pbpBookmarkServiceId(settings) === "linkding";
  // The label column follows the row (popup-theme-early.js keeps the mirror).
  if (typeof pbpPopupApplyBookmarkService === "function") pbpPopupApplyBookmarkService(pbpBookmarkServiceId(settings));
  const row = $id("linkding-description-row");
  row.hidden = !linkding;
  row.classList.toggle("hidden", !linkding);
  if (typeof pbpPopupPlaceSummaryControls === "function") pbpPopupPlaceSummaryControls(linkding);
  if (linkding && shouldUpdateField("linkding-description-input")) pbpPopupFillPageDescription();
  let notes = "";
  if (pageInfo.selectedText) {
    notes = settings.optBlockquote ? pbpFormatQuote(pageInfo.selectedText, pbpBookmarkServiceId(settings)) : pageInfo.selectedText;
  } else if (!linkding && settings.optAutoDescription !== false) { notes = pbpNotesDescription(pageInfo); }
  if (settings.optIncludeReferrer && pageInfo.referrer) { notes += (notes ? "\n\n" : "") + `via: ${pageInfo.referrer}`; }
  if (shouldUpdateField("description-input") && pbpPopupFormHoldsPage(pageInfo.url)) $id("description-input").value = notes;
}
// The opened page's title and notes describe that page, not another address
// the form holds: a restored draft of a recent bookmark, a typed URL. For that
// address the bookmark lookup fills them in, or they keep what the form (or
// the restored draft row) already holds.
function pbpPopupFormHoldsPage(pageUrl) {
  if (!_popupDraftUserUrl) return true;
  // The same-page check is popup-ai.js's; where it is not loaded the popup
  // cannot tell, which counts as another page.
  return typeof pbpPopupFormHoldsOpenedPage === "function" && pbpPopupFormHoldsOpenedPage(pageUrl);
}
function pbpPopupPrefillTitle(title, pageUrl) {
  if (shouldUpdateField("title-input") && pbpPopupFormHoldsPage(pageUrl)) $id("title-input").value = title || "";
}
// The Description box for the address the form holds. The meta description
// describes the page the popup opened on, not whatever URL the form holds (a
// restored draft of a recent bookmark, a typed URL). For another URL the lookup
// fills in the stored Description, and a create leaves it to linkding, which
// reads that URL itself.
function pbpPopupFillPageDescription() {
  const auto = settings.optAutoDescription !== false;
  // With the browser's page information turned off, the Description waits
  // for the page as linkding read it (pbpPopupApplyServerMetadata).
  const browser = settings.linkdingBrowserMetadata !== false;
  // The same-page check is popup-ai.js's (pbpPopupFormHoldsOpenedPage); where
  // it is not loaded the popup cannot tell, which counts as another page.
  const ownPage = typeof pbpPopupFormHoldsOpenedPage === "function" && pbpPopupFormHoldsOpenedPage();
  const input = $id("linkding-description-input");
  // A page that could not be read (or a PDF) has no known description of its
  // own, and nothing has read another URL: an empty box is known only with
  // auto-fill off.
  const readable = pbpPageInfoReadable(pageInfo);
  input.value = auto && browser && ownPage && readable ? pbpBookmarkDescriptionLine(pbpNotesDescription(pageInfo)) : "";
  _linkdingDescriptionKnown = !auto || (browser && ownPage && readable);
  _linkdingDescriptionPending = false;
  _linkdingPageDescription = input.value;
  pbpPopupRenderDescriptionHint();
}
// The address can change after the popup opened (typed, pasted, put back by
// Undo). For as long as the box holds only what the page put there it follows
// that address: another page takes the text out and leaves the Description to
// linkding, the opened page's own address brings it back. Nothing else is
// touched: text the user, an AI summary or a restored draft wrote (pending), and
// the Description a lookup filled in or a form reset for a recent bookmark
// (_linkdingPageDescription is null then, as it is for every other service).
function pbpPopupSyncPageDescription() {
  if (_linkdingPageDescription === null || _linkdingDescriptionPending
      || $id("linkding-description-input").value !== _linkdingPageDescription) return;
  pbpPopupFillPageDescription();
}
function recomputeArchiveCheck() {
  if (_archiveUserTouched) return;
  const el = $id("archive-check");
  if (!el) return;
  el.checked = _waybackHostGranted && pbpWaybackShouldArchive({
    enabled: settings.waybackArchiveEnabled === true,
    skipPrivate: settings.waybackSkipPrivate !== false,
    isPrivate: pbpBookmarkServiceId(settings) === "linkding" ? !$id("share-check").checked : $id("private-check").checked,
    force: false,
    override: undefined,
  });
  if (typeof pbpRememberPopupDraft === "function") pbpRememberPopupDraft();
}

function shouldUpdateField(fieldId) {
  // Don't overwrite a field the user has already typed into / toggled.
  // (Dirty flag is the precise signal; we deliberately do NOT also guard on
  // activeElement — a field can be focused without the user having typed
  // into it yet, and a focused-but-unedited field should still receive the
  // saved value.)
  return !fieldDirtyFlags[fieldId];
}

function invalidateBookmarkLookup() {
  bookmarkLookup = {
    status: "idle",
    url: "",
    generation: bookmarkLookup.generation + 1,
    promise: null,
    formLoaded: false,
  };
  existingBookmark = null;
  globalThis.pbpNativeBookmarks?.reset();
  if (typeof settings === "object" && pbpBookmarkServiceId(settings) === "linkding" && settings.optShowSuggestTags) {
    pbpPopupRuleTags([]);
  }
  // The #fragment hint belongs to the lookup it came from.
  if (typeof pbpDismissFragmentMatch === "function") pbpDismissFragmentMatch();
  const banner = $id("existing-banner");
  if (banner) {
    (banner.querySelector?.("#existing-info") || banner).textContent = "";
    banner.classList.add("hidden");
  }
  try { localStorage.removeItem("pp-last-tab"); } catch (_) { /* swallow-ok: localStorage unavailable */ }
  const deleteBtn = $id("delete-btn");
  if (deleteBtn) {
    // The confirm popover is a body child now, not a descendant of the
    // button, so dropping it needs the helper that owns it (and that also
    // detaches its Escape/pointerdown listeners -- a bare .remove() would
    // leave those bound to a detached node). Passing the anchor keeps this
    // to the Delete button's OWN popover: the old code could only ever
    // remove a child of that button, and only one confirm is open at a time,
    // so an unguarded call would close an unrelated one (offline-queue clear,
    // recent-bookmark delete, logout) whenever the URL field changed.
    pbpDismissActiveConfirm(deleteBtn);
    deleteBtn.disabled = false;
    deleteBtn.classList.remove("loading");
    deleteBtn.setAttribute("data-i18n","delete");
    deleteBtn.textContent = t("delete");
    deleteBtn.classList.add("hidden");
  }
  const submitBtn = $id("submit-btn");
  if (submitBtn && !submitBtn.classList.contains("loading") && !submitBtn.classList.contains("saved-success") && !submitBtn.classList.contains("save-error")) {
    submitBtn.setAttribute("data-i18n","submit");
    submitBtn.textContent = t("submit");
  }
}

// What every reader handoff carries about the bookmark beside the page:
// bookmarkUrl, the address the toolbar icon and this popup look the bookmark
// up under (pbpBookmarkLookupUrl of the tab's address, the icon's rule), the
// source tab's incognito state (the private default follows it), and the
// form's Read Later box and, outside linkding, its Private box. A linkding
// bookmark the reader creates starts unshared whatever the Share box says
// (user decision 2026-11-01), so a linkding handoff carries no privacy choice.
function pbpPopupReaderHandoff(pageUrl, tab) {
  const linkding = pbpBookmarkServiceId(settings) === "linkding";
  return {
    bookmarkUrl: pbpBookmarkLookupUrl(pageUrl, _loadUrlCleanSettings()),
    sourceIncognito: tab?.incognito === true,
    flags: {
      ...(linkding ? {} : { private: $id("private-check")?.checked === true }),
      toread: $id("readlater-check")?.checked === true,
    },
  };
}

// The popup's own AI summary block in the notes it hands the reader, when it
// can vouch for one (pbpAiSummaryOwnershipSnapshot): it rides in the preview
// slot's bookmarkDraft beside exactly those notes, and the worker records it
// only when a reader save creates the bookmark with them. null ("none of
// mine") and undefined ("cannot tell") both travel as nothing.
function pbpPopupHandoffSummaryRange(notes) {
  const range = typeof pbpAiSummaryOwnershipSnapshot === "function" ? pbpAiSummaryOwnershipSnapshot(notes) : undefined;
  return range ? { start: range.start, end: range.end } : undefined;
}

let acIndex = -1;
let settings = {};
// Active tab resolved once at DOMContentLoaded and reused everywhere (a popup
// closes on focus loss, so the active tab cannot change while it is open).
let _activeTabAtOpen = null;

// A browser-session draft is scoped to the tab URL, separately from an edited
// bookmark URL. Dispatch edits immediately; the SW owns the storage write so
// closing this short-lived document does not cancel queued work.
let _popupDraftContext = null;
// Whether the Description box holds a value the popup can vouch for: the
// page's meta description or the fact it has none (for the opened page itself,
// not for another URL in the form), an AI summary, the user's edit, a restored
// draft, the stored bookmark, or "" with auto-fill off. It starts false: until
// the page is read or the bookmark looked up, the empty box is not known to be
// empty, and an edit drafted in that window must not save it as "". It stays
// false when the page could not be read and nothing filled the box; a save then
// leaves the Description out, and linkding fills it in itself.
let _linkdingDescriptionKnown = false;
// Whether the Description box holds a value the user or an AI summary wrote
// that no save has delivered yet. Only that value belongs in the draft: one the
// page or the stored bookmark filled in is read again on the next open, so a
// Description changed elsewhere meanwhile is shown there, not overwritten with
// the line this popup loaded.
let _linkdingDescriptionPending = false;
// What the page-based prefill last put in the Description box while the box
// still holds only that: the opened page's meta description, or "" for another
// address. It lets the box follow the address edited afterwards
// (pbpPopupSyncPageDescription). null before the prefill ran and once anything
// else owns the box: the stored bookmark, a form reset for a recent bookmark.
let _linkdingPageDescription = null;
// Only an actual visible Share change (or its owner-scoped draft) sets this.
let _linkdingSharedExplicit = false;
let _linkdingSharedRevision = 0;
let _popupDraftRevision = 0;
let _popupDraftWriteRevision = 0;
let _popupDraftUserUrl = false;
// How the draft's address came to differ from the opened page: "typed" (edited
// by hand in this form) or "recent" (a recent bookmark opened for editing);
// null while the form holds the page's own address. It is stored with the
// draft: a typed address leaves the title as the page's (see initPopupDraft),
// a recent bookmark's title belongs to that bookmark.
let _popupDraftUrlSource = null;
let _popupDraftRestored = false;
let _popupDraftEdited = false;
let _popupDraftLastSnapshot = "";
const _popupDraftChangedFields = new Set();
// The draft fields a restored draft says earlier opens changed; null for a
// draft that predates the list, which counts every field as changed. Each
// write carries these plus this open's changes, so the list only grows until
// a save or a discard; the fields outside it stay with the page and the
// bookmark lookup instead of a frozen copy (A02 P29).
let _popupDraftRestoredFields = new Set();
// The AI paragraph a restored linkding Description ended with when it was
// drafted ("" when none). Only that paragraph's text is drafted, never the
// box before the first summary; popup-ai.js claims the paragraph back while
// the box still ends with it, the AI cache having expired or not.
let _popupDraftSummaryAi = "";
// The self-hosted bookmark a restored draft's edits were made on: {url,
// version, tags} (version: pbpBookmarkVersion; tags: its tag list, which the
// drafted tag changes are made on), each undefined for a draft that does not
// say. It stands for this form's loaded state until an update is checked
// against the server, which then shows the bookmark as it is now.
let _popupDraftBase = null;
// What an update from this form is checked against: the bookmark as the form
// loaded it (user decision 2026-11-02). undefined when that is not known,
// which the worker never takes as a match.
function pbpPopupExpectedVersion(url) {
  if (_popupDraftBase && _popupDraftBase.url === url) return _popupDraftBase.version;
  return existingBookmark && bookmarkLookup.url === url && typeof existingBookmark.version === "string"
    ? existingBookmark.version : undefined;
}
// The tag list this form's tag changes are made on: the restored draft's
// bookmark's, or the one the lookup loaded; null when not known.
function pbpPopupLoadedTagNames(url) {
  if (_popupDraftBase && _popupDraftBase.url === url) return Array.isArray(_popupDraftBase.tags) ? _popupDraftBase.tags.slice() : null;
  return existingBookmark && bookmarkLookup.url === url && Array.isArray(existingBookmark.tagNames)
    ? existingBookmark.tagNames.slice() : null;
}
// After a stop: one sentence per edited text field whose text differs from
// the server's now ("" when none), for the status line.
function pbpPopupServerFieldNotes(dirty, loaded) {
  const fields = [["title-input", "labelTitle", existingBookmark.description],
    ["description-input", "labelNotes", existingBookmark.extended],
    ...(pbpBookmarkServiceId(settings) === "linkding" && typeof existingBookmark.summary === "string"
      ? [["linkding-description-input", "labelDescription", pbpBookmarkDescriptionText(existingBookmark.summary)]] : [])];
  return fields.filter(([id, , server]) => dirty[id] === true && typeof server === "string" && $id(id).value !== server
      && (!loaded || loaded[id] === undefined || loaded[id] !== server))
    .map(([, label, server]) => pbpBookmarkServerFieldNote(t, t(label), server)).join(" ");
}
// Whether the form holds a restored draft of a recent bookmark at `url`.
function pbpPopupDraftOfDeletedRecent(url) {
  return _popupDraftRestored && _popupDraftUrlSource === "recent" && !!_popupDraftBase && _popupDraftBase.url === url;
}
function pbpPopupDraftRestoredField(key) {
  return _popupDraftRestored && (_popupDraftRestoredFields === null || _popupDraftRestoredFields.has(key));
}
function pbpPopupDraftSnapshot({includeChoices = true} = {}) {
  const baseVersion = typeof pbpPopupExpectedVersion === "function" ? pbpPopupExpectedVersion($id("url-input").value.trim()) : undefined;
  const baseTags = baseVersion !== undefined && typeof pbpPopupLoadedTagNames === "function" ? pbpPopupLoadedTagNames($id("url-input").value.trim()) : null;
  const organize = includeChoices && globalThis.pbpNativeBookmarks?.draftChanges($id("url-input").value.trim());
  const changed = _popupDraftRestoredFields === null ? null
    : [...new Set([..._popupDraftRestoredFields, ..._popupDraftChangedFields, ...(_tagsUserTouched ? ["tags"] : [])])].sort();
  if (changed && organize) { changed.push("organize"); changed.sort(); }
  // The Description's AI paragraph, beside the Description it is part of.
  const summaryAi = typeof pbpAiLinkdingSummaryText === "function" ? pbpAiLinkdingSummaryText() : "";
  return { url: $id("url-input").value, title: $id("title-input").value,
    notes: $id("description-input").value,
    ...(pbpBookmarkServiceId(settings) === "linkding" ? { ...(_linkdingDescriptionPending ? { summary: $id("linkding-description-input").value, ...(summaryAi ? { summaryAi } : {}) } : {}), sharedExplicit: _linkdingSharedExplicit } : {}), tags: currentTags.slice(), tagInput: $id("tags-input").value,
    private: $id("private-check").checked, toread: $id("readlater-check").checked,
    archive: $id("archive-check").checked, archiveTouched: _archiveUserTouched, ...(changed ? { changed } : {}),
    ...(_popupDraftUrlSource ? { urlSource: _popupDraftUrlSource } : {}),
    ...(organize ? { organize } : {}), ...(baseVersion !== undefined ? { baseVersion } : {}), ...(baseTags ? { baseTags } : {}) };
}
// A draft write is needed when the user's edits change, or the loaded state
// they were made on does (the lookup answered after the first keystroke).
function pbpPopupDraftKey(d) {
  return pbpPopupDraftEdits(d) + "\n" + (d.baseVersion ?? "");
}
// What a draft holds of the user's: the changed fields and their values (the
// worker's clear compares the same shape). The rest of a snapshot is the form
// as the page and the lookup filled it, so refilling those fields neither
// writes the draft nor renews its 24-hour lifetime. A legacy draft without a
// change list is all the user's.
function pbpPopupDraftEdits(d) {
  return JSON.stringify(d.changed ? [d.changed, d.changed.map((k) => d[k])] : d);
}
// Text in the box is always the user's to send; an empty box only once known.
function pbpPopupDescriptionKnown() {
  return _linkdingDescriptionKnown || pbpBookmarkDescriptionLine($id("linkding-description-input")?.value) !== "";
}
function pbpRememberPopupDraft({reconcileChoices = false} = {}) {
  if (!_popupDraftContext) return;
  // A restored star/list change may now match the server, be undone, or
  // target a replaced bookmark. Retire it even if the form is otherwise clean.
  if (!reconcileChoices && !pbpPopupFormIsDirty() && !$id("tags-input").value) return;
  if (_tagsUserTouched) _popupDraftChangedFields.add("tags");
  const draft = pbpPopupDraftSnapshot();
  const snapshot = pbpPopupDraftKey(draft);
  if (snapshot === _popupDraftLastSnapshot) return;
  _popupDraftLastSnapshot = snapshot;
  _popupDraftEdited = true;
  _popupDraftRevision++;
  const revision = ++_popupDraftWriteRevision;
  const context = _popupDraftContext;
  chrome.runtime.sendMessage({ type: "PBP_POPUP_DRAFT", ...context,
    action: "write", draft, ...(!context.ready ? { fields: [..._popupDraftChangedFields] } : {}) }).then((result) => {
    if (context !== _popupDraftContext || revision !== _popupDraftWriteRevision) return;
    // Losing the draft loses the user's text: the card stays until a later
    // write keeps the draft again, a save, or a dismiss.
    if (result?.ok) { if (typeof pbpDismissRemedyStatus === "function") pbpDismissRemedyStatus("popupDraftFailed"); return; }
    _popupDraftLastSnapshot = "";
    showStatus("status-msg", t("popupDraftFailed"), "error", { remedy: true, key: "popupDraftFailed" });
  }).catch((e) => {
    console.warn("[popup-draft] dispatch failed:", e && e.name, e && e.message);
    if (context === _popupDraftContext && revision === _popupDraftWriteRevision) {
      _popupDraftLastSnapshot = "";
      showStatus("status-msg", t("popupDraftFailed"), "error", { remedy: true, key: "popupDraftFailed" });
    }
  });
}
async function pbpDiscardPopupDraft(allOwner = false, {keepStaged = false} = {}) {
  if (!_popupDraftContext) return true;
  const context = _popupDraftContext;
  // Cancel owns the old context immediately. A late AI/prefill completion
  // must not queue a new write behind the clear that is in progress.
  _popupDraftContext = null;
  _popupDraftWriteRevision++;
  const result = await chrome.runtime.sendMessage({ type: "PBP_POPUP_DRAFT", ...context,
    action: allOwner ? "clearOwner" : "clear" }).catch((e) => {
    console.warn("[popup-draft] clear failed:", e && e.name, e && e.message);
  });
  if (!result?.ok) {
    if (!_popupDraftContext) _popupDraftContext = context;
    showStatus("status-msg", t("popupDraftDiscardFailed"), "error", { remedy: true, key: "popupDraftDiscardFailed" });
    return false;
  }
  if (typeof pbpDismissRemedyStatus === "function") pbpDismissRemedyStatus("popupDraftDiscardFailed");
  _popupDraftLastSnapshot = "";
  if (!keepStaged) globalThis.pbpNativeBookmarks?.stageDraft();
  return true;
}
function pbpShowDraftStatus(message) {
  showStatus("status-msg", message, "info");
  if (!_popupDraftRestored) return;
  // A restored draft used to be a one-way door: starting over meant
  // clearing every field by hand (critique 2026-10-21). Discarding clears
  // the stored draft, then reopens the form from the page as on a first
  // open -- the same init path, not a hand-rolled reset.
  const statusEl = $id("status-msg");
  if (statusEl?.appendChild) {
    const discard = document.createElement("button");
    discard.type = "button";
    discard.className = "action-link";
    discard.textContent = t("popupDraftDiscard");
    discard.addEventListener("click", async () => {
      discard.disabled = true;
      if (await pbpDiscardPopupDraft()) window.location.reload();
      else discard.disabled = false;
    });
    statusEl.append(" · ", discard);
  }
}
function pbpPopupDraftFieldEdited(id) {
  if (id === "share-check") {
    const share = $id(id);
    if (pbpBookmarkServiceId(settings) !== "linkding" || !pbpBookmarkConnection(settings).sharingEnabled
        || share.disabled || share.closest("label")?.hidden) return;
    // Repeated input/change notifications do not create a choice. A toggle
    // back to the initial value is still the user's explicit final choice.
    if ($id("private-check").checked !== !share.checked) {
      _linkdingSharedExplicit = true;
      _linkdingSharedRevision++;
      _popupDraftChangedFields.add("sharedExplicit");
    }
  }
  _popupDraftRevision++;
  _popupDraftEdited = true;
  // The shared UI is the inverse view of the existing private draft field.
  if (id === "share-check") {
    $id("private-check").checked = !$id("share-check").checked;
    fieldDirtyFlags["private-check"] = true;
  }
  if (id in fieldDirtyFlags) fieldDirtyFlags[id] = true;
  if (id === "url-input") { globalThis.pbpNativeBookmarks?.stageDraft(); _popupDraftUserUrl = true; if (_popupDraftUrlSource !== "recent") _popupDraftUrlSource = "typed"; }
  if (id === "archive-check") _archiveUserTouched = true;
  if (id === "linkding-description-input") { _linkdingDescriptionKnown = true; _linkdingDescriptionPending = true; pbpPopupRenderDescriptionHint(); }
  const key = { "url-input": "url", "title-input": "title", "description-input": "notes", "linkding-description-input": "summary", "tags-input": "tagInput",
    "private-check": "private", "share-check": "private", "readlater-check": "toread", "archive-check": "archive" }[id];
  _popupDraftChangedFields.add(key);
  if (id === "archive-check") _popupDraftChangedFields.add("archiveTouched");
  pbpRememberPopupDraft();
}
function setupPopupDraftTracking() {
  for (const id of ["url-input", "title-input", "description-input", "linkding-description-input", "tags-input", "private-check", "share-check", "readlater-check", "archive-check"]) {
    const mark = () => pbpPopupDraftFieldEdited(id);
    $id(id).addEventListener("input", mark);
    $id(id).addEventListener("change", mark);
  }
  // A late list lookup can reconcile choices without a user edit. A real
  // toggle must count even while clearing a draft has detached the writer.
  $id("native-bookmark").addEventListener("change", () => { _popupDraftRevision++; });
  $id("tags-input").addEventListener("keydown", pbpPopupHoldEarlyTagKey);
}
// The form stays readonly until initPopupDraft knows the account, but
// #tags-input is autofocused from the first frame: on a cold open, keys typed
// in that window were silently dropped (critique 2026-10-19). Hold printable
// keys while readonly and replay them on unlock, as a real input event -- so
// they count as the user's edit and a restored draft does not overwrite them.
let _popupEarlyTagKeys = "";
function pbpPopupHoldEarlyTagKey(e) {
  if (!e.currentTarget.readOnly || e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.ctrlKey || e.metaKey || e.altKey
      || typeof e.key !== "string" || e.key.length !== 1) return;
  _popupEarlyTagKeys += e.key;
  e.preventDefault();
}
function pbpPopupReplayEarlyTagKeys() {
  if (!_popupEarlyTagKeys) return;
  const input = $id("tags-input");
  input.value += _popupEarlyTagKeys;
  _popupEarlyTagKeys = "";
  input.dispatchEvent(new Event("input", { bubbles: true }));
}
function pbpPopupHasWebUrl(value) {
  try { const u = new URL(value); return /^https?:$/.test(u.protocol) && !u.username && !u.password; }
  catch (_) { /* swallow-ok: non-URL value rejected */ return false; }
}
async function initPopupDraft(account, tab) {
  if (!account || !tab?.url || !/^https?:\/\//.test(tab.url)) return;
  const context = { account, pageUrl: tab.url, incognito: tab.incognito === true, ready: false };
  _popupDraftContext = context;
  _popupDraftLastSnapshot = "";
  const revision = _popupDraftRevision;
  // The worker answers draft requests in the order they arrive. Ask for the
  // stored draft before any edit made so far is written: the other way round,
  // the read returned the popup's own fresh edit as a "restored" draft.
  const reading = (async () => chrome.runtime.sendMessage({ type: "PBP_POPUP_DRAFT", ...context, action: "read" }))();
  for (const id of ["url-input", "title-input", "description-input", "linkding-description-input", "tags-input", "private-check", "share-check", "readlater-check", "archive-check"]) {
    const el = $id(id);
    if (id.endsWith("check")) el.disabled = false; else el.readOnly = false;
  }
  pbpPopupReplayEarlyTagKeys();
  if (_popupDraftChangedFields.size) pbpRememberPopupDraft();
  try {
    const result = await reading;
    const auth = await pbpReadBookmarkConnection();
    if (_popupDraftContext !== context || (result?.ok && result.account !== account)
        || auth.account !== account) return;
    if (!result?.ok) {
      showStatus("status-msg", t("popupDraftRestoreFailed"), "error");
      return;
    }
    // A draft whose change list is empty has nothing of the user's to restore.
    if (result?.ok && result.draft && (!Array.isArray(result.draft.changed) || result.draft.changed.length)) {
      const d = result.draft;
      const restored = Array.isArray(d.changed) ? new Set(d.changed) : null;
      const drafted = (key) => restored === null || restored.has(key);
      // A field this open already changed keeps the value typed here.
      const take = (key) => drafted(key) && !_popupDraftChangedFields.has(key);
      const keys = { "url-input": "url", "title-input": "title", "description-input": "notes", "linkding-description-input": "summary", "tags-input": "tagInput",
        "private-check": "private", "readlater-check": "toread", "archive-check": "archive" };
      for (const [id, key] of Object.entries(keys)) {
        if (take(key) && d[key] !== undefined) {
          const value = key === "summary" ? pbpBookmarkDescriptionText(d[key]) : d[key];
          $id(id)[id.endsWith("check") ? "checked" : "value"] = value;
        }
      }
      if (pbpBookmarkServiceId(settings) === "linkding" && !pbpBookmarkConnection(settings).sharingEnabled) $id("private-check").checked = true;
      $id("share-check").checked = !$id("private-check").checked;
      if (take("archiveTouched")) _archiveUserTouched = d.archiveTouched;
      // Only a written Description was drafted; it is still waiting to be saved.
      const draftedSummary = typeof d.summary === "string" && drafted("summary");
      if (draftedSummary) { _linkdingDescriptionKnown = true; _linkdingDescriptionPending = true; pbpPopupRenderDescriptionHint(); }
      _popupDraftSummaryAi = draftedSummary && take("summary") && typeof d.summaryAi === "string" ? d.summaryAi : "";
      if (_popupDraftSummaryAi && settings.optShowAiSummary !== false && typeof _aiRestoreLinkdingSummary === "function") _aiRestoreLinkdingSummary(null);
      if (take("sharedExplicit")) _linkdingSharedExplicit = pbpBookmarkServiceId(settings) === "linkding" && pbpBookmarkConnection(settings).sharingEnabled && d.sharedExplicit === true;
      if (drafted("url")) {
        _popupDraftUserUrl = true;
        if (!_popupDraftChangedFields.has("url")) _popupDraftUrlSource = d.urlSource === "typed" || d.urlSource === "recent" ? d.urlSource : null;
        // The tab filled the title before the draft brought another address
        // back, and the page prefills skip such a form. The row's title and
        // notes are what the form held for that address when it was drafted:
        // a recent bookmark's own, or the opened page's for an address edited
        // by hand. They go back unmarked, so a found lookup still replaces
        // them and a missing one leaves them instead of an empty form.
        // An address typed by hand keeps the page's title the user never
        // edited: the row's title is the one the page had when it was drafted,
        // and the tab (already in the box) has the current one.
        for (const [id, key] of [["title-input", "title"], ["description-input", "notes"]]) {
          if (key === "title" && d.urlSource === "typed") {
            if (!drafted(key) && !$id(id).value && _activeTabAtOpen?.title) $id(id).value = _activeTabAtOpen.title;
            continue;
          }
          if (!drafted(key) && !_popupDraftChangedFields.has(key) && !pbpPopupFormHoldsPage(context.pageUrl)) $id(id).value = d[key];
        }
      }
      _popupDraftRestored = true;
      // Native choices only count while there is still an actual delta.
      if (take("organize") && !_popupDraftChangedFields.has("url")) {
        globalThis.pbpNativeBookmarks?.stageDraft(account,d.url,d.organize);
      }
      restored?.delete("organize");
      _popupDraftRestoredFields = restored;
      // The restored edits were made on the bookmark as that open loaded it,
      // not on what this open's lookup shows (A01).
      _popupDraftBase = { url: String(d.url || "").trim(), version: typeof d.baseVersion === "string" ? d.baseVersion : undefined,
        tags: Array.isArray(d.baseTags) ? d.baseTags.slice() : undefined };
      // Only the drafted fields count as edited; the rest still take the
      // page's values and the bookmark lookup's.
      for (const id of Object.keys(fieldDirtyFlags)) {
        fieldDirtyFlags[id] = fieldDirtyFlags[id] || (id === "linkding-description-input" ? draftedSummary : drafted(keys[id]));
      }
      if (drafted("tags")) {
        _tagsUserTouched = true;
        if (!_popupDraftChangedFields.has("tags")) currentTags = d.tags.slice();
      }
      // Rendering a restored form does not refresh its expiry timestamp.
      if (revision === _popupDraftRevision) _popupDraftLastSnapshot = pbpPopupDraftKey(pbpPopupDraftSnapshot());
      context.ready = true;
      renderTags();
      pbpShowDraftStatus(t("popupDraftRestored"));
    }
    context.ready = true;
    if (revision !== _popupDraftRevision) pbpRememberPopupDraft();
  } catch (e) {
    console.warn("[popup-draft] restore failed:", e && e.name, e && e.message);
    showStatus("status-msg", t("popupDraftRestoreFailed"), "error");
    pbpRememberPopupDraft();
  }
}
// Popup draft UI end

async function resetPinboardSession(expectedToken) {
  try {
    const result = await chrome.runtime.sendMessage({ type: "PBP_RESET_PINBOARD_AUTH", expectedToken });
    if (!result?.ok) return false;
  } catch (e) {
    console.warn("[pinboard-auth] reset dispatch failed:", e && e.name, e && e.message);
    return false;
  }
  settings.pinboardToken = "";
  invalidateBookmarkLookup();
  const recent = $id("recent-bookmarks");
  if (recent) { recent.pbpRecentRequest = null; recent.replaceChildren(); recent.classList.add("hidden"); }
  // The reload destroys every status surface, so leave a one-shot marker for the
  // login screen to read: a popup that forgets the token with no explanation
  // reads as a bug, and a server-side revocation is exactly what the user needs
  // to know before typing the same token back in.
  try { sessionStorage.setItem("pp-auth-reset", "1"); } catch (_) { /* swallow-ok: sessionStorage unavailable */ }
  window.location.reload();
  return true;
}

// ===================== URL Clean Helpers (B4) =====================

// Everything derived from the address once it is edited after the popup
// opened (typed, pasted, put back by Undo): the bookmark lookup starts over,
// the non-web warning, the AI entry points (popup-ai.js anchors AI to the
// opened page and owns that check), the Description the page put in the box
// (anchored to the opened page the same way), and the character count.
function pbpPopupUrlEdited() {
  $id("url-clean-hint").classList.add("hidden");
  invalidateBookmarkLookup();
  const val = $id("url-input").value.trim();
  const bad = !val || (!val.startsWith("http://") && !val.startsWith("https://"));
  $id("url-warning").classList.toggle("hidden", !bad);
  if (typeof pbpAiSyncUrlEditState === "function") pbpAiSyncUrlEditState();
  pbpPopupSyncPageDescription();
  updateCharCount();
}

// The address and title inputs' listeners, registered once by showMain on a
// page the popup can save.
function setupUrlInput() {
  $id("url-input").addEventListener("input", pbpPopupUrlEdited);
  $id("title-input").addEventListener("input", updateCharCount);
  $id("url-input").addEventListener("paste", async (e) => {
    const settings = await _loadUrlCleanSettings();
    if (!settings.enabled || !settings.onPaste) return;
    const pasted = e.clipboardData?.getData("text") || "";
    if (!pasted) return;
    const { cleaned, removedCount, original } = pbpPopupCleanAddress(pasted, settings);
    if (removedCount > 0) {
      e.preventDefault();
      $id("url-input").value = cleaned;
      // dispatch input event so any input listeners pick up the change
      $id("url-input").dispatchEvent(new Event("input", { bubbles: true }));
      showFeedback({
        variant: "success",
        message: t("urlPasteCleanedN").replace("{n}", removedCount),
        actions: [{
          label: t("undo"),
          onClick: (card) => {
            if ($id("url-input").value === cleaned) {
              $id("url-input").value = original;
              $id("url-input").dispatchEvent(new Event("input", { bubbles: true }));
            }
            card.classList.add("dismissing");
            setTimeout(() => card.remove(), 120);
          }
        }],
        autoHide: 1800,
      });
    }
  });
}

// stripTrackingParams over the stored cleaning settings, for the popup's own
// steps (the prefetch key, the address put in the form, a paste). Settings it
// cannot apply (hand-edited storage, an old backup: customParams not a list)
// must not stop the form from opening or saving: the failure is logged and the
// address stays as it was.
function pbpPopupCleanAddress(url, ucs) {
  try { return stripTrackingParams(url, ucs); }
  catch (e) {
    console.warn("URL cleaning failed:", e && e.name, e && e.message);
    return { cleaned: url, removedCount: 0, original: url };
  }
}

// urlClean is loaded as part of SETTINGS_DEFAULTS — no separate storage hit needed.
// Also fixes a latent bug: the previous direct chrome.storage.sync.get bypassed the
// optSyncEnabled toggle, so users with sync disabled would have read defaults instead
// of their saved values (options.js writes via getSettingsStorage, which respects the toggle).
function _loadUrlCleanSettings() {
  return settings.urlClean || { enabled: true, onPopupOpen: true, onPaste: true, aggressiveMode: false, customParams: [], excludeParams: [] };
}

function _renderCleanHint({ removedCount, original, cleaned }) {
  const hint = $id("url-clean-hint");
  if (!hint) return;
  while (hint.firstChild) hint.removeChild(hint.firstChild);
  if (removedCount <= 0) { hint.classList.add("hidden"); return; }
  hint.classList.remove("hidden");
  const label = document.createElement("span");
  label.textContent = t("urlCleanedN").replace("{n}", removedCount);
  const sep = document.createElement("span");
  sep.textContent = "·";
  const undo = document.createElement("button");
  undo.type = "button";
  undo.className = "url-clean-undo";
  undo.textContent = t("urlShowOriginal");
  undo.addEventListener("click", () => {
    const urlInput = $id("url-input");
    if (hint.classList.contains("hidden") || urlInput.value !== cleaned) return;
    urlInput.value = original;
    urlInput.dispatchEvent(new Event("input", { bubbles: true }));
    hint.classList.add("hidden");
    urlInput.focus();
  });
  hint.appendChild(label); hint.appendChild(sep); hint.appendChild(undo);
}

// Enable decorative transitions (confirm-popover exit in shared.js) only after
// the initial paint — same double-rAF gate as options.js/md-preview.js, so this
// adds zero first-frame cost on the cold-start path.
if (typeof requestAnimationFrame === "function") {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    document.documentElement.classList.add("motion-ready");
  }));
}

document.addEventListener("DOMContentLoaded", async () => {
  // Settings is the longest await on the cold-open path — kick it off first so
  // the tab/session IPCs below overlap it instead of queueing in front of it.
  const settingsPromise = pbpReadSettingsWithSecrets(SETTINGS_DEFAULTS);
  document.querySelectorAll(".btn-ic[data-ic]").forEach(s => { s.innerHTML = PBP_ICONS[s.dataset.ic] || ""; });
  document.addEventListener("pbp:i18n-applied", () => {
    globalThis.pbpNativeBookmarks?.localize();
    if (!existingBookmark || bookmarkLookup.status !== "found") return;
    pbpRenderExistingBanner(bookmarkLookup.url,bookmarkLookup.generation);
  });
  initI18n();
  applyI18n();
  setupSecretToggles();
  setupPopupDraftTracking();

  // B4: validate tab-data mirror against chrome.storage.session._currentTab
  // (set by SW on tab change). If mismatched (tabId or ts > 60s), clear prefill.
  // The two reads are independent — resolve them in parallel. The active tab is
  // resolved ONCE here and reused for the whole popup lifetime: a popup closes
  // on focus loss, so the active tab cannot change while it is open.
  try {
    const [tabResult, sess] = await Promise.all([
      chrome.tabs.query({ active: true, currentWindow: true }),
      chrome.storage.session.get("_currentTab"),
    ]);
    _activeTabAtOpen = (tabResult && tabResult[0]) || null;
    const _currentTab = sess._currentTab;
    const mirrorFresh = _currentTab && _currentTab.ts && (Date.now() - _currentTab.ts < 60000);
    if (!mirrorFresh || !_activeTabAtOpen || _currentTab?.tabId !== _activeTabAtOpen.id) {
      const u = document.getElementById("url-input");
      const ti = document.getElementById("title-input");
      if (u && !_popupDraftUserUrl && !document.activeElement?.isSameNode(u)) u.value = "";
      if (ti && shouldUpdateField("title-input") && !document.activeElement?.isSameNode(ti)) ti.value = "";
    }
  } catch (e) { console.warn("[popup] active tab prefill query failed:", e?.name); }

  settings = await settingsPromise;
  deobfuscateSettings(settings);

  // Apply theme: preset-based data-theme (if enabled); with no preset, dark
  // resolves to the flexoki-dark preset -- the same fallback Options /
  // Library and the reader's own dark palette use (theme model 2026-08-25,
  // batch 2 D6), so the four surfaces share one warm-neutral dark.
  function applyTheme() {
    const prefersDark = settings.optTheme === "dark" ||
      (settings.optTheme === "auto" && window.matchMedia("(prefers-color-scheme: dark)").matches);
    const key = settings.optPopupFollowTheme !== false ? (settings.themePresetKey || "") : "";
    let target = "";
    if (ADAPTIVE_THEME_MAP[key]) {
      const [light, dark] = ADAPTIVE_THEME_MAP[key];
      target = prefersDark ? dark : light;
    } else if (key) {
      target = key;
    } else if (prefersDark) {
      target = "flexoki-dark";
    }
    // Write only on change: theme-early already stamped the mirror's resolve on
    // the common path, and re-stamping (or delete+reset) the attribute forces a
    // full-document style recalc right in the cold-first-paint window.
    const root = document.documentElement;
    if (target) {
      if (root.dataset.theme !== target) root.dataset.theme = target;
    } else if ("theme" in root.dataset) {
      delete root.dataset.theme;
    }
  }
  applyTheme();
  if (settings.optTheme === "auto") {
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", applyTheme);
  }

  if (!pbpBookmarkConnection(settings).account) {
    showLogin();
    $id("login-form").hidden = pbpBookmarkServiceId(settings) !== "pinboard";
    if ($id("login-form").hidden) {
      const chooser = $id("login-service-settings");
      chooser.dataset.i18n = "bookmarkServiceSettings";
      chooser.textContent = t("bookmarkServiceSettings");
    }
  } else showMain(pbpBookmarkConnection(settings).token);
  $id("login-service-settings")?.addEventListener("click", () => pbpOpenOptionsTab("general"));
  chrome.storage.onChanged.addListener((changes, area) => {
    if ((area === "local" || area === "sync") && pbpBookmarkConnectionChanged(changes, pbpBookmarkServiceId(settings))) {
      const reload = () => {
        $id("search-input").onkeydown = null;
        globalThis.pbpNativeBookmarks?.disconnect();
        window.location.reload();
      };
      const active = pbpBookmarkConnection(settings);
      // A synced choice need not be active here. Credentials and actual
      // switches still invalidate the form immediately, even in mixed events.
      if (!pbpBookmarkConnectionChanged({...changes,bookmarkService:undefined},active.service)) {
        pbpReadBookmarkConnection().then(fresh => {
          if (fresh.service !== active.service || fresh.account !== active.account) reload();
        }).catch(error => {
          console.warn("[popup] connection refresh failed:",error?.name);
          reload();
        });
      } else { reload(); return; }
    }
    if ((changes.karakeepReadLaterListId || changes.karakeepReadLaterListOwner)
        && pbpBookmarkServiceId(settings) === "karakeep") {
      const owner = pbpBookmarkConnection(settings).account;
      pbpReadBookmarkConnection().then(fresh => {
        if (owner && fresh.account === owner && pbpBookmarkConnection(settings).account === owner) {
          pbpPopupBookmarkViews(fresh);
        }
      }).catch(error => console.warn("[popup] Read Later link refresh failed:", error?.name));
    }
    if ((area === "local" || area === "sync") &&
        (changes.deepseekApiKey || changes.mistralApiKey || changes.aiContentSource || changes.optSyncEnabled || changes.syncApiKeys) &&
        typeof pbpReadSettingsWithSecrets === "function") {
      const changeGen = ++_popupOcrConfigGen;
      const syncMdBtnIdleLabel = (eng) => {
        const extractMarkdownButton = $id("jina-md-btn");
        if (extractMarkdownButton && !extractMarkdownButton.disabled) {
          setBtnIcon(extractMarkdownButton, "doc", t("jinaMarkdownBtn"));
          extractMarkdownButton.title = eng === "jina"
            ? t("jinaMarkdownTitleJina")
            : (eng === "deepseek" ? t("jinaMarkdownTitleDeepseek") : t("jinaMarkdownTitle"));
        }
      };
      // Synchronously invalidate stale pending host-grant targets AND mark any
      // deleted DeepSeek key stale BEFORE the async secret refresh resolves, so
      // neither a mid-refresh click nor a transient storage error can send a
      // deleted DeepSeek key or re-prompt for DeepSeek permission (Codex R2-2 + R3-2).
      if (changes.deepseekApiKey && (!("newValue" in changes.deepseekApiKey) || !String(changes.deepseekApiKey.newValue || "").trim())) {
        _popupDeepseekKeyStale = true;
        if (settings && typeof settings === "object") {
          const syncSecretArea = (settings.optSyncEnabled && settings.syncApiKeys) ? "sync" : "local";
          if (area === syncSecretArea) settings.deepseekApiKey = "";
        }
        if (typeof PBP_DEEPSEEK_FETCH_ORIGIN_PATTERN === "string" && remoteGrantPattern === PBP_DEEPSEEK_FETCH_ORIGIN_PATTERN) {
          remoteGrantPattern = "";
          syncMdBtnIdleLabel("local");
        }
      }
      if (changes.aiContentSource) {
        const nextSrc = String(changes.aiContentSource.newValue || "");
        if (typeof PBP_DEEPSEEK_FETCH_ORIGIN_PATTERN === "string" && remoteGrantPattern === PBP_DEEPSEEK_FETCH_ORIGIN_PATTERN && nextSrc !== "deepseek") {
          remoteGrantPattern = "";
          syncMdBtnIdleLabel(nextSrc === "jina" ? "jina" : "local");
        }
        if (typeof PBP_JINA_ORIGIN_PATTERN === "string" && remoteGrantPattern === PBP_JINA_ORIGIN_PATTERN && nextSrc !== "jina") {
          remoteGrantPattern = "";
          syncMdBtnIdleLabel(nextSrc === "deepseek" ? "deepseek" : "local");
        }
      }
      const refreshP = pbpReadSettingsWithSecrets({ deepseekApiKey: "", mistralApiKey: "", aiContentSource: settings?.aiContentSource || "local" }).then((ocrCfg) => {
        if (changeGen !== _popupOcrConfigGen) return;
        _popupDeepseekKeyStale = false;
        if (settings && typeof settings === "object") {
          settings.deepseekApiKey = String(ocrCfg?.deepseekApiKey || "");
          settings.mistralApiKey = String(ocrCfg?.mistralApiKey || "");
          if (changes.aiContentSource && typeof ocrCfg?.aiContentSource === "string") {
            settings.aiContentSource = ocrCfg.aiContentSource;
          }
        }
        const nextEng = typeof pbpEffectiveExtractEngine === "function"
          ? pbpEffectiveExtractEngine(settings)
          : pbpNormalizeExtractEngine(settings?.aiContentSource);
        const expectedPattern = (nextEng === "jina" || nextEng === "deepseek") && typeof pbpRemoteExtractOriginPattern === "function"
          ? pbpRemoteExtractOriginPattern(nextEng)
          : "";
        if (remoteGrantPattern && remoteGrantPattern !== expectedPattern) {
          remoteGrantPattern = "";
        }
        if (!remoteGrantPattern) {
          syncMdBtnIdleLabel(nextEng);
        }
        const ocrBtn = $id("ocr-import-btn");
        if (ocrBtn) {
          const ready = typeof pbpOcrConfiguredEngines === "function"
            ? pbpOcrConfiguredEngines(ocrCfg).length > 0
            : Boolean(String(ocrCfg?.deepseekApiKey || "").trim() || String(ocrCfg?.mistralApiKey || "").trim());
          ocrBtn.hidden = !ready;
        }
      }).catch(() => { /* swallow-ok: secret refresh fallback keeps stale guard active */ })
        .finally(() => { if (_popupOcrRefreshPromise === refreshP) _popupOcrRefreshPromise = null; });
      _popupOcrRefreshPromise = refreshP;
    }
  });

  $id("library-link").addEventListener("click", (e) => {
    e.preventDefault();
    pbpOpenExtensionTab("library.html", "vocab");
  });
  $id("options-link").addEventListener("click", (e) => {
    e.preventDefault(); pbpOpenOptionsTab("general");
  });
  $id("ai-configure-btn")?.addEventListener("click", () => pbpOpenOptionsTab("ai"));
  // The login screen hides #main-section, so its header carries its own gear --
  // a distinct id, because $id() memoizes and a duplicate would shadow the one
  // in the main header.
  $id("login-options-link").addEventListener("click", (e) => {
    e.preventDefault(); pbpOpenOptionsTab("general");
  });
  $id("logout-link").addEventListener("click", (e) => {
    e.preventDefault();
    // Anchored confirm popover, matching every other destructive action —
    // window.confirm is a browser-modal that freezes the whole popup.
    const expected = pbpBookmarkConnection(settings);
    showConfirmPopover($id("logout-link"), {
      msg: t("confirmLogout"),
      detail: t(pbpLogoutDetailKey(expected.service)),
      yesText: t("logout"),
      noText: t("cancel"),
      onConfirm: async () => {
        await pbpDiscardPopupDraft(true);
        const result = await pbpBookmarkDisconnect(expected.service, expected);
        if (!result.ok) return;
        settings.pinboardToken = "";
        invalidateBookmarkLookup();
        const recent = $id("recent-bookmarks");
        if (recent) { recent.pbpRecentRequest = null; recent.replaceChildren(); recent.classList.add("hidden"); }
        window.location.reload();
      },
    });
  });
});

// ===================== Login =====================
function showLogin() {
  document.documentElement.dataset.section = "login";
  try { localStorage.removeItem("pp-logged-in"); } catch (_) { /* swallow-ok: localStorage unavailable */ }
  $id("login-section").classList.remove("hidden");
  $id("main-section").classList.add("hidden");
  const qa = document.querySelector(".quick-actions");
  if (qa) qa.classList.add("hidden");
  let authReset = false;
  try {
    authReset = sessionStorage.getItem("pp-auth-reset") === "1";
    if (authReset) sessionStorage.removeItem("pp-auth-reset");
  } catch (_) { /* swallow-ok: sessionStorage unavailable */ }
  if (authReset) showElement("login-error", t("pinboardErrorAuth"));
}
// Semantic form submit covers both the button and Enter in the token field.
// Bound once outside showLogin() to avoid duplicate listeners.
$id("login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const loginBtn = $id("login-btn");
  if (loginBtn.disabled) return;
  loginBtn.disabled = true;
  const token = $id("token-input").value.trim();
  // Same shape rule the options field warns with (shared.js), so a paste that
  // the settings page would flag cannot sail through the login gate.
  if (pbpIsValidTokenFormat(token) !== true) {
    showElement("login-error", t("loginInvalidFormat"));
    loginBtn.disabled = false;
    return;
  }
  try {
    const res = await new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({ type: "test_pinboard_token", token }, (resp) => {
        if (chrome.runtime.lastError) { reject(new Error(chrome.runtime.lastError.message)); return; }
        resolve(resp);
      });
    });
    if (res.ok) {
      // A token Pinboard just accepted is this device's login (shared.js PBP_PINBOARD_VERIFIED_KEY).
      const saved = await persistSettings({ pinboardToken: obfuscateKey(token), ...await pbpPinboardVerifiedPatch(token) });
      // Pinboard already accepted the token: a failed write is local storage,
      // not the network.
      if (!saved.ok) {
        console.warn("[login] token persist failed:", saved.error?.name, saved.error?.message);
        showElement("login-error", t("loginSaveFailed"));
        return;
      }
      settings.pinboardToken = token;
      const recent = $id("recent-bookmarks");
      if (recent) { recent.pbpRecentRequest = null; recent.replaceChildren(); recent.classList.add("hidden"); }
      showMain(token);
    } else showElement("login-error", t(pbpPinboardTestErrorKey(res)));
  } catch (e) {
    console.warn("[login] token check failed:", e?.name, e?.message);
    showElement("login-error", t("networkError"));
  }
  finally { loginBtn.disabled = false; }
});

// ===================== Main =====================
async function showMain(token) {
  document.documentElement.dataset.section = "main";
  try { localStorage.setItem("pp-logged-in", "1"); } catch (_) { /* swallow-ok: localStorage unavailable */ }
  $id("login-section").classList.add("hidden");
  $id("main-section").classList.remove("hidden");
  // #tags-input's HTML autofocus only fires when it is a focusable candidate
  // AT PARSE TIME (see popup.html:62 / popup-theme-early.js). That covers the
  // steady-state reopen where the localStorage mirror already primed
  // data-section="main" before <body> parsed -- but #main-section starts
  // display:none (the .hidden class) whenever the mirror was NOT primed
  // (first-ever popup open, or right after showLogin() removed the mirror),
  // and revealing it here via classList.remove("hidden") does not retroactively
  // retry autofocus. Cover that transition explicitly. The guard is structural,
  // not timing-based: hiding #login-section via classList.add("hidden") does
  // NOT synchronously blur whatever was focused inside it (login-btn from a
  // click, or token-input from Enter) -- Chromium only reverts activeElement to
  // <body> a couple of rendering frames later, well after this line runs. A
  // guard that only checked "nothing is focused yet" would race that and never
  // fire on the login-submit / re-login paths (fix round 2). Checking whether
  // the active element still lives inside the now-visible #main-section instead
  // treats a control left over from the just-hidden login form as "nothing
  // useful is focused" -- and is still a no-op when parse-time autofocus already
  // landed on tags-input, since that IS inside #main-section.
  const mainSection = $id("main-section");
  const activeBeforeReveal = document.activeElement;
  if (!activeBeforeReveal || activeBeforeReveal === document.body || !mainSection.contains(activeBeforeReveal)) {
    $id("tags-input").focus({ preventScroll: true });
  }
  const qa = document.querySelector(".quick-actions");
  if (qa) qa.classList.remove("hidden");
  const service = pbpBookmarkServiceId(settings);
  const username = service === "pinboard" ? token.split(":")[0] : "";
  const sessionAccount = pbpBookmarkConnection(typeof settings === "object" ? settings : {pinboardToken:token}).account;
  const userInfo = $id("user-info");
  userInfo.innerHTML = "";
  const pbLink = document.createElement("a");
  pbLink.href = pbpBookmarkHome(settings);
  pbLink.target = "_blank";
  pbLink.textContent = pbpBookmarkServiceLabel(settings);
  userInfo.appendChild(pbLink);
  if (username) userInfo.appendChild(document.createTextNode(` \u2014 ${username}`));
  const unreadLink = $id("unread-link");
  if (service === "pinboard") {
    if (unreadLink) unreadLink.href = pbpBookmarkHome(settings, true);
  } else {
    pbpPopupBookmarkViews(pbpBookmarkConnection(settings), unreadLink);
  }
  $id("save-tabset-btn").hidden = service !== "pinboard";
  pbpPopupBookmarkPrivacy();
  pbpPopupServiceHints();

  if (!settings.optShowSearch) {
    const searchRow = document.querySelector(".search-row");
    if (searchRow) searchRow.classList.add("hidden");
  }
  if (settings.optShowAiSummary === false) {
    const aiSummaryBtn = $id("ai-summary-btn");
    if (aiSummaryBtn) aiSummaryBtn.classList.add("hidden");
    const aiSummaryHint = $id("ai-summary-hint");
    if (aiSummaryHint) aiSummaryHint.classList.add("hidden");
  }
  if (settings.optShowAiTags === false) {
    const aiTagsBox = $id("ai-suggest-tags");
    const aiTagsRow = aiTagsBox ? aiTagsBox.closest(".row") : null;
    if (aiTagsRow) aiTagsRow.classList.add("hidden");
  }
  const needsAiSetup = !hasAIKey(settings) && (settings.optShowAiTags !== false || settings.optShowAiSummary !== false);
  $id("ai-setup-row")?.classList.toggle("hidden", !needsAiSetup);
  if (!hasAIKey(settings)) {
    $id("ai-suggest-tags")?.closest(".row")?.classList.add("hidden");
    $id("ai-tags-btn")?.classList.add("hidden");
    $id("ai-summary-btn")?.classList.add("hidden");
    $id("ai-summary-hint")?.classList.add("hidden");
  }
  // K70: unhide here (fetchPinboardSuggestTags itself stays where it was,
  // gated behind the pageInfo await below) so the suggest skeleton is on
  // screen from the very first frame instead of popping in once the async
  // chain settles -- one less layout shift above .submit-bar in the first
  // second.
  if (settings.optShowSuggestTags && pbpBookmarkServiceId(settings) === "pinboard") {
    const suggestRow = $id("suggest-row");
    if (suggestRow) suggestRow.classList.remove("hidden");
  }
  if (settings.optShowQuickLinks === false) {
    const ql = document.querySelector(".quick-links");
    if (ql) ql.classList.add("hidden");
  }
  if (settings.optShowQuickRow === false) {
    const qr = document.querySelector(".quick-row");
    if (qr) qr.classList.add("hidden");
  }
  // The section divider only makes sense with a section under it: when every
  // static block of the strip is switched off (search, links, quick row,
  // recent list) the strip is 0px tall and the hairline would sit alone at
  // the popup's bottom edge. The dynamic blocks (offline queue, batch
  // progress, md strip) carry their own chrome and need no divider.
  const stripEmpty = !document.querySelector(".search-row:not(.hidden)") && settings.optShowQuickLinks === false &&
    settings.optShowQuickRow === false && !settings.optShowRecent;
  const stripDivider = document.querySelector(".quick-actions .divider");
  // ...and it makes no sense with nothing above it either. In the
  // unsupported-URL empty state the form is gone and #url-warning is the only
  // thing left over the strip, so its own bottom border and this hairline
  // stacked with zero gap between them: two 1px rules of different colours,
  // a 2-3 device-pixel band at 2x zoom (2026-09-18 audit S13). The warning
  // strip's edge already separates the two regions. Called again from the
  // unsupported-URL branch below, which is where that class is set.
  const syncStripDivider = () => {
    if (!stripDivider) return;
    const warned = $id("main-section")?.classList.contains("unsupported-url") &&
      !$id("url-warning")?.classList.contains("hidden");
    stripDivider.classList.toggle("hidden", stripEmpty || !!warned);
  };
  syncStripDivider();
  const searchInput = $id("search-input");
  if (service !== "pinboard") {
    const wayback = $id("archive-check").nextElementSibling;
    wayback.removeAttribute("data-i18n");
    wayback.textContent = "Wayback";
    wayback.parentElement.title = "Alt+A · Wayback";
  }
  if (searchInput && settings.optShowSearch) {
    globalThis.pbpNativeBookmarks?.setupSearch(sessionAccount,service,searchInput);
    searchInput.onkeydown = (e) => {
      if (e.isComposing || e.keyCode === 229 || e.repeat || e.key !== "Enter") return;
      const background = e.ctrlKey || e.metaKey;
      if (e.shiftKey || e.altKey || (background && service === "pinboard")) return;
      e.preventDefault();
      if (globalThis.pbpNativeBookmarks?.searchBundle()) return;
      if (searchInput.value.trim()) pbpOpenBookmarkView(sessionAccount, "search", searchInput.value, !background);
    };
  }

  // Reuse the tab resolved at DOMContentLoaded; re-query only if that read failed.
  const tab = _activeTabAtOpen || (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  // Fill URL/Title immediately from tab info so the form isn't visibly blank while the
  // (slow) content-script injection runs. Tracking-param strip + selectedText/meta arrive later.
  if (tab) {
    if (!_popupDraftUserUrl) $id("url-input").value = tab.url || "";
    pbpPopupPrefillTitle(tab.title, tab.url);
  }
  // Seed defaults before any await so the first input snapshot has the same
  // privacy/read-later values the user sees after page-info arrives.
  if (shouldUpdateField("private-check") && (settings.optPrivateDefault || (settings.optPrivateIncognito && tab?.incognito))) $id("private-check").checked = true;
  if (shouldUpdateField("readlater-check") && settings.optReadlaterDefault) $id("readlater-check").checked = true;
  // Kick off page-info extraction AND the bookmark cache lookup in parallel — both depend
  // only on `tab` (already obtained). Awaiting them sequentially wastes overlap potential.
  // Bind extraction and bookmark prefetch to the same URL so a mid-open navigation cannot
  // pair content from the new page with the old bookmark request.
  const _pageInfoPromise = tab ? getPageInfoFromTab(tab.id, { expectedUrl: tab.url || "" }) : Promise.resolve(null);
  await initPopupDraft(sessionAccount, tab);
  const _ucs = _loadUrlCleanSettings();
  // Key the prefetch on the URL the lookup will actually ask for. The strip below
  // runs before checkExistingBookmark, which reuses a prefetch only when the key
  // matches its lookup URL exactly -- keying on the raw tab URL threw the result
  // away (and paid for a second lookup message) on every link carrying utm_* or
  // fbclid, which is most of what gets shared and saved.
  const _bookmarkPrefetchUrl = _popupDraftUserUrl ? $id("url-input").value.trim() : tab?.url
    ? (_ucs.enabled && _ucs.onPopupOpen ? pbpPopupCleanAddress(tab.url, _ucs).cleaned : tab.url)
    : "";
  const _bookmarkPrefetchPromise = pbpPopupHasWebUrl(_bookmarkPrefetchUrl)
    ? chrome.runtime.sendMessage({ type: "get_bookmark_data", url: _bookmarkPrefetchUrl, account: sessionAccount }).catch(() => { /* swallow-ok: cold worker prefetch miss falls back to lookup_bookmark */ return null; })
    : Promise.resolve(null);
  // Tag entry only needs the DOM, so wire it before the wait below: typing tags
  // is the first thing a keyboard user does once the form paints.
  setupTagsInput();
  // Saving cannot work yet, so stop the button from claiming otherwise:
  // setupSubmit() -- the only binder of the click and Ctrl+Enter handlers -- runs
  // after this await, and until page info lands the URL is still unstripped and
  // the notes still lack the selection quote. A busy target tab can stretch that
  // window to seconds (getPageInfoFromTab has no timeout); a normal page flips
  // back within tens of milliseconds.
  $id("submit-btn").disabled = true;
  // _pbpUnavailable: the page could not be read, so its empty fields are
  // unknown rather than known to be empty (pbpPopupPrefillDescription).
  if (!tab) {
    pageInfo = { url: "", title: "", selectedText: "", metaDescription: "", referrer: "", pageText: "", _pbpUnavailable: true };
  } else {
    pageInfo = (await _pageInfoPromise) || {
      url: tab.url || "", title: tab.title || "", selectedText: "", metaDescription: "", referrer: "", pageText: "", _pbpUnavailable: true
    };
  }

  let targetUrl = _popupDraftUserUrl ? $id("url-input").value.trim() : pageInfo.url;
  if (_ucs.enabled && _ucs.onPopupOpen && pageInfo.url) {
    const { cleaned, removedCount, original } = pbpPopupCleanAddress(pageInfo.url, _ucs);
    targetUrl = _popupDraftUserUrl ? $id("url-input").value.trim() : cleaned;
    if (!_popupDraftUserUrl) {
      $id("url-input").value = cleaned;
      _renderCleanHint({ removedCount, original, cleaned });
    }
  } else {
    if (!_popupDraftUserUrl) $id("url-input").value = pageInfo.url;
  }
  pbpPopupPrefillTitle(pageInfo.title, pageInfo.url);

  // Check if URL is supported by Pinboard
  // Tab set, batch save, and the offline-queue bar all work regardless of
  // current page URL -- the queue's own items already carry their own URLs,
  // independent of whatever page the popup happens to be open on right now.
  // (debt-sweep 2026-08-07: this used to sit after the `return` below, so it
  // silently never ran at all on any unsupported-URL page -- chrome://,
  // about:, file://, PDF viewer, or the popup's own extension:// URL, which
  // is what every direct navigation to popup.html hits. A user with items
  // stuck in the offline queue got no indication of them from any of those
  // tabs, not a slow-loading one -- confirmed empirically: waiting 2s past
  // the automatic call never showed the bar, only an explicit second
  // PPOffline.refresh() call did.)
  setupTabSet();
  showOfflineQueueStatus();
  setupReaderHistory();
  setupOcrImportBtn();

  const isUnsupportedUrl = !pageInfo.url || (!pageInfo.url.startsWith("http://") && !pageInfo.url.startsWith("https://"));
  if (isUnsupportedUrl) {
    // Collapse the dead bookmark form into a coherent empty state: CSS hides
    // every .form-body child except #url-warning, leaving the still-functional
    // quick-actions bar (a sibling of #main-section) untouched.
    $id("main-section").classList.add("unsupported-url");
    $id("url-warning").classList.remove("hidden");
    // Keep the user's recent list available, but never offer actions that
    // depend on the missing form. Only reserve space for visible blocks.
    qa?.toggleAttribute("data-shortcuts", settings.optShowRecent || !!qa.querySelector(
      ".search-row:not(.hidden), .quick-links:not(.hidden), .quick-row:not(.hidden)"
    ));
    syncStripDivider();
    $id("url-input").value = "";
    $id("title-input").value = "";
    $id("submit-btn").disabled = true;
    $id("submit-btn").title = t("urlCannotSave");
    $id("ai-summary-btn").classList.add("disabled-link");
    $id("ai-tags-btn").classList.add("disabled-link");
    // The quick-actions bar survives this empty state, but the reader button
    // is the one control on it that needs the page URL. Its non-web guard used
    // to live with the rest of its wiring, several hundred lines past this
    // `return`, so it never ran on the exact pages it was written for -- the
    // button stayed full-strength while its click handler bailed on the
    // now-empty #url-input: no status line, no log, nothing. Same shape as the
    // save button two lines up, so it gets disabled in the same place.
    const extractMarkdownButton = $id("jina-md-btn");
    if (extractMarkdownButton) {
      extractMarkdownButton.disabled = true;
      extractMarkdownButton.title = t("jinaMdNonWebHint");
    }
    if (settings.optShowRecent) void fetchRecentBookmarks(token, true);
    return;
  }

  setupUrlInput();

  pbpPopupPrefillDescription();
  updateCharCount();
  setTimeout(() => autoResizeTextarea($id("description-input")), 50);

  // Gated on the setting, because this await sits BEFORE setupSubmit(token)
  // sets _pageInfoReady -- its round trip is added straight onto the window in
  // which the Save button is disabled. Both readers of _waybackHostGranted
  // (recomputeArchiveCheck here, archiveIndicatorRequested at save time) AND it
  // with the same `waybackArchiveEnabled === true`, whose default is false, so
  // for the users who never turned archiving on the answer was short-circuited
  // away and the IPC was pure cold-start cost. Turning the checkbox on goes
  // through chrome.permissions.request below, which sets the flag itself.
  if (settings.waybackArchiveEnabled === true || (_archiveUserTouched && $id("archive-check").checked)) await refreshWaybackHostPermission();
  if (_archiveUserTouched && !_waybackHostGranted) $id("archive-check").checked = false;
  recomputeArchiveCheck();
  $id("private-check").addEventListener("change", recomputeArchiveCheck);
  $id("share-check").addEventListener("change", recomputeArchiveCheck);
  $id("archive-check").addEventListener("change", async (e) => {
    _archiveUserTouched = true;
    if (e.target.checked) {
      try {
        const granted = await chrome.permissions.request({ origins: ["https://web.archive.org/*"] });
        _waybackHostGranted = granted === true;
        if (!granted) {
          e.target.checked = false;
          pbpRememberPopupDraft();
          showStatus("status-msg", t("waybackPermDenied"), "error", { remedy: true });
        }
      } catch (err) {
        console.warn("[popup] wayback permission request failed:", err?.name);
        e.target.checked = false;
        pbpRememberPopupDraft();
        showStatus("status-msg", t("waybackPermDenied"), "error", { remedy: true });
      }
    }
  });

  // Setup UI features immediately — don't block on network requests
  // (setupTagsInput ran before the page-info await above.)
  setupSubmit(token);
  // Handlers are bound and the fields hold the stripped URL and the selection
  // quote, so a click now does what it looks like it does.
  _pageInfoReady = true;
  for (const edit of document.querySelectorAll("#inline-results .recent-bm-edit")) edit.hidden = false;
  updateCharCount();
  setupAIFeatures();
  setupDescriptionCounter();
  setupTagPresets();
  // K72 乙: the presets container was just built. Fold it into the roving-
  // toolbar maintenance through the SAME single point every other chip
  // rebuild uses (popup-tags.js syncSuggestTagStates) rather than minting a
  // third lifecycle hook -- #tag-presets has no render path of its own, so
  // without this its buttons would stay individual Tab stops until the first
  // tag add.
  if (typeof syncSuggestTagStates === "function") syncSuggestTagStates();

  // ---- Extract Markdown with the selected engine ----
  const extractMarkdownButton = $id("jina-md-btn");
  // Video pages (T7.13): the preview strip's entry opens the caption
  // workbench, so its label says so. Detection is a URL parse (shared.js),
  // no permission probe and no video module load; the ATTRIBUTES are
  // rewritten too so i18n.js's locale re-run keeps the video label.
  try {
    const vidUrl = (pageInfo && pageInfo.url) || $id("url-input")?.value || "";
    if (typeof pbpVideoDetect === "function" && pbpVideoDetect(vidUrl)) {
      const prevBtn = $id("md-strip-preview");
      if (prevBtn) {
        prevBtn.setAttribute("data-i18n-title", "mdStripPreviewVideo");
        prevBtn.setAttribute("data-i18n-aria", "mdStripPreviewVideo");
        prevBtn.title = t("mdStripPreviewVideo");
        prevBtn.setAttribute("aria-label", t("mdStripPreviewVideo"));
      }
    }
  } catch (e) { console.warn("[popup] video strip button label setup failed:", e?.name); }
  if (extractMarkdownButton) {
    remoteGrantPattern = "";
    const effectivePreviewEngine = typeof pbpEffectiveExtractEngine === "function"
      ? pbpEffectiveExtractEngine(settings)
      : pbpNormalizeExtractEngine(settings.aiContentSource);
    extractMarkdownButton.title = effectivePreviewEngine === "jina"
      ? t("jinaMarkdownTitleJina")
      : (effectivePreviewEngine === "deepseek" ? t("jinaMarkdownTitleDeepseek") : t("jinaMarkdownTitle"));
    // Residual guard only: chrome://, about:, file://, the PDF viewer and the
    // popup's own extension:// URL are already disabled in the unsupported-URL
    // branch above, which returns long before this line. What is left for this
    // to catch is a supported scheme that still produced an empty #url-input.
    const currentUrl = $id("url-input")?.value || "";
    if (!currentUrl.startsWith("http://") && !currentUrl.startsWith("https://")) {
      extractMarkdownButton.disabled = true;
      extractMarkdownButton.title = t("jinaMdNonWebHint");
    }
    extractMarkdownButton.addEventListener("click", async () => {
      if (extractMarkdownButton.disabled) return;
      const url = $id("url-input").value;
      if (!url) return;
      extractMarkdownButton.disabled = true;

      const preEngine = typeof pbpEffectiveExtractEngine === "function"
        ? pbpEffectiveExtractEngine(settings)
        : pbpNormalizeExtractEngine(settings.aiContentSource);
      const expectedGrantPattern = (preEngine === "jina" || preEngine === "deepseek")
        && typeof pbpRemoteExtractOriginPattern === "function"
        ? pbpRemoteExtractOriginPattern(preEngine)
        : "";
      if (remoteGrantPattern && remoteGrantPattern !== expectedGrantPattern) {
        remoteGrantPattern = "";
      }
      if (remoteGrantPattern) {
        let granted = false;
        try {
          granted = await chrome.permissions.request({ origins: [remoteGrantPattern] });
        } catch (e) { console.warn("[popup] remote extractor permission request failed:", e?.name); }
        if (!granted) {
          showStatus("status-msg", t("aiErrorHostPermission", remoteGrantPattern.replace(/\/\*$/, "")), "error", { remedy: true });
          extractMarkdownButton.disabled = false;
          return;
        }
        remoteGrantPattern = "";
      }

      if (_popupOcrRefreshPromise) {
        try { await _popupOcrRefreshPromise; } catch (_) { /* swallow-ok: fallback to live read below */ }
      }
      let liveReadFailed = false;
      if (typeof pbpReadSettingsWithSecrets === "function") {
        for (let attempt = 0; attempt < 3; attempt++) {
          const readGen = _popupOcrConfigGen;
          try {
            const liveOcrCfg = await pbpReadSettingsWithSecrets({
              deepseekApiKey: "",
              mistralApiKey: "",
              aiContentSource: settings?.aiContentSource || "local",
            });
            if (readGen !== _popupOcrConfigGen) continue;
            _popupDeepseekKeyStale = false;
            if (settings && typeof settings === "object" && liveOcrCfg) {
              settings.deepseekApiKey = String(liveOcrCfg.deepseekApiKey || "");
              settings.mistralApiKey = String(liveOcrCfg.mistralApiKey || "");
              if (typeof liveOcrCfg.aiContentSource === "string") settings.aiContentSource = liveOcrCfg.aiContentSource;
            }
            liveReadFailed = false;
            break;
          } catch (_) {
            // swallow-ok: fail closed if DeepSeek key was already invalidated
            liveReadFailed = true;
            break;
          }
        }
      }

      const origLabel = t("jinaMarkdownBtn");
      setBtnIcon(extractMarkdownButton, "doc", t("jinaConverting"));

      const extractConfigGen = _popupOcrConfigGen;
      let result;
      let configuredEngine = typeof pbpEffectiveExtractEngine === "function"
        ? pbpEffectiveExtractEngine(settings)
        : pbpNormalizeExtractEngine(settings.aiContentSource);
      if (configuredEngine === "deepseek" && (_popupDeepseekKeyStale || liveReadFailed)) {
        configuredEngine = "local";
      }
      let actualEngine = configuredEngine;
      let deepseekFallbackNotice = "";
      if (configuredEngine === "jina") {
        const jinaKey = settings.jinaApiKey ? deobfuscateKey(settings.jinaApiKey) : "";
        result = await fetchJinaMarkdown(url, { apiKey: jinaKey, cacheDuration: settings.aiCacheDuration, diagSurface: "popup" });
        if (!result.error) result._hasApiKey = !!jinaKey;
      } else if (configuredEngine === "deepseek") {
        const deepseekKey = settings.deepseekApiKey ? deobfuscateKey(settings.deepseekApiKey) : "";
        result = await fetchDeepseekMarkdown(url, { apiKey: deepseekKey, cacheDuration: settings.aiCacheDuration, diagSurface: "popup" });
        if (!result.error && (!result.markdown || !result.markdown.trim())
            && !(typeof pbpVideoDetect === "function" && pbpVideoDetect(tab.url || url))) {
          result = { error: "empty" };
        }
        if (!result.error) {
          result._hasApiKey = !!deepseekKey;
        } else if (result.code !== "host_permission") {
          const primaryErr = result;
          const localResult = await extractLocalMarkdown(tab.id);
          if (!localResult.error) {
            result = localResult;
            result._hasApiKey = false;
            actualEngine = "local";
            if (primaryErr.error === "deepseek_key_missing") {
              deepseekFallbackNotice = t("deepseekFetchKeyMissing");
            } else if (primaryErr.authFailed) {
              deepseekFallbackNotice = t("deepseekFetchAuthFailed");
            }
          } else if (typeof localResult.frameOrigin === "string" && /^https:\/\/[^/]+$/.test(localResult.frameOrigin)) {
            result = localResult;
            actualEngine = "local";
          }
        }
      } else {
        result = await extractLocalMarkdown(tab.id);
        if (!result.error) result._hasApiKey = false;
      }

      if (result.error) {
        // Nothing in the top document but one dominant cross-origin frame
        // (2026-08-25): hand the page to the reader as a PENDING preview -- the
        // same shape the keyboard-shortcut opener writes -- so its error shell
        // offers the exact-origin grant and re-runs extraction in that frame.
        // The popup itself never requests the origin.
        if (typeof result.frameOrigin === "string" && /^https:\/\/[^/]+$/.test(result.frameOrigin)) {
          let opened = false;
          try {
            const k = crypto.randomUUID();
            const engine = actualEngine;
            const handoffNotes = $id("description-input")?.value || "";
            const handoffSummaryRange = pbpPopupHandoffSummaryRange(handoffNotes);
            // The tab's own address, as the toolbar icon reads it.
            const handoff = pbpPopupReaderHandoff(tab.url || url, tab);
            await chrome.storage.local.set({
              ["md_preview_data_" + k]: {
                pending: true, engine, source: engine,
                tabId: tab.id, url, baseUrl: url, sourceTabUrl: tab.url || url,
                bookmarkUrl: handoff.bookmarkUrl, sourceIncognito: handoff.sourceIncognito,
                title: $id("title-input")?.value || "",
                account: sessionAccount,
                tags: Array.isArray(currentTags) ? currentTags.slice() : [],
                description: handoffNotes,
                // Without a draft the reader saves `description`; a summary
                // range needs the notes it describes beside it.
                bookmarkDraft: {
                  ...handoff.flags,
                  ...(pbpBookmarkServiceId(settings) === "linkding"
                    ? (pbpPopupDescriptionKnown() ? { summary: pbpBookmarkDescriptionText($id("linkding-description-input")?.value) } : {})
                    : handoffSummaryRange ? { notes: handoffNotes, summaryRange: handoffSummaryRange } : {}),
                },
                ts: Date.now()
              }
            });
            // video=1: same first-paint mark as the ordinary open below.
            const videoQ = (typeof pbpVideoDetect === "function" && pbpVideoDetect(tab.url || url)) ? "&video=1" : "";
            await chrome.tabs.create({ url: "md-preview.html?k=" + k + videoQ });
            opened = true;
          } catch (e) {
            console.warn("[popup] reader handoff open failed:", e?.name);
            if (typeof pbpRecordDiagError === "function") pbpRecordDiagError({ surface: "popup", op: "reader_handoff", code: "storage", errorName: e?.name });
          }
          if (opened) {
            setBtnIcon(extractMarkdownButton, "doc", origLabel); extractMarkdownButton.disabled = false; extractMarkdownButton.title = "";
            return;
          }
        }
        if (result.code === "host_permission") {
          const liveEngAfter = typeof pbpEffectiveExtractEngine === "function"
            ? pbpEffectiveExtractEngine(settings)
            : pbpNormalizeExtractEngine(settings.aiContentSource);
          if (configuredEngine === "deepseek" && (extractConfigGen !== _popupOcrConfigGen || _popupDeepseekKeyStale || liveEngAfter !== "deepseek")) {
            remoteGrantPattern = "";
            setBtnIcon(extractMarkdownButton, "doc", origLabel);
            extractMarkdownButton.title = liveEngAfter === "jina" ? t("jinaMarkdownTitleJina") : t("jinaMarkdownTitle");
            extractMarkdownButton.disabled = false;
            return;
          }
          const reqPattern = pbpRemoteExtractOriginPattern(configuredEngine) || PBP_JINA_ORIGIN_PATTERN;
          remoteGrantPattern = reqPattern;
          setBtnIcon(extractMarkdownButton, "doc", t("aiGrantRetry"));
          extractMarkdownButton.title = t("aiErrorHostPermission", reqPattern.replace(/\/\*$/, ""));
          extractMarkdownButton.disabled = false;
          showStatus("status-msg", extractMarkdownButton.title, "error");
          return;
        }
        if (
          (typeof pbpOcrConfiguredEngines === "function"
            ? pbpOcrConfiguredEngines(settings).length > 0
            : (typeof pbpHasDeepseekKey === "function" && pbpHasDeepseekKey(settings))) &&
          typeof pbpIsOcrCandidateUrl === "function" &&
          pbpIsOcrCandidateUrl(tab.url || url) &&
          !(typeof pbpVideoDetect === "function" && pbpVideoDetect(tab.url || url))
        ) {
          let openedOcr = false;
          try {
            const k = crypto.randomUUID();
            const handoffNotes = $id("description-input")?.value || "";
            const handoffSummaryRange = pbpPopupHandoffSummaryRange(handoffNotes);
            const handoff = pbpPopupReaderHandoff(tab.url || url, tab);
            await chrome.storage.local.set({
              ["md_preview_data_" + k]: {
                pending: true,
                ocrCandidate: true,
                engine: actualEngine,
                source: actualEngine,
                tabId: tab.id,
                url,
                baseUrl: url,
                sourceTabUrl: tab.url || url,
                bookmarkUrl: handoff.bookmarkUrl,
                sourceIncognito: handoff.sourceIncognito,
                title: $id("title-input")?.value || "",
                account: sessionAccount,
                tags: Array.isArray(currentTags) ? currentTags.slice() : [],
                description: handoffNotes,
                bookmarkDraft: {
                  ...handoff.flags,
                  ...(pbpBookmarkServiceId(settings) === "linkding"
                    ? (pbpPopupDescriptionKnown() ? { summary: pbpBookmarkDescriptionText($id("linkding-description-input")?.value) } : {})
                    : handoffSummaryRange ? { notes: handoffNotes, summaryRange: handoffSummaryRange } : {}),
                },
                ts: Date.now()
              }
            });
            const ocrVideoQ = (typeof pbpVideoDetect === "function" && pbpVideoDetect(tab.url || url)) ? "&video=1" : "";
            await chrome.tabs.create({ url: "md-preview.html?k=" + k + ocrVideoQ });
            openedOcr = true;
          } catch (_) { /* swallow-ok: storage/tab failure falls through to standard error feedback */ }
          if (openedOcr) {
            setBtnIcon(extractMarkdownButton, "doc", origLabel); extractMarkdownButton.disabled = false; extractMarkdownButton.title = "";
            return;
          }
        }
        extractMarkdownButton.innerHTML = PBP_ICONS.cross + " " + t("jinaFailed");
        const extractMessage = result.error === "site_target_missing" ? t("mdSiteTargetMissing")
          : result.error === "deepseek_key_missing" ? t("deepseekFetchKeyMissing")
          : result.error === "invalid_url" ? t("mdEngineDeepseekInvalidUrl")
          : result.error === "empty" ? (
            actualEngine === "deepseek"
              ? (t("mdPreviewNoContent") + " " + t("mdEngineDeepseekNoLogin"))
              : (actualEngine === "jina" ? (t("mdPreviewNoContent") + " " + t("mdEngineJinaNoLogin")) : t("mdPreviewNoContent"))
          )
          : result.error;
        extractMarkdownButton.title = extractMessage;
        // Persistent, specific status — so the user can tell API-key vs other failures
        if (result.error === "deepseek_key_missing") {
          showStatus("status-msg", t("deepseekFetchKeyMissing"), "error", { remedy: true });
        } else if (configuredEngine === "deepseek" && result.authFailed) {
          showStatus("status-msg", t("deepseekFetchAuthFailed"), "error", { remedy: true });
        } else if (configuredEngine === "jina" && result.authFailed) {
          showStatus("status-msg", t("jinaAuthFailed"), "error", { remedy: true });
        } else if (result.error === "invalid_url" || result.error === "empty") {
          showStatus("status-msg", extractMessage, "error");
        } else {
          showStatus("status-msg", t("jinaFailedDetail", extractMessage), "error");
        }
        setTimeout(() => { setBtnIcon(extractMarkdownButton, "doc", origLabel); extractMarkdownButton.disabled = false; extractMarkdownButton.title = ""; }, 2000);
        return;
      }

      // Everything from here on (conversion, meta, compose/export) lives in
      // md-convert.js, which is lazy-loaded — settle it once for the whole flow.
      await ensureMdConvert();
      // Convert to markdown (Jina already has it, Local needs Turndown)
      const markdown = result.markdown || await htmlToMarkdownAsync(result.contentHtml, { baseUrl: result.url || url });
      const clippedDate = (() => { const d = new Date(); const p = (n) => (n < 10 ? "0" : "") + n; return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()); })();

      // X4: extended metadata (author/published/site/image/words), gated by the
      // mdExportExtendedMeta setting (default on). Off -> meta stays exactly the
      // five base keys, byte-identical to pre-X4 exports (spec invariant 1).
      // Shared by copyMd/downloadMd/sendObsidian below -- same fields, same gate.
      function attachExtendedMeta(meta) {
        if (settings.mdExportExtendedMeta === false) return meta;
        const author = (result.author || "").trim();
        if (author) meta.author = author.slice(0, 200);
        let site = (result.site || "").trim();
        if (!site) { try { site = new URL(result.url || url).hostname; } catch (_) { /* swallow-ok: malformed source URL omits site meta */ site = ""; } }
        if (site) meta.site = site.slice(0, 200);
        const published = publishedIso(result.published || "");
        meta.date = published || "";
        if (published) meta.published = published;
        meta.clipped = clippedDate;
        if (result.image) meta.image = result.image;
        const stats = readingStats(markdown);
        meta.words = stats.words + stats.cjkChars;
        return meta;
      }

      const exportSource = actualEngine === "jina"
        ? "jina"
        : (actualEngine === "deepseek" ? "deepseek" : "defuddle");

      // Reveal the action strip; the user picks Copy / Preview / Download / Obsidian.
      // No auto-copy: clicking Markdown must not silently clobber the clipboard, nor be
      // aborted by a clipboard failure when the user only wanted preview/download/Obsidian.
      const copyMd = async (e) => {
        const btn = e.currentTarget;
        // Icon-only button: feedback is an icon swap (copy -> check / warning),
        // the add-all-link precedent. Static PBP_ICONS constants only.
        const ic = btn.querySelector(".btn-ic");
        if (btn._t) clearTimeout(btn._t);
        // Same meta/opts as downloadMd/sendObsidian below — composeExport applies
        // frontmatter/imagePolicy/TOC so Copy matches Download/Obsidian/preview's
        // Copy MD instead of copying the bare canonical markdown (relative image
        // src left unresolved, frontmatter/TOC settings silently ignored).
        const meta = attachExtendedMeta({
          title: result.title || $id("title-input")?.value || "",
          url: result.url || url,
          date: clippedDate,
          tags: Array.isArray(currentTags) ? currentTags.slice() : [],
          source: exportSource
        });
        const out = composeExport(markdown, meta, {
          frontmatter: settings.mdExportFrontmatter,
          imagePolicy: settings.mdExportImagePolicy,
          includeToc: settings.mdExportIncludeToc,
          math: !!result.math, rawMath: true // formulas leave as plain TeX (md-convert.js)
        });
        try {
          await navigator.clipboard.writeText(out);
          if (ic) ic.innerHTML = PBP_ICONS.check;
          btn.classList.add("copied");
          // The icon swap lives inside an aria-hidden SVG -- invisible to AT.
          // Announce through the existing #status-msg live region (the pattern
          // md-preview pairs with its own copy label swap).
          showStatus("status-msg", t("jinaCopied"), "");
        } catch (e) {
          console.warn("[popup] markdown copy failed:", e?.name, e?.message);
          if (ic) ic.innerHTML = PBP_ICONS.warning;
          // A sentence, not the button's one-word "Failed": the status line
          // has no button next to it to say what failed.
          showStatus("status-msg", t("popupCopyFailed"), "error");
        }
        btn._t = setTimeout(() => { if (ic) ic.innerHTML = PBP_ICONS.copy; btn.classList.remove("copied"); }, 1500);
      };
      const openPreview = async () => {
        // Per-open token key so concurrent previews never clobber each other's
        // payload (the old single global key let a second open overwrite the
        // first before its tab read it). Wrapped in try/catch because this is
        // mounted as previewBtn.onclick: the returned Promise is unconsumed, so
        // a storage-quota reject (huge article) would otherwise be a silent
        // unhandled rejection with no preview tab and no feedback.
        try {
          const k = crypto.randomUUID();
          const handoffNotes = $id("description-input")?.value || "";
          const handoffSummaryRange = pbpPopupHandoffSummaryRange(handoffNotes);
          // The tab's own address, as the toolbar icon reads it: result.url
          // is what the extractor reports (Jina's d.url can be normalised or a
          // redirect's end), so it stays the slot's url and nothing more.
          const handoff = pbpPopupReaderHandoff(tab.url || url, tab);
          await chrome.storage.local.set({
            ["md_preview_data_" + k]: {
              markdown: markdown || "",
              // contentHtml is ONLY the reader's fallback source when markdown
              // is empty (md-preview derives everything from markdown when
              // present). The HTML copy runs 3-5x the markdown's size, so
              // double-writing it inflated the handoff write/read and the
              // storage-quota pressure for zero benefit.
              contentHtml: markdown ? "" : (result.contentHtml || ""),
              title: result.title || $id("title-input")?.value || "",
              url: result.url || url,
              baseUrl: result.url || url,
              // Immutable tab identity (hotlink round): the LIVE tab URL, not
              // `url` -- that one comes from the editable url-input and may be
              // tracker-stripped or hand-edited, so it can differ from what the
              // tab actually shows and would fail the weak-handle guard on the
              // next local re-extract (Codex acceptance HIGH-3). It is also the
              // Referer origin source, which must be the real page.
              sourceTabUrl: tab.url || url,
              bookmarkUrl: handoff.bookmarkUrl,
              sourceIncognito: handoff.sourceIncognito,
              bookmarkDraft: {
                title: $id("title-input")?.value || result.title || "",
                tags: Array.isArray(currentTags) ? (pbpBookmarkServiceId(settings) === "pinboard" ? currentTags.join(" ") : pbpBookmarkFormatTags(currentTags)) : "",
                notes: handoffNotes,
                ...(handoffSummaryRange ? { summaryRange: handoffSummaryRange } : {}),
                ...(pbpBookmarkServiceId(settings) === "linkding" && pbpPopupDescriptionKnown()
                  ? { summary: pbpBookmarkDescriptionText($id("linkding-description-input")?.value) } : {}),
                ...handoff.flags,
              },
              account: sessionAccount,
              tags: Array.isArray(currentTags) ? currentTags.slice() : [],
              description: $id("description-input")?.value || "",
              tokens: result.tokens || 0,
              hasApiKey: !!result._hasApiKey,
              source: actualEngine,
              math: !!result.math,
              forum: !!result.forum,
              // X4: raw metadata transport -- md-preview.js reads these into
              // info.author/published/site/image; gated by buildMeta()'s
              // exportSettings.mdExportExtendedMeta check (design spec 4.2).
              author: result.author || "",
              published: result.published || "",
              site: result.site || "",
              image: result.image || "",
              lang: result.lang || "",
              tabId: tab.id,
              ts: Date.now() // sweep grace: don't orphan-collect a slot mid-handoff
            }
          });
          // video=1 (non-sensitive) lets md-preview-theme-early.js resolve the
          // "open video pages in dark" default before first paint (theme model
          // 2026-08-25); the reader still decides video-mode from the payload.
          const videoQ = (typeof pbpVideoDetect === "function" && pbpVideoDetect(tab.url || url)) ? "&video=1" : "";
          await chrome.tabs.create({ url: "md-preview.html?k=" + k + videoQ });
          if (typeof pbpDismissRemedyStatus === "function") pbpDismissRemedyStatus("mdPreviewOpenFailed");
        } catch (e) {
          // Quota-full is recoverable: offer a one-click path to the Storage
          // panel where the user can reclaim cache, then reopen the preview.
          if (/quota/i.test((e && e.message) || "")) {
            if (window._lastStatusFeedback) window._lastStatusFeedback.dismiss();
            window._lastStatusFeedback = showFeedback({
              variant: "error",
              message: t("mdPreviewQuotaFull"),
              actions: [{
                label: t("manageStorage"),
                onClick: () => pbpOpenOptionsTab("storage"),
              }],
            });
          } else {
            showStatus("status-msg", t("mdPreviewOpenFailed"), "error", { remedy: true, key: "mdPreviewOpenFailed" });
          }
        }
      };
      const downloadMd = () => {
        const meta = attachExtendedMeta({
          title: result.title || $id("title-input")?.value || "",
          url: result.url || url,
          date: clippedDate,
          tags: Array.isArray(currentTags) ? currentTags.slice() : [],
          source: exportSource
        });
        const out = composeExport(markdown, meta, {
          frontmatter: settings.mdExportFrontmatter,
          imagePolicy: settings.mdExportImagePolicy,
          includeToc: settings.mdExportIncludeToc,
          math: !!result.math, rawMath: true // formulas leave as plain TeX (md-convert.js)
        });
        downloadFile(safeFilename(meta.title) + ".md", out, "text/markdown;charset=utf-8");
      };
      const obsidianCfg = settings.exportTargets?.obsidian || {
        enabled: !!settings.obsidianEnabled,
        vault: settings.obsidianVault || "",
        folder: settings.obsidianFolder || ""
      };
      const sendObsidian = async () => {
        const meta = attachExtendedMeta({
          title: result.title || $id("title-input")?.value || "",
          url: result.url || url,
          date: clippedDate,
          tags: Array.isArray(currentTags) ? currentTags.slice() : [],
          source: exportSource
        });
        // Obsidian ALWAYS gets YAML frontmatter (registry semantics: the preview
        // page's export-targets.js row hardcodes obsidian.frontmatter = "inline",
        // independent of the mdExportFrontmatter checkbox — see
        // pbpBuildFileBody()/md-export-send.js). Mirror that shape here — compose
        // without frontmatter, then wrap with applyFrontmatter — so popup and
        // preview sends produce byte-identical output for the same article.
        const out = applyFrontmatter(
          composeExport(markdown, meta, {
            frontmatter: false,
            imagePolicy: settings.mdExportImagePolicy,
            includeToc: settings.mdExportIncludeToc,
            math: !!result.math, rawMath: true
          }),
          meta,
          {}
        );
        try {
          await navigator.clipboard.writeText(out);
        } catch (e) {
          console.warn("[popup] Obsidian clipboard write failed:", e?.name);
          if (typeof pbpRecordDiagError === "function") pbpRecordDiagError({ surface: "popup", op: "obsidian_clip", code: "denied", errorName: e?.name });
          // Clipboard failed — do NOT fall back to inlining `out` into the
          // obsidian:// URI: popup.html doesn't load export-targets.js's
          // PBP_URI_BUDGET gate, so a long note would silently no-op past
          // Chromium's external-protocol length wall (~2046 chars) on Windows,
          // reporting success while creating nothing. Report and stop instead
          // (matches md-export-send.js's "clipboard failure -> error, no data
          // loss" semantics).
          showStatus("status-msg", t("obsidianClipboardFailed"), "error", { remedy: true, key: "obsidianClipboardFailed" });
          return;
        }
        if (typeof pbpDismissRemedyStatus === "function") pbpDismissRemedyStatus("obsidianClipboardFailed");
        const route = obsidianCfg.route === "append" || obsidianCfg.route === "daily" ? obsidianCfg.route : "new";
        const uri = buildObsidianUri({
          action: route === "daily" ? "daily" : "new",
          append: route === "append" || route === "daily",
          vault: obsidianCfg.vault,
          folder: route === "daily" ? "" : obsidianCfg.folder,
          name: safeFilename(meta.title),
          clipboard: true,
          content: ""
        });
        window.open(uri, "_blank");
        if (!sessionStorage.getItem("_obsidian_hint_shown")) {
          sessionStorage.setItem("_obsidian_hint_shown", "1");
          showStatus("status-msg", t("obsidianInstallHint"), "info");
        }
      };
      const strip = $id("md-actions-strip");
      if (strip) {
        strip.classList.remove("hidden");
        pbpScrollIntoView(strip, { behavior: "smooth", block: "nearest" });
        const copyBtn = $id("md-strip-copy");
        const previewBtn = $id("md-strip-preview");
        const dlBtn = $id("md-strip-dl");
        // Assign (not addEventListener) so re-clicks don't stack handlers.
        if (copyBtn) copyBtn.onclick = copyMd;
        if (previewBtn) previewBtn.onclick = openPreview;
        if (dlBtn) dlBtn.onclick = downloadMd;
        const obsBtn = $id("md-strip-obsidian");
        // (The old "shorten Download to .md when Obsidian shows" width dance is
        // gone -- icon-only cells have nothing to shorten.)
        if (obsidianCfg.enabled) {
          if (obsBtn) { obsBtn.style.display = ""; obsBtn.onclick = sendObsidian; }
        } else if (obsBtn) {
          obsBtn.style.display = "none";
        }
      }
      if (deepseekFallbackNotice) {
        showStatus("status-msg", deepseekFallbackNotice, "error", { remedy: true });
      }

      // No "Copied" state on the main button now — revert as soon as the strip is shown.
      setBtnIcon(extractMarkdownButton, "doc", origLabel);
      extractMarkdownButton.disabled = false;
    });
  }

  // Bookmark check — dispatch before secondary Pinboard reads so active-page
  // status always claims the first 3.1s rate-limit slot on cold uncached open,
  // while warm cached_user_tags still resolves in 0ms without waiting on network.
  // Pass a lexical per-open lookupDispatched promise (zero module-global state).
  let releaseLookupDispatched = () => {};
  const lookupDispatched = pbpPopupHasWebUrl(targetUrl)
    ? new Promise((resolve) => { releaseLookupDispatched = resolve; })
    : null;
  if (pbpPopupHasWebUrl(targetUrl)) {
    const lookupRun = checkExistingBookmark(token, targetUrl, {
      prefetchUrl: _bookmarkPrefetchUrl,
      prefetchPromise: _bookmarkPrefetchPromise,
      fragmentProbe: true,
      onLookupDispatched: releaseLookupDispatched,
    });
    // Promise.resolve handles synchronous test stubs (e.g. popup-save-tests.html:967).
    Promise.resolve(lookupRun).finally(releaseLookupDispatched);
  }
  // Fetch all user tags (cache hit is instant, populates the spelling index;
  // network miss yields until initial lookup_bookmark is dispatched)
  fetchAllUserTags(token, lookupDispatched).then(() => {
    if (settings.optAiAutoTags && settings.optShowAiTags !== false && hasAIKey(settings)) $id("ai-tags-btn").click();
  });
  // Suggest tags — immediate non-queued endpoint; #suggest-row's own unhide
  // already happened up in the showMain visibility switch (K70).
  if (settings.optShowSuggestTags && pbpPopupHasWebUrl(targetUrl)) fetchPinboardSuggestTags(token, targetUrl);
  // Recent bookmarks — lowest priority, enqueue last
  if (settings.optShowRecent) fetchRecentBookmarks(token, false, lookupDispatched);

  document.querySelector(".tags-input-wrap")?.addEventListener("click", () => $id("tags-input").focus());
}

// ---- Local Markdown extraction via Defuddle ----
// Uses _cbExecuteScript from ai.js to consume chrome.runtime.lastError via
// callback — promise form leaks "Unchecked runtime.lastError: No tab with id"
// when tab closes mid-injection (see ai.js:_cbExecuteScript for detail).
async function extractLocalMarkdown(tabId) {
  const injectRes = await _cbExecuteScript({ target: { tabId }, files: ["vendor/defuddle.js"] });
  if (!injectRes) return { error: "Cannot access this page" };
  // site-rules.js is OPTIONAL — inject separately and ignore failure so a broken
  // rule file can never mask the working Defuddle path (the inline func guards on
  // `typeof applySiteRule`). Mirrors the ignore-failure inject in ai.js.
  await _cbExecuteScript({ target: { tabId }, files: ["site-rules.js"] });
  try {
    const results = await _cbExecuteScript({
      target: { tabId },
      func: () => {
        // Embedded-frame candidate (2026-08-25): twin of background.js's
        // extractPageForMarkdown helper (isolated script contexts may carry a
        // small duplicate, AGENTS.md). Origin only, https only, cross-origin
        // only, opaque sandboxed frames excluded, must cover >= 40% of the
        // viewport -- the reader turns it into a one-click exact-origin grant.
        function dominantFrameOrigin() {
          try {
            const vw = Math.max(1, window.innerWidth), vh = Math.max(1, window.innerHeight);
            let best = null, bestArea = 0;
            for (const f of document.querySelectorAll("iframe")) {
              if (f.hasAttribute("srcdoc")) continue; // src is decorative on srcdoc frames
              let origin;
              try { origin = new URL(f.src, location.href).origin; } catch (_) { /* swallow-ok: invalid iframe src in page world */ continue; }
              if (!/^https:\/\//.test(origin) || origin === location.origin) continue;
              const sb = f.getAttribute("sandbox");
              if (sb !== null && !/\ballow-same-origin\b/.test(sb)) continue;
              // Hidden by itself OR by any ancestor (opacity does not inherit)
              let hidden = false;
              for (let n = f; n && !hidden; n = n.parentElement) {
                const cs = getComputedStyle(n);
                hidden = cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0;
              }
              if (hidden) continue;
              const r = f.getBoundingClientRect();
              // Visible intersection with the viewport, not the element's raw size
              const w = Math.min(r.right, vw) - Math.max(r.left, 0);
              const h = Math.min(r.bottom, vh) - Math.max(r.top, 0);
              const area = Math.max(0, w) * Math.max(0, h);
              if (area > bestArea) { bestArea = area; best = origin; }
            }
            return best && bestArea >= 0.4 * vw * vh ? best : "";
          } catch (_) { /* swallow-ok: page-world frame inspection failure degrades to empty */ return ""; }
        }
        // "Nothing here" is judged on TEXT, not on the HTML string: Defuddle hands
        // back the main container even when all it holds is an <iframe> (claude.ai
        // artifact pages, device 2026-08-26), and a truthy-string gate let that empty
        // shell pass as an article, so the frame offer below never appeared.
        // Media-only articles (a comic, a gallery) stay content.
        function extractionLooksEmpty(html) {
          const s = String(html || "");
          if (/<(img|picture|video|audio|svg|canvas|object|embed|math)\b/i.test(s)) return false;
          return !/\S/.test(s.replace(/<[^>]*>/g, " ").replace(/&(nbsp|#160|#xa0);/gi, " "));
        }
        // Per-site custom extractor (site-rules.js) runs first; falls through to Defuddle.
        try {
          if (typeof applySiteRule === "function") {
            const hit = applySiteRule(document, location.href);
            if (hit && hit.error) return { error: hit.error };
            if (hit && hit.contentHtml) {
              // E1: normalize lazy-load img placeholders (data-src/srcset) on
              // an INERT-document div -- a div from the LIVE document fetches
              // every <img> it holds even while detached, and fixLazyImages
              // promotes data-src onto src first. Mirrors site-rules.js's
              // inertDoc(), which this serialized page function cannot reach
              // (closure-free by contract). pbpNormalizeLazyImages comes from
              // site-rules.js, already injected above (extractLocalMarkdown's
              // _cbExecuteScript call).
              const div = document.implementation.createHTMLDocument("").createElement("div");
              div.innerHTML = hit.contentHtml;
              if (typeof pbpNormalizeLazyImages === "function") pbpNormalizeLazyImages(div, location.href);
              if (typeof pbpUpgradeSrcsetImages === "function") pbpUpgradeSrcsetImages(div, location.href);
              if (typeof pbpPreDefuddleNormalize === "function") pbpPreDefuddleNormalize(div, location.href);
              return { contentHtml: div.innerHTML, title: hit.title || document.title, url: location.href, math: !!hit.math, forum: !!hit.forum, lang: typeof hit.lang === "string" ? hit.lang : "" };
            }
          }
        } catch (_) { /* swallow-ok: site rule threw in page world; fall through to Defuddle */ }
        if (typeof Defuddle === "undefined") return { error: "Defuddle not available" };
        // Patch window.URL in the ISOLATED world to prevent defuddle from
        // throwing "Failed to construct 'URL': Invalid URL" on relative/weird hrefs
        // (GitHub pages etc.). Defuddle is UMD and resolves `URL` at runtime, so this
        // interception works. Only affects isolated world; page's window.URL untouched.
        const OriginalURL = window.URL;
        if (!window.__pp_urlShimInstalled) {
          const SafeURL = function(u, b) {
            try { return b !== undefined ? new OriginalURL(u, b) : new OriginalURL(u); }
            catch (_) { /* swallow-ok: invalid relative href inside page DOM falls back to about:blank */ return new OriginalURL("about:blank"); }
          };
          SafeURL.prototype = OriginalURL.prototype;
          try { SafeURL.createObjectURL = OriginalURL.createObjectURL.bind(OriginalURL); } catch (_) { /* swallow-ok: optional URL static method bind */ }
          try { SafeURL.revokeObjectURL = OriginalURL.revokeObjectURL.bind(OriginalURL); } catch (_) { /* swallow-ok: optional URL static method bind */ }
          try { SafeURL.canParse = OriginalURL.canParse && OriginalURL.canParse.bind(OriginalURL); } catch (_) { /* swallow-ok: optional URL static method bind */ }
          window.URL = SafeURL;
          window.__pp_urlShimInstalled = true;
        }
        try {
          const clone = typeof pbpCloneDocumentForExtract === "function" ? pbpCloneDocumentForExtract(document) : document.cloneNode(true);
          // E1: normalize lazy-load img placeholders on the CLONE before
          // Defuddle parses it -- the live DOM is never touched.
          if (typeof pbpNormalizeLazyImages === "function") pbpNormalizeLazyImages(clone, location.href);
          if (typeof pbpUpgradeSrcsetImages === "function") pbpUpgradeSrcsetImages(clone, location.href);
          if (typeof pbpPreDefuddleNormalize === "function") pbpPreDefuddleNormalize(clone, location.href);
          // Suppress Defuddle's own console.error noise on third-party pages: "Defuddle: …" and the bare ("Defuddle", "Error processing document:", e) form its retried parse attempts log
          const _origCE = console.error;
          console.error = (...a) => { if (!/^Defuddle(?::|$)/.test(String(a[0]))) _origCE.apply(console, a); };
          let result;
          try { result = new Defuddle(clone).parse(); } finally { console.error = _origCE; }
          if (!result?.content || extractionLooksEmpty(result.content)) return { error: "No content extracted", frameOrigin: dominantFrameOrigin() };
          // X4: Defuddle's parse() result also carries author/published/site/image
          // (its internal MetadataExtractor already does JSON-LD + meta-tag
          // resolution) -- keep them so the preview/export layer can surface them.
          return {
            contentHtml: result.content, title: result.title || document.title, url: location.href,
            math: !!document.querySelector("math") || (typeof pbpContentHasMath === "function" && pbpContentHasMath(result.content)),
            author: result.author || "", published: result.published || "", site: result.site || "", image: result.image || "",
            // The source page's declared language: the reader can only tell
            // CJK and RTL scripts apart by glyphs, so Latin / Cyrillic
            // articles take their lang from here (md-preview.js).
            lang: result.language || document.documentElement.lang || ""
          };
        } catch (e) { return { error: e.message }; }
      }
    });
    if (results?.[0]?.result) return results[0].result;
    return { error: "Script execution failed" };
  } catch (e) { return { error: e.message }; }
}

// Lazy-load md-convert.js, lexer and sanitizer on demand (saves parse/compile from every
// popup open — its only popup consumers are the Markdown preview/copy/export
// button flow and the AI pageText fallback, never the first paint). Same
// pattern as ensureTurndown below; md-convert.js ships in the ZIP as a root
// *.js automatically.
let _mdConvertLoadPromise = null;
function ensureMdConvert() {
  const hasConverter = typeof htmlToMarkdown !== "undefined";
  const hasLexer = typeof marked !== "undefined" && typeof marked.lexer === "function";
  const hasSanitizer = typeof DOMPurify !== "undefined" && typeof DOMPurify.sanitize === "function";
  if (hasConverter && hasLexer && hasSanitizer) return Promise.resolve();
  if (_mdConvertLoadPromise) return _mdConvertLoadPromise;
  _mdConvertLoadPromise = (async () => {
    const files = [];
    if (!hasLexer) files.push("vendor/marked.min.js");
    if (!hasSanitizer) files.push("vendor/purify.min.js");
    if (!hasConverter) files.push("md-convert.js");
    // Sequential loads leave no pending duplicate injection if a failed load
    // is retried, and resolve only when every conversion dependency is ready.
    for (const src of files) await new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = src;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error(src + " load failed"));
      document.head.appendChild(s);
    });
  })().catch(error => {
    _mdConvertLoadPromise = null;
    throw error;
  });
  return _mdConvertLoadPromise;
}

// Lazy-load Turndown library on demand (saves ~27KB from popup startup)
let _turndownLoadPromise = null;
function ensureTurndown() {
  if (typeof TurndownService !== "undefined") return Promise.resolve();
  if (_turndownLoadPromise) return _turndownLoadPromise;
  _turndownLoadPromise = new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "vendor/turndown.js";
    s.onload = () => resolve();
    s.onerror = () => { _turndownLoadPromise = null; reject(new Error("turndown load failed")); };
    document.head.appendChild(s);
  });
  return _turndownLoadPromise;
}

// Convert HTML to Markdown for clipboard. Lazy-loads Turndown, then
// delegates to the shared global htmlToMarkdown() from md-convert.js.
async function htmlToMarkdownAsync(html, opts) {
  // md-convert.js (htmlToMarkdown) is lazy-loaded too — settle both deps here
  // so every caller path is covered, not just the Markdown button flow.
  try { await ensureMdConvert(); await ensureTurndown(); } catch (e) { console.warn("[popup] markdown converter lazy-load failed:", e?.name); return html; }
  return htmlToMarkdown(html, opts);
}

// ---- The same page saved without its #fragment (user ruling 2026-11-02) ----
// A tab address with a #fragment that is not saved may still be saved without
// it (a link to a section, a reopened anchor). Pinboard and linkding look a URL
// up exactly as given, so the open lookup asks once more without the fragment
// and, on a hit, says so above the form with two ways on: edit that bookmark
// (the form switches to it and its address) or save this address as a new one.
// The address to save is never changed on the user's behalf. Karakeep's
// check-url already ignores the fragment.
const PBP_FRAGMENT_PROBE_SERVICES = ["pinboard", "linkding"];
// The address up to its "#", or "" when it has none (or nothing before it).
function pbpFragmentlessUrl(url) {
  const raw = String(url || "");
  const at = raw.indexOf("#");
  if (at < 0) return "";
  const base = raw.slice(0, at);
  return /^https?:\/\/[^/?#]/i.test(base) ? base : "";
}
function pbpDismissFragmentMatch() {
  const feedback = _fragmentMatchFeedback;
  _fragmentMatchFeedback = null;
  if (feedback) feedback.dismiss();
}
async function pbpProbeFragmentlessBookmark(token, lookupUrl, generation) {
  const service = pbpBookmarkServiceId(typeof settings === "object" ? settings : null);
  if (!PBP_FRAGMENT_PROBE_SERVICES.includes(service)) return;
  const baseUrl = pbpFragmentlessUrl(lookupUrl);
  if (!baseUrl) return;
  // Still the answered miss this probe was started for, on the same address,
  // and no save has gone ahead past it (pbpFragmentProbeWait closes it).
  const stillMissing = () => bookmarkLookup.generation === generation && bookmarkLookup.status === "missing"
    && bookmarkLookup.url === lookupUrl && $id("url-input").value.trim() === lookupUrl
    && !bookmarkLookup.fragmentProbeClosed;
  let data;
  try {
    data = await pbpPopupLookupPosts(token, baseUrl, null, false);
  } catch (e) {
    // The page's own lookup answered; this extra one only adds a hint.
    console.warn("[fragment-probe] lookup failed:", e && e.name, e && e.message);
    return;
  }
  if (!stillMissing() || !Array.isArray(data?.posts) || !data.posts.length) return;
  const posts = data.posts;
  pbpDismissFragmentMatch();
  const feedback = showFeedback({
    variant: "info",
    message: t("fragmentMatchSaved"),
    actions: [
      {
        label: t("fragmentMatchEdit"),
        onClick: async () => {
          pbpDismissFragmentMatch();
          const input = $id("url-input");
          input.value = baseUrl;
          // The same path as an address typed by hand: the lookup starts over,
          // the draft records the address, page-bound values follow it.
          input.dispatchEvent(new Event("input", { bubbles: true }));
          const account = pbpBookmarkConnection(settings).account;
          // The probe already holds that bookmark: no request is made again.
          await checkExistingBookmark(token, baseUrl, { prefetchUrl: baseUrl, prefetchPromise: Promise.resolve({ posts, account, metadata: data.metadata }) });
          $id("title-input")?.focus({ preventScroll: true });
        },
      },
      {
        label: t("fragmentMatchSaveNew"),
        onClick: () => {
          pbpDismissFragmentMatch();
          const btn = $id("submit-btn");
          btn.focus();
          btn.click();
        },
      },
    ],
  });
  $id("existing-banner").after(feedback.element);
  _fragmentMatchFeedback = feedback;
  return true;
}
// A save pressed while the probe for this miss was still out waits for it,
// up to this long: a hit stops that save so the user can choose (no silent
// second bookmark under the #fragment address). Pinboard queues the probe
// one rate-limit slot (3.1s) behind the open lookup; a probe slower than the
// bound (3 s, user decision 2026-11-04) lets the save go on, and no notice
// follows it.
const PBP_FRAGMENT_PROBE_SAVE_WAIT_MS = 3000;
// The probe record of a miss: { promise, settled }. Called with the record
// the click saw (and whether it had settled then). Nothing to wait for:
// answers null at once, so a save that never met a pending probe keeps its
// synchronous path. Otherwise a promise of true when the save must stop
// because the notice came up during this wait. Either way a save that goes
// on closes the probe and takes its notice down, so neither "Edit that
// bookmark" nor a late notice can land while the save is out.
function pbpFragmentProbeWait(probeAtClick, settledAtClick) {
  const probe = bookmarkLookup.status === "missing" ? bookmarkLookup.fragmentProbe : null;
  const goOn = () => {
    if (bookmarkLookup.status === "missing") bookmarkLookup.fragmentProbeClosed = true;
    pbpDismissFragmentMatch();
    return false;
  };
  if (!probe || (probe === probeAtClick && settledAtClick)) {
    goOn();
    return null;
  }
  return (async () => {
    let timer = null;
    const hit = await Promise.race([
      probe.promise.then((shown) => shown === true, () => false),
      new Promise((resolve) => { timer = setTimeout(() => resolve(false), PBP_FRAGMENT_PROBE_SAVE_WAIT_MS); }),
    ]);
    clearTimeout(timer);
    if (hit && bookmarkLookup.fragmentProbe === probe && _fragmentMatchFeedback) return true;
    return goOn();
  })();
}

// ===================== Existing Bookmark =====================
// prefetch (optional): { prefetchUrl, prefetchPromise } — a get_bookmark_data lookup
// kicked off in parallel from showMain. Used only when prefetchUrl matches the url we
// actually need (else a stale prefetch would mislead). Misses fall back to a live fetch.
async function checkExistingBookmark(token, url, prefetch, forceFresh = false, submittedTags, preserveLiveTags = false) {
  const lookupUrl = String(url || "").trim();
  // Clear any optimistic first-paint mirror before the source-of-truth lookup.
  // A found result restores the edit UI; missing/failed results leave it cleared.
  invalidateBookmarkLookup();
  const generation = bookmarkLookup.generation;
  bookmarkLookup = { status: "pending", url: lookupUrl, generation, promise: null, formLoaded: false };

  const promise = (async () => {
    try {
      // Cold drafts bypass the cache. A conflict already supplies the fresh
      // post from the worker's pre-write check, along with the tag baseline.
      const freshDraft = !preserveLiveTags && !!globalThis.pbpNativeBookmarks?.hasDraft();
      const data = await pbpPopupLookupPosts(token, lookupUrl, prefetch, forceFresh || freshDraft);

      if (bookmarkLookup.generation !== generation || bookmarkLookup.url !== lookupUrl || $id("url-input").value.trim() !== lookupUrl) {
        return { status: "stale", url: lookupUrl };
      }

      if (data.posts?.length > 0) {
        existingBookmark = data.posts[0];
        if (shouldUpdateField("title-input")) $id("title-input").value = existingBookmark.description;
        if (shouldUpdateField("description-input")) $id("description-input").value = existingBookmark.extended;
        if (pbpBookmarkServiceId(settings) === "linkding" && shouldUpdateField("linkding-description-input")) {
          $id("linkding-description-input").value = pbpBookmarkDescriptionText(existingBookmark.summary);
          _linkdingDescriptionKnown = true;
          _linkdingDescriptionPending = false;
          // The bookmark's own Description, not the page's: no address edit takes it out.
          _linkdingPageDescription = null;
          pbpPopupRenderDescriptionHint();
        }
        if (shouldUpdateField("private-check")) {
          $id("private-check").checked = existingBookmark.shared === "no";
          $id("share-check").checked = existingBookmark.shared === "yes";
        }
        recomputeArchiveCheck();
        if (shouldUpdateField("readlater-check")) $id("readlater-check").checked = existingBookmark.toread === "yes";
        const ownTagNames = pbpBookmarkServiceId(settings) === "pinboard"
          ? String(existingBookmark.tags || "").split(/\s+/).filter(Boolean) : existingBookmark.tagNames || [];
        // Late lookup may follow accepted AI/cache tags or manual edits. Align
        // only the surviving choices, keeping exact old twins and group-based
        // AI provenance; do not reintroduce anything the user removed.
        // Conflict reloads retain the live tag draft until the caller rebases
        // it on this fresh row, including edits made while the lookup waited.
        if (!preserveLiveTags) {
          currentTags = pbpAlignIncomingTags(currentTags, ownTagNames, null, false);
          if (Array.isArray(submittedTags)) submittedTags = pbpAlignIncomingTags(submittedTags, ownTagNames, null, false);
          currentTags = Array.isArray(submittedTags)
            ? pbpRebasePopupTags(pbpBookmarkServiceId(settings) === "pinboard"
              ? existingBookmark.tags || "" : existingBookmark.tagNames || [], submittedTags, currentTags)
            : (pbpPopupDraftRestoredField("tags") || _tagsUserTouched) ? currentTags : Array.isArray(existingBookmark.tagNames) ? [...new Set([...existingBookmark.tagNames, ...currentTags])] : unionTags(existingBookmark.tags || "", currentTags.join(" ")).split(/\s+/).filter(Boolean);
        }
        renderTags();
        $id("submit-btn").textContent = t("update");
        $id("submit-btn").setAttribute("data-i18n","update");
        $id("delete-btn").classList.remove("hidden");
        updateCharCount();
        setTimeout(() => autoResizeTextarea($id("description-input")), 50);
        pbpRenderExistingBanner(lookupUrl,generation);
        bookmarkLookup = { status: "found", url: lookupUrl, generation, promise: null, formLoaded: true };
        // Edits typed before this answer were made on this bookmark: their
        // draft now records it as the loaded state.
        if (typeof _popupDraftContext !== "undefined" && _popupDraftContext?.ready && typeof pbpRememberPopupDraft === "function") pbpRememberPopupDraft();
        // Cached AI chips may have rendered before this lookup supplied the
        // bookmark's own tag spelling. Refresh those chips from their raw
        // result; this does not request AI or write the shared cache.
        if (typeof pbpRefreshDisplayedAITagsForBookmark === "function") pbpRefreshDisplayedAITagsForBookmark();
      } else {
        existingBookmark = null;
        bookmarkLookup = { status: "missing", url: lookupUrl, generation, promise: null, formLoaded: false };
        pbpPopupApplyServerMetadata(data.metadata);
        // A restored draft of a recent bookmark that is gone now (deleted
        // elsewhere): the form keeps the user's text, and the banner says
        // Save adds it again. It goes with this lookup (address edited, a
        // later lookup finds the bookmark).
        if (typeof pbpPopupDraftOfDeletedRecent === "function" && pbpPopupDraftOfDeletedRecent(lookupUrl)) {
          const banner = $id("existing-banner");
          if (banner) {
            (banner.querySelector?.("#existing-info") || banner).textContent = t("popupDraftRecentDeleted");
            banner.classList.remove("hidden");
          }
        }
        // Only an answered "not saved" asks again without the #fragment: a
        // failed lookup above never gets here. Not awaited here: a save
        // pressed meanwhile waits for it, bounded, in pbpFragmentProbeWait.
        if (prefetch?.fragmentProbe) {
          const probe = { settled: false, promise: null };
          probe.promise = pbpProbeFragmentlessBookmark(token, lookupUrl, generation)
            .finally(() => { probe.settled = true; });
          bookmarkLookup.fragmentProbe = probe;
        }
      }

      globalThis.pbpNativeBookmarks?.render(lookupUrl, existingBookmark);
      let choicesLost = false;
      if (globalThis.pbpNativeBookmarks?.hasDraft()) {
        choicesLost = !await globalThis.pbpNativeBookmarks.restoreDraft(lookupUrl);
        if (bookmarkLookup.generation !== generation) return { status:"stale", url:lookupUrl };
        if (choicesLost && !preserveLiveTags) pbpShowDraftStatus(t("bookmarkCheckChoices"));
      }
      if (data.metadata?.autoTags?.length && pbpBookmarkServiceId(settings) === "linkding" && settings.optShowSuggestTags) {
        pbpPopupRuleTags(data.metadata.autoTags);
      }
      // B4: Write only public page identity for next-popup prefill. Existing-bookmark
      // state is account-specific and must come from the guarded background lookup.
      try {
        // Reuse the tab resolved at DOMContentLoaded: a fresh query here could
        // pair a NEW tab's id with form values that came from the old tab.
        const activeTab = _activeTabAtOpen;
        if (bookmarkLookup.generation === generation && bookmarkLookup.url === lookupUrl && $id("url-input").value.trim() === lookupUrl && activeTab?.url) {
          const mirror = {
            tabId: activeTab.id,
            url: $id("url-input").value || activeTab.url,
            title: $id("title-input").value || activeTab.title || "",
            ts: Date.now()
          };
          localStorage.setItem("pp-last-tab", JSON.stringify(mirror));
        }
      } catch (_) { /* swallow-ok: localStorage tab mirror write optional */ }
      return { status: bookmarkLookup.status, url: lookupUrl, ...(choicesLost ? {choicesLost:true} : {}) };
    } catch (e) {
      if (bookmarkLookup.generation === generation && bookmarkLookup.url === lookupUrl && $id("url-input").value.trim() === lookupUrl) {
        // failure: the non-secret cause, so a save stopped by this lookup can name it.
        const lookupFailure = {reason:e?.code, httpStatus:Number.isInteger(e?.httpStatus) ? e.httpStatus : e?.status};
        bookmarkLookup = { status: "failed", url: lookupUrl, generation, promise: null, formLoaded: false, failure: lookupFailure };
        console.warn("bookmark lookup failed:", e && e.name, e && e.message);
        // Silence here left the form identical to a brand-new page: no banner,
        // no Delete button, the submit button still reading Save. 401 stays
        // silent because the popup is already showing the login screen.
        //
        // Only the transport can be named, though: this try also wraps the
        // response parse and the whole form/banner fill below, and
        // classifyPinboardError answers "offline" for every error it cannot
        // recognise. A corrupt posts/get body or a throw while filling the form
        // would therefore send the reader to check a connection that is working
        // -- they keep the console.warn above and the "failed" lookup state, and
        // say nothing.
        //
        // In the popup, "came from the transport" means exactly "carries a
        // numeric status". pinboardFetch here is the service-worker proxy at the
        // top of this file, so the real fetch happens in the worker: a dropped
        // connection, an AbortError or a TimeoutError all arrive as a status-0
        // *response*, never as an error with a matching name. Testing for those
        // names here would only ever match a TypeError thrown by the form fill
        // below -- exactly the misattribution this branch exists to avoid. The
        // worker's reason string is the one detail that survives the flattening,
        // which is why the throw above copies it onto .code.
        // The worker folds its own failures to status 0 and sends the HTTP
        // status apart (httpStatus); a direct call carries it as status.
        const lookupFailureText = typeof settings === "object"
          ? pbpBookmarkFailureText(lookupFailure, pbpBookmarkServiceId(settings), t) : "";
        let lookupMessage = "";
        if (lookupFailureText) {
          // Self-hosted: every cause has its own copy. classifyPinboardError
          // would read a 403 challenge as a Pinboard auth failure, and a lost
          // host grant or a 5xx (status 0 from the worker) as "offline".
          lookupMessage = lookupFailureText;
        } else if (e?.code === "account_changed") {
          // The worker refuses to dispatch once the stored token stops matching
          // the one it authorised this call with (background.js's
          // pinboard_api_call handler answers { status: 0, error:
          // "account_changed" }). The save path already names that cause with
          // the auth copy; classifyPinboardError has no branch for it and would
          // read the 0 as offline.
          lookupMessage = t("pinboardErrorAuth");
        } else if (typeof e?.status === "number" && e.status !== 401) {
          // Pass the numeric status, not the Error: classifyPinboardError's
          // response branch requires !("name" in input), which no Error can
          // satisfy (name comes off the prototype), so an Error instance would
          // report every 5xx as "offline".
          lookupMessage = t(classifyPinboardError(e.status));
        }
        if (lookupMessage) {
          showStatus("status-msg", lookupMessage, "error");
          // Marks the duplicate check's card: showSaveError replaces this one,
          // and only this one (not the AI-key or storage card).
          if (window._lastStatusFeedback) window._lastStatusFeedback.lookupFailure = true;
        }
        return { status: "failed", url: lookupUrl };
      }
      return { status: "stale", url: lookupUrl };
    }
  })();
  bookmarkLookup.promise = promise;
  return promise;
}

// linkding with the browser's page information turned off: a new bookmark
// takes its title and Description from the page as linkding read it, in the
// check this lookup already made (no request of its own). Both are then
// known, so the save asks linkding not to scrape them in again. A field the
// user, a restored draft or an AI summary filled keeps its text; a missing
// title (linkding could not read the page) keeps the tab's, and no metadata
// at all (a cached state without it) leaves the Description to linkding.
function pbpPopupApplyServerMetadata(metadata) {
  if (pbpBookmarkServiceId(settings) !== "linkding" || settings.linkdingBrowserMetadata !== false
      || !metadata || typeof metadata !== "object") return;
  if (typeof metadata.title === "string" && metadata.title.trim() && shouldUpdateField("title-input")) {
    $id("title-input").value = metadata.title;
    if (typeof updateCharCount === "function") updateCharCount();
  }
  const input = $id("linkding-description-input");
  if (!Object.hasOwn(metadata, "description") || settings.optAutoDescription === false || _linkdingPageDescription === null || _linkdingDescriptionPending
      || !shouldUpdateField("linkding-description-input") || input.value !== _linkdingPageDescription) return;
  input.value = pbpBookmarkDescriptionLine(typeof metadata.description === "string" ? metadata.description : "");
  _linkdingDescriptionKnown = true;
  _linkdingPageDescription = input.value;
}

// The grey hint in an empty Description box: the popup has no description of
// the page the form holds (it could not read the opened page, the page is a PDF,
// or the form holds another address: a restored draft, a typed URL), so nothing
// will be sent and linkding fills the Description in from the page itself.
// Only where that is so: linkding, the browser's page information in use,
// auto-fill on, the box still the page's own (an existing bookmark's stored
// Description sets _linkdingPageDescription to null). A placeholder never
// shows over text, so a filled box hides it.
function pbpPopupRenderDescriptionHint() {
  const input = $id("linkding-description-input");
  if (!input) return;
  const show = pbpBookmarkServiceId(settings) === "linkding"
    && settings.linkdingBrowserMetadata !== false && settings.optAutoDescription !== false
    && !_linkdingDescriptionKnown && _linkdingPageDescription !== null;
  input.placeholder = show ? t("linkdingDescriptionServerFills") : "";
}
// The duplicate check's own request, without any form work: the cache or the
// prefetch, then the worker's shared lookup, then a direct call. Resolves the
// posts/get-shaped body ({posts}); a failure throws with its status and the
// worker's reason (.code) so the caller can name it. Also the request behind
// the fragment probe below, so both ask the server the same way.
async function pbpPopupLookupPosts(token, lookupUrl, prefetch, forceFresh) {
  const releaseGate = () => {
    if (typeof prefetch?.onLookupDispatched === "function") prefetch.onLookupDispatched();
  };
  try {
    let data;
    if (!forceFresh) {
      try {
        let cached;
        const lookupAccount = pbpBookmarkConnection(typeof settings === "object" ? settings : {pinboardToken:token}).account;
        if (prefetch && prefetch.prefetchUrl === lookupUrl && prefetch.prefetchPromise) {
          cached = await prefetch.prefetchPromise;
        } else {
          cached = await chrome.runtime.sendMessage({ type: "get_bookmark_data", url: lookupUrl, account: lookupAccount });
        }
        if (cached?.account !== lookupAccount) cached = null;
        if (cached?.posts) {
          data = { posts: cached.posts, metadata: cached.metadata ?? null };
          releaseGate();
        }
      } catch (_) { /* swallow-ok: worker cache probe miss falls through to lookup_bookmark */ }
    }
    // K1: a cold miss goes BACK to the worker rather than straight to the
    // network. The worker resolves it through the same status cache and
    // in-flight dedup the toolbar icon uses, so this query and the icon's own
    // check for the same page become one posts/get instead of two competing
    // for the same rate-limit slot, and the answer is cached for the next
    // open (the bare proxy path below never wrote it back). forceFresh keeps
    // the direct call: after a save or delete the cache is exactly what must
    // not be trusted. A worker that cannot answer (rejected sendMessage) just
    // falls through to the direct call, unchanged.
    if (!forceFresh && !data) {
      let workerError = null;
      try {
        const lookupAccount = pbpBookmarkConnection(typeof settings === "object" ? settings : {pinboardToken:token}).account;
        const lookupPromise = chrome.runtime.sendMessage({ type: "lookup_bookmark", url: lookupUrl, account: lookupAccount });
        releaseGate();
        const resolved = await lookupPromise;
        if (resolved?.ok && resolved.account === lookupAccount && Array.isArray(resolved.posts)) {
          data = { posts: resolved.posts, metadata: resolved.metadata ?? null };
        } else if (resolved && resolved.ok === false) {
          // This reply did not travel through _pbpProxyPinboardFetch, so the
          // 401 -> login-screen handoff it owns has to be made here too --
          // otherwise an invalidated token would leave the popup silently
          // stuck on a form it can never submit (the catch below stays quiet
          // on 401 precisely because the login screen is supposed to be up).
          if (resolved.status === 401) resetPinboardSession(token);
          // Same error shape the proxied branch below builds, so the catch
          // names an account switch and a dead network apart either way.
          workerError = new Error(`HTTP ${resolved.status || 0}`);
          workerError.status = resolved.status || 0;
          if (resolved.error) workerError.code = resolved.error;
          if (Number.isInteger(resolved.httpStatus)) workerError.httpStatus = resolved.httpStatus;
        }
        // Deliberate: an `ok:false` reply here always throws below rather than
        // falling through to the direct call, even for reasons the popup could
        // sometimes recover from on its own (e.g. a transient
        // getCurrentPinboardAuth() failure inside the worker). A retry would
        // burn another slot against the 3.1s rate limit for what is likely a
        // one-off hiccup; console.warn("[lookup_bookmark] failed: ...") on the
        // worker side leaves a trail to tell that apart from a real outage in
        // the field. Only a genuinely unreachable worker (rejected
        // sendMessage, caught below) falls through to the direct call.
      } catch (_) { /* swallow-ok: worker unreachable; fall through to direct API call */ }
      if (workerError) throw workerError;
    }
    if (!data) {
      const respPromise = pbpBookmarkServiceId(typeof settings === "object" ? settings : null) === "pinboard"
        ? pinboardFetch(`https://api.pinboard.in/v1/posts/get?url=${enc(lookupUrl)}&auth_token=${token}&format=json`, { priority: 2 })
        : pbpPopupBookmarkApi("lookup", lookupUrl);
      releaseGate();
      const resp = await respPromise;
      // Carry the status on the error so the catch can name the failure
      // (and stay silent on 401, where pinboardFetch already swapped in the
      // login screen). Carry the worker's reason string as well: status 0 is
      // what every proxied failure looks like, so without it an account
      // switch mid-lookup is indistinguishable from a dead network.
      if (!resp.ok || resp.status === 0) {
        const httpError = new Error(`HTTP ${resp.status}`);
        httpError.status = resp.status;
        if (resp.error) httpError.code = resp.error;
        throw httpError;
      }
      data = await resp.json();
    }
    return data;
  } finally {
    releaseGate();
  }
}

// Also refresh the localized date and count after an in-place update or
// a late language load. The archive control is owned by the native form.
function pbpRenderExistingBanner(lookupUrl, generation) {
  const banner = $id("existing-banner");
  const timeStr = existingBookmark.time;
  if (banner) {
    const content = banner.querySelector?.("#existing-info") || banner;
    let info = t("editingExisting");
    const parts = [];
    if (timeStr) {
      const d = new Date(timeStr);
      // Format for the extension UI language, not the browser's: this
      // date is embedded in a t() sentence, and en-US 9/2/2026 beside a
      // German banner is the mismatch users read first. uiLangToBCP47()
      // ends in split("-")[0] over an arbitrary stored tag, so a
      // malformed one can reach Intl and throw -- fall back to the
      // browser default rather than losing the whole banner.
      const dOpts = { year: "numeric", month: "short", day: "numeric" };
      let dateStr;
      try {
        const locale = typeof uiLangToBCP47 === "function" ? uiLangToBCP47() : undefined;
        dateStr = d.toLocaleDateString(locale, dOpts);
      } catch (_) {
        /* swallow-ok: unsupported Intl locale falls back to default toLocaleDateString */
        dateStr = d.toLocaleDateString(undefined, dOpts);
      }
      parts.push(t("savedOnDate", dateStr));
    }
    const tagCount = existingBookmark.tagNames?.length ?? (existingBookmark.tags?.trim() ? existingBookmark.tags.trim().split(/\s+/).length : 0);
    if (tagCount > 0) parts.push(tagCount > 1 ? t("tagCountPlural", String(tagCount)) : t("tagCount", String(tagCount)));
    // Brackets and separator come from the catalogue: CJK UIs use full-width ones.
    if (parts.length) info = t("editingExistingDetails", info, parts.join(t("editingExistingDetailSep")));
    const {bookmarkId} = existingBookmark;
    if (bookmarkId && pbpBookmarkDetailId(pbpBookmarkServiceId(settings), bookmarkId)) {
      const details = document.createElement("span");
      details.textContent = info;
      content.replaceChildren(details);
      const {account} = pbpBookmarkConnection(settings);
      const open = document.createElement("button");
      open.type = "button";
      open.className = "action-link";
      open.textContent = t("bookmarkOpenDetails");
      open.dataset.i18n = "bookmarkOpenDetails";
      pbpBindBookmarkOpen(open, active => {
        if (bookmarkLookup.generation === generation && $id("url-input").value.trim() === lookupUrl) {
          pbpOpenBookmarkView(account, "detail", existingBookmark?.bookmarkId, active);
        }
      });
      content.append(open);
    } else content.textContent = info;
    if (document.body?.dataset?.editMode === "1") pbpAppendEditCancel(content);
    banner.classList.remove("hidden");
  }
}

// ===================== Submit / Delete =====================
function setupSubmit(token) {
  let autoCloseTimer = null;
  // The live auto-close's own cancel (bar + status note + pointer listener),
  // so the Escape handler below undoes all of it, not just the timer.
  let cancelPendingAutoClose = null;
  // Submit state machine: idle -> loading -> success -> idle / loading -> error -> idle (user retry resets)
  const btn = $id("submit-btn");
  if (btn._pbpSubmitBound) return;
  btn._pbpSubmitBound = true;
  // Tab may already have reached search while the save was in flight.
  const usingSearch = () => !!document.activeElement?.closest?.("#search-tools, .search-row");
  document.addEventListener("focusin", () => { if (usingSearch()) cancelPendingAutoClose?.(); });
  const submitAccount = pbpBookmarkConnection(typeof settings === "object" ? settings : {pinboardToken:token}).account;
  let submitErrorResetTimer = null;
  let submitAttemptSeq = 0;
  // Both conflict paths adopt only an answered lookup. Call after any tag
  // rebase, so the last dispatched draft holds the complete reviewed form.
  const rememberReviewedLookup = (status) => {
    if (status !== "found" && status !== "missing") return;
    _popupDraftBase = null;
    pbpRememberPopupDraft();
  };

  // Pinboard takes one API call per 3s and the bookmark lookup made on open
  // already spent the slot, so a save can sit at "Saving…" for 2-3s with
  // nothing wrong. Past 800ms the status line says why (critique 2026-10-21).
  // linkding has no rate limit, but a save on a #fragment address can wait up
  // to 3 s for the duplicate probe; past 800ms that wait is named too.
  let saveWaitNoteTimer = null;
  let saveWaitNoteDue = false;
  let saveWaitingForProbe = false;
  function hideSaveWaitNote() {
    const statusEl = $id("status-msg");
    if (statusEl?.dataset?.saveWait) {
      // Only take the note down if nothing has replaced it since.
      if (statusEl.textContent === t("saveWaitRateLimit") || statusEl.textContent === t("saveWaitFragmentProbe")) statusEl.classList.add("hidden");
      delete statusEl.dataset.saveWait;
    }
  }
  function showSaveWaitNote() {
    if (!btn.classList.contains("loading")) return;
    const key = pbpBookmarkServiceId(settings) === "pinboard" ? "saveWaitRateLimit"
      : saveWaitingForProbe ? "saveWaitFragmentProbe" : "";
    if (!key) return;
    showStatus("status-msg", t(key), "info");
    const el = $id("status-msg");
    if (el?.dataset) el.dataset.saveWait = "1";
  }
  // The click handler brackets its #fragment probe wait with these.
  function setSaveWaitingForProbe(waiting) {
    saveWaitingForProbe = waiting;
    if (waiting) { if (saveWaitNoteDue) showSaveWaitNote(); }
    else if (pbpBookmarkServiceId(settings) !== "pinboard") hideSaveWaitNote();
  }
  function setSubmitState(state, label) {
    globalThis.pbpNativeBookmarks?.saving(state === "loading");
    clearTimeout(saveWaitNoteTimer);
    saveWaitNoteTimer = null;
    saveWaitNoteDue = false;
    saveWaitingForProbe = false;
    hideSaveWaitNote();
    // The width stays content-adaptive, but a save cycle (Save -> Saving… ->
    // Saved! / Retry -> Save) must not make the button jump back and forth
    // under the pointer (critique 2026-10-19): min-width only ever grows to
    // the widest label shown so far.
    const widthBefore = btn.getBoundingClientRect().width;
    btn.classList.remove("loading", "saved-success", "save-error");
    // A late dictionary refresh must not overwrite a transient save label.
    const transient = {loading:"saving", success:"savedSuccess", error:"saveRetry"};
    btn.setAttribute("data-i18n",label ? "" : transient[state] || "");
    if (state === "loading") {
      btn.disabled = true;
      btn.classList.add("loading");
      btn.textContent = label || t("saving");
      saveWaitNoteTimer = setTimeout(() => {
        saveWaitNoteTimer = null;
        saveWaitNoteDue = true;
        showSaveWaitNote();
      }, 800);
    } else if (state === "success") {
      btn.disabled = false;
      btn.classList.add("saved-success");
      btn.textContent = label || t("savedSuccess");
    } else if (state === "error") {
      btn.disabled = false;
      btn.classList.add("save-error");
      btn.textContent = label || t("saveRetry");
    } else { // idle
      btn.disabled = false;
      const currentUrl = $id("url-input").value.trim();
      const key = bookmarkLookup.status === "found" && bookmarkLookup.url === currentUrl && bookmarkLookup.formLoaded ? "update" : "submit";
      btn.setAttribute("data-i18n",key);
      btn.textContent = t(key);
      updateCharCount();
    }
    const widest = Math.max(parseFloat(btn.style.minWidth) || 0, widthBefore, btn.getBoundingClientRect().width);
    if (widest > 0) btn.style.minWidth = widest + "px";
  }

  $id("submit-btn").addEventListener("click", async () => {
    if (globalThis.pbpNativeBookmarks?.busy()) return;
    cancelPendingAutoClose?.();
    const submitAttempt = ++submitAttemptSeq;
    const ownsSubmitUi = () => submitAttempt === submitAttemptSeq;
    // Snapshotted here, not re-read in the success branch: save is an await
    // chain and the user can keep typing in tags-input while it runs. Reading
    // it late would report a draft that was submitted (or cleared) meanwhile.
    const tagDraftAtClick = ($id("tags-input")?.value || "").trim();
    const url = $id("url-input").value.trim();
    const reviewedAtClick = bookmarkLookup.status === "found"
      && bookmarkLookup.url === url
      && bookmarkLookup.formLoaded;
    // Whether the #fragment probe had already answered when this press came:
    // a notice the user could see (or chose past with "Save as new") does
    // not stop the save; one that comes up while this save waits does.
    const fragmentProbeAtClick = bookmarkLookup.url === url ? bookmarkLookup.fragmentProbe || null : null;
    const fragmentProbeSettledAtClick = !!fragmentProbeAtClick?.settled;
    clearTimeout(submitErrorResetTimer);
    clearSaveError();
    setSubmitState("loading");

    if (!url || !$id("title-input").value) {
      showStatus("status-msg", t("urlAndTitleRequired"), "error");
      setSubmitState("idle");
      return;
    }
    let lookupGenerationAtSave = null;
    try {
      const lookupMatches = bookmarkLookup.url === url;
      let lookupGenerationAtWait = bookmarkLookup.generation;
      if (bookmarkLookup.status === "pending" && lookupMatches && bookmarkLookup.promise) {
        await bookmarkLookup.promise;
      } else if (!lookupMatches || bookmarkLookup.status === "idle" || bookmarkLookup.status === "failed" || (bookmarkLookup.status === "pending" && !bookmarkLookup.promise)) {
        const lookupPromise = checkExistingBookmark(token, url);
        lookupGenerationAtWait = bookmarkLookup.generation;
        await lookupPromise;
      }
      if (!ownsSubmitUi()) return;
      if (globalThis.pbpNativeBookmarks?.busy()) { setSubmitState("idle"); return; }
      if (bookmarkLookup.generation !== lookupGenerationAtWait || bookmarkLookup.url !== url || $id("url-input").value.trim() !== url) {
        setSubmitState("idle");
        return;
      }
      // The same page saved without its #fragment: the notice decides, not this press.
      const fragmentProbeWait = pbpFragmentProbeWait(fragmentProbeAtClick, fragmentProbeSettledAtClick);
      if (fragmentProbeWait) {
        setSaveWaitingForProbe(true);
        let probeStopped = false;
        try { probeStopped = await fragmentProbeWait; }
        finally { if (ownsSubmitUi()) setSaveWaitingForProbe(false); }
        if (probeStopped) {
          if (ownsSubmitUi()) setSubmitState("idle");
          return;
        }
        if (!ownsSubmitUi()) return;
        if (bookmarkLookup.generation !== lookupGenerationAtWait || bookmarkLookup.url !== url || $id("url-input").value.trim() !== url) {
          setSubmitState("idle");
          return;
        }
      }

      const savePolicy = pbpPopupSavePolicy({
        lookupStatus: bookmarkLookup.status,
        lookupUrl: bookmarkLookup.url,
        currentUrl: url,
        formLoaded: bookmarkLookup.formLoaded,
        reviewedAtClick,
        service: pbpBookmarkServiceId(settings),
      });
      if (!savePolicy.allow) {
        if (savePolicy.reason === "review_required") {
          // Not a state label: nothing was saved and the user has to press again.
          showStatus("status-msg", t("saveNeedsReview"), "info");
          setSubmitState("idle");
        } else if (savePolicy.reason === "lookup_failed") {
          // Self-hosted: nothing is sent or queued. The form stays as it is
          // and the next press runs the duplicate check again.
          showSaveError(pbpLookupStopFailure(bookmarkLookup.failure));
          setSubmitState("idle");
        } else {
          showSaveError({ reason: "lookup" });
          setSubmitState("error");
          submitErrorResetTimer = setTimeout(() => { if (btn.classList.contains("save-error")) setSubmitState("idle"); }, 3000);
        }
        return;
      }

      lookupGenerationAtSave = bookmarkLookup.generation;
      const {
        url: saveUrl,
        title,
        extended,
        summary,
        descriptionKnown,
        sharedExplicit,
        sharedRevision,
        tags,
        isPrivate,
        isReadLater,
        archiveRequested,
      } = {
        url: $id("url-input").value.trim(),
        title: $id("title-input").value,
        extended: $id("description-input").value,
        summary: $id("linkding-description-input").value,
        descriptionKnown: pbpPopupDescriptionKnown(),
        sharedExplicit: _linkdingSharedExplicit,
        sharedRevision: _linkdingSharedRevision,
        tags: currentTags.slice(),
        isPrivate: $id("private-check").checked,
        isReadLater: $id("readlater-check").checked,
        archiveRequested: $id("archive-check").checked,
      };
      if (!ownsSubmitUi()
          || bookmarkLookup.generation !== lookupGenerationAtSave
          || bookmarkLookup.url !== saveUrl
          || saveUrl !== url) {
        setSubmitState("idle");
        return;
      }
      if (!saveUrl || !title) {
        showStatus("status-msg", t("urlAndTitleRequired"), "error");
        setSubmitState("idle");
        return;
      }
      if (pbpBookmarkTitleTooLong(title, pbpBookmarkServiceId(settings))) {
        showStatus("status-msg", t("titleTooLong", String(pbpBookmarkLimits(pbpBookmarkServiceId(settings)).title)), "error", { remedy: true });
        setSubmitState("idle");
        return;
      }
      // Where this popup's AI summary block sits in the submitted notes (null:
      // none it owns; undefined: it cannot tell, e.g. the AI summary UI is off,
      // and the message then carries no range). The worker records it once
      // these notes are delivered, for every save path alike; it travels
      // beside the intent, so offline records keep only their listed fields.
      const summaryOwnership =
        typeof pbpAiSummaryOwnershipSnapshot === "function"
          ? pbpAiSummaryOwnershipSnapshot(extended)
          : undefined;
      // An update writes the Description only when the user changed the text
      // the loaded one was shown as, so a value another client wrote after the
      // lookup is not overwritten with the one this popup loaded.
      const descriptionUnchanged = savePolicy.mode === "update" && typeof existingBookmark?.summary === "string"
        && !pbpBookmarkDescriptionChanged(summary, existingBookmark.summary);
      const intent = {
        mode: savePolicy.mode,
        url: saveUrl,
        title,
        notes: extended,
        ...(pbpBookmarkServiceId(settings) === "linkding" ? { ...(descriptionKnown && !descriptionUnchanged ? { summary: pbpBookmarkDescriptionText(summary) } : {}), sharedExplicit } : {}),
        tags: pbpSerializeIntentTags(tags, pbpBookmarkServiceId(settings)),
        private: isPrivate,
        toread: isReadLater,
        archive: _archiveUserTouched ? archiveRequested : undefined,
      };
      if (savePolicy.mode === "update") {
        intent.time = existingBookmark?.time;
      }
      const popupDraft = _popupDraftContext ? { pageUrl: _popupDraftContext.pageUrl,
        incognito: _popupDraftContext.incognito, expectedDraft: pbpPopupDraftSnapshot() } : null;
      let sharingIntentConsumed = false;
      const formMatchesSubmitted = () => (
        $id("title-input").value === title
        && $id("description-input").value === extended
        && (pbpBookmarkServiceId(settings) !== "linkding" || $id("linkding-description-input").value === summary)
        && $id("private-check").checked === isPrivate
        && (pbpBookmarkServiceId(settings) !== "linkding" || ($id("share-check").checked === !isPrivate && _linkdingSharedExplicit === (sharingIntentConsumed ? false : sharedExplicit) && _linkdingSharedRevision === sharedRevision))
        && $id("readlater-check").checked === isReadLater
        && $id("archive-check").checked === archiveRequested
        && $id("tags-input").value.trim() === ""
        && currentTags.length === tags.length
        && currentTags.every((tag, index) => tag === tags[index])
      );
      // An update is checked against the bookmark as this form loaded it. If it
      // has changed elsewhere since, the form takes the new one and keeps what
      // the user edited, so the edits made so far are put back then.
      const expectedVersion = savePolicy.mode === "update" && pbpBookmarkServiceId(settings) !== "pinboard"
        && typeof pbpPopupExpectedVersion === "function" ? pbpPopupExpectedVersion(url) : undefined;
      const dirtyAtSubmit = { ...fieldDirtyFlags };
      const tagsTouchedAtSubmit = _tagsUserTouched;
      // The tag list the user's tag changes are made on (a restored draft's
      // own base, else the lookup's); null when not known.
      const loadedTagsAtSubmit = typeof pbpPopupLoadedTagNames === "function" ? pbpPopupLoadedTagNames(url) : null;
      // The text fields as the form loaded them, to tell a field changed on
      // both sides; unknown (null) for a restored draft's edits.
      const loadedFieldsAtSubmit = expectedVersion !== undefined && !(_popupDraftBase && _popupDraftBase.url === url) && existingBookmark
        ? { "title-input": existingBookmark.description, "description-input": existingBookmark.extended,
          "linkding-description-input": typeof existingBookmark.summary === "string" ? pbpBookmarkDescriptionText(existingBookmark.summary) : undefined }
        : null;
      // Pending delivery does not commit the form. Preserve its dirty flags
      // through failures, queued writes and abandoned account/URL contexts.
      const fieldsAtSubmit = Object.fromEntries(Object.keys(fieldDirtyFlags).map(id => {
        const el = $id(id);
        return [id, { value: el.value, checked: el.checked }];
      }));

      // Host permission first: without it the background's archive call returns
      // at wayback.js's own permissions gate, so the indicator would claim an
      // archive the user could only disprove in the options archive log.
      const archiveIndicatorRequested = _waybackHostGranted
        && (savePolicy.mode !== "merge" || intent.archive !== undefined)
        && pbpWaybackShouldArchive({
          enabled: settings.waybackArchiveEnabled === true,
          skipPrivate: settings.waybackSkipPrivate !== false,
          isPrivate,
          force: false,
          override: intent.archive,
        });
      let attemptsStored = {};
      if (archiveIndicatorRequested) {
        try { attemptsStored = await chrome.storage.local.get("_waybackAttempts"); } catch (e) { console.warn("[popup] wayback attempts read failed:", e?.name); }
      }
      if (!ownsSubmitUi() || bookmarkLookup.generation !== lookupGenerationAtSave || $id("url-input").value.trim() !== url) {
        if (ownsSubmitUi()) setSubmitState("idle");
        return;
      }
      // The opened tab, as it showed its page: with linkding's SingleFile
      // switch on, the worker runs SingleFile on it after a create, if it still
      // shows that page. Only when the form holds that page: a typed address or
      // a restored draft of another one is not what SingleFile would save, so
      // linkding keeps making its own snapshot of it.
      const openedTab = typeof _activeTabAtOpen === "object" ? _activeTabAtOpen : null;
      const singleFileTab = Number.isInteger(openedTab?.id) && typeof openedTab.url === "string"
        && typeof pbpPopupFormHoldsOpenedPage === "function" && pbpPopupFormHoldsOpenedPage()
        ? { id: openedTab.id, url: openedTab.url } : null;
      const organize = globalThis.pbpNativeBookmarks?.changes();
      const result = await chrome.runtime.sendMessage({ type: "save_intent", intent, account: submitAccount, popupDraft, summaryRange: summaryOwnership,
        ...(organize ? {organize} : {}),
        ...(singleFileTab ? { singleFileTab } : {}), ...(expectedVersion !== undefined ? { expectedVersion } : {}) });
      if (!result || typeof result !== "object" || typeof result.status !== "string") {
        throw new Error("invalid save response");
      }
      if (result.status === "failed" && result.reason === "not_logged_in" && pbpBookmarkServiceId(settings) === "pinboard") {
        if (!await resetPinboardSession(token) && ownsSubmitUi()) {
          showStatus("status-msg", t("pinboardErrorAuth"), "error", { remedy: true });
          setSubmitState("idle");
        }
        return;
      }
      if (!ownsSubmitUi() || bookmarkLookup.generation !== lookupGenerationAtSave || $id("url-input").value.trim() !== url) {
        if (ownsSubmitUi()) setSubmitState("idle");
        return;
      }

      // Keep the choices in the draft while the form is absent, including
      // edits typed during the membership request. A partial create now has
      // a real ID. Reuse the same identity checks as a reopened popup.
      async function reviewReload(bookmarkId, latest) {
        if (organize) {
          globalThis.pbpNativeBookmarks.stageDraft(submitAccount,url,{...organize,bookmarkId});
          if (bookmarkId !== organize.bookmarkId) pbpRememberPopupDraft({reconcileChoices:true});
        }
        const prefetch = latest ? { prefetchUrl: url, prefetchPromise: Promise.resolve({
          posts:[latest], account:submitAccount, metadata:result.latestMetadata
        }) } : null;
        const lookup = checkExistingBookmark(token,url,prefetch,!latest,undefined,result.reason === "changed_elsewhere");
        const generation = bookmarkLookup.generation;
        const current = () => bookmarkLookup.generation === generation && bookmarkLookup.url === url
          && $id("url-input").value.trim() === url;
        const loaded = await lookup;
        if (!ownsSubmitUi()) return null;
        if (!current()) { setSubmitState("idle"); return null; }
        return loaded;
      }

      if (result.status === "failed" && result.reason === "changed_elsewhere") {
        // Nothing was written. The form takes the bookmark as the server holds
        // it now (using the worker's row, or a fresh lookup if unavailable):
        // the fields the user left alone show the new values, the ones
        // they changed keep their text, and their tag changes are made on the
        // new tags. Their next press saves on top of that version.
        for (const id of Object.keys(fieldDirtyFlags)) fieldDirtyFlags[id] = fieldDirtyFlags[id] || dirtyAtSubmit[id] === true;
        _tagsUserTouched = _tagsUserTouched || tagsTouchedAtSubmit;
        const latest = result.latestPost && typeof result.latestPost === "object" ? result.latestPost : null;
        const reloaded = await reviewReload(organize?.bookmarkId,latest);
        if (!reloaded) return;
        if (reloaded.status === "found") {
          currentTags = pbpRebaseLoadedTags(loadedTagsAtSubmit, currentTags, existingBookmark?.tagNames);
          renderTags();
        }
        rememberReviewedLookup(reloaded.status);
        // A field the user edited that the server now holds differently (and,
        // when known, differently from what the form loaded) keeps the user's
        // text; the server's value is named so the next press is made knowing it.
        const theirs = reloaded.status === "found" && existingBookmark ? pbpPopupServerFieldNotes(fieldDirtyFlags, loadedFieldsAtSubmit) : "";
        const notice = t(result.unverified ? "saveNeedsReview" : "bookmarkChangedElsewhere") + (theirs ? " " + theirs : "");
        if (reloaded.choicesLost) pbpShowDraftStatus(notice + " " + t("bookmarkCheckChoices"));
        else showStatus("status-msg", notice, "info");
        setSubmitState("idle");
        return;
      }

      if (result.status === "queued") {
        showSaveQueued(result);
        setSubmitState("idle");
        try { if (window.PPOffline) await window.PPOffline.refresh(); } catch (e) { console.warn("[popup] offline bar refresh failed:", e?.name); }
        return;
      }

      // A linkding create stopped by a tag the server cannot store has written
      // the bookmark before its tags, so it may be left behind like a partial
      // save: the user shortens the tag and saves again from this form.
      if (result.status === "failed" && (result.reason === "partial" || result.reason === "tag_too_long")) {
        // Keep local edits and load the new ID/version so a retry updates the saved record.
        Object.keys(fieldDirtyFlags).forEach(id => { fieldDirtyFlags[id] = true; });
        _tagsUserTouched = true;
        _popupDraftBase = null;
        if (!await reviewReload(result.bookmarkId)) return;
        setSubmitState("idle"); showSaveError(result);
        if (result.reason === "tag_too_long") markInvalidTag(result.tag);
        return;
      }

      if (result.status === "skipped" || (result.status === "failed" && result.reason === "conflict")) {
        // An update's edits are put back before the recheck, as for
        // changed_elsewhere: if the bookmark is gone, the missing lookup may
        // prefill from server metadata, which must not replace what the user
        // typed and is about to save again.
        if (savePolicy.mode === "update") {
          for (const id of Object.keys(fieldDirtyFlags)) fieldDirtyFlags[id] = fieldDirtyFlags[id] || dirtyAtSubmit[id] === true;
          _tagsUserTouched = _tagsUserTouched || tagsTouchedAtSubmit;
        }
        const conflictLookupPromise = checkExistingBookmark(token, url, null, true, tags);
        const conflictLookupGeneration = bookmarkLookup.generation;
        const conflictLookup = await conflictLookupPromise;
        if (!ownsSubmitUi()) return;
        if (bookmarkLookup.generation !== conflictLookupGeneration || bookmarkLookup.url !== url || $id("url-input").value.trim() !== url) {
          setSubmitState("idle");
          return;
        }
        rememberReviewedLookup(conflictLookup.status);
        if (conflictLookup.status === "found") {
          // Same shape as review_required: the save did not land, press again.
          showStatus("status-msg", t("saveNeedsReview"), "info");
          setSubmitState("idle");
          return;
        }
        if (savePolicy.mode === "update" && conflictLookup.status === "missing") {
          // The bookmark being updated was deleted elsewhere. Say so and offer
          // no Retry: the form is now a new bookmark's, and only the user's own
          // next Save, after reading this, may create it again.
          showStatus("status-msg", t("bookmarkDeletedElsewhere"), "info");
          setSubmitState("idle");
          return;
        }
        if (pbpBookmarkServiceId(settings) !== "pinboard" && conflictLookup.status === "failed") {
          // Whether the bookmark exists is unknown again: no Retry, which
          // would create or update blind; the next press checks first.
          showSaveError(pbpLookupStopFailure(bookmarkLookup.failure));
          setSubmitState("idle");
          return;
        }
        showSaveError({ reason: "lookup" });
        setSubmitState("error");
        submitErrorResetTimer = setTimeout(() => { if (btn.classList.contains("save-error")) setSubmitState("idle"); }, 3000);
        return;
      }

      if (result.status === "saved") {
        // Commit only fields still equal to the delivered snapshot; later
        // edits must survive the fresh lookup after a create/merge.
        for (const [id, submitted] of Object.entries(fieldsAtSubmit)) {
          const el = $id(id);
          if (el.value === submitted.value && el.checked === submitted.checked) fieldDirtyFlags[id] = false;
        }
        if (currentTags.length === tags.length && currentTags.every((tag, i) => tag === tags[i])
            && $id("tags-input").value.trim() === "") _tagsUserTouched = false;
        // A successful delivery consumes only this click's sharing choice.
        // Controls remain editable during I/O: a newer toggle, even back to
        // the same value, belongs to the next save and keeps its provenance.
        if (pbpBookmarkServiceId(settings) === "linkding" && _linkdingSharedRevision === sharedRevision) {
          _linkdingSharedExplicit = false;
          sharingIntentConsumed = true;
        }
        // The Description this save carried (or left as it was) is now the
        // stored one; a later draft leaves it to the next lookup. A newer
        // edit made while the save was in flight is still pending.
        if (pbpBookmarkServiceId(settings) === "linkding" && $id("linkding-description-input").value === summary) {
          _linkdingDescriptionPending = false;
        }
        if (formMatchesSubmitted()) {
          _popupDraftEdited = false;
          _popupDraftRestored = false;
          _popupDraftRestoredFields = new Set();
          _popupDraftSummaryAi = "";
          _popupDraftLastSnapshot = "";
          _popupDraftChangedFields.clear();
        } else if (pbpBookmarkServiceId(settings) === "linkding" && typeof pbpRememberPopupDraft === "function") {
          // The worker may have cleared an identical submitted snapshot;
          // retain later edits with their current, possibly consumed marker.
          _popupDraftLastSnapshot = "";
          pbpRememberPopupDraft();
        }
        if (typeof saveLastUsedTags === "function") saveLastUsedTags(tags, submitAccount);
        _popupDraftBase = null;
        if (savePolicy.mode === "update") {
          existingBookmark = {
            href: url,
            ...(existingBookmark?.bookmarkId ? {bookmarkId:result.bookmarkId ?? existingBookmark.bookmarkId} : {}),
            description: title,
            extended,
            // The Description as this popup last knew it: the line it just
            // wrote, or the loaded one it left alone.
            ...(pbpBookmarkServiceId(settings) === "linkding" ? { summary: intent.summary ?? existingBookmark?.summary }
              : pbpBookmarkServiceId(settings) === "karakeep" ? {summary:result.summary ?? existingBookmark?.summary,
                favourited:result.favourited ?? existingBookmark?.favourited} : {}),
            ...(typeof result.archived === "boolean" ? {archived:result.archived} : {}),
            tags: tags.join(" "),
            tagNames: tags.slice(),
            shared: isPrivate ? "no" : "yes",
            toread: isReadLater ? "yes" : "no",
            time: intent.time,
            // The saved state the next update must still match.
            ...(typeof result.version === "string" ? { version: result.version } : {}),
          };
          globalThis.pbpNativeBookmarks?.saved(existingBookmark);
          if (existingBookmark.bookmarkId) pbpRenderExistingBanner(url,lookupGenerationAtSave);
        } else {
          checkExistingBookmark(token, url, null, true, tags);
        }
        if (settings.optShowRecent && pbpBookmarkServiceId(settings) !== "pinboard") void fetchRecentBookmarks(token);
        showStatus("status-msg", result.mutation === "merged"
          ? pbpBookmarkMergedText(pbpBookmarkServiceId(settings), t)
          : savePolicy.mode === "update" && result.mutation === "updated" ? t("bookmarkUpdated") : t("bookmarkSaved"), "success");
        setSubmitState("success");
        // Optimistic archive indicator (cosmetic only, never blocks save or auto-close)
        // The dedup window is per bookmark account, so probe _waybackAttempts with
        // wayback.js's own composite key -- a bare URL never matches a stored entry
        // and would show the indicator on saves the background will dedup-skip.
        try {
          const attempts = attemptsStored?._waybackAttempts || {};
          if (archiveIndicatorRequested
            && typeof pbpWaybackShouldAttempt === "function" && typeof pbpWaybackAttemptKey === "function"
            && pbpWaybackShouldAttempt(attempts, pbpWaybackAttemptKey(submitAccount, url), Date.now())) {
            const statusEl = $id("status-msg");
            if (statusEl) {
              const indicator = document.createElement("span");
              indicator.className = "wayback-indicator";
              indicator.textContent = t("archiveRequested");
              statusEl.appendChild(document.createTextNode(" · "));
              statusEl.appendChild(indicator);
            }
          }
        } catch (e) { console.warn("[popup] archive indicator render failed:", e?.name); }
        // Tell, don't auto-submit: the draft the user was mid-typing at click
        // time never made it into currentTags (Enter/Tab/Space/comma are the
        // only submit gestures). Say so instead of silently dropping it or
        // guessing whether they meant the literal text or an autocomplete
        // candidate. Plain text only -- no new class, so this never touches
        // popup.css or the ui-vocabulary registry.
        if (tagDraftAtClick) {
          try {
            const statusEl = $id("status-msg");
            if (statusEl) {
              const tagDraftNote = document.createElement("span");
              tagDraftNote.textContent = t("tagDraftUnsaved");
              statusEl.appendChild(document.createTextNode(" · "));
              statusEl.appendChild(tagDraftNote);
            }
          } catch (e) { console.warn("[popup] unsaved tag draft note render failed:", e?.name); }
        }
        // The bookmark is saved either way; SingleFile not answering only
        // means no snapshot, so say it beside the success and stay open.
        const singleFileSilent = result.singleFile === "failed";
        if (singleFileSilent) {
          try { showSaveWarning(t("singleFileNoResponse")); } catch (e) { console.warn("[popup] SingleFile warning render failed:", e?.name); }
        }
        // A merge tells the user what the service did to a bookmark it already
        // had, so the popup stays open for it (user decision 2026-11-02).
        if (settings.optAutoCloseAfterSave && !usingSearch() && !tagDraftAtClick && !singleFileSilent && result.mutation !== "merged" && formMatchesSubmitted()) {
          const autoCloseGeneration = bookmarkLookup.generation;
          const bar = document.createElement("div");
          bar.className = "auto-close-bar";
          bar.setAttribute("aria-hidden", "true");
          document.body.appendChild(bar);
          // The bar is visual only: say it in the live status line too, or a
          // screen-reader user just finds the popup gone (critique 2026-10-19).
          const closingNote = document.createElement("span");
          closingNote.textContent = " · " + t("autoClosing");
          $id("status-msg")?.appendChild(closingNote);
          autoCloseTimer = setTimeout(() => {
            autoCloseTimer = null;
            cancelPendingAutoClose = null;
            document.removeEventListener("pointermove", onAutoCloseMove);
            if (ownsSubmitUi()
                && bookmarkLookup.generation === autoCloseGeneration
                && bookmarkLookup.url === url
                && $id("url-input").value.trim() === url
                && !globalThis.pbpNativeBookmarks?.changes() && formMatchesSubmitted()) {
              window.close();
            } else {
              bar.remove();
              closingNote.remove();
            }
          }, 1800);
          // Interaction cancels the auto-close outright -- there is no pause
          // state, so the bar never shows a countdown that is not running.
          // Pointer movement counts as interaction, not just a click: reaching
          // for the popup to read it is exactly when you do not want it to
          // vanish. It needs a distance threshold, though, because the popup
          // opens under a cursor that is already resting on the toolbar button,
          // and the stray move that lands there must not cancel anything --
          // otherwise the feature would never fire for anyone.
          const cancelAutoClose = () => {
            clearTimeout(autoCloseTimer);
            autoCloseTimer = null;
            cancelPendingAutoClose = null;
            bar.remove();
            closingNote.remove();
            document.removeEventListener("pointermove", onAutoCloseMove);
            document.removeEventListener("mousedown", cancelAutoClose);
          };
          cancelPendingAutoClose = cancelAutoClose;
          let moveOrigin = null;
          const onAutoCloseMove = (e) => {
            if (!moveOrigin) { moveOrigin = { x: e.clientX, y: e.clientY }; return; }
            if (Math.abs(e.clientX - moveOrigin.x) < 8 && Math.abs(e.clientY - moveOrigin.y) < 8) return;
            cancelAutoClose();
          };
          document.addEventListener("pointermove", onAutoCloseMove);
          document.addEventListener("mousedown", cancelAutoClose, { once: true });
        }
        setTimeout(() => { if (btn.classList.contains("saved-success")) setSubmitState("idle"); }, 1200);
        return;
      }

      if (result?.status === "failed" && result.reason === "duplicate_unknown") {
        // The worker's own duplicate check before writing got no answer: the
        // same stop as lookup_failed above, so Save stays Save, not Retry.
        showSaveError(result);
        setSubmitState("idle");
        return;
      }
      showSaveError(result?.status === "failed" ? result : null);
      setSubmitState("error");
    } catch (e) {
      if (!ownsSubmitUi() || (lookupGenerationAtSave !== null && (bookmarkLookup.generation !== lookupGenerationAtSave || $id("url-input").value.trim() !== url))) {
        if (ownsSubmitUi()) setSubmitState("idle");
        return;
      }
      console.warn("[popup] save threw:", e?.name, e?.message);
      showSaveError(null);
      setSubmitState("error");
    }
    // Auto-recover to idle so Ctrl+Enter keeps working after a visible error
    submitErrorResetTimer = setTimeout(() => {
      if (btn.classList.contains("save-error")) setSubmitState("idle");
    }, 3000);
  });

  document.addEventListener("keydown", function onPopupShortcut(e) {
    if (e.key !== "Escape" && typeof cancelPendingAutoClose === "function") cancelPendingAutoClose();
    // Candidate selection can bubble here even after the field's own IME guard.
    if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || _activeConfirmPopover) return;
    if (e.key === "Enter" && e.target?.closest?.("#existing-banner, #native-bookmark, .quick-actions")
        && pbpBookmarkServiceId(settings) !== "pinboard") return;
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      const mainSection = $id("main-section");
      if (!mainSection.classList.contains("hidden")) {
        e.preventDefault();
        if (e.repeat) return;
        $id("submit-btn").click();
      }
    } else if (e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && e.key === "Enter") {
      const mainSection = $id("main-section");
      if (mainSection.classList.contains("hidden")) return;
      // In the notes, Shift+Enter is a line break, as in every text box: it
      // must not spend tokens and write a summary into the words being typed
      // (critique 2026-10-19). Everywhere else it stays the AI shortcut.
      if (e.target && e.target.tagName === "TEXTAREA") return;
      // Gate on the same two display toggles showMain() reads: a hidden action
      // must not stay reachable from the keyboard, or a feature the user turned
      // off still spends tokens and writes into fields they cannot see. With
      // both off the key keeps its browser default (no preventDefault).
      const wantSummary = settings.optShowAiSummary !== false;
      const wantTags = settings.optShowAiTags !== false;
      if (!wantSummary && !wantTags) return;
      e.preventDefault();
      // Shift+Enter fires AI summary AND tags together. They share one combined
      // API call: whichever runs first issues the combined request and caches the
      // other half, so the second is an instant cache hit (one call fills both).
      // Already-present halves re-render from cache; re-roll uses the regenerate links.
      const runs = [];
      if (wantSummary && typeof doAISummary === "function") runs.push(doAISummary(false));
      if (wantTags && typeof doAITags === "function") runs.push(doAITags(false));
      // Each op reports only itself, so the summary's "generated" line used to
      // stand for both. When both came back freshly generated, say so
      // (critique 2026-10-20); a cache hit or a failure keeps its own line.
      if (runs.length === 2) {
        Promise.all(runs).then(([summaryDone, tagsDone]) => {
          if (summaryDone === true && tagsDone === true) {
            showStatus("status-msg", t("aiSummaryTagsGenerated"), "success");
          }
        }, () => {});
      }
    } else if (e.key === "Escape") {
      // No .del-confirm-popover branch here any more: the delete confirm is
      // a shared showConfirmPopover() now, and that helper installs its own
      // capture-phase Escape handler with stopImmediatePropagation -- it
      // closes the popover before this bubble-phase listener ever runs, so a
      // branch here could only ever be dead code that looks live.
      // Escape cancels a pending auto-close the same way a pointer does: the
      // "closing" note in the status line goes with the bar (critique
      // 2026-10-19 -- it used to stay, announcing a close that never came).
      if (autoCloseTimer) { if (cancelPendingAutoClose) cancelPendingAutoClose(); else { clearTimeout(autoCloseTimer); autoCloseTimer = null; } return; }
      const tagsInput = $id("tags-input");
      if (tagsInput && document.activeElement === tagsInput) return;
      window.close();
    }
  });

  $id("delete-btn").addEventListener("click", () => {
    const delBtn = $id("delete-btn");
    const deleteUrl = $id("url-input").value.trim();
    if (bookmarkLookup.status !== "found" || bookmarkLookup.url !== deleteUrl || !bookmarkLookup.formLoaded) return;
    const deleteGeneration = bookmarkLookup.generation;
    const ownsDeleteForm = () => bookmarkLookup.generation === deleteGeneration
      && bookmarkLookup.status === "found"
      && bookmarkLookup.url === deleteUrl
      && bookmarkLookup.formLoaded
      && $id("url-input").value.trim() === deleteUrl;

    // The shared helper, not a hand-built popover. This handler used to
    // assemble its own .del-confirm-popover DOM -- a second confirm system
    // living beside showConfirmPopover(), with its own anchoring (a child of
    // the Delete button), its own dismiss/animation code, its own CSS across
    // three theme layers, and its own !important overrides. The comment on
    // the recent-bookmark delete right below already said what the intent
    // was: "matching the other destructive actions". Now it does.
    showConfirmPopover(delBtn, {
      msg: t("confirmDelete"),
      yesText: t("delete"),
      noText: t("cancel"),
      onConfirm: async () => {
        if (!ownsDeleteForm()) return;
        delBtn.setAttribute("data-i18n","deleting");
        delBtn.disabled = true; delBtn.classList.add("loading"); delBtn.textContent = t("deleting");
        try {
          const resp = await pbpPopupBookmarkApi("delete", deleteUrl);
          // bookmark_api failures carry status + error code and no data, so every
          // failure is named from those, never from a result_code that is not there.
          const deleteService = pbpBookmarkServiceId(settings);
          if (!resp.ok) {
            // Pinboard: "" means the session was reset and the login screen is loading.
            const failure = deleteService === "pinboard" ? await pbpPinboardDeleteFailureText(resp) : pbpDeleteFailureText(resp, deleteService);
            if (failure && ownsDeleteForm()) showStatus("status-msg", failure, "error");
            return;
          }
          const data = await resp.json();
          const deleted = data.result_code === "done" || data.result_code === "item not found";
          // Promise form: an unhandled rejection here (no receiver) would
          // escape this handler entirely.
          if (deleted) chrome.runtime.sendMessage({ type: "bookmark_deleted", url: deleteUrl, account: submitAccount })?.catch?.(() => { /* swallow-ok: fire-and-forget worker cache invalidation */ });
          if (!ownsDeleteForm()) return;
          if (deleted) {
            invalidateBookmarkLookup();
            const clearedGeneration = bookmarkLookup.generation;
            showStatus("status-msg", t("deleted"), "success");
            setTimeout(() => {
              if (bookmarkLookup.generation === clearedGeneration && $id("url-input").value.trim() === deleteUrl) window.close();
            }, 800);
          } else showStatus("status-msg", pbpDeleteCodeText(data), "error");
        } catch (e) {
          console.warn("[popup] bookmark delete failed:", e?.name);
          if (typeof pbpRecordDiagError === "function") pbpRecordDiagError({ surface: "popup", op: "bookmark_delete", code: "network", errorName: e?.name });
          if (ownsDeleteForm()) showStatus("status-msg", t("networkError"), "error");
        } finally {
          // finally, not a trailing statement: the failure branch above returns
          // from inside the try, and a trailing restore would never run on it
          // and leave a permanently disabled "Deleting..." button behind.
          if (ownsDeleteForm()) {
            delBtn.disabled = false; delBtn.classList.remove("loading"); delBtn.setAttribute("data-i18n","delete"); delBtn.textContent = t("delete");
          }
        }
      },
    });
  });
}

// ===================== Edit From Recent =====================
async function loadBookmarkForEdit(url, token, prefetch, ready) {
  const prior = _popupDraftContext;
  const revision = _popupDraftRevision;
  // A tag chip can change without an input event. Compare the user's fields
  // separately from native choices, whose change events count above.
  const edits = () => prior && pbpPopupDraftEdits(pbpPopupDraftSnapshot({includeChoices:false}));
  const before = edits();
  // Keep staged choices for the original page if the switch is interrupted.
  const cleared = await pbpDiscardPopupDraft(false, {keepStaged:true});
  if (_popupDraftContext && _popupDraftContext !== prior) return;
  const changed = revision !== _popupDraftRevision || before !== edits();
  if (!cleared || changed || (ready && !ready())) {
    if (prior && (cleared || changed)) {
      _popupDraftContext = prior;
      pbpRememberPopupDraft({reconcileChoices:changed});
    }
    return;
  }
  globalThis.pbpNativeBookmarks?.stageDraft();
  const sourceUrl = prior?.pageUrl || _activeTabAtOpen?.url;
  _popupDraftContext = /^https?:\/\//.test(sourceUrl || "")
    ? { account: pbpBookmarkConnection(typeof settings === "object" ? settings : {pinboardToken:token}).account, pageUrl: sourceUrl, incognito: _activeTabAtOpen?.incognito === true, ready: true } : null;
  _popupDraftLastSnapshot = "";
  _popupDraftChangedFields.clear();
  // The form now edits that bookmark, not the opened page: a draft of it must
  // bring the address back, or its edits would reopen on the page's address.
  _popupDraftChangedFields.add("url");
  _popupDraftUserUrl = false;
  _popupDraftUrlSource = "recent";
  _popupDraftRestored = false;
  _popupDraftRestoredFields = new Set();
  _popupDraftSummaryAi = "";
  _popupDraftBase = null;
  _popupDraftEdited = false;
  _archiveUserTouched = false;
  $id("tags-input").value = "";
  // Reset current form state
  invalidateBookmarkLookup();
  Object.keys(fieldDirtyFlags).forEach((id) => { fieldDirtyFlags[id] = false; });
  _tagsUserTouched = false;
  currentTags = [];
  renderTags();
  $id("url-input").value = url;
  $id("url-clean-hint").classList.add("hidden");
  $id("url-warning").classList.add("hidden");
  if (typeof pbpAiSyncUrlEditState === "function") pbpAiSyncUrlEditState();
  $id("title-input").value = "";
  $id("description-input").value = "";
  $id("linkding-description-input").value = "";
  // Nothing has read that bookmark's page; the lookup refills a stored one.
  _linkdingDescriptionKnown = settings.optAutoDescription === false;
  _linkdingDescriptionPending = false;
  // The form now belongs to that bookmark: the opened page's text no longer applies.
  _linkdingPageDescription = null;
  pbpPopupRenderDescriptionHint();
  $id("private-check").checked = pbpBookmarkServiceId(settings) !== "pinboard";
  $id("share-check").checked = false;
  _linkdingSharedExplicit = false;
  $id("readlater-check").checked = false;
  $id("submit-btn").textContent = t("submit");
  $id("submit-btn").setAttribute("data-i18n","submit");
  $id("delete-btn").classList.add("hidden");
  // Mark edit mode so banner shows cancel affordance
  document.body.dataset.editMode = "1";
  // Reuse existing-bookmark path which will populate the form from posts/get
  const lookup = await checkExistingBookmark(token, url, prefetch);
  if (lookup.status === "stale") return;
  if (lookup.status !== "found") {
    delete document.body.dataset.editMode;
    if (lookup.status === "failed") showStatus("status-msg", t("networkError"), "error");
    return;
  }
  // Scroll form into view. preventScroll on the focus so it does not do its own
  // instant jump first and leave the explicit scroll animating from there --
  // two scrolls were fighting over one event.
  $id("title-input")?.focus({ preventScroll: true });
  pbpScrollIntoView($id("title-input"), { behavior: "smooth", block: "center" });
}

// Rebuild alongside the detail action even after a conflict refresh.
function pbpAppendEditCancel(banner) {
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "edit-cancel";
  cancel.textContent = "×";
  cancel.title = t("editCancelTitle");
  cancel.setAttribute("aria-label", t("editCancelTitle"));
  cancel.addEventListener("click", exitEditMode);
  banner.append(" ", cancel);
}

async function exitEditMode() {
  if (!await pbpDiscardPopupDraft()) return;
  delete document.body.dataset.editMode;
  // Simplest reliable restore: reload popup so current-tab logic runs again
  window.location.reload();
}

// ===================== Recent Bookmarks =====================
// Takes a recent row out of the list. The row's own button holds the focus
// after a confirmed delete; removing it would drop focus to <body>, so hand it
// to the next row (or the previous one), then to the form when none is left.
// Focus that was never in the row stays where it is.
function pbpRemoveRecentRow(row) {
  const active = document.activeElement;
  const held = !!active && active !== document.body && row.contains(active);
  const sibling = [row.nextElementSibling, row.previousElementSibling].find((el) => el && el.classList.contains("recent-bm-row"));
  const neighbour = sibling && (sibling.querySelector(".recent-bm-del") || sibling.querySelector(".recent-bm-item"));
  row.remove();
  if (!held) return;
  const target = [neighbour, $id("url-input"), $id("submit-btn")].find((el) => el && !el.disabled && el.isConnected);
  if (target) target.focus({ preventScroll: true });
}

// Both lists replace the same form. Include a tag still being typed, before
// it becomes a chip or the draft has had a chance to reach session storage.
function pbpBookmarkEditButton(onEdit) {
  const edit = document.createElement("button");
  edit.type = "button";
  edit.className = "recent-bm-edit";
  edit.innerHTML = PBP_ICONS.pencil;
  edit.title = t("recentEditTitle");
  edit.setAttribute("aria-label", edit.title);
  edit.dataset.i18nTitle = edit.dataset.i18nAria = "recentEditTitle";
  edit.addEventListener("click", () => {
    const run = () => onEdit(edit);
    if (pbpPopupFormIsDirty() || $id("tags-input")?.value) {
      showConfirmPopover(edit, {
        msg: t("editDiscardDraftConfirm"), yesText: t("confirm"), noText: t("cancel"),
        onConfirm: run,
      });
    } else void run();
  });
  return edit;
}

async function fetchRecentBookmarks(token, readOnly = false, lookupDispatched = null) {
  const container = $id("recent-bookmarks");
  const account = pbpBookmarkConnection(typeof settings === "object" ? settings : {pinboardToken:token}).account;
  if (!container) return;
  // A native archive can refresh this list while its initial GET is pending.
  const request = container.pbpRecentRequest = Symbol();
  try {
    const recentService = pbpBookmarkServiceId(typeof settings === "object" ? settings : null);
    if (recentService === "pinboard" && lookupDispatched) {
      await lookupDispatched;
    }
    const resp = await (recentService === "pinboard" ? pinboardFetch(`https://api.pinboard.in/v1/posts/recent?auth_token=${token}&format=json&count=5`) : pbpPopupBookmarkApi("recent"));
    // Only Pinboard stays silent on 401: pinboardFetch already redirected to login.
    if ((resp.status === 401 || resp.error === "popup_closed") && recentService === "pinboard") return;
    if (!resp.ok) {
      const failure = new Error(`HTTP ${resp.status}`);
      failure.shownText = pbpBookmarkFailureText({reason:resp.error, httpStatus:resp.status}, recentService, t);
      throw failure;
    }
    const data = await resp.json();
    if (container.pbpRecentRequest !== request) return;
    container.replaceChildren();
    const posts = data.posts || [];
    if (!posts.length) {
      injectEmptyState(container, "bookmark", t("emptyRecentBookmarks"));
      container.classList.remove("hidden");
      return;
    }
    container.classList.remove("hidden");
    const label = document.createElement("div");
    label.className = "recent-bm-label";
    label.textContent = t("recentLabel");
    container.appendChild(label);
    posts.forEach(p => {
      if (!/^https?:\/\//i.test(p.href)) return;
      const row = document.createElement("div");
      row.className = "recent-bm-row";
      const a = document.createElement("a");
      a.href = p.href;
      a.target = "_blank";
      a.className = "recent-bm-item";
      a.title = p.description;
      const titleText = (p.description || p.href).substring(0, 50);
      try { const host = new URL(p.href).hostname.replace(/^www\./, ""); a.innerHTML = esc(titleText) + ` <span class="recent-bm-domain">${esc(host)}</span>`; }
      catch (_) { /* swallow-ok: malformed recent bookmark href omits domain span */ a.textContent = titleText; }
      row.appendChild(a);
      if (readOnly) {
        container.appendChild(row);
        return;
      }
      row.appendChild(pbpBookmarkEditButton(() => loadBookmarkForEdit(p.href, token)));
      const del = document.createElement("button");
      del.type = "button";
      del.className = "recent-bm-del";
      del.innerHTML = PBP_ICONS.cross;
      del.title = t("recentDeleteTitle");
      del.setAttribute("aria-label", t("recentDeleteTitle"));
      // A failed delete is reported in the recent list itself, where the row
      // still stands -- showStatus mounts its card up in the form, far from
      // the row the user just acted on (critique 2026-10-19).
      // It stays until the next delete from the list goes through, a later
      // status replaces it, or the user dismisses it: the row is still there
      // and the user has to try again.
      const reportDeleteFailure = (msg) => {
        if (window._lastStatusFeedback) window._lastStatusFeedback.dismiss();
        window._lastStatusFeedback = showFeedback({ variant: "error", message: msg, autoHide: 0, target: container });
        if (window._lastStatusFeedback) {
          window._lastStatusFeedback.remedy = true;
          window._lastStatusFeedback.remedyKey = "recentDeleteFailed";
        }
      };
      const doDelete = () => {
        // Anchored confirm popover, matching the other destructive actions —
        // never the browser-modal window.confirm.
        showConfirmPopover(del, {
          msg: t("confirmDelete"),
          yesText: t("delete"),
          noText: t("cancel"),
          onConfirm: async () => {
            try {
              const resp = await pbpPopupBookmarkApi("delete", p.href);
              const deleteService = pbpBookmarkServiceId(settings);
              if (!resp.ok) {
                const failure = deleteService === "pinboard" ? await pbpPinboardDeleteFailureText(resp) : pbpDeleteFailureText(resp, deleteService);
                if (failure) reportDeleteFailure(failure);
                return;
              }
              const data = await resp.json();
              if (data.result_code === "done" || data.result_code === "item not found") {
                if (typeof pbpDismissRemedyStatus === "function") pbpDismissRemedyStatus("recentDeleteFailed");
                if (bookmarkLookup.url === p.href) {
                  const hadChoices = globalThis.pbpNativeBookmarks?.changes();
                  invalidateBookmarkLookup();
                  if (deleteService === "karakeep") {
                    // New choices now belong to a create. An idle lookup on
                    // submit would rebuild the form and forget those choices.
                    bookmarkLookup.status = "missing";
                    bookmarkLookup.url = p.href;
                    globalThis.pbpNativeBookmarks?.render(p.href,null);
                    if (hadChoices) pbpRememberPopupDraft({reconcileChoices:true});
                  }
                }
                pbpRemoveRecentRow(row);
                // Promise form: an unhandled rejection here (no receiver) would
                // escape this handler entirely.
                chrome.runtime.sendMessage({ type: "bookmark_deleted", url: p.href, account })?.catch?.(() => { /* swallow-ok: fire-and-forget worker cache invalidation */ });
              } else {
                // Same feedback the main Delete button gives -- a failed delete
                // that leaves the row in place is otherwise indistinguishable
                // from a list that simply did not refresh.
                reportDeleteFailure(pbpDeleteCodeText(data));
              }
            } catch (e) {
              console.warn("recent delete failed:", e && e.name, e && e.message);
              reportDeleteFailure(t("networkError"));
            }
          },
        });
      };
      del.addEventListener("click", doDelete);
      row.appendChild(del);
      container.appendChild(row);
    });
  } catch (e) {
    if (container.pbpRecentRequest !== request) return;
    console.error("recent bookmarks error:", e);
    container.classList.remove("hidden");
    container.replaceChildren();
    const label = document.createElement("div");
    label.className = "recent-bm-label";
    label.textContent = t("recentLabel");
    const msg = document.createElement("span");
    msg.className = "muted";
    msg.textContent = e.shownText || t("recentFailed", e.message || String(e));
    container.appendChild(label);
    container.appendChild(msg);
  }
}

// ===================== Offline Queue Status =====================
async function showOfflineQueueStatus() {
  const bar = $id("offline-queue-bar");
  if (!bar) return;
  // Delegate list rendering + per-item actions to popup-offline.js
  if (window.PPOffline) {
    window.PPOffline.init();
    await window.PPOffline.refresh();
  }
  $id("offline-queue-clear")?.addEventListener("click", (e) => {
    e.preventDefault();
    const anchor = e.currentTarget;
    const selection = window.PPOffline?.clearSnapshot();
    if (!selection) return;
    const {account, ids, allIds} = selection;
    async function clearQueue(scope, queueIds) {
      let ok = false;
      try {
        const reply = await chrome.runtime.sendMessage({ type: "clear_offline_queue", scope, account, queueIds });
        ok = !!reply?.ok;
      } catch (e) {
        console.warn("offline clear message failed:", e && e.message);
      }
      await window.PPOffline.refresh();
      if (!ok) showStatus("status-msg", t("offlineClearFailed"), "error");
    }
    const clearAll = () => showConfirmPopover(anchor, {
      msg: t("offlineClearAllConfirm", String(allIds.length)),
      yesText: t("clear"),
      noText: t("cancel"),
      onConfirm: () => clearQueue("all", allIds),
    });
    if (!ids.length) { clearAll(); return; }
    showConfirmPopover(anchor, {
      msg: t("offlineClearConfirm", String(ids.length)),
      yesText: t("clear"),
      noText: t("cancel"),
      ...(ids.length < allIds.length ? {altText:t("offlineClearAll"), onAlt:clearAll} : {}),
      onConfirm: () => clearQueue("current", ids),
    });
  });
}

// ===================== Helpers =====================
function setupDescriptionCounter() {
  const textarea = $id("description-input");
  textarea.addEventListener("input", () => { updateCharCount(); autoResizeTextarea(textarea); });
  setTimeout(() => autoResizeTextarea(textarea), 50);
}
// P1.4: Batch layout read/write into rAF — avoids sync reflow on every keystroke.
// Coalesces rapid successive calls (e.g. input event flood) into one frame.
let _autoResizeRaf = 0;
function autoResizeTextarea(el) {
  if (!el) return;
  if (_autoResizeRaf) cancelAnimationFrame(_autoResizeRaf);
  _autoResizeRaf = requestAnimationFrame(() => {
    _autoResizeRaf = 0;
    el.style.height = "auto";
    el.style.height = Math.min(Math.max(el.scrollHeight, TEXTAREA_MIN_HEIGHT), TEXTAREA_MAX_HEIGHT) + "px";
  });
}
function updateCharCount() {
  const len = $id("description-input").value.length;
  const service = pbpBookmarkServiceId(settings);
  const limits = pbpBookmarkLimits(service);
  const titleOver = pbpBookmarkTitleTooLong($id("title-input").value, service);
  // Same shape the save path actually sends: re-saving an existing bookmark
  // carries &dt=<original time> (~28 B once encoded, popup.js -> shared.js ->
  // background.js `dt: plan.fields.time`) and replace=yes, while a create
  // carries replace=no. Missing dt let the counter read under budget on a
  // bookmark that posts/add then rejected as too_long.
  const isUpdate = !!existingBookmark;
  const uriLen = service === "pinboard" ? buildPostsAddUri({
    token: settings.pinboardToken || "user:0000000000000000000000000000000000000000",
    url: $id("url-input").value,
    title: $id("title-input").value,
    extended: $id("description-input").value,
    tags: currentTags.join(" "),
    shared: $id("private-check").checked ? "no" : "yes",
    toread: $id("readlater-check").checked ? "yes" : "no",
    dt: isUpdate ? (existingBookmark.time || "") : undefined,
    replace: isUpdate,
  }).length : 0;
  const el = $id("desc-char-count");
  // "B" is a unit symbol and stays; the word for characters is not.
  el.setAttribute("data-title-limit", String(titleOver));
  el.textContent = titleOver ? t("titleTooLong", String(limits.title))
    : uriLen ? `${t("descCharCount", String(len))} · ${uriLen}/${POSTS_ADD_URI_BUDGET} B` : t("descCharCount", String(len));
  const over = titleOver || uriLen > POSTS_ADD_URI_BUDGET || (limits.notesHard !== null && len > limits.notesHard);
  const near = uriLen > POSTS_ADD_URI_BUDGET * 0.8 || (service === "pinboard" ? len > limits.notesWarn : len >= limits.notesWarn);
  // State classes only. The inline style this replaces always outranked the
  // themed rules, so the "nearly full" signal was pinned to a literal #e80
  // that reads 2.57:1 on the default surface -- unreadable exactly when it
  // matters. --pp-danger / --pp-offline-fg are the AA-derived roles.
  el.classList.toggle("over-limit", over);
  el.classList.toggle("near-limit", !over && near);

  // Gate submit on over-limit (without overriding unsupported-url disable path)
  const url = $id("url-input").value.trim();
  const urlBad = !url || (!url.startsWith("http://") && !url.startsWith("https://"));
  const sub = $id("submit-btn");
  if (!sub.classList.contains("loading")) sub.disabled = urlBad || over || !_pageInfoReady;
  // Third rung for the not-ready window. getPageInfoFromTab has no timeout, so
  // on a busy page this disable can last seconds; without a reason the user
  // cannot tell "this page cannot be saved" from "still getting ready", and an
  // empty title is exactly the state the other two rungs exist to avoid.
  sub.title = titleOver ? t("titleTooLong", String(limits.title))
    : over ? t("submitUriTooLong")
    : urlBad ? t("urlCannotSave")
    : !_pageInfoReady ? t("loading") : "";
  if (typeof pbpRememberPopupDraft === "function") pbpRememberPopupDraft();
}
function showElement(id, text) { const el = $id(id); el.textContent = text; el.classList.remove("hidden"); }
// An error that tells the user what to do next (shorten a tag, grant access,
// check a token, rerun in another mode) passes {remedy: true} and stays until
// dismissed or replaced by the next status (user decision 2026-11-04); a plain
// error hides after 4 s.
function showStatus(id, msg, kind, opts) {
  if (kind === "error") {
    if (window._lastStatusFeedback) window._lastStatusFeedback.dismiss();
    const remedy = !!opts && opts.remedy === true;
    window._lastStatusFeedback = showFeedback({
      variant: "error",
      message: msg,
      autoHide: remedy ? 0 : 4000,
    });
    // Remember what the card is about so the situation ending can retire it.
    if (window._lastStatusFeedback && remedy) {
      window._lastStatusFeedback.remedy = true;
      window._lastStatusFeedback.remedyKey = (opts && opts.key) || "";
    }
    return;
  }
  // Any later success/info status means the situation a remedy card
  // described is over; leaving it up showed "saved" beside "title too long".
  pbpDismissRemedyStatus();
  const el = $id(id);
  if (!el) return;
  el.textContent = msg;
  el.className = "status-msg " + (kind || "");
  el.classList.remove("hidden");
}
// Save failures stay on screen until the next attempt, a success, or a
// dismiss, directly under the Save button where the success line appears
// (impeccable critique 2026-10-15). They used to go through showStatus: a
// 4s card above the checkboxes plus a button that turned back into "Save"
// after 3s, so a failed save left no trace once you looked away.
let _saveErrorFeedback = null;
// Retire the persistent remedy card (when one is up, and when `key` is given,
// only that one). Plain 4 s cards are left to their own timer.
function pbpDismissRemedyStatus(key) {
  const card = window._lastStatusFeedback;
  if (!card || !card.remedy) return;
  if (key && card.remedyKey !== key) return;
  card.dismiss();
  window._lastStatusFeedback = null;
}
function clearSaveError() {
  pbpDismissRemedyStatus();
  if (_saveErrorFeedback) _saveErrorFeedback.dismiss();
  _saveErrorFeedback = null;
}
// Background replay or removal can finish while the popup stays open.
// The queue row supplies the next action if it still exists.
function pbpSyncQueuedSaveFeedback(rows) {
  const card = _saveErrorFeedback;
  if (!card?.queueId || card.element.inert || rows.some(row => row.id === card.queueId && row.canRetry)) return;
  if (card.element.contains(document.activeElement)) {
    $id(rows.length ? "offline-queue-toggle" : "url-input")?.focus({ preventScroll: true });
  }
  card.element.inert = true;
  card.dismiss();
  // Keep its identity until the next save so an in-flight Retry can tell whose
  // result it is, even when the queue notification arrives before its reply.
}
// result: a save-intent failure ({ reason, httpStatus?, detail? }), or null
// when the save threw before a result came back.
function pbpSaveErrorView(result) {
  const reason = result?.reason;
  // The popup has already reread the bookmark and marked every field changed,
  // so the next Save patches what is missing; the reader and notifications
  // keep bookmarkPartialSave, which sends the user to Edit.
  if (reason === "partial") {
    // Several Read Later lists: pressing Update again meets the same answer.
    const named = pbpBookmarkPartialKey(result);
    if (named) return {message:t(named), retry:false};
    if (result.failedStep === "lists") return {message:t("bookmarkPartialLists"), retry:false};
    const key = {tags:"bookmarkPartialSavePopupTags", read_later:"bookmarkPartialSavePopupReadLater",
      bookmark:"bookmarkPartialSavePopupBookmark"}[result.failedStep] || "bookmarkPartialSavePopup";
    return {message:t(key), retry:true};
  }
  if (reason === "permission") return {message:t("bookmarkPermissionDenied"), retry:false};
  if (typeof settings === "object" && pbpBookmarkServiceId(settings) !== "pinboard") {
    const key = pbpBookmarkFailureKey(result, pbpBookmarkServiceId(settings));
    // Only a cause a second attempt can get past keeps the retry button: the
    // same 4xx, 413, gateway, token or over-long tag would fail again.
    if (key) return {message:t(key, ...pbpBookmarkFailureArgs(result)), retry:pbpBookmarkFailureRetryable(result)};
    return {message:t("saveFailedGeneric"), retry:true};
  }
  if (reason === "too_long") {
    return { message: t("uriTooLong", String(result.detail || ""), String(POSTS_ADD_URI_BUDGET)), retry: false };
  }
  if (reason === "account_changed" || reason === "not_logged_in") return { message: t("pinboardErrorAuth"), retry: false };
  if (reason === "network" || reason === "lookup") return { message: t("pinboardErrorOffline"), retry: true };
  if (reason === "http" && result.httpStatus) {
    const status = result.httpStatus;
    const message = status === 429 || status >= 500
      ? t(classifyPinboardError(status))
      : t("pinboardApiError", `HTTP ${status}`);
    return { message, retry: true };
  }
  if (reason === "api" && result.detail) return { message: t("pinboardApiError", String(result.detail)), retry: true };
  return { message: t("saveFailedGeneric"), retry: true };
}
// A self-hosted delete that failed: lead with the fact, then the specific
// cause (a bare cause like "Couldn't reach the server" never said the
// bookmark was still there).
function pbpDeleteFailureText(resp, service) {
  const reason = pbpBookmarkFailureText({ reason: resp?.error, httpStatus: resp?.status }, service, t);
  return reason ? t("bookmarkDeleteFailedReason", reason) : t("readerBookmarkDeleteFailed");
}
// A 2xx delete answer that is not "done": the server's own code when it sent
// one, else the plain delete failure line (never "...error: undefined").
function pbpDeleteCodeText(data) {
  const code = typeof data?.result_code === "string" ? data.result_code : "";
  return code ? t("pinboardApiError", code) : t("readerBookmarkDeleteFailed");
}
// A Pinboard delete that failed, from the worker's {status, error, detail}.
// An expired token (401) resets the session like every other Pinboard request
// and returns "" once the login screen is on its way; everything else gets the
// same causes a failed save names, with a delete line when none fits.
async function pbpPinboardDeleteFailureText(resp) {
  if (resp?.status === 401 && await resetPinboardSession(settings.pinboardToken)) return "";
  const reason = resp?.error === "timeout" ? "network" : resp?.error;
  const view = pbpSaveErrorView({ reason, httpStatus: resp?.status, detail: resp?.detail });
  return view.message === t("saveFailedGeneric") ? t("readerBookmarkDeleteFailed") : view.message;
}
// A caveat to a save that went through (SingleFile did not answer): its own
// warning card under the Save button, so the green success line stays green.
// It is the save card slot, so the next save attempt clears it.
function showSaveWarning(message) {
  clearSaveError();
  const feedback = showFeedback({ variant: "warning", message });
  $id("submit-btn").closest(".submit-bar").after(feedback.element);
  _saveErrorFeedback = feedback;
}
function showSaveError(result) {
  clearSaveError();
  // The duplicate-check failure already put a status card on screen; this
  // card replaces it, so one failure never reads as two.
  if (window._lastStatusFeedback?.lookupFailure) { window._lastStatusFeedback.dismiss(); window._lastStatusFeedback = null; }
  const { message, retry } = pbpSaveErrorView(result);
  const feedback = showFeedback({
    variant: "error",
    message,
    // Focus moves to Save first: the retry button leaves with this card.
    actions: retry ? [{ label: t("saveRetry"), onClick: () => { const btn = $id("submit-btn"); btn.focus(); btn.click(); } }] : [],
  });
  $id("submit-btn").closest(".submit-bar").after(feedback.element);
  _saveErrorFeedback = feedback;
}
// A retryable failure (no answer, or Pinboard 429/5xx) is queued and retried
// in the background. Say which of the two happened -- "offline" was wrong for
// a server error -- in the warning palette, where the save error would sit,
// with a way to send it now instead of waiting for the next retry.
function showSaveQueued(result) {
  clearSaveError();
  const queueId = typeof result?.queueId === "string" ? result.queueId : "";
  const actions = [];
  if (queueId && window.PPOffline?.retry) {
    actions.push({
      label: t("offlineRetry"),
      onClick: async (card) => {
        if (_saveErrorFeedback !== feedback) return;
        const previousStatus = window._lastStatusFeedback;
        const btn = card?.querySelector(".fc-actions .fc-btn");
        if (btn) btn.disabled = true;
        const resp = await window.PPOffline.retry(queueId);
        try { await window.PPOffline.refresh(); } catch (e) { console.warn("[popup] offline card refresh failed:", e?.name); }
        if (_saveErrorFeedback !== feedback) return;
        const sameStatus = window._lastStatusFeedback === previousStatus;
        if (resp?.ok || resp?.result?.reason === "gone") {
          feedback.dismiss();
          _saveErrorFeedback = null;
          // A missing row might have been removed. Only a confirmed send
          // warrants a success message, and a newer result owns its status.
          if (resp.ok && sameStatus) showStatus("status-msg", t("bookmarkSaved"), "success");
          return;
        }
        if (btn) btn.disabled = false;
        if (sameStatus && !feedback.element.inert) showStatus("status-msg", window.PPOffline.retryFailureMessage(resp && resp.result, pbpBookmarkServiceId(settings)), "error", { remedy: true });
      },
    });
  }
  const feedback = showFeedback({
    variant: "warning",
    message: t(result?.cause === "server" ? "saveQueuedServer" : "saveQueuedNetwork"),
    actions,
  });
  feedback.queueId = queueId;
  $id("submit-btn").closest(".submit-bar").after(feedback.element);
  _saveErrorFeedback = feedback;
}
function esc(s) { const d = document.createElement("div"); d.textContent = s; return d.innerHTML; }
function enc(s) { return encodeURIComponent(s); }

// Alt+1~9 adds the chip wearing that badge digit. The badge (data-alt-num,
// assigned by pbpAssignAltNumBadges on list rebuild) is the single source of
// truth, so the digit always matches what the user sees -- the old version
// re-indexed the surviving :not(.used) chips per keypress, which made every
// add shift all later digits off the visible order. e.repeat guard: a held
// Alt+digit must not machine-gun tags (each add used to promote a new chip
// into the same index). Used chips keep their badge but are skipped here;
// syncSuggestTagStates (via addTag -> renderTags) marks every duplicate of
// the added tag used, including the one just clicked.
// K72 甲: the same listener also owns Alt+P / Alt+R / Alt+A -> private /
// read later / archive. They live here, not in the Ctrl+Enter block above,
// because that one never inspects e.altKey: an Alt chord reaching it would
// fall through to its Escape branch. Two lookup tables, not one:
//   e.code  -- macOS emits a COMPOSED character for Alt+letter (Alt+P is
//              "π"), so e.key alone would ship a shortcut that is dead on
//              every Mac;
//   e.key   -- e.code names a PHYSICAL key, so on AZERTY/Dvorak the letter
//              the user actually presses is the one that should answer.
// Matching either keeps the printed hint (Alt+P/R/A) true on both.
// No collision with the digits above (disjoint keys) and none with Chrome's
// own Alt chords in a popup: the popup has no menu bar to accelerate into.
// Holding Alt shows the shortcut hints that are hidden once the learning
// opens are used up (popup-theme-early.js). Released, or the popup losing
// focus mid-hold, puts them away again.
const pbpShowKbdHints = (on) => document.documentElement.classList.toggle("pp-kbd-show", on);
document.addEventListener("keydown", (e) => { if (e.key === "Alt") pbpShowKbdHints(true); });
document.addEventListener("keyup", (e) => { if (e.key === "Alt") pbpShowKbdHints(false); });
window.addEventListener("blur", () => pbpShowKbdHints(false));
// The row-sharing hints shrink before they push their row's control, and
// an ellipsis left "Umschalt+Eingabe f…" -- a fragment that names neither
// key nor action (critique 2026-10-21). A hint that doesn't fit is hidden
// whole instead; its box keeps its size, so hiding it can't re-trigger this.
if (typeof ResizeObserver === "function") {
  const clipObserver = new ResizeObserver((entries) => {
    for (const { target } of entries) {
      target.classList.toggle("kb-clipped", target.scrollWidth > target.clientWidth + 1);
    }
  });
  for (const id of ["ai-summary-hint", "bottom-kb-hint", "submit-hint"]) {
    const hint = document.getElementById(id);
    if (hint) clipObserver.observe(hint);
  }
}

function _popupReaderHistoryMetaText(item) {
  const host = typeof pbpReaderHistoryHost === "function" ? pbpReaderHistoryHost(item) : "";
  const stamp = typeof pbpReaderHistoryFormatTime === "function" ? pbpReaderHistoryFormatTime(item && item.openedAt) : "";
  return [host, stamp].filter(Boolean).join(" · ");
}

function _popupReaderHistoryErrText(res) {
  if (res && res.reason === "permission_denied" && res.host) return t("aiErrorHostPermission", res.host);
  return t("readerHistoryOpenFailed");
}

function _positionPopupReaderHistory(pop, anchorBtn) {
  if (!pop || !anchorBtn || !pop.isConnected || !anchorBtn.isConnected) return;
  const gap = 4;
  const anchorEl = (typeof anchorBtn.closest === "function" && anchorBtn.closest(".qbtn-split")) || anchorBtn;
  const rawZoom = Number(pop.currentCSSZoom) || parseFloat(getComputedStyle(document.body).zoom) || 1;
  const cssZoom = Number.isFinite(rawZoom) && rawZoom > 0 ? rawZoom : 1;

  // Only grow body height in collapsed action popups (e.g. unsupported-url mode)
  // where there is neither enough space above nor below the bottom split button.
  // Normal web-tab popups already have ample room above #jina-md-split, so
  // leaving minHeight untouched avoids introducing a vertical scrollbar shift.
  const initDocH = document.documentElement.clientHeight || window.innerHeight || 0;
  const initAnchorRect = anchorEl.getBoundingClientRect();
  const naturalDipH = Math.min((pop.scrollHeight || pop.offsetHeight || 160) * cssZoom, 360 * cssZoom);
  const initSpaceAbove = initAnchorRect.top - gap * 2;
  const initSpaceBelow = initDocH - initAnchorRect.bottom - gap * 2;
  const bodyDipH = document.body.getBoundingClientRect().height || (document.body.offsetHeight * cssZoom);
  const isActionPopupWindow = initDocH <= bodyDipH + 6;
  const grewBody = isActionPopupWindow && initSpaceAbove < Math.min(naturalDipH, 200 * cssZoom) && initSpaceBelow < naturalDipH;
  if (grewBody) {
    const desiredDipBottom = Math.ceil(initAnchorRect.bottom + gap + naturalDipH + 8);
    const cappedDipH = Math.min(440 * cssZoom, desiredDipBottom);
    if (cappedDipH > bodyDipH) {
      document.body.style.minHeight = `${Math.ceil(cappedDipH / cssZoom)}px`;
    }
  }

  const place = () => {
    if (!pop.isConnected || !anchorEl.isConnected) return;
    const vv = window.visualViewport || null;
    const vpLeft = Number.isFinite(vv?.offsetLeft) ? vv.offsetLeft : 0;
    const vpTop = Number.isFinite(vv?.offsetTop) ? vv.offsetTop : 0;
    const docClientW = document.documentElement.clientWidth;
    const docClientH = document.documentElement.clientHeight;
    // Bound width by documentElement.clientWidth (which excludes any classic
    // vertical scrollbar track on Windows), never letting visualViewport.width
    // push the right edge under the scrollbar.
    const vpWidth = docClientW > 0
      ? (Number.isFinite(vv?.width) && vv.width > 0 ? Math.min(docClientW, vv.width) : docClientW)
      : (Number.isFinite(vv?.width) && vv.width > 0 ? vv.width : window.innerWidth);
    const vpHeight = docClientH > 0
      ? (Number.isFinite(vv?.height) && vv.height > 0 ? Math.min(docClientH, vv.height) : docClientH)
      : (Number.isFinite(vv?.height) && vv.height > 0 ? vv.height : window.innerHeight);
    const bodyRect = document.body.getBoundingClientRect();
    const hasSurface = bodyRect && bodyRect.width > gap * 2;
    const leftBound = Math.max(vpLeft + gap, hasSurface ? bodyRect.left + gap : vpLeft + gap);
    const rightBound = Math.max(
      leftBound,
      Math.min(vpLeft + vpWidth - gap, hasSurface ? bodyRect.right - gap : vpLeft + vpWidth - gap)
    );
    pop.style.maxWidth = `${Math.max(0, Math.floor((rightBound - leftBound) / cssZoom))}px`;

    const topBound = vpTop + gap;
    const bottomBound = vpTop + vpHeight - gap;
    const aRect = anchorEl.getBoundingClientRect();
    const roomBelow = Math.max(0, bottomBound - (aRect.bottom + gap));
    const roomAbove = Math.max(0, (aRect.top - gap) - topBound);
    pop.style.maxHeight = `${Math.max(80, Math.floor(Math.min(360 * cssZoom, bottomBound - topBound) / cssZoom))}px`;
    const naturalRect = pop.getBoundingClientRect();
    const openBelow = roomBelow >= naturalRect.height || roomBelow >= roomAbove;
    const sideRoom = openBelow ? roomBelow : roomAbove;
    if (sideRoom >= 96 * cssZoom) {
      pop.style.maxHeight = `${Math.floor(Math.min(360 * cssZoom, sideRoom) / cssZoom)}px`;
    }

    const pRect = pop.getBoundingClientRect();
    let left = aRect.right - pRect.width;
    left = Math.max(leftBound, Math.min(left, rightBound - pRect.width));
    let top = openBelow
      ? aRect.bottom + gap
      : aRect.top - pRect.height - gap;
    top = Math.max(topBound, Math.min(top, bottomBound - pRect.height));
    // Popover inherits body CSS zoom (1.12 / 1.22 on Hi-DPI), so convert
    // viewport DIPs into local zoomed CSS pixels before writing style.left/top.
    pop.style.left = `${(left / cssZoom).toFixed(2)}px`;
    pop.style.top = `${(top / cssZoom).toFixed(2)}px`;

    const placed = pop.getBoundingClientRect();
    let dx = 0;
    let dy = 0;
    if (placed.right > rightBound + 0.5) dx = rightBound - placed.right;
    else if (placed.left < leftBound - 0.5) dx = leftBound - placed.left;
    if (placed.bottom > bottomBound + 0.5) dy = bottomBound - placed.bottom;
    else if (placed.top < topBound - 0.5) dy = topBound - placed.top;
    if (dx !== 0) pop.style.left = `${((left + dx) / cssZoom).toFixed(2)}px`;
    if (dy !== 0) pop.style.top = `${((top + dy) / cssZoom).toFixed(2)}px`;
  };
  place();
  if (grewBody) requestAnimationFrame(place);
}

async function _populatePopupReaderHistory(pop, anchorBtn) {
  const items = typeof pbpReaderHistoryRead === "function" ? await pbpReaderHistoryRead() : [];

  const head = document.createElement("div");
  head.className = "pp-rh-head";
  const titleEl = document.createElement("span");
  titleEl.className = "pp-rh-title";
  titleEl.textContent = t("readerHistoryTitle");
  head.appendChild(titleEl);

  const clearBtn = document.createElement("button");
  clearBtn.type = "button";
  clearBtn.className = "pp-rh-clear";
  clearBtn.textContent = t("readerHistoryClear");
  clearBtn.hidden = items.length === 0;
  clearBtn.addEventListener("click", async () => {
    if (typeof pbpReaderHistoryClear === "function") await pbpReaderHistoryClear();
    document.body.style.minHeight = "";
    await _populatePopupReaderHistory(pop, anchorBtn);
    if (pop.matches(":popover-open")) _positionPopupReaderHistory(pop, anchorBtn);
  });
  head.appendChild(clearBtn);

  const errEl = document.createElement("div");
  errEl.className = "pp-rh-err";
  errEl.setAttribute("role", "alert");
  errEl.hidden = true;

  const frag = document.createDocumentFragment();
  frag.appendChild(head);
  frag.appendChild(errEl);

  if (items.length === 0) {
    const empty = document.createElement("p");
    empty.className = "pp-rh-empty";
    empty.textContent = t("readerHistoryEmpty");
    frag.appendChild(empty);
  } else {
    let busy = false;
    const listEl = document.createElement("div");
    listEl.className = "pp-rh-list";
    listEl.setAttribute("role", "list");
    items.forEach((item) => {
      const row = document.createElement("div");
      row.className = "pp-rh-item";
      row.setAttribute("role", "listitem");

      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.className = "pp-rh-open";
      openBtn.title = item.url || "";

      const labelEl = document.createElement("span");
      labelEl.className = "pp-rh-label";
      labelEl.dir = "auto";
      labelEl.textContent = item.title || item.url || t("mdPreviewUntitled");
      openBtn.appendChild(labelEl);

      const metaText = _popupReaderHistoryMetaText(item);
      if (metaText) {
        const metaEl = document.createElement("span");
        metaEl.className = "pp-rh-meta";
        metaEl.textContent = metaText;
        openBtn.appendChild(metaEl);
      }

      openBtn.addEventListener("click", async () => {
        if (busy || typeof pbpOpenReaderFromHistory !== "function") return;
        busy = true;
        errEl.hidden = true;
        try {
          const res = await pbpOpenReaderFromHistory(item, { reuseCurrentTab: false });
          if (res && res.ok) {
            try { pop.hidePopover(); } catch (_) { /* swallow-ok: popover may already be closed */ }
          } else {
            errEl.textContent = _popupReaderHistoryErrText(res);
            errEl.hidden = false;
            if (pop.matches(":popover-open")) _positionPopupReaderHistory(pop, anchorBtn);
          }
        } finally {
          busy = false;
        }
      });

      const rmBtn = document.createElement("button");
      rmBtn.type = "button";
      rmBtn.className = "pp-rh-remove";
      rmBtn.innerHTML = PBP_ICONS.cross;
      rmBtn.title = t("readerHistoryRemove");
      rmBtn.setAttribute("aria-label", t("readerHistoryRemoveItem", item.title || pbpReaderHistoryHost(item) || item.url || ""));
      rmBtn.addEventListener("click", async (e) => {
        e.stopPropagation();
        if (typeof pbpReaderHistoryRemove === "function") await pbpReaderHistoryRemove(item.url);
        document.body.style.minHeight = "";
        await _populatePopupReaderHistory(pop, anchorBtn);
        if (pop.matches(":popover-open")) _positionPopupReaderHistory(pop, anchorBtn);
      });

      row.appendChild(openBtn);
      row.appendChild(rmBtn);
      listEl.appendChild(row);
    });
    frag.appendChild(listEl);
  }

  pbpReplaceReaderHistoryRows(pop, frag, anchorBtn);
}

function setupOcrImportBtn() {
  const btn = $id("ocr-import-btn");
  if (!btn) return;
  const ready = typeof pbpOcrConfiguredEngines === "function"
    ? pbpOcrConfiguredEngines(settings).length > 0
    : (typeof pbpHasDeepseekKey === "function"
      ? pbpHasDeepseekKey(settings)
      : Boolean(String(settings?.deepseekApiKey || "").trim()));
  btn.hidden = !ready;
  if (btn.dataset.pbpOcrBound === "1") return;
  btn.dataset.pbpOcrBound = "1";
  btn.addEventListener("click", async () => {
    if (chrome.tabs?.create && chrome.runtime?.getURL) {
      const incogQ = _activeTabAtOpen?.incognito === true ? "&incognito=1" : "";
      const videoQ = (typeof pbpVideoDetect === "function" && pbpVideoDetect("")) ? "&video=1" : "";
      await chrome.tabs.create({ url: chrome.runtime.getURL("md-preview.html?import=ocr" + incogQ + videoQ) });
    }
  });
}

function setupReaderHistory() {
  const btn = $id("jina-md-history-btn");
  if (!btn || btn.dataset.pbpHistoryBound === "1") return;
  btn.dataset.pbpHistoryBound = "1";
  btn.addEventListener("click", async (event) => {
    if (!_popupReaderHistoryPopEl) {
      const pop = document.createElement("div");
      pop.id = "jina-md-history-pop";
      pop.setAttribute("popover", "auto");
      pop.setAttribute("role", "dialog");
      pop.setAttribute("aria-label", t("readerHistoryTitle"));
      pbpBindReaderHistoryDismiss(pop, btn);
      let repositionRaf = 0;
      const scheduleReposition = () => {
        if (repositionRaf || !pop.matches(":popover-open")) return;
        repositionRaf = requestAnimationFrame(() => {
          repositionRaf = 0;
          if (pop.matches(":popover-open")) _positionPopupReaderHistory(pop, btn);
        });
      };
      pop.addEventListener("toggle", (e) => {
        const open = e.newState === "open";
        btn.setAttribute("aria-expanded", open ? "true" : "false");
        if (open) {
          window.addEventListener("scroll", scheduleReposition, { passive: true });
          window.addEventListener("resize", scheduleReposition, { passive: true });
        } else {
          if (repositionRaf) { cancelAnimationFrame(repositionRaf); repositionRaf = 0; }
          window.removeEventListener("scroll", scheduleReposition);
          window.removeEventListener("resize", scheduleReposition);
          document.body.style.minHeight = "";
        }
      });
      document.body.appendChild(pop);
      _popupReaderHistoryPopEl = pop;
    }
    const pop = _popupReaderHistoryPopEl;
    if (pop.matches(":popover-open")) {
      try { pop.hidePopover(); } catch (_) { /* swallow-ok: popover may already be closed */ }
      return;
    }
    await _populatePopupReaderHistory(pop, btn);
    try { pop.showPopover({ source: btn }); } catch (_) { /* swallow-ok: detached or unsupported popover state */ return; }
    _positionPopupReaderHistory(pop, btn);
    if (event.detail === 0 && document.activeElement === btn) (pop.querySelector(".pp-rh-open") || pop).focus({ preventScroll: true });
  });
}
const PBP_ALT_CHECKBOX_CODES = { KeyP: "private-check", KeyR: "readlater-check", KeyA: "archive-check" };
const PBP_ALT_CHECKBOX_LETTERS = { p: "private-check", r: "readlater-check", a: "archive-check" };
document.addEventListener("keydown", (e) => {
  if (!e.altKey || e.ctrlKey || e.metaKey || e.repeat || _activeConfirmPopover) return;
  if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
  if (/^[1-9]$/.test(e.key)) {
    const el = document.querySelector(`.stag[data-alt-num="${e.key}"]:not(.used)`);
    if (el) {
      e.preventDefault();
      // Route through the chip's own click handler (Codex r2 M3): a direct
      // addTag() bypassed the AI chips' provenance recording, so replace-
      // mode regen could not retract hotkey-added AI tags. The handler also
      // owns the .used/disabled marking.
      el.click();
    }
    return;
  }
  if (e.shiftKey) return;
  const boxId = PBP_ALT_CHECKBOX_CODES[e.code] || PBP_ALT_CHECKBOX_LETTERS[String(e.key).toLowerCase()];
  if (!boxId) return;
  // A control the user cannot see must not be reachable from the keyboard:
  // .hidden is the logged-out/batch state, .unsupported-url hides every
  // .form-body child but the warning card (popup.css:610).
  const mainSection = $id("main-section");
  if (!mainSection || mainSection.classList.contains("hidden") || mainSection.classList.contains("unsupported-url")) return;
  const box = $id(boxId);
  if (!box || box.disabled || box.closest("[hidden]")) return;
  e.preventDefault();
  // .click(), never a direct assignment to the .checked property (which the
  // ui-contract gate also forbids, comments included): the archive box's change
  // listener is what sets _archiveUserTouched (and asks for the web.archive.org
  // host grant, which needs the transient user activation this keydown still
  // carries), and #private-check's change listener is what re-runs
  // recomputeArchiveCheck. Assigning .checked fires neither.
  box.click();
});
