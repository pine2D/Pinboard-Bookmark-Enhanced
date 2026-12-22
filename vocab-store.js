// Persistent, owner-scoped vocabulary storage. This stays free of DOM and
// fetch; chrome.runtime is only an optional post-commit dirty notification.

// "en-US" / "ZH_cn" -> "en" / "zh"; falsy -> "".
function pbpDictPrimaryLang(code) {
  const s = String(code || "").trim().toLowerCase();
  if (!s) return "";
  return s.split(/[-_]/)[0];
}

function pbpDictNormalizeTerm(term) {
  return String(term || "").normalize("NFC").trim().replace(/\s+/g, " ");
}

// Folded identity shared by vocab and dictctx2_. Do not use it for online
// dictionary results: May/may and Polish/polish can be different entries.
function pbpDictCacheKeyPublic(lang, term) {
  return pbpDictPrimaryLang(lang) + "|" + pbpDictNormalizeTerm(term).toLowerCase();
}

// Vocab identity (account-isolation invariant): "{owner}|{primary}|{normalized}".
// owner is the non-secret scope from _pbpTrOwnerScope ("acct_..." / "ownerless").
function pbpDictVocabKey(owner, lang, term) {
  return (owner || "ownerless") + "|" + pbpDictCacheKeyPublic(lang, term);
}

// Only http/https may reach an href (external data must not smuggle
// javascript:/data: URLs past the extension CSP).
function pbpDictSafeUrl(url) {
  try {
    const u = new URL(String(url || ""));
    return (u.protocol === "https:" || u.protocol === "http:") &&
      !u.username && !u.password ? u.href : "";
  } catch (_) { /* swallow-ok: URL parser rejects malformed untrusted URL input */ return ""; }
}

// contexts[] merge (spec §4.1): dedup by articleUrl+quote; fresh array.
function pbpDictMergeContext(contexts, ctx) {
  const list = Array.isArray(contexts) ? contexts.slice() : [];
  if (!ctx || !ctx.quote) return list;
  const dup = list.some((c) => c && c.articleUrl === ctx.articleUrl && c.quote === ctx.quote);
  if (!dup) list.push(ctx);
  return list;
}

// Non-secret owner scope for vocab records: "acct_<encoded username>" or
// "ownerless". Must stay format-identical to md-ai-core.js's _pbpTrOwnerScope.
function pbpDictOwnerScope(account) {
  return account ? "acct_" + encodeURIComponent(String(account)) : "ownerless";
}

// Pure sync protocol helpers. Keep them before IndexedDB so the service worker
// can validate and converge remote entries without loading reader code.
function _pbpVocabPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function _pbpVocabPositiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function _pbpVocabDeviceId(value) {
  return typeof value === "string" && !!value && value === value.normalize("NFC");
}

function _pbpVocabOnlyKeys(value, keys) {
  return _pbpVocabPlainObject(value) && Object.keys(value).every((key) => keys.includes(key));
}

function _pbpVocabDenseArray(value) {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i++) {
    if (!Object.prototype.hasOwnProperty.call(value, i)) return false;
  }
  return true;
}

function _pbpVocabOwnValue(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key) ? value[key] : undefined;
}

function _pbpVocabValidVector(vector) {
  return _pbpVocabPlainObject(vector) && Object.keys(vector).length > 0 &&
    Object.keys(vector).every((deviceId) => _pbpVocabDeviceId(deviceId) && _pbpVocabPositiveInteger(_pbpVocabOwnValue(vector, deviceId)));
}

function pbpVocabVectorRelation(left, right) {
  if (!_pbpVocabValidVector(left) || !_pbpVocabValidVector(right)) throw new TypeError("invalid version vector");
  let leftGreater = false;
  let rightGreater = false;
  for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
    const a = _pbpVocabOwnValue(left, key) || 0;
    const b = _pbpVocabOwnValue(right, key) || 0;
    if (a > b) leftGreater = true;
    if (b > a) rightGreater = true;
  }
  return leftGreater ? (rightGreater ? "concurrent" : "left") : (rightGreater ? "right" : "equal");
}

function _pbpVocabCodePointCompare(left, right) {
  const a = String(left).normalize("NFC");
  const b = String(right).normalize("NFC");
  const ai = a[Symbol.iterator]();
  const bi = b[Symbol.iterator]();
  for (;;) {
    const an = ai.next();
    const bn = bi.next();
    if (an.done || bn.done) return an.done === bn.done ? 0 : (an.done ? -1 : 1);
    const diff = /** @type {number} */ (an.value.codePointAt(0)) - /** @type {number} */ (bn.value.codePointAt(0));
    if (diff) return diff;
  }
}

function pbpVocabDotCompare(left, right) {
  if (!_pbpVocabPlainObject(left) || !_pbpVocabPlainObject(right) ||
      !_pbpVocabDeviceId(left.deviceId) || !_pbpVocabDeviceId(right.deviceId) ||
      !_pbpVocabPositiveInteger(left.counter) || !_pbpVocabPositiveInteger(right.counter)) {
    throw new TypeError("invalid version dot");
  }
  return left.counter - right.counter || _pbpVocabCodePointCompare(left.deviceId, right.deviceId);
}

function _pbpVocabValidContext(context) {
  if (!_pbpVocabOnlyKeys(context, ["quote", "articleUrl", "articleTitle", "highlightId", "createdAt"]) ||
      typeof context.quote !== "string" || !context.quote || typeof context.articleUrl !== "string") return false;
  return (context.articleUrl === "" || pbpDictSafeUrl(context.articleUrl) === context.articleUrl) &&
    (context.articleTitle === undefined || typeof context.articleTitle === "string") &&
    (context.highlightId === undefined || context.highlightId === null || typeof context.highlightId === "string") &&
    (context.createdAt === undefined || Number.isFinite(context.createdAt));
}

function _pbpVocabCanonicalJson(value) {
  if (Array.isArray(value)) return "[" + value.map(_pbpVocabCanonicalJson).join(",") + "]";
  if (_pbpVocabPlainObject(value)) return "{" + Object.keys(value).sort(_pbpVocabCodePointCompare)
    .map((key) => JSON.stringify(key) + ":" + _pbpVocabCanonicalJson(value[key])).join(",") + "}";
  return JSON.stringify(value);
}

function _pbpVocabCanonicalRecordKey(recordKey) {
  if (typeof recordKey !== "string") return false;
  const separator = recordKey.indexOf("|");
  if (separator <= 0) return false;
  const language = recordKey.slice(0, separator);
  const term = recordKey.slice(separator + 1);
  const canonicalLanguage = pbpDictPrimaryLang(language);
  const canonicalTerm = pbpDictNormalizeTerm(term).toLowerCase();
  return !!canonicalLanguage && canonicalLanguage === language &&
    !!canonicalTerm && canonicalTerm === term;
}

function pbpVocabValidateEvent(event, expectedRecordKey, leaf = false) {
  if (!_pbpVocabOnlyKeys(event, ["recordKey", "vector", "dot", "deleted", "value", "versions"]) ||
      !_pbpVocabCanonicalRecordKey(event.recordKey) ||
      (expectedRecordKey !== undefined && event.recordKey !== expectedRecordKey) ||
      !_pbpVocabValidVector(event.vector) || !_pbpVocabOnlyKeys(event.dot, ["deviceId", "counter"]) ||
      typeof event.deleted !== "boolean") return false;
  try {
    if (pbpVocabDotCompare(event.dot, event.dot) !== 0 ||
        !_pbpVocabPositiveInteger(_pbpVocabOwnValue(event.vector, event.dot.deviceId)) ||
        _pbpVocabOwnValue(event.vector, event.dot.deviceId) < event.dot.counter) return false;
  } catch (_) { /* swallow-ok: pbpVocabDotCompare throws TypeError on invalid untrusted dot */ return false; }
  if (Object.prototype.hasOwnProperty.call(event, "versions")) {
    if (leaf || !_pbpVocabDenseArray(event.versions) || event.versions.length < 2 ||
        !event.versions.every(version => pbpVocabValidateEvent(version, event.recordKey, true)) ||
        !_pbpVocabFrontierValid(event.versions, event.vector)) return false;
    const projected = _pbpVocabProject(event.recordKey, event.vector, event.versions).event;
    const actual = { ...event }; delete actual.versions;
    if (!pbpVocabEventContentEqual(actual, projected)) return false;
  }
  if (event.deleted) return !Object.prototype.hasOwnProperty.call(event, "value");
  const value = event.value;
  const fields = ["term", "lemma", "language", "gloss", "ipa", "sourceUrl", "license", "contexts", "groups", "note", "status", "createdAt", "updatedAt"];
  const primaryLanguage = pbpDictPrimaryLang(value && value.language);
  const normalizedTerm = pbpDictNormalizeTerm(value && value.term);
  if (!_pbpVocabOnlyKeys(value, fields) || Object.keys(value).length !== fields.length ||
      typeof value.term !== "string" || !value.term || typeof value.language !== "string" || !value.language ||
      !primaryLanguage || !normalizedTerm ||
      typeof value.gloss !== "string" || typeof value.note !== "string" || typeof value.status !== "string" ||
      !Number.isFinite(value.createdAt) || !Number.isFinite(value.updatedAt) ||
      !(value.lemma === null || typeof value.lemma === "string") || !(value.ipa === null || typeof value.ipa === "string") ||
      !(value.license === null || typeof value.license === "string") ||
      !(value.sourceUrl === null || (typeof value.sourceUrl === "string" && pbpDictSafeUrl(value.sourceUrl) === value.sourceUrl)) ||
      !_pbpVocabDenseArray(value.groups) || !value.groups.every((group) => typeof group === "string") ||
      !_pbpVocabDenseArray(value.contexts) || !value.contexts.every(_pbpVocabValidContext)) return false;
  return event.recordKey === primaryLanguage + "|" + normalizedTerm.toLowerCase();
}

