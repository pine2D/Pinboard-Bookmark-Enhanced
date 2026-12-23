// ============================================================
// Pinboard Bookmark Enhanced - md-preview reading-UX small features:
// footnote popover (R3), in-doc search (R4), and the "?" keyboard-
// shortcuts help popover (spec sec.5). Loaded ONLY by md-preview.html,
// AFTER md-ask.js and md-highlight.js (md-preview.html script tags) --
// the DOM wiring section below calls _pbpAskFlash (md-ask.js) and
// pbpTrPeekPopPos (md-translate.js) directly, every such call typeof-
// guarded so load-order or a partial-load failure in either file
// degrades this file silently rather than throwing (md-highlight.js
// already calls _pbpAskFlash unguarded since it loads strictly after
// md-ask.js -- this file is deliberately more defensive per the batch
// plan). Design: docs/superpowers/specs/
// 2026-07-06-reading-experience-batch-design.md section 3 (R3
// footnotes), section 4 (R4 search), section 5 (keyboard help). These
// three small, independent reading-UX features share this ONE file
// (spec sec.8: these three reading-UX small pieces live together in one
// file, same family) rather than three files, mirroring the
// by-subsystem-not-by-feature file split
// md-ask.js/md-translate.js/md-highlight.js already use. This task
// creates the file with the footnote feature (pbpFnHrefParse +
// _pbpFnInit); later tasks append the search and keyboard-help
// features against the two section markers and the bootstrap block
// below -- do not rename or move them.
// ============================================================

// ---- pure section (no DOM/chrome/fetch; loadable standalone for file://
// tests) ----

// R3 (spec sec.3): parse a footnote-family href into {kind, id} or null.
// Defuddle normalizes every source site's footnote markup into two id-
// bearing shapes -- REF: <sup id="fnref:N"><a href="#fn:N">N</a></sup>,
// DEF backref: <a href="#fnref:N" class="footnote-backref"> (a footnote
// cited more than once appends "-2"/"-3"... to the backref id) -- but
// BOTH the sup's and the li's own id attributes are lost in this app's
// Turndown-then-marked round-trip (spec sec.0 R3: Turndown's default
// <sup>/<li> handling drops non-content attributes; DOMPurify's own
// id-strip hook in md-convert.js would strip them again even if
// Turndown kept them). Only the href VALUES survive (they're plain
// markdown link syntax) -- so this parser is the entire cross-reference
// mechanism: kind "ref" is a body citation link (#fn:N), kind "backref"
// is the return link inside a definition <li> (#fnref:N, occurrence
// suffix stripped since the REF side never carries it -- that
// per-occurrence id is exactly what's lost, so DEF->REF can only ever
// resolve to the base id (spec sec.3: jump to the first occurrence in
// the body, a documented, accepted limitation).
// Anything not matching either shape (including non-string input)
// returns null so a caller can leave native anchor behavior alone.
function pbpFnHrefParse(href) {
  const s = typeof href === "string" ? href : "";
  const backref = /^#fnref:(.+)$/.exec(s);
  if (backref) return { kind: "backref", id: backref[1].replace(/-\d+$/, "") };
  const ref = /^#fn:(.+)$/.exec(s);
  if (ref) return { kind: "ref", id: ref[1] };
  return null;
}

// Reader typography tier maps/sanitizer/apply (PBP_TYPO_FONT_SCALES,
// PBP_TYPO_LEADINGS, pbpTypoSanitize, pbpTypoApplyVars) live in shared.js, NOT
// here: md-preview.js applies the stored tiers BEFORE its first render, and
// this file is a LATER defer script -- defining them here was a real
// load-order race (Codex acceptance). The runtime "Aa" panel below consumes
// them as globals.

// ---- R4: in-document search match enumeration (pure, no DOM) ----
// Case-insensitive, non-overlapping consecutive occurrences of `query`
// inside `text`, capped at `cap` results. Offsets are into `text` as-is
// (toLowerCase() is length-preserving for the overwhelming common case;
// exotic Unicode casefolding that changes length is a known, accepted
// limitation -- same category of simplification the codebase already
// accepts elsewhere, e.g. pbpAiFuzzyFind's ASCII-oriented matching).
function pbpSearchEnumerate(text, query, cap) {
  const out = [];
  if (typeof text !== "string" || typeof query !== "string" || !query.length) return out;
  const limit = (typeof cap === "number" && cap > 0) ? cap : 0;
  if (limit <= 0) return out;
  const hay = text.toLowerCase();
  const needle = query.toLowerCase();
  let from = 0;
  while (out.length < limit) {
    const idx = hay.indexOf(needle, from);
    if (idx === -1) break;
    out.push({ start: idx, end: idx + needle.length });
    from = idx + needle.length;
  }
  return out;
}

// ---- R4 (regex toggle): same enumeration contract as pbpSearchEnumerate,
// but the needle is a user-typed regular expression instead of a literal
// substring. Distinct failure mode: an invalid pattern (new RegExp(pattern,
// "gi") throws) returns null so the caller can tell "bad pattern" apart
// from "valid pattern, zero matches" (empty array); every other input
// guard mirrors pbpSearchEnumerate exactly (non-string text, empty
// pattern, cap<=0 all return []). This runs the user's own pattern against
// their own page -- the same trust boundary an editor's find-in-file regex
// box (VS Code, ...) already accepts, so catastrophic-backtracking risk
// here is accepted the same way, not a model-facing surface.
function pbpSearchEnumerateRegex(text, pattern, cap) {
  const out = [];
  if (typeof text !== "string" || typeof pattern !== "string" || !pattern.length) return out;
  const limit = (typeof cap === "number" && cap > 0) ? cap : 0;
  if (limit <= 0) return out;
  let re;
  try { re = new RegExp(pattern, "gi"); } catch (_) { /* swallow-ok: invalid user regex syntax is handled as non-matching search input */  return null; }
  let m;
  while (out.length < limit && (m = re.exec(text))) {
    if (m[0].length === 0) { re.lastIndex++; continue; } // zero-length match guard: advance, don't push (prevents infinite loop, e.g. "x*")
    out.push({ start: m.index, end: m.index + m[0].length });
  }
  return out;
}

// ---- R9 (spec 2): scroll-restore anchor picker ----
// Pure math only -- the caller (md-preview.js) does the live DOM measuring
// (getBoundingClientRect per block, view-aware via trOnlyScrollTarget) and
// hands the resulting {top, bottom} list in here. rects are VIEWPORT-
// relative (0 = current top of the viewport), the same convention
// getBoundingClientRect() itself uses -- exactly what md-preview.js's own
// pbpScrollMapBlocks "topmost visible block" scan already assumes for its
// `bottom > 0` test, copied here. Returns { n, frac } (n is 1-based,
// matching data-pb / data-pb-tr) or null when there is nothing to anchor to.
function pbpReaderPickScrollAnchor(rects) {
  if (!Array.isArray(rects) || !rects.length) return null;
  let idx = rects.findIndex((r) => r && r.bottom > 0);
  if (idx === -1) idx = rects.length - 1;
  const r = rects[idx];
  if (!r) return null;
  const h = r.bottom - r.top;
  const frac = h > 0 ? Math.min(Math.max(-r.top / h, 0), 1) : 0;
  return { n: idx + 1, frac };
}

// ---- H6 (spec sec.2): note-text search matching, pure ----
// Filters `items` (the pbpHlCurrentItems() shape: array of {id, note, ...})
// down to the ids whose `note` field matches `query`. Literal mode
// (isRegex falsy) = case-insensitive indexOf on item.note, same
// case-folding convention as pbpSearchEnumerate. Regex mode compiles
// `query` as `new RegExp(query, "i")` and .test()s it against the note --
// an invalid pattern returns null, the same "tell bad pattern apart from
// zero matches" contract pbpSearchEnumerateRegex uses (the _pbpSearchRun
// caller never even reaches this path on an invalid pattern -- its own
// compile-once check already short-circuits the whole run before the
// note pass runs; this null return is for direct/unit-test callers and
// defense in depth). An item whose `note` is not a string (missing,
// undefined, non-string) is silently skipped -- it can never be a hit,
// not an error; an item with note === "" is not specially skipped either,
// it simply never matches a non-empty query on its own. Only the `note`
// field is ever inspected -- `quote` is already live in the rendered DOM
// and covered by the existing DOM scan, so matching it here too would
// double-count (spec sec.2). Order is preserved exactly as given in
// `items` (already document order per pbpHlCurrentItems).
function pbpSearchFilterNotes(items, query, isRegex) {
  if (!Array.isArray(items) || typeof query !== "string" || !query.length) return [];
  let re = null;
  if (isRegex) {
    try { re = new RegExp(query, "i"); } catch (_) { /* swallow-ok: invalid user regex syntax is handled as non-matching search input */  return null; }
  }
  const needle = query.toLowerCase();
  const out = [];
  for (const item of items) {
    if (!item || typeof item.note !== "string") continue;
    const hit = re ? re.test(item.note) : item.note.toLowerCase().indexOf(needle) !== -1;
    if (hit) out.push(item.id);
  }
  return out;
}

// Strip leading shell prompts (`$ cmd`) when every non-empty line in a copied
// code block is either a `$ <cmd>` command line or an immediate `\`-continued
// line of one. Mixed command+output blocks and `$var` identifiers without
// whitespace after `$` stay untouched so copied output is never executed.
function pbpCleanCopiedCode(rawText) {
  const text = typeof rawText === "string" ? rawText : "";
  if (!text || text.indexOf("$") === -1) return text;
  const lines = text.split("\n");
  const promptRe = /^[ \t]*\$[ \t]+\S/;
  let sawPrompt = false;
  let continuing = false;
  for (let i = 0; i < lines.length; i++) {
    const trimmedRight = lines[i].replace(/\r$/, "");
    if (!trimmedRight.trim()) {
      continuing = false;
      continue;
    }
    if (promptRe.test(trimmedRight)) {
      sawPrompt = true;
      continuing = /\\\s*$/.test(trimmedRight);
      continue;
    }
    if (continuing) {
      continuing = /\\\s*$/.test(trimmedRight);
      continue;
    }
    return text;
  }
  if (!sawPrompt) return text;
  return lines.map((line) => {
    const body = line.replace(/\r$/, "");
    const cr = line.endsWith("\r") ? "\r" : "";
    return promptRe.test(body) ? body.replace(/^[ \t]*\$[ \t]+/, "") + cr : line;
  }).join("\n");
}

// ---- Image lightbox pure helpers (R6): URL wrapper classification & high-res derivation ----
const PBP_LB_MIN_SHORT = 48;
const PBP_LB_MIN_LONG = 64;
const PBP_LB_MIN_SCALE = 0.5;
const PBP_LB_MAX_SCALE = 4;

