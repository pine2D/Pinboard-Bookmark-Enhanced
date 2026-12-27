---
trigger: glob
globs: "scripts/audit*.mjs, tests/audit*-tests.mjs, tests/popup-autosize-tests.mjs, scripts/reader-samples.mjs, tests/reader-samples-*.mjs, tests/fixtures/reader-samples/**, scripts/qa-drive.mjs, scripts/qa-session.mjs, scripts/ecdict-import-perf.mjs, scripts/perf-cold-sample.mjs, scripts/ci-fonts-env.mjs, scripts/ci-fonts.conf, scripts/verify.sh, scripts/run-html-suites.mjs, scripts/flake-record.mjs, tests/verify-groups-tests.mjs, .qa-scan/run-test.mjs, scripts/slice-anchor-lint.mjs, scripts/coverage-report.mjs, tests/fixtures/chrome-mock.js, tests/upgrade-path-tests.mjs"
---

# 开发审计：按场景选择与 CI 字体环境

> 自 `theme-factory.md`《开发时按场景选择审计》与 `ui-primitives.md`《门在哪里响》的 CI 字体说明拆出（2026-11-05），原文未改。.agents/guide.md「设计精修工作流」指向这里。

## 开发时按场景选择审计

- 统一入口 `node scripts/audit.mjs`（也可 `bash scripts/verify.sh <筛选参数>`）；先 `--changed --plan` 看工作区含暂存改动的影响建议，或用 `--staged` / `--base=<ref>` 指定范围。计划不启动浏览器。没有参数时拒绝猜测范围；`verify.sh` 无参数及仅 `--all` 仍执行原全套 CI 门，不作为普通编辑的默认动作。
- `--surface=popup,options,library,reader,site,background,tooling`、`--scenario=<稳定ID或通配符>`、`--feature`、`--kind`；其他维度用 `--theme`、`--scheme`、`--locale`、`--viewport`、`--dpr`、`--font`、`--density`、`--state`、`--input`、`--fault`、`--data`、`--tier`。只接受场景实际支持的值，`--list` 可查支持轴；同轴并集、跨轴交集，随后补必需前置，非法/空组合直接失败。未提供的轴保留该场景原有覆盖，不自行缩成一个样本。
- `input`、`data`、`tier` 是已登记场景的分类标签：例如 keyboard、saved-history、smoke/matrix/journey；它们筛选真实交互/夹具，不额外生成输入方式或环境组合。`tier` 表示执行层次，阅读器字号仍由 density=default/large 选择。
- surface 是多值归属，选 reader 会包含真实依赖其他表面的 journey；需要单面流程时选具体 scenario，计划会展示其表面与前置。
- 例：`--scenario=qa.popup.login`；`--scenario=qa.options.layout.ai --locale=de --viewport=320 --scheme=dark --density=compact`；`--scenario=render.library.sweep.notes-color-menu` 会包含 notes-detail 前置；`--scenario=qa.reader.controls.ask --locale=de --viewport=360 --scheme=dark --density=large` 只运行 Ask 子流程。先加 `--plan` 审阅，移去它即执行。
- 影响推荐按消费者与功能估计，计划列明依据；`listbox.js` 对应 options/library，已证明仅新增图标时按新增符号使用方缩小范围，无法判定的共享改动明确扩大理由。推荐不是依赖分析证明，未映射输入会告警，需用显式场景补齐。已知纯逻辑改动用 `--kind=logic,contract,security`，不为其运行视觉矩阵。
- 每个 HTML 测试页在自身 `<head>` 声明 `<meta name="pbp-expected-count" content="N">`（由 `.qa-scan/run-test.mjs` 读取核对，缺省、非正整数或重复声明在常规模式下均以退出码 2 拒绝）；改动 `tests/<页>.html`（含调整期望行数）时 `scripts/audit-plan.mjs` 仅推荐对应测试页，而改动 `.qa-scan/run-test.mjs` 本身则保持保守全集推荐。改完条数可用 `node .qa-scan/run-test.mjs --print-counts tests/<页>.html` 取实际行数。
- 真实调度层是 `scripts/audit-*-scenarios.mjs`；新增场景在此注册并提供实际 opener/driver。运行报告比较计划/完成 ID，记录各任务耗时，子进程失败、漏执行、打开失败均不能通过。局部审计禁写全局基线、不做全局 STALE 清理。`--sweep` 仍是发现模式，不能替代正式选中场景的门禁。
- 改几何须对受影响场景补 `--font=ci`；native/ci 可同轴选取，入口分别设置字体环境。站点主题保持 native，不套扩展 UI 的 CI 字体配置。共同设置/基线前置允许保留，不能因此运行未选页面。同一轮已通过检查除非有新改动或新问题，不重复执行。

