# Bookmark Enhanced 开发参考

开工前先读根目录 `AGENTS.md`。本文中的路径均相对于仓库根目录，提交时由 `scripts/rules-lint.mjs` 核对。

## 项目概述

Chrome Extension (Manifest V3)，将当前页面保存到可选主服务 Pinboard、Karakeep 或 linkding（后两者无需 Pinboard 账号），支持多 LLM 提供商的 AI 标签/摘要/全文翻译/Ask-the-page 问答与 opt-in 要点提炼（skim）。md-preview 阅读器支持直接保存/编辑/删除所选服务的书签，完整 Ask 问答可连同引用单独导出或附在正文后；带划词高亮/笔记/搜索/专注模式、YouTube / B 站视频页的播放器+多语种字幕面板、在线词典与可选离线词典（CC-CEDICT 汉英、用户自备 ECDICT 英汉与多语言 Yomitan v3 包）；高亮、笔记、生词与已保存的问答集中在独立的「资料库」页（library.html，索引 + 详情平铺双栏）；生词、高亮、笔记、AI 词条归档与 Ask 历史由所有书签服务共用一个个人资料库，可按语言筛选、从查词结果选义保存并关联原形；支持完整 TSV 与可选多语言 Anki 笔记类型，保留原六字段导出，也可发送到欧路词典；连接 Google Drive 即同步生词、高亮、笔记及完整 AI 词条、补充用法和 Ask 问答记录。导出可 Send-to Obsidian/Notion/NotebookLM/Gist/Webhook，另有 Wayback 自动归档、标签治理和 15 套 pinboard.in 站点主题。功能全貌见 README.md。

阅读器可为新书签添加默认标签。书签已写入但详情刷新失败时，提示中仍要明确说明已保存，避免重复提交。标签合并与已有书签的处理见 `.agents/rules/storage-sync.md`。

显示名称为 **Bookmark Enhanced**（简体中文：书签增强）；仓库地址、扩展 ID、公钥/OAuth client、`pbp-*` 存储标识、默认 Anki 牌组与 Karakeep 稍后读列表识别标记保持兼容，不随品牌名更改。

## 技术栈

| 层级 | 技术 |
|------|------|
| 平台 | Chrome Extension Manifest V3 |
| 语言 | Vanilla JavaScript（无框架、无构建步骤、零运行时依赖——保持这一点） |
| 存储 | Chrome Storage API（sync + local）+ IndexedDB |
| AI providers | OpenAI / Anthropic / Gemini / DeepSeek / Alibaba Cloud Model Studio (Bailian) / MiniMax / OpenRouter / Groq / Mistral / Cohere / SiliconFlow / Zhipu (BigModel) / Moonshot (Kimi) / Volcengine Ark / BytePlus ModelArk / OpenCode Zen / Command Code / Ollama Cloud / Ollama (local)；另可添加多个 OpenAI / Anthropic 兼容的自定义端点 |
| 页面正文抽取 | Defuddle（vendor/ 本地化，懒注入）；备用 Jina Reader API / DeepSeek Fetch API；另有配 DeepSeek 或 Mistral Key 可用的 PDF/图片 OCR 导入（`md-ocr.js`）及配 DeepSeek Key 可用的查词发音/语音输入（`md-speech.js`） |
| 主题生产 | 自建 theme factory（`docs/theme-surface/`） |

## 目录结构（速览）

细节看各文件头注释与索引表里的规则；下表只给定位。

