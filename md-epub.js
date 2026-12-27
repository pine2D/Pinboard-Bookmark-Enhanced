// md-epub.js — single-article EPUB builder (spec 2026-07-12 §3).
// ── PURE SECTION (no DOM/chrome/fetch/Date; loaded by tests) ──
const _PBP_CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function pbpCrc32(bytes) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) c = _PBP_CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
// 固定 DOS 时间戳（2026-01-01 00:00，确定性输出；EPUB 阅读器不消费该字段）
const _PBP_ZIP_DOSTIME = 0, _PBP_ZIP_DOSDATE = ((2026 - 1980) << 9) | (1 << 5) | 1;

function pbpZipStore(entries) {
  const enc = new TextEncoder();
  const locals = [], centrals = []; let offset = 0;
  for (const e of entries) {
    const name = enc.encode(e.name), crc = pbpCrc32(e.data), n = e.data.length;
    const lh = new Uint8Array(30 + name.length + n);
    const dv = new DataView(lh.buffer);
    dv.setUint32(0, 0x04034b50, true); dv.setUint16(4, 20, true); dv.setUint16(6, 0, true);
    dv.setUint16(8, 0, true);  // stored
    dv.setUint16(10, _PBP_ZIP_DOSTIME, true); dv.setUint16(12, _PBP_ZIP_DOSDATE, true);
    dv.setUint32(14, crc, true); dv.setUint32(18, n, true); dv.setUint32(22, n, true);
    dv.setUint16(26, name.length, true); dv.setUint16(28, 0, true);
    lh.set(name, 30); lh.set(e.data, 30 + name.length);
    locals.push(lh);
    const ch = new Uint8Array(46 + name.length);
    const cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, _PBP_ZIP_DOSTIME, true); cv.setUint16(14, _PBP_ZIP_DOSDATE, true);
    cv.setUint32(16, crc, true); cv.setUint32(20, n, true); cv.setUint32(24, n, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    ch.set(name, 46);
    centrals.push(ch);
    offset += lh.length;
  }
  const cdSize = centrals.reduce((s, c) => s + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true); ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true); ev.setUint32(16, offset, true);
  const total = offset + cdSize + 22;
  const out = new Uint8Array(total);
  let p = 0;
  for (const b of [...locals, ...centrals, eocd]) { out.set(b, p); p += b.length; }
  return out;
}

// XML 1.0 forbids most C0 controls, U+FFFE/U+FFFF and unpaired surrogates; an
// XML parser rejects the whole document on one of them (ANSI colour codes in a
// code block, a stray form feed). Drop them from every text that enters XML.
function pbpEpubStripXmlInvalid(s) {
  return String(s == null ? "" : s)
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");
}

