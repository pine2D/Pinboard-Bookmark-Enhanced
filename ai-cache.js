// ============================================================
// Pinboard Bookmark Enhanced - AI Cache (IndexedDB backend)
// ============================================================
// Replaces chrome.storage.local-based ai_cache_* keys. Removes 5MB
// quota limit and avoids read-modify-write storage write amplification
// from the prior index-based LRU. Same call surface as ai.js's
// getAICache/setAICache; ai.js wraps these as the sole IDB-only AI-cache API.

const _PBP_AI_DB_NAME = "pbp-ai-cache";
const _PBP_AI_DB_VERSION = 1;
const _PBP_AI_STORE = "entries";
const _PBP_AI_CACHE_MAX_ENTRIES = 200;
const _PBP_AI_DICT2_MAX_ENTRIES = 500;
const _PBP_AI_DICT2_PREFIX = "dict2_";
// Contextual glosses churn one key per word x sentence x model, while the
// shared pool's other tenants (tr_/ask_/trview_/skim_) hold one key per
// ARTICLE -- thirty lookups in one sitting used to evict thirty articles'
// paid translations. Same bound as dict2_ for the same repeat-heavy reason.
const _PBP_AI_DICTCTX_MAX_ENTRIES = 500;
const _PBP_AI_DICTCTX_PREFIX = "dictctx2_";
// Summary ownership receipts replaced the unbounded "[AI Summary]" marker:
// every popup save, quick save, Batch item and offline replay that writes an
// AI summary block records one, and a block whose receipt is evicted can no
// longer be replaced or removed in place. One receipt is ~0.5 KB, so 20,000
// cost ~10 MB of IndexedDB and cover years of heavy saving; the read-touch
// keeps the receipts of bookmarks reopened in the popup.
const _PBP_AI_SUMMARY_OWNER_MAX_ENTRIES = 20000;
const _PBP_AI_SUMMARY_OWNER_PREFIX = "summary_owner_";
// Every pool's eviction walks the ts index from its oldest entry and steps
// over the entries of other pools. Receipts outlive everything else, so sorted
// among ordinary entries thousands of them would sit in front of every other
// pool's oldest entry and each dictionary or ordinary-cache eviction would
// step over all of them. A receipt's ts is stored with this base added
// (_pbpAiStoredTs), past every real timestamp: the other pools' walks end
// before the first receipt, and receipts keep their LRU order among
// themselves. Receipts written before this change keep a plain ts; being
// older they are still evicted first, and they move up on their next
// read-touch or rewrite.
const _PBP_AI_SUMMARY_OWNER_TS_BASE = 1e15;
// Ownership holds of saves waiting in the offline queue: one per queued save,
// released when it leaves the queue. A pool of their own, so a large offline
// Batch can neither evict receipts nor be evicted as ordinary cache; the bound
// only limits what an interrupted release could leave behind.
const _PBP_AI_SUMMARY_HOLD_MAX_ENTRIES = 5000;
const _PBP_AI_SUMMARY_HOLD_PREFIX = "summary_hold_";
// Full-text translations: one key per ARTICLE x (lang, model), the priciest
// entries in the store (a whole article's paid output). In the shared
// 200-slot pool a heavy reader's footprint is 5-7 keys per article
// (tr_/trview_/gloss_/ai_cache_tags/ai_cache_summary/ask_/skim_), so 200
// slots covered only ~30-45 articles; reopening an older bookmark meant
// paying for a full retranslation. Deliberately NO TTL, unlike FluentRead
// (24h) / OnlyTranslate (30d): bookmarks are read-later, a translation is
// still worth its cost half a year on; LRU + this bound suffice.
const _PBP_AI_TR_MAX_ENTRIES = 300;
const _PBP_AI_TR_PREFIX = "tr_";
// Video AI-punctuation aggregates (`vpunct_`, md-video.js): one whole
// transcript's paid pass per entry -- the same weight class as `tr_`, so
// it gets its own pool instead of evicting tags/summary/ask/skim out of the
// shared 200 (video retro V2).
const _PBP_AI_VPUNCT_MAX_ENTRIES = 300;
const _PBP_AI_VPUNCT_PREFIX = "vpunct_";
let _pbpAiDbPromise = null;