function pbpVocabEventContentEqual(left, right) {
  return _pbpVocabCanonicalJson(left) === _pbpVocabCanonicalJson(right);
}

function _pbpVocabMergedVector(left, right) {
  const vector = Object.create(null);
  for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
    vector[key] = Math.max(_pbpVocabOwnValue(left, key) || 0, _pbpVocabOwnValue(right, key) || 0);
  }
  return vector;
}

// Each leaf keeps the vector of the edit that produced its value. Joining
// only vectors and values loses that provenance: a later A2 cannot remove A1
// from an earlier merge(A1,B1), and two replicas then disagree at one vector.
// Legacy events without versions remain opaque leaves; never invent their
// lost causal history. A local edit absorbs the frontier into one new leaf.
function _pbpVocabLeafCompare(left, right) {
  return pbpVocabDotCompare(left.dot, right.dot) ||
    _pbpVocabCodePointCompare(_pbpVocabCanonicalJson(left), _pbpVocabCanonicalJson(right));
}

function _pbpVocabFrontierValid(versions, vector) {
  const joined = versions.reduce((all, version) => _pbpVocabMergedVector(all, version.vector), {});
  if (pbpVocabVectorRelation(joined, vector) !== "equal") return false;
  for (let i = 0; i < versions.length; i++) {
    if (i && _pbpVocabLeafCompare(versions[i - 1], versions[i]) >= 0) return false;
    for (let j = 0; j < i; j++) {
      if (pbpVocabVectorRelation(versions[i].vector, versions[j].vector) !== "concurrent") return false;
    }
  }
  return true;
}

function _pbpVocabProject(recordKey, vector, versions) {
  const ordered = versions.slice().sort(_pbpVocabLeafCompare).reverse();
  const live = ordered.filter(version => !version.deleted);
  const winner = live[0] || ordered[0];
  const event = { recordKey, vector, dot: { ...winner.dot }, deleted: !live.length };
  if (live.length) {
    let contexts = [];
    for (const version of live) {
      for (const context of version.value.contexts) contexts = pbpDictMergeContext(contexts, context);
    }
    // Sets have a canonical wire order; duplicate context metadata comes from
    // the greatest live dot, independent of arrival order or batch grouping.
    contexts.sort((a, b) => _pbpVocabCodePointCompare(_pbpVocabCanonicalJson(a), _pbpVocabCanonicalJson(b)));
    event.value = {
      ...winner.value,
      contexts,
      groups: pbpVocabGroups({ groups: live.flatMap(version => version.value.groups) }).sort(_pbpVocabCodePointCompare),
      note: live.find(version => version.value.note)?.value.note || "",
      createdAt: Math.min(...live.map(version => version.value.createdAt)),
      updatedAt: Math.max(...live.map(version => version.value.updatedAt))
    };
  }
  return { event, notice: live.length && live.length !== versions.length ? "delete-live-conflict" : null };
}

function pbpVocabMergeEvents(localEvent, remoteEvent) {
  const invalid = { kind: "invalid", event: null, requeue: false, notice: null };
  if (!pbpVocabValidateEvent(localEvent) || !pbpVocabValidateEvent(remoteEvent, localEvent.recordKey)) return invalid;
  const relation = pbpVocabVectorRelation(localEvent.vector, remoteEvent.vector);
  if (relation === "equal") {
    if (pbpVocabEventContentEqual(localEvent, remoteEvent)) {
      return { kind: "noop", event: localEvent, requeue: false, notice: null };
    }
    // A legacy peer can echo a projection it already knew without the new
    // frontier. An exactly matching value is safe, but the causal evidence
    // must survive. Different values at one vector still fail closed.
    const left = { ...localEvent }, right = { ...remoteEvent };
    delete left.versions; delete right.versions;
    if (!!localEvent.versions !== !!remoteEvent.versions && pbpVocabEventContentEqual(left, right)) {
      return localEvent.versions
        ? { kind: "noop", event: localEvent, requeue: false, notice: null }
        : { kind: "apply", event: remoteEvent, requeue: false, notice: null };
    }
    return { kind: "corrupt", event: localEvent, requeue: false, notice: null };
  }
  if (relation === "left") return { kind: "noop", event: localEvent, requeue: false, notice: null };
  if (relation === "right") return { kind: "apply", event: remoteEvent, requeue: false, notice: null };
  const candidates = [...(localEvent.versions || [localEvent]), ...(remoteEvent.versions || [remoteEvent])];
  const versions = [];
  for (const candidate of candidates) {
    let dominated = false;
    for (const other of candidates) {
      if (candidate === other) continue;
      const leafRelation = pbpVocabVectorRelation(candidate.vector, other.vector);
      if (leafRelation === "equal" && !pbpVocabEventContentEqual(candidate, other)) {
        return { kind: "corrupt", event: localEvent, requeue: false, notice: null };
      }
      if (leafRelation === "right") { dominated = true; break; }
    }
    if (!dominated && !versions.some(version => pbpVocabEventContentEqual(candidate, version))) versions.push(candidate);
  }
  versions.sort(_pbpVocabLeafCompare);
  const result = _pbpVocabProject(localEvent.recordKey, _pbpVocabMergedVector(localEvent.vector, remoteEvent.vector), versions);
  if (versions.length > 1) result.event.versions = versions;
  return { kind: "merged", event: result.event, requeue: true, notice: result.notice };
}

// NOT the ai-cache DB (vocab is permanent, never LRU'd, own version track).
// Account-isolation invariant: every record carries the non-secret owner
// scope and every read filters by it.
const _PBP_VOCAB_DB_NAME = "pbp-vocab";
const _PBP_VOCAB_DB_VERSION = 2;
const _PBP_VOCAB_STORE = "words";
let _pbpVocabDbPromise = null;

function _pbpVocabOpenDB() {
  if (_pbpVocabDbPromise) return _pbpVocabDbPromise;
  _pbpVocabDbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(_PBP_VOCAB_DB_NAME, _PBP_VOCAB_DB_VERSION);
    // The two `!contains` guards below are the fresh-install path, and they
    // also self-heal a db whose version already landed but a store is
    // missing because a prior upgrade got interrupted -- keep them. The next
    // version bump (v3) must NOT add to these branches: giving an EXISTING
    // store a new index, or migrating its existing rows, has to live in a
    // new `if (ev.oldVersion >= 1 && ev.oldVersion < 3) { ... }` tier using
    // `req.transaction` instead (see dict-pack.js:429-431 -- calling
    // createObjectStore on a store that already exists throws ConstraintError
    // and rolls back the whole upgrade).
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(_PBP_VOCAB_STORE)) {
        const store = db.createObjectStore(_PBP_VOCAB_STORE, { keyPath: "id" });
        store.createIndex("owner", "owner", { unique: false });
        store.createIndex("updatedAt", "updatedAt", { unique: false });
      }
      if (!db.objectStoreNames.contains("sync")) {
        db.createObjectStore("sync", { keyPath: "key" });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      // A future schema bump fires versionchange on every open connection --
      // without this, a long-lived preview tab holds the old version open
      // forever and blocks the upgrade. Close and drop the cached promise so
      // the next call reopens against the new version.
      db.onversionchange = () => {
        try { db.close(); } catch (_) { /* swallow-ok: connection is already closing on versionchange */ }
        _pbpVocabDbPromise = null;
      };
      resolve(db);
    };
    req.onblocked = () => console.warn("[vocab-store] open blocked: another context still holds an older connection (onversionchange should have closed it)");
    req.onerror = () => reject(req.error);
  });
  _pbpVocabDbPromise.catch(() => { /* swallow-ok: clear cached open promise; callers await and handle rejection */ _pbpVocabDbPromise = null; });
  return _pbpVocabDbPromise;
}

async function pbpVocabGet(id) {
  try {
    const db = await _pbpVocabOpenDB();
    return await new Promise((resolve) => {
      const req = db.transaction(_PBP_VOCAB_STORE, "readonly").objectStore(_PBP_VOCAB_STORE).get(id);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => {
        console.warn("[vocab-store] get request failed:", req.error?.name, req.error?.message);
        resolve(null);
      };
    });
  } catch (error) {
    console.warn("[vocab-store] get failed:", error?.name, error?.message);
    return null;
  }
}

