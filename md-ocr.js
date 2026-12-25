// ============================================================
// Stateless Multi-Engine OCR API (DeepSeek OCR & Mistral OCR)
// ============================================================
// Pure validation/parsing helpers live at the top so `tests/md-ocr-tests.html`
// can exercise the real wire contracts without booting the Reader UI.
//
// Invariants (locked in `.agents/registers/decisions.md` and Batch 3A spec):
//   1. Stateless upload only (DeepSeek: 2-field `multipart/form-data` to
//      `/v1/tools/ocr`; Mistral: inline data-URI JSON to `/v1/ocr` with
//      `include_image_base64: false`). Never call cloud Files APIs.
//   2. Paid action confirmation required before uploading; engine, effective
//      mode, pricing unit, and client file cap are frozen on confirm.
//   3. Local storage (`pbp-ocr-docs` IDB v2 in `shared.js`) persists sanitized
//      pure-text Markdown and non-secret metadata isolated per (url, engine,
//      purpose) — never raw PDF/image bytes or embedded base64/external images.

const PBP_OCR_ENDPOINT = "https://api.deepseek.com/v1/tools/ocr";
const PBP_OCR_ORIGIN_PATTERN = "https://api.deepseek.com/*";
const PBP_OCR_MISTRAL_ENDPOINT = "https://api.mistral.ai/v1/ocr";
const PBP_OCR_MISTRAL_ORIGIN_PATTERN = "https://api.mistral.ai/*";
const PBP_OCR_MISTRAL_MODEL = "mistral-ocr-latest";
const PBP_OCR_TIMEOUT_MS = 180000;
const PBP_OCR_MAX_FILE_BYTES = 100 * 1024 * 1024;
const PBP_OCR_MISTRAL_MAX_FILE_BYTES = 30 * 1024 * 1024;
const PBP_OCR_MAX_PDF_PAGES = 1000;
const PBP_OCR_FILE_ACCEPT = ".pdf,.png,.jpg,.jpeg,.webp,application/pdf,image/png,image/jpeg,image/webp";
const PBP_OCR_EXT_TO_MIME = Object.freeze({
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
});

const PBP_OCR_ENGINE_ORDER = Object.freeze(["deepseek", "mistral"]);
const PBP_OCR_ENGINES = Object.freeze({
  deepseek: Object.freeze({
    id: "deepseek",
    label: "DeepSeek OCR",
    endpoint: PBP_OCR_ENDPOINT,
    originPattern: PBP_OCR_ORIGIN_PATTERN,
    originLabel: "https://api.deepseek.com",
    keyField: "deepseekApiKey",
    transport: "multipart",
    maxFileBytes: PBP_OCR_MAX_FILE_BYTES,
    maxPdfPages: PBP_OCR_MAX_PDF_PAGES,
    supportsRichLayout: true,
    authErrorCode: "deepseek_auth",
    keyMissingCode: "deepseek_key_missing",
  }),
  mistral: Object.freeze({
    id: "mistral",
    label: "Mistral OCR",
    endpoint: PBP_OCR_MISTRAL_ENDPOINT,
    originPattern: PBP_OCR_MISTRAL_ORIGIN_PATTERN,
    originLabel: "https://api.mistral.ai",
    keyField: "mistralApiKey",
    transport: "json_base64",
    model: PBP_OCR_MISTRAL_MODEL,
    maxFileBytes: PBP_OCR_MISTRAL_MAX_FILE_BYTES,
    maxPdfPages: PBP_OCR_MAX_PDF_PAGES,
    supportsRichLayout: false,
    authErrorCode: "mistral_auth",
    keyMissingCode: "mistral_key_missing",
  }),
});

function pbpOcrGetEngineSpec(engine) {
  return engine === "mistral" ? PBP_OCR_ENGINES.mistral : PBP_OCR_ENGINES.deepseek;
}

function pbpOcrEngineLabel(engine) {
  return pbpOcrGetEngineSpec(engine).label;
}

function pbpOcrNormalizePurpose(purpose, engine = "deepseek") {
  if (!pbpOcrGetEngineSpec(engine).supportsRichLayout) return "text_recognition";
  return purpose === "rich_layout_recognition" ? "rich_layout_recognition" : "text_recognition";
}

function _pbpOcrSafeFileName(rawName, fallbackExt) {
  const cleaned = String(rawName == null ? "" : rawName)
    .replace(/\\/g, "/")
    .split("/")
    .pop()
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim();
  const base = cleaned || "document";
  const ext = fallbackExt ? String(fallbackExt).replace(/^\./, "").toLowerCase() : "";
  if (!ext) return base.slice(0, 200);
  if (/\.(?:pdf|png|jpe?g|webp)$/i.test(base)) return base.slice(0, 200);
  return (base.slice(0, 190) + "." + ext);
}

function pbpOcrDetectMagicFormat(bytes) {
  const u8 = bytes instanceof Uint8Array
    ? bytes
    : (bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : null);
  if (!u8 || u8.byteLength < 4) return null;
  // %PDF- (25 50 44 46 2D)
  if (u8.byteLength >= 5 && u8[0] === 0x25 && u8[1] === 0x50 && u8[2] === 0x44 && u8[3] === 0x46 && u8[4] === 0x2d) {
    return { ext: "pdf", mime: "application/pdf" };
  }
  // PNG (89 50 4E 47 0D 0A 1A 0A)
  if (u8.byteLength >= 8 &&
      u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4e && u8[3] === 0x47 &&
      u8[4] === 0x0d && u8[5] === 0x0a && u8[6] === 0x1a && u8[7] === 0x0a) {
    return { ext: "png", mime: "image/png" };
  }
  // JPEG (FF D8 FF)
  if (u8[0] === 0xff && u8[1] === 0xd8 && u8[2] === 0xff) {
    return { ext: "jpg", mime: "image/jpeg" };
  }
  // WebP (RIFF .... WEBP)
  if (u8.byteLength >= 12 &&
      u8[0] === 0x52 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x46 &&
      u8[8] === 0x57 && u8[9] === 0x45 && u8[10] === 0x42 && u8[11] === 0x50) {
    return { ext: "webp", mime: "image/webp" };
  }
  return null;
}

function pbpOcrDetectMetaFormat(fileName, mimeType) {
  const mime = String(mimeType || "").split(";")[0].trim().toLowerCase();
  if (mime === "application/pdf") return { ext: "pdf", mime: "application/pdf" };
  if (mime === "image/png") return { ext: "png", mime: "image/png" };
  if (mime === "image/jpeg" || mime === "image/jpg") return { ext: "jpg", mime: "image/jpeg" };
  if (mime === "image/webp") return { ext: "webp", mime: "image/webp" };
  const name = String(fileName || "").trim();
  const m = /\.([a-z0-9]+)$/i.exec(name);
  if (m) {
    const ext = m[1].toLowerCase();
    if (Object.prototype.hasOwnProperty.call(PBP_OCR_EXT_TO_MIME, ext)) {
      return { ext: ext === "jpeg" ? "jpg" : ext, mime: PBP_OCR_EXT_TO_MIME[ext] };
    }
  }
  return null;
}

// Lightweight client-side heuristic to catch obvious >1,000-page PDFs before
// uploading 100 MB over the wire. Compressed object streams may report 0 here;
// the server's own 400 validation remains the authoritative backstop.
function pbpOcrEstimatePdfPages(bytes) {
  const u8 = bytes instanceof Uint8Array
    ? bytes
    : (bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : null);
  if (!u8 || u8.byteLength < 16) return 0;
  // Scan bytes directly instead of decoding overlapping windows. A name may
  // straddle any 64 KiB boundary, and whitespace between names is unbounded.
  // PDF whitespace and delimiters terminate names; /Pages and /PageExtra do
  // not identify a page. Each slash is visited once, with no chunk duplicates.
  const whitespace = b => b === 0 || b === 9 || b === 10 || b === 12 || b === 13 || b === 32;
  const delimiter = b => b === undefined || whitespace(b) || b === 40 || b === 41 ||
    b === 60 || b === 62 || b === 91 || b === 93 || b === 123 || b === 125 || b === 47 || b === 37;
  let count = 0;
  for (let i = 0; i < u8.length - 9; i++) {
    if (u8[i] !== 47 || u8[i + 1] !== 84 || u8[i + 2] !== 121 || u8[i + 3] !== 112 || u8[i + 4] !== 101) continue;
    let j = i + 5;
    while (whitespace(u8[j])) j++;
    if (u8[j] === 47 && u8[j + 1] === 80 && u8[j + 2] === 97 && u8[j + 3] === 103 &&
        u8[j + 4] === 101 && delimiter(u8[j + 5])) count++;
    i = j - 1;
  }
  return count;
}

function pbpOcrValidateInput({ bytes, byteLength, fileName, mimeType, engine = "deepseek" } = {}) {
  const spec = pbpOcrGetEngineSpec(engine);
  const u8 = bytes instanceof Uint8Array
    ? bytes
    : (bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : null);
  const size = u8 ? u8.byteLength : (Number.isFinite(Number(byteLength)) ? Number(byteLength) : 0);
  if (size <= 0) return { ok: false, code: "empty_file", engine: spec.id };
  if (size > spec.maxFileBytes) {
    return { ok: false, code: "file_too_large", engine: spec.id, maxFileBytes: spec.maxFileBytes };
  }
  let fmt = null;
  if (u8) {
    // When actual file bytes are present, magic bytes are authoritative so an
    // HTML login/404 page served from a `.pdf` URL is rejected before paid upload.
    fmt = pbpOcrDetectMagicFormat(u8);
    if (!fmt) return { ok: false, code: "unsupported_type", engine: spec.id };
  } else {
    fmt = pbpOcrDetectMetaFormat(fileName, mimeType);
    if (!fmt) return { ok: false, code: "unsupported_type", engine: spec.id };
  }
  let estimatedPages = 0;
  if (fmt.ext === "pdf" && u8) {
    estimatedPages = pbpOcrEstimatePdfPages(u8);
    if (estimatedPages > spec.maxPdfPages) {
      return { ok: false, code: "too_many_pages", engine: spec.id, estimatedPages };
    }
  }
  return {
    ok: true,
    engine: spec.id,
    ext: fmt.ext,
    mime: fmt.mime,
    byteLength: size,
    estimatedPages,
    fileName: _pbpOcrSafeFileName(fileName, fmt.ext),
  };
}

async function pbpOcrSha256Hex(bytes) {
  const buf = bytes instanceof Uint8Array
    ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
    : bytes;
  const digest = await crypto.subtle.digest("SHA-256", buf);
  const view = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < view.length; i++) {
    hex += view[i].toString(16).padStart(2, "0");
  }
  return hex;
}

// Cancelable chunked base64 encoder for JSON-base64 OCR engines (Codex A3).
// Each non-final slice is a multiple of 3 bytes (3 MiB) so slices encode without
// mid-stream padding and concatenate cleanly without large spread calls.
async function pbpOcrBytesToBase64Async(bytes, signal) {
  const u8 = bytes instanceof Uint8Array
    ? bytes
    : (bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : null);
  if (!u8 || u8.byteLength === 0) return "";
  const SLICE_BYTES = 3 * 1024 * 1024;
  const SUB_BYTES = 24576;
  const parts = [];
  for (let offset = 0; offset < u8.byteLength; offset += SLICE_BYTES) {
    if (signal && signal.aborted) {
      parts.length = 0;
      return null;
    }
    const end = Math.min(offset + SLICE_BYTES, u8.byteLength);
    let binary = "";
    for (let i = offset; i < end; i += SUB_BYTES) {
      const subEnd = Math.min(i + SUB_BYTES, end);
      const chars = new Array(subEnd - i);
      for (let j = i; j < subEnd; j++) chars[j - i] = String.fromCharCode(u8[j]);
      binary += chars.join("");
    }
    parts.push(btoa(binary));
    binary = "";
    if (end < u8.byteLength) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }
  if (signal && signal.aborted) {
    parts.length = 0;
    return null;
  }
  return parts.join("");
}

// Strict 2-field multipart builder: DeepSeek `/v1/tools/ocr` rejects any extra
// form field with HTTP 400. Callers must NEVER set a manual Content-Type header.
function pbpOcrBuildFormData(blob, fileName, purpose) {
  const fd = new FormData();
  fd.append("purpose", pbpOcrNormalizePurpose(purpose, "deepseek"));
  fd.append("file", blob, _pbpOcrSafeFileName(fileName, ""));
  return fd;
}

