# 更新日志 (CHANGELOG)

## Unreleased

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