function _pbpAiOpenDB() {
  if (_pbpAiDbPromise) return _pbpAiDbPromise;
  _pbpAiDbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(_PBP_AI_DB_NAME, _PBP_AI_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(_PBP_AI_STORE)) {
        const store = db.createObjectStore(_PBP_AI_STORE, { keyPath: "key" });
        store.createIndex("ts", "ts", { unique: false });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      // Future schema bump: close on versionchange and drop the cached
      // promise so a long-lived preview/options page doesn't block it.
      db.onversionchange = () => { try { db.close(); } catch (_) { /* swallow-ok: closing already-closed IDB handle on versionchange */ } _pbpAiDbPromise = null; };
      resolve(db);
    };
    req.onblocked = () => console.warn("[ai-cache] open blocked: another context still holds an older connection (onversionchange should have closed it)");
    req.onerror = () => reject(req.error);
  });
  _pbpAiDbPromise.catch(() => { /* swallow-ok: clear cached promise so next call retries IDB open; caller receives rejection */ _pbpAiDbPromise = null; }); // allow retry
  return _pbpAiDbPromise;
}

// Read-touch throttle: bump ts on cache hits at most once per hour per
// entry. Eviction sorts by ts, but ts used to change only on writes -
// "LRU" was really write-recency, so read-hot entries that are never
// rewritten (an ask thread you reopen without asking again) were silently
// evicted by unrelated tr_/skim_ write bursts. No consumer displays
// entry.ts, so touching it is safe.
const _PBP_AI_TOUCH_MIN_AGE = 3600000;

// The ts stored for `key` at time `ts`, and back (see
// _PBP_AI_SUMMARY_OWNER_TS_BASE). Only summary receipts are shifted.
function _pbpAiStoredTs(key, ts) {
  return _pbpAiIsSummaryOwnerKey(key) && typeof ts === "number" ? _PBP_AI_SUMMARY_OWNER_TS_BASE + ts : ts;
}

function _pbpAiEntryTime(key, storedTs) {
  return _pbpAiIsSummaryOwnerKey(key) && storedTs >= _PBP_AI_SUMMARY_OWNER_TS_BASE
    ? storedTs - _PBP_AI_SUMMARY_OWNER_TS_BASE : storedTs;
}

// Fire-and-forget ts bump. Get-then-put inside ONE readwrite transaction:
// putting back the entry the caller already read would race a concurrent
// pbpAiCacheAppend from another tab (the same lost-update window that
// helper exists to close); re-reading inside the transaction keeps the
// freshest result and only refreshes ts.
function _pbpAiTouch(db, key) {
  try {
    const tx = db.transaction(_PBP_AI_STORE, "readwrite");
    const store = tx.objectStore(_PBP_AI_STORE);
    const req = store.get(key);
    req.onsuccess = () => {
      const cur = req.result;
      if (cur) {
        try { store.put({ key: cur.key, result: cur.result, ts: _pbpAiStoredTs(cur.key, Date.now()) }); } catch (_) { /* swallow-ok: advisory LRU timestamp touch may race transaction close */ }
      }
    };
  } catch (_) { /* swallow-ok: advisory LRU read-touch degrades silently when IDB is unavailable */ }
}

async function pbpAiCacheGet(key) {
  try {
    const db = await _pbpAiOpenDB();
    const entry = await new Promise((resolve) => {
      const tx = db.transaction(_PBP_AI_STORE, "readonly");
      const req = tx.objectStore(_PBP_AI_STORE).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => { _pbpAiWarn("read", key, req.error); resolve(null); };
    });
    // ai_cache_ entries (tags/summary, ai.js getAICache) use ts as their
    // GENERATION time for a user-configured fixed TTL - touching them
    // would turn that into a sliding expiry where a frequently-read
    // summary never expires. The check below is a PREFIX EXCLUSION, not an
    // allowlist: every key family except ai_cache_ gets the read-touch,
    // which today includes ask_/tr_/trview_/gloss_/skim_ and dict2_/
    // dictctx2_ -- any new LRU-semantic family benefits automatically
    // without a code change here.
    if (entry && typeof entry.ts === "number"
      && String(key).indexOf("ai_cache_") !== 0
      && Date.now() - _pbpAiEntryTime(key, entry.ts) > _PBP_AI_TOUCH_MIN_AGE) {
      _pbpAiTouch(db, key);
    }
    return entry;
  } catch (e) {
    _pbpAiWarn("read", key, e);
    return null;
  }
}