function pbpEpubXmlEscape(s) {
  return pbpEpubStripXmlInvalid(s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

// Codex-C3: dc:language must be a legal BCP-47 tag or epubcheck fails. The
// caller's candidate can be a free-text translation-target label (e.g. "Classical
// Chinese") or empty -- canonicalize via Intl, falling back to "und" (unknown).
function pbpEpubLang(candidate) {
  try { return Intl.getCanonicalLocales(String(candidate || "").trim().replace(/_/g, "-"))[0] || "und"; } catch (_) { /* swallow-ok: free-form or unsupported BCP 47 tag falls back to raw label or und */  return "und"; }
}

function pbpEpubIsRtlLang(lang) {
  return /^(?:ar|he|fa|ur|ps|ckb|ku|sd|ug|yi)(?:-|$)/i.test(String(lang || "").trim());
}

function _pbpEpubHtmlRootAttrs(lang, dir) {
  const esc = pbpEpubXmlEscape;
  const canon = lang ? pbpEpubLang(lang) : "und";
  const langAttrs = canon && canon !== "und" ? ` xml:lang="${esc(canon)}" lang="${esc(canon)}"` : "";
  const rtl = dir === "rtl" || pbpEpubIsRtlLang(canon);
  return langAttrs + (rtl ? ' dir="rtl"' : "");
}

function pbpEpubContainerXml() {
  return '<?xml version="1.0" encoding="UTF-8"?>\n<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">\n  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>\n</container>\n';
}

function pbpEpubContentOpf(meta, items) {
  const esc = pbpEpubXmlEscape;
  const lang = pbpEpubLang(meta && meta.lang);
  const ident = "urn:pbp:" + pbpCrc32(new TextEncoder().encode(meta.url || "")).toString(16).padStart(8, "0");
  const manifest = items.map(i =>
    `<item id="${esc(i.id)}" href="${esc(i.href)}" media-type="${esc(i.mediaType)}"${i.properties ? ` properties="${esc(i.properties)}"` : ""}/>`).join("\n    ");
  const rtl = (meta && meta.dir === "rtl") || pbpEpubIsRtlLang(lang);
  return `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="pub-id">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="pub-id">${esc(ident)}</dc:identifier>
    <dc:title>${esc(meta.title || "Untitled")}</dc:title>
    ${meta.author ? `<dc:creator>${esc(meta.author)}</dc:creator>` : ""}
    <dc:source>${esc(meta.url || "")}</dc:source>
    <dc:date>${esc(meta.date || meta.clipped || "")}</dc:date>
    <dc:language>${esc(lang)}</dc:language>
    <meta property="dcterms:modified">${esc((meta.clipped || "1970-01-01") + "T00:00:00Z")}</meta>
  </metadata>
  <manifest>
    ${manifest}
  </manifest>
  <spine${rtl ? ' page-progression-direction="rtl"' : ""}>
    <itemref idref="content"/>
  </spine>
</package>
`;
}

/**
 * @param {readonly { id?: string, text?: string, level?: number }[] | null | undefined} headings
 * @param {string | undefined} fallbackTitle
 * @param {{ lang?: string, dir?: string }} [opts]
 */
function pbpEpubNavXhtml(headings, fallbackTitle, opts) {
  const esc = pbpEpubXmlEscape;
  const rootAttrs = _pbpEpubHtmlRootAttrs(opts && opts.lang, opts && opts.dir);
  const entries = headings?.length ? headings : [{ text: fallbackTitle || "Content" }];
  let next = 0;
  // Each list consumes the descendants of its parent, even when a level was skipped.
  function listBelow(parentLevel) {
    const items = [];
    while (next < entries.length) {
      const h = entries[next];
      const level = Math.min(4, Math.max(1, Number(h.level) || 1));
      if (level <= parentLevel) break;
      next++;
      const href = "content.xhtml" + (h.id ? "#" + esc(h.id) : "");
      const label = String(h.text ?? "").trim() || h.id || fallbackTitle || "Content";
      items.push(`<li><a href="${href}">${esc(label)}</a>${listBelow(level)}</li>`);
    }
    return items.length ? `<ol>${items.join("\n")}</ol>` : "";
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"${rootAttrs}>
  <head><title>${esc(fallbackTitle || "Contents")}</title></head>
  <body>
    <nav epub:type="toc">
      ${listBelow(0)}
    </nav>
  </body>
</html>
`;
}
// A8: minimal structural stylesheet for the EPUB package. Neutral grays only
// — e-readers carry their own light/dark machinery and often force colors;
// structure (borders, cell padding, code wrapping, image bounds) is what the
// default rendering lacks.
const PBP_EPUB_CSS = `body{line-height:1.65;overflow-wrap:break-word}
h1,h2,h3,h4,h5,h6{line-height:1.3;break-after:avoid}
figure,tr{break-inside:avoid}
.pb-table-wrap{max-width:100%;overflow-x:auto}
table:not(.pb-table-wrap>table,.pbp-infobox){display:block;width:max-content;max-width:100%;overflow-x:auto}
td:has(>:is(h1,h2,h3,h4,h5,h6):first-child,>:is(strong,b):first-child+br){vertical-align:top}
td>:is(h1,h2,h3,h4,h5,h6):first-child{margin-top:0}
table{border-collapse:collapse;width:100%;margin:1.5em 0}
@media screen{.pb-table-field{white-space:nowrap}.pb-table-text{min-inline-size:min(10em,40vw)}}
@media screen{td:not(.pbp-infobox td):has(>:is(h1,h2,h3,h4,h5,h6):first-child,>:is(strong,b):first-child+br){min-inline-size:min(8em,36vw)}}
th,td{border:1px solid #999;padding:.4em .6em;overflow-wrap:anywhere}
th:not([align]),td:not([align]){text-align:start}
thead th,tr>th{font-weight:bold;background:#eee}
pre,pre code,pre code.hljs{white-space:pre-wrap;overflow-wrap:anywhere;overflow:visible;direction:ltr;text-align:left}
.katex{direction:ltr;unicode-bidi:isolate;display:inline-grid;max-width:100%;overflow-x:auto;overflow-y:hidden}
.katex-display{display:block;text-align:center;margin:1em 0}
img{max-width:100%}
img:not(.pb-inline-image),img[width],img:not([height]){height:auto}
img.pb-inline-image{margin:0;border:0;vertical-align:middle}
p.pb-image-run{text-align:center}
figure{margin:1.5em 0;text-align:center}
figure img{display:block;margin:0 auto}
figcaption{margin-top:.5em;font-size:.875em;line-height:1.45}
figure.pb-mermaid{background:#fff;padding:8px;border-radius:8px}
.pbp-gallery{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:12px;margin:1.5em 0}
.pbp-gallery figure{margin:0}
.pbp-gallery figcaption{margin-top:.4em;font-size:.85em}
.pbp-infobox{max-width:28em;font-size:.9em}
.pbp-infobox th[colspan],.pbp-infobox td[colspan]{text-align:center}
.pbp-infobox td[colspan] img{display:block;margin:0 auto .4em}
blockquote{border-inline-start:3px solid #999;margin:1em 0;padding:0 1em}`;
// ── end PURE SECTION ──
// ── RUNTIME (DOM) ──
// pbpBuildEpub({ md, meta, images, ask, math, hljsCss }) -> Blob. Caller contract (md-preview.js):
// `md` is the FINAL canonical markdown -- frontmatter/highlightsInline already
// forced off by the caller's own composeExport call (dc:* metadata covers title/
// author/date/etc, and the HTML path leaves the inline "==...==" mark off on purpose: highlights go in
// the aggregation section there, same reasoning as composeStyledHtml).
// `images`: the fetched Map from resolveEmbed(..., {keepUrls:true}) (absUrl ->
// {mime, bytes}), or empty/undefined when the export image policy isn't "embed".
function pbpBuildEpub({ md, meta, images, ask, math = false, hljsCss = "", viewHeadings, imageSizes }) {
  // Inert document: a div in the live document would fetch every remote <img>
  // the moment innerHTML is set (same reason as composeStyledHtml).
  const host = typeof _pbpConvertScratchDiv === "function"
    ? _pbpConvertScratchDiv()
    : document.implementation.createHTMLDocument("").createElement("div");
  if (math && typeof pbpLatexNormalize === "function") md = pbpLatexNormalize(md);
  host.innerHTML = renderMarkdown(md, viewHeadings); // 单点 sanitize：唯一入口
  if (typeof pbpPrepareExportLayout === "function") pbpPrepareExportLayout(host, imageSizes);
  if (ask && typeof pbpAskExportHtml === "function") host.insertAdjacentHTML("beforeend", pbpAskExportHtml(ask, { occupied: host.innerHTML }));
  if (typeof pbpWireExportFootnoteIds === "function") pbpWireExportFootnoteIds(host, { xmlSafeColon: true });
  // Read labels before KaTeX adds its TeX annotation to each formula's textContent.
  const headingSelector = "h1, h2, h3, h4";
  const idOwners = new Map();
  for (const el of host.querySelectorAll("[id]")) {
    // Reserve the first heading's ID and preserve targets outside the nav (e.g. Ask sources).
    const xmlId = pbpEpubStripXmlInvalid(el.id).trim();
    if (!xmlId) {
      if (el.matches(headingSelector)) el.id = "";
      else el.removeAttribute("id");
      continue;
    }
    if (xmlId !== el.id) el.id = xmlId;
    if (!idOwners.has(el.id) || (!el.matches(headingSelector) && idOwners.get(el.id).matches(headingSelector))) {
      idOwners.set(el.id, el);
    }
  }
  // Keep targets in quoted replies and table cells without promoting them to chapters.
  const headings = [...host.querySelectorAll(headingSelector)].flatMap((h, i) => {
    if (!h.id || idOwners.get(h.id) !== h) {
      let id = "pbp-h-" + i;
      while (idOwners.has(id)) id += "x";
      h.id = id;
      idOwners.set(id, h);
    }
    return h.closest("blockquote, table") ? [] : [{ id: h.id, text: h.textContent.trim() || h.id, level: Number(h.localName.slice(1)) }];
  });
  let extraIdSeq = 0;
  for (const el of host.querySelectorAll("[id]")) {
    if (!el.id) {
      el.removeAttribute("id");
      continue;
    }
    if (idOwners.get(el.id) !== el) {
      let nextId = "pbp-id-" + (++extraIdSeq);
      while (idOwners.has(nextId)) nextId += "x";
      el.id = nextId;
      idOwners.set(nextId, el);
    }
  }
  const title = String(meta.title || "Untitled");
  const first = host.firstElementChild?.matches("[data-pbp-reading]")
    ? host.firstElementChild.firstElementChild : host.firstElementChild;
  if (viewHeadings?.[0]?.sourceTitle !== title.trim() &&
      (first?.localName !== "h1" || first.textContent.trim() !== title.trim())) {
    const heading = host.ownerDocument.createElement("h1");
    heading.textContent = title;
    host.prepend(heading);
  }
  if (typeof hljs !== "undefined" && typeof highlightCodeBlocks === "function") highlightCodeBlocks(host);
  if (math && typeof renderMathInElement === "function") {
    try {
      pbpRenderMath(host, "mathml", { printable: false });
    } catch (_) { /* swallow-ok: math rendering failure leaves unprocessed TeX readable */ }
  }
  // B1: mermaid fences already rendered on the page swap to their cached
  // light-theme data-URI figures (data URLs in img are EPUB-3.3-legal and
  // need no manifest entry). typeof-guarded for the md-convert test harness.
  if (typeof pbpMermaidApplyCached === "function") {
    try { pbpMermaidApplyCached(host); } catch (_) { /* swallow-ok: Mermaid render or retheme failure keeps existing fence or prior SVG */  /* fence stays */ }
  }
  const enc = new TextEncoder();
  const contentItem = { id: "content", href: "content.xhtml", mediaType: "application/xhtml+xml", properties: "" };
  const items = [
    { id: "nav", href: "nav.xhtml", mediaType: "application/xhtml+xml", properties: "nav" },
    contentItem,
    { id: "css", href: "styles.css", mediaType: "text/css" },
  ];
  const imgEntries = [];
  if (images && images.size) {
    let n = 0;
    // Match by canonical URL (marked encodeURI()s hrefs then restores %25 -> %),
    // the same normalisation md-embed.js uses; fall back to raw + encodeURI.
    const canon = typeof pbpEmbedCanonicalUrl === "function" ? pbpEmbedCanonicalUrl : (u => encodeURI(u).replace(/%25/g, "%"));
    const bySrc = new Map();
    for (const el of host.querySelectorAll("img[src]")) {
      const k = canon(el.getAttribute("src") || "");
      if (!bySrc.has(k)) bySrc.set(k, []);
      bySrc.get(k).push(el);
    }
    for (const [absUrl, img] of images) {
      const ck = canon(absUrl);
      const matches = bySrc.get(ck) || [];
      bySrc.delete(ck); // first of several equivalent keys wins; later ones skip (no orphan entry)
      if (!matches.length) continue; // no matching <img> left in the DOM -- skip, no orphan manifest/zip entry
      const name = `images/img-${n}.${PBP_EMBED_MIME_EXT[img.mime] || "bin"}`;
      matches.forEach(el => el.setAttribute("src", name));
      items.push({ id: "img" + n, href: name, mediaType: img.mime });
      imgEntries.push({ name: "OEBPS/" + name, data: img.bytes });
      n++;
    }
  }
  // Declare only features still present after rendering and image embedding.
  const properties = [];
  if (host.querySelector("math")) properties.push("mathml");
  if (host.querySelector('img[src^="https://" i], img[src^="http://" i], img[src^="//"]')) properties.push("remote-resources");
  contentItem.properties = properties.join(" ");
  const css = PBP_EPUB_CSS + (host.querySelector("[data-pbp-translation], [data-pbp-caption]") ? PBP_EXPORT_PAIR_CSS : "")
    + (hljsCss && host.querySelector(".hljs") ? "\n" + hljsCss : "");
  // host is an HTML-namespace <div> -- XMLSerializer stamps xmlns="…xhtml" on the
  // root element; the strip regex tolerates that (and any other) attribute text.
  const bodyXhtml = pbpEpubStripXmlInvalid(new XMLSerializer().serializeToString(host))
    .replace(/^<div[^>]*>/, "").replace(/<\/div>$/, "");
  const esc = pbpEpubXmlEscape;
  const rootAttrs = _pbpEpubHtmlRootAttrs(meta && meta.lang, meta && meta.dir);
  const contentXhtml = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE html>\n<html xmlns="http://www.w3.org/1999/xhtml"${rootAttrs}><head><title>${esc(title)}</title><link rel="stylesheet" type="text/css" href="styles.css"/></head><body>\n${bodyXhtml}\n</body></html>\n`;
  const zip = pbpZipStore([
    { name: "mimetype", data: enc.encode("application/epub+zip") },   // 必须第一且 stored
    { name: "META-INF/container.xml", data: enc.encode(pbpEpubContainerXml()) },
    { name: "OEBPS/content.opf", data: enc.encode(pbpEpubContentOpf(meta, items)) },
    { name: "OEBPS/nav.xhtml", data: enc.encode(pbpEpubNavXhtml(headings, meta.title, { lang: meta && meta.lang, dir: meta && meta.dir })) },
    { name: "OEBPS/styles.css", data: enc.encode(css) },
    { name: "OEBPS/content.xhtml", data: enc.encode(contentXhtml) },
    ...imgEntries,
  ]);
  return new Blob([zip], { type: "application/epub+zip" });
}
// ── end RUNTIME ──
