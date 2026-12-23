// ============================================================
// Pinboard Bookmark Enhanced - library-vocab.js
// Vocabulary for the current personal library. This page owns the list,
// selection, batch actions, detail pane and export menu. vocab-send.js
// handles TSV export and sends to Anki and Eudic.
// ============================================================

// var, not let, for the two names this file shares with options-vocab.js:
// the two pages never co-load, but tests/options-vocab-tests.html loads BOTH
// files, and a second top-level `let` of the same name is a SyntaxError that
// kills the whole script. `var` redeclaration is harmless, and on that page
// the two halves sharing one generation counter is exactly what the Drive
// tests already assume.
var _vocabRenderGen = 0; // guards stale async renders (account switch mid-fetch)
var _vocabFlashTimer = 0; // guards two flashes racing to clear each other's text early
var _vocabExportSession = null; // the open Export menu (count row), if any
var _vocabExportBusy = false;    // a TSV / Anki / Eudic export is running
let _vocabRows = [];     // last render's rows for the current owner
// A completed write refreshes data even after navigation; only the latest
// query may reopen its result. Reconcile-only clears do not change intent.
let _vocabLookupIntent = 0;
let _vocabViewRows = []; // current filtered + sorted view (selection boundary)
let _vocabSelected = new Set();
let _vocabFrozenOrder = null; // Map id -> row position while edits hold the order (pbpVocabApplyFrozenOrder)
// Deleted-card exit, decoupled from the data path: the mutation and reload
// fire immediately; only the reload's final DOM commit waits out this window
// (see _pbpVocabExitSettle call in _pbpVocabReloadAfterMutation), so the
// owner/gen guards keep their exact timing and ordering.
let _vocabExitHoldUntil = 0;
function _pbpVocabMarkExit(cards) {
  if (!document.documentElement.classList.contains("motion-ready")) return;
  if (typeof pbpPrefersReducedMotion === "function" && pbpPrefersReducedMotion()) return;
  let marked = false;
  for (const el of cards) {
    if (el && el.isConnected) { el.classList.add("card-exit"); marked = true; }
  }
  // library.css .card-exit: --motion-collapse-out (160ms) plus a frame.
  if (marked) _vocabExitHoldUntil = performance.now() + 180;
}
async function _pbpVocabExitSettle() {
  const wait = _vocabExitHoldUntil - performance.now();
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
}
let _vocabLastSelectedId = null;
let _vocabRenderLimit = 100;
let _vocabBatchBusy = false;
let _vocabOwnerLabel = ""; // Localized label for the current personal library
// Raw owner scope of the last successfully committed render (renderVocabPanel
// or _pbpVocabReloadAfterMutation's success path). Read by _pbpVocabSoftReload
// (I3) to tell "the account under me actually changed" apart from "nothing
// changed, this is just a freshness re-fire" BEFORE any await -- the same
// fail-closed-first timing _pbpVocabClearVisibleState already uses.
let _vocabCurrentOwner = null;
const PBP_VOCAB_RENDER_BATCH = 100;
const _vocabCollator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });

// Detail-pane activation hook, implemented below by _pbpVocabRenderDetail.
// `true` = this is a user activation, so narrow mode swaps to the detail pane
// (a plain refresh render must not, see _pbpVocabRenderDetail).
let _pbpVocabOnRowActivate = (w) => _pbpVocabRenderDetail(w, true);
// Id of the word currently shown in the detail pane (or null); read by the
// mutation-reload and generic-render paths to re-find and re-mark its row.
let _pbpVocabDetailWordId = null;

function pbpVocabSearchText(value) {
  return String(value || "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/i\u0307/g, "i")
    .replace(/ß/g, "ss")
    .replace(/ς/g, "σ")
    .trim();
}

function pbpVocabFilterSort(rows, query, group, sortMode, status, language) {
  const needle = pbpVocabSearchText(query);
  const groupName = typeof pbpVocabNormalizeGroupName === "function"
    ? pbpVocabNormalizeGroupName(group) : String(group || "").trim();
  // Two states only ("known" and everything else): the store clamps writes
  // to new/known, and records predating the flag read as "new" here.
  const wantStatus = status === "known" || status === "new" ? status : "";
  const wantLanguage = pbpDictPrimaryLang(language);
  const matches = value => pbpVocabSearchText(value).includes(needle);
  const filtered = (Array.isArray(rows) ? rows : []).filter((row) => {
    if (wantLanguage && (pbpDictPrimaryLang(row && row.language) || "und") !== wantLanguage) return false;
    if (wantStatus && (String((row && row.status) || "new") === "known" ? "known" : "new") !== wantStatus) return false;
    if (!groupName && !needle) return true;
    const groups = typeof pbpVocabGroups === "function" ? pbpVocabGroups(row) : [];
    if (groupName && !groups.includes(groupName)) return false;
    if (!needle) return true;
    if (matches(row?.term) || matches(row?.lemma) || matches(row?.gloss) || matches(row?.note)
        || groups.some(matches)) return true;
    return Array.isArray(row?.contexts) && row.contexts.some(ctx => matches(ctx?.quote) || matches(ctx?.articleTitle));
  }).map((row, index) => ({ row, index }));

  const mode = ["oldest", "az", "za"].includes(sortMode) ? sortMode : "latest";
  filtered.sort((a, b) => {
    let cmp = 0;
    if (mode === "latest" || mode === "oldest") {
      cmp = (Number(a.row.updatedAt) || Number(a.row.createdAt) || 0)
        - (Number(b.row.updatedAt) || Number(b.row.createdAt) || 0);
      if (mode === "latest") cmp *= -1;
    } else {
      cmp = _vocabCollator.compare(String(a.row.term || a.row.lemma || ""), String(b.row.term || b.row.lemma || ""));
      if (mode === "za") cmp *= -1;
    }
    return cmp || a.index - b.index;
  });
  return filtered.map((item) => item.row);
}

// Row order held still while the user works through the list (critique
// round 5, 2026-10-22): a status flip, a group edit or a note bumps
// updatedAt, and under the default newest-first sort the row would jump to
// the top under the user's hand. `order` maps id -> position at the moment
// of the first edit. Rows it knows keep their relative order inside the
// slots the sort gave them; rows it does not know (a word another tab or a
// Drive pull just added) keep the slot the sort chose. Pure: the caller
// decides when a freeze starts and ends.
function pbpVocabApplyFrozenOrder(rows, order) {
  if (!(order instanceof Map) || !order.size || !Array.isArray(rows)) return rows;
  const slots = [];
  const held = [];
  rows.forEach((row, i) => {
    if (row && order.has(row.id)) { slots.push(i); held.push(row); }
  });
  held.sort((a, b) => order.get(a.id) - order.get(b.id));
  const out = rows.slice();
  slots.forEach((slot, k) => { out[slot] = held[k]; });
  return out;
}

// Read-only stats over the owner's full row set. `now` injected for testability.
function pbpVocabStats(rows, now) {
  const groups = new Set();
  const langs = new Set();
  let learning = 0, known = 0, added7 = 0, added30 = 0;
  let latestCreatedAt = 0;
  const d7 = now - 7 * 86400000, d30 = now - 30 * 86400000;
  for (const r of rows) {
    if (String(r.status || "new") === "known") known++; else learning++;
    for (const g of pbpVocabGroups(r)) groups.add(g);
    if (r.language && r.language !== "und") langs.add(r.language);
    if (r.createdAt >= d7) added7++;
    if (r.createdAt >= d30) added30++;
    const created = Number(r.createdAt) || 0;
    if (created > latestCreatedAt) latestCreatedAt = created;
  }
  return { total: rows.length, learning, known, groups: groups.size, languages: langs.size, added7, added30, latestCreatedAt };
}

function pbpVocabSelectResults(selected, rows, mode) {
  const next = new Set(selected || []);
  for (const row of (Array.isArray(rows) ? rows : [])) {
    if (!row || !row.id) continue;
    if (mode === "invert") {
      if (next.has(row.id)) next.delete(row.id); else next.add(row.id);
    } else {
      next.add(row.id);
    }
  }
  return next;
}

function pbpVocabSelectRange(selected, rows, anchorId, targetId, checked) {
  const next = new Set(selected || []);
  const ids = (Array.isArray(rows) ? rows : []).map((row) => row && row.id);
  const start = ids.indexOf(anchorId);
  const end = ids.indexOf(targetId);
  if (start < 0 || end < 0) {
    if (targetId) checked ? next.add(targetId) : next.delete(targetId);
    return next;
  }
  const lo = Math.min(start, end), hi = Math.max(start, end);
  for (let i = lo; i <= hi; i++) {
    if (!ids[i]) continue;
    checked ? next.add(ids[i]) : next.delete(ids[i]);
  }
  return next;
}

// One selection gesture, four entry points: Ctrl/Cmd+click, Ctrl/Cmd+Space,
// Shift+click, Shift+Space. `range` sets the whole anchor..target interval to
// what a plain toggle of THIS row would have produced -- which is what keeps
// "Shift over an already-selected block deselects it", the semantics the
// checkbox era got for free from the browser-toggled `checkbox.checked`.
// The anchor moves to the last operated row either way (unchanged rule).
function _pbpVocabRowSelect(w, range) {
  // A batch mutation is mid-flight and owns every row it is about to rewrite;
  // the checkbox era expressed this as `checkbox.disabled`, which went away
  // with the checkbox.
  if (_vocabBatchBusy) return;
  _pbpVocabDropDoneMessage();
  const want = !_vocabSelected.has(w.id);
  if (range && _vocabLastSelectedId) {
    _vocabSelected = pbpVocabSelectRange(_vocabSelected, _vocabViewRows,
      _vocabLastSelectedId, w.id, want);
  } else if (want) {
    _vocabSelected.add(w.id);
  } else {
    _vocabSelected.delete(w.id);
  }
  _vocabLastSelectedId = w.id;
  _pbpVocabSyncSelectionUi();
}

// Master-detail activation: hand the word to the detail pane and mark this row
// as the current one. Exactly one row carries aria-current, so clear the
// others first. Split out of the click handler because the same activation is
// now one of three things a click can mean (see the handler below).
function _pbpVocabActivateRow(w, card) {
  _pbpVocabDropDoneMessage();
  _pbpVocabOnRowActivate(w);
  document.querySelectorAll("#vocab-list .vocab-card[aria-current]").forEach((el) => el.removeAttribute("aria-current"));
  card.setAttribute("aria-current", "true");
  // Keep the list's single tab stop on the row the detail pane is showing:
  // that is what the narrow-mode Back button and every focus-restore path
  // already treat as "where the user was", so the two must not disagree.
  _pbpVocabSetRowTabStop(card.querySelector(".notes-card-head"));
}

// One Tab stop for the row grid, with Up/Down/Home/End moving among its
// reading buttons: the same recipe library.js uses for the page's tab strip
// and options.js for its sidebar. Navigation never selects a row (Ctrl/
// Shift+Space remains the separate multi-select path); in the two-pane
// layout it opens the focused row a beat later (_pbpVocabScheduleFollow).
function _pbpVocabRowHeads() {
  const list = $id("vocab-list");
  return list ? [...list.querySelectorAll(".vocab-card .notes-card-head")] : [];
}

function _pbpVocabSetRowTabStop(head) {
  if (!head) return;
  for (const el of _pbpVocabRowHeads()) el.tabIndex = el === head ? 0 : -1;
}

// Re-derived after every render: rows are rebuilt wholesale on filter, sort
// and reload, and a stop pointing at a discarded node leaves the list with
// none at all. An append render (Load more) keeps the stop it already has --
// every row it added is fresh, hence tabIndex -1 from the builder.
function _pbpVocabSyncRowTabStops() {
  const heads = _pbpVocabRowHeads();
  if (!heads.length) return;
  const list = $id("vocab-list");
  const current = list && list.querySelector(".vocab-card[aria-current] .notes-card-head");
  _pbpVocabSetRowTabStop(heads.find((el) => el.tabIndex === 0) || current || heads[0]);
}

// No render-index parameter any more: its only job was the expandable body's
// DOM id, and the master-detail row has no body to address.
function _pbpVocabBuildRow(w) {
  const card = document.createElement("div");
  card.className = "notes-card vocab-card";
  // role=row + role=gridcell, not listitem (user ruling 2026-08-06: the
  // per-row checkbox is gone and selection is carried by the row's own fill).
  // `aria-selected` is only supported on grid/listbox descendants -- declared
  // on a `listitem` it is invalid ARIA that assistive tech drops silently, so
  // deleting the checkbox without moving the role would have deleted the
  // screen-reader path with it. Each gridcell carries one reading button;
  // deletion lives in the detail pane and batch toolbar, as in the notes view.
  card.setAttribute("role", "row");
  card.dataset.vocabId = w.id;
  const isSelected = _vocabSelected.has(w.id);
  card.setAttribute("aria-selected", isSelected ? "true" : "false");
  card.classList.toggle("selected", isSelected); // drives the row accent band

  const top = document.createElement("div");
  top.className = "notes-card-top";
  top.setAttribute("role", "gridcell");

  const head = document.createElement("button");
  head.type = "button";
  head.className = "notes-card-head";
  // K89: "/" (jump to the search box) rides along with the existing
  // multi-select chords -- it fires from anywhere in the list (see the
  // #vocab-list keydown below), not just this row, but this is the only
  // per-row control an assistive-tech user reading a row would query.
  head.setAttribute("aria-keyshortcuts", "/ K Delete Escape");
  // Roving tabindex (see _pbpVocabSyncRowTabStops): every row builds OUT of
  // the tab order and exactly one is put back in per render.
  head.tabIndex = -1;

  const main = document.createElement("span");
  main.className = "notes-card-main";

  // Fixed two-line rhythm (spec §3.6): line 1 = term + language + known as
  // plain text, line 2 = gloss | groups. The gloss used to live in the
  // wrapping chip row, so a long AI gloss pushed the chips onto extra lines
  // and every card ended up a different height (real-device report).
  const headline = document.createElement("span");
  headline.className = "vocab-row-headline";
  const titleEl = document.createElement("span");
  titleEl.className = "notes-row-title";
  titleEl.lang = w.language || "und";
  titleEl.textContent = w.term;
  headline.appendChild(titleEl);

  const meta = document.createElement("span");
  meta.className = "notes-row-meta";
  const languageLabel = pbpDictLanguageLabel(w.language, document.documentElement.lang);
  if (languageLabel) {
    // The book's common language is left to screen readers (a column of
    // "English" under every English word tells the eye nothing); any other
    // language still shows (_pbpVocabCommonLanguage).
    const langChip = document.createElement("span");
    const common = !!_vocabCommonLanguage && String(w.language || "") === _vocabCommonLanguage;
    langChip.className = common ? "sr-only" : "notes-meta-chip";
    langChip.textContent = languageLabel;
    meta.appendChild(langChip);
  }
  if (String(w.status || "new") === "known") {
    const statusChip = document.createElement("span");
    statusChip.className = "notes-meta-chip vocab-status-chip";
    statusChip.textContent = t("vocabStatusKnown");
    meta.appendChild(statusChip);
  }
  headline.appendChild(meta);
  main.appendChild(headline);

  if (w.gloss) {
    const glossLine = document.createElement("span");
    glossLine.className = "vocab-row-gloss";
    // Keep a readable preview across paragraph boundaries; the first line
    // of an older imported entry can be only a heading. Stored text is intact.
    glossLine.textContent = (w.gloss || "").replace(/\s+/gu, " ").trim();
    main.appendChild(glossLine);
  }
  // Groups as plain text on line two's right end (spec §3.6); the " · "
  // between them is CSS (.vocab-row-groups > span + span::before).
  const groupNames = pbpVocabGroups(w);
  if (groupNames.length) {
    const groupsEl = document.createElement("span");
    groupsEl.className = "vocab-row-groups";
    for (const group of groupNames) {
      const part = document.createElement("span");
      part.textContent = group;
      groupsEl.appendChild(part);
    }
    main.appendChild(groupsEl);
  }

  head.appendChild(main);
  top.appendChild(head);

  card.appendChild(top);

  // Desktop list grammar: a plain click reads the row (activation), a
  // modified click selects it for the batch bar. The two are deliberately
  // separate verbs -- selecting must NOT move the detail pane, or building a
  // 20-row selection would re-render the right pane 20 times.
  head.addEventListener("click", (e) => {
    if (e.shiftKey) { _pbpVocabRowSelect(w, true); return; }
    if (e.ctrlKey || e.metaKey) { _pbpVocabRowSelect(w, false); return; }
    _pbpVocabActivateRow(w, card);
  });
  // Multi-select is a pointer gesture only (user ruling 2026-10-22: the
  // Ctrl+Space / Shift+Space chords are gone -- on a Mac they collide with
  // the input-source switch and Spotlight). A modified Space is swallowed
  // rather than left to the button: its synthesised click would carry the
  // modifier into the click handler above and select after all.
  head.addEventListener("keydown", (e) => {
    if (e.key !== " " && e.key !== "Spacebar") return;
    if (e.shiftKey || e.ctrlKey || e.metaKey) e.preventDefault();
  });

  return card;
}

function _pbpVocabBuildLemmaEditor(w) {
  const owner = _vocabCurrentOwner;
  const { sec, body } = _pbpVocabHangSection("vocab-sec-lemma", "vocabLemmaLabel");
  const unit = document.createElement("span");
  unit.className = "vocab-group-unit vocab-lemma-control";
  const lemmaInput = document.createElement("input");
  lemmaInput.type = "text";
  lemmaInput.className = "vocab-lemma-input";
  lemmaInput.value = lemmaInput.defaultValue = w.lemma || "";
  lemmaInput.lang = w.language || "und";
  lemmaInput.autocomplete = "off";
  lemmaInput.placeholder = t("vocabLemmaPlaceholder");
  lemmaInput.setAttribute("aria-label", t("vocabLemmaLabel"));
  lemmaInput.setAttribute("aria-describedby", "vocab-lemma-hint");
  const save = document.createElement("button");
  save.type = "button";
  save.className = "btn btn-sm vocab-group-step vocab-lemma-save";
  setBtnIcon(save, "check", "");
  save.title = t("hlSave");
  save.setAttribute("aria-label", t("hlSave"));
  const dirty = () => pbpDictNormalizeTerm(lemmaInput.value) !== pbpDictNormalizeTerm(lemmaInput.defaultValue);
  const sync = () => { save.disabled = !dirty(); };
  lemmaInput.addEventListener("input", sync);
  lemmaInput.addEventListener("keydown", event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape" && dirty()) {
      event.preventDefault(); event.stopPropagation();
      lemmaInput.value = lemmaInput.defaultValue; sync();
    } else if (event.key === "Enter" && !save.disabled) {
      event.preventDefault(); save.click();
    }
  });
  save.addEventListener("click", async () => {
    if (save.disabled) return;
    save.disabled = true;
    lemmaInput.disabled = true;
    const gen = ++_vocabRenderGen;
    const lemma = pbpDictNormalizeTerm(lemmaInput.value);
    const live = () => gen === _vocabRenderGen && _vocabCurrentOwner === owner &&
      _pbpVocabDetailWordId === w.id && lemmaInput.isConnected;
    try {
      const currentOwner = await pbpVocabCurrentOwner();
      if (!live()) return;
      if (_pbpVocabOwnerMoved(currentOwner, owner, gen)) return;
      const ok = await pbpVocabSetLemma(w.id, owner, lemma);
      const refreshed = await _pbpVocabReloadAfterMutation(owner, gen);
      if (gen === _vocabRenderGen && (!ok || !refreshed)) _pbpVocabFlashStatus(false, t(!ok ? "vocabBatchFailed" : "vocabRefreshFailed"));
    } catch (err) {
      console.warn("library base form save failed:", err.name, err.message);
      if (live()) _pbpVocabFlashStatus(false, t("vocabBatchFailed"));
    } finally {
      if (lemmaInput.isConnected) { lemmaInput.disabled = false; sync(); }
    }
  });
  sync();
  unit.append(lemmaInput, save);
  const hint = document.createElement("p");
  hint.id = "vocab-lemma-hint";
  hint.className = "vocab-ref-free vocab-lemma-hint";
  hint.textContent = t("vocabLemmaHint");
  body.append(unit, hint);
  const base = pbpDictNormalizeTerm(w.lemma) || w.term;
  const key = pbpDictCacheKeyPublic(w.language, base);
  const relatives = _vocabRows.filter(row => row.id !== w.id && row.owner === owner &&
    (pbpDictCacheKeyPublic(row.language, pbpDictNormalizeTerm(row.lemma) || row.term) === key ||
      pbpDictCacheKeyPublic(row.language, row.term) === key));
  const storedBase = _vocabRows.some(row => row.owner === owner && pbpDictCacheKeyPublic(row.language, row.term) === key);
  if (relatives.length || (w.lemma && !storedBase)) {
    const family = document.createElement("div");
    family.className = "vocab-word-family";
    family.setAttribute("role", "group");
    family.setAttribute("aria-label", t("vocabWordFamily"));
    for (const related of relatives) {
      const link = document.createElement("button");
      link.type = "button";
      link.className = "btn btn-sm ghost vocab-family-word";
      link.lang = related.language || "und";
      link.textContent = related.term;
      link.addEventListener("click", () => {
        if (_vocabCurrentOwner === owner) _pbpVocabOpenSavedWord(related.id);
      });
      family.appendChild(link);
    }
    if (w.lemma && !storedBase) {
      const lookup = document.createElement("button");
      lookup.type = "button";
      lookup.className = "btn btn-sm ghost vocab-lookup-base";
      setBtnIcon(lookup, "book", t("vocabLookupBaseForm"));
      lookup.addEventListener("click", () => {
        if (_vocabCurrentOwner === owner && _pbpVocabDetailWordId === w.id) _pbpVocabLookupOther(base, w.language);
      });
      family.appendChild(lookup);
    }
    body.appendChild(family);
  }
  return sec;
}

// The word whose resting note the reader expanded ("Show full note"), and one
// ResizeObserver for every note box (_pbpVocabSyncNoteMore).
let _vocabNoteExpandedId = null;
// The note count shows once fewer than this many characters remain.
const PBP_VOCAB_NOTE_COUNT_FROM = 50;
const _vocabNoteObserver = typeof ResizeObserver === "function"
  ? new ResizeObserver((entries) => entries.forEach((entry) => _pbpVocabSyncNoteMore(entry.target)))
  : null;

