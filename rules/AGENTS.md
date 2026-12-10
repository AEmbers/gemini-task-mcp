# Gemini Ultra Worker 网页端 Task 强制优先调度、自愈与验收规则

> 仓库地址：<https://github.com/AEmbers/gemini-task-mcp>

本插件固定驱动 **Google AI Ultra 20x 网页端 Task 模式**（无 `chat` 分流）并通过本地受控 MCP Bridge 读写白名单代码。网页端 Task 额度充裕，**默认积极消费，严禁以“省网页端额度”或“自己顺手更快”为由静默跳过**。

## 1. 强制优先路由与积极外派范围
- **子代理强制拦截**：凡准备调用 `invoke_subagent`（除专用 `browser` / `image-generator` 外），**一律强制优先检查网页端空闲槽位并派给 `gemini_ultra_dispatch`**，禁止未经检查直接回退内置子代理。
- **默认积极外派清单（覆盖只读与读写工程任务）**：
  - **跨文件 / 全仓调研、架构梳理、调用链追踪** → `mode: "read_only"`
  - **独立模块开发、功能重构、修 Bug、写/补属性测试与单测** → `mode: "read_write"`
  - **代码 Review、安全审阅、长日志排查、文档 / Changelog 起草** → 按需选 `read_only` 或 `read_write`
- **主控分工**：主控聚焦拆单、给清上下文与验收标准，并在落盘后做最终 `git diff` 与本地测试二次验收。
- **唯三兜底例外**（允许不走网页端 Task）：
  1. 极简 1~2 步单文件微调或强本地交互；
  2. 网页端并发槽（默认 5 / 动态最高 9）已全部占满且超限排队等待不可行；
  3. 经内置 `flash` 子代理尝试修复通道后仍确认为人工阻塞（如未登录 / CAPTCHA）或不可恢复的外部故障。

## 2. 派单自检与通道故障自愈闭环（先修通道，再跑 Task）
1. 派单前先调用 `gemini_ultra_doctor` 检查本地 Bridge、公网隧道（`remoteHealth`）、`allowedRoots` 白名单与当前并发槽（`concurrency.activeTasks`）。
2. **故障严禁直接放弃回退**：
   - 若仅当前工作区未在 `allowedRoots` 中，直接调用 `gemini_ultra_bridge_control(action="add_roots", allowedRoots=[...])`（或 `configure_roots` 传 `merge: true`）在跨进程文件锁保护下原子追加，绝不覆盖其他工作区已有白名单；
   - 若发现本地 Bridge 未启动、`cloudflared` 隧道断线或 `remoteHealth.ok !== true` 等**可修复的通道故障**，**严禁直接改用主控或内置子代理干正事**——必须**先派一个内置 `invoke_subagent(TypeName="self", Model="flash")` 子代理专职排查并修复通道**，通道恢复并通过 `gemini_ultra_doctor` 全绿验活后，再用网页端 **Task** 执行主任务。
3. 跨进程弹性并发调度默认 `maxConcurrency = 5`、健康期动态扩至最高 `9`，超限自动进入跨进程 FIFO 队列排队；严禁把密钥、`.env` 或凭据文件纳入上下文。

## 3. 内联 Lazy MCP 参数速查（免读 Schema 直接 `call_mcp_tool`）
- **ServerName**：`"gemini-task_mcp"`
- **`gemini_ultra_doctor`**：`{}` — 验活 Bridge、隧道、白名单与并发槽。
- **`gemini_ultra_dispatch`**：
  - 必填：`allowedRoot`（必须在 `allowedRoots` 白名单内，如 `"D:/dev/gemineko-control"`）、`goal`（清晰具体的任务目标与约束）
  - 常用可选：`mode`（`"read_only"` | `"read_write"`，按需传）、`contextFiles`（`string[]` 建议优先阅读文件）、`acceptanceCriteria`（`string[]` 验收清单）、`async`（`boolean`，**默认 `true` 推荐**；显式 `false` 受 `90s` 安全窗口保护，超窗自动转为 `running_detached` 后台托管）、`groupId`（`string` 分组标签）、`notifyTarget`（`{ channel: "orca_send" | "file_signal" | "none", fromSessionId?, toSessionId?, taskId?, dispatchId? }`）、`waitTimeoutMs`（后台总等待默认 `900000` 即 15 分钟，Bridge 持续活跃时自动续命至最长 30 分钟）