// A failed cache read, write or delete degrades to a miss or a no-op (a cache
// failure must not break the paid call or the save around it), but the
// swallow still leaves a trace. It logs the POOL, never the key: `dict2_`/
// `dictctx2_` keys embed the looked-up word verbatim and `summary_owner_`
// keys the account name and page URL -- exactly what the leave-a-trace rule
// bars.
function _pbpAiWarn(op, key, error) {
  const errorName = typeof pbpSafeErrorName === "function" ? pbpSafeErrorName(error) : "Error";
  try { console.warn("[pbp-ai-cache] " + op + " failed pool=" + _pbpAiPoolForKey(key) + ":", errorName); } catch (_) { /* swallow-ok: diagnostic logger itself must never throw */ }
  if (typeof pbpRecordDiagError === "function") {
    pbpRecordDiagError({ surface: "ai", op: "ai_cache", code: "idb", errorName });
  }
}

function _pbpAiIsDict2Key(key) {
  return typeof key === "string" && key.startsWith(_PBP_AI_DICT2_PREFIX);
}

function _pbpAiIsDictCtxKey(key) {
  return typeof key === "string" && key.startsWith(_PBP_AI_DICTCTX_PREFIX);
}

function _pbpAiIsSummaryOwnerKey(key) {
  return typeof key === "string" && key.startsWith(_PBP_AI_SUMMARY_OWNER_PREFIX);
}

function _pbpAiIsSummaryHoldKey(key) {
  return typeof key === "string" && key.startsWith(_PBP_AI_SUMMARY_HOLD_PREFIX);
}

function _pbpAiIsProtectedKey(key) {
  return _pbpAiIsSummaryOwnerKey(key) || _pbpAiIsSummaryHoldKey(key);
}

function _pbpAiIsTrKey(key) {
  return typeof key === "string" && key.startsWith(_PBP_AI_TR_PREFIX);
}

function _pbpAiIsVpunctKey(key) {
  return typeof key === "string" && key.startsWith(_PBP_AI_VPUNCT_PREFIX);
}

function _pbpAiPoolForKey(key) {
  if (_pbpAiIsDict2Key(key)) return "dict2";
  if (_pbpAiIsDictCtxKey(key)) return "dictctx";
  if (_pbpAiIsSummaryOwnerKey(key)) return "summary-owner";
  if (_pbpAiIsSummaryHoldKey(key)) return "summary-hold";
  if (_pbpAiIsTrKey(key)) return "tr";
  if (_pbpAiIsVpunctKey(key)) return "vpunct";
  return "other";
}

// Half-open range holding exactly the keys that start with `prefix`. The
// upper bound is "last character + 1", exclusive: `prefix + "\uffff"` reads
// like the same thing but excludes every key whose first character after the
// prefix is U+FFFF, and a term or an article URL is arbitrary page text. Such
// a key would be invisible to both its pool's count and its pool's eviction
// scan -- it would be filed under "other" in the diagnostics and let the pool
// grow past its cap. "last character + 1" is exact for any string prefix and
// assumes nothing about which code points a key may contain; every prefix
// here ends in "_" (U+005F), whose successor "`" is an ordinary BMP
// character.
function _pbpAiPrefixRange(prefix) {
  return IDBKeyRange.bound(
    prefix,
    prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1),
    false, true
  );
}

function _pbpAiDict2Range() {
  return _pbpAiPrefixRange(_PBP_AI_DICT2_PREFIX);
}