// Classify an <a href> wrapping an image: intercept image-viewing wrappers
// (MediaWiki File: pages, GitHub /blob/ images, direct image extensions,
// GitHub image asset CDNs) into the reader lightbox, while leaving genuine
// external webpage/video navigation links untouched.
function pbpLightboxClassifyUrl(rawHref, baseUrl) {
  const none = { intercept: false, openHref: "", highResSrc: "" };
  const s = String(rawHref || "").trim();
  if (!s || s.startsWith("#")) return none;
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(s) || s.startsWith("//");
  if (!hasScheme && !baseUrl) return none;
  let u;
  try { u = new URL(s, baseUrl || undefined); } catch (_) { /* swallow-ok: malformed anchor href skipped by lightbox classifier */ return none; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return none;

  // 1) MediaWiki routes (/wiki/... with Namespace:Title or .../index.php):
  //    intercept ONLY normal file-view pages; early-return `none` on history/diff/edit
  //    actions and talk/other namespaces (e.g. /wiki/File_talk:Map.jpg) so they do
  //    not fall through to Rule 3's image-extension check.
  const mwAction = (u.searchParams.get("action") || "").toLowerCase();
  const hasMwPageOp = (!!mwAction && mwAction !== "view")
    || u.searchParams.has("diff")
    || u.searchParams.has("oldid")
    || u.searchParams.has("direction")
    || u.searchParams.has("veaction")
    || u.searchParams.has("redlink");
  if (/(?:^|\/)index\.php$/i.test(u.pathname)) {
    const title = u.searchParams.get("title") || "";
    if (!hasMwPageOp && /^(?:[a-z]{2,3}:)?(?:File|Image):.+$/i.test(title)) {
      return { intercept: true, openHref: u.href, highResSrc: "" };
    }
    return none;
  }
  const wikiMatch = /\/wiki\/(.+)$/i.exec(u.pathname);
  if (wikiMatch) {
    if (hasMwPageOp) return none;
    let wikiRest = wikiMatch[1];
    try { wikiRest = decodeURIComponent(wikiRest); } catch (_) { /* swallow-ok: malformed percent-encoding keeps raw path tail */ }
    if (/^Special:(?:FilePath|Redirect\/file)\/.+$/i.test(wikiRest)) {
      return { intercept: true, openHref: u.href, highResSrc: "" };
    }
    if (/^(?:[a-z]{2,3}:)?(?:File|Image):[^/]+$/i.test(wikiRest)) {
      return { intercept: true, openHref: u.href, highResSrc: "" };
    }
    if (wikiRest.includes(":")) {
      return none;
    }
  }

  // 2) GitHub /blob/ image wrappers (README / Issue screenshots) -> same-origin /raw/ URL.
  if (u.hostname.toLowerCase() === "github.com") {
    const ghBlob = /^\/([^/]+)\/([^/]+)\/blob\/(.+\.(?:png|jpe?g|webp|gif|avif|svg|bmp|ico))$/i.exec(u.pathname);
    if (ghBlob) {
      return {
        intercept: true,
        openHref: u.href,
        highResSrc: u.origin + "/" + ghBlob[1] + "/" + ghBlob[2] + "/raw/" + ghBlob[3]
      };
    }
  }

  // 3) Direct image file links.
  if (/\.(?:png|jpe?g|webp|gif|avif|svg|bmp|ico)$/i.test(u.pathname)) {
    return { intercept: true, openHref: u.href, highResSrc: u.href };
  }

  // 4) GitHub image asset CDNs.
  if (/^(?:(?:private-)?user-images|camo|raw)\.githubusercontent\.com$/i.test(u.hostname)) {
    return { intercept: true, openHref: u.href, highResSrc: u.href };
  }

  return none;
}

function _pbpLightboxBestSrcsetUrl(srcset, baseUrl) {
  const toks = String(srcset || "").trim().split(/\s+/);
  let pending = null;
  let bestW = null;
  let bestX = null;
  const recW = (url, w) => { if (url && w > 0 && (!bestW || w > bestW.v)) bestW = { url, v: w }; };
  const recX = (url, x) => { if (url && x > 1 && (!bestX || x > bestX.v)) bestX = { url, v: x }; };
  for (let i = 0; i < toks.length; i++) {
    const tok = toks[i].replace(/^,+|,+$/g, "");
    if (!tok) continue;
    const wm = /^([\d.]+)w$/i.exec(tok);
    if (wm) { recW(pending, parseFloat(wm[1])); pending = null; continue; }
    const xm = /^([\d.]+)x$/i.exec(tok);
    if (xm) { recX(pending, parseFloat(xm[1])); pending = null; continue; }
    if (/^[\d.]+h$/i.test(tok)) { pending = null; continue; }
    const fw = /^([\d.]+)w,(.+)$/i.exec(tok);
    if (fw) { recW(pending, parseFloat(fw[1])); pending = fw[2]; continue; }
    const fx = /^([\d.]+)x,(.+)$/i.exec(tok);
    if (fx) { recX(pending, parseFloat(fx[1])); pending = fx[2]; continue; }
    const fh = /^[\d.]+h,(.+)$/i.exec(tok);
    if (fh) { pending = fh[1]; continue; }
    pending = tok;
  }
  const win = bestW || bestX;
  if (!win) return "";
  try {
    const u = new URL(win.url, baseUrl || undefined);
    return (u.protocol === "http:" || u.protocol === "https:") ? u.href : "";
  } catch (_) { /* swallow-ok: malformed srcset candidate ignored */ return ""; }
}

// Derive ordered on-demand high-resolution candidates for an image opened in
// the lightbox. Reading flow stays on lightweight 2x thumbs; lightbox preloads
// these silently and falls back to the current image on any failure.
function pbpLightboxHighResCandidates(src, srcset, anchorHighRes, baseUrl) {
  const rawSrc = String(src || "").trim();
  const out = [];
  const seen = new Set();
  if (rawSrc) seen.add(rawSrc);
  const pushHttp = (cand) => {
    const c = String(cand || "").trim();
    if (!c) return;
    try {
      const u = new URL(c, baseUrl || undefined);
      if (u.protocol !== "http:" && u.protocol !== "https:") return;
      if (seen.has(u.href)) return;
      seen.add(u.href);
      out.push(u.href);
    } catch (_) { /* swallow-ok: malformed high-res candidate URL ignored */ }
  };

  let resolvedSrc = null;
  if (rawSrc && !/^(?:data|blob):/i.test(rawSrc)) {
    try {
      const u = new URL(rawSrc, baseUrl || undefined);
      if (u.protocol === "http:" || u.protocol === "https:") {
        resolvedSrc = u;
        seen.add(u.href);
      }
    } catch (_) { /* swallow-ok: non-URL src handled as opaque */ }
  }

  let resolvedAnchor = "";
  if (anchorHighRes) {
    try {
      const au = new URL(String(anchorHighRes).trim(), baseUrl || undefined);
      if (au.protocol === "http:" || au.protocol === "https:") resolvedAnchor = au.href;
    } catch (_) { /* swallow-ok: malformed anchor high-res URL ignored */ }
  }
  const mwThumb = resolvedSrc
    ? /^(.*)\/thumb\/((?:archive\/)?[^/]+\/[^/]+\/([^/]+))\/(\d+)px-([^/]+)$/i.exec(resolvedSrc.pathname)
    : null;
  let mwOrigUrl = "";
  let mwStep1920Url = "";
  let mwCurPx = 0;
  let mwExt = "";
  if (resolvedSrc && mwThumb) {
    const origHost = resolvedSrc.hostname.toLowerCase() === "thumb.wikimedia.org"
      ? "upload.wikimedia.org" : resolvedSrc.host;
    mwOrigUrl = resolvedSrc.protocol + "//" + origHost + mwThumb[1] + "/" + mwThumb[2];
    mwStep1920Url = resolvedSrc.protocol + "//" + resolvedSrc.host + mwThumb[1] + "/thumb/" + mwThumb[2] + "/1920px-" + mwThumb[5] + resolvedSrc.search;
    mwCurPx = parseInt(mwThumb[4], 10) || 0;
    let decodedName = mwThumb[3];
    try { decodedName = decodeURIComponent(mwThumb[3]); } catch (_) { /* swallow-ok: malformed percent-encoding keeps raw filename */ }
    mwExt = ((decodedName.match(/\.([a-z0-9]+)$/i) || ["", ""])[1] || "").toLowerCase();
  }

  const resolvedAnchorNoHash = resolvedAnchor ? resolvedAnchor.replace(/#.*$/, "") : "";
  if ((mwExt === "jpg" || mwExt === "jpeg") && mwCurPx < 1920 && resolvedAnchorNoHash && resolvedAnchorNoHash === mwOrigUrl) {
    pushHttp(mwStep1920Url);
  }
  if (anchorHighRes) {
    pushHttp(anchorHighRes);
    if (resolvedAnchorNoHash && resolvedAnchorNoHash === mwOrigUrl) seen.add(mwOrigUrl);
  }
  if (srcset) {
    const best = _pbpLightboxBestSrcsetUrl(srcset, baseUrl);
    if (best) pushHttp(best);
  }

  if (resolvedSrc && mwThumb) {
    if (mwExt === "svg") {
      pushHttp(mwOrigUrl);
    } else if (mwExt === "png" || mwExt === "webp" || mwExt === "gif") {
      pushHttp(mwOrigUrl);
      if (mwCurPx < 1920) pushHttp(mwStep1920Url);
    } else if (mwExt === "jpg" || mwExt === "jpeg") {
      if (mwCurPx < 1920) pushHttp(mwStep1920Url);
      pushHttp(mwOrigUrl);
    } else if (mwExt === "tif" || mwExt === "tiff" || mwExt === "pdf" || mwExt === "djvu" || mwExt === "xcf" || mwExt === "ogv" || mwExt === "webm") {
      if (mwCurPx < 1920) pushHttp(mwStep1920Url);
    }
  }
  return out;
}

// ---- DOM wiring ----

// View-mode-aware visibility check for R3 (spec sec.3, reusing R4's exact
// two-selector judgment, spec sec.0 R4): NEVER use offsetParent (it is
// also true for genuinely-visible-but-off-screen content under
// #rendered-view's content-visibility:auto rule, md-preview.css) -- only
// the two known hidden-state selectors count. A .pb-tr sibling is
// display:none unless the view is bilingual/tr-only; an original block
// carrying data-pb-tr-done is display:none in tr-only mode unless its
// per-block .pb-show-orig peek is active (md-translate.js
// _pbpTrPeekToggle).
function _pbpFnIsHidden(el) {
  if (el.closest("[data-pb-tr-dup][hidden]")) return true;
  const trHost = el.closest(".pb-tr");
  if (trHost) {
    if (trHost.hasAttribute("data-pb-show-tr")) return false;
    const body = document.body;
    return !body.classList.contains("tr-bilingual") && !body.classList.contains("tr-only");
  }
  if (document.body.classList.contains("tr-only")) {
    const orig = el.closest("[data-pb-tr-done]");
    if (orig && !orig.classList.contains("pb-show-orig")) return true;
  }
  return false;
}

// Minimal escaping for embedding an href-derived id inside a quoted
// attribute-selector string (only '"' and '\' can break out of the
// quotes). CSS.escape() is the wrong tool here: it escapes for an
// IDENTIFIER context (colons, leading digits, ...), not a quoted-string
// context, and would corrupt an otherwise-exact id.
function _pbpFnEscAttr(s) {
  return String(s).replace(/["\\]/g, "\\$&");
}

// Ref -> def (spec sec.3): exact href cross-query, never a prefix match
// (N=1 would wrongly match N=10). Bilingual view can have TWO candidate
// <li>s (the original footnotes list plus its .pb-tr translated
// sibling, spec sec.0 R3) -- prefer the first VISIBLE one; if none are
// visible, fall back to the first one found rather than silently doing
// nothing.
function _pbpFnFindDef(id) {
  const sel = 'a[href="#fnref:' + _pbpFnEscAttr(id) + '"]';
  let cands;
  try { cands = document.querySelectorAll(sel); } catch (_) { /* swallow-ok: escaped footnote id selector guard */  return null; }
  let first = null;
  for (const a of cands) {
    const li = a.closest("li");
    if (!li) continue;
    if (!first) first = li;
    if (!_pbpFnIsHidden(li)) return li;
  }
  return first;
}

// Backref -> body ref (spec sec.3): same exact-href / prefer-visible
// pattern, symmetric with _pbpFnFindDef.
function _pbpFnFindRef(id) {
  const sel = 'a[href="#fn:' + _pbpFnEscAttr(id) + '"]';
  let cands;
  try { cands = document.querySelectorAll(sel); } catch (_) { /* swallow-ok: escaped footnote id selector guard */  return null; }
  let first = null;
  for (const a of cands) {
    if (!first) first = a;
    if (!_pbpFnIsHidden(a)) return a;
  }
  return first;
}

let _pbpFnPop = null;
let _pbpFnCurrentLi = null;
let _pbpFnAnchorEl = null;

// Manual explain-pop may coexist with another reader popover only while the
// user has pinned it. Every loose popover keeps the previous mutual-exclusion
// behavior and therefore performs a real close (including request abort).
function _pbpReaderKeepPopover(el) {
  return !!(el && el.id === "explain-pop" && typeof window.pbpExplainPopoverPinned === "function"
    && window.pbpExplainPopoverPinned(el));
}

function _pbpReaderHideOtherPopovers(current) {
  document.querySelectorAll(":popover-open").forEach((el) => {
    if (el !== current && !_pbpReaderKeepPopover(el)) {
      try { el.hidePopover(); } catch (_) { /* swallow-ok: popover state transition or selector guard on detached/closed element */ }
    }
  });
}

// Re-applied on every open (cheap; the popover is a page-lifetime
// singleton) -- same belt-and-suspenders idiom as _pbpHlApplyCardI18n
// (md-highlight.js).
function _pbpFnApplyPopI18n(pop) {
  pop.setAttribute("aria-label", t("fnPopLabel"));
  const label = pop.querySelector(".fn-pop-jump-label");
  if (label) label.textContent = t("fnPopJump");
}

// Lazily builds the singleton #fn-pop popover (spec sec.3): a scrollable
// clone of the resolved definition <li> plus a "jump to footnote"
// button. Native popover="auto" supplies Esc + light-dismiss; explain-pop is
// manual so it can remain alongside this surface while pinned.
function _pbpFnEnsurePop() {
  if (_pbpFnPop) return _pbpFnPop;
  const pop = document.createElement("div");
  pop.id = "fn-pop";
  pop.className = "pop-panel";
  pop.setAttribute("popover", "auto");

  const body = document.createElement("div");
  body.className = "fn-pop-body";
  pop.appendChild(body);

  const foot = document.createElement("div");
  foot.className = "fn-pop-foot";
  const jumpBtn = document.createElement("button");
  jumpBtn.type = "button";
  jumpBtn.className = "fn-pop-jump";
  jumpBtn.innerHTML = (typeof PBP_ICONS === "object" && PBP_ICONS && PBP_ICONS.arrowDown) || "";
  const jumpLabel = document.createElement("span");
  jumpLabel.className = "fn-pop-jump-label";
  jumpBtn.appendChild(jumpLabel);
  jumpBtn.addEventListener("click", () => {
    const targetLi = _pbpFnCurrentLi;
    if (!targetLi) return;
    try { pop.hidePopover(); } catch (_) { /* swallow-ok: popover state transition or selector guard on detached/closed element */ }
    if (typeof pbpFocusSurfaceElement === "function") pbpFocusSurfaceElement(targetLi);
    pbpScrollIntoView(targetLi, { block: "center", behavior: "smooth" });
    const range = document.createRange();
    range.selectNode(targetLi);
    if (typeof _pbpAskFlash === "function") _pbpAskFlash(range, targetLi);
  });
  foot.appendChild(jumpBtn);
  pop.appendChild(foot);

  if (typeof pbpBindPopoverFocusReturn === "function") {
    pbpBindPopoverFocusReturn(pop, () => [_pbpFnAnchorEl, document.getElementById("rendered-view"), document.getElementById("skip-link")]);
  }
  let repositionRaf = 0;
  const scheduleReposition = (hideIfOffscreen) => {
    if (repositionRaf || !pop.matches(":popover-open")) return;
    repositionRaf = requestAnimationFrame(() => {
      repositionRaf = 0;
      if (pop.matches(":popover-open")) _pbpFnPlacePop(pop, hideIfOffscreen);
    });
  };
  const onScroll = (e) => {
    if (e && e.target && pop.contains(e.target)) return;
    scheduleReposition(true);
  };
  const onResize = () => scheduleReposition(false);
  pop.addEventListener("toggle", (e) => {
    if (e.newState === "open") {
      window.addEventListener("scroll", onScroll, { capture: true, passive: true });
      window.addEventListener("resize", onResize, { passive: true });
    } else {
      if (repositionRaf) { cancelAnimationFrame(repositionRaf); repositionRaf = 0; }
      window.removeEventListener("scroll", onScroll, { capture: true });
      window.removeEventListener("resize", onResize);
    }
  });
  document.body.appendChild(pop);
  _pbpFnPop = pop;
  return pop;
}

function _pbpFnPlacePop(pop, hideIfOffscreen = false) {
  const anchorEl = _pbpFnAnchorEl;
  if (!pop || !anchorEl || !anchorEl.isConnected) {
    if (hideIfOffscreen && pop && pop.matches(":popover-open")) {
      try { pop.hidePopover(); } catch (_) { /* swallow-ok: popover state transition guard */ }
    }
    return;
  }
  const rawRect = anchorEl.getBoundingClientRect();
  const view = document.getElementById("rendered-view");
  const vis = typeof pbpClipRectToAncestors === "function"
    ? pbpClipRectToAncestors(rawRect, anchorEl, view && view.parentElement)
    : { left: rawRect.left, top: rawRect.top, right: rawRect.right, bottom: rawRect.bottom, clippedOut: false, boundsLeft: -Infinity, boundsRight: Infinity };
  if (hideIfOffscreen && (vis.clippedOut || vis.bottom < 0 || vis.top > window.innerHeight || vis.right < 0 || vis.left > window.innerWidth)) {
    try { pop.hidePopover(); } catch (_) { /* swallow-ok: popover state transition guard */ }
    return;
  }
  const minLeft = Math.max(8, Number.isFinite(vis.boundsLeft) ? vis.boundsLeft : 8);
  const maxRight = Math.min(window.innerWidth, Number.isFinite(vis.boundsRight) ? vis.boundsRight : window.innerWidth);
  const maxLeft = Math.max(minLeft, maxRight - pop.offsetWidth - 8);
  const placedLeft = Math.max(8, Math.min(Math.max(minLeft, Math.min(vis.left, maxLeft)), window.innerWidth - pop.offsetWidth - 8));
  pop.style.left = placedLeft + "px";
  const pos = (typeof pbpTrPeekPopPos === "function")
    ? pbpTrPeekPopPos(vis, pop.offsetHeight, window.innerHeight)
    : { top: vis.bottom + 8 };
  pop.style.top = pos.top + "px";
}

// Opens (or repositions, if already open) the singleton popover for a
// resolved definition <li>, anchored to the clicked ref/backref
// element's current rect. anchorEl is only used for positioning;
// content always comes from li, never from anchorEl (spec sec.3).
function _pbpFnOpenPop(li, anchorEl) {
  _pbpFnAnchorEl = anchorEl || null;
  const pop = _pbpFnEnsurePop();
  _pbpFnApplyPopI18n(pop);
  const body = pop.querySelector(".fn-pop-body");
  const view = document.getElementById("rendered-view");
  const viewLang = (view && view.getAttribute("lang")) || "";
  const viewDir = (view && view.getAttribute("dir")) || "";
  if (viewLang) body.lang = viewLang;
  else body.removeAttribute("lang");
  if (viewDir) body.dir = viewDir;
  else body.removeAttribute("dir");
  const clone = li.cloneNode(true);
  // Strip backref ("return to citation") links and reader-injected runtime chrome
  // (e.g. .pb-copy-code buttons whose listeners are not cloned) from the clone.
  clone.querySelectorAll('a[href^="#fnref:"], .pb-copy-code, .pbp-img-fix-ui, .pb-tr-err').forEach((el) => el.remove());
  body.replaceChildren(clone);
  _pbpFnCurrentLi = li;

  // Mutual exclusion: any other open popover must close first (same
  // explicit-hide convention _pbpHlOpenCard/_pbpExplainOpenPop already
  // use).
  _pbpReaderHideOtherPopovers(pop);

  if (!pop.matches(":popover-open")) pop.showPopover();
  // Measure-then-place two-step, same as _pbpHlOpenCard.
  _pbpFnPlacePop(pop, false);
}

function _pbpFnOnRefClick(a, id) {
  const li = _pbpFnFindDef(id);
  if (!li) return; // no definition found -- silent no-op, same as today's dead link (spec sec.3)
  _pbpFnOpenPop(li, a);
}

function _pbpFnOnBackrefClick(id) {
  const a = _pbpFnFindRef(id);
  if (!a) return; // silent no-op, symmetric with the ref direction
  pbpScrollIntoView(a, { block: "center", behavior: "smooth" });
  const range = document.createRange();
  range.selectNode(a);
  if (typeof _pbpAskFlash === "function") _pbpAskFlash(range, a);
}

// Delegated #rendered-view click handler (spec sec.3): intercepts
// footnote ref/backref anchors by href SHAPE, not by id (Defuddle's ids
// never survive the Turndown round-trip) -- pbpFnHrefParse is the
// single source of truth for what counts as a footnote link. A native
// <a> is already focusable and Enter already fires a "click" event, so
// this one listener covers keyboard activation for free.
function _pbpFnOnClick(e) {
  const a = e.target.closest("a[href]");
  if (!a) return;
  const parsed = pbpFnHrefParse(a.getAttribute("href") || "");
  if (!parsed) return; // not a footnote link -- leave native behavior alone
  e.preventDefault();
  if (parsed.kind === "ref") _pbpFnOnRefClick(a, parsed.id);
  else _pbpFnOnBackrefClick(parsed.id);
}

// Idempotent: binds the delegated listener once per #rendered-view
// element (a dataset flag guards a second call, mirroring pbpHlInit's
// own _pbpHlState-presence guard).
function _pbpFnInit() {
  const view = document.getElementById("rendered-view");
  if (!view || view.dataset.pbpFnBound) return;
  view.dataset.pbpFnBound = "1";
  view.addEventListener("click", _pbpFnOnClick);
}

// ---- R4: in-document search ("/" hotkey, #search-pop) ----
// Bare "/" opens a floating top-center search bar scoped to the RENDERED
// view only (raw view keeps native Ctrl+F, spec sec.4). Candidates are
// #rendered-view's direct children, filtered by the two known view-mode
// hidden-selectors (never offsetParent -- content-visibility:auto makes
// off-screen-but-visible content report offsetParent===null too, see
// recon R4 risk 3). Matches paint via two CSS Custom Highlight names with
// EXPLICIT .priority (search=1, current=2) so overlap with user
// highlights (pbp-hl-*, default priority 0) and the jump flash
// (pbp-flash, priority 3 as of this task's one-line md-ask.js touch) is a
// defined contract, not the previous implicit Map-insertion-order
// tie-break. Per the CSS Custom Highlight spec only ONE background wins
// per overlapping text run (no compositing) -- the priority order above
// is the best achievable "both stay discernible" outcome: the
// NON-overlapping portion of each highlight keeps its own color, only
// the exact overlap switches to the higher-priority tint.
const PBP_SEARCH_PREV_SVG = typeof PBP_ICONS !== "undefined" ? PBP_ICONS.arrowUp : "";
const PBP_SEARCH_NEXT_SVG = typeof PBP_ICONS !== "undefined" ? PBP_ICONS.arrowDown : "";

let _pbpSearchInited = false;
let _pbpSearchPopEl = null;
let _pbpSearchState = { query: "", matches: [], ranges: [], idx: -1 };
let _pbpSearchInputTimer = null;
let _pbpSearchMo = null;
let _pbpSearchMoTimer = null;
// Regex-mode toggle: persisted in chrome.storage.local (pbp_srch_regex),
// read once when the popover is first built (see _pbpSearchEnsurePop).
let _pbpSearchRegexOn = false;
// Page-session query memory (_pbpSearchOpen restores it). This bar replaces
// native Ctrl+F, whose query survives a close/reopen within the tab -- "search
// a term, Esc to read the context, / again to continue" is the normal rhythm
// and used to cost a full retype. Deliberately NOT persisted: same
// page-session-only scope as explain-pop's pin/drag state (rules/md-preview.md),
// and _pbpSearchTeardown's reset of matches/ranges/observer stays untouched --
// only the string and the step survive a close, never a stale Range.
let _pbpSearchLastQuery = "";
let _pbpSearchLastIdx = 0;

// Searchable text of a candidate: textContent, except that text inside an
// hidden subtree or injected UI row nested anywhere under the
// candidate (an image-fix row lands inside .pb-table-wrap, a wrapper div, a
// forum comment body) is replaced by NUL of equal length, so offsets still
// line up with _pbpAskRangeFromOffsets and no hit can land in the chrome.
const _PBP_SEARCH_UI_SEL = ".pbp-img-fix-ui, .pb-tr-err, [hidden]";
function _pbpSearchInClosedDetails(p, boundaryEl) {
  let cur = p;
  let child = null;
  const stop = boundaryEl ? boundaryEl.parentElement : null;
  while (cur && cur !== stop) {
    if (cur.tagName === "DETAILS" && !cur.open) {
      let firstSummary = null;
      for (const c of cur.children) {
        if (c.tagName === "SUMMARY") { firstSummary = c; break; }
      }
      if (!child || child !== firstSummary) return true;
    }
    child = cur;
    cur = cur.parentElement;
  }
  return false;
}
function _pbpSearchTextOf(el) {
  const hasClosedDetails = (el.tagName === "DETAILS" && !el.open) || !!el.querySelector("details:not([open])");
  if (!hasClosedDetails && !el.querySelector(_PBP_SEARCH_UI_SEL)) return el.textContent;
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let out = "";
  let node;
  while ((node = walker.nextNode())) {
    const t = node.nodeValue;
    const p = node.parentElement;
    const masked = p && (p.closest(_PBP_SEARCH_UI_SEL) || (hasClosedDetails && _pbpSearchInClosedDetails(p, el)));
    out += masked ? "\0".repeat(t.length) : t;
  }
  return out;
}

// Candidate containers: #rendered-view's DIRECT children only (matches
// spec sec.4 -- cross-top-level-block matches are out of scope), filtered
// by the [hidden] attribute plus the two known view-mode hidden-selectors
// (md-preview.css): a .pb-tr sibling is hidden unless a translation view is
// active; an original block carrying data-pb-tr-done is hidden in tr-only
// mode unless peeked open via .pb-show-orig.
function _pbpSearchVisibleCandidates(view) {
  const bilingual = document.body.classList.contains("tr-bilingual");
  const trOnly = document.body.classList.contains("tr-only");
  const out = [];
  // (research T2.1) Video pages: when the timeline is the visible study
  // view (#rendered-view hidden by md-video.js's setStudyView), search the
  // caption rows instead of the hidden article -- counting matches painted
  // into display:none was the "ghost 1/12" the audit found. Each row's
  // text span is a candidate; stepping scrolls to the row, whose own click
  // seeks the player. The open description joins in either view.
  const list = document.querySelector(".pbv-col-study .pbv-list");
  if (view.hidden) {
    if (!list || list.hidden) {
      _pbpSearchPushDescription(out);
      return out;
    }
    // The VISIBLE side of each row (retro #4): translated-only hides the
    // original on projected rows, bilingual shows both, companion-track
    // lines always show.
    for (const row of list.querySelectorAll(".pbv-row")) {
      const txt = row.querySelector(":scope > .pbv-text");
      const tr = row.querySelector(":scope > .pbv-tr");
      const projected = row.classList.contains("pbv-row--tr");
      const aux = row.classList.contains("pbv-row--aux");
      if (txt && !(trOnly && projected)) out.push(txt);
      if (tr && (aux || (projected && (bilingual || trOnly)))) out.push(tr);
    }
    _pbpSearchPushDescription(out);
    return out;
  }
  for (const el of view.children) {
    // md-preview.css's `[hidden] { display: none !important; }` makes this
    // unconditional, so an [hidden] child can never hold a visible match. A
    // rendered mermaid diagram is exactly that shape: md-mermaid.js keeps the
    // source <pre> in the DOM (re-render source + degrade surface) with
    // pre.hidden = true, and its diagram source used to be counted into
    // "1 / N" and stepped onto -- the counter moved while nothing on screen
    // changed. Attribute-driven, so any future hidden top-level child is
    // covered without a per-feature special case.
    // Injected UI rows (image-fix row with its hidden refresh button, the
    // translation error card) are chrome, not article text. Same set
    // md-dict.js's PBP_DICT_SAMPLE_EXCLUDE leaves out of sampling.
    if (el.matches(_PBP_SEARCH_UI_SEL)) continue;
    if (el.classList.contains("pb-tr")) {
      if (!bilingual && !trOnly && !el.hasAttribute("data-pb-show-tr")) continue;
    } else if (trOnly && el.hasAttribute("data-pb-tr-done") && !el.classList.contains("pb-show-orig")) {
      continue;
    }
    out.push(el);
  }
  _pbpSearchPushDescription(out);
  return out;
}
// The video description (<details#video-description>) is outside the
// article; it is searchable only while expanded -- a collapsed one would
// produce exactly the invisible matches the rule above removes.
function _pbpSearchPushDescription(out) {
  const desc = document.querySelector("details#video-description[open] > .desc-body");
  if (!desc) return;
  for (const el of desc.children) if (!el.matches(_PBP_SEARCH_UI_SEL)) out.push(el);
}

// Gate matches md-ask.js's _pbpAskFlash precedent verbatim (typeof Highlight
// === "function" && typeof CSS !== "undefined" && "highlights" in CSS) --
// kept identical across every CSS Custom Highlight call site in this
// feature family so the call sites can't drift apart.
function _pbpSearchPaintAll() {
  if (typeof Highlight !== "function" || typeof CSS === "undefined" || !("highlights" in CSS)) return;
  const valid = _pbpSearchState.ranges.filter((r) => !!r);
  if (!valid.length) { CSS.highlights.delete("pbp-search"); return; }
  const h = new Highlight(...valid);
  h.priority = 1; // spec sec.4: explicit contract, below current (2) and flash (3)
  CSS.highlights.set("pbp-search", h);
}

// H6 (spec sec.2): note hits (see _pbpSearchRun) carry a Range but no
// `.el` -- this derives the element to scroll into view from the Range's
// start container, text node vs element node both handled.
function _pbpSearchElFromRangeStart(range) {
  const c = range.startContainer;
  return c.nodeType === Node.TEXT_NODE ? c.parentElement : c;
}

// K83: the search's candidate grain is `#rendered-view`'s direct children
// (_pbpSearchVisibleCandidates), so a jump centers the BLOCK, not the hit. A
// block taller than the viewport -- a 200-line <pre>, a long table, a forum
// thread md-convert keeps as one nested blockquote -- therefore lands with the
// actual match still off screen: the counter reads "3 / 12" while nothing
// highlighted is anywhere on the page. Unlike the Ask / Notebook jumps there is
// no flash fallback here (the current hit is only the priority-2 CSS Custom
// Highlight painted above), so the reader is left hunting inside the block.
// This corrects the block-level landing onto the hit's own rect.
//
// Deliberately synchronous, NOT an rAF / scrollend two-phase settle: this path
// re-runs on every debounced keystroke, and an async settle would re-open the
// overlapping-scroll regression the `instant` note at the call site records.
// getBoundingClientRect() forces layout, so the geometry read here is final
// within the same frame and only one scroll ever happens per jump.
//
function _pbpSearchHorizontalScroller(range, rootEl) {
  let cur = range && range.startContainer;
  if (cur && cur.nodeType !== 1) cur = cur.parentElement;
  const stop = rootEl ? rootEl.parentElement : null;
  while (cur && cur !== stop) {
    if (cur.tagName === "PRE" || cur.tagName === "TABLE"
        || (cur.classList && (cur.classList.contains("pb-table-wrap") || cur.classList.contains("katex-display")))) {
      if (cur.scrollWidth > cur.clientWidth + 1) {
        const ox = typeof getComputedStyle === "function" ? getComputedStyle(cur).overflowX : "auto";
        if (ox === "auto" || ox === "scroll") return cur;
      }
    }
    cur = cur.parentElement;
  }
  return null;
}

function _pbpSearchCalibrateToHit(el, range) {
  const view = document.getElementById("rendered-view");
  if (!el || !range || !view) return;
  if (!view.hidden && view.contains(el)) {
    // A note's range can start inside an inline child of the article block.
    while (el !== view && el.parentElement !== view) el = el.parentElement;
  } else if (!el.closest("body.video-mode .pbv-col-study .pbv-list, details#video-description[open] > .desc-body")) {
    // Only the study timeline and expanded description share page scroll
    // with the article. The fallback player list scrolls independently.
    return;
  }
  const vh = window.innerHeight;
  if (!vh) return;
  const prevCv = el.style.contentVisibility;
  let forcedCv = false;
  let rect = range.getBoundingClientRect();
  if (!rect.width && !rect.height) {
    el.style.contentVisibility = "visible";
    forcedCv = true;
    rect = range.getBoundingClientRect();
  }
  try {
    if (!rect.width && !rect.height) return;
    const EDGE = 8;
    const top = _pbpSearchPopEl?.getBoundingClientRect().bottom || 0;
    const bottom = (typeof _pbpAskSheetTop === "function" && _pbpAskSheetTop()) || vh;
    if (bottom > top && (rect.top < top + EDGE || rect.bottom > bottom - EDGE)) {
      const offset = rect.top + rect.height / 2 - (top + bottom) / 2;
      if (offset > 0 || window.scrollY > 0) window.scrollBy({ top: offset, behavior: "instant" });
    }
    const hScroller = _pbpSearchHorizontalScroller(range, el);
    if (hScroller) {
      const sRect = hScroller.getBoundingClientRect();
      const hRect = range.getBoundingClientRect();
      if (hRect.left < sRect.left + EDGE || hRect.right > sRect.right - EDGE) {
        const targetCenter = hScroller.scrollLeft + (hRect.left - sRect.left) + hRect.width / 2;
        const maxLeft = Math.max(0, hScroller.scrollWidth - hScroller.clientWidth);
        hScroller.scrollLeft = Math.round(Math.max(0, Math.min(maxLeft, targetCenter - hScroller.clientWidth / 2)));
      }
    }
  } finally {
    if (forcedCv) el.style.contentVisibility = prevCv;
  }
}

function _pbpSearchPaintCurrent(jump) {
  const st = _pbpSearchState;
  if (typeof Highlight === "function" && typeof CSS !== "undefined" && "highlights" in CSS) {
    const r = st.idx >= 0 ? st.ranges[st.idx] : null;
    if (r) {
      const h = new Highlight(r);
      h.priority = 2;
      CSS.highlights.set("pbp-search-current", h);
    } else {
      CSS.highlights.delete("pbp-search-current");
    }
  }
  if (jump && st.idx >= 0) {
    const m = st.matches[st.idx];
    // H6 (spec sec.2): a note hit is {noteId, range}, not {el, start, end}
    // -- fall back to deriving the element from the Range's start
    // container so the jump-to-current behavior is identical either way.
    const el = m && (m.el || (m.range && _pbpSearchElFromRangeStart(m.range)));
    // Instant unconditionally, not just under reduced motion: this replaces
    // native Ctrl+F, which is instant, and it re-runs on every Enter/Shift+Enter
    // AND every debounced keystroke -- typing a 5-letter query queued five
    // overlapping distance-scaled smooth scrolls, leaving the page gliding while
    // the reader is trying to read the hit.
    pbpScrollIntoView(el, { block: "center", behavior: "instant" });
    // Correct only if the match itself is outside the visible reading area.
    _pbpSearchCalibrateToHit(el, st.ranges[st.idx]);
  }
}

function _pbpSearchUpdateCounter() {
  const pop = _pbpSearchPopEl;
  if (!pop) return;
  const counter = pop.querySelector("#search-count");
  if (!counter) return;
  const st = _pbpSearchState;
  const total = st.matches.length >= 500 ? "500+" : String(st.matches.length);
  const cur = st.matches.length ? String(st.idx + 1) : "0";
  counter.textContent = cur + " / " + total;
  // Pairs with the aria-busy set in _pbpSearchOnInput / _pbpSearchArmObserver
  // -- this is the ONLY place that clears it, so every debounced rescan
  // settles into exactly one AT announcement of the FINAL count.
  counter.removeAttribute("aria-busy");
}

// H6 (spec sec.2) note-search overlap guard: a search query can
// independently match BOTH a highlight's rendered quote text (found by
// the DOM scan in _pbpSearchRun below) and that SAME highlight's
// separate `note` field (found by the note pass) -- two different
// match shapes (an {el,start,end} exact substring vs a {noteId,range}
// whole-quote span) pointing at the same visual location. Two ranges
// overlap unless one ends at-or-before the other starts; START_TO_END
// is the compareBoundaryPoints() constant that yields "this range's
// end vs. the other range's start" (its naming is notoriously easy to
// get backwards -- verified against a real Chromium instance, not
// assumed). Same primitive md-highlight.js's _pbpHlClipRangeToBlock
// already uses for range-vs-range geometry, so this decides true
// overlap correctly across every view mode (bilingual/tr-only/etc), no
// text-heuristic guessing needed.
function _pbpSearchRangesOverlap(a, b) {
  if (a.compareBoundaryPoints(Range.START_TO_END, b) <= 0) return false; // a ends at/before b starts
  if (b.compareBoundaryPoints(Range.START_TO_END, a) <= 0) return false; // b ends at/before a starts
  return true;
}

function _pbpSearchRangeOverlapsAny(range, ranges) {
  for (const r of ranges) {
    if (r && _pbpSearchRangesOverlap(range, r)) return true;
  }
  return false;
}

// Records what a reopen should come back to. Called after every run and every
// step, including a run of the empty string: clearing the box IS the reader
// saying there is nothing to come back to, so the memory tracks the box rather
// than the last non-empty query.
function _pbpSearchRemember() {
  const st = _pbpSearchState;
  _pbpSearchLastQuery = typeof st.query === "string" ? st.query : "";
  _pbpSearchLastIdx = st.idx >= 0 ? st.idx : 0;
}

// Re-run the whole scan against the CURRENT DOM. Called on input
// (debounced in _pbpSearchOnInput) and on rescan triggers (view-mode
// toggle / target-language change, observed via _pbpSearchArmObserver).
// `opts.jump` (default true) is the restore seam: _pbpSearchOpen re-runs the
// remembered query only to rebuild highlights and the counter, and must not
// scroll -- the reader closed the bar to read somewhere, so yanking them back
// to hit 1 would defeat the memory it exists for.
function _pbpSearchRun(query, opts) {
  const st = _pbpSearchState;
  const previous = opts?.preserveCurrent ? st.matches[st.idx] : null;
  const previousRange = previous ? st.ranges[st.idx] : null;
  const previousIdx = st.idx;
  st.query = query;
  st.matches = [];
  st.ranges = [];
  const CAP = 500;
  const view = document.getElementById("rendered-view");
  // Regex mode: compile validity is identical for every candidate container,
  // so check once per run rather than re-catching inside the loop below --
  // an invalid pattern degrades to "zero matches" (srch-bad below flags it,
  // pbpSearchEnumerateRegex itself is never even called in that case).
  let bad = false;
  if (_pbpSearchRegexOn && query) {
    try { new RegExp(query, "gi"); } catch (_) { /* swallow-ok: invalid user regex syntax is handled as non-matching search input */  bad = true; }
  }
  if (query && view && !bad) {
    const cands = _pbpSearchVisibleCandidates(view);
    scan:
    for (const el of cands) {
      const text = _pbpSearchTextOf(el);
      // Masked UI text (NUL, see _pbpSearchTextOf) splits the text into
      // visible segments searched one by one, so a greedy regex hit can never
      // swallow the UI row and the visible text on both sides stays findable.
      // No NUL: one segment, identical to searching the whole text.
      let from = 0;
      while (from <= text.length) {
        let to = text.indexOf("\0", from);
        if (to === -1) to = text.length;
        if (to > from) {
          const seg = from === 0 && to === text.length ? text : text.slice(from, to);
          const hits = _pbpSearchRegexOn
            ? pbpSearchEnumerateRegex(seg, query, CAP - st.matches.length)
            : pbpSearchEnumerate(seg, query, CAP - st.matches.length);
          for (const h of hits) {
            st.matches.push({ el: el, start: from + h.start, end: from + h.end });
            if (st.matches.length >= CAP) break scan;
          }
        }
        from = to + 1;
      }
    }
    for (const m of st.matches) {
      st.ranges.push(typeof _pbpAskRangeFromOffsets === "function" ? _pbpAskRangeFromOffsets(m.el, m.start, m.end) : null);
    }
    // H6 (spec sec.2): note-text pass, AFTER the DOM scan + its ranges
    // are built above -- so (a) DOM matches keep first claim on the 500
    // cap (body-text hits win ties for the shared budget), and (b) each
    // candidate note hit can be checked with _pbpSearchRangeOverlapsAny
    // against the DOM-scan ranges already collected. Without that check
    // a query matching both a highlight's rendered quote (already
    // surfaced by the DOM scan above) and its separate `note` field
    // would land the SAME highlight in st.matches twice. typeof-guarded
    // on pbpHlCurrentItems -- a no-op whenever md-highlight.js never
    // loaded/inited (AI-less users) or the user simply has zero
    // highlights, which is exactly the "search behaves byte-identically
    // to today" guarantee this hook must uphold.
    if (!view.hidden && st.matches.length < CAP && typeof pbpHlCurrentItems === "function") {
      const noteIds = pbpSearchFilterNotes(pbpHlCurrentItems(), query, _pbpSearchRegexOn);
      // null = invalid regex -- the DOM scan above already short-circuited
      // itself (the `bad` guard) and flagged srch-bad; this pass
      // contributes nothing extra on top, same as the DOM side.
      if (noteIds?.length) {
        const visible = new Set(cands);
        for (const id of noteIds) {
          if (st.matches.length >= CAP) break;
          const range = typeof pbpHlRangeOf === "function" ? pbpHlRangeOf(id) : null;
          if (!range) continue; // not painted (tr-lang mismatch / block drift, spec sec.2) -- skip this hit
          // A stored range can survive a view switch or a collapsed detail.
          // Its anchor must still be on the same visible surface as text hits.
          const start = _pbpSearchElFromRangeStart(range);
          let block = start;
          while (block && block.parentElement !== view) block = block.parentElement;
          if (!visible.has(block) || start.closest(_PBP_SEARCH_UI_SEL) || _pbpSearchInClosedDetails(start, block)) continue;
          if (_pbpSearchRangeOverlapsAny(range, st.ranges)) continue; // dedup: this same highlight's quote text already produced a DOM-scan hit (spec sec.2 coincidental cross-hit overlap)
          st.matches.push({ noteId: id, range: range });
          st.ranges.push(range);
        }
      }
    }
  }
  if (_pbpSearchPopEl) {
    const inputEl = _pbpSearchPopEl.querySelector("#search-input");
    if (inputEl) inputEl.classList.toggle("srch-bad", bad);
  }
  st.idx = st.matches.length ? 0 : -1;
  if (previous && st.matches.length) {
    // Prefer the surviving DOM range: insertions before the current block (or
    // inside its text node) can change its match index/offset without changing
    // what the reader selected. A replaced or hidden hit falls back to the
    // nearest remaining index, with no automatic scroll.
    const same = st.matches.findIndex((match, i) => {
      if (previous.noteId) return match.noteId === previous.noteId;
      const range = st.ranges[i];
      if (previousRange?.startContainer.isConnected && range &&
        previousRange.compareBoundaryPoints(Range.START_TO_START, range) === 0 &&
        previousRange.compareBoundaryPoints(Range.END_TO_END, range) === 0) return true;
      return match.el === previous.el && match.start === previous.start && match.end === previous.end;
    });
    st.idx = same >= 0 ? same : Math.min(Math.max(previousIdx, 0), st.matches.length - 1);
  }
  _pbpSearchRemember();
  _pbpSearchPaintAll();
  _pbpSearchPaintCurrent(!(opts && opts.jump === false));
  _pbpSearchUpdateCounter();
}

function _pbpSearchStep(dir) {
  const st = _pbpSearchState;
  // Clicks on either arrow obey the same fresh-input contract as Enter.
  if (_pbpSearchInputTimer !== null) {
    clearTimeout(_pbpSearchInputTimer); _pbpSearchInputTimer = null;
    const input = _pbpSearchPopEl?.querySelector("#search-input");
    if (input && input.value !== st.query) { _pbpSearchRun(input.value); return; }
  }
  if (!st.matches.length) return;
  st.idx = (st.idx + dir + st.matches.length) % st.matches.length;
  _pbpSearchRemember();
  _pbpSearchPaintCurrent(true);
  _pbpSearchUpdateCounter();
}

function _pbpSearchOnInput(e) {
  clearTimeout(_pbpSearchInputTimer);
  const val = e.target.value;
  // aria-busy set here, cleared in _pbpSearchUpdateCounter once the
  // debounced _pbpSearchRun below settles.
  if (_pbpSearchPopEl) {
    const counter = _pbpSearchPopEl.querySelector("#search-count");
    if (counter) counter.setAttribute("aria-busy", "true");
  }
  _pbpSearchInputTimer = setTimeout(() => {
    _pbpSearchInputTimer = null;
    _pbpSearchRun(val);
  }, 150);
}

// Rescan trigger (spec sec.4: "view change / lang change"): a single
// Observe content and the attributes that determine searchable visibility.
// In particular, search's own content-visibility calibration writes `style`;
// observing it would rescan, jump, write style, and repeat every 300ms.
// Passive rescans repaint without moving the viewport or resetting a live hit.
function _pbpSearchArmObserver() {
  _pbpSearchDisarmObserver();
  const view = document.getElementById("rendered-view");
  if (!view) return;
  _pbpSearchMo = new MutationObserver(records => {
    // Condition checked BEFORE scheduling so aria-busy below is only ever
    // set when a rescan is actually going to run.
    if (!(_pbpSearchPopEl && _pbpSearchPopEl.matches(":popover-open") && _pbpSearchState.query)) return;
    const relevant = records.some(record => {
      if (record.type !== "attributes" || record.attributeName !== "class") return true;
      const before = new Set((record.oldValue || "").split(/\s+/));
      const classes = record.target === document.body ? ["tr-bilingual", "tr-only"] :
        ["pb-tr", "pb-show-orig", "pbv-row--tr", "pbv-row--aux"];
      return classes.some(name => before.has(name) !== record.target.classList.contains(name));
    });
    if (!relevant) return;
    clearTimeout(_pbpSearchMoTimer);
    const counter = _pbpSearchPopEl.querySelector("#search-count");
    if (counter) counter.setAttribute("aria-busy", "true");
    _pbpSearchMoTimer = setTimeout(() => {
      _pbpSearchMoTimer = null;
      // A keystroke owns its pending scan; do not index its previous query.
      if (_pbpSearchInputTimer !== null) return;
      _pbpSearchRun(_pbpSearchState.query, { jump: false, preserveCurrent: true });
    }, 300);
  });
  const content = { childList: true, subtree: true, characterData: true,
    attributes: true, attributeOldValue: true,
    attributeFilter: ["hidden", "class", "data-pb-tr-done", "data-pb-show-tr", "open"] };
  _pbpSearchMo.observe(view, content);
  _pbpSearchMo.observe(document.body, { attributes: true, attributeOldValue: true, attributeFilter: ["class"] });
  // The timeline list is a search candidate source too (video pages); a
  // density switch or track change rebuilds it wholesale, which must
  // rescan rather than leave counts pointing at detached rows (retro
  // VID-R1-02/SRCH-1). One observer, two targets -- the echo module's idiom.
  const list = document.querySelector(".pbv-col-study .pbv-list");
  if (list) _pbpSearchMo.observe(list, content);
  const description = document.getElementById("video-description");
  if (description) _pbpSearchMo.observe(description, content);
}

function _pbpSearchDisarmObserver() {
  clearTimeout(_pbpSearchMoTimer); _pbpSearchMoTimer = null;
  if (_pbpSearchMo) { _pbpSearchMo.disconnect(); _pbpSearchMo = null; }
}

// Full state teardown: both highlight names cleared, observer stopped,
// in-memory match list reset. Runs on EVERY dismissal path (Esc,
// click-outside, explicit hidePopover) via the popover's own "toggle"
// event registered once in _pbpSearchEnsurePop.
function _pbpSearchTeardown() {
  if (_pbpSearchInputTimer !== null) {
    // Closing during the debounce remembers what was typed, but must not let
    // its timer repaint highlights or scroll after the popover disappears.
    _pbpSearchLastQuery = _pbpSearchPopEl?.querySelector("#search-input")?.value || "";
    _pbpSearchLastIdx = 0;
    clearTimeout(_pbpSearchInputTimer); _pbpSearchInputTimer = null;
  }
  if (typeof Highlight === "function" && typeof CSS !== "undefined" && "highlights" in CSS) {
    CSS.highlights.delete("pbp-search");
    CSS.highlights.delete("pbp-search-current");
  }
  _pbpSearchDisarmObserver();
  _pbpSearchState = { query: "", matches: [], ranges: [], idx: -1 };
}

function _pbpSearchEnsurePop() {
  if (_pbpSearchPopEl) return _pbpSearchPopEl;
  const pop = document.createElement("div");
  pop.id = "search-pop";
  pop.className = "pop-panel";
  pop.setAttribute("popover", "auto"); // top-layer + Esc + light-dismiss for free

  const input = document.createElement("input");
  input.type = "text";
  input.id = "search-input";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.placeholder = t("srchPlaceholder");
  input.setAttribute("aria-label", t("srchInputAria"));
  input.addEventListener("input", _pbpSearchOnInput);
  input.addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key !== "Enter") return;
    e.preventDefault();
    // Flush a pending 150ms debounce: comparing the live input value
    // against the last-RUN query catches "Enter pressed before
    // _pbpSearchRun fired yet" without introspecting the timer.
    if (input.value !== _pbpSearchState.query) {
      clearTimeout(_pbpSearchInputTimer);
      _pbpSearchInputTimer = null;
      _pbpSearchRun(input.value);
      return; // _pbpSearchRun already lands on match 1; don't also step past it
    }
    _pbpSearchStep(e.shiftKey ? -1 : 1);
  });
  pop.appendChild(input);

  // Regex-mode toggle (spec: regex search). ".*" is plain ASCII text, not
  // an icon -- the label itself already communicates the mode; aria-pressed
  // carries the on/off state for AT. State is persisted across popover
  // sessions in chrome.storage.local. A delayed read may arrive after typing
  // or a toggle click: hydrate the query without scrolling, but never replace
  // a newer choice made in this popover.
  const regexBtn = document.createElement("button");
  regexBtn.type = "button";
  regexBtn.id = "search-regex";
  regexBtn.className = "srch-regex";
  regexBtn.textContent = ".*";
  regexBtn.setAttribute("aria-pressed", "false");
  regexBtn.setAttribute("aria-label", t("srchRegexAria"));
  regexBtn.title = t("srchRegexAria");
  let regexTouched = false;
  if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
    try {
      chrome.storage.local.get({ pbp_srch_regex: false }, (res) => {
        if (regexTouched) return;
        const before = _pbpSearchRegexOn;
        _pbpSearchRegexOn = !!(res && res.pbp_srch_regex);
        regexBtn.setAttribute("aria-pressed", _pbpSearchRegexOn ? "true" : "false");
        if (before !== _pbpSearchRegexOn && pop.matches(":popover-open") &&
          _pbpSearchState.query && _pbpSearchInputTimer === null) {
          _pbpSearchRun(_pbpSearchState.query, { jump: false, preserveCurrent: true });
        }
      });
    } catch (_) { /* swallow-ok: popover state transition or selector guard on detached/closed element */ }
  }
  regexBtn.addEventListener("click", () => {
    regexTouched = true;
    _pbpSearchRegexOn = !_pbpSearchRegexOn;
    regexBtn.setAttribute("aria-pressed", _pbpSearchRegexOn ? "true" : "false");
    if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
      // Same silent-but-handled contract as the other two preference writes in
      // this file (_pbpZenSetWidth, _pbpTypoPersist): the MV3 .set() returns a
      // promise that REJECTS on QUOTA_BYTES, which the sync try/catch cannot
      // catch -- without the .catch a full storage.local turns a toggle click
      // into an unhandled rejection. Losing the preference is the accepted
      // degradation; the toggle still works for this page's life.
      try { chrome.storage.local.set({ pbp_srch_regex: _pbpSearchRegexOn }).catch(() => { /* swallow-ok: advisory local UI state/preference persistence degrades without interrupting reader */ }); } catch (_) { /* swallow-ok: advisory local UI state/preference persistence degrades without interrupting reader */ }
    }
    clearTimeout(_pbpSearchInputTimer);
    _pbpSearchInputTimer = null;
    _pbpSearchRun(input.value);
    input.focus();
  });
  pop.appendChild(regexBtn);

  // aria-live=polite counter, paired with aria-busy around each debounced
  // rescan (same pairing md-ask.js uses for its streaming .ask-a).
  const count = document.createElement("span");
  count.id = "search-count";
  count.className = "srch-count";
  count.setAttribute("aria-live", "polite");
  count.textContent = "0 / 0";
  pop.appendChild(count);

  const prev = document.createElement("button");
  prev.type = "button";
  prev.id = "search-prev";
  prev.className = "srch-nav";
  prev.innerHTML = PBP_SEARCH_PREV_SVG;
  prev.setAttribute("aria-label", t("srchPrevAria"));
  prev.title = t("srchPrevAria");
  prev.addEventListener("click", () => _pbpSearchStep(-1));
  pop.appendChild(prev);

  const next = document.createElement("button");
  next.type = "button";
  next.id = "search-next";
  next.className = "srch-nav";
  next.innerHTML = PBP_SEARCH_NEXT_SVG;
  next.setAttribute("aria-label", t("srchNextAria"));
  next.title = t("srchNextAria");
  next.addEventListener("click", () => _pbpSearchStep(1));
  pop.appendChild(next);

  // Esc and light-dismiss close it, but nothing on screen said so
  // (2026-10-19 reader critique): a visible close, same icon-button family.
  const close = document.createElement("button");
  close.type = "button";
  close.id = "search-close";
  close.className = "srch-nav";
  close.innerHTML = PBP_ICONS.cross;
  close.setAttribute("aria-label", t("srchCloseAria"));
  close.title = t("srchCloseAria");
  close.addEventListener("click", () => pop.hidePopover());
  pop.appendChild(close);

  pop.addEventListener("toggle", (e) => {
    if (e.newState === "closed") _pbpSearchTeardown();
  });
  if (typeof pbpBindPopoverFocusReturn === "function") {
    pbpBindPopoverFocusReturn(pop, () => [
      document.getElementById("rail-toggle"),
      document.getElementById("rail-search-btn"),
      document.getElementById("rendered-view"),
      document.getElementById("skip-link"),
    ]);
  }
  document.body.appendChild(pop);
  _pbpSearchPopEl = pop;
  return pop;
}

