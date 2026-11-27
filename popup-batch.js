// ============================================================
// Pinboard Bookmark Enhanced - Tab Set, Batch Save & Tag Presets
// ============================================================

let batchAiPermissionPending = null;

async function readBatchAccount() {
  return pbpReadBookmarkConnection();
}

function batchAiPermissionOrigins(validTabs, s) {
  // When a remote content extractor is active (Jina, or DeepSeek Fetch with a
  // configured key), Batch Save extracts server-side instead of injecting into
  // every tab — request only that extractor's origin plus the AI provider's.
  const remoteEngine = typeof pbpBatchRemoteExtractEngine === "function" ? pbpBatchRemoteExtractEngine(s) : "";
  const remoteOrigin = remoteEngine && typeof pbpRemoteExtractOriginPattern === "function"
    ? pbpRemoteExtractOriginPattern(remoteEngine)
    : "";
  const origins = [];
  if (remoteOrigin) {
    origins.push(remoteOrigin);
  } else {
    // Only origins inside the manifest's optional_host_permissions ceiling
    // (https, plus literal-loopback http) can be requested — one out-of-ceiling
    // origin in the list makes the whole permissions.request throw, killing the
    // grant for every https tab too. Plain-http tabs are simply not requested:
    // they still SAVE fine (posts/add needs no host grant); only the AI
    // extraction degrades, which the batch loop already tolerates per tab.
    const requestable = (tab) => {
      try {
        const u = new URL(tab.url);
        return u.protocol === "https:" ||
          (u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname));
      } catch (_) { /* swallow-ok: non-URL tab skipped */ return false; }
    };
    for (const tab of validTabs.filter(requestable)) {
      origins.push(new URL(tab.url).origin + "/*");
    }
  }
  const providerOrigin = _aiTargetOriginPattern(s);
  if (providerOrigin) origins.push(providerOrigin);
  return [...new Set(origins)];
}

function batchAiPermissionRows(origins, s) {
  const providerOrigin = _aiTargetOriginPattern(s);
  // The resolver's name: a built-in's Settings name, a custom entry's own.
  const providerName = pbpAiResolveTarget(s).label;
  const remoteEngine = typeof pbpBatchRemoteExtractEngine === "function" ? pbpBatchRemoteExtractEngine(s) : "";
  const remoteOrigin = remoteEngine && typeof pbpRemoteExtractOriginPattern === "function"
    ? pbpRemoteExtractOriginPattern(remoteEngine)
    : "";
  const remoteLabel = remoteEngine === "deepseek" ? "DeepSeek Fetch" : (remoteEngine === "jina" ? "Jina Reader" : "");
  return origins.map(pattern => {
    const origin = pattern.replace(/\/\*$/, "");
    if (pattern === providerOrigin && remoteOrigin && pattern === remoteOrigin) {
      return t("batchPermProviderAndExtractor", providerName, remoteLabel, origin);
    }
    if (pattern === providerOrigin) return t("batchPermProvider", providerName, origin);
    if (remoteOrigin && pattern === remoteOrigin) return t("batchPermExtractor", remoteLabel, origin);
    return origin;
  });
}

// What the run does to pages already saved, as batchSkipExisting decides in
// the worker: skip mode passes them by (and checks before paying for AI),
// the default merges this run's tags and flags into them.
function batchConfirmDetailKey(s, useAi) {
  const skip = s?.batchSkipExisting === true;
  return useAi ? (skip ? "batchConfirmDetailAi" : "batchConfirmDetailAiMerge")
    : (skip ? "batchConfirmDetail" : "batchConfirmDetailMerge");
}

function showBatchAiPermission(origins, s) {
  showBatchPreflight({
    title: t("batchPermConfirm", String(origins.length)),
    rows: batchAiPermissionRows(origins, s),
    detail: t(batchConfirmDetailKey(s, true)),
    grantText: t("batchPermGrant"),
  });
}