// Ported verbatim from the pre-migration row builder; _pbpVocabRenderDetail
// below wires it into the detail pane.
// Note editor. The field, its concurrent-merge rule and the Drive privacy
// copy ("may include ... notes") all existed with no way to type into it.
// Save is explicit (mutation-at-confirm discipline, same as every other
// vocab edit); the button only appears once the text actually differs.
// Returns { wrap, save }: the field stays in the reading flow, the commit
// button belongs to the pane's closing action row (v2b, user-chosen). They
// are built together because the save button's whole existence is derived
// from the field's dirty state.
function _pbpVocabBuildNoteEditor(w) {
  // The owner this editor was rendered for (see _pbpVocabOwnerMoved).
  const renderOwner = _vocabCurrentOwner;
  const noteWrap = document.createElement("div");
  noteWrap.className = "vocab-note-edit";
  const noteInput = document.createElement("textarea");
  noteInput.className = "vocab-note-input";
  noteInput.rows = 2;
  noteInput.maxLength = 500;
  // The empty field collapses to one line. Keep the invitation short in all
  // locales; the full writing/autosave guidance remains its native tooltip
  // and accessible description alongside the section's "My note" name.
  noteInput.placeholder = t("libraryNotePlaceholderShort");
  noteInput.title = t("libraryNotePlaceholder");
  noteInput.setAttribute("aria-label", t("librarySectionMyNote"));
  noteInput.value = w.note || "";
  // Announced, not labelled: the chords have no visible affordance of their
  // own, and the page already declares its shortcuts this way (the row head's
  // "/ K Delete Escape").
  noteInput.setAttribute("aria-keyshortcuts", "Control+Enter Escape");
  // At rest a long note shows four whole lines (library.css clips on the
  // content box, so nothing hints at the rest): this button, shown only while
  // the text overflows (_pbpVocabSyncNoteMore), lifts the cap. The choice
  // outlives a rebuild of the same word -- a save re-renders the detail.
  const noteMore = document.createElement("button");
  noteMore.type = "button";
  noteMore.className = "btn btn-sm ghost lib-hang-start vocab-note-more";
  noteMore.hidden = true;
  const setExpanded = (on) => {
    noteInput.classList.toggle("is-expanded", on);
    noteMore.setAttribute("aria-expanded", on ? "true" : "false");
    setBtnIcon(noteMore, "chevronDown", t(on ? "libraryNoteShowLess" : "libraryNoteShowAll"));
  };
  setExpanded(_vocabNoteExpandedId === w.id);
  noteMore.addEventListener("click", () => {
    const on = !noteInput.classList.contains("is-expanded");
    _vocabNoteExpandedId = on ? w.id : null;
    setExpanded(on);
  });
  // The box stops taking text at maxLength without a word: near the limit,
  // while writing, a count says how close it is (screen readers hear it on
  // focus through aria-describedby; per-keystroke announcements would drown
  // the typing).
  const noteCount = document.createElement("span");
  noteCount.className = "vocab-note-count";
  noteCount.id = "vocab-note-count";
  noteCount.hidden = true;
  const syncCount = () => {
    const n = noteInput.value.length;
    noteCount.textContent = n + " / " + noteInput.maxLength;
    noteCount.hidden = document.activeElement !== noteInput || n < noteInput.maxLength - PBP_VOCAB_NOTE_COUNT_FROM;
    if (noteCount.hidden) noteInput.removeAttribute("aria-describedby");
    else noteInput.setAttribute("aria-describedby", noteCount.id);
  };
  noteInput.addEventListener("input", syncCount);
  noteInput.addEventListener("focus", () => { syncCount(); _pbpVocabSyncNoteMore(noteInput); });
  noteInput.addEventListener("blur", () => { syncCount(); _pbpVocabSyncNoteMore(noteInput); });
  _vocabNoteObserver?.observe(noteInput);
  const noteSave = document.createElement("button");
  noteSave.type = "button";
  noteSave.className = "btn btn-sm primary vocab-note-save";
  // icon + label, as confirmed on the mockup. `check` is the commit gesture
  // (the tick you get back), distinct from `checkCircle`, which this page
  // already spends on "mark as known".
  setBtnIcon(noteSave, "check", t("hlSave"));
  noteSave.hidden = true;
  noteInput.addEventListener("input", () => {
    noteSave.hidden = noteInput.value === (w.note || "");
  });
  // Keyboard commit. The field and its Save are deliberately far apart (v2b:
  // the button belongs to the pane's closing row), so the only keyboard route
  // to it ran Tab past the dictionary result, "Look up again" and the danger
  // "Delete word" -- a commit chord is the standing answer to that, and this
  // extension already binds the same one for its other explicit save
  // (popup.js's Ctrl/Cmd+Enter). Bound to the textarea, never the document:
  // this page has other panes with their own fields. Inert while nothing is
  // dirty (no redundant IDB write) or while a save is already running, and
  // the propagation stops here because the row handlers upstream read Ctrl as
  // a multi-select modifier.
  noteInput.addEventListener("keydown", (e) => {
    // Same IME guard the lookup box carries: Chrome fires an Enter keydown
    // with isComposing (keyCode 229 as the fallback signal) when a candidate
    // is confirmed, and that Enter belongs to the composition, not to us.
    // An Escape mid-composition cancels the composition, never the draft.
    if (e.isComposing || e.keyCode === 229) return;
    // Escape takes the draft back to the saved note -- the same key that
    // cancels a highlight's note editor -- so the blur that follows has
    // nothing left to save. With nothing to undo it passes through.
    if (e.key === "Escape") {
      if (noteSave.hidden || noteSave.disabled) return;
      e.preventDefault();
      e.stopPropagation();
      noteInput.value = w.note || "";
      noteSave.hidden = true;
      return;
    }
    if (e.key !== "Enter" || !(e.ctrlKey || e.metaKey)) return;
    if (noteSave.hidden || noteSave.disabled) return;
    e.preventDefault();
    e.stopPropagation();
    noteSave.click();
  });
  // Leaving the box saves (spec §4.6; the placeholder promises it). The same
  // gate as the chord: inert while nothing is dirty or a save is running. A
  // blur caused by pressing Save starts the save here; the click that follows
  // lands on a disabled button and does nothing. Read one microtask later:
  // Chrome also fires blur while a rebuild removes the focused box (a sibling
  // mutation, a soft reload), with isConnected still true at that moment --
  // that is a refresh, not the user leaving, and the rebuild keeps the draft.
  noteInput.addEventListener("blur", () => {
    queueMicrotask(() => {
      if (noteSave.hidden || noteSave.disabled || !noteInput.isConnected) return;
      noteSave.click();
    });
  });
  noteSave.addEventListener("click", async () => {
    if (noteSave.disabled) return;
    noteSave.disabled = true;
    const gen = ++_vocabRenderGen;
    let owner = null;
    const restoreSelection = _pbpVocabHoldSelection(gen);
    try {
      owner = await pbpVocabCurrentOwner();
      if (_pbpVocabOwnerMoved(owner, renderOwner, gen)) return;
      const ok = await pbpVocabSetNote(w.id, owner, noteInput.value);
      const refreshed = await _pbpVocabReloadAfterMutation(owner, gen);
      restoreSelection();
      if (gen !== _vocabRenderGen) return;
      if (!ok) {
        _pbpVocabFlashStatus(false, t("vocabBatchFailed"));
        // Pin the failure to the card it happened on -- the reload above
        // rebuilt the DOM, so find the successor by id.
        document.querySelectorAll("#vocab-list > .vocab-card").forEach((el) => {
          if (el.dataset.vocabId === w.id) el.classList.add("is-error");
        });
      }
      else if (!refreshed) _pbpVocabFlashStatus(false, t("vocabRefreshFailed"));
      else _pbpVocabFlashStatus(true, t("vocabNoteSaved"));
    } catch (e) {
      console.warn("[library-vocab] note save failed:", e?.name);
      if (typeof pbpRecordDiagError === "function") pbpRecordDiagError({ surface: "library", op: "vocab_note_save", code: "failed", errorName: e?.name });
      if (owner) { await _pbpVocabReloadAfterMutation(owner, gen); restoreSelection(); }
      if (gen === _vocabRenderGen) _pbpVocabFlashStatus(false, t("vocabBatchFailed"));
    } finally {
      noteSave.disabled = false;
    }
  });
  noteWrap.append(noteInput, noteCount, noteMore);
  return { wrap: noteWrap, save: noteSave };
}

// Whether the resting note overflows its four lines decides whether "Show
// full note" is offered; expanded, the button stays to collapse it again, and
// while the box has focus it is at full writing height and needs no button.
// A rebuild drops the old box, which reports a last size to the observer as
// it leaves and is unobserved here.
function _pbpVocabSyncNoteMore(input) {
  const more = input.parentNode && input.parentNode.querySelector(":scope > .vocab-note-more");
  if (!more) return;
  if (!input.isConnected) { _vocabNoteObserver?.unobserve(input); return; }
  // Offered only when the text needs more than the four resting lines,
  // measured against that cap itself: comparing scrollHeight with the box
  // misfires on an empty field (a rows=2 textarea never reports less than
  // two rows under the one-line placeholder box) and on a short note under
  // the 64px floor -- both showed "Show full note" over nothing. The same
  // test holds while expanded, so a note edited short loses the button too
  // (its leftover is-expanded lifts a cap the note no longer reaches).
  const focused = document.activeElement === input;
  const cs = getComputedStyle(input);
  const lineH = parseFloat(cs.lineHeight);
  const cap = lineH * 4 + parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
  const long = !!input.value.trim() && Number.isFinite(cap) && input.scrollHeight > cap + 1;
  more.hidden = focused || !long;
}

// The back button is static markup at the top of the pane now, wired once --
// it used to be rebuilt inside #vocab-detail on every render, which meant it
// existed only when the pane had CONTENT. Arriving in narrow mode with
// nothing selected (which the lookup door below does on purpose) was then a
// dead end with no way back to the list.
{
  const back = $id("vocab-detail-back");
  if (back) {
    // Icon + label live in the markup (data-ic / data-i18n), not in a
    // setBtnIcon call here: this runs at module load, where t() can only fall
    // back to the BROWSER locale -- applyI18n has not yet loaded the user's
    // chosen UI language. Everything static on this page takes its text the
    // same way for that reason.
    back.addEventListener("click", () => {
      // Read the row to return to BEFORE the pane closes: the class removal
      // below hides this whole pane at <=860px (library.css's
      // `body:not(.lib-narrow-detail) .vocab-detail-pane`), and Chrome resets
      // focus to <body> when the focused element's pane goes display:none --
      // with no skip link on this page, the way back is a full Tab walk past
      // the header, the search box, both filters and the batch controls.
      // Clearing the detail also drops the aria-current marker this reads.
      // The mirror image of _pbpVocabFocusNarrowBack, which already fixes the
      // same fall-through on the way INTO the detail.
      const row = document.querySelector("#vocab-list .vocab-card[aria-current] .notes-card-head");
      document.body.classList.remove("lib-narrow-detail");
      _pbpVocabRenderDetail(null);
      if (row && row.isConnected) {
        try { row.focus({ preventScroll: true }); } catch (_) { /* swallow-ok: fallback for environments rejecting focus options */ row.focus(); }
      } else {
        _pbpVocabFocusStable();
      }
    });
  }
}

// Exactly one row carries aria-current, and it must name whatever the detail
// pane is actually showing -- including "nothing", which is why this takes a
// null id instead of only ever moving the marker. Twin of library-notes.js's
// _pbpNotesMarkCurrentRow (same contract, this view's own row shape).
// _pbpVocabActivateRow keeps marking its own card directly: it already holds
// the element the click came from and needs no second lookup for it.
function _pbpVocabMarkCurrentRow(id) {
  document.querySelectorAll("#vocab-list .vocab-card[aria-current]")
    .forEach((el) => el.removeAttribute("aria-current"));
  if (!id) return;
  const el = document.querySelector(`#vocab-list .vocab-card[data-vocab-id="${CSS.escape(id)}"]`);
  if (el) el.setAttribute("aria-current", "true");
}

// One hang section (spec §4.3): a real h3 that names the section, and the
// section's body. On a wide detail the sheet's subgrid hangs the label in the
// 112px column; narrower, the same label sits above its content.
function _pbpVocabHangSection(cls, labelKey) {
  const sec = document.createElement("section");
  sec.className = "lib-hang-sec " + cls;
  const label = document.createElement("h3");
  label.className = "lib-hang-label";
  label.id = cls + "-label";
  label.textContent = t(labelKey);
  sec.setAttribute("aria-labelledby", label.id);
  const body = document.createElement("div");
  body.className = "lib-hang-body";
  sec.append(label, body);
  return { sec, body };
}

// "Edit groups" (spec §4.5, V5): a disclosure. Open: the group box and the
// removable chips appear under the manage row, the plain group text hides (a
// name never shows twice), the button takes the pressed fill, the caret goes
// to the box. Closed again by the button or by Esc in the box, focus back on
// the button. `moveFocus` false is the rebuild path (_pbpVocabReconcileDetail),
// which hands the editor back open without taking focus. Queried inside
// #vocab-detail, never through $id: every render replaces these nodes.
function _pbpVocabToggleGroupEditor(open, moveFocus = true) {
  const detail = $id("vocab-detail");
  if (!detail) return;
  const editor = detail.querySelector("#vocab-group-editor");
  const btn = detail.querySelector(".vocab-edit-groups");
  if (!editor || !btn) return;
  editor.hidden = !open;
  btn.setAttribute("aria-expanded", String(open));
  const groupsText = detail.querySelector(".vocab-manage-groups");
  if (groupsText) groupsText.hidden = open;
  if (!moveFocus) return;
  const target = open ? editor.querySelector('.vocab-group-unit > input[type="text"]') : btn;
  if (target) {
    try { target.focus({ preventScroll: true }); } catch (_) { /* swallow-ok: fallback for environments rejecting focus options */ target.focus(); }
  }
}

// Renders the master-detail right pane for the activated word (or clears it
// back to the empty state for null, e.g. after a delete). Reassigned onto
// _pbpVocabOnRowActivate above; also called directly by the reload-after-
// mutation and delete-linkage paths.
// `enterNarrow` is opt-in: only a user activation (row click, the saved-word
// hint under a lookup result) may swap narrow mode from the list to the detail. Refresh renders
// (mutation reload, view re-entry) keep whichever pane the user is on --
// otherwise every sibling mutation would yank a narrow reader into the
// detail, and library.js's view switch could never hand the list back.
function _pbpVocabRenderDetail(w, enterNarrow, reconcileOnly = false) {
  const empty = $id("vocab-detail-empty");
  const detail = $id("vocab-detail");
  // No-op where the detail pane doesn't exist -- library-vocab.js's row
  // builder (and thus this hook) also runs inside tests/options-vocab-tests.html,
  // which co-loads both vocab halves but only ever mounts options.html's
  // expandable-card markup (no #vocab-detail-*).
  if (!empty || !detail || !$id("vocab-detail-tail")) return;
  // Every exit from here rebuilds or empties #vocab-detail, so rescue the
  // status live region out of the closing row it may be parked in before the
  // subtree goes (see _pbpVocabStatusHost); the rebuilt row re-adopts it below.
  _pbpVocabStatusHost(false);
  // Only a CHANGE of the open entry resets the dictionary column (spec §4.8):
  // a refresh of the same word (_pbpVocabSoftReload, _pbpVocabReconcileDetail)
  // and a second activation of the word already shown keep the result and the
  // run still filling it -- #vocab-ref-result is static and nothing below
  // rebuilds it. Cover -> cover is no change either: a lookup typed on the
  // cover survives the signed-out page's refreshes.
  const nextId = w ? w.id : null;
  const changed = nextId !== _pbpVocabDetailWordId;
  _pbpVocabDetailWordId = nextId;
  if (changed) _pbpVocabResetRef(w || null, reconcileOnly);
  empty.hidden = !!w;
  detail.hidden = !w;
  if (!w) document.body.classList.remove("lib-narrow-detail");
  else if (enterNarrow) document.body.classList.add("lib-narrow-detail");
  if (!w) {
    detail.replaceChildren();
    $id("vocab-detail-tail").replaceChildren();
    // Without this the list keeps a "you are here" row pointing at a pane
    // that now says nothing.
    _pbpVocabMarkCurrentRow(null);
    return;
  }

  const frag = document.createDocumentFragment();
  const langCode = w.language && w.language !== "und" ? w.language : "";
  // Every write this detail can fire is checked against this owner.
  const renderOwner = _vocabCurrentOwner;

  // 1. Head (spec §4.4-§4.5): the word, its pronunciation line, the stored
  // gloss, the manage row and the (collapsed) group editor.
  const head = document.createElement("header");
  head.className = "vocab-detail-head";
  const term = document.createElement("h2");
  term.className = "vocab-detail-term lib-first-line";
  if (langCode) term.lang = langCode;
  term.textContent = w.term;
  head.appendChild(term);

  const pron = document.createElement("div");
  pron.className = "vocab-pron-row";
  if (w.ipa) {
    const ipa = document.createElement("span");
    ipa.className = "vocab-pron-ipa";
    ipa.textContent = w.ipa;
    pron.appendChild(ipa);
  }
  const langLabel = pbpDictLanguageLabel(w.language, document.documentElement.lang);
  if (langLabel) {
    const lang = document.createElement("span");
    lang.className = "vocab-pron-lang";
    lang.textContent = langLabel;
    pron.appendChild(lang);
  }
  const known = String(w.status || "new") === "known";
  // The word's state in words, the list row's rule (critique round 3,
  // 2026-10-20): "Known" when it is, nothing while it is still being
  // learned. Before, the only trace was the status button's verb.
  if (known) {
    const state = document.createElement("span");
    state.className = "vocab-pron-known";
    state.textContent = t("vocabStatusKnown");
    pron.appendChild(state);
  }
  const speak = document.createElement("button");
  speak.type = "button";
  speak.className = "btn btn-sm ghost vocab-detail-speak";
  setBtnIcon(speak, "speaker", "");
  speak.title = t("dictSpeak");
  speak.setAttribute("aria-label", t("dictSpeak"));
  speak.addEventListener("click", () => pbpDictSpeak(w.term, langCode));
  pron.appendChild(speak);
  head.appendChild(pron);

  if (w.gloss) {
    const gloss = document.createElement("p");
    gloss.className = "vocab-detail-gloss";
    gloss.textContent = w.gloss;
    head.appendChild(gloss);
  }
  // Saved provenance belongs to the word, so it remains available after a
  // local dictionary is removed and does not depend on another lookup.
  const dictionaryUrl = pbpDictSafeUrl(w.sourceUrl);
  if (w.license || dictionaryUrl) {
    const source = document.createElement("div");
    source.className = "vocab-context-source vocab-detail-source";
    if (w.license) {
      const notice = document.createElement("span"); notice.className = "vocab-context-meta";
      String(w.license).split("\n").forEach((line, index) => {
        if (index) notice.appendChild(document.createElement("br"));
        notice.appendChild(document.createTextNode(line));
      });
      source.appendChild(notice);
    }
    if (dictionaryUrl) {
      const link = document.createElement("a"); link.className = "notes-row-open";
      link.href = dictionaryUrl; link.target = "_blank"; link.rel = "noopener noreferrer";
      const label = document.createElement("span"); label.className = "notes-row-open-text";
      label.textContent = t("dictSource") + " " + dictionaryUrl;
      link.appendChild(label);
      link.insertAdjacentHTML("beforeend", PBP_ICONS.extOpen.replace('<svg ', '<svg class="ext-icon" '));
      source.appendChild(link);
    }
    head.appendChild(source);
  }

  const manage = document.createElement("div");
  manage.className = "vocab-manage-row";
  const statusBtn = document.createElement("button");
  statusBtn.type = "button";
  statusBtn.className = "btn btn-sm vocab-detail-status";
  // One face per direction: tick to mark known, turn-back arrow to return
  // the word to learning (the reader's dictionary popover shows the same
  // state as a labeled Learning | Known control instead, md-dict.js).
  setBtnIcon(statusBtn, known ? "rotateCcw" : "checkCircle", t(known ? "vocabMarkLearning" : "vocabMarkKnown"));
  statusBtn.addEventListener("click", () => _pbpVocabDetailMutate(w, (owner) =>
    pbpVocabBatchSetStatus([w.id], owner, known ? "new" : "known"), renderOwner));
  manage.appendChild(statusBtn);
  const currentGroups = pbpVocabGroups(w);
  if (currentGroups.length) {
    // Plain text, one span per name; the " · " between them is CSS.
    const groupsText = document.createElement("span");
    groupsText.className = "vocab-manage-groups";
    for (const group of currentGroups) {
      const name = document.createElement("span");
      name.textContent = group;
      groupsText.appendChild(name);
    }
    manage.appendChild(groupsText);
  }
  const editBtn = document.createElement("button");
  editBtn.type = "button";
  editBtn.className = "btn btn-sm ghost vocab-edit-groups lib-hang-start";
  editBtn.setAttribute("aria-expanded", "false");
  editBtn.setAttribute("aria-controls", "vocab-group-editor");
  setBtnIcon(editBtn, "pencil", t("libraryEditGroups"));
  editBtn.addEventListener("click", () => _pbpVocabToggleGroupEditor(editBtn.getAttribute("aria-expanded") !== "true"));
  manage.appendChild(editBtn);
  head.appendChild(manage);

  // The group editor: same input + stepper unit as the batch row, scoped to
  // [w.id], plus a removable chip per current group (Finding 5) whose x is
  // always shown here (V5) -- a hover-only x is not findable while editing.
  const editor = document.createElement("div");
  editor.id = "vocab-group-editor";
  editor.className = "vocab-group-editor";
  editor.hidden = true;
  const groupUnit = document.createElement("span");
  groupUnit.className = "vocab-group-unit";
  const groupInput = document.createElement("input");
  groupInput.type = "text";
  groupInput.setAttribute("list", "vocab-group-list"); // shared datalist from the list pane
  groupInput.placeholder = t("vocabGroupNamePlaceholder");
  groupInput.setAttribute("aria-label", t("vocabGroupNamePlaceholder"));
  groupInput.autocomplete = "off";
  groupUnit.appendChild(groupInput);
  groupInput.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    _pbpVocabToggleGroupEditor(false);
  });
  const addGroup = document.createElement("button");
  addGroup.type = "button";
  addGroup.className = "btn btn-sm vocab-group-step";
  setBtnIcon(addGroup, "plus", "");
  addGroup.title = t("vocabAddToGroup");
  addGroup.setAttribute("aria-label", t("vocabAddToGroup"));
  addGroup.addEventListener("click", () => {
    const name = pbpVocabNormalizeGroupName(groupInput.value);
    if (name) _pbpVocabDetailMutate(w, (owner) => pbpVocabBatchAddGroup([w.id], owner, name), renderOwner);
  });
  groupUnit.appendChild(addGroup);
  const removeGroup = document.createElement("button");
  removeGroup.type = "button";
  removeGroup.className = "btn btn-sm vocab-group-step";
  setBtnIcon(removeGroup, "minus", "");
  removeGroup.title = t("vocabRemoveFromGroup");
  removeGroup.setAttribute("aria-label", t("vocabRemoveFromGroup"));
  removeGroup.addEventListener("click", () => {
    const name = pbpVocabNormalizeGroupName(groupInput.value);
    if (name) _pbpVocabDetailMutate(w, (owner) => pbpVocabBatchRemoveGroup([w.id], owner, name), renderOwner);
  });
  groupUnit.appendChild(removeGroup);
  editor.appendChild(groupUnit);
  if (currentGroups.length) {
    const chipList = document.createElement("span");
    chipList.className = "vocab-detail-group-chips";
    for (const group of currentGroups) {
      const chip = document.createElement("span");
      chip.className = "notes-meta-chip vocab-group-chip removable";
      // The name sits in its own span: a bare text node in the inline-flex chip is an
      // anonymous flex item, which text-overflow cannot ellipsize.
      const nameEl = document.createElement("span");
      nameEl.className = "vocab-group-chip-text";
      nameEl.textContent = group;
      chip.appendChild(nameEl);
      const removeChip = document.createElement("button");
      removeChip.type = "button";
      removeChip.className = "chip-remove";
      setBtnIcon(removeChip, "cross", "");
      // The group name is user data, not translatable UI text: the existing
      // "Remove from group" label plus the name, no new locale key.
      removeChip.title = t("vocabRemoveFromGroup") + ": " + group;
      removeChip.setAttribute("aria-label", t("vocabRemoveFromGroup") + ": " + group);
      removeChip.addEventListener("click", (e) => {
        e.stopPropagation();
        _pbpVocabDetailMutate(w, (owner) => pbpVocabBatchRemoveGroup([w.id], owner, group), renderOwner);
      });
      chip.appendChild(removeChip);
      chipList.appendChild(chip);
    }
    editor.appendChild(chipList);
  }
  head.appendChild(editor);
  if (_vocabRows.some(row => row.id === w.id) && !_vocabViewRows.some(row => row.id === w.id)) {
    const notice = document.createElement("div");
    notice.className = "vocab-hidden-word";
    const message = document.createElement("p");
    message.className = "vocab-ref-free";
    message.textContent = t("vocabSavedOutsideFilters");
    const reveal = document.createElement("button");
    reveal.type = "button";
    reveal.className = "btn btn-sm ghost lib-hang-start vocab-show-in-list-btn";
    reveal.textContent = t("vocabShowSavedWord");
    reveal.addEventListener("click", () => _pbpVocabRevealSavedWord(w.id));
    notice.append(message, reveal);
    head.appendChild(notice);
  }
  frag.appendChild(head);
  frag.appendChild(_pbpVocabBuildLemmaEditor(w));

  // 2. Context (spec §4.6): each saved sentence with the word in bold, then
  // its source link and "site · date". No section at all without one.
  const contexts = (Array.isArray(w.contexts) ? w.contexts : []).filter(Boolean);
  if (contexts.length) {
    const { sec, body } = _pbpVocabHangSection("vocab-sec-context", "librarySectionContext");
    for (const c of contexts) {
      const fig = document.createElement("figure");
      fig.className = "vocab-detail-context";
      const quote = document.createElement("blockquote");
      quote.className = "vocab-context-quote";
      _pbpVocabHighlightTerm(quote, c.quote || "", w.term);
      fig.appendChild(quote);
      const source = document.createElement("figcaption");
      source.className = "vocab-context-source";
      const isLocalDoc = typeof pbpIsLocalDocUrl === "function" && pbpIsLocalDocUrl(c.articleUrl);
      const safeHref = isLocalDoc ? "" : pbpDictSafeUrl(c.articleUrl);
      if (safeHref) {
        const link = document.createElement("a");
        link.className = "notes-row-open";
        link.href = safeHref;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        // Title text in its own span so the ellipsis has a box it owns and
        // the icon stays a flex sibling (2026-09-22 T2 fix round).
        const linkText = document.createElement("span");
        linkText.className = "notes-row-open-text";
        linkText.textContent = c.articleTitle || safeHref;
        link.appendChild(linkText);
        // Static PBP_ICONS constant (already aria-hidden), never page content.
        link.insertAdjacentHTML("beforeend", PBP_ICONS.extOpen.replace('<svg ', '<svg class="ext-icon" '));
        source.appendChild(link);
      } else if (isLocalDoc && c.articleTitle) {
        const docText = document.createElement("span");
        docText.className = "notes-row-open-text";
        docText.textContent = c.articleTitle;
        source.appendChild(docText);
      }
      const meta = document.createElement("span");
      meta.className = "vocab-context-meta";
      let site = isLocalDoc ? t("mdOcrLocalDocBadge") : "";
      if (safeHref) {
        try { site = new URL(safeHref).hostname.replace(/^www\./, ""); } catch (_) { /* swallow-ok: non-URL context href omits hostname chip */ }
      }
      const day = typeof pbpLibFormatDay === "function" ? pbpLibFormatDay(c.createdAt) : "";
      for (const part of [site, day]) {
        if (!part) continue;
        const item = document.createElement("span");
        item.textContent = part;
        meta.appendChild(item);
      }
      if (meta.childElementCount) source.appendChild(meta);
      if (source.childElementCount) fig.appendChild(source);
      body.appendChild(fig);
    }
    frag.appendChild(sec);
  }

  // 3. My note (spec §4.6). Save lives in the tail (v2b); the field stays here.
  const noteEditor = _pbpVocabBuildNoteEditor(w);
  const { sec: noteSec, body: noteBody } = _pbpVocabHangSection("vocab-sec-note", "librarySectionMyNote");
  noteBody.appendChild(noteEditor.wrap);
  frag.appendChild(noteSec);

  // 4. The tail (spec §4.7): remove on the left, hung on the column's left
  // edge, then the status sentence (_pbpVocabStatusHost puts it before Save),
  // then Save at the right end. It renders into #vocab-detail-tail, after the
  // dictionary column, so the destructive action is the last stop of a Tab
  // walk. "Look up again" lives under the dictionary result.
  const footer = document.createElement("footer");
  footer.className = "vocab-detail-footer";
  const del = document.createElement("button");
  del.type = "button";
  del.className = "btn btn-sm danger ghost vocab-detail-delete lib-hang-start";
  setBtnIcon(del, "trash", t("dictDeleteWord"));
  del.addEventListener("click", () => _pbpVocabDeleteRow(w, del, renderOwner));
  footer.appendChild(del);
  // Save stays in layout while hidden (visibility, see .vocab-note-save[hidden]
  // in library.css), so becoming dirty moves nothing in the row.
  footer.appendChild(noteEditor.save);

  detail.replaceChildren(frag);
  $id("vocab-detail-tail").replaceChildren(footer);
  _pbpVocabSyncDictPronunciation();
  // Same focus handoff the lookup door does, at the root every activation
  // passes through: a row click hides the list the head button lives in.
  if (enterNarrow) _pbpVocabFocusNarrowBack();
  // The scroll container is the PANE: replaceChildren keeps its scrollTop, so
  // a new entry would open where the last one was left. Only when the entry
  // CHANGED -- the refresh paths exist to keep the reader where they were,
  // and the focus({ preventScroll }) handoff assumes the viewport stays put.
  const pane = $id("vocab-detail-pane");
  if (pane && changed) pane.scrollTop = 0;
  // The closing row exists now; the status region takes its home before any
  // caller writes a sentence into it.
  _pbpVocabStatusHost(true);
}

