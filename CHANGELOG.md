# 更新日志 (CHANGELOG)

## [0.3.0] - 2026-12-10

### 根治 Windows Job Object 连坐静默强杀 Bridge / Watchdog / 隧道
- **统一脱离 Job Object 拉起模块（`src/bridge/detached-launch.mjs`）**：在 Windows 平台拉起 Bridge、Watchdog、`tunnel-keepalive.ps1` 与 `cloudflared` 时，统一通过 `Win32_Process.Create`（WMI / CIM + UTF-16LE Base64 `-EncodedCommand` + `Win32_ProcessStartup` 隐藏窗口并安全继承环境变量）由系统 `WmiPrvSE.exe` 生成目标进程，100% 彻底脱离终端、Worker、Sidecar 或短命 Stdio MCP 进程的 Windows Job Object（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`）；非 Windows 平台或 WMI 创建失败时自动优雅降级为 `spawn_detached`。全面收口 `src/mcp/server.mjs`、`src/watchdog/daemon.mjs`、`src/bridge/tunnel.mjs`、`src/bridge/server.mjs`、`sidecars/ultra_companion/main.mjs` 与 `scripts/install-local.ps1`。
- **常驻进程直接写入脱敏滚动日志（`src/bridge/security.mjs`、`src/bridge/server.mjs`、`src/watchdog/daemon.mjs`）**：新增 `appendSanitizedLog`（`redactSecrets` 凭据脱敏 + 单行长度上限 + 字节阈值原子滚动裁剪），Bridge 与 Watchdog 启动、探活、自愈、轨 2 收敛、熔断与异常信号均在自身进程内同步直写 `.local/bridge.log` 与 `.local/watchdog.log`，不再依赖父进程 stdio 重定向。
- **防 Windows PID 复用误判加固**：Bridge 校验 `/health` + `localDirFingerprint` + 进程命令行身份；Watchdog 校验 `.local/watchdog-state.json` 心跳新鲜度 + `localDirFingerprint` + `daemon.mjs` 进程特征；隧道校验 `tunnel-keepalive` / `cloudflared` 命令行匹配与公网 `/health` 状态，杜绝 PID 复用导致误判存活或误杀无关进程。
- **测试验证**：新增 `tests/detached-launch.props.test.mjs`（4 组确定性种子 PRNG 属性测试覆盖命令行可逆/零注入、WMI/回退拉起、脱敏滚动日志有界性及防 PID 复用），`v0.3.0` 全量 15 个套件 70 项测试 100% 通过。

### Phase 1~3 高可靠兜底、Watchdog 双模自愈与无缝交接升级
- **Phase 1 紧急止血与进程保活**：
  - **迟到结果补录与幂等判重（`src/bridge/tools.mjs`、`src/dispatcher/protocol.mjs`）**：允许因超时/孤儿判死（`wait_timeout` / `async_wait_timeout` / `orphan_*`）的 `failed` 状态合法迁徙至 `completed`（`late_bridge_reported`），严格禁止覆盖人工明确的 `cancelled` 等终态；`report_task_result` 支持原子幂等判重（`alreadySaved: true, idempotent: true`）。
  - **巡检句柄修复与主对话区精确提取（`src/dispatcher/ego-driver.mjs`）**：修复 `buildEgoProbeWaitingScript` 未调用 `task.adopt(matched.page)` 导致的 64.7% 巡检崩溃，并显式排除 `nav, aside, [role="navigation"]` 锁定 `<main>` 最后一条模型回答正文；扩展 `classifyGeminiTabWaitingState` 精确识别 `RESPONSE_FINISHED` 与 `WEB_CONNECTION_FAILED` 提前速败。
  - **Bridge / Sidecar 保活与 HTTP 加固（`src/bridge/server.mjs`、`sidecars/ultra_companion/main.mjs`）**：Sidecar 拉起 Bridge 改为 `detached: true` + `unref()` 且重载/关闭时不杀死后台 Bridge；Bridge 注册顶层 `uncaughtException`、`unhandledRejection`、`server.on('error')` 与 `SIGINT`/`SIGTERM` 脱敏审计日志，并显式配置 `keepAliveTimeout = 65_000`、`headersTimeout = 70_000`、`requestTimeout = 300_000`。
- **Phase 2 独立常驻 Watchdog、双模隧道自愈与三轨收敛**：
  - **独立单实例守护器（`src/watchdog/daemon.mjs`）**：基于 `.local/watchdog.lock` + `.local/watchdog.pid` 按需懒启动，脱离短命 Stdio MCP 进程与 Bridge 双端互保；提供 `startupReconcile`（轨 3）与「先核验结果 -> 再轨 2 收敛 -> 最后释放 `scheduler-state.json` 槽位」僵尸清理序不变量，禁止误杀仍在生成或心跳活跃的槽位。
  - **双模隧道统一保活（`src/bridge/tunnel.mjs`、`src/bridge/config.mjs`）**：支持 `tunnelMode: 'auto' | 'ssh_keepalive' | 'cloudflared'`，统一监管 `.local/tunnel-keepalive.ps1` 与 `cloudflared`；引入 `1s -> 2s -> 5s -> 15s -> 30s` 指数退避重启及 5 分钟 `>= 4` 次失败熔断（`tunnel_degraded`），并同步升级 `gemini_ultra_doctor` 输出。
  - **轨 2 DOM+Git 基线兜底（`src/dispatcher/events.mjs`）**：派单前采集 `baselineGit` 快照，在 `RESPONSE_FINISHED` 双次正文哈希稳定且满 15s 宽限期仍无 `.json` 时自动收敛为 `status: "completed"`（显式标注 `recoverySource: "dom_plus_git"`、`verifiedByTool: false`、`verificationRequired: true` 与增量 `modifiedFiles` / `gitDiffStat`）。
- **Phase 3 无缝交接与按需主动唤醒**：
  - **单调事件流与标准交接契约（`src/dispatcher/events.mjs`）**：落盘 `.local/events.jsonl`（单调 `seq`）与 `.local/tasks/<taskId>.handoff.json`，支持跨会话/断线无缝 `reattach`。
  - **多任务聚合等待与 90s 同步保护（`src/mcp/server.mjs`）**：新增 `gemini_ultra_await`（支持 `taskIds` / `groupId` / `sinceSeq` / `mode: 'any'|'all'`，强制硬上限 `<= 90_000ms`）；`gemini_ultra_dispatch` 默认 `async: true`，显式 `async: false` 达 90s 安全窗口时优雅转交后台 Watchdog 返回 `running_detached`。
  - **按需主动推送唤醒（`src/watchdog/notify.mjs`）**：支持 `notifyTarget`（`orca_send` / `file_signal` / `none`），严格落实持久化幂等锁、防环标记 `[source=gemini-task-watchdog][no-reply]`、3s 同目标合批节流与 `redactSecrets` 严格脱敏。
- **测试验证**：新增 5 套确定性种子 PRNG 属性测试（`protocol-recovery.props`、`recovery-convergence.props`、`watchdog-healing.props`、`await-reattach.props`、`notify-safety.props`），全量 14 个套件 66 项测试 100% 通过。

### 网页端 MCP 权限弹窗/等待输入只读检测与人工接管提醒 (#8)
- **只读等待状态检测器（`src/dispatcher/ego-driver.mjs`）**：新增纯函数 `classifyGeminiTabWaitingState(snapshot)`，精准识别中英文 MCP 工具权限确认弹窗（`要允许 Gemini 使用“Write File”吗？` / `选择允许 Gemini 在此应用上执行操作` / `始终允许` / `允许一次` / `Always allow` / `Allow once`）、纯等待用户输入（`正在等待你输入` / `Waiting for your input`）、登录失效与 CAPTCHA，并提取 `toolName`；严格防误判——仅正文提到工具名但无真实权限按钮时恒返回 `waiting: false`。
- **只读巡检执行器**：新增 `probeGeminiTabWaitingState`，复用 `.local/ego-delivery.lock` 短锁，仅定位 `tabTargetId` 对应页签采集可见 DOM 快照，**绝不 `page.goto`、绝不刷新、绝不点击任何授权按钮**；命中需人工介入状态时通过独立脚本调用 `task.handOff()` 呼出 Ego 窗口，并以 `task.finish({ keep: keepLabels })` 严格保留全部活跃并发任务页签。
- **闲置巡检与槽位安全释放（`src/mcp/server.mjs`、`src/bridge/scheduler.mjs`）**：`waitForTaskResultFile` 新增可注入 `probeWaitingState`、`staleProbeDelayMs`（默认 45s）与 `staleProbeIntervalMs`（默认 30s）；持续有该任务专属心跳时巡检 0 次，静默达标后命中即提前结束并转 `needs_human_action`（记录 `reason` / `toolName` / `url` / `spaceId` / 中文授权指引），同步与异步模式均生效；`isRiskTrigger` 将 `MCP_TOOL_PERMISSION_REQUIRED` 与 `WEB_WAITING_FOR_USER_INPUT` 排除在风控冷却之外。
- **伴侣面板告警（`src/bridge/companion.mjs`、`src/bridge/server.mjs`、`sidecars/ultra_companion/ui.mjs`）**：新增 `/api/companion/waiting` 本机直连上报与 `waitingStateAlerts` 状态字段，伴侣面板顶部高亮卡在权限弹窗/等待输入的 `taskId` 与 `toolName`，`gemini_ultra_status` 同步返回 `needsHumanAction` 与 `waitingStateAlerts`；任务成功执行工具后自动清除告警。
- **测试（`tests/waiting-state.props.test.mjs`）**：新增确定性 PRNG 属性测试覆盖分类器防误判负样本、巡检时序不变量、调度冷却隔离不变量与巡检脚本安全红线，全量 9 个套件 56 项测试 100% 通过。

### 仓库迁移至 `AEmbers/gemini-task-mcp` (#7)
- 将 GitHub 仓库地址由 `AEmbers/gemini-ultra-worker` 迁移并同步为 `https://github.com/AEmbers/gemini-task-mcp`，同步更新 `README.md` 安装入口、`package.json` 与 `plugin.json` 的 `repository` / `homepage` 元数据、`rules/AGENTS.md` 与 `skills/gemini-ultra-worker/SKILL.md` 的仓库指引。
- 严格保持向后兼容：MCP 工具名（`gemini_ultra_*`）、环境变量（`GEMINI_ULTRA_*`）、插件名 `gemini-task`、MCP Server 键名 `mcp`、Bridge 显示名与本地 `.local` 运行时配置均未改动。

