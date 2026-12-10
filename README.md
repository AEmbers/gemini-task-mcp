# Gemini Task MCP（gemini-ultra-worker）

> 仓库地址：<https://github.com/AEmbers/gemini-task-mcp>

将 **Google AI Ultra 20x 网页端额度** 封装为受控外部子代理与本地 Streamable HTTP Bridge 的 Antigravity 插件，零外部 npm 依赖，纯 Node.js ESM 实现。

## 核心能力

- **受控本地 Bridge（MCP Streamable HTTP）**：提供 `list_directory`、`read_file`、`search_files`、`git_status`、`git_diff`、`write_file`、`edit_file`、`run_command` 与 `report_task_result` 9 个工程工具。
- **纵深安全边界**：
  - 白名单目录隔离（`assertAllowedPath`）：基于真实规范路径与父目录 `realpathSync` 校验，阻断 `../` 编码穿越、符号链接/Junction 逃逸与盘符大小写绕过；默认拦截 `.env`、`.git/`、`local.config.json`、`id_rsa`、`*.pem`、`*.key`。
  - 高危命令拦截（`assertSafeCommand`）：阻止递归删库/删盘、`format`、`shutdown`、`mkfs`、`git push --force`、`reg delete`、`diskpart` 与写盘设备重定向。
  - Bearer Token 恒定时间鉴权（`crypto.timingSafeEqual`）与全量工具调用审计轨迹（`.local/audit.jsonl`）。
  - 管理接口本机直连隔离（`isLocalDirectRequest`）：`/api/companion/*` 仅放行本机直连请求，拒绝携带代理转发头的远程调用。
- **Antigravity 右侧边栏审批伴侣（Sidecar）**：
  - 内置 `sidecars/ultra_companion` Web UI 与 SSE 实时状态流，支持按 `read` / `write` / `exec` 分类切换 `auto` / `ask` / `deny` 审批策略、会话同类放行与工作区白名单管理。
  - 支持任务执行中途插话队列：可发送「普通补充（`supplement`）」或高优先级「转向打断（`interrupt`）」，通过后续 `tools/call` 返回结果按序送达并支持未消费撤回。
- **Antigravity Stdio MCP 调度与 Ego 驱动**：
  - 在 `mcp_config.json` 中以短服务名 `mcp` 注册（插件名 `gemini-task`，拼接后 `gemini-task_mcp`），暴露 `gemini_ultra_doctor`、`gemini_ultra_bridge_control`、`gemini_ultra_dispatch`、`gemini_ultra_status`、`gemini_ultra_result` 与 `gemini_ultra_await` 6 个工具（拼接后全名不超过 64 字符）。
  - **独立常驻 Watchdog 双端互保（`src/watchdog/daemon.mjs`、`src/bridge/detached-launch.mjs`）**：彻底将任务生命期监管从短命 Stdio MCP 进程剥离；Windows 下通过 `Win32_Process.Create` 脱离终端/Worker/Sidecar 的 Job Object 实现真常驻（非 Windows 优雅降级为 `detached: true` + `unref()`），并由进程自身直写 `redactSecrets` 脱敏滚动日志（`.local/bridge.log` / `.local/watchdog.log`）且校验进程命令行防 PID 复用误判。支持按需懒启动与单实例互斥；每 `5s` 探测本地 Bridge、每 `15s` 探测公网隧道（双模兼容 `.local/tunnel-keepalive.ps1` SSH 反向隧道与 `cloudflared`），支持指数退避重启与 5 分钟滑动窗口熔断（`tunnel_degraded`）。
  - **三轨结果收敛引擎**：
    - **轨 1（迟到补录 & 幂等防重）**：允许超时/孤儿类 `failed` 合法迁移为 `completed`（`late_bridge_reported`），严格拒绝覆盖 `cancelled`；`report_task_result` 支持原子幂等判重。
    - **轨 2（主对话区 DOM + Git 基线对比兜底）**：修复 `task.adopt()` 巡检句柄崩溃并排除左侧边栏干扰；网页停止生成且双次 `responseHash` 稳定 15s 仍未回调时，自动以 `recoverySource: "dom_plus_git"`、`verifiedByTool: false`、`verificationRequired: true` 收敛结果（增量比对派单基线 `baselineGit`）；命中 `WEB_CONNECTION_FAILED` 横幅立即提前速败。
    - **轨 3（`startupReconcile` 启动补偿）**：Watchdog/Bridge 重启即修状态撕裂与僵尸槽位，严格遵守「先核验结果 -> 再轨 2 收敛 -> 最后释槽」序不变量。
  - **无缝交接与主动唤醒**：持久化单调事件流 `.local/events.jsonl` 与标准 `.handoff.json`；新增 `gemini_ultra_await`（强制硬上限 `<= 90s`）与 `gemini_ultra_dispatch` 90s 同步超窗优雅 `running_detached` 交接；支持通过 `notifyTarget`（`orca_send` / `file_signal`）按需触发带 `[source=gemini-task-watchdog][no-reply]`、3s 合批、持久化幂等锁与严格脱敏的主动推送。
  - 内置跨进程弹性并发调度器（默认 `maxConcurrency = 5`、健康期动态扩至 `maxDynamicConcurrency = 9`、超限进入跨进程 FIFO 队列、风控退避冷却与 PID/租约僵尸槽回收）、严格状态机与按 `taskId` 隔离的工作区作用域/只读门禁。
  - 复用本机 Ego Lite 登录态，支持投递短锁 + 独立多标签页并发（绝不误杀其他活跃任务页签），遇到登录页或验证码立即停止并移交人工处理。
  - **网页端 MCP 权限弹窗/等待输入只读检测（Issue #8）**：任务静默 45 秒后以 30 秒间隔对目标页签做**纯只读 DOM 巡检**，精准识别中英文权限弹窗（`要允许 Gemini 使用“Write File”吗？` / `始终允许` / `允许一次` / `Always allow` / `Allow once`）、纯等待输入与登录/CAPTCHA；命中后立即转为 `needs_human_action`、释放并发槽位并通过 `task.handOff()` 呼出 Ego 窗口交由用户亲自授权。巡检绝不 `page.goto`、绝不刷新、绝不自动点击任何授权按钮，且 `task.finish({ keep })` 严格保留全部活跃并发页签；权限等待属于用户授权待点，绝不触发风控并发冷却。

