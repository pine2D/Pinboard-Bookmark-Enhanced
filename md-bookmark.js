// Reader-owned save controls. No AI or source-tab access: the worker derives
// the frozen article and owner from this reader's persisted preview slot.
(function () {
  "use strict";
  let context = null;
  let generation = 0;
  let inflight = false;
  let retryAfterCheck = false;
  // A connection change that arrived while a request was in flight: look again once it ends.
  let recheckConnection = false;
  let deleting = false;
  let state = { known: false };
  let statusKey = "readerBookmarkChecking";
  let lastBarText = "";
  let editorStatusKey = "";
  // Placeholder values for each failure key whose copy names something (the
  // tag linkding could not store, an HTTP status), stored per key: the rail
  // and the editor can show different keys at once, and each paints its own.
  const failureArgs = new Map();
  const argsFor = key => failureArgs.get(key) || [];
  // Keys whose copy takes failureArgs.
  const ARG_KEYS = ["bookmarkErrTagTooLong", "bookmarkErrRemote"];
  // Every failure copy failureKey() has handed out paints the
  // editor status as an error.
  const failureKeys = new Set();
  const partialKeys = new Set(); // the self-hosted partial-save copies, also outcomes of a write
  const failureCopy = key => failureKeys.has(key);
  // Tags linkding could not store, with their copy's placeholders, until a
  // save stores them. A plain Save sends the popup draft's tags, which the
  // reader never shows, and a PostgreSQL create keeps the bookmark without
  // them: Save and Read Later reopen the editor on these tags instead of
  // reporting that tagless bookmark as saved. `stored` is what the server held
  // for the bookmark right after the failure ("" for none): tags stored there
  // since then, from the popup or linkding itself, retire the fix (edit()).
  let tagFix = null;
  let editor = null;
  let editorSource = null;
  let sharedExplicit = false;
  let sharingChoice = false;
  // The Description (with its line breaks) the editor opened with. Apply sends it only when
  // the user changed it: an untouched value keeps a stored multi-line value as
  // it is, and an unknown one (shown empty) stays for linkding to fill in.
  let shownSummary = "";
  // The bookmark the open editor was filled from: {version, shown}. version
  // (pbpBookmarkVersion) goes with Apply, so an edit is not saved over changes
  // made elsewhere since (user decision 2026-11-02); shown is what each field
  // held then, so a field the user left alone can take the newer value.
  let editorBase = null;
  let organization = null;
  // After a stop: what the server holds now in the fields the user also
  // edited (pbpBookmarkServerFieldNote sentences), shown after the stop's copy.
  let changedThere = "";
  const buttons = [];
  const text = (key, ...args) => typeof t === "function" ? t(key, ...args) : key;
  const id = name => document.getElementById("reader-bookmark-" + name);

  function label(node, key) {
    node.textContent = text(key);
    node.setAttribute("data-i18n", key);
  }

  function iconLabel(node, key, icon) {
    node.title = text(key);
    node.setAttribute("aria-label", text(key));
    node.setAttribute("data-i18n-title", key);
    node.setAttribute("data-i18n-aria", key);
    if (node.dataset.icon !== icon) {
      node.innerHTML = typeof PBP_ICONS !== "undefined" ? PBP_ICONS[icon] || "" : "";
      node.dataset.icon = icon;
    }
  }

  function bindEditorAction(btn, action, focusTarget) {
    btn.addEventListener("click", event => {
      event.preventDefault();
      window.pbpReaderBookmarkAction(action, focusTarget, true);
    });
  }

  function button(parent, name, key, action) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.id = "reader-bookmark-" + name;
    btn.className = "action-btn reader-bookmark-ic";
    iconLabel(btn, key, { save: "bookmarkPlus", later: "clock", edit: "pencil", archive: "archive", open: "extOpen" }[action]);
    if (action === "open") {
      btn.hidden = true;
      pbpBindBookmarkOpen(btn, active => pbpOpenBookmarkView(context?.bookmarkAccount, "detail", state.bookmark?.bookmarkId, active));
    } else bindEditorAction(btn, action);
    parent.appendChild(btn);
    buttons.push({ btn, action });
    return btn;
  }

  function paint() {
    const focused = buttons.find(({ btn }) => btn === document.activeElement)?.btn;
    for (const { btn, action } of buttons) {
      btn.disabled = !context?.bookmarkAccount;
      btn.setAttribute("aria-busy", String(inflight));
      if (action === "save") {
        const saved = Boolean(state.confirmed || (state.known && state.bookmarked));
        iconLabel(btn, saved ? (state.bookmark?.toread ? "readerBookmarkMarkRead" : "readerBookmarkSaved") : "readerBookmarkSave", saved ? "check" : "bookmarkPlus");
        btn.dataset.saved = String(saved);
        btn.setAttribute("aria-keyshortcuts", "s");
      } else if (action === "later") {
        iconLabel(btn, "readerBookmarkLater", "clock");
        btn.setAttribute("aria-pressed", String((state.confirmed || state.known && state.bookmarked) && state.bookmark?.toread === true));
        btn.setAttribute("aria-keyshortcuts", "l");
      } else if (action === "archive") {
        const saved = state.bookmark;
        btn.hidden = !(context?.bookmarkAccount && state.account === context.bookmarkAccount && state.known
          && state.bookmarked && saved?.bookmarkId && typeof saved.archived === "boolean" && !deleting);
        btn.disabled = btn.hidden;
        btn.ariaDisabled = inflight ? "true" : null;
        iconLabel(btn, saved?.archived ? "bookmarkUnarchive" : "bookmarkArchive", "archive");
        btn.setAttribute("aria-pressed", String(saved?.archived === true));
      } else if (action === "open") {
        btn.hidden = !(context?.bookmarkAccount && state.account === context.bookmarkAccount
          && !deleting && state.known && state.bookmarked && state.bookmark?.bookmarkId);
        btn.disabled = btn.hidden || inflight;
      } else if (action === "edit") btn.setAttribute("aria-keyshortcuts", "Shift+S");
    }
    // An account change or a remote deletion can retire the active action.
    // Prefer the same row, then the article when the connection is gone.
    if (focused && (focused.hidden || focused.disabled)) {
      pbpRestoreSurfaceFocus([id(focused.id.includes("-footer-") ? "footer-save" : "save"),
        document.getElementById("rendered-view")]);
    }
    const meta = id("meta");
    if (meta) {
      const saved = Boolean(state.known && state.bookmarked && state.bookmark);
      const service = typeof pbpBookmarkAccountService === "function" ? pbpBookmarkAccountService(context?.bookmarkAccount) : "pinboard";
      // Karakeep bookmarks are always private and linkding ones are private
      // unless shared, so the padlock carries meaning only on Pinboard.
      const isPrivate = saved && service === "pinboard" && state.bookmark?.private === true;
      const names = saved
        ? (Array.isArray(state.bookmark?.tagNames) ? state.bookmark.tagNames.filter(Boolean) : String(state.bookmark?.tags || "").trim().split(/\s+/).filter(Boolean))
        : [];
      if (!saved || (!isPrivate && !names.length)) {
        meta.hidden = true;
        meta.replaceChildren();
        meta.removeAttribute("title");
        meta.removeAttribute("aria-label");
      } else {
        meta.hidden = false;
        meta.disabled = !context?.bookmarkAccount;
        meta.setAttribute("aria-busy", String(inflight));
        meta.replaceChildren();
        if (isPrivate) {
          const lock = document.createElement("span");
          lock.className = "bb-lock";
          lock.setAttribute("aria-hidden", "true");
          lock.innerHTML = typeof PBP_ICONS !== "undefined" ? PBP_ICONS.lock || "" : "";
          meta.appendChild(lock);
        }
        const tagsEl = document.createElement("span");
        tagsEl.className = "bb-tags";
        tagsEl.textContent = names.length
          ? names.slice(0, 3).join(" · ") + (names.length > 3 ? " +" + (names.length - 3) : "")
          : text("mdBookmarkedPrivate");
        meta.appendChild(tagsEl);
        const fullSummary = [
          ...(isPrivate ? [text("mdBookmarkedPrivate")] : []),
          ...(names.length ? [names.join(" ")] : []),
        ].join(" · ");
        meta.title = fullSummary;
        meta.setAttribute("aria-label", text("readerBookmarkEdit") + " — " + fullSummary);
      }
    }
    // A failed write reports the same error inside and outside the editor.
    // Local validation only updates the editor. Never show an earlier success
    // in place of a draft when the user dismisses that error.
    const message = !inflight && !editor?.matches(":popover-open")
      && (!statusKey || statusKey !== editorStatusKey) && editorDirty()
      ? "readerBookmarkDraft" : statusKey;
    for (const name of ["status", "footer-status"]) {
      const el = id(name);
      if (el) {
        label(el, message); el.hidden = !message;
        el.dataset.state = toneFor(message);
        if (message !== statusKey) continue;
        if (statusKey === "saveMergedExisting") {
          el.removeAttribute("data-i18n");
          el.textContent = pbpBookmarkMergedText(pbpBookmarkAccountService(context?.bookmarkAccount), text);
        } else if (statusKey === "titleTooLong") {
          // The worker refuses a Save / Read Later whose title is over the
          // service's limit and sends the limit along; the copy needs it.
          el.removeAttribute("data-i18n");
          el.textContent = text("titleTooLong", String(argsFor(statusKey)[0] ?? pbpBookmarkLimits(pbpBookmarkAccountService(context?.bookmarkAccount)).title));
        } else if (ARG_KEYS.includes(statusKey)) {
          el.removeAttribute("data-i18n");
          el.textContent = text(statusKey, ...argsFor(statusKey));
        }
      }
    }
    if (id("delete")) id("delete").hidden = !(state.known && state.bookmarked);
    for (const name of ["apply", "delete"]) {
      const button = id(name);
      if (!button) continue;
      button.disabled = !context?.bookmarkAccount;
      button.ariaDisabled = inflight ? "true" : null;
      button.setAttribute("aria-busy", String(name === "delete" ? deleting : inflight && !deleting));
    }
    if (id("editor-status")) {
      label(id("editor-status"), editorStatusKey);
      id("editor-status").hidden = !editorStatusKey;
      if (editorStatusKey === "titleTooLong") {
        id("editor-status").removeAttribute("data-i18n");
        id("editor-status").textContent = text("titleTooLong", String(pbpBookmarkLimits(pbpBookmarkAccountService(context?.bookmarkAccount)).title));
      } else if (ARG_KEYS.includes(editorStatusKey)) {
        id("editor-status").removeAttribute("data-i18n");
        id("editor-status").textContent = text(editorStatusKey, ...argsFor(editorStatusKey));
      } else if (editorStatusKey === "bookmarkChangedElsewhere" && changedThere) {
        id("editor-status").removeAttribute("data-i18n");
        id("editor-status").textContent = text(editorStatusKey) + " " + changedThere;
      }
      id("editor-status").dataset.state = ["readerBookmarkDeleteFailed", "readerBookmarkTagsQuoteError", "readerBookmarkTitleRequired", "titleTooLong", "submitUriTooLong"].includes(editorStatusKey) || failureCopy(editorStatusKey) ? "error" : "";
    }
    const live = id("live");
    if (live) {
      const bar = id("status")?.textContent || "";
      // Dismissing a local validation error must not replay the previous
      // save result. A changed bar (including a new draft) still speaks.
      const announcement = editorStatusKey && editor?.matches(":popover-open")
        ? id("editor-status").textContent
        : bar === lastBarText && live.textContent !== bar ? "" : bar;
      lastBarText = bar;
      if (live.textContent !== announcement) live.textContent = announcement;
    }
    if (editor) {
      if (inflight && editor.contains(document.activeElement) && document.activeElement.matches("input, textarea")) {
        id("apply").focus({ preventScroll: true });
      }
      for (const input of editor.querySelectorAll("input, textarea")) input.disabled = inflight;
      id("lists").disabled = inflight;
      id("cancel").disabled = inflight;
    }
  }

  function showStatus(key) { statusKey = key; paint(); }

  function inView(el) {
    if (!el || el.hidden || !el.checkVisibility({visibilityProperty:true})) return false;
    const box = el.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && box.top >= 0 && box.bottom <= innerHeight
      && box.left >= 0 && box.right <= innerWidth
      && el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  }

  const SUCCESS_KEYS = new Set(["readerBookmarkSaved", "readerBookmarkUpdated", "saveMergedExisting",
    "readerBookmarkAddedLater", "readerBookmarkRead", "readerBookmarkDeleted", "bgSkippedTitle"]);
  function toneFor(key) {
    if (SUCCESS_KEYS.has(key)) return "ok";
    if (["readerBookmarkSaving", "readerBookmarkChecking", "readerBookmarkDeleting"].includes(key)) return "busy";
    if (!key || ["readerBookmarkQueued", "readerBookmarkRefreshFailed", "readerBookmarkDraft"].includes(key)) return "";
    return "error";
  }

  // The existing live node speaks the message. Mirror it visually only for
  // shortcuts and when the control's own status is outside the viewport.
  function feedback(viaButton) {
    const bar = id("status");
    const local = editor?.matches(":popover-open") && !id("editor-status").hidden;
    const visible = viaButton && (inView(bar) || inView(id("footer-status")));
    window.pbpReaderNotice?.("bookmark", local || visible ? "" : bar?.textContent, toneFor(statusKey));
  }

  function prompt(key) {
    const message = text(key);
    if (id("live")) id("live").textContent = message;
    else window.pbpAnnounce?.(message); // Local documents never mount the bookmark bar.
    window.pbpReaderNotice?.("bookmark", message);
  }

  function resetFeedback() {
    retryAfterCheck = false;
    window.pbpReaderNotice?.("bookmark", "");
  }

  function mount() {
    if (id("section")) return;
    const badges = document.querySelector("#rail > .rail-badges") || document.querySelector(".rail-badges");
    const article = document.getElementById("rendered-view");
    if (!badges || !article) return;
    const section = document.createElement("section");
    section.id = "reader-bookmark-section";
    section.className = "rail-section";
    const heading = document.createElement("div");
    heading.className = "rail-label";
    label(heading, "readerBookmarkSection");
    section.appendChild(heading);
    const row = document.createElement("div"); row.className = "row";
    button(row, "save", "readerBookmarkSave", "save");
    button(row, "later", "readerBookmarkLater", "later");
    button(row, "edit", "readerBookmarkEdit", "edit");
    button(row, "archive", "bookmarkArchive", "archive");
    button(row, "open", "bookmarkOpenDetails", "open");
    section.appendChild(row);
    const meta = document.createElement("button");
    meta.type = "button";
    meta.id = "reader-bookmark-meta";
    meta.className = "bookmark-badge";
    meta.hidden = true;
    bindEditorAction(meta, "edit", "tags");
    section.appendChild(meta);
    const status = document.createElement("div");
    status.id = "reader-bookmark-status";
    status.className = "msg-bar";
    section.appendChild(status);
    // One persistent live region for the three visible status mirrors.
    const live = document.createElement("div");
    live.id = "reader-bookmark-live";
    live.className = "sr-only";
    live.setAttribute("role", "status");
    live.setAttribute("aria-live", "polite");
    document.body.appendChild(live);
    badges.insertAdjacentElement("afterend", section);
    const footer = document.createElement("footer");
    footer.id = "reader-bookmark-footer";
    footer.className = "rail-section";
    const footerRow = document.createElement("div"); footerRow.className = "row";
    button(footerRow, "footer-save", "readerBookmarkSave", "save");
    button(footerRow, "footer-later", "readerBookmarkLater", "later");
    button(footerRow, "footer-edit", "readerBookmarkEdit", "edit");
    button(footerRow, "footer-archive", "bookmarkArchive", "archive");
    button(footerRow, "footer-open", "bookmarkOpenDetails", "open");
    const exportBtn = document.createElement("button");
    exportBtn.type = "button";
    exportBtn.id = "reader-bookmark-footer-export";
    exportBtn.className = "action-btn reader-bookmark-ic";
    iconLabel(exportBtn, "readerBookmarkExport", "download");
    exportBtn.addEventListener("click", () => window.pbpReaderOpenExport?.());
    footerRow.appendChild(exportBtn);
    footer.appendChild(footerRow);
    const footerStatus = status.cloneNode(false);
    footerStatus.id = "reader-bookmark-footer-status";
    footer.appendChild(footerStatus);
    article.insertAdjacentElement("afterend", footer);
  }

  // pbp:bookmark-changed names the bookmark by its own address (the handoff's
  // bookmarkUrl; a slot from before it existed has only url) and owner. After
  // a save it also hands the bookmark as the server now holds it, which the
  // export metadata takes over (md-preview.js); a delete hands none.
  function changedDetail() {
    const detail = { url: context.bookmarkUrl || context.url, account: context.bookmarkAccount };
    const saved = state.known && state.bookmarked ? state.bookmark : null;
    if (saved && typeof saved === "object") {
      detail.bookmark = {
        tags: Array.isArray(saved.tagNames) ? saved.tagNames.slice() : String(saved.tags || "").split(/\s+/).filter(Boolean),
        ...(typeof saved.notes === "string" ? { notes: saved.notes } : {}),
        ...(typeof saved.summary === "string" ? { summary: saved.summary } : {}),
      };
    }
    return detail;
  }

  async function request(message) {
    try { return await chrome.runtime.sendMessage({ ...message, account: context?.bookmarkAccount || "" }); }
    catch (e) {
      console.warn("reader bookmark message failed:", e?.name, e?.message);
      return { status: "failed", reason: "network" };
    }
  }

  // Failure key for a background result; "" keeps the default copy.
  // Also takes the copy's placeholders (a tag, an HTTP status) into failureArgs.
  function failureKey(result) {
    let key = typeof pbpBookmarkFailureKey === "function" && typeof pbpBookmarkAccountService === "function"
      ? pbpBookmarkFailureKey(result, pbpBookmarkAccountService(context?.bookmarkAccount)) : "";
    // The shared service map covers self-hosted accounts only. Pinboard
    // distinguishes a rejected token from an absent connection the same way.
    if (!key && result?.reason === "not_logged_in") {
      key = [401, 403].includes(result.httpStatus) ? "bookmarkErrAuth" : "bgSetToken";
    }
    if (key) {
      failureKeys.add(key);
      failureArgs.set(key, typeof pbpBookmarkFailureArgs === "function" ? pbpBookmarkFailureArgs(result) : []);
    }
    return key;
  }

  // The bar's one lookup of this address is also the rail badge's: md-preview.js
  // draws the badge from this event instead of asking the worker a second time
  // (linkding fetches the page on every check).
  function publishState() {
    const saved = state.known && state.bookmarked ? state.bookmark : null;
    const detail = { url: context.bookmarkUrl || context.url, account: context.bookmarkAccount, bookmarked: !!saved };
    if (saved && typeof saved === "object") {
      detail.tagNames = Array.isArray(saved.tagNames) ? saved.tagNames.slice() : String(saved.tags || "").split(/\s+/).filter(Boolean);
      detail.shared = saved.private === true ? "no" : "yes";
    }
    document.dispatchEvent(new CustomEvent("pbp:bookmark-state", { detail }));
  }

  async function refresh(expectedGeneration, afterSave = false) {
    const result = await request({ type: "mdReaderBookmarkState" });
    if (expectedGeneration !== generation) return false;
    if (result?.reason === "account_changed" || result?.account && result.account !== context?.bookmarkAccount) {
      showStatus("readerBookmarkAccountChanged");
      return false;
    }
    if (!result?.account || !result.known) {
      // A failed read after a confirmed write cannot turn it into an unsaved
      // page. Keep only the confirmation, never publish stale export metadata.
      if (afterSave) { showStatus("readerBookmarkRefreshFailed"); return false; }
      if (!result?.account) { showStatus("readerBookmarkLookupFailed"); return false; }
    }
    // A failed recheck must not change the tag syntax, sharing or description
    // support of an edit still on screen.
    state = result?.known ? result : { ...(editorBase ? state : {}), known: false };
    if (!state.known) showStatus(failureKey({reason:result?.reason, httpStatus:result?.httpStatus}) || "readerBookmarkLookupFailed");
    else paint();
    publishState();
    return state.known;
  }

  // The auto popover can be light-dismissed before the click handler runs.
  // Keep the fields and their original version together until an explicit
  // cancel, a successful write, or a change of article/connection.
  function editorDirty() {
    if (!editorBase) return false;
    const {shown} = editorBase;
    return sharedExplicit || !!organizeChanges()
      || ["title", "tags", "summary", "notes"].some(name => id(name).value !== shown[name])
      || ["private", "toread"].some(name => id(name).checked !== shown[name]);
  }

  function checkField(input, caption) {
    const field = document.createElement("label");
    field.className = "row";
    const mark = document.createElement("span"); mark.className = "reader-check";
    mark.innerHTML = typeof PBP_ICONS !== "undefined" ? PBP_ICONS.check : "";
    mark.prepend(input); field.append(mark, caption);
    return field;
  }

  function organizeChanges() {
    if (!organization) return;
    const {bookmarkId, favourited, items, pending} = organization;
    const star = id("star");
    const changed = !star.closest("label").hidden && star.checked !== favourited;
    const lists = pending || items.filter(item => item.input.checked !== item.selected)
      .map(item => ({id:item.id, add:item.input.checked}));
    if (changed || lists.length) return {bookmarkId, ...(changed ? {favourited:star.checked} : {}), lists};
  }

  function showLists(open) {
    id("lists").setAttribute("aria-expanded", String(open));
    id("manual-lists").hidden = !open;
  }

  async function loadLists() {
    const current = organization;
    if (!current || current.loaded || current.loading) return;
    const box = id("manual-lists");
    current.loading = true;
    label(box, "bookmarkLoading");
    const result = await request({ type:"bookmark_api", action:"lists", bookmarkId:current.bookmarkId });
    if (current !== organization) return;
    current.loading = false;
    if (!result?.ok || result.account !== context.bookmarkAccount || !Array.isArray(result.data)) {
      const key = failureKey({reason:result?.error || "network", httpStatus:result?.status});
      box.removeAttribute("data-i18n");
      box.textContent = text(key || "bookmarkCheckChoices", ...argsFor(key));
      return;
    }
    const changes = new Map(current.pending?.map(item => [item.id, item.add]));
    box.removeAttribute("data-i18n");
    box.replaceChildren();
    if (!result.data.length) label(box, "bookmarkNoPrivateLists");
    for (const {id:listId, name, selected} of result.data) {
      const input = document.createElement("input");
      input.type = "checkbox";
      input.checked = changes.get(listId) ?? selected;
      changes.delete(listId);
      const caption = document.createElement("span");
      caption.dir = "auto"; caption.textContent = name;
      box.appendChild(checkField(input, caption));
      current.items.push({id:listId, selected, input});
    }
    current.loaded = true;
    current.pending = null;
    if (changes.size) editorStatusKey = "bookmarkCheckChoices";
    paint();
  }

  // Retain only the edits the user made, even after a partial write. Never
  // carry list membership to a replacement bookmark with the same URL.
  function setupOrganization(pending, writtenId) {
    const supported = pbpBookmarkAccountService(context.bookmarkAccount) === "karakeep";
    const bookmarkId = state.bookmarked ? state.bookmark?.bookmarkId : null;
    const favourited = state.bookmarked ? state.bookmark?.favourited : false;
    const available = supported && (!state.bookmarked || !!bookmarkId);
    const star = id("star");
    star.closest("label").hidden = !available || typeof favourited !== "boolean";
    id("lists").hidden = !available;
    showLists(false);
    id("manual-lists").replaceChildren();
    organization = available ? {bookmarkId, favourited, items:[]} : null;
    star.checked = favourited === true;
    if (!pending || !available || (pending.bookmarkId ?? writtenId ?? null) !== bookmarkId) return;
    if (pending.favourited !== undefined) star.checked = pending.favourited;
    if (pending.lists.length) {
      organization.pending = pending.lists;
      showLists(true);
      void loadLists();
    }
  }

  // Use the popup's owner-bound vocabulary. No network request while typing.
  function bindTagCompletion(field, input, caption) {
    const wrap = document.createElement("div");
    wrap.className = "reader-bookmark-tags";
    const menu = document.createElement("div");
    menu.id = "reader-bookmark-suggestions";
    menu.setAttribute("role", "listbox");
    caption.id = "reader-bookmark-tags-label";
    menu.setAttribute("aria-labelledby", caption.id);
    input.setAttribute("role", "combobox");
    input.setAttribute("aria-autocomplete", "list");
    input.setAttribute("aria-controls", menu.id);
    input.autocomplete = "off";
    wrap.append(field, menu); editor.appendChild(wrap);
    let sequence = 0, selected = -1;
    function hide() {
      sequence++;
      menu.replaceChildren();
      menu.hidden = true;
      selected = -1;
      input.setAttribute("aria-expanded", "false");
      input.removeAttribute("aria-activedescendant");
    }
    hide();
    function atEnd() {
      return document.activeElement === input && input.selectionStart === input.value.length;
    }
    async function suggest() {
      hide();
      if (!atEnd() || !chrome.storage?.local || !editorBase) return;
      const line = input.value;
      const token = state.quotedTags ? /(?:^|\s)("(?:[^"\\]|\\.)*|[^\s"]+)$/.exec(line)?.[1] : /\S+$/.exec(line)?.[0];
      if (!token) return;
      const start = line.length - token.length;
      const normalize = value => value.normalize("NFC").toLowerCase();
      const query = normalize(state.quotedTags ? token.replace(/^"/, "") : token);
      if (!query) return;
      let used;
      try { used = new Set(tagNames(line.slice(0, start)).map(pbpTagDedupeKey)); }
      catch (_) { /* swallow-ok: do not guess the boundary of a malformed quoted tag */ return; }
      const seq = sequence;
      const account = context.bookmarkAccount;
      const vocab = await (editorBase.vocab ??= chrome.storage.local.get("cached_user_tags").then(({cached_user_tags}) => {
        if (pbpTagVocabIsFresh(cached_user_tags, account)) return {account, timestamp:cached_user_tags.timestamp, names:pbpTagsByCount(cached_user_tags.counts)};
      }).catch(error => { console.warn("reader tag cache unavailable:", error?.name, error?.message); }));
      if (sequence !== seq || !atEnd() || input.value !== line || !pbpTagVocabIsFresh(vocab, context?.bookmarkAccount)) return;
      const matches = [], others = [];
      for (const name of vocab.names) {
        const normalized = normalize(name);
        if (!normalized.includes(query) || used.has(pbpTagDedupeKey(name))) continue;
        if (normalized.startsWith(query)) matches.push(name);
        else if (others.length < 5) others.push(name);
        if (matches.length === 5) break;
      }
      for (const name of matches.concat(others).slice(0, 5)) {
        const option = document.createElement("div");
        option.id = menu.id + "-" + menu.childElementCount;
        option.dir = "auto"; option.textContent = name;
        option.setAttribute("role", "option");
        option.setAttribute("aria-selected", "false");
        option.addEventListener("mousedown", event => event.preventDefault());
        option.addEventListener("click", () => {
          if (sequence !== seq || !atEnd() || input.value !== line) return;
          input.setRangeText(tagLine([name]) + " ", start, line.length, "end");
          hide();
        });
        menu.appendChild(option);
      }
      menu.hidden = !menu.childElementCount;
      input.setAttribute("aria-expanded", String(!menu.hidden));
      menu.scrollTop = 0;
    }
    input.addEventListener("input", event => event.isComposing ? hide() : suggest());
    input.addEventListener("compositionstart", hide);
    input.addEventListener("compositionend", suggest);
    input.addEventListener("blur", hide);
    input.addEventListener("selectionchange", () => { if (!atEnd()) hide(); });
    editor.addEventListener("beforetoggle", hide);
    input.addEventListener("keydown", event => {
      if (event.isComposing || event.keyCode === 229 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      if (menu.hidden || !atEnd()) return;
      const options = menu.children;
      if (event.key === "Escape") hide();
      else if (event.key === "Enter" && selected !== -1) options[selected].click();
      else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        if (selected !== -1) options[selected].setAttribute("aria-selected", "false");
        const count = options.length;
        selected = event.key === "ArrowDown" ? (selected + 1) % count : (selected <= 0 ? count : selected) - 1;
        const option = options[selected];
        option.setAttribute("aria-selected", "true");
        input.setAttribute("aria-activedescendant", option.id);
        option.scrollIntoView({block:"nearest"});
      } else return;
      event.preventDefault();
      event.stopPropagation();
    });
  }

  function editorFocusCandidates() {
    const article = document.getElementById("rendered-view");
    // A keyboard opener often has no focusable source. A footer with a
    // layout box can be thousands of pixels away from the reading position.
    const controls = [editorSource, id("edit"), id("save"), id("footer-edit"), id("footer-save")];
    const visible = controls.filter(el => el !== document.body && el !== article && inView(el));
    // Starting Tab navigation at the article's first link also loses the
    // reading position. Prefer the current paragraph when there is one.
    const box = article?.getBoundingClientRect();
    // beforetoggle runs while the editor is still above the article.
    const block = box && document.elementsFromPoint(box.left + box.width / 2, innerHeight / 2)
      .find(el => article.contains(el) && el.matches("[data-pb], .pb-tr, p, li, pre"));
    return [...visible, block, article, document.getElementById("raw-view"), document.getElementById("rail-toggle")];
  }

  function restoreEditorSurfaceFocus(force = false) {
    if (typeof pbpRestoreSurfaceFocus === "function") {
      return pbpRestoreSurfaceFocus(editorFocusCandidates(), force ? null : editor);
    }
    if (editorSource?.isConnected && !editorSource.closest?.("[hidden]")) {
      editorSource.focus({ preventScroll: true });
      return true;
    }
    return false;
  }

  function closeEditor() {
    editorBase = organization = null;
    if (editor) id("manual-lists").replaceChildren();
    if (typeof pbpDismissActiveConfirm === "function" && id("delete")) pbpDismissActiveConfirm(id("delete"));
    if (editor?.matches(":popover-open")) {
      const restore = editor.contains(document.activeElement) || !document.activeElement || document.activeElement === document.body;
      editor.hidePopover();
      if (restore) restoreEditorSurfaceFocus();
      return restore;
    }
    return false;
  }

  function ensureEditor() {
    if (editor) return;
    editor = document.createElement("div");
    editor.id = "reader-bookmark-editor";
    editor.className = "pop-panel";
    editor.setAttribute("popover", "auto");
    editor.setAttribute("role", "dialog");
    editor.setAttribute("aria-labelledby", "reader-bookmark-editor-title");
    const head = document.createElement("div"); head.className = "panel-head";
    const title = document.createElement("h2");
    title.id = "reader-bookmark-editor-title";
    label(title, "readerBookmarkEdit"); head.appendChild(title); editor.appendChild(head);
    const options = document.createElement("div");
    options.id = "reader-bookmark-options"; options.className = "row";
    for (const [name, key, type] of [["title", "readerBookmarkTitle", "text"], ["tags", "readerBookmarkTags", "text"], ["summary", "readerBookmarkDescription", "textarea"], ["notes", "readerBookmarkNotes", "textarea"], ["private", "readerBookmarkPrivate", "checkbox"], ["toread", "readerBookmarkLater", "checkbox"], ["star", "bookmarkStar", "checkbox"]]) {
      const caption = document.createElement("span"); label(caption, key);
      const input = type === "textarea" ? document.createElement("textarea") : document.createElement("input");
      input.id = "reader-bookmark-" + name;
      if (type !== "textarea") input.type = type;
      if (name === "private") input.addEventListener("change", () => {
        if (state.sharingSupported !== true || input.disabled || input.closest("label").hidden) return;
        if (input.checked !== sharingChoice) sharedExplicit = true;
        sharingChoice = input.checked;
      });
      if (type === "checkbox") options.appendChild(checkField(input, caption));
      else {
        const field = document.createElement("label");
        field.append(caption, input);
        if (name === "tags") bindTagCompletion(field, input, caption);
        else editor.appendChild(field);
      }
    }
    const lists = document.createElement("button");
    lists.type = "button"; lists.id = "reader-bookmark-lists"; lists.className = "action-btn";
    label(lists, "bookmarkPrivateLists");
    const box = document.createElement("div");
    box.id = "reader-bookmark-manual-lists";
    lists.setAttribute("aria-controls", box.id);
    lists.addEventListener("click", () => {
      showLists(box.hidden);
      if (!box.hidden) void loadLists();
    });
    options.appendChild(lists);
    editor.append(options, box);
    const status = document.createElement("div");
    status.id = "reader-bookmark-editor-status"; status.className = "msg-bar";
    status.hidden = true;
    editor.appendChild(status);
    const row = document.createElement("div"); row.className = "row";
    row.id = "reader-bookmark-actions";
    const remove = document.createElement("button");
    remove.id = "reader-bookmark-delete"; remove.type = "button"; remove.className = "action-btn";
    label(remove, "readerBookmarkDelete"); remove.addEventListener("click", confirmDelete);
    row.appendChild(remove);
    const submit = document.createElement("div"); submit.className = "row";
    const apply = document.createElement("button");
    apply.id = "reader-bookmark-apply"; apply.type = "button"; apply.className = "action-btn";
    label(apply, "readerBookmarkApply");
    apply.setAttribute("aria-keyshortcuts", "Control+Enter Meta+Enter");
    if (/mac/i.test(navigator.userAgentData?.platform || navigator.platform || "")) apply.title = "Cmd+Enter";
    else {
      apply.dataset.i18nTitle = "hintCtrlEnter";
      apply.title = text("hintCtrlEnter");
    }
    editor.addEventListener("keydown", event => {
      if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey ||
          event.repeat || event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
          !event.target.matches("input, textarea") || editor.querySelector(".confirm-popover")) return;
      event.preventDefault();
      event.stopPropagation();
      apply.click();
    });
    apply.addEventListener("click", () => save("edit", {
      title: id("title").value, tags: id("tags").value, notes: id("notes").value,
      ...(state.descriptionSupported === true && pbpBookmarkDescriptionText(id("summary").value) !== shownSummary
        ? { summary: pbpBookmarkDescriptionText(id("summary").value) } : {}),
      ...(state.sharingSupported === true ? { sharedExplicit } : {}),
      private: state.sharingSupported === true ? !id("private").checked : state.privacySupported === false || id("private").checked, toread: id("toread").checked,
    }));
    const cancel = document.createElement("button");
    cancel.id = "reader-bookmark-cancel"; cancel.type = "button"; cancel.className = "action-btn";
    label(cancel, "readerBookmarkCancel"); cancel.addEventListener("click", closeEditor);
    submit.append(apply, cancel); row.appendChild(submit); editor.appendChild(row); document.body.appendChild(editor);
    editor.addEventListener("beforetoggle", event => {
      // Native invokers are inside the light-dismiss boundary. An outside
      // pointer would otherwise close the editor before our click handler.
      const target = event.newState === "open" ? editor : null;
      for (const {btn, action} of buttons) if (action !== "open") btn.popoverTargetElement = target;
      const meta = id("meta");
      if (meta) meta.popoverTargetElement = target;
    });
    editor.addEventListener("toggle", event => {
      paint();
      if (event.newState === "closed" && typeof pbpDismissActiveConfirm === "function") pbpDismissActiveConfirm(remove);
    });
    if (typeof pbpBindPopoverFocusReturn === "function") {
      pbpBindPopoverFocusReturn(editor, editorFocusCandidates, { captureOpener: false });
    }
  }

  // What each editor field shows for a bookmark's values.
  function editorFields(values) {
    return {
      title: typeof values.title === "string" ? values.title : context.title || "",
      tags: typeof values.tags === "string" ? values.tags : pbpBookmarkFormatTags(context.bookmark?.tags || []),
      summary: state.descriptionSupported === true && typeof values.summary === "string" ? pbpBookmarkDescriptionText(values.summary) : "",
      notes: typeof values.notes === "string" ? values.notes : context.bookmark?.notes || "",
      private: state.sharingSupported === true ? values.private === false : state.privacySupported === false || values.private === true,
      toread: values.toread === true,
    };
  }

  // The tag line as names, the way Apply reads it (pbpPrepareReaderSaveIntent);
  // throws on an unclosed quote in a quoted tag line.
  function tagNames(line) {
    return state.quotedTags === true ? pbpBookmarkParseTags(line) : String(line || "").split(/\s+/).filter(Boolean);
  }
  function tagLine(names) {
    return state.quotedTags === true ? pbpBookmarkFormatTags(names) : names.join(" ");
  }

  // The bookmark changed elsewhere since the editor opened, or a partial save
  // wrote part of it: the fields the user left alone take its new values, the
  // ones they changed keep their text, their tag changes are made on its
  // tags (so a tag added there, by hand or by Karakeep's AI, stays), and Apply
  // now saves on top of this version. A text field changed on both sides
  // keeps the user's text and names the server's (changedThere).
  function rebaseEditor() {
    if (!editor || !state.known || !state.bookmarked) return;
    const shown = editorBase?.shown || {};
    const latest = editorFields(state.bookmark || {});
    const notes = [];
    for (const [name, key] of [["title", "readerBookmarkTitle"], ["summary", "readerBookmarkDescription"], ["notes", "readerBookmarkNotes"]]) {
      const mine = id(name).value;
      if (mine === shown[name]) id(name).value = latest[name];
      else if (mine !== latest[name] && shown[name] !== latest[name] && !(name === "summary" && state.descriptionSupported !== true)) {
        notes.push(pbpBookmarkServerFieldNote(text, text(key), latest[name]));
      }
    }
    for (const name of ["private", "toread"]) if (id(name).checked === shown[name]) id(name).checked = latest[name];
    if (!sharedExplicit) sharingChoice = id("private").checked;
    changedThere = notes.join(" ");
    shownSummary = latest.summary;
    if (id("tags").value === shown.tags) id("tags").value = latest.tags;
    else {
      let mine, merged;
      try {
        mine = tagNames(id("tags").value);
        merged = pbpRebaseLoadedTags(typeof shown.tags === "string" ? tagNames(shown.tags) : null, mine, tagNames(latest.tags));
      } catch (_) { /* swallow-ok: unclosed quote in live tag draft keeps user input unmerged until fixed */ 
        // A tag line Apply cannot read yet: it stays as typed, and this
        // version is not taken as the base, so the Apply after the fix
        // stops once more and makes the tag change on the newest tags.
        return;
      }
      const key = names => names.map(pbpTagTwinKey).sort().join("\n");
      if (key(merged) !== key(mine)) id("tags").value = tagLine(merged);
    }
    editorBase = { bookmarked:true, version: state.bookmark?.version, shown: latest };
  }

  // The tags the server holds for this page's bookmark, "" for none or no bookmark.
  function storedTags() {
    return state.known && state.bookmarked && typeof state.bookmark?.tags === "string" ? state.bookmark.tags.trim() : "";
  }

  // The reader looks the address up again after a connection change. A change
  // while the bar is idle always looks again (the user changed settings after
  // seeing the result). A change that arrived while a request was in flight is
  // handled once that request has ended (success or not): only an error or a
  // pending check can come from the old settings, while a write result (saved,
  // merged, queued, partial, deleted) is the outcome of that request and stays
  // on screen; the delete result is final, so no second look.
  const WRITE_OUTCOME_KEYS = new Set([...SUCCESS_KEYS, "readerBookmarkQueued", "readerBookmarkRefreshFailed",
    "readerBookmarkDeletedElsewhere", "bookmarkPartialSave", "bookmarkPartialLists", "bookmarkErrTagTooLong"]);
  function statusFromOldConnection() { return !WRITE_OUTCOME_KEYS.has(statusKey) && !partialKeys.has(statusKey); }
  function recheckIfPending(idleChange = false) {
    if (!recheckConnection || inflight || !context?.bookmarkAccount) return;
    recheckConnection = false;
    if (!idleChange && !statusFromOldConnection()) return;
    checkBookmark();
  }

  function checkBookmark() {
    inflight = true; showStatus("readerBookmarkChecking");
    const gen = generation;
    refresh(gen).then(known => {
      if (gen !== generation) return;
      inflight = false;
      if (known) statusKey = "";
      paint();
      if (retryAfterCheck) {
        retryAfterCheck = false;
        if (!known) feedback(false);
        else prompt(state.bookmarked && state.bookmark?.toread ? "readerBookmarkReadyRead" : "readerBookmarkReady");
      }
      recheckIfPending();
    });
  }

  async function edit(focusTarget) {
    try { return await editImpl(focusTarget); } finally { recheckIfPending(); }
  }

  async function editImpl(focusTarget) {
    if (inflight || !context?.bookmarkAccount) return;
    const opener = document.activeElement;
    inflight = true; paint(); const gen = generation;
    window.pbpReaderNotice?.("bookmark", text("readerBookmarkChecking"), "busy");
    const known = await refresh(gen);
    if (gen !== generation) return;
    inflight = false; paint();
    if (!known) { feedback(false); return; }
    resetFeedback();
    // Tags stored elsewhere since the failure fixed it there: open on those,
    // and stop naming the long tag in the rail and footer status.
    if (tagFix && storedTags() !== "" && storedTags() !== tagFix.stored) {
      tagFix = null;
      if (statusKey === "bookmarkErrTagTooLong") statusKey = "";
    }
    ensureEditor();
    editorStatusKey = ""; changedThere = ""; paint();
    const values = { ...(state.bookmark || context.bookmark?.draft || {}),
      ...(typeof tagFix?.tags === "string" ? { tags: tagFix.tags } : {}) };
    if (tagFix) { failureArgs.set("bookmarkErrTagTooLong", tagFix.args); editorStatusKey = "bookmarkErrTagTooLong"; paint(); }
    const fields = editorFields(values);
    label(id("tags").closest("label").firstElementChild, state.quotedTags === true ? "readerBookmarkTagsQuoted" : "readerBookmarkTags");
    id("summary").closest("label").hidden = state.descriptionSupported !== true;
    const privacyLabel = id("private").closest("label");
    privacyLabel.hidden = state.privacySupported === false && state.sharingSupported !== true;
    label(privacyLabel.lastElementChild, state.sharingSupported === true ? "bookmarkShare" : "readerBookmarkPrivate");
    for (const name of ["title", "tags", "summary", "notes"]) id(name).value = fields[name];
    for (const name of ["private", "toread"]) id(name).checked = fields[name];
    shownSummary = fields.summary;
    // Read the DOM back once: text fields strip newlines, textareas normalize CRLF.
    for (const name of ["title", "tags", "summary", "notes"]) fields[name] = id(name).value;
    editorBase = { bookmarked:state.bookmarked, version: state.bookmarked ? state.bookmark?.version : undefined, shown: fields };
    setupOrganization();
    // Only a click on this Share box records a sharing choice; the popup's
    // draft never shares a bookmark the reader creates.
    sharedExplicit = false;
    sharingChoice = id("private").checked;
    editorSource = opener && opener !== document.body && opener !== document.documentElement ? opener : document.activeElement;
    if (!editor.matches(":popover-open")) editor.showPopover();
    id(tagFix || focusTarget === "tags" ? "tags" : "title").focus();
  }

  function confirmDelete() {
    if (inflight || !context?.bookmarkAccount || !state.known || !state.bookmarked || !editor?.matches(":popover-open")) return;
    const gen = generation;
    showConfirmPopover(id("delete"), {
      container: editor,
      msg: text("readerBookmarkDeleteConfirm"), yesText: text("delete"), noText: text("readerBookmarkCancel"),
      subject: state.bookmark?.title || context.title || context.url,
      detail: text("readerBookmarkDeleteDetail"),
      onConfirm: () => {
        if (gen === generation && editor?.matches(":popover-open")) return deleteBookmark();
      },
    });
  }

  async function deleteBookmark() {
    try { return await deleteBookmarkImpl(); } finally { recheckIfPending(); }
  }

  async function deleteBookmarkImpl() {
    if (inflight || !context?.bookmarkAccount || !state.known || !state.bookmarked) return;
    const gen = generation;
    inflight = true; deleting = true; editorStatusKey = "readerBookmarkDeleting";
    showStatus(editorStatusKey);
    const result = await request({ type: "mdReaderBookmarkDelete" });
    if (gen !== generation) return;
    inflight = false; deleting = false;
    let closedWithFocus = false;
    if (result?.status === "deleted" && result.account === context.bookmarkAccount) {
      // The successful delete is authoritative; a second lookup could fail
      // or return stale data and must not paint the removed bookmark as saved.
      state = { known: true, bookmarked: false, account: context.bookmarkAccount };
      editorStatusKey = ""; statusKey = "readerBookmarkDeleted"; tagFix = null;
      closedWithFocus = closeEditor();
      publishState();
      document.dispatchEvent(new CustomEvent("pbp:bookmark-changed", { detail: changedDetail() }));
    } else {
      const foreign = !!(result?.account && result.account !== context.bookmarkAccount);
      editorStatusKey = foreign ? "readerBookmarkAccountChanged" : failureKey(result)
        || (result?.reason === "account_changed" ? "readerBookmarkAccountChanged" : "readerBookmarkDeleteFailed");
      statusKey = editorStatusKey;
    }
    paint();
    if (closedWithFocus && (typeof pbpIsVisibleFocusTarget !== "function" || !pbpIsVisibleFocusTarget(document.activeElement))) {
      restoreEditorSurfaceFocus(true);
    }
  }

  async function save(action, draft, viaButton = false) {
    try { return await saveImpl(action, draft, viaButton); } finally { recheckIfPending(); }
  }

  function savedKey(action, result, wasBookmarked) {
    if (result.mutation === "merged") return "saveMergedExisting";
    if (action === "later" || result.toread === true) return "readerBookmarkAddedLater";
    if (action === "read") return "readerBookmarkRead";
    if (result.status === "skipped") return "bgSkippedTitle";
    return result.mutation === "updated" || (!result.mutation && wasBookmarked) ? "readerBookmarkUpdated" : "readerBookmarkSaved";
  }

  async function saveImpl(action, draft, viaButton) {
    if (inflight || !context?.bookmarkAccount) return;
    if (action === "edit" && draft) {
      if (!editorBase || !editor?.matches(":popover-open")) return;
      if (organization?.pending) {
        editorStatusKey = "bookmarkCheckChoices"; paint();
        showLists(true); return loadLists();
      }
      if (state.quotedTags === true) {
        try { pbpBookmarkParseTags(draft.tags); }
        catch (_) { /* swallow-ok: unclosed quote in live tag draft keeps user input unmerged until fixed */  editorStatusKey = "readerBookmarkTagsQuoteError"; paint(); return; }
      }
      const service = pbpBookmarkAccountService(context.bookmarkAccount);
      const limits = pbpBookmarkLimits(service);
      if (!String(draft.title ?? "").trim()) { editorStatusKey = "readerBookmarkTitleRequired"; paint(); return; }
      const titleOver = pbpBookmarkTitleTooLong(draft.title, service);
      if (titleOver || (limits.notesHard !== null && draft.notes.length > limits.notesHard)) {
        editorStatusKey = titleOver ? "titleTooLong" : "submitUriTooLong";
        paint();
        return;
      }
    }
    editorStatusKey = ""; changedThere = "";
    const gen = generation;
    // The tags a plain Save sends: the popup draft's, for a page not yet saved.
    const sentTags = action === "edit" ? draft?.tags
      : state.known && !state.bookmarked && typeof state.bookmark?.tags === "string" ? state.bookmark.tags : undefined;
    let reopen = false;
    // A result without a mutation (a Pinboard one) is told by the bar's state
    // before this save: a bookmark that was not there yet has been saved.
    const wasBookmarked = action === "edit" ? !!editorBase.bookmarked : Boolean(state.known && state.bookmarked);
    const organize = action === "edit" ? organizeChanges() : undefined;
    inflight = true; showStatus("readerBookmarkSaving");
    if (action !== "edit") feedback(viaButton);
    // An edit or Read Later changes the bookmark the bar showed. If it has been
    // deleted elsewhere since, the worker stops instead of creating it again.
    const result = await request({ type: "mdReaderBookmarkSave", action, ...(draft ? { draft } : {}),
      ...(organize ? {organize} : {}),
      ...(action === "archive" ? {bookmarkId:state.bookmark.bookmarkId, archived:!state.bookmark.archived} : {}),
      ...(action === "edit" || action === "later" ? { expectBookmarked: wasBookmarked } : {}),
      ...(action === "edit" && typeof editorBase?.version === "string" ? { expectedVersion: editorBase.version } : {}) });
    if (gen !== generation) return;
    if (result?.account && result.account !== context.bookmarkAccount) {
      inflight = false; showStatus("readerBookmarkAccountChanged"); feedback(viaButton); return;
    }
    let closedWithFocus = false;
    if (["saved", "skipped", "queued"].includes(result?.status)) tagFix = null;
    if (result?.status === "saved" || result?.status === "skipped") {
      closedWithFocus = closeEditor();
      const toread = action === "later" || result.toread === true || (action === "edit" && draft.toread)
        || (action === "archive" && state.bookmark?.toread === true);
      state = { known: false, confirmed: true, bookmark: { toread } };
      showStatus(savedKey(action, result, wasBookmarked));
      feedback(viaButton);
      const refreshed = await refresh(gen, true);
      if (gen !== generation) return;
      if (refreshed) document.dispatchEvent(new CustomEvent("pbp:bookmark-changed", { detail: changedDetail() }));
      else feedback(viaButton);
    } else if (result?.status === "queued") {
      closedWithFocus = closeEditor(); statusKey = "readerBookmarkQueued";
    } else if (result?.reason === "changed_elsewhere" || result?.reason === "deleted_elsewhere"
        || (result?.reason === "conflict" && (action === "edit" || action === "archive"))
        || (action === "archive" && result?.reason === "remote" && result.httpStatus === 404)) {
      // A replacement can have identical fields but a different ID. A conflict
      // carries no current record, so look it up and stop for review, never retry.
      let known;
      if (result.reason === "changed_elsewhere" && result.bookmark && typeof result.bookmark === "object") {
        state = { ...state, known: true, bookmarked: true, bookmark: result.bookmark };
        publishState();
        known = true;
      } else {
        known = await refresh(gen);
        if (gen !== generation) return;
      }
      if (!known) {
        if (statusKey === "readerBookmarkSaving") statusKey = "readerBookmarkLookupFailed";
      } else if (state.bookmarked) {
        statusKey = "bookmarkChangedElsewhere";
        if (action === "edit") {
          rebaseEditor();
          setupOrganization(organize);
          if (result.reason === "conflict" && organize && organize.bookmarkId !== state.bookmark?.bookmarkId) {
            changedThere = [changedThere, text("bookmarkCheckChoices")].filter(Boolean).join(" ");
          }
        }
      } else {
        statusKey = "readerBookmarkDeletedElsewhere";
        if (action === "edit") {
          // Only the user's next save may recreate the deleted bookmark.
          editorBase.bookmarked = false;
          editorBase.version = undefined;
          setupOrganization();
        }
      }
    } else if (result?.reason === "partial") {
      await refresh(gen);
      if (gen !== generation) return;
      // Part of the edit is on the server now: the open editor takes the
      // bookmark this save wrote as its base, so the retry is not stopped as
      // changed elsewhere by this save's own write.
      if (action === "edit") {
        if (!state.known && organize?.bookmarkId === null && result.bookmarkId) {
          // Creation succeeded but the follow-up read failed. Keep its ID
          // without a version, so retry checks the record before any write.
          organization.bookmarkId = result.bookmarkId;
          editorBase.bookmarked = true;
        }
        rebaseEditor();
        if (state.known && state.bookmarked) setupOrganization(organize, result.bookmarkId);
      }
      const named = typeof pbpBookmarkPartialKey === "function" ? pbpBookmarkPartialKey(result) : "";
      if (named) { failureKeys.add(named); partialKeys.add(named); }
      statusKey = named || (result.failedStep === "lists" ? "bookmarkPartialLists" : "bookmarkPartialSave");
    } else if (result?.reason === "tag_too_long") {
      // linkding writes a new bookmark before its tags, so read it again. An
      // open editor stays open to shorten the tag the copy names; a plain
      // Save opens it on the tags it sent.
      await refresh(gen);
      if (gen !== generation) return;
      if (action === "edit") rebaseEditor();
      statusKey = failureKey(result) || "readerBookmarkFailed";
      if (statusKey === "bookmarkErrTagTooLong") {
        tagFix = { tags: result.sentTags ?? sentTags, args: argsFor(statusKey), stored: storedTags() };
        reopen = action !== "edit";
      }
      if (action === "edit") editorStatusKey = statusKey;
    } else if (action === "edit" && state.quotedTags === true && result?.reason === "invalid") {
      editorStatusKey = "readerBookmarkTagsQuoteError";
      statusKey = "readerBookmarkFailed";
    } else statusKey = failureKey(result) || (result?.reason === "account_changed" ? "readerBookmarkAccountChanged" : "readerBookmarkFailed");
    if (action === "edit" && editorBase && !editorStatusKey) editorStatusKey = statusKey;
    inflight = false; paint();
    if (result?.status !== "saved" && result?.status !== "skipped") feedback(viaButton);
    if (closedWithFocus && !reopen && (typeof pbpIsVisibleFocusTarget !== "function" || !pbpIsVisibleFocusTarget(document.activeElement))) {
      restoreEditorSurfaceFocus(true);
    }
    if (reopen) return edit();
  }

  const isLocalDoc = (u) => typeof pbpIsLocalDocUrl === "function" && pbpIsLocalDocUrl(u);

  function updateDocumentMode(detail) {
    const local = isLocalDoc(detail?.url) || isLocalDoc(detail?.bookmarkUrl);
    document.body.toggleAttribute("data-local-document", local);
    return local;
  }

  window.pbpReaderBookmarkAction = function (action, focusTarget, viaButton = false) {
    if (!["edit", "save", "later", "archive"].includes(action)) return;
    if (document.body.hasAttribute("data-local-document")) { prompt("readerBookmarkLocal"); return; }
    if (!context) return;
    if (inflight) {
      if (statusKey === "readerBookmarkChecking") {
        retryAfterCheck = true;
        prompt("readerBookmarkWait");
      } else if (state.confirmed || statusKey === "readerBookmarkSaving") {
        feedback(viaButton);
      }
      return;
    }
    if (!context.bookmarkAccount) { prompt("bgSetToken"); return; }
    if (editorDirty() || (editor?.matches(":popover-open") && (action === "edit" || tagFix))) {
      if (!editor.matches(":popover-open")) {
        editorSource = document.activeElement;
        editor.showPopover();
      }
      if (action !== "edit" && !editorStatusKey) editorStatusKey = "readerBookmarkFinishEdit";
      paint();
      id(tagFix || focusTarget === "tags" ? "tags" : "title").focus();
      return;
    }
    if (action === "edit") return edit(focusTarget);
    if (editorBase) closeEditor();
    if (tagFix) return edit();
    if (action === "archive" && (!state.known || !state.bookmarked || !state.bookmark?.bookmarkId
        || typeof state.bookmark.archived !== "boolean" || state.account !== context.bookmarkAccount
        || editor?.matches(":popover-open"))) return;
    return save(action === "save" && state.known && state.bookmarked && state.bookmark?.toread ? "read" : action, null, viaButton);
  };

  document.addEventListener("keydown", event => {
    if (!event.key || event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229
        || event.ctrlKey || event.metaKey || event.altKey) return;
    const key = event.key.toLowerCase();
    const action = key === "s" ? (event.shiftKey ? "edit" : "save") : key === "l" && !event.shiftKey ? "later" : "";
    if (!action) return;
    const active = document.activeElement;
    if (active?.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(active?.tagName || "")
        || document.querySelector("dialog[open], .modal.open")) return;
    for (const pop of document.querySelectorAll(":popover-open")) {
      if (pop.contains(active) || (pop.id !== "pb-hl-bar" && !window.pbpExplainPopoverPinned?.(pop))) return;
    }
    event.preventDefault(); window.pbpReaderBookmarkAction(action);
  });

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type !== "PBP_READER_BOOKMARK_COMMAND" || sender?.id !== chrome.runtime.id
        || sender.tab || !["save", "later"].includes(message.action)) return;
    if (sender.url && sender.url !== chrome.runtime.getURL("background.js")) return;
    window.pbpReaderBookmarkAction(message.action); sendResponse({ ok: true });
  });

  function bookmarkContext(detail, bookmarkAccount) {
    if (!detail) return null;
    const { url, bookmarkUrl, title, bookmark } = detail;
    return { url, bookmarkUrl, title, bookmark, bookmarkAccount };
  }

  document.addEventListener("pbp:rendered", event => {
    // Current render events carry the library owner in account. Older events
    // supplied only the bookmark connection there. An empty connection is valid.
    const next = bookmarkContext(event.detail, event.detail?.bookmarkAccount ?? event.detail?.account);
    if (updateDocumentMode(next)) {
      resetFeedback();
      closeEditor();
      generation++; recheckConnection = false; context = null; state = { known: false }; inflight = false; deleting = false; editorStatusKey = ""; tagFix = null;
      if (id("section")) id("section").hidden = true;
      if (id("footer")) id("footer").hidden = true;
      return;
    }
    // A second render of the same article must not unlock an in-flight write.
    if (context?.url === next?.url && (context?.bookmarkUrl || context?.url) === (next?.bookmarkUrl || next?.url)
        && context?.bookmarkAccount === next?.bookmarkAccount) return;
    resetFeedback();
    closeEditor();
    generation++; recheckConnection = false; context = next; state = { known: false }; inflight = true; deleting = false; editorStatusKey = ""; tagFix = null;
    mount();
    if (id("section")) id("section").hidden = false;
    if (id("footer")) id("footer").hidden = false;
    // No bookmark connection: nothing to look up. The buttons stay disabled and
    // the bar says where to connect (it is not an account switch).
    if (!context?.bookmarkAccount) { inflight = false; showStatus("bgSetToken"); return; }
    checkBookmark();
  });
  // The same account with other connection settings (a new gateway, a rotated
  // token; a Connect that stores the same values writes bookmarkConnectMark): look the
  // address up once more so an earlier error
  // does not outlive the fix. A request in flight finishes first, then this looks again
  // unless the bar then shows that request's write outcome.
  document.addEventListener("pbp:bookmark-connection-changed", event => {
    if (!context?.bookmarkAccount || event.detail?.account !== context.bookmarkAccount) return;
    recheckConnection = true;
    recheckIfPending(true);
  });
  document.addEventListener("pbp:bookmark-account-changed", event => {
    resetFeedback();
    if (updateDocumentMode(event.detail)) {
      generation++; recheckConnection = false; context = null; state = { known: false }; inflight = false; deleting = false; editorStatusKey = ""; tagFix = null;
      closeEditor();
      if (id("section")) id("section").hidden = true;
      if (id("footer")) id("footer").hidden = true;
      return;
    }
    generation++; recheckConnection = false; context = bookmarkContext(event.detail, event.detail?.account); state = { known: false }; inflight = true; deleting = false; editorStatusKey = ""; tagFix = null;
    closeEditor();
    if (editor) for (const input of editor.querySelectorAll("input, textarea")) { input.value = ""; input.checked = false; }
    if (!context?.bookmarkAccount) { inflight = false; showStatus("bgSetToken"); return; }
    checkBookmark();
  });
})();
