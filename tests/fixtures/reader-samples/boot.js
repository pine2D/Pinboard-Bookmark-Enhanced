// Loaded only by the generated file:// copy, before the reader's first script.
// Settings, source article and locale use the same in-memory mock as the test pages.
(() => {
  if (location.protocol !== "file:") throw new Error("请从本地打开阅读样本。");
  const q = new URLSearchParams(location.search);
  const id = q.get("article");
  const article = Object.hasOwn(articles, id) ? { ...articles[id] } : { ...articles.ferry };
  if (id === "letters" && q.get("lang")) {
    const parts = article.markdown.split(/\n\n(?=## )/).filter(part =>
      part.match(/^## <span lang="([^"]+)"/)?.[1] === q.get("lang"));
    if (parts.length) {
      article.lang = q.get("lang");
      article.title = parts[0].match(/<span[^>]*>([^<]+)/)[1];
      article.markdown = parts.join("\n\n");
    }
  }
  const size = Number(q.get("size"));
  const count = [200, 220, 1000, 5000].includes(size) ? size : 220;
  const markdown = id === "long" ? jumpArticle(count) : article.markdown;
  const resumable = id === "book" || id === "long";
  const resume = resumable && q.get("opening") === "resume";
  const progress = q.get("progress") || (resumable || q.has("view") ? "full" : "none");
  const translate = (article.translation || id === "long") && progress !== "none";
  const panel = q.get("panel");
  const theme = q.get("theme") || "";
  const key = resume ? sampleId + "/" + progress + (id === "long" ? "/" + count : "") : crypto.randomUUID();
  const url = "https://reading.invalid/" + id + "/" + key;
  const { baseUrl, contentHtml } = id === "project" ? offlineProjectSource() : { baseUrl: url, contentHtml: "" };
  const local = {
    optSyncEnabled: false, optLang: "auto", previewAiEnabled: translate || panel === "ask" || panel === "dict",
    aiProvider: "ollama", ollamaModel: "offline-sample", translateTargetLang: article.target || "zh-CN",
    optTheme: theme.endsWith("dark") ? "dark" : "light", themePresetKey: theme.startsWith("platinum") ? "platinum" : "",
    mdFontFamily: q.get("font") === "serif" ? "serif" : "sans",
    pbp_font_tier: q.get("font") === "large" ? 2 : 0,
    md_preview_data: { markdown: markdown ?? "", title: article.title, lang: article.lang, math: !!article.math,
      source: "local", url, baseUrl, ts: Date.now(), tags: [], contentHtml, tokens: 0 }
  };
  const mock = pbpChromeMock.install({ storage: { local }, messages: sampleMessages, uiLanguage: "zh-CN" });
  mock.onSendMessage(() => ({ ok: false, error: "offline" }));
  // Only the packaged export styles are readable. Never forward a miss to the network.
  const styles = new Map(sampleStyles.map(([path, css]) => [chrome.runtime.getURL(path), css]));
  window.fetch = async (url, options) => {
    if ((options?.method ?? "GET") !== "GET" || !styles.has(url)) throw new TypeError("Offline sample");
    return new Response(styles.get(url), { headers: { "Content-Type": "text/css" } });
  };
  // An article link can point at a footnote or heading. No external navigation.
  document.addEventListener("click", e => {
    const link = e.target.closest("a[href]");
    if (link && !link.getAttribute("href").startsWith("#")) e.preventDefault();
  }, true);
  history.scrollRestoration = "manual";
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));

  async function fill(st, lines, start, end) {
    const seed = resume ? {} : null;
    // Each paragraph in the translation corresponds to a work item. Images,
    // display math and top-level fences keep their original block numbers.
    for (let i = start; i < end; i++) {
      const w = st.work[i];
      const text = pbpAiShield(lines[i]).text;
      if (!pbpTrPlaceholdersConserved(w.shielded.text, text)) throw new Error("请核对第 " + w.n + " 段的链接和占位符。");
      _pbpTrFill(st, w, text);
      if (seed) seed[w.hash] = text;
    }
    _pbpTrSetStatus(st, end === st.work.length ? "done" : "partial");
    _pbpTrShowViewToggle(st);
    if (seed) await pbpTrCacheSet(st.url, st.target.code, st.modelKey, seed, st.account);
    document.documentElement.dataset.filled = String(end);
  }

  async function prepare() {
    await _pbpReaderBoot;
    const view = document.getElementById("rendered-view");
    const blocks = view.querySelectorAll("[data-pb]");
    if (!blocks.length) throw new Error("阅读器未生成正文段落。");
    let later;
    if (local.previewAiEnabled) {
      for (let i = 0; i < 120 && (!_pbpAskState || (translate && !_pbpTrState?.workReady)); i++) await frame();
      if (!_pbpAskState) throw new Error("阅读面板未就绪。");
      _pbpAskSetOpen(panel === "ask" || panel === "dict", panel === "dict" ? "dict" : "ask");
    }
    if (translate) {
      const st = _pbpTrState;
      if (!st) throw new Error("翻译视图未就绪。");
      await st.workReady;
      // A preset supplies translations even on a real cache miss. Ask for
      // their source mapping explicitly, without starting a translation run.
      await _pbpTrEnsureWork(st);
      later = await preset(st, blocks);
    }
    await document.fonts.ready;
    await frame();
    const position = resume ? null : q.get("position");
    if (position === "middle" || position === "far") {
      const orig = blocks[Math.floor(blocks.length * (position === "middle" ? .5 : .72))];
      const tr = orig.nextElementSibling;
      const target = tr?.matches(".pb-tr") && document.body.classList.contains("tr-only") ? tr : orig;
      pbpScrollArticleTarget(target, { block: "start" });
    }
    document.documentElement.dataset.sample = id;
    if (later) {
      await new Promise(resolve => setTimeout(resolve, 3000));
      await later();
    }
  }

  async function preset(st, blocks) {
    const lines = id === "long" ? jumpArticle(count, true).split("\n\n") : article.translation;
    if (lines.length !== st.work.length || (resumable && lines.length !== blocks.length)) {
      throw new Error("请核对译文与阅读器的段落数。" + [lines.length, blocks.length, st.work.length].join(" / "));
    }
    const end = progress === "half" || progress === "later" ? Math.floor(lines.length / 2) : lines.length;
    // Never overwrite a restored view or fill a partial hit on open.
    // A delayed preset can resume its second half after an interruption.
    if (resume && (st.status === "done" || st.status === "partial")) {
      document.documentElement.dataset.filled = String(st.work.filter(w => w.n in st.trMd).length);
      if (progress === "later" && st.status === "partial") return () => fill(st, lines, end, lines.length);
      return;
    }
    await fill(st, lines, 0, end);
    _pbpTrSetMode(st, resume ? "bilingual" : q.get("view") || "original", false);
    if (resume) {
      await pbpTrViewSet(st.url, { mode: st.mode, lang: st.target.code }, st.account);
    }
    if (progress === "later") return () => fill(st, lines, end, lines.length);
  }
  window.addEventListener("load", () => prepare().catch(error => {
    const message = document.createElement("p");
    message.setAttribute("role", "alert");
    message.textContent = "样本加载失败。" + error.message;
    document.body.replaceChildren(message);
    document.documentElement.dataset.sample = "error";
    console.error(error);
  }), { once: true });
})();
