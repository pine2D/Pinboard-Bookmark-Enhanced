// A session draft can put choices back on a verified form. Batch operations
// and the offline queue never replay them.
globalThis.pbpNativeBookmarks = (() => {
  let form = null;
  let draft = null;
  let archiving = false;

  function stageDraft(account, url, organize) {
    draft = organize ? {account, url:url.trim(), organize} : null;
  }
  function draftChanges(url) {
    if (draft?.url === url) return draft.organize;
    if (form?.url === url) return changes();
  }
  let searchSession = null;
  const toggle = (button, panel, open) => {
    panel.hidden = !open;
    button.setAttribute("aria-expanded", String(open));
  };
  const failure = (error, service) => {
    if (!error?.reason) console.warn("[popup] bookmark action failed:", error?.name);
    return pbpBookmarkFailureText(error, service, t) || t("bookmarkActionFailed");
  };
  function reset() {
    if (form?.restoring) $id("native-bookmark").inert = $id("submit-btn").classList.contains("loading");
    form = null;
    $id("bookmark-archive").hidden = true;
    $id("bookmark-archive").onclick = null;
    $id("native-bookmark").classList.add("hidden");
    $id("manual-lists").replaceChildren();
    $id("service-summary").textContent = "";
    $id("bookmark-star").checked = false;
    for (const [button, panel] of [["bookmark-lists","manual-lists"],["bookmark-summary","service-summary"]]) {
      toggle($id(button), $id(panel), false);
    }
  }

  function changes() {
    if (!form || form.service !== "karakeep") return;
    const star = $id("bookmark-star");
    const favourited = !star.parentElement.hidden && star.checked !== form.favourited ? star.checked : undefined;
    const lists = form.items.filter(item => item.input.checked !== item.selected)
      .map(item => ({id:item.id,add:item.input.checked}));
    if (favourited === undefined && !lists.length) return;
    return {bookmarkId:form.bookmarkId, ...(favourited === undefined ? {} : {favourited}), lists};
  }

  function saved(post) {
    if (!form || form.bookmarkId !== post.bookmarkId) return;
    for (const item of form.items) item.selected = item.input.checked;
    if (typeof post.favourited === "boolean") {
      form.favourited = post.favourited;
      $id("bookmark-star").checked = post.favourited;
    }
    form.post = post;
    paintSummary(form);
    paintArchive(form);
  }

  function paintArchive(current) {
    const button = $id("bookmark-archive");
    button.hidden = !current.bookmarkId || typeof current.post?.archived !== "boolean";
    button.dataset.i18n = current.post?.archived ? "bookmarkUnarchive" : "bookmarkArchive";
    if (archiving) button.dataset.i18n = "saving";
    button.textContent = t(button.dataset.i18n);
    button.disabled = archiving;
    button.setAttribute("aria-busy", String(archiving));
  }

  async function archive(current) {
    if (form !== current || archiving || !current.bookmarkId || typeof current.post?.archived !== "boolean") return;
    const canRefresh = () => form === current && !pbpPopupFormIsDirty() && !$id("tags-input").value
      && !(linkding && (_popupDraftRestored || _linkdingDescriptionPending))
      && !$id("submit-btn").classList.contains("loading");
    // Archiving advances linkding's date_modified, including when another
    // client changed only Description. Never accept a new stamp over edits.
    const linkding = current.service === "linkding";
    if (linkding && !canRefresh()) {
      showStatus("status-msg", t("bookmarkSaveBeforeArchive"), "info");
      return;
    }
    const body = $id("bookmark-archive").closest(".form-body");
    const focused = document.activeElement === $id("bookmark-archive");
    if (linkding) body.inert = true;
    archiving = true;
    paintArchive(current);
    try {
      const data = await pbpPopupNativeRequest(current.account, "archive", {
        url:current.url, bookmarkId:current.bookmarkId, archived:!current.post.archived
      });
      if (form !== current) return;
      current.post.archived = data.archived;
      if (settings.optShowRecent) void fetchRecentBookmarks(pbpBookmarkConnection(settings).token);
      if (linkding && canRefresh()) {
        await checkExistingBookmark(pbpBookmarkConnection(settings).token,current.url,null,true);
      }
    } catch (error) {
      const stale = error?.reason === "conflict" || (error?.reason === "remote" && error.httpStatus === 404);
      if (stale && canRefresh()) {
        const lookup = checkExistingBookmark(pbpBookmarkConnection(settings).token,current.url,null,true);
        const generation = bookmarkLookup.generation;
        const {status} = await lookup;
        if (generation === bookmarkLookup.generation && (status === "found" || status === "missing")) {
          showStatus("status-msg", t(status === "found" ? "bookmarkChangedElsewhere" : "bookmarkDeletedElsewhere"), "info");
        }
      } else if (form === current) showStatus("status-msg", failure(error,current.service), "error");
    } finally {
      if (linkding) body.inert = false;
      archiving = false;
      if (form) paintArchive(form);
      if (focused && document.activeElement === document.body && form?.url === current.url) {
        $id("bookmark-archive").focus({preventScroll:true});
      }
    }
  }

  // Reapply only the user's deltas to a fresh set of private memberships.
  // The old URL alone is not enough: another client may have replaced the record.
  async function restore(pending, bookmarkId) {
    const current = form;
    if (!pending || current?.bookmarkId !== bookmarkId || current?.service !== "karakeep") return false;
    const star = $id("bookmark-star");
    if (pending.favourited !== undefined && !star.parentElement.hidden) star.checked = pending.favourited;
    if (pending.lists.length) await loadLists(current,pending.lists);
    return current === form && (pending.favourited === undefined || !star.parentElement.hidden)
      && pending.lists.every(change => current.items.some(item => item.id === change.id));
  }

  async function loadLists(current, pending = []) {
    const button = $id("bookmark-lists");
    const panel = $id("manual-lists");
    toggle(button, panel, panel.hidden);
    if (panel.hidden || current.loaded || current.loading) return;
    panel.textContent = t("bookmarkLoading");
    current.loading = true;
    try {
      const rows = await pbpPopupNativeRequest(current.account, "lists", {bookmarkId:current.bookmarkId});
      if (form !== current) return;
      panel.textContent = rows.length ? "" : t("bookmarkNoPrivateLists");
      const choices = new Map(pending.map(change => [change.id,change.add]));
      for (const {id,name,selected} of rows) {
        const label = document.createElement("label");
        const input = document.createElement("input");
        input.type = "checkbox";
        input.checked = choices.get(id) ?? selected;
        const caption = document.createElement("span");
        caption.dir = "auto";
        caption.textContent = name;
        label.append(input,caption);
        panel.appendChild(label);
        current.items.push({id,selected,input});
      }
      current.loaded = true;
    } catch (error) {
      if (form === current) panel.textContent = failure(error,current.service);
    } finally {
      current.loading = false;
    }
  }

  function paintSummary({service,post}) {
    const summary = $id("bookmark-summary");
    const panel = $id("service-summary");
    const value = service === "karakeep" && typeof post?.summary === "string" ? post.summary : "";
    summary.hidden = !value.trim();
    panel.textContent = value;
    if (summary.hidden) toggle(summary,panel,false);
    summary.onclick = () => toggle(summary, panel, panel.hidden);
  }

  function render(url, post) {
    const {account,service} = pbpBookmarkConnection(settings);
    if (service === "pinboard" || !account || (post && !pbpBookmarkDetailId(service,post.bookmarkId))) return;
    const current = form = {url,post,account,service,bookmarkId:post?.bookmarkId ?? null,
      favourited:post?.favourited === true, items:[]};
    const karakeep = service === "karakeep";
    const star = $id("bookmark-star");
    star.parentElement.hidden = !karakeep || !!(post && typeof post.favourited !== "boolean");
    star.checked = current.favourited;
    $id("native-bookmark").onchange = () => pbpRememberPopupDraft({reconcileChoices:true});
    const lists = $id("bookmark-lists");
    lists.hidden = !karakeep;
    lists.onclick = () => loadLists(current);
    paintSummary(current);
    paintArchive(current);
    $id("bookmark-archive").onclick = () => archive(current);
    $id("native-bookmark").classList.toggle("hidden", !karakeep);
  }

  async function restoreDraft(url) {
    const saved = draft;
    const current = form;
    const matches = current && current.url === saved.url && url === saved.url
      && current.account === saved.account && current.bookmarkId === saved.organize.bookmarkId;
    if (matches) {
      current.restoring = true;
      const root = $id("native-bookmark");
      root.inert = true;
      const restored = await restore(saved.organize,current.bookmarkId);
      current.restoring = false;
      if (form !== current || draft !== saved) return;
      root.inert = $id("submit-btn").classList.contains("loading");
      draft = null;
      pbpRememberPopupDraft({reconcileChoices:true});
      return restored;
    }
    // Never silently transfer changes to a different record.
    draft = null;
    pbpRememberPopupDraft({reconcileChoices:true});
    return false;
  }

  // The regular Enter shortcut still opens the service. Searching here is
  // explicit, including after a query edit. Only a selected bundle owns Enter.
  function setupSearch(account,service,input) {
    const session = searchSession = {account,service};
    const root = $id("search-tools");
    const bundleButton = $id("bookmark-bundles");
    const clear = $id("clear-search");
    const options = $id("bundle-options");
    const results = $id("inline-results");
    const status = $id("search-status");
    const searchButton = $id("inline-search");
    let sequence = 0, bundle, loading = false, editing = null;
    function setSearching(pending) {
      searchButton.setAttribute("aria-busy", String(pending));
      searchButton.disabled = pending || (!input.value.trim() && !bundle);
    }
    root.classList.toggle("hidden", service === "pinboard");
    input.closest(".search-row").toggleAttribute("data-inline",service !== "pinboard");
    bundleButton.textContent = t("bookmarkBundles");
    bundleButton.dataset.i18n = "bookmarkBundles";
    if (service === "pinboard") return;
    bundleButton.hidden = service !== "linkding";
    const invalidate = () => {
      sequence++;
      results.replaceChildren();
      session.localize = null;
      status.textContent = "";
      clear.hidden = !bundle;
      editing = null;
      setSearching(false);
    };
    input.oninput = invalidate;
    invalidate();
    function showResultCount() {
      const count = results.childElementCount;
      status.textContent = count ? t("bookmarkSearchResults",String(count)) : t("bookmarkNoResults");
    }
    async function editHit(control, url, fresh) {
      if (editing || !_pageInfoReady) return;
      // Fetch before discarding the old draft. A deleted hit, an
      // account change or typing during the lookup leaves it intact.
      const revision = _popupDraftRevision;
      const lookup = bookmarkLookup.generation;
      const ready = () => fresh() && lookup === bookmarkLookup.generation && revision === _popupDraftRevision
        && !archiving && !form?.restoring && !$id("submit-btn").classList.contains("loading");
      if (!ready()) return;
      editing = control;
      control.setAttribute("aria-busy", "true");
      try {
        const data = await pbpPopupNativeRequest(account,"lookup",{url});
        if (!ready()) return;
        if (!data?.posts?.length) {
          const row = control.closest(".recent-bm-row");
          if (row.contains(document.activeElement)) {
            const next = row.nextElementSibling || row.previousElementSibling;
            (next?.querySelector(".recent-bm-item") || input).focus();
          }
          row.remove();
          session.localize = showResultCount;
          showResultCount();
          return;
        }
        await loadBookmarkForEdit(url, pbpBookmarkConnection(settings).token, {
          prefetchUrl:url, prefetchPromise:Promise.resolve({...data,account})
        }, ready);
      } catch (error) {
        if (fresh()) {
          session.localize = null;
          status.textContent = failure(error,service);
        }
      } finally {
        control.removeAttribute("aria-busy");
        if (editing === control) editing = null;
      }
    }
    async function search() {
      if (session !== searchSession || searchButton.disabled) return;
      const query = input.value.trim();
      invalidate();
      if (!query && !bundle) return;
      const generation = sequence;
      const fresh = () => session === searchSession && generation === sequence && query === input.value.trim();
      setSearching(true);
      status.textContent = t("bookmarkLoading");
      clear.hidden = false;
      try {
        const rows = await pbpPopupNativeRequest(account,"search",{query,bundle});
        if (!fresh()) return;
        for (const {title,url} of rows) {
          const button = document.createElement("button");
          button.type = "button";
          button.className = "recent-bm-item";
          button.title = title === url ? url : title + "\n" + url;
          button.dir = "auto";
          button.textContent = title;
          const domain = document.createElement("span");
          domain.className = "recent-bm-domain";
          domain.textContent = " " + new URL(url).hostname.replace(/^www\./i,"");
          button.appendChild(domain);
          const open = async active => {
            try {
              if ((await pbpReadBookmarkConnection()).account !== account || !fresh()) return;
              await chrome.tabs.create({url,active});
            } catch (error) {
              if (fresh()) {
                session.localize = null;
                status.textContent = failure(error,service);
              }
            }
          };
          pbpBindBookmarkOpen(button, open);
          const row = document.createElement("div");
          row.className = "recent-bm-row";
          row.appendChild(button);
          if (!$id("main-section").classList.contains("unsupported-url")) {
            const edit = pbpBookmarkEditButton(control => editHit(control, url, fresh));
            edit.hidden = !_pageInfoReady;
            row.appendChild(edit);
          }
          results.appendChild(row);
        }
        session.localize = showResultCount;
        showResultCount();
        // Reveal the answer without stealing focus or following a stale query.
        if (root.contains(document.activeElement) || document.activeElement === input) {
          (results.firstElementChild || status).scrollIntoView({block:"nearest"});
        }
      } catch (error) {
        if (fresh()) status.textContent = failure(error,service);
      } finally {
        if (session === searchSession && generation === sequence) setSearching(false);
      }
    }
    searchButton.onclick = search;
    session.searchBundle = () => {
      if (!bundle) return false;
      search();
      return true;
    };
    function select(id) {
      bundle = id;
      const selected = [...options.children].find(item => item.value === String(id));
      bundleButton.title = selected?.textContent || "";
      bundleButton.textContent = selected ? selected.textContent : t("bookmarkBundles");
      if (selected) bundleButton.removeAttribute("data-i18n");
      else bundleButton.dataset.i18n = "bookmarkBundles";
      for (const choice of options.querySelectorAll("button")) choice.setAttribute("aria-pressed",String(choice.value === String(id)));
      invalidate();
    }
    clear.onclick = () => {
      input.value = "";
      select(undefined);
      toggle(bundleButton,options,false);
      input.focus();
    };
    bundleButton.onclick = async () => {
      toggle(bundleButton,options,options.hidden);
      if (options.hidden || loading || options.childElementCount) return;
      options.textContent = t("bookmarkLoading");
      loading = true;
      try {
        const rows = await pbpPopupNativeRequest(account,"bundles");
        if (session !== searchSession) return;
        options.textContent = rows.length ? "" : t("bookmarkNoBundles");
        for (const {id,name} of rows) {
          const button = document.createElement("button");
          button.type = "button";
          button.className = "action-link";
          button.dir = "auto";
          button.value = String(id);
          button.textContent = name;
          button.setAttribute("aria-pressed","false");
          button.onclick = () => {
            select(id === bundle ? undefined : id);
            if (bundle) search();
          };
          options.appendChild(button);
        }
      } catch (error) {
        if (session === searchSession) options.textContent = failure(error,service);
      } finally {
        loading = false;
      }
    };
  }
  return {reset,render,changes,saved,setupSearch,stageDraft,draftChanges,restoreDraft,
    hasDraft:() => !!draft,
    busy:() => archiving || !!form?.restoring,
    searchBundle:() => searchSession?.searchBundle?.(),
    localize:() => searchSession?.localize?.(),
    saving:busy => {
      $id("native-bookmark").inert = busy || !!form?.restoring;
      $id("bookmark-archive").inert = busy;
    },
    disconnect() {
      draft = null;
      searchSession = null;
      reset();
      const input = $id("search-input");
      input.value = "";
      input.oninput = null;
      $id("search-tools").classList.add("hidden");
      $id("search-status").textContent = "";
      $id("clear-search").hidden = true;
      const bundles = $id("bookmark-bundles");
      toggle(bundles,$id("bundle-options"),false);
      bundles.dataset.i18n = "bookmarkBundles";
      bundles.textContent = t("bookmarkBundles");
      bundles.title = "";
      bundles.onclick = null;
      $id("clear-search").onclick = null;
      $id("inline-search").onclick = null;
      $id("inline-search").setAttribute("aria-busy", "false");
      $id("inline-results").replaceChildren();
      $id("bundle-options").replaceChildren();
    }};
})();