### 多会话多工作区弹性并发调度与隔离升级 (#7)
- **跨进程弹性并发调度器（`src/bridge/scheduler.mjs` & `src/bridge/lock.mjs`）**：基于 `.local/scheduler.lock` 与 `.local/scheduler-state.json` 实现跨进程共享调度，默认 `maxConcurrency = 5`、健康期动态扩至 `maxDynamicConcurrency = 9`（硬上限 9），超限自动进入跨进程 FIFO 队列等待；支持风控/人机验证自动退避冷却及 PID 存活/租约 TTL 僵尸槽自动回收，`doctor` 与 `status` 实时暴露全局调度状态。
- **Ego 投递短锁与多标签页真并发（`src/dispatcher/ego-driver.mjs` & `src/mcp/server.mjs`）**：通过 `.local/ego-delivery.lock` 串行化投递瞬间并立即释放；`planEgoTabAllocation` 与 `task.finish({ keep: keepLabels })` 严格保留所有其他正在并发运行的活跃任务页签，并在释放投递锁前完成 `tabTargetId` 原子绑定，杜绝多并发抢占覆盖。
- **跨进程原子配置与单实例启动锁（`src/bridge/config.mjs` & `src/mcp/server.mjs`）**：为 `.local/local.config.json` 引入跨进程文件锁 `mutateConfigAtomic` / `updateAllowedRootsAtomic`，`gemini_ultra_bridge_control` 新增 `add_roots`、`remove_roots` 与 `configure_roots(merge: true)`；`bridge_control(action="start")` 引入 `.local/bridge-start.lock` 防止多会话并发竞态争抢端口 `37820`。
- **Bridge 按 `taskId` 作用域隔离与定向插话（`src/bridge/tools.mjs`、`src/bridge/companion.mjs`、`sidecars/ultra_companion/`）**：为 9 个 Bridge 工具补充可选 `taskId` 参数，强制将路径限定在各自任务 `allowedRoot` 内、`read_only` 任务硬拒写/命令工具、按 `taskId` 写入独立 `.heartbeat.json` 心跳续命防串台，并支持 Companion 侧边栏按 `taskId` 定向插话。
- **并发与属性测试（`tests/concurrency.props.test.mjs`）**：新增 8 项测试覆盖弹性调度状态机、6 子进程并发增量白名单、跨仓作用域越权、独立心跳续命、多 Tab 保留、定向插话、4 子进程单实例启动与 `tabTargetId` 锁内绑定时序（全量 8 套件 50 项测试 100% 通过）。