function pbpVocabNormalizeGroupName(value) {
  return String(value || "").normalize("NFC").trim().replace(/\s+/gu, " ");
}

function pbpVocabGroups(record) {
  const seen = new Set();
  const groups = [];
  for (const value of (record && Array.isArray(record.groups) ? record.groups : [])) {
    const name = pbpVocabNormalizeGroupName(value);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    groups.push(name);
  }
  return groups;
}

// Unlike sibling helpers which swallow so reader paths degrade, this one
// propagates failures so the options UI can distinguish empty from unreadable.
async function pbpVocabAll(owner) {
  const db = await _pbpVocabOpenDB();
  const rows = await new Promise((resolve, reject) => {
    const idx = db.transaction(_PBP_VOCAB_STORE, "readonly").objectStore(_PBP_VOCAB_STORE).index("owner");
    const req = idx.getAll(owner || "ownerless");
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error || new Error("vocab read failed"));
  });
  for (const row of rows) row.groups = pbpVocabGroups(row);
  rows.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return rows;
}

/**
 * Shared linguistic eligibility & key parser for reader vocabulary echo
 * (consumed by both pbpVocabReadForEcho and md-vocab-echo.js's pbpEchoTermSet).
 * @param {any} r
 * @returns {{ id: string, key: string, language: string, display: string } | null}
 */
function pbpVocabEchoParseTerm(r) {
  if (!r || typeof r.term !== "string") return null;
  if (String(r.status || "new") === "known") return null;
  const language = pbpDictPrimaryLang(r.language);
  if (!language || language === "und") return null;
  const display = r.term.normalize("NFC").trim();
  if (!display || /^\p{Script=Latin}$/u.test(display)) return null;
  let key = display.toLowerCase();
  if (key.length !== display.length) key = display;
  return { id: language + "|" + key, key, language, display };
}

/**
 * Projects only the 5 fields consumed by pbpEchoTermSet + deterministic tie-breaking,
 * avoiding groups normalization and retention of contexts/gloss/notes on 20k libraries.
 * @param {any} r
 * @returns {{ id: any, term: string, language: string, status: string, updatedAt: number }}
 */
function _pbpVocabEchoProject(r) {
  return {
    id: r.id,
    term: r.term,
    language: String(r.language || "und"),
    status: String(r.status || "new"),
    updatedAt: Number(r.updatedAt) || 0,
  };
}

/**
 * Bounded, owner-isolated vocabulary read for md-vocab-echo.js using the existing
 * IDB v2 "updatedAt" index in reverse order, with adaptive density/skew fallback to
 * index("owner").getAll(scope) inside the same readonly transaction. Guarantees 100%
 * output parity with pbpEchoTermSet(await pbpVocabAll(owner), limit).
 * @param {string} owner
 * @param {number} [limit]
 * @returns {Promise<Array<{ id: any, term: string, language: string, status: string, updatedAt: number }>>}
 */
async function pbpVocabReadForEcho(owner, limit = 500) {
  const scope = owner || "ownerless";
  const cap = Number.isInteger(limit) && limit > 0 ? limit : 500;
  const db = await _pbpVocabOpenDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(_PBP_VOCAB_STORE, "readonly");
    tx.onabort = () => reject(tx.error || new Error("vocab echo transaction aborted"));
    const store = tx.objectStore(_PBP_VOCAB_STORE);
    const ownerIdx = store.index("owner");

    const fallbackToOwnerGetAll = () => {
      const allReq = ownerIdx.getAll(scope);
      allReq.onsuccess = () => {
        const raw = Array.isArray(allReq.result) ? allReq.result : [];
        raw.sort((a, b) => ((b && b.updatedAt) || 0) - ((a && a.updatedAt) || 0));
        /** @type {Array<{ id: any, term: string, language: string, status: string, updatedAt: number }>} */
        const projected = [];
        const seenIds = new Set();
        for (const r of raw) {
          const parsed = pbpVocabEchoParseTerm(r);
          if (!parsed || seenIds.has(parsed.id)) continue;
          seenIds.add(parsed.id);
          projected.push(_pbpVocabEchoProject(r));
          if (projected.length >= cap) break;
        }
        resolve(projected);
      };
      allReq.onerror = () => reject(allReq.error || new Error("vocab echo read failed"));
    };

    if (!store.indexNames.contains("updatedAt")) {
      fallbackToOwnerGetAll();
      return;
    }

    const maxSteps = Math.max(2200, Math.ceil(cap * 4.5));
    let steps = 0;
    let ownerVisited = 0;
    /** @type {number | null} */
    let boundaryTs = null;
    const seen = new Set();
    /** @type {Array<{ echoId: string, id: any, updatedAt: number, row: { id: any, term: string, language: string, status: string, updatedAt: number } }>} */
    const collected = [];

    const finalizeCollected = () => {
      collected.sort((a, b) => ((b.updatedAt || 0) - (a.updatedAt || 0)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      /** @type {Array<{ id: any, term: string, language: string, status: string, updatedAt: number }>} */
      const out = [];
      const seenIds = new Set();
      for (const item of collected) {
        if (seenIds.has(item.echoId)) continue;
        seenIds.add(item.echoId);
        out.push(item.row);
        if (out.length >= cap) break;
      }
      resolve(out);
    };

    const finishAfterUnindexedCheck = (/** @type {boolean} */ needOwnerCountCheck) => {
      if (!needOwnerCountCheck) {
        finalizeCollected();
        return;
      }
      // Lazy count check only when < cap eligible terms were found or boundaryTs <= 0,
      // avoiding an O(N) LevelDB index count scan on normal >= cap libraries.
      const countReq = ownerIdx.count(scope);
      countReq.onerror = () => reject(countReq.error || new Error("vocab echo count failed"));
      countReq.onsuccess = () => {
        const ownerTotal = Number(countReq.result) || 0;
        if (ownerVisited < ownerTotal) {
          fallbackToOwnerGetAll();
          return;
        }
        finalizeCollected();
      };
    };

    const cursorReq = store.index("updatedAt").openCursor(null, "prev");
    cursorReq.onerror = () => reject(cursorReq.error || new Error("vocab echo cursor failed"));
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (!cursor) {
        finishAfterUnindexedCheck(seen.size < cap || (boundaryTs !== null && boundaryTs <= 0));
        return;
      }
      if (boundaryTs !== null && typeof cursor.key === "number" && cursor.key < boundaryTs) {
        finishAfterUnindexedCheck(boundaryTs <= 0);
        return;
      }
      steps++;
      const val = cursor.value;
      if (val && val.owner === scope) {
        ownerVisited++;
        if (typeof val.updatedAt !== "number" || !Number.isFinite(val.updatedAt)) {
          fallbackToOwnerGetAll();
          return;
        }
        const ts = val.updatedAt;
        const parsed = pbpVocabEchoParseTerm(val);
        if (parsed) {
          collected.push({ echoId: parsed.id, id: val.id, updatedAt: ts, row: _pbpVocabEchoProject(val) });
          if (!seen.has(parsed.id)) {
            seen.add(parsed.id);
            if (boundaryTs === null && seen.size >= cap) {
              boundaryTs = ts;
            }
          }
        }
      }
      if ((steps === 32 && ownerVisited < 4)
          || (steps === 96 && seen.size < 10)
          || steps >= maxSteps) {
        fallbackToOwnerGetAll();
        return;
      }
      cursor.continue();
    };
  });
}

function _pbpVocabRequest(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("vocab request failed"));
  });
}

function _pbpVocabTransactionDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onabort = tx.onerror = () => reject(tx.error || new Error("vocab transaction failed"));
  });
}

function _pbpVocabRecordKey(owner, record) {
  if (!record || record.owner !== owner) return "";
  const recordKey = pbpDictCacheKeyPublic(record.language, record.term);
  return record.id === owner + "|" + recordKey ? recordKey : "";
}

function _pbpVocabWordValue(record) {
  return {
    term: String(record.term || ""),
    lemma: record.lemma == null ? null : String(record.lemma),
    language: String(record.language || "und"),
    gloss: String(record.gloss || ""),
    ipa: record.ipa == null ? null : String(record.ipa),
    sourceUrl: record.sourceUrl ? (pbpDictSafeUrl(record.sourceUrl) || null) : null,
    license: record.license == null ? null : String(record.license),
    contexts: Array.isArray(record.contexts) ? record.contexts.map((context) => ({ ...context })) : [],
    groups: Array.isArray(record.groups) ? record.groups.slice() : [],
    note: String(record.note || ""),
    status: String(record.status || "new"),
    createdAt: Number.isFinite(record.createdAt) ? record.createdAt : 0,
    updatedAt: Number.isFinite(record.updatedAt) ? record.updatedAt : 0
  };
}

function _pbpVocabStoredEvent(metadata, word) {
  if (!metadata || typeof metadata.recordKey !== "string") return null;
  /** @type {Record<string, any>} */
  const event = {
    recordKey: metadata.recordKey,
    vector: metadata.vector,
    dot: metadata.dot,
    deleted: metadata.deleted === true,
    ...(metadata.versions ? { versions: metadata.versions } : {})
  };
  if (!event.deleted) {
    if (!word) return null;
    event.value = _pbpVocabWordValue(word);
  }
  return pbpVocabValidateEvent(event, metadata.recordKey) ? event : null;
}