// Stateless Mistral `/v1/ocr` request payload builder:
// PDF uses `document_url`; PNG/JPEG/WebP uses `image_url`. Crop base64 is
// explicitly disabled (`include_image_base64: false`) and tables stay inline.
function pbpOcrBuildMistralPayload({ base64, mime, ext } = {}) {
  const normMime = String(mime || "").split(";")[0].trim().toLowerCase() || (ext === "pdf" ? "application/pdf" : "image/png");
  const isPdf = ext === "pdf" || normMime === "application/pdf";
  const dataUri = "data:" + (isPdf ? "application/pdf" : normMime) + ";base64," + String(base64 || "");
  return {
    model: PBP_OCR_MISTRAL_MODEL,
    document: isPdf
      ? { type: "document_url", document_url: dataUri }
      : { type: "image_url", image_url: dataUri },
    include_image_base64: false,
  };
}

const PBP_OCR_LAYOUT_LABELS = new Set([
  "title", "sub_title", "subtitle", "text", "paragraph", "table", "table_caption",
  "table_footnote", "image", "image_caption", "figure", "figure_caption", "formula",
  "equation", "list", "list_item", "header", "footer", "page_number", "code",
  "footnote", "reference", "abstract", "author", "seal", "handwriting", "caption",
]);
const PBP_OCR_EMPTY_LAYOUT_LABELS = new Set(["image", "figure", "seal"]);

// Strip DeepSeek OCR grounding spans (`<｜ref｜>label<｜/ref｜><｜box｜>[[...]]<｜/box｜>`
// or `<|ref|>label<|/ref|><|det|>[[...]]<|/det|>`, using either fullwidth U+FF5C `｜`
// or ASCII `|`). Layout class headers before recognized lines are dropped; inline
// grounded text inside `<ref>...</ref>` is preserved without its bounding box.
function pbpOcrStripGroundingTags(rawText) {
  if (typeof rawText !== "string" || !rawText) return "";
  let text = rawText.replace(/\r\n?/g, "\n");
  if (!/<[|｜](?:ref|box|det|grounding|end▁of▁sentence)[|｜]>/.test(text)) {
    return text.replace(/\n{3,}/g, "\n\n").trim();
  }
  const spanRe = /<[|｜]ref[|｜]>([\s\S]*?)<[|｜]\/ref[|｜]>\s*<[|｜](?:box|det)[|｜]>\s*\[\[[\s\S]*?\]\]\s*<[|｜]\/(?:box|det)[|｜]>([ \t]*\n?)/g;
  // Probe whether removing layout-class spans leaves non-empty body content.
  const strippedIfClass = text
    .replace(spanRe, (_m, inner, tail) => {
      const trimmed = String(inner || "").trim();
      const lower = trimmed.toLowerCase();
      if (PBP_OCR_EMPTY_LAYOUT_LABELS.has(lower) || PBP_OCR_LAYOUT_LABELS.has(lower)) return "";
      return trimmed ? trimmed + (tail || "") : "";
    })
    .replace(/<[|｜](?:box|det)[|｜]>\s*\[\[[\s\S]*?\]\]\s*<[|｜]\/(?:box|det)[|｜]>/g, "")
    .replace(/<[|｜]\/?(?:ref|box|grounding|det|end▁of▁sentence)[|｜]>/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (strippedIfClass) return strippedIfClass;
  // Fallback when the entire page consisted of a single grounded token whose text
  // happened to match a non-image word (e.g. a slide containing only "Abstract").
  return text
    .replace(spanRe, (_m, inner, tail) => {
      const trimmed = String(inner || "").trim();
      if (!trimmed || PBP_OCR_EMPTY_LAYOUT_LABELS.has(trimmed.toLowerCase())) return "";
      return trimmed + (tail || "");
    })
    .replace(/<[|｜](?:box|det)[|｜]>\s*\[\[[\s\S]*?\]\]\s*<[|｜]\/(?:box|det)[|｜]>/g, "")
    .replace(/<[|｜]\/?(?:ref|box|grounding|det|end▁of▁sentence)[|｜]>/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// `pbpOcrSanitizeMarkdown` lives in `shared.js` (single data-layer choke point
// covering live OCR parsing, IDB v1->v2 migration, cache reuse, and reader restore).
function _pbpOcrSanitize(md) {
  return typeof pbpOcrSanitizeMarkdown === "function" ? pbpOcrSanitizeMarkdown(md) : String(md || "").trim();
}

function pbpOcrTruncationLine(pageNum) {
  const label = String(pageNum);
  if (typeof t === "function") {
    const localized = t("mdOcrTruncatedPage", label);
    if (localized && localized !== "mdOcrTruncatedPage") return localized;
  }
  return `[Note: Page ${label} exceeded the single-page OCR output limit and was truncated.]`;
}

function _pbpOcrExtractErrMessage(parsed) {
  if (!parsed || typeof parsed !== "object") return "";
  const clean = (s) => String(s || "").replace(/\s+/g, " ").trim().slice(0, 240);
  if (parsed.error && typeof parsed.error === "object" && typeof parsed.error.message === "string") {
    return clean(parsed.error.message);
  }
  if (typeof parsed.error === "string" && parsed.error.trim()) return clean(parsed.error);
  if (typeof parsed.message === "string" && parsed.message.trim()) return clean(parsed.message);
  if (typeof parsed.detail === "string" && parsed.detail.trim()) return clean(parsed.detail);
  if (Array.isArray(parsed.detail)) {
    const joined = parsed.detail
      .map((d) => (typeof d === "string" ? d : (d && typeof d.msg === "string" ? d.msg : "")))
      .filter(Boolean)
      .join("; ");
    if (joined) return clean(joined);
  }
  return "";
}

// Parse Mistral `/v1/ocr` HTTP status + JSON body (Codex A3 + B6):
// - Enforces 0-based page index ordering, duplicate detection, contiguous page
//   coverage, and optional `usage_info.pages_processed` consistency (blank
//   pages remain valid and are not misclassified as missing).
// - Keeps tables inline, reassembles separate header/footer text if returned,
//   and strips all image embeds via `pbpOcrSanitizeMarkdown`.
function pbpOcrParseMistralResponse(status, rawBodyText) {
  const text = typeof rawBodyText === "string" ? rawBodyText.trim() : "";
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch (_) {
      // swallow-ok: non-JSON gateway response handled by status checks below
      parsed = null;
    }
  }
  const errObj = parsed && typeof parsed === "object" && parsed.error && typeof parsed.error === "object"
    ? parsed.error
    : null;
  const errMsg = _pbpOcrExtractErrMessage(parsed);
  const errCode = String(
    (errObj && typeof errObj.code === "string" ? errObj.code : "") ||
    (parsed && typeof parsed.code === "string" ? parsed.code : "") ||
    (parsed && typeof parsed.type === "string" ? parsed.type : "")
  ).toLowerCase();

  if (status === 401 || status === 403 || errCode === "authentication_error" || errCode === "invalid_api_key" || errCode === "unauthorized") {
    return { ok: false, code: "mistral_auth", engine: "mistral", detail: errMsg };
  }
  if (status === 413 || errCode === "file_too_large" || /(?:30|50)\s*mb|payload\s+too\s+large|too\s+large/i.test(errMsg)) {
    return { ok: false, code: "file_too_large", engine: "mistral", maxFileBytes: PBP_OCR_MISTRAL_MAX_FILE_BYTES, detail: errMsg };
  }
  if (status === 429 || errCode === "rate_limit_exceeded" || errCode === "rate_limited") {
    return { ok: false, code: "rate_limited", engine: "mistral", detail: errMsg };
  }
  if ((status === 400 || status === 422 || errObj) && /1[_,]?000\s*page|page\s*limit|too\s+many\s+pages|exceeds?\s+maximum\s+pages/i.test(errMsg)) {
    return { ok: false, code: "too_many_pages", engine: "mistral", detail: errMsg };
  }
  if (status === 400 || status === 422) {
    return { ok: false, code: "bad_request", engine: "mistral", detail: errMsg };
  }
  if (status < 200 || status >= 300) {
    return { ok: false, code: "server_error", engine: "mistral", status, detail: errMsg };
  }
  if (errObj) {
    return { ok: false, code: "bad_request", engine: "mistral", detail: errMsg };
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.pages) || parsed.pages.length === 0) {
    return { ok: false, code: "bad_response", engine: "mistral", detail: errMsg };
  }

  const seenIndices = new Set();
  const normalizedPages = [];
  for (const rawPage of parsed.pages) {
    if (!rawPage || typeof rawPage !== "object") {
      return { ok: false, code: "bad_response", engine: "mistral", detail: "invalid_page" };
    }
    if (!Number.isInteger(rawPage.index) || rawPage.index < 0) {
      return { ok: false, code: "bad_response", engine: "mistral", detail: "invalid_page_index" };
    }
    if (seenIndices.has(rawPage.index)) {
      return { ok: false, code: "bad_response", engine: "mistral", detail: "duplicate_page_index" };
    }
    if (typeof rawPage.markdown !== "string") {
      return { ok: false, code: "bad_response", engine: "mistral", detail: "invalid_page_markdown" };
    }
    seenIndices.add(rawPage.index);
    normalizedPages.push({
      index: rawPage.index,
      markdown: rawPage.markdown,
      header: typeof rawPage.header === "string" ? rawPage.header.trim() : "",
      footer: typeof rawPage.footer === "string" ? rawPage.footer.trim() : "",
      tables: Array.isArray(rawPage.tables) ? rawPage.tables : [],
    });
  }
  normalizedPages.sort((a, b) => a.index - b.index);
  for (let i = 0; i < normalizedPages.length; i++) {
    if (normalizedPages[i].index !== i) {
      return { ok: false, code: "bad_response", engine: "mistral", detail: "missing_pages" };
    }
  }
  let usagePages = 0;
  if (parsed.usage_info && typeof parsed.usage_info === "object"
      && Object.prototype.hasOwnProperty.call(parsed.usage_info, "pages_processed")
      && parsed.usage_info.pages_processed !== undefined) {
    if (!Number.isInteger(parsed.usage_info.pages_processed)
        || parsed.usage_info.pages_processed <= 0
        || parsed.usage_info.pages_processed !== normalizedPages.length) {
      return { ok: false, code: "bad_response", engine: "mistral", detail: "missing_pages" };
    }
    usagePages = parsed.usage_info.pages_processed;
  }

  const blocks = [];
  for (const page of normalizedPages) {
    let body = page.markdown;
    if (page.tables.length) {
      for (const tbl of page.tables) {
        if (!tbl || typeof tbl.id !== "string" || typeof tbl.content !== "string" || !tbl.id.trim()) continue;
        const esc = tbl.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const refRe = new RegExp("\\[" + esc + "\\]\\(" + esc + "\\)", "g");
        if (refRe.test(body)) body = body.replace(refRe, () => tbl.content.trim());
      }
    }
    const pieces = [];
    const trimmedBody = body.trim();
    if (page.header && (!trimmedBody || !trimmedBody.startsWith(page.header))) pieces.push(page.header);
    if (trimmedBody) pieces.push(trimmedBody);
    if (page.footer && (!trimmedBody || !trimmedBody.endsWith(page.footer))) pieces.push(page.footer);
    const cleaned = _pbpOcrSanitize(pieces.join("\n\n"));
    if (cleaned) blocks.push(cleaned);
  }

  const markdown = blocks.join("\n\n---\n\n").trim();
  if (!markdown) return { ok: false, code: "empty", engine: "mistral" };

  return {
    ok: true,
    engine: "mistral",
    id: typeof parsed.id === "string" ? parsed.id : "",
    model: typeof parsed.model === "string" && parsed.model.trim() ? parsed.model.trim() : PBP_OCR_MISTRAL_MODEL,
    purpose: "text_recognition",
    pageCount: usagePages || normalizedPages.length,
    truncatedPages: [],
    markdown,
  };
}

// Parse OCR HTTP status + body text (dispatches by `opts.engine`; defaults to
// DeepSeek `/v1/tools/ocr`, which may begin with `\n` keep-alive heartbeats and
// may carry `{"error": ...}` even on HTTP 200).
function pbpOcrParseResponse(status, rawBodyText, opts = {}) {
  if (opts && opts.engine === "mistral") {
    return pbpOcrParseMistralResponse(status, rawBodyText);
  }
  const text = typeof rawBodyText === "string" ? rawBodyText.trim() : "";
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch (_) {
      // swallow-ok: non-JSON gateway/keepalive failure handled by status checks below
      parsed = null;
    }
  }
  const errObj = parsed && typeof parsed === "object" && parsed.error && typeof parsed.error === "object"
    ? parsed.error
    : null;
  const errMsg = _pbpOcrExtractErrMessage(parsed);
  const errCode = errObj && typeof errObj.code === "string" ? errObj.code.toLowerCase() : "";

  if (status === 401 || status === 403 || errCode === "authentication_error" || errCode === "invalid_api_key") {
    return { ok: false, code: "deepseek_auth", engine: "deepseek", detail: errMsg };
  }
  if (status === 413 || errCode === "file_too_large" || /100\s*mb|too\s+large/i.test(errMsg)) {
    return { ok: false, code: "file_too_large", engine: "deepseek", maxFileBytes: PBP_OCR_MAX_FILE_BYTES, detail: errMsg };
  }
  if (status === 429 || errCode === "rate_limit_exceeded") {
    return { ok: false, code: "rate_limited", engine: "deepseek", detail: errMsg };
  }
  if ((status === 400 || errObj) && /1[_,]?000\s*page|page\s*limit|too\s+many\s+pages/i.test(errMsg)) {
    return { ok: false, code: "too_many_pages", engine: "deepseek", detail: errMsg };
  }
  if (status === 400) {
    return { ok: false, code: "bad_request", engine: "deepseek", detail: errMsg };
  }
  if (status < 200 || status >= 300) {
    return { ok: false, code: "server_error", engine: "deepseek", status, detail: errMsg };
  }
  if (errObj) {
    return { ok: false, code: status === 200 && errCode ? "bad_request" : "server_error", engine: "deepseek", detail: errMsg };
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.pages)) {
    return { ok: false, code: "bad_response", engine: "deepseek", detail: errMsg };
  }

  const ordered = parsed.pages
    .map((p, idx) => ({
      index: p && Number.isInteger(p.index) && p.index >= 0 ? p.index : idx,
      text: p && typeof p.text === "string" ? p.text : "",
      finishReason: p && typeof p.finish_reason === "string" ? p.finish_reason : "",
    }))
    .sort((a, b) => a.index - b.index);

  const truncatedPages = [];
  const blocks = [];
  for (const page of ordered) {
    let cleaned = _pbpOcrSanitize(pbpOcrStripGroundingTags(page.text));
    const pageNum = page.index + 1;
    if (page.finishReason === "length") {
      truncatedPages.push(pageNum);
      const note = "> " + pbpOcrTruncationLine(pageNum);
      cleaned = cleaned ? cleaned + "\n\n" + note : note;
    }
    if (cleaned) blocks.push(cleaned);
  }

  const markdown = blocks.join("\n\n---\n\n").trim();
  if (!markdown) return { ok: false, code: "empty", engine: "deepseek" };

  const rawPageCount = Number(parsed.page_count);
  const pageCount = Number.isFinite(rawPageCount) && rawPageCount > 0 ? Math.floor(rawPageCount) : ordered.length;
  return {
    ok: true,
    engine: "deepseek",
    id: typeof parsed.id === "string" ? parsed.id : "",
    purpose: pbpOcrNormalizePurpose(parsed.purpose || opts.purpose, "deepseek"),
    pageCount,
    truncatedPages,
    markdown,
  };
}

