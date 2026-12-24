# dsh-Omnia 技术说明与边界

## 架构

- **Host 插件**：注册四个固定 Omnia LLM 路由（`omnia-claude`、`omnia-pi`、`omnia-opencode`、`omnia-team`）并另注册通用 `omnia-custom`，负责引擎检测、官方 npm 托管副本、模型目录、外部原生会话映射、团队内核、Git worktree、合入/丢弃、权限与持久状态。DSH 作为领队的团队绑定到 DSH 原生会话并使用原生 DSH 模型循环。
- **自定义 Agent**：额外注册 `omnia-custom`。`state.customAgents` 保存用户添加的定义（名称、启动命令、参数模板、模型列表）。左侧单 Agent 和 Agents 管理页均可新增/移除；模型在宿主目录中编码为 `<agentId>::<modelId>`，右侧原生菜单按当前自定义 Agent 过滤。`runCustomAgent` 解析带引号的参数模板、替换占位符，在 Windows 上解析 npm `.cmd` 启动入口，纯文本 stdout 流式回传；每轮附带可见历史，无厂商特定会话恢复假设。
- **外部过程投影**：`lib/activity.mjs` 提供活动输出桥；Claude 将顶层 assistant 的 `thinking` / `tool_use` 与 user 的 `tool_result` 配对，Pi 读取 `thinking_delta` / `message_end` 的 thinking、toolCall 块及 `tool_execution_end`，OpenCode 读取 `reasoning` 与完成态 `tool_use.part.state`。适配器按原生 StreamChunk 发出 reasoning 或 tool-call 块；保留虚拟工具 `omnia_external_tool_call` 仅对 Omnia provider 可见，工具体按 callId 取出已记录的真实输出、调用 `concludeTurn()` 结束循环。客户端 `tool.call.toolview` 为保留工具名注册可展开卡片（输入参数、状态、真实输出）。不发送宿主机命令、不重复调用外部模型。
- **Client 插件**：在 `conversation.input.right` 注册双模式 Omnia 工作 Agent 选择器（单 Agent / 团队角色配置），在 `sidebar.panellist`/`main` 注册 Omnia 管理台，并向原生 `sessionPanelActivities` 注册分配 Agent 的活动源。**不改写或重绘 DSH 原生模型按钮与菜单**：保留官方 `conversation.input.model` 触发按钮、两级“模型 / 推理等级”菜单、搜索、键盘导航和主题材质；仅通过客户端 per-session `modelDirectories` 适配器把模型目录过滤为当前 Agent / 团队领队的目录，并把原生菜单的选择转交 Omnia 后端。Omnia 选择器使用与原生 Menu 相同的 `--dsw-menu-surface-fill`、`--dsw-menu-backdrop-filter`、`--dsw-elevation-prominent`、`--dsw-radius-lg`、`--dsw-alias-interactive-bg-hover` 等默认主题变量；引擎图标使用官方 Claude、DeepSeek、Pi、OpenCode 标志，并随浅色/深色文字色适配。
- **真实引擎**：Claude Code 通过 `claude -p --output-format stream-json`，Pi 通过 `pi -p --mode json`，OpenCode 通过 `opencode --standalone run --format json` 运行并归一化流式事件。原生会话按 DSH 会话 + 工作 Agent（provider）保存，同一 Agent 内换模型或续聊时续用同一原生会话。每个映射记录 `syncedHistoryCount`；只有当它与此前可见消息数一致才恢复原线程，否则视为中途切换：从 DSH 共享消息中过滤掉合成提醒，只保留真实 user/assistant 对话，作为 handoff 提示交给新引擎建立新线程。Pi 的长 handoff 超过 16K 字符会写入 `%DSH_HOME%/omnia/native/handoffs` 并以短提示指示原生 read 工具读取，避免 Windows 命令行长度上限。
- **领队工具注入**：Claude 与 OpenCode 使用每次运行生成、带随机能力令牌的本地 stdio MCP bridge；Pi 使用每次运行临时加载的 Omnia 扩展；DSH 原生领队直接使用宿主注册的 `omnia_*` 工具。DSH/Pi/OpenCode 工人及外部引擎工人执行真实原生会话。普通只读成员不被授予领队团队工具。
- **状态**：`%DSH_HOME%/omnia/state.json` 原子写入团队、运行、任务、消息与原生会话映射（含 history 同步计数）；任务日志在 `logs/`，工作树在 `worktrees/`，原生会话存储在各引擎自己的目录或 `native/` 下。供应商密钥不进入 Omnia 状态。旧版 `lockedSessions` 字段仅作兼容保留，不再阻止任何切换。