function _pbpVocabWordFromEvent(owner, event) {
  const value = event.value;
  return {
    id: owner + "|" + event.recordKey, owner,
    term: value.term, lemma: value.lemma, language: value.language,
    gloss: value.gloss, ipa: value.ipa, sourceUrl: value.sourceUrl,
    license: value.license, contexts: value.contexts.map((context) => ({ ...context })),
    groups: value.groups.slice(), note: value.note, status: value.status,
    createdAt: value.createdAt, updatedAt: value.updatedAt
  };
}

function _pbpVocabDirty(owner) {
  try {
    const pending = globalThis.chrome?.runtime?.sendMessage?.({ type: "PBP_VOCAB_DIRTY", owner });
    if (pending && typeof pending.catch === "function") {
      pending.catch(() => { /* swallow-ok: advisory dirty ping when no runtime listener is active */ });
    }
  } catch (_) { /* swallow-ok: advisory dirty ping outside extension runtime */ }
}

function _pbpVocabMeta(value) {
  if (value === undefined) return { key: "meta", deviceId: crypto.randomUUID(), counter: 0 };
  return _pbpVocabOnlyKeys(value, ["key", "deviceId", "counter"]) &&
    Object.keys(value).length === 3 && value.key === "meta" &&
    _pbpVocabDeviceId(value.deviceId) && Number.isSafeInteger(value.counter) && value.counter >= 0
    ? { key: "meta", deviceId: value.deviceId, counter: value.counter }
    : null;
}

// The sole local-write primitive: every logical mutation commits words,
// vector/dot metadata, and the coalesced outbox in one transaction.
async function _pbpVocabLocalMutation(owner, itemsOrLoad, mutate, requireExisting = false) {
  const scope = owner || "ownerless";
  let tx = null;
  let done = null;
  try {
    const db = await _pbpVocabOpenDB();
    tx = db.transaction([_PBP_VOCAB_STORE, "sync"], "readwrite");
    done = _pbpVocabTransactionDone(tx);
    const words = tx.objectStore(_PBP_VOCAB_STORE);
    const sync = tx.objectStore("sync");
    const loaded = typeof itemsOrLoad === "function"
      ? await itemsOrLoad(words, sync)
      : itemsOrLoad;
    const items = Array.isArray(loaded) ? loaded : [];
    if (!items.length) {
      await done;
      return { ok: true, changed: 0, results: [] };
    }

    const current = await Promise.all(items.map((item) => item.current !== undefined
      ? item.current
      : _pbpVocabRequest(words.get(item.id))));
    const actions = [];
    for (let i = 0; i < items.length; i++) {
      if ((requireExisting && !current[i]) || (current[i] && current[i].owner !== scope)) {
        throw new Error("owner mismatch");
      }
      const action = mutate(current[i] || null, items[i]);
      if (!action || action.invalid) throw new Error("invalid mutation");
      actions.push(action);
    }

    const changed = actions.map((action, index) => ({ action, item: items[index], current: current[index] }))
      .filter(({ action }) => action.changed);
    if (!changed.length) {
      await done;
      return { ok: true, changed: 0, results: actions.map((action) => action.result) };
    }

    const meta = _pbpVocabMeta(await _pbpVocabRequest(sync.get("meta")));
    if (!meta) throw new Error("invalid sync metadata");
    const existing = await Promise.all(changed.map(({ action, current: word }) => {
      const recordKey = action.recordKey || _pbpVocabRecordKey(scope, action.word || word);
      if (!recordKey) return Promise.resolve({ recordKey: "", metadata: null });
      return _pbpVocabRequest(sync.get(`record:${scope}:${recordKey}`))
        .then((metadata) => ({ recordKey, metadata }));
    }));

    for (let i = 0; i < changed.length; i++) {
      const { action, current: previousWord } = changed[i];
      const { recordKey, metadata } = existing[i];
      if (!recordKey || (metadata && (metadata.owner !== scope || metadata.recordKey !== recordKey))) {
        throw new Error("invalid record metadata");
      }
      if (metadata && !_pbpVocabStoredEvent(metadata, metadata.deleted ? null : previousWord)) {
        throw new Error("corrupt record metadata");
      }
      const priorOwn = metadata && _pbpVocabValidVector(metadata.vector)
        ? (_pbpVocabOwnValue(metadata.vector, meta.deviceId) || 0)
        : 0;
      const nextCounter = Math.max(meta.counter, priorOwn) + 1;
      if (!Number.isSafeInteger(nextCounter)) throw new Error("counter exhausted");
      meta.counter = nextCounter;
      const vector = metadata && _pbpVocabValidVector(metadata.vector)
        ? _pbpVocabMergedVector(metadata.vector, { [meta.deviceId]: meta.counter })
        : { [meta.deviceId]: meta.counter };
      vector[meta.deviceId] = meta.counter;
      const event = {
        recordKey, vector,
        dot: { deviceId: meta.deviceId, counter: meta.counter },
        deleted: action.deleted === true
      };
      if (!event.deleted) event.value = _pbpVocabWordValue(action.word);
      if (!pbpVocabValidateEvent(event, recordKey)) throw new Error("invalid local event");
      if (event.deleted) words.delete(scope + "|" + recordKey);
      else words.put(action.word);
      sync.put({
        key: `record:${scope}:${recordKey}`, owner: scope, recordKey,
        vector: event.vector, dot: event.dot, deleted: event.deleted
      });
      sync.put({ key: `outbox:${scope}:${recordKey}`, owner: scope, recordKey, event });
    }
    sync.put(meta);
    await done;
    _pbpVocabDirty(scope);
    return { ok: true, changed: changed.length, results: actions.map((action) => action.result) };
  } catch (error) {
    // Owner mismatch, corrupt record metadata, an exhausted counter and a
    // failed IndexedDB write all collapse into the same bare answer here, so
    // name the cause before it is lost. Never the word itself.
    console.warn("[vocab-store] local mutation failed:", error?.name, error?.message);
    try { if (tx) tx.abort(); } catch (_) { /* swallow-ok: transaction may already be finished or aborted */ }
    if (done) await done.catch(() => { /* swallow-ok: wait for aborted transaction settle; original error was logged above */ });
    return { ok: false, changed: 0, results: [] };
  }
}

async function pbpVocabDelete(id, expectedOwner) {
  const scope = expectedOwner || "ownerless";
  const result = await _pbpVocabLocalMutation(scope, [{ id: String(id || "") }], (record) => {
    if (!record) return { changed: false, result: true };
    const recordKey = _pbpVocabRecordKey(scope, record);
    return recordKey
      ? { changed: true, deleted: true, recordKey, result: true }
      : { invalid: true };
  });
  return result.ok;
}

function _pbpVocabBatchItems(ids) {
  return [...new Set((Array.isArray(ids) ? ids : []).map(String).filter(Boolean))]
    .map((id) => ({ id }));
}

// A row the user selected can disappear between selection and confirmation --
// a Drive pull applying a remote tombstone is the ordinary way. requireExisting
// would abort the whole transaction over it, failing a 40-word batch because
// one word was deleted on another device. Treat a missing row as already gone,
// exactly as the single-row delete does. Owner isolation is unaffected: the
// owner check in _pbpVocabLocalMutation is independent of requireExisting.
async function pbpVocabBatchDelete(ids, expectedOwner) {
  const scope = expectedOwner || "ownerless";
  const items = _pbpVocabBatchItems(ids);
  if (!items.length) return false;
  const result = await _pbpVocabLocalMutation(scope, items, (record) => {
    if (!record) return { changed: false, result: true };
    const recordKey = _pbpVocabRecordKey(scope, record);
    return recordKey
      ? { changed: true, deleted: true, recordKey, result: true }
      : { invalid: true };
  });
  return result.ok;
}

async function pbpVocabBatchAddGroup(ids, expectedOwner, rawGroup) {
  const scope = expectedOwner || "ownerless";
  const group = pbpVocabNormalizeGroupName(rawGroup);
  const items = _pbpVocabBatchItems(ids);
  if (!group || !items.length) return false;
  const now = Date.now();
  const result = await _pbpVocabLocalMutation(scope, items, (record) => {
    // Same reasoning as pbpVocabBatchDelete: a row removed by a remote
    // tombstone must not fail the rest of the batch. There is nothing to
    // group, so skip it.
    if (!record) return { changed: false, result: null };
    const recordKey = _pbpVocabRecordKey(scope, record);
    if (!recordKey) return { invalid: true };
    const groups = pbpVocabGroups(record);
    if (groups.includes(group)) return { changed: false, result: record };
    const word = { ...record, groups: [...groups, group], updatedAt: now };
    return { changed: true, deleted: false, recordKey, word, result: word };
  });
  return result.ok;
}

