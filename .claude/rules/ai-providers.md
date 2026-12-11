---
paths:
  - "scripts/ai-providers-source.mjs"
  - "scripts/sync-ai-providers.mjs"
  - "ai.js"
  - "shared.js"
  - "popup-ai.js"
  - "options.html"
  - "options.js"
  - "options-connectivity.js"
---

# AI provider 深水区：单一事实源与关思考（thinking/reasoning）方言

**19 家内置 provider 的单一事实源在 `scripts/ai-providers-source.mjs`**：新增 provider、修改默认模型、默认端点、支持页面、地域或协议字段时，只改 `scripts/ai-providers-source.mjs`，随后运行 `node scripts/sync-ai-providers.mjs --write` 生成 `ai.js`、`shared.js`、`popup-ai.js`、`options.html`、`options.js`、`options-connectivity.js` 中所有 `@generated:ai-providers` 区块并同步 `options.html` 输入框 `value=` 属性，再用 `node scripts/sync-ai-providers.mjs --check` 校验零漂移且根目录运行时脚本无第二份手写副本（由 pre-commit、UI 契约测试与 `verify.sh` 静态门强制把关）。不要手工编辑 `@generated:ai-providers` 区块，也不要在运行时脚本里手写平行的 provider 数组或默认模型字面量。

**勿凭记忆改 provider 表**——model 字段是自由文本，blanket 思考字段会打到用户切换后的不兼容模型（400/422）。机制：`scripts/ai-providers-source.mjs` 为内置 provider 声明协议级 `thinkingOff` + 有序数组 `thinkingFallbacks`（关思考/最低档）与 `thinkingOn` + `thinkingOnFallbacks`（Ask 深度思考高档），生成到 `ai.js` 的 `OPENAI_COMPAT_PROVIDERS` 与 `_AI_BESPOKE_PROVIDERS`，经 `_aiWithDialectFallback` 仅在 400/422 明确指出当次发送的思考成员被拒时按步前进 + `storage.local` v3 跨协议能力键记忆 7 天（Web Locks 串行写）。

已核验与定稿协议方言表（字段都在请求体顶层，Gemini 嵌套于 `generationConfig.thinkingConfig`）：

| provider | 关思考梯子 (`thinkingOff` → `thinkingFallbacks`) | Ask 开思考梯子 (`thinkingOn` → `thinkingOnFallbacks`) |
|---|---|---|
| gemini | `thinkingLevel:"minimal"` → `"low"` → `thinkingBudget:0` → 剥离（2.5 拒 `thinkingLevel` 字段时跳过 `"low"` 直入 `thinkingBudget:0`） | `thinkingLevel:"high"` → 剥离（省略 `temperature`） |
| openai | `reasoning_effort:"none"` → `"low"` → 剥离 | `reasoning_effort:"high"` → 剥离（省略 `temperature`） |
| claude | `thinking:{type:"disabled"}` → `{type:"between_tools"}` → `{type:"adaptive"},output_config:{effort:"low"}` → `{type:"adaptive"}` → 剥离（识别 Sonnet 5.5 `between_tools` 纠正文案；流式仅在显式 `noThinking`/`reasoningEffort` 时协商） | `thinking:{type:"adaptive"}` → `{type:"enabled",budget_tokens:4096}`（仅 `max_tokens > 4096`）→ 剥离 |
| deepseek / ark | `thinking:{type:"disabled"}` → `reasoning_effort:"low"` → 剥离 | `thinking:{type:"enabled"}` → 剥离 |
| qwen / siliconflow | `enable_thinking:false` → 剥离 | `enable_thinking:true` → 剥离 |
| minimax / zhipu / kimi | `thinking:{type:"disabled"}` → `reasoning_effort:"low"` → 剥离（Kimi 等固定温度报错触发按意图隔离的 `omitTemperature` 自愈） | `reasoning_effort:"high"` → 剥离 |
| openrouter | `reasoning:{enabled:false}` → `{effort:"low"}` → 剥离（勿用 exclude，仍计费） | `reasoning:{effort:"high"}` → `{enabled:true}` → 剥离 |
| groq | `reasoning_effort:"none"` → `"low", reasoning_format:"parsed"` → `"low"` → 剥离 | `reasoning_effort:"high", reasoning_format:"parsed"` → `reasoning_effort:"high"` → 剥离（绝不与 `include_reasoning` 混用） |
| mistral | `reasoning_effort:"none"` → `"low"` → 剥离（兼容数组 `content` 响应与 `model_length`） | `reasoning_effort:"high"` → 剥离 |
| cohere | `reasoning_effort:"none"` → 剥离 | `reasoning_effort:"high"` → 剥离 |
| ollamacloud | `reasoning_effort:"none"` → `"low"` → 剥离（2026-12-01 实测 `gemma4:31b` `none`；无状态页） | `reasoning_effort:"high"` → 剥离 |
| ollama（本地 `/api/chat`） | `think:false` → 剥离（经自愈器；识别 `<model> does not support thinking`） | `think:true` → 剥离（省略 `options.temperature`） |
| opencode / commandcode / custom（含 `custom-*`） | 普通调用保持省略（零突变）；词典 `minimum` 与 Ask OFF 探测 OpenAI `none`→`low` 或 Anthropic OFF 梯子 | 探测 OpenAI `reasoning_effort:"high"` 或 Anthropic ON 梯子 |