// "dictctx2_" sorts ABOVE the exclusive upper bound "dict2`" ('c' > '2' at
// index 4), so the two prefix ranges cannot overlap.
function _pbpAiDictCtxRange() {
  return _pbpAiPrefixRange(_PBP_AI_DICTCTX_PREFIX);
}

function _pbpAiSummaryOwnerRange() {
  return _pbpAiPrefixRange(_PBP_AI_SUMMARY_OWNER_PREFIX);
}

// "summary_hold_" and "summary_owner_" part at index 8 ('h' < 'o'), so the
// two summary ranges cannot overlap.
function _pbpAiSummaryHoldRange() {
  return _pbpAiPrefixRange(_PBP_AI_SUMMARY_HOLD_PREFIX);
}

// "trview_" sorts ABOVE the exclusive upper bound "tr`" ('v' U+0076 > '`'
// U+0060 at index 2), and no other family starts with "tr_", so this range
// holds exactly the tr_ pool.
// Pinned by the "prefix range geometry" test -- an easy invariant to break in
// a rename; keep the test with the code.
function _pbpAiTrRange() {
  return _pbpAiPrefixRange(_PBP_AI_TR_PREFIX);
}

// "vpunct_" shares no prefix with any other family ("v" is unique as a
// leading letter), so the range holds exactly the vpunct_ pool.
function _pbpAiVpunctRange() {
  return _pbpAiPrefixRange(_PBP_AI_VPUNCT_PREFIX);
}

function _pbpAiDeleteOldestInPool(store, overflow, pool) {
  if (overflow <= 0) return;
  const cursorReq = store.index("ts").openCursor(); // ASC by ts (oldest first)
  let deleted = 0;
  cursorReq.onsuccess = () => {
    const cursor = cursorReq.result;
    if (!cursor || deleted >= overflow) return;
    const entryKey = cursor.value && cursor.value.key;
    if (_pbpAiPoolForKey(entryKey) === pool) {
      cursor.delete();
      deleted++;
    }
    if (deleted < overflow) cursor.continue();
  };
}

// Pure arithmetic for the shared pool's overflow: the other pool is whatever
// is NOT in a dedicated pool, so every dedicated pool must be subtracted --
// adding a pool without extending this subtraction silently over-evicts the
// innocent other-pool families (ask/skim/tags/summary). Unit-tested (ZH-6).
function _pbpAiOtherOverflow(totalCount, dict2Count, dictCtxCount, summaryOwnerCount, trCount, vpunctCount, summaryHoldCount) {
  return Math.max(0,
    Math.max(0, totalCount - dict2Count - dictCtxCount - summaryOwnerCount - trCount - (vpunctCount || 0)
      - (summaryHoldCount || 0))
      - _PBP_AI_CACHE_MAX_ENTRIES);
}