### 统一网页端 Bridge 显示名与 Ego 固定 Space 名称为 `Gemini Task` (#6)
- 将 `DEFAULT_BRIDGE_CONFIG.bridgeDisplayName`、`sidecars/ultra_companion` 默认显示名与 MCP `initialize` `serverInfo.title` 统一为 `Gemini Task`。
- 将 Ego 固定复用 Space 名称 `FIXED_EGO_SPACE_NAME` 更新为 `Gemini Task`，并同步清理遗留的 `gemini-ultra-worker` 与 `gemini-ultra-worker-guw_*` 孤儿 Space。
- 同步更新 `tests/dispatcher.props.test.mjs` 默认 `bridgeDisplayName` 与单 Space 复用清理断言。

### 重命名插件与 MCP Server 为 `gemini-task` (#5)
- 将 `plugin.json` 重命名为 `"name": "gemini-task"`、`"displayName": "Gemini Task"`；
- 将 `mcp_config.json`、`scripts/install-local.ps1` 与 `src/mcp/server.mjs` 的 MCP 键名与服务标识改为 `mcp` / `gemini-task`（Antigravity 宿主拼接为 `gemini-task_mcp`，最长工具全名 47 字符 <= 64 字符）；
- 同步更新 `rules/AGENTS.md` 与 `tests/dispatcher.props.test.mjs` 断言（保留网页端 `Gemini Ultra Worker Bridge` 名称免重绑）。

