// ============================================================
// Options page — settings export/import (backup file).
// Exposes setupBackup() with storage helpers and optional save-queue hooks.
// Schema-version aware: v2/v3 backups use customOverlayCSS, v1 uses customCSS.
// ============================================================

// Classify a syncSetLarge("savedThemes") failure during import.
// Quota errors mean the data WAS preserved to local (syncSetLarge's fallback),
// so report partial success — not the misleading generic "Invalid file".
// Returns a t() key, or null when the failure is not a quota fallback (the
// caller reports that case as "failed"; it never rethrows).
function importThemesResult(err) {
  if (!err) return "importedReload";
  if (err.pbpFellBackToLocal || /QUOTA|quota/i.test(err.message || "")) return "importPartial";
  return null;
}

const PBP_BACKUP_TARGET_FIELDS = Object.freeze({
  obsidian: Object.freeze({ enabled: "boolean", route: "string", vault: "string", folder: "string" }),
  notion: Object.freeze({ enabled: "boolean", parent: "string" }),
  notebooklm: Object.freeze({ enabled: "boolean" }),
  github: Object.freeze({ enabled: "boolean" }),
  webhook: Object.freeze({ enabled: "boolean" }),
});

// Obligation: this is an exact-value gate over a whole file. Removing a value
// here (or from any other exact key/value set the preflight enforces, such as
// pbpSanitizeBackupVocabulary's record field list) does not merely reject that
// one field -- the preflight is throw-on-first-error, so every historical
// backup carrying the retired value becomes wholly unimportable, settings and
// themes included. Any addition or removal must ship a compatible read path
// for files written by earlier releases.
// @generated:settings-schema start (backup-enums)
const PBP_BACKUP_ENUMS = Object.freeze({
  optTheme: ["auto", "light", "dark"],
  bookmarkService: ["pinboard", "karakeep", "linkding"],
  bgSaveMode: ["merge", "skip", "overwrite"],
  tagSyncMode: ["fresh", "cached", "prewarmed"],
  aiContentSource: ["local", "jina", "deepseek"],
  mdExportImagePolicy: ["keep", "alt", "strip"],
  selectionTrigger: ["icon", "hotkey", "off"],
  dictDefaultView: ["dictionary", "ai-saved", "ai-generate"],
  dictLearnerLevel: ["", "beginner", "intermediate", "advanced"],
  qwenRegion: ["beijing", "singapore", "virginia", "tokyo"],
  arkRegion: ["cn", "intl"],
  opencodeProtocol: ["openai", "anthropic"],
  commandcodeProtocol: ["openai", "anthropic"],
  customProtocol: ["openai", "anthropic"],
  dictTtsVoice: ["browser", "stella", "tide"],
  mdFontFamily: ["sans", "serif"],
  mdLeadingTier: [-1, 0, 1],
});

const PBP_BACKUP_DROP_ON_UNKNOWN_ENUM = new Set([
  "qwenRegion", "arkRegion", "opencodeProtocol", "commandcodeProtocol", "customProtocol",
]);
// @generated:settings-schema end (backup-enums)

// Per-provider preview model overrides: keys must look like provider ids and
// values like model names. Bounded (entry count / value length) because backup
// files are untrusted input and this object round-trips into synced settings.
function pbpSanitizeBackupPreviewModelMap(value) {
  if (!pbpIsPlainRecord(value)) throw pbpBackupValueError("previewAiModelByProvider");
  const out = {};
  const keys = Object.keys(value);
  if (keys.length > 32) throw pbpBackupValueError("previewAiModelByProvider");
  for (const key of keys) {
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(key)) throw pbpBackupValueError("previewAiModelByProvider." + key);
    const model = value[key];
    if (typeof model !== "string" || model.length > 200) {
      throw pbpBackupValueError("previewAiModelByProvider." + key);
    }
    out[key] = model;
  }
  return out;
}

function pbpSanitizeBackupUrlClean(value) {
  if (!pbpIsPlainRecord(value)) throw pbpBackupValueError("urlClean");
  const out = {};
  ["enabled", "onPopupOpen", "onPaste", "aggressiveMode"].forEach((key) => {
    if (typeof value[key] !== "boolean") throw pbpBackupValueError("urlClean." + key);
    out[key] = value[key];
  });
  ["customParams", "excludeParams"].forEach((key) => {
    if (!Array.isArray(value[key]) || value[key].some((item) => typeof item !== "string")) {
      throw pbpBackupValueError("urlClean." + key);
    }
    out[key] = value[key].slice();
  });
  return out;
}

function pbpSanitizeBackupExportTargets(value) {
  if (!pbpIsPlainRecord(value)) throw pbpBackupValueError("exportTargets");
  const out = {};
  for (const [targetId, fields] of Object.entries(PBP_BACKUP_TARGET_FIELDS)) {
    if (!Object.prototype.hasOwnProperty.call(value, targetId)) continue;
    const cfg = value[targetId];
    if (!pbpIsPlainRecord(cfg)) throw pbpBackupValueError("exportTargets." + targetId);
    const cleaned = {};
    for (const [key, expectedType] of Object.entries(fields)) {
      if (!Object.prototype.hasOwnProperty.call(cfg, key)) continue;
      if (typeof cfg[key] !== expectedType) throw pbpBackupValueError(`exportTargets.${targetId}.${key}`);
      cleaned[key] = cfg[key];
    }
    if (targetId === "obsidian" && Object.prototype.hasOwnProperty.call(cleaned, "route") &&
        !["new", "append", "daily"].includes(cleaned.route)) {
      throw pbpBackupValueError("exportTargets.obsidian.route");
    }
    out[targetId] = cleaned;
  }
  return out;
}

// The synced custom-provider list, through the one sanitizer every reader
// uses. Any malformed entry drops the whole key (and only that key): half a
// list would strand key slots, and throwing would let one bad synced value
// stop this device from ever exporting a backup again (the export runs the
// same preflight). The warning names the field, never its value.
function pbpSanitizeBackupAiCustomProviders(value) {
  const list = pbpSanitizeAiCustomProviders(value);
  if (list) return list;
  console.warn("[backup] dropped invalid field:", "aiCustomProviders");
  return undefined;
}

// One sanitizer per SETTINGS_DEFAULTS key whose default is an object, an
// array or null; a key missing here never reaches storage from a file (see
// pbpSanitizeBackupSettings). Each returns the cleaned value, undefined to
// drop only that key, or throws pbpBackupValueError to reject the file.
const PBP_BACKUP_OBJECT_SANITIZERS = Object.freeze({
  exportTargets: pbpSanitizeBackupExportTargets,
  urlClean: pbpSanitizeBackupUrlClean,
  previewAiModelByProvider: pbpSanitizeBackupPreviewModelMap,
  aiCustomProviders: pbpSanitizeBackupAiCustomProviders,
});

// Credentials travel on their own path, NOT through exportableKeys: that
// whitelist stays credential-free so the ordinary settings sanitize can never
// be widened by accident. Returns null when the backup carries none, so the
// import UI can tell "no credential section" from "an empty one".
function pbpSanitizeBackupSecrets(data) {
  const keys = /** @type {Record<string, string>} */ ({});
  for (const key of API_KEY_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(data, key)) continue;
    if (typeof data[key] !== "string") throw pbpBackupValueError(key);
    if (data[key] !== "") keys[key] = data[key];
  }
  const targets = /** @type {Record<string, Record<string, string>>} */ ({});
  if (Object.prototype.hasOwnProperty.call(data, "exportTargets") && pbpIsPlainRecord(data.exportTargets)) {
    for (const [targetId, cfg] of Object.entries(data.exportTargets)) {
      if (!pbpIsPlainRecord(cfg)) continue;
      const cleaned = /** @type {Record<string, string>} */ ({});
      for (const key of pbpExportTargetSecretKeys(targetId)) {
        if (!Object.prototype.hasOwnProperty.call(cfg, key)) continue;
        if (typeof cfg[key] !== "string") throw pbpBackupValueError(`exportTargets.${targetId}.${key}`);
        if (cfg[key] !== "") cleaned[key] = cfg[key];
      }
      if (Object.keys(cleaned).length) targets[targetId] = cleaned;
    }
  }
  if (!Object.keys(keys).length && !Object.keys(targets).length) return null;
  return { keys, exportTargets: targets };
}

// dropped (optional) collects the keys skipped as invalid without rejecting
// the file, so the import preview can name them.
function pbpSanitizeBackupSettings(data, exportableKeys, dropped) {
  const safe = /** @type {Record<string, any>} */ ({});
  const drop = (key) => { if (Array.isArray(dropped)) dropped.push(key); };
  for (const key of exportableKeys) {
    if (!Object.prototype.hasOwnProperty.call(data, key)) continue;
    const value = data[key];
    if (key === "personalLibraryAccount") continue;
    const expected = SETTINGS_DEFAULTS[key];
    if (Object.prototype.hasOwnProperty.call(PBP_BACKUP_OBJECT_SANITIZERS, key)) {
      const cleaned = PBP_BACKUP_OBJECT_SANITIZERS[key](value);
      if (cleaned !== undefined) safe[key] = cleaned;
      else drop(key);
      continue;
    }
    // Fail closed: an object-shaped setting nobody wrote a sanitizer for
    // would otherwise reach (synced) storage exactly as the file spelled it.
    if (expected === null || typeof expected === "object") {
      console.warn("[backup] dropped field without a sanitizer:", key);
      drop(key);
      continue;
    }
    if (typeof expected === "boolean" && typeof value !== "boolean") throw pbpBackupValueError(key);
    if (typeof expected === "string" && typeof value !== "string") throw pbpBackupValueError(key);
    if (typeof expected === "number" && (typeof value !== "number" || !Number.isFinite(value))) {
      throw pbpBackupValueError(key);
    }
    if (PBP_BACKUP_ENUMS[key] && !PBP_BACKUP_ENUMS[key].includes(value)) {
      // Settings keeps an out-of-table provider region/format as stored (R7),
      // so the user's own export carries it. Drop only that key; rejecting it
      // would make the file fail its own preflight (and export impossible).
      if (PBP_BACKUP_DROP_ON_UNKNOWN_ENUM.has(key)) {
        console.warn("[backup] dropped unknown value:", key);
        drop(key);
        continue;
      }
      throw pbpBackupValueError(key);
    }
    // Settings saves what the user typed and the resolver fails it closed, so
    // a malformed workspace ID can sit in the user's own export. Drop only
    // that key: rejecting it would make the file fail its own preflight.
    if (key === "qwenWorkspaceId" && value !== "" && !pbpAiWorkspaceIdOk(value)) { drop(key); continue; }
    // Same reasoning, same predicate as the Settings form (R3).
    if (key === "customDisplayName" && value !== "" && !pbpAiCustomNameOk(value)) {
      console.warn("[backup] dropped invalid field:", key);
      drop(key);
      continue;
    }
    if (key === "dictLearnerNativeLanguage" && (value.length > 80 || /[\p{Cc}\p{Cf}]/u.test(value))) throw pbpBackupValueError(key);
    if (key === "popupWidth" && (value < 420 || value > 720)) throw pbpBackupValueError(key);
    if (key === "aiCacheDuration" && (value < 0 || value > 10080)) throw pbpBackupValueError(key);
    safe[key] = value;
  }
  // Old backups express the default view with only the boolean. Restore that
  // intent even if this device has already saved the replacement preference.
  if (exportableKeys.includes("dictDefaultView") && !("dictDefaultView" in safe) && typeof safe.dictAiAutoGenerate === "boolean") {
    safe.dictDefaultView = pbpDictDefaultView(safe);
  }
  return safe;
}

