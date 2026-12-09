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

- `gemini_ultra_doctor`：一键自检 Node.js 版本、本地 Bridge `/health`、`cloudflared` / `tunnelUrl` 连通性、`allowedRoots` 白名单及 `ego-browser.exe`。
- `gemini_ultra_bridge_control`：
  - `action: "start" | "stop" | "status"`：启停（带跨进程单实例启动锁，防并发抢占端口 `37820`）与查询后台 Bridge 服务；
  - `action: "add_roots" | "remove_roots" | "configure_roots"`：在跨进程文件锁保护下原子增量追加/移除或配置 `allowedRoots`（`configure_roots` 支持 `merge: true`）、公网 `tunnelUrl` 与 `bridgeDisplayName`；
  - `action: "audit_tail"`：查看 `.local/audit.jsonl` 最近操作与安全拦截审计轨迹。
- `gemini_ultra_dispatch`：创建唯一 `taskId`、向跨进程弹性并发调度器申请槽位（默认 `maxConcurrency = 5`、健康期动态扩至最高 `9`，超限自动 FIFO 排队，支持风控退避冷却与僵尸槽回收），经 `ego-browser` 在独立标签页投递任务（支持 `async: true` 后台监听落盘或 `dryRun: true` 协议预演；默认 `waitTimeoutMs` 为 `900000` 即 15 分钟，按 `taskId` 独立心跳活跃续命最长 30 分钟）。
- `gemini_ultra_status` / `gemini_ultra_result`：查询任务生命周期与最终落盘结果；若任务卡在网页端权限弹窗/等待输入，`status` 会返回 `needsHumanAction: true`、`waitingForHuman`（`reason` / `toolName` / 中文授权指引）与 `waitingStateAlerts`。

---

## 一·补、网页端 MCP 权限弹窗/等待输入只读检测（Issue #8）

当 Gemini 首次调用尚未授权的 MCP 工具（如 `Write File`）时，网页端会弹出 `要允许 Gemini 使用“Write File”吗？`（`始终允许` / `允许一次` / `不允许`）权限确认框。插件会：

1. 任务静默超过 45 秒且结果未落盘时，对目标 `tabTargetId` 页签执行**纯只读 DOM 巡检**（每 30 秒复查；持续高频调用 Bridge 工具的任务有独立心跳，巡检 0 次、0 开销）；
2. 命中 `MCP_TOOL_PERMISSION_REQUIRED` / `WEB_WAITING_FOR_USER_INPUT` 后立即转 `needs_human_action`、释放并发槽位，并调用 `task.handOff()` 呼出 Ego 窗口交由用户点击「始终允许」或前往「查看权限」；
3. 在 Bridge Companion 面板顶部与 `gemini_ultra_status` 中高亮显示卡住的任务 `taskId` 与 `toolName`。

**硬性安全边界**：巡检绝不 `page.goto`、绝不刷新、绝不自动点击任何授权按钮，也不伪造 `readOnlyHint` / `destructiveHint` 绕过权限确认；`task.finish({ keep })` 严格保留全部活跃并发页签。权限等待属于用户授权待点而非 Google 风控，只释放槽位、绝不触发并发上限收缩冷却。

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