### 单一固定 Ego TaskSpace 复用与孤儿空间清理 (#4)
- 修复 `src/dispatcher/ego-driver.mjs`：不再按 `taskId` 每次新建 `gemini-ultra-worker-<taskId>` Space；改为固定复用唯一的常驻 Space（`FIXED_EGO_SPACE_NAME = 'gemini-ultra-worker'`），按 `ownership` 自动 `claimTaskSpace` / `takeOverTaskSpace` / `taskSpace` 并 `adopt` 既有页签，派单前自动扫描并关闭所有遗留的 `gemini-ultra-worker-guw_*` 孤儿 Space（`finish({ keep: [] })`）。
- 在 `tests/dispatcher.props.test.mjs` 新增 100 组确定性属性测试验证单 Space 复用与孤儿空间清理逻辑。

### 超时续命与 Ego 派单解析修复 (#3)
- 修复 `src/mcp/server.mjs`：`gemini_ultra_dispatch` 默认 `waitTimeoutMs` 由 `180000`（3 分钟）提升至 `900000`（15 分钟，上限 `1800000`），新增 `computeEffectiveDeadline` 与 Bridge 审计日志活跃自动续命（最长 30 分钟），防止跨文件长任务执行途中被误杀。
- 增强 `handleStatus`：当历史/超时任务因 `async_wait_timeout` / `wait_timeout` 先记为 `failed`，但随后收到 `report_task_result` 终态结果落盘时，自动恢复真实终态并标记 `lateResultRecovered: true`。
- 修复 `src/dispatcher/ego-driver.mjs`：为 `buildEgoDispatchScript` 增加 `resultFilePath` 直接落盘与顶层 `try/catch`（`EGO_SCRIPT_EXCEPTION`），`dispatchViaEgoBrowser` 优先读取结果文件再回退 `stdout`/`stderr` 解析，根治 Windows 下 `EGO_OUTPUT_UNPARSABLE`。
- 补充 `computeEffectiveDeadline`、`readEgoDriverResultFile`、Bridge 活跃续命与迟到结果恢复属性/集成测试，并同步更新 `rules/AGENTS.md` 与 `SKILL.md`。