// Mutual exclusion with the other popover families (spec sec.6.1) --
// "#fn-pop" is Task 3's footnote popover; a plain getElementById is used
// since it degrades to a safe no-op (null) whether or not that feature
// happened to mount.
function _pbpSearchOpen() {
  const pop = _pbpSearchEnsurePop();
  _pbpReaderHideOtherPopovers(pop);
  if (document.body.classList.contains("rail-open") && typeof pbpRailDrawerClose === "function") {
    pbpRailDrawerClose();
    // The visible toggle is the opener once the drawer has slid away.
    document.getElementById("rail-toggle")?.focus({ preventScroll: true });
  }
  // Reads the memory BEFORE the teardown/run below overwrite it (the run sets
  // st.idx to 0 and remembers that).
  const restoreQuery = _pbpSearchLastQuery;
  const restoreIdx = _pbpSearchLastIdx;
  _pbpSearchTeardown();
  const input = pop.querySelector("#search-input");
  input.value = restoreQuery;
  input.classList.remove("srch-bad"); // stale invalid-regex border must not survive a close/reopen (the run below re-derives it for the restored query)
  if (restoreQuery) {
    _pbpSearchRun(restoreQuery, { jump: false });
    const st = _pbpSearchState;
    if (st.matches.length) {
      // Clamped, not trusted: the article may have been re-rendered,
      // translated or view-switched while the bar was closed, so the
      // remembered step can now be past the end. Repainting without a jump
      // keeps the viewport exactly where the reader left it while the counter
      // still points at the hit they were on.
      st.idx = Math.min(Math.max(restoreIdx, 0), st.matches.length - 1);
      _pbpSearchRemember();
      _pbpSearchPaintCurrent(false);
    }
  }
  _pbpSearchUpdateCounter();
  if (!pop.matches(":popover-open")) pop.showPopover();
  input.focus();
  // Selected, not just filled: the first keystroke replaces the restored query,
  // so typing a fresh search feels identical to the empty box it replaces.
  input.select();
  _pbpSearchArmObserver();
}