function pbpOcrErrorMessage(res) {
  const code = res && res.code;
  const isMistral = res && res.engine === "mistral";
  const spec = pbpOcrGetEngineSpec(isMistral ? "mistral" : "deepseek");
  if (code === "deepseek_key_missing") return t("deepseekFetchKeyMissing");
  if (code === "deepseek_auth") return t("deepseekFetchAuthFailed");
  if (code === "mistral_key_missing") return t("mdOcrMistralKeyMissing");
  if (code === "mistral_auth") return t("mdOcrMistralAuthFailed");
  if (code === "host_permission") return t("aiErrorHostPermission", (res && res.origin) || spec.originLabel);
  if (code === "unsupported_type") return t("mdOcrErrUnsupported");
  if (code === "empty_file") return t("mdOcrErrEmptyFile");
  if (code === "file_too_large") return t(isMistral ? "mdOcrErrTooLargeMistral" : "mdOcrErrTooLarge");
  if (code === "too_many_pages") return t(isMistral ? "mdOcrErrTooManyPagesMistral" : "mdOcrErrTooManyPages");
  if (code === "empty") return t("mdPreviewNoContent");
  if (code === "rate_limited") return t("pinboardErrorRateLimit");
  if (code === "timeout") return t("pinboardErrorTimeout");
  if (code === "network") return t("pinboardErrorOffline");
  if (code === "bad_request" && res && res.detail) {
    return t(isMistral ? "mdOcrErrBadRequestMistral" : "mdOcrErrBadRequest", res.detail);
  }
  return t("mdOcrErrFailed");
}

function _pbpOcrFileNameFromResponse(url, contentDisposition) {
  if (typeof contentDisposition === "string" && contentDisposition) {
    const utf8Match = /filename\*\s*=\s*UTF-8''([^;\r\n]+)/i.exec(contentDisposition);
    if (utf8Match) {
      try { return decodeURIComponent(utf8Match[1].trim()); } catch (_) { /* swallow-ok: malformed RFC5987 encoding falls back */ }
    }
    const plainMatch = /filename\s*=\s*"?([^";\r\n]+)"?/i.exec(contentDisposition);
    if (plainMatch && plainMatch[1].trim()) return plainMatch[1].trim();
  }
  try {
    const u = new URL(url);
    const seg = (u.pathname || "").split("/").filter(Boolean).pop() || "";
    if (seg) return decodeURIComponent(seg);
  } catch (_) { /* swallow-ok: fallback to generic document name */ }
  return "document";
}

async function pbpOcrFetchRemoteBytes(targetUrl, signal, maxBytes = PBP_OCR_MAX_FILE_BYTES, timeoutMs = PBP_OCR_TIMEOUT_MS) {
  const pattern = typeof pbpEndpointOriginPattern === "function" ? pbpEndpointOriginPattern(targetUrl) : "";
  if (!pattern || (typeof pbpIsLocalDocUrl === "function" && pbpIsLocalDocUrl(targetUrl))) {
    return { ok: false, code: "unsupported_type" };
  }
  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort("timeout");
  }, Math.max(1000, Number(timeoutMs) || PBP_OCR_TIMEOUT_MS));
  const onCallerAbort = () => ac.abort(signal && signal.reason ? signal.reason : "caller");
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer);
      return { ok: false, code: signal.reason === "timeout" ? "timeout" : "aborted" };
    }
    signal.addEventListener("abort", onCallerAbort, { once: true });
  }
  const cleanup = () => {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onCallerAbort);
  };
  let resp;
  try {
    resp = await fetch(targetUrl, {
      method: "GET",
      credentials: "omit",
      redirect: "error",
      signal: ac.signal,
    });
  } catch (e) {
    cleanup();
    if (timedOut || (signal && signal.reason === "timeout")) return { ok: false, code: "timeout" };
    if (e && e.name === "AbortError") return { ok: false, code: "aborted" };
    return { ok: false, code: "network" };
  }
  if (!resp.ok) {
    cleanup();
    if (resp.status === 413) return { ok: false, code: "file_too_large" };
    if (resp.status === 429) return { ok: false, code: "rate_limited" };
    return { ok: false, code: "server_error", status: resp.status };
  }
  const declaredLen = Number(resp.headers?.get?.("content-length") || 0);
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    try { await resp.body?.cancel?.(); } catch (_) { /* swallow-ok: stream cancel best-effort */ }
    cleanup();
    return { ok: false, code: "file_too_large" };
  }

  let bytes = null;
  if (resp.body && typeof resp.body.getReader === "function") {
    const reader = resp.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const u8 = value instanceof Uint8Array ? value : new Uint8Array(value);
        total += u8.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch (_) { /* swallow-ok: cancel best-effort */ }
          cleanup();
          return { ok: false, code: "file_too_large" };
        }
        chunks.push(u8);
      }
    } catch (e) {
      cleanup();
      if (timedOut || (signal && signal.reason === "timeout")) return { ok: false, code: "timeout" };
      if (e && e.name === "AbortError") return { ok: false, code: "aborted" };
      return { ok: false, code: "network" };
    }
    cleanup();
    bytes = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      bytes.set(c, offset);
      offset += c.byteLength;
    }
  } else {
    try {
      const ab = await resp.arrayBuffer();
      cleanup();
      if (ab.byteLength > maxBytes) return { ok: false, code: "file_too_large" };
      bytes = new Uint8Array(ab);
    } catch (e) {
      cleanup();
      if (timedOut || (signal && signal.reason === "timeout")) return { ok: false, code: "timeout" };
      if (e && e.name === "AbortError") return { ok: false, code: "aborted" };
      return { ok: false, code: "network" };
    }
  }

  const fileName = _pbpOcrFileNameFromResponse(targetUrl, resp.headers?.get?.("content-disposition") || "");
  const mimeType = resp.headers?.get?.("content-type") || "";
  return { ok: true, bytes, fileName, mimeType };
}

async function _pbpOcrReadEngineKey(engine = "deepseek") {
  const spec = pbpOcrGetEngineSpec(engine);
  if (typeof pbpReadSettingsWithSecrets !== "function") return "";
  try {
    const raw = await pbpReadSettingsWithSecrets({ [spec.keyField]: "" });
    const s = typeof deobfuscateSettings === "function" ? deobfuscateSettings(raw) : raw;
    return typeof s[spec.keyField] === "string" ? s[spec.keyField].trim() : "";
  } catch (e) {
    console.warn("[ocr] settings read failed:", e?.name, e?.message);
    return "";
  }
}

async function _pbpOcrCheckEnginePermission(spec) {
  if (typeof chrome === "undefined" || !chrome.permissions?.contains) return true;
  try {
    return Boolean(await chrome.permissions.contains({ origins: [spec.originPattern] }));
  } catch (e) {
    console.warn("[ocr] permission check failed:", e?.name, e?.message);
    return false;
  }
}