```
manifest.json / background.js   # MV3 配置；Service Worker（图标状态、书签检测、URL 缓存、storage 预热、DNR 防盗链、popup AI 代理）
popup.* + popup-{ai,batch,offline,tags,theme-early}.js       # 主弹窗（AI 标签/摘要、批量、离线兜底、标签补全、防 FOUC）
options.* + options-{connectivity,backup,vocab,theme-early}.js  # 设置页（联通测试、JSON 备份、生词设置侧）
library.* + library-{vocab,notes,ask}.js   # 资料库页（索引 + 详情平铺双栏，owner 隔离；library-ask.js 按文章与会话浏览、继续提问和删除 Ask 历史）；listbox.js 是 options/library 共用列表框
md-preview.* + md-*.js           # 阅读器及其子模块（含 md-ocr.js 本机 SHA-256 缓存 OCR 导入、md-speech.js 查词 TTS 与语音输入）；md-preview-theme-early.js 首帧明暗；bili-player-bridge.js 是 B 站播放器桥
vocab-store.js / notes-sync.js / dict-archive.js / ask-archive.js  # 四类个人资料的本机写边界；各自的 *-gdrive.js 是 SW-only Drive 同步；restore-points.js 是生词与高亮笔记的本机还原点
dict-pack.js / dict-entry.js / dict-evidence.js   # 离线词典包 / AI 词条与补充 / 原文用例检索
ai.js / ai-cache.js              # AI 调用核心（popup/options/library/md-preview 共载）/ 结果 IDB 缓存
bookmark-services.js / export-targets.js / anki-connect.js / eudic-sync.js / vocab-send.js  # Karakeep/linkding 适配（统一保存入口在 background.js）/ Send-to 注册表（纯层）/ 生词外发（本机 AnkiConnect / 欧路 OpenAPI；纯层，测试页可载）
shared.js                        # 共用设置读写（pbpReadSettingsWithSecrets / persistSettings）、书签字段与保存计划（pbpBookmarkFieldsFromPost / pbpResolveSavePlan）、个人资料库身份（pbpPersonalLibraryAccount）、阅读历史（pbpOpenReaderFromHistory）、OCR/语音缓存及 UI 工具（$id 等）
jina.js / i18n.js / tag-gov.js / wayback.js / site-rules.js  # 兜底抽取 / 多语言 / 标签治理 / 归档队列 / 站点适配器
pinboard-style.js / pinboard-sort.js / pinboard-themes.js    # pinboard.in 注入：主题 CSS（生成产物，勿手改）+ 标签热度排序
icons/  _locales/（9 locale）  vendor/（Defuddle 等，由 update-vendor.sh 同步）  README*.md ×9 / privacy-policy.md / LICENSE
tests/                           # file:// 直开的 HTML 测试页 80+ 套 + render-audit / ui-contract 等 .mjs（不入 release ZIP）
scripts/                         # 质量门：verify.sh（门的权威清单以其自身的阶段 echo 为准）/ pre-commit-hook.sh / commit-msg-hook.sh / ui-consumer-lint.mjs（编辑期）；发布链：bump-version.sh / release.sh / zip-install-smoke.mjs；工具：doctor.mjs（只读检查本机环境）/ setup-hooks.sh / update-vendor.sh / sync-runtime.sh / qa-drive.mjs / perf 与截图辅助若干
docs/                            # GitHub Pages（index.md / privacy.md / _layouts / assets / screenshots / cws-assets）；docs/theme-surface/ 主题工厂（composers/ pilots/ tools/ qa-harness/ snapshots/ + COMPONENTS.md / NEW_THEME.md / README.md）；docs/site-rules/ 站点适配器编写文档 + 调试脚本
docs/superpowers/ release/       # gitignored 本地产物（.qa-scan/ 仅 package*.json 与 run-test.mjs 入库）
```

## 开发约定

| 约定 | 说明 |
|------|------|
| 加载方式 | `chrome://extensions/` → 加载已解压的扩展，选择项目根目录 |
| 分支与 worktree | 根工作区供 Chrome 直接加载，不在其中切分支；隔离施工请建外部 worktree 到 `~/.local/share/pbp-worktrees/` |
| 无构建流程 | 直接编辑源文件、刷新扩展即生效（vendor/ 例外，走 update-vendor.sh） |
| DOM 查询 | 用 shared.js 的 `$id(id)`（记忆化）；**例外**：md-preview.html 虽加载 shared.js（供 SETTINGS_DEFAULTS/deobfuscate* 使用），但 `md-preview.*` 与 `md-*.js` 一律用原生 `document.getElementById` |
| 提示词模板变量 | `{{title}}`、`{{url}}`、`{{content}}`、`{{lang_instruction}}` |
| 书签缓存 | URL 书签状态 TTL 5 分钟 |
| Storage prime | 冷启动慢，靠 chrome.alarms 周期性预热 SETTINGS_DEFAULTS |
| 图标 | 工具栏 `pin-*` 分 default（未收藏）/ saved（已收藏）/ toread（待读）三套，商店与通知用 `app-*`；全部由 `node scripts/gen-icons.mjs` 生成，勿手改 PNG |
| Commit message | conventional commits（feat / fix / refactor / perf / docs / style / chore 等），英文；由 `scripts/commit-msg-hook.sh` + `scripts/commit-msg-lint.mjs` 门禁把关 |

## 设计精修工作流