function pbpPreflightBackupPayload(data, exportableKeys) {
  const library = pbpPreflightBackupLibrary(data);
  const { schemaVersion } = library;
  const droppedKeys = [];
  const safeData = pbpSanitizeBackupSettings(data, exportableKeys, droppedKeys);
  let customCSS;
  let customOverlayCSS;
  // Type checks only — no size gate. An oversize overlay from a legacy backup
  // is preserved through saveOverlayWithFallback's local-fallback path; a
  // rejection here would make the whole otherwise-valid backup unimportable.
  if (schemaVersion === 1 && Object.prototype.hasOwnProperty.call(data, "customCSS")) {
    if (typeof data.customCSS !== "string") throw pbpBackupValueError("customCSS");
    customCSS = data.customCSS;
  }
  if (schemaVersion >= 2 && Object.prototype.hasOwnProperty.call(data, "customOverlayCSS")) {
    if (typeof data.customOverlayCSS !== "string") throw pbpBackupValueError("customOverlayCSS");
    customOverlayCSS = data.customOverlayCSS;
  }
  const importedThemes = Object.prototype.hasOwnProperty.call(data, "savedThemes")
    ? pbpSanitizeBackupThemes(data.savedThemes)
    : undefined;
  const secretData = pbpSanitizeBackupSecrets(data);
  return {
    ...library,
    safeData,
    droppedKeys,
    secretData,
    secretCount: pbpCountBackupSecrets(data),
    customCSS,
    customOverlayCSS,
    importedThemes,
  };
}

// Human labels for settings keys the preview names as dropped. Unmapped keys
// fall through to pbpLargeFallbackFieldLabel, which returns the key itself.
const PBP_BACKUP_DROPPED_LABELS = Object.freeze({
  aiCustomProviders: "backupFieldCustomProviders",
  customDisplayName: "backupFieldCustomName",
  qwenWorkspaceId: "backupFieldModelStudioWorkspace",
  qwenRegion: "backupFieldProviderChoice",
  arkRegion: "backupFieldProviderChoice",
  opencodeProtocol: "backupFieldProviderChoice",
  commandcodeProtocol: "backupFieldProviderChoice",
  customProtocol: "backupFieldProviderChoice",
});

// A restored bookmarkService is the chosen service, not a switch: this device
// moves to it only when it is connected here (shared.js
// PBP_BOOKMARK_ACTIVE_KEY). The case the preview and the result name: the
// backup chooses a service this device is not connected to and does not use
// now. `state` is pbpReadBookmarkServiceState(); null when unknown.
function pbpBackupBookmarkServicePlan(safeData, state) {
  const wanted = safeData && Object.prototype.hasOwnProperty.call(safeData, "bookmarkService")
    ? pbpBookmarkServiceId({bookmarkService:safeData.bookmarkService}) : "";
  if (!wanted || !state || wanted === state.active || state.ready?.[wanted]) return null;
  return {wanted, active:state.active};
}

// Whether the backup's own credentials would connect `wanted` on this
// device once restored, by the same rule the switch uses
// (pbpBookmarkServiceReadyHere): a self-hosted address this device already
// holds the host permission for, or a Pinboard token already tested here.
async function pbpBackupCredentialsConnect(prepared, wanted) {
  const restored = prepared?.secretData?.keys?.[wanted + "Token"];
  if (!restored) return false;
  const current = await pbpReadSettingsWithSecrets(
    Object.fromEntries(PBP_BOOKMARK_SETTING_KEYS.map((key) => [key, SETTINGS_DEFAULTS[key]])));
  const url = prepared.safeData?.[wanted + "Url"];
  const merged = {...current, ...(url === undefined ? {} : {[wanted + "Url"]: url}), [wanted + "Token"]: restored};
  const local = await chrome.storage.local.get(PBP_PINBOARD_VERIFIED_KEY);
  return pbpBookmarkServiceReadyHere(merged, wanted, local && local[PBP_PINBOARD_VERIFIED_KEY]);
}

const PBP_BACKUP_SECTION_IDS = Object.freeze({
  settings: "settings", themes: "themes", highlights: "highlights", vocabulary: "vocabulary",
  askArchive: "ask", dictArchive: "dict", secrets: "secrets",
});

function pbpBackupImportResultKey(result) {
  const statuses = Object.keys(PBP_BACKUP_SECTION_IDS).map((key) => result && result[key]);
  if (statuses.some((status) => status === "failed" || status === "local-only")) {
    return "backupImportPartialResult";
  }
  return statuses.some((status) => status === "applied")
    ? "backupImportComplete"
    : "backupImportNothing";
}

// This page is the THIRD resident writer of a pbp_hl_<page> record: the
// reader (md-highlight.js) rewrites it from its own tab, library.html deletes
// from it, and chrome.storage has no compare-and-swap. Restoring a backup is
// a read-modify-write like the other two -- it re-reads the record to keep
// the items belonging to OTHER accounts (pbpMergeHighlightBackupRecord) --
// and it can also land in the middle of somebody else's: a reader tab reads
// X, this import writes Y, the reader writes back X+A and Y is gone.
// Web Locks are origin-scoped, so every extension page and the MV3 worker queue
// on one name. That name is the contract with md-highlight.js's _pbpHlLockName
// and library-notes.js's _pbpNotesRecordLockName -- "pbp-hl:" + the storage key
// -- and all three resident copies must keep producing the same string or the
// mutual exclusion silently stops existing. notes-sync.js uses the same prefix for remote merges and durable queue updates.
// Duplicated rather than hoisted into shared.js for the same reason those
// two are: isolated script contexts, and the shared thing is the string,
// not the function.
const PBP_BACKUP_HL_RECORD_LOCK_PREFIX = "pbp-hl:";
function pbpBackupHighlightLockName(key) { return PBP_BACKUP_HL_RECORD_LOCK_PREFIX + key; }

let pbpBackupHighlightLockWarned = false;

// Degrades to a bare call where Web Locks are missing (direct-open test pages,
// insecure contexts): the import still lands, exactly as it did before the lock
// existed. Says so once -- dropping to a weaker guarantee in silence is the
// swallowed degradation the repo's leave-a-trace rule exists for.
function pbpBackupHighlightWithRecordLock(key, work) {
  const locks = typeof navigator !== "undefined" && navigator.locks;
  if (locks && typeof locks.request === "function") return locks.request(pbpBackupHighlightLockName(key), work);
  if (!pbpBackupHighlightLockWarned) {
    pbpBackupHighlightLockWarned = true;
    console.warn("[backup] Web Locks unavailable: highlight import is not serialised against the reader");
  }
  return Promise.resolve().then(work);
}

// One lock per record, taken and released around that record's own set --
// never one lock over the whole batch, and never one global name: restoring 50
// pages must not make page 2 wait on page 1's reader tab, and a reader
// highlighting page B must not wait on this import writing page A. The price is
// one storage trip per record instead of one for all of them, which is the
// cheap half of the trade (storage.local has no write-rate quota; a lost
// highlight has no undo).
//
// Only per-record keys need the lock. pbp_hl_last_color is a scalar nobody
// read-modify-writes, and anything else that reaches here is not a highlight
// record -- those go out in a single unlocked trip so they cost nothing.
// Failures still propagate to the caller, which reports the section failed.
//
// ownerScope is decided once, before the first record; from there each record
// costs its own lock and its own storage round trip, so a fifty-page restore
// can span a change of personal library owner in another tab. verifyOwner
// must re-read the owner and throw on a mismatch. Otherwise later records
// could be assigned to the old library or filtered against the wrong owner.
// Vocabulary imports do the same check before and after every batch.
// addMissing (restoring a restore point): pbpAddMissingHighlightBackupRecord
// instead of the per-article replace, and a record with nothing missing is
// not written at all.
async function pbpBackupWriteHighlights(cleaned, ownerScope, verifyOwner, { addMissing = false } = {}) {
  const records = [];
  const rest = {};
  for (const [key, value] of Object.entries(cleaned || {})) {
    if (pbpIsHighlightBackupKey(key) && key !== "pbp_hl_last_color") records.push([key, value]);
    else rest[key] = value;
  }
  if (Object.keys(rest).length) await chrome.storage.local.set(rest);
  // One article that cannot be written (a corrupt stored record, a write the
  // notes store refuses) no longer stops the rest: the loop goes on and the
  // section reports failed at the end. An account switch still aborts at
  // once, as it always did: the scope decided above is stale for every later
  // article, so continuing would write into the wrong library.
  let failed = 0;
  for (const [key, value] of records) {
    await verifyOwner();
    // Read and write inside the same lock: the merge is only sound against the
    // record as it stands at write time.
    try { await pbpBackupHighlightWithRecordLock(key, async () => {
      // The lock and the storage read can both wait long enough for an account
      // switch. Re-check each boundary before committing this owner's merge.
      await verifyOwner();
      const stored = await chrome.storage.local.get(key);
      await verifyOwner();
      const existing = /** @type {Record<string, any> | undefined} */ (stored[key]);
      const record = addMissing
        ? pbpAddMissingHighlightBackupRecord(existing, value, ownerScope)
        : pbpMergeHighlightBackupRecord(existing, value, ownerScope);
      if (!record) return;
      if (!addMissing && existing && typeof pbpBuildHighlightBackup === "function") {
        const syncedEvents = existing.notesSync?.owners?.[ownerScope]?.events;
        const enrolled = !ownerScope.startsWith("acct_") ||
          (Array.isArray(existing.items) && existing.items
            .filter((it) => !it?.owner || it.owner === ownerScope)
            .every((it) => it?.id && syncedEvents && Object.prototype.hasOwnProperty.call(syncedEvents, it.id) && !syncedEvents[it.id]?.deleted));
        const prevSnap = pbpBuildHighlightBackup({ [key]: existing }, ownerScope);
        const nextSnap = pbpBuildHighlightBackup({ [key]: record }, ownerScope);
        if (enrolled && JSON.stringify(prevSnap) === JSON.stringify(nextSnap)) return;
      }
      if (typeof pbpNotesWriteRecord === "function") {
        await pbpNotesWriteRecord(key,record,ownerScope,{locked:true,addMissing,getCurrentOwner:async()=>{
          await verifyOwner(); return ownerScope;
        }});
      } else await chrome.storage.local.set({ [key]: record });
    }); } catch (error) {
      await verifyOwner();
      if (error?.code === "account_changed") throw error;
      // Name and message only, never highlight text or the page.
      console.warn("[backup] highlight record failed:", error?.name, error?.message);
      failed++;
    }
  }
  await verifyOwner();
  if (failed) throw new Error("highlight records failed: " + failed);
}

