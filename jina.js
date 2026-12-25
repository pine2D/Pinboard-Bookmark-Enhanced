// ============================================================
// Remote Markdown extraction via Jina Reader and DeepSeek, plus math detection
// ============================================================

function _jinaSafeErrName(e) {
  return typeof pbpSafeErrorName === "function" ? pbpSafeErrorName(e) : "Error";
}

function _pbpIsBracketDisplayMath(body) {
  const inner = String(body || "").trim();
  if (!inner || /https?:\/\//i.test(inner)) return false;
  if (/\\[A-Za-z]+|[{}_^=<>≤≥≠≈±×÷∈∑∫∞→↦]/.test(inner)) return true;
  if (/(?:[A-Za-z0-9)\]])\s*[+*/]\s*(?:[A-Za-z0-9(\\]|\d)/.test(inner)) return true;
  if (/(?:[A-Za-z0-9)\]])\s+-\s+(?:[A-Za-z0-9(\\]|\d)/.test(inner)) return true;
  if (/\)[ \t]*-[ \t]*\(?|\)?[ \t]*-[ \t]*\(/.test(inner)) return true;
  if (/\n/.test(body) && /^\s*[-+(]?\d+(?:\.\d+)?(?:\s*[-+*/]\s*[-+(]?\d+(?:\.\d+)?)+[\s)]*$/m.test(inner)) return true;
  return false;
}

function _pbpJinaColWidth(str) {
  let col = 0;
  for (let i = 0; i < str.length; i++) {
    col += str[i] === "\t" ? (4 - (col % 4)) : 1;
  }
  return col;
}

