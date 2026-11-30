// Durable Ask history. Article/session navigation is separate from the
// reader's limited model context; reading history never starts an AI request.
let _libAskOwner = null;
let _libAskRevision = 0;
let _libAskSessions = [];
let _libAskSelected = "";
let _libAskLoad = 0;
let _libAskMarkdown = null;
let _libAskRestoreOwner = null;
const _libAskOpening = new Set();
let _libAskRequestedSession = new URL(location.href).searchParams.get("askSession") || "";

function pbpLibAskSafeUrl(value) {
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href : "";
  } catch (_) { /* swallow-ok: non-URL source link rejected */ return ""; }
}
function pbpLibAskExternalUrl(value) {
  if (typeof pbpIsLocalDocUrl === "function" && pbpIsLocalDocUrl(value)) return "";
  return pbpLibAskSafeUrl(value);
}
function _pbpLibAskFold(text) {
  return text.normalize("NFKC").toLocaleLowerCase();
}
function _pbpLibAskExcerpt(value, needle) {
  const text = String(value || ""), folded = _pbpLibAskFold(text);
  let at = folded.indexOf(needle);
  if (at < 0) return "";
  // A ligature or combining sequence can shift an index in the folded string.
  // Map just this hit back to the source so its excerpt keeps the author's text.
  if (_pbpLibAskFold(text.slice(at, at + needle.length)) !== needle) {
    let lo = 0, hi = text.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (_pbpLibAskFold(text.slice(0, mid)).length <= at) lo = mid;
      else hi = mid - 1;
    }
    at = lo;
  }
  const before = text.slice(0, at).replace(/\s+/g, " ").trimStart();
  const after = text.slice(at).replace(/\s+/g, " ").trimEnd();
  const limit = 96;
  const tail = Array.from(after.slice(0, 2 * limit)).slice(0, limit);
  const head = Array.from(before.slice(-2 * limit)).slice(-Math.max(20, limit - tail.length));
  const left = head.join(""), right = tail.slice(0, limit - head.length).join("");
  return (left.length < before.length ? "…" : "") + left + right + (right.length < after.length ? "…" : "");
}
function pbpLibAskMatch(session, query) {
  const needle = _pbpLibAskFold(String(query || "").trim());
  if (!needle) return null;
  const replaced = new Set(session.records.map(record => record.replacesId).filter(Boolean));
  for (const previous of [false, true]) {
    for (const record of session.records) {
      if (replaced.has(record.id) !== previous) continue;
      const excerpt = _pbpLibAskExcerpt(record.q, needle) || _pbpLibAskExcerpt(pbpAiParseCites(record.a).body, needle);
      if (excerpt) return { recordId: record.id, excerpt };
    }
  }
  const excerpt = _pbpLibAskExcerpt(session.title, needle) || _pbpLibAskExcerpt(pbpLibAskExternalUrl(session.url), needle);
  return excerpt ? { recordId: "", excerpt } : null;
}
function pbpLibAskFilter(sessions, query, matches) {
  if (!String(query || "").trim()) return sessions.slice();
  return sessions.filter(session => {
    const match = pbpLibAskMatch(session, query);
    if (match) matches?.set(session.id, match);
    return !!match;
  });
}
function pbpLibAskFilename(session) {
  const title = session.title || session.records[0]?.q || pbpLibAskExternalUrl(session.url);
  if (typeof safeFilename === "function") {
    const name = safeFilename(title);
    if (name !== "untitled") return name + ".md";
  }
  // md-convert loads on demand. Match its filesystem rules, including its
  // byte budget, while using the Ask fallback only for an empty stem.
  const limit = value => {
    const encoder = new TextEncoder();
    let stem = "", chars = 0, bytes = 0;
    for (const ch of value) {
      bytes += encoder.encode(ch).length;
      if (++chars > 80 || bytes > 240) break;
      stem += ch;
    }
    return stem.replace(/[\s.]+$/g, "");
  };
  let stem = limit(String(title || "").replace(/[\\/?%*:|"<>#\x00-\x1F\x7F]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "_"));
  if (/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])(?: *\.| *$)/i.test(stem)) stem = limit("_" + stem);
  return (stem || "questions-and-answers") + ".md";
}
function pbpLibAskEvidence(record) {
  const rows = new Map();
  for (const cite of pbpAiParseCites(record.a).cites) rows.set(cite.p, { ...cite, state: "unverified", sourceUrl: "" });
  for (const cite of record.cites || []) rows.set(cite.p, { ...cite, state: "unverified", sourceUrl: "" });
  for (const source of record.evidence || []) rows.set(source.p, source);
  return [...rows.values()];
}
function pbpLibAskExport(session) {
  const extSessionUrl = pbpLibAskExternalUrl(session.url);
  const parts = [
    "# " + String(session.title || extSessionUrl || t("mdOcrLocalDocBadge")).replace(/[\r\n]/g, " "),
    ...(extSessionUrl ? ["<" + extSessionUrl.replace(/[<>\s]/g, encodeURIComponent) + ">"] : []),
  ];
  const replaced = new Set(session.records.map(record => record.replacesId).filter(Boolean));
  for (const record of session.records) {
    if (replaced.has(record.id)) parts.push("### " + t("askVersions"));
    parts.push("## " + record.q.replace(/[\r\n]/g, " "),
      [record.model, new Date(record.ts).toISOString()].filter(Boolean).join(" · "), pbpAiParseCites(record.a).body);
    for (const source of pbpLibAskEvidence(record)) {
      const state = source.state === "matched" ? "askExportMatched" : source.state === "source-changed" ? "askExportSourceChanged" : "askExportUnverified";
      const url = pbpLibAskExternalUrl(source.deepUrl || source.sourceUrl || session.url);
      parts.push("P" + source.p + "\n\n> " + String(source.quote || "").replace(/\n/g, "\n> ") +
        "\n\n" + t(state) + (url ? "\n\n<" + url.replace(/[<>\s]/g, encodeURIComponent) + ">" : ""));
    }
  }
  return parts.join("\n\n");
}
async function _pbpLibAskCurrentOwner() {
  const owner = await pbpVocabCurrentOwner();
  return owner === "ownerless" ? "" : owner;
}
async function _pbpLibAskCurrent(owner, revision) {
  return revision === _libAskRevision && owner === await _pbpLibAskCurrentOwner() && revision === _libAskRevision;
}
function _pbpLibAskStatus(message, bad = false) {
  const status = $id("ask-library-status");
  if (status) { status.textContent = message; status.classList.toggle("bad", bad); }
}
function _pbpLibAskElement(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}
function _pbpLibAskButton(icon, label, action, quiet = false) {
  const button = _pbpLibAskElement("button", "btn btn-sm" + (quiet ? " ghost" : ""));
  button.type = "button"; setBtnIcon(button, icon, t(label));
  button.addEventListener("click", action);
  return button;
}
async function _pbpLibAskEnsureMarkdown() {
  if (!_libAskMarkdown) _libAskMarkdown = (async () => {
    for (const [file, ready] of [["vendor/marked.min.js", () => typeof marked !== "undefined"],
      ["vendor/purify.min.js", () => typeof DOMPurify !== "undefined"],
      ["md-convert.js", () => typeof renderMarkdown === "function"]]) {
      if (ready()) continue;
      await new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = chrome.runtime.getURL(file); script.onload = resolve;
        script.onerror = () => { script.remove(); reject(new Error("history_renderer_unavailable")); };
        document.head.appendChild(script);
      });
    }
  })().catch(error => { _libAskMarkdown = null; throw error; });
  return _libAskMarkdown;
}
function _pbpLibAskAnswer(record) {
  const answer = _pbpLibAskElement("div", "ask-library-answer"); answer.dir = "auto";
  // The shared sanitizer remains the only HTML boundary. A template keeps
  // remote images inert while replacing them with their alternative text.
  const template = document.createElement("template");
  template.innerHTML = renderMarkdown(pbpAiParseCites(record.a).body);
  template.content.querySelectorAll("[id]").forEach((n) => n.removeAttribute("id"));
  for (const image of template.content.querySelectorAll("img")) image.replaceWith(document.createTextNode(image.alt || ""));
  for (const link of template.content.querySelectorAll("a")) {
    const safe = pbpLibAskExternalUrl(link.getAttribute("href"));
    if (safe) { link.href = safe; link.target = "_blank"; link.rel = "noopener noreferrer"; }
    else link.removeAttribute("href");
  }
  answer.append(template.content);
  return answer;
}
// Only the detail's own rounds are navigation targets; an answer can itself
// contain Markdown articles and disclosures.
const PBP_LIB_ASK_ROUNDS = ':scope > .ask-library-round, :scope > details[data-ask-versions="1"] > .ask-library-round';
function _pbpLibAskRenderDetail() {
  const host = $id("ask-library-detail"), cover = $id("ask-library-cover");
  if (!host || !cover) return;
  const session = _libAskSessions.find(row => row.id === _libAskSelected);
  const same = host.dataset.session === session?.id;
  const pane = $id("ask-library-detail-pane"), top = same ? pane.scrollTop : 0;
  const active = same && host.contains(document.activeElement) ? document.activeElement : null;
  const focusedButton = active?.matches("button") ? [...host.querySelectorAll("button")].indexOf(active) : -1;
  const previousVersions = same ? host.querySelector(':scope > details[data-ask-versions="1"]') : null;
  const disclosures = new Map();
  if (same) {
    for (const round of host.querySelectorAll(PBP_LIB_ASK_ROUNDS)) {
      // Within one immutable record the order of answer and evidence disclosures is stable.
      disclosures.set(round.dataset.recordId, [...round.querySelectorAll("details")].map(el => ({
        open: el.open, focused: el.querySelector(":scope > summary") === active,
      })));
    }
  }
  let focusTarget;
  host.dataset.session = session?.id || "";
  host.replaceChildren(); host.hidden = !session; cover.hidden = !!session;
  if (!session) return;
  const back = _pbpLibAskButton("arrowLeft", "libraryBack", () => {
    document.body.classList.remove("lib-narrow-ask");
    $id("ask-library-list").querySelector('[aria-current="true"]')?.focus({ preventScroll: true });
  }, true);
  back.classList.add("ask-library-back"); host.append(back);
  const extUrl = pbpLibAskExternalUrl(session.url);
  const title = _pbpLibAskElement("h2", "ask-library-title", session.title || extUrl || t("mdOcrLocalDocBadge")); title.dir = "auto";
  const link = extUrl ? _pbpLibAskElement("a", "ask-library-source", extUrl) : _pbpLibAskElement("p", "ask-library-source", t("mdOcrLocalDocBadge"));
  if (extUrl) { link.href = extUrl; link.target = "_blank"; link.rel = "noopener noreferrer"; }
  const actions = _pbpLibAskElement("div", "ask-library-actions");
  const continueButton = _pbpLibAskButton("messageSquareText", "askContinueConversation", event => _pbpLibAskContinue(session, event.currentTarget));
  continueButton.disabled = _libAskOpening.has(_libAskOwner + "\n" + session.id);
  actions.append(continueButton,
    _pbpLibAskButton("download", "askExportConversation", () => _pbpLibAskDownload(session), true),
    _pbpLibAskButton("copy", "askCopyThread", () => _pbpLibAskCopy(session), true));
  host.append(title, link, actions);
  const replaced = new Set(session.records.map(record => record.replacesId).filter(Boolean));
  const makeRound = record => {
    const round = _pbpLibAskElement("article", "ask-library-round");
    round.dataset.recordId = record.id;
    const question = _pbpLibAskElement("h3", "ask-library-question", record.q); question.dir = "auto";
    const metadata = _pbpLibAskElement("p", "ask-library-stamp", [pbpLibFormatDay(record.ts), pbpLibFormatTime(record.ts), record.model].filter(Boolean).join(" · "));
    round.append(question, metadata, _pbpLibAskAnswer(record));
    const evidence = pbpLibAskEvidence(record);
    if (evidence.length) {
      const details = _pbpLibAskElement("details", "ask-library-evidence");
      const summary = _pbpLibAskElement("summary");
      const icon = _pbpLibAskElement("span", "btn-ic"); icon.innerHTML = PBP_ICONS.chevronDown;
      summary.append(document.createTextNode(t("askExportSources")), icon); details.append(summary);
      for (const source of evidence) {
        const quote = _pbpLibAskElement("blockquote", "", source.quote); quote.dir = "auto";
        const key = source.state === "matched" ? "askExportMatched" : source.state === "source-changed" ? "askExportSourceChanged" : "askExportUnverified";
        const note = _pbpLibAskElement("p", "ask-library-stamp", "P" + source.p + " · " + t(key));
        const url = pbpLibAskExternalUrl(source.deepUrl || source.sourceUrl || session.url);
        if (url) { const a = _pbpLibAskElement("a", "", t("askOpenSource")); a.href = url; a.target = "_blank"; a.rel = "noopener noreferrer"; note.append(" ", a); }
        details.append(quote, note);
      }
      round.append(details);
    }
    const saved = disclosures.get(record.id);
    round.querySelectorAll("details").forEach((detail, index) => {
      detail.open = !!saved?.[index]?.open;
      if (saved?.[index]?.focused) focusTarget = detail.querySelector(":scope > summary");
    });
    return round;
  };
  for (const record of session.records.filter(row => !replaced.has(row.id))) host.append(makeRound(record));
  const earlier = session.records.filter(row => replaced.has(row.id));
  if (earlier.length) {
    const versions = _pbpLibAskElement("details", "ask-library-evidence");
    versions.dataset.askVersions = "1"; versions.open = !!previousVersions?.open;
    const summary = _pbpLibAskElement("summary", "", t("askVersions"));
    if (active && active === previousVersions?.querySelector(":scope > summary")) focusTarget = summary;
    const icon = _pbpLibAskElement("span", "btn-ic"); icon.innerHTML = PBP_ICONS.chevronDown; summary.append(icon);
    versions.append(summary, ...earlier.map(makeRound)); host.append(versions);
  }
  const remove = _pbpLibAskButton("cross", "askDeleteConversation", event => _pbpLibAskDelete(session, event.currentTarget), true);
  remove.classList.add("danger", "ask-library-delete"); host.append(remove);
  pane.scrollTop = top;
  if (focusedButton >= 0) focusTarget = host.querySelectorAll("button")[focusedButton];
  focusTarget?.focus({ preventScroll: true });
}
// Render cap, the notes and vocabulary lists' contract (library-notes.js's
// PBP_NOTES_RENDER_BATCH): a heavy Ask user has hundreds of sessions and every
// one is a button plus a listener, rebuilt on each keystroke in the search box.
// Reset by whatever changes WHICH sessions exist (search, owner), kept across a
// background refresh so it never collapses what was expanded.
const PBP_ASK_RENDER_BATCH = 100;
let _libAskRenderLimit = PBP_ASK_RENDER_BATCH;
function _pbpLibAskSelect(button, session, recordId) {
  _libAskSelected = session.id;
  for (const row of $id("ask-library-list").querySelectorAll(".ask-library-hit")) {
    const on = row === button;
    row.tabIndex = on ? 0 : -1;
    if (on) row.setAttribute("aria-current", "true"); else row.removeAttribute("aria-current");
  }
  document.body.classList.add("lib-narrow-ask");
  _pbpLibAskRenderDetail();
  const pane = $id("ask-library-detail-pane");
  const target = recordId && [...$id("ask-library-detail").querySelectorAll(PBP_LIB_ASK_ROUNDS)]
    .find(round => round.dataset.recordId === recordId);
  if (target) {
    const versions = target.closest('details[data-ask-versions="1"]');
    if (versions) versions.open = true;
    target.scrollIntoView({ block: "start", inline: "nearest" });
  } else pane.scrollTop = 0;
  if (matchMedia("(max-width: 860px)").matches) $id("ask-library-detail").querySelector("button")?.focus({ preventScroll: true });
  else button.focus({ preventScroll: true });
}
// Same control as the notes list's: .btn.btn-sm.ghost.vocab-load-more, the same
// locale keys, a sibling of the list that leaves the DOM when nothing is left.
function _pbpLibAskSyncLoadMore(remaining) {
  const list = $id("ask-library-list"), existing = $id("ask-load-more");
  if (!list || remaining <= 0) { existing?.remove(); return; }
  const more = existing || document.createElement("button");
  if (!existing) {
    more.type = "button"; more.id = "ask-load-more"; more.className = "btn btn-sm ghost vocab-load-more";
    more.addEventListener("click", _pbpLibAskLoadMore);
  }
  const next = Math.min(PBP_ASK_RENDER_BATCH, remaining);
  more.textContent = t(pbpLibCountKey(next, "vocabLoadMoreOne", "vocabLoadMore"), String(next));
  if (more.previousElementSibling !== list) list.after(more);
}
function _pbpLibAskLoadMore() {
  const appendedAt = $id("ask-library-list").querySelectorAll(".ask-library-hit").length;
  _libAskRenderLimit += PBP_ASK_RENDER_BATCH;
  _pbpLibAskRenderList();
  // The last click removes the button it came from and focus would fall to <body>:
  // hand it to the first row this click appended, with the tab stop.
  if ($id("ask-load-more")) return;
  const rows = [...$id("ask-library-list").querySelectorAll(".ask-library-hit")];
  const target = rows[appendedAt]; if (!target) { $id("ask-library-search")?.focus({ preventScroll: true }); return; }
  for (const row of rows) row.tabIndex = row === target ? 0 : -1;
  target.focus({ preventScroll: true });
}
function _pbpLibAskRenderCount(shown, articles, filtered) {
  const count = $id("ask-library-count"), total = _libAskSessions.length;
  if (!count) return;
  count.parentElement.hidden = !total;
  if (!total) { pbpLibRenderCount(count, [], ""); return; }
  const parts = (visible, all, one, many) => {
    const key = pbpLibCountKey(all, one, many);
    return filtered ? pbpLibSplitCount((n, m) => t(key, n + " / " + m), [String(visible), String(all)])
      : pbpLibSplitCount(n => t(key, n), [String(all)]);
  };
  const allArticles = filtered ? new Set(_libAskSessions.map(session => session.url)).size : articles;
  const items = [parts(shown, total, "askHistoryConversationsOne", "askHistoryConversations"),
    parts(articles, allArticles, "askHistoryArticlesOne", "askHistoryArticles")];
  pbpLibRenderCount(count, items, items.map(item => item.map(part => part.text).join("")).join(" · "));
}
function _pbpLibAskRenderList(resetLimit) {
  const list = $id("ask-library-list"); if (!list) return;
  if (resetLimit === true) _libAskRenderLimit = PBP_ASK_RENDER_BATCH;
  const search = $id("ask-library-search"), query = search?.value.trim() || "";
  const matches = new Map();
  const matched = pbpLibAskFilter(_libAskSessions, query, matches);
  // Group by article BEFORE capping: sessions of one article are not adjacent in time
  // order, so capping first would slot a later batch into an earlier article's group
  // (mid-list) instead of appending it.
  const byArticle = new Map();
  for (const session of matched) { if (!byArticle.has(session.url)) byArticle.set(session.url, []); byArticle.get(session.url).push(session); }
  const rows = [].concat(...byArticle.values());
  _pbpLibAskRenderCount(rows.length, byArticle.size, !!query);
  const selectedAt = rows.findIndex(row => row.id === _libAskSelected);
  const hasSelected = selectedAt >= 0;
  // A selection beyond the cap pulls the cap out to it, or the list would show nothing current.
  if (selectedAt >= _libAskRenderLimit) _libAskRenderLimit = selectedAt + 1;
  const shown = rows.slice(0, _libAskRenderLimit);
  const focusedId = list.contains(document.activeElement) ? document.activeElement.dataset.session : "";
  list.replaceChildren();
  const articles = new Map();
  for (const session of shown) { if (!articles.has(session.url)) articles.set(session.url, []); articles.get(session.url).push(session); }
  for (const sessions of articles.values()) {
    const heading = _pbpLibAskElement("h3", "ask-library-page", sessions[0].title || pbpLibAskExternalUrl(sessions[0].url) || t("mdOcrLocalDocBadge")); heading.dir = "auto"; list.append(heading);
    for (const session of sessions) {
      const button = _pbpLibAskElement("button", "ask-library-hit"); button.type = "button"; button.dataset.session = session.id;
      button.tabIndex = session.id === _libAskSelected || (!hasSelected && session === rows[0]) ? 0 : -1;
      if (session.id === _libAskSelected) button.setAttribute("aria-current", "true");
      const question = _pbpLibAskElement("span", "ask-library-question", session.records[0]?.q || session.title); question.dir = "auto";
      button.append(question);
      const match = matches.get(session.id);
      if (match) {
        const snippet = _pbpLibAskElement("span", "ask-library-snippet", match.excerpt);
        snippet.dir = "auto"; button.append(snippet);
      }
      button.append(_pbpLibAskElement("span", "ask-library-stamp", pbpLibFormatDay(session.updatedAt) + " · " + pbpLibFormatTime(session.updatedAt)));
      button.addEventListener("click", () => _pbpLibAskSelect(button, session, match?.recordId)); list.append(button);
    }
  }
  _pbpLibAskSyncLoadMore(rows.length - shown.length);
  if (focusedId) [...list.querySelectorAll("button")].find(row => row.dataset.session === focusedId)?.focus({ preventScroll: true });
  const empty = $id("ask-library-empty"); empty.hidden = !!rows.length;
  empty.textContent = t(_libAskSessions.length ? "askHistoryNoResults" : "askHistoryEmpty");
  if (_libAskSessions.length && !rows.length) {
    const clear = _pbpLibAskElement("button", "btn btn-sm ghost", t("askHistoryClearSearch"));
    clear.type = "button"; clear.addEventListener("click", () => {
      search.value = ""; _pbpLibAskRenderList(true); search.focus({ preventScroll: true });
    });
    empty.append(clear);
  }
}
async function pbpLibAskRefresh() {
  if (!$id("view-ask") || $id("view-ask").hidden) return;
  const run = ++_libAskLoad, revision = _libAskRevision;
  try {
    const owner = await _pbpLibAskCurrentOwner();
    if (revision !== _libAskRevision || run !== _libAskLoad) return;
    if (_libAskOwner !== owner) { _libAskOwner = owner; _libAskSessions = []; _libAskSelected = ""; _pbpLibAskRenderList(true); _pbpLibAskRenderDetail(); }
    _pbpLibAskStatus(t("askHistoryLoading"));
    const [sessions] = await Promise.all([pbpAskArchiveRead({ owner }), _pbpLibAskEnsureMarkdown()]);
    if (run !== _libAskLoad || !await _pbpLibAskCurrent(owner, revision)) return;
    _libAskSessions = sessions;
    if (_libAskRequestedSession && sessions.some(session => session.id === _libAskRequestedSession)) {
      _libAskSelected = _libAskRequestedSession; _libAskRequestedSession = ""; document.body.classList.add("lib-narrow-ask");
    }
    if (!sessions.some(session => session.id === _libAskSelected)) {
      _libAskSelected = ""; document.body.classList.remove("lib-narrow-ask");
    }
    _pbpLibAskRenderList(); _pbpLibAskRenderDetail(); _pbpLibAskStatus("");
  } catch (error) {
    console.warn("[library] Ask history read failed:", error?.name, error?.code || "storage");
    if (run === _libAskLoad) _pbpLibAskStatus(t("askHistoryLoadFailed"), true);
  }
}
async function _pbpLibAskRestore(force = false) {
  const revision = _libAskRevision;
  try {
    const owner = await _pbpLibAskCurrentOwner();
    if (revision !== _libAskRevision || (!force && _libAskRestoreOwner === owner)) return;
    _libAskRestoreOwner = owner;
    const result = await chrome.runtime.sendMessage({ type: "PBP_ASK_ARCHIVE_RESTORE", owner });
    if (!await _pbpLibAskCurrent(owner, revision)) return;
    if (result?.ok && result.connected) await pbpLibAskRefresh();
    // Connection failures remain visible in the shared Drive status. The
    // local archive stays readable while the existing queue retries.
  } catch (error) { console.warn("[library] Ask history restore failed:", error?.name); }
}
async function _pbpLibAskCopy(session) {
  const owner = _libAskOwner, revision = _libAskRevision;
  try { if (!await _pbpLibAskCurrent(owner, revision)) return; await navigator.clipboard.writeText(pbpLibAskExport(session)); if (await _pbpLibAskCurrent(owner, revision)) _pbpLibAskStatus(t("askCopied")); }
  catch (error) { console.warn("[library] Ask copy failed:", error?.name); if (revision === _libAskRevision) _pbpLibAskStatus(t("askHistoryActionFailed"), true); }
}
async function _pbpLibAskDownload(session) {
  const owner = _libAskOwner, revision = _libAskRevision;
  if (!await _pbpLibAskCurrent(owner, revision)) return;
  const url = URL.createObjectURL(new Blob([pbpLibAskExport(session)], { type: "text/markdown;charset=utf-8" }));
  const anchor = document.createElement("a"); anchor.href = url; anchor.download = pbpLibAskFilename(session);
  anchor.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function _pbpLibAskDelete(session, anchor) {
  const owner = _libAskOwner, revision = _libAskRevision;
  showConfirmPopover(anchor, { msg: t("askDeleteConversationTitle"), subject: session.records[0]?.q || session.title || pbpLibAskExternalUrl(session.url) || t("mdOcrLocalDocBadge"),
    detail: t("askDeleteConversationDetail"), yesText: t("delete"), noText: t("askClearNo"),
    onConfirm: async () => {
      try {
        if (!await _pbpLibAskCurrent(owner, revision)) return;
        await pbpAskArchiveDelete({ owner, sessionId: session.id, isCurrent: () => revision === _libAskRevision && owner === _libAskOwner });
        if (!await _pbpLibAskCurrent(owner, revision)) return;
        _libAskSelected = ""; document.body.classList.remove("lib-narrow-ask"); await pbpLibAskRefresh(); $id("ask-library-search")?.focus({ preventScroll: true });
      } catch (error) { console.warn("[library] Ask delete failed:", error?.name); if (revision === _libAskRevision) _pbpLibAskStatus(t("askHistoryActionFailed"), true); }
    } });
}
async function _pbpLibAskContinue(session, button) {
  const owner = _libAskOwner, revision = _libAskRevision, url = pbpLibAskSafeUrl(session.url);
  const openingKey = owner + "\n" + session.id;
  if (!url || button.disabled || _libAskOpening.has(openingKey)) return;
  _libAskOpening.add(openingKey);
  button.disabled = true;
  let key = "";
  try {
    if (!await _pbpLibAskCurrent(owner, revision)) return;
    const isLocalDoc = typeof pbpIsLocalDocUrl === "function" && pbpIsLocalDocUrl(url);
    const isOcrCandidate = !isLocalDoc && typeof pbpIsOcrCandidateUrl === "function" && pbpIsOcrCandidateUrl(url);
    if (isLocalDoc || isOcrCandidate) {
      let urlClean = SETTINGS_DEFAULTS.urlClean, cleanFailed = false;
      if (!isLocalDoc) {
        try { urlClean = (await (await getSettingsStorage()).get({ urlClean })).urlClean; }
        catch (error) { cleanFailed = true; console.warn("[library] urlClean read failed:", error?.name, error?.message); }
      }
      let account = "";
      try { account = (await pbpReadBookmarkConnection()).account || ""; }
      catch (error) { console.warn("[library] bookmark connection read failed:", error?.name, error?.message); }
      if (!await _pbpLibAskCurrent(owner, revision)) return;
      key = crypto.randomUUID();
      await chrome.storage.local.set({
        ["md_preview_data_" + key]: {
          pending: true,
          ...(isLocalDoc ? { localOcrReopen: true } : { ocrCachedReopen: true }),
          engine: "local",
          source: "deepseek-ocr",
          tabId: null,
          url,
          baseUrl: isLocalDoc ? "" : url,
          sourceTabUrl: url,
          bookmarkUrl: isLocalDoc ? "" : (cleanFailed ? url : pbpBookmarkLookupUrl(url, urlClean)),
          title: session.title,
          sourceIncognito: false,
          account,
          tags: [],
          description: "",
          ts: Date.now()
        }
      });
      if (!await _pbpLibAskCurrent(owner, revision)) return;
      const videoQ = (typeof pbpVideoDetect === "function" && pbpVideoDetect(url)) ? "&video=1" : "";
      await chrome.tabs.create({ url: chrome.runtime.getURL("md-preview.html") + "?k=" + key + "&askSession=" + encodeURIComponent(session.id) + videoQ });
      key = "";
      return;
    }
    const origin = new URL(url).origin + "/*";
    let allowed = await chrome.permissions.contains({ origins: [origin] });
    if (!await _pbpLibAskCurrent(owner, revision)) return;
    if (!allowed) allowed = await chrome.permissions.request({ origins: [origin] });
    if (!await _pbpLibAskCurrent(owner, revision)) return;
    if (!allowed) { _pbpLibAskStatus(t("askHistoryPermissionNeeded"), true); return; }
    const tabs = await chrome.tabs.query({ url });
    if (!await _pbpLibAskCurrent(owner, revision)) return;
    let tab = tabs.find(row => row.url === url && !row.incognito);
    if (!tab) tab = await chrome.tabs.create({ url, active: false });
    if (!await _pbpLibAskCurrent(owner, revision)) return;
    if (tab.status !== "complete") await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => finish(new Error("source_load_timeout")), 30000);
      const listener = (id, change) => { if (id === tab.id && change.status === "complete") finish(); };
      function finish(error) { clearTimeout(timeout); chrome.tabs.onUpdated.removeListener(listener); error ? reject(error) : resolve(); }
      chrome.tabs.onUpdated.addListener(listener);
      chrome.tabs.get(tab.id).then(current => { if (current.status === "complete") finish(); }, finish);
    });
    if (!await _pbpLibAskCurrent(owner, revision)) return;
    const current = await chrome.tabs.get(tab.id);
    if (!await _pbpLibAskCurrent(owner, revision) || current.url !== url) throw new Error("source_changed");
    // The reader's bookmark bar looks up and saves under the address the
    // toolbar icon asks about (pbpBookmarkLookupUrl); url stays the archived
    // page address so highlights keep their key.
    // A failed read only costs the cleaned address: the reader still opens.
    // An unreadable setting leaves the page address untouched.
    let urlClean = SETTINGS_DEFAULTS.urlClean, cleanFailed = false;
    try { urlClean = (await (await getSettingsStorage()).get({ urlClean })).urlClean; }
    catch (error) { cleanFailed = true; console.warn("[library] urlClean read failed:", error?.name, error?.message); }
    // The slot's account is the bookmark connection (as the popup hands over),
    // not the library owner; the reader retires the slot's bookmark data when
    // it differs from the current connection.
    let account = "";
    try { account = (await pbpReadBookmarkConnection()).account || ""; }
    catch (error) { console.warn("[library] bookmark connection read failed:", error?.name, error?.message); }
    if (!await _pbpLibAskCurrent(owner, revision)) return;
    key = crypto.randomUUID();
    await chrome.storage.local.set({ ["md_preview_data_" + key]: { pending: true, engine: "local", source: "local", tabId: tab.id,
      url, baseUrl: url, sourceTabUrl: url, bookmarkUrl: cleanFailed ? url : pbpBookmarkLookupUrl(url, urlClean), title: session.title, sourceIncognito: false, account, tags: [], description: "", ts: Date.now() } });
    if (!await _pbpLibAskCurrent(owner, revision)) return;
    // video=1 lets md-preview-theme-early.js apply the video dark default
    // before first paint, as the popup and the shortcut do.
    const videoQ = (typeof pbpVideoDetect === "function" && pbpVideoDetect(url)) ? "&video=1" : "";
    await chrome.tabs.create({ url: chrome.runtime.getURL("md-preview.html") + "?k=" + key + "&askSession=" + encodeURIComponent(session.id) + videoQ });
    key = "";
  } catch (error) { console.warn("[library] Ask reader open failed:", error?.name); if (revision === _libAskRevision) _pbpLibAskStatus(t("askHistoryOpenFailed"), true); }
  finally {
    _libAskOpening.delete(openingKey);
    button.disabled = false;
    if (revision === _libAskRevision && owner === _libAskOwner && $id("ask-library-detail")?.dataset.session === session.id) {
      const currentButton = $id("ask-library-detail").querySelector(".ask-library-actions button");
      if (currentButton) currentButton.disabled = false;
    }
    if (key) try { await chrome.storage.local.remove("md_preview_data_" + key); }
    catch (error) { console.warn("[library] Ask preview cleanup failed:", error?.name); }
  }
}
function pbpLibAskRouteListKey(event) {
  if (!["ArrowUp", "ArrowDown", "Home", "End", "Delete", "Backspace"].includes(event.key) || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || event.defaultPrevented || event.isComposing) return;
  if (pbpLibIsTypingTarget(document.activeElement) || document.querySelector(".confirm-popover, :popover-open")) return;
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest("#ask-library-list") || target?.closest(PBP_LIB_OWN_KEYS_SELECTOR)) return;
  const row = $id("ask-library-list")?.querySelector('[aria-current="true"], [tabindex="0"]');
  if (!row?.getClientRects().length) return;
  event.preventDefault(); row.focus({ preventScroll: true });
  row.dispatchEvent(new KeyboardEvent("keydown", { key: event.key, bubbles: true, cancelable: true }));
}

