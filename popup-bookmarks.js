// Server-only choices live with one popup lookup. Drafts, batch operations
// and the offline queue never replay them into a different bookmark.
globalThis.pbpNativeBookmarks = (() => {
  let form = null;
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
    form = null;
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
    button.textContent = t(button.dataset.i18n);
    button.disabled = current.archiving;
  }

  async function archive(current) {
    if (form !== current || current.archiving || !current.bookmarkId || typeof current.post?.archived !== "boolean") return;
    const canRefresh = () => form === current && !pbpPopupFormIsDirty() && !$id("tags-input").value
      && !$id("submit-btn").classList.contains("loading");
    current.archiving = true;
    paintArchive(current);
    try {
      const data = await pbpPopupNativeRequest(current.account, "archive", {
        url:current.url, bookmarkId:current.bookmarkId, archived:!current.post.archived
      });
      if (form !== current) return;
      current.post.archived = data.archived;
      if (settings.optShowRecent) void fetchRecentBookmarks(pbpBookmarkConnection(settings).token);
      // linkding advances date_modified. Only refresh a pristine form;
      // an edited one keeps its original version for the normal rebase.
      if (current.service === "linkding" && canRefresh()) {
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
      current.archiving = false;
      if (form === current) paintArchive(current);
    }
  }

  // Reapply only the user's deltas to a fresh set of private memberships.
  // The old URL alone is not enough: another client may have replaced the record.
  async function restore(pending, bookmarkId) {
    if (!pending || !bookmarkId || form?.bookmarkId !== bookmarkId || form.service !== "karakeep") return;
    if (typeof pending.favourited === "boolean") $id("bookmark-star").checked = pending.favourited;
    if (pending.lists.length) await loadLists(form,pending.lists);
  }

  async function loadLists(current, pending = []) {
    const button = $id("bookmark-lists");
    const panel = $id("manual-lists");
    toggle(button, panel, panel.hidden);
    if (panel.hidden || current.loaded || current.loading) return;
    panel.textContent = t("loading");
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
      favourited:post?.favourited === true, items:[], archiving:false};
    const karakeep = service === "karakeep";
    const star = $id("bookmark-star");
    star.parentElement.hidden = !karakeep || !!(post && typeof post.favourited !== "boolean");
    star.checked = current.favourited;
    const lists = $id("bookmark-lists");
    lists.hidden = !karakeep;
    lists.onclick = () => loadLists(current);
    paintSummary(current);
    paintArchive(current);
    $id("bookmark-archive").onclick = () => archive(current);
    $id("native-bookmark").classList.toggle("hidden", !karakeep && $id("bookmark-archive").hidden);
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
    let sequence = 0, bundle, loading = false;
    root.classList.toggle("hidden", service === "pinboard");
    if (service === "pinboard") return;
    bundleButton.hidden = service !== "linkding";
    const invalidate = () => {
      sequence++;
      results.replaceChildren();
      status.textContent = "";
      clear.hidden = !bundle;
      $id("inline-search").disabled = !input.value.trim() && !bundle;
    };
    input.oninput = invalidate;
    invalidate();
    async function search() {
      if (session !== searchSession) return;
      const query = input.value.trim();
      invalidate();
      if (!query && !bundle) return;
      const generation = sequence;
      const fresh = () => session === searchSession && generation === sequence && query === input.value.trim();
      status.textContent = t("loading");
      clear.hidden = false;
      try {
        const rows = await pbpPopupNativeRequest(account,"search",{query,bundle});
        if (!fresh()) return;
        status.textContent = rows.length ? t("bookmarkSearchResults",String(rows.length)) : t("bookmarkNoResults");
        for (const {title,url} of rows) {
          const button = document.createElement("button");
          button.type = "button";
          button.className = "recent-bm-item";
          button.title = url;
          button.dir = "auto";
          button.textContent = title;
          const domain = document.createElement("span");
          domain.className = "recent-bm-domain";
          domain.textContent = " " + new URL(url).hostname;
          button.appendChild(domain);
          button.onclick = async event => {
            try {
              if ((await pbpReadBookmarkConnection()).account !== account || !fresh()) return;
              await chrome.tabs.create({url,active:!(event.ctrlKey || event.metaKey)});
            } catch (error) {
              if (fresh()) status.textContent = failure(error,service);
            }
          };
          results.appendChild(button);
        }
      } catch (error) {
        if (fresh()) status.textContent = failure(error,service);
      }
    }
    $id("inline-search").onclick = search;
    session.searchBundle = () => {
      if (!bundle) return false;
      search();
      return true;
    };
    function select(id) {
      bundle = id;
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
      if (!options.hidden && bundle) select(undefined);
      toggle(bundleButton,options,options.hidden);
      if (options.hidden || loading || options.childElementCount) return;
      options.textContent = t("loading");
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
  return {reset,render,changes,saved,restore,setupSearch,
    searchBundle:() => searchSession?.searchBundle?.(),
    saving:busy => { $id("native-bookmark").inert = busy; },
    disconnect() {
      searchSession = null;
      reset();
      const input = $id("search-input");
      input.value = "";
      input.oninput = null;
      $id("search-tools").classList.add("hidden");
      $id("search-status").textContent = "";
      $id("clear-search").hidden = true;
      toggle($id("bookmark-bundles"),$id("bundle-options"),false);
      $id("inline-results").replaceChildren();
      $id("bundle-options").replaceChildren();
    }};
})();
