import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { withFileLockSync } from '../bridge/lock.mjs';
import { redactSecrets } from '../bridge/security.mjs';
import { mutateTaskMetaAtomic, TASK_STATES } from '../dispatcher/protocol.mjs';

/** 防环标识：所有 Watchdog 主动唤醒消息必带，且 Watchdog 永不消费收件箱 */
export const WATCHDOG_ANTI_LOOP_TAG = '[source=gemini-task-watchdog][no-reply]';
/** 默认同目标合批时间窗（3 秒） */
export const DEFAULT_NOTIFY_BATCH_MS = 3000;
/** 可触发主动唤醒的关键状态集合 */
export const NOTIFIABLE_STATUSES = new Set([
  TASK_STATES.COMPLETED,
  TASK_STATES.FAILED,
  TASK_STATES.NEEDS_HUMAN_ACTION,
  'tunnel_degraded',
]);

/**
 * 构造跨进程重启稳定不变的幂等去重键。
 * 保证即便 Watchdog 崩溃重启并重放补偿扫描，同一终态跃迁至多通知 1 次。
 * @param {string} status
 * @param {string} [reason='']
 * @returns {string}
 */
export function buildNotificationTransitionKey(status, reason = '') {
  if (status === TASK_STATES.NEEDS_HUMAN_ACTION) {
    return `waiting:${String(reason || 'NEEDS_HUMAN_ACTION').trim()}`;
  }
  if (status === 'tunnel_degraded') {
    return `infra:tunnel_degraded:${String(reason || 'default').trim()}`;
  }
  return `terminal:${String(status || 'unknown').trim()}`;
}

function sanitizeSessionFileId(raw) {
  return String(raw || 'default').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 80) || 'default';
}

/**
 * 通过 `orca orchestration send --body-file -` 发送跨会话唤醒通知（免 Shell 引号注入）。
 * @param {{
 *   fromSessionId?: string,
 *   toSessionId?: string,
 *   taskId?: string,
 *   dispatchId?: string,
 *   type?: string,
 *   priority?: string,
 *   subject: string,
 *   body: string,
 * }} params
 * @returns {Promise<{ ok: boolean, code?: number | null, stdout?: string, stderr?: string }>}
 */
export function sendOrcaOrchestrationMessage(params) {
  const args = ['orchestration', 'send', '--subject', params.subject, '--body-file', '-'];
  if (params.fromSessionId) {
    args.push('--from', params.fromSessionId);
  }
  if (params.toSessionId) {
    args.push('--to', params.toSessionId);
  }
  if (params.type) {
    args.push('--type', params.type);
  }
  if (params.priority) {
    args.push('--priority', params.priority);
  }
  if (params.taskId) {
    args.push('--task-id', params.taskId);
  }
  if (params.dispatchId) {
    args.push('--dispatch-id', params.dispatchId);
  }
  args.push('--json');

  return new Promise((resolve) => {
    const child = spawn('orca', args, {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout.on('data', (c) => stdoutChunks.push(c));
    child.stderr.on('data', (c) => stderrChunks.push(c));

    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        // 忽略超时杀进程异常
      }
      resolve({ ok: false, code: -1, stderr: 'orca send timeout' });
    }, 10_000);

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, code: -1, stderr: err.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        ok: code === 0,
        code,
        stdout: Buffer.concat(stdoutChunks).toString('utf8').trim(),
        stderr: Buffer.concat(stderrChunks).toString('utf8').trim(),
      });
    });

    child.stdin.write(params.body, 'utf8');
    child.stdin.end();
  });
}

/**
 * 构造严格脱敏、带防环标识的合批通知文本（绝不包含 Token/Cookie/环境变量/文件全文）。
 * @param {Array<{
 *   taskId: string,
 *   status: string,
 *   reason?: string,
 *   handoff?: object | null,
 * }>} items
 * @param {string[]} [knownSecrets=[]]
 * @returns {{ subject: string, body: string, type: string, priority: string }}
 */
