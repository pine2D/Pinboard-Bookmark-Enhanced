// ============================================================
// Pinboard Bookmark Enhanced - Tag Input & Autocomplete
// ============================================================

function pbpPopupTagCacheEntry(entry, token) {
  const account = (typeof settings === "object" && pbpBookmarkServiceId(settings) !== "pinboard" ? pbpBookmarkConnection(settings).account : pbpPinboardAccountFromToken(token));
  return account && entry && typeof entry === "object" && !Array.isArray(entry)
    && entry.account === account
    ? entry
    : null;
}

function pbpPopupTagCacheEnvelope(token, payload) {
  const account = (typeof settings === "object" && pbpBookmarkServiceId(settings) !== "pinboard" ? pbpBookmarkConnection(settings).account : pbpPinboardAccountFromToken(token));
  return account ? { ...payload, account } : null;
}

function pbpPopupTagAccountIsCurrent(account) {
  const token = typeof settings === "object" && settings ? settings.pinboardToken : "";
  return !!account && (typeof settings === "object" && pbpBookmarkServiceId(settings) !== "pinboard" ? pbpBookmarkConnection(settings).account : pbpPinboardAccountFromToken(token)) === account;
}

// ---- Suggest Tags (Pinboard API) ----
async function fetchPinboardSuggestTags(token, url) {
  if (pbpBookmarkServiceId(settings) !== "pinboard") return;
  const container = $id("pinboard-suggest-tags");
  const cacheKey = "cached_suggest_" + url;
  const SUGGEST_TTL = 10 * 60 * 1000; // 10 minutes
  const account = (typeof settings === "object" && pbpBookmarkServiceId(settings) !== "pinboard" ? pbpBookmarkConnection(settings).account : pbpPinboardAccountFromToken(token));

  if (!account || !pbpPopupTagAccountIsCurrent(account)) {
    // Nothing will be fetched, so take the markup's skeleton down here: this
    // bail-out is outside the try below, so its finally never runs.
    container.replaceChildren();
    container.setAttribute("aria-busy", "false");
    return;
  }

  // The four .tag-skel bars popup.html ships stay up until content lands.
  // Clearing them here ran in the same task as popup.js unhiding #suggest-row,
  // so the browser never painted them and the whole request read as an empty
  // row; every writer below replaces the container's children wholesale.
  try {
  let data;
  try {
    const stored = await chrome.storage.local.get(cacheKey);
    if (!pbpPopupTagAccountIsCurrent(account)) return;
    const entry = pbpPopupTagCacheEntry(stored[cacheKey], token);
    if (entry && Date.now() - entry.timestamp < SUGGEST_TTL) {
      data = entry.data;
    }
  } catch (e) { console.warn("[popup-tags] suggest cache read failed:", e?.name); }

  if (!pbpPopupTagAccountIsCurrent(account)) return;
  if (!data) {
    try {
      // Suggest is non-critical read-only; bypass rate-limit queue so it fires immediately
      // on popup open instead of waiting 3.1s+ behind fetchAllUserTags. 429 is handled.
      const resp = await pinboardFetchImmediate(`https://api.pinboard.in/v1/posts/suggest?url=${enc(url)}&auth_token=${token}&format=json`, { timeoutMs: 8000 });
      if (!pbpPopupTagAccountIsCurrent(account)) return;
      if (!resp.ok) {
        // Auth and rate-limit failures are actionable — show specific guidance
        if (resp.status === 401 || resp.status === 403) { container.textContent = t("pinboardErrorAuth"); container.classList.add("muted"); return; }
        if (resp.status === 429) { container.textContent = t("pinboardErrorRateLimit"); container.classList.add("muted"); return; }
        // Everything else (500, other server errors): surface as neutral "no suggestions"
        container.textContent = t("emptyTagSuggestions");
        container.classList.add("muted");
        return;
      }
      data = await resp.json();
      if (!pbpPopupTagAccountIsCurrent(account)) return;
      const entry = pbpPopupTagCacheEnvelope(token, { data, timestamp: Date.now() });
      if (entry) chrome.storage.local.set({ [cacheKey]: entry }).catch((err) => console.warn("[popup-tags] suggest cache write failed:", err?.name));
    } catch (e) {
      console.warn("[popup-tags] tag suggest fetch failed:", e?.name);
      if (!pbpPopupTagAccountIsCurrent(account)) return;
      // Network-level errors for the suggest endpoint typically mean Pinboard can't process
      // this URL, not that the user's network is broken — surface the same neutral message.
      container.textContent = t("emptyTagSuggestions");
      container.classList.add("muted");
      return;
    }
  }

  if (pbpPopupTagAccountIsCurrent(account)) {
    pbpRenderSuggestedTags(container, data?.[0]?.popular || [], data?.[1]?.recommended || []);
  }
  } finally {
    container.setAttribute("aria-busy", "false");
    // A mid-flight bail-out (account drifted) writes nothing, and the skeleton
    // is no longer wiped up front -- it would pulse for the life of the popup.
    if (container.querySelector(".tag-skel")) container.replaceChildren();
    // Every exit path (chips rendered, empty, auth/429/network error) re-slots
    // Alt+N across both rows -- AI chips may already be on screen and must
    // keep working digits + the hint even when suggest came back empty.
    pbpAssignAltNumBadges();
  }
}

// linkding sends URL rule matches with the existing bookmark check. A new
// lookup retires the whole group, including its keyboard shortcuts.
function pbpPopupRuleTags(tags) {
  const container = $id("pinboard-suggest-tags");
  const row = $id("suggest-row");
  if (!tags.length && !container.childElementCount && row.classList.contains("hidden")) return;
  if (!tags.length) container.replaceChildren();
  container.classList.remove("muted");
  container.setAttribute("aria-busy", "false");
  row.classList.toggle("hidden", !tags.length);
  if (tags.length) pbpRenderSuggestedTags(container, [], pbpAlignIncomingTags(tags, [], null, false), true);
  pbpAssignAltNumBadges();
}