// Mirror of pbpVocabBatchAddGroup, down to the missing-record and
// already-in-the-desired-state skips. Never deletes the word itself: dropping
// its last group leaves an ungrouped word, which is the state every word starts
// in. Removal is a normal edit, so it bumps updatedAt and rides the same
// outbox/vector path -- the group list is a synced field.
async function pbpVocabBatchRemoveGroup(ids, expectedOwner, rawGroup) {
  const scope = expectedOwner || "ownerless";
  const group = pbpVocabNormalizeGroupName(rawGroup);
  const items = _pbpVocabBatchItems(ids);
  if (!group || !items.length) return false;
  const now = Date.now();
  const result = await _pbpVocabLocalMutation(scope, items, (record) => {
    if (!record) return { changed: false, result: null };
    const recordKey = _pbpVocabRecordKey(scope, record);
    if (!recordKey) return { invalid: true };
    const groups = pbpVocabGroups(record);
    if (!groups.includes(group)) return { changed: false, result: record };
    const word = { ...record, groups: groups.filter((g) => g !== group), updatedAt: now };
    return { changed: true, deleted: false, recordKey, word, result: word };
  });
  return result.ok;
}

// Same batch shape as the group mutations. status was a reserved dead field
// until now; the sync validator only checks `typeof status === "string"`, so
// the VALUE DOMAIN is enforced here at the single write entrance -- "known"
// or "new", nothing else ever reaches the store. Old devices validate the
// record unchanged (string is string), so no corrupt/blocked risk.
async function pbpVocabBatchSetStatus(ids, expectedOwner, rawStatus) {
  const scope = expectedOwner || "ownerless";
  const status = rawStatus === "known" ? "known" : "new";
  const items = _pbpVocabBatchItems(ids);
  if (!items.length) return false;
  const now = Date.now();
  const result = await _pbpVocabLocalMutation(scope, items, (record) => {
    if (!record) return { changed: false, result: null };
    const recordKey = _pbpVocabRecordKey(scope, record);
    if (!recordKey) return { invalid: true };
    if (String(record.status || "new") === status) return { changed: false, result: record };
    const word = { ...record, status, updatedAt: now };
    return { changed: true, deleted: false, recordKey, word, result: word };
  });
  return result.ok;
}

// Single-record note editor entrance (the options card is its only writer).
// note is a synced field the Drive disclosure has named all along -- this
// finally gives users a way to put something in it. Length is clamped well
// under the remote entry-size gate so a pasted essay cannot brick a batch.
async function pbpVocabSetNote(id, expectedOwner, rawNote) {
  const scope = expectedOwner || "ownerless";
  const note = String(rawNote == null ? "" : rawNote).slice(0, 2000);
  const now = Date.now();
  const result = await _pbpVocabLocalMutation(scope, [{ id }], (record) => {
    if (!record) return { changed: false, result: null };
    const recordKey = _pbpVocabRecordKey(scope, record);
    if (!recordKey) return { invalid: true };
    if (String(record.note || "") === note) return { changed: false, result: record };
    const word = { ...record, note, updatedAt: now };
    return { changed: true, deleted: false, recordKey, word, result: word };
  });
  return result.ok;
}

// Lemma is editable display data, never part of a word's identity. Clearing
// it uses the existing nullable wire field; the transaction still owns owner
// checks, causal metadata, and the outbox, including its unchanged-value skip.
async function pbpVocabSetLemma(id, expectedOwner, rawLemma) {
  const scope = expectedOwner || "ownerless";
  const lemma = pbpDictNormalizeTerm(String(rawLemma == null ? "" : rawLemma)) || null;
  const now = Date.now();
  const result = await _pbpVocabLocalMutation(scope, [{ id }], (record) => {
    if (!record) return { changed: false, result: null };
    const recordKey = _pbpVocabRecordKey(scope, record);
    if (!recordKey) return { invalid: true };
    if ((record.lemma ?? null) === lemma) return { changed: false, result: record };
    const word = { ...record, lemma, updatedAt: now };
    return { changed: true, deleted: false, recordKey, word, result: word };
  });
  return result.ok;
}

async function pbpVocabSaveWord(owner, w, options = {}) {
  const scope = owner || "ownerless";
  const id = pbpDictVocabKey(scope, w.language, w.term);
  const replaceDefinition = options?.replaceDefinition === true;
  const expectExisting = options?.expectExisting;
  const now = Date.now();
  const result = await _pbpVocabLocalMutation(scope, [{ id }], (record) => {
    // Save/Update labels describe an existence snapshot, not permission to
    // overwrite a word another page just created or revive a deleted word.
    // Check that precondition here, in the same transaction as the write.
    if (typeof expectExisting === "boolean" && !!record !== expectExisting) {
      return { changed: false, result: null };
    }
    const cur = record ? { ...record } : {
      id, owner: scope,
      term: String(w.term || "").normalize("NFC").trim(),
      lemma: null, language: pbpDictPrimaryLang(w.language) || "und",
      gloss: "", ipa: null, sourceUrl: null, license: null,
      contexts: [], groups: [], note: "", status: "new", createdAt: now, updatedAt: now
    };
    cur.groups = pbpVocabGroups(cur);
    // An explicit library selection replaces the whole definition source,
    // including empty local-pack provenance/reading. Its existing lemma is a
    // separate user relationship: even a deliberate null must stay intact.
    // Default reader saves retain their established fill/merge behavior.
    if (w.lemma && !cur.lemma && (!record || !replaceDefinition)) cur.lemma = String(w.lemma);
    if (replaceDefinition) {
      cur.gloss = String(w.gloss == null ? "" : w.gloss);
      cur.ipa = w.ipa ? String(w.ipa) : null;
    } else {
      if (w.gloss) cur.gloss = String(w.gloss);
      if (w.ipa && !cur.ipa) cur.ipa = String(w.ipa);
    }
    if (replaceDefinition || w.sourceUrl || w.license) {
      cur.sourceUrl = w.sourceUrl ? (pbpDictSafeUrl(w.sourceUrl) || null) : null;
      cur.license = w.license ? String(w.license) : null;
    }
    cur.contexts = pbpDictMergeContext(cur.contexts, w.context);
    cur.updatedAt = now;
    const recordKey = _pbpVocabRecordKey(scope, cur);
    return recordKey
      ? { changed: true, deleted: false, recordKey, word: cur, result: cur }
      : { invalid: true };
  });
  return result.ok ? result.results[0] : null;
}

function _pbpVocabAccountKey(drivePermissionId, ownerHash) {
  return `account:${String(drivePermissionId || "")}:${String(ownerHash || "")}`;
}

function _pbpVocabPreflightKey(ownerHash) {
  return `preflight:${String(ownerHash || "")}`;
}

function _pbpVocabBatchKey(drivePermissionId, ownerHash, driveFileId) {
  return `batch:${String(drivePermissionId || "")}:${String(ownerHash || "")}:${String(driveFileId || "")}`;
}