- 设计技能 [make-interfaces-feel-better](https://github.com/jakubkrehel/make-interfaces-feel-better) 与 [Impeccable](https://github.com/pbakaus/impeccable) 自 2026-10-02 起为用户级安装（`~/.agents/skills`，Claude Code 与 Codex 共用，由本机更新脚本跟随上游维护），不再随项目安装或锁定版本。
- 采用 Impeccable 的 Operate 模式审视 popup/options/library，Read 模式审视阅读器；先检查实际界面的任务路径、层级和边界状态，再按 polish 工作流修正，最后用 make-interfaces-feel-better 检查排版、状态、图标、动效与性能。已有主题与 `COMPONENTS.md` 是设计依据。
- 开发审计先用 `node scripts/audit.mjs --changed --plan` 检查影响推荐，再按 `--surface` / `--scenario` / `--kind` 与所需语言、窗口、主题等维度执行；popup、options、library、reader、site、background 均可选择。复用 `qa-drive` 隔离夹具，只检查受影响流程；纯逻辑修改选择逻辑/契约检查，不机械截图无关页面。推荐是有理由的保守估计，跨界面流程与共同前置由场景注册表保留；规则及例子见 `.agents/rules/audit.md`。改完执行对应编辑期 lint、必需主题只读门与所选渲染门；检测器结合截图判断，不因通用建议改动已裁决的设计。
- 阅读器试读用 `node scripts/reader-samples.mjs`，打开输出的 `index.html`。正文排版、双语和导出改动可用 `node scripts/audit.mjs --scenario=test.reader-samples` 回归。样本选择见 `.agents/rules/audit.md`，阅读位置、译文缓存和导出约束见 `.agents/rules/md-preview.md`。
- 本项目的快 CJK 字体栈、Lucide stroke 2、控件阶梯、主题 token 与冷启动要求优先于技能的通用字体、40/44px 命中区、按压缩放或装饰动效建议。高频操作保留即时反馈；不引入运行时依赖、远程字体或首屏入场动画。

## 对外文案

- **对外材料只讲核心（用户已反复强调，2026-11-05 第五次）**：README×9、`docs/index.md`、商店描述（`docs/cws-assets/store-descriptions.md`，由 README 生成）以及宣传图和视频，都写给潜在用户看。只写核心功能，每个功能一句话，最多两句。实现细节、选项名、数字规格、边界条件、试点功能和操作步骤都不写，这些放在设置页提示或 release notes 里。新功能默认不进 README：能并进已有条目就并，只有本身就是卖点时才单列一条。docs-lint 会检查条目数和每条长度；超限时删内容，不许调阈值。子代理写这些材料时，要把这一条原文写进它的提示词。
- **用户看得到的文字都要说人话（2026-11-05 用户要求）**：适用于界面标签、设置提示、错误与状态信息、README、商店文案和宣传材料。
  - **写法**：用短句和常用词，直接说用户能做什么、会发生什么。不解释实现原理。
  - **不要 AI 腔**：不用破折号串句子，不用「无缝」「赋能」「不仅……还……」这类套话，不硬凑三连，不做宣传式拔高。
  - **设置页不配大段说明**：每个开关、输入框默认不配说明，标签本身说清楚就够。只有用户不知道就会出错、丢数据或多花钱时，才加一行提示。更长的说明放进 ? 帮助，分类规则见 `tests/options-hint-policy.json`。
  - **自查**：写完或改完，英文用 `humanizer` skill 检查，中文用 `humanizer-zh`，其他语种按 `content-l10n` 重写。子代理写这类文字时，要把这一条原文写进它的提示词。
- **用户可见文案 / README 改动**：×9 locale 逐行镜像、同 commit 更新；按目标语言重写而非翻译——细则见 rules/l10n.md。

## 协作与范围

### 期望你主动做的

- 发现 JS 中的类型隐患和潜在 Bug（null 判断、异步错误处理）
- 指出 Chrome Extension API 的使用限制（MV3 Service Worker 生命周期）
- 补充缺失的 try/catch，尤其是 fetch 调用和 chrome API 调用
- 改主题时走 composer + sync-all + lint 链路，不动 `pinboard-themes.js`

### 不希望你做的

- 不要将项目迁移到框架或引入构建工具（保持零依赖）
- 不要过度拆分文件（当前结构是刻意为之；隔离脚本上下文间允许少量重复，不强行抽公共模块）
- 不要添加未要求的功能
- 不要主动创建文档文件
- 不要在 `pinboard-themes.js` 里手工加 CSS 规则
- 不要 `--no-verify` 绕过 pre-commit
