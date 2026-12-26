# Bookmark Enhanced 项目约定

根工作区供 Chrome 直接加载，禁止切分支或写未跟踪的报告。隔离施工用外部 worktree `~/.local/share/pbp-worktrees/`，QA 报告写到 `~/.local/share/pbp-qa-report/`。零依赖，不引入框架或构建工具，不做任务外功能、重构或文档。

开工先读 `.agents/guide.md` 中的开发约定及协作边界。设计与文案改动须先读其中对应章节。改文件前逐个运行 `node scripts/rules-for.mjs <仓库相对路径>`，读取输出的全部规则，再核对文末任务索引。路径可同时命中多份规则。不要假定客户端会自动注入。提新功能、评审、审计或做一次性迁移前先读决策与临时事项两册。

## 存储与同步边界（摘要）

唯一权威表述在 `.agents/rules/storage-sync.md`，改存储路由、同步、备份、书签连接或离线队列前先读。最要紧的几条：

- 三条通道：Chrome Sync 只放普通设置（`optSyncEnabled` 是每设备 local 开关；凭据仅在 `syncApiKeys=true` 时随 sync）；Google Drive 只同步个人资料库的生词、高亮与笔记、完整 AI 词条及补充、Ask 问答记录（`drive.appdata`，不接管设置、凭据）；手工 JSON schema v3 是明文文件，凭据两端默认关、fail-closed。
- 凭据（API key / token / password / 导出目标）不能硬编码，默认存 `chrome.storage.local`；缓存、大对象、瞬态状态一律 local，sync 写后检查 `lastError`（均由 `scripts/hard-rules-lint.mjs` 静态门把关）；离线队列禁止保存 token。
- 个人资料库 owner（`personalLibraryAccount`）与书签连接身份分开；本机实际保存到的服务是只存 local 的 `bookmarkServiceActive`，读取一律经 `pbpReadSettingsWithSecrets`。

## 跨领域安全铁律

- **Pinboard 账号隔离**：所有 Pinboard v1 请求（`auth_token` 认证）在实际 dispatch 前原子重读有效凭据；同用户名 token 轮换时用新 token 重写请求，登出或跨用户名切换时取消且不得发网。账号数据派生的 cache / message / preview payload / 持久任务必须携带非秘密 owner，并在读取、异步回写、UI 提交时逐次校验 owner。
- **网络端点与 host 权限**：required host 仅 Pinboard；Karakeep / linkding / AI / Jina / Wayback / Gist / Webhook / Notion / Free Dictionary / 欧路、AnkiConnect 精确回环 origin（`127.0.0.1:<端口>`，端口在设置里可改、默认 8765）、YouTube/B 站字幕（www.youtube.com / api.bilibili.com；**首次**由视频页预览内的「启用字幕并加载视频」点击申请精确 origin；授权后打开视频页预览即自动抓取——字幕即正文的产品语义，自动路径仅 `permissions.contains` 判定绝不 request。YouTube 优先注入用户已开的 www.youtube.com 标签页 same-origin 取数——页内自带登录与 PO Token 语境，扩展页跨站 fetch 被 LOGIN_REQUIRED 常态拦截；无标签页时回退扩展页 fetch，仅该回退受 `mdVideoUseLogin` 控制，默认开；B 站三个字幕 API 以登录态 credentials:include 调用；**B 站播放进度**走 `player.bilibili.com` 精确 origin——与 api.bilibili.com 同一次点击申请，授权后 md-video.js 用 `scripting.registerContentScripts` 注册 `bili-player-bridge.js` 到该 origin 的所有 frame，脚本在预览页以扩展 origin 握手前完全静默，只回传 currentTime/状态/时长并执行 seek/play/pause/rate；caption 的 `contains` 门只看 api origin，早期只授过 api 的用户由工具条「启用播放跟随」按钮补授）与 Batch 所选站点，以及**内嵌框架抽取**（顶层文档无正文而存在单个占视口 ≥40% 的跨源 https iframe 时，阅读器错误态给「授权并重试」按钮，点击才请求该帧精确 origin，随后以 `allFrames` 重抽取；`sandbox` 无 `allow-same-origin` 的帧不作候选）——**首次授权**一律只能来自直接用户动作请求当前精确 origin。**YouTube 播放器经本项目自有 Pages 中继页内嵌**（扩展页不发 Referer，YouTube 播放器因此拒载；中继页是 iframe，与封面图 `i.ytimg.com` 同属子资源，均不需 host 权限）。后台/自动路径只做 `permissions.contains`，禁止运行时申请 wildcard。可配置端点必须 HTTPS，HTTP 仅允许字面 `localhost` / `127.0.0.1` / `[::1]`；LAN/public HTTP、凭据 URL 与无权限请求一律阻断并保留配置。升级时一次性清理 legacy all-sites grant。
- AI 请求统一走各 provider 的 chat completion 接口（关思考方言勿凭记忆改，见 rules/ai-providers.md）。
- Defuddle 在 popup 打开时**懒注入**；site-rules.js 与其成对注入且**先于** Defuddle 运行（命中站点规则即短路）。
- **新增任何数据出口**（新 API 调用、新导出目标、新 AI 触发面）必须同步 privacy.md 的 Network Requests / Permissions / Third-Party 三处；发版文档硬门会拦（见 release skill）。