// No DB is created by this probe. Any existing reading record or active Drive
// connection prevents adoption; restored data must never hide a populated library.
async function pbpBackupPersonalLibraryEmpty() {
  const local = await chrome.storage.local.get(null);
  if (local.vocabDriveConnected || Object.entries(local).some(([key, row]) => {
    if (!key.startsWith("pbp_hl_") || key === "pbp_hl_last_color") return false;
    const record = /** @type {{ items?: any[], notesSync?: { owners?: Record<string, { events?: Record<string, unknown> }> } } | null | undefined} */ (row);
    if (Array.isArray(record?.items) && record.items.length > 0) return true;
    const owners = record?.notesSync?.owners;
    return !!owners && typeof owners === "object" && Object.values(owners).some(
      (st) => !!st?.events && typeof st.events === "object" && Object.keys(st.events).length > 0
    );
  })) return false;
  if (typeof indexedDB.databases !== "function") return false;
  const databases = await indexedDB.databases();
  const probes = /** @type {Array<[string, string, IDBKeyRange | undefined]>} */ ([
    ["pbp-vocab", "words", undefined],
    ["pbp-vocab", "sync", IDBKeyRange.bound("record:", "record:\uffff")],
    ["pbp-restore-points", "meta", undefined],
    ["pbp-dict-archive", "records", undefined],
    ["pbp-ask-archive", "records", undefined],
  ]);
  for (const [name, store, range] of probes) {
    if (!databases.some((db) => db.name === name)) continue;
    const empty = await new Promise((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onupgradeneeded = () => request.transaction?.abort();
      request.onerror = () => reject(new Error("library_probe"));
      request.onblocked = () => reject(new Error("library_probe_blocked"));
      request.onsuccess = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(store)) { db.close(); resolve(false); return; }
        const transaction = db.transaction(store, "readonly");
        const count = range ? transaction.objectStore(store).count(range) : transaction.objectStore(store).count();
        transaction.oncomplete = () => { db.close(); resolve(count.result === 0); };
        transaction.onabort = () => { db.close(); reject(new Error("library_probe")); };
      };
    });
    if (!empty) return false;
  }
  return true;
}

function _pbpBackupAdoptionTarget(prepared, selected) {
  const owners = [];
  if (selected?.vocabulary && prepared.vocabulary) owners.push(pbpCanonicalBackupOwner(prepared.vocabulary.owner));
  if (selected?.highlights && prepared.highlights && prepared.highlightsOwner) owners.push(pbpCanonicalBackupOwner(prepared.highlightsOwner));
  for (const key of ["askArchive", "dictArchive"]) {
    if (selected?.[key] === true && prepared[key]) owners.push(pbpCanonicalBackupOwner(prepared[key].owner));
  }
  const target = owners[0];
  if (!target || !pbpIsValidPersonalLibraryOwner(target) || owners.some((owner) => owner !== target)) return "";
  return target;
}

// Preview is read-only. Applying explicitly selected library sections may
// adopt their owner only on an empty, unconnected fresh personal library.
async function pbpBackupLibraryIdentity(prepared, selected, {
  apply = false,
  readOwner = async () => {
    const s = await pbpReadSettingsWithSecrets({personalLibraryAccount:"",pinboardToken:""});
    return s.personalLibraryAccount || pbpPinboardAccountFromToken(s.pinboardToken) || "personal:default";
  },
  isEmpty = pbpBackupPersonalLibraryEmpty,
  persist = persistSettings,
} = {}) {
  const hasOtherData = Boolean((selected?.vocabulary && prepared.vocabulary) ||
    (selected?.highlights && prepared.highlights && prepared.highlightsOwner));
  const archives = ["askArchive", "dictArchive"].filter((key) => selected?.[key] === true && prepared[key]);
  const target = _pbpBackupAdoptionTarget(prepared, selected);
  if (!target) return "";
  const run = async () => {
    if (target === "personal:default" || await readOwner() !== "personal:default") return "";
    if (apply && !hasOtherData) {
      // At least one importable section must justify changing identity. A bad
      // hash in its sibling is reported independently by that section's import.
      let verified = false;
      for (const key of archives) {
        try {
          if (key === "askArchive") await _pbpAskArchiveVerifyBackupEvents(prepared[key].records);
          else await _pbpDictArchiveVerifyBackupEvents(prepared[key].records);
          verified = true;
          break;
        } catch (error) {
          if (error?.code !== "invalid_response") throw error;
          console.warn("[backup] archive integrity check failed:", key, error.code);
        }
      }
      if (!verified) return "";
    }
    if (!await isEmpty() || await readOwner() !== "personal:default") return "";
    if (apply && !(await persist({personalLibraryAccount:target}))?.ok) throw new Error("personal_library_storage");
    return target;
  };
  return typeof globalThis.navigator?.locks?.request === "function"
    ? navigator.locks.request("pbp-personal-library", run)
    : run();
}

// A list entry's key slot is never replaced by a key that cannot work. The
// backup value is kept out of the batch ONLY when this device's slot already
// holds an envelope that opens for the local entry owning it and the backup
// envelope does not open for that same entry -- a working key is never swapped
// for an unusable one. Every other case writes the backup value: an empty slot
// or an entry not imported yet is fine, because the envelope binding keeps an
// unmatched key inert until a matching entry arrives (so "credentials only",
// then "settings only" works). The exception is a list the settings section
// just dropped as invalid (listDropped): its slots have no legitimate owner on
// this device, so only slots that open for a local entry may land.
// Deletes those fields from batch and returns the names of the ones whose
// local slot still opens for its local entry -- the keys this import KEPT. An
// orphan slot of a dropped list is deleted too but is not a kept key, so it
// is not returned. The first entry's plain customApiKey has no envelope and
// is not this function's business.
async function pbpBackupDropUnboundCustomKeys(batch, listDropped) {
  const fields = PBP_AI_CUSTOM_SLOTS.map((slot) => pbpAiCustomKeyField(slot))
    .filter((field) => Object.prototype.hasOwnProperty.call(batch, field));
  if (!fields.length) return [];
  const current = await pbpReadSettingsWithSecrets({ aiCustomProviders: [], ...Object.fromEntries(fields.map((field) => [field, ""])) });
  const entries = pbpSanitizeAiCustomProviders(current.aiCustomProviders) || [];
  const kept = [];
  const skipped = fields.filter((field) => {
    const entry = entries.find((item) => pbpAiCustomKeyField(item.slot) === field);
    const backupOpens = !!entry && !!pbpAiCustomKeyOpen({ [field]: batch[field] }, entry);
    const localOpens = !!entry && !!pbpAiCustomKeyOpen({ [field]: current[field] }, entry);
    const skip = listDropped ? !backupOpens : (!!entry && !backupOpens && localOpens);
    if (skip && localOpens) kept.push(field);
    return skip;
  });
  skipped.forEach((field) => { delete batch[field]; });
  if (kept.length) console.warn("[backup] kept working local credentials over unusable ones:", kept.join(","));
  if (skipped.length > kept.length) console.warn("[backup] dropped custom key slots with no local entry:", skipped.filter((field) => !kept.includes(field)).join(","));
  return kept;
}

// Applies the selected sections of one already-preflighted backup. Each
// section reports its own outcome so a later failure cannot hide earlier
// committed writes.
/**
 * @param {unknown} data
 * @param {{
 *   exportableKeys: readonly string[],
 *   saveOverlayWithFallback?: (css: string) => Promise<{ fellBackToLocal?: boolean } | void>,
 *   loadThemes?: () => Promise<any>,
 *   sections?: Record<string, boolean>,
 *   readCurrentOwner?: () => Promise<string>,
 *   importVocabulary?: (scope: string, batch: any[], limit: number, opts?: { onlyMissing?: boolean }) => Promise<{ ok?: boolean, processed?: number, written?: number }>,
 *   onVocabularyProgress?: (done: number, total: number) => void,
 *   takeRestorePoint?: (reason: string) => Promise<{ id?: string } | null>,
 *   restorePoint?: boolean,
 *   expectedOwner?: string,
 *   expectedAdoptOwner?: string
 * }} options
 */