// The same card asks before a plain Batch Save of more than 3 tabs, or one
// that runs AI on tabs whose sites are already granted (critique
// 2026-10-21): one click used to write the whole window to Pinboard and
// bill the AI key per tab without a word. Not the shared confirm popover --
// that one is the destructive confirm, its button solid danger red.
function showBatchConfirm(count, useAi, s) {
  showBatchPreflight({
    title: t("batchConfirmMsg", String(count)),
    rows: [],
    detail: t(batchConfirmDetailKey(s, useAi)),
    grantText: t("submit"),
  });
}

function showBatchPreflight({ title: titleText, rows, detail, grantText }) {
  const panel = $id("batch-permission");
  const title = $id("batch-permission-title");
  const list = $id("batch-permission-list");
  if (!panel || !title || !list) return;
  title.textContent = titleText;
  list.replaceChildren(...rows.map(text => {
    const item = document.createElement("li");
    item.textContent = text;
    return item;
  }));
  list.classList.toggle("hidden", !rows.length);
  const detailEl = $id("batch-permission-detail");
  if (detailEl) {
    detailEl.textContent = detail || "";
    detailEl.classList.toggle("hidden", !detail);
  }
  const grant = $id("batch-permission-grant");
  if (grant) grant.textContent = grantText;
  clearTimeout(_batchPermHideTimer);
  panel.classList.remove("dismissing");
  panel.classList.remove("hidden");
  $id("batch-permission-grant")?.focus();
}

let _batchPermHideTimer = null;
function hideBatchAiPermission() {
  const panel = $id("batch-permission");
  if (panel) {
    if (!panel.classList.contains("hidden")
        && document.documentElement.classList.contains("motion-ready")) {
      // Mirror the fadeSlideDown entrance on the way out (all three callers
      // are direct responses to a grant/cancel click). motion-ready gate keeps
      // the harness pages on synchronous .hidden semantics.
      clearTimeout(_batchPermHideTimer);
      panel.classList.add("dismissing");
      _batchPermHideTimer = setTimeout(() => {
        panel.classList.remove("dismissing");
        panel.classList.add("hidden");
      }, 120);
    } else {
      panel.classList.remove("dismissing");
      panel.classList.add("hidden");
    }
  }
  const grant = $id("batch-permission-grant");
  const cancel = $id("batch-permission-cancel");
  if (grant) grant.disabled = false;
  if (cancel) cancel.disabled = false;
}

function restoreBatchButton(batchBtn) {
  setBtnIcon(batchBtn, "pin", t("batchSaveBtn"));
  batchBtn.disabled = false;
}

async function dispatchBatchSave(snapshot, batchBtn, account) {
  const resp = await chrome.runtime.sendMessage({ action: "startBatchSave", tabs: snapshot, account });
  if (resp && resp.status === "account_changed") {
    showStatus("status-msg", t("batchAccountChanged"), "error");
    restoreBatchButton(batchBtn);
    return;
  }
  if (resp && resp.status === "busy") {
    showStatus("status-msg", t("batchRunningBg"), "success");
    restoreBatchButton(batchBtn);
    return;
  }
  const progress = $id("batch-progress");
  if (progress) {
    clearTimeout(progress._pbpDoneLinger);
    clearTimeout(progress._pbpDoneFade);
    progress.classList.remove("dismissing");
    progress.classList.remove("hidden");
  }
  setBtnIcon(batchBtn, "pin", t("batchProgress", "0", String(snapshot.length), "0", "0"));
}