// Dictionary reference column (library redesign T7, spec §4.8-§4.10). Reuses md-dict's
// pure query seams (online lookup and independent local dictionary legs).
// Reusable AI entries are optional; lookup never asks AI for a lemma.
// Participates in md-dict's staleness token so
// a second click or a word switch invalidates the previous run exactly like
// explain-pop does.
let _pbpVocabDictCtrl = null;

// Child controller per run, chained to the session-level `_pbpVocabDictCtrl`
// -- mirrors md-dict.js's pbpDictRun child/parent discipline (its own
// `_pbpDictChildCtrl` + `_pbpDictParentCleanup`, distinct names to avoid a
// SyntaxError double-`let` since both files co-load on this page). Without
// this, a language switch reused the single outer signal for every run:
// _pbpDictSlotRun only checks THAT signal for staleness, so a slow in-flight
// fetch for the OLD language (up to its 8s timeout) could still land in the
// shared onlineEl after the new language's result, silently showing content
// the dropdown no longer names. Module-level (not a per-call closure) so
// every caller of _pbpVocabDictRun below shares one child-run slot.
let _pbpVocabDictChildCtrl = null;
let _pbpVocabDictChildCleanup = null;

// Deduplicate only the reading actually shown in the current heading; new
// dictionary readings (including pinyin after a pack import) stay visible.
function _pbpVocabSyncDictPronunciation() {
  const host = $id("vocab-ref-result");
  if (!host) return;
  const term = $id("vocab-detail")?.querySelector(".vocab-detail-term");
  const headingIpa = $id("vocab-detail")?.querySelector(".vocab-pron-ipa");
  const cur = _pbpDictCurrent;
  const sameWord = host.hasAttribute("data-same-word") && term && cur &&
    pbpDictCacheKeyPublic(cur.lang, cur.term) === pbpDictCacheKeyPublic(term.lang, term.textContent);
  const shown = sameWord && headingIpa ? headingIpa.textContent.trim() : "";
  for (const ipa of host.querySelectorAll(".xp-dict-ipa")) {
    const repeated = !!shown && ipa.textContent.trim() === shown;
    ipa.toggleAttribute("data-repeated-ipa", repeated);
    const tag = ipa.nextElementSibling;
    if (tag?.classList.contains("xp-dict-ipa-tag")) tag.toggleAttribute("data-repeated-ipa", repeated);
  }
}

// Choices retain the normalized source record, never dictionary DOM text.
// A source may resolve a shorter headword (CC-CEDICT prefix matching).
function _pbpVocabLookupChoices(norm, lang, sentence = "") {
  const shown = norm && { ...norm, entries: pbpDictOrderForContext(norm.entries, sentence) };
  return pbpDictNormChoices(shown, lang, t("dictSource"));
}

// A choice's text in the save list and on its closed face (the reader's
// rule, md-dict.js _pbpDictChoiceLabel): the lookup's heading already names
// the word, so the word is repeated only when the choice saves a different
// one -- a linked lemma, or a shorter CC-CEDICT headword.
function _pbpVocabLookupChoiceLabel(state, choice) {
  const title = pbpDictNormalizeTerm(state.dictionaryTerm || "");
  return choice.term && pbpDictNormalizeTerm(choice.term) !== title ? choice.term + " · " + choice.gloss : choice.gloss;
}

function _pbpVocabLookupChoiceIdentity(choice) {
  return choice ? JSON.stringify([choice.term, choice.language, choice.gloss, choice.ipa,
    choice.sourceUrl, choice.license, choice.definitionLang, choice.sourceLabel, choice.packId]) : "";
}

function _pbpVocabSelectLookupDefault(state) {
  if (!state.select) return;
  let selected = "";
  state.keptSavedDefinition = false;
  if (state.manualChoice) {
    selected = [...state.choices].find(([, choice]) => _pbpVocabLookupChoiceIdentity(choice) === state.manualChoice)?.[0] || "";
    // A removed/replaced source must not silently turn the next Save click
    // into collecting a different definition. A fresh query resets this guard.
    if (!selected) { state.manualChoice = ""; state.choiceRevoked = true; }
  } else if (!state.choiceRevoked) {
    // Match the rendered order: multilingual packs, legacy local source,
    // then online. Arrival timing must not decide a word's default definition.
    const rank = source => source.startsWith("pack:") ? 0 : source === "local" ? 1 : 2;
    // Q14=A: the AI entry's first sense while its block is expanded,
    // otherwise the first dictionary sense.
    const visible = [...state.sources].filter(([source]) => (source === "ai") === !!state.aiExpanded)
      .sort(([a], [b]) => rank(a) - rank(b));
    const first = visible.flatMap(([, choices]) => choices)[0];
    const savedId = first && pbpDictVocabKey(state.owner, first.language, first.term);
    // Existing vocabulary keeps its own definition until an explicit choice.
    state.keptSavedDefinition = !!first && _vocabRows.some(row => row.id === savedId);
    if (first && !state.keptSavedDefinition) {
      const identity = _pbpVocabLookupChoiceIdentity(first);
      selected = [...state.choices].find(([, choice]) => _pbpVocabLookupChoiceIdentity(choice) === identity)?.[0] || "";
    }
  }
  state.select.value = selected;
  _pbpVocabSyncLookupSave(state);
}

function _pbpVocabSyncLookupSave(state) {
  const choice = state.choices.get(state.select.value);
  // A late dictionary result or opening the AI entry can switch the
  // default without a change event. The same meaning can also move slots.
  if (state.feedback.textContent && state.feedbackChoice !== _pbpVocabLookupChoiceIdentity(choice)) {
    clearTimeout(state.feedbackTimer);
    state.feedback.textContent = "";
  }
  const id = choice && pbpDictVocabKey(state.owner, choice.language, choice.term);
  state.expectedExisting = !!id && _vocabRows.some(w => w.id === id);
  // A saved word waiting for an explicit choice (dictMeaningSavedHelp says a
  // choice updates it) names Update on its disabled button, not Save.
  const updates = state.expectedExisting || (!choice && state.keptSavedDefinition && !state.choiceRevoked);
  const saveLabel = t(updates ? "dictUpdateVocab" : "dictSaveVocab");
  setBtnIcon(state.button, "bookmarkPlus", saveLabel);
  // A narrow save bar keeps this text too (only the re-lookup is an icon);
  // title and aria-label name the action for every width.
  state.button.title = saveLabel;
  state.button.setAttribute("aria-label", saveLabel);
  state.button.disabled = state.busy || !choice;
  state.select.disabled = state.busy;
  state.select.dataset.listboxHelp = t(choice ? state.manualChoice ? "dictMeaningManualHelp" : "dictMeaningDefaultHelp"
    : !state.choiceRevoked && state.keptSavedDefinition ? "dictMeaningSavedHelp" : "dictMeaningChooseHelp");
  window.pbpListboxSync?.(state.select);
  const value = state.select.nextElementSibling?.querySelector(".listbox-value");
  if (value) value.lang = choice?.definitionLang || document.documentElement.lang || "und";
}

function _pbpVocabAcceptLookupResult(state, source, norm) {
  if (!state.live() || !String(state.owner || "").startsWith("acct_")) return;
  if (norm?.sourceLabel === "CC-CEDICT" && norm.word && state.host.dataset.refState === "other") {
    state.dictionaryTerm = norm.word;
    state.syncHeading?.();
  }
  state.sources.set(source, _pbpVocabLookupChoices(norm, state.lang, source === "ai" ? "" : state.sentence));
  if (state.norms) { if (norm) state.norms.set(source, norm); else state.norms.delete(source); }
  if (![...state.sources.values()].some(rows => rows.length)) {
    state.choices.clear();
    _pbpVocabSelectLookupDefault(state);
    state.panel?.remove(); state.panel = null;
    return;
  }
  if (!state.panel) {
    const panel = document.createElement("div");
    panel.className = "vocab-save-controls";
    const label = document.createElement("label");
    label.className = "sr-only";
    label.htmlFor = "vocab-save-definition";
    label.textContent = t("vocabSaveDefinitionLabel");
    const definition = document.createElement("select");
    definition.className = "vocab-save-definition";
    definition.id = "vocab-save-definition";
    definition.dataset.listbox = "float";
    definition.dataset.listboxLayout = "meaning";
    definition.setAttribute("aria-label", t("vocabSaveDefinitionLabel"));
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn vocab-lookup-save";
    const feedback = document.createElement("span");
    feedback.className = "save-status";
    feedback.setAttribute("role", "status");
    feedback.setAttribute("aria-live", "polite");
    panel.append(label, definition, button, feedback);
    Object.assign(state, { panel, select: definition, button, feedback });
    const foot = state.host.querySelector(".vocab-ref-foot");
    if (foot) foot.prepend(panel); else state.host.appendChild(panel);
    definition.addEventListener("change", () => {
      feedback.textContent = "";
      state.manualChoice = _pbpVocabLookupChoiceIdentity(state.choices.get(definition.value));
      state.choiceRevoked = !state.manualChoice;
      _pbpVocabSyncLookupSave(state);
    });
    button.addEventListener("click", () => _pbpVocabSaveLookup(state));
    window.pbpEnhanceListbox?.(definition);
  }
  state.choices.clear();
  // The prompt is the closed face's text when nothing is chosen, never a
  // choice in the list (dict.md: the list offers no "none" option).
  const prompt = new Option(t("vocabSaveDefinitionLabel"), "");
  prompt.hidden = true;
  state.select.replaceChildren(prompt);
  for (const [kind, choices] of state.sources) {
    choices.forEach((choice, index) => {
      const key = `${kind}:${index}`;
      state.choices.set(key, choice);
      const text = _pbpVocabLookupChoiceLabel(state, choice);
      const option = new Option(`${text} (${choice.sourceLabel})`, key);
      option.dataset.meaningText = text;
      option.dataset.meaningSource = choice.sourceLabel;
      option.lang = choice.definitionLang;
      state.select.appendChild(option);
    });
  }
  _pbpVocabSelectLookupDefault(state);
}

async function _pbpVocabSaveLookup(state) {
  const choice = state.choices.get(state.select.value);
  if (!choice || state.busy || !state.live()) return;
  const expectedExisting = state.expectedExisting;
  const packRevision = state.packRevision || 0;
  const gen = ++_vocabRenderGen;
  state.busy = true;
  state.feedbackChoice = _pbpVocabLookupChoiceIdentity(choice);
  clearTimeout(state.feedbackTimer);
  state.feedback.textContent = "";
  _pbpVocabDropDoneMessage();
  _pbpVocabSyncLookupSave(state);
  const live = () => gen === _vocabRenderGen && state.live() && (!choice.packId || (state.packRevision || 0) === packRevision);
  try {
    const owner = await pbpVocabCurrentOwner();
    if (!live()) return;
    if (_pbpVocabOwnerMoved(owner, state.owner, gen)) return;
    const id = pbpDictVocabKey(owner, choice.language, choice.term);
    const current = await pbpVocabGet(id);
    if (!live()) return;
    // A create/delete elsewhere must not silently change Save into Update
    // or revive a deleted word. Refresh the action, then require a new click.
    if (!!current !== expectedExisting) {
      _vocabRows = _vocabRows.filter(w => w.id !== id);
      if (current) _vocabRows.push(current);
      setStatusIcon(state.feedback, !!current, t(current ? "dictSavedVocab" : "dictVocabSaveFailed"));
      return;
    }
    const ownerNow = await pbpVocabCurrentOwner();
    if (!live()) return;
    if (_pbpVocabOwnerMoved(ownerNow, owner, gen)) return;
    const saved = await pbpVocabSaveWord(owner, {
      term: choice.term, language: choice.language, gloss: choice.gloss,
      ipa: choice.ipa, sourceUrl: choice.sourceUrl, license: choice.license,
    }, { replaceDefinition: true, expectExisting: expectedExisting });
    if (!saved) {
      await _pbpVocabReloadAfterMutation(owner, gen);
      if (live()) setStatusIcon(state.feedback, false, t("dictVocabSaveFailed"));
      return;
    }
    const refreshed = await _pbpVocabReloadAfterMutation(owner, gen);
    if (gen !== _vocabRenderGen || state.intent !== _vocabLookupIntent) return;
    if (!refreshed) { _pbpVocabFlashStatus(false, t("vocabRefreshFailed")); return; }
    _pbpVocabOpenSavedWord(saved.id);
    // Updating the open word preserves the lookup and its scroll position.
    // Opening a different word replaces the bar and returns to the heading.
    if (state.live() && state.feedback.isConnected) {
      const feedback = state.feedback;
      setStatusIcon(feedback, true, t("dictSavedVocab"));
      state.feedbackTimer = setTimeout(() => { feedback.textContent = ""; }, 3000);
    } else {
      _vocabStatusOrigin = "lookup";
      _pbpVocabStatusHost();
      _pbpVocabFlashStatus(true, t("dictSavedVocab"));
    }
  } catch (err) {
    console.warn("library lookup save failed:", err.name, err.message);
    if (live()) setStatusIcon(state.feedback, false, t("dictVocabSaveFailed"));
  } finally {
    state.busy = false;
    if (state.live()) _pbpVocabSyncLookupSave(state);
  }
}

// Shared dictionary run core, extracted from _pbpVocabRelookup so free lookup
// (a later task) can reuse it verbatim. Reuses md-dict's pure query seams
// (online lookup plus the English and Chinese local dictionary legs). Reusable AI
// entries share the result view; they never consume article context or pack
// contents. Participates in md-dict's staleness token so a second run or a
// word switch invalidates the previous one exactly like explain-pop does.
// `els` = { localEl, onlineEl } (the two stable slot children -- see the
// slot-invariant comment at each call site). `rerun` is the caller's "run
// this exact query again" callback (e.g. re-read a language <select> and
// call its own startRun); it only fires if this run is still the live one.
// `online: false` runs only the local dictionaries (open-to-look-up, T7).
// #vocab-ref-result is aria-busy while the live run fills it; only the run
// still live when its legs settle takes the flag down.
function _pbpVocabDictRun(term, lang, els, sentence, rerun, { online = true, packResult, derived = false } = {}) {
  const { localEl, onlineEl } = els;
  if (!_pbpVocabDictCtrl) return; // no live lookup session (cover, closed detail)
  if (_pbpVocabDictChildCtrl) _pbpVocabDictChildCtrl.abort();
  if (_pbpVocabDictChildCleanup) { _pbpVocabDictChildCleanup(); _pbpVocabDictChildCleanup = null; }
  const child = new AbortController();
  _pbpVocabDictChildCtrl = child;
  // Fix round 1 (Minor 5): capture the parent controller AT REGISTRATION
  // time, not the module var at cleanup time. _pbpVocabDictCtrl can be
  // reassigned to a NEW session controller between now and cleanup (free
  // lookup and a word-detail relookup each replace it) -- reading the
  // module var inside the cleanup closure would remove the listener from
  // whatever controller happens to be current THEN, leaking it on the one
  // it was actually added to.
  const parent = _pbpVocabDictCtrl;
  const onParentAbort = () => child.abort();
  if (parent.signal.aborted) child.abort();
  else {
    parent.signal.addEventListener("abort", onParentAbort, { once: true });
    _pbpVocabDictChildCleanup = () => { try { parent.signal.removeEventListener("abort", onParentAbort); } catch (_) { /* swallow-ok: best-effort abort listener cleanup */ } };
  }
  const signal = child.signal;

  const intent = ++_vocabLookupIntent;
  const cur = { term, lang, sentence, derived };
  cur.rerun = () => { if (_pbpDictCurrent === cur) rerun(); };
  cur.refreshLegacy = () => cur.rerun();
  // Form-of pointer jump (md-dict's .xp-dict-lemma-link): its click handler
  // only fires when the LIVE run carries a rerunWith, so without this the
  // lemma read as a link, was a real button, and did nothing at all on this
  // page -- while the same control works in the reader. That link exists to
  // open exactly the dead end a user with no AI key hits on an inflected
  // form, so swallowing it here costs the feature its reason to exist.
  // The full query re-entry keeps its language and updates the visible head,
  // pronunciation and retry/language-change identity along with save choices.
  cur.rerunWith = (base) => {
    const next = pbpDictNormalizeTerm(base);
    if (!next || _pbpDictCurrent !== cur || !cur.isCurrent?.()) return;
    _pbpVocabLookupOther(next, lang, sentence, { derived: true });
  };
  _pbpDictCurrent = cur;
  const host = $id("vocab-ref-result");
  host?.querySelector(".vocab-save-controls")?.remove();
  const state = { owner: _vocabCurrentOwner, lang, sentence, host, intent, sources: new Map(), choices: new Map(), norms: new Map(), busy: false };
  state.live = () => _pbpDictCurrent === cur && _pbpVocabDictChildCtrl === child && !signal.aborted &&
    _vocabCurrentOwner === state.owner && !!host?.contains(onlineEl);
  cur.isCurrent = state.live;
  state.dictionaryTerm = term;
  state.aiExpanded = false;
  // One column (dict redesign 3.1): the heading names the dictionary's actual
  // headword; the AI entry below it no longer swaps the view.
  state.syncHeading = () => {
    if (!state.live() || host.dataset.refState !== "other") return;
    const shown = state.dictionaryTerm;
    host.dataset.refTerm = shown;
    const heading = host.querySelector(".vocab-ref-term");
    if (heading) { heading.textContent = shown; heading.title = shown; }
  };
  state.syncHeading();
  host?.querySelector(".xp-dict-ai")?.remove();
  host?.querySelector(".xp-dict-examples")?.remove();
  const dictionaryHost = onlineEl.closest(".xp-dict-slot");
  if (dictionaryHost) dictionaryHost.hidden = false;
  // Free original-text examples (plan 1C.2): the same block as the reader's,
  // bound to this query's signal and owner and shown whatever the AI settings
  // are. The AI part places it between its usage points and etymology.
  const examples = dictionaryHost && pbpDictExamplesView({ term, lang, owner: state.owner, signal, isCurrent: state.live });
  // One column (dict redesign 3.1): dictionary results, then the AI entry with
  // its learning blocks and metadata line. An explicit save selection
  // survives later results and the AI block opening.
  const entryView = _pbpDictEntryMount(host, { term, lang, owner: state.owner, signal,
    examples: examples?.element,
    isCurrent: state.live, settings: pbpReadSettingsWithSecrets(SETTINGS_DEFAULTS).then(deobfuscateSettings),
    onSettingsChange: () => { if (state.live()) cur.rerun(); },
    onView: expanded => { state.aiExpanded = expanded; _pbpVocabSelectLookupDefault(state); },
    onEntry: norm => {
      if (!state.live()) return;
      _pbpVocabAcceptLookupResult(state, "ai", norm);
      _pbpVocabSyncDictPronunciation();
    },
    onLookup: headword => { if (state.live()) _pbpVocabLookupOther(headword, lang); }
  });
  if (entryView && dictionaryHost) dictionaryHost.after(entryView.element);
  else if (examples) dictionaryHost.after(examples.element);
  const acceptLocal = norm => _pbpVocabAcceptLookupResult(state, "local", norm);
  const legacyEl = document.createElement("div"), packsEl = document.createElement("div");
  legacyEl.className = "xp-dict-legacy";
  packsEl.className = "xp-dict-packs";
  localEl.replaceChildren(packsEl, legacyEl);
  const showPacks = result => _pbpDictPackSide(packsEl, term, lang, signal, cur,
    norm => _pbpVocabAcceptLookupResult(state, "pack:" + norm.packId + ":" + norm.word, norm), undefined, result);
  cur.refreshPacks = () => {
    if (!state.live()) return;
    state.packRevision = (state.packRevision || 0) + 1;
    for (const key of state.sources.keys()) if (key.startsWith("pack:")) state.sources.delete(key);
    for (const key of state.norms.keys()) if (key.startsWith("pack:")) state.norms.delete(key);
    _pbpVocabAcceptLookupResult(state, "pack:cleared", null);
    packsEl.replaceChildren(); showPacks();
  };
  const packs = showPacks(packResult);
  const local = Promise.allSettled([
    _pbpDictEcdictSide(legacyEl, term, lang, signal, cur, acceptLocal),
    _pbpDictCedictSide(legacyEl, term, lang, signal, cur, acceptLocal)
  ]);
  if (host && host.contains(onlineEl)) host.setAttribute("aria-busy", "true");
  const settled = () => {
    if (host && _pbpVocabDictChildCtrl === child && !child.signal.aborted) {
      _pbpVocabSyncDictPronunciation();
      host.removeAttribute("aria-busy");
    }
  };
  if (!online) {
    // Open-to-look-up after an offline-pack hit: the local block only. The
    // online chain does not start, so it neither renders nor sends anything;
    // "Look up again" runs the full chain.
    Promise.allSettled([local, packs]).then(settled);
    return;
  }
  _pbpDictSlotSkeleton(onlineEl);
  const remote = _pbpDictSlotRun(onlineEl, term, lang, signal, Promise.resolve(""), cur.rerun, cur.sentence)
    .then(norm => _pbpVocabAcceptLookupResult(state, "online", norm))
    .catch((err) => console.warn("library relookup failed:", err.name, err.message));
  Promise.allSettled([local, packs, remote]).then(settled);
}

// Session-only memory of the language the cover lookup uses -- never
// persisted, and independent of any saved word's own language (spec §4.10).
let _vocabLookupLang = "en";
// The open word's id once the user looked it up by hand (the lookup button,
// an empty submit, Look up again). A language change re-runs the full chain
// only for a word looked up by hand; the open-to-look-up path never sets it.
let _pbpVocabRelookedWordId = null;
// The owner the column's content belongs to (spec §7.6). undefined until the
// first _pbpVocabSetAccountState, which therefore always renders the column.
let _pbpVocabRefOwner;

// Open-to-look-up (spec §4.8, user ruling 10-03). Opening a saved word looks
// it up on its own, local first: an installed offline dictionary (ECDICT for
// en, CC-CEDICT for zh), then a complete dict2_ result -- both zero network.
// Complete online cache hits display at once. Local hits can be supplemented
// by online results after the same dwell and existing-permission gate as misses.
// A cached form-of pointer may need an uncached candidate, so it follows the
// same dwell as a miss. Only when the freedictionaryapi grant already exists
// (permissions.contains -- this path
// never calls permissions.request) does it go online, and only after the word
// has stayed open for PBP_VOCAB_AUTO_ONLINE_DELAY_MS, so arrowing through the
// list never sends the words it passes. Without the grant the column shows
// the one button that asks. A word switch, the cover or an account change
// aborts the run, and nothing late is written: every write re-checks the
// run's signal, the open word and the owner. No AI leg, as before.
const PBP_VOCAB_AUTO_ONLINE_DELAY_MS = 250;
let _pbpVocabAutoTimer = 0;