## 已实现能力

- 检测 DSH、Claude Code、Pi、OpenCode 的版本、来源、路径、登录/模型就绪状态与模型目录。Claude Code 没有 `models` 命令，因此合并读取 `CLAUDE_CONFIG_DIR`（默认 `~/.claude`）的 `settings.json` 与当前项目 `.claude/settings.json`、`.claude/settings.local.json`：同步活动 `model`、`modelPicker.options` 的 label/model/description、`CLAUDE_CODE_MODEL_CAPABILITIES` 对应的思考等级以及默认 `effort`；活动模型排第一。Pi/OpenCode 的模型探测与当前工作目录绑定，目录变化会触发重新同步。
- 模型上下文能力：Pi 从 `--list-models` 的 `context` / `max-out` 列解析真实 token 上限；Claude 读取 `CLAUDE_CODE_MAX_CONTEXT_TOKENS` 等配置并有安全默认；OpenCode 读取自身解析后的 provider 配置，对本机自定义 OpenAI-compatible provider 的 `/models` 元数据补齐每个模型的 `context_window` / `max_output_tokens`（例如 magpie 的 `open-design/deepseek-v4.1-flash-1214` 为 `1,048,000` 上下文、`384,000` 最大输出），未知模型用保守默认。`listModels` 返回目录用扁平 `contextWindow`/`maxTokens`，`resolveModel` 返回 DSH LLM 能力校验要求的嵌套 `context:{contextWindow}` 和 `defaultMaxTokens`，避免切换时上下文压缩误报。
- 对缺失的 Claude Code、Pi、OpenCode 提供 Omnia 托管 npm 安装（暂存目录 → 校验版本/入口 → 原子切换 current → 可回滚）。
- 左侧 Omnia 管理台：概览、Agents、Teams、任务中心、设置；支持安装进度、轮询刷新、团队编辑、任务追加指令、停止、查看 Diff、合入、丢弃。
- 输入框左侧 Omnia 选择器只列出 DSH、Claude Code、Pi、OpenCode 与已保存团队，不混入模型条目；右侧完全沿用 DSH 原生模型菜单，但只列出当前 Agent 的模型，并继续使用原生搜索、选中标记、推理等级子菜单与键盘操作。每个 DSH 会话独立记住各 Agent 上次选择的模型；已开始的对话仍可在同一 Agent 内换模型，原生会话上下文会保留。
- 输入框左侧改为原生紧菜单风格的两种模式。单 Agent 模式用简单行直接选择 Agent；团队模式可在输入框内添加角色并逐角色配置 Agent、模型、思考强度与只读/可写权限，星标决定唯一领队，支持从已保存团队载入。确认团队后，底部 Agent 栏以领队 Agent 的官方标志和「XX 领队」显示，右侧原生模型按钮显示领队配置的模型和思考程度（Claude/Pi 等非 DSH 领队由原生目录适配器合成领队模型元数据）。
- 中途切换与上下文继承：工作 Agent、模型、团队在整段对话中均可随时切换，无锁定提示或后端限制。新选中的外部引擎收到 DSH 共享对话的交接提示；切回先前引擎若已有更新的对话则创建带完整历史的新原生线程，若连续使用则恢复原线程。所有可路由模型向 DSH 提供 `context: { contextWindow }` 与默认输出上限（Claude 读取配置/合理默认，Pi 从模型目录解析真实 context/max-out，OpenCode 提供安全默认），确保切换时 DSH 的上下文压力与压缩逻辑可工作。
- 主题一致性：主按钮统一使用 DSH 原生 `--dsw-alias-button-primary-fill` / `--dsw-alias-label-primary-foreground`，修复深色模式下白底白字；团队「载入已保存团队」不再使用会弹出白色系统菜单的 `<select>`，改为使用原生菜单材质、label-primary 和交互 hover token 的自定义菜单。
- 原生后台任务角标：注册 `sessionPanelActivities` 的 `omnia-agents` 活动源，标题为「后台任务」。它每约 1.1 秒读取轻量 `activity_state`，将 `queued/running` 任务按成员去重为活动项；原生 `SessionPanelToggle` 在会话面板收起时自动显示「后台任务 N」，展开后按 Agent 列出执行中/排队中状态，活动项详情携带引擎、模型与任务 ID。没有分配任务时活动源计数为零并自动隐藏。
- 四个真实引擎均可作为工作 Agent；DSH、Claude Code、Pi、OpenCode 均可作为团队领队或工人，成员独立模型/思考强度；只读/写模式。
- 团队内核并发队列、任务状态、等待、追问、取消；发布/续用原生态会话。
- 写任务独立 worktree、任务分支快照、diff、主分支合入与丢弃；主工作区未批准前保持不变。