## MV3 铁律（摘要）

全文在 `.agents/rules/mv3.md`（改 background.js / manifest / SW 模块 / content script 前必读）。跨文件适用的三条：

- **SW 无持久状态**：30s idle 即终止、全局变量清空；状态落 chrome.storage，每个 handler 开头重读。监听器与 importScripts 只能在 SW 顶层同步执行。
- **optional permission 的 API 在调用点现取**（如 `chrome.identity`），不在顶层或默认参数里捕获。
- **吞异常必须留痕**：把平台 API 异常折叠成产品错误码前，先 `console.warn` 出 `error.name` / `error.message`（不含 token、邮箱、生词内容）。

## UI 性能铁律：字体回退与图标（摘要）

popup / options / library 的 UI 文本不能回退到慢字体：字面 emoji/dingbat 一律换内联 SVG（唯一例外 `×`），CJK 与等宽字体栈要先列快字体，图标只从 Lucide v0.525.0 取。全文与图标语义契约在 `.agents/rules/ui-fonts-icons.md`，改任何 UI 文本、CSS 或图标前必读。

## 测试与夹具

- tests/ 全部 file:// 直开、不依赖构建；改逻辑同时跑对应测试页。
- 新测试加载真实文件并用 `tests/fixtures/chrome-mock.js`，不再按标记切源码（切片锚点有只减不增的基线）；没被测试跑过的函数用 `node scripts/coverage-report.mjs` 查。细则见 `.agents/rules/audit.md`。
- **按影响范围验证**。日常先看 `node scripts/audit.mjs --changed --plan`，补齐前置和未映射路径。跨领域、影响不明、合入和发版保留完整验收。同一批重测只由主代理安排，审查者先读同一份结果。不同任务分开报告目录，同机错开浏览器和导入。新专项预计持续 10 分钟以上或反复大规模写库，先报告小样本成本与总预算，获确认再扩跑。详见 `.agents/rules/audit.md`。
- **测试产物放仓库外**：用户的 Windows Chrome 直接把仓库根目录当作已解压扩展加载，仓库里的文件越多，Chrome 启动越慢。2026-11-05 实测：仓库约 12.6 万个文件，其中 11 万个是测试报告，Chrome 启动约 128 秒后才出窗口。截图、渲染与审计报告、真实测试留证一律写到 `$PBP_QA_REPORT_DIR`（默认 `~/.local/share/pbp-qa-report`）。qa-drive、readme-shots、cws-shots 默认已写到这里；`audit.mjs --report` 也别指向仓库内；新脚本读同一个变量。已归档的 dict-* 真实测试驱动按指纹锁定，仍写到仓库内的 `.qa-scan/report/`，跑完那一轮就把留证移到上面的目录。`.qa-scan/` 只放工具依赖与宣传片工程，仓库内文件数保持在约 2 万以内（`find . -type f | wc -l`）。
- **远端 API 响应夹具按真实抓包/官方 schema 手写，禁止用写入侧构造器生成**——「我和我自己一致」的自测全绿仍会真机 corrupt（2026-07 Drive 事故）。补纯函数谓词的单测不构成修复，runner 路径的夹具本身必须换成服务端形状；校验器越严（精确 key 集合 / 派生字段相等 / canonical 重序列化），这种自洽假安全感越强。夹具默认值用 `=== undefined` 判定，`||` 会吞掉 `""` 这类合法边界值。
- 断言要泛化到类别而不是枚举实例；新增或审查断言先问「这条检查漏判的最简单反例长什么样」，别只问「现在能不能过」。
- 「这个东西有没有被处理」的判定，要从程序真实消费的数据结构（注册表、Set、导出清单）拿答案，别退回源码文本 grep——注释与字符串字面量会击穿它（实例见 rules/theme-factory.md）。

