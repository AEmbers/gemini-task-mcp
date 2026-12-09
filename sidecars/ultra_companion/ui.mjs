/**
 * 生成「Gemini Ultra 伴侣」单页 HTML UI（无外部 CDN 依赖，适配窄边栏 Aux Pane）。
 * @returns {string}
 */
export function renderCompanionHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="dark">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Gemini Ultra 伴侣</title>
  <style>
    :root {
      --font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --radius-sm: 8px;
      --radius-md: 12px;
      --radius-lg: 14px;
      --ease-out: cubic-bezier(0.22, 1, 0.36, 1);
      --z-sticky: 20;
      --z-toast: 60;
    }

    html[data-theme="dark"] {
      --bg: #0c1017;
      --bg-elevated: #141a24;
      --surface: #18202c;
      --surface-hover: #1f2938;
      --surface-muted: #11161f;
      --border: rgba(148, 163, 184, 0.16);
      --border-strong: rgba(148, 163, 184, 0.28);
      --text: #eef2f7;
      --text-secondary: #9aa7b8;
      --text-muted: #6c798c;
      --accent: #60a5fa;
      --accent-soft: rgba(96, 165, 250, 0.14);
      --accent-text: #93c5fd;
      --ok: #34d399;
      --ok-soft: rgba(52, 211, 153, 0.14);
      --warn: #fbbf24;
      --warn-soft: rgba(251, 191, 36, 0.15);
      --danger: #f87171;
      --danger-soft: rgba(248, 113, 113, 0.14);
      --interrupt: #fb923c;
      --interrupt-soft: rgba(251, 146, 60, 0.16);
      --shadow: 0 8px 24px rgba(0, 0, 0, 0.38);
    }

    html[data-theme="light"] {
      --bg: #f4f6fa;
      --bg-elevated: #ffffff;
      --surface: #ffffff;
      --surface-hover: #f1f5f9;
      --surface-muted: #eef2f7;
      --border: rgba(15, 23, 42, 0.1);
      --border-strong: rgba(15, 23, 42, 0.2);
      --text: #0f172a;
      --text-secondary: #475569;
      --text-muted: #64748b;
      --accent: #2563eb;
      --accent-soft: rgba(37, 99, 235, 0.1);
      --accent-text: #1d4ed8;
      --ok: #059669;
      --ok-soft: rgba(5, 150, 105, 0.12);
      --warn: #d97706;
      --warn-soft: rgba(217, 119, 6, 0.12);
      --danger: #dc2626;
      --danger-soft: rgba(220, 38, 38, 0.1);
      --interrupt: #ea580c;
      --interrupt-soft: rgba(234, 88, 12, 0.12);
      --shadow: 0 8px 22px rgba(15, 23, 42, 0.08);
    }

    * {
      box-sizing: border-box;
    }

    html, body {
      margin: 0;
      padding: 0;
      height: 100%;
      background: var(--bg);
      color: var(--text);
      font-family: var(--font-sans);
      font-size: 13px;
      line-height: 1.45;
      -webkit-font-smoothing: antialiased;
    }

    .app {
      display: flex;
      flex-direction: column;
      height: 100vh;
      overflow: hidden;
    }

    /* 顶部控制条 */
    .topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 10px 12px;
      background: var(--bg-elevated);
      border-bottom: 1px solid var(--border);
      flex-shrink: 0;
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }

    .status-dot {
      width: 9px;
      height: 9px;
      border-radius: 50%;
      flex-shrink: 0;
      background: var(--text-muted);
      transition: background-color 180ms var(--ease-out), box-shadow 180ms var(--ease-out);
    }

    .status-dot.online {
      background: var(--ok);
      box-shadow: 0 0 0 3px var(--ok-soft);
    }

    .status-dot.offline {
      background: var(--danger);
      box-shadow: 0 0 0 3px var(--danger-soft);
    }

    .status-dot.busy {
      background: var(--warn);
      box-shadow: 0 0 0 3px var(--warn-soft);
    }

    .brand-title {
      font-weight: 650;
      font-size: 13.5px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .status-label {
      font-size: 11px;
      padding: 2px 6px;
      border-radius: 999px;
      background: var(--surface-muted);
      color: var(--text-secondary);
      white-space: nowrap;
    }

    .top-actions {
      display: flex;
      align-items: center;
      gap: 5px;
      flex-shrink: 0;
    }

    .btn {
      appearance: none;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text);
      font-family: inherit;
      font-size: 12px;
      font-weight: 500;
      padding: 5px 9px;
      border-radius: var(--radius-sm);
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 4px;
      white-space: nowrap;
      transition: transform 140ms var(--ease-out), background-color 140ms var(--ease-out), border-color 140ms var(--ease-out), opacity 140ms var(--ease-out);
    }

    .btn:hover:not(:disabled) {
      background: var(--surface-hover);
      border-color: var(--border-strong);
    }

    .btn:active:not(:disabled) {
      transform: scale(0.97);
    }

    .btn:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }

    .btn-icon {
      padding: 5px 7px;
      min-width: 28px;
    }

    .btn-primary {
      background: var(--accent);
      border-color: transparent;
      color: #ffffff;
    }

    .btn-primary:hover:not(:disabled) {
      background: var(--accent);
      filter: brightness(1.08);
    }

    .btn-ok {
      background: var(--ok-soft);
      border-color: rgba(52, 211, 153, 0.35);
      color: var(--ok);
    }

    .btn-warn {
      background: var(--warn-soft);
      border-color: rgba(251, 191, 36, 0.35);
      color: var(--warn);
    }

    .btn-danger {
      background: var(--danger-soft);
      border-color: rgba(248, 113, 113, 0.35);
      color: var(--danger);
    }

    .btn-interrupt {
      background: var(--interrupt);
      border-color: transparent;
      color: #ffffff;
    }

    /* 中上快捷条 */
    .quick-strip {
      padding: 9px 12px;
      background: var(--bg-elevated);
      border-bottom: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      gap: 7px;
      flex-shrink: 0;
    }

    .endpoint-row {
      display: flex;
      align-items: center;
      gap: 6px;
      background: var(--surface-muted);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      padding: 5px 8px;
    }

    .endpoint-tag {
      font-size: 10.5px;
      font-weight: 600;
      color: var(--accent-text);
      background: var(--accent-soft);
      padding: 1px 6px;
      border-radius: 5px;
      flex-shrink: 0;
    }

    .endpoint-url {
      font-family: var(--font-mono);
      font-size: 11.5px;
      color: var(--text-secondary);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      flex: 1;
      min-width: 0;
    }

    .root-add-row {
      display: flex;
      gap: 6px;
    }

    .input {
      flex: 1;
      min-width: 0;
      background: var(--surface-muted);
      border: 1px solid var(--border);
      color: var(--text);
      border-radius: var(--radius-sm);
      padding: 6px 9px;
      font-family: inherit;
      font-size: 12px;
      outline: none;
      transition: border-color 140ms var(--ease-out);
    }

    .input:focus {
      border-color: var(--accent);
    }

    /* 标签导航 */
    .tabs {
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      gap: 4px;
      padding: 7px 12px;
      background: var(--bg);
      border-bottom: 1px solid var(--border);
      flex-shrink: 0;
    }

    .tab-btn {
      appearance: none;
      border: 1px solid transparent;
      background: transparent;
      color: var(--text-secondary);
      font-family: inherit;
      font-size: 12px;
      font-weight: 550;
      padding: 6px 4px;
      border-radius: var(--radius-sm);
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 5px;
      transition: background-color 150ms var(--ease-out), color 150ms var(--ease-out), border-color 150ms var(--ease-out);
    }

    .tab-btn:hover {
      background: var(--surface);
      color: var(--text);
    }

    .tab-btn.active {
      background: var(--surface);
      color: var(--text);
      border-color: var(--border-strong);
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.12);
    }

    .badge {
      font-size: 10.5px;
      font-weight: 700;
      padding: 1px 5px;
      border-radius: 999px;
      background: var(--warn-soft);
      color: var(--warn);
      line-height: 1.3;
    }

    .badge.empty {
      display: none;
    }

    /* 主内容滚动区 */
    .main {
      flex: 1;
      overflow-y: auto;
      overscroll-behavior: contain;
      padding: 12px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    .section-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 2px;
    }

    .seg-group {
      display: inline-flex;
      padding: 2px;
      border-radius: var(--radius-sm);
      background: var(--surface-muted);
      border: 1px solid var(--border);
      gap: 2px;
    }

    .seg-btn {
      appearance: none;
      border: none;
      background: transparent;
      color: var(--text-secondary);
      font-family: inherit;
      font-size: 11.5px;
      font-weight: 550;
      padding: 4px 8px;
      border-radius: 6px;
      cursor: pointer;
      transition: background-color 140ms var(--ease-out), color 140ms var(--ease-out);
    }

    .seg-btn.active {
      background: var(--surface);
      color: var(--text);
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.14);
    }

    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius-md);
      padding: 11px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .card.pending {
      border-color: rgba(251, 191, 36, 0.48);
      box-shadow: 0 0 0 1px rgba(251, 191, 36, 0.12);
    }

    .card-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }

    .card-title {
      font-weight: 650;
      font-size: 13px;
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
    }

    .pill {
      font-size: 10.5px;
      font-weight: 600;
      padding: 2px 7px;
      border-radius: 999px;
      background: var(--surface-muted);
      color: var(--text-secondary);
      flex-shrink: 0;
    }

    .pill.read { background: var(--accent-soft); color: var(--accent-text); }
    .pill.write { background: var(--warn-soft); color: var(--warn); }
    .pill.exec { background: var(--danger-soft); color: var(--danger); }
    .pill.ok { background: var(--ok-soft); color: var(--ok); }
    .pill.denied, .pill.blocked, .pill.error, .pill.timeout { background: var(--danger-soft); color: var(--danger); }
    .pill.pending { background: var(--warn-soft); color: var(--warn); }

    .mono-box {
      font-family: var(--font-mono);
      font-size: 11.5px;
      background: var(--surface-muted);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      padding: 7px 9px;
      color: var(--text-secondary);
      word-break: break-all;
      white-space: pre-wrap;
      max-height: 110px;
      overflow-y: auto;
    }

    .card-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }

    .meta-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 11px;
      color: var(--text-muted);
    }

    .policy-row {
      display: flex;
      flex-direction: column;
      gap: 7px;
    }

    .policy-desc {
      font-size: 11.5px;
      color: var(--text-secondary);
    }

    .policy-seg {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 4px;
      background: var(--surface-muted);
      padding: 3px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border);
    }

    .policy-opt {
      appearance: none;
      border: none;
      background: transparent;
      color: var(--text-secondary);
      font-family: inherit;
      font-size: 11.5px;
      font-weight: 550;
      padding: 6px 4px;
      border-radius: 6px;
      cursor: pointer;
      transition: background-color 140ms var(--ease-out), color 140ms var(--ease-out);
    }

    .policy-opt.active-auto { background: var(--ok-soft); color: var(--ok); }
    .policy-opt.active-ask { background: var(--warn-soft); color: var(--warn); }
    .policy-opt.active-deny { background: var(--danger-soft); color: var(--danger); }

    .kv-list {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }

    .kv-item {
      display: flex;
      justify-content: space-between;
      gap: 10px;
      font-size: 12px;
      border-bottom: 1px dashed var(--border);
      padding-bottom: 5px;
    }

    .kv-item:last-child {
      border-bottom: none;
      padding-bottom: 0;
    }

    .kv-k { color: var(--text-muted); flex-shrink: 0; }
    .kv-v { font-family: var(--font-mono); text-align: right; word-break: break-all; }

    .root-list {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }

    .root-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 6px 8px;
      background: var(--surface-muted);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      font-family: var(--font-mono);
      font-size: 11.5px;
      word-break: break-all;
    }

    .empty-state {
      text-align: center;
      padding: 26px 14px;
      color: var(--text-muted);
      border: 1px dashed var(--border);
      border-radius: var(--radius-md);
      background: var(--surface-muted);
    }

    /* 底部固定：中途插话 */
    .composer {
      flex-shrink: 0;
      background: var(--bg-elevated);
      border-top: 1px solid var(--border);
      padding: 10px 12px;
      display: flex;
      flex-direction: column;
      gap: 7px;
      z-index: var(--z-sticky);
    }

    .composer-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }

    .composer-title {
      font-size: 12px;
      font-weight: 650;
      display: flex;
      align-items: center;
      gap: 6px;
    }

    .mode-pill.supplement {
      background: var(--accent-soft);
      color: var(--accent-text);
    }

    .mode-pill.interrupt {
      background: var(--interrupt-soft);
      color: var(--interrupt);
    }

    .pending-inj-list {
      display: flex;
      flex-direction: column;
      gap: 5px;
      max-height: 96px;
      overflow-y: auto;
    }

    .inj-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 5px 8px;
      border-radius: var(--radius-sm);
      background: var(--surface);
      border: 1px solid var(--border);
      font-size: 11.5px;
    }

    .inj-item.interrupt {
      border-color: rgba(251, 146, 60, 0.45);
      background: var(--interrupt-soft);
    }

    .inj-text {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .composer-box {
      display: flex;
      gap: 6px;
      align-items: flex-end;
    }

    .textarea {
      flex: 1;
      min-width: 0;
      min-height: 44px;
      max-height: 110px;
      resize: vertical;
      background: var(--surface-muted);
      border: 1px solid var(--border);
      color: var(--text);
      border-radius: var(--radius-sm);
      padding: 7px 9px;
      font-family: inherit;
      font-size: 12.5px;
      line-height: 1.4;
      outline: none;
      transition: border-color 140ms var(--ease-out);
    }

    .textarea:focus {
      border-color: var(--accent);
    }

    .textarea.interrupt-focus:focus {
      border-color: var(--interrupt);
    }

    .hint-line {
      font-size: 11px;
      color: var(--text-muted);
      display: flex;
      justify-content: space-between;
      gap: 6px;
    }

    /* Toast */
    .toast-stack {
      position: fixed;
      top: 12px;
      right: 12px;
      left: 12px;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 6px;
      pointer-events: none;
      z-index: var(--z-toast);
    }

    .toast {
      pointer-events: auto;
      background: var(--surface);
      color: var(--text);
      border: 1px solid var(--border-strong);
      border-radius: var(--radius-sm);
      padding: 7px 12px;
      font-size: 12px;
      box-shadow: var(--shadow);
      max-width: 100%;
      opacity: 1;
      transform: translateY(0);
      transition: opacity 180ms var(--ease-out), transform 180ms var(--ease-out);
    }

    .toast.leaving {
      opacity: 0;
      transform: translateY(-6px);
    }

    .toast.ok { border-left: 3px solid var(--ok); }
    .toast.err { border-left: 3px solid var(--danger); }
    .toast.warn { border-left: 3px solid var(--warn); }

    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after {
        transition-duration: 0.01ms !important;
        animation-duration: 0.01ms !important;
      }
    }
  </style>