async function pbpApplyBackupPayload(data, {
  exportableKeys,
  saveOverlayWithFallback,
  loadThemes,
  sections,
  readCurrentOwner,
  importVocabulary,
  onVocabularyProgress,
  takeRestorePoint,
  restorePoint = false,
  expectedOwner,
  expectedAdoptOwner,
}) {
  const prepared = pbpPreflightBackupPayload(data, exportableKeys);
  const { schemaVersion, safeData, customCSS, customOverlayCSS, importedThemes } = prepared;
  // Every other section defaults on; credentials default OFF. A backup file is
  // untrusted input, and any file can carry credential fields whether or not it
  // was exported with them — restoring those over the working keys on this
  // device has to be asked for, never inherited from "apply everything".
  const selected = Object.assign({
    settings: true,
    themes: true,
    highlights: true,
    vocabulary: true,
    askArchive: true,
    dictArchive: true,
  }, sections || {}, { secrets: (sections || {}).secrets === true });
  // A restore point (restore-points.js) only ever restores the two library
  // sections, whatever the payload claims to carry. `restorePoint` is set by
  // the caller that read the payload with pbpRestorePointRead; a file that
  // labels itself "restore-point" is an ordinary import.
  const fromRestorePoint = restorePoint === true;
  if (fromRestorePoint) Object.assign(selected, { settings: false, themes: false, secrets: false, askArchive: false, dictArchive: false });
  /** @type {{ settings: string, themes: string, highlights: string, vocabulary: string, askArchive: string, dictArchive: string, archiveCounts: Record<string, { written: number, skippedExisting: number, skippedDeleted?: number }>, secrets: string, secretsSkipped: number, vocabularyApplied: number, vocabularyProcessed: number, fromRestorePoint: boolean, restorePointId?: string, bookmarkServiceKept?: { wanted: string, active: string }, libraryAdopted?: boolean, highlightsSkipped?: boolean, statusKey?: string }} */
  const result = {
    settings: "skipped",
    themes: "skipped",
    highlights: "skipped",
    vocabulary: "skipped",
    askArchive: "skipped",
    dictArchive: "skipped",
    archiveCounts: {},
    secrets: "skipped",
    secretsSkipped: 0,
    vocabularyApplied: 0,
    vocabularyProcessed: 0,
    fromRestorePoint,
    libraryAdopted: false,
  };
  const getOwner = readCurrentOwner || (async () => {
    return pbpPersonalLibraryAccount({initialize:false});
  });

  const hasPreviewBinding = expectedOwner !== undefined;
  const previewAdopts = hasPreviewBinding && typeof expectedAdoptOwner === "string" && expectedAdoptOwner !== "";
  const pinnedLibraryOwner = hasPreviewBinding ? (previewAdopts ? expectedAdoptOwner : expectedOwner) : "";
  let libraryOwnerBlocked = false;
  if (hasPreviewBinding) {
    let initialOwner = "";
    try { initialOwner = pbpCanonicalBackupOwner(await getOwner()); }
    catch (error) { console.warn("[backup] pre-apply owner read failed:", error?.name, error?.message); }
    if (!expectedOwner || initialOwner !== expectedOwner) libraryOwnerBlocked = true;
  }

  // An import keeps a restore point of the library as it is now, before the
  // first write of any section, whenever it can change highlights or
  // vocabulary. Bounded and never throws (pbpRestorePointCreateBounded); a
  // failed point does not stop the import. Restoring from a point takes none:
  // it only adds back what is missing, so a point could not undo it and would
  // only use up one of the kept slots (2026-11-10 ruling). Adoption-bound
  // imports target an empty personal:default library and skip taking a point.
  if (!fromRestorePoint && !libraryOwnerBlocked && !previewAdopts &&
      ((selected.highlights && prepared.highlights !== undefined) || (selected.vocabulary && prepared.vocabulary))) {
    let point = null;
    if (takeRestorePoint) {
      point = await takeRestorePoint("import");
    } else if (typeof pbpRestorePointCreateBounded === "function") {
      point = await pbpRestorePointCreateBounded("import", undefined, hasPreviewBinding ? { expectedOwner } : undefined);
    }
    result.restorePointId = point?.id || "";
  }

  const hasSettings = Object.keys(safeData).length ||
    customCSS !== undefined || customOverlayCSS !== undefined;
  // Applied after the credentials below, which may be what connects it.
  const wantedService = Object.prototype.hasOwnProperty.call(safeData, "bookmarkService")
    ? safeData.bookmarkService : undefined;
  delete safeData.bookmarkService;
  if (selected.settings && hasSettings) {
    try {
      const requireOverlayWriter = () => {
        if (typeof saveOverlayWithFallback !== "function") throw new Error("overlay writer unavailable");
        return saveOverlayWithFallback;
      };
      // Both v2 explicit customOverlayCSS and every v1 settings restore (which
      // normalizes customCSS onto the overlay and clears any prior overlay when
      // customCSS was absent) require the overlay writer before mutating settings.
      if (schemaVersion < 2 || customOverlayCSS !== undefined) requireOverlayWriter();
      // A v1 restore needs the preset registry before its first write.
      if (schemaVersion < 2 && loadThemes) await loadThemes();
      const importRes = await persistSettings(safeData, {
        mergeExportTargets: Boolean(safeData.exportTargets),
      });
      if (!importRes.ok) throw importRes.error || new Error("settings import failed");
      let localOnly = !!importRes.fellBackToLocal;
      if (schemaVersion >= 2) {
        if (customOverlayCSS !== undefined) {
          const overlayRes = await requireOverlayWriter()(customOverlayCSS);
          localOnly = localOnly || !!(overlayRes && overlayRes.fellBackToLocal);
        }
      } else {
        const themes = typeof PINBOARD_THEMES === "object" && PINBOARD_THEMES ? PINBOARD_THEMES : {};
        const adaptiveMap = typeof ADAPTIVE_THEME_MAP === "object" && ADAPTIVE_THEME_MAP ? ADAPTIVE_THEME_MAP : {};
        const oldKey = safeData.themePresetKey || "";
        let resolvedKey = oldKey;
        if (!resolvedKey && customCSS) {
          for (const [key, theme] of Object.entries(themes)) {
            if (theme.css.trim() === customCSS.trim()) { resolvedKey = key; break; }
          }
          if (resolvedKey) {
            for (const [parent, [light, dark]] of Object.entries(adaptiveMap)) {
              if (resolvedKey === light || resolvedKey === dark) { resolvedKey = parent; break; }
            }
          }
        }
        let newOverlay = "";
        if (customCSS) {
          const preset = resolvedKey ? themes[resolvedKey] : null;
          const variants = adaptiveMap[resolvedKey] || [];
          const allowed = [preset ? preset.css : "", ...variants.map((key) => themes[key]?.css || "")];
          newOverlay = allowed.some((css) => css && css.trim() === customCSS.trim()) ? "" : customCSS;
        }
        await (await getSettingsStorage()).set({ themePresetKey: resolvedKey || "" });
        const overlayRes = await requireOverlayWriter()(newOverlay);
        localOnly = localOnly || !!(overlayRes && overlayRes.fellBackToLocal);
      }
      result.settings = localOnly ? "local-only" : "applied";
    } catch (error) {
      console.warn("[backup] settings import failed:", error && error.name, error && error.message);
      result.settings = "failed";
    }
  }

  // Runs AFTER settings: the settings branch rebuilds exportTargets from the
  // credential-free copy, so writing tokens before it would just be overwritten
  // by that merge. persistSettings routes API_KEY_FIELDS to local storage on
  // its own, so this needs no area handling of its own.
  if (selected.secrets && prepared.secretData) {
    try {
      const batch = /** @type {Record<string, any>} */ (Object.assign({}, prepared.secretData.keys));
      const keptLocal = await pbpBackupDropUnboundCustomKeys(batch,
        selected.settings === true && (prepared.droppedKeys || []).includes("aiCustomProviders"));
      result.secretsSkipped = keptLocal.length;
      const targetIds = Object.keys(prepared.secretData.exportTargets);
      if (targetIds.length) {
        batch.exportTargets = prepared.secretData.exportTargets;
      }
      if (Object.keys(batch).length) {
        const secretRes = await persistSettings(batch, {
          mergeExportTargets: targetIds.length > 0,
          exportTargetsSecretsOnly: targetIds.length > 0,
        });
        if (!secretRes.ok) throw secretRes.error || new Error("credential import failed");
        result.secrets = "applied";
      } else if (keptLocal.length) {
        result.secrets = "kept";
      }
    } catch (error) {
      console.warn("[backup] credential import failed:", error && error.name, error && error.message);
      result.secrets = "failed";
    }
  }

  if (wantedService !== undefined && (result.settings === "applied" || result.settings === "local-only")) {
    try {
      const state = await pbpReadBookmarkServiceState();
      const kept = pbpBackupBookmarkServicePlan({bookmarkService:wantedService}, state);
      if (kept) result.bookmarkServiceKept = kept;
      else if (state.ready[wantedService] && (wantedService !== state.active || wantedService !== state.chosen)) {
        const switched = await pbpSwitchBookmarkService(wantedService);
        if (!switched.ok) throw switched.error || new Error("bookmark service switch failed");
      }
    } catch (error) {
      console.warn("[backup] bookmark service import failed:", error && error.name, error && error.message);
      result.settings = "failed";
    }
  }

  if (selected.themes && Array.isArray(importedThemes) && importedThemes.length) {
    try {
      // Raw syncSetLarge, deliberately NOT guarded by
      // pbpAssertChunkedSyncReadComplete: this list came from the user's file,
      // not from a read that assertion could distrust, so the import is the
      // one way out of a chunk manifest this build can never decode (see the
      // assertion's doc comment in shared.js).
      const setLarge = typeof globalThis.__pbpTestSyncSetLarge === "function"
        ? globalThis.__pbpTestSyncSetLarge
        : syncSetLarge;
      await setLarge("savedThemes", importedThemes);
      result.themes = "applied";
    } catch (error) {
      console.warn("[backup] theme import failed:", error && error.name, error && error.message);
      result.themes = importThemesResult(error) === "importPartial" ? "local-only" : "failed";
    }
  }

  const adoptionSelection = {
    ...selected,
    askArchive: !fromRestorePoint && sections?.askArchive === true,
    dictArchive: !fromRestorePoint && sections?.dictArchive === true,
  };
  const wantedAdoptionTarget = fromRestorePoint ? "" : _pbpBackupAdoptionTarget(prepared, adoptionSelection);
  if (!fromRestorePoint && !libraryOwnerBlocked) {
    if (hasPreviewBinding) {
      let liveBeforeAdopt = "";
      try { liveBeforeAdopt = pbpCanonicalBackupOwner(await getOwner()); }
      catch (error) { console.warn("[backup] pre-adopt owner read failed:", error?.name, error?.message); }
      if (!expectedOwner || liveBeforeAdopt !== expectedOwner) {
        libraryOwnerBlocked = true;
      } else if (previewAdopts) {
        if (wantedAdoptionTarget !== expectedAdoptOwner) {
          libraryOwnerBlocked = true;
        } else {
          try {
            result.libraryAdopted = !!await pbpBackupLibraryIdentity(prepared, adoptionSelection, { apply: true });
          } catch (error) {
            console.warn("[backup] library adoption failed:", error?.name, error?.message);
            libraryOwnerBlocked = true;
          }
          if (!result.libraryAdopted) libraryOwnerBlocked = true;
        }
      }
    } else {
      try {
        result.libraryAdopted = !!await pbpBackupLibraryIdentity(prepared, adoptionSelection, { apply: true });
      } catch (error) {
        console.warn("[backup] library adoption failed:", error?.name, error?.message);
        libraryOwnerBlocked = true;
      }
      if (!libraryOwnerBlocked && !result.libraryAdopted && wantedAdoptionTarget &&
          wantedAdoptionTarget !== "personal:default" &&
          selected.highlights && prepared.highlights !== undefined &&
          !pbpCanonicalBackupOwner(prepared.highlightsOwner)) {
        let liveAfterAdopt = "";
        try { liveAfterAdopt = pbpCanonicalBackupOwner(await getOwner()); }
        catch (error) { console.warn("[backup] post-adopt owner read failed:", error?.name, error?.message); }
        if (liveAfterAdopt !== wantedAdoptionTarget) libraryOwnerBlocked = true;
      }
    }
  }

  let highlightsSkipped = false;
  if (selected.highlights && prepared.highlights !== undefined) {
    if (libraryOwnerBlocked) {
      highlightsSkipped = true;
      result.highlights = "failed";
    } else try {
      const currentOwner = await getOwner();
      if ((hasPreviewBinding && pbpCanonicalBackupOwner(currentOwner) !== pinnedLibraryOwner) ||
          !pbpHighlightBackupOwnerAllowed(prepared.highlightsOwner, currentOwner, true)) {
        highlightsSkipped = true;
        result.highlights = "failed";
      } else {
        // Scope before writing: the file's ownerless items are claimed by this
        // account and another account's items never enter storage from a file.
        const ownerScope = pbpBackupOwnerScope(currentOwner);
        const cleaned = pbpScopeHighlightBackupImport(pbpCleanHighlightBackup(prepared.highlights), ownerScope);
        // Per-record locked read-modify-write; see pbpBackupWriteHighlights.
        // Empty input writes nothing and still reports applied, as the flat set did.
        // A restore point only adds back what is missing (2026-11-10 ruling):
        // a per-article replace would drop highlights made since, and the
        // deletion would reach other devices through Drive.
        await pbpBackupWriteHighlights(cleaned, ownerScope, async () => {
          if (pbpBackupOwnerScope(await getOwner()) !== ownerScope) throw new Error("highlight owner mismatch");
        }, { addMissing: fromRestorePoint });
        result.highlights = "applied";
      }
    } catch (error) {
      // The UI only ever sees "failed", which reads the same for a quota
      // error, a missing Web Lock and an owner mismatch. Leave the platform
      // reason in the console -- name and message only, never highlight text,
      // page URLs or the account.
      console.warn("[backup] highlight import failed:", error && error.name, error && error.message);
      highlightsSkipped = true;
      result.highlights = "failed";
    }
  }

  if (selected.vocabulary && prepared.vocabulary) {
    if (libraryOwnerBlocked) {
      result.vocabulary = "failed";
    } else {
      const scope = pbpBackupOwnerScope(prepared.vocabulary.owner);
      const importer = importVocabulary || pbpVocabImportRecords;
      try {
        if (!scope || (hasPreviewBinding && pbpBackupOwnerScope(pinnedLibraryOwner) !== scope) ||
            pbpBackupOwnerScope(await getOwner()) !== scope) throw new Error("vocabulary owner mismatch");
        for (let offset = 0; offset < prepared.vocabulary.records.length; offset += 100) {
          if (pbpBackupOwnerScope(await getOwner()) !== scope) throw new Error("vocabulary owner mismatch");
          const batch = prepared.vocabulary.records.slice(offset, offset + 100);
          // A restore point never changes or merges into a word that exists now.
          const imported = await importer(scope, batch, 100, fromRestorePoint ? { onlyMissing: true } : undefined);
          if (!imported || !imported.ok) throw new Error("vocabulary import failed");
          // Two different numbers, and the UI wants them in two different places.
          // The importer skips a record whose stored copy already matches the
          // file's, so a restore can legitimately write nothing. Progress counts
          // toward the file's record total and therefore uses the examined count
          // -- otherwise "restore a backup this device already has" would sit at
          // "0 of 1234" to the end. vocabularyApplied stays literal: the records
          // this import actually wrote.
          result.vocabularyProcessed += Number(imported.processed) || 0;
          result.vocabularyApplied += Number(imported.written) || 0;
          if (onVocabularyProgress) onVocabularyProgress(result.vocabularyProcessed, prepared.vocabulary.records.length);
          if (pbpBackupOwnerScope(await getOwner()) !== scope) throw new Error("vocabulary owner mismatch");
        }
        // Writing nothing is still a successful restore: every record in the file
        // is present on this device with that content. The section reports
        // "applied" on written === 0, exactly as the highlight sibling above
        // reports it for an empty set.
        result.vocabulary = "applied";
      } catch (error) {
        // Same reason as the highlight sibling above: an IndexedDB failure and
        // a mid-import account switch both surface as "failed". Name and
        // message only -- never the words themselves or the owner scope.
        console.warn("[backup] vocabulary import failed:", error && error.name, error && error.message);
        result.vocabulary = "failed";
      }
      if (result.vocabularyProcessed || result.vocabulary === "applied") {
        try { await pbpVocabAll(scope); }
        catch (error) { console.warn("[backup] post-import vocabulary warm read failed:", error?.name, error?.message); }
      }
    }
  }

  for (const key of ["askArchive", "dictArchive"]) {
    const archive = prepared[key];
    if (!selected[key] || !archive) continue;
    if (libraryOwnerBlocked) {
      result[key] = "failed";
      continue;
    }
    try {
      const scope = pbpBackupOwnerScope(archive.owner);
      if (!scope || (hasPreviewBinding && pbpBackupOwnerScope(pinnedLibraryOwner) !== scope) ||
          pbpBackupOwnerScope(await getOwner()) !== scope) throw new Error("archive owner mismatch");
      const imported = key === "askArchive" ? await pbpAskArchiveImport(scope, archive.records)
        : await pbpDictArchiveImport(scope, archive.records);
      if (!imported.ok || pbpBackupOwnerScope(await getOwner()) !== scope) throw new Error("archive import failed");
      result.archiveCounts[key] = imported;
      result[key] = "applied";
    } catch (error) {
      console.warn("[backup] archive import failed:", key, error?.name, error?.code);
      result[key] = "failed";
    }
  }

  try {
    const local = await chrome.storage.local.get(["optSyncEnabled", ...PBP_LARGE_FALLBACK_KEYS]);
    if (local.optSyncEnabled === true) {
      const fallbacks = new Set(pbpBackupLocalFallbackFields(prepared, {
        enabled: true,
        localFallbackKeys: pbpDetectLargeLocalFallbacks(local),
      }, Object.fromEntries(Object.entries(selected)
        .map(([key, enabled]) => [key, { enabled: !!enabled }]))));
      if (result.settings === "applied" &&
          [...fallbacks].some((key) => key !== "savedThemes")) {
        result.settings = "local-only";
      }
      if (result.themes === "applied" && fallbacks.has("savedThemes")) {
        result.themes = "local-only";
      }
    }
  } catch (error) {
    console.warn("[backup] local-fallback recount failed:", error && error.name, error && error.message);
  }

  result.highlightsSkipped = highlightsSkipped;
  result.statusKey = pbpBackupImportResultKey(result) === "backupImportPartialResult"
    ? "importPartial" : "importedReload";
  return result;
}