function pbpRenderSuggestedTags(container, popular, recommended, ruleTags = false) {
  try {
    container.replaceChildren();
    if (!popular.length && !recommended.length) {
      container.textContent = t("emptyTagSuggestions");
      container.classList.add("muted");
      return;
    }

    const resolveTag = (tag) => pbpAlignTagName(tag, pbpPopupTagContext()).name;

    function buildSuggestGroup(label, tags, addAllId) {
      const g = document.createElement("div");
      g.className = "suggest-group";
      const lbl = document.createElement("span");
      lbl.className = "group-label";
      lbl.textContent = label;
      if (ruleTags) lbl.dataset.i18n = "suggestAuto";
      g.appendChild(lbl);
      // Alt+1..9 hint rides pbpAssignAltNumBadges in the caller:
      // it must exist even when this function never runs (no suggestions but
      // AI chips present), so it can't live here anymore.
      // Resolve tags then sort: matched (by count desc) first, unmatched keep original order
      const resolvedTags = tags.map(t => resolveTag(t));
      resolvedTags.sort((a, b) => {
        const ca = allUserTagCounts[a] || 0, cb = allUserTagCounts[b] || 0;
        if (ca && !cb) return -1;
        if (!ca && cb) return 1;
        return 0;
      });
      resolvedTags.forEach((resolved) => {
        const el = document.createElement("button");
        el.type = "button";
        el.className = "stag";
        el.dataset.tag = resolved;
        const nameEl = document.createElement("span");
        nameEl.className = "stag-text";
        nameEl.title = resolved;
        nameEl.textContent = resolved;
        el.appendChild(nameEl);
        const count = allUserTagCounts[resolved];
        if (count) {
          const cs = document.createElement("span");
          cs.className = "ac-count";
          cs.textContent = ` (${count})`;
          el.appendChild(cs);
        }
        el.addEventListener("click", () => {
          // K71: capture BEFORE addTag() -- syncSuggestTagStates (called inside
          // addTag -> renderTags) disables any chip whose name now matches
          // currentTags, so by the time we'd reach an `el.disabled = true` line
          // here the browser may already have yanked focus to <body>. Only
          // hand focus back when the click actually came from this chip
          // (Tab+Enter), never on the Alt+N synthetic .click() path.
          const hadFocus = document.activeElement === el;
          addTag(resolved, {literal:ruleTags});
          el.classList.add("used");
          el.disabled = true;
          if (hadFocus) $id("tags-input")?.focus({ preventScroll: true });
        });
        g.appendChild(el);
        g.appendChild(document.createTextNode(" "));
      });
      if (addAllId) {
        const aa = document.createElement("button");
        aa.type = "button";
        aa.className = "add-all-link";
        aa.id = addAllId;
        aa.textContent = t("addAll");
        aa.setAttribute("aria-label", t("addAll"));
        g.appendChild(aa);
      }
      return g;
    }

    // K74: Add all rides the last group that actually renders. With both
    // groups present this is byte-for-byte the old behavior (still lands on
    // recommended's tail); popular-only responses now get a batch entry too
    // instead of a silent gap, without moving the button out of its group.
    if (popular.length) container.appendChild(buildSuggestGroup(t("suggestPopular"), popular, recommended.length ? null : "add-all-suggest"));
    if (recommended.length) container.appendChild(buildSuggestGroup(t(ruleTags ? "suggestAuto" : "suggestRecommended"), recommended, "add-all-suggest"));

    const addAllSuggest = $id("add-all-suggest");
    if (ruleTags && addAllSuggest) {
      addAllSuggest.dataset.ruleTags = "true";
      addAllSuggest.dataset.i18n = "addAll";
      addAllSuggest.dataset.i18nAria = "addAll";
    }
    addAllSuggest?.addEventListener("click", () => {
      // K71: same hadFocus guard as the chip handler above -- capture before
      // any chip (or this button) gets disabled.
      const hadFocus = document.activeElement === addAllSuggest;
      // Scope = the group the button sits in (critique 2026-10-19). With both
      // groups showing it rides the personal "recommended" tail, and adding
      // the popular group too smuggled the noisier tags in under it.
      const scope = addAllSuggest.closest(".suggest-group") || container;
      scope.querySelectorAll(".stag:not(.used)").forEach((el) => { addTag(el.dataset.tag, {literal:ruleTags}); el.classList.add("used"); });
      if (!ruleTags && addAllSuggest) { addAllSuggest.innerHTML = PBP_ICONS.check; addAllSuggest.disabled = true; addAllSuggest.classList.add("tag-copied-flash"); }
      if (hadFocus) $id("tags-input")?.focus({ preventScroll: true });
    });
  } catch (e) {
    console.error("suggest tags error:", e);
    container.textContent = t("suggestFailed", e.message || String(e));
    container.classList.add("muted");
  }
}

// ---- Fetch All User Tags (with local cache) ----
let refreshTagCompletions = null;
function applyTagData(counts) {
  allUserTagCounts = counts;
  allUserTags = pbpTagsByCount(counts); // shared.js: same ordering the SW AI prompts use (A14)
  tagVocabIndex = pbpTagVocabIndex(counts);
  refreshTagCompletions?.();
}

// Completion compares NFC lowercase text and excludes by the shared dedupe
// key. Both are derived once per vocabulary (keyed on the allUserTags array
// itself), never per keystroke.
let _acTagEntries = [];
let _acTagEntriesFor = null;
function pbpAutocompleteTagEntries() {
  if (_acTagEntriesFor !== allUserTags) {
    _acTagEntries = allUserTags.map(name => ({ name, text: name.normalize("NFC").toLowerCase(), key: pbpTagDedupeKey(name) }));
    _acTagEntriesFor = allUserTags;
  }
  return _acTagEntries;
}

function pbpPopupTagContext(s = settings) {
  return { service: pbpBookmarkServiceId(s), separator: s.aiTagSeparator,
    bookmarkNames: pbpBookmarkServiceId(s) === "pinboard"
      ? String(existingBookmark?.tags || "").split(/\s+/).filter(Boolean) : existingBookmark?.tagNames || [], index: tagVocabIndex,
    respectCase: s.optRespectTagCase };
}

// Prewarmed mode serves cache ignoring the 10-min TTL (the SW alarm refreshes it),
// but with a staleness ceiling: if the alarm clearly hasn't run (cache older than
// this), fall through to a one-shot fetch so tags can't be stuck stale forever.
const PREWARM_STALE_CEILING = PBP_TAG_VOCAB_STALE_CEILING;
let _popupUserTagAccount = "";