function _pbpVocabValidOwnerHash(value) {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function _pbpVocabValidPreflightState(state) {
  // The runner only writes data-layer codes here now. auth / permission /
  // network stay readable so rows an earlier release persisted are still
  // returned (the runner ignores them); rate_limited / server never land here.
  const errors = new Set([
    "auth", "permission", "corrupt", "local_store", "remote", "network",
    "entry_too_large", "unexpected"
  ]);
  return _pbpVocabPlainObject(state) &&
    _pbpVocabOnlyKeys(state, [
      "key", "ownerHash", "retryAttempt", "retryAt", "lastError", "blocked"
    ]) &&
    Object.keys(state).length === 6 &&
    _pbpVocabValidOwnerHash(state.ownerHash) &&
    state.key === _pbpVocabPreflightKey(state.ownerHash) &&
    Number.isSafeInteger(state.retryAttempt) && state.retryAttempt >= 0 &&
    (state.retryAt === null || (Number.isFinite(state.retryAt) && state.retryAt > 0)) &&
    (state.lastError === null || errors.has(state.lastError)) &&
    typeof state.blocked === "boolean";
}

function _pbpVocabValidBatchBody(body, expectedOwnerHash) {
  return _pbpVocabValidOwnerHash(expectedOwnerHash) &&
    _pbpVocabOnlyKeys(body, ["schema", "ownerHash", "deviceId", "createdAt", "entries"]) &&
    Object.keys(body).length === 5 && (body.schema === 1 || body.schema === 2) &&
    body.ownerHash === expectedOwnerHash && _pbpVocabDeviceId(body.deviceId) &&
    Number.isFinite(body.createdAt) && Array.isArray(body.entries) &&
    body.entries.every((event) => pbpVocabValidateEvent(event) &&
      (body.schema !== 1 || event.versions === undefined));
}

async function pbpVocabActivateAccount(drivePermissionId, ownerHash) {
  if (typeof drivePermissionId !== "string" || !drivePermissionId || !_pbpVocabValidOwnerHash(ownerHash)) return false;
  let tx = null, done = null;
  try {
    const db = await _pbpVocabOpenDB();
    tx = db.transaction("sync", "readwrite");
    done = _pbpVocabTransactionDone(tx);
    const sync = tx.objectStore("sync");
    const key = `active-account:${ownerHash}`;
    const active = await _pbpVocabRequest(sync.get(key));
    if (active?.drivePermissionId !== drivePermissionId) {
      const accountKey = _pbpVocabAccountKey(drivePermissionId, ownerHash);
      const account = await _pbpVocabRequest(sync.get(accountKey));
      sync.put({ ...(account || {}), key: accountKey, drivePermissionId, ownerHash, needsCheckpoint: true });
      sync.put({ key, ownerHash, drivePermissionId });
    }
    await done;
    return true;
  } catch (error) {
    console.warn("[vocab-store] account activation failed:", error?.name, error?.message);
    try { if (tx) tx.abort(); } catch (_) { /* swallow-ok: transaction may already be finished or aborted */ }
    if (done) await done.catch(() => { /* swallow-ok: wait for aborted transaction settle; original error was logged above */ });
    return false;
  }
}

async function pbpVocabGetAccountState(drivePermissionId, ownerHash) {
  const db = await _pbpVocabOpenDB();
  return (await _pbpVocabRequest(db.transaction("sync", "readonly").objectStore("sync")
    .get(_pbpVocabAccountKey(drivePermissionId, ownerHash)))) || null;
}

async function pbpVocabGetPreflightState(ownerHash) {
  if (!_pbpVocabValidOwnerHash(ownerHash)) return null;
  const db = await _pbpVocabOpenDB();
  const stored = await _pbpVocabRequest(
    db.transaction("sync", "readonly").objectStore("sync")
      .get(_pbpVocabPreflightKey(ownerHash))
  );
  return _pbpVocabValidPreflightState(stored) ? stored : null;
}

async function pbpVocabPutPreflightState(state) {
  if (!_pbpVocabValidPreflightState(state)) return false;
  try {
    const db = await _pbpVocabOpenDB();
    const tx = db.transaction("sync", "readwrite");
    const done = _pbpVocabTransactionDone(tx);
    tx.objectStore("sync").put({ ...state });
    await done;
    return true;
  } catch (error) {
    // The runner reads false as local_store and blocks the type; keep the
    // IndexedDB cause. Never the state row (it carries the owner hash).
    console.warn("[vocab-store] preflight put failed:", error?.name, error?.message);
    return false;
  }
}

async function pbpVocabDeletePreflightState(ownerHash) {
  if (!_pbpVocabValidOwnerHash(ownerHash)) return false;
  try {
    const db = await _pbpVocabOpenDB();
    const tx = db.transaction("sync", "readwrite");
    const done = _pbpVocabTransactionDone(tx);
    tx.objectStore("sync").delete(_pbpVocabPreflightKey(ownerHash));
    await done;
    return true;
  } catch (error) {
    console.warn("[vocab-store] preflight delete failed:", error?.name, error?.message);
    return false;
  }
}

async function pbpVocabGetSyncMeta() {
  const db = await _pbpVocabOpenDB();
  const tx = db.transaction("sync", "readwrite");
  const done = _pbpVocabTransactionDone(tx);
  const sync = tx.objectStore("sync");
  const stored = await _pbpVocabRequest(sync.get("meta"));
  const meta = _pbpVocabMeta(stored);
  if (stored === undefined) sync.put(meta);
  await done;
  return meta;
}

async function pbpVocabListAccountStates(ownerHash) {
  if (!_pbpVocabValidOwnerHash(ownerHash)) return [];
  // "account:<drivePermissionId>:<ownerHash>" puts the permission id first, so
  // the range can only narrow to the family, not to this owner -- the
  // ownerHash comparison below is what selects the account, as before.
  return (await _pbpVocabSyncRows("account:")).filter((row) =>
    row && row.ownerHash === ownerHash && typeof row.key === "string" &&
    row.key.startsWith("account:"));
}

async function pbpVocabPutAccountState(state) {
  if (!_pbpVocabPlainObject(state) ||
      state.key !== _pbpVocabAccountKey(state.drivePermissionId, state.ownerHash)) return false;
  try {
    const db = await _pbpVocabOpenDB();
    const tx = db.transaction("sync", "readwrite");
    const done = _pbpVocabTransactionDone(tx);
    tx.objectStore("sync").put({ ...state });
    await done;
    return true;
  } catch (error) {
    console.warn("[vocab-store] account state put failed:", error?.name, error?.message);
    return false;
  }
}

// Half-open key range holding exactly the keys that start with `prefix`.
// The upper bound is "last character + 1", exclusive. `prefix + "\uffff"`
// reads like the same thing but silently drops every key whose first
// character after the prefix is U+FFFF -- on the outbox path that is a queued
// row that stays in the store and is never uploaded, i.e. silent data loss on
// the sync path rather than a visible failure. "last character + 1" is exact
// for any string prefix and assumes nothing about which code points a key may
// contain. Every prefix here ends in ":" (U+003A), whose successor ";" is an
// ordinary BMP character.
function _pbpVocabSyncPrefixRange(prefix) {
  return IDBKeyRange.bound(
    prefix,
    prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1),
    false, true
  );
}

// The sync store is one flat keyspace: `meta`, `account:`, `preflight:`,
// `record:` (one row per word), `outbox:`, `notice:` and `batch:` (a frozen
// upload body, up to PBP_VOCAB_BATCH_MAX_BYTES apiece) all live in it. An
// unranged getAll() therefore deserialises every word's metadata and every
// pending batch body to answer a question about a handful of outbox rows.
// Each caller knows its own key prefix and reads only that range.
//
// This is a read narrowing and nothing more: every caller keeps its JS-side
// `row.owner === scope` / `row.ownerHash === ownerHash` check, so the worst a
// wrong range could do is read too few rows -- it can never surface another
// account's row.
async function _pbpVocabSyncRows(prefix) {
  const db = await _pbpVocabOpenDB();
  const sync = db.transaction("sync", "readonly").objectStore("sync");
  return await _pbpVocabRequest(sync.getAll(_pbpVocabSyncPrefixRange(prefix)));
}

async function pbpVocabListOutbox(owner) {
  const scope = owner || "ownerless";
  return (await _pbpVocabSyncRows(`outbox:${scope}:`)).filter((row) =>
    row && row.owner === scope && typeof row.key === "string" &&
    row.key.startsWith(`outbox:${scope}:`));
}

async function pbpVocabListPendingBatches(drivePermissionId, ownerHash) {
  return (await _pbpVocabSyncRows(`batch:${drivePermissionId}:${ownerHash}:`)).filter((row) =>
    row && row.drivePermissionId === drivePermissionId && row.ownerHash === ownerHash &&
    typeof row.key === "string" && row.key.startsWith(`batch:${drivePermissionId}:${ownerHash}:`));
}

async function pbpVocabFreezeOutbox(owner, drivePermissionId, ownerHash, driveFileId, envelope) {
  const scope = owner || "ownerless";
  const body = typeof envelope === "string" ? envelope
    : (envelope && typeof envelope.body === "string" ? envelope.body : null);
  let parsed = null;
  try { parsed = typeof body === "string" ? JSON.parse(body) : null; }
  catch (error) { console.warn("[vocab-store] outbox freeze batch parse failed:", error?.name); }
  if (!drivePermissionId || !driveFileId || !_pbpVocabValidBatchBody(parsed, ownerHash) ||
      !parsed.entries.length) return null;
  const entries = parsed.entries;
  try {
    const db = await _pbpVocabOpenDB();
    const tx = db.transaction("sync", "readwrite");
    const done = _pbpVocabTransactionDone(tx);
    const sync = tx.objectStore("sync");
    const key = _pbpVocabBatchKey(drivePermissionId, ownerHash, driveFileId);
    const existing = await _pbpVocabRequest(sync.get(key));
    if (existing && existing.body !== body) {
      tx.abort();
      await done.catch(() => { /* swallow-ok: wait for aborted transaction settle after batch id collision */ });
      console.warn("[vocab-store] outbox freeze rejected: batch id collision");
      return null;
    }
    const current = await Promise.all(entries.map((event) =>
      _pbpVocabRequest(sync.get(`outbox:${scope}:${event.recordKey}`))));
    for (let i = 0; i < entries.length; i++) {
      if (current[i] && current[i].owner === scope &&
          pbpVocabEventContentEqual(current[i].event, entries[i])) sync.delete(current[i].key);
    }
    const pending = existing || {
      key, drivePermissionId, ownerHash, driveFileId, body, createdAt: Date.now()
    };
    if (!existing) sync.put(pending);
    await done;
    return pending;
  } catch (error) {
    // Never the batch body: it is the user's vocabulary.
    console.warn("[vocab-store] outbox freeze failed:", error?.name, error?.message);
    return null;
  }
}

async function pbpVocabDeletePendingBatch(drivePermissionId, ownerHash, driveFileId) {
  try {
    const db = await _pbpVocabOpenDB();
    const tx = db.transaction("sync", "readwrite");
    const done = _pbpVocabTransactionDone(tx);
    tx.objectStore("sync").delete(_pbpVocabBatchKey(drivePermissionId, ownerHash, driveFileId));
    await done;
    return true;
  } catch (error) {
    console.warn("[vocab-store] pending batch delete failed:", error?.name, error?.message);
    return false;
  }
}