## 快速开始

### 1. 一键安装到 Antigravity 插件目录

- **方式 A（推荐，Gemineko Hive / App 插件广场直装）**：打开插件广场，搜索或点击官方精选中的 **Gemini Ultra 20x 外部子代理** 一键安装，或直接粘贴仓库地址 `https://github.com/AEmbers/gemini-task-mcp`。
- **方式 B（手动克隆部署）**：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-local.ps1
```

该脚本会将插件同步至 `~/.gemini/config/plugins/gemini-task`，自动保留已存在的 `.local/local.config.json` 与历史审计/任务数据，并写入指向部署目录的 `mcp_config.json`。

### 2. 运行测试

```powershell
npm test
```

### 3. 启动本地 Bridge 与公网隧道

1. 配置允许操作的工作区白名单（通过 MCP 工具 `gemini_ultra_bridge_control` 的 `add_roots` / `configure_roots(merge=true)` 原子增量添加，或编辑 `.local/local.config.json`）。
2. 启动本地 Bridge：`npm run bridge`（或通过 `gemini_ultra_bridge_control(action="start")`）。
3. 启动 Cloudflare Tunnel：
   ```powershell
   cloudflared tunnel --url http://127.0.0.1:37820
   ```
4. 在 `https://gemini.google.com/app` 的「关联应用」中添加 `<tunnelUrl>/mcp` 与 `.local/local.config.json` 中的 `token`（详细步骤见 [SKILL.md](skills/gemini-ultra-worker/SKILL.md)）。

## 目录结构

```text
gemini-ultra-worker/
├── src/
│   ├── bridge/          # 配置加载、安全校验/脱敏、工具实现、双模隧道自愈与 Streamable HTTP 服务
│   ├── dispatcher/      # 派单协议、单调事件流/Handoff/Git 基线差分、任务状态机与 Ego 驱动
│   ├── watchdog/        # 独立常驻 Watchdog 守护器（三轨收敛、僵尸回收与防环唤醒投递）
│   └── mcp/             # Antigravity Stdio MCP Server（含 gemini_ultra_await 聚合等待）
├── rules/AGENTS.md      # 网页端 Task 强制优先调度、通道自愈、参数速查与二次验收规则
├── sidecars/ultra_companion/ # Antigravity 右侧边栏审批伴侣 Sidecar 与 Web UI
├── skills/gemini-ultra-worker/SKILL.md
├── scripts/install-local.ps1
├── tests/               # 15 个测试套件 / 70 项用例（含 6 套高可靠兜底/脱离 Job Object 确定性种子 PRNG 属性测试与端到端测试）
├── CHANGELOG.md
├── plugin.json
└── mcp_config.json
```

## 版本记录

详见 [CHANGELOG.md](CHANGELOG.md)。`v0.3.0` 核心升级包括 Phase 1~3 全套高可靠兜底改造（独立 Watchdog 双端互保、双模 SSH/Cloudflared 隧道自愈、三轨结果收敛与 `dom_plus_git` 二次验收门禁、`gemini_ultra_await` 与按需 `orca_send` 防环唤醒）以及 Windows `Win32_Process.Create` 脱离 Job Object 真常驻与脱敏滚动日志加固，并通过全部 15 个套件 70 项自动化测试。
