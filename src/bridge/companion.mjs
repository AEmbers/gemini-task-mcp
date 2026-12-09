import crypto from 'node:crypto';
import { DEFAULT_TOOL_POLICIES, normalizeToolPolicies, VALID_TOOL_POLICIES } from './config.mjs';
import { SecurityError } from './security.mjs';

/** 工具名称到权限分类的映射 */
export const TOOL_CATEGORY_MAP = Object.freeze({
  list_directory: 'read',
  read_file: 'read',
  search_files: 'read',
  git_status: 'read',
  git_diff: 'read',
  write_file: 'write',
  edit_file: 'write',
  run_command: 'exec',
  report_task_result: 'always_allow',
});

export const VALID_INTERJECTION_MODES = Object.freeze(['supplement', 'interrupt']);
export const VALID_APPROVAL_DECISIONS = Object.freeze(['approve', 'approve_session', 'deny']);

export const DEFAULT_APPROVAL_TIMEOUT_MS = 120_000;
export const DEFAULT_INTERJECTION_TTL_MS = 30 * 60 * 1000;
export const MAX_DELIVERED_INTERJECTIONS = 50;
export const MAX_APPROVAL_HISTORY = 100;
export const MAX_RECENT_ACTIVITIES = 100;
/** 等待人工授权告警的最长保留时间（2 小时），避免任务早已结束后仍残留提醒 */
export const WAITING_ALERT_TTL_MS = 2 * 60 * 60 * 1000;

/**
 * 判断工具所属权限分类。
 * @param {string} toolName
 * @returns {'read' | 'write' | 'exec' | 'always_allow' | null}
 */
export function classifyTool(toolName) {
  if (typeof toolName !== 'string') return null;
  return TOOL_CATEGORY_MAP[toolName] ?? null;
}

/**
 * 根据已消费的中途插话构造工具返回增量字段。
 * 无插话时原样返回 `rawResult`，确保与既有 MCP 客户端 100% 兼容。
 * @param {unknown} rawResult
 * @param {Array<{ id: string, mode: 'supplement'|'interrupt', text: string, createdAt: string, expiresAt: string, deliveredAt: string }>} delivered
 * @returns {unknown}
 */
export function attachInterjectionsToResult(rawResult, delivered) {
  if (!Array.isArray(delivered) || delivered.length === 0) {
    return rawResult;
  }

  const supplements = delivered.filter((item) => item.mode === 'supplement');
  const interrupts = delivered.filter((item) => item.mode === 'interrupt');

  const extra = {
    _companion_interjections: delivered,
  };

  if (supplements.length > 0) {
    extra._companion_note = supplements.map((item) => item.text).join('\n');
  }

  if (interrupts.length > 0) {
    const joined = interrupts.map((item) => item.text).join('\n');
    extra._companion_interrupt = joined;
    extra._companion_interrupt_notice = `[USER_INTERRUPT] 收到用户高优先级转向打断指令，请立即暂停当前执行方向并优先按以下新指令转向：\n${joined}`;
  }

  if (rawResult && typeof rawResult === 'object' && !Array.isArray(rawResult)) {
    return {
      ...rawResult,
      ...extra,
    };
  }

  return {
    result: rawResult,
    ...extra,
  };
}