function _pbpAiPruneWrittenPool(store, key) {
  const pool = _pbpAiPoolForKey(key);
  if (pool !== "other") {
    const range = pool === "dict2" ? _pbpAiDict2Range()
      : pool === "dictctx" ? _pbpAiDictCtxRange()
      : pool === "tr" ? _pbpAiTrRange()
      : pool === "vpunct" ? _pbpAiVpunctRange()
      : pool === "summary-hold" ? _pbpAiSummaryHoldRange()
      : _pbpAiSummaryOwnerRange();
    const max = pool === "dict2" ? _PBP_AI_DICT2_MAX_ENTRIES
      : pool === "dictctx" ? _PBP_AI_DICTCTX_MAX_ENTRIES
      : pool === "tr" ? _PBP_AI_TR_MAX_ENTRIES
      : pool === "vpunct" ? _PBP_AI_VPUNCT_MAX_ENTRIES
      : pool === "summary-hold" ? _PBP_AI_SUMMARY_HOLD_MAX_ENTRIES
      : _PBP_AI_SUMMARY_OWNER_MAX_ENTRIES;
    const countReq = store.count(range);
    countReq.onsuccess = () => {
      _pbpAiDeleteOldestInPool(store, (countReq.result || 0) - max, pool);
    };
    return;
  }

  let totalCount = 0;
  let dict2Count = 0;
  let dictCtxCount = 0;
  let summaryOwnerCount = 0;
  let trCount = 0;
  let vpunctCount = 0;
  let summaryHoldCount = 0;
  let pending = 7;   // ZH-6: 4 -> 5 with the tr pool, 6 with vpunct, 7 with summary holds; MUST stay equal to the count requests below
  const prune = () => {
    pending--;
    if (pending !== 0) return;
    _pbpAiDeleteOldestInPool(store,
      _pbpAiOtherOverflow(totalCount, dict2Count, dictCtxCount, summaryOwnerCount, trCount, vpunctCount, summaryHoldCount),
      "other");
  };
  const totalReq = store.count();
  totalReq.onsuccess = () => { totalCount = totalReq.result || 0; prune(); };
  const dict2Req = store.count(_pbpAiDict2Range());
  dict2Req.onsuccess = () => { dict2Count = dict2Req.result || 0; prune(); };
  const ctxReq = store.count(_pbpAiDictCtxRange());
  ctxReq.onsuccess = () => { dictCtxCount = ctxReq.result || 0; prune(); };
  const ownerReq = store.count(_pbpAiSummaryOwnerRange());
  ownerReq.onsuccess = () => { summaryOwnerCount = ownerReq.result || 0; prune(); };
  const trReq = store.count(_pbpAiTrRange());
  trReq.onsuccess = () => { trCount = trReq.result || 0; prune(); };
  const vpReq = store.count(_pbpAiVpunctRange());
  vpReq.onsuccess = () => { vpunctCount = vpReq.result || 0; prune(); };
  const holdReq = store.count(_pbpAiSummaryHoldRange());
  holdReq.onsuccess = () => { summaryHoldCount = holdReq.result || 0; prune(); };
}

// One store-scoped readwrite transaction owns the final write, target-pool
// count, and ts-LRU pruning. IndexedDB serializes these transactions across
// connections/tabs, so concurrent writers cannot observe the same overflow
// and delete it repeatedly. Versioned online dictionary records (exact
// `dict2_` prefix) and contextual glosses (`dictctx2_`) each have independent
// 500-entry pools; full-text translations (`tr_`) and video punctuation
// (`vpunct_`) 300 each (ZH-6); `summary_owner_` receipts 20,000 and
// `summary_hold_` offline holds 5,000; every other family shares 200.
// `makeResult` is synchronous; append passes the latest value read inside this
// same transaction, preserving its existing no-lost-update guarantee.
async function _pbpAiWriteAndPrune(key, makeResult, ts, readExisting) {
  try {
    const db = await _pbpAiOpenDB();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(_PBP_AI_STORE, "readwrite");
      const store = tx.objectStore(_PBP_AI_STORE);
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error || new Error("AI cache transaction aborted"));
      tx.onerror = () => {};

      const write = (previous) => {
        let result;
        try { result = makeResult(previous); }
        catch (_) { /* swallow-ok: caller updater threw; abort transaction cleanly */ try { tx.abort(); } catch (_2) { /* swallow-ok: transaction may already be inactive */ } return; }
        const putReq = store.put({ key, result, ts: _pbpAiStoredTs(key, ts) });
        putReq.onsuccess = () => _pbpAiPruneWrittenPool(store, key);
      };

      if (!readExisting) {
        write(undefined);
        return;
      }
      const getReq = store.get(key);
      getReq.onsuccess = () => write(getReq.result ? getReq.result.result : undefined);
    });
    return true;
  } catch (e) {
    _pbpAiWarn("write", key, e);
    return false;
  }
}

// Optional durability receipt; ignored by existing cache consumers. Failures
// still resolve without interrupting the paid work which produced the value.
async function pbpAiCacheSet(key, result, ts) {
  return await _pbpAiWriteAndPrune(key, () => result, ts, false);
}