### 真实 AI API 测试（必须明确授权）

- **任何真实 AI API 测试都必须事先取得用户明确授权。** 开发、修复、模拟测试的授权，或本机已有 Key，均不代表允许真实调用。授权、预算、`.env` 与留证的完整约定在 `.agents/skills/live-ai-test/SKILL.md`，任何真实调用前先读。

## Theme Factory（改主题源 / 三份 UI CSS / pinboard-themes.js 前必读 rules/theme-factory.md）

15 套站点主题与扩展三表面（popup/options/library）主题均由 `docs/theme-surface/` token-driven 生成。**唯一工作流**：改 `composers/*.mjs` 或 `pilots/*.tokens.json` → `node docs/theme-surface/tools/sync-all.mjs` → commit。**禁止手工编辑** `pinboard-themes.js` 与三份 CSS 里的六个 `@generated:*` 区——pre-commit（含 css-region-audit / handedit-audit 的 8 道门）会拦截，但 `ui-token-coverage` 与 `contrast-audit` 只在 sync-all / verify.sh 里，改生成区前必须手动跑一次。组件原语 generated，页面级布局与间距 token 的 `:root` 定义手写。规范：COMPONENTS.md；新主题：NEW_THEME.md。pinboard.in 站点主题只修不加（2026-11-10 用户裁决，2026-11-19 Platinum 为唯一特例），不再新增预设。

## 提交、发布与对外文案

- **提交**用英文 Conventional Commits。修改 UI 消费侧文件后运行 `node scripts/ui-consumer-lint.mjs --file <路径>`。pre-commit 按文件分组，禁止 `--no-verify`。完整验证用 `bash scripts/verify.sh`。
- **发版**：bump / push / release.sh、发版文档硬门、打包规则、扩展 ID 分层、ZIP smoke 与钩子分路详情都在 `.agents/skills/release/SKILL.md`。`bash scripts/release.sh` 只有带 `--build-only` 时不发布，其余任何运行都会直接发布。发版分两条线（2026-11-10 用户裁决）：GitHub release 随时发；商店两到四周提交一版，候选版先自己用满三天再提交。
- **对外文案**只讲核心，短句说明用户能做什么。面向用户的文案和 README 须按语言改写并同次提交各份镜像，详见开发参考及本页索引。

## 临时事项

有到期日的一次性迁移与清扫登记在 `.agents/registers/expiring-items.md`，到期日由 docs-lint（verify.sh / CI）检查：超期 14 天内 WARN、超过 14 天 FAIL。新增一次性迁移时在那里登记。

## 登记册

