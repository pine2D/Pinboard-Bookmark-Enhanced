// ============================================================
// Pinboard Bookmark Enhanced - Markdown Conversion (shared)
// Single canonical-Markdown subsystem. Loaded by popup.html and
// md-preview.html as a global-function script (zero build).
//   - htmlToMarkdown / markdownToPlainText: pure-ish, no render libs
//   - slugify: GitHub-style heading slug (CJK-preserving)
//   - renderMarkdown: marked() -> DOMPurify.sanitize() (preview only)
// ============================================================

// ---- Defuddle comment-tree normalization ----
// Defuddle's buildCommentTree opens a new <blockquote> only when the comment depth
// INCREASES (and always for depth 0), so consecutive SAME-depth comments at depth >= 1
// land as sibling <div class="comment"> nodes inside ONE <blockquote>. Downstream that
// merges two comments into a single block: the second author's <p> is no longer
// :first-child (no accent/elbow), both comments become one translation unit, and a
// comment that follows its sibling's replies gets reordered above them by the
// per-comment marker. Split such blockquotes into one per comment BEFORE turndown,
// anchored on Defuddle's own .comment wrapper class (no text heuristics). Reply
// <blockquote>s sitting between two comment divs stay with the PRECEDING comment.
function _splitMergedComments(html) {
  if (typeof document === "undefined" || html.indexOf('class="comment"') === -1) return html;
  // Inert document (same pattern turndown uses internally): scripts never execute
  // and resources (<img src>) never load while we restructure third-party HTML.
  const doc = document.implementation.createHTMLDocument("");
  const root = doc.createElement("div");
  root.innerHTML = html;
  const isComment = (n) => n.tagName === "DIV" && n.classList.contains("comment");
  // Lift preserved GitHub Issue `#issuecomment-*` permalinks (from site-rules's
  // pre-Defuddle pass) onto Defuddle's `.comment-metadata` header so each
  // comment carries a header `.comment-link` instead of a trailing "Permalink"
  // paragraph, and clean up Defuddle's dangling ` · <span class="comment-date"></span>`
  // when a source `relative-time` carried no parseable date.
  root.querySelectorAll("div.comment").forEach((c) => {
    const meta = c.querySelector(":scope > .comment-metadata");
    const body = c.querySelector(":scope > .comment-content");
    if (!meta) return;
    const dateSpan = meta.querySelector(".comment-date");
    let liftedHref = "";
    if (!meta.querySelector("a.comment-link") && body) {
      const lastEl = body.lastElementChild;
      const firstChild = lastEl ? lastEl.firstElementChild : null;
      if (lastEl && lastEl.tagName === "P" && lastEl.children.length === 1 && firstChild && firstChild.tagName === "A") {
        const h = (firstChild.getAttribute("href") || "").trim();
        if ((firstChild.textContent || "").trim() === "Permalink" && /#issuecomment-\d+$/i.test(h)) {
          liftedHref = h;
          lastEl.remove();
        }
      }
    }
    const dateText = dateSpan ? (dateSpan.textContent || "").trim() : "";
    if (liftedHref) {
      if (dateSpan && dateText) {
        const link = doc.createElement("a");
        link.className = "comment-link";
        link.setAttribute("href", liftedHref);
        link.textContent = dateText;
        dateSpan.replaceWith(link);
      } else {
        const authorSpan = meta.querySelector(".comment-author");
        if (authorSpan) {
          const link = doc.createElement("a");
          link.className = "comment-link";
          link.setAttribute("href", liftedHref);
          while (authorSpan.firstChild) link.appendChild(authorSpan.firstChild);
          authorSpan.appendChild(link);
        }
      }
    }
    if (dateSpan && dateSpan.parentNode && !dateText) {
      const prev = dateSpan.previousSibling;
      if (prev && prev.nodeType === 3) prev.nodeValue = (prev.nodeValue || "").replace(/\s*·\s*$/, "");
      dateSpan.remove();
    }
  });
  // Deepest-first (querySelectorAll is document order; reversed = children before
  // parents) so a nested reply's split happens before its ancestor is walked.
  const bqs = Array.from(root.querySelectorAll("blockquote")).reverse();
  for (const bq of bqs) {
    const kids = Array.from(bq.children);
    if (kids.filter(isComment).length < 2) continue;
    const groups = [];
    let cur = null;
    for (const k of kids) {
      if (isComment(k)) { cur = [k]; groups.push(cur); }
      else if (cur) cur.push(k);
      // nodes before the first comment div (not emitted by Defuddle) stay in place
    }
    let anchor = bq;
    for (let g = 1; g < groups.length; g++) {
      const nb = doc.createElement("blockquote");
      for (const node of groups[g]) nb.appendChild(node);
      anchor.insertAdjacentElement("afterend", nb);
      anchor = nb;
    }
  }
  return root.innerHTML;
}