// Same typing/modifier gate as the bare-letter shortcuts
// (pbpTrIsTypingContext, md-translate.js), plus one search-specific 5th
// gate: raw view is a plain <pre>, not a rendered document -- "/" is a
// no-op there so native Ctrl+F keeps working on raw text untouched.
function _pbpSearchOnKeyDown(e) {
  if (e.key !== "/" || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
  // Don't gate on shiftKey: on some layouts (German QWERTZ, French AZERTY)
  // "/" requires Shift, and on US layouts Shift+/ yields "?" so e.key
  // already disambiguates -- same reasoning as the "?" help hotkey.
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const ae = document.activeElement;
  const isTyping = (typeof pbpTrIsTypingContext === "function")
    ? pbpTrIsTypingContext(ae && ae.tagName, !!(ae && ae.isContentEditable))
    : !!(ae && (ae.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName || "")));
  if (isTyping) return;
  if (document.body.classList.contains("raw-active")) return;
  e.preventDefault();
  _pbpSearchOpen();
}

function _pbpSearchInit() {
  if (_pbpSearchInited) return;
  _pbpSearchInited = true;
  document.addEventListener("keydown", _pbpSearchOnKeyDown);
  // Search was reachable only through "/" (2026-10-19 reader critique): a
  // reader who never opened the "?" help never found it. First in the
  // rail-bottom row (this init runs before _pbpKbdHelpInit / _pbpZenInit);
  // hidden in raw view, where "/" is a no-op too (md-preview.css).
  const row = _pbpRailBottomRow();
  if (row) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.id = "rail-search-btn";
    btn.className = "rail-kbd-help-btn"; // the rail-bottom family's shared visual
    btn.innerHTML = PBP_ICONS.search; // static shared constant; label rides title/aria
    btn.title = t("srchInputAria");
    btn.setAttribute("aria-label", t("srchInputAria"));
    btn.setAttribute("aria-keyshortcuts", "/"); // key name, as the "?" button (K87)
    btn.addEventListener("click", () => _pbpSearchOpen());
    row.appendChild(btn);
  }
}

// ---- Keyboard-shortcuts help (spec 5): the "?" hotkey and the rail-bottom
// #rail-kbd-help-btn button both open this popover. options.html's own
// "Keyboard Shortcuts" section (~line 822) only exposes the
// chrome://extensions/shortcuts command (markdown_preview) -- it lists no
// reader-internal shortcut, so it is not a third entry point here. ----
const PBP_KBD_HELP_ROWS = [
  { chips: ["t"], key: "kbdHelpTranslate" },
  { chips: ["v"], key: "kbdHelpToggleView" },
  { chips: ["d"], key: "kbdHelpDictionary" },
  { chips: ["e"], key: "kbdHelpExplain" },
  { chips: ["h", "1-5"], key: "kbdHelpHighlight" },
  { chips: ["n"], key: "kbdHelpHighlightNote" },
  { chips: ["y"], key: "kbdHelpCopyQuote" },
  { chips: ["a"], key: "kbdHelpAsk" },
  { chips: ["s"], key: "kbdHelpSave" },
  { chips: ["l"], key: "kbdHelpReadLater" },
  { chips: ["Shift+S"], key: "kbdHelpEditBookmark" },
  { chips: ["/"], key: "kbdHelpSearch" },
  { chips: ["z"], key: "kbdHelpZen" },
  { chips: ["?"], key: "kbdHelpShowHelp" },
  { chips: ["Esc"], key: "kbdHelpClose" }
];
// Video pages only (research T3.3) -- appended at build time when the page
// is in video-mode (set before the help can be opened).
const PBP_KBD_HELP_VIDEO_ROWS = [
  { chips: ["Space"], key: "kbdHelpVideoPlay" },
  { chips: ["Left", "Right"], key: "kbdHelpVideoSeek" }, // key names, not arrow glyphs (font iron rule; mirrors pbpVideoShortcutKeys)
  { chips: ["[", "]"], key: "kbdHelpVideoCue" },
  { chips: ["r"], key: "kbdHelpVideoLoop" },
  { chips: ["p"], key: "kbdHelpVideoAutoPause" },
  { chips: ["f"], key: "kbdHelpVideoFollow" },
  { chips: ["c"], key: "kbdHelpVideoCurrent" },
  { chips: ["b"], key: "kbdHelpVideoView" }
];
let _pbpKbdHelpPopEl = null;

function _pbpKbdHelpEnsurePop() {
  if (_pbpKbdHelpPopEl) return _pbpKbdHelpPopEl;
  const pop = document.createElement("div");
  pop.id = "kbd-help-pop";
  pop.className = "pop-panel";
  pop.setAttribute("popover", "auto"); // top-layer + Esc + light-dismiss for this transient help surface
  // A non-modal dialog to assistive tech, named by its own title, so opening
  // it with "?" announces "Keyboard shortcuts, dialog" instead of nothing.
  pop.setAttribute("role", "dialog");
  pop.setAttribute("aria-labelledby", "kbd-help-title");
  pop.tabIndex = -1;
  const title = document.createElement("div");
  title.className = "kbd-help-title";
  title.id = "kbd-help-title";
  title.textContent = t("kbdHelpTitle");
  pop.appendChild(title);
  const list = document.createElement("ul");
  list.className = "kbd-help-list";
  _pbpKbdHelpFillList(list);
  pop.appendChild(list);
  if (typeof pbpBindPopoverFocusReturn === "function") {
    pbpBindPopoverFocusReturn(pop, () => [
      document.getElementById("rail-kbd-help-btn"),
      document.getElementById("rendered-view"),
      document.getElementById("skip-link"),
    ]);
  }
  document.body.appendChild(pop);
  _pbpKbdHelpPopEl = pop;
  return pop;
}

// Mutual exclusion with the other popover families (explain-pop / pb-hl-bar
// / pb-hl-card / fn-pop / search-pop): explicitly hide any other open
// popover first, same belt-and-suspenders pattern md-highlight.js already
// uses before opening #explain-pop.
// Rows are (re)built on every open (retro KBD-3): the video rows depend on
// what the page can actually do right now -- md-video.js publishes the
// live key set (bilibili has no player protocol, so Space / arrows / r / f
// are not offered there), and captions may land after the first open.
// Non-video rows get the same live-anchor treatment for t/v/a (K86): those
// three chips' listeners are wired up conditionally -- pbpTrInit (t/v) and
// pbpAskInit (a) both bail out when AI is off, and pbpTrInit also bails
// when the article is already in the target language -- so the static row
// list used to keep listing them as dead keys. d/e stay unconditional on
// purpose: dict (d) works fully without AI and explain (e) renders its own
// not-configured message rather than doing nothing, and both only go quiet
// when the user has explicitly turned selectionTrigger off themselves, so
// there is no "why doesn't this work" surprise to fix. Known trade-off:
// #tr-section is created lazily and later removed by _pbpTrBuildWork
// (md-translate.js) once it turns out nothing on the page is translatable,
// so a help panel opened very early -- before that async pass settles --
// can briefly list t/v moments before they go dead again.
function _pbpKbdHelpFillList(list) {
  list.replaceChildren();
  let rows = PBP_KBD_HELP_ROWS;
  const canBookmark = () => !document.body.hasAttribute("data-local-document");
  const kbdHelpLiveByChip = {
    s: canBookmark,
    l: canBookmark,
    "Shift+S": canBookmark,
    t: () => !!document.getElementById("tr-section"),
    v: () => !!document.getElementById("tr-section"),
    a: () => !!document.getElementById("ask-open")
  };
  rows = rows.filter((row) => {
    const isLive = kbdHelpLiveByChip[row.chips[0]];
    return !isLive || isLive();
  });
  if (document.body.classList.contains("video-mode")) {
    const live = (typeof window.pbpVideoShortcutKeys === "function") ? window.pbpVideoShortcutKeys() : null;
    rows = rows.concat(PBP_KBD_HELP_VIDEO_ROWS.filter((r) => !live || r.chips.every((c) => live.has(c))));
  }
  rows.forEach((row) => {
    const li = document.createElement("li");
    li.className = "kbd-help-row";
    const chipWrap = document.createElement("span");
    chipWrap.className = "kbd-help-chips";
    row.chips.forEach((c) => {
      const kbd = document.createElement("kbd");
      kbd.className = "kbd-help-chip";
      kbd.textContent = c;
      chipWrap.appendChild(kbd);
    });
    li.appendChild(chipWrap);
    const desc = document.createElement("span");
    desc.className = "kbd-help-desc";
    desc.textContent = t(row.key);
    li.appendChild(desc);
    list.appendChild(li);
  });
}

function _pbpKbdHelpOpen() {
  const pop = _pbpKbdHelpEnsurePop();
  const lst = pop.querySelector(".kbd-help-list");
  if (lst) _pbpKbdHelpFillList(lst);
  _pbpReaderHideOtherPopovers(pop);
  if (!pop.matches(":popover-open")) pop.showPopover();
  if (!document.activeElement || document.activeElement === document.body) {
    pop.focus({ preventScroll: true });
  }
}

// "?" hotkey: same typing/modifier gate pattern as the bare-letter hotkeys,
// EXCEPT shiftKey is explicitly allowed through (not rejected) -- "?" is
// typed as Shift+/ on most keyboard layouts, so e.shiftKey is normally true
// for this key and must not be treated as a modifier that cancels the
// shortcut.
function _pbpKbdHelpOnKeyDown(e) {
  if (e.key !== "?" || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const ae = document.activeElement;
  if (typeof pbpTrIsTypingContext === "function"
    && pbpTrIsTypingContext(ae && ae.tagName, !!(ae && ae.isContentEditable))) return;
  e.preventDefault();
  _pbpKbdHelpOpen();
}

// Shared rail-bottom row (spec sec.1.1, R2 batch): ONE flex row container
// appended as #rail's LAST child, holding every small rail-bottom text
// button. Idempotent via a plain id lookup (not a dataset flag -- a second
// call from a different feature's init must find and reuse the same row,
// not skip because ITS OWN flag was never set) so whichever of
// _pbpKbdHelpInit / _pbpZenInit runs first creates it and the other just
// appends into it -- neither call owns creation. Interface for any FUTURE
// rail-bottom text button: call this, then row.appendChild(yourButton) --
// never rail.appendChild directly, never a new sibling container class.
function _pbpRailBottomRow() {
  const rail = document.getElementById("rail");
  if (!rail) return null;
  let row = document.getElementById("rail-bottom-row");
  if (row) return row;
  row = document.createElement("div");
  row.id = "rail-bottom-row";
  row.className = "row";
  rail.appendChild(row); // Reading toggles stay last, after the source-tools disclosure.
  return row;
}

let _pbpKbdHelpInited = false;

function _pbpKbdHelpInit() {
  if (_pbpKbdHelpInited) return;
  _pbpKbdHelpInited = true;
  document.addEventListener("keydown", _pbpKbdHelpOnKeyDown);
  const row = _pbpRailBottomRow();
  if (row) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.id = "rail-kbd-help-btn";
    btn.className = "rail-kbd-help-btn";
    btn.innerHTML = PBP_ICONS.keyboard; // static shared constant; label rides title/aria
    btn.title = t("kbdHelpRailBtn");
    btn.setAttribute("aria-label", t("kbdHelpRailBtn"));
    // K87: literal "?" (not "Shift+Slash") -- _pbpKbdHelpOnKeyDown below
    // judges e.key !== "?", and on QWERTZ/AZERTY layouts "?" needs different
    // modifiers than US, so the key NAME is the only spelling that stays
    // accurate everywhere (same reasoning as the "/" search shortcut above).
    btn.setAttribute("aria-keyshortcuts", "?");
    btn.addEventListener("click", () => _pbpKbdHelpOpen());
    row.appendChild(btn);
  }
}

