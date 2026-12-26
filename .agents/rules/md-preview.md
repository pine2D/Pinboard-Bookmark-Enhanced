---
trigger: glob
globs: "md-preview.html, md-preview.css, platinum-controls.css, platinum-responsive.css, md-preview.js, md-ai-core.js, md-translate.js, md-ask.js, md-highlight.js, md-reader.js, md-skim.js, md-convert.js, md-epub.js, md-mermaid.js, md-export-send.js, md-video.js, bili-player-bridge.js, md-bookmark.js, md-dict.js, md-ocr.js, md-speech.js, md-vocab-echo.js, jina.js, site-rules.js, md-preview-theme-early.js, tests/md-preview-contrast-tests.mjs"
---

# md-preview 阅读器深水区

## 全文翻译（md-translate.js）

block 切分 → `pbpAiShield` 占位符 `⟦C/L/I/M/T\d+⟧` 屏蔽代码/链接/图片/数学 → JSON `{translations:[{id,text}]}` 流式 → 块 hash 缓存。三条不变量勿破坏：

1. **占位符守恒门**（`pbpTrPlaceholdersConserved`，硬）+ 长度比（软）二者皆过才 fill；
2. glossary = 用户表 ∪ 自动抽取（**用户优先**）按批命中裁剪注入；
3. 抽取/缓存任何失败必须 **degrade 不阻断**翻译。

长文打开或换篇时先查本地译文。未命中时只检查到第一个可译块，整篇没有可译内容才移除翻译栏。`workReady` 表示打开时的检查和自动回放已结束，队列可能仍为空。主动翻译在权限检查后按需准备队列，准备期间允许停止，换篇不得自动发起请求。`_pbpTrBuildWork` 分批运行，跳过的块也计入时间预算。

回放缓存前核对文章版本、账号、模型和目标语，按原文块号更新译文与高亮。公式或代码渲染替换了文本节点时，只重建该块的高亮范围。改分段、图注或占位符时，用已有译文检查 `pbpTrBlockHash` 是否仍能命中，避免排版调整使缓存失效。

`md-translate.js` 顶段保持纯（无 DOM/chrome/fetch，供 `tests/md-ai-tests.html` file:// 加载）。

## 三态视图与单键契约

`v` 严格按原文 → 双语 → 仅译文 → 原文循环，不保存「上次非原文模式」；`t` 与翻译按钮共用启动路径，`d` 与 `e` 共用选区捕获，`h` 与 `1-5` 共用高亮路径。切换前记录逻辑块 `n`、阅读侧 `side` 与块内比例 `frac`，切换后以 `behavior:"instant"` 恢复对应位置；View Transition 只处理短暂透明度变化，不能驱动滚动。reduced-motion 或无 `startViewTransition` 时直接恢复，位置正确性不得依赖动画。

字号、窗宽变化或上方译文迟到时，按当前阅读点补偿布局变化。`pbpReaderFollowReadingPoint` 只保留最近一次跟随，用户开始滚动或按键时就停止。重开双语文章要分别在原文侧和译文侧验证，尤其要检查译文回放完成后是否又跳回原文。

## 图注、导出与打印

- `pbpMarkFigureCaptions` 在原文和译文中标记图注，保留阅读器的正文块和普通强调。导出时再组合 `figure` / `figcaption`。检查嵌套列表、引用与论坛评论，双语图注共用一张图。
- 复制 HTML、下载 HTML 或 EPUB 时，`captureExportJob` 在首次异步等待前记录当前视图。双语和仅译文通过 `_pbpTrReadingView` 在惰性文档中复制、整理正文，保留原译配对、标题锚点、行内语言方向和 Ruby 注音。图片仍按导出选项处理，正文仍经 DOMPurify 清洗。原文和 Markdown 下载、发送沿用各自的 Markdown 路径。
- 阅读器和独立 HTML 的打印规则分别在 `md-preview.css` 和 `md-convert.js`。长公式先在可断处换行，仍超宽时通过 `scroll-state` 显示可折行的 TeX。Chrome 131、132 不支持这一步。验收时检查 A4 PDF 中的公式末项、窄表格内的短公式、代码末行和跨页表头。

## explain-pop 会话与焦点

默认宽度（480px，视口两侧留 16px）、尺寸预设与拖拽调大小（`_pbpDictWindowSize`）、固定状态和拖动位置由查词、解释、翻译三动作共用，只在当前页面会话有效，不写 storage。只在 closed → open 时记录焦点来源，固定重入和动作切换不得覆盖；Esc 或关闭按钮仅在焦点仍位于弹层内时恢复到仍连接且可见的来源，并使用 `preventScroll`。来源失效时临时借用当前可见阅读块的 `tabindex="-1"`，blur 后清理；外部点击若已把焦点移到弹层外，不得抢回。

## 其他