## 已知边界

- 首版支持 Windows Desktop + DSH 0.3.0-rc.4；不宣称 macOS/Linux 已验收。
- 中途切换会把可见文本对话作为交接上下文；原生引擎内部的二进制附件、被隐藏的 reasoning 与未投影到 DSH 消息流的工具内部细节不会搬运，工作区文件与外部工具的实际状态仍在原工作目录中。切换期间目标引擎前缀缓存可能首次为冷，随后正常复用。
- 外部引擎以非交互/无头模式运行，权限模式使用引擎原生 flag；统一审批卡尚非首版的完整交互审批面。
- 外部引擎内部的原生工具调用细节保留在引擎自己的会话/日志中，DSH 消息流展示其文字输出与最终结果；Omnia 任务中心展示团队级状态与交付。
- 只读模式的强制程度取决于引擎：Claude 使用 plan 权限模式，Pi 限制内置工具为 read，OpenCode 使用 plan agent；DSH 工人的只读主要依赖角色指令与权限继承。
- 工作 Agent 图片、附件透传、跨供应商统一 API Key 保险库、预算硬闸、移动端与自动合入不在首版范围。
- 外部引擎账号与套餐由各官方产品管理；模型目录只列出该引擎当前实际上报的模型/别名，因账号、渠道和缓存可能随时间变化。

## 本地控制接口

插件在 `%DSH_HOME%/omnia/control-token` 生成仅当前用户可用的随机令牌，`/api/omnia-internal/rpc` 需 `x-omnia-token` 才能调用，用于本机自动化验收与脚本。浏览器 UI 走 DSH 自身鉴权的 `/api/omnia/rpc`，不使用该文件。

## 外部引擎 token 与缓存统计

- DSH `TokenUsage` 的桶是互斥的：`inputTokens` 只含未缓存输入，`cacheReadTokens` / `cacheWriteTokens` 单列，`outputTokens` 包含可见输出与推理，`reasoningTokens` 是输出子集，`totalTokens` 等于四桶之和。DSH 缓存命中率公式为 `cacheReadTokens / (totalTokens - outputTokens)`。
- Claude Code：从 `result.modelUsage` 各模型条目的 `inputTokens`、`outputTokens`、`cacheReadInputTokens`、`cacheCreationInputTokens`、`thinkingTokens` 映射（兼容 snake_case 原始 usage），聚合整个原生 turn；不再只取 input/output 而丢掉缓存字段。
- Pi：从每条 assistant `message_end.message.usage` 映射 `input`、`output`、`cacheRead`、`cacheWrite`、`reasoning`。一次 Omnia 回复内的多步骤工具调用逐次累加，而不是被最后一次覆盖。
- OpenCode：从每条 `step_finish.part.tokens` 映射 `input`、`cache.read`、`cache.write`、`output + reasoning` 并标注 reasoning 子集，多步骤同样累加。
- `lib/usage.mjs` 统一验证非负安全整数、重建 exact total 并保证 reasoning 不超过输出；适配器始终发出完整四个桶（包括真实的 0），DSH token-meter 可正常归一化并展示缓存命中率。