// ---- Tab Set & Batch Bookmark Save ----
function setupTabSet() {
  const btn = $id("save-tabset-btn");
  if (!btn) return;

  btn.addEventListener("click", async () => {
    btn.disabled = true;
    const origLabel = t("saveTabsBtn");
    setBtnIcon(btn, "tabs", t("batchSaving"));

    try {
      const tabs = await chrome.tabs.query({ currentWindow: true });
      const validTabs = tabs.filter(tab =>
        tab.url && (tab.url.startsWith("http://") || tab.url.startsWith("https://"))
      );

      if (validTabs.length === 0) {
        showStatus("status-msg", t("batchNoValidTabs"), "error");
        setBtnIcon(btn, "tabs", origLabel);
        btn.disabled = false;
        return;
      }

      const tabsData = validTabs.map(tab => ({
        title: tab.title || tab.url,
        url: tab.url
      }));

      await new Promise((resolve) => {
        chrome.runtime.sendMessage(
          { action: "saveTabSet", tabsData: tabsData },
          (response) => {
            if (chrome.runtime.lastError) {
              console.error("sendMessage error:", chrome.runtime.lastError);
            }
            resolve(response);
          }
        );
      });

      setBtnIcon(btn, "tabs", t("batchSent"));
      setTimeout(() => {
        setBtnIcon(btn, "tabs", origLabel);
        btn.disabled = false;
      }, 2000);

    } catch (e) {
      console.error("Save tab set error:", e);
      showStatus("status-msg", t("tabSetFailed", e.message), "error");
      setBtnIcon(btn, "tabs", origLabel);
      btn.disabled = false;
    }
  });

  const batchBtn = $id("batch-bookmark-btn");
  if (!batchBtn) return;
  const grantBtn = $id("batch-permission-grant");
  const cancelBtn = $id("batch-permission-cancel");

  grantBtn?.addEventListener("click", async () => {
    const pending = batchAiPermissionPending;
    if (!pending) return;
    grantBtn.disabled = true;
    if (cancelBtn) cancelBtn.disabled = true;
    try {
      // A confirm-only card has nothing to request: its sites (if any) were
      // already granted when it opened.
      const granted = pending.mode === "confirm" || await chrome.permissions.request({ origins: pending.origins });
      if (!granted) {
        showStatus("status-msg", t("batchPermDenied"), "error");
        grantBtn.disabled = false;
        if (cancelBtn) cancelBtn.disabled = false;
        return;
      }
      const current = await readBatchAccount();
      if (!current.account || current.account !== pending.account) {
        batchAiPermissionPending = null;
        hideBatchAiPermission();
        showStatus("status-msg", t("pinboardErrorAuth"), "error", { remedy: true });
        restoreBatchButton(batchBtn);
        batchBtn.focus();
        return;
      }
      batchAiPermissionPending = null;
      hideBatchAiPermission();
      await dispatchBatchSave(pending.tabs, batchBtn, pending.account);
      const progress = $id("batch-progress");
      if (progress && !progress.classList.contains("hidden")) progress.focus();
      else batchBtn.focus();
    } catch (e) {
      showStatus("status-msg", t("batchFailed", e.message), "error");
      grantBtn.disabled = false;
      if (cancelBtn) cancelBtn.disabled = false;
      if (!batchAiPermissionPending) {
        const progress = $id("batch-progress");
        if (progress) progress.classList.add("hidden");
        restoreBatchButton(batchBtn);
        batchBtn.focus();
      }
    }
  });

  cancelBtn?.addEventListener("click", () => {
    batchAiPermissionPending = null;
    hideBatchAiPermission();
    restoreBatchButton(batchBtn);
    batchBtn.focus();
  });

  batchBtn.addEventListener("click", async () => {
    try {
      const startAuth = await readBatchAccount();
      if (!startAuth.token || !startAuth.account) {
        showStatus("status-msg", t("batchNotLoggedIn"), "error", { remedy: true });
        return;
      }
      // Re-entry guard is account-scoped: account B never renders or blocks on
      // account A's background progress record.
      try {
        const { batch_progress: bp } = await chrome.storage.local.get("batch_progress");
        if (bp?.account === startAuth.account && batchIsRunning(bp, Date.now(), BATCH_STALE_TTL)) {
          showStatus("status-msg", t("batchRunningBg"), "success");
          renderBatchProgress(bp, startAuth.account);
          return;
        }
      } catch (e) { console.warn("[popup-batch] liveness read failed:", e?.name); }

      batchBtn.disabled = true;
      setBtnIcon(batchBtn, "pin", t("batchSaving"));
      const tabs = await chrome.tabs.query({ currentWindow: true });
      const validTabs = tabs.filter(tab => tab.url && (tab.url.startsWith("http://") || tab.url.startsWith("https://")));
      if (!validTabs.length) {
        showStatus("status-msg", t("batchNoTabs"), "error");
        setBtnIcon(batchBtn, "pin", t("batchSaveBtn")); batchBtn.disabled = false;
        return;
      }

      const useAiTags = settings.batchAiTags && hasAIKey(settings);
      const useAiSummary = settings.batchAiSummary && hasAIKey(settings);
      const snapshot = validTabs.map(tab => ({ id: tab.id, title: tab.title || tab.url, url: tab.url, incognito: !!tab.incognito }));
      if (useAiTags || useAiSummary) {
        const origins = batchAiPermissionOrigins(validTabs, settings);
        if (!(await chrome.permissions.contains({ origins }))) {
          const current = await readBatchAccount();
          if (current.account !== startAuth.account) throw new Error("account_changed");
          // The grant card is the confirm here: it names the sites, says AI
          // bills per tab, and its button starts the run.
          batchAiPermissionPending = { tabs: snapshot, origins, account: startAuth.account };
          showBatchAiPermission(origins, settings);
          setBtnIcon(batchBtn, "pin", t("batchSaveBtn"));
          return;
        }
      }
      const current = await readBatchAccount();
      if (current.account !== startAuth.account) throw new Error("account_changed");
      if (validTabs.length > 3 || useAiTags || useAiSummary) {
        batchAiPermissionPending = { mode: "confirm", tabs: snapshot, origins: [], account: startAuth.account };
        showBatchConfirm(validTabs.length, useAiTags || useAiSummary, settings);
        setBtnIcon(batchBtn, "pin", t("batchSaveBtn"));
        return;
      }
      await dispatchBatchSave(snapshot, batchBtn, startAuth.account);
    } catch (e) {
      // The account guards above throw the bare reason code; name the cause
      // instead of printing "account_changed" into the failure template.
      showStatus("status-msg", e?.message === "account_changed" ? t("batchAccountChanged") : t("batchFailed", e?.message), "error");
      const progress = $id("batch-progress");
      if (progress) progress.classList.add("hidden");
      setBtnIcon(batchBtn, "pin", t("batchSaveBtn")); batchBtn.disabled = false;
    }
  });

  wireBatchProgress();
}