// ---- R2: Zen (focus) reading mode (spec sec.1/3/4 -- "z" hotkey / rail
// button / #zen-bar). Scroll-preservation on enter/exit/width-cycle reuses
// the block-index + fraction technique the Raw<->Rendered toggle (md-
// preview.js:889-930) and its own R9 restore (md-preview.js:955-1029)
// already established -- pbpReaderPickScrollAnchor (this file's pure
// section, above) is the shared math; pbpAiBlocks/pbpAiIndexBlocks/
// pbpAiBlockEl (md-ai-core.js) and trOnlyScrollTarget (md-preview.js) are
// the genuinely page-global pieces this file can reach. NOTE:
// md-preview.js's own pbpScrollMapBlocks() wrapper is NOT page-global --
// it's declared inside that file's `(async function () {...})()` IIFE, so
// it is invisible outside md-preview.js despite looking like a top-level
// declaration; _pbpZenScrollBlocks() below is this file's own copy of its
// three-line body against the genuinely-global pbpAiBlocks/
// pbpAiIndexBlocks pair. Also reaches md-preview.js's own
// pbpRailDrawerClose() (Step 3, this batch) to force-close the mobile
// drawer on zen entry, and moves focus off of #rail before it's hidden if
// that's where focus was -- see _pbpZenEnter() below for both. Spec
// sec.1.4: no R9 self-scroll suppression window is needed here -- the
// settle call's programmatic scroll lands on the correct NEW position, so
// even if it re-arms R9's own save-scroll debounce (md-preview.js), R9
// saving that position is harmless (unlike R9's OWN restore-vs-save race,
// which the suppression window there exists to prevent). ----
// Default 720 (2026-10-19 reader critique, user ruling): 880 ran English to
// ~110 characters a line. The narrow step moved 680 -> 720 with it, so the
// default is the first step; a stored 680 is now unrecognized and lands on it.
const PBP_ZEN_WIDTHS = [720, 880, 1080];
const PBP_ZEN_DEFAULT_WIDTH = 720;
let _pbpZenWidth = PBP_ZEN_DEFAULT_WIDTH; // in-memory current width (px); loaded async below. Zen ON/OFF itself is never persisted (spec sec.1.1) -- only this width step is.
let _pbpZenWidthTouched = false; // user cycled before the async load landed -> late read is stale, ignore it
let _pbpZenBarEl = null;
let _pbpZenOpener = null;
let _pbpZenFadeTimer = null;
let _pbpZenInited = false;
// Study view (video pages) captured on zen entry so zen exit can put it back:
// entering zen surfaces the ARTICLE (the pbp:ensure-article-visible dispatch in
// _pbpZenEnter), which silently discards a timeline the reader had picked by
// hand. Scoped to the zen transition itself rather than to that shared event --
// md-preview.js dispatches it for TOC jumps, Ask citations and highlight jumps
// too, and restoring the timeline on THOSE would be a worse surprise than the
// bug. Session-only, never persisted: md-video.js's stored per-video view must
// only ever record a user choice (its audit U4 rule), so the restore goes
// through the no-persist accessor.
let _pbpZenPrevStudyView = null;

// This file's own copy of md-preview.js's pbpScrollMapBlocks() body (see
// the header comment above) against the same genuinely page-global
// pbpAiBlocks/pbpAiIndexBlocks pair -- force-indexes #rendered-view once
// if nothing has indexed it yet (translate/ask only index when AI is
// configured, so this can't assume it already ran), same defensive shape
// every existing caller of that pair already uses.
function _pbpZenScrollBlocks() {
  if (typeof pbpAiBlocks !== "function") return [];
  if (!pbpAiBlocks().length && typeof pbpAiIndexBlocks === "function") {
    const view = document.getElementById("rendered-view");
    if (view) pbpAiIndexBlocks(view);
  }
  return pbpAiBlocks();
}

// Capture-before-relayout half of the scroll-preservation technique:
// topmost visible block + the fraction already scrolled into it, via this
// file's own pbpReaderPickScrollAnchor (pure section, above). null in raw
// view -- #rendered-view is display:none there (.content-view.hidden), so
// every rect would read 0x0 -- same scope limit _pbpReaderSaveScroll
// (md-preview.js:956) already accepts for the R9 save path; a raw-view
// zen toggle simply doesn't reposition scroll, an accepted simplification.
function _pbpZenCaptureAnchor() {
  if (document.body.classList.contains("raw-active")) return null;
  // At the very top, NO anchor is the right anchor: re-settling would
  // scrollIntoView the first block and eat the article's top padding. A
  // layout change at scrollY=0 should leave the reader at scrollY=0
  // (Codex, plan B -- benefits width cycling and the typography tiers alike).
  if (window.scrollY === 0) return null;
  const blocks = _pbpZenScrollBlocks();
  if (!blocks.length) return null;
  const rects = pbpReaderCollectAnchorRects(blocks, (b) => (typeof trOnlyScrollTarget === "function" ? trOnlyScrollTarget(b.el) : b.el).getBoundingClientRect());
  return typeof pbpReaderPickScrollAnchor === "function" ? pbpReaderPickScrollAnchor(rects) : null;
}

// Re-settle half: resolve the anchor against the block list AFTER the
// layout change (the class/style mutations already happened synchronously
// above each call site below) -- same scrollIntoView + scrollBy(frac *
// height) shape as md-preview.js's own R9 applyRestore().
function _pbpZenSettleAnchor(anchor) {
  if (!anchor || typeof pbpAiBlockEl !== "function") return;
  const blockEl = pbpAiBlockEl(anchor.n);
  if (!blockEl) return;
  const target = typeof trOnlyScrollTarget === "function" ? trOnlyScrollTarget(blockEl) : blockEl;
  target.scrollIntoView({ block: "start" });
  const frac = Math.min(Math.max(Number(anchor.frac) || 0, 0), 1);
  if (frac > 0) {
    const h = target.getBoundingClientRect().height;
    if (h > 0) window.scrollBy(0, frac * h);
  }
}

// No second, delayed settle (2026-11-05 user decision): none of the layout
// properties zen, the width cycle or the Ask panel change is transitioned any
// more -- .doc-body's max-width never was, and main's margin-left/margin-right
// now apply at once -- so the geometry right after the class/style mutation is
// already the final one, with or without reduced motion. Every call site
// therefore settles exactly once, synchronously, via _pbpZenSettleAnchor. The
// old transitionend/300ms second phase is gone with it: its fallback leg was
// the one that dragged a reader who had scrolled on within 300ms back to the
// pre-scroll anchor (see _pbpTypoSet below).

// Width persistence: chrome.storage.local, per-device, same shape as
// pbp_srch_regex above. The storage key stays pbp_zen_width -- it predates the
// zen/normal width unification and a rename would orphan every existing user's
// saved step for zero benefit. The stored value drives BOTH modes (--pbp-width
// on .doc-body, md-preview.css), so it has to be APPLIED, not just remembered
// for a later zen entry.
//
// That apply happens BEFORE the first render, in md-preview.js: the value rides
// the same storage read as the preview payload and the typography tiers, and is
// handed over here through window._pbpZenWidthStored -- the identical
// pre-render-apply + handoff pattern _pbpTypoInit already consumes for
// pbp_font_tier/pbp_leading_tier. On that path this function is only the
// in-memory mirror plus the control labels: _pbpZenInit runs on "pbp:rendered",
// which is dispatched long after the first paint, so applying an off-default step
// here made every such reader watch the article re-lay out from the CSS
// fallback once per open -- .doc-body's max-width has no transition to soften
// it (md-preview.css) and the re-settle moved their scroll position too.
//
// The self-read below stays as the fallback for md-preview.js's init dying
// before its storage read landed; only that async path can race a click, so
// only it needs the touched-guard. An unrecognized stored value (a stale format
// from a future/rolled-back version) degrades to the default on both paths
// rather than propagating garbage into --pbp-width.
function _pbpZenLoadWidth() {
  const stored = (typeof window !== "undefined" && window._pbpZenWidthStored) || null;
  if (stored) {
    _pbpZenWidth = PBP_ZEN_WIDTHS.indexOf(stored.width) !== -1 ? stored.width : PBP_ZEN_DEFAULT_WIDTH;
    _pbpZenUpdateWidthBtn(); // already applied pre-render; re-applying would only churn layout
    return;
  }
  if (typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) return;
  try {
    chrome.storage.local.get({ pbp_zen_width: PBP_ZEN_DEFAULT_WIDTH }, (res) => {
      // The cycle buttons are clickable before this async read lands; a user
      // interaction is fresher truth than the stored step it already
      // overwrote, so a late arrival must not clobber it (Codex acceptance).
      if (_pbpZenWidthTouched) return;
      _pbpZenWidth = (res && PBP_ZEN_WIDTHS.indexOf(res.pbp_zen_width) !== -1) ? res.pbp_zen_width : PBP_ZEN_DEFAULT_WIDTH;
      if (_pbpZenWidth !== PBP_ZEN_DEFAULT_WIDTH) _pbpZenApplyWidth(); // default == CSS fallback: applying would only churn layout
      else _pbpZenUpdateWidthBtn(); // still label the buttons with the resolved step
    });
  } catch (_) { /* swallow-ok: advisory local UI state/preference persistence degrades without interrupting reader */ }
}

// Single apply path shared by load + both cycle buttons: sets the
// mode-independent --pbp-width, relabels every width control, and re-settles
// the scroll anchor once (max-width does not transition).
function _pbpZenApplyWidth() {
  const anchor = _pbpZenCaptureAnchor();
  if (_pbpZenWidth === 880 || _pbpZenWidth === 1080) {
    document.documentElement.style.setProperty("--pbp-width", _pbpZenWidth + "px");
  } else {
    document.documentElement.style.removeProperty("--pbp-width");
  }
  document.body.style.setProperty("--pbp-width", _pbpZenWidth + "px");
  try { localStorage.setItem("md-preview-width", String(_pbpZenWidth)); } catch (_) { /* swallow-ok: pre-paint width mirror is best-effort */ }
  _pbpZenUpdateWidthBtn();
  _pbpZenSettleAnchor(anchor);
}

// Width control sync: the "Aa" panel's measure row is the only width control
// in and out of zen, showing the step as its pressed segment. The rail-bottom
// and zen-bar cycle buttons are gone (2026-10-20 reader critique item 5, then
// the user's ruling the same day): width belongs with size / spacing /
// appearance, and a second control beside "Aa" only duplicated it.
function _pbpZenUpdateWidthBtn() {
  _pbpTypoSyncPop(); // function declaration below; no-op until the panel exists
}

// Lazily builds the singleton #zen-bar (spec sec.1.3): NOT a popover -- no
// Esc/light-dismiss semantics, it stays mounted (CSS-hidden outside
// body.zen) for the rest of the page's life once zen is entered once.
function _pbpZenEnsureBar() {
  if (_pbpZenBarEl) return _pbpZenBarEl;
  const bar = document.createElement("div");
  bar.id = "zen-bar";

  // "Aa" typography entry (plan B): text, not an inline SVG -- plain Latin
  // glyphs carry no emoji/dingbat slow-font risk (rules/ui-fonts-icons.md).
  const typoBtn = document.createElement("button");
  typoBtn.type = "button";
  typoBtn.id = "zen-typo-btn";
  typoBtn.className = "zen-btn";
  typoBtn.textContent = "Aa";
  typoBtn.setAttribute("aria-label", t("typoPanelAria"));
  typoBtn.title = t("typoPanelAria");
  typoBtn.addEventListener("click", () => _pbpTypoToggle(typoBtn));
  bar.appendChild(typoBtn);

  const exitBtn = document.createElement("button");
  exitBtn.type = "button";
  exitBtn.id = "zen-exit-btn";
  exitBtn.className = "zen-btn";
  exitBtn.innerHTML = (typeof PBP_ICONS === "object" && PBP_ICONS && PBP_ICONS.cross) || "";
  exitBtn.setAttribute("aria-label", t("zenExitAria"));
  exitBtn.title = t("zenExitAria");
  exitBtn.addEventListener("click", _pbpZenExit);
  bar.appendChild(exitBtn);

  document.body.appendChild(bar);
  _pbpZenBarEl = bar;
  return bar;
}

// The one write path for reading width (the "Aa" panel's measure segments):
// persisted (spec sec.1.2), applied mode-independently via _pbpZenApplyWidth,
// which also re-syncs the panel. An unrecognized step is ignored. The .set() promise gets a .catch:
// storage failure must stay silent-but-handled, not an unhandled rejection
// (Codex review).
function _pbpZenSetWidth(width) {
  if (PBP_ZEN_WIDTHS.indexOf(width) === -1) return;
  _pbpZenWidthTouched = true; // see _pbpZenLoadWidth: a late storage read must not undo this click
  _pbpZenWidth = width;
  _pbpZenApplyWidth();
  if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
    try { chrome.storage.local.set({ pbp_zen_width: _pbpZenWidth }).catch(() => { /* swallow-ok: advisory local UI state/preference persistence degrades without interrupting reader */ }); } catch (_) { /* swallow-ok: advisory local UI state/preference persistence degrades without interrupting reader */ }
  }
}

// Mouse-idle fade (spec sec.1.3): 2s of stillness fades #zen-bar to near-
// invisible + pointer-events:none (CSS .faded, md-preview.css); any
// mousemove restores it immediately; #zen-bar:focus-within overrides
// .faded in CSS so a keyboard user tabbed onto a bar button never has it
// fade under them.
function _pbpZenOnMouseMove() {
  if (_pbpZenBarEl) _pbpZenBarEl.classList.remove("faded");
  clearTimeout(_pbpZenFadeTimer);
  _pbpZenFadeTimer = setTimeout(() => {
    if (_pbpZenBarEl) _pbpZenBarEl.classList.add("faded");
  }, 2000);
}

function _pbpZenArmFade() {
  document.addEventListener("mousemove", _pbpZenOnMouseMove, { passive: true });
  _pbpZenOnMouseMove(); // starts the 2s countdown immediately on entry, same effect as a real mousemove would
}

// Zero-leak teardown (spec sec.1.3): removes the listener + clears the
// timer + un-fades the bar so the NEXT zen entry starts from a clean state.
function _pbpZenDisarmFade() {
  document.removeEventListener("mousemove", _pbpZenOnMouseMove);
  clearTimeout(_pbpZenFadeTimer);
  _pbpZenFadeTimer = null;
  if (_pbpZenBarEl) _pbpZenBarEl.classList.remove("faded");
}

// Enter zen. Two adversarial-review fixes live here (see corrections 4/5
// above): (a) force-closes the mobile drawer via md-preview.js's
// pbpRailDrawerClose() -- entering zen from the ONLY reachable mobile path
// (the zen button inside the open drawer) must not leave body.rail-open /
// the scrim's visible state / #rail's dialog attributes stranded, or
// exiting zen would resurrect the drawer overlay; (b) if focus was inside
// #rail before this call (the rail button that was just clicked, or a
// keyboard user tabbed onto it before pressing "z"), #rail is about to be
// display:none'd out from under that focus, so focus is explicitly moved
// to #zen-exit-btn once the bar exists -- otherwise the browser blurs the
// vanishing element and focus silently falls back to <body> with no
// indication of where it went. The ordinary "z"-from-elsewhere path (focus
// NOT inside #rail) is untouched -- it never had a focus-loss problem, and
// forcing focus onto the bar in that case would be a needless surprise
// mid-document.
function _pbpZenEnter() {
  if (document.body.classList.contains("zen")) return;
  // Zen is a reading mode of the ARTICLE: surface it if a video workspace
  // has the timeline in front (audit U6; no-op elsewhere). Read the outgoing
  // view FIRST so _pbpZenExit can restore it (see _pbpZenPrevStudyView).
  // window.-qualified + typeof-guarded, exactly like this file's other
  // md-video.js accessor call (window.pbpVideoShortcutKeys): that module is an
  // IIFE that publishes its API on window, and a page without it (every
  // non-video article) simply records null.
  _pbpZenPrevStudyView = (typeof window.pbpVideoStudyView === "function") ? window.pbpVideoStudyView() : null;
  try { document.dispatchEvent(new CustomEvent("pbp:ensure-article-visible")); } catch (_) { /* swallow-ok: cross-module CustomEvent listener isolation */ }
  const anchor = _pbpZenCaptureAnchor();
  const ae = document.activeElement;
  const focusWasInRail = !!ae?.closest?.("#rail, #rail-toggle");
  _pbpZenOpener = document.body.classList.contains("rail-open") ? document.getElementById("rail-toggle") : ae;
  // No width write here: --pbp-width is mode-independent (set on load/cycle),
  // so entering zen only hides chrome -- the column never resizes.
  document.body.classList.add("zen");
  if (typeof pbpRailDrawerClose === "function") pbpRailDrawerClose();
  _pbpZenEnsureBar();
  _pbpZenUpdateWidthBtn();
  _pbpZenSettleAnchor(anchor);
  _pbpZenArmFade();
  if (focusWasInRail) {
    const exitBtn = document.getElementById("zen-exit-btn");
    if (exitBtn) exitBtn.focus();
  }
}

function _pbpZenExit() {
  if (!document.body.classList.contains("zen")) return;
  const anchor = _pbpZenCaptureAnchor();
  const returnFocus = _pbpZenBarEl?.contains(document.activeElement);
  const opener = _pbpZenOpener;
  _pbpZenOpener = null;
  document.body.classList.remove("zen");
  // --pbp-width deliberately survives exit (mode-independent width).
  _pbpZenSettleAnchor(anchor);
  _pbpZenDisarmFade();
  // Hand the timeline back if entering zen took it away (see
  // _pbpZenPrevStudyView). No persist argument: this is the programmatic half
  // of a round trip, not a view the reader picked. Runs after the settle so the
  // accessor's own view-scroll bookkeeping sees the final article position.
  const prev = _pbpZenPrevStudyView;
  _pbpZenPrevStudyView = null;
  if (prev === "timeline" && typeof window.pbpVideoStudyView === "function") {
    // Only if the programmatic flip is still what is on screen. "b" works
    // inside zen and persists (md-video.js toggleStudyView, persist=true), so a
    // reader who switched views in there has already stated a preference --
    // restoring over it would put the screen at odds with what was just
    // written to pbp_video_view, and this restore does not persist, so the next
    // open would flip back again. If the current view is no longer the
    // "reading" that entering zen forced, the round trip is over.
    let live = null;
    try { live = window.pbpVideoStudyView(); } catch (_) { /* swallow-ok: advisory local UI state/preference persistence degrades without interrupting reader */ }
    if (live === "reading") {
      try { window.pbpVideoStudyView("timeline"); } catch (_) { /* swallow-ok: advisory local UI state/preference persistence degrades without interrupting reader */ }
    }
  }
  if (returnFocus && typeof pbpRestoreSurfaceFocus === "function") {
    pbpRestoreSurfaceFocus([opener, document.getElementById("rail-toggle"),
      document.getElementById("rail-zen-btn"), document.getElementById("rendered-view")], null);
  }
}