## DSH 0.4 兼容

- DSH `0.4.0-alpha.1` 升级后，旧清单的 `engines.dsh: >=0.3.0-rc.4 <0.4.0-0` 被新宿主判为 `incompatible-version`，因此插件源文件虽在但不会激活。现已将清单升级为 `0.1.1`、要求改为 `>=0.4.0-alpha.1 <0.5.0-0`。
- 对照 `v0.3.0-rc.4` 与 `v0.4.0-alpha.1` 升级指南检查：Omnia 不使用被移除的 `agentCarrier`、`agent/request-error` 监听、旧工作区存储 API 或布尔 prepend 监听参数；现有 `ctx.llm.registerAdapter`、`ctx.tools.include/register`、模型目录与 Client slots 在新宿主上可加载。状态回报改为读取自身包版本与当前 Runtime 版本，不再硬编码 `0.1.0 / 0.3.0-rc.4`。
- 升级后真实启动验证：`Omnia 0.1.1` 在宿主机 `0.4.0-alpha.1` 在线，控制接口 bootstrap 成功；四个引擎均为 `ready`，两个已有团队、会话配置与 `customAgents` 数据保留；8 个 Node 回归测试通过。

## 多协议扩展（0.2.0）

- 分层：`RuntimeRegistry` 的统一 Agent 目录 + `runExtendedAgent` 协议适配 + `runAcpAgent` 通用 ACP。新引擎 ID 为 `codex / antigravity / gemini / hermes / kimi / qoder`，对应 DSH provider `omnia-codex / omnia-antigravity / omnia-gemini / omnia-hermes / omnia-kimi / omnia-qoder`；团队校验改为读取 `AGENT_IDS`，所有外部引擎仍可切换并获得上下文交接。
- Windows npm `.cmd` 启动器不再通过 cmd shell 拼接含空格路径：解析到同目录包的 Node 入口（Codex `bin/codex.js`、Gemini `bundle/gemini.js`、Kimi `dist/main.mjs`、Qoder bundle dispatcher）后由 `process.execPath` 直接启动，避免 cwd 含空格被拆分。
- 事件归一化：Codex `item.completed/turn.completed`；Antigravity `event=init/step_update/result` 的 text_delta、thinking_tokens、cache_read_tokens、total_tokens；Gemini/Claude 风格 assistant block、tool_use/tool_result 与通用 message/reasoning/tool/result；usage 由 `createUsageAccumulator` 统一成互斥桶并保证 reasoning 仅为 output 子集。
- 会话与成本：扩展 Agent 首轮捕获原生 session/thread/conversation ID 并持久化 `syncedHistoryCount`，连续第二轮走原生恢复只发送新问题；通用 ACP 使用 `session/load` 恢复。自定义 CLI 无协议时仍保留完整历史回退。
- 真实运行验收：Antigravity `agy 1.6.4` 经 Omnia 适配器输出 `AGY_ADAPTER_OK`，捕获 session 并回报真实 usage；同会话恢复后第二轮输出 `CONTINUED_OK`，`cacheReadTokens 49098`。经真实 DSH 会话选择 `omnia-antigravity`，第一轮 `AGY_DSH_OK` 返回且 usage `input 25811 / cacheRead 0 / output 45 / reasoning 37`；第二轮 `AGY_SECOND_OK` 返回且 `input 30747 / cacheRead 47212 / output 127 / reasoning 105`，证明原生缓存与用量均贯通。
- 其他已安装 CLI：bootstrap 实际发现十个 Agent，其中 Codex 0.179.0、Gemini 0.74.1(6 个模型)、Hermes 1.0.8、Kimi 2.10.0、Qoder 1.1.111 均检测为已安装；真实调用受各自登录/网络状态影响（本轮 Codex 请求超时、Gemini 缺 API key、Kimi prompt failed、Qoder 要求登录），不是适配器加载错误。离线协议夹具覆盖 Codex、Gemini、Antigravity、ACP 以及原有全部能力，12 个测试通过。