// ---- Background batch progress (driven by storage.local.batch_progress) ----
function renderBatchProgress(p, currentAccount) {
  if (!p) return;
  if (!currentAccount || p.account !== currentAccount) return;
  const batchBtn = $id("batch-bookmark-btn");
  const progress = $id("batch-progress");
  const fill = $id("batch-progress-fill");
  const ptext = $id("batch-progress-text");
  const total = p.total || 0;
  const cur = Math.min(total, Math.max(0, Number(p.i) || 0));
  const pct = total ? Math.round((cur / total) * 100) : 0;
  if (progress) {
    clearTimeout(progress._pbpDoneLinger);
    clearTimeout(progress._pbpDoneFade);
    progress.classList.remove("dismissing");
    progress.classList.remove("hidden");
    progress.setAttribute("aria-valuenow", String(pct));
    // Full sentence for screen readers; the compact "3/10 (2/1)" stays on the button.
    progress.setAttribute("aria-valuetext", t("batchProgressValue", String(cur), String(total), String(p.saved || 0), String(p.failed || 0)));
  }
  if (fill) fill.style.width = pct + "%";
  // Counts are integers -> safe to interpolate; SVG icons avoid emoji font fallback.
  const queuedMsg = p.queued > 0 ? `  ${t("offlineQueued", String(p.queued))}` : "";
  const resumedMsg = p.resumeCount > 0 ? `  <span class="batch-resumed">${t("batchResumed", String(p.resumeCount), "2")}</span>` : "";
  if (ptext) ptext.innerHTML = `${cur}/${total}  <span class="status-ic ok">${PBP_ICONS.check}</span>${p.saved || 0}  <span class="status-ic bad">${PBP_ICONS.cross}</span>${p.failed || 0}${queuedMsg}${p.aiFailed ? `  AI<span class="status-ic bad">${PBP_ICONS.cross}</span>${p.aiFailed}` : ""}${resumedMsg}`;
  // Cancel affordance (roadmap #32): visible only while the batch is live.
  // One-time listener wiring; the click just sets the cooperative flag the
  // SW's loop polls before each item — pressed state sticks until the run
  // acknowledges (terminal record) or a new run starts.
  const cancelBtn = $id("batch-cancel-btn");
  if (cancelBtn) {
    const nextRunId = String(p.runId || "");
    if (cancelBtn.dataset.runId && cancelBtn.dataset.runId !== nextRunId) cancelBtn.disabled = false;
    cancelBtn.dataset.runId = nextRunId;
    cancelBtn.dataset.account = String(currentAccount || "");
    if (!cancelBtn._pbpWired) {
      cancelBtn._pbpWired = true;
      const ic = cancelBtn.querySelector(".btn-ic");
      if (ic && !ic.innerHTML) ic.innerHTML = PBP_ICONS.cross;
      cancelBtn.addEventListener("click", async () => {
        const runId = cancelBtn.dataset.runId;
        const account = cancelBtn.dataset.account;
        if (!runId || !account) return;
        cancelBtn.disabled = true;
        try {
          await chrome.storage.local.set({
            batch_cancel_requested: { runId, account, ts: Date.now() },
          });
          if (typeof pbpDismissRemedyStatus === "function") pbpDismissRemedyStatus("batchCancelFailed");
        } catch (e) {
          console.warn("[batch] cancel request write failed:", e?.name, e?.message);
          cancelBtn.disabled = false;
          showStatus("status-msg", t("batchCancelFailed"), "error", { remedy: true, key: "batchCancelFailed" });
        }
      });
    }
    cancelBtn.classList.toggle("hidden", !!p.done);
    // disabled is owned by the click (pressed = stays disabled until the run
    // acknowledges); the terminal record resets it for the next run.
    if (p.done) cancelBtn.disabled = false;
  }
  if (!batchBtn) return;
  if (p.done) {
    const skipMsg = p.skipped > 0 ? t("batchSkipped", String(p.skipped)) : "";
    const tooLongMsg = p.tooLong > 0 ? t("batchTooLong", String(p.tooLong)) : "";
    const partialMsg = p.partial > 0 ? t("batchPartial", String(p.partial)) + (p.partialList === true ? " · " + t(PBP_BOOKMARK_FAILURE_KEYS.read_later_list) : "") : "";
    const queuedDoneMsg = p.queued > 0 ? ` · ${t("offlineQueued", String(p.queued))}` : "";
    const aiWarnMsg = p.aiFailed > 0 ? t("batchAiFailed", String(p.aiFailed)) : "";
    const tagTooLongMsg = p.tagTooLong > 0
      ? t(p.longTagSkip === true ? "batchTagTooLongSkip" : "batchTagTooLong", String(p.tagTooLong), ...pbpBookmarkFailureArgs({ reason: "tag_too_long", tag: p.longTag }))
      : "";
    if (p.error === "not_logged_in") showStatus("status-msg", t("batchNotLoggedIn"), "error", { remedy: true });
    else if (p.error === "account_changed") showStatus("status-msg", t("batchAccountChanged"), "error", { remedy: true });
    // The SW's interrupted-batch sweep writes this terminal record; without its
    // own branch the raw token would leak into the UI via batchFailed. Same
    // wording as the notification the sweep fires.
    else if (p.error === "interrupted") showStatus("status-msg", t("batchInterrupted", String(cur), String(total)), "error", { remedy: true });
    // User-requested cancel is an outcome, not a failure — info tone.
    else if (p.error === "cancelled") showStatus("status-msg", t("batchCancelled", String(p.saved || 0)), "info");
    // The SW stops a run on the first gateway, token or host-grant failure
    // (pbpBookmarkStopCause) and records its code; show the cause rather than
    // the raw code inside batchFailed.
    // Only those stop codes: a Pinboard run's thrown message is not a
    // self-hosted cause and keeps batchFailed.
    else if (p.error === "auth" || PBP_BOOKMARK_STOP_CODES.includes(p.error)) showStatus("status-msg", t(PBP_BOOKMARK_FAILURE_KEYS[p.error]), "error", { remedy: true });
    else if (p.error) showStatus("status-msg", t("batchFailed", p.error), "error", { remedy: true });
    else {
      const hasFailure = (p.failed || 0) > 0 || (p.tooLong || 0) > 0 || (p.tagTooLong || 0) > 0 || (p.partial || 0) > 0;
      const kind = hasFailure ? "error" : (p.saved || 0) > 0 ? "success" : "info";
      showStatus("status-msg", t("batchDone", String(p.saved || 0), String(p.failed || 0)) + skipMsg + tooLongMsg + partialMsg + queuedDoneMsg + aiWarnMsg + tagTooLongMsg, kind, hasFailure ? { remedy: true } : undefined);
    }
    setBtnIcon(batchBtn, "pin", t("batchSavedCount", String(p.saved || 0)));
    // Timer handles live on the element (not module lets: the test pages
    // slice this file into two Function bodies that couldn't share one
    // declaration). Every show site cancels them -- an uncancelled leftover
    // from the previous run would hide and re-label the new run's progress.
    if (progress) { clearTimeout(progress._pbpDoneLinger); clearTimeout(progress._pbpDoneFade); }
    const linger = setTimeout(() => {
      const restoreFocus = !!progress && document.activeElement === progress;
      if (progress) {
        if (document.documentElement.classList.contains("motion-ready")) {
          progress.classList.add("dismissing");
          progress._pbpDoneFade = setTimeout(() => { progress.classList.remove("dismissing"); progress.classList.add("hidden"); }, 120);
        } else {
          progress.classList.add("hidden");
        }
      }
      setBtnIcon(batchBtn, "pin", t("batchSaveBtn"));
      batchBtn.disabled = false;
      if (restoreFocus) batchBtn.focus();
    }, 1500);
    if (progress) progress._pbpDoneLinger = linger;
  } else {
    batchBtn.disabled = true;
    setBtnIcon(batchBtn, "pin", t("batchProgress", String(cur), String(total), String(p.saved || 0), String(p.failed || 0)));
  }
}