function _pbpStripNonProseForMathDetect(md) {
  const noCode = md
    .replace(/<pre\b[^>]*>[\s\S]*?<\/pre>|<code\b[^>]*>[\s\S]*?<\/code>/gi, " ")
    .replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, "\n")
    .replace(/(`+)[\s\S]*?\1/g, " ");
  const lines = noCode.split("\n");
  const kept = [];
  let prevBqDepth = 0;
  let prevBlank = true;
  let inIndented = false;
  let listStack = [];
  for (const line of lines) {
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
      inIndented = false;
      listStack = [];
    }
    const isBlank = !rest.trim();
    const leadMatch = /^[ \t]*/.exec(rest);
    const leadCols = _pbpJinaColWidth(leadMatch ? leadMatch[0] : "");
    let listIndent = listStack.length ? listStack[listStack.length - 1] : 0;
    if (inIndented) {
      if (isBlank || leadCols >= listIndent + 4) { prevBlank = isBlank; continue; }
      inIndented = false;
    }
    while (!isBlank && listStack.length && leadCols < listStack[listStack.length - 1]) {
      listStack.pop();
    }
    listIndent = listStack.length ? listStack[listStack.length - 1] : 0;
    if (!isBlank && prevBlank && leadCols >= listIndent + 4) {
      inIndented = true;
      prevBlank = false;
      continue;
    }
    if (!isBlank) {
      const mList = /^([ \t]*(?:[-+*]|\d{1,9}[.)]))([ \t]+)/.exec(rest);
      if (mList && leadCols < listIndent + 4) {
        const markerCols = _pbpJinaColWidth(mList[1]);
        const afterCols = _pbpJinaColWidth(mList[1] + mList[2]) - markerCols;
        listStack.push(markerCols + (afterCols >= 5 ? 1 : afterCols));
      }
    }
    kept.push(line);
    prevBlank = isBlank;
  }
  return kept.join("\n")
    .replace(/(?<!\\)\]\([ \t]*(?:<(?:[^>\r\n\\]|\\.)*>|(?:[^()\s\\]|\\.|(\([^()\n]*\)))+)((?:[ \t]+(?:"[^"]*"|'[^']*'))?[ \t]*\))/g, "]$2")
    .replace(/(^|\n)([ \t]{0,3}\[[^\]\r\n]+\]:[ \t]*)\S+/g, "$1$2")
    .replace(/<(?:https?:\/\/|mailto:)[^>\s]+>/gi, " ");
}

// Detect structured LaTeX delimiters in Markdown outside fenced/inline/
// indented code and link destinations so both fetched and OCR articles
// load KaTeX in md-preview without false-matching ordinary citations or URLs.
function pbpMarkdownHasMath(md) {
  if (typeof md !== "string" || (!md.includes("$") && !md.includes("\\(") && !md.includes("\\["))) return false;
  const stripped = _pbpStripNonProseForMathDetect(md);
  if (/\$\$[\s\S]+?\$\$/.test(stripped)) return true;
  let m;
  const parenRe = /\\\(((?:(?!\\\(|\\\))[^\r\n])+)\\\)(?!\()/g;
  while ((m = parenRe.exec(stripped))) {
    const inner = m[1].trim();
    if (inner && !/https?:\/\//i.test(inner) && /[A-Za-z0-9\\^_{}=<>+\-*/]/.test(inner)) return true;
  }
  const bracketRe = /\\\[((?:(?!\\\[|\\\]).)+)\\\](?!\()/gs;
  while ((m = bracketRe.exec(stripped))) {
    if (_pbpIsBracketDisplayMath(m[1])) return true;
  }
  // A price can precede a real formula. Probe each possible opening
  // without consuming the next dollar when the candidate isn't math.
  const inline = /(?<!\\)(?=\$([^$\n]{1,400})(?<!\\)\$(\d)?)/g;
  for (const match of stripped.matchAll(inline)) {
    const inner = match[1].trim();
    if (match[2] && /^\d/.test(inner)) continue;  // Two prices, e.g. "$5 * 2 or $10".
    if (!inner || /^\d+(?:[.,]\d+)?$/.test(inner)) continue;
    // A spaced product such as $f*g + h*k$ can be the only math on a page.
    if (/\s/.test(inner) && !/[\\^_{}=]/.test(inner)
        && !/[A-Za-z0-9)]\s*\*\s*[A-Za-z0-9(]/.test(inner)) continue;
    if (/[\\^_{}=+\-*/]|[A-Za-z]/.test(inner)) return true;
  }
  return false;
}

function _jinaDiagSurface(options) {
  try {
    let explicit;
    if (options && typeof options === "object") {
      const desc = Object.getOwnPropertyDescriptor(options, "diagSurface");
      explicit = desc && Object.prototype.hasOwnProperty.call(desc, "value") ? desc.value : undefined;
    }
    if (typeof pbpDetectDiagSurface === "function") return pbpDetectDiagSurface(explicit);
    if (typeof explicit === "string" && explicit) return explicit;
  } catch (_) {
    /* swallow-ok: hostile options getter or proxy degrades to automatic surface detection */
    if (typeof pbpDetectDiagSurface === "function") {
      try { return pbpDetectDiagSurface(); } catch (_2) { /* swallow-ok: fallback to document check */ }
    }
  }
  return typeof document === "undefined" ? "background" : "shared";
}

async function _ensureJinaHostPermission() {
  if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.id) return;
  let has = false;
  try {
    if (chrome.permissions && chrome.permissions.contains) {
      has = (await chrome.permissions.contains({ origins: [PBP_JINA_ORIGIN_PATTERN] })) === true;
    }
  } catch (e) { console.warn("[jina] permissions.contains failed:", _jinaSafeErrName(e)); }
  if (!has) {
    const err = /** @type {Error & { code?: string }} */ (new Error("Jina host permission required"));
    err.code = "host_permission";
    throw err;
  }
}

// ---- Jina Reader API: fetch page as Markdown ----
async function fetchJinaMarkdown(url, options = {}) {
  const { apiKey, forceRefresh, cacheDuration } = options;
  const cacheKey = `jina_md_${url}`;

  // Check cache first
  if (!forceRefresh) {
    try {
      const data = await chrome.storage.local.get(cacheKey);
      const cached = /** @type {{ result?: Record<string, any>, timestamp?: number } | undefined} */ (data[cacheKey]);
      if (cached && cached.result && typeof cached.timestamp === "number") {
        const dur = resolveCacheMs(cacheDuration);
        if (dur > 0 && Date.now() - cached.timestamp <= dur) {
          const hit = cached.result;
          return { ...hit, math: hit.math !== undefined ? !!hit.math : pbpMarkdownHasMath(hit.markdown || ""), fromCache: true };
        }
      }
    } catch (e) {
      const errName = _jinaSafeErrName(e);
      console.warn("[jina] cache read failed:", errName);
      if (typeof pbpRecordDiagError === "function") {
        pbpRecordDiagError({ surface: _jinaDiagSurface(options), op: "jina_cache_read", code: "storage", errorName: errName });
      }
    }
  }

  try {
    // Cache stays readable after a grant is revoked; only a network miss needs access.
    await _ensureJinaHostPermission();
    const headers = { Accept: "application/json" };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const res = await fetchWithTimeout(`https://r.jina.ai/${url}`, { headers }, 30000);
    if (!res.ok) {
      return {
        error: `Jina API returned ${res.status}`,
        status: res.status,
        authFailed: res.status === 401 || res.status === 403,
        fallback: true
      };
    }
    const json = await res.json();
    const d = json.data || {};
    const result = {
      markdown: d.content || "",
      title: d.title || "",
      url: d.url || url,
      tokens: d.usage?.tokens || json.meta?.usage?.tokens || 0,
      // X4: best-effort published date from Jina's upstream response. No
      // author/site/image counterpart -- Jina Reader doesn't expose them.
      // Entries cached before this field existed simply read back undefined
      // here -> "" downstream (degrade, no cache migration).
      published: d.publishedTime || "",
      math: pbpMarkdownHasMath(d.content || "")
    };

    // Cache result
    if (resolveCacheMs(cacheDuration) > 0) {
      try {
        await chrome.storage.local.set({ [cacheKey]: { result, timestamp: Date.now() } });
      } catch (e) {
        const errName = _jinaSafeErrName(e);
        console.warn("[jina] cache write failed:", errName);
        if (typeof pbpRecordDiagError === "function") {
          pbpRecordDiagError({ surface: _jinaDiagSurface(options), op: "jina_cache_write", code: "storage", errorName: errName });
        }
      }
    }

    return { ...result, fromCache: false };
  } catch (e) {
    if (e && e.code === "host_permission") {
      return { error: "host_permission", code: "host_permission", fallback: true };
    }
    // Chrome throws a bare TypeError("Failed to fetch") for network failures
    // (offline, DNS, connection refused) — distinct from the HTTP-status branch
    // above (a real response, just non-2xx). Collapse it to the "network" code,
    // the same sentinel md-preview.js's own sendMessage-failure catches already
    // use, so friendlyEngineErr can map it to a dedicated message instead of
    // every Jina failure falling into one generic bucket (D4-2).
    const offline = (e instanceof TypeError && /failed to fetch/i.test(e.message || "")) ||
      (typeof navigator !== "undefined" && navigator.onLine === false);
    // fetchWithTimeout's deadline rejects with TimeoutError (ai.js): flagged
    // separately so the reader can say "timed out" -- the error string itself
    // is unchanged for the popup callers that log it.
    return { error: offline ? "network" : (e.message || "Jina API request failed"), timeout: !!(e && e.name === "TimeoutError"), fallback: true };
  }
}