以下五份登记册放在 `.agents/registers/`，格式由 `scripts/registers-lint.mjs` 检查（pre-commit / verify.sh / CI）。

- `.agents/registers/decisions.md`：用户拍过板的取舍和否决过的方案。提新功能、做评审或审计前先读，里面列出的事不要再当新建议提。派子代理做评审时，把相关条目写进提示词。只记用户明确做的裁决。
- `.agents/registers/acceptance-debt.md`：要人在真实环境里做的检查。每条有到期日，发版时 `scripts/release.sh` 会列出来，有过期的就中止，加 `--accept-debt` 才继续。过期超过 14 天 CI 会红，这时 `--accept-debt` 也没用，只能清账或改到期日。
- `.agents/registers/flake-ledger.md`：时过时不过的测试。重跑后通过也要记一行，同一个用例第二次上榜就必须根治或隔离。
- `.agents/registers/store-ledger.md`：商店的提交记录和后台数据。用户说了提交、过审、被拒或报了后台数字，就记一行。往商店提交前跑 `node scripts/registers-lint.mjs --store-check <版本>`。
- `.agents/registers/freshness-ledger.md`：每个服务商的默认模型和每个远端服务夹具，上次对真实服务核实的日期。改默认模型时同时改这一行，lint 会拦。拿真实服务核实，每次都要用户明确授权。

## 规则与技能索引

无论客户端是否自动匹配，改文件或执行任务前须按下表读取对应规则、技能和登记册。