async function pbpVocabCheckpointOwner(owner) {
  const scope = owner || "ownerless";
  let tx = null;
  let done = null;
  try {
    const db = await _pbpVocabOpenDB();
    tx = db.transaction([_PBP_VOCAB_STORE, "sync"], "readwrite");
    done = _pbpVocabTransactionDone(tx);
    const words = tx.objectStore(_PBP_VOCAB_STORE);
    const sync = tx.objectStore("sync");
    // This getAll() runs inside the [words, sync] readwrite transaction, so
    // everything it deserialises is deserialised while the lock is held. The
    // scope's own record: rows are the point of the pass and stay; the range
    // keeps the other accounts' rows -- and the multi-megabyte frozen batch
    // bodies -- out of the lock window.
    const metadata = (await _pbpVocabRequest(
      sync.getAll(_pbpVocabSyncPrefixRange(`record:${scope}:`)))).filter((row) =>
      row && row.owner === scope && row.key.startsWith(`record:${scope}:`));
    for (const row of metadata) {
      const word = row.deleted ? null : await _pbpVocabRequest(words.get(scope + "|" + row.recordKey));
      const event = _pbpVocabStoredEvent(row, word);
      if (!event) throw new Error("corrupt record metadata");
      sync.put({ key: `outbox:${scope}:${row.recordKey}`, owner: scope, recordKey: row.recordKey, event });
    }
    await done;
    return metadata.length;
  } catch (error) {
    try { if (tx) tx.abort(); } catch (_) { /* swallow-ok: transaction may already be finished or aborted */ }
    if (done) await done.catch(() => { /* swallow-ok: wait for aborted transaction settle before rethrowing */ });
    throw error;
  }
}

function _pbpVocabRemoteError(batchIndex) {
  return { ok: false, error: "invalid_remote_page", batchIndex };
}

async function pbpVocabApplyRemotePage(owner, ownerHash, batches, cursorCommit) {
  const scope = owner || "ownerless";
  if (!_pbpVocabValidOwnerHash(ownerHash) || !Array.isArray(batches)) return _pbpVocabRemoteError(-1);
  const entries = [];
  for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
    const batch = batches[batchIndex];
    if (!_pbpVocabValidBatchBody(batch, ownerHash)) {
      return _pbpVocabRemoteError(batchIndex);
    }
    for (const event of batch.entries) entries.push({ event, batchIndex });
  }
  if (cursorCommit !== null && cursorCommit !== undefined &&
      (!_pbpVocabPlainObject(cursorCommit) || cursorCommit.ownerHash !== ownerHash ||
       cursorCommit.key !== _pbpVocabAccountKey(cursorCommit.drivePermissionId, ownerHash))) {
    return _pbpVocabRemoteError(-1);
  }

  let tx = null;
  let done = null;
  let badBatch = -1;
  // Everything below runs in one try, so an IndexedDB open/quota/abort failure
  // lands in the same catch as a rejected remote event. Only the remote branch
  // may be reported as a Drive problem: blaming Drive for a full disk sends the
  // user looking in the wrong place.
  let remoteFault = false;
  try {
    const db = await _pbpVocabOpenDB();
    tx = db.transaction([_PBP_VOCAB_STORE, "sync"], "readwrite");
    done = _pbpVocabTransactionDone(tx);
    const words = tx.objectStore(_PBP_VOCAB_STORE);
    const sync = tx.objectStore("sync");
    const state = new Map();
    let applied = 0;
    let merged = 0;
    let ignored = 0;

    for (const item of entries) {
      badBatch = item.batchIndex;
      const remote = item.event;
      let local = state.get(remote.recordKey);
      if (local === undefined) {
        const metadata = await _pbpVocabRequest(sync.get(`record:${scope}:${remote.recordKey}`));
        if (metadata) {
          const word = metadata.deleted ? null
            : await _pbpVocabRequest(words.get(scope + "|" + remote.recordKey));
          local = _pbpVocabStoredEvent(metadata, word);
          if (!local) throw new Error("corrupt local state");
        } else {
          if (await _pbpVocabRequest(words.get(scope + "|" + remote.recordKey))) {
            throw new Error("unseeded local record");
          }
          local = null;
        }
      }
      const outcome = local
        ? pbpVocabMergeEvents(local, remote)
        : { kind: "apply", event: remote, requeue: false, notice: null };
      if (outcome.kind === "invalid" || outcome.kind === "corrupt") {
        remoteFault = true;
        throw new Error("invalid remote event");
      }
      if (outcome.kind === "noop") {
        ignored++;
        state.set(remote.recordKey, local);
        continue;
      }

      const event = outcome.event;
      const id = scope + "|" + event.recordKey;
      if (event.deleted) words.delete(id);
      else words.put(_pbpVocabWordFromEvent(scope, event));
      sync.put({
        key: `record:${scope}:${event.recordKey}`, owner: scope, recordKey: event.recordKey,
        vector: event.vector, dot: event.dot, deleted: event.deleted,
        ...(event.versions ? { versions: event.versions } : {})
      });
      if (outcome.requeue) {
        sync.put({ key: `outbox:${scope}:${event.recordKey}`, owner: scope, recordKey: event.recordKey, event });
        merged++;
      } else {
        sync.delete(`outbox:${scope}:${event.recordKey}`);
        applied++;
      }
      if (outcome.notice) {
        sync.put({
          key: `notice:${scope}:${event.recordKey}`, owner: scope, recordKey: event.recordKey,
          code: outcome.notice, createdAt: Date.now()
        });
      }
      state.set(event.recordKey, event);
    }
    if (cursorCommit) sync.put({ ...cursorCommit });
    await done;
    return { ok: true, applied, merged, ignored };
  } catch (error) {
    // "local_store" is not retryable, so a single local fault here blocks Drive
    // sync until the user forces a run: leave the reason behind before the
    // cause is folded into the code. Never the entries themselves.
    console.warn("[vocab-store] remote page apply failed:",
      remoteFault ? "remote" : "local", error?.name, error?.message);
    try { if (tx) tx.abort(); } catch (_) { /* swallow-ok: transaction may already be finished or aborted */ }
    if (done) await done.catch(() => { /* swallow-ok: wait for aborted transaction settle; original error was logged above */ });
    return remoteFault
      ? _pbpVocabRemoteError(badBatch)
      : { ok: false, error: "local_store" };
  }
}

async function pbpVocabSeedLegacy(owner, limit = 100) {
  const scope = owner || "ownerless";
  const max = Math.max(0, Math.min(100, Number.isFinite(limit) ? Math.floor(limit) : 100));
  if (!max) return { ok: true, processed: 0 };
  const result = await _pbpVocabLocalMutation(scope, async (words, sync) => {
    // ponytail: one-time bootstrap scans local vocabulary; add a persisted
    // cursor only if real large libraries make this measurable.
    const rows = await _pbpVocabRequest(words.index("owner").getAll(scope));
    // One key scan per round, not one sync.get per scanned row: the per-row
    // lookup re-read every already-registered record on every round, so a
    // bootstrap over N words cost ~N^2/200 serial gets inside this one
    // readwrite transaction. The bound comes from the shared prefix-range
    // helper: its successor-character upper bound is the same range this used
    // to spell out with a literal ";" (the code point after ":"), open above
    // the prefix so it covers every key under it -- including one whose record
    // key sorts past U+FFFF.
    // That it reaches no OTHER scope rests on one fact and nothing else:
    // pbpDictOwnerScope percent-encodes ":" and ";" out of the scope. The key
    // shape gives no second net -- a recordKey may itself start with "<x>:"
    // (a language of "b:en" folds to "b:en|term"), so "record:a:b:en|t" is a
    // real key of scope "a" that also reads as scope "a:b". Anyone widening the
    // scope charset past encodeURIComponent has to revisit this range.
    const prefix = `record:${scope}:`;
    const registered = new Set(await _pbpVocabRequest(
      sync.getAllKeys(_pbpVocabSyncPrefixRange(prefix))));
    const selected = [];
    for (const record of rows) {
      if (selected.length >= max) break;
      // A row whose id is not self-consistent with its owner/term/language has
      // no key to look up: let it into the batch and have mutate's
      // {invalid: true} abort the whole transaction, instead of throwing here.
      const recordKey = _pbpVocabRecordKey(scope, record);
      if (recordKey && registered.has(prefix + recordKey)) continue;
      selected.push({ id: record.id, current: record });
    }
    return selected;
  }, (record) => {
    const recordKey = _pbpVocabRecordKey(scope, record);
    return recordKey
      ? { changed: true, deleted: false, recordKey, word: record, result: record }
      : { invalid: true };
  }, true);
  return { ok: result.ok, processed: result.changed };
}