// ---- HTML -> Markdown via Turndown (popup uses lazy ensureTurndown) ----
// opts.baseUrl absolutizes relative a[href] before conversion (see
// _pbpAbsolutizeLinks); relative img src stays untouched here — that is
// applyImagePolicy's job at export time.
// Cache per conversion mode: building a TurndownService + its custom rules on
// every call was a real multiplier when pbpAiMdOf() converts a page block by block
// (a forum thread is hundreds of blocks). turndown() holds no per-call mutable state,
// and the table/callout rules already call td.turndown() reentrantly on the same
// instance, so reuse is safe. Built lazily so popup's deferred
// turndown.js injection still works (TurndownService undefined at module load).
let _pbpTurndown = null;
let _pbpSourceTurndown = null;
const PBP_COMPLEX_TABLE_ATTRS = new Set([
  "colspan", "rowspan", "align", "headers", "scope", "role",  // table structure
  "href", "target", "rel",                                     // links in cells
  "src", "alt", "title", "width", "height"                     // images in cells (preserves intrinsic size / Retina 2x CSS width)
]);
// Allowlist for the image-gallery raw-HTML passthrough (see
// _pbpGalleryGridHtml / the turndown "gallery" rule). Deliberately narrower
// than PBP_COMPLEX_TABLE_ATTRS -- a gallery figure has no table-structure
// attrs (colspan/rowspan/headers/scope/role) to keep -- srcset is the one
// addition (galleries commonly carry responsive image sources tables don't).
// width/height (K17, task 9): this is raw-HTML pass-through, and Defuddle
// already preserves the source img's intrinsic size -- _pbpStripDisallowedAttrs
// was the thing throwing it away. Keeping the two attributes costs nothing:
// browsers only use width/height (without an explicit CSS size) to compute
// the aspect ratio, so #rendered-view .pbp-gallery img{width:100%;height:auto}
// still decides the actual rendered width -- the grid's row height just
// settles up front instead of jumping when each image finishes decoding.
const PBP_GALLERY_ATTRS = new Set([
  "src", "srcset", "alt", "width", "height",  // image
  "href", "target", "rel"                     // links inside a caption (task: preserve them)
]);
// A TeX string headed into markdown will be re-parsed by marked, whose
// CommonMark inline escaping eats a backslash before ASCII punctuation
// ("\," -> ",", "\\" -> "\"). Double the backslashes so the escape pass
// consumes the added layer and KaTeX still receives the original source.
// The same parse also reads inline syntax inside the formula: "*" / "_" open
// emphasis, "~" strikethrough, "`" code spans, "[..](..)" links, "<..>" raw
// HTML. Two formulas that each carry "*" (A^{*}, f*g) got the prose between
// them wrapped in <em>, splitting KaTeX's text node so one formula vanished.
// Backslash-escape those characters too (G6b-02); CommonMark removes this
// layer as well, so KaTeX still receives the source byte-for-byte. The stored
// reader markdown, HTML and EPUB keep this escaped form (they re-parse with
// marked); Markdown text exports strip it again with pbpMarkdownMathAsTex
// (composeExport's rawMath option), since Obsidian/Pandoc read $..$ raw.
// pbpLatexNormalize runs on this escaped text, so its env-name, \tag* and
// \bbox[..] matchers accept an optional backslash before "*" and "[".
function _pbpTexForMarkdown(tex) {
  return String(tex).replace(/\\/g, "\\\\").replace(/[*_~`[\]<>]/g, "\\$&");
}

function _pbpMathTexSource(node) {
  let tex = (node.getAttribute("alttext") || "").trim();
  if (!tex) tex = (node.getAttribute("data-latex") || "").trim();
  if (!tex && node.querySelector) {
    const ann = node.querySelector('annotation[encoding="application/x-tex"]');
    tex = ann ? (ann.textContent || "").trim() : "";
  }
  return tex;
}

// Shared by the turndown "mathml" rule (below) AND _pbpSanitizeComplexTableHtml
// (the complex-table AND, since fix round 1, headerless-table raw-HTML
// passthrough): given a <math> node, extract its TeX source -- alttext, else
// Defuddle's data-latex (vendor 0.19.1 rewrites Wikipedia's alttext into this,
// dropping the MathML annotation too), else the annotation -- and return it
// $/$$-wrapped. Returns null when no TeX source is found (caller degrades to
// plain text).
//
// doubleEscape (fix round 2): _pbpTexForMarkdown's doubling exists SOLELY to
// survive marked's CommonMark inline-unescape pass ("\," -> ",", "\\" -> "\"),
// which only runs when the output text is re-parsed as markdown. The two call
// sites do NOT have the same fate: the turndown "mathml" rule's return value
// becomes markdown that marked parses inline (doubling IS undone -> pass true)
// -- but _pbpSanitizeComplexTableHtml embeds this text inside a raw HTML block,
// and marked never runs inline unescaping over raw HTML block content (doubling
// is NEVER undone -> pass false, or KaTeX silently receives literal "\\displaystyle"
// and misreads it as a forced linebreak + literal letters -- no thrown error,
// no .katex-error span, just silently wrong math). Callers MUST pass the flag
// that matches whether their output round-trips through marked's inline parser.
function _pbpMathTexWrapped(node, doubleEscape) {
  const tex = _pbpMathTexSource(node);
  if (!tex) return null;
  const safe = doubleEscape ? _pbpTexForMarkdown(tex) : tex;
  return node.getAttribute("display") === "block" ? ("$$" + safe + "$$") : ("$" + safe + "$");
}

// Attribute allowlist scrub shared by every raw-HTML passthrough this file
// produces (complex tables, headerless tables, and image galleries): drop
// every attribute not in `allowed`, then drop javascript:/vbscript:/non-image
// data: on href/src regardless of allowlist membership. B3 renders
// diagrams/SVGs to <img src="data:image/...;base64,..."> upstream of this --
// DOMPurify's own single sanitize point already allows img data URIs, so
// this mirrors that instead of stripping the src bare. Mutates `root` (and
// its descendants) in place; callers read back root.outerHTML/innerHTML
// themselves. Include the root itself, not just descendants --
// querySelectorAll("*") alone would leave the root's own class/id/style intact.
function _pbpStripDisallowedAttrs(root, allowed) {
  [root, ...Array.from(root.querySelectorAll("*"))].forEach((el) => {
    Array.from(el.attributes).forEach((attr) => {
      const name = attr.name.toLowerCase();
      const value = String(attr.value || "").trim();
      if (!allowed.has(name)) { el.removeAttribute(attr.name); return; }
      if ((name === "href" || name === "src") && /^(?:javascript|vbscript|data):/i.test(value)) {
        if (name === "src" && /^data:image\//i.test(value)) return;
        el.removeAttribute(attr.name);
      }
    });
  });
}

// Final step of BOTH raw-HTML passthroughs below (complex/headerless tables,
// image galleries). marked receives a passthrough block as a block-level HTML
// block, and CommonMark's type-6 HTML block ENDS at the first blank line --
// while turndown's collapseWhitespace deliberately does NOT touch <pre>
// (its isPre exception), so one cell holding a multi-paragraph code sample
// kept a literal "\n\n" in the serialization. marked then closed the block
// there and re-parsed the table's own closing tags as markdown: literal
// "</pre></td>…</table>" text in the reading surface and every later cell
// dropped (Download .html and EPUB inherit it -- both route through
// renderMarkdown). Emitting each newline as a numeric character reference
// keeps the block on ONE line with no semantic loss: the parser turns "&#10;"
// back into U+000A in the text node, and a LEADING one is stripped exactly as
// a literal leading newline is (both verified in Chromium), so <pre> content
// round-trips byte-for-byte. Attribute values accept the same reference.
function _pbpRawBlockOneLine(html) {
  return String(html).replace(/\n/g, "&#10;");
}

function _pbpIsInfoboxTable(node) {
  return !!(
    node && (
      (node.getAttribute && node.getAttribute("data-callout-title") === "pbp-infobox")
      || (node.classList && node.classList.contains("pbp-infobox"))
    )
  );
}

function _pbpSanitizeComplexTableHtml(node, source = false) {
  const isInfobox = _pbpIsInfoboxTable(node);
  const clone = node.cloneNode(true);
  // A raw-HTML passthrough never runs the turndown "mathml" rule (this whole
  // subtree is serialized as literal DOM, never walked by turndown), and the
  // attribute allowlist below strips data-latex/alttext along with every other
  // non-listed attribute -- without this pass a <math data-latex="..."> cell
  // would degrade to a bare, TeX-less <math> element. Replace each <math> with
  // the SAME $/$$-wrapped text KaTeX's auto-render expects: it scans the whole
  // rendered DOM's text nodes for delimiters regardless of whether the HTML
  // came from marked-parsed markdown or a raw passthrough block like this one.
  // doubleEscape:false -- this text lands inside a raw HTML block, which marked
  // NEVER runs inline unescaping over (see _pbpMathTexWrapped's comment); doubling
  // here would never be undone and KaTeX would silently misread "\\," as a forced
  // linebreak + literal comma instead of a thin space.
  clone.querySelectorAll("math").forEach((m) => {
    const wrapped = _pbpMathTexWrapped(m, false);
    m.replaceWith((m.ownerDocument || document).createTextNode(wrapped == null ? (m.textContent || "") : wrapped));
  });
  clone.querySelectorAll("script, style, iframe, object, embed, link, meta").forEach((el) => el.remove());
  // A4 allowlist: everything else — class/id/data-*/aria-*/style/on* —
  // drops, so the site-rules extraction path (which does no attribute
  // pass of its own) converges with the Defuddle path instead of leaking
  // source-page classes into the rendered DOM.
  const top = source ? clone.querySelectorAll(':is(td,th):is([valign="top" i],[data-callout-title="pbp-valign-top"])') : [];
  _pbpStripDisallowedAttrs(clone, PBP_COMPLEX_TABLE_ATTRS);
  for (const cell of top) cell.setAttribute("valign", "top");
  if (isInfobox) clone.setAttribute("class", "pbp-infobox");
  return _pbpRawBlockOneLine(clone.outerHTML);
}

// ---- Image galleries (MediaWiki ul.gallery.mw-gallery-traditional and
// structural equivalents) -> a raw-HTML grid instead of a Markdown list ----
// Root cause (2026-08-21, zh.wikipedia.org/wiki/数学 repro): a 6x2 image
// gallery survives Defuddle as ul.gallery > li.gallerybox >
// (div.thumb>span>a>img) + div.gallerytext, but Defuddle strips every class
// and turndown's default list rule turns each <li> into a "- " item -- 12
// images stacked one per row, each followed by a lone ::marker dot and an
// indented caption paragraph. See the turndown "gallery" rule below (added
// via td.addRule, so it is checked before turndown's built-in "list" rule --
// TurndownService.Rules.add unshifts, so every custom rule takes priority
// over the constructor-time defaults regardless of which custom rule was
// added first) for the detection filter.

// Caption text for one gallery <li>: its own content minus the pure
// image-wrapper chain (MediaWiki's div.thumb>span>a>img, class-stripped by
// Defuddle into an anonymous div>span>a>img with no text of its own). Walk
// up from the <img> while each ancestor's OWN textContent is empty, so only
// that pure-wrapper chain is removed and a REAL caption sibling (Defuddle's
// div.gallerytext -> <p>) is left untouched -- any link the caption itself
// carries is not on this img-only-text chain, so it survives verbatim.
// `li` (and everything cloned/created from its ownerDocument below, in this
// function and in _pbpGalleryGridHtml) belongs to turndown's OWN parse tree
// -- td.turndown() builds it via DOMParser().parseFromString, which per spec
// is inert (scripts never run, <img>/resources never load) -- the exact
// same non-execution guarantee _splitMergedComments/_pbpAbsolutizeLinks get
// from an explicit document.implementation.createHTMLDocument(""). The
// .innerHTML assignments below parse untrusted markup back into this same
// inert tree; _pbpStripDisallowedAttrs (called by the caller) strips
// on*/href/src dangers before this ever becomes a string DOMPurify has to
// re-sanitize at render time.
function _pbpGalleryCaptionHtml(li) {
  const clone = li.cloneNode(true);
  const img = clone.querySelector("img");
  if (img) {
    let anc = img;
    while (anc.parentNode && anc.parentNode !== clone && (anc.parentNode.textContent || "").trim() === "") {
      anc = anc.parentNode;
    }
    if (anc.parentNode) anc.parentNode.removeChild(anc);
  }
  return clone.innerHTML.trim();
}

// Structural heuristic used once the source class is already gone (the
// Defuddle path -- see _pbpIsGalleryList). Both thresholds are deliberately
// loose in the SAME direction: a false NEGATIVE just leaves today's status
// quo (a long single-column list -- not a regression), while a false
// POSITIVE force-grids an ordinary list, so the bar only matches shapes an
// ordinary bulleted list essentially never has.
//   - >=3 <li>: rules out an ordinary 1-2 image "before/after" pair, which
//     reads fine as a plain list and gains little from a grid.
//   - EXACTLY one <img> per li: some ordinary bullets legitimately embed one
//     small inline image, so this alone is not the discriminator -- combined
//     with the next check it is.
//   - <=80 chars of the li's OWN text: an ordinary list item that embeds an
//     image alongside substantial prose (a "reasons why" post with one photo
//     per point) is long; a MediaWiki gallery caption is a short
//     title/attribution line.
// Honest failure mode this accepts: a list whose every item happens to be a
// short-captioned single image but was never a gallery (e.g. a spec's
// "icon: name" reference list) gets force-gridded -- visually harmless
// (multi-column image+short-label is exactly what the grid is for) but a
// real false positive worth naming.
function _pbpIsGalleryList(node) {
  if (node.nodeName !== "UL") return false;
  const cls = (node.getAttribute && node.getAttribute("class")) || "";
  // Site-rules extraction preserves the source page's own HTML (classes
  // included); only the Defuddle path strips them, so check the real class
  // first -- exact, and free of the heuristic's false-positive risk.
  if (/\bgallery\b/i.test(cls)) return true;
  const lis = Array.from(node.children).filter((c) => c.nodeName === "LI");
  if (lis.length < 3) return false;
  return lis.every((li) => {
    if (li.querySelectorAll("img").length !== 1) return false;
    return (li.textContent || "").trim().length <= 80;
  });
}

// Build the sanitized raw-HTML grid: one <figure><img><figcaption> per <li>,
// wrapped in <div class="pbp-gallery"> (see md-preview.css's grid rule).
// Reuses _pbpStripDisallowedAttrs -- the SAME scrub complex tables use --
// against a gallery-specific allowlist; no second, looser allowlist for this
// second raw-HTML passthrough surface.
function _pbpGalleryGridHtml(node) {
  const doc = node.ownerDocument || document;
  const wrap = doc.createElement("div");
  Array.from(node.children).filter((c) => c.nodeName === "LI").forEach((li) => {
    const figure = doc.createElement("figure");
    const img = li.querySelector("img");
    if (img) figure.appendChild(img.cloneNode(false));
    const captionHtml = _pbpGalleryCaptionHtml(li);
    if (captionHtml) {
      const figcaption = doc.createElement("figcaption");
      figcaption.innerHTML = captionHtml;
      figure.appendChild(figcaption);
    }
    wrap.appendChild(figure);
  });
  return _pbpGalleryMarkup(wrap);
}

// Also used on a detached gallery clone when composing a translated view.
// Scrub preview-only attributes (loading, tabindex, zoom, etc.) the same way.
function _pbpGalleryMarkup(wrap) {
  wrap.querySelectorAll("script, style, iframe, object, embed, link, meta, .pbp-img-fix-ui").forEach((el) => el.remove());
  _pbpStripDisallowedAttrs(wrap, PBP_GALLERY_ATTRS);
  // class="pbp-gallery" is our own attribute, appended to the STRING after
  // the allowlist pass (which has no "class" entry and would otherwise strip
  // it exactly like any source-page class) rather than smuggled through the
  // scrub as a special case.
  return _pbpRawBlockOneLine('<div class="pbp-gallery">' + wrap.innerHTML + "</div>");
}

// Limit raw markup to explicitly sized inline images. Preserve normal Markdown
// for standalone photos, figures and the reader's DOM-to-translation conversion.
function _pbpInlineImageSize(img) {
  const hint = /^pbp-size:(\d{1,4})x(\d{1,4})$/.exec(img.getAttribute("data-callout-title") || "");
  const pixel = value => /^\d{1,4}$/.test(value) && +value > 0 && +value <= 8192 ? +value : 0;
  const width = pixel(hint ? hint[1] : img.getAttribute("width"));
  const height = pixel(hint ? hint[2] : img.getAttribute("height"));
  if ((!width && !height) || !img.getAttribute("src") || img.closest("figure,table,pre,code")) return null;
  const link = img.closest("a[href]");
  if (!link && !img.closest("p,li")?.textContent.trim()) return null;
  // Preserve ordinary Markdown for linked screenshots and captioned photos.
  // A width alone is ambiguous; allow button widths only on links.
  if (height ? height >= 48 : width > (link ? 240 : 47)) return null;
  return { width, height };
}

function _pbpImageHtml(html) {
  return _pbpRawBlockOneLine(html).replace(/[[\]|]/g, c => "&#" + c.charCodeAt(0) + ";");
}

function _pbpGetTurndown(source = false) {
  const cached = source ? _pbpSourceTurndown : _pbpTurndown;
  if (cached) return cached;
  if (typeof TurndownService === "undefined") return null;
  const td = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-" });
  // Markdown has no paragraph alignment syntax. Keep only the simple inline
  // vocabulary of explicitly aligned image rows, never page styles or classes.
  if (source) td.addRule("alignedImageRow", {
    filter: node => node.nodeName === "P" && /^(left|right|center)$/i.test(node.getAttribute("align") || "") &&
      !!node.querySelector(":scope > img, :scope > a > img") && !node.closest("table,figure") &&
      Array.from(node.querySelectorAll("img[width],img[height]")).every(img => !!_pbpInlineImageSize(img)) &&
      !node.querySelector(":not(a,img,br,em,strong,b,i,sub,small,span)"),
    replacement: (_, node) => {
      const row = /** @type {HTMLElement} */ (node.cloneNode(true));
      for (const img of row.querySelectorAll("img")) {
        const size = _pbpInlineImageSize(img);
        img.removeAttribute("width");
        img.removeAttribute("height");
        if (size) {
          if (size.width) img.setAttribute("width", String(size.width));
          if (size.height) img.setAttribute("height", String(size.height));
        }
      }
      _pbpStripDisallowedAttrs(row, new Set(["href", "src", "alt", "title", "width", "height"]));
      row.setAttribute("align", (node.getAttribute("align") || "").toLowerCase());
      return "\n\n" + _pbpRawBlockOneLine(row.outerHTML) + "\n\n";
    }
  });
  if (source) td.addRule("sizedInlineImage", {
    filter: node => node.nodeName === "IMG" && !!_pbpInlineImageSize(node),
    replacement: (_, node) => {
      const size = _pbpInlineImageSize(node);
      if (!size) return td.escape(node.getAttribute("alt") || "");
      const { width, height } = size;
      const image = /** @type {HTMLImageElement} */ (node.cloneNode(false));
      _pbpStripDisallowedAttrs(image, new Set(["alt", "title", "src"]));
      if (!image.hasAttribute("src")) return td.escape(node.getAttribute("alt") || "");
      if (width) image.setAttribute("width", String(width));
      if (height) image.setAttribute("height", String(height));
      // Keep brackets in alt/title from closing the surrounding Markdown link.
      return _pbpImageHtml(image.outerHTML);
    }
  });
  // A raw tag alone on a line starts a CommonMark HTML block. A backslash
  // hard break keeps both the image and the following links in the paragraph.
  if (source) td.addRule("imageBreak", {
    filter: node => {
      if (node.nodeName !== "BR" || node.previousElementSibling?.nodeName !== "IMG" ||
          !_pbpInlineImageSize(node.previousElementSibling)) return false;
      let next = node.nextSibling;
      while (next?.nodeType === 3 && !next.textContent?.trim()) next = next.nextSibling;
      return !!next && next.nodeName !== "BR";
    },
    replacement: () => "\\\n"
  });
  // MathML (LaTeXML/arxiv-html, KaTeX): a <math> carries BOTH presentation MathML
  // and the TeX source (alttext attr, or <annotation encoding="application/x-tex">).
  // Default conversion concatenates textContent = presentation + annotation ->
  // duplicated output ("47.21 % 47.21\%"). Emit ONLY the TeX, wrapped in $/$$, so it
  // round-trips clean and renders via KaTeX (md-preview gates on info.math, which the
  // extractor sets when the page has <math>). No TeX source -> fall back to default.
  td.addRule("mathml", {
    filter: "math",
    replacement: (content, node) => {
      // doubleEscape:true -- this return value becomes markdown text that
      // marked re-parses and inline-unescapes ("\," -> ",", "\\" -> "\"); the
      // doubling here is what survives that pass intact (see
      // _pbpMathTexWrapped's comment).
      const wrapped = _pbpMathTexWrapped(node, true);
      return wrapped == null ? content : wrapped;
    }
  });
  td.addRule("preformattedCode", {
    filter: (n) => n.nodeName === "PRE",
    replacement: (content, node) => {
      const code = node.querySelector("code");
      let lang = "";
      if (code) {
        const cls = code.getAttribute("class") || "";
        const mExact = cls.match(/(?:^|\s)language-(\S+)/i);
        const mLegacy = !mExact ? cls.match(/(?:^|\s)highlight-language-(\S+)/i) : null;
        lang = (mExact && mExact[1]) || code.getAttribute("data-lang") || code.getAttribute("data-language") || (mLegacy && mLegacy[1]) || "";
      }
      if (!lang) {
        const pCls = node.getAttribute("class") || "";
        const pmExact = pCls.match(/(?:^|\s)language-(\S+)/i);
        const pmLegacy = !pmExact ? pCls.match(/(?:^|\s)highlight-language-(\S+)/i) : null;
        lang = node.getAttribute("data-language") || node.getAttribute("data-lang") || (pmExact && pmExact[1]) || (pmLegacy && pmLegacy[1]) || "";
      }
      if (!lang && String(node.getAttribute("lang") || "").trim().toLowerCase() === "mermaid") {
        lang = "mermaid";
      }
      if (lang && lang.trim().toLowerCase() === "mermaid") {
        lang = "mermaid";
      }
      const srcEl = code || node;
      let text = "";
      if (srcEl.querySelector && srcEl.querySelector("br, .line")) {
        const doc = srcEl.ownerDocument || document;
        const clone = /** @type {Element} */ (srcEl.cloneNode(true));
        // Inside HTML <pre>, every <br> renders an explicit line break independently
        // of any literal \n text nodes, matching browser innerText and Defuddle.
        clone.querySelectorAll("br").forEach((br) => {
          br.replaceWith(doc.createTextNode("\n"));
        });
        const lines = Array.from(clone.querySelectorAll(".line"))
          .filter((el) => !el.parentElement || !el.parentElement.closest(".line"));
        for (let i = 0; i < lines.length - 1; i++) {
          const cur = lines[i];
          const nextLine = lines[i + 1];
          const curEndsNl = /\r?\n$/.test(cur.textContent || "");
          const nextStartsNl = /^\r?\n/.test(nextLine.textContent || "");
          let betweenHasNl = false;
          if (!curEndsNl && !nextStartsNl) {
            const r = doc.createRange();
            r.setStartAfter(cur);
            r.setEndBefore(nextLine);
            betweenHasNl = /\r?\n/.test(r.toString());
          }
          if (!curEndsNl && !nextStartsNl && !betweenHasNl) cur.after(doc.createTextNode("\n"));
        }
        text = clone.textContent || "";
      } else {
        text = srcEl.textContent || "";
      }
      // Fence must outrun the longest backtick run already inside the code, or a
      // literal ``` (or longer) in the sample would prematurely close the block
      // (turndown's default fenced strategy). Content is never escaped/mutated.
      const longestRun = (text.match(/`+/g) || []).reduce((max, run) => Math.max(max, run.length), 0);
      const fence = "`".repeat(Math.max(3, longestRun + 1));
      return "\n\n" + fence + lang + "\n" + text + "\n" + fence + "\n\n";
    }
  });
  td.addRule("table", {
    filter: "table",
    replacement: (content, node) => {
      // Complex = merged cells OR a nested table. A nested table used to
      // recurse through this same rule and then get flattened to one line by
      // cellMd's newline collapse — unreadable garbage. querySelector on the
      // table matches DESCENDANTS only, so the outer table itself never
      // self-triggers.
      if (_pbpIsInfoboxTable(node) || (node.querySelector && node.querySelector("th[rowspan],td[rowspan],th[colspan],td[colspan],table,pre"))) {
        return "\n\n" + _pbpSanitizeComplexTableHtml(node, source) + "\n\n";
      }
      // :scope-limited to this table's own direct rows. A nested <table> now
      // always takes the complex-table passthrough above (querySelector("table")
      // in that gate matches any descendant table), so the double-output this
      // guards against is no longer reachable from this branch -- kept anyway
      // as a harmless belt-and-suspenders limit on which rows count as "this
      // table's own" if that gate's reach ever narrows.
      const rows = Array.from(node.querySelectorAll(":scope > thead > tr, :scope > tbody > tr, :scope > tr, :scope > tfoot > tr"));
      if (!rows.length) return content;
      // Convert each cell's INNER HTML to markdown so inline formatting
      // (inline code, links, bold/em) survives — plain textContent would
      // flatten e.g. `en` -> en and drop [text](url) links. Then collapse to a
      // single pipe-safe line (GFM table cells can't span multiple lines).
      const cellMd = (c) => {
        let md;
        try { md = td.turndown(c.innerHTML); } catch (_) { /* swallow-ok: Turndown conversion error falls back to plain textContent */  md = c.textContent || ""; }
        return md.replace(/\n+/g, " ").replace(/\|/g, "\\|").trim();
      };
      // GFM needs a header separator, but synthesizing one for a table that
      // has no header promotes an ordinary first row to <th>, which the
      // reader styles with text-transform:uppercase -- that is what turned
      // Wikipedia's example rows into shouting LaTeX. Only synthesize when
      // the source actually marks a header.
      const hasHeader = !!node.querySelector(":scope > thead") ||
        rows.some((r) => r.querySelector(":scope > th"));
      // GFM only recognizes a pipe block as a table when a header separator
      // row is present, so a headerless table cannot be expressed in pipe
      // syntax without inventing a header (which the reader would uppercase).
      // Emit sanitized HTML instead -- same passthrough complex tables use --
      // so the table still renders, with td-only cells and no synthetic th.
      if (!hasHeader) return "\n\n" + _pbpSanitizeComplexTableHtml(node, source) + "\n\n";
      const out = [];
      rows.forEach((row, i) => {
        const cells = Array.from(row.querySelectorAll(":scope > th, :scope > td"));
        out.push("| " + cells.map(cellMd).join(" | ") + " |");
        if (i === 0) {
          const separators = cells.map(cell => {
            const align = source && cell.getAttribute("align")?.toLowerCase();
            return align === "right" ? "---:" : align === "center" ? ":---:" : align === "left" ? ":---" : "---";
          });
          out.push("| " + separators.join(" | ") + " |");
        }
      });
      const capEl = node.querySelector(":scope > caption");
      let capMd = "";
      if (capEl) { try { capMd = td.turndown(capEl.innerHTML); } catch (_) { /* swallow-ok: Turndown conversion error falls back to plain textContent */  capMd = capEl.textContent || ""; } capMd = capMd.replace(/\s+/g, " ").trim(); }
      return "\n\n" + (capMd ? capMd + "\n\n" : "") + out.join("\n") + "\n\n";
    }
  });
  // Image galleries (see _pbpIsGalleryList / _pbpGalleryGridHtml above): a
  // raw-HTML grid passthrough, same shape as the table rule's HTML branches.
  // addRule unshifts onto the front of turndown's rule array, so a rule
  // added here is checked BEFORE the built-in "list" rule that would
  // otherwise turn every <li> into a "- " item regardless of source order
  // among this file's OTHER addRule calls (none of which filter on "UL").
  td.addRule("gallery", {
    filter: _pbpIsGalleryList,
    replacement: (content, node) => "\n\n" + _pbpGalleryGridHtml(node) + "\n\n"
  });
  // GitHub alerts (> [!TIP] etc.): Defuddle normalizes them to Obsidian-style
  // callouts (<div data-callout="tip" class="callout"><div class="callout-title">…
  // </div><p>…</p></div>). Restore the `> [!TYPE]` blockquote so the export round-trips.
  td.addRule("calloutAlert", {
    filter: (n) => n.nodeName === "DIV" && (n.hasAttribute("data-callout") || (n.classList && n.classList.contains("callout"))),
    replacement: (content, node) => {
      const rawAttr = (node.getAttribute("data-callout") || "note").trim().replace(/^[-_:\s]+|[-_:\s]+$/g, "").toLowerCase();
      const CALLOUT_MAP = {
        note: "NOTE", info: "NOTE", secondary: "NOTE", abstract: "NOTE", summary: "NOTE", tldr: "NOTE", todo: "NOTE", example: "NOTE", quote: "NOTE", cite: "NOTE",
        tip: "TIP", hint: "TIP", success: "TIP", check: "TIP", done: "TIP",
        important: "IMPORTANT", question: "IMPORTANT", help: "IMPORTANT", faq: "IMPORTANT", attention: "IMPORTANT",
        warning: "WARNING", warn: "WARNING",
        caution: "CAUTION", danger: "CAUTION", error: "CAUTION", failure: "CAUTION", fail: "CAUTION", missing: "CAUTION", bug: "CAUTION"
      };
      const type = CALLOUT_MAP[rawAttr] || (/^[a-z]+$/i.test(rawAttr) ? rawAttr.toUpperCase() : "NOTE");
      const clone = /** @type {HTMLElement} */ (node.cloneNode(true));
      const titleEl = clone.querySelector(".callout-title");
      if (titleEl) titleEl.remove();
      let body;
      try { body = td.turndown(clone.innerHTML); } catch (_) { /* swallow-ok: Turndown conversion error falls back to plain textContent */  body = clone.textContent || ""; }
      body = body.replace(/^\n+/, "").replace(/\n+$/, "").trim();
      const mDup = body.match(/^([^\n]{1,32})\n\n+([\s\S]+)$/);
      if (mDup) {
        const headWord = mDup[1].trim().replace(/^[*_]+|[*_]+$/g, "").trim().toLowerCase();
        if (headWord === rawAttr || headWord === type.toLowerCase() || CALLOUT_MAP[headWord] === type) body = mDup[2].trim();
      }
      const quoted = body ? body.split("\n").map((l) => (l.length ? "> " + l : ">")).join("\n") : ">";
      return "\n\n> [!" + type + "]\n" + quoted + "\n\n";
    }
  });
  // Markdown has no ruby syntax. Keep the base/reading order, including
  // fallback parentheses, without copying page attributes or arbitrary HTML.
  td.addRule("ruby", {
    filter: "ruby",
    replacement: (_content, node) => {
      /** @returns {string} */
      const inline = (part) => {
        if (part.nodeType === 3) return td.escape(_xmlEscape(part.nodeValue));
        if (part.nodeType !== 1 || /^(script|style|template|noscript)$/i.test(part.localName)) return "";
        // Keep links, inline images and code in their normal Markdown forms.
        // As for table cells, reuse Turndown's escaping and destination rules.
        if (/^(A|IMG|CODE)$/.test(part.nodeName)) {
          const copy = part.cloneNode(true);
          _pbpStripDisallowedAttrs(copy, PBP_COMPLEX_TABLE_ATTRS);
          return td.turndown(copy.outerHTML);
        }
        const content = Array.from(part.childNodes, inline).join("");
        const tag = part.localName;
        if (!/^(ruby|rt|rp|rb|rtc|em|strong|i|b|span)$/.test(tag)) return content;
        const lang = (part.getAttribute("lang") || "").trim();
        const attr = /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i.test(lang) ? ' lang="' + lang + '"' : "";
        return "<" + tag + attr + ">" + content + "</" + tag + ">";
      };
      return inline(node);
    }
  });
  td.addRule("highlight", { filter: "mark", replacement: (c) => "==" + c + "==" });
  td.addRule("strikethrough", {
    filter: (n) => n.nodeName === "DEL" || n.nodeName === "S" || n.nodeName === "STRIKE",
    replacement: (c) => "~~" + c + "~~"
  });
  td.addRule("figure", {
    filter: "figure",
    replacement: (content, node) => {
      const img = node.querySelector("img");
      const caption = node.querySelector("figcaption");
      if (!img) return content;
      // Image form only when the figure is really "one picture (maybe inside a
      // link/picture) + optional caption". Anything else (a table with an icon
      // in a cell, paragraphs around an image, several images) keeps its whole
      // content; figcaption has no rule of its own, so its text is already in it.
      const probe = /** @type {HTMLElement} */ (node.cloneNode(true));
      probe.querySelectorAll("figcaption").forEach((c) => c.remove());
      const onlyPicture = probe.querySelectorAll("img").length === 1 &&
        !Array.from(probe.querySelectorAll("*")).some((e) => !/^(IMG|PICTURE|SOURCE|A)$/.test(e.nodeName)) &&
        !(probe.textContent || "").trim();
      if (!onlyPicture) return "\n\n" + content.trim() + "\n\n";
      // Direct HTML can bypass Defuddle. Let the mathml rule produce the
      // caption Markdown, and use just one representation in plain alt text.
      const hasMath = !!caption?.querySelector("math");
      let plain = caption;
      if (caption && hasMath) {
        plain = /** @type {HTMLElement} */ (caption.cloneNode(true));
        for (const m of plain.querySelectorAll("math")) m.replaceWith(_pbpMathTexSource(m) || m.textContent);
      }
      const captionText = (plain?.textContent || "").replace(/\s+/g, " ").trim();
      const captionMd = caption && hasMath ? td.turndown(caption).replace(/\s*\n+\s*/g, " ").trim() : td.escape(captionText);
      const alt = (img.getAttribute("alt") || "").replace(/\s+/g, " ").trim();
      const altText = hasMath ? alt || captionText : captionText || alt;
      const src = img.getAttribute("src") || "";
      // Same escaping the default turndown image rule applies; unescaped
      // brackets/parens/emphasis marks turned the output into plain text.
      let dest = src.replace(/[<>\r\n]/g, (c) => encodeURIComponent(c));
      if (/[\s()\\]/.test(dest)) dest = "<" + dest.replace(/\\/g, "%5C") + ">";
      return "\n\n![" + td.escape(altText) + "](" + dest + ")" + (captionMd ? "\n*" + captionMd + "*" : "") + "\n\n";
    }
  });
  td.addRule("listItem", {
    filter: "li",
    replacement: (content, node) => {
      content = content.replace(/^\n+/, "").replace(/\n+$/, "\n").replace(/\n/gm, "\n    ");
      const parent = node.parentElement;
      let prefix = "- ";
      if (parent && parent.nodeName === "OL") {
        const start = parseInt(parent.getAttribute("start") || "1", 10);
        const index = Array.from(parent.children).indexOf(node);
        prefix = (start + index) + ". ";
      }
      const cb = /** @type {HTMLInputElement | null} */ (
        node.querySelector(":scope > input[type=checkbox], :scope > p:first-child > input[type=checkbox]")
      );
      if (cb && !cb.classList.contains("comment_folder_button") && !/^comment_folder/i.test(cb.id || "")) {
        prefix += cb.checked ? "[x] " : "[ ] ";
        content = content.replace(/^\s*\[[ x]\]\s*/, "");
      }
      return prefix + content.trim() + "\n";
    }
  });
  if (source) _pbpSourceTurndown = td;
  else _pbpTurndown = td;
  return td;
}

// Site-rule contentHtml preserves the page's relative hrefs (V2EX /member/…,
// X /hashtag/…, SO /questions/…); Turndown copies href verbatim, so those links
// would resolve against chrome-extension:// in the preview and stay dead in
// exported .md. Absolutize relative a[href] against baseUrl before
// conversion — the anchor-side mirror of applyImagePolicy's img-src handling.
// Protocol-relative //host/x IS absolutized here (new URL gives it baseUrl's
// scheme): left alone it resolves against chrome-extension:// in the preview,
// exactly the failure this pass exists to prevent. Source heading fragments
// are mapped to the IDs our Markdown renderer creates. Other source IDs do
// not survive Turndown/sanitization, so their links return to the source.
function _pbpAbsolutizeLinks(html, baseUrl) {
  if (typeof document === "undefined" || html.indexOf("href") === -1) return html;
  // Inert document (same pattern as _splitMergedComments): scripts never
  // execute and resources never load while we rewrite third-party HTML.
  const doc = document.implementation.createHTMLDocument("");
  const root = doc.createElement("div");
  root.innerHTML = html;
  let touched = false;
  const links = Array.from(root.querySelectorAll("a[href]"));
  const isHeadingLink = a => !!a.closest("h1,h2,h3,h4,h5,h6");
  const resolve = a => {
    try { a.setAttribute("href", new URL(a.getAttribute("href"), baseUrl).href); touched = true; } catch (_) { /* swallow-ok: untrusted or relative URL string fails URL parse cleanly */  /* keep original */ }
  };
  // Normalize links INSIDE headings first: URLs are part of marked's raw
  // heading token and therefore of the existing slug contract. Resolving
  // them after computing the slug would make the map point at a stale ID.
  for (const a of links) {
    const href = a.getAttribute("href") || "";
    if (href && !/^[a-z][a-z0-9+.-]*:/i.test(href) && (!href.startsWith("#") || isHeadingLink(a))) resolve(a);
  }
  const sourceIds = new Map(), seen = Object.create(null);
  // Later media rewriting can also change duplicate-heading suffixes after
  // that heading. In that case all source fragments stay on the source.
  const hasMediaHeading = Array.from(root.querySelectorAll("h1,h2,h3,h4,h5,h6"))
    .some(h => h.querySelector("img,picture,svg,video,audio"));
  if (root.querySelector('a[href^="#"]') && !hasMediaHeading && typeof marked !== "undefined" && typeof DOMPurify !== "undefined") {
    // Only headings that survive the COMPLETE conversion get renderer IDs.
    // Figures/callout titles can discard headings; raw tables retain HTML
    // headings without IDs. Inert sentinels identify surviving heading tokens
    // without leaking into the real content or guessing by a repeated title.
    const probe = /** @type {HTMLElement} */ (root.cloneNode(true));
    let prefix = "PBPHEADINGMAP";
    while (html.includes(prefix)) prefix += "X";
    const originals = new Map();
    probe.querySelectorAll("h1,h2,h3,h4,h5,h6").forEach((h, i) => {
      const marker = prefix + i + "END";
      originals.set(marker, h.id);
      h.appendChild(doc.createTextNode(" " + marker));
    });
    const markerPattern = new RegExp("\\s*(" + prefix + "\\d+END)", "g");
    const probeMd = _pbpGetTurndown().turndown(probe.innerHTML);
    const tokens = marked.lexer(probeMd);
    // DOMPurify can remove clobbering IDs such as "title" even from a real
    // Markdown heading. Verify the final sanitized targets as well.
    const rendered = doc.createElement("div");
    rendered.innerHTML = renderMarkdown(probeMd.replace(markerPattern, ""));
    const survivingIds = new Set(Array.from(rendered.querySelectorAll("h1[id],h2[id],h3[id],h4[id],h5[id],h6[id]"), h => h.id));
    marked.walkTokens(tokens, token => {
      if (token.type !== "heading") return;
      let original = "";
      const text = token.text.replace(markerPattern, (_, marker) => { original = originals.get(marker) || ""; return ""; });
      const slug = _pbpUniqueHeadingSlug(slugify(text), seen);
      if (original && slug && survivingIds.has(slug) && !sourceIds.has(original)) sourceIds.set(original, slug);
    });
  }
  // Paired Defuddle footnotes (#fn:<id> <-> #fnref:<id>[-k]): keep only IDs
  // that exist on BOTH reference and definition-backref sides so md-reader's
  // in-page #fn-pop popover works on live web URLs while stray unpaired #fn:*
  // fragments still fall back to the source URL below.
  const fnRefIds = new Set(), fnBackIds = new Set();
  for (const a of links) {
    const h = a.getAttribute("href") || "";
    const mR = /^#fn:(.+)$/.exec(h);
    if (mR && mR[1]) { fnRefIds.add(mR[1]); continue; }
    const mB = /^#fnref:(.+)$/.exec(h);
    if (mB && mB[1]) fnBackIds.add(mB[1].replace(/-\d+$/, ""));
  }
  const pairedFnIds = new Set();
  fnRefIds.forEach((id) => { if (fnBackIds.has(id)) pairedFnIds.add(id); });

  links.forEach((a) => {
    const href = a.getAttribute("href") || "";
    if (!href || /^[a-z][a-z0-9+.-]*:/i.test(href)) return;
    if (href.startsWith("#")) {
      const mFnRef = /^#fn:(.+)$/.exec(href);
      if (mFnRef && pairedFnIds.has(mFnRef[1])) return;
      const mFnBack = /^#fnref:(.+)$/.exec(href);
      if (mFnBack && pairedFnIds.has(mFnBack[1].replace(/-\d+$/, ""))) return;
      let id = href.slice(1);
      try { id = decodeURIComponent(id); } catch (_) { /* swallow-ok: malformed percent-encoding keeps raw fragment identifier */ }
      if (sourceIds.has(id)) {
        a.setAttribute("href", "#" + sourceIds.get(id)); touched = true; return;
      }
    }
    resolve(a);
  });
  return touched ? root.innerHTML : html;
}

// ---- Inline SVG diagrams -> data-URI images (B3) ----
// Turndown has no svg rules, and its blank check runs BEFORE custom rules
// (vendor/turndown.js:541): a text-free diagram is "blank" (silently
// dropped), one with <text> leaks its labels as loose prose. So qualifying
// inline <svg> is rewritten into <img src="data:image/svg+xml;base64,...">
// on the inert document BEFORE conversion — the stock image rule then emits
// ![label](dataURI) and everything downstream (I-placeholder shield,
// DOMPurify's default data-URI img allowance, every export) treats it as an
// ordinary image. SVG inside an <img> renders in the browser's secure
// static mode — scripts never run, external subresources never load — so
// this adds no undisclosed request surface; the sanitize pass below is
// defense in depth.
const PBP_SVG_MIN_SIDE = 64;      // below this it's an icon: keep dropping it
const PBP_SVG_MAX_BYTES = 300000; // serialized cap: beyond this, keep dropping

function _pbpSvgDims(node) {
  const num = (v) => {
    const m = /^([\d.]+)(?:px)?$/.exec(String(v || "").trim());
    return m ? parseFloat(m[1]) : NaN;
  };
  let w = num(node.getAttribute("width")), h = num(node.getAttribute("height"));
  if (!(w > 0) || !(h > 0)) {
    const vb = String(node.getAttribute("viewBox") || "").trim().split(/[\s,]+/);
    if (vb.length === 4) { if (!(w > 0)) w = parseFloat(vb[2]); if (!(h > 0)) h = parseFloat(vb[3]); }
  }
  return (w > 0 && h > 0) ? { w, h } : null;
}

function _pbpSanitizeSvgForImage(node, dims) {
  const clone = node.cloneNode(true);
  // A source SVG that only states its size via viewBox has no intrinsic
  // size once it's the sole document behind an <img> src -- browsers fall
  // back to the replaced-element default (300x150), not the viewBox aspect
  // ratio. Stamp the dims _pbpSvgDims already derived onto the root so the
  // standalone SVG document is honestly self-sized.
  if (dims && dims.w > 0 && dims.h > 0) {
    clone.setAttribute("width", String(Math.round(dims.w)));
    clone.setAttribute("height", String(Math.round(dims.h)));
  }
  clone.querySelectorAll("script").forEach((el) => el.remove());
  [clone, ...clone.querySelectorAll("*")].forEach((el) => {
    Array.from(el.attributes).forEach((attr) => {
      const name = attr.name.toLowerCase();
      const value = String(attr.value || "").trim();
      if (name.startsWith("on")) { el.removeAttribute(attr.name); return; }
      // External refs can't load in image context anyway; strip them so the
      // serialized document is honestly self-contained. Keep #fragment refs
      // (<use>, gradients) and inline data: fills.
      if ((name === "href" || name === "xlink:href") && value && value[0] !== "#" && !/^data:/i.test(value)) {
        el.removeAttribute(attr.name);
        return;
      }
      if (/^(?:javascript|vbscript):/i.test(value)) el.removeAttribute(attr.name);
    });
  });
  // XMLSerializer stamps xmlns on the SVG-namespace root — required for the
  // string to work as a standalone image document.
  return new XMLSerializer().serializeToString(clone);
}

// UTF-8 -> base64 without a spread (a 300KB SVG would blow the arg stack).
// Also consumed by md-mermaid.js (loads after this file on md-preview.html).
function pbpB64Utf8(s) {
  const bytes = new TextEncoder().encode(String(s == null ? "" : s));
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, /** @type {any} */ (bytes.subarray(i, i + 0x8000)));
  }
  return btoa(bin);
}

