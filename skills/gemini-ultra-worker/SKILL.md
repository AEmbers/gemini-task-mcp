---
name: gemini-ultra-worker
description: 将 Google AI Ultra 20x 网页端额度封装为受控外部子代理 + 本地 MCP Streamable HTTP Bridge。当需要用 Gemini Ultra 网页端分担全仓调研、长日志排查、代码 Review、测试/文档起草，或配置/诊断本地 Bridge 与 Cloudflare 隧道绑定时激活。
---

# Gemini Ultra Worker 使用与配置指南

> 仓库地址：<https://github.com/AEmbers/gemini-task-mcp>

本插件采用「**Antigravity Stdio MCP 调度器 + `ego-browser` 网页驱动 + 本地受控 Streamable HTTP Bridge**」三段式闭环架构：
1. Antigravity 主控通过 `gemini_ultra_*` MCP 工具下发标准化任务单；
2. `ego-driver` 复用本机 Ego Lite 已登录的 `gemini.google.com/app` 会话，通过短互斥锁在固定 `"Gemini Task"` Space 内自动投递 `@Gemini Task` 任务指令并支持独立多标签页真并发；
3. Gemini 网页端通过公网 HTTPS 隧道回调本地 Bridge（`POST /mcp`）按 `taskId` 作用域读写各自授权工作区代码、跑测试，并在结束前调用 `report_task_result` 将结构化结果原子落盘至 `.local/tasks/<taskId>.json`。

---

## 一、核心 MCP 工具速查

- `gemini_ultra_doctor`：一键自检 Node.js 版本、本地 Bridge `/health`、**Watchdog 独立守护进程状态**、**双模公网隧道**（自动识别 `.local/tunnel-keepalive.ps1` SSH 反向隧道与 `cloudflared` / 熔断状态）、`allowedRoots` 白名单及 `ego-browser.exe`。
- `gemini_ultra_bridge_control`：
  - `action: "start" | "stop" | "status"`：启停（带跨进程单实例启动锁，联动 Watchdog 守护进程与 `.local/bridge-stop.intent` 安全停机门禁）与查询后台 Bridge 服务；
  - `action: "add_roots" | "remove_roots" | "configure_roots"`：在跨进程文件锁保护下原子增量追加/移除或配置 `allowedRoots`（`configure_roots` 支持 `merge: true`）、公网 `tunnelUrl`、`tunnelMode`（`auto | ssh_keepalive | cloudflared`）与 `bridgeDisplayName`；
  - `action: "audit_tail"`：查看 `.local/audit.jsonl` 最近操作与安全拦截审计轨迹。
- `gemini_ultra_dispatch`：创建唯一 `taskId`（并采集 `baselineGit` 基线快照）、向跨进程弹性并发调度器申请槽位（默认 `maxConcurrency = 5`、健康期动态扩至最高 `9`，超限自动 FIFO 排队），经 `ego-browser` 在独立标签页投递任务。**默认 `async: true` 配合 `gemini_ultra_await` 使用**；若显式传 `async: false`，内部同步等待受 `90s` 安全窗口保护，超窗优雅转交后台 Watchdog 托管并返回 `status: "running_detached"`。支持传入 `groupId` 与可选主动唤醒 `notifyTarget`（`{ channel: "orca_send" | "file_signal" | "none", fromSessionId, toSessionId, taskId, dispatchId }`）。
- `gemini_ultra_await`：聚合阻塞等待一个或多个 `taskId` / `groupId` 的终态或人工介入状态，支持 `sinceSeq` 单调事件游标断线无漏无重续接、`mode: "any" | "all"`，以及强制硬上限 `timeoutMs <= 90_000`（永不触碰宿主 3 分钟死线）。
- `gemini_ultra_status` / `gemini_ultra_result`：查询任务生命周期、标准化 `handoff` 与落盘结果（含超时后 `late_bridge_reported` 迟到补录与 Watchdog 轨 2 `dom_plus_git` 自动收敛结果；注意 `verifiedByTool: false` 时务必人工执行 `git diff` 与本地测试二次验收）。

---

## 一·补、Watchdog 独立守护、三轨结果收敛与主动唤醒机制

1. **独立 Watchdog 与双模隧道自愈（`src/watchdog/daemon.mjs`）**：
   - 任意 `gemini_ultra_*` 工具、Bridge 或 Sidecar 均按需以 `detached: true` + `unref()` 懒启动单实例 Watchdog（`.local/watchdog.pid` / `.local/watchdog.lock`），彻底脱离短命 Stdio MCP 进程生命周期。
   - 每 `5s` 探测本地 Bridge、每 `15s` 探测公网隧道（双模自动识别 `.local/tunnel-keepalive.ps1` 与 `cloudflared`）；公网连续 2 次失败按 `1s -> 2s -> 5s -> 15s -> 30s` 退避重启，5 分钟内失败 `>= 4` 次写入 `tunnel_degraded` 熔断新派单。