### 调度规则优化 (#2)
- 升级 `rules/AGENTS.md`：明确固定使用纯 Task 模式积极外派（覆盖 `read_only` 调研与 `read_write` 编码/重构/补测试），强化子代理强制优先路由。
- 新增通道故障自愈闭环：遇 Bridge 未启动或隧道掉线等可修复故障时，强制先派内置 `Model: "flash"` 子代理修复通道并验活，再由网页端 Task 执行主任务，避免静默回退消耗主控额度。
- 在 `rules/AGENTS.md` 内联 `gemini_ultra_*` Lazy MCP 常用参数速查表，消除每次派单前查 Schema 的阻力。

## v0.2.0 (2026-12-07)

### 新增功能
- **Antigravity 右侧边栏审批伴侣 Sidecar（`sidecars/ultra_companion`）**：
  - 新增 `Gemini Ultra 伴侣` Sidecar 服务与 Web UI，支持查看本地 Bridge 状态、工作区白名单 `allowedRoots` 配置、工具实时活动流（SSE）与审批历史。
  - 新增本地审批门禁与分类权限策略（`read` / `write` / `exec` 分别配置 `auto` / `ask` / `deny`，`report_task_result` 保持 `always_allow`），支持单次批准、会话同类放行、拒绝及超时拒绝。
  - 新增本机直连防护 `isLocalDirectRequest`：`/api/companion/*` 管理接口仅放行本机直连请求，拦截携带 `X-Forwarded-*` / `Forwarded` / `Via` 等转发头的远程访问，且不向外暴露静态 Token。
- **任务中途插话队列（`supplement` / `interrupt`）**：
  - 支持在任务执行期间排队发送「普通补充（`supplement`）」与「转向打断（`interrupt`）」指令，并在后续 `tools/call` 返回载荷中按序消费送达（附带 `_companion_interjections`、`_companion_note` 与 `_companion_interrupt_notice` 字段）。
  - 支持撤回未消费插话、30 分钟默认过期清理及 50 条已消费历史上限控制。
- **MCP 服务标识与调度优化**：
  - 将 `mcp_config.json` 与 `scripts/install-local.ps1` 中的 MCP Server 键名缩短为 `ultra`，使宿主拼接后的工具全名控制在 64 字符以内。
  - 优化 `readAuditTail` 大文件尾部逆向分块读取（兼容跨块多字节 UTF-8），并增强 `ego-driver` 输出标记检索（同时覆盖 `stdout` 与 `stderr`）及 Task 模式自动切换。

### 安全修复与重构
- **6 项冗余消除**：收敛 `config`、`oauth`、`security`、`server`、`tools` 与 `dispatcher` 中的重复配置归一化、路径校验、异常构造与状态处理逻辑。
- **7 项形式化反例修复（P1–P7）**：
  - **P1**：拦截悬空符号链接逃逸与 Windows NTFS ADS（备用数据流）敏感文件名访问。
  - **P2**：消除 `assertSafeCommand` 带 `/g` / `/y` 正则表达式的状态化匹配误判，并扩展命令绕过变体拦截。
  - **P3**：强化 OAuth 2.1 `scope` 白名单与 POST 一致性校验，拦截 PKCE 降级请求。
  - **P4**：确保 `saveConfigPatch` 隔离进程环境变量覆盖，避免将临时 env 写入 `.local/local.config.json`。
  - **P5**：对 `read_file` 行号参数执行严格正整数与起止区间校验（拒绝 `0`、负数、倒挂区间及非整数）。
  - **P6**：加固 `ConcurrencyGuard` 整数容量与非法 `taskId` 校验、异步超时终态一致性与损坏任务 JSON 容错。
  - **P7**：确保任务终态单调吸收，防止迟到的 `report_task_result` 覆写已结束的任务终态。

### 测试验证
- 全量自动化测试扩充至 7 个套件、37 项用例（包含确定性种子 PRNG 属性测试与真实 HTTP / Stdio 端到端测试），在 Node.js 环境下全部通过。

## v0.1.0 (2026-12-07)

- 初始发布受控本地 Bridge（MCP Streamable HTTP）、9 个工作区受控工程工具、Antigravity Stdio MCP 调度器、`maxConcurrency = 1` 并发锁、OAuth 2.1（PKCE S256）支持与本地部署脚本 `scripts/install-local.ps1`。