## 0.2.1 账号保护与品牌图标

- `guard.mjs`：按 Provider 键的 Promise 队列 + 默认 1500ms 冷却，防止团队或并发 DSH 会话对同一官方 CLI 账号突发并发；通过 `OMNIA_PROVIDER_MIN_GAP_MS` 调整，取消信号可中断等待。`classifyProviderError` 将 429/限流、认证、额度、网络错误映射为 `PROVIDER_RATE_LIMITED / PROVIDER_AUTH_REQUIRED / PROVIDER_QUOTA_EXHAUSTED / PROVIDER_NETWORK`，不增加自动重试。
- `runEngine` 统一经过 guard；自定义 CLI 与 ACP 路径也按 agent id 串行。Omnia 不读取凭据、不自动换号、不改指纹；原生 CLI 内部重试仍由厂商控制。
- 新增六引擎图标：Codex 嵌入 OpenAI 矢量结形标志；Antigravity、Gemini、Hermes、Kimi、Qoder 的官方品牌 PNG 缓存到 `assets/agents/` 并嵌入 `EXTENDED_BRAND_ICONS`，不依赖在线 favicon。测试校验不存在字母占位图标。
- 回归：15 个测试全部通过，新增同 Provider 串行与冷却时间、错误码分类、官方图标内嵌测试。

## 0.2.2 Paseo 协同状态桥（右上角原生活动条）

- 根因：截图中的 Claude 领队在 Bash 工具里执行 `paseo.cmd run --provider ... --title ... --no-wait --json` 创建了 3 个 Paseo 顶层 Agent（`ParentAgentId: null`，不属于 Omnia `runs/tasks`，也不是 DSH `subagents`）；Omnia 已注册的 `sessionPanelActivities` 活动源只读取自己的任务表，因此原生「后台任务」角标一直为空。此时 Paseo 状态为 `part-claude` / `part-codex` running、`part-pi-opencode` idle。
- `lib/paseo.mjs`：`readPaseoAgents` 直接读取 `~/.paseo/agents/<scope>/<id>.json`（忽略 archived/internal），`paseoActivityItems` 将 running/initializing/permission 等活跃状态映射为 DSH 原生活动项（标题、状态文本、provider · model、Paseo 短 ID、创建时间）；空闲/完成 Agent 不计入。`PaseoMonitor` 两条绑定路径：① `adapter` 的 `emitActivity` 捕获任意引擎工具输入/输出里的 `paseo` 调用及返回 `agentId`，写入 `store.paseoBindings` 持久化；② 对旧会话或重载场景，从 `nativeSessions` 找到本 DSH 会话的 Claude 原生日志（`~/.claude/projects/*/<sessionId>.jsonl`）或 Pi 原生日志，增量扫描其中出现的 Paseo Agent UUID。`idsFromLog` 仅追加读取新增字节并按行缓存，避免重复读取整份日志。
- `index.js` 的 `activity_state` 在当前会话上下文返回 `{ tasks, paseoAgents }`；`client.js` 的 `activeAgentItems(result)` 合并两类活动项并继续按时间排序、以稳定 id 去重。`activity_state` 只读磁盘和内存，不启动任何 Paseo/Agent CLI；`resolveNativeLogs` 查找到路径后缓存，避免轮询反复遍历项目目录。
- 真实验收（DSH 0.4.0-alpha.1，插件 0.2.2）：`activity_state` 对 `session-74f024a8-660c-4c0e-a26a-18bcd718d9c2` 返回 `paseoAgents: [{ id: 'paseo-agent-4f71447d-...', text: 'part-claude · 执行中', ... }]`、`tasks: []`，同刻 `paseo ls --json` 仅 `part-claude` 仍为 running（`part-codex` 已转 idle）。在 DSH 窗口只读观察该会话顶栏，原生会话面板按钮无障碍文本为「会话面板 后台任务 1」，原会话仍不显示该 Paseo Agent；切换验证后已切回原会话。监测 7 秒内无 `paseo ls` 等探测进程被启动。
- 回归：新增 `test/paseo.test.mjs` 覆盖磁盘状态过滤、活动项结构、Claude 原生日志绑定与增量更新、任意引擎工具活动绑定、忽略无关 UUID/非工具事件；全部 18 个测试通过。