2. **三轨结果收敛引擎**：
   - **轨 1**：超时/孤儿判死后的迟到 `report_task_result` 可合法迁徙 `failed -> completed`（`late_bridge_reported`）并支持幂等判重，绝不覆盖 `cancelled`。
   - **轨 2（`dom_plus_git` 二次验收红线）**：任务静默 45s 后执行只读 DOM 巡检（强制 `task.adopt()` 并排除侧边栏干扰）；命中 `RESPONSE_FINISHED` 且双次正文哈希稳定满 15s 仍无 `.json` 时自动以 `status: "completed"`, `recoverySource: "dom_plus_git"`, `verifiedByTool: false`, `verificationRequired: true` 收敛并附相对 `baselineGit` 的增量变更；命中 `WEB_CONNECTION_FAILED` 横幅则立即提前速败。
   - **轨 3**：Watchdog/Bridge 启动即执行 `startupReconcile` 修复状态撕裂并按「先验结果 -> 再轨 2 收敛 -> 最后释槽」清理僵尸槽位。
3. **网页端 MCP 权限弹窗/等待输入只读检测（Issue #8）**：
   - 命中 `MCP_TOOL_PERMISSION_REQUIRED` / `WEB_WAITING_FOR_USER_INPUT` 后立即转 `needs_human_action`、释放并发槽位（不触发风控冷却），并调用 `task.handOff()` 呼出 Ego 窗口交由用户点击「始终允许」或前往「查看权限」；巡检绝不 `page.goto`、绝不刷新、绝不自动点击任何授权按钮。
4. **`notifyTarget` 主动唤醒与脱敏**：
   - 传入 `notifyTarget`（如 `{ channel: "orca_send", fromSessionId, toSessionId, taskId, dispatchId }`）时，Watchdog 仅在终态/人工介入/隧道熔断关键跃迁时触发通知，强制带持久化幂等锁、`[source=gemini-task-watchdog][no-reply]` 防环标记、3s 同目标合批及 `redactSecrets` 凭据脱敏。

---

## 二、首次配置：在 `gemini.google.com`「关联应用」绑定本地 Bridge

> 注意：Google 网页端云服务无法直连 `127.0.0.1`，必须通过 HTTPS 隧道将本地 Bridge 暴露给你的专属 Bearer Token 鉴权端点。

### 第 1 步：初始化配置文件并配置白名单目录
1. 运行 `gemini_ultra_bridge_control(action="add_roots", allowedRoots=["D:/dev/your-repo"])`（原子增量添加，不覆盖已有目录）；
2. 插件会自动在插件目录 `.local/local.config.json` 生成高熵 64 位随机 `token`（严禁外泄或提交到 Git）。

### 第 2 步：启动本地 Bridge 与 Cloudflare HTTPS 隧道
1. 启动本地 Bridge：调用 `gemini_ultra_bridge_control(action="start")`（或在终端运行 `npm run bridge`），默认监听 `http://127.0.0.1:37820`；
2. 启动隧道（二选一）：
   - **Quick Tunnel（临时域名，适合快速试用）**：
     ```powershell
     cloudflared tunnel --url http://127.0.0.1:37820
     ```
     复制终端输出的 `https://xxxx.trycloudflare.com`。
   - **Named Tunnel（固定自定义域名，推荐长期使用）**：
     将你的固定域名（如 `https://bridge.example.com`）指向 `http://127.0.0.1:37820`。
3. 将得到的 HTTPS 地址写入配置：
   调用 `gemini_ultra_bridge_control(action="configure_roots", tunnelUrl="https://xxxx.trycloudflare.com")`。

### 第 3 步：在 Gemini 网页端绑定 MCP Bridge
1. 在 Ego Lite 浏览器中打开 `https://gemini.google.com/app` 并确保已登录你的 Google AI Ultra 账号；
2. 打开左侧或左下角 **设置（Settings） -> 关联应用 / Connected Apps（或 MCP Servers / Extensions）**；
3. 新增自定义 MCP Server，按以下信息填写：
   - **名称（Display Name）**：`Gemini Task`（须与配置 `bridgeDisplayName` 一致，派单 Prompt 会自动带 `@Gemini Task`）
   - **Endpoint URL**：`<你的 tunnelUrl>/mcp`（例如 `https://xxxx.trycloudflare.com/mcp`）
   - **Authentication**：Bearer Token，粘贴 `.local/local.config.json` 中的 `token` 值
4. 保存并启用该关联应用后，在 Antigravity 中运行 `gemini_ultra_doctor` 确认全绿即可开始派单。

---

## 三、安全与故障处置边界
- **路径隔离**：Bridge 仅放行 `allowedRoots` 内的真实规范路径（解析符号链接与盘符大小写），默认拦截 `.env`、`.env.*`、`.git/`、`local.config.json`、`id_rsa`、`*.pem`、`*.key` 及 `../` 编码穿越。
- **高危命令拦截**：禁止 `rm -rf /`、`del /s /q`、`rd /s /q`、`format`、`shutdown`、`mkfs`、`git push --force`、`reg delete`、`diskpart` 及写盘重定向。
- **人工接管（不绕过风控）**：若网页端未登录、触发验证码，或卡在 MCP 工具权限弹窗 / 等待输入，任务会立刻转入 `needs_human_action` 并停止自动化，由用户在 Ego 浏览器中亲自完成（权限弹窗请点击「始终允许」或前往「查看权限」开启对应工具）后再重新派单。