// Zero-network: what the device already knows about this word. A pack that is
// importing, deleted or failing says nothing in the UI (rules/dict-pack.md -- the
// local side is UI-silent) and the lookup falls through to the cache.
async function _pbpVocabLocalProbe(term, lang, signal) {
  const exact = pbpDictNormalizeTerm(term);
  if (!exact || !lang) return null;
  if (lang === "en" || lang === "zh") {
    try {
      const loaded = await _pbpDictLoadPack();
      if (signal.aborted) return null;
      if (loaded && lang === "en" && typeof pbpEcdictLookup === "function") {
        let local = await pbpEcdictLookup(exact);
        if (signal.aborted) return null;
        // Exact first ("e.g." is a headword); on a genuine miss, the cleaned form.
        if (local && local.state === "ready-miss") {
          const cleaned = pbpDictCleanCandidate(exact, lang);
          if (cleaned) {
            local = await pbpEcdictLookup(cleaned);
            if (signal.aborted) return null;
          }
        }
        if (local && local.state === "hit") {
          const norm = pbpEcdictEntryToNorm(local.rows, local.matched);
          if (norm.entries.length) return { source: "ecdict", norm, matched: local.matched };
        }
      }
      if (loaded && lang === "zh" && typeof pbpPackLookup === "function" && typeof pbpCedictLookupKeys === "function") {
        const local = await pbpPackLookup(pbpCedictLookupKeys(pbpDictCleanCandidate(exact, lang) || exact));
        if (signal.aborted) return null;
        if (local && local.state === "hit") {
          return { source: "cedict", norm: pbpCedictEntryToNorm(local.rows, local.matched), matched: local.matched };
        }
      }
    } catch (err) {
      console.warn("library auto lookup: local pack failed:", err.name, err.message);
    }
  }
  let packResult;
  try {
    const loaded = await _pbpDictLoadPack();
    if (signal.aborted) return null;
    if (loaded && typeof pbpDictPackLookup === "function") {
      packResult = await pbpDictPackLookup(exact, { sourceLanguage: lang, limit: 20 });
      if (signal.aborted) return null;
      if (packResult?.state === "hit" && packResult.hits?.length) return { source: "packs", packResult };
    }
  } catch (error) {
    console.warn("library auto lookup: multilingual pack failed:", error?.name, error?.message);
  }
  const cached = await _pbpDictCacheGet(lang, exact); // swallows its own errors (returns null)
  if (signal.aborted) return null;
  return cached ? { source: "cache", norm: cached, matched: exact, packResult } : null;
}

async function _pbpVocabAutoLookup(w) {
  const host = $id("vocab-ref-result");
  const sel = $id("vocab-lookup-lang");
  if (!w || !host || !sel) return "stale";
  // While this runs the column is empty -- never the previous word's result,
  // never the previous language's. aria-busy until it lands on an answer or
  // the button (_pbpVocabRenderRefIdle / _pbpVocabDictRun clear it).
  host.replaceChildren();
  delete host.dataset.sameWord;
  delete host.dataset.refTerm;
  delete host.dataset.refLang;
  host.dataset.refState = "word";
  const owner = _vocabCurrentOwner;
  // The cover and the signed-out page never look anything up on their own.
  if (!String(owner || "").startsWith("acct_")) { _pbpVocabRenderRefIdle("word"); return "idle"; }
  host.setAttribute("aria-busy", "true");
  if (_pbpVocabDictCtrl) _pbpVocabDictCtrl.abort();
  clearTimeout(_pbpVocabAutoTimer);
  const ctrl = new AbortController();
  _pbpVocabDictCtrl = ctrl;
  const signal = ctrl.signal;
  const wordId = w.id;
  // _vocabCurrentOwner is null while renderVocabPanel re-reads: it clears the
  // owner on its first line and puts one back only once the rows land, and an
  // account change aborts this run later still (the reconcile that closes the
  // word). Null is therefore not an answer either way. Before each step that
  // writes or goes online, ownerBack() waits the re-read out; every way out
  // of it either restores an owner or closes the word (aborting this run).
  // Then stale() compares strictly: the same account's re-read carries on,
  // anyone else -- or nobody -- ends the run without a request or a write.
  const ownerBack = () => new Promise((resolve) => {
    const tick = () => {
      if (signal.aborted || _vocabCurrentOwner !== null) resolve();
      else setTimeout(tick, 25);
    };
    tick();
  });
  const stale = () => signal.aborted || _pbpVocabDetailWordId !== wordId ||
    _vocabCurrentOwner !== owner;
  const lang = sel.value || (w.language && w.language !== "und" ? w.language : "") || _vocabLookupLang;
  const sentence = w.contexts?.find(context => typeof context?.quote === "string" && context.quote.trim())?.quote || "";
  const begin = () => {
    const els = _pbpVocabRefSlot();
    host.dataset.refState = "word";
    host.dataset.sameWord = "";
    delete host.dataset.refTerm;
    delete host.dataset.refLang;
    const again = () => { if (!stale()) _pbpVocabDictRun(w.term, lang, els, sentence, again); };
    return { els, again };
  };
  let hit = null;
  try {
    hit = await _pbpVocabLocalProbe(w.term, lang, signal);
    if (hit && hit.source !== "cache" && !signal.aborted) {
      const cached = await _pbpDictCacheGet(lang, pbpDictNormalizeTerm(w.term));
      if (cached && !cached.formOfOnly) hit = { source: "cache", norm: cached, packResult: hit.packResult };
    }
  } catch (err) {
    console.warn("library auto lookup: probe failed:", err.name, err.message);
  }
  await ownerBack();
  if (stale()) return "stale";
  if (hit?.source === "cache" && !hit.norm.formOfOnly) {
    // A complete online cache answer never dispatches a request. Grammar
    // pointers still use the dwell because their candidate can be uncached.
    const { els, again } = begin();
    _pbpVocabDictRun(w.term, lang, els, sentence, again, { packResult: hit.packResult });
    return "cache";
  }
  let granted = false;
  try {
    // Read at the call site, never cached: a grant revoked in
    // chrome://extensions while the page is open has to be seen.
    const perms = typeof chrome !== "undefined" ? chrome.permissions : undefined;
    granted = !!perms && await perms.contains({ origins: [PBP_DICT_ORIGIN + "/*"] });
  } catch (err) {
    console.warn("library auto lookup: grant check failed:", err.name, err.message);
  }
  await ownerBack();
  if (stale()) return "stale";
  if (!granted) {
    if (hit && hit.source !== "cache") {
      const { els, again } = begin();
      _pbpVocabDictRun(w.term, lang, els, sentence, again, { online: false, packResult: hit.packResult });
      return "local";
    }
    _pbpVocabRenderRefIdle("word"); return "idle";
  }
  const { els, again } = begin();
  _pbpDictSlotSkeleton(els.onlineEl);
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, PBP_VOCAB_AUTO_ONLINE_DELAY_MS);
    _pbpVocabAutoTimer = timer;
    signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });
  await ownerBack();
  if (stale()) return "stale";
  _pbpVocabDictRun(w.term, lang, els, sentence, again, { packResult: hit?.packResult });
  return "online";
}

function _pbpVocabSyncLookupPlaceholder() {
  const input = $id("vocab-lookup-input");
  if (!input) return;
  const label = t(_pbpVocabDetailWordId ? "libraryLookupOther" : "libraryLookupPlaceholder");
  input.placeholder = label;
  input.setAttribute("aria-label", label);
}

// After a relookup the button the user pressed is gone with the old result;
// hand focus to the list box that decides the next one (spec §4.9), and keep
// the column on screen without a smooth scroll.
function _pbpVocabFocusLookupLang() {
  const target = $id("vocab-lookup-lang-btn") || $id("vocab-lookup-lang");
  if (target) {
    try { target.focus({ preventScroll: true }); } catch (_) { /* swallow-ok: fallback for environments rejecting focus options */ target.focus(); }
  }
  const ref = $id("vocab-ref");
  if (ref) ref.scrollIntoView({ block: "nearest" });
}

// Keyboard focus clear of the sticky save bar (WCAG 2.4.11): the detail
// pane's scroll-padding-bottom is the bar's live height, which grows when the
// save button takes a second row or a save status shows. One observer for
// whichever foot is current; a replaced foot reports 0 and is dropped.
const _vocabRefFootObserver = typeof ResizeObserver === "function"
  ? new ResizeObserver((entries) => {
    for (const entry of entries) if (!entry.target.isConnected) _vocabRefFootObserver.unobserve(entry.target);
    _pbpVocabSyncFootClearance();
  })
  : null;
function _pbpVocabSyncFootClearance() {
  const pane = $id("vocab-detail-pane");
  if (!pane) return;
  const foot = document.querySelector("#vocab-ref-result > .vocab-ref-foot");
  const height = foot ? foot.offsetHeight : 0;
  if (height) pane.style.setProperty("--vocab-ref-foot-h", height + "px");
  else pane.style.removeProperty("--vocab-ref-foot-h");
}

// The slot pair md-dict writes into, plus the column's own foot. Slot
// invariant (rules/dict-pack.md): two stable children, and nothing here ever
// replaceChildren()s the slot itself -- only #vocab-ref-result is replaced.
function _pbpVocabRefSlot() {
  const host = $id("vocab-ref-result");
  const wrap = document.createElement("div");
  wrap.className = "xp-dict";
  const slot = document.createElement("div");
  slot.className = "xp-dict-slot";
  const localEl = document.createElement("div");
  localEl.className = "xp-dict-local";
  const onlineEl = document.createElement("div");
  onlineEl.className = "xp-dict-online";
  slot.append(localEl, onlineEl);
  wrap.appendChild(slot);
  // Save controls join this footer when a result arrives. Retry stays at the
  // end of that same row, including empty/error results without a save choice.
  const foot = document.createElement("div");
  foot.className = "vocab-ref-foot";
  const again = document.createElement("button");
  again.type = "button";
  again.className = "btn vocab-ref-relookup";
  setBtnIcon(again, "refresh", "");
  again.title = t("libraryRelookup"); again.setAttribute("aria-label", t("libraryRelookup"));
  again.addEventListener("click", () => {
    if (host && host.dataset.refState === "other") {
      const cur = _pbpDictCurrent;
      if (!cur?.isCurrent?.()) return;
      _pbpVocabLookupOther(host.dataset.refTerm || "", host.dataset.refLang || _vocabLookupLang, cur.sentence, { derived: cur.derived });
    } else {
      const w = _vocabRows.find((row) => row.id === _pbpVocabDetailWordId);
      if (!w) return;
      _pbpVocabRelookup(w);
    }
    _pbpVocabFocusLookupLang();
  });
  foot.appendChild(again);
  if (host) host.replaceChildren(wrap, foot);
  if (host && _vocabRefFootObserver) _vocabRefFootObserver.observe(foot);
  return { localEl, onlineEl };
}

// The column at rest. "word": an opened word with nothing to show yet and no
// grant -- one button, zero network until it is clicked. "free": the cover
// and the signed-out page -- one line saying the box takes any word.
function _pbpVocabRenderRefIdle(mode) {
  const host = $id("vocab-ref-result");
  if (!host) return;
  host.removeAttribute("aria-busy");
  delete host.dataset.sameWord;
  delete host.dataset.refTerm;
  delete host.dataset.refLang;
  if (mode !== "word") {
    host.dataset.refState = "free";
    const line = document.createElement("p");
    line.className = "vocab-ref-free";
    line.textContent = t("libraryDictIdleFree");
    host.replaceChildren(line);
    return;
  }
  host.dataset.refState = "idle";
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "btn btn-sm ghost lib-hang-start vocab-ref-idle";
  setBtnIcon(btn, "book", t("libraryDictIdle"));
  // A local busy flag, not `disabled`: disabling the focused button drops
  // focus to <body>, and a declined prompt would leave the keyboard user
  // nowhere. Declined, focus is simply still on this button.
  let busy = false;
  btn.addEventListener("click", async () => {
    if (busy) return;
    busy = true;
    const wordId = _pbpVocabDetailWordId;
    // The grant request is the first thing this click waits on: waiting on
    // anything before it would spend the user gesture Chrome requires
    // (md-dict's connect button follows the same rule). Read at the call site, never
    // cached: a grant revoked in chrome://extensions has to be seen.
    let granted = false;
    try {
      granted = await chrome.permissions.request({ origins: [PBP_DICT_ORIGIN + "/*"] });
    } catch (err) {
      console.warn("library dictionary grant failed:", err.name, err.message);
    }
    busy = false;
    if (!granted || _pbpVocabDetailWordId !== wordId) return;
    const w = _vocabRows.find((row) => row.id === wordId);
    if (!w) return;
    _pbpVocabRelookup(w);
    _pbpVocabFocusLookupLang();
  });
  host.replaceChildren(btn);
}

// A word change (or the cover, or an account change on the cover) starts the
// column clean: the run stops, the box empties, the manual mark drops, and
// the list box shows the open word's language (spec §4.10 -- an "und" word
// leaves it alone) or, on the cover, the session language. For a word,
// open-to-look-up takes over the column (T7c).
function _pbpVocabResetRef(w, reconcileOnly = false) {
  if (!reconcileOnly) _vocabLookupIntent++;
  if (typeof pbpDictStopSpeak === "function") pbpDictStopSpeak();
  if (_pbpVocabDictCtrl) { _pbpVocabDictCtrl.abort(); _pbpVocabDictCtrl = null; }
  clearTimeout(_pbpVocabAutoTimer);
  _pbpVocabRelookedWordId = null;
  const input = $id("vocab-lookup-input");
  if (input) input.value = "";
  const sel = $id("vocab-lookup-lang");
  if (sel) {
    const code = w && w.language && w.language !== "und" ? pbpDictPrimaryLang(w.language) : "";
    if (!w) sel.value = _vocabLookupLang;
    else if (code) sel.value = code;
    window.pbpListboxSync?.(sel);
  }
  _pbpVocabSyncLookupPlaceholder();
  if (w) _pbpVocabAutoLookup(w).catch((err) => console.warn("library auto lookup failed:", err.name, err.message));
  else _pbpVocabRenderRefIdle("free");
}

// The manual full chain for the open word: local pack + cache + online,
// exactly today's "Look up again". The list box decides the language.
function _pbpVocabRelookup(w) {
  const host = $id("vocab-ref-result");
  const sel = $id("vocab-lookup-lang");
  if (!w || !host || !sel) return;
  _pbpVocabRelookedWordId = w.id;
  if (_pbpVocabDictCtrl) _pbpVocabDictCtrl.abort();
  clearTimeout(_pbpVocabAutoTimer);
  const ctrl = _pbpVocabDictCtrl = new AbortController();
  const els = _pbpVocabRefSlot();
  host.dataset.refState = "word";
  host.dataset.sameWord = "";
  delete host.dataset.refTerm;
  delete host.dataset.refLang;
  const lang = sel.value || (w.language && w.language !== "und" ? w.language : "") || _vocabLookupLang;
  const sentence = w.contexts?.find(context => typeof context?.quote === "string" && context.quote.trim())?.quote || "";
  // A pack change reruns this lookup long after submit; once the session
  // controller is gone or replaced the lookup has left the screen.
  const run = () => { if (_pbpVocabDictCtrl === ctrl && !ctrl.signal.aborted) _pbpVocabDictRun(w.term, lang, els, sentence, run); };
  run();
}

function _pbpVocabOpenSavedWord(id) {
  const fresh = _vocabRows.find(w => w.id === id && (!w.owner || w.owner === _vocabCurrentOwner));
  if (!fresh) return;
  if (_pbpVocabDetailWordId !== id) _pbpVocabRenderDetail(fresh, true);
  _pbpVocabMarkCurrentRow(id);
  const row = document.querySelector(`#vocab-list .vocab-card[data-vocab-id="${CSS.escape(id)}"]`);
  row?.scrollIntoView({ block: "nearest" });
  if (_pbpVocabNarrowMode()) return;
  const head = row?.querySelector(".notes-card-head");
  const target = head || $id("vocab-detail")?.querySelector(".vocab-detail-term");
  if (!target) return;
  if (head) _pbpVocabSetRowTabStop(head);
  else target.tabIndex = -1;
  target.focus({ preventScroll: true });
}

function _pbpVocabRevealSavedWord(id) {
  _pbpVocabClearFilters();
  const index = _vocabViewRows.findIndex(w => w.id === id);
  if (index < 0) return;
  _vocabRenderLimit = Math.max(_vocabRenderLimit, Math.ceil((index + 1) / PBP_VOCAB_RENDER_BATCH) * PBP_VOCAB_RENDER_BATCH);
  _pbpVocabApplyView(false);
  _pbpVocabReconcileDetail();
  _pbpVocabOpenSavedWord(id);
}

// Another word's result, in the column (spec §4.8 submit rules, V6): the main
// column, the open word and the current row stay. Its own head names the word
// (with Pronounce, kept from the old free-lookup view) and, when that word is
// saved, the "In your vocabulary · view" door.
function _pbpVocabLookupOther(term, lang, sentence = "", { derived = false } = {}) {
  const host = $id("vocab-ref-result");
  if (!host || !term) return;
  _pbpVocabRelookedWordId = null;
  if (typeof pbpDictStopSpeak === "function") pbpDictStopSpeak();
  if (_pbpVocabDictCtrl) _pbpVocabDictCtrl.abort();
  clearTimeout(_pbpVocabAutoTimer);
  const ctrl = _pbpVocabDictCtrl = new AbortController();
  const els = _pbpVocabRefSlot();
  host.dataset.refState = "other";
  host.dataset.refTerm = term;
  host.dataset.refLang = lang;
  delete host.dataset.sameWord;
  const head = document.createElement("div");
  head.className = "vocab-ref-head";
  const termEl = document.createElement("span");
  termEl.className = "vocab-ref-term";
  termEl.lang = lang;
  termEl.textContent = term;
  termEl.title = term;
  head.appendChild(termEl);
  const speak = document.createElement("button");
  speak.type = "button";
  speak.className = "btn btn-sm ghost vocab-ref-speak";
  setBtnIcon(speak, "speaker", "");
  speak.title = t("dictSpeak");
  speak.setAttribute("aria-label", t("dictSpeak"));
  speak.addEventListener("click", () => pbpDictSpeak(host.dataset.refTerm || term, lang));
  head.appendChild(speak);
  const identity = pbpDictCacheKeyPublic(lang, term);
  const saved = _vocabRows.find((r) => pbpDictCacheKeyPublic(r.language, r.term) === identity);
  if (saved) {
    const hint = document.createElement("button");
    hint.type = "button";
    hint.className = "btn btn-sm ghost vocab-lookup-saved";
    // A state, not an action (Q26=A): saving uses bookmarkPlus, this keeps bookMarked.
    setBtnIcon(hint, "bookMarked", t("libraryLookupSaved"));
    hint.addEventListener("click", () => _pbpVocabOpenSavedWord(saved.id));
    head.appendChild(hint);
  }
  host.prepend(head);
  // `lang`, not the list box: md-dict's rerun fires long after submit, and by
  // then the list box may name the language picked for the NEXT lookup.
  const run = () => { if (_pbpVocabDictCtrl === ctrl && !ctrl.signal.aborted) _pbpVocabDictRun(term, lang, els, sentence, run, { derived }); };
  run();
}

// Submit (Enter or "Look up"). Empty = the open word by hand (spec §4.8);
// on the cover an empty submit sends nothing and only puts the caret back.
function _pbpVocabFreeLookup() {
  const input = $id("vocab-lookup-input");
  const sel = $id("vocab-lookup-lang");
  if (!input || !sel) return;
  const term = (input.value || "").trim();
  if (!term) {
    const w = _pbpVocabDetailWordId ? _vocabRows.find((row) => row.id === _pbpVocabDetailWordId) : null;
    if (w) _pbpVocabRelookup(w);
    else { try { input.focus({ preventScroll: true }); } catch (_) { /* swallow-ok: fallback for environments rejecting focus options */ input.focus(); } }
    return;
  }
  _pbpVocabLookupOther(term, sel.value || _vocabLookupLang);
}

// spec §4.10: only the cover and "another word's result" write the session
// language. With a word open, a hand lookup re-runs the full chain in the new
// language; a word not looked up by hand re-runs open-to-look-up in the new
// language (local, cache, then online only with the grant).
function _pbpVocabLookupLangChanged() {
  const sel = $id("vocab-lookup-lang");
  const host = $id("vocab-ref-result");
  if (!sel) return;
  if (host && host.dataset.refState === "other") {
    _vocabLookupLang = sel.value;
    const cur = _pbpDictCurrent?.isCurrent?.() ? _pbpDictCurrent : null;
    _pbpVocabLookupOther(host.dataset.refTerm || "", sel.value, cur?.sentence || "", { derived: cur?.derived });
    return;
  }
  const w = _pbpVocabDetailWordId ? _vocabRows.find((row) => row.id === _pbpVocabDetailWordId) : null;
  if (!w) { _vocabLookupLang = sel.value; return; }
  if (_pbpVocabRelookedWordId === w.id) _pbpVocabRelookup(w);
  else _pbpVocabAutoLookup(w).catch((err) => console.warn("library auto lookup failed:", err.name, err.message));
}

// The lookup row's language options, labelled in `locale` (Intl.DisplayNames
// through pbpDictLanguageLabel), keeping the selected value; re-syncs the
// listbox when it is already enhanced. The page fills them once, at wiring;
// the test pages and the render audit call this same function when they
// switch locale, so the listbox they measure is as wide as that locale's
// language names (T8f review: measuring English names under every locale
// understated the dictionary column's minimum).
function _pbpVocabFillLookupLangs(sel, locale) {
  const keep = sel.value;
  sel.replaceChildren();
  for (const code of PBP_DICT_LANGS) {
    if (code === "auto") continue; // a stored word carries a language; no Auto leg here
    const o = document.createElement("option");
    o.value = code;
    o.textContent = pbpDictLanguageLabel(code, locale) || code;
    sel.appendChild(o);
  }
  if (keep) sel.value = keep;
  if (typeof pbpListboxSync === "function") pbpListboxSync(sel);
  _pbpDictRefreshPackLangs(sel, locale, false);
}

// One-time wiring for the lookup row, from the guarded top-level section at
// the bottom of this file. Option labels use uiLangToBCP47(), not <html lang>:
// this runs before library.js's applyI18n sets the page language.
function _pbpVocabWireLookupBar() {
  const input = $id("vocab-lookup-input");
  const sel = $id("vocab-lookup-lang");
  const go = $id("vocab-lookup-go");
  if (!input || !sel || !go) return; // absent on pages/fixtures with no lookup row
  const locale = typeof uiLangToBCP47 === "function" ? uiLangToBCP47() : document.documentElement.lang;
  _pbpVocabFillLookupLangs(sel, locale);
  sel.value = _vocabLookupLang;
  sel.addEventListener("change", _pbpVocabLookupLangChanged);
  go.addEventListener("click", _pbpVocabFreeLookup);
  input.addEventListener("keydown", (e) => {
    // IME guard: the Enter that confirms a candidate belongs to the composition.
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter") _pbpVocabFreeLookup();
  });
}

// Narrow (single-pane) mode. Mirrors library.css's 860px threshold -- the CSS
// is the source of truth and the responsive sweep guards it; this is the same
// number, not a second layout rule. matchMedia rather than reading the list
// pane's computed display: this runs right after the class flip on a click
// path, and a computed-style read there forces a style recalc for an answer
// that only depends on the viewport.
function _pbpVocabNarrowMode() {
  return typeof matchMedia === "function" && matchMedia("(max-width: 860px)").matches;
}

// Entering the detail in narrow mode hides the whole list, INCLUDING whatever
// was focused to get here (a row's head button, the lookup box). Chrome then
// drops focus to <body>, so the next Tab restarts at the top of the page with
// no way back. Hand it to the one control that returns to the list.
function _pbpVocabFocusNarrowBack() {
  if (!_pbpVocabNarrowMode()) return;
  const back = $id("vocab-detail-back");
  if (!back) return;
  try { back.focus({ preventScroll: true }); } catch (_) { /* swallow-ok: fallback for environments rejecting focus options */ back.focus(); }
}