export function formatBatchedNotification(items, knownSecrets = []) {
  const safeItems = Array.isArray(items) ? items : [];
  const hasWaiting = safeItems.some((i) => i.status === TASK_STATES.NEEDS_HUMAN_ACTION);
  const hasInfraOrFail = safeItems.some((i) => i.status === TASK_STATES.FAILED || i.status === 'tunnel_degraded');

  const type = hasWaiting || hasInfraOrFail ? 'escalation' : 'handoff';
  const priority = hasWaiting || hasInfraOrFail ? 'high' : 'normal';
  const subject = safeItems.length === 1
    ? `[gemini-task] ${safeItems[0].taskId} -> ${safeItems[0].status}`
    : `[gemini-task] 批量任务状态更新 (${safeItems.length} 项)`;

  const lines = [WATCHDOG_ANTI_LOOP_TAG, ''];
  for (const item of safeItems) {
    const handoff = item.handoff || {};
    const modifiedFiles = Array.isArray(handoff?.artifacts?.modifiedFiles)
      ? handoff.artifacts.modifiedFiles.slice(0, 20)
      : [];
    const summaryText = redactSecrets(String(handoff.summary || item.reason || ''), knownSecrets).slice(0, 400);
    lines.push(`- taskId: ${item.taskId}`);
    lines.push(`  status: ${item.status} (recoverySource=${handoff.recoverySource || 'none'}, verifiedByTool=${Boolean(handoff.verifiedByTool)})`);
    if (modifiedFiles.length > 0) {
      lines.push(`  modifiedFiles: ${modifiedFiles.join(', ')}`);
    }
    if (item.status === TASK_STATES.NEEDS_HUMAN_ACTION) {
      lines.push('  action: 请前往 Ego 浏览器「Gemini Task」空间处理权限授权或人工验证，绝不尝试自动绕过。');
    } else if (handoff.recoverySource === 'dom_plus_git' && handoff.verifiedByTool === false) {
      lines.push('  warning: 本结果由 Watchdog 通过 DOM+Git 基线兜底收敛（verifiedByTool=false），请主控务必本地执行 git diff 与测试二次验收。');
    }
    if (summaryText) {
      lines.push(`  summary: ${summaryText}`);
    }
  }

  return {
    subject: redactSecrets(subject, knownSecrets),
    body: redactSecrets(lines.join('\n'), knownSecrets),
    type,
    priority,
  };
}

/**
 * 创建带「持久化幂等锁 + 3s 合批节流 + 防环标记 + 严格脱敏」的主动推送调度器。
 * @param {{
 *   paths: { tasksDir: string, inboxDir: string, notifyLockPath: string },
 *   getConfig?: () => object,
 *   sendOrcaFn?: typeof sendOrcaOrchestrationMessage,
 *   batchWindowMs?: number,
 *   now?: () => number,
 * }} options
 */