// Atomic get-then-transform-then-put, in ONE readwrite IDB transaction
// (D2-2). Unlike a separate pbpAiCacheGet()+pbpAiCacheSet() pair, this
// closes the lost-update race two tabs can hit on the same key (IndexedDB
// serializes readwrite transactions on the same store across ALL
// connections/tabs, so the get inside this transaction always sees the
// latest committed value). `transform(prevResult)` runs synchronously
// inside the transaction and returns the new `result` to store - it must
// not await or touch other stores. Used by md-ai-core.js's
// pbpAskHistAppend for ask history; degrades to a no-op on any failure
// (same swallow-all-errors contract as the rest of this file), but reports
// whether the write landed: true on commit, false on any failure. Callers
// that gate state on a durable write (pbpTrCacheSet) must read it.
async function pbpAiCacheAppend(key, transform, ts) {
  return await _pbpAiWriteAndPrune(key, transform, ts == null ? Date.now() : ts, true);
}

async function pbpAiCacheDelete(key) {
  try {
    const db = await _pbpAiOpenDB();
    await /** @type {Promise<void>} */ (new Promise((resolve) => {
      const tx = db.transaction(_PBP_AI_STORE, "readwrite");
      const req = tx.objectStore(_PBP_AI_STORE).delete(key);
      req.onsuccess = () => resolve();
      req.onerror = () => { _pbpAiWarn("delete", key, req.error); resolve(); };
    }));
  } catch (e) {
    _pbpAiWarn("delete", key, e);
  }
}

// Both Storage actions count the UTF-8 key and JSON payload. Receipts and
// offline queue holds share this store but belong to the bookmark save path.
async function _pbpAiScanReclaimable(mode) {
  try {
    const db = await _pbpAiOpenDB();
    const encoder = new TextEncoder();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(_PBP_AI_STORE, mode);
      let count = 0, bytes = 0;
      tx.oncomplete = () => resolve({ count, bytes, failed: false });
      tx.onabort = () => reject(tx.error || new Error("Cache scan aborted"));
      const abort = () => {
        try { tx.abort(); }
        catch (_) { /* swallow-ok: queued requests also receive errors while the transaction is already aborting */ }
      };
      tx.onerror = abort;
      const req = tx.objectStore(_PBP_AI_STORE).openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        try {
          if (!_pbpAiIsProtectedKey(cursor.primaryKey)) {
            let payload = "";
            try { payload = JSON.stringify(cursor.value.result) || ""; }
            catch (_) { /* swallow-ok: a legacy non-JSON payload still contributes its key bytes */ }
            bytes += encoder.encode(String(cursor.primaryKey)).byteLength + encoder.encode(payload).byteLength;
            count++;
            if (mode === "readwrite") cursor.delete();
          }
          cursor.continue();
        } catch (_) {
          // swallow-ok: abort rolls back queued deletions; onabort reports the failure without exposing a key.
          abort();
        }
      };
    });
  } catch (error) {
    // IDB exceptions can quote the offending key in their message.
    console.warn("[ai-cache] reclaimable scan failed:", typeof pbpSafeErrorName === "function" ? pbpSafeErrorName(error) : "Error");
    return { count: 0, bytes: 0, failed: true };
  }
}

function pbpAiCacheMeasureReclaimable() {
  return _pbpAiScanReclaimable("readonly");
}

async function pbpAiCacheClearReclaimable() {
  const { count, bytes, failed } = await _pbpAiScanReclaimable("readwrite");
  return { count, freed: bytes, failed };
}