// Where the vocabulary status sentence lives. #vocab-status is markup inside
// .vocab-context-bar, which belongs to the LIST pane -- and below the two-pane
// threshold `body.lib-narrow-detail .vocab-list-pane` takes that whole pane off
// the page while a word is open. Every single-word action fires from the detail
// pane in exactly that state (note save, status toggle, group +/-, a group
// chip's x), so both "saved" and "save failed / account changed / refresh
// failed" landed in a display:none subtree: invisible, and silent to a screen
// reader, which ignores live regions that are not rendered. Move the one node
// into the detail's own closing row while the list is off the page and hand it
// back when the list returns -- the seam library-notes.js's _pbpNotesStatusHost
// already owns for the highlight view. Deliberately OUTSIDE
// _pbpVocabFlashStatus: that function is a byte-identical twin of
// options-vocab.js's copy (tests/ui-contract-tests.mjs pins it), and the
// options page has no detail pane to move anything into.
let _vocabStatusDetailReady = false;
// Where the last user action started: "list" (the list pane or the export
// menu it opens), "manage" (the word's status / groups row), "lookup"
// (a newly opened result), "tail" (other detail controls), or null. Read by
// _pbpVocabStatusHost so a message lands beside the control that caused it,
// not at the end of a detail the reader may never scroll to. Only controls
// count: scrolling or selecting text in the detail is not an action.
// _pbpVocabFlashStatus never re-homes (it is the options page's verbatim
// twin), so the node moves here, when the origin changes, before the action
// runs. A sentence about the place being left goes with it -- shown beside
// another control it would read as that control's result -- except the
// load notice, which belongs to the whole page.
let _vocabStatusOrigin = null;
function _pbpVocabNoteStatusOrigin(e) {
  const el = e.target instanceof Element ? e.target : null;
  if (!el || !el.closest("button, input, textarea, select, a[href], [role='menuitem']")) return;
  // The lookup bar has its own live region. Retire only its confirmation
  // when another control takes over, even within the same status host.
  if (el.closest("#view-vocab") && !el.closest(".vocab-save-controls")) {
    const done = $id("vocab-ref-result")?.querySelector(".vocab-save-controls > .save-status.ok");
    if (done?.textContent) done.textContent = "";
  }
  const origin = el.closest("#vocab-list-pane, .vocab-export-menu") ? "list"
    : el.closest("#vocab-detail .vocab-manage-row, #vocab-detail .vocab-group-editor") ? "manage"
    : el.closest("#vocab-detail-pane") ? "tail" : _vocabStatusOrigin;
  if (origin === _vocabStatusOrigin) return;
  _vocabStatusOrigin = origin;
  const status = $id("vocab-status");
  if (status && status.dataset.vocabLoading !== "true" && status.textContent) {
    clearTimeout(_vocabFlashTimer);
    status.classList.remove("ok", "bad");
    status.textContent = "";
  }
  _pbpVocabStatusHost();
}
document.addEventListener("pointerdown", _pbpVocabNoteStatusOrigin, true);
document.addEventListener("keydown", _pbpVocabNoteStatusOrigin, true);
function _pbpVocabStatusHost(detailReady) {
  // `undefined` = re-home only (the batch row opening or closing, T4b); the
  // detail's readiness is whatever the last render said it was.
  if (detailReady !== undefined) _vocabStatusDetailReady = !!detailReady;
  const el = $id("vocab-status");
  const pane = $id("vocab-list-pane");
  if (!el || !pane) return el || null;
  // spec §4.7 (amended 2026-10-16), first match wins: a selection whose batch
  // row is on screen -> its slot (T4); an action from the list pane, or no
  // detail in its final shape -> a line of its own under the count row (a
  // failure is often two sentences, so it never shares that single-line row);
  // otherwise the detail: the newly opened word, the status / groups row
  // when that is where the action started, else the footer beside Save.
  // The list pane is taken off the page by narrow detail (display: none at
  // <=860): "on screen" is read from what is rendered, not from
  // _pbpVocabNarrowMode, so a message never parks in an invisible host and a
  // list action seen from narrow detail falls through to the detail.
  // `detailReady` false is the caller about to replaceChildren() the detail
  // or the tail: park the node in the list pane first, or it is removed with
  // that subtree and every later message is written into nothing ($id would
  // re-query and miss).
  const listGone = pane.getClientRects().length === 0;
  const batch = $id("vocab-batch-toolbar");
  const slot = !listGone && batch && batch.classList.contains("selecting") ? batch.querySelector(".lib-batch-status") : null;
  const detailHost = _vocabStatusDetailReady && (listGone || (_vocabStatusOrigin !== "list" && _vocabStatusOrigin !== null));
  const manage = detailHost && _vocabStatusOrigin === "manage" ? document.querySelector("#vocab-detail .vocab-manage-row") : null;
  const lookup = detailHost && _vocabStatusOrigin === "lookup" ? document.querySelector("#vocab-detail .vocab-pron-row") : null;
  const footer = detailHost && !manage && !lookup ? document.querySelector("#vocab-detail-tail .vocab-detail-footer") : null;
  const host = slot || lookup || manage || footer || pane;
  if (host === footer) {
    const save = footer.querySelector(".vocab-note-save");
    if (el.parentNode !== footer || el.nextElementSibling !== save) footer.insertBefore(el, save);
  } else if (host === pane) {
    const before = $id("vocab-empty");
    if (el.parentNode !== pane || el.nextElementSibling !== before) pane.insertBefore(el, before);
  } else if (el.parentNode !== host) host.appendChild(el);
  return el;
}

// Split the quote around case-insensitive matches of the term; matches render
// in <mark>. textContent-only construction — no innerHTML with stored text.
function _pbpVocabHighlightTerm(host, quote, term) {
  const needle = (term || "").toLowerCase();
  if (!needle) { host.textContent = quote; return; }
  const lower = quote.toLowerCase();
  // Every offset below is computed on the folded copy and then used to slice
  // the ORIGINAL, which only works while the fold preserves length -- and
  // toLowerCase does not: U+0130 (Turkish dotted capital I) folds to two code
  // units, so from the first one onward the marks wrap text that never
  // matched. Nothing upstream normalizes these away, so drop the highlight
  // rather than point at the wrong characters; the quote itself still reads
  // in full.
  if (lower.length !== quote.length) { host.textContent = quote; return; }
  let idx = 0, pos = lower.indexOf(needle);
  while (pos !== -1) {
    host.appendChild(document.createTextNode(quote.slice(idx, pos)));
    const mark = document.createElement("mark");
    mark.textContent = quote.slice(pos, pos + needle.length);
    host.appendChild(mark);
    idx = pos + needle.length;
    pos = lower.indexOf(needle, idx);
  }
  host.appendChild(document.createTextNode(quote.slice(idx)));
}

// An edit that keeps every word on the list -- a detail-pane change, K on a
// row, a batch group or status change -- holds the user's place: the
// selection survives the reload and the row order stays put (critique round
// 5, 2026-10-22: clearing the batch selection broke "group these, then mark
// them known"). _pbpVocabReloadAfterMutation still clears the selection
// unconditionally, which remains right for deletes. Snapshot before, hand it
// back after, and let _pbpVocabSyncSelectionUi prune whatever the fresh rows
// no longer contain (the same pruning _pbpVocabSoftReload leans on).
// The freeze starts at the first held edit and records the view as it is on
// screen (already frozen, if an earlier edit froze it). It ends when the user
// asks for a new order or a new set: sort, search, filters, an account change
// or a fresh render (_pbpVocabThawOrder).
function _pbpVocabFreezeOrder() {
  _vocabFrozenOrder = new Map(_vocabViewRows.map((row, i) => [row.id, i]));
}
function _pbpVocabThawOrder() {
  _vocabFrozenOrder = null;
}

function _pbpVocabHoldSelection(gen) {
  _pbpVocabFreezeOrder();
  const saved = new Set(_vocabSelected);
  const anchor = _vocabLastSelectedId;
  return () => {
    if (gen !== _vocabRenderGen || !saved.size) return;
    _vocabSelected = new Set(saved);
    _vocabLastSelectedId = anchor;
    _pbpVocabSyncSelectionUi();
  };
}

// The detail's writes (status, groups, note) act for the owner the detail was
// rendered for, never for whoever is signed in by the time the click's owner
// read returns (AGENTS.md account isolation). On a mismatch nothing is
// written; this click took the render generation, so it re-renders the panel
// for the account that is signed in now. Returns whether to abandon.
function _pbpVocabOwnerMoved(owner, renderOwner, gen) {
  if (owner === renderOwner && String(owner || "").startsWith("acct_")) return false;
  console.warn("vocab detail write abandoned: the account changed under the open word");
  if (gen === _vocabRenderGen) renderVocabPanel();
  return true;
}

// Shared single-word mutation wrapper: owner + generation discipline identical
// to the batch actions (mutation at confirm, reload after, stale writes dropped).
// `renderOwner` is the owner the detail was rendered for: a click whose owner
// read comes back as someone else (the account moved under the open word)
// writes nothing and hands the page to the account-change render.
async function _pbpVocabDetailMutate(w, mutate, renderOwner) {
  const gen = ++_vocabRenderGen;
  let owner = null;
  const restoreSelection = _pbpVocabHoldSelection(gen);
  try {
    owner = await pbpVocabCurrentOwner();
    if (_pbpVocabOwnerMoved(owner, renderOwner, gen)) return;
    const ok = await mutate(owner);
    const refreshed = await _pbpVocabReloadAfterMutation(owner, gen);
    restoreSelection();
    if (gen !== _vocabRenderGen) return;
    if (!ok) _pbpVocabFlashStatus(false, t("vocabBatchFailed"));
    else if (!refreshed) _pbpVocabFlashStatus(false, t("vocabRefreshFailed"));
  } catch (err) {
    console.warn("vocab detail mutate failed:", err.name, err.message);
    if (owner) { await _pbpVocabReloadAfterMutation(owner, gen); restoreSelection(); }
    if (gen === _vocabRenderGen) _pbpVocabFlashStatus(false, t("vocabBatchFailed"));
  }
}

// Verbatim twin: options-vocab.js and library-vocab.js each carry this
// helper (the pages never co-load, and since the phase-A test split neither
// does the test suite -- tests/ui-contract-tests.mjs statically asserts the
// two definitions stay byte-identical, so an edit to one without the other
// fails that check instead of silently drifting).
function _pbpVocabFlashStatus(ok, text) {
  const el = $id("vocab-status");
  if (!el) return;
  delete el.dataset.vocabLoading;
  setStatusIcon(el, ok, text);
  // Two flashes in quick succession (e.g. export then Anki) must not race:
  // the earlier call's clear-timer would otherwise wipe the later message.
  // A failure is a recovery instruction, often two sentences: it stays until
  // the next message replaces it instead of timing out mid-read.
  clearTimeout(_vocabFlashTimer);
  if (ok) _vocabFlashTimer = setTimeout(() => { el.textContent = ""; }, 3000);
}

// A success line has done its job once the user moves on: the next row
// click, selection change or arrow-followed row takes it down at once instead
// of leaving it to its three-second timer (critique round 5, 2026-10-22: the
// "added to group" line stayed up over the next word). Failures stay -- they
// are recovery instructions.
function _pbpVocabDropDoneMessage() {
  const el = $id("vocab-status");
  if (!el || !el.classList.contains("ok") || el.dataset.vocabLoading === "true" || !el.textContent) return;
  clearTimeout(_vocabFlashTimer);
  el.textContent = "";
}

// Spoken, not painted: for a result the row already shows in place (K flips
// the row's own "known" mark, and since round 5 the row no longer moves), a
// visible line under the count row only shoved the list down and back up.
// Assistive tech still hears it through this visually hidden live region.
function _pbpVocabAnnounce(text) {
  const pane = $id("vocab-list-pane");
  if (!pane) return;
  let el = $id("vocab-announce");
  if (!el) {
    el = document.createElement("span");
    el.id = "vocab-announce";
    el.className = "sr-only";
    el.setAttribute("role", "status");
    el.setAttribute("aria-live", "polite");
    pane.appendChild(el);
  }
  // Same text twice in a row (K, K on two words) must be announced twice.
  el.textContent = "";
  requestAnimationFrame(() => { el.textContent = text; });
}

function _pbpVocabSetLoading(loading) {
  const list = $id("vocab-list");
  if (list) list.setAttribute("aria-busy", loading ? "true" : "false");
  const status = $id("vocab-status");
  if (!status) return;
  if (loading) {
    clearTimeout(_vocabFlashTimer);
    status.classList.remove("ok", "bad");
    status.dataset.vocabLoading = "true";
    status.textContent = t("vocabLoading");
  } else if (status.dataset.vocabLoading === "true") {
    delete status.dataset.vocabLoading;
    status.textContent = "";
  }
}

// Returns whether focus actually LANDED, the twin of library-notes.js's
// _pbpNotesFocus: focus() on a disabled/hidden/inert field is a silent no-op,
// and a caller that follows up with select() would then be selecting text in a
// box the caret never reached. Every other caller here uses it for its side
// effect only and ignores the value.
function _pbpVocabFocusStable() {
  const search = $id("vocab-search");
  if (!search || search.disabled || search.closest("[hidden], [inert]")) return false;
  try { search.focus({ preventScroll: true }); } catch (_) { /* swallow-ok: fallback for environments rejecting focus options */ search.focus(); }
  return document.activeElement === search;
}

// After a held batch edit the selection is still there, so focus stays in the
// batch row: on the button that ran it, or -- when that button just went
// disabled (Add once its input is cleared, Mark known once every selected
// word is known) -- on the next control of the same job. Falls back to the
// search box when the batch row is gone (the selection emptied: a filter
// dropped every selected word).
function _pbpVocabFocusBatch(...ids) {
  for (const id of ids) {
    const el = $id(id);
    if (!el || el.disabled || el.closest("[hidden], [inert]") || !el.getClientRects().length) continue;
    try { el.focus({ preventScroll: true }); } catch (_) { /* swallow-ok: fallback for environments rejecting focus options */ el.focus(); }
    if (document.activeElement === el) return true;
  }
  return _pbpVocabFocusStable();
}

function pbpVocabSelectionSnapshotValid(ids, selected, rows) {
  const captured = Array.isArray(ids) ? ids : [];
  const selectedIds = selected instanceof Set ? selected : new Set(selected || []);
  const unique = new Set(captured);
  if (unique.size !== captured.length || unique.size !== selectedIds.size) return false;
  const visibleIds = new Set((Array.isArray(rows) ? rows : []).map((row) => row && row.id));
  return captured.every((id) => selectedIds.has(id) && visibleIds.has(id));
}

// Same anchored confirm popover as every other destructive micro-action
// (notes, theme delete, tab reset) -- never a blocking browser dialog. Owner is
// re-derived at action time, not reused from the render pass, so a delete
// confirmed after an account switch still checks against the CURRENT
// account (account-isolation invariant).
// `renderOwner` (optional): the owner the detail was rendered for, passed by
// the detail's own delete so it follows the same rule as the detail's other
// writes (_pbpVocabOwnerMoved).
function _pbpVocabDeleteRow(w, anchor, renderOwner) {
  showConfirmPopover(anchor, {
    msg: t("dictDeleteConfirm", w.term),
    detail: pbpLibDeleteDetail("libraryDeleteVocabDetail"),
    yesText: t("delete"),
    noText: t("cancel"),
    onConfirm: async () => {
      // Share renderVocabPanel's generation: every confirmed mutation gets
      // a UI-commit ticket immediately, so a later user action supersedes an
      // older reload even when the older IDB snapshot resolves last.
      const gen = ++_vocabRenderGen;
      let owner = null;
      // Whole body in try/catch: showConfirmPopover only console.errors a
      // rejected onConfirm, so a thrown owner read (or anything else here)
      // would otherwise vanish with no user-visible feedback.
      try {
        owner = await pbpVocabCurrentOwner();
        if (renderOwner !== undefined && _pbpVocabOwnerMoved(owner, renderOwner, gen)) return;
        const ok = await pbpVocabDelete(w.id, owner);
        // Only a confirmed delete collapses the card -- a failed one would
        // fold and then pop back on the reconciling re-render.
        if (ok) _pbpVocabMarkExit([anchor.closest(".notes-card")]);
        // Re-read on failure too: an earlier overlapping mutation may have
        // committed already, and this latest action owns the final reconcile.
        const refreshed = await _pbpVocabReloadAfterMutation(owner, gen);
        if (gen !== _vocabRenderGen) return;
        // The confirm popover handed focus back to the delete button, which
        // the reload has just rebuilt away -- without this, focus lands on
        // <body>. Same landing spot every batch action already uses.
        _pbpVocabFocusStable();
        if (!ok) _pbpVocabFlashStatus(false, t("dictDeleteFailed"));
        else if (!refreshed) _pbpVocabFlashStatus(false, t("vocabRefreshFailed"));
      } catch (e) {
        console.warn("[library-vocab] word delete failed:", e?.name);
        if (typeof pbpRecordDiagError === "function") pbpRecordDiagError({ surface: "library", op: "vocab_delete", code: "failed", errorName: e?.name });
        if (owner) await _pbpVocabReloadAfterMutation(owner, gen);
        else if (gen === _vocabRenderGen) {
          _pbpVocabClearVisibleState();
          _pbpVocabSetLoading(false);
        }
        if (gen === _vocabRenderGen) {
          _pbpVocabFocusStable();
          _pbpVocabFlashStatus(false, t("dictDeleteFailed"));
        }
      }
    },
  });
}

function _pbpVocabClearSelection() {
  _vocabSelected.clear();
  _vocabLastSelectedId = null;
}

// "None of the selected words are in this group" is the one disable reason
// with nothing on screen behind it, and a disabled button is the worst place
// to keep it: it takes no Tab focus, so its title is unreachable by keyboard,
// and a touch screen has no hover to reveal one either. Give the reason a
// permanent, hideable home in the bar and point both controls it is about at
// it with aria-describedby -- a hidden description is ignored, so it only
// speaks while it is true. Built here rather than in the markup because t()
// is only correct after applyI18n has settled the chosen UI language (same
// timing note as _pbpVocabWireLookupBar); it reuses #vocab-remove-group's own
// string, so no new locale key. Reuses an element from the markup if one
// with this id is ever added there.
function _pbpVocabGroupHelpEl() {
  const existing = $id("vocab-remove-group-help");
  if (existing) return existing;
  const bar = $id("vocab-batch-toolbar");
  if (!bar || !$id("vocab-remove-group")) return null; // options.html has no batch bar
  const el = document.createElement("span");
  el.id = "vocab-remove-group-help";
  el.className = "vocab-group-help";
  el.textContent = t("vocabRemoveGroupNoMatch");
  el.hidden = true;
  // Last child, on its own wrapped line: inserting it next to the unit it
  // describes would push the action cluster onto a second row every time it
  // appeared, and the actions' order is the stable thing here.
  bar.appendChild(el);
  for (const host of [$id("vocab-group-input"), $id("vocab-remove-group")]) {
    if (host) host.setAttribute("aria-describedby", el.id);
  }
  return el;
}

function _pbpVocabSyncSelectionUi() {
  const validIds = new Set(_vocabViewRows.map((row) => row.id));
  for (const id of [..._vocabSelected]) if (!validIds.has(id)) _vocabSelected.delete(id);
  // Keep every visible row's band and aria-selected in step with the
  // selection set (shift-range and select-all mutate rows that were not the
  // click target). The two must move together: the fill is the sighted
  // user's only cue and aria-selected is everyone else's.
  document.querySelectorAll("#vocab-list > .vocab-card").forEach((el) => {
    const on = _vocabSelected.has(el.dataset.vocabId);
    el.classList.toggle("selected", on);
    el.setAttribute("aria-selected", on ? "true" : "false");
  });
  const selectedCount = _vocabSelected.size;
  const selectedEl = $id("vocab-selected-count");
  if (selectedEl) pbpLibFillCount(selectedEl, pbpLibSplitCount((...a) => t("vocabSelectedCount", ...a), [String(selectedCount)]), () => "b");
  // The batch row replaces the count row in place (spec §3.9), and the status
  // live region follows whichever of the two is on screen (spec §4.7).
  const toolbar = $id("vocab-batch-toolbar");
  if (toolbar) toolbar.classList.toggle("selecting", selectedCount > 0);
  const ctxBar = $id("vocab-context-bar");
  if (ctxBar) ctxBar.hidden = selectedCount > 0;
  if (typeof pbpLibSyncSelectHint === "function") pbpLibSyncSelectHint($id("vocab-select-hint"), _vocabViewRows.length, selectedCount);
  _pbpVocabStatusHost();
  const batchAll = $id("vocab-batch-select-all");
  if (batchAll) batchAll.disabled = _vocabBatchBusy || !_vocabViewRows.length || selectedCount >= _vocabViewRows.length;
  const allBtn = $id("vocab-select-all");
  const invertBtn = $id("vocab-invert-selection");
  if (allBtn) allBtn.disabled = _vocabBatchBusy || !_vocabViewRows.length;
  // The export acts on the whole book, so only an empty book disables it.
  const exportBtn = $id("vocab-export-open");
  if (exportBtn) exportBtn.disabled = _vocabExportBusy || !_vocabRows.length;
  if (invertBtn) invertBtn.disabled = _vocabBatchBusy || !_vocabViewRows.length;
  const groupInput = $id("vocab-group-input");
  const addBtn = $id("vocab-add-group");
  const deleteBtn = $id("vocab-batch-delete");
  const group = groupInput && typeof pbpVocabNormalizeGroupName === "function"
    ? pbpVocabNormalizeGroupName(groupInput.value) : "";
  const removeBtn = $id("vocab-remove-group");
  if (groupInput) groupInput.disabled = _vocabBatchBusy;
  if (addBtn) addBtn.disabled = _vocabBatchBusy || !selectedCount || !group;
  // Remove additionally needs the typed group to actually be on something in the
  // selection. Enabling it symmetrically with add would let a click report "12
  // removed" while changing nothing.
  if (removeBtn) {
    const inGroup = group && selectedCount ? _pbpVocabSelectedInGroup(group) : 0;
    const noMatch = !!(group && selectedCount && !inGroup);
    removeBtn.disabled = _vocabBatchBusy || !selectedCount || !group || !inGroup;
    // "Selection and group don't overlap" is the one disable condition nothing
    // on screen explains; say it on hover. The fallback is the button's full
    // label -- it is icon-only now, so the title doubles as its tooltip name.
    // Never via #vocab-status, a live region the batch results keep rewriting.
    removeBtn.title = noMatch ? t("vocabRemoveGroupNoMatch") : t("vocabRemoveFromGroup");
    // The same sentence in text, for everyone the hover title never reaches
    // (see _pbpVocabGroupHelpEl).
    const help = _pbpVocabGroupHelpEl();
    if (help) help.hidden = !noMatch;
  }
  if (deleteBtn) {
    deleteBtn.disabled = _vocabBatchBusy || !selectedCount;
    // Busy covers the restore point wait too (pbpLibRestorePointBeforeDelete).
    if (_vocabBatchBusy) deleteBtn.setAttribute("aria-busy", "true");
    else deleteBtn.removeAttribute("aria-busy");
  }
  const knownBtn = $id("vocab-mark-known");
  const learningBtn = $id("vocab-mark-learning");
  if (knownBtn) knownBtn.disabled = _vocabBatchBusy || !selectedCount;
  if (learningBtn) learningBtn.disabled = _vocabBatchBusy || !selectedCount;
}

// How many currently-selected words carry `group`. Reads the rendered view rows,
// which are the same rows the selection was validated against.
function _pbpVocabSelectedInGroup(group) {
  if (!group) return 0;
  return _vocabViewRows.filter((row) => _vocabSelected.has(row.id) && pbpVocabGroups(row).includes(group)).length;
}

function _pbpVocabRefreshGroupOptions(preserveSelection) {
  const filter = $id("vocab-group-filter");
  const datalist = $id("vocab-group-list");
  const groups = [...new Set(_vocabRows.flatMap((row) => pbpVocabGroups(row)))]
    .sort((a, b) => _vocabCollator.compare(a, b));
  if (filter) {
    const previous = preserveSelection ? filter.value : "";
    filter.replaceChildren();
    const all = document.createElement("option");
    all.value = "";
    all.textContent = t("vocabAllGroups");
    filter.appendChild(all);
    for (const group of groups) {
      const option = document.createElement("option");
      option.value = group;
      option.textContent = group;
      filter.appendChild(option);
    }
    filter.value = groups.includes(previous) ? previous : "";
    // A programmatic .value write fires no change event; listbox.js's button
    // would keep naming a group this refresh just dropped. Optional call: the
    // test pages do not load listbox.js.
    window.pbpListboxSync?.(filter);
  }
  if (datalist) {
    datalist.replaceChildren(...groups.map((group) => {
      const option = document.createElement("option");
      option.value = group;
      return option;
    }));
  }
}

// Read the whole owner's vocabulary, never the filtered view. Keep an
// active language even after its last word disappears so the empty result
// stays explainable and the user can clear it. Full owner reads can restore
// their captured selection only after verifying the same owner returned.
function _pbpVocabRefreshLanguageOptions(preserveSelection, selectedLanguage) {
  const filter = $id("vocab-language-filter");
  if (!filter) return;
  const previous = preserveSelection ? pbpDictPrimaryLang(selectedLanguage ?? filter.value) : "";
  const languages = new Set(_vocabRows.map(row => pbpDictPrimaryLang(row && row.language) || "und"));
  const show = languages.size > 1 || !!previous;
  if (previous) languages.add(previous);
  const locale = typeof uiLangToBCP47 === "function" ? uiLangToBCP47() : document.documentElement.lang;
  const labels = [...languages].map(code => [code, code === "und"
    ? t("vocabUnknownLanguage") : pbpDictLanguageLabel(code, locale) || code]);
  labels.sort((a, b) => _vocabCollator.compare(a[1], b[1]));
  const all = new Option(t("vocabAllLanguages"), "");
  filter.replaceChildren(all, ...labels.map(([code, label]) => new Option(label, code)));
  filter.value = previous;
  window.pbpListboxSync?.(filter);
  // The primitive inserts its visible box beside the select, whose hidden
  // attribute belongs to enhancement. Native test/fallback controls still
  // follow the same visibility rule without undoing that enhancement.
  const box = filter.nextElementSibling;
  const visibleControl = box?.classList.contains("listbox") ? box : filter;
  if (!show && visibleControl.contains(document.activeElement)) {
    ($id("vocab-group-filter-btn") || $id("vocab-group-filter"))?.focus({ preventScroll: true });
  }
  if (box?.classList.contains("listbox")) box.hidden = !show;
  else filter.hidden = !show;
  const label = filter.previousElementSibling;
  if (label?.tagName === "LABEL") label.hidden = !show;
  _pbpVocabSyncFilterNarrow();
}