async function fetchAllUserTags(token, lookupDispatched = null) {
  const cacheKey = "cached_user_tags";
  const account = (typeof settings === "object" && pbpBookmarkServiceId(settings) !== "pinboard" ? pbpBookmarkConnection(settings).account : pbpPinboardAccountFromToken(token));
  if (!account || !pbpPopupTagAccountIsCurrent(account)) return;
  if (_popupUserTagAccount !== account) {
    applyTagData({});
    _popupUserTagAccount = account;
  }
  // Sync mode: "cached" (default, TTL-based) / "fresh" (bypass cache) / "prewarmed" (cache-first; alarm refreshes)
  const mode = (settings && settings.tagSyncMode) || "cached";

  // Try cache first for cached/prewarmed
  if (mode !== "fresh") {
    try {
      const cached = await chrome.storage.local.get(cacheKey);
      if (!pbpPopupTagAccountIsCurrent(account)) return;
      const entry = pbpPopupTagCacheEntry(cached[cacheKey], token);
      if (entry && entry.counts) {
        const age = Date.now() - (entry.timestamp || 0);
        const usable = mode === "prewarmed"
          ? age < PREWARM_STALE_CEILING
          : age < TAG_CACHE_TTL;
        if (usable) {
          applyTagData(entry.counts); // rebuilds the sorted tag list from counts
          return;
        }
      }
    } catch (e) { console.warn("[popup-tags] user tag cache read failed:", e?.name); }
    // No usable cache (missing / expired / prewarmed-but-too-stale): fetch once so UI is usable
  }

  if (!pbpPopupTagAccountIsCurrent(account)) return;
  // Fetch from Pinboard (fresh, or cached-expired, or prewarmed-stale/missing)
  try {
    const tagService = pbpBookmarkServiceId(settings);
    if (tagService === "pinboard" && lookupDispatched) {
      await lookupDispatched;
      if (!pbpPopupTagAccountIsCurrent(account)) return;
    }
    const resp = await (tagService === "pinboard" ? pinboardFetch(`https://api.pinboard.in/v1/tags/get?auth_token=${token}&format=json`) : pbpPopupBookmarkApi("tags"));
    if (!pbpPopupTagAccountIsCurrent(account)) return;
    // Self-hosted never redirects to the Pinboard login, so only Pinboard may stay silent on 401.
    if ((resp.status === 401 || resp.error === "popup_closed") && tagService === "pinboard") return; // pinboardFetch already redirected to login
    if (!resp.ok) {
      const tagFailure = {reason:resp.error, httpStatus:resp.status};
      const tagFailureKey = pbpBookmarkFailureKey(tagFailure, tagService);
      showTagSyncError(tagFailureKey || classifyPinboardError(resp), tagFailureKey ? pbpBookmarkFailureArgs(tagFailure) : []);
      return;
    }
    const data = await resp.json();
    if (!pbpPopupTagAccountIsCurrent(account)) return;
    applyTagData(data);
    if (typeof pbpDismissRemedyStatus === "function") pbpDismissRemedyStatus("tagSyncFailed");
    const entry = pbpPopupTagCacheEnvelope(token, { counts: allUserTagCounts, timestamp: Date.now() });
    // Caught here, not by the outer catch: applyTagData already ran, so
    // autocomplete, the counts and the AI prompt's "existing tags" are all
    // live. A local-storage quota failure (jina_md_ / cached_suggest_ can fill
    // it on a heavy user) is a lost cache entry, not a failed sync -- letting
    // it fall through classified it as "you appear to be offline" and, since
    // the skeletons still occupy the inline container, showTagSyncError
    // escalated it to the full-width red card on every popup open.
    // Same treatment the suggest cache write already gets (.catch(() => {})).
    if (entry) {
      try { await chrome.storage.local.set({ [cacheKey]: entry }); }
      catch (e) { console.warn("[tags] cache write failed:", e?.name, e?.message); }
    }
  } catch (e) {
    if (!pbpPopupTagAccountIsCurrent(account)) return;
    console.error("user-tag sync failed:", e);
    showTagSyncError(classifyPinboardError(e));
  }
}

// Surface user-tag sync errors in the same container as suggest errors (unified "tag help" area).
// Does not overwrite when suggest has already rendered tags — muted class signals error state.
// When that container cannot speak — #suggest-row is hidden (optShowSuggestTags off) or suggest
// already filled it — fall back to the popup's .feedback-card error, the surface the save and
// batch failures use. tags/get is the only source for autocomplete, tag counts, case folding and
// the AI prompt's "existing tags", so its failure must never be silent.
function showTagSyncError(i18nKey, args = []) {
  const container = $id("pinboard-suggest-tags");
  const rowHidden = !!$id("suggest-row")?.classList.contains("hidden");
  // .tag-skel counts as occupied: suggest is still in flight and will replace
  // whatever we write here, so an inline message would be eaten unseen.
  const occupied = !!container
    && !!(container.querySelector(".suggest-group, .tag-skel") || container.textContent.trim());
  if (!container || rowHidden || occupied) {
    // Autocomplete and tag counts stay missing until a sync works, so the
    // card stays until then or until the user dismisses it.
    showStatus("status-msg", t(i18nKey, ...args), "error", { remedy: true, key: "tagSyncFailed" });
    return;
  }
  container.textContent = t(i18nKey, ...args);
  container.classList.add("muted");
}

// Only the name may shrink. Counts, the add hint and chip controls stay visible.
function pbpTagText(tag) {
  const text = document.createElement("span");
  text.className = "tag-text";
  text.textContent = tag;
  text.title = tag;
  return text;
}