## 本轮验收记录

以下均在当前 Windows Desktop + DSH 0.3.0-rc.4 环境实际执行：

- 原生风格对照：先在关闭 Omnia 的隔离真实 DSH Web 实例记录官方模型按钮、根菜单（模型 / 推理等级 / 智能体团队协作）、模型面板与推理等级面板；启用新版 Omnia 后确认右侧仍由官方组件渲染，结构和交互保持一致。
- 原生菜单过滤：在未配置 `modelPicker`、回落默认别名的目录里，选 Claude 后只列 Claude Sonnet、Claude Opus、Claude Haiku（分组 `Omnia · Claude Code`）；通过原生菜单点选 Claude Opus 后触发按钮更新为 `Claude Opus · High`，左侧仍为 `Claude`，再经原生“推理等级”选 Max 后更新为 `Claude Opus · Max`。选 Pi 后进入原生“模型”面板，仅含 Pi 的模型目录与原生搜索框（分组 `Omnia · Pi`）。选团队后右侧原生触发按钮显示领队模型，模型面板只保留一个当前团队配置。
- 配置模型直连同步（用户反馈修复）：实际环境中 Claude `settings.json` 通过代理配置了 55 个 `modelPicker.options`，活动模型为 `open-design/deepseek-v4.1-flash-eco[1m]`、默认 effort `high`。修复后 Desktop 宿主目录返回 Claude 55 个模型（首个即活动模型），隔离真实 Web 中选择 Claude 后右侧原生按钮显示 `deepseek-v4.1-flash-eco · open design · High`；打开原生模型列表为 55 项，通过原生列表切换到 `DeepSeek V4.1 Flash 1214 · routing group` 后触发按钮同步更新。用户已有的旧选择 `sonnet` 在刷新后自动迁移到新的配置默认模型，不再显示空模型。原生目录适配器在 DSH 宿主目录滞后或缺少 Omnia provider 分组时，也直接用 Omnia 同步到的引擎目录填充并强制当前 provider/model，不再依赖可能过期的 Host catalog。
- 双模式验收（隔离真实 DSH Web + Playwright）：单 Agent 页为紧凑 288px 原生材质菜单，官方图标 + 单行 Agent 名称、右侧选中勾。团队页宽度 404px：默认从当前 Agent 创建一个领队角色；点击“添加角色”新增 Pi 角色并自动带默认模型/思考/权限；角色 Agent 改为 OpenCode 后模型与思考自动刷新；可写权限、星标改选领队（始终仅一枚实心星标）、载入已保存的四角色团队均验证成功。
- 领队栏验收：选择 DSH 领队时底部显示官方 DeepSeek 标志 + `DSH 领队`，右侧原生按钮显示对应 DSH 模型与 High；改选 OpenCode 为领队后底部显示 `OpenCode 领队` 与 `deepseek-flash`；载入 Claude 领队示例后底部显示 `Claude 领队`，右侧原生按钮显示 `Claude Sonnet · Medium`。
- 后台角标验收：在 DSH 会话面板收起状态发送并行任务，监听原生 `[data-session-panel-toggle]` 的实时文本，观察到 `后台任务 1` → `后台任务 2`（Pi 与 DSH 两个成员同时有任务）→ 归还到 `1` → 清零后恢复纯「会话面板」；展开时可查看原生活动分区。原生角标由 DSH 自己渲染，Omnia 只提供活动快照。
- 用量修复验收：真实 Omnia→Pi 会话连续两轮，DSH `assistant/message.usage` 分别为 `input 2321 / cacheRead 15232 / output 8 / total 17561`（命中 86.8%）与 `input 2182 / cacheRead 17536 / output 8 / total 19726`（88.9%）。真实 Omnia→OpenCode 回合为 `input 15830 / cacheRead 1280 / output 236 / total 17346 / reasoning 226`（命中 7.5%）。真实 Omnia→Claude 同会话：首轮上游真实报告缓存 0，第二轮报告 `input 17109 / cacheRead 17024 / output 63 / total 34196 / reasoning 43`，DSH 命中率显示为 49.9%，不再恒为 0。三种引擎的持久化 usage chunk 都满足 `total - output = input + cacheRead + cacheWrite`。
- 模型记忆验证：依次切 Claude → Pi → OpenCode → Pi → Claude 时各 Agent 自动恢复上次模型；相同 Agent 内可随时切换模型与思考等级。
- 中途切换与上下文继承验收：真实新会话先由 Pi 记住 `VIOLET-824`（第一轮 usage `input 2323 / cacheRead 15232 / output 4`）；不新建对话直接切 Claude，Claude 新线程回答出 `VIOLET-824 AMBER-516`，证明继承 Pi 历史并理解最新要求；再切回 Pi 询问整段对话的两枚暗号，Pi 新线程回答 `VIOLET-824 AMBER-516`，证明也补到了 Claude 期间的新内容。选中时 `locked=false, canSwitchAgent=true`，无任何拒绝。期间发现并修复 DSH 压缩报错：适配器 `resolveModel` 需返回嵌套 `context.contextWindow` 与 `defaultMaxTokens`，而非仅目录用的扁平字段；修复后真实切换成功。
- OpenCode 切换复验：真实 Pi 会话记住 `CEDAR-909` 后，直接切换为 OpenCode 模型 `magpie/open-design/deepseek-v4.1-flash-1214` 并发送测试；DSH 回合成功返回 `CEDAR-909 OC_SWITCH_OK`，没有 `MODEL_SWITCH_COMPACTION_FAILED`。该 OpenCode 模型同步后的真实上下文能力为 `1,048,000` / `maxTokens 384,000`，而不是此前导致误压缩的错误默认值 `200,000`。
- 自定义 Agent 验收：通过 `save_custom_agent` 添加测试定义（`node -e` 读取 stdin 并输出 `CUSTOM_ECHO:` 前缀，模型 `default,smart`），创建一个新 DSH 会话选择 `custom:<id>` 与模型 `default`，真实返回 `CUSTOM_ECHO:HELLO_CUSTOM_42`；`delete_custom_agent` 后定义从状态移除。Agents 页与对话框在真实隔离 Web 中渲染正常，展示 Codex/Gemini CLI/Qwen Code/Cursor Agent/Goose/自定义模板。
- 执行与思考投影验收：真实 Claude Code 被要求读取项目 package.json，DSH 持久化 assistant 块为 `reasoning(223 chars) + tool-call(omnia_external_tool_call, Read/package.json) + text("dsh-omnia")`，`tool/result` 含真实 Read 输出且 `turn/end completed`；真实 Pi 与 OpenCode 同样生成外部工具卡片和真实文件输出，且均只执行一次、未触发第二次模型补全。
- 单工作 Agent：真实 Pi（含 Omnia 托管副本）、Claude Code、OpenCode 分别收到输入并在 DSH 会话中返回指定文本；选择外部会话不改写 DSH 全局默认模型。
- 团队领队：Claude、Pi、OpenCode 与 DSH 原生会话分别作为真实领队调用 Omnia 工具，把只读任务派给成员并收到结果；标题生成请求已被识别为辅助请求，不再重复创建团队或运行领队。
- 写隔离：OpenCode 实现在临时 Git 测试仓库的独立 worktree 创建文件并生成任务分支提交；合入前主工作区中没有该文件，`get_task_diff` 返回新增文件 diff，用户显式 `merge_task` 后主分支才出现提交与文件。
- 托管安装：通过 Omnia 一键安装 Pi 1.11.0 到 `%DSH_HOME%/omnia/runtimes/pi/...`，校验并切换为 managed，随后用该托管副本完成真实回复；原本的系统 Pi 入口保持存在。
- 人工续跑：对已完成的 Pi 成员任务追加指令，续用原原生会话成功返回后续结果；本轮并发验收中暴露的 Windows 原子改名竞争已增加重试/回退并重新加载插件。
- 最终工作区清理了全部测试运行/任务；插件状态保留一个可编辑的示例团队「Omnia 交付小队」与 Pi 托管安装记录。