// "Load N more" from the current view and render limit -- the list render
// and a language switch (pbp:i18n-applied) both write it through here.
function _pbpVocabSyncLoadMore() {
  const more = $id("vocab-load-more");
  if (!more) return;
  const rows = _vocabViewRows;
  const remaining = Math.max(0, rows.length - Math.min(rows.length, _vocabRenderLimit));
  more.hidden = remaining === 0;
  // The last one left reads in the singular ("Load the last one").
  const next = Math.min(PBP_VOCAB_RENDER_BATCH, remaining);
  more.textContent = t(pbpLibCountKey(next, "vocabLoadMoreOne", "vocabLoadMore"), String(next));
}
// The language more than half of the book is in, or "" when none is. Read
// from every saved word, not the filtered view, so a search never changes
// which rows show their language.
let _vocabCommonLanguage = "";
function _pbpVocabCommonLanguage(rows) {
  const counts = new Map();
  for (const w of rows) {
    const code = String((w && w.language) || "");
    if (code) counts.set(code, (counts.get(code) || 0) + 1);
  }
  let best = "", most = 0;
  for (const [code, n] of counts) if (n > most) { best = code; most = n; }
  return rows.length && most * 2 > rows.length ? best : "";
}

function _pbpVocabRenderList(append) {
  const list = $id("vocab-list");
  if (!list) return;
  const rows = _vocabViewRows;
  if (!append) _vocabCommonLanguage = _pbpVocabCommonLanguage(_vocabRows);
  const empty = $id("vocab-empty");
  if (empty) {
    // Two forms of one message (critique round 3, 2026-10-20): beside the
    // cover, which already says the whole sentence, the index keeps a short
    // line; in the single-pane layout the cover is not on screen, so the
    // index says it all. CSS picks one by the layout's media query.
    const short = document.createElement("span");
    short.className = "vocab-empty-short";
    short.textContent = t("libraryVocabEmptyShort");
    const full = document.createElement("span");
    full.className = "vocab-empty-full";
    full.textContent = t("dictVocabEmpty", _vocabOwnerLabel);
    empty.replaceChildren(short, full);
    empty.hidden = _vocabRows.length !== 0;
  }
  const noResults = $id("vocab-no-results");
  if (noResults) noResults.hidden = _vocabRows.length === 0 || rows.length !== 0;
  const target = Math.min(rows.length, _vocabRenderLimit);
  const start = append ? Math.min(list.children.length, target) : 0;
  if (!append) list.replaceChildren();
  const fragment = document.createDocumentFragment();
  rows.slice(start, target).forEach((w) => fragment.appendChild(_pbpVocabBuildRow(w)));
  list.appendChild(fragment);
  _pbpVocabSyncLoadMore();
  _pbpVocabSyncSelectionUi();
  // Full rebuilds (append=false: search/filter/sort/reload) replace every
  // row, dropping the aria-current marker set by row activation even though
  // the detail pane still shows that word. Re-find it by id and re-mark it --
  // this covers search/filter/sort here; _pbpVocabReloadAfterMutation covers
  // its own reload the same way, since that path also re-renders the
  // detail pane's content (not just the marker).
  if (!append && _pbpVocabDetailWordId) _pbpVocabMarkCurrentRow(_pbpVocabDetailWordId);
  // After the marker, not before: the current row is the stop this prefers.
  _pbpVocabSyncRowTabStops();
  // Counts follow every full rebuild (search / filter / sort / reload /
  // soft reload); Load more appends rows and changes no count.
  if (!append) _pbpVocabRenderStats();
}

// The count row and the three status toggles (spec §3.2 / §3.5), from the full
// owner row set; only the first item reads the filtered view. Re-run by every
// full list rebuild (see _pbpVocabRenderList) and cleared with the rest of
// the list by _pbpVocabClearVisibleState.
function _pbpVocabRenderStats() {
  const count = $id("vocab-count");
  const toggles = ["vocab-stat-all", "vocab-stat-learning", "vocab-stat-known"].map((id) => $id(id)).filter(Boolean);
  _pbpVocabSyncFilterNarrow();
  // No words at all: the status row folds away with its toggles (no empty
  // 32px band above the empty-state sentence).
  const strip = $id("vocab-status-toggles");
  if (strip) strip.hidden = !_vocabRows.length;
  if (!_vocabRows.length) {
    for (const el of toggles) el.hidden = true;
    pbpLibRenderCount(count, [], "");
    return;
  }
  const s = pbpVocabStats(_vocabRows, Date.now());
  const rows = _vocabViewRows;
  const filterValue = ($id("vocab-status-filter") || {}).value || "";
  const numbered = { "vocab-stat-learning": ["libraryStatsLearning", s.learning], "vocab-stat-known": ["libraryStatsKnown", s.known] };
  for (const el of toggles) {
    el.hidden = false;
    el.setAttribute("aria-pressed", String((el.dataset.status || "") === filterValue));
    const spec = numbered[el.id];
    if (!spec) { el.textContent = t("libraryFilterAll"); continue; }
    pbpLibFillCount(el, pbpLibSplitCount((...a) => t(spec[0], ...a), [String(spec[1])]), () => "span");
    for (const num of el.querySelectorAll(".lib-count-num")) num.classList.add("lib-toggle-count");
  }
  // Singular or plural is picked from the real number (pbpLibCountKey); a
  // filtered "shown / total" reads with the total's noun.
  const words = rows.length !== s.total
    ? pbpLibSplitCount((...a) => t(pbpLibCountKey(s.total, "libraryStatsWordsFilteredOne", "libraryStatsWordsFiltered"), ...a), [String(rows.length), String(s.total)])
    : pbpLibSplitCount((...a) => t(pbpLibCountKey(s.total, "libraryStatsWordsOne", "libraryStatsWords"), ...a), [String(s.total)]);
  // Total, scope, new this week -- the notes row's order. The language count
  // lives in the cover's sentence beside this row, and as a fourth item it
  // was the one the single-line row dropped at common widths.
  const items = [
    words,
    pbpLibSplitCount((...a) => t(pbpLibCountKey(s.groups, "libraryStatsGroupsOne", "libraryStatsGroups"), ...a), [String(s.groups)]),
    pbpLibSplitCount((...a) => t("libraryStatsRecent7", ...a), [String(s.added7)]),
  ];
  const found = rows.length, saved = _vocabRows.length;
  const full = [
    t("vocabResultCount",
      t(pbpLibCountKey(found, "vocabResultFoundOne", "vocabResultFound"), String(found)),
      t(pbpLibCountKey(saved, "vocabResultSavedOne", "vocabResultSaved"), String(saved)),
      _vocabOwnerLabel),
    t("libraryStatsRecent", String(s.added7), String(s.added30)),
  ].join(" \u00b7 ");
  pbpLibRenderCount(count, items, full);
}

function _pbpVocabApplyView(resetLimit) {
  if (resetLimit) _vocabRenderLimit = PBP_VOCAB_RENDER_BATCH;
  _vocabViewRows = pbpVocabFilterSort(_vocabRows,
    ($id("vocab-search") || {}).value || "",
    ($id("vocab-group-filter") || {}).value || "",
    ($id("vocab-sort") || {}).value || "latest",
    ($id("vocab-status-filter") || {}).value || "",
    ($id("vocab-language-filter") || {}).value || "");
  if (_vocabFrozenOrder) _vocabViewRows = pbpVocabApplyFrozenOrder(_vocabViewRows, _vocabFrozenOrder);
  // Nothing matches: the reading pane goes back to the cover instead of
  // keeping a word the filters have just ruled out (critique round 5). The
  // single-pane layout is left alone -- there the open word is the whole
  // screen and the search box is not on it.
  if (!_vocabViewRows.length && _vocabRows.length && _pbpVocabDetailWordId && !_pbpVocabNarrowMode()) {
    const pane = $id("vocab-detail-pane");
    const hadDetailFocus = !!(document.activeElement && pane && pane.contains(document.activeElement));
    _pbpVocabRenderDetail(null, false, true);
    const lost = typeof pbpIsVisibleFocusTarget === "function"
      ? !pbpIsVisibleFocusTarget(document.activeElement)
      : (!document.activeElement || document.activeElement === document.body);
    if (hadDetailFocus && lost) _pbpVocabFocusStable();
  }
  _pbpVocabRenderList();
  _pbpVocabRenderCover();
}

// The cover (spec §4.11): a display title, one stats sentence, one hint. The
// sentence waits for the first count (no flash of zeroes), says so when the
// read failed, names the account when there are no words, and points at the
// Dictionary column when signed out. Numbers are bolded by the sentinel split
// (library.js), never by building markup.
function _pbpVocabRenderCover() {
  const cover = $id("vocab-detail-empty");
  if (!cover) return;
  const title = cover.querySelector(".lib-cover-title");
  const lead = cover.querySelector(".lib-cover-lead");
  const hint = cover.querySelector(".lib-cover-hint");
  if (title) title.textContent = t("libraryVocabCoverTitle");
  if (!lead || !hint) return;
  lead.replaceChildren();
  hint.hidden = true;
  const pane = $id("vocab-list-pane");
  if (pane && pane.classList.contains("vocab-signed-out")) { lead.textContent = t("libraryLookupSignedOutHint"); return; }
  if (cover.dataset.loadFailed === "true") { lead.textContent = t("vocabLoadFailed"); return; }
  if (!String(_vocabCurrentOwner || "").startsWith("acct_")) return;
  if (!_vocabRows.length) { lead.textContent = t("dictVocabEmpty", _vocabOwnerLabel); return; }
  hint.hidden = false;
  if (typeof pbpLibSplitCount !== "function" || typeof pbpLibFillCount !== "function" || typeof pbpLibCountKey !== "function") return;
  const s = pbpVocabStats(_vocabRows, Date.now());
  const day = typeof pbpLibFormatDay === "function" ? pbpLibFormatDay(s.latestCreatedAt) : "";
  // Rows that carry no creation time (older imports) have no "last added"
  // day: the sentence ends after the counts instead of "on ." with nothing.
  // The word and language counts are phrases picked by their own number
  // ("1 word", "in 4 languages"); the learning / known counts carry no noun.
  const counts = [String(s.total), String(s.learning), String(s.known), String(s.languages)];
  const sentence = (total, learning, known, langs, date) => {
    const args = [
      t(pbpLibCountKey(s.total, "libraryCountWordsOne", "libraryCountWords"), total), learning, known,
      t(pbpLibCountKey(s.languages, "libraryCountLanguagesOne", "libraryCountLanguages"), langs),
    ];
    return day ? t("libraryVocabCoverLead", ...args, date) : t("libraryVocabCoverLeadNoDate", ...args);
  };
  const parts = pbpLibSplitCount(sentence, day ? [...counts, day] : counts);
  pbpLibFillCount(lead, parts, (index) => (index >= 0 && index < 4 ? "b" : null));
}

function _pbpVocabCoverLoadFailed() {
  const cover = $id("vocab-detail-empty");
  if (cover) cover.dataset.loadFailed = "true";
  _pbpVocabRenderCover();
}

function _pbpVocabSetAccountState(owner) {
  const signedOut = !String(owner || "").startsWith("acct_");
  const pane = $id("vocab-list-pane");
  const empty = $id("vocab-no-account");
  if (pane) pane.classList.toggle("vocab-signed-out", signedOut);
  if (empty) empty.hidden = !signedOut;
  // spec §7.6: a different owner starts the page over. A word was open ->
  // every account-change path renders the cover first, which already reset
  // the column; on the cover nothing renders, so reset it here. The filters go
  // back to their defaults and the list returns to its top.
  if (owner !== _pbpVocabRefOwner) {
    _pbpVocabRefOwner = owner;
    if (_pbpVocabDetailWordId === null) _pbpVocabResetRef(null);
    const status = $id("vocab-status-filter");
    if (status) status.value = "";
    const group = $id("vocab-group-filter");
    if (group) { group.value = ""; window.pbpListboxSync?.(group); }
    _pbpVocabRefreshLanguageOptions(false);
    _pbpVocabResetListScroll();
  }
  _pbpVocabRenderCover();
}

function _pbpVocabClearVisibleState() {
  _vocabRows = [];
  _vocabViewRows = [];
  _vocabOwnerLabel = "";
  _vocabCurrentOwner = null;
  _pbpVocabThawOrder();
  const pane = $id("vocab-list-pane");
  if (pane) pane.classList.remove("vocab-signed-out");
  const noAccount = $id("vocab-no-account");
  if (noAccount) noAccount.hidden = true;
  _pbpVocabClearSelection();
  const list = $id("vocab-list");
  if (list) list.replaceChildren();
  _pbpVocabSetLoading(true);
  // (The batch bar is class-driven, not hidden-attribute driven; its
  // .selecting class clears via _pbpVocabSyncSelectionUi right below.)
  for (const id of ["vocab-empty", "vocab-no-results", "vocab-load-more"]) {
    const el = $id(id); if (el) el.hidden = true;
  }
  _pbpVocabRefreshGroupOptions(false);
  _pbpVocabRefreshLanguageOptions(false);
  _pbpVocabRenderStats();
  _pbpVocabSyncSelectionUi();
  const cover = $id("vocab-detail-empty");
  if (cover) delete cover.dataset.loadFailed;
  _pbpVocabRenderCover();
}

// Which control in the REBUILT pane inherits the focus the rebuild is about
// to destroy, in preference order. Class-based, because every node in the pane
// is replaced: the status toggle keeps its slot in the manage row while its
// label flips, the group stepper's input is rebuilt with the draft
// name already carried into it, and Save is hidden again the moment the note
// it committed matches the store -- so the field it belongs to is the honest
// landing spot. A removed group chip has no counterpart at all; the input on
// its own row is the nearest thing the user was working in.
function _pbpVocabDetailFocusTargets(el) {
  if (!el) return [];
  if (el.closest(".vocab-lemma-control")) return [".vocab-lemma-input"];
  if (el.classList.contains("vocab-note-save")) return [".vocab-note-save", ".vocab-note-input"];
  if (el.classList.contains("vocab-note-more")) return [".vocab-note-more", ".vocab-note-input"];
  if (el.closest(".vocab-note-edit")) return [".vocab-note-input"];
  if (el.closest(".vocab-group-unit") || el.classList.contains("chip-remove")) return [".vocab-group-unit input", ".vocab-edit-groups"];
  if (el.classList.contains("vocab-edit-groups")) return [".vocab-edit-groups"];
  if (el.classList.contains("vocab-detail-delete")) return [".vocab-detail-delete"];
  if (el.classList.contains("vocab-detail-status")) return [".vocab-detail-status"];
  return [];
}

// Detail pane follows the data: re-render the shown word from the freshly
// read rows, or reset to the empty state when it is gone. Shared by the
// mutation reload and by renderVocabPanel -- a view re-entry that dropped
// this left the pane showing a word the list no longer has.
//
// Unsaved text survives the rebuild. A mutation on a SIBLING row (or another
// tab's write) rebuilds this pane too, and half-typed note / group-name text
// is the user's, not the store's. The save button's visibility is derived
// rather than snapshotted: "the text differs from the stored note" is
// precisely what it means, and deriving it stays honest after a note save
// (where the restored text now equals the stored one).
function _pbpVocabReconcileDetail() {
  if (!_pbpVocabDetailWordId) return;
  const detail = $id("vocab-detail");
  const tail = $id("vocab-detail-tail");
  if (!detail || !tail) return;
  // The rebuild replaces BOTH #vocab-detail and the tail (Save and the delete
  // live there now), so "in the pane" and "find the counterpart" span both.
  const inPane = (el) => !!el && (detail.contains(el) || tail.contains(el));
  const find = (sel) => detail.querySelector(sel) || tail.querySelector(sel);
  // Focus is user context too, and the one piece this reconcile used to drop.
  // The button the mutation was fired from is inside the subtree the rebuild
  // below replaces, so Chrome lands on <body> -- and below 860px the list is
  // off the page, which makes the way back a full Tab walk from the header.
  // Every list-side mutation in this file already restores focus (see
  // _pbpVocabFocusStable's callers); the detail pane's four were the gap.
  const wasFocused = document.activeElement;
  const hadPaneFocus = inPane(wasFocused);
  const focusTargets = hadPaneFocus
    ? _pbpVocabDetailFocusTargets(wasFocused) : [];
  const liveNote = detail.querySelector(".vocab-note-input");
  const liveGroup = detail.querySelector(".vocab-group-unit input");
  const draftNote = liveNote ? liveNote.value : null;
  const draftGroup = liveGroup ? liveGroup.value : "";
  const liveLemma = detail.querySelector(".vocab-lemma-input");
  const draftLemma = liveLemma && pbpDictNormalizeTerm(liveLemma.value) !== pbpDictNormalizeTerm(liveLemma.defaultValue)
    ? liveLemma.value : null;
  // The group editor is the user's open tool, not store state: a mutation
  // fired from inside it (a chip's x, + / -) hands it back open.
  const editorOpen = !!detail.querySelector("#vocab-group-editor:not([hidden])");
  // The owner's FULL row set, not the filtered view: the detail pane is not
  // inside the filter's scope. With the list filtered to "learning", marking
  // the open word as known drops it out of _vocabViewRows, and reading the
  // word from there reset the pane the button was clicked in.
  const fresh = _vocabRows.find((row) => row.id === _pbpVocabDetailWordId);
  _pbpVocabRenderDetail(fresh || null, false, true);
  if (!fresh) {
    const hadClosedPaneFocus = hadPaneFocus || !!($id("vocab-detail-pane")?.contains(wasFocused));
    const isFocusLost = () => (typeof pbpIsVisibleFocusTarget === "function"
      ? !pbpIsVisibleFocusTarget(document.activeElement)
      : (!document.activeElement || document.activeElement === document.body));
    if (hadClosedPaneFocus && isFocusLost()) {
      const head = document.querySelector('#vocab-list .vocab-card .notes-card-head[tabindex="0"], #vocab-list .vocab-card .notes-card-head');
      if (head && head.getClientRects().length) {
        try { head.focus({ preventScroll: true }); } catch (_) { /* swallow-ok: fallback for environments rejecting focus options */ head.focus(); }
      }
      if (isFocusLost()) _pbpVocabFocusStable();
    }
    return;
  }
  // No-op when the fresh row is outside the current view (filtered out, or
  // past the load-more depth) -- the pane still reads it, the list just has
  // no row to mark.
  _pbpVocabMarkCurrentRow(fresh.id);
  if (editorOpen) _pbpVocabToggleGroupEditor(true, false);
  const note = detail.querySelector(".vocab-note-input");
  if (note && draftNote !== null && draftNote !== note.value) {
    note.value = draftNote;
    const save = tail.querySelector(".vocab-note-save");
    if (save) save.hidden = false;
  }
  const group = detail.querySelector(".vocab-group-unit input");
  if (group && draftGroup) group.value = draftGroup;
  const lemma = detail.querySelector(".vocab-lemma-input");
  if (lemma && draftLemma !== null) {
    lemma.value = draftLemma;
    lemma.dispatchEvent(new Event("input"));
  }
  // Only when the rebuild actually dropped it: these paths await an owner read
  // and a full IDB re-read, and the user may well have clicked into the note
  // box and started typing meanwhile -- taking that focus away would be worse
  // than the bug. A counterpart that exists but is hidden (Save, once the note
  // is committed) is no landing spot either, so
  // fall through to the next one and finally to the same two fallbacks the
  // list-side mutations use.
  if (!focusTargets.length) return;
  if (document.activeElement && document.activeElement !== document.body) return;
  const next = focusTargets.map(find).find((el) => el && !el.hidden && el.getClientRects().length);
  if (next) {
    try { next.focus({ preventScroll: true }); } catch (_) { /* swallow-ok: fallback for environments rejecting focus options */ next.focus(); }
  } else if (_pbpVocabNarrowMode()) {
    _pbpVocabFocusNarrowBack();
  } else {
    _pbpVocabFocusStable();
  }
}

// `broadcast` defaults to true because every other caller of this function IS a
// mutation. _pbpVocabSoftReload passes false: it re-reads on visibilitychange
// and view re-entry, where nothing changed under the user, and the service
// worker's twin (background.js pbpBroadcastVocabSynced) likewise only fires on
// `ok && changed`. Broadcasting there made every alt-tab back to this page run
// _echoRestart in every open reader -- _echoClearAll wipes the painted ranges
// and the idle rescan repaints them up to a second later, so the dotted
// underlines blink off and back on for a refresh that changed nothing.
async function _pbpVocabReloadAfterMutation(expectedOwner, requestedGen, broadcast = true) {
  const gen = Number.isInteger(requestedGen) ? requestedGen : ++_vocabRenderGen;
  if (gen !== _vocabRenderGen) return false;
  _pbpVocabSetLoading(true);
  try {
    const rows = await pbpVocabAll(expectedOwner);
    // Let a running card-exit fold finish before the rebuild (no-op unless a
    // delete just marked cards). Sits BEFORE the owner read and the gen/owner
    // guards: the owner must be re-read AFTER the last await, or an account
    // switch during the fold window would sail past a stale comparison.
    await _pbpVocabExitSettle();
    const ownerNow = await pbpVocabCurrentOwner();
    // A newer mutation, view activation or account-change render owns every
    // visible field now. The old snapshot may still be useful to its caller
    // as completion, but it must not write rows/loading/selection/status.
    if (gen !== _vocabRenderGen) return false;
    if (ownerNow !== expectedOwner) {
      _pbpVocabClearVisibleState();
      // I1: the list clear above leaves a stale word from the PREVIOUS owner
      // sitting in the detail pane -- at <860px that stale detail is the
      // only thing on screen, an owner-isolation breach.
      _pbpVocabRenderDetail(null, false, true);
      renderVocabPanel();
      return false;
    }
    _vocabRows = rows;
    // A read that lands clears an earlier failure's cover sentence (the
    // soft-reload failure path marks it; this path never runs the full clear).
    const cover = $id("vocab-detail-empty");
    if (cover) delete cover.dataset.loadFailed;
    _vocabOwnerLabel = pbpVocabOwnerLabel(expectedOwner);
    _vocabCurrentOwner = expectedOwner;
    _pbpVocabClearSelection();
    _pbpVocabRefreshGroupOptions(true);
    _pbpVocabRefreshLanguageOptions(true);
    _pbpVocabSetLoading(false);
    // Keep the render depth: a mutation is not a reason to throw away the
    // pages a user loaded with "Load more" (the row cap still clamps to the
    // fresh row count). Non-append render, so _pbpVocabRenderList re-marks
    // aria-current across the whole restored depth.
    _pbpVocabApplyView(false);
    _pbpVocabReconcileDetail();
    // Vocabulary lives in IndexedDB, so there is no storage.onChanged for an
    // open reader to hear: a word deleted or marked known here would keep its
    // dotted underline in md-preview until that tab is reloaded. Same message
    // shape the service worker's Drive pull sends (background.js
    // pbpBroadcastVocabSynced) and md-vocab-echo.js already listens for --
    // it re-checks message.owner, and the sender never receives its own
    // message, so this page keeps refreshing through the reload above.
    if (broadcast) {
      try {
        const pending = chrome.runtime.sendMessage({ type: "PBP_VOCAB_SYNCED", owner: expectedOwner });
        if (pending && typeof pending.catch === "function") pending.catch(() => { /* swallow-ok: no receiving listener when SW or peer tabs are closed */ });
      } catch (_) { /* swallow-ok: synchronous sendMessage throw when extension runtime is unavailable */ }
    }
    return true;
  } catch (e) {
    console.warn("[library-vocab] reload after mutation failed:", e?.name);
    if (typeof pbpRecordDiagError === "function") pbpRecordDiagError({ surface: "library", op: "vocab_reload", code: "idb", errorName: e?.name });
    if (gen !== _vocabRenderGen) return false;
    _pbpVocabClearVisibleState();
    _pbpVocabRenderDetail(null, false, true); // I1: the clear never touched the detail pane
    _pbpVocabSetLoading(false);
    return false;
  }
}

// Re-reads the vocabulary for the current personal library on every
// activation of the Vocabulary view (rescans every time, no "already inited"
// guard -- same convention renderNotesPanel uses). _vocabRenderGen guards a
// slow fetch that's still in flight when the account changes again (or the
// user leaves and re-enters the view) from clobbering a newer render.
let _vocabAuthFlags = null;
function _pbpVocabRefreshAuthFlags() {
  if (typeof chrome === "undefined" || !chrome.storage?.sync || typeof pbpReadSecretSyncState !== "function") return;
  const rev = _vocabRenderGen;
  pbpReadSecretSyncState({ persistInferredState: false }).then((flags) => {
    if (rev === _vocabRenderGen && flags) _vocabAuthFlags = flags;
  }).catch(() => { /* swallow-ok: null _vocabAuthFlags falls back to conservative both-area invalidation */ });
}
_pbpVocabRefreshAuthFlags();