// Read-only pool-count snapshot for the diagnostics export (options.js).
// One readonly transaction, counting with the SAME range helpers
// _pbpAiPruneWrittenPool already relies on, so this can never drift from the
// real pool boundaries. Returns COUNTS ONLY -- dict2_/dictctx2_ keys embed
// the looked-up word and summary_owner_ embeds the bookmark account and URL, so
// this must never surface a key, only a number. Diagnostics JSON is meant to
// be pasted into a bug report.
async function pbpAiCacheStats() {
  try {
    const db = await _pbpAiOpenDB();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(_PBP_AI_STORE, "readonly");
      const store = tx.objectStore(_PBP_AI_STORE);
      const pools = { dict2: 0, dictctx: 0, "summary-owner": 0, "summary-hold": 0, tr: 0, vpunct: 0, other: 0 };
      let total = 0;
      tx.onabort = () => reject(tx.error || new Error("AI cache stats transaction aborted"));
      const totalReq = store.count();
      totalReq.onsuccess = () => { total = totalReq.result || 0; };
      [
        ["dict2", _pbpAiDict2Range()],
        ["dictctx", _pbpAiDictCtxRange()],
        ["summary-owner", _pbpAiSummaryOwnerRange()],
        ["summary-hold", _pbpAiSummaryHoldRange()],
        ["tr", _pbpAiTrRange()],
        ["vpunct", _pbpAiVpunctRange()],
      ].forEach(([name, range]) => {
        const req = store.count(range);
        req.onsuccess = () => { pools[name] = req.result || 0; };
      });
      tx.oncomplete = () => {
        const named = pools.dict2 + pools.dictctx + pools["summary-owner"] + pools["summary-hold"] + pools.tr + pools.vpunct;
        pools.other = Math.max(0, total - named);
        resolve({ pools, total });
      };
    });
  } catch (e) {
    console.warn("[ai-cache] stats failed:", typeof pbpSafeErrorName === "function" ? pbpSafeErrorName(e) : "Error");
    return null;
  }
}

// ---- Summary ownership receipts ----
// A receipt records which range of a bookmark's notes is the AI summary block
// this extension wrote, so the popup can replace or remove that block in place
// after the AI cache that produced it has expired (quick saves and Batch no
// longer mark the block with an "[AI Summary]" line). The service worker is
// the only writer: popup saves, quick saves, Batch and offline replays hand it
// the block's range, and it records a receipt once notes holding that block
// were delivered (background.js pbpRecordSummaryOwnership). The popup only
// reads. A receipt carries the owner, the page URL (normalized below), a
// SHA-256 of the full notes and the [start, end) range -- never the notes
// text -- and is honoured only while all of them still match the bookmark on
// screen, so an edit made on another client, another account or another page
// fails closed.

// THIRD URL-normalization variant in this codebase - unconditionally drops
// the hash below (no `#/` or `#!` router exception), unlike ai.js
// `_aiCacheUrlNorm` / md-ai-core.js `pbpAiCacheUrlNorm` (both keep hash
// ROUTERS as significant). Used only for the popup's URL-edit guard
// (popup-ai.js `_aiUrlEquivalent`) and the `summary_owner_` keys below -
// never for AI response cache keys. Must NOT be repointed at cache keys, and
// must not be merged with the other two normalizers.
function pbpAiPageUrlNorm(url) {
  let normalized = String(url == null ? "" : url).trim();
  try {
    const parsed = new URL(normalized);
    parsed.hash = "";
    normalized = parsed.href;
  } catch (_) { /* swallow-ok: non-URL input keeps raw string */ }
  try {
    if (typeof stripTrackingParams === "function") {
      normalized = stripTrackingParams(normalized, {}).cleaned || normalized;
    }
  } catch (_) { /* swallow-ok: stripTrackingParams failure keeps unstripped URL */ }
  return normalized;
}

function pbpAiSummaryRangeValid(value, range) {
  return !!range &&
    Number.isInteger(range.start) &&
    Number.isInteger(range.end) &&
    range.start >= 0 &&
    range.end > range.start &&
    range.end <= value.length;
}

function pbpAiSummaryOwnershipKey(account, url) {
  const normalizedUrl = pbpAiPageUrlNorm(url);
  if (!account || !normalizedUrl) return "";
  return _PBP_AI_SUMMARY_OWNER_PREFIX + encodeURIComponent(account) + "_" + normalizedUrl;
}