function _pbpZenToggle() {
  if (document.body.classList.contains("zen")) _pbpZenExit();
  else _pbpZenEnter();
}

// Same 4-condition gate as this file's own "?" hotkey (_pbpKbdHelpOnKeyDown,
// above) and md-highlight.js's "h" hotkey -- z is
// a bare letter, so shiftKey is REJECTED like every other bare-letter
// hotkey in this codebase (unlike "/" and "?", which are already-shifted
// characters on most keyboard layouts and so are exempted from the shift
// check; z has no such exemption).
function _pbpZenOnKeyDown(e) {
  if ((e.key !== "z" && e.key !== "Z") || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
  if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
  const ae = document.activeElement;
  if (typeof pbpTrIsTypingContext === "function"
    && pbpTrIsTypingContext(ae && ae.tagName, !!(ae && ae.isContentEditable))) return;
  e.preventDefault();
  _pbpZenToggle();
}

function _pbpZenInit() {
  if (_pbpZenInited) return;
  _pbpZenInited = true;
  _pbpZenLoadWidth();
  document.addEventListener("keydown", _pbpZenOnKeyDown);
  const row = _pbpRailBottomRow();
  if (row) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.id = "rail-zen-btn";
    btn.className = "rail-kbd-help-btn"; // spec sec.1.1: reuse the existing rail-bottom visual, don't fork a near-duplicate rule
    btn.innerHTML = PBP_ICONS.zen; // static shared constant; label rides title/aria
    btn.title = t("zenEnterBtn");
    btn.setAttribute("aria-label", t("zenEnterBtn"));
    // K87: click below calls _pbpZenEnter() (not a toggle), but that is still
    // an accurate description of "z" -- this button lives inside #rail, which
    // zen mode hides from the a11y tree entirely, so it is only ever
    // reachable while non-zen, where enter and toggle are the same action.
    btn.setAttribute("aria-keyshortcuts", "z");
    btn.addEventListener("click", () => _pbpZenEnter());
    row.appendChild(btn);
    // No width button here any more: outside zen the reading width lives in
    // the "Aa" panel's measure row (_pbpTypoEnsurePop), next to size, spacing
    // and appearance.
  }
  const ds = typeof document !== "undefined" && document.documentElement ? document.documentElement.dataset : null;
  const startInZen = !!((ds && ds.readerPreZen === "1") || (typeof window !== "undefined" && window._pbpDefaultZen === true));
  if (typeof window !== "undefined") window._pbpPreZenSettled = true;
  if (ds && "readerPreZen" in ds) delete ds.readerPreZen;
  if (startInZen && !document.body.classList.contains("video-mode")) {
    _pbpZenEnter();
  }
}

// ---- Reader typography runtime ("Aa" panel, plan B, Codex-adjudicated).
// Pure maps + sanitizer live in the pure section above (pbpTypoSanitize);
// the INITIAL application happens in md-preview.js before the first render
// (the tiers ride the same storage read as the preview payload -- no extra
// IPC, no re-layout flash). This section owns the runtime panel, the two
// "Aa" entry points (zen bar + rail bottom), anchor-preserving re-layout,
// and persistence. Storage contract mirrors pbp_zen_width exactly:
// chrome.storage.local, per-device, touched-guard against stale async
// reads. ----
let _pbpTypoFont = 0;
let _pbpTypoLeading = 0;
let _pbpTypoFamily = "sans";
let _pbpTypoTouched = false; // same stale-async-read guard as _pbpZenWidthTouched
let _pbpTypoPopEl = null;
let _pbpTypoInited = false;

// Writes only the key(s) in `patch`: a tab that changed one tier must not
// overwrite the other tier another reader tab stored meanwhile.
function _pbpTypoPersist(patch) {
  if (typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) return;
  if (!patch || !Object.keys(patch).length) return;
  try { chrome.storage.local.set(patch).catch(() => { /* swallow-ok: advisory local storage read/write degrades to in-memory reader state */ }); } catch (_) { /* swallow-ok: advisory local storage read/write degrades to in-memory reader state */ }
}

function _pbpTypoPersistSynced(patch) {
  if (!patch || !Object.keys(patch).length) return;
  if (typeof persistSettings === "function" && typeof chrome !== "undefined" && chrome.storage && chrome.storage.sync) {
    try { persistSettings(patch).catch(() => { /* swallow-ok: advisory settings write degrades to in-memory reader state */ }); } catch (_) { /* swallow-ok: advisory settings write degrades to in-memory reader state */ }
    return;
  }
  _pbpTypoPersist(patch);
}

// Runtime tier change: capture the reading anchor, swap the vars, re-settle --
// the same preserve-position contract width cycling honors (and via the
// scrollY=0 guard in _pbpZenCaptureAnchor, a change at the top of the page
// leaves the reader at the top). Settle is the SYNC single-shot
// _pbpZenSettleAnchor, never a delayed second phase: the removed
// _pbpZenSettleAfterLayout's 300ms leg yanked a user who scrolled within those
// 300ms back to the pre-scroll anchor (Codex acceptance, reproduced live:
// settle 1834 -> user scrolls 2600 -> dragged back to 1834).
function _pbpTypoSet(fontTier, leadingTier) {
  _pbpTypoTouched = true;
  const anchor = _pbpZenCaptureAnchor();
  const t2 = pbpTypoApplyVars(fontTier, leadingTier);
  const localPatch = {};
  const syncPatch = {};
  if (t2.font !== _pbpTypoFont) localPatch.pbp_font_tier = t2.font;
  if (t2.leading !== _pbpTypoLeading) syncPatch.mdLeadingTier = t2.leading;
  _pbpTypoFont = t2.font;
  _pbpTypoLeading = t2.leading;
  _pbpTypoSyncPop();
  _pbpZenSettleAnchor(anchor);
  _pbpTypoPersist(localPatch);
  _pbpTypoPersistSynced(syncPatch);
}

function _pbpTypoSetFamily(rawFamily) {
  _pbpTypoTouched = true;
  const next = typeof pbpTypoFamilyNorm === "function" ? pbpTypoFamilyNorm(rawFamily) : (rawFamily === "serif" ? "serif" : "sans");
  const anchor = _pbpZenCaptureAnchor();
  if (typeof pbpTypoApplyFamily === "function") pbpTypoApplyFamily(next);
  else if (typeof document !== "undefined" && document.documentElement && document.documentElement.dataset) {
    if (next === "serif") document.documentElement.dataset.readerFont = "serif";
    else delete document.documentElement.dataset.readerFont;
  }
  const changed = next !== _pbpTypoFamily;
  _pbpTypoFamily = next;
  _pbpTypoSyncPop();
  _pbpZenSettleAnchor(anchor);
  if (changed) _pbpTypoPersistSynced({ mdFontFamily: next });
}

if (typeof window !== "undefined") {
  window.pbpTypoSyncFromStorage = (incoming) => {
    if (!incoming || typeof incoming !== "object") return;
    const anchor = _pbpZenCaptureAnchor();
    let changed = false;
    if ("leading" in incoming) {
      const t2 = pbpTypoApplyVars(_pbpTypoFont, incoming.leading);
      if (t2.leading !== _pbpTypoLeading) {
        _pbpTypoLeading = t2.leading;
        changed = true;
      }
    }
    if ("family" in incoming) {
      const fam = typeof pbpTypoApplyFamily === "function"
        ? pbpTypoApplyFamily(incoming.family)
        : (incoming.family === "serif" ? "serif" : "sans");
      if (fam !== _pbpTypoFamily) {
        _pbpTypoFamily = fam;
        changed = true;
      }
    }
    _pbpTypoSyncPop();
    if (changed) _pbpZenSettleAnchor(anchor);
  };
}

// Panel state -> DOM sync: percentage readout, stepper end-stops, leading
// segment pressed states. aria-disabled, never the disabled attribute -- a
// real disabled would drop focus to <body> the instant the boundary tier is
// reached under the user's pointer (same Chromium behavior the image-fix
// button already works around).
function _pbpTypoSyncPop() {
  if (!_pbpTypoPopEl) return;
  const val = _pbpTypoPopEl.querySelector(".typo-value");
  if (val) {
    const pct = Math.round(PBP_TYPO_FONT_SCALES[String(_pbpTypoFont)] * 100) + "%";
    val.textContent = pct;
    const atDefault = _pbpTypoFont === 0;
    val.setAttribute("aria-disabled", atDefault ? "true" : "false");
    if (atDefault) { val.removeAttribute("title"); val.removeAttribute("aria-label"); }
    else {
      val.title = t("resetToDefault");
      val.setAttribute("aria-label", pct + " \u00b7 " + t("resetToDefault")); // keep the figure in the accessible name
    }
  }
  const minus = _pbpTypoPopEl.querySelector("#typo-font-minus");
  const plus = _pbpTypoPopEl.querySelector("#typo-font-plus");
  if (minus) minus.setAttribute("aria-disabled", _pbpTypoFont <= -2 ? "true" : "false");
  if (plus) plus.setAttribute("aria-disabled", _pbpTypoFont >= 2 ? "true" : "false");
  const scheme = (typeof window.pbpReaderSchemeGet === "function") ? window.pbpReaderSchemeGet() : "auto";
  _pbpTypoPopEl.querySelectorAll(".typo-seg-btn").forEach((b) => {
    const on = ("scheme" in b.dataset) ? b.dataset.scheme === scheme
      : ("width" in b.dataset) ? Number(b.dataset.width) === _pbpZenWidth
      : ("family" in b.dataset) ? b.dataset.family === _pbpTypoFamily
      : Number(b.dataset.tier) === _pbpTypoLeading;
    b.setAttribute("aria-pressed", on ? "true" : "false");
  });
}

// Lazily builds the singleton #typo-pop: native popover="auto" (Esc +
// light-dismiss for free), same family as #fn-pop/#kbd-help-pop. Four rows:
// font-size stepper (Lucide minus / readout, which resets to 100% / Lucide plus -- drawn, not the
// ASCII "-" / "+" it used to print, 2026-10-21),
// then three-way segments (aria-pressed toggles, .srch-regex vocabulary) for
// leading, reading width and appearance.
function _pbpTypoEnsurePop() {
  if (_pbpTypoPopEl) return _pbpTypoPopEl;
  const pop = document.createElement("div");
  pop.id = "typo-pop";
  pop.className = "pop-panel";
  pop.setAttribute("popover", "auto");
  pop.setAttribute("aria-label", t("typoPanelAria"));

  const fontRow = document.createElement("div");
  fontRow.className = "typo-row";
  const fontLabel = document.createElement("span");
  fontLabel.className = "typo-label";
  fontLabel.textContent = t("typoFontLabel");
  fontRow.appendChild(fontLabel);
  const steps = document.createElement("div");
  steps.className = "row";
  const minus = document.createElement("button");
  minus.type = "button";
  minus.id = "typo-font-minus";
  minus.className = "typo-step";
  minus.innerHTML = PBP_ICONS.minus; // static shared constant; the name rides title/aria-label
  minus.setAttribute("aria-label", t("typoFontSmaller"));
  minus.title = t("typoFontSmaller");
  minus.addEventListener("click", () => { if (minus.getAttribute("aria-disabled") !== "true") _pbpTypoSet(_pbpTypoFont - 1, _pbpTypoLeading); });
  // The readout doubles as the way back to 100%: a button while the size is
  // off-default (title + aria-label name the action), inert at the default
  // (aria-disabled, same end-stop convention as the steppers). _pbpTypoSyncPop
  // keeps its label and state in step.
  const val = document.createElement("button");
  val.type = "button";
  val.className = "typo-value";
  val.setAttribute("aria-live", "polite"); // readout announces the new tier for AT users
  val.addEventListener("click", () => { if (val.getAttribute("aria-disabled") !== "true") _pbpTypoSet(0, _pbpTypoLeading); });
  const plus = document.createElement("button");
  plus.type = "button";
  plus.id = "typo-font-plus";
  plus.className = "typo-step";
  plus.innerHTML = PBP_ICONS.plus;
  plus.setAttribute("aria-label", t("typoFontLarger"));
  plus.title = t("typoFontLarger");
  plus.addEventListener("click", () => { if (plus.getAttribute("aria-disabled") !== "true") _pbpTypoSet(_pbpTypoFont + 1, _pbpTypoLeading); });
  steps.appendChild(minus);
  steps.appendChild(val);
  steps.appendChild(plus);
  fontRow.appendChild(steps);
  pop.appendChild(fontRow);

  const familyRow = document.createElement("div");
  familyRow.className = "typo-row";
  const familyLabel = document.createElement("span");
  familyLabel.className = "typo-label";
  familyLabel.textContent = t("typoFamilyLabel");
  familyRow.appendChild(familyLabel);
  const familySeg = document.createElement("div");
  familySeg.className = "typo-seg";
  familySeg.setAttribute("role", "group");
  familySeg.setAttribute("aria-label", t("typoFamilyLabel"));
  [["sans", "typoFamilySans"], ["serif", "typoFamilySerif"]].forEach(([fam, key]) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "typo-seg-btn";
    b.dataset.family = fam;
    b.textContent = t(key);
    b.addEventListener("click", () => _pbpTypoSetFamily(fam));
    familySeg.appendChild(b);
  });
  familyRow.appendChild(familySeg);
  pop.appendChild(familyRow);

  const leadRow = document.createElement("div");
  leadRow.className = "typo-row";
  const leadLabel = document.createElement("span");
  leadLabel.className = "typo-label";
  leadLabel.textContent = t("typoLeadingLabel");
  leadRow.appendChild(leadLabel);
  const seg = document.createElement("div");
  seg.className = "typo-seg";
  seg.setAttribute("role", "group");
  seg.setAttribute("aria-label", t("typoLeadingLabel"));
  [[-1, "typoLeadingCompact"], [0, "typoLeadingNormal"], [1, "typoLeadingRelaxed"]].forEach(([tier, key]) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "typo-seg-btn";
    b.dataset.tier = String(tier);
    b.textContent = t(key);
    b.addEventListener("click", () => _pbpTypoSet(_pbpTypoFont, tier));
    seg.appendChild(b);
  });
  leadRow.appendChild(seg);
  pop.appendChild(leadRow);

  // Measure row (2026-10-20 reader critique, item 5): the three reading-width
  // steps as the same segment family, so the current step is visible instead
  // of hiding behind a cycle button's tooltip. Writes through _pbpZenSetWidth,
  // the zen bar's path -- one storage key (pbp_zen_width), one apply.
  const widthRow = document.createElement("div");
  widthRow.className = "typo-row";
  const widthLabel = document.createElement("span");
  widthLabel.className = "typo-label";
  widthLabel.textContent = t("typoWidthLabel");
  widthRow.appendChild(widthLabel);
  const widthSeg = document.createElement("div");
  widthSeg.className = "typo-seg";
  widthSeg.setAttribute("role", "group");
  widthSeg.setAttribute("aria-label", t("typoWidthLabel"));
  const widthKeys = ["typoWidthNarrow", "typoWidthMedium", "typoWidthWide"]; // one per PBP_ZEN_WIDTHS step, in order
  PBP_ZEN_WIDTHS.forEach((width, i) => {
    const key = widthKeys[i];
    const b = document.createElement("button");
    b.type = "button";
    b.className = "typo-seg-btn";
    b.dataset.width = String(width);
    b.textContent = t(key);
    b.addEventListener("click", () => _pbpZenSetWidth(width));
    widthSeg.appendChild(b);
  });
  widthRow.appendChild(widthSeg);
  pop.appendChild(widthRow);

  // Third row (theme model 2026-08-25): the reader's per-device light/dark
  // override -- Follow (the global Theme, plus the video-page default) /
  // Light / Dark. Same three-way segment family as line spacing; the value
  // lives in md-preview.js (pbpReaderSchemeGet/Set), which persists it as
  // pbp_color_scheme next to the typography tiers.
  const schemeRow = document.createElement("div");
  schemeRow.className = "typo-row";
  const schemeLabel = document.createElement("span");
  schemeLabel.className = "typo-label";
  schemeLabel.textContent = t("typoSchemeLabel");
  schemeRow.appendChild(schemeLabel);
  const schemeSeg = document.createElement("div");
  schemeSeg.className = "typo-seg";
  schemeSeg.setAttribute("role", "group");
  schemeSeg.setAttribute("aria-label", t("typoSchemeLabel"));
  [["auto", "typoSchemeAuto"], ["light", "typoSchemeLight"], ["dark", "typoSchemeDark"]].forEach(([mode, key]) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "typo-seg-btn";
    b.dataset.scheme = mode;
    b.textContent = t(key);
    b.addEventListener("click", () => {
      if (typeof window.pbpReaderSchemeSet === "function") window.pbpReaderSchemeSet(mode);
      _pbpTypoSyncPop();
    });
    schemeSeg.appendChild(b);
  });
  schemeRow.appendChild(schemeSeg);
  pop.appendChild(schemeRow);

  if (typeof pbpBindPopoverFocusReturn === "function") {
    pbpBindPopoverFocusReturn(pop, () => [
      _pbpTypoAnchorEl,
      document.getElementById("rail-typo-btn"),
      document.getElementById("zen-typo-btn"),
      document.getElementById("rendered-view"),
      document.getElementById("skip-link"),
    ]);
  }
  document.body.appendChild(pop);
  _pbpTypoPopEl = pop;
  return pop;
}

let _pbpTypoAnchorEl = null;

// Open next to whichever "Aa" was clicked -- same mutual exclusion +
// measure-then-place flow as _pbpFnOpenPop; clicking the same entry again
// closes (toggle).
function _pbpTypoToggle(anchorEl) {
  const pop = _pbpTypoEnsurePop();
  if (pop.matches(":popover-open")) { try { pop.hidePopover(); } catch (_) { /* swallow-ok: popover state transition or selector guard on detached/closed element */ } return; }
  _pbpTypoAnchorEl = anchorEl || null;
  _pbpReaderHideOtherPopovers(pop);
  _pbpTypoSyncPop();
  const rect = anchorEl.getBoundingClientRect();
  pop.showPopover();
  pop.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - pop.offsetWidth - 8)) + "px";
  const pos = (typeof pbpTrPeekPopPos === "function")
    ? pbpTrPeekPopPos(rect, pop.offsetHeight, window.innerHeight)
    : { top: rect.bottom + 8 };
  pop.style.top = pos.top + "px";
}