async function renderVocabPanel() {
  if (!$id("vocab-list")) return;
  const gen = ++_vocabRenderGen;
  _pbpVocabRefreshAuthFlags();
  const previousOwner = _vocabCurrentOwner;
  const previousLanguage = ($id("vocab-language-filter") || {}).value || "";
  // Clear first, before any await: an account-change render must never leave
  // the previous owner's rows, selection, or derived group names visible.
  _pbpVocabClearVisibleState();
  let rows;
  let owner;
  try {
    owner = await pbpVocabCurrentOwner();
    if (!String(owner || "").startsWith("acct_")) {
      if (gen === _vocabRenderGen) {
        _pbpVocabRenderDetail(null);
        _pbpVocabSetAccountState(owner);
        _vocabCurrentOwner = owner;
        _pbpVocabSetLoading(false);
      }
      return;
    }
    rows = await pbpVocabAll(owner);
    if (await pbpVocabCurrentOwner() !== owner) {
      // Same owner-isolation reset as every other account-change path (I1):
      // the previous owner's word must not stay in the detail pane while the
      // re-read runs -- at <860px that pane is the whole screen.
      if (gen === _vocabRenderGen) {
        _pbpVocabRenderDetail(null);
        renderVocabPanel();
      }
      return;
    }
  } catch (e) {
    console.warn("[library-vocab] render read failed:", e?.name);
    if (typeof pbpRecordDiagError === "function") pbpRecordDiagError({ surface: "library", op: "vocab_render", code: "idb", errorName: e?.name });
    // Fail-closed: a rerender triggered by an account switch that then fails
    // to read must NOT leave the previous account's rows on screen (isolation
    // invariant) -- clear the list and say the read failed.
    if (gen === _vocabRenderGen) {
      _pbpVocabClearVisibleState();
      _pbpVocabRenderDetail(null); // I1: the clear never touched the detail pane
      _pbpVocabSetLoading(false);
      _pbpVocabFlashStatus(false, t("vocabLoadFailed"));
      _pbpVocabCoverLoadFailed();
    }
    return;
  }
  if (gen !== _vocabRenderGen) return;
  _vocabRows = rows;
  _vocabOwnerLabel = pbpVocabOwnerLabel(owner);
  _vocabCurrentOwner = owner;
  _pbpVocabSetAccountState(owner);
  _pbpVocabSetLoading(false);
  _pbpVocabRefreshGroupOptions(false);
  _pbpVocabRefreshLanguageOptions(true, owner === previousOwner ? previousLanguage : "");
  _pbpVocabApplyView(true);
  // Same reconcile the mutation reload does: re-entering the view (or any
  // other full re-read) must not leave a word in the detail pane that the
  // freshly read list no longer contains.
  _pbpVocabReconcileDetail();
}

// I3: a visibilitychange-triggered re-fire of pbp-lib-view on a vocab view
// that's ALREADY showing must not blow away in-progress selection or
// load-more depth just because the tab regained focus -- only a real account
// switch justifies the full clear. Called by the pbp-lib-view listener below
// when it recognizes the event as a freshness re-fire rather than a first-
// show/view-switch.
async function _pbpVocabSoftReload() {
  const gen = ++_vocabRenderGen;
  let owner;
  try {
    owner = await pbpVocabCurrentOwner();
  } catch (err) {
    console.warn("vocab soft reload owner read failed:", err.name, err.message);
    // Fail-closed, same shape as renderVocabPanel's own catch: an owner read
    // that throws here is exactly as untrustworthy as one that throws there,
    // so it gets the identical clear + detail-reset (I1) + flash treatment
    // rather than leaving a possibly-stale account's rows on screen.
    if (gen === _vocabRenderGen) {
      _pbpVocabClearVisibleState();
      _pbpVocabRenderDetail(null);
      _pbpVocabSetLoading(false);
      _pbpVocabFlashStatus(false, t("vocabLoadFailed"));
      _pbpVocabCoverLoadFailed();
    }
    return;
  }
  if (gen !== _vocabRenderGen) return;
  if (!String(owner || "").startsWith("acct_")) {
    _pbpVocabClearVisibleState();
    _pbpVocabRenderDetail(null);
    _pbpVocabSetAccountState(owner);
    _vocabCurrentOwner = owner;
    _pbpVocabSetLoading(false);
    return;
  }
  if (owner !== _vocabCurrentOwner) {
    // The account actually moved between the last commit and this re-fire --
    // this is exactly the account-switch case, so reuse its exact path
    // (full clear, including I1's detail reset) rather than a second,
    // subtly different one.
    _pbpVocabClearVisibleState();
    _pbpVocabRenderDetail(null);
    renderVocabPanel();
    return;
  }
  // _pbpVocabReloadAfterMutation unconditionally clears the selection --
  // correct for its usual callers, a mutation just happened, but nothing
  // changed under the user here. Snapshot and restore it around the call.
  // (Render depth needs no snapshot: the reload preserves _vocabRenderLimit.)
  const savedSelection = new Set(_vocabSelected);
  const savedAnchor = _vocabLastSelectedId;
  // broadcast:false -- see the parameter's comment. Nothing changed here.
  const reloaded = await _pbpVocabReloadAfterMutation(owner, gen, false);
  if (gen !== _vocabRenderGen) return;
  if (!reloaded) {
    // The read failed and the reload already cleared, fail-closed. Rendering
    // the now-empty list here would paint "no saved words yet" over a read
    // failure -- indistinguishable from actually losing every word. Say the
    // read failed instead and leave #vocab-empty hidden.
    _pbpVocabFlashStatus(false, t("vocabLoadFailed"));
    _pbpVocabCoverLoadFailed();
    return;
  }
  _vocabSelected = savedSelection;
  _vocabLastSelectedId = savedAnchor;
  // Rebuild to the restored depth. _pbpVocabBuildRow reads _vocabSelected at
  // build time, and the trailing _pbpVocabSyncSelectionUi() call inside
  // _pbpVocabRenderList prunes any restored id that no longer exists in the
  // fresh _vocabViewRows (e.g. deleted from another tab while this one was
  // hidden) -- the same machinery every other render pass already relies on,
  // just fed the pre-reload snapshot instead of an empty set.
  _pbpVocabRenderList();
}

function _pbpVocabSetBatchBusy(busy) {
  _vocabBatchBusy = !!busy;
  _pbpVocabSyncSelectionUi();
}

function _pbpVocabBatchDeleteSelected() {
  const button = $id("vocab-batch-delete");
  if (!button || button.disabled || _vocabBatchBusy || !_vocabSelected.size) return;
  const ids = [..._vocabSelected];
  showConfirmPopover(button, {
    msg: t("vocabBatchDeleteConfirm", String(ids.length)),
    detail: pbpLibDeleteDetail("libraryDeleteVocabBatchDetail"),
    yesText: t("delete"),
    noText: t("cancel"),
    onConfirm: async () => {
      if (_vocabBatchBusy) return;
      if (!pbpVocabSelectionSnapshotValid(ids, _vocabSelected, _vocabViewRows)) {
        _pbpVocabFlashStatus(false, t("vocabSelectionChanged"));
        _pbpVocabFocusStable();
        return;
      }
      // Busy (delete disabled) from here, through the restore point wait.
      _pbpVocabSetBatchBusy(true);
      let gen = _vocabRenderGen;
      let owner = null;
      try {
        // A restore point of the library as it is before this delete (restore-
        // points.js). Bounded and never rejects, so it cannot block the delete.
        await pbpLibRestorePointBeforeDelete();
        gen = ++_vocabRenderGen;
        owner = await pbpVocabCurrentOwner();
        const ok = await pbpVocabBatchDelete(ids, owner);
        if (ok) {
          // One simultaneous fold for the whole batch -- a per-card stagger
          // at 20 selections would blow far past the motion budget.
          const idSet = new Set(ids);
          _pbpVocabMarkExit([...document.querySelectorAll("#vocab-list > .notes-card")]
            .filter((el) => idSet.has(el.dataset.vocabId)));
        }
        const refreshed = await _pbpVocabReloadAfterMutation(owner, gen);
        if (gen !== _vocabRenderGen) return;
        _pbpVocabFocusStable();
        if (!ok) {
          _pbpVocabFlashStatus(false, t("vocabBatchFailed"));
          return;
        }
        if (!refreshed) {
          _pbpVocabFlashStatus(false, t("vocabRefreshFailed"));
          return;
        }
        _pbpVocabFlashStatus(true, t("vocabBatchDeleted", String(ids.length)));
      } catch (e) {
        console.warn("[library-vocab] batch delete failed:", e?.name);
        if (typeof pbpRecordDiagError === "function") pbpRecordDiagError({ surface: "library", op: "vocab_batch_delete", code: "failed", errorName: e?.name });
        if (owner) await _pbpVocabReloadAfterMutation(owner, gen);
        else if (gen === _vocabRenderGen) {
          _pbpVocabClearVisibleState();
          _pbpVocabSetLoading(false);
        }
        if (gen === _vocabRenderGen) {
          _pbpVocabFocusStable();
          _pbpVocabFlashStatus(false, t("vocabBatchFailed"));
        }
      } finally {
        _pbpVocabSetBatchBusy(false);
      }
    }
  });
}

// Add and remove share every line except the store call and the two words that
// differ in the report, so they share the function. `adding` also decides how
// the count is derived: adding touches the whole selection, removing only the
// part of it that actually carries the group -- and that count must be read
// BEFORE the mutation, since the reload afterwards no longer shows it.
async function _pbpVocabApplyGroupChange(adding) {
  const input = $id("vocab-group-input");
  const button = $id(adding ? "vocab-add-group" : "vocab-remove-group");
  if (!input || !button || button.disabled || _vocabBatchBusy || !_vocabSelected.size) return;
  const group = pbpVocabNormalizeGroupName(input.value);
  if (!group) { _pbpVocabFlashStatus(false, t("vocabGroupRequired")); return; }
  const ids = [..._vocabSelected];
  const affected = adding ? ids.length : _pbpVocabSelectedInGroup(group);
  _pbpVocabSetBatchBusy(true);
  const gen = ++_vocabRenderGen;
  const restoreSelection = _pbpVocabHoldSelection(gen);
  const focusBack = () => _pbpVocabFocusBatch(button.id, "vocab-group-input");
  // Busy disables the whole batch row, so the landing waits for finally.
  let refocus = false;
  let owner = null;
  try {
    owner = await pbpVocabCurrentOwner();
    const ok = adding
      ? await pbpVocabBatchAddGroup(ids, owner, group)
      : await pbpVocabBatchRemoveGroup(ids, owner, group);
    const refreshed = await _pbpVocabReloadAfterMutation(owner, gen);
    restoreSelection();
    if (gen !== _vocabRenderGen) return;
    if (!ok) {
      refocus = true;
      _pbpVocabFlashStatus(false, t("vocabBatchFailed"));
      return;
    }
    if (!refreshed) {
      refocus = true;
      _pbpVocabFlashStatus(false, t("vocabRefreshFailed"));
      return;
    }
    // Clearing the name re-gates + and -; finally's busy sync redraws them
    // before focus lands.
    input.value = "";
    refocus = true;
    _pbpVocabFlashStatus(true, t(adding ? "vocabBatchGrouped" : "vocabBatchUngrouped", String(affected), group));
  } catch (e) {
    console.warn("[library-vocab] batch group edit failed:", e?.name);
    if (typeof pbpRecordDiagError === "function") pbpRecordDiagError({ surface: "library", op: "vocab_batch_group", code: "failed", errorName: e?.name });
    if (owner) { await _pbpVocabReloadAfterMutation(owner, gen); restoreSelection(); }
    else if (gen === _vocabRenderGen) {
      _pbpVocabClearVisibleState();
      _pbpVocabSetLoading(false);
    }
    if (gen === _vocabRenderGen) {
      refocus = true;
      _pbpVocabFlashStatus(false, t("vocabBatchFailed"));
    }
  } finally {
    _pbpVocabSetBatchBusy(false);
    if (refocus && gen === _vocabRenderGen) focusBack();
  }
}

// Batch status flip, same generation/owner/refresh discipline as the group
// mutations. No input field to validate: the selection is the whole argument.
async function _pbpVocabApplyStatusChange(known) {
  const button = $id(known ? "vocab-mark-known" : "vocab-mark-learning");
  if (!button || button.disabled || _vocabBatchBusy || !_vocabSelected.size) return;
  const ids = [..._vocabSelected];
  _pbpVocabSetBatchBusy(true);
  const gen = ++_vocabRenderGen;
  const restoreSelection = _pbpVocabHoldSelection(gen);
  // The opposite button is the undo of this one, and the one left enabled
  // once every selected word has the new status.
  const focusBack = () => _pbpVocabFocusBatch(button.id, known ? "vocab-mark-learning" : "vocab-mark-known");
  // Busy disables the whole batch row, so the landing waits for finally.
  let refocus = false;
  let owner = null;
  try {
    owner = await pbpVocabCurrentOwner();
    const ok = await pbpVocabBatchSetStatus(ids, owner, known ? "known" : "new");
    const refreshed = await _pbpVocabReloadAfterMutation(owner, gen);
    restoreSelection();
    if (gen !== _vocabRenderGen) return;
    refocus = true;
    if (!ok) { _pbpVocabFlashStatus(false, t("vocabBatchFailed")); return; }
    if (!refreshed) { _pbpVocabFlashStatus(false, t("vocabRefreshFailed")); return; }
    const n = ids.length;
    _pbpVocabFlashStatus(true, t(known
      ? pbpLibCountKey(n, "vocabBatchKnownDoneOne", "vocabBatchKnownDone")
      : pbpLibCountKey(n, "vocabBatchLearningDoneOne", "vocabBatchLearningDone"), String(n)));
  } catch (e) {
    console.warn("[library-vocab] batch status edit failed:", e?.name);
    if (typeof pbpRecordDiagError === "function") pbpRecordDiagError({ surface: "library", op: "vocab_batch_status", code: "failed", errorName: e?.name });
    if (owner) { await _pbpVocabReloadAfterMutation(owner, gen); restoreSelection(); }
    else if (gen === _vocabRenderGen) {
      _pbpVocabClearVisibleState();
      _pbpVocabSetLoading(false);
    }
    if (gen === _vocabRenderGen) {
      refocus = true;
      _pbpVocabFlashStatus(false, t("vocabBatchFailed"));
    }
  } finally {
    _pbpVocabSetBatchBusy(false);
    if (refocus && gen === _vocabRenderGen) focusBack();
  }
}

// Filters and sort start the list again from its first row (library redesign
// §2.5 #1): the list region is the scroll container now. Only the five user
// inputs below call this -- never _pbpVocabApplyView itself, which the
// reload path (_pbpVocabSoftReload, a reconcile from another tab) also calls
// and which must keep the user's place.
function _pbpVocabResetListScroll() {
  const region = document.querySelector(".vocab-list-region");
  if (region) region.scrollTop = 0;
}

function _pbpVocabClearFilters() {
  const search = $id("vocab-search");if(search)search.value = "";
  for(const id of ["vocab-group-filter", "vocab-status-filter", "vocab-language-filter"]) {
    const control = $id(id);if(control){control.value="";window.pbpListboxSync?.(control);}
  }
  _pbpVocabRefreshLanguageOptions(true);
  _pbpVocabClearSelection();_pbpVocabThawOrder();_pbpVocabApplyView(true);_pbpVocabResetListScroll();
  if(search)search.focus({preventScroll:true});
}
$id("vocab-clear-filters")?.addEventListener("click", _pbpVocabClearFilters);

const _vocabSearch = $id("vocab-search");
if (_vocabSearch) _vocabSearch.addEventListener("input", () => {
  pbpLibQuietCount($id("vocab-count"));
  _pbpVocabClearSelection();
  _pbpVocabThawOrder();
  _pbpVocabApplyView(true);
  _pbpVocabResetListScroll();
});
for (const id of ["vocab-group-filter", "vocab-status-filter", "vocab-language-filter"]) {
  const control = $id(id);
  if (control) control.addEventListener("change", () => {
    if (id === "vocab-language-filter") _pbpVocabRefreshLanguageOptions(true);
    _pbpVocabClearSelection();
    _pbpVocabThawOrder();
    _pbpVocabApplyView(true);
    _pbpVocabResetListScroll();
  });
}
// The three status toggles proxy #vocab-status-filter: a click writes it and
// reuses the existing change pipeline. A second click on the pressed Learning
// / Known goes back to All; All's own target is "" so the same line serves it.
for (const chipId of ["vocab-stat-all", "vocab-stat-learning", "vocab-stat-known"]) {
  const chip = $id(chipId);
  if (chip) chip.addEventListener("click", () => {
    const filter = $id("vocab-status-filter");
    if (!filter) return;
    const target = chip.dataset.status;
    filter.value = filter.value === target ? "" : target;
    filter.dispatchEvent(new Event("change"));
  });
}
// The narrow-index door names the active language and group. Status toggles
// stay on the row itself. library.js owns the popover's open state.
function _pbpVocabSyncFilterNarrow() {
  const btn = $id("vocab-filter-narrow");
  if (!btn) return;
  const group = $id("vocab-group-filter");
  const value = (group || {}).value || "";
  const language = $id("vocab-language-filter");
  const languageLabel = language?.value ? language.selectedOptions[0]?.textContent : "";
  const label = btn.lastElementChild;
  if (label) label.textContent = [languageLabel, value || t("vocabAllGroups")].filter(Boolean).join(" \u00b7 ");
  if (value || language?.value) btn.dataset.filtered = "true";
  else delete btn.dataset.filtered;
}
// applyI18n rewrites the label span from its static data-i18n key on every
// language change; put the live reading back right after it.
document.addEventListener("pbp:i18n-applied", _pbpVocabSyncFilterNarrow);
document.addEventListener("DOMContentLoaded", () => _pbpVocabRefreshLanguageOptions(true), { once: true });
// Free-lookup toolbar: one-time wiring alongside the status toggles above (see
// _pbpVocabWireLookupBar's own comment -- no per-render rebuild, so no
// "already wired" guard is needed here either).
_pbpVocabWireLookupBar();
// The column's idle copy and the box's placeholder are written by JS (they
// depend on state), so they follow a language switch the way applyI18n's
// data-i18n attributes do.
document.addEventListener("pbp:i18n-applied", () => {
  _pbpVocabRefreshGroupOptions(true);
  _pbpVocabRefreshLanguageOptions(true);
  const host = $id("vocab-ref-result");
  if (host && host.dataset.refState === "free") _pbpVocabRenderRefIdle("free");
  else if (host && host.dataset.refState === "idle") _pbpVocabRenderRefIdle("word");
  _pbpVocabSyncLookupPlaceholder();
  _pbpVocabRenderCover();
  // The count row and the status toggles are JS-written too; without this a
  // cold load whose stored language differs from the localStorage mirror
  // kept them in the mirror's language.
  _pbpVocabRenderStats();
  _pbpVocabSyncLoadMore();
  // Written once and never again until this (critique round 4, 2026-10-20):
  // the lookup language names (filled at wiring) and the batch row's group
  // help (created on first use) kept the mirror's language -- "anglais" on a
  // Chinese page, a Chinese sentence under a German batch row.
  const langSel = $id("vocab-lookup-lang");
  if (langSel && typeof uiLangToBCP47 === "function") _pbpVocabFillLookupLangs(langSel, uiLangToBCP47());
  const groupHelp = $id("vocab-remove-group-help");
  if (groupHelp) groupHelp.textContent = t("vocabRemoveGroupNoMatch");
  // The rows (the Known chip, the empty sentence) and the open word are built
  // from t() as well. Only once a word list has landed: before that there is
  // nothing to re-word, and an empty render would read as "no words yet".
  const list = $id("vocab-list");
  if (list && String(_vocabCurrentOwner || "").startsWith("acct_") && list.getAttribute("aria-busy") !== "true") {
    const region = list.closest(".vocab-list-region");
    const scroll = region ? region.scrollTop : 0;
    const focusedId = document.activeElement?.closest?.("#vocab-list .vocab-card")?.dataset.vocabId || null;
    _pbpVocabRenderList();
    if (region) region.scrollTop = scroll;
    if (focusedId) _pbpVocabFocusRow(focusedId);
    _pbpVocabReconcileDetail();
  }
});
// Narrow-screen door to the lookup row. Below 860px the detail pane is
// display:none until `lib-narrow-detail` is on the body, so the list needs
// one control that flips into the pane and puts the caret where the user was
// heading. Nothing is looked up here -- it opens the tool, it does not run it.
function _pbpVocabOpenLookupPane() {
  document.body.classList.add("lib-narrow-detail");
  // The lookup row is in the reference column, under the word on one
  // column: show the column first (instant, spec §2.5 row 3).
  const ref = $id("vocab-ref");
  if (ref) ref.scrollIntoView({ block: "start" });
  const input = $id("vocab-lookup-input");
  if (!input) return;
  try { input.focus({ preventScroll: true }); } catch (_) { /* swallow-ok: fallback for environments rejecting focus options */ input.focus(); }
}
for (const id of ["vocab-lookup-narrow", "vocab-signed-out-lookup"]) {
  const button = $id(id);
  if (button) button.addEventListener("click", _pbpVocabOpenLookupPane);
}
// Sort only reorders the same visible set: keep the selection (desktop
// convention), reset the shift anchor -- a range from a pre-sort anchor
// would span an arbitrary interval in the new visual order.
const _vocabSortSelect = $id("vocab-sort");
if (_vocabSortSelect) _vocabSortSelect.addEventListener("change", () => {
  _vocabLastSelectedId = null;
  _pbpVocabThawOrder();
  _pbpVocabApplyView(true);
  _pbpVocabResetListScroll();
  _pbpVocabSyncSortFace();
});
// Sort menu button (spec §3.3, user ruling 2026-10-03): #vocab-sort stays the
// hidden state carrier; listbox.js draws it as a ghost trigger
// (data-listbox-face="ghost"). The trigger shows a short dimension word and a
// direction arrow -- down always descending, up always ascending -- read from
// the selected option's data-face-label / data-face-icon. The full option text
// is in the popover and, after the label, in the accessible name
// (aria-labelledby="vocab-sort-label vocab-sort-face", WCAG 2.5.3) and the
// title. Runs at parse time (browser-language t()), again from library.js
// after applyI18n, where t() is final, and on every later pbp:i18n-applied
// (the async manual-language refresh re-applies option text; listbox.js's own
// re-sync, registered earlier, would otherwise redraw the stale face words).
const PBP_VOCAB_SORT_FACE_KEYS = Object.freeze({ latest: "librarySortTime", oldest: "librarySortTime", az: "librarySortAlpha", za: "librarySortAlpha" });
function _pbpVocabSyncSortFace() {
  const select = $id("vocab-sort");
  if (!select) return;
  for (const option of select.options) {
    const key = PBP_VOCAB_SORT_FACE_KEYS[option.value];
    if (key) option.dataset.faceLabel = t(key);
  }
  const current = select.selectedOptions[0] || null;
  const short = current ? current.dataset.faceLabel || "" : "";
  const full = current ? (current.textContent || "").trim() : "";
  const name = t("librarySortFaceAria", short, full);
  const face = $id("vocab-sort-face");
  if (face) face.textContent = name;
  // listbox.js builds #vocab-sort-btn at DOMContentLoaded and never touches
  // its title; absent at parse time and on the test pages.
  const trigger = $id("vocab-sort-btn");
  if (trigger) trigger.title = name;
  // A programmatic data-face-label write fires nothing; redraw the trigger.
  window.pbpListboxSync?.(select);
}
_pbpVocabSyncSortFace();
document.addEventListener("pbp:i18n-applied", _pbpVocabSyncSortFace);
// Select all, from either row. The count row hides the moment a selection
// exists, taking a focused "Select all" with it -- hand focus to the batch
// row's Clear, the control that undoes what was just done.
function _pbpVocabSelectAllVisible() {
  _vocabSelected = pbpVocabSelectResults(_vocabSelected, _vocabViewRows, "all");
  _vocabLastSelectedId = null;
  _pbpVocabSyncSelectionUi();
  const clear = $id("vocab-clear-selection");
  if (clear && _vocabSelected.size) { try { clear.focus({ preventScroll: true }); } catch (_) { /* swallow-ok: fallback for environments rejecting focus options */ clear.focus(); } }
}
const _vocabClearBtn = $id("vocab-clear-selection");
// The batch row (with the button just pressed) hides the moment the
// selection empties: hand focus to the count row's Select all, which comes
// back in its place, instead of letting it fall to <body>.
function _pbpVocabFocusCountRowSelectAll() {
  const allBtn = $id("vocab-select-all");
  if (allBtn) { try { allBtn.focus({ preventScroll: true }); } catch (_) { /* swallow-ok: fallback for environments rejecting focus options */ allBtn.focus(); } }
}
if (_vocabClearBtn) _vocabClearBtn.addEventListener("click", () => {
  _pbpVocabClearSelection();
  _pbpVocabSyncSelectionUi();
  _pbpVocabFocusCountRowSelectAll();
});
// Escape drops the selection from where the reader is working with it -- a
// row or the batch row -- as it closes every other transient state on this
// page. Text fields keep their own Escape (a search box empties itself), and
// with nothing selected the key passes through. From the batch row, focus
// lands where Clear sends it; on a row it stays on the row.
// Delete (and Backspace, the Mac keyboard's delete) asks to delete: the
// selection when there is one -- from a row or the batch row, anchored on
// the batch row's delete -- otherwise the focused row's word, anchored on
// the row. Same confirmation as the buttons; nothing goes without it.
const _vocabListPaneEl = $id("vocab-list-pane");
if (_vocabListPaneEl) _vocabListPaneEl.addEventListener("keydown", (e) => {
  if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
  if ((e.key === "Delete" || e.key === "Backspace") &&
      !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
    const target = e.target instanceof Element ? e.target : null;
    if (!target || target.closest("input, textarea") || !target.closest("#vocab-list, #vocab-batch-toolbar")) return;
    if (_vocabSelected.size) { e.preventDefault(); _pbpVocabBatchDeleteSelected(); return; }
    const card = target.closest("#vocab-list .vocab-card");
    const w = card && _vocabViewRows.find((row) => row.id === card.dataset.vocabId);
    if (!w) return;
    e.preventDefault();
    _pbpVocabDeleteRow(w, card.querySelector(".notes-card-head"), _vocabCurrentOwner);
    return;
  }
  if (e.key !== "Escape" || !_vocabSelected.size) return;
  const el = e.target instanceof Element ? e.target : null;
  if (!el || !el.closest("#vocab-list, #vocab-batch-toolbar") || el.closest("input, textarea")) return;
  e.preventDefault();
  const fromBar = !!el.closest("#vocab-batch-toolbar");
  _pbpVocabClearSelection();
  _pbpVocabSyncSelectionUi();
  if (fromBar) _pbpVocabFocusCountRowSelectAll();
});
const _vocabSelectAll = $id("vocab-select-all");
if (_vocabSelectAll) _vocabSelectAll.addEventListener("click", _pbpVocabSelectAllVisible);
const _vocabBatchSelectAll = $id("vocab-batch-select-all");
if (_vocabBatchSelectAll) _vocabBatchSelectAll.addEventListener("click", _pbpVocabSelectAllVisible);
const _vocabInvert = $id("vocab-invert-selection");
if (_vocabInvert) _vocabInvert.addEventListener("click", () => {
  _vocabSelected = pbpVocabSelectResults(_vocabSelected, _vocabViewRows, "invert");
  _vocabLastSelectedId = null;
  _pbpVocabSyncSelectionUi();
  // Inverting "everything" empties the selection and hides this very button.
  if (!_vocabSelected.size) _pbpVocabFocusCountRowSelectAll();
});