export function createNotificationDispatcher(options) {
  const {
    paths,
    getConfig = () => ({}),
    sendOrcaFn = sendOrcaOrchestrationMessage,
    batchWindowMs = DEFAULT_NOTIFY_BATCH_MS,
    now = Date.now,
  } = options;

  /** @type {Map<string, { target: object, items: object[], timer: ReturnType<typeof setTimeout> | null }>} */
  const pendingBatches = new Map();
  /** 仅用于无独立 .meta.json 的全局基础设施事件去重（如 tunnel_degraded） */
  const infraNotifiedKeys = new Set();

  function getKnownSecrets() {
    const cfg = getConfig() || {};
    return typeof cfg.token === 'string' && cfg.token ? [cfg.token] : [];
  }

  function claimTransitionIdempotency(taskId, transitionKey, isInfra = false) {
    if (isInfra) {
      if (infraNotifiedKeys.has(transitionKey)) return false;
      infraNotifiedKeys.add(transitionKey);
      return true;
    }
    if (!paths?.tasksDir) return true;
    let claimed = false;
    mutateTaskMetaAtomic(paths.tasksDir, taskId, (currentMeta) => {
      if (!currentMeta) {
        claimed = true;
        return null;
      }
      const existing = Array.isArray(currentMeta.notifiedTransitions) ? currentMeta.notifiedTransitions : [];
      if (existing.includes(transitionKey)) {
        claimed = false;
        return null;
      }
      claimed = true;
      return {
        ...currentMeta,
        notifiedTransitions: [...existing, transitionKey].slice(-20),
      };
    });
    return claimed;
  }

  async function deliverBatch(targetKey) {
    const batch = pendingBatches.get(targetKey);
    if (!batch) return null;
    if (batch.timer) {
      clearTimeout(batch.timer);
      batch.timer = null;
    }
    pendingBatches.delete(targetKey);
    if (batch.items.length === 0) return null;

    const knownSecrets = getKnownSecrets();
    const formatted = formatBatchedNotification(batch.items, knownSecrets);
    const target = batch.target;
    const channel = target.channel || 'none';

    if (channel === 'none') {
      return { delivered: false, channel: 'none', count: batch.items.length };
    }

    if (channel === 'file_signal') {
      const inboxDir = paths.inboxDir;
      fs.mkdirSync(inboxDir, { recursive: true });
      const fileName = `${sanitizeSessionFileId(target.toSessionId || target.fromSessionId || 'default')}.jsonl`;
      const signalPath = path.join(inboxDir, fileName);
      const lineObj = {
        ts: new Date(now()).toISOString(),
        tag: WATCHDOG_ANTI_LOOP_TAG,
        subject: formatted.subject,
        body: formatted.body,
        items: batch.items.map((it) => ({
          taskId: it.taskId,
          status: it.status,
          reason: redactSecrets(it.reason || '', knownSecrets),
          recoverySource: it.handoff?.recoverySource ?? null,
          verifiedByTool: it.handoff?.verifiedByTool ?? null,
          modifiedFiles: it.handoff?.artifacts?.modifiedFiles || [],
        })),
      };
      withFileLockSync(paths.notifyLockPath || `${signalPath}.lock`, () => {
        fs.appendFileSync(signalPath, `${JSON.stringify(lineObj)}\n`, 'utf8');
      });
      return { delivered: true, channel: 'file_signal', signalPath, count: batch.items.length, payload: lineObj };
    }

    if (channel === 'orca_send') {
      const first = batch.items[0];
      const res = await sendOrcaFn({
        fromSessionId: target.fromSessionId,
        toSessionId: target.toSessionId,
        taskId: batch.items.length === 1 ? (target.taskId || first.taskId) : target.taskId,
        dispatchId: target.dispatchId,
        type: target.messageType || formatted.type,
        priority: formatted.priority,
        subject: formatted.subject,
        body: formatted.body,
      });
      return {
        delivered: Boolean(res?.ok),
        channel: 'orca_send',
        count: batch.items.length,
        subject: formatted.subject,
        body: formatted.body,
        result: res,
      };
    }

    return { delivered: false, channel, count: batch.items.length };
  }

  /**
   * 尝试入队一条状态跃迁通知；受幂等锁保护，已发过的跃迁直接跳过。
   */
  function enqueue({ taskId, status, reason = '', handoff = null, notifyTarget = null, isInfra = false }) {
    if (!NOTIFIABLE_STATUSES.has(status)) {
      return { queued: false, reason: 'status_not_notifiable' };
    }
    const target = notifyTarget && typeof notifyTarget === 'object' ? notifyTarget : null;
    if (!target || !target.channel || target.channel === 'none') {
      return { queued: false, reason: 'no_notify_target' };
    }

    const transitionKey = buildNotificationTransitionKey(status, reason);
    if (!claimTransitionIdempotency(taskId, transitionKey, isInfra)) {
      return { queued: false, deduplicated: true, transitionKey };
    }

    const targetKey = `${target.channel}:${target.toSessionId || target.fromSessionId || 'default'}`;
    let batch = pendingBatches.get(targetKey);
    if (!batch) {
      batch = { target, items: [], timer: null };
      pendingBatches.set(targetKey, batch);
    }
    batch.items.push({ taskId, status, reason, handoff, transitionKey });

    if (!batch.timer) {
      const delay = Math.max(0, Number(batchWindowMs) || 0);
      batch.timer = setTimeout(() => {
        void deliverBatch(targetKey);
      }, delay);
      if (typeof batch.timer.unref === 'function') {
        batch.timer.unref();
      }
    }

    return { queued: true, deduplicated: false, transitionKey, targetKey };
  }

  async function flushAll() {
    const keys = Array.from(pendingBatches.keys());
    const results = [];
    for (const key of keys) {
      const r = await deliverBatch(key);
      if (r) results.push(r);
    }
    return results;
  }

  function destroy() {
    for (const batch of pendingBatches.values()) {
      if (batch.timer) clearTimeout(batch.timer);
    }
    pendingBatches.clear();
  }

  return {
    enqueue,
    flushAll,
    destroy,
    pendingBatchCount: () => pendingBatches.size,
  };
}