// ---- Tags Input Setup ----
function setupTagsInput() {
  const input = $id("tags-input");
  const dropdown = $id("tags-autocomplete");
  let acRaf = 0, composing = false;
  let shownValue = "", shownAccount = "";
  // The shell and the list meet on one pixel row, so while the list is open the
  // shell squares its two bottom corners and the pair reads as one box
  // (popup.css .tags-input-wrap.ac-open). A class rather than
  // `:has(+ .autocomplete-dropdown:not(.hidden))`: this runs on every keystroke
  // in the tag field, which is the popup's hottest path.
  const wrap = input.closest(".tags-input-wrap");
  function closeAutocomplete() {
    if (acRaf) { cancelAnimationFrame(acRaf); acRaf = 0; }
    dropdown.classList.add("hidden");
    wrap?.classList.remove("ac-open");
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
    acIndex = -1;
    if (typeof pbpRememberPopupDraft === "function") pbpRememberPopupDraft();
  }
  function openAutocomplete(index = 0) {
    if (dropdown.classList.contains("hidden")) shownAccount = pbpBookmarkConnection(settings).account;
    shownValue = input.value;
    dropdown.classList.remove("hidden");
    wrap?.classList.add("ac-open");
    input.setAttribute("aria-expanded", "true");
    acIndex = index;
    updateAc(dropdown.querySelectorAll(".ac-item"), input, index > 0);
  }
  // A cache read or network response can finish after the first keystroke.
  // Refresh only this open query, preserving the choice by name, not rank.
  refreshTagCompletions = () => {
    if (dropdown.classList.contains("hidden") || composing || acRaf) return;
    if (!pbpPopupTagAccountIsCurrent(shownAccount) || shownValue !== input.value || document.activeElement !== input) {
      closeAutocomplete();
      return;
    }
    handleTagInput(dropdown.querySelector(".selected:not(.ac-new-hint)")?.dataset.tag);
  };
  /* rAF, not a debounce timer: the filter is an in-memory array scan, so the
     suggestions can be on screen the same frame as the keystroke. A fixed
     delay here reads as input lag on the hottest path in the popup. IME
     composition is the exception — rebuilding mid-composition flickers the
     dropdown on every dead key, so wait for compositionend. */
  input.addEventListener("compositionstart", () => { composing = true; });
  input.addEventListener("input", (e) => {
    if (e.isComposing || composing || acRaf) return;
    acRaf = requestAnimationFrame(() => { acRaf = 0; handleTagInput(); });
  });
  input.addEventListener("compositionend", () => { composing = false; handleTagInput(); });
  function handleTagInput(preferred) {
    if (composing) return;
    const val = input.value.trim().normalize("NFC").toLowerCase(); acIndex = -1;
    input.removeAttribute("aria-activedescendant");
    if (!val) { closeAutocomplete(); return; }
    // A selected tag's whole group counts as selected: no twin is offered.
    const selected = new Set(currentTags.map(pbpTagDedupeKey));
    const matches = pbpAutocompleteTagEntries().filter((entry) =>
      entry.text.includes(val) && !selected.has(entry.key)
    ).sort((a, b) => {
      const ap = a.text.startsWith(val), bp = b.text.startsWith(val);
      if (ap !== bp) return ap ? -1 : 1;
      return 0;
    }).slice(0, 10).map(entry => entry.name);
    if (!matches.length) {
      dropdown.innerHTML = "";
      const hint = document.createElement("div");
      hint.className = "ac-item ac-new-hint";
      hint.id = "tags-ac-option-0";
      hint.setAttribute("role", "option");
      hint.setAttribute("aria-selected", "false");
      hint.dataset.tag = input.value.trim();
      const icon = document.createElement("span"); icon.className = "ac-new-icon"; icon.textContent = "+ ";
      hint.append(icon, pbpTagText(hint.dataset.tag));
      hint.addEventListener("click", () => { pbpSplitTagInput(input.value).forEach(tag => addTag(tag)); input.value = ""; closeAutocomplete(); input.focus(); });
      dropdown.appendChild(hint);
      openAutocomplete();
      return;
    }
    dropdown.innerHTML = "";
    const scrollEl = document.createElement("div");
    scrollEl.className = "ac-scroll";
    scrollEl.setAttribute("role", "presentation");
    matches.forEach((tag, index) => {
      const item = document.createElement("div"); item.className = "ac-item";
      item.id = `tags-ac-option-${index}`;
      item.setAttribute("role", "option");
      item.setAttribute("aria-selected", "false");
      item.dataset.tag = tag;
      item.appendChild(pbpTagText(tag));
      const count = allUserTagCounts[tag];
      if (count) {
        const countSpan = document.createElement("span");
        countSpan.className = "ac-count";
        countSpan.textContent = `(${count})`;
        item.appendChild(countSpan);
      }
      item.addEventListener("click", () => { addTag(tag); input.value = ""; closeAutocomplete(); input.focus(); });
      scrollEl.appendChild(item);
    });
    dropdown.appendChild(scrollEl);
    const footer = document.createElement("div");
    footer.className = "ac-hint-footer";
    footer.setAttribute("aria-hidden", "true");
    const kEnter = document.createElement("kbd"); kEnter.textContent = "Enter";
    const kTab = document.createElement("kbd"); kTab.textContent = "Tab";
    const kSpace = document.createElement("kbd"); kSpace.textContent = "Space";
    footer.appendChild(kEnter);
    footer.appendChild(document.createTextNode(" / "));
    footer.appendChild(kTab);
    footer.appendChild(document.createTextNode(" " + t("tagsHintSelect") + " · "));
    footer.appendChild(kSpace);
    footer.appendChild(document.createTextNode(" " + t("tagsHintNew")));
    dropdown.appendChild(footer);
    openAutocomplete(Math.max(0, matches.indexOf(preferred)));
  }
  input.addEventListener("paste", (e) => {
    e.preventDefault();
    const text = (e.clipboardData || window.clipboardData).getData("text");
    if (text) {
      pbpSplitTagInput(text).forEach(t => addTag(t));
      input.value = "";
      closeAutocomplete();
    }
  });
  input.addEventListener("keydown", (e) => {
    // IME composition dispatches Enter (confirm) and Space (candidate pick) as
    // real keydowns while input.value still holds the uncommitted string, so
    // without this the branches below submit half-typed pinyin/kana as a tag
    // (same guard as md-ask.js / library-vocab.js; keyCode 229 covers the
    // ordering where compositionend fires first).
    if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
    const save = e.key === "Enter" && (e.ctrlKey || e.metaKey);
    if (composing || input.readOnly || _activeConfirmPopover) {
      // The document cannot see the field's local composition flag. Keep
      // both Save and Shift+Enter (AI) out of an unfinished edit.
      if (e.key === "Enter") e.stopPropagation();
      return;
    }
    if (save && (e.repeat || $id("submit-btn")?.disabled || globalThis.pbpNativeBookmarks?.busy())) {
      e.preventDefault();
      return;
    }
    let items = dropdown.querySelectorAll(".ac-item");
    let acVisible = !dropdown.classList.contains("hidden") && items.length > 0;
    if (e.key === "ArrowDown" && acVisible) { e.preventDefault(); acIndex = acIndex >= items.length - 1 ? 0 : acIndex + 1; updateAc(items, input); }
    else if (e.key === "ArrowUp" && acVisible) { e.preventDefault(); acIndex = acIndex <= 0 ? items.length - 1 : acIndex - 1; updateAc(items, input); }
    else if (save || (e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
      // Shift+Enter is the popup's AI shortcut (popup.js): it falls through to
      // that document handler and commits nothing here -- one key, one action.
      // The rebuild is coalesced into a rAF, and a keydown can drain before
      // that frame runs (cold popup, janked main thread). The dropdown then
      // still describes the PREVIOUS input string -- committing items[0], or
      // the ac-new-hint carrying the truncated value, adds the wrong tag.
      // Flush the pending rebuild first, then read it.
      if (acRaf) {
        cancelAnimationFrame(acRaf);
        acRaf = 0;
        handleTagInput();
        items = dropdown.querySelectorAll(".ac-item");
        acVisible = !dropdown.classList.contains("hidden") && items.length > 0;
      }
      const hasPending = input.value.trim().length > 0;
      if (e.key === "Tab" && !acVisible && !hasPending) return;
      // Ctrl/Meta+Enter confirms this choice, then bubbles to the one save
      // handler. Only that handler consumes the shortcut after its guards.
      if (!save) e.preventDefault();
      const selected = acVisible ? items[acIndex] : null;
      // Existing completions are literal service names. The new-tag hint is
      // pending input and must use the same parser as paste, even after rAF.
      if (selected && !selected.classList.contains("ac-new-hint")) {
        addTag(selected.dataset.tag);
      } else if (hasPending) {
        pbpSplitTagInput(input.value).forEach((t) => addTag(t));
      }
      input.value = ""; closeAutocomplete();
    } else if (e.key === " " || e.key === "," || e.key === "，") {
      // Karakeep/linkding quote syntax: until the closing quote, Space and commas
      // are part of the name. A closed quote commits through the paste parser.
      if (pbpTagQuoteSyntax() && input.value.trimStart().startsWith('"')) {
        if (pbpTagQuoteOpen(input.value)) return;
        e.preventDefault();
        pbpSplitTagInput(input.value).forEach((t) => addTag(t));
        input.value = ""; closeAutocomplete();
        return;
      }
      const v = input.value.replace(/[,，]/g, "").trim();
      if (v) { e.preventDefault(); addTag(v); input.value = ""; closeAutocomplete(); }
      else if (e.key !== " ") e.preventDefault();
    } else if (e.key === "Backspace" && !input.value && currentTags.length) { removeTag(currentTags[currentTags.length - 1]); }
    else if (e.key === "Escape") { closeAutocomplete(); }
  });
  // Dropping a dragged tag past the last chip lands on this flex-grow input.
  // Guard it so native DnD never inserts the index; move the tag to the end instead.
  input.addEventListener("dragover", (e) => { if (_dragReorderFromIdx !== null) e.preventDefault(); });
  input.addEventListener("drop", (e) => {
    if (_dragReorderFromIdx === null) return;   // genuine external text drop -> leave native behavior intact
    e.preventDefault();
    const from = _dragReorderFromIdx;
    if (from >= 0 && from < currentTags.length - 1) {
      const [moved] = currentTags.splice(from, 1);
      currentTags.push(moved);
      if (typeof _tagsUserTouched !== "undefined") _tagsUserTouched = true;   // K75: reorder is a user edit too
      renderTags();
    }
  });
  document.addEventListener("click", (e) => {
    if (!e.target.closest(".tags-input-wrap") && !e.target.closest(".autocomplete-dropdown")) closeAutocomplete();
  });
  $id("tags-clear-all")?.addEventListener("click", (e) => {
    e.preventDefault();
    currentTags = [];
    // A later manual re-add must not inherit AI ownership from cleared chips.
    if (typeof _aiSessionAddedTags !== "undefined") _aiSessionAddedTags.clear();
    // K75: a one-click destructive edit that bypasses removeTag entirely --
    // without this, clearing every tag and then clicking a recent bookmark's
    // pencil discarded the deliberate clear with no confirm.
    if (typeof _tagsUserTouched !== "undefined") _tagsUserTouched = true;
    renderTags();
  });
  $id("tags-copy-all")?.addEventListener("click", async (e) => {
    e.preventDefault();
    if (!currentTags.length) return;
    const text = pbpSerializeIntentTags(currentTags, pbpBookmarkServiceId(settings));
    let copied = false;
    try { await navigator.clipboard.writeText(text); copied = true; }
    catch (e) {
      console.warn("[tags] clipboard write failed, trying execCommand:", e?.name, e?.message);
      const ta = document.createElement("textarea");
      ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
      document.body.appendChild(ta); ta.select();
      // execCommand reports failure by returning false, not only by throwing.
      try { copied = document.execCommand("copy") === true; }
      catch (e2) { console.warn("[tags] execCommand copy failed:", e2?.name, e2?.message); }
      document.body.removeChild(ta);
    }
    if (!copied) { showStatus("status-msg", t("popupCopyFailed"), "error"); return; }
    const btn = $id("tags-copy-all");
    // Swap only the label span -- overwriting the whole button would wipe the
    // .btn-ic SVG the markup now carries.
    const lbl = btn.querySelector(".link-label") || btn;
    const orig = lbl.textContent;
    lbl.textContent = t("tagsCopied", String(currentTags.length));
    btn.classList.add("tag-copied-flash");
    setTimeout(() => { lbl.textContent = orig; btn.classList.remove("tag-copied-flash"); }, 1200);
  });
  $id("tags-last-used")?.addEventListener("click", (e) => {
    e.preventDefault();
    // Saved names are server names: align them, never re-mint (a vocabulary
    // that has not loaded yet would turn "machine learning" into a new tag).
    _lastUsedTagsCache.forEach(tag => addTag(tag, { literal: true }));
  });
  loadLastUsedTags();
}

// ---- Last-used tags memory ----
let _lastUsedTagsCache = [];

async function loadLastUsedTags() {
  const token = typeof settings === "object" && settings ? settings.pinboardToken : "";
  const account = (typeof settings === "object" && pbpBookmarkServiceId(settings) !== "pinboard" ? pbpBookmarkConnection(settings).account : pbpPinboardAccountFromToken(token));
  _lastUsedTagsCache = [];
  renderLastUsedHint();
  if (!account) return;
  try {
    const key = pbpAccountStorageKey("lastUsedTags", account);
    const stored = await chrome.storage.local.get(key);
    if (!pbpPopupTagAccountIsCurrent(account)) return;
    const entry = pbpPopupTagCacheEntry(stored[key], token);
    if (Array.isArray(entry?.tags) && entry.tags.length) {
      _lastUsedTagsCache = entry.tags.slice();
      renderLastUsedHint();
    }
  } catch (e) { console.warn("[popup-tags] lastUsedTags read failed:", e?.name); }
}

function renderLastUsedHint() {
  const el = $id("tags-last-used");
  if (!el) return;
  if (!_lastUsedTagsCache.length || currentTags.length > 0) {
    el.classList.add("hidden");
    return;
  }
  while (el.firstChild) el.removeChild(el.firstChild);
  const label = document.createElement("span");
  label.className = "lu-label";
  label.textContent = t("lastUsedTagsLabel");
  const tags = document.createElement("span");
  tags.className = "lu-tags";
  tags.textContent = _lastUsedTagsCache.join(_lastUsedTagsCache.some(tag => /\s/.test(tag)) ? ", " : " ");
  el.appendChild(label);
  el.appendChild(tags);
  el.classList.remove("hidden");
}

function saveLastUsedTags(tags, expectedAccount = "") {
  if (!Array.isArray(tags) || !tags.length) return;
  const token = typeof settings === "object" && settings ? settings.pinboardToken : "";
  if (expectedAccount && (typeof settings === "object" && pbpBookmarkServiceId(settings) !== "pinboard" ? pbpBookmarkConnection(settings).account : pbpPinboardAccountFromToken(token)) !== expectedAccount) return;
  const snapshot = tags.slice();
  const entry = pbpPopupTagCacheEnvelope(token, { tags: snapshot });
  if (!entry) return;
  const key = pbpAccountStorageKey("lastUsedTags", entry.account);
  _lastUsedTagsCache = snapshot;
  try { chrome.storage.local.set({ [key]: entry }).catch((e) => console.warn("[popup-tags] lastUsedTags write failed:", e?.name)); } catch (e) { console.warn("[popup-tags] lastUsedTags set threw:", e?.name); }
}

function updateAc(items, input, scroll = true) {
  items.forEach((el, i) => {
    const selected = i === acIndex;
    el.classList.toggle("selected", selected);
    el.setAttribute("aria-selected", String(selected));
  });
  const active = items[acIndex];
  if (active) {
    input.setAttribute("aria-activedescendant", active.id);
    if (scroll) active.scrollIntoView({ block: "nearest" });
  }
  else input.removeAttribute("aria-activedescendant");
}

let _dragReorderFromIdx = null;

function pbpTagQuoteSyntax() {
  const service = pbpBookmarkServiceId(settings);
  return service === "karakeep" || service === "linkding";
}
// True while a leading quote has no closing quote yet (a backslash escapes the
// next character, as in pbpSplitTagInput).
function pbpTagQuoteOpen(text) {
  const source = String(text ?? "").trimStart();
  for (let i = 1; i < source.length; i++) {
    if (source[i] === "\\") { i++; continue; }
    if (source[i] === '"') return false;
  }
  return true;
}

// `literal` is for names that already exist on the service: alignment only, no
// minting and no whitespace rewrite. Typed, pasted and completed input keeps the
// canonical path.
function addTag(tag, { literal = false } = {}) {
  if (typeof tag !== "string" || !tag) return;
  tag = literal ? pbpAlignTagName(tag, pbpPopupTagContext()).name : pbpCanonicalTagName(tag, pbpPopupTagContext());
  if (!tag) return;
  const key = pbpTagDedupeKey(tag);
  const already = currentTags.find(t => pbpTagDedupeKey(t) === key);
  if (already !== undefined) return already;
  currentTags.push(tag);
  // K75: this is the only entry point that pushes a tag on the user's
  // behalf (typed, chip click, AI-chip click, paste, preset) -- see
  // popup.js's _tagsUserTouched comment for what must never set this.
  if (typeof _tagsUserTouched !== "undefined") _tagsUserTouched = true;
  renderTags();
  return tag;
}

// An exact chip name removes only that chip (a bookmark may hold two server
// names of one group); any other spelling removes its group.
function removeTag(tag) {
  if (currentTags.includes(tag)) currentTags = currentTags.filter((t) => t !== tag);
  else {
    const key = pbpTagDedupeKey(tag);
    currentTags = currentTags.filter((t) => pbpTagDedupeKey(t) !== key);
  }
  if (typeof _tagsUserTouched !== "undefined") _tagsUserTouched = true;
  // Codex r2 M3: a removed tag loses its AI provenance - if the user
  // re-adds the same name by hand, replace-mode regen must treat it as
  // the user's tag and never retract it.
  if (typeof _aiSessionAddedTags !== "undefined") _aiSessionAddedTags.delete(pbpTagDedupeKey(tag));
  renderTags();
}

// The tag a self-hosted server refused as too long, kept with the tag list it
// was refused in: any change to the list makes the signature differ, so the
// mark leaves with the next render and never needs its own clearing hook.
let _invalidTagMark = null;
function markInvalidTag(name) {
  _invalidTagMark = typeof name === "string" && name ? { key: pbpTagDedupeKey(name), sig: currentTags.join("\n") } : null;
  renderTags();
}
function renderTags() {
  const d = $id("tags-display"); d.innerHTML = "";
  const invalidKey = _invalidTagMark && _invalidTagMark.sig === currentTags.join("\n") ? _invalidTagMark.key : null;
  if (!invalidKey) _invalidTagMark = null;
  currentTags.forEach((tag, idx) => {
    const el = document.createElement("span"); el.className = "tag-item";
    el.draggable = true;
    el.dataset.idx = idx;
    if (invalidKey && pbpTagDedupeKey(tag) === invalidKey) el.setAttribute("aria-invalid", "true");
    const handle = document.createElement("span");
    handle.className = "tag-drag-handle";
    // Grip dots are CSS-drawn (radial-gradient), not a ⋮⋮ (U+22EE) glyph,
    // which can fall back to a slow emoji font on Windows hi-DPI Chrome.
    handle.setAttribute("aria-hidden", "true");
    el.appendChild(handle);
    const rm = document.createElement("button");
    rm.type = "button";
    rm.className = "tag-remove";
    rm.innerHTML = PBP_ICONS.cross;
    rm.title = t("tagRemoveAria", tag);
    rm.setAttribute("aria-label", t("tagRemoveAria", tag));
    rm.addEventListener("click", () => removeTag(tag));
    el.append(pbpTagText(tag), rm);
    el.addEventListener("dragstart", (e) => {
      _dragReorderFromIdx = idx;
      e.dataTransfer.effectAllowed = "move";
      // Custom MIME (not text/plain): a drop onto the text input can't then
      // trigger the browser's native "insert dragged text" and stamp the index in.
      e.dataTransfer.setData("application/x-pb-tag-reorder", String(idx));
      el.classList.add("dragging");
    });
    el.addEventListener("dragend", () => { el.classList.remove("dragging"); _dragReorderFromIdx = null; });
    el.addEventListener("dragover", (e) => { e.preventDefault(); el.classList.add("drag-over"); });
    el.addEventListener("dragleave", () => el.classList.remove("drag-over"));
    el.addEventListener("drop", (e) => {
      e.preventDefault(); el.classList.remove("drag-over");
      const fromIdx = _dragReorderFromIdx;
      const toIdx = idx;
      if (fromIdx !== null && fromIdx !== toIdx) {
        const [moved] = currentTags.splice(fromIdx, 1);
        currentTags.splice(toIdx, 0, moved);
        if (typeof _tagsUserTouched !== "undefined") _tagsUserTouched = true;   // K75: reorder is a user edit too
        renderTags();
      }
    });
    d.appendChild(el);
  });
  const clearBtn = $id("tags-clear-all");
  if (clearBtn) clearBtn.classList.toggle("hidden", currentTags.length < 2);
  const copyBtn = $id("tags-copy-all");
  if (copyBtn) copyBtn.classList.toggle("hidden", currentTags.length < 1);
  renderLastUsedHint();
  syncSuggestTagStates();
  // K73: presets are a one-way "already inserted" marker (.used), never a
  // currentTags-derived mirror -- but once the tag list is cleared to zero,
  // that "inserted" claim is no longer true for any preset, so every one of
  // them resets. This is the only reset direction (remove/enable, never
  // add/disable), so it can't strand a preset in a disabled+focused state.
  // Living here (not in the tags-clear-all click handler) covers all three
  // ways currentTags reaches zero: Clear all, loadBookmarkForEdit(), and
  // deleting tags one by one down to none -- they all funnel through renderTags.
  if (!currentTags.length) {
    document.querySelectorAll("#tag-presets .preset-btn.used").forEach((b) => {
      b.classList.remove("used");
      b.disabled = false;
    });
  }
  if (typeof updateCharCount === "function") updateCharCount();
  if (typeof pbpRememberPopupDraft === "function") pbpRememberPopupDraft();
}

function syncSuggestTagStates() {
  const usedTags = new Set(currentTags.map(pbpTagDedupeKey));
  document.querySelectorAll("#pinboard-suggest-tags .stag, #ai-suggest-tags .stag").forEach((el) => {
    const tag = pbpTagDedupeKey(el.dataset.tag || "");
    if (usedTags.has(tag)) { el.classList.add("used"); el.disabled = true; }
    else { el.classList.remove("used"); el.disabled = false; }
  });
  // A saved linkding bookmark may already have every rule tag. Removing
  // one from the form makes the batch action useful again.
  const ruleAll = document.querySelector("#add-all-suggest[data-rule-tags]");
  if (ruleAll) ruleAll.disabled = !document.querySelector("#pinboard-suggest-tags .stag:not(.used)");
  pbpSyncRovingToolbars();
}

// ---- K72 乙: one Tab stop per chip group (container-level roving) ----
// Between #tags-input and the three save checkboxes the popup used to park
// 16-27 Tab stops, one per chip. The stop now lives on the CONTAINER and
// never on a chip: a chip the user adopts goes `disabled` (above), and a
// disabled button is not focusable -- had the stop been pinned to a chip,
// adopting that one chip would have dropped the whole group out of the
// keyboard order (the #88 failure mode, strictly worse than the status quo).
//
// role="toolbar", never listbox: #tags-autocomplete already owns listbox and
// #tags-input is its role="combobox" aria-controls owner; a second listbox
// here would pollute that relationship. Accessible names are static in
// popup.html (data-i18n-aria), so they follow the language switch for free.
//
// Ring membership = the chips PLUS every other focusable the group renders
// INSIDE the toolbar: the "Add all" button, and (cache hits only) the two
// .regen-link anchors renderAITags appends with the "cached" hint. They are
// all tabindex="-1" like the chips, so each one has to ride the ring or it
// would be keyboard-dead -- and a focusable left OUT of both lists silently
// re-adds a tab stop, which is what the cached-AI state did before this list
// grew .regen-link (three stops for one group). One selector, two consumers:
// pbpRovingItems (the ring) and pbpSyncRovingToolbars (the tabindex sweep)
// must never drift apart.
// #ai-tags-btn (generate) is deliberately NOT a member: it spends tokens, it
// is not a peer option among the chips, and it keeps an ordinary Tab stop of
// its own -- it is hidden whenever chips are on screen (_aiParkTagsBtn), so
// the group is still exactly one stop.
const PBP_ROVING_EXTRA_ITEMS = ".add-all-link, .regen-link";
const PBP_ROVING_GROUPS = [
  { id: "tag-presets", chip: ".preset-btn" },
  { id: "pinboard-suggest-tags", chip: ".stag" },
  { id: "ai-suggest-tags", chip: ".stag" },
];
function pbpRovingSpec(container) {
  return PBP_ROVING_GROUPS.find((g) => g.id === container.id) || null;
}
function pbpRovingItemSel(spec) {
  return `${spec.chip}, ${PBP_ROVING_EXTRA_ITEMS}`;
}
// Live queries, every time: which chip is disabled changes on every add and
// remove, so a cached ring would hand focus to a dead button.
function pbpRovingChips(container, spec) {
  return [...container.querySelectorAll(spec.chip)].filter((el) => !el.disabled);
}
function pbpRovingItems(container, spec) {
  return [...container.querySelectorAll(pbpRovingItemSel(spec))]
    .filter((el) => !el.disabled && !el.classList.contains("hidden"));
}
function pbpRovingFocusIn(e) {
  const c = e.currentTarget;
  const spec = pbpRovingSpec(c);
  if (!spec) return;
  // Focus already landed on a chip (Tab forward through us, or a mouse
  // click): drop the container out of the tab sequence, or Shift+Tab off the
  // first chip would hit the container, get forwarded straight back to that
  // same chip, and trap the user inside the group. focusout restores it.
  if (e.target !== c) { c.tabIndex = -1; return; }
  const first = pbpRovingChips(c, spec)[0];
  if (!first) return; // no live chip: the container itself is a valid, quiet stop
  c.tabIndex = -1;
  first.focus({ preventScroll: true });
}
function pbpRovingFocusOut(e) {
  const c = e.currentTarget;
  if (e.relatedTarget && c.contains(e.relatedTarget)) return;
  if (c.getAttribute("role") === "toolbar") c.tabIndex = 0;
}
function pbpRovingKeydown(e) {
  if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
  if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
  const c = e.currentTarget;
  const spec = pbpRovingSpec(c);
  if (!spec) return;
  const fwd = e.key === "ArrowRight", back = e.key === "ArrowLeft";
  const home = e.key === "Home", end = e.key === "End";
  if (!fwd && !back && !home && !end) return;
  const items = pbpRovingItems(c, spec);
  if (!items.length) return;
  const at = items.indexOf(document.activeElement);
  let next;
  if (home) next = items[0];
  else if (end) next = items[items.length - 1];
  else if (at < 0) next = fwd ? items[0] : items[items.length - 1]; // focus still on the container
  else next = items[(at + (fwd ? 1 : -1) + items.length) % items.length];
  e.preventDefault();
  next.focus({ preventScroll: true });
}
// Called from syncSuggestTagStates above -- which is itself the first line of
// pbpAssignAltNumBadges, i.e. it rides BOTH of the single points that already
// run on every chip rebuild (buildSuggestGroup's finally, renderAITags, every
// renderTags). No observer, no third lifecycle hook.
function pbpSyncRovingToolbars() {
  PBP_ROVING_GROUPS.forEach((spec) => {
    const c = $id(spec.id);
    if (!c) return;
    if (!c.dataset.pbpRoving) {
      // Bound on the container, never on document: popup-tags.js already
      // drives the autocomplete dropdown from ArrowUp/Down on #tags-input,
      // and a document-level listener would race it.
      c.addEventListener("focusin", pbpRovingFocusIn);
      c.addEventListener("focusout", pbpRovingFocusOut);
      c.addEventListener("keydown", pbpRovingKeydown);
      c.dataset.pbpRoving = "1";
    }
    c.querySelectorAll(pbpRovingItemSel(spec)).forEach((el) => { el.tabIndex = -1; });
    if (!c.querySelector(spec.chip)) {
      // Skeleton, empty result, AI error, or presets never configured: no
      // chips at all means no toolbar, so Tab must not stop on nothing.
      c.removeAttribute("role");
      c.removeAttribute("tabindex");
      return;
    }
    c.setAttribute("role", "toolbar");
    // A rebuild can land while focus sits inside the group (chip click ->
    // renderTags). Handing the container tabIndex 0 mid-visit would re-arm the
    // Shift+Tab trap pbpRovingFocusIn exists to prevent.
    c.tabIndex = c.contains(document.activeElement) ? -1 : 0;
  });
}

// Alt+1..9 slot assignment across BOTH chip rows (suggest, then AI, document
// order). Called only when a chip list is REBUILT (suggest render / AI tags
// render), never on add/remove: the old handler re-indexed the surviving
// :not(.used) chips on every keypress, so each add shifted every later digit
// and Alt+2 could land three chips away from the visibly-second one. Slots
// are therefore STABLE within a render cycle -- a chip used mid-cycle keeps
// its badge but goes disabled, it does not free its number for a neighbor.
// Duplicate tag strings (the same tag can appear in both the popular and the
// recommended API arrays) share one slot: adding either marks both used via
// syncSuggestTagStates, so giving each its own digit would strand a dead slot.
// The visible digit badge IS the mapping the keydown handler resolves
// ([data-alt-num]), so what the user sees is what Alt+N does by construction.
function pbpAssignAltNumBadges() {
  syncSuggestTagStates(); // used-state must be settled BEFORE slots are handed out
  const byTag = new Map(); // dedupe key -> slot (group twins share, as syncSuggestTagStates marks them used together)
  let next = 1;
  document.querySelectorAll("#pinboard-suggest-tags .stag, #ai-suggest-tags .stag").forEach((el) => {
    delete el.dataset.altNum;
    el.removeAttribute("aria-keyshortcuts");
    const old = el.querySelector(".stag-num");
    if (old) old.remove();
    const tag = pbpTagDedupeKey(el.dataset.tag || "");
    let slot = byTag.get(tag);
    if (slot === undefined) {
      if (el.classList.contains("used") || next > 9) return; // used at render time gets no slot
      slot = next++;
      byTag.set(tag, slot);
    }
    el.dataset.altNum = String(slot);
    el.setAttribute("aria-keyshortcuts", "Alt+" + slot);
    const b = document.createElement("span");
    b.className = "stag-num";
    b.setAttribute("aria-hidden", "true");
    b.textContent = String(slot);
    el.prepend(b);
  });
  // One hint, riding whichever row actually holds numbered chips first -- the
  // old version lived inside the first suggest group only, so "no suggestions
  // but AI tags present" showed working Alt+N with zero affordance.
  document.querySelectorAll(".alt-num-hint").forEach((h) => h.remove());
  const first = document.querySelector(".stag[data-alt-num]");
  if (!first) return;
  const host = first.closest(".suggest-area");
  if (!host) return;
  const hint = document.createElement("span");
  hint.className = "kb-hint alt-num-hint";
  hint.dataset.i18n = "kbdAltTagHint";
  hint.textContent = t("kbdAltTagHint");
  // At the END of that area's last row, right-aligned (popup.css): placed
  // after the group label it pushed that row's chips right of the next
  // row's (critique 2026-10-19), and at the end of the FIRST row a long
  // locale wrapped it onto a line of its own between the popular and
  // recommended groups (de at 420px, critique 2026-10-20).
  const groups = host.querySelectorAll(".suggest-group");
  (groups.length ? groups[groups.length - 1] : host).append(hint);
}
