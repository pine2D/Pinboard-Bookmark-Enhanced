# 抖动台账

> 同一份代码有时过有时不过的测试，记在这里。重跑后通过也要记，不能当没发生。
>
> 规则：一个用例第一次抖动，记一行，状态写「未处理」。同一个用例第二次上榜时，必须根治，或者隔离并写到期日，不能再留「未处理」。根治后把状态改成「已根治」加修复的提交号。
>
> 「用例」一列要写得稳定，同一个用例每次都用同一个写法，检查靠它判断是不是第二次。
>
> `scripts/registers-lint.mjs` 检查格式、第二次上榜的规则和隔离的到期日。CI 里自动重跑后通过的用例会打出警告，并写进运行产物里的 `flakes.jsonl`，看到后补记到这里。
>
> 2026-11-10 建立。首批条目来自对此前四个月 CI 运行记录的取证。

## 记录

| 日期 | 用例 | 现象 | 状态 | 到期日 |
|---|---|---|---|---|
| 2026-10-06 | render-audit 分片 0：行悬停填充色 | 在颜色过渡中途读取，两次尝试的失败状态不同 | 已根治 d71f6c17 | - |
| 2026-10-22 | tests/md-ai-tests.html：scroll-spy | 同一提交前两次尝试失败，第三次通过 | 已根治 788c60cf | - |
| 2026-10-23 | tests/md-ai-tests.html：scroll-spy | 侧栏位置 560 对 622，夹具几何没有隔离 | 已根治 788c60cf | - |
| 2026-11-05 | tests/export-targets-tests.html：渲染未跑完 | 停在 144/153 行，连续两次运行，其中一次是只改 README 的提交 | 已根治 96102ee4 | - |
| 2026-11-05 | bookmark-service-runtime：linkding 弹窗的未改动状态 | 等待超时 | 已根治 b968f907 | - |
| 2026-11-05 | render-audit 分片 0：未选中列表头的面色 | 测量受鼠标悬停影响 | 已根治 fe264f5e | - |
| 2026-11-06 | bookmark-service-runtime：linkding 连接状态行 | 等了 10 秒仍是隐藏，重跑后通过 | 已根治 ccf2083e | - |
| 2026-11-07 | render-audit 分片 0：前提检查 | 夹具前提失败 1 次，重跑后通过 | 已根治 ccf2083e | - |
| 2026-11-18 | tests/bookmark-live-preflight-tests.mjs：docker fake executor | linkding 凭据或档案验证与 Karakeep 注册同时失败，首次报告的错误随时序变化 | 已根治 b25de629 | - |
| 2026-11-18 | bookmark-service-runtime：跨窗口切换后的服务单选框 | 本页已写入 linkding，另一窗口切回 Karakeep 后单选框仍停在 linkding；固定两个写入的响应顺序可以复现 | 已根治 3d977db1 | - |
| 2026-11-18 | reader-save-export：Ask 导出夹具的个人库身份 | 启动时尚未完成的初始化覆盖了夹具的 qa 身份，读取 Ask 档案报 account_changed；串行建立夹具后双窗口导出通过 | 已根治 535ad4ae | - |
| 2026-11-18 | tests/ai-cache-tests.html：空池并发写入精确容量 | 页面一次停在 20/32，下一项并发写入两个缓存池；独立运行时全部 32 项通过，首次停顿原因未确定 | 已根治 96102ee4 | - |
| 2026-11-24 | render-audit 分片 0：tag-gov-entity-scan 标题面色 | 首次运行点击扫描并滚动后鼠标留在重排后的小节 summary 上，headerFace 测得悬停色 rgb(32, 94, 166) 而非 rgb(16, 15, 15)，重跑通过 | 已根治 f6461c98 | - |
| 2026-11-24 | tests/reader-history-tests.html：点击历史行打开标签并关闭弹层 | 四路并行 V8 覆盖率采样负载下 tabs.create 断言早于 pop.hidePopover 完成 1 个微任务，串行重跑 14/14 通过 | 已根治 43eb40a2 | - |
| 2026-11-24 | tests/settings-persist-tests.html：E7d 云端分片未到齐时中止备份导出，到齐后恢复导出 | 四路并行采集 V8 覆盖率时失败。用例原仅等待 30 帧 rAF 且未等导出后置 local.set 落盘即开始下一次点击；改用 5 秒墙钟轮询并等待上次导出时间戳写入后三路 V8 覆盖率并行 614/614 通过 | 已根治 961c0889 | - |
| 2026-11-25 | tests/reader-history-tests.html：点击历史行打开标签并关闭弹层 | 全量 verify 四路并行下 popup #jina-md-history-btn 在 tabs.create 后尚未完成 pbpReaderHistoryRecord 入锁与 pop.hidePopover 即断言关闭 | 已根治 43eb40a2 | - |
| 2026-11-25 | render-audit 分片 0：md-preview dict-entry-negative 记忆标记 | 同分片前置 library/dict-entry-paid-negative 遗留同账号 pbpDictNeg:* 键，使后续 md-preview/dict-entry-negative 探针在 pbpDictNegRecord 异步落盘前提前放行重查 | 已根治 f8832b4b | - |
| 2026-11-27 | tests/popup-draft-tests.html：近期书签草稿的标题 | 四路页面验证时，测试在写消息完成前读到空草稿。给消息加入 75 毫秒延迟能复现，等待在途写入后全页 86/86 通过 | 已根治 5bc93801 | - |
| 2026-11-27 | tests/bookmark-live-preflight-tests.mjs：弹窗状态查询次数 | 同一提交在完整验证中通过此项，登记走查误判一次查询。固定相同时间戳时旧计数得到 9 次。按请求顺序计数后一次通过，重复两次仍报错 | 已根治 72583065 | - |
| 2026-11-27 | tests/popup-offline-tests.html：队列按钮的窄窗高度 | 法语按钮在列表入场动画期间测得 23.999969 像素，布局高度为 24。动画结束后测得 24，强制缩至 23 像素仍被拒绝 | 已根治 e1126687 | - |
| 2026-11-27 | tests/tag-gov-entity-tests.html：切换账号后清除标签扫描 | 完整验证中 25/25 通过，登记走查在固定 30 毫秒时仍读到旧账号。用例改为等待面板归属更新，保留列表、数量、提示、内存和按钮的清空断言 | 已根治 d37e8f8f | - |
| 2026-11-27 | qa.reader.highlight：阅读器首条高亮的目录位置 | 旧用例独立运行时没有创建高亮也会通过，成组运行时目录曾上移 39.39 像素。等阅读器就绪后要求指定摘录从零变一，保留 1 像素上限。漏按键和加高一行均被拒绝 | 已根治 0025f74a | - |
| 2026-11-27 | render-audit：缓存过期后展示标签治理按钮 | 走查超过十分钟后，标签重新取数。将缓存设为十一分钟前，延迟本地答复十八秒可重现十五秒超时。改用本地响应后过期缓存可显示标签，故意返回空数据仍会失败 | 已根治 dc323c52 | - |
| 2026-11-27 | tests/ask-history-tests.mjs：打开生词库后保留笔记草稿和选区 | 一次跨页检查失败，原记录只有一个失败值。同一提交的完整验证与两次真实存储刷新都保留草稿和选区。76a65c53 增加切换前、后台和返回后的逐字段结果，首次失败的具体条件尚未确定 | 已根治 10c50f32 | - |
| 2026-11-27 | render-audit：切换预设后的自动保存提示 | 四路渲染时一次等候十五秒仍未看到保存提示。排查确认为 options.js 的 flashAutoSave 在 1500ms 后移除 .saved 但不加 .hidden，前置四组检查耗时超 ~2s 时后续等待永久错过；改为点击预设前用 MutationObserver 记录保存收束 | 已根治 4b841a89 | - |
| 2026-11-27 | tests/md-send-menu-tests.html：覆盖采集期间完成页面检查 | 与另一浏览器走查并行时，四十三个断言已全部通过，采集程序仍报告页面停滞。根因是 .qa-scan/run-test.mjs 开启 PBP_COVERAGE_DIR 采集 V8 覆盖率时未放大 30 秒总预算；改为仅覆盖率模式给 2 倍预算（常规门限不变），并行覆盖采集 43/43 通过 | 已根治 961c0889 | - |
| 2026-11-27 | tests/reader-bookmark-tests.html：覆盖采集期间完成页面检查 | 与另一浏览器走查并行时，一百一十四个断言已全部通过，采集程序仍报告页面停滞。同上，.qa-scan/run-test.mjs 开启 PBP_COVERAGE_DIR 时按 2 倍预算计时（常规门限不变），并行覆盖采集 114/114 通过 | 已根治 961c0889 | - |
| 2026-11-27 | qa.discovery.reader-setup：切换书签账号后重载同一篇文章 | 一次等待正文超时，原回执未记录文章槽。控制旧页面写回与测试补写的顺序后，简化的恢复记录覆盖正文并重现超时。测试用同一把锁补写，重新加载后要求实际看见指定摘录，错误文章和误开的 AI 控件均会失败 | 已根治 b73a69aa | - |
| 2026-11-27 | tests/ask-history-tests.mjs：打开生词库后保留笔记草稿和选区 | 第二次在切页前记录到草稿和焦点正常、选区退到文末。把刷新放在测试取得编辑框和对它选字之间，旧框收到了反向选区、屏幕上的新框仍在文末。改用真实方向键选字，刷新前后和返回后均保留，故意改变选区仍会失败 | 已根治 10c50f32 | - |
| 2026-11-27 | tests/deepseek-speech-tests.html：词典朗读停止正在发送的请求 | 完整验证通过，按清单执行时固定等 10 毫秒后未收到中止事件。保持缓存读取未返回可以重现。等模拟请求实际开始再停止时，收到一次中止且没有转用浏览器朗读。请求开始前停止也没有发起请求或朗读 | 已根治 cb5a77fd | - |
| 2026-12-03 | tests/settings-persist-tests.html：E7c 缺失归档控件与 E7d 云端分片未到齐中止导出 | 四路并行运行 HTML 套件时连续两次同时失败，单独运行 630/630 通过，四路最小复现 3/3 必现。根因是 E7c 在同一 #export-settings 按钮上按子用例调用 4 次 setupBackup 叠加监听且未等导出后置 local.set 落盘，残余并发导出串扰后续子用例并覆写 E7d 状态栏；改为在 wrap 上仅绑定一次 setupBackup 并以 5 秒墙钟等待上次导出时间戳写入后，四路并行连续 3 轮 630/630 通过 | 已根治 ab7148cd | - |
| 2026-12-04 | tests/ask-history-tests.mjs：checkLibrarySearch 夹具会话未就绪 | Ubuntu CI（run 47276780259）连续两次在 checkLibrarySearch 读取 render-session-main 报 undefined（本地通过）。根因是 library.html#ask 首次加载已渲染前序会话行且状态栏为空，installAskHistoryFixture 替换 _pbpAskArchiveStore 并点击 #lib-tab-ask 后仅等待通用 .ask-library-hit 与空状态栏，在新的 pbpLibAskRefresh 挂起于 await _pbpLibAskCurrentOwner() 期间即提前命中旧 DOM；改为点击前先递增 _libAskLoad 并清空 _libAskSessions 与 #ask-library-list，点击后严格等待新批次加载完成且 render-session-main 同时落盘到 _libAskSessions 与 DOM 后，ask-history-tests 连续 2 轮 72/72、library-ask-history-tests 63/63 通过 | 已根治 6e818feb | - |
| 2026-12-15 | tests/ask-history-tests.mjs：跨窗口返回问答历史时的前台焦点 | 1126ef60 在本机 WSLg 桌面未套 xvfb-run 运行时，历史标签已激活，Windows 前台焦点锁拦下跨窗口焦点（且冲突 WAYLAND_DISPLAY 会穿透 Xvfb）；qa-session 自动为有头入口接入独立 Xvfb 并剥离冲突或失效 WAYLAND_DISPLAY 后，DISPLAY=:0 WAYLAND_DISPLAY=wayland-0 直跑 72/72 通过 | 已根治 023d45eb | - |
| 2026-12-15 | notes-edit-clear：按 Escape 取消笔记编辑后恢复编辑按钮焦点 | 1126ef60 在 Xvfb 下前序 Ctrl+Enter 保存笔记触发本页 storage.onChanged 留下未清理的 250ms _notesHlRefreshTimer，跨过受控刷新与 Escape 二次重绘详情并替换按钮节点；library-notes 抑制本页自写回声并在 renderNotesPanel 清理挂起定时器后，同步/延迟回声单测与 journey 走查全部通过 | 已根治 023d45eb | - |
| 2026-12-17 | tests/bookmark-service-runtime-tests.mjs：linkding SingleFile 确认框 | 单独跑通过，整组等待取消按钮超时。窗口高 520px 时连续 3 次复现自动滚动事件晚于点击，导致确认框收起。改为先把开关滚到视口中央，等两帧再点击，3 次对照和完整流程均通过。 | 已根治 34e3c55d | - |
| 2026-12-17 | tests/options-listbox-tests.html：串行验收等待页面完成 | 26f17f1a 依次在 57、58、57 行超时。同轮另有五页超时，期间宿主机负载升高，根因未确定。等 CPU 空闲后按原时限单页运行，59/59 通过 | 已根治 3c591212 | - |
| 2026-12-17 | tests/popup-offline-tests.html：串行验收等待页面完成 | 26f17f1a 已显示 16/16，运行器仍报停滞。排查确认为 .qa-scan/run-test.mjs 非覆盖率模式多扣 5s 清理预留、慢 load 下 waitTimeoutMs 触底 1s 晚于首次 CDP 轮询起算且尾段 1s 静默窗被提前截断；改为导航前用 MutationObserver 记录行变更时刻、在外层预算内补完尾段静默检查并缓存静态读盘后，边界合成自测与连续 8 轮单跑 16/16 通过 | 已根治 3b0ac2c0 | - |
| 2026-12-17 | tests/reader-bookmark-tests.html：串行验收等待页面完成 | 26f17f1a 依次在 35、88、95 行超时。根因是单页串行创建约 166 个 iframe 重载编译 shared.js/md-bookmark.js 并含 28 处固定 setTimeout 盲睡；将 27 条纯顶栏/编辑器消息桩 UI 用例拆至 reader-bookmark-bar-tests.html（原页保留全部 94 条 SW 与 selfHostedServer 线格式用例）并把 28 处盲睡全数改为 pending/readerIdle/until 确定性等待（配合 3b0ac2c0 静态读盘缓存）后，两页连续 4 轮 94/94、27/27 通过 | 已根治 fec76ee6 | - |
| 2026-12-17 | tests/save-pipeline-tests.html：串行验收等待页面完成 | 26f17f1a 在首行结果出现前超时。根因是 suite() 在整组 await fn() 结束后才把离屏 .suite 容器挂入 #results 致中途 rendered=0，且无缓存多轮 SW realm 脚本读盘与 3b0ac2c0 前预扣 6s 挤压等待窗口；3b0ac2c0 恢复预算并缓存静态读盘、fec76ee6 改为执行前先挂载 .suite 并用 finally 还原 appendChild 后，连续 3 轮 126/126 通过 | 已根治 fec76ee6 | - |
| 2026-12-17 | tests/settings-persist-tests.html：串行验收等待页面完成 | 26f17f1a 依次在 99、359、99 行超时。根因是第 98 至 100 行之间的 E2c 连续执行 9 次完整 bootOptions() 16 脚本冷启动拖慢全页；改为在 E2c 复用单个 Options realm 并在各子用例前经空存储微任务重置 savedThemes 闭包状态（消除 8 次完整冷启动，配合 3b0ac2c0 静态读盘缓存与预算恢复）后，连续 4 轮 643/643 通过 | 已根治 fec76ee6 | - |
| 2026-12-17 | tests/tag-gov-entity-tests.html：串行验收等待页面完成 | 26f17f1a 在第 5 行后超时。宿主机瞬时高负载下 3b0ac2c0 前运行器预扣 6s 使慢 goto 后仅余 1s 预算，且第 13 条真实 bootOptions 账号切换用例在 _initTagGovPanel 与 storage.onChanged 首行置位 _tagGovVisibleAccount 时即提前放行；3b0ac2c0 恢复运行器等待预算、fec76ee6 补齐 panel-tags 就绪态与低频计数/bundles 尾步收束等待后，连续 4 轮 25/25 通过 | 已根治 fec76ee6 | - |
| 2026-12-17 | tests/mutate-check-tests.mjs：并行副本中 process.exit() while mutated still restores the file | 静态验收第一轮内层用例耗时 15.39 秒后失败。根因是内层 driver 固定 700ms 定时器在双并发基线子进程完成前提前触发 exit(3)，外层 waitMutated 对未变异文件空等 15s；改为确认子进程记录双 PID 且文件已突变为 BAD 后由 stdin EOF 确定性触发，并在 onExit 同步清理测试进程组后，连续 3 轮双副本并发自测 30/30 通过 | 已根治 3b0ac2c0 | - |
| 2026-12-17 | tests/mutate-check-tests.mjs：并行副本中 a test command that exits while a background child keeps running returns at once | 静态验收第二轮内层用例耗时 1.55 秒后失败。根因是用例默认初始化 git 仓库并以主工作树为 cwd 计入两次同步 git 子进程耗时；改为在非 git 临时目录将后台孤儿进程拉长至 sleep 8 并校验立即返回与孙进程清理后，连续 3 轮双副本并发自测单次 ~13ms、整组 30/30 通过 | 已根治 3b0ac2c0 | - |
| 2026-12-17 | tests/reader-bookmark-tests.html：串行验收等待页面完成 | 本轮再次在第 88 行超时。同上，将含第 89 行 46 组错误映射矩阵在内的 27 条纯顶栏/编辑器消息桩 UI 用例拆至 reader-bookmark-bar-tests.html 并彻底清除全部 28 处固定等待后，两页保持原 30s 时限与全量 121 条断言连续 4 轮串行通过，解除到期隔离 | 已根治 fec76ee6 | - |
| 2026-12-17 | tests/offline-queue-tests.html：串行验收等待页面完成 | 8f950bd0 上的功能工作树首次在首行出现前超时。同 save-pipeline，属 suite() 离屏缓冲 .case 行致首组完成前 rendered=0 叠加运行器预扣预算；3b0ac2c0 恢复预算并缓存静态文件、fec76ee6 改为先将 .suite 挂入 #results 再执行子用例后，连续 3 轮 40/40 通过 | 已根治 fec76ee6 | - |
| 2026-12-18 | tests/bookmark-service-runtime-tests.mjs：settings Disconnect 切换服务后的设置行 | 首次错取徽标行，合并采样后再次提前结束。实测异步谓词首次返回 false 时 waitForFunction 未重试，改用 until 等待读取再同步采集，逐服务核对徽标。单跑和完整 38 场景均通过。 | 已根治 7ae9dae6 | - |
| 2026-12-18 | tests/options-ai-custom-tests.html：串行验收等待页面完成 | 11 页串行验收已显示 34/34，运行器等待稳定时超时。同 popup-offline，属 .qa-scan/run-test.mjs 尾段 1s 静默窗截断与多 iframe 重复无缓存读盘所致；运行器补完尾段静默检查并缓存静态文件后，连续 3 轮单跑与 90 页覆盖采集均 34/34 通过 | 已根治 3b0ac2c0 | - |
| 2026-12-18 | render.options.sweep.ai-custom-entry：自定义 AI 表单初始化 | 全主题渲染等待 500ms 后找不到表单，单跑 AI 九场景通过。隔离浏览器延后设置读取可复现默认服务商仍在显示，改等设置初始化完成和目标输入框可见。修改后 175 个渲染场景全部通过。 | 已根治 7ae9dae6 | - |
| 2026-12-18 | tests/bookmark-live-preflight-tests.mjs：Pinboard 模拟写入缺少回归模块 | 整组两次在第 4376 行读取缺失模块的 parts 中断。根因是 bookmark-service-live.mjs 的 connectUi 与 openOptions 在打开 options.html 后未等 options.js 异步 DOMContentLoaded 完成即填写 Token 并点击测试按钮，与 fieldMap 覆写及 setupApiTests 绑定竞态导致连接阶段超时中断、report.modules 为空；补齐 gotoOptionsReady 就绪等待与前置模块诊断断言后，整组 20 节全量通过 | 已根治 3b0ac2c0 | - |
| 2026-12-19 | tests/options-listbox-tests.html：串行验收等待页面完成 | 在第 57 条之后超时。将最后两条会单独启动四个设置页的连接用例移至 options-connectivity，保留 15 个断言和原时限。两页分别通过 57/57、22/22。 | 已根治 3c591212 | - |
| 2026-12-19 | tests/md-send-menu-tests.html：串行验收等待页面完成 | 改动前后分别停在第 42、41 条。将三个涉及多个阅读器的预览槽用例独立到 reader-preview-slot，保留 19 个断言和原时限。两页分别通过 41/41、3/3。 | 已根治 3c591212 | - |
| 2026-12-19 | tests/md-ai-tests.html：图片解码期间编辑下一条草稿 | releaseImgF3 尚未注册就调用，原用例只等 15ms。改等账号读取、重试结束及图片解码实际开始，再切换配置。原断言保留，整页 1315/1315 通过。 | 已根治 3c591212 | - |
| 2026-12-19 | tests/bookmark-service-runtime-tests.mjs：内联搜索连续确认切换书签 | 取消后立即再点编辑，退出动画中的旧确认框与新框同时匹配。改为只在当前未退出的确认框内点取消或确认，保留草稿和请求断言。单跑及两组模拟服务流程均通过。 | 已根治 7e51263f | - |
| 2026-12-20 | tests/mutate-check-tests.mjs：并行副本中 SIGTERM also ends the test command and its grandchild, not just the tool | 全量单并发终验第 3 轮双副本并行自测在 76.58ms 失败 1 次。根因是被 SIGKILL 终止并孤儿化至 init 的子进程处于内核回收转换期（/proc/pid/stat 状态从 Z 转为 X 或抛出 ESRCH/ENOENT）时，gone 二次采样将回收中的死进程误判为存活并在无保护补发 SIGKILL 时抛 ESRCH；统一 readProcStatus 识别 Z/X/x/ESRCH 与同 UID ENOENT、消除 gone 二次采样分裂并改为单调收敛后，500 次僵尸回收压测 0 误判且连续 5 轮双副本自测 33/33 通过 | 已根治 aace801a | - |
| 2026-12-23 | render-audit：md-preview dict-entry-legacy 易混词补充 | 设置变更与显式重查重叠，第二次查询读到前三项补充，等待 confusables 30 秒超时。夹具按临时库共享初始化 Promise，暂停最后一笔写入的复现由缺一项变为连续 12 次四项齐全，关联检查 69/69 通过。 | 已根治 5e53f1a4 | - |
| 2026-12-23 | 阅读器窄窗导出失败后的下载入口 | 320px 日文窗口偶发被粘底工具栏遮住。书签查询晚于复制失败完成，上方状态行增高 35px。延迟返回可稳定复现。只在导出区仍持焦时重算可见范围，覆盖查询早到、晚到与用户离开的 16 种组合，并在 tests/md-send-menu-tests.html 固化回归。 | 已根治 8694bd20 | - |
| 2026-12-23 | render.popup.media.forced-colors 单跑保存按钮焦点 | 只选媒体场景时，夹具先启用保存，标签页查询晚到又把它禁用。延迟 120ms 可稳定复现。等直接加载的扩展页进入 unsupported-url 再展示表单，不改产品的禁用判断。三表面强制色 12 个探针全部通过。 | 已根治 f2a206cb | - |
| 2026-12-23 | 设置连接状态列表异步刷新时的焦点 | 首次走查在行挂载前取样，改为等待真实按钮。模拟其他窗口写回连接结果后，已聚焦的行被重建，焦点落到页面根节点。刷新前读取当前焦点，按服务恢复，缺项时交给相邻行。tests/options-usability-tests.html 覆盖插行、移除和用户移走焦点。 | 已根治 f2a206cb | - |
| 2026-12-24 | tests/ask-history-tests.mjs：关闭来源标签后刷新预览 | 首次刷新曾等不到错误页，单独重放 8 次未复现。实测异步谓词首次返回 false 时 waitForFunction 只调用一次就放行。改为逐次等待来源标签消失和恢复记录写入，保留初始化等待和错误页断言，130 项通过。 | 已根治 76959b6f | - |
| 2026-12-24 | tests/reader-samples-tests.mjs：专注模式退出后恢复底栏焦点 | 减少动态效果时，底栏继承的可见性仍晚一帧，焦点落到正文。等工具条真正淡出后连续复现 3 次。让底栏与侧栏同帧恢复，保留两种动画偏好的焦点断言。 | 已根治 c3fccec8 | - |
| 2026-12-24 | tests/focus-return-tests.html：脚注跳转后划词工具条的焦点恢复 | 同一阅读器内，脚注弹窗关闭后立即模拟划词。侧栏滚动在 mouseup 后约 3ms 送达，取消了待打开的工具条。等跳转结束并交还一帧后再划词，保留 5 秒超时及全部焦点断言。 | 已根治 db748925 | - |
| 2026-12-25 | tests/md-ai-tests.html：串行验收等待页面完成 | 30 秒预算内只收到 1262/1354 行，已输出的断言全部通过。最后一行为视觉图片重定向校验，同版单浏览器复验 1354/1354 通过，尚无证据指向某一用例。 | 未处理 | - |
| 2026-12-26 | tests/reader-samples-tests.mjs：书末译文跨窗续读 | 缓存查询有时先于翻译初始化，原文末屏放不下已存译文位置，回放后差约 295px。新标签加延迟可稳定复现。让缓存恢复视图时重定位，用户输入取消，确认写入段内位置再重开；独立三次偏移均小于 0.4px。 | 已根治 2fe52374 | - |
| 2026-12-26 | tests/reader-samples-tests.mjs：部分译文重开视图 | 仅译文样式已生效时本地偏好仍在写入，立刻导航偶尔读到旧视图。9 次快速重开中复现 1 次，离页时该次写入尚未结束。改为读回实际选择再重开，保留视图、缓存和缺段断言。 | 已根治 b410762e | - |
| 2026-12-26 | 阅读样本：解压扩展首次配置离线翻译 | 仓外冷开压测两次等不到翻译初始化，其中一次 5000 段已显示，界面仍用默认语言。新建配置时，安装填默认值可能晚于写入样本设置。压测和同路径的阅读样本都先等待 primeSettings 完成，再写入离线配置。 | 已根治 5fcc3302 | - |
| 2026-12-26 | tests/ask-history-tests.mjs：跳到译文标题后放大到 200% | 跳转已对准，浏览器补发滚动事件后放大，标题偶尔上移 610px。基线也能复现。原先等 80ms 再取位置，有时已从第 159 段移到第 166 段。现在原行未动就保留位置，移动后在首个静止帧取样。实测标题偏差 0.05px，三种视图补测末次滚动没有 scrollend。 | 已根治 0fe83d18 | - |
| 2026-12-26 | tests/ask-history-tests.mjs：Ask 底栏滑入时从笔记跳转 | 16:57 UTC，本地通过，CI 51978033521 两次偏离中心约 4.4px。跳转取到了动画中的面板上沿，暂停滑入可复现约 86px 偏差。改用固定面板的布局位置，单测覆盖滑入中途，扩展测试在动画结束后核对原有 4px 上限。CI 字体下实测偏差 0.12px。 | 已根治 94a701a3 | - |
| 2026-12-26 | tests/bookmark-service-runtime-tests.mjs：linkding 关闭浏览检查后页内换址 | 17:15:47 UTC，398b8946 全量验证超时前约 16 秒，宿主时钟回拨 959ms。隔离扩展复现后台约 160ms 写入，时间戳却早于测试端起点。改为核对同一标签从非目标地址切到目标地址，按单调时钟计时。普通导航和两次页内换址回拨复测通过，图标复位、零请求。预置目标记录、错标签与漏写均能检出。 | 已根治 d5b1f331 | - |
| 2026-12-27 | tests/library-ask-tests.html：复制问答后的成功提示 | CI 52147957050 首次未读到 askCopied，重跑 16/16。剪贴板已有内容时，资料库身份还在复核。写入后占用身份锁 80ms 可复现。改为分别等到正文和成功提示，延迟复测 16/16，隐藏提示仍会失败。 | 已根治 300584e9 | - |