## 阅读器离线样本

在仓库根目录运行 `node scripts/reader-samples.mjs`，打开输出的 `index.html`。每次生成都把当前阅读器复制到仓外独立目录，改完代码后重新生成。样本使用预置译文和模拟接口，Ask 与词典只展示面板布局。

`book` 和 `long` 默认全新打开。选「继续阅读」后，有译文时首次从双语开头读起。向下翻过一屏再重新打开，核对段落、原译侧和视图。选「只译前半篇」可检查未译部分是否保留原文，选「3 秒后补齐」可在补齐前关掉再试。回到开头或读到最后一屏会清除位置。不同样本目录、文章、段落数和预置译文的进度彼此独立。

| 样本 | 重点检查 |
|---|---|
| 桥下还有一班船（`ferry`） | 中文对话、行首行尾标点，调字号和切换专注模式后的阅读位置 |
| The Last Name in the Book（`book`） | 原译文的引语、强调和段落配对，按 V 切换三种视图 |
| 候车室的留言簿（`letters`） | 七种文字环境混排，单选阿拉伯语核对车次和数字的读序 |
| 水位图上缺了一小时（`gauge`） | 图注、宽表、Mermaid、公式、代码，打开底栏后往返脚注 |
| Crossing the River（`long`） | 200 至 5000 段，首次远跳、译文延迟补齐和手动滚动中断 |
| Which way does the six o’clock ferry go?（`forum`） | 三层讨论、引语后的发言人、仅搜索可见文字，核对回帖小标题与正文目录 |

「专项短例」与回归测试共用 `tests/fixtures/reader-samples/short.mjs`，可单独试脚注互引、窄窗任务列表、嵌套图注、代码与流程图和开源项目首页。项目首页与转换测试共用 `tests/fixtures/reader-samples/project.js` 的 HTML，抽取后才替换为离线图片。跨段阅读或多次操作才出现的问题放进文章，局部问题优先复用短例。

自动回归用 `node scripts/audit.mjs --scenario=test.reader-samples`，对应 `tests/reader-samples-tests.mjs`。要同时检查本机和 CI 字体，在命令后加 `--font=native,ci`。复现新问题时，优先给现有测试补最小反例。涉及文件格式或分页时，另查实际下载的文件或打印的 PDF。

按需运行 `node tests/reader-samples-perf.mjs`，单独测 1000 和 5000 段。末尾可加 `220`、`1000` 或 `5000` 只测一种长度。先看仓外报告里的 `cold`（启用 AI、只读原文）。样本第一段就能翻译，须只查一次缓存、只转换一段，保留费用估算且不准备整篇队列。`first` 包含写入预置译文的开销，不能用它衡量无缓存原文。`reopen` 和 `trReopen` 分别从原文侧和译文侧重开，须命中全部译文。命中时 `probeMs` 已包含 `prepareMs`，不要相加。每次重开或切换后连续采样 12 帧，落点偏移峰值须小于 16 像素，末帧须小于 4 像素。耗时仅作同机对照。

## 单机执行与留证