function _pbpInlineSvgToImg(root) {
  root.querySelectorAll("svg").forEach((svg) => {
    // nested svg: promoted together with its outer root's own serialization,
    // not lifted individually (svg.closest("svg") always matches itself
    // first, so an ancestor check has to start from parentElement instead).
    if (svg.parentElement && svg.parentElement.closest("svg")) return;
    const dims = _pbpSvgDims(svg);
    if (!dims || Math.min(dims.w, dims.h) < PBP_SVG_MIN_SIDE) return; // icon/unsized: existing drop behavior
    let xml;
    try { xml = _pbpSanitizeSvgForImage(svg, dims); } catch (_) { /* swallow-ok: unrenderable inline SVG falls back to default drop behavior */  return; }
    if (!xml || xml.length > PBP_SVG_MAX_BYTES) return;
    const titleEl = svg.querySelector(":scope > title");
    const label = (svg.getAttribute("aria-label") || (titleEl && titleEl.textContent) || "diagram")
      .trim().replace(/[\[\]()\n]/g, " ").slice(0, 200).trim() || "diagram";
    const img = svg.ownerDocument.createElement("img");
    img.setAttribute("alt", label);
    img.setAttribute("src", "data:image/svg+xml;base64," + pbpB64Utf8(xml));
    svg.replaceWith(img);
  });
}

function htmlToMarkdown(html, opts) {
  // Only the source-page pass has a base URL. pbpAiMdOf must keep emitting
  // ordinary image tokens and the same cache keys for pre-existing blocks.
  const td = _pbpGetTurndown(!!opts?.baseUrl);
  if (!td) return html;
  html = _splitMergedComments(String(html == null ? "" : html));
  const baseUrl = (opts && opts.baseUrl) || "";
  if (baseUrl) html = _pbpAbsolutizeLinks(html, baseUrl);
  // B3: inline SVG diagrams -> data-URI <img> BEFORE turndown (see
  // _pbpInlineSvgToImg). Same inert-document pattern as _pbpAbsolutizeLinks;
  // gated on a cheap substring test so svg-free pages pay nothing.
  const mathCaptions = /<figcaption\b/i.test(html) && /<math\b/i.test(html);
  if (typeof document !== "undefined" && (mathCaptions || /<svg[\s>]/i.test(html))) {
    const doc = document.implementation.createHTMLDocument("");
    const root = doc.createElement("div");
    root.innerHTML = html;
    // Rejoin only the empty figure + single math caption produced by
    // pbpPreDefuddleNormalize. Never consume a following prose paragraph.
    if (mathCaptions) for (const cap of root.querySelectorAll("figure > figcaption")) {
      if (cap.textContent.replace(/\u200b/g, "").trim() || cap.childElementCount) continue;
      const p = cap.parentElement?.nextElementSibling;
      const em = p?.matches("p") && p.querySelector(":scope > em:only-child");
      if (!em || !em.querySelector("math") || p.textContent.trim() !== em.textContent.trim()) continue;
      cap.replaceChildren(...em.childNodes);
      p.remove();
    }
    _pbpInlineSvgToImg(root);
    html = root.innerHTML;
  }
  return td.turndown(html);
}