// Plain-words reason for each restore point (restore-points.js reasons).
const PBP_RESTORE_POINT_REASON_KEYS = Object.freeze({
  import: "restorePointReasonImport",
  delete: "restorePointReasonDelete",
  update: "restorePointReasonUpdate",
});

// A settings/theme import is written behind the form's back: every control on
// this page was filled once at load, so after "Apply selected" the form kept
// showing the pre-import values until the user reloaded the extension by hand
// (user report 2026-09-16). The page owner passes onApplied to reload itself;
// the result card is stashed here so it survives that reload.
const PBP_IMPORT_RESULT_STASH = "pbpImportResult";
const PBP_IMPORT_RESULT_STASH_TTL = 5000;

function pbpStashImportResult(result) {
  try {
    sessionStorage.setItem(PBP_IMPORT_RESULT_STASH, JSON.stringify({ ts: Date.now(), result }));
  } catch (error) {
    console.warn("[backup] import result stash failed:", error?.name, error?.message);
  }
}

// Consumes the stash. A stale entry (a reload that never happened because the
// beforeunload guard refused it) must not repaint an old result on a later
// visit, hence the TTL.
function pbpTakeImportResult() {
  try {
    const raw = sessionStorage.getItem(PBP_IMPORT_RESULT_STASH);
    if (!raw) return null;
    sessionStorage.removeItem(PBP_IMPORT_RESULT_STASH);
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || typeof parsed.ts !== "number") return null;
    if (Date.now() - parsed.ts > PBP_IMPORT_RESULT_STASH_TTL) return null;
    return parsed.result && typeof parsed.result === "object" ? parsed.result : null;
  } catch (error) {
    console.warn("[backup] import result stash read failed:", error?.name);
    return null;
  }
}

// True when the import changed something the form, the credential fields or
// the theme controls display: highlights and vocabulary live outside this page's form.
function pbpImportNeedsPageReload(result) {
  const landed = (v) => v === "applied" || v === "local-only";
  // Restored credentials are shown in the form too (API keys, Send-to tokens),
  // and the next auto-save would write the stale form values back over them.
  return !!result && (result.libraryAdopted === true || landed(result.settings) || landed(result.themes) || result.secrets === "applied");
}

// The preview's "created" value: _backup.createdAt is an ISO string (export
// writes toISOString()), which read as "2026-10-10T08:12:33.456Z" -- UTC,
// milliseconds and all. Shown in the extension's UI language and the local
// time zone instead; anything that does not parse is shown as written.
function pbpBackupCreatedLabel(createdAt) {
  if (typeof createdAt !== "string" || !createdAt) return "";
  const ms = Date.parse(createdAt);
  if (!Number.isFinite(ms)) return createdAt;
  try {
    const locale = typeof uiLangToBCP47 === "function" ? uiLangToBCP47() : undefined;
    return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(new Date(ms));
  } catch (e) {
    console.warn("[backup] created-at format failed:", e?.name, e?.message);
    return createdAt;
  }
}