function _pbpTypoInit() {
  if (_pbpTypoInited) return;
  _pbpTypoInited = true;
  const stored = (typeof window !== "undefined" && window._pbpTypoStored) || null;
  if (stored) {
    // md-preview.js already read + applied these before the first render;
    // this is just the in-memory mirror for the panel.
    const t2 = pbpTypoSanitize(stored.font, stored.leading);
    _pbpTypoFont = t2.font;
    _pbpTypoLeading = t2.leading;
    _pbpTypoFamily = typeof pbpTypoFamilyNorm === "function"
      ? pbpTypoFamilyNorm(stored.family)
      : (stored.family === "serif" ? "serif" : "sans");
  } else if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
    // Fallback (md-preview.js init died before its storage read): own async
    // load with the same touched-guard as _pbpZenLoadWidth.
    try {
      const readFallback = async () => {
        const s = typeof getSettingsStorage === "function"
          ? await (await getSettingsStorage()).get({ mdLeadingTier: null, mdFontFamily: null })
          : {};
        const loc = await chrome.storage.local.get({ pbp_font_tier: 0, pbp_leading_tier: 0, pbp_font_family: "sans" });
        if (_pbpTypoTouched) return;
        const lead = (s.mdLeadingTier === -1 || s.mdLeadingTier === 0 || s.mdLeadingTier === 1) ? s.mdLeadingTier : loc.pbp_leading_tier;
        const fam = (s.mdFontFamily === "sans" || s.mdFontFamily === "serif") ? s.mdFontFamily : loc.pbp_font_family;
        const t2 = pbpTypoApplyVars(loc.pbp_font_tier, lead);
        _pbpTypoFont = t2.font;
        _pbpTypoLeading = t2.leading;
        _pbpTypoFamily = typeof pbpTypoApplyFamily === "function" ? pbpTypoApplyFamily(fam) : (fam === "serif" ? "serif" : "sans");
        _pbpTypoSyncPop();
      };
      void readFallback().catch(() => { /* swallow-ok: advisory local UI state/preference persistence degrades without interrupting reader */ });
    } catch (_) { /* swallow-ok: advisory local UI state/preference persistence degrades without interrupting reader */ }
  }
  const row = _pbpRailBottomRow();
  if (row) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.id = "rail-typo-btn";
    btn.className = "rail-kbd-help-btn"; // same rail-bottom text-button family as its neighbors
    btn.textContent = "Aa";
    btn.setAttribute("aria-label", t("typoPanelAria"));
    btn.title = t("typoPanelAria");
    btn.addEventListener("click", () => _pbpTypoToggle(btn));
    row.appendChild(btn);
  }
}

// ---- bootstrap: ONE shared "pbp:rendered" listener for every
// md-reader.js feature (spec sec.8: R3 footnotes / R4 search / "?"
// keyboard help all live in this one file). Later tasks extend this
// SAME block by adding one more try-wrapped init call each -- never
// register a second "pbp:rendered" listener here. Each call is
// independently try/catched so one feature's init failure can never
// block a sibling feature's init. Same once-listener idiom as
// md-highlight.js / md-ask.js / md-translate.js; the test harness loads
// this file on file:// and never dispatches "pbp:rendered", so this
// registration is inert there. ----
// Code-block copy button (Feather copy). Injected at runtime, never by the
// renderer: exports rebuild their DOM from markdown via renderMarkdown, so
// the button can't leak into .md/.html/EPUB output. Persistent, not
// hover-revealed (reader ban on hover-triggered chrome); the .btn-label span
// is what flashButtonLabel writes into, so the SVG survives the "copied"
// flash.
// Alias of the shared copy icon (was a hand-copied Feather twin of it).
const PBP_COPY_CODE_SVG = typeof PBP_ICONS !== "undefined" ? PBP_ICONS.copy : "";
function _pbpCopyCodeInject() {
  const view = document.getElementById("rendered-view");
  if (!view) return;
  for (const pre of view.querySelectorAll("pre")) {
    if (pre.querySelector(".pb-copy-code")) continue;
    const code = pre.querySelector("code");
    if (!code || !code.textContent.trim()) continue;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "pb-copy-code";
    btn.title = t("mdCopyCode");
    btn.setAttribute("aria-label", t("mdCopyCode"));
    btn.innerHTML = PBP_COPY_CODE_SVG; // static constant, never page content
    const label = document.createElement("span");
    label.className = "btn-label";
    btn.appendChild(label);
    btn.addEventListener("click", () => {
      // copyToClipboard (md-preview.js) flashes the label and announces via
      // #copy-status; reading textContent here keeps hljs spans out, while
      // pbpCleanCopiedCode strips leading `$ ` on pure shell command blocks.
      copyToClipboard(pbpCleanCopiedCode(code.textContent), btn);
    });
    pre.appendChild(btn);
  }
}
function _pbpCopyCodeInit() {
  _pbpCopyCodeInject();
  // Re-renders (engine switch) replace #rendered-view wholesale; re-inject.
  document.addEventListener("pbp:rendered", _pbpCopyCodeInject);
}

// ---- R6: Reader image lightbox (#pb-lightbox) ----
// Top-layer popover="manual" viewer mounted on document.body (zero DOM mutation
// inside #rendered-view). Opens on unmodified click or Enter/Space on eligible
// images (and image-wrapper <a> links), keeps true external web links native,
// progressively upgrades MediaWiki/srcset/GitHub images on demand, and bridges
// directly into Explain Image when a vision-capable model is active.
let _pbpLbEl = null;
let _pbpLbItems = [];
let _pbpLbIndex = 0;
let _pbpLbStartImg = null;
let _pbpLbReturnFocus = null;
let _pbpLbScale = 1;
let _pbpLbTx = 0;
let _pbpLbTy = 0;
let _pbpLbReqId = 0;
let _pbpLbProbe = null;
let _pbpLbOpenUrl = "";
let _pbpLbDragged = false;
let _pbpLbDragState = null;
let _pbpLbKeyWired = false;
let _pbpLbViewWired = false;
let _pbpLbResizeObs = null;
let _pbpLbObservedView = null;
let _pbpLbObservedWidth = 0;
let _pbpLbResizeRaf = 0;

function pbpLightboxEligibleImage(img) {
  if (!img || img.tagName !== "IMG") return false;
  if (!img.closest || !img.closest("#rendered-view")) return false;
  if (img.classList && img.classList.contains("pbp-img-broken")) return false;
  const rawSrc = String(img.currentSrc || img.getAttribute("src") || "").trim();
  if (!rawSrc) return false;
  if (img.complete && (img.naturalWidth === 0 || img.naturalHeight === 0)) return false;
  const rect = typeof img.getBoundingClientRect === "function" ? img.getBoundingClientRect() : null;
  const rw = rect ? rect.width : 0;
  const rh = rect ? rect.height : 0;
  if (rw > 0 && rh > 0) {
    return Math.min(rw, rh) >= PBP_LB_MIN_SHORT && Math.max(rw, rh) >= PBP_LB_MIN_LONG;
  }
  if (img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
    return Math.min(img.naturalWidth, img.naturalHeight) >= PBP_LB_MIN_SHORT
      && Math.max(img.naturalWidth, img.naturalHeight) >= PBP_LB_MIN_LONG;
  }
  const aw = parseInt(img.getAttribute("width") || "0", 10);
  const ah = parseInt(img.getAttribute("height") || "0", 10);
  return Math.min(aw, ah) >= PBP_LB_MIN_SHORT && Math.max(aw, ah) >= PBP_LB_MIN_LONG;
}

function _pbpLightboxClassifyImgAnchor(img) {
  const none = { intercept: false, openHref: "", highResSrc: "" };
  const anchor = img && img.closest ? img.closest("a[href]") : null;
  if (!anchor) return none;
  if (anchor.querySelectorAll("img").length !== 1) return none;
  if ((anchor.textContent || "").trim()) return none;
  const base = (typeof location !== "undefined" && /^https?:$/i.test(location.protocol)) ? location.href : "";
  return pbpLightboxClassifyUrl(anchor.getAttribute("href") || "", base);
}

function pbpLightboxImageCaption(img) {
  if (!img) return "";
  const fig = img.closest ? img.closest("figure") : null;
  if (fig) {
    const fc = fig.querySelector("figcaption");
    const fcText = fc ? (fc.textContent || "").replace(/\s+/g, " ").trim() : "";
    if (fcText) return fcText;
  }
  const infoTd = img.closest ? img.closest("table.pbp-infobox td") : null;
  if (infoTd) {
    const p = infoTd.querySelector("p");
    const pText = p ? (p.textContent || "").replace(/\s+/g, " ").trim() : "";
    if (pText) return pText;
  }
  const parentP = img.closest ? img.closest("p") : null;
  if (parentP && parentP.querySelectorAll("img").length === 1) {
    const em = parentP.querySelector("em");
    const emText = em ? (em.textContent || "").replace(/\s+/g, " ").trim() : "";
    const pText = (parentP.textContent || "").replace(/\s+/g, " ").trim();
    if (emText && pText === emText) return emText;
  }
  const alt = String(img.getAttribute("alt") || "").replace(/\s+/g, " ").trim();
  if (alt && !/^(?:diagram|image|refer to caption)$/i.test(alt)) return alt;
  return "";
}

function _pbpLightboxSyncA11y() {
  if (typeof document === "undefined") return;
  const view = document.getElementById("rendered-view");
  if (!view) return;
  const rawActive = !!(document.body && document.body.classList.contains("raw-active"));
  for (const a of view.querySelectorAll('a[data-pbp-zoom="1"]')) {
    delete a.dataset.pbpZoom;
  }
  for (const img of view.querySelectorAll("img")) {
    const eligible = !rawActive && pbpLightboxEligibleImage(img);
    const anchor = img.closest("a[href]");
    if (eligible && !anchor) {
      img.dataset.pbpZoom = "1";
      if (!img.hasAttribute("tabindex")) {
        img.setAttribute("tabindex", "0");
        img.dataset.pbpLbTab = "1";
      }
      img.setAttribute("aria-haspopup", "dialog");
      if (!String(img.getAttribute("alt") || "").trim() && !img.hasAttribute("aria-label")) {
        const src = String(img.currentSrc || img.getAttribute("src") || "").trim();
        const fallback = (typeof pbpVisionImageLabel === "function")
          ? pbpVisionImageLabel("", src, t("lightboxLabel"))
          : t("lightboxLabel");
        img.setAttribute("aria-label", fallback);
        img.dataset.pbpLbLabel = "1";
      }
    } else if (eligible && anchor) {
      const cls = _pbpLightboxClassifyImgAnchor(img);
      if (cls.intercept) {
        img.dataset.pbpZoom = "1";
        anchor.dataset.pbpZoom = "1";
      } else {
        delete img.dataset.pbpZoom;
      }
      if (img.dataset.pbpLbTab === "1") {
        img.removeAttribute("tabindex");
        delete img.dataset.pbpLbTab;
      }
      if (img.dataset.pbpLbLabel === "1") {
        img.removeAttribute("aria-label");
        delete img.dataset.pbpLbLabel;
      }
    } else {
      delete img.dataset.pbpZoom;
      if (img.dataset.pbpLbTab === "1") {
        img.removeAttribute("tabindex");
        delete img.dataset.pbpLbTab;
      }
      if (img.getAttribute("aria-haspopup") === "dialog" && img.dataset.pbpVisionTab !== "1") {
        img.removeAttribute("aria-haspopup");
      }
      if (img.dataset.pbpLbLabel === "1") {
        img.removeAttribute("aria-label");
        delete img.dataset.pbpLbLabel;
      }
    }
  }
}

function _pbpLightboxCollectImages(activeImg) {
  const view = document.getElementById("rendered-view");
  if (!view) return activeImg ? [activeImg] : [];
  const bilingual = !!(document.body && document.body.classList.contains("tr-bilingual"));
  const preferTr = !!(activeImg && activeImg.closest && activeImg.closest(".pb-tr"));
  const list = [];
  for (const img of view.querySelectorAll("img")) {
    if (!pbpLightboxEligibleImage(img)) continue;
    if (_pbpFnIsHidden(img)) continue;
    if (bilingual) {
      const inTr = !!(img.closest && img.closest(".pb-tr"));
      if (inTr !== preferTr) {
        const host = inTr ? img.closest(".pb-tr") : img.closest("[data-pb]");
        const counterpart = inTr
          ? (host && host.previousElementSibling && host.previousElementSibling.hasAttribute("data-pb") ? host.previousElementSibling : null)
          : (host && host.nextElementSibling && host.nextElementSibling.classList && host.nextElementSibling.classList.contains("pb-tr") ? host.nextElementSibling : null);
        // A different picture (or a hidden paired copy) on the preferred
        // side must not exclude this one from navigation.
        if (counterpart && Array.from(counterpart.querySelectorAll("img")).some((other) =>
          !_pbpFnIsHidden(other) && pbpReaderImageSource(other) === pbpReaderImageSource(img))) continue;
      }
    }
    list.push(img);
  }
  if (activeImg && !list.includes(activeImg)) list.push(activeImg);
  return list;
}

function _pbpLightboxApplyI18n(lb) {
  lb.setAttribute("aria-label", t("lightboxLabel"));
  const setTip = (id, key) => {
    const el = lb.querySelector("#" + id);
    if (!el) return;
    const label = t(key);
    el.title = label;
    el.setAttribute("aria-label", label);
  };
  setTip("pb-lb-zoom-out", "lightboxZoomOut");
  setTip("pb-lb-zoom-in", "lightboxZoomIn");
  setTip("pb-lb-zoom-reset", "lightboxZoomReset");
  setTip("pb-lb-open", "lightboxOpenNewTab");
  setTip("pb-lb-close", "lightboxClose");
  setTip("pb-lb-prev", "lightboxPrev");
  setTip("pb-lb-next", "lightboxNext");
  const exBtn = lb.querySelector("#pb-lb-explain");
  if (exBtn) {
    const exLabel = t("visionActionExplain");
    exBtn.title = exLabel;
    exBtn.setAttribute("aria-label", exLabel);
    const sp = exBtn.querySelector("span");
    if (sp) sp.textContent = exLabel;
  }
}

function _pbpLightboxApplyTransform() {
  if (!_pbpLbEl) return;
  const imgEl = _pbpLbEl.querySelector("#pb-lb-img");
  if (!imgEl) return;
  if (_pbpLbScale <= 1) {
    _pbpLbTx = 0;
    _pbpLbTy = 0;
  }
  imgEl.style.transform = "translate3d(" + Math.round(_pbpLbTx) + "px, " + Math.round(_pbpLbTy) + "px, 0) scale(" + _pbpLbScale.toFixed(3) + ")";
  imgEl.dataset.zoomed = _pbpLbScale > 1.01 ? "1" : "0";
  const resetBtn = _pbpLbEl.querySelector("#pb-lb-zoom-reset");
  if (resetBtn) resetBtn.textContent = Math.round(_pbpLbScale * 100) + "%";
  const outBtn = _pbpLbEl.querySelector("#pb-lb-zoom-out");
  if (outBtn) outBtn.disabled = _pbpLbScale <= PBP_LB_MIN_SCALE + 0.01;
  const inBtn = _pbpLbEl.querySelector("#pb-lb-zoom-in");
  if (inBtn) inBtn.disabled = _pbpLbScale >= PBP_LB_MAX_SCALE - 0.01;
}

function _pbpLightboxSetScale(nextScale, resetPan = false) {
  _pbpLbScale = Math.max(PBP_LB_MIN_SCALE, Math.min(PBP_LB_MAX_SCALE, nextScale));
  if (resetPan || _pbpLbScale <= 1) {
    _pbpLbTx = 0;
    _pbpLbTy = 0;
  }
  _pbpLightboxApplyTransform();
}

function _pbpLightboxCancelProbe() {
  _pbpLbReqId++;
  if (_pbpLbProbe) {
    _pbpLbProbe.onload = null;
    _pbpLbProbe.onerror = null;
    try { _pbpLbProbe.src = ""; } catch (_) { /* swallow-ok: probe cleanup guard */ }
    _pbpLbProbe = null;
  }
}

function _pbpLightboxStartHighRes(candidates, explicitOpenHref) {
  _pbpLightboxCancelProbe();
  if (!candidates.length || !_pbpLbEl) return;
  const reqId = _pbpLbReqId;
  let idx = 0;
  const tryNext = () => {
    if (reqId !== _pbpLbReqId || !_pbpLbEl || !_pbpLbEl.matches(":popover-open")) return;
    if (idx >= candidates.length) return;
    const cand = candidates[idx++];
    const probe = new Image();
    probe.referrerPolicy = "no-referrer";
    _pbpLbProbe = probe;
    probe.onload = () => {
      if (reqId !== _pbpLbReqId || !_pbpLbEl || !_pbpLbEl.matches(":popover-open")) return;
      if (probe.naturalWidth > 0 && probe.naturalHeight > 0) {
        const imgEl = _pbpLbEl.querySelector("#pb-lb-img");
        if (imgEl) imgEl.src = cand;
        if (!explicitOpenHref) {
          _pbpLbOpenUrl = cand;
          const openBtn = _pbpLbEl.querySelector("#pb-lb-open");
          if (openBtn) openBtn.hidden = false;
        }
        _pbpLbProbe = null;
        return;
      }
      tryNext();
    };
    probe.onerror = () => {
      if (reqId !== _pbpLbReqId) return;
      tryNext();
    };
    probe.src = cand;
  };
  tryNext();
}

function _pbpLightboxRender() {
  if (!_pbpLbEl || !_pbpLbItems.length) return;
  _pbpLbIndex = Math.max(0, Math.min(_pbpLbItems.length - 1, _pbpLbIndex));
  const srcImg = _pbpLbItems[_pbpLbIndex];
  const lbImg = _pbpLbEl.querySelector("#pb-lb-img");
  const curSrc = String(srcImg.currentSrc || srcImg.getAttribute("src") || "").trim();
  const anchorCls = _pbpLightboxClassifyImgAnchor(srcImg);
  const base = (typeof location !== "undefined" && /^https?:$/i.test(location.protocol)) ? location.href : "";

  _pbpLightboxCancelProbe();
  _pbpLbScale = 1;
  _pbpLbTx = 0;
  _pbpLbTy = 0;
  _pbpLbDragged = false;
  if (lbImg) {
    lbImg.alt = srcImg.getAttribute("alt") || "";
    lbImg.src = curSrc;
  }
  _pbpLightboxApplyTransform();

  const total = _pbpLbItems.length;
  const countEl = _pbpLbEl.querySelector(".lb-count");
  if (countEl) {
    countEl.textContent = (_pbpLbIndex + 1) + " / " + total;
    countEl.hidden = total <= 1;
  }
  const prevBtn = _pbpLbEl.querySelector("#pb-lb-prev");
  const nextBtn = _pbpLbEl.querySelector("#pb-lb-next");
  if (prevBtn) { prevBtn.hidden = total <= 1; prevBtn.disabled = _pbpLbIndex <= 0; }
  if (nextBtn) { nextBtn.hidden = total <= 1; nextBtn.disabled = _pbpLbIndex >= total - 1; }

  const httpSrc = /^https?:\/\//i.test(curSrc) ? curSrc : "";
  _pbpLbOpenUrl = anchorCls.openHref || httpSrc || "";
  const openBtn = _pbpLbEl.querySelector("#pb-lb-open");
  if (openBtn) openBtn.hidden = !/^https?:\/\//i.test(_pbpLbOpenUrl);

  const exBtn = _pbpLbEl.querySelector("#pb-lb-explain");
  if (exBtn) {
    const canExplain = typeof window.pbpExplainVisionAvailable === "function" && window.pbpExplainVisionAvailable();
    exBtn.hidden = !canExplain;
  }

  const caption = pbpLightboxImageCaption(srcImg);
  const foot = _pbpLbEl.querySelector(".lb-foot");
  const capEl = _pbpLbEl.querySelector(".lb-caption");
  if (capEl) capEl.textContent = caption;
  if (foot) foot.hidden = !caption;

  const candidates = pbpLightboxHighResCandidates(
    curSrc,
    srcImg.getAttribute("srcset") || "",
    anchorCls.highResSrc || "",
    base
  );
  if (candidates.length) _pbpLightboxStartHighRes(candidates, anchorCls.openHref || "");
}

function _pbpLightboxStep(delta) {
  if (!_pbpLbItems.length) return;
  const next = _pbpLbIndex + delta;
  if (next < 0 || next >= _pbpLbItems.length) return;
  _pbpLbIndex = next;
  _pbpLightboxRender();
}

function _pbpLightboxTriggerExplain(fromKeyboard = false) {
  const targetImg = _pbpLbItems[_pbpLbIndex] || null;
  if (!targetImg) return;
  if (typeof window.pbpExplainVisionAvailable !== "function" || !window.pbpExplainVisionAvailable()) return;
  if (typeof window.pbpExplainImageFromLightbox !== "function") return;
  pbpLightboxClose({ suppressFocusReturn: true });
  window.pbpExplainImageFromLightbox(targetImg, fromKeyboard);
}

