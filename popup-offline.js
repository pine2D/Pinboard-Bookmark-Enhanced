// ============================================================
// popup-offline.js — Offline queue visibility / per-item actions
// Relies on globals: t() from i18n.js
// ============================================================

(function () {
  let expanded = false;
  let refreshGeneration = 0;
  // Focus noted before a control disables itself (a disabled button gives up
  // focus on its own), for the redraw that follows to hand back.
  let heldFocus = null;

  function relTime(ts) {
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

  // The worker supplies the current connection's owner ("" when signed out).
  // A storage-only fallback can display the records but cannot establish that owner.
  async function getQueueState() {
    const response = await new Promise((resolve) => {
      chrome.runtime.sendMessage({ type: "get_offline_queue" }, (resp) => {
        if (chrome.runtime.lastError) { resolve(null); return; }
        resolve(resp);
      });
    });
    if (response?.ok && Array.isArray(response.queue)) {
      return queueView(response.queue, response.pause, typeof response.account === "string" ? response.account : null);
    }
    const { offlineQueue = [], offlineQueuePause = null } = await chrome.storage.local.get(["offlineQueue", "offlineQueuePause"]);
    return queueView(Array.isArray(offlineQueue) ? offlineQueue : [], offlineQueuePause, null);
  }

  // These failures need corrected bookmark fields. A proxy limit or duplicate
  // Read Later list can be fixed on the server before retrying the same record.
  const resaveCodes = new Set(["invalid", "invalid_request", "url_invalid", "tag_too_long", "too_long", "conflict"]);
  function describeRow(item, current) {
    const id = typeof item?.queueId === "string" ? item.queueId : "";
    const owner = pbpOfflineQueueAccount(item);
    let page;
    try { page = new URL(item?.url); } catch (_) { /* swallow-ok: malformed stored address needs a new save */ }
    const failure = pbpOfflineQueueNeedsAttention(item) ? item.failure.code : "";
    const resave = !owner || (page?.protocol !== "http:" && page?.protocol !== "https:") || resaveCodes.has(failure);
    return {
      item: item || {}, id, owner, failure, resave,
      host: page?.hostname.replace(/^www\./, "") || "",
      other: !!owner && typeof current === "string" && owner !== current,
      canRetry: !!id && !!owner && owner === current && !resave,
    };
  }

  function queueView(queue, pause, current) {
    const rows = queue.map(item => describeRow(item, current));
    const paused = pause?.account && (pause.reason === "auth" || PBP_BOOKMARK_STOP_CODES.includes(pause.reason))
      && rows.some(row => row.owner === pause.account);
    const reason = paused ? pbpBookmarkFailureText(pause, pbpBookmarkAccountService(pause.account), t) : "";
    return { rows, current, pausedAccount: reason ? pause.account : "", pauseMessage: reason ? t("offlineQueuePaused", reason) : "" };
  }
  // NOTE: no setQueue() here — the offline queue is mutated ONLY by the SW
  // (background.js mutateOfflineQueue, single-writer mutex, D1). The popup reads
  // via getQueue() and sends messages for retry/remove; it never writes directly.

  // Focus that sat inside the bar or its list before a redraw, as something a
  // redraw can find again: the control kind, its row id and its row position.
  function captureFocus(bar) {
    const list = $id("offline-queue-list");
    const el = document.activeElement;
    if (!el || el === document.body || typeof el.closest !== "function") return null;
    if (!bar.contains(el) && !(list && list.contains(el))) return null;
    const row = el.closest(".offline-queue-item");
    const kind = ["offline-queue-settings", "offline-queue-retry", "offline-queue-remove"].find((name) => el.classList.contains(name)) || el.id || "";
    const rows = list ? [...list.querySelectorAll(".offline-queue-item")] : [];
    return { el, kind, queueId: row ? row.dataset.queueId : "", index: row ? rows.indexOf(row) : -1 };
  }

  function canFocus(el) {
    return !!el && !el.disabled && el.isConnected && el.getClientRects().length > 0;
  }

  // The redraw removed or hid the focused control: hand focus to the nearest
  // control that is still there. A control that survived keeps its focus.
  function restoreFocus(saved) {
    if (!saved || canFocus(saved.el)) return;
    const active = document.activeElement;
    if (active && active !== document.body && active !== saved.el && canFocus(active)) return;
    const list = $id("offline-queue-list");
    const rows = list ? [...list.querySelectorAll(".offline-queue-item")] : [];
    const inRow = (row) => row && saved.kind ? row.querySelector("." + saved.kind) : null;
    const sameRow = rows.find((row) => row.dataset.queueId === saved.queueId);
    const nearby = rows.length && saved.index >= 0 ? rows[Math.min(saved.index, rows.length - 1)] : null;
    const candidates = [
      saved.queueId && inRow(sameRow),
      sameRow?.querySelector(".offline-queue-settings"),
      sameRow?.querySelector(".offline-queue-remove"),
      inRow(nearby),
      $id("offline-queue-toggle"),
      $id("url-input"),
      $id("submit-btn"),
    ];
    const target = candidates.find((el) => el && canFocus(el));
    if (target) target.focus({ preventScroll: true });
  }

  let clearSnapshot = null;
  async function refreshBar() {
    const generation = ++refreshGeneration;
    const { rows, current, pausedAccount, pauseMessage } = await getQueueState();
    if (generation !== refreshGeneration) return;
    const bar = $id("offline-queue-bar");
    const text = $id("offline-queue-text");
    if (!bar || !text) return;
    const savedFocus = captureFocus(bar) || heldFocus;
    clearSnapshot = typeof current === "string" && rows.length && rows.every(row => row.id)
      ? { account:current, ids:rows.filter(row => current && row.owner === current).map(row => row.id),
          allIds:rows.map(row => row.id) } : null;
    const clear = $id("offline-queue-clear");
    if (clear) clear.disabled = !clearSnapshot;
    heldFocus = null;
    if (!rows.length) {
      bar.classList.add("hidden");
      hideList();
    } else {
      bar.classList.remove("hidden");
      const other = rows.filter(row => row.other).length;
      const attention = rows.filter(row => !row.other && (row.resave || row.failure)).length;
      const queued = rows.length - other - attention;
      const parts = [];
      if (queued) parts.push(t("offlineQueued", String(queued)));
      if (attention) parts.push(t(attention === 1 ? "offlineQueueNeedsAttentionOne" : "offlineQueueNeedsAttention", String(attention)));
      if (other) parts.push(t("offlineQueueOtherConnection", String(other)));
      if (pauseMessage && (current === null || current === pausedAccount)) parts.push(pauseMessage);
      text.textContent = parts.join(" · ");
      if (expanded) renderList(rows, current, pausedAccount);
    }
    restoreFocus(savedFocus);
    if (typeof pbpSyncQueuedSaveFeedback === "function") pbpSyncQueuedSaveFeedback(rows);
  }

  function hideList() {
    expanded = false;
    const list = $id("offline-queue-list");
    const toggle = $id("offline-queue-toggle");
    if (list) { list.classList.add("hidden"); clearChildren(list); }
    // chevron is a CSS triangle rotated via [aria-expanded] — no ▸/▾ glyph (Segoe UI Emoji stall)
    if (toggle) toggle.setAttribute("aria-expanded", "false");
  }

  function clearChildren(el) {
    while (el.firstChild) el.removeChild(el.firstChild);
  }

  function renderList(rows, current, pausedAccount) {
    const list = $id("offline-queue-list");
    const toggle = $id("offline-queue-toggle");
    if (!list) return;
    list.classList.remove("hidden");
    if (toggle) toggle.setAttribute("aria-expanded", "true");
    clearChildren(list);
    if (!rows.length) {
      const empty = document.createElement("div");
      empty.className = "offline-queue-empty";
      empty.textContent = t("offlineQueueEmpty");
      list.appendChild(empty);
      return;
    }
    rows.forEach(({ item, id, owner, host, other, failure, resave, canRetry }, index) => {
      const row = document.createElement("div");
      row.className = "offline-queue-item";
      row.dataset.queueId = id;
      row.setAttribute("role", "group");

      const body = document.createElement("div");
      body.className = "offline-queue-body";

      const title = document.createElement("div");
      title.className = "offline-queue-title";
      title.id = "offline-queue-title-" + index;
      title.textContent = item.title || item.url || t("offlineQueueUntitled");
      title.title = item.url || "";
      row.setAttribute("aria-labelledby", title.id);

      const meta = document.createElement("div");
      meta.className = "offline-queue-meta";
      meta.id = "offline-queue-meta-" + index;
      meta.textContent = [pbpOfflineQueueSourceLabel(owner), host, relTime(item.queuedAt)].filter(Boolean).join(" · ");

      body.appendChild(title);
      body.appendChild(meta);
      // A record replay stopped on: why, and what the user can do about it.
      // Two lines, not one sentence: the cause comes from the save path's
      // copy, and not every such message ends with its language's full stop.
      if (failure || resave || other) {
        const reason = document.createElement("div");
        reason.className = "error-text";
        if (failure || resave) {
          const cause = document.createElement("div");
          cause.textContent = failure && owner ? attentionReason(item) : t("offlineQueueRecordInvalid");
          reason.appendChild(cause);
        }
        const hint = document.createElement("div");
        hint.textContent = resave ? t("offlineQueueResaveHint") : other ? t("offlineRetryWrongAccount") : t("offlineQueueAttentionHint");
        reason.appendChild(hint);
        body.appendChild(reason);
      }

      const actions = document.createElement("div");
      actions.className = "actions";

      if (owner && (owner !== current || (owner === pausedAccount && !resave))) {
        const settings = document.createElement("button");
        settings.type = "button";
        settings.className = "offline-queue-settings";
        settings.textContent = t("offlineQueueConnectionSettings");
        settings.setAttribute("aria-describedby", meta.id);
        settings.addEventListener("click", () => pbpOpenOptionsTab("general"));
        actions.appendChild(settings);
      }
      if (canRetry) {
        const retry = document.createElement("button");
        retry.type = "button";
        retry.className = "offline-queue-retry";
        retry.innerHTML = PBP_ICONS.refresh;
        retry.title = t("offlineRetry");
        retry.setAttribute("aria-label", retry.title);
        retry.addEventListener("click", () => onRetry(id, retry, pbpBookmarkAccountService(owner), item.mode));
        actions.appendChild(retry);
      }

      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "offline-queue-remove";
      remove.innerHTML = PBP_ICONS.cross;
      remove.disabled = !id;
      remove.title = t("offlineRemove");
      remove.setAttribute("aria-label", t("offlineRemove"));
      remove.addEventListener("click", () => {
        showConfirmPopover(remove, {
          msg: t("offlineRemoveConfirm"),
          subject: title.textContent,
          yesText: t("offlineRemove"),
          noText: t("cancel"),
          onConfirm: () => onRemove(id),
        });
      });

      actions.appendChild(remove);

      row.appendChild(body);
      row.appendChild(actions);
      list.appendChild(row);
    });
  }

  // background.js answers { ok, result } where result is a pbpSaveFailure envelope
  // (sendOfflineItem / retryOfflineItem). Collapsing it to a boolean left the red
  // pulse as the only feedback, and two of those reasons are permanent dead ends:
  // replay is fail-closed, so an item queued under another connection (the row's
  // meta names it) can never succeed however often it is clicked.
  // Same reason -> message table the save path uses in popup.js.
  function retryFailureMessage(result, service, mode) {
    const reason = result && typeof result === "object" ? result.reason : "";
    if (reason === "conflict") {
      return t((mode || result?.mode) === "update" ? "bookmarkDeletedElsewhere" : "bookmarkChangedElsewhere");
    }
    const partialKey = pbpBookmarkPartialKey(result);
    if (partialKey) return t(partialKey);
    const failureText = pbpBookmarkFailureText(result, service, t);
    if (failureText) return failureText;
    if (reason === "account_mismatch") return t("offlineRetryWrongAccount");
    if (reason === "not_logged_in") return t("batchNotLoggedIn");
    if (reason === "account_changed") return t("offlineRetryAccountChanged");
    // A queued record keeps no URI length (only its marker), so its copy
    // leaves the number out rather than print a guess.
    if (reason === "too_long") {
      return result.detail ? t("uriTooLong", String(result.detail), String(POSTS_ADD_URI_BUDGET)) : t("submitUriTooLong");
    }
    if (reason === "http" && pbpOfflineQueueAttentionFailure(result)) return t("pinboardErrRejected", String(result.httpStatus));
    if (reason === "http" && result.httpStatus) {
      // Same split as the save path in popup.js: a server fault or rate limit
      // gets its own copy, any other status is named inside the API error.
      const status = result.httpStatus;
      return status === 429 || status >= 500
        ? t(classifyPinboardError(status))
        : t("pinboardApiError", `HTTP ${status}`);
    }
    if (reason === "api" && result.detail) return t("pinboardApiError", String(result.detail));
    // Only reason "network" (and an answerless send -- a service worker that
    // never replied) may claim the network. The pipeline also produces invalid,
    // storage, internal and conflict, and each of those sends a reader who is
    // told "network error" to test a connection that works: a full
    // storage.local is emptied from Settings, not from the router.
    if (reason && reason !== "network") return t("offlineRetryFailed");
    return t("networkError");
  }

  // The cause a record was marked with, in the copy the save path uses. The
  // marker holds only its code (and HTTP status); the over-long tag and the
  // title limit are read back from the record and the service.
  function attentionReason(item) {
    const failure = item.failure;
    const service = pbpBookmarkAccountService(pbpOfflineQueueAccount(item));
    if (failure.code === "invalid" || failure.code === "invalid_request") return t("offlineQueueRecordInvalid");
    if (service !== "linkding" && (failure.code === "url_invalid" || failure.code === "tag_too_long")) return t("offlineQueueRecordInvalid");
    const result = { reason: failure.code, ...(Number.isInteger(failure.status) ? { httpStatus: failure.status } : {}) };
    if (failure.code === "tag_too_long") {
      try { result.tag = pbpLinkdingOverlongTag(pbpBookmarkParseTags(item.tags)); } catch (_) { /* swallow-ok: unparsable tags fall back to "?" placeholder in message */ }
    }
    if (failure.code === "too_long" && service !== "pinboard") result.limit = pbpBookmarkLimits(service).title;
    return retryFailureMessage(result, service, item.mode);
  }

  // One queued item, sent now. Resolves to background's { ok, result } or
  // null when the worker never answered. Shared by the row button and the
  // "queued" card under Save (popup.js).
  function retryItem(queueId) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({ type: "retry_offline_item", queueId }, (r) => {
        if (chrome.runtime.lastError) {
          console.warn("offline retry message failed:", chrome.runtime.lastError.message);
          resolve(null);
          return;
        }
        resolve(r || null);
      });
    });
  }

  // While a retry is in flight, a click or focus outside the bar and its list
  // is the user moving on: the held focus must not be pulled back afterwards.
  // Calls onLeave once and returns the function that stops listening.
  function watchFocusLeave(onLeave) {
    const inQueue = (node) => {
      const bar = $id("offline-queue-bar");
      const list = $id("offline-queue-list");
      return !!node && ((bar && bar.contains(node)) || (list && list.contains(node)));
    };
    const handler = (ev) => { if (!inQueue(ev.target)) { stop(); onLeave(); } };
    const stop = () => {
      document.removeEventListener("pointerdown", handler, true);
      document.removeEventListener("focusin", handler, true);
    };
    document.addEventListener("pointerdown", handler, true);
    document.addEventListener("focusin", handler, true);
    return stop;
  }

  async function onRetry(queueId, btn, service, mode) {
    let hadFocus = document.activeElement === btn;
    let stopWatch = null;
    if (hadFocus) {
      const held = captureFocus($id("offline-queue-bar") || btn);
      heldFocus = held;
      stopWatch = watchFocusLeave(() => {
        hadFocus = false;
        if (heldFocus === held) heldFocus = null;
      });
    }
    try { await sendRetry(queueId, btn, service, () => hadFocus, mode); } finally { if (stopWatch) stopWatch(); }
  }

  async function sendRetry(queueId, btn, service, focusHeld, mode) {
    btn.disabled = true;
    btn.classList.add("loading");
    try {
      const resp = await retryItem(queueId);
      if (resp && resp.result && resp.result.reason === "gone") {
        // Delivered by the automatic replay (or removed) since the list was drawn.
        await refreshBar();
        return;
      }
      if (!resp || !resp.ok) {
        if (resaveCodes.has(resp?.result?.reason) || !btn.isConnected) {
          await refreshBar();
        } else {
          heldFocus = null;
          btn.disabled = false;
          if (focusHeld()) btn.focus({ preventScroll: true });
          btn.classList.remove("loading");
          btn.innerHTML = PBP_ICONS.refresh;
          btn.classList.add("offline-queue-failed");
          setTimeout(() => btn.classList.remove("offline-queue-failed"), 1200);
        }
        // The pulse acknowledges the click in place; the reason goes to the
        // popup's error card, the same surface batch and save failures use.
        showStatus("status-msg", retryFailureMessage(resp && resp.result, service, mode), "error", { remedy: true });
        return;
      }
      // Success — background has removed this item; refresh list
      await refreshBar();
    } catch (e) {
      console.warn("[popup-offline] retry item failed:", e?.name);
      if (typeof pbpRecordDiagError === "function") pbpRecordDiagError({ surface: "popup", op: "offline_retry", code: "send_failed", errorName: e?.name });
      heldFocus = null;
      btn.disabled = false;
      if (focusHeld()) btn.focus({ preventScroll: true });
      btn.classList.remove("loading");
      btn.innerHTML = PBP_ICONS.refresh;
    }
  }

  async function onRemove(queueId) {
    // Promise form rejects on transport failure (context invalidated / no receiver / port closed)
    // so this try/catch absorbs it; Chrome may still print a console-only unchecked-lastError line.
    // resp.ok === false separately covers a handler-internal failure (background.js's
    // mutateOfflineQueue().catch(() => sendResponse({ ok: false }))).
    let ok = false;
    try {
      const resp = await chrome.runtime.sendMessage({ type: "remove_offline_item", queueId });
      ok = !!(resp && resp.ok);
    } catch (e) {
      console.warn("offline remove message failed:", e && e.message);
    }
    await refreshBar();
    return ok;
  }

  async function toggle(ev) {
    if (ev) ev.preventDefault();
    expanded = !expanded;
    if (!expanded) { hideList(); return; }
    await refreshBar();
  }

  function init() {
    const toggleEl = $id("offline-queue-toggle");
    if (toggleEl) toggleEl.addEventListener("click", toggle);
    // React to storage changes so the list updates after background auto-retries
    if (chrome?.storage?.onChanged) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === "local" && (changes.offlineQueue || changes.offlineQueuePause)) refreshBar();
      });
    }
  }

  // Expose for popup.js
  window.PPOffline = { init, refresh: refreshBar, clearSnapshot: () => clearSnapshot, retry: retryItem, retryFailureMessage };
})();