// ---- Convert Markdown to plain text (for AI prompts) ----
function markdownToPlainText(markdown) {
  if (typeof marked !== "undefined" && /<img\b/i.test(markdown)) {
    markdown = pbpMapExportImages(markdown, image => image.raw, { plainAlt: true });
  }
  if (typeof pbpMarkdownToPlainText === "function") return pbpMarkdownToPlainText(markdown);
  if (!markdown) return "";
  return markdown
    // Remove images
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    // Convert links to text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    // Remove headings markup
    .replace(/^#{1,6}\s+/gm, "")
    // Remove bold/italic
    .replace(/\*{1,3}([^*]+)\*{1,3}/g, "$1")
    .replace(/_{1,3}([^_]+)_{1,3}/g, "$1")
    // Remove inline code
    .replace(/`([^`]+)`/g, "$1")
    // Remove code block fences
    .replace(/```[\s\S]*?```/g, "")
    // Remove blockquote markers
    .replace(/^>\s?/gm, "")
    // Remove horizontal rules
    .replace(/^[-*_]{3,}\s*$/gm, "")
    // Remove HTML tags
    .replace(/<[^>]+>/g, "")
    // Collapse multiple newlines
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// ---- GitHub-style heading slug (CJK-preserving) ----
// lowercase -> strip everything except word chars / CJK / spaces / hyphens
// -> spaces to hyphens -> collapse repeats. Used by renderMarkdown headings + P2 buildToc.
function slugify(text) {
  return (text || "")
    .trim()
    .toLowerCase()
    // strip punctuation but keep Unicode letters/marks/digits (Latin, Cyrillic, Greek,
    // Arabic, Hebrew, CJK, kana, hangul...), underscore, whitespace, hyphen
    .replace(/[^\p{L}\p{N}\p{M}_\s-]/gu, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}

// Reader shell & dynamic overlay IDs/prefixes (md-preview.html + md-*.js).
// Untrusted heading slugs or raw <h1..h6 id> matching these would shadow
// document.getElementById(...) across Ask, Translate, Bookmark, Dict, and
// Rail modules; prefixing with "h-" keeps TOC anchors resolving in lockstep
// and is idempotent under DOMPurify's afterSanitizeAttributes hook.
const _PBP_RESERVED_READER_IDS = new Set([
  "ai-setup-section", "article-title", "ask-chips", "ask-clear", "ask-clear-confirm", "ask-clear-detail",
  "ask-clear-error", "ask-close", "ask-empty", "ask-export", "ask-export-conversation", "ask-form",
  "ask-history", "ask-img-att", "ask-img-clear", "ask-img-name", "ask-input", "ask-input-hint", "ask-meta",
  "ask-mic", "ask-new", "ask-open", "ask-panel", "ask-scope-near", "ask-section", "ask-send", "ask-stop",
  "ask-storage", "ask-temporary", "ask-temporary-label", "ask-thinking", "ask-thread", "ask-tip", "ask-title",
  "ask-toggles", "ask-voice-status", "btn-copy-html", "btn-copy-md", "btn-dl-epub", "btn-dl-html",
  "btn-dl-md", "btn-import-ocr", "btn-raw", "btn-rendered", "btn-tr-stop", "btn-translate", "copy-status",
  "dict-resize-pop", "engine-status", "exp-frontmatter", "exp-image-policy", "exp-include-ask",
  "exp-include-hl", "exp-include-toc", "exp-scope-article", "exp-scope-ask", "explain-pop", "export-more",
  "export-note", "export-section", "export-summary", "fn-pop", "hl-list", "hl-rail-copy", "hl-rail-section",
  "hljs-dark-link", "hljs-light-link", "img-fix-note", "kbd-help-pop", "kbd-help-title", "movie_player",
  "ocr-cached-title", "ocr-drop-pop", "ocr-file-input", "ocr-variant-title", "pb-hl-bar", "pb-hl-card",
  "pb-img-explain-btn", "pb-lb-close", "pb-lb-explain", "pb-lb-img", "pb-lb-next", "pb-lb-open", "pb-lb-prev",
  "pb-lb-zoom-in", "pb-lb-zoom-out", "pb-lb-zoom-reset", "pb-lightbox", "preview-title", "preview-url",
  "rail", "rail-bottom-row", "rail-history-btn", "rail-history-pop", "rail-kbd-help-btn", "rail-ocr-btn",
  "rail-scrim", "rail-search-btn", "rail-settings-btn", "rail-toggle", "rail-typo-btn", "rail-zen-btn",
  "raw-view", "reader-ai-configure", "reader-ask-view", "reader-dict-empty", "reader-dict-query",
  "reader-dict-view", "reader-notes-view", "reader-source-details", "reading-stats", "rendered-view",
  "search-close", "search-count", "search-input", "search-next", "search-pop", "search-prev", "search-regex",
  "send-caret", "send-menu", "send-primary", "send-primary-ic", "send-primary-label", "send-split",
  "send-status", "skim-body", "skim-collapse", "skim-regen", "skim-section", "skim-stale",
  "skim-stale-regen", "skim-status", "skim-stop", "skim-title", "skim-usage", "skip-link", "source-badge",
  "toc", "toc-list", "token-count", "tr-ask", "tr-change-lang", "tr-done-ref", "tr-estimate",
  "tr-glossary-hits", "tr-peek-hint", "tr-progress", "tr-retry-all", "tr-section", "tr-skip-note",
  "tr-stale-act", "tr-stale-note", "tr-stale-retranslate", "tr-status-line", "tr-target", "tr-usage",
  "tr-view-line", "tr-view-toggle", "typo-font-minus", "typo-font-plus", "typo-pop",
  "video-description", "video-panel", "video-skim-slot", "vocab-lookup-lang", "xp-move-hint", "xp-resize-hint",
  "zen-bar", "zen-exit-btn", "zen-typo-btn"
]);
const _PBP_RESERVED_READER_ID_PREFIXES = [
  "rail-sec-", "pb-tr-err-", "xp-dict-", "reader-bookmark-", "reader-tab-"
];
function _pbpSafeHeadingId(id) {
  const raw = String(id || "").trim();
  if (!raw) return "";
  const lower = raw.toLowerCase();
  if (_PBP_RESERVED_READER_IDS.has(lower) || _PBP_RESERVED_READER_ID_PREFIXES.some((p) => lower.startsWith(p))) {
    return "h-" + raw;
  }
  return raw;
}

// Reserve the final id as well as the base counter. A real "Contents-1"
// heading must not collide with the suffix assigned to a second "Contents".
// Pure-symbol/emoji headings whose slugify() base is "" keep "" so md-epub.js
// can backfill deterministic pbp-h-N ids and buildToc omits broken (#) links.
function _pbpUniqueHeadingSlug(base, seen) {
  base = _pbpSafeHeadingId(base);
  if (!base) return "";
  let slug = base, n = seen[base] || 0;
  while (Object.prototype.hasOwnProperty.call(seen, slug)) slug = base + "-" + (++n);
  seen[base] = n;
  seen[slug] = 0;
  return slug;
}

// ---- Markdown -> safe HTML (preview only; needs marked + DOMPurify) ----
let _pbpMarkedOptions = null;
// Reset per renderMarkdown() call (one parse = one heading-id namespace) so the
// heading renderer's dedup can never straddle unrelated renderMarkdown() calls
// (ask.js re-renders individual answer chunks, md-translate re-renders individual
// blocks -- those must NOT share a running "-1/-2" counter with each other).
let _headingSeen = null;
function _pbpHeadingNamespace(viewHeadings) {
  const seen = Object.create(null);
  for (const h of viewHeadings || []) if (h.slug) seen[h.slug] = 0;
  return seen;
}
function _configureMarked() {
  if (_pbpMarkedOptions || typeof marked === "undefined") return;
  const renderer = new marked.Renderer();
  // GitHub-style slug id on headings so the TOC anchors (P2/P3) resolve.
  // marked v13+ passes the heading TOKEN (not positional text/level/raw); render
  // the inline content via this.parser.parseInline and slug the raw token.text.
  renderer.heading = function (token) {
    const text = this.parser ? this.parser.parseInline(token.tokens) : (token.text || "");
    let id = slugify(token.text);
    // Same -1/-2 dedup rule as buildToc (below), so a TOC anchor built there
    // always resolves to a real heading id here even when headings repeat.
    if (_headingSeen) id = _pbpUniqueHeadingSlug(id, _headingSeen);
    return `<h${token.depth} id="${id}">${text}</h${token.depth}>\n`;
  };
  // Wide tables used to punch through the article column and put a
  // horizontal scrollbar on the WHOLE page (the table itself carries
  // overflow:hidden for its border-radius, and no ancestor clipped it).
  // Wrapping at the renderer means every consumer -- preview, translated
  // .pb-tr blocks, HTML export -- scrolls the table in place instead.
  // pbpAiIndexBlocks looks through this wrapper (md-ai-core.js), so block
  // ids still land on the TABLE element.
  const protoTable = marked.Renderer.prototype.table;
  renderer.table = function (token) {
    return '<div class="pb-table-wrap">' + protoTable.call(this, token) + "</div>";
  };
  // ==x== (what the turndown "highlight" rule writes for a source <mark>):
  // marked does not know it, so the reader showed literal equals signs. Opening
  // == must be followed by non-space and closing == preceded by non-space, so
  // "a == b" stays text. The body excludes backticks so a match never runs
  // across a code span.
  const markExt = {
    name: "pbpMark",
    level: "inline",
    start(src) { const i = src.indexOf("=="); return i < 0 ? undefined : i; },
    tokenizer(src) {
      const m = /^==(?=\S)((?:[^=\n`]|=(?!=))*?[^\s`])==(?!=)/.exec(src);
      if (m) return { type: "pbpMark", raw: m[0], text: m[1], tokens: this.lexer.inlineTokens(m[1]) };
    },
    renderer(token) { return "<mark>" + this.parser.parseInline(token.tokens) + "</mark>"; }
  };
  // Image alt is rendered in marked's plain-text context, where the mark
  // extension's HTML renderer would leak "<mark>" into the attribute.
  const protoImage = marked.Renderer.prototype.image;
  renderer.image = function (token) {
    return protoImage.call(this, token && token.tokens ? { ...token, tokens: _pbpFlattenMarks(token.tokens) } : token);
  };
  _pbpMarkedOptions = { gfm: true, breaks: false, renderer, extensions: [markExt] };
  marked.use(_pbpMarkedOptions);
}

// Marked otherwise treats "[^1]: note" as a link to "note". Keep the
// extensions local to the document. Rendering and image policy must agree
// about which indented lines belong to a note and which are code.
function _pbpLexFootnotes(md) {
  _configureMarked();
  md = md.replace(/\r\n?/g, "\n");
  const definitions = new Map();
  const citations = new Map();
  // An article can also contain existing Defuddle-style fragment pairs.
  const reserved = new Set(Array.from(md.matchAll(/#(?:fn|fnref):(pbp-md\d+)/g), m => m[1]));
  let nextId = 1;
  const definition = {
    name: "pbpFootnoteDef", level: "block",
    start(src) {
      // A definition can immediately follow a paragraph. Limit lookahead
      // to that paragraph instead of scanning the rest of a long article.
      let paragraph = src.split("\n\n", 1)[0];
      if (!paragraph.includes("[^")) return;
      // marked gives start() the paragraph minus its first character. Keep
      // offsets intact while hiding only the spans that can cross a line.
      if (/\x60|<\/?code\b/i.test(paragraph)) {
        const first = md.charAt(md.length - src.length - 1);
        paragraph = (first + paragraph).replace(/<code\b[^>]*>[\s\S]*?<\/code>|(?<![\\\x60])(\x60+)(?!\x60)[\s\S]*?(?<!\x60)\1(?!\x60)/gi,
          span => " ".repeat(span.length)).slice(1);
      }
      const m = /\n {0,3}\[\^[^\s[\]]+\]:/.exec(paragraph);
      if (m) return m.index + 1;
    },
    tokenizer(src, tokens) {
      // Only document-level definitions. Let marked own fences, HTML blocks,
      // lists and indented code, including examples that look like notes.
      if (tokens !== this.lexer.tokens) return;
      const m = /^ {0,3}\[\^([^\s[\]]+)\]:[ \t]*([^\n]*(?:\n(?: {0,3}\n)*(?: {4}|\t)[^\n]*)*)/.exec(src);
      if (!m) return;
      const key = m[1].toLowerCase();
      const body = m[2].replace(/\n(?: {4}|\t)/g, "\n").trimEnd();
      if (!body) return;
      if (!definitions.has(key)) definitions.set(key, body);
      // A short definition can also back a full [formatted title][^url]
      // link. Give marked its ordinary link data so it can consume the
      // whole link before the inline lexer reaches the second bracket.
      const link = this.lexer.tokenizer.def(m[0]);
      if (link?.raw === m[0]) {
        this.lexer.tokens.links[link.tag] ??= link;
      }
      return { type: "pbpFootnoteDef", raw: m[0], key, text: body };
    },
    renderer(token) {
      // Preserve unreferenced prose where it was written.
      return citations.has(token.key) ? "" : marked.parse(token.raw);
    }
  };
  const reference = {
    name: "pbpFootnoteRef", level: "inline",
    tokenizer(src) {
      const m = /^!?\[\^([^\s[\]]+)\](?!\(|\[(?!\^))/.exec(src);
      if (!m) return;
      const key = m[1].toLowerCase();
      if (!definitions.has(key)) return;
      if (this.lexer.state.inLink || this.lexer.state.inRawBlock) {
        return { type: "text", raw: m[0], text: m[0] };
      }
      // "Important![^1]" ends with punctuation, not a shortcut image.
      if (src[0] === "!") return { type: "text", raw: "!", text: "!" };
      // Inline tokenization follows block tokenization, including forward
      // references. Only generated numbers enter HTML, never author labels.
      if (!citations.has(key)) {
        while (reserved.has("pbp-md" + nextId)) nextId++;
        citations.set(key, { n: citations.size + 1, id: "pbp-md" + nextId++ });
      }
      const { n, id } = citations.get(key);
      return { type: "html", raw: m[0], text: '<sup><a href="#fn:' + id + '" role="doc-noteref">' + n + '</a></sup>' };
    }
  };
  const parser = new marked.Marked(_pbpMarkedOptions, { extensions: [definition, reference] });
  const tokens = parser.lexer(md);
  const noteOptions = new marked.Marked(_pbpMarkedOptions, { extensions: [reference] }).defaults;
  const lexNote = body => {
    const lexer = new marked.Lexer({ ...noteOptions });
    lexer.tokens.links = Object.create(tokens.links);
    return lexer.lex(body);
  };
  // Finish discovery before rendering or mapping images. A definition may
  // be cited only by a later note. Map iteration visits cycles just once.
  for (const [key, entry] of citations) entry.tokens = lexNote(definitions.get(key));
  return { parser, tokens, citations };
}

function _pbpParseFootnotes(md) {
  const { parser, tokens, citations } = _pbpLexFootnotes(md);
  let html = parser.parser(tokens);
  if (!citations.size) return html;
  html += "<ol>";
  for (const { n, id, tokens: note } of citations.values()) {
    const back = ' <a href="#fnref:' + id + '" role="doc-backlink">[' + n + ']</a>';
    // Keep the return link on the last line of a prose note.
    const last = note.at(-1);
    const target = last?.type === "paragraph" ? last.tokens : note;
    target.push({ type: "html", raw: back, text: back });
    html += "<li>" + marked.parser(note, { ...marked.defaults }) + "</li>";
  }
  return html + "</ol>";
}

// Replace pbpMark tokens by their children wrapped in literal == (recursively) for plain-text
// contexts such as image alt, which the inline extension cannot render.
function _pbpFlattenMarks(tokens) {
  const out = [];
  for (const t of tokens || []) {
    if (t && t.type === "pbpMark") out.push({ type: "text", raw: "==", text: "==" }, ..._pbpFlattenMarks(t.tokens), { type: "text", raw: "==", text: "==" });
    else if (t && t.tokens && ["strong", "em", "del", "link", "image"].includes(t.type)) out.push({ ...t, tokens: _pbpFlattenMarks(t.tokens) });
    else out.push(t);
  }
  return out;
}

// Token allowlist for `class` on renderMarkdown's output (D1-3). Untrusted
// markdown reaches this sanitize point WITHOUT turndown's attribute scrub:
// model output (Ask answers, skim, translated blocks, dictionary glosses,
// video notes) is renderMarkdown(model_text), Jina Reader hands over markdown
// directly (md-preview.js: "Defuddle HTML -> Turndown; Jina already gives MD"),
// and marked passes raw HTML through. Without a filter, injected content can
// wear the reader's OWN chrome class names -- md-preview.css styles
// `.rail-scrim` as a fixed inset:0 full-viewport overlay and `.confirm-popover`
// as the danger-confirm skin, both plain class selectors with no ancestor
// qualifier -- and paint a convincing fake panel ("session expired, re-enter
// your Pinboard token") wrapping a link to a phishing site. `id` is already
// stripped just below for the mirror-image reason; `class` gets the same
// reject-by-default treatment, which also converges this path with the
// raw-HTML passthroughs, where _pbpStripDisallowedAttrs already drops class.
//
// Derived from what THIS pipeline emits into the sanitizer's INPUT string,
// never from CSS -- a denylist of today's chrome names grows a hole the day a
// new fixed-position component lands:
//   - language-*     marked's fenced-code renderer, the ONLY class= in
//                    vendor/marked.min.js; read back by highlightCodeBlocks
//                    below and by md-mermaid.js's `pre > code.language-mermaid`.
//   - pb-table-wrap  renderer.table's wrapper (above); md-preview.css scrolls
//                    the table by it and pbpAiIndexBlocks looks through it.
//   - pbp-gallery    _pbpGalleryGridHtml's raw-HTML passthrough (that class is
//                    appended to the STRING after the attribute scrub).
//   - pbp-infobox    _pbpSanitizeComplexTableHtml's MediaWiki infobox card
//                    class (stamped after the attribute scrub).
// Deliberately NOT listed, each verified to live outside this string: `hljs`
// (added post-sanitize by highlightElement), GFM task-list classes (marked
// emits none -- a task item is a bare disabled checkbox; `task-list-item` is
// GitHub's renderer, not marked's), `pb-comment-body` / `pb-tr*` / `pb-mermaid`
// / `pbp-img-fix-ui` / `katex*` (assigned via DOM className AFTER sanitize),
// `comment` / `callout` / `callout-title` (consumed by turndown BEFORE marked
// ever sees them), and `export-doc` / `doc-header` / `doc-title` / `doc-meta`
// (composeStyledHtml wraps those OUTSIDE the sanitized article string).
const PBP_RENDER_CLASS_ALLOW = new Set(["pb-table-wrap", "pbp-gallery", "pbp-infobox"]);
const PBP_RENDER_CLASS_PREFIXES = ["language-"];
function _pbpRenderClassAllowed(token) {
  if (PBP_RENDER_CLASS_ALLOW.has(token)) return true;
  return PBP_RENDER_CLASS_PREFIXES.some((p) => token.length > p.length && token.startsWith(p));
}

let _purifyHooked = false;
function _ensurePurifyHook() {
  if (_purifyHooked || typeof DOMPurify === "undefined") return;
  // D1-2: ADD_TAGS:["input"] exists solely so GFM task-list checkboxes survive
  // sanitize. uponSanitizeElement runs BEFORE attribute filtering, on the raw
  // (untrusted) attributes, so it's the right hook to drop an instance outright
  // (per DOMPurify's own docs pattern: node.parentNode.removeChild(node)) rather
  // than trying to un-render it via an attribute change later.
  DOMPurify.addHook("uponSanitizeElement", (node, data) => {
    if (data.tagName === "input") {
      const type = (node.getAttribute("type") || "").toLowerCase();
      if (type !== "checkbox" && node.parentNode) node.parentNode.removeChild(node);
    }
  });
  DOMPurify.addHook("afterSanitizeAttributes", (node) => {
    if (node.tagName === "A") {
      const href = node.getAttribute("href") || "";
      if (!href.startsWith("#")) { // not page-internal (TOC/footnote) — open in new tab
        node.setAttribute("target", "_blank");
        node.setAttribute("rel", "noopener noreferrer");
      }
    }
    if (node.tagName === "IMG") {
      node.removeAttribute("href"); // HTML parser can coerce a raw SVG <image> into IMG[href]
      node.removeAttribute("xlink:href");
      node.setAttribute("referrerpolicy", "no-referrer");
    }
    // Any checkbox that survived the hook above must never be interactive.
    if (node.tagName === "INPUT") node.setAttribute("disabled", "");
    // D1-1: ADD_ATTR:["id"] exists only so heading slugs (TOC anchors) survive.
    // Any OTHER element's id from untrusted content could clobber a real page
    // id (e.g. #ask-input) via same-id shadowing of getElementById/querySelector,
    // so strip it post-filter on everything except h1-h6.
    if (!/^H[1-6]$/.test(node.tagName) && node.hasAttribute("id")) {
      node.removeAttribute("id");
    } else if (/^H[1-6]$/.test(node.tagName) && node.hasAttribute("id")) {
      const curId = node.getAttribute("id") || "";
      const safeId = _pbpSafeHeadingId(curId);
      if (safeId !== curId) node.setAttribute("id", safeId);
    }
    // D1-3: same reject-by-default rule for class (see PBP_RENDER_CLASS_ALLOW
    // above). Filtered per TOKEN rather than all-or-nothing, so a crafted
    // class="language-js rail-scrim" keeps the fence's language and still loses
    // the chrome name; an attribute left with no surviving token is removed
    // outright instead of lingering as class="".
    if (node.hasAttribute("class")) {
      const kept = (node.getAttribute("class") || "").split(/\s+/).filter(_pbpRenderClassAllowed);
      if (kept.length) node.setAttribute("class", kept.join(" "));
      else node.removeAttribute("class");
    }
  });
  _purifyHooked = true;
}

// The SINGLE sanitize point for the preview page. Replaces both the old
// hand-rolled renderMarkdown AND the raw contentHtml innerHTML injection.
// K16 perf (measured 2026-09 on a 773 KB / 3601-block Chinese article):
// marked.parse ~103ms, DOMPurify.sanitize ~147ms, innerHTML ~34ms;
// RETURN_DOM_FRAGMENT + replaceChildren was tried and gains ~7%
// (176-181ms -> 164-170ms) -- not worth breaking the single-point sanitize
// contract above. Chunked rendering is out because every module after
// pbp:rendered assumes the article DOM is complete.
function renderMarkdown(md, viewHeadings) {
  if (!md) return "";
  if (typeof marked === "undefined" || typeof DOMPurify === "undefined") {
    // Fail safe: never inject unsanitized markup. Escape and return as text.
    return String(md)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }
  _configureMarked();
  _ensurePurifyHook();
  _headingSeen = _pbpHeadingNamespace(viewHeadings);
  let rawHtml;
  try {
    rawHtml = md.includes("[^") && /^ {0,3}\[\^[^\s[\]]+\]:/m.test(md)
      ? _pbpParseFootnotes(md) : marked.parse(md);
  } finally {
    _headingSeen = null;
  }
  return DOMPurify.sanitize(rawHtml, {
    // Keep heading slug ids for TOC anchors; allow GFM task-list checkboxes.
    ADD_ATTR: ["id", "target", "rel"],
    ADD_TAGS: ["input"],
    // Only ordinary IMG elements have an enforceable no-referrer policy here.
    // Drop raw remote-capable media/SVG containers instead of allowing an
    // undisclosed subresource request through <image>, poster, or <source>.
    // Form/interactive controls: DOMPurify's DEFAULT allow-list passes the
    // whole family, so a literal "<select>" in article text rendered as a
    // LIVE control in the reading surface (user repro 2026-07-15) — focus
    // target, keyboard trap, tab-order pollution. The preview renders
    // documents, not forms; drop the entire class (text content survives via
    // KEEP_CONTENT, same as GitHub's renderer). <input> stays the one
    // exception — the uponSanitizeElement hook above keeps only disabled
    // GFM task-list checkboxes. <details>/<summary> stay: interactive but
    // content-semantic (README collapsibles). <style> ELEMENTS are also in
    // DOMPurify's default list — FORBID_ATTR only covers the attribute —
    // and untrusted CSS would restyle the whole page; drop it too.
    FORBID_TAGS: ["svg", "image", "video", "audio", "source", "track",
      "form", "select", "option", "optgroup", "textarea", "button", "label",
      "fieldset", "legend", "datalist", "output", "dialog", "style",
      // Image maps: <area href> is a second navigable element the <a>-only
      // link hook above never normalises (no rel, caller-chosen target), so
      // one oversized usemap image could navigate the reader tab or leave a
      // window.opener. The preview renders documents, not hot-spot images.
      "map", "area"],
    FORBID_ATTR: ["style", "background", "poster", "usemap", "data-pb-tr-dup",
      "data-pbp-img-fixed", "data-pbp-img-src", "data-pbp-img-srcset"]
  });
}

// Apply before insertion so even cached, hidden translations do not start
// fetching an entire article's images. Keep standalone exports independent.
function pbpReaderLazyImages(html) {
  return html.replace(/<img(?=\s)/gi, '<img loading="lazy" decoding="async"');
}

// Keep the original paragraphs and emphasis for block numbering, selection
// and cached Markdown. A soft break becomes a space on a translated replay,
// so take the pairing from the source there. Across a blank line require an
// explicit figure number, never a neighboring italic paragraph alone.
/** @param {Element} root @param {Element | null} [source] */
function pbpMarkFigureCaptions(root, source = null) {
  const only = (p, el) => el && p.children.length === 1 && p.textContent.trim() === el.textContent.trim();
  const note = p => {
    const em = p?.matches("p") && p.firstElementChild;
    if (em?.tagName !== "EM" || !only(p, em)) return;
    p.classList.add("pb-figure-note");
    em.classList.add("pb-caption");
  };
  if (source?.classList.contains("pb-figure-note")) note(root.firstElementChild);
  // A quote, list or forum comment can contain several pictures. Turndown
  // folds the caption break, so recover it only from the matching picture.
  const selector = ":is(p, li) > img:first-child, :is(p, li) > a:first-child > img:only-child";
  const images = root.querySelectorAll(selector);
  const originals = source?.querySelectorAll(selector);
  for (const [i, img] of images.entries()) {
    const original = originals?.length === images.length ? originals[i] : null;
    const paired = original && original.closest(".pb-picture") && pbpReaderImageSource(original) === img.getAttribute("src");
    const unit = img.parentElement?.tagName === "A" ? img.parentElement : img;
    const p = unit.parentElement;
    if (!p || unit.textContent.trim()) continue;
    const em = unit.nextElementSibling;
    if (em) {
      if (em.tagName !== "EM" || p.children.length !== 2 || p.textContent.trim() !== em.textContent.trim()) continue;
      if (!unit.nextSibling?.nodeValue?.includes("\n") && !paired) continue;
      em.classList.add("pb-caption");
    } else {
      const next = p.nextElementSibling;
      if (!only(p, unit) || !next || !/^(?:图|圖|図|그림|fig(?:ure|ura)?\.?|abb(?:ildung)?\.?|рис(?:унок)?\.?|rys(?:unek)?\.?|الشكل)\s*\p{N}/iu.test(next.textContent.trim())) continue;
      note(next);
      if (!next.classList.contains("pb-figure-note")) continue;
    }
    p.classList.add("pb-picture");
  }
}

// Only the detached export can merge paragraphs. The live reader needs
// their original boundaries for saved positions, notes and translation.
/** @param {Element} root @param {ReturnType<typeof pbpCaptureImageSizes> | null} [imageSizes] */
function pbpPrepareExportLayout(root, imageSizes = null) {
  pbpReaderFitTableCells(root);
  pbpMarkFigureCaptions(root);
  for (const p of root.querySelectorAll(".pb-picture")) {
    const note = p.querySelector(":scope > em.pb-caption") || p.nextElementSibling?.querySelector(":scope > em.pb-caption");
    if (!note || !p.firstElementChild?.matches("img, a:has(> img)")) continue;
    const figure = root.ownerDocument.createElement("figure");
    if (p instanceof HTMLElement && p.lang) figure.lang = p.lang;
    if (p instanceof HTMLElement && p.dir) figure.dir = p.dir;
    if (p.hasAttribute("data-pbp-source")) figure.dataset.pbpSource = "";
    const caption = root.ownerDocument.createElement("figcaption");
    const line = note.parentElement;
    if (line?.lang) caption.lang = line.lang;
    if (line?.dir) caption.dir = line.dir;
    caption.append(...note.childNodes);
    figure.append(p.firstElementChild, caption);
    if (line && line !== p) line.remove();
    if (p.matches("li")) p.replaceChildren(figure);
    else p.replaceWith(figure);
  }
  // Sanitization removes transient reader classes. The inert export document
  // never decodes images, so use the dimensions captured at the export click.
  // Classify a row's first image last so it can check all its siblings.
  for (const img of Array.from(root.querySelectorAll("img")).reverse()) {
    pbpReaderStyleImage(img, root, imageSizes?.get(pbpImageSizeKey(img.getAttribute("src"))));
  }
}

// Size native decimal markers without measuring off-screen layout. A list
// can cross a power of ten, start partway through, or reset mid-list.
function pbpReaderFitListMarkers(root) {
  for (const list of root.querySelectorAll("ol")) {
    let number = list.reversed && !list.hasAttribute("start") ? list.childElementCount : list.start;
    const step = list.reversed ? -1 : 1;
    let digits = 0;
    for (const item of list.children) {
      if (item.tagName !== "LI") continue;
      if (item.hasAttribute("value")) number = item.value;
      digits = Math.max(digits, String(number).length);
      number += step;
    }
    if (digits > 2) list.style.setProperty("--pbp-marker-width", digits + "ch");
  }
}

// Give short fields their natural width without measuring offscreen tables.
// A uniform column minimum would also make a five-digit row scroll. Leave
// structured cells alone. A heading starts a new line even without a <br>.
function pbpReaderFitTableCells(root) {
  for (const cell of root.querySelectorAll("th, td")) {
    if (cell.closest(".pbp-infobox")) continue;
    if (cell.childElementCount && cell.querySelector("br, img, pre, table, p, ul, ol, blockquote, h1, h2, h3, h4, h5, h6")) continue;
    const text = cell.textContent.trim();
    if (!text) continue;
    // Short labels in any script, plus bounded ASCII tokens such as
    // timestamps, station IDs and function names. URLs and prose can wrap.
    const field = text.length <= 8 || (/^[!-~]{9,32}$/.test(text) && !text.includes("://"));
    cell.classList.add(field ? "pb-table-field" : "pb-table-text");
  }
}

// Reader CSS keeps height:auto. A width-only 2x button uses the decoded ratio,
// not the height of its original bitmap or the size of the current viewport.
function pbpReaderImageSize(img, natural = img) {
  const pixels = k => /^\d+$/.test(img.getAttribute(k)) ? Number(img.getAttribute(k)) : 0;
  const width = pixels("width"), height = pixels("height");
  const w = natural.naturalWidth, h = natural.naturalHeight;
  return {
    width: width || (height && w && h ? w * height / h : w),
    height: width && w && h ? h * width / w : height || h
  };
}

// Marked encodes spaces and non-ASCII paths. Embed scans the original text.
function pbpImageSizeKey(src) {
  return /^https?:/i.test(src) && typeof pbpEmbedCanonicalUrl === "function" ? pbpEmbedCanonicalUrl(src) : src;
}

// Do not infer layout from a viewport-constrained photo or the dimensions of
// another occurrence of the same resource. Each occurrence keeps its own width.
function pbpCaptureImageSizes(root, baseUrl) {
  const sizes = new Map();
  for (const img of root.querySelectorAll("img")) {
    const src = pbpReaderImageSource(img);
    const { naturalWidth, naturalHeight } = img;
    if (!src || !naturalWidth || !naturalHeight || img.hasAttribute("srcset") || img.hasAttribute("data-pbp-img-srcset")) continue;
    sizes.set(pbpImageSizeKey(pbpExportImageUrl(src, baseUrl)), { naturalWidth, naturalHeight });
  }
  return sizes;
}

// The live reader, translation replay and both rich exports share this pass.
/** @param {HTMLImageElement} img @param {Element | null} [root] @param {{naturalWidth:number, naturalHeight:number}} [natural] */
function pbpReaderStyleImage(img, root = null, natural = img) {
  const { width, height } = pbpReaderImageSize(img, natural);
  const small = height > 0 && height < 48 && (width > 0 || img.hasAttribute("height"))
    && !img.closest("table, figure, .pb-picture");
  img.classList.toggle("pb-inline-image", small);
  if (!small) return;

  // Infer alignment only for standalone rows, not lists or quotes. Check
  // the structure once, from the first image. CSS waits for every image.
  const p = img.closest("p");
  // In a translation-only export the top-level wrapper keeps its direction
  // but loses the runtime .pb-tr class. Nested quotations and lists stay out.
  const standalone = root ? p && (p.parentElement === root || p.parentElement?.matches("[data-pbp-reading], [data-pbp-reading] > div[dir]"))
    : p?.matches("#rendered-view > p, #rendered-view > .pb-tr > p");
  if (!p || !standalone || p.hasAttribute("align") || p.querySelector("img") !== img) return;
  const images = p.querySelectorAll("img");
  if (images.length < 2) return;
  // A short credit may include links or emphasis after the final row.
  const last = images[images.length - 1];
  const after = (last.closest("a") || last).nextElementSibling;
  for (const node of p.childNodes) {
    if (node === after && node.nodeName === "BR" && p.textContent.trim().length <= 120) break;
    if (node.nodeName === "BR" || node.nodeName === "IMG") continue;
    if (node instanceof HTMLElement && node.matches("a:has(> img:only-child)") && !node.textContent?.trim()) continue;
    if ((node.nodeType === 3 || (node instanceof HTMLElement && node.matches('span[data-pb-tr-dup="gap"]'))) &&
        /^[\s|·•/-]*$/.test(node.textContent || "")) continue;
    return;
  }
  if (!root || !p.querySelector("img:not(.pb-inline-image)")) p.classList.add("pb-image-run");
}

// Repair changes the display resource only. These internal attributes are
// forbidden in rendered input; they travel with cloneNode and selection ranges.
function pbpReaderImageSource(img) {
  return img.getAttribute("data-pbp-img-src") ?? img.getAttribute("src");
}

function pbpRestoreReaderImages(clone) {
  const fixed = clone.querySelectorAll("img[data-pbp-img-src]");
  if (!fixed.length) return;
  // Even a detached image owned by the live document can start a new fetch.
  // Only restore URLs on a serialization copy in a browsing-context-free doc.
  _pbpConvertScratchDiv().ownerDocument.adoptNode(clone);
  for (const img of fixed) {
    const src = pbpReaderImageSource(img);
    if (src) img.setAttribute("src", src);
    else img.removeAttribute("src");
    if (img.hasAttribute("data-pbp-img-srcset")) img.setAttribute("srcset", img.dataset.pbpImgSrcset);
    delete img.dataset.pbpImgSrc;
    delete img.dataset.pbpImgSrcset;
    delete img.dataset.pbpImgFixed;
  }
}

// ── Code highlighting (preview page only; needs highlight.js global `hljs`) ──
// Called AFTER renderMarkdown's sanitized HTML is injected into the DOM.
// Targets ALL block code (`pre > code`): marked tags fenced blocks with a
// language as `class="language-xxx"`, but content from Defuddle->Turndown often
// loses the language (source used a non-standard class), so we also highlight
// untagged blocks via hljs auto-detection. Inline `<code>` is not matched.
// No-op (not a throw) when hljs is absent — popup never vendors highlight.js,
// and the pure string functions in this file must stay usable without it.
//
// K14 perf: unrestricted, hljs auto-detection tries every language registered
// in the vendored build (36 in 11.12.0) and measures ~20-30x the cost of the
// SAME input already carrying a language-xxx class (a tagged block skips
// auto-detection entirely — the class already names the grammar). Two
// independent, additive mitigations below, both REDUCING total CPU rather
// than just spreading it across frames:
//   (a) _pbpConfigureHljs() narrows the auto-detect candidate set to
//       PBP_HLJS_SUBSET via hljs.configure({ languages }) — highlight.js's
//       own documented auto-detect tuning knob — merged per-render with any
//       language THIS article already tags explicitly (so a tagged-but-
//       exotic language, e.g. language-graphql, still gets its own correct
//       grammar even though it's outside SUBSET). Idempotent: a repeat call
//       with the same effective set skips the actual hljs.configure() call.
//   (b) _pbpTagLongUntaggedBlock() detects the language from only the first
//       PBP_HLJS_LONGBLOCK_PREFIX bytes of an untagged block once it's
//       longer than that (auto-detect cost scales with input length — a
//       single very large untagged block is a shape neither (a) nor the rAF
//       chunker below can bound), writes the winning language back as a
//       language-<L> class, then the normal hljs.highlightElement() call
//       below renders the FULL block against that one grammar (cheap — no
//       auto-detection) instead of auto-detecting the whole thing.
// Both apply identically here and in the rAF-chunked preview path
// (highlightCodeBlocksChunked) below.

// Auto-detect candidate set. Deliberately generous — better to keep a
// rarely-needed language in than to mis-detect a common one — sourced from
// the controller's floor list, mapped to the canonical names THIS vendored
// build (11.12.0, 36 languages) actually registers per hljs.listLanguages():
// aliases collapse to their canonical form (js->javascript, ts->typescript,
// html/xhtml->xml, sh->bash, cs->csharp, toml->ini) and three names from the
// floor list — dockerfile, scala, powershell — aren't registered in this
// build at all, so they're omitted (hljs silently ignores an unregistered
// name in `languages` either way; they can never match regardless).
// TRADE-OFF (ships with this commit): a language outside SUBSET is
// classified as whichever in-set language hljs scores closest — a visible
// quality regression for that case, accepted because unrestricted auto-
// detect is the 20x+ cost path this change exists to avoid. An article that
// explicitly tags an out-of-SUBSET language is unaffected (merged in
// dynamically below); only an UNTAGGED block in a language outside this list
// can hit the trade-off.
const PBP_HLJS_SUBSET = ["javascript", "typescript", "json", "xml", "css", "scss",
  "python", "bash", "shell", "go", "rust", "java", "kotlin", "swift", "c", "cpp",
  "csharp", "php", "ruby", "sql", "yaml", "ini", "markdown", "diff", "makefile",
  "lua", "r", "perl"];

// Effective language set from the last _pbpConfigureHljs() call (see below) —
// lets a repeat call in the same article render skip a redundant
// hljs.configure() when the merged set hasn't changed.
let _pbpHljsConfiguredKey = null;

// Languages already tagged (language-xxx, marked's own class on a fenced
// block that named one) anywhere in root. Must be computed BEFORE any
// highlighting/prefix-probe mutation touches root — _pbpTagLongUntaggedBlock
// below adds language-<guess> classes of its own, and those must never feed
// back into this scan (an auto-detected guess on one block silently
// widening the candidate set for every other block in the same pass).
// "language-mermaid" is a diagram marker, not a real grammar.
function _pbpTaggedLanguagesIn(root) {
  const found = new Set();
  root.querySelectorAll('pre > code[class*="language-"]').forEach((block) => {
    block.classList.forEach((cls) => {
      const m = /^language-(\S+)$/.exec(cls);
      if (m && m[1] !== "mermaid") found.add(m[1]);
    });
  });
  return found;
}

// Idempotently configures hljs's auto-detect candidate set to PBP_HLJS_SUBSET
// plus whatever this article already tags explicitly. Cheap to call at the
// top of every highlight pass: skips the actual hljs.configure() call when
// the effective set hasn't changed since the last call.
function _pbpConfigureHljs(root) {
  if (typeof hljs === "undefined") return;
  const extra = _pbpTaggedLanguagesIn(root);
  let subset = PBP_HLJS_SUBSET;
  if (extra.size) {
    subset = PBP_HLJS_SUBSET.slice();
    extra.forEach((lang) => { if (!subset.includes(lang)) subset.push(lang); });
  }
  const key = subset.join(",");
  if (key === _pbpHljsConfiguredKey) return;
  hljs.configure({ languages: subset });
  _pbpHljsConfiguredKey = key;
}

// K14: auto-detect cost scales with input length, so a single very large
// untagged block (a pasted log dump, a big generated file) is a shape
// neither SUBSET narrowing above nor the rAF chunker below can bound — it's
// still one auto-detect call over the WHOLE block. Above this threshold,
// detect the language from just the first PBP_HLJS_LONGBLOCK_PREFIX bytes
// (long enough for hljs's relevance scoring to settle on real code; short
// enough to keep the probe itself cheap) and, on a hit, tag the block so the
// hljs.highlightElement() call below renders the FULL text against that ONE
// grammar instead of auto-detecting it. On a miss (or if hljs throws) the
// block is left untagged and falls through to the existing full-text auto-
// detect path — same behavior as before this change.
const PBP_HLJS_LONGBLOCK_PREFIX = 4096;
function _pbpTagLongUntaggedBlock(block) {
  if (/(?:^|\s)language-\S+/.test(block.className)) return; // already tagged
  const text = block.textContent || "";
  if (text.length <= PBP_HLJS_LONGBLOCK_PREFIX) return; // short enough: normal path handles it
  try {
    const guess = hljs.highlightAuto(text.slice(0, PBP_HLJS_LONGBLOCK_PREFIX));
    if (guess && guess.language) block.classList.add("language-" + guess.language);
  } catch (_) { /* swallow-ok: syntax highlight or stylesheet failure leaves plain code block readable */ 
    // Leave the block untagged — falls through to the existing full-text
    // auto-detect path below, same as before this change.
  }
}

function highlightCodeBlocks(root) {
  if (!root || typeof hljs === "undefined") return;
  const blocks = root.querySelectorAll('pre > code');
  if (!blocks.length) return; // matches highlightCodeBlocksChunked below: a root
  // with no code blocks must not touch hljs's global configure() state at all.
  _pbpConfigureHljs(root);
  blocks.forEach((block) => {
    if (block.classList.contains("hljs")) return; // idempotent: skip already-highlighted blocks
    if (block.classList.contains("language-mermaid")) return; // rendered as a diagram elsewhere; hljs 11 logs a console.error for the unknown language
    _pbpTagLongUntaggedBlock(block);
    try {
      hljs.highlightElement(block);
    } catch (_) { /* swallow-ok: syntax highlight or stylesheet failure leaves plain code block readable */ 
      // A single malformed block must not abort the rest of the page.
    }
  });
}

// Chunked variant (preview page only). Same per-block logic as
// highlightCodeBlocks, spread across rAF frames so a code-dense article
// doesn't pay one synchronous hljs pass over every block as a single long
// task (audit #18). composeStyledHtml (export) keeps the synchronous
// highlightCodeBlocks: it reads tmp.innerHTML immediately after the call
// and can't wait for frames.
const PBP_HLJS_CHUNK = 4;
function highlightCodeBlocksChunked(root, onDone) {
  if (!root || typeof hljs === "undefined") return;
  const blocks = Array.from(root.querySelectorAll('pre > code'));
  if (!blocks.length) return;
  _pbpConfigureHljs(root); // once per pass, before any block is touched — see K14 comment above highlightCodeBlocks
  const raf = (typeof requestAnimationFrame === "function") ? requestAnimationFrame : (fn) => setTimeout(fn, 0);
  let i = 0;
  const step = () => {
    const end = Math.min(i + PBP_HLJS_CHUNK, blocks.length);
    for (; i < end; i++) {
      const block = blocks[i];
      if (block.classList.contains("hljs")) continue; // idempotent
      if (block.classList.contains("language-mermaid")) continue; // rendered as a diagram elsewhere; hljs 11 logs a console.error for the unknown language
      _pbpTagLongUntaggedBlock(block);
      try {
        hljs.highlightElement(block);
      } catch (_) { /* swallow-ok: syntax highlight or stylesheet failure leaves plain code block readable */ 
        // A single malformed block must not abort the rest of the page.
      }
    }
    if (i < blocks.length) raf(step);
    else if (onDone) onDone();
  };
  raf(step);
}

// ── Export transform ①: YAML frontmatter ──

// Escape a string for a YAML 1.2 double-quoted scalar (quotes / colons / newlines /
// C0 & C1 controls / NEL & Unicode line separators / lone surrogates & noncharacters).
function yamlString(s) {
  const str = String(s == null ? "" : s)
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uFFFE\uFFFF]/g, "\uFFFD");
  const escaped = str
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\t/g, "\\t")
    .replace(/\r\n/g, "\\n")
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\n")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F\u2028\u2029]/g, (ch) =>
      "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"));
  return '"' + escaped + '"';
}

// Trailing zone designator of a non-ISO date string: RFC 2822 / HTTP-date /
// RSS pubDate shapes -- " GMT", " UTC", " UT", " Z", " +0800", " -05:00",
// " GMT-0500", an obsolete US zone name (" EST"), each optionally followed by
// an RFC 2822 comment (" -0500 (EST)"). Whitespace before the designator is
// required so a trailing WORD can never be clipped off a zoneless string.
// ISO-8601 shapes never reach this: they exit publishedIso at the prefix test.
const _PBP_PUBLISHED_ZONE_TAIL =
  /\s+(?:(?:GMT|UTC|UT)(?:\s*[+-]\d{2}:?\d{2})?|Z|[ECMP][SD]T|[+-]\d{2}:?\d{2})(?:\s*\([^()]*\))?\s*$/i;

// Normalize a page's raw "published" metadata string to a YAML-safe date shape.
// Called ONLY at meta-build time (md-preview.js buildMeta / popup.js's three meta
// construction points) -- applyFrontmatter/composeStyledHtml/the webhook payload
// never call this; they just format whatever meta.published already holds.
//
// CONTRACT (one rule, three branches): emit the calendar day the SOURCE writes,
// never the reader's local rendering of it. `published` is metadata about the
// article, so the same page exported from Shanghai and from Los Angeles must
// yield byte-identical frontmatter (an Obsidian vault synced across devices
// otherwise churns on the date line alone).
//   - "/^\d{4}-\d{2}-\d{2}/" prefix (JSON-LD/meta datePublished mainstream ISO 8601
//     shapes) -> take that 10-char YYYY-MM-DD prefix directly (zero timezone math).
//   - Date.parse()-able with an EXPLICIT zone (RFC 2822 / HTTP-date / RSS pubDate:
//     "Mon, 05 Jan 2026 00:30:00 GMT", "... +1400") -> strip the designator and
//     re-read the written wall-clock fields as UTC. Reading the parsed INSTANT's
//     local fields instead moved that example to 2026-01-04 west of Greenwich and
//     "... 23:30 GMT" to the 6th east of it -- a page that says the 5th must export
//     the 5th everywhere. Stripping (rather than an offset table) is deliberate:
//     the written fields ARE the answer whatever the designator means, so named
//     zones need no lookup and no agreement with V8's reading of them, and the
//     re-parse pins UTC so a local DST hole can never shift the day.
//   - Date.parse()-able with NO zone ("March 4, 2026" -- the raw <time> textContent
//     Defuddle hands over when there is no datetime attribute) -> LOCAL calendar
//     fields. ECMA-262 parses these as LOCAL midnight, so reading UTC fields back
//     rolled every export in a UTC+ zone one day earlier; reading the same fields
//     the parse used keeps the round trip lossless, and matches md-preview.js's
//     todayIso() for clipped. This branch is the ONLY timezone-dependent one, and
//     only in the sense that it stays a no-op in every zone.
//   - Unparseable -> return the input unchanged (caller must render it via
//     yamlString, never as a bare YAML date scalar).
// Empty in, empty out. No Date.now(), no DOM.
function publishedIso(s) {
  if (!s) return "";
  const str = String(s);
  const isoPrefix = str.match(/^\d{4}-\d{2}-\d{2}/);
  if (isoPrefix) return isoPrefix[0];
  const t = Date.parse(str);
  if (Number.isNaN(t)) return str;
  const zoneless = str.replace(_PBP_PUBLISHED_ZONE_TAIL, "");
  if (zoneless !== str) {
    // Re-parse pinned to UTC; on the rare shape that no longer parses without its
    // designator, fall through to the local reading rather than losing the date.
    const utc = Date.parse(zoneless + " GMT");
    if (!Number.isNaN(utc)) {
      const z = new Date(utc);
      return z.getUTCFullYear() + "-" +
        String(z.getUTCMonth() + 1).padStart(2, "0") + "-" +
        String(z.getUTCDate()).padStart(2, "0");
    }
  }
  const d = new Date(t);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return y + "-" + m + "-" + day;
}

// meta: {title,url,date,tags,source,description?,notes?,author?,published?,clipped?,site?,image?,words?}
// opts.fields: ordered subset of [title,url,date,tags,source]; description always
// trails (only when present). Bare scalars for url/ISO date/source; quoted for
// title/description; tags as an inline flow array whose ITEMS are quoted the
// same way -- Pinboard splits tags on whitespace only, so ",", "[", "]", '"'
// and "#" are all legal inside one tag: a bare item silently splits "a,b" into
// two tags, and one unbalanced bracket or quote breaks the whole front matter
// (the reader then loses title/url/date too, not just the tags). Extended fields (author/
// published/clipped/site/image/words) trail description in that fixed order, each only
// when present on meta -- see applyFrontmatter's own tail below for the
// emission rules.
/**
 * @param {string} md
 * @param {Record<string, any>} [meta]
 * @param {{ fields?: string[] }} [opts]
 * @returns {string}
 */
function applyFrontmatter(md, meta, opts) {
  meta = meta || {};
  opts = opts || {};
  const fields = opts.fields || ["title", "url", "date", "tags", "source"];
  // YAML 1.2 §7.3.3 plain scalar safety: ASCII printable non-whitespace only, must not
  // start with a YAML indicator, must not end with ":" (nested key indicator) or contain
  // ": ", flow brackets/commas, quotes, "#", or YAML 1.1/1.2 boolean/null/numeric literals.
  const bareSafe = (v) => {
    if (!v) return true;
    const s = String(v);
    return /^[\x21-\x7E]+$/.test(s) &&
      !/^[-\?:,\[\]\{\}#&*!|>'"%@`]/.test(s) &&
      !/[#"'\[\]\{\},]/.test(s) &&
      !s.endsWith(":") &&
      !/^(?:true|false|null|yes|no|on|off|~)$/i.test(s) &&
      !/^[+-]?(?:\d|\.)/.test(s);
  };
  const sanitizeUrl = (u) => (typeof pbpSanitizeExportUrl === "function" && typeof u === "string" && u) ? pbpSanitizeExportUrl(u) : u;
  const exportUrl = sanitizeUrl(meta.url);
  const exportImage = sanitizeUrl(meta.image);
  const lines = ["---"];
  for (const f of fields) {
    if (f === "title") lines.push("title: " + yamlString(meta.title || ""));
    else if (f === "url") lines.push("url: " + (bareSafe(exportUrl) ? (exportUrl || "") : yamlString(exportUrl)));
    else if (f === "date") lines.push("date: " + (!meta.date || /^\d{4}-\d{2}-\d{2}$/.test(meta.date) ? (meta.date || "") : yamlString(meta.date)));
    else if (f === "tags") lines.push("tags: [" + (Array.isArray(meta.tags) ? meta.tags.map(yamlString).join(", ") : "") + "]");
    else if (f === "source") lines.push("source: " + (bareSafe(meta.source) ? (meta.source || "") : yamlString(meta.source)));
  }
  if (meta.description) lines.push("description: " + yamlString(meta.description));
  // notes: linkding's Notes beside its Description (md-preview.js buildMeta).
  if (meta.notes) lines.push("notes: " + yamlString(meta.notes));
  // X4 (metadata export pack): extended fields, fixed order, each only when present
  // on meta. published: bare scalar when it already looks like a normalized
  // YYYY-MM-DD (the meta-build-time publishedIso() call's success shape), else
  // yamlString-quoted (never emitted bare unless it looks like a real date).
  // author/site/image are always yamlString-quoted (arbitrary page-sourced text).
  // words: bare integer, gated on Number.isFinite (NOT truthiness -- 0 is a
  // legitimate word count).
  if (meta.published) {
    lines.push("published: " + (/^\d{4}-\d{2}-\d{2}$/.test(meta.published) ? meta.published : yamlString(meta.published)));
  }
  if (meta.clipped) {
    lines.push("clipped: " + (/^\d{4}-\d{2}-\d{2}$/.test(meta.clipped) ? meta.clipped : yamlString(meta.clipped)));
  }
  if (meta.author) lines.push("author: " + yamlString(meta.author));
  if (meta.site) lines.push("site: " + yamlString(meta.site));
  if (exportImage) lines.push("image: " + yamlString(exportImage));
  if (Number.isFinite(meta.words)) lines.push("words: " + meta.words);
  lines.push("---");
  return lines.join("\n") + "\n\n" + (md || "");
}