async function pbpOcrRunUpload({ bytes, fileName, mimeType, purpose, engine = "deepseek", sourceUrl = "", force = false, signal, timeoutMs = PBP_OCR_TIMEOUT_MS } = {}) {
  const spec = pbpOcrGetEngineSpec(engine);
  if (signal && signal.aborted) return { ok: false, code: "aborted", engine: spec.id };
  const normalizedPurpose = pbpOcrNormalizePurpose(purpose, spec.id);
  const check = pbpOcrValidateInput({ bytes, fileName, mimeType, engine: spec.id });
  if (!check.ok) return check;

  let u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const sha256 = await pbpOcrSha256Hex(u8);
  if (signal && signal.aborted) return { ok: false, code: "aborted", engine: spec.id };
  const isOnlineSource = Boolean(sourceUrl && typeof pbpIsLocalDocUrl === "function" && !pbpIsLocalDocUrl(sourceUrl));
  const docUrl = isOnlineSource ? sourceUrl : pbpLocalDocUrlFromSha256(sha256);
  if (!docUrl) return { ok: false, code: "bad_request", engine: spec.id };

  if (!force && typeof pbpOcrDocsFindBySha256 === "function") {
    const hit = await pbpOcrDocsFindBySha256(sha256, normalizedPurpose, spec.id);
    if (signal && signal.aborted) return { ok: false, code: "aborted", engine: spec.id };
    const safeHitMd = hit && typeof hit.markdown === "string" ? _pbpOcrSanitize(hit.markdown) : "";
    if (hit && safeHitMd) {
      const reused = {
        url: docUrl,
        engine: spec.id,
        sha256,
        sourceUrl: isOnlineSource ? sourceUrl : "",
        fileName: check.fileName,
        mimeType: check.mime,
        purpose: normalizedPurpose,
        pageCount: hit.pageCount,
        truncatedPages: hit.truncatedPages,
        markdown: safeHitMd,
      };
      const saved = typeof pbpOcrDocsPut === "function" ? await pbpOcrDocsPut(reused) : null;
      if (signal && signal.aborted) return { ok: false, code: "aborted", engine: spec.id };
      const cacheSaved = Boolean(saved);
      return { ok: true, engine: spec.id, cached: true, cacheSaved, doc: { ...(saved || { ...hit, ...reused }), engine: spec.id, cacheSaved } };
    }
  }

  let apiKey = await _pbpOcrReadEngineKey(spec.id);
  if (signal && signal.aborted) return { ok: false, code: "aborted", engine: spec.id };
  if (!apiKey) return { ok: false, code: spec.keyMissingCode, engine: spec.id };

  if (!(await _pbpOcrCheckEnginePermission(spec))) {
    if (signal && signal.aborted) return { ok: false, code: "aborted", engine: spec.id };
    return { ok: false, code: "host_permission", engine: spec.id, origin: spec.originLabel };
  }
  if (signal && signal.aborted) return { ok: false, code: "aborted", engine: spec.id };

  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort("timeout");
  }, Math.max(1000, Number(timeoutMs) || PBP_OCR_TIMEOUT_MS));
  const onCallerAbort = () => ac.abort("caller");
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer);
      return { ok: false, code: "aborted", engine: spec.id };
    }
    signal.addEventListener("abort", onCallerAbort, { once: true });
  }

  // Track live OCR key/sync storage mutations AND host permission revocations
  // while encoding or verifying so deleting/rotating a key OR revoking host
  // permission in either order can never submit a stale credential or revoked
  // request (Codex R1-1 + R2-1 + R3-1).
  let configMutationSeq = 0;
  const onOcrStorageChanged = (changes, area) => {
    if ((area === "local" || area === "sync") && changes &&
        (changes.deepseekApiKey || changes.mistralApiKey || changes.optSyncEnabled || changes.syncApiKeys)) {
      configMutationSeq++;
    }
  };
  const onOcrPermRemoved = () => {
    configMutationSeq++;
  };
  const hasStorageEvents = typeof chrome !== "undefined" && Boolean(chrome.storage?.onChanged?.addListener);
  const hasPermRemovedEvents = typeof chrome !== "undefined" && Boolean(chrome.permissions?.onRemoved?.addListener);
  if (hasStorageEvents) chrome.storage.onChanged.addListener(onOcrStorageChanged);
  if (hasPermRemovedEvents) chrome.permissions.onRemoved.addListener(onOcrPermRemoved);

  const verifyFreshCredsAndPerm = async () => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const seqStart = configMutationSeq;
      const latestKey = await _pbpOcrReadEngineKey(spec.id);
      if (ac.signal.aborted) {
        return { ok: false, code: timedOut ? "timeout" : "aborted", engine: spec.id };
      }
      if (!latestKey) {
        return { ok: false, code: spec.keyMissingCode, engine: spec.id };
      }
      const stillGranted = await _pbpOcrCheckEnginePermission(spec);
      if (ac.signal.aborted) {
        return { ok: false, code: timedOut ? "timeout" : "aborted", engine: spec.id };
      }
      if (!stillGranted) {
        return { ok: false, code: "host_permission", engine: spec.id, origin: spec.originLabel };
      }
      if (configMutationSeq === seqStart) {
        return { ok: true, apiKey: latestKey };
      }
    }
    return { ok: false, code: spec.keyMissingCode, engine: spec.id };
  };

  let resp;
  let rawText = "";
  try {
    if (spec.transport === "json_base64") {
      let b64 = await pbpOcrBytesToBase64Async(u8, ac.signal);
      u8 = null;
      if (b64 === null || ac.signal.aborted) {
        return { ok: false, code: timedOut ? "timeout" : "aborted", engine: spec.id };
      }
      const fresh = await verifyFreshCredsAndPerm();
      if (!fresh.ok) {
        b64 = null;
        return fresh;
      }
      apiKey = fresh.apiKey;
      let payloadJson = JSON.stringify(pbpOcrBuildMistralPayload({ base64: b64, mime: check.mime, ext: check.ext }));
      b64 = null;
      const bodyToSend = payloadJson;
      payloadJson = null;
      resp = await fetch(spec.endpoint, {
        method: "POST",
        headers: {
          Authorization: "Bearer " + apiKey,
          "Content-Type": "application/json",
        },
        body: bodyToSend,
        credentials: "omit",
        redirect: "error",
        signal: ac.signal,
      });
    } else {
      const fresh = await verifyFreshCredsAndPerm();
      if (!fresh.ok) {
        u8 = null;
        return fresh;
      }
      apiKey = fresh.apiKey;
      const blob = new Blob([u8], { type: check.mime });
      u8 = null;
      const formData = pbpOcrBuildFormData(blob, check.fileName, normalizedPurpose);
      resp = await fetch(spec.endpoint, {
        method: "POST",
        headers: { Authorization: "Bearer " + apiKey },
        body: formData,
        credentials: "omit",
        redirect: "error",
        signal: ac.signal,
      });
    }

    // Bounded response byte cap (32 MiB on the wire; note transient decoded JS
    // string + chunk buffers use additional heap during assembly).
    const PBP_OCR_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
    if (resp.body && typeof resp.body.getReader === "function") {
      const reader = resp.body.getReader();
      const chunks = [];
      let totalBytes = 0;
      try {
        while (true) {
          if (ac.signal.aborted) {
            try { await reader.cancel(); } catch (_) { /* swallow-ok: reader already closed */ }
            return { ok: false, code: timedOut ? "timeout" : "aborted", engine: spec.id };
          }
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength) {
            totalBytes += value.byteLength;
            if (totalBytes > PBP_OCR_MAX_RESPONSE_BYTES) {
              try { await reader.cancel(); } catch (_) { /* swallow-ok: reader already closed */ }
              return { ok: false, code: "bad_response", engine: spec.id, detail: "response_too_large" };
            }
            chunks.push(value);
          }
        }
      } finally {
        try { reader.releaseLock(); } catch (_) { /* swallow-ok: lock already released */ }
      }
      const merged = new Uint8Array(totalBytes);
      let off = 0;
      for (const c of chunks) {
        merged.set(c, off);
        off += c.byteLength;
      }
      rawText = new TextDecoder("utf-8").decode(merged);
    } else {
      rawText = await resp.text();
      if (rawText.length > PBP_OCR_MAX_RESPONSE_BYTES) {
        return { ok: false, code: "bad_response", engine: spec.id, detail: "response_too_large" };
      }
    }
  } catch (e) {
    u8 = null;
    if (timedOut) return { ok: false, code: "timeout", engine: spec.id };
    if (e && e.name === "AbortError") return { ok: false, code: "aborted", engine: spec.id };
    return { ok: false, code: "network", engine: spec.id };
  } finally {
    u8 = null;
    if (hasStorageEvents) chrome.storage.onChanged.removeListener(onOcrStorageChanged);
    if (hasPermRemovedEvents) chrome.permissions.onRemoved.removeListener(onOcrPermRemoved);
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onCallerAbort);
  }

  if (signal && signal.aborted) return { ok: false, code: "aborted", engine: spec.id };
  const parsed = pbpOcrParseResponse(resp.status, rawText, { engine: spec.id, purpose: normalizedPurpose });
  if (!parsed.ok) return parsed;

  const recordInput = {
    url: docUrl,
    engine: spec.id,
    sha256,
    sourceUrl: isOnlineSource ? sourceUrl : "",
    fileName: check.fileName,
    mimeType: check.mime,
    purpose: parsed.purpose,
    pageCount: parsed.pageCount,
    truncatedPages: parsed.truncatedPages,
    markdown: parsed.markdown,
  };
  const stored = typeof pbpOcrDocsPut === "function" ? await pbpOcrDocsPut(recordInput) : null;
  if (signal && signal.aborted) return { ok: false, code: "aborted", engine: spec.id };
  const cacheSaved = Boolean(stored);
  const fallbackDoc = { ...recordInput, byteSize: parsed.markdown.length, createdAt: Date.now(), accessedAt: Date.now() };
  return {
    ok: true,
    engine: spec.id,
    cached: false,
    cacheSaved,
    doc: { ...(stored || fallbackDoc), engine: spec.id, cacheSaved },
  };
}

// ============================================================
// Reader UI Integration (`md-preview.html`)
// ============================================================
let _pbpOcrHiddenInput = null;
let _pbpOcrDropPop = null;
let _pbpOcrPanelActiveAbort = null;
let _pbpOcrPanelRenderGen = 0;
let _pbpOcrPanelReopening = false;
let _pbpOcrDropActiveAbort = null;
let _pbpOcrEngines = [];
let _pbpOcrKeyReady = false;
let _pbpOcrKeyLoaded = false;
let _pbpOcrConfigGen = 0;
let _pbpOcrLatestRefreshPromise = Promise.resolve(false);
let _pbpOcrMountedPanelOpts = null;