function setupBackup({ exportableKeys, saveOverlayWithFallback, loadThemes, beforeExport, beforeApply, afterApply, onApplied }) {
  let selectionToken = 0;
  let selectionText = "";
  // True only while the selection came from pbpRestorePointRead (the Data
  // tab's list), never from what a payload says about itself.
  let selectionIsRestorePoint = false;
  let selectionPreviewOwner = "";
  let selectionAdoptOwner = "";
  let busyToken = null;
  const secretsToggle = $id("opt-backup-include-secrets");
  const secretsWarning = $id("backup-secrets-warning");
  const syncSecretsWarning = () => {
    if (secretsWarning) secretsWarning.hidden = secretsToggle?.checked !== true;
  };
  secretsToggle?.addEventListener("change", syncSecretsWarning);
  syncSecretsWarning();
  const readLibraryOwner = async () => {
    return pbpPersonalLibraryAccount({initialize:false});
  };
  const setPreviewText = (id, text) => {
    const element = $id(id);
    if (element) element.textContent = text;
  };
  const setApplyBusy = (token, busy) => {
    if (busy) busyToken = token;
    else if (busyToken !== token) return;
    else busyToken = null;
    const apply = $id("backup-import-apply");
    const cancel = $id("backup-import-cancel");
    const importButton = $id("import-settings");
    if (importButton) importButton.disabled = busy;
    if (apply) apply.disabled = busy;
    if (cancel) cancel.disabled = busy;
  };
  const resetBusyForSelection = () => {
    busyToken = null;
    const apply = $id("backup-import-apply");
    const importButton = $id("import-settings");
    if (importButton) importButton.disabled = false;
    if (apply) apply.disabled = true;
  };
  // A restore point holds highlights and vocabulary only, so its preview and
  // result leave the other sections out instead of listing them as empty.
  /** @param {boolean} libraryOnly @param {Record<string, { enabled?: boolean }>} [sections] */
  const showLibrarySectionsOnly = (libraryOnly, sections) => {
    ["settings", "themes", "ask", "dict", "secrets"].forEach((key) => {
      const count = $id(`backup-preview-${key}`)?.parentElement;
      if (count) count.hidden = libraryOnly;
      const pick = /** @type {HTMLElement | null | undefined} */ ($id(`backup-section-${key}`)?.closest(".pref-row"));
      if (pick) pick.hidden = libraryOnly;
      const outcome = $id(`backup-result-${key}`)?.parentElement;
      if (outcome) outcome.hidden = libraryOnly;
    });
    // A section the restore point holds nothing of gets no checkbox.
    if (sections) {
      ["highlights", "vocabulary"].forEach((key) => {
        const pick = /** @type {HTMLElement | null | undefined} */ ($id(`backup-section-${key}`)?.closest(".pref-row"));
        if (pick) pick.hidden = libraryOnly && !sections[key]?.enabled;
      });
    }
  };
  // Restore wording for a restore point; a file keeps the import wording.
  const setPreviewWording = (restorePoint) => {
    setPreviewText("backup-preview-title", t(restorePoint ? "restorePointPreviewTitle" : "backupPreviewTitle"));
    const legend = document.querySelector("#backup-import-preview .backup-section-picker legend");
    if (legend) legend.textContent = t(restorePoint ? "restorePointChooseSections" : "backupChooseSections");
    // What will happen comes first for a restore point, before the totals.
    const semantics = $id("backup-preview-semantics");
    const counts = document.querySelector("#backup-import-preview .backup-preview-counts");
    if (semantics && counts) {
      if (restorePoint) counts.before(semantics);
      else counts.after(semantics);
    }
  };
  const renderPreview = (preview) => {
    const metadata = preview.metadata || {};
    setPreviewText("backup-preview-meta", t(
      "backupPreviewMeta",
      String(preview.schemaVersion),
      pbpBackupCreatedLabel(metadata.createdAt) || t("backupPreviewUnknown"),
      metadata.extensionVersion || t("backupPreviewUnknown")
    ));
    // An overlay-only backup has no safeData keys at all, so the plain count
    // would render "0" over a file that still installs a site-wide stylesheet.
    setPreviewText("backup-preview-settings", preview.overlayBytes > 0
      ? t("backupPreviewSettingsOverlay", String(preview.settingsCount), String(preview.overlayBytes))
      : t("backupPreviewSettings", String(preview.settingsCount)));
    setPreviewText("backup-preview-themes", t("backupPreviewThemes", String(preview.themeCount)));
    // A restore point always belongs to the current library, so its rows
    // leave the personal library out.
    setPreviewText("backup-preview-highlights", preview.restorePoint
      ? t("restorePointPreviewHighlights", String(preview.highlightPages), String(preview.highlightEntries))
      : t("backupPreviewHighlights",
        String(preview.highlightPages),
        String(preview.highlightEntries),
        preview.highlightsOwner || t("backupPreviewLegacyOwner")));
    setPreviewText("backup-preview-vocabulary", preview.restorePoint
      ? t("restorePointPreviewVocabulary", String(preview.vocabularyCount))
      : t("backupPreviewVocabulary",
        String(preview.vocabularyCount),
        preview.vocabularyOwner || t("backupPreviewNone")));
    setPreviewText("backup-preview-ask", t("backupPreviewAsk", String(preview.askSessions), String(preview.askRounds),
      preview.askOwner || t("backupPreviewNone")));
    setPreviewText("backup-preview-dict", t("backupPreviewDict", String(preview.dictEntries), String(preview.dictSupplements),
      String(preview.dictRecords), preview.dictOwner || t("backupPreviewNone")));
    setPreviewText("backup-preview-secrets", t("backupPreviewSecrets", String(preview.secretCount)));
    const languages = Object.entries(preview.languages)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([language, count]) => `${language}: ${count}`)
      .join(", ");
    setPreviewText("backup-preview-languages", languages || t("backupPreviewNone"));
    const warnings = [];
    if (preview.secretCount) warnings.push(t("backupPreviewSecretsWarning"));
    if (preview.libraryAdoption) warnings.push(t("backupAdoptLibrary"));
    if (preview.ownerMismatch) warnings.push(t("backupPreviewOwnerMismatch"));
    if (preview.highlightOwnerMismatch) warnings.push(t("backupPreviewHighlightOwnerMismatch"));
    if (!preview.restorePoint && (preview.askOwnerMismatch || preview.dictOwnerMismatch)) {
      const names = [];
      if (preview.askOwnerMismatch) names.push(t("backupSectionAsk"));
      if (preview.dictOwnerMismatch) names.push(t("backupSectionDict"));
      warnings.push(t("backupArchiveOwnerMismatch", names.join(" · ")));
    }
    if (preview.syncWarning) warnings.push(t("backupPreviewSyncWarning"));
    if (preview.bookmarkServiceKept) {
      const {wanted, active, withCredentials} = preview.bookmarkServiceKept;
      warnings.push(t(withCredentials ? "backupBookmarkServiceNeedsCredentials" : "backupBookmarkServiceNotConnected",
        pbpBookmarkServiceLabel({bookmarkService:wanted}), pbpBookmarkServiceLabel({bookmarkService:active})));
    }
    if (preview.droppedKeys.length) warnings.push(t("backupPreviewDroppedFields", preview.droppedKeys
      .map((key) => (PBP_BACKUP_DROPPED_LABELS[key] ? t(PBP_BACKUP_DROPPED_LABELS[key]) : key))
      .join(", ")));
    if (preview.localFallbackKeys.length) {
      warnings.push(t("backupPreviewLocalWarning", preview.localFallbackKeys
        .map((key) => t(pbpLargeFallbackFieldLabel(key)))
        .join(", ")));
    }
    setPreviewText("backup-preview-warning", warnings.join(" "));
    Object.entries(PBP_BACKUP_SECTION_IDS).forEach(([key, suffix]) => {
      const checkbox = $id(`backup-section-${suffix}`);
      if (!checkbox) return;
      checkbox.disabled = !preview.sections[key].enabled;
      // Credentials are the one section that stays unchecked when available:
      // overwriting the working keys on this device has to be a deliberate act,
      // not the default that "Apply selected" happens to carry along.
      checkbox.checked = key === "secrets" ? false : preview.sections[key].enabled;
    });
    showLibrarySectionsOnly(preview.restorePoint === true, preview.sections);
    setPreviewWording(preview.restorePoint === true);
    // A restore point only adds back what is missing; a file replaces per
    // article and merges vocabulary (backupPreviewSemantics).
    const missing = preview.missing;
    const nothingMissing = !!(preview.restorePoint && missing && !missing.highlights && !missing.vocabulary);
    setPreviewText("backup-preview-semantics", !preview.restorePoint ? t("backupPreviewSemantics")
      : nothingMissing ? t("restorePointPreviewNothingMissing")
        : missing ? t("restorePointPreviewMissing", String(missing.highlights), String(missing.vocabulary))
          : t("restorePointPreviewAddsBack"));
    const apply = $id("backup-import-apply");
    // Restoring would write nothing, so there is nothing to apply.
    if (apply) apply.disabled = nothingMissing || !Object.values(preview.sections).some((section) => section.enabled);
    const host = $id("backup-import-preview");
    if (host) host.hidden = false;
    return warnings.length;
  };
  const renderResult = (result) => {
    const statusKeys = {
      applied: "backupStatusApplied",
      skipped: "backupStatusSkipped",
      kept: "backupStatusKept",
      "local-only": "backupStatusLocalOnly",
      failed: "backupStatusFailed",
    };
    Object.entries(PBP_BACKUP_SECTION_IDS).forEach(([key, suffix]) => {
      const counts = result.archiveCounts?.[key];
      const text = counts ? (key === "askArchive"
        ? t("backupResultAsk", String(counts.written), String(counts.skippedExisting), String(counts.skippedDeleted))
        : t("backupResultDict", String(counts.written), String(counts.skippedExisting)))
        : t(statusKeys[result[key] ?? "skipped"] || "backupStatusFailed");
      setPreviewText(`backup-result-${suffix}`, text);
    });
    showLibrarySectionsOnly(result.fromRestorePoint === true);
    const resultHost = $id("backup-import-result");
    if (resultHost) resultHost.hidden = false;
    const status = $id("import-status");
    const resultKey = pbpBackupImportResultKey(result);
    // $1 is the count of vocabulary records this import WROTE, not the number
    // it looked at -- an import that found every record already up to date
    // passes 0. No published locale spends the placeholder today; a copy that
    // starts to has to read as "applied", never as "restored from the file".
    const keptNote = (result.secretsSkipped > 0
      ? " " + t("backupImportKeptCustomKeys", String(result.secretsSkipped)) : "")
      + (result.bookmarkServiceKept ? " " + t("backupBookmarkServiceNotConnected",
        pbpBookmarkServiceLabel({bookmarkService:result.bookmarkServiceKept.wanted}),
        pbpBookmarkServiceLabel({bookmarkService:result.bookmarkServiceKept.active})) : "");
    setStatusIcon(status, resultKey === "backupImportComplete", t(
      resultKey,
      String(result.vocabularyApplied || 0)
    ) + keptNote);
  };

  // The previous page instance imported and reloaded: show its result card
  // again so the reload does not eat the outcome the user was reading.
  {
    const restored = pbpTakeImportResult();
    if (restored) renderResult(restored);
  }

  $id("import-settings")?.addEventListener("click", () => $id("import-settings-file")?.click());

  // Last export time and this library's restore points (restore-points.js).
  // Both are local to this device. Rendered at load, after an export, after
  // an apply, and whenever the page comes back into view (a delete in the
  // library tab takes a point while this page sits in the background).
  let historyRun = 0;
  let historyOwner = "";
  const renderBackupHistory = async () => {
    const lastExportEl = $id("backup-last-export");
    const list = $id("restore-point-list");
    const empty = $id("restore-point-empty");
    const clear = $id("restore-point-clear");
    if (!lastExportEl || !list || !empty) return;
    const run = ++historyRun;
    let lastExport = "";
    try {
      const stored = await chrome.storage.local.get(PBP_BACKUP_LAST_EXPORT_KEY);
      const rawLastExport = stored?.[PBP_BACKUP_LAST_EXPORT_KEY];
      if (typeof rawLastExport === "string") lastExport = rawLastExport;
    } catch (error) {
      console.warn("[backup] last-export read failed:", error?.name, error?.message);
    }
    let points = null;
    let renderedOwner = "";
    try {
      renderedOwner = pbpCanonicalBackupOwner(await readLibraryOwner());
      points = typeof pbpRestorePointList === "function" ? await pbpRestorePointList(renderedOwner) : [];
    } catch (error) {
      console.warn("[backup] restore point list failed:", error?.name, error?.message);
    }
    if (run !== historyRun) return;
    historyOwner = renderedOwner;
    lastExportEl.textContent = lastExport ? pbpBackupCreatedLabel(lastExport) : t("backupLastExportNever");
    const rows = (points || []).map((point) => {
      const when = pbpBackupCreatedLabel(point.createdAt);
      const row = document.createElement("div");
      const term = document.createElement("dt");
      term.textContent = when;
      const detail = document.createElement("dd");
      const summary = document.createElement("span");
      summary.textContent = t("restorePointSummary",
        t(PBP_RESTORE_POINT_REASON_KEYS[point.reason] || "restorePointReasonImport"),
        String(point.counts?.articles || 0), String(point.counts?.highlights || 0), String(point.counts?.vocabulary || 0));
      const button = document.createElement("button");
      button.type = "button";
      button.className = "btn btn-sm";
      button.textContent = t("restorePointRestore");
      button.setAttribute("aria-label", t("restorePointRestoreAria", when));
      button.addEventListener("click", () => openRestorePoint(point.id));
      detail.append(summary, button);
      row.append(term, detail);
      return row;
    });
    list.replaceChildren(...rows);
    list.hidden = !rows.length;
    if (clear) clear.hidden = !rows.length;
    empty.hidden = rows.length > 0;
    empty.textContent = t(points ? "restorePointsEmpty" : "restorePointsReadFailed");
  };
  const refreshBackupHistory = () => {
    renderBackupHistory().catch((error) => console.warn("[backup] history render failed:", error?.name, error?.message));
  };
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") refreshBackupHistory();
  });
  // Clears this library's restore points only (pbpRestorePointClear), after
  // the confirm every destructive Settings action uses.
  const clearButton = $id("restore-point-clear");
  clearButton?.addEventListener("click", () => {
    const ownerAtOpen = historyOwner;
    showConfirmPopover(clearButton, {
      msg: t("restorePointsClearConfirm"),
      detail: t("restorePointsClearDetail"),
      yesText: t("restorePointsClearYes"),
      noText: t("cancel"),
      onConfirm: async () => {
        try {
          const liveOwner = pbpCanonicalBackupOwner(await readLibraryOwner());
          if (!ownerAtOpen || liveOwner !== ownerAtOpen) {
            refreshBackupHistory();
            return;
          }
          await pbpRestorePointClear(ownerAtOpen);
        } catch (error) {
          console.warn("[backup] restore point clear failed:", error?.name, error?.message);
          setStatusIcon($id("import-status"), false, t("restorePointsClearFailed"));
        }
        refreshBackupHistory();
      },
    });
  });
  refreshBackupHistory();

  const runExport = async (secretsConfirmed = false) => {
    const exportNote = $id("backup-export-note");
    if (exportNote) exportNote.textContent = "";
    try {
      // The form auto-saves on a debounce. Flush it before reading storage so
      // clicking Export immediately after an edit cannot create a stale backup.
      if (beforeExport && (await beforeExport()) === false) return;
      // Opt-in per export, never remembered: reading the secret fields at all
      // is gated on BOTH an explicit confirmation popover answer and the
      // checkbox still being ticked right now, so a box unticked while the
      // confirmation was open (or ticked after clicking Export while
      // beforeExport was flushing) still produces a credential-free file.
      const includeSecrets = secretsConfirmed === true && $id("opt-backup-include-secrets")?.checked === true;
      const backupSettings = await pbpReadSettingsWithSecrets(
        includeSecrets ? Object.keys(SETTINGS_DEFAULTS) : exportableKeys,
        { useChosenBookmarkService: true });
      // K117: the four chunked settings (prompts, glossary, tag presets) come
      // back through the same degrade-to-default reader as the themes below,
      // and a backup that silently drops a long custom prompt is just as
      // hollow. Abort the export instead of writing one.
      await pbpAssertChunkedSettingsComplete(backupSettings);
      const includeHighlightsEl = $id("opt-backup-include-highlights");
      if (includeHighlightsEl) backupSettings.backupIncludeHighlights = !!includeHighlightsEl.checked;
      const includeVocabulary = $id("opt-backup-include-vocabulary")?.checked !== false;
      const includeAskEl = $id("opt-backup-include-ask");
      if (includeAskEl) backupSettings.backupIncludeAsk = !!includeAskEl.checked;
      const includeDictEl = $id("opt-backup-include-dict");
      if (includeDictEl) backupSettings.backupIncludeDict = !!includeDictEl.checked;
      const includeAsk = backupSettings.backupIncludeAsk !== false, includeDict = backupSettings.backupIncludeDict !== false;
      // Read overlay from sync OR local fallback (preserve user data either
      // way — including a legacy oversize overlay, which is why there is no
      // size assert here: a backup that refuses to carry the user's own data
      // would make Export permanently fail for them).
      const localOverlay = await chrome.storage.local.get("customOverlayCSS_localFallback");
      let overlay = "";
      if (typeof localOverlay.customOverlayCSS_localFallback === "string") {
        overlay = localOverlay.customOverlayCSS_localFallback;
      } else {
        const overlayRead = await syncGetLarge("customOverlayCSS", "", { withBasis: true });
        overlay = overlayRead.value;
        // K117: an empty read can mean "a chunk has not propagated to this
        // device yet". This file is the user's only recovery copy, so a
        // hollow-but-complete-looking backup is worse than no backup: abort
        // and let them retry once Chrome Sync has caught up.
        await pbpAssertChunkedSyncReadComplete("customOverlayCSS", overlay, overlayRead.basis);
      }
      const savedThemesData = await syncGetLarge("savedThemes", []);
      await pbpAssertChunkedSyncReadComplete("savedThemes", savedThemesData);
      let highlights = null;
      let highlightsOwner = "";
      let vocabulary = null;
      let askArchive = null, dictArchive = null;
      let owner = "";
      let ownerRead = false;
      if (backupSettings.backupIncludeHighlights !== false || includeVocabulary || includeAsk || includeDict) {
        try { owner = pbpCanonicalBackupOwner(await readLibraryOwner()); ownerRead = true; }
        catch (e) { console.warn("[export] account read failed:", e && e.name, e && e.message); }
      }
      // Account-scoped sections re-check the live account after their own
      // storage round trip. Fail closed either way -- `owner` filters the items
      // AND labels the file -- but only call it a switch when two successful
      // reads actually disagree: a read that threw (or a first read that threw
      // and left "" behind) is an account that could not be established, and
      // "the account changed" would send whoever reads the log looking for a
      // switch that never happened.
      const confirmOwner = async () => {
        let live;
        try { live = pbpCanonicalBackupOwner(await readLibraryOwner()); }
        catch (e) {
          console.warn("[export] account re-read failed:", e && e.name, e && e.message);
          throw new Error("Personal library owner could not be re-read during backup");
        }
        if (live === owner) return;
        throw new Error(ownerRead
          ? "Personal library owner changed during backup"
          : "Personal library owner could not be read during backup");
      };
      let highlightsOwnerDropped = false;
      if (backupSettings.backupIncludeHighlights !== false) {
        // The read restore points use too (shared.js). It keeps
        // pbp_hl_last_color, which this backup must carry:
        // pbpBuildHighlightBackup writes it into the export below. Do NOT
        // filter out `pbp_hl_last_color` here.
        const allLocal = await pbpReadHighlightBackupSource();
        // Either path is a real round trip another tab can switch accounts
        // across. The same re-check the vocabulary branch below makes after
        // its own read: `owner` both filters the items and becomes the file's
        // _highlightsOwner label, so a stale one ships the previous account's
        // label on this account's download.
        await confirmOwner();
        // Same owner scoping the vocabulary branch below applies: the file is
        // labelled with this account, so it may only carry this account's (and
        // ownerless) items.
        highlights = pbpBuildHighlightBackup(allLocal, pbpBackupOwnerScope(owner));
        if (highlights) highlightsOwner = owner;
        // Without a readable account that filter keeps ownerless items only, so
        // every account-owned highlight on this device misses the file. Ticking
        // "include highlights" and getting none of them back is the one outcome
        // the user cannot see in the file, so it is said out loud here -- the
        // other library sections report their omissions on the same line.
        highlightsOwnerDropped = !owner && pbpHighlightBackupHasOwnedItems(allLocal);
      }
      const scope = pbpBackupOwnerScope(owner);
      if (owner && includeVocabulary) {
        vocabulary = { owner, records: await pbpVocabAll(scope) };
        await confirmOwner();
      }
      if (owner && includeAsk) {
        askArchive = { owner, records: await pbpAskArchiveExport(scope) };
        await confirmOwner();
      }
      if (owner && includeDict) {
        dictArchive = { owner, records: await pbpDictArchiveExport(scope) };
        await confirmOwner();
      }
      const exportData = pbpBuildBackupSnapshot(backupSettings, {
        overlay,
        savedThemes: savedThemesData,
        highlights,
        highlightsOwner,
        vocabulary,
        askArchive,
        dictArchive,
        includeSecrets,
      });
      // The shared belt strips known nested credentials. Registry metadata
      // removes any additional secret field introduced by a future target.
      if (!includeSecrets && exportData.exportTargets && typeof PBP_EXPORT_TARGETS !== "undefined") {
        for (const [tid, cfg] of Object.entries(exportData.exportTargets)) {
          const row = PBP_EXPORT_TARGETS[tid];
          ((row && row.settings) || []).forEach((setting) => {
            if (setting.type === "secret" || setting.secret === true) delete cfg[setting.key];
          });
        }
      }
      // Generated backups must pass the exact same contract as imports; never
      // hand the user a file this release would reject on restore.
      pbpPreflightBackupPayload(exportData, exportableKeys);
      const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url; a.download = pbpBackupFilename(new Date(), includeSecrets); a.click();
      URL.revokeObjectURL(url);
      if (exportNote && !owner) {
        const missing = [];
        if (highlightsOwnerDropped) missing.push(t("backupSectionHighlights"));
        if (includeVocabulary) missing.push(t("backupSectionVocabulary"));
        if (includeAsk) missing.push(t("backupSectionAsk"));
        if (includeDict) missing.push(t("backupSectionDict"));
        if (missing.length) setStatusIcon(exportNote, false, t("backupExportLibraryMissing", missing.join(" · ")));
      }
      // The file is out; remember when. A failed write only costs the line
      // on this page, so it is reported and not treated as a failed export.
      try {
        await chrome.storage.local.set({ [PBP_BACKUP_LAST_EXPORT_KEY]: new Date().toISOString() });
      } catch (error) {
        console.warn("[export] last-export time not saved:", error?.name, error?.message);
      }
      refreshBackupHistory();
    } catch (err) {
      console.error("[export] failed", err);
      const status = $id("import-status");
      // Three outcomes, and none of them is "the save half-happened": export
      // writes no settings, so optSaveFailed's guidance never applies here.
      // pbpAssertChunkedSyncReadComplete's refusal (code "chunks_propagating")
      // names no field and wrote nothing anywhere -- neither to storage nor to
      // disk -- and the remedy is to wait, so it gets copy that says so rather
      // than the generic one telling the user to go audit settings. Both throw
      // points that reject a field -- pbpBuildBackupSnapshot above and the
      // preflight after it -- name that field. What is left -- an account
      // that changed mid-export, a storage read that threw -- still wrote
      // nothing, so it gets export copy too, never optSaveFailed's "some
      // settings may already have been saved".
      const field = pbpBackupErrorField(err);
      setStatusIcon(status, false,
        err?.code === "chunks_propagating"
          ? t("backupExportSyncPending")
          : field ? t("backupExportFailed", field) : t("backupExportFailedGeneric"));
    }
  };

  // A credential-bearing export is the one action here that writes usable
  // secrets to disk, so it gets a stop-and-read step naming what lands in the
  // file. An ordinary export needs no confirmation and gets none.
  $id("export-settings")?.addEventListener("click", () => {
    if ($id("opt-backup-include-secrets")?.checked !== true) { runExport(); return; }
    showConfirmPopover($id("export-settings"), {
      msg: t("backupSecretsExportTitle"),
      detail: t("backupSecretsExportConfirm"),
      yesText: t("backupSecretsExportYes"),
      noText: t("cancel"),
      onConfirm: () => runExport(true),
    });
  });

  // A new selection (a file, or a restore point) replaces whatever preview
  // or result is on screen and strands any read still in flight.
  const beginSelection = () => {
    const token = ++selectionToken;
    selectionText = "";
    selectionIsRestorePoint = false;
    selectionPreviewOwner = "";
    selectionAdoptOwner = "";
    resetBusyForSelection();
    const previewHost = $id("backup-import-preview");
    if (previewHost) previewHost.hidden = true;
    const resultHost = $id("backup-import-result");
    if (resultHost) resultHost.hidden = true;
    return token;
  };

  // Shared by the file picker and the restore point list: both end in the
  // same preview, and Apply re-reads selectionText either way.
  const showPreview = async (text, token, fromRestorePoint = false) => {
    try {
      const data = JSON.parse(text);
      const prepared = pbpPreflightBackupPayload(data, exportableKeys);
      const [currentOwner, local] = await Promise.all([
        readLibraryOwner().catch((error) => {
          console.warn("[import] preview owner read failed:", error?.name, error?.message);
          return "";
        }),
        chrome.storage.local.get(["optSyncEnabled", ...PBP_LARGE_FALLBACK_KEYS])
          .catch((error) => {
            console.warn("[import] preview sync-state read failed:", error?.name, error?.message);
            return /** @type {Record<string, unknown>} */ ({});
          }),
      ]);
      if (token !== selectionToken) return;
      const canonicalOwner = pbpCanonicalBackupOwner(currentOwner);
      selectionText = text;
      selectionIsRestorePoint = fromRestorePoint === true;
      const adoptOwner = selectionIsRestorePoint ? "" : await pbpBackupLibraryIdentity(prepared, {
        vocabulary: true, highlights: true, askArchive: true, dictArchive: true,
      });
      if (token !== selectionToken) return;
      selectionPreviewOwner = canonicalOwner;
      selectionAdoptOwner = adoptOwner;
      const preview = pbpBuildBackupPreview(prepared, adoptOwner || currentOwner, {
        enabled: local.optSyncEnabled === true,
        localFallbackKeys: pbpDetectLargeLocalFallbacks(local),
      }, { restorePoint: selectionIsRestorePoint });
      preview.libraryAdoption = !!adoptOwner;
      if (selectionIsRestorePoint && typeof pbpRestorePointMissingCounts === "function") {
        try { preview.missing = await pbpRestorePointMissingCounts(data, currentOwner); }
        catch (error) { console.warn("[backup] missing count failed:", error?.name, error?.message); }
        if (token !== selectionToken) return;
      }
      let serviceState = null;
      try { serviceState = await pbpReadBookmarkServiceState(); }
      catch (error) { console.warn("[import] bookmark service read failed:", error?.name, error?.message); }
      if (token !== selectionToken) return;
      const serviceKept = pbpBackupBookmarkServicePlan(prepared.safeData, serviceState);
      // Restored credentials can connect it: say so instead of "keeps going to".
      let withCredentials = false;
      if (serviceKept) {
        try { withCredentials = await pbpBackupCredentialsConnect(prepared, serviceKept.wanted); }
        catch (error) { console.warn("[import] bookmark credential check failed:", error?.name, error?.message); }
        if (token !== selectionToken) return;
      }
      preview.bookmarkServiceKept = serviceKept && {...serviceKept, withCredentials};
      const warningCount = renderPreview(preview);
      const status = $id("import-status");
      if (warningCount === 0) {
        setStatusIcon(status, true, t(preview.restorePoint ? "restorePointPreviewReady" : "backupPreviewReady"));
      } else if (status) {
        status.textContent = "";
      }
    } catch (err) {
      console.error("[import] failed", err);
      if (token !== selectionToken) return;
      const status = $id("import-status");
      // "Invalid file" alone left the reason in the console. A rejected field
      // names itself here; a file that is not JSON has no field to name.
      const field = pbpBackupErrorField(err);
      setStatusIcon(status, false, field ? t("importInvalidField", field) : t("importInvalid"));
    }
  };

  $id("import-settings-file")?.addEventListener("change", async (e) => {
    const input = /** @type {HTMLInputElement | null} */ (e.target);
    const file = input?.files?.[0];
    if (!file) return;
    const token = beginSelection();
    try {
      const text = await file.text();
      if (token === selectionToken) await showPreview(text, token);
    } catch (err) {
      console.error("[import] failed", err);
      if (token === selectionToken) setStatusIcon($id("import-status"), false, t("importInvalid"));
    }
    if (input) input.value = "";
  });

  // Restore goes through the same preview as a file: pick, check, apply.
  // The point is read for the current library only (pbpRestorePointRead).
  const openRestorePoint = async (id) => {
    const token = beginSelection();
    let payload = null;
    try {
      payload = await pbpRestorePointRead(id, await readLibraryOwner());
    } catch (error) {
      console.warn("[backup] restore point read failed:", error?.name, error?.message);
    }
    if (token !== selectionToken) return;
    if (!payload) {
      setStatusIcon($id("import-status"), false, t("restorePointGone"));
      refreshBackupHistory();
      return;
    }
    await showPreview(JSON.stringify(payload), token, true);
    if (token === selectionToken) $id("backup-import-preview")?.scrollIntoView?.({ block: "nearest" });
  };

  // The preview's way out (2026-10-20, options critique 4): before this the
  // only exit was picking another file, so "did closing it import anything?"
  // had no answer on screen. Dropping the selection token also strands any
  // read still in flight; disabled while an apply runs (setApplyBusy).
  $id("backup-import-cancel")?.addEventListener("click", () => {
    if (busyToken !== null) return;
    ++selectionToken;
    selectionText = "";
    selectionIsRestorePoint = false;
    selectionPreviewOwner = "";
    selectionAdoptOwner = "";
    const previewHost = $id("backup-import-preview");
    if (previewHost) previewHost.hidden = true;
    const status = $id("import-status");
    if (status) { status.textContent = ""; status.classList.remove("ok", "bad"); }
    $id("import-settings")?.focus();
  });

  $id("backup-import-apply")?.addEventListener("click", async () => {
    const token = selectionToken;
    const text = selectionText;
    const restorePoint = selectionIsRestorePoint;
    const expectedOwner = selectionPreviewOwner;
    const expectedAdoptOwner = selectionAdoptOwner;
    if (!text) return;
    let applyPaused = false;
    setApplyBusy(token, true);
    try {
      const data = JSON.parse(text);
      pbpPreflightBackupPayload(data, exportableKeys);
      if (token !== selectionToken) return;
      if (beforeApply) { await beforeApply(); applyPaused = true; }
      if (token !== selectionToken) return;
      const selected = /** @type {Record<string, boolean>} */ ({});
      Object.entries(PBP_BACKUP_SECTION_IDS).forEach(([key, suffix]) => {
        const checkbox = $id(`backup-section-${suffix}`);
        selected[key] = checkbox?.checked === true && checkbox.disabled !== true;
      });
      const applied = await pbpApplyBackupPayload(data, {
        exportableKeys,
        saveOverlayWithFallback,
        loadThemes,
        sections: selected,
        restorePoint,
        expectedOwner,
        expectedAdoptOwner,
        onVocabularyProgress: (done, total) => {
          setPreviewText("backup-import-progress", t(
            "backupImportProgress",
            String(done),
            String(total)
          ));
        },
      });
      refreshBackupHistory();
      if (token === selectionToken) {
        renderResult(applied);
        if (onApplied) {
          try { onApplied(applied); } catch (e) { console.warn("[import] onApplied failed:", e?.name, e?.message); }
        }
      }
    } catch (err) {
      console.error("[import] failed", err);
      if (token === selectionToken) {
        setStatusIcon($id("import-status"), false, t("importApplyFailed"));
      }
    } finally {
      if (applyPaused && afterApply) {
        try { await afterApply(); }
        catch (error) { console.warn("[import] afterApply hook failed:", error?.name, error?.message); }
      }
      setApplyBusy(token, false);
    }
  });
}