function _pbpLightboxEnsure() {
  if (_pbpLbEl && _pbpLbEl.isConnected) return _pbpLbEl;
  const lb = document.createElement("div");
  lb.id = "pb-lightbox";
  lb.setAttribute("popover", "manual");
  lb.setAttribute("role", "dialog");
  lb.setAttribute("aria-modal", "true");

  const head = document.createElement("div");
  head.className = "lb-head";

  const count = document.createElement("span");
  count.className = "lb-count";
  head.appendChild(count);

  const zoomOut = document.createElement("button");
  zoomOut.type = "button";
  zoomOut.id = "pb-lb-zoom-out";
  zoomOut.className = "action-btn icon-only lb-zoom";
  zoomOut.innerHTML = (typeof PBP_ICONS === "object" && PBP_ICONS && PBP_ICONS.minus) || "";
  zoomOut.addEventListener("click", () => _pbpLightboxSetScale(_pbpLbScale / 1.25));
  head.appendChild(zoomOut);

  const zoomReset = document.createElement("button");
  zoomReset.type = "button";
  zoomReset.id = "pb-lb-zoom-reset";
  zoomReset.className = "action-btn lb-zoom";
  zoomReset.textContent = "100%";
  zoomReset.addEventListener("click", () => {
    if (Math.abs(_pbpLbScale - 1) > 0.01 || _pbpLbTx || _pbpLbTy) _pbpLightboxSetScale(1, true);
    else _pbpLightboxSetScale(2, true);
  });
  head.appendChild(zoomReset);

  const zoomIn = document.createElement("button");
  zoomIn.type = "button";
  zoomIn.id = "pb-lb-zoom-in";
  zoomIn.className = "action-btn icon-only lb-zoom";
  zoomIn.innerHTML = (typeof PBP_ICONS === "object" && PBP_ICONS && PBP_ICONS.plus) || "";
  zoomIn.addEventListener("click", () => _pbpLightboxSetScale(_pbpLbScale * 1.25));
  head.appendChild(zoomIn);

  const exBtn = document.createElement("button");
  exBtn.type = "button";
  exBtn.id = "pb-lb-explain";
  exBtn.className = "action-btn lb-explain";
  exBtn.hidden = true;
  exBtn.innerHTML = (typeof PBP_ICONS === "object" && PBP_ICONS && PBP_ICONS.messageSquareText) || "";
  const exSpan = document.createElement("span");
  exBtn.appendChild(exSpan);
  exBtn.addEventListener("click", (e) => _pbpLightboxTriggerExplain(e.detail === 0));
  head.appendChild(exBtn);

  const openBtn = document.createElement("button");
  openBtn.type = "button";
  openBtn.id = "pb-lb-open";
  openBtn.className = "action-btn icon-only lb-open";
  openBtn.hidden = true;
  openBtn.innerHTML = (typeof PBP_ICONS === "object" && PBP_ICONS && PBP_ICONS.extOpen) || "";
  openBtn.addEventListener("click", () => {
    if (/^https?:\/\//i.test(_pbpLbOpenUrl)) {
      window.open(_pbpLbOpenUrl, "_blank", "noopener,noreferrer");
    }
  });
  head.appendChild(openBtn);

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.id = "pb-lb-close";
  closeBtn.className = "action-btn icon-only lb-close";
  closeBtn.innerHTML = (typeof PBP_ICONS === "object" && PBP_ICONS && PBP_ICONS.cross) || "";
  closeBtn.addEventListener("click", () => pbpLightboxClose());
  head.appendChild(closeBtn);
  lb.appendChild(head);

  const stage = document.createElement("div");
  stage.className = "lb-stage";

  const prevBtn = document.createElement("button");
  prevBtn.type = "button";
  prevBtn.id = "pb-lb-prev";
  prevBtn.className = "action-btn icon-only lb-nav";
  prevBtn.innerHTML = (typeof PBP_ICONS === "object" && PBP_ICONS && PBP_ICONS.chevronLeft) || "";
  prevBtn.addEventListener("click", (e) => { e.stopPropagation(); _pbpLightboxStep(-1); });
  stage.appendChild(prevBtn);

  const imgEl = document.createElement("img");
  imgEl.id = "pb-lb-img";
  imgEl.className = "lb-img";
  imgEl.setAttribute("referrerpolicy", "no-referrer");
  imgEl.draggable = false;
  imgEl.addEventListener("dblclick", (e) => {
    e.stopPropagation();
    if (Math.abs(_pbpLbScale - 1) > 0.01 || _pbpLbTx || _pbpLbTy) _pbpLightboxSetScale(1, true);
    else _pbpLightboxSetScale(2, true);
  });
  imgEl.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || _pbpLbScale <= 1.01) return;
    _pbpLbDragged = false;
    _pbpLbDragState = { id: e.pointerId, startX: e.clientX, startY: e.clientY, baseTx: _pbpLbTx, baseTy: _pbpLbTy };
    if (typeof imgEl.setPointerCapture === "function") {
      try { imgEl.setPointerCapture(e.pointerId); } catch (_) { /* swallow-ok: synthetic pointer event has no active capture id */ }
    }
    e.preventDefault();
  });
  imgEl.addEventListener("pointermove", (e) => {
    if (!_pbpLbDragState || e.pointerId !== _pbpLbDragState.id) return;
    const dx = e.clientX - _pbpLbDragState.startX;
    const dy = e.clientY - _pbpLbDragState.startY;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) _pbpLbDragged = true;
    _pbpLbTx = _pbpLbDragState.baseTx + dx;
    _pbpLbTy = _pbpLbDragState.baseTy + dy;
    _pbpLightboxApplyTransform();
  });
  const endDrag = (e) => {
    if (!_pbpLbDragState || (e && e.pointerId !== _pbpLbDragState.id)) return;
    _pbpLbDragState = null;
    if (typeof imgEl.releasePointerCapture === "function") {
      try { imgEl.releasePointerCapture(e.pointerId); } catch (_) { /* swallow-ok: pointer already released */ }
    }
  };
  imgEl.addEventListener("pointerup", endDrag);
  imgEl.addEventListener("pointercancel", endDrag);
  stage.appendChild(imgEl);

  const nextBtn = document.createElement("button");
  nextBtn.type = "button";
  nextBtn.id = "pb-lb-next";
  nextBtn.className = "action-btn icon-only lb-nav";
  nextBtn.innerHTML = (typeof PBP_ICONS === "object" && PBP_ICONS && PBP_ICONS.chevronRight) || "";
  nextBtn.addEventListener("click", (e) => { e.stopPropagation(); _pbpLightboxStep(1); });
  stage.appendChild(nextBtn);

  stage.addEventListener("wheel", (e) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.15 : (1 / 1.15);
    _pbpLightboxSetScale(_pbpLbScale * factor);
  }, { passive: false });
  stage.addEventListener("click", (e) => {
    if (_pbpLbDragged) { _pbpLbDragged = false; return; }
    if (e.target === stage) pbpLightboxClose();
  });
  lb.appendChild(stage);

  const foot = document.createElement("div");
  foot.className = "lb-foot";
  foot.hidden = true;
  const caption = document.createElement("div");
  caption.className = "lb-caption";
  foot.appendChild(caption);
  lb.appendChild(foot);

  document.body.appendChild(lb);
  _pbpLbEl = lb;
  return lb;
}

function _pbpLightboxFocusables(lb) {
  return Array.from(lb.querySelectorAll("button")).filter((b) => !b.hidden && !b.disabled);
}

function _pbpLightboxOnKeydown(e) {
  if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
  const lb = _pbpLbEl;
  const open = !!(lb && lb.isConnected && lb.matches && lb.matches(":popover-open"));
  if (open) {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      pbpLightboxClose();
      return;
    }
    if (e.key === "Tab") {
      const f = _pbpLightboxFocusables(lb);
      if (f.length) {
        const cur = document.activeElement;
        const idx = f.indexOf(cur);
        const nextIdx = e.shiftKey ? (idx <= 0 ? f.length - 1 : idx - 1) : (idx < 0 || idx >= f.length - 1 ? 0 : idx + 1);
        e.preventDefault();
        f[nextIdx].focus({ preventScroll: true });
      }
      e.stopPropagation();
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "ArrowLeft") { e.preventDefault(); e.stopPropagation(); _pbpLightboxStep(-1); return; }
    if (e.key === "ArrowRight") { e.preventDefault(); e.stopPropagation(); _pbpLightboxStep(1); return; }
    if (e.key === "+" || e.key === "=") { e.preventDefault(); e.stopPropagation(); _pbpLightboxSetScale(_pbpLbScale * 1.25); return; }
    if (e.key === "-" || e.key === "_") { e.preventDefault(); e.stopPropagation(); _pbpLightboxSetScale(_pbpLbScale / 1.25); return; }
    if (e.key === "0") { e.preventDefault(); e.stopPropagation(); _pbpLightboxSetScale(1, true); return; }
    if (String(e.key || "").toLowerCase() === "e" && !e.shiftKey) {
      if (typeof window.pbpExplainVisionAvailable === "function" && window.pbpExplainVisionAvailable()) {
        e.preventDefault();
        e.stopPropagation();
        _pbpLightboxTriggerExplain(true);
        return;
      }
    }
    if ((e.key === "Enter" || e.key === " ") && e.target && lb.contains(e.target)) {
      e.stopPropagation();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    return;
  }

  if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  if (document.body && document.body.classList.contains("raw-active")) return;
  if (e.key === "Enter" || e.key === " ") {
    const img = e.target && e.target.tagName === "IMG" && !e.target.closest("a[href]") ? e.target : null;
    if (!img || !pbpLightboxEligibleImage(img)) return;
    e.preventDefault();
    if (typeof _pbpExplainHideImgBtn === "function") _pbpExplainHideImgBtn();
    pbpLightboxOpen(img, { fromKeyboard: true });
  }
}

function _pbpLightboxWireKeydown() {
  if (_pbpLbKeyWired || typeof document === "undefined") return;
  _pbpLbKeyWired = true;
  document.addEventListener("keydown", _pbpLightboxOnKeydown, true);
}

function pbpLightboxOpen(img, opts = null) {
  if (!img || !pbpLightboxEligibleImage(img)) return false;
  if (document.body && document.body.classList.contains("raw-active")) return false;
  _pbpLightboxWireKeydown();
  const lb = _pbpLightboxEnsure();
  _pbpLightboxApplyI18n(lb);
  _pbpLbStartImg = img;
  _pbpLbItems = _pbpLightboxCollectImages(img);
  _pbpLbIndex = Math.max(0, _pbpLbItems.indexOf(img));
  const ae = document.activeElement;
  _pbpLbReturnFocus = (ae && ae !== document.body && !lb.contains(ae))
    ? ae
    : (img.closest("a[href]") || img);

  _pbpReaderHideOtherPopovers(lb);
  if (typeof _pbpExplainHideImgBtn === "function") _pbpExplainHideImgBtn();
  if (!lb.matches(":popover-open")) {
    try { lb.showPopover(); } catch (_) { /* swallow-ok: popover state transition guard */ return false; }
  }
  _pbpLightboxRender();
  const closeBtn = lb.querySelector("#pb-lb-close");
  if (closeBtn) {
    try { closeBtn.focus({ preventScroll: true }); } catch (_) { /* swallow-ok: focus guard */ }
  }
  return lb.matches(":popover-open");
}

function pbpLightboxClose(opts = null) {
  _pbpLightboxCancelProbe();
  _pbpLbDragState = null;
  _pbpLbDragged = false;
  const lb = _pbpLbEl;
  const wasOpen = !!(lb && lb.isConnected && lb.matches && lb.matches(":popover-open"));
  if (wasOpen) {
    try { lb.hidePopover(); } catch (_) { /* swallow-ok: popover state transition guard */ }
  }
  const curImg = _pbpLbItems[_pbpLbIndex] || null;
  const navigated = !!(curImg && _pbpLbStartImg && curImg !== _pbpLbStartImg);
  const ret = _pbpLbReturnFocus;
  _pbpLbItems = [];
  _pbpLbIndex = 0;
  _pbpLbStartImg = null;
  _pbpLbReturnFocus = null;
  if (!wasOpen || (opts && opts.suppressFocusReturn)) return;
  let target = navigated && curImg && curImg.isConnected
    ? (curImg.closest("a[href]") || curImg)
    : ((ret && ret.isConnected) ? ret : (curImg && curImg.isConnected ? (curImg.closest("a[href]") || curImg) : null));
  if (target && target.isConnected) {
    if (navigated && typeof target.getBoundingClientRect === "function") {
      const r = target.getBoundingClientRect();
      if (r.bottom < 0 || r.top > window.innerHeight) {
        pbpScrollIntoView(target, { block: "center", behavior: "instant" });
      }
    }
    if (typeof target.focus === "function") {
      try { target.focus({ preventScroll: true }); } catch (_) { /* swallow-ok: focus guard */ }
    }
  }
}

function _pbpLightboxOnClick(e) {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  if (document.body && document.body.classList.contains("raw-active")) return;
  const sel = typeof window.getSelection === "function" ? window.getSelection() : null;
  if (sel && !sel.isCollapsed && String(sel.toString() || "").trim()) return;
  const img = e.target && typeof e.target.closest === "function" ? e.target.closest("img") : null;
  if (!img || !pbpLightboxEligibleImage(img)) return;
  const anchor = img.closest("a[href]");
  if (anchor) {
    const cls = _pbpLightboxClassifyImgAnchor(img);
    if (!cls.intercept) return;
  }
  e.preventDefault();
  pbpLightboxOpen(img, { fromKeyboard: false });
}

function _pbpLightboxInit() {
  const view = document.getElementById("rendered-view");
  if (!view) return;
  _pbpLightboxWireKeydown();
  if (!view.dataset.pbpLbBound) {
    view.dataset.pbpLbBound = "1";
    view.addEventListener("click", _pbpLightboxOnClick);
  }
  if (!_pbpLbViewWired) {
    _pbpLbViewWired = true;
    const onAsset = (e) => {
      const tEl = e && e.target;
      if (tEl && tEl.tagName === "IMG" && tEl.closest && tEl.closest("#rendered-view")) {
        _pbpLightboxSyncA11y();
      }
    };
    document.addEventListener("load", onAsset, true);
    document.addEventListener("error", onAsset, true);
    document.addEventListener("pbp:rendered", _pbpLightboxSyncA11y);
    if (typeof ResizeObserver !== "function" && typeof window !== "undefined") {
      window.addEventListener("resize", () => {
        if (_pbpLbResizeRaf) return;
        const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame : (fn) => setTimeout(fn, 16);
        _pbpLbResizeRaf = raf(() => {
          _pbpLbResizeRaf = 0;
          _pbpLightboxSyncA11y();
        });
      });
    }
  }
  if (typeof ResizeObserver === "function" && view !== _pbpLbObservedView) {
    if (_pbpLbResizeObs) {
      try { _pbpLbResizeObs.disconnect(); } catch (_) { /* swallow-ok: ResizeObserver disconnect guard */ }
    }
    _pbpLbObservedView = view;
    _pbpLbObservedWidth = Math.round(view.clientWidth || 0);
    _pbpLbResizeObs = new ResizeObserver(() => {
      const curView = document.getElementById("rendered-view");
      if (!curView) return;
      const w = Math.round(curView.clientWidth || 0);
      if (w === _pbpLbObservedWidth) return;
      _pbpLbObservedWidth = w;
      if (_pbpLbResizeRaf) return;
      const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame : (fn) => setTimeout(fn, 16);
      _pbpLbResizeRaf = raf(() => {
        _pbpLbResizeRaf = 0;
        _pbpLightboxSyncA11y();
      });
    });
    _pbpLbResizeObs.observe(view);
  }
  _pbpLightboxSyncA11y();
}

if (typeof window !== "undefined") {
  window.pbpLightboxOpen = pbpLightboxOpen;
  window.pbpLightboxClose = pbpLightboxClose;
}

// ---- In-place article replacement (video track switch / AI punctuation /
// first-authorization promotion). md-preview.js replaces #rendered-view's
// CHILDREN and brackets the swap with pbp:article-will-replace /
// pbp:article-replaced, sharing ONE frozen detail (never mutate it).
//
// Everything one-shot in this file stays exactly as it is, by design rather
// than by omission: the keyboard, zen and typography handlers are
// document-level; the footnote click handler and the search observer hang off
// #rendered-view ITSELF, which survives the swap (only its children are
// replaced), and the search observer already treats a root-level child swap as
// its rescan trigger. Only two things in here are per-ARTICLE.
function _pbpReaderOnArticleWillReplace() {
  try { pbpLightboxClose({ suppressFocusReturn: true }); } catch (_) { /* swallow-ok: popover state transition guard */ }
  if (!_pbpFnPop) return;
  // The popover body is a CLONE of a definition <li> from the article being
  // replaced, and its jump button scrolls to _pbpFnCurrentLi -- about to be a
  // detached node, i.e. a scroll to nowhere plus a flash on an element that is
  // no longer in the document.
  try { _pbpFnPop.hidePopover(); } catch (_) { /* swallow-ok: popover state transition or selector guard on detached/closed element */ }
  _pbpFnCurrentLi = null;
}

function _pbpReaderOnArticleReplaced() {
  // The buttons lived inside the article, so the swap took them with it.
  // Injection is idempotent per <pre> (it skips one that already has a
  // .pb-copy-code), which is what makes this safe to call after a swap that
  // completed, half-completed, or threw.
  try { _pbpCopyCodeInject(); } catch (_) { /* swallow-ok: optional cross-module UI sync or DOM restore guard during article/view transitions */ }
  try { _pbpLightboxSyncA11y(); } catch (_) { /* swallow-ok: optional cross-module UI sync guard during article replacement */ }
}

if (typeof document !== "undefined") {
  document.addEventListener("pbp:rendered", () => {
    try { _pbpFnInit(); } catch (_diagErr) { console.warn("[md-reader] footnote init failed:", typeof pbpSafeErrorName === "function" ? pbpSafeErrorName(_diagErr) : "Error"); }
    try { _pbpSearchInit(); } catch (_diagErr) { console.warn("[md-reader] search init failed:", typeof pbpSafeErrorName === "function" ? pbpSafeErrorName(_diagErr) : "Error"); }
    try { _pbpKbdHelpInit(); } catch (_diagErr) { console.warn("[md-reader] keyboard help init failed:", typeof pbpSafeErrorName === "function" ? pbpSafeErrorName(_diagErr) : "Error"); }
    try { _pbpZenInit(); } catch (_diagErr) { console.warn("[md-reader] zen init failed:", typeof pbpSafeErrorName === "function" ? pbpSafeErrorName(_diagErr) : "Error"); }
    try { _pbpTypoInit(); } catch (_diagErr) { console.warn("[md-reader] typography init failed:", typeof pbpSafeErrorName === "function" ? pbpSafeErrorName(_diagErr) : "Error"); }
    try { _pbpCopyCodeInit(); } catch (_diagErr) { console.warn("[md-reader] copy-code init failed:", typeof pbpSafeErrorName === "function" ? pbpSafeErrorName(_diagErr) : "Error"); }
    try { _pbpLightboxInit(); } catch (_diagErr) { console.warn("[md-reader] lightbox init failed:", typeof pbpSafeErrorName === "function" ? pbpSafeErrorName(_diagErr) : "Error"); }
  }, { once: true });
  // Deliberately NOT {once:true}: one page life can see any number of
  // replacements (track switch, AI punctuation, promotion).
  document.addEventListener("pbp:article-will-replace", _pbpReaderOnArticleWillReplace);
  document.addEventListener("pbp:article-replaced", _pbpReaderOnArticleReplaced);
}