async function pbpAiSummaryTextHash(value) {
  const bytes = new TextEncoder().encode(String(value));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest),
    (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// A missing or invalid range deletes the receipt: the caller is saying these
// notes carry no block it owns.
async function pbpAiSaveSummaryOwnership(account, url, notes, range) {
  const key = pbpAiSummaryOwnershipKey(account, url);
  if (!key) return false;
  if (typeof notes !== "string" || !pbpAiSummaryRangeValid(notes, range)) {
    await pbpAiCacheDelete(key);
    return false;
  }
  const savedAt = Date.now();
  const receipt = {
    account,
    url: pbpAiPageUrlNorm(url),
    notesHash: await pbpAiSummaryTextHash(notes),
    start: range.start,
    end: range.end,
    savedAt
  };
  return pbpAiCacheSet(key, receipt, savedAt);
}

async function pbpAiLoadSummaryOwnership(account, url, notes) {
  const key = pbpAiSummaryOwnershipKey(account, url);
  if (!key) return null;
  const entry = await pbpAiCacheGet(key);
  const receipt = entry && entry.result;
  const basicValid = receipt &&
    receipt.account === account &&
    receipt.url === pbpAiPageUrlNorm(url) &&
    pbpAiSummaryRangeValid(notes, receipt);
  if (!basicValid) {
    if (entry) await pbpAiCacheDelete(key);
    return null;
  }
  let notesHash;
  try { notesHash = await pbpAiSummaryTextHash(notes); }
  catch (e) {
    // The receipt stays: a failed hash proves no mismatch. Only the platform
    // error is logged, never the account, page or notes.
    console.warn("[pbp-ai-cache] summary receipt hash failed:", typeof pbpSafeErrorName === "function" ? pbpSafeErrorName(e) : "Error");
    return null;
  }
  if (notesHash !== receipt.notesHash) {
    await pbpAiCacheDelete(key);
    return null;
  }
  return { start: receipt.start, end: receipt.end };
}

// A save queued offline has not written its notes yet, so it cannot have a
// receipt. It gets a hold keyed by its queue ID instead, in the summary_hold_
// pool: a hold key never shares a range with a receipt key, and an offline
// Batch never evicts receipts. Replay turns the hold into a receipt only when
// it delivered exactly the held notes for the held owner and page; every other
// outcome releases it.
function _pbpAiSummaryHoldKey(queueId) {
  return typeof queueId === "string" && queueId
    ? _PBP_AI_SUMMARY_HOLD_PREFIX + queueId : "";
}

async function pbpAiHoldSummaryOwnership(queueId, account, url, notes, range) {
  const key = _pbpAiSummaryHoldKey(queueId);
  const normalizedUrl = pbpAiPageUrlNorm(url);
  if (!key || !account || !normalizedUrl || typeof notes !== "string" ||
      !pbpAiSummaryRangeValid(notes, range)) return false;
  const savedAt = Date.now();
  const hold = {
    account,
    url: normalizedUrl,
    notesHash: await pbpAiSummaryTextHash(notes),
    start: range.start,
    end: range.end,
    savedAt
  };
  return pbpAiCacheSet(key, hold, savedAt);
}

// Consumes the hold whatever the outcome; true once its receipt is written.
async function pbpAiClaimSummaryOwnership(queueId, account, url, notes) {
  const key = _pbpAiSummaryHoldKey(queueId);
  if (!key) return false;
  const entry = await pbpAiCacheGet(key);
  await pbpAiCacheDelete(key);
  const hold = entry && entry.result;
  if (!hold || !account || hold.account !== account ||
      hold.url !== pbpAiPageUrlNorm(url) ||
      typeof notes !== "string" || !pbpAiSummaryRangeValid(notes, hold)) return false;
  let notesHash;
  try { notesHash = await pbpAiSummaryTextHash(notes); }
  catch (e) {
    console.warn("[pbp-ai-cache] summary hold hash failed:", typeof pbpSafeErrorName === "function" ? pbpSafeErrorName(e) : "Error");
    return false;
  }
  if (notesHash !== hold.notesHash) return false;
  return pbpAiSaveSummaryOwnership(account, url, notes, { start: hold.start, end: hold.end });
}

async function pbpAiReleaseSummaryOwnership(queueId) {
  const key = _pbpAiSummaryHoldKey(queueId);
  if (key) await pbpAiCacheDelete(key);
}
// ---- End summary ownership receipts ----