// Export menu (count row). Whole-vocabulary exits from settings, where a
// reviewing learner already is: complete/legacy TSV, Send all to Anki and
// Send all supported words to Eudic (vocab-send.js, shared with options). They
// ALWAYS act on the current owner's whole vocabulary -- never the selection or
// the filtered view -- which is why they sit in the count row (the whole
// book) and not in the batch row (the selection). The deck, port and tokens
// stay in settings; the last item is the door there. Built per open, like the
// notes colour menu: listbox chrome, role=menu, roving tabindex.
function _pbpVocabCloseExportMenu(restoreFocus) {
  const session = _vocabExportSession;
  if (!session) return;
  _vocabExportSession = null;
  session.anchor.setAttribute("aria-expanded", "false");
  if (restoreFocus) {
    if (typeof pbpRestoreSurfaceFocus === "function") {
      pbpRestoreSurfaceFocus([session.anchor, $id("vocab-search"), document.querySelector('.lib-tab[aria-selected="true"]')], session.menu);
    } else if (session.anchor.isConnected) {
      try { session.anchor.focus({ preventScroll: true }); } catch (_) { /* swallow-ok: fallback for environments rejecting focus options */ session.anchor.focus(); }
    }
  }
  session.menu.remove();
}
// The send runs from the menu item's own click, with nothing awaited first:
// the Anki and Eudic paths open a permission prompt that needs that click's
// transient activation (vocab-send.js).
function _pbpVocabRunExport(kind) {
  const anchor = $id("vocab-export-open");
  if (_vocabExportBusy) return;
  _pbpVocabCloseExportMenu(true);
  const restoreAnchorAfterBusy = !!anchor && document.activeElement === anchor;
  const run = kind === "anki" ? pbpVocabSendToAnki : kind === "eudic" ? pbpVocabSendToEudic : pbpVocabExportTsv;
  const sending = kind === "anki" ? "dictAnkiSending" : kind === "eudic" ? "dictEudicSending" : "";
  _vocabExportBusy = true;
  if (anchor) { anchor.disabled = true; anchor.setAttribute("aria-busy", "true"); }
  const status = _pbpVocabStatusHost();
  if (sending && status) {
    clearTimeout(_vocabFlashTimer);
    status.classList.remove("ok", "bad");
    status.textContent = t(sending);
  }
  const options = { flash: _pbpVocabFlashStatus };
  if (kind === "tsv-complete" || kind === "tsv-legacy") options.format = kind === "tsv-complete" ? "complete" : "legacy";
  const done = run(options);
  Promise.resolve(done).catch((err) => {
    console.warn("vocab export failed:", err && err.name, err && err.message);
  }).finally(() => {
    _vocabExportBusy = false;
    if (anchor) { anchor.removeAttribute("aria-busy"); anchor.disabled = !_vocabRows.length; }
    const vocabViewActive = !$id("view-vocab")?.hidden;
    const ae = document.activeElement;
    if (restoreAnchorAfterBusy && vocabViewActive && (!ae || ae === document.body || ae === document.documentElement)) {
      if (typeof pbpRestoreSurfaceFocus === "function") {
        pbpRestoreSurfaceFocus([anchor, $id("vocab-search"), document.querySelector('.lib-tab[aria-selected="true"]')], null);
      } else if (anchor && !anchor.disabled && anchor.isConnected) {
        try { anchor.focus({ preventScroll: true }); } catch (_) { /* swallow-ok: fallback for environments rejecting focus options */ anchor.focus(); }
      }
    }
  });
}
function _pbpVocabExportItem(label, icon, onClick) {
  const item = document.createElement("button");
  item.type = "button";
  item.className = "listbox-opt vocab-export-choice";
  item.setAttribute("role", "menuitem");
  item.tabIndex = -1;
  setBtnIcon(item, icon, label);
  item.addEventListener("click", onClick);
  return item;
}
async function _pbpVocabOpenExportMenu(anchor) {
  if (_vocabExportSession?.anchor === anchor) { _pbpVocabCloseExportMenu(true); return; }
  _pbpVocabCloseExportMenu(false);
  if (_vocabExportBusy || anchor.disabled) return;
  const isAnchorVisible = () => (typeof pbpIsVisibleFocusTarget === "function"
    ? pbpIsVisibleFocusTarget(anchor)
    : (anchor.isConnected && !anchor.disabled && !anchor.closest("[hidden], [inert]")));
  const anchorVisibleAtOpen = isAnchorVisible();
  const focusAtOpen = document.activeElement;
  const openPopoversAtOpen = new Set(document.querySelectorAll("[popover]:popover-open"));
  const menu = document.createElement("div");
  menu.className = "listbox-pop vocab-export-menu";
  menu.setAttribute("popover", "auto");
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", t("vocabLearningSection"));
  const session = { anchor, menu };
  _vocabExportSession = session;
  anchor.setAttribute("aria-expanded", "true");
  menu.append(
    _pbpVocabExportItem(t("dictExportCompleteTsv"), "download", () => _pbpVocabRunExport("tsv-complete")),
    _pbpVocabExportItem(t("dictExportLegacyTsv"), "download", () => _pbpVocabRunExport("tsv-legacy")),
    _pbpVocabExportItem(t("dictAnkiSend"), "send", () => _pbpVocabRunExport("anki"))
  );
  // Eudic only when it has something to do (a token, and words in a language
  // it takes) -- the same rule the settings button follows. Read before the
  // menu shows, so the item never pops in under the pointer.
  let eudic = false;
  const pendingCtl = new AbortController();
  document.addEventListener("keydown", (e) => {
    if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape" && _vocabExportSession === session) {
      e.preventDefault();
      _pbpVocabCloseExportMenu(document.activeElement === anchor);
    }
  }, { capture: true, signal: pendingCtl.signal });
  document.addEventListener("pointerdown", (e) => {
    if (_vocabExportSession === session && !(e.target instanceof Node && anchor.contains(e.target))) {
      _pbpVocabCloseExportMenu(false);
    }
  }, { capture: true, signal: pendingCtl.signal });
  try {
    eudic = await pbpVocabEudicReady();
  } catch (e) {
    console.warn("[library-vocab] Eudic readiness check failed:", e?.name);
  } finally {
    pendingCtl.abort();
  }
  if (_vocabExportSession !== session) return;
  const viewHidden = !!$id("view-vocab")?.hidden;
  const anchorBecameHidden = !anchor.isConnected || anchor.disabled || viewHidden || (anchorVisibleAtOpen && !isAnchorVisible());
  const aeAfterWait = document.activeElement;
  const focusMovedAway = !!(aeAfterWait && aeAfterWait !== focusAtOpen && aeAfterWait !== anchor && aeAfterWait !== document.body && aeAfterWait !== document.documentElement);
  const otherPopoverOpened = [...document.querySelectorAll("[popover]:popover-open")].some((p) => !openPopoversAtOpen.has(p));
  if (_vocabExportBusy || anchorBecameHidden || focusMovedAway || otherPopoverOpened) {
    _pbpVocabCloseExportMenu(false);
    return;
  }
  if (eudic) menu.append(_pbpVocabExportItem(t("dictEudicSend"), "send", () => _pbpVocabRunExport("eudic")));
  const settings = document.createElement("a");
  settings.className = "listbox-opt vocab-export-choice";
  settings.setAttribute("role", "menuitem");
  settings.tabIndex = -1;
  settings.href = "options.html#vocab";
  settings.target = "_blank";
  settings.rel = "noopener";
  setBtnIcon(settings, "gear", t("libraryExportSettings"));
  settings.addEventListener("click", (e) => {
    _pbpVocabCloseExportMenu(false);
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    if (typeof pbpOpenExtensionTab !== "function") return;
    e.preventDefault();
    pbpOpenExtensionTab("options.html", "vocab");
  });
  menu.append(settings);
  menu.addEventListener("keydown", (e) => {
    if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape") { e.preventDefault(); _pbpVocabCloseExportMenu(true); return; }
    if (e.key === "Tab") { _pbpVocabCloseExportMenu(true); return; }
    const items = [...menu.querySelectorAll(".vocab-export-choice")];
    const i = items.indexOf(document.activeElement);
    let next;
    if (e.key === "ArrowDown") next = (i + 1) % items.length;
    else if (e.key === "ArrowUp") next = (i + items.length - 1) % items.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = items.length - 1;
    if (next !== undefined) {
      e.preventDefault();
      for (const item of items) item.tabIndex = -1;
      items[next].tabIndex = 0;
      items[next].focus({ preventScroll: true });
    }
  });
  menu.addEventListener("beforetoggle", (e) => {
    if (e.newState === "closed" && _vocabExportSession === session) {
      _pbpVocabCloseExportMenu(menu.contains(document.activeElement));
    }
  });
  document.body.append(menu);
  menu.showPopover();
  if (typeof pbpListboxPlace === "function") pbpListboxPlace(menu, anchor);
  const first = menu.querySelector(".vocab-export-choice");
  first.tabIndex = 0;
  first.focus({ preventScroll: true });
}
const _vocabExportOpen = $id("vocab-export-open");
if (_vocabExportOpen) {
  _vocabExportOpen.addEventListener("click", () => {
    _pbpVocabOpenExportMenu(_vocabExportOpen).catch((err) => {
      console.warn("vocab export menu failed:", err && err.name, err && err.message);
    });
  });
}
window.addEventListener("scroll", (e) => {
  if (_vocabExportSession && !_vocabExportSession.menu.contains(e.target)) {
    _pbpVocabCloseExportMenu(_vocabExportSession.menu.contains(document.activeElement));
  }
}, true);
window.addEventListener("resize", () => {
  if (_vocabExportSession) {
    _pbpVocabCloseExportMenu(_vocabExportSession.menu.contains(document.activeElement));
  }
});
const _vocabLoadMore = $id("vocab-load-more");
if (_vocabLoadMore) _vocabLoadMore.addEventListener("click", () => {
  const list = $id("vocab-list");
  const appendedAt = list ? list.children.length : 0;
  _vocabRenderLimit = Math.min(_vocabViewRows.length, _vocabRenderLimit + PBP_VOCAB_RENDER_BATCH);
  _pbpVocabRenderList(true);
  // The LAST click hides the button it came from (remaining hits zero), and
  // Chrome then drops focus on <body> -- with no skip link on this page the
  // way on is a full Tab walk from the header. Hand it to the first row this
  // click appended: that is where the user was heading, and the roving stop
  // has to move with it or the list would answer the next Tab from an older
  // row. preventScroll deliberately -- the viewport must stay where they were
  // reading. Nothing appended (a re-render raced this click) falls back to
  // the landing spot every other path in this file uses.
  if (!_vocabLoadMore.hidden) return;
  const appended = list && list.children[appendedAt];
  const head = appended ? appended.querySelector(".notes-card-head") : null;
  if (!head) { _pbpVocabFocusStable(); return; }
  _pbpVocabSetRowTabStop(head);
  try { head.focus({ preventScroll: true }); } catch (_) { /* swallow-ok: fallback for environments rejecting focus options */ head.focus(); }
});
// Grid navigation. Bound on the container, so it survives every row rebuild
// and stays scoped to the list: Home/End must not reach the toolbar's search
// fields, where they are the caret's own keys. ArrowUp/Down are
// preventDefault'd (they would otherwise scroll the page); in the two-pane
// layout the row they land on opens a beat later, in narrow mode opening a
// word stays a click or an unmodified Space.
const _vocabListEl = $id("vocab-list");
if (_vocabListEl) _vocabListEl.addEventListener("keydown", (e) => {
  if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
  // "/" (back to the search box) is a page-wide key since 2026-10-22:
  // library.js pbpLibOnPageKey, which this keydown bubbles up to.
  if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
  const card = e.target && typeof e.target.closest === "function" ? e.target.closest(".vocab-card") : null;
  if (!card) return;
  // K flips the row's word between known and learning without opening it
  // (2026-10-16), the keyboard twin of the detail's status button. Matched
  // by key or by the physical key, so it works on a Cyrillic layout too.
  if (e.key === "k" || e.key === "K" || e.code === "KeyK") {
    const w = _vocabViewRows.find((row) => row.id === card.dataset.vocabId);
    if (!w) return;
    e.preventDefault();
    _pbpVocabToggleKnownFromRow(w);
    return;
  }
  const heads = _pbpVocabRowHeads();
  const head = card.querySelector(".notes-card-head");
  const at = heads.indexOf(head);
  let next = null;
  if (e.key === "ArrowDown") next = heads[Math.min(at + 1, heads.length - 1)];
  else if (e.key === "ArrowUp") next = heads[Math.max(at - 1, 0)];
  else if (e.key === "Home") next = heads[0];
  else if (e.key === "End") next = heads[heads.length - 1];
  else return;
  e.preventDefault();
  if (!next) return;
  _pbpVocabSetRowTabStop(next);
  next.focus();
  _pbpVocabScheduleFollow(next);
});

// Arrow keys carry the detail along (2026-10-16 ruling): in the two-pane
// layout the row that took focus opens a beat later, so holding a key runs
// down the list without a render -- and a dictionary lookup -- per row
// passed. Narrow mode keeps Enter / Space: there opening a word replaces the
// list. Focus stays on the row; a row already open is left alone.
const PBP_VOCAB_FOLLOW_MS = 160;
let _vocabFollowTimer = 0;
function _pbpVocabScheduleFollow(head) {
  clearTimeout(_vocabFollowTimer);
  if (_pbpVocabNarrowMode()) return;
  _vocabFollowTimer = setTimeout(() => {
    if (document.activeElement !== head || !head.isConnected) return;
    const card = head.closest(".vocab-card");
    const w = card && _vocabViewRows.find((row) => row.id === card.dataset.vocabId);
    if (w && !card.hasAttribute("aria-current")) _pbpVocabActivateRow(w, card);
  }, PBP_VOCAB_FOLLOW_MS);
}

// Focus the row of one word after a reload rebuilt the list; false when the
// word is no longer in view (a status filter can hide a row K just flipped).
function _pbpVocabFocusRow(id) {
  const head = [...document.querySelectorAll("#vocab-list .vocab-card")]
    .find((card) => card.dataset.vocabId === id)?.querySelector(".notes-card-head");
  if (!head) return false;
  _pbpVocabSetRowTabStop(head);
  try { head.focus({ preventScroll: true }); } catch (_) { /* swallow-ok: fallback for environments rejecting focus options */ head.focus(); }
  return document.activeElement === head;
}

// K on a row: one word between known and learning, the batch row's status
// change for a single word. Focus comes back to the same row once the reload
// has rebuilt the list, or to the search box when the row left the view.
async function _pbpVocabToggleKnownFromRow(w) {
  if (_vocabBatchBusy) return;
  const known = String(w.status || "new") !== "known";
  const renderOwner = _vocabCurrentOwner;
  const gen = ++_vocabRenderGen;
  const restoreSelection = _pbpVocabHoldSelection(gen);
  let owner = null;
  try {
    owner = await pbpVocabCurrentOwner();
    if (_pbpVocabOwnerMoved(owner, renderOwner, gen)) return;
    const ok = await pbpVocabBatchSetStatus([w.id], owner, known ? "known" : "new");
    const refreshed = await _pbpVocabReloadAfterMutation(owner, gen);
    restoreSelection();
    if (gen !== _vocabRenderGen) return;
    if (!_pbpVocabFocusRow(w.id)) _pbpVocabFocusStable();
    if (!ok) _pbpVocabFlashStatus(false, t("vocabBatchFailed"));
    else if (!refreshed) _pbpVocabFlashStatus(false, t("vocabRefreshFailed"));
    else _pbpVocabAnnounce(t(known ? "vocabBatchKnownDoneOne" : "vocabBatchLearningDoneOne", "1"));
  } catch (err) {
    console.warn("vocab status toggle failed:", err && err.name, err && err.message);
    if (owner) { await _pbpVocabReloadAfterMutation(owner, gen); restoreSelection(); }
    if (gen === _vocabRenderGen) _pbpVocabFlashStatus(false, t("vocabBatchFailed"));
  }
}
const _vocabGroupInput = $id("vocab-group-input");
if (_vocabGroupInput) _vocabGroupInput.addEventListener("input", _pbpVocabSyncSelectionUi);
const _vocabAddGroup = $id("vocab-add-group");
if (_vocabAddGroup) _vocabAddGroup.addEventListener("click", () => _pbpVocabApplyGroupChange(true));
const _vocabRemoveGroup = $id("vocab-remove-group");
if (_vocabRemoveGroup) _vocabRemoveGroup.addEventListener("click", () => _pbpVocabApplyGroupChange(false));
const _vocabBatchDelete = $id("vocab-batch-delete");
if (_vocabBatchDelete) _vocabBatchDelete.addEventListener("click", _pbpVocabBatchDeleteSelected);
const _vocabMarkKnown = $id("vocab-mark-known");
if (_vocabMarkKnown) _vocabMarkKnown.addEventListener("click", () => _pbpVocabApplyStatusChange(true));
const _vocabMarkLearning = $id("vocab-mark-learning");
if (_vocabMarkLearning) _vocabMarkLearning.addEventListener("click", () => _pbpVocabApplyStatusChange(false));

// Mount. library.js dispatches this on the initial view, on every view
// switch, and when the tab becomes visible again -- words saved from the
// reader while this tab was hidden have to show up on return.
// _vocabViewShown (I3) distinguishes a real first-show/view-switch (library.js's
// click/hashchange/initial dispatch sites, which always go through
// _pbpLibApplyView and toggle the view DOM) from a pure freshness re-fire on
// an already-rendered vocab view (library.js's visibilitychange listener, the
// ONLY dispatch site that does not go through _pbpLibApplyView). The event
// itself carries no such flag, so this is inferred from our own state.
let _vocabViewShown = false;
document.addEventListener("pbp-lib-view", (e) => {
  if (e.detail.view !== "vocab") {
    _pbpVocabCloseExportMenu(false);
    if (typeof pbpDictStopSpeak === "function") pbpDictStopSpeak();
    _vocabViewShown = false;
    return;
  }
  if (_vocabViewShown) { _pbpVocabSoftReload(); return; }
  _vocabViewShown = true;
  renderVocabPanel();
});

// A Drive pull (service worker) and another library tab's mutation both
// write IndexedDB, which raises no storage event here -- this is how an open
// Vocabulary view hears about them. Soft reload only: it re-reads with
// broadcast:false and keeps selection and render depth, so hearing
// PBP_VOCAB_SYNCED never sends one back (two open library tabs would bounce
// it forever, and every open reader would _echoRestart on each bounce).
// Another account's message, another view, or a hidden tab reads nothing:
// pbp-lib-view's view re-entry / visibilitychange re-fire re-reads on the
// way back. Not async and never returns true -- there is no response, and
// returning true would hold the sender's channel open. Registered above the
// (hoisted) declaration so the wiring and the message type read together.
if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener(_pbpVocabOnSyncedMessage);
}
// A sync landing mid-edit must not rebuild the detail panel under the user:
// the rebuild writes drafts back (cursor jumps to the end) and detaches a
// composing textarea (un-committed IME text becomes literal Latin). While an
// editable control inside the detail area has focus, or a composition is
// active there, the soft reload is deferred and coalesced into one pending
// flag (no per-message listeners). Two persistent document listeners
// (focusout, compositionend) retry after the event settles; the retry
// re-checks "still editing" and then every gate again.
let _vocabSyncPending = false;
let _vocabComposing = false;
function _pbpVocabInDetail(el) {
  return !!(el && el.closest && el.closest("#vocab-detail, #vocab-detail-tail"));
}
function _pbpVocabEditingDetail() {
  const el = document.activeElement;
  const inDetail = _pbpVocabInDetail(el);
  // A composition lives in the focused control. One torn down without
  // compositionend (its control removed mid-IME) would otherwise defer every
  // later sync until reload, so focus outside the detail area ends it.
  if (_vocabComposing && !inDetail) _vocabComposing = false;
  if (_vocabComposing) return true;
  return inDetail && el.matches("input, textarea, select, [contenteditable]");
}
function _pbpVocabSyncedGatesOpen(owner) {
  return owner.startsWith("acct_") && owner === _vocabCurrentOwner &&
    _vocabViewShown && document.visibilityState === "visible";
}
function _pbpVocabFlushSynced() {
  if (!_vocabSyncPending || _pbpVocabEditingDetail()) return;
  _vocabSyncPending = false;
  if (!_pbpVocabSyncedGatesOpen(_vocabCurrentOwner || "")) return;
  _pbpVocabSoftReload().catch((err) => {
    console.warn("vocab sync soft reload failed:", err && err.name, err && err.message);
  });
}
document.addEventListener("compositionstart", (e) => {
  if (_pbpVocabInDetail(e.target)) _vocabComposing = true;
}, true);
document.addEventListener("compositionend", () => {
  _vocabComposing = false;
  if (_vocabSyncPending) setTimeout(_pbpVocabFlushSynced, 0);
}, true);
document.addEventListener("focusout", () => {
  if (_vocabSyncPending) setTimeout(_pbpVocabFlushSynced, 0);
}, true);
function _pbpVocabOnSyncedMessage(message) {
  if (!message || message.type !== "PBP_VOCAB_SYNCED") return;
  const owner = typeof message.owner === "string" ? message.owner : "";
  if (!_pbpVocabSyncedGatesOpen(owner)) return;
  if (_pbpVocabEditingDetail()) { _vocabSyncPending = true; return; }
  _pbpVocabSoftReload().catch((err) => {
    console.warn("vocab sync soft reload failed:", err && err.name, err && err.message);
  });
}

// Account switch (token rotation, or the sync/keys-routing toggles that
// change which area holds the effective token) invalidates every row
// currently shown -- clear first, then re-read for the new owner.
// renderVocabPanel's generation counter absorbs a rerun that lands after the
// user has already switched views. Unconditional, unlike the options page's
// active-tab check: this view keeps its rows in the DOM while Notes is on
// screen, so a hidden stale list is exactly what must not survive.
if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "sync" && area !== "local") return;
    let relevant;
    if (_vocabAuthFlags) {
      const mainArea = _vocabAuthFlags.optSyncEnabled ? "sync" : "local";
      relevant = [
        area === "local" ? changes.optSyncEnabled : null,
        area === mainArea ? changes.personalLibraryAccount : null,
        _vocabAuthFlags.optSyncEnabled && area === "sync" ? changes.syncApiKeys : null,
      ].filter(Boolean);
    } else {
      relevant = [changes.personalLibraryAccount, changes.optSyncEnabled, changes.syncApiKeys].filter(Boolean);
    }
    // An identical rewrite (settings saved with the same token, a toggle set
    // to the value it already had) names no new account. Tearing the whole
    // view down for it would drop selection, render depth and the open
    // detail for nothing.
    if (!relevant.length || relevant.every((change) => change.oldValue === change.newValue)) return;
    if (area === "local" && changes.optSyncEnabled) _vocabAuthFlags = null;
    const viewEl = $id("view-vocab");
    const hadFocus = !!(viewEl && !viewEl.hidden && document.activeElement && viewEl.contains(document.activeElement));
    _pbpVocabClearVisibleState();
    // I1: same owner-isolation gap as _pbpVocabReloadAfterMutation's
    // ownerNow-mismatch branch above -- the list clear never touched the
    // detail pane, so the previous owner's word stayed on screen.
    _pbpVocabRenderDetail(null);
    const lost = typeof pbpIsVisibleFocusTarget === "function"
      ? !pbpIsVisibleFocusTarget(document.activeElement)
      : (!document.activeElement || document.activeElement === document.body);
    if (hadFocus && lost) _pbpVocabFocusStable();
    renderVocabPanel();
  });
}
