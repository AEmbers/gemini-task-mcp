# Gemini Ultra Worker 省额度调度与验收规则

当本插件启用且主控准备将耗时或大上下文工程任务分流至 **Google AI Ultra 20x 网页端子代理** 时，严格遵循以下调度与安全规范：

## 1. 优先外派场景（省额度路由）
- **全仓/跨模块只读调研**：架构梳理、调用链追踪、多文件一致性核对，优先使用 `mode: "read_only"` 外派。
- **长日志 / 大规模报错排查**：上万行日志归纳、堆栈聚类与根因初筛。
- **代码 Review 与安全审阅**：Diff 审查、边界条件漏判检查、重构建议起草。
- **单元测试与文档起草**：依据明确接口规格批量编写测试样例、README 或 API 文档初稿。

## 2. 派单前硬性自检
1. 先调用 `gemini_ultra_doctor` 确认本地 Bridge、公网隧道（`tunnelUrl`）、`allowedRoots` 白名单与 `ego-browser.exe` 均就绪；若尚未配置 `allowedRoots`，先通过 `gemini_ultra_bridge_control(action="configure_roots", allowedRoots=[...])` 绑定最小必要工作区根目录。
2. 遵循并发上限锁（`maxConcurrency = 1`），严禁同时连发多个网页端任务撞单。
3. 严禁把包含密钥、`.env` 或账号凭据的目录或文件加入上下文。

## 3. 主控强制二次验收（严禁盲信结果）
- 收到 `.local/tasks/<taskId>.json` 回传的 `completed` 状态后，**严禁直接宣称交付完成**：
  1. 主控必须在本地仓库亲自执行 `git status` 与 `git diff` 逐行核对 `modifiedFiles` 实际改动；
  2. 主控必须亲自运行对应构建或测试命令（如 `npm test` / `cargo test` / `pytest`）验证全部通过；
  3. 对只读调研结论，主控须抽检关键文件行号确认无幻觉后再采纳。
- 若返回 `needs_human_action`（如未登录或遇到人机验证/验证码），立即停手并引导用户在 Ego 浏览器中亲自处理，严禁尝试绕过验证。