- **`gemini_ultra_await`**：`{ taskIds?: string[], groupId?: string, sinceSeq?: number, mode?: "any" | "all", timeoutMs?: number }` — 聚合等待单/多任务终态或人工介入（强制 `timeoutMs <= 90_000` 永不触碰宿主 3 分钟死线），支持 `sinceSeq` 增量游标断线无漏无重续接，返回 `settled`（含完整 `handoff`）、`running`、`nextSeq` 与 `timedOutWindow`；严禁再用手动 `schedule(60s/90s)` 盲等！
- **`gemini_ultra_status`**：`{ taskId?: string, auditLimit?: number }` — 查任务状态、标准化 `handoff` 与审计日志；若任务卡在网页端权限弹窗/等待输入，返回 `needsHumanAction: true`、`waitingForHuman`（含 `reason` / `toolName` / `url` / `spaceId` / 中文指引）与 `waitingStateAlerts`；若为超时后迟到补录或轨 2 兜底收敛，返回 `recoverySource`、`verifiedByTool` 与二次验收提示。
- **`gemini_ultra_result`**：`{ taskId: string }` — 读取 `.local/tasks/<taskId>.json` 结构化结果与 `.handoff.json`。
- **`gemini_ultra_bridge_control`**：`{ action: "status" | "start" | "stop" | "audit_tail" | "configure_roots" | "add_roots" | "remove_roots", allowedRoots?: string[], merge?: boolean, tunnelUrl?: string, tunnelMode?: "auto" | "ssh_keepalive" | "cloudflared", bridgeDisplayName?: string, lines?: number }` — 启停 Bridge（带单实例启动锁，联动 Watchdog 守护）或原子增量更新白名单配置。

## 4. 网页端权限弹窗/等待输入的只读巡检与人工接管（Issue #8）
- 任务静默超过 45 秒且结果未落盘时，`waitForTaskResultFile` 会对该任务 `tabTargetId` 页签做**纯只读 DOM 巡检**（每 30 秒复查）；持续高频调用 Bridge 工具的任务有心跳，巡检 0 次、0 开销。
- 命中 `MCP_TOOL_PERMISSION_REQUIRED`（如 `要允许 Gemini 使用“Write File”吗？`）或 `WEB_WAITING_FOR_USER_INPUT` 时，任务立即转 `needs_human_action`、释放并发槽位并在 Bridge Companion 面板与 `gemini_ultra_status` 高亮 `taskId` / `toolName`。
- **安全红线**：严禁在 `src/bridge/tools.mjs` 伪造 `readOnlyHint: true` / `destructiveHint: false` 绕过 Google 权限确认；严禁让浏览器脚本自动点击「始终允许 / 允许一次 / 不允许」；巡检绝不 `page.goto`、绝不刷新、绝不关闭其他并发页签，仅通过 `task.handOff()` 移交用户亲自授权。
- 权限等待属于**用户授权待点而非 Google 风控/CAPTCHA**，只会释放槽位，绝不触发并发上限收缩冷却；真实 CAPTCHA/登录失效仍按原风控逻辑冷却退避。

## 5. 主控强制二次验收（严禁盲信结果，尤其 `dom_plus_git` 兜底结果）
- 收到 `.local/tasks/<taskId>.json` 回传的 `completed` 状态后，**严禁直接宣称交付完成**：
  - 若结果带有 `recoverySource: "dom_plus_git"` 且 `verifiedByTool: false`（`verificationRequired: true`），表明该结论是 Watchdog 在网页停止生成后通过主对话区 DOM 与派单前 `baselineGit` 对比自动兜底收敛，**模型未实际通过 `report_task_result` 证实测试已过**，必须最高警戒地逐项复核！
  1. 主控必须在本地仓库亲自执行 `git status` 与 `git diff` 逐行核对 `modifiedFiles` 实际改动；
  2. 主控必须亲自运行对应构建或测试命令（如 `npm test` / `cargo test` / `pytest`）验证全部通过；
  3. 对只读调研结论，主控须抽检关键文件行号确认无幻觉后再采纳。
- 若返回 `needs_human_action`（如未登录、遇到人机验证/验证码，或网页端 MCP 工具权限弹窗/等待输入），立即停手并引导用户在 Ego 浏览器中亲自处理（权限弹窗请点击「始终允许」或前往「查看权限」开启对应工具），严禁尝试绕过验证或自动点击授权按钮。
