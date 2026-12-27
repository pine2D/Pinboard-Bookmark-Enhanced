// ============================================================
// Pinboard Bookmark Enhanced — Site-specific extraction rules
// ============================================================
// Injected (with vendor/defuddle.js) into the active tab's ISOLATED world by
// popup.js extractLocalMarkdown(). Runs BEFORE Defuddle: a matching rule returns
// clean { contentHtml, title } that reuses the existing Turndown path; no match
// (or empty content) → caller falls back to Defuddle. A recognized status
// with unverified identity returns an explicit error; generic extraction
// must not silently substitute a different post.
//
// Self-contained: no imports, DOM-only. Exposes globals SITE_RULES / matchRule /
// applySiteRule so the injected inline func (page context) can call them.
// Adding a site = push one { id, match, extract }. Keep selectors here so markup
// drift is localized; per-rule smoke tests live in tests/md-convert-tests.html.

(function () {
  "use strict";

  // Edit-time constants (no settings UI). Tests may override via window.__PBP_<NAME>
  // hooks read at use-site by cfg().
  var V2EX_MAX_DEPTH = 4;
  var SO_DISC_MAX_DEPTH = 6;   // StackOverflow Discussions threads (deeper than V2EX)
  var SO_COMMENTS_PER_POST = 5;
  var SO_COMMENTS_GLOBAL = 60;
  var HN_MAX_DEPTH = 8;          // Hacker News threads nest deep; flatten beyond this level
  var HN_COMMENTS_GLOBAL = 200;  // cap total comments extracted from one HN item page
  function cfg(name, def) {
    var gg = (typeof window !== "undefined") ? window : (typeof self !== "undefined" ? self : null);
    return (gg && gg["__PBP_" + name] != null) ? gg["__PBP_" + name] : def;
  }

  // ---- lazy image normalization (background.js / popup.js extractors) ---
  // Generic (non-site-specific) lazy-image src promotion. Unlike fixLazyImages()
  // below (Zhihu-only, invoked from inside a site-rule's extract()), this runs on
  // the OUTPUT of either extraction path: a detached div holding a site-rule's
  // contentHtml, or a cloneNode(true) Document right before Defuddle.parse(). It
  // therefore must accept both an Element and a Document as rootEl, and it must
  // NEVER be pointed at the live page DOM -- callers own that guarantee.
  //
  // Per <img>: only a placeholder src (missing / empty-or-whitespace / a "data:"
  // URI) is eligible; a real src is left untouched. Candidate order: data-src,
  // then data-original, then data-lazy-src -- the first of the three that is
  // PRESENT wins even if its value later fails URL validation (no fallthrough to
  // srcset in that case). Only when none of the three attributes exists does it
  // fall back to the LAST candidate in srcset (or data-srcset when srcset is
  // absent), which by convention is the highest-resolution source. The winning
  // candidate is resolved against baseHref and only kept when the result is
  // http: or https: -- this also rejects the background extractor's SafeURL
  // about:blank shim result, plus javascript:/data: candidates.
  function lastSrcsetCandidate(srcset) {
    // srcset grammar is "URL [descriptor], ..." — but URLs may themselves
    // contain commas (Cloudinary/imgproxy transforms), so a bare split(",")
    // truncates them into bogus same-origin paths. Tokenize on whitespace
    // instead: descriptor tokens (2x / 480w, maybe with the separator comma
    // attached) are dropped, URL tokens keep embedded commas, and separator
    // commas at token edges are trimmed.
    var toks = String(srcset).trim().split(/\s+/);
    var last = "";
    for (var i = 0; i < toks.length; i++) {
      var t = toks[i].replace(/^,+|,+$/g, "");
      var fused = t.match(/^([\d.]+[wxh]),(.+)$/i); // "2x,next.jpg": descriptor fused to the next URL
      if (fused) t = fused[2];
      if (!t || /^[\d.]+[wxh]$/i.test(t)) continue;
      last = t;
    }
    return last;
  }

  function resolveEffectiveBaseHref(rootEl, baseHref) {
    if (rootEl && typeof rootEl.querySelector === "function") {
      var baseEl = rootEl.querySelector("base[href]");
      if (baseEl) {
        var raw = String(baseEl.getAttribute("href") || "").replace(/^\s+|\s+$/g, "");
        if (raw) {
          try {
            var bu = new URL(raw, baseHref || undefined);
            if (bu.protocol === "http:" || bu.protocol === "https:") return bu.href;
          } catch (_) { /* swallow-ok: malformed <base href> falls back to page baseHref */ }
        }
      }
    }
    return baseHref;
  }

  function pbpNormalizeLazyImages(rootEl, baseHref) {
    if (!rootEl || typeof rootEl.querySelectorAll !== "function") return 0;
    var effBase = resolveEffectiveBaseHref(rootEl, baseHref);
    var count = 0;
    rootEl.querySelectorAll("img").forEach(function (img) {
      var src = img.getAttribute("src");
      var trimmed = (src == null) ? "" : String(src).replace(/^\s+|\s+$/g, "");
      var isPlaceholder = (src === null) || trimmed === "" || /^data:/i.test(trimmed);
      if (!isPlaceholder) return; // real src: never touched

      var candidate = null;
      var usedPictureSource = false;
      if (img.hasAttribute("data-src")) candidate = img.getAttribute("data-src");
      else if (img.hasAttribute("data-original")) candidate = img.getAttribute("data-original");
      else if (img.hasAttribute("data-lazy-src")) candidate = img.getAttribute("data-lazy-src");
      else {
        var rawSrcset = img.hasAttribute("srcset") ? String(img.getAttribute("srcset") || "") : "";
        var rawDataSrcset = img.hasAttribute("data-srcset") ? String(img.getAttribute("data-srcset") || "") : "";
        var srcset = (rawSrcset && !/^\s*(?:$|data:)/i.test(rawSrcset)) ? rawSrcset
          : ((rawDataSrcset && !/^\s*(?:$|data:)/i.test(rawDataSrcset)) ? rawDataSrcset : null);
        if (srcset) candidate = lastSrcsetCandidate(srcset);
        if (!candidate && img.parentElement && img.parentElement.tagName === "PICTURE") {
          var sources = img.parentElement.querySelectorAll("source");
          for (var si = 0; si < sources.length; si++) {
            var sData = sources[si].getAttribute("data-srcset") || "";
            var sCur = sources[si].getAttribute("srcset") || "";
            var sPick = (sData && !/^\s*(?:$|data:)/i.test(sData)) ? sData
              : ((sCur && !/^\s*(?:$|data:)/i.test(sCur)) ? sCur : "");
            if (sPick) {
              var pick = largestWidthCandidate(sPick, effBase);
              candidate = pick ? pick.url : lastSrcsetCandidate(sPick);
              if (candidate) { usedPictureSource = true; break; }
            }
          }
        }
      }
      if (candidate != null) candidate = String(candidate).replace(/^\s+|\s+$/g, "");
      if (!candidate) return; // present-but-empty/whitespace or absent: no write, no fallthrough

      var u;
      try { u = new URL(candidate, effBase); } catch (_) { /* swallow-ok: malformed candidate or page URL is skipped by pure site-rule helper */  return; }
      if (u.protocol !== "http:" && u.protocol !== "https:") return;
      img.setAttribute("src", u.href);
      if (img.hasAttribute("srcset") && /^\s*(?:$|data:)/i.test(img.getAttribute("srcset") || "")) {
        img.removeAttribute("srcset");
      }
      img.removeAttribute("data-src");
      img.removeAttribute("data-original");
      img.removeAttribute("data-lazy-src");
      if (img.hasAttribute("data-srcset") && !/\b\d+(?:\.\d+)?w\b/i.test(img.getAttribute("data-srcset") || "")) {
        img.removeAttribute("data-srcset");
      }
      if (img.parentElement && img.parentElement.tagName === "PICTURE") {
        Array.from(img.parentElement.querySelectorAll("source")).forEach(function (s) {
          if (usedPictureSource) s.remove();
          else if (/^\s*(?:$|data:)/i.test(s.getAttribute("srcset") || "")) s.removeAttribute("srcset");
        });
      }
      count++;
    });
    return count;
  }

  // Reuse the same width threshold and URL policy for img and picture.
  function largestWidthCandidate(srcset, effBase) {
    var toks = String(srcset).trim().split(/\s+/);
    var pendingUrl = null, best = null, described = 0;
    for (var i = 0; i < toks.length; i++) {
      var t = toks[i].replace(/^,+|,+$/g, "");
      if (!t) continue;
      var wm = t.match(/^([\d.]+)w$/i);
      if (wm) {
        if (pendingUrl) {
          described++;
          var w = parseFloat(wm[1]);
          if (!best || w > best.w) best = { url: pendingUrl, w: w };
          pendingUrl = null;
        }
        continue;
      }
      if (/^[\d.]+[xh]$/i.test(t)) { pendingUrl = null; continue; } // density/height descriptor: not width-described
      var fused = t.match(/^([\d.]+)w,(.+)$/i); // "400w,next.jpg": descriptor fused to the next URL
      if (fused) {
        if (pendingUrl) {
          described++;
          var fw = parseFloat(fused[1]);
          if (!best || fw > best.w) best = { url: pendingUrl, w: fw };
        }
        pendingUrl = fused[2];
        continue;
      }
      pendingUrl = t;
    }
    if (described < 2 || !best || best.w < 600) return;
    var resolved;
    try { resolved = new URL(best.url, effBase || undefined).href; } catch (_) { /* swallow-ok: malformed candidate or page URL is skipped by pure site-rule helper */  return; }
    if (!/^https?:$/.test(new URL(resolved).protocol)) return;
    return { url: resolved, width: best.w };
  }

  // Real-src upgrade (separate from the lazy pass above, whose "real src is
  // never touched" contract is test-pinned): when an <img> keeps a genuine
  // src but its srcset describes strictly larger candidates, promote the
  // largest `w`-descriptor candidate for archival quality. Fires only with
  // >=2 width-described candidates whose max is >=600w, only when the winner
  // resolves to http(s), and never on placeholder imgs (those belong to the
  // lazy pass). Same whitespace tokenizer as lastSrcsetCandidate (URLs may
  // embed commas).
  function pbpUpgradeSrcsetImages(rootEl, baseHref) {
    if (!rootEl || typeof rootEl.querySelectorAll !== "function") return 0;
    var effBase = resolveEffectiveBaseHref(rootEl, baseHref);
    var count = 0;
    // Defuddle 0.19.4 reads the first candidate from its chosen source,
    // even if the fallback img already points at a better resolution.
    // Keep format ordering and media-specific art direction untouched.
    rootEl.querySelectorAll("picture > source[srcset]:not([media])").forEach(function (source) {
      var raw = source.getAttribute("srcset");
      if (/^\s*data:/i.test(raw)) return;
      var best = largestWidthCandidate(raw, effBase);
      if (best) source.setAttribute("srcset", best.url + " " + best.width + "w");
    });
    rootEl.querySelectorAll("img[srcset], img[data-srcset]").forEach(function (img) {
      var src = img.getAttribute("src");
      var trimmed = (src == null) ? "" : String(src).replace(/^\s+|\s+$/g, "");
      if (src === null || trimmed === "" || /^data:/i.test(trimmed)) return; // placeholder: lazy pass owns it
      var rawSrcset = img.getAttribute("srcset") || "";
      if (img.hasAttribute("srcset") && /^\s*(?:$|data:)/i.test(rawSrcset)) {
        img.removeAttribute("srcset");
        rawSrcset = "";
      }
      var srcset = rawSrcset || (img.getAttribute("data-srcset") || "");
      var best = largestWidthCandidate(srcset, effBase);
      if (!best) return;
      var resolved = best.url;
      var current;
      try { current = new URL(trimmed, effBase || undefined).href; } catch (_) { /* swallow-ok: malformed candidate or page URL is skipped by pure site-rule helper */  current = trimmed; }
      img.removeAttribute("data-src");
      img.removeAttribute("data-srcset");
      if (resolved === current) return;
      img.setAttribute("src", resolved);
      count++;
    });
    return count;
  }

  // Scratch document for every "parse an HTML string, poke at it, read a
  // string back" step in this file. It must NOT be the live page document:
  // detaching a node is not enough, because the image-loading algorithm only
  // suspends for a node document that is not fully active — a div created from
  // the LIVE document fetches every <img> it holds even while orphaned (the
  // `new Image().src = …` preload idiom is the same mechanism). fixLazyImages
  // promotes data-original/data-actualsrc/data-src onto src first, so that
  // would pull images the user never scrolled to, on a path (ai.js AI tags /
  // summary / batch save) that reads text and discards every byte of them.
  // createHTMLDocument() has no browsing context, so nothing loads. Built on
  // first use; a context without a document never pays for it.
  var _inertDoc = null;
  function inertDoc() {
    if (!_inertDoc && typeof document !== "undefined" && document.implementation) {
      _inertDoc = document.implementation.createHTMLDocument("");
    }
    return _inertDoc;
  }

  // Flatten a site-rule hit's contentHtml to prompt text (ai.js AI tags/
  // summary + batch save): newline after block closers and <br> so textContent
  // keeps block breaks — bare textContent glues "Line one<br>Line two" and
  // adjacent table cells together.
  function pbpSiteRuleText(html) {
    var div = inertDoc().createElement("div");
    div.innerHTML = String(html == null ? "" : html)
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|h[1-6]|li|blockquote|tr|td|th)>/gi, "$&\n");
    return (div.textContent || "").replace(/\n{3,}/g, "\n\n").trim();
  }

  // ---- shared helpers ----------------------------------------------------

  function readEntities(doc) {
    try {
      var el = doc.getElementById("js-initialData");
      if (!el) return {};
      var data = JSON.parse(el.textContent || "{}");
      return (data.initialState && data.initialState.entities) || {};
    } catch (_) { /* swallow-ok: malformed embedded page state JSON degrades to empty entity map */  return {}; }
  }

  // Also encodes double quotes: escapeHtml output lands inside double-quoted
  // href attributes (answerSection, extractArxiv), where a bare " truncates
  // the attribute even though downstream DOMPurify prevents actual XSS.
  function escapeHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function safeSourceHref(href, base) {
    if (!href) return "";
    try {
      var u = new URL(href, base);
      return /^(https?:)$/.test(u.protocol) && !u.username && !u.password ? u.href : "";
    } catch (_) { /* swallow-ok: malformed candidate or page URL is skipped by pure site-rule helper */  return ""; }
  }

  // Structured math is evidence; a dollar in prose or code is not. The same
  // predicate is available to both extractor wrappers after Defuddle.parse().
  function pbpContentHasMath(html) {
    var root = inertDoc().createElement("div");
    root.innerHTML = html || "";
    return Array.from(root.querySelectorAll('math, mjx-container, .katex, .math-container, .MathJax, .MathJax_Display, script[type^="math/tex"]'))
      .some(function (el) { return !el.closest("pre,code"); });
  }

  // Zhihu lazy-loads images: real URL in data-original / data-actualsrc / data-src. Promote
  // to src so markdown keeps them. Operates on a node of the INERT document
  // (see inertDoc) — never the live DOM, and never a node that could fetch.
  function fixLazyImages(root) {
    if (!root || !root.querySelectorAll) return root;
    var attrs = ["data-original", "data-actualsrc", "data-src"];
    root.querySelectorAll("img").forEach(function (img) {
      var cur = String(img.getAttribute("src") || "").replace(/^\s+|\s+$/g, "");
      if (!cur || /^data:/i.test(cur)) {
        for (var i = 0; i < attrs.length; i++) {
          var cand = String(img.getAttribute(attrs[i]) || "").replace(/^\s+|\s+$/g, "");
          if (!cand || /^data:/i.test(cand)) continue;
          try {
            var u = new URL(cand, "https://www.zhihu.com");
            if (u.protocol === "http:" || u.protocol === "https:") {
              img.setAttribute("src", cand);
              if (img.hasAttribute("srcset") && /^\s*(?:$|data:)/i.test(img.getAttribute("srcset") || "")) {
                img.removeAttribute("srcset");
              }
              break;
            }
          } catch (_) { /* swallow-ok: skip malformed Zhihu lazy image attribute */ }
        }
      }
      img.removeAttribute("data-original");
      img.removeAttribute("data-actualsrc");
      img.removeAttribute("data-src");
    });
    return root;
  }

  function normalizeRuleLang(raw) {
    var v = String(raw == null ? "" : raw).trim();
    if (!v || /^(?:und|zxx|mul)$/i.test(v)) return "";
    return v;
  }

  function _zhihuExtractEquationTex(img) {
    var tex = (img.getAttribute("data-formula") || img.getAttribute("alt") || "").trim();
    if (!tex) {
      var src = img.getAttribute("src") || "";
      try {
        var u = new URL(src, "https://www.zhihu.com");
        tex = (u.searchParams.get("tex") || "").trim();
      } catch (_) { /* swallow-ok: malformed equation URL degrades to keeping img */ }
    }
    return tex;
  }

  function _zhihuNodeIsStandaloneMath(el) {
    var p = el.parentElement;
    if (!p || !/^(?:P|DIV|FIGURE)$/i.test(p.tagName)) return false;
    for (var n = p.firstChild; n; n = n.nextSibling) {
      if (n === el) continue;
      if (n.nodeType === 3) {
        if ((n.nodeValue || "").replace(/[\s\u00A0]+/g, "")) return false;
        continue;
      }
      if (n.nodeType === 1 && n.tagName === "BR") continue;
      return false;
    }
    return true;
  }

  // Zhihu js-initialData stores equations as <img eeimg="1" alt="TeX" src=".../equation?tex=...">,
  // while hydrated DOM cards use <span class="ztext-math" data-tex="TeX">. Convert both on the
  // inert container to <math alttext="..."> so md-convert's mathml rule and KaTeX render native TeX.
  function convertZhihuMath(root) {
    if (!root || !root.querySelectorAll) return root;
    var doc = root.ownerDocument;
    if (!doc) return root;
    root.querySelectorAll('img[eeimg="1"], img[src*="zhihu.com/equation"], span.ztext-math[data-tex]').forEach(function (el) {
      var tex = el.tagName === "IMG" ? _zhihuExtractEquationTex(el) : (el.getAttribute("data-tex") || "").trim();
      if (!tex) return;
      var explicitBlock = /\\\\\s*$/.test(tex) || /^\\begin\{(?:align|aligned|equation|gather|multline|cases|p?matrix|bmatrix|vmatrix)/i.test(tex);
      var isBlock = explicitBlock || _zhihuNodeIsStandaloneMath(el);
      if (/\\\\\s*$/.test(tex) && !/\\begin\{/i.test(tex)) {
        tex = tex.replace(/\s*\\\\\s*$/, "").trim();
      }
      if (!tex) return;
      var math = doc.createElement("math");
      math.setAttribute("alttext", tex);
      if (isBlock) math.setAttribute("display", "block");
      math.textContent = tex;
      el.replaceWith(math);
    });
    return root;
  }

  // Parse an HTML string into an inert-document div, fix lazy images, return
  // innerHTML. Takes no document: the source document is exactly what must
  // never own this scratch node (see inertDoc).
  function cleanBodyHtml(html) {
    if (!html) return "";
    var tmp = inertDoc().createElement("div");
    tmp.innerHTML = html;
    fixLazyImages(tmp);
    return tmp.innerHTML;
  }

  function cleanZhihuBodyHtml(html) {
    if (!html) return "";
    var tmp = inertDoc().createElement("div");
    tmp.innerHTML = html;
    fixLazyImages(tmp);
    convertZhihuMath(tmp);
    return tmp.innerHTML;
  }

  function pickText(doc, picks) {
    for (var i = 0; i < (picks || []).length; i++) {
      var p = picks[i];
      if (Array.isArray(p)) { var el = doc.querySelector(p[0]); if (el) { var v = el.getAttribute(p[1]); if (v) return v.trim(); } }
      else { var e2 = doc.querySelector(p); if (e2 && e2.textContent.trim()) return e2.textContent.trim(); }
    }
    return "";
  }

  function answerSection(author, voteup, permalink, bodyHtml) {
    var head = "<h2>" + escapeHtml(author || "匿名用户") + "</h2>";
    var meta = "<p>" + escapeHtml(String(voteup || 0) + " 赞同") +
      (permalink ? ' · <a href="' + escapeHtml(permalink) + '">链接</a>' : "") + "</p>";
    var body = inertDoc().createElement("div");
    body.innerHTML = bodyHtml || "";
    var headings = Array.from(body.querySelectorAll("h1,h2,h3,h4,h5,h6"));
    var firstLevel = headings.reduce(function (min, h) { return Math.min(min, Number(h.tagName.slice(1))); }, 6);
    var offset = Math.max(0, 3 - firstLevel);
    if (offset) headings.forEach(function (h) {
      var replacement = inertDoc().createElement("h" + Math.min(6, Number(h.tagName.slice(1)) + offset));
      Array.from(h.attributes).forEach(function (a) { replacement.setAttribute(a.name, a.value); });
      while (h.firstChild) replacement.appendChild(h.firstChild);
      h.replaceWith(replacement);
    });
    return head + meta + body.innerHTML;
  }

  // Parse a Zhihu vote count from text / aria-label: "赞同 430" -> 430, "1.2万" -> 12000.
  function parseCount(s) {
    s = String(s == null ? "" : s);
    var m = s.match(/([\d.]+)\s*万/);
    if (m) return Math.round(parseFloat(m[1]) * 10000);
    m = s.match(/([\d.]+)\s*[kK]/);
    if (m) return Math.round(parseFloat(m[1]) * 1000);
    m = s.match(/(\d[\d,]*)/);
    return m ? parseInt(m[1].replace(/,/g, ""), 10) : 0;
  }

  // Vote count from a js-initialData answer entity. Zhihu normalizes API fields to
  // camelCase (voteupCount); tolerate api/v4 snake_case (voteup_count) too.
  function entVoteup(ans) {
    if (!ans) return 0;
    var v = (ans.voteupCount != null) ? ans.voteupCount : ans.voteup_count;
    return Number(v) || 0;
  }

  // Vote count from a rendered card/doc — the up-vote button (down = VoteButton--down).
  // DOM fallback for lazy-loaded answers that aren't in js-initialData.
  function domVoteup(root) {
    if (!root || !root.querySelector) return 0;
    var btn = root.querySelector(".VoteButton:not(.VoteButton--down)");
    if (!btn) return 0;
    return parseCount(btn.getAttribute("aria-label") || btn.textContent);
  }

  // ---- Zhihu: zhuanlan article (zhuanlan.zhihu.com/p/{id}) ---------------

  function extractZhihuArticle(doc, url) {
    var id = (url.match(/\/p\/(\d+)/) || [])[1];
    var ent = readEntities(doc);
    var title = "", html = "";
    var art = id && ent.articles && ent.articles[id];
    if (art) { title = art.title || ""; html = art.content || ""; }
    if (!html) {
      var node = doc.querySelector(".Post-RichText") || doc.querySelector(".RichText.ztext");
      if (node) html = node.innerHTML;
    }
    if (!title) {
      var tEl = doc.querySelector(".Post-Title") || doc.querySelector("h1");
      if (tEl) title = tEl.textContent.trim();
    }
    var contentHtml = cleanZhihuBodyHtml(html);
    if (!contentHtml) return null;
    return { contentHtml: contentHtml, title: title || doc.title };
  }

  // ---- Zhihu: question title / detail helpers ---------------------------

  function questionTitle(doc, qid, ent) {
    var q = qid && ent.questions && ent.questions[qid];
    if (q && q.title) return q.title;
    var el = doc.querySelector(".QuestionHeader-title");
    return el ? el.textContent.trim() : doc.title;
  }

  function questionDetailHtml(doc, qid, ent) {
    var q = qid && ent.questions && ent.questions[qid];
    var html = (q && q.detail) || "";
    if (!html) {
      var el = doc.querySelector(".QuestionRichText .RichText.ztext") ||
               doc.querySelector(".QuestionHeader-detail");
      if (el) html = el.innerHTML;
    }
    return cleanZhihuBodyHtml(html);
  }

  // ---- Zhihu: single answer permalink (/question/{q}/answer/{a}) ---------

  function extractZhihuAnswer(doc, url) {
    var m = url.match(/\/question\/(\d+)\/answer\/(\d+)/) || [];
    var qid = m[1], aid = m[2];
    var ent = readEntities(doc);
    var ans = aid && ent.answers && ent.answers[aid];
    var bodyHtml = "", author = "", voteup = 0;
    if (ans) { bodyHtml = ans.content || ""; author = (ans.author && ans.author.name) || ""; voteup = entVoteup(ans); }
    // DOM fallbacks are scoped to the answer's own card: the permalink page
    // also renders the question description as a .RichText.ztext ABOVE the
    // answer, so a whole-document first-match would return the question text
    // as the answer body (and, for zero-vote answers, a foreign card's vote
    // button). No card at all => leave fields empty; a null return hands the
    // page to Defuddle rather than mislabeling the question description.
    var card = aid ? doc.querySelector('.ContentItem.AnswerItem[name="' + aid + '"]') : null;
    if (!card) {
      // Nameless first card = markup drift, acceptable stand-in. A card
      // explicitly named as a DIFFERENT answer is not — its body would be
      // exported under this URL's permalink.
      var first = doc.querySelector(".ContentItem.AnswerItem");
      if (first && !first.getAttribute("name")) card = first;
    }
    if (!bodyHtml && card) {
      var node = card.querySelector(".RichText.ztext");
      if (node) bodyHtml = node.innerHTML;
    }
    if (!author && card) {
      var aEl = card.querySelector(".AuthorInfo-name") || card.querySelector(".AuthorInfo .UserLink-link");
      if (aEl) author = aEl.textContent.trim();
    }
    if (!voteup && card) voteup = domVoteup(card);
    var body = cleanZhihuBodyHtml(bodyHtml);
    if (!body) return null;
    var permalink = (qid && aid) ? "https://www.zhihu.com/question/" + qid + "/answer/" + aid : url;
    return { contentHtml: answerSection(author, voteup, permalink, body), title: questionTitle(doc, qid, ent) };
  }

  // ---- Zhihu: question page, all currently-loaded answers ----------------

  function extractZhihuQuestion(doc, url) {
    var qid = (url.match(/\/question\/(\d+)/) || [])[1];
    var ent = readEntities(doc);
    var sections = [];
    var seen = Object.create(null); // keyed by page data — no prototype keys

    // The entity table can carry answers belonging to OTHER questions
    // (related/recommended modules ship in the same js-initialData), while
    // pushAnswer always splices the CURRENT qid into permalinks — a foreign
    // answer would leak in with a fabricated URL. An entity is foreign only
    // when it explicitly names a different question; absent field = trusted
    // (older payload shapes).
    function foreignAnswer(ans) {
      if (!ans || !qid) return false;
      var q = ans.question;
      var qown = q == null ? null : (typeof q === "object" ? q.id : q);
      return qown != null && String(qown) !== String(qid);
    }

    function pushAnswer(aid, author, voteup, bodyHtml) {
      bodyHtml = (typeof bodyHtml === "string") ? bodyHtml : "";
      if (!bodyHtml) return;
      // No-aid fallback key includes length to avoid collisions between two
      // same-author answers that share their first 40 chars.
      var key = aid || (author + ":" + bodyHtml.length + ":" + bodyHtml.slice(0, 40));
      if (seen[key]) return;
      seen[key] = 1;
      var permalink = (qid && aid) ? "https://www.zhihu.com/question/" + qid + "/answer/" + aid : "";
      sections.push(answerSection(author, voteup, permalink, cleanZhihuBodyHtml(bodyHtml)));
    }

    // Source 1: rendered DOM cards in display (sort) order, enriched by initialData.
    var cards = doc.querySelectorAll(".List-item .ContentItem.AnswerItem, .ContentItem.AnswerItem");
    cards.forEach(function (card) {
      var aid = card.getAttribute("name") || "";
      var ans = aid && ent.answers && ent.answers[aid];
      if (foreignAnswer(ans)) return; // entity proves the card is another question's
      if (!ans && qid) {
        // No entity to consult — the card's own SSR itemprop=url meta still
        // names the owning question; a mismatch means a recommended-module
        // card from another question.
        var mu = card.querySelector('meta[itemprop="url"]');
        var mq = ((mu && mu.getAttribute("content") || "").match(/\/question\/(\d+)\//) || [])[1];
        if (mq && mq !== qid) return;
      }
      var bodyHtml = "", author = "", voteup = 0;
      if (ans) { bodyHtml = ans.content || ""; author = (ans.author && ans.author.name) || ""; voteup = entVoteup(ans); }
      if (!bodyHtml) { var node = card.querySelector(".RichText.ztext"); if (node) bodyHtml = node.innerHTML; }
      if (!author) { var aEl = card.querySelector(".AuthorInfo-name") || card.querySelector(".AuthorInfo .UserLink-link"); if (aEl) author = aEl.textContent.trim(); }
      if (!voteup) voteup = domVoteup(card);
      pushAnswer(aid, author, voteup, bodyHtml);
    });

    // Source 2: initialData answers with no matching DOM card (keeps the full batch).
    if (ent.answers) {
      Object.keys(ent.answers).forEach(function (aid) {
        if (seen[aid]) return;
        var ans = ent.answers[aid];
        if (!ans || !ans.content || foreignAnswer(ans)) return;
        pushAnswer(aid, (ans.author && ans.author.name) || "", entVoteup(ans), ans.content);
      });
    }

    if (!sections.length) return null;

    // The initialData snapshot only carries the first paginated batch, so a
    // 100-answer question can silently export 5. When the question entity
    // reports a total, compare it against what we actually extracted; the
    // empty-entities check stays as the fallback for payload-less pages.
    var note = "";
    var qEnt = qid && ent.questions && ent.questions[qid];
    var total = Number(qEnt && (qEnt.answerCount != null ? qEnt.answerCount : qEnt.answer_count)) || 0;
    if (total > sections.length) {
      note = "<blockquote><p>" +
        escapeHtml("注：该问题共 " + total + " 个回答，本次仅提取到已加载的 " + sections.length + " 个；登录并向下滚动加载更多回答后再导出可获取更多。") +
        "</p></blockquote>";
    } else if (!ent.answers || !Object.keys(ent.answers).length) {
      note = "<blockquote><p>" +
        escapeHtml("注：仅提取到当前页面已加载/可见的回答；登录并向下滚动加载更多回答后再导出可获取更多。") +
        "</p></blockquote>";
    }
    var detail = questionDetailHtml(doc, qid, ent);
    return { contentHtml: note + (detail || "") + sections.join("\n"), title: questionTitle(doc, qid, ent) };
  }

  // ---- StackOverflow / StackExchange (JSON-LD QAPage; DOM fallback) ------
  function extractStackOverflow(doc) {
    var title = pickText(doc, ["#question-header h1", "h1 a.question-hyperlink", "h1[itemprop=name]"]); // NOT bare h1 — an onboarding modal can render an earlier h1
    var parts = [];
    var counters = { total: 0, capped: false };
    var qPost = doc.querySelector("#question");
    var q = doc.querySelector("#question .s-prose.js-post-body");
    if (q) parts.push(cleanBodyHtml(q.innerHTML));
    if (qPost) { var qc = soCommentsHtml(qPost, doc, counters); if (qc) parts.push(qc); }
    var disc = doc.querySelector("#replies-container");
    var discReplies = disc ? disc.querySelectorAll("[id^='reply-']") : [];
    if (discReplies.length) {
      // StackOverflow Discussions: one topic + THREADED replies (nested blockquotes).
      // Replies are flat siblings; depth comes from .flex--item.fl-grow1 wrapper nesting.
      parts.push("<h2>" + escapeHtml(discReplies.length + (discReplies.length === 1 ? " Reply" : " Replies")) + "</h2>");
      var rlist = [];
      Array.prototype.forEach.call(discReplies, function (rep) {
        var author = (rep.getAttribute("data-author-username") || "").trim();
        if (!author) { var uc = rep.querySelector(".s-user-card--link"); if (uc) author = uc.textContent.trim(); }
        var rbody = rep.querySelector(".s-prose.js-post-body") || rep.querySelector(".s-prose");
        rlist.push({ author: author, bodyHtml: rbody ? cleanBodyHtml(rbody.innerHTML) : "", depth: soReplyDepth(rep, disc) });
      });
      parts.push(renderThreadHtml(buildDepthTree(rlist), 0, { headFn: soDiscReplyHtml, maxDepth: cfg("SO_DISC_MAX_DEPTH", SO_DISC_MAX_DEPTH) }));
    } else {
      var posts = doc.querySelectorAll("#answers .answer");
      if (posts.length) {
        parts.push("<h2>" + escapeHtml(posts.length + (posts.length === 1 ? " Answer" : " Answers")) + "</h2>");
        posts.forEach(function (post) {
          var body = post.querySelector(".s-prose.js-post-body");
          if (!body) return;
          var us = post.querySelectorAll(".user-details a"); // classic: last = answerer
          var author = us.length ? us[us.length - 1].textContent.trim() : "";
          if (!author) { var sc = post.querySelector(".s-user-card--link"); if (sc) author = sc.textContent.trim(); }
          var vc = post.querySelector(".js-vote-count");
          var votes = vc ? vc.textContent.trim() : post.getAttribute("data-score");
          var accepted = post.classList.contains("accepted-answer"); // .js-accepted-answer-indicator exists (hidden) in every answer
          var head = (accepted ? "[accepted] " : "") + (author || "") + (votes ? " · " + votes + " votes" : "");
          parts.push("<h3>" + escapeHtml(head.trim() || "answer") + "</h3>" + cleanBodyHtml(body.innerHTML));
          var ac = soCommentsHtml(post, doc, counters); if (ac) parts.push(ac);
        });
      }
    }
    if (counters.capped) parts.push("<blockquote><p>" + escapeHtml("注：评论过多，部分未提取。") + "</p></blockquote>");
    if (!parts.join("")) return null;
    return { contentHtml: parts.join("\n"), title: title || doc.title };
  }

  // ---- V2EX (topic + threaded replies) ----------------------------------
  /** @param {Element | null} el @param {Element} cell @returns {boolean} */
  function v2exIsOwnNode(el, cell) {
    if (!el || !cell || el.closest('.cell[id^="r_"]') !== cell) return false;
    var noise = el.closest(".reply-group, .reply-strip, .reply-quote, .reply-answered, .reply-to, .reply-preview");
    return !noise || !cell.contains(noise) || noise === cell;
  }

  /** @param {Element} cell @param {string} sel @returns {Element | null} */
  function v2exOwnFirst(cell, sel) {
    var list = cell.querySelectorAll(sel);
    for (var i = 0; i < list.length; i++) {
      if (v2exIsOwnNode(list[i], cell)) return list[i];
    }
    return null;
  }

  /**
   * Extract V2EX native parent reply reference across all 6 non-flat display styles
   * (a: reply-strip, b: reply-chip, c: reply-group/.reply-to, d: reply-tree-join,
   * f: data-parent-id/.reply-line-to, h: outermost .reply-quote) plus cross-page strips.
   * @param {Element} cell
   * @returns {{ parentId: string, parentFloor: string }}
   */
  function v2exExtractNativeParent(cell) {
    var parentId = "", parentFloor = "";
    /** @param {Element} el @param {string} sel */
    function insideOwn(el, sel) {
      var m = el.closest(sel);
      return !!(m && cell.contains(m) && m !== cell);
    }
    /** @param {string | null} href */
    function idFromHref(href) {
      var m = (href || "").match(/#(r_\d+)$/);
      return m ? m[1] : "";
    }
    // Style f (thread lines): direct data-parent-id attribute on the cell.
    var dp = (cell.getAttribute("data-parent-id") || "").trim();
    if (/^\d+$/.test(dp)) parentId = "r_" + dp;
    // Style d (indented tree): direct <i class="reply-tree-join" data-for="<id>">.
    if (!parentId) {
      var joins = cell.querySelectorAll("i.reply-tree-join[data-for]");
      for (var ji = 0; ji < joins.length; ji++) {
        if (joins[ji].closest('.cell[id^="r_"]') !== cell) continue;
        var df = (joins[ji].getAttribute("data-for") || "").trim();
        if (/^\d+$/.test(df)) { parentId = "r_" + df; break; }
      }
    }
    // Style a (quote strip) and cross-page parent strips in c/d/f.
    var strips = cell.querySelectorAll("a.reply-strip");
    for (var si = 0; si < strips.length; si++) {
      var st = strips[si];
      if (st.closest('.cell[id^="r_"]') !== cell || insideOwn(st, ".reply-group, .reply-quote")) continue;
      if (!parentId) parentId = idFromHref(st.getAttribute("href"));
      var qnEl = st.querySelector(".reply-quote-no");
      var qn = ((qnEl && qnEl.textContent) || "").trim().replace(/^#/, "");
      if (!parentFloor && /^\d+$/.test(qn)) parentFloor = qn;
      break;
    }
    // Style b (chip + hover preview): header a.reply-chip (never child list in .reply-answered).
    var chips = cell.querySelectorAll("a.reply-chip");
    for (var ci = 0; ci < chips.length; ci++) {
      var ch = chips[ci];
      if (ch.closest('.cell[id^="r_"]') !== cell || insideOwn(ch, ".reply-answered, .reply-group, .reply-quote")) continue;
      if (!parentId) {
        parentId = idFromHref(ch.getAttribute("href"));
        if (!parentId) {
          var pv = (ch.getAttribute("data-reply-preview") || "").trim();
          if (/^\d+$/.test(pv)) parentId = "r_" + pv;
        }
      }
      var cm = (ch.textContent || "").match(/#(\d+)/);
      if (!parentFloor && cm) parentFloor = cm[1];
      break;
    }
    // Style f (thread lines) skip-station badge.
    var lines = cell.querySelectorAll("a.reply-line-to");
    for (var li = 0; li < lines.length; li++) {
      var ln = lines[li];
      if (ln.closest('.cell[id^="r_"]') !== cell || insideOwn(ln, ".reply-group, .reply-quote")) continue;
      if (!parentId) parentId = idFromHref(ln.getAttribute("href"));
      var lm = (ln.textContent || "").match(/#(\d+)/);
      if (!parentFloor && lm) parentFloor = lm[1];
      break;
    }
    // Style c (one-level nested group): .reply-to links to exact parent; otherwise outer cell.
    if (cell.classList && cell.classList.contains("reply-group-item")) {
      var rtos = cell.querySelectorAll(".reply-to a[href*='#r_']");
      for (var ri = 0; ri < rtos.length; ri++) {
        if (rtos[ri].closest('.cell[id^="r_"]') !== cell) continue;
        if (!parentId) parentId = idFromHref(rtos[ri].getAttribute("href"));
        break;
      }
      if (!parentId && cell.parentElement) {
        var outer = cell.parentElement.closest('.cell[id^="r_"]');
        if (outer && /^r_\d+$/.test(outer.id)) parentId = outer.id;
      }
    }
    // Style h (stacked quotes): outermost .reply-quote (exclude older ancestors in details.reply-quote-up).
    var quotes = cell.querySelectorAll(".reply-quote");
    for (var qi = 0; qi < quotes.length; qi++) {
      var rq = quotes[qi];
      if (rq.closest('.cell[id^="r_"]') !== cell || insideOwn(rq, ".reply-group")) continue;
      var pq = rq.parentElement ? rq.parentElement.closest(".reply-quote") : null;
      if (pq && cell.contains(pq)) continue;
      var head = rq.querySelector(".reply-quote-head");
      if (head) {
        var qa = head.querySelector("a[href*='#r_']");
        if (!parentId && qa) parentId = idFromHref(qa.getAttribute("href"));
        var hno = head.querySelector(".reply-quote-no");
        var hnv = ((hno && hno.textContent) || "").trim().replace(/^#/, "");
        if (!parentFloor && /^\d+$/.test(hnv)) parentFloor = hnv;
      }
      break;
    }
    return { parentId: parentId, parentFloor: parentFloor };
  }

  /**
   * Clean a V2EX .reply_content fragment on the inert document: unwrap
   * <span class="reply-at"> wrappers emitted in tree/thread-line modes and
   * promote lazy images without touching the live DOM.
   * @param {Element | null} bodyEl
   * @returns {string}
   */
  function cleanV2exReplyHtml(bodyEl) {
    if (!bodyEl) return "";
    var scratch = inertDoc();
    if (!scratch) return cleanBodyHtml(bodyEl.innerHTML);
    var tmp = scratch.createElement("div");
    tmp.innerHTML = bodyEl.innerHTML;
    tmp.querySelectorAll("span.reply-at").forEach(function (sp) {
      var p = sp.parentNode;
      if (!p) return;
      while (sp.firstChild) p.insertBefore(sp.firstChild, sp);
      p.removeChild(sp);
    });
    if (typeof tmp.normalize === "function") tmp.normalize();
    fixLazyImages(tmp);
    return tmp.innerHTML;
  }

  // Harvest at-mentions from a V2EX reply body: supports both real V2EX
  // `@<a href="/member/name">name</a>` (incl. inside span.reply-at) and
  // `<a href="/member/name">@name</a>`, falling back to boundary-gated text scan.
  /** @param {Element | null} bodyEl @param {string} text @returns {string[]} */
  function v2exHarvestMentions(bodyEl, text) {
    /** @type {string[]} */ var mentions = [];
    if (bodyEl) {
      bodyEl.querySelectorAll("a[href^='/member/']").forEach(function (ma) {
        var mt = (ma.textContent || "").trim();
        if (mt.charAt(0) === "@" && mt.length > 1) {
          mentions.push(mt.slice(1));
          return;
        }
        if (!mt) return;
        var prev = ma.previousSibling;
        if (prev && prev.nodeType === 3 && /@$/.test(prev.nodeValue || "")) {
          mentions.push(mt);
        }
      });
    }
    if (!mentions.length) {
      // Boundary also admits CJK/ASCII colon, comma and opening paren so
      // anchor-less "回复：@alice" prefixes still thread.
      mentions = (text.match(/(?:^|[\s(（:：,，])@([A-Za-z0-9_]+)/g) || []).map(function (s) { return s.slice(s.indexOf("@") + 1); });
    }
    return mentions;
  }

  function extractV2ex(doc, url) {
    var title = pickText(doc, ["h1"]);
    var parts = [];
    var topic = doc.querySelector(".topic_content");
    if (topic) parts.push(cleanBodyHtml(topic.innerHTML));
    // 附言 (appendix) blocks: each .subtle is a separate OP addendum with its
    // own .fade header ("第 N 条附言 · 时间"). They used to be dumped bare
    // right after the main post, so multiple 附言 read as one undifferentiated
    // body (user report 2026-07-15, /t/1226505). Promote each header to an
    // <h3> — subordinate to the post, above the <h2> replies section; the preview
    // TOC picks them up for free. Header text falls back to a counted label
    // when .fade is missing; the relative time is capture-time, kept as-is.
    doc.querySelectorAll(".subtle").forEach(function (ap, i) {
      var body = ap.querySelector(".topic_content");
      if (!body) return;
      var head = ((ap.querySelector(".fade") || {}).textContent || "").replace(/\s+/g, " ").trim()
        || ("附言 " + (i + 1));
      parts.push("<h3>" + escapeHtml(head) + "</h3>");
      parts.push(cleanBodyHtml(body.innerHTML));
    });
    var cells = doc.querySelectorAll('.cell[id^="r_"]');
    /** @type {any[]} */ var replies = [];
    if (cells.length) {
      var seenIds = Object.create(null);
      cells.forEach(function (cell, domOrder) {
        if (cell.closest(".reply-quote, .reply-preview")) return;
        if (cell.id) {
          if (seenIds[cell.id]) return;
          seenIds[cell.id] = true;
        }
        // First own /member/ link WITH text — skips avatar <a href="/member/.."><img></a>
        // (empty text, injected by V2EX Polish etc.) and any nested .reply-group /
        // quote / preview nodes which would yield 匿名 or steal another floor's author.
        var author = "";
        var mlinks = cell.querySelectorAll("a[href^='/member/']");
        for (var ai = 0; ai < mlinks.length; ai++) {
          if (!v2exIsOwnNode(mlinks[ai], cell)) continue;
          var at = (mlinks[ai].textContent || "").trim();
          if (at) { author = at; break; }
        }
        if (!author) {
          var sEl = v2exOwnFirst(cell, "strong a") || v2exOwnFirst(cell, "a.dark");
          if (sEl) author = (sEl.textContent || "").trim();
        }
        var floorEl = v2exOwnFirst(cell, ".no");
        var floor = ((floorEl && floorEl.textContent) || "").trim();
        var thanksEl = v2exOwnFirst(cell, ".small.fade");
        var thanks = parseCount(((thanksEl && thanksEl.textContent) || ""));
        var bodyEl = v2exOwnFirst(cell, ".reply_content");
        var text = bodyEl ? (bodyEl.textContent || "") : "";
        var mentions = v2exHarvestMentions(bodyEl, text);
        var refFloors = (text.match(/#(\d+)/g) || []).map(function (s) { return s.slice(1); });
        var nativeParent = v2exExtractNativeParent(cell);
        replies.push({
          id: cell.id, author: author, floor: floor, mentions: mentions, refFloors: refFloors,
          parentId: nativeParent.parentId, parentFloor: nativeParent.parentFloor,
          bodyHtml: cleanV2exReplyHtml(bodyEl), thanks: thanks, _order: domOrder
        });
      });
      // Styles c (楼中楼) and d (树形缩进) reorder reply cells in tree order;
      // normalize back to ascending floor order before building the tree.
      replies.sort(function (a, b) {
        var fa = /^\d+$/.test(a.floor) ? Number(a.floor) : Infinity;
        var fb = /^\d+$/.test(b.floor) ? Number(b.floor) : Infinity;
        return fa !== fb ? fa - fb : a._order - b._order;
      });
      if (replies.length) {
        parts.push("<h2>" + escapeHtml("回复 (" + replies.length + ")") + "</h2>");
        parts.push(renderThreadHtml(buildReplyTree(replies), 0));
      }
    }
    if (!parts.join("")) return null;
    // Current V2EX uses .cell.ps_container; older pages use .inner. Top and
    // bottom pagers repeat the same numbers, so count pages, not DOM nodes.
    var pageCount = 1;
    doc.querySelectorAll("#Main .box .page_normal, #Main .box .page_current").forEach(function (page) {
      var n = Number((page.textContent || "").trim());
      if (Number.isInteger(n) && n > pageCount) pageCount = n;
    });
    var total = 0, loaded = replies.length;
    doc.querySelectorAll("#Main .box .cell > .gray").forEach(function (label) {
      var m = (label.textContent || "").match(/([\d,]+)\s*条回复/);
      if (m) total = Math.max(total, parseCount(m[1]));
    });
    var note = "";
    if (pageCount > 1 || total > loaded) {
      note = "<blockquote><p>" + escapeHtml("注：已载入 " + loaded + (total ? "/" + total : "") + " 条回复，仅提取当前页" + (pageCount > 1 ? "（共 " + pageCount + " 页）" : "") + "。") +
        (url ? ' <a href="' + escapeHtml(url) + '">查看原文</a>' : "") + "</p></blockquote>";
    }
    return { contentHtml: note + parts.join("\n"), title: title };
  }

  // ---- Hacker News (item page: story title + threaded comments) ----------
  // No floor/thanks/@-strip (HN-specific). Header = author; body = .commtext.
  function hnReplyHtml(node) {
    var author = "<strong>" + escapeHtml(node.author || "匿名") + "</strong>";
    if (node.url) author = '<a href="' + escapeHtml(node.url) + '">' + author + "</a>";
    return "<p>" + author + "</p>" + (node.bodyHtml || "");
  }

  // Drop dead placeholders that shield no live descendants (bottom-up).
  function pruneDeadLeaves(nodes) {
    var out = [];
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      n.children = pruneDeadLeaves(n.children);
      if (n.dead && !n.children.length) continue;
      out.push(n);
    }
    return out;
  }

  function extractHackerNews(doc, url) {
    var title = pickText(doc, [".fatitem .titleline > a", ".titleline > a", ".athing .titleline a"]) || doc.title;
    var parts = [];
    var story = doc.querySelector(".fatitem .titleline > a, .titleline > a");
    var storyUrl = safeSourceHref(story && story.getAttribute("href"), url);
    if (storyUrl) parts.push('<p><a href="' + escapeHtml(storyUrl) + '">' + escapeHtml(storyUrl) + '</a></p>');
    // Optional Ask-HN / self-post body (the toptext under the title).
    var top = doc.querySelector(".fatitem .toptext") || doc.querySelector("td.cell .toptext");
    if (top && top.textContent.trim()) parts.push(cleanBodyHtml(top.innerHTML));

    var rows = doc.querySelectorAll("table.comment-tree tr.athing.comtr");
    if (!rows.length) rows = doc.querySelectorAll("tr.athing.comtr");
    var globalCap = cfg("HN_COMMENTS_GLOBAL", HN_COMMENTS_GLOBAL);
    var maxDepth = cfg("HN_MAX_DEPTH", HN_MAX_DEPTH);
    var replies = [], capped = false, live = 0;
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      // Collapsed threads: HN stamps noshow on every hidden descendant, so
      // skipping the rows outright cannot orphan a visible child.
      if (row.classList.contains("noshow")) continue;
      var userEl = row.querySelector('.hnuser, .comhead a[href^="user?id="]');
      var author = userEl ? userEl.textContent.trim() : "";
      var bodyEl = row.querySelector(".commtext");
      // depth: td.ind[indent] (modern HN) or its spacer img width / 40 (legacy)
      var ind = row.querySelector("td.ind");
      var depth = 0;
      if (ind) {
        var ia = ind.getAttribute("indent");
        if (ia != null && ia !== "") depth = parseInt(ia, 10) || 0;
        else { var im = ind.querySelector("img"); if (im) depth = Math.round((parseInt(im.getAttribute("width"), 10) || 0) / 40); }
      }
      var bodyHtml = bodyEl ? cleanBodyHtml(bodyEl.innerHTML) : "";
      if (row.querySelector(".comment .dead") || (!author && !bodyHtml)) {
        // Dead/deleted rows CAN have live deeper replies. Dropping the row
        // shifted buildDepthTree's stack, binding those replies to a stale
        // earlier branch — keep a body-less placeholder at the row's depth;
        // childless placeholders are pruned once the tree is built.
        replies.push({ author: author || "[dead]", bodyHtml: "", depth: depth, dead: true });
        continue;
      }
      // Cap trips only on a LIVE row: breaking on a dead tail row would flag
      // truncation ("N+" and the note) when nothing visible was omitted.
      if (live >= globalCap) { capped = true; break; }
      var permalink = /^\d+$/.test(row.id) ? "https://news.ycombinator.com/item?id=" + row.id : "";
      replies.push({ author: author, bodyHtml: bodyHtml, depth: depth, url: permalink });
      live++;
    }
    if (live) {
      parts.push("<h2>" + escapeHtml("Comments (" + live + (capped ? "+" : "") + ")") + "</h2>");
      parts.push(renderThreadHtml(pruneDeadLeaves(buildDepthTree(replies)), 0, { headFn: hnReplyHtml, maxDepth: maxDepth }));
    }
    if (capped) parts.push("<blockquote><p>" + escapeHtml("Note: only the first " + globalCap + " comments were extracted.") + "</p></blockquote>");
    if (!parts.join("")) return null;
    return { contentHtml: parts.join("\n"), title: title };
  }

  // ---- GitHub Discussions (loaded main post + comment/reply tree) -------
  // Pilot verified against public discussions 3940 (next-auth, paginated)
  // and 93390 (next.js, accepted answer with replies). No API/pagination fetch;
  // Issues, PRs and indexes remain owned by Defuddle's native extractor.
  function extractGithubDiscussion(doc, url) {
    var root = doc.querySelector(".js-discussion");
    if (!root) return null;
    var source = new URL(url);
    var base = source.origin + source.pathname.replace(/\/$/, "");
    var byId = new Map(), byRow = new Map(), nodes = [];
    root.querySelectorAll(".js-discussion-comment").forEach(function (row) {
      var target = row.closest('[id^="discussion-"], [id^="discussioncomment-"]');
      if (!target || !/^discussion(?:comment)?-\d+$/.test(target.id) || row.closest("[hidden],template")) return;
      var body = Array.from(row.querySelectorAll(".js-comment-body")).find(function (el) {
        return el.closest(".js-discussion-comment") === row && !el.closest("[hidden],template");
      });
      var clean = inertDoc().createElement("div");
      clean.innerHTML = cleanBodyHtml(body ? body.innerHTML : "");
      if (typeof pbpPreDefuddleNormalize === "function") pbpPreDefuddleNormalize(clean);
      clean.querySelectorAll("button,clipboard-copy,tool-tip,script,style,template,[hidden],svg.octicon,a.anchor").forEach(function (el) { el.remove(); });
      var hasBody = !!(clean.textContent.trim() || clean.querySelector("img,svg,math,video,audio"));
      function owned(selector) {
        return Array.from(row.querySelectorAll(selector)).find(function (el) {
          return el.closest(".js-discussion-comment") === row && !el.closest(".js-comment-body") && (el.textContent.trim() || el.hasAttribute("datetime"));
        });
      }
      var authorEl = owned('a.author, a[data-hovercard-type="user"]');
      var timeEl = owned("a.js-timestamp relative-time, a.js-timestamp time");
      var accepted = body && body.closest(".timeline-chosen-answer");
      var node = { id: target.id, row: row, author: authorEl ? authorEl.textContent.trim() : "",
        when: timeEl ? (timeEl.getAttribute("datetime") || timeEl.textContent.trim()) : "",
        accepted: !!accepted && accepted.closest(".js-discussion-comment") === row,
        bodyHtml: hasBody ? clean.innerHTML : "", dead: !hasBody, children: [] };
      var existing = byId.get(node.id);
      if (existing) {
        // A duplicated preview must not repeat a body or replace the full one.
        if (node.bodyHtml.length > existing.bodyHtml.length) {
          existing.bodyHtml = node.bodyHtml; existing.row = node.row; existing.dead = node.dead;
        }
        if (node.author) existing.author = node.author;
        if (node.when) existing.when = node.when;
        existing.accepted = existing.accepted || node.accepted;
        byRow.set(row, existing);
      } else {
        byId.set(node.id, node); byRow.set(row, node); nodes.push(node);
      }
    });
    var main = nodes.find(function (node) { return /^discussion-/.test(node.id); });
    if (!main || main.dead) return null;
    var comments = nodes.filter(function (node) { return /^discussioncomment-/.test(node.id); });
    var roots = [];
    comments.forEach(function (node) {
      var parentRow = node.row.parentElement && node.row.parentElement.closest(".js-discussion-comment");
      var parent = byRow.get(parentRow);
      if (parent && parent !== main && parent !== node) parent.children.push(node);
      else roots.push(node);
    });
    function content(node) {
      return '<p><a href="' + escapeHtml(base + "#" + node.id) + '"><strong>' + escapeHtml(node.author || "Anonymous") + '</strong></a>' +
        (node.when ? " · " + escapeHtml(node.when.replace("T", " ").replace(/Z$/, " UTC")) : "") + (node.accepted ? " [accepted]" : "") + "</p>" +
        (node.dead ? "<p><em>Comment body unavailable.</em></p>" : node.bodyHtml);
    }
    var loaded = comments.filter(function (node) { return !node.dead; }).length;
    roots = pruneDeadLeaves(roots); // empty parents keep their loaded descendants
    var notice = "Loaded discussion: main post and " + loaded + " comments/replies. Only content currently loaded on the source page is included.";
    if (root.querySelector(".ajax-pagination-form")) notice += " More comments or replies are available on the source page.";
    var html = "<p><em>" + escapeHtml(notice) + '</em> <a href="' + escapeHtml(base) + '">Open discussion</a></p>' + content(main);
    if (roots.length) html += "<h2>Comments and replies (" + loaded + ")</h2>" + renderThreadHtml(roots, 0, { maxDepth: 8, headFn: content });
    return { contentHtml: html, title: pickText(doc, ["h1 .js-issue-title", ".js-issue-title"]) || doc.title };
  }

  // ---- X / Twitter: single status page ----------------------------------
  // Scope is deliberately narrow: keep the tweet text's inline <br> fidelity, and
  // leave thread/reply expansion to Defuddle or a future explicit rule.
  function extractTwitterStatus(doc, url) {
    // Only the post's own timestamp proves identity. Body links and quote
    // cards can point at the requested status from an unrelated article.
    // Missing identity is an explicit failure: Defuddle's first-article
    // fallback would otherwise repeat the very same misattribution.
    var sid = (String(url || "").match(/\/status\/(\d+)/) || [])[1];
    var article = null;
    var timeEl = null;
    function own(el, container) {
      if (el.closest("article") !== container || el.closest('[data-testid="quoteTweet"], [data-testid="card.wrapper"]')) return false;
      // Real timestamp/photo anchors also carry role=link. A quoted-post
      // card is a containing div with its own author, not an ordinary link.
      var card = el.closest('div[role="link"]');
      return !(card && container.contains(card) && card.querySelector('[data-testid="User-Name"]'));
    }
    if (sid) {
      var links = doc.querySelectorAll('article a[href]');
      for (var li = 0; li < links.length; li++) {
        var link = links[li], container = link.closest("article");
        if (!link.querySelector("time") || !own(link, container) || link.closest('[data-testid="tweetText"]')) continue;
        var href = safeSourceHref(link.getAttribute("href"), url);
        if (!href) continue;
        var u = new URL(href);
        if (!/^(?:www\.)?(?:x|twitter)\.com$/.test(u.hostname)) continue;
        var linked = u.pathname.match(/^\/[^/]+\/status\/(\d+)(?:\/|$)/);
        if (linked && linked[1] === sid) { article = container; timeEl = link.querySelector("time"); break; }
      }
    }
    if (!article) return { error: "site_target_missing" };
    var textEl = Array.from(article.querySelectorAll('[data-testid="tweetText"]')).find(function (el) { return own(el, article); });
    var tweetLang = normalizeRuleLang(textEl && textEl.getAttribute("lang"));
    var photos = Array.from(article.querySelectorAll('[data-testid="tweetPhoto"] img'))
      .filter(function (el) { return own(el, article); });
    var body = textEl ? cleanBodyHtml(textEl.innerHTML) : "";
    var seen = new Set();
    photos.forEach(function (photo) {
      var src = safeSourceHref(photo.getAttribute("src"), url);
      if (!src || seen.has(src)) return;
      seen.add(src);
      body += '<p><img src="' + escapeHtml(src) + '" alt="' + escapeHtml(photo.getAttribute("alt") || "") + '"></p>';
    });

    function readXCardLabel(cw, anchorEl) {
      var detailRoot = cw.querySelector('[data-testid^="card.layout"]') || cw;
      var cardLines = [];
      Array.from(detailRoot.children || []).forEach(function (ch) {
        var line = (ch.textContent || "").replace(/\s+/g, " ").trim();
        if (line && cardLines.indexOf(line) === -1) cardLines.push(line);
      });
      return (
        (anchorEl && anchorEl.getAttribute("aria-label"))
        || (cardLines.length >= 2 ? cardLines[1] + " (" + cardLines[0] + ")" : cardLines.join(" — "))
        || cw.textContent
        || ""
      ).replace(/\s+/g, " ").trim();
    }

    // Resolve any subordinate quoted-post container FIRST (`[data-testid="quoteTweet"]`
    // or `div[role="link"]` carrying its own `[data-testid="User-Name"]`) so a card
    // inside a quoted post is never misattributed to the outer post.
    var quoteBox = Array.from(article.querySelectorAll('[data-testid="quoteTweet"]')).find(function (el) {
      return el.closest("article") === article;
    }) || Array.from(article.querySelectorAll('div[role="link"]')).find(function (el) {
      return el.closest("article") === article && !el.closest('[data-testid="card.wrapper"]') && !!el.querySelector('[data-testid="User-Name"]');
    });

    // External link card owned directly by the target status (X removes trailing
    // card URLs from tweetText, so dropping card.wrapper outright loses the shared URL).
    var cardLabelForTitle = "";
    var cardWrap = Array.from(article.querySelectorAll('[data-testid="card.wrapper"]')).find(function (el) {
      return el.closest("article") === article && !el.closest('[data-testid="quoteTweet"]') && !(quoteBox && quoteBox.contains(el));
    });
    if (cardWrap) {
      var cardAnchor = Array.from(cardWrap.querySelectorAll("a[href]")).find(function (a) {
        return !!safeSourceHref(a.getAttribute("href"), url);
      });
      var cardHref = cardAnchor ? safeSourceHref(cardAnchor.getAttribute("href"), url) : "";
      var rawCardLabel = readXCardLabel(cardWrap, cardAnchor);
      if (!cardHref && sid) {
        var sidBoundRe = new RegExp("/status/" + sid + "(?:[/?#&]|$|%2F|%3F)", "i");
        var metaText = "";
        var oembedEl = doc.querySelector('link[type="application/json+oembed"][href]');
        if (oembedEl && sidBoundRe.test(oembedEl.getAttribute("href") || "")) {
          metaText = oembedEl.getAttribute("title") || "";
        }
        if (!metaText) {
          var canonEl = doc.querySelector('link[rel="canonical"][href]');
          var ogTitleEl = doc.querySelector('meta[property="og:title"][content]');
          if (canonEl && ogTitleEl && sidBoundRe.test(canonEl.getAttribute("href") || "")) {
            metaText = ogTitleEl.getAttribute("content") || "";
          }
        }
        if (metaText) {
          var tcoMatches = metaText.match(/https:\/\/t\.co\/[A-Za-z0-9]+/g) || [];
          var uniqueTco = [];
          tcoMatches.forEach(function (uStr) {
            if (uniqueTco.indexOf(uStr) !== -1) return;
            if (body.indexOf(escapeHtml(uStr)) !== -1 || body.indexOf(uStr) !== -1) return;
            uniqueTco.push(uStr);
          });
          if (uniqueTco.length === 1) cardHref = safeSourceHref(uniqueTco[0], url);
        }
      }
      if (cardHref && body.indexOf(escapeHtml(cardHref)) === -1 && body.indexOf(cardHref) === -1) {
        cardLabelForTitle = rawCardLabel ? Array.from(rawCardLabel).slice(0, 140).join("") : cardHref;
        body += '<p><a href="' + escapeHtml(cardHref) + '">' + escapeHtml(cardLabelForTitle) + "</a></p>";
      } else if (!cardHref && rawCardLabel) {
        cardLabelForTitle = Array.from(rawCardLabel).slice(0, 140).join("");
        if (body.indexOf(escapeHtml(cardLabelForTitle)) === -1) {
          body += "<p>" + escapeHtml(cardLabelForTitle) + "</p>";
        }
      }
    }

    // Direct quoted post inside the target status (rendered as a subordinate blockquote;
    // identity check above still strictly forbids a quoted post's timestamp from matching).
    var quoteTextForTitle = "";
    if (quoteBox) {
      var qSpans = [];
      var qUserEl = quoteBox.querySelector('[data-testid="User-Name"]');
      if (qUserEl) {
        qUserEl.querySelectorAll("span").forEach(function (s) {
          var qt = (s.textContent || "").trim();
          if (qt && qSpans.indexOf(qt) === -1) qSpans.push(qt);
        });
      }
      var qAuthor = qSpans.slice(0, 2).join(" ");
      var qTimeLink = Array.from(quoteBox.querySelectorAll('a[href*="/status/"]')).find(function (a) { return !!a.querySelector("time"); });
      var qHref = qTimeLink ? safeSourceHref(qTimeLink.getAttribute("href"), url) : "";
      var qTextEl = quoteBox.querySelector('[data-testid="tweetText"]');
      var qBody = qTextEl ? cleanBodyHtml(qTextEl.innerHTML) : "";
      if (qTextEl) quoteTextForTitle = pbpSiteRuleText(qTextEl.innerHTML).replace(/\s+/g, " ").trim();
      var qSeen = new Set();
      quoteBox.querySelectorAll('[data-testid="tweetPhoto"] img').forEach(function (qp) {
        var qSrc = safeSourceHref(qp.getAttribute("src"), url);
        if (!qSrc || qSeen.has(qSrc)) return;
        qSeen.add(qSrc);
        qBody += '<p><img src="' + escapeHtml(qSrc) + '" alt="' + escapeHtml(qp.getAttribute("alt") || "") + '"></p>';
      });
      var qCardWrap = Array.from(quoteBox.querySelectorAll('[data-testid="card.wrapper"]')).find(function (el) {
        return quoteBox.contains(el);
      });
      if (qCardWrap) {
        var qCardAnchor = Array.from(qCardWrap.querySelectorAll("a[href]")).find(function (a) {
          return !!safeSourceHref(a.getAttribute("href"), url);
        });
        var qCardHref = qCardAnchor ? safeSourceHref(qCardAnchor.getAttribute("href"), url) : "";
        var qCardRaw = readXCardLabel(qCardWrap, qCardAnchor);
        var qCardLabel = qCardRaw ? Array.from(qCardRaw).slice(0, 140).join("") : qCardHref;
        if (qCardHref && qBody.indexOf(escapeHtml(qCardHref)) === -1 && qBody.indexOf(qCardHref) === -1) {
          qBody += '<p><a href="' + escapeHtml(qCardHref) + '">' + escapeHtml(qCardLabel) + "</a></p>";
        } else if (!qCardHref && qCardLabel && qBody.indexOf(escapeHtml(qCardLabel)) === -1) {
          qBody += "<p>" + escapeHtml(qCardLabel) + "</p>";
        }
        if (!quoteTextForTitle && qCardLabel) quoteTextForTitle = qCardLabel;
      }
      if (qBody) {
        var qHead = qAuthor ? ("<strong>" + escapeHtml(qAuthor) + "</strong>") : "<strong>Quoted post</strong>";
        if (qHref) qHead = '<a href="' + escapeHtml(qHref) + '">' + qHead + "</a>";
        body += "<blockquote><p>" + qHead + "</p>" + qBody + "</blockquote>";
      }
    }

    if (!body) return { error: "site_target_missing" };

    var spans = [];
    var userEl = Array.from(article.querySelectorAll('[data-testid="User-Name"]')).find(function (el) { return own(el, article); });
    if (userEl) {
      userEl.querySelectorAll("span").forEach(function (s) {
        var t = (s.textContent || "").trim();
        if (t && spans.indexOf(t) === -1) spans.push(t);
      });
    }
    var author = spans.slice(0, 2).join(" ");
    var when = timeEl ? ((timeEl.getAttribute("datetime") || timeEl.textContent || "").trim()) : "";
    var titleText = (textEl ? pbpSiteRuleText(textEl.innerHTML) : "").replace(/\s+/g, " ").trim()
      || cardLabelForTitle || quoteTextForTitle;
    // Truncate by code points, not UTF-16 units — string slice can split a
    // surrogate pair (emoji) at the boundary into a lone high surrogate.
    var titleChars = Array.from(titleText);
    var title = titleChars.length > 90 ? titleChars.slice(0, 87).join("") + "..." : titleText;
    var meta = author || when ? "<p><strong>" + escapeHtml(author || "X/Twitter") + "</strong>" +
      (when ? " · " + escapeHtml(when) : "") + "</p>" : "";
    return { contentHtml: meta + '<div class="tweet-text">' + body + "</div>", title: title || doc.title, lang: tweetLang };
  }

  // Decode TeX text-mode accents/ligatures in PROSE (e.g. Andr\'e -> André). Punctuation
  // accents allow \'e / \'{e}; letter-command accents (\c \v \u \H \r \k) require braces
  // (\c{c}) to avoid eating \cite/\verb etc. Combining marks + NFC normalize.
  var TEX_ACCENT = { "'": "́", "`": "̀", "^": "̂", '"': "̈", "~": "̃", "=": "̄", ".": "̇", "u": "̆", "v": "̌", "H": "̋", "r": "̊", "c": "̧", "k": "̨" };
  var TEX_LETTER = { o: "ø", O: "Ø", l: "ł", L: "Ł", ss: "ß", ae: "æ", AE: "Æ", oe: "œ", OE: "Œ", aa: "å", AA: "Å", i: "i", j: "j" };
  function texAcc(_, a, base) { var L = base === "\\i" ? "i" : base === "\\j" ? "j" : base; return L + TEX_ACCENT[a]; }
  function decodeTexSeg(s) {
    if (!s || s.indexOf("\\") === -1) return s;
    // BibTeX's common brace-protected forms wrap the WHOLE command: {\'e},
    // {\c c}, {\o}. The decoders below expect bare \'e or braced \c{c}, and the
    // accent regex's trailing \}? would eat the wrapper's closing brace leaving
    // a stray "{" (worse than not decoding at all). Normalize/resolve wrapped
    // groups first. Each pattern requires the full balanced pair, so no lone
    // brace is ever half-consumed; a letter directly after the command kills
    // the match, so \Huge / \cite-style macros stay protected. Plain unwrapping
    // would erase the word boundary the group provided ({\c c}ade, {\o}rre) —
    // hence normalize-to-braced / resolve-in-place instead.
    // Letter-named accents (\u \v \H \r \c \k) REQUIRE a separator (space or
    // brace) before their argument — TeX reads "\rm" as the control word rm,
    // not \r+m, so {\rm} must stay untouched. Punctuation accents need none.
    s = s.replace(/\{\\([`'^"~=.])\s*\{?\s*(\\[ij]|[A-Za-z])\s*\}?\}/g, "\\$1{$2}");                // {\'e} -> \'{e}
    s = s.replace(/\{\\([uvHrck])(?:\s+|\s*\{\s*)(\\[ij]|[A-Za-z])\s*\}?\}/g, "\\$1{$2}");          // {\c c}/{\c{c}} -> \c{c}
    s = s.replace(/\{\\(ss|ae|AE|oe|OE|aa|AA|[oOlLij])\}/g, function (m, n) {              // {\o} -> ø: braces ARE the boundary
      return Object.prototype.hasOwnProperty.call(TEX_LETTER, n) ? TEX_LETTER[n] : m;
    });
    s = s.replace(/\\([`'^"~=.])\s*\{?\s*(\\[ij]|[A-Za-z])\s*\}?/g, texAcc);   // \'e \'{e} \' e
    s = s.replace(/\\([uvHrck])\{(\\[ij]|[A-Za-z])\}/g, texAcc);               // \c{c} \v{s} (braces only)
    // {} is an explicit terminator ("Stra\ss{}e") — accept it OR a non-letter
    // boundary. A bare optional {} before the lookahead would backtrack on
    // \ss{}e and leave the braces in the output.
    s = s.replace(/\\(ss|ae|AE|oe|OE|aa|AA|[oOlLij])(?:\{\}|(?![A-Za-z]))/g, function (m, n) {
      return Object.prototype.hasOwnProperty.call(TEX_LETTER, n) ? TEX_LETTER[n] : m;
    });
    return s.normalize ? s.normalize("NFC") : s;
  }
  // Decode accents only OUTSIDE $...$/$$...$$ math (decoding inside would corrupt \geq etc.).
  function decodeTexText(s) {
    if (!s || s.indexOf("\\") === -1) return s;
    var parts = s.split(/(\$\$[\s\S]*?\$\$|\$[^$]*\$)/); // capture group -> math at odd indices
    for (var i = 0; i < parts.length; i += 2) parts[i] = decodeTexSeg(parts[i]);
    return parts.join("");
  }

  // ---- arXiv (/abs/ citation_* meta card) -------------------------------
  function extractArxiv(doc, url) {
    function metas(name) {
      return Array.from(doc.querySelectorAll('meta[name="' + name + '"]'), function (m) { return m.getAttribute("content") || ""; }).filter(Boolean);
    }
    function domText(sel) { var e = doc.querySelector(sel); return e ? e.textContent.replace(/\s+/g, " ").trim() : ""; }
    // Titles use the same TeX-escaped-accent convention as abstracts; decode
    // outside $...$ so inline math survives for KaTeX.
    var title = decodeTexText((metas("citation_title")[0]) || domText("h1.title"));
    // citation_author is "Last, First" -> render "First Last". Reorder only
    // the exact two-part form: a third segment is a suffix ("King, M. L., III")
    // and reordering would silently drop it — keep those verbatim.
    var authors = metas("citation_author").map(function (a) {
      var p = a.split(","); return p.length === 2 ? (p[1].trim() + " " + p[0].trim()) : a.trim();
    });
    var abs = metas("citation_abstract")[0] || domText("blockquote.abstract").replace(/^Abstract:?\s*/i, "");
    abs = decodeTexText(abs); // \'e -> é etc. in prose; $...$ math left intact for KaTeX
    var id = metas("citation_arxiv_id")[0] || "";
    // citation_* can describe the unversioned work even on a v1 page. The
    // address identifies what was read, including old archive/NNNNNNN IDs.
    var addressed = "";
    try { addressed = (new URL(url).pathname.match(/^\/abs\/((?:\d{4}\.\d{4,5}|[a-z][a-z.-]*\/\d{7})(?:v\d+)?)\/?$/i) || [])[1] || ""; } catch (_) { /* swallow-ok: malformed candidate or page URL is skipped by pure site-rule helper */ }
    if (addressed) id = addressed;
    var date = metas("citation_date")[0] || domText(".dateline").replace(/[\[\]]/g, "").trim();
    var subjects = domText(".subjects");
    var comments = domText(".comments");
    var msc = domText(".msc-classes");
    var doi = domText(".doi a") || domText(".doi");
    var jref = domText(".jref");
    var pdf = addressed ? "https://arxiv.org/pdf/" + addressed : (metas("citation_pdf_url")[0] || (id ? "https://arxiv.org/pdf/" + id : ""));
    var absUrl = id ? "https://arxiv.org/abs/" + id : "";
    if (!abs && !authors.length) return null;
    var html = "";
    if (authors.length) html += "<p><strong>" + escapeHtml(authors.join(", ")) + "</strong></p>";
    // Labeled metadata list (one field per row, scannable) instead of a "·"-crammed run.
    var rows = "";
    function row(label, val) { if (val) rows += "<li><strong>" + escapeHtml(label) + ":</strong> " + escapeHtml(val) + "</li>"; }
    row("arXiv", id); row("Subjects", subjects); row("Submitted", date); row("Comments", comments);
    row("MSC", msc); row("Journal", jref);
    var doiEl = doc.querySelector(".doi a");
    var doiUrl = safeSourceHref(doiEl && doiEl.getAttribute("href"), url);
    if (doi && doiUrl) rows += '<li><strong>DOI:</strong> <a href="' + escapeHtml(doiUrl) + '">' + escapeHtml(doi) + '</a></li>';
    else row("DOI", doi);
    if (rows) html += "<ul>" + rows + "</ul>";
    if (abs) html += "<h2>Abstract</h2><p>" + escapeHtml(abs) + "</p>"; // keeps $...$/$$...$$ → KaTeX
    var htmlPaperUrl = "";
    var baseId = id ? id.replace(/v\d+$/i, "") : "";
    if (baseId) {
      var htmlAnchors = doc.querySelectorAll('a[href*="/html/"]');
      for (var hi = 0; hi < htmlAnchors.length; hi++) {
        var candHref = safeSourceHref(htmlAnchors[hi].getAttribute("href"), url);
        if (!candHref) continue;
        try {
          var hu = new URL(candHref);
          if (hu.hostname === "arxiv.org" && hu.pathname.indexOf("/html/" + baseId) === 0) {
            var rest = hu.pathname.slice(("/html/" + baseId).length);
            if (!rest || /^\/?$/.test(rest) || /^v\d+\/?$/i.test(rest)) {
              htmlPaperUrl = hu.href;
              break;
            }
          }
        } catch (_) { /* swallow-ok: malformed candidate HTML link ignored */ }
      }
    }
    var links = [];
    if (absUrl) links.push('<a href="' + escapeHtml(absUrl) + '">Abstract</a>');
    if (htmlPaperUrl) links.push('<a href="' + escapeHtml(htmlPaperUrl) + '">HTML</a>');
    if (pdf) links.push('<a href="' + escapeHtml(pdf) + '">PDF</a>');
    if (links.length) html += "<p>" + links.join(" · ") + "</p>";
    var docLang = normalizeRuleLang(doc.documentElement && doc.documentElement.getAttribute("lang")) || "en";
    return { contentHtml: html, title: title, math: true, lang: docLang };
  }

  // ---- Lobste.rs (story + nested comment tree) ---------------------------
  function lobstersReplyHtml(node) {
    var head = "<strong>" + escapeHtml(node.author || "Anonymous") + "</strong>";
    if (node.url) head = '<a href="' + escapeHtml(node.url) + '">' + head + "</a>";
    if (node.score > 0) head += escapeHtml(" · " + node.score + (node.score === 1 ? " point" : " points"));
    return "<p>" + head + "</p>" + (node.bodyHtml || "");
  }

  function extractLobsters(doc, url) {
    var title = pickText(doc, [".story a.u-url", "h2.link a.u-url", "h1 a.u-url", "h1"]) || doc.title;
    var parts = [];
    var storyLink = doc.querySelector(".story a.u-url, h2.link a.u-url, h1 a.u-url");
    var storyHref = safeSourceHref(storyLink && storyLink.getAttribute("href"), url);
    if (storyHref) {
      try {
        if (new URL(storyHref).pathname !== new URL(url).pathname) {
          parts.push('<p><a href="' + escapeHtml(storyHref) + '">' + escapeHtml(storyHref) + "</a></p>");
        }
      } catch (_) { /* swallow-ok: malformed URL comparison skipped */ }
    }
    var storyText = doc.querySelector(".story .story_text, .story_text");
    if (storyText && storyText.textContent.trim()) {
      parts.push(cleanBodyHtml(storyText.innerHTML));
    }
    var commentEls = doc.querySelectorAll('.comments .comment[id^="c_"], ol.comments .comment[data-shortid]');
    var replies = [], live = 0, capped = false, globalCap = cfg("HN_COMMENTS_GLOBAL", HN_COMMENTS_GLOBAL);
    for (var i = 0; i < commentEls.length; i++) {
      var c = commentEls[i];
      if (c.closest(".comment_form_container")) continue;
      var depth = 0, p = c.parentElement;
      while (p) {
        if (p.classList && p.classList.contains("comments_subtree")) depth++;
        p = p.parentElement;
      }
      depth = Math.max(0, depth - 1);
      var author = "";
      var uLinks = c.querySelectorAll('.byline a[href^="/~"]');
      for (var ui = 0; ui < uLinks.length; ui++) {
        var ut = (uLinks[ui].textContent || "").trim();
        if (ut) { author = ut; break; }
      }
      var bodyEl = c.querySelector(".details > .comment_text, .comment_text");
      var bodyHtml = bodyEl ? cleanBodyHtml(bodyEl.innerHTML) : "";
      if (!author && !bodyHtml) {
        replies.push({ author: "[deleted]", bodyHtml: "", depth: depth, dead: true });
        continue;
      }
      if (live >= globalCap) { capped = true; break; }
      var cLink = c.querySelector('.byline a[href^="/c/"]');
      var permalink = safeSourceHref(cLink && cLink.getAttribute("href"), url)
        || (c.id ? safeSourceHref("#" + c.id, url) : "");
      var score = parseInt(((c.querySelector(".voters .upvoter") || {}).textContent || "").trim(), 10) || 0;
      var nd = { author: author, bodyHtml: bodyHtml, depth: depth, url: permalink, score: score > 0 ? score : 0 };
      replies.push(nd);
      live++;
    }
    if (live) {
      parts.push("<h2>" + escapeHtml("Comments (" + live + (capped ? "+" : "") + ")") + "</h2>");
      var tree = pruneDeadLeaves(buildDepthTree(replies));
      parts.push(renderThreadHtml(tree, 0, { headFn: lobstersReplyHtml, maxDepth: cfg("HN_MAX_DEPTH", HN_MAX_DEPTH) }));
    }
    if (capped) parts.push("<blockquote><p>" + escapeHtml("Note: only the first " + globalCap + " comments were extracted.") + "</p></blockquote>");
    if (!parts.join("")) return null;
    return { contentHtml: parts.join("\n"), title: title };
  }

  // Flat reply list -> conversation tree (V2EX). replies in floor order:
  // { id, author, floor, mentions:[String], refFloors:[String], parentId?, parentFloor?, bodyHtml, thanks }.
  // Native parentId/parentFloor (V2EX reply-thread styles) takes precedence; an
  // unresolved native parent (e.g. cross-page reply) stays at root with
  // unresolvedParentFloor instead of mis-attaching via @mention. Replies without
  // native parent links fall back to @-target heuristic (exact author@floor that
  // is EARLIER, else that member's most-recent earlier reply).
  // Maps update AFTER each reply, so parents always precede children (acyclic).
  function buildReplyTree(replies) {
    // Object.create(null): usernames/ids/floors are map keys, so "constructor"/"__proto__"
    // must miss instead of hitting Object.prototype.
    var floorMemberToIndex = Object.create(null), lastSeenByMember = Object.create(null);
    var idToIndex = Object.create(null), floorToIndex = Object.create(null);
    /** @type {any[]} */ var nodes = [], /** @type {any[]} */ roots = [];
    for (var k = 0; k < replies.length; k++) {
      var r0 = replies[k];
      nodes.push({
        id: r0.id, author: r0.author, floor: r0.floor,
        mentions: r0.mentions || [], refFloors: r0.refFloors || [],
        parentId: r0.parentId || "", parentFloor: r0.parentFloor || "",
        parentAuthor: "", unresolvedParentFloor: "",
        bodyHtml: r0.bodyHtml, thanks: r0.thanks, children: []
      });
    }
    for (var i = 0; i < replies.length; i++) {
      var r = nodes[i], parentIdx = -1, mentions = r.mentions;
      if (r.parentId || r.parentFloor) {
        var pj;
        if (r.parentId && (pj = idToIndex[r.parentId]) != null && pj < i) parentIdx = pj;
        else if (r.parentFloor && (pj = floorToIndex[r.parentFloor]) != null && pj < i) parentIdx = pj;
        if (parentIdx < 0 && r.parentFloor) r.unresolvedParentFloor = r.parentFloor;
      } else if (mentions.length) {
        // Multiple @-mentions: V2EX Polish treats the LAST-mentioned member as the
        // primary parent, so reverse the arrays and attach to the first that resolves.
        var multi = mentions.length > 1;
        var names = multi ? mentions.slice().reverse() : mentions;
        var floors = multi ? r.refFloors.slice().reverse() : r.refFloors;
        var desiredFloor = floors[0];
        for (var n = 0; n < names.length; n++) {
          var name = names[n], j;
          if (desiredFloor != null && (j = floorMemberToIndex[name + ":" + desiredFloor]) != null && j < i) { parentIdx = j; break; }
          if ((j = lastSeenByMember[name]) != null) { parentIdx = j; break; }
          // neither branch resolved for this name -> try the next name
        }
      }
      if (parentIdx >= 0) {
        r.parentAuthor = nodes[parentIdx].author || "";
        nodes[parentIdx].children.push(r);
      } else {
        roots.push(r);
      }
      lastSeenByMember[r.author] = i;
      floorMemberToIndex[r.author + ":" + r.floor] = i;
      if (r.id) idToIndex[r.id] = i;
      if (r.floor) floorToIndex[r.floor] = i;
    }
    return roots;
  }

  // Strip the leading "@name" of a reply body once nesting makes it redundant.
  // Handles real V2EX `@<a href="/member/..">name</a>` (and `<span class="reply-at">`),
  // `<a href="/member/..">@name</a>`, and plain-text `@name`. When expectedAuthor is
  // provided, strips only if the leading mention matches that parent author.
  /** @param {string} html @param {string=} expectedAuthor @returns {string} */
  function hideRefName(html, expectedAuthor) {
    if (!html) return html;
    var want = expectedAuthor ? String(expectedAuthor).trim().toLowerCase() : "";
    var scratch = inertDoc();
    if (scratch) {
      var tmp = scratch.createElement("div");
      tmp.innerHTML = html;
      while (tmp.firstChild && tmp.firstChild.nodeType === 3 && !(tmp.firstChild.nodeValue || "").trim()) tmp.removeChild(tmp.firstChild);
      var first = tmp.firstChild;
      var foundName = "";
      /** @type {Node[]} */ var toRemove = [];
      if (first && first.nodeType === 1) {
        var firstEl = /** @type {Element} */ (first);
        if (firstEl.tagName === "SPAN" && firstEl.classList && firstEl.classList.contains("reply-at")) {
          var innerA = firstEl.querySelector("a[href^='/member/']");
          if (innerA) {
            foundName = (innerA.textContent || "").trim().replace(/^@/, "");
            toRemove.push(firstEl);
          }
        } else if (firstEl.tagName === "A" && /^\/member\//.test(firstEl.getAttribute("href") || "") && /^@/.test((firstEl.textContent || "").trim())) {
          foundName = (firstEl.textContent || "").trim().slice(1);
          toRemove.push(firstEl);
        }
      } else if (first && first.nodeType === 3) {
        var tv = first.nodeValue || "";
        var next = first.nextSibling;
        if (/^\s*@$/.test(tv) && next && next.nodeType === 1) {
          var nextEl = /** @type {Element} */ (next);
          if (nextEl.tagName === "A" && /^\/member\//.test(nextEl.getAttribute("href") || "")) {
            foundName = (nextEl.textContent || "").trim().replace(/^@/, "");
            toRemove.push(first, nextEl);
          }
        } else {
          var tm = tv.match(/^\s*@([A-Za-z0-9_]+)/);
          if (tm) {
            if (want && tm[1].toLowerCase() !== want) return html;
            first.nodeValue = tv.replace(/^\s*@[A-Za-z0-9_]+[ ,，]?/, "");
            if (!first.nodeValue) tmp.removeChild(first);
            return tmp.innerHTML;
          }
        }
      }
      if (toRemove.length) {
        if (want && foundName.toLowerCase() !== want) return html;
        for (var ri = 0; ri < toRemove.length; ri++) tmp.removeChild(toRemove[ri]);
        while (tmp.firstChild && tmp.firstChild.nodeType === 3) {
          var nv = (tmp.firstChild.nodeValue || "").replace(/^[\s,，]+/, "");
          if (nv) { tmp.firstChild.nodeValue = nv; break; }
          tmp.removeChild(tmp.firstChild);
        }
        return tmp.innerHTML;
      }
      return html;
    }
    var pm = html.match(/^\s*@([A-Za-z0-9_]+)/);
    if (!pm) return html;
    if (want && pm[1].toLowerCase() !== want) return html;
    return html.replace(/^\s*@[A-Za-z0-9_]+[ ,，]?/, "");
  }

  function replyInnerHtml(node, depth) {
    var thanks = Number(node.thanks) || 0;
    var head = "<p><strong>" + escapeHtml("#" + (node.floor || "") + " · " + (node.author || "匿名")) + "</strong>" +
      (node.unresolvedParentFloor ? escapeHtml(" · 回复 #" + node.unresolvedParentFloor) : "") +
      (thanks > 0 ? escapeHtml(" · 感谢 " + thanks) : "") + "</p>";
    var body = node.bodyHtml || "";
    if (depth > 0 && (node.mentions || []).length === 1) body = hideRefName(body, node.parentAuthor);
    return head + body;
  }

  // Beyond maxDepth: render descendants as labeled blocks (no extra blockquote),
  // so deep chains flatten onto the deepest allowed level — never dropped.
  // opts.headFn(node, depth) renders one node's header+body (default = V2EX replyInnerHtml).
  function flattenChildren(nodes, depth, opts) {
    if (!nodes || !nodes.length) return "";
    var headFn = (opts && opts.headFn) || replyInnerHtml;
    var out = "";
    for (var i = 0; i < nodes.length; i++) out += headFn(nodes[i], depth) + flattenChildren(nodes[i].children, depth + 1, opts);
    return out;
  }

  // opts: { headFn?(node,depth)->html, maxDepth?:number }. Defaults render a V2EX thread.
  function renderThreadHtml(nodes, depth, opts) {
    if (!nodes || !nodes.length) return "";
    opts = opts || {};
    var maxDepth = opts.maxDepth != null ? opts.maxDepth : cfg("V2EX_MAX_DEPTH", V2EX_MAX_DEPTH);
    var headFn = opts.headFn || replyInnerHtml;
    var out = "";
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      var children = (depth + 1 >= maxDepth)
        ? flattenChildren(node.children, depth + 1, opts)
        : renderThreadHtml(node.children, depth + 1, opts);
      out += "<blockquote>" + headFn(node, depth) + children + "</blockquote>";
    }
    return out;
  }

  // ---- StackOverflow Discussions: threaded replies ----------------------
  // Replies live flat in #replies-container but nest VISUALLY: each level wraps the
  // child block in a `.flex--item.fl-grow1` ancestor. Depth = count of those ancestors
  // (structural, so it works in the test harness too — no layout/offsetLeft needed).
  function soReplyDepth(reply, container) {
    var d = 0, n = reply.parentElement;
    while (n && n !== container) {
      if (n.classList && n.classList.contains("flex--item") && n.classList.contains("fl-grow1")) d++;
      n = n.parentElement;
    }
    return d;
  }

  // Header for a Discussions reply node (no floor / 感谢 / @-strip — V2EX-specific).
  function soDiscReplyHtml(node) {
    return "<p><strong>" + escapeHtml(node.author || "匿名") + "</strong></p>" + (node.bodyHtml || "");
  }

  // Build a tree from a flat list carrying explicit .depth (document/pre-order).
  // A reply at depth d attaches under the most recent earlier reply at depth d-1.
  function buildDepthTree(replies) {
    /** @type {any[]} */ var roots = [], /** @type {any[]} */ stack = [];
    for (var k = 0; k < replies.length; k++) {
      var r0 = replies[k];
      var nd = { author: r0.author, bodyHtml: r0.bodyHtml, depth: r0.depth || 0, children: [] };
      if (r0.score) nd.score = r0.score;
      if (r0.url) nd.url = r0.url;
      if (r0.dead) nd.dead = true; // HN placeholder rows; pruned later when childless
      var d = nd.depth;
      if (d === 0 || !stack[d - 1]) roots.push(nd);
      else stack[d - 1].children.push(nd);
      stack[d] = nd;
      stack.length = d + 1; // drop deeper levels so later shallower replies don't mis-attach
    }
    return roots;
  }

  function collapseName(s) { return String(s == null ? "" : s).replace(/\s+/g, "").toLowerCase(); }

  // SO comment body -> single line: block boundaries to spaces, drop block wrappers,
  // keep inline tags (<a>/<code>/<em>/<strong>), collapse whitespace.
  function soFlatten(html) {
    if (!html) return "";
    var s = html.replace(/<\/(p|div)>/gi, " ").replace(/<br\s*\/?>/gi, " ").replace(/<(p|div)\b[^>]*>/gi, "");
    return s.replace(/\s+/g, " ").trim();
  }

  // Leading @target of a comment <li>, or null. Prefers the first-child anchor's
  // /users/<id> (collision-free); falls back to a leading "@name" text token.
  function soCommentTarget(li) {
    var copy = li.querySelector(".comment-copy") || li.querySelector(".comment-body");
    if (!copy) return null;
    var a = copy.firstElementChild;
    if (a && a.tagName === "A" && /^@/.test((a.textContent || "").trim())) {
      var href = a.getAttribute("href") || "";
      var m = href.match(/\/users\/(\d+)/);
      return { uid: m ? m[1] : null, name: collapseName((a.textContent || "").replace(/^@/, "")) };
    }
    var tm = (copy.textContent || "").trim().match(/^@([^\s,.:;!?]+)/);
    return tm ? { uid: null, name: collapseName(tm[1]) } : null;
  }

  // One post's comments -> indented <ul>. @-replies nest one level under the earlier
  // TOP-LEVEL commenter they address. Caps: per-post + page-global (counts every comment
  // in display order, parents + children). counters = { total, capped } threaded by caller.
  function soCommentsHtml(postEl, doc, counters) {
    if (!postEl) return "";
    var container = postEl.querySelector(".comments");
    if (!container) return "";
    var rows = container.querySelectorAll(".comments-list > li.comment");
    if (!rows.length) rows = container.querySelectorAll("li.comment");
    if (!rows.length) return "";
    var perPost = cfg("SO_COMMENTS_PER_POST", SO_COMMENTS_PER_POST);
    var globalCap = cfg("SO_COMMENTS_GLOBAL", SO_COMMENTS_GLOBAL);

    /** @type {any[]} */
    var items = [];
    for (var i = 0; i < rows.length; i++) {
      var li = rows[i];
      var copy = li.querySelector(".comment-copy") || li.querySelector(".comment-body");
      var userEl = li.querySelector(".comment-user");
      var author = userEl ? (userEl.textContent || "").trim() : "";
      var um = (userEl ? (userEl.getAttribute("href") || "") : "").match(/\/users\/(\d+)/);
      var scoreEl = li.querySelector(".comment-score") || li.querySelector("span.cool");
      var score = scoreEl ? parseInt((scoreEl.textContent || "").replace(/[^\d]/g, ""), 10) : 0;
      var bodyHtml = soFlatten(copy ? copy.innerHTML : "");
      if (!bodyHtml && !author) continue; // skip non-comment li.comment rows (add-comment form / JS templates)
      items.push({
        author: author, authorKey: collapseName(author), uid: um ? um[1] : null,
        bodyHtml: bodyHtml, score: score > 0 ? score : 0,
        target: soCommentTarget(li), children: [], rendered: false
      });
    }

    var topByName = Object.create(null), topByUid = Object.create(null), /** @type {any[]} */ roots = []; // username keys — no prototype hits
    for (var k = 0; k < items.length; k++) {
      var c = items[k], parent = -1;
      if (c.target) {
        var self = (c.target.uid && c.target.uid === c.uid) || (c.target.name && c.target.name === c.authorKey);
        if (!self) {
          if (c.target.uid != null && topByUid[c.target.uid] != null) parent = topByUid[c.target.uid];
          else if (c.target.name != null && topByName[c.target.name] != null) parent = topByName[c.target.name];
        }
      }
      if (parent >= 0) items[parent].children.push(c);
      else { roots.push(c); topByName[c.authorKey] = k; if (c.uid != null) topByUid[c.uid] = k; }
    }

    var perPostRendered = 0;
    for (var d = 0; d < items.length; d++) {
      if (counters.total >= globalCap) { counters.capped = true; continue; }
      if (perPostRendered >= perPost) continue;
      items[d].rendered = true; perPostRendered++; counters.total++;
    }
    if (perPostRendered === 0) return "";

    function liOf(c) {
      var sc = c.score > 0 ? escapeHtml(" · " + c.score) : "";
      var h = "<li><strong>" + escapeHtml(c.author || "匿名") + "</strong>: " + c.bodyHtml + sc;
      var kids = "";
      for (var x = 0; x < c.children.length; x++) if (c.children[x].rendered) kids += liOf(c.children[x]);
      if (kids) h += "<ul>" + kids + "</ul>";
      return h + "</li>";
    }
    var lis = "";
    for (var r2 = 0; r2 < roots.length; r2++) if (roots[r2].rendered) lis += liOf(roots[r2]);

    var showMore = 0, link = postEl.querySelector(".js-show-link");
    if (link) { var mm = (link.textContent || "").match(/(\d+)/); if (mm) showMore = parseInt(mm[1], 10); }
    // Page-collapsed comments (show-link) and locally capped LOADED comments
    // are disjoint sets — sum them, don't take the max, or the note
    // undercounts whenever both are nonzero.
    var more = showMore + Math.max(0, items.length - perPostRendered);
    var moreLi = more > 0 ? "<li><em>" + escapeHtml("… and " + more + " more comments") + "</em></li>" : "";
    if (!lis && !moreLi) return "";
    return "<p><strong>Comments</strong></p><ul>" + lis + moreLi + "</ul>";
  }

  // ---- framework ---------------------------------------------------------

  function hostMatches(pattern, hostname) {
    return hostname === pattern || hostname.endsWith("." + pattern);
  }

  function matchRule(m, doc, url) {
    if (!m) return false;
    var hostname;
    try { hostname = new URL(url).hostname; } catch (_) { /* swallow-ok: malformed candidate or page URL is skipped by pure site-rule helper */  return false; }
    if (m.host && !hostMatches(m.host, hostname)) return false;       // cheap first
    if (m.url && !m.url.test(url)) return false;                       // then regex
    if (typeof m.test === "function") { try { if (!m.test(doc, url)) return false; } catch (_) { /* swallow-ok: malformed candidate or page URL is skipped by pure site-rule helper */  return false; } }
    return true;
  }

  // Ordered: answer-permalink before question (a permalink URL contains /question/).
  // NOTE: zhuanlan.zhihu.com suffix-matches the "zhihu.com" host gate; only the Zhihu
  // URL regexes keep /p/<id> falling through to zhihu-zhuanlan — don't broaden them.
  var SITE_RULES = [
    { id: "zhihu-answer",   source: "self", lastVerified: "2026-06-05", driftCheck: "manual",
      match: { host: "zhihu.com", url: /\/question\/\d+\/answer\/\d+/ }, extract: extractZhihuAnswer },
    { id: "zhihu-question", source: "self", lastVerified: "2026-06-05", driftCheck: "manual",
      // /answers/<sort> is the answer-sort path variant of the same page; other
      // sub-paths (/log, /answer/<id>) must still fall through.
      match: { host: "zhihu.com", url: /\/question\/\d+(?:\/answers\/[\w-]+)?\/?(?:[?#].*)?$/ }, extract: extractZhihuQuestion },
    { id: "zhihu-zhuanlan", source: "self", lastVerified: "2026-06-05", driftCheck: "manual",
      match: { host: "zhuanlan.zhihu.com", url: /\/p\/\d+/ }, extract: extractZhihuArticle }
    ,{ id: "stackoverflow", source: "json-ld+self", forum: true, lastVerified: "2026-06-06", driftCheck: "auto",
       sampleUrl: "https://stackoverflow.com/questions/11227809", match: { host: "stackoverflow.com", url: /\/questions\/\d+/ }, extract: function (d) { return extractStackOverflow(d); } }
    ,{ id: "stackexchange", source: "json-ld+self", forum: true, lastVerified: "2026-06-06", driftCheck: "auto",
       sampleUrl: "https://math.stackexchange.com/questions/1", match: { host: "stackexchange.com", url: /\/questions\/\d+/ }, extract: function (d) { return extractStackOverflow(d); } }
    ,{ id: "v2ex",  source: "self", forum: true, lastVerified: "2026-12-07", driftCheck: "auto",
       sampleUrl: "https://v2ex.com/t/1030069", match: { host: "v2ex.com", url: /\/t\/\d+/ }, extract: extractV2ex }
    ,{ id: "arxiv", source: "self", lastVerified: "2026-10-24", driftCheck: "auto",
       sampleUrl: "https://arxiv.org/abs/1706.03762v1", match: { host: "arxiv.org", url: /\/abs\// }, extract: extractArxiv }
    ,{ id: "hackernews", source: "self", forum: true, lastVerified: "2026-12-06", driftCheck: "manual",
       sampleUrl: "https://news.ycombinator.com/item?id=8863", match: { host: "news.ycombinator.com", url: /\/item\?id=\d+/ }, extract: extractHackerNews }
    ,{ id: "lobsters", source: "self", forum: true, lastVerified: "2026-12-06", driftCheck: "manual",
       sampleUrl: "https://lobste.rs/s/zr7ndo/my_second_hand_5g_router_came_with", match: { host: "lobste.rs", url: /\/s\/[a-z0-9]+/i }, extract: extractLobsters }
    ,{ id: "github-discussion", source: "self", forum: true, lastVerified: "2026-10-24", driftCheck: "auto",
       sampleUrl: "https://github.com/nextauthjs/next-auth/discussions/3940",
       match: { host: "github.com", url: /^https:\/\/github\.com\/[^/?#]+\/[^/?#]+\/discussions\/\d+\/?(?:[?#].*)?$/ }, extract: extractGithubDiscussion }
    ,{ id: "x-status", source: "self", lastVerified: "2026-07-09", driftCheck: "manual",
       sampleUrl: "", match: { host: "x.com", url: /\/status\/\d+/ }, extract: extractTwitterStatus }
    ,{ id: "twitter-status", source: "self", lastVerified: "2026-07-09", driftCheck: "manual",
       sampleUrl: "", match: { host: "twitter.com", url: /\/status\/\d+/ }, extract: extractTwitterStatus }
  ];

  function applySiteRule(doc, url) {
    for (var i = 0; i < SITE_RULES.length; i++) {
      var rule = SITE_RULES[i];
      if (!matchRule(rule.match, doc, url)) continue;
      var out = null;
      try { out = rule.extract(doc, url); } catch (_) { /* swallow-ok: site-rule extractor error falls back to generic Defuddle extraction */  out = null; }
      if (out && out.error) return { id: rule.id, error: out.error, url: url };
      if (out && out.contentHtml) {
        var docLang = normalizeRuleLang(doc && doc.documentElement && doc.documentElement.getAttribute("lang"));
        return {
          id: rule.id,
          contentHtml: out.contentHtml,
          title: out.title || doc.title || "",
          url: url,
          math: !!out.math || pbpContentHasMath(out.contentHtml),
          forum: !!rule.forum,
          lang: normalizeRuleLang(out.lang) || docLang
        };
      }
      break; // matched site but produced nothing → fall back to Defuddle
    }
    return null;
  }

  // Expose for the injected inline func (page isolated world) + test harness.
  var g = /** @type {any} */ (typeof globalThis !== "undefined" ? globalThis : (typeof window !== "undefined" ? window : self));
  g.SITE_RULES = SITE_RULES;
  g.matchRule = matchRule;
  g.applySiteRule = applySiteRule;
  g.pbpSiteRuleText = pbpSiteRuleText;
  g.pbpContentHasMath = pbpContentHasMath;
  g.pbpNormalizeRuleLang = normalizeRuleLang;
  g.pbpNormalizeLazyImages = pbpNormalizeLazyImages;
  g.pbpUpgradeSrcsetImages = pbpUpgradeSrcsetImages;
  g.buildReplyTree = buildReplyTree;
  g.buildDepthTree = buildDepthTree;
  g.renderThreadHtml = renderThreadHtml;
  g.soCommentsHtml = soCommentsHtml;
})();

// ---- Pre-Defuddle normalize (generic; NOT a per-site rule) ----
// Defuddle's code-block standardizer rebuilds every <pre> and keeps the
// language only when it hits its ~90-entry allowlist — "mermaid" is not in
// it, so class="language-mermaid" dies during extraction. Its language
// detector reads data-lang FIRST and unrestricted; stamping the attribute up
// front carries the language through the rebuild (md-convert's
// preformattedCode rule already reads data-lang as a fallback). Runs on the
// CLONED document popup.js/background.js hand to Defuddle — never the live
// page DOM.
function _pbpHasMermaidClassToken(el) {
  const cls = el && el.getAttribute ? (el.getAttribute("class") || "") : "";
  return /(?:^|\s)language-mermaid(?:\s|$)/i.test(cls);
}

function _pbpIsMermaidToken(val) {
  return String(val || "").trim().toLowerCase() === "mermaid";
}

function _pbpExplicitOtherLang(code) {
  if (!code || !code.getAttribute) return false;
  const cls = code.getAttribute("class") || "";
  const m = cls.match(/(?:^|\s)language-(\S+)(?:\s|$)/i);
  if (m && m[1] && m[1].toLowerCase() !== "mermaid") return true;
  const dl = (code.getAttribute("data-lang") || code.getAttribute("data-language") || "").trim().toLowerCase();
  return !!dl && dl !== "mermaid";
}

function _pbpHasRealSvg(el) {
  if (!el || !el.querySelectorAll) return false;
  return Array.from(el.querySelectorAll("svg")).some((s) => {
    if (s.getAttribute && s.getAttribute("aria-hidden") === "true") return false;
    if (_pbpInsideHiddenViewerWrapper(s, el)) return false;
    if (s.closest && s.closest(".js-render-enrichment-loader, .js-render-bar, clipboard-copy")) return false;
    const cls = typeof s.className === "string" ? s.className : (s.getAttribute("class") || "");
    return !/(?:^|\s)(?:octicon|octospinner|anim-rotate)(?:\s|$)/.test(cls);
  });
}

function _pbpIsExplicitMermaidPre(pre) {
  if (!pre || pre.tagName !== "PRE") return false;
  const code = pre.querySelector("code");
  if (code && _pbpExplicitOtherLang(code)) return false;
  if (code && (
    _pbpHasMermaidClassToken(code) ||
    _pbpIsMermaidToken(code.getAttribute("data-lang")) ||
    _pbpIsMermaidToken(code.getAttribute("data-language"))
  )) return true;
  return (
    _pbpHasMermaidClassToken(pre) ||
    _pbpIsMermaidToken(pre.getAttribute("lang")) ||
    _pbpIsMermaidToken(pre.getAttribute("data-lang")) ||
    _pbpIsMermaidToken(pre.getAttribute("data-language"))
  );
}

function _pbpExtractPreservedText(el, isPre) {
  if (!el) return "";
  if (!el.querySelector || !el.querySelector("br, .line")) return el.textContent || "";
  const preMode = typeof isPre === "boolean" ? isPre : (el.tagName === "PRE" || !!(el.closest && el.closest("pre")));
  const doc = el.ownerDocument || document;
  const clone = el.cloneNode(true);
  if (preMode) {
    clone.querySelectorAll("br").forEach((br) => {
      br.replaceWith(doc.createTextNode("\n"));
    });
  } else {
    // In non-<pre> containers (e.g., <div class="mermaid">), HTML source newlines
    // immediately following <br> collapse in normal flow; avoid turning <br>\n
    // into a blank line that breaks whitespace-sensitive diagrams (mindmap/kanban).
    const brs = Array.from(clone.querySelectorAll("br"));
    for (let i = 0; i < brs.length; i++) {
      const br = brs[i];
      const nextBr = brs[i + 1] || null;
      const r = doc.createRange();
      r.setStartAfter(br);
      if (nextBr) r.setEndBefore(nextBr);
      else r.setEnd(clone, clone.childNodes.length);
      if (/^[ \t]*\r?\n/.test(r.toString())) br.remove();
      else br.replaceWith(doc.createTextNode("\n"));
    }
  }
  const lines = Array.from(clone.querySelectorAll(".line"))
    .filter((ln) => !ln.parentElement || !ln.parentElement.closest(".line"));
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
  return clone.textContent || "";
}

function _pbpReadGithubMermaidAttrs(node) {
  if (!node || !node.getAttribute) return "";
  const plain = node.getAttribute("data-plain");
  if (typeof plain === "string" && plain.trim()) return plain.replace(/\r\n?/g, "\n").trim();
  const rawJson = node.getAttribute("data-json");
  if (typeof rawJson === "string" && rawJson.trim()) {
    try {
      const parsed = JSON.parse(rawJson);
      if (parsed && typeof parsed.data === "string" && parsed.data.trim()) {
        return parsed.data.replace(/\r\n?/g, "\n").trim();
      }
    } catch (_) { /* swallow-ok: malformed data-json falls through to raw <pre> or leaves original DOM */ }
  }
  return "";
}

function _pbpInsideHiddenViewerWrapper(el, boundary) {
  let cur = el;
  while (cur && cur !== boundary) {
    if (cur.nodeType === 1 && cur.hasAttribute("hidden")) {
      const cls = cur.getAttribute("class") || "";
      if (/(?:^|\s)(?:render-viewer-wrapper|js-render-enrichment-target)(?:\s|$)/.test(cls)) return true;
    }
    cur = cur.parentElement;
  }
  return false;
}

function _pbpReadGithubMermaidRawPre(node) {
  if (!node || !node.querySelectorAll) return "";
  const findRawPre = (scope) => {
    if (!scope || !scope.querySelectorAll) return null;
    for (const pre of scope.querySelectorAll("pre")) {
      if (scope === node && _pbpInsideHiddenViewerWrapper(pre, node)) continue;
      if (_pbpIsExplicitMermaidPre(pre)) return pre;
    }
    return null;
  };
  let rawPre = findRawPre(node);
  if (!rawPre) {
    for (const tpl of node.querySelectorAll("template")) {
      if (_pbpInsideHiddenViewerWrapper(tpl, node)) continue;
      if (tpl.content) {
        rawPre = findRawPre(tpl.content);
        if (rawPre) break;
      }
    }
  }
  if (rawPre) {
    const src = _pbpExtractPreservedText(rawPre.querySelector("code") || rawPre, true).replace(/\r\n?/g, "\n").trim();
    if (src) return src;
  }
  return "";
}

function _pbpIsGithubChromeNode(node, preCounter) {
  if (!node) return true;
  if (node.nodeType === 3) return !/\S/.test(node.nodeValue || "");
  if (node.nodeType !== 1) return true;
  const tag = node.tagName;
  if (tag === "IFRAME" || tag === "TEMPLATE" || tag === "SCRIPT" || tag === "STYLE" || tag === "BUTTON" || tag === "CLIPBOARD-COPY" || tag === "TOOL-TIP") return true;
  if (tag === "PRE") {
    if (!_pbpIsExplicitMermaidPre(node)) return false;
    preCounter.count += 1;
    return preCounter.count <= 1;
  }
  const cls = node.getAttribute("class") || "";
  if (/(?:^|\s)(?:js-render-enrichment-loader|js-render-bar|render-viewer|render-viewer-error|render-viewer-fatal)(?:\s|$)/.test(cls)) return true;
  if (/(?:^|\s)js-render-enrichment-target(?:\s|$)/.test(cls)) {
    const isVisibleTarget = !node.hasAttribute("hidden") && !(node.closest && node.closest("[hidden], template"));
    if (isVisibleTarget && !node.querySelector("pre") && (_pbpReadGithubMermaidAttrs(node) || _pbpReadGithubMermaidRawPre(node))) {
      preCounter.count += 1;
      if (preCounter.count > 1) return false;
    }
    return Array.from(node.childNodes || []).every((c) => _pbpIsGithubChromeNode(c, preCounter));
  }
  if (tag === "DIV" || tag === "SPAN" || /(?:^|\s)(?:render-viewer-wrapper|render-plaintext-hidden)(?:\s|$)/.test(cls)) {
    return Array.from(node.childNodes || []).every((c) => _pbpIsGithubChromeNode(c, preCounter));
  }
  return false;
}

function _pbpContainerIsPureGithubChrome(container) {
  const counter = { count: 0 };
  return Array.from(container.childNodes || []).every((c) => _pbpIsGithubChromeNode(c, counter));
}

function _pbpStripConflictingPreMermaidAttrs(pre) {
  if (_pbpIsMermaidToken(pre.getAttribute("data-lang"))) pre.removeAttribute("data-lang");
  if (_pbpIsMermaidToken(pre.getAttribute("data-language"))) pre.removeAttribute("data-language");
  if (_pbpIsMermaidToken(pre.getAttribute("lang"))) pre.removeAttribute("lang");
}

function _pbpPickMediaWiki2xSrc(srcset) {
  const toks = String(srcset || "").trim().split(/\s+/);
  let pendingUrl = null;
  const best = {
    le2: /** @type {{ url: string, d: number } | null} */ (null),
    gt2: /** @type {{ url: string, d: number } | null} */ (null)
  };
  const record = (url, d) => {
    if (!url || !(d > 1)) return;
    if (d <= 2) {
      if (!best.le2 || d > best.le2.d) best.le2 = { url, d };
    } else if (!best.gt2 || d < best.gt2.d) {
      best.gt2 = { url, d };
    }
  };
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i].replace(/^,+|,+$/g, "");
    if (!t) continue;
    const xm = t.match(/^([\d.]+)x$/i);
    if (xm) {
      if (pendingUrl) {
        record(pendingUrl, parseFloat(xm[1]));
        pendingUrl = null;
      }
      continue;
    }
    if (/^[\d.]+[wh]$/i.test(t)) {
      pendingUrl = null;
      continue;
    }
    const fused = t.match(/^([\d.]+)x,(.+)$/i);
    if (fused) {
      if (pendingUrl) record(pendingUrl, parseFloat(fused[1]));
      pendingUrl = fused[2];
      continue;
    }
    const fusedWh = t.match(/^([\d.]+[wh]),(.+)$/i);
    if (fusedWh) {
      pendingUrl = fusedWh[2];
      continue;
    }
    pendingUrl = t;
  }
  const win = best.le2 || best.gt2;
  return win ? win.url : "";
}

// Defuddle 0.19.4 collects small images across the whole clone and removes
// every occurrence of each matching source. Keep its normal icon/placeholder
// filters, but don't let a navigation thumbnail take the article photo with it.
function _pbpPrepareArticleImages(root) {
  const keep = new Set(), small = [];
  const pixels = n => n === Infinity || (n >= 12 && n <= 8192);
  const positive = value => {
    const n = Number.parseInt(value, 10);
    return n > 0 ? n : Infinity;
  };
  for (const img of root.querySelectorAll("img")) {
    const key = img.getAttribute("data-src") || img.getAttribute("src") ||
      img.getAttribute("srcset") || img.getAttribute("data-srcset");
    if (!key) continue;
    const style = img.hasAttribute("style") ? img.style : null;
    const dimension = name => Math.min(positive(img.getAttribute(name)), positive(style?.[name]));
    const w = dimension("width"), h = dimension("height");
    if (Math.min(w, h) >= 33) { keep.add(key); continue; }
    const link = img.closest("a[href]");
    const text = img.closest("p,li");
    const labelled = (img.getAttribute("alt") || "").trim();
    // Rescue only unambiguous pixel sizes in prose or a labelled image link.
    // A percent, em, hidden sprite or tiny tracking beacon is not such a hint.
    if (labelled && pixels(w) && pixels(h) && (link || text?.textContent.trim()) &&
        style?.display !== "none" && style?.visibility !== "hidden" && style?.opacity !== "0" &&
        !img.closest("nav,header,footer,aside,button,figure,table,pre,code,[hidden],[aria-hidden=true],[role=presentation]") &&
        ["width", "height"].every(name => [style?.[name], img.getAttribute(name)].every(value =>
          !value || (/^\s*\d+(?:px)?\s*$/.test(value) && Number.parseInt(value, 10) >= 12)))) {
      // This allowlisted attribute survives the extractor, like pbp-infobox.
      // Only bounded integers cross the bridge, never arbitrary CSS or URLs.
      img.setAttribute("data-callout-title", "pbp-size:" + (w === Infinity ? 0 : w) + "x" + (h === Infinity ? 0 : h));
      // After the lazy/srcset pass a canonical source is available. Defuddle
      // would otherwise infer a small width from the 1x URL or border-width.
      for (const name of ["width", "height", "style"]) img.removeAttribute(name);
      if (img.getAttribute("src")) {
        img.removeAttribute("srcset");
        img.removeAttribute("data-srcset");
      }
      keep.add(key);
    } else {
      small.push([key, img]);
    }
  }
  for (const [key, img] of small) {
    if (keep.has(key) && !img.matches(".latex,.tex,[data-latex],[data-math]")) img.remove();
  }
}

function pbpPreDefuddleNormalize(root, baseHref) {
  if (!root || !root.querySelectorAll) return;
  try {
    // Site-rule fragments skip Defuddle. Only touch the full document clone.
    if (root.nodeType === 9) {
      _pbpPrepareArticleImages(root);
      // Defuddle keeps horizontal align, but drops valign even in layout tables.
      for (const cell of root.querySelectorAll('td[valign="top" i], th[valign="top" i]')) {
        cell.setAttribute("data-callout-title", "pbp-valign-top");
      }
    }
    // 1) GitHub dedicated Mermaid enrichment containers (<section data-type="mermaid">).
    // Scoped strictly to visible GitHub enrichment containers (never hidden draft
    // sections, generic prose wrappers, nested containers, or real rendered <svg>).
    Array.from(root.querySelectorAll('[data-type="mermaid"]')).forEach((sec) => {
      try {
        if (!sec.isConnected && !sec.parentNode) return;
        if (sec.hasAttribute("hidden") || (sec.closest && sec.closest("[hidden], template"))) return;
        if (sec.querySelector('[data-type="mermaid"]')) return;
        const secCls = sec.getAttribute("class") || "";
        const isGhSection = /(?:^|\s)(?:js-render-needs-enrichment|render-needs-enrichment|render-shell|render-container)(?:\s|$)/.test(secCls);
        const ghTarget = Array.from(sec.querySelectorAll(".js-render-enrichment-target")).find((t) => {
          if (t.closest('[data-type="mermaid"]') !== sec) return false;
          return !t.hasAttribute("hidden") && !(t.closest && t.closest("[hidden], template"));
        }) || null;
        if (!isGhSection && !ghTarget) return;
        if (_pbpHasRealSvg(sec)) {
          if (isGhSection) sec.querySelectorAll(".js-render-enrichment-loader").forEach((el) => el.remove());
          return;
        }
        const secPure = _pbpContainerIsPureGithubChrome(sec);
        const targetPure = !!(ghTarget && _pbpContainerIsPureGithubChrome(ghTarget));
        if (!secPure && !targetPure) return;
        let src = "";
        if (ghTarget && targetPure) src = _pbpReadGithubMermaidAttrs(ghTarget);
        if (!src && secPure) src = _pbpReadGithubMermaidAttrs(sec);
        if (!src && ghTarget && targetPure) src = _pbpReadGithubMermaidRawPre(ghTarget);
        if (!src && secPure) src = _pbpReadGithubMermaidRawPre(sec);
        if (!src) return;
        const doc = sec.ownerDocument || document;
        const pre = doc.createElement("pre");
        const code = doc.createElement("code");
        code.setAttribute("data-lang", "mermaid");
        code.textContent = src;
        pre.appendChild(code);
        if (secPure) {
          sec.replaceWith(pre);
        } else if (ghTarget && targetPure) {
          ghTarget.replaceWith(pre);
          Array.from(sec.children || []).forEach((c) => {
            if (c === pre) return;
            const cCls = c.getAttribute ? (c.getAttribute("class") || "") : "";
            if (c.tagName === "IFRAME" || /(?:^|\s)(?:js-render-enrichment-loader|js-render-bar|render-viewer-error|render-viewer-fatal)(?:\s|$)/.test(cCls)) {
              c.remove();
            }
          });
        }
      } catch (_) { /* swallow-ok: isolate per-diagram normalization failure so sibling diagrams still convert */ }
    });

    // 2) Standard <pre> blocks carrying explicit Mermaid language markers.
    // Preserves child DOM nodes (<br>, span.line, syntax highlight spans) in place
    // so Defuddle's code-block standardizer keeps real line breaks intact.
    Array.from(root.querySelectorAll("pre")).forEach((pre) => {
      try {
        const code = pre.querySelector("code");
        if (code && _pbpExplicitOtherLang(code)) {
          _pbpStripConflictingPreMermaidAttrs(pre);
          return;
        }
        if (!_pbpIsExplicitMermaidPre(pre)) return;
        if (code) {
          code.setAttribute("data-lang", "mermaid");
          const cCls = code.getAttribute("class") || "";
          if (/(?:^|\s)language-mermaid(?:\s|$)/i.test(cCls)) {
            code.setAttribute("class", cCls.replace(/(^|\s)language-mermaid(?=\s|$)/gi, "$1language-mermaid"));
          }
        } else {
          const doc = pre.ownerDocument || document;
          const wrap = doc.createElement("code");
          wrap.setAttribute("data-lang", "mermaid");
          while (pre.firstChild) wrap.appendChild(pre.firstChild);
          pre.appendChild(wrap);
        }
        pre.setAttribute("data-lang", "mermaid");
      } catch (_) { /* swallow-ok: isolate per-pre normalization failure */ }
    });

    // 3) Unrendered <div class="mermaid">graph…</div> or <pre class="mermaid">
    // (startOnLoad pages where the mermaid script never ran, CDN blocked, etc.).
    // Rendered containers with a real SVG child are left for md-convert's inline-svg pass.
    Array.from(root.querySelectorAll("div.mermaid, pre.mermaid")).forEach((d) => {
      try {
        if (_pbpHasRealSvg(d)) return;
        const doc = d.ownerDocument || document;
        if (d.tagName === "PRE") {
          const code = d.querySelector("code");
          if (code && _pbpExplicitOtherLang(code)) {
            _pbpStripConflictingPreMermaidAttrs(d);
            return;
          }
          if (!(d.textContent || "").trim()) return;
          if (code) {
            code.setAttribute("data-lang", "mermaid");
          } else {
            const wrap = doc.createElement("code");
            wrap.setAttribute("data-lang", "mermaid");
            while (d.firstChild) wrap.appendChild(d.firstChild);
            d.appendChild(wrap);
          }
          d.setAttribute("data-lang", "mermaid");
          return;
        }
        if (d.hasAttribute("hidden") || (d.closest && d.closest("[hidden], template"))) return;
        const text = _pbpExtractPreservedText(d, false).trim();
        if (!text) return;
        const pre = doc.createElement("pre");
        const code = doc.createElement("code");
        code.setAttribute("data-lang", "mermaid");
        code.textContent = text;
        pre.appendChild(code);
        d.replaceWith(pre);
      } catch (_) { /* swallow-ok: isolate per-mermaid container failure */ }
    });

    // 4) Sphinx cross-references: Defuddle 0.19.4 strips `a[href^="#"][class*="ref" i]`
    // to clean footnote links, which substring-matches Sphinx's `a.reference.internal`
    // and deletes API names from summary tables and prose. Strip only the `reference`
    // token on non-footnote internal links carrying visible text.
    Array.from(root.querySelectorAll('a.reference.internal[href^="#"]')).forEach((a) => {
      try {
        if (a.classList.contains("footnote-reference") || a.classList.contains("fn-backref") || a.classList.contains("headerlink")) return;
        if (a.closest && a.closest(".footnote, aside.footnote, [role='doc-footnote']")) return;
        const href = a.getAttribute("href") || "";
        if (href.length <= 1 || !(a.textContent || "").trim()) return;
        a.classList.remove("reference");
        if (!a.classList.length) a.removeAttribute("class");
      } catch (_) { /* swallow-ok: isolate per-anchor Sphinx normalization failure */ }
    });

    // 5) LaTeXML figures (arXiv HTML): promote `<object type="image/svg+xml" data="...">`
    // diagrams to `<img>` so SVG figures survive Defuddle/Turndown, and wrap each
    // panel of a multi-image non-table `figure.ltx_figure` in its own `<figure>` so
    // neither Defuddle's intra-figure deduplicator nor its consecutive same-alt
    // deduplicator (`alt="Refer to caption"`) drops side-by-side right/bottom panels.
    Array.from(root.querySelectorAll('figure.ltx_figure object[type="image/svg+xml"][data]')).forEach((obj) => {
      try {
        if (obj.querySelector("img")) return;
        const dataAttr = (obj.getAttribute("data") || "").trim();
        if (!dataAttr || /^(?:javascript|vbscript|data|blob):/i.test(dataAttr)) return;
        const doc = obj.ownerDocument || document;
        const img = doc.createElement("img");
        img.setAttribute("src", dataAttr);
        img.setAttribute("alt", (obj.getAttribute("title") || obj.textContent || "Refer to caption").replace(/\s+/g, " ").trim() || "Refer to caption");
        obj.replaceWith(img);
      } catch (_) { /* swallow-ok: isolate per-object LaTeXML SVG promotion failure */ }
    });
    // An HTML parser closes <p> before a nested block. Flatten only prose
    // wrappers, leaving captions with real structures in their own figure.
    const captionParagraph = (cap) => {
      if (cap.querySelector("ul, ol, dl, pre, blockquote, table, figure, section, aside, details")) return null;
      const p = cap.ownerDocument.createElement("p");
      const em = cap.ownerDocument.createElement("em");
      for (const line of Array.from(cap.querySelectorAll("p, div")).reverse()) line.replaceWith(...line.childNodes, " ");
      em.append(...cap.childNodes);
      p.appendChild(em);
      return p;
    };
    Array.from(root.querySelectorAll("figure.ltx_figure")).forEach((fig) => {
      try {
        if (fig.parentElement && fig.parentElement.closest && fig.parentElement.closest("figure.ltx_figure")) return;
        if (fig.querySelector("table")) return;
        const imgs = Array.from(fig.querySelectorAll("img"));
        if (imgs.length < 2) return;
        const doc = fig.ownerDocument || document;
        const wrap = doc.createElement("div");
        wrap.setAttribute("class", "ltx-multi-figure");
        imgs.forEach((img) => {
          const panelFig = doc.createElement("figure");
          panelFig.appendChild(img.cloneNode(true));
          wrap.appendChild(panelFig);
        });
        const cap = Array.from(fig.querySelectorAll("figcaption")).find((c) => c.closest("figure") === fig);
        if (cap && (cap.textContent || "").trim()) {
          const cp = captionParagraph(cap);
          if (!cp) return;
          wrap.appendChild(cp);
        }
        fig.replaceWith(wrap);
      } catch (_) { /* swallow-ok: isolate per-figure LaTeXML normalization failure */ }
    });

    // Defuddle flattens an image's figcaption into text, concatenating
    // presentation MathML and the TeX annotation. Keep a math-bearing
    // caption as the following paragraph until htmlToMarkdown puts it back.
    // Defuddle drops an empty caption and then deletes a first image that
    // matches og:image. A zero-width placeholder survives cover detection
    // and is stripped by Defuddle before it returns the article.
    for (const cap of root.querySelectorAll("figure > figcaption")) {
      if (!cap.querySelector("math")) continue;
      const fig = cap.parentElement;
      if (fig.querySelectorAll("img").length !== 1 || fig.querySelector("table")) continue;
      const p = captionParagraph(cap);
      if (!p) continue;
      cap.textContent = "\u200b";
      fig.after(p);
    }

    // 6) GitHub React Issue comments: populate missing `relative-time[datetime]` from
    // rendered text using calendar-UTC midnight for date-only values (preventing local
    // timezone day rollback in UTC+ zones) and preserve each comment's own
    // `#issuecomment-<id>` permalink inside `.markdown-body` so per-comment links
    // survive Defuddle's comment-tree builder.
    Array.from(root.querySelectorAll(".react-issue-comment")).forEach((comment) => {
      try {
        const doc = comment.ownerDocument || document;
        const rt = comment.querySelector("relative-time");
        if (rt && !rt.getAttribute("datetime")) {
          const rawDate = (rt.textContent || "").replace(/^\s*on\s+/i, "").trim();
          if (/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
            rt.setAttribute("datetime", rawDate + "T00:00:00.000Z");
          } else if (/\b\d{4}\b/.test(rawDate)) {
            const parseInput = /\d:\d/.test(rawDate) ? rawDate : (rawDate + " UTC");
            const parsedMs = Date.parse(parseInput);
            if (Number.isFinite(parsedMs)) {
              rt.setAttribute("datetime", new Date(parsedMs).toISOString());
            }
          }
        }
        const hdr = comment.querySelector('[data-testid="comment-header"], [id^="issuecomment-"]');
        const ownId = hdr && /^issuecomment-\d+$/.test(hdr.id || "") ? hdr.id : "";
        const linkScope = hdr || comment;
        const permEl = Array.from(linkScope.querySelectorAll('a[href*="#issuecomment-"]')).find((a) => {
          if (a.closest(".markdown-body")) return false;
          const h = a.getAttribute("href") || "";
          return ownId ? h.endsWith("#" + ownId) : /#issuecomment-\d+$/.test(h);
        });
        const permHref = permEl ? (permEl.getAttribute("href") || "").trim() : "";
        const body = comment.querySelector(".markdown-body");
        if (!permHref || !body) return;
        const frag = (permHref.match(/#(issuecomment-\d+)$/) || [])[1];
        if (frag && body.querySelector('a[href$="#' + frag + '"]')) return;
        const p = doc.createElement("p");
        const a = doc.createElement("a");
        a.setAttribute("href", permHref);
        a.textContent = "Permalink";
        p.appendChild(a);
        body.appendChild(p);
      } catch (_) { /* swallow-ok: isolate per-comment GitHub Issue normalization failure */ }
    });

    // 7) MediaWiki / Wikipedia universal pre-normalization (covers all Wikipedia
    // languages and MediaWiki wikis without short-circuiting Defuddle):
    //   - Strip RDFa `img[resource]` so Defuddle 0.19.4 does not overwrite `src`
    //     with `/wiki/File:*.png` HTML description pages;
    //   - Promote `2x` `srcset` thumbnails on MediaWiki content images (>48px);
    //   - Strip boilerplate / disambiguation noise (`.hatnote`, `.navbox`, `.ambox`,
    //     `.portalbox`, `.sistersitebox`, TemplateStyles, `[edit]` links);
    //   - Sanitize & protect `table.infobox` (including `.infobox-image.logo` and
    //     in-infobox citations `[1]`-`[3]`) under `data-callout-title="pbp-infobox"`;
    //   - Relocate pure `References` section heading to the tail of `.mw-parser-output`
    //     and unwrap Parsoid `section[data-mw-section-id]` + `div.mw-heading` so
    //     `See also` / `Further reading` / `External links` survive Defuddle.
    const isMediaWiki = !!(root.querySelector && root.querySelector('#mw-content-text, .mw-parser-output, body.mediawiki, meta[name="generator"][content^="MediaWiki" i], [typeof^="mw:"]'));
    if (isMediaWiki) {
      try {
        const rawBase = baseHref || (root && root.baseURI) || (root && root.ownerDocument && root.ownerDocument.URL) || "";
        const effBase = /^https?:\/\//i.test(String(rawBase || "")) ? String(rawBase) : "";

        // 7a) Strip RDFa `resource` attribute on all MediaWiki <img> elements.
        root.querySelectorAll("img[resource]").forEach((img) => {
          img.removeAttribute("resource");
        });

        // 7b) Promote `2x` density srcset candidates on MediaWiki content images
        // (skipping placeholder srcs and small <=48px icons/badges).
        root.querySelectorAll("img[srcset]").forEach((img) => {
          try {
            const curSrc = (img.getAttribute("src") || "").trim();
            if (!curSrc || /^data:/i.test(curSrc)) return;
            const w = parseInt(img.getAttribute("width") || "0", 10);
            const h = parseInt(img.getAttribute("height") || "0", 10);
            if ((w > 0 && w <= 48) || (h > 0 && h <= 48)) return;
            const cand = _pbpPickMediaWiki2xSrc(img.getAttribute("srcset") || "");
            if (!cand) return;
            let resolved = cand;
            if (effBase) {
              try {
                const u = new URL(cand, effBase);
                if (u.protocol !== "http:" && u.protocol !== "https:") return;
                resolved = u.href;
              } catch (_) { /* swallow-ok: malformed MediaWiki srcset candidate skipped */ return; }
            } else if (cand.startsWith("//")) {
              resolved = "https:" + cand;
            } else if (/^(?:javascript|vbscript|data):/i.test(cand)) {
              return;
            }
            img.setAttribute("src", resolved);
          } catch (_) { /* swallow-ok: isolate per-image MediaWiki 2x upgrade failure */ }
        });

        // 7c) Remove MediaWiki boilerplate, edit links, TemplateStyles, and disambiguation hatnotes.
        root.querySelectorAll(
          '.mw-editsection, style[data-mw-deduplicate], link[rel="mw-deduplicated-inline-style"], .mw-empty-elt, .hatnote, .dablink, .rellink, .shortdescription, .portalbox, .sistersitebox, .navbox, .vertical-navbox, .ambox, .mbox-small, .catlinks'
        ).forEach((el) => { el.remove(); });

        // 7d) Clean and protect MediaWiki `table.infobox` from Defuddle's
        // EXACT_SELECTORS (`table.infobox`) and PARTIAL_SELECTORS (`logo`, `biobox`, etc.).
        const infoboxes = Array.from(root.querySelectorAll("table.infobox"));
        const outerInfoboxes = new Set(infoboxes.filter((t) => !(t.parentElement && t.parentElement.closest("table.infobox"))));
        infoboxes.forEach((tbl) => {
          try {
            const doc = tbl.ownerDocument || document;
            tbl.querySelectorAll('style, script, link, .infobox-hiddenrow, .noprint, .navbar, .mw-editsection, [hidden], [style*="display:none"], [style*="display: none"]').forEach((n) => { n.remove(); });

            // Strip Wikidata inline edit pencil links/icons without affecting real links.
            Array.from(tbl.querySelectorAll('a[href*="wikidata.org"]')).forEach((a) => {
              const title = (a.getAttribute("title") || a.getAttribute("aria-label") || "").trim();
              const editImg = a.querySelector('img[src*="OOjs_UI_icon_edit"], img[alt*="Edit this" i], img[alt^="Edit " i]');
              if (!(/^edit\b/i.test(title) || editImg)) return;
              const wrap = a.parentElement;
              a.remove();
              if (wrap && wrap !== tbl && wrap.tagName === "SPAN" && !(wrap.textContent || "").trim() && !wrap.querySelector("img, math")) {
                wrap.remove();
              }
            });

            // Keep MediaWiki file-description links around substantive infobox images so
            // lightbox "Open in new tab" and Ctrl/middle-click reach the File: page,
            // while unwrapping outer `span[typeof^="mw:File"]` wrappers and tiny (<48px) icons.
            Array.from(tbl.querySelectorAll('a.mw-file-description, a[href*="/wiki/File:"], a[href*="Special:FilePath"], a[href*="title=File:"]')).forEach((a) => {
              const imgs = a.querySelectorAll("img");
              if (imgs.length !== 1 || (a.textContent || "").trim()) return;
              const img = imgs[0];
              const wrap = a.parentElement;
              const aw = parseInt(img.getAttribute("width") || "0", 10);
              const ah = parseInt(img.getAttribute("height") || "0", 10);
              const isTinyIcon = (aw > 0 && aw < 48) || (ah > 0 && ah < 48);
              const kept = isTinyIcon ? img : a;
              if (isTinyIcon) a.replaceWith(img);
              if (wrap && wrap !== tbl && wrap.tagName === "SPAN" && /^mw:File\b/i.test(wrap.getAttribute("typeof") || "") && !(wrap.textContent || "").trim()) {
                wrap.replaceWith(kept);
              }
            });

            // Convert `div.infobox-caption` to `<p>` for clean block separation under infobox images.
            Array.from(tbl.querySelectorAll("div.infobox-caption")).forEach((cap) => {
              if (!(cap.textContent || "").trim()) { cap.remove(); return; }
              const p = doc.createElement("p");
              while (cap.firstChild) p.appendChild(cap.firstChild);
              cap.replaceWith(p);
            });

            // Unwrap flat MediaWiki `.plainlist` `<ul>` blocks so value cells match
            // Wikipedia's bulletless presentation (`Repository`, `Developer`, etc.).
            Array.from(tbl.querySelectorAll(".plainlist > ul, td.plainlist > ul, th.plainlist > ul")).forEach((ul) => {
              if (ul.querySelector("ul, ol, table")) return;
              const lis = Array.from(ul.children).filter((c) => c.tagName === "LI");
              if (!lis.length) return;
              const frag = doc.createDocumentFragment();
              let added = 0;
              lis.forEach((li) => {
                if (!(li.textContent || "").trim() && !li.querySelector("img, math")) return;
                if (added > 0) frag.appendChild(doc.createElement("br"));
                while (li.firstChild) frag.appendChild(li.firstChild);
                added++;
              });
              ul.replaceWith(frag);
            });

            // Strip `class` and `id` inside the infobox EXCEPT footnote citations and math,
            // so Defuddle's 300+ selector removals cannot drop rows/images while footnotes still pair.
            [tbl, ...Array.from(tbl.querySelectorAll("*"))].forEach((el) => {
              if (el !== tbl && el.closest && el.closest('sup.reference, sup[id^="cite_ref"], math, [class*="math"]')) return;
              if (el.matches && el.matches('sup.reference, sup[id^="cite_ref"], math, [class*="math"]')) return;
              el.removeAttribute("class");
              el.removeAttribute("id");
            });

            if (outerInfoboxes.has(tbl)) {
              tbl.setAttribute("data-callout-title", "pbp-infobox");
            }
          } catch (_) { /* swallow-ok: isolate per-infobox MediaWiki normalization failure */ }
        });

        // 7e) Relocate pure `References` heading to the tail of `.mw-parser-output`
        // (right above Defuddle's `#footnotes`) and unwrap Parsoid section/heading wrappers
        // so `See also`, `Further reading`, and `External links` are not truncated.
        const mwOut = root.querySelector("#mw-content-text .mw-parser-output") || root.querySelector(".mw-parser-output") || root.querySelector("#mw-content-text");
        if (mwOut) {
          let movedRefHeading = null;
          if (mwOut.querySelector("ol.references li")) {
            const refOls = Array.from(mwOut.querySelectorAll("ol.references"));
            for (let i = 0; i < refOls.length && !movedRefHeading; i++) {
              const ol = refOls[i];
              const sec = ol.closest("section[data-mw-section-id]");
              if (sec && mwOut.contains(sec)) {
                const hd = sec.querySelector(":scope > .mw-heading > h2, :scope > h2");
                if (hd) {
                  const probe = sec.cloneNode(true);
                  probe.querySelectorAll(".mw-heading, h2, .reflist, .mw-references-wrap, ol.references").forEach((x) => { x.remove(); });
                  if (!(probe.textContent || "").trim() && !probe.querySelector("img, table, ul, ol, dl, blockquote")) {
                    movedRefHeading = hd.cloneNode(true);
                    movedRefHeading.removeAttribute("id");
                    movedRefHeading.removeAttribute("class");
                    hd.remove();
                  }
                }
              } else {
                const refWrap = ol.closest(".reflist, .mw-references-wrap") || ol;
                const prev = refWrap.previousElementSibling;
                const prevH2 = prev && (prev.tagName === "H2" ? prev : (prev.classList && prev.classList.contains("mw-heading") ? prev.querySelector("h2") : null));
                const next = refWrap.nextElementSibling;
                const nextIsBoundary = !next || next.tagName === "H2" || (next.classList && next.classList.contains("mw-heading"));
                if (prevH2 && nextIsBoundary) {
                  movedRefHeading = prevH2.cloneNode(true);
                  movedRefHeading.removeAttribute("id");
                  movedRefHeading.removeAttribute("class");
                  if (prev.tagName === "H2") prev.remove();
                  else prevH2.remove();
                }
              }
            }
          }

          Array.from(mwOut.querySelectorAll("div.mw-heading, section[data-mw-section-id]")).forEach((el) => {
            const p = el.parentNode;
            if (!p) return;
            while (el.firstChild) p.insertBefore(el.firstChild, el);
            el.remove();
          });

          if (movedRefHeading) {
            mwOut.appendChild(movedRefHeading);
          }
        }
      } catch (_) { /* swallow-ok: isolate MediaWiki pre-normalization failure so extraction continues */ }
    }
  } catch (_) { /* swallow-ok: DOM code-block normalization step must never abort page extraction */  /* a normalize step must never fail extraction */ }
}

// Bake live `getComputedStyle` presentation properties and effective opaque
// container backdrop onto cloned inline `<svg>` diagrams before Defuddle strips
// classes / external stylesheets and before `md-convert.js` serializes them to
// standalone `data:image/svg+xml` images. Operates strictly on `clone`.
function _pbpBakeLiveSvgStyles(doc, clone) {
  const win = doc && doc.defaultView;
  if (!win || typeof win.getComputedStyle !== "function" || !doc.querySelectorAll) return;
  const liveSvgs = Array.from(doc.querySelectorAll("svg"));
  if (!liveSvgs.length) return;
  const cloneSvgs = Array.from(clone.querySelectorAll("svg"));
  if (liveSvgs.length !== cloneSvgs.length) return;

  const SVG_MIN_SIDE = 64;
  const SHAPE_TAGS = new Set(["path", "rect", "circle", "ellipse", "polygon", "polyline", "use", "line"]);
  const TEXT_TAGS = new Set(["text", "tspan"]);
  const MARKER_TAGS = new Set(["path", "line", "polyline", "polygon"]);
  /** @type {Record<string, string[]>} */
  const GEOM_PROPS = {
    rect: ["x", "y", "width", "height", "rx", "ry"],
    circle: ["cx", "cy", "r"],
    ellipse: ["cx", "cy", "rx", "ry"],
    image: ["x", "y", "width", "height"],
    foreignobject: ["x", "y", "width", "height"],
    use: ["x", "y", "width", "height"]
  };

  let colorCtx = null;
  let colorCtxTried = false;
  const colorCache = new Map();
  const toHex = (r, g, b) => "#" + [r, g, b].map((n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0")).join("");
  const parseColor = (raw) => {
    const s = String(raw || "").trim();
    if (!s || s === "none" || s === "transparent") return null;
    if (colorCache.has(s)) return colorCache.get(s);
    if (!colorCtxTried) {
      colorCtxTried = true;
      try {
        const sDoc = doc.implementation && doc.implementation.createHTMLDocument ? doc.implementation.createHTMLDocument("") : doc;
        const cvs = sDoc.createElement("canvas");
        cvs.width = 1;
        cvs.height = 1;
        colorCtx = cvs.getContext("2d", { willReadFrequently: true });
      } catch (_) { /* swallow-ok: unavailable 2D canvas context falls back to raw CSS color string */ colorCtx = null; }
    }
    let out = null;
    if (colorCtx) {
      try {
        colorCtx.clearRect(0, 0, 1, 1);
        colorCtx.fillStyle = "rgba(0,0,0,0)";
        colorCtx.fillStyle = s;
        colorCtx.fillRect(0, 0, 1, 1);
        const d = colorCtx.getImageData(0, 0, 1, 1).data;
        if (d[3] === 0) {
          out = { r: 0, g: 0, b: 0, a: 0, hex: "#000000" };
        } else {
          out = { r: d[0], g: d[1], b: d[2], a: Math.round((d[3] / 255) * 1000) / 1000, hex: toHex(d[0], d[1], d[2]) };
        }
      } catch (_) { /* swallow-ok: canvas readback failure falls back to raw CSS color string */ out = { raw: s, a: 1 }; }
    } else {
      out = { raw: s, a: 1 };
    }
    colorCache.set(s, out);
    return out;
  };

  const svgDimsOf = (svg) => {
    const parseNum = (v) => {
      const m = /^([\d.]+)(?:px)?$/i.exec(String(v || "").trim());
      return m ? parseFloat(m[1]) : NaN;
    };
    let w = parseNum(svg.getAttribute("width"));
    let h = parseNum(svg.getAttribute("height"));
    let hasExplicit = (w > 0 && h > 0);
    if (!hasExplicit) {
      const vb = String(svg.getAttribute("viewBox") || "").trim().split(/[\s,]+/);
      if (vb.length === 4) {
        const vw = parseFloat(vb[2]);
        const vh = parseFloat(vb[3]);
        if (!(w > 0) && vw > 0) w = vw;
        if (!(h > 0) && vh > 0) h = vh;
        if (vw > 0 && vh > 0) hasExplicit = true;
      }
    }
    if ((!(w > 0) || !(h > 0)) && typeof svg.getBoundingClientRect === "function") {
      const r = svg.getBoundingClientRect();
      if (!(w > 0) && r.width > 0) w = r.width;
      if (!(h > 0) && r.height > 0) h = r.height;
    }
    return { w: w > 0 ? w : 0, h: h > 0 ? h : 0, hasExplicit };
  };

  const sampleBackdropHex = (liveSvg) => {
    const layers = [];
    let cur = liveSvg;
    while (cur && cur.nodeType === 1) {
      const bg = parseColor(win.getComputedStyle(cur).backgroundColor);
      if (bg && !bg.raw && bg.a > 0) {
        layers.push(bg);
        if (bg.a >= 0.999) break;
      }
      cur = cur.parentElement;
    }
    const rootScheme = String((doc.documentElement && win.getComputedStyle(doc.documentElement).colorScheme) || "").trim().toLowerCase();
    const hasDark = /\bdark\b/.test(rootScheme);
    const hasLight = /\blight\b/.test(rootScheme);
    const prefersDark = !!(win.matchMedia && win.matchMedia("(prefers-color-scheme: dark)").matches);
    const isDarkCanvas = hasDark && (!hasLight || prefersDark);
    let r = isDarkCanvas ? 18 : 255;
    let g = isDarkCanvas ? 18 : 255;
    let b = isDarkCanvas ? 18 : 255;
    for (let i = layers.length - 1; i >= 0; i--) {
      const l = layers[i];
      r = Math.round(l.r * l.a + r * (1 - l.a));
      g = Math.round(l.g * l.a + g * (1 - l.a));
      b = Math.round(l.b * l.a + b * (1 - l.a));
    }
    return toHex(r, g, b);
  };

  const normalizeFontFamily = (ff) => {
    const s = String(ff || "");
    if (/mono|consolas|menlo|courier/i.test(s)) return '"SFMono-Regular","Cascadia Code",Consolas,Menlo,"PingFang SC","Microsoft YaHei",monospace';
    if (/(?:^|[\s,"'])serif(?:$|[\s,"'])/i.test(s) && !/sans-serif/i.test(s)) return 'Georgia,"Times New Roman",serif';
    return '-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif';
  };

  const TRACKED_PROPS = ["fill", "stroke", "color", "d"];
  /** @type {{ byProp: Record<string, Array<{ selector: string, value: string }>>, hasOpaqueSheet: boolean } | null} */
  let sheetInfo = null;
  const getSheetInfo = () => {
    if (sheetInfo) return sheetInfo;
    /** @type {Record<string, Array<{ selector: string, value: string }>>} */
    const byProp = { fill: [], stroke: [], color: [], d: [] };
    let hasOpaqueSheet = false;
    const walkList = (list) => {
      if (!list) return;
      for (let k = 0; k < list.length; k++) {
        const rule = list[k];
        if (!rule) continue;
        const rAny = /** @type {any} */ (rule);
        if (typeof rAny.selectorText === "string" && rAny.style) {
          for (let pIdx = 0; pIdx < TRACKED_PROPS.length; pIdx++) {
            const p = TRACKED_PROPS[pIdx];
            const v = String(rAny.style.getPropertyValue(p) || "").trim();
            if (v) byProp[p].push({ selector: rAny.selectorText, value: v });
          }
        } else if (rAny.cssRules) {
          if (rule.type === 4 && rAny.media && win.matchMedia) {
            const mText = String(rAny.media.mediaText || "").trim();
            if (mText && !win.matchMedia(mText).matches) continue;
          }
          if (rule.type === 12 && rAny.conditionText && win.CSS && typeof win.CSS.supports === "function") {
            if (!win.CSS.supports(rAny.conditionText)) continue;
          }
          walkList(rAny.cssRules);
        }
      }
    };
    const sheets = doc.styleSheets ? Array.from(doc.styleSheets) : [];
    for (let sIdx = 0; sIdx < sheets.length; sIdx++) {
      const sheet = sheets[sIdx];
      if (!sheet || sheet.disabled) continue;
      const sMedia = sheet.media && String(sheet.media.mediaText || "").trim();
      if (sMedia && win.matchMedia && !win.matchMedia(sMedia).matches) continue;
      try {
        walkList(sheet.cssRules);
      } catch (_) {
        /* swallow-ok: cross-origin CSSStyleSheet cssRules throws SecurityError */
        hasOpaqueSheet = true;
      }
    }
    sheetInfo = { byProp, hasOpaqueSheet };
    return sheetInfo;
  };
  const authoredCssProp = (el, elStyle, prop) => {
    const inlineVal = String((elStyle && elStyle.getPropertyValue && elStyle.getPropertyValue(prop)) || "").trim();
    if (inlineVal) {
      const exactCur = /^currentcolor$/i.test(inlineVal);
      return {
        declared: true,
        value: inlineVal,
        hasExactCurrent: exactCur,
        nonCurrentValues: exactCur ? [] : [inlineVal],
        opaqueClass: false
      };
    }
    const info = getSheetInfo();
    const bucket = info.byProp[prop] || [];
    if (bucket.length) {
      let matched = "";
      let found = false;
      let hasExactCurrent = false;
      /** @type {string[]} */
      const nonCurrentValues = [];
      for (let rIdx = 0; rIdx < bucket.length; rIdx++) {
        const entry = bucket[rIdx];
        try {
          if (el.matches(entry.selector)) {
            found = true;
            matched = entry.value;
            if (/^currentcolor$/i.test(entry.value)) hasExactCurrent = true;
            else nonCurrentValues.push(entry.value);
          }
        } catch (_) { /* swallow-ok: ignore unsupported pseudo selector in matches() */ }
      }
      if (found) {
        return { declared: true, value: matched, hasExactCurrent, nonCurrentValues, opaqueClass: false };
      }
    }
    if (el.hasAttribute(prop)) {
      const attrVal = String(el.getAttribute(prop) || "").trim();
      const exactCur = /^currentcolor$/i.test(attrVal);
      return {
        declared: true,
        value: attrVal,
        hasExactCurrent: exactCur,
        nonCurrentValues: exactCur ? [] : [attrVal],
        opaqueClass: false
      };
    }
    return {
      declared: false,
      value: "",
      hasExactCurrent: false,
      nonCurrentValues: [],
      opaqueClass: info.hasOpaqueSheet && el.hasAttribute("class")
    };
  };
  const shouldKeepCurrentColor = (auth, computedPaint, computedColor) => {
    if (!auth.hasExactCurrent) return false;
    const pc = parseColor(computedPaint);
    const cc = parseColor(computedColor);
    if (!pc || !cc) return auth.nonCurrentValues.length === 0;
    const pKey = (pc.hex || pc.raw) + ":" + pc.a;
    const cKey = (cc.hex || cc.raw) + ":" + cc.a;
    if (pKey !== cKey) return false;
    for (let k = 0; k < auth.nonCurrentValues.length; k++) {
      const oc = parseColor(auth.nonCurrentValues[k]);
      if (!oc || ((oc.hex || oc.raw) + ":" + oc.a) === cKey) return false;
    }
    return true;
  };

  for (let i = 0; i < liveSvgs.length; i++) {
    try {
      const liveSvg = liveSvgs[i];
      const cloneSvg = cloneSvgs[i];
      if (liveSvg.parentElement && liveSvg.parentElement.closest("svg")) continue;
      if (liveSvg.closest && liveSvg.closest("[hidden], template")) continue;
      const rootCs = win.getComputedStyle(liveSvg);
      if (rootCs.display === "none" || rootCs.visibility === "hidden") continue;
      const dims = svgDimsOf(liveSvg);
      if (!(dims.w >= SVG_MIN_SIDE && dims.h >= SVG_MIN_SIDE)) continue;
      if (!dims.hasExplicit) {
        cloneSvg.setAttribute("width", String(Math.round(dims.w)));
        cloneSvg.setAttribute("height", String(Math.round(dims.h)));
      }

      const liveNodes = [liveSvg, ...Array.from(liveSvg.querySelectorAll("*"))];
      const cloneNodes = [cloneSvg, ...Array.from(cloneSvg.querySelectorAll("*"))];
      if (liveNodes.length !== cloneNodes.length) continue;

      const localIds = new Set();
      cloneNodes.forEach((n) => { if (n.id) localIds.add(n.id); });
      const localUrlRef = (val) => {
        const m = /url\(\s*["']?([^"')]+)["']?\s*\)/i.exec(String(val || ""));
        if (!m) return "";
        const frag = /#([^#?]+)$/.exec(m[1]);
        if (!frag || !localIds.has(frag[1])) return "";
        return "url(#" + frag[1] + ")";
      };

      const useTargetIds = new Set();
      liveSvg.querySelectorAll("use").forEach((u) => {
        const ref = (u.getAttribute("href") || u.getAttribute("xlink:href") || "").trim();
        if (ref.charAt(0) === "#" && ref.length > 1) useTargetIds.add(ref.slice(1));
      });
      const isUseTemplate = (el) => {
        let cur = el;
        while (cur && cur !== liveSvg && cur.nodeType === 1) {
          const t = (cur.tagName || "").toLowerCase();
          if (t === "defs" || t === "symbol") return true;
          if (cur.id && useTargetIds.has(cur.id)) return true;
          cur = cur.parentElement;
        }
        return false;
      };

      const bakePaint = (cEl, cs, includeFill, includeStroke = true, keepCurrentFill = false, keepCurrentStroke = false) => {
        if (includeFill) {
          if (keepCurrentFill) {
            cEl.setAttribute("fill", "currentColor");
            const fop = parseFloat(cs.fillOpacity);
            if (Number.isFinite(fop) && fop < 0.999) cEl.setAttribute("fill-opacity", String(Math.round(fop * 1000) / 1000));
            else cEl.removeAttribute("fill-opacity");
          } else {
            const rawFill = String(cs.fill || "").trim();
            if (!rawFill || rawFill === "none") {
              cEl.setAttribute("fill", "none");
              cEl.removeAttribute("fill-opacity");
            } else if (/url\(/i.test(rawFill)) {
              const ref = localUrlRef(rawFill);
              if (ref) cEl.setAttribute("fill", ref);
            } else {
              const fc = parseColor(rawFill);
              const fop = parseFloat(cs.fillOpacity);
              const effA = (fc ? fc.a : 1) * (Number.isFinite(fop) ? fop : 1);
              if (fc && !fc.raw && effA <= 0.001) {
                cEl.setAttribute("fill", "none");
                cEl.removeAttribute("fill-opacity");
              } else {
                cEl.setAttribute("fill", fc ? (fc.hex || fc.raw) : rawFill);
                if (effA < 0.999) cEl.setAttribute("fill-opacity", String(Math.round(effA * 1000) / 1000));
                else cEl.removeAttribute("fill-opacity");
              }
            }
          }
          if (cs.fillRule === "evenodd") cEl.setAttribute("fill-rule", "evenodd");
        }

        if (includeStroke) {
          const sw = parseFloat(cs.strokeWidth);
          if (keepCurrentStroke && sw > 0) {
            cEl.setAttribute("stroke", "currentColor");
            const sop = parseFloat(cs.strokeOpacity);
            if (Number.isFinite(sop) && sop < 0.999) cEl.setAttribute("stroke-opacity", String(Math.round(sop * 1000) / 1000));
            else cEl.removeAttribute("stroke-opacity");
            cEl.setAttribute("stroke-width", cs.strokeWidth);
            if (cs.strokeDasharray && cs.strokeDasharray !== "none") cEl.setAttribute("stroke-dasharray", cs.strokeDasharray);
            if (cs.strokeDashoffset && cs.strokeDashoffset !== "0px" && cs.strokeDashoffset !== "0") cEl.setAttribute("stroke-dashoffset", cs.strokeDashoffset);
            if (cs.strokeLinecap && cs.strokeLinecap !== "butt") cEl.setAttribute("stroke-linecap", cs.strokeLinecap);
            if (cs.strokeLinejoin && cs.strokeLinejoin !== "miter") cEl.setAttribute("stroke-linejoin", cs.strokeLinejoin);
          } else {
            const rawStroke = String(cs.stroke || "").trim();
            if (!rawStroke || rawStroke === "none" || !(sw > 0)) {
              if (cEl.hasAttribute("stroke") || sw === 0) cEl.setAttribute("stroke", "none");
              cEl.removeAttribute("stroke-opacity");
            } else if (/url\(/i.test(rawStroke)) {
              const ref = localUrlRef(rawStroke);
              if (ref) {
                cEl.setAttribute("stroke", ref);
                cEl.setAttribute("stroke-width", cs.strokeWidth);
              }
            } else {
              const sc = parseColor(rawStroke);
              const sop = parseFloat(cs.strokeOpacity);
              const effSA = (sc ? sc.a : 1) * (Number.isFinite(sop) ? sop : 1);
              if (sc && !sc.raw && effSA <= 0.001) {
                cEl.setAttribute("stroke", "none");
                cEl.removeAttribute("stroke-opacity");
              } else {
                cEl.setAttribute("stroke", sc ? (sc.hex || sc.raw) : rawStroke);
                if (effSA < 0.999) cEl.setAttribute("stroke-opacity", String(Math.round(effSA * 1000) / 1000));
                else cEl.removeAttribute("stroke-opacity");
                cEl.setAttribute("stroke-width", cs.strokeWidth);
                if (cs.strokeDasharray && cs.strokeDasharray !== "none") cEl.setAttribute("stroke-dasharray", cs.strokeDasharray);
                if (cs.strokeDashoffset && cs.strokeDashoffset !== "0px" && cs.strokeDashoffset !== "0") cEl.setAttribute("stroke-dashoffset", cs.strokeDashoffset);
                if (cs.strokeLinecap && cs.strokeLinecap !== "butt") cEl.setAttribute("stroke-linecap", cs.strokeLinecap);
                if (cs.strokeLinejoin && cs.strokeLinejoin !== "miter") cEl.setAttribute("stroke-linejoin", cs.strokeLinejoin);
              }
            }
          }
        }
      };

      const toRemove = [];
      for (let j = 0; j < liveNodes.length; j++) {
        const lEl = liveNodes[j];
        const cEl = cloneNodes[j];
        const tag = (lEl.tagName || "").toLowerCase();
        if (tag === "style" || tag === "script") {
          toRemove.push(cEl);
          continue;
        }
        const inDefs = !!(lEl.closest && lEl.closest("defs, symbol, clipPath, mask, pattern, marker"));
        const cs = win.getComputedStyle(lEl);
        if (!inDefs && tag !== "svg" && (cs.display === "none" || cs.visibility === "hidden")) {
          toRemove.push(cEl);
          continue;
        }

        const lStyle = /** @type {any} */ (lEl).style;
        const csAny = /** @type {any} */ (cs);
        const geomKeys = GEOM_PROPS[tag];
        if (geomKeys) {
          for (let gIdx = 0; gIdx < geomKeys.length; gIdx++) {
            const gp = geomKeys[gIdx];
            const gv = String(csAny[gp] || "").trim();
            if (gv && gv !== "auto" && gv !== "none") {
              const isZeroLen = gv === "0px" || gv === "0";
              if (cEl.hasAttribute(gp) || !isZeroLen) {
                cEl.setAttribute(gp, /^-?[\d.]+px$/i.test(gv) ? gv.slice(0, -2) : gv);
              }
            }
          }
        }
        if (tag === "path" && csAny.d) {
          const rawD = String(csAny.d).trim();
          const hasAttrD = cEl.hasAttribute("d");
          let cssOverrodeD = !hasAttrD;
          if (hasAttrD && ((lStyle && lStyle.d) || getSheetInfo().byProp.d.length > 0)) {
            const dAuth = authoredCssProp(lEl, lStyle, "d");
            cssOverrodeD = !!(dAuth && dAuth.declared && dAuth.value !== String(lEl.getAttribute("d") || "").trim());
          }
          if (cssOverrodeD) {
            const dm = /^path\(\s*["']([^"']*)["']\s*\)$/i.exec(rawD);
            if (dm) cEl.setAttribute("d", dm[1]);
            else if (rawD === "none") cEl.removeAttribute("d");
          }
        }

        cEl.removeAttribute("class");
        if (cEl !== cloneSvg) {
          const hasInlineTransform = !!(lStyle && lStyle.transform);
          if (cs.transform && cs.transform !== "none" && (!cEl.hasAttribute("transform") || hasInlineTransform)) {
            const tOrigin = String(cs.transformOrigin || "").trim();
            const tBox = String(csAny.transformBox || "").trim();
            const isZeroOrigin = !tOrigin || /^0(?:px|%)?(?:\s+0(?:px|%)?){0,2}$/i.test(tOrigin);
            if (isZeroOrigin && (!tBox || tBox === "view-box") && /^matrix\([^)]+\)$/.test(cs.transform)) {
              if (cEl.hasAttribute("style")) cEl.removeAttribute("style");
              cEl.setAttribute("transform", cs.transform);
            } else {
              cEl.removeAttribute("transform");
              const stParts = ["transform:" + cs.transform];
              if (tOrigin && !isZeroOrigin) stParts.push("transform-origin:" + tOrigin);
              if (tBox && tBox !== "view-box") stParts.push("transform-box:" + tBox);
              cEl.setAttribute("style", stParts.join(";"));
            }
          } else if (cEl.hasAttribute("style")) {
            cEl.removeAttribute("style");
          }
        }

        const op = parseFloat(cs.opacity);
        if (Number.isFinite(op) && op < 0.999) {
          cEl.setAttribute("opacity", String(Math.round(op * 1000) / 1000));
        }
        if (cs.clipPath && cs.clipPath !== "none") {
          const ref = localUrlRef(cs.clipPath);
          if (ref) cEl.setAttribute("clip-path", ref);
        }
        if (cs.mask && cs.mask !== "none") {
          const ref = localUrlRef(cs.mask);
          if (ref) cEl.setAttribute("mask", ref);
        }
        if (cs.filter && cs.filter !== "none") {
          const ref = localUrlRef(cs.filter);
          if (ref) cEl.setAttribute("filter", ref);
        }

        const inUseTpl = isUseTemplate(lEl);
        const parentCs = (lEl !== liveSvg && lEl.parentElement) ? win.getComputedStyle(lEl.parentElement) : null;
        let hasOwnFill = true;
        let hasOwnStroke = true;
        let keepCurrentFill = false;
        let keepCurrentStroke = false;
        if (inUseTpl || tag === "use" || tag === "svg") {
          const fillAuth = authoredCssProp(lEl, lStyle, "fill");
          const strokeAuth = authoredCssProp(lEl, lStyle, "stroke");
          const fillIsInherit = /^inherit$/i.test(fillAuth.value);
          const strokeIsInherit = /^inherit$/i.test(strokeAuth.value);
          hasOwnFill = (!fillIsInherit && fillAuth.declared) || fillAuth.opaqueClass
            || (parentCs ? (cs.fill !== parentCs.fill || cs.fillOpacity !== parentCs.fillOpacity) : (String(cs.fill || "").trim() !== "rgb(0, 0, 0)"));
          hasOwnStroke = (!strokeIsInherit && strokeAuth.declared) || strokeAuth.opaqueClass
            || (parentCs ? (cs.stroke !== parentCs.stroke || cs.strokeOpacity !== parentCs.strokeOpacity || cs.strokeWidth !== parentCs.strokeWidth) : (String(cs.stroke || "").trim() !== "none"));
          if (inUseTpl) {
            keepCurrentFill = shouldKeepCurrentColor(fillAuth, cs.fill, cs.color);
            keepCurrentStroke = shouldKeepCurrentColor(strokeAuth, cs.stroke, cs.color);
          }
          if (tag === "svg") {
            const rootCc = parseColor(rootCs.color);
            if (rootCc && rootCc.hex !== "#000000") {
              cloneSvg.setAttribute("color", rootCc.hex || rootCc.raw);
            }
          } else if (tag === "use" && !inUseTpl) {
            const colorAuth = authoredCssProp(lEl, lStyle, "color");
            const hasUseColor = (!/^inherit$/i.test(colorAuth.value) && colorAuth.declared)
              || cs.color !== rootCs.color;
            if (hasUseColor) {
              const cc = parseColor(cs.color);
              if (cc) cEl.setAttribute("color", cc.hex || cc.raw);
            }
          } else if (inUseTpl) {
            const colorAuth = authoredCssProp(lEl, lStyle, "color");
            if (!/^inherit$/i.test(colorAuth.value) && colorAuth.declared) {
              if (shouldKeepCurrentColor(colorAuth, cs.color, parentCs ? parentCs.color : rootCs.color)) {
                cEl.setAttribute("color", "currentColor");
              } else {
                const cc = parseColor(cs.color);
                if (cc) cEl.setAttribute("color", cc.hex || cc.raw);
              }
            }
          }
        }

        if (SHAPE_TAGS.has(tag)) {
          if (inUseTpl || tag === "use") {
            bakePaint(cEl, cs, tag !== "line" && hasOwnFill, hasOwnStroke, keepCurrentFill, keepCurrentStroke);
          } else {
            bakePaint(cEl, cs, tag !== "line", true, false, false);
          }
          if (MARKER_TAGS.has(tag)) {
            if (!cEl.hasAttribute("marker-start") && cs.markerStart && cs.markerStart !== "none") {
              const ref = localUrlRef(cs.markerStart);
              if (ref) cEl.setAttribute("marker-start", ref);
            }
            if (!cEl.hasAttribute("marker-mid") && cs.markerMid && cs.markerMid !== "none") {
              const ref = localUrlRef(cs.markerMid);
              if (ref) cEl.setAttribute("marker-mid", ref);
            }
            if (!cEl.hasAttribute("marker-end") && cs.markerEnd && cs.markerEnd !== "none") {
              const ref = localUrlRef(cs.markerEnd);
              if (ref) cEl.setAttribute("marker-end", ref);
            }
          }
        } else if (TEXT_TAGS.has(tag)) {
          if (inUseTpl) {
            bakePaint(cEl, cs, hasOwnFill, hasOwnStroke, keepCurrentFill, keepCurrentStroke);
          } else {
            bakePaint(cEl, cs, true, true, false, false);
          }
          if (cs.fontSize) cEl.setAttribute("font-size", cs.fontSize);
          if (cs.fontWeight && cs.fontWeight !== "400" && cs.fontWeight !== "normal") cEl.setAttribute("font-weight", cs.fontWeight);
          if (cs.fontStyle && cs.fontStyle !== "normal") cEl.setAttribute("font-style", cs.fontStyle);
          if (cs.fontFamily) cEl.setAttribute("font-family", normalizeFontFamily(cs.fontFamily));
          if (cs.textAnchor && cs.textAnchor !== "start") cEl.setAttribute("text-anchor", cs.textAnchor);
          if (cs.dominantBaseline && cs.dominantBaseline !== "auto") cEl.setAttribute("dominant-baseline", cs.dominantBaseline);
          if (cs.letterSpacing && cs.letterSpacing !== "normal" && cs.letterSpacing !== "0px") cEl.setAttribute("letter-spacing", cs.letterSpacing);
        } else if (tag === "stop") {
          const stc = parseColor(cs.stopColor);
          const stopOp = parseFloat(cs.stopOpacity);
          const effStopA = (stc ? stc.a : 1) * (Number.isFinite(stopOp) ? stopOp : 1);
          if (stc) {
            cEl.setAttribute("stop-color", stc.hex || stc.raw);
            if (effStopA < 0.999) cEl.setAttribute("stop-opacity", String(Math.round(effStopA * 1000) / 1000));
            else cEl.removeAttribute("stop-opacity");
          }
        } else if ((tag === "svg" || (inUseTpl && (tag === "g" || tag === "symbol" || tag === "defs" || tag === "a"))) && (hasOwnFill || hasOwnStroke)) {
          bakePaint(cEl, cs, hasOwnFill, hasOwnStroke, keepCurrentFill, keepCurrentStroke);
        }
      }
      toRemove.forEach((n) => { if (n.parentNode) n.remove(); });
      cloneSvg.setAttribute("style", "background-color:" + sampleBackdropHex(liveSvg));
    } catch (_) { /* swallow-ok: isolate per-SVG computed-style baking failure */ }
  }
}

// Clone a live Document for Defuddle while projecting open-Shadow-DOM code
// components (e.g. MDN's `<mdn-code-example class="brush: js">`, whose light DOM
// is empty and whose `<pre>` lives inside `el.shadowRoot`) and baking live
// computed styles on inline `<svg>` diagrams onto the CLONE only.
// Never mutates the live document.
function pbpCloneDocumentForExtract(doc) {
  const clone = doc.cloneNode(true);
  try {
    const liveExamples = doc.querySelectorAll ? doc.querySelectorAll("mdn-code-example") : [];
    if (liveExamples.length) {
      const cloneExamples = clone.querySelectorAll("mdn-code-example");
      if (liveExamples.length === cloneExamples.length) {
        for (let i = 0; i < liveExamples.length; i++) {
          const liveEl = liveExamples[i];
          const cloneEl = cloneExamples[i];
          if (!liveEl.shadowRoot || (cloneEl.textContent || "").trim()) continue;
          const shadowPre = liveEl.shadowRoot.querySelector("pre");
          const codeText = shadowPre ? (shadowPre.textContent || "") : "";
          if (!codeText.trim()) continue;
          const cls = liveEl.getAttribute("class") || "";
          const mBrush = cls.match(/\bbrush:\s*([a-z0-9_+-]+)/i);
          let lang = mBrush ? mBrush[1].toLowerCase() : "";
          if (lang === "plain" || lang === "text") lang = "";
          const pre = clone.createElement("pre");
          const code = clone.createElement("code");
          if (lang) {
            code.setAttribute("class", "language-" + lang);
            code.setAttribute("data-lang", lang);
            pre.setAttribute("data-lang", lang);
          }
          code.textContent = codeText;
          pre.appendChild(code);
          cloneEl.replaceWith(pre);
        }
      }
    }
  } catch (_) { /* swallow-ok: Shadow DOM code projection failure degrades cleanly to standard clone */ }
  try {
    _pbpBakeLiveSvgStyles(doc, clone);
  } catch (_) { /* swallow-ok: live SVG computed-style baking failure degrades cleanly to standard clone */ }
  return clone;
}
if (typeof globalThis !== "undefined") globalThis.pbpCloneDocumentForExtract = pbpCloneDocumentForExtract;
