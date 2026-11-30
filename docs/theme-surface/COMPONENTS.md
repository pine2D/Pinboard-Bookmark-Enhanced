# 组件设计规范（COMPONENTS.md）

扩展 UI 三表面（popup / options / library）的组件层单一真源。与 `NEW_THEME.md` 并列：
`NEW_THEME.md` 管「怎么加一套主题」，本文管「一个组件长什么样、消费哪对 token、几何要满足什么、
什么时候该用哪一档」。

**谁消费本文**：

| 消费方 | 消费哪部分 |
|---|---|
| `composers/ui-components.mjs`（`@generated:ui-components` 区的配方源） | 每节的**结构配方** |
| `composers/_ui-derive.mjs` + 三个 `*-chrome.mjs` | 每节的**消费 token 对**（派生要求） |
| `tools/recipe-lint.mjs`（配方单源静态门） | **几何约束**里标 `[static]` 的条目 |
| `tests/render-audit-checklist.mjs`（**手写** oracle，禁止从配方源生成） | **几何约束**里标 `[render]` 的条目 |
| `tools/contrast-audit.mjs` | 消费 token 对表派生出的配对清单 |
| 人（代码审查 / 真机验收） | **使用守则** + 附录 A 人审清单 |

**记号约定**：

- `{ns}` = 表面命名空间，取 `pp`（popup）/ `opt`（options）/ `lib`（library）。配方里写 `var(--{ns}-btn-fg)`，
  发射时展开成三份。
- 颜色一律**无 fallback** 的 `var(--{ns}-x)`。带 fallback 的 `var(--x, #fff)` 会被 `ui-token-coverage`
  的正则排除出 used 集合，静默逃门——生成区内禁止出现。
- **间距一律写像素值**（`padding: 4px 16px`）。三表面 `--sp-*` 刻度不同（popup/options 7 档 2..24，
  library 10 档 2/4/8/12/16/24/32/48/64/96——sp-0 是 2026-09-06 补的 hairline，sp-6..9 是 2026-10-03 重新设计补的
  布局档，没有 6px 档），配方**不得**引用 `--{ns}-sp-N`；
  由 `ui-components.mjs` 的 SPACING adapter 在发射时映射到该表面**数值相等**的 token，无对应档位发射字面 px。
- **圆角写 token 名**（`var(--{ns}-radius-md)`）。radius 三表面同名同角色（sm 在 options 是 3px、library 是
  4px，属刻度差异，与间距不同的是它不需要跨表面数值相等），直接引用不会算错。
- 过渡时长引用既有动效 token：options / library 是 `--motion-state`（150ms）、`--motion-pop` / `--motion-pop-out`，
  popup 是 `--pp-motion-state`。配方里按 ns 展开，别写字面毫秒。
- 本文给出的所有像素值是**规范值**，不是「现状抄录」。与现状的差异逐条列在附录 C。

---

## 0. 适用范围与豁免

| 组件族 | popup | options | library |
|---|---|---|---|
| 1 按钮族（几何 + 颜色 + 状态） | 配方全量发射，**消费按钮逐个迁移**（见下） | 全量 | 全量 |
| 2 btn-ic 图标容器 | 内联保留基线补偿；flex 按钮清零图标自带间距 | 全量 | 全量 |
| 3 状态反馈 | 全量（press 已收敛到 `scale(0.97)`） | 全量 | 全量 |
| 4 危险分级 | 全量 | 全量 | 全量 |
| 5 chip / badge | 几何律适用（施工排期见附录 C） | 全量 | 全量 |
| 6 表单控件 | 颜色对 + `accent-color` | 全量 | 全量 |
| 7 横切（color-scheme / focus / 状态色 / 成对消费） | 全量 | 全量 | 全量 |
| 8 融合控件（容器持 chrome / `:focus-within` 环 / 单一分隔线） | 全量 | 全量 | 全量 |

**popup 豁免的退役记录**（design-uplift 记为欠账，「popup 按钮族归一」战役 2026-08-07 结清）：

- 原文写的是「popup **没有 `.btn` 族**」——那是**代码现状**，不是设计立场。现在
  `@generated:ui-components` 区对 `pp` 发射与另外两个表面同源的 `.btn` / `.btn-sm` / `.ghost` /
  `.danger` 全族配方，token 名差异（popup 用 `--pp-btn-bd`）由
  `ui-components.mjs` 的 `TOKEN_ALIAS` 解决。**剩下的是消费侧**：给某颗按钮加 `class="btn"` 是一次
  有布局后果的迁移，因此逐颗做。已迁：`#submit-btn`（`.btn`）、`.del-btn`（`.btn danger`）。
  未迁、仍走手写配方的四套是**登记在案的变体**，不是漏做——逐条见下表（controller 裁决
  2026-08-07）。另有 `action-link` / `clear-all-link` / `offline-clear` / `header-ic` 等链接态与
  图标态变体，它们没有按钮 chrome，本来就不属于本节。
- 原文写的「按钮**手感**本战役一律不动」已推翻（用户裁决 A，2026-08-07）：popup 的按压语言收敛到
  唯一的 `scale(0.97)`，`#submit-btn` / `.qbtn` 的 hover 抬起（`translateY(-1px)`）连同承载它的
  `@media (hover:hover)` 块一并删除。§3.1 裁决表 5/6 相应改判，见该表。
- 原文写的「popup 的 `.confirm-popover` 是 warn-on-warn……§4 不适用于 popup」已结清：solid 档配方
  对三表面发射，popup 的三层手写取色（默认 danger / `html.dark` 三个一次性字面量 /
  `html[data-theme]` **warn 家族**）全部删除。当时判断「需要新造 `danger × warn-bg` 审计对」是走错
  了方向——正确的做法是让弹层不再是 warn 底，`on-danger × danger` 早就在 `COMPONENT_PAIR_SPEC` 里。
  **这个缺陷对比度门永远看不见**（13 套 pilot 的 warn 对实测 4.5–5.2:1，全部达标），静态侧改由
  `tests/ui-contract-tests.mjs` 的类级门看管：手写区任何规则给 `.confirm-yes` 上色即 FAIL。
- popup 的第二套确认弹层 `.del-confirm-popover` 同期退休，改调 `showConfirmPopover()`。

**popup 按钮变体登记表**（controller 裁决 2026-08-07；这四套**永久**留在手写区，新增同类控件按此归类）：

| 变体 | 为什么不迁 `.btn` | 与族语言的关系 |
|---|---|---|
| `.qbtn`（quick-row 等分条） | 三颗共享一行 550px 定宽、`flex: 1 1 auto` + `flex-wrap: wrap`。族配方的 `padding: 4px 16px` 每颗多 12px 水平内距，在长标签语种（de/fr）会折行——`popup.css` 的 wrap-not-truncate 样式就是为这个后果预留的 | **高度并轨**：`min-height: 26px` 钉在 md 阶（实测 24.30 → 26），与 submit bar 等高。水平内距（4px）与字号（11px）保持手写。press / focus / hover 已并轨。与 `.md-strip-btn` 同属「**等分条**」这一类：宽度由 `flex` 分配、内距不能按族配方给 |
| `.md-strip-btn`（markdown 条，4 格） | 同为等分条（`flex: 1 1 0`），icon-only 方格现为 `height: 26px`（md 阶，2026-09 阅读器/弹窗控件全 px 阶时并轨；本表旧文 32px 已过期），命中区靠 `min-width` 达标 | press / focus 已并轨；几何是这一类自己的（等分格） |
| `.fc-btn`（+ `.fc-btn-secondary` / `.fc-dismiss`） | **语境着色变体**：它坐在 feedback card 上，卡片有 warn / ok / offline / info 四种变体色，按钮用 `border: 1px solid currentColor` + `color: inherit` 让整颗按钮的颜色跟着卡片走——这正是它在四种卡片上都可读的机制（文件注释记着：曾用 `--pp-fg-hint`，深色卡片上直接看不清）。`.btn` 会给它 `color: var(--pp-btn-fg)`、`.ghost` 会给它 `border-color: transparent`，两条都要在更高特异性上反向覆盖回去，迁完只剩 padding/radius 是族配方的 | press / focus 已并轨（focus 走 §7.3 `borderless`，因为那圈 `currentColor` 边是**语义**边）。颜色由语境提供，§7.1 的成对消费律在这颗按钮上由「卡片自己的 fg/bg 对」承担 |
| `.preset-btn`（标签预设色板） | 几何是 pill，与 chip 族同形，但**颜色不同源**：它吃 `--pp-preset-btn-bg` / `--pp-preset-fg`，后者是 `contrast-audit` 的 `COMPONENT_PAIR_SPEC` 里 popup 专属的两行；chip 配方会把它换成 `--pp-chip-bg` / `--pp-chip-fg`。另有 `::before` 装饰点、`.used` 态语义，以及 §1.3 那段用户裁决史（边框粗细路线被否、改 2px accent 描边环） | press 早就是 `scale(0.97)`；focus 走 §7.3 `borderless`。**不并 chip 族** |

**一处显式豁免**（同日裁决，宪法侧留档）：`#submit-btn:disabled` 显式写 `opacity: 1`，退出
§3.1 裁决 9 的 `.btn:disabled { opacity: 0.45 }`。理由：这颗按钮不靠淡出表达禁用，它重绘成
`--pp-btn-bg` 底 + `--pp-fg-hint` 字——一对专门为这个底做过对比度选择的灰；再叠 45% 会读成
「坏了」而不是「不可用」，而 popup 开在 chrome:// 页面上时这是**每天都出现**的状态。同一条规则带
`html[data-theme]` 孪生（(1,2,1)），否则预设下 `html[data-theme] #submit-btn` (1,1,1) 会压掉它，
两层对「禁用长什么样」给出不同答案。这是 popup 侧唯一一处对组件语言的显式退出。

---

## 1. 按钮族

**适用**：三表面。popup 2026-08-07 起也发射本节配方（§0 有退役记录）——但 popup 侧「适用」指的是
**配方已发射**，某颗具体按钮吃不吃得到，取决于它有没有被迁到 `class="btn"`。

### 1.1 高度阶梯（按密度档）

行盒高度由 `line-height` 钉死，**不靠 `line-height: normal`**——`normal` 随字体族浮动，中文回退到
YaHei/PingFang 时行盒比 Latin 高一截，同一颗按钮在 zh-CN 和 en 下高度不同。声明 line-height 之后，
字号可以在阶内浮动而高度不变，这正是「同行控件对齐」得以成立的机制。

| 阶 | comfortable | compact | 旧（迁移期，阶段 3 前仅原型外） |
|---|---|---|---|
| md（字段、主按钮） | 32 | 28 | 26 |
| sm（工具条、行内动作） | 28 | 24 | 20 |
| 图标命中区 | 24 | 24 | 24 |
| row | 由内容撑 | 由内容撑 | 由内容撑（`.notes-hit-btn` / `.notes-card-top` / `.notes-excerpt-jump`，不属于 `.btn` 族） |

新阶（comfortable / compact 两列）不再靠 line-height 拼盒：直接钉 `height: var(--opt-control-h)`
（`box-sizing: border-box`，全局 `*` 规则已置）、内容居中对齐——options 新原语（阶段 3c 起全部面板）已实装这套机制
（如 `.fg input[type="number"]`：`height: var(--opt-control-h); padding: 0 var(--opt-control-pad-x)`）。
旧阶（26/20 列，迁移期）才是 padding + line-height + 边框拼出来的：md = 4+4+16 + 边框 2 = 26，
sm = 2+2+14 + 边框 2 = 20（§1.2 结构配方的 padding/line-height 字面值）。按钮族阶段 2 切换前维持旧阶，
`controlRung` 在 options 与 library 两个表面按密度单契约（comfortable 32/28、compact 28/24，主题→密度取自
pilots `ui.density`，`html[data-density]` 由 options-theme-early.js 在两页首帧写入）；
`btnRules(ns)` 在 `ns === "opt"` 内发射 `.btn:not(.context-help-toggle)` / `.btn-sm:not(.context-help-toggle)`，
`.context-help-toggle` 除外（仍走旧 sm 阶，保留 24px 命中区）；在 `ns === "lib"` 内发射 `.btn` / `.btn-sm`，
读 `--lib-control-h` / `--lib-control-pad-x(-sm)` / `--lib-text-body`，**并带 `box-sizing: border-box`**——library
没有全局 `*` 规则，`<a class="btn btn-sm">` 在 UA 下是 content-box，不带就比 `<button>` 高 2px。library 的字段
（搜索框、筛选 select、查词条、分组融合壳里的输入）在手写区读同一组 token。popup 仍是 26/20。

旧阶两档各允许一段字号区间，不是单值：**md 阶** line-height 16px、padding-block 4px，字号
12–13px（`.btn` 12 / `.fg input` `.fg select` 13，都落回 26）；**sm 阶** line-height 14px、
padding-block 2px，字号 11–12px（`.btn-sm` 11 / 批量条内联字段收紧到 12 时仍落回 20）——
§6.4「sm 阶允许 11–12px」引用的正是这一档，旧阶仍在生效期内，这两行不是历史记录。

### 1.2 结构配方

```css
/* base (md rung) */
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 4px 16px;
  font-size: 12px;
  line-height: 16px;
  font-family: inherit;
  cursor: pointer;
  border: 1px solid var(--{ns}-btn-border);
  border-radius: var(--{ns}-radius-md);
  background: var(--{ns}-btn-bg);
  color: var(--{ns}-btn-fg);
  transition: background var(--motion-state), border-color var(--motion-state), color var(--motion-state);
}
.btn:hover:not(:disabled) { background: var(--{ns}-btn-hover); }
.btn:active:not(:disabled) { transform: scale(0.97); }              /* 不进 transition：见 §3 */
.btn:focus-visible { outline: 2px solid var(--{ns}-accent); outline-offset: 2px; }
.btn:disabled { opacity: 0.45; cursor: not-allowed; }

/* sm rung */
.btn-sm { padding: 2px 8px; font-size: 11px; line-height: 14px; }

/* ghost chrome（与档位正交的第三种外壳；两表面各已存在手写副本，归并可选） */
.btn.ghost { background: transparent; border-color: transparent; }
.btn.ghost:hover:not(:disabled) { background: color-mix(in srgb, var(--{ns}-fg) 6%, var(--{ns}-bg)); }
```

`transform` **不在** `transition` 列表里——这是按压瞬时性的实现手段，不是遗漏（§3 裁决 1/2）。

`display: inline-flex` 上移到 `.btn` 基类，取代 options 现有的 `a.btn` 专条：类选择器不看标签，
`<a class="btn">` 与 `<button class="btn">` 自动同形。`gap: 4px` 由此接管图标与文字的间距，
`.btn-ic` 不再需要 `margin-right`（§2）。

**tonal chrome**（2026-09）——列表里**重复出现**的肯定动作（标签治理每行的「合并为 …」）。实心 accent 主按钮每视图至多一个；
同一动作在列表里叠五次会读成五个互相竞争的号召，所以重复项改吃 chip 对：`background/border-color: --{ns}-chip-bg`、
`color: --{ns}-chip-fg`、600。hover 走 `--{ns}-btn-hover`。两组配对（chip-fg/chip-bg、chip-fg/btn-hover）都已在
contrast-audit 的 `COMPONENT_PAIR_SPEC` 里逐表面审计，不新增颜色角色。与 rung 正交：`.btn.btn-sm.tonal` 合法。

**tonal 填充与 `.btn` 填充的可分辨度**（2026-09，Task 2）由 contrast-audit 的 `chip-bg ΔE btn-bg ≥ 6` 守着——两个
档位挨在一起（一个 tonal 按钮紧挨一个普通按钮、一个选中 chip 紧挨未选中的）必须靠**填充本身**分得开，这是感知
距离问题，不是亮度比问题（default 表面的 chip 淡蓝对按钮灰只有 1.01:1 亮度比却 ΔE 6.1、肉眼可分；
catppuccin-mocha 两者逐字节相同、ΔE 0）。派生在 `finalizeUiControlRoles`（`_ui-derive.mjs` 的 `fillDistinct`，
往主题自己的 accent 方向混，保留 tint 的色相识别度）。

`--pp-chip-bg` 的派生已修（Task 4，taste-uplift-batch3，D9）：`composePopupThemeMap` 的 `chipMode` 由
`verbatim` 改 `tinted`，与 options/library 同路（`resolveChipBg → fillSeparate → fillDistinct`），15 套 popup
主题块的 `--pp-chip-bg` 不再有字面 `transparent`，`chip-bg ΔE btn-bg` 与 `chip-bg vs panel` 两道门也已覆盖 popup
（不再按 `ns !== "pp"` 排除）。`.btn.tonal` 目前只有**一个**消费点：options 的标签治理相似组行（`options.js`
『合并为 …』按钮），尚未在 popup 或 library 出现过。

**primary chrome**（2026-09-21，Task 4，taste-uplift-batch2）——一个视图里**唯一**的提交动作（应用一批导入
选择、保存一条笔记）：实心 `background/border-color: --{ns}-accent`、`color: --{ns}-on-accent`、字重 600。
hover 把填充与边框一起往 `--{ns}-fg` 混 12%（`color-mix(in srgb, accent 88%, fg)`），读作「同一块填充变深」，
不是换色；focus 只重涂 `border-color`（`box-shadow` 沿用 `.btn:focus-visible` 的辉光，不重复声明）。**每个视图
至多一颗**——四档现在是**主 / tonal / 次 / 幽灵**：主档是唯一的提交动作，tonal 是列表里重复出现的肯定动作
（见上），次档（裸 `.btn`）是本页的常规动作，幽灵档是低频/跳出页面/支持性的动作。第二个「提交」要么改档
（tonal/ghost），要么不该出现在同一屏。**popup 不发射本档**：`btnRules(ns)` 对 `ns === "pp"` 短路整条 primary
分支——popup 已有自己的 `#submit-btn` 主按钮配方（比本战役更早存在，颜色语言不同），迁到 `.btn.primary` 是
一次独立的、有自身布局后果的按钮迁移，不在本批范围。

**`.btn.primary` 与 `.ghost`/`.danger`/`.tonal` 互斥，不得叠加**：`.btn.primary.danger` 与 `.btn.primary`
特异性相同（均为 0,2,0），由源序决定胜负——`.btn.danger` emit 在 `.btn.primary` 之后，`color` 被判给
`--{ns}-danger-quiet-fg`，于是渲染成「accent 填充 + danger 文字」这种两档拼接的怪状态；`.btn.primary.ghost`
同理特异性相同，但 `.btn.ghost` emit 在 `.btn.primary` 之前，`background`/`border-color` 判给后写的
primary，`.ghost` 被静默吃掉、视觉上什么也没发生。lint 规则是后续工作，本轮不写。

`--{ns}-on-accent` 是 primary 唯一新增的颜色角色，对 options / library 用 `fgToAAMulti(palette["btn-fg"],
[accent, primaryHoverFill(accent, fg)])`——固定前景是这个主题「品牌按钮文字」本来的颜色，同时对**两个**背景
（静息 accent 填充，与 `.btn.primary:hover` 的 `color-mix(...)` 结果）都推到 ≥4.5:1，与 §1.3 `--{ns}-btn-fg`
那行「对两个背景同时达标」是同一手法。**hover 底必须是第二个宿主，不能只查静息 accent**：hover 把填充往
`--{ns}-fg` 混（`primaryHoverFill`，`_ui-derive.mjs`，与 `ui-components.mjs` 发射的 `color-mix(...)` 读同一个
`PRIMARY_HOVER_FG_MIX` 常量），是真实的填色变化，不是文字色不变的纯 hover 反馈；只查静息 accent 的单宿主公式
曾让 library 的 solarized-light 静息 4.52:1 达标，一旦画上 hover 底却跌到 4.27:1（render oracle 抓到，
task-4-report.md「Fix round」）——`fgToAAMulti` 的多宿主收敛把两个状态都钉住，是同一份 `on-danger` 早就在用的
处理（`danger-quiet-fg` 对着自己 8% 混色的 hover 底做同样的事）。
`on-accent` 对 popup 是**输入**角色（`ui.popup.<mode>.on-accent` 可覆盖，5/13 pilot 这样做，`#submit-btn`
一直这样消费，且 `#submit-btn` 不消费 `.btn.primary` 的 hover 配方，因此 popup 的 gap-fill 分支仍是原始
单宿主 `fgToAA` 写法——见 `finalizeUiControlRoles` 源码）；对 options / library 是**派生输出**角色
（`UI_DERIVED_OUTPUT_ROLES`，与 `on-danger`/`chip-bg` 同一批）——这两个表面此前从未声明过这个角色，没有存量
pilot 值要保留，`.btn.primary` 的文字色因此永远派生，不接受 pilot 覆盖，`validate-contracts` 同步禁止
`ui.options.*.on-accent` / `ui.library.*.on-accent`。
`contrast-audit` 有两道门覆盖这一对：`COMPONENT_PAIR_SPEC` 的 `["on-accent","accent",4.5]`（静息态，三表面
共用同一行——popup 一侧原先是一条不进注册表的 ad-hoc 检查，随本次改动一并退役）+ `auditComponentPairs` 里
`chip-bg ΔE btn-bg` 那段旁边新增的「on-accent vs primary-hover」token 级门（hover 态，options/library only，
BLOCKING，因为 hover 底是 `color-mix(...)` 而非一对 token，`COMPONENT_PAIR_SPEC` 的声明式行表达不了它）。

### 1.3 消费 token 对

| 属性 | token | 派生要求 |
|---|---|---|
| `background` | `--{ns}-btn-bg` | 既有 |
| `background`（hover） | `--{ns}-btn-hover` | 既有 |
| `color`（默认与 hover 共用一个值） | **`--{ns}-btn-fg`** | `fgToAAMulti(fg, [btn-bg, btn-hover])`——对**两个**背景同时 ≥4.5:1。只声明一次，hover 规则不重复声明。`fgToAAMulti` 现是 `library-chrome.mjs:11-23` 的本地函数，`_ui-derive.mjs` 只有 `fgToAA`/`bgToAA`/`pairToAA`；Task 5 把它上移并 export 后三表面共用 |
| `color`（次级/弱化文字，静息与 hover 共用一个值） | **`--{ns}-btn-fg-muted`** | `fgToAAMulti(fg-muted, [btn-bg, btn-hover])`——同 `btn-fg` 那行的两宿主收敛写法，在 `finalizeUiControlRoles` 里紧跟 `btn-fg` 之后派生（weak-text-on-fill 批次，D1）。三表面均为**派生输出角色**（`UI_DERIVED_OUTPUT_ROLES`），`validate-contracts.mjs` 按 JSON pointer 阻断 `ui.<surface>.<mode>.btn-fg-muted` 覆盖。这是控件填充（`btn-bg`/`btn-hover`）上**唯一合法**的次级文字 token——`fg-hint`/`fg-muted`/`link` 禁止直接落在填充上（§9.1 律 8） |
| `color`（`.btn.primary`，默认与 hover 共用一个值） | **`--{ns}-on-accent`**（options/library only） | `fgToAAMulti(palette["btn-fg"], [accent, primaryHoverFill(accent, fg)])`——对**两个**背景同时 ≥4.5:1：静息 `accent` 填充与 `.btn.primary:hover` 的 `color-mix(...)` 结果。`primaryHoverFill`/`PRIMARY_HOVER_FG_MIX`（`_ui-derive.mjs`）是这两个背景之一（hover 底）与 `ui-components.mjs` 发射的 `color-mix(...)` 百分比共用的唯一来源。只声明一次，hover 规则不重复声明——与 `btn-fg` 那行同一惯例，唯一差异是第二个宿主本身是 hover 才出现的合成色，不是一个另有其名的静息 token |
| `border-color` | `--{ns}-border` | `borderToAA(border, [btn-bg, panel])`——对 `btn-bg` 与 `panel` 两个背景同时 ≥3:1（非文本对比，WCAG 1.4.11）。design-uplift Task 16 前只是文档要求，未接线到 contrast-audit；Task 16 补上派生与门（`_ui-derive.mjs` 的 `borderToAA`，仿 `fgToAAMulti` 的收敛写法） |
| `outline`（focus） | `--{ns}-accent` | 对 `bg` 与 `panel` ≥3:1 |

**豁免：preset swatch row**（popup `.preset-btn` / `.preset-btn.used`，用户裁决 2026-08-04）——不适用上表 `border-color` 行的 3:1 门。理由：预设色板按钮本身有填充色（`--pp-preset-bg`）与文字（`--pp-preset-fg`）双重可供性，边框只是装饰性细描边，不是该控件边界的唯一或主要载体，WCAG 1.4.11 不强制装饰性描边达标。`--pp-preset-bd` 因此**不**接 `borderToAA`，维持派生前的原始（轻量）palette 值，与 `--pp-border` 各自独立——Task 16 一审版本曾短暂把 `.preset-btn.used` 的 `border-color` 对齐到派生后的 `--pp-border`（试图用「加重的一侧」统一预设行），真机复看后判定「太夸张，很 low」而打回，改成两个状态统一在 `--pp-preset-bd`（轻量）一侧（`popup.css` 的 `.preset-btn.used` 规则相应从 `var(--pp-border)` 改回 `var(--pp-preset-bd)`）。`preset-bd` 不在 `contrast-audit.mjs` 的 `COMPONENT_PAIR_SPEC` 对表内（该表只登记 `border` 这一个角色的两对，`preset-bd` 是另一个独立 token，从未被登记过），也不匹配 orphan 守卫的 `*-fg`/`on-*` 形状，故本次豁免无需改动任何门禁代码。**2026-08-04 全面重设计后更新**（附录 C30）：用户否定了「边框粗细」这条路本身，`.preset-btn`/`.preset-btn.used` 与 options 的 `.theme-preset-btn`/`.saved-theme-btn` 现在**完全无边框**（`border: none`）——不是本条豁免的进一步减轻，而是豁免的对象（边框）已不存在，`--pp-preset-btn-bd`/`--pp-preset-bd`/`--pp-preset-btn-used-bd`/`--opt-preset-active-border` 四个边框 token 随之从消费侧移除（**2026-08-05 追加**：`--pp-preset-bd` 的 composer 生成侧也已清空，见 C30 同日追记；另两个 popup token 本就不在 `emitPp` 的发射列表内，从未被 composer 产出过）。选中态改用 2px accent 描边环（`outline`，不是 `border`）承载，`outlineContrast`（≥3:1，WCAG 1.4.11 同一非文本门）改在渲染 oracle 里断言（`tests/render-audit-checklist.mjs` 的 `.theme-preset-btn.active` 两条新断言），不进本节的静态 `COMPONENT_PAIR_SPEC`——理由见 C30。

**缺陷 1/4 死在这一行**：两表面的 `.btn` 基类都不声明 `color`，文字与 `currentColor` 图标掉到 UA 的
`ButtonText` 系统色（跟随浏览器明暗偏好，不跟随 `data-theme`）。两表面的暴露面**不同**，别写成同一句话：

- **library**：全文没有任何 `html[data-theme] .btn` 覆盖，**13 套预设 + 默认态全中招**。上面那份
  1.10:1（dracula）/ 1.73:1（nord-night）/ 1.08:1（terminal）的实测值来自 library。
- **options**：`options.css:1325` 的 `html[data-theme] .btn { … color: var(--opt-fg) }` 在 themed 态兜住了，
  ButtonText 回退**只咬无预设的默认态**（`html { color-scheme: light }` 又让它落在近黑上，所以浅色默认
  表面看不出问题）。这也正是它的裸 hex 与默认表面从没进过对比度门的原因。

`--{ns}-btn-fg` 的存在意义就是让这个属性在**所有**表面（含默认态）都有一个必然被主题化、且经 AA 派生的值。

**`html[data-theme]` 覆盖层必须在同一 commit 里删除**（与 §7.2 对 `color-scheme` 的指令同款）：
`options.css` 的下列手写规则位于生成区插入点（≈:341）**之后**、特异性 (0,2,1) 高于配方的 (0,1,0)，
composer 一旦开始发射 `color: var(--opt-btn-fg)`，它们会逐条覆盖回去，让新 token 在 13 套预设下**全成死代码**：

| 行 | 规则 | 被谁取代 |
|---|---|---|
| `options.css:1325` | `html[data-theme] .btn { background; border-color; color: var(--opt-fg) }` | 配方基类的 `btn-bg` / `border` / **`btn-fg`** |
| `options.css:1326` | `html[data-theme] .btn:hover { background: var(--opt-btn-hover) }` | 配方的 `:hover` 规则 |
| `options.css:1359` | `html[data-theme] .btn:focus-visible { outline-color: var(--opt-accent) }` | 配方 focus 规则里的 `outline: 2px solid var(--opt-accent)` |

删除时机是**发射的同一个 commit**，不是「之后再清」——中间状态下新 token 无效，渲染 oracle 会绿着骗人。

### 1.4 几何约束

| ID | 断言 | 层 |
|---|---|---|
| `btnRung` | **options / library**（密度轨）：`.btn` 32/28，`.btn-sm` 28/24（舒适 / 紧凑）；popup 读 26/20 | `[render]` |
| `btnPairedFg` | 配方里任何声明 `background` 的按钮规则，其组件族基类必须声明 `color` | `[static]` |
| `textContrast` | 按钮文字色 vs 实际合成背景 ≥4.5:1（`:disabled` 除外，WCAG 1.4.3 豁免禁用控件） | `[render]` |
| `iconContrast` | 按钮内 SVG 描边色 vs 实际合成背景 ≥3:1（WCAG 1.4.11） | `[render]` |
| `hitAreaMin` | icon-only 按钮的命中盒（含 `::before` 扩张）短边 ≥24px | `[render]` |
| `noSpVar` | 配方发射结果中不出现 `var(--{ns}-sp-` | `[static]` |
| `noVarFallback` | 配方发射结果中不出现 `var(--x, ...)` 形式 | `[static]` |

### 1.5 使用守则

- **选阶**：这颗按钮和什么并排？与输入框/表单字段并排 → md。在密集工具条或列表行里 → sm。
  独自站在页面主流程里 → md。**同一行内不得混阶**（§6 同行对齐律）。
- **即时保存页一律用小号**（options，2026-10-29 第六轮 U9）：options 每个设置一改即落盘，页面上的按钮
  都是附属于某条设置的动作（测试连接、导出、清除、复制诊断、导入预览的应用 / 取消），没有「提交主流程」
  可言，所以全页只用 `.btn-sm`（28 / 紧凑 24），上一条「独自站在主流程 → md」在这里不适用。曾经只有数据页
  4 颗是 md（14 / 32），与全页其余 122 颗 sm 并存，同一页两种字号。新增 options 按钮直接写 `btn btn-sm`。
- **sm 阶的 icon-only 按钮命中区不达标**（20px < 24px）。补救按轴选择：纵向不与邻居冲突就
  `::before { content:""; position:absolute; inset:-2px 0 }`；两轴都能扩就 `inset:-2px`；扩张会与相邻
  控件命中盒重叠（例如与输入框熔接的步进器）时，把**整行**升到 md 阶而不是留一个不达标的靶子。
  样板：`.chip-remove`（library.css）用 `::before { inset:-5px }` 将 14px 视觉盒扩到 24px 命中区。
- **覆盖 `.btn` 的 `display` 会同时取消 `gap`**。只有纯文字按钮（`.vocab-load-more`，`display:block` 居中）
  和 icon-only 按钮（`.vocab-group-step`，`display:inline-grid` 居中）可以这么做；带「图标+文字」的按钮
  一律不许改 `display`，否则图标与文字贴死。
- 生成区**物理位置钉在各文件当前组件配方处**（library ≈:119 / options ≈:341 / popup ≈:137），不许搬到
  文件尾。`.vocab-load-more`、`.lib-cluster > .btn.ghost`、`.vocab-batch-bar .btn:not(.vocab-group-step)`、
  `.vocab-group-step` 这些排在插入点之后的手写规则**靠源顺序或特异性赢**，换位置会静默翻转级联。
- 新增按钮先 grep 同表面同类控件，归入既有阶与档，不新造第三套 padding。
- **即时自动保存的设置页，大多数 tab 没有主档，这是预期，不是遗漏**（2026-09-21，Task 4）：options 一进
  tab 就落盘，没有「提交」这个动作可言，主档消费者目前只有两处——options 导入预览的
  `#backup-import-apply`（应用所选导入项）与 library 详情面板的 `.vocab-note-save`（保存笔记）。不要因为
  某个 tab「看起来缺一个主按钮」就把某颗常规动作强行升到 primary；同一屏出现第二个「提交」感先检查它是不是
  真的提交（多半该是 tonal 或维持次档）。

---

## 2. 按钮内图标（`.btn-ic`）

**适用**：三表面。design-uplift 期间这是 popup 唯一进生成区的结构规则；2026-08-07 起 popup 也发射
按钮族与危险分级，`.btn-ic` 不再是孤例。popup 的 `.btn`、`.qbtn` 与 `button.action-link` 都是 flex
宿主，间距归宿主 `gap`；正文内联图标仍保留基线补偿与自带间距。

**`gap` 与 `margin-right` 会叠加，而且触发器不是 `.btn-ic`。** 这里原本写的是「等某颗 popup 按钮
同时带 `class="btn"` 和 `.btn-ic` 时才会叠成 8px，已迁的两颗都是纯文字，暂未触发」——**实测证伪**
（2026-08-07 独立复审）：`.btn` 是 flex 容器，`gap` 对**任何**flex item 生效，而 loading spinner
的 `::before` 就是一个带 `margin-right` 的 flex item。submit bar 迁 `.btn` 之后 spinner→标签间距
实测 4px → 8px（按钮宽 80.70 → 84.70），每次保存每次删除都出现。已修：移除 flex spinner 的自带
`margin-right`，间距由宿主 `gap` 单独负责。`button.action-link` 现由按钮配方发射
inline-flex、14px 行高与 sm 字阶/高度，加载 spinner 同样由宿主 gap 排列。
**规则**：flex 按钮宿主内的子盒一律不要自带 `margin`，间距归 `gap`。popup 的 `.qbtn` 曾因图标
自带 4px margin 将 gap 叠成 8px，现由图标配方对 flex 宿主显式清零。

### 2.1 结构配方

```css
/* options / library：宿主是 flex 按钮，间距归 gap */
.btn-ic { display: inline-flex; align-items: center; }
.btn-ic svg { display: block; }

/* popup：正文 inline 上下文保留基线补偿与自带间距 */
.btn-ic { display: inline-flex; align-items: center; vertical-align: -3px; margin-right: 4px; }
.btn-ic svg { display: block; }
/* flex 宿主已有 gap，不叠加 inline 间距 */
.btn > .btn-ic, .qbtn > .btn-ic, button.action-link > .btn-ic { margin-right: 0; vertical-align: 0; }
```

两份差异**收在密度表里显式声明**（`ui-components.mjs` 的 per-ns 参数），不是散落例外。差异的成因是
popup 的内联正文与 flex 按钮使用场景不同。

`display: block` 消掉 SVG 的 baseline 空隙；`align-items: center` 让图标与文字按视觉中线而非基线对齐。
inline 元素的默认基线对齐在「图标 + 文字」场景下几乎总是错的。

**图标与文字的间距归宿主的 `gap`，不归 `.btn-ic`**（options/library）。`.btn-ic` 里只有一个 SVG，
在它自己身上写 `gap` 不产生任何间距；间距发生在「图标 span ↔ 文字节点」之间，只有宿主按钮作为 flex
容器时才能用 `gap` 表达。options 的 `a.btn { display:inline-flex; …; gap }` 已经把这个形状验证过一遍，
§1.2 把它从 `a.btn` 上移到 `.btn`。popup 仅内联正文保留 `margin-right`，flex 按钮由配方清零。

### 2.2 消费 token 对

无自有颜色。图标 `stroke="currentColor"` 继承宿主按钮的 `color`——因此 §1.3 的 `--{ns}-btn-fg`
同时是图标色，`iconContrast` 与 `textContrast` 查的是同一个继承链上的两个阈值（3:1 与 4.5:1）。
**不要**给图标另开 token：图标色与文字色分家会让两者在 hover 态各自漂移。

### 2.3 几何约束

| ID | 断言 | 层 |
|---|---|---|
| `iconVCenter` | 图标 SVG 盒的垂直中线 vs 宿主按钮内容盒的垂直中线，差 ≤1px | `[render]` |
| `btnIcBase` | 配方中存在无限定的 `.btn-ic { display:inline-flex; align-items:center }` 与 `.btn-ic svg { display:block }` | `[static]` |

### 2.4 使用守则

- **缺陷 5 的形状**：`library.css` 只有四条容器限定的等价规则
  （`.row-del-x` / `.vocab-sort-btn` / `.vocab-batch-bar .btn` / `.vocab-group-step`），详情面板里的
  `.vocab-detail-delete`、`.vocab-detail-relookup`、`.vocab-detail-speak`、`.notes-detail-delete` 全部落回
  `display: inline` 吃基线对齐。全局基础规则落地后，这四条窄例外**必须删掉**（留着只会掩盖下一次同类缺口）。
  （2026-10 现状：全局基础规则已由生成区发射，四条窄例外已不在 library.css；其中 `.vocab-sort-btn` 与
  `.vocab-detail-relookup` 本身也已退役，C58；`.row-del-x` 于 2026-10-07 随逐行删除入口退役。）
- 图标只从 Lucide v0.525.0 同版本取 path，24-box、stroke 2。SVG 内**禁止 `<text>` 节点**（CJK 字形会踩
  字体回退停顿）。语义分配见附录 A。
- UI 里禁止字面 emoji / dingbat 字符（⚠ ✓ ✗ ↻ ▸ ▾ ℹ …），一律走 `PBP_ICONS` 内联 SVG。
  `U+FE0E` 与 `font-variant-emoji: text` 在 Chrome 实测无效，不要依赖。

### 2.5 options 上下文帮助（`.context-help-*`）

上下文帮助借用 `.btn.btn-sm.ghost` 的颜色、焦点与 Lucide 图标，但布局属于 options 页面层，
不进入 composer，也不随主题写几何覆盖。每个宿主必须且只能声明一个
`data-help-role="section|field|choice|group|action"`；角色决定文字度量与光学校准，主题只提供颜色。
每次 i18n 应用后，options 再按锚点**实际渲染文案**标记
`data-help-script="cjk|alphabetic"`；不得用页面 `lang` 推断，因为中文界面仍包含 `API Key` 等纯拉丁标签。

- 第一行固定为「语义锚点 + 24×24px 命中区」，13px help SVG 只移动可见墨迹，不移动 summary 的
  命中盒或焦点盒；说明正文由同一个 `<details>` 在第二行全宽展开。
- 校准最多按「角色 × 实际文案文字系统族」声明一次；禁止 ID、文案、单项 class、主题选择器或内联 transform。
  同一角色出现不同偏差时先修 DOM/布局异常，不新增例外；校准值必须同时落在 Windows 常用字体（Verdana / 微软雅黑）与
  CI 的 Liberation Sans + 文泉驿正黑（`scripts/ci-fonts.conf` 在 Ubuntu 24.04 主机上逐字节复现 CI，必须以绝对路径传给 `FONTCONFIG_FILE`）字体栅格交集内，门禁容许至多 2 个物理像素的抗锯齿量化差异。
  拉丁文案的墨迹中心只取「墨迹顶 → 基线」（基线由 DOM 零尺寸探针读出，下伸部不计）：整框中心会让有无下伸部的同角色标题相差最多 4 个物理像素，量到的是单词而不是图标；CJK 文案仍取整个墨迹框。
- 两种锚定模型，按宿主有没有文字基线可借选择：**有文案的宿主**（`section` / `field` / `group` / `choice`）用
  `align-items: baseline` 把 summary 锚到文案基线，再按字号常量下移到光学中心（拉丁 ≈0.37em，取基线以上墨迹的
  中心、下伸部不计；方块字 ≈0.38em；文案字面钉 px 所以常量也是 px）——行内墨迹相对行盒的位置是字体的升降部拆分，
  Windows 与 CI 两套字体（Verdana / Liberation Sans）差约 1 CSS px 且没有 CSS 单位能表达它，中心锚定的常量只能拟合其中一家（2026-09-06 栅格门实测）。
  `choice` 的 label 是 flex 行且首项是 checkbox，flex 容器的基线默认取首项（checkbox 没有文字基线，按底边合成、
  不随字体动），所以由文案 span 单独 `align-self: baseline` 参与基线对齐，label 的基线即成为文字基线；所有 choice 文案 span 的
  `line-height` 取 pref-row 行的 `--opt-lh-body`，文字与 checkbox 均不动。
  **`action`**（按钮行）的 wrapper 与 toggle 取按钮文字基线，容器仍居中；常量是基线→光学中心。
  summary 的 margin box 仍是零高，两种锚定都不参与行高。
  校准时用 `PBP_HELP_RASTER_RANGES=1` 让栅格门在通过时也打印各角色区间，本机与 `FONTCONFIG_FILE="$PWD/scripts/ci-fonts.conf"`
  各跑一次，取两者都落在容差内的值。
- `<details>` 继续复用全局 disclosure 的 `::details-content` 折叠配方（§3.5），
  组件层不另写折叠 transition；`?` 本身只有 `color` / `opacity` 的 `--motion-state` 悬停过渡。
  每个 `?` 各自开合，点开一个不会关掉别的（2026-11-05 用户裁决，取代 5aa9ba0c 的同面板只开一个；
  为它服务的连带收起与逐帧滚动补偿一并删除）。
  答案到下一个控件的间距开合不同（收起 0–4px、展开 8px，`.context-help[open] + *` 及收起态同伴规则），
  这段 `margin-top` 在被点的 `?` 带 `.motion-toggle` 时按答案同一时长、同一曲线过渡，
  否则它在动画第一帧一步跳 8px（2026-11-05 实测）。`.switch` 行的答案放在 label 里，
  上 6px、下 -2px 的几何由 `::details-content` 自身的 `sp-1` / `-sp-1` 外边距加答案的 `sp-2` 给出，
  不随开合变化（见 §3.5 flow-root）。
- 门：`options-context-help-tests.html` 扫完整角色注册表、相邻锚点、24px 命中区、展开归属与间距；
  `options-help-render-audit.mjs` 用真实截图像素覆盖 zh-CN/en、DPR 1/1.25/1.5/2 和五种角色。

#### 常驻说明与 ? 的分工（2026-10-30，第六轮 U6）

options 页上每一条 `.hint` 只能二选一：常驻在控件旁，或收进 `?`。**能常驻的只有下面六类**，其余（做法、格式、示例、
背景、作用范围、选项之间的区别以外的解释）一律进 `?`：

| 类别（注册表名） | 什么样的文案 | 例 |
|---|---|---|
| 成功条件 `success` | 不满足就一定失败，而失败时没有更具体的就地提示 | 服务器地址须 HTTPS、含子路径；区域与 Key 必须同区；词典文件格式 |
| 凭据去向 `credential` | 紧挨在输入凭据的字段下，一句话说清存在哪、发给谁、何时离开本机（10-15 第一轮已定） | Pinboard / Karakeep / linkding 的 Token、AI Key |
| 获取所需值的外链 `obtain` | 去哪里拿这个字段要的值：凭据、模型名、词典文件、语言代码 | 「获取 Key」、Pinboard 获取地址 |
| 状态驱动的引导 `guide` | 只在某个状态下出现、告诉你下一步 | 「可选的下一步：设置 AI」、「先打开上面的开关」 |
| 后果披露 `consequence` | 操作不可撤销、数据以明文离开本机、同步或恢复会动到哪些数据 | 标签合并不可撤销、Drive 同步范围、恢复会替换什么 |
| 状态与错误 `status` | 警示行、连接与测试结果、「为什么下面不生效」、读数；失败用红色 | 「AI 选项暂不生效」、备份「包含凭据」警告 |

- 只要某条错误提示让用户「去某个字段看看」，那个字段的 `?` 在每个选项下都必须有内容（网关选「无」也要有）。
- 「改了还没生效」不写成常驻句，由状态在需要时说（书签服务的「连接后生效」警示，U4）。
- 单选组里「选项之间的区别」常驻，写成选项名下的 `.pick-desc`（§10.2，U7），不进 `?`、也不写成名字里的括号；开关和字段名里的括号说明（作用、格式、举例）进各自的 `?`。短限定语（「（可选）」「（分钟）」）仍属名字。
- 门：注册表 `tests/options-hint-policy.json` 给页面上每条说明恰好一个类别（`?` 里的正文记为 `help`）；`options-context-help-tests.html`
  在解析后的 DOM 上穷举 `.panel .hint`，未归类、常驻类被收进 `?`、`help` 类常驻在外、注册表里有但页面上已没有，
  都会失败。没有文案也没有 id、自带 `role="status|alert"` 或 `aria-live` 的空行是运行时填写的状态行，免登记。
  `ui-contract` 检查注册表本身：类别集合固定、不重复、每项都对应真实的 message 键或元素 id，`pending`
  （政策要求进 `?` 但还没挪的）已于 2026-10-30 清空并关闭，必须保持为空。
- 没有标签或小标题可挂的说明，挂在它所在的按钮行上（`action` 角色）：离线英汉 / 汉英词典的作用说明是各自导入工具栏
  （`.context-help-action-row > .vocab-toolbar`）的 `?`，工具栏的首个按钮提供文字基线，空的状态槽不占 flex 间距；
  生词页「导出为文件」的完整 TSV 说明是该组小标题的 `?`（`group`）。

---

## 3. 状态反馈（hover / active / focus-visible / disabled）

**一等条目**。现状至少五种按压语言并存，本节把三表面收敛成两种（`.btn` 族一种、可点行一种）。
popup 原先「维持现状并记录在案」的那一条已于 2026-08-07 结清（裁决 5/6 改判）。

### 3.1 裁决表

| # | 现状（证据） | 表面 | 裁决 | 理由 |
|---|---|---|---|---|
| 1 | `options.css:346` `.btn:active { transform: translateY(1px) }`，`:341` 的 `transition` 只列 `background/border-color/color`——**transform 不在过渡里 = 瞬时**。`a373dbd` commit message 写明「press must read instantly」，且这些按钮随后要在多秒网络调用里发呆，按压是唯一确认点击落地的信号 | options | **半保留半推翻**：保留「瞬时」，推翻「translateY」 | 瞬时性是这条裁决真正论证过的部分，且论据（按钮随后 inert）在 library 同样成立；位移量的选择当时没有被论证 |
| 2 | `library.css:124` `.btn:active { transform: scale(0.97) }`，注释「a press-down affordance that also reads on wide/short buttons where a 1px vertical nudge is barely visible」；`:120` 的 `transition` **含** `transform var(--motion-state)`（150ms 动画） | library | **半保留半推翻**：保留「scale(0.97)」，推翻「transform 进 transition」 | 几何论证成立：本仓库大量按钮是 200px 宽 / 20–26px 高的扁按钮与 26px 图标方块，1px 纵向位移在这种比例上读不出来；scale 与尺寸成比例。过渡则与裁决 1 冲突，按裁决 1 去掉 |
| **收敛结果** | — | options + library | **`.btn` 族唯一按压语言 = `transform: scale(0.97)`，不进 `transition`（按下与回弹都瞬时）** | 两条既有裁决各保留自己真正论证过的那一半；`a373dbd` 的核心结论「同页不得有两种按压」在此从「同页」扩到「同族跨表面」 |
| 3 | `library.css:945` `.vocab-stat-chip:active { transform: translateY(1px) }` | library | **推翻** → 改 `scale(0.97)` 瞬时 | stat-chip 是 `aria-pressed` 切换钮，视觉家族归 chip、按压家族归按钮；20px 高的扁 chip 上 1px 位移不可见，与收敛结果同理 |
| 4 | `library.css:509` `.notes-sib:active { background: color-mix(--lib-fg 9%, --lib-bg); transition-duration: 0s }`，`a373dbd` 补齐，与同侪 `.notes-hit-btn:active` / `.notes-card-top:active` 同配方 | library | **保留**，并升格为第二种按压语言 | 这些是**整行可点**元素，不是 `.btn`。`scale()` 会连带缩放子元素与文字（行文字发糊）、并在密集列表里破坏相邻行的视觉对齐。行按压 = 瞬时背景加深、禁 transform，是正确的分家而不是漏收敛 |
| 5 | `popup.css:2072` `#submit-btn:hover, .qbtn:hover { transform: translateY(-1px) }`，包在 `@media (hover:hover) and (pointer:fine)` 里；`:2067` 注释：这是本页唯一改几何的 hover，touch 上 `:hover` 会 latch，按钮会停在抬起态 | popup | **~~不动~~ → 推翻，整条删除**（用户裁决 A，2026-08-07） | 抬起是 popup 独有的第三种 hover 语言；hover 统一为「填充变化」之后它没有存在理由。删掉最后一个几何 hover 之后那个 media query 块本身也空了，一并删除。其门控规则仍作为 §7.5 保留，管的是**未来新增**的几何 hover |
| 6 | `popup.css:573` `#submit-btn:active { transform: translateY(0); box-shadow: none }`（从 hover 抬起态回位） | popup | **~~不动~~ → 推翻**（同上） | 「按下回位」只有在「hover 抬起」存在时才成立，裁决 5 删掉前提，这条随之作废。popup 全表面按压收敛到 `scale(0.97)`——原先并存四种（`preset-btn` 已是 scale、`md-strip-btn`/登录钮 `translateY(1px)`、`qbtn` 换底+回位、`fc-btn`/`header-ic`/offline 行内动作**没有** `:active`），后者五个同时补齐，§3.4「每个可按压元素都必须有 `:active`」在 popup 首次真正成立 |
| 7 | `a373dbd` 删掉 `a.btn` 的 `scale(0.97)` + transition 覆盖，理由「同页两种按压 + press must read instantly」 | options | **保留结论并扩大适用范围** | 本裁决表就是这条结论从「同页」扩到「同族跨表面」的执行 |
| 8 | hover 颜色过渡：两表面 `.btn` 均为 `transition: background/border-color/color var(--motion-state)`（150ms） | options + library | **保留** | 颜色/hover 变化用默认 `ease`，150ms 落在 100–300ms 区间内；逐属性列出而非 `all` |
| 9 | `:disabled { opacity: 0.45; cursor: not-allowed }` | options + library | **保留** | 两表面一致；opacity 同时压前景与背景，对比度必然下降——WCAG 1.4.3 豁免禁用控件，**对比度断言必须跳过 `:disabled`**，不要「修」它 |

### 3.2 结构配方（状态部分，与 §1.2 同源）

```css
.btn:hover:not(:disabled)  { background: var(--{ns}-btn-hover); }
.btn:active:not(:disabled) { transform: scale(0.97); }   /* transform 不在 transition 列表内 */
.btn:focus-visible         { outline: 2px solid var(--{ns}-accent); outline-offset: 2px; }
.btn:disabled              { opacity: 0.45; cursor: not-allowed; }

/* 行按压语言（整行可点元素；不属于 .btn 族，配方在此登记以免被误当遗漏） */
.<row>:hover  { background: color-mix(in srgb, var(--{ns}-fg) 5%, var(--{ns}-bg)); }
.<row>:active { background: color-mix(in srgb, var(--{ns}-fg) 9%, var(--{ns}-bg)); transition-duration: 0s; }
.<row>:focus-visible { outline: 2px solid var(--{ns}-accent); outline-offset: -2px; }
```

### 3.3 几何 / 时序约束

| ID | 断言 | 层 |
|---|---|---|
| `pressInstant` | `.btn` 的 `transition-property` 不含 `transform` | `[static]` + `[render]` |
| `noTransitionAll` | 配方中不出现 `transition: all` | `[static]` |
| `motionBudget` | 配方中所有 `transition-duration` ≤200ms | `[static]` |
| `hoverGeomGated` | 任何改变几何（transform/width/height/margin）的 `:hover` 规则必须包在 `@media (hover:hover) and (pointer:fine)` 内 | `[static]` |
| `focusRingContrast` | `outline-color` vs 相邻背景 ≥3:1 | `[render]` |

### 3.4 使用守则

- 每一个可按压元素都必须有 `:active` 反馈。缺 `:active` 是 `a373dbd` 已经抓过一次的漏（`.notes-sib`）。
- 选语言看**元素形态**，不看它长得像不像按钮：有边框/背景的独立控件 → `.btn` 族（scale）；
  撑满一栏、内容自撑高度的可点行 → 行语言（背景加深）。二选一，不许第三种。
- 按压反馈禁止走 `transition`；hover 的**颜色**变化必须走 transition（否则颜色跳变读起来像故障）。
- `prefers-reduced-motion` 下不需要为按压做特殊处理——它本来就没有动画。已有的全局 reduce 块
  （`animation-duration: 0.01ms !important` 等）不动。

### 3.5 动效语言（折叠、弹层、状态；2026-11-05 收敛）

token 定义在各表面手写 `:root`（popup / options / library / md-preview），不进 composer。

| token | 值 | 用途 |
|---|---|---|
| `--motion-state` | 150ms，默认 `ease` | 颜色、透明度等状态反馈（hover / focus） |
| `--motion-pop` / `--motion-pop-out` | 140ms / 100ms，`--ease-out` | 弹层进 / 出：opacity + 4px 位移；也是折叠里文字淡入 / 淡出的时长 |
| `--motion-collapse` | 200ms，`--ease-out` | 折叠**展开** |
| `--motion-collapse-out` | 160ms，`--ease-out` | 折叠**收起**、删除列表项的退出 |
| `--ease-in-out` | — | 只用于屏上形变（chevron 旋转等），不用于进出 |
| `--ease-drawer` | — | 抽屉 |
| `linear` | — | 转圈、进度、倒计时 |

折叠配方（options `details::details-content`、library 查词 AI 详情、阅读器 `pbpFoldHeightAnimate`）：

```css
details::details-content { display: flow-root; height: 0; opacity: 0; overflow-y: clip; content-visibility: hidden; }
details[open]::details-content { height: auto; opacity: 1; content-visibility: visible; }
/* 基础规则 = 收起；[open] 规则 = 展开 */
html.motion-ready details.motion-toggle::details-content {
  transition: height var(--motion-collapse-out) var(--ease-out),
              opacity var(--motion-pop-out) var(--ease-out),
              content-visibility var(--motion-collapse-out) allow-discrete;
}
html.motion-ready details.motion-toggle[open]::details-content {
  transition-duration: var(--motion-collapse), var(--motion-pop), var(--motion-collapse);
  @starting-style { height: 0; opacity: 0; }
}
```

`display: flow-root` 不能省：`content-visibility: hidden` 自带布局包含，盒子只在收起时兜住子元素的外边距。
展开第一帧它变 visible，首个子元素的上外边距穿出盒子，下方内容一步跳下（`.switch` 帮助答案 6px、
折叠正文 2px）；末个子元素的负下外边距要等高度落回 `auto` 才穿出，于是最后一帧回弹（`.switch` 2px）。
收起反过来：先跳 2px、最后一帧跳 6px，就是「收尾卡一下」。flow root 在任何状态都兜住外边距，
高度就是全部位移（2026-11-05 逐帧实测，修后各角色开合单调、终态逐像素不变）。

守则：

- 进出都用 ease-out，退出比进入快。旧的 ease-in-out 200ms 前 60ms 只走 9%，读起来是「先卡后跳」。
- 只动 transform / opacity。折叠与删除列表项可以动 height，但必须同时带 opacity，文字先于裁切线淡出、
  晚于裁切线淡入。会让正文重排的属性（margin、width、max-width 等）永不过渡。唯一例外：随折叠一起变的
  `margin-top`（`?` 答案到下一个控件，§2.5）只在 `.motion-toggle` 期间、按折叠同一时长与曲线过渡，
  它只平移、不让文字换行，否则会在动画起点一步跳位。
- 动效跟着用户点的那一下走：只有被点的那个折叠动画，用户没点的东西不动。
- 永不动画：首屏、标签页切换、按压（§3.1）、键盘触发（`click.detail === 0`）、程序恢复（pp-acc 恢复、
  搜索跳转展开祖先）、筛选与排序。options 的 `.motion-toggle` 与 library 的 `.dict-motion` 只在指针点击时加上，
  400ms 后撤掉。
- 可反复触发的 UI 用 transition / `@starting-style`；keyframes 只留给状态循环（转圈、忙碌脉冲）。
  不能给 keyframes 后补 `motion-ready` 门控：类名落下时动画会重播。
- 删除列表项：`library.css` `.notes-card.card-exit` 用 `--motion-collapse-out`，`library-vocab.js`
  `_vocabExitHoldUntil` 等 180ms（退出时长加一帧），两处一起改。
- `prefers-reduced-motion: reduce`：全局 reduce 块的 `*` 匹配不到 `::details-content`，options 单独写一条
  `details::details-content { transition-duration: 0.01ms !important; }`，且不能并进 `*` 那条选择器列表
  （不支持该伪元素的 Chromium 会让整条规则失效）；library 查词折叠与阅读器折叠在 JS / 选择器里自行门控。
- 门：`tests/ui-contract-tests.mjs` 钉住 options 折叠配方（含 flow-root、`.switch` 答案的固定外边距与
  答案后间距的同曲线过渡）、`?` 悬停过渡、reduce 规则，以及 options.js 点击门（只标记被点的折叠，
  不关闭其他 `<details>`、不做滚动补偿；键盘与减弱动效瞬时）。

---

## 4. 危险操作分级（两档）

**适用**：三表面。popup 的 solid 档 2026-08-07 起也由配方发射（§0 有 warn-on-warn 的退役记录）；
quiet 档在 popup 目前只有 `.del-btn` 一个消费者。

### 4.1 两档定义

| 档 | 出现位置 | 前景 | 底/边 |
|---|---|---|---|
| **quiet destructive** | 除确认弹层外的**所有**破坏性动作：列表行删除、详情面板删除、批量工具条删除 | `--{ns}-danger-quiet-fg` | 沿用宿主按钮的 chrome（`.btn` 有底有边 / `.ghost` 透明）；hover 才升出淡红底与红边 |
| **solid destructive** | **只有**确认弹层的确认钮（`.confirm-popover .confirm-yes`） | `--{ns}-on-danger` | `--{ns}-danger` 实底 |

「档」只规定**颜色权重**，不规定 chrome。同一档在密集工具条里（`.btn` 常规底与边）和在阅读正文流里
（`.ghost` 透明）看起来轻重不同——这个差异由所处容器提供，不需要第三档 CSS。

### 4.2 结构配方

```css
/* quiet：类名沿用 .btn.danger，配方重定义。JS 侧 className 无需改动
   （library-vocab.js:539 / library-notes.js:405 已经是 "btn btn-sm danger"） */
.btn.danger { color: var(--{ns}-danger-quiet-fg); border-color: color-mix(in srgb, var(--{ns}-danger) 55%, var(--{ns}-border)); }
.btn.danger:hover:not(:disabled) { background: color-mix(in srgb, var(--{ns}-danger) 8%, var(--{ns}-btn-bg)); }

/* quiet + ghost chrome：阅读面（详情面板）的删除按钮 */
.btn.danger.ghost { border-color: transparent; background: transparent; }
.btn.danger.ghost:hover:not(:disabled) {
  background: color-mix(in srgb, var(--{ns}-danger) 8%, var(--{ns}-bg));
  border-color: color-mix(in srgb, var(--{ns}-danger) 45%, transparent);
}

/* solid：唯一允许的实底红 */
.confirm-popover .confirm-yes {
  background: var(--{ns}-danger);
  color: var(--{ns}-on-danger);
  border-color: var(--{ns}-danger);
}
/* hover 保持 background 不变，只加 inset 环——这正是 13 套预设现在的做法
   （options.css:441 / library.css:194）。默认表面现状是把底色压深（#a00 / --lib-danger 的旧 fallback），
   收敛到预设的做法后所有表面一致；代价见附录 C14。 */
.confirm-popover .confirm-yes:hover { box-shadow: inset 0 0 0 1px var(--{ns}-on-danger); }
```

### 4.3 消费 token 对

| 属性 | token | 派生要求 |
|---|---|---|
| quiet 前景 | **`--{ns}-danger-quiet-fg`** | `fgToAAMulti(danger, [bg, panel, btn-bg, mix(danger 8%, bg), mix(danger 8%, btn-bg)])` ≥4.5:1。前三项覆盖静止态页面底/面板底/按钮底，后两项覆盖 ghost 与常规按钮的最终 hover 填色 |
| quiet hover 底 | `color-mix(danger 8%, <bg / btn-bg>)` | 两种最终填色都纳入 `danger-quiet-fg` 派生；render audit 等状态过渡结束后再测实际 `color-mix` 结果 |
| solid 底 | `--{ns}-danger` | 既有 |
| solid 前景 | **`--{ns}-on-danger`** | `pairToAA(danger)` ≥4.5:1。现状 `.confirm-yes` 用 `--lib-panel` / `--opt-panel` 当前景，这是**未经审计的借用**，本 token 就是来取代它的 |

### 4.4 几何 / 结构约束

| ID | 断言 | 层 |
|---|---|---|
| `solidDangerScope` | 配方里 `background: var(--{ns}-danger)` 只出现在 `.confirm-popover .confirm-yes` 选择器上 | `[static]` |
| `dangerPaired` | 任何声明 `--{ns}-danger` 作背景的规则必须同规则声明 `--{ns}-on-danger` 作前景 | `[static]` |
| `dangerQuietContrast` | `danger-quiet-fg` vs bg / panel / btn-bg 三者均 ≥4.5:1；hover 态同测 | `[render]` |

### 4.5 使用守则

- **判断题**：这颗按钮点下去会不会立刻发生不可撤销的事？会 → 它一定在确认弹层里 → solid。
  它只是打开确认弹层 / 只是删一条可再抓取的本地记录 → quiet。**没有第三种答案。**
- 视觉权重随「距离真正执行」的远近递增：入口安静、确认响亮。同一个删除动作在两个位置权重不同是对的。
- **缺陷 6 的形状**：`.notes-detail-delete` 与 `.vocab-detail-delete` 常亮红字红边地嵌在 15px/1.65
  行高的阅读正文流里，没有任何降噪。它们归 quiet + ghost。
- **生词列表删除入口（用户裁决 2026-10-07）**：移除逐行叉按钮，与笔记列表一致。每行只有打开详情的阅读按钮，
  单项删除使用详情垃圾桶；批量栏删除也支持只选中一项，均保留确认与账号校验。两行文字恢复全宽，分组仍在第二行右侧，
  不为删除预留动作列；行高 54 / 42px、行距 56 / 44px 不变。整个列表仅一个 Tab 停靠点，Up/Down/Home/End 移动，
  Ctrl/Shift+Space 多选，左右方向键不再切换到行内操作。
- **`.notes-detail-delete.is-error` 是类级联依赖**（`library.css:442`）：失败标记用 `box-shadow` 而不是
  background，注释写明理由是「`.btn.danger:hover` 的 background 会赢过它并在下一次指针经过时抹掉失败痕迹」。
  改 danger 配方**必须**复核这个标记在新配方下仍可见——进附录 A 人审清单，不是自动门能判的。

---

## 5. chip / badge

**适用**：几何三定律三表面通用；颜色对三表面通用。施工排期见附录 C。

### 5.1 pill 三定律

1. **圆角 = 高度 / 2**。声明 `border-radius: var(--{ns}-radius-full)`（9999px）即等价——浏览器把它钳到
   短边的一半。断言时取**有效半径** `min(declared, height/2)`，不要读 computed 的 9999px。
2. **水平 padding ≥ 有效圆角半径**。否则弧线切进文字的可视包围盒，首尾字符贴边。
3. **垂直 padding ≥ 2px**。垂直 padding 为 0 时 chip 高度完全由行盒撑出，配上满圆角就是缺陷 3
   的确切形状（`.vocab-group-chip` 现状 `padding: 0 4px`）。

定律 1、2 只约束 pill（`radius-full`）；定律 3 约束所有 chip/badge，包括用 `radius-sm` 的方角 chip
（原例 `.vocab-stat-chip`，`padding: 1px 8px`；2026-10 已退役，状态筛选改为 `.lib-toggle`，C59）。

### 5.2 结构配方

```css
/* chip 阶：line-height 14px + padding-block 2px -> 无边框高 18px（有效半径 9px）、带边框高 20px（10px）。
   水平 10px 覆盖两种情况的有效半径。字号 11-12px 在阶内浮动（11px 是全表面文字下限，§10.3 textFloor），高度由 line-height 钉死。 */
.<chip> {
  display: inline-flex;
  align-items: center;
  padding: 2px 10px;
  font-size: 11px;         /* 实例可取 11-12px，不改 line-height；10px 触 textFloor */
  line-height: 14px;
  border-radius: var(--{ns}-radius-full);
  background: var(--{ns}-chip-bg);
  color: var(--{ns}-chip-fg);
}

/* 可按压 chip（aria-pressed 切换钮）追加按钮族的状态语言，不追加按钮族的几何 */
.<chip>[aria-pressed]:hover  { background: var(--{ns}-btn-hover); }
.<chip>[aria-pressed]:active { transform: scale(0.97); }
.<chip>[aria-pressed]:focus-visible { outline: 2px solid var(--{ns}-accent); outline-offset: 2px; }
```

方角 chip（`radius-sm`，原例 `.vocab-stat-chip`，2026-10 已退役，C59）沿用同一 padding-block（≥2px）与 line-height，
只换 `border-radius`；定律 2 不适用。

**可选中 chip（`selectable`）**——chip 是一颗视觉隐藏的 radio / checkbox 的**面**：
`<label class="tag-gov-chip"><input type="radio|checkbox"><span class="tag-gov-chip-face">…</span></label>`。
静息为**中性**填充——`background: var(--{ns}-btn-bg)` + `color: var(--{ns}-btn-fg)`，未选中 hover 换
`var(--{ns}-btn-hover)`（`pairColorWith` 复用同一色对）——只有 `input:checked + face` 才吃 chip 对：
一排全是 accent 色的标签就没有「选中」可表达了。静息/hover 复用 Soft Fill 控件对而不是自造一个
fg-tint-of-panel 填充，是因为 `btn-bg`/`btn-fg`（及其 `btn-hover` 搭档）在每套主题下都被 contrast-audit
钉在 ≥4.5:1，而 fg 混 panel 不是被审计的 token 对——2026-09 曾在 solarized-dark 量出 4.39:1（该主题
fg/panel 基线本就只有 4.86:1，任何 fg 浸染都会吃掉这点余量）。input 绝对定位、`opacity: 0` 盖在面上（不是 `display: none`：
要保键盘与读屏语义），焦点走 §7.3 `borderless`（1px accent 核 + token 光晕），挂在 `input:focus-visible + face`。
几何仍是本族三定律；≥24px 命中区由外层 `label` 的 padding 提供，不加高 chip 面。**不用 `:has()`。**

### 5.3 消费 token 对

| 属性 | token | 派生要求 |
|---|---|---|
| `background` | **`--{ns}-chip-bg`** | 新增派生。现状 `tag-bg`/`tag-fg` 直取 palette **无 AA 校正** |
| `background`（档位可分辨性，Task 2） | `--{ns}-chip-bg` | `fillDistinct(chip, [btn-bg], accent)` ≥6 ΔE2000 vs `--{ns}-btn-bg`——三表面（popup 自 Task 4/taste-uplift-batch3/D9 起同路，`chipMode: "verbatim"` 已退役，见 §1.2 tonal 段） |
| `color` | **`--{ns}-chip-fg`** | `fgToAA(chip-fg, chip-bg)` ≥4.5:1。chip 若可按压（`[aria-pressed]`，hover 底换成 `btn-hover`），改用 `fgToAAMulti(chip-fg, [chip-bg, btn-hover])` |
| `color`（popup only，AI 标签族 `.stag.ai`，Task 4/taste-uplift-batch3/D8） | **`--pp-ai-chip-fg`** | `fgToAAMulti(accent2, [chip-bg, btn-hover])`——种子是 `--pp-accent2`（`.action-link`/`.regen-link` 共用的原始紫，无 AA 保证）而非 `tag-fg`，派生须在 `chip-bg` 自己的 tinted finalization **之后**跑（读最终 chip-bg，不是 tint 前的 tag-bg） |

popup 现有的 `--pp-tag-bg` / `--pp-tag-fg` 是同一角色的旧名。Task 5 发射新名、消费点迁移完成后
**退役旧名，不留别名**——两套真源迟早会漂移。`--pp-ai-chip-fg` 是 popup 独有的第三个 chip 文字角色，
不是 `chip-fg` 的别名——AI 建议的标签需要保留紫色识别度，`chip-fg` 走中性色。

### 5.4 几何约束

| ID | 断言 | 层 |
|---|---|---|
| `padGteRadiusH` | pill chip：`padding-inline ≥ min(border-radius, height/2)` | `[render]` + `[static]` |
| `padVMin` | 所有 chip/badge：`padding-block ≥ 2px` | `[render]` + `[static]` |
| `chipTextContrast` | `chip-fg` vs `chip-bg` ≥4.5:1；可按压 chip（`[aria-pressed]`）hover 底是 `btn-hover`，故其 `chip-fg` 须对 **`[chip-bg, btn-hover]` 双背景**同时 ≥4.5:1（同 §1.3 的 `fgToAAMulti` 模式） | `[render]` |

### 5.5 使用守则

- 圆角**不是常数选择题**：32px 高的 chip 配 16px 圆角是标准药丸，同样 16px 放到 400px 卡片上根本看不出圆角。
  chip 用 `radius-full` 让它自己算；卡片/面板用 `radius-md`/`radius-lg`。
- **`.notes-meta-chip` 不属于 chip 族**：它是站点名/日期/语言的裸文本 span，刻意无药丸外观。
  真正提供药丸的是复合类里的 `.vocab-group-chip`。给 `.notes-meta-chip` 加背景会让每条元信息都变成标签，
  是本节要防的事故。
- **`.vocab-status-chip` 现状零规则**（DOM 里有这个类，CSS 里没有任何声明），退化成裸 `.notes-meta-chip`。
  它归 chip 族还是保持裸文本，是设计判断题，进附录 A 人审清单——本规范不替它拍板，也不许施工者顺手
  给它套一个配方了事。

---

## 6. 表单控件（input / select / textarea / checkbox / radio）

**适用**：`.fg` 字段配方**只发射 options**（composer `formRules(ns)` 的 `ns === "opt"` 守卫）；popup 与
library 都没有一个 `class="fg"`（`ui-vocabulary.json` 也只在 options 名下登记 `fg`）。popup 的值盒子
（阶段 4 起）从 `FIELD_TARGETS.pp`（`composers/ui-components.mjs`，同一个 `formRules`）拿到同一套字段
语言的**颜色半边**：静息 / 悬停 / 聚焦三态、占位符与乘客文字，选择器一律带类型，三态特异性逐盒严格递增
（§6.2 popup 列）；形状半边（宽、内距、圆角、`border-width` / `border-style`）与光晕留在 popup.css
手写区，手写区在值盒子上不写任何颜色。library 的值盒子（三个搜索框、`#vocab-group-filter-btn` /
`#vocab-lookup-lang-btn` 两个列表框按钮（2026-10 起，C58；`.xp-dict-lang` 已并入）、两处 `.vocab-group-unit` 壳与乘客、笔记框）自阶段 4 起由
`FIELD_TARGETS.lib` 生成颜色半边（填充、四边、键入文字、占位符、悬停、聚焦边；原生 select 随 2026-10 重新设计全部换成列表框后，`--lib-field-chevron` 已停止发射），三态同样逐盒
严格递增；形状半边（高度、内距、圆角、宽度、边框宽度与样式）、§6.4 记录的 sm 阶（2026-10 起为 library 密度阶 28 / 24，C57）、焦点环 `box-shadow` 与
z-index 抬升、forced-colors 兜底仍手写在 library.css。手写区不得再给值盒子写颜色、`border` 简写或 chevron
（ui-contract 钉住）。
**代价**：`.fg` 是 options 独占词汇，别的表面加 `class="fg"` 会静默失效——要用就先改 composer 守卫。

### 6.1 结构配方

```css
/* 字段基类——颜色半边（生成区 formRules，只发射 options；--opt-field-* 由 _ui-derive.mjs deriveFieldRoles 派生） */
.fg input[type="text"], .fg input[type="password"], .fg input[type="number"], .fg select, .fg textarea {
  width: 100%;
  padding: 4px 8px;
  font-size: 13px;
  line-height: 16px;
  font-family: inherit;
  border: 1px solid var(--opt-field-border);
  border-radius: var(--opt-radius-md);
  background-color: var(--opt-field-bg);
  color: var(--opt-field-fg);
  -webkit-appearance: none; appearance: none;
  box-shadow: none;
  transition: border-color var(--motion-state) ease, background-color var(--motion-state) ease, box-shadow var(--motion-state) ease;
}
/* 状态规则逐个点名五种值盒子（阶段 4）：裸 `.fg input` 会连 .pick / .switch 里的 radio / checkbox 叠层一起涂。
   悬停排除聚焦触发与 :disabled，写成一个 :not() 列表：带类型的输入框 (0,4,1)，select / textarea (0,3,1) */
.fg input[type="text"]:hover:not(:focus, :disabled), .fg input[type="password"]:hover:not(:focus, :disabled),
.fg input[type="number"]:hover:not(:focus, :disabled), .fg select:hover:not(:focus, :disabled), .fg textarea:hover:not(:focus, :disabled) {
  background-color: var(--opt-field-bg-hover); border-color: var(--opt-field-border-hover);
}
.fg input[type="text"]:focus, .fg input[type="password"]:focus, .fg input[type="number"]:focus, .fg select:focus, .fg textarea:focus {
  outline: none; background-color: var(--opt-field-bg-focus); border-color: var(--opt-field-border-focus);
}
.fg input[type="text"]:focus-visible, .fg input[type="password"]:focus-visible, .fg input[type="number"]:focus-visible,
.fg select:focus-visible, .fg textarea:focus-visible { box-shadow: var(--opt-focus-ring); }
.fg input::placeholder, .fg textarea::placeholder { color: var(--opt-field-placeholder); }

/* 形状 = 上面这条配方本身：四边同一框色、四角同一个 md，没有底边（阶段 4，附录 C50）。
   手写区不再有形状规则；列表框按钮（<button>，不在配方选择器里）在自己的规则里写同一个 md。 */
/* 指针移到密钥眼睛上（输入框的兄弟节点）时，悬停态挂在 .key-wrap 上继续生效 */
.fg .key-wrap:hover:not(:focus-within) :is(input[type="text"], input[type="password"]):not(:disabled) {
  background-color: var(--opt-field-bg-hover); border-color: var(--opt-field-border-hover);
}

/* 融合壳里的字段（library 分组输入，sm 阶：壳 1px 边 + 输入 control-h − 6 = 28 / 24，与同行的 .btn-sm 等高） */
.vocab-group-unit input[type="text"] { height: calc(var(--lib-control-h) - 6px); padding: 0 var(--lib-control-pad-x-sm); font-size: calc(var(--lib-text-body) - 1px); line-height: calc(var(--lib-control-h) - 6px); }

/* 原生控件着色（三表面） */
input[type="checkbox"], input[type="radio"] { accent-color: var(--{ns}-accent); }
.fg input[type="checkbox"]:focus-visible { outline: 1px solid var(--{ns}-accent); outline-offset: 2px; box-shadow: var(--{ns}-focus-ring); }
```

`.fg select` 的自绘 chevron（`background-image` / `background-repeat` / `background-position` **写成
长手属性**，让只设 `background-color` 的主题覆盖不至于抹掉箭头）与 `.fg textarea` 的等宽字体栈是页面级
特例，**留在手写区**，不进生成区。箭头图像本身是逐主题派生的 `var(--opt-field-chevron)`（§6.2，阶段 4）：手写区只写
长手属性与 `background-image: var(--opt-field-chevron)`；值盒子规则的 `url()` 里不许再出现 `%23<hex>` 这类颜色字面量
（ui-contract）。原来按 8 个深色预设枚举的 `%23aaa` 孪生规则已删。

**字段 = 只有填充（阶段 4，2026-09-30 用户裁决，spec `2026-09-30-ui-fields-stage4-design`；取代 B+ 的底边与 `md md sm sm`，附录 C50）**。值盒子靠填充自证身份：四边同一框色（塌陷进填充，§9.1 律 1；framed 主题是 pilot 框），四角同一个 md 圆角，不画底边。静息边界只剩填充对宿主 ≥1.10，这是用户确认过的 WCAG 1.4.11 取舍（W3C 理解文档图 22 的严格读法要 ≥3:1，spec §1.3；§9.1 律 9）。状态正序：悬停时填充朝远离宿主的方向走一档（比宿主浅的填充再变浅、比宿主深的凹井再加深，终审裁决 R12），四边换成 `field-border-hover`（未与宿主分离的 framed 主题 terminal、rose-pine 除外：它们的填充不变，由框承担悬停，见 §6.2），聚焦时四边都是 `field-border-focus` 并加光晕。键入的文字是 `--opt-field-fg`，与占位符 `--opt-field-placeholder` 至少相差 1.4:1，「空」不会读成「已填」（终审裁决 R13，见 §6.2）。
聚焦的显著度来自「聚焦色的四边 + 光晕」：悬停只换填充（未分离的 framed 主题换框色），聚焦改涂 `field-border-focus` 并加环（开工前裁决 P14；它的前提「悬停只动一条底边」随底边一起退役）。`field-border-focus` 只保证对填充 ≥3:1。
- 特异性：值盒子的颜色与形状只来自生成配方，手写区没有与它同级、靠源序抢边或抢角的规则。B+ 形状半边那套「静息靠源序拿回底边、手写 hover (0,4,1)、手写 focus (0,3,1)」的配合随底边一起删除。
- 取代关系：本段取代阶段 0 的「底 `--opt-panel` + 边 `--opt-border`」手写覆盖，以及 3c 裁决 A 的 hover 边 `color-mix(input-border 55%, fg)`，及终审 B1 把混合基改为 `--opt-border`（4019b3a4）。两条手写规则在 45c0b909 删除；`.fg select` 的手写 hover 与 `--opt-select-hover-bg` 在 11dc12b6 删除。B+ 的形状半边（底边三态与 `md md sm sm`）在阶段 4 删除（附录 C50）。
- 列表框按钮同族：四边同一框色、四角 md，hover 不借用 focus 色。原生 `select` 回退与窄屏页签选择器与文本框同形。ui-contract 的形状扫描钉住这一点：任何值盒子手写规则上的底边 / block-end 属性、上下不同的多值 `border-color`、多值 `border-radius`、逐角圆角长手属性，或任何引用 `--opt-field-edge` 的值都 FAIL；列表框按钮与生成配方的圆角各自钉为 `var(--opt-radius-md)`。
- 悬停与聚焦的触发伪类（阶段 4，spec §2.1）：`.fg` 文本 / 密钥 / 数字 / textarea / 原生 select 聚焦用 `:focus`，悬停写 `:hover:not(:focus, :disabled)`；列表框按钮聚焦用 `:focus-visible`，悬停写 `:hover:not(:focus-visible, :disabled)`；窄屏页签选择器（聚焦同样用 `:focus-visible`）与侧栏搜索框没有悬停（二者都坐在页面底 `--opt-bg` 上，见下文侧栏搜索框一条）。融合单元 `.key-wrap` 的悬停挂在壳上，排除壳的 `:focus-within` 与输入框的 `:disabled`。排除写成一个 `:not()` 列表，带类型的生成悬停停在 (0,4,1)，select / textarea 停在 (0,3,1)。ui-contract 逐条扫描值盒子的悬停规则，检查两项排除都在。
- 聚焦压过悬停的写法（开工前裁决 R1）：options 用**互斥写法**——每条悬停都排除自己的聚焦触发伪类（`:not(:focus)` / `:not(:focus-visible)`，融合单元排除壳的 `:focus-within`），聚焦与悬停不会同时命中同一个盒子；`.key-wrap` 的聚焦框另按特异性校准，(0,5,1) 严格高于任何能涂密钥输入框的悬停（生成的带类型悬停 (0,4,1)），单元悬停 (0,6,1) 靠 `:not(:focus-within)` 与它互斥。popup / library 用**阶梯写法**（阶段 4 Task 6 起的 `FIELD_TARGETS`）（悬停 = 静息 + `:hover`，排除项包进 `:where(...)`；聚焦 = 静息 + 聚焦触发 + 计分的 `:not(:disabled)`；静息 < 悬停 < 聚焦严格递增）。两种写法都满足 spec §2.1「聚焦压过悬停，不靠源序」。
- 密钥眼睛与列表框 chevron 涂字段次级墨色 `--opt-field-placeholder`。改用它的理由是反事实的：眼睛挪到字段填充上以后，若继续用 `fg-hint`，dracula 在新的 hover 填充上只有 2.76:1（改动前眼睛画在 panel 上，是 5.32:1，见 C49）。眼睛的悬停 ghost 底按「它下面字段此刻实际涂的填充」混色：单元只被悬停、未聚焦时，字段处于悬停态（见下文 `.key-wrap` 悬停规则），`.key-toggle:hover` 混在 `--opt-field-bg-hover` 上；单元持有焦点时，聚焦框胜出、字段涂 `--opt-field-bg-focus`，由 `.key-wrap:focus-within .key-toggle:hover`（(0,4,0)，压过 (0,2,0)）改混在它上面。原来两态都混在悬停填充上，凹井主题的悬停填充比静息更深，聚焦时 ghost 底对实际坐着的聚焦填充只剩 1.113:1（gruvbox-dark）、1.094:1（catppuccin-mocha），几乎看不见（B+ 复审 M1）。墨色是字段的键入文字色 `--opt-field-fg`（阶段 4 统一「值盒子里的小按钮悬停底 = `field-fg` 8% 叠在当时的壳填充上」，spec §2.2；原来是 `--opt-fg`，只在 nord-night、solarized ×2、catppuccin-latte 四块上不同），混色比例保持 8%，刻意偏淡：唯一一次更重的眼睛底色——第五轮画在聚焦态上的 10% ghost 填充——被当场否决，理由是它读成一块浮在字段上的色块（附录 C33，options.css 的眼睛聚焦注释也有记录）。换对混色基后两个凹井主题回到约 1.2:1；ui-contract 逐块逐态重算 ghost 底对它下面填充的对比，下限取 `FILL_SEPARATE_MIN`（1.10:1，本项目「填充自成一层」的分离下限，§9 第 2 条，从 `_ui-derive.mjs` 导入而非另写字面量），15 个块两态最低 1.122:1（solarized-light 悬停填充），并钉住两条规则与「凡是给 `.key-wrap` 输入框涂底色的规则只能是这两条读到的规则」这一类别。
- 密钥眼睛的聚焦环（§7.3 `inset` 落位）芯用 `--opt-field-border-focus`，不用 `--opt-focus-bd`：环画在字段填充上，flexoki-light 的 `focus-bd` 对这层填充只有 2.73:1（开工前裁决 P7）。
- `.key-wrap` 的聚焦框写成 `.fg .key-wrap:focus-within :is(input[type="text"], input[type="password"]):not(:disabled)`，特异性 (0,5,1)。眼睛持有焦点、指针又停在输入框上时，聚焦的填充、四边与光晕靠**严格更高的特异性**压过带类型的生成 hover (0,4,1)，不靠源序（阶段 4，spec §2.1）。ui-contract 的胜者扫描只接受严格更高。
- 眼睛是输入框的兄弟节点、绝对定位在框内右端。指针从输入框移到眼睛上时，输入框失去 `:hover`，整块悬停填充与框原来会跳回静息态（终审 C-1；Chrome 的 `cr-input` 把悬停挂在宿主上）。现在由 `.fg .key-wrap:hover:not(:focus-within) :is(input[type="text"], input[type="password"]):not(:disabled)` 以 (0,6,1) 重申悬停的填充与四边（只对启用的输入框，与所有值盒子的悬停一样排除 `:disabled`）；它带 `:not(:focus-within)`，与上一条的聚焦框互斥，焦点在哪一块都是聚焦框胜出。checklist 的 hover 行只能悬停被测元素本身、够不到兄弟节点，所以由 ui-contract 钉住这条规则、它的两项声明（且不另写底边）与特异性次序。
- theme-name popover 输入框在 `.fg.edit-area` 内，吃整套配方；它自己的四角 sm 圆角（值盒子「四角 md」唯一的具名例外，render family 9 按名字豁免）与聚焦规则在源序更后。原来的 `html[data-theme]` 孪生规则 (0,3,2) 会冻结 hover 填充，已删除。
- 侧栏搜索框（`#options-search-input`，不在 `.fg` 内）阶段 4 起入族：静息填充 `--opt-field-bg`、四边 `--opt-field-border`，聚焦时 `--opt-field-bg-focus` + 四边 `--opt-field-border-focus` + 光晕，占位符 `--opt-field-placeholder`，键入文字 `--opt-field-fg`。它**没有悬停**（spec §6 第 3 条）：它坐在页面底 `--opt-bg` 上，而字段角色是对 panel / pf-bg 派生的，悬停一步在 catppuccin-mocha、gruvbox-dark 上会溶进页面底（1.002 / 1.003）。contrast-audit 的侧栏搜索段按 `--opt-bg` 单独查它：填充对 bg ≥1.10（F1，最低 1.1000，默认 :root）；framed 且填充对 bg 不足 1.10 的块（只有 terminal）改查框对 bg ≥1.5（F8b，2.00）。15 块里只有 flexoki-light 有可见变化（填充 `#e8e5db → #dcd9d0`，聚焦边 `#5a85b5 → #4f7db1`）。ui-contract 钉住它的静息与聚焦消费规则，也钉住「没有悬停规则涂它」；checklist 有静息、聚焦两行。窄屏页签选择器（`.mobile-tab-picker select`，≤720px）同理（Task 4 修复轮 1，控制器裁决）：它也在 `.options-nav` 里、坐在 `--opt-bg` 上，原来的悬停填充 `field-bg-hover` 对页面底在 catppuccin-mocha、gruvbox-dark 上只有约 1.002 / 1.003（spec F3 不过），所以它也只有静息与聚焦、**没有悬停**。两者静息都画 `field-bg` / `field-border`，contrast-audit 侧栏搜索段的那一行（`sidebar search + tab picker`）同时覆盖二者；ui-contract 分别钉住两者的静息与聚焦消费规则，「无悬停」扫描按 id、类型、`.options-search` 下无 `[type]` 的 input、`.mobile-tab-picker` 下的 select 认这两个盒子。
- 键入文字 `--opt-field-fg`（`FIELD_ROLES` 的第 8 个派生角色）：生成配方（含原生 select 回退）、`.listbox-btn`、侧栏搜索框、窄屏页签选择器都用它；`.key-wrap` 输入框与主题名弹层输入框经配方继承，弹层输入框不再声明自己的 `color`。阶段 4（D6）起，画在字段填充上的字一律 `field-fg`：窄屏选择器原来的 `--opt-fg` 在 nord-night、solarized ×2、catppuccin-latte 四块上随之变化（例 nord-night `#d8dee9 → #e5e9f0`）。options 的正文、标签、按钮不受影响；popup 与 library 的值盒子键入文字同样改为本表面的 `--pp-field-fg` / `--lib-field-fg`（附录 C53b / C54），变化落在同样四块上。
- forced-colors 下 UA 把四边都压成系统色，完整的框仍然可见。聚焦原本完全看不见：UA 丢弃作者 box-shadow，边色又被压成系统色，而值盒子的聚焦是「四边聚焦色 + 光晕 + `outline: none`」。阶段 4 在 options.css 文件末尾补了 `@media (forced-colors: active)` 块，给 `.fg` 文本 / 密钥 / 数字 / select / textarea、窄屏页签选择器、侧栏搜索框加 `outline: 1px solid Highlight; outline-offset: 2px`（`.listbox-btn` 早有同形规则）。放在文件末尾是因为生成的聚焦规则和窄屏选择器的聚焦规则都写了 `outline: none`，特异性相等或更低。ui-contract 检查每种值盒子都在列，且没有在强制色下生效的压 outline 聚焦规则能反超它（含 `!important` 与强制色语境内的规则，按 id、无 `[type]` 的 input 寻址的规则也算；覆盖范围见下文「门」）。连带：`.fg` 里的 radio 在强制色下可见，状态规则带类型以后，它的键盘聚焦恢复 UA 焦点环。
- 门：
  - contrast-audit 的字段段：配对行每块 8 行（聚焦边 2、次级墨色 3、键入文字 3），宿主分离段（`auditFieldSeparation`）按块的类别 6 / 5 / 3 行，侧栏搜索段（`auditSidebarSearchSeparation`，宿主 `--opt-bg`，一行同时覆盖侧栏搜索框与窄屏页签选择器）每块 1 行，15 块共 217 行，见 §6.2 末。
  - `tests/theme-ui-derive-tests.mjs` 的 pipeline walk 对 15 块逐块断言类别：pilot 声明了框 ⇔ `field-border ≠ field-bg`；无框块的填充对每个宿主 ≥ `FILL_SEPARATE_MIN`，框塌陷进填充；「framed 且静息未分离 ⇔ `field-bg-hover == field-bg`」，这类块的悬停框 == `mix(frame, fg, FRAMED_HOVER_FG_MIX)` 并满足 F8 / F8b；framed 但已分离的块悬停框 == `fillSeparate(frame, [frame], fg)`；其余块悬停填充对静息填充、对每个宿主都 ≥ `FILL_SEPARATE_MIN`，且对每个宿主不低于静息填充；`field-chevron` == `fieldChevronUri(field-placeholder)`；`field-fg` 对占位符 ≥1.4，fg 本已达标的块 `field-fg == fg` 且占位符不动。三类成员用相等式钉住：未分离 framed = {terminal, rose-pine}，已分离 framed = {dracula, nord-night}，填充夹在两个宿主之间的块 = ∅。测试里的 `hexToRgb` / `ratio` 遇到非 hex 直接抛错。侧栏搜索框与窄屏页签选择器另按 `--opt-bg`（读自 contrast-audit 导出的 `SIDEBAR_SEARCH_HOST`）读类别：framed 且填充对 bg 不足 1.10 的块查框对 bg ≥1.5，其余查填充对 bg ≥1.10；「框承担」成员用相等式钉为 {terminal}。
  - render family 14 `fieldHoverContrast` 用真指针读静息与悬停下的填充与四边。四边都必须「已绘制」（计算宽度 >0，且线型不为 none / hidden；宽度只要求 >0，因为本机 150% 缩放下 1px 边框的计算值是 0.666667px），并且同色、同宽、同线型。`FIELD_UNSEPARATED_FRAMED` 名单以外的主题读填充步：静息填充对背后底色、悬停填充对静息填充、悬停填充对背后底色都 ≥ `FILL_SEPARATE_MIN`（spec F1–F3）。名单内的主题（options 的 terminal、rose-pine）读框步：框不同于填充，悬停时填充不动，悬停框对静息框 ≥ `FIELD_FRAME_HOVER_MIN`（1.30）且 ΔE2000 ≥ `FIELD_FRAME_HOVER_MIN_DE`（6），画在填充上比静息框更强。类别按名单钉住，不按实测比值重新分类（spec §2.4）。群体包含 `button.listbox-btn`。
  - checklist 的 `borderSidesEqVar`（四边都等于 token 且都已绘制）：4 个值盒子的静息、悬停、聚焦三态都用它，分别对 `field-border` / `field-border-hover` / `field-border-focus`。B+ 的 `edgeColorEqVar` 词汇已删除，`borderColorEqVar` 回到只看顶边的原义（`.pick-mark` 这类整圈环）。
  - render family 9 `radiusScale` 对值盒子执行正向律：四角都等于本表面的 `--*-radius-md`。值盒子按名字列出（`valueBoxes`），具名例外是主题名弹层输入框与 `.tags-input-wrap.ac-open`；sweep 打印逐表面、逐种类的实测计数，options 缺任何一种必需种类（`RADIUS_VALUE_BOX_REQUIRED`）即报 SETUP ERROR。融合壳只豁免后代，壳本身参与度量。
  - ui-contract 的值盒子形状扫描：值盒子的手写规则不许有底边 / block-end 属性、上下不同的多值边色、多值 `border-radius` 或逐角圆角长手属性，也不许引用 `--opt-field-edge*`（B+ 形状半边的类别形式，取代原先只查原生 select 的 fill-only 检查）。
  - ui-contract 的值盒子颜色扫描：按选择器的主体复合判定，值盒子 id 从 options.html 采集，另抓「让任何一边不画」的写法（物理或逻辑边、简写或长手，终审 G4）、`background` / `background-color` 取 `transparent` / `none` 抹掉填充（G2）、任何值盒子（阶段 4 起含原生 select、窄屏选择器与侧栏搜索框）上 `color` 不是 `var(--opt-field-fg)`，以及手写的 `--opt-field-*` 重定义。§7.3 的放宽同在 ui-contract：`--opt-field-border-focus` 只在 options 的值盒子与 `.key-toggle` 上被接受；无 `[type]` 的 `input` 主体（`.pick > input` 这类叠层）不算值盒子芯。
  - ui-contract 的退役名单：`field-edge` / `field-edge-hover` 不得出现在 `FIELD_ROLES`、`UI_DERIVED_OUTPUT_ROLES`、三个表面 14 个主题的 composer map、任何 pilot 的 `ui.*`、三份表面 CSS 的任何声明里（经 CSS 解析器读，注释不算）；`_ui-derive.mjs` 不得再导出 `FIELD_EDGE_HOVER_FG_MIX`。
  - ui-contract 的阶段 4 options 消费方扫描：生成的 `.fg` 状态规则逐个点名五种值盒子，不许有裸 `input` 的状态规则；值盒子的悬停必须排除自己的聚焦触发与 `:disabled`，融合单元排除壳的 `:focus-within` 与输入框的 `:disabled`；`.key-wrap` 聚焦框必须以严格更高的特异性压过任何能涂密钥输入框的悬停；值盒子规则的 `url()` 里不许有颜色字面量，原生 select 的箭头只能是 `var(--opt-field-chevron)`；强制色聚焦门（修复轮 1 后）：八种值盒子（`.fg` 文本 / 密钥 / 数字 / select / textarea、窄屏选择器、侧栏搜索框、列表框按钮）各至少有一条 `@media (forced-colors: active)` 下的 `:focus-visible { outline: 1px solid Highlight }`，`forced-colors: none` 里的同形规则不算覆盖；凡在强制色下生效的 `:focus` / `:focus-visible` 规则（不在任何强制色语境里的，以及 `forced-colors: active` 语境里的；`forced-colors: none` 里的不算）只要写了 `outline: none|0` / `outline-style: none` / `outline-width: 0`，就不许按层叠反超它——`!important` 压过非 important 的轮廓，其余比特异性、同级比源序。规则主体按值盒子模型映射到种类：带类型的选择器、options.html 的值盒子 id（按元素与 type）、无 `[type]` 的 `input`（`.options-search` 下算搜索框，否则算 `.fg` 文本 / 密钥 / 数字）、无标签无类无 id 的主体（按前缀算全部或对应种类）；运行时由 options.js 生成、不在 options.html 里的 id 不在映射内。侧栏搜索框与窄屏页签选择器的静息、聚焦入族，没有悬停规则；眼睛悬停底必须是 `--opt-field-fg` 8%；弱墨色静态门的填充集合含 `field-bg(-hover|-focus)`。所有「跳过强制色规则」的扫描只认 `forced-colors: active`。每项都带正反例自检。

**`.switch`（开关，options 专用；taste-uplift batch4 D3/D5/D6）**——§6.4 例外段是它存在的理由，
配方单源在 `composers/ui-components.mjs` 的 `switchRules`（只对 `ns === "opt"` 发射）。结构：
`label.switch > input[type=checkbox] + span.switch-text + span.switch-track`，开关在行尾（D2）。
带帮助的开关行（11 行）把 `details.context-help` 放进 label、夹在 `.switch-text` 与 `.switch-track` 之间
（Ruling 36：帮助图标紧跟文字，不贴轨道）；input 以 `aria-labelledby` 指向文字 span（`<inputid>-label`），
可访问名只含文字。HTML 规定 label 对交互内容后代（`<details>`）的点击不激活控件，所以点 summary 或展开的
答案都不会翻转开关；展开的答案占 label 的第二条 flex 行（`flex-wrap`），input 只覆盖第一行。

| 部件 | 几何 | token |
|---|---|---|
| `.switch`（label） | flex，`justify-content: flex-start`，`align-items: center`，gap sp-3，`min-height: 20px`（行保持 sm 阶，旧 20px 轨道原本替行撑起的高度），`position: relative` | — |
| `input`（第一个子元素） | `position: absolute; top/bottom: -2px; left/right: 0; opacity: 0`——铺满整行并上下各溢出 2px：20px 行上命中高 **24px**（§1.1 图标命中下限） | — |
| `.switch-text` | `flex: 0 1 auto; min-width: 0`（收缩包裹，行内帮助图标紧跟其后） | 继承 |
| `.switch-track` | **28×16**，**无边框**，`--opt-radius-full`，`margin-left: auto`（对齐用的 auto 外边距，把轨道推到行尾，不是间距字面量） | off：`border` 底；on：`accent` 底；disabled：`btn-bg` 底 |
| 滑块（`.switch-track::before`） | **12×12** 圆，四边 **2px** 内缩；off→on 位移 **12px**（28 − 12 − 2×2）；阴影 `0 1px 2px rgba(0,0,0,.28), 0 0 0 .5px rgba(0,0,0,.06)`（alpha 黑，与主题无关，只作浮起提示） | `currentColor`：off `panel`，on `on-accent`，disabled `border`（且去掉阴影，2026-10-20 options 第四轮评审：`fg-hint` 滑块比可用的关闭态还醒目） |

几何取 B′（2026-09-23 密度研究后用户裁决 Ruling 36，取代 D3 的 32×20 带框轨道）：去掉 1px 边框，
因为「1px 边框 + 1px 内缩」在高 DPR 设备像素上取整不对称，滑块读作偏上；单一 2px 内缩没有这层拆分。
状态：hover 只改光标（状态信号是填充与滑块位置；给边框灰轨道加 hover 色需要一个没有门禁的新派生
角色）；focus 画在轨道上（`borderless` 落位，见 §6.4 与 §7.3）；disabled 轨道回 `btn-bg`、滑块与文字
`fg-hint`（WCAG 对 disabled 豁免），勾选且禁用时滑块保持右位，状态仍可读。滑块用 `currentColor`、轨道带
`color`，每条填充规则都在同一条规则里成对（§7.1）。对比度门（状态 → token → 行）：off 轨道 `border`
对面板 → `border vs panel ≥ 3`（最低 terminal 3.20）；off 滑块 `panel` 在 `border` 轨道上 → 同一对（对称）；
on 轨道 `accent` 对面板 → `accent vs panel ≥ 3`（本原语新增，options 15 块，最低 solarized-dark 3.53）；
on 滑块 → `on-accent vs accent ≥ 4.5`（最低 modern-card 4.51）。

**字段宽度按内容种类分档**（taste-uplift-batch3 T6/D2，Ruling 29 F2/F4）——阶段 3c 起 options 文本/密钥字段全部是录入块，占满内容列；剩下三种：

| 种类 | 选择器 | 宽度 | 备注 |
|---|---|---|---|
| select | `.fg select` | `width: max-content; min-width: 240px; max-width: 100%` | **地板不是天花板**——`<select>` 自身计算 `overflow: visible`，`text-overflow` 对它不生效，固定宽度只会硬裁掉选中项文字且没有省略号退路（批次终审 F2：`#opt-md-image-policy` ru 语言选中文字 ~495px vs 早期固定 240px）。`max-content` 让它像原生 `<select>` 一样跟随最长 `<option>` 自适应，`min-width` 保住"一律至少有分量"的地板承诺，`max-width:100%` 保住"不超出列宽"的天花板——其余种类直接从未改的基类 `width:100%` 免费获得同一天花板 |
| number | `.fg input[type="number"]` | ≤96px | 几位数字（popup 宽度、缓存分钟数） |
| textarea | （不设上限） | — | 提示词模板是长文，加上限只会多折行 |

### 6.2 消费 token 对

popup / library 不发射 `.fg` 配方。两个表面的颜色半边分别由 `FIELD_TARGETS.pp` / `FIELD_TARGETS.lib` 生成（阶段 4 Task 6 / Task 7，见 §6 适用）。下表按已发布的规则写：

| 属性 | popup | library | 派生要求 |
|---|---|---|---|
| `background-color` | 静息 `--pp-field-bg`、悬停 `--pp-field-bg-hover`、聚焦 `--pp-field-bg-focus`（生成） | 静息 `--lib-field-bg`、悬停 `--lib-field-bg-hover`、聚焦 `--lib-field-bg-focus`（生成，`FIELD_TARGETS.lib`；三个 select 与 `.xp-dict-lang` 不再用 `--lib-btn-bg`，笔记框不再透明） | 既有 |
| `color` | `--pp-field-fg`（盒子与标签芯乘客，生成）；占位符 `--pp-field-placeholder` | `--lib-field-fg`（值盒子、壳内乘客输入、步进格图标，生成）；占位符 `--lib-field-placeholder` | `field-fg` 对两态填充 ≥4.5、对占位符 ≥1.4，占位符对三态填充 ≥4.5（contrast-audit 的 pp / lib 字段行） |
| `border-color`（静息） | `--pp-field-border`（= 填充；terminal 为 pilot `input-bd` 声明的框。`--pp-input-bd` 变量阶段 4 退役） | `--lib-field-border`（无框主题等于填充；terminal 为 pilot `input-border` 框）。`--lib-input-border` 只剩两个批量条外框在用 | 律 1 的塌陷载体，不承担 3:1 |
| `border-color`（hover） | `--pp-field-border-hover`（无框块 = 悬停填充；terminal 的框向文字色混 30%）。六个值盒子都有悬停，标签壳与密钥框的悬停挂在壳上 | `--lib-field-border-hover`（原搜索框 `--lib-fg-muted` 整圈悬停已删；terminal = `mix(frame, fg, .30)`）。九个值盒子都有悬停，分组单元的悬停挂在壳上并排除文本录入聚焦与禁用，分隔线随壳换色 | — |
| `border-color`（focus） | `--pp-field-border-focus`（四边；填充 `--pp-field-bg-focus` = 静息填充） | `--lib-field-border-focus`（四边；填充 `--lib-field-bg-focus` = 静息填充） | 对填充 ≥3:1（contrast-audit） |
| select 箭头 | —（popup 没有 select） | —（2026-10 重新设计后 library 没有原生 select；列表框按钮的箭头是 `.btn-ic` SVG，读 `field-placeholder`。`--lib-field-chevron` 已停止发射，终审 #8） | `tests/theme-ui-derive-tests.mjs` 断言 library 不再发射该角色；`tests/ui-contract-tests.mjs` 断言 `FIELD_TARGETS.lib` 没有 select 族、没有 chevron |
| `box-shadow`（focus） | `--pp-focus-ring` | `--lib-focus-ring`（手写） | 既有 |
| `accent-color` | `--pp-accent` | `--lib-accent` | 既有 |

原表里「`border-color` = `--{ns}-input-border`，对 `input-bg` 与页面底 ≥3:1」一行已删：它与 §9.1 律 1 矛盾，静息边塌陷进填充，不承担 3:1。原表的 hover 行 `color-mix(input-border 55%, fg)` 在 popup / library 从未有消费者，一并删去；原「hover，options 行模型字段」一行由下表取代。

options（值盒子，§6.1；8 个 `--opt-field-*` 颜色角色由 `_ui-derive.mjs` 的 `deriveFieldRoles` 派生，宿主 `FIELD_HOST_ROLES.opt = [panel, pf-bg]`；另有 `--opt-field-chevron` 由 `fieldChevronUri` 生成。popup / library 自阶段 4 Task 5 起也发射各自的一组，见本节末。阶段 4 起没有底边，`field-edge` / `field-edge-hover` 已退役）：

| 属性 | token | 派生 / 门 |
|---|---|---|
| `background-color` | `--opt-field-bg` | `fillSeparate(input-bg, [panel, pf-bg], fg)`；framed 主题保留 pilot 值。F1：无框块与已分离的 framed 块对每个宿主 ≥1.10（contrast-audit 宿主分离段）。侧栏搜索框与窄屏页签选择器坐在 `--opt-bg` 上，另查填充对 bg ≥1.10；framed 且填充对 bg 不足 1.10 的块（terminal）改查框对 bg ≥1.5（contrast-audit 侧栏搜索段，一行覆盖二者，最低 1.1000，默认 :root）；二者没有悬停态 |
| `border-color`（四边） | `--opt-field-border` | = field-bg（塌陷）；framed = pilot `input-border` 合成到填充上。**不承担 3:1**（§9.1 律 1 / 律 9）。framed 且填充与宿主不分离的块（terminal、rose-pine）靠它宣告盒子，F8b：对每个宿主 ≥1.5（contrast-audit；最低 rose-pine 1.576） |
| hover 填充 / 边 | `--opt-field-bg-hover` / `--opt-field-border-hover` | 填充朝**远离宿主**的方向走一档（终审裁决 R12）：`fillSeparate(field-bg, [field-bg, panel, pf-bg], 目标)`，填充比宿主浅就提亮、比宿主深就加深；fg 恰在这一侧时目标是 fg，否则是同侧的极色 #000000 / #ffffff。比宿主更深的凹井（gruvbox-dark #302f2e / 面板 #3c3836、catppuccin-mocha #262637 / #313244）悬停时加深为 #292828 / #1e1e2c，对面板 1.27 / 1.31。悬停填充对静息填充、对每个宿主都 ≥1.10（F2 / F3，contrast-audit 宿主分离段），且对每个宿主不低于静息填充。无框块的悬停边 = 悬停填充。framed 块分两类（阶段 4 spec §2.2）：填充已分离的 nord-night、dracula 照常换填充，框走 `fillSeparate(frame, [frame], fg)` 一步（1.113 / 1.101）；填充未分离的 terminal、rose-pine 填充不变，悬停框 = `mix(frame, fg, FRAMED_HOVER_FG_MIX = .30)`（terminal `#1a4d1a → #228222` 2.02:1、rose-pine `#403d52 → #706d83` 2.09:1）。F8：悬停框对静息框 ≥1.30 且 ΔE2000 ≥6、画在填充上强于静息框，由 `tests/theme-ui-derive-tests.mjs` 与 render family 14 守；它写不成 contrast-audit 的角色对行，因为无框块的这一对就是 1.10 的填充步 |
| focus 填充 | `--opt-field-bg-focus` | = field-bg（聚焦不换填充；fusedStateStable 依赖此恒等） |
| focus 四边 | `--opt-field-border-focus` | = focus-bd；对 field-bg <3:1 时用 `focusBdToAA` 重推（flexoki-light）；contrast-audit 两行（F7） |
| `box-shadow`（focus） | `--opt-focus-ring` | 既有 |
| `color`（值盒子里的文字；生成配方〔含原生 select 回退〕、`.listbox-btn`、侧栏搜索框、窄屏页签选择器） | `--opt-field-fg` | 终审裁决 R13：= fg，除非 fg 与占位符不足 `FIELD_TEXT_PLACEHOLDER_MIN` = 1.4:1。不足时先把占位符朝填充方向移（浅填充上变浅、深填充上变深，沿同一色相线向白 / 黑混），移到仍对两态填充 ≥4.5 为止；仍不足才把键入文字朝远离填充的方向推（HSL 亮度，色相饱和度不变）直到 ≥1.4。15 块里只有 4 块动：nord-night（fg #d8dee9 → #e5e9f0，占位符 #c2c8d5 → #c0c6d2）、solarized-light（#4a5c61 → #39474b，占位符 #525d5f → #535d5f）、solarized-dark（#aeb9b9 → #c3cbcb）、catppuccin-latte（#4c4f69 → #41445a，占位符 #585a71 → #595a71）。门：`field-fg` 对静息填充 / 悬停填充 ≥4.5（两行，F5；阶段 4 Task 4 起侧栏搜索框也画字段填充，`input-bg` 那一行随之删去），对 `field-placeholder` ≥1.4（一行，F6） |
| 次级墨色（占位符〔含侧栏搜索框〕、密钥眼睛、列表框 chevron、原生 select 与窄屏选择器的箭头） | `--opt-field-placeholder` | `fgToAAMulti(fg-hint, [field-bg, field-bg-hover], 4.5)`，必要时按上一行朝填充移；三态填充各一行（F4） |
| `background-image`（原生 select 与窄屏选择器的箭头） | `--opt-field-chevron` | `fieldChevronUri(field-placeholder)`：按主题生成的 `url("data:image/svg+xml,%3Csvg…%3E")`，几何同手写箭头（12×12、`M3 4.5 6 7.5 9 4.5`、描边 1.5、圆头圆角），描边写成 `%23` 加该块占位符色；值里没有 `;`，按 `;` 截断的读取器能读全。它不是颜色角色，不进 `FIELD_ROLES`，也不进 contrast-audit 行；`tests/theme-ui-derive-tests.mjs` 逐块断言描边等于该块 `field-placeholder`。消费者是 `.fg select` 与 `.mobile-tab-picker select` 的 `background-image: var(--opt-field-chevron)`（阶段 4 Task 4；原来的 `%23888` 与 8 个深色预设的 `%23aaa` 孪生规则已删）；ui-contract 不许值盒子规则的 `url()` 里出现颜色字面量，并钉住两处原生 select 只用这个角色 |
| `accent-color` | `--opt-accent` | 既有 |

options 的 contrast-audit 字段段合计：配对行每块 8 行（聚焦边 2、次级墨色 3、键入文字 3〔对两态填充 ≥4.5、对占位符 ≥1.4〕）；宿主分离段（`auditFieldSeparation`，宿主按前缀显式列在 `FIELD_SEPARATION_HOSTS`，不经 `ROLE_ALIAS`）按块的类别给 6 / 5 / 3 行——无框块是「悬停框 == 悬停填充」1 + F1 2 + F2 1 + F3 2，已分离的 framed 块是 F1–F3 共 5 行，未分离的 framed 块是「悬停填充 == 静息填充」1 + F8b 2；侧栏搜索段（`auditSidebarSearchSeparation`，宿主 `--opt-bg`，覆盖侧栏搜索框与窄屏页签选择器）每块 1 行。15 块共 217 行（11 × 15 + 2 × 14 + 2 × 12）。

**popup / library 的字段派生角色（阶段 4 Task 5 起）**。两个表面也由 `deriveFieldRoles` 派生同一组 8 个 `--{ns}-field-*` 角色。它们只在生成区定义：14 个主题块加默认 `:root`，默认块的字面量写在各自 composer 的 `DEFAULT_LIGHT` 里，由 `tests/theme-ui-derive-tests.mjs` 按折叠后的 `:root` 复算钉住。popup 的角色自阶段 4 Task 6 起由 `FIELD_TARGETS.pp` 的生成规则消费（六个值盒子），library 的角色自 Task 7 起由 `FIELD_TARGETS.lib` 消费（九个值盒子）；上表两列都是现状。

| 项 | popup（`--pp-*`） | library（`--lib-*`） |
|---|---|---|
| 宿主（`FIELD_HOST_ROLES`） | `[bg]`：值盒子都坐在 `--pp-bg` 上。门里不经 `ROLE_ALIAS`，它把 popup 的 panel 映射成 bg2，那是按钮所在的条 | `[panel, bg]` |
| 填充种子 | `input-bg`。**D1a**：catppuccin-mocha 的 `ui.popup.dark.input-bg`（#11111b）覆盖已删，填充回到派生值 #262637，从比 `--pp-bg` 深的凹井变为抬起；悬停 #2d2d3f，对静息 1.102（原来 1.059）。latte、flexoki light、gruvbox-dark、solarized-light 的四个 `input-bg` 覆盖是有意保留的，派生测试钉着这份名单 | `input-bg` |
| framed 信号 | pilot `ui.popup.<mode>.input-bd`：只有 terminal，值为 `var(--pp-border)`，框随 `--pp-border` 的派生移动 | pilot `ui.library.<mode>.input-border`：只有 terminal，`#33ff3340` 合成在填充上 |
| 不分离的带框块 | terminal：填充不动，`field-border-hover = mix(框, fg, FRAMED_HOVER_FG_MIX = .30)`，#267326 → #2a9d2a（对静息框 1.67，ΔE 15.3） | terminal：#1a4d1a → #228222（2.02，ΔE 18.0） |
| 夹层 | 无（单宿主） | catppuccin-mocha、gruvbox-dark 的填充亮度介于 panel 与 bg 之间，离 bg 较近（对 bg 1.105 / 1.104，对 panel 1.181 / 1.152）；悬停远离 bg、朝 panel 走，对 panel 降到 1.112 / 1.108。这类块只断言悬停对静息、对每个宿主 ≥1.10，不断言方向 |
| 另加角色 | `tag-chip-fg` = `fgToAAMulti(tag-fg, 底色, 4.5)`，`tag-chip-icon` = `fgToAAMulti(fg-muted, 底色, 3)`，`tag-chip-icon-hover`（× 悬停墨色，2026-10-02）= `fgToAAMulti(danger, 底色, 3)`，变值的是 dracula、flexoki-dark、catppuccin-mocha、nord-night，其余等于 danger。底色有三种：tag-bg 合成在 field-bg 上、tag-bg 合成在 field-bg-hover 上、tag-hover 合成在 field-bg-hover 上（透明 chip 露出壳的填充）。文字变值的有 6 个主题：nord-night、solarized-light / -dark 是透明 chip 在壳的填充上不达标；flexoki-dark、catppuccin-latte / -mocha 是不透明 chip 在自身悬停底上不达标的既有问题。图标只有 catppuccin-mocha 变值（2.999 → 3.20） | `field-chevron` = `fieldChevronUri(field-placeholder)`：原生下拉箭头的 data URI，描边取占位符色，值里没有 `;` |
| 门 | contrast-audit：F4–F7 配对行 8 行 × 15 块；宿主分离段 `auditFieldSeparation`（宿主 `FIELD_SEPARATION_HOSTS.pp = [bg]`）无框块 4 行（悬停框 == 悬停填充、F1、F2、F3），terminal 2 行（悬停填充 == 静息填充、F8b）；F9（`tagChipInkRows`）6 行 × 15 块。共 268 行（120 + 58 + 90），见 §9.4 | contrast-audit：F4–F7 配对行 8 行 × 15 块；宿主分离段（`FIELD_SEPARATION_HOSTS.lib = [panel, bg]`）无框块 6 行（悬停框 == 悬停填充、F1 ×2、F2、F3 ×2），terminal 3 行（悬停填充 == 静息填充、F8b ×2）。共 207 行（120 + 87），见 §9.4 |

`--pp-input-bd` 自阶段 4 Task 6 起不再发射：`emitPp` 白名单与 `DEFAULT_LIGHT` 都已去掉它，popup.css 里也没有消费者（ui-contract 钉住不许回流）。带框信号读的是 pilot 覆盖 `ui.popup.<mode>.input-bd`，从来不读这个 token。

**字段与按钮同病**：`options.css:207` 与 `library.css:136` 的字段基类都声明了 `background-color` 却
**没有 `color`**——options 靠 `html[data-theme] .fg input…`（:1187-1191）补；library 当时的 `.fg` 是死代码所以
还没爆，2026-09-15 起 composer 干脆不对 lib 发射 `.fg` 族（见 §6 适用）；阶段 4 起 library 的值盒子由
`FIELD_TARGETS.lib` 成对给出填充与 `--lib-field-fg`。成对消费律（§7）对字段和按钮一视同仁。

**同一 commit 删除的 `html[data-theme]` 字段覆盖**（同 §1.3 的理由与时机）：

| 行 | 规则 | 被谁取代 |
|---|---|---|
| `options.css:1187-1191` | `html[data-theme] .fg input/select/textarea { background-color; border-color; color }` | 配方基类（B+ 起为 `--opt-field-bg` / `--opt-field-border`；键入文字自终审修复波起为 `--opt-field-fg`，见 §6.2） |
| `options.css:1192-1196` | `html[data-theme] .fg input:hover:not(:focus) { border-color: var(--opt-fg-muted) }` | 配方的 hover（B+ 起为 `--opt-field-bg-hover` / `--opt-field-border-hover`，配方里已没有 hover 混色） |

`html[data-theme] .fg …:focus` / `:focus-visible`（:1116 起）消费的 `--opt-focus-bd` / `--opt-focus-ring`
与配方同源同值，属可删可留的重复；删之前逐条比对值，不确定就留着（它不会让任何新 token 变成死代码）。

### 6.3 几何约束

| ID | 断言 | 层 |
|---|---|---|
| `rowRungEq` | 同一 flex 行内并排的 `.btn` / `.btn-sm` / `input` / `select`，两两计算高度差 ≤1px | `[render]` |
| `controlRung` | 字段与按钮同一把尺：popup / md-preview 计算高度 ∈ {26±1（md）, 20±1（sm）}；options 与 library 按主题密度 ∈ {32, 28}（舒适）/ {28, 24}（紧凑），±1（`SWEEP_CFG.rung.density.surface`）。豁免清单见 §10.4 与 `SWEEP_CFG.rung.exempt`。**这里不另立 `fieldRung`**——字段没有自己的一把尺，2026-09-15 前门表列的那一行全仓无实现 | `[render]` family 6 |
| `fieldPairedFg` | 声明 `background-color` 的字段规则所在组件族必须声明 `color` | `[static]` |
| `fieldWidthKind` | 新原语（`.entry-block` / `.edit-area`）内控件占满内容列；数字输入 96；旧 `.fg` 的 320/420/520 分档已于阶段 3c 退役；select 例外 240 地板保留。评估器不变。 | `[render]` |

### 6.4 使用守则

**选择控件决策表（2026-10-29 第六轮评审，用户裁决 U1 / U2，取代本节下文各处与之冲突的旧条文）**。先按语义选控件，
再按状态画：

| 语义 | 控件 | 未选中 | 选中 | 禁用 |
|---|---|---|---|---|
| 改了立刻生效的长期开关 | `.switch`（轨道，`input` 带 `role="switch"`） | `--opt-border` 轨道 | `--opt-accent` 轨道 | `btn-bg` 浅填充加 `--opt-border` 内描边（轨道本是实心图形，不变） |
| 多选一 | `.pick`（圆形单选） | 1px `--opt-border` 细描边圆、透明底 | `--opt-accent` 实心圆，中间 8px **on-accent 圆点**（多数主题为白；`::after` 取 `currentColor` 即 `--opt-on-accent`，dracula 这类浅色 accent 主题上是深色，与勾同色） | 同一图形变淡：`--opt-border-section` 描边、透明底，选中的圆点改 `--opt-fg-hint` |
| 勾几项、再交给按钮执行 | `.pick.pick-box`（方形勾选框，圆角固定 `--opt-radius-box` = 4px，不随主题） | 1px `--opt-border` 细描边方框 | `--opt-accent` 实心方块加白勾；只勾了一部分时（`:indeterminate`，仅 checkbox）画 10px 横杠 | 同一图形变淡：`--opt-border-section` 描边、**透明底，不加灰填充**，选中的勾改 `--opt-fg-hint` |

- 禁用描边的地板是 contrast-audit 的 `border-section vs panel` ≥ 1.1（`defaultStrict`，terminal 的 8 位色合成到 panel 上再量）；
  禁用控件按 WCAG 1.4.11 豁免对比度，这条只保证「还看得见」。「比可用态浅」另由同一审计的相对行
  `border-section < border (panel)` 保证（仅 opt，逐主题要求禁用描边对 panel 的对比度严格低于可用态 `--opt-border`）。禁用的 `:checked` / `:indeterminate` 写在同一条规则的选择器表里，
  靠特异性 (0,4,1)/(0,5,1) 压过 accent 填充，不赌源序。
- 焦点三种控件一律 §7.3 `borderless`：`outline: 1px solid --opt-accent; outline-offset: 2px; box-shadow: --opt-focus-ring`，
  `.pick` 与 `.switch-track` 逐条声明相同（ui-contract 对比两条规则）。只有光晕时，选中态的 accent 填充会把光晕吃掉。
- 圆点按 `input[type=radio]` 判定，不按 `.pick-box`（勾选框的 `::after` 保持旋转的勾，ui-contract 拦截不限类型的圆点规则）；横杠按 `input[type=checkbox]:indeterminate` 判定——Chrome 对
  「组内一个都没选」的每个 radio 也匹配 `:indeterminate`，不加类型会把未选的单选组画成已选。
- 「清理所选」这类禁用按钮的浅灰是按钮家族的禁用样式（§3），不归本表。
- 选择控件的组：每个单选组是一个 `.pref-group.pref-group-radio[role=radiogroup]`，`aria-labelledby` 指向组小标题
  `.bl.subhead`（AI 内容来源指向节标题 h2）；外层 `.fg.entry-block` 不再另加 `role=group` 重复命名；组小标题不绑定到
  组里任何一个控件（options.js `pbpBindLooseLabels` 跳过被 radiogroup 引用的 label）。开关不与单选同列：AI 内容来源的
  字幕开关另起一个 `.pref-group`，只靠组间距（节间距 32 / 紧凑 24）隔开，不加小标题、不加底色、不加分隔线。
- 嵌在带框卡片里的选择组（备份导入预览的「选择要导入的内容」）不再画第二层框：`fieldset` 无边框无内距，`legend`
  用组小标题的字面（13/600、正文色）。

- **批量操作行（2026-10 重写，取代原「缺陷 2」条的 sm 20 裁定，附录 C3 只作历史）**：批量操作按钮一律
  sm 阶（舒适 28 / 紧凑 24，§1.1 的 library 密度阶），分组输入同阶。批量操作行在有选中项时**就地替换列表头的计数行**：
  计数行设 `hidden`，批量行是它的下一个兄弟，同在不滚动的列表头里；不 sticky，不画阴影、边框、底色与圆角。
  「已掌握」「学习中」是 sm 文字按钮（可见文字 `vocabStatusKnown` / `vocabStatusLearning`，`title` / `aria-label`
  仍是 `vocabMarkKnown` / `vocabMarkLearning`）；删除、清除、反选仍是图标按钮。生词批量行在任何索引宽度都是两行
  （28 + 8 + 28 = 64，紧凑 56），笔记批量行一行、放不下时允许折成两行（10-04 控制器定，与生词侧同一语言）。出处：
  10-02 选项问答（批量条按钮 28）、10-03 采纳综合方案 S 第 6 条与原型第二轮第 3 条；spec
  `2026-10-03-library-redesign-design.md` §3.9、§11 V8、V28、10-04 附录；附录 C59。
- `font-family: inherit` 是**性能规则不是美学规则**，勿删：表单控件默认不继承 `font-family`，会吃 UA 的
  Arial（无中文字形）→ 中文掉到 Chrome 的 Standard 字体，高 DPI Windows 上首屏 1–3s 冻结。
  两表面的覆盖面**不同**：`options.css:93` 是 `button, input, select`（**不含 textarea**，靠
  `.fg textarea` 自己的等宽栈以更高特异性兜住），`library.css:107` 是
  `button, input, select, textarea`。新增控件类型时按所在文件的实际清单核对，别照抄另一个文件。
- 不自绘 checkbox / radio。`accent-color` 一行解决主题跟随，自绘会同时丢掉原生焦点、键盘语义与
  高对比模式支持。（options 有三个获准例外：`.switch`、`.listbox`、`.pick`，各自用下列契约补回这三样；
  其余表面仍照此条。）
- **`.switch` 例外**（2026-09-23 用户裁决 D1，batch4）。上一条原文：「不自绘 checkbox / radio。
  `accent-color` 一行解决主题跟随，自绘会同时丢掉原生焦点、键盘语义与高对比模式支持。」`.switch`
  是全仓**唯一**获准的自绘布尔控件，且只在守住下面四条契约时成立——每条对应上一条担心的一种丢失：
  1. **原生 input 保留且可聚焦**：`<input type=checkbox>` 是 `label.switch` 的**第一个**子元素，只用
     `opacity: 0` 隐藏并铺满整行（同 `.tag-gov-chip` 范式），**绝不 `display: none`**。→ 回答「丢键盘
     语义」：Tab 仍落在真 checkbox 上，Space 仍切换 `checked`，表单、`change` 事件、自动保存、
     `pbpOpenOptionsTarget` 聚焦与 `input:disabled + span` 变暗都照旧工作。
  2. **焦点环画在轨道上**：`input:focus-visible ~ .switch-track` 取 `borderless` 落位（1px accent 芯 +
     offset 2px + `--opt-focus-ring`，同 chip-face 与 `.fg` 复选框）。→ 回答「丢原生焦点」：真正持有
     焦点的 input 是透明的，环必须转画到可见部件上，且与同页其它布尔控件同一套焦点语言。轨道的 1px
     框在 on 态会变 accent（承载开/关语义），所以按 §7.3 第 2 条走 `borderless`，不重涂那圈框。
  3. **forced-colors 回退**：`@media (forced-colors: active)` 下 input 恢复 `opacity: 1; position:
     static`，轨道 `display: none`。→ 回答「丢高对比模式」：系统配色会把作者背景压平，自绘轨道的
     开/关填充在那里不可读；此时交回系统绘制的原生复选框。
  4. **不加 `aria-checked`**；`input` 带 `role="switch"`（2026-10-21 第五轮评审用户裁决，取代本条旧文
     「也不加 `role="switch"`」）。→ 回答「语义」：原生 checkbox 已向辅助技术暴露勾选态，`role="switch"`
     只把控件类型播报成「开关」，状态仍取原生 `checked`；再叠一份 `aria-checked` 只会与原生状态分叉，
     另外 ui-contract 的 `htmlCheckedDefault` 用 `/\bchecked\b/` 判默认勾选，`aria-checked="false"`
     会被误判成默认开。
  类名只用 `switch` / `switch-text` / `switch-track`（已登记 `ui-vocabulary.json`）；禁止
  `switch-row` / `-toggle` / `-group` 这类包装名。存储类别、tag-gov 全选与备份分项是「勾几项、再交给按钮
  执行」的选择，不是持久化设置，用 `.pick.pick-box`（stage 3b 起，取代旧 D4「继续用原生复选框」）；popup 的
  单次表单态复选框仍是原生控件。
  **附注（诚实记账，Ruling 37 fix round）——带帮助的开关行把 `details.context-help` 塞进
  `label.switch`（§6.1）违反 HTML 内容模型**：`<label>` 的内容模型是 phrasing content，
  `<details>` 是 flow content / interactive content，二者不相容，这段 DOM 本身不合法。仓库接受
  这处违规，理由四条：(a) Chrome 按原样保留这段 DOM（不重排、不静默丢弃 `<details>`）；
  (b) 真实点击 summary 或展开的答案都不会激活 label——`<details>` 是 interactive content，HTML
  规定 label 对交互内容后代的点击不触发其关联控件（同 §6.1 结论，已实测验证）；(c) checkbox 的
  可访问名由 `aria-labelledby` 钉死指向文字 span，不受这段嵌套影响，summary 作为 disclosure
  triangle 独立暴露给辅助技术；(d) 本仓库没有任何 HTML validator 门（无 vnu / html-validate /
  htmlhint），这处违规既不会被拦截，也从未被检查过——接受它是一个记录在案的选择，不是通过了什么门。
  未来若需要合法 DOM，替代结构是 `div.switch > input + label.switch-text[for] + details +
  label.switch-track[for]`（`div.switch` 不再是 label，文字与轨道各自用显式 `label[for]` 接管点击
  语义）；改这条会牵动：composer 的 `.switch` 选择器族（`ui-components.mjs` `switchRules`，现在全部
  锚在 `label.switch >`）、role/anchor 推断的三份独立实现（`options.js` 的
  `pbpRefreshContextHelpScriptFamilies`、`scripts/options-help-render-audit.mjs` 的 role 推断
  块、`tests/options-context-help-tests.html` 的 `helpAnchor`/角色校验测试，三处都假定 anchor 是
  `<label>` 而非 `<div>`）、`tests/ui-contract-tests.mjs` 里固定 DOM 子节点顺序的字面量断言、以及
  options 搜索索引（`options.js` 里 `node.matches("label")` 分支，假设控件的可寻址目标就是那个
  label）。成本明显大于收益（一处未被任何门检查的 HTML 语义违规），暂不做。
- **例外 2：`.listbox`**（stage2 R4，spec `2026-09-24-ui-system-stage2-design.md` §3）。设置页其余 select 仍是原生控件（options.css 的
  `appearance: base-select` picker 样式），`.listbox` 是全仓**唯一**获准的自绘 select，只增强标了
  `data-listbox` 的 `<select>`（options 10 处 + library 3 处。options：options.html 里 9 处——`#opt-lang`、`#opt-ai-provider`、`#opt-custom-protocol`（自定义服务商共用面板的接口格式）、
  `#opt-ai-tag-lang`、`#opt-ai-summary-lang`、`#opt-ai-tag-separator`、`#translate-target-lang`、
  `#opt-selection-trigger`、`#opt-md-image-policy`、`#opt-theme`；另有 Send-to 构建器在运行时生成的
  Obsidian「route」一处，由 options.js 插入后调用 `pbpEnhanceListbox`；library：`#vocab-group-filter`、
  `#vocab-lookup-lang` 两个值盒子与 `#vocab-sort` 一个 ghost 触发器，见本条末尾的「library 部分」），两页的静态
  select 都由 `listbox.js` 在 DOMContentLoaded 时增强（逐个 try/catch，`finally` 给 `<html>` 打 `data-listbox-ready`）。成立条件——每条对应自绘控件会丢的一样东西：
  1. **native `<select>` 保留为值载体**：不删、不换，只加 `hidden`（增强器加，JS 未运行时原生 select
     可见可用）。options.js 照旧读写 `.value`、监听 `change`；程序化改值后调用
     `window.pbpListboxSync(select)`（options.js 的 `syncTranslateLangCustomState()` 与
     `updateProviderFields()` 两处）；`applyI18n()` 的 `pbp:i18n-applied` 事件触发全部重取选项文本。
  2. **按钮 `role=combobox`**（`button.listbox-btn#<id>-btn`，`aria-haspopup=listbox`、`aria-expanded`、
     `aria-controls=<id>-list`、`aria-labelledby` 取 select 原有值或原 `label[for]` 的 id；原
     `label[for]` 改指按钮，且 label 点击只聚焦按钮、不展开，同原生 select）；弹层 = 外壳
     `div.listbox-pop[hidden]` 包滚动层 `ul.listbox-list[role=listbox]`，选项 `li.listbox-opt[role=option]
     #<id>-opt-<i>[aria-selected]`，禁用项 `aria-disabled`。焦点始终在按钮上，活动项走
     `aria-activedescendant`。**不加 `aria-checked`** 之类第二份状态：选中态只有 `aria-selected`。
  3. **APG select-only 键盘集**：↓/↑/Enter/Space/Home/End/字母打开；开着时 ↑↓ 不越界、跳过禁用项，
     Home/End，PageUp/PageDown ±10，500ms type-ahead，Enter/Space 选中关闭，Esc 关闭不改值，
     Tab 按活动项选中后关闭并**不阻止默认**（不困焦点），Alt+↑ 选中关闭；点外部关闭。
  4. **`change` 冒泡**：选中写 `select.value` 后依次派发冒泡的 `input` 与 `change`（与原生顺序一致），
     options.js 的自动保存表、provider 字段切换、翻译自定义输入框全部原样生效。
  5. **forced-colors**：按钮与列表边框 `ButtonText`，选中项 `Highlight`/`HighlightText`，活动项
     `Highlight` 轮廓，禁用项 `GrayText`。`prefers-reduced-motion` 下无过渡。
  外观 = 值盒子（§6.1）：按钮底 `--opt-field-bg`、四边 `--opt-field-border`、四角 `--opt-radius-md`、
  高 `--opt-control-h`，没有底边；hover 分别取 `field-bg-hover` / `field-border-hover`（不再借用
  focus 色）；focus-visible 四边 `--opt-field-border-focus` 加光晕；
  chevron 用 `--opt-field-placeholder`。宽度规则同前：宽度 = 最长选项（按钮内 `aria-hidden` 的
  `span.listbox-sizer` 放最长选项文字、零高第二网格行撑列宽，换值不跳宽，同原生 select）。弹层分两层
  （浮层例外，§9.1 律 4）：外壳 `.listbox-pop` 持 `--opt-panel` 底 / `--opt-border` 边 / 圆角 lg /
  `--opt-shadow-md` / `overflow: hidden`（把滚动条裁进圆角——用户截图里右侧方角的根治）；它在按钮
  下方 `sp-1` 处分离，不与按钮融合；滚动层 `.listbox-list` 只持 `overflow: auto` / max-height /
  内距 sp-2，不画边框阴影；
  活动项 `--opt-btn-hover` + `--opt-btn-fg`，选中项 `--opt-accent` + `--opt-on-accent`，禁用项
  `--opt-fg-hint`。定位（在外壳上）：`position: absolute` 于 `.listbox` 内、`top: 100% + sp-1`、
  `z-index: --opt-z-popover`，打开时测一次，视口下方放不下且上方更宽时给外壳加 `data-flip="up"`
  （属性，不写内联 style）。不用 `:has()`、不用 Shadow DOM。其余 select 仍走原生 picker（阶段 3 再议）。
  **library 部分（2026-10，C58）**：外观、ARIA 与键盘集同上，差别四处。① **浮层模式** `select[data-listbox="float"]`：
  弹层外壳加 `popover="manual"`，打开时先 `pop.hidden = false` 再 `showPopover()`，由 `pbpListboxPlace(pop, anchor)`
  定位（`position: fixed`，`minWidth` = 按钮宽、`maxWidth` = 视口宽 − 16，左右夹在视口内各留 8，下方放不下且上方更大时
  上翻并写 `data-flip="up"`，写 `--listbox-room` 限高）；`resize` 与列表以外的捕获 `scroll` 都关闭弹层，所以在两个滚动
  容器里、在详情区底部打开都不被裁。library.css 复位 UA 的 `[popover]` 样式并补 `color: var(--lib-fg)`；「筛选」弹层
  （列表头第 2 行放不下时）用同一个定位函数。options 保持 absolute 模式，外观零变化。② **ghost 外观变体**
  `data-listbox-face="ghost"`（只给排序）：按钮是 `.listbox-trigger.btn.ghost`，不是 `.listbox-btn`，**不是值盒子**、
  不进 `FIELD_TARGETS`、不建 `.listbox-sizer`；文字取选中 option 的 `data-face-label`，图标取 `data-face-icon`（Lucide
  arrow-down / arrow-up 直线箭头，↓ 一律降序、↑ 一律升序），可访问名 = sr-only label + 隐藏 span（`librarySortFaceAria`）。
  ③ **颜色**只来自 `FIELD_TARGETS.lib` 的 `lib-listbox` 条目（`.listbox-btn` 三态）；弹层 `--lib-panel` / `--lib-border`
  / `--lib-radius-lg` / 现有弹层阴影，活动项 `--lib-btn-hover`，选中项 `--lib-accent` / `--lib-on-accent`；按钮与选项高读
  `--lib-control-h`（32 / 28）。④ **首帧**：`html:not([data-listbox-ready]) select[data-listbox] { visibility: hidden }`，
  原生 select 与按钮同高，替换不位移；单个增强失败时原生 select 露出作回退。另：`setActive()` 两种模式都只改
  `list.scrollTop`（`scrollIntoView` 会连带滚动祖先滚动容器，双滚动容器下整栏会跳）。`.xp-dict-lang` 已并入
  `#vocab-lookup-lang`；查词语言的选项由 `_pbpVocabFillLookupLangs`（library-vocab.js）按界面语言统一重建，页面、测试页与
  渲染门切换语言时都走它，量到的列表框宽度才是该语言的真实宽度。
- **例外 3：`.pick`**（stage3b Task 1，spec `2026-09-24-ui-system-stage3b-design.md` §2，R11
  用户裁决「勾选行」）。单选组（未来经 `.pick-box` 变体覆盖多选列表，Task 2）是全仓**第三个**获准的
  自绘布尔控件，与 `.switch` 同一族技巧（隐藏原生 input 覆盖整行、状态用绘制部件表意），成立条件同样
  四条，每条对应「不自绘」担心的一种丢失：
  1. **原生 input 保留且可聚焦**：`<input type=radio|checkbox>` 是 `label.pick` 的**第一个**子元素，
     `opacity: 0` 隐藏并 `inset: 0` 铺满整行（同 `.switch` 范式）。→ Tab/方向键仍落在真 radio 上，
     组内箭头键切换是**原生 radio-group 行为**，不是任何 JS 实现；`change` 冒泡、`options.js` 的
     `input[name=...]:checked` 读取、reset 流程全部零改动。
  2. **焦点环画在 mark 上**：`input:focus-visible ~ .pick-mark { outline: 1px solid --opt-accent;
     outline-offset: 2px; box-shadow: --opt-focus-ring }`，与 `.switch-track` 的 borderless 落位逐条相同
     （第六轮 CC-09；此前只有光晕，选中态时看不出焦点）。
  3. **forced-colors 回退**：`@media (forced-colors: active)` 下 input 恢复 `opacity: 1; position:
     static`，`.pick-mark { display: none }`，交回系统绘制的原生控件。
  4. **不加 `aria-checked`**：原生 radio/checkbox 已经暴露勾选态。
  DOM：`label.pick`（`input` 首位 → `span.pick-text` 文案，可跟一个行内控件（popup-width 自定义行的
  `input[type=number]`）→ `span.pick-mark[aria-hidden=true]` 末位，20×20，圆形（radio）或
  `.pick-box` 修饰符给方形，圆角读手写 `:root` 的 `--opt-radius-box`（固定 4px，不随主题，第六轮 CC-03：
  catppuccin-latte 的 8px `radius-sm` 曾把 20px 方框圆成近似圆形）)。选中态：`background: --opt-accent`
  + `border-color: --opt-accent`；未选中：1px `--opt-border` 描边、透明底；禁用（选中与否）：`--opt-border-section`
  描边、透明底，勾或圆点改 `--opt-fg-hint`（第六轮 U2，取代第五轮的 `btn-bg` 凹陷填充：那块灰在白底上只有 1.21:1，
  terminal 下 `btn-bg` 等于 panel，整个框看不见）。选中的单选画 8px 圆点（`::after` `background: currentColor`，
  第六轮 U1，只推翻 R11 里「勾」这一图形）；勾选框的勾用 `.pick-mark::after` 的 CSS 边框旋转 45°画出 L 形，
  半选态（`input[type=checkbox]:indeterminate`）同一个 `::after` 改画 10px 横杠，都不用字面字符。行几何与 `.switch` 完全相同（`--opt-row-min-h`
  44/36、`--opt-row-pad-y`、相邻 1px `--opt-border-section` 分隔线）——`.pref-group-radio` 不再是
  「无线 40/36 行」变体，那条旧规则已删除（options.css，同 commit 留有退役说明）；选中行文案不加粗。
  行内非 radio/checkbox 控件（popup-width 自定义数字框）取 `position: relative; z-index: 1`，
  盖过隐藏 radio 的 `inset: 0`，否则真实点击会命中不可见的 radio 而非该控件（HTML label
  的「点击已是交互内容后代不转发激活」语义本身与这点无关——它保证了点对了目标之后不会误触发
  label 的关联控件——但先要让命中测试真的落在该控件上）。类名只用 `pick` / `pick-text` /
  `pick-mark` / `pick-box`（已登记 `ui-vocabulary.json`）。
  **配方内部的成对消费律附注**：`.pick-mark` 的静态态 `background: transparent` 靠同一条规则里的
  `color: --opt-on-accent` 自证（未选中时视觉上不使用，是选中态 `::after` 勾线经 `currentColor`
  继承的那个值——`.switch-track` 的 `color`→`.switch-track::before` 的 `background: currentColor`
  同一关系，只是这里换成 `border`；单选圆点则是 `background: currentColor`，同一个继承来源）；圆角一律走
  `--opt-radius-full`（圆、圆点）/ `--opt-radius-box`（`.pick-box`，recipe-lint 唯一放行的非阶梯圆角 token）
  token，不写 `50%`/`4px` 字面量（§9.2 roundness law 1，recipe-lint 强制）。
  **已知的宿主级例外**（`.context-help-host[data-help-role="choice"] > label.pick`，AI Content
  Source 两个 radio 行）：这里 `<details class="context-help">` 保持 label 的兄弟（不像 `.switch`
  的 Ruling 36 那样塞进 label 内部），所以宿主的三栏 grid（`auto 24px minmax(0,1fr)`）仍要用第 2
  栏给帮助图标定位——这要求 label 自身保持收缩到纯文案宽度，不能让 `.pick-mark` 参与进正常流去撑宽
  它（否则图标被推离文案 ~32px）。手写覆盖把该宿主内 `label.pick` 改回 `position: static`：
  mark 因此落到与同组 `.switch` 轨道一致的「行尾」位置（spec §2），文案→图标的视觉间距也恢复到
  6–8px（`tests/options-context-help-tests.html` 钉着这条）。
  **fix round 1（首版有真实 bug，已修）**：首版让隐藏 radio 的 `inset: 0` 与 mark 的 `top: 50%`
  都相对宿主自身（已是 `position: relative`），宽度上没问题（宿主本就等于整行宽），但高度上错了——
  宿主是 `display: grid`，答案展开时 `.context-help::details-content` 占 `grid-row: 2`，宿主整体
  变高，`inset: 0` 跟着长高：点击或选中已展开的答案文字会被这个看不见的 radio 吞掉、误触发切换。
  `top: 50%` 同理会漂到宿主新的纵向中点，mark 掉出第一行。改为：两者都钉一个自定义属性
  `--pick-row1-h`（默认 `--opt-row-min-h`，R9 首行——即 `opt-ai-src-local` 这一行——时改
  `calc(--opt-row-min-h - --opt-row-pad-y)`，与 R9 自身同式）；radio 用 `bottom: auto; height:
  var(--pick-row1-h)`（forced-colors 下跳过，交回原生控件的 `auto`），mark 用 `top: 0` +
  `translateY(calc((--pick-row1-h - 20px) / 2))`。两者都从宿主的 `top: 0` 起算——那始终是 row 1
  的顶边，答案展开与否都不变——而不是依赖宿主当前的总高度，因此天然不随展开/收起漂移。隐藏 radio 的
  命中区仍是整行宽（只是行高钉死在 row 1），与其它三组 `.pick` 行（本就整行可点，靠 block 级
  `label` 默认宽度）保持一致，不是回退。回归测试：`tests/options-context-help-tests.html` 的
  "open help answer stays hit-testable and the radio/mark stay pinned to row 1"
  （`elementFromPoint` 命中测试 + 展开前后 mark/label 矩形比对，闭合态与展开态都测）。
- 全宽字段（表单栈里独占一行）**不受同行对齐律约束**——它没有行伴。约束只在同一 flex 行内并排时生效。

---

## 7. 横切规则

**适用**：三表面全量。

### 7.1 成对消费律（本规范第一条铁律）

**任何声明 `background` / `background-color` 的组件规则，其组件族基类必须声明一个对该背景经 AA 派生的
`color`。** 不许「有背景没前景」，不许把前景色写死，不许从别处借一个没有为这个背景派生过的 token。

六项真机缺陷里的 1、4 就是这条律的两次违反；缺陷 5 是它在 `currentColor` 继承链上的第三次表现。

```
[static] recipe-lint: 配方源里每个含 background 的规则 -> 同族基类存在 color 声明
[render] oracle:      渲染后取 computed color 与向上合成的实际背景，算 WCAG 对比度
```

两道门**必须都在**：静态门看得见「配方里写没写」，渲染门看得见「级联之后实际是什么颜色」。
`.btn` 缺 `color` 这类缺陷对静态门是可见的，但「声明的背景 ≠ 实际背景」只有渲染门看得见。

### 7.2 `color-scheme`

```css
/* 默认基线（生成区发射，不再手写） */
:root { color-scheme: light; }          /* options / library */
html[data-theme="<dark preset>"] { color-scheme: dark; }
```

- **三表面都要有**。`library.css` 现状 `grep color-scheme` 零命中，这是缺陷 1/4 的第二个成因：
  UA 的 `ButtonText`、原生滚动条、`<select>` 下拉弹层跟随的是 `color-scheme`，**不是** `data-theme`。
- 默认浅色基线的语义（防浅色页配暗滚动条）必须保留在生成结果里，注释一并移入生成源。
- popup/options 现有的手写 `color-scheme` 块位于生成区**之后**，源顺序赢。composer 开始发射的
  **同一个 commit** 里必须删掉它们，否则派生形同虚设。
- 基线选择器 `:root` 与 `html` **特异性不等价**（`:root` 是 (0,1,0)，`html` 是 (0,0,1)）。options 现状写的是
  `html { color-scheme: light }`（:1082）。因为手写块与发射同 commit 删除，两者不会共存，用哪个都行——
  但**别**在保留手写块的情况下用 `:root` 发射，那会静默翻转谁赢。
- 三表面的滚动条自 2026-09-18 起同走一份手写 webkit 契约（透明轨道、无边线、拇指 3px 透明边内缩 +
  `background-clip`、hover 走 accent；拇指色 token `--{ns}-scrollbar-thumb`，默认面 `#818893`，预设态
  `fg-muted`），与 md-preview.css 同形；规则无作用域，默认面也不再落到 UA 经典滚动条（Windows 箭头）。
  三份 CSS 的注释都明令**不得**引入 `scrollbar-width` / `scrollbar-color`——Chromium ≥121 一旦设了标准
  属性就整体忽略 `::-webkit-scrollbar` 定制（2026-09-18 实测），勿犯。

### 7.3 focus ring

**一套语言，三种落位**（2026-08-06 用户裁决，三表面全量统一）。语言 = 「柔光环」：焦点态
**恒**由 `--{ns}-focus-bd`（焦点边缘色）与 `--{ns}-focus-ring`（辉光）两个 token 承担，基准是
`#vocab-status-filter` 的既有表现（边框变色 + 辉光）。变的只是「芯画在哪」，不是画不画。

| 落位 | 适用 | 配方 |
|---|---|---|
| `bordered` | `.btn` 族 / 输入类字段（含 `<select>`）/ 载字段的融合外壳 / 有 1px 中性边框的 chip | `outline: none; border-color: var(--{ns}-focus-bd); box-shadow: var(--{ns}-focus-ring)` |
| `borderless` | 侧栏 tab / 链接 / ghost 图标钮 / checkbox / 无边框药丸 / 弹层动作钮 | `outline: 1px solid var(--{ns}-accent); outline-offset: 2px; box-shadow: var(--{ns}-focus-ring)` |
| `inset` | 列表整行 / 融合控件的格子 / stepper / `<option>` 行 | `outline: 2px solid var(--{ns}-focus-bd); outline-offset: -2px; box-shadow: none` |

**options 值盒子的芯（B+，2026-09-28）**：options 的值盒子（`.fg` 文本/密钥/数字/textarea、`.listbox-btn`、
`.mobile-tab-picker select`、theme-name popover 输入框、侧栏搜索框〔阶段 4〕）在 `bordered` 落位里用 `--opt-field-border-focus` 作芯；
密钥眼睛 `.key-toggle` 的 `inset` 芯同样用它，因为这圈环画在字段填充上（flexoki-light 的 `focus-bd` 对字段
填充只有 2.73:1，`--opt-field-border-focus` 在该主题重推为 `#4f7db1`）。它仍是 `focus-bd` 的派生（对字段填充
已达 3:1 时逐字节等于 `focus-bd`），不是第二套焦点语言。ui-contract 只在 `opt` 命名空间、且规则的每个选择器
都是值盒子或 `.key-toggle` 时接受这个芯。阶段 4 起三个表面同理：popup、library 的值盒子各用本命名空间的
`--pp-field-border-focus` / `--lib-field-border-focus` 作芯（值盒子的 `bordered` 芯与眼睛钮的 `inset` 芯），颜色由
生成配方给出，手写的焦点规则只剩光晕与 `outline: none`；手写区的光晕规则用注册表聚焦选择器的同一条（`:focus`
换成 `:focus-visible`，`:focus-visible` 与 `:focus-within` / `:has()` 的壳原样）。§7.3 扫描把同一选择器的生成声明
并进来判定（library 原先的 `.xp-dict-lang` 就是一例，它在自己的聚焦选择器上压掉 outline；2026-10 已并入列表框，C58），:focus 搭档也在整个文件（含生成区）
里找。外命名空间的芯与非值盒子控件（`.btn` 等）仍只接受 `--{ns}-focus-bd`。

**强制色模式下的值盒子聚焦（阶段 4）**：`bordered` 落位靠改涂边框加光晕，强制色下这两样都失效（光晕被丢弃，边色被压成系统色）。所以 options 的每种值盒子另有一条 `@media (forced-colors: active)` 下的 `:focus-visible { outline: 1px solid Highlight; outline-offset: 2px }`，形状与 `.listbox-btn` 的先例相同，放在 options.css 文件末尾，保证不被写了 `outline: none` 的聚焦规则反超（ui-contract 钉住覆盖面与这条次序）。popup 自阶段 4 Task 6 起同样有一段（popup.css 文件末尾）：六个值盒子各用自己注册表条目的光晕选择器画这圈轮廓，壳（标签壳、密钥框）按壳的 `:focus-within`；ui-contract 从 `FIELD_TARGETS.pp` 推出应有的选择器逐条核对，并确认没有 `outline: none` 的聚焦规则在同一个盒子上反超它。library 自阶段 4 Task 7 起同理，共 9 个盒子、7 条光晕选择器：三个搜索框共用 2 条选择器，那段留在原处（搜索框规则之后）；其余 6 个盒子共用 5 条选择器（两个工具条 select 各一条、`.xp-dict-lang`、笔记框，两处分组单元壳共用壳的 `:has(> input[type="text"]:focus)` 一条），这段放在手写区末尾。ui-contract 从 `FIELD_TARGETS.lib` 推出这 7 条选择器逐条核对，反超检查在 library.html 加上运行时盒子（笔记框、`.xp-dict-lang`、详情窗格的分组单元）的结构树上做。三个表面的这项检查是同一个函数（`forcedOutlineReport`，Task 7 修复轮 1）：凡是能在轮廓生效的同时生效的压 outline 规则都算反超候选——聚焦规则之外，悬停规则（指针停在键盘聚焦的盒子上）与无状态规则也算，只要它是 `!important` 或特异性 / 源序胜出。豁免按与之配对的那条轮廓规则自己的触发来判（`suppressorExcludedBy`，修复轮 2）：轮廓触发是盒子自身的 `:focus` / `:focus-visible` 时，主体上的 `:not(:focus)`、`:not(:focus-within)`（`:focus-visible` 触发时另加 `:not(:focus-visible)`）才算排除；轮廓挂在壳的 `:focus-within` / `:has(…)` 上时，只有主体上的 `:not(:focus-within)` 或同一个 `:not(:has(…))` 才算——壳本身从不获得焦点，`:not(:focus)` / `:not(:focus-visible)` 写在壳上什么也排除不了；轮廓的触发在主体的祖先上时（popup 密钥框），主体上的任何 `:not()` 都不算；祖先复合上只有 `:not(:focus-within)` 算（祖先包含焦点元素，自己不获得焦点）；主体是 `:disabled` 的规则不算；多参数的 `:where()` / `:is()` 是「或」，里面的 `:not()` 不算排除。§7.3 扫描的强制色分支也审 `:focus-within` 写法的这类规则。

**2026-10 更新（C58）**：library 的两个原生 select 与 `.xp-dict-lang` 已换成列表框按钮 `#vocab-group-filter-btn` /
`#vocab-lookup-lang-btn`，它们的强制色焦点并入统一块的 `.listbox-btn` 条目（`outline: 1px solid Highlight;
outline-offset: 2px`，写法同 options）；上文「9 个盒子、7 条光晕选择器」的条数以 ui-contract 从 `FIELD_TARGETS.lib`
推出的选择器为准。

**落位判定只问两件事**，按顺序：

1. **它是行、还是格子？**（列表整行、焊死分段里的一格、picker 的一行）→ `inset`。
   理由是几何：外环会溢到邻居身上或被父级 `overflow` 裁掉。
2. **它静息时有没有一圈「中性 chrome」边框？** 有 → `bordered`（焦点重新着色那圈边）；
   没有，或那圈边是**语义**的（danger / warn / `currentColor` 状态边）→ `borderless`。

第 2 条后半句是本次清扫真正吃掉时间的地方，写清楚免得下次重推：弹层里的
`.confirm-yes` / `.confirm-no` / `.tnp-save`、popup 的 `.fc-btn`（`border: 1px solid currentColor`）
这些控件**有**边框，但那圈边表达的是「这个操作有多危险 / 是不是主操作」。把它改涂成
accent 焦点色，等于焦点一来就抹掉危险信号——所以它们走 `borderless`，语义边原样留着，
1px accent 芯 + 辉光叠在外面。`.btn` 族的边框相反，是 Soft Fill 塌进填充里的中性 chrome
（§9 律 1），涂它没有任何信息损失，所以走 `bordered`。
**无边框填充态**同样走 `borderless`：options 的 `.switch-track`（B′ 起无边框）关态填中性 `--opt-border`、
开态填 `--opt-accent`（填充表达的是开关状态），没有可改涂的边，涂填充会让关态聚焦读作「已开」，所以环画在
轨道外（`input:focus-visible ~ .switch-track`，§6.4 例外）。

**`--{ns}-focus-ring` 一律原样 `var()` 消费，绝不展开成字面阴影。** 这条是硬的：辉光的
**形状本身**是主题身份，不只是颜色——terminal 是 `0 0 6px 1px`（磷光模糊晕），paper-ink 是
`0 0 0 1px`（极简平环，无晕），solarized 是 `0 0 0 2px` 半透明平环，其余 pilot 走派生的
`glow`。任何一处把它拍成字面值，那一处就从 13 套预设塌成一个样子，而且是静默的——控件仍然
「有焦点环」，只是不再是这套主题的焦点环。同理，渲染门**不许断言单一形状**，只能断言各主题
皆真的属性（存在非 inset 阴影、且与未聚焦基线不同）。`--{ns}-focus-bd` 同理，别拿
`color-mix(accent …)` 就地替代——那会绕过 terminal / paper-ink / solarized 三套的显式覆盖。

**别把 `outline: none` 当成"去掉焦点环"**：它只在 `bordered` 落位里合法，且必须与
`border-color` + `box-shadow` 同时出现。裸 `outline: none` 一律 fail。唯一的例外是
**把指示交给容器**的内部件（§8 律 2）——`.notes-card-head` 就是这一形状：环画在整行
`.notes-card-top` 上，head 自己必须 `outline: none`，否则 Chromium 会在行环里面再画一圈 UA 默认环。
这种「交出指示」的 `outline: none` 必须有一条渲染断言点名它的容器确实画了环，不许只写一句注释。

- `inset` 落位**必须显式写 `box-shadow: none`**。两个理由，都被实测抓到过：① 生成区的
  `.btn:focus-visible` 现在带辉光，而分段格子多半也是 `.btn`，不压掉就会在焊缝上溢出一圈、
  同时和 inset 芯叠成两层；② 列表行的 selected 态**已经占用了 `box-shadow`**
  （`inset 0 0 0 1px` 的环），同特异性下后写的那条会**替换**而不是叠加，
  焦点期间静默抹掉多选环（S2 之后当前行不再画任何边，C55）。
- **焦点指示对相邻背景 ≥3:1（WCAG 1.4.11），由「芯」承担，不由辉光承担。**
  这条从本节写下来那天就在，但直到 2026-08-06 独立复审才第一次有执行者——在此之前
  `--{ns}-focus-bd` 的默认公式 `color-mix(accent 55%, input-bg)` 在多数表面只有
  **1.58–2.40:1**（默认浅色 1.90、`html.dark` 2.40、flexoki 2.10、solarized-light 1.58），
  而 terminal(13.93) / paper-ink(9.63) / solarized-dark(3.30) 达标恰恰是因为 pilot 覆盖
  **绕开了**那条公式。Soft Fill（§9 律 1）把静息边框塌进填充之后（`btn-border == btn-bg`，1.00:1），
  `bordered` 落位的这圈边就是整个 `.btn` 族、全部字段、全部融合外壳**唯一**的合规载体。
  （值盒子静息态没有 3:1 边界：阶段 4 撤掉了 B+ 的底边，静息只靠填充对宿主 ≥1.10，§9.1 律 9 记录这项有意的 1.4.11 取舍；聚焦时仍由这圈边加环表示。）
  现在 `focusBdToAA()`（`composers/_ui-derive.mjs`）逐主题派生：起点仍是原公式（已达标的主题
  逐字节不变），不足则先沿混合比走向纯 accent（**保住主题自己的色相**），纯 accent 仍不够才动明度。
  三个 chrome composer 发射进 `@generated:ui-themes`，pilot `ui.*` 覆盖照旧胜出。
  默认表面无 emit 路径，三处 `:root` 改为**手工搬运的同一派生结果**（popup 的 `html.dark` 层已于 2026-08-25 退役，无预设深色统一为 flexoki-dark 预设）
  （字面 hex，注释里写明重新派生的方法），由同一道门验证。
- **辉光 `--{ns}-focus-ring` 明确不进对比度门。** 它是带模糊半径的半透明晕，
  对任何填充的实测对比度是**模糊半径的属性而不是颜色的属性**——terminal 的
  `0 0 6px 1px rgba(51,255,51,0.4)` 在任何色相下都到不了 3:1，而且本来就不该到。
  合规住在芯里（上一条的两行门），辉光负责主题身份。**别**因为「这里少了一行」就往
  `COMPONENT_PAIR_SPEC` 里补一条没有主题能过的规则。
- **聚焦不重绘填充**（2026-08-05 收尾统一，三表面全量）。§8 律 6 最初只约束融合控件，但「聚焦时
  底色变白」在普通输入框上同样读作「控件换了材质」而不是「获得焦点」，而且同一屏里一半控件变底、
  一半不变，本身就是不一致。现在是横切规则：**任何控件聚焦只许改 `border-color` 并加环，
  不许改 `background`、不许改 `border-width`**。popup 的 `.field > input`/`.search-field` 是最后
  两处例外，已收敛。`--pp-input-focus-bg` token 保留（仍供两条 `button:hover` 使用），但
  **不再有任何 `:focus` 规则消费它**；2026-08-06 起它也**不再派生** `--pp-focus-bd`——
  后者改由 `focusBdToAA()` 以它为**起点种子**算出 AA 达标值，只在派生的第一步出现。
- **载字段的融合控件，环画在容器上**，见 §8 律 2；**纯按钮分段的环画在格子里**，见同条的格子豁免。
- 门，四道，各管一段：
  - 渲染 oracle 的 `focusRecipe`（`bordered` / `borderless` / `inset`）按名字断言**活级联**产出的
    形状，不是断言某条规则写了什么。探针元素与聚焦元素**可以不是同一个**（`.notes-card-head`
    交给 `.notes-card-top` 那种）——此时 runner 追加要求内部件自己什么都不画，否则「两层环」
    这类缺陷会从只看容器的断言底下溜过去。
  - 渲染 oracle 的 `fusedFocusRing`（外壳画环）与 `fusedSegmentRing`（外壳不动、格子画 inset 环），
    见 §8.4。
  - `tests/ui-contract-tests.mjs` 的**类级**静态门：手写区不许再出现「向外生长的 2px accent 环」
    这一整类写法（不是列举选择器——列举只挡得住已知的那几个，挡不住下一个新加的，
    CLAUDE.md「断言问得太窄等于没门」）。options 的 `.theme-preset-btn.active` 是显式豁免：
    那是**选中标记**不是焦点指示，由 `outlineContrast` 单独看管。
  - 渲染不可达的站点（弹层里只在用户动作后才存在的控件）由 `ui-contract-tests.mjs` 的静态文本
    契约看管——两处都要有主，不许没人管。

### 7.4 状态色一律 token 化

`save` / `warn` / `danger` / `ok` / `offline` 一律走 `--{ns}-*` token，手写区**零裸 hex**。
由 hex ratchet 门看守（计数只减不增，基线 popup 76 / options 103 / library 0，清零后升 RED）。
`color-mix()` 里作为纯运算常量的 `#000` / `#fff` 显式豁免；`rgba()` 只在 `background` / `color` /
`border-color` 属性上计数（阴影 rgba 是既有约定）。

第三条豁免容易被忘：**guard 只剥每行行首的第一个自定义属性定义**，所以 `:root` 里必须**一行一个
声明**——一行写两个 `--x: #aaa; --y: #bbb` 会让第二个字面值逃出豁免、被当成泄漏色报出来。
`library.css:8-12` 的注释在案：即使 `:root` 本身带着一整批合法 hex 字面量（每个都是在**定义**一个
token，不是**消费**一个，guard 本就不算这类），只要保持一行一个声明，「library 基线 = 0」照样成立。
门本身已是零容忍（`tests/ui-contract-tests.mjs` 的 `countBareHex(css) === 0`，三个文件都是），不是仍在
运行中的 ratchet 计数器——没有脚本会打印"当前还剩几个"这种数字。新增 token 定义时照此排版。

### 7.5 hover 的几何门控

任何**改变几何**的 `:hover`（transform / width / height / margin / padding）必须包在
`@media (hover: hover) and (pointer: fine)` 内——触摸设备上 `:hover` 会在点击后 latch，元素会停在
hover 态。**只改颜色的 hover 不需要门控**（颜色 latch 不影响布局，且门控会让触摸设备完全失去按下反馈）。
popup 已按此实践（`popup.css:2067` 注释在案），options/library 目前无几何 hover，本规则用于防新增。

### 7.6 文本内边距与子元素包含（Task 14 泛化）

真机截图揪出 options「查看当前预设 CSS」disclosure 的两条低级错误——summary 文字贴边框、`::after`
chevron 探出边框——根因是同一处：一条 id 选择器规则把水平 padding 清零，同时吃掉了 chevron 的落
脚空间。`scripts/ui-render-audit.mjs --sweep`（发现工具，不进 CI）把这类缺陷泛化成两条通用几何检查，
命中后逐一修复并转成 `tests/render-audit-checklist.mjs` 的手写 `[render]` 断言防回归：

| ID | 断言 | 层 |
|---|---|---|
| `textInset` | 含直接文本节点、且自身或最近的整框（四边都有 border）祖先之间，文本盒到该框内缘的水平间距 ≥4px、垂直间距 ≥2px | `[render]` |
| `childContainment` | `<summary>` 的图标/伪元素子节点（含 `::after` chevron）bbox 必须 ⊆ 宿主 border-box（±1px 容差） | `[render]` |

- `textInset` 只认**四边都有 border**的框（单边分隔线如 `.reset-tab-btn` 的 `border-top` 不算），并在
  遇到滚动/单行省略边界（`overflow:auto`/`scroll`，或 `white-space:nowrap`+`text-overflow:ellipsis`+
  `overflow-x:hidden` 的经典截断写法）时停止向上找框——那是内容设计上就该溢出，不是本条要抓的缺陷。
- `childContainment` 只扫 `<summary>`（disclosure 的图标/chevron），不扫普通按钮：按钮的 `::before`
  命中区扩张（§1.5）是**故意**探出自身视觉框的，同一条断言套用会把设计误判成缺陷。
- 两条都是渲染门（依赖真实级联与布局），不是静态门；新增 disclosure/图标组件时先看这两条是否适用，
  而不是重新发明一套间距判断。

---

## 8. 融合控件（fused control）

**适用**：三表面全量。

### 8.1 什么算融合控件

**两个及以上交互件拼成一个视觉单元**——输入框 + 步进钮、输入框 + 内嵌按钮、分段按钮组、
输入 + 下拉 + 按钮。判据只有一条：**这些件之间有没有可见间隙**。有间隙 = 一排各自独立的控件放在
同一个容器里（工具条、卡片、弹层），本节不适用；无间隙、共享边、读起来是一颗控件 = 融合控件。

这条判据要照字面用，别按"看起来像不像一组"来判。`.vocab-batch-bar` 是带边框带阴影的浮条，
里面的按钮两两之间有 6–8px 间隙——它是**容器**，不是融合控件，容器和子控件各画各的边框是正常的。
`#vocab-lookup-bar`、`.confirm-popover`、`.md-strip`、`.tabs`、预设行同理。清查时**先量间隙**，
不然会把半个表面误判成缺陷。

### 8.2 五条律

1. **边框 / 圆角 / 背景由容器唯一持有。** 内部件一律无独立边框、无独立圆角（容器 `overflow: hidden`
   裁角）、背景透明或 ghost。
2. **focus 环画在容器上——但只为「载文本录入的那一半」**（2026-08-06 修订，真机反馈）。

   | 单元类型 | 容器 | 格子 |
   |---|---|---|
   | 载字段（`.vocab-group-unit`、`.key-wrap`、`.tags-input-wrap`） | **输入框**聚焦时画 §7.3 `bordered` 环 | 步进钮聚焦时容器**不动**，格子自己画 `inset` 环 |
   | 纯按钮分段（`.vocab-sort-seg`，2026-10 已退役，排序改为 ghost 列表框触发器，C58；本行留作规则示例） | **不画环** | 聚焦格子画 `inset` 环 |

   **原修订前的写法是 `:focus-within` 一把抓，两个缺陷都出在这里**：① `:focus-within` 没有键盘
   门控，鼠标点一下分段就亮一圈框（`:focus-visible` 才只认键盘）；② tab 到格子时，容器环和格子
   自己的 inset 环**同时**出现，读成两层框。载字段的单元用 `:has(> input[type="text"]:focus)`
   把容器环收敛到文本录入那一条路径上——文本字段的焦点属于包着它的那圈边，按钮格子的焦点属于
   格子自己的盒内，这两句话是这一律的全部内容。

   格子的 `inset` 环见 §7.3，**必须带 `box-shadow: none`**：格子多半是 `.btn`，而生成区的
   `.btn:focus-visible` 现在带辉光，不压掉就会从焊缝溢到邻格上。
3. **内部分隔线单一颜色单一粗细**（1px，与容器边框同色或降饱和一档），贯穿高度一致。分隔线的颜色
   **只跟随容器边框**，不得随格子自身的任何状态变化——选中态改分隔线颜色是这条律最容易踩的坑
   （`.vocab-sort-seg` 的原实现）。字段型单元（`.vocab-group-unit`，阶段 4）的分隔线取 `--{ns}-field-border`，
   容器悬停时与容器边框一起换成 `--{ns}-field-border-hover`（同一谓词：文本录入未聚焦、未禁用），否则静息色
   的细线会浮在悬停填充上；容器聚焦时分隔线不变。
4. **hover / press 反馈按 §3 既有语言**，但内部件用 ghost 底色变化，**`transform` 显式取消**：
   `scale(0.97)` 作用在焊死的分段上会在接缝处撕开一条缝。按压瞬时（`transition-duration: 0s`），
   与 §3.2 的行按压语言同源。
   字段型单元的 ghost 底 = `--{ns}-field-fg` 8%（悬停）/ 10%（按下）叠在容器**当时**的填充上——容器悬停时
   是 `field-bg-hover`，文本录入持焦点时是 `field-bg-focus`；对该填充 ≥ `FILL_SEPARATE_MIN`（spec §2.3 F10，
   ui-contract 逐块实算，library 最低 1.119）。
5. **内部件与容器边缘的内距上 spacing 阶**；原生附属物（`<input list>` 的 datalist ▼ 之类平台不可
   抑制的）保证在 padding 内不撞分隔线。
6. **rest ↔ focus 状态稳定律**（2026-08-05 第五轮加入）。聚焦只许改**边框颜色**并**加一圈环**
   （`box-shadow` 实现）。除此之外：
   - **禁止改 `border-width`**——宽度一变，容器与每个内部件全部位移，这是「眼睛图标偏移」的根因；
   - **禁止改任何 `background-color`**（容器与内部件都不许），focus 前后同值。字段在聚焦时变白
     读起来是「控件换了材质」，不是「获得焦点」；
   - **内部件不许用底色标示焦点**——一块填充会让它从「单元的一段」变成「浮在单元里的一颗 chip」，
     这正是眼睛钮被打回的原因。要标示当前段，用**项目统一的按钮焦点环**（§7.3 `button` 套）
     并以负 offset 收进内部件自己的盒内：`outline: 2px solid var(--{ns}-accent); outline-offset: -2px`。
     不占布局、不动图标、不碰背景，且不会越界与容器的 `:focus-within` 环打架。
     **不要自造第三种视觉词汇**——本节先后试过 ghost 填充与内嵌下划线，两次都被用户当场否掉
     （下划线那次的原话是「是什么？？？」）。另外，`box-shadow` 在分数定位的小盒上会沿边缘漏出
     一列设备像素的细线（实测：眼睛钮右缘 `rgb(25,77,25)`，聚焦时才出现），`outline` 无此问题。
   - hover **不受**本律约束（它是指针可供性，且不会与焦点态混淆），ghost 底色留给 hover。

   两份参考实现都印证这条：Primer 与 Pico 的分组配方在聚焦时**都只动环与边框颜色，从不动填充**。

### 8.3 结构配方

**出处与许可**（2026-08-05 第五轮方法整改令：禁止手造配方，移植成熟参考实现）：

| 参考 | 许可 | 取用的结构 |
|---|---|---|
| [Primer CSS](https://github.com/primer/css) `src/forms/input-group.scss` | MIT | 容器 + 内部件的分工；`:focus-within` 下把内部按钮的焦点样式对齐到输入框（原注释：「within input group, if button exists change focus styles to match input (no offset)」）；相邻段用负 margin 叠边框成**一条**缝（`.input-group-button:last-child .btn { margin-left: -1px }`）；内侧圆角一律归零 |
| [Pico.css](https://github.com/picocss/pico) `scss/components/_group.scss` | MIT | `[role="group"]` 的整体模型：容器 `display: inline-flex` + `border-radius` + **`box-shadow` 承载焦点环** + `transition: box-shadow`；内部件 `flex: 1 1 auto`、内侧圆角归零；**内部按钮聚焦时交出自己的指示**（原注释：「Remove button box shadow if we have a group box shadow」→ `button:focus { box-shadow: none }`）；聚焦时用 `:has()` 换环而**不换填充** |

**本仓库的适配**（两份参考都没有、必须自己判定的部分）：颜色全部换成 `--{ns}-*` token；
焦点环取本仓库既有的 `--{ns}-focus-ring` / `--{ns}-focus-bd`（Pico 用 `:has()` 换 CSS 变量，
本仓库用 `:focus-within` 直接换值，效果等价且不依赖 `:has()` 支持度）；
「当前是哪一段」用**收进盒内的标准焦点环**——两份参考在这一点上都只做到「段不画自己的环」，
没有正面回答「那用户怎么知道焦点在哪一段」。本仓库对这个缺口的答案是**复用既有语言**
（§7.3 的 button 环 + 负 offset），不是发明新的：自造视觉词汇的两次尝试都被用户否掉（律 6）。

```css
/* 容器（字段型：有文本录入。按钮组型见下方差异说明）。阶段 4 起字段型单元的颜色半边——填充、四边、
   悬停、聚焦边、乘客文字——由生成的字段配方给出（composers/ui-components.mjs FIELD_TARGETS，壳即值盒子）；
   手写区只留下面的形状声明，不写颜色，也不写 `border` 简写（无色简写会把边色重置为 currentColor）。 */
.<unit> {
  display: inline-flex;
  align-items: stretch;                 /* 分隔线才能贯穿全高 */
  border-width: 1px;
  border-style: solid;
  border-radius: var(--{ns}-radius-md);
  overflow: hidden;                     /* 裁角：内部件因此不需要任何 radius */
  transition: border-color var(--motion-state) ease, background-color var(--motion-state) ease, box-shadow var(--motion-state) ease;
}
/* 律 2：容器环只为文本录入那条路径（聚焦边由生成配方给出，这里只加光晕，选择器与生成的聚焦规则同一条）。
   `:focus-within` 会连步进钮一起吃进来，于是格子的 inset 环和容器环同时出现（真机打回的「两层框」）。 */
.<unit>:has(> input[type="text"]:focus):not(:disabled) { box-shadow: var(--{ns}-focus-ring); }

/* 内部件。`> ` 让每条覆盖靠特异性 (0,2,0)+ 赢过生成区的 .btn (0,1,0)，不靠源序；文字色来自生成的乘客规则 */
.<unit> > input[type="text"] { border: 0; border-radius: 0; background: transparent; }
.<unit> > input[type="text"]:focus,
.<unit> > input[type="text"]:focus-visible { outline: none; }
.<unit> > .<seg> {
  border: 0;
  border-left: 1px solid var(--{ns}-field-border);   /* 唯一分隔线，与容器边框同源 */
  border-radius: 0;
  background: transparent;
}
/* 律 3：分隔线随容器悬停（与生成的容器悬停同一条选择器，特异性高于上面的静息分隔线） */
.<unit>:hover:where(:not(:has(> input[type="text"]:focus), :has(> input:disabled))) > .<seg> { border-left-color: var(--{ns}-field-border-hover); }
/* 律 4：ghost 底叠在容器当时的填充上；聚焦那对靠特异性胜出，按下排在悬停之后 */
.<unit> > .<seg>:hover:not(:disabled)  { background: color-mix(in srgb, var(--{ns}-field-fg) 8%, var(--{ns}-field-bg-hover)); }
.<unit> > .<seg>:active:not(:disabled) { transform: none; background: color-mix(in srgb, var(--{ns}-field-fg) 10%, var(--{ns}-field-bg-hover)); transition-duration: 0s; }
.<unit>:has(> input[type="text"]:focus):not(:disabled) > .<seg>:hover:not(:disabled)  { background: color-mix(in srgb, var(--{ns}-field-fg) 8%, var(--{ns}-field-bg-focus)); }
.<unit>:has(> input[type="text"]:focus):not(:disabled) > .<seg>:active:not(:disabled) { background: color-mix(in srgb, var(--{ns}-field-fg) 10%, var(--{ns}-field-bg-focus)); }
/* 律 6 + §7.3 `inset`：聚焦不碰填充；环收进盒内说明「焦点在这一段」。
   box-shadow: none 是必需的——格子是 .btn，生成区的 .btn:focus-visible 带辉光。 */
.<unit> > .<seg>:focus-visible         { outline: 2px solid var(--{ns}-focus-bd); outline-offset: -2px; box-shadow: none; }
```

**图标居中**：内部件是 icon-only 按钮时，**继承 `.btn` 的 `inline-flex` 居中，另加 `gap: 0`**，
不要写 `display: inline-grid; place-items: center`。`shared.js` 的 `setBtnIcon` **恒**发射一个空的
label span（`<span class="btn-ic">svg</span><span></span>`），在 grid 下它会变成第二行
（实测 `grid-template-rows: 14px 0px`），图标就被居中到两行之间、**偏上 2px**；flex 下空 span 是零宽项，
有没有 label 节点都居中。`gap: 0` 是必需的——`.btn` 自带 `gap: var(--{ns}-sp-1)`，会为那个空 span
留出间隙，把图标左推 2px。静态 HTML 写的单子节点按钮不会暴露这个差异（同一份 CSS、不同 DOM），
所以断言必须钉在 **JS 构建**的那一份上。

**按钮组型的三处差异**（`.vocab-sort-seg`，2026-10 已退役，C58；规则留给今后的按钮组）：容器边框取 `--{ns}-border`、底取 `--{ns}-btn-bg`；
**容器完全不画 focus 环**（2026-08-06 修订，见律 2 的表：没有文本录入就没有属于容器的焦点，
聚焦格子的 inset 环即全部指示）；分隔线只画在**有左邻居**的那一格（`.<seg> + .<seg>`），
因为容器的第一格左侧就是容器边框本身。

**内部件的前景取 `--{ns}-field-fg` 而不是 `--{ns}-btn-fg`**（阶段 4，D6）：`btn-fg` 是对 `btn-bg`/`btn-hover`
派生的，而融合进字段型容器之后图标与键入文字实际压在容器的字段填充上。`--{ns}-field-fg` 由生成的乘客规则给出，
contrast-audit 的字段行（`field-fg` 对 `field-bg` / `field-bg-hover` ≥4.5）管住 token 对，下面的 `iconContrast`
渲染断言仍逐主题实测合成后的图标。

**`.key-wrap` 变体（容器无 chrome，输入框即视觉框）**：options 的 19 个密钥字段与 popup 的
`.secret-field` 是同一形状——`<span>` 只是定位壳，眼睛钮 `position: absolute` 浮在输入框上。这时
律 1 已经天然满足（只有输入框画 chrome），要补的只有律 2：环画在**单元**上而不是眼睛钮上。

```css
/* options：(0,5,1)——眼睛持焦点、指针停在输入框上时，聚焦的填充 / 四边 / 光晕
   靠严格更高的特异性压过带类型的生成 hover (0,4,1)，不靠源序（§6.1，阶段 4）。 */
.fg .key-wrap:focus-within :is(input[type="text"], input[type="password"]):not(:disabled) { background-color: var(--opt-field-bg-focus); border-color: var(--opt-field-border-focus); box-shadow: var(--opt-focus-ring); }
/* popup：同一形状，换类名。阶段 4 起填充与四边来自生成区 FIELD_TARGETS.pp（pp-secret 的聚焦规则，
   (0,5,1)，严格高于它的悬停规则 (0,4,1)），手写区只补光晕，选择器与生成的聚焦规则逐字相同。 */
.login-body .secret-field:focus-within > input[type="password"]:not(:disabled),
.login-body .secret-field:focus-within > input[type="text"]:not(:disabled) { box-shadow: var(--pp-focus-ring); }
/* 眼睛钮走 §7.3 `inset`。这里曾经写过 ghost 填充和内嵌下划线两版，都被用户当场否掉
   （律 6 记了原委）；下面两行才是 shipped 的形状。options 的芯是 --opt-field-border-focus
   （环画在 B+ 字段填充上，§7.3「options 值盒子的芯」），popup 阶段 4 起同样用自己的 --pp-field-border-focus。 */
.key-toggle:focus-visible { outline: 2px solid var(--opt-field-border-focus); outline-offset: -2px; box-shadow: none; border-radius: var(--opt-radius-sm); }
.login-body .secret-field .key-toggle:focus-visible { outline: 2px solid var(--pp-field-border-focus); outline-offset: -2px; box-shadow: none; border-radius: var(--pp-radius-sm); }
```

`.key-wrap` 保留 `:focus-within`（不是 `:has(> input:focus)`）：它的输入框**就是**视觉框，
眼睛钮浮在框上而不是框里的一格，两个 tab stop 落在同一个视觉盒里，容器环两次都该出现。
`.vocab-group-unit` 的步进钮是**并排的另一格**，形状不同，所以那边才要收敛。

### 8.4 几何 / 结构约束

| ID | 断言 | 层 |
|---|---|---|
| `fusedChildrenFlat` | 容器内每个点名的内部件：圆角为 0、有边框的边**至多一条**（那条就是分隔线）、非选中态背景 alpha 为 0；同一容器内画出来的所有分隔线颜色与粗细一致 | `[render]` |
| `fusedFocusRing` | 律 2 上半（**载字段单元 + 输入框持有焦点**）。`state: "focusWithin"` 下：容器自身渲染出 focus 指示（`outline` 或非 inset 的 `box-shadow`）、该指示相对未聚焦态**确实变了**、方向朝外（`outline-offset ≥ 0` 或非 inset 阴影）、且持有焦点的内部件允许画自己的 outline 但必须收进盒内、不得用 `box-shadow` 标示焦点（律 6） | `[render]` |
| `fusedSegmentRing` | 律 2 下半（**纯按钮分段，或载字段单元里的步进钮持有焦点**）。同一 `focusWithin` 状态下：容器的 `border-color` / `box-shadow` / `outline-style` 相对未聚焦态**三者全都没变**，且持有焦点的格子画出了自己的环、方向朝内（`outline-offset < 0`）、并且不画 `box-shadow`。**两半都要断言**：只查前者会放过「有外壳环但看不出是哪一格」，只查后者会放过「两层框」 | `[render]` |
| `fusedStateStable` | 律 6。rest 与 focus 两趟用**同一个探针**取快照并逐值比对，容器与 `fusedStateStableChildren` 点名的每个内部件都要过三关：① `getBoundingClientRect` 四值全等（并附带 `border-width` 一起报，好直接点名位移的成因）；② `background-color` 不变；③ 内部 `svg` 中心点不变 | `[render]` |
| `iconVCenter` | icon-only 内部件的 svg 中心与宿主内容盒中心纵向偏差 ≤1px。**必须钉在 JS 构建的实例上**——静态 HTML 的单子节点副本测不出 §8.3 说的那个空 label span 问题 | `[render]` |

两条都在 `tests/render-audit-checklist.mjs`，跑遍 16 套主题。`fusedChildrenFlat` 的
"非选中态"限定是有意的：分段控件选中格的填充**就是**选中状态本身（律 4 的 ghost 家族），
不是 chrome——`aria-pressed="true"` / `aria-selected="true"` / `.active` 三者任一即豁免该子句。
`fusedFocusRing` 的 `focusWithin` 状态需要 runner 配合两件事，改 `ui-render-audit.mjs` 前别拆：
聚焦后**等过渡结束再读**（同一 task 内读到的是 `none` 的 t=0 插值，看起来就像没有环），
以及聚焦前**先按一次真实按键**（Chromium 只在键盘模态下让 `<button>` 匹配 `:focus-visible`，
否则"内部件不画 outline"这条断言恒真、形同虚设）。

### 8.5 适用控件清单

| 控件 | 表面 | 判定 | 备注 |
|---|---|---|---|
| `.vocab-group-unit`（批量条 + 详情面板两处） | library | **本次重建** | 输入 + 双步进钮；用户四轮打回的主案。阶段 4：壳入字段语言（生成颜色半边，悬停换填充、排除聚焦与禁用，分隔线随壳） |
| `.vocab-sort-seg` | library | **2026-10 退役**（C58，排序改为 ghost 列表框触发器；此前为本次重建） | 分段按钮对；分隔线原本随 `aria-pressed` 变色 |
| `.key-wrap`（19 个密钥字段） | options | **本次修律 2** | 容器无 chrome 变体 |
| `.secret-field` | popup | **本次修律 2；阶段 4 入字段族** | 同上，跨表面同形。输入框承担外观（`FIELD_TARGETS.pp` 的 `pp-secret`），悬停 / 聚焦挂在壳上（`:hover:where(:not(:focus-within))` / `:focus-within`），指针移到眼睛上字段仍是悬停态；眼睛悬停底 = `field-fg` 8% 叠在当时的字段填充上 |
| `.tags-input-wrap` | popup | **阶段 4 入字段族** | 壳持外观（`FIELD_TARGETS.pp` 的 `pp-tags`：三态填充与四边），芯 `#tags-input` 是透明、无框的乘客，文字 `field-fg`；壳的 `:focus-within` 光晕与移除钮自身的环在移除钮聚焦时叠成双环，是既有问题，另行立项（spec §1.2） |
| `.progress-bar` / `.batch-progress` | options / popup | **已合规** | 非交互，律 2/4 不适用；`overflow: hidden` 裁角的现成先例 |
| chip + 单个 `×` 钮（`.vocab-group-chip.removable`、`.tag-item`） | library / popup | **不适用** | 只有一个交互件（药丸本身不可聚焦），不满足"两个及以上" |
| `.saved-theme-wrap` | options | **不适用** | 删除钮是浮在药丸外的角标，不共享边 |
| 容器类（`.vocab-batch-bar` / `#vocab-lookup-bar` / `.confirm-popover` ×3 / `.theme-name-popover` / `.md-strip` / `.tabs` / 预设行 / `.vocab-batch-cluster` / `.quick-row` / `.notes-toolbar` / `.vocab-filter-toolbar` …） | 三表面 | **不适用** | 子控件之间有可见间隙（§8.1） |

### 8.6 使用守则

- 新增复合控件时先量间隙：**有间隙走容器，无间隙走本节**。别按"看着像一组"下判断。
- 内部件的覆盖一律写成 `.<unit> > .<child>` 形式。同特异性靠源序取胜的写法在本仓库出过事
  （Task 9 的 REVERSE 源序翻转），融合控件要覆盖的又恰好是生成区的 `.btn`，别赌。
- 容器加 `overflow: hidden` 之后，内部件的 `border-radius` 一律删干净，别留"反正被裁掉了"的死声明——
  下一个人删掉 `overflow` 时它们会一起复活。
- 主题覆盖块（`html[data-theme] …`）里**与基类同值的声明要删**：它的特异性通常比新写的
  `:focus-visible`/`:hover` 规则高一档，会让新规则只在默认表面生效、13 套预设下静默消失
  （popup `.key-toggle` 的 `background: transparent` 就是这个形状，见附录 C32）。
- 分隔线用内部件的 `border-left`，不要用伪元素——伪元素不参与 `align-items: stretch`，
  高度要另外维护。

---

## 9. Soft Fill（静息填充语言）

**适用**：三表面全量。**豁免**：terminal（见 §9.5）。

来历：2026-07-14 两轮画布迭代后用户本人选定 1b Soft Fill，同一份记录里 terminal 的身份写作
「硬边 #33ff33 + 磷光 bloom ring」。本节是把那次选择铺到全部三个表面，不是新提案。

### 9.1 九条律

1. **rest 去线框。** 静息态控件靠**填充**自证身份，`border-color` 塌陷到自己的填充色。
   `border-width` 保留 1px——**零布局位移**是这条律的硬约束，`border: none` 不算合规实现。
   承载塌陷的是**每角色一个 token**：`--{ns}-btn-border` / `--{ns}-input-border`
   （popup 用自己的 `-bd` 后缀：`--pp-btn-bd`；它的 `input-bd` 自阶段 4 起只是 pilot 输入——terminal 的框信号——
   不再发射 CSS 变量，popup 值盒子的塌陷载体是 `--pp-field-border`，§6.2）。控件规则一律引用这些，
   **不再引用 `--{ns}-border`**——后者留给真正的结构边（浮层、表格线、滚动条）。
   options 的值盒子（`.fg` 文本/密钥/数字/textarea、`.listbox-btn`、原生 select 回退、窄屏页签选择器）
   B+ 起改用 `--opt-field-border` 作塌陷载体（§6.2），不再直接引用 `--opt-input-border`。
   library 的值盒子（三个搜索框、`#vocab-group-filter-btn` / `#vocab-lookup-lang-btn` 两个列表框按钮、`.vocab-group-unit`
   壳、笔记框；排序的 ghost 列表框触发器不是值盒子，走 `.btn.ghost`）阶段 4 起同样以 `--lib-field-border` 作塌陷载体；
   `--lib-input-border` 自 2026-10 起在手写区已无消费者（批量操作行不再画外框，C59），仍作为 pilot 输入角色由 composer 发射。

2. **填充必须与所在表面分离。** 去掉边框后，与宿主表面同色的填充 = 看不见的控件。
   派生函数 `fillSeparate(fill, surfaces, target, min)`（`composers/_ui-derive.mjs`）把混色目标
   `target` 混进填充，直到对**每一个**宿主表面都达到 1.10:1；静息填充传入的 `target` 一律是表面自己的 `fg`。
   - **分离的基准是控件真正坐着的那层**，而且往往不止一层：library 的 `.btn` 既出现在
     `--lib-bg` 的工具条上，也出现在 `--lib-panel` 的详情面板里，只对其中一层分离会把填充
     推到另一层上。所以宿主是**数组**，不是单值。
   - 1.10:1 远低于 WCAG 1.4.11 的 3:1，这是**故意的**：1.4.11 管的是「控件边界对背景」，
     那件事仍由 focus 环与 hover 填充在做（值盒子同样如此：静息只有填充对宿主的 ≥1.10，律 9 记录这项有意的取舍）；
     这条门只管「静息形状还看不看得见」。
     白底上单通道差一级约 1.005:1（完全不可见），1.10:1 是 12 级（`contrast()` 在 `#ffffff`
     表面上首次在 `#f3f3f3` 达标），是平面填充开始读作「另一层」而不是「色带」的位置。
   - **hover 必须跟着重算。** 静息填充一变深，旧的 hover 填充就贴到了新静息上
     （实测默认表面 1.00–1.02:1，hover 完全不再是一个变化）。同一个函数，宿主取新静息填充。
   - 已达标的主题**恒等返回**，字节不变。
   - **阈值 1.10（2026-09-21 用户裁决，原 1.06）。** 三档实渲染对比后选定：1.10 在浅色表面上读作独立的一层；
     1.15 开始接近旧式灰按钮，并会让 5 处比宿主更暗的「凹槽」输入框被混过宿主亮度、翻成「凸起药丸」
     （`fillSeparate` 只会往调用方给的目标色混，静息填充的目标一直是 fg）。常量：`_ui-derive.mjs` 的 `FILL_SEPARATE_MIN`。
     字段的**悬停**一步例外：它按宿主判方向，朝远离宿主的一侧走（律 9，终审裁决 R12），凹井在悬停时加深，不会被混过宿主亮度。
   - **`btn-bg` / `input-bg` / `btn-hover` 是种子，不是逐字值。** pilot 填的值只是 `fillSeparate`
     的起点，会被推到对每个宿主都 ≥1.10 为止（已达标则恒等返回）；`border` 同理，是 `borderToAA`
     推到 3:1 的种子。只有 pilot 同时声明了对应的边框角色（`btn-border`/`input-border`；popup
     用 `btn-bd`/`input-bd`）时，composer 才把这次声明本身当作豁免信号，让填充保持字面量
     （terminal 豁免，见 §9.5）——不声明边框角色，填充就永远是种子而非最终值。

3. **列表选中 / hover 高亮内嵌。** 高亮带不得满幅铺到容器边：四边留内距（左右 ≥4px、上下 ≥2px），
   静息 / hover / 当前 / 多选带四角同为本表面的 `radius-md` 档，**永不触容器角**。
   **当前项（`aria-current`）不画指示条，只靠填充**（S2，USER RULING 2026-10-03）：
   `--{ns}-row-current-bg` 是把 fg 混进 bg 的中性填充；多选是 accent 填充 `--{ns}-row-band-bg`
   加 1px inset 环，且比当前项轻；两者叠加时用 `row-band-current-bg`（在多选带上再叠一层中性填充）。
   行填充中除静息（`--lib-bg`）与 is-error（运行时 `color-mix`）外的 7 个都由 composer 按主题派生（`deriveRowStates`），规则是「过门的最浅值」：当前层对它的底色
   **以及底色的 hover** 都 ≥25，多选带对静息 ≥25，任何 hover 步进 ≥8；按下沿用悬停值，不另派生。
   唯一的竖条只在强制色下出现（§7.3 的系统色例外，填充在那里塌成 Canvas；竖条画在
   `.notes-card-top::before`（生词）/ `.notes-hit-btn::before`（笔记），多选在强制色下用 1px 轮廓，焦点环优先于它）。门：`bandDistinct`
   （8 个状态；只靠填充区分的对 ≥24，hover 步进 ≥8，每个状态的实绘填充 = 它的 token；报告的 actual
   只取只靠填充区分的对，由环区分的对另列 `markerPairMin`）、`insetBand`，以及
   ui-contract 的「S2 不画条」「行填充只读派生 token」「is-error 特异性」三道门。

4. **library 是平铺画布；其余表面的分隔线与卡片不画完整包围框。** library（2026-10 起，C56，USER RULING
   2026-10-03「不要用色块分隔……就很丑」）：页面骨架（`ui-vocabulary.json` library 段的 `canvasStructures`）不画面板、
   卡片、内凹井、分隔线——不画非透明底色（`--lib-bg` 除外）、任何边框、阴影，`outline` 只给 `:focus-visible`；分区只靠
   字阶、留白、栏位对齐、悬挂标签与节首小标题。可交互行与切换按钮的悬停填充是状态反馈，不算分区。门：ui-contract
   平铺画布门。popup / options：卡片 / 分节的边降到发丝级（`--{ns}-border-section`），列表行之间靠间距与填充分层、
   不靠线。浮层（popover / dropdown，含 library 的列表框、「筛选」与确认弹层）**例外**：它盖在无关内容上，那圈 3:1
   的边在干实事，保留。

5. **不变的部分。** hover 加深、focus 环（§7.3）、selected accent、danger 两档（§4）
   **一律不动**。本节只改静息态。

6. **豁免只豁免颜色。** 见 §9.5。

7. **tab 是标签加一条选中边，不是穿着 tab 文案的按钮。** 无壳、无填充、无圆角；
   未选中 `--{ns}-fg-muted`，选中/hover `--{ns}-fg`；选中态 = 2px accent 下边框，
   且**边框宽度常驻**、只换颜色（零位移，同律 1）。**不改字重**——13px 标签 400→600
   宽约 +4px，每次切换都会推开邻座。焦点走 §7.3 的按钮环。**豁免：options 侧栏
   `.tab-btn.active`**（batch2 final-fix M2）——本律禁字重变化的理由是「更宽的粗体
   标签会推开水平相邻的邻座」，options 侧栏是纵向堆叠的导航项，没有水平邻座；它
   仍从 `bold`（700）降到 600，只为与本批「唯一一层粗体」的裁决（章节标题 600）
   保持层级一致，不是本律要求的零位移豁免。

8. **弱文字不落在控件填充上（weak-text-on-fill 批次，D2，2026-09-22）。**
   `--{ns}-fg-hint` / `--{ns}-fg-muted` / `--{ns}-link` 不得直接落在控件填充
   （`btn-bg` / `btn-hover` / `input-bg` / `chip-bg` 及其 `color-mix()`）上——
   这三个是 TEXT 输入角色，各自的派生只对 `bg`/elevated 面等页面级宿主保 AA
   （NEW_THEME.md「TEXT input roles」一节），对控件填充没有任何保证，静态门也
   看不到（`fg-hint`/`fg-muted` 在 14 个主题块上完全不测填充这一档；`link` 这
   份文件从不测）。填充上的**次级/弱化文字**唯一合法 token 是 `--{ns}-btn-fg-muted`
   （本节 D1，`fgToAAMulti(fg-muted, [btn-bg, btn-hover])`，§1.3 token 对表新增
   行）；填充上的**强调/主文字**用既有的 `--{ns}-btn-fg`。**唯一豁免是
   `:disabled`**——`#submit-btn:disabled` 已按 §0（约 78–83 行）的显式豁免继续
   画 `--pp-fg-hint`，WCAG 1.4.3 本就不要求禁用态达标，不因本律新增而改判。
   本律只新增角色与门（`contrast-audit` 的 `btn-fg-muted vs btn-bg`/`vs
   btn-hover` 两行，无 `onlyNs`），不改写任何既有手写消费者——已知违反本律的
   消费者迁移是后续批次的工作，不在本律生效的同一提交里。

   **合法 token 补记（T5 review Ruling 16，2026-09-22）**：控件填充上除
   `btn-fg` / `btn-fg-muted` 外，还有两个既有角色本就合法——不是本律的例外，
   是本律生效前就已存在、且已被别的门覆盖的普通文字层级：
   - **`fg`**：`contrast-audit` 的 `fg vs btn-bg` / `fg vs input-bg` /
     `fg vs btn-hover` 三行（COMPONENT_PAIR_SPEC，taste-uplift batch2 task 7 +
     final-fix C1）已经把 `fg` 对三个控件填充分别保到 4.5:1——`.confirm-no`
     在 `--{ns}-btn-hover` 上画 `--{ns}-fg` 正是这个合法路径，不是需要迁移的
     违规。
   - **`--lib-row-selected-fg` / `--lib-row-current-fg-muted`**（library 独有，S2，C55）：
     `row-selected-fg = fgToAAMulti(fg, [row-current-bg, row-current-bg-hover, row-band-bg,
     row-band-bg-hover, row-band-current-bg, row-band-current-bg-hover])`，是当前行标题与多选行
     全部文字（释义、分组、meta、笔记行笔记）的颜色；`row-current-fg-muted = fgToAAMulti(fg-muted,
     [row-current-bg, row-current-bg-hover])`，是当前行（非多选）次要字与删除 X 的颜色——S2 的当前
     填充比旧的 accent-soft 深，`fg-muted` 落在上面 12/15 主题 <4.5，删除 X 在多选 + 当前 + 悬停上
     5 个暗色主题 <3:1。另外 `fg-muted` 自身多了 `row-bg-hover` 这个宿主（悬停行上的次要字；
     github-light 原为 4.47）。`contrast-audit` 的 `auditLibraryRowStates` 逐块（14 主题 + 默认面）
     阻断这 9 行（另有 `btn-fg vs row-bg-hover` 一行阻断，守悬停的 `.lib-toggle`）；`weakTextOnFill` 把 7 个行填充 token 加进受控填充集合，读实时 token，不在审计侧现算混色。

   **字段填充上的次级墨色**是 `--opt-field-placeholder`（B+），与 `btn-fg-muted` 同理；值盒子里的
   **文字**（键入文字、原生 select 与窄屏选择器的选中值）是 `--opt-field-fg`，它与占位符至少差
   `FIELD_TEXT_PLACEHOLDER_MIN` = 1.4:1（律 9）；值盒子里小按钮的悬停底是 `field-fg` 8% 叠在当时的
   填充上（阶段 4）。options 的字段填充 `field-bg` / `-hover` / `-focus` 也属本律的控件填充：ui-contract
   的静态门与 render family 13 都把它们算进填充集合（阶段 4 Task 4）。

9. **字段边界 = 填充（阶段 4，2026-09-30 用户裁决；取代 B+ 的「字段边界 = 底边」）。** 值盒子不画
   底边：四边同一框色（照律 1 塌陷进填充，或由 framed 主题的 pilot 框承担），四角同一个本表面的 md
   圆角（具名例外：options 主题名弹层输入框四角 sm；popup 标签壳展开自动补全时 `.ac-open` 下两角
   归零，与下拉直角拼接）。静息边界只由填充对每个宿主 ≥1.10（律 2）承担；framed 且填充未与宿主分离
   的主题由框承担。这低于 WCAG 1.4.11 理解文档图 22 对「只靠背景区分的输入框」要求的 3:1，是用户确认
   的取舍（spec `2026-09-30-ui-fields-stage4-design` §1.3）；占位符 ≥4.5、键入文字对静息与悬停填充
   ≥4.5、聚焦边对填充 ≥3 仍然必须达标。
   两条随后补上的约束（终审裁决 R12 / R13，2026-09-28）：
   - **悬停一步远离宿主。** 悬停填充对静息填充与每个宿主都 ≥1.10，且对每个宿主不低于静息填充：
     比宿主浅的填充变浅，比宿主深的凹井（gruvbox-dark、catppuccin-mocha）加深。未与宿主分离的
     framed 填充不动，由框承担：悬停框 = `mix(frame, fg, FRAMED_HOVER_FG_MIX = .30)`，对静息框 ≥1.30 且 ΔE2000 ≥6、画在填充上强于静息框（阶段 4 F8）；静息框对每个宿主 ≥1.5（F8b）。
   - **「空」不能读成「已填」。** 键入文字 `--opt-field-fg` 与占位符 `--opt-field-placeholder`
     至少差 1.4:1（UA 默认 #757575 在 solarized-light 上是 1.52，B+ 初版只有 1.03）。先移占位符
     （仍须对两态填充 ≥4.5），不够再加深 / 提亮键入文字；正文、标签不受影响。

### 9.2 圆角三律

1. **圆角只许引用 radius token 阶梯**（`--{ns}-radius-{sm|md|lg|full}`）。不许字面量、
   不许 `calc()` 现编。terminal 之类把 radius 压到 2/4px 的 pilot 因此**自动**接近直角——
   这是本律在起作用，不是给它开豁免。门：`recipe-lint` 检查 13。
2. **嵌套同心律。** 严格形式是「内半径 = 外半径 − 内距」；可自动化的那一半是
   **内半径 ≤ 外半径**，且只对**贴边嵌套**的对生效（一颗 16px 内距的 `.btn` 坐在 `.panel` 里
   不是同心对，把它列进去只会逼出一个毫无意义的 0）。门：`recipe-lint` 检查 14，
   走**手写注册表** + 读**已发布 CSS** 的实际值。
3. **列表选中内嵌** = §9.1 律 3。门：render oracle 的 `insetBand`。

### 9.3 两条横切纪律（都是本轮实证踩出来的）

- **per-surface 规则不许写裸类名。** `.divider` / `.btn` 这类通用名三个表面共用，
  一条没限定作用域的规则会跨表面命中，并引用**在那个表面根本不存在**的 token。
  失败方式是**静默回退到 `currentcolor`**，不是报错——`hr` 的 UA 默认 `color: gray`
  于是画出一条 #808080 硬灰线，看起来像「设计得太重」而不是像 bug。
- **状态规则不许被 ID 选择器截胡。** 组件内部状态（pressed / seam / hover）的特异性必须高于
  任何 `#view-* .btn` 之类的表面级批量规则，否则状态被静默抹平（实测：分段控件的胶囊、缝、
  选中段三个探针读出**逐字节相同**的颜色）。正解是表面级规则**别用 ID**，
  而不是让下游一路加 ID 追特异性。

### 9.4 门

| 门 | 管什么 |
|---|---|
| `contrast-audit` 的 `border vs btn-bg` / `border vs panel` | 填充一移动，结构边的 3:1 就得跟着重算（本轮逮到三个陈旧默认值：options 2.97、library 2.76、popup 的 danger-quiet-fg 4.41） |
| `recipe-lint` 13 / 14 | 圆角 token 阶梯 + 嵌套同心 |
| render oracle `insetBand` | 列表高亮带内嵌：inline ≥4px、block ≥2px、圆角**等于本主题的 md 阶**（两个列表各一条，15 主题） |
| render oracle `tabChrome` | tab 无壳 + 选中下划线（选中/未选中各一条，15 主题） |
| `ui-token-coverage` | 新角色 token 在每个主题块都有定义 |
| `contrast-audit` 的 `chip-bg ΔE btn-bg`（Task 2；Task 4/taste-uplift-batch3 起加入 popup） | 档位可分辨性：tonal 填充 / 选中 chip 填充与相邻的静息 `.btn` 填充 ΔE2000 ≥6，三表面 |
| `contrast-audit` 的 `ai-chip-fg vs chip-bg` / `ai-chip-fg vs btn-hover`（Task 4/taste-uplift-batch3/D8，popup only） | `.stag.ai` 的紫色文字对静息 chip 填充与可按压 hover 底都 ≥4.5:1；15 行（14 主题块 + default），default 块缺角色现在 **FAIL 不 SKIP**（Ruling 25，见 `contrast-audit.mjs` 的 `isOutputRoleForDefault`） |
| `contrast-audit` 的 options `field-*` 行（阶段 4） | 字段墨色与聚焦边的配对行每块 8 行（聚焦边 2、次级墨色 3、键入文字 3〔对两态填充 ≥4.5、对占位符 ≥1.4〕）；宿主分离段 `auditFieldSeparation` 按块的类别判：无框块与已分离的 framed 块查 F1–F3（填充对每个宿主、悬停对静息、悬停对每个宿主 ≥ `FILL_SEPARATE_MIN`；无框块另查「悬停框 == 悬停填充」），未分离的 framed 块查「悬停填充 == 静息填充」与 F8b（静息框对每个宿主 ≥1.5）。宿主由 `FIELD_SEPARATION_HOSTS` 按前缀显式列出，不经 `ROLE_ALIAS`。侧栏搜索段 `auditSidebarSearchSeparation` 每块 1 行（侧栏搜索框与窄屏页签选择器坐在 `--opt-bg` 上：填充对 bg ≥1.10；framed 且填充对 bg 不足 1.10 的块改查框对 bg ≥1.5）。14 主题块 + default 共 217 行；default 块缺派生输出角色同样 FAIL。孤儿守卫按 `ns:role` 判定 |
| `contrast-audit` 的 popup / library 字段行（阶段 4 Task 5） | F4–F7：`field-border-focus` 对 `field-bg` / `field-bg-focus` ≥3，`field-placeholder` 对三态填充 ≥4.5，`field-fg` 对两态填充 ≥4.5、对占位符 ≥1.4。三表面共用同一组行（`FIELD_FAMILY_NS` = `Object.keys(FIELD_HOST_ROLES)`），pp / lib 各 8 行 × 15 块。F1–F3 / F8b 由同一个宿主分离段给出：纯函数 `fieldSeparationRows(ns, dict)` 算出整块的行（导出供派生测试喂反例），`auditFieldSeparation` 只负责打印与记账；宿主取 `FIELD_SEPARATION_HOSTS`（pp `[bg]`、lib `[panel, bg]`，与 `FIELD_HOST_ROLES` 逐前缀相等），不经 `ROLE_ALIAS`；类别与相等式行同 options（无框块「悬停框 == 悬停填充」+ F1–F3，不分离的带框块即三个表面的 terminal「悬停填充 == 静息填充」+ 框对每个宿主 ≥1.5）。某前缀没有宿主条目、块里却声明了 `--{ns}-field-*` 时该块 FAIL，不再静默跳过。F9 由 `tagChipInkRows(dict)` 给出：popup chip 文字 ≥4.5、移除图标 ≥3，三种底色各一行。两种 chip 底色的写法受限（`isCompositableBg`）：tag-bg 只能是 #rgb / #rrggbb / #rrggbbaa 或 `transparent`，tag-hover 只能是 #rgb / #rrggbb / #rrggbbaa；其他写法（rgba()、var()、color-mix()、具名色）`resolveOpaqueBg` 会当成透明、量到壳上，所以 audit 回报 missing 行 FAIL，composer 的 `tagChipBackdrops` 直接抛错、sync-all 中止。缺角色一律 FAIL，默认块也不例外。`tag-chip-*` 的孤儿判定读 `TAG_CHIP_INK_SPEC`，且只在本次运行真的量过该墨色时放行。覆盖计数 `auditFieldFamilyCoverage`：每个前缀的宿主分离段、popup 的 chip 墨色段都必须量到 15 块（14 主题 + default），少一块即 FAIL，调用点被删或前缀不再匹配都不会静默变绿。合计 popup 268 行（配对 120 + 宿主分离 58 + F9 90）、library 207 行（配对 120 + 宿主分离 87）；options 仍是上一行的 217 行 |
| `tests/theme-ui-derive-tests.mjs` 的三表面字段 walk（阶段 4 Task 5） | 42 块（3 表面 × 14 主题）的类别断言：F1–F8b、F9、R13 最小性；pp / lib 从最终 map 复算字段角色，证明 composer 传的是本表面的宿主与 pilot 框。相等式守卫：不分离带框集合 = {opt terminal, opt rose-pine, pp terminal, lib terminal}；夹层集合 = {lib catppuccin-mocha, lib gruvbox-dark}；暗色凹井集合 = {opt gruvbox-dark, opt catppuccin-mocha, pp gruvbox-dark}。另有 D1a 与 popup `input-bg` 覆盖名单；popup.css / library.css 生成区 15 块逐块逐角色存在（并且没有 `field-edge*`，popup 没有 `field-chevron`）；默认 `:root` 复算；7 块 × 8 角色锚点。宿主表守卫两半：按注册表（`UI_DERIVED_OUTPUT_ROLES` 含 `field-bg` ⇔ 有 `FIELD_SEPARATION_HOSTS` 条目，且条目等于 `FIELD_HOST_ROLES`），按实际输出（composer map 或生成区里出现的任何 `field-*` 角色必须登记在注册表，该前缀必须有宿主条目）。`tagChipInkRows` 带反例：透明 chip 量在悬停后的壳上，不透明 chip 量在自身底上，缺角色或非 hex 壳填充回报 missing；rgba() / var() / color-mix() / 具名色 / 垃圾值 / 透明的 tag-hover 都回报 missing，且 composer 对同样的输入抛错（修复轮 1）。`fieldSeparationRows` 带五组反例（修复轮 1），各自对一个分支的变异体变红：popup 宿主是 bg 不是 bg2；library 每个宿主各一条 F1 / F3；不分离的带框块只有相等式行与 F8b；无框且不分离的块 F1 失败、不落进带框豁免；声明了字段族却没有宿主条目的前缀 FAIL |
| render oracle family 14 `fieldHoverContrast`（阶段 4） | 值盒子静息与悬停时四边都已绘制（计算宽度 >0 且线型不为 none/hidden）且同色同宽同线型；`FIELD_UNSEPARATED_FRAMED` 以外的主题读填充步：静息填充对背后底色、悬停填充对静息填充、悬停填充对背后底色都 ≥ `FILL_SEPARATE_MIN`（spec F1–F3）；名单内的主题（options 的 terminal、rose-pine）读框步：框不同于填充、悬停时填充不动、悬停框对静息框 ≥ `FIELD_FRAME_HOVER_MIN`（1.30）且 ΔE2000 ≥ `FIELD_FRAME_HOVER_MIN_DE`（6）、画在填充上比静息框更强；类别按名单钉住，不按实测比值重分；群体含 `button.listbox-btn`，每主题每种控件至少实测到一个，否则 SETUP ERROR。读数前提是真指针的 `:hover` 落到元素上（静息读数则不在元素上）、焦点不在元素内（悬停规则排除聚焦触发，阶段 4 起写成 `:hover:not(:focus, :disabled)` / `:hover:not(:focus-visible, :disabled)`），并且读数期间指针没被挪走：有头 Chromium 会在宿主静止的系统指针处派发可信鼠标事件（WSLg 下是 XWayland 记住的光标位置，落在四个分片窗口里），把 CDP 悬停挪走——这是 round 2 verify 偶发 SETUP 的根因。前提由 `holdPointerState` 保证，family 14 与清单的 `hover` 态共用：每次尝试先失焦、必要时先移出元素再移入，移入后逐帧等 `:hover` 最多 500 ms（`HOVER_APPLY_MS`，先移出时等 `:hover` 离开也以此为限），读数与指针/焦点状态出自同一页面任务，且最后一次移动到读数之间不得有脚本没派发的可信指针事件；最多 4 次（同一模式已连续 3 个读数不成立时只试 1 次），仍不成立记为 SETUP 行（`focusDuringHover` / `pointerDisplaced` / `hoverNotApplied` / `hoverAtRest`，逐次标出原因并列出见证；行的种类按全部尝试取，焦点 > 未生效或静息仍悬停 > 指针被挪，`pointerDisplaced` 只在每次都被挪时出现，备注写明该原因占几次尝试），不算产品 FAIL、不计入实测数与覆盖行、不进 known-failures 账本，整次运行以 2 退出，此时 `--update-known-failures` 拒绝写账本；覆盖行另打印 `pointer holds` 计数（重试成功几次、其中几次因外来指针事件） |
| render oracle family 9 `radiusScale` 的值盒子律（阶段 4） | 值盒子四角都等于本表面的 `--*-radius-md`（按名字列出；具名例外：主题名弹层输入框、`.tags-input-wrap.ac-open`）；sweep 打印逐表面、逐种类的实测计数（`[radiusScale] value boxes measured (four corners == md): …`），`RADIUS_VALUE_BOX_REQUIRED` 列出的种类（options：文本 / 密码 / 数字 / textarea / 列表框按钮 / 侧栏搜索框〔阶段 4 Task 4〕；popup：六个盒子〔Task 6〕；library：搜索框 / select / textarea / `.vocab-group-unit` 壳〔Task 7〕）缺一个即 SETUP ERROR；融合壳只豁免后代，壳本身参与度量 |
| checklist `borderSidesEqVar` + ui-contract 值盒子扫描 | 值盒子静息、悬停、聚焦三态的四边分别等于 `--opt-field-border` / `-hover` / `-focus` 且都已绘制（4 个盒子 × 3 态 × 15 主题 = 180 行）。ui-contract 形状扫描：值盒子手写规则不许有底边属性、上下不同的多值边色、多值圆角或逐角圆角长手属性，也不许引用 `--opt-field-edge*`；列表框按钮与生成配方的圆角钉为 `var(--opt-radius-md)`。ui-contract 静态扫描手写区的值盒子颜色：只许 `--opt-field-*`，值盒子里的文字只许 `--opt-field-fg`（阶段 4 起原生 select 也不例外），抓「让任何一边不画」的写法、`transparent` / `none` 的背景与手写的 `--opt-field-*` 重定义，原生 select 只许填充；另钉住侧栏搜索框的两条消费规则与 `.key-wrap` 的悬停规则 |
| `tests/theme-ui-derive-tests.mjs` 的字段 pipeline walk（阶段 4） | 15 块的类别断言：pilot 声明框 ⇔ 框 ≠ 填充；无框块填充对宿主 ≥1.10 且框塌陷；framed 且静息未分离 ⇔ 悬停填充 = 静息填充，这类块悬停框 = `mix(frame, fg, .30)` 且过 F8（对静息框 ≥1.30、ΔE2000 ≥6、在填充上更强）与 F8b；已分离 framed 块悬停框 = `fillSeparate(frame, [frame], fg)`；其余块悬停填充对静息填充与每个宿主 ≥1.10 且对宿主不低于静息；箭头描边 = 该块占位符；`field-fg` 对占位符 ≥1.4、对两态填充 ≥4.5；fg 本已达标的块 `field-fg = fg` 且占位符不动；两个凹井主题必须走到「加深」分支；三类成员集合用相等式钉住；`FIELD_SEPARATION_HOSTS` 与 `FIELD_HOST_ROLES` 逐前缀相等；侧栏搜索框与窄屏页签选择器按 `--opt-bg`（`SIDEBAR_SEARCH_HOST`）读类别（F1 / F8b），「框承担」成员钉为 {terminal}（阶段 4 Task 4 + 修复轮 1） |
| ui-contract 退役名单（阶段 4） | `field-edge` / `field-edge-hover` 不在派生注册表、composer map（3 表面 × 14 主题）、pilot `ui.*`、三份表面 CSS 的任何声明里；`FIELD_EDGE_HOVER_FG_MIX` 不再导出。带正反例自检，注释不算命中 |
| ui-contract options 值盒子消费方（阶段 4 Task 4 + 修复轮 1） | 生成的 `.fg` 状态规则逐个点名五种值盒子，没有裸 `input` 的状态规则；值盒子悬停排除自己的聚焦触发与 `:disabled`（融合单元排除壳的 `:focus-within` 与输入框的 `:disabled`）；`.key-wrap` 聚焦框 (0,5,1) 严格高于任何能涂密钥输入框的悬停（不靠源序）；值盒子规则的 `url()` 里没有颜色字面量，原生 select 的箭头只能是 `var(--opt-field-chevron)`；强制色下八种值盒子都有 `forced-colors: active` 语境里的 `1px solid Highlight` 聚焦轮廓（`forced-colors: none` 不算），且在强制色下生效、能与焦点同时生效的压 outline 规则（聚焦规则，Task 7 修复轮 1 起也含悬停与无状态规则；含强制色语境内的，按 `!important` → 特异性 → 源序）都不反超它（与 popup / library 共用 `forcedOutlineReport`，options 按值盒子种类匹配）；主体按值盒子模型映射（带类型选择器、options.html 值盒子 id、无 `[type]` 的 input、无标签无类无 id 的主体）；侧栏搜索框与窄屏页签选择器静息 / 聚焦入族、没有悬停规则；眼睛悬停底 = `--opt-field-fg` 8%，15 块两态 ≥ `FILL_SEPARATE_MIN`（F10，最低 1.122）；弱墨色静态门的填充集合含 `field-bg(-hover|-focus)`；跳过强制色的扫描只认 `forced-colors: active`。每项都带正反例自检 |
| checklist 侧栏搜索框 + render family 13 / 9（阶段 4 Task 4） | `#options-search-input` 静息 `bgEqVar field-bg` + `borderSidesEqVar field-border`，聚焦 `bordered` + `field-bg-focus` + `field-border-focus`（2 行 × 15 主题）；family 13 的 options 填充集合加入 `field-bg` / `-hover` / `-focus`；family 9 的 options 必需种类加入 `input[type="search"]` |
| render oracle family 14 `fieldHoverContrast` 的 popup 腿 + checklist popup 行（阶段 4 Task 6） | popup 六个值盒子（手写名单 `VALUE_BOX_LEGS.popup`：url / title / description / tags 壳 / search / token，token 走登出腿）逐个用真指针读静息与悬停：两态填充与四边都等于各自的 `--pp-field-*` 且四边都已绘制，四角等于 `--pp-radius-md`；类别按 `FIELD_UNSEPARATED_FRAMED.popup`（`["terminal"]`）点名判：名单外的块悬停填充对静息 ≥ `FILL_SEPARATE_MIN`，名单内的块填充不动、改看框：≥ `FIELD_FRAME_HOVER_MIN`、ΔE2000 ≥ `FIELD_FRAME_HOVER_MIN_DE`、画在填充上更强（F8）；另有一行 `fieldHoverClass` 按页面 token 与 `FIELD_HOST_ROLES.pp` 实测类别，与名单不等即 FAIL。缺盒子、不可见或禁用都是 SETUP ERROR，覆盖行打印 `fieldHoverContrast popup: N value box(es)`。函数按表面参数化（`readValueBoxPaint` / `recordValueBoxes` / `recordValueBoxHover`），library 腿复用同一套函数（下下行）。checklist 另有 5 盒 × 3 态 15 行钉 token 身份（聚焦行加 `focusRecipe: "bordered"`）；所有 `focusWithin` 行的未聚焦基线改经 `holdPointerState` 的 rest 读数（壳有了悬停填充以后，宿主指针停在壳上会读到悬停态），不成立记 `focusBaselineRest` SETUP 行。family 9 的值盒子律在 popup 按 `valueBoxes` 条目认种类，`RADIUS_VALUE_BOX_REQUIRED.popup` 要求六个盒子都量到，sweep 为此新增 popup `form` 腿（去掉 `.unsupported-url`、显示搜索行） |
| ui-contract 的 popup 值盒子模型（阶段 4 Task 6） | 遍历导入的 `FIELD_TARGETS`（pp 与 lib 全部条目）：三态选择器平行、带类型、特异性逐盒严格递增（静息 < 悬停 < 聚焦）、悬停排除聚焦触发与 `:disabled`；popup.html 的每个文本录入控件恰被一个条目覆盖（盒子本身或壳的乘客），每个条目都命中元素；生成区逐条声明正确；手写区在值盒子 / 壳 / 乘客上不写任何颜色（乘客只许透明、无框、`field-fg`；运行期状态类如 `.ac-open` 也算命中），不许 `html[data-theme]` 颜色孪生、手写占位符；url() 里的颜色字面量走模块级 `valueBoxUrlColourOffenders`；形状走模块级 `valueBoxShapeOffenders`（仅豁免 `.tags-input-wrap.ac-open` 的两个下角归零）；光晕规则与生成的聚焦规则同选择器；强制色下六个盒子各有 1px Highlight 轮廓，且不被能与焦点同时生效的压 outline 规则反超（Task 7 修复轮 1 起含悬停与无状态规则，共用 `forcedOutlineReport`）；眼睛墨色静息 `field-placeholder`、悬停 `field-fg`，眼睛悬停底 15 块 × 2 态 ≥ `FILL_SEPARATE_MIN`（F10，最低 1.119）；`--pp-input-bd`、`--pp-fg-soft` 与 `:has()` 不得回流。§7.3 扫描的伙伴规则在整个文件里找 |
| render oracle family 14 的 library 腿 + checklist library 行（阶段 4 Task 7） | library 九个值盒子（`VALUE_BOX_LEGS.library`：三个搜索框、`#vocab-group-filter` / `#vocab-lookup-lang` / `.xp-dict-lang`、两处 `.vocab-group-unit` 壳、笔记框）走 popup 腿同一套函数，判定相同，类别名单 `FIELD_UNSEPARATED_FRAMED.library = ["terminal"]`。vocab 腿重新导航：单击行头打开详情、Ctrl+单击打开批量条、点「再次查询」生成 `.xp-dict-lang`（本 profile 未授权词典 origin，只渲染连接态，不发请求），并断言 `#vocab-group-input` 未禁用；notes 腿沿用 vocab 腿的页面，只切到笔记页签量 `#notes-filter`。vocab 腿另以键盘方式聚焦 `.xp-dict-lang`（`fieldFocusPaint`：填充 `field-bg-focus`、四边已绘制且为 `field-border-focus`、光环存在；达不到 `:focus-visible` 记 SETUP，运行级 `valueBoxFocusCoverage` 要求每主题一次）。颜色读数共用一个解析器：盒子涂的颜色解析得出但不是不透明色（透明笔记框、半透明框）记产品 FAIL；token 或涂色解析不了都是 SETUP。运行级 `valueBoxLegCoverage` 同样覆盖 library（每主题 9 个）。checklist 另有 8 盒的静息 / 悬停 / 聚焦 token 身份行（22 行新增、2 行补断言）；`.xp-dict-lang` 没有 checklist 行（只有 vocab 腿的「再次查询」夹具能生成它），它的静息、悬停、四角与上面的聚焦读数都在这条腿里实测，聚焦读数另由 `VALUE_BOX_FOCUS_REQUIRED.library` 钉住：删掉腿的 `focus` 键，运行级 `valueBoxFocusPin` 与 `valueBoxFocusCoverage` 都报 SETUP；family 13 的 library 填充集合加入 `field-bg` / `-hover` / `-focus`。**2026-10 更新（C58）**：两个原生 select 换成列表框按钮 `#vocab-group-filter-btn` / `#vocab-lookup-lang-btn`，`.xp-dict-lang` 与「再次查询」生成它的步骤删除，`VALUE_BOX_FOCUS_REQUIRED.library` 改为 `["#vocab-lookup-lang-btn"]`；盒子数以 runner 的 `VALUE_BOX_LEGS.library` 为准 |
| ui-contract 的 library 值盒子模型（阶段 4 Task 7） | 收割 library.html 的值盒子 id（跳过 `hidden` 状态载体）与 library 脚本里 `createElement` 造的运行时盒子，两份名单都钉住；值盒子模型认得这些 id、类与 `.vocab-group-unit` 壳。注册表：选择器都落到值盒子、带类型、没有 select 族也没有任何条目带 chevron（2026-10 重新设计后 library 没有原生 select，`--lib-field-chevron` 已停止发射，终审 #8；原为「只有 select 族带 `--lib-field-chevron`」）；结构覆盖用 library.html 加嫁接在 `#vocab-detail` 下的运行时盒子建树：六个文本录入控件恰被一个条目覆盖（盒子或壳的乘客），三个渲染出来的 select 恰是一个条目的静息盒子，每个条目都命中元素；生成区逐条声明正确；光晕挂在注册表聚焦选择器上；手写区在值盒子上不写颜色、`border` 简写或 chevron，也不重定义 `--lib-field-*`，步进格不重述墨色；形状走 `valueBoxShapeOffenders`（仅豁免壳内输入框左侧同心圆角）；url() 颜色字面量走 `valueBoxUrlColourOffenders`；分隔线静息 `field-border`、随壳悬停换 `field-border-hover`（壳悬停同一选择器，特异性更高）；强制色下 7 条光晕选择器（9 个盒子）都有 1px Highlight 轮廓，且不被能与焦点同时生效的压 outline 规则（聚焦、悬停、无状态）反超；壳条目（静息盒子不是表单控件）的悬停必须用 `:not(:has(> input:disabled))` 排除忙碌态，裸 `:disabled` 不算；注册表生成声明、光晕、强制色、F10 这四项与 popup / options 共用同一组模块级函数（`fieldTargetEmissionProblems` / `fieldRingMissing` / `forcedOutlineReport` / `chipOverFillAcrossBlocks`）；步进格 F10：悬停 8% / 按下 10% `field-fg` 叠在壳当时的填充上，15 块 × 4 态 ≥ `FILL_SEPARATE_MIN`（最低 1.119）。§7.3 扫描把同一选择器的生成声明并进来判定，三个命名空间都接受本命名空间的 `field-border-focus` 芯。每项带正反例自检 |

`fillSeparate` 本身**没有独立的门**：它的正确性由 `contrast-audit` 从下游反向约束
（填充错了，btn-fg / border / danger-quiet-fg 的配对必然红），加上恒等性质
（已达标主题字节不变）由 `diff-all --strict` 守着。值盒子的填充是例外：它对宿主的分离由
contrast-audit 的宿主分离段直接守（F1–F3）。

### 9.5 terminal 豁免

**只豁免颜色，不豁免几何。** 圆角与内距通过 token 阶梯自然生效（§9.2 律 1），不单独 `:not()`。

豁免走 pilot 的 `ui.<surface>.<mode>` 通道**逐角色**恢复边框：`btn-bd` / `input-bd`（popup）、
`btn-border` / `input-border`（options / library）。composer 把「pilot 声明了这个角色的边框」
本身当作豁免信号——**有框的控件不需要填充来承担可供性**——所以同一次声明也让该角色的填充
保持 pilot 原值。

值写 `var(--{ns}-border)` 而不是复制字面量：那个值是每表面 `borderToAA` 派生出来的，
字面量会在派生下次移动时变陈旧（本轮三个默认边正是这么坏的）。

验收（与铺开前逐块 diff）：三个表面的 terminal 块**只增不改**——原有 token 逐字节相同，
新增的每一个都解析成被删掉的手写规则原本画的那个值。

阶段 4 起，popup 的 `input-bd` 与 library 的 `input-border` 这一次声明，也是字段族的 framed 信号（options 的 `input-border` 早就是）。`deriveFieldRoles` 保留 pilot 填充，把框合成到填充上作为 `field-border`。填充与宿主不分离时（三个表面的 terminal，以及 options 的 rose-pine），悬停不换填充，改由框向 fg 混 `FRAMED_HOVER_FG_MIX`（.30）来承担（F8）；静息框对每个宿主 ≥1.5（F8b）。

---

## 10. 布局原语与关系律（消费侧词汇）

§1–§9 管的是**组件**（按钮、chip、字段、融合控件）的配方；本节管的是把组件摆进页面的**结构词汇**——分区、表单组、动作行、提示、折叠——以及它们之间的**间距关系**。2026-09-05 的设置页复盘证明：组件配方全绿，页面仍能长出 27 个各自带 margin 的按钮行包装类、5 种分区标题面、2 套折叠机制，因为没有任何东西在新元素落地时逼问「既有原语能不能用」。本节 + `ui-vocabulary.json` 注册表 + `scripts/ui-vocabulary-lint.mjs` 就是那道逼问。

### 10.1 注册表（`docs/theme-surface/ui-vocabulary.json`）

每个表面三张名单：`primitives`（可复用的结构原语，本节定义契约）、`regions`（页面骨架，合法唯一：header / pane / list-region…）、`components`（§1–§9 已治理的组件族 token）。名字像结构包装（`structuralPattern`：`-row/-actions/-bar/-toolbar/-card/-section/-panel/-list/…`，或 `exactStructural` 里的短名如 `fg`/`hint`/`row`）却不在这三张名单里的类，必须在 `scripts/ui-vocabulary-baseline.json`（遗留基线，只减不增）里，否则 BLOCK。基线 2026-09-05 起算：popup 24 / options 32 / library 28 / md-preview 53 / shared 4 个结构性遗留 token，另 233 个非结构性 token 作观察项（新增只 WARN）。

### 10.2 各表面原语与契约

共享确认弹层按问题、可选对象与后果、操作组纵向排列；`.confirm-content` 承载说明，`.confirm-subject` 用纯文本显示真实对象，`.confirm-actions` 承载操作，三者都是 `showConfirmPopover` 的内部原语。普通正文用前景色，仅危险执行钮用 solid danger；`tone: "action"` 由生成配方换成普通按钮颜色，适用于恢复隐藏分组等非破坏性决定。内距与说明到操作间距均为 12px，复杂决策内距 16px；options/library 字号及按钮高度沿用密度 token，popup/reader 使用 26px 控件阶梯。

双操作末行靠右，DOM 与视觉顺序均为取消、执行；三选决策按取消、替代选项、执行纵向等宽排列，长按钮文字可换行。默认焦点保持取消，正向 Tab 可到其余选项。弹层高度不超过视口减 8px，长说明在 `.confirm-content` 内滚动，操作始终可见；仅溢出说明获得键盘焦点，内部滚动不关闭弹层，外部滚动仍关闭。保持 Escape、外部点击及恢复焦点行为，不引入遮罩或额外图标。

阅读器 Ask 清空保持就地确认，复用 `.confirm-actions` 的独立末行与取消在前顺序；归档删除将短问题与同步后果分开，正文不用危险色，危险执行钮与阅读器确认弹层一致。

| 表面 | 原语 | 契约（拥有的几何） |
|---|---|---|
| library / md-preview | `.xp-dict-ai` / `.xp-dict-ai-controls` / `.xp-dict-ai-content` / `.xp-dict-ai-details` | 查词单列堆叠（2026-10-26 裁决，批 3.1 落地）：词头 → 词典结果（每个来源一个 `.xp-dict-local-title` 小标题，在线结果与 CC-CEDICT 也有）→ `.xp-dict-ai`（AI 词条：`.xp-dict-ai-title` 来源小标题、`.xp-dict-ai-controls` 一行动作、状态与进度、`.xp-dict-ai-content`）→ 学习块（用法要点、原文用例 `.xp-dict-examples`、词源，固定顺序，各有 `.xp-dict-learning-title`）→ 全卡一次的 `.xp-dict-ai-provenance`（模型 · 日期 · 解释语言）。元数据每卡一次（3b.3）：来源名只在来源小标题，来源页脚 `.xp-dict-src` 只留许可（与声明的署名）并链接来源页、无「来源：」标签，AI 词条无页脚；用法要点的学习偏好行不重复解释语言。不设「词典 \| AI」分段或显隐切换；查词头部只放查询工具与侧栏返回钮，AI 动作不进头部。动作行是 `.row`（gap sp-2），按钮一律图标 + 文字：生成 wandSparkles + 文字 + 仅模型名；`dictDefaultView=dictionary` 时已保存词条收成一行免费的 `.xp-dict-ai-reveal`（chevronDown，`aria-expanded`），点开后不再收起；未配置时 gear + 文字。焦点在动作消失后落到 `.xp-dict-ai-title`（`tabindex=-1`，仅程序聚焦）。reader 26px、library 控件阶，隐藏一律 display:none。详情使用右侧细 chevron、整行 hover/focus，保持原生 details 键盘语义；无面板底色、边框、分隔线或阴影，分区只靠小标题与留白。查词折叠仅指针主动开闭启用 `.dict-motion`：library 内容高度 200ms，reader 一次布局后内容淡入/淡出 180ms（避免浮层高度逐帧重新定位），箭头 120ms；键盘、减少动态效果与程序恢复即时。正文过渡需支持 `interactivity: inert`，确保收起期间内容不可聚焦；不支持时回退原生即时折叠。生成中的取消在 AI 区块内的就地进度行（见 `.xp-dict-usage-feedback`，批 2.6）。 |
| library / md-preview | `.listbox-option-text` / `.listbox-option-meta`、`.xp-dict-choice-text` / `.xp-dict-choice-source` | 保存释义菜单专用预览：正文最多 4 行，来源独占次级文字一行；完整文本保留为可访问名称及 title，保存数据不截断。library `data-listbox-layout="meaning"` 才启用多行，浮层最大 640px 并受视口约束；reader 选择列表与查词卡的内容框同宽。闭合字段单行省略，普通设置/语言菜单不受影响。 |
| library / md-preview | `.listbox-help` / `.xp-dict-choice-help` | 释义菜单展开顶部的状态说明，次级字号与颜色、sp-2 内距；不新增常态行或焦点。普通 prose 通过 `aria-describedby` 关联控件，绝不作为 option。library `data-listbox-help` 动态更新说明，帮助固定在独立选项滚动区上方，极短窗最多占可用高度一半；reader 帮助位于选择列表顶部、listbox 之外。方向键仅定位真实选项。 |
| md-preview | `.xp-dict-save-meaning` / `.xp-dict-save-preview` / `.xp-dict-save-change` / `.xp-dict-save-menu` | 吸底保存条（查词重设计 3.2）：页脚首项 `role=group`，`.xp-dict-save-preview` 用一行纯文本（12px/18px，单行省略，无可选释义时次级色提示）写明保存会写入的释义，只有一条可存时也显示；有其他可选项时跟一个 `.xp-dict-connect` 族文字钮「更换」（26px 阶，`aria-haspopup=listbox`、`aria-expanded`，`aria-describedby` 指向预览）。点击才打开 `.xp-dict-save-menu`（`.pop-panel` 外观、`popover=auto`，fixed 定位于按钮上方、空间不足翻到下方，上下距视口 16px；左右边对齐查词卡的内容框——气泡的内边、侧栏的正文栏——不越出卡片，最高 320px 内滚动；渲染审计 `dictSaveMenuBox` 卡住）；顶部 `.xp-dict-choice-help`，其下 `.xp-dict-save-options`（`role=listbox`）逐条 `.xp-dict-save-option`（`role=option`、`aria-selected`，sp-1 sp-2 内距，行间 sp-1）。预览与选项只写释义（选项另有来源行），词头已在卡片标题里；只有所存词形与标题词不同（链接到的原形、CC-CEDICT 较短的词头）时才在释义前加「词形 · 」。键盘：方向键 / Home / End 移动，Enter / 空格选择，Esc 关闭；选择与 Esc 都把焦点还给「更换」。无 hover 触发的浮层；默认值规则见 rules/dict.md「保存释义的默认选择」。 |
| library / md-preview | `.xp-dict-learning-item` | 单条结构化学习内容，顺序为题目、对应释义（若有）、解释、原文/原创例句、译文、来源（仅有来源的条目）；无来源条目的「AI 编写例句／AI 生成」每条结果只说一次，是结果 `details` 里紧跟 `.xp-dict-supplement-text` 的一行 `.xp-dict-src`（3b.3），不逐条重复；只用留白分组，不画卡片底色、边框或阴影。library 正文 72ch；两表面项间 sp-2、项内各行（解释、例句）上距 sp-1（批 3.5 的三级间距）。长词与来源允许换行，原文与解释分别标记语言。补充生成及词条/补充更新文字按钮保留各表面控件最小高度，长文案和放大字号可在可用宽度内换行增高；纯图标操作仍不换行。 |
| library / md-preview | `.xp-dict-full-text` | 词包原文使用既有 `.xp-dict-ai-details` 折叠原语，保留换行并允许长词断行；与短释义、例句及词源分开呈现。有可靠短释义时原文默认折叠，仅有原文时默认展开；此原语同时供普通词典使用。 |
| library / md-preview | `.xp-dict-supplement-profile` | 学习偏好只显示实际配置，内联链接直达设置 `#vocab-learning`；不写解释语言（它只在全卡元数据行出现，3b.3）。沿用各表面的正文/次级字号和间距，不增卡片。补充的话题输入及其标签与折叠容器已随场景类别删除（2026-10-26 裁决，1B.5 施工）；类别下拉框随固定按钮组删除（1B.8），偏好行留在用法要点块内、两个用法按钮之后。 |
| md-preview | `.xp-dict-query-tools` | 语言与朗读同排、gap sp-2，随可用宽度收缩；语言闭合面 selectedcontent 单行省略，展开选项完整换行。查询工具里没有 AI 动作（单列化后它们在 `.xp-dict-ai` 区块内）。气泡默认宽 480px（查词、解释、翻译共用），视口两侧留 16px。要保存的释义在吸底保存条里预览（见 `.xp-dict-save-meaning`）。 |
| md-preview | `.xp-resize-hit` | 选区气泡绝对定位命中层（查词、解释、翻译共用同一会话尺寸），inset:0、不占布局，本层 pointer-events:none、八向子握柄独立命中。边缘厚 8px，标题栏 `.xp-window-actions` 放 26px `.xp-resize-grip`（采用 Lucide moveDiagonal，页脚不预留空白）。实际拖动后固定位置，单次阅读器会话跨动作保留尺寸；范围 320×240 至 720×800 CSS px，可见视口不足时缩至视口减 32px。拖动用 Pointer Capture 与 rAF，不加过渡。握柄支持方向键 / Shift 大步调节；点击打开既有 pop-panel + row 调节菜单，提供增减、当前尺寸和恢复默认。 |
| library | `.vocab-ref-foot` / `.vocab-save-controls` | 吸底保存条（查词重设计 3.2）：`.vocab-ref-foot` 粘在详情滚动区的可见下沿（sticky，`bottom: calc(-1 * var(--lib-sp-9))` 抵掉详情区 96px 下内距——sticky 停在滚动容器的内距边上，`bottom: 0` 会让它悬在可见下沿上方 96px、其下仍有内容滚过；滚到底时它照常在流内、位于那段内距之上；页面自身的 `--lib-bg` 底，无边线与阴影；这层底色只为吸底时遮住其下滚过的内容，与页面同色、不构成色块，因此不属平铺画布规则所禁的分区底色，上距 sp-1 加 sp-2 块内距），首项 `.vocab-save-controls` 两栏网格（gap sp-2）：`.vocab-save-definition` 列表框（`data-listbox="float"`、`data-listbox-layout="meaning"`，闭合面单行预览要保存的释义，点击才打开选择列表，只有一条可存时也显示；未选时闭合面显示的「要保存的释义」是 `<option hidden>`，listbox.js 把它画成 `li.listbox-opt[hidden]`，不进列表、不可激活或选中——列表不提供「不选」项）+ `.vocab-lookup-save`（bookmarkPlus + 文字；已存生词在用户明确选义之前，禁用的按钮文字即为「更新已保存的生词」，与列表顶部的已存说明一致；资料库里「已在生词本」的状态提示 `.vocab-lookup-saved` 保留 bookMarked，Q26=A）；`.save-status` 独占下一行，空时不占位（`:empty` 移出文档流并裁成 1px，不用 `display:none`：它是 polite live 区，空时仍留在无障碍树里，首条文字才会被读出，任务 3d）。保存条宽度 ≤440px（`@container dict-save`）时保存按钮仍带文字（只有次要的重新查询 `.vocab-ref-relookup` 是纯图标，两个同样的图标方块并排会读成一样）：`.vocab-save-controls` 改为可折行的 flex，列表框在保存按钮旁至少留 160px，放不下时保存按钮移到列表框下一行，过长的文字在按钮内折行：折行时按钮改用正文行高 `--lib-lh-body`，块内距 `(control-h − 2 − lh-body) / 2` 让单行仍正好是控件高，每多一行只加一个正文行高（原先沿用控件阶的 30px 行高，德语两行撑到 62px）；折行时图标对齐首行而不是居中于两行之间（按钮 `align-items: flex-start`，图标盒高一个正文行高，单行不变，任务 3d）。键盘焦点不落在保存条下（WCAG 2.4.11）：library-vocab.js 用一个 ResizeObserver 把当前保存条的实时高度写进 `#vocab-detail-pane` 的 `--vocab-ref-foot-h`，详情区 `scroll-padding-bottom` = 该高度 + sp-2（保存按钮换到第二行或出现保存状态时随之变高；条被替换时清除）。窄于 860px 的单栏模式下，「返回列表」条的页面底色带（`.vocab-detail-pane::before`）同理粘在滚动区可见上沿：`top: calc(-1 * var(--lib-sp-2))` 抵掉详情区 sp-2 上内距，带高相应加 sp-2，仍止于按钮下 sp-2，`scroll-padding-top` 随之加 sp-2；笔记详情的「返回列表」同样有这条底色带（`body.lib-narrow-notes .notes-detail-pane::before`，与 `.notes-sheet` 同占网格 1/1，任务 3c；审计 `notesBackBarTop360`）；打印时两条底色带随返回按钮一起去掉（`@media print` 的 `#vocab-detail-pane::before, #notes-detail-pane::before { content: none }`）。渲染审计（360 / 1280 两档 viewport 轴：dict-save-bar、dict-entry-result、dict-entry-usage-result、dict-entry-paid-negative）在页内命中测试：`dictSaveBarFlush<W>` 吸住的保存条下沿 = 滚动区可见下沿（±1px），其下不露任何滚动内容；`dictBackBarTop<W>`（仅单栏的 360）返回按钮上方与两侧不露滚动内容；`dictSaveBarFocus<W>` 从顶部逐个聚焦查词里的控件，被保存条盖住的部分不超过 1px；`dictSaveText<W>` 保存按钮的文字实际渲染、比纯图标的重新查询宽、高度不超过控件高加每个折行一个正文行高、图标中线落在文字首行中线 ±1px 内，且条内至多一个纯图标按钮（dict-save-bar 按 en / de / fr 逐语种量）；`dictSaveMenuChoices` 展开列表的每行都是释义，且不以词头（自由查词的标题或已存生词的词形）加「 · 」开头。自由查词的词头行固定单排，词头可省略；保存词条模式复用查询栏，不重复词头。AI 动作不进查询栏（原 `.vocab-lookup-actions` 图标组已随单列化退役）。 |
| library / md-preview | `.xp-dict-local-title` / `.xp-dict-ai-title` / `.xp-dict-learning-title` | 查词单列里的块小标题：每个词典来源（含在线结果与 CC-CEDICT）、AI 词条（`.xp-dict-local-title.xp-dict-ai-title`）与每个学习块（用法要点、原文用例、词源）各一个，同一字面：13px/18px、次级色，reader 600、library 700；标题之下 sp-2。小标题就是分区，不配底色、边框、分隔线或卡片（平铺画布）。块内按钮可以省去块名（如记住的未找到只写「上次未找到 · 再试」），但无障碍名必须带块名。 |
| library / md-preview | `.xp-dict-example-pair` / `.xp-dict-packs` / `.xp-dict-legacy` | 例句与译句成组，组与释义间距 sp-1，译句紧贴原句、不另加间距；来源按包、本地旧包、在线排序，非首个非空来源以短虚点线和留白分隔。reader 线色为 fg-muted 70% 与 border 的暖灰混色，浅深两色均须在 surface 上达到 3:1；library 使用主题生成的 lib-border。library 正文 15/25px、例句 14/22px、译句 13/21px；释义与折叠容器沿操作条占满可用宽度，仅内部正文段落/释义列表限 72ch；reader 正文随阅读字号缩放，行高 1.55，例句与译句同为正文的 .88（次级色区分）。**查词字号与间距（批 3.5，ui-contract 钉住）**：reader 查词规则字号为四档加一个元数据档——正文 em（1em 继承、次级 .88em：例句、译句、音标、词形、相关词、义项标签），界面文字 px（块标题 13、标签与控件 12、元数据 11：块内来源行、全卡元数据行、音标标签）；library 手写区沿用自身 px 档（正文 15、次级 14、标签与标题 13、元数据 12，控件字面读密度 token）。纵向间距两表面同为三级：sp-1 项内（释义下的例句、义项内各行）、sp-2 同级之间与小标题之下（义项、学习条目）、sp-4 块之间（词条、来源分隔、AI 区块、学习块、全卡元数据）。各来源小标题、AI 词条小标题与学习块小标题同一字面（13px/18px、次级色，reader 600、library 700，下距 sp-2；见上一行 `.xp-dict-learning-title`）。 |
| md-preview | `.xp-dict-origin` | 派生词查询的原选词来源与返回操作，flex-wrap、gap sp-2、下距 sp-2，原选词可断长词。查询标题显示当前词头，解释 / 翻译仍使用原始选区；返回保留原选区 |
| options | `.fg` | 表单组；`margin-bottom: var(--opt-rhythm)`（12px）= 组间节律的唯一主人 |
| options | `.theme-preset-groups` | 共享 `max-content` 标签列与按钮列；分组沿用 subgrid，按钮复用 `.fg-actions` 独立换行；列间 sp-6、组间 sp-5，≤600px 改标签在上并以 sp-6 分组 |
| md-preview | `.exp-scope.row` | 导出内容选择沿用 26px action-btn 与 sp-2 按钮间距；短文案同排、长文案按钮独立换行；摘要和附问答开关由相邻关系以 sp-2 分隔 |
| md-preview | `#reader-bookmark-section` / `#reader-bookmark-footer` / `#reader-bookmark-editor.pop-panel` | 保存区复用 rail-section/row/msg-bar；文末操作随正文宽度、上距 sp-5；编辑器沿用 pop-panel、宽 ≤420px 且距视口两侧 sp-4、字段与操作按钮 26px、组间 sp-3，窄窗在浮层内滚动 |
| options | `.fg-actions` | 按钮/状态行：flex + gap sp-4；作 `.fg` 末子元素时 `margin-top: --opt-label-gap`（8/4），作 `.fg` 的兄弟或 `.pf` 子元素时 `sp-6`；Send-to 卡片测试行 `sp-6` |
| options | `.hint` / `.hint-warn` | 辅助文字 `--opt-text-helper`/`--opt-lh-helper`（12/18）；`.fg > .hint` 距控件 sp-1；组外 `margin: sp-1 0 rhythm`。`.hint-warn` 的三角是 Lucide triangle-alert 遮罩（12px、线宽 2、`--opt-warn` 着色），所有宽度都用悬挂缩进：图标在列左缘（`left: 0`），文字缩进一档 `padding-left: sp-6`（图标 12 + sp-1），折行与图标后的文字对齐，不回到图标下方；不再把图标挂进面板左侧留白（≥600px 时离卡片边框只剩约 3px），也不许按宽度改写这一缩进（第六轮 TH-12 及其 10-30 跟进） |
| options | `.section-title` | h2，`--opt-text-section`/`--opt-lh-section`，600，`margin: 0 0 --opt-sp-5` |
| options | `details.disclosure` + `.disclosure-body` | 唯一折叠原语；标题 = section-title 面 + 右侧 chevron；成员自带上边线，堆叠对称 12px；正文齐平，`> :last-child` 去下 margin；summary 字号/行高同 `.section-title`；`.disclosure-subsection` 用正文字号/行高、600 字重，供「发送目标」内的目标标题，与 400 字重的字段标签组成第三层，沿用同一折叠机制 |
| options | `.context-help-host` (+ `-section` / `-action-row`) | 上下文帮助宿主 grid；24px 帮助按钮**不参与行高**（零高 margin box）；纯文字角色 baseline 锚定、带控件角色 center 锚定（§2.5） |
| options | `.pf` | 服务商字段组（无框，2026-10-15 用户裁决去掉卡片）：不画底色、边框、圆角，无内距，字段与面板同栏；`margin-top sp-6`；`> h3` 仅供读屏与设置搜索（`.sr-only`，可见名称即上方服务商下拉框） |
| options | `.switch` (+ `.switch-text` / `.switch-track`) | 持久化布尔设置的开关行：`label.switch > input + .switch-text + .switch-track`（可选第三个子元素 `details.context-help`，夹在 `.switch-text` 与 `.switch-track` 之间——带帮助的开关行用它，Ruling 36）；flex、flex-start（轨道 `margin-left:auto` 到行尾）、gap sp-3；轨道 28×16 无边框 / 滑块 12 内缩 2 / input 命中高 24；§6.1 几何、§6.4 例外契约（原生 input 首位可聚焦、焦点环在轨道、forced-colors 回退、无 aria-checked、details-in-label 合法性附注） |
| md-preview | `.rail-sec-toolbar` | 高亮常驻标题行：grid、操作格 gap sp-2、两个 24px 操作格与末端折叠箭头；标题与总计数相邻，折叠仅隐藏内容；复制和笔记本按钮是折叠按钮的独立同级控件 |
| options | `.listbox` (+ `.listbox-btn` / `.listbox-value` / `.listbox-sizer` / `.listbox-pop` / `.listbox-list` / `.listbox-opt`) | 唯一自绘 select（§6.4 例外 2）：`select[data-listbox][hidden]` 之后的 `div.listbox`；宽度沿用 select 例外（`width: max-content; min-width: 240px; max-width: 100%`），max-content 取最长选项（`.listbox-sizer` 零高网格行），按钮占满 `.listbox`、高 `--opt-control-h`（32/28）；弹层外壳 `.listbox-pop` absolute、`top: 100% + sp-1`（`data-flip=up` 时贴上方）、`z-index: --opt-z-popover`、圆角 lg、边框阴影、`overflow: hidden`；滚动层 `.listbox-list` `max-height: min(320px, 100dvh − 32px)`、`overflow: auto`、内距 sp-2；选项高 `--opt-control-h`、内距 `0 sp-4`、圆角 sm；跟随输入框的关系规则 `.fg > .listbox + input { margin-top: sp-3 }` 接替 `.fg > select + input` |
| options | `.pick` (+ `.pick-text` / `.pick-mark` / `.pick-box`) | 单选组勾选行（§6.4 例外 3，stage3b Task 1）：`label.pick > input[type=radio\|checkbox] + .pick-text (+ 可选行内控件) + .pick-mark`；行几何与 `.switch` 相同（`--opt-row-min-h` 44/36、`--opt-row-pad-y`、`.pref-row` 分隔线，`.pref-group-radio` 不再单独变体）；flex、gap sp-5（12px）、mark `margin-left:auto` 到行尾；mark 20×20，圆形（radio）/ `.pick-box` 修饰符方形、圆角 `--opt-radius-box`（固定 4px）；选中 `background/border-color: --opt-accent`，单选画 8px 圆点、勾选框的勾线 `::after` CSS 边框转 45° 画 L 形、半选画横杠（不用字面字符）；禁用 = `--opt-border-section` 描边、透明底、`--opt-fg-hint` 勾/点（§6.4 决策表）；焦点环画在 mark（与 `.switch-track` 逐条相同）、forced-colors 回退原生控件、无 `aria-checked`；行内非 radio/checkbox 控件（popup-width 自定义数字框）`position:relative;z-index:1` 盖过隐藏 input 的 `inset:0`；`.context-help-host[data-help-role="choice"]` 宿主（details 仍是 label 兄弟）有专属覆盖（fix round 1）：label 仍 `position:static`（宿主自身 `position:relative` 兜底定位上下文）；隐藏 input 与 mark 都钉在一个自定义属性 `--pick-row1-h` 上（= `--opt-row-min-h`；R9 退役前首行曾取 `calc(--opt-row-min-h - --opt-row-pad-y)`）——input `bottom:auto;height:var(--pick-row1-h)`（forced-colors 下不生效，交回原生控件的 `auto`）、mark `top:0` + `translateY(calc((--pick-row1-h - 20px)/2))`，二者都从宿主的 `top:0`（= row 1 顶边，答案展开也不变）起算，而不是 `inset:0`/`50%`：`.context-help::details-content` 展开时占 `grid-row:2`、把宿主整体撑高，若 input/mark 仍随宿主总高伸缩，命中区会吞掉展开的答案文本、mark 也会往宿主新的纵向中点漂移，详见 §6.4 例外 3 附注；在 `.fg-actions` 行内（tag-gov 全选，fix round 1）：行高由按钮阶决定（不设 `min-height: 0`）；`.fg-actions > label.pick` 以 (0,2,1) 覆盖同容器内 `.fg label`（0,1,1）的 6px gap，保留配方原生的 12px 文案→mark 间距（`gap: --opt-sp-5`）；`margin-right: --opt-sp-6`（16px）把 mark 与行内下一个子元素（"已选 N 个"）再拉开一段，叠加在行自身 8px flex gap 之上；`min-height: 24px` 补足命中区地板，仍低于本行由按钮撑出的 28px，行高不变；文字取行标签的 `--opt-text-body` / `--opt-lh-body`（第六轮 CC-10，此前落到 13px/normal 的正文默认值） |
| options | `.pick-desc` | 单选选项的常驻辅助行（第六轮 U7，2026-10-30）：`.pick-text > span[data-i18n]（选项名）+ span.pick-desc`，`display:block`、`--opt-text-helper` / `--opt-lh-helper`（12/18）、`--opt-fg-hint`，不带 margin（两行行高即间距）；只写「这个选项和兄弟选项有什么不同」，一句；选项名去掉括号说明；`input` 用 `aria-labelledby` 指向选项名、`aria-describedby` 指向本行，免得可访问名称带上说明；行随内容变高，mark 仍按行居中（与两行文案旁的 `.switch-track` 同）；禁用态沿用 `.pick > input:disabled ~ .pick-text` 的 `--opt-fg-hint`；设置搜索把它当说明收录、显示在选项名下（`pbpBuildSettingsSearchIndex`）。开关和单选以外的控件不用它（开关的说明进 `?`） |
| options | `section.settings-section` | 分区容器；相邻分区 `margin-top: --opt-section-gap`（32 / 紧凑 24）；嵌套在分区里的小节（数据页 Chrome Sync / Google Drive）之间改用 `--opt-subsection-gap`（24 / 紧凑 16，第六轮 SP-03），比顶层低一档；`> h2.section-title` 字号 `--opt-text-section`，`margin: 0 0 --opt-sp-5`（12） |
| options | `.pref-group` | 偏好行列表。**节律 A2**（第六轮 SP-01 / 裁决 U3，2026-10-30）：行保持满高满内边距，组的外边距把行内边距还回去，于是单元之间按**文字到文字**计：作分区或折叠块正文（`.disclosure-body`）的直接子元素时 `margin-top: -pad`、`margin-bottom: sp-6 - pad`（文字间 16），节末（按可见元素算，`:nth-last-child(1 of :not([hidden], .hidden))`）`margin-bottom: -pad`（与下一节 32 相减后文字间仍 32）；标题后的首行文字距标题 12；两个组背靠背时取 `margin-top: section-gap - 2×pad`（两档都是 8，与前组 `sp-6 - pad` 折叠，不为负、盒子不重叠），文字间取节间距 32 / 紧凑 24：两组之间没有小标题也没有分隔线，只能靠间距读出分组边界，2×行内边距（24 / 16）与组内两行的文字间 25 / 17 持平（第六轮 CC-11，A2 时退化，2026-10-30 恢复）；组以说明而非行结尾时（外观页「需要预设」）该说明补 `padding-bottom: pad`；`.fg` 里的组（批量保存的 AI 组、单选组）作末子元素时 `margin-bottom: -pad`，跟在组小标题后时 `margin-top` 取 `sp-5 - pad`（块流里再减 `--opt-label-gap`），小标题→首行文字 12（SP-02），上一单元→组小标题文字 20（见 `.bl.subhead`）；`[data-ai-unavailable]` 警示块 `margin-top: sp-1 - sp-6`，贴在上方开关文字下 2（SP-08，仍是分区直接子元素）；相邻 `.pref-row` 之间 1px `--opt-border-section` 分隔线；`.pref-group-radio`（单选专用分组标记类）自 stage3b Task 1 起不再携带独立几何（旧"无线 40/36 行"变体与混合组 8px 圆点间距覆盖均已删除）——组内单选行与开关行同走 `.pref-row > label.pick`/`label.switch` 的同一套行几何，该类只剩选择器/测试识别用途 |
| options | `.pref-row` | 一行 = `label`（flex、align center、gap sp-5、`min-height --opt-row-min-h`、`padding --opt-row-pad-y 0`、正文字号）；`.pref-row-sub` 左缩进 sp-7；**每一行都在 44 / 36 地板上**，含紧跟分区标题的首行：R9（2026-09-23，首行去上内边距、min-height 减一个 pad）已由节律 A2 退役，标题→首行文字 12 改由 `.pref-group` 的负上外边距给出（见上一行）；`.pick` choice-host 的 `--pick-row1-h` 因此恒等于 `--opt-row-min-h`，`--pick-mark-y` 回落到按整行居中 |
| options | `.pref-row.context-help-host[data-help-role="choice"]` | 帮助宿主落在 `.pref-row` 内的开关/单选行：两条限定覆盖：`column-gap: --opt-sp-3` + `row-gap: 0`；几何其余全部来自 `.pref-row > label`（`row-gap` 必须显式清零，写成 `gap` shorthand 会在闭合、空的 `::details-content` 折叠行上长出一条幽灵行）。契约：闭合态行高与同层级 plain `.pref-row` 相等（含"紧跟标题的首行"矮一档的场合，±1px 容差）；展开态答案占满行宽，文案→答案间距固定 6px（`--opt-sp-3`，两个密度档同值，不随 pref-row 自身 12/8px 的行内间距变化）。 |
| options | `.fg.entry-block` | 录入块：`label.bl`（正文字号、`--opt-fg` 色、`margin-bottom --opt-label-gap`）+ 控件占满内容列（`max-width: none`），唯 select 例外（枚举类控件按内容定宽：`width: max-content; min-width: 240px; max-width: 100%`，阶段 2 的列表框按钮同此）+ 可选 `p.hint`；带帮助时 label 归 grid 宿主、`details:not([open]) + *` 承担 label-gap，展开态由全局 `[open] + *` 固定 8。Send-to 卡片字段（options.js `renderExportTargets`）即录入块，无 `.et-field` 修饰、无宽度分档 |
| options | `.entry-block-sub` | 从属录入块，左缩进 sp-7，与 `.pref-row-sub` 同值。**缩进只表示依赖**（2026-10-15）：缩进的行或块只在 `data-parent` 指向的开关打开时起作用，`syncSubRows`（options.js）在开关关闭时禁用其控件并打 `[data-off]`（label 用 `--opt-fg-hint`，控件 opacity .45）；含控件的从属块必须写 `data-parent`（ui-contract 守）。唯一例外 `#opt-sync-api-keys` 行，禁用态由同步逻辑自管，原因写在 `#opt-sync-api-keys-requires` |
| options | `.bl.subhead` | 分组小标题：命名一组控件（单选组、预设 chip 组、Chrome Sync / Google Drive 块）而非标注单个控件的 `.bl`。字阶 `--opt-text-subhead`（13/18，紧凑 12/16）+ 600，介于分区标题（16/600）与设置行（14/400）之间；**分组只靠字阶区分，不缩进**。间距（第六轮 SP-02 及 10-30 跟进）：跟在另一个单元后面开新组时，上一单元文字 → 小标题文字 = 20（单元间 16 + 小标题自带 `padding-top: sp-2`；用内边距而不是外边距，外边距会与上一单元被修剪的 margin-bottom 合并，两种密度都是 20），小标题 → 首项文字 = 12，上大于下，小标题归属下面的组；紧跟分区标题或是 `.disclosure-body` 首个子元素的小标题不加内边距，保持标题 → 首行 12。生词页 Anki / 欧路 / 导出为文件原来单独的 `sp-4`（24）并入这一条 |
| options | `.fg.edit-area` | 编辑区：`label.bl` + textarea 占满（min-height 96、13px/20px、内距 sp-4 × control-pad-x） |
| options | 控件外观 | 值盒子（阶段 4）：底 `--opt-field-bg`，四边 `--opt-field-border`（塌陷进填充；framed 主题为 pilot 框），四角 md，不画底边；hover 填充朝远离宿主的方向走一档（凹井加深），四边换 `--opt-field-border-hover`（未与宿主分离的 framed 主题 terminal、rose-pine 填充不变，由框承担，见 §6.2）；键入文字 `--opt-field-fg`（与占位符 ≥1.4:1）；focus 四边 `--opt-field-border-focus` 加光晕；原生 select 回退与窄屏选择器同形（§6.1、§6.2、§9.1 律 9） |
| popup | `.row` / `.label` / `.field` | 表单行壳（flex，padding sp-2 sp-5，gap sp-4）/ 52px 标签槽，行高跟随首行控件阶（字段 26px；预设、推荐、AI 20px），多行标签保持首行对齐 / 控件槽（flex:1，min-width:0） |
| popup | `.suggest-area` | chip 流容器 |
| popup | `.divider` | 表单与快捷区之间的分隔 |
| popup | `.actions` | 按钮行（flex wrap，align center，gap sp-4）：标签操作行、批量授权操作行、离线队列条目操作；margin 由父级关系规则拥有（`.batch-permission > .actions`、`.offline-queue-item > .actions`）。`.fc-actions` 仍是共享反馈卡的组件；`.quick-row`（space-between）与 `.submit-bar`（带内距的条）是另外两种形状 |
| popup | `.qbtn-split` / `#jina-md-history-pop`（+ `.pp-rh-head` / `.pp-rh-list` / `.pp-rh-item`） | 快捷行阅读器融合分裂钮：占 `.quick-row` 等分轨（`flex: 1 1 0; min-width: max-content`），主钮 `.qbtn-primary` 与右侧 26×26 `.qbtn-caret` 以 `-1px` 共边融合，悬停/聚焦升 `z-index: 1` 保完整焦点框（有 DeepSeek Key 时其右侧并列紧凑 26×26 `#ocr-import-btn`）；弹层 `#jina-md-history-pop`（native auto popover，纯历史列表，按 `currentCSSZoom` 与 `documentElement.clientWidth` 定位避开滚动条与底部按钮）内距 sp-5、块间 sp-4、行间 sp-2、单行 `.pp-rh-item` 整行统一承载圆角胶囊与 hover 高亮（内嵌双行点击项 `.pp-rh-open` 与右端 24px 无框删除钮 `.pp-rh-remove`，gap sp-4、右内距 sp-2） |
| md-preview | `#rail-history-pop.pop-panel` / `.empty-state.es-history`（+ `.rh-list` / `.rh-item` / `.rh-match`） | 最近预览浮层与失效空态救援：浮层复用 `.pop-panel` 与 `.panel-head`（纯历史列表，OCR 导入独立居 `.rail-ident` 顶栏 `#rail-ocr-btn` 与侧栏 `#btn-import-ocr`），列表纵排 gap sp-1、单行 `.rh-item` 整行统一承载圆角胶囊、当前项（`[data-current="1"]`）与 hover 高亮（内嵌双行点击项 `.rh-open` 与右端 24px 无框删除钮 `.rh-remove`，gap sp-2、右内距 sp-1）；失效空态居中 `max-width: 520px`、块间 sp-3，命中 `?k=` 记录置顶 `.rh-match` 卡片供一键重开 |
| library | `.notes-toolbar` | 列表头第 1 行：只放搜索框（生词）/ 筛选框（笔记），md 32 / 28 占满，下距 sp-3。列表头三行（搜索 / 筛选 / 计数）在列表区上方、不滚动，行距 sp-3，计数行下距 sp-2；两个页签共用 |
| library | `.vocab-filter-set` | 生词列表头第 3 行（`.vocab-filter-row`，与排序触发器同行）：分组列表框（`flex: 1 1 0; min-width: 120px`）。状态三段自 2026-10-22（评审第 5 轮）起是第 2 行 `.vocab-list-pane > .vocab-status-toggles`，各宽度常驻、不进弹层（`flex-wrap: wrap`，四位数波兰语计数时末段折行）。宽 / 窄两种形态按**内容宽度**自动切换，不设固定阈值（USER RULING 2026-10-04）：library.js 的 `pbpLibWireHeaderFit` 量宽形态所需宽度与索引宽，在列表窗格上写 `data-header-fit="wide\|narrow"`；判定前「筛选」按钮只占位不显示，不闪；单栏窗口（≤860）一律 narrow。wide 时就地内联：作者样式复位 UA 的 `[popover]`（`position: static`、无内外边距、无边框、透明、`overflow: visible`、`color: inherit`），「筛选」按钮隐藏；narrow 时是 `#vocab-filter-narrow` 打开的 auto popover：`--lib-panel` 底、`--lib-border` 1px、`--lib-radius-lg`、弹层阴影、内距 sp-3、纵排行距 sp-2，定位走 `pbpListboxPlace`；入口按钮的文字就是当前分组（未选时为「全部分组」），选了分组时加粗。两栏布局下这一行在各索引宽都放得下宽形态，弹层实际只在单栏（≤860）出现，render-audit 用 `libForceNarrowIndex` 压窄索引后再测弹层。笔记颜色行读同一个 `data-header-fit`：narrow 时颜色按钮只显示色点（数量留在 `title` 与可访问名），始终一行。弹层态正当地画 panel，所以不在平铺画布门的骨架类里；render-audit G7 按九语种逐宽核对显示的形态与实测所需宽一致 |
| library | `.lib-count-row`（+ `.lib-count-items` / `.lib-count-item` / `.lib-count-full` / `.lib-count-num`） | 计数统计行：**单行**（`flex-wrap: nowrap`，2026-10 T8e），高 28 / 24、12/16 `--lib-fg-muted`、左右段间距 sp-4。左段 `.lib-count-items` 可收缩（`min-width: 0`），自身 `display: flex; flex-wrap: wrap` + 定高 + `overflow: hidden`，每项 `white-space: nowrap`，放不下的项整项折进被隐藏的第二行，不出半个字；右段「全选」ghost sm（`.lib-hang-end`）始终留在本行，不会折到第二行盖住列表。render-audit G7 另查表头画出的内容不越过列表区顶边、同行兄弟不重叠。项间「 · 」由 `.lib-count-item` 伪元素画；可见项 `aria-hidden`，含账号的完整句在 `title` 与 `.lib-count-full`（sr-only），`aria-live` 在 `#vocab-count` / `#notes-count`；数字经 `pbpLibSplitCount` / `pbpLibFillCount` 哨兵切分加粗（`.lib-count-num`），不拼接、不用 innerHTML。文案键按数值选单复数：`pbpLibCountKey(n, "<key>One", "<key>")`（1 取单数，法语 0 也取单数，判定语言跟随实际打印文案的语言），多计数的句子用短语键嵌套、每段各自选键 |
| library | `.vocab-batch-bar` / `.notes-batch-bar` | 批量操作行：有选中项时就地替换计数行（计数行 `hidden`，批量行是它的下一个兄弟），在列表头里；不 sticky，不画底色、阴影、边框、圆角；按钮 sm 28 / 24，元素间距 sp-2，字 13。生词侧任何宽度都是两行网格（列 `minmax(0, auto) auto minmax(0, 1fr) auto auto`，行高 sm，28 + 8 + 28 = 64 / 紧凑 56；状态句或帮助句非空时占第 3 行）；笔记侧一行 flex，放不下时允许折成两行。列表头四行（搜索、筛选、计数、批量）里的文字按钮一律 `white-space: nowrap`（终审 #11：pl 360 宽索引下「Zaznacz wszystko」被挤到最小内容宽后折成两行、溢出 28px 按钮），由生词计数 `#vocab-selected-count`（网格第 1 轨 `minmax(0, auto)`）省略让位；render-audit G7 用 `Range.getClientRects()` 量每个文字节点的行盒：只占一行或不出宿主内容框，墨迹底不越过列表区顶，并带一个常驻反例（48px 宽的两词 sm 按钮）证明这一半没瞎。`.lib-batch-status` 槽是 `display: contents`，状态节点 13/18，空时折叠不占位，多选期间 `#vocab-status` 停在这里 |
| library | `.notes-empty` | 索引空态：13/18 `--lib-fg-muted` 一段文字，左右内距 sp-3（与行文字对齐）、上距 sp-2；未登录块标题 15/20 Bold、说明 13/18 muted、按钮 sm，块间距 sp-3 |
| library | `.lib-cluster` | 紧凑控件簇（inline-flex，align center，gap sp-1，flex none）：计数行与批量行里的按钮簇。簇内 quiet 按钮走 `.btn.ghost`，只有静息前景 `--lib-fg-muted` 是簇自己的规则 |
| library | `.lib-toggle`（+ `.lib-toggle-count`） | 切换按钮（可交互原语，登记在 components）：md 高 `--lib-control-h`（32 / 28），横内距 `--lib-control-pad-x-sm`（10 / 8），字 14 / 13；`.sm` 高减 4（28 / 24），横内距再减 2，字 13 / 12；`--lib-radius-md`，无边框；静息透明 + `--lib-fg-muted`；悬停 `--lib-row-bg-hover` + `--lib-btn-fg`；`aria-pressed="true"` 为 `--lib-btn-bg` + `--lib-btn-fg` + Bold（数量同 Bold）；强制色下按下态 `outline: 1px solid Highlight; outline-offset: -1px`。状态三段与笔记颜色筛选共用；颜色筛选按加法（初值空集 =「全部」） |
| library | `.ask-library-workbench` / `.ask-library-index` / `.ask-library-scroll` / `.ask-library-pane` / `.ask-library-actions` / `.ask-library-round` / `.ask-library-answer` / `.ask-library-snippet` | Ask 历史沿用平铺的文章索引与会话详情双栏，窄屏以 `lib-narrow-ask` 切换。搜索框下的 `.lib-count-row` 统计会话与文章。列表保留首问标题，搜索时在首问和日期之间显示两行以内的命中摘录。选中行摘录与日期同色。选取旧版本命中会展开该版本并定位轮次。工具行 gap sp-2，回答 15/25、72ch，问题 18/28，轮间 sp-6。 |
| library | `.notes-page-head`（+ `.notes-page-title` / `.notes-page-count`） | 笔记索引按网页分节（2026-10-16 方案 C）：每个网页一条节首小标题，在该页的行之前；网页按其可见高亮中最新的一条倒序，页内高亮按 `ts` 正序（与详情摘录同序）。标题 13/18 Bold `--lib-fg` 单行省略，右侧 12/16 muted 等宽数字「最后一天 · N 条」（筛选时「n / N」）；文字起于行的色点列（`--lib-row-pad-x`），节前 sp-4、首节贴顶、节后无距（行自带 2px）。平铺画布：无底色、分隔线、边框（canvasStructures）。`aria-hidden`：grid 只收行，每行以 sr-only 文字自报网页名；行内元信息只写时间（与网页最后一天不同日时写「日期 时间」） |
| library | `.notes-hit-dot` | 10px 色点（`--lib-radius-full`，`--lib-note-cN`）；列表行里 `margin-top: calc((var(--lib-lh-body) - 10px) / 2)`（舒适 5 / 紧凑 4）对齐首行中线（spacingScale `derivedOffsets`）；`aria-hidden`，颜色名进可访问名；强制色 `forced-color-adjust: none` + `box-shadow: 0 0 0 1px CanvasText`。列表行、颜色筛选、摘录标签共用 |
| library | `.lib-hang-start` / `.lib-hang-end` | 光学悬挂：ghost / quiet 文字按钮排在一列文字的起点 / 终点时，`margin-inline-start` / `-end: calc(-1 * var(--lib-control-pad-x-sm))`，按钮内容与该列文字缘对齐；render-audit G4b 只接受这种「抵消型」负外边距 |
| library | `.vocab-sheet` | 生词详情网格（`#vocab-detail-pane` 是 `container: lib-detail / inline-size`）：<1000 单列 `minmax(0, var(--lib-main-max))`（节首小标题），参考栏与尾部依次纵排、上距 sp-6；C ≥1000 两列 `var(--lib-hang-w) minmax(0, var(--lib-main-max))`（悬挂标签），参考栏仍在主栏下方、标签悬挂；C ≥1464 才出参考栏：`var(--lib-hang-w) var(--lib-main-max) var(--lib-sp-8) minmax(var(--lib-ref-min), var(--lib-ref-max))`、`grid-template-rows: auto 1fr`，`#vocab-ref` 在第 4 列跨两行。1464 = 112 + 840 + 64 + 448：**主栏优先**（USER RULING 2026-10-05），参考栏出现时主栏固定 840，参考栏从 448 起长到 720 封顶，跨档主栏不变窄；448 是查词行九语种单行所需的最大值（实测 de 446.1）。`.vocab-sheet > [hidden] { display: none }` |
| library | `.lib-hang-sec`（+ `.lib-hang-label` / `.lib-hang-body`） | 悬挂节：`section` + `aria-labelledby` 指向真正的 `h3`；subgrid 继承所在 sheet 的列。悬挂时标签在第 1 列，`text-align: end; padding-inline-end: 16px`，13/18 Bold muted，与正文首行同基线（textarea 节 `align-items: start`、标签 `padding-top: 10px`，`derivedOffsets`）；单列时标签是节首小标题（下距 sp-3，左对齐）；节间距 sp-6；标签可折行，不越过可用宽 96。render-audit hangOrder 守所有悬挂标签（含摘录标签）：每个标签都在内容上方或左侧，在每个档位断点 ±3px 内逐 1px、两个方向、改宽同帧与稳定后两个时相都量，并断言 C 增大时主栏 / 摘录列宽单调不减 |
| library | `.notes-excerpt-color` / `.notes-color-menu` / `.notes-color-choice` | 仅色点的常驻行内按钮（2026-10-20 用户裁决：颜色不设可见名称，颜色词只在 aria-label 里），24px 方形命中；点击打开 native auto popover，复用 listbox 面板、定位与控件高度。五项色点 + 名称 + 当前 SVG 勾选，menu/menuitemradio 语义；方向键/Home/End 导航，Enter/Space 即选即存，Esc 取消并回焦点，外点关闭。记录锁内重读并按稳定 ID 仅更新 color；无 ID 时仅接受唯一且未变的完整快照。失败保留原色可重试，筛选移出时给状态反馈及后继焦点；storage.onChanged 同步阅读器。不得使用 hover 打开。 |
| library | `.lib-first-line` | 展示字首行上拉：`margin-top` = 负的半行距（`calc((var(--fs) - var(--lh)) / 2)` 或 `calc(-0.5 * (L - 1) * 1em)`），不得超过半行距；em 框顶落在搜索框顶线上。**CJK 首行不上拉**（`margin-top: 0`，用户裁决「含 CJK 标题首行不上拉」，代价是比拉丁首行低约 4px）：有 `lang` 的词头与扉页大字用 `:lang(zh)` / `:lang(ja)` / `:lang(ko)`；不写 `lang` 的笔记页标题由 library-notes.js 按文字内容（含汉字、假名或谚文）加修饰类 `.lib-cjk`（`.notes-detail-source.lib-cjk`）。给新的大字加 `.lib-first-line` 时，CJK 例外要一并写上。**滚动区上沿外扩**（终审 #10）：两个详情滚动区 `.vocab-detail-pane` / `.notes-detail-pane` 上沿 `margin-block-start: -sp-2` 加等量 `padding-top: sp-2`，内容静止位置不变，高出 em 框的墨迹（带变音的大写 Ü / É、部分字体下的 CJK 栏标题）有 8px 余量（实测最坏 4.4px：Verdana Bold 72px「Ü」；CI 字体 2.3px）；外扩只压在 `.lib-header` 的 sp-5 下内距上，不盖任何控件；滚动时裁切线随之高 8px。render-audit G4（量字形墨迹，按字形类别取样：CJK、拉丁、带变音大写，另有 zh_CN 界面的「词典」「这一页」栏标题）与 G4b（上拉型、抵消型，生词与笔记两个滚动区）守 |
| library | `.lib-cover`（+ `-title` / `-lead` / `-hint`） | 扉页（未选中）：大字与词头同档（C ≥1464 / ≥1000 / ≥640 / 其下 = 72 / 56 / 44 / 36、行高 1.15、Bold、非 CJK −0.02em，带 `.lib-first-line`）；下方 sp-4 统计句 16/26 muted（等宽数字、哨兵切分）；再下 sp-2 提示 14/20 muted；`data-i18n` 只挂在提示子元素上；提示不写方向词 |
| library | `.vocab-pron-row` / `.vocab-manage-row` | 词头下的音标行（上距 sp-3、`min-height` 28 / 24、14/20 muted、项间「 · 」伪元素、朗读 ghost sm 图标钮）与管理行（上距 sp-5、`flex-wrap: wrap`、间距 sp-2 / sp-4：状态钮 sm、分组纯文字 13/18 muted、「编辑分组」ghost sm 展开按钮（带 `.lib-hang-start`，只在紧跟分组文字时悬挂，居行首或文字隐藏时贴齐），展开时中性填充 + `aria-expanded="true"`） |
| library | `#vocab-ref` | 词典参考栏：标题「词典」（C ≥1464 为 16/24 Bold 栏标题，否则悬挂标签 / 节首小标题）+ 查询行（输入 md `flex: 1 1 160px` + 语言列表框 + 「查词」md；语言选项由 `_pbpVocabFillLookupLangs` 按界面语言统一重建）+ 静态结果宿主 `#vocab-ref-result`（四种状态；打开已存词时「打开即查」：本地离线词典 → `dict2_` 缓存 → 已授权才在线，250ms 防抖，换词 abort，按 owner / 词 ID / signal 丢弃过期结果）；md-dict 产出的节点只在 `#vocab-ref-result .xp-dict-*` 下改样式，em 一律换 px，md-dict.js 不改 |
| library | `.notes-sheet` | 笔记详情网格（`container: lib-detail`）：<1000 单列 `minmax(0, var(--lib-excerpt-max))`（标签在引文上方）；C ≥1000 两列 `var(--lib-hang-w) minmax(0, var(--lib-excerpt-max))`（悬挂标签）；C ≥1312 加「这一页」栏：`var(--lib-hang-w) var(--lib-excerpt-max) var(--lib-sp-8) minmax(var(--lib-side-min), var(--lib-side-max))`。1312 = 112 + 800 + 64 + 336，同样主栏优先：摘录列固定 800，侧栏从 336 起长到 420，336 是侧栏内容单行所需的最大值（实测 fr 删除钮 335.8）。页首与摘录写明确的 `grid-column`（只占第 1–2 列），侧栏 `grid-column: 4; grid-row: 1 / span var(--notes-rows)`（JS 写本页条数 + 2）；页首到第一条摘录 sp-7；`#notes-detail[hidden] { display: none }` |
| library | `.notes-excerpt`（+ `-label` / `-jump` / `-note`） | 摘录（本页全部高亮，`ts` 正序，条间 sp-6）：标签 12/16 muted、等宽数字「时间 ● 颜色名」（与页面日期同一天只写时间）。C ≥1000 时标签悬挂，悬挂位放不下由 `_pbpNotesStackLabels` 量后加 `.is-stacked` 分行右对齐、写 `--notes-hang-min` 保住下一条的间距，不截断、不越界、不缩字号；`.is-stacked` 规则与 `--notes-hang-min` 的消费只写在 C ≥1000 容器块里（单列档残留的类不起作用）。ui-contract 的测量布局门守这一类：JS 量出后写的布局类与自定义属性，其 CSS 必须写在 JS 前提成立的容器档里（门从前提 CSS 推出档位，不手写）。当前条 `aria-current`，`blockquote` 26/42；其他条是 `button.notes-excerpt-jump`（18/30，悬停 `--lib-row-bg-hover`、`--lib-radius-md`、内距 4 / 8 以等量负边距抵消）；笔记在引文下 sp-2，14/22，前加 14px `pencil` |
| library | `.notes-detail-actions` | 笔记文章元信息下方留 sp-3，单行动作按 sp-2 排列，容不下就换行。有效来源显示「在阅读器中打开」，其后是下载 .md 与复制 Markdown。各个宽度共用同一组按钮，操作反馈紧随按钮显示，Tab 随后进入摘录。 |
| library | `.notes-page-side` | 「这一页」栏（C ≥1312 才显示；DOM 在最后一条摘录之后，靠明确网格放置到右侧顶部，Tab 先走完摘录）：小标题 13/18 Bold muted（`.lib-first-line`）→ sp-3「打开原文」sm 链接按钮 → sp-4 两行事实 12/16 → sp-5 删除钮 quiet danger sm `.lib-hang-start`；C <1312 时删除钮在 `.notes-detail-footer`，任何宽度只显示一份 |
| library | `.lib-mark` | 荧光笔：引文包在 `span.lib-mark.notes-cN` 里，`linear-gradient(transparent 0 48%, var(--lib-note-mark-cN) 48% 88%, transparent 88%)`，`box-decoration-break: clone`（带 `-webkit-` 前缀），`padding: 0 2px` 以 `margin: 0 -2px` 抵消；颜色由 composer `deriveNoteMarks` 派生（fg 对合成色 ≥4.5，alpha 地板 0.14）；强制色改 2px 下划线 |
| md-preview | `.rail-section` / `.rail-label` / `.rail-sec-head` | 侧栏分区容器 / 静态标题 / 可折叠标题（共享 margin sp-3 0 sp-2 契约） |
| md-preview | `.rail-disclosure` | 分区内的二级折叠：原生 `<details>` + `<summary>`（键盘与展开态由浏览器给），summary 12px secondary、`min-height` 24、右缘细箭头（与 `.rail-sec-head` 同形），本体上距 sp-2；不画底色、边框或分隔线。用于术语命中、翻译完成态的目标语言与跳过段、导出的「更多格式与选项」；分区级折叠仍用 `.rail-sec-head`，成本信息（预估 / 用量）不进折叠 |
| md-preview | `.msg-bar` | 状态/提示/错误条（padding sp-2 sp-3，与 `.send-status` / `.export-note` / `#ask-tip` 同一条家族；`data-state`） |
| md-preview | `.pbv-transcript-heading` / `.pbv-transcript-source` | 字幕正文原有 h2 / 来源 blockquote 的元信息变体，不增加包装；仅屏幕显示为 13px、无底纹或分隔线，标题后距 sp-2、来源后距 sp-4，来源段落无额外 margin。原文、双语及仅译文共用此层级；打印和 Markdown 保留原有标题与来源语义。视频工具条复用 `.row`，组内 gap sp-2、按组换行；授权按钮和标点状态允许长文案在组内折行。 |
| md-preview | `.send-menu` / `.send-mi` | 下拉菜单与菜单项 |
| md-preview | `.pop-panel` | 浮层面板 chrome：`--surface` 底、`--border` 1px 边、`--radius-lg`、统一阴影、13px、内距 sp-3；高亮卡 / 脚注 / 字号面板 / 快捷键帮助 / 搜索条 / 书签编辑 / 尺寸调节 / 选义保存 / 最近预览等浮层共用，id 规则只留各自的定位与尺寸（帮助对话框内距 sp-4、搜索条 sp-2 sp-3 属有意覆盖） |
| md-preview | `.row` | 控件行（flex wrap，align center，gap sp-2）：导出开关行、翻译按钮行、字号步进行、高亮色板行、侧栏底部图标行；placement 归父级或 id |
| md-preview | `.panel-head` | 面板标题行（flex，align center，gap sp-2；`> h2` flex:1、1.05em/600）：ask 面板、要点面板、词典卡头 |
| md-preview | `.reader-panel-tabs` / `.reader-panel-view` | 共享阅读侧栏顶部的文字标签与独立视图；标签复用既有切换按钮，采用 tablist/tab/tabpanel 语义及方向键导航。视图 flex column、min-height:0，隐藏保留 DOM 与生成任务；不添加入场动画或第二份查词数据。 |
| md-preview | `.reader-dict-session` / `.reader-dict-search` | 唯一可迁移的查词词头、正文与保存栏；在气泡和侧栏间移动节点，正文为唯一内容滚动区，保留选义、表单、展开状态。侧栏保留搜索行，将返回气泡与语言/发音/来源归入同一词典工具行；已有查询输入时隐藏重复词头行。气泡仍用原窗口词头并隐藏返回按钮。查其他词复用 `.row`，单行且输入 min-width:0；窄窗口沿用底部面板。 |
| md-preview | `.reader-check` | 阅读器复选框共用原语：16px 值框与 14px Lucide 勾重叠，颜色/圆角沿用按钮与 link token；标签提供至少 26px 行高。保留原生 input 键盘/选中/禁用语义与 focus-visible，强制色使用原生外观。用于书签选项和 Ask 临时对话。 |
| md-preview / library | `.xp-dict-usage-actions` / `.xp-dict-usage-feedback` | 补充用法就地动作与 aria-live 反馈，组内使用本表面 8px 间距 token 并允许换行；生成、停止、失败与保存提示靠近触发位置，完成不抢焦点或滚动。不增加面板底纹、边框或独立卡片。**生成进度（批 2.6）**：反馈框内三个兄弟节点——阶段行 `.xp-dict-usage-status`（唯一的 `role=status` + `aria-live=polite`，只在阶段变化时改字：生成中 → 模型正在思考 → 正在接收回答，补充另有取材/核验/保存）、已等待秒数 `.xp-dict-usage-elapsed`（普通文本，不在任何 live/status 祖先内，每秒更新、等宽数字、次级色，只在忙碌时显示）、就地取消 `.xp-dict-usage-stop`（Lucide `stop` 图标 + 文字，查词重设计 3.3 起不再是纯图标钮）。基础词条首次生成没有正文内的按钮可依附，进度行放在 `.xp-dict-ai` 面板顶部状态行的位置（`.xp-dict-ai > .xp-dict-usage-feedback`，下距 md-preview sp-2 / library sp-2）；更新词条与三个补充放在各自按钮的 `.xp-dict-usage-actions` 行内：反馈框 `flex: 1 1 100%`，说明在按钮下方另起一行（2026-10-28 裁决，不在按钮旁挤成窄栏）；忙碌时隐藏该按钮，阶段行、秒数与取消仍同在一行。手动触发且焦点在动作上时焦点移到取消，自动生成不抢焦点；取消把焦点还给实际触发的按钮。面板 `aria-busy` 恒为 false，避免延迟进度播报。**状态语气与反馈位置（批 3.4）**：失败是 `.xp-dict-msg.xp-dict-action-error`（`role=alert`，`data-state="error"`，Lucide `warning` 图标在前且 aria-hidden，图标槽 `.xp-dict-msg-ic` 为行内 flex、下沉 2px、尾距 sp-1，中性说明的 `info` 图标同用此槽），紧跟在失败的那个按钮之后、同在一行（生成 → `.xp-dict-ai-controls` 内；更新词条 / 补充 / 原文用例 / 补充的纯保存重试 → 各自的 `.xp-dict-usage-actions` 内；基础词条的纯保存重试 `.xp-dict-retry-save` 不包动作行，直接在 `.xp-dict-ai-content` 里，错误就是它在正文中的下一个兄弟节点——词条带着「未存好」到达时的那条 alert 也放在这里，重试失败原地替换，全面板只有一条），与说明一样 `flex: 1 1 100%` 另起一行；每次失败先删旧节点再新插入，只播报一次，状态行同时清空，不会两处同读。中性状态（部分结果、未找到、记住的未找到、旧类别标注）用 `info` 图标与次级色，留在 `role=status` 的阶段行（旧类别标注在块标题里），绝不用 `role=alert`；记录正文内的中性说明（`[data-partial-result]` 的部分结果说明、`dictSupplementLegacy` 说明）不带图标，以免破坏正文左缘对齐（`dictLeftEdges`）。生成失败的 alert 在词条出现时（含被动同步带来的词条）随即清掉；记住的未找到不会盖住按钮旁仍在的失败。与按钮无关的失败（设置/账号读取失败、归档已存而只有缓存写入失败）在面板顶部 `.xp-dict-ai-status` 的位置插入同样的 alert 行，状态行本身只承载普通与中性文字。说明、提示、回执与行内错误（`.xp-dict-msg`、`.xp-dict-src`，阅读器另含 `.xp-dict-choice-help`）用 `text-wrap: pretty`，不让末行只剩一个词；它们至多几行，没有长正文的排版开销。AI 写的正文与义项保持普通折行，块标题与类别标签都是单行，不加 `balance`。 |
| md-preview / library | `.xp-dict-learning-section` | 学习补充的固定块（`data-learning-block="usage"` 用法要点 / `"etymology"` 词源，查词重设计 1B.8），在 AI 词条之后、旧类别与此前版本之前；块首 `.xp-dict-learning-title` 小标题（次级色、600/700 字重、18px 行高），随后每个类别一个固定槽位 `.xp-dict-learning-slot`（`data-slot`，2026-10-28 裁决）：用法要点块内依次是「搭配与句型」「易混词辨析」两个槽位，各以一行类别标签 `.xp-dict-learning-label`（`data-category`，12px / 18px、500 字重、正文色——比次级色半粗的块标题低一级，两者不会读成同一层；程序聚焦用 `tabIndex=-1`）开头，块末是学习偏好行 `.xp-dict-supplement-profile`（flex 折行、基线对齐，gap sp-1 / sp-2，设置链接 `.xp-dict-profile-link` 只取链接色；对两个类别都生效，上距 sp-4，与槽位间距相同，不读成辨析槽位的一部分）；词源块只有一个类别，块标题就是它唯一的标签，槽位不再带标签行，已生成结果也不再有同义的折叠标题。槽位只为当前学习设置服务，放按钮或结果二者之一，至多一条无标题结果：槽位内顺序固定为：本类别为当前母语／水平生成的最新结果（`.xp-dict-ai-details` 恒展开、`summary` 隐藏，因为标签已说明类别；正文容器 `.xp-dict-supplement-text` 保留换行，行高 1.55）及其「更新此补充」按钮与该行反馈 → 本类别的动作行 `.xp-dict-usage-actions`（生成按钮或「上次未找到 · 再试」，及其进度、保存回执「已保存到本机」、中性说明与 alert）。生成、更新、失败、记住的未找到、只读旧记录、缓存与 Drive 同步带来的渲染都不改变槽位顺序，任何回执或 alert 都留在它所描述的那个类别的槽位里；更新成功的回执写在槽位动作行（新版本之下），被替换的版本连同自己的标题收进「此前版本」。为其他学习设置生成的结果（改过母语／水平，或 Drive 从设置不同的设备同步而来；同一设置的较旧结果亦同）不进槽位：作为 `data-ai-block="profile"` 的折叠结果放在词源块之后、旧类别之前，标题为「类别 · 母语：… · 学习水平：…」（搭配与句型只写母语，未设的值写「未指定」），保留更新（沿用它自己的设置），更新回执写在新版本自己的更新行；该类别的槽位照常显示为当前设置生成的按钮。槽位内的按钮不重复类别名：可见文字是「生成」（`dictSlotGenerate`）或「上次未找到 · 再试」加模型名，无障碍名为「类别 · 文字 · 模型」（`aria-label`，随模型名刷新；更新按钮同样以类别开头）。结果取代按钮后焦点移到槽位标签（词源为块标题），不滚动。块间距两表面同为 sp-4，块标题到首个槽位 sp-2，槽位之间 sp-4，槽位内段落、结果与动作行上距 sp-2（批 3.5 三级间距）；不用底色、边框或分隔线区分槽位。渲染审计 `dictUsageSlots`（usage-busy / usage-error / usage-result / paid-negative / legacy 场景）按节点自带的类别量每个类别的纵向范围：标签必须在其所有节点之上，搭配与句型须在辨析标签之前结束，学习偏好行与末个槽位的间距不小于两槽位间距；legacy 场景另含一条其他学习设置的辨析结果，夹具核对它在槽位外、带设置标题。付费按钮 = `wandSparkles` 14px + 文字 + `.xp-dict-model` 模型名，排成一条行内文字流而非 flex 项（批 3 复查，任务 3b.2：flex 下折行的文字成一栏、模型名在旁另成一栏居中，且「gpt-5.4-nano」在连字符处断开）：文字左对齐、折行后每行起点相同（图标悬挂在起始内距里，14 + sp-1 = 18px），旁注 `.xp-dict-model` 内是 `.xp-dict-model-sep`（「 ·」，nowrap，粘在文字末尾——行不在空格前断开）、一个普通空格（旁注唯一的断点）与 `.xp-dict-model-name`（`white-space: nowrap` 的 inline-block），要换行就由模型名整体移到下一行、不以「·」开头（任务 3c；普通空格取代了文字原先的行尾外距）；块向内距让一行字在阶梯里居中，两表面都以 `:not([hidden])` 限定。渲染审计 `dictPaidModel<W>` 在每个探测宽度量模型名只占一行、且位于文字末行或其后一行且起点不在文字起点右侧，分隔符「·」在文字末行。（查词重设计 3.3：生成、更新词条 `.xp-dict-update-entry`、更新补充 `.xp-dict-update-supplement` 同形，「消耗 token」只写在 title / aria-description，旁注只放模型名；就地取消 `.xp-dict-usage-stop` 是 `stop` 图标 + 文字，查词里没有纯图标按钮）；已有结果的类别不显示按钮，没有「查看已保存」。不画底色、边框或卡片，library 登记在 `canvasStructures`。原文用例块 `.xp-dict-examples`（`data-learning-block="examples"`，批 1C.2）复用同一原语，但独立于 AI 面板、由查词主流程放在词典结果与 AI 词条之后：块首小标题、一行 `.xp-dict-examples-hint` 说明，动作行是免费的 `.xp-dict-examples-find`（Lucide `quote` 14px + 文字，不带模型名，不用 `wandSparkles`），结果为 `.xp-dict-learning-item`（原句 `.xp-dict-example` + 「作者 · 作品 · 位置」修订链接，无译文行）；本机记住的空结果把按钮标 `data-remembered="true"`、文字换成「上次未找到 · 再试」（不带类别名，2026-10-28 裁决，付费的仍带模型名、在阅读器 480px 弹层里占一行；无障碍名保留类别名），并在按钮下方一行的 `.xp-dict-usage-feedback` 给中性 info 说明（用法要点块内的说明按类别命名，按钮上方另有槽位标签）；渲染场景 `dict-entry-paid-negative` 逐语种卡按钮单行，`dictActionNoteBelow`（该场景与 `dict-entry-negative`）卡说明的上沿不高于按钮下沿。 |

清点（2026-09-05 工作流，四表面 138/97/134/273 个 token）同时给出了**候选**原语——popup 的 `actions`/`field-foot`/`banner`/`card`/`list-row`、library 的 `lib-row`/`lib-cluster`/`lib-section`/`lib-block`/`lib-quote`、md-preview 的 `rail-row`/`panel-head`/`panel-actions`/`seg-row`/`stack`/`pop-body`/`scroll-list`——每个都能吸收 5～15 个遗留类。它们**尚未登记**：登记的时机是把对应遗留类真正迁过去的那次施工，不提前占名。（2026-10 现状，library 部分：`lib-cluster` 已登记为原语；`lib-section` / `lib-block` 登记过，详情重写后无生产者，T9c 退役；`lib-quote` 已随平铺画布退役，C56。）

**同形原语对照（2026-09-06）**。四份样式表各有自己的 token 命名空间，也没有一份被四个表面共同加载的 CSS（composer 只发射到三个工厂表面，md-preview 手写），所以同一形状在各表面各有一个名字；不靠名字统一，靠门锁形状：

| 形状 | options | popup | library | md-preview | 锁形状的门 |
|---|---|---|---|---|---|
| 按钮行（flex、wrap、居中、gap 8） | `.fg-actions` | `.actions` | — | `.row` | `actionRowGap` = 8 |
| 图标簇（flex、不收缩、gap 4） | — | `.header-icons` | `.lib-cluster` | `.xp-window-actions`、`.hl-card-ai` | `clusterGap` = 4 |

若将来出现第三种同形或 md-preview 进了工厂，再考虑升为 composer 配方（一份配方发射三个表面 + 阅读器手写同名）。

### 10.3 关系律（间距由关系拥有，不由元素拥有）

| ID | 律 | 层 |
|---|---|---|
| `fgRhythm` | options `.fg` 内 label → 控件 = `--opt-label-gap`（8/4，按主题密度）；任何动作行上方 ≥4px；**单元节律**（第六轮 A2，按行框量文字到文字，控件按边框盒）：分区与折叠块正文里相邻两个单元（`.pref-group` / `.fg.entry-block` / `.fg.edit-area`）= 16，两组相邻 = 节间距（32 / 紧凑 24），且大于任一组内相邻两行的文字间（CC-11）；组小标题 → 首项 = 12；上一单元 → 开新组的组小标题 = 20，且大于小标题 → 首项（SP-02 跟进；紧跟标题或折叠块开头的小标题不计）；同一条说明的相邻段落 = 4；容差 ±1 | `[render]` family 5 |
| `noInlineSpacing` | 四个表面 HTML 不得出现 `style="…margin/padding/gap…"` | `[static]` layout-lint RULE 5 |
| `vocabRegistered` | 结构类名必须在注册表或遗留基线；基线只减不增 | `[static]` ui-vocabulary-lint |
| `controlRung` | 所有可见 `input/select/.btn`/融合壳 高度 ∈ {26±1, 20±1}；控件字面也是 px（popup / md-preview：md 13、次级 12、sm 11；options / library 读密度 token：md 14、sm 13，紧凑档各减 1），em 只给正文；结构性豁免：页签 32、textarea、设置搜索框、链接态按钮、整行可点元素与状态卡、无边框色板药丸、融合内层；options 与 library 表面 ∈ {control-h, control-h−4}±1，按主题密度（sweep 只量默认主题即舒适档；紧凑档由逐主题的 heightPx `{comfortable, compact}` 条目覆盖） | `[render]` family 6 |
| `headerFace` | 同表面分区标题集（options：h2 + `.disclosure > summary`；md-preview：`.rail-label` + `.rail-sec-head`）computed 面唯一 | `[render]` family 7 |
| `actionRowGap` | 含按钮的 flex/grid 行 column-gap **= 8px**（`--opt-sp-4` / `--pp-sp-4` / `--lib-sp-2` / `--sp-2`），四表面同一值；space-between 行、页签、融合壳、图标簇、色板/chip 行、分段条豁免。阅读器仅直接可见子元素全为 `button.ask-chip` 的纯 chip 行免此律，混合行与内部普通按钮行仍检查；chip 行间距仍由 `spacingScale` 检查 | `[render]` family 8 |
| `clusterGap` | 图标簇（library `.lib-cluster`、popup `.header-icons`、md-preview `.xp-window-actions` / `.hl-card-ai`）column-gap **= 4px**，四表面同值。阅读器直接可见子元素全为已登记的 `button.reader-bookmark-ic` 且整行无可见文字时也按图标簇正向检查 4px；一般纯图标动作行（含导出开关）仍按 `actionRowGap` 检查 8px，不按容器 ID 豁免 | `[render]` family 12 |
| `radiusScale` | 有 chrome 的盒子统一圆角 ∈ 本表面 radius token 的**实时**值（token 逐主题不同）或 pill；四角不等的盒子（左右分段、上下分段、单角切）不在刻度检查内；值盒子另守正向律：四角都等于本表面的 md（具名例外：主题名弹层输入框、`.tags-input-wrap.ac-open`），options 缺任一必需种类即 SETUP ERROR；融合壳只豁免后代，壳本身参与度量 | `[render]` family 9 |
| `textFloor` | 任何可见文字 computed font-size ≥ 11px（`sup`/`sub` 除外；阅读器正文不在 chrome 扫描内） | `[render]` family 10 |
| `spacingScale` | 所有元素的 margin、以及**布局盒**（条/面板/弹层/行/列表）的 padding 与 gap，computed 值 ∈ 本表面 sp 刻度的**实时**值（`--opt-sp-N` / `--pp-sp-N` / `--lib-sp-N` / `--sp-N`）；`auto`/百分比/负值/≤1px hairline 不计。**控件与 chip 自身的 inset 是组件几何**（`.btn-sm` 2/8、chip padV 2、select 箭头位 26、key 字段眼睛位 32），由 controlRung / hitAreaMin / chip 律管，本律只查其 margin。页面壳（`main` / `.rail` / 空态）与派生对齐偏移（`.tab-group-label` = 页签内距 sp-5 + 2px 指示条）豁免。存量债在 `tests/render-audit-spacing-baseline.json`（只减不增：新增即 FAIL，删除放行并报 STALE；`--write-spacing-baseline` 是唯一写入口） | `[render]` family 11 |
| `weakTextOnFill` | §9.1 律 8：任何带自身文字节点的元素、或 icon-only 按钮，computed `color` 若命中本主题**实时**的 `--{ns}-fg-hint` / `--{ns}-fg-muted` / `--{ns}-link`，则从该元素本身起沿祖先链上溯到最近一个非透明 `background-color`，该填充若命中本主题实时的 `--{ns}-btn-bg` / `--{ns}-btn-hover` / `--{ns}-input-bg` / `--{ns}-chip-bg`（library 另加 7 个 S2 行填充 `--lib-row-bg-hover` … `--lib-row-band-current-bg-hover`，与其余填充一样读实时 token）即判 FAIL。只测静息态——hover 不在门内（token 侧由 `contrast-audit` 的 `btn-fg-muted vs btn-hover` / `fg vs btn-hover` 行兜底）。**豁免清单**（T5 fix wave 起，每一类都是「触发」而非自动豁免——命中还须清同一道**实测配色比**门槛：文字 4.5:1、icon-only 3:1，用本文件自带的 `cr` 现测 colorRgb/fillRgb，不借用任何角色名义上的保证；未清门槛照样落 FAIL，附 `[was-exempt-by …]` 标注）：①`:disabled`——唯一**无条件**豁免（WCAG 1.4.3，按活的 `disabled` IDL 属性沿祖先链判定，不按选择器文本）；②identity——实测色同时命中 `fg` / `btn-fg` / `btn-fg-muted`（三表面通用）或 `--lib-row-selected-fg` / `--lib-row-current-fg-muted`（library 独有）之一，命中角色全部列出（非 first-match-wins）；③selection-marker——实测色 = `accent` 且元素带选中态标记（`aria-pressed="true"` / `aria-selected="true"` / `aria-current` / `.active` / `.selected`）；④safe-host——落点填充**逐字节相等**（无 ±3 容差）于本主题已由 `contrast-audit` 保证 `fg-hint`/`fg-muted` 达 4.5:1 的页面级宿主（`bg`、`bg2`/`panel`；options 另加 `pf-bg`/`code-bg`；popup 另加 `drop-hover`——options 从未声明 `--opt-drop-hover`，不在其安全宿主表内）；popup/options 的 `link` 排除在此豁免外（两表面均无 `link vs <host>` 行，无保证可借；library 因有 `link vs bg`/`link vs panel` 行而保留）。**覆盖面**（不再只测 CHECKS 顺手打开的状态）：options 逐一点开全部 13 个 tab 面板 + 面板内每个非帮助 `<details>` + appearance 页的预设预览/主题命名弹层/确认弹层 + Account 页连接状态折叠；popup 复用 `runSweep` 已知的 11 条隐藏态开关 + 确认弹层；library 的批量选中带开关一律 fail-closed（缺目标即 `throw SETUP`，不再静默扫错状态）。与 family 4-12 不同：颜色 token 逐主题不同，不是主题不变量，因此**不是**单趟 `--sweep` 覆盖全部主题，而是在每个 (surface, theme) 页面内、由本 family 自己的点开顺序就地扫描（`recordWeakTextHits`，见 `runSimpleTheme`/`runLibraryTheme`）。扫描元素计数逐 (surface, theme, context) 打印，用于把「0 FAIL」与「根本没扫到」分开。**范围外**（故意不建模，非疏漏）：背景图/渐变填充、`::before`/`::after` 填充、`::placeholder` 文字、alpha 合成（`parseColor` 丢弃 alpha）、`<a>`/`<summary>` 的 icon-only 与带自身标签文字的按钮内图标、任何 `color-mix()` 填充（library 的行态自 C55 起全是 token，已无运行时混色带） | `[render]` family 13 |

### 10.4 门与触发面

- 编辑期：`.claude/settings.json` PostToolUse → `scripts/ui-consumer-lint.mjs`（layout-lint + ui-vocabulary，<1s，红即回喂）。
- 提交期：`scripts/pre-commit-hook.sh` 第二触发组（四 HTML / 表面 JS / md-preview.css / 注册表 / 基线）。
- push 期：`scripts/verify.sh` `[ui-vocabulary]`（含 `tests/ui-vocabulary-tests.mjs` CLI 契约）+ `[render-audit]` 的类扫描家族（family 4–12；`spacingScale` 对账 `tests/render-audit-spacing-baseline.json`，其余对账 `render-audit-known-failures.json`）。
- **扫描覆盖面**（2026-09-06 起）：sweep 不只扫静态页——阅读器会种 AI 配置、两个 Send-to 目标与按 URL 哈希键的高亮记录，然后逐个打开 explain 弹层（含词典视图、显示回答态的底栏按钮）、ask 面板、搜索/快捷键/字号弹层、高亮卡、发送菜单、确认弹层、t 键翻译确认条（`#tr-ask`）；popup 会显示默认隐藏的反馈卡、批量授权、进度条、Markdown 条、离线队列；视频工作台通过 `window.pbpVideoFixture`（md-video.js `prepareVideoSession` 的 QA 夹具入口，跳过授权与抓取）离线挂载后度量。任何「交互后才出现」的新界面都要在 `READER_SURFACES` 或 popup 状态腿里登记开启方式，否则它的控件不在门内（explain 底栏 36px 按钮就是这样漏掉的）。含 `×`（U+00D7）为唯一文字的按钮按图标键度量（命中区 ≥24）。
- **CI 字体对齐**：CI 的 Ubuntu runner 只有 DejaVu / Liberation / 文泉驿正黑等 Playwright 依赖字体（拉丁正文实际落在 Liberation Sans），本机 WSL 借到 Windows 字体，`line-height: normal` 的控件两端相差约 0.7px，恰好一边在容差内一边出界。push 前用 `FONTCONFIG_FILE="$PWD/scripts/ci-fonts.conf"` 跑 sweep 即可看到 CI 看到的几何（两个审计脚本会自行把 `XDG_CONFIG_HOME` 指向空临时目录、隔离本机个人 fontconfig，共用 `scripts/ci-fonts-env.mjs`，正常退出或被 SIGINT / SIGTERM / SIGHUP 打断都会删掉该目录；跑测试页套件或裸 `fc-match` 要自己加 `XDG_CONFIG_HOME="$(mktemp -d)"` 前缀，见 conf 头注释）；出界的修法永远是钉 px（height / min-height / line-height），不是改数字迁就某个字体。**这条不再是人肉仪式**（K107，2026-09-15）：`ui-render-audit.mjs` / `options-help-render-audit.mjs` 在 `FONTCONFIG_FILE` 已设置时会自跑 `checkFontconfigParity()`——校验路径是绝对路径、并用 `fc-match "Microsoft YaHei"` 确认真解析到 DejaVu Sans（conf 未加载时是 msyh.ttc；该探针固定 `LANG=C.UTF-8` 并去掉全部 `LC_*` / `LANGUAGE` / `FC_LANG`，否则中文 locale 下加载成功也会答文泉驿）；不符即 FAIL 并点名配置路径，附带的 Reproduce 命令按同一条规则在粘贴它的 shell 里重建探针环境。未设置该变量（CI 的默认路径）不触发，零行为变化。
- 新增原语的流程：注册表登记 → 本节补一行契约 → CSS 写关系规则 → 门自然放行。顺序反过来（先写 CSS 再想名字）就是本节要消灭的路径。

## 11. 密度档

密度是第二根轴，与主题正交：主题只调色彩与外形（圆角），密度只管几何——字号、行高、控件高、内距、
行间距，只有两档，由 pilot `ui.density` 声明。

| 角色 / token（options） | comfortable | compact | library 对应 token：舒适 · 紧凑 | 出处 |
|---|---|---|---|---|
| `--opt-text-body` / `--opt-lh-body` | 14 / 20 | 13 / 18 | `--lib-text-body` / `--lib-lh-body`：14 / 20 · 13 / 18 | Firefox Acorn 15、Obsidian 15、Claude 14 → 取 14 |
| `--opt-text-helper` / `--opt-lh-helper` | 12 / 18 | 12 / 16 | `--lib-text-secondary` / `--lib-lh-secondary`：13 / 18 · 12 / 16；`--lib-text-meta` / `--lib-lh-meta`：12 / 16 · 同 | Obsidian 12 |
| `--opt-text-section` / `--opt-lh-section` | 16 / 24 | 15 / 20 | `--lib-text-row-title` / `--lib-lh-row-title`（列表行标题）：15 / 20 · 14 / 18 | Obsidian 16 |
| `--opt-control-h` / `--opt-control-pad-x` | 32 / 12 | 28 / 10 | `--lib-control-h` / `--lib-control-pad-x`：32 / 12 · 28 / 10；sm 横内距 `--lib-control-pad-x-sm`：10 · 8 | Firefox 32、Chrome 输入 32 |
| `--opt-row-pad-y` / `--opt-row-min-h` | 12 / 44 | 8 / 36 | `--lib-row-pad-y` / `--lib-row-pad-x`（列表行）：8 / 12 · 4 / 8 | Chrome 设置行 ≥48、Obsidian 46 |
| `--opt-label-gap` | 8 | 4 | — | Obsidian 8–12 |
| `--opt-section-gap` | 32 | 24 | — | Obsidian 32 / Claude 24 |
| 刻度 `--opt-sp-1..8` | 2/4/6/8/12/16/24/32 | 同 | `--lib-sp-0..9`：2/4/8/12/16/24/32/48/64/96 · 同 | 4px 网格；2/6 只用于组件内 inset |

归属：pilot 字段 `ui.density`（枚举 `comfortable` | `compact`，缺省 comfortable）；当前 compact =
`terminal`、`gruvbox-dark`。`html[data-density="compact"]` 由 options-theme-early.js 首帧写入（options 与 library
两页都加载它，library 在 storage 变化时也实时重写）；其映射表
必须与 pilots 一致（契约测试从 pilots 读真值）。主题只调色彩与外形（圆角），密度不随主题自由定义，
只有两档。library 的紧凑档只收 UI 字阶（正文、次要、行标题）；阅读与展示字阶（词头、引文、释义）两档相同（spec §6.1）。

## 附录 A：人审清单（不可自动化的判断）

自动门覆盖约八成常规缺陷（对比度、几何比例、token 解析、级联结构）。以下四类结构上无法自动判定，
每次涉及组件的改动由人逐条过。

**A1 图标语义**

- [ ] 这个图标看起来像不像这个动作？（不是「对比度够不够」——那是自动门的事）
- [ ] 是否从 Lucide v0.525.0 同版本取 path，没有手绘、没有 `<text>` 节点？
- [ ] 专属语义有没有被挪用：`eye`/`eyeOff` 只用于密钥显隐；`refresh` 只用于「重跑同一动作」；
      `cross` 是删除/移除/关闭家族；`extOpen` 只用于真外链；`robot` 只用于花 token 的 AI 动作。
- [ ] icon-only 按钮是否同时有 `title` + `aria-label` + ≥24px 命中区？

**A2 危险档位选用**

- [ ] 这颗按钮在确认弹层里吗？在 → solid；不在 → quiet。有没有例外被「这个特别重要」说服？
- [ ] quiet 档在它所处的容器里是不是太吵？（阅读正文流 vs 密集工具条，同一档观感应当不同——
      如果在正文流里仍然抢眼，它需要的是 ghost chrome，不是新档位。）
- [ ] 整页扫一眼：实底红出现了几次？超过一次就是错的（同页只可能有一个确认弹层）。

**A3 新控件家族归属**

- [ ] 动手前有没有 grep 同表面的同类控件？（MEMORY 铁律：新增元素必须匹配既有设计系统）
- [ ] 它落在哪个阶（md / sm / row / chip）？如果四个都不像，是不是应该改成其中一个而不是新造第五个？
- [ ] 它的按压语言是 `.btn` 族还是行语言？（§3.4 的二选一）
- [ ] `.vocab-status-chip` 这类「DOM 有类、CSS 无规则」的空壳：归 chip 族还是保持裸文本？
      要有人拍板，不许施工时顺手套一个配方了事。

**A4 类级联依赖复核**（改配方前必查）

- [ ] `.notes-detail-delete.is-error`（`library.css:442`）：失败标记用 `box-shadow: inset 0 0 0 1px`
      而非 background，注释写明是为了绕开 `.btn.danger:hover` 的 background。改 danger 配方后，
      **真开一次失败态**（或临时加类目测）确认标记仍可见，且在指针经过后不被抹掉。
- [ ] `.notes-hit.is-error .notes-hit-btn`（同文件）用 `--row-bg` 变量通道传背景，同理复核。
- [ ] 生成区插入点**之后**的同特异性 (0,1,0) 手写规则清单是否重新核过：`.vocab-load-more`（:1063）、`.vocab-selection-actions .btn`（:976）、`.vocab-batch-cluster > .btn`（:1044）、
      `.vocab-group-step`（:1051）。它们靠源顺序赢，谁赢谁输在迁移后必须逐条复述一遍。
- [ ] **本规范自己要改的几何，其手写规则同样排在插入点之后、会赢过配方**，逐条确认已删或已改：
      `library.css:934` `.vocab-stat-chip { padding: 1px 8px }`（赢过配方的 `2px 8px`，C9 失效）、
      `library.css:1141` `.vocab-group-chip { padding: 0 4px }`（C8 失效）、
      `library.css:830` `.vocab-batch-bar input[type="text"] { padding: 4px 8px }`（C3 失效）、
      `popup.css:405` `.tag-item { padding: 1px 8px; line-height: 18px }`（C11 失效）。
- [ ] **同选择器、同特异性的手写规则**，Task 9 打开对应 family 的同一 commit 须删：
      `popup.css:555` `input[type="checkbox"], input[type="radio"] { accent-color: var(--pp-accent) }`
      （(0,1,1)，与 §6 form family 给 pp 发射的同一条选择器同特异性，排在生成区插入点之后——
      源顺序赢，配方打开后手写这条成死代码）、`options.css:1729` `.tag-gov-kind-badge { ... }`
      （C10 的目标选择器本体，Task 9 打开 options 的 chip family 后同理须删，否则配方的
      `padding: 2px 10px` 赢不过它——**已删除（2026-09 审阅队列改版，见 C10）**）。
- [ ] **更高特异性的 `html[data-theme]` 覆盖块**是否已在发射的同一 commit 里删除：
      `options.css:1325/1326/1359`（`.btn` 的 background/border-color/**color**、hover、focus outline-color，
      §1.3 有表）、`options.css:1187-1196`（`.fg` 字段的三色与 hover 边框，§6.2 有表）。
      漏删的症状是「新 token 发射了、门也绿、13 套预设下毫无变化」——死代码，不是通过。
- [ ] 有没有 `!important` 参与这场级联？（popup `.del-btn` 的
      `border-color: var(--pp-danger) !important` 曾是 popup 豁免的成因之一，2026-08-07 随该按钮
      迁到 `class="btn danger"` 一并删除；`.del-confirm-popover` 系的另外三个 `!important` 随那套
      弹层退休消失。popup.css 现已无按钮相关 `!important`——这一条继续问的是**下一个**。）

---

## 附录 B：emil Review Format 自查

按 emil-design-eng 的 Review Format 对本规范里的动效/状态条目过一遍。左列是**规范起草时被否掉的写法**
（多数是三表面某处的现状），右列是本规范的规定。

| Before | After | Why |
| --- | --- | --- |
| `transition: background 150ms, border-color 150ms, color 150ms, transform 150ms` + `:active { scale(0.97) }`（`library.css:120/124` 现状） | 同一行删掉 `transform 150ms`，`:active { transform: scale(0.97) }` 保留 | 按压必须瞬时读出；`a373dbd` 的「press must read instantly」适用于整个 `.btn` 族，不止 options |
| `:active { transform: translateY(1px) }` 作为唯一按压（`options.css:346`、`library.css:945`） | `:active { transform: scale(0.97) }` | 1px 纵向位移在 200px 宽 / 20–26px 高的扁按钮与图标方块上读不出来；scale 与尺寸成比例 |
| 可点行没有 `:active`（`.notes-sib` 在 `a373dbd` 之前） | `:active { background: color-mix(--fg 9%, --bg); transition-duration: 0s }` | 每个可按压元素都要对按压有回应；行元素用背景加深而非 scale（scale 会缩放子元素并糊掉行文字） |
| `transition: all <t>` | 逐属性列出：`transition: background 150ms, border-color 150ms, color 150ms` | `all` 会把未来新增的任何属性也拖进过渡，包括 layout 属性 |
| 入场动画 `transform: scale(0)` | `transform: scale(0.95)` + `opacity: 0` | 现实里没有东西从虚无中出现；`scale(0)` 读起来像凭空冒出 |
| `ease-in` 用于 UI 状态变化 | 颜色/hover 用默认 `ease`；入场/退场用 `--ease-out: cubic-bezier(0.23, 1, 0.32, 1)` | `ease-in` 起步慢，恰好延迟了用户最盯着的那一刻；仓库已有的 `--ease-out`/`--ease-in-out` 就是 emil 推荐的强曲线 |
| 时长 >300ms 的 UI 过渡 | 状态过渡 150ms（`--motion-state`）、弹层入 140ms / 出 100ms（`--motion-pop` / `--motion-pop-out`），规范上限 200ms | UI 动效应当停在 300ms 以内；仓库现值已经合规，本规范只是把上限写死防新增 |
| 改几何的 `:hover` 不带 media query | `@media (hover: hover) and (pointer: fine)` 包住（只改颜色的 hover 不包） | 触摸设备上 `:hover` 点完就 latch，按钮会停在抬起态（`popup.css:2067` 注释记录的实际踩坑） |
| 弹层 `transform-origin: center` | 保持现状：`.confirm-popover` 锚在触发钮上，其入场配方本战役不动 | 原点感知对锚定弹层是对的，但本战役不碰 confirm-popover 的动效形态（§0 豁免），此行仅作核对未发现问题 |
| `:disabled` 对比度不足被当成缺陷「修」 | 对比度断言跳过 `:disabled` | WCAG 1.4.3 豁免禁用控件；`opacity: 0.45` 同时压前景背景是刻意的失能信号 |

**2026-08-05 融合控件批次追加**（§8；左列是本次改掉的现状）：

| Before | After | Why |
| --- | --- | --- |
| 焊死的分段上保留 `.btn:active { transform: scale(0.97) }` | `transform: none` + 背景加深 10%、`transition-duration: 0s` | 缩放一颗与邻居共边的格子会在接缝处撕开一条缝再合上——按压反馈本身制造了一个视觉故障。改用 §3.2 已有的行按压语言（背景加深、瞬时），不新造第三种 |
| 环画在内部件上，靠 `outline-offset` 调远近 | 环画在容器上（`:focus-within`） | 内部件的环尺寸等于内部件，不等于用户看到的那颗控件；且相邻件的不透明底色会把它盖掉。调 offset 只是把「盖掉多少」挪一挪，改不了「环框错了对象」 |
| focus 后立刻读 computed style 判断有没有环 | 聚焦 → 等过渡结束 → 再读 | `transition: box-shadow 150ms` 让 t=0 的 computed 值是 `none` 的插值（透明零尺寸阴影），看起来就是「没有环」。这条不是美学，是本批次调试时真的据此误判过一轮 |
| 脚本 `.focus()` 后断言「内部件不画 outline」 | 先发一次真实按键，再 `.focus()` | Chromium 只在键盘模态下让 `<button>` 匹配 `:focus-visible`。少了这一步，这条断言在任何实现下都通过——是一条永远为真的假断言 |
| 主题覆盖块里与基类同值的声明「可以顺手删掉」 | 先量特异性再删；本次实测不可删 | popup `html[data-theme] .login-body .key-toggle { background: transparent }` 看着是基类 `background: none` 的重复，实际压制的是 `html[data-theme] .login-body button` 的 `--pp-bg2`。删掉后 13 套预设下眼睛图标后面出现不透明方块（dracula/terminal 实测） |

---

## 附录 C：与现状的差异台账

本规范相对三份 CSS 现状的**可见变化**逐条在此登记。施工任务（Task 9 / 10）按此核销；用户过目点看这张表。

| # | 位置 | 现状 | 规范值 | 可见变化 | 排期 |
|---|---|---|---|---|---|
| C1 | `.btn`（opt + lib） | 无 `color`，`line-height: normal`，高 ≈24px；opt 默认浅色态边框是裸字面量 `#999`（lib 早已是 `var(--lib-border, #999)`，`--lib-border` 一直有定义，`#999` fallback 从未真正生效，故 lib 默认态边框无变化） | `color: var(--{ns}-btn-fg)`，`line-height: 16px`，高 26px；边框统一走 `var(--{ns}-border)` | 暗色主题下文字与图标**从不可见变为可见**（核心缺陷）；高度 +2px；zh-CN 与 en 下高度不再有差；**opt 默认浅色态边框 `#999`→`#ccc`**（本行记录 C1 当时的 `--opt-border` 默认值改动，变淡一档；该默认值后被 design-uplift Task 16 的 borderToAA 派生取代为 `#8a8a8a`——现状以 `options.css` 的 `--opt-border` 实际值为准，本条只保留历史对照，不代表现状），lib 默认态边框无可见变化 | 本战役 |
| C2 | `.btn-sm`（opt + lib） | 高 ≈19px（字体相关） | `line-height: 14px`，高 20px | +1px，且不再随字体族浮动 | 本战役 |
| C3 | `.vocab-batch-bar input`（lib） | `padding: 4px 8px` / 12px，高 ≈24px | `padding: 2px 8px` / 12px / `line-height: 14px`，高 20px | 批量条输入框 −4px，与同行按钮齐平（缺陷 2 核销） | 本战役 |
| C4 | `.btn:active`（opt） | `translateY(1px)` | `scale(0.97)` | 按压反馈换形态，仍瞬时 | 本战役 |
| C5 | `.btn:active`（lib） | `scale(0.97)` + 150ms 过渡 | `scale(0.97)` 无过渡 | 按压变利落 | 本战役 |
| C6 | `.vocab-stat-chip:active`（lib） | `translateY(1px)` | `scale(0.97)` | 同 C4 | 本战役 |
| C7 | `.btn-ic`（lib） | 仅 4 处容器限定规则 | 全局基础规则 + 宿主 `gap: 4px` | 详情面板按钮的图标**从基线对齐变为居中对齐**（缺陷 5 核销）；四条窄例外删除 | 本战役 |
| C8 | `.vocab-group-chip`（lib） | `padding: 0 4px` + `radius-full`，字号继承、高度由行盒自撑（≈13–14px） | `padding: 2px 10px` + `line-height: 14px`，高 18px | 文字不再贴边（缺陷 3 核销）；高 +4~5px。字号仍继承容器，本规范只钉 line-height | 本战役 |
| C9 | `.vocab-stat-chip`（lib） | `padding: 1px 8px`，无 `line-height` | `padding: 2px 8px` + `line-height: 14px` | 高 18→20px（定律 3 + 行盒钉死） | 本战役 |
| C10 | `.tag-gov-kind-badge`（opt） | `padding: 2px 6px` + `radius-full`，高 ≈16px、有效半径 ≈8px | `padding: 2px 10px` + `line-height: 14px` | 水平内边距 +4px（定律 2：6px < 8px 现状违规）、高 +2px | 本战役；**已退役（2026-09 审阅队列改版）**：类型改为 muted 文字，options 的 chip 目标换成 `.tag-gov-chip-face`（§5.2 selectable） |
| C11 | `.tag-item`（pp） | `padding: 1px 8px` / `line-height: 18px`，有效半径 10px | `padding: 2px 10px` / `line-height: 14px` | 标签 chip 高 −2px、水平 +2px（定律 2、3 现状均违规） | **记账**：popup 本战役以颜色补课为主；由 Task 9 判定是否属「小幅修正」范围，不做则留在本表 |
| C12 | `.btn.danger`（opt + lib） | `color: var(--{ns}-danger)` | `color: var(--{ns}-danger-quiet-fg)` | 红色前景被推到对 btn-bg / bg / panel 三背景达标，个别主题下红色会略偏 | 本战役 |
| C13 | 详情面板删除钮（lib） | `.btn.btn-sm.danger`（常亮红字红边） | 追加 `ghost` chrome | **两半均已交付（Task 10，一次 fix round 后）**：`library-vocab.js:513`/`library-notes.js:405` 的 `class` 追加 `ghost`（`#vocab-batch-delete`/`library.html:122` 不在 §4.5 点名范围内，**保持 quiet 非 ghost** 不动）；`.btn.danger` 同时接住 quiet 前景 token。**geometry/chrome 也变了**：静息态背景/边框归零，按钮从"带底带边的红色药丸"变成正文里一段红色文字+图标，14 套预设下**全部**可见变化（与颜色是否恰好在 AA 派生下改变无关，chrome 移除本身就是可见变化）；`.notes-detail-delete.is-error` 的失败标记（`box-shadow: inset 0 0 0 1px`）在透明底上实测仍清晰可辨（真机截图核验，见 task-10-report.md） | 本战役 |
| C14 | `.confirm-popover .confirm-yes`（opt + lib） | `color: var(--{ns}-panel)` | `color: var(--{ns}-on-danger)` | 前景从未审计的借用值换成派生值，个别主题下会变 | 本战役 |
| C14b | `.confirm-popover .confirm-yes:hover`（opt + lib，**无预设明暗态**） | 底色压深（`options.css:1330` `#a00` / `library.css:208` `var(--lib-danger,#a00)`） | 底色不变，只加 `inset 0 0 0 1px var(--{ns}-on-danger)` 环 | 默认表面的确认钮 hover **失去底色加深**，改成与 13 套预设一模一样的 inset 环（预设块 `options.css:1336` / `library.css:214` 现在就是这么做的）。是三表面收敛，不是新行为 | 本战役 |
| C14c | `.confirm-popover .confirm-yes` 边框（**仅 opt 默认亮色态**） | `border-color: #a00`（裸字面量，比 `background: #c00` 深一档，给按钮描一圈细边） | `border-color: var(--opt-danger)` = `#c00` | 边框与底色变成同一个值，视觉上"消失"——按钮从有细描边变成纯色色块。**library 无此变化**：其手写版本迁移前就已经是 `border-color: var(--lib-danger, #a00)`（`--lib-danger` 恒定义，`#a00` fallback 从未真正生效），迁移前后 border-color 取值不变 | 本战役 |
| C15 | `color-scheme`（lib） | 全文零声明 | `:root` + 每暗色主题块 | library 的原生滚动条 / `<select>` 弹层在暗色主题下**首次**变暗 | 本战役 |
| C16 | `--pp-tag-bg` / `--pp-tag-fg` | 直取 palette，无 AA 校正 | 由 `--pp-chip-bg` / `--pp-chip-fg` 取代，旧名退役 | 个别主题下 popup 标签 chip 配色会变 | 本战役 |
| C17 | `html[data-theme] .btn` 三条（`options.css:1325/1326/1359`） | 存在，特异性 (0,2,1) 赢过配方 | 删除 | 无独立视觉变化（配方接管同样的值），但**不删则 `--opt-btn-fg` 在 13 套预设下全是死代码**。与发射同 commit | 本战役 |
| C18 | `html[data-theme] .fg` 字段两条（`options.css:1187-1191`、`1192-1196`） | 存在，同上 | 删除 | themed 态字段的三色与 hover 边框改由配方供给；hover 边框值从 `--opt-fg-muted` 变成 `color-mix(input-border 55%, fg)`，暗色主题下描边会略淡 | 本战役 |
| C19 | `.opt-error` background（opt，默认态 + 13 套主题） | 硬编码字面量：默认态 `#fff0f0`（不透明浅粉），13 套主题态恒为 `rgba(220,80,80,0.08)`（与主题无关的固定半透明红，从不跟随各主题 danger 色相） | `color-mix(in srgb, var(--opt-danger) 8%, var(--opt-bg))`，删除 `--opt-danger-bg` 这个从未在任何主题块定义过的孤儿 token | 默认态从纯浅粉变为计算色（Chromium 实测 `rgb(255,240,240)`→`color(srgb 0.948 0.884 0.866)`，极接近，肉眼几乎无差）；13 套主题态**首次**随各自 danger 色相变化，不再是恒定的通用红 tint（14 态全部实测变化，见 task-12-report.md 计算样式矩阵） | 本战役 |
| C20 | `--opt-bg` / `--opt-panel` 默认浅色值（opt，composer DEFAULT_LIGHT） | 手写 `:root` 各给了一个通用猜测值：`--opt-bg: #fff`（与 `body` 实际渲染的 `#f5f5f0` 不符）、`--opt-panel: #fafafa`（与 `.panel` 实际渲染的 `#fff` 不符） | 移入 composer `DEFAULT_LIGHT`：`bg: #f5f5f0`（= body 真实值）、`panel: #ffffff`（= .panel 真实值） | **round 3 重写，列全全部消费点**（`grep -n "var(--opt-panel)\|var(--opt-bg)" options.css` 逐条核对，排除 `html[data-theme]` 覆盖块——那些只在主题态生效，不受默认值改动影响）：`--opt-panel` 默认态背景 `#fafafa`→`#fff` 波及 16 个消费点——`.panel`、`.sync-local-only`（9% 混色基准）、`.backup-import-preview`/`.backup-import-result`、`.accordion-header:hover`、`.saved-theme-btn.active`/`.theme-preset-btn.active`（前景色）、`.theme-preset-btn.active::after`（描边）、自定义 select 弹层的 `scrollbar-color` 第二值、`.confirm-popover`、`.theme-name-popover`、`.preset-preview-section summary`、`#wayback-log`、`.wayback-perm-tip`、`.tag-gov-group-row`、`#tag-gov-progress`、`.vocab-disclosure > summary:hover`、`.vocab-drive-fields`；`--opt-bg` 默认态 `#fff`→`#f5f5f0` 波及（除 `body` 本身这个角色的第一持有者外）：`.opt-error` 的 `color-mix`（已在 C19 单独登记）、`.btn.ghost:hover`/`.btn.danger.ghost:hover` 的 `color-mix` 混色基准（6-8% 混色下差值低于计算样式矩阵探测阈值，未在矩阵里单独出现但逻辑上同样波及）、自定义 select 弹层背景 `::picker(select)` | 本战役 |
| C21 | `--opt-save` 默认浅色值（opt，composer DEFAULT_LIGHT） | 未定义（仅 13 套主题各自有值），两处消费点各自发明了不一致的 fallback：`.save-status` / `.auto-save-hint.saved` 用 `#080`，`.et-test-status.ok` 用 `#1a7f37`（借的是 github-light 主题的真实值） | `save: #1a7f37`（与 `#f5f5f0` 页面背景对比度 4.65:1，`#080` 仅 4.25:1，不达 AA） | `.save-status` / `.auto-save-hint.saved` 默认态文字色 `#080`→`#1a7f37`（实测），柔和的 GitHub 绿而非饱和终端绿 | 本战役 |
| C22 | `--opt-warn` 默认浅色值 + `field-warn`/`.tnp-overwrite` 消费点（opt，composer DEFAULT_LIGHT + `--opt-warn-soft` 退役） | `--opt-warn` 未定义默认值，且 flexoki-light/dark 两套主题从未给它赋值（`.et-test-status.warn` 等消费点在这两套主题下读到的其实是未定义→初始值，非视觉 bug 但角色不完整）；`.field-warn` / `.tnp-overwrite` 另开了页面局部 `--opt-warn-soft`，恒为 `#b85c00`，从不随主题变化；`.overlay-byte-counter.warn` / `.sync-local-only` 各自的 fallback 文本还有 `#d97706` / `#e08040` 两个不一致的值 | `warn: #9a6700`（github-light 同款，对默认 `#f5f5f0` 背景 4.45:1，未达 4.5——见下方说明，本任务未重新派生这个值）；flexoki 两套主题在 `pilots/flexoki.tokens.json` 补上 `ui.options.light/dark.warn`；`--opt-warn-soft` 删除，全部消费点裸消费 `var(--opt-warn)` | 默认态：`.field-warn` 文字色 `#b85c00`→`#9a6700`，`.overlay-byte-counter.warn` `#d97706`→`#9a6700`（实测）。13 套主题态：`.field-warn` / `.tnp-overwrite` **首次**随主题变色（此前恒为 `#b85c00`，14 态全部实测变化）；flexoki 两套主题下 `.et-test-status.warn` 等**首次**拿到属于自己的 warn 色，此前读到的是未定义初始值。**round 3 修正**：flexoki-light 的 warn 值最初填的是该主题 palette 里现成的 `#AD8301`（`tag-fg` 角色），真机复审量出对 `--opt-panel`(`#F2F0E5`) 只有 **3.05:1**、对 `--opt-bg`(`#FFFCF0`) 只有 3.39:1——14 态里唯一不过 4.5:1 的（其余全部实测≥4.45，github-light 对本主题自身双底更是 4.57/4.87）。改用 `fgToAA(#AD8301, panel, 4.5)` 派生的 `#846401`：对 panel 4.83:1、对 bg 5.37:1，双底都过。flexoki-dark 的 `#D0A215` 未受影响（对该主题自身双底早已达标，未改动）。composer `options-chrome.mjs` 里此前声称"两值都对 `#f5f5f0` 过 4.5:1"的注释是假的（save 4.64:1 属实，warn 实测 4.45:1 不过），已改写为如实的对比度数值 + 不改默认态 warn 值的理由说明 | 本战役 |
| C23 | `#opt-custom-css.over-limit` 边框 / `.tag-gov-problem-kind.bad` / `.saved-theme-del`（opt） | 三处四个声明全部是与主题无关的固定字面量：`#c00`（边框/`.bad` 文字/`.saved-theme-del` 背景）、`#fff`（`.saved-theme-del` 文字），13 套主题下恒定不变 | 裸消费 `var(--opt-danger)` / `var(--opt-on-danger)` | 默认态 0 变化（`#c00` = `--opt-danger` 默认值、`#fff` = `--opt-on-danger` 默认值，精确相等）；13 套主题态**首次**跟随各自 danger/on-danger 配色（此前恒定不变），按 spec 判定为许可的修正性变化，非缺陷 | 本战役 |
| C24 | `.overlay-byte-counter` 默认文字色（opt） | `#888`（页面局部字面量） | 裸消费 `var(--opt-fg-muted)`（= `#666`） | 默认态从 `#888` 变 `#666`（实测），与同类次级说明文字（`.panel-foot a` 等）的灰阶统一 | 本战役 |
| C25 | `.kbd-help-chips kbd` 默认背景（opt） | `#f5f5f0`（与 `--opt-btn-bg` 数值巧合相同，语义借用按钮底色） | 裸消费 `var(--opt-input-bg)`（= `#fff`） | 默认态从 `#f5f5f0` 变 `#fff`（实测），与其余输入类控件底色一致 | 本战役 |
| C26 | `.et-field input[type=text\|password]:hover:not(:focus)` 边框（opt）——**round 3 改正**，原表述有误 | 固定字面量 `#9aa0a6`，13 套主题下恒定不变 | `color-mix(in srgb, var(--opt-input-border) 55%, var(--opt-fg))`，与 `.fg select:hover` 完全同配方 | 默认态从 `#9aa0a6` 变为计算值，**只影响两个 `<input>` 选择器**——`.et-field select:hover:not(:focus)` 原本也在同一条规则的选择器组里，但它是死代码：一条特异性相同、源序更靠后的 `.fg select:hover:not(:focus), .et-field select:hover:not(:focus) { border-color: var(--opt-input-border); }` 规则（customizable-select 配方块）从一开始就赢得了 select 分支，round 2 加的 color-mix 从未在 select 上真正生效过。round 3 已把 select 从两处（本条 + 对应的 `html[data-theme]` 覆盖）选择器组里删除，只保留 input。**因此 select 的 hover 边框本次 0 变化**（一直是 `var(--opt-input-border)`，无论主题） | 本战役 |
| C27 | `--opt-border-section` / `--opt-fg-hint` 默认值（opt，手写 `:root`） | 均未定义默认值：`--opt-border-section` 5 个调用点各写各的 fallback（`#e0e0e0`×2 / `#e8e8e8`×2 / `#ddd`×1）；`--opt-fg-hint` 5 个调用点里 4 个写 `#757575`、`.key-toggle` 单独写 `#888` | 补 `--opt-border-section: #e8e8e8;`（取众数，2 个调用点原本就是这个值）、`--opt-fg-hint: #757575;`（取众数，4/5 调用点原本就是这个值），全部调用点裸消费 | 默认态：`.reset-tab-btn` 顶边框 `#e0e0e0`→`#e8e8e8`、`.divider` `#ddd`→`#e8e8e8`、移动端 `.reset-tab-btn` 左边框 `#e0e0e0`→`#e8e8e8`（三处实测变化）；`.key-toggle` 文字色 `#888`→`#757575`（实测变化）。`.panel-foot`/`.accordion-section`（已是 `#e8e8e8`）、`.hint`/`.overlay-meta` 等 3 处（已是 `#757575`）0 diff | 本战役 |
| C28 | `.status-ic.ok` / `.status-ic.bad` / `.et-test-status.err` 默认文字色（opt）——**round 3 补登记**，round 2 报告的 B 类表格漏了这三处的可见变化列 | `.status-ic.ok` 固定 `#2a8a2a`（round 1 里从未有 `html[data-theme]` 覆盖，13 套主题下恒定不变）；`.status-ic.bad` 固定 `#c0392b`（round 1 里已有 `html[data-theme] .status-ic.bad { color: var(--opt-danger, #c0392b); }` 覆盖，主题态早已经由 danger 角色接管，只是覆盖行自己的 fallback 文本是死代码）；`.et-test-status.err` 固定 `#cf222e`（同上，round 1 覆盖行已把主题态交给 danger 角色） | 三处均裸消费既有角色：`.status-ic.ok`→`var(--opt-save)`，`.status-ic.bad`/`.et-test-status.err`→`var(--opt-danger)` | 默认态三处实测变化：`#2a8a2a`→`#1a7f37`、`#c0392b`→`#cc0000`、`#cf222e`→`#cc0000`。`.status-ic.ok` 是这三处里**唯一首次参与主题化**的（round 1 从未被任何 `html[data-theme]` 规则覆盖过，13 套主题下此前恒为 `#2a8a2a`）；`.status-ic.bad`/`.et-test-status.err` 的主题态渲染**不变**（round 1 的覆盖行虽然文本上写的是死 fallback，但两者引用的都已经是 `--opt-danger`，跟本次改动后的裸消费解析到同一个值） | 本战役 |
| C29 | `.preset-btn.used` 边框（popup，14 套主题）——**USER CHECKPOINT 2026-08-04 打回后改正**，替换 Task 16 一审登记的错误方向 | Task 16 一审曾让 `--pp-preset-bd` 跟随派生后的 `--pp-border` 走重（`ui["preset-bd"] = ui["border"]`），`.preset-btn.used` 与未用过的 `.preset-btn` 因此都读重描边——用户真机看到后判定「太夸张，很 low」，当场打回 | `--pp-preset-bd` 与 `--pp-border` 解绑，`preset-bd` 保留 Task 16 前的原始（未派生）palette 值；`.preset-btn.used` 的 `border-color` 从 `var(--pp-border)` 改回 `var(--pp-preset-bd)`，与 `.preset-btn`（未用过）同源。§1.3 补 preset swatch row 豁免（本节上方） | 14 套主题下 `.preset-btn.used` 边框实测变轻（回到战役前观感）；`.preset-btn`（未用过）无变化（`preset-bd` 从未真正被 Task 16 一审的重值污染过，只是 `.used` 单向读错了 token）。`--pp-preset-bd` 自此与 `--pp-border` 数值分道扬镳（战役前二者字节相同） | 本战役 |
| C30 | 预设按钮行整体重设计（popup `.preset-btn`/`.preset-btn.used` + options `.theme-preset-btn`/`.saved-theme-btn`）——**USER CHECKPOINT 2026-08-04，C29 之后用户再次打回**：「有什么更现代优雅的设计吗？或者不光是描边问题，是整个按钮设计的问题」。三版真实渲染变体（色板优先／静默卡片／胶囊分段，`.superpowers/sdd/2026-08-03-design-uplift/preset-variants-report.md`）供用户选定后，本行落地**用户选中的变体 A：色板优先** | popup：1px 描边 + `border-radius: var(--pp-radius-sm)` 小圆角矩形，文字色 `--pp-preset-fg`。options：`.theme-preset-btn`/`.saved-theme-btn` 继承 `.btn` 的 1px `--opt-border` 描边 + `radius-md`；`.active` 态整底反色填充（`background: var(--opt-accent); color: var(--opt-panel)`）+ 边框描边框 `--opt-preset-active-border` + 一个 `::after` 伪元素用两条边框画出的 4×8px 打勾图标，需要专门的 20px 左内边距为打勾腾位置 | 两侧均改为**无边框圆角药丸**（`border: none; border-radius: var(--{ns}-radius-full)`），静息态填充改为轻量 accent 色调（`color-mix(in srgb, var(--{ns}-accent) 10%, var(--{ns}-panel/bg))`），标签前追加一枚 `::before` accent 色圆点——**popup** 跨主题同源 `var(--pp-accent)`（tag 预设无「该 tag 自身颜色」这个概念，圆点只是「当前主题强调色」的装饰，没有专属色可取）；**options 圆点是每个预设自己的强调色**（2026-08-05 修正，替换首版「全部圆点同色」的处置——首版判定「options 无现成每预设取色源」不成立，权威源就是 theme factory 的 pilots：`composers/options-chrome.mjs` 的 `composeOptionsThemes` 循环里已经为每个 `POPUP_THEME_MAP` 条目算出 `--opt-accent` 的最终值 `map.accent`（含 pilot `ui.options.<mode>` 覆盖后的真值——catppuccin-latte/solarized-light 两家都在这层覆盖过 accent，若只读派生前的 palette 原值会取到错误颜色），新增 `SWATCH_SOURCE_BY_BUTTON_KEY` 表把 options.html 每颗 `.theme-preset-btn` 已有的 `data-theme` 属性值映射到取色的 `POPUP_THEME_MAP` id（自适应伞值 flexoki/solarized/catppuccin 固定取其 light 态、不随页面明暗切换——圆点是静态身份标记不是实时预览，一种取法比"跟随当前模式"更好推理），在 `composeOptionsThemes` 尾部追加 11 条 `.theme-preset-btn[data-theme="X"] { --variant-swatch: <accent>; }`，落进 `@generated:ui-themes` 区（无需新开区，`apply-ui-themes.mjs` 的 `spliceRegion` 是纯文本替换，不校验区内规则形状）。`--variant-swatch` 默认值 `var(--opt-accent)` 挂在手写基类上（"None" 预设与 `.saved-theme-btn` 落这一档，二者都没有可取的预设身份色），生成区规则靠属性选择器 `(0,2,0)` 天然赢过基类 `(0,1,0)`，不依赖源序。12 个真实色值全部落在生成区文本里，`tests/ui-contract-tests.mjs` 的 hex/rgba 零容忍门只扫手写区（`countBareHex` 按 `@generated` 标记整段切掉），故不触发；hover 态填充加深（沿用既有 `--pp-preset-btn-hover-bg`/`--pp-drop-hover`；options 新增 `color-mix(accent 18%, panel)`）；**唯一真正的「选中」态**（options 的 `.active`，popup 的 `.used` 语义是「已插入」而非「选中」，维持低调不借用环）删除整底反色 + 打勾图标，改为 accent 淡色底 + `color: var(--opt-accent)` 加粗文字 + **2px accent 描边环**（`outline: 2px solid var(--opt-accent); outline-offset: 2px`，环在 border-box 外侧，不贴文字）。按压/焦点语言：popup 新增 `:active { transform: scale(0.97) }`（此前该行零按压反馈）+ focus-visible 去掉死代码 fallback 字面量 `#4477bb`；options 两个都是 `.btn`/`.btn-sm` 的既有类，`scale(0.97)` 按压与 `outline: 2px solid var(--opt-accent)` 焦点环**直接继承**，未新写规则 | popup 14 套主题下：矩形小圆角→无边框圆角药丸，追加圆点，`used` 态圆点用 `currentColor` 淡化（不新增 token，随文字色 `--pp-used-fg`/`--pp-fg-hint` 走）。options 14 套主题下：`.theme-preset-btn`/`.saved-theme-btn` 从「有边框方角按钮，选中态整底反色+打勾」变为「无边框药丸，选中态淡色底+加粗文字+描边环」——check-tick 消失，`padding-left: 20px` 让位给 `gap: 6px` 的 flex 圆点布局；由于新底色/文字都是对 `--opt-accent`/`--opt-panel` 的 `color-mix()`/裸消费（两者本就随主题反应），`html[data-theme]` 原本单独为 `.active` 写的 opt-panel/opt-bg 互换覆盖块整块删除，13 套主题下**一套规则跑通**，不再需要每主题覆盖。四个描边 token（`--pp-preset-btn-bd`/`--pp-preset-bd`/`--pp-preset-btn-used-bd`/`--opt-preset-active-border`）的**消费侧**已清空；前三个是 popup `@generated:ui-themes` 区（composer 产出）的 token，落地本行时未动 composer/pilots，故它们在生成产物里仍然存在但已无消费者（不触发任何现有门禁——`auditOrphanTokens` 只查 `*-fg`/`on-*` 形状，`--pp-preset-bd` 不匹配；`COMPONENT_PAIR_SPEC` 从未登记过它），留作后续若有人清理 composer 时的已知可删项；`--opt-preset-active-border` 是 options 手写 `:root`（非生成区），已直接删除定义。**2026-08-05 追加（销号收尾）**：controller 复核指出"同色圆点"违背色板选择器本意后，本行追加两处 fix——① `composers/options-chrome.mjs` 新增 `SWATCH_SOURCE_BY_BUTTON_KEY`，在 `composeOptionsThemes` 尾部为每个 `.theme-preset-btn[data-theme="X"]` 生成专属 `--variant-swatch` 规则（见本表上方"options 圆点是每个预设自己的强调色"一段的完整机制记录）；② `--pp-preset-bd` 完成真正的销号——`popup-chrome.mjs` 的 `emitPp` 发射列表移除 `"preset-bd"`，composer 不再产出该声明，`sync-all.mjs` 重跑后 14 套主题 `popup.css` 里的 `--pp-preset-bd: ...` 行随之从 `@generated:ui-themes` 区消失（`diff-all --strict` 3892/3892 0 diff、`css-region-audit` PASS 验证一致，`_ui-derive.mjs` 仍内部计算 `preset-bd` 供 options/library 共享调用，但 popup 侧不再选它入 map，无消费者也无发射）。`--pp-preset-btn-bd`/`--pp-preset-btn-used-bd` 两项本就不在 `emitPp` 的 key 列表内，从未被 composer 产出过，措辞不受影响。至此本行记录的四个边框 token 在消费侧与生成侧均已清空 | 本战役 + 2026-08-05 断点续跑收尾（正式实现，preset-variants-report.md 附「正式实现」+「断点续跑」两节） |
| C31 | `--{ns}-chip-bg` 派生（options + library，`_ui-derive.mjs`/`options-chrome.mjs`/`library-chrome.mjs`）——vocab-group-inspect-report.md 2026-08-05 Finding 2：`.vocab-group-chip`（library）与 `.tag-gov-kind-badge`（options）共享同一条派生，9/13 pilot 的 `tag-bg` 是字面 `transparent`，composer 曾 `map["chip-bg"] = palette["tag-bg"]` 原样照抄，把这个字面量直接发射进 `@generated:ui-themes`——`chip-fg` 一侧的对比度检查用 `resolveOpaqueBg` 把它复合到 panel 上算分（读得到分），但**发射出去的 `--{ns}-chip-bg` 本身仍是裸 `transparent`**，两道门都测不到"这套主题的 chip 药丸没有背景"这个缺口（真机实测 dracula 的 `.vocab-group-chip` 只剩绿字，无药丸边界） | 新增 `resolveChipBg(raw, accentRgb, panelRgb)`（`_ui-derive.mjs`）：非透明色照抄；8 位 alpha 走既有 `resolveOpaqueBg`；字面 `transparent`（或任何非色值）改为 `mix(panel, accent, 0.10)`——与两份 `DEFAULT_LIGHT.chip-bg` 注释里"10% accent 混 panel"的既有公式完全一致（数值反推验证：options `#e8edf4`/library `#e8f1fd` 都精确对得上）。`chip-fg` 的对比度检查复用同一个 RGB，不再独立调用 `resolveOpaqueBg` 二次派生 | 9 套主题（catppuccin-latte/mocha、modern-card、github-light 4 家 tag-bg 本就是实色，0 diff）的 `--opt-chip-bg`/`--lib-chip-bg` 从字面 `transparent` 变为对应主题的浅色调（如 dracula `#2c3641`、terminal `#142914`）；`chip-fg` 数值联动微调（同一 RGB 重算，多数主题变化 <0.1 对比度）。`sync-all.mjs` contrast-audit 验证 14 主题 `chip-fg vs chip-bg` 全部 OK（此前 9 套是"读 panel 复合值算分，实际渲染看不见"的假绿） | 2026-08-05 vocab-group 修复 |

| C32 | 融合控件全类清查与统一修复（`.vocab-group-unit` ×2 + `.vocab-sort-seg`（library）、`.key-wrap` ×19（options）、`.secret-field`（popup））——**USER CHECKPOINT 2026-08-05，分组行第四次打回**：「focus 环钻到 + 按钮底下；不聚焦时是三种边框风格拼起来的」，并点明「同类型的问题肯定不止这一处」。三表面全类清查见 §8.5 | **`.vocab-group-unit`**：容器零 chrome，输入框自带 `--lib-input-border` 1px 边框 + 圆角 + 底色，两颗步进钮是 `.btn.btn-sm`、自带 `--lib-border` 1px 边框——实测默认表面 `rgb(213,213,218)` vs `rgb(144,144,159)`，**同一颗 215px 控件里两道接缝是两个颜色两种粗细**；focus 环 `outline: 2px solid accent; outline-offset: 1px` 画在**输入框**上，实测右边缘距容器右缘还差 53px（批量条）/ 158px（详情面板），后半截直接钻进两颗按钮的不透明 `.btn` 底色下面。**`.vocab-sort-seg`**：同形，且**分隔线颜色由 `aria-pressed` 驱动**（选中格 `border-color` 混 45% accent），点一下排序方向，接缝就换个颜色。**`.key-wrap` / `.secret-field`**：律 1 本就满足（只有输入框画 chrome），但眼睛钮自绘 2px 环，实测越过字段右边框 1px（options）/ 1px + 顶部 2px（popup） | 三者统一到 §8 配方：容器唯一持有 border/radius/background + `overflow: hidden` 裁角；内部件 `border: 0`、`border-radius: 0`、`background: transparent`、`outline: none`；分隔线单色 1px 由内部件 `border-left` 提供；focus 环走 `:focus-within` 画在容器上（字段型用 `--lib-focus-bd` + `--lib-focus-ring`，按钮组型用 `outline: 2px solid accent; offset 2px`）；内部件按压 `transform: none` + 背景加深瞬时（律 4）。`.key-wrap`/`.secret-field` 只改律 2：`:focus-within` 把环画到输入框（= 单元视觉框），眼睛钮改 ghost 底色标示当前段 | **library**：分组行与排序段在 16 套主题下**全部**可见变化——静息态从「三段拼接」变成单边框胶囊（步进钮的独立边框与圆角消失，接缝统一到 `--lib-input-border` / `--lib-border` 单色 1px）；focus 态从「半截环」变成包住整颗控件的柔光环/描边环；步进钮 hover 从整颗 `.btn` 换底变成 6% ghost 混色，按压从 `scale(0.97)` 变成 10% 背景加深（缝隙不再被撑开）。步进钮前景 `--lib-btn-fg` → `--lib-fg`（同一底色下派生正确的那个，见 §8.3）。**详情面板实例另有一处布局修正**：它是 `flex: 1 1 200px` 解析到 320px 的弹性项，而内容只用 215px——容器加上 chrome 之后那 105px 空白会显形成「`-` 之后还有一截空胶囊」，故给内部输入框补 `flex: 1 1 auto` 吸收余量（批量条实例本就有 `flex: 1 1 120px`，无变化）。排序段的选中格填充保留（那是选中态本身，非 chrome），但其 `border-color` 覆盖删除。**options**：19 个密钥字段的眼睛钮 focus 从 2px accent 环变成 10% ghost 底色 + 字段整体亮环；`html[data-theme] .key-toggle:focus-visible { outline-color }` 随之删除（基类已 `outline-style: none`，它变成死代码）。**popup**：`.secret-field` 同上。**popup 的 `html[data-theme] .login-body .key-toggle { background: transparent }` 必须保留**——施工中一度当作基类重复项删掉，实测 dracula/terminal 下眼睛图标后面立刻出现一块不透明 `--pp-bg2` 方块：它压制的是两行之上的 `html[data-theme] .login-body button`（(0,3,1) 赢 (0,2,2)），不是重复声明；新加的 focus 规则改用 `.login-body .secret-field .key-toggle:focus-visible` (0,4,0) 取胜，而不是靠删它让路 | 2026-08-05 融合控件清查 |

| C33 | 融合控件第五轮：图标居中 + rest↔focus 状态稳定（`.vocab-group-unit`、`.vocab-sort-seg`、`.key-wrap` ×19、`.secret-field`、`.tags-input-wrap`）——**USER CHECKPOINT 2026-08-05，第五轮打回**：加减号视觉不居中；`.secret-field`/`.key-wrap` 聚焦时「底色变白、眼睛图标偏移、眼睛段看着独立不融合」。同时下达方法整改令：禁止再手造配方，移植成熟参考实现（见 §8.3 出处表，Primer CSS + Pico.css，均 MIT） | **图标**：`.vocab-group-step` 用 `display: inline-grid; place-items: center`，而 `shared.js:112` 的 `setBtnIcon` 恒发射空 label span → 实测 `grid-template-rows: 14px 0px`，图标偏上 **2.00px**（批量条那对是静态单子节点 HTML，`18px`，从来不偏——同 CSS 不同 DOM，所以只有 JS 构建的那对出问题）。**底色**：`popup.css` 的 `.login-body input:focus` / `.tags-input-wrap:focus-within` 及各自 themed 分身在聚焦时把底换成 `--pp-input-focus-bg`，实测默认表面 `rgb(238,241,245)`→`rgb(255,255,255)`、terminal `rgb(17,17,17)`→`rgb(13,26,13)`。**眼睛段**：`.key-toggle:focus-visible` 画 10% ghost 填充（实测 options `color(srgb 0.92 0.92 0.92)`、terminal `color(srgb 0.08 0.16 0.08)`），一块不透明色块浮在字段上 | 图标：删 `inline-grid`/`place-items`，继承 `.btn` 的 `inline-flex` 居中并加 `gap: 0`（`.btn` 自带的 4px gap 会为空 span 留位、把图标左推 2px）。同一处理同步给 `.vocab-sort-btn`（它今天不暴露该差异，但共享形状可防复发）。底色：四条聚焦规则一律去掉 `background`（`--pp-input-focus-bg` **token 保留**——它仍派生 `--pp-focus-bd`，也仍填充非融合的普通输入框）。眼睛段与步进段的焦点标示改为 `box-shadow: inset 0 -2px 0 var(--{ns}-accent)` 内嵌下划线；ghost 填充移到 hover（`.key-toggle:hover` 新增，此前只改文字色） | **library**：详情面板两颗步进钮图标下移 2px 归正（16 主题；批量条那对本就正确，无变化）；步进/排序段的焦点标示从 10% 灰底改为 2px accent 下划线；排序段原先「选中+聚焦」加深填充的那条规则删除（改由下划线叠在选中填充上区分，四种组合仍可辨）。**popup**：`.secret-field` 与 `.tags-input-wrap` 聚焦时**不再变底色**（14 态全部可见变化——这是用户点名的那条）；眼睛钮新增 hover ghost 底、焦点改下划线。**options**：`.key-wrap` ×19 同上；眼睛钮新增 hover ghost 底。**未改**：`.field > input:focus`、`.search-field:focus` 两处普通输入框仍保留聚焦变底色——它们不是融合控件，不在律 6 管辖内，动它们属范围外 | 2026-08-05 第五轮 |

| C34 | 融合控件第六轮：内部件焦点环归一 + 眼睛右缘细线消除（`.key-toggle` ×2 家、`.vocab-group-step`、`.vocab-sort-btn`）——**USER CHECKPOINT 2026-08-05，放大截图后两项**：① 对内嵌下划线的反应是「是什么？？？」——自造视觉词汇不成立；② 眼睛与胶囊右缘之间有一条微弱竖线，浅色与 terminal 都能看到 | 两项**同一个根因**：C33 引入的 `box-shadow: inset 0 -2px 0 var(--{ns}-accent)`。下划线本身是发明出来的词汇，用户读不出含义；而同一条 inset 阴影在分数定位的小盒上还会沿右边缘漏出**一列设备像素**——3x 采集图逐列扫描实测：terminal 聚焦态 x=1957 为 `rgb(25,77,25)`（暗 accent），**同一列在静息态是 `rgb(17,17,17)` 纯背景**，即该细线只在聚焦态出现，位置正好是眼睛钮右边缘、距胶囊边框 3 CSS px | 四处一律改用 §7.3 的 button 焦点环并以负 offset 收进自己的盒内：`outline: 2px solid var(--{ns}-accent); outline-offset: -2px`（两家 `.key-toggle` 另加 `border-radius: var(--{ns}-radius-sm)` 让环是圆角）。`outline` 不产生阴影几何，两个缺陷同时消失。§8 律 6 与 §8.3 配方同步改写，并把「不要自造第三种视觉词汇」写进条文 | 四处内部件聚焦态在 16 套主题下全部可见变化：下划线 → 收在盒内的 2px accent 圆角环；眼睛右缘的细线消失。**取证**：`screens/state-matrix/zoom-eye-200/` 的 200% 裁剪 + 逐列像素扫描——修后 `focus-input` 态该列恢复为纯背景 `rgb(17,17,17)`，`focus-adornment` 态该列是满强度 `rgb(51,255,51)`（即刻意的环，不是 1px 残影）。静息/hover 态本就无细线（修前即已实测确认），故不受影响 | 2026-08-05 第六轮 |
| C35 | **Soft Fill 全量铺开：静息去线框 + 填充分离派生**（三表面 × 14 主题块） | 控件静息态靠 `--{ns}-border`（Task 16 起为 3:1 派生值）画一整圈框；填充与宿主表面常常同色——实测 options 的 `btn-bg` 在 6/14 块里与自己的 `panel` 逐字节相同，library 在 **14/14** 全同，`input-bg` 5/14 全同；popup 根本没有按钮填充角色，`.qbtn`/`.submit-bar button`/`.md-strip-btn` 画的是 `--pp-bg` 或 `--pp-bg2`，后者正是它们所坐的那条 strip | §9 律 1+2：新增 `--{ns}-btn-border` / `--pp-btn-bd` / `--pp-btn-bg` / `--pp-btn-hover` / `--pp-input-bd` 角色，静息 `border-color` 塌陷进填充（`border-width` 保留 1px）；`fillSeparate()`（`_ui-derive.mjs`）把表面 `fg` 混进填充直到对**每个**宿主表面 ≥1.06:1；hover 填充同法重算（旧值对新静息只有 1.00–1.02:1） | 三表面全部主题：控件静息态从「描边 + 与表面同色的填充」变为「无描边 + 可辨填充」。popup 侧另有 14 条 `html[data-theme]` 覆盖规则被删除（它们只是把 `--pp-border` 重新装回控件上，token 塌陷后无话可说）。**下游连锁三处**（由 `contrast-audit` 逮到，非人工发现）：options 默认 `border` `#8a8a8a`→`#858585`、library `#90909f`→`#858596`、popup 默认 `danger-quiet-fg` `#c24343`→`#bd3d3d`——填充变深后旧值分别掉到 2.97 / 2.76 / 4.41，均按原派生公式重算而非 allowlist | 2026-08-05 Soft Fill |
| C36 | **卡片与分节降到发丝级**（options `.panel` / `h1` / backup / wayback / tag-gov / drive 六个盒，library `.notes-card` / `#vocab-lookup-bar`，popup `.quick-actions hr.divider`） | 一律 1px `--{ns}-border`（3:1 结构边）画完整包围框；popup 搜索条上方那条 `hr` 画 `--pp-divider` | §9 律 4：卡片/分节改发丝级 `--{ns}-border-section`，不做包围框；`hr.divider` 的 `border-top-color` 塌陷为 `transparent`（**声明保留**，盒高逐字节不变，间距与字段填充承担分隔；**2026-09-18 回退**：strip 改单色底后这条线重新画 `--pp-divider`，主题态的 transparent 覆盖已删） | 14 套主题下这些容器的边明显变轻；popup 搜索条上方的横线消失。**浮层不动**（`.confirm-popover` / `.theme-name-popover` / `.autocomplete-dropdown` / `select::picker`）——它们盖在无关内容上，那圈边在干实事。**2026-09-18 增补**：popup `.autocomplete-dropdown` 的框改为 `--pp-focus-bd`（开启时输入壳聚焦，壳 + 列表读作一个连续控件；壳底角同时拉直，`.ac-open`），仍是一整圈边——纯靠阴影在 8 套暗色预设下分离度只有 1.05–1.07，terminal 1.006，列表会失去边界 | 2026-08-05 Soft Fill |
| C37 | **列表选中高亮内嵌**（library `#vocab-list` 与 `#notes-list` 两个列表） | vocab 侧 `border-radius: 0` + `margin-inline: 0`（满幅方角，选中行的角切掉列表容器自己的角）；notes 侧已有 `radius-sm` 但 `margin-inline: 0` | §9 律 3：两侧统一 `border-radius: var(--lib-radius-sm)` + `margin-inline: 4px`。accent 条**零成本**——`.vocab-card[aria-current]` 的 `inset 2px 0 0` 是 inset 阴影，跟随 `border-radius` 自动收进带内并跟着圆 | 16 套主题下两个列表的 hover/选中带从满幅色条变成浮在栏内的圆角卡片。选择器**只用类不用 id**（`#vocab-list` 前缀会盖过 `.selected`，反转 `--row-bg` 的既定优先级）。门：render oracle 新增 `insetBand`（2 选择器 × 15 主题 = 30 条，RED 验证实测 30 FAIL）（accent 条随圆角那半句已由 C55 取代：S2 不再画条） | 2026-08-05 Soft Fill |
| C38 | **terminal 逐角色恢复边框**（`pilots/terminal.tokens.json` 的 `ui.popup/options/library.dark`） | terminal 与其他 12 套一起被 Soft Fill 拉平（填充被派生、边框被塌陷），身份丢失 | §9.5：pilot 通道逐角色声明 `btn-bd`/`input-bd`（popup）、`btn-border`/`input-border`（options/library，后者是 terminal 第一次拥有 `ui.library` 通道）。composer 把「声明了该角色的边框」本身当作豁免信号，同一次声明也让该角色的填充保持 pilot 原值。值写 `var(--{ns}-border)` 而非复制字面量（派生一移动，字面量就陈旧——本轮 C35 的三处连锁正是这么坏的） | 与铺开前逐块 diff：三个表面的 terminal 块**只增不改**——原有 token 逐字节相同，新增的每一个都解析成被删掉的手写规则原本画的那个值（`--pp-btn-bg: #111111` = 原 `--pp-bg2`，`--pp-btn-hover: #1a3a1a` = 原 `--pp-drop-hover`，三个 `*-border` 就是原规则点名的同一个 token）。**唯一登记的微差**：`html[data-theme] .md-strip-btn` 的底从 `--pp-bg`(#0a0a0a) 改读 `--pp-btn-bg`(#111111)，与同表面其他按钮统一。几何（圆角/内距）**不豁免**，走 token 阶梯自然生效 | 2026-08-05 Soft Fill |
| C39 | **列表选中带内嵌复检**（library 两个列表）——**USER CHECKPOINT 2026-08-05，网格终审打回**：paper-ink hover 行「左右只空了 ~2px 且圆角不可读，像没对齐」 | C37 落地的是 `margin-inline: 4px` + `border-radius: var(--lib-radius-sm)`。逐像素实测（1x 网格图，paper-ink）：卡片边框 x=24，卡片底色 x=25–28（**4px，规格是达标的**），带起于 x=29——但 **block 方向内距是 0**，带上下贴死卡片边框；且 `--lib-radius-sm` 在 paper-ink/dracula/solarized 是 **2px**。两侧内嵌 + 两侧贴边 = 读作「没对齐」，不是读作「浮起的卡片」；2px 弧在行高的带上 1x 下不成形 | 两个列表统一 `margin: 2px 4px`（**四边**内嵌）+ `border-radius: var(--lib-radius-md)`；同时 `.notes-card` 的边框塌陷为 `transparent`（§9 律 4：行靠间距与填充分层，不靠线）——一个圆角带套在一个圆角描边卡里，是相距 4px 的两条弧，外面那条赢眼睛，这是「内距看着只有 2px」的另一半根因。`border-width` 保留 1px，`.is-error` 仍能零 reflow 画它的红边 | 16 套主题下两个列表的 hover/选中带四边浮起、圆角可辨；vocab 行的外框消失（原 `--lib-border-section` 描边）。**oracle 收紧**见下 | 2026-08-05 网格终审 |
| C40 | **library 顶部 Vocabulary / Notes 改真 tab**（`.lib-tab`）——**USER CHECKPOINT 2026-08-05，网格终审打回**：「现状是带壳按钮，不像 tab」 | `border: 1px solid transparent` + `border-radius: var(--lib-radius-md)` + `padding: 6px 14px`；`:hover` 换 `--lib-btn-hover` 填充；`.active` 换 `--lib-tab-active` 填充 + `--lib-border` 描边。即一颗药丸按钮，选中态靠换底色 | 无壳无填充无圆角：`border-bottom: 2px solid transparent` 常驻（选中只换颜色 → 零位移），`.active` 的下边色改 `--lib-accent`；inactive `--lib-fg-muted`、active/hover `--lib-fg`；`:focus-visible` 用 §7.3 的按钮环（`outline: 2px solid accent; offset 2px`，与本表面其他控件同一套）。**刻意不加 `font-weight`**：13px 标签 400→600 宽约 +4px，每次切换都会把邻座 tab 推开，与下划线自己遵守的零位移律相抵触 | 16 套主题下页头两颗 tab 从药丸按钮变成纯文字 + accent 下划线。下划线**贴在标签自己底下**，没有焊到 `.lib-header` 的底线上（那条线在 tab 行下方 12px = 页头自己的 block padding，够到它要重构页头布局，而 `<h1>` 兄弟需要那个 padding）。**a11y 无需补**：`library.html` 早已有 `role="tablist"`/`role="tab"`/`aria-selected`，`library.js` 的 `_pbpLibApplyView` 同步 `aria-selected` + `.active` + roving `tabIndex`。`--lib-tab` / `--lib-tab-active` 两个 token 就此零消费者，从 `library-chrome.mjs` 的 map 与手写 `:root` 一并销号（同 C30 对 `--pp-preset-bd` 的处置） | 2026-08-05 网格终审 |
| C41 | **焦点语言三表面统一为柔光环**（`popup.css` / `options.css` / `library.css` 手写区 33 处 + 生成区 `.btn` / chip / checkbox 四条配方）——**USER CHECKPOINT 2026-08-06**：以 `#vocab-status-filter` 的表现（边框变色 + 辉光）为基准语言，三表面一起换 | 三套并存的具名配方（`button` 2px 硬环 / `field` 边框+辉光 / `softRow` 1px 芯+辉光），按「控件类型」三选一。同一屏里按钮套硬矩形与字段套柔光环并排出现 | §7.3 重写为**一套语言三种落位**：`bordered`（边框即芯）/ `borderless`（1px accent 芯 + 辉光）/ `inset`（2px focus-bd 芯收进盒内 + `box-shadow: none`）。落位判定两问：先问是不是行/格子（→ inset），再问静息边框是中性 chrome（→ bordered）还是语义边（danger/warn/currentColor，→ borderless） | 三表面全部可聚焦控件的焦点态改观：硬 2px accent 矩形消失，代之以主题自己的 `--{ns}-focus-ring`。**逐主题差异被刻意保留**——terminal 仍是 6px 磷光晕、paper-ink 仍是 `0 0 0 1px` 平环、solarized 仍是 2px 半透明环；配方一律 `var()` 消费两个 token，零展开。渲染门同步：`focusRecipe` 三个名字换成三个落位名，并且**不断言阴影字面量**（只断言「非 inset 且与未聚焦基线不同」——各主题皆真） | 2026-08-06 focus-unify |
| C42 | **分段控件的双层框与点击亮框**（`.vocab-sort-seg`、`.vocab-group-unit` 的两颗步进钮）——**USER CHECKPOINT 2026-08-06**：排序段「点一下就亮个框」「Tab 过去是两层框」 | 两个单元都用 `:focus-within` 在**外壳**画环。`:focus-within` 没有键盘门控（`:focus-visible` 才只认键盘），所以鼠标点击也亮；而格子自己另有 inset 环，于是 Tab 时外壳环 + 格子环同时出现 | §8 律 2 拆成两半并加表：**纯按钮分段外壳不画环**（`.vocab-sort-seg:focus-within` 整条删除），**载字段单元的外壳环收敛到文本录入**（`:focus-within` → `:has(> input[type="text"]:focus)`）。格子一律 `inset` | 排序段点击不再亮框，Tab 只剩格子内的一圈环；步进钮同理。**oracle 同步演进**：4 条 `fusedFocusRing` 期望改为新增的 `fusedSegmentRing`（断言外壳三属性全不变 **且** 格子画了朝内的环——两半都查，只查一半会分别放过「看不出是哪一格」和「两层框」）。group-unit 的 input 那条**仍留在 `fusedFocusRing`**，正是这一条证明收敛真的在区分而不是整个关掉 | 2026-08-06 focus-unify |
| C43 | **卡片行焦点环缺口 + 与删除钮叠压**（`.notes-card-head` → `.notes-card-top`） | 环画在 `.notes-card-head` 上，而 head 只占 `.notes-card-top` 三列网格的**第一列**——环因此在行中间断掉，右端还压在 `.row-del-x` 底下 | 环移到整行：`.notes-card-top:has(> .notes-card-head:focus-visible)`，走 `inset` 落位；head 自身 `outline: none`（§8 律 2 的「交出指示」，否则 Chromium 会在行环里再画一圈 UA 默认环） | 行焦点环完整包住整行、不再与删除钮相撞。**刻意用 outline 而不是 box-shadow**：`.vocab-card[aria-current] .notes-card-top` 同为 (0,3,0) 且已占用 `box-shadow` 画「你在这一行」的 accent 边，同特异性下后写者会**替换**它——焦点期间静默抹掉选中提示。门：`focusRecipe: "inset"` 探行、聚焦 head，runner 追加断言 head 自己什么都不画 | 2026-08-06 focus-unify |
| C44 | **ghost / danger 档的焦点边被静息值反超**（生成区 `.btn.ghost`、`.btn.danger`、`.btn.danger.ghost`） | `.btn:focus-visible` 换成 `bordered` 落位后要改 `border-color`，但 `.btn.ghost { border-color: transparent }`(0,2,0) 与 `.btn.danger`(0,2,0) 在生成区里**排在它后面**，同特异性由源序取胜 → 焦点边被静息值吃掉，只剩辉光 | 三条显式规则补齐特异性：`.btn.ghost:focus-visible`(0,3,0)、`.btn.danger:focus-visible`(0,3,0)、`.btn.danger.ghost:focus-visible`(0,4,0)，一律 `border-color: var(--{ns}-focus-bd)`。**不靠调整源序**（§8.6「别赌源序」） | 详情面板的两颗 ghost-danger 删除钮、以及全部 ghost 按钮，聚焦时真正画出焦点边而不只是发光。危险档语义不丢——它仍由 `--{ns}-danger-quiet-fg` 的文字色与 danger hover 填充承担 | 2026-08-06 focus-unify |
| C45 | **popup 五个 bordered 站点的焦点边在 13 套预设下静默消失**（`.submit-bar button` / `.qbtn` / `.md-strip-btn` / `.offline-queue-actions button` / `.login-body button`） | popup 有一整层手写主题覆盖，其中 `html[data-theme] .submit-bar button`(0,2,2) 等**静息**规则设 `border-color`，特异性高于基类焦点规则 `.submit-bar button:focus-visible`(0,2,1)。默认表面焦点边正常，13 套预设 + `html.dark` 下焦点边被静息值压掉 | 逐站点量级联后补 themed 焦点孪生规则：4 条既有 `html[data-theme] …:focus-visible` 改载 `border-color` + `box-shadow`，另新增 3 条 `html.dark …:focus-visible` 与 1 条 `html[data-theme] .offline-queue-actions button:focus-visible`。孪生规则同时携带 `box-shadow`，因为 `html[data-theme] .qbtn:hover` 等同特异性且源序更早，hover+focus 并存时焦点必须仍然赢 | 这五个控件在 16 个主题态下焦点边一致出现（此前只有默认浅色态正确）。**这是 CLAUDE.md「同特异性双向查」那条铁律的又一次兑现**——`grep` 看不出问题，只有逐条算特异性才发现。**门禁补记（2026-08-06 独立复审 F2）**：本条最初写的是「`.vocab-detail-relookup` 的 `bordered` 条目把这类回归钉死在 16 套主题上」，**不成立**——那条探针在 library，而本条修的五个站点全在 popup，当时 checklist 的 6 条 `focusRecipe` 里 popup 占 0 条，即这五处的级联修复没有任何渲染门看管，只有作者自己的特异性算术。现已补 `.qbtn` 与 `.md-strip-btn` 两条 popup `bordered` 条目（runner 同步补 `#main-section` / `#md-actions-strip` 去 `.hidden` 的 fixture 步骤，二者本被 popup.js 的书签态解析挡住而不可渲染）。**RED 实测**：临时删掉 `html[data-theme] .qbtn:focus-visible` 一条孪生规则 → 14 套预设各报一条 FAIL，报错文本直接点名「border-color 未变，疑似 themed rest 规则反超」；默认浅色与 `html.dark` 两态不受影响（它们不走 `html[data-theme]`），与特异性分析完全一致。**2026-09-18 增补**：`html[data-theme] .submit-bar button:focus-visible` 孪生规则已删——两颗按钮都已带 `class="btn"`，生成配方 `.btn:focus-visible` / `.btn.danger:focus-visible` 供给同一 `--pp-focus-bd` + `--pp-focus-ring`（CDP `getMatchedStylesForNode` 实测 `#delete-btn` 只匹配这四条 `.btn` 规则）；`#delete-btn` 补了一条 popup `bordered` 探针，五个站点里不再有只靠算术守着的 | 2026-08-06 focus-unify |
| C46 | **生词列表的多选从 checkbox 改为行本体**（`library.html` 的 `#vocab-list`、`library.css` 的 `.vocab-card.selected`）——**USER RULING 2026-08-06**：「取消用 checkbox 标示单词被选中，直接用选中项的底色予以区别；注意区别鼠标点击选中（激活详情）和多项选中进行操作的状态」 | 每行一个 16px `input[type=checkbox]` 占一列；`.selected` 只换底（`color-mix(accent 10%, bg)`），`aria-current` 换底（`--lib-row-selected-bg`）+ 左侧 2px accent 条 | checkbox 删除，行左侧一列回收；手势改 Ctrl/Cmd+点击（切换）、Shift+点击（区间，与锚点动作一致因此支持区间取消）、键盘 `Ctrl+Space` / `Shift+Space`；`#vocab-list` 从 `role=list` 改 `role=grid` + `aria-multiselectable`，行 `role=row` + `aria-selected`，`.notes-card-top` 补 `role=gridcell`。视觉上 `.selected` 升为 **18%（hover 24%）填充 + 1px inset accent 环**，并新增 `.vocab-card.selected[aria-current]` (0,4,0) 显式合成两个标识物 | 选中态与「你在这一行」不再靠同一种形状的两个强度区分。**升到 18% + 环不是审美决定，是量出来的**：新增的渲染门 `bandDistinct` 在原 10% 无环方案下实测 rest↔selected 仅差 19（rose-pine）/18（solarized-dark），selected+current↔current 仅差 4（rose-pine），即「排队等批量操作」与「详情面板正在读」在多套主题下是同一个颜色。**门**：`bandDistinct`（新 `rowStates` 驱动——同一行用真实手势跑完 rest / selected / selected+current / current 四态，两两比较填充与标识物，任一对既无 ≥24 的填充差又无标识物差即 FAIL），并在同一条里连测四态下行文字对自身色带的 AA（拉高填充最容易吃掉的就是自己的标签）。**顺带修掉一个渲染 oracle 的结构性盲点**：`parseRgba` 只认 `rgb()`，而 `getComputedStyle` 把解析后的 `color-mix(in srgb, ...)` 序列化成 `color(srgb ...)`——于是 `compositeStack` 一直在**静默跳过**所有 color-mix 出来的背景层，改读它下面那层。整个 Soft Fill 行带家族的实测背景此前都是错的，是 `bandDistinct` 把两个明显不同的状态报成逐字节相同才暴露出来 | 2026-08-06 selection-rebuild |
| C47 | **笔记页补批量选中与 sticky 批量条**（`library.html` 的 `#notes-list` / 新 `.notes-list-region` / 新 `.notes-batch-bar`，`library-notes.js`）——**USER RULING 2026-08-06**：「为笔记页面也增加类似生词页面的批量选中、batch-bar 功能」 | 笔记列表只有「打开阅读」一个动作，唯一的删除在详情面板且作用域是整页记录；`role=list` / `role=listitem`；无选中概念 | 与生词页**同一套**手势与视觉：Ctrl/Cmd+点击切换、Shift+点击区间（含区间取消）、`Ctrl+Space` / `Shift+Space` 键盘孪生；`role=grid` + `aria-multiselectable`，行 `role=row` + `aria-selected`，按钮外包一层 `role=gridcell`（**必须是真盒子而非 `display:contents`**——行按钮靠 `border-radius: inherit` 取圆角）。sticky 条**复用**既有配方族：`.vocab-batch-bar` 一系规则改为选择器并列，不复制一份。操作集裁到笔记适用：已选计数 / 全选 / 反选 / 批量删除（§4 quiet 档 + confirm-popover）/ 清除 | **批量删除的作用域是「选中的 N 条高亮」，不是整页**：按页分组重写 `items[]`，某页被删空才 `storage.local.remove` 整条记录（与阅读器 `_pbpHlSave` 同形）。确认弹层开启时快照选中集，`onConfirm` 内重新比对，不一致即中止并把 `is-error` 打在按下的那颗按钮上——后台刷新（另一个标签页在写高亮）可能在弹层挂着时挪动列表。**顺带把笔记行的 aria-current 标识物从 1px 环换成 2px 左边条**：新的 selected 态在两个视图里都用环，而笔记侧 selected 与 current 的填充实测只差 7（gruvbox-dark）/ 9（terminal），共用一种形状等于看不出区别；原注释说左缘「已经属于高亮色条」是量错了——色条在按钮 8px 内距之后起画，2px 内嵌边落在那段内距里，两者相距 6px 不相碰 | 2026-08-06 selection-rebuild |
| C48 | **详情面板里的来源链接横向溢出**（`.notes-row-open`）——**USER REPORT 2026-08-06**：浏览器调窄时引句下的来源链接文本越过 `.vocab-detail-pane` 右缘；**2026-09-22 taste-uplift-batch3 T2 fix round 二次现身**：display:block 那版修复本身没错，但暴露了第二层根因——越界的不再是文字，是链接后面跟着的图标 | 第一版（已废弃）：`max-width: 160px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap` 写在一个**裸 `<a>`（display: inline）**上，CSS 2.1 下非替换行内盒上 `max-width`/`overflow`/`text-overflow` 全部不生效，只有继承来的 `white-space: nowrap` 生效，实测越出面板内容边缘 350.99px。第二版（display:block 修好链接盒后的新缺口）：`text-overflow: ellipsis` 只裁 **PAINT**，不裁 **LAYOUT**——行内追加的 `.ext-icon`（`<svg>`）仍按"整行不裁剪"时该在的位置参与布局，900px 视口、105ch 不可断行的种子标题下量出图标 `right=1355.32px` 而链接自身已正确收窄到 851.33px，相差 +503.99px，与当时 `paneFit` 的报数吻合——即便 `overflow: hidden` 让它在画面上看不见，`getBoundingClientRect` 仍报真实几何 | 在**根因**处修，不再在裸 `<a>` 上堆声明：文本单独装进新引入的 `.notes-row-open-text`（`overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; max-width: 100%`），`.notes-row-open` 本身改 `display: inline-flex; align-items: center; gap: var(--lib-sp-1); min-width: 0; max-width: 100%`，图标 `.ext-icon` 拿 `flex: none`——三者协作后图标的布局位置永远跟着已正确收窄的文本盒走，不会再停在未裁剪整行的旧位置。`text-decoration`（hover/focus 下划线）随之从 `<a>` 移到 `.notes-row-open-text`：flex item 边界会掐断它向后代文字的传播，靠容器画不可靠。与 options.css 既有的 `.wayback-log-url`/`.wayback-log-url-text` 同一手法，不是新发明 | **门是类扫描不是选择器清单**：render oracle 的 `paneFit`——在 900/960/1024/1100/1200 五档宽度下遍历两个视图各自两个 pane 内的**全部**元素，断言没有任何元素的边缘越出 pane 内容盒、且 pane 自身不产生横向滚动（`sr-only` 显式豁免，因为它本来就停在画布外）。**刻意不断言 `scrollWidth > clientWidth`**：那是每一个正确省略号元素的常态，首轮实测它把 1 条真问题埋在 5 条误报下面。RED 实测（第一版，2026-08-06）：把 `display: block` 去掉重跑，报 `pastRightEdge +350.99px a.notes-row-open at 900px`。RED 实测（当前 a2fbe6fa 形态，本轮终审复核重新验证）：把 `.notes-row-open-text` 的 `overflow: hidden` 去掉重跑，`#vocab-detail-pane` 的 `scrollWidth` 从 347px 涨到 813px（+466px 横向溢出）；单独去掉两处 `min-width: 0`（容器与文本 span 各自那份）**未复现**同一红——flex 规范里 `overflow` 非 `visible` 的子项自动最小尺寸本就退化为 0，`.notes-row-open-text` 的 `overflow: hidden` 已经隐式满足这一点，两处 `min-width: 0` 在这个上下文下是防御性冗余（防的是未来某次重构把 overflow 改掉却忘了同步删 min-width），不是这条修复眼下唯一的生效面，写法上仍保留。**夹具同步补洞**：审计种子原本只写 term/gloss，没有 context，因此这两条断言在补种子之前是**恒真**的——`pbpVocabSaveWord` 合并的是单数 `context`，传 `contexts` 数组会被静默丢弃 | 2026-08-06 selection-rebuild；2026-09-22 taste-uplift-batch3 T2 fix round（a2fbe6f） |
| C49 | **设置页字段家族 B+**（`.fg` 文本/密钥/数字/textarea、`.listbox-btn`、原生 select 回退、`.mobile-tab-picker select`、theme-name popover 输入框；另含侧栏搜索框占位符）——**USER RULING 2026-09-28** | 白底（`--opt-panel`）+ 四边 3:1 结构色 `--opt-border`（阶段 0 手写覆盖）；hover 边 `color-mix(border 55%, fg)`（3c 裁决 A 的 `color-mix(input-border 55%, fg)`，终审 B1 把混合基改为 `--opt-border`，4019b3a4）；列表框 hover 借用 focus-bd；占位符是 UA 默认 #757575（12/15 主题 <4.5:1） | Soft Fill 填充 + 1px ≥3:1 底边，`md md sm sm`；10 个派生角色 `--opt-field-*`（终审修复波加 `--opt-field-fg`）；占位符、眼睛、chevron 用 `--opt-field-placeholder`，键入文字用 `--opt-field-fg`；悬停一步远离宿主；侧栏搜索框的填充与边框不变，占位符改涂 `--opt-field-placeholder`、键入文字改涂 `--opt-field-fg` | 全部值盒子从「白底加深框」变为「灰阶填充加一条底边」；静息边界 3.2–5.9:1、悬停 3.8–9.3:1、聚焦 ≥3.00、占位符 ≥4.51、键入文字对两态填充与搜索框底 ≥6.36、键入文字对占位符 1.41–2.60（15/15，contrast-audit 285 行全 OK）；凹井悬停：gruvbox-dark、catppuccin-mocha 悬停时对面板原为 1.04 / 1.07（往亮的 fg 混，溶进卡片），终审修复波改为加深后是 1.27 / 1.31；键入文字与占位符：solarized-light 原为 1.03、solarized-dark 1.16、catppuccin-latte 1.18、nord-night 1.24，现为 1.42 / 1.42 / 1.42 / 1.41（这 4 个主题的键入文字比正文略深或略亮，列入真机过眼）；flexoki-light 的 provider 卡内字段：改动前画的是 `--opt-panel` #F2F0E5，对卡底 #E6E4D9 1.12:1 且比卡更亮，现在 #dcd9d0 对卡底 1.11:1 且比卡更暗（分离度保住、明暗翻转；field-bg 另对卡底分离，若直接取 input-bg #e8e5db 只有 1.01:1）；dracula 眼睛图标：改动前 `fg-hint` 画在 panel 上 5.32:1，现在 `--opt-field-placeholder` 静息 5.20:1、悬停 4.67:1（若沿用 fg-hint，在新的悬停填充上只有 2.76:1）；侧栏搜索框占位符从 UA 默认 #757575（nord 1.87）提到 ≥4.5 | 2026-09-28 fields-bplus |
| C50 | **值盒子拆掉底边与分段圆角（阶段 4 第一步，options）**（`.fg` 文本/密钥/数字/textarea、`.listbox-btn`、`.key-wrap` 输入框）——**USER RULING 2026-09-30**：「不要用上下圆角不一致的框体，很奇怪」「推翻之前option界面那种框体下方带一条加粗下划线的设计」 | B+ 形状半边：1px ≥3:1 底边 `--opt-field-edge`、悬停 `--opt-field-edge-hover`、圆角 `md md sm sm`（手写行模型块三条规则 + `.listbox-btn` 两条 + `.key-wrap` 悬停规则里的底边） | 只有填充：四边同一框色（`--opt-field-border` / `-hover` / `-focus`），四角同一个 md（生成配方给出，列表框按钮手写同值）；手写区不再声明底边或分段圆角，ui-contract 形状扫描、render family 9 值盒子律与 family 14 四边同色断言防回流 | 静息：底边并入四边（default 由 `#7b7b7b` 变为填充色，terminal 由 `#267326` 变为框色 `#1a4d1a`），两个下角由 sm 变 md（default 3→8px，terminal 2→4px）；悬停：底边加深消失，四边随 `--opt-field-border-hover`；terminal、rose-pine 的悬停在这一步只剩框的一档（约 1.11:1），阶段 4 的派生改动随后加强。静息边界由底边的 ≥3:1 退到填充对宿主 ≥1.10，属用户确认的 1.4.11 取舍（spec §1.3） | 2026-09-30 ui-fields-stage4 |
| C51 | **options framed 值盒子的悬停框**（terminal、rose-pine：填充与宿主不分离的两块）——阶段 4 spec §2.2 / §6 第 1 条 | 悬停框 = `fillSeparate(frame, [frame], fg)` 一步：terminal `#1a4d1a → #1b551b`（1.114，ΔE 2.74）、rose-pine `#403d52 → #474459`（1.115，ΔE 2.33），B+ 时代靠底边补足悬停信号 | 悬停框 = `mix(frame, fg, FRAMED_HOVER_FG_MIX = .30)`：`#228222`（2.02，ΔE 18.0）、`#706d83`（2.09，ΔE 17.0）；nord-night、dracula 填充已分离，悬停照常换填充，框步不变 | 两个主题悬停时四边框明显变亮；rose-pine 的悬停框与聚焦边亮度接近（1.06 倍，ΔE 8.6），靠光环与色相区分，列入真机过眼 | 阶段 4 Task 3 |
| C52 | **options 值盒子的消费方（阶段 4 Task 4）**（生成的 `.fg` 状态规则、`.listbox-btn`、`.key-wrap`、侧栏搜索框、窄屏页签选择器、原生 select 箭头、密钥眼睛悬停底、强制色聚焦）——阶段 4 spec §2.1 / §2.2 / §3.1 / §6 第 2、3、5、7、10 条 | 生成的 hover / focus 用裸 `.fg input`，连 `.pick` / `.switch` 的 radio / checkbox 叠层一起涂；悬停不排除 `:disabled`；`.key-wrap` 聚焦框与带类型悬停同级时靠源序；侧栏搜索框填充 `input-bg`、框 `input-border`、聚焦边 `focus-bd`；窄屏选择器文字 `--opt-fg`、悬停填充 `field-bg-hover`（对页面底 `--opt-bg` 在 catppuccin-mocha / gruvbox-dark 上约 1.002 / 1.003）；原生 select 箭头是 `%23888` 与 8 个深色预设 `%23aaa` 的字面量；眼睛悬停底 `--opt-fg` 8%；强制色下值盒子聚焦不可见 | 状态规则逐个点名五种值盒子，悬停 `:not(<聚焦触发>, :disabled)`；`.key-wrap` 两条单元规则加 `:not(:disabled)`，聚焦框 (0,5,1) 严格高于带类型悬停 (0,4,1)；侧栏搜索框静息 / 聚焦入 `field-*`，不加悬停，contrast-audit 另按 `--opt-bg` 查它；窄屏选择器文字 `--opt-field-fg`、去掉悬停（与侧栏搜索框同规则，修复轮 1），contrast-audit 侧栏搜索段一行覆盖二者；两处原生 select 箭头改为 `var(--opt-field-chevron)`，孪生规则删除；眼睛悬停底 `--opt-field-fg` 8%；文件末尾补强制色 `1px solid Highlight` 聚焦轮廓 | 侧栏搜索框只有 flexoki-light 变（填充 `#e8e5db → #dcd9d0`，聚焦边 `#5a85b5 → #4f7db1`）；窄屏选择器文字与眼睛悬停底在 nord-night、solarized ×2、catppuccin-latte 四块变；窄屏选择器悬停不再换填充或框（15 块）；原生 select 箭头由固定灰改为该主题的占位符色；强制色下值盒子聚焦出现系统色轮廓，`.fg` 里的 radio 恢复 UA 焦点环。options 面板像素门 26/26 零差异 | 2026-09-30 ui-fields-stage4 |
| C53 | **popup catppuccin-mocha 值盒子填充（D1a，阶段 4 Task 5）** | pilot 覆盖 `ui.popup.dark.input-bg: #11111b`：比 `--pp-bg` #1e1e2e 更深的凹井；按纯填充规则派生，悬停对静息只有 1.059（F2 不过） | 删除该覆盖，mocha 的 `--pp-input-bg` / `--pp-input-bd` 与新派生的 `--pp-field-bg` 都回到派生值 #262637（抬起），`field-bg-hover` #2d2d3f，对静息 1.102。同一任务（78bb2c99..b373af5d）给 popup 与 library 的 15 个块（默认面加 14 个预设）新增字段角色声明：popup 8 个 `--pp-field-*` 与 `--pp-tag-chip-fg` / `--pp-tag-chip-icon`，library 8 个 `--lib-field-*` 与 `--lib-field-chevron`；此时还没有规则读它们，消费方由 Task 6（C53b）、Task 7（C54）接上 | Task 5 完成时：popup mocha 的四类值盒子（当时读 `--pp-input-bg` / `--pp-input-bd`）从 #11111b 变为 #262637；连带 4 处读 `--pp-input-bg` 的非值盒子：批量进度轨道、取消按钮圆盘、进度文字描边、密钥眼睛悬停混色基底。其余 14 个块只多了上述声明，渲染不变（生成区文本有增加，不是字节不变）。Task 6 之后，眼睛悬停混色基底改读 `--pp-field-bg-hover`（壳持有焦点时另混在 `--pp-field-bg-focus` 上，popup.css `.login-body .secret-field .key-toggle:hover` 两条），不再读 `--pp-input-bg`；其余 3 处仍读它 | 2026-09-30 stage 4 |
| C53b | **popup 值盒子入字段语言（阶段 4 Task 6）**（`.field > input[type="text"]` / `.field > textarea`（url、title、description）、`input[type="text"].search-field`、`.login-body .secret-field` 密钥框、`.tags-input-wrap` 壳与它的输入框乘客；连带密钥眼睛、标签 chip、自动补全列表） | 手写区涂色：填充 `--pp-input-bg`、框 `--pp-input-bd`、文字 `--pp-fg`，聚焦边 `--pp-focus-bd`；六个值盒子都没有悬停态，占位符是 UA 默认；预设主题下另有 10 条 `html[data-theme]` 孪生规则（(0,3,2) / (0,4,2)）重复涂色；眼睛静息墨色默认面 `--pp-fg-soft`（#666）、预设 `--pp-fg-hint`，悬停时默认面不换色、预设换 `--pp-fg`，悬停底 `--pp-fg` 8% 混在 `--pp-input-bg` 上；chip 文字 `--pp-tag-fg`，× 静息墨色 `--pp-fg-muted`；自动补全列表框 `--pp-focus-bd`；强制色下值盒子聚焦不可见 | 颜色半边由 `FIELD_TARGETS.pp` 生成（阶梯写法，静息 < 悬停 < 聚焦逐盒严格递增）：静息 `field-bg` + 四边 `field-border` + 文字 `field-fg`，悬停 `field-bg-hover` / `field-border-hover`（排除聚焦与禁用），聚焦 `field-bg-focus` / `field-border-focus`，占位符 `field-placeholder`；壳的乘客只涂 `field-fg`；手写区只留几何、光晕与 `outline: none`；10 条孪生规则删除，`--pp-input-bd` 与 `--pp-fg-soft` 退役；眼睛静息 `--pp-field-placeholder`、悬停 `--pp-field-fg`，悬停底 `--pp-field-fg` 8% 混在 `--pp-field-bg-hover` 上（壳持有焦点时混在 `--pp-field-bg-focus` 上），聚焦环芯 `--pp-field-border-focus`；chip 文字 `--pp-tag-chip-fg`、× 静息墨色 `--pp-tag-chip-icon`；自动补全列表框 `--pp-field-border-focus`；文件末尾补 `@media (forced-colors: active)` 的 `1px solid Highlight` 聚焦轮廓（offset 2px，6 条选择器，两个融合单元挂 `:focus-within`） | 15 个块下：六个值盒子第一次有悬停——无框块填充走一档（默认面 `#e9ecf0 → #dee1e6`，凹井 gruvbox-dark `#1d2021 → #141617`），terminal 填充不动、框 `#267326 → #2a9d2a`；键入文字在 nord-night（`#d8dee9 → #e5e9f0`）、solarized-light（`#506469 → #3a484c`）、solarized-dark（`#98a6a6 → #c2cbcb`）、catppuccin-latte（`#4c4f69 → #41445a`）四块变，其余同值；占位符由 UA 默认改为派生色（默认面 `#5c6167`）；眼睛静息墨色 11 块变（默认面 `#666 → #5c6167`），悬停墨色默认面 `#666 → #2a2d33`、预设在上述四块随 `field-fg` 变（悬停墨色统一为 `field-fg` 超出 spec §6 第 6 条只批准的静息墨色，待用户确认）；chip 文字 6 块变（nord-night `#aec89a → #b9cfa7`、flexoki-dark `#d0a215 → #d9a916`、solarized-light `#1e746d → #1a645e`、solarized-dark `#4aada3 → #5cb9b0`、catppuccin-latte `#116e73 → #0e5d61`、catppuccin-mocha `#94e2d5 → #9ce4d8`），× 静息墨色只有 catppuccin-mocha 变（`#a6adc8 → #acb3cc`）；自动补全列表框逐块同值，不可见；强制色下值盒子聚焦出现系统 Highlight 轮廓 | 阶段 4 Task 6 |
| C54 | **library 值盒子入字段语言（阶段 4 Task 7）**（`.notes-toolbar` / `.vocab-lookup-bar input[type="search"]`、`.vocab-filter-toolbar` / `.vocab-filter-row select`、`.xp-dict-lang`、`.vocab-group-unit` ×2、`.vocab-note-input`） | 按工具条逐条手写：搜索框悬停整圈 `--lib-fg-muted`；select 与 `.xp-dict-lang` 填充 `--lib-btn-bg`、幽灵边、字面量箭头（`%23888` / 暗色孪生 `%23aaa`）；壳悬停不变；步进格 ghost 为 6% `fg` 混在 `--lib-input-bg` 上（solarized-light 1.074 / latte 1.083 / solarized-dark 1.095，低于 1.10）；笔记框透明 | 颜色半边由 `FIELD_TARGETS.lib` 生成（阶梯写法，静息 < 悬停 < 聚焦逐盒严格递增）：静息 `field-bg` + 四边 `field-border`，悬停 `field-bg-hover` / `field-border-hover`（排除聚焦与禁用），聚焦 `field-bg-focus` + `field-border-focus`，文字 `field-fg`，占位符 `field-placeholder`，select 箭头 `--lib-field-chevron`；分隔线随壳悬停；步进格 ghost = `field-fg` 8% / 10% 叠在壳当时的填充上（最低 1.119）；形状、sm 阶、焦点环（改挂在注册表聚焦选择器上）、forced-colors 仍手写；强制色 Highlight 轮廓：三个搜索框（2 条选择器）原有，其余 6 个盒子（5 条选择器）补上 | 16 套主题下 9 个值盒子：搜索框悬停由整圈深框改为填充步进；select 在 dracula / mocha / gruvbox 暗色上换填充（ΔE 8.6 / 6.1 / 5.8），幽灵边消失，箭头改为本主题占位符色；壳悬停整体换填充；笔记框获得填充；占位符由 UA `#757575` 改为派生色；nord-night / solarized ×2 / latte 键入文字随 R13 微调；terminal 悬停只加亮框（`#228222`） | 阶段 4 Task 7 |
| C55 | **当前行改为只靠填充（S2）+ 行态按主题派生**（library `#vocab-list` 与 `#notes-list`）——**USER RULING 2026-10-03**：「之前我写错了，我选择S2」 | 当前行 = `row-selected-bg`（accent-soft，默认面与页面底只差 9）+ `inset 2px 0 0 accent`，竖条随 radius-md 弯成「(」；多选带固定 `accent 20%`（hover 26%）+ 环，对静息 25–49，比当前行响（层级倒置）；混色百分比在 CSS（`--lib-band-mix*`）与 composer（`LIB_BATCH_BAND_MIX`）两处手抄；按下态手写 fg 9% | 当前行无条，中性填充 `row-current-bg`（fg 15–23%，浅色 16–20%；对静息 33–38）；多选带按主题取过门最浅值（accent 10–20%，对静息 25–27）+ 1px 环；合成态再叠一层中性填充；8 个行填充（含静息）中的 7 个与 `row-current-fg-muted`、`row-selected-fg` 由 composer 发射为 hex（`deriveRowStates`，finalizer 之后）；`fg-muted` 加 `row-bg-hover` 宿主；按下沿用悬停；is-error 以多一个类的特异性压过全部状态；强制色下当前行 `.notes-card-top::before`（生词）/ `.notes-hit-btn::before`（笔记）画 3px `Highlight` 直边竖条、多选 1px `Highlight` 轮廓（焦点环优先）；`--lib-band-mix*`、`row-selected-bg`、`LIB_BATCH_BAND_MIX` 退役 | 15 个主题态下当前行成为最响的静息填充；多选带 14/15 变浅（gruvbox-dark 仍 20%）；`row-selected-fg` 在 nord-night / solarized ×2 / catppuccin-latte / gruvbox-dark 变值（nord-night 标题近白 `#f9fafb`）；当前行次要字在 13 个主题换色；github-light `fg-muted` `#656d76 → #606871`；行焦点芯内侧对多选 + 当前 + 悬停填充（`row-band-current-bg-hover`）最低 1.53（rose-pine），对 `row-current-bg` 最低 2.34（默认面），按 spec §7.5 接受并在 contrast-audit 留 WARN；强制色下 ghost 按钮显示平台强制的 1px 系统色边（已接受） | 2026-10 spec 2026-10-03-library-redesign §3.8 / §6.4 / §7.3 |
| C56 | **平铺画布与索引 / 详情轴线**（library 外壳：页眉、两个工作台、两个列表区、两个详情区）——取代 08-06「贴合内容 + 固定 1164 画布」；USER RULING 2026-10-03「不要用色块分隔……就很丑」 | 居中 1164 画布（`--lib-canvas-max`）；详情面板 `--lib-pane-bg` 底 + 边框 + 圆角 + sticky、`max-height: calc(100vh − --lib-header-h)`；页眉 sticky + 底线；`.lib-section` 1px 上边线；三条接缝线；引文 3px 竖条 `.lib-quote` | 整页只有 `--lib-bg`；body 纵向 flex 链，每个页签两个滚动容器（列表区、详情区）；工作台 `var(--lib-index-w) minmax(0, 1fr)` + `column-gap: var(--lib-gap)`，页眉与工作台起始内距 `--lib-page-pad`（P 48 / 32 / 24，L `clamp(360px, 20vw, 520px)`，G 64 / 48）；详情区 `container-type: inline-size`、左内距 16 + 负外边距 −16、下内距 96；分区只靠字阶、留白、栏位、悬挂标签与节首小标题；ui-contract 平铺画布门（`canvasStructures`），render-audit G1 / G5 / G6。`.lib-section` / `.lib-block` 在详情重写后已无生产者，T9c 删去两条规则并撤出 `primitives` 与 `canvasStructures` | 2560 窗口内容铺满，不再在 1164 处居中留白；面板、框、阴影、线全部消失；页面不再整页滚动；`--lib-pane-bg`、`--lib-pane-divider`、library 的 `--lib-border-section`、`--lib-seam-mix`、`--lib-header-h`、`--lib-canvas-max`、`--lib-quote-bar`、`.lib-quote`、`.lib-section`、`.lib-block` 退役 | 2026-10 spec 2026-10-03-library-redesign §2 / §6.5 |
| C57 | **library 密度档与按钮阶、刻度扩到 96** | library 没有密度档：`.btn` 26 / `.btn-sm` 20，sm 按钮靠 `::before` 命中区补丁凑到 24；间距刻度 6 档（2 … 24）；900 高约 15 行 | 手写 `:root` 舒适 / 紧凑两档 token（`--lib-control-h` 32 / 28、`--lib-text-body` 14 / 13、`--lib-row-pad-y` 8 / 4 等，§11）；`btnRules` 的 lib 分支 md `var(--lib-control-h)`、sm `calc(var(--lib-control-h) - 4px)`，带 `box-sizing: border-box`；`--lib-sp-6..9` = 32 / 48 / 64 / 96；controlRung、densityTier、spacingScale 对 library 生效 | 按钮 md +6、sm +8（紧凑档 terminal / gruvbox-dark 为 28 / 24）；生词行距 56（紧凑 44），900 高舒适 12–13 行、紧凑 ≥15 行；sm 命中区补丁删除。2026-10-22 评审第 5 轮状态三段单独成行后，舒适档下限改为 11 行（用户裁决：三段常驻优先于多显示一行） | 2026-10 spec §6.2 / §3.6；10-02 选项问答（舒适 12–13 行、批量条按钮 28）；10-22 问答（接受 11 行） |
| C58 | **列表框推广与改名、查词语言合并、排序 ghost 触发器** | `options-listbox.js` 只增强 options 的 10 处；library 有三个原生 select（分组筛选、查词语言、详情里每次重建的 `.xp-dict-lang`），排序是两颗分段按钮（`.vocab-sort-seg`） | `listbox.js` 共享（options absolute 模式不变；library `data-listbox="float"` Popover 浮层 + `pbpListboxPlace`，`setActive` 只滚列表）；分组筛选、查词语言是值盒子列表框（颜色来自 `FIELD_TARGETS.lib` 的 `lib-listbox`），`.xp-dict-lang` 并入 `#vocab-lookup-lang`，语言选项由 `_pbpVocabFillLookupLangs` 统一重建；排序是 `data-listbox-face="ghost"` 的 `.listbox-trigger.btn.ghost`（文字 + Lucide 直线箭头，不是值盒子）；`data-listbox-ready` 首帧门；§6.4 例外 2「library 部分」 | library 页面上不再有可见的原生 select；排序变成一颗「时间 ↓」菜单按钮；列表框在详情区底部打开不被裁；options 外观零变化（options-listbox-tests 41 / 41） | 2026-10 spec §8 / §3.3；10-02 选项问答（三个原生下拉一起换、改中性名 `listbox.js`） |
| C59 | **统计并入计数行、批量操作就地替换、切换按钮、列表头按内容切换形态** | `#vocab-stats` 统计行 + 另一条计数行；状态筛选是 `.vocab-stat-chip`；笔记颜色点按减法（初值 5 色全按下）；批量条 sticky 浮在列表底、带阴影 | 列表头三行（搜索 / 筛选 / 计数）；计数行单行 28 / 24，紧凑统计项，放不下整项折进隐藏行，「全选」始终同行，含账号的完整句在 `title` 与 sr-only，数字经 `pbpLibSplitCount` 哨兵切分加粗，文案键经 `pbpLibCountKey` 按数值选单复数；`.lib-toggle` 切换按钮（状态三段 + 颜色筛选，颜色按加法）；批量操作行就地替换计数行（计数行 `hidden`），不 sticky、无阴影边框，生词侧任何宽度两行、笔记侧放不下时允许两行；列表头第 2 行按内容宽度在 wide / narrow 间自动切换（`data-header-fit`，不设固定阈值），narrow 时生词筛选收进「筛选」popover、笔记颜色行只显示色点；render-audit G2 / G3 / G7（含表头不越过列表区顶边、同行兄弟不重叠） | 统计少占一行；批量操作不再浮起；颜色筛选初值「全部」；第 2 行放得下就展开，放不下只留「筛选」按钮，有筛选时写「筛选 · N」加粗；窄索引下笔记颜色按钮只剩色点、数量进悬停提示；单个计数用单数文案 | 2026-10 spec §3、10-04 附录；USER RULING 2026-10-03（账号移进悬停提示、颜色筛选按加法）、2026-10-04（放不下就收进筛选、放不下时藏数字） |
| C60 | **详情版式：悬挂标签、词典参考栏、按来源的摘录流、荧光笔派生、展示字上拉规则** | 生词详情是一列 `.lib-section` 分节 + 每次重建的词典区，自由查词替换整个详情；笔记详情 = 当前条 + 同源高亮列表（`.notes-sib`）；引文画 3px 竖条 | `.vocab-sheet` / `.notes-sheet` 按 `@container lib-detail` 分档（悬挂档 C ≥1000；参考栏 C ≥1464、「这一页」栏 C ≥1312，都按主栏优先：主栏 840 / 摘录列 800 固定，侧栏从实测最小宽 448 / 336 起长）；`.lib-hang-sec` 悬挂节（112 列、subgrid、同基线）；词头 72 / 56 / 44 / 36 + `.lib-first-line`（上拉不超过半行距）；词典参考栏 `#vocab-ref`（静态结果宿主；打开即查：本地 → 缓存 → 已授权才在线、250ms 防抖、过期不回写）；笔记按来源的摘录流（`ts` 正序、当前 26 / 其他 18、「这一页」栏 DOM 在摘录之后），摘录标签的 `.is-stacked` 只在 C ≥1000 档生效；荧光笔 `--lib-note-mark-c1..5` 由 `deriveNoteMarks` 派生（fg 对合成色 ≥4.5，alpha 地板 0.14，默认暗黄 `0x69`）；render-audit G4 / G4b / G5 / hangOrder，ui-contract 测量布局门 | 详情成为一张版面而不是面板；宽屏右侧出现词典参考栏，打开已存词时显示本地、缓存或已授权的在线释义；跨档时主栏不再骤然变窄；笔记详情一次读完本页全部摘录；拉丁词头的大写字顶比搜索框顶低约 9px（V12，为了不裁 CJK）；CJK 首行不上拉（`:lang(zh|ja|ko)`、无 `lang` 的笔记标题用 `.lib-cjk`），两个详情滚动区上沿外扩 sp-2 并加等量内距，给高出 em 框的墨迹留位（终审 #10 / #16） | 2026-10 spec §4 / §5 / §6.4 / §6.5、10-05 附录；USER RULING 2026-10-03（打开即查）、2026-10-05（主栏优先） |

**偏离实施计划之处**（Task 9/10 以本规范为准，但需知晓）：

- 计划 Task 10 写的是新增 `.btn.danger-quiet` 类。本规范改为**重定义 `.btn.danger` 本身为 quiet 档**——
  重定义之后，现存每一个 `.btn.danger` 站点都恰好是 quiet 档（solid 档在 `.confirm-popover .confirm-yes` 上，
  它从来不带 `.btn`），新类没有消费者。省掉一次 JS className 改动与一轮测试同步。
- **`gap` 放在宿主 `.btn` 上，不放在 `.btn-ic` 上**（brief 字面写的是「btn-ic：`display:inline-flex;
  align-items:center; gap` 全局基础规则」）。`.btn-ic` 里只有一个 SVG，在它自己身上写 `gap` 不产生任何
  间距——间距发生在「图标 span ↔ 文字节点」之间，只有宿主按钮是 flex 容器时才能用 `gap` 表达。因此
  `display:inline-flex + gap:4px` 上移到 `.btn` 基类（options 的 `a.btn` 已验证过这个形状），`.btn-ic`
  只留 `display`/`align-items` 与 `svg{display:block}`。推理详见 §2.1。
- `--{ns}-danger-quiet-fg` 的派生背景集从计划的 `[bg, panel]` 扩为 `[bg, panel, btn-bg]`（超集）：
  quiet 档也会出现在工具条的常规 `.btn` 底上（`#vocab-batch-delete`），漏掉 btn-bg 会让那颗按钮逃过审计。
- 按钮族追加 `ghost` chrome 变体。它不是新组件：`library.css` 里已有两份手写副本
  （`.row-del-x`:350 与原 `.vocab-selection-actions .btn`:976，均为 `border-color: transparent` +
  `background: transparent` + 弱化前景；后者已于 2026-09-06 归并——「Select all」按钮改用 `.btn.ghost`，
  只剩 `.lib-cluster > .btn.ghost` 一行静息前景）。归并进配方是**删两份副本**，不是加一个新族；不归并也不违反
  本规范（只要两份副本的值与 §1.2 一致）。**options.css 没有等价副本**——`library.css:350` 的注释
  「options.css's shared recipe」是移植来源的说法，`grep row-del-x options.css` 零命中，options 侧要用
  ghost 档（详情面板类阅读面）时是**首次出现**，按 §1.2 配方来，不要去 options 里找样板。

- 笔记摘录原地编辑：`.notes-note-editor` 复用 `.vocab-note-input` 字段与 `.lib-cluster` 紧凑按钮；gap sp-2，摘录下 margin sp-3。编辑/保存/取消使用现有 btn-sm，无新阶梯；失败提示在表单内持续，后台刷新保留会话草稿。

阅读器：目录紧随阅读统计；抽取工具/Raw切换在原生details次级区域，engine-status和错误重试保留直接可达，AI及高亮插入在Export之前。