const PBP_DEEPSEEK_FETCH_URL = "https://api.deepseek.com/v1/tools/fetch";

async function _ensureDeepseekFetchHostPermission() {
  if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.id) return;
  let has = false;
  try {
    if (chrome.permissions && chrome.permissions.contains) {
      has = (await chrome.permissions.contains({ origins: [PBP_DEEPSEEK_FETCH_ORIGIN_PATTERN] })) === true;
    }
  } catch (e) {
    console.warn("[deepseek-fetch] permission check failed:", _jinaSafeErrName(e));
  }
  if (!has) {
    const err = /** @type {Error & { code?: string }} */ (new Error("DeepSeek Fetch host permission required"));
    err.code = "host_permission";
    throw err;
  }
}

function _isValidDeepseekFetchUrl(url) {
  if (typeof url !== "string" || !url || url.length > 8192) return false;
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    if (!u.hostname || u.username || u.password) return false;
    return true;
  } catch (_) {
    // swallow-ok: URL parser validates untrusted URL syntax
    return false;
  }
}

// ---- DeepSeek Fetch API: fetch page as Markdown ----
const _deepseekFetchInflight = new Map();

async function fetchDeepseekMarkdown(url, options = {}) {
  if (!_isValidDeepseekFetchUrl(url)) {
    return { error: "invalid_url", code: "invalid_url", fallback: true };
  }
  const { apiKey, forceRefresh, cacheDuration } = options;
  const cacheKey = `deepseek_md_${url}`;

  if (!forceRefresh) {
    try {
      const data = await chrome.storage.local.get(cacheKey);
      const cached = /** @type {{ result?: Record<string, any>, timestamp?: number } | undefined} */ (data[cacheKey]);
      if (cached && cached.result && typeof cached.timestamp === "number") {
        const dur = resolveCacheMs(cacheDuration);
        if (dur > 0 && Date.now() - cached.timestamp <= dur) {
          const hit = cached.result;
          return { ...hit, math: hit.math !== undefined ? !!hit.math : pbpMarkdownHasMath(hit.markdown || ""), fromCache: true };
        }
      }
    } catch (e) {
      const errName = _jinaSafeErrName(e);
      console.warn("[deepseek-fetch] cache read failed:", errName);
      if (typeof pbpRecordDiagError === "function") {
        pbpRecordDiagError({ surface: _jinaDiagSurface(options), op: "deepseek_cache_read", code: "storage", errorName: errName });
      }
    }
  }

  const trimmedKey = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!trimmedKey) {
    return { error: "deepseek_key_missing", code: "deepseek_key_missing", authFailed: true, fallback: true };
  }

  const inflightKey = !forceRefresh ? `${cacheKey}\n${trimmedKey}\n${resolveCacheMs(cacheDuration)}` : "";
  if (inflightKey && _deepseekFetchInflight.has(inflightKey)) {
    const shared = await _deepseekFetchInflight.get(inflightKey);
    return { ...shared };
  }

  const runPromise = (async () => {
    try {
      await _ensureDeepseekFetchHostPermission();
      const res = await fetchWithTimeout(PBP_DEEPSEEK_FETCH_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${trimmedKey}`
        },
        body: JSON.stringify({ url })
      }, 30000);
      if (!res.ok) {
        return {
          error: `DeepSeek Fetch API returned ${res.status}`,
          status: res.status,
          authFailed: res.status === 401 || res.status === 403,
          fallback: true
        };
      }
      const json = typeof res.text === "function"
        ? JSON.parse((await res.text()).trimStart())
        : await res.json();
      if (json && json.error) {
        const errMsg = typeof json.error === "string" ? json.error : (json.error.message || "DeepSeek Fetch API error");
        return { error: errMsg, fallback: true };
      }
      const d = (json && typeof json.data === "object" && json.data) ? json.data : (json || {});
      const rawMarkdown = typeof d.content === "string" ? d.content : (typeof d.markdown === "string" ? d.markdown : "");
      const markdown = rawMarkdown.trim() ? rawMarkdown : "";
      const result = {
        markdown,
        title: typeof d.title === "string" ? d.title : "",
        url: (typeof d.url === "string" && d.url) ? d.url : url,
        tokens: 0,
        published: typeof d.publishedTime === "string" ? d.publishedTime : (typeof d.date === "string" ? d.date : ""),
        math: pbpMarkdownHasMath(markdown)
      };

      if (result.markdown.trim() && resolveCacheMs(cacheDuration) > 0) {
        try {
          await chrome.storage.local.set({ [cacheKey]: { result, timestamp: Date.now() } });
        } catch (e) {
          const errName = _jinaSafeErrName(e);
          console.warn("[deepseek-fetch] cache write failed:", errName);
          if (typeof pbpRecordDiagError === "function") {
            pbpRecordDiagError({ surface: _jinaDiagSurface(options), op: "deepseek_cache_write", code: "storage", errorName: errName });
          }
        }
      }

      return { ...result, fromCache: false };
    } catch (e) {
      if (e && e.code === "host_permission") {
        return { error: "host_permission", code: "host_permission", fallback: true };
      }
      const offline = (e instanceof TypeError && /failed to fetch/i.test(e.message || "")) ||
        (typeof navigator !== "undefined" && navigator.onLine === false);
      return {
        error: offline ? "network" : (e.message || "DeepSeek Fetch API request failed"),
        timeout: !!(e && e.name === "TimeoutError"),
        fallback: true
      };
    }
  })();

  if (inflightKey) _deepseekFetchInflight.set(inflightKey, runPromise);
  try {
    const out = await runPromise;
    return { ...out };
  } finally {
    if (inflightKey) _deepseekFetchInflight.delete(inflightKey);
  }
}