- skim 要点层是设置 opt-in，默认**关**（生成花 token）；vocab-echo 生词再现（`dictEchoEnabled`）默认**开**（不花 token，CSS Custom Highlight 点状下划线）。
- md-highlight.js：五色划词高亮 + 笔记 + Notebook 面板；高亮必须在重渲染/翻译切换后按锚定恢复。
- md-epub.js 顶段是纯层（zip/OPF/nav/XML 转义，无 DOM/chrome，测试页可载）；运行时 XHTML 序列化与 DOM 派生目录在 `pbpBuildEpub`。
- 阅读视图**不提案正文/译文的 hover 触发浮层交互**（2026-07-04 用户真机反馈否决，历史上 tr 悬停气泡被点名全删）；唯一获准例外是 2026-12-04 用户拍板的达标大图悬停/聚焦显式识图角标 `#pb-img-explain-btn`（挂载于 `document.body` 的单个 `popover="manual"`，对 `#rendered-view` 零 DOM 改动）。
- **明暗与主题外壳解析模型**（2026-08-25 建立，2026-11-20 增补 Platinum 外壳）：`pbpResolveReaderScheme` = 页内覆盖（`pbp_color_scheme`，local、按设备，「Aa」面板第三行）＞ 视频默认深色（`mdVideoDarkScheme`，仅 video-mode）＞ 全局 `optTheme`；`pbpResolveReaderChrome` 仅在开启跟随（`optPopupFollowTheme !== false`）且 `themePresetKey === "platinum"` 时挂载 `html[data-reader-theme="platinum"]`，阅读器不套其余站点预设。`md-preview-theme-early.js` 是两者的 verbatim twin，靠 `pp-theme` / `md-preview-scheme` / `md-preview-video-dark` / `pp-theme-preset` / `pp-theme-follow` / `md-preview-width` 六个 localStorage 镜像 + opener 附加的 `video=1` URL 参数在首帧前解析——改任何一侧必须同步另一侧。`md-preview.css` 的 `::selection` 必须作用于全页（含侧栏、Ask、查词弹层与要点区，不得窄化到 `#rendered-view`），阅读器及 `platinum-controls.css` 主题覆盖统一由 `tests/md-preview-contrast-tests.mjs` 在编辑期与提交期强制校验 AA 对比度。settings 类 `storage.onChanged` 一律经 `pbpSettingsAreaName()` 过滤非本机路由的 area，并在 `optSyncEnabled` 切换时整组重读。
- `md-convert.js` 是 marked→DOMPurify 的单点 sanitize 中枢；导出与 frontmatter/byline 都走它。
- **最近预览历史**（`PBP_READER_HISTORY_KEY` / `pbp_reader_history`）：`chrome.storage.local` 本机环形队列（上限 25 条，归入 `pbpIsNeverClearKey`），跳过无痕标签页与含凭据 URL，只存 URL、标题、站点名、抽取引擎、视频标记、时间与槽位键，不存正文与账号字段。打开菜单只读本机元数据；点击条目走 `pbpOpenReaderFromHistory`，优先聚焦槽位仍在的存活阅读器标签页，失效时仅在该次点击动作里按需申请文章精确 origin（或 `https://r.jina.ai` / `https://api.deepseek.com`）并挂 `historyReopen` 重抽；`md-preview.html` 槽位失效时渲染带匹配卡与最近列表的 `.es-history` 空态。

## 阅读器身份与正文生命周期

预览存储槽的 `account` 属于书签连接，同槽的 `tags`、`description`（备注）和 `bookmarkDraft` 随连接更换一起清理。阅读器内用 `bookmarkAccount` 表示该连接，用 `libraryOwner` 表示高亮、词典和 Ask 的个人资料库归属。首次渲染事件的 `detail.account`、资料库身份变更事件 `pbp:account-changed` 都传资料库归属；书签栏从渲染事件的 `detail.bookmarkAccount` 或 `pbp:bookmark-account-changed` 的 `detail.account` 取得书签连接。导出时核对两者。真实交接用例见 `tests/bookmark-service-runtime-tests.mjs` 的 `readerHandoffAccountChecks`。

- **首次打开**。等待阅读器的 defer 脚本装配完成，`md-preview.js` 发一次 `pbp:rendered`。`md-ai-core.js` 为正文段落建索引，各功能绑定本页监听器，书签栏检查当前连接下的书签。
- **原位替换正文**。字幕换轨、字幕标点修正或首次加载字幕替换旧正文时，`_applyArticleCommit` 先递增 `revision`，同步发 `pbp:article-will-replace`。`md-highlight.js` 趁旧编辑框还在，读出笔记并送入写入队列。随后替换正文，重建目录和段落索引，在 `finally` 发同一版本的 `pbp:article-replaced`。高亮重新定位，Ask 保留问答并把旧段落引用标为失效。整个替换沿用已绑定的监听器。换轨回归用 `tests/md-ai-tests.html` 中的 `T4 ask: citations after a replacement` 与 `T5 highlight: article replacement`，笔记写入见 `tests/md-highlight-commit-tests.html`。

## 视频面板（md-video.js）

- 纯层/运行时分界见文件头注释；纯层含注入 YouTube 标签页的页函数 `pbpYtDomTranscriptInPage`——`executeScript` 按源码序列化，它必须**闭包零引用**（只用页面全局与自身参数），并留在顶层供 `tests/md-video-tests.html` 在真实 DOM 上直接跑。
- YouTube 救援链顺序由 `pbp_video_tier_youtube` 缓存决定（上次成功层优先，`pbpVideoTierOrder`）；所有标签页注入经 `queueTabInjection` 串行，并持 90s tap lease；注入前后都要做 videoId 守卫（标签页可能已 SPA 导航到别的视频）。
- **`readyState=complete` 不等于 SPA 水合**（2026-08-26 真机：`ytd-watch-flexy` 比 complete 晚 20 余秒）。DOM 层先用 playerResponse 判有无字幕轨，再等 `ytd-watch-flexy` 出现（默认 20s）才找转录入口；三种 trace 语义分明：`video has no caption tracks` / `page not hydrated within Nms` / `no transcript entry in page`。取数标签页同视频内 `complete` 优先于 `loading`。
- 权限路径铁律在 AGENTS.md「网络端点与 host 权限」；自动路径只 `permissions.contains`，首次申请只能来自用户点击。

## Ask 持久历史

完成回答自动写 Ask 归档，保存失败只重试写入，不能再付费重跑；临时会话跳过持久化。新对话保留旧会话，删除单独确认并写同步墓碑。指定 askSession 已删除或不可用时，必须先开始新对话，不向旧 sessionId 发送新问题。模型上下文窗口与历史保留分离。
