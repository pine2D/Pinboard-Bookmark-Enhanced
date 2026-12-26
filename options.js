function pbpRefreshContextHelpScriptFamilies(root = document) {
  root.querySelectorAll("[data-help-role]").forEach((host) => {
    // A .switch choice row carries its help INSIDE the label (between the
    // copy and the track), so the label itself is the anchor there.
    const details = host.querySelector(":scope > details.context-help, :scope > label > details.context-help");
    const anchor = details?.parentElement?.matches("label") ? details.parentElement : details?.previousElementSibling;
    // The choice copy span, never the whole label: a .switch label also holds
    // the answer. Send-to switches are built in JS and carry no data-i18n.
    const copyNode = host.dataset.helpRole === "choice"
      ? (anchor?.querySelector(".switch-text, .pick-text, span[data-i18n]") || anchor)
      : host.dataset.helpRole === "action"
        ? (anchor?.querySelector("button") || anchor)
        : anchor;
    if (!copyNode) return;
    host.dataset.helpScript = pbpI18nScriptFamily(copyNode.textContent);
    // Forty-odd toggles all named "More information" are indistinguishable in
    // a screen reader's button list; name each after the setting it explains.
    // The tooltip stays the short generic title.
    const toggle = details.querySelector(":scope > summary.context-help-toggle");
    const subject = (copyNode.textContent || "").replace(/\s+/g, " ").trim().slice(0, 80);
    if (toggle && subject && typeof t === "function") toggle.setAttribute("aria-label", t("contextHelpFor", subject));
  });
}
// applyI18n assigns textContent (i18n.js applies every translation as plain
// text on purpose), which also drops the <code> chips authored inside the hint
// bodies -- so the .hint code styling never survived the first translation
// pass. So capture them from the markup before the first pass and find them
// again by literal search afterwards. Chips are rebuilt as fresh elements whose
// textContent is the literal; no markup is ever injected.
// The literal search only works while a chip literal is written VERBATIM in all
// nine locales -- prompt variables, an ollama command and a JSON shape are that
// by nature, and the EXAMPLE chips follow the same convention deliberately
// (batchTagsHint keeps "batch_saved, research" in every locale, settingsPassword
// keeps its URL path). tagPresetsHint used to translate its own example, which
// quietly left that hint as plain text in eight of nine locales; i18n-parity's
// H21 now pins the premise for every [data-i18n] <code> host in options.html.
const PBP_HINT_CODE_CHIPS = [];
function pbpCaptureHintCodeChips(root = document) {
  const byHost = new Map();
  root.querySelectorAll("[data-i18n] code").forEach((code) => {
    const host = code.closest("[data-i18n]");
    if (!host) return;
    if (!byHost.has(host)) byHost.set(host, []);
    byHost.get(host).push(code.textContent);
  });
  for (const [el, literals] of byHost) PBP_HINT_CODE_CHIPS.push({ el, literals });
}
function pbpRestoreHintCodeChips() {
  for (const { el, literals } of PBP_HINT_CODE_CHIPS) {
    const text = el.textContent;
    const frag = document.createDocumentFragment();
    let cursor = 0;
    for (const literal of literals) {
      const at = literal ? text.indexOf(literal, cursor) : -1;
      if (at < 0) continue;
      if (at > cursor) frag.appendChild(document.createTextNode(text.slice(cursor, at)));
      const code = document.createElement("code");
      code.textContent = literal;
      frag.appendChild(code);
      cursor = at + literal.length;
    }
    // A translation that carries none of the literals keeps its plain text
    // rather than being rebuilt from a partial match.
    if (!frag.childNodes.length) continue;
    if (cursor < text.length) frag.appendChild(document.createTextNode(text.slice(cursor)));
    el.replaceChildren(frag);
  }
}
if (typeof document !== "undefined") {
  pbpCaptureHintCodeChips(document);
  document.addEventListener("pbp:i18n-applied", () => {
    pbpRestoreHintCodeChips();
    pbpRefreshContextHelpScriptFamilies(document);
  });
}

// Local-only support metadata. Records contain only an allowlisted integration
// id, a boolean, a categorical code and a timestamp — never endpoints,
// credentials, account names or response text. The write tail prevents two
// simultaneous connection tests from losing each other's read-modify-write.
const PBP_CONNECTION_HEALTH_KEY = "_connectionHealthV1";
const PBP_CONNECTION_HEALTH_IDS = new Set([
  "pinboard", "anki", "eudic",
  // @generated:ai-providers start (health-ids)
  "ai:gemini", "ai:openai", "ai:claude", "ai:deepseek", "ai:qwen", "ai:minimax", "ai:openrouter", "ai:groq", "ai:mistral", "ai:cohere", "ai:siliconflow", "ai:zhipu", "ai:kimi", "ai:ark", "ai:opencode", "ai:commandcode", "ai:ollamacloud", "ai:ollama", "ai:custom",
  // @generated:ai-providers end (health-ids)
]);
let _connectionHealthWriteTail = Promise.resolve();
// A custom provider list entry is admitted by its id pattern alone; the Set
// above stays the fixed allowlist for everything else.
function pbpConnectionHealthIdOk(id) {
  return PBP_CONNECTION_HEALTH_IDS.has(id) || /^ai:custom-[a-z0-9]{6}$/.test(id);
}

function pbpConnectionHealthMap(raw) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [id, value] of Object.entries(raw)) {
    if (!pbpConnectionHealthIdOk(id) || !value || typeof value !== "object") continue;
    if (typeof value.ok !== "boolean" || !Number.isFinite(value.checkedAt)) continue;
    const code = /^[a-z0-9_:-]{1,48}$/.test(String(value.code || "")) ? String(value.code) : "failed";
    out[id] = { ok: value.ok, code, checkedAt: value.checkedAt };
  }
  return out;
}

function pbpRecordConnectionHealth(id, ok, rawCode) {
  if (!pbpConnectionHealthIdOk(id)) return Promise.resolve(false);
  const code = /^[a-z0-9_:-]{1,48}$/.test(String(rawCode || "")) ? String(rawCode) : "failed";
  const run = _connectionHealthWriteTail.catch(() => { /* swallow-ok: recover previous write tail rejection */ }).then(async () => {
    try {
      const stored = await chrome.storage.local.get(PBP_CONNECTION_HEALTH_KEY);
      const map = pbpConnectionHealthMap(stored[PBP_CONNECTION_HEALTH_KEY]);
      map[id] = { ok: ok === true, code, checkedAt: Date.now() };
      await chrome.storage.local.set({ [PBP_CONNECTION_HEALTH_KEY]: map });
      if (typeof renderConnectionOverview === "function") {
        renderConnectionOverview().catch((e) => {
          console.warn("[connection-health] refresh failed:", e?.name, e?.message);
        });
      }
      return true;
    } catch (e) {
      console.warn("[connection-health] write failed:", e?.name, e?.message);
      return false;
    }
  });
  _connectionHealthWriteTail = run;
  return run;
}

// Drop one record (a deleted custom entry's ai:<id>) through the same serial
// tail, so it cannot interleave with a concurrent record and lose either.
// Resolves true when a record was removed.
function pbpForgetConnectionHealth(id) {
  const run = _connectionHealthWriteTail.catch(() => { /* swallow-ok: recover previous write tail rejection */ }).then(async () => {
    try {
      const stored = await chrome.storage.local.get(PBP_CONNECTION_HEALTH_KEY);
      const map = pbpConnectionHealthMap(stored[PBP_CONNECTION_HEALTH_KEY]);
      if (!Object.prototype.hasOwnProperty.call(map, id)) return false;
      delete map[id];
      await chrome.storage.local.set({ [PBP_CONNECTION_HEALTH_KEY]: map });
      return true;
    } catch (e) {
      console.warn("[connection-health] forget failed:", e?.name, e?.message);
      return false;
    }
  });
  _connectionHealthWriteTail = run;
  return run;
}

// Set only while pbpExpandOptionsAncestors flips a <details> open, and read by
// the delegated toggle listener further down: a navigation must not rewrite the
// collapse state the user has remembered.
let _pbpAccProgrammaticOpen = false;

// A closed <details> makes its contents UNREACHABLE, not merely scrolled past
// (content-visibility:hidden), so a jump into one focused and scrolled to
// nothing at all. Open every ancestor before measuring. Deliberately no
// pbpMotionMark(): the height transition AND its @starting-style entry both sit
// inside the .motion-toggle-gated rules, so an unmarked flip reveals instantly
// -- the right reading for a move the user did not initiate, and it also means
// the scroll below measures final geometry in this same frame.
function pbpExpandOptionsAncestors(target) {
  for (let node = target; node instanceof Element; node = node.parentElement) {
    if (node.matches("details")) {
      if (node.open) continue;
      // The details 'toggle' event is queued as a task, so the guard has to
      // outlive this call; a 0 ms timer runs after that queued task, the same
      // ordering pbpAccRestore's restoring flag relies on.
      _pbpAccProgrammaticOpen = true;
      node.open = true;
      setTimeout(() => { _pbpAccProgrammaticOpen = false; }, 0);
    }
  }
}

function pbpOpenOptionsTarget(panel, targetId) {
  const tab = document.querySelector(`.tab-btn[data-panel="${panel}"]`);
  if (!tab) return false;
  tab.click();
  requestAnimationFrame(() => {
    let target = targetId ? $id(targetId) : $id(`panel-${panel}`);
    if (!target) return;
    pbpExpandOptionsAncestors(target);
    // A target with no layout box swallows BOTH halves of the handoff: focus()
    // on a display:none element is a silent no-op that leaves the caret on
    // <body> (whose panel was just switched away), and scrollIntoView has
    // nothing to scroll to -- the click looks like it did nothing. That is not
    // hypothetical for the hard-coded connection-overview targets: options.css
    // now really enforces [hidden] (it used to lose to .btn's inline-flex),
    // #vocab-drive-connect is `hidden` exactly when Drive IS connected, and
    // renderDriveSyncPanel hides all three Drive buttons synchronously until the
    // status round trip returns -- so at this frame it has no box on EVERY
    // click. The search index guards its own side (!el.closest("[hidden]") when
    // it picks a section's target); this is the counterpart for every target
    // that is named at render time rather than found at search time.
    // Climb to the nearest rendered ancestor: scrolling the section into view
    // is the half that always works, and a container that happens to be
    // focusable gets the focus too.
    while (target && !target.getClientRects().length) target = target.parentElement;
    if (!target) return;
    const landing = target;
    if (typeof landing.focus === "function") {
      // The climb usually ends on a plain container (the Drive section's
      // wrapper), and focus() on one is a silent no-op -- the caret stays on
      // <body>, so the next Tab restarts at the top of a panel the reader did
      // not ask for. Borrow tabindex for exactly as long as it holds focus,
      // the same loan md-preview.js's imgFixMoveFocusOut makes.
      const borrowed = !landing.hasAttribute("tabindex");
      if (borrowed) landing.setAttribute("tabindex", "-1");
      landing.focus({ preventScroll: true });
      if (borrowed) landing.addEventListener("blur", () => landing.removeAttribute("tabindex"), { once: true });
    }
    pbpScrollIntoView(landing, { block: "center", behavior: "smooth" });
  });
  return true;
}

function _pbpConnectionHealthDate(ts) {
  try {
    return new Intl.DateTimeFormat(typeof uiLangToBCP47 === "function" ? uiLangToBCP47() : undefined, {
      dateStyle: "short", timeStyle: "short",
    }).format(new Date(ts));
  } catch (_) { /* swallow-ok: unsupported Intl locale falls back to default toLocaleString */ return new Date(ts).toLocaleString(); }
}

let _pbpAiPermissionMissing = false;
// Where "Set up AI" sends the user: the field that is actually missing (the
// current provider's key, re-read at click time), or Test Connection when only
// the origin grant is, else the provider picker as before.
function pbpAiSetupTarget() {
  const provider = $id("opt-ai-provider")?.value || "gemini";
  // Every custom entry shares the "custom" panel's controls.
  const dom = pbpOptAiDomId(provider);
  let configured = true;
  try { configured = hasAIKey(pbpLiveAiSettingsSnapshot(provider)); }
  catch (e) { console.warn("[options] AI key check failed:", e?.name, e?.message); }
  const id = !configured ? `opt-${dom}-key`
    : (_pbpAiPermissionMissing ? `test-${dom}` : "opt-ai-provider-btn");
  return $id(id) ? id : "opt-ai-provider-btn";
}

// The two Private switches only reach Pinboard saves (Karakeep has no private
// flag; linkding's sharing has its own control), so off Pinboard the rows are
// hidden whole. The stored values are untouched and return with Pinboard.
function pbpSyncPinboardOnlyRows(service) {
  for (const id of ["opt-private-default", "opt-private-incognito"]) {
    const row = document.getElementById(id)?.closest(".pref-row");
    if (row) row.hidden = service !== "pinboard";
  }
}
// Services whose latest Connect failed. The saved connection (if any) is
// untouched by that, so the overview says the previous one is still in use.
// Cleared by a success, a Disconnect, or the form returning to what is saved.
const pbpConnectFailed = new Set();
async function renderConnectionOverview() {
  const host = $id("connection-health");
  if (!host || typeof pbpLiveAiSettingsSnapshot !== "function") return;
  const provider = $id("opt-ai-provider")?.value || "gemini";
  const liveAi = pbpLiveAiSettingsSnapshot(provider);
  let stored = {};
  try { stored = await chrome.storage.local.get([PBP_CONNECTION_HEALTH_KEY, "vocabDriveConnected"]); }
  catch (e) { console.warn("[connection-health] read failed:", e?.name, e?.message); }
  const health = pbpConnectionHealthMap(stored[PBP_CONNECTION_HEALTH_KEY]);
  const permissionFor = async (query) => {
    if (!query) return null;
    try { return await chrome.permissions.contains(query); }
    catch (e) {
      console.warn("[connection-health] permission read failed:", e?.name, e?.message);
      return null;
    }
  };
  let aiConfigured = false;
  let aiPattern = "";
  try {
    aiConfigured = hasAIKey(liveAi);
    if (aiConfigured) aiPattern = _aiTargetOriginPattern(liveAi);
  } catch (e) { console.warn("[connection-health] AI origin check failed:", e?.name, e?.message); }
  const ankiPort = $id("dict-anki-port")?.value.trim() || "";
  const [aiPermission, driveIdentity, driveHost, ankiPermission, eudicPermission] = await Promise.all([
    permissionFor(aiPattern ? { origins: [aiPattern] } : null),
    permissionFor({ permissions: ["identity"] }),
    permissionFor({ origins: ["https://www.googleapis.com/*"] }),
    permissionFor(ankiPort && typeof pbpAnkiEndpointFor === "function"
      ? { origins: [pbpEndpointOriginPattern(pbpAnkiEndpointFor(ankiPort))] } : null),
    permissionFor($id("dict-eudic-token")?.value.trim() && typeof PBP_EUDIC_ENDPOINT !== "undefined"
      ? { origins: [pbpEndpointOriginPattern(PBP_EUDIC_ENDPOINT)] } : null),
  ]);
  const drivePermission = driveIdentity === false || driveHost === false
    ? false : (driveIdentity === true && driveHost === true ? true : null);
  // Every switch that spends AI -- the Reader's indented controls, the
  // shortcut and Batch Save auto tags/summaries, auto tags on popup open --
  // is inert while pbpAiAvailable() is false (md-ai-core.js), and the page
  // used to say so only in the Reader. Each [data-ai-unavailable] block lists
  // the switches it speaks for and sits right under them, so flipping one on
  // shows the warning at the moment of the choice without moving the switch
  // under the pointer. Same two factors the AI row below reports, because a
  // key WITHOUT the origin grant fails just as silently as no key at all.
  // Three deliberate silences: every listed switch being off is a choice, not
  // a fault; `aiPermission === null` means the query failed or no origin could
  // be derived, so the answer is unknown and a warning there would be a false
  // alarm; and #opt-selection-trigger is out of scope -- it drives the non-AI
  // dictionary too (md-ask.js, md-highlight.js). A listed switch missing from
  // the page counts as on, as the Reader master switch always did.
  // This sits after the early return above rather than before it: both factors
  // are only known past it (liveAi needs pbpLiveAiSettingsSnapshot, the grant
  // needs the awaits above), and the return only fires on a page that carries
  // neither #connection-health nor these hints.
  const aiDead = !aiConfigured || aiPermission === false;
  let aiSwitchOn = false;
  for (const block of document.querySelectorAll("[data-ai-unavailable]")) {
    const ids = block.dataset.aiUnavailable.split(/\s+/).filter(Boolean);
    const on = ids.some((id) => $id(id)?.checked !== false);
    if (on) aiSwitchOn = true;
    block.hidden = !(aiDead && on);
  }
  // The provider panel's own half of that warning. "Set up AI" lands here, so
  // it says which of the two factors is missing; same silence when every AI
  // switch is off. The grant only comes from Test Connection's click.
  _pbpAiPermissionMissing = aiConfigured && aiPermission === false;
  const providerNote = $id("ai-provider-unavailable");
  if (providerNote) {
    providerNote.hidden = !(aiDead && aiSwitchOn);
    if (!providerNote.hidden) {
      providerNote.querySelector("p").textContent = t(aiConfigured ? "aiProviderAccessMissing" : "aiProviderKeyMissing");
    }
  }
  const deepseekSrcOn = $id("opt-ai-src-deepseek")?.checked === true;
  const deepseekVoiceOn = $id("opt-reader-voice-input")?.checked === true;
  const dictTtsVal = $id("dict-tts-voice")?.value || "browser";
  const deepseekTtsOn = dictTtsVal === "stella" || dictTtsVal === "tide";
  const deepseekKeyReady = !!($id("opt-deepseek-key")?.value.trim() || $id("opt-deepseek-tools-key")?.value.trim());
  const showDeepseekToolsRow = provider !== "deepseek"
    && (deepseekSrcOn || deepseekVoiceOn || deepseekTtsOn || deepseekKeyReady);
  const deepseekPerm = (deepseekSrcOn || deepseekVoiceOn || deepseekTtsOn || showDeepseekToolsRow)
    && deepseekKeyReady && typeof PBP_DEEPSEEK_FETCH_ORIGIN_PATTERN === "string"
    ? await permissionFor({ origins: [PBP_DEEPSEEK_FETCH_ORIGIN_PATTERN] })
    : null;
  for (const [on, noteId, btnId, keyMissingKey, accessMissingKey] of [
    [deepseekSrcOn, "deepseek-fetch-unavailable", "deepseek-fetch-setup-btn", "deepseekFetchKeyMissingHint", "deepseekFetchAccessMissingHint"],
    [deepseekVoiceOn, "deepseek-voice-unavailable", "deepseek-voice-setup-btn", "deepseekVoiceKeyMissingHint", "deepseekVoiceAccessMissingHint"],
    [deepseekTtsOn, "deepseek-tts-unavailable", "deepseek-tts-setup-btn", "deepseekTtsKeyMissingHint", "deepseekTtsAccessMissingHint"],
  ]) {
    const noteEl = $id(noteId);
    if (!noteEl) continue;
    const dead = on && (!deepseekKeyReady || deepseekPerm === false);
    noteEl.hidden = !dead;
    if (dead) {
      const msgEl = noteEl.querySelector("p");
      const btnEl = $id(btnId);
      const btnKey = deepseekKeyReady ? "deepseekFetchGrantBtn" : "deepseekFetchSetupBtn";
      if (msgEl) msgEl.textContent = t(deepseekKeyReady ? accessMissingKey : keyMissingKey);
      if (btnEl) { btnEl.setAttribute("data-i18n", btnKey); btnEl.textContent = t(btnKey); }
    }
  }
  const selectedService = document.querySelector('input[name="bookmark-service"]:checked')?.value || "pinboard";
  const bookmarkQuery = Object.fromEntries(PBP_BOOKMARK_SETTING_KEYS.map((key) => [key, SETTINGS_DEFAULTS[key]]));
  const bookmarkSettings = await pbpReadSettingsWithSecrets(bookmarkQuery, { useChosenBookmarkService: true });
  const bookmarkConnection = pbpBookmarkConnection({...bookmarkSettings,bookmarkService:selectedService});
  const selfHosted = selectedService !== "pinboard";
  const connectFailedHere = selfHosted && pbpConnectFailed.has(selectedService);
  const items = [
    { id: selectedService, name: pbpBookmarkServiceLabel({bookmarkService:selectedService}), panel: "general",
      target: selfHosted ? "connect-" + selectedService : "test-pinboard-token",
      configured: selfHosted ? !!bookmarkConnection.account : pbpIsValidTokenFormat($id("opt-pinboard-token")?.value.trim() || "") === true,
      connected: selfHosted && !!bookmarkConnection.account,
      previousKept: connectFailedHere && !!bookmarkConnection.account,
      permission: selfHosted ? await permissionFor(bookmarkConnection.baseUrl ? {origins:[pbpEndpointOriginPattern(bookmarkConnection.baseUrl)]} : null) : true },
    { id: `ai:${provider}`, name: $id("opt-ai-provider")?.selectedOptions?.[0]?.textContent?.trim() || provider,
      panel: "ai", target: `test-${pbpOptAiDomId(provider)}`, configured: aiConfigured, permission: aiPermission },
    ...(showDeepseekToolsRow ? [{
      id: "ai:deepseek",
      name: t("deepseekToolsConnectionName"),
      panel: "ai",
      target: deepseekKeyReady ? "test-deepseek-tools" : "opt-deepseek-tools-key",
      configured: deepseekKeyReady,
      needsKeyWarn: !deepseekKeyReady && (deepseekSrcOn || deepseekVoiceOn || deepseekTtsOn),
      permission: deepseekPerm,
    }] : []),
    { id: "drive", name: "Google Drive", panel: "storage", target: "vocab-drive-connect",
      connected: stored.vocabDriveConnected === true, permission: drivePermission },
    // The port input ships a default ("8765"), so a non-empty field proves
    // nothing -- reading it as configuration put every user who never touched
    // Anki into the red "permission missing" state. Evidence of actual use is
    // the loopback grant or a recorded test, both reachable only from the
    // Vocabulary panel's Anki buttons; same shape as the Drive row above.
    { id: "anki", name: "AnkiConnect", panel: "vocab", target: "vocab-anki-test-btn",
      configured: ankiPermission === true || !!health.anki, permission: ankiPermission },
    { id: "eudic", name: "Eudic", panel: "vocab", target: "vocab-eudic-test-btn",
      configured: !!$id("dict-eudic-token")?.value.trim(), permission: eudicPermission },
  ];
  // A late connection test can refresh these rows while the keyboard
  // is already here. Sample focus after the reads, just before removal.
  const focused = document.activeElement;
  const rowIndex = Array.from(host.children).indexOf(focused);
  host.replaceChildren();
  // Rows the user has to act on: a missing grant, a failed last test, a warning
  // tier, plus Pinboard itself while no valid token is set (nothing works
  // without it). "Not configured" on an optional service is a choice, not a fault.
  let issues = 0;
  let okRows = 0;
  for (const item of items) {
    const record = health[item.id];
    let stateKey = "connectionNeverTested", stateClass = "pending", stamp = "";
    if (item.id === "drive") {
      if (!item.connected) stateKey = "connectionNotConnected";
      else if (item.permission === false) {
        stateKey = "connectionPermissionMissing";
        stateClass = "bad";
      } else {
        stateKey = "connectionConnected";
        stateClass = "ok";
      }
    } else if (!item.configured) {
      // Pinboard is the one row nothing works without: say what is missing
      // in the warning tier instead of the optional services' neutral
      // "Not configured" -- on a fresh install it was the only row the red
      // header count referred to, and it looked exactly like the rest.
      if (item.id === "pinboard") {
        stateKey = "connectionTokenNeeded";
        stateClass = "warn";
      } else if (item.id === "karakeep" || item.id === "linkding") {
        // A self-hosted service is joined by Connect (URL + token + grant),
        // not by a bare token, so "Token needed" named the wrong step.
        stateKey = "connectionNotConnected";
        stateClass = "warn";
      } else if (item.needsKeyWarn) {
        stateKey = "connectionNotConfigured";
        stateClass = "warn";
      } else {
        stateKey = "connectionNotConfigured";
      }
    } else if (item.permission === false) {
      stateKey = "connectionPermissionMissing";
      stateClass = "bad";
    } else if (item.previousKept) {
      // The latest Connect failed but the saved connection is untouched and
      // still the one in use: "no problems" would hide the failure.
      stateKey = "connectionPreviousStillActive";
      stateClass = "warn";
    } else if (item.connected) {
      stateKey = "connectionConnected";
      stateClass = "ok";
    } else if (record) {
      // A provider that answered while its Reader model override did not
      // (options-connectivity.js records ok:true + "override_bad") is not down:
      // popup tags and summaries, background quick-save, Batch and tag
      // governance all still run on its configured model. Its own warning tier
      // keeps that row from reading "this API key is broken" (K96).
      const overrideOnly = record.ok && record.code === "override_bad";
      stateKey = overrideOnly ? "connectionOverrideFailed"
        : (record.ok ? "connectionLastSuccess" : "connectionLastFailure");
      stateClass = overrideOnly ? "warn" : (record.ok ? "ok" : "bad");
      stamp = _pbpConnectionHealthDate(record.checkedAt);
    }
    const button = document.createElement("button");
    button.type = "button";
    button.className = "connection-health-row";
    button.dataset.healthId = item.id;
    button.addEventListener("click", () => pbpOpenOptionsTarget(item.panel, item.target));
    const name = document.createElement("span");
    name.className = "connection-health-name";
    name.textContent = item.name;
    const state = document.createElement("span");
    state.className = `connection-health-state ${stateClass}`;
    const label = stamp ? t(stateKey, stamp) : t(stateKey);
    const start = stamp ? label.indexOf(stamp) : -1;
    if (start < 0) state.textContent = label;
    else {
      // Group only the timestamp. Word order and punctuation belong to the locale.
      const date = document.createElement("span");
      date.textContent = stamp;
      state.append(label.slice(0, start), date, label.slice(start + stamp.length));
    }
    button.append(name, state);
    host.appendChild(button);
    if (stateClass === "bad" || stateClass === "warn") issues++;
    if (stateClass === "ok") okRows++;
  }
  if (rowIndex >= 0) {
    const same = Array.from(host.children).find(row => row.dataset.healthId === focused.dataset.healthId);
    (same || host.children[rowIndex] || host.lastElementChild)?.focus();
  }
  const tokenMissing = !items[0].configured;
  _pbpConnectionOverviewSummary(issues, { tokenMissing, okRows });
  const nextAi = $id("onboard-next-ai");
  if (nextAi) nextAi.hidden = tokenMissing || aiConfigured;
}

// The overview is the one place that answers "does this work?", so its closed
// header carries the count, and a page that needs attention opens it -- once,
// and only while the user has never chosen a state for it themselves (the
// remembered pp-acc entry wins; the programmatic flag keeps this open from
// being remembered as their choice).
// A fresh install's only "issue" is the missing token: name that step in
// neutral ink instead of a red count before the user has done anything; red
// stays for real failures and missing grants. With nothing to fix the header
// says so -- but only once something has actually worked (an ok row), since
// "no problems" over a page of untested services would claim too much.
function _pbpConnectionOverviewSummary(issues, { tokenMissing = false, okRows = 0 } = {}) {
  const det = $id("acc-connection-overview");
  const stateEl = $id("connection-overview-state");
  if (stateEl) {
    const onlyToken = tokenMissing && issues === 1;
    stateEl.textContent = onlyToken ? t("connectionSummaryTokenNeeded")
      : issues ? t("connectionSummaryIssues", String(issues))
        : okRows ? t("connectionSummaryNoIssues") : "";
    stateEl.classList.toggle("bad", issues > 0 && !onlyToken);
  }
  if (!det || !issues || det.open || det.dataset.autoOpened) return;
  let remembered;
  try { remembered = (JSON.parse(localStorage.getItem("pp-acc")) || {})["connection-overview"]; } catch (_) { /* swallow-ok: corrupt or unavailable localStorage disclosure state */ }
  if (typeof remembered === "boolean") return;
  det.dataset.autoOpened = "1";
  _pbpAccProgrammaticOpen = true;
  det.open = true;
  setTimeout(() => { _pbpAccProgrammaticOpen = false; }, 0);
}

// Case folding must be locale-independent: a bare toLocaleLowerCase() follows
// the HOST locale, so on tr/az it folds ASCII "I" to dotless "ı" on the index
// side while the typed "i" stays U+0069 -- and pbpSearchSettings is a plain
// substring match, so one divergent character loses the whole entry. Same
// normalization library-vocab.js's pbpVocabSearchText settled on.
function _pbpSettingsSearchText(value) {
  return String(value || "").normalize("NFKC").replace(/\s+/g, " ").trim()
    .toLowerCase().replace(/i\u0307/g, "i");
}

function pbpBuildSettingsSearchIndex(root = document) {
  const entries = [];
  const seen = new Set();
  // Section names (<summary>) are deduped on TEXT ALONE
  // within a panel, because the id-bearing key below treats one heading spelled
  // twice as two rows and the user reads the same line listed twice. The Tags
  // panel used to do exactly that -- an <h2 class="section-title"> and the
  // <summary> of #tag-gov-lowcount both carried tagGovLowCountTitle -- until
  // the duplicate <h2> was deleted (the <summary> is the section header on its
  // own). This stays as the general guard: nothing stops the next panel from
  // repeating a heading, and the two copies would again resolve to DIFFERENT
  // targets, so a text-only key is what catches them.
  // The surviving row keeps the STRONGER target of the two: a heading that owns
  // no control falls back to the panel's first one -- a jump to the top of the
  // panel -- while a <summary> knows its own section's control. Value, not
  // entry, so the row already in `entries` is the one upgraded.
  const seenText = new Map();
  for (const panelEl of root.querySelectorAll('.panel[id^="panel-"]')) {
    const panel = panelEl.id.slice("panel-".length);
    const tab = root.querySelector(`.tab-btn[data-panel="${panel}"]`);
    const panelLabel = (tab?.textContent || panelEl.querySelector("h2")?.textContent || panel)
      .replace(/\s+/g, " ").trim();
    // weakTarget: the id came from the panel-wide fallback (this panel's first
    // control), not from anything the text names -- the only target a section
    // name is allowed to overwrite.
    const add = (text, targetId, sectionName, weakTarget, isHint, owner, section) => {
      const clean = String(text || "").replace(/\s+/g, " ").trim();
      if (!clean) return;
      const textKey = `${panel}\n${clean}`;
      const prior = seenText.get(textKey);
      // A weak row is one whose target nothing in the text named -- the panel's
      // own fallback -- so it says no more than a row already listing that text
      // does: fold it in either direction rather than printing the line twice.
      // That is what collapses the AI panel's fifteen identical "Model" rows,
      // whose targets the [hidden] guard below degrades to weak, and it keeps
      // the survivor pointed at the one control the reader can see whichever
      // provider is selected (the degraded rows come first in DOM order
      // whenever the selected block is not the first one).
      if (prior && (sectionName || weakTarget || prior.weak)) {
        if (targetId && !weakTarget && prior.weak) { prior.entry.targetId = targetId; prior.weak = false; }
        return;
      }
      const key = `${panel}\n${targetId || ""}\n${clean}`;
      if (seen.has(key)) return;
      seen.add(key);
      const entry = { panel, panelLabel, text: clean, searchText: _pbpSettingsSearchText(`${panelLabel} ${clean}`), targetId: targetId || "" };
      if (isHint) entry.hint = true;
      if (isHint && owner) entry.owner = owner;
      if (section && section !== clean && section !== panelLabel) entry.section = section;
      if (!prior) seenText.set(textKey, { entry, weak: !!weakTarget });
      entries.push(entry);
    };
    // The panel-wide fallback: its first control that the reader can actually
    // reach. A [hidden] one is no target at all (see the degrade below), and
    // one without an id resolves to nothing.
    let panelFallback = null;
    const panelFallbackId = () => (panelFallback ??= [...panelEl.querySelectorAll("input,select,textarea,button")]
      .find((el) => el.id && !el.closest("[hidden]"))?.id || "");
    add(panelLabel, panelFallbackId(), false, true);
    // <summary> carries the name of a whole collapsed section (the offline
    // dictionaries, Google Drive sync, the Send-to cards); without it the user
    // cannot search for the heading they are looking straight at. The
    // context-help toggles are summaries too, but their only content is an
    // icon span, so add() drops them on the empty-text guard.
    // button > [data-i18n]: a button whose visible label lives on a direct
    // child span rather than the button itself (an icon span + a label span,
    // so applyI18n's textContent write can update the label without wiping
    // the icon -- #tag-gov-ai-btn / #tag-gov-refresh). A bare `button`
    // selector would also catch the per-row "Merge into X" / "Ignore"
    // buttons options.js builds at render time, but those set textContent
    // directly and carry no data-i18n anywhere, on themselves or a child, so
    // neither this nor `button[data-i18n]` ever matches them.
    // .pick-desc: a radio option's always-visible helper line (U7). It is
    // help copy, found like a .hint and shown under its option's name.
    for (const node of panelEl.querySelectorAll("h2,h3,label,.hint,.pick-desc,button[data-i18n],summary,button > [data-i18n]")) {
      // data-search-skip: a live readout, not a heading or a control's label
      // (#tag-gov-overview: "27 tags · 3,412 uses" -- resolves to no target
      // and would otherwise print as a dead row).
      if (node.closest("[data-search-skip]")) continue;
      // Help copy the page keeps [hidden] is not on screen: a service-only
      // note, a validation message, a line inside another provider's form.
      // Listing it sends the reader to words they cannot find. render() rebuilds
      // the index per search, so a line is found as soon as it shows. Only help
      // copy leaves: a setting's name stays searchable (see the degrade below).
      if (node.matches(".hint, .pick-desc") && node.closest("[hidden]")) continue;
      let target = "";
      let weak = false;
      const isSectionName = node.matches("summary");
      const isHelpCopy = node.matches(".hint, .pick-desc");
      const labelledButton = node.parentElement?.tagName === "BUTTON" ? node.parentElement : null;
      // A radio group's name (an unbound label.bl.subhead, TH-1) jumps to the
      // first addressable control inside the group it names.
      if (node.matches("label")) target = node.htmlFor || node.querySelector("input,select,textarea,button")?.id ||
        (node.id && panelEl.querySelector(`[role="radiogroup"][aria-labelledby~="${node.id}"] input[id]`)?.id) || "";
      // A section name owns no control of its own: aim at the first control in
      // the <details> it opens (pbpOpenOptionsTarget expands the ancestors on
      // the way in), falling back to the body itself when it holds none.
      else if (isSectionName) {
        const body = node.parentElement;
        // Skip controls the page keeps [hidden] for state reasons (the Drive
        // buttons before a connection, a Delete for a pack never imported):
        // focusing or scrolling to a display:none element is a silent no-op.
        // A COLLAPSED disclosure is a different thing entirely -- it carries no
        // [hidden], and opening it is exactly what the jump does.
        const controls = body ? [...body.querySelectorAll("input,select,textarea,button")] : [];
        target = controls.find((el) => el.id && !el.closest("[hidden]"))?.id
          || body?.id || node.nextElementSibling?.id || "";
      }
      else if (node.matches("button")) target = node.id;
      else if (labelledButton) target = labelledButton.id;
      // A hint resolves the control it explains through its row-model owner:
      // an entry block (.fg) or a preference row/group (.pref-row/.pref-group,
      // where 3a/3b moved every choice-help host). An action row's ? outside
      // any of those (the offline dictionaries' import rows) explains its
      // row's buttons.
      else if (isHelpCopy) target = (node.closest(".fg, .pref-row, .pref-group") || node.closest(".context-help-action-row"))
        ?.querySelector("input,select,textarea,button")?.id || "";
      else {
        target = node.id || "";
        if (!target) { target = panelFallbackId(); weak = true; }
      }
      // Every OTHER branch above names a control the text points at, and that
      // control may sit in a block the page keeps [hidden] -- fourteen of the
      // fifteen provider forms do, at every moment. Such a target swallows both
      // halves of the jump (focus() on a box-less element is a silent no-op,
      // scrollIntoView has nothing to scroll to), so pbpOpenOptionsTarget climbs
      // to the nearest rendered ancestor and the reader lands at the top of the
      // panel, looking at a different provider's form. The <summary> branch
      // already refuses those controls; this is the same rule for the rest.
      // Degrade rather than drop the row: the text stays searchable (a provider
      // name lives inside its own hidden block, and search is this page's only
      // cross-panel navigation), the jump lands on the control that GOVERNS the
      // block instead -- for the provider forms, the panel's first control is
      // the provider select -- and the weak flag lets add() fold the repeats
      // into the one row that names something visible. Never select the block
      // for the reader: changing a setting autosaves it.
      const named = target ? (typeof root.getElementById === "function" ? root.getElementById(target) : document.getElementById(target)) : null;
      if (named?.closest("[hidden]")) { target = panelFallbackId(); weak = true; }
      // A .switch choice row's label also holds its context-help <details>
      // (Ruling 36); the answer is indexed as its own .hint row, so the
      // label's row keeps just the label copy.
      let text = node.textContent;
      // A disclosure header's .summary-state is a live readout ("Not
      // imported", "On"), not part of the section's name.
      if (isSectionName && node.querySelector(".summary-state")) {
        const copy = node.cloneNode(true);
        copy.querySelectorAll(".summary-state").forEach((st) => st.remove());
        text = copy.textContent;
      }
      if (node.matches("label") && node.querySelector("details.context-help, .pick-desc")) {
        const copy = node.cloneNode(true);
        copy.querySelectorAll("details.context-help, .pick-desc").forEach((help) => help.remove());
        text = copy.textContent;
      }
      // A help paragraph is found by its words but shown under the name of
      // the setting it explains (pbpSearchSettings / render below): a result
      // row that is a whole paragraph of prose reads as noise.
      let owner = "";
      if (node.matches(".pick-desc")) {
        owner = (node.previousElementSibling?.textContent || "").replace(/\s+/g, " ").trim();
      } else if (node.matches(".hint")) {
        const host = node.closest(".context-help-host, .fg, .pref-row, .pref-group");
        const nameEl = host?.querySelector(".switch-text, .pick-text, label.bl, .bl, .section-title");
        if (nameEl && !nameEl.contains(node) && !node.contains(nameEl)) {
          const copy = nameEl.cloneNode(true);
          copy.querySelectorAll(".pick-desc").forEach((desc) => desc.remove());
          owner = copy.textContent.replace(/\s+/g, " ").trim();
        }
      }
      // The section a row sits in, shown after the panel name: the Quick
      // Actions panel lists the same switches under Quick Save and Read
      // Later, and without it the two results read identically.
      const section = node.closest("section.settings-section")?.querySelector(".section-title")
        ?.textContent.replace(/\s+/g, " ").trim() || "";
      add(text, target, isSectionName, weak, isHelpCopy, owner, section);
    }
  }
  return entries;
}

// Names first: a setting's label, a section heading or a button is what the
// reader is looking for, and a long explanatory hint that merely mentions the
// word ("anki" inside the credential-backup warning) used to top the list.
// Stable within each tier, so page order still decides among equals.
function pbpSearchSettings(index, query, limit = 10) {
  const normalized = _pbpSettingsSearchText(query);
  if (!normalized) return [];
  const terms = normalized.split(" ").filter(Boolean);
  const hits = (Array.isArray(index) ? index : [])
    .filter((entry) => terms.every((term) => entry.searchText.includes(term)));
  const names = hits.filter((entry) => !entry.hint);
  // A help hit that leads to a control a name hit already leads to adds a
  // second row for the same jump; the name row stands for both.
  const named = new Set(names.map((entry) => `${entry.panel}\n${entry.targetId}`));
  const hints = hits.filter((entry) => entry.hint && !(entry.targetId && named.has(`${entry.panel}\n${entry.targetId}`)));
  return [...names, ...hints].slice(0, Math.max(1, Number(limit) || 10));
}

function setupOptionsSearch() {
  const input = $id("options-search-input");
  const host = $id("options-search-results");
  if (!input || !host || input.dataset.searchWired === "1") return;
  input.dataset.searchWired = "1";
  // A click on the results' padding stays inside the search, without
  // adding an extra Tab stop before the first result.
  host.tabIndex = -1;
  const shell = input.closest(".options-search");
  const setVisible = (visible) => { host.hidden = !visible; };
  const clear = () => {
    input.value = "";
    host.replaceChildren();
    setVisible(false);
  };
  const render = () => {
    host.replaceChildren();
    const query = input.value.trim();
    if (!query) { setVisible(false); return; }
    // i18n can replace visible labels after the page's first paint when a
    // manual-locale mirror is stale. Rebuilding here keeps search aligned
    // with what the user currently sees and still never reads field values.
    const matches = pbpSearchSettings(pbpBuildSettingsSearchIndex(document), query);
    setVisible(true);
    if (!matches.length) {
      const empty = document.createElement("p");
      empty.className = "options-search-empty";
      empty.setAttribute("role", "status");
      empty.textContent = t("settingsSearchNoResults");
      host.appendChild(empty);
      return;
    }
    for (const entry of matches) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "options-search-result";
      const label = document.createElement("span");
      label.className = "options-search-result-label";
      // U+2026, not three ASCII dots: i18n-parity H15 holds every locale
      // message to one spelling of an ellipsis, and copy this file builds
      // renders beside that copy -- H15 only scans _locales, so nothing else
      // would catch the drift. The budget keeps the same 110 total.
      const shown = entry.owner || entry.text;
      label.textContent = shown.length > 110 ? shown.slice(0, 109) + "…" : shown;
      const panel = document.createElement("span");
      panel.className = "options-search-result-panel";
      panel.textContent = entry.section ? `${entry.panelLabel} › ${entry.section}` : entry.panelLabel;
      button.append(label);
      if (entry.owner) {
        const snippet = document.createElement("span");
        snippet.className = "options-search-result-snippet";
        // Open the excerpt on the matched words: the help line is shown only
        // because of them, and its first 80 characters rarely contain them.
        const firstTerm = query.toLowerCase().split(/\s+/).find(Boolean) || "";
        const at = firstTerm ? entry.text.toLowerCase().indexOf(firstTerm) : -1;
        const from = at > 24 ? at - 20 : 0;
        const excerpt = entry.text.slice(from);
        snippet.textContent = (from ? "…" : "") + (excerpt.length > 80 ? excerpt.slice(0, 79) + "…" : excerpt);
        button.append(snippet);
      }
      button.append(panel);
      button.addEventListener("click", () => {
        clear();
        pbpOpenOptionsTarget(entry.panel, entry.targetId);
      });
      host.appendChild(button);
    }
  };
  input.addEventListener("input", render);
  input.addEventListener("focus", () => { if (input.value.trim()) render(); });
  input.addEventListener("keydown", (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      clear();
    } else if (event.key === "Enter") {
      const first = host.querySelector(".options-search-result");
      if (first) { event.preventDefault(); first.click(); }
    } else if (event.key === "ArrowDown") {
      const first = host.querySelector(".options-search-result");
      if (first) { event.preventDefault(); first.focus(); }
    }
  });
  // The input hands focus to the first result and the chain used to end there:
  // no arrow keys, no Escape, only Tab out. Delegated because render() rebuilds
  // every result button on each keystroke. Wrapping matches the tab strip's own
  // ArrowUp/ArrowDown handler. No aria-expanded on the input: it is a plain
  // <input type="search">, where that attribute is not valid ARIA, and turning
  // the list into a real listbox would cost the two-line result buttons.
  host.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      clear();
      input.focus();
      return;
    }
    const current = event.target.closest?.(".options-search-result");
    if (!current) return;
    const items = [...host.querySelectorAll(".options-search-result")];
    const at = items.indexOf(current);
    let n = -1;
    if (event.key === "ArrowDown") n = (at + 1) % items.length;
    else if (event.key === "ArrowUp") n = (at - 1 + items.length) % items.length;
    else if (event.key === "Home") n = 0;
    else if (event.key === "End") n = items.length - 1;
    else return;
    event.preventDefault();
    items[n]?.focus();
  });
  shell?.addEventListener("focusout", (event) => {
    if (event.relatedTarget) {
      if (!shell.contains(event.relatedTarget)) setVisible(false);
      return;
    }
    // Switching windows also sends focusout with no destination. Let
    // focus settle before deciding whether the user left the search.
    setTimeout(() => { if (!shell.contains(document.activeElement)) setVisible(false); }, 0);
  });
  document.addEventListener("pointerdown", (event) => {
    if (shell && !shell.contains(event.target)) setVisible(false);
  });
}

async function pbpBuildSanitizedDiagnostics() {
  const check = (id) => $id(id)?.checked === true;
  const provider = $id("opt-ai-provider")?.value || "gemini";
  const liveAi = typeof pbpLiveAiSettingsSnapshot === "function"
    ? pbpLiveAiSettingsSnapshot(provider) : { aiProvider: provider };
  const contains = async (query) => {
    try { return await chrome.permissions.contains(query); }
    catch (e) {
      console.warn("[diagnostics] permission read failed:", e?.name, e?.message);
      return null;
    }
  };
  let aiPattern = "";
  try { if (hasAIKey(liveAi)) aiPattern = _aiTargetOriginPattern(liveAi); }
  catch (e) { console.warn("[diagnostics] AI origin check failed:", e?.name, e?.message); }
  const ankiPort = $id("dict-anki-port")?.value.trim() || "";
  const ankiPattern = ankiPort && typeof pbpAnkiEndpointFor === "function"
    ? pbpEndpointOriginPattern(pbpAnkiEndpointFor(ankiPort)) : "";
  const eudicPattern = $id("dict-eudic-token")?.value.trim() && typeof PBP_EUDIC_ENDPOINT !== "undefined"
    ? pbpEndpointOriginPattern(PBP_EUDIC_ENDPOINT) : "";
  const bytes = async (area, name) => {
    try { return await area.getBytesInUse(null); }
    catch (e) {
      console.warn(`[diagnostics] ${name} usage read failed:`, e?.name, e?.message);
      return null;
    }
  };
  // navigator.storage.estimate() is the only view onto IndexedDB footprint
  // (pbp-ai-cache/pbp-dict-packs/pbp-vocab) -- getBytesInUse above only ever
  // covers the three chrome.storage areas. usageDetails.indexedDB is a
  // Chrome-only extra the spec does not guarantee, so it's omitted rather
  // than written as a misleading 0 when the browser doesn't provide it.
  const storageEstimate = async () => {
    try {
      if (typeof navigator.storage?.estimate !== "function") return null;
      const e = await navigator.storage.estimate();
      return {
        usage: typeof e.usage === "number" ? e.usage : undefined,
        quota: typeof e.quota === "number" ? e.quota : undefined,
        indexedDB: e.usageDetails && typeof e.usageDetails.indexedDB === "number"
          ? e.usageDetails.indexedDB : undefined,
      };
    } catch (error) {
      console.warn("[diagnostics] storage.estimate failed:", error?.name, error?.message);
      return null;
    }
  };
  let local = {};
  try {
    local = await chrome.storage.local.get([
      PBP_CONNECTION_HEALTH_KEY, "vocabDriveConnected", "offlineQueue", "batch_progress",
    ]);
  } catch (e) { console.warn("[diagnostics] state read failed:", e?.name, e?.message); }
  const health = pbpConnectionHealthMap(local[PBP_CONNECTION_HEALTH_KEY]);
  const progress = local.batch_progress && typeof local.batch_progress === "object" ? local.batch_progress : null;
  const knownBatchErrors = new Set(["cancelled", "interrupted", "account_changed", "not_logged_in"]);
  const batchError = !progress?.error ? null : (knownBatchErrors.has(progress.error) ? progress.error : "failed");
  const [identity, aiHost, driveApi, ankiHost, eudicHost, localBytes, syncBytes, sessionBytes,
    storageEst, aiCacheStats, ocrDocsStats, recentErrors] = await Promise.all([
    contains({ permissions: ["identity"] }),
    aiPattern ? contains({ origins: [aiPattern] }) : Promise.resolve(null),
    contains({ origins: ["https://www.googleapis.com/*"] }),
    ankiPattern ? contains({ origins: [ankiPattern] }) : Promise.resolve(null),
    eudicPattern ? contains({ origins: [eudicPattern] }) : Promise.resolve(null),
    bytes(chrome.storage.local, "local"), bytes(chrome.storage.sync, "sync"),
    bytes(chrome.storage.session, "session"),
    storageEstimate(),
    typeof pbpAiCacheStats === "function" ? pbpAiCacheStats() : Promise.resolve(null),
    typeof pbpOcrDocsMeasure === "function" ? pbpOcrDocsMeasure() : Promise.resolve(null),
    typeof pbpReadDiagErrors === "function" ? pbpReadDiagErrors() : Promise.resolve([]),
  ]);
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    extension: { version: chrome.runtime.getManifest().version },
    browser: { userAgent: navigator.userAgent, language: navigator.language },
    configuration: {
      settingsSync: check("opt-sync-enabled"), credentialSync: check("opt-sync-api-keys"),
      pinboardConfigured: pbpIsValidTokenFormat($id("opt-pinboard-token")?.value.trim() || "") === true,
      aiProvider: provider, aiConfigured: typeof hasAIKey === "function" ? hasAIKey(liveAi) : false,
      // Same evidence as the connection overview: the port default is not
      // configuration, so only a granted loopback origin or a recorded test
      // counts.
      driveConnected: local.vocabDriveConnected === true,
      ankiConfigured: ankiHost === true || !!health.anki,
      eudicConfigured: !!$id("dict-eudic-token")?.value.trim(),
    },
    features: {
      offlineQueue: check("offline-queue-enabled"), popupAiTags: check("opt-ai-auto-tags"),
      batchAiTags: check("batch-ai-tags"), batchAiSummary: check("batch-ai-summary"),
      readerAi: check("opt-preview-ai-enabled"), readerSkim: check("opt-preview-skim"),
      vocabularyEcho: check("dict-echo-enabled"), wayback: check("opt-wayback-enabled"),
    },
    permissions: { identity, aiHost, driveApi, ankiHost, eudicHost },
    storage: {
      localBytes, syncBytes, sessionBytes,
      // Each key spread in individually (not one `storageEst ? {...} : {}`
      // block): a partial/malformed estimate() result must not leave an
      // own key with an `undefined` value sitting on the object.
      ...(storageEst?.usage !== undefined ? { usage: storageEst.usage } : {}),
      ...(storageEst?.quota !== undefined ? { quota: storageEst.quota } : {}),
      ...(storageEst?.indexedDB !== undefined ? { indexedDB: storageEst.indexedDB } : {}),
    },
    // Counts only -- pbpAiCacheStats() never returns a key, since dict2_/
    // dictctx2_ keys embed the looked-up word and summary_owner_ embeds
    // the bookmark account and URL.
    aiCache: aiCacheStats,
    ocrDocs: ocrDocsStats,
    state: {
      offlineQueueCount: Array.isArray(local.offlineQueue) ? local.offlineQueue.length : 0,
      batch: progress ? {
        running: progress.running === true, done: progress.done === true,
        processed: Math.max(0, Number(progress.i) || 0), total: Math.max(0, Number(progress.total) || 0),
        error: batchError,
      } : null,
      connectionHealth: health,
      recentErrors,
    },
  };
}

// Route every Pinboard call through the SW's single rate-limit queue
// (roadmap #23; the popup has done this since the 401-dialog fix). Running a
// second _pinboardQueue in this page raced the SW over the shared
// _pbRateLimitTs slot (the code below even attributed stray 429s to that
// collision) and lost the SW proxy's 401 protection: a token revoked mid-
// governance would have popped Chrome's NATIVE basic-auth dialog from this
// page's own fetch. Function declarations are writable globals, so the
// reassignment cleanly shadows shared.js's direct-fetch pair. timeoutMs
// rides along — tag governance reads posts/all-sized payloads with 30s.
function _pbpOptionsProxyPinboardFetch(url, options, immediate) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({
      type: "pinboard_api_call",
      url,
      immediate: immediate === true,
      timeoutMs: options && options.timeoutMs,
    }).then(resp => {
      if (!resp) { reject(new Error("no background response")); return; }
      resolve({
        ok: resp.ok,
        status: resp.status,
        json: () => pbpParseJsonText(resp.text),
        text: () => Promise.resolve(resp.text || "")
      });
    }).catch(reject);
  });
}
pinboardFetch = function(url, options) {
  return _pbpOptionsProxyPinboardFetch(url, options, false);
};
pinboardFetchImmediate = function(url, options) {
  return _pbpOptionsProxyPinboardFetch(url, options, true);
};

function pbpExactOriginPermissionSnapshot(origins) {
  const exact = [];
  for (const pattern of Array.isArray(origins) ? origins : []) {
    try {
      const url = new URL(pattern);
      if ((url.protocol === "https:" || url.protocol === "http:") &&
          url.hostname && !url.hostname.includes("*") &&
          !url.username && !url.password && url.pathname === "/*" &&
          !url.search && !url.hash && !exact.includes(pattern)) exact.push(pattern);
    } catch (_) { /* swallow-ok: non-URL permission pattern skipped */ }
  }
  return exact;
}

async function pbpRevokeLegacyAllSitesPermission(permissionApi) {
  const wildcard = "*://*/*";
  const granted = await permissionApi.getAll();
  const snapshot = pbpExactOriginPermissionSnapshot(granted && granted.origins);
  await permissionApi.remove({ origins: [wildcard] });
  if (snapshot.length) {
    try { await permissionApi.request({ origins: snapshot }); } catch (e) { console.warn("[options] permission re-request failed:", e?.name); }
  }

  const missing = [];
  for (const origin of snapshot) {
    try {
      if (!(await permissionApi.contains({ origins: [origin] }))) missing.push(origin);
    } catch (_) { /* swallow-ok: failed contains check treats origin as missing */ missing.push(origin); }
  }
  let wildcardAbsent = false;
  try { wildcardAbsent = !(await permissionApi.contains({ origins: [wildcard] })); } catch (e) { console.warn("[options] wildcard contains check failed:", e?.name); }
  if (!wildcardAbsent) missing.push(wildcard);
  return { ok: wildcardAbsent && missing.length === 0, missing, wildcardAbsent };
}

// Persist overlay CSS without touching UI state. Callers own the one status
// message shown to the user; import callers can still observe genuine errors.
async function saveOverlayWithFallback(value) {
  const ssl = (typeof globalThis !== "undefined" && globalThis.__pbpTestSyncSetLarge)
    ? globalThis.__pbpTestSyncSetLarge : syncSetLarge;
  // Oversize CSS (legacy themes/imports predating the 50 KB form gate) must
  // never be refused on a restore path — but the 50 KB cap is a SYNC-area
  // policy. When settings sync is off, the local area stores the value
  // directly (no per-item limit) and the local-route readers never consult
  // the fallback key, so the fallback write would make the CSS invisible;
  // fall through to the normal path there. The form path still rejects
  // oversize input via pbpSaveOptionsSnapshot's assertOverlay.
  if (pbpOverlayByteLength(value) > OVERLAY_BYTE_LIMIT &&
      (await getSettingsStorage()) !== chrome.storage.local) {
    // Deliberately a plain string, not a freshness record: this oversize CSS
    // exists nowhere else, so it must never be auto-dropped in favor of a
    // later foreign sync commit.
    await chrome.storage.local.set({ customOverlayCSS_localFallback: value });
    return { fellBackToLocal: true };
  }
  try {
    await ssl("customOverlayCSS", value);
    await chrome.storage.local.remove("customOverlayCSS_localFallback");
    return { fellBackToLocal: false };
  } catch (e) {
    if (!(e && e.pbpFellBackToLocal) && !/QUOTA|quota/i.test(e && e.message || "")) throw e;
    // When syncSetLarge itself fell back it already stored a freshness-
    // stamped fallback record; rewriting it as a plain string would classify
    // as permanently "fresh" and shadow every future cloud commit. Only the
    // test seam (quota message without the marker) still stores the raw
    // value directly.
    if (!(e && e.pbpFellBackToLocal)) {
      await chrome.storage.local.set({ customOverlayCSS_localFallback: value });
    }
    return { fellBackToLocal: true };
  }
}

// ---- "Chrome Sync already holds a profile" hint (read-only probe) ----
// RED LINES for pbpCloudSettingsAvailable and everything that feeds off it:
//   * Read-only. It writes no storage area and in particular never writes
//     optSyncEnabled: adopting the cloud profile stays a deliberate user act
//     that still goes through the existing syncConflictUseCloud choice.
//   * It must never run inside pbpWithSecretStorageLock and must never call
//     pbpReadSecretSyncState*. That path is the credential contract; this is a
//     plain status read, and taking the origin-wide lock for it would stall
//     popup and service-worker reads for nothing.
//   * The bounded key list filters out every API_KEY_FIELDS entry, so this
//     probe never pulls a credential out of chrome.storage.sync.
//   * The copy it unhides states a fact about ordinary settings only. It must
//     never mention API keys, tokens or passwords: credential sync is the
//     separate account-wide syncApiKeys opt-in, and naming it here would read
//     as "tick the box and your keys travel too".

// Theme content lives outside SETTINGS_DEFAULTS, so it has no default to
// compare against and is judged by presence on both sides: the cloud probe
// treats any of the three as proof of a real profile, and locally any of them
// carrying something is proof this device has been customised.
const PBP_THEME_CONTENT_KEYS = ["customOverlayCSS", "savedThemes", "customCSS"];

// "Present but empty" is still a factory-fresh device: some write path may
// have created the key with an empty overlay or an empty saved-theme list.
function pbpThemeContentPresent(value) {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed !== "" && trimmed !== "[]" && trimmed !== "{}";
  }
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return true;
}

// Both key lists are built on first use, never at load: the helper prefix of
// this file is evaluated standalone by tests/ui-contract-tests.mjs, where the
// shared.js constants do not exist yet.
let _pbpCloudProbeKeys = null;
function pbpCloudProbeKeys() {
  if (!_pbpCloudProbeKeys) {
    _pbpCloudProbeKeys = Object.keys(SETTINGS_DEFAULTS)
      .filter((key) => !API_KEY_FIELDS.includes(key))
      .concat(PBP_THEME_CONTENT_KEYS);
  }
  return _pbpCloudProbeKeys;
}

// Local keys that decide whether this device still looks factory-fresh.
// Excluded: the per-device sync flag, the bookkeeping residue the cloud
// verdict already discounts, and credentials — somebody who has done nothing
// here but paste their Pinboard token is exactly who this hint is for. The
// *_localFallback keys are not in SETTINGS_DEFAULTS and are read by the
// caller already.
let _pbpFreshDeviceKeys = null;
function pbpFreshDeviceKeys() {
  if (!_pbpFreshDeviceKeys) {
    _pbpFreshDeviceKeys = Object.keys(SETTINGS_DEFAULTS).filter((key) =>
      key !== "optSyncEnabled" &&
      !PBP_SYNC_BOOKKEEPING_KEYS.includes(key) &&
      !API_KEY_FIELDS.includes(key));
  }
  return _pbpFreshDeviceKeys;
}

// Bounded read plus the existing hollow-profile verdict, rather than the
// get(null) this replaced: pbpCloudHasMeaningfulSyncSettings only ever
// inspects SETTINGS_DEFAULTS keys (minus its bookkeeping list) plus the three
// theme-content keys, so the extra keys a full scan returns — chunk payloads
// above all — cannot change its answer, and dropping them keeps a chunked
// prompt or overlay out of this page's memory.
async function pbpCloudSettingsAvailable() {
  const cloud = await chrome.storage.sync.get(pbpCloudProbeKeys());
  return pbpCloudHasMeaningfulSyncSettings(cloud);
}

// Guards for the detached probe: the run counter drops a verdict that lost the
// race against a newer refresh, and the armed flag keeps the one-shot retest
// from ever registering a second listener.
let pbpCloudHintRun = 0;
let pbpCloudHintRetestArmed = false;
// Settles when the probe started by the most recent refresh has finished.
// The refresh itself never awaits it, so the first paint never waits on a
// chrome.storage.sync round-trip; this handle exists so anything that does
// need the verdict (the fixtures, above all) has something deterministic.
let pbpCloudHintProbe = Promise.resolve(false);

// Promise form of showConfirmPopover: settles "yes" / "alt" / "no". Every
// close without a choice -- Cancel, Escape, light dismiss, or another confirm
// replacing this one -- settles "no", so a caller that paused auto-save around
// the question never waits forever. onDismiss runs before the chosen handler,
// so its "no" is deferred a task and loses to a real choice.
function pbpAskConfirmChoice(anchor, opts) {
  return new Promise((resolve) => {
    const opened = showConfirmPopover(anchor, {
      ...opts,
      onConfirm: () => resolve("yes"),
      onAlt: () => resolve("alt"),
      onCancel: () => resolve("no"),
      onDismiss: () => setTimeout(() => resolve("no"), 0),
    });
    if (!opened) resolve("no");
  });
}

// Turning settings sync on while Chrome Sync already holds a real profile is
// one decision with three outcomes. It used to be two chained native confirm
// dialogs whose first Cancel meant "use this device's settings" -- the one
// destructive-to-the-cloud branch hid behind the button that reads as "back
// out". Overwriting the cloud is the solid-danger Confirm; using the cloud
// copy is the plain alternative; Cancel leaves sync off.
async function pbpAskSyncConflict(anchor) {
  const choice = await pbpAskConfirmChoice(anchor, {
    variant: "decision",
    msg: t("syncConflictPrompt"),
    detail: t("syncConflictDetail"),
    altText: t("syncConflictUseCloudBtn"),
    yesText: t("syncConflictOverwriteBtn"),
    noText: t("cancel"),
  });
  return choice === "alt" ? "cloud" : choice === "yes" ? "overwrite" : "cancel";
}

async function pbpRefreshSyncLocalFallbackStatus() {
  const status = $id("opt-sync-local-only");
  if (!status) return [];
  let local;
  try {
    local = await chrome.storage.local.get(["optSyncEnabled", ...PBP_LARGE_FALLBACK_KEYS]);
  } catch (e) {
    console.warn("[options] fallback status read failed:", e?.name);
    return [];
  }
  const run = ++pbpCloudHintRun;
  if (local.optSyncEnabled !== true) {
    // Sync is off on this device, so there is no local-only fallback story to
    // tell in this element. The cloud may still hold this person's profile
    // though, and nothing else on the page would ever say so. Detached on
    // purpose, and its rejection resolves to "stay hidden".
    status.hidden = true;
    status.textContent = "";
    status.className = "sync-local-only";
    pbpCloudHintProbe = pbpMaybeShowCloudSettingsHint(status, run).catch((e) => { console.warn("[options] cloud settings probe failed:", e?.name); return false; });
    return [];
  }
  const fields = pbpDetectLargeLocalFallbacks(local);
  status.hidden = fields.length === 0;
  status.className = "sync-local-only";
  status.textContent = fields.length
    ? t("syncLocalOnlyStatus", fields.map((key) => t(pbpLargeFallbackFieldLabel(key))).join(", "))
    : "";
  return fields;
}

async function pbpMaybeShowCloudSettingsHint(status, run) {
  const freshKeys = pbpFreshDeviceKeys();
  let local;
  try {
    local = await chrome.storage.local.get(freshKeys.concat(PBP_THEME_CONTENT_KEYS));
  } catch (e) {
    console.warn("[options] fresh-device probe read failed:", e?.name);
    return false;
  }
  // A device somebody has already made their own is not the first-run case.
  // Telling it "the cloud has settings" would be a permanent nag aimed at
  // exactly the person who deliberately keeps this device unsynced. Local
  // theme content counts too, and by the same presence test the cloud probe
  // uses: an overlay or a saved theme is the strongest evidence either side
  // can offer that somebody has been here.
  const fresh = freshKeys.every((key) => {
    if (!Object.prototype.hasOwnProperty.call(local, key)) return true;
    try { return JSON.stringify(local[key]) === JSON.stringify(SETTINGS_DEFAULTS[key]); }
    catch (_) { /* swallow-ok: unserializable stored value treated as non-default */ return false; }
  }) && !PBP_THEME_CONTENT_KEYS.some((key) => pbpThemeContentPresent(local[key]));
  if (!fresh) return false;
  const available = await pbpCloudSettingsAvailable();
  if (run !== pbpCloudHintRun) return false;
  if (available) {
    status.textContent = t("syncCloudSettingsAvailable");
    status.className = "hint";
    status.hidden = false;
    return true;
  }
  pbpArmCloudHintSyncRetest();
  return false;
}

// Chrome delivers the sync payload to a brand-new profile asynchronously, so
// the first probe can honestly see an empty area on the very device this hint
// exists for. There is exactly one retest, and the FIRST sync-area event of
// any kind consumes it, hit or miss: the listener unhooks before it re-probes,
// so an event carrying nothing useful spends the retest just as a real payload
// would, and no second one is ever armed. No polling, no listener that
// outlives the answer.
function pbpArmCloudHintSyncRetest() {
  if (pbpCloudHintRetestArmed) return;
  const onChanged = chrome.storage && chrome.storage.onChanged;
  if (!onChanged || typeof onChanged.addListener !== "function") return;
  pbpCloudHintRetestArmed = true;
  const retest = (_changes, area) => {
    if (area !== "sync") return;
    try { onChanged.removeListener(retest); } catch (_) { /* swallow-ok: best-effort listener removal */ }
    // Chain onto the probe that refresh starts, so a holder of
    // pbpCloudHintProbe waits for the retest's verdict rather than for the
    // storage read that precedes it. That refresh can also return without
    // starting a probe (no status element, or settings sync is on by now
    // because the reload was blocked), leaving pbpCloudHintProbe pointing at
    // this very chain: resolving a promise with itself throws "Chaining cycle
    // detected", so check identity first and never leave the chain unguarded.
    const chain = pbpRefreshSyncLocalFallbackStatus()
      .then(() => (pbpCloudHintProbe === chain ? false : pbpCloudHintProbe))
      .catch((e) => { console.warn("[options] sync fallback retest failed:", e?.name); return false; });
    pbpCloudHintProbe = chain;
  };
  onChanged.addListener(retest);
}

// The settings patch for an enumerated select: {key: value} when the value is
// one this version knows, else {} so the save leaves the stored value alone.
// A select whose stored value is unknown here (synced from a newer version)
// shows no option and reads "", and must not overwrite that value.
function pbpOptKnownEnumPatch(key, value, allowed) {
  return Array.isArray(allowed) && allowed.includes(value) ? { [key]: value } : {};
}

// One auto-save transaction with explicit mutable baselines. Ordinary
// settings commit first; an invalid/failed overlay cannot roll their baseline
// back or cause an unrelated stale form snapshot to be retried later.
async function pbpSaveOptionsSnapshot(state, data, overlayValue, {
  persist,
  saveOverlay,
  assertOverlay,
  onSettingsSaved,
  previewModelChanges,
  previewModelReset = false,
}) {
  const settingsDelta = pbpSettingsDelta(data, state.settings);
  // Another form may have changed a provider since this form took its baseline.
  // An intentional edit back to that baseline still needs to reach the lock.
  if (previewModelReset || (previewModelChanges && Object.keys(previewModelChanges).length)) {
    settingsDelta.previewAiModelByProvider = data.previewAiModelByProvider;
  }
  const overlayChanged = overlayValue !== state.overlay;
  const res = Object.keys(settingsDelta).length
    ? await persist(settingsDelta, { previewModelChanges, previewModelReset })
    : { ok: true, fellBackToLocal: false };
  if (!res.ok) throw res.error || new Error("settings save failed");
  if (Object.keys(settingsDelta).length) {
    state.settings = Object.assign({}, state.settings, settingsDelta);
    if (onSettingsSaved) onSettingsSaved(settingsDelta);
  }

  let overlay = { fellBackToLocal: false };
  if (overlayChanged) {
    assertOverlay(overlayValue);
    overlay = await saveOverlay(overlayValue);
    state.overlay = overlayValue;
  }
  return {
    settingsDelta,
    overlayChanged,
    fellBackToLocal: !!(res.fellBackToLocal || overlay.fellBackToLocal),
  };
}

function pbpQueueOptionsSave(state, save) {
  if (state.suspended) return state.chain;
  const run = state.chain.then(save, save);
  // Return the real outcome so the caller can report it, while keeping the
  // stored queue tail fulfilled so one unexpected exception cannot poison all
  // later saves or a bulk-import drain.
  state.chain = run.catch(() => { /* swallow-ok: keep save queue tail alive; caller handles returned run promise */ });
  return run;
}

// A Reader reset is a separate intent from editing one provider. Its sequence
// survives failure and prevents an older completion consuming a newer reset.
function pbpResetPreviewModels(state, map, edits) {
  state.pending = ++state.revision;
  for (const key of Object.keys(map)) map[key] = "";
  for (const key of Object.keys(edits)) delete edits[key];
}
function pbpCommitPreviewModels(state, edits, submitted, resetRevision) {
  if (state.pending !== resetRevision) return;
  state.pending = 0;
  for (const [provider, value] of Object.entries(submitted)) {
    if (edits[provider] === value) delete edits[provider];
  }
}

// Guard for storage.onChanged credential field refills: never overwrite an
// active input, an edit made while the async secret read was in flight, or a
// form value that differs from this page's last committed savedState baseline
// (e.g., user typed B -> save started -> user typed C and blurred before B's
// storage echo arrived).
function pbpShouldRefillSecretField({
  inputs,
  hasFocus,
  activeElement,
  revBefore,
  revAfter,
  baselineObfuscated,
  freshPlain,
}) {
  const list = (Array.isArray(inputs) ? inputs : []).filter(Boolean);
  if (!list.length) return false;
  if (revBefore !== revAfter) return false;
  if (hasFocus && list.includes(activeElement)) return false;
  const curPlain = String((list.find((el) => typeof el.value === "string")?.value) || "").trim();
  const curObf = obfuscateKey(curPlain);
  const baseObf = typeof baselineObfuscated === "string" ? baselineObfuscated : "";
  if (curObf !== baseObf) return false;
  return curPlain !== String(freshPlain || "");
}

// Read/refill a single credential while retaining drafts even when focus left
// before the notification, or edits were saved while the read was pending.
async function pbpRefreshSecretInput({ input, read, revision, baseline, hasFocus, activeElement, commit }) {
  if (!input) return false;
  const revBefore = revision();
  const canRefill = !(hasFocus() && activeElement() === input)
    && obfuscateKey(input.value.trim()) === baseline();
  const plain = await read();
  if (!canRefill || !pbpShouldRefillSecretField({ inputs: [input],
    hasFocus: hasFocus(), activeElement: activeElement(), revBefore, revAfter: revision(),
    baselineObfuscated: baseline(), freshPlain: plain,
  })) return false;
  input.value = plain;
  commit(plain);
  return true;
}

// Apply one saved-theme mutation to a stored list. The page's savedThemes
// array is a load-time snapshot while the key has other writers (a backup
// import, a second options tab), so writing the whole snapshot back silently
// dropped theirs; persistSavedThemes re-reads under the lock and merges
// through here instead. Entries are addressed by name, the identity the UI
// already uses (the overwrite prompt keys off it too).
function pbpApplySavedThemeOp(list, op) {
  const out = (Array.isArray(list) ? list : []).filter((theme) =>
    theme && typeof theme.name === "string" && typeof theme.css === "string");
  if (!op || typeof op.name !== "string") return out;
  const at = out.findIndex((theme) => theme.name === op.name);
  if (op.type === "delete") {
    if (at >= 0) out.splice(at, 1);
    return out;
  }
  if (at >= 0) out[at] = { name: op.name, css: op.css };
  else out.push({ name: op.name, css: op.css });
  return out;
}

// Seed for the Export panel's "Reset This Tab": enabled flags and ordinary
// fields go back to defaults, credentials stay -- the same promise the AI,
// Archive and Vocabulary panels make through def.skip. Those panels can use
// skip because their credentials are static fields applyPanelReset walks by
// id; the Send-to cards are built from the registry instead, so the walk never
// sees them and a re-render with {} used to write empty Notion/Gist/Webhook
// credentials straight to storage on the saveAll() that follows.
// `current` is collectExportTargets()' output, i.e. secrets already obfuscated
// -- exactly the shape renderExportTargets reads back.
function pbpExportTargetsResetSeed(current) {
  const seed = {};
  if (typeof PBP_EXPORT_TARGETS === "undefined") return seed;
  for (const id of pbpExportTargetIds()) {
    const row = PBP_EXPORT_TARGETS[id] || {};
    const cfg = (current && current[id]) || {};
    const kept = {};
    for (const setting of row.settings || []) {
      if (setting.type !== "secret" && setting.secret !== true) continue;
      if (cfg[setting.key]) kept[setting.key] = cfg[setting.key];
    }
    seed[id] = kept;
  }
  return seed;
}

// "Delete selected" is the most destructive control on this page and its
// confirm text says "(permanent)", so an empty-selection click must not look
// identical to a deletion that already ran. Follow the more conservative of
// the two same-page precedents (#backup-import-apply stays disabled; Storage's
// "Clear selected" answers with a warning) and gate the button on the
// selection. Programmatic .checked writes (select-all, shift-range) fire no
// 'change', so every path that can move a box calls this explicitly.
// It now owns three derived states for the same reason -- programmatic
// .checked writes fire no 'change': the Delete button's disabled state, the
// "N selected" readout, and Select-all's own checked state (all-checked =
// ticked, anything else = unticked; an empty list can't be "all checked") --
// plus its mixed state: some but not all checked shows the indeterminate bar
// (options critique 6, CC-10). A click on a mixed box ticks it, so the
// change handler then selects every tag, the native mixed -> all order.
function pbpSyncTagGovDeleteBtnState() {
  const boxes = document.querySelectorAll(".tag-gov-lowcount-checkbox");
  const n = [...boxes].filter((cb) => cb.checked).length;
  const count = $id("tag-gov-selected-count");
  if (count) count.textContent = t("tagGovSelectedCount", String(n));
  const btn = $id("tag-gov-delete-selected");
  if (btn) btn.disabled = n === 0;
  const selectAll = $id("tag-gov-select-all");
  if (selectAll) {
    selectAll.checked = boxes.length > 0 && n === boxes.length;
    selectAll.indeterminate = n > 0 && n < boxes.length;
  }
}

// One tag rendered as a selectable chip: a real radio/checkbox, visually hidden
// under its face (COMPONENTS.md §5.2 `selectable`). The input stays the single
// source of truth -- every reader of the old markup (`:checked` lookups, shift
// ranges, the queued-row freeze that disables `button, input`) keeps working.
// The face MUST be the input's next sibling: the checked / hover / focus looks
// are all `input:… + .tag-gov-chip-face`.
function pbpBuildTagGovChip({ type, name, value, label: labelText = value, count = null, checked = false, className = "" }) {
  const label = document.createElement("label");
  label.className = "tag-gov-chip";
  const input = document.createElement("input");
  input.type = type;
  if (name) input.name = name;
  if (className) input.className = className;
  input.value = value;
  input.defaultChecked = checked;
  const face = document.createElement("span");
  face.className = "tag-gov-chip-face";
  const tick = document.createElement("span");
  tick.className = "tag-gov-chip-tick";
  tick.setAttribute("aria-hidden", "true");
  tick.innerHTML = PBP_ICONS.check;   // static registry string, not user data
  const text = document.createElement("span");
  text.textContent = labelText;
  face.append(tick, text);
  if (count !== null) {
    const n = document.createElement("span");
    n.className = "tag-gov-chip-count";
    n.textContent = String(count);
    face.appendChild(n);
  }
  label.append(input, face);
  return label;
}

// One similar-tag group as a review-queue row: kind (plain text) | member chips
// | merge (tonal, names the tag that survives) + ignore (ghost). Pure DOM, no
// storage and no auth -- renderTagGov supplies the callbacks, so this is what
// the tests build directly.
function pbpBuildTagGovGroupRow(group, { onMerge, onIgnore }) {
  const row = document.createElement("div");
  row.className = "tag-gov-group-row";

  const kind = document.createElement("span");
  kind.className = "tag-gov-kind";
  kind.textContent = t(group.kind === "plural" ? "tagGovKindPlural"
    : group.kind === "separator" ? "tagGovKindSeparator"
    : group.kind === "typo" ? "tagGovKindTypo"
    : "tagGovKindAi");
  row.appendChild(kind);

  const chips = document.createElement("div");
  chips.className = "tag-gov-chipset";
  chips.setAttribute("role", "radiogroup");
  chips.setAttribute("aria-label", t("tagGovKeepGroupAria"));
  for (const member of group.members) {
    chips.appendChild(pbpBuildTagGovChip({
      type: "radio", name: "group-" + group.id, value: member.tag, count: member.count,
      checked: member.tag === group.suggestedCanonical,
    }));
  }
  row.appendChild(chips);

  const canonical = () => {
    const selected = row.querySelector('input[type="radio"]:checked');
    return selected ? selected.value : group.suggestedCanonical;
  };
  const actions = document.createElement("div");
  actions.className = "fg-actions tag-gov-actions";
  const mergeBtn = document.createElement("button");
  mergeBtn.type = "button";
  mergeBtn.className = "btn btn-sm tonal";
  const syncLabel = () => { mergeBtn.textContent = t("tagGovMergeInto", canonical()); };
  syncLabel();
  chips.addEventListener("change", syncLabel);
  mergeBtn.addEventListener("click", () => onMerge(canonical(), mergeBtn));
  const ignoreBtn = document.createElement("button");
  ignoreBtn.type = "button";
  ignoreBtn.className = "btn btn-sm ghost";
  ignoreBtn.textContent = t("tagGovIgnore");
  ignoreBtn.addEventListener("click", () => onIgnore());
  actions.append(mergeBtn, ignoreBtn);
  row.appendChild(actions);

  if (group.kind === "ai" && group.reason) {
    const reason = document.createElement("div");
    reason.className = "tag-gov-reason";
    reason.textContent = group.reason;
    row.appendChild(reason);
  }
  return row;
}

let _tagGovVisibleAccount = "";

// Enable decorative transitions only after the initial page has painted.
if (typeof requestAnimationFrame === "function") {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    document.documentElement.classList.add("motion-ready");
  }));
}

function _tagGovUiOwned(account) {
  const card = $id("tag-gov-progress");
  return !!account && _tagGovVisibleAccount === account && card?.dataset.account === account;
}

function _tagGovClaimProgress(account) {
  const card = $id("tag-gov-progress");
  if (card && account && _tagGovVisibleAccount === account) card.dataset.account = account;
}

function _tagGovSetProgress(value, expectedAccount = "") {
  if (expectedAccount && !_tagGovUiOwned(expectedAccount)) return;
  const percent = Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
  const fill = $id("tag-gov-progress-fill");
  const bar = $id("tag-gov-progress-bar");
  if (fill) fill.style.width = percent + "%";
  if (bar) bar.setAttribute("aria-valuenow", String(percent));
}

document.addEventListener("DOMContentLoaded", async () => {
  // Hydrate declarative icon slots (same contract as popup.js): static
  // PBP_ICONS constants only, never page content.
  document.querySelectorAll(".btn-ic[data-ic]").forEach(s => { s.innerHTML = PBP_ICONS[s.dataset.ic] || ""; });
  initI18n();
  applyI18n();
  // The <title> is a literal, and applyI18n only rewrites elements carrying a
  // data-i18n attribute -- so this long-lived tab kept an English label in the
  // tab strip, tab search and bookmarks. Same one-liner library.js and
  // md-preview.js use, over the key the <h1> already shows.
  document.title = t("optTitle");

  // A label that names a radio GROUP (popup width, shortcut-save conflict,
  // tag cache strategy -- the group's aria-labelledby points at it) labels
  // no single control: binding it to the box's first input[id] made it a
  // second accessible name of one radio, or of the custom-width number field
  // (options critique 6, TH-1).
  const pbpNamesRadioGroup = (label, scope) => !!label.id &&
    !!scope.querySelector(`[role="radiogroup"][aria-labelledby~="${label.id}"]`);
  function pbpBindLooseLabels(root) {
    (root || document).querySelectorAll("label.bl:not([for])").forEach((label) => {
      if (pbpNamesRadioGroup(label, root || document)) return;
      const box = label.parentElement;
      const control = box && box.querySelector("input[id], select[id], textarea[id]");
      if (control) label.htmlFor = control.id;
    });
  }
  pbpBindLooseLabels(document);

  // Both restored-tab activation and a click can precede settings hydration.
  // The initialized renderer is supplied below; a request waits for it once.
  let provideAppearanceRenderer;
  const appearanceRenderReady = new Promise(resolve => { provideAppearanceRenderer = resolve; });
  let _appearanceOpening = null;
  let _pinboardThemesPromise = null;
  function _loadPinboardThemes() {
    if (_pinboardThemesPromise) return _pinboardThemesPromise;
    _pinboardThemesPromise = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = "pinboard-themes.js";
      s.onload = () => resolve();
      s.onerror = () => {
        _pinboardThemesPromise = null; // allow retry on transient failure
        reject(new Error("Failed to load pinboard-themes.js"));
      };
      document.head.appendChild(s);
    });
    return _pinboardThemesPromise;
  }
  function _initAppearancePanel() {
    if (_appearanceOpening) return _appearanceOpening;
    _appearanceOpening = appearanceRenderReady.then(async renderPreview => {
      await _loadPinboardThemes();
      renderPreview();
      return renderPreview;
    }).catch(error => {
      _appearanceOpening = null;
      console.warn("[options] appearance initialization failed:", error?.name, error?.message);
      return null;
    });
    return _appearanceOpening;
  }
  // The fallback can reveal the form before storage answers. Apply preset
  // clicks in order once the saved settings and form controls are ready.
  document.querySelectorAll(".theme-preset-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      void appearanceRenderReady.then(() => applyPreset(btn.dataset.theme));
    });
  });
  // ---- Tags panel lazy-init ----
  let _tagGovInited = false;
  async function _initTagGovPanel() {
    if (_tagGovInited) return;
    _tagGovInited = true;
    const initialAuth = await getTagGovAuth();
    _tagGovVisibleAccount = initialAuth?.account || "";
    const overview = $id("tag-gov-overview");
    // Bind Refresh UNCONDITIONALLY before the first load: when the initial
    // loadTagCounts failed (no token yet, offline), the gated binding left a dead
    // Refresh button and no recovery short of a full page reload (_tagGovInited
    // never resets). Static #tag-gov-refresh from options.html (data-i18n
    // localized).
    const refreshBtn = $id("tag-gov-refresh");
    if (refreshBtn) refreshBtn.addEventListener("click", async () => {
      refreshBtn.disabled = true;
      const auth = await getTagGovAuth();
      if (!auth) { _tagGovShowLoadFailed("no-token", await pbpTagGovStoredService()); return; }
      const aiKey = pbpAccountStorageKey("_tagGovAiGroups", auth.account);
      await chrome.storage.local.set({ [aiKey]: { account: auth.account, groups: [], ts: Date.now() } });
      const fresh = await loadTagCounts(true, auth.account);
      if (fresh) updateTagGovOverview(fresh);
      else _tagGovShowLoadFailed();
      await renderTagGov();
      await renderLowCountTags();
      refreshBtn.disabled = false;
    });
    const counts = await loadTagCounts();
    if (counts && overview) {
      updateTagGovOverview(counts);
    } else if (overview) {
      _tagGovShowLoadFailed(initialAuth ? "failed" : "no-token", await pbpTagGovStoredService());
    }
    // Restore the last run's outcome if it left anything needing attention —
    // all-ok runs are not resurrected (no nagging).
    if (_tagGovUnfinishedBatches === 0) {
      const auth = await getTagGovAuth();
      const lastRunKey = pbpAccountStorageKey("_tagGovLastRun", auth?.account);
      const storedLastRun = lastRunKey ? (await chrome.storage.local.get(lastRunKey))[lastRunKey] : null;
      if (auth && !(await getTagGovAuth(auth.account))) return;
      const lr = _tagGovOwned(storedLastRun, auth?.account);
      if (lr && (lr.fail > 0 || lr.skipped > 0 || (lr.problems && lr.problems.length))) {
        await getTagGovToken(); // seed _tagGovUser so restored delete rows render t:-page links
        _tagGovProblems.length = 0;
        _tagGovProblems.push(...(lr.problems || []));
        const card = $id("tag-gov-progress");
        const pt = $id("tag-gov-progress-text");
        _tagGovClaimProgress(auth.account);
        if (card) card.hidden = false;
        _tagGovSetProgress(100, auth.account);
        if (pt) {
          pt.textContent = t("tagGovLastRun", new Date(lr.ts).toLocaleString(uiLangToBCP47())) + " "
            + t("tagGovDoneSummary", String(lr.ok), String(lr.fail))
            + (lr.skipped > 0 ? " · " + t("tagGovSkippedSummary", String(lr.skipped)) : "");
        }
        _tagGovSetProgressBtn("dismiss", auth.account);
        renderTagGovProblems(auth.account);
      }
    }

    // Link the bundles note to the user's bundles page on pinboard.in
    // (username = the part of the API token before the colon).
    const bundlesWarn = $id("tag-gov-bundles-warn");
    if (bundlesWarn && !bundlesWarn.querySelector("a")) {
      const user = (await getTagGovToken()).split(":")[0];
      if (user) {
        const a = document.createElement("a");
        a.href = "https://pinboard.in/u:" + encodeURIComponent(user) + "/bundles/";
        a.target = "_blank";
        a.rel = "noopener";
        a.textContent = "pinboard.in/u:" + user + "/bundles/";
        bundlesWarn.appendChild(document.createTextNode(" "));
        bundlesWarn.appendChild(a);
      }
    }
    await renderTagGov();
    await renderLowCountTags();
  }

  let _tagGovAccountReloadTail = Promise.resolve();
  // Declared here rather than down by runTagGovAi() (its main reader/writer)
  // because the account listener just below resets it on every account
  // change, and that listener goes live as soon as _tagGovInited flips true --
  // possibly before this closure's remaining top-level awaits have run far
  // enough to reach the declaration further down.
  let tagGovAiPendingSettings = null;
  // The bookmark service decides whether the Pinboard token counts at all
  // (getTagGovToken), so choosing Pinboard again, here or in another tab, is
  // an account change for this panel too. The chosen bookmarkService is an
  // ordinary setting (sync when settings sync is on, otherwise local); the
  // service this device uses is the local PBP_BOOKMARK_ACTIVE_KEY.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (!_tagGovInited || (area !== "sync" && area !== "local")
        || !(changes.pinboardToken || changes.syncApiKeys || changes.optSyncEnabled || changes.bookmarkService
          || changes[PBP_BOOKMARK_ACTIVE_KEY])) return;
    _tagGovAccountReloadTail = _tagGovAccountReloadTail.then(async () => {
      let state;
      try {
        state = await pbpReadSecretSyncState({ includeGlobalWhenSyncOff: true, persistInferredState: false });
      } catch (e) {
        console.warn("[options] tag-gov sync state read failed:", e?.name);
        state = null;
      }
      // The device's own service is a local key; the chosen one lives in the settings area.
      const serviceChanged = (!!changes[PBP_BOOKMARK_ACTIVE_KEY] && area === "local") || (!!changes.bookmarkService
        && area === (state?.optSyncEnabled === true ? "sync" : "local"));
      if (state && !serviceChanged && !pbpAuthStorageChangeIsRelevant(changes, area, state)) return;
      const auth = state ? await getTagGovAuth() : null;
      const nextAccount = auth?.account || "";
      // The change may come from another tab or device, so the explanation
      // follows the stored service; this page's radios do not track storage.
      if (nextAccount === _tagGovVisibleAccount) {
        if (!auth && serviceChanged) _tagGovShowLoadFailed("no-token", await pbpTagGovStoredService());
        return;
      }
      _tagGovVisibleAccount = nextAccount;
      if (_tagGovUnfinishedBatches === 0) _tagGovProblems.length = 0;
      _tagGovUser = auth?.account || "";
      // #tag-gov-ai-status sits directly above the queue, and two of its
      // states are sticky by design (no auto-clear for "AI found no
      // additional groups"; the grant-retry error path skips its own 5s
      // clear). Reset it -- and the settings snapshot a grant-retry captured
      // -- on every account change reaching this point (sign-out AND
      // switching to a different account), or a stale message from the
      // account being left sits on top of the new account's queue.
      const aiStatusEl = $id("tag-gov-ai-status");
      if (aiStatusEl) { aiStatusEl.textContent = ""; aiStatusEl.classList.remove("ok", "bad"); }
      tagGovAiPendingSettings = null;
      $id("tag-gov-groups")?.replaceChildren();
      $id("tag-gov-lowcount-list")?.replaceChildren();
      $id("tag-gov-problems")?.replaceChildren();
      // The entity scan list is account data too: A's tag names and counts must
      // not stay on screen (or in _tagGovEntityItems) once B is the account.
      pbpResetTagGovEntitySection();
      const progress = $id("tag-gov-progress");
      if (progress) {
        progress.hidden = true;
        delete progress.dataset.account;
      }
      $id("tag-gov-bundles-warn")?.querySelector("a")?.remove();
      if (!auth) {
        // Sign-out is an account change like any other: delegate to
        // renderTagGov() / renderLowCountTags()'s own !auth paths instead of
        // hand-enumerating their resets here, so a node added to either
        // signed-out path later is covered automatically -- they own the
        // ignored tail, the lowcount badge and the delete-button state.
        // #tag-gov-stats is the only readout neither writes.
        await renderTagGov();
        await renderLowCountTags();
        _tagGovShowLoadFailed("no-token", await pbpTagGovStoredService());
        return;
      }
      const counts = await loadTagCounts(false, auth.account);
      if (_tagGovVisibleAccount !== auth.account || !(await getTagGovAuth(auth.account))) {
        // The visible account moved again while this pass was awaiting: a
        // newer onChanged event already queued its own pass right behind
        // this one in _tagGovAccountReloadTail, but until it runs, don't
        // leave this (now stale) account's per-account readouts on screen.
        pbpSetTagGovIgnoredCount(0);
        pbpSyncTagGovDeleteBtnState();
        const lowCountBadge = $id("tag-gov-lowcount-count");
        if (lowCountBadge) lowCountBadge.textContent = "";
        _tagGovShowLoadFailed();
        return;
      }
      if (counts) updateTagGovOverview(counts);
      else _tagGovShowLoadFailed();
      await renderTagGov();
      await renderLowCountTags();
      if (_tagGovVisibleAccount !== auth.account) return;
      const warn = $id("tag-gov-bundles-warn");
      if (warn && !warn.querySelector("a")) {
        const a = document.createElement("a");
        a.href = "https://pinboard.in/u:" + encodeURIComponent(auth.account) + "/bundles/";
        a.target = "_blank";
        a.rel = "noopener";
        a.textContent = "pinboard.in/u:" + auth.account + "/bundles/";
        warn.appendChild(document.createTextNode(" "));
        warn.appendChild(a);
      }
    }).catch((e) => console.warn("[options] bundle warning auth read failed:", e?.name));
  });

  // ---- Tab switching ----
  const _tabBtns = [...document.querySelectorAll(".tab-btn")];
  const mobileTabSelect = $id("mobile-tab-select");
  // "Reset This Tab" only makes sense on panels that HAVE reset defaults —
  // Storage is cache management with its own clear buttons, so the link is
  // noise there (real-device feedback). PANEL_DEFAULTS is declared further
  // down (TDZ at initial activation time), hence the late-bound ref: until
  // it's assigned the button keeps its markup default (visible), and the
  // assignment site below re-syncs for the initially active panel.
  let _resetDefaultsRef = null;
  function _syncResetBtnVisibility(panel) {
    const b = $id("reset-panel-btn");
    if (b && _resetDefaultsRef) b.hidden = !_resetDefaultsRef[panel];
  }
  function activateTab(btn) {
    _tabBtns.forEach((b) => { b.classList.remove("active"); b.setAttribute("aria-selected", "false"); b.tabIndex = -1; });
    document.querySelectorAll(".panel").forEach((p) => p.classList.remove("active"));
    btn.classList.add("active");
    btn.setAttribute("aria-selected", "true");
    btn.tabIndex = 0;
    // A hidden tab (Tags under Karakeep/linkding) can be activated by a deep
    // link or a settings search hit; hand the Tab stop to a visible one.
    if (btn.hidden) { const first = _tabBtns.find((b) => !b.hidden); if (first) first.tabIndex = 0; }
    if (mobileTabSelect) mobileTabSelect.value = btn.dataset.panel;
    $id(`panel-${btn.dataset.panel}`).classList.add("active");
    _syncResetBtnVisibility(btn.dataset.panel);
    // W3: lazy-init expensive per-panel rendering on first view.
    if (btn.dataset.panel === "appearance") void _initAppearancePanel();
    if (btn.dataset.panel === "tags") _initTagGovPanel();
    if (btn.dataset.panel === "storage") { renderStoragePanel(); renderDriveSyncPanel(); }
    else if (typeof invalidateDriveSyncPanel === "function") invalidateDriveSyncPanel();
    if (btn.dataset.panel === "vocab") renderVocabPanel();
    history.replaceState(null, "", "#" + btn.dataset.panel);
  }
  _tabBtns.forEach((btn) => {
    btn.tabIndex = btn.classList.contains("active") ? 0 : -1;
    btn.addEventListener("click", () => activateTab(btn));
    btn.addEventListener("keydown", (e) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      // Step through the visible tabs only: a hidden one cannot take focus.
      const vis = _tabBtns.filter((b) => !b.hidden);
      const at = vis.indexOf(btn);
      if (at < 0 || !vis.length) return;
      const target = vis[(at + (e.key === "ArrowDown" ? 1 : vis.length - 1)) % vis.length];
      e.preventDefault();
      activateTab(target);
      target.focus();
    });
  });
  mobileTabSelect?.addEventListener("change", () => {
    const btn = document.querySelector(`.tab-btn[data-panel="${mobileTabSelect.value}"]`);
    if (btn) activateTab(btn);
  });

  // Restore active tab after language switch
  const savedTab = sessionStorage.getItem("activeTab");
  if (savedTab) {
    sessionStorage.removeItem("activeTab");
    const btn = document.querySelector(`.tab-btn[data-panel="${savedTab}"]`);
    if (btn) btn.click();
  }

  // Deep-link: options.html#<panel> activates that tab on load and when a
  // reused options tab is retargeted to a different hash.
  let _learnerProfilePending = false;
  let _deepseekSetupPending = false;
  let _mistralOcrSetupPending = false;
  function _focusLearnerProfile() {
    if (!_learnerProfilePending || document.documentElement.dataset.optionsReady !== "1") return;
    _learnerProfilePending = false;
    requestAnimationFrame(() => {
      if (location.hash !== "#vocab-learning") return;
      const nativeLanguage = $id("dict-learner-native-language");
      if (!nativeLanguage || !$id("panel-vocab")?.classList.contains("active")) return;
      nativeLanguage.closest(".fg").scrollIntoView({ block: "center", behavior: "instant" });
      nativeLanguage.focus({ preventScroll: true });
    });
  }
  function _focusDeepseekSetup() {
    if (!_deepseekSetupPending || document.documentElement.dataset.optionsReady !== "1") return;
    _deepseekSetupPending = false;
    requestAnimationFrame(() => {
      if (location.hash !== "#deepseek-key") return;
      if (!$id("panel-ai")?.classList.contains("active")) return;
      const targetId = $id("opt-ai-provider")?.value === "deepseek"
        ? "opt-deepseek-key"
        : "opt-deepseek-tools-key";
      const target = $id(targetId);
      if (!target) return;
      pbpExpandOptionsAncestors(target);
      (target.closest(".fg") || target).scrollIntoView({ block: "center", behavior: "instant" });
      target.focus({ preventScroll: true });
    });
  }
  function _focusMistralOcrSetup() {
    if (!_mistralOcrSetupPending || document.documentElement.dataset.optionsReady !== "1") return;
    _mistralOcrSetupPending = false;
    requestAnimationFrame(() => {
      if (location.hash !== "#mistral-ocr-key") return;
      if (!$id("panel-ai")?.classList.contains("active")) return;
      const targetId = $id("opt-ai-provider")?.value === "mistral"
        ? "opt-mistral-key"
        : "opt-mistral-ocr-key";
      const target = $id(targetId);
      if (!target) return;
      pbpExpandOptionsAncestors(target);
      (target.closest(".fg") || target).scrollIntoView({ block: "center", behavior: "instant" });
      target.focus({ preventScroll: true });
    });
  }
  function _activateHashPanel() {
    const _hashPanel = (location.hash || "").replace(/^#/, "");
    if (!_hashPanel) return;
    const learningProfile = _hashPanel === "vocab-learning";
    const deepseekSetup = _hashPanel === "deepseek-key";
    const mistralOcrSetup = _hashPanel === "mistral-ocr-key";
    const panelTarget = learningProfile ? "vocab" : ((deepseekSetup || mistralOcrSetup) ? "ai" : _hashPanel);
    const _dlBtn = [..._tabBtns].find(btn => btn.dataset.panel === panelTarget);
    if (!_dlBtn) return;
    _dlBtn.click();
    if (learningProfile) {
      history.replaceState(null, "", "#vocab-learning");
      _learnerProfilePending = true;
      _focusLearnerProfile();
    } else if (deepseekSetup) {
      history.replaceState(null, "", "#deepseek-key");
      _deepseekSetupPending = true;
      _focusDeepseekSetup();
    } else if (mistralOcrSetup) {
      history.replaceState(null, "", "#mistral-ocr-key");
      _mistralOcrSetupPending = true;
      _focusMistralOcrSetup();
    }
  }
  _activateHashPanel();
  window.addEventListener("hashchange", _activateHashPanel);
  setupOptionsSearch();

  // ---- Storage management (C2-6) ----
  // Category checkboxes over the reclaimable-cache allowlist in shared.js.
  // Defaults: large+cheap-to-rebuild caches checked; tag cache off (clearing it
  // briefly slows tag autocomplete).
  const STORAGE_CATS = [
    { id: "jina", labelKey: "storageCatJina", defaultOn: true },
    { id: "urls", labelKey: "storageCatUrls", defaultOn: true },
    { id: "tags", labelKey: "storageCatTags", defaultOn: false },
    { id: "ocr", labelKey: "storageCatOcr", defaultOn: false },
    { id: "tts", labelKey: "storageCatTts", defaultOn: false },
    { id: "ai", labelKey: "storageCatAiCache", defaultOn: false },
    { id: "misc", labelKey: "storageCatMisc", defaultOn: true },
  ];
  function showStorageStatus(msg, kind) {
    const el = $id("storage-status");
    if (!el) return;
    el.textContent = msg;
    // Reuse the AA-tuned .et-test-status colors (.ok/.err/.warn) already themed
    // across all presets, rather than the popup-only status-msg classes.
    el.className = "et-test-status " + (kind || "");
    el.classList.remove("hidden");
  }
  async function renderStoragePanel() {
    const host = $id("storage-cats");
    const retryBtn = $id("storage-retry-btn");
    if (!host) return;
    let measured = null;
    try {
      const [localStats, ocrStats, ttsStats, aiStats] = await Promise.all([
        pbpMeasureLocalStorage({ surface: "options" }),
        typeof pbpOcrDocsMeasure === "function" ? pbpOcrDocsMeasure() : Promise.resolve({ count: 0, bytes: 0, failed: false }),
        typeof pbpTtsCacheMeasure === "function" ? pbpTtsCacheMeasure() : Promise.resolve({ count: 0, bytes: 0, failed: false }),
        typeof pbpAiCacheMeasureReclaimable === "function" ? pbpAiCacheMeasureReclaimable() : Promise.resolve({ count: 0, bytes: 0, failed: false }),
      ]);
      measured = localStats ? { ...localStats, ocr: ocrStats, tts: ttsStats, ai: aiStats } : null;
    } catch (e) {
      const errName = typeof pbpSafeErrorName === "function" ? pbpSafeErrorName(e) : "Error";
      console.warn("[options] storage panel measurement failed:", errName);
      if (typeof pbpRecordDiagError === "function") pbpRecordDiagError({ surface: "options", op: "storage_measure", code: "storage", errorName: errName });
      measured = null;
    }
    // Only recover a control this refresh actually replaces. A user who
    // moved elsewhere while measurement was pending owns that focus.
    const current = document.activeElement;
    const ownedFocus = host.contains(current) || current === retryBtn;
    function finishMeasurement() {
      syncStorageClearBtn();
      if (!ownedFocus || pbpIsVisibleFocusTarget(document.activeElement)) return;
      const choices = [...host.querySelectorAll(".storage-cat-cb:enabled")];
      pbpRestoreSurfaceFocus([choices.find(cb => cb.dataset.cat === current.dataset.cat),
        choices[0], retryBtn, $id("storage-selected-total")]);
    }
    host.textContent = "";
    if (!measured) {
      const p = document.createElement("p");
      p.className = "hint";
      p.textContent = t("storageMeasureFailed");
      host.appendChild(p);
      if (retryBtn) retryBtn.hidden = false;
      finishMeasurement();
      return;
    }
    // Task 2 (2026-09-24-ui-system-stage3b): the row model's .pick.pick-box
    // (COMPONENTS.md §6.4 exception 3) replaces the bare <label><input><span>
    // checkbox row -- one .pref-group per render, one .pref-row per category,
    // same checked/disabled logic as before.
    const group = document.createElement("div");
    group.className = "pref-group";
    let anyFailed = false;
    STORAGE_CATS.forEach((c) => {
      const m = measured[c.id] || { keys: [], bytes: 0, failed: false };
      const count = Math.max(0, Number(m.count ?? m.keys?.length) || 0);
      if (m.failed) anyFailed = true;
      const row = document.createElement("div");
      row.className = "pref-row";
      const label = document.createElement("label");
      label.className = "pick pick-box";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.className = "storage-cat-cb";
      cb.dataset.cat = c.id;
      // Empty categories must not present as "checked": a disabled checkbox
      // still matches the :checked collection query used by "clear selected".
      // Failed categories stay unchecked by default, remain selectable so the
      // user can still attempt a clear, and surface storageMeasureFailed + Retry.
      cb.checked = c.defaultOn && !m.failed && count > 0;
      cb.disabled = !m.failed && count === 0;
      cb.dataset.bytes = String(m.bytes);
      if (m.failed) cb.dataset.failed = "1";
      const span = document.createElement("span");
      span.className = "pick-text";
      span.textContent = m.failed
        ? `${t(c.labelKey)} · ${t("storageMeasureFailed")}`
        : `${t(c.labelKey)} · ${pbpFormatBytes(m.bytes)} (${count})`;
      const mark = document.createElement("span");
      mark.className = "pick-mark";
      mark.setAttribute("aria-hidden", "true");
      label.appendChild(cb);
      label.appendChild(document.createTextNode(" "));
      label.appendChild(span);
      label.appendChild(mark);
      row.appendChild(label);
      group.appendChild(row);
    });
    if (retryBtn) retryBtn.hidden = !anyFailed;
    host.appendChild(group);
    const totalP = document.createElement("p");
    totalP.className = "hint";
    totalP.id = "storage-selected-total";
    host.appendChild(totalP);
    finishMeasurement();
  }
  // "Clear selected" with nothing selected (or nothing left to clear) used to
  // stay live and answer with a warning after the click; say it up front.
  // The total beside it is what that button would free -- the checked rows
  // only; it used to add up every category, unchecked ones included.
  function syncStorageClearBtn() {
    const checked = [...document.querySelectorAll(".storage-cat-cb:checked")];
    const btn = $id("storage-clear-btn");
    if (btn && !btn.dataset.busy) btn.disabled = !checked.length;
    const total = $id("storage-selected-total");
    if (total) total.textContent = t("storageReclaimable", pbpFormatBytes(checked.reduce((n, cb) => n + (Number(cb.dataset.bytes) || 0), 0)));
  }
  $id("storage-cats")?.addEventListener("change", syncStorageClearBtn);
  $id("storage-retry-btn")?.addEventListener("click", async event => {
    const button = event.currentTarget;
    if (button.ariaBusy === "true") return;
    button.ariaBusy = "true";
    const status = $id("storage-status");
    if (status) {
      status.textContent = "";
      status.className = "et-test-status hidden";
    }
    try { await renderStoragePanel(); }
    finally { button.ariaBusy = null; }
  });
  const _storageClearBtn = $id("storage-clear-btn");
  if (_storageClearBtn) {
    _storageClearBtn.addEventListener("click", async () => {
      if (_storageClearBtn.dataset.busy) return;
      const cats = [...document.querySelectorAll(".storage-cat-cb:checked")].map((cb) => cb.dataset.cat);
      if (!cats.length) { showStorageStatus(t("storageNoneSelected"), "warn"); return; }
      pbpSetOptionsButtonBusy(_storageClearBtn, true);
      _storageClearBtn.dataset.busy = "1";
      let freed = 0;
      let failed = false;
      try {
        // { freed, removed: { [cat]: { keys, bytes } }, failed? } -- the
        // per-category rows are deliberately NOT painted onto the panel here:
        // reclaim folds a failed read/remove() into { freed: 0, failed: true }
        // without rolling back, so the rows have to come from the fresh re-read
        // below, not from an optimistic update. `failed` is what keeps that
        // case from reading as a successful "Freed 0 B.".
        const localCats = cats.filter((c) => c !== "ocr" && c !== "tts" && c !== "ai");
        const wantOcr = cats.includes("ocr");
        const wantTts = cats.includes("tts");
        if (localCats.length) {
          ({ freed, failed } = await pbpReclaimLocalStorage(localCats));
        }
        if (wantOcr && typeof pbpOcrDocsClear === "function") {
          const ocrRes = await pbpOcrDocsClear();
          freed += Math.max(0, Number(ocrRes?.freed) || 0);
          if (ocrRes?.failed) failed = true;
        }
        if (wantTts && typeof pbpTtsCacheClear === "function") {
          const ttsRes = await pbpTtsCacheClear();
          freed += Math.max(0, Number(ttsRes?.freed) || 0);
          if (ttsRes?.failed) failed = true;
        }
        if (cats.includes("ai") && typeof pbpAiCacheClearReclaimable === "function") {
          const aiRes = await pbpAiCacheClearReclaimable();
          freed += aiRes.freed;
          if (aiRes.failed) failed = true;
        }
      } catch (e) {
        console.warn("[storage] clear failed:", e?.name, e?.message);
        failed = true;
      }
      try {
        await renderStoragePanel();
      } finally {
        const focused = document.activeElement === _storageClearBtn;
        delete _storageClearBtn.dataset.busy;
        pbpSetOptionsButtonBusy(_storageClearBtn, false);
        syncStorageClearBtn();
        if (focused && _storageClearBtn.disabled) {
          pbpRestoreSurfaceFocus([document.querySelector("#storage-cats .storage-cat-cb:enabled"),
            $id("storage-retry-btn"), $id("storage-selected-total")]);
        }
      }
      if (failed) showStorageStatus(t("storageClearFailed"), "err");
      else showStorageStatus(t("storageCleared", pbpFormatBytes(freed)), "ok");
    });
  }
  const _copyDiagnosticsBtn = $id("copy-diagnostics-btn");
  if (_copyDiagnosticsBtn) {
    _copyDiagnosticsBtn.addEventListener("click", async () => {
      const status = $id("diagnostics-status");
      if (_copyDiagnosticsBtn.ariaDisabled === "true") return;
      pbpSetOptionsButtonBusy(_copyDiagnosticsBtn, true);
      try {
        const diagnostics = await pbpBuildSanitizedDiagnostics();
        if (!navigator.clipboard?.writeText) throw new Error("clipboard unavailable");
        await navigator.clipboard.writeText(JSON.stringify(diagnostics, null, 2));
        if (status) {
          status.textContent = t("diagnosticsCopied");
          status.className = "et-test-status ok";
        }
      } catch (e) {
        console.warn("[diagnostics] copy failed:", e?.name, e?.message);
        if (status) {
          status.textContent = t("diagnosticsCopyFailed");
          status.className = "et-test-status err";
        }
      } finally {
        pbpSetOptionsButtonBusy(_copyDiagnosticsBtn, false);
      }
    });
  }

  // ---- Reset current tab to defaults ----
  // No `general` entry: the Account tab holds the bookmark connections and
  // the connection overview, none of which a reset may touch (linkding's
  // switches belong with its connection), so _syncResetBtnVisibility hides
  // "Reset This Tab" there.
  const PANEL_DEFAULTS = {
    // @generated:settings-schema start (panel-defaults-before-ai)
    popup: {
      fields: {
        "opt-check-bookmark-status": true,
        "opt-auto-close": true,
        "offline-queue-enabled": true,
        "opt-show-search": false,
        "opt-show-recent": false,
        "opt-show-badge": false,
        "opt-show-suggest-tags": true,
        "opt-show-ai-summary": true,
        "opt-show-ai-tags": true,
        "opt-show-quick-links": true,
        "opt-show-quick-row": true,
        "opt-popup-width-custom": "",
      },
      radios: { "popup-width-preset": "550" },
      nested: {
        urlClean: {
          "opt-urlclean-enabled": true,
          "opt-urlclean-on-open": true,
          "opt-urlclean-on-paste": true,
          "opt-urlclean-aggressive": false,
          "opt-urlclean-custom": [],
          "opt-urlclean-exclude": [],
        },
      },
    },
    bookmarks: {
      fields: {
        "opt-private-default": false,
        "opt-private-incognito": true,
        "opt-readlater-default": false,
        "opt-auto-description": true,
        "opt-blockquote": true,
        "opt-include-referrer": false,
        "opt-respect-tag-case": true,
        "opt-tag-presets": "",
        "opt-bgsave-merge": true,
        "opt-bgsave-skip": false,
        "opt-bgsave-overwrite": false,
      },
      radios: { "tag-sync-mode": "cached" },
    },
    // @generated:settings-schema end (panel-defaults-before-ai)
    ai: {
      fields: {
        // @generated:settings-schema start (panel-defaults-ai-fields-head)
        "opt-ai-provider": "gemini",
        // @generated:settings-schema end (panel-defaults-ai-fields-head)
        // @generated:ai-providers start (panel-defaults-fields)
        "opt-gemini-model": "gemini-3.5-flash-lite", "opt-openai-model": "gpt-6-luna", "opt-openai-baseurl": "https://api.openai.com/v1", "opt-claude-model": "claude-haiku-5-5", "opt-deepseek-model": "deepseek-flash", "opt-qwen-model": "qwen3.8-flash", "opt-qwen-region": "beijing", "opt-qwen-workspace": "", "opt-minimax-model": "MiniMax-M3.1-Flash", "opt-openrouter-model": "openai/gpt-oss-20b", "opt-groq-model": "openai/gpt-oss-20b", "opt-mistral-model": "mistral-small-latest", "opt-cohere-model": "command-r7b-12-2024", "opt-siliconflow-model": "deepseek-ai/DeepSeek-V4.1-Flash", "opt-zhipu-model": "glm-5.3-flash", "opt-kimi-model": "kimi-k3.1-pro", "opt-ark-model": "doubao-seed-2-1-lite-260915", "opt-ark-region": "cn", "opt-opencode-model": "glm-5.3-flash", "opt-opencode-protocol": "openai", "opt-commandcode-model": "deepseek/deepseek-v4.1-flash", "opt-commandcode-protocol": "openai", "opt-ollamacloud-model": "gemma4:31b", "opt-ollama-baseurl": "http://localhost:11434", "opt-ollama-model": "llama3.2",
        // @generated:ai-providers end (panel-defaults-fields)
      },
      keepsSecrets: true,
      skip: [
        // @generated:ai-providers start (panel-defaults-skip)
        "opt-gemini-key", "opt-openai-key", "opt-claude-key", "opt-deepseek-key", "opt-qwen-key", "opt-minimax-key", "opt-openrouter-key", "opt-groq-key", "opt-mistral-key", "opt-cohere-key", "opt-siliconflow-key", "opt-zhipu-key", "opt-kimi-key", "opt-ark-key", "opt-opencode-key", "opt-commandcode-key", "opt-ollamacloud-key", "opt-custom-key",
        // @generated:ai-providers end (panel-defaults-skip)
        // @generated:settings-schema start (panel-defaults-ai-skip-tail)
        "opt-custom-name", "opt-custom-protocol", "opt-custom-baseurl", "opt-custom-model", "opt-deepseek-tools-key", "opt-mistral-ocr-key",
        // @generated:settings-schema end (panel-defaults-ai-skip-tail)
      ],
    },
    // @generated:settings-schema start (panel-defaults-after-ai)
    "ai-behavior": {
      fields: {
        "opt-ai-tag-lang": "en",
        "opt-ai-summary-lang": "auto",
        "opt-ai-cache-duration": "60",
        "opt-ai-auto-tags": false,
        "opt-ai-use-transcript": true,
        "opt-ai-tag-separator": "-",
        "opt-custom-tag-prompt": "",
        "opt-custom-summary-prompt": "",
      },
      radios: { "ai-content-source": "local" },
      keepsSecrets: true,
      skip: ["opt-jina-key"],
    },
    reader: {
      fields: {
        "opt-preview-ai-enabled": true,
        "opt-preview-skim": false,
        "opt-preview-ai-model": "",
        "translate-target-lang": "auto",
        "translate-target-lang-custom": "",
        "opt-tr-hotkey-confirm": true,
        "opt-translate-glossary": "",
        "opt-selection-trigger": "icon",
        "opt-md-video-lang": "",
        "opt-md-video-dark": false,
        "opt-md-video-pause-lookup": true,
        "opt-md-video-use-login": true,
        "opt-reader-voice-input": false,
        "opt-md-default-zen": false,
        "opt-md-default-tags": "",
      },
      after: () => {
        pbpResetPreviewModels(_previewModelReset, _previewModelMap, _previewModelEdits);
        _previewModelShown = "";
        scheduleAutoSave();
      },
    },
    quick: {
      fields: {
        "qs-auto-notes": true,
        "qs-blockquote": true,
        "qs-default-tags": "",
        "qs-ai-tags": false,
        "qs-ai-summary": false,
        "rl-auto-notes": true,
        "rl-blockquote": true,
        "rl-default-tags": "",
        "rl-ai-tags": false,
        "rl-ai-summary": false,
        "opt-batch-tag-enabled": true,
        "opt-batch-tag": "batch_saved",
        "batch-ai-tags": false,
        "batch-ai-summary": false,
        "batch-skip-existing": false,
        "notify-quick-save": true,
        "notify-read-later": true,
        "notify-tab-set": true,
        "notify-batch-save": true,
        "notify-errors": true,
      },
    },
    markdown: {
      fields: {
        "opt-md-frontmatter": true,
        "opt-md-extended-meta": true,
        "opt-md-image-policy": "keep",
        "opt-md-include-toc": false,
        "opt-md-include-hl": true,
      },
      keepsSecrets: true,
    },
    archive: {
      fields: {
        "opt-wayback-enabled": false,
        "opt-wayback-batch": false,
        "opt-wayback-skip-private": true,
      },
      keepsSecrets: true,
      skip: ["opt-wayback-s3key", "opt-wayback-s3secret"],
    },
    appearance: {
      fields: {
        "opt-theme": "auto",
        "opt-popup-follow-theme": true,
        "opt-custom-font": "",
        "opt-custom-css": "",
      },
      after: () => applyPreset(""),
    },
    storage: {
      fields: {
        "opt-backup-include-highlights": true,
        "opt-backup-include-vocabulary": true,
        "opt-backup-include-ask": true,
        "opt-backup-include-dict": true,
      },
      skip: ["opt-sync-enabled"],
    },
    tags: {
      fields: {
        "opt-tag-sort-by-pop": true,
      },
    },
    vocab: {
      fields: {
        "dict-echo-enabled": true,
        "dict-default-view": "dictionary",
        "dict-learner-native-language": "",
        "dict-learner-level": "",
        "dict-definition-lang": "",
        "dict-definition-lang-custom": "",
        "dict-tts-voice": "browser",
        "dict-anki-format": "legacy",
        "dict-anki-deck": "Pinboard Vocab",
        "dict-anki-port": "8765",
      },
      keepsSecrets: true,
      skip: ["dict-anki-key", "dict-eudic-token"],
    },
    // @generated:settings-schema end (panel-defaults-after-ai)
  };
  if (typeof window !== "undefined") window.__PBP_PANEL_DEFAULTS = PANEL_DEFAULTS;
  // Late-bind for _syncResetBtnVisibility (declared before PANEL_DEFAULTS —
  // see comment there), then re-sync the panel that was activated on load.
  _resetDefaultsRef = PANEL_DEFAULTS;
  { const _ab = document.querySelector(".tab-btn.active"); if (_ab) _syncResetBtnVisibility(_ab.dataset.panel); }

  // Gray out the Obsidian vault/folder inputs when the master toggle is off.
  // Safe to call on any page/panel (guards on element existence); programmatic
  // .checked changes (load, reset) don't fire 'change', so call it explicitly.
  // Render one settings card per export target from the registry. Inputs use
  // data-et="<id>.<key>" so saveSettings can collect them generically.
  function renderExportTargets(exportTargets) {
    const host = $id("export-targets");
    if (!host || typeof PBP_EXPORT_TARGETS === "undefined") return;
    host.innerHTML = "";
    exportTargets = exportTargets || {};
    pbpExportTargetIds().forEach((id) => {
      const row = PBP_EXPORT_TARGETS[id];
      const cfg = exportTargets[id] || {};

      // One card per destination, as the page-wide .disclosure primitive
      // (native <details>; the chevron is CSS, persistence keys off
      // data-acc-key through pbpAccRestore / the delegated toggle listener).
      const det = document.createElement("details");
      det.className = "disclosure disclosure-subsection";
      det.dataset.accKey = "et-" + id;
      const head = document.createElement("summary");
      const headLabel = document.createElement("span");
      headLabel.textContent = row.label;
      // On / Off in the closed header, so the list of destinations reads as a
      // list of what is switched on without opening each card.
      const headState = document.createElement("span");
      headState.className = "summary-state";
      headState.textContent = t(cfg.enabled ? "stateOn" : "stateOff");
      head.append(headLabel, headState);

      const card = document.createElement("div");
      card.className = "disclosure-body export-target-card";
      card.id = "et-" + id;

      // .switch DOM contract (D5, batch4): input FIRST (focusable, opacity-hidden
      // -- keeps `.checked` reads in collectExportTargets() and the generic
      // input[type="checkbox"] autosave binding working unchanged), then the
      // copy span, then the drawn track. No id -- these are keyed by data-et,
      // not id, same as before. Stage-3b Task 3: the label.switch itself sits
      // in a .pref-row inside a .pref-group (COMPONENTS.md stage-0 row shape),
      // same wrapping every other switch on this row model gets.
      const enableGroup = document.createElement("div");
      enableGroup.className = "pref-group";
      const enableRow = document.createElement("div");
      enableRow.className = "pref-row";
      const enableLabel = document.createElement("label");
      enableLabel.className = "switch";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.setAttribute("role", "switch");
      cb.dataset.et = id + ".enabled";
      cb.checked = !!cfg.enabled;
      cb.addEventListener("change", () => { headState.textContent = t(cb.checked ? "stateOn" : "stateOff"); });
      const sp = document.createElement("span");
      sp.className = "switch-text";
      sp.textContent = t("mdSendEnableTo").replace("{name}", row.label);
      const track = document.createElement("span");
      track.className = "switch-track";
      enableLabel.appendChild(cb); enableLabel.appendChild(sp);
      // How to set the target up is a ? on its enable switch (U8): the page's
      // one help form, the answer inside the label between copy and track
      // (Ruling 36), the same DOM the static choice rows carry.
      if (row.onboarding) {
        enableRow.classList.add("context-help-host");
        enableRow.dataset.helpRole = "choice";
        sp.id = "et-" + id + "-enable-label";
        cb.setAttribute("aria-labelledby", sp.id);
        const help = document.createElement("details");
        help.className = "context-help";
        help.id = "et-" + id + "-help";
        const sum = document.createElement("summary");
        sum.className = "btn btn-sm ghost context-help-toggle";
        sum.title = t("contextHelpTitle");
        sum.setAttribute("aria-label", t("contextHelpTitle"));
        const ic = document.createElement("span");
        ic.className = "btn-ic";
        ic.dataset.ic = "help";
        ic.innerHTML = PBP_ICONS.help || "";
        sum.appendChild(ic);
        const body = document.createElement("p");
        body.className = "hint context-help-body";
        body.id = "et-" + id + "-help-body";
        body.textContent = t(row.onboarding);
        cb.setAttribute("aria-describedby", body.id);
        help.append(sum, body);
        enableLabel.appendChild(help);
      }
      enableLabel.appendChild(track);
      enableRow.appendChild(enableLabel);
      enableGroup.appendChild(enableRow);
      card.appendChild(enableGroup);

      (row.settings || []).forEach((s) => {
        if (s.type !== "text" && s.type !== "secret" && s.type !== "select") return;
        const wrap = document.createElement("div");
        // .fg.entry-block is the row-model field shape.
        wrap.className = "fg entry-block";
        const lab = document.createElement("label");
        lab.className = "bl";
        lab.textContent = t(s.label);
        const inp = document.createElement(s.type === "select" ? "select" : "input");
        if (s.type !== "select") {
          inp.type = s.type === "secret" ? "password" : "text";
          inp.autocomplete = "off";
        } else {
          // Stage-3b Task 3: a Send-to select field (currently only Obsidian's
          // "route") takes the same drawn listbox every other <select> on this
          // page does. Enhanced further down, once `det` is in the live DOM --
          // listbox.js's enhance() re-points a `label[for]` by
          // querying `document`, which only finds connected elements.
          inp.setAttribute("data-listbox", "");
        }
        inp.id = id + "-" + s.key;
        lab.htmlFor = inp.id;
        inp.dataset.et = id + "." + s.key;
        if (s.type === "secret" || s.secret === true) {
          inp.dataset.secret = "1";
          inp.value = (typeof deobfuscateKey === "function") ? deobfuscateKey(cfg[s.key] || "") : (cfg[s.key] || "");
        } else if (s.type === "select") {
          (s.options || []).forEach((opt) => {
            const o = document.createElement("option");
            o.value = opt.value;
            o.textContent = t(opt.label);
            inp.appendChild(o);
          });
          inp.value = cfg[s.key] || s.default || ((s.options && s.options[0] && s.options[0].value) || "");
        } else {
          inp.value = cfg[s.key] || "";
          // fg-url is a semantic kind marker; width follows the entry-block
          // contract (COMPONENTS.md §6.3), not a tier of its own.
          // export-targets.js marks a setting's SEMANTIC kind through its
          // `key`, not a `type: "url"`/`kind` field -- "parent" (Notion's
          // parent-page reference: a notion.so URL, a dashed UUID, or a bare
          // 32-hex id, all accepted by pbpNotionParseParentId) is the one
          // field that reaches this branch. "url" (webhook's endpoint) never
          // does -- it is ALSO `secret: true` and takes the branch above into
          // .key-wrap instead (the legacy 420px tier outside the stage-0 marker;
          // full content column inside it) -- but is named here too
          // so this stays correct if a future target ever adds a non-secret
          // URL field.
          if (s.key === "url" || s.key === "parent") inp.classList.add("fg-url");
        }
        if (s.placeholder) inp.placeholder = s.placeholder;
        wrap.appendChild(lab);
        // Secret fields get the same show/hide affordance as every other
        // credential in this page (AI keys, Pinboard token): the .key-wrap +
        // .key-toggle pair setupSecretToggles() binds by data-target. Without
        // it an export token was the only credential you could never re-read.
        if (s.type === "secret" || s.secret === true) {
          const keyWrap = document.createElement("span");
          keyWrap.className = "key-wrap";
          const toggle = document.createElement("button");
          toggle.type = "button";
          toggle.className = "key-toggle";
          toggle.dataset.target = inp.id;
          toggle.title = t("showHideKey");
          toggle.setAttribute("aria-label", t("showHideKey"));
          keyWrap.appendChild(inp);
          keyWrap.appendChild(toggle);
          wrap.appendChild(keyWrap);
        } else {
          wrap.appendChild(inp);
        }
        card.appendChild(wrap);
        // Mirror the runtime endpoint policy while the user edits the URL.
        if (id === "webhook" && s.key === "url") {
          const warn = document.createElement("p");
          warn.className = "hint hint-warn";
          warn.hidden = true;
          warn.textContent = t("mdTargetWebhookHttpWarn");
          const syncWarn = () => {
            warn.hidden = !(typeof pbpWebhookHttpWarn === "function" && pbpWebhookHttpWarn(inp.value.trim()));
          };
          inp.addEventListener("input", syncWarn);
          syncWarn();
          card.appendChild(warn);
        }
        // Same inline mirror for the Notion parent: warn while the pasted
        // value cannot yield a page id (the runtime would then send the raw
        // string and the API would answer 400/404).
        if (id === "notion" && s.key === "parent") {
          const warn = document.createElement("p");
          warn.className = "hint hint-warn";
          warn.hidden = true;
          warn.textContent = t("mdTargetNotionParentWarn");
          const syncWarn = () => {
            const v = inp.value.trim();
            warn.hidden = !v || !(typeof pbpNotionParseParentId === "function" && pbpNotionParseParentId(v) === "");
          };
          inp.addEventListener("input", syncWarn);
          syncWarn();
          card.appendChild(warn);
        }
      });

      if (row.precheckRequest) {
        const testWrap = document.createElement("div");
        // .fg-actions is the row-model button-row shape.
        testWrap.className = "fg-actions";
        const testBtn = document.createElement("button");
        testBtn.type = "button";
        testBtn.className = "btn btn-sm";
        testBtn.textContent = t("mdSendTest");
        const testStatus = document.createElement("span");
        testStatus.className = "et-test-status";
        // Same live region the static #storage-status carries: the outcome
        // (permission refused, 401, reachable) arrives seconds after the click
        // and is otherwise announced to nobody. className is reassigned per run
        // below, which only rewrites the class attribute -- these survive it.
        testStatus.setAttribute("role", "status");
        testStatus.setAttribute("aria-live", "polite");
        testBtn.addEventListener("click", async () => {
          if (testBtn.ariaDisabled === "true") return;
          const permissionHint = () => t("connectionAccessDenied", t("mdSendTest"));
          const connectionHint = () => t("connectionTestFailed", t("mdSendTest"));
          const tokenInp = card.querySelector('[data-et="' + id + '.token"]');
          const portInp = card.querySelector('[data-et="' + id + '.port"]');
          const token = (tokenInp && tokenInp.value.trim()) || "";
          const port = (portInp && portInp.value.trim()) || "";
          // Busy state is set synchronously on purpose: the permission request
          // below is the first await in this handler and must stay inside the
          // click's own user-gesture stack, so nothing may be awaited before it.
          pbpSetOptionsButtonBusy(testBtn, true);
          try {
            testStatus.className = "et-test-status";
            if (!token) { testStatus.classList.add("warn"); testStatus.textContent = t("mdSendTestNoToken"); return; }
            testStatus.textContent = t("mdSending");
            try {
              const granted = await chrome.permissions.request({ origins: [row.origin] });
              if (!granted) { testStatus.classList.add("err"); testStatus.textContent = permissionHint(); return; }
            } catch (e) {
              // Platform rejection folded into a product message -- leave the
              // error's shape (never the origin or token) in the console.
              console.warn("[export-target] permission request failed:", e && e.name, e && e.message);
              testStatus.classList.add("err"); testStatus.textContent = permissionHint(); return;
            }
            try {
              const pr = row.precheckRequest({ port }, token);
              // Same 20s deadline as the send path's precheck (md-export-send.js:87,
              // comment at :109) -- a hung endpoint must not leave this button stuck
              // in disabled/aria-busy for minutes (K49). AbortError/TimeoutError lands
              // in the same recovery path as an unreachable service.
              const resp = await fetch(pr.url, { method: pr.method, headers: pr.headers, body: pr.body, redirect: "error", signal: AbortSignal.timeout(20000) });
              if (resp.status === 401) { testStatus.classList.add("err"); testStatus.textContent = t("mdSendTestBadToken"); }
              else if (!resp.ok) {
                testStatus.classList.add("err");
                testStatus.textContent = resp.status === 429 ? t("pinboardErrorRateLimit") : connectionHint();
              }
              else { testStatus.classList.add("ok"); testStatus.textContent = t("mdSendTestOk"); }
            } catch (e) {
              console.warn("[options] export target connectivity test failed:", e?.name);
              if (typeof pbpRecordDiagError === "function") pbpRecordDiagError({ surface: "options", op: "export_target_test", code: "network", errorName: e?.name });
              testStatus.classList.add("err");
              testStatus.textContent = connectionHint();
            }
          } finally {
            pbpSetOptionsButtonBusy(testBtn, false);
          }
        });
        testWrap.appendChild(testBtn); testWrap.appendChild(testStatus);
        card.appendChild(testWrap);
      }
      det.appendChild(head); det.appendChild(card);
      host.appendChild(det);
      // Enhance any select-type field's listbox now that `det` is connected
      // to the document -- listbox.js's enhance() re-points a
      // `label[for]` by querying `document`, which only finds connected
      // elements, so this cannot run any earlier in the loop body.
      card.querySelectorAll("select[data-listbox]").forEach((sel) => window.pbpEnhanceListbox?.(sel));
    });
    pbpAccRestore(host);
    // Name each new ? after its switch and mark its copy's script family, as
    // the i18n pass does for the static hosts.
    pbpRefreshContextHelpScriptFamilies(host);
    // These cards are built AFTER the page-level setupSecretToggles() pass, and
    // are rebuilt on panel reset -- bind the freshly created .key-toggle buttons
    // here so every render (initial and reset) gets a working show/hide.
    if (typeof setupSecretToggles === "function") setupSecretToggles(host);
    // Same story for auto-save, with worse consequences: unbound inputs in a
    // re-rendered card never reach storage, while the card's own Test button
    // reads the DOM and still reports success on a token nothing will save.
    bindAutoSave(host);
  }

  // Collect the rendered target cards back into an exportTargets object.
  function collectExportTargets() {
    const out = {};
    pbpExportTargetIds().forEach((id) => { out[id] = {}; });
    document.querySelectorAll("#export-targets [data-et]").forEach((el) => {
      const [id, key] = el.dataset.et.split(".", 2);
      if (!out[id]) out[id] = {};
      if (el.dataset.secret) out[id][key] = (typeof obfuscateKey === "function") ? obfuscateKey(el.value.trim()) : el.value.trim();
      else out[id][key] = el.type === "checkbox" ? el.checked : el.value.trim();
    });
    return out;
  }

  // Show the free-text language input only while the select sits on "custom".
  // Safe to call on any page/panel (guards on element existence); programmatic
  // .value changes (load, reset) don't fire 'change', so call it explicitly.
  function syncTranslateLangCustomState() {
    const sel = $id("translate-target-lang");
    const customEl = $id("translate-target-lang-custom");
    if (!sel || !customEl) return;
    customEl.classList.toggle("hidden", sel.value !== "custom");
    window.pbpListboxSync?.(sel);
  }

  // Resolution contract for the persisted translateTargetLang (read by
  // md-translate.js as a plain string -- it never sees this select):
  //   select on a non-custom option -> that option's code ("auto", "ja", ...)
  //   select on "custom"            -> trimmed free text from the custom input
  //   custom input empty            -> "auto"
  // The literal sentinel "custom" is therefore never persisted.
  function resolveTranslateTargetLang() {
    const sel = $id("translate-target-lang");
    if (!sel) return "auto";
    if (sel.value !== "custom") return sel.value;
    const customEl = $id("translate-target-lang-custom");
    return (customEl && customEl.value.trim()) || "auto";
  }

  function syncDictDefinitionLangCustomState() {
    const sel = $id("dict-definition-lang");
    const custom = $id("dict-definition-lang-custom");
    if (!sel || !custom) return;
    custom.classList.toggle("hidden", sel.value !== "custom");
    window.pbpListboxSync?.(sel);
  }

  function resolveDictDefinitionLang() {
    const sel = $id("dict-definition-lang");
    const value = sel?.value === "custom" ? $id("dict-definition-lang-custom")?.value : sel?.value;
    return String(value || "").replace(/[\p{Cc}\p{Cf}]/gu, "").trim().slice(0, 80);
  }

  // Reset a panel's controls to defaults. Handles three address modes that the
  // old id-only loop missed: (a) radio GROUPS addressed by name (popup-width,
  // tag-sync-mode, ai-content-source), (b) the nested urlClean object, (c)
  // array-valued textareas (custom/exclude params join with newline → "").
  // Custom-overlay CSS clears via its normal opt-custom-css field reset above;
  // it then persists because the reset handler runs saveAll() right after this
  // (saveAll unconditionally calls saveOverlayWithFallback with the cleared value).
  // Subordinate rows (`.pref-row-sub[data-parent="<switch id>"]`) follow their
  // parent switch: while it is off the row's controls are disabled -- the
  // .switch / .pick disabled recipe dims them -- and their stored values stay
  // untouched for when it comes back on. Programmatic .checked writes (load,
  // panel reset) fire no 'change', so those paths call this explicitly.
  // Indented field blocks (`.entry-block-sub[data-parent]`: the reader's
  // AI-only fields, Batch Save's tag field, URL cleanup's lists, the
  // archive.org keys) follow the same rule, and their [data-off] flag dims
  // the field label too. A <select> enhanced by listbox.js only repaints its
  // button on pbpListboxSync.
  // A greyed-out block has to say why (the rule #opt-sync-api-keys-requires
  // set for its one row): every parent switch that greys rows out gets one
  // caption directly under its own row while it is off, built here from the
  // same data-parent wiring so no panel hand-writes its own. It describes the
  // parent switch for screen readers too -- the disabled rows themselves drop
  // out of the tab order, so the parent is the control a keyboard user is on.
  const parentNotes = new Map();
  function parentNoteFor(parent) {
    let note = parentNotes.get(parent.id);
    if (note !== undefined) return note;
    note = null;
    const row = parent.closest(".pref-row");
    if (row) {
      note = document.createElement("p");
      note.className = "hint";
      note.id = `${parent.id}-dependents-note`;
      note.dataset.parentNote = "";
      note.textContent = t("dependentsNeedParent");
      note.hidden = true;
      row.after(note);
      const describedBy = parent.getAttribute("aria-describedby") || "";
      parent.setAttribute("aria-describedby", `${describedBy} ${note.id}`.trim());
    }
    parentNotes.set(parent.id, note);
    return note;
  }
  function syncSubRows() {
    const offParents = new Set();
    for (const row of document.querySelectorAll(":is(.pref-row-sub, .entry-block-sub)[data-parent]")) {
      const parent = $id(row.dataset.parent);
      const off = !!parent && !parent.checked;
      row.toggleAttribute("data-off", off);
      if (parent) {
        parentNoteFor(parent);
        if (off) offParents.add(parent.id);
      }
      for (const control of row.querySelectorAll("input, textarea, select, button.key-toggle")) {
        if (control.disabled === off) continue;
        control.disabled = off;
        if (control.tagName === "SELECT") window.pbpListboxSync?.(control);
      }
      // A link has no disabled state: an off row's "Get key" stayed in the
      // Tab order while everything around it was skipped.
      for (const link of row.querySelectorAll("a[href]")) {
        if (off) { link.setAttribute("tabindex", "-1"); link.setAttribute("aria-disabled", "true"); }
        else { link.removeAttribute("tabindex"); link.removeAttribute("aria-disabled"); }
      }
    }
    for (const [id, note] of parentNotes) if (note) note.hidden = !offParents.has(id);
  }
  document.addEventListener("change", (e) => {
    const id = e.target && e.target.id;
    if (id && document.querySelector(`[data-parent="${CSS.escape(id)}"]`)) syncSubRows();
  });

  // Empty IS the default for the two prompt fields (see the reset buttons), so
  // the only cue was placeholder grey versus ink. Say it next to the reset
  // button, and keep reset disabled while there is nothing to reset.
  const PROMPT_FIELDS = [
    ["opt-custom-tag-prompt", "tag-prompt-state", "reset-tag-prompt"],
    ["opt-custom-summary-prompt", "summary-prompt-state", "reset-summary-prompt"],
  ];
  function syncPromptStates() {
    for (const [fieldId, stateId, resetId] of PROMPT_FIELDS) {
      const custom = !!$id(fieldId)?.value.trim();
      const state = $id(stateId);
      if (state) state.textContent = t(custom ? "promptStateCustom" : "promptStateDefault");
      const reset = $id(resetId);
      if (reset) reset.disabled = !custom;
    }
  }
  for (const [fieldId] of PROMPT_FIELDS) $id(fieldId)?.addEventListener("input", syncPromptStates);

  function applyPanelReset(def, root) {
    for (const [id, val] of Object.entries(def.fields || {})) {
      const el = $id(id);
      if (!el) continue;
      // Radios reset via .checked like checkboxes (boolean = whether selected).
      // The old else-branch overwrote a radio's VALUE attribute with "true"/
      // "false" -- saveAll() then persisted bgSaveMode as "true", which the
      // background treats as overwrite (merge protection silently lost).
      if (el.type === "checkbox" || el.type === "radio") el.checked = val;
      else el.value = val;
    }
    // Radio groups by name → check the input whose value === the default.
    for (const [name, val] of Object.entries(def.radios || {})) {
      const r = root.querySelector(`input[name="${name}"][value="${val}"]`);
      if (r) r.checked = true;
      if (name === "popup-width-preset") showPopupWidth(Number(val));
    }
    // Nested objects (urlClean): map each member id → its default. Array
    // defaults (customParams/excludeParams) reduce to an empty textarea.
    for (const group of Object.values(def.nested || {})) {
      for (const [id, dflt] of Object.entries(group)) {
        const el = $id(id);
        if (!el) continue;
        if (el.type === "checkbox") el.checked = !!dflt;
        else el.value = Array.isArray(dflt) ? dflt.join("\n") : dflt;
      }
    }
    syncSubRows();
    syncPromptStates();
  }
  // Test hook (browser test harness; no-op in normal page).
  if (typeof window !== "undefined") window.__PBP_applyPanelReset = applyPanelReset;

  // K168: applyPanelReset walks every id in def.fields/def.nested the same
  // way, but these seven hold hand-written content with no meaningful
  // "default" -- prompts, a translation glossary, custom CSS, and the
  // urlClean/tag-preset lists. Unlike credentials (skip/keepsSecrets above),
  // these stay in scope: their default really is empty (opt-custom-css reset
  // is a deliberate fix, 5657506a), and moving them out would fork "reset"
  // semantics per panel. The confirm dialog just discloses it, the same shape
  // as keepsSecrets does for credentials.
  const RESET_AUTHORED_IDS = [
    "opt-custom-tag-prompt", "opt-custom-summary-prompt",
    "opt-translate-glossary", "opt-custom-css",
    "opt-urlclean-custom", "opt-urlclean-exclude",
    "opt-tag-presets"
  ];
  if (typeof window !== "undefined") window.__PBP_RESET_AUTHORED_IDS = RESET_AUTHORED_IDS;
  // True when `id` is actually reset by this panel's def (fields or a nested
  // group) -- $id(id) alone isn't enough because every panel's inputs live in
  // the same DOM, just hidden on inactive tabs.
  function panelDefHasField(def, id) {
    if (def.fields && Object.prototype.hasOwnProperty.call(def.fields, id)) return true;
    if (def.nested) {
      for (const group of Object.values(def.nested)) {
        if (Object.prototype.hasOwnProperty.call(group, id)) return true;
      }
    }
    return false;
  }

  $id("reset-panel-btn").addEventListener("click", function () {
    const resetBtn = this;
    const activeBtn = document.querySelector(".tab-btn.active");
    if (!activeBtn) return;
    const panel = activeBtn.dataset.panel;
    const def = PANEL_DEFAULTS[panel];
    if (!def) return;
    const panelHasAuthoredText = RESET_AUTHORED_IDS.some((id) => {
      if (!panelDefHasField(def, id)) return false;
      const el = $id(id);
      return !!(el && typeof el.value === "string" && el.value.trim() !== "");
    });
    showConfirmPopover(resetBtn, {
      // Driven by an explicit intent flag, never by whether def.skip exists:
      // that truthiness test lied in both directions -- silent on the one
      // panel that was wiping credentials, and promising "(keys kept)" on a
      // panel that has none.
      msg: t("resetConfirm", activeBtn.textContent),
      detail: (def.keepsSecrets ? t("resetKeysKept") : "") + (panelHasAuthoredText ? t("resetClearsAuthored") : ""),
      yesText: t("reset"),
      noText: t("cancel"),
      onConfirm: async () => {
        const langBefore = $id("opt-lang")?.value;
        applyPanelReset(def, document);
        // export-targets has no static fields; reset = re-render with the
        // enabled flags and ordinary fields back at their defaults, keeping
        // the stored credentials (the promise the confirm text now makes).
        // Must run BEFORE saveAll() so collectExportTargets() sees the reset
        // cards, not stale ones.
        if (panel === "markdown") renderExportTargets(pbpExportTargetsResetSeed(collectExportTargets()));
        // S1 fix (stage-3b Task 5): applyPanelReset assigns .value directly
        // (no 'change' event) to whichever selects a panel's defaults
        // include -- opt-lang (general), the three ai-behavior selects,
        // opt-md-image-policy (markdown, already rebuilt fresh by the
        // renderExportTargets() call above, so this is a harmless repeat
        // sync for it). Generic and unconditional, same discipline as the
        // syncTranslateLangCustomState()/updateProviderFields() calls right
        // below: cheap and idempotent on the panels that carry none.
        document.querySelectorAll("select[data-listbox]").forEach((sel) => window.pbpListboxSync?.(sel));
        saveAllSafely();
        if (typeof def.after === "function") def.after();
        // applyPanelReset assigns .value directly, which fires no 'change', so
        // every control whose dependants live on a change listener has to be
        // re-synced by hand. Missing this one left the AI panel showing the
        // default provider in the dropdown while the OLD provider's key/model
        // fields stayed on screen -- keys typed there landed on the wrong
        // provider. Both calls are no-ops on panels that lack the control.
        syncTranslateLangCustomState();
        syncDictDefinitionLangCustomState();
        updateProviderFields();
        updateEndpointWarns();
        // Same class, one panel over: the General reset puts #opt-lang back to
        // "auto" by assignment, so the language handler (pause auto-save ->
        // flush -> prime the pp-i18n-* mirror -> reload) never ran and the page
        // kept rendering the previously chosen locale until the next open.
        // Conditional, because that handler ends in location.reload() and no
        // reset should pay for a reload it does not need -- and LAST, because
        // nothing after it would run.
        const langEl = $id("opt-lang");
        if (langEl && langBefore !== undefined && langBefore !== langEl.value) {
          langEl.dispatchEvent(new Event("change", { bubbles: true }));
        }
      },
    });
  });

  // ---- Collapsible sections (details.disclosure[data-acc-key]) ----
  // Open/closed state, persisted device-locally (localStorage = synchronous
  // read at render = no open->collapse flash; same class as pp-i18n-* / pp-options-fields).
  const PP_ACC_KEY = "pp-acc";
  let pbpAccRestoring = true;
  function pbpAccState() { try { return JSON.parse(localStorage.getItem(PP_ACC_KEY)) || {}; } catch (_) { /* swallow-ok: corrupt or unavailable localStorage disclosure state */ return {}; } }
  function pbpAccSet(key, open) { const m = pbpAccState(); m[key] = open; try { localStorage.setItem(PP_ACC_KEY, JSON.stringify(m)); } catch (_) { /* swallow-ok: localStorage unavailable */ } }
  // Apply persisted open/closed to keyed native details (an unknown key leaves
  // the HTML default alone).
  function pbpAccRestore(root) {
    const scope = root || document;
    scope.querySelectorAll("details[data-acc-key]").forEach((det) => {
      const st = pbpAccState()[det.dataset.accKey];
      if (typeof st === "boolean") det.open = st;
    });
  }
  // Motion gate: only user-initiated toggles get the height transition.
  // @starting-style replays its entry animation EVERY time the element goes
  // from not-rendered to rendered -- and tab panels toggle display:none, so
  // without this gate every tab switch replayed the disclosures growing from
  // 0. The marker outlives the 200ms transition, then drops.
  function pbpMotionMark(el) {
    clearTimeout(el._ppMotionT);
    el.classList.add("motion-toggle");
    el._ppMotionT = setTimeout(() => el.classList.remove("motion-toggle"), 400);
  }
  // Strip a live marker so the next flip of this <details> lands in one frame
  // (keyboard toggles, reduced motion).
  function pbpMotionUnmark(el) {
    clearTimeout(el._ppMotionT);
    el.classList.remove("motion-toggle");
  }
  // Capture phase runs before the default toggle action renders
  // ::details-content, so the marker is in place for the entry frame.
  // Delegated -> also covers the dynamically-created Send-to cards.
  // Every <details> -- each "?" help included -- opens and closes on its own;
  // clicking one never folds another.
  document.addEventListener("click", (e) => {
    const summary = e.target.closest("summary");
    const det = summary && summary.closest("details");
    if (!det) return;
    // Only pointer clicks animate. Enter/Space on a summary dispatches a click
    // with detail 0; a keyboard user gets the end state at once.
    const animate = e.detail > 0 && !pbpPrefersReducedMotion()
      && document.documentElement.classList.contains("motion-ready");
    if (animate) pbpMotionMark(det);
    else pbpMotionUnmark(det);
  }, true);
  document.addEventListener("toggle", (e) => {
    const det = e.target.matches?.("details[data-acc-key]") ? e.target : null;
    // _pbpAccProgrammaticOpen: a search/connection-status jump expands whatever
    // hides its target, and this listener fires for ANY open change -- without
    // the guard the jump would persist an open state the user never chose.
    if (!det || pbpAccRestoring || _pbpAccProgrammaticOpen) return;
    pbpAccSet(det.dataset.accKey, det.open);
  }, true);

  setupSecretToggles();

  // ---- All settings with defaults (from shared.js) ----
  await pbpMigrateSecretsToLocal();
  let _bootOwnerStale = false;
  let _bootConnectionSeedStale = false;
  const _bootConnectionWatchKeys = new Set([
    "optSyncEnabled", "syncApiKeys",
    "karakeepUrl", "karakeepToken",
    "linkdingUrl", "linkdingToken", "linkdingSingleFile", "linkdingSingleFileOwner",
  ]);
  const _onBootSettingsChanged = (changes, area) => {
    if ((area !== "sync" && area !== "local") || !changes) return;
    for (const k of Object.keys(changes)) {
      if (k === "optSyncEnabled" || k === "syncApiKeys" || k === "personalLibraryAccount" || k === "pinboardToken") {
        _bootOwnerStale = true;
      }
      if (_bootConnectionWatchKeys.has(k)) {
        _bootConnectionSeedStale = true;
      }
    }
  };
  chrome.storage.onChanged?.addListener(_onBootSettingsChanged);
  let s = await pbpReadSettingsWithSecrets(SETTINGS_DEFAULTS);
  const _rawBootSettings = Object.assign({}, s);
  deobfuscateSettings(s);

  // ---- Schema v2 migration: split customCSS into themePresetKey + customOverlayCSS ----
  // Runs once per profile (guarded by _migrationV2), then stays dormant. Silently converts
  // un-migrated profiles so their old custom CSS keeps rendering; the one-time "upgraded"
  // banner + 7-day undo it used to show were removed once all undo windows had expired.
  // The v2 theme-storage migration's one-time "upgraded" banner + 7-day undo were
  // removed (every undo window had long expired). Reclaim their now-dead local keys.
  chrome.storage.local.remove(["_migrationBackup", "_migrationBannerDismissed"]).catch((e) => console.warn("[options] legacy migration cleanup failed:", e?.name));

  migrationV2: {
    // Earlier builds wrote themePresetKey/_migrationV2 straight to
    // chrome.storage.sync even when settings sync was OFF, where no reader
    // (getSettingsStorage routes to local) ever saw them — the user's site
    // theme silently vanished after migration. Adopt a stray preset key once
    // (never delete the sync copy: another device may sync for real), and
    // honor the migration flag from either area so migration never re-runs.
    const settingsArea = await getSettingsStorage();
    if (settingsArea !== chrome.storage.sync && !s.themePresetKey) {
      try {
        // Own-property probe: adopt only when this device NEVER stored the
        // key. A user-chosen "None" persists an own "" — resurrecting the
        // stray preset over that explicit choice would make None impossible
        // to keep across options reopens.
        const probe = await settingsArea.get("themePresetKey");
        if (!("themePresetKey" in probe)) {
          const stray = await chrome.storage.sync.get({ themePresetKey: "" });
          if (typeof stray.themePresetKey === "string" && stray.themePresetKey) {
            await settingsArea.set({ themePresetKey: stray.themePresetKey });
            s.themePresetKey = stray.themePresetKey;
          }
        }
      } catch (e) { console.warn("[options] stray sync themePresetKey migration failed:", e?.name); }
    }
    let migrated = false;
    try {
      // Read the done-flag from BOTH areas unconditionally: it may live in
      // local (set while settings sync was off) or in sync (set while on, or
      // by legacy builds), and the sync toggle does not carry it across. A
      // one-way check re-ran the migration after an OFF->ON toggle, and its
      // newOverlay="" write wiped the freshly synced overlay.
      const [localFlags, syncFlags] = await Promise.all([
        chrome.storage.local.get({ _migrationV2: false }),
        chrome.storage.sync.get({ _migrationV2: false }),
      ]);
      migrated = localFlags._migrationV2 === true || syncFlags._migrationV2 === true;
    } catch (e) { console.warn("[options] migrationV2 flag read failed:", e?.name); }
    let oldCSS = "";
    if (!migrated) {
      oldCSS = await syncGetLarge("customCSS", "");
      if (!oldCSS) {
        const localOldCSS = await chrome.storage.local.get({ customCSS: "" });
        if (localOldCSS.customCSS) oldCSS = localOldCSS.customCSS;
      }
    }
    const oldKeyForMigration = s.themePresetKey || "";
    // v1 evidence is the legacy customCSS ONLY. A bare themePresetKey is v2
    // state (any fresh user who picked a preset); counting it made this block
    // re-run with oldCSS="" and the newOverlay="" write below ERASED the
    // user's overlay on their next options open. When real v1 CSS exists the
    // stored key still guides resolution; when it doesn't there is nothing to
    // migrate.
    const hasOldData = !!oldCSS;
    if (!migrated && hasOldData) {
      try {
        // A2 Phase 3: migration uses PINBOARD_THEMES so we must load it now.
        // This is a one-time cost for un-migrated users; future opens skip this entire block.
        await _loadPinboardThemes();
      } catch (e) {
        console.error("[migrationV2] failed to load pinboard-themes.js", e);
        // Don't set _migrationV2 flag — will retry on next load
        break migrationV2;
      }
      // Resolve preset key: trust stored key, fall back to CSS-text reverse lookup
      let resolvedKey = oldKeyForMigration;
      if (!resolvedKey && oldCSS) {
        for (const [key, theme] of Object.entries(PINBOARD_THEMES)) {
          if (theme.css.trim() === oldCSS.trim()) { resolvedKey = key; break; }
        }
        // Adaptive parent fallback: catppuccin-latte → catppuccin
        if (resolvedKey) {
          for (const [parent, [light, dark]] of Object.entries(ADAPTIVE_THEME_MAP)) {
            if (resolvedKey === light || resolvedKey === dark) { resolvedKey = parent; break; }
          }
        }
      }
      // Decide overlay value (X1: equal to preset → empty; X2/X3: keep full)
      let newOverlay = "";
      if (oldCSS) {
        const preset = resolvedKey ? PINBOARD_THEMES[resolvedKey] : null;
        const presetCSS = preset ? preset.css : "";
        // Adaptive: also compare against light/dark variants
        const adaptiveVariants = ADAPTIVE_THEME_MAP[resolvedKey] || [];
        const allowed = [presetCSS, ...adaptiveVariants.map(k => PINBOARD_THEMES[k]?.css || "")];
        const matchesPreset = allowed.some(css => css && css.trim() === oldCSS.trim());
        newOverlay = matchesPreset ? "" : oldCSS;
      }
      try {
        // The 50 KB cap is a SYNC-area policy. When settings sync is off the
        // local area stores the value directly (no per-item limit) and the
        // local-route readers never consult the fallback key, so writing the
        // fallback there would make the migrated CSS invisible.
        if (settingsArea !== chrome.storage.local &&
            pbpOverlayByteLength(newOverlay) > OVERLAY_BYTE_LIMIT) {
          await chrome.storage.local.set({ customOverlayCSS_localFallback: newOverlay });
        } else {
          await syncSetLarge("customOverlayCSS", newOverlay);
          await chrome.storage.local.remove("customOverlayCSS_localFallback");
        }
        // Persist resolved preset key in the ACTIVE settings area (sync only
        // when settings sync is on) so readers actually see it.
        await settingsArea.set({ themePresetKey: resolvedKey || "" });
        // Cleanup old customCSS (sync chunks + local backup)
        const meta = await chrome.storage.sync.get("customCSS");
        if (meta.customCSS && meta.customCSS._chunks) {
          const oldChunks = Array.from({ length: meta.customCSS._chunks }, (_, i) => `customCSS_${i}`);
          await chrome.storage.sync.remove(["customCSS", ...oldChunks]);
        }
        await chrome.storage.local.remove("customCSS");
        // Done-flag goes to LOCAL always (readable no matter how the sync
        // toggle moves later) and additionally to sync when that is the
        // active area; the read side above checks both.
        await chrome.storage.local.set({ _migrationV2: true });
        if (settingsArea === chrome.storage.sync) await settingsArea.set({ _migrationV2: true });
        // Update s.* with new schema for the rest of the page init
        s.themePresetKey = resolvedKey || "";
        s.customOverlayCSS = newOverlay;
      } catch (e) {
        console.error("[migrationV2] failed", e);
        // Don't set _migrationV2 flag — will retry on next load
      }
    }
    // Always read overlay (post-migration or fresh install)
    if (s.customOverlayCSS === undefined) {
      const local = await chrome.storage.local.get("customOverlayCSS_localFallback");
      if (typeof local.customOverlayCSS_localFallback === "string") {
        s.customOverlayCSS = local.customOverlayCSS_localFallback;
      } else {
        s.customOverlayCSS = await syncGetLarge("customOverlayCSS", "");
      }
    }
  }

  // ---- Preview model override: per-provider session map ----
  // The input shows ONE provider's entry at a time (the provider selected on
  // the AI Providers tab); switching providers stashes the visible value and
  // loads the new provider's (updateProviderFields). Legacy single-key
  // previewAiModel migrates into the map under the provider active at load --
  // the only provider it can plausibly belong to (md-ai-core falls back to the
  // legacy key at read time until this first write lands).
  const _previewModelMap = (s.previewAiModelByProvider && typeof s.previewAiModelByProvider === "object"
      && !Array.isArray(s.previewAiModelByProvider))
    ? { ...s.previewAiModelByProvider } : {};
  const _previewModelEdits = Object.create(null);
  const _previewModelReset = { revision: 0, pending: 0 };
  let _previewModelProvider = s.aiProvider || "gemini";
  let _previewModelShown = "";
  function capturePreviewModelEdit() {
    const value = $id("opt-preview-ai-model").value.trim();
    if (value !== _previewModelShown) {
      _previewModelMap[_previewModelProvider] = value;
      _previewModelEdits[_previewModelProvider] = value;
      _previewModelShown = value;
    }
  }
  if (!Object.prototype.hasOwnProperty.call(_previewModelMap, _previewModelProvider)
      && typeof s.previewAiModel === "string" && s.previewAiModel.trim()) {
    _previewModelMap[_previewModelProvider] = s.previewAiModel.trim();
  }

  _previewModelShown = _previewModelMap[_previewModelProvider] ?? "";

  // Initialize the library before a bookmark-credential change can hide legacy data.
  const _bootOwner = _rawBootSettings.personalLibraryAccount;
  const _bootOwnerValid = pbpIsValidPersonalLibraryOwner(_bootOwner);
  if (_bootOwnerStale || !_bootOwnerValid) {
    await pbpPersonalLibraryAccount();
  }
  function refreshBookmarkServiceFields() {
    const service = document.querySelector('input[name="bookmark-service"]:checked')?.value || "pinboard";
    for (const name of ["pinboard", "karakeep", "linkding"]) $id("bookmark-" + name + "-fields").hidden = name !== service;
    // The service group's ? explains Karakeep's Read Later list only while Karakeep is chosen.
    $id("bookmark-karakeep-help").hidden = service !== "karakeep";
  }
  function refreshActiveBookmarkFields(service) {
    $id("wayback-selfhosted-private-hint").hidden = service === "pinboard";
    const tab = $id("tab-tags");
    if (tab) {
      tab.hidden = service !== "pinboard";
      // Recompute the strip's one Tab stop whenever Tags shows or hides: the
      // active visible tab, else the first visible one; every other is -1.
      const visible = [...document.querySelectorAll(".tab-btn")].filter((b) => !b.hidden);
      const stop = visible.find((b) => b.classList.contains("active")) || visible[0];
      document.querySelectorAll(".tab-btn").forEach((b) => { b.tabIndex = b === stop ? 0 : -1; });
    }
    const badge = $id("opt-show-badge")?.closest(".pref-row");
    if (badge) badge.hidden = service !== "pinboard";
    const suggestions = $id("opt-show-suggest-tags")?.closest(".pref-row");
    if (suggestions) suggestions.hidden = service === "karakeep";
    // linkding's browsing checks have their own switch in its connection
    // settings; the general one would only contradict it there.
    // One row, so the note keeps the switch as its owner control; .hidden, as
    // label.switch's own display outranks the [hidden] attribute.
    $id("check-status-switch")?.classList.toggle("hidden", service === "linkding");
    $id("check-status-linkding-note").hidden = service !== "linkding";
    pbpSyncPinboardOnlyRows(service);
    pbpSyncTagGovServiceSelection(service);
  }
  // ---- Switching the bookmark service: connect first ----
  // The radios pick which service's connection form this page shows; that is
  // page state only. This device switches only to a service it has connected:
  // at once when the picked one is already connected here, otherwise on a
  // successful Connect, or a Pinboard token that passes Test connection. Until
  // then the note under the radios says where bookmarks still go. It also
  // says when the chosen service (synced from another device, or left by an
  // older release) is not connected here, with a way to its form.
  const pbpOptViewedBookmarkService = () => document.querySelector('input[name="bookmark-service"]:checked')?.value || "pinboard";
  let _bookmarkServiceNoteTail = Promise.resolve();
  // The device's service as this page last showed it: when it changes from
  // outside (another tab, or following a synced choice) while its form was
  // the one in view, the radios follow it instead of describing a stale pick.
  let _bookmarkServiceShownActive = null;
  // Picks whose switch has not finished. A service change seen meanwhile is this
  // page's own, so the radios stay on what the user picked last.
  let _bookmarkServicePicksOpen = 0;
  // Declared before the service radios and the note's listeners that call it:
  // a radio clicked while the rest of this init still awaits would otherwise
  // throw on the not-yet-initialised binding.
  let _connectionOverviewTimer = 0;
  const scheduleConnectionOverview = () => {
    clearTimeout(_connectionOverviewTimer);
    _connectionOverviewTimer = setTimeout(() => renderConnectionOverview().catch((e) => {
      console.warn("[connection-health] render failed:", e?.name, e?.message);
    }), 120);
  };
  async function pbpOptRenderBookmarkServiceNote() {
    const state = await pbpReadBookmarkServiceState();
    let viewed = pbpOptViewedBookmarkService();
    if (_bookmarkServiceShownActive !== null && state.active !== _bookmarkServiceShownActive
        && viewed === _bookmarkServiceShownActive && !_bookmarkServicePicksOpen) {
      const radio = document.querySelector(`input[name="bookmark-service"][value="${state.active}"]`);
      if (radio) {
        radio.checked = true;
        viewed = state.active;
        refreshBookmarkServiceFields();
        scheduleConnectionOverview();
      }
    }
    refreshActiveBookmarkFields(state.active);
    _bookmarkServiceShownActive = state.active;
    const label = service => pbpBookmarkServiceLabel({bookmarkService:service});
    const note = $id("bookmark-service-note");
    const actions = $id("bookmark-service-chosen-actions");
    const connectChosen = $id("bookmark-service-connect-chosen");
    let text = "";
    let action = "";
    if (viewed !== state.active && state.ready[viewed]) {
      // Connected here but not in use (its switch failed or came from elsewhere).
      text = t("bookmarkServiceConnectedNotActive", label(viewed), label(state.active));
      action = viewed;
      connectChosen.textContent = t("bookmarkServiceUseViewed", label(viewed));
    } else if (viewed !== state.active) {
      text = viewed === "pinboard" ? t("bookmarkServicePendingPinboard", label(state.active))
        : t("bookmarkServicePending", label(state.active), label(viewed));
    } else if (state.chosen !== state.active && !state.ready[state.chosen]) {
      text = t("bookmarkServiceChosenNotConnected", label(state.chosen), label(state.active));
      action = state.chosen;
      connectChosen.textContent = t("bookmarkServiceConnectChosen", label(state.chosen));
    }
    if (action) connectChosen.dataset.service = action;
    note.textContent = text;
    note.hidden = !text;
    actions.hidden = !action;
  }
  function pbpOptSyncBookmarkServiceNote() {
    _bookmarkServiceNoteTail = _bookmarkServiceNoteTail.then(pbpOptRenderBookmarkServiceNote)
      .catch(error => console.warn("[bookmark-service] note update failed:", error?.name, error?.message));
    return _bookmarkServiceNoteTail;
  }
  function pbpOptBookmarkServicePicked(event) {
    const service = event.target.value;
    _bookmarkServicePicksOpen++;
    // Same queue as the note, so a note never reads between a pick and its switch.
    _bookmarkServiceNoteTail = _bookmarkServiceNoteTail.then(async () => {
      try {
        const state = await pbpReadBookmarkServiceState();
        // Between services this device has connected, picking one is the switch.
        if (pbpOptViewedBookmarkService() === service && service !== state.active && state.ready[service]) {
          const saved = await pbpSwitchBookmarkService(service);
          // Another window may switch again before this page receives its own
          // successful response. The next render compares against our pick.
          if (saved.ok) _bookmarkServiceShownActive = service;
          else console.warn("[bookmark-service] switch failed:", saved.error?.name, saved.error?.message);
        }
      } catch (error) {
        console.warn("[bookmark-service] switch failed:", error?.name, error?.message);
      } finally {
        _bookmarkServicePicksOpen--;
      }
      await pbpOptRenderBookmarkServiceNote();
    }).catch(error => console.warn("[bookmark-service] note update failed:", error?.name, error?.message));
    return _bookmarkServiceNoteTail;
  }
  // Pinboard has no Connect button: a token that passes Test connection while
  // its form shows is the login (options-connectivity.js fires the event).
  document.addEventListener("pbp:pinboard-token-ok", async (event) => {
    const token = event.detail?.token;
    if (typeof token !== "string" || pbpOptViewedBookmarkService() !== "pinboard"
        || $id("opt-pinboard-token").value.trim() !== token) return;
    try {
      // The tested token is this device's Pinboard login (shared.js
      // PBP_PINBOARD_VERIFIED_KEY), recorded even when Pinboard is in use already.
      const patch = {pinboardToken:obfuscateKey(token), ...await pbpPinboardVerifiedPatch(token)};
      const saved = (await pbpReadBookmarkServiceState()).active === "pinboard"
        ? await persistSettings(patch) : await pbpSwitchBookmarkService("pinboard", patch);
      if (!saved.ok) console.warn("[bookmark-service] Pinboard switch failed:", saved.error?.name, saved.error?.message);
    } catch (error) {
      console.warn("[bookmark-service] Pinboard switch failed:", error?.name, error?.message);
    }
    await pbpOptSyncBookmarkServiceNote();
  });
  $id("bookmark-service-connect-chosen").addEventListener("click", (event) => {
    const radio = document.querySelector(`input[name="bookmark-service"][value="${event.currentTarget.dataset.service}"]`);
    if (!radio) return;
    radio.checked = true;
    radio.dispatchEvent(new Event("change", {bubbles:true}));
    radio.focus();
  });
  chrome.storage.onChanged?.addListener((changes, area) => {
    if ((area === "sync" || area === "local")
        && (pbpBookmarkSettingsChanged(changes) || changes.optSyncEnabled || changes.syncApiKeys)) void pbpOptSyncBookmarkServiceNote();
  });
  document.addEventListener("pbp:i18n-applied", () => { void pbpOptSyncBookmarkServiceNote(); });
  for (const radio of document.querySelectorAll('input[name="bookmark-service"]')) {
    radio.checked = radio.value === pbpBookmarkServiceId(s);
    radio.addEventListener("change", refreshBookmarkServiceFields);
    radio.addEventListener("change", pbpOptBookmarkServicePicked);
    // The overview's bookmark card and the "set up AI" nudge follow the chosen service.
    radio.addEventListener("change", () => scheduleConnectionOverview());
  }
  refreshBookmarkServiceFields();
  void pbpOptSyncBookmarkServiceNote();
  // A deep link (#tags) can open the Tags panel before the stored service is
  // checked above; its no-auth explanation read no service then.
  refreshActiveBookmarkFields(pbpBookmarkServiceId(s));
  // ---- Access gateway form (Cloudflare Access or custom headers) ----
  // Like the URL and token, the gateway is only written by a successful
  // Connect, sealed inside the credential envelope; the form never autosaves.
  // Values are secrets: never logged, never put in status text.
  const gatewayStored = {};
  const gatewayFields = service => [...document.querySelectorAll(`#${service}-gateway-cloudflare input, #${service}-gateway-custom input`)];
  // Synchronous on purpose: Connect reads it before permissions.request.
  function pbpOptGatewayRead(service) {
    const type = $id("opt-" + service + "-gateway").value;
    if (type === "cloudflare") {
      const fields = [$id("opt-" + service + "-cf-id"), $id("opt-" + service + "-cf-secret")];
      const checked = pbpBookmarkGatewayNormalize({type, headers:PBP_BOOKMARK_GATEWAY_CF_NAMES.map((name, i) => [name, fields[i].value.trim()])});
      return checked.ok ? {ok:true, gateway:checked.gateway} : {ok:false, error:checked.error, field:fields[Math.max(0, checked.row)]};
    }
    if (type !== "custom") return {ok:true, gateway:null};
    const rows = [];
    for (let i = 1; i <= 4; i++) {
      const name = $id(`opt-${service}-gw-name-${i}`), value = $id(`opt-${service}-gw-value-${i}`);
      const pair = [name.value.trim(), value.value.trim()];
      if (pair[0] || pair[1]) rows.push({pair, name, value});
    }
    const checked = pbpBookmarkGatewayNormalize({type, headers:rows.map(row => row.pair)});
    if (checked.ok) return {ok:true, gateway:checked.gateway};
    // The predicate counts only the non-empty rows; map its row back to the inputs.
    const row = rows[checked.row];
    return {ok:false, error:checked.error, field:row ? row[checked.field === "value" ? "value" : "name"] : $id(`opt-${service}-gw-name-1`)};
  }
  function pbpOptGatewaySync(service) {
    const type = $id("opt-" + service + "-gateway").value;
    $id(service + "-gateway-cloudflare").hidden = type !== "cloudflare";
    $id(service + "-gateway-custom").hidden = type !== "custom";
    // The ? is a stable anchor: the gateway errors send the user here whatever
    // the type is. Each type shows its own help; None says when a gateway is needed at all.
    $id(service + "-gateway-none-help").hidden = type !== "none";
    $id(service + "-gateway-cf-help").hidden = type !== "cloudflare";
    $id(service + "-gateway-custom-help").hidden = type !== "custom";
    pbpOptConnectPendingSync(service);
  }
  // "Not applied yet" is said by state, not by a standing sentence (U4): the
  // warning shows while the URL, token or gateway in the form differs from the
  // saved connection -- including a first fill, which differs from nothing.
  // An unreadable gateway form counts as modified: it differs from any valid stored one.
  const connectStored = {};
  const singleFileToggle = $id("opt-linkding-singlefile");
  let singleFileReady = false;
  function pbpOptConnectPendingSync(service) {
    const pending = $id(service + "-connect-pending");
    if (!pending || !connectStored[service]) return;
    const urlRaw = $id("opt-" + service + "-url").value.trim();
    const read = pbpOptGatewayRead(service);
    pending.hidden = (pbpBookmarkEndpoint(urlRaw) || urlRaw) === connectStored[service].url &&
      $id("opt-" + service + "-token").value.trim() === connectStored[service].token &&
      read.ok && JSON.stringify(read.gateway) === JSON.stringify(gatewayStored[service] || null);
    if (service === "linkding") {
      singleFileToggle.disabled = !pending.hidden || !singleFileReady;
      const label = $id("opt-linkding-singlefile-label");
      label.dataset.i18n = singleFileToggle.disabled ? "optLinkdingSingleFileConnect" : "optLinkdingSingleFile";
      label.textContent = t(label.dataset.i18n);
    }
    if (pending.hidden && pbpConnectFailed.delete(service)) void renderConnectionOverview();
  }
  function pbpOptGatewayFill(service, connection) {
    const type = connection?.gatewayType === "cloudflare" || connection?.gatewayType === "custom" ? connection.gatewayType : "none";
    const headers = type === "none" ? [] : (connection.headers || []).map(row => [...row]);
    const select = $id("opt-" + service + "-gateway");
    select.value = type;
    $id("opt-" + service + "-cf-id").value = type === "cloudflare" ? headers[0]?.[1] || "" : "";
    $id("opt-" + service + "-cf-secret").value = type === "cloudflare" ? headers[1]?.[1] || "" : "";
    for (let i = 1; i <= 4; i++) {
      $id(`opt-${service}-gw-name-${i}`).value = type === "custom" ? headers[i - 1]?.[0] || "" : "";
      $id(`opt-${service}-gw-value-${i}`).value = type === "custom" ? headers[i - 1]?.[1] || "" : "";
    }
    gatewayStored[service] = type === "none" ? null : {type, headers};
    window.pbpListboxSync?.(select);
    pbpOptGatewaySync(service);
  }
  // One numbered name per header row, so a screen reader (and an error mark)
  // can tell the four apart. Set here, not by data-i18n: the number is an argument.
  // Re-run on pbp:i18n-applied, or a language switch leaves the old names behind.
  const pbpOptGatewayHeaderNames = () => {
    for (const label of document.querySelectorAll("label[data-gw-header]")) label.textContent = t("bookmarkGatewayHeaderN", label.dataset.gwHeader);
    for (const input of document.querySelectorAll("input[data-gw-header-name]")) input.setAttribute("aria-label", t("bookmarkGatewayHeaderNameN", input.dataset.gwHeaderName));
    for (const input of document.querySelectorAll("input[data-gw-header-value]")) input.setAttribute("aria-label", t("bookmarkGatewayHeaderValueN", input.dataset.gwHeaderValue));
  };
  pbpOptGatewayHeaderNames();
  document.addEventListener("pbp:i18n-applied", pbpOptGatewayHeaderNames);
  for (const service of ["karakeep", "linkding"]) {
    $id("opt-" + service + "-url").value = s[service + "Url"] || "";
    $id("opt-" + service + "-token").value = pbpBookmarkConnection({...s,bookmarkService:service}).token;
    const urlLoaded = $id("opt-" + service + "-url").value.trim();
    connectStored[service] = {url:pbpBookmarkEndpoint(urlLoaded) || urlLoaded, token:$id("opt-" + service + "-token").value.trim()};
    pbpOptGatewayFill(service, pbpBookmarkConnection({...s,bookmarkService:service}));
    for (const id of ["-url", "-token"]) $id("opt-" + service + id).addEventListener("input", () => pbpOptConnectPendingSync(service));
    $id("opt-" + service + "-gateway").addEventListener("change", () => {
      // A mark on a field the new choice hides would otherwise outlive it.
      for (const field of gatewayFields(service)) pbpOptClearFieldInvalid?.(field);
      pbpOptGatewaySync(service);
    });
    for (const field of gatewayFields(service)) field.addEventListener("input", () => pbpOptGatewaySync(service));
    // The one writer of the Connect status line, shared by Connect and
    // Disconnect below. Every write sets a state class (pending / ok / bad); a
    // bare textContent would paint an error in the success colour.
    // The text may be a function: the line is kept as (state, text maker) so a
    // language change (pbp:i18n-applied) can say the same thing in the new language.
    const status = $id("connect-" + service + "-status");
    let lastConnectStatus = null;
    const setConnectStatus = (state, makeText) => {
      lastConnectStatus = state === "clear" ? null : { state, makeText };
      const text = typeof makeText === "function" ? makeText() : makeText;
      if (state === "pending") {
        status.classList.remove("ok", "bad", "warn");
        status.classList.add("pending");
        status.textContent = text;
      } else if (state === "clear") {
        status.classList.remove("pending", "ok", "bad", "warn");
        status.textContent = "";
      } else {
        status.classList.remove("pending", "warn");
        setStatusIcon(status, state === "ok", text);
      }
    };
    document.addEventListener("pbp:i18n-applied", () => {
      if (lastConnectStatus) setConnectStatus(lastConnectStatus.state, lastConnectStatus.makeText);
    });
    $id("connect-" + service).addEventListener("click", async () => {
      const rawUrl = $id("opt-" + service + "-url").value;
      const baseUrl = pbpBookmarkEndpoint(rawUrl);
      const token = $id("opt-" + service + "-token").value.trim();
      const button = $id("connect-" + service);
      if (button.ariaDisabled === "true") return;
      const urlField = $id("opt-" + service + "-url"), tokenField = $id("opt-" + service + "-token");
      const statusId = "connect-" + service + "-status";
      pbpOptClearFieldInvalid?.(urlField);
      pbpOptClearFieldInvalid?.(tokenField);
      if (!baseUrl || !token) {
        // A typed address the endpoint rule refused (plain http on a public host,
        // credentials in the URL, ...) is a URL problem, not a missing field.
        const urlRaw = urlField.value.trim();
        const urlBad = !baseUrl;
        setConnectStatus("bad", () => t(urlBad && urlRaw ? "bookmarkUrlInvalid" : "bookmarkInvalidConfig"));
        pbpOptMarkFieldInvalid?.(urlBad ? urlField : tokenField, statusId);
        return;
      }
      // Validated before any permission prompt or request.
      const gatewayRead = pbpOptGatewayRead(service);
      if (!gatewayRead.ok) {
        setConnectStatus("bad", () => t(PBP_BOOKMARK_GATEWAY_ERROR_KEYS[gatewayRead.error] || "bookmarkInvalidConfig"));
        pbpOptMarkFieldInvalid?.(gatewayRead.field, statusId);
        return;
      }
      const gateway = gatewayRead.gateway;
      const gatewayJson = JSON.stringify(gateway);
      pbpSetOptionsButtonBusy(button, true);
      setConnectStatus("pending", () => t("bookmarkConnecting"));
      try {
        // Called directly in the click handler to preserve Chrome's user gesture.
        const granted = await chrome.permissions.request({origins:[pbpEndpointOriginPattern(baseUrl)]});
        if (!granted) { setConnectStatus("bad", () => t("connectionAccessDenied", t("bookmarkConnect"))); pbpConnectFailed.add(service); void renderConnectionOverview(); return; }
        const result = await chrome.runtime.sendMessage({type:"bookmark_connect",service,baseUrl,token,gateway});
        const hint = result?.ok === false && result.error === "network"
          ? await pbpGetLoopbackLnaHint({ url: rawUrl, hostGranted: granted, isNetworkFailure: true, hasHttpStatus: !!result.status }) : "";
        const gatewayNow = pbpOptGatewayRead(service);
        if (pbpBookmarkEndpoint($id("opt-" + service + "-url").value) !== baseUrl || $id("opt-" + service + "-token").value.trim() !== token ||
          !gatewayNow.ok || JSON.stringify(gatewayNow.gateway) !== gatewayJson) { setConnectStatus("clear"); return; }
        if (!result?.ok) {
          const failure = {reason:result?.error, httpStatus:result?.status};
          const failureKey = pbpBookmarkFailureKey(failure, service);
          // The shared auth copy says "check the token in Settings", which points
          // at the page the user is already on; here the token field is just above.
          const authRejected = failureKey === "bookmarkErrAuth";
          setConnectStatus("bad", () => {
            const message = authRejected ? t("bookmarkConnectErrAuth")
              : failureKey === "bookmarkPermissionDenied" ? t("connectionAccessDenied", t("bookmarkConnect"))
              : failureKey ? t(failureKey, ...pbpBookmarkFailureArgs(failure))
              : t(result?.error === "invalid_request" ? "bookmarkInvalidConfig" : "bookmarkConnectFailed");
            return pbpFormatLoopbackLnaHint(message, hint);
          });
          if (authRejected) pbpOptMarkFieldInvalid?.(tokenField, statusId);
          // The server answered with a web page (wrong port or path): the
          // address is what to fix. gateway_redirect points at the gateway
          // instead, so it leaves the address unmarked.
          else if (result?.error === "not_api") pbpOptMarkFieldInvalid?.(urlField, statusId);
          pbpConnectFailed.add(service);
          void renderConnectionOverview();
          return;
        }
        const fresh = await pbpReadSettingsWithSecrets(SETTINGS_DEFAULTS);
        // Same URL and token keep the connection ID, so a gateway-only change keeps queued linkding saves.
        const connectionId = pbpBookmarkReusableConnectionId(fresh, service, baseUrl, token) || crypto.randomUUID();
        const patch = {[service + "Url"]:baseUrl,
          [service + "Token"]:pbpBookmarkCredentialSeal({baseUrl, token, connectionId, userId:result.identity.id, gateway, ...(service === "linkding" ? {sharing:result.identity.sharing === true} : {})})};
        // A successful Connect is what switches this device to the service
        // (unless the user has moved to another service's form meanwhile).
        if (document.querySelector('input[name="bookmark-service"]:checked')?.value === service) {
          patch.bookmarkService = service;
          patch[PBP_BOOKMARK_ACTIVE_KEY] = service;
        }
        // Local-only; differs on every success so open readers re-check even when nothing else changed.
        patch[PBP_BOOKMARK_CONNECT_MARK_KEY] = {service, at:Date.now()};
        if (service === "karakeep") Object.assign(patch, pbpKarakeepConnectBindingPatch(fresh,
          "karakeep:" + baseUrl + ":" + result.identity.id, result.readLaterListId));
        const saved = await persistSettings(patch);
        setConnectStatus(saved.ok ? "ok" : "bad", () => t(saved.ok ? "bookmarkConnected" : "bookmarkConnectFailed"));
        if (saved.ok) {
          pbpConnectFailed.delete(service);
          gatewayStored[service] = gateway; connectStored[service] = {url:baseUrl, token}; pbpOptGatewaySync(service); $id("disconnect-" + service).hidden = false;
          syncConnectionState().catch(error => console.warn("[bookmark-connect] state read failed:", error?.name, error?.message));
        }
        void renderConnectionOverview();
      } catch (error) {
        console.warn("[bookmark-connect] failed:", error?.name, error?.message);
        setConnectStatus("bad", () => t("bookmarkConnectFailed"));
        pbpConnectFailed.add(service);
        void renderConnectionOverview();
      } finally { pbpSetOptionsButtonBusy(button, false); }
    });
    // Disconnect: the same credential removal as the popup's Log out. The
    // button shows only while the service holds a usable connection.
    const disconnectButton = $id("disconnect-" + service);
    // What the stored connection looks like here: the Disconnect button, the
    // linkding sharing hint (which only makes sense once connected) and, on
    // load, the status line -- a reopened page would otherwise show nothing
    // but the Disconnect button. Never requests a permission.
    const connectionQuery = {
      [service + "Url"]: SETTINGS_DEFAULTS[service + "Url"],
      [service + "Token"]: SETTINGS_DEFAULTS[service + "Token"],
      ...(service === "linkding" ? {linkdingSingleFile:false} : {}),
    };
    let displayedConnection = null;
    let connectionStateSeq = 0;
    let initialStatusPending = true;
    const syncConnectionState = async ({ initial = false, seed = null } = {}) => {
      if (initial) initialStatusPending = true;
      const seq = ++connectionStateSeq;
      const fresh = seed
        ? {
          [service + "Url"]: seed[service + "Url"],
          [service + "Token"]: seed[service + "Token"],
          ...(service === "linkding" ? { linkdingSingleFile: seed.linkdingSingleFile } : {}),
        }
        : await pbpReadSettingsWithSecrets(connectionQuery);
      if (seq !== connectionStateSeq) return;
      const connection = pbpBookmarkConnection({...fresh, bookmarkService:service});
      const ready = !!connection.account && await pbpBookmarkServiceReadyHere(fresh, service);
      const singleFile = service === "linkding" && await pbpSingleFileEnabled(connection.account, fresh.linkdingSingleFile);
      if (seq !== connectionStateSeq) return;
      displayedConnection = connection;
      disconnectButton.hidden = !connection.account;
      if (service === "linkding") {
        singleFileReady = ready && connection.baseUrl === connectStored.linkding.url && connection.token === connectStored.linkding.token;
        singleFileToggle.checked = singleFile && singleFileReady;
        pbpOptConnectPendingSync(service);
      }
      const paintInitial = initialStatusPending;
      initialStatusPending = false;
      const sharingHint = $id("linkding-sharing-hint");
      if (sharingHint && service === "linkding") sharingHint.hidden = !ready;
      if (paintInitial && ready && !lastConnectStatus) {
        let host = "";
        try { host = new URL(connection.baseUrl).host; } catch (_) { /* swallow-ok: unreadable server URL suppresses host status */ }
        if (host) setConnectStatus("ok", () => t("bookmarkConnectedHost", host));
      }
    };
    chrome.storage.onChanged?.addListener((changes, area) => {
      if ((area === "sync" || area === "local") && (changes[service + "Token"] || changes[service + "Url"] ||
          changes.optSyncEnabled || changes.syncApiKeys || (service === "linkding" && (changes.linkdingSingleFileOwner || changes.linkdingSingleFile)))) {
        syncConnectionState().catch((error) => console.warn("[bookmark-connect] state refresh failed:", error?.name));
      }
    });
    syncConnectionState({ initial: true, seed: !_bootConnectionSeedStale ? _rawBootSettings : null })
      .catch(error => console.warn("[bookmark-connect] state read failed:", error?.name, error?.message));
    if (service === "linkding") singleFileToggle.addEventListener("change", () => {
      const expectedConnection = displayedConnection;
      const enabled = singleFileToggle.checked;
      singleFileToggle.checked = !enabled;
      const save = async () => {
        if (!expectedConnection?.account) return;
        const result = await persistSettings({linkdingSingleFile:enabled}, {expectedConnection});
        if (!result.ok) setConnectStatus("bad", () => t("optSaveFailed"));
        await syncConnectionState();
      };
      if (!enabled) { void save().catch(reportAutoSaveFailure); return; }
      if (!expectedConnection?.account || singleFileToggle.disabled) return;
      showConfirmPopover(singleFileToggle.closest?.(".pref-row") || singleFileToggle, {
        msg:t("singleFileConfirm"), subject:expectedConnection.baseUrl,
        detail:t("singleFileConfirmDetail"), yesText:t("confirm"), noText:t("cancel"), onConfirm:save,
      });
    });
    disconnectButton.addEventListener("click", () => {
      const expected = displayedConnection;
      if (!expected?.account) return;
      // Same anchored confirm as the popup's Log out, so it keeps that
      // popover's default styling.
      showConfirmPopover(disconnectButton, {
        msg: t("bookmarkDisconnectConfirm"),
        subject: expected.baseUrl,
        detail: t(service === "linkding" ? "bookmarkDisconnectDetailLinkding" : "bookmarkDisconnectDetail"),
        yesText: t("bookmarkDisconnect"),
        noText: t("cancel"),
        onConfirm: async () => {
          // Serialize with popup draft writes, including when this form's
          // service isn't the one the worker currently serves.
          const result = await navigator.locks.request("pbp-popup-drafts", async () => {
            const saved = await pbpBookmarkDisconnect(service, expected);
            if (saved.ok) {
              try {
                const prefix = "pbp-popup-draft:" + encodeURIComponent(expected.account) + ":";
                const keys = Object.keys(await chrome.storage.session.get(null)).filter(key => key.startsWith(prefix));
                if (keys.length) await chrome.storage.session.remove(keys);
              } catch (error) { console.warn("[bookmark-disconnect] draft clear failed:", error?.name, error?.message); }
            }
            return saved;
          });
          if (!result.ok) { setConnectStatus("bad", () => t("bookmarkDisconnectFailed")); return; }
          pbpConnectFailed.delete(service);
          $id("opt-" + service + "-token").value = "";
          connectStored[service] = {url:connectStored[service].url, token:""};
          pbpOptGatewayFill(service, null);
          pbpOptConnectPendingSync(service);
          setConnectStatus("ok", () => t("bookmarkDisconnected"));
          disconnectButton.hidden = true;
          void renderConnectionOverview();
        },
      });
    });
  }
  chrome.storage.onChanged?.removeListener?.(_onBootSettingsChanged);

  // ---- Custom AI provider entries ----
  // The editor model holds every entry's values (the shared #fields-custom
  // panel shows one at a time); their options must exist before the picker's
  // value is assigned, or a stored entry id would read back as "" and a save
  // would write that over aiProvider.
  pbpOptAiCustomEditorState = pbpOptAiCustomState(s);
  pbpOptAiCustomRenderOptions($id("opt-ai-provider"), pbpOptAiCustomEditorState, s.aiProvider);

  // ---- Fill text/password/select fields ----
  // A region or API format this version does not know leaves its select on no
  // option (value ""); saving then omits the key, so the stored value survives.
  const fieldMap = {
    // @generated:settings-schema start (field-map-head)
    "opt-pinboard-token": s.pinboardToken,
    "opt-ai-provider": s.aiProvider,
    // @generated:settings-schema end (field-map-head)
    // @generated:ai-providers start (field-map)
    "opt-gemini-key": s.geminiApiKey, "opt-gemini-model": s.geminiModel,
    "opt-openai-key": s.openaiApiKey, "opt-openai-model": s.openaiModel, "opt-openai-baseurl": s.openaiBaseUrl,
    "opt-claude-key": s.claudeApiKey, "opt-claude-model": s.claudeModel,
    "opt-deepseek-key": s.deepseekApiKey, "opt-deepseek-model": s.deepseekModel,
    "opt-qwen-key": s.qwenApiKey, "opt-qwen-model": s.qwenModel, "opt-qwen-region": s.qwenRegion, "opt-qwen-workspace": s.qwenWorkspaceId,
    "opt-minimax-key": s.minimaxApiKey, "opt-minimax-model": s.minimaxModel,
    "opt-openrouter-key": s.openrouterApiKey, "opt-openrouter-model": s.openrouterModel,
    "opt-groq-key": s.groqApiKey, "opt-groq-model": s.groqModel,
    "opt-mistral-key": s.mistralApiKey, "opt-mistral-model": s.mistralModel,
    "opt-cohere-key": s.cohereApiKey, "opt-cohere-model": s.cohereModel,
    "opt-siliconflow-key": s.siliconflowApiKey, "opt-siliconflow-model": s.siliconflowModel,
    "opt-zhipu-key": s.zhipuApiKey, "opt-zhipu-model": s.zhipuModel,
    "opt-kimi-key": s.kimiApiKey, "opt-kimi-model": s.kimiModel,
    "opt-ark-key": s.arkApiKey, "opt-ark-model": s.arkModel, "opt-ark-region": s.arkRegion,
    "opt-opencode-key": s.opencodeApiKey, "opt-opencode-model": s.opencodeModel, "opt-opencode-protocol": s.opencodeProtocol,
    "opt-commandcode-key": s.commandcodeApiKey, "opt-commandcode-model": s.commandcodeModel, "opt-commandcode-protocol": s.commandcodeProtocol,
    "opt-ollamacloud-key": s.ollamacloudApiKey, "opt-ollamacloud-model": s.ollamacloudModel,
    "opt-ollama-baseurl": s.ollamaBaseUrl, "opt-ollama-model": s.ollamaModel,
    // @generated:ai-providers end (field-map)
    // @generated:settings-schema start (field-map-tail)
    "opt-ai-tag-lang": s.aiTagLang,
    "opt-ai-summary-lang": s.aiSummaryLang,
    "opt-ai-cache-duration": s.aiCacheDuration,
    "opt-custom-tag-prompt": s.customTagPrompt,
    "opt-custom-summary-prompt": s.customSummaryPrompt,
    "opt-batch-tag": s.optBatchTag,
    "opt-lang": s.optLang,
    "opt-theme": s.optTheme,
    "qs-default-tags": s.qsDefaultTags,
    "rl-default-tags": s.rlDefaultTags,
    "opt-custom-font": s.customFont,
    "opt-custom-css": s.customOverlayCSS,
    "opt-ai-tag-separator": s.aiTagSeparator,
    "opt-jina-key": s.jinaApiKey,
    "opt-tag-presets": s.tagPresets,
    "opt-wayback-s3key": s.waybackS3Key,
    "opt-wayback-s3secret": s.waybackS3Secret,
    "opt-preview-ai-model": _previewModelMap[s.aiProvider || "gemini"] ?? "",
    "opt-translate-glossary": s.translateGlossary,
    "opt-selection-trigger": s.selectionTrigger,
    "dict-anki-format": s.dictAnkiFormat === "multilingual" ? "multilingual" : "legacy",
    "dict-anki-deck": s.dictAnkiDeck || "",
    "dict-anki-port": s.dictAnkiPort || "8765",
    "dict-anki-key": s.dictAnkiKey || "",
    "dict-eudic-token": s.dictEudicToken || "",
    "dict-tts-voice": s.dictTtsVoice === "stella" || s.dictTtsVoice === "tide" ? s.dictTtsVoice : "browser",
    "opt-md-default-tags": s.mdDefaultTags,
    // @generated:settings-schema end (field-map-tail)
  };
  for (const [id, val] of Object.entries(fieldMap)) {
    const el = $id(id);
    if (el) el.value = val;
  }
  const deepseekKeyInput = $id("opt-deepseek-key");
  const deepseekToolsKeyInput = $id("opt-deepseek-tools-key");
  const deepseekToolsSummary = $id("deepseek-tools-summary");
  const deepseekExtraGuide = $id("deepseek-extra-guide");
  let _savedDeepseekKeyPresent = !!(s.deepseekApiKey && String(s.deepseekApiKey).trim());
  let _savedDeepseekKeyWriteSeq = 0;
  function syncDeepseekToolsSummary() {
    if (!deepseekToolsSummary) return;
    const hasKey = !!(deepseekKeyInput?.value.trim() || deepseekToolsKeyInput?.value.trim());
    deepseekToolsSummary.textContent = hasKey ? t("deepseekToolsKeyReady") : "";
  }
  function syncDeepseekExtraGuide() {
    if (!deepseekExtraGuide) return;
    const dsPanelShown = $id("fields-deepseek")?.hidden === false;
    const hideGuide = dsPanelShown || _savedDeepseekKeyPresent;
    deepseekExtraGuide.hidden = hideGuide;
    deepseekExtraGuide.toggleAttribute("data-search-skip", hideGuide);
  }
  if (deepseekToolsKeyInput) deepseekToolsKeyInput.value = s.deepseekApiKey || "";
  syncDeepseekToolsSummary();
  const mistralKeyInput = $id("opt-mistral-key");
  const mistralOcrKeyInput = $id("opt-mistral-ocr-key");
  const mistralOcrSummary = $id("mistral-ocr-summary");
  function syncMistralOcrSummary() {
    if (!mistralOcrSummary) return;
    const hasKey = !!(mistralKeyInput?.value.trim() || mistralOcrKeyInput?.value.trim());
    mistralOcrSummary.textContent = hasKey ? t("deepseekToolsKeyReady") : "";
  }
  if (mistralOcrKeyInput) mistralOcrKeyInput.value = s.mistralApiKey || "";
  syncMistralOcrSummary();
  // Show default prompts as placeholder so users see them when field is empty
  $id("opt-custom-tag-prompt").placeholder = DEFAULT_TAG_PROMPT;
  $id("opt-custom-summary-prompt").placeholder = DEFAULT_SUMMARY_PROMPT;
  syncPromptStates();

  // AI Content Source radio
  const srcRadio = document.querySelector(`input[name="ai-content-source"][value="${pbpNormalizeExtractEngine(s.aiContentSource)}"]`);
  if (srcRadio) srcRadio.checked = true;

  // Tag Sync Mode radio
  const tsRadio = document.querySelector(`input[name="tag-sync-mode"][value="${s.tagSyncMode || 'cached'}"]`);
  if (tsRadio) tsRadio.checked = true;

  // Background Save Mode radio
  const bsRadio = document.querySelector(`input[name="bgsave-mode"][value="${s.bgSaveMode || 'merge'}"]`);
  if (bsRadio) bsRadio.checked = true;

  // Markdown export image policy select
  const mdImgSel = $id("opt-md-image-policy");
  if (mdImgSel) mdImgSel.value = s.mdExportImagePolicy || "keep";
  // S1 fix (stage-3b Task 5): every direct `.value =` write above (opt-lang,
  // opt-theme, the three ai-behavior selects, this one) fires no 'change'
  // event, so a listbox button enhanced before this async settings load
  // resolves would otherwise keep showing whatever it displayed at
  // listbox.js's own one-shot DOMContentLoaded rAF sync (which race-
  // condition-loses whenever chrome.storage.local.get resolves on a later
  // macrotask than that rAF). One generic re-sync right after the load
  // path's last select write closes the race for every current and future
  // data-listbox select, the same way applyPreset()'s own #opt-theme-only
  // sync already closes it for the appearance-reset path below.
  document.querySelectorAll("select[data-listbox]").forEach((sel) => window.pbpListboxSync?.(sel));
  // Video preview (research T6.1 / T3.5)
  const vidLang = $id("opt-md-video-lang");
  // Shown canonical (Codex review F19): a legacy raw value such as " EN-us,
  // zh-CN " is displayed -- and, since the collected form differs from the
  // stored raw string, re-saved -- in the normalised form the pickers use.
  if (vidLang) vidLang.value = pbpVideoLangPrefs(s.mdVideoLangPref).join(", ");
  // Migrate the legacy obsidian* keys into exportTargets.obsidian (one-time,
  // non-destructive — old keys stay readable as a fallback).
  const _et = s.exportTargets || {};
  if (!_et.obsidian && (s.obsidianEnabled || s.obsidianVault || s.obsidianFolder)) {
    _et.obsidian = { enabled: !!s.obsidianEnabled, vault: s.obsidianVault || "", folder: s.obsidianFolder || "" };
  }
  renderExportTargets(_et);
  pbpAccRestore(document); // restore every keyed disclosure (static sections + Send-to cards)
  setTimeout(() => { pbpAccRestoring = false; }, 0);

  // ---- Fill checkbox fields ----
  const checkMap = {
    // @generated:settings-schema start (check-map)
    "opt-private-default": s.optPrivateDefault,
    "opt-private-incognito": s.optPrivateIncognito,
    "opt-readlater-default": s.optReadlaterDefault,
    "opt-auto-description": s.optAutoDescription,
    "opt-blockquote": s.optBlockquote,
    "opt-include-referrer": s.optIncludeReferrer,
    "opt-ai-auto-tags": s.optAiAutoTags,
    "opt-ai-use-transcript": s.aiUseTranscript !== false,
    "qs-auto-notes": s.qsAutoNotes,
    "qs-blockquote": s.qsBlockquote,
    "qs-ai-tags": s.qsAiTags,
    "qs-ai-summary": s.qsAiSummary,
    "rl-auto-notes": s.rlAutoNotes,
    "rl-blockquote": s.rlBlockquote,
    "rl-ai-tags": s.rlAiTags,
    "rl-ai-summary": s.rlAiSummary,
    "opt-batch-tag-enabled": s.optBatchTagEnabled,
    "opt-backup-include-highlights": s.backupIncludeHighlights !== false,
    "opt-backup-include-vocabulary": s.backupIncludeVocabulary !== false,
    "opt-backup-include-ask": s.backupIncludeAsk !== false,
    "opt-backup-include-dict": s.backupIncludeDict !== false,
    "batch-ai-tags": s.batchAiTags,
    "batch-ai-summary": s.batchAiSummary,
    "batch-skip-existing": s.batchSkipExisting,
    "opt-show-recent": s.optShowRecent,
    "opt-show-search": s.optShowSearch,
    "notify-quick-save": s.notifyQuickSave,
    "notify-read-later": s.notifyReadLater,
    "notify-tab-set": s.notifyTabSet,
    "notify-batch-save": s.notifyBatchSave,
    "notify-errors": s.notifyErrors,
    "opt-respect-tag-case": s.optRespectTagCase,
    "offline-queue-enabled": s.offlineQueueEnabled,
    "opt-show-badge": s.optShowBadge,
    "opt-check-bookmark-status": s.optCheckBookmarkStatus,
    "opt-linkding-preload": s.linkdingPreload === true,
    "opt-linkding-browser-metadata": s.linkdingBrowserMetadata !== false,
    "opt-linkding-singlefile": s.linkdingSingleFile === true,
    "opt-show-suggest-tags": s.optShowSuggestTags,
    "opt-show-ai-summary": s.optShowAiSummary,
    "opt-show-ai-tags": s.optShowAiTags,
    "opt-show-quick-links": s.optShowQuickLinks,
    "opt-show-quick-row": s.optShowQuickRow,
    "opt-auto-close": s.optAutoCloseAfterSave,
    "opt-popup-follow-theme": s.optPopupFollowTheme,
    "opt-md-frontmatter": s.mdExportFrontmatter,
    "opt-md-extended-meta": s.mdExportExtendedMeta,
    "opt-md-include-toc": s.mdExportIncludeToc,
    "opt-md-include-hl": s.mdExportIncludeHighlights,
    "opt-md-video-use-login": s.mdVideoUseLogin === true,
    "opt-md-video-pause-lookup": s.mdVideoPauseOnLookup !== false,
    "opt-md-video-dark": s.mdVideoDarkScheme === true,
    "opt-tag-sort-by-pop": s.tagSortByPopEnabled,
    "opt-wayback-enabled": s.waybackArchiveEnabled === true,
    "opt-wayback-batch": s.waybackArchiveBatch === true,
    "opt-wayback-skip-private": s.waybackSkipPrivate !== false,
    "opt-preview-ai-enabled": s.previewAiEnabled !== false,
    "opt-preview-skim": s.previewSkimEnabled === true,
    "opt-tr-hotkey-confirm": s.trHotkeyConfirm !== false,
    "dict-echo-enabled": s.dictEchoEnabled === true,
    "opt-reader-voice-input": s.readerVoiceInputEnabled === true,
    "opt-md-default-zen": s.mdDefaultZen === true,
    // @generated:settings-schema end (check-map)
  };
  for (const [id, val] of Object.entries(checkMap)) {
    if (id === "opt-linkding-singlefile") continue; // syncConnectionState includes local confirmation.
    const el = $id(id);
    if (el) el.checked = val;
  }
  if ($id("dict-default-view")) $id("dict-default-view").value = pbpDictDefaultView(s);
  if ($id("dict-learner-native-language")) $id("dict-learner-native-language").value = typeof s.dictLearnerNativeLanguage === "string" ? s.dictLearnerNativeLanguage.slice(0, 80) : "";
  if ($id("dict-learner-level")) $id("dict-learner-level").value = ["beginner", "intermediate", "advanced"].includes(s.dictLearnerLevel) ? s.dictLearnerLevel : "";
  // These values land after the generic field-map sync above.
  for (const id of ["dict-default-view", "dict-learner-level"]) {
    if ($id(id)) window.pbpListboxSync?.($id(id));
  }
  // ---- Preview AI: translation target language (select + custom free-text) ----
  // Stored value is either an option code or a free-text language name; map it
  // back onto the two controls. Guard against a hand-edited backup that smuggled
  // in the "custom" sentinel (resolveTranslateTargetLang never persists it).
  {
    const sel = $id("translate-target-lang");
    const customEl = $id("translate-target-lang-custom");
    if (sel && customEl) {
      const stored = s.translateTargetLang || "auto";
      const codes = Array.from(sel.options).map(o => o.value);
      if (stored !== "custom" && codes.includes(stored)) {
        sel.value = stored;
      } else if (stored === "custom") {
        sel.value = "auto";
      } else {
        sel.value = "custom";
        customEl.value = stored;
      }
      syncTranslateLangCustomState();
      sel.addEventListener("change", syncTranslateLangCustomState);
    }
  }

  // Keep the AI definition preference independent of both the UI locale and
  // the source-language selector. The custom sentinel never reaches storage.
  {
    const sel = $id("dict-definition-lang");
    const custom = $id("dict-definition-lang-custom");
    if (sel && custom) {
      const stored = String(s.dictDefinitionLang || "").replace(/[\p{Cc}\p{Cf}]/gu, "").trim().slice(0, 80);
      const known = [...sel.options].some(o => o.value === stored && o.value !== "custom");
      sel.value = stored === "custom" ? "" : known ? stored : "custom";
      custom.value = known || stored === "custom" ? "" : stored;
      syncDictDefinitionLangCustomState();
      sel.addEventListener("change", syncDictDefinitionLangCustomState);
    }
  }

  // ---- Popup width (B9) ----
  // Keep the committed width separate from the editable number. Any other
  // setting can flush the whole form while this input is blank or incomplete.
  let popupWidth = Number(s.popupWidth) || 550;
  const customInput = $id("opt-popup-width-custom");
  const customRadio = document.querySelector('input[name="popup-width-preset"][value="custom"]');
  function showPopupWidth(width) {
    popupWidth = width;
    const preset = document.querySelector(`input[name="popup-width-preset"][value="${width}"]`);
    const radio = preset || customRadio;
    if (radio) radio.checked = true;
    if (customInput) {
      customInput.placeholder = String(width);
      customInput.value = preset ? "" : String(width);
    }
  }
  showPopupWidth(popupWidth);
  if (customInput && customRadio) {
    document.querySelectorAll('input[name="popup-width-preset"]:not([value="custom"])').forEach((radio) => {
      radio.addEventListener("change", () => {
        if (radio.checked) showPopupWidth(Number(radio.value));
      });
    });
    customRadio.addEventListener("change", () => {
      if (customRadio.checked) customInput.value = String(popupWidth);
    });
    customInput.addEventListener("input", () => { customRadio.checked = true; });
    customInput.addEventListener("blur", (event) => {
      if (!customRadio.checked) return;
      const raw = customInput.valueAsNumber;
      if (!Number.isFinite(raw)) { showPopupWidth(popupWidth); return; }
      const width = Math.max(420, Math.min(720, Math.trunc(raw)));
      const changed = width !== popupWidth;
      showPopupWidth(width);
      if (changed) scheduleAutoSave(event);
    });
    customInput.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      customInput.blur();
    });
  }

  // ---- URL Clean settings (B4) ----
  const urlClean = s.urlClean || { enabled: true, onPopupOpen: true, onPaste: true, aggressiveMode: false, customParams: [], excludeParams: [] };
  $id("opt-urlclean-enabled").checked = !!urlClean.enabled;
  $id("opt-urlclean-on-open").checked = !!urlClean.onPopupOpen;
  $id("opt-urlclean-on-paste").checked = !!urlClean.onPaste;
  $id("opt-urlclean-aggressive").checked = !!urlClean.aggressiveMode;
  $id("opt-urlclean-custom").value = (urlClean.customParams || []).join("\n");
  $id("opt-urlclean-exclude").value = (urlClean.excludeParams || []).join("\n");
  syncSubRows();

  // optSyncEnabled is device-local; syncApiKeys is one Chrome-account-wide
  // marker because the credentials themselves share chrome.storage.sync.
  let initialSyncState;
  try {
    initialSyncState = await pbpReadSecretSyncState({
      includeGlobalWhenSyncOff: true,
      persistInferredState: false,
    });
  } catch (e) {
    console.warn("[options] initial sync state read failed:", e?.name);
    const localState = await chrome.storage.local.get({ optSyncEnabled: false });
    initialSyncState = { optSyncEnabled: !!localState.optSyncEnabled, syncApiKeys: false };
  }
  const { optSyncEnabled, syncApiKeys } = initialSyncState;
  const syncToggle = $id("opt-sync-enabled");
  if (syncToggle) syncToggle.checked = optSyncEnabled;

  // The account-wide key toggle remains disabled on a device whose ordinary
  // settings sync is off; that device keeps using its local credential copy.
  const syncKeysToggle = $id("opt-sync-api-keys");
  if (syncKeysToggle) {
    syncKeysToggle.checked = syncApiKeys;
    // Keep the toggle operable on a sync-off device while the account-wide
    // marker says credentials still sit in chrome.storage.sync: turning it
    // OFF there is the only product path that scrubs them (the enable
    // direction stays a no-op — pbpEnableSyncApiKeys gates on optSyncEnabled
    // and the checkbox snaps back). Disabled only when there is nothing to
    // recover.
    syncKeysToggle.disabled = !optSyncEnabled && !syncApiKeys;
  }
  // A greyed-out switch has to say why. Every path that changes the key
  // toggle's state writes .disabled (load, both handlers, their rollbacks), so
  // watch that attribute instead of threading a helper through each of them.
  // dataset.asking marks the handler's own brief disable while its confirm is
  // open, which is not the "settings sync is off" reason.
  const syncKeysRequires = $id("opt-sync-api-keys-requires");
  if (syncKeysToggle && syncKeysRequires) {
    const baseDescribedBy = syncKeysToggle.getAttribute("aria-describedby") || "";
    const showSyncKeysReason = () => {
      const blocked = syncKeysToggle.disabled && !syncKeysToggle.dataset.asking;
      syncKeysRequires.hidden = !blocked;
      syncKeysToggle.setAttribute("aria-describedby",
        blocked ? `${syncKeysRequires.id} ${baseDescribedBy}`.trim() : baseDescribedBy);
    };
    new MutationObserver(showSyncKeysReason).observe(syncKeysToggle, { attributes: true, attributeFilter: ["disabled"] });
    showSyncKeysReason();
  }
  await pbpRefreshSyncLocalFallbackStatus();

  // Sync toggle change: migrate settings then reload
  syncToggle?.addEventListener("change", async () => {
    const enabling = syncToggle.checked;
    let cancelled = false;
    // Declared out here because the post-reload watchdog below has to know
    // whether this run adopted the cloud profile (see its comment).
    let useCloud = false;
    if (syncKeysToggle) syncKeysToggle.disabled = !enabling && !syncKeysToggle.checked;
    const oldStorage = enabling ? chrome.storage.local : chrome.storage.sync;
    const newStorage = enabling ? chrome.storage.sync : chrome.storage.local;
    // This action reloads the page and migrates the persisted snapshot. Freeze
    // the debounce queue first so edits made immediately before the toggle are
    // neither lost on reload nor omitted from the migration source.
    await pauseOptionsAutoSave();
    const pendingSave = await saveAll();
    if (!pendingSave.ok) {
      const actual = await chrome.storage.local.get({ optSyncEnabled: !enabling }).catch((e) => { console.warn("[options] optSyncEnabled rollback read failed:", e?.name); return { optSyncEnabled: !enabling }; });
      syncToggle.checked = !!actual.optSyncEnabled;
      if (syncKeysToggle) syncKeysToggle.disabled = !actual.optSyncEnabled && !syncKeysToggle.checked;
      resumeOptionsAutoSave();
      return;
    }
    try {
      const beforeTransition = await chrome.storage.local.get({ optSyncEnabled: !enabling });
      // Never hold the origin-wide secret-storage Web Lock across a modal.
      // Chrome can suspend a tab-modal confirm when the options tab loses
      // focus; holding the lock there would also stall popup and SW reads.
      if (enabling && !beforeTransition.optSyncEnabled) {
        const cloud = await chrome.storage.sync.get(null);
        // Bookkeeping residue (optOverlayInLocal, _migrationV2, a stray
        // themePresetKey) and default-valued keys must not trigger this
        // dialog: choosing "use cloud" against a hollow profile silently
        // resets every local setting to defaults after the reload.
        // Deliberately NOT pbpCloudSettingsAvailable(): that probe drops every
        // API_KEY_FIELDS entry, and those all live in SETTINGS_DEFAULTS with a
        // "" default, so a cloud holding nothing but synced credentials would
        // read as hollow here and silence BOTH confirms — including the
        // overwrite branch, whose Cancel is the only way out of turning sync
        // on. The probe serves the sync-off hint only.
        if (pbpCloudHasMeaningfulSyncSettings(cloud)) {
          // Disabled while the question is open: re-clicking the switch would
          // start a second migration run under the first one's paused queue.
          syncToggle.disabled = true;
          setAwaitingChoice(true);
          const choice = await pbpAskSyncConflict(syncToggle.closest?.(".pref-row") || syncToggle);
          setAwaitingChoice(false);
          syncToggle.disabled = false;
          if (choice === "cloud") useCloud = true;
          else if (choice !== "overwrite") cancelled = true;
        }
      }
      if (cancelled) {
        syncToggle.checked = false;
        if (syncKeysToggle) syncKeysToggle.disabled = !syncKeysToggle.checked;
        resumeOptionsAutoSave();
        return;
      }
      await pbpWithSecretStorageLock(async () => {
        const fresh = await pbpReadSecretSyncStateUnlocked({ includeGlobalWhenSyncOff: true });
        if (!!fresh.optSyncEnabled === enabling) return;
        try {
          // Joining an existing Chrome account uses its cloud settings as the
          // source of truth. Local values remain untouched, so enabling sync on
          // a second device can never overwrite an established cloud profile.
          if (enabling && useCloud) {
            await chrome.storage.local.set({ optSyncEnabled: true });
            _settingsStorageCache = chrome.storage.sync;
            return;
          }

          // 1. Migrate regular settings
          const settingKeys = Object.keys(SETTINGS_DEFAULTS);
          let data = await oldStorage.get(settingKeys);
          data = await pbpResolveChunkedSettings(data, oldStorage, settingKeys);
          // K117: largeValues below is re-written into the destination area
          // verbatim. A chunked key the source area could not actually decode
          // must not be migrated as "empty" -- abort into the existing
          // rollback, same as the theme keys further down.
          await pbpAssertChunkedSettingsComplete(data);
          const largeValues = {};
          PBP_CHUNKED_SETTING_KEYS.forEach((key) => {
            if (Object.prototype.hasOwnProperty.call(data, key)) {
              largeValues[key] = data[key];
              delete data[key];
            }
          });
          // Keep the ordinary-settings migration from overwriting whichever
          // side currently owns the full credential/export-target snapshot.
          if (enabling) {
            if (!fresh.syncApiKeys) {
              const { main, secrets } = pbpSplitSecretBatch(data);
              if (Object.keys(secrets).length) await chrome.storage.local.set(secrets);
              await newStorage.set(main);
            } else {
              // Global key sync is already on. Local credentials can be stale;
              // publish this device's ordinary target settings while keeping
              // the current cloud credentials inside the same mixed object.
              const { main } = pbpSplitSecretBatch(data);
              const cloudTargets = await chrome.storage.sync.get("exportTargets");
              main.exportTargets = pbpOverlaySecrets(
                { exportTargets: main.exportTargets || {} },
                cloudTargets,
                new Set(["exportTargets"]),
              ).exportTargets;
              await newStorage.set(main);
            }
          } else {
            if (fresh.syncApiKeys) {
              // Cloud is current while keys-on; copy its snapshot down so this
              // sync-off device can continue locally without cloud reads. But
              // guard against a keys-off scrub racing this copy-down (the
              // marker read above and this data read are not atomic across
              // devices): a "" tombstone must never overwrite a non-empty
              // local credential, and local-only export-target credentials
              // survive the merge — same rule as pbpDisableSyncApiKeys.
              const guarded = { ...data };
              const localSnapshot = await chrome.storage.local.get(API_KEY_FIELDS.concat(["exportTargets"]));
              API_KEY_FIELDS.forEach((key) => {
                if (guarded[key] === "" && typeof localSnapshot[key] === "string" && localSnapshot[key] !== "") {
                  delete guarded[key];
                }
              });
              if (guarded.exportTargets && typeof guarded.exportTargets === "object" && !Array.isArray(guarded.exportTargets)) {
                guarded.exportTargets = pbpMergeExportTargetSecrets(
                  guarded.exportTargets, localSnapshot.exportTargets, { fillWins: false });
              }
              await newStorage.set(guarded);
            } else {
              // Merge the latest cloud non-secret target settings with this
              // device's credential fields before local becomes the sole area.
              const { main } = pbpSplitSecretBatch(data);
              const localTargets = await chrome.storage.local.get("exportTargets");
              main.exportTargets = pbpOverlaySecrets(
                { exportTargets: main.exportTargets || {} },
                localTargets,
                new Set(["exportTargets"]),
              ).exportTargets;
              await newStorage.set(main);
            }
          }
          // 2. Migrate customOverlayCSS (large value) — read from old, then switch pref, then write to new
          const overlayRead = await syncGetLarge("customOverlayCSS", "", { withBasis: true });
          const customOverlayCSS = overlayRead && typeof overlayRead === "object" && Object.prototype.hasOwnProperty.call(overlayRead, "value")
            ? overlayRead.value : overlayRead;
          const customOverlayBasis = overlayRead && typeof overlayRead === "object" && Object.prototype.hasOwnProperty.call(overlayRead, "basis")
            ? overlayRead.basis : null;
          const savedThemes = await syncGetLarge("savedThemes", []);
          // K117: this is a read-modify-write across areas. When sync is being
          // turned OFF the read came from the cloud, where an empty value can
          // simply mean a chunk has not propagated yet -- writing that into
          // local (and publishing it on later re-enable) would delete the
          // theme the user still has. Abort into the existing rollback rather
          // than migrating a value we could not actually read.
          await pbpAssertChunkedSyncReadComplete("customOverlayCSS", customOverlayCSS, customOverlayBasis);
          await pbpAssertChunkedSyncReadComplete("savedThemes", savedThemes);
          await chrome.storage.local.set({ optSyncEnabled: enabling });
          _settingsStorageCache = newStorage;
          for (const [key, value] of [
            ...Object.entries(largeValues),
            ["customOverlayCSS", customOverlayCSS],
            ["savedThemes", savedThemes],
          ]) {
            try { await syncSetLarge(key, value); }
            catch (error) {
              if (!enabling) throw error;
              // Quota fallback is an explicit device-local override. Network,
              // permission, and other storage failures are not safe to label
              // as saved locally; abort and restore the device sync flag.
              if (!(error && error.pbpFellBackToLocal)) throw error;
            }
          }
        } catch (e) {
          await chrome.storage.local.set({ optSyncEnabled: !enabling });
          _settingsStorageCache = oldStorage;
          throw e;
        }
      });
    } catch (e) {
      // Migration failed — revert toggle and abort
      console.error("sync migration failed:", e);
      if (typeof pbpRecordDiagError === "function") pbpRecordDiagError({ surface: "options", op: "sync_migrate", code: "storage", errorName: e?.name });
      const actual = await chrome.storage.local.get({ optSyncEnabled: !enabling }).catch((err) => { console.warn("[options] optSyncEnabled rollback read failed:", err?.name); return { optSyncEnabled: !enabling }; });
      syncToggle.checked = !!actual.optSyncEnabled;
      if (syncKeysToggle) syncKeysToggle.disabled = !actual.optSyncEnabled && !syncKeysToggle.checked;
      const errEl = $id("opt-sync-error");
      if (errEl) {
        errEl.textContent = t("syncMigrationFailed") || "Sync migration failed. Try again; if it persists, check available Chrome Sync storage.";
        // Sync-migration errors own this General-panel slot outright: the
        // standing auto-save alert lives in #opt-global-alert, so the 8s
        // auto-hide below can never take an unrelated message with it.
        errEl.classList.remove("hidden");
        setTimeout(() => errEl.classList.add("hidden"), 8000);
      }
      resumeOptionsAutoSave();
      return;
    }
    // Fade out and reload
    const activePanel = document.querySelector(".tab-btn.active")?.dataset.panel || "general";
    sessionStorage.setItem("activeTab", activePanel);
    document.body.style.transition = "opacity var(--motion-pop) var(--ease-out)";
    document.body.style.opacity = "0";
    setTimeout(() => location.reload(), 140);
    // The reload is not guaranteed to happen: the tag-governance beforeunload
    // guard asks "Reload this site?" whenever batches are unfinished, and
    // answering Cancel leaves the page frozen at opacity 0 with auto-save still
    // suspended -- from then on every edit is dropped and export/import park
    // forever inside pauseOptionsAutoSave()'s wait loop. If we are still on
    // screen well after the reload should have replaced us, undo both; when it
    // does happen this timer dies with the page. Written inline rather than
    // shared with the language switch below because this handler is executed in
    // isolation by the settings-persist harness, which injects every free name
    // it uses -- a helper call here would be an undefined identifier there.
    //
    // Auto-save is deliberately NOT resumed on the "use the cloud settings"
    // path: that branch writes nothing but the device flag, so every field on
    // screen still holds this device's old values and only the reload repaints
    // them from sync. Resuming would schedule a save that pushes that stale
    // form over the whole cloud profile the user just adopted -- and on to
    // every other device. Staying frozen costs a dead export/import button
    // until the page is reloaded, which the alert asks for; a silent overwrite
    // of the cloud profile is not recoverable.
    setTimeout(() => {
      if (document.hidden) return;
      document.body.style.opacity = "";
      if (useCloud) {
        const alertEl = $id("opt-global-alert");
        if (alertEl) {
          alertEl.textContent = t("syncReloadNeeded");
          alertEl.classList.remove("hidden");
          $id("opt-global-error")?.classList.remove("hidden");
        }
        return;
      }
      resumeOptionsAutoSave();
    }, 2000);
  });

  // syncApiKeys toggle: on = copy local secrets up to sync (opt back into cloud
  // keys, full exportTargets incl. token -- this IS opting in); off = first copy
  // the current sync truth down, then flip the flag and scrub sync.
  syncKeysToggle?.addEventListener("change", async () => {
    const enabling = syncKeysToggle.checked;
    if (!enabling) {
      syncKeysToggle.dataset.asking = "1";
      syncKeysToggle.disabled = true;
      setAwaitingChoice(true);
      const choice = await pbpAskConfirmChoice(syncKeysToggle.closest?.(".pref-row") || syncKeysToggle, {
        variant: "decision",
        msg: t("syncApiKeysDisableTitle"),
        detail: t("syncApiKeysDisableConfirm"),
        yesText: t("syncApiKeysDisableBtn"),
        noText: t("cancel"),
      });
      setAwaitingChoice(false);
      syncKeysToggle.disabled = false;
      delete syncKeysToggle.dataset.asking;
      if (choice !== "yes") {
        syncKeysToggle.checked = true;
        return;
      }
    }
    try {
      if (enabling) {
        await pbpEnableSyncApiKeys();
      } else {
        await pbpDisableSyncApiKeys();
      }
      const actual = await pbpReadSecretSyncState({ includeGlobalWhenSyncOff: true });
      syncKeysToggle.checked = !!actual.syncApiKeys;
      syncKeysToggle.disabled = !actual.optSyncEnabled && !actual.syncApiKeys;
    } catch (e) {
      console.error("syncApiKeys toggle failed:", e);
      // Reflect the authoritative account-wide marker; never infer a rollback
      // from the stale checkbox direction.
      const actual = await pbpReadSecretSyncState({ includeGlobalWhenSyncOff: true })
        .catch((err) => { console.warn("[options] syncApiKeys rollback state read failed:", err?.name); return { optSyncEnabled: true, syncApiKeys: !enabling }; });
      syncKeysToggle.checked = !!actual.syncApiKeys;
      syncKeysToggle.disabled = !actual.optSyncEnabled && !actual.syncApiKeys;
      const errEl = $id("opt-sync-error");
      if (errEl) {
        errEl.textContent = t("syncMigrationFailed") || "Sync migration failed. Try again; if it persists, check available Chrome Sync storage.";
        // Sync-migration errors own this General-panel slot outright: the
        // standing auto-save alert lives in #opt-global-alert, so the 8s
        // auto-hide below can never take an unrelated message with it.
        errEl.classList.remove("hidden");
        setTimeout(() => errEl.classList.add("hidden"), 8000);
      }
    }
  });

  // ---- Apply options page theme based on Pinboard theme preset ----
  // The preset applies only while "Extension pages follow the Pinboard theme
  // preset" is on -- the same gate the popup has always had (theme model
  // 2026-08-25, settings batch D4); the checkbox is the live source so every
  // call site stays a two-argument call.
  function applyOptionsPageTheme(presetKey, themeMode) {
    pbpApplyOptionsEarlyTheme(themeMode, presetKey, $id("opt-popup-follow-theme").checked);
    syncFollowThemeState(presetKey);
  }
  // "Follow the preset" does nothing while no preset is picked (None, or a
  // saved custom theme), so it is disabled with the reason under it. While it
  // follows a preset with a single built-in scheme (anything outside the
  // light/dark umbrella pairs), that preset decides light or dark on the
  // extension pages, and the Theme field says so instead of silently losing.
  function syncFollowThemeState(presetKey) {
    const follow = $id("opt-popup-follow-theme");
    const none = !presetKey;
    follow.disabled = none;
    $id("opt-popup-follow-theme-needs-preset").hidden = !none;
    const note = $id("opt-theme-overridden");
    const fixed = !none && follow.checked && !Object.prototype.hasOwnProperty.call(PBP_OPTIONS_ADAPTIVE_MAP, presetKey);
    note.hidden = !fixed;
    if (fixed) {
      const name = document.querySelector(`.theme-preset-btn[data-theme="${CSS.escape(presetKey)}"]`)?.textContent.trim() || presetKey;
      note.textContent = t("optThemeOverridden", name);
    }
  }
  // Track active preset key — schema v2: themePresetKey is authoritative
  let currentPresetKey = s.themePresetKey || "";
  applyOptionsPageTheme(currentPresetKey, s.optTheme);
  pbpStoreOptionsThemeMirror(s.optTheme, currentPresetKey, s.optPopupFollowTheme !== false);
  try {
    localStorage.setItem("md-preview-video-dark", s.mdVideoDarkScheme === true ? "1" : "0");
    localStorage.setItem("md-preview-default-zen", s.mdDefaultZen === true ? "1" : "0");
    if (s.mdFontFamily === "serif") localStorage.setItem("md-preview-font", "serif");
    if (s.mdLeadingTier === -1 || s.mdLeadingTier === 1) localStorage.setItem("md-preview-leading", String(s.mdLeadingTier));
  } catch (_) { /* swallow-ok: localStorage mirror write optional */ }
  document.documentElement.dataset.optionsReady = "1";
  _focusLearnerProfile();
  $id("opt-popup-follow-theme").addEventListener("change", () => {
    applyOptionsPageTheme(currentPresetKey, $id("opt-theme").value);
  });

  // Language change: save immediately and reload to apply
  $id("opt-lang").addEventListener("change", async () => {
    const lang = $id("opt-lang").value;
    const activePanel = document.querySelector(".tab-btn.active")?.dataset.panel || "general";
    // The generic select listener runs after this handler. Suspend it before
    // the first await, flush every pending field (including optLang), and keep
    // it suspended until reload so the 500 ms timer cannot race the transition.
    await pauseOptionsAutoSave();
    const saved = await saveAll();
    if (!saved.ok) {
      resumeOptionsAutoSave();
      return;
    }
    sessionStorage.setItem("activeTab", activePanel);
    document.body.style.transition = "opacity var(--motion-pop) var(--ease-out)";
    document.body.style.opacity = "0";
    // Prime the i18n mirror BEFORE reload so the reload's SYNC read is fresh —
    // otherwise renderExportTargets() and other t()-at-build-time labels paint the
    // PREVIOUS language (the mirror is normally written only after the async fetch).
    try {
      if (lang === "auto") {
        localStorage.setItem("pp-i18n-lang", "auto");
        localStorage.removeItem("pp-i18n-msgs");
      } else {
        const _r = await fetch(chrome.runtime.getURL(`_locales/${lang}/messages.json`));
        if (_r.ok) {
          localStorage.setItem("pp-i18n-lang", lang);
          localStorage.setItem("pp-i18n-msgs", JSON.stringify(await _r.json()));
        }
      }
    } catch (_) { /* swallow-ok: i18n mirror pre-seed before reload is best effort */ }
    setTimeout(() => location.reload(), 140);
    // Same watchdog as the sync toggle above: a refused reload would otherwise
    // strand this page invisible with auto-save suspended for good.
    setTimeout(() => {
      if (document.hidden) return;
      document.body.style.opacity = "";
      resumeOptionsAutoSave();
    }, 2000);
  });
  // Real-time switch when theme dropdown changes (affects options-page theme + preset preview)
  // Adaptive presets resolve to light/dark variant in pinboard-style.js content script;
  // options page only re-renders its own dataset.theme here.
  $id("opt-theme").addEventListener("change", () => {
    const mode = $id("opt-theme").value;
    applyOptionsPageTheme(currentPresetKey, mode);
    renderPresetPreview();
  });

  // ---- Provider field toggle ----
  // Same order as popup-ai.js AI_PROVIDER_ORDER (K81): deleting the current
  // custom entry falls back along it.
  const providers = PBP_AI_FALLBACK_ORDER;
  // Reader tab's model-override input follows the selected provider: stash the
  // visible value under the outgoing provider, show the incoming provider's
  // entry (absent -> empty, NOT the legacy single key: showing a stale
  // cross-provider model here is the exact bug this map exists to kill).
  function syncPreviewModelToProvider(selected) {
    const el = $id("opt-preview-ai-model");
    if (el && selected && selected !== _previewModelProvider) {
      capturePreviewModelEdit();
      _previewModelProvider = selected;
      el.value = _previewModelMap[selected] ?? "";
      _previewModelShown = el.value;
    }
    const capText = $id("preview-ai-model-provider-text") || $id("preview-ai-model-provider");
    const opt = $id("opt-ai-provider").selectedOptions[0];
    if (capText) {
      capText.textContent = t("previewAiModelFor", opt ? opt.textContent.trim() : selected);
    }
    syncProviderLinks();
  }
  function syncProviderLinks() {
    if (typeof pbpLiveAiSettingsSnapshot !== "function"
        || typeof pbpAiProviderKeyUrl !== "function"
        || typeof pbpAiModelListUrl !== "function") return;
    const selected = $id("opt-ai-provider")?.value || "gemini";
    const snap = pbpLiveAiSettingsSnapshot(selected);
    for (const link of document.querySelectorAll("#panel-ai a[data-provider-link]")) {
      const spec = link.dataset.providerLink || "";
      const sep = spec.indexOf(":");
      if (sep <= 0) continue;
      const providerId = spec.slice(0, sep);
      const role = spec.slice(sep + 1);
      if (role !== "key" && role !== "models") continue;
      const url = role === "key"
        ? pbpAiProviderKeyUrl(snap, providerId)
        : pbpAiModelListUrl(snap, providerId);
      const row = link.closest("p.hint");
      if (url) {
        if (link.getAttribute("href") !== url) link.href = url;
        if (row) row.hidden = false;
      } else {
        link.removeAttribute("href");
        if (row) row.hidden = true;
      }
    }
    // Ark's China and international (BytePlus ModelArk) regions do not share
    // model IDs; clear the domestic default placeholder on non-CN regions so
    // it never hints a doubao-* slug to a BytePlus account.
    const arkModel = $id("opt-ark-model");
    const arkRegion = $id("opt-ark-region");
    if (arkModel && arkRegion) {
      arkModel.placeholder = arkRegion.value === "cn" ? arkModel.defaultValue : "";
    }
    const previewWrap = $id("preview-ai-model-list-wrap");
    const previewLink = $id("preview-ai-model-list-link");
    if (previewWrap && previewLink) {
      const modelsUrl = pbpAiModelListUrl(snap, selected);
      if (modelsUrl) {
        if (previewLink.getAttribute("href") !== modelsUrl) previewLink.href = modelsUrl;
        previewWrap.hidden = false;
        const parentRow = previewWrap.closest(".entry-block-sub[data-parent]");
        const parentToggle = parentRow ? $id(parentRow.dataset.parent) : null;
        const off = !!(parentRow?.hasAttribute("data-off") || (parentToggle && !parentToggle.checked));
        if (off) {
          previewLink.setAttribute("tabindex", "-1");
          previewLink.setAttribute("aria-disabled", "true");
        } else {
          previewLink.removeAttribute("tabindex");
          previewLink.removeAttribute("aria-disabled");
        }
      } else {
        previewLink.removeAttribute("href");
        previewLink.removeAttribute("tabindex");
        previewLink.removeAttribute("aria-disabled");
        previewWrap.hidden = true;
      }
    }
  }
  function updateProviderFields() {
    const selected = $id("opt-ai-provider").value;
    // A custom entry shows the shared custom panel, refilled with that
    // entry's values (switching must never carry one entry's unsaved input
    // into another). An unavailable placeholder shows no panel.
    const entry = pbpOptAiDomId(selected) === "custom"
      && pbpOptAiCustomFillPanel(pbpOptAiCustomEditorState, selected);
    const shown = entry ? "custom" : selected;
    providers.forEach(p => {
      const el = $id("fields-" + p);
      if (el) el.hidden = p !== shown; // native hidden: .pf reveal transition keys off [hidden]
    });
    const dsTools = $id("deepseek-tools-credentials");
    if (dsTools) {
      const dsSelected = shown === "deepseek";
      dsTools.hidden = dsSelected;
      dsTools.toggleAttribute("data-search-skip", dsSelected);
    }
    const mistralOcr = $id("mistral-ocr-credentials");
    if (mistralOcr) {
      const mistralSelected = shown === "mistral";
      mistralOcr.hidden = mistralSelected;
      mistralOcr.toggleAttribute("data-search-skip", mistralSelected);
    }
    syncDeepseekExtraGuide();
    syncPreviewModelToProvider(selected);
    window.pbpListboxSync?.($id("opt-ai-provider"));
  }
  updateProviderFields();
  _focusDeepseekSetup();
  _focusMistralOcrSetup();
  $id("opt-ai-provider").addEventListener("change", updateProviderFields);

  // ---- Custom entries: edit, add, delete ----
  // Each field writes its draft on input; a value the list would refuse is
  // not written (the draft keeps the last accepted one) and, once the field
  // is left, is marked invalid with the reason under it.
  const syncAddCustomButton = () => pbpOptAiCustomSyncActions(pbpOptAiCustomEditorState);
  const rerenderCustomOptions = (value) => {
    const select = $id("opt-ai-provider");
    pbpOptAiCustomRenderOptions(select, pbpOptAiCustomEditorState, value);
    window.pbpListboxSync?.(select);
  };
  // A programmatic switch runs everything a picked provider runs: the panel
  // (updateProviderFields), the connection overview, the tag-governance reset.
  const switchProvider = (value) => {
    const select = $id("opt-ai-provider");
    rerenderCustomOptions(value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  };
  for (const [elId, field, warnId] of PBP_OPT_AI_CUSTOM_INPUTS) {
    const el = $id(elId);
    if (!el) continue;
    const write = () => {
      const id = pbpOptAiCustomActiveId();
      if (!id) return false;
      const ok = pbpOptAiCustomUpdate(pbpOptAiCustomEditorState, id, field, el.value);
      if (ok && warnId) $id(warnId).hidden = true;
      if (ok && (field === "key" || field === "baseUrl" || field === "protocol")) {
        pbpOptAiCustomSyncKeyHint(pbpOptAiCustomEditorState, id);
      }
      if (!ok || field === "key") return ok;
      if (field === "name") {
        rerenderCustomOptions(id);
        const title = $id("fields-custom-title");
        if (title) _pbpOptAiCustomLabelInto(title, pbpOptAiCustomEditorState, id);
        syncPreviewModelToProvider(id);
      } else if (field === "protocol") {
        pbpOptAiCustomSyncFormat(pbpOptAiCustomEditorState, id);
      }
      return ok;
    };
    // Own this binding so rejected input never schedules a save of the previous value.
    el.dataset.autosaveReady = "1";
    el.addEventListener(el.tagName === "SELECT" ? "change" : "input", (event) => {
      if (write()) scheduleAutoSave(event);
      else if ($id("auto-save-status")?.classList.contains("saved")) setAutoSaveProgress("optAutoSave");
    });
    if (warnId) {
      el.addEventListener("change", () => {
        if (write()) return;
        $id(warnId).hidden = false;
        // Leaving the field must not be undone: mark it without taking focus back.
        pbpOptMarkFieldInvalid?.(el, warnId, { focus: false });
      });
    }
  }
  syncAddCustomButton();
  $id("add-custom-provider")?.addEventListener("click", () => {
    const id = pbpOptAiCustomAdd(pbpOptAiCustomEditorState, {
      randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
      defaultName: (n) => t("aiCustomDefaultName", String(n)),
    });
    if (!id) { syncAddCustomButton(); return; }
    switchProvider(id);
    const name = $id("opt-custom-name");
    name?.focus();
    name?.select();
    saveAllSafely();
    syncAddCustomButton();
  });
  $id("delete-custom-entry")?.addEventListener("click", function () {
    const button = this;
    const id = pbpOptAiCustomActiveId();
    if (!id || !pbpOptAiCustomEditorState?.drafts[id]) return;
    // Focus as in the dictionary pack list (options-vocab.js): Cancel returns
    // to this button unless the user clicked or tabbed elsewhere; Delete
    // moves to the provider picker, since this button's entry is gone.
    let outsidePointer = false;
    let confirmation = null;
    const pointer = (event) => {
      if (!button.contains(event.target) && !event.target.closest?.(".confirm-popover")) outsidePointer = true;
    };
    const cleanup = () => document.removeEventListener("pointerdown", pointer, true);
    document.addEventListener("pointerdown", pointer, true);
    const shown = showConfirmPopover(button, {
      msg: t("aiCustomDeleteConfirm"),
      subject: pbpOptAiCustomLabel(pbpOptAiCustomEditorState, id),
      detail: t("aiCustomDeleteDetail"),
      yesText: t("delete"),
      noText: t("cancel"),
      onDismiss: cleanup,
      onCancel: () => {
        cleanup();
        queueMicrotask(() => {
          const current = document.activeElement;
          const leaving = confirmation?.inert && confirmation.contains(current);
          if (outsidePointer || (current !== document.body && !leaving)) return;
          if (button.isConnected) button.focus();
        });
      },
      onConfirm: async () => {
        cleanup();
        let ollamaGranted = false;
        try {
          const live = pbpLiveAiSettingsSnapshot($id("opt-ai-provider").value);
          ollamaGranted = (await chrome.permissions.contains({
            origins: [_aiTargetOriginPattern({ ...live, aiProvider: "ollama" })],
          })) === true;
        } catch (e) {
          console.warn("[options] Ollama permission read failed:", e?.name, e?.message);
          ollamaGranted = false;
        }
        const select = $id("opt-ai-provider");
        const nextProvider = pbpOptAiCustomDeleteEntry({
          state: pbpOptAiCustomEditorState, id, current: select.value,
          snapshot: () => pbpLiveAiSettingsSnapshot(select.value),
          order: providers, ollamaGranted, previewModelMap: _previewModelMap,
          applyProvider: switchProvider,
          forgetHealth: pbpForgetConnectionHealth,
        });
        if (nextProvider !== null) _previewModelEdits[id] = null;
        syncAddCustomButton();
        saveAllSafely();
        $id("opt-ai-provider-btn")?.focus();
      },
    });
    confirmation = document.activeElement?.closest(".confirm-popover") || null;
    if (shown === false) cleanup();
  });

  // Region, workspace and API-format settings: say why they form no request
  // (the same pbpAiEndpointProblem codes the resolver fails closed on) while
  // the user is still editing them. A select's "" (a stored value this
  // version does not know) reads as region_unknown / protocol_unknown, never
  // as the default region or format. Each warning sits under the field it is
  // about, and every listed control names it in aria-describedby.
  const ENDPOINT_WARNS = [
    { provider: "qwen", warn: "qwen-workspace-warn", region: "opt-qwen-region", workspace: "opt-qwen-workspace" },
    { provider: "ark", warn: "ark-region-warn", region: "opt-ark-region" },
    { provider: "opencode", warn: "opencode-protocol-warn", protocol: "opt-opencode-protocol" },
    { provider: "commandcode", warn: "commandcode-protocol-warn", protocol: "opt-commandcode-protocol" },
  ];
  function updateEndpointWarn(spec) {
    const warn = $id(spec.warn);
    const cfg = OPENAI_COMPAT_PROVIDERS[spec.provider];
    if (!warn || !cfg) return;
    const region = spec.region ? $id(spec.region) : null;
    const input = spec.workspace ? $id(spec.workspace) : null;
    const protocol = spec.protocol ? $id(spec.protocol) : null;
    const st = { aiProvider: spec.provider };
    if (region) st[cfg.regionField] = region.value;
    if (input) st[cfg.workspaceField] = input.value.trim();
    if (protocol) st[cfg.protocolField] = protocol.value;
    const problem = pbpAiEndpointProblem(st, spec.provider);
    let text = "";
    if (problem === "workspace_required") {
      const option = region && region.selectedOptions[0];
      text = t("aiWorkspaceRequired", option ? option.textContent.trim() : (region ? region.value : ""));
    } else if (problem === "workspace_invalid") text = t("aiWorkspaceInvalid");
    else if (problem === "region_unknown") text = t("aiRegionUnknown");
    else if (problem === "protocol_unknown") text = t("aiProtocolUnknown");
    if (warn.textContent !== text) warn.textContent = text;
    warn.hidden = !text;
    if (input) {
      if (problem.startsWith("workspace_")) input.setAttribute("aria-invalid", "true");
      else if (!input.dataset.invalidMarked) input.removeAttribute("aria-invalid");
    }
  }
  function updateEndpointWarns() {
    ENDPOINT_WARNS.forEach(updateEndpointWarn);
    syncProviderLinks();
  }
  updateEndpointWarns();
  // After the event's other listeners: the Test button's own invalid mark
  // clears on the same input and must not erase a standing aria-invalid.
  for (const spec of ENDPOINT_WARNS) {
    const defer = () => queueMicrotask(() => { updateEndpointWarn(spec); syncProviderLinks(); });
    for (const id of [spec.region, spec.protocol]) if (id) $id(id)?.addEventListener("change", defer);
    if (spec.workspace) $id(spec.workspace)?.addEventListener("input", defer);
  }
  for (const baseId of ["opt-openai-baseurl", "opt-ollama-baseurl"]) {
    const baseEl = $id(baseId);
    if (!baseEl) continue;
    baseEl.addEventListener("input", syncProviderLinks);
    baseEl.addEventListener("change", syncProviderLinks);
  }

  // ---- Reset prompt buttons ----
  // Empty IS the default for these two fields: the placeholder shows the
  // built-in prompt, the hint says "leave empty to use the default", ai.js
  // resolves `customTagPrompt?.trim() || DEFAULT_TAG_PROMPT`, and the panel
  // reset stores "". Writing the default text into the field instead pinned
  // the user to today's wording (later releases could never reach them) and
  // changed the AI cache fingerprint, invalidating every cached tag/summary.
  $id("reset-tag-prompt").addEventListener("click", () => {
    $id("opt-custom-tag-prompt").value = "";
    syncPromptStates();
    saveAllSafely();
  });
  $id("reset-summary-prompt").addEventListener("click", () => {
    $id("opt-custom-summary-prompt").value = "";
    syncPromptStates();
    saveAllSafely();
  });

  // ---- Batch: revoke all-sites permission ----
  // Reflect current grant state on load
  (async () => {
    try {
      const has = await chrome.permissions.contains({ origins: ["*://*/*"] });
      const batchLegacy = $id("batch-legacy-permission");
      const statusEl = $id("batch-perm-status");
      const btn = $id("batch-revoke-perm");
      if (batchLegacy) batchLegacy.hidden = !has;
      if (!has) {
        if (statusEl) statusEl.textContent = t("batchPermNone");
        if (btn) btn.disabled = true;
      } else if (btn) {
        btn.disabled = false;
      }
    } catch (e) { console.warn("[options] batch permission status check failed:", e?.name); }
  })();

  $id("batch-revoke-perm")?.addEventListener("click", async (e) => {
    e.preventDefault();
    const btn = e.currentTarget;
    const orig = btn.textContent;
    const statusEl = $id("batch-perm-status");
    // The button label reverts after 2s, so this line is where the reason for a
    // failed revoke survives -- tint it with the themed .hint.bad rather than
    // leaving it in hint grey alongside the neutral outcomes.
    function setPermStatus(text, failed) {
      if (!statusEl) return;
      statusEl.textContent = text;
      statusEl.classList.toggle("bad", !!failed);
    }
    btn.disabled = true;
    try {
      const result = await pbpRevokeLegacyAllSitesPermission(chrome.permissions);
      if (result.ok) {
        btn.textContent = t("batchRevokeSuccess");
        setPermStatus(t("batchPermRevoked"), false);
        setTimeout(() => {
          btn.textContent = orig;
          const batchLegacy = $id("batch-legacy-permission");
          if (batchLegacy) batchLegacy.hidden = true;
        }, 2000);
      } else {
        btn.textContent = t("batchRevokeFailed");
        setPermStatus(t("batchRevokeFailed") + ": " + result.missing.join(", "), true);
        btn.disabled = result.wildcardAbsent;
        setTimeout(() => { btn.textContent = orig; }, 2000);
      }
    } catch (err) {
      console.error("revoke permission failed:", err);
      btn.textContent = t("batchRevokeFailed");
      setPermStatus(t("batchRevokeFailed") + ": " + ((err && err.message) || "permissions"), true);
      btn.disabled = false;
      setTimeout(() => { btn.textContent = orig; }, 2000);
    }
  });

  // ---- Wayback: check permission on load ----
  (async () => {
    if (!s.waybackArchiveEnabled) return;
    let has = false;
    try { has = await chrome.permissions.contains({ origins: ["https://web.archive.org/*"] }); } catch (e) { console.warn("[options] wayback permission check failed:", e?.name); }
    const statusEl = $id("wayback-perm-status");
    if (!has && statusEl) statusEl.textContent = t("waybackPermDenied");
  })();

  // ---- Wayback: toggle permission on opt-wayback-enabled change ----
  $id("opt-wayback-enabled")?.addEventListener("change", async (e) => {
    const enabled = e.target.checked;
    const statusEl = $id("wayback-perm-status");
    if (!enabled) { if (statusEl) statusEl.textContent = ""; return; }
    let granted = false;
    try { granted = await chrome.permissions.request({ origins: ["https://web.archive.org/*"] }); }
    catch (err) { console.error("wayback permission request failed:", err); }
    // Deliberately NOT unchecked on denial (9bcfa29 reverted exactly that,
    // added in 6bd4cc5, and pinned it with a ui-contract gate): the box is the
    // user's persisted intent, and a permission answer must never rewrite it
    // from this page -- the grant can still arrive later from
    // chrome://extensions. What the denial owes the user is unmissable
    // feedback, which #wayback-perm-status now gives beside this very control.
    if (statusEl) statusEl.textContent = granted ? "" : t("waybackPermDenied");
  });

  // ---- Wayback: clear the archive log (display only; keeps the _waybackAttempts
  // dedup map so just-saved URLs are not immediately re-archivable) ----
  // Owner-scoped: the list renders only the signed-in account's rows, so the
  // button drops only those. Removing the whole `_waybackLog` key would clear
  // other accounts' history from a button that never showed it, and would take
  // the legacy rows (written before the log carried an owner) with it.
  //
  // Legacy rows are deliberately KEPT: their owner is unknowable, nobody can
  // see them, and a button labelled "clear my archive log" must not delete what
  // it never displayed. They are not permanent garbage either -- wayback.js
  // appends through WAYBACK_LOG_CAP, so they age out of the ring on their own.
  $id("wayback-log-clear")?.addEventListener("click", async () => {
    const account = await pbpWaybackLogAccount();
    // null = the settings read failed, so we do not know whose rows these are.
    if (account === null) { await renderWaybackLog(); return; }
    try {
      const data = await chrome.storage.local.get({ _waybackLog: [] });
      const log = Array.isArray(data._waybackLog) ? data._waybackLog : [];
      const kept = log.filter(entry => !pbpWaybackLogOwnedBy(entry, account));
      if (kept.length !== log.length) {
        // Re-derive the owner across the await: a token swap mid-click must not
        // land a write computed for the previous account.
        if ((await pbpWaybackLogAccount()) !== account) { await renderWaybackLog(); return; }
        // Best-effort read-modify-write with the same caveat as wayback.js's own
        // append: the service worker can interleave a write and cost one row.
        // Acceptable for an advisory log, and there is no cross-context
        // transaction available over chrome.storage.
        if (kept.length) await chrome.storage.local.set({ _waybackLog: kept });
        else await chrome.storage.local.remove("_waybackLog");
      }
    } catch (e) {
      console.warn("[options] wayback log clear failed:", e?.name);
      if (typeof pbpRecordDiagError === "function") pbpRecordDiagError({ surface: "options", op: "wayback_clear", code: "storage", errorName: e?.name });
    }
    await renderWaybackLog();
  });


  const autoSaveState = { suspended: false, chain: Promise.resolve(), waiters: [] };

  // pause/resume double as a mutex between the bulk flows that bracket
  // themselves with them (export, file import, sync toggle, language switch):
  // a second flow's pause() WAITS until the current one
  // resumes. Without this, the flows shared one non-nesting boolean — one
  // flow's finally re-enabled auto-save inside another flow's protected
  // window, and Export could read storage an import was still half-applying.
  // Flows that end in location.reload() never resume; queued waiters die with
  // the page -- unless the reload is refused, which each of those flows arms a
  // watchdog against (beforeunload can veto it; see the sync toggle handler).
  async function pauseOptionsAutoSave() {
    while (autoSaveState.suspended) {
      await new Promise((resolve) => autoSaveState.waiters.push(resolve));
    }
    autoSaveState.suspended = true;
    clearTimeout(saveTimer);
    await autoSaveState.chain;
  }

  function resumeOptionsAutoSave() {
    autoSaveState.suspended = false;
    const next = autoSaveState.waiters.shift();
    if (next) next();
    scheduleAutoSave();
  }

  async function flushOptionsAutoSave() {
    await pauseOptionsAutoSave();
    try {
      return await saveAll();
    } finally {
      resumeOptionsAutoSave();
    }
  }
  // options-vocab's Send-to-Anki flushes pending edits before reading
  // deck/key from storage (same contract as setupBackup's beforeExport).
  window.pbpOptionsFlushAutoSave = flushOptionsAutoSave;


  // ===================== Auto-save =====================
  // Collect all settings from the form and save to chrome.storage.sync
  function collectSettingsFromForm() {
    const _ets = collectExportTargets();
    return {
      // No bookmarkService: the radios only pick which connection form shows.
      // The service switches on Connect / Pinboard login (pbpSwitchBookmarkService).
      // @generated:settings-schema start (collect-form-head)
      pinboardToken: obfuscateKey($id("opt-pinboard-token").value.trim()),
      optPrivateDefault: $id("opt-private-default").checked,
      optPrivateIncognito: $id("opt-private-incognito").checked,
      optReadlaterDefault: $id("opt-readlater-default").checked,
      optAutoDescription: $id("opt-auto-description").checked,
      optBlockquote: $id("opt-blockquote").checked,
      optIncludeReferrer: $id("opt-include-referrer").checked,
      optRespectTagCase: $id("opt-respect-tag-case").checked,
      bgSaveMode: document.querySelector('input[name="bgsave-mode"]:checked')?.value || "merge",
      offlineQueueEnabled: $id("offline-queue-enabled").checked,
      qsAutoNotes: $id("qs-auto-notes").checked,
      qsBlockquote: $id("qs-blockquote").checked,
      qsDefaultTags: $id("qs-default-tags").value.trim(),
      qsAiTags: $id("qs-ai-tags").checked,
      qsAiSummary: $id("qs-ai-summary").checked,
      rlAutoNotes: $id("rl-auto-notes").checked,
      rlBlockquote: $id("rl-blockquote").checked,
      rlDefaultTags: $id("rl-default-tags").value.trim(),
      rlAiTags: $id("rl-ai-tags").checked,
      rlAiSummary: $id("rl-ai-summary").checked,
      optBatchTagEnabled: $id("opt-batch-tag-enabled").checked,
      optBatchTag: $id("opt-batch-tag").value.trim() || "batch_saved",
      batchAiTags: $id("batch-ai-tags").checked,
      batchAiSummary: $id("batch-ai-summary").checked,
      batchSkipExisting: $id("batch-skip-existing").checked,
      aiProvider: $id("opt-ai-provider").value,
      // @generated:settings-schema end (collect-form-head)
      // @generated:ai-providers start (collect-form)
      geminiApiKey: obfuscateKey($id("opt-gemini-key").value.trim()),
      geminiModel: $id("opt-gemini-model").value.trim() || "gemini-3.5-flash-lite",
      openaiApiKey: obfuscateKey($id("opt-openai-key").value.trim()),
      openaiModel: $id("opt-openai-model").value.trim() || "gpt-6-luna",
      openaiBaseUrl: $id("opt-openai-baseurl").value.trim() || "https://api.openai.com/v1",
      claudeApiKey: obfuscateKey($id("opt-claude-key").value.trim()),
      claudeModel: $id("opt-claude-model").value.trim() || "claude-haiku-5-5",
      deepseekApiKey: obfuscateKey($id("opt-deepseek-key").value.trim()),
      deepseekModel: $id("opt-deepseek-model").value.trim() || "deepseek-flash",
      qwenApiKey: obfuscateKey($id("opt-qwen-key").value.trim()),
      qwenModel: $id("opt-qwen-model").value.trim() || "qwen3.8-flash",
      qwenWorkspaceId: $id("opt-qwen-workspace").value.trim(),
      ...pbpOptKnownEnumPatch("qwenRegion", $id("opt-qwen-region").value, Object.keys(OPENAI_COMPAT_PROVIDERS.qwen.regions)),
      minimaxApiKey: obfuscateKey($id("opt-minimax-key").value.trim()),
      minimaxModel: $id("opt-minimax-model").value.trim() || "MiniMax-M3.1-Flash",
      openrouterApiKey: obfuscateKey($id("opt-openrouter-key").value.trim()),
      openrouterModel: $id("opt-openrouter-model").value.trim() || "openai/gpt-oss-20b",
      groqApiKey: obfuscateKey($id("opt-groq-key").value.trim()),
      groqModel: $id("opt-groq-model").value.trim() || "openai/gpt-oss-20b",
      mistralApiKey: obfuscateKey($id("opt-mistral-key").value.trim()),
      mistralModel: $id("opt-mistral-model").value.trim() || "mistral-small-latest",
      cohereApiKey: obfuscateKey($id("opt-cohere-key").value.trim()),
      cohereModel: $id("opt-cohere-model").value.trim() || "command-r7b-12-2024",
      siliconflowApiKey: obfuscateKey($id("opt-siliconflow-key").value.trim()),
      siliconflowModel: $id("opt-siliconflow-model").value.trim() || "deepseek-ai/DeepSeek-V4.1-Flash",
      zhipuApiKey: obfuscateKey($id("opt-zhipu-key").value.trim()),
      zhipuModel: $id("opt-zhipu-model").value.trim() || "glm-5.3-flash",
      kimiApiKey: obfuscateKey($id("opt-kimi-key").value.trim()),
      kimiModel: $id("opt-kimi-model").value.trim() || "kimi-k3.1-pro",
      arkApiKey: obfuscateKey($id("opt-ark-key").value.trim()),
      arkModel: $id("opt-ark-model").value.trim() || "doubao-seed-2-1-lite-260915",
      ...pbpOptKnownEnumPatch("arkRegion", $id("opt-ark-region").value, Object.keys(OPENAI_COMPAT_PROVIDERS.ark.regions)),
      opencodeApiKey: obfuscateKey($id("opt-opencode-key").value.trim()),
      opencodeModel: $id("opt-opencode-model").value.trim() || "glm-5.3-flash",
      ...pbpOptKnownEnumPatch("opencodeProtocol", $id("opt-opencode-protocol").value, PBP_AI_PROTOCOLS),
      commandcodeApiKey: obfuscateKey($id("opt-commandcode-key").value.trim()),
      commandcodeModel: $id("opt-commandcode-model").value.trim() || "deepseek/deepseek-v4.1-flash",
      ...pbpOptKnownEnumPatch("commandcodeProtocol", $id("opt-commandcode-protocol").value, PBP_AI_PROTOCOLS),
      ollamacloudApiKey: obfuscateKey($id("opt-ollamacloud-key").value.trim()),
      ollamacloudModel: $id("opt-ollamacloud-model").value.trim() || "gemma4:31b",
      ollamaBaseUrl: $id("opt-ollama-baseurl").value.trim() || "http://localhost:11434",
      ollamaModel: $id("opt-ollama-model").value.trim() || "llama3.2",
      // @generated:ai-providers end (collect-form)
      // Every custom entry (customDisplayName/Protocol/BaseUrl/ApiKey/Model,
      // aiCustomProviders and the key slots) comes from the editor model.
      ...pbpOptAiCustomCollect(pbpOptAiCustomEditorState),
      // @generated:settings-schema start (collect-form-tail)
      optAiAutoTags: $id("opt-ai-auto-tags").checked,
      aiUseTranscript: $id("opt-ai-use-transcript").checked,
      aiTagLang: $id("opt-ai-tag-lang").value,
      aiSummaryLang: $id("opt-ai-summary-lang").value,
      aiTagSeparator: $id("opt-ai-tag-separator").value,
      aiContentSource: document.querySelector('input[name="ai-content-source"]:checked')?.value || "local",
      tagSyncMode: document.querySelector('input[name="tag-sync-mode"]:checked')?.value || "cached",
      jinaApiKey: obfuscateKey($id("opt-jina-key").value.trim()),
      customTagPrompt: $id("opt-custom-tag-prompt").value,
      customSummaryPrompt: $id("opt-custom-summary-prompt").value,
      mdExportFrontmatter: $id("opt-md-frontmatter").checked,
      mdExportExtendedMeta: $id("opt-md-extended-meta").checked,
      mdExportImagePolicy: $id("opt-md-image-policy").value,
      mdExportIncludeToc: $id("opt-md-include-toc").checked,
      mdExportIncludeHighlights: $id("opt-md-include-hl").checked,
      mdVideoUseLogin: $id("opt-md-video-use-login").checked,
      mdVideoPauseOnLookup: $id("opt-md-video-pause-lookup").checked,
      mdVideoDarkScheme: $id("opt-md-video-dark").checked,
      previewAiEnabled: $id("opt-preview-ai-enabled").checked,
      previewSkimEnabled: $id("opt-preview-skim").checked,
      translateGlossary: $id("opt-translate-glossary").value,
      trHotkeyConfirm: $id("opt-tr-hotkey-confirm").checked,
      dictEchoEnabled: $id("dict-echo-enabled").checked,
      dictAnkiDeck: $id("dict-anki-deck").value.trim(),
      dictAnkiPort: $id("dict-anki-port").value.trim(),
      dictAnkiKey: obfuscateKey($id("dict-anki-key").value.trim()),
      dictEudicToken: obfuscateKey($id("dict-eudic-token").value.trim()),
      selectionTrigger: $id("opt-selection-trigger").value,
      optLang: $id("opt-lang").value,
      optTheme: $id("opt-theme").value,
      optShowSearch: $id("opt-show-search").checked,
      optShowRecent: $id("opt-show-recent").checked,
      optShowBadge: $id("opt-show-badge").checked,
      notifyQuickSave: $id("notify-quick-save").checked,
      notifyReadLater: $id("notify-read-later").checked,
      notifyTabSet: $id("notify-tab-set").checked,
      notifyBatchSave: $id("notify-batch-save").checked,
      notifyErrors: $id("notify-errors").checked,
      customFont: $id("opt-custom-font").value.trim(),
      optCheckBookmarkStatus: $id("opt-check-bookmark-status").checked,
      linkdingPreload: $id("opt-linkding-preload").checked,
      linkdingBrowserMetadata: $id("opt-linkding-browser-metadata").checked,
      linkdingSingleFile: $id("opt-linkding-singlefile").checked,
      optShowSuggestTags: $id("opt-show-suggest-tags").checked,
      optShowAiSummary: $id("opt-show-ai-summary").checked,
      optShowAiTags: $id("opt-show-ai-tags").checked,
      optShowQuickLinks: $id("opt-show-quick-links").checked,
      optShowQuickRow: $id("opt-show-quick-row").checked,
      optAutoCloseAfterSave: $id("opt-auto-close").checked,
      optPopupFollowTheme: $id("opt-popup-follow-theme").checked,
      tagSortByPopEnabled: $id("opt-tag-sort-by-pop").checked,
      tagPresets: $id("opt-tag-presets").value,
      waybackArchiveEnabled: $id("opt-wayback-enabled").checked,
      waybackArchiveBatch: $id("opt-wayback-batch").checked,
      waybackSkipPrivate: $id("opt-wayback-skip-private").checked,
      waybackS3Key: obfuscateKey($id("opt-wayback-s3key").value.trim()),
      waybackS3Secret: obfuscateKey($id("opt-wayback-s3secret").value.trim()),
      backupIncludeHighlights: $id("opt-backup-include-highlights").checked,
      backupIncludeVocabulary: $id("opt-backup-include-vocabulary").checked,
      backupIncludeAsk: $id("opt-backup-include-ask").checked,
      backupIncludeDict: $id("opt-backup-include-dict").checked,
      readerVoiceInputEnabled: $id("opt-reader-voice-input").checked,
      dictTtsVoice: $id("dict-tts-voice").value,
      mdDefaultZen: $id("opt-md-default-zen").checked,
      mdDefaultTags: $id("opt-md-default-tags").value.trim(),
      // @generated:settings-schema end (collect-form-tail)
      // Bespoke / computed setting collectors (AST-verified against SETTINGS_SCHEMA)
      aiCacheDuration: (() => {
        const raw = $id("opt-ai-cache-duration").value;
        const n = (raw === "" || raw == null) ? 60 : parseInt(raw, 10);
        return Math.min(10080, Math.max(0, Number.isNaN(n) ? 60 : n));
      })(),
      mdVideoLangPref: pbpVideoLangPrefsClamp(pbpVideoLangPrefs($id("opt-md-video-lang").value), 80),
      exportTargets: _ets,
      obsidianEnabled: !!(_ets.obsidian && _ets.obsidian.enabled),
      obsidianVault: (_ets.obsidian && _ets.obsidian.vault) || "",
      obsidianFolder: (_ets.obsidian && _ets.obsidian.folder) || "",
      previewAiModelByProvider: (() => {
        capturePreviewModelEdit();
        return { ..._previewModelMap };
      })(),
      previewAiModel: "",
      translateTargetLang: resolveTranslateTargetLang(),
      dictDefinitionLang: resolveDictDefinitionLang(),
      dictDefaultView: pbpDictDefaultView({ dictDefaultView: $id("dict-default-view").value }),
      dictLearnerNativeLanguage: $id("dict-learner-native-language").value.replace(/[\p{Cc}\p{Cf}]/gu, "").trim().slice(0, 80),
      dictLearnerLevel: ["beginner", "intermediate", "advanced"].includes($id("dict-learner-level").value) ? $id("dict-learner-level").value : "",
      dictAnkiFormat: $id("dict-anki-format").value === "multilingual" ? "multilingual" : "legacy",
      themePresetKey: currentPresetKey,
      urlClean: {
        enabled: $id("opt-urlclean-enabled").checked,
        onPopupOpen: $id("opt-urlclean-on-open").checked,
        onPaste: $id("opt-urlclean-on-paste").checked,
        aggressiveMode: $id("opt-urlclean-aggressive").checked,
        customParams: pbpParamListClamp($id("opt-urlclean-custom").value.split("\n").map(s => s.trim()).filter(Boolean)),
        excludeParams: pbpParamListClamp($id("opt-urlclean-exclude").value.split("\n").map(s => s.trim()).filter(Boolean)),
      },
      popupWidth,
    };
  }
  if (typeof window !== "undefined" && location.protocol !== "chrome-extension:") {
    window.__PBP_collectSettingsFromForm = collectSettingsFromForm;
  }

  const savedState = {
    // The delta baseline must not certify itself. collectSettingsFromForm
    // hard-codes previewAiModel:"" to retire the legacy single key, so a
    // baseline built from the same call always matches and the retiring write
    // never enters the delta -- a stale legacy model then keeps leaking into
    // every provider the per-provider map has no entry for (md-ai-core's
    // read-time fallback). Seed that one key from storage so the first save
    // clears it, after which the two agree and nothing is written again.
    settings: Object.assign(collectSettingsFromForm(), {
      previewAiModel: typeof s.previewAiModel === "string" ? s.previewAiModel : "",
    }),
    overlay: $id("opt-custom-css").value,
  };

  let _deepseekFieldEditRev = 0;
  let _deepseekDeferredRefill = null;
  let _mistralFieldEditRev = 0;
  let _mistralDeferredRefill = null;
  let autoSaveRevision = 0;
  async function saveAll() {
    const revision = autoSaveRevision;
    setAutoSaveProgress("saving");
    const data = collectSettingsFromForm();
    // A connection-bound confirmation writes this preference separately.
    data.linkdingSingleFile = savedState.settings.linkdingSingleFile;
    // If an external change updated deepseekApiKey or mistralApiKey while the
    // input was focused and untouched, keep the externally persisted value out
    // of the delta so an unrelated auto-save never resurrects the old key
    // (Codex R2-3 + final-audit #6).
    if (_deepseekDeferredRefill !== null && _deepseekDeferredRefill.rev === _deepseekFieldEditRev) {
      data.deepseekApiKey = obfuscateKey(_deepseekDeferredRefill.plain);
    }
    if (_mistralDeferredRefill !== null && _mistralDeferredRefill.rev === _mistralFieldEditRev) {
      data.mistralApiKey = obfuscateKey(_mistralDeferredRefill.plain);
    }
    const overlayValue = $id("opt-custom-css").value;
    const previewModelChanges = { ..._previewModelEdits };
    const previewModelResetRevision = _previewModelReset.pending;
    try {
      const result = await pbpSaveOptionsSnapshot(savedState, data, overlayValue, {
        persist: persistSettings,
        previewModelChanges,
        previewModelReset: previewModelResetRevision !== 0,
        saveOverlay: saveOverlayWithFallback,
        assertOverlay: pbpAssertOverlaySize,
        onSettingsSaved(settingsDelta) {
          pbpCommitPreviewModels(_previewModelReset, _previewModelEdits, previewModelChanges, previewModelResetRevision);
          if ("optTheme" in settingsDelta || "themePresetKey" in settingsDelta || "optPopupFollowTheme" in settingsDelta) {
            pbpStoreOptionsThemeMirror(data.optTheme, data.themePresetKey, data.optPopupFollowTheme !== false);
          }
          // Reader pre-paint mirror for "open video pages in dark" (read by
          // md-preview-theme-early.js; same origin, so this page can seed it).
          if ("mdVideoDarkScheme" in settingsDelta) {
            try { localStorage.setItem("md-preview-video-dark", data.mdVideoDarkScheme ? "1" : "0"); } catch (_) { /* swallow-ok: localStorage mirror write optional */ }
          }
          if ("mdDefaultZen" in settingsDelta) {
            try { localStorage.setItem("md-preview-default-zen", data.mdDefaultZen ? "1" : "0"); } catch (_) { /* swallow-ok: localStorage mirror write optional */ }
          }
          if ("deepseekApiKey" in settingsDelta) {
            _savedDeepseekKeyWriteSeq++;
            _savedDeepseekKeyPresent = !!data.deepseekApiKey;
            syncDeepseekExtraGuide();
          }
        },
      });
      await pbpRefreshSyncLocalFallbackStatus();
      if (revision !== autoSaveRevision) {
        // This snapshot completed, but more edits are still waiting to save.
        clearAutoSaveFailureAlert();
        setAutoSaveProgress("saving");
      } else if (result.fellBackToLocal) {
        flashAutoSave("optSavedLocally", "Saved locally (sync quota full)");
      } else {
        flashAutoSave();
      }
      return { ok: true, fellBackToLocal: result.fellBackToLocal };
    } catch (error) {
      return reportAutoSaveFailure(error);
    }
  }

  // The title and recovery action can wrap onto separate rows after zoom or a
  // language change. Pin only the part from the error down, at its actual size.
  const saveError = $id("opt-global-error");
  const saveHeader = saveError.closest("header");
  let saveClearance = 0;
  function avoidCoveringFocus() {
    const active = document.activeElement;
    if (saveHeader.contains(active)) return;
    const rect = active && active !== document.body && active.getBoundingClientRect();
    document.documentElement.classList.toggle("save-error-below", !!rect && rect.bottom > 0 && rect.top < saveClearance);
  }
  function measureSaveFailure() {
    if (!saveHeader.classList.contains("save-failed")) return;
    const header = saveHeader.getBoundingClientRect();
    const top = saveError.getBoundingClientRect().top;
    saveHeader.style.setProperty("--opt-save-inset", (header.top - top) + "px");
    saveClearance = Math.ceil(header.bottom - top);
    document.documentElement.style.setProperty("--opt-save-clearance", saveClearance + "px");
    avoidCoveringFocus();
  }
  const failureSize = new ResizeObserver(measureSaveFailure);

  // The failure stays visible across panels until an actual save succeeds.
  // Repeated identical errors leave the live region untouched.
  function setAutoSaveFailureAlert(text) {
    const errEl = $id("opt-global-alert");
    if (!errEl) return;
    $id("auto-save-status")?.classList.add("hidden");
    const retry = $id("auto-save-retry");
    if (retry) { retry.hidden = false; retry.setAttribute("aria-disabled", "false"); retry.textContent = t("optRetrySave"); }
    // Saves are debounced at 500ms and a failing storage area keeps failing:
    // rewriting the same text into a role="alert" re-announces it on every
    // keystroke burst. The standing message is already on screen -- leave it.
    if (errEl.dataset.autosaveFailure === "1" && errEl.textContent === text) return;
    errEl.textContent = text;
    errEl.dataset.autosaveFailure = "1";
    errEl.classList.remove("hidden");
    saveError.classList.remove("hidden");
    saveHeader.classList.add("save-failed");
    measureSaveFailure();
    failureSize.observe(saveHeader);
    failureSize.observe(saveError);
    document.addEventListener("focusin", avoidCoveringFocus);
    window.addEventListener("scroll", avoidCoveringFocus, { passive: true });
  }

  function clearAutoSaveFailureAlert() {
    _unsavedPanels.clear();
    markUnsavedTabs(false);
    const errEl = $id("opt-global-alert");
    if (!errEl || errEl.dataset.autosaveFailure !== "1") return;
    delete errEl.dataset.autosaveFailure;
    delete errEl.dataset.failureKind;
    errEl.textContent = "";
    errEl.classList.add("hidden");
    failureSize.disconnect();
    document.removeEventListener("focusin", avoidCoveringFocus);
    window.removeEventListener("scroll", avoidCoveringFocus);
    document.documentElement.classList.remove("save-error-below");
    saveHeader.classList.remove("save-failed");
    saveHeader.style.removeProperty("--opt-save-inset");
    document.documentElement.style.removeProperty("--opt-save-clearance");
    saveError.classList.add("hidden");
    const retry = $id("auto-save-retry");
    if (retry) retry.hidden = true;
  }

  // Panels with edits since the last successful save. A save writes the whole
  // page, so a failure cannot say which field broke it -- but it can say where
  // the unsaved edits are: those tabs carry a dot (and a description for
  // screen readers) until a save goes through.
  const _unsavedPanels = new Set();
  function noteUnsavedPanel(ev) {
    const panel = (ev?.target?.closest?.(".panel")) || document.querySelector(".panel.active");
    const id = panel?.id?.replace(/^panel-/, "");
    if (id) _unsavedPanels.add(id);
  }
  function markUnsavedTabs(on) {
    for (const tab of document.querySelectorAll(".tab-btn[data-panel]")) {
      const unsaved = on && _unsavedPanels.has(tab.dataset.panel);
      tab.classList.toggle("tab-unsaved", unsaved);
      const ids = (tab.getAttribute("aria-describedby") || "").split(/\s+/).filter((x) => x && x !== "unsaved-tab-desc");
      if (unsaved) ids.push("unsaved-tab-desc");
      if (ids.length) tab.setAttribute("aria-describedby", ids.join(" "));
      else tab.removeAttribute("aria-describedby");
    }
  }

  // What the storage layer's rejection actually means for the user. Sync's
  // own quota is already absorbed by the local fallback (persistSettings), so
  // what reaches here is the write-rate limit, a full local area, or a page
  // left behind by an extension reload -- each with a different next step.
  function saveFailureKind(error) {
    const msg = String(error?.message || error || "");
    if (/context invalidated/i.test(msg)) return "stale";
    if (/MAX_WRITE_OPERATIONS/i.test(msg)) return "rate";
    if (/QUOTA/i.test(msg)) return "quota";
    return "other";
  }
  const SAVE_FAILURE_TEXT = {
    stale: ["optSaveFailedStale", "The extension was updated or reloaded, so this page is out of date. Reload it and make the change again."],
    rate: ["optSaveFailedRate", "Chrome Sync is turning away saves for a moment: too many in a short time. Wait a minute, then retry."],
    quota: ["optSaveFailedQuota", "Browser storage is full, so this change wasn't saved. Free up space on the Data page, then retry."],
    other: ["optSaveFailed", "Some changes weren't saved, and others may already have been. Check your settings and try again."],
  };

  function setAutoSaveProgress(key) {
    const el = $id("auto-save-status");
    const retry = $id("auto-save-retry");
    if (el && !el.dataset.awaiting) { clearTimeout(el._timer); el.textContent = t(key); el.classList.remove("saved"); el.classList.toggle("hidden", $id("opt-global-alert")?.dataset.autosaveFailure === "1"); }
    // Preserve keyboard focus through a failed retry. aria-disabled plus the
    // click gate prevents duplicate work without native disabled blurring it.
    if (retry && !retry.hidden) { retry.setAttribute("aria-disabled", "true"); retry.textContent = t(key); }
  }

  // While a decision popover is open the title slot says so, instead of a
  // "Saved" that reads as if the question were already settled. A standing
  // save failure keeps the slot hidden behind its own alert.
  function setAwaitingChoice(waiting) {
    const el = $id("auto-save-status");
    if (!el) return;
    if (waiting) el.dataset.awaiting = "1";
    else delete el.dataset.awaiting;
    if ($id("opt-global-alert")?.dataset.autosaveFailure === "1") return;
    clearTimeout(el._timer);
    el.classList.remove("saved", "hidden");
    el.textContent = t(waiting ? "optAwaitingChoice" : "optAutoSave");
  }

  function reportAutoSaveFailure(error) {
    console.error("[options] save failed", error);
    const kind = saveFailureKind(error);
    const [key, fallback] = SAVE_FAILURE_TEXT[kind];
    flashAutoSave(key, fallback, false);
    const errEl = $id("opt-global-alert");
    if (errEl) errEl.dataset.failureKind = kind;
    setAutoSaveFailureAlert(t(key) || fallback);
    // A stale page cannot save again; the button reloads it instead.
    const retry = $id("auto-save-retry");
    if (retry && kind === "stale") retry.textContent = t("optReloadPage") || "Reload page";
    markUnsavedTabs(true);
    return { ok: false, error };
  }

  function saveAllSafely() {
    clearTimeout(saveTimer);
    saveTimer = null;
    void pbpQueueOptionsSave(autoSaveState, saveAll).catch(reportAutoSaveFailure);
  }

  // Debounced auto-save: triggers 500ms after last change
  let saveTimer = null;
  function scheduleAutoSave(ev) {
    if (autoSaveState.suspended) return;
    noteUnsavedPanel(ev);
    autoSaveRevision++;
    // An earlier failure's enabled Retry button must remain available during
    // the debounce; only the active save temporarily disables it.
    if (!$id("opt-global-alert")?.dataset.autosaveFailure) setAutoSaveProgress("saving");
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveAllSafely, 500);
  }

  // Flush a pending debounced save when the page is about to go away (fixwave
  // stage2 product bug: a change made <500ms before the tab closed/hid was
  // silently lost -- there was no teardown hook at all). Cancel the timer and
  // issue the save right now instead of waiting out the rest of the debounce.
  //
  // This does NOT call all the way down to a guaranteed-synchronous
  // chrome.storage.*.set() -- there isn't one to call. persistSettings
  // (shared.js) does its own real async round-trips first (an awaited
  // chrome.storage.local.get/pbpReadSecretSyncStateUnlocked() read for the
  // secret-routing flags, then per-key chunked syncSetLarge() writes for
  // PBP_CHUNKED_SETTING_KEYS) before it ever reaches a batch set(). Re-deriving
  // a second, "fast" write path that skips that pipeline would have to
  // duplicate its secret-routing split (API keys / export-target tokens must
  // never reach the wrong storage area) and its sync-quota chunking -- exactly
  // the kind of drift-prone second writer the storage boundary rules (rules/storage-sync.md)
  // warn about. So the fix is the same shape as this codebase's existing
  // teardown flush for exactly this problem, md-translate.js's ZH-0 §5
  // `_pbpTrFlushCache`: visibilitychange->hidden fires while the page is still
  // alive and is the honest best-effort point (the guarantee is "far less is
  // lost", not "zero loss" -- calling saveAllSafely() immediately still races
  // persistSettings' awaits against the page's actual teardown, it just starts
  // that race at 0ms instead of up to 500ms late). pagehide is wired the same
  // way as a second chance for a navigation that fires it without a preceding
  // hidden transition; per that same ZH-0 precedent pagehide is not the
  // primary flush point (async work "rarely completes before teardown" once
  // pagehide is already firing), so this is belt-and-suspenders, not the
  // guarantee -- visibilitychange->hidden is expected to have already fired
  // and issued the save in the common (tab close / tab switch) case.
  function flushPendingAutoSave() {
    if (saveTimer === null) return;
    clearTimeout(saveTimer);
    saveTimer = null;
    saveAllSafely();
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushPendingAutoSave();
  });
  window.addEventListener("pagehide", flushPendingAutoSave);

  // Listen on all form inputs for auto-save. The page has no manual Save
  // button, so an unbound control silently discards whatever was typed into
  // it -- and renderExportTargets() throws away and rebuilds every
  // Send-to card, which left the Notion token / Webhook URL / Obsidian vault
  // entered after a panel reset bound to nothing. Hence re-entrant: called once
  // for the page and again at the end of each render, with a dataset marker so
  // the first render (which runs BEFORE the page-level pass) binds only once.
  // The binding table lives in the function body rather than beside it: that
  // first render happens well above this line, where a const here is still TDZ.
  function bindAutoSave(root) {
    const bindings = [
      { event: "change", selectors: ['input[type="checkbox"]:not([data-no-autosave])'] },
      { event: "input", selectors: ['input[type="text"]:not([data-no-autosave])', 'input[type="password"]:not([data-no-autosave])', 'input[type="number"]:not([data-no-autosave])', 'textarea:not([data-no-autosave])'] },
      { event: "change", selectors: ['select:not([data-no-autosave])'] },
      { event: "change", selectors: ['input[type="radio"]:not([data-no-autosave])'] },
    ];
    // Page scope stays panel-qualified (the tab strip and the mobile panel
    // picker must never autosave); a subtree already sits inside a .panel, so
    // it qualifies itself.
    const scope = root || document;
    const prefix = scope === document ? ".panel " : "";
    bindings.forEach(({ event, selectors }) => {
      scope.querySelectorAll(selectors.map(sel => prefix + sel).join(", ")).forEach(el => {
        if (el.dataset.autosaveReady === "1") return;
        el.dataset.autosaveReady = "1";
        el.addEventListener(event, scheduleAutoSave);
      });
    });
  }
  $id("opt-preview-ai-model").addEventListener("input", capturePreviewModelEdit);
  let _pinboardFieldEditRev = 0;
  $id("opt-pinboard-token")?.addEventListener("input", () => { _pinboardFieldEditRev++; });
  deepseekKeyInput?.addEventListener("input", () => {
    _deepseekFieldEditRev++;
    _deepseekDeferredRefill = null;
    if (deepseekToolsKeyInput && deepseekToolsKeyInput.value !== deepseekKeyInput.value) {
      deepseekToolsKeyInput.value = deepseekKeyInput.value;
    }
    syncDeepseekToolsSummary();
  });
  deepseekToolsKeyInput?.addEventListener("input", () => {
    _deepseekFieldEditRev++;
    _deepseekDeferredRefill = null;
    if (deepseekKeyInput && deepseekKeyInput.value !== deepseekToolsKeyInput.value) {
      deepseekKeyInput.value = deepseekToolsKeyInput.value;
    }
    syncDeepseekToolsSummary();
  });
  mistralKeyInput?.addEventListener("input", () => {
    _mistralFieldEditRev++;
    _mistralDeferredRefill = null;
    if (mistralOcrKeyInput && mistralOcrKeyInput.value !== mistralKeyInput.value) {
      mistralOcrKeyInput.value = mistralKeyInput.value;
    }
    syncMistralOcrSummary();
  });
  mistralOcrKeyInput?.addEventListener("input", () => {
    _mistralFieldEditRev++;
    _mistralDeferredRefill = null;
    if (mistralKeyInput && mistralKeyInput.value !== mistralOcrKeyInput.value) {
      mistralKeyInput.value = mistralOcrKeyInput.value;
    }
    syncMistralOcrSummary();
  });
  bindAutoSave();

  function flashAutoSave(key = "optAutoSaved", fallback = "Saved", ok = true) {
    if (ok) clearAutoSaveFailureAlert();
    const el = $id("auto-save-status");
    if (!el || (ok && el.dataset.awaiting)) return;
    // A previously accepted edit may finish saving after the next keystroke was rejected.
    if (ok && key === "optAutoSaved" && pbpOptAiCustomRejectedField(pbpOptAiCustomActiveId())) {
      setAutoSaveProgress("optAutoSave");
      return;
    }
    setStatusIcon(el, ok, t(key) || fallback);
    el.classList.toggle("saved", ok);
    el.classList.toggle("hidden", !ok);
    clearTimeout(el._timer);
    if (ok) el._timer = setTimeout(() => {
      el.textContent = t("optAutoSave");
      el.classList.remove("saved");
    }, 1500);
  }
  const retrySave = $id("auto-save-retry");
  retrySave?.addEventListener("click", () => {
    if (retrySave.getAttribute("aria-disabled") === "true") return;
    if ($id("opt-global-alert")?.dataset.failureKind === "stale") { location.reload(); return; }
    setAutoSaveProgress("saving");
    saveAllSafely();
  });
  // ---- Export/Import: see options-backup.js ----
  // EXPORTABLE_KEYS whitelist excludes API keys + cache entries from backup.
  const EXPORTABLE_KEYS = Object.keys(SETTINGS_DEFAULTS).filter(k => !API_KEY_FIELDS.includes(k));
  setupBackup({
    exportableKeys: EXPORTABLE_KEYS,
    saveOverlayWithFallback,
    loadThemes: _loadPinboardThemes,
    beforeExport: async () => (await flushOptionsAutoSave()).ok,
    beforeApply: pauseOptionsAutoSave,
    afterApply: async () => {
      resumeOptionsAutoSave();
      await pbpRefreshSyncLocalFallbackStatus();
      // An import writes savedThemes behind this page's back; without this the
      // in-memory snapshot stayed pre-import and the next add/delete wrote it
      // back over the freshly imported themes. Last, so a render failure here
      // cannot cost the status line above (the caller swallows afterApply).
      await loadSavedThemes();
      // An import can land a provider, a key or the Reader master switch, and
      // nothing else repaints the overview or #preview-ai-unavailable after it
      // (the form-level listeners only fire on user edits). The gap predates
      // this hint -- Connection Status already went stale the same way.
      scheduleConnectionOverview();
    },
    // Every control was filled once at load, so an import that landed
    // settings or themes leaves the form showing pre-import values. Reload
    // the page the way the sync toggle and the language switch do (the tab
    // is restored through the same "activeTab" hand-off); the result card is
    // stashed by options-backup.js and repainted after the reload. No fade
    // here: if the tag-governance beforeunload guard refuses the reload, the
    // page stays usable with the result still on screen.
    onApplied: (applied) => {
      if (!pbpImportNeedsPageReload(applied)) return;
      pbpStashImportResult(applied);
      const activePanel = document.querySelector(".tab-btn.active")?.dataset.panel || "general";
      sessionStorage.setItem("activeTab", activePanel);
      setTimeout(() => location.reload(), 140);
    },
  });
  setupApiTests();
  // The overview rows, its header count and the AI-unavailable hints are all
  // built with t(); a language that arrives after first paint (synced from
  // another device) would otherwise leave them in the old one.
  document.addEventListener("pbp:i18n-applied", () => {
    syncDeepseekToolsSummary();
    syncMistralOcrSummary();
    syncPreviewModelToProvider($id("opt-ai-provider")?.value || "gemini");
    scheduleConnectionOverview();
  });
  for (const id of ["opt-pinboard-token", "opt-ai-provider",
    // @generated:ai-providers start (overview-inputs)
    "opt-gemini-key", "opt-openai-key", "opt-claude-key", "opt-deepseek-key", "opt-qwen-key", "opt-qwen-region", "opt-qwen-workspace", "opt-minimax-key", "opt-openrouter-key", "opt-groq-key", "opt-mistral-key", "opt-cohere-key", "opt-siliconflow-key", "opt-zhipu-key", "opt-kimi-key", "opt-ark-key", "opt-ark-region", "opt-opencode-key", "opt-opencode-protocol", "opt-commandcode-key", "opt-commandcode-protocol", "opt-ollamacloud-key", "opt-ollama-baseurl", "opt-custom-key", "opt-custom-baseurl",
    // @generated:ai-providers end (overview-inputs)
    "opt-deepseek-tools-key", "opt-mistral-ocr-key", "dict-anki-port", "dict-eudic-token", "opt-custom-protocol", "opt-custom-name",
  ]) {
    const el = $id(id);
    el?.addEventListener(el.tagName === "SELECT" ? "change" : "input", scheduleConnectionOverview);
  }
  // Not connection sources, but the second factor behind every
  // [data-ai-unavailable] warning (renderConnectionOverview): the switches a
  // block lists decide whether it is due at all.
  for (const block of document.querySelectorAll("[data-ai-unavailable]")) {
    for (const id of block.dataset.aiUnavailable.split(/\s+/).filter(Boolean)) {
      $id(id)?.addEventListener("change", scheduleConnectionOverview);
    }
  }
  for (const btn of [$id("onboard-next-ai-btn"), ...document.querySelectorAll("[data-ai-setup]")]) {
    btn?.addEventListener("click", () => pbpOpenOptionsTarget("ai", pbpAiSetupTarget()));
  }
  for (const radio of document.querySelectorAll('input[name="ai-content-source"]')) {
    radio.addEventListener("change", scheduleConnectionOverview);
  }
  $id("opt-reader-voice-input")?.addEventListener("change", scheduleConnectionOverview);
  $id("dict-tts-voice")?.addEventListener("change", scheduleConnectionOverview);
  for (const setupBtnId of ["deepseek-fetch-setup-btn", "deepseek-voice-setup-btn", "deepseek-tts-setup-btn"]) {
    $id(setupBtnId)?.addEventListener("click", async () => {
      const hasDsKey = !!($id("opt-deepseek-key")?.value.trim() || $id("opt-deepseek-tools-key")?.value.trim());
      if (hasDsKey && typeof PBP_DEEPSEEK_FETCH_ORIGIN_PATTERN === "string" && chrome.permissions?.request) {
        try { await chrome.permissions.request({ origins: [PBP_DEEPSEEK_FETCH_ORIGIN_PATTERN] }); }
        catch (e) { console.warn("[options] DeepSeek permission request failed:", e?.name, e?.message); }
        scheduleConnectionOverview();
        return;
      }
      const targetId = $id("opt-ai-provider")?.value === "deepseek" ? "opt-deepseek-key" : "opt-deepseek-tools-key";
      pbpOpenOptionsTarget("ai", targetId);
    });
  }
  $id("deepseek-extra-guide-btn")?.addEventListener("click", () => {
    const targetId = $id("fields-deepseek")?.hidden === false ? "opt-deepseek-key" : "opt-deepseek-tools-key";
    pbpOpenOptionsTarget("ai", targetId);
  });
  chrome.storage.onChanged?.addListener((changes, area) => {
    if (area === "local" && (changes[PBP_CONNECTION_HEALTH_KEY] || changes.vocabDriveConnected)) {
      scheduleConnectionOverview();
    }
  });
  // A login or logout done in the popup writes pinboardToken while this page
  // stays open. Tag governance and the archive log already re-render on that
  // (their listeners above), but nothing refilled the token FIELD -- and the
  // connection overview and Test Connection both read that field, so a
  // logged-out page still reported the previous account as configured, tested
  // "Connected as <old account>" and wrote that false success into
  // _connectionHealthV1. Refill the input and the auto-save baseline together
  // so the delta stays empty and the stale value is never written back. Same
  // shape as the tag-governance listener above.
  let _tokenFieldRefillTail = Promise.resolve();
  chrome.storage.onChanged?.addListener((changes, area) => {
    if ((area !== "sync" && area !== "local")
        || !(changes.pinboardToken || changes.optSyncEnabled || changes.syncApiKeys)) return;
    _tokenFieldRefillTail = _tokenFieldRefillTail.then(async () => {
      const el = $id("opt-pinboard-token");
      if (!el) return;
      await pbpRefreshSecretInput({
        input: el, revision: () => _pinboardFieldEditRev,
        baseline: () => savedState.settings.pinboardToken || "",
        hasFocus: () => document.hasFocus(), activeElement: () => document.activeElement,
        read: async () => {
          const fresh = await pbpReadSettingsWithSecrets({ pinboardToken: SETTINGS_DEFAULTS.pinboardToken });
          return deobfuscateKey(typeof fresh.pinboardToken === "string" ? fresh.pinboardToken : "");
        },
        commit: plain => {
          savedState.settings.pinboardToken = obfuscateKey(plain);
          scheduleConnectionOverview();
        },
      });
    }).catch((e) => {
      console.warn("[options] token field refresh failed:", e?.name, e?.message);
    });
  });
  let _deepseekFieldRefillTail = Promise.resolve();
  function _applyDeepseekDeferredRefill() {
    if (!_deepseekDeferredRefill) return;
    const { rev, plain } = _deepseekDeferredRefill;
    _deepseekDeferredRefill = null;
    if (_deepseekFieldEditRev !== rev) return;
    if (deepseekKeyInput) deepseekKeyInput.value = plain;
    if (deepseekToolsKeyInput) deepseekToolsKeyInput.value = plain;
    savedState.settings.deepseekApiKey = obfuscateKey(plain);
    syncDeepseekToolsSummary();
    scheduleConnectionOverview();
  }
  deepseekKeyInput?.addEventListener("blur", _applyDeepseekDeferredRefill);
  deepseekToolsKeyInput?.addEventListener("blur", _applyDeepseekDeferredRefill);
  chrome.storage.onChanged?.addListener((changes, area) => {
    if ((area !== "sync" && area !== "local")
        || !(changes.deepseekApiKey || changes.optSyncEnabled || changes.syncApiKeys)) return;
    _deepseekFieldRefillTail = _deepseekFieldRefillTail.then(async () => {
      const inputs = [deepseekKeyInput, deepseekToolsKeyInput].filter(Boolean);
      const revBefore = _deepseekFieldEditRev;
      const writeSeqBefore = _savedDeepseekKeyWriteSeq;
      const currentInputObf = inputs.length > 0 ? obfuscateKey((inputs[0].value || "").trim()) : "";
      const matchesBaseline = inputs.length > 0
        && (currentInputObf === (savedState.settings.deepseekApiKey || "")
          || (_deepseekDeferredRefill !== null && _deepseekDeferredRefill.rev === revBefore));
      const fresh = await pbpReadSettingsWithSecrets({ deepseekApiKey: SETTINGS_DEFAULTS.deepseekApiKey });
      const plain = deobfuscateKey(typeof fresh.deepseekApiKey === "string" ? fresh.deepseekApiKey : "");
      if (writeSeqBefore === _savedDeepseekKeyWriteSeq) {
        _savedDeepseekKeyPresent = !!plain;
        syncDeepseekExtraGuide();
      }
      const freshObf = obfuscateKey(plain);
      if (revBefore !== _deepseekFieldEditRev) {
        // User edited the DeepSeek key while the external storage read was in
        // flight: advance persisted baseline to `freshObf` so clearing and
        // re-pasting the prior value triggers auto-save (Codex final-audit #6).
        savedState.settings.deepseekApiKey = freshObf;
        _deepseekDeferredRefill = null;
        const nowObf = inputs.length > 0 ? obfuscateKey((inputs[0].value || "").trim()) : "";
        if (nowObf !== freshObf) scheduleAutoSave();
        return;
      }
      const isFocusedAfter = document.hasFocus() && inputs.includes(document.activeElement);
      if (isFocusedAfter) {
        savedState.settings.deepseekApiKey = freshObf;
        if (matchesBaseline) {
          _deepseekDeferredRefill = currentInputObf === freshObf
            ? null
            : { rev: _deepseekFieldEditRev, plain };
        }
        return;
      }
      if (!matchesBaseline || !pbpShouldRefillSecretField({
        inputs,
        hasFocus: document.hasFocus(),
        activeElement: document.activeElement,
        revBefore,
        revAfter: _deepseekFieldEditRev,
        baselineObfuscated: currentInputObf,
        freshPlain: plain,
      })) return;
      _deepseekDeferredRefill = null;
      if (deepseekKeyInput) deepseekKeyInput.value = plain;
      if (deepseekToolsKeyInput) deepseekToolsKeyInput.value = plain;
      savedState.settings.deepseekApiKey = freshObf;
      syncDeepseekToolsSummary();
      scheduleConnectionOverview();
    }).catch((e) => {
      console.warn("[options] DeepSeek key refresh failed:", e?.name, e?.message);
    });
  });
  let _mistralFieldRefillTail = Promise.resolve();
  function _applyMistralDeferredRefill() {
    if (!_mistralDeferredRefill) return;
    const { rev, plain } = _mistralDeferredRefill;
    _mistralDeferredRefill = null;
    if (_mistralFieldEditRev !== rev) return;
    if (mistralKeyInput) mistralKeyInput.value = plain;
    if (mistralOcrKeyInput) mistralOcrKeyInput.value = plain;
    savedState.settings.mistralApiKey = obfuscateKey(plain);
    syncMistralOcrSummary();
    scheduleConnectionOverview();
  }
  mistralKeyInput?.addEventListener("blur", _applyMistralDeferredRefill);
  mistralOcrKeyInput?.addEventListener("blur", _applyMistralDeferredRefill);
  chrome.storage.onChanged?.addListener((changes, area) => {
    if ((area !== "sync" && area !== "local")
        || !(changes.mistralApiKey || changes.optSyncEnabled || changes.syncApiKeys)) return;
    _mistralFieldRefillTail = _mistralFieldRefillTail.then(async () => {
      const inputs = [mistralKeyInput, mistralOcrKeyInput].filter(Boolean);
      const revBefore = _mistralFieldEditRev;
      const currentInputObf = inputs.length > 0 ? obfuscateKey((inputs[0].value || "").trim()) : "";
      const matchesBaseline = inputs.length > 0
        && (currentInputObf === (savedState.settings.mistralApiKey || "")
          || (_mistralDeferredRefill !== null && _mistralDeferredRefill.rev === revBefore));
      const fresh = await pbpReadSettingsWithSecrets({ mistralApiKey: SETTINGS_DEFAULTS.mistralApiKey });
      const plain = deobfuscateKey(typeof fresh.mistralApiKey === "string" ? fresh.mistralApiKey : "");
      const freshObf = obfuscateKey(plain);
      if (revBefore !== _mistralFieldEditRev) {
        // User edited the field while the external storage read was in flight:
        // still advance the persisted baseline to `freshObf` so explicitly
        // clearing and re-pasting the old value triggers auto-save (Codex R3-3).
        savedState.settings.mistralApiKey = freshObf;
        _mistralDeferredRefill = null;
        const nowObf = inputs.length > 0 ? obfuscateKey((inputs[0].value || "").trim()) : "";
        if (nowObf !== freshObf) scheduleAutoSave();
        return;
      }
      // Check LIVE focus AFTER the async secret read so a blur that happened
      // during the read refills immediately instead of parking stale form text (Codex R2-3).
      const isFocusedAfter = document.hasFocus() && inputs.includes(document.activeElement);
      if (isFocusedAfter) {
        savedState.settings.mistralApiKey = freshObf;
        if (matchesBaseline) {
          _mistralDeferredRefill = currentInputObf === freshObf
            ? null
            : { rev: _mistralFieldEditRev, plain };
        }
        return;
      }
      if (!matchesBaseline || !pbpShouldRefillSecretField({
        inputs,
        hasFocus: document.hasFocus(),
        activeElement: document.activeElement,
        revBefore,
        revAfter: _mistralFieldEditRev,
        baselineObfuscated: currentInputObf,
        freshPlain: plain,
      })) return;
      _mistralDeferredRefill = null;
      if (mistralKeyInput) mistralKeyInput.value = plain;
      if (mistralOcrKeyInput) mistralOcrKeyInput.value = plain;
      savedState.settings.mistralApiKey = freshObf;
      syncMistralOcrSummary();
      scheduleConnectionOverview();
    }).catch((e) => {
      console.warn("[options] Mistral key refresh failed:", e?.name, e?.message);
    });
  });
  scheduleConnectionOverview();


  // ---- Theme preset buttons ----
  // Schema v2: preset selection only updates currentPresetKey;
  // textarea (overlay) is never touched. Active state mirrors the key.
  function updateThemePresetButtons() {
    document.querySelectorAll(".theme-preset-btn").forEach(btn => {
      const key = btn.dataset.theme || "";
      const isActive = key === currentPresetKey;
      btn.classList.toggle("active", isActive);
      btn.setAttribute("aria-pressed", isActive ? "true" : "false");
    });
  }
  updateThemePresetButtons();

  // Render a read-only preview of the selected preset's CSS (collapsible panel).
  function renderPresetPreview() {
    const previewEl = $id("preset-preview-content");
    const previewSection = $id("preset-preview-section");
    if (!previewEl || !previewSection) return;
    if (!currentPresetKey) {
      previewSection.hidden = true;
      previewEl.textContent = "";
      return;
    }
    // A preset or theme-mode change may precede the lazy script's load. The
    // pending panel open renders the latest selection once the themes arrive.
    if (typeof PINBOARD_THEMES === "undefined") return;
    let themeKey = currentPresetKey;
    const mode = $id("opt-theme").value;
    const prefersDark = mode === "dark" || (mode === "auto" && window.matchMedia("(prefers-color-scheme: dark)").matches);
    if (ADAPTIVE_THEME_MAP[themeKey]) {
      const variantKey = ADAPTIVE_THEME_MAP[themeKey][prefersDark ? 1 : 0];
      if (PINBOARD_THEMES[variantKey]) themeKey = variantKey;
      // Fall back to parent (e.g., flexoki ships one CSS that toggles via .pbp-dark)
    }
    const theme = PINBOARD_THEMES[themeKey];
    previewSection.hidden = false;
    previewEl.textContent = theme ? theme.css : "";
  }

  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    if (_appearanceOpening && $id("opt-theme").value === "auto") {
      void _appearanceOpening.then(renderPreview => renderPreview?.());
    }
  });

  // Settings and preview targets are ready. Pending tab requests receive this
  // renderer now; theme loading and preview rendering remain lazy.
  provideAppearanceRenderer(renderPresetPreview);
  const _activePanelAtBoot = document.querySelector(".tab-btn.active")?.dataset?.panel;
  if (_activePanelAtBoot === "appearance") void _initAppearancePanel();

  function applyPreset(key) {
    currentPresetKey = key || "";
    updateThemePresetButtons();
    updateSavedThemeButtons();
    updateSaveThemeBtnState();
    applyOptionsPageTheme(currentPresetKey, $id("opt-theme").value);
    renderPresetPreview();
    scheduleAutoSave();
    // Appearance panel reset (PANEL_DEFAULTS.appearance.after) assigns
    // #opt-theme's value directly via applyPanelReset before calling this
    // function -- a programmatic write that fires no 'change', so the
    // listbox button would keep showing the pre-reset label. Preset-button
    // clicks reach here too and never touch #opt-theme's value; the sync is
    // then a harmless no-op, same convention as updateProviderFields().
    window.pbpListboxSync?.($id("opt-theme"));
  }

  // Toggle "Save as theme" button disabled state based on whether there's
  // any non-whitespace CSS to save. Called from input handler, preset apply,
  // and on initial load.
  function updateSaveThemeBtnState() {
    const saveBtn = $id("save-custom-theme");
    if (!saveBtn) return;
    const css = $id("opt-custom-css").value;
    saveBtn.disabled = !css.trim() || pbpOverlayByteLength(css) > OVERLAY_BYTE_LIMIT;
  }

  // Update saved-theme/save-button state and byte counter when user edits overlay CSS.
  // Schema v2: textarea is the overlay; it does NOT determine the preset.
  $id("opt-custom-css").addEventListener("input", () => {
    updateSavedThemeButtons();
    updateSaveThemeBtnState();
    updateOverlayByteCounter();
  });

  // Byte counter: shows N B / 50 KB; warns at 80%, blocks save at 100%.
  function updateOverlayByteCounter() {
    const ta = $id("opt-custom-css");
    const counter = $id("overlay-byte-counter");
    if (!ta || !counter) return;
    const bytes = pbpOverlayByteLength(ta.value);
    const pct = bytes / OVERLAY_BYTE_LIMIT;
    counter.textContent = `${formatBytes(bytes)} / 50 KB`;
    counter.classList.toggle("warn", pct >= 0.8 && bytes <= OVERLAY_BYTE_LIMIT);
    counter.classList.toggle("over", bytes > OVERLAY_BYTE_LIMIT);
    ta.classList.toggle("over-limit", bytes > OVERLAY_BYTE_LIMIT);
  }
  function formatBytes(b) {
    if (b < 1024) return `${b} B`;
    return `${(b / 1024).toFixed(1)} KB`;
  }
  updateOverlayByteCounter();

  // ---- Saved custom themes ----
  let savedThemes = []; // [{ name: "My Theme", css: "..." }, ...]

  async function loadSavedThemes() {
    const loadSeq = (loadSavedThemes._seq = (loadSavedThemes._seq || 0) + 1);
    let loaded = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      let current = await syncGetLarge("savedThemes", []);
      if (!Array.isArray(current)) current = [];
      loaded = current;
      // One-time migration from local. K117: the empty read that arms it is
      // exactly the read the chunk assertion distrusts -- a cloud list whose
      // chunks have not landed here reads as [] too, and publishing the legacy
      // local list over it orphans themes the user still has (and then deletes
      // the local copy). Keep `current` in a call-local binding so overlapping
      // loads (e.g. startup + backup import) never swap each other's mergeBase,
      // and retain local.savedThemes on quota fallback until cloud publication
      // actually succeeds.
      let syncReadComplete = true;
      try {
        await pbpAssertChunkedSyncReadComplete("savedThemes", current);
      } catch (err) {
        if (attempt === 0 && err && err.concurrentGeneration) continue;
        syncReadComplete = false;
      }
      if (syncReadComplete && !current.length) {
        const local = await chrome.storage.local.get({ savedThemes: [] });
        if (Array.isArray(local.savedThemes) && local.savedThemes.length) {
          try {
            await syncSetLarge("savedThemes", local.savedThemes, { mergeBase: current });
            loaded = local.savedThemes;
            await chrome.storage.local.remove("savedThemes");
          } catch (err) {
            if (err && err.pbpFellBackToLocal) {
              loaded = local.savedThemes;
            } else if (attempt === 0 && err && err.concurrentGeneration) {
              continue;
            }
          }
        }
      }
      break;
    }
    if (loadSeq !== loadSavedThemes._seq) return;
    savedThemes = loaded;
    renderSavedThemes();
  }

  // Merge, never overwrite: re-read the stored array inside the same lock the
  // plain syncSetLarge wrapper takes, apply this one mutation, write it back.
  // Without it a backup import (options-backup.js writes savedThemes too) or a
  // second options tab lost its themes on the next add/delete here.
  async function persistSavedThemes(op) {
    try {
      return await pbpWithLargeStorageLock("savedThemes", async () => {
        let merged = [];
        for (let attempt = 0; attempt < 3; attempt++) {
          const current = await pbpSyncGetLargeUnlocked("savedThemes", []);
          // K117: this re-read is the MERGE BASE. An empty read that the cloud
          // contradicts is not "no themes" -- merging onto it and writing
          // publishes a new generation that orphans the ones the user still has.
          // If a newer complete cloud generation arrives before or while staging,
          // re-read and merge onto it inside the lock before publishing.
          try {
            await pbpAssertChunkedSyncReadComplete("savedThemes", current);
            merged = pbpApplySavedThemeOp(current, op);
            await pbpSyncSetLargeUnlocked("savedThemes", merged, { mergeBase: current });
          } catch (e) {
            if (attempt < 2 && e && e.concurrentGeneration) continue;
            // Sync quota: the merged list IS stored, in the device-local
            // fallback record the write just left behind, so the popover must
            // still close and the list still repaint; #opt-sync-local-only
            // (refreshed below) is the "this device only" feedback. Anything
            // else is a genuine failure and reaches the caller.
            if (!(e && e.pbpFellBackToLocal)) throw e;
          }
          break;
        }
        savedThemes = merged;
        return merged;
      });
    } finally {
      await pbpRefreshSyncLocalFallbackStatus();
    }
  }
  if (typeof window !== "undefined" && location.protocol !== "chrome-extension:") {
    window.__PBP_loadSavedThemes = loadSavedThemes;
    window.__PBP_persistSavedThemes = persistSavedThemes;
    window.__PBP_getSavedThemes = () => savedThemes;
  }

  function renderSavedThemes() {
    const container = $id("saved-themes-list");
    const section = $id("saved-themes-section");
    while (container.firstChild) container.removeChild(container.firstChild);
    section.hidden = !savedThemes.length;
    const currentCSS = $id("opt-custom-css").value;
    savedThemes.forEach((theme) => {
      const wrap = document.createElement("span");
      wrap.className = "saved-theme-wrap";
      const btn = document.createElement("button");
      btn.className = "btn btn-sm saved-theme-btn";
      btn.textContent = theme.name;
      btn.title = theme.name; // Full-name tooltip in case label gets truncated
      btn.setAttribute("aria-label", t("loadTheme", theme.name));
      const isActive = currentCSS.trim() === theme.css.trim();
      if (isActive) btn.classList.add("active");
      btn.setAttribute("aria-pressed", isActive ? "true" : "false");
      btn.addEventListener("click", () => {
        $id("opt-custom-css").value = theme.css;
        // Custom saved themes do NOT affect options page styling — clear the
        // preset key first so the buttons and the preview read the new value.
        currentPresetKey = "";
        updateThemePresetButtons();
        updateSavedThemeButtons();
        updateSaveThemeBtnState();
        applyOptionsPageTheme("", $id("opt-theme").value);
        renderPresetPreview();
        scheduleAutoSave();
      });
      const del = document.createElement("button");
      del.className = "saved-theme-del";
      del.textContent = "\u00d7";
      del.title = t("deleteTheme");
      del.setAttribute("aria-label", t("deleteThemeNamed", theme.name));
      del.addEventListener("click", (e) => {
        e.stopPropagation();
        showConfirmPopover(wrap, {
          msg: t("deleteThemeConfirm", theme.name),
          yesText: t("delete"),
          noText: t("cancel"),
          onConfirm: async () => {
            // Re-find by name in case the array mutated while the popover was
            // open; persistSavedThemes re-checks against the stored list too.
            if (savedThemes.findIndex(th => th.name === theme.name) < 0) return;
            try {
              await persistSavedThemes({ type: "delete", name: theme.name });
            } catch (error) {
              // Without this the rejection escaped an un-caught async handler:
              // the row stayed on screen with no error at all.
              reportAutoSaveFailure(error);
              return;
            }
            renderSavedThemes();
          },
        });
      });
      wrap.append(btn, del);
      container.appendChild(wrap);
    });
  }

  function updateSavedThemeButtons() {
    const currentCSS = $id("opt-custom-css").value;
    document.querySelectorAll(".saved-theme-btn").forEach(btn => {
      const theme = savedThemes.find(t => t.name === btn.textContent);
      const isActive = !!(theme && currentCSS.trim() === theme.css.trim());
      btn.classList.toggle("active", isActive);
      btn.setAttribute("aria-pressed", isActive ? "true" : "false");
    });
  }

  $id("save-custom-theme").addEventListener("click", () => {
    const css = $id("opt-custom-css").value.trim();
    if (!css || pbpOverlayByteLength(css) > OVERLAY_BYTE_LIMIT) return;

    const wrap = document.querySelector(".save-theme-wrap");
    if (wrap.querySelector(".theme-name-popover")) return; // already open

    const pop = document.createElement("div");
    pop.className = "theme-name-popover";

    const lbl = document.createElement("label");
    lbl.textContent = t("themeName");

    const inp = document.createElement("input");
    inp.type = "text";
    inp.maxLength = 40;
    // Only one popover can be open (guard above), so a fixed id is unique; the
    // label then names the field for screen readers and focuses it on click.
    inp.id = "theme-name-input";
    lbl.htmlFor = inp.id;

    const overwriteMsg = document.createElement("p");
    overwriteMsg.className = "tnp-overwrite";
    overwriteMsg.style.display = "none";

    const actions = document.createElement("div");
    actions.className = "tnp-actions";

    const saveBtn = document.createElement("button");
    saveBtn.className = "tnp-save";
    saveBtn.textContent = t("themeNameSave");

    const cancelBtn = document.createElement("button");
    cancelBtn.className = "tnp-cancel";
    cancelBtn.textContent = t("cancel");

    actions.appendChild(saveBtn);
    actions.appendChild(cancelBtn);
    pop.appendChild(lbl);
    pop.appendChild(inp);
    pop.appendChild(overwriteMsg);
    pop.appendChild(actions);
    const opener = document.activeElement;
    wrap.appendChild(pop);

    inp.focus();

    let closed = false;
    const armOutsideTimer = setTimeout(() => {
      if (!closed) document.addEventListener("click", outsideClick);
    }, 0);

    function outsideClick() {
      dismiss();
    }

    function dismiss() {
      if (closed) return;
      closed = true;
      clearTimeout(armOutsideTimer);
      document.removeEventListener("keydown", onEscGlobal);
      document.removeEventListener("click", outsideClick);
      if (typeof pbpRestoreSurfaceFocus === "function") {
        pbpRestoreSurfaceFocus([opener, $id("save-custom-theme"), $id("tab-appearance")], pop);
      }
      if (pop.contains(document.activeElement)) document.activeElement.blur();
      // Exit fade mirrors .confirm-popover; instant when the CSS recipe can't
      // run (no motion-ready yet, or reduced motion) so removal never lags.
      if (!document.documentElement.classList.contains("motion-ready")
          || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        pop.remove();
        return;
      }
      pop.inert = true;
      pop.classList.add("is-closing");
      setTimeout(() => pop.remove(), 150);
    }
    // Document-level ESC so focus doesn't have to be inside the input.
    function onEscGlobal(ev) {
      if (ev.key !== "Escape" || ev.defaultPrevented || ev.isComposing || ev.keyCode === 229) return;
      ev.preventDefault();
      dismiss();
    }
    document.addEventListener("keydown", onEscGlobal);

    pop.addEventListener("click", (e) => e.stopPropagation());
    cancelBtn.addEventListener("click", dismiss);

    saveBtn.addEventListener("click", async () => {
      const trimmedName = inp.value.trim();
      if (!trimmedName) { inp.focus(); return; }
      const existing = savedThemes.findIndex(th => th.name === trimmedName);
      if (existing >= 0 && overwriteMsg.style.display === "none") {
        overwriteMsg.textContent = t("themeOverwrite", trimmedName);
        overwriteMsg.style.display = "";
        saveBtn.textContent = t("themeNameOverwriteBtn");
        return;
      }
      try {
        await persistSavedThemes({ type: "save", name: trimmedName, css });
      } catch (error) {
        // Same rescue as the delete path: an escaping rejection left the
        // popover open, the list stale and the user with no message at all.
        reportAutoSaveFailure(error);
        return;
      }
      renderSavedThemes();
      dismiss();
    });

    pop.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (e.target !== inp && e.target !== saveBtn) return;
      // Holding Enter must never acknowledge the overwrite it just revealed.
      if (e.repeat) { e.preventDefault(); return; }
      if (e.target === inp) { e.preventDefault(); saveBtn.click(); }
    });
    // The overwrite prompt confirms ONE name. Editing the name withdraws it,
    // so a second click can never overwrite a different existing theme
    // unasked, and a fresh name goes back to a plain Save.
    inp.addEventListener("input", () => {
      if (overwriteMsg.style.display === "none") return;
      overwriteMsg.style.display = "none";
      overwriteMsg.textContent = "";
      saveBtn.textContent = t("themeNameSave");
    });
  });

  await loadSavedThemes();
  updateSaveThemeBtnState();

  // ---- Chrome shortcuts: open chrome://extensions/shortcuts ----
  // A plain <a href="chrome://..."> can't navigate from an extension page, so
  // intercept every shortcut link (any tab) and open it via the tabs API.
  document.querySelectorAll('a[href="chrome://extensions/shortcuts"]').forEach((a) => {
    a.addEventListener("click", (e) => {
      e.preventDefault();
      chrome.tabs.create({ url: "chrome://extensions/shortcuts" });
    });
  });
  // Show the ACTUAL bound key for every command that has a display slot in the
  // page ([data-command="<command name>"]) — not a hardcoded guess. Unbound
  // commands show the "unset" hint. One loop covers all current + future slots.
  async function renderCommandShortcuts() {
    try {
      const cmds = await chrome.commands.getAll();
      const byName = new Map(cmds.map((c) => [c.name, c.shortcut]));
      document.querySelectorAll("[data-command]").forEach((slot) => {
        const sc = byName.get(slot.dataset.command);
        slot.textContent = "";
        if (sc) {
          const kbd = document.createElement("kbd");
          kbd.textContent = sc;
          slot.appendChild(kbd);
        } else {
          // Keep a missing binding as neutral status text. Only actual keyboard
          // input belongs in <kbd>; configuring it remains the adjacent action.
          const unset = document.createElement("span");
          unset.className = "shortcut-unset";
          unset.textContent = t("mdShortcutUnset");
          slot.appendChild(unset);
        }
      });
    } catch (e) {
      // Commands API unavailable: leave the fields as they are.
      console.warn("[options] commands.getAll failed:", e?.name, e?.message);
    }
  }
  await renderCommandShortcuts();
  // The shortcut page opens in another tab; show the new binding on return.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void renderCommandShortcuts();
  });


  // B5: Write high-frequency UI fields mirror for next options open.
  // Never stores API keys or tokens — only boolean "loggedIn" and visible UI state.
  try {
    const mirror = {
      ts: Date.now(),
      loggedIn: !!(s.pinboardToken),
      aiProvider: s.aiProvider || "gemini",
      notify: {
        "notify-quick-save": s.notifyQuickSave !== false,
        "notify-read-later": s.notifyReadLater !== false,
        "notify-tab-set": s.notifyTabSet !== false,
        "notify-batch-save": s.notifyBatchSave !== false,
        "notify-errors": s.notifyErrors !== false,
      }
    };
    localStorage.setItem("pp-options-fields", JSON.stringify(mirror));
  } catch (_) { /* swallow-ok: localStorage field mirror write optional */ }

  // ---- Tag governance event listeners ----
  initTagGovEntityRepair();
  $id("tag-gov-reset-ignored")?.addEventListener("click", async (e) => {
    e.preventDefault();
    const startAuth = await getTagGovAuth();
    if (!startAuth) return;
    // Anchor to the positioned <small> wrapper, NOT inside the <a href="#"> itself:
    // a popover nested in the anchor makes its buttons activate the link (the
    // popover only stopPropagation()s, it can't cancel the anchor's default), so
    // confirming OR cancelling navigated to "#" and scroll-jumped the page to top.
    showConfirmPopover($id("tag-gov-reset-ignored")?.closest(".tag-gov-reset-link"), {
      msg: t("tagGovResetIgnoredConfirm"),
      tone: "action",
      yesText: t("reset"),
      noText: t("cancel"),
      onConfirm: async () => {
        try {
          await _tagGovResetIgnored(startAuth.account);
        } catch (e) {
          console.warn("[tag-gov] reset ignored list failed:", e?.name, e?.message);
          return;
        }
        if (await getTagGovAuth(startAuth.account)) await renderTagGov();
      }
    });
  });

  $id("tag-gov-delete-selected")?.addEventListener("click", async () => {
    const selectedBoxes = Array.from(document.querySelectorAll(".tag-gov-lowcount-checkbox:checked"));
    const selected = selectedBoxes.map(el => el.value);
    const selectedAccounts = new Set(selectedBoxes.map(el => el.dataset.account).filter(Boolean));
    if (selectedAccounts.size !== 1) return;
    const expectedAccount = selectedAccounts.values().next().value;
    if (!selected.length) return;
    const btn = $id("tag-gov-delete-selected");
    const shown = selected.slice(0, 10).join(", ")
      + (selected.length > 10 ? ", " + t("tagGovMoreCount", String(selected.length - 10)) : "");
    showConfirmPopover(btn, {
      msg: t("tagGovConfirmDelete", String(selected.length)),
      subject: shown,
      yesText: t("tagGovDeleteSelected"),
      noText: t("cancel"),
      onConfirm: async () => {
        if (!(await getTagGovAuth(expectedAccount))) return;
        const delTags = selected.map(tg => tg.toLowerCase());
        if (delTags.some(tg => _tagGovActiveTags.has(tg))) return;
        delTags.forEach(tg => _tagGovActiveTags.add(tg)); // reserve BEFORE await (atomic check+reserve)
        if (btn) btn.disabled = true;
        if (!(await ensureTagSnapshot(expectedAccount))) {
          delTags.forEach(tg => _tagGovActiveTags.delete(tg)); // roll back reservation on snapshot failure
          // Re-derive rather than blanket-enable: a finished run re-renders the
          // list without the deleted tags, and the button must follow the
          // selection that is actually on screen now.
          pbpSyncTagGovDeleteBtnState();
          return;
        }
        try {
          await runTagGovOps(selected.map(tag => ({ op: "delete", tag })), expectedAccount);
        } finally {
          delTags.forEach(tg => _tagGovActiveTags.delete(tg));
          pbpSyncTagGovDeleteBtnState();
        }
      }
    });
  });

  let tagGovAiStatusTimer = 0;
  function clearTagGovStatusTimer() {
    if (!tagGovAiStatusTimer) return;
    clearTimeout(tagGovAiStatusTimer);
    tagGovAiStatusTimer = 0;
  }

  async function runTagGovAi(sNow) {
    const btn = $id("tag-gov-ai-btn");
    // The button carries a leading .btn-ic icon span; write the label text into
    // its own inner span (not btn.textContent) so the running/retry states don't
    // wipe the icon.
    const btnLabel = btn?.querySelector("[data-i18n]");
    const statusEl = $id("tag-gov-ai-status");
    if (!hasAIKey(sNow)) {
      if (statusEl) {
        // Failure colour comes from .hint.bad (setStatusIcon sets the class).
        // The old inline #c00 outranked every theme and measured 1.71:1 on
        // Nord Night; clearing the state means dropping the class, not a style.
        clearTagGovStatusTimer();
        setStatusIcon(statusEl, false, t("tagGovAiNoKey"));
        tagGovAiStatusTimer = setTimeout(() => { statusEl.textContent = ""; statusEl.classList.remove("ok", "bad"); tagGovAiStatusTimer = 0; }, 5000);
      }
      return;
    }

    const stillSelected = () => !$id("opt-ai-provider") || $id("opt-ai-provider").value === sNow.aiProvider;
    let grantRetry = false;
    btn.disabled = true;
    if (btnLabel) btnLabel.textContent = t("tagGovAiRunning");
    clearTagGovStatusTimer();
    if (statusEl) { statusEl.textContent = ""; statusEl.classList.remove("ok", "bad"); }

    try {
      const auth = await getTagGovAuth(sNow._tagGovExpectedAccount || "");
      if (!auth) throw new Error("account_changed");
      const counts = await loadTagCounts(false, auth.account);
      if (!counts) throw new Error("Failed to load tag counts");

      const prompt = pbpTagGovBuildAiPrompt(counts, 1500);
      // Clustering output is a large JSON array, and thinking models (Gemini 2.5,
      // DeepSeek reasoner) burn output budget on reasoning first — the default
      // 1024-token cap came back as an empty response from both. 4096 is accepted
      // by every supported provider.
      const raw = await getOrCreateInflight("taggov|" + auth.account + "|" + sNow.aiProvider, () => callAI(sNow, prompt, { maxTokens: 4096, timeoutMs: 120000, requireComplete: true }));

      const parsed = typeof pbpTagGovParseAiResult === "function"
        ? pbpTagGovParseAiResult(raw, counts)
        : { ok: true, groups: pbpTagGovParseAiResponse(raw, counts) };
      if (!parsed.ok) {
        const parseErr = new Error(t("tagGovAiParseFailed"));
        parseErr.code = "tag_gov_parse_failed";
        throw parseErr;
      }
      const aiGroups = parsed.groups;

      if (!(await getTagGovAuth(auth.account))) throw new Error("account_changed");
      const aiKey = pbpAccountStorageKey("_tagGovAiGroups", auth.account);
      await chrome.storage.local.set({ [aiKey]: { account: auth.account, groups: aiGroups, ts: Date.now() } });
      await renderTagGov();

      if (statusEl && aiGroups.length === 0 && stillSelected()) {
        statusEl.textContent = t("tagGovAiNone");
      }
    } catch (err) {
      // Two names, one meaning: the request deadline is an AbortSignal.timeout
      // (TimeoutError) while a caller-driven cancel is AbortError — same pairing
      // as pbpClassifyPinboardError and wayback.js.
      let msg = (err?.name === "AbortError" || err?.name === "TimeoutError")
        ? t("testTimeout")
        : err?.code === "output_truncated" ? t("aiErrorOutputTruncated")
        : err?.code === "output_refused" ? t("aiErrorOutputRefused")
        : err?.code === "stream_error" ? t("aiErrorStreamFailed")
        : err.message;
      let modelListUrl = "";
      if (err?.code === "model_not_found") {
        modelListUrl = typeof pbpAiModelNotFoundUrl === "function" ? pbpAiModelNotFoundUrl(sNow, err) : "";
        if (modelListUrl) {
          // Display name from the provider picker's own option, not the internal id.
          const provOpt = [...($id("opt-ai-provider")?.options || [])].find((o) => o.value === sNow.aiProvider);
          const mnf = pbpAiModelNotFoundText(provOpt?.textContent.trim() || sNow.aiProvider);
          msg = mnf.msg + " " + mnf.hint;
        }
      } else if (err?.code === "host_permission" && stillSelected()) {
        tagGovAiPendingSettings = { ...sNow, _tagGovExpectedAccount: sNow._tagGovExpectedAccount };
        grantRetry = true;
      }
      if (statusEl && stillSelected()) {
        clearTagGovStatusTimer();
        setStatusIcon(statusEl, false, msg);
        if (modelListUrl) {
          const link = document.createElement("a");
          link.href = modelListUrl;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          link.textContent = t("modelList");
          statusEl.append(" ", link);
        } else if (!grantRetry) {
          tagGovAiStatusTimer = setTimeout(() => { statusEl.textContent = ""; statusEl.classList.remove("ok", "bad"); tagGovAiStatusTimer = 0; }, 5000);
        }
      }
    } finally {
      btn.disabled = false;
      if (btnLabel) btnLabel.textContent = grantRetry ? t("aiGrantRetry") : t("tagGovAiBtn");
    }
  }

  $id("opt-ai-provider")?.addEventListener("change", () => {
    tagGovAiPendingSettings = null;
    clearTagGovStatusTimer();
    const btn = $id("tag-gov-ai-btn");
    const statusEl = $id("tag-gov-ai-status");
    if (btn && !btn.disabled) {
      const btnLabel = btn.querySelector("[data-i18n]");
      if (btnLabel) btnLabel.textContent = t("tagGovAiBtn");
    }
    if (statusEl) { statusEl.textContent = ""; statusEl.classList.remove("ok", "bad"); }
  });

  $id("tag-gov-ai-btn")?.addEventListener("click", async (event) => {
    const btn = event.currentTarget;
    if (btn.disabled) return;
    btn.disabled = true;
    btn.dataset.running = "1";
    try {
      const pending = tagGovAiPendingSettings;
      if (pending && $id("opt-ai-provider")?.value === pending.aiProvider) {
        const granted = await requestAIHostPermissions(pending);
        if (!granted || tagGovAiPendingSettings !== pending) return;
        if (!(await getTagGovAuth(pending._tagGovExpectedAccount))) return;
        tagGovAiPendingSettings = null;
        await runTagGovAi(pending);
        return;
      }
      tagGovAiPendingSettings = null;

      // Keep one live form snapshot through call, permission failure, and retry.
      const live = pbpLiveAiSettingsSnapshot($id("opt-ai-provider")?.value || "gemini");
      let sNow = await pbpReadSettingsWithSecrets(SETTINGS_DEFAULTS);
      deobfuscateSettings(sNow);
      if ($id("opt-ai-provider")?.value !== live.aiProvider) return;
      sNow = { ...sNow, ...live, _tagGovExpectedAccount: pbpPinboardAccountFromToken(sNow.pinboardToken) };
      await runTagGovAi(sNow);
    } finally {
      delete btn.dataset.running;
      btn.disabled = !$id("panel-tags")?.dataset.tagGovHasData;
    }
  });
  $id("tag-gov-enter-token")?.addEventListener("click", () => pbpOpenOptionsTarget("general", "opt-pinboard-token"));

  await renderWaybackLog();
});

// ---- Tag Governance helpers (top-level so they survive the DOMContentLoaded closure) ----

const TAG_GOV_RETRY_WAIT_MS = 10000; // single backoff before retrying a 429 once (Pinboard rate limit)
const TAG_GOV_LIST_RETRY_WAIT_MS = 60000; // posts/all has its own documented once-per-5-min budget — back off much longer

// Rebuild the tag-overview line (tag count + total uses). Top level, NOT inside the
// DOMContentLoaded closure: runTagGovOps calls it after every batch (a closure-scoped
// version threw "updateTagGovOverview is not defined" there, killing the post-batch
// re-render). Only writes #tag-gov-stats' text; the ignored tail and reset link that
// share the overview line are static DOM and must not be blown away by a whole-row
// rebuild.
function updateTagGovOverview(counts) {
  const stats = $id("tag-gov-stats");
  if (!counts || !stats) return;
  pbpSetTagGovDataState("ready");
  const tagCount = Object.keys(counts).length;
  const totalUses = Object.values(counts).reduce((a, b) => a + b, 0);
  stats.textContent = t("tagGovOverview", String(tagCount), String(totalUses));
}

// The "· Ignored: N · Reset ignored list" tail of the overview line. Hidden at
// zero: a reset link with nothing to reset is a dead control.
function pbpSetTagGovIgnoredCount(n) {
  const wrap = $id("tag-gov-ignored");
  if (!wrap) return;
  wrap.hidden = !(n > 0);
  const count = $id("tag-gov-ignored-count");
  if (count) count.textContent = n > 0 ? t("tagGovIgnoredCount", String(n)) : "";
}

// Pinboard username (token prefix), stashed by getTagGovToken for building
// pinboard.in/u:<user>/... links without an extra async hop at render time.
let _tagGovUser = "";

// The overview's load state: "ready" (counts loaded), "no-token" (Pinboard
// setup), "pinboard-only" (another bookmark service), or "failed" (offline /
// API error). Only missing Pinboard auth offers the jump to Account.
function pbpSetTagGovDataState(state) {
  const panel = $id("panel-tags");
  if (panel) panel.dataset.tagGovState = state;
  const needToken = $id("tag-gov-need-token");
  if (needToken) needToken.hidden = state !== "no-token";
  // Neither missing Pinboard auth nor another bookmark service can load tags.
  // Only the former offers token setup; account changes re-run this panel.
  const refresh = $id("tag-gov-refresh");
  if (refresh) refresh.disabled = state === "no-token" || state === "pinboard-only";
}

// A reused options tab does not reinitialize the Tags panel on each visit.
// Keep its no-auth explanation in step with the active bookmark service.
function pbpSyncTagGovServiceSelection(service) {
  const state = $id("panel-tags")?.dataset.tagGovState;
  if (state === "no-token" || state === "pinboard-only") _tagGovShowLoadFailed("no-token", service);
}

// Whether the panel has tag counts to work on -- what renderTagGov actually
// rendered from, which can be a cache older than a failed refresh. Without
// counts there is nothing to analyse or delete, so the AI pass is disabled
// and the low-count list, the irreversibility warning and the bundles note
// step aside; with counts on screen (even stale ones beside a failed
// refresh) the merge buttons are live, so those stay.
function pbpSetTagGovHasData(hasData) {
  const panel = $id("panel-tags");
  if (panel) panel.dataset.tagGovHasData = hasData ? "1" : "";
  const ai = $id("tag-gov-ai-btn");
  if (ai && !ai.dataset.running) ai.disabled = !hasData;
  for (const id of ["tag-gov-lowcount", "tag-gov-entities", "tag-gov-irreversible", "tag-gov-bundles-warn"]) {
    const el = $id(id);
    if (el) el.hidden = !hasData;
  }
}

// Loading tag counts failed: say why in the overview line instead of leaving
// the unfilled "$TAGS$ tags" template visible. `reason` "no-token" names the
// missing step for Pinboard or the unsupported-service explanation; anything
// else is the offline / API-error message. A failed service read must not
// suggest entering a token for whichever form happens to be open.
function _tagGovShowLoadFailed(reason = "failed", service) {
  const noToken = reason === "no-token" && !!service;
  const pinboardOnly = noToken && ["karakeep", "linkding"].includes(service);
  const stats = $id("tag-gov-stats");
  if (stats) stats.textContent = t(noToken
    ? (pinboardOnly ? "tagGovPinboardOnly" : "tagGovNeedToken")
    : "tagGovLoadFailed");
  pbpSetTagGovDataState(pinboardOnly ? "pinboard-only" : noToken ? "no-token" : "failed");
}

// The bookmark service as stored (sync or local, per the settings route), or
// undefined when it cannot be read so the caller can offer a retry.
async function pbpTagGovStoredService() {
  try {
    return pbpBookmarkServiceId(await pbpReadSettingsWithSecrets({ bookmarkService: "pinboard" }));
  } catch (e) {
    console.warn("[tag-gov] reading the bookmark service failed:", e?.name, e?.message);
    return undefined;
  }
}

// Shared token reader for tag-governance operations.
// Returns the deobfuscated Pinboard token, or "" if not set / on error.
async function getTagGovToken() {
  try {
    let s = await pbpReadSettingsWithSecrets(SETTINGS_DEFAULTS);
    const token = pbpBookmarkServiceId(s) === "pinboard" ? deobfuscateKey(s.pinboardToken) || "" : "";
    _tagGovUser = token ? token.split(":")[0] || "" : "";
    return token;
  } catch (e) {
    console.error("[tag-gov] getTagGovToken failed:", e);
    return "";
  }
}

function _tagGovOwned(entry, account) {
  return account && entry && typeof entry === "object" && !Array.isArray(entry)
    && entry.account === account ? entry : null;
}

async function getTagGovAuth(expectedAccount = "") {
  const token = await getTagGovToken();
  const account = pbpPinboardAccountFromToken(token);
  if (!token || !account || (expectedAccount && account !== expectedAccount)) return null;
  return { token, account };
}

async function requireTagGovAuth(expectedAccount) {
  const auth = await getTagGovAuth(expectedAccount);
  if (auth) return auth;
  const error = new Error("account_changed");
  error.code = "account_changed";
  throw error;
}

// Once per options-page session: download a tags/get snapshot before any destructive op.
// Returns true if the snapshot was already downloaded this session or was just successfully
// downloaded. Returns false (and shows an error in #tag-gov-progress-text) on any failure.
let _tagGovSnapshotAccount = "";

async function ensureTagSnapshot(expectedAccount) {
  if (expectedAccount && _tagGovSnapshotAccount === expectedAccount) return true;
  _tagGovClaimProgress(expectedAccount);
  _tagGovSetProgress(0, expectedAccount);
  const progressText = $id("tag-gov-progress-text");
  const progress = $id("tag-gov-progress");
  try {
    const auth = await getTagGovAuth(expectedAccount);
    if (!auth) {
      if (_tagGovUiOwned(expectedAccount) && progress) progress.hidden = false;
      if (_tagGovUiOwned(expectedAccount) && progressText) progressText.textContent = t("tagGovSnapshotFailed");
      _tagGovSetProgressBtn("dismiss", expectedAccount); // failure card must be closable on a fresh page
      return false;
    }
    const resp = await pinboardFetch(
      `https://api.pinboard.in/v1/tags/get?auth_token=${encodeURIComponent(auth.token)}&format=json`
    );
    if (!resp || !resp.ok) {
      if (_tagGovUiOwned(expectedAccount) && progress) progress.hidden = false;
      if (_tagGovUiOwned(expectedAccount) && progressText) progressText.textContent = t("tagGovSnapshotFailed");
      _tagGovSetProgressBtn("dismiss", expectedAccount); // failure card must be closable on a fresh page
      return false;
    }
    const counts = pbpTagGovNormalizeCounts(await resp.json());
    if (!counts) throw new Error("invalid tag snapshot");
    if (!(await getTagGovAuth(auth.account))) return false;
    const now = new Date();
    const pad = (n, w = 2) => String(n).padStart(w, "0");
    const yyyymmdd = pad(now.getFullYear(), 4) + pad(now.getMonth() + 1) + pad(now.getDate());
    const hhmm = pad(now.getHours()) + pad(now.getMinutes());
    const filename = `pinboard-tags-snapshot-${yyyymmdd}-${hhmm}.json`;
    const blob = new Blob(
      [JSON.stringify({ exportedAt: now.toISOString(), counts }, null, 2)],
      { type: "application/json" }
    );
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
    _tagGovSnapshotAccount = auth.account;
    // Don't stomp a running batch's progress line with the snapshot note.
    if (_tagGovUnfinishedBatches === 0) {
      if (_tagGovUiOwned(expectedAccount) && progress) progress.hidden = false;
      if (_tagGovUiOwned(expectedAccount) && progressText) progressText.textContent = t("tagGovSnapshotSaved");
    }
    return true;
  } catch (e) {
    if (e?.code !== "account_changed") console.warn("[tag-gov] ensureTagSnapshot failed:", e?.name, _tagGovSafeErrMsg(e));
    if (_tagGovUiOwned(expectedAccount) && progress) progress.hidden = false;
    if (_tagGovUiOwned(expectedAccount) && progressText) progressText.textContent = t("tagGovSnapshotFailed");
    _tagGovSetProgressBtn("dismiss", expectedAccount); // failure card must be closable on a fresh page
    return false;
  }
}

function _tagGovSafeErrMsg(e) {
  return pbpSafePinboardErrMsg(e);
}

// Format a seconds estimate: "45s" under 90s, whole minutes above.
function formatTagGovEst(seconds) {
  return seconds < 90 ? Math.ceil(seconds) + "s" : Math.ceil(seconds / 60) + " min";
}

// Add one group id to this account's ignore list. Shared by the Ignore button
// and by the unmergeable-group retirement below, so the two can never drift
// apart on the owner checks: re-validated inside the account lock on BOTH
// sides of the read, since a token swap mid-write must not push an id into
// another account's list.
async function _tagGovIgnoreGroup(account, groupId) {
  const ignoredKey = pbpAccountStorageKey("_tagGovIgnored", account);
  await _tagGovWithIgnoredLock(account, async () => {
    if (!(await getTagGovAuth(account))) return;
    const stored = await chrome.storage.local.get(ignoredKey);
    const list = (_tagGovOwned(stored[ignoredKey], account)?.ids || []).slice();
    if (list.includes(groupId)) return;
    list.push(groupId);
    if (!(await getTagGovAuth(account))) return;
    await chrome.storage.local.set({ [ignoredKey]: { account, ids: list } });
  });
}

// Clear this account's ignore list under the same lock as the Ignore button,
// re-checking the account right before the write.
async function _tagGovResetIgnored(account) {
  const ignoredKey = pbpAccountStorageKey("_tagGovIgnored", account);
  await _tagGovWithIgnoredLock(account, async () => {
    if (!(await getTagGovAuth(account))) return;
    await chrome.storage.local.set({ [ignoredKey]: { account, ids: [] } });
  });
}

// One-off note on the tag-governance progress card. That card is the section's
// only aria-live surface (role="status") and the only one with a Dismiss
// button, and ensureTagSnapshot already posts non-progress notes there.
// Skipped while a batch is running -- the same line carries the live counter,
// and stomping it would be the worse regression (ensureTagSnapshot withholds
// its own note under the identical rule).
function _tagGovShowNote(text, expectedAccount) {
  if (_tagGovUnfinishedBatches !== 0) return;
  _tagGovClaimProgress(expectedAccount);
  if (!_tagGovUiOwned(expectedAccount)) return;
  _tagGovSetProgress(0, expectedAccount);
  const progress = $id("tag-gov-progress");
  const progressText = $id("tag-gov-progress-text");
  if (progress) progress.hidden = false;
  if (progressText) progressText.textContent = text;
  _tagGovSetProgressBtn("dismiss", expectedAccount);
}

// The "already one tag" sentence has no locale key yet (adding one is a
// nine-locale change that belongs in the same commit as the strings
// themselves), and t() echoes an unknown key straight back to the screen --
// so fall back to English until the key lands, and pick it up automatically
// once it does. Same pattern as library-notes.js's PBP_NOTES_DELETE_FAILED_KEY.
const TAG_GOV_ALREADY_ONE_TAG_KEY = "tagGovAlreadyOneTag";
function _tagGovAlreadyOneTagText() {
  const msg = t(TAG_GOV_ALREADY_ONE_TAG_KEY);
  return msg === TAG_GOV_ALREADY_ONE_TAG_KEY
    ? "These tags differ only in capitalization, so Pinboard already stores them as one tag — there is nothing to merge. The suggestion has been removed."
    : msg;
}

// pbpTagGovBuildPlan returns [] for two very different reasons, and only one of
// them can honestly be told to the user as "already merged". True = every
// member is the canonical tag under Pinboard's case-insensitive matching.
// False = one of the builder's structural bail-outs (a member with no tag
// string, a canonical outside the group, a leading-dot private tag). Mirrors
// the builder's guard order so the two cannot disagree.
function _tagGovPlanEmptyByCaseOnly(members, canonical) {
  const tags = (Array.isArray(members) ? members : []).map(m => m && m.tag);
  if (!canonical || !tags.length) return false;
  if (!tags.every(tg => typeof tg === "string" && tg)) return false;
  if (!tags.includes(canonical)) return false;
  if (tags.some(tg => tg.startsWith("."))) return false;
  return tags.every(tg => tg.toLowerCase() === canonical.toLowerCase());
}

// A group whose merge plan is empty can never be acted on: retire it instead of
// leaving a button that does nothing. Uses the same ignore list as the Ignore
// button, because AI groups live in a stored snapshot and a row merely dropped
// from the DOM would be rebuilt by the very next render.
async function _tagGovRetireUnmergeableGroup(group, canonical, expectedAccount) {
  const auth = await getTagGovAuth(expectedAccount);
  if (!auth) return;
  // Note first: it must survive even if the ignore write below fails.
  if (_tagGovPlanEmptyByCaseOnly(group.members, canonical)) {
    _tagGovShowNote(_tagGovAlreadyOneTagText(), auth.account);
  } else {
    // Unreachable from either producer today -- pbpTagGovFindGroups and
    // pbpTagGovParseAiResponse both drop dot-tags, non-string members and a
    // canonical outside the group -- so this branch carries no locale string of
    // its own. Leave a trace (tag names only, no token) rather than swallowing
    // it, and still retire the row: an unactionable suggestion is unactionable
    // whatever the reason.
    console.warn("[tag-gov] empty merge plan with no case-only explanation:", group.id, "->", canonical);
  }
  await _tagGovIgnoreGroup(auth.account, group.id);
  if (await getTagGovAuth(auth.account)) await renderTagGov();
}

async function confirmMergeGroup(group, canonical, anchorEl, expectedAccount) {
  if (!group || !group.members || group.members.length === 0) return;
  const plan = pbpTagGovBuildPlan(group.members, canonical);
  // An empty plan means every member already IS the canonical tag as far as
  // Pinboard is concerned: its tags are case-insensitive, so a group whose
  // members differ only in capitalization ("AI" / "ai") is a single tag
  // server-side with nothing to rename. The heuristic detector no longer emits
  // those, but AI-group members come straight from the model and
  // pbpTagGovParseAiResponse does not case-dedupe them, so this stays live.
  // Returning silently read as a dead Merge button.
  if (plan.length === 0) {
    await _tagGovRetireUnmergeableGroup(group, canonical, expectedAccount);
    return;
  }
  const renames = plan.filter(op => op.op === "rename");
  const summary = renames.map(op => op.old + " -> " + canonical).join(" | ");
  // Renames run as per-bookmark re-saves (tags/rename is broken server-side), so the
  // duration scales with bookmark count: one posts/all fetch per rename + posts/get and posts/add
  // per bookmark, each spaced 3.1s by the rate-limit queue.
  const canonLower = canonical.toLowerCase();
  const bookmarkCount = group.members.reduce((sum, m) =>
    (m && m.tag && m.tag.toLowerCase() !== canonLower) ? sum + (m.count || 0) : sum, 0);
  const estSec = Math.ceil((renames.length + bookmarkCount * 2) * 3.2);
  const estStr = formatTagGovEst(estSec);
  const anchor = anchorEl;
  if (!anchor) return;
  showConfirmPopover(anchor, {
    msg: t("tagGovConfirmMerge", String(renames.length), canonical),
    detail: [summary, t("tagGovMergeEstimate", estStr)].filter(Boolean).join("\n"),
    yesText: t("tagGovMerge"),
    noText: t("cancel"),
    onConfirm: async () => {
      if (!(await getTagGovAuth(expectedAccount))) return;
      // Refuse overlapping plans (same group clicked twice, or a sibling group
      // sharing a tag) instead of burning another rate-limited posts/all slot.
      const planTags = [];
      for (const pop of plan) planTags.push(pop.old.toLowerCase(), pop.new.toLowerCase());
      if (planTags.some(tg => _tagGovActiveTags.has(tg))) return;
      planTags.forEach(tg => _tagGovActiveTags.add(tg)); // reserve BEFORE await (atomic check+reserve)
      if (!(await ensureTagSnapshot(expectedAccount))) {
        planTags.forEach(tg => _tagGovActiveTags.delete(tg)); // roll back reservation on snapshot failure
        return;
      }
      _tagGovMarkRowQueued(anchor.closest(".tag-gov-group-row"));
      try {
        await runTagGovOps(plan, expectedAccount);
      } finally {
        planTags.forEach(tg => _tagGovActiveTags.delete(tg));
      }
    }
  });
}

// Pinboard's v1 tags/rename endpoint is broken server-side (verified 2026-06-11: HTTP 500
// with empty body for EVERY input, including two nonexistent tag names — it crashes before
// input validation; the documented v2 API is not deployed, all /v2/* paths return an
// Apache-level 403). tags/delete and posts/add still work, so renames are implemented as
// per-bookmark re-tagging: fetch every post carrying the old tag, then re-save each via
// posts/add replace=yes with the old tag substituted. The old tag disappears on its own
// once its use count reaches zero. Deliberately NO tags/delete afterwards: if any re-save
// was skipped or failed, deleting would strip the old tag with no new tag present (data loss).
// Each network call flows through the shared 3.1s pinboardFetch queue.
async function retagBookmarksViaResave(expectedAccount, oldTag, newTag, onProgress) {
  const enc = encodeURIComponent;
  // The 10s retry sleeps used to be a frozen screen — tell the user what is happening.
  const setWaitNote = () => {
    const pt = $id("tag-gov-progress-text");
    if (pt) pt.textContent = t("tagGovRateLimitWait");
  };
  const listUrl = (token) => `https://api.pinboard.in/v1/posts/all?tag=${enc(oldTag)}&meta=no&format=json&auth_token=${enc(token)}`;
  // pinboardFetch REJECTS on network failure or its 30s timeout — without this catch
  // the rejection escaped to the op-level handler as an anonymous fail with no row.
  let resp;
  try {
    let auth = await requireTagGovAuth(expectedAccount);
    resp = await pinboardFetch(listUrl(auth.token), { timeoutMs: 30000 });
    if (resp.status === 429) {
      setWaitNote();
      await new Promise(r => setTimeout(r, TAG_GOV_LIST_RETRY_WAIT_MS));
      // Stop clicked during the 60s wait: don't burn the budgeted retry on a result
      // that would be discarded anyway.
      if (_tagGovCancelRequested) {
        return { total: 0, saved: 0, failed: 0, skipped: 0, problems: [], cancelled: true };
      }
      auth = await requireTagGovAuth(expectedAccount);
      resp = await pinboardFetch(listUrl(auth.token), { timeoutMs: 30000 });
      if (resp.status === 429) return { total: 0, saved: 0, failed: 0, skipped: 0, problems: [], aborted: true };
    }
  } catch (e) {
    if (e?.code === "account_changed") throw e;
    console.warn("[tag-gov] posts/all failed:", e?.name, _tagGovSafeErrMsg(e));
    return { total: 0, saved: 0, failed: 1, skipped: 0,
      problems: [{ url: "", title: "", kind: "failed", reason: "posts/all: " + (e?.name || "network error") }], aborted: false };
  }
  // A failed list fetch means NO bookmark was touched — say which pair and why, so the
  // summary's "1 failed" is not an anonymous dead end (re-running is fully safe).
  if (!resp.ok) {
    return { total: 0, saved: 0, failed: 1, skipped: 0,
      problems: [{ url: "", title: "", kind: "failed", reason: "posts/all HTTP " + resp.status }], aborted: false };
  }
  await requireTagGovAuth(expectedAccount);
  const posts = await resp.json();
  await requireTagGovAuth(expectedAccount);
  if (!Array.isArray(posts)) {
    return { total: 0, saved: 0, failed: 1, skipped: 0,
      problems: [{ url: "", title: "", kind: "failed", reason: "posts/all: unexpected response" }], aborted: false };
  }

  let saved = 0, failed = 0, skipped = 0, written = 0;
  const problems = [];
  for (let i = 0; i < posts.length; i++) {
    if (_tagGovCancelRequested) {
      return { total: posts.length, saved, failed, skipped, problems, written, cancelled: true };
    }
    await requireTagGovAuth(expectedAccount);
    if (onProgress) onProgress(i, posts.length);
    const post = posts[i];
    if (!post || typeof post.href !== "string" || !post.href) {
      failed++;
      problems.push({ url: "", title: (post && post.description) || "", kind: "failed", reason: "missing href" });
      continue;
    }
    try {
      // posts/all is only a URL worklist. The SW reads and re-tags the current
      // row inside the same transaction as popup/reader saves and offline replay.
      const attempt = async () => {
        await requireTagGovAuth(expectedAccount);
        const result = await chrome.runtime.sendMessage({ type: "tag_gov_retag_post",
          account: expectedAccount, url: post.href, oldTag, newTag });
        await requireTagGovAuth(expectedAccount);
        if (result?.error === "account_changed") throw Object.assign(new Error("account_changed"), { code: "account_changed" });
        if (!result || typeof result.status !== "string") throw new Error("invalid retag response");
        return result;
      };
      let result = await attempt();
      if (result.status === "rate_limited") {
        setWaitNote();
        await new Promise(rs => setTimeout(rs, TAG_GOV_RETRY_WAIT_MS));
        if (_tagGovCancelRequested) {
          return { total: posts.length, saved, failed, skipped, problems, written, cancelled: true };
        }
        // A retry is a new lookup-to-write transaction, never a replayed URI.
        result = await attempt();
      }
      if (result.status === "saved") { saved++; written++; }
      else if (result.status === "unchanged") { saved++; }
      else if (result.status === "too_large") {
        skipped++;
        problems.push({ url: post.href, title: post.description || post.href, kind: "skipped" });
      } else {
        failed++;
        problems.push({ url: post.href, title: post.description || post.href, kind: "failed", reason: result.httpStatus ? "HTTP " + result.httpStatus : result.error || "unknown" });
      }
    } catch (e) {
      if (e?.code === "account_changed") throw e;
      console.warn("[tag-gov] retag re-save failed:", e?.name, _tagGovSafeErrMsg(e));
      failed++;
      problems.push({ url: post.href, title: post.description || post.href, kind: "failed", reason: e?.name || "network error" });
    }
  }
  if (onProgress) onProgress(posts.length, posts.length);
  return { total: posts.length, saved, failed, skipped, problems, written, aborted: false };
}

// Batches queue up instead of running concurrently: several confirmed merges would
// otherwise interleave their writes into the single shared progress line (observed in
// the field as alternating "1/2 ... 24/92" / "1/2 ... 36/42" from different batches).
// Network calls were already serialized by the pinboardFetch queue; this serializes
// the UI and the ok/fail bookkeeping too.
let _tagGovBatchChain = Promise.resolve();
let _tagGovUnfinishedBatches = 0;
let _tagGovRunAccount = "";
// Number of queued batches to drop after an abort/stop: exactly the batches that
// were waiting at that moment (they would keep hammering an API that just told us
// to stop, and their op lines would overwrite the abort explanation). A NEW batch
// the user confirms during the drain window lands after these and still runs.
let _tagGovDrainCount = 0;
// Set by the Stop button; checked at every per-bookmark/per-op checkpoint. A stopped
// run drains its queue like an aborted one — completed re-saves persist server-side.
let _tagGovCancelRequested = false;

// The single button on the progress card: "Stop" while a run is active, "Dismiss"
// once the queue drains (the sticky card otherwise pins to the viewport forever).
function _tagGovSetProgressBtn(mode, expectedAccount = "") {
  if (expectedAccount && !_tagGovUiOwned(expectedAccount)) return;
  const btn = $id("tag-gov-progress-btn");
  if (!btn) return;
  btn.dataset.mode = mode;
  btn.disabled = false;
  btn.hidden = false;
  btn.textContent = mode === "stop" ? t("tagGovStop") : t("tagGovDismiss");
}

document.addEventListener("click", (ev) => {
  const btn = ev.target instanceof Element && ev.target.closest("#tag-gov-progress-btn");
  if (!btn) return;
  const card = $id("tag-gov-progress");
  const owner = card?.dataset.account || "";
  if (!owner || !_tagGovUiOwned(owner)) return;
  if (btn.dataset.mode === "stop") {
    _tagGovCancelRequested = true;
    btn.disabled = true; // takes effect at the next per-bookmark checkpoint
  } else {
    if (card) card.hidden = true;
    // The attention list is a sibling of the card — dismiss both, or it stays
    // orphaned on screen with no way to clear it.
    _tagGovProblems.length = 0;
    renderTagGovProblems(owner);
    // Dismiss = acknowledged: drop the persisted record so it stops reappearing.
    getTagGovAuth(owner).then((auth) => {
      if (auth) return chrome.storage.local.remove(pbpAccountStorageKey("_tagGovLastRun", owner));
    }).catch((e) => console.warn("[options] tag-gov dismiss clear failed:", e?.name));
  }
});
// Bookmarks that need manual attention, accumulated across the queued batches of one
// run and reset when a fresh run starts (counter at zero).
const _tagGovProblems = [];
const TAG_GOV_PROBLEMS_CAP = 20;
// Every tag involved in a queued/running op (lowercased): used to refuse
// double-queueing the same group (or a sibling group sharing a tag) and to keep
// rebuilt rows visually frozen if the user refreshes mid-run.
const _tagGovActiveTags = new Set();

// Visually freeze a group row whose merge is queued/running: disable its controls
// and append a "Queued" note. Rows rebuilt by renderTagGov re-apply this state from
// _tagGovActiveTags; the drain-time re-render naturally clears it.
function _tagGovMarkRowQueued(row) {
  if (!row || row.classList.contains("tag-gov-row-queued")) return;
  row.classList.add("tag-gov-row-queued");
  row.querySelectorAll("button, input").forEach(el => { el.disabled = true; });
  const note = document.createElement("span");
  note.className = "tag-gov-queued-note";
  note.textContent = t("tagGovQueuedBadge");
  row.appendChild(note);
}

// Run-level totals shown in the done summary, accumulated across the queued batches
// of one run: per-batch numbers alone hid earlier batches' failures — only the last
// batch's summary survived on screen while the problems list was cross-batch.
const _tagGovRunTotals = { ok: 0, fail: 0, skipped: 0 };

// Render the manual-attention list under the progress row: failed re-saves and
// skipped over-budget bookmarks, each linking to pinboard's edit form for that URL.
function renderTagGovProblems(expectedAccount = "") {
  if (expectedAccount && !_tagGovUiOwned(expectedAccount)) return;
  const box = $id("tag-gov-problems");
  if (!box) return;
  box.replaceChildren();
  if (_tagGovProblems.length === 0) { box.classList.add("hidden"); return; }
  box.classList.remove("hidden");
  const title = document.createElement("div");
  title.className = "tag-gov-problems-title";
  title.textContent = t("tagGovProblemsTitle");
  box.appendChild(title);
  for (const pr of _tagGovProblems.slice(0, TAG_GOV_PROBLEMS_CAP)) {
    const row = document.createElement("div");
    row.className = "tag-gov-problem-row";
    const kind = document.createElement("span");
    kind.className = "tag-gov-problem-kind" + (pr.kind === "failed" ? " bad" : "");
    kind.textContent = t(pr.kind === "failed" ? "tagGovProblemFailed" : "tagGovProblemSkipped");
    row.appendChild(kind);
    if (pr.tag) {
      // delete-path row: the tag name, linked to its page so the user can inspect
      // what still carries it before retrying.
      row.appendChild(document.createTextNode(" "));
      if (_tagGovUser) {
        const a = document.createElement("a");
        a.href = "https://pinboard.in/u:" + encodeURIComponent(_tagGovUser) + "/t:" + encodeURIComponent(pr.tag) + "/";
        a.target = "_blank";
        a.rel = "noopener";
        a.textContent = pr.tag;
        row.appendChild(a);
      } else {
        row.appendChild(document.createTextNode(pr.tag));
      }
    } else {
      row.appendChild(document.createTextNode(" " + pr.old + " -> " + pr.new));
      if (pr.url) {
        row.appendChild(document.createTextNode(" · "));
        const a = document.createElement("a");
        a.href = "https://pinboard.in/add?url=" + encodeURIComponent(pr.url);
        a.target = "_blank";
        a.rel = "noopener";
        a.textContent = pr.title || pr.url;
        row.appendChild(a);
      }
    }
    if (pr.reason) row.appendChild(document.createTextNode(" · " + pr.reason));
    box.appendChild(row);
  }
  if (_tagGovProblems.length > TAG_GOV_PROBLEMS_CAP) {
    const more = document.createElement("div");
    more.className = "tag-gov-problem-row";
    more.textContent = "+" + (_tagGovProblems.length - TAG_GOV_PROBLEMS_CAP);
    box.appendChild(more);
  }
}

// Busy dot on the Tags tab button: inactive panels are display:none, so a running
// batch is otherwise invisible from every other settings tab.
function _tagGovSetTabBusy(busy) {
  const btn = document.querySelector('.tab-btn[data-panel="tags"]');
  if (btn) btn.classList.toggle("tab-busy", busy);
}

function _tagGovWithAccountLock(account, work) {
  const locks = typeof navigator !== "undefined" && navigator.locks;
  return locks && typeof locks.request === "function"
    ? locks.request("pbp-tag-gov-" + account, work)
    : Promise.resolve().then(work);
}

// The ignore list has its own lock: it shares no data with the merge batch, and
// the batch holds the account lock for minutes of throttled Pinboard resaves.
// "|" cannot appear in the batch lock's name prefix, so the two never collide.
function _tagGovWithIgnoredLock(account, work) {
  const locks = typeof navigator !== "undefined" && navigator.locks;
  return locks && typeof locks.request === "function"
    ? locks.request("pbp-tag-gov-ignored|" + account, work)
    : Promise.resolve().then(work);
}

async function runTagGovOps(ops, expectedAccount = "") {
  const auth = await getTagGovAuth(expectedAccount);
  if (!auth) return { ok: 0, fail: 0, aborted: true, reason: "account_changed" };
  if (_tagGovUnfinishedBatches > 0 && _tagGovRunAccount !== auth.account) {
    return { ok: 0, fail: 0, aborted: true, reason: "account_changed" };
  }
  if (_tagGovUnfinishedBatches === 0) {
    _tagGovRunAccount = auth.account;
    _tagGovClaimProgress(auth.account);
    _tagGovSetTabBusy(true);
    // fresh run: reset the cross-batch accumulators
    _tagGovProblems.length = 0;
    _tagGovRunTotals.ok = 0;
    _tagGovRunTotals.fail = 0;
    _tagGovRunTotals.skipped = 0;
    _tagGovDrainCount = 0;
    _tagGovCancelRequested = false;
  }
  _tagGovUnfinishedBatches++;
  const run = _tagGovBatchChain.then(() =>
    _tagGovWithAccountLock(auth.account, () => _runTagGovBatch(ops, auth.account)).finally(() => {
      _tagGovUnfinishedBatches--;
      if (_tagGovUnfinishedBatches === 0) {
        _tagGovRunAccount = "";
        _tagGovSetTabBusy(false);
        // Backstop for a batch that threw before reaching the tail: never leave
        // the card stuck on a dead "Stop" button.
        _tagGovSetProgressBtn("dismiss", auth.account);
      }
    })
  );
  _tagGovBatchChain = run.catch(() => { /* swallow-ok: keep tag-gov batch queue tail alive */ });
  return run;
}

// Warn before leaving while batches are running/queued. Completed re-saves persist
// server-side; re-running the same merge after a reload resumes safely (posts/all
// only returns still-untagged bookmarks) — but the rest of the running batch and
// every queued batch would be silently dropped.
window.addEventListener("beforeunload", (e) => {
  if (_tagGovUnfinishedBatches > 0) {
    e.preventDefault();
    e.returnValue = ""; // required by Chrome to show the native confirmation
  }
});

// True only while the drain-time tail re-render runs: renderTagGov must not re-freeze
// rows from _tagGovActiveTags then (the tags are released a few microtasks later), but
// MUST re-freeze them on user-triggered re-renders (ignore/refresh/AI) mid-run.
let _tagGovIsTailRender = false;

async function _tagGovTailRefresh(expectedAccount) {
  _tagGovSetProgressBtn("dismiss", expectedAccount);
  // Persist the run outcome: the summary and attention list were DOM-only and
  // vanished if the page closed before the user came back to look at them.
  try {
    const lastRunKey = pbpAccountStorageKey("_tagGovLastRun", expectedAccount);
    await chrome.storage.local.set({ [lastRunKey]: {
      account: expectedAccount,
      ts: Date.now(),
      ok: _tagGovRunTotals.ok,
      fail: _tagGovRunTotals.fail,
      skipped: _tagGovRunTotals.skipped,
      problems: _tagGovProblems.slice(0, TAG_GOV_PROBLEMS_CAP)
    } });
  } catch (e) { console.warn("[options] tag-gov last-run persist failed:", e?.name); }
  if (!(await getTagGovAuth(expectedAccount))) return;
  const fresh = await loadTagCounts(true, expectedAccount);
  if (!(await getTagGovAuth(expectedAccount))) return;
  if (fresh) updateTagGovOverview(fresh);
  _tagGovIsTailRender = true;
  try {
    await renderTagGov();
    await renderLowCountTags();
  } finally {
    _tagGovIsTailRender = false;
  }
}

async function _runTagGovBatch(ops, expectedAccount) {
  if (_tagGovDrainCount > 0) {
    // Queued behind an aborted/stopped batch: drop without touching the progress
    // line (it shows the abort explanation), but still refresh the panel at drain.
    _tagGovDrainCount--;
    // The stopped run is fully drained — a new batch confirmed during the drain
    // window must NOT inherit the stale cancel flag (it would die at its first
    // checkpoint with zero ops executed, shown as "Stopped" the user never asked for).
    if (_tagGovDrainCount === 0) _tagGovCancelRequested = false;
    if (_tagGovUnfinishedBatches === 1) await _tagGovTailRefresh(expectedAccount);
    return { ok: 0, fail: 0, aborted: true };
  }
  if (!ops || ops.length === 0) return { ok: 0, fail: 0, aborted: false };
  _tagGovClaimProgress(expectedAccount);
  _tagGovSetProgress(0, expectedAccount);
  const runAuth = await getTagGovAuth(expectedAccount);
  if (!runAuth) {
    const pt = $id("tag-gov-progress-text");
    const pg = $id("tag-gov-progress");
    if (_tagGovUiOwned(expectedAccount) && pg) pg.hidden = false;
    if (_tagGovUiOwned(expectedAccount) && pt) pt.textContent = t("pinboardErrorAuth");
    _tagGovSetProgressBtn("dismiss", expectedAccount);
    // Account changes cancel the captured plan; they are not operation failures.
    if (_tagGovUnfinishedBatches === 1) await _tagGovTailRefresh(expectedAccount);
    return { ok: 0, fail: 0, aborted: true, reason: "account_changed" };
  }

  const progress = $id("tag-gov-progress");
  const ptext = $id("tag-gov-progress-text");
  // Visibility from any scroll position is handled by CSS — #tag-gov-progress is
  // position:sticky at the viewport bottom, so no scroll jump is needed here.
  if (_tagGovUiOwned(expectedAccount) && progress) progress.hidden = false;

  _tagGovSetProgressBtn("stop", expectedAccount);

  let ok = 0, fail = 0, aborted = false, cancelled = false, skippedTotal = 0;
  const enc = encodeURIComponent;

  for (let i = 0; i < ops.length; i++) {
    if (_tagGovCancelRequested) {
      cancelled = true;
      break;
    }
    try { await requireTagGovAuth(expectedAccount); }
    catch (_) { /* swallow-ok: account changed or logged out mid-run stops batch cleanly */ aborted = true; break; }
    const op = ops[i];
    // Bar = completed ops + fractional progress inside the current op. The old
    // (i + 1) / ops.length formula filled the bar at the START of each op — a
    // single-op batch showed 100% from the first second while 30 bookmarks were
    // still being re-saved.
    _tagGovSetProgress((i / ops.length) * 100, expectedAccount);
    const opLine =
      t("tagGovOpLabel", String(i + 1), String(ops.length)) + " " +
      "<span class=\"status-ic ok\">" + PBP_ICONS.check + "</span>" + ok + " " +
      "<span class=\"status-ic bad\">" + PBP_ICONS.cross + "</span>" + fail;
    const queueSuffix = () => {
      const waiting = _tagGovUnfinishedBatches - 1; // batches queued behind this one
      return waiting > 0 ? " · " + t("tagGovQueuedBatches", String(waiting)) : "";
    };
    if (_tagGovUiOwned(expectedAccount) && ptext) ptext.innerHTML = opLine + queueSuffix();

    if (op.op === "rename") {
      // tags/rename is broken server-side -- re-tag each bookmark instead (see helper above).
      try {
        const res = await retagBookmarksViaResave(expectedAccount, op.old, op.new, (done, total) => {
          if (total <= 0) return;
          _tagGovSetProgress(((i + done / total) / ops.length) * 100, expectedAccount);
          if (_tagGovUiOwned(expectedAccount) && ptext) {
            // Live ETA from the REAL bookmark total — the confirm-time estimate came
            // from possibly-stale cached counts. Upcoming ops add one posts/all each.
            const remainSec = (total - done) * 6.4 + (ops.length - i - 1) * 3.2;
            const eta = remainSec >= 3 ? " · " + t("tagGovTimeLeft", formatTagGovEst(remainSec)) : "";
            ptext.innerHTML = opLine + " " + t("tagGovRetagProgress", String(done), String(total)) + eta + queueSuffix();
          }
        });
        // Collect partial results BEFORE the abort check — an aborted op returns the
        // failed/skipped rows it accumulated, exactly what the user needs to see then.
        skippedTotal += res.skipped;
        for (const pr of (res.problems || [])) {
          _tagGovProblems.push({ ...pr, old: op.old, new: op.new });
        }
        if (res.cancelled) {
          cancelled = true;
          break;
        }
        if (res.aborted) {
          aborted = true;
          break;
        }
        // Skipped bookmarks don't fail the task — they are listed for manual editing.
        if (res.failed === 0 && op.expectMatch && !(res.written > 0) && res.skipped === 0) {
          // Entity repair: nothing was re-saved, so the posts/all?tag=<literal> guess
          // (verified live 2026-11-04, see tag-gov.js) did not hold for this tag. Say so.
          fail++;
          _tagGovProblems.push({ url: "", title: "", kind: "failed", reason: t("tagGovEntityNoMatch"), old: op.old, new: op.new });
        } else if (res.failed === 0) {
          ok++;
        } else {
          fail++;
        }
      } catch (e) {
        if (e?.code === "account_changed") { aborted = true; break; }
        console.warn("[tag-gov] op failed:", op?.op, e?.name, _tagGovSafeErrMsg(e));
        fail++;
      }
      continue;
    }

    if (op.op !== "delete") {
      fail++;
      continue;
    }
    try {
      let auth = await requireTagGovAuth(expectedAccount);
      let opUrl = `https://api.pinboard.in/v1/tags/delete?tag=${enc(op.tag)}&auth_token=${enc(auth.token)}&format=json`;
      let resp = await pinboardFetch(opUrl);
      if (resp.status === 429) {
        if (_tagGovUiOwned(expectedAccount) && ptext) ptext.textContent = t("tagGovRateLimitWait");
        await new Promise(r => setTimeout(r, TAG_GOV_RETRY_WAIT_MS));
        if (_tagGovCancelRequested) {
          cancelled = true;
          break;
        }
        auth = await requireTagGovAuth(expectedAccount);
        opUrl = `https://api.pinboard.in/v1/tags/delete?tag=${enc(op.tag)}&auth_token=${enc(auth.token)}&format=json`;
        resp = await pinboardFetch(opUrl);
        if (resp.status === 429) {
          aborted = true;
          break;
        }
      }
      await requireTagGovAuth(expectedAccount);
      if (!resp.ok) {
        fail++;
        _tagGovProblems.push({ kind: "failed", tag: op.tag, reason: "HTTP " + resp.status });
        continue;
      }
      const data = await resp.json();
      if (data.result === "done") {
        ok++;
      } else {
        fail++;
        _tagGovProblems.push({ kind: "failed", tag: op.tag, reason: String(data.result || "unknown") });
      }
    } catch (e) {
      if (e?.code === "account_changed") { aborted = true; break; }
      console.warn("[tag-gov] op failed:", op?.op, e?.name, _tagGovSafeErrMsg(e));
      fail++;
      _tagGovProblems.push({ kind: "failed", tag: op.tag, reason: e?.name || "network error" });
    }
  }

  if (!aborted && !cancelled) _tagGovSetProgress(100, expectedAccount);
  const cancelledBehind = (aborted || cancelled) ? _tagGovUnfinishedBatches - 1 : 0;
  if (aborted || cancelled) {
    _tagGovDrainCount = cancelledBehind;
    // Solo stop (nothing queued behind): release the cancel flag right away so a
    // batch confirmed during this batch's tail refresh runs normally.
    if (cancelledBehind === 0) _tagGovCancelRequested = false;
  }

  _tagGovRunTotals.ok += ok;
  _tagGovRunTotals.fail += fail;
  _tagGovRunTotals.skipped += skippedTotal;

  if (_tagGovUiOwned(expectedAccount) && ptext) {
    const behindNote = cancelledBehind > 0 ? " · " + t("tagGovQueuedCancelled", String(cancelledBehind)) : "";
    ptext.textContent = cancelled
      ? t("tagGovStopped") + behindNote
      : aborted
        ? t("tagGovAborted429") + behindNote
        : t("tagGovDoneSummary", String(_tagGovRunTotals.ok), String(_tagGovRunTotals.fail))
          + (_tagGovRunTotals.skipped > 0 ? " · " + t("tagGovSkippedSummary", String(_tagGovRunTotals.skipped)) : "");
    // The manual-attention list renders below the (viewport-pinned) progress row, at
    // the bottom of the panel — out of sight when scrolled up. Link to it explicitly.
    if (_tagGovProblems.length > 0) {
      ptext.appendChild(document.createTextNode(" · "));
      const seeBelow = document.createElement("a");
      seeBelow.href = "#";
      seeBelow.textContent = t("tagGovProblemsSeeBelow");
      seeBelow.addEventListener("click", (ev) => {
        ev.preventDefault();
        // block:"center" keeps the list clear of the sticky progress card at the bottom
        pbpScrollIntoView($id("tag-gov-problems"), { block: "center", behavior: "smooth" });
      });
      ptext.appendChild(seeBelow);
    }
  }
  renderTagGovProblems(expectedAccount);

  // Refresh detection/UI only when this is the last batch in the queue: a mid-queue
  // renderTagGov() rebuilt the group rows under the user (resetting a canonical radio
  // they had just changed — risking a merge in the wrong direction) and burned one
  // forced tags/get per batch. The old pre-purge of cached_user_tags was redundant —
  // loadTagCounts(true) bypasses and rewrites the cache itself — and cleared popup
  // autocomplete's cache whenever the refetch failed.
  if (_tagGovUnfinishedBatches === 1) await _tagGovTailRefresh(expectedAccount);

  return { ok, fail, aborted, cancelled };
}

async function loadTagCounts(forceFresh = false, expectedAccount = "") {
  try {
    const startAuth = await getTagGovAuth(expectedAccount);
    if (!startAuth) return null;
    if (!forceFresh) {
      const cached = await chrome.storage.local.get({ cached_user_tags: null });
      const entry = _tagGovOwned(cached.cached_user_tags, startAuth.account);
      if (entry) {
        const { counts: rawCounts, timestamp } = entry;
        if (Date.now() - timestamp < TAG_CACHE_TTL) {
          const counts = pbpTagGovNormalizeCounts(rawCounts);
          if (!(await getTagGovAuth(startAuth.account))) return null;
          if (counts) return counts;
        }
      }
    }
    let auth = startAuth;
    const url = (token) => `https://api.pinboard.in/v1/tags/get?auth_token=${encodeURIComponent(token)}&format=json`;
    // tags/get on a slow pinboard day exceeds the default 15s timeout (seen in the
    // field: AbortError and Failed-to-fetch back-to-back) — allow 30s and retry once
    // through the queue before declaring failure to the panel.
    let resp;
    try {
      resp = await pinboardFetch(url(auth.token), { timeoutMs: 30000 });
    } catch (e) {
      console.warn("[tag-gov] tags/get failed, retrying once:", e?.name, _tagGovSafeErrMsg(e));
      auth = await requireTagGovAuth(startAuth.account);
      resp = await pinboardFetch(url(auth.token), { timeoutMs: 30000 });
    }
    if (!resp || !resp.ok) return null;
    const counts = pbpTagGovNormalizeCounts(await resp.json());
    if (!counts) return null;
    if (!(await getTagGovAuth(startAuth.account))) return null;
    await chrome.storage.local.set({
      cached_user_tags: { account: startAuth.account, counts, timestamp: Date.now() }
    });
    return counts;
  } catch (e) {
    // Expected failure mode (slow/unreachable API) and already surfaced in the UI —
    // warn, not error: unpacked extensions list console.error on chrome://extensions,
    // which should stay reserved for real defects.
    if (e?.code !== "account_changed") console.warn("[tag-gov] loadTagCounts failed:", e?.name, _tagGovSafeErrMsg(e));
    return null;
  }
}

async function renderTagGov() {
  const container = $id("tag-gov-groups");
  if (!container) return;
  const auth = await getTagGovAuth();
  if (!auth) { pbpSetTagGovIgnoredCount(0); pbpSetTagGovHasData(false); container.replaceChildren(); return; }
  // Focus inside the list when the render starts (a keyboard Ignore click): the
  // swap below removes that button, so remember which row it was in.
  const focusRowIndex = _tagGovFocusRowIndex(container);

  // Do NOT empty the container before the awaits below: a paint during the async gap
  // collapses the panel height, Chrome clamps the scroll offset, and the page visibly
  // jumps to the top. Build the new content first, then swap atomically at the end.
  const ignoredKey = pbpAccountStorageKey("_tagGovIgnored", auth.account);
  const aiKey = pbpAccountStorageKey("_tagGovAiGroups", auth.account);
  const stored = await chrome.storage.local.get(["cached_user_tags", ignoredKey, aiKey]);
  if (!(await getTagGovAuth(auth.account))) return;
  const tagCounts = _tagGovOwned(stored.cached_user_tags, auth.account)?.counts;

  if (!tagCounts) {
    // Nothing loaded is not "no similar groups": the overview line says why.
    pbpSetTagGovIgnoredCount(0);
    pbpSetTagGovHasData(false);
    container.replaceChildren();
    return;
  }
  pbpSetTagGovHasData(true);

  const ignoredList = _tagGovOwned(stored[ignoredKey], auth.account)?.ids || [];
  pbpSetTagGovIgnoredCount(ignoredList.length);
  // AI groups are a stored snapshot and never expire on their own. After a merge the
  // heuristic groups self-heal (rebuilt from fresh counts) but stale AI groups would
  // keep showing vanished members — worse, an AI group whose canonical was itself
  // just merged away would re-create that tag if merged. Filter members against the
  // live counts, refresh their counts, and drop groups left with fewer than 2 members.
  const aiGroups = ((_tagGovOwned(stored[aiKey], auth.account)?.groups) || [])
    .map(g => ({
      ...g,
      members: (g.members || [])
        .filter(m => m && Object.prototype.hasOwnProperty.call(tagCounts, m.tag))
        .map(m => ({ ...m, count: tagCounts[m.tag] }))
    }))
    .filter(g => g.members.length >= 2
      && g.members.some(m => m.tag === g.suggestedCanonical));

  let allGroups = pbpTagGovFindGroups(tagCounts);
  allGroups = allGroups.concat(aiGroups);
  // Heuristic and AI detection share the same id scheme (sorted members joined) and
  // the AI prompt is steered toward the same plural/separator/typo shapes — without
  // dedupe a duplicated group rendered twice with IDENTICAL radio name="group-<id>",
  // so the two rows fought over one radio group and a canonical chosen in one row
  // silently uncheck-ed the other. Keep the first occurrence (heuristic wins).
  const seenGroupIds = new Set();
  allGroups = allGroups.filter(g => !seenGroupIds.has(g.id) && seenGroupIds.add(g.id));
  allGroups = allGroups.filter(g => !ignoredList.includes(g.id));

  if (!allGroups.length) {
    const empty = document.createElement("div");
    empty.className = "fg";
    empty.textContent = t("tagGovNoGroups");
    container.replaceChildren(empty);
    _tagGovRestoreFocus(container, focusRowIndex);
    return;
  }

  const frag = document.createDocumentFragment();
  for (const group of allGroups) {
    const row = pbpBuildTagGovGroupRow(group, {
      onMerge: (canonical, mergeBtn) => {
        if (typeof confirmMergeGroup === "function") confirmMergeGroup(group, canonical, mergeBtn, auth.account);
      },
      onIgnore: async () => {
        await _tagGovIgnoreGroup(auth.account, group.id);
        if (await getTagGovAuth(auth.account)) await renderTagGov();
      },
    });
    frag.appendChild(row);

    // Re-freeze rows whose tags belong to a queued/RUNNING op — a user-triggered
    // re-render (ignore/refresh/AI) mid-run must restore the frozen state even with
    // a single batch running (the old counter>1 test dropped it, leaving a clickable
    // row whose confirm then no-oped silently on the active-tags guard). The one
    // exception is the drain-time tail render, where the active tags are released a
    // few microtasks later and marking would freeze the just-finished group's row.
    if (!_tagGovIsTailRender
        && _tagGovUnfinishedBatches > 0
        && group.members.some(m => m && m.tag && _tagGovActiveTags.has(m.tag.toLowerCase()))) {
      _tagGovMarkRowQueued(row);
    }
  }
  container.replaceChildren(frag);
  _tagGovRestoreFocus(container, focusRowIndex);
}

function _tagGovFocusRowIndex(container) {
  const active = document.activeElement;
  if (!active || !container.contains(active)) return -1;
  const row = Array.from(container.children).find(el => el.contains(active));
  return row ? Array.from(container.children).indexOf(row) : -1;
}

// Put focus back in the list after a rebuild that removed the focused control.
// Only when focus fell out to <body>, so the tail render after a merge never
// steals it from wherever the user has moved on to.
function _tagGovRestoreFocus(container, index) {
  if (index < 0) return;
  const active = document.activeElement;
  if (active && active !== document.body && document.contains(active)) return;
  const rows = Array.from(container.children);
  // Same position first, then the rows before it, then the ones after. Frozen
  // (batch-queued) rows have every control disabled and cannot take focus.
  const start = Math.min(index, rows.length - 1);
  const order = [];
  for (let i = start; i >= 0; i--) order.push(i);
  for (let i = start + 1; i < rows.length; i++) order.push(i);
  let target = null;
  for (const i of order) {
    target = rows[i].querySelector('input[type="radio"]:checked:not(:disabled)')
      || rows[i].querySelector("button:not(:disabled)");
    if (target) break;
  }
  const fallback = $id("tag-gov-refresh");
  const el = target || (fallback && !fallback.disabled ? fallback : null);
  if (el) el.focus({ preventScroll: true });
}

async function renderLowCountTags() {
  const listContainer = $id("tag-gov-lowcount-list");
  if (!listContainer) return;
  const auth = await getTagGovAuth();
  if (!auth) {
    listContainer.replaceChildren();
    pbpSyncTagGovDeleteBtnState();
    const badge = $id("tag-gov-lowcount-count");
    if (badge) badge.textContent = "";
    return;
  }

  // Same scroll-jump guard as renderTagGov: never leave the container empty across
  // an await — build first, swap atomically.
  const cached = await chrome.storage.local.get({ cached_user_tags: null });
  if (!(await getTagGovAuth(auth.account))) return;
  const counts = _tagGovOwned(cached.cached_user_tags, auth.account)?.counts;
  if (!counts) {
    listContainer.replaceChildren();
    pbpSyncTagGovDeleteBtnState();
    const badge = $id("tag-gov-lowcount-count");
    if (badge) badge.textContent = "";
    return;
  }

  const lowCount = pbpTagGovLowCountTags(counts, 1);
  if (!lowCount.length) {
    const empty = document.createElement("div");
    empty.textContent = t("tagGovNoLowCount");
    listContainer.replaceChildren(empty);
    pbpSyncTagGovDeleteBtnState();
    const badge = $id("tag-gov-lowcount-count");
    if (badge) badge.textContent = "0";
    return;
  }

  // Reuses .tag-gov-chipset (the similar-tag groups' member-chip row): same
  // wrapping flex flow, no new wrapper class needed for one more list of chips.
  const flow = document.createElement("div");
  flow.className = "tag-gov-chipset";
  // A plain checkbox set (any number may be checked), not a radiogroup (the
  // group-row chips above pick ONE canonical tag) -- role="group" with the
  // disclosure's own title span as its accessible name (id set in
  // options.html), so a screen reader announces what these checkboxes belong
  // to without a second, redundant label.
  flow.setAttribute("role", "group");
  flow.setAttribute("aria-labelledby", "tag-gov-lowcount-title");
  const boxes = [];
  let lastIdx = null;            // anchor = last individually-clicked box; resets each render
  lowCount.forEach((item, i) => {
    // No count on these chips: every tag in this list has 0 or 1 use, which the
    // section title already says.
    const chip = pbpBuildTagGovChip({ type: "checkbox", value: item.tag, className: "tag-gov-lowcount-checkbox" });
    const checkbox = chip.querySelector("input");
    checkbox.dataset.account = auth.account;
    checkbox.addEventListener("click", (e) => {
      // The browser already toggled this checkbox before the click handler runs,
      // so checkbox.checked is the new state and the range follows it. The anchor
      // moves only on a plain click; shift-clicks extend from the same anchor
      // (native checkbox-list range semantics).
      if (e.shiftKey && lastIdx !== null) {
        pbpTagGovApplyShiftRange(boxes, lastIdx, i);
      } else {
        lastIdx = i;
      }
      // Covers the shift-range branch too: it assigns .checked directly and
      // fires no 'change'.
      pbpSyncTagGovDeleteBtnState();
    });
    boxes.push(checkbox);
    flow.appendChild(chip);
  });
  listContainer.replaceChildren(flow);
  pbpSyncTagGovDeleteBtnState();

  const lowCountBadge = $id("tag-gov-lowcount-count");
  if (lowCountBadge) lowCountBadge.textContent = String(lowCount.length);

  const selectAll = $id("tag-gov-select-all");
  if (selectAll) {
    // No explicit reset here: every chip built above starts unchecked, and the
    // pbpSyncTagGovDeleteBtnState() call a few lines up already derived
    // Select-all's checked state from those (all-unchecked) boxes.
    selectAll.onchange = () => {
      listContainer.querySelectorAll(".tag-gov-lowcount-checkbox")
        .forEach(cb => { cb.checked = selectAll.checked; });
      pbpSyncTagGovDeleteBtnState();
    };
  }
}

// ---- Leftover entity-code tags (repair) ----
// Finds tags that contain literal `&quot;` / `&amp;` / `&lt;` / `&gt;` / `&#39;`
// (left behind by pre-04690fc3 write-backs of entity-escaped read-backs; the
// detection and decoding live in tag-gov.js), previews corrupted -> repaired with
// the bookmark count, and re-saves only the ticked rows' bookmarks through the same
// rename machinery as a merge (retagBookmarksViaResave via runTagGovOps). Tags are
// never deleted: the corrupted name disappears once its last bookmark is re-saved.
//
// Verified live 2026-11-04 (run 2743a0db): tags/get listed the broken tags,
// posts/all?tag=<literal> matched them, and the repair saved clean tags without
// touching other fields. Verified live 2026-11-05 (run a96bbc): multi-level
// entities (`&amp;quot;`) and a repaired name colliding with an existing clean
// tag (merge). Still UNVERIFIED live: cancelling midway. If posts/all?tag= ever stops matching, the op re-saves
// nothing, which runTagGovBatch reports as a failed row (op.expectMatch +
// res.written === 0), never as success.
let _tagGovEntityItems = [];

function _tagGovEntityStatus(text, bad = false) {
  const el = $id("tag-gov-entity-status");
  if (!el) return;
  if (bad) setStatusIcon(el, false, text);
  else { el.classList.remove("ok", "bad"); el.textContent = text; }
}

function pbpSyncTagGovEntityBtnState() {
  const boxes = [...document.querySelectorAll(".tag-gov-entity-checkbox")];
  const n = boxes.filter((cb) => cb.checked).length;
  const btn = $id("tag-gov-entity-repair");
  if (btn) btn.disabled = n === 0;
  if (boxes.length) _tagGovEntityStatus(t("tagGovSelectedCount", String(n)));
}

// Account change: drop the previous account's scan results, count and status.
function pbpResetTagGovEntitySection() {
  _tagGovEntityItems = [];
  $id("tag-gov-entity-list")?.replaceChildren();
  const badge = $id("tag-gov-entity-count");
  if (badge) badge.textContent = "";
  _tagGovEntityStatus("");
  const btn = $id("tag-gov-entity-repair");
  if (btn) btn.disabled = true;
}

function renderTagGovEntityList(items, account) {
  _tagGovEntityItems = items;
  const list = $id("tag-gov-entity-list");
  const badge = $id("tag-gov-entity-count");
  if (badge) badge.textContent = items.length ? String(items.length) : "0";
  if (!list) return;
  if (!items.length) {
    const empty = document.createElement("div");
    empty.textContent = t("tagGovEntityNone");
    list.replaceChildren(empty);
    _tagGovEntityStatus("");
    pbpSyncTagGovEntityBtnState();
    return;
  }
  const flow = document.createElement("div");
  flow.className = "tag-gov-chipset";
  flow.setAttribute("role", "group");
  flow.setAttribute("aria-labelledby", "tag-gov-entity-title");
  for (const item of items) {
    const label = item.tag + " → " + item.repaired + (item.mergeInto ? " (" + t("tagGovEntityMergeNote") + ")" : "");
    const chip = pbpBuildTagGovChip({
      type: "checkbox", value: item.tag, label, count: item.count, checked: true,
      className: "tag-gov-entity-checkbox"
    });
    const box = chip.querySelector("input");
    box.dataset.account = account;
    box.addEventListener("change", pbpSyncTagGovEntityBtnState);
    flow.appendChild(chip);
  }
  list.replaceChildren(flow);
  pbpSyncTagGovEntityBtnState();
}

async function scanTagGovEntities() {
  const startAuth = await getTagGovAuth();
  if (!startAuth) return null;
  const btn = $id("tag-gov-entity-scan");
  if (btn) btn.disabled = true;
  try {
    // Fresh tags/get, not the 5-minute cache: a repair preview built from stale
    // counts would estimate and list the wrong things.
    const counts = await loadTagCounts(true, startAuth.account);
    if (!(await getTagGovAuth(startAuth.account))) return null;
    if (!counts) { _tagGovEntityStatus(t("tagGovEntityScanFailed"), true); return null; }
    const items = pbpTagGovFindEntityTags(counts);
    renderTagGovEntityList(items, startAuth.account);
    return items;
  } finally {
    if (btn) btn.disabled = false;
  }
}

// Reserve-before-await, snapshot, then the shared batch runner, exactly the shape
// of the merge's onConfirm. Returns the runTagGovOps result, or null when nothing ran.
async function runTagGovEntityRepair(items, expectedAccount) {
  const plan = pbpTagGovBuildEntityPlan(items);
  if (!plan.length) return null;
  if (!(await getTagGovAuth(expectedAccount))) return null;
  const planTags = [];
  for (const op of plan) planTags.push(op.old.toLowerCase(), op.new.toLowerCase());
  if (planTags.some((tg) => _tagGovActiveTags.has(tg))) return null;
  planTags.forEach((tg) => _tagGovActiveTags.add(tg)); // reserve BEFORE await
  try {
    if (!(await ensureTagSnapshot(expectedAccount))) return null;
    return await runTagGovOps(plan, expectedAccount);
  } finally {
    planTags.forEach((tg) => _tagGovActiveTags.delete(tg));
  }
}

function initTagGovEntityRepair() {
  $id("tag-gov-entity-scan")?.addEventListener("click", () => { scanTagGovEntities(); });
  const repairBtn = $id("tag-gov-entity-repair");
  repairBtn?.addEventListener("click", () => {
    const boxes = [...document.querySelectorAll(".tag-gov-entity-checkbox:checked")];
    const accounts = new Set(boxes.map((el) => el.dataset.account).filter(Boolean));
    if (accounts.size !== 1 || !boxes.length) return;
    const expectedAccount = accounts.values().next().value;
    const picked = new Set(boxes.map((el) => el.value));
    const items = _tagGovEntityItems.filter((it) => picked.has(it.tag));
    if (!items.length) return;
    const bookmarkCount = items.reduce((sum, it) => sum + it.count, 0);
    // Same arithmetic as the merge: one posts/all per tag + posts/get and posts/add per
    // bookmark, each spaced 3.1 s by the rate-limit queue.
    const estStr = formatTagGovEst(Math.ceil((items.length + bookmarkCount * 2) * 3.2));
    const shown = items.slice(0, 10).map((it) => it.tag + " -> " + it.repaired).join(" | ")
      + (items.length > 10 ? " | " + t("tagGovMoreCount", String(items.length - 10)) : "");
    showConfirmPopover(repairBtn, {
      msg: t("tagGovEntityConfirm", String(items.length)),
      detail: [shown, t("tagGovMergeEstimate", estStr)].filter(Boolean).join("\n"),
      yesText: t("tagGovEntityRepair"),
      noText: t("cancel"),
      onConfirm: async () => {
        repairBtn.disabled = true;
        const res = await runTagGovEntityRepair(items, expectedAccount);
        if (!(await getTagGovAuth(expectedAccount))) {
          // Signed out or switched account mid-run: never leave the button
          // disabled for good, and say why via the section's shared explanation.
          pbpSyncTagGovEntityBtnState();
          _tagGovShowLoadFailed("no-token", await pbpTagGovStoredService());
          return;
        }
        if (res && !res.aborted && !res.cancelled && !res.fail) {
          // tags/get may lag behind the writes, so a rescan right now could list
          // the old names again; ask for a later scan instead of repainting.
          _tagGovEntityItems = [];
          $id("tag-gov-entity-list")?.replaceChildren();
          const badge = $id("tag-gov-entity-count");
          if (badge) badge.textContent = "";
          pbpSyncTagGovEntityBtnState();
          _tagGovEntityStatus(t("tagGovEntityDone"));
        } else if (res && !res.aborted && !res.cancelled) {
          // Some rows failed: keep exactly those listed (problems carry the
          // stored tag as `old`) so they can be retried or re-scanned.
          const failedTags = new Set(_tagGovProblems.map((p) => p.old));
          let rest = items.filter((it) => failedTags.has(it.tag));
          if (!rest.length) rest = items;
          renderTagGovEntityList(rest, expectedAccount);
          _tagGovEntityStatus(t("tagGovEntityPartial"), true);
        } else {
          pbpSyncTagGovEntityBtnState();
        }
      }
    });
  });
}

// ---- Wayback Log Viewer ----
// Map a raw wayback outcome detail to an i18n explanation key, or null for unknown.
function waybackErrorKey(detail) {
  const d = String(detail || "").toLowerCase();
  if (!d) return null;
  if (d.includes("401") || d.includes("unauthorized")) return "archiveErrAuth";
  if (d.includes("failed to fetch") || d.includes("network")) return "archiveErrNetwork";
  if (d.includes("too-many-daily-captures")) return "archiveErrDailyLimit";
  if (d.includes("blocked")) return "archiveErrBlocked";
  if (d.includes("no-access") || d.includes("403")) return "archiveErrNoAccess";
  if (d.includes("not-found") || d.includes("404")) return "archiveErrNotFound";
  if (/http-5\d\d/.test(d) || d.includes("internal-server-error") || d.includes("service-unavailable") || d.includes("gateway") || d.includes("celery") || d.includes("job-failed") || d.includes("no-browsers")) return "archiveErrServer";
  return null;
}

// Render and Clear must use the same bookmark account or Clear could
// remove rows the list never showed. An empty string selects anonymous
// saves. A failed settings read returns null and must abort deletion.
async function pbpWaybackLogAccount() {
  try {
    return (await pbpReadBookmarkConnection()).account;
  } catch (e) {
    // Never token/account text -- only the platform error's shape.
    console.warn("[wayback] owner read failed:", e && e.name, e && e.message);
    return null;
  }
}

// Rows belonging to `account`, using the exact predicate renderWaybackLog
// filters with. Strict `===` on purpose: `(entry.account || "") === account`
// would make a signed-out clear ("" account) also match the legacy rows that
// carry no account field at all.
function pbpWaybackLogOwnedBy(entry, account) {
  return !!entry && typeof entry === "object" && entry.account === account;
}

// Runs concurrently (Clear, the retry timer, and the account-change listener
// below can all be in flight at once) and every run appends into the same
// container across two awaits. Without a generation stamp the run that STARTED
// first could append last -- painting the previous account's rows on top of the
// new account's freshly cleared list, which is exactly the leak the owner gate
// exists to prevent. Newest run wins; older ones bail before they append.
let _waybackLogRenderGen = 0;

async function renderWaybackLog() {
  const gen = ++_waybackLogRenderGen;
  const container = $id("wayback-log");
  if (!container) return;

  container.replaceChildren();

  // Archive rows contain page URLs. Use the active bookmark connection
  // to filter them. Legacy rows with no account field stay hidden even
  // when viewing anonymous saves.
  // null (the read itself failed) is UNKNOWN, never signed-out: folding it into
  // "" would hand the anonymous rows -- background.js logs archive_url saves
  // with account "" when no token is set -- to whoever hits a transient storage
  // error. Fail closed: no rows, no Clear, and no empty-state claim either.
  const account = await pbpWaybackLogAccount();

  let log = [];
  if (account !== null) {
    try {
      const data = await chrome.storage.local.get({ _waybackLog: [] });
      log = Array.isArray(data._waybackLog) ? data._waybackLog : [];
    } catch (e) {
      console.warn("[wayback] log read failed:", e && e.name, e && e.message);
      log = [];
    }
    log = log.filter(entry => pbpWaybackLogOwnedBy(entry, account));
  }

  // Both awaits are behind us; a newer run has already re-cleared the container
  // and owns the paint from here on.
  if (gen !== _waybackLogRenderGen) return;

  // Show the Clear button only when there's something to clear
  const clearBtn = $id("wayback-log-clear");
  if (clearBtn) clearBtn.hidden = !log.length;

  // Unknown owner: leave the panel blank rather than assert "no requests yet",
  // which would be a claim about a log we could not scope. Storage reads fail
  // transiently, and every other entry point (reopening Settings, the retry
  // timer, the account-change listener below) renders again from scratch.
  if (account === null) return;

  if (!log.length) {
    const empty = document.createElement("div");
    empty.className = "wayback-log-empty";
    empty.textContent = t("archiveLogEmpty");
    container.appendChild(empty);
    return;
  }

  const reversed = [...log].reverse();

  function buildRow(entry) {
    const row = document.createElement("div");
    row.className = "wayback-log-row";

    const urlEl = document.createElement("a");
    urlEl.className = "wayback-log-url";
    let urlText = "";
    try { urlText = entry.url || ""; } catch (_) { /* swallow-ok: malformed wayback log entry */ urlText = ""; }
    urlEl.title = urlText;
    if (urlText) {
      urlEl.href = "https://web.archive.org/web/*/" + urlText;
      urlEl.target = "_blank";
      urlEl.rel = "noopener";
    }
    const urlTextSpan = document.createElement("span");
    urlTextSpan.className = "wayback-log-url-text";
    urlTextSpan.textContent = urlText;
    urlEl.appendChild(urlTextSpan);
    // Shared external-link mark (class added for the 10px .ext-icon sizing);
    // static PBP_ICONS constant, never page content.
    urlEl.insertAdjacentHTML("beforeend", PBP_ICONS.extOpen.replace('<svg ', '<svg class="ext-icon" '));

    const timeEl = document.createElement("span");
    timeEl.className = "wayback-log-time";
    timeEl.textContent = _waybackRelTime(entry.ts);

    const outcomeEl = document.createElement("span");
    outcomeEl.className = "wayback-log-outcome";
    const outcome = (typeof entry.outcome === "string") ? entry.outcome : "";
    let outcomeText;
    let showRetry = false;
    let showPermissionHelp = false;
    if (outcome === "requested") {
      outcomeText = t("archiveOutcomeRequested");
    } else if (outcome.startsWith("job:")) {
      outcomeText = t("archiveOutcomeRequested");
      outcomeEl.title = outcome;
    } else if (outcome === "skipped") {
      outcomeText = t("archiveOutcomeSkipped");
    } else if (outcome === "skippedPrivate") {
      outcomeText = t("archiveOutcomeSkippedPrivate");
    } else if (outcome === "permDenied") {
      outcomeText = t("archiveOutcomePermMissing");
      showPermissionHelp = true;
    } else if (outcome === "rate-limited") {
      outcomeText = t("archiveOutcomeRateLimited");
      outcomeEl.title = t("archiveErrRateLimited");
      showRetry = true;
    } else if (outcome === "timeout") {
      outcomeText = t("archiveOutcomeTimeout");
      outcomeEl.title = t("archiveErrTimeoutHint");
      showRetry = true;
    } else if (outcome.startsWith("error")) {
      const detail = outcome.startsWith("error:") ? outcome.slice(6) : "";
      const errKey = waybackErrorKey(detail);
      outcomeText = errKey
        ? t("archiveOutcomeError") + " · " + t(errKey)
        : (detail ? t("archiveOutcomeError") + " · " + detail.slice(0, 48) : t("archiveOutcomeError"));
      outcomeEl.title = outcome;
      showRetry = true;
    } else {
      outcomeText = outcome;
    }
    outcomeEl.textContent = outcomeText;
    const outcomeWrap = document.createElement("span");
    outcomeWrap.className = "wayback-log-outcome-wrap";
    outcomeWrap.appendChild(outcomeEl);

    row.appendChild(urlEl);
    row.appendChild(timeEl);
    row.appendChild(outcomeWrap);

    if (showPermissionHelp) {
      const help = document.createElement("button");
      help.type = "button";
      help.className = "wayback-perm-help";
      help.setAttribute("aria-label", t("waybackPermDenied"));
      help.innerHTML = PBP_ICONS.warning;
      help.addEventListener("click", () => {
        const target = $id("opt-wayback-enabled");
        pbpScrollIntoView(target, { block: "center", behavior: "smooth" });
        target?.focus({ preventScroll: true });
      });
      outcomeWrap.appendChild(help);

      const tip = document.createElement("span");
      tip.className = "wayback-perm-tip";
      tip.setAttribute("role", "note");
      tip.textContent = t("waybackPermDenied");
      row.appendChild(tip);
    }

    if (showRetry && entry.url) {
      const btn = document.createElement("button");
      btn.className = "wayback-log-retry";
      btn.title = t("archiveRetry");
      btn.setAttribute("aria-label", t("archiveRetry"));
      btn.innerHTML = PBP_ICONS.refresh;
      btn.addEventListener("click", async () => {
        // The SW acknowledges AFTER the archive attempt has written its log
        // entry, so re-rendering on response shows the real outcome — the old
        // fixed 2.5s timer re-rendered long before the 10-30s archive timeout
        // and made this button look dead.
        btn.disabled = true;
        try { await chrome.runtime.sendMessage({ type: "archive_url", url: entry.url, force: true }); } catch (e) {
          console.warn("[options] archive_url retry failed:", e?.name);
          if (typeof pbpRecordDiagError === "function") pbpRecordDiagError({ surface: "options", op: "wayback_retry", code: "send_failed", errorName: e?.name });
        }
        renderWaybackLog();
      });
      row.appendChild(btn);
    }

    return row;
  }

  const visible = reversed.slice(0, 10);
  const rest = reversed.slice(10);

  for (const entry of visible) {
    container.appendChild(buildRow(entry));
  }

  if (rest.length > 0) {
    const details = document.createElement("details");
    details.className = "wayback-log-more";
    const summary = document.createElement("summary");
    summary.textContent = t("archiveLogMore", String(rest.length));
    details.appendChild(summary);
    for (const entry of rest) {
      details.appendChild(buildRow(entry));
    }
    container.appendChild(details);
  }
}

// The owner gate above runs once per render, and the Archive panel is NOT in
// activateTab's lazy-rerender set -- so a token swap made in another tab of this
// same page left the previous account's rows (page URLs, private bookmarks
// included) on screen for as long as the page stayed open. The owner is the
// bookmark connection (pbpReadBookmarkConnection), so re-render on every key
// that can change it -- the service choice, each service's address and
// credential -- and on the two keys that route those settings, whichever area
// carries them; renderWaybackLog re-derives the account itself and its
// generation stamp settles concurrent runs. Same shape as md-preview.js's
// bookmark-connection listener.
if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if ((area !== "sync" && area !== "local")
        || !(pbpBookmarkSettingsChanged(changes) || changes.optSyncEnabled || changes.syncApiKeys)) return;
    renderWaybackLog();
  });
}

function _waybackRelTime(ts) {
  if (!ts) return "";
  const diff = Math.max(0, Date.now() - ts);
  const s = Math.floor(diff / 1000);
  if (s < 60) return t("offlineJustNow");
  const m = Math.floor(s / 60);
  if (m < 60) return t("offlineMinAgo", String(m));
  const h = Math.floor(m / 60);
  if (h < 24) return t("offlineHourAgo", String(h));
  const d = Math.floor(h / 24);
  return t("offlineDayAgo", String(d));
}