document.addEventListener("pbp-lib-view", event => {
  if (event.detail?.view === "ask") { pbpLibAskRefresh(); _pbpLibAskRestore(); }
});
document.addEventListener("DOMContentLoaded", () => {
  $id("ask-library-search")?.addEventListener("input", () => {
    pbpLibQuietCount($id("ask-library-count"));
    _pbpLibAskRenderList(true);
  });
  $id("ask-library-retry")?.addEventListener("click", () => { pbpLibAskRefresh(); _pbpLibAskRestore(true); });
  $id("ask-library-list")?.addEventListener("keydown", event => {
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || event.defaultPrevented || event.isComposing) return;
    const rows = [...$id("ask-library-list").querySelectorAll("button")], index = rows.indexOf(event.target);
    if (index >= 0 && ["Delete", "Backspace"].includes(event.key)) {
      const session = _libAskSessions.find(row => row.id === event.target.dataset.session);
      if (session) { event.preventDefault(); _pbpLibAskDelete(session, event.target); } return;
    }
    if (index < 0 || !["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    event.preventDefault(); const next = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1 : Math.max(0, Math.min(rows.length - 1, index + (event.key === "ArrowUp" ? -1 : 1)));
    rows[next].focus(); rows[next].click();
  });
});
if (typeof chrome !== "undefined") {
  chrome.storage?.onChanged?.addListener(changes => {
    if (!changes.personalLibraryAccount && !changes.optSyncEnabled && !changes.syncApiKeys) return;
    _libAskRevision++; _libAskLoad++; _libAskOwner = null; _libAskRestoreOwner = null; _libAskSessions = []; _libAskSelected = "";
    document.body.classList.remove("lib-narrow-ask");
    _pbpLibAskRenderList(true); _pbpLibAskRenderDetail(); pbpLibAskRefresh();
    if (!$id("view-ask")?.hidden) _pbpLibAskRestore();
  });
  chrome.runtime?.onMessage?.addListener(message => {
    if (["PBP_ASK_ARCHIVE_SYNCED", "PBP_ASK_ARCHIVE_DIRTY"].includes(message?.type) && message.owner === _libAskOwner) pbpLibAskRefresh();
  });
}