function createHttpError(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function toPublicInterjection(item) {
  return {
    id: item.id,
    mode: item.mode,
    text: item.text,
    ...(item.taskId ? { taskId: item.taskId } : {}),
    createdAt: item.createdAt,
    expiresAt: item.expiresAt,
    ...(item.deliveredAt ? { deliveredAt: item.deliveredAt } : {}),
  };
}

function toPublicApproval(item) {
  return {
    id: item.id,
    toolName: item.toolName,
    category: item.category,
    ...(item.taskId ? { taskId: item.taskId } : {}),
    argsSummary: item.argsSummary,
    status: item.status,
    decision: item.decision,
    reason: item.reason,
    createdAt: item.createdAt,
    expiresAt: item.expiresAt,
    resolvedAt: item.resolvedAt,
  };
}

/**
 * 创建 Gemini Ultra Worker 本地审批伴侣与中途插话状态机。
 * @param {{
 *   initialPolicies?: Partial<typeof DEFAULT_TOOL_POLICIES>,
 *   savePolicies?: (policies: { read: string, write: string, exec: string }) => void,
 *   approvalTimeoutMs?: number,
 *   interjectionTtlMs?: number,
 *   now?: () => number,
 * }} [options]
 */
export function createCompanionManager(options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const approvalTimeoutMs = Number.isFinite(options.approvalTimeoutMs) && options.approvalTimeoutMs > 0
    ? options.approvalTimeoutMs
    : DEFAULT_APPROVAL_TIMEOUT_MS;
  const interjectionTtlMs = Number.isFinite(options.interjectionTtlMs) && options.interjectionTtlMs > 0
    ? options.interjectionTtlMs
    : DEFAULT_INTERJECTION_TTL_MS;
  const savePolicies = typeof options.savePolicies === 'function' ? options.savePolicies : null;

  let policies = normalizeToolPolicies(options.initialPolicies || DEFAULT_TOOL_POLICIES);
  /** @type {Set<'read'|'write'|'exec'>} */
  const sessionApprovedCategories = new Set();

  /** @type {Map<string, { public: object, resolve: Function, reject: Function, timer: ReturnType<typeof setTimeout> }>} */
  const pendingApprovals = new Map();
  /** @type {Array<object>} */
  const approvalHistory = [];

  /** @type {Array<object>} */
  let pendingInterjections = [];
  /** @type {Array<object>} */
  let deliveredInterjections = [];

  /** @type {Array<object>} */
  let recentActivities = [];

  /** @type {Map<string, object>} 卡在权限弹窗/等待输入、需要人工接管的 taskId 告警 */
  const waitingStateAlerts = new Map();

  /** @type {Set<(event: { type: string, data: unknown, timestamp: string }) => void>} */
  const subscribers = new Set();

  function emit(type, data) {
    const event = {
      type,
      data,
      timestamp: new Date(now()).toISOString(),
    };
    for (const listener of subscribers) {
      try {
        listener(event);
      } catch {
        // 单个订阅者异常不影响其他订阅者及核心状态机
      }
    }
  }

  function pushApprovalHistory(publicRecord) {
    approvalHistory.unshift(publicRecord);
    if (approvalHistory.length > MAX_APPROVAL_HISTORY) {
      approvalHistory.length = MAX_APPROVAL_HISTORY;
    }
  }

  function pruneExpiredInterjections() {
    const currentMs = now();
    const beforeCount = pendingInterjections.length;
    pendingInterjections = pendingInterjections.filter((item) => currentMs < item.expiresAtMs);
    return pendingInterjections.length !== beforeCount;
  }

  function pruneExpiredWaitingAlerts() {
    const currentMs = now();
    for (const [taskId, alert] of Array.from(waitingStateAlerts.entries())) {
      if (Number.isFinite(alert.expiresAtMs) && currentMs >= alert.expiresAtMs) {
        waitingStateAlerts.delete(taskId);
      }
    }
  }

  /**
   * 上报一条「等待人工授权/输入」告警，供伴侣面板与 `gemini_ultra_status` 高亮展示。
   * @param {{
   *   taskId: string,
   *   reason?: string,
   *   toolName?: string | null,
   *   url?: string | null,
   *   spaceId?: string | null,
   *   message?: string,
   *   tabTargetId?: string | null,
   * }} payload
   */
  function reportWaitingState(payload = {}) {
    const taskId = typeof payload?.taskId === 'string' ? payload.taskId.trim() : '';
    if (!taskId) {
      throw createHttpError(400, 'INVALID_TASK_ID', '等待人工告警必须提供非空 taskId');
    }
    const ts = now();
    const alert = {
      taskId,
      reason: typeof payload?.reason === 'string' && payload.reason.trim()
        ? payload.reason.trim()
        : 'MCP_TOOL_PERMISSION_REQUIRED',
      toolName: typeof payload?.toolName === 'string' && payload.toolName.trim() ? payload.toolName.trim() : null,
      url: typeof payload?.url === 'string' && payload.url.trim() ? payload.url.trim() : null,
      spaceId: typeof payload?.spaceId === 'string' && payload.spaceId.trim() ? payload.spaceId.trim() : null,
      tabTargetId: typeof payload?.tabTargetId === 'string' && payload.tabTargetId.trim() ? payload.tabTargetId.trim() : null,
      message: typeof payload?.message === 'string' && payload.message.trim()
        ? payload.message.trim()
        : '任务卡在网页端权限确认或等待输入，请在 Ego 浏览器中亲自处理。',
      detectedAt: new Date(ts).toISOString(),
      detectedAtMs: ts,
      expiresAtMs: ts + WAITING_ALERT_TTL_MS,
    };
    waitingStateAlerts.set(taskId, alert);
    return alert;
  }

  /** 清除指定 taskId 的等待人工告警（任务恢复或结束时调用） */
  function clearWaitingState(taskId) {
    const id = typeof taskId === 'string' ? taskId.trim() : '';
    if (!id) return { cleared: false };
    const cleared = waitingStateAlerts.delete(id);
    return { cleared };
  }

  function settlePendingEntry(id, { status, decision, reason, error }) {
    const record = pendingApprovals.get(id);
    if (!record) return null;
    clearTimeout(record.timer);
    pendingApprovals.delete(id);

    record.public.status = status;
    record.public.decision = decision;
    record.public.reason = reason || null;
    record.public.resolvedAt = new Date(now()).toISOString();

    const snapshot = toPublicApproval(record.public);
    pushApprovalHistory(snapshot);

    if (error) {
      record.reject(error);
    } else {
      record.resolve({
        allowed: true,
        category: record.public.category,
        policy: 'ask',
        decision,
        approvalId: id,
      });
    }

    return snapshot;
  }

  /** 获取当前权限策略副本 */
  function getPolicies() {
    return { ...policies };
  }

  /**
   * 更新权限策略并持久化。
   * @param {Partial<{ read: string, write: string, exec: string }>} patch
   */
  function setPolicies(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw createHttpError(400, 'INVALID_POLICY_PAYLOAD', '策略请求体必须为对象');
    }

    const next = { ...policies };
    const touchedCategories = [];

    for (const key of ['read', 'write', 'exec']) {
      if (patch[key] !== undefined) {
        if (!VALID_TOOL_POLICIES.includes(patch[key])) {
          throw createHttpError(
            400,
            'INVALID_POLICY_VALUE',
            `策略 ${key} 的值无效 (${patch[key]})，仅允许 auto | ask | deny`,
          );
        }
        next[key] = patch[key];
        touchedCategories.push(key);
      }
    }

    policies = next;

    // 策略变更时，清除已修改类别的本会话临时放行记忆，确保策略切换立即生效
    for (const cat of touchedCategories) {
      sessionApprovedCategories.delete(cat);
    }

    if (savePolicies) {
      savePolicies(getPolicies());
    }

    // 若某类别由 ask 切换为 auto 或 deny，同步结算对应挂起中的审批卡片
    for (const [id, entry] of Array.from(pendingApprovals.entries())) {
      const cat = entry.public.category;
      if (policies[cat] === 'auto') {
        const snapshot = settlePendingEntry(id, {
          status: 'approved',
          decision: 'approve',
          reason: '策略已切换为自动放行',
        });
        if (snapshot) emit('approval_resolved', snapshot);
      } else if (policies[cat] === 'deny') {
        const reason = `策略已切换为禁止执行 (${cat})`;
        const snapshot = settlePendingEntry(id, {
          status: 'denied',
          decision: 'deny',
          reason,
          error: new SecurityError(reason, 'TOOL_POLICY_DENIED'),
        });
        if (snapshot) emit('approval_resolved', snapshot);
      }
    }

    const updated = getPolicies();
    emit('policies_updated', {
      policies: updated,
      sessionApprovedCategories: Array.from(sessionApprovedCategories),
    });
    return updated;
  }

  /**
   * 工具执行前的权限与审批门禁校验。
   * @param {string} toolName
   * @param {object} [argsSummary]
   */
  async function checkAndAwaitApproval(toolName, argsSummary = {}) {
    const category = classifyTool(toolName);
    if (!category || category === 'always_allow') {
      return {
        allowed: true,
        category: category || 'unknown',
        policy: 'auto',
      };
    }

    const policy = policies[category] || 'auto';
    if (policy === 'auto') {
      return { allowed: true, category, policy };
    }

    if (policy === 'deny') {
      throw new SecurityError(
        `工具 ${toolName} 所属类别 (${category}) 当前权限策略为禁止执行 (deny)`,
        'TOOL_POLICY_DENIED',
      );
    }

    // policy === 'ask'
    if (sessionApprovedCategories.has(category)) {
      return { allowed: true, category, policy, sessionApproved: true };
    }

    const id = `apr_${crypto.randomUUID().slice(0, 12)}`;
    const createdMs = now();
    const expiresMs = createdMs + approvalTimeoutMs;
    const taskId = typeof argsSummary?.taskId === 'string' && argsSummary.taskId.trim()
      ? argsSummary.taskId.trim()
      : null;

    const publicRecord = {
      id,
      toolName,
      category,
      taskId,
      argsSummary,
      status: 'pending',
      decision: null,
      reason: null,
      createdAt: new Date(createdMs).toISOString(),
      expiresAt: new Date(expiresMs).toISOString(),
      resolvedAt: null,
    };

    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const snapshot = settlePendingEntry(id, {
          status: 'timeout',
          decision: 'deny',
          reason: '审批超时自动拒绝',
          error: new SecurityError(
            `工具 ${toolName} 审批超时（${approvalTimeoutMs}ms），已自动拒绝`,
            'TOOL_APPROVAL_TIMEOUT',
          ),
        });
        if (snapshot) {
          emit('approval_resolved', snapshot);
        }
      }, approvalTimeoutMs);

      if (typeof timer.unref === 'function') {
        timer.unref();
      }

      pendingApprovals.set(id, {
        public: publicRecord,
        resolve,
        reject,
        timer,
      });

      emit('approval_requested', toPublicApproval(publicRecord));
    });
  }

  /**
   * 解决一条待处理的审批卡片。
   * @param {string} id
   * @param {{ decision: 'approve' | 'approve_session' | 'deny', reason?: string }} payload
   */
  function resolveApproval(id, payload = {}) {
    const decision = payload?.decision;
    if (!VALID_APPROVAL_DECISIONS.includes(decision)) {
      throw createHttpError(
        400,
        'INVALID_APPROVAL_DECISION',
        `无效审批决策 (${decision})，仅允许 approve | approve_session | deny`,
      );
    }

    const entry = pendingApprovals.get(id);
    if (!entry) {
      const existing = approvalHistory.find((item) => item.id === id);
      if (existing) {
        throw createHttpError(409, 'APPROVAL_ALREADY_RESOLVED', `审批单 ${id} 已处理 (${existing.status})`);
      }
      throw createHttpError(404, 'APPROVAL_NOT_FOUND', `未找到审批单: ${id}`);
    }

    const reason = typeof payload?.reason === 'string' && payload.reason.trim()
      ? payload.reason.trim()
      : undefined;

    if (decision === 'deny') {
      const denyReason = reason || `工具调用 ${entry.public.toolName} 被用户拒绝`;
      const snapshot = settlePendingEntry(id, {
        status: 'denied',
        decision: 'deny',
        reason: denyReason,
        error: new SecurityError(denyReason, 'TOOL_APPROVAL_DENIED'),
      });
      emit('approval_resolved', snapshot);
      return { approval: snapshot, autoApprovedIds: [] };
    }

    if (decision === 'approve_session') {
      const targetCategory = entry.public.category;
      sessionApprovedCategories.add(targetCategory);

      const snapshot = settlePendingEntry(id, {
        status: 'approved_session',
        decision: 'approve_session',
        reason: reason || `本会话放行 ${targetCategory} 类别工具`,
      });
      emit('approval_resolved', snapshot);

      const autoApprovedIds = [];
      for (const [otherId, otherEntry] of Array.from(pendingApprovals.entries())) {
        if (otherEntry.public.category === targetCategory) {
          const autoSnap = settlePendingEntry(otherId, {
            status: 'approved_session',
            decision: 'approve_session',
            reason: `同类别 (${targetCategory}) 已开启本会话放行`,
          });
          if (autoSnap) {
            autoApprovedIds.push(otherId);
            emit('approval_resolved', autoSnap);
          }
        }
      }

      return { approval: snapshot, autoApprovedIds };
    }

    // decision === 'approve'
    const snapshot = settlePendingEntry(id, {
      status: 'approved',
      decision: 'approve',
      reason: reason || '单次批准放行',
    });
    emit('approval_resolved', snapshot);
    return { approval: snapshot, autoApprovedIds: [] };
  }

  /**
   * 入队一条中途插话（支持按 taskId 定向投递，未传 taskId 则向全局任务广播）。
   * @param {{ mode?: 'supplement' | 'interrupt', text: string, taskId?: string | null }} payload
   */
  function addInterjection(payload = {}) {
    const mode = payload?.mode || 'supplement';
    if (!VALID_INTERJECTION_MODES.includes(mode)) {
      throw createHttpError(400, 'INVALID_INTERJECTION_MODE', `无效插话模式 (${mode})，仅允许 supplement | interrupt`);
    }

    const text = typeof payload?.text === 'string' ? payload.text.trim() : '';
    if (!text) {
      throw createHttpError(400, 'EMPTY_INTERJECTION_TEXT', '插话内容不能为空');
    }

    const rawTaskId = typeof payload?.taskId === 'string' ? payload.taskId.trim() : '';
    const taskId = rawTaskId || null;

    pruneExpiredInterjections();

    const ts = now();
    const expiresAtMs = ts + interjectionTtlMs;
    const item = {
      id: `inj_${crypto.randomUUID().slice(0, 12)}`,
      mode,
      text,
      taskId,
      createdAt: new Date(ts).toISOString(),
      createdAtMs: ts,
      expiresAt: new Date(expiresAtMs).toISOString(),
      expiresAtMs,
    };

    pendingInterjections.push(item);
    const pub = toPublicInterjection(item);
    emit('interjection_queued', pub);
    return pub;
  }

  /**
   * 按 ID 撤回未送达插话。
   * @param {string} id
   */
  function withdrawInterjection(id) {
    pruneExpiredInterjections();
    const idx = pendingInterjections.findIndex((item) => item.id === id);
    if (idx === -1) {
      throw createHttpError(404, 'INTERJECTION_NOT_FOUND', `未找到待送达插话: ${id}`);
    }
    const [removed] = pendingInterjections.splice(idx, 1);
    const pub = toPublicInterjection(removed);
    emit('interjection_withdrawn', pub);
    return { withdrawn: true, item: pub };
  }

  /**
   * 消费当前未过期的待送达插话：
   * - 若指定 `taskId`，仅消费 `item.taskId === taskId` 或全局广播（`!item.taskId`）的插话，绝不误抢其他任务的定向插话；
   * - 若未指定 `taskId`，仅消费全局广播（`!item.taskId`）插话。
   * @param {string | null} [taskId=null]
   */
  function consumePendingInterjections(taskId = null) {
    pruneExpiredInterjections();
    if (pendingInterjections.length === 0) {
      return [];
    }

    const targetTaskId = typeof taskId === 'string' && taskId.trim() ? taskId.trim() : null;
    const matched = [];
    const remaining = [];
    for (const item of pendingInterjections) {
      const isMatch = !item.taskId || (targetTaskId !== null && item.taskId === targetTaskId);
      if (isMatch) {
        matched.push(item);
      } else {
        remaining.push(item);
      }
    }

    if (matched.length === 0) {
      return [];
    }

    const deliveredAt = new Date(now()).toISOString();
    const batch = matched.map((item) => ({
      ...toPublicInterjection(item),
      deliveredAt,
    }));

    pendingInterjections = remaining;
    deliveredInterjections = [...deliveredInterjections, ...batch].slice(-MAX_DELIVERED_INTERJECTIONS);

    emit('interjection_consumed', {
      taskId: targetTaskId,
      count: batch.length,
      items: batch,
    });

    return batch;
  }

  /**
   * 推送一条工具调用活动记录供侧边栏实时展示。
   * @param {{
   *   toolName: string,
   *   argsSummary?: object,
   *   durationMs?: number,
   *   status: 'ok' | 'blocked' | 'error',
   *   blocked?: boolean,
   *   blockedReason?: string,
   *   error?: string,
   *   interjectionsDeliveredCount?: number,
   * }} activity
   */
  function recordActivity(activity) {
    const taskId = typeof activity.argsSummary?.taskId === 'string' && activity.argsSummary.taskId.trim()
      ? activity.argsSummary.taskId.trim()
      : null;
    const entry = {
      id: `act_${crypto.randomUUID().slice(0, 12)}`,
      timestamp: new Date(now()).toISOString(),
      toolName: activity.toolName || 'unknown',
      category: classifyTool(activity.toolName) || 'unknown',
      ...(taskId ? { taskId } : {}),
      argsSummary: activity.argsSummary || {},
      durationMs: Number(activity.durationMs) || 0,
      status: activity.status || 'ok',
      blocked: Boolean(activity.blocked),
      ...(activity.blockedReason ? { blockedReason: activity.blockedReason } : {}),
      ...(activity.error ? { error: activity.error } : {}),
      interjectionsDeliveredCount: Number(activity.interjectionsDeliveredCount) || 0,
    };

    recentActivities.unshift(entry);
    if (recentActivities.length > MAX_RECENT_ACTIVITIES) {
      recentActivities.length = MAX_RECENT_ACTIVITIES;
    }

    // 该任务随后成功执行了工具调用，说明用户已完成授权/输入，自动消除等待告警
    if (taskId && entry.status === 'ok') {
      waitingStateAlerts.delete(taskId);
    }

    emit('activity_added', entry);
    return entry;
  }

  /** 广播通用管理事件（例如白名单目录变更） */
  function notifyEvent(type, data) {
    emit(type, data);
  }

  /** 订阅伴侣状态事件 */
  function subscribe(listener) {
    if (typeof listener !== 'function') {
      throw new TypeError('listener 必须为函数');
    }
    subscribers.add(listener);
    return () => {
      subscribers.delete(listener);
    };
  }

  /** 获取伴侣完整只读状态快照（绝不包含任何 Token） */
  function getState() {
    pruneExpiredInterjections();
    pruneExpiredWaitingAlerts();
    return {
      policies: getPolicies(),
      sessionApprovedCategories: Array.from(sessionApprovedCategories),
      pendingApprovals: Array.from(pendingApprovals.values()).map((entry) => toPublicApproval(entry.public)),
      approvalHistory: [...approvalHistory],
      pendingInterjections: pendingInterjections.map(toPublicInterjection),
      deliveredInterjections: [...deliveredInterjections],
      recentActivities: [...recentActivities],
      waitingStateAlerts: Array.from(waitingStateAlerts.values()),
      serverTime: new Date(now()).toISOString(),
    };
  }

  /** 销毁状态机并拒绝全部挂起中的审批请求 */
  function destroy() {
    for (const [id] of Array.from(pendingApprovals.entries())) {
      settlePendingEntry(id, {
        status: 'denied',
        decision: 'deny',
        reason: 'Bridge 服务已关闭',
        error: new SecurityError('Bridge 服务关闭，待审批工具调用已取消', 'BRIDGE_SHUTDOWN'),
      });
    }
    subscribers.clear();
  }

  return {
    getPolicies,
    setPolicies,
    checkAndAwaitApproval,
    resolveApproval,
    addInterjection,
    withdrawInterjection,
    consumePendingInterjections,
    recordActivity,
    notifyEvent,
    reportWaitingState,
    clearWaitingState,
    subscribe,
    getState,
    destroy,
  };
}