- 一名主代理安排本轮的浏览器、覆盖率和性能任务，其他工作树先查已有证据。先用计划确认改动、依赖和漏项，再跑命中的场景或组。共享改动无法界定、合入或发版时保留完整验收，局部通过不能代替全套。只在代码（含暂存、未提交和未跟踪输入）、夹具、浏览器与字体环境、参数、覆盖清单和成功记录都对得上时复用结果。仅凭提交号或退出码不能认定通过。
- 本机默认 `PBP_PAGE_JOBS=1`、`PBP_RENDER_SHARDS=1`，显式值优先，GitHub Actions 保留原并发。在 WSL/Linux 上，verify 的重型分组、audit 执行、HTML 套件、覆盖率、qa-drive、ui-render-audit 和两项性能工具通过 `flock` 共用一把用户级锁。争用时退出 75，等已有任务结束再决定是否要跑。纯 static、干跑和计划不争锁。锁只约束接入的入口，其他脚本由主代理错开。不要删除锁文件或手动传内部会话变量。
- 默认报告按工作树、任务分目录。直接运行 qa-drive 时标签就是任务名，同名保留一代 `-prev`。显式 `PBP_QA_REPORT_DIR` 保留原来的相对布局，多个任务各指向不同的仓外目录。每次入口在 stderr 给出本次摘要文件 summary.json 的路径，记录范围、提交、已跟踪差异摘要、改动清单、环境、耗时和退出码。中断、缺样本、跳过、只生成报告都不能算通过。核对 audit 的完成与缺失清单、verify 阶段和原始日志。覆盖率工具写出报告即可退出 0，另查 `failedPages`、`missingPages`。只留必要的原始结果、失败现场和复现条件。
- 先看 `node scripts/ecdict-import-perf.mjs --plan`、`node scripts/perf-cold-sample.mjs --plan` 或 `node scripts/coverage-report.mjs --plan`。临时 Node 实验用 `node scripts/qa-session.mjs research <驱动路径> [参数]`，驱动读 `PBP_QA_REPORT_DIR`。动手前列场景、重复数、每轮浏览器启动和复制次数、输入行数与逻辑字节。从已有同条件记录或一个获准的代表样本估算各阶段总耗时和写入区间，另报峰值内存、误差和未知项。新专项预计至少 10 分钟或反复大规模写库，扩跑前先请用户确认。常规已授权门禁照常执行。
- 准备夹具、计时、重启核账分开。可共用只读输入，保留正常冷启动、新 profile、真实磁盘、断言和预定重复数。每组结束落盘原始样本与完成状态，停跑要注明缺口。必要时在组间看已有 hw-health 的最近一次 I/O 报告 与温度、内存记录，出现持续压力先暂停下一组。进程写入、取消写入、逻辑载荷、整盘主机写入分开报告，不能互相抵扣或归因。

## verify 分组与抖动重跑

- `scripts/verify.sh` 不带参数或只带 `--all` 时，照旧跑全部门。`--group=<组名>` 只跑一组，可以写多次，也可以用逗号连写。组名只有 `static`、`pages`、`render`、`journeys`，写错直接报错退出。`--group` 不能和交给 `scripts/audit.mjs` 的参数混用。
- `static` 不开浏览器，或者只做很轻的浏览器检查。`pages` 是 `tests/*-tests.html` 测试页。`render` 是看真实渲染结果的门。`journeys` 是真扩展的 node 测试和 qa-drive 契约。CI 每组一个任务，并行跑。
- 新加的门在 `scripts/verify.sh` 里写成 `gate <组名> <命令>`，只归一个组。设 `PBP_VERIFY_DRY=1` 会列出每条命令和所属的组，不执行。`tests/verify-groups-tests.mjs` 用它检查四个组合起来不多不少。干跑只管 `--group` 这条路，`--changed` 等参数仍会真的运行 `scripts/audit.mjs`。
- 改了 `scripts/verify.sh`、`scripts/qa-session.mjs`、`scripts/run-html-suites.mjs`、`scripts/flake-record.mjs` 或 `tests/verify-groups-tests.mjs`，提交前钩子会跑 `tests/verify-groups-tests.mjs`，失败就拦下。
- `PBP_PAGE_JOBS` 同时约束 HTML 套件和计数自测，计数自测最多四路。每页的完整输出和 render-audit 各分片的日志都存在报告目录里。
- 设了 `PBP_RETRY_FLAKY=1`，`pages`、`render`、`journeys` 里失败的命令会再跑一次。第二次通过算通过，但要记一条抖动。第二次还失败就是失败。`static` 从不重跑。本机默认不重跑，CI 会设这个变量。
- 抖动写进报告目录的 `flakes.jsonl`，一行一条，有日期、阶段、用例、提交号和第一次失败的最后几行。CI 里还会打出警告，并写进运行摘要。每组的报告目录都会作为运行产物上传。
- 看到抖动，按 `.agents/registers/flake-ledger.md` 的规则补记一行，不能当没发生。

## 测试接缝：真实加载、切片基线与覆盖报告