// Map actual image tokens back to their source ranges. The same walk feeds
// image policies and embedding: code/escapes/comments cannot become network
// requests, and raw gallery/table HTML has the same export semantics as ![]().
// No rendered-HTML round trip: unrelated Markdown, reference definitions and
// container prefixes stay byte-for-byte intact. marked is already vendored;
// popup's ensureMdConvert loads it only when conversion is requested.
function pbpExportImageUrl(src, baseUrl) {
  if (!src || !baseUrl || /^[a-z][a-z0-9+.-]*:/i.test(src)) return src;
  try { return new URL(src, baseUrl).href; } catch (_) { /* swallow-ok: untrusted or relative URL string fails URL parse cleanly */  return src; }
}

function _pbpImageDecode(text) {
  if (!String(text || "").includes("&")) return String(text || "");
  const el = _pbpConvertScratchDiv().ownerDocument.createElement("textarea");
  el.innerHTML = String(text || "");
  return el.value;
}
function _pbpImageAltMarkdown(text) {
  return _xmlEscape(text).replace(/([\\`*_[\]{}#!|])/g, "\\$1").replace(/\s*\n\s*/g, " ");
}
function _pbpImageMarkdown(token, src) {
  // Keep the source alt markup (including escaped/nested brackets). Only the
  // destination is replaced; a reference image becomes inline without editing
  // a definition which may also serve ordinary links.
  let end = 2, depth = 1;
  for (; end < token.raw.length; end++) {
    if (token.raw[end] === "\\") { end++; continue; }
    if (token.raw[end] === "[") depth++;
    else if (token.raw[end] === "]" && --depth === 0) break;
  }
  const alt = token.raw.slice(2, end).replace(/\s*\n\s*/g, " ");
  let dest = String(src).replace(/[<>\r\n]/g, c => encodeURIComponent(c));
  if (/[\s()\\]/.test(dest)) dest = "<" + dest.replace(/\\/g, "%5C") + ">";
  const title = token.title == null ? "" : ' "' + String(token.title).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\s*\n\s*/g, " ") + '"';
  return "![" + alt + "](" + dest + title + ")";
}

function pbpMapExportImages(md, transform, { dropImageLinks = false, plainAlt = false } = {}) {
  const source = String(md || "");
  if (!/!\[|<img\b/i.test(source)) return source;
  if (typeof marked === "undefined") throw new Error("markdown-lexer-unavailable");
  // Embedded data URIs can occupy tens of MB. Source maps are lazy ranges,
  // not per-character arrays, including inside lists/tables. Only removed
  // CRLF bytes and actual container-prefix changes need explicit entries.
  const range = (length, at, offset = 0) => ({
    length, at: i => at(offset + i),
    slice: (start, end = length) => range(end - start, at, offset + start)
  });
  const concat = parts => {
    const ends = []; let length = 0;
    for (const part of parts) { length += part.length; ends.push(length); }
    return range(length, i => {
      let lo = 0, hi = ends.length;
      while (lo < hi) { const mid = (lo + hi) >>> 1; if (ends[mid] <= i) lo = mid + 1; else hi = mid; }
      return parts[lo]?.at(i - (lo ? ends[lo - 1] : 0));
    });
  };
  const removed = [], patches = [], htmlStack = [];
  const normalized = source.includes("\r") ? source.replace(/\r\n?/g, (m, at) => {
    if (m.length === 2) removed.push(at - removed.length);
    return "\n";
  }) : source;
  const positions = range(normalized.length, i => {
    let lo = 0, hi = removed.length;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (removed[mid] < i) lo = mid + 1; else hi = mid; }
    return i + lo;
  });
  const patch = (map, replacement, inTable) => {
    if (!map.length || replacement == null) return;
    const start = map.at(0), end = map.at(map.length - 1) + 1;
    if (replacement === source.slice(start, end)) return;
    if (inTable) replacement = replacement.replace(/(\\*)\|/g, (whole, slashes) => slashes.length % 2 ? whole : "\\" + whole);
    patches.push({ start, end, replacement, removed: dropImageLinks && !inTable && replacement === "" });
  };
  const rawHtml = (token, map, inTable, imageLink) => {
    // Locate tags without reserializing their enclosing HTML block: closing a
    // partial <div> here would change the Markdown blocks that follow it. DOM
    // parsing of each image is inert and handles quoting/entities for us.
    const tag = /<!--[\s\S]*?(?:-->|$)|<(\/?)([a-z][a-z0-9:-]*)\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi;
    let m, previous;
    while ((m = tag.exec(token.raw))) {
      const before = previous;
      previous = m;
      if (!m[2]) continue;
      const name = m[2].toLowerCase();
      if (/^(?:script|style|textarea)$/.test(htmlStack.at(-1) || "")) {
        if (m[1] && htmlStack.at(-1) === name) htmlStack.pop();
        continue;
      }
      if (/^(?:pre|code|script|style|textarea)$/.test(name)) {
        if (m[1]) { if (htmlStack.at(-1) === name) htmlStack.pop(); }
        else if (!/\/\s*>$/.test(m[0])) htmlStack.push(name);
        continue;
      }
      if (htmlStack.length || name !== "img" || m[1]) continue;
      const host = _pbpConvertScratchDiv();
      host.innerHTML = m[0];
      const img = host.querySelector("img");
      if (!img) continue;
      const own = map.slice(m.index, m.index + m[0].length);
      const raw = source.slice(own.at(0), own.at(own.length - 1) + 1);
      const src = img.getAttribute("src") || "", alt = img.getAttribute("alt") || "";
      if (plainAlt) {
        patch(imageLink && raw === token.raw ? imageLink : own, alt, false);
        continue;
      }
      const altText = () => token.block ? _pbpRawBlockOneLine(_xmlEscape(alt)) : _pbpImageAltMarkdown(alt);
      const replacement = transform({
        raw, src,
        alt: altText,
        replace: (next, embed, baseUrl) => {
          if (next == null) return altText();
          const copy = img.cloneNode(false);
          if (next !== src) copy.setAttribute("src", next);
          // Responsive candidates must never override an exported canonical
          // src. Without src, preserve srcset as the image's only source.
          if (next && copy.hasAttribute("srcset") && (embed || baseUrl)) copy.removeAttribute("srcset");
          if (copy.outerHTML === img.outerHTML) return raw;
          return token.block ? _pbpRawBlockOneLine(copy.outerHTML) : _pbpImageHtml(copy.outerHTML);
        }
      });
      let range = imageLink && replacement === "" && raw === token.raw ? imageLink : own;
      // Raw reading views and aligned paragraphs contain HTML links rather
      // than Markdown links. Drop only an otherwise empty enclosing anchor.
      if (dropImageLinks && replacement === "" && !before?.[1] && before?.[2]?.toLowerCase() === "a" &&
          !token.raw.slice(before.index + before[0].length, m.index).trim()) {
        const closing = /^\s*<\/a\s*>/i.exec(token.raw.slice(tag.lastIndex));
        if (closing) range = map.slice(before.index, tag.lastIndex + closing[0].length);
      }
      patch(range, replacement, inTable);
    }
  };
  const containerMap = (raw, text, map) => {
    const rawLines = raw.split("\n"), lines = text.split("\n"), child = [];
    if (lines.length > rawLines.length) return null;
    let offset = 0;
    for (let i = 0; i < lines.length; i++) {
      let line = rawLines[i], lineMap = map.slice(offset, offset + line.length);
      let start = line.lastIndexOf(lines[i]);
      // marked expands tabs in blockquote/list prefixes (and leading list
      // continuation whitespace) by CommonMark 4-column tab stops before
      // stripping container markers. Map each expanded space back to its tab.
      if (start < 0 && /^(?: {0,3}(?:[*+-]|\d{1,9}[.)])(?:[ \t]+\[[ xX]\])?| {0,3}>)?[ \t]*\t/.test(line)) {
        const prefix = line.match(/^(?: {0,3}(?:[*+-]|\d{1,9}[.)])(?:[ \t]+\[[ xX]\])?| {0,3}>)?[ \t]*/)[0];
        let expanded = ""; const expandedMap = [];
        for (let j = 0; j < prefix.length; j++) {
          const count = prefix[j] === "\t" ? 4 - expanded.length % 4 : 1;
          expanded += prefix[j] === "\t" ? " ".repeat(count) : prefix[j];
          for (let k = 0; k < count; k++) expandedMap.push(lineMap.at(j));
        }
        line = expanded + line.slice(prefix.length);
        lineMap = concat([expandedMap, lineMap.slice(prefix.length)]);
        start = line.lastIndexOf(lines[i]);
      }
      // marked turns a lazy Setext underline inside a blockquote (`---`) into
      // `    ---` so it cannot re-lex as a Setext heading; keep its byte map
      // valid so images elsewhere in the same blockquote still resolve.
      if (start < 0 && lines[i].startsWith("    ") && /^ {0,3}(?:=+|-+)[ \t]*$/.test(line)) {
        const tail = lines[i].slice(4), tailStart = line.lastIndexOf(tail);
        if (tailStart >= 0) {
          const anchor = lineMap.at(tailStart);
          child.push(concat([[anchor, anchor, anchor, anchor], lineMap.slice(tailStart, tailStart + tail.length)]));
          if (i < lines.length - 1) child.push(map.slice(offset + rawLines[i].length, offset + rawLines[i].length + 1));
          offset += rawLines[i].length + 1;
          continue;
        }
      }
      if (start < 0) return null;
      child.push(lineMap.slice(start, start + lines[i].length));
      if (i < lines.length - 1) child.push(map.slice(offset + rawLines[i].length, offset + rawLines[i].length + 1));
      offset += rawLines[i].length + 1;
    }
    return concat(child);
  };
  const notes = normalized.includes("[^") && /^ {0,3}\[\^[^\s[\]]+\]:/m.test(normalized)
    ? _pbpLexFootnotes(normalized) : null;
  const walk = (tokens, input, map, inTable = false, imageLink = null) => {
    let cursor = 0;
    for (const token of tokens || []) {
      if (!token.raw) continue;
      const start = input.indexOf(token.raw, cursor);
      if (start < 0) continue; // unknown normalization: leave source intact
      cursor = start + token.raw.length;
      const own = map.slice(start, cursor);
      if (token.type === "html") rawHtml(token, own, inTable, imageLink);
      else if (token.type === "image" && !htmlStack.length) {
        const text = marked.Parser.parseInline(_pbpFlattenMarks(token.tokens || []), { renderer: new marked.TextRenderer() });
        const src = _pbpImageDecode(token.href);
        const replacement = transform({
          raw: source.slice(own.at(0), own.at(own.length - 1) + 1), src,
          alt: () => _pbpImageAltMarkdown(_pbpImageDecode(text)),
          replace: (next) => next == null ? _pbpImageAltMarkdown(_pbpImageDecode(text))
            : next === src ? source.slice(own.at(0), own.at(own.length - 1) + 1) : _pbpImageMarkdown(token, next)
        });
        patch(imageLink && replacement === "" ? imageLink : own, replacement, inTable);
      } else if ((dropImageLinks || plainAlt) && token.type === "link" &&
          token.tokens?.filter(t => t.raw.trim()).length === 1 &&
          token.tokens.some(t => t.type === "image" || t.type === "html")) {
        // Removing a paired picture must not leave an empty link. Links
        // with any other content keep their label and their destination.
        walk(token.tokens, token.raw, own, inTable, own);
      } else if (token.type === "code" || token.type === "codespan" || token.type === "escape") continue;
      else if (token.type === "pbpFootnoteDef" && !notes?.citations.has(token.key)) {
        // Match the fallback renderer: indented lines here can be code.
        walk(marked.lexer(token.raw), token.raw, own, inTable);
      } else if (token.type === "pbpFootnoteDef" || ((token.type === "blockquote" || token.type === "list_item") && token.tokens)) {
        const child = containerMap(token.raw, token.text, own);
        if (child) walk(token.tokens || notes?.citations.get(token.key)?.tokens, token.text, child, inTable);
      } else if (token.type === "table") {
        const lines = token.raw.split("\n");
        let offset = 0;
        for (let i = 0; i < lines.length; i++) {
          const cells = i === 0 ? token.header : i > 1 ? token.rows[i - 2] : null;
          if (cells) {
            let cellAt = 0, at = 0; const parts = [];
            const line = lines[i].replace(/\\\|/g, (m, j) => {
              parts.push(own.slice(offset + at, offset + j), own.slice(offset + j + 1, offset + j + 2));
              at = j + 2;
              return "|";
            });
            parts.push(own.slice(offset + at, offset + lines[i].length));
            const lineMap = concat(parts);
            for (const cell of cells) {
              const at = line.indexOf(cell.text, cellAt);
              if (at < 0) break;
              walk(cell.tokens, cell.text, lineMap.slice(at, at + cell.text.length), true);
              cellAt = at + cell.text.length;
            }
          }
          offset += lines[i].length + 1;
        }
      } else if (token.tokens) walk(token.tokens, token.raw, own, inTable);
      else if (token.items) walk(token.items, token.raw, own, inTable);
    }
  };
  walk(notes?.tokens || marked.lexer(normalized), normalized, positions);
  let out = "", at = 0, previousRemoved = false;
  for (const p of patches.sort((a, b) => a.start - b.start)) {
    if (p.start < at) continue;
    const gap = source.slice(at, p.start);
    // Only fold separators bounded by two removed picture units.
    if (!previousRemoved || !p.removed || !/^[ \t|·•/-]*$/.test(gap)) out += gap;
    out += p.replacement;
    previousRemoved = p.removed;
    at = p.end;
  }
  return out + source.slice(at);
}

// ── Export transform ②: image policy ──
// policy: "keep" (absolutize relative src via new URL(src, baseUrl)) |
//         "alt"  (![alt](src) -> alt text; drop image when alt empty) |
//         "strip" (remove all images)
function applyImagePolicy(md, opts) {
  opts = opts || {};
  const policy = opts.policy || "keep";
  const baseUrl = opts.baseUrl || "";
  return pbpMapExportImages(md, image => {
    if (policy === "strip") return "";
    if (policy === "alt") return image.alt();
    return image.replace(pbpExportImageUrl(image.src, baseUrl), false, baseUrl);
  }, { dropImageLinks: policy !== "keep" });
}

// Fenced-code line tracker shared by buildToc and the LaTeX normalizer's
// passes (G6b-06). CommonMark: an opener is 3+ backticks or 3+ tildes (a
// backtick opener's info string may not contain a backtick); only a line of
// the SAME character, at least as long as the opener, followed by nothing
// but spaces, closes it. The preformattedCode rule lengthens its fence to
// ```` when the code holds a ``` line, and a ``` block may hold ~~~ lines,
// so toggling on any ```/~~~ line flipped state inside such blocks.
// Indentation stays lenient (any leading whitespace), as before, so fences
// nested in list items still count. Returns a function: call it on each line
// in order; true means the line is an opener, a closer or fenced content.
function _pbpFenceTracker() {
  let open = null;
  return (line) => {
    if (open) {
      const close = line.match(/^\s*(`{3,}|~{3,})[ \t]*$/);
      if (close && close[1][0] === open.ch && close[1].length >= open.len) open = null;
      return true;
    }
    const m = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (!m || (m[1][0] === "`" && m[2].indexOf("`") !== -1)) return false;
    open = { ch: m[1][0], len: m[1].length };
    return true;
  };
}

// ── Export transform ③: table of contents ──
// Walks Marked's heading tokens (both ATX and Setext, skipping code blocks),
// falling back to ATX line scanning only when Marked is absent.
// Slugs reuse P1 slugify() (GitHub-style, CJK preserved). De-dupes slugs with -1, -2…
// Returns { tocMarkdown, headings:[{level,text,slug}] }.
function buildToc(md, opts) {
  opts = opts || {};
  const minLevel = opts.minLevel || 2;
  const maxLevel = opts.maxLevel || 4;
  // The rich reading view is one raw block. Use its actual targets and
  // plain labels, then include any trailing Markdown (video description).
  const headings = (opts.viewHeadings || []).filter(h => !h.nested && h.level >= minLevel && h.level <= maxLevel)
    .map(({ level, text, slug }) => ({
      level, text, slug: encodeURIComponent(slug).replace(/\(/g, "%28").replace(/\)/g, "%29"),
      _label: _pbpImageAltMarkdown(text)
    }));
  const seen = _pbpHeadingNamespace(opts.viewHeadings);
  if (opts.reserveTocHeading) seen.contents = 0;
  if (typeof marked !== "undefined" && typeof marked.lexer === "function") {
    _configureMarked();
    const walkHeadings = (tokens, topLevel) => {
      for (const token of tokens || []) {
        if (!token) continue;
        if (token.type === "heading") {
          // Count EVERY rendered heading into `seen` in pre-order (including
          // out-of-range levels, Setext headings, and blockquote/list headings)
          // so top-level TOC anchors always match renderer.heading's `_headingSeen`.
          const slug = _pbpUniqueHeadingSlug(slugify(token.text), seen);
          if (topLevel && token.depth >= minLevel && token.depth <= maxLevel) {
            const text = String(token.text || "").replace(/\s*\n\s*/g, " ").trim();
            const plain = token.tokens
              ? marked.Parser.parseInline(_pbpFlattenMarks(token.tokens), { renderer: new marked.TextRenderer() }).replace(/\s*\n\s*/g, " ").trim()
              : text;
            const hasNestedLinkOrTag = Array.isArray(token.tokens) && token.tokens.some(t => t && (t.type === "link" || t.type === "html"));
            const label = (hasNestedLinkOrTag ? (plain || text) : text).replace(/([[\]<>])/g, "\\$1");
            headings.push({ level: token.depth, text, slug, _label: label });
          }
        } else if (token.type === "blockquote" && token.tokens) {
          walkHeadings(token.tokens, false);
        } else if (token.type === "list" && token.items) {
          for (const item of token.items) if (item && item.tokens) walkHeadings(item.tokens, false);
        }
      }
    };
    walkHeadings(marked.lexer(md || ""), true);
  } else {
    const lines = (md || "").split("\n");
    const inFence = _pbpFenceTracker();
    for (const line of lines) {
      if (inFence(line)) continue;
      const m = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
      if (!m) continue;
      const level = m[1].length;
      const text = m[2].trim();
      const slug = _pbpUniqueHeadingSlug(slugify(text), seen);
      if (level < minLevel || level > maxLevel) continue;
      headings.push({ level, text, slug, _label: text.replace(/([[\]<>])/g, "\\$1") });
    }
  }
  if (!headings.length) return { tocMarkdown: "", headings };
  const body = headings.map(h => {
    const indent = "  ".repeat(h.level - minLevel);
    const label = h._label || h.text;
    delete h._label;
    if (h.slug) return indent + "- [" + label + "](#" + h.slug + ")";
    const plainItem = /^[-+*_>#`~]/.test(label)
      ? "\\" + label
      : label.replace(/^(\d+)([.)])/, "$1\\$2");
    return indent + "- " + plainItem;
  }).join("\n");
  const title = opts.viewHeadings ? "<h2>Contents</h2>\n\n" : "## Contents\n";
  return { tocMarkdown: title + body, headings };
}

// ── Export transform ④: reading stats ──
// CJK-aware: Latin counted by whitespace words, CJK by character.
// minutes = ceil(words/200 + cjkChars/350); 0 for empty input.
function readingStats(md) {
  const plain = markdownToPlainText(md || "");
  // CJK ranges: CJK Unified + Ext-A, Hiragana/Katakana, Hangul, full-width forms
  const cjkRe = /[぀-ヿ㐀-䶿一-鿿豈-﫿가-힯]/g;
  const cjkMatches = plain.match(cjkRe);
  const cjkChars = cjkMatches ? cjkMatches.length : 0;
  // Strip CJK before tokenizing Latin so CJK runs don't inflate word count
  const latinPart = plain.replace(cjkRe, " ").trim();
  const words = latinPart ? latinPart.split(/\s+/).filter(Boolean).length : 0;
  const minutes = (words === 0 && cjkChars === 0) ? 0 : Math.ceil(words / 200 + cjkChars / 350);
  return { words, cjkChars, minutes };
}

function readingProgressPercent(scrollY, viewportHeight, scrollHeight) {
  const total = Math.max(0, Number(scrollHeight || 0) - Number(viewportHeight || 0));
  if (total <= 0) return 100;
  const y = Math.min(Math.max(Number(scrollY || 0), 0), total);
  return Math.round((y / total) * 100);
}

// ── Export orchestrator ──
// opts: { frontmatter:bool, imagePolicy:"keep"|"alt"|"strip", includeToc:bool,
//         highlights:Array|null, highlightsInline:bool (default true) }
// Order: imagePolicy → (highlights inline mark) → (TOC prepend) → (highlights section
// append) → (frontmatter prepend). baseUrl = meta.url.
// highlights (H2, md-highlight.js): absent/empty -> byte-identical to the pre-H2 output
// (regression guard, spec sec.5/9). highlightsInline:false lets composeStyledHtml's own
// internal call opt OUT of the "==...==" inline mark (marked does render ==x== as
// <mark>, but styled HTML keeps user highlights in the aggregation section only, on
// purpose) while the plain .md export path (default true) gets both. Both pbpHlInlineMark/pbpHlComposeSection calls are typeof-guarded:
// popup.html loads this file WITHOUT md-highlight.js and never passes opts.highlights,
// but a guard costs nothing and removes a latent ReferenceError for any future caller.
function composeExport(canonicalMd, meta, opts) {
  meta = meta || {};
  opts = opts || {};
  let body = applyImagePolicy(canonicalMd || "", {
    policy: opts.imagePolicy || "keep",
    baseUrl: meta.url || ""
  });
  // rawMath: only Markdown TEXT exits pass it (copy/download .md, Send-to).
  // HTML and EPUB re-parse this output with marked and need the escape layer.
  // Only the article body: highlight notes and Ask answers are written as-is.
  if (opts.rawMath && opts.math) body = pbpMarkdownMathAsTex(body);
  const hlItems = Array.isArray(opts.highlights) ? opts.highlights : null;
  if (hlItems && hlItems.length && opts.highlightsInline !== false && typeof pbpHlInlineMark === "function") {
    body = pbpHlInlineMark(body, hlItems, opts.hlView); // H5 (spec 1.6): filter marks by the exported view
  }
  if (opts.includeToc) {
    const { tocMarkdown } = buildToc(body, { minLevel: 2, maxLevel: 4, reserveTocHeading: !opts.viewHeadings, viewHeadings: opts.viewHeadings });
    if (tocMarkdown) body = tocMarkdown + "\n\n" + body;
  }
  if (hlItems && hlItems.length && typeof pbpHlComposeSection === "function") {
    body = body + "\n\n" + pbpHlComposeSection(hlItems);
  }
  if (opts.ask && typeof pbpAskExportMarkdown === "function") {
    const namespace = pbpAskExportNamespace(opts.ask, body);
    const ask = pbpAskExportMarkdown(opts.ask, { citationStyle: opts.askCitationStyle, namespace });
    if (ask) body += (body ? "\n\n" : "") + ask;
  }
  if (opts.frontmatter) {
    body = applyFrontmatter(body, meta, {});
  }
  return body;
}

// ── Shared download helpers (used by popup + preview) ──
// safeFilename: blacklist filesystem-hostile chars (/ \ ? % * : | " < > # +
// control chars) -> "_"; all other Unicode (kana, hangul, cyrillic, accented
// latin, ...) passes through untouched; cap at 80 code points; empty -> "untitled".
// (Moved/unified from md-preview.js. Was a script whitelist until B3 -- that
// collapsed ja/ko/ru/de titles into underscore strings.)
// Covers DOS/Win32 reserved device names (CON, PRN, AUX, NUL, CONIN$, CONOUT$,
// COM1-9 / COM¹²³, LPT1-9 / LPT¹²³), including legacy Windows 10 stem parsing where
// ASCII spaces before the first "." ("NUL .txt") still resolve to the device.
const _PBP_WIN32_RESERVED_RE = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9\u00b9\u00b2\u00b3])(?:[ ]*(?:\.|$))/i;
function _pbpTruncateFilename(str, maxChars, maxBytes) {
  const enc = new TextEncoder();
  let out = "", count = 0, used = 0;
  for (const ch of Array.from(str)) {
    if (count >= maxChars) break;
    const b = enc.encode(ch).length;
    if (used + b > maxBytes) break;
    out += ch;
    count++;
    used += b;
  }
  return out;
}

/**
 * @param {string} [title]
 * @returns {string}
 */
function safeFilename(title) {
  let cleaned = String(title || "")
    .replace(/[\\/?%*:|"<>#\x00-\x1F\x7F]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "_");
  cleaned = _pbpTruncateFilename(cleaned, 80, 240).replace(/[\s.]+$/g, "");
  if (!cleaned) return "untitled";
  if (_PBP_WIN32_RESERVED_RE.test(cleaned)) {
    cleaned = _pbpTruncateFilename("_" + cleaned, 80, 240).replace(/[\s.]+$/g, "");
  }
  return cleaned || "untitled";
}

// downloadFile: Blob + transient <a download>. Click-time only (no boot cost).
function downloadFile(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}

// ── Standalone styled HTML export (Download .html) ──
// Curated, print-friendly reader stylesheet for the exported document. Scoped to
// .export-doc so it never collides with hljs token rules. Light + dark.
// Dark branch follows md-preview.css's A "warm-neutral" palette (docs/superpowers/
// 2026-07-13-dark-palette-research-codex.md) -- was the same blue-leaning Slate hex
// family as the old md-preview.css tokens, now mapped 1:1 by role (--x-bd/--x-bdl had
// no exact prior match in the token table; mapped to --border/--border-light). Light
// branch untouched.
// --x-pre-bg: split out from --x-surface (dark-review H2a/M4) so the code-block
// container can sit a step darker than panel-level surfaces, same relationship
// as md-preview.css's --pre-bg vs --surface (see D8-7 comment there).
// @media print reset: this file has no light-dark()/color-scheme mechanism (it
// targets an offline, standalone .html opened outside this extension), so unlike
// md-preview.css's single `color-scheme: light !important` switch, printing here
// must explicitly re-pin every --x-* var back to its light value -- the print
// block is a plain (unconditional) @media print, so its :root wins the cascade
// over the dark-media :root at equal specificity by source order, whether or not
// the viewer's OS is in dark mode. The re-pin can't reach the injected hljsCss
// though (composeStyledHtml appends the dark vendor sheet inside its own
// @media (prefers-color-scheme:dark), which still matches when printing on a
// dark-mode OS and paints literal token hexes, not --x-* vars) -- so the print
// block also flattens pre/code/span to near-black text on transparent, same
// trade as md-preview.css's H2b print rule: no syntax color on paper, but
// guaranteed legibility.
// .hljs-section dark override: same root cause as md-preview.css's M4 fix --
// hljs-github-dark's own .hljs-section (#1f6feb) only clears 3.94:1 on this
// palette's --x-pre-bg (#161513); `.export-doc pre .hljs-section` (3 classes)
// outranks the vendor sheet's bare `.hljs-section` (1 class) regardless of which
// <style> block ends up first in the exported document.
const PBP_EXPORT_PAIR_CSS = `
:root [data-pbp-source]{margin-bottom:0;break-after:avoid}
:root :is(h1,h2)[data-pbp-source]{border-bottom:none;padding-bottom:0}
:root [data-pbp-source] :is(li,p,ol,ul,blockquote,table):last-child:not([data-pbp-source] :not(:last-child) *){margin-bottom:0}
:root [data-pbp-translation]{display:block;margin:.35em 0 1em;line-height:1.65;font-size:.95em;break-before:avoid}
:root [data-pbp-translation]>:first-child{margin-top:0}
:root p.pb-image-run+[data-pbp-translation]>p:only-child:not([align]){text-align:center}
:root [data-pbp-translation] :is(li,p,table):first-child:not([data-pbp-translation] :not(:first-child) *){margin-top:0}
:root [data-pbp-translation]>:last-child{margin-bottom:0}
:root [data-pbp-subtitle]{font-weight:600;font-size:1.1em;break-after:avoid}
:root figcaption [data-pbp-translation]{font-size:1em;margin-bottom:0}
:root [data-pbp-caption]{font-style:normal;font-size:.9em}
`;
const READER_CSS = `
:root{--x-fg:#1a202c;--x-mut:#5a6473;--x-bd:#e2e8f0;--x-bdl:#eef2f7;--x-link:#2563eb;--x-code-bg:#f1f5f9;--x-code-fg:#334155;--x-bq-bd:#2563eb;--x-bq-bg:#f0f9ff;--x-bq-fg:#334155;--x-stripe:#f8fafc;--x-surface:#fff;--x-bg:#fff;--x-pre-bg:#fff}
@media (prefers-color-scheme:dark){:root{--x-fg:#CECDC3;--x-mut:#A6A49F;--x-bd:#403E3C;--x-bdl:#343331;--x-link:#6095C5;--x-code-bg:#282726;--x-code-fg:#C8C6BC;--x-bq-bd:#6095C5;--x-bq-bg:#242321;--x-bq-fg:#C8C6BC;--x-stripe:#22211F;--x-surface:#282726;--x-bg:#1C1B1A;--x-pre-bg:#161513}.export-doc pre .hljs-section{color:#6cb6ff}}
*{box-sizing:border-box}
html,body{margin:0;background:var(--x-bg)}
.export-doc{max-width:760px;margin:0 auto;padding:48px 24px 96px;color:var(--x-fg);line-height:1.75;font-size:16px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Inter,Roboto,"Helvetica Neue","PingFang SC","Microsoft YaHei","Noto Sans CJK SC",sans-serif;-webkit-font-smoothing:antialiased;text-autospace:normal;text-spacing-trim:trim-start}
.export-doc :is(pre,code,kbd,samp){text-autospace:no-autospace;text-spacing-trim:space-all;font-variant-ligatures:none}
.export-doc header{margin-bottom:32px;padding-bottom:16px;border-bottom:1px solid var(--x-bd)}
.export-doc .doc-title{margin:0 0 6px;font-size:2em;font-weight:700;line-height:1.25}
.export-doc .doc-meta{margin:0;color:var(--x-mut);font-size:.85em;word-break:break-word}
.export-doc .doc-meta a{color:var(--x-mut)}
.export-doc h1,.export-doc h2,.export-doc h3,.export-doc h4{font-weight:650;line-height:1.3;margin:1.6em 0 .5em}
.export-doc h1{font-size:1.9em}.export-doc h2{font-size:1.5em;padding-bottom:.3em;border-bottom:1px solid var(--x-bdl)}.export-doc h3{font-size:1.25em}.export-doc h4{font-size:1.05em;color:var(--x-mut)}
.export-doc p{margin:1em 0}
.export-doc a{color:var(--x-link);text-decoration:underline;text-underline-offset:2px}
.export-doc code{font-family:"SFMono-Regular","Cascadia Code",Consolas,"PingFang SC","Microsoft YaHei",monospace;background:var(--x-code-bg);color:var(--x-code-fg);padding:2px 7px;border-radius:4px;font-size:.875em}
.export-doc pre{background:var(--x-pre-bg);border:1px solid var(--x-bd);padding:20px 24px;border-radius:8px;overflow-x:auto;margin:1.5em 0;line-height:1.55;direction:ltr;text-align:left}
.export-doc pre code{background:none;padding:0;border-radius:0;font-size:13px}
.export-doc blockquote{border-inline-start:3px solid var(--x-bq-bd);background:var(--x-bq-bg);color:var(--x-bq-fg);padding:12px 20px;margin:1.5em 0;border-start-end-radius:6px;border-end-end-radius:6px}
.export-doc blockquote p{margin:.4em 0}
.export-doc :is(blockquote,blockquote>div:first-child)>p:first-child>strong:first-child{color:var(--x-bq-bd)}
.export-doc blockquote blockquote{position:relative;background:transparent;border-inline-start:1px solid rgba(128,128,128,.4);padding-block:4px;padding-inline:16px 0;margin:.4em 0;border-radius:0}
.export-doc :is(blockquote blockquote,blockquote blockquote>div:first-child)>p:first-child{position:relative}
.export-doc :is(blockquote blockquote,blockquote blockquote>div:first-child)>p:first-child::before{content:"";position:absolute;inset-inline-start:-16px;top:50%;width:14px;height:1px;background:rgba(128,128,128,.4);transform:translateY(-50%)}
.export-doc img{max-width:100%;border-radius:8px;margin:1.5em 0;border:1px solid var(--x-bd)}
.export-doc img:not(.pb-inline-image),.export-doc img[width],.export-doc img:not([height]){height:auto}
.export-doc img.pb-inline-image{margin:0;border:0;border-radius:0;vertical-align:middle}
.export-doc p.pb-image-run{text-align:center}
.export-doc figure{margin:1.5em 0;text-align:center}
.export-doc figure img{display:block;margin:0 auto}
.export-doc figcaption{margin-top:.5em;line-height:1.45;font-size:.875em;color:var(--x-mut)}
.export-doc ul,.export-doc ol{margin:1em 0;padding-inline-start:1.75em}
.export-doc li{margin:.35em 0}
.export-doc .pb-table-wrap{margin:1.5em 0;overflow-x:auto}
.export-doc .pb-table-wrap>table{margin:0}
@media screen{
.export-doc .pb-table-field{white-space:nowrap}
.export-doc .pb-table-text{min-inline-size:min(10em,40vw)}
.export-doc td:not(.pbp-infobox td):has(>:is(h1,h2,h3,h4,h5,h6):first-child,>:is(strong,b):first-child+br){min-inline-size:min(8em,36vw)}
.export-doc .katex:not(.katex-display,.katex-display > .katex){display:inline-grid;max-inline-size:100%;white-space:nowrap;overflow-x:auto;overflow-y:hidden;padding:.4em .2em;margin:-.4em -.2em}
}
.export-doc .katex.katex-display{display:block;text-align:center;margin:1em 0}
.export-doc table:not(.pb-table-wrap>table,.pbp-infobox){display:block;width:max-content;max-width:100%;overflow-x:auto}
.export-doc td:has(>:is(h1,h2,h3,h4,h5,h6):first-child,>:is(strong,b):first-child+br){vertical-align:top}
.export-doc td>:is(h1,h2,h3,h4,h5,h6):first-child{margin-top:0}
.export-doc table{border-collapse:collapse;width:100%;margin:1.5em 0;font-size:.9375em;border:1px solid var(--x-bd);border-radius:8px;overflow:hidden}
.export-doc th,.export-doc td{padding:10px 16px;border-bottom:1px solid var(--x-bdl);overflow-wrap:anywhere}.export-doc :is(th,td):not([align]){text-align:start}
.export-doc table :is(td,th) img{margin:.25em 0;vertical-align:middle}
.export-doc table.pbp-infobox{display:table;width:100%;max-width:min(28em,100%);box-sizing:border-box;margin:1.25em 0 1.5em;font-size:.875em}
.export-doc table.pbp-infobox>caption,.export-doc table.pbp-infobox>:is(thead,tbody,tfoot)>tr>th[colspan],.export-doc table.pbp-infobox>tr>th[colspan]{text-align:center;background:var(--x-code-bg);color:var(--x-fg);font-weight:650;padding:.55em .9em}
.export-doc table.pbp-infobox>caption{border:1px solid var(--x-bd);border-bottom:none;border-radius:8px 8px 0 0;overflow-wrap:anywhere}
.export-doc table.pbp-infobox>:is(thead,tbody,tfoot)>tr>:is(th,td),.export-doc table.pbp-infobox>tr>:is(th,td){max-width:0;overflow-x:auto;overflow-wrap:anywhere}
.export-doc table.pbp-infobox>:is(thead,tbody,tfoot)>tr>:is(td,th)>pre,.export-doc table.pbp-infobox>tr>:is(td,th)>pre{max-width:100%;overflow-x:auto;box-sizing:border-box}
.export-doc table.pbp-infobox>:is(thead,tbody,tfoot)>tr>td[colspan],.export-doc table.pbp-infobox>tr>td[colspan]{text-align:center;padding:.65em .9em;color:var(--x-mut)}
.export-doc table.pbp-infobox>:is(thead,tbody,tfoot)>tr>td[colspan] img,.export-doc table.pbp-infobox>tr>td[colspan] img{display:block;margin:0 auto .4em}
.export-doc table.pbp-infobox>:is(thead,tbody,tfoot)>tr>td[colspan] img:last-child,.export-doc table.pbp-infobox>tr>td[colspan] img:last-child{margin-bottom:0}
.export-doc table.pbp-infobox>:is(thead,tbody,tfoot)>tr>th:not([colspan]),.export-doc table.pbp-infobox>tr>th:not([colspan]){width:34%;vertical-align:top;padding:.5em .85em}
.export-doc table.pbp-infobox>:is(thead,tbody,tfoot)>tr>td:not([colspan]),.export-doc table.pbp-infobox>tr>td:not([colspan]){vertical-align:top;padding:.5em .85em}
.export-doc table.pbp-infobox>:is(thead,tbody,tfoot)>tr>:is(td,th)>:is(p,ul,ol),.export-doc table.pbp-infobox>tr>:is(td,th)>:is(p,ul,ol){margin:0}
.export-doc table.pbp-infobox>:is(thead,tbody,tfoot)>tr>:is(td,th)>p+p,.export-doc table.pbp-infobox>tr>:is(td,th)>p+p{margin-top:.35em}
.export-doc thead{background:var(--x-code-bg)}
.export-doc tbody tr:nth-child(even){background:var(--x-stripe)}
.export-doc figure.pb-mermaid{margin:1.5em 0;text-align:center;background:#fff;border:1px solid var(--x-bd);border-radius:8px;padding:8px}
.export-doc figure.pb-mermaid img{border:none;margin:0}
.export-doc .katex,.export-doc .katex-display{direction:ltr;unicode-bidi:isolate}
.export-doc .katex-display{overflow-x:auto;overflow-y:hidden}
.export-doc .pbp-gallery{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:12px;margin:1.5em 0}
.export-doc .pbp-gallery figure{margin:0;text-align:center}
.export-doc .pbp-gallery img{margin:0;border-radius:6px}
.export-doc .pbp-gallery figcaption{margin-top:.4em;font-size:.85em;color:var(--x-mut)}
.export-doc hr{border:none;border-top:1px solid var(--x-bd);margin:2.5em 0}
${PBP_EXPORT_PAIR_CSS}
.export-doc [data-pbp-translation]{color:var(--x-mut)}
@media print{
.export-doc pre,.export-doc pre code,.export-doc pre code.hljs{overflow:visible;white-space:pre-wrap;overflow-wrap:anywhere}
.export-doc pre{padding:.75em}
.export-doc :is(h1,h2,h3,h4,h5,h6){break-after:avoid}
.export-doc :is(figure,tr){break-inside:avoid}
.export-doc :is(th,td){padding:.4em .25em}
.export-doc .katex[data-pbp-tex]{display:inline-grid;grid-template-columns:minmax(0,1fr);max-inline-size:calc(100% - 1em);overflow:auto hidden;white-space:normal;container-type:scroll-state}
.export-doc .katex-display>.katex[data-pbp-tex],.export-doc .katex.katex-display[data-pbp-tex]{display:grid;max-inline-size:100%}
.export-doc :is(th,td) .katex[data-pbp-tex]{min-inline-size:min(2.5em,7vw);max-inline-size:100%}
@container scroll-state(scrollable:inline){
.export-doc .katex[data-pbp-tex]>:is(.katex-html,math){visibility:hidden;block-size:0}
.export-doc .katex[data-pbp-tex]::after{content:attr(data-pbp-tex);white-space:pre-wrap;overflow-wrap:anywhere;text-align:start;font:11pt/1.45 monospace}
}
}
@media print{:root{--x-fg:#1a202c;--x-mut:#5a6473;--x-bd:#e2e8f0;--x-bdl:#eef2f7;--x-link:#2563eb;--x-code-bg:#f1f5f9;--x-code-fg:#334155;--x-bq-bd:#2563eb;--x-bq-bg:#f0f9ff;--x-bq-fg:#334155;--x-stripe:#f8fafc;--x-surface:#fff;--x-bg:#fff;--x-pre-bg:#fff}html,body{background:#fff}.export-doc{max-width:100%;padding:0}.export-doc pre,.export-doc pre code,.export-doc pre span{color:#1f2328 !important;background:transparent !important}}
`;

// HTML-escape for text contexts (title, header fields).
function _xmlEscape(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// ---- LaTeX normalization (pre-KaTeX repair of scraped TeX) --------------
// Scraped math pages carry TeX shapes KaTeX shows as raw source or errors on:
// bare display environments with no $$ wrapper, $$$-run delimiter damage,
// MathJax-only commands (\bbox, \tag), star environments inside $-delimited
// segments, and font-size commands. Repair INPUT damage only: valid math must
// pass byte-identical, the whole pass is idempotent, and fenced/inline code is
// never rewritten. Callers gate on the math flag so non-math pages never enter.

const _PBP_TEX_WRAP_ENVS = ["align", "align*", "aligned", "alignat", "alignat*", "eqnarray", "eqnarray*", "equation", "equation*", "gather", "gather*", "gathered", "multline", "multline*", "cases", "dcases", "split", "CD"];
const _PBP_TEX_ENV_MAP = { "align": "aligned", "align*": "aligned", "eqnarray": "aligned", "eqnarray*": "aligned", "gather": "gathered", "gather*": "gathered", "multline": "gathered", "multline*": "gathered", "equation*": "equation", "alignat*": "alignat" };
// \\{1,2} (not a bare \\) on both removal patterns below: TeX arriving from
// the mathml turndown rule has its backslashes DOUBLED (_pbpTexForMarkdown,
// so marked's CommonMark escaping hands the original single backslash back
// out) by the time this normalizer runs (md-preview.js wires pbpLatexNormalize
// AFTER htmlToMarkdown). Matching only a single backslash here would strip
// "\\Huge"/"\\tag{...}" but leave the sibling backslash behind as a stray
// literal character in the rendered formula -- match the whole run instead.
const _PBP_TEX_SIZE_CMDS = /\\{1,2}(?:Huge|huge|LARGE|Large|large|normalsize|small|footnotesize|scriptsize|tiny)\b\s*/g;

// Strip \cmd[opt]{arg} keeping arg, with real brace matching (\bbox nests).
function _pbpTexStripBraceCmd(s, cmd) {
  const marker = "\\" + cmd;
  let idx = s.indexOf(marker);
  while (idx !== -1) {
    // A preceding sibling backslash means this command's own backslash was
    // doubled by _pbpTexForMarkdown (mathml rule's markdown-escape layer) --
    // fold it into the strip so no orphan "\" is left in the output (see
    // _PBP_TEX_SIZE_CMDS comment above for why doubling reaches this point).
    let start = idx;
    if (start > 0 && s[start - 1] === "\\") start--;
    let i = idx + marker.length;
    // optional [..] argument; "\[" is the mathml rule's markdown-escaped form
    if (s[i] === "[" || (s[i] === "\\" && s[i + 1] === "[")) {
      const close = s.indexOf("]", i);
      if (close === -1) break;
      i = close + 1;
    }
    if (s[i] !== "{") { idx = s.indexOf(marker, idx + marker.length); continue; }
    let depth = 0, j = i;
    for (; j < s.length; j++) {
      if (s[j] === "{") depth++;
      else if (s[j] === "}") { depth--; if (depth === 0) break; }
    }
    if (depth !== 0) break;                  // unbalanced: leave untouched
    s = s.slice(0, start) + s.slice(i + 1, j) + s.slice(j + 1);
    idx = s.indexOf(marker);
  }
  return s;
}

// Content-level repairs applied INSIDE a $$..$$ or $..$ segment: map star/legacy
// env names to the aliases KaTeX ships (\aligned etc.), drop \bbox (MathJax-only,
// keep its nested-brace content), drop \tag{...}, drop font-size commands.
function _pbpTexFixMathContent(content) {
  // (\\?\*): the mathml rule escapes "*" for markdown ("align\*"), see
  // _pbpTexForMarkdown; the mapped names carry no star, so no escape is lost.
  let out = content.replace(/\\(begin|end)\{([a-zA-Z]+)(\\?\*)?\}/g, (m, be, name, star) => {
    const env = name + (star ? "*" : "");
    return _PBP_TEX_ENV_MAP[env] ? "\\" + be + "{" + _PBP_TEX_ENV_MAP[env] + "}" : m;
  });
  out = _pbpTexStripBraceCmd(out, "bbox");
  // \\{1,2}: see _PBP_TEX_SIZE_CMDS comment -- doubled input must have the
  // WHOLE backslash run consumed, or a sibling backslash is left orphaned.
  out = out.replace(/\\{1,2}tag(?:\\?\*)?\{[^{}]*\}\s*/g, "");
  out = out.replace(_PBP_TEX_SIZE_CMDS, "");
  return out;
}

function _pbpTexFixDollarRuns(line) {
  return line.replace(/\${3,}/g, "$$$$"); // "$$$$" in a replacement string emits "$$"
}

// Wrap TOP-LEVEL bare display environments in $$. Line-oriented: a wrap
// candidate is a line whose trimmed text STARTS with \begin{env} (env in the
// wrap set) while we are not inside a fence or a $$ block. The block runs to
// the line containing the matching \end at depth 0 (same-name nesting tracked).
function _pbpTexWrapBareEnvs(md) {
  const lines = md.split("\n");
  const out = [];
  const inFence = _pbpFenceTracker();
  let inDollars = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (inFence(line)) { out.push(line); continue; }
    const dd = (line.match(/\$\$/g) || []).length;
    if (inDollars) { if (dd % 2 === 1) inDollars = false; out.push(line); continue; }
    const m = line.match(/^\s*\\begin\{([a-zA-Z*]+)\}/);
    if (!m || _PBP_TEX_WRAP_ENVS.indexOf(m[1]) === -1) {
      if (dd % 2 === 1) inDollars = true;
      out.push(line);
      continue;
    }
    // collect until matching \end{same} at depth 0
    const env = m[1];
    const beginRe = new RegExp("\\\\begin\\{" + env.replace("*", "\\*") + "\\}", "g");
    const endRe = new RegExp("\\\\end\\{" + env.replace("*", "\\*") + "\\}", "g");
    const block = [];
    let depth = 0, closed = false;
    for (let j = i; j < lines.length; j++) {
      const l = lines[j];
      depth += (l.match(beginRe) || []).length;
      depth -= (l.match(endRe) || []).length;
      block.push(l);
      if (depth === 0) { i = j; closed = true; break; }
    }
    if (!closed) { out.push(line); continue; }  // no \end: leave as-is
    out.push("$$");
    out.push.apply(out, block);
    out.push("$$");
  }
  return out.join("\n");
}

// Apply _pbpTexFixMathContent to the CONTENT of $$..$$ then $..$ segments,
// fence-aware: fenced runs are copied through untouched and never buffered
// into a transformable chunk (a fence can straddle many lines, so this walks
// the whole line list rather than regexing per line like the two passes above).
function _pbpTexTransformSegments(md) {
  const lines = md.split("\n");
  const out = [];
  const inFence = _pbpFenceTracker();
  let buf = [];
  const flush = () => {
    if (!buf.length) return;
    let chunk = buf.join("\n");
    chunk = chunk.replace(/\$\$([\s\S]+?)\$\$/g, (m, c) => "$$" + _pbpTexFixMathContent(c) + "$$");
    chunk = chunk.replace(/(^|[^$\\])\$(?!\$)([^$\n]+)\$(?!\$)/g, (m, pre, c) => pre + "$" + _pbpTexFixMathContent(c) + "$");
    out.push(chunk);
    buf = [];
  };
  for (const line of lines) {
    if (inFence(line)) { flush(); out.push(line); continue; }
    buf.push(line);
  }
  flush();
  return out.join("\n");
}

// THE sole code-span masker, run FIRST in pbpLatexNormalize, before any other
// transform. A valid CommonMark inline code span can straddle a line break
// ("`a\nb`" is ONE span, not a stray backtick on each of two lines), so
// masking must see the FENCE-EXTERNAL text as one continuous stream, not
// line-by-line -- a per-line masker can false-pair the closing backtick of one
// span with the opening backtick of the NEXT span when both land on the same
// connecting line (e.g. "one `a\nb` two `c\nd` three"), corrupting everything
// between them. Buffering each fence-external run and running ONE global,
// non-greedy backtick-run regex over it in document order avoids that: matches
// are found left-to-right against the real (already-masked-nothing) text, so
// "`a\nb`" and "`c\nd`" pair correctly as two independent spans, single-line
// spans are just the same regex finding both backticks on one line. Every
// match (single- or multi-line) appends to the SAME shared stash, so the
// whole document restores in one final pass with no re-scanning of
// already-masked output (re-scanning masked text was the earlier bug: a
// second masking pass over text containing stash tokens could itself match
// across a token and swallow it into a new, never-restored entry). Fenced
// runs are skipped entirely -- never buffered, never masked. Pathological
// residual, accepted not fixed: a multi-line span whose content contains a
// line that itself looks like a ``` fence marker will still get split there
// by this function's own fence tracking (real ``` fences don't occur inside
// real inline code spans in the scraped-math-page input this function
// repairs, so this is not worth the added complexity to close).
function _pbpTexMaskMultilineSpans(md, stash) {
  const lines = md.split("\n");
  const out = [];
  const inFence = _pbpFenceTracker();
  let buf = [];
  const flush = () => {
    if (!buf.length) return;
    const chunk = buf.join("\n").replace(/<pre\b[^>]*>[\s\S]*?<\/pre>|<code\b[^>]*>[\s\S]*?<\/code>|(`+)[\s\S]*?\1/gi, (m) => {
      stash.push(m);
      return "\x00T" + (stash.length - 1) + "\x00";
    });
    out.push(chunk);
    buf = [];
  };
  for (const line of lines) {
    if (inFence(line)) { flush(); out.push(line); continue; }
    buf.push(line);
  }
  flush();
  return out.join("\n");
}

// pbpLatexNormalize: the one public entry (Task 2 wires it in ahead of KaTeX
// auto-render, gated on the math flag). Inline code spans (`...`) must stay
// shielded through ALL of wrap + dollar-run fix + segment transform -- a
// `\begin{x}` sample inside a code span must never trip the bare-env wrap or
// get its TeX rewritten. Order is: mask (the ONE unified pass, see
// _pbpTexMaskMultilineSpans above) FIRST, so every later pass only ever sees
// already-masked text and never has to reason about code spans itself; THEN
// fence-tracked dollar-run repair (line-oriented, since the fix itself only
// needs same-line context); THEN wrap; THEN segment; THEN restore the stash
// once at the very end. The stash markers ("\x00T<n>\x00") contain no $, \,
// or backtick themselves, so they are inert against every regex the later
// passes use, and are never re-scanned by a second masking pass.
function _pbpHasExplicitBracketMathSignal(body) {
  const inner = String(body || "").trim();
  if (!inner || /https?:\/\//i.test(inner)) return false;
  if (/\\[A-Za-z]+|[{}_^=<>≤≥≠≈±×÷∈∑∫∞→↦]/.test(inner)) return true;
  if (/(?:[A-Za-z0-9)\]])\s*[+*/]\s*(?:[A-Za-z0-9(\\]|\d)/.test(inner)) return true;
  if (/(?:[A-Za-z0-9)\]])\s+-\s+(?:[A-Za-z0-9(\\]|\d)/.test(inner)) return true;
  if (/\)[ \t]*-[ \t]*\(?|\)?[ \t]*-[ \t]*\(/.test(inner)) return true;
  if (/\n/.test(body) && /^\s*[-+(]?\d+(?:\.\d+)?(?:\s*[-+*/]\s*[-+(]?\d+(?:\.\d+)?)+[\s)]*$/m.test(inner)) return true;
  return false;
}

function _pbpColWidth(str) {
  let col = 0;
  for (let i = 0; i < str.length; i++) {
    col += str[i] === "\t" ? (4 - (col % 4)) : 1;
  }
  return col;
}

function _pbpIndentedCodeLineTracker() {
  let prevBqDepth = 0;
  let prevBlank = true;
  let inIndentedCode = false;
  let listStack = [];
  return (line) => {
    let rest = line;
    let bqDepth = 0;
    while (true) {
      const mBq = /^[ \t]{0,3}> ?/.exec(rest);
      if (!mBq) break;
      bqDepth++;
      rest = rest.slice(mBq[0].length);
    }
    if (bqDepth !== prevBqDepth) {
      prevBqDepth = bqDepth;
      prevBlank = true;
      inIndentedCode = false;
      listStack = [];
    }
    const isBlank = !rest.trim();
    const leadMatch = /^[ \t]*/.exec(rest);
    const leadCols = _pbpColWidth(leadMatch ? leadMatch[0] : "");
    let listIndent = listStack.length ? listStack[listStack.length - 1] : 0;
    if (inIndentedCode) {
      if (isBlank || leadCols >= listIndent + 4) {
        prevBlank = isBlank;
        return true;
      }
      inIndentedCode = false;
    }
    while (!isBlank && listStack.length && leadCols < listStack[listStack.length - 1]) {
      listStack.pop();
    }
    listIndent = listStack.length ? listStack[listStack.length - 1] : 0;
    if (!isBlank && prevBlank && leadCols >= listIndent + 4) {
      inIndentedCode = true;
      prevBlank = false;
      return true;
    }
    if (!isBlank) {
      const mList = /^([ \t]*(?:[-+*]|\d{1,9}[.)]))([ \t]+)/.exec(rest);
      if (mList && leadCols < listIndent + 4) {
        const markerCols = _pbpColWidth(mList[1]);
        const afterCols = _pbpColWidth(mList[1] + mList[2]) - markerCols;
        listStack.push(markerCols + (afterCols >= 5 ? 1 : afterCols));
      }
    }
    prevBlank = isBlank;
    return false;
  };
}

// Isolate a numeric price only if it could pair with another price or
// the start of a formula. Leave the last dollar alone (e.g. "$x$2") and
// allow whitespace before the closing delimiter, as in "$2 + 3 $.".
// A price may precede a range, a unit or a closing bracket. A later opener
// can follow CJK prose or a soft wrap. Require an opening context: the
// closing sign in "$1 - \frac{1}{e}$-approximation" is not a new opener.
const _PBP_PRICE_DOLLAR = /(?<![\\$])\$(?=\d+(?:[kKmMbB]\b)?(?=[\s.,;:!?，。；：！？)\]}）”’"'/%–—]|-(?=[\s$]))[^$]*(?:(?<=[-/–—])\$\d|(?<=[\s([{“‘,;:\u3000-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef])\$[\w\\$({+\-]))/g;

function _pbpTexPrepareDelimiters(md, stash) {
  const brackets = md.includes("\\(") || md.includes("\\[");
  const dollars = md.includes("$") && /[*_~<]|\\%/.test(md);
  if (!brackets && !dollars) return md;
  const lines = md.split("\n");
  const out = [];
  const inFence = _pbpFenceTracker();
  const isIndentedCodeLine = _pbpIndentedCodeLineTracker();
  const htmlBlockStartRe = /^\s*<\/?(?:table|thead|tbody|tfoot|tr|td|th|div|figure|figcaption|blockquote|ul|ol|li|dl|dt|dd|pre|p|section|article|aside|details|summary|header|footer|nav|main|h[1-6])\b/i;
  let buf = [], bufInHtml = false, inHtml = false;
  const mask = (part) => {
    stash.push(part);
    return "\x00T" + (stash.length - 1) + "\x00";
  };
  const flush = (escapeMd) => {
    if (!buf.length) return;
    let chunk = buf.join("\n");
    if (escapeMd) {
      // Shield ONLY the URL destination token (never [label] or "title", which
      // may already hold \x00T<n>\x00 code-span markers).
      chunk = chunk.replace(/(?<!\\)\]\(([ \t]*)(<(?:[^>\r\n\\]|\\.)*>|(?:[^()\s\\]|\\.|(\([^()\n]*\)))+)((?:[ \t]+(?:"[^"]*"|'[^']*'))?[ \t]*\))/g,
        (m, sp, urlPart, _inner, tail) => "](" + sp + mask(urlPart) + tail);
      chunk = chunk.replace(/(^|\n)([ \t]{0,3}\[[^\]\r\n]+\]:[ \t]*)(\S+)/g,
        (m, pre, head, urlPart) => pre + head + mask(urlPart));
      chunk = chunk.replace(/<(?:https?:\/\/|mailto:)[^>\s]+>/gi, mask);
      // Attribute values, including quoted '>', are not Markdown prose.
      chunk = chunk.replace(/<[a-z][\w:-]*\s(?:"[^"]*"|'[^']*'|[^<>"'])*>/gi,
        tag => tag.includes("$") ? mask(tag) : tag);
      chunk = chunk.replace(_PBP_PRICE_DOLLAR, mask);
      const pairedSubscripts = chunk.indexOf("_") !== chunk.lastIndexOf("_");
      // Markdown emphasis splits a formula across DOM nodes before KaTeX
      // sees it. Protect native dollar math in the same prose runs as \(...\).
      // Raw HTML, code and destinations do not undergo inline unescaping.
      if (dollars) chunk = chunk.replace(/(?<![\\$])\$\$([\s\S]+?)\$\$|(?<![\\$])\$(?!\$)((?:\\[^\n]|[^\\$\n])+)\$(?!\$)/g,
        (all, block, inline) => {
          const body = block ?? inline;
          // Even one underscore can pair with emphasis in a later formula.
          if (body.includes("\x00") || !(/[*~<]|\\%/.test(body) || (pairedSubscripts && body.includes("_")))) return all;
          const delim = block === undefined ? "$" : "$$";
          return delim + _pbpEscapeTexMdEmphasis(body) + delim;
        });
    }

    chunk = chunk.replace(/(?<!\\)\\\[((?:(?!\\\[|\\\]).)+)\\\](?!\()/gs, (m, body) => {
      if (!_pbpHasExplicitBracketMathSignal(body)) return m;
      const clean = escapeMd ? _pbpEscapeTexMdEmphasis(body) : body;
      return /\n/.test(clean) ? ("$$\n" + clean.replace(/^\n+|\n+$/g, "") + "\n$$") : ("$$" + clean.trim() + "$$");
    });
    chunk = chunk.replace(/(?<!\\)\\\(((?:(?!\\\(|\\\))[^\r\n])+)\\\)(?!\()/g, (m, body) => {
      const inner = body.trim();
      if (!inner || /https?:\/\//i.test(inner) || !/[A-Za-z0-9\\^_{}=<>+\-*/]/.test(inner)) return m;
      return "$" + (escapeMd ? _pbpEscapeTexMdEmphasis(inner) : inner) + "$";
    });
    out.push(chunk);
    buf = [];
  };
  for (const line of lines) {
    const blank = !line.trim();
    if (inFence(line.replace(/^(?:[ \t]{0,3}> ?)+/, ""))) {
      flush(!bufInHtml);
      inHtml = false;
      bufInHtml = false;
      out.push(line);
      continue;
    }
    if (inHtml) {
      if (blank) {
        flush(false);
        inHtml = false;
        bufInHtml = false;
        out.push(line);
      } else {
        buf.push(line);
      }
      continue;
    }
    if (isIndentedCodeLine(line)) {
      flush(!bufInHtml);
      bufInHtml = false;
      out.push(line);
      continue;
    }
    if (htmlBlockStartRe.test(line)) {
      flush(!bufInHtml);
      inHtml = true;
      bufInHtml = true;
      buf.push(line);
      continue;
    }
    buf.push(line);
  }
  flush(!bufInHtml);
  return out.join("\n");
}

function _pbpEscapeTexMdEmphasis(s) {
  // Markdown consumes one escape. TeX still needs \% for a visible percent.
  return String(s).replace(/\\\\|\\[_*~<%]|([_*~<])/g, (m, bare) => bare || m === "\\%" ? "\\" + m : m);
}

// KaTeX pairs successive dollars even in "$5 to $10. Let $x=2$". Isolate
// just the price signs in the rendered tree; keep source and copies literal.
function pbpRenderMath(root, output = "htmlAndMathml", { printable = true } = {}) {
  if (/\$\d/.test(root.textContent)) {
    const doc = root.ownerDocument;
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const prices = [];
    for (let node; (node = walker.nextNode());) {
      if (!node.data.includes("$")) continue;
      const parts = node.data.split(_PBP_PRICE_DOLLAR);
      if (parts.length > 1 && !node.parentElement.closest("pre, code, .katex")) prices.push({ node, parts });
    }
    for (const { node, parts } of prices) {
      const fragment = doc.createDocumentFragment();
      fragment.append(parts[0]);
      for (const part of parts.slice(1)) {
        const sign = doc.createElement("span");
        sign.textContent = "$";
        fragment.append(sign, part);
      }
      node.replaceWith(fragment);
    }
  }
  renderMathInElement(root, {
    delimiters: [{ left: "$$", right: "$$", display: true }, { left: "$", right: "$", display: false }],
    throwOnError: false, output
  });
  // Native MathML has no outer display wrapper. Mark its block formulas
  // for both standalone HTML without the stylesheet and EPUB.
  if (output === "mathml") {
    for (const math of root.querySelectorAll('.katex > math[display="block"]')) math.parentElement.classList.add("katex-display");
  }
  // A data attribute carries no extra text nodes for search, selection
  // or speech. Only an equation still overflowing on paper uses it.
  if (printable) {
    for (const el of root.querySelectorAll(".katex")) {
      const tex = el.querySelector('annotation[encoding="application/x-tex"]')?.textContent;
      if (tex) el.dataset.pbpTex = tex;
    }
  }
}

function pbpLatexNormalize(md) {
  if (md == null) return "";
  md = String(md);
  if (md.indexOf("\\") === -1 && md.indexOf("$") === -1) return md;
  const stash = [];
  const masked = _pbpTexPrepareDelimiters(_pbpTexMaskMultilineSpans(md, stash), stash);
  const fixed = [];
  const inFence = _pbpFenceTracker();
  for (const line of masked.split("\n")) {
    if (inFence(line)) { fixed.push(line); continue; }
    fixed.push(_pbpTexFixDollarRuns(line));
  }
  const wrapped = _pbpTexWrapBareEnvs(fixed.join("\n"));
  let res = _pbpTexTransformSegments(wrapped);
  for (let pass = 0; pass < 3 && /\x00T\d+\x00/.test(res); pass++) {
    res = res.replace(/\x00T(\d+)\x00/g, (mm, k) => stash[+k] !== undefined ? stash[+k] : mm);
  }
  return res;
}

// pbpMarkdownMathAsTex: reader markdown -> Markdown for external renderers.
// Inside $$..$$ and $..$ (the delimiters KaTeX uses in the reader) apply
// CommonMark's backslash unescape, the same step marked performs before KaTeX
// sees the text, so the export carries the TeX the reader renders: the mathml
// rule's doubled backslashes and "\*" "\_" layer, and turndown's "\_" in
// page-text $..$, both go. Fenced code, inline code spans and raw HTML blocks
// (marked never unescapes inside them; table math there is already raw) keep
// their bytes. The code-span scan honours "\`", as CommonMark does, because
// the mathml rule escapes a backtick in TeX that way.
function _pbpMathTextUnescapeChunk(chunk) {
  const stash = [];
  const parts = [];
  const re = /\\[\s\S]|`+/g;
  let last = 0, m;
  while ((m = re.exec(chunk))) {
    if (m[0][0] === "\\") continue;
    const n = m[0].length;
    const close = new RegExp("(?<!`)`{" + n + "}(?!`)", "g");
    close.lastIndex = m.index + n;
    const c = close.exec(chunk);
    if (!c) continue;
    parts.push(chunk.slice(last, m.index));
    stash.push(chunk.slice(m.index, c.index + n));
    parts.push("\x00C" + (stash.length - 1) + "\x00");
    last = re.lastIndex = c.index + n;
  }
  parts.push(chunk.slice(last));
  const unescape = (s, keepPipe) => keepPipe
    ? s.replace(/(\\\\\\\\)(?=\\\|)|(\\\\\\\|)|\\([!-\/:-@\[-`{-~])/g, (_m, quadBeforePipe, triplePipe, ch, off, str) => {
      if (quadBeforePipe) return "\\\\ ";
      if (triplePipe) return /[A-Za-z]/.test(str[off + triplePipe.length] || "") ? "\\Vert " : "\\Vert";
      return ch === "|" ? "\\|" : ch;
    })
    : s.replace(/\\([!-\/:-@\[-`{-~])/g, "$1");
  return parts.join("")
    // An unpaired price must not consume the opening of the next formula.
    .replace(_PBP_PRICE_DOLLAR, sign => "\x00C" + (stash.push(sign) - 1) + "\x00")
    .replace(/\$\$([\s\S]+?)\$\$|(?<![$\\])\$(?!\$)([^$\n]+)\$(?!\$)/g,
      (all, block, inline, off, full) => {
        if (block !== undefined && /\n/.test(block)) return "$$" + unescape(block, false) + "$$";
        const ls = full.lastIndexOf("\n", off) + 1;
        const le = full.indexOf("\n", off);
        const line = full.slice(ls, le < 0 ? full.length : le);
        const stripped = line
          .replace(/\$\$[^$\n]+\$\$/g, "")
          .replace(/(?<![$\\])\$(?!\$)[^$\n]+\$(?!\$)/g, "");
        const keepPipe = /(?<!\\)(?:\\\\)*\|/.test(stripped);
        return block !== undefined ? ("$$" + unescape(block, keepPipe) + "$$") : ("$" + unescape(inline, keepPipe) + "$");
      })
    .replace(/\x00C(\d+)\x00/g, (all, k) => stash[+k] !== undefined ? stash[+k] : all);
}

function pbpMarkdownMathAsTex(md) {
  if (md == null) return "";
  md = String(md);
  if (md.indexOf("\\") === -1 || md.indexOf("$") === -1) return md;
  const out = [];
  const inFence = _pbpFenceTracker();
  let buf = [], inHtml = false, prevBlank = true;
  const flush = () => {
    if (buf.length) out.push(_pbpMathTextUnescapeChunk(buf.join("\n")));
    buf = [];
  };
  for (const line of md.split("\n")) {
    const blank = !line.trim();
    if (inFence(line)) { flush(); out.push(line); prevBlank = false; continue; }
    // An HTML block starts at a tag after a blank line and runs to the next
    // blank line (CommonMark types 6/7, the shape _pbpRawBlockOneLine emits).
    if (inHtml && !blank) { out.push(line); continue; }
    inHtml = false;
    if (prevBlank && /^\s*<\/?[A-Za-z][A-Za-z0-9-]*(?:[\s/>]|$)/.test(line)) {
      flush(); out.push(line); inHtml = true; prevBlank = false; continue;
    }
    buf.push(line);
    prevBlank = blank;
  }
  flush();
  return out.join("\n");
}

// Scratch document for the "parse an HTML string, poke at it, read a string
// back" passes below. Same rule the three sites above already follow and the
// same one site-rules.js's inertDoc() states: a div created from the LIVE
// document fetches every <img> it holds even while orphaned, because the
// image-loading algorithm only suspends for a node document that is not fully
// active. composeStyledHtml re-parses the WHOLE article up to three times
// (hljs, KaTeX, mermaid), so on the live document one Copy HTML / Download
// .html click fired a fresh eager request for every remote image in the piece
// -- eager, unlike the preview's own loading="lazy" copies -- and threw every
// byte away. createHTMLDocument() has no browsing context, so nothing loads.
// Cross-document is safe for all three passes: hljs only reads textContent and
// writes innerHTML, KaTeX's nodes are adopted on insertion, and
// pbpMermaidApplyCached already builds from root.ownerDocument.
let _pbpConvertScratchDoc = null;
function _pbpConvertScratchDiv() {
  if (!_pbpConvertScratchDoc) _pbpConvertScratchDoc = document.implementation.createHTMLDocument("");
  return _pbpConvertScratchDoc.createElement("div");
}

// Wire paired #fn:<id> <-> #fnref:<id> anchors on detached export DOMs
// (standalone .html and .epub) where md-reader.js's live popover does not run.
// When opts.xmlSafeColon is true (EPUB XHTML NCName IDs), rewrites both hrefs
// and target IDs to colon-free `pbp-fn-<slug>` / `pbp-fnref-<slug>`.
function pbpWireExportFootnoteIds(host, opts) {
  if (!host || !host.querySelectorAll) return;
  const xmlSafe = !!(opts && opts.xmlSafeColon);
  const notes = new Map();
  host.querySelectorAll('a[href^="#fn"]').forEach((a) => {
    const h = a.getAttribute("href") || "";
    const mR = /^#fn:(.+)$/.exec(h);
    const mB = /^#fnref:(.+)$/.exec(h);
    const id = mR?.[1] || mB?.[1].replace(/-\d+$/, "");
    if (!id) return;
    if (!notes.has(id)) notes.set(id, { refs: [], backs: [] });
    const note = notes.get(id);
    (mR ? note.refs : note.backs).push(a);
  });
  if (!notes.size) return;

  const occupied = new Set(Array.from(host.querySelectorAll("[id]"), (el) => el.id).filter(Boolean));
  const uniqueId = (base) => {
    let cand = base;
    while (occupied.has(cand)) cand += "-x";
    occupied.add(cand);
    return cand;
  };
  function wire(id, refs, backs) {
    if (!refs.length || !backs.length) return;
    const slug = id.replace(/[^A-Za-z0-9_-]/g, "-") || "n";
    const defId = (!xmlSafe && /^[A-Za-z0-9_.:-]+$/.test(id) && !occupied.has("fn:" + id))
      ? uniqueId("fn:" + id)
      : uniqueId("pbp-fn-" + slug);
    const refId = (!xmlSafe && /^[A-Za-z0-9_.:-]+$/.test(id) && !occupied.has("fnref:" + id))
      ? uniqueId("fnref:" + id)
      : uniqueId("pbp-fnref-" + slug);
    for (const a of refs) a.setAttribute("href", "#" + defId);
    for (const a of backs) a.setAttribute("href", "#" + refId);
    refs.find(a => !a.hasAttribute("id"))?.setAttribute("id", refId);
    const items = backs.map(a => a.closest("li") || a.parentElement);
    items.find(el => el && el !== host && !el.hasAttribute("id"))?.setAttribute("id", defId);
  }
  // Two complete language pairs need independent return paths. Otherwise
  // share the available note, including when only the citation is translated.
  const translated = a => !!a.closest("[data-pbp-translation]");
  for (const [id, { refs, backs }] of notes) {
    const trRefs = refs.filter(translated), trBacks = backs.filter(translated);
    if (trRefs.length && trBacks.length && trRefs.length < refs.length && trBacks.length < backs.length) {
      wire(id, refs.filter(a => !translated(a)), backs.filter(a => !translated(a)));
      wire(id + "-tr", trRefs, trBacks);
    } else {
      wire(id, refs, backs);
    }
  }
}

// composeStyledHtml: canonical markdown -> a complete self-contained HTML doc.
// Honors imagePolicy + includeToc via composeExport; frontmatter is rendered as a
// VISIBLE header (never YAML). renderMarkdown + highlightCodeBlocks run on a
// detached node (needs a DOM — preview/test page, not the popup). The caller
// passes opts.hljsCss (fetched from the vendored theme) so this stays chrome-free.
// meta: {title,url,date,tags,source,description?,notes?,author?,published?,clipped?,site?,image?,words?}
// opts: { frontmatter, imagePolicy, includeToc, hljsCss, math, katexCss, highlights }
function composeStyledHtml(canonicalMd, meta, opts) {
  // Math pages: repair scraped TeX before parsing (idempotent — md-preview may
  // hand over already-normalized markdown; non-math callers never enter).
  if (opts && opts.math && typeof pbpLatexNormalize === "function") canonicalMd = pbpLatexNormalize(canonicalMd);
  meta = meta || {};
  opts = opts || {};
  // highlightsInline:false -- styled HTML gets ONLY the aggregation section (spec
  // sec.5): marked renders ==x== as <mark>, but the HTML path leaves the reader's
  // inline "==...==" highlights out of the body on purpose.
  const bodyMd = composeExport(canonicalMd || "", meta, {
    frontmatter: false,
    imagePolicy: opts.imagePolicy || "keep",
    includeToc: !!opts.includeToc,
    viewHeadings: opts.viewHeadings,
    highlights: Array.isArray(opts.highlights) ? opts.highlights : null,
    highlightsInline: false
  });
  let article = renderMarkdown(bodyMd, opts.viewHeadings);
  if (opts.ask && typeof pbpAskExportHtml === "function") article += pbpAskExportHtml(opts.ask, { occupied: article });
  if (typeof document !== "undefined" && typeof hljs !== "undefined") {
    const tmp = _pbpConvertScratchDiv();
    tmp.innerHTML = article;
    highlightCodeBlocks(tmp);
    article = tmp.innerHTML;
  }
  // Math (audit E3 gap): mirrors the hljs pass above — a second detached-node
  // render so Download .html / Copy HTML match the live preview's KaTeX
  // rendering instead of leaving raw $...$/$$...$$ TeX source in the export.
  // Same delimiters as md-preview.js's live renderMathInElement call. Caller
  // only sets opts.math for math-bearing pages (info.math); if KaTeX isn't
  // loaded on the caller's page (load failure, or a page — e.g. this file's
  // own test harness — that never vendors it), renderMathInElement is simply
  // undefined and the $...$ source passes through untouched (degrade, not throw).
  if (opts.math && typeof document !== "undefined" && typeof renderMathInElement === "function") {
    const tmp = _pbpConvertScratchDiv();
    tmp.innerHTML = article;
    try {
      // A missing stylesheet would expose both copies of each formula.
      pbpRenderMath(tmp, opts.katexCss ? "htmlAndMathml" : "mathml");
      article = tmp.innerHTML;
    } catch (_) { /* swallow-ok: math rendering or stylesheet load failure leaves raw TeX readable */  /* leave $...$ source untouched on failure */ }
  }
  // B1: substitute mermaid fences already rendered on the preview page with
  // their cached light-theme data-URI figures. typeof-guarded — the popup
  // and the test harness never load md-mermaid.js and keep the fence.
  if (typeof pbpMermaidApplyCached === "function") {
    const tmp = _pbpConvertScratchDiv();
    tmp.innerHTML = article;
    try { pbpMermaidApplyCached(tmp); article = tmp.innerHTML; } catch (_) { /* swallow-ok: Mermaid render or retheme failure keeps existing fence or prior SVG */  /* fence stays */ }
  }
  if (typeof document !== "undefined" && /#fn:|<(?:table|img)\b/.test(article)) {
    const tmp = _pbpConvertScratchDiv();
    tmp.innerHTML = article;
    pbpPrepareExportLayout(tmp, opts.imageSizes);
    pbpWireExportFootnoteIds(tmp, { xmlSafeColon: false });
    article = tmp.innerHTML;
  }
  let header = "";
  if (opts.frontmatter) {
    const parts = [];
    if (meta.title && opts.viewHeadings?.[0]?.sourceTitle !== String(meta.title).trim()) {
      parts.push('<h1 class="doc-title">' + _xmlEscape(meta.title) + "</h1>");
    }
    const sub = [];
    if (meta.url) {
      const safeUrl = /^https?:\/\//i.test(meta.url) ? meta.url : "";
      if (safeUrl) sub.push('<a href="' + _xmlEscape(safeUrl) + '" rel="noopener noreferrer">' + _xmlEscape(safeUrl) + "</a>");
      else sub.push("<span>" + _xmlEscape(meta.url) + "</span>");
    }
    if (meta.date) sub.push("<span>" + _xmlEscape(meta.date) + "</span>");
    if (Array.isArray(meta.tags) && meta.tags.length) sub.push("<span>" + meta.tags.map(_xmlEscape).join(", ") + "</span>");
    if (sub.length) parts.push('<p class="doc-meta">' + sub.join(" &middot; ") + "</p>");
    // X4: a SECOND .doc-meta line for extended metadata (author/site/published),
    // reusing the same class (zero new CSS). Rendered only when at least one of
    // the three is present; published here is meta.published (already normalized
    // at meta-build time, or the raw unparseable string -- either way just text).
    const sub2 = [];
    if (meta.author) sub2.push("<span>" + _xmlEscape(meta.author) + "</span>");
    if (meta.site) sub2.push("<span>" + _xmlEscape(meta.site) + "</span>");
    if (meta.published) sub2.push("<span>" + _xmlEscape(meta.published) + "</span>");
    if (sub2.length) parts.push('<p class="doc-meta">' + sub2.join(" &middot; ") + "</p>");
    if (parts.length) header = '<header class="doc-header">' + parts.join("") + "</header>\n";
  }
  // UX-i2: emit the article's detected language (and dir for RTL scripts) instead
  // of a hardcoded lang="en", so the standalone export matches the live preview's
  // #rendered-view lang/dir. detectArticleLang lives on the preview page (md-preview.js);
  // typeof-guarded so the file:// test harness (loads md-convert.js alone) degrades to "en".
  const rawLang = String((opts && opts.lang) || (meta && meta.lang) || "").trim().replace(/_/g, "-");
  const validExplicit = /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i.test(rawLang) ? rawLang : "";
  const detected = typeof detectArticleLang === "function" ? detectArticleLang(canonicalMd || "") : "";
  const lang = (validExplicit && validExplicit.toLowerCase() !== "und")
    ? validExplicit
    : (detected || validExplicit || "en");
  const rtl = (opts && opts.dir === "rtl") || (meta && meta.dir === "rtl")
    || /^(?:ar|he|fa|ur|ps|ckb|ku|sd|ug|yi)(?:-|$)/i.test(lang);
  const dir = rtl ? ' dir="rtl"' : "";
  return '<!DOCTYPE html>\n<html lang="' + lang + '"' + dir + '>\n<head>\n<meta charset="UTF-8">\n' +
    '<meta name="viewport" content="width=device-width, initial-scale=1.0">\n' +
    "<title>" + _xmlEscape(meta.title || "Document") + "</title>\n<style>\n" +
    READER_CSS + (opts.hljsCss || "") + (opts.katexCss || "") + "\n</style>\n</head>\n<body>\n" +
    '<main class="export-doc">\n' + header + article + "\n</main>\n</body>\n</html>\n";
}

// ── Obsidian export: build a core obsidian://new URI ──
// clipboard=true → Obsidian reads the note body from the system clipboard (keeps
// the URI short → no length limit, mirrors the official Obsidian Web Clipper);
// otherwise the body rides in &content. vault/folder optional (empty vault =
// current vault; empty folder = vault root). Pure string assembly — no chrome/DOM.
function _pbpWellFormedUriPart(v) {
  const s = String(v == null ? "" : v);
  return typeof s.toWellFormed === "function"
    ? s.toWellFormed()
    : s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
}

/**
 * @param {{
 *   action?: "new" | "daily" | string,
 *   name?: string,
 *   folder?: string,
 *   vault?: string,
 *   clipboard?: boolean,
 *   append?: boolean,
 *   content?: string,
 * }} [opts]
 * @returns {string}
 */
function buildObsidianUri(opts) {
  opts = opts || {};
  const action = opts.action === "daily" ? "daily" : "new";
  const name = _pbpWellFormedUriPart(opts.name || "Untitled");
  const folder = _pbpWellFormedUriPart(opts.folder || "").replace(/^\/+|\/+$/g, "");
  const path = (folder ? folder + "/" : "") + name;
  const params = [];
  if (action === "new") params.push("file=" + encodeURIComponent(path));
  let u = "obsidian://" + action + (params.length ? "?" + params.join("&") : "");
  const addParam = (p) => { u += (u.indexOf("?") === -1 ? "?" : "&") + p; };
  if (opts.vault) addParam("vault=" + encodeURIComponent(_pbpWellFormedUriPart(opts.vault)));
  if (opts.clipboard) addParam("clipboard");
  if (opts.append) addParam("append");
  if (opts.content) addParam("content=" + encodeURIComponent(_pbpWellFormedUriPart(opts.content)));
  return u;
}