</head>
<body>
  <div class="app">
    <header class="topbar">
      <div class="brand">
        <span id="statusDot" class="status-dot"></span>
        <span class="brand-title">Gemini Ultra 伴侣</span>
        <span id="statusText" class="status-label">检测中</span>
      </div>
      <div class="top-actions">
        <button id="btnStart" class="btn btn-ok" title="启动 Bridge">启动</button>
        <button id="btnRestart" class="btn" title="重启 Bridge">重启</button>
        <button id="btnStop" class="btn btn-danger" title="停止 Bridge">停止</button>
        <button id="btnTheme" class="btn btn-icon" title="切换浅色/深色主题">◐</button>
        <button id="btnRefresh" class="btn btn-icon" title="刷新状态">↻</button>
      </div>
    </header>

    <section class="quick-strip">
      <div class="endpoint-row">
        <span class="endpoint-tag">MCP</span>
        <span id="mcpEndpointText" class="endpoint-url">尚未配置公网隧道</span>
        <button id="btnCopyMcp" class="btn" style="padding:3px 8px;font-size:11px;">复制</button>
      </div>
      <form id="quickRootForm" class="root-add-row">
        <input id="quickRootInput" class="input" type="text" placeholder="输入目录绝对路径，例如 D:\\dev\\my-repo" />
        <button type="submit" class="btn btn-primary">添加目录</button>
      </form>
    </section>

    <nav class="tabs" role="tablist">
      <button class="tab-btn active" data-tab="approvals">
        审批 <span id="pendingBadge" class="badge empty">0</span>
      </button>
      <button class="tab-btn" data-tab="policies">权限</button>
      <button class="tab-btn" data-tab="overview">总览</button>
      <button class="tab-btn" data-tab="activities">活动</button>
    </nav>

    <main id="mainContent" class="main"></main>

    <footer class="composer">
      <div class="composer-head">
        <div class="composer-title">
          <span>中途插话</span>
          <span id="injModeHint" class="pill mode-pill supplement">普通补充</span>
        </div>
        <div style="display:flex;align-items:center;gap:6px;">
          <select id="injTargetTask" class="input" style="padding:3px 6px;font-size:11px;max-width:140px;" title="定向投递到指定 taskId">
            <option value="">全部任务 (广播)</option>
          </select>
          <div class="seg-group" role="group" aria-label="插话模式">
            <button type="button" id="modeSupplement" class="seg-btn active">普通补充</button>
            <button type="button" id="modeInterrupt" class="seg-btn">转向打断</button>
          </div>
        </div>
      </div>

      <div id="pendingInterjectionsBox" class="pending-inj-list"></div>

      <div class="composer-box">
        <textarea id="injTextarea" class="textarea" placeholder="随下次工具返回送达：补充约束、上下文或新提示..."></textarea>
        <button id="btnSendInj" type="button" class="btn btn-primary" style="height:44px;padding:0 13px;">发送</button>
      </div>
      <div class="hint-line">
        <span id="injExplain">附在下次工具结果 _companion_note，不中断流程（30分钟有效）</span>
        <span>Enter 发送 · Shift+Enter 换行</span>
      </div>
    </footer>
  </div>

  <div id="toastStack" class="toast-stack"></div>

  <script>
    (function () {
      const state = {
        activeTab: 'approvals',
        approvalFilter: 'pending',
        injMode: 'supplement',
        bridgeOffline: false,
        bridgeBusy: false,
        snapshot: {
          bridge: {
            host: '127.0.0.1',
            port: 37820,
            version: '-',
            bridgeDisplayName: 'Gemini Task',
            allowedRoots: [],
            tunnelUrl: '',
            mcpEndpoint: '',
          },
          policies: { read: 'auto', write: 'auto', exec: 'auto' },
          scheduler: {
            baseMaxConcurrency: 5,
            maxDynamicConcurrency: 9,
            effectiveLimit: 9,
            activeCount: 0,
            queueLength: 0,
            inCooldown: false,
            activeTasks: [],
            queuedTasks: [],
          },
          sessionApprovedCategories: [],
          pendingApprovals: [],
          approvalHistory: [],
          pendingInterjections: [],
          deliveredInterjections: [],
          recentActivities: [],
          waitingStateAlerts: [],
        },
      };

      const el = {
        statusDot: document.getElementById('statusDot'),
        statusText: document.getElementById('statusText'),
        btnStart: document.getElementById('btnStart'),
        btnRestart: document.getElementById('btnRestart'),
        btnStop: document.getElementById('btnStop'),
        btnTheme: document.getElementById('btnTheme'),
        btnRefresh: document.getElementById('btnRefresh'),
        mcpEndpointText: document.getElementById('mcpEndpointText'),
        btnCopyMcp: document.getElementById('btnCopyMcp'),
        quickRootForm: document.getElementById('quickRootForm'),
        quickRootInput: document.getElementById('quickRootInput'),
        pendingBadge: document.getElementById('pendingBadge'),
        mainContent: document.getElementById('mainContent'),
        injModeHint: document.getElementById('injModeHint'),
        injTargetTask: document.getElementById('injTargetTask'),
        modeSupplement: document.getElementById('modeSupplement'),
        modeInterrupt: document.getElementById('modeInterrupt'),
        pendingInterjectionsBox: document.getElementById('pendingInterjectionsBox'),
        injTextarea: document.getElementById('injTextarea'),
        btnSendInj: document.getElementById('btnSendInj'),
        injExplain: document.getElementById('injExplain'),
        toastStack: document.getElementById('toastStack'),
      };

      function escapeHtml(str) {
        return String(str ?? '')
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');
      }

      function formatTime(iso) {
        if (!iso) return '-';
        try {
          const d = new Date(iso);
          return d.toLocaleTimeString('zh-CN', { hour12: false });
        } catch {
          return String(iso);
        }
      }

      function showToast(message, type = 'ok') {
        const node = document.createElement('div');
        node.className = 'toast ' + type;
        node.textContent = message;
        el.toastStack.appendChild(node);

        let remaining = 2600;
        let startedAt = Date.now();
        let timer = null;

        const dismiss = () => {
          node.classList.add('leaving');
          setTimeout(() => node.remove(), 200);
        };

        const schedule = (ms) => {
          clearTimeout(timer);
          startedAt = Date.now();
          timer = setTimeout(dismiss, ms);
        };

        node.addEventListener('mouseenter', () => {
          clearTimeout(timer);
          remaining = Math.max(400, remaining - (Date.now() - startedAt));
        });
        node.addEventListener('mouseleave', () => {
          schedule(remaining);
        });

        schedule(remaining);
      }

      function applyTheme(theme) {
        const target = theme === 'light' ? 'light' : 'dark';
        document.documentElement.setAttribute('data-theme', target);
        try { localStorage.setItem('guw_companion_theme', target); } catch {}
      }

      (function initTheme() {
        let saved = null;
        try { saved = localStorage.getItem('guw_companion_theme'); } catch {}
        if (saved === 'light' || saved === 'dark') {
          applyTheme(saved);
        } else if (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches) {
          applyTheme('light');
        }
      })();

      el.btnTheme.addEventListener('click', () => {
        const cur = document.documentElement.getAttribute('data-theme');
        applyTheme(cur === 'dark' ? 'light' : 'dark');
      });

      async function apiJson(url, options = {}) {
        const res = await fetch(url, {
          headers: { 'content-type': 'application/json', ...(options.headers || {}) },
          ...options,
        });
        const text = await res.text();
        let data = {};
        try { data = text ? JSON.parse(text) : {}; } catch { data = { error: text }; }
        if (!res.ok) {
          throw new Error(data.error || data.message || ('HTTP ' + res.status));
        }
        return data;
      }

      function renderHeaderAndQuickBar() {
        const offline = state.bridgeOffline;
        const busy = state.bridgeBusy;
        el.statusDot.className = 'status-dot ' + (busy ? 'busy' : offline ? 'offline' : 'online');
        const sched = state.snapshot.scheduler || {};
        const activeCount = Number(sched.activeCount) || 0;
        const effLimit = Number(sched.effectiveLimit) || 5;
        const qLen = Number(sched.queueLength) || 0;
        const waitingCount = Array.isArray(state.snapshot.waitingStateAlerts)
          ? state.snapshot.waitingStateAlerts.length
          : 0;
        const slotSummary = activeCount > 0 || qLen > 0
          ? (' · 槽 ' + activeCount + '/' + effLimit + (qLen > 0 ? (' 队' + qLen) : '') + (waitingCount > 0 ? (' · 待授权' + waitingCount) : ''))
          : '';
        el.statusText.textContent = (busy ? '处理中' : offline ? '已离线' : '在线') + slotSummary;

        el.btnStart.disabled = busy || !offline;
        el.btnRestart.disabled = busy;
        el.btnStop.disabled = busy || offline;

        const endpoint = state.snapshot.bridge?.mcpEndpoint || '';
        el.mcpEndpointText.textContent = endpoint || '尚未配置公网隧道（请在配置或 doctor 中设置）';
        el.btnCopyMcp.disabled = !endpoint;

        const pendingCount = (state.snapshot.pendingApprovals || []).length;
        el.pendingBadge.textContent = String(pendingCount);
        el.pendingBadge.className = pendingCount > 0 ? 'badge' : 'badge empty';
      }

      function categoryLabel(cat) {
        if (cat === 'read') return '只读';
        if (cat === 'write') return '写入';
        if (cat === 'exec') return '命令';
        if (cat === 'always_allow') return '回传';
        return cat || '未知';
      }

      function statusLabel(st) {
        const map = {
          pending: '等待审批',
          approved: '已批准',
          approved_session: '会话放行',
          denied: '已拒绝',
          timeout: '超时拒绝',
          ok: '成功',
          blocked: '已拦截',
          error: '异常',
          needs_human_action: '等待人工处理',
        };
        return map[st] || st;
      }

      function renderApprovalsTab() {
        const pending = state.snapshot.pendingApprovals || [];
        const history = state.snapshot.approvalHistory || [];
        const list = state.approvalFilter === 'pending' ? pending : [...pending, ...history];

        let html = '<div class="section-head">'
          + '<span style="font-weight:600;color:var(--text-secondary);">工具审批门禁</span>'
          + '<div class="seg-group">'
          + '<button class="seg-btn ' + (state.approvalFilter === 'pending' ? 'active' : '') + '" data-appr-filter="pending">待处理 (' + pending.length + ')</button>'
          + '<button class="seg-btn ' + (state.approvalFilter === 'all' ? 'active' : '') + '" data-appr-filter="all">全部 (' + (pending.length + history.length) + ')</button>'
          + '</div></div>';

        if (list.length === 0) {
          html += '<div class="empty-state">'
            + (state.approvalFilter === 'pending' ? '暂无待审批的工具调用请求' : '暂无审批记录')
            + '</div>';
          return html;
        }

        for (const item of list) {
          const isPending = item.status === 'pending';
          html += '<div class="card ' + (isPending ? 'pending' : '') + '">'
            + '<div class="card-top">'
            + '<div class="card-title"><span>' + escapeHtml(item.toolName) + '</span>'
            + '<span class="pill ' + escapeHtml(item.category) + '">' + escapeHtml(categoryLabel(item.category)) + '</span>'
            + (item.taskId ? '<span class="pill">' + escapeHtml(item.taskId) + '</span>' : '')
            + '</div>'
            + '<span class="pill ' + escapeHtml(item.status) + '">' + escapeHtml(statusLabel(item.status)) + '</span>'
            + '</div>'
            + '<div class="mono-box">' + escapeHtml(JSON.stringify(item.argsSummary || {}, null, 2)) + '</div>'
            + '<div class="meta-row">'
            + '<span>发起于 ' + escapeHtml(formatTime(item.createdAt)) + '</span>'
            + '<span>' + (isPending ? ('截止 ' + escapeHtml(formatTime(item.expiresAt))) : (item.reason ? escapeHtml(item.reason) : '')) + '</span>'
            + '</div>';

          if (isPending) {
            html += '<div class="card-actions">'
              + '<button class="btn btn-ok" data-resolve-id="' + escapeHtml(item.id) + '" data-decision="approve">批准</button>'
              + '<button class="btn btn-warn" data-resolve-id="' + escapeHtml(item.id) + '" data-decision="approve_session">本会话同类放行</button>'
              + '<button class="btn btn-danger" data-resolve-id="' + escapeHtml(item.id) + '" data-decision="deny">拒绝</button>'
              + '</div>';
          }
          html += '</div>';
        }
        return html;
      }

      function renderPoliciesTab() {
        const policies = state.snapshot.policies || { read: 'auto', write: 'auto', exec: 'auto' };
        const sessionApproved = new Set(state.snapshot.sessionApprovedCategories || []);
        const defs = [
          {
            key: 'read',
            title: '只读文件与 Git 查询',
            desc: 'list_directory, read_file, search_files, git_status, git_diff',
          },
          {
            key: 'write',
            title: '写入与编辑文件',
            desc: 'write_file, edit_file',
          },
          {
            key: 'exec',
            title: '终端命令执行',
            desc: 'run_command（高危黑名单命令仍强制拦截）',
          },
        ];

        const opts = [
          { val: 'auto', label: '自动放行' },
          { val: 'ask', label: '每次询问' },
          { val: 'deny', label: '禁止执行' },
        ];

        let html = '<div class="section-head"><span style="font-weight:600;color:var(--text-secondary);">分类权限策略（持久化至 .local/local.config.json）</span></div>';

        for (const def of defs) {
          const current = policies[def.key] || 'auto';
          const isSess = sessionApproved.has(def.key);
          html += '<div class="card policy-row">'
            + '<div class="card-top">'
            + '<span class="card-title">' + escapeHtml(def.title) + '</span>'
            + (isSess ? '<span class="pill ok">本会话已放行</span>' : '')
            + '</div>'
            + '<div class="policy-desc">' + escapeHtml(def.desc) + '</div>'
            + '<div class="policy-seg">';

          for (const opt of opts) {
            const cls = current === opt.val ? ('active-' + opt.val) : '';
            html += '<button class="policy-opt ' + cls + '" data-policy-key="' + def.key + '" data-policy-val="' + opt.val + '">' + opt.label + '</button>';
          }

          html += '</div></div>';
        }

        html += '<div class="card">'
          + '<div class="card-top"><span class="card-title">任务回传协议</span><span class="pill ok">始终放行</span></div>'
          + '<div class="policy-desc">report_task_result 始终保持放行，确保子代理能够正常回传任务终态。</div>'
          + '</div>';
        return html;
      }

      function renderOverviewTab() {
        const b = state.snapshot.bridge || {};
        const sched = state.snapshot.scheduler || {};
        const activeTasks = Array.isArray(sched.activeTasks) ? sched.activeTasks : [];
        const queuedTasks = Array.isArray(sched.queuedTasks) ? sched.queuedTasks : [];
        const roots = Array.isArray(b.allowedRoots) ? b.allowedRoots : [];
        const waitingAlerts = Array.isArray(state.snapshot.waitingStateAlerts) ? state.snapshot.waitingStateAlerts : [];

        let html = '';

        if (waitingAlerts.length > 0) {
          html += '<div class="card pending">'
            + '<div class="card-top"><span class="card-title">⚠ 等待人工处理（权限弹窗 / 等待输入）</span>'
            + '<span class="pill denied">' + escapeHtml(waitingAlerts.length) + ' 个任务</span></div>'
            + '<div class="root-list">';
          for (const alert of waitingAlerts) {
            html += '<div class="root-item">'
              + '<span>' + escapeHtml(alert.taskId) + (alert.toolName ? (' · 工具 ' + escapeHtml(alert.toolName)) : '') + '</span>'
              + '<span class="pill pending">' + escapeHtml(alert.reason || 'MCP_TOOL_PERMISSION_REQUIRED') + '</span>'
              + '</div>'
              + '<div class="meta-row"><span>' + escapeHtml(alert.message || '') + '</span></div>';
          }
          html += '</div>'
            + '<div class="policy-desc">请在 Ego 浏览器点击「始终允许」或前往「查看权限」为 Gemini Task 开启对应工具权限；处理完成后任务会自动继续。</div>'
            + '</div>';
        }

        html += '<div class="card">'
          + '<div class="card-top"><span class="card-title">跨进程弹性并发调度</span>'
          + '<span class="pill ' + (sched.inCooldown ? 'denied' : 'ok') + '">'
          + (sched.inCooldown ? '风控退避冷却中' : ('上限 ' + escapeHtml(sched.effectiveLimit ?? 9) + ' (基' + escapeHtml(sched.baseMaxConcurrency ?? 5) + '/动' + escapeHtml(sched.maxDynamicConcurrency ?? 9) + ')'))
          + '</span></div>'
          + '<div class="kv-list">'
          + '<div class="kv-item"><span class="kv-k">活跃任务槽</span><span class="kv-v">' + escapeHtml(activeTasks.length) + ' / ' + escapeHtml(sched.effectiveLimit ?? 9) + '</span></div>'
          + '<div class="kv-item"><span class="kv-k">FIFO 排队数</span><span class="kv-v">' + escapeHtml(queuedTasks.length) + '</span></div>'
          + '</div>';

        if (activeTasks.length > 0) {
          html += '<div class="root-list">';
          for (const t of activeTasks) {
            html += '<div class="root-item">'
              + '<span>' + escapeHtml(t.taskId) + ' [' + escapeHtml(t.mode || 'read_only') + ']' + (t.tabLabel ? (' · ' + escapeHtml(t.tabLabel)) : '') + '</span>'
              + '<span class="pill ok">' + escapeHtml(t.status || 'running') + '</span>'
              + '</div>';
          }
          html += '</div>';
        }
        if (queuedTasks.length > 0) {
          html += '<div class="root-list">';
          for (const q of queuedTasks) {
            html += '<div class="root-item">'
              + '<span>#' + escapeHtml(q.position) + ' ' + escapeHtml(q.taskId) + '</span>'
              + '<span class="pill pending">排队中</span>'
              + '</div>';
          }
          html += '</div>';
        }
        html += '</div>';

        html += '<div class="card">'
          + '<div class="card-top"><span class="card-title">Bridge 服务概览</span><span class="pill ' + (state.bridgeOffline ? 'error' : 'ok') + '">' + (state.bridgeOffline ? '离线' : '运行中') + '</span></div>'
          + '<div class="kv-list">'
          + '<div class="kv-item"><span class="kv-k">监听地址</span><span class="kv-v">http://' + escapeHtml(b.host || '127.0.0.1') + ':' + escapeHtml(b.port || 37820) + '</span></div>'
          + '<div class="kv-item"><span class="kv-k">应用名称</span><span class="kv-v">' + escapeHtml(b.bridgeDisplayName || '-') + '</span></div>'
          + '<div class="kv-item"><span class="kv-k">公网隧道</span><span class="kv-v">' + escapeHtml(b.tunnelUrl || '未配置') + '</span></div>'
          + '<div class="kv-item"><span class="kv-k">版本</span><span class="kv-v">' + escapeHtml(b.version || '-') + '</span></div>'
          + '</div></div>';

        html += '<div class="card">'
          + '<div class="card-top"><span class="card-title">白名单目录 (allowedRoots)</span><span class="pill">' + roots.length + ' 个</span></div>';

        if (roots.length === 0) {
          html += '<div class="empty-state">尚未配置白名单目录，可在上方输入框快速添加。</div>';
        } else {
          html += '<div class="root-list">';
          for (const r of roots) {
            html += '<div class="root-item">'
              + '<span>' + escapeHtml(r) + '</span>'
              + '<button class="btn btn-danger" style="padding:2px 7px;font-size:11px;" data-remove-root="' + escapeHtml(r) + '">移除</button>'
              + '</div>';
          }
          html += '</div>';
        }
        html += '</div>';
        return html;
      }

      function renderActivitiesTab() {
        const list = state.snapshot.recentActivities || [];
        let html = '<div class="section-head"><span style="font-weight:600;color:var(--text-secondary);">实时工具调用轨迹 (' + list.length + ')</span></div>';
        if (list.length === 0) {
          html += '<div class="empty-state">暂无工具调用活动记录</div>';
          return html;
        }
        for (const act of list) {
          const summary = act.argsSummary?.path || act.argsSummary?.cwd || act.argsSummary?.root || act.argsSummary?.command || act.argsSummary?.taskId || '';
          html += '<div class="card">'
            + '<div class="card-top">'
            + '<div class="card-title"><span>' + escapeHtml(act.toolName) + '</span>'
            + '<span class="pill ' + escapeHtml(act.category) + '">' + escapeHtml(categoryLabel(act.category)) + '</span>'
            + (act.taskId ? '<span class="pill">' + escapeHtml(act.taskId) + '</span>' : '')
            + '</div>'
            + '<span class="pill ' + escapeHtml(act.status) + '">' + escapeHtml(statusLabel(act.status)) + '</span>'
            + '</div>'
            + (summary ? ('<div class="mono-box">' + escapeHtml(summary) + '</div>') : '')
            + (act.error ? ('<div style="font-size:11.5px;color:var(--danger);">' + escapeHtml(act.error) + '</div>') : '')
            + '<div class="meta-row">'
            + '<span>' + escapeHtml(formatTime(act.timestamp)) + '</span>'
            + '<span>耗时 ' + escapeHtml(act.durationMs) + 'ms' + (act.interjectionsDeliveredCount ? (' · 送达插话 ' + act.interjectionsDeliveredCount + ' 条') : '') + '</span>'
            + '</div></div>';
        }
        return html;
      }

      function renderMainTab() {
        if (state.activeTab === 'approvals') {
          el.mainContent.innerHTML = renderApprovalsTab();
        } else if (state.activeTab === 'policies') {
          el.mainContent.innerHTML = renderPoliciesTab();
        } else if (state.activeTab === 'overview') {
          el.mainContent.innerHTML = renderOverviewTab();
        } else {
          el.mainContent.innerHTML = renderActivitiesTab();
        }
      }

      function renderTargetTaskOptions() {
        const prev = el.injTargetTask.value;
        const activeTasks = Array.isArray(state.snapshot.scheduler?.activeTasks)
          ? state.snapshot.scheduler.activeTasks
          : [];
        let optsHtml = '<option value="">全部任务 (广播)</option>';
        for (const t of activeTasks) {
          optsHtml += '<option value="' + escapeHtml(t.taskId) + '">' + escapeHtml(t.taskId) + '</option>';
        }
        el.injTargetTask.innerHTML = optsHtml;
        if (prev && activeTasks.some((t) => t.taskId === prev)) {
          el.injTargetTask.value = prev;
        }
      }

      function renderPendingInterjections() {
        renderTargetTaskOptions();
        const list = state.snapshot.pendingInterjections || [];
        if (list.length === 0) {
          el.pendingInterjectionsBox.innerHTML = '';
          return;
        }
        let html = '';
        for (const item of list) {
          const isInt = item.mode === 'interrupt';
          html += '<div class="inj-item ' + (isInt ? 'interrupt' : '') + '">'
            + '<span class="pill ' + (isInt ? 'denied' : 'read') + '">' + (isInt ? '打断' : '补充') + '</span>'
            + (item.taskId ? ('<span class="pill">' + escapeHtml(item.taskId) + '</span>') : '')
            + '<span class="inj-text" title="' + escapeHtml(item.text) + '">' + escapeHtml(item.text) + '</span>'
            + '<button type="button" class="btn" style="padding:2px 7px;font-size:11px;" data-withdraw-inj="' + escapeHtml(item.id) + '">撤回</button>'
            + '</div>';
        }
        el.pendingInterjectionsBox.innerHTML = html;
      }

      function renderComposerMode() {
        const isInt = state.injMode === 'interrupt';
        el.modeSupplement.classList.toggle('active', !isInt);
        el.modeInterrupt.classList.toggle('active', isInt);
        el.injModeHint.textContent = isInt ? '转向打断' : '普通补充';
        el.injModeHint.className = 'pill mode-pill ' + (isInt ? 'interrupt' : 'supplement');
        el.injTextarea.classList.toggle('interrupt-focus', isInt);
        el.injTextarea.placeholder = isInt
          ? '高优先级转向指令：下一次工具返回将注入 [USER_INTERRUPT] 提示模型立即暂停当前方向...'
          : '随下次工具返回送达：补充约束、上下文或新提示...';
        el.btnSendInj.className = isInt ? 'btn btn-interrupt' : 'btn btn-primary';
        el.injExplain.textContent = isInt
          ? '触发 [USER_INTERRUPT] 强提示立即转向（30分钟有效）'
          : '附在下次工具结果 _companion_note，不中断流程（30分钟有效）';
      }

      function renderAll() {
        renderHeaderAndQuickBar();
        renderMainTab();
        renderPendingInterjections();
        renderComposerMode();
      }

      async function fetchState() {
        try {
          const data = await apiJson('/api/companion/state');
          state.bridgeOffline = Boolean(data.offline);
          state.snapshot = {
            bridge: data.bridge || state.snapshot.bridge,
            scheduler: data.scheduler || state.snapshot.scheduler,
            policies: data.policies || state.snapshot.policies,
            sessionApprovedCategories: data.sessionApprovedCategories || [],
            pendingApprovals: data.pendingApprovals || [],
            approvalHistory: data.approvalHistory || [],
            pendingInterjections: data.pendingInterjections || [],
            deliveredInterjections: data.deliveredInterjections || [],
            recentActivities: data.recentActivities || [],
            waitingStateAlerts: data.waitingStateAlerts || [],
          };
          renderAll();
        } catch (err) {
          state.bridgeOffline = true;
          renderHeaderAndQuickBar();
        }
      }

      // 事件委托：标签切换
      document.querySelectorAll('.tab-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.activeTab = btn.dataset.tab;
          document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
          renderMainTab();
        });
      });

      // 主内容区点击事件委托
      el.mainContent.addEventListener('click', async (evt) => {
        const filterBtn = evt.target.closest('[data-appr-filter]');
        if (filterBtn) {
          state.approvalFilter = filterBtn.dataset.apprFilter;
          renderMainTab();
          return;
        }

        const resolveBtn = evt.target.closest('[data-resolve-id]');
        if (resolveBtn) {
          const id = resolveBtn.dataset.resolveId;
          const decision = resolveBtn.dataset.decision;
          try {
            await apiJson('/api/companion/approvals/' + encodeURIComponent(id) + '/resolve', {
              method: 'POST',
              body: JSON.stringify({ decision }),
            });
            showToast(decision === 'deny' ? '已拒绝工具执行' : '已批准放行', decision === 'deny' ? 'warn' : 'ok');
            await fetchState();
          } catch (err) {
            showToast(err.message, 'err');
          }
          return;
        }

        const policyBtn = evt.target.closest('[data-policy-key]');
        if (policyBtn) {
          const key = policyBtn.dataset.policyKey;
          const val = policyBtn.dataset.policyVal;
          try {
            await apiJson('/api/companion/policies', {
              method: 'POST',
              body: JSON.stringify({ [key]: val }),
            });
            showToast('权限策略已更新并保存', 'ok');
            await fetchState();
          } catch (err) {
            showToast(err.message, 'err');
          }
          return;
        }

        const removeBtn = evt.target.closest('[data-remove-root]');
        if (removeBtn) {
          const targetPath = removeBtn.dataset.removeRoot;
          try {
            await apiJson('/api/companion/roots', {
              method: 'POST',
              body: JSON.stringify({ action: 'remove', path: targetPath }),
            });
            showToast('已移除白名单目录', 'ok');
            await fetchState();
          } catch (err) {
            showToast(err.message, 'err');
          }
        }
      });

      // 撤回插话
      el.pendingInterjectionsBox.addEventListener('click', async (evt) => {
        const withdrawBtn = evt.target.closest('[data-withdraw-inj]');
        if (!withdrawBtn) return;
        const id = withdrawBtn.dataset.withdrawInj;
        try {
          await apiJson('/api/companion/interject/' + encodeURIComponent(id), { method: 'DELETE' });
          showToast('已撤回待送达插话', 'ok');
          await fetchState();
        } catch (err) {
          showToast(err.message, 'err');
        }
      });

      // 快捷添加目录
      el.quickRootForm.addEventListener('submit', async (evt) => {
        evt.preventDefault();
        const dirPath = el.quickRootInput.value.trim();
        if (!dirPath) return;
        try {
          await apiJson('/api/companion/roots', {
            method: 'POST',
            body: JSON.stringify({ action: 'add', path: dirPath }),
          });
          el.quickRootInput.value = '';
          showToast('已添加白名单目录', 'ok');
          await fetchState();
        } catch (err) {
          showToast(err.message, 'err');
        }
      });

      // 一键复制 MCP Endpoint
      el.btnCopyMcp.addEventListener('click', async () => {
        const endpoint = state.snapshot.bridge?.mcpEndpoint;
        if (!endpoint) return;
        try {
          await navigator.clipboard.writeText(endpoint);
          showToast('已复制 MCP 网址', 'ok');
        } catch {
          const ta = document.createElement('textarea');
          ta.value = endpoint;
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          ta.remove();
          showToast('已复制 MCP 网址', 'ok');
        }
      });

      // Bridge 控制按钮
      async function controlBridge(action) {
        state.bridgeBusy = true;
        renderHeaderAndQuickBar();
        try {
          await apiJson('/api/bridge/control', {
            method: 'POST',
            body: JSON.stringify({ action }),
          });
          showToast('Bridge ' + action + ' 操作完成', 'ok');
        } catch (err) {
          showToast(err.message, 'err');
        } finally {
          state.bridgeBusy = false;
          await fetchState();
        }
      }

      el.btnStart.addEventListener('click', () => controlBridge('start'));
      el.btnRestart.addEventListener('click', () => controlBridge('restart'));
      el.btnStop.addEventListener('click', () => controlBridge('stop'));
      el.btnRefresh.addEventListener('click', () => {
        fetchState();
        showToast('已刷新状态', 'ok');
      });

      // 插话模式与发送
      el.modeSupplement.addEventListener('click', () => {
        state.injMode = 'supplement';
        renderComposerMode();
      });
      el.modeInterrupt.addEventListener('click', () => {
        state.injMode = 'interrupt';
        renderComposerMode();
      });

      async function sendInterjection() {
        const text = el.injTextarea.value.trim();
        if (!text) return;
        const targetTaskId = el.injTargetTask.value.trim();
        try {
          await apiJson('/api/companion/interject', {
            method: 'POST',
            body: JSON.stringify({
              mode: state.injMode,
              text,
              ...(targetTaskId ? { taskId: targetTaskId } : {}),
            }),
          });
          el.injTextarea.value = '';
          showToast(state.injMode === 'interrupt' ? '已入队转向打断指令' : '已入队补充说明', 'ok');
          await fetchState();
        } catch (err) {
          showToast(err.message, 'err');
        }
      }

      el.btnSendInj.addEventListener('click', sendInterjection);
      el.injTextarea.addEventListener('keydown', (evt) => {
        if (evt.key === 'Enter' && !evt.shiftKey && !evt.isComposing) {
          evt.preventDefault();
          sendInterjection();
        }
      });

      // SSE 实时订阅
      let evtSource = null;
      let reconnectTimer = null;

      function connectEvents() {
        if (evtSource) {
          evtSource.close();
          evtSource = null;
        }
        clearTimeout(reconnectTimer);

        evtSource = new EventSource('/api/companion/events');
        evtSource.addEventListener('snapshot', (evt) => {
          try {
            const data = JSON.parse(evt.data);
            state.bridgeOffline = false;
            state.snapshot = {
              bridge: data.bridge || state.snapshot.bridge,
              scheduler: data.scheduler || state.snapshot.scheduler,
              policies: data.policies || state.snapshot.policies,
              sessionApprovedCategories: data.sessionApprovedCategories || [],
              pendingApprovals: data.pendingApprovals || [],
              approvalHistory: data.approvalHistory || [],
              pendingInterjections: data.pendingInterjections || [],
              deliveredInterjections: data.deliveredInterjections || [],
              recentActivities: data.recentActivities || [],
              waitingStateAlerts: data.waitingStateAlerts || [],
            };
            renderAll();
          } catch {}
        });

        evtSource.addEventListener('offline', () => {
          state.bridgeOffline = true;
          renderHeaderAndQuickBar();
          evtSource.close();
          reconnectTimer = setTimeout(connectEvents, 3000);
        });

        const refreshEvents = [
          'approval_requested',
          'approval_resolved',
          'interjection_queued',
          'interjection_consumed',
          'interjection_withdrawn',
          'policies_updated',
          'activity_added',
          'roots_updated',
          'scheduler_updated',
          'waiting_state_updated',
          'waiting_state_cleared',
        ];
        for (const name of refreshEvents) {
          evtSource.addEventListener(name, () => {
            fetchState();
          });
        }

        evtSource.onerror = () => {
          if (evtSource) {
            evtSource.close();
            evtSource = null;
          }
          clearTimeout(reconnectTimer);
          reconnectTimer = setTimeout(() => {
            fetchState();
            connectEvents();
          }, 3000);
        };
      }

      renderComposerMode();
      fetchState();
      connectEvents();
    })();
  </script>
</body>
</html>`;
}