function wireBatchProgress() {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.batch_progress) {
      readBatchAccount().then(({ account }) => {
        if (account) renderBatchProgress(changes.batch_progress.newValue, account);
      }).catch((e) => console.warn("[popup-batch] live progress account read failed:", e?.name));
    }
  });
  // Reopen restore: show a fresh running batch or a completion that happened
  // while the Popup was closed. The existing hide timer prevents a sticky panel.
  Promise.all([chrome.storage.local.get("batch_progress"), readBatchAccount()]).then(([{ batch_progress: bp }, { account }]) => {
    const now = Date.now();
    const freshDone = bp?.done && (now - (bp.ts || 0)) < BATCH_STALE_TTL;
    if (bp?.account === account && (batchIsRunning(bp, now, BATCH_STALE_TTL) || freshDone)) {
      renderBatchProgress(bp, account);
    }
  }).catch((e) => console.warn("[popup-batch] initial progress restore failed:", e?.name));
}

// ---- Tag Presets ----
function setupTagPresets() {
  const raw = settings.tagPresets || "";
  if (!raw.trim()) return;
  const container = $id("tag-presets");
  const presetsRow = $id("presets-row");
  if (!container || !presetsRow) return;
  const presets = raw.split("\n").map(line => {
    const m = line.match(/^(.+?)[:：]\s*(.+)$/);
    if (!m) return null;
    return { name: m[1].trim(), tags: m[2].split(/[,，]+/).map(s => s.trim()).filter(Boolean) };
  }).filter(Boolean);
  if (!presets.length) return;
  presetsRow.classList.remove("hidden");
  presets.forEach(p => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "preset-btn";
    const nameEl = document.createElement("span");
    nameEl.className = "preset-text";
    nameEl.textContent = p.name;
    btn.appendChild(nameEl);
    btn.title = p.tags.join(", ");
    btn.addEventListener("click", () => {
      p.tags.forEach(tag => addTag(tag));
      btn.classList.add("used");
      btn.disabled = true;
      $id("tags-input")?.focus();
    });
    container.appendChild(btn);
  });
}