function _pbpVocabImportedWord(owner, record) {
  if (!_pbpVocabPlainObject(record) || record.owner !== owner) return null;
  const term = String(record.term || "");
  const language = String(record.language || "");
  const id = owner + "|" + pbpDictCacheKeyPublic(language, term);
  if (!term || record.id !== id || !Array.isArray(record.contexts) || !Array.isArray(record.groups)) return null;
  const sourceUrl = record.sourceUrl == null ? null : pbpDictSafeUrl(record.sourceUrl);
  if (record.sourceUrl != null && !sourceUrl) return null;
  const word = {
    id, owner, term, language,
    lemma: record.lemma == null ? null : String(record.lemma),
    gloss: String(record.gloss || ""), ipa: record.ipa == null ? null : String(record.ipa),
    sourceUrl,
    license: record.license == null ? null : String(record.license),
    contexts: record.contexts.map((context) => ({ ...context })),
    groups: pbpVocabGroups(record), note: String(record.note || ""),
    status: String(record.status || "new"),
    createdAt: Number.isFinite(record.createdAt) ? record.createdAt : Date.now(),
    updatedAt: Number.isFinite(record.updatedAt) ? record.updatedAt : Date.now()
  };
  return _pbpVocabRecordKey(owner, word) && pbpVocabValidateEvent({
    recordKey: pbpDictCacheKeyPublic(language, term), vector: { import: 1 },
    dot: { deviceId: "import", counter: 1 }, deleted: false, value: _pbpVocabWordValue(word)
  }) ? word : null;
}

// options.onlyMissing (restoring a restore point, options-backup.js): write
// only words this owner does not have now, in the same transaction that reads
// them, and leave every existing word exactly as it is. A word with a
// tombstone counts as missing and comes back as a new live version.
async function pbpVocabImportRecords(owner, records, limit = 100, options = {}) {
  const onlyMissing = options?.onlyMissing === true;
  const scope = owner || "ownerless";
  const max = Math.max(0, Math.min(100, Number.isFinite(limit) ? Math.floor(limit) : 100));
  const input = Array.isArray(records) ? records.slice(0, max) : [];
  if (!input.length) return { ok: true, processed: 0, written: 0, remaining: 0 };
  const imported = input.map((record) => _pbpVocabImportedWord(scope, record));
  const valid = imported.filter((record) => record !== null);
  if (valid.length !== imported.length) return { ok: false, processed: 0, written: 0, remaining: records.length };
  const unique = [...new Map(valid.map((record) => [record.id, record])).values()];
  const result = await _pbpVocabLocalMutation(scope, unique.map((record) => ({ id: record.id, imported: record })),
    (current, item) => {
      const incoming = item.imported;
      if (current && onlyMissing) {
        return { changed: false, deleted: false, recordKey: pbpDictCacheKeyPublic(current.language, current.term), word: current, result: current };
      }
      const word = current ? {
        ...incoming,
        id: current.id, owner: current.owner, term: current.term, language: current.language,
        contexts: incoming.contexts.reduce((all, context) => pbpDictMergeContext(all, context), current.contexts || []),
        groups: pbpVocabGroups({ groups: [...pbpVocabGroups(current), ...incoming.groups] }),
        createdAt: Number.isFinite(current.createdAt)
          ? Math.min(current.createdAt, incoming.createdAt)
          : incoming.createdAt,
        updatedAt: Number.isFinite(current.updatedAt)
          ? Math.max(current.updatedAt, incoming.updatedAt)
          : incoming.updatedAt
      } : incoming;
      // Restoring a backup this device already holds has to be a zero-write.
      // Every changed row here bumps meta.counter, rewrites record: metadata,
      // queues an outbox event and wakes the Drive sync, so an unconditional
      // changed:true turned "import one setting back" into "re-upload the
      // entire vocabulary". _pbpVocabWordValue is the same normalised field
      // set the outbox event carries, which is exactly the comparison surface:
      // anything it folds away cannot reach another device either. This does
      // not change who wins the merge -- only whether an unchanged result is
      // written.
      if (current && pbpVocabEventContentEqual(_pbpVocabWordValue(current), _pbpVocabWordValue(word))) {
        return { changed: false, deleted: false, recordKey: pbpDictCacheKeyPublic(word.language, word.term), word: current, result: current };
      }
      return {
        changed: true, deleted: false, recordKey: pbpDictCacheKeyPublic(word.language, word.term),
        word, result: word
      };
    });
  // processed counts the rows examined and written the rows actually committed.
  // They have to stay separate: the import progress line counts to the file's
  // record total, so feeding it the write count would leave a restore that
  // changed nothing stuck at "0 of 1234" forever.
  return {
    ok: result.ok,
    processed: result.ok ? unique.length : 0,
    written: result.ok ? result.changed : 0,
    remaining: Math.max(0, records.length - input.length)
  };
}

// A frozen batch row carries its whole upload body -- up to
// PBP_VOCAB_BATCH_MAX_BYTES -- and the only thing anyone asks a snapshot about
// batches is how many of them belong to one drivePermissionId. So this path
// reads KEYS and rebuilds the identity from them rather than pulling
// multi-megabyte strings through structured clone to answer a `.length`.
// pbpVocabFreezeOutbox is the sole writer of a `batch:` row and always builds
// the key with _pbpVocabBatchKey() out of the very fields it stores alongside
// it, so the key carries the same identity the row fields do, and the
// ownerHash comparison in the snapshot is the same account check as before.
// The returned rows carry no `body`: pbpVocabListPendingBatches is the reader
// for that, and it is the one the upload path uses.
function _pbpVocabBatchKeyIdentity(key) {
  if (typeof key !== "string") return null;
  const parts = key.split(":");
  if (parts.length < 4 || parts[0] !== "batch") return null;
  const ownerHash = parts[2];
  // A drivePermissionId containing ":" would shift every field after it out
  // of position, and split() alone can't tell that misaligned parts[2] apart
  // from a real ownerHash -- validate its shape explicitly. Fail-safe: a
  // rejected row just drops out of the pending-batch count (the caller sees
  // one fewer pending batch), it can never be misattributed to a different
  // real owner, since that would require the shifted fragment to itself
  // collide with another account's valid 64-hex hash.
  if (!_pbpVocabValidOwnerHash(ownerHash)) return null;
  return {
    key, drivePermissionId: parts[1], ownerHash,
    driveFileId: parts.slice(3).join(":")
  };
}

// One sweep for the whole settings panel: four ranged reads in one readonly
// transaction, so they still observe a single consistent state. Before the
// ranges this was one unranged getAll() over a keyspace whose `record:` rows
// number one per word and whose `batch:` rows each carry an upload body, to
// produce four small filtered lists.
async function pbpVocabSyncSnapshot(owner, ownerHash) {
  const scope = owner || "ownerless";
  const hashed = _pbpVocabValidOwnerHash(ownerHash);
  const db = await _pbpVocabOpenDB();
  const sync = db.transaction("sync", "readonly").objectStore("sync");
  const [states, batchKeys, outbox, notices] = await Promise.all([
    hashed ? _pbpVocabRequest(sync.getAll(_pbpVocabSyncPrefixRange("account:"))) : [],
    hashed ? _pbpVocabRequest(sync.getAllKeys(_pbpVocabSyncPrefixRange("batch:"))) : [],
    _pbpVocabRequest(sync.getAll(_pbpVocabSyncPrefixRange(`outbox:${scope}:`))),
    _pbpVocabRequest(sync.getAll(_pbpVocabSyncPrefixRange(`notice:${scope}:`)))
  ]);
  const keyed = (row, prefix) => row && typeof row.key === "string" && row.key.startsWith(prefix);
  return {
    states: states.filter((row) => keyed(row, "account:") && row.ownerHash === ownerHash),
    batches: batchKeys.map(_pbpVocabBatchKeyIdentity)
      .filter((row) => keyed(row, "batch:") && row.ownerHash === ownerHash),
    outbox: outbox.filter((row) => keyed(row, `outbox:${scope}:`) && row.owner === scope),
    notices: notices.filter((row) => keyed(row, `notice:${scope}:`) && row.owner === scope)
  };
}

// Notices are advisory: they record that a concurrent delete lost to a live
// edit, which the user has already seen resolved in their vocabulary. Nothing
// else reads them, so dismissing is a plain delete.
async function pbpVocabClearNotices(owner) {
  const scope = owner || "ownerless";
  try {
    const rows = await _pbpVocabSyncRows(`notice:${scope}:`);
    const keys = rows.filter((row) =>
      row && typeof row.key === "string" && row.key.startsWith(`notice:${scope}:`) &&
      row.owner === scope).map((row) => row.key);
    if (!keys.length) return true;
    const db = await _pbpVocabOpenDB();
    const tx = db.transaction("sync", "readwrite");
    const done = _pbpVocabTransactionDone(tx);
    const sync = tx.objectStore("sync");
    for (const key of keys) sync.delete(key);
    await done;
    return true;
  } catch (error) {
    // Notice keys embed the term; log only the IndexedDB cause.
    console.warn("[vocab-store] notice clear failed:", error?.name, error?.message);
    return false;
  }
}

async function pbpVocabReadNotices(owner) {
  const scope = owner || "ownerless";
  return (await _pbpVocabSyncRows(`notice:${scope}:`)).filter((row) =>
    row && row.owner === scope && typeof row.key === "string" &&
    row.key.startsWith(`notice:${scope}:`));
}