function _pbpOcrNormalizeEngineList(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const id of PBP_OCR_ENGINE_ORDER) {
    if (list.includes(id) && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function pbpOcrGetConfiguredEngines() {
  return _pbpOcrEngines.slice();
}

function pbpOcrIsAvailable() {
  return _pbpOcrKeyReady;
}

function _pbpOcrSyncAvailabilityDom() {
  if (typeof document === "undefined") return;
  const railImportBtn = document.getElementById("rail-ocr-btn");
  if (railImportBtn) {
    railImportBtn.hidden = !_pbpOcrKeyReady;
    const ident = typeof railImportBtn.closest === "function" ? railImportBtn.closest(".rail-ident") : null;
    if (ident) {
      if (_pbpOcrKeyReady) ident.dataset.hasOcr = "1";
      else delete ident.dataset.hasOcr;
    }
  }
  const srcImportBtn = document.getElementById("btn-import-ocr");
  if (srcImportBtn) srcImportBtn.hidden = !_pbpOcrKeyReady;
  if (!_pbpOcrKeyReady && _pbpOcrDropPop && !_pbpOcrDropActiveAbort) {
    try {
      if (_pbpOcrDropPop.matches(":popover-open")) _pbpOcrDropPop.hidePopover();
    } catch (_) { /* swallow-ok: popover state check */ }
  }
  if (_pbpOcrMountedPanelOpts && !_pbpOcrPanelActiveAbort) {
    const mounted = document.querySelector("#rendered-view > .empty-state.es-ocr");
    if (mounted) {
      const showingMissingKey = mounted.dataset.ocrMissingKey === "1";
      const mountedEngines = mounted.dataset.ocrEngines || "";
      const currentEngines = _pbpOcrEngines.join(",");
      if (showingMissingKey !== !_pbpOcrKeyReady || (_pbpOcrKeyReady && mountedEngines !== currentEngines)) {
        pbpOcrRenderPanel(_pbpOcrMountedPanelOpts);
      }
    } else {
      _pbpOcrMountedPanelOpts = null;
    }
  }
  if (typeof window !== "undefined" && typeof window._pbpReaderSyncEmptyOcrEntry === "function") {
    window._pbpReaderSyncEmptyOcrEntry();
  }
}

function pbpOcrSetConfiguredEngines(engines) {
  ++_pbpOcrConfigGen;
  _pbpOcrKeyLoaded = true;
  _pbpOcrEngines = _pbpOcrNormalizeEngineList(engines);
  _pbpOcrKeyReady = _pbpOcrEngines.length > 0;
  _pbpOcrSyncAvailabilityDom();
}

function pbpOcrSetKeyAvailable(ready) {
  const ok = Boolean(ready);
  pbpOcrSetConfiguredEngines(ok ? (_pbpOcrEngines.length ? _pbpOcrEngines : ["deepseek"]) : []);
}

function pbpOcrRefreshConfig(preloadedSettingsOrPromise) {
  const gen = ++_pbpOcrConfigGen;
  const run = (async () => {
    let engines = [];
    try {
      let settings = preloadedSettingsOrPromise !== undefined
        ? await preloadedSettingsOrPromise
        : null;
      if (!settings) {
        if (typeof pbpReadSettingsWithSecrets === "function") {
          settings = await pbpReadSettingsWithSecrets({ deepseekApiKey: "", mistralApiKey: "" });
        } else if (typeof chrome !== "undefined" && chrome.storage?.local?.get) {
          settings = await chrome.storage.local.get({ deepseekApiKey: "", mistralApiKey: "" });
        }
      }
      if (settings) {
        if (typeof pbpOcrConfiguredEngines === "function") {
          engines = pbpOcrConfiguredEngines(settings);
        } else {
          const hasKey = (val) => Boolean(String(
            typeof deobfuscateKey === "function" && val ? deobfuscateKey(val) : (val || "")
          ).trim());
          if (hasKey(settings.deepseekApiKey)) engines.push("deepseek");
          if (hasKey(settings.mistralApiKey)) engines.push("mistral");
        }
      }
    } catch (_) {
      // swallow-ok: transient storage read failure defaults OCR availability to false
      engines = [];
    }
    if (gen === _pbpOcrConfigGen) {
      _pbpOcrKeyLoaded = true;
      _pbpOcrEngines = _pbpOcrNormalizeEngineList(engines);
      _pbpOcrKeyReady = _pbpOcrEngines.length > 0;
      _pbpOcrSyncAvailabilityDom();
      return _pbpOcrKeyReady;
    }
    return _pbpOcrLatestRefreshPromise;
  })();
  _pbpOcrLatestRefreshPromise = run;
  return run;
}

function pbpOcrAbortActive(reason = "aborted") {
  if (_pbpOcrPanelActiveAbort) {
    _pbpOcrPanelActiveAbort.abort(reason);
    _pbpOcrPanelActiveAbort = null;
  }
  if (_pbpOcrDropActiveAbort) {
    _pbpOcrDropActiveAbort.abort(reason);
    _pbpOcrDropActiveAbort = null;
  }
}

function _pbpOcrSyncIncognitoHint() {
  if (typeof window !== "undefined" && window._pbpReaderSourceIncognito === true) return true;
  try {
    if (typeof location !== "undefined" && new URLSearchParams(location.search).get("incognito") === "1") return true;
  } catch (_) { /* swallow-ok: location search unavailable */ }
  if (typeof chrome !== "undefined" && chrome.extension?.inIncognitoContext === true) return true;
  return false;
}

async function _pbpOcrDetectIncognito(explicitFlag) {
  if (explicitFlag === true || _pbpOcrSyncIncognitoHint()) return true;
  if (typeof chrome !== "undefined" && chrome.tabs?.getCurrent) {
    try {
      const tab = await chrome.tabs.getCurrent();
      if (tab && tab.incognito === true) return true;
    } catch (_) { /* swallow-ok: tabs.getCurrent unsupported in some contexts */ }
  }
  if (typeof chrome !== "undefined" && chrome.windows?.getCurrent) {
    try {
      const win = await chrome.windows.getCurrent();
      if (win && win.incognito === true) return true;
    } catch (_) { /* swallow-ok: windows.getCurrent unsupported */ }
  }
  return false;
}

function _pbpOcrTitleFromFileName(fileName) {
  const base = String(fileName || "").replace(/\.(?:pdf|png|jpe?g|webp)$/i, "").trim();
  return base || String(fileName || "").trim();
}

function _pbpOcrEnsureFileInput(onPicked) {
  if (!_pbpOcrHiddenInput) {
    const inp = document.createElement("input");
    inp.type = "file";
    inp.id = "ocr-file-input";
    inp.accept = PBP_OCR_FILE_ACCEPT;
    inp.hidden = true;
    document.body.appendChild(inp);
    _pbpOcrHiddenInput = inp;
  }
  _pbpOcrHiddenInput.value = "";
  _pbpOcrHiddenInput.onchange = () => {
    const file = _pbpOcrHiddenInput.files && _pbpOcrHiddenInput.files[0];
    if (file && typeof onPicked === "function") onPicked(file);
  };
  _pbpOcrHiddenInput.click();
}

async function _pbpOcrRequestOriginsOnGesture(origins) {
  if (typeof chrome === "undefined" || !chrome.permissions?.request) return { ok: true };
  const unique = [...new Set((origins || []).filter(Boolean))];
  if (!unique.length) return { ok: true };
  let granted = false;
  try {
    granted = await chrome.permissions.request({ origins: unique });
  } catch (e) {
    console.warn("[ocr] permission request failed:", e?.name, e?.message);
    granted = false;
  }
  if (!granted) {
    const first = unique[0].replace(/\/\*$/, "");
    return { ok: false, code: "host_permission", origin: first };
  }
  return { ok: true };
}

async function _pbpOcrReadSlotSnapshot() {
  const info = typeof window !== "undefined" && typeof window._pbpReaderSlotInfo === "function"
    ? window._pbpReaderSlotInfo()
    : null;
  if (!info || !info.slotKey || typeof chrome === "undefined" || !chrome.storage?.local) return null;
  try {
    const cur = (await chrome.storage.local.get(info.slotKey))[info.slotKey];
    return {
      hasSlotSnap: true,
      startSlotNonce: typeof cur?.nonce === "string" ? cur.nonce : "",
      startSlotTs: Number.isFinite(cur?.ts) ? Number(cur.ts) : 0,
      callerSlotNonce: typeof info.pageNonce === "string" ? info.pageNonce : "",
    };
  } catch (_) {
    // swallow-ok: slot snapshot read failure degrades to reader load-time metadata
    return null;
  }
}

async function _pbpOcrOpenDocInReader(doc, handoff = {}, openInNewTab = false) {
  if (!doc || !doc.markdown || typeof chrome === "undefined" || !chrome.storage?.local) return false;
  const isLocal = typeof pbpIsLocalDocUrl === "function" && pbpIsLocalDocUrl(doc.url);
  const currentKey = (() => {
    try { return new URLSearchParams(location.search).get("k") || ""; }
    catch (_) { /* swallow-ok: fallback to fresh UUID */ return ""; }
  })();
  const freshKey = () => ((typeof crypto !== "undefined" && typeof crypto.randomUUID === "function")
    ? crypto.randomUUID()
    : String(Date.now()) + "-" + String(Math.random()).slice(2));
  const sameDocAsSlot = Boolean(!openInNewTab && currentKey && typeof handoff.expectedUrl === "string" && handoff.expectedUrl === doc.url);
  let k = sameDocAsSlot ? currentKey : freshKey();
  let account = typeof handoff.account === "string" ? handoff.account : "";
  if (!account && typeof pbpReadBookmarkConnection === "function") {
    try { account = (await pbpReadBookmarkConnection()).account || ""; }
    catch (_) { /* swallow-ok: proceed with empty bookmark account */ }
  }
  const sourceIncognito = await _pbpOcrDetectIncognito(handoff.sourceIncognito === true);
  const resolvedTitle = (typeof handoff.title === "string" && handoff.title.trim())
    ? handoff.title.trim()
    : (_pbpOcrTitleFromFileName(doc.fileName) || t("mdPreviewUntitled"));
  const ocrSlotNonce = freshKey();
  const docEngine = typeof pbpOcrNormalizeEngine === "function" ? pbpOcrNormalizeEngine(doc.engine) : (doc.engine === "mistral" ? "mistral" : "deepseek");
  const docSource = typeof pbpOcrSourceForEngine === "function" ? pbpOcrSourceForEngine(docEngine) : (docEngine === "mistral" ? "mistral-ocr" : "deepseek-ocr");
  const docPurpose = pbpOcrNormalizePurpose(doc.purpose, docEngine);
  const math = pbpMarkdownHasMath(doc.markdown);
  const buildSlotRecord = (tsVal) => ({
    markdown: doc.markdown,
    math,
    title: resolvedTitle,
    url: doc.url,
    baseUrl: isLocal ? "" : doc.url,
    sourceTabUrl: isLocal ? doc.url : (handoff.sourceTabUrl || doc.url),
    bookmarkUrl: isLocal ? "" : (handoff.bookmarkUrl || doc.url),
    ocrFileName: doc.fileName || "",
    ocrEngine: docEngine,
    ocrPurpose: docPurpose,
    ocrSha256: typeof doc.sha256 === "string" ? doc.sha256 : "",
    ocrMimeType: typeof doc.mimeType === "string" ? doc.mimeType : "",
    ocrPageCount: Number.isFinite(Number(doc.pageCount)) && Number(doc.pageCount) > 0 ? Math.floor(Number(doc.pageCount)) : 1,
    ocrTruncatedPages: Array.isArray(doc.truncatedPages) ? doc.truncatedPages.slice() : [],
    ocrCacheSaved: doc.cacheSaved !== false,
    ...(isLocal && handoff.localOcrReopen === true ? { localOcrReopen: true } : {}),
    source: docSource,
    engine: "local",
    site: isLocal ? (doc.fileName || "") : (handoff.site || ""),
    sourceIncognito,
    bookmarkDraft: isLocal ? null : (handoff.bookmarkDraft || null),
    account,
    tags: isLocal ? [] : (Array.isArray(handoff.tags) ? handoff.tags : []),
    description: isLocal ? "" : (typeof handoff.description === "string" ? handoff.description : ""),
    nonce: ocrSlotNonce,
    ts: tsVal,
  });
  if (sameDocAsSlot) {
    const currentSlotKey = "md_preview_data_" + currentKey;
    const readerInfo = typeof window !== "undefined" && typeof window._pbpReaderSlotInfo === "function"
      ? window._pbpReaderSlotInfo()
      : null;
    const commitSameSlot = async () => {
      const cur = (await chrome.storage.local.get(currentSlotKey))[currentSlotKey];
      const curTs = Number.isFinite(cur?.ts) ? Number(cur.ts) : 0;
      const curNonce = typeof cur?.nonce === "string" ? cur.nonce : "";
      let superseded = false;
      if (handoff.hasSlotSnap === true) {
        const startTs = Number.isFinite(handoff.startSlotTs) ? Number(handoff.startSlotTs) : 0;
        const startNonce = typeof handoff.startSlotNonce === "string" ? handoff.startSlotNonce : "";
        const callerNonce = typeof handoff.callerSlotNonce === "string" ? handoff.callerSlotNonce : "";
        superseded = curTs > startTs || (curNonce !== startNonce && (!callerNonce || curNonce !== callerNonce));
      } else if (readerInfo) {
        const loadTs = Number.isFinite(readerInfo.pageLoadTs) ? Number(readerInfo.pageLoadTs) : 0;
        const pageNonce = typeof readerInfo.pageNonce === "string" ? readerInfo.pageNonce : "";
        const initNonce = typeof readerInfo.initialSlotNonce === "string" ? readerInfo.initialSlotNonce : "";
        superseded = curTs > loadTs || Boolean(curNonce && curNonce !== pageNonce && curNonce !== initNonce);
      }
      if (superseded) {
        k = freshKey();
        await chrome.storage.local.set({ ["md_preview_data_" + k]: buildSlotRecord(Date.now()) });
        return;
      }
      await chrome.storage.local.set({ [currentSlotKey]: buildSlotRecord(Math.max(Date.now(), curTs + 1)) });
    };
    if (typeof pbpWithPreviewSlotLock === "function") await pbpWithPreviewSlotLock(currentSlotKey, commitSameSlot);
    else await commitSameSlot();
  } else {
    const slotKey = "md_preview_data_" + k;
    const writeNewSlot = () => chrome.storage.local.set({ [slotKey]: buildSlotRecord(Date.now()) });
    if (typeof pbpWithPreviewSlotLock === "function") await pbpWithPreviewSlotLock(slotKey, writeNewSlot);
    else await writeNewSlot();
  }
  const hasAskParam = (() => {
    try { return Boolean(new URLSearchParams(location.search).get("askSession")); }
    catch (_) { /* swallow-ok: no askSession query */ return false; }
  })();
  const askQ = (() => {
    if (!sameDocAsSlot || handoff.preserveAskSession === false) return "";
    try {
      const s = new URLSearchParams(location.search).get("askSession");
      return s ? "&askSession=" + encodeURIComponent(s) : "";
    } catch (_) { /* swallow-ok: no askSession query */ return ""; }
  })();
  const incogQ = sourceIncognito ? "&incognito=1" : "";
  if (openInNewTab && chrome.tabs?.create) {
    const videoQ = (typeof pbpVideoDetect === "function" && pbpVideoDetect(doc.url)) ? "&video=1" : "";
    await chrome.tabs.create({ url: chrome.runtime.getURL("md-preview.html") + "?k=" + encodeURIComponent(k) + incogQ + videoQ });
    return true;
  }
  if (currentKey === k && (!hasAskParam || askQ)) {
    location.reload();
  } else {
    location.replace("?k=" + encodeURIComponent(k) + incogQ + askQ);
  }
  return true;
}

function _pbpOcrBuildRichLayoutToggle(idPrefix) {
  const field = document.createElement("label");
  field.className = "row ocr-purpose-opt";
  const mark = document.createElement("span");
  mark.className = "reader-check";
  mark.innerHTML = (typeof PBP_ICONS !== "undefined" && PBP_ICONS.check) || "";
  const input = document.createElement("input");
  input.type = "checkbox";
  input.id = idPrefix + "-rich-layout";
  mark.prepend(input);
  const caption = document.createElement("span");
  caption.textContent = t("mdOcrRichLayout");
  field.append(mark, caption);
  return { field, input };
}

function _pbpOcrBuildEnginePicker(idPrefix, engines, initialEngine, onChange) {
  const group = document.createElement("span");
  group.id = idPrefix + "-engine-group";
  group.className = "source-badge";
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", t("mdOcrEngineSelectAria"));
  const buttons = [];
  let current = engines.includes(initialEngine) ? initialEngine : (engines[0] || "deepseek");
  const syncButtons = (disabled) => {
    for (const btn of buttons) {
      const active = btn.dataset.ocrEngine === current;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
      if (typeof disabled === "boolean") btn.disabled = disabled;
    }
  };
  for (const id of engines) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "src-seg";
    btn.dataset.ocrEngine = id;
    btn.textContent = pbpOcrEngineLabel(id);
    btn.addEventListener("click", () => {
      if (btn.disabled || current === id) return;
      current = id;
      syncButtons();
      if (typeof onChange === "function") onChange(id);
    });
    buttons.push(btn);
    group.appendChild(btn);
  }
  syncButtons(false);
  return {
    el: group,
    get: () => current,
    setDisabled: (disabled) => syncButtons(Boolean(disabled)),
  };
}

async function _pbpOcrMountCachedList({ wrap, foot, errBar, renderGen, sourceIncognito, expectedUrl = "" }) {
  const isCurrent = () => renderGen === _pbpOcrPanelRenderGen && wrap.isConnected;
  const items = await pbpOcrDocsList({ localOnly: true });
  if (!isCurrent() || !items.length) return;

  const urlCounts = new Map();
  for (const it of items) {
    urlCounts.set(it.url, (urlCounts.get(it.url) || 0) + 1);
  }

  const head = document.createElement("div");
  head.className = "panel-head";
  const heading = document.createElement("h3");
  heading.className = "rh-title";
  heading.id = "ocr-cached-title";
  heading.textContent = t("mdOcrCachedLocalDocs");
  head.appendChild(heading);
  const list = document.createElement("div");
  list.className = "rh-list";
  list.setAttribute("role", "list");
  list.setAttribute("aria-labelledby", heading.id);
  for (const item of items) {
    const row = document.createElement("div");
    row.className = "rh-item";
    row.setAttribute("role", "listitem");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "rh-open";
    const title = document.createElement("span");
    title.className = "rh-item-title";
    title.dir = "auto";
    title.textContent = _pbpOcrTitleFromFileName(item.fileName) || item.fileName || t("mdPreviewUntitled");
    const meta = document.createElement("span");
    meta.className = "rh-meta";
    const itemEngine = item.engine === "mistral" ? "mistral" : "deepseek";
    const multiForUrl = (urlCounts.get(item.url) || 0) > 1;
    const showEngineBadge = itemEngine !== "deepseek" || multiForUrl;
    const modeLabel = (multiForUrl && itemEngine === "deepseek" && item.purpose === "rich_layout_recognition")
      ? t("mdOcrRichLayout")
      : "";
    meta.textContent = [
      showEngineBadge ? pbpOcrEngineLabel(itemEngine) : "",
      modeLabel,
      t("mdOcrPageCount", String(item.pageCount)),
      pbpFormatBytes(item.byteSize),
      pbpReaderHistoryFormatTime(item.accessedAt)
    ].filter(Boolean).join(" · ");
    button.append(title, meta);
    row.appendChild(button);
    list.appendChild(row);

    button.addEventListener("click", async () => {
      if (!isCurrent() || _pbpOcrPanelActiveAbort || _pbpOcrPanelReopening) return;
      _pbpOcrPanelReopening = true;
      errBar.hidden = true;
      try {
        const lookupOpts = item.engine
          ? { engine: itemEngine, ...(item.purpose ? { purpose: item.purpose } : {}) }
          : undefined;
        const doc = lookupOpts ? await pbpOcrDocsGet(item.url, lookupOpts) : await pbpOcrDocsGet(item.url);
        if (!isCurrent()) return;
        if (!doc) {
          const focusTarget = (row.nextElementSibling || row.previousElementSibling)?.firstElementChild || foot.firstElementChild;
          if (document.activeElement === button) focusTarget?.focus();
          row.remove();
          if (!list.childElementCount) { head.remove(); list.remove(); }
          errBar.textContent = t("mdOcrCachedUnavailable");
          errBar.hidden = false;
          return;
        }
        const panelExpected = typeof expectedUrl === "string" ? expectedUrl : "";
        const opened = await _pbpOcrOpenDocInReader(doc, {
          expectedUrl: panelExpected || doc.url,
          preserveAskSession: Boolean(panelExpected && panelExpected === doc.url),
          title: _pbpOcrTitleFromFileName(doc.fileName),
          sourceTabUrl: doc.url, bookmarkUrl: "", site: doc.fileName || "", sourceIncognito, localOcrReopen: true
        }, false);
        if (!opened && isCurrent()) {
          errBar.textContent = t("mdPreviewOpenFailed");
          errBar.hidden = false;
        }
      } catch (e) {
        console.warn("[ocr] cached document open failed:", pbpSafeErrorName(e));
        if (isCurrent()) {
          errBar.textContent = t("mdPreviewOpenFailed");
          errBar.hidden = false;
        }
      } finally {
        _pbpOcrPanelReopening = false;
      }
    });
  }
  foot.before(head, list);
}

// Variant chooser shown when opening a URL from Library (Notes / Ask) without
// a saved ocrEngine and multiple OCR variants exist in `pbp-ocr-docs` (Codex R1-5).
function pbpOcrRenderVariantChooser(opts = {}) {
  const view = document.getElementById("rendered-view");
  if (!view) return;
  const renderGen = ++_pbpOcrPanelRenderGen;
  if (_pbpOcrPanelActiveAbort) {
    _pbpOcrPanelActiveAbort.abort("replaced");
    _pbpOcrPanelActiveAbort = null;
  }
  _pbpOcrMountedPanelOpts = null;
  view.removeAttribute("aria-busy");
  const isLocal = typeof pbpIsLocalDocUrl === "function" && pbpIsLocalDocUrl(opts.url);
  if (isLocal) document.body.classList.add("md-empty");
  else document.body.classList.remove("md-empty");

  const wrap = document.createElement("div");
  wrap.className = "empty-state es-ocr";
  wrap.dataset.ocrVariantChooser = "1";
  wrap.setAttribute("role", "region");
  wrap.setAttribute("aria-label", t("mdOcrChooseVariantTitle"));

  const head = document.createElement("div");
  head.className = "panel-head";
  const h2 = document.createElement("h2");
  h2.className = "rh-title";
  h2.id = "ocr-variant-title";
  h2.textContent = t("mdOcrChooseVariantTitle");
  head.appendChild(h2);
  wrap.appendChild(head);

  const lead = document.createElement("p");
  lead.className = "rh-empty-lead";
  lead.textContent = t("mdOcrChooseVariantLead");
  wrap.appendChild(lead);

  const errBar = document.createElement("div");
  errBar.className = "msg-bar error";
  errBar.setAttribute("role", "alert");
  errBar.hidden = true;
  wrap.appendChild(errBar);

  const list = document.createElement("div");
  list.className = "rh-list";
  list.setAttribute("role", "list");
  list.setAttribute("aria-labelledby", h2.id);

  const variants = Array.isArray(opts.variants) ? opts.variants : [];
  const isCurrent = () => renderGen === _pbpOcrPanelRenderGen && wrap.isConnected;
  for (const item of variants) {
    const row = document.createElement("div");
    row.className = "rh-item";
    row.setAttribute("role", "listitem");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "rh-open";
    const itemEngine = item.engine === "mistral" ? "mistral" : "deepseek";
    const modeLabel = (itemEngine === "deepseek" && item.purpose === "rich_layout_recognition")
      ? t("mdOcrRichLayout")
      : "";
    const titleEl = document.createElement("span");
    titleEl.className = "rh-item-title";
    titleEl.dir = "auto";
    titleEl.textContent = [pbpOcrEngineLabel(itemEngine), modeLabel].filter(Boolean).join(" · ");
    const metaEl = document.createElement("span");
    metaEl.className = "rh-meta";
    metaEl.textContent = [
      _pbpOcrTitleFromFileName(item.fileName) || item.fileName || "",
      t("mdOcrPageCount", String(item.pageCount || 1)),
      typeof pbpFormatBytes === "function" ? pbpFormatBytes(item.byteSize || 0) : "",
      typeof pbpReaderHistoryFormatTime === "function" ? pbpReaderHistoryFormatTime(item.accessedAt) : ""
    ].filter(Boolean).join(" · ");
    button.append(titleEl, metaEl);
    row.appendChild(button);
    list.appendChild(row);

    button.addEventListener("click", async () => {
      if (!isCurrent() || _pbpOcrPanelReopening) return;
      _pbpOcrPanelReopening = true;
      errBar.hidden = true;
      try {
        const doc = await pbpOcrDocsGet(item.url, { engine: itemEngine, purpose: item.purpose });
        if (!isCurrent()) return;
        if (!doc) {
          const focusTarget = (row.nextElementSibling || row.previousElementSibling)?.firstElementChild || foot.firstElementChild;
          if (document.activeElement === button) focusTarget?.focus();
          row.remove();
          errBar.textContent = t("mdOcrCachedUnavailable");
          errBar.hidden = false;
          if (!list.childElementCount) {
            list.remove();
            if (!foot.querySelector('[data-ocr-chooser-reimport="1"]')) {
              const importBtn = document.createElement("button");
              importBtn.type = "button";
              importBtn.dataset.ocrChooserReimport = "1";
              importBtn.className = "action-btn es-primary";
              importBtn.textContent = t("mdOcrImportBtn");
              importBtn.addEventListener("click", () => {
                pbpOcrRenderPanel({
                  mode: isLocal ? "local" : "online",
                  url: opts.url,
                  expectedUrl: opts.url,
                  title: opts.title || "",
                  sourceTabUrl: opts.sourceTabUrl || opts.url,
                  bookmarkUrl: isLocal ? "" : (opts.bookmarkUrl || opts.url),
                  site: opts.site || "",
                  sourceIncognito: opts.sourceIncognito === true,
                  bookmarkDraft: opts.bookmarkDraft || null,
                  account: opts.account || "",
                  tags: opts.tags || [],
                  description: opts.description || "",
                });
              });
              foot.prepend(importBtn);
              importBtn.focus();
            }
          }
          return;
        }
        const opened = await _pbpOcrOpenDocInReader(doc, {
          expectedUrl: doc.url,
          title: opts.title || _pbpOcrTitleFromFileName(doc.fileName),
          sourceTabUrl: isLocal ? doc.url : (opts.sourceTabUrl || doc.url),
          bookmarkUrl: isLocal ? "" : (opts.bookmarkUrl || doc.url),
          site: isLocal ? (doc.fileName || "") : (opts.site || ""),
          sourceIncognito: opts.sourceIncognito === true,
          bookmarkDraft: opts.bookmarkDraft || null,
          account: opts.account || "",
          tags: opts.tags || [],
          description: opts.description || "",
          localOcrReopen: isLocal,
        }, false);
        if (!opened && isCurrent()) {
          errBar.textContent = t("mdPreviewOpenFailed");
          errBar.hidden = false;
        }
      } catch (e) {
        console.warn("[ocr] variant reopen failed:", pbpSafeErrorName(e));
        if (isCurrent()) {
          errBar.textContent = t("mdPreviewOpenFailed");
          errBar.hidden = false;
        }
      } finally {
        _pbpOcrPanelReopening = false;
      }
    });
  }
  wrap.appendChild(list);

  const foot = document.createElement("div");
  foot.className = "row";
  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "action-btn es-quiet";
  closeBtn.textContent = t("mdPreviewClose");
  closeBtn.addEventListener("click", () => window.close());
  foot.appendChild(closeBtn);
  wrap.appendChild(foot);
  view.replaceChildren(wrap);
}

function pbpOcrRenderPanel(opts = {}) {
  const view = document.getElementById("rendered-view");
  if (!view) return;
  const renderGen = ++_pbpOcrPanelRenderGen;
  if (_pbpOcrPanelActiveAbort) {
    _pbpOcrPanelActiveAbort.abort("replaced");
    _pbpOcrPanelActiveAbort = null;
  }
  _pbpOcrMountedPanelOpts = { ...opts };
  if (!_pbpOcrKeyLoaded && typeof chrome !== "undefined" && chrome.storage) {
    void pbpOcrRefreshConfig();
  }
  view.removeAttribute("aria-busy");
  const mode = opts.mode === "online" ? "online" : "local";
  const onlineUrl = mode === "online" && typeof opts.url === "string" ? opts.url : "";
  const availableEngines = _pbpOcrEngines.length ? _pbpOcrEngines.slice() : ["deepseek"];
  let selectedEngine = (opts.preferredEngine && availableEngines.includes(opts.preferredEngine))
    ? opts.preferredEngine
    : availableEngines[0];
  let stagedFile = opts.initialFile || null;
  let activeAbort = null;

  if (mode === "local") {
    document.body.classList.add("md-empty");
  } else {
    document.body.classList.remove("md-empty");
  }

  const titleKeyFor = (eng) => {
    if (eng === "mistral") return mode === "online" ? "mdOcrPanelTitleOnlineMistral" : "mdOcrPanelTitleLocalMistral";
    return mode === "online" ? "mdOcrPanelTitleOnline" : "mdOcrPanelTitleLocal";
  };

  const wrap = document.createElement("div");
  wrap.className = "empty-state es-ocr";
  wrap.dataset.ocrEngines = _pbpOcrEngines.join(",");
  wrap.setAttribute("role", "region");
  wrap.setAttribute("aria-label", t(titleKeyFor(selectedEngine)));

  const head = document.createElement("div");
  head.className = "panel-head";
  const h2 = document.createElement("h2");
  h2.className = "rh-title";
  h2.textContent = t(titleKeyFor(selectedEngine));
  head.appendChild(h2);
  wrap.appendChild(head);

  if (opts.leadText) {
    const lead = document.createElement("p");
    lead.className = "rh-empty-lead";
    lead.textContent = opts.leadText;
    wrap.appendChild(lead);
  }

  const errBar = document.createElement("div");
  errBar.className = "msg-bar error";
  errBar.setAttribute("role", "alert");
  errBar.hidden = true;
  wrap.appendChild(errBar);
  const foot = document.createElement("div");
  foot.className = "row";
  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "action-btn es-quiet";
  closeBtn.textContent = t("mdPreviewClose");
  closeBtn.addEventListener("click", () => window.close());
  foot.appendChild(closeBtn);
  function mountPanel() {
    wrap.appendChild(foot);
    view.replaceChildren(wrap);
    if (mode === "local") {
      void _pbpOcrMountCachedList({
        wrap, foot, errBar, renderGen,
        sourceIncognito: opts.sourceIncognito === true,
        expectedUrl: typeof opts.expectedUrl === "string" ? opts.expectedUrl : "",
      });
    }
  }

  if (_pbpOcrKeyLoaded && !_pbpOcrKeyReady) {
    wrap.dataset.ocrMissingKey = "1";
    const card = document.createElement("div");
    card.className = "rh-match";
    const missingEl = document.createElement("div");
    missingEl.className = "rh-meta";
    missingEl.textContent = t("mdOcrKeyMissingLead");
    const setupActions = document.createElement("div");
    setupActions.className = "row";
    const setupBtn = document.createElement("button");
    setupBtn.type = "button";
    setupBtn.className = "action-btn es-primary";
    setupBtn.textContent = t("deepseekFetchSetupBtn");
    setupBtn.addEventListener("click", () => {
      if (typeof chrome !== "undefined" && chrome.tabs?.create && chrome.runtime?.getURL) {
        void chrome.tabs.create({ url: chrome.runtime.getURL("options.html#deepseek-key") });
      }
    });
    setupActions.appendChild(setupBtn);
    const mistralSetupBtn = document.createElement("button");
    mistralSetupBtn.type = "button";
    mistralSetupBtn.className = "action-btn es-quiet";
    mistralSetupBtn.textContent = t("mdOcrMistralSetupBtn");
    mistralSetupBtn.addEventListener("click", () => {
      if (typeof chrome !== "undefined" && chrome.tabs?.create && chrome.runtime?.getURL) {
        void chrome.tabs.create({ url: chrome.runtime.getURL("options.html#mistral-ocr-key") });
      }
    });
    setupActions.appendChild(mistralSetupBtn);
    if (mode === "online" && typeof pbpOriginalOpenHref === "function") {
      const safeHref = pbpOriginalOpenHref(onlineUrl);
      if (safeHref) {
        const openOrig = document.createElement("a");
        openOrig.className = "action-btn es-quiet";
        openOrig.href = safeHref;
        openOrig.target = "_blank";
        openOrig.rel = "noopener noreferrer";
        openOrig.innerHTML = (typeof PBP_ICONS !== "undefined" && PBP_ICONS.extOpen) || "";
        const lab = document.createElement("span");
        lab.textContent = t("libraryOpenOriginal");
        openOrig.appendChild(lab);
        setupActions.appendChild(openOrig);
      }
    }
    card.append(missingEl, setupActions);
    wrap.appendChild(card);

    mountPanel();
    return;
  }

  const card = document.createElement("div");
  card.className = "rh-match";
  const subjectEl = document.createElement("div");
  subjectEl.className = "rh-item-title";
  subjectEl.dir = "auto";
  const metaEl = document.createElement("div");
  metaEl.className = "rh-meta";
  const limitEl = document.createElement("div");
  limitEl.className = "rh-meta";
  const paidEl = document.createElement("div");
  paidEl.className = "rh-meta";

  const { field: richField, input: richInput } = _pbpOcrBuildRichLayoutToggle("ocr-main");
  if (opts.preferredPurpose === "rich_layout_recognition") richInput.checked = true;
  const enginePicker = availableEngines.length > 1
    ? _pbpOcrBuildEnginePicker("ocr-main", availableEngines, selectedEngine, (nextEngine) => {
        selectedEngine = nextEngine;
        errBar.hidden = true;
        if (stagedFile) {
          const check = pbpOcrValidateInput({
            byteLength: stagedFile.size,
            fileName: stagedFile.name,
            mimeType: stagedFile.type,
            engine: selectedEngine,
          });
          if (!check.ok) showErr(check);
        }
        syncCard();
      })
    : null;

  const actions = document.createElement("div");
  actions.className = "row";
  const primaryBtn = document.createElement("button");
  primaryBtn.type = "button";
  primaryBtn.className = "action-btn es-primary";
  const secondaryBtn = document.createElement("button");
  secondaryBtn.type = "button";
  secondaryBtn.className = "action-btn es-quiet";
  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "action-btn es-quiet";
  cancelBtn.textContent = t("cancel");
  cancelBtn.hidden = true;
  actions.append(primaryBtn, secondaryBtn, cancelBtn);

  if (mode === "online" && typeof pbpOriginalOpenHref === "function") {
    const safeHref = pbpOriginalOpenHref(onlineUrl);
    if (safeHref) {
      const openOrig = document.createElement("a");
      openOrig.className = "action-btn es-quiet";
      openOrig.href = safeHref;
      openOrig.target = "_blank";
      openOrig.rel = "noopener noreferrer";
      openOrig.innerHTML = (typeof PBP_ICONS !== "undefined" && PBP_ICONS.extOpen) || "";
      const lab = document.createElement("span");
      lab.textContent = t("libraryOpenOriginal");
      openOrig.appendChild(lab);
      actions.appendChild(openOrig);
    }
  }

  if (enginePicker) card.append(subjectEl, metaEl, limitEl, enginePicker.el, richField, paidEl, actions);
  else card.append(subjectEl, metaEl, limitEl, richField, paidEl, actions);
  wrap.appendChild(card);

  function showErr(res) {
    errBar.textContent = typeof res === "string" ? res : pbpOcrErrorMessage(res);
    errBar.hidden = false;
  }

  function syncCard() {
    const running = Boolean(activeAbort);
    const spec = pbpOcrGetEngineSpec(selectedEngine);
    const isMistral = spec.id === "mistral";
    const titleText = t(titleKeyFor(spec.id));
    h2.textContent = titleText;
    wrap.setAttribute("aria-label", titleText);
    paidEl.textContent = t(isMistral ? "mdOcrPaidNoticeMistral" : "mdOcrPaidNotice");
    richField.hidden = !spec.supportsRichLayout;
    richInput.disabled = running || !spec.supportsRichLayout;
    if (enginePicker) enginePicker.setDisabled(running);
    cancelBtn.hidden = !running;
    const runBtnText = t(isMistral ? "mdOcrRunBtnMistral" : "mdOcrRunBtn");
    const limitMetaText = t(isMistral ? "mdOcrImportMetaMistral" : "mdOcrImportMeta");
    if (mode === "online") {
      const fname = _pbpOcrFileNameFromResponse(onlineUrl, "");
      subjectEl.textContent = opts.title || fname || onlineUrl;
      metaEl.textContent = onlineUrl;
      metaEl.hidden = false;
      limitEl.textContent = limitMetaText;
      limitEl.hidden = false;
      primaryBtn.textContent = running ? t("mdOcrRunning") : runBtnText;
      primaryBtn.setAttribute("aria-disabled", running ? "true" : "false");
      secondaryBtn.textContent = t("mdOcrChooseFile");
      secondaryBtn.hidden = running;
    } else if (stagedFile) {
      const check = pbpOcrValidateInput({
        byteLength: stagedFile.size,
        fileName: stagedFile.name,
        mimeType: stagedFile.type,
        engine: spec.id,
      });
      subjectEl.textContent = stagedFile.name || "document";
      const fmtSize = typeof pbpFormatBytes === "function" ? pbpFormatBytes(stagedFile.size || 0) : `${stagedFile.size || 0} B`;
      metaEl.textContent = fmtSize;
      metaEl.hidden = false;
      limitEl.textContent = limitMetaText;
      limitEl.hidden = false;
      primaryBtn.textContent = running ? t("mdOcrRunning") : runBtnText;
      primaryBtn.setAttribute("aria-disabled", (running || !check.ok) ? "true" : "false");
      secondaryBtn.textContent = t("mdOcrChooseAnother");
      secondaryBtn.hidden = running;
    } else {
      subjectEl.textContent = t("mdOcrDropHint");
      metaEl.textContent = limitMetaText;
      metaEl.hidden = false;
      limitEl.textContent = "";
      limitEl.hidden = true;
      primaryBtn.textContent = t("mdOcrChooseFile");
      primaryBtn.setAttribute("aria-disabled", "false");
      secondaryBtn.hidden = true;
    }
  }

  function stageLocalFile(file) {
    if (!file) return;
    errBar.hidden = true;
    const pre = pbpOcrValidateInput({
      byteLength: file.size,
      fileName: file.name,
      mimeType: file.type,
      engine: selectedEngine,
    });
    if (!pre.ok) {
      stagedFile = null;
      syncCard();
      showErr(pre);
      return;
    }
    stagedFile = file;
    syncCard();
  }

  cancelBtn.addEventListener("click", () => {
    if (activeAbort) {
      activeAbort.abort("user");
      if (_pbpOcrPanelActiveAbort === activeAbort) _pbpOcrPanelActiveAbort = null;
      activeAbort = null;
      syncCard();
      _pbpOcrSyncAvailabilityDom();
    }
  });

  secondaryBtn.addEventListener("click", () => {
    if (activeAbort || _pbpOcrPanelReopening) return;
    _pbpOcrEnsureFileInput((file) => {
      if (mode === "online") {
        pbpOcrRenderPanel({ ...opts, mode: "local", initialFile: file, leadText: "", expectedUrl: onlineUrl, preferredEngine: selectedEngine });
      } else {
        stageLocalFile(file);
      }
    });
  });

  primaryBtn.addEventListener("click", async () => {
    if (activeAbort || _pbpOcrPanelReopening || primaryBtn.getAttribute("aria-disabled") === "true") return;
    if (mode === "local" && !stagedFile) {
      _pbpOcrEnsureFileInput((file) => stageLocalFile(file));
      return;
    }
    // Freeze selected engine, file limit, origin pattern, and effective purpose on confirm (Codex B5).
    const runEngine = selectedEngine;
    const spec = pbpOcrGetEngineSpec(runEngine);
    const purpose = spec.supportsRichLayout && richInput.checked ? "rich_layout_recognition" : "text_recognition";
    if (mode === "local" && stagedFile) {
      const pre = pbpOcrValidateInput({
        byteLength: stagedFile.size,
        fileName: stagedFile.name,
        mimeType: stagedFile.type,
        engine: runEngine,
      });
      if (!pre.ok) {
        showErr(pre);
        syncCard();
        return;
      }
    }
    errBar.hidden = true;
    const ac = new AbortController();
    activeAbort = ac;
    _pbpOcrPanelActiveAbort = ac;
    syncCard();
    let uploadBytes = null;
    try {
      // MV3 gesture rule: request required exact origins synchronously on click
      // before any storage/IDB/file await.
      const docPattern = mode === "online" && typeof pbpEndpointOriginPattern === "function"
        ? pbpEndpointOriginPattern(onlineUrl)
        : "";
      const permRes = await _pbpOcrRequestOriginsOnGesture(
        docPattern ? [docPattern, spec.originPattern] : [spec.originPattern]
      );
      if (ac.signal.aborted || !wrap.isConnected) return;
      if (!permRes.ok) {
        showErr({ ...permRes, engine: runEngine });
        return;
      }

      const startSlotSnap = await _pbpOcrReadSlotSnapshot();
      if (ac.signal.aborted || !wrap.isConnected) return;
      let uploadName = "";
      let uploadMime = "";
      if (mode === "online") {
        primaryBtn.textContent = t("mdOcrFetchingFile");
        const fetched = await pbpOcrFetchRemoteBytes(onlineUrl, ac.signal, spec.maxFileBytes);
        if (ac.signal.aborted || !wrap.isConnected) return;
        if (!fetched.ok) {
          if (fetched.code !== "aborted") showErr({ ...fetched, engine: runEngine });
          return;
        }
        uploadBytes = fetched.bytes;
        uploadName = fetched.fileName;
        uploadMime = fetched.mimeType;
        primaryBtn.textContent = t("mdOcrRunning");
      } else {
        const ab = await stagedFile.arrayBuffer();
        if (ac.signal.aborted || !wrap.isConnected) return;
        uploadBytes = new Uint8Array(ab);
        uploadName = stagedFile.name;
        uploadMime = stagedFile.type;
      }

      const res = await pbpOcrRunUpload({
        bytes: uploadBytes,
        fileName: uploadName,
        mimeType: uploadMime,
        purpose,
        engine: runEngine,
        sourceUrl: mode === "online" ? onlineUrl : "",
        signal: ac.signal,
      });
      uploadBytes = null;
      if (ac.signal.aborted || !wrap.isConnected) return;
      if (!res.ok) {
        if (res.code !== "aborted") showErr(res);
        return;
      }
      await _pbpOcrOpenDocInReader(res.doc, {
        ...(startSlotSnap || {}),
        expectedUrl: mode === "online" ? onlineUrl : (typeof opts.expectedUrl === "string" ? opts.expectedUrl : ""),
        title: mode === "online" ? (opts.title || _pbpOcrTitleFromFileName(res.doc.fileName)) : _pbpOcrTitleFromFileName(res.doc.fileName),
        sourceTabUrl: mode === "online" ? (opts.sourceTabUrl || onlineUrl) : res.doc.url,
        bookmarkUrl: mode === "online" ? (opts.bookmarkUrl || onlineUrl) : "",
        site: mode === "online" ? (opts.site || "") : (res.doc.fileName || ""),
        sourceIncognito: opts.sourceIncognito === true,
        bookmarkDraft: opts.bookmarkDraft || null,
        account: opts.account || "",
        tags: opts.tags || [],
        description: opts.description || "",
      }, false);
    } catch (e) {
      if (ac.signal.aborted || !wrap.isConnected) return;
      console.warn("[ocr] run failed:", e?.name, e?.message);
      showErr({ code: "server_error", engine: runEngine });
    } finally {
      uploadBytes = null;
      if (activeAbort === ac) activeAbort = null;
      if (_pbpOcrPanelActiveAbort === ac) _pbpOcrPanelActiveAbort = null;
      if (wrap.isConnected) {
        syncCard();
        _pbpOcrSyncAvailabilityDom();
      }
    }
  });

  if (stagedFile) stageLocalFile(stagedFile);
  else syncCard();
  mountPanel();
}

function pbpOcrOpenImportEntry(opts = {}) {
  const inEmptyShell = document.body.classList.contains("md-empty") ||
    document.body.classList.contains("md-shell") ||
    Boolean(document.querySelector("#rendered-view > .es-ocr"));
  if (inEmptyShell || opts.forceInPlace === true) {
    pbpOcrRenderPanel({
      mode: "local",
      initialFile: opts.initialFile || null,
      sourceIncognito: _pbpOcrSyncIncognitoHint(),
      expectedUrl: typeof window !== "undefined" && typeof window._pbpCurrentReaderUrl === "string" ? window._pbpCurrentReaderUrl : "",
    });
    return;
  }
  if (typeof chrome !== "undefined" && chrome.tabs?.create && chrome.runtime?.getURL) {
    const incogQ = _pbpOcrSyncIncognitoHint() ? "&incognito=1" : "";
    const videoQ = (typeof pbpVideoDetect === "function" && pbpVideoDetect("")) ? "&video=1" : "";
    void chrome.tabs.create({ url: chrome.runtime.getURL("md-preview.html?import=ocr" + incogQ + videoQ) });
  }
}

function _pbpOcrOpenDropDialogOnArticle(file) {
  if (_pbpOcrDropActiveAbort) {
    _pbpOcrDropActiveAbort.abort("replaced");
    _pbpOcrDropActiveAbort = null;
  }
  const availableEngines = _pbpOcrEngines.length ? _pbpOcrEngines.slice() : ["deepseek"];
  let selectedEngine = availableEngines[0];
  const validateFor = (eng) => pbpOcrValidateInput({
    byteLength: file.size,
    fileName: file.name,
    mimeType: file.type,
    engine: eng,
  });

  if (!_pbpOcrDropPop) {
    const pop = document.createElement("div");
    pop.id = "ocr-drop-pop";
    pop.className = "pop-panel";
    pop.setAttribute("popover", "auto");
    pop.setAttribute("role", "dialog");
    pop.setAttribute("aria-label", t("mdOcrPanelTitleLocal"));
    if (typeof pbpBindPopoverFocusReturn === "function") {
      pbpBindPopoverFocusReturn(pop, () => [
        document.getElementById("rail-ocr-btn"),
        document.getElementById("btn-import-ocr"),
        document.getElementById("rendered-view"),
        document.getElementById("skip-link"),
      ]);
    }
    pop.addEventListener("toggle", (e) => {
      if (e.newState !== "open" && _pbpOcrDropActiveAbort) {
        _pbpOcrDropActiveAbort.abort("closed");
        _pbpOcrDropActiveAbort = null;
      }
    });
    document.body.appendChild(pop);
    _pbpOcrDropPop = pop;
  }
  const pop = _pbpOcrDropPop;
  let activeAbort = null;

  const head = document.createElement("div");
  head.className = "panel-head";
  const h2 = document.createElement("h2");
  h2.className = "rh-title";
  head.appendChild(h2);

  const errBar = document.createElement("div");
  errBar.className = "msg-bar error";
  errBar.setAttribute("role", "alert");

  const nameEl = document.createElement("div");
  nameEl.className = "rh-item-title";
  nameEl.dir = "auto";
  nameEl.textContent = file.name || "document";

  const sizeEl = document.createElement("div");
  sizeEl.className = "rh-meta";
  sizeEl.textContent = typeof pbpFormatBytes === "function" ? pbpFormatBytes(file.size || 0) : `${file.size || 0} B`;

  const paidEl = document.createElement("div");
  paidEl.className = "rh-meta";

  const { field: richField, input: richInput } = _pbpOcrBuildRichLayoutToggle("ocr-drop");
  const enginePicker = availableEngines.length > 1
    ? _pbpOcrBuildEnginePicker("ocr-drop", availableEngines, selectedEngine, (nextEngine) => {
        selectedEngine = nextEngine;
        syncDrop(true);
      })
    : null;

  const row = document.createElement("div");
  row.className = "row";
  const runBtn = document.createElement("button");
  runBtn.type = "button";
  runBtn.className = "action-btn es-primary";

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "action-btn es-quiet";
  cancelBtn.textContent = t("cancel");
  cancelBtn.addEventListener("click", () => {
    if (activeAbort) {
      activeAbort.abort("user");
      if (_pbpOcrDropActiveAbort === activeAbort) _pbpOcrDropActiveAbort = null;
      activeAbort = null;
    }
    try { pop.hidePopover(); } catch (_) { /* swallow-ok: popover already hidden */ }
  });
  row.append(runBtn, cancelBtn);

  const fmtDropSize = typeof pbpFormatBytes === "function" ? pbpFormatBytes(file.size || 0) : `${file.size || 0} B`;
  function syncDrop(resetError = false) {
    const running = Boolean(activeAbort);
    const spec = pbpOcrGetEngineSpec(selectedEngine);
    const isMistral = spec.id === "mistral";
    const check = validateFor(spec.id);
    const titleText = t(isMistral ? "mdOcrPanelTitleLocalMistral" : "mdOcrPanelTitleLocal");
    h2.textContent = titleText;
    pop.setAttribute("aria-label", titleText);
    sizeEl.textContent = fmtDropSize + " · " + t(isMistral ? "mdOcrImportMetaMistral" : "mdOcrImportMeta");
    paidEl.textContent = t(isMistral ? "mdOcrPaidNoticeMistral" : "mdOcrPaidNotice");
    richField.hidden = !spec.supportsRichLayout;
    richInput.disabled = running || !check.ok || !spec.supportsRichLayout;
    if (enginePicker) enginePicker.setDisabled(running);
    runBtn.disabled = !check.ok;
    runBtn.ariaDisabled = running ? "true" : null;
    runBtn.ariaBusy = running ? "true" : null;
    runBtn.textContent = running ? t("mdOcrRunning") : t(isMistral ? "mdOcrRunBtnMistral" : "mdOcrRunBtn");
    if (!running) {
      if (!check.ok) {
        errBar.textContent = pbpOcrErrorMessage(check);
        errBar.hidden = false;
      } else if (resetError) {
        errBar.hidden = true;
      }
    }
  }

  runBtn.addEventListener("click", async () => {
    const runEngine = selectedEngine;
    const spec = pbpOcrGetEngineSpec(runEngine);
    const check = validateFor(runEngine);
    if (activeAbort || !check.ok) return;
    const purpose = spec.supportsRichLayout && richInput.checked ? "rich_layout_recognition" : "text_recognition";
    errBar.hidden = true;
    const ac = new AbortController();
    activeAbort = ac;
    _pbpOcrDropActiveAbort = ac;
    syncDrop(false);
    let uploadBytes = null;
    try {
      const permRes = await _pbpOcrRequestOriginsOnGesture([spec.originPattern]);
      if (ac.signal.aborted || !runBtn.isConnected) return;
      if (!permRes.ok) {
        errBar.textContent = pbpOcrErrorMessage({ ...permRes, engine: runEngine });
        errBar.hidden = false;
        return;
      }
      const ab = await file.arrayBuffer();
      if (ac.signal.aborted || !runBtn.isConnected) return;
      uploadBytes = new Uint8Array(ab);
      const res = await pbpOcrRunUpload({
        bytes: uploadBytes,
        fileName: file.name,
        mimeType: file.type,
        purpose,
        engine: runEngine,
        signal: ac.signal,
      });
      uploadBytes = null;
      if (ac.signal.aborted || !runBtn.isConnected) return;
      if (!res.ok) {
        if (res.code !== "aborted") {
          errBar.textContent = pbpOcrErrorMessage(res);
          errBar.hidden = false;
        }
        return;
      }
      await _pbpOcrOpenDocInReader(res.doc, {
        title: _pbpOcrTitleFromFileName(res.doc.fileName),
        sourceIncognito: _pbpOcrSyncIncognitoHint(),
      }, true);
      try { pop.hidePopover(); } catch (_) { /* swallow-ok: popover already hidden */ }
    } catch (e) {
      if (ac.signal.aborted || !runBtn.isConnected) return;
      console.warn("[ocr] drop upload failed:", e?.name, e?.message);
      errBar.textContent = t("mdOcrErrFailed");
      errBar.hidden = false;
    } finally {
      uploadBytes = null;
      if (activeAbort === ac) activeAbort = null;
      if (_pbpOcrDropActiveAbort === ac) _pbpOcrDropActiveAbort = null;
      if (runBtn.isConnected) {
        syncDrop(false);
        _pbpOcrSyncAvailabilityDom();
      }
    }
  });

  syncDrop(true);
  if (enginePicker) pop.replaceChildren(head, errBar, nameEl, sizeEl, enginePicker.el, richField, paidEl, row);
  else pop.replaceChildren(head, errBar, nameEl, sizeEl, richField, paidEl, row);
  if (typeof _pbpReaderHideOtherPopovers === "function") _pbpReaderHideOtherPopovers(pop);
  try { pop.showPopover(); } catch (_) { /* swallow-ok: fallback if popover API unsupported */ }
  const initialFocus = !runBtn.disabled ? runBtn : cancelBtn;
  if (initialFocus && (!document.activeElement || document.activeElement === document.body)) {
    initialFocus.focus({ preventScroll: true });
  }
}

function pbpOcrInstallReaderHooks() {
  if (typeof document === "undefined" || !document.body || document.body.dataset.ocrHooksBound === "1") return;
  document.body.dataset.ocrHooksBound = "1";

  for (const id of ["rail-ocr-btn", "btn-import-ocr"]) {
    const btn = document.getElementById(id);
    if (btn) {
      btn.hidden = !_pbpOcrKeyReady;
      btn.addEventListener("click", () => pbpOcrOpenImportEntry());
    }
  }
  _pbpOcrSyncAvailabilityDom();
  if (typeof chrome !== "undefined" && chrome.storage) {
    void pbpOcrRefreshConfig();
    chrome.storage.onChanged?.addListener((changes, area) => {
      if ((area === "local" || area === "sync") &&
          (changes.deepseekApiKey || changes.mistralApiKey || changes.optSyncEnabled || changes.syncApiKeys)) {
        void pbpOcrRefreshConfig();
      }
    });
  }

  const hasFiles = (dt) => Boolean(dt && Array.from(dt.types || []).includes("Files"));
  document.addEventListener("dragover", (e) => {
    if (!_pbpOcrKeyReady || !hasFiles(e.dataTransfer)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
  });
  document.addEventListener("drop", (e) => {
    if (!_pbpOcrKeyReady || !hasFiles(e.dataTransfer)) return;
    const file = e.dataTransfer.files && e.dataTransfer.files[0];
    if (!file) return;
    e.preventDefault();
    const inEmptyShell = document.body.classList.contains("md-empty") ||
      document.body.classList.contains("md-shell") ||
      Boolean(document.querySelector("#rendered-view > .es-ocr"));
    if (inEmptyShell) {
      pbpOcrRenderPanel({
        mode: "local",
        initialFile: file,
        sourceIncognito: _pbpOcrSyncIncognitoHint(),
        expectedUrl: typeof window !== "undefined" && typeof window._pbpCurrentReaderUrl === "string" ? window._pbpCurrentReaderUrl : "",
      });
    } else {
      _pbpOcrOpenDropDialogOnArticle(file);
    }
  });
}

if (typeof document !== "undefined" && typeof chrome !== "undefined" && chrome.storage) {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", pbpOcrInstallReaderHooks, { once: true });
  } else {
    pbpOcrInstallReaderHooks();
  }
}