| 改这些文件 / 做这件事 | 必读 |
|------|------|
| scripts/settings-schema.mjs、shared.js、background.js、options.html、options.js、options-backup.js、export-targets.js、bookmark-services.js、popup.js、popup-offline.js、popup-batch.js、md-bookmark.js、tag-gov.js、tag-gov-save.js、vocab-store.js、vocab-gdrive.js、notes-sync.js、notes-gdrive.js（设置项契约 / 存储路由 / 同步 / 书签连接 / 离线队列） | `.agents/rules/storage-sync.md` |
| background.js、manifest.json、SW 用 importScripts 载入的数据模块（bookmark-services / vocab-store / notes-sync / dict-archive / ask-archive 及其 *-gdrive.js、restore-points.js、wayback.js）、pinboard-style.js、pinboard-sort.js、bili-player-bridge.js | `.agents/rules/mv3.md` |
| 四个表面 HTML/CSS、platinum-controls.css、platinum-responsive.css、popup.js、popup-*.js、options.js、options-*.js、library.js、library-*.js、listbox.js、shared.js、md-*.js（UI 文本、字体栈、图标） | `.agents/rules/ui-fonts-icons.md` |
| 四个表面 HTML/CSS、platinum-controls.css、platinum-responsive.css、shared.js、listbox.js、ui-vocabulary.json 与基线（新增任何 UI 元素；library 运行时创建值盒子的 library.js / library-vocab.js / library-notes.js 也要先读） | `.agents/rules/ui-primitives.md` |
| docs/theme-surface/**、popup.css、options.css、library.css、platinum-controls.css、platinum-responsive.css、pinboard-themes.js、render-audit 家族（ui-render-audit / audit-render-scenarios / render-audit-ledger / checklist / known-failures）、ui-contract-tests、md-preview-contrast-tests、theme-*-tests | `.agents/rules/theme-factory.md` |
| scripts/audit*.mjs、tests/audit*-tests.mjs、tests/popup-autosize-tests.mjs、scripts/reader-samples.mjs、tests/reader-samples-*.mjs、tests/fixtures/reader-samples/**、qa-drive、qa-session、ecdict-import-perf、perf-cold-sample、ci-fonts、verify.sh、.qa-scan/run-test.mjs、slice-anchor-lint、coverage-report、tests/fixtures/chrome-mock.js（选审计场景、`--font=ci`、新测试怎么写） | `.agents/rules/audit.md` |
| vocab-store.js、vocab-gdrive.js、notes-sync.js、notes-gdrive.js、options-vocab.js、library-vocab.js、library-notes.js、md-highlight.js、anki-connect.js、eudic-sync.js、vocab-send.js | `.agents/rules/vocab-sync.md` |
| vocab-gdrive.js、notes-gdrive.js、dict-archive-gdrive.js、ask-archive-gdrive.js、options-vocab.js、library.js、background.js、tests/ 下的 vocab-gdrive-tests.html、notes-gdrive-tests.html、options-drive-sync-tests.html、drive-scopes-tests.html、drive-migration-tests.html（连接层 / 身份缓存 / 错误码 / OAuth / 权限） | `.agents/rules/drive-sync.md` |
| dict-archive.js、dict-archive-gdrive.js、ask-archive.js、ask-archive-gdrive.js、library-ask.js | `.agents/rules/archive-sync.md` |
| md-preview.*、platinum-controls.css、platinum-responsive.css、md-preview-theme-early.js、md-translate.js、md-ask.js、md-reader.js、md-highlight.js、md-ai-core.js、md-bookmark.js、md-skim.js、md-convert.js、md-epub.js、md-mermaid.js、md-export-send.js、md-video.js、md-dict.js、md-ocr.js、md-speech.js、md-vocab-echo.js、jina.js、site-rules.js、bili-player-bridge.js | `.agents/rules/md-preview.md` |
| md-dict.js、md-vocab-echo.js、ai-cache.js、library-vocab.js（查词界面） | `.agents/rules/dict.md` |
| dict-entry.js、dict-evidence.js、md-dict.js（AI 词条与补充的生成） | `.agents/rules/dict-entry.md` |
| dict-pack.js、options-vocab.js、md-dict.js、library-vocab.js（离线词典包） | `.agents/rules/dict-pack.md` |
| options-backup.js、export-targets.js（备份 schema v3 / 凭据 opt-in）、restore-points.js（还原点） | `.agents/rules/backup.md` |
| md-embed.js、background.js、zip-install-smoke.mjs（DNR 防盗链修复） | `.agents/rules/hotlink-dnr.md` |
| ai.js、popup-ai.js、options-connectivity.js（关思考与参数方言、popup AI 代理） | `.agents/rules/ai-providers.md` |
| ai.js、dict-entry.js（响应完整性、流式契约、任务输出要求、能力记录） | `.agents/rules/ai-response.md` |
| i18n.js、README*.md、_locales/**、docs/privacy.md、docs/index.md | `.agents/rules/l10n.md` |
| scripts/cws-shots.mjs、scripts/readme-shots*.mjs、docs/cws-assets/**、docs/screenshots/readme/**、.qa-scan/promo-video/**（商店图、README 图、宣传片） | `.agents/rules/promo-assets.md` |
| 发版、bump 版本、打 tag、release.sh、ZIP / CWS、弄清 pre-commit 分路 | `.agents/skills/release/SKILL.md` |
| 新增或升级主题预设、跨表面样式精修、排查 pinboard.in 页面或立体与平铺主题兼容 | `.agents/skills/theme-surface/SKILL.md` |
| 任何真实 AI API 调用或测试 | `.agents/skills/live-ai-test/SKILL.md` |
| 新增、改期或退役一次性迁移 | `.agents/registers/expiring-items.md` |
| 提新功能、做界面评审或审计、给评审类子代理写提示词 | `.agents/registers/decisions.md` |
| 留下要人验的事、清账、发版前看欠账 | `.agents/registers/acceptance-debt.md` |
| 测试重跑后才通过、处理 CI 抖动 | `.agents/registers/flake-ledger.md` |
| 往商店提交、记审核结果或后台数据 | `.agents/registers/store-ledger.md` |
| 改服务商默认模型，改或新增远端服务的测试夹具 | `.agents/registers/freshness-ledger.md` |