- 新写的测试页用 `<script src>` 加载真实的运行时文件，按它所在页面的加载顺序带上它需要的脚本，chrome API 用 `tests/fixtures/chrome-mock.js`。例子是 `tests/popup-offline-tests.html`。只给测试页里确实拿不到的东西写桩，并在页内写明原因。mock 头部引用的真机行为由 `node scripts/chrome-mock-probe.mjs` 测得（随附的 Chromium 里装一个临时扩展，输出 JSON；不进 verify 和 ZIP），Chromium 升级后重跑并核对。
- 不要再从源码里按标记切代码来跑或断言。`scripts/slice-anchor-lint.mjs` 统计这类切片锚点，`scripts/slice-anchor-baseline.json` 只减不增，verify 的 static 组和提交前钩子都会拦新增。删掉锚点后运行 `node scripts/slice-anchor-lint.mjs --update`；确实躲不开时用 `--update --allow-growth "<原因>"`，原因会写进基线。`--list --cleanup` 列出标记只在目标文件注释里的锚点，以及没有检查“找不到”的锚点。两道门分工不同：提交前钩子比较 HEAD 与暂存区的基线，新增条目必须带原因记录；CI 和 verify 只拿当前树的计数对照已提交的基线，不检查原因。钩子按工作区计数，暂存了新锚点却没暂存刷新后的基线也能提交，这种情况由 CI 拦下。
- 想知道哪些函数没有测试页跑过，运行 `node scripts/coverage-report.mjs`，可以只带几个测试页路径。报告写到 `$PBP_QA_REPORT_DIR/coverage/never-run.md`。从源码切出来交给 `new Function` 跑的代码不算在原文件头上。这是开发工具，不进 verify，也不进 CI。
- 升级路径端到端测试（`tests/upgrade-path-tests.mjs`）：从 `.agents/registers/store-ledger.md` 取最近一个已过审版本的 git tag，在隔离 Chromium 配置目录里先装入旧版本并用旧版自己的写入路径造数据，再原地换成当前工作树并在同一配置目录内经 `chrome://extensions` 开发者重载触发更新，验证 `onInstalled` 的 `"update"` 还原点、迁移标记、无损读取与 IndexedDB 记录数、`options.html` / `library.html` / `popup.html` 零报错、无外发请求以及故意破坏后的失败诚实性。它证明当前树能无损接管该批写入器造出的既有状态，但不等价于 Chrome 应用商店打包 CRX 的真实线上更新，也不覆盖造数流程未写到的历史数据形态。

## CI 字体环境

改了控件几何要在 push 前用 `node scripts/audit.mjs --scenario=<受影响场景> --font=ci` 跑对应正式门；不要默认全量 sweep（这条规则本身在 `ui-primitives.md`）。原因与配置如下；文中「该 conf」指 `scripts/ci-fonts.conf`，「该变量」指 `FONTCONFIG_FILE`（`--font=ci` 时由 `scripts/audit.mjs` 设置，见 `scripts/ci-fonts-env.mjs`）：

本机借 Windows 字体（拉丁正文落在 Verdana，中文落在微软雅黑），CI 的拉丁正文落在 **Liberation Sans**（字体栈里的具名字体 CI 全缺，经 generic sans-serif → Arial 度量别名解析；不是 DejaVu），中文落在文泉驿正黑，且 Ubuntu 默认 hintslight + rgb 子像素。`line-height: normal` 的控件会在 CI 上多出或少掉 1px、CJK 墨迹会高出约 1 CSS px，本地都看不见。该 conf 引入本机 `/etc/fonts/conf.d` 并白名单 CI 实有的字体包，在 Ubuntu 24.04 主机上与 CI 逐字节一致（含 CJK），换发行版不保证。路径必须是绝对路径（相对路径 fontconfig 会静默落回默认配置），验证加载成功看 `fc-match "Microsoft YaHei:lang=en"` 是否解析到 DejaVu、`fc-match Arial` 是否解析到 Liberation Sans（不带 `:lang=en` 时中文/日文 locale 会答文泉驿，conf 明明加载了也像没加载）。两个审计脚本在设了该变量时自行把 `XDG_CONFIG_HOME` 指向空临时目录，隔离本机 `~/.config/fontconfig` 的个人 hinting / 子像素 / 字体偏好（经 conf.d 的 50-user.conf 混入，能盖掉 CI 保留的逐字体规则），测试页与裸 `fc-match` 不会自己隔离，要加 `XDG_CONFIG_HOME="$(mktemp -d)"` 前缀。