百炼地域与业务空间（2026-10-28 按阿里云官方文档核实）：[Base URL 总览](https://help.aliyun.com/zh/model-studio/base-url) 的「DashScope 域名」表把 OpenAI 兼容地址列为北京 `https://dashscope.aliyuncs.com/compatible-mode/v1`、新加坡 `https://dashscope-intl.aliyuncs.com/compatible-mode/v1`、美国（弗吉尼亚）`https://dashscope-us.aliyuncs.com/compatible-mode/v1`，日本（东京）不在该表；[地域与接入域名](https://help.aliyun.com/zh/model-studio/regions) 表中东京的 DashScope 域名为「不支持」，四地的业务空间专属域名均为 `{WorkspaceId}.{地域 ID}.maas.aliyuncs.com`（cn-beijing / ap-southeast-1 / us-east-1 / ap-northeast-1）。因此注册表 `regions.tokyo` 为 `""`（必须填业务空间 ID），弗吉尼亚用 dashscope-us。业务空间 ID 官方示例为 `llm-7c72iiw36kd8****`（[业务空间管理](https://docs.modelstudio.console.alibabacloud.com/zh/model-studio/use-workspace)），小写字母数字加连字符，满足 `pbpAiWorkspaceIdOk` 的 DNS 标签规则，不放宽。[深度思考](https://help.aliyun.com/zh/model-studio/deep-thinking/) 页按模型说明 `enable_thinking`（混合思考模型可关、仅思考模型无法关闭），未按地域区分，故保留 provider 级 `thinkingOff`，由 `_aiWithDialectFallback` 按精确 endpoint 隔离 400 自愈，不写地域分支。地域与 ID 的解析规则见 `ai.js` 注册表表头与 `pbpAiEndpointProblem`：表外或空地域、东京缺 ID、ID 非法一律 `endpoint_invalid`，不回落北京。

火山方舟（2026-10-28 按官方文档核实）：[深度思考](https://www.volcengine.com/docs/82379/1449737)「开启/关闭深度思考」节原文为「提供 **thinking** 字段控制是否关闭深度思考能力」「`disabled`：强制关闭深度思考能力」，OpenAI SDK 示例以 `extra_body={"thinking": {"type": "disabled"}}` 发在请求体顶层；[兼容 OpenAI SDK](https://www.volcengine.com/docs/82379/1330626) 同样示例。该页按模型列出支持情况（多数 doubao-seed / deepseek 型号支持 `disabled`，`glm-5-3-flash-260828` 注明「始终启用思考，不再支持禁用思考」），由 `_aiWithDialectFallback` 的 400/422 自愈兜住，不写模型名单。两个地域（`ark.cn-beijing.volces.com` / BytePlus `ark.ap-southeast.bytepluses.com`）是两套账号，Key 与模型 ID 不通用（BytePlus 的同档模型 ID 为 `seed-2-0-mini-260428` 一类，不带 `doubao-` 前缀），只靠设置页提示，不按地域改默认模型。BytePlus 另有 `eu-west-1`（`ark.eu-west.bytepluses.com`），本次未接入。OpenCode Zen（[Console Models](https://opencode.ai/docs/console/models/) 与 [Harnesses](https://opencode.ai/docs/console/harnesses)，2026-11-23 复核：按量付费根地址 `https://opencode.ai/inference` 拼接 `/openai/v1/chat/completions` 与 `/anthropic/v1/messages`，Anthropic 端点声明 `@ai-sdk/anthropic` 即 `x-api-key`）与 Command Code（[Provider API](https://commandcode.ai/docs/provider-api)：`https://api.commandcode.ai/provider/v1`，`/messages` 接受 `x-api-key`）由用户在设置里选格式。三家均未查到官方状态页，不加 `PBP_AI_STATUS_PAGES`。

MiniMax / 通用自愈边界：字段级不支持（`paramRefusalKind === "field"`）立即记入按 v3 跨协议键隔离的 `pbpThinkReject`（并跳过后续仍携带同一不支持字段的步骤）；值级拒绝仅在后续 2xx 接受后持久化。OpenRouter 等聚合网关将上游 4xx 包在 `error.metadata.raw` 中、外层仅返回 `"Provider returned error"` 时，`handleAIError` 有界解包并脱敏 `metadata.raw` 供方言自愈与 B1 视觉错误分类使用；直连 Mistral（`{"object":"error","message":"...","code":"3051"}`）与 SiliconFlow（`{"code":20041,"message":"..."}`）返回顶层扁平错误对象时同样读取顶层 `message`/`code`/`type`/`param`（2026-12-03 实测核实，实录 Mistral 3051 顶层 `param` 为 `null`、SiliconFlow 20041 仅含 `code`/`message`/`data`，非空顶层 `param` 拆包属兼容处理）。网关把 `thinking`/`reasoning`/`reasoning_effort` 互译后返回的报错允许在当前步骤确实发送了思考成员时跨同义字段步进梯子（2026-12-02 实测 OpenRouter Mistral 3051 与 Anthropic `z-ai/glm-5.3-flash` 核实）。参数名修复优先于思考步进，单次调用内用已试 `tokenField` 集合与完整有效请求体指纹防止横跳，有界尽力上限为 6 次实际请求（`_AI_DIALECT_MAX_ATTEMPTS = 6`），每次重过 `beforeRequest`；401/402/429/5xx、取消、空正文或输出截断不得触发额外请求。Ask 深度思考（16384）、AI 词典生成（8192）与整页翻译（4096–8192）允许最多一次明确的 400/422 `maxTokensCap` 上界降级并记忆 7 天（仅 4096 常规消费路径默认不开启）。

同一个包装器还管请求体参数方言（K133）：输出上限字段名是 per-provider 列 `tokenField`（openai = `max_completion_tokens`，其余留空即 `max_tokens`），`temperature` 则**不声明**——它在单一 provider 内逐模型变化（如 gpt-5、Kimi K3.1 Pro 只接受固定值 1），在服务端 400 点名不支持或明确固定值拒绝后按意图隔离剥掉（Ask 开思考亦显式传 `omitTemperature: true`）。两种修复都从服务端响应读出（`handleAIError` 挂 `err.paramHint` / `err.paramRefusalKind` / `err.maxTokensHint`），按 v3 键（`[3, protocol, provider, endpoint, model, dialectSig, intent, hasImages]`，端点路径/查询经 `_aiEndpointDigest` 摘要不落明文）隔离并保留 7 天，记在 `storage.local` 的 `pbpAiParamFix` / `pbpThinkReject`（Web Locks 串行写），**绝不做按 model id 的静态 allowlist**。Anthropic 的 `callAnthropicMessages` / `_streamAnthropicMessages` 用的 `max_tokens` 语义不同，永远不参与 `tokenField` 改名；两函数由内置 Claude 与 Anthropic 格式端点共用：base 含版本段，拼接 `/messages`，只发 `x-api-key`，不发 Bearer；`callAI` / `callAIStream` 按解析出的 `target.protocol` 派发，`target.error` 非空时在任何请求之前抛错。

改动后用 options 页联通性测试（options-connectivity.js）逐家验证；出现 400 先读服务端指向的参数；不得把任意 400 推断为思考字段不兼容。

新增 provider、改默认端点或新增任何数据出口 → privacy.md 的 Network Requests / Permissions / Third-Party 三处必须同步披露（release.sh 文档硬门会拦，host 权限铁律见根文件）。

> 公共响应契约（非流式与流式）、按任务声明输出要求与能力记录边界自 2026-11-05 起在 `ai-response.md`（paths：ai.js、dict-entry.js）。

## popup AI 调用代理（自根 CLAUDE.md 目录结构迁来）

background.js 是 popup AI 调用代理（PBP_AI_CALL → pbpRunPopupAiCall，两道 getCurrentBookmarkAuth 门，覆盖白名单 PBP_AI_OVERRIDE_FIELDS 在 shared.js）。
