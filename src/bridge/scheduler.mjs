import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HARD_MAX_CONCURRENCY, writeJsonAtomic } from './config.mjs';
import { isPidAlive, sleepAsync, withFileLockSync } from './lock.mjs';
import { assertValidTaskId } from './tools.mjs';

export const DEFAULT_BASE_CONCURRENCY = 5;
export const DEFAULT_DYNAMIC_CONCURRENCY = 9;
export { HARD_MAX_CONCURRENCY };
export const DEFAULT_QUEUE_TIMEOUT_MS = 600_000;
export const DEFAULT_LEASE_TTL_MS = 1_900_000;
export const DEFAULT_RISK_COOLDOWN_MS = 180_000;
export const DEFAULT_HEALTH_WINDOW_MS = 300_000;

/**
 * 计算 `.local` 目录指纹，防止测试沙盒误连宿主正在运行的同端口生产 Bridge。
 * @param {string} localDir
 * @returns {string}
 */
export function computeLocalDirFingerprint(localDir) {
  return crypto.createHash('sha256').update(path.resolve(localDir || ''), 'utf8').digest('hex').slice(0, 16);
}

function clampInt(raw, fallback, min, max) {
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(num)));
}

function createEmptyState() {
  return {
    version: 1,
    activeTasks: [],
    queue: [],
    lastRiskAtMs: 0,
    lastRiskReason: '',
    cooldownUntilMs: 0,
    updatedAtMs: 0,
  };
}

function normalizeState(raw) {
  if (!raw || typeof raw !== 'object') {
    return createEmptyState();
  }
  return {
    version: 1,
    activeTasks: Array.isArray(raw.activeTasks)
      ? raw.activeTasks.filter((t) => t && typeof t.taskId === 'string')
      : [],
    queue: Array.isArray(raw.queue)
      ? raw.queue.filter((q) => q && typeof q.taskId === 'string')
      : [],
    lastRiskAtMs: Number.isFinite(raw.lastRiskAtMs) ? raw.lastRiskAtMs : 0,
    lastRiskReason: typeof raw.lastRiskReason === 'string' ? raw.lastRiskReason : '',
    cooldownUntilMs: Number.isFinite(raw.cooldownUntilMs) ? raw.cooldownUntilMs : 0,
    updatedAtMs: Number.isFinite(raw.updatedAtMs) ? raw.updatedAtMs : 0,
  };
}

/** 纯用户授权待点原因：需释放槽位并提醒人工，但绝不属于 Google 风控/限流冷却范畴 */
export const PERMISSION_WAIT_REASONS = Object.freeze([
  'MCP_TOOL_PERMISSION_REQUIRED',
  'WEB_WAITING_FOR_USER_INPUT',
]);

/**
 * 判断原因是否属于「用户授权待点」而非 Google 风控/CAPTCHA。
 * 此类等待必须释放并发槽位并提醒人工，但绝不能触发并发上限收缩冷却。
 * @param {string | undefined} reason
 * @returns {boolean}
 */
export function isPermissionWaitReason(reason) {
  const reasonStr = String(reason || '').trim();
  return PERMISSION_WAIT_REASONS.includes(reasonStr);
}

/**
 * 判断原因是否属于风控 / CAPTCHA / 限流 / 登录态失效，应触发保守退避与冷却。
 * @param {string | undefined} status
 * @param {string | undefined} reason
 * @returns {boolean}
 */
export function isRiskTrigger(status, reason) {
  const reasonStr = String(reason || '');
  if (reasonStr === 'EGO_BROWSER_MISSING') return false;
  if (isPermissionWaitReason(reasonStr)) return false;
  if (status === 'needs_human_action') return true;
  return /captcha|human_check|rate_limit|429|not_logged_in|unusual_traffic/i.test(reasonStr);
}

/**
 * 纯函数：根据当前调度状态与配置计算有效并发上限（默认 5 / 健康期动态扩至 9 / 风控回落保守上限）。
 * 绝不超过全局硬上限 9。
 * @param {object} state
 * @param {object} config
 * @param {number} [nowMs=Date.now()]
 */
export function computeEffectiveLimit(state, config = {}, nowMs = Date.now()) {
  const baseMax = clampInt(
    config.maxConcurrency,
    DEFAULT_BASE_CONCURRENCY,
    1,
    HARD_MAX_CONCURRENCY,
  );
  const dynamicMax = clampInt(
    config.maxDynamicConcurrency,
    DEFAULT_DYNAMIC_CONCURRENCY,
    baseMax,
    HARD_MAX_CONCURRENCY,
  );
  const conservativeLimit = Math.max(1, Math.min(baseMax, Math.ceil(baseMax / 2)));
  const healthWindowMs = clampInt(
    config.healthWindowMs ?? config.cooldownDurationMs,
    DEFAULT_HEALTH_WINDOW_MS,
    1000,
    3_600_000,
  );

  const cooldownUntilMs = Number(state?.cooldownUntilMs) || 0;
  const lastRiskAtMs = Number(state?.lastRiskAtMs) || 0;

  if (cooldownUntilMs > nowMs) {
    return {
      baseMaxConcurrency: baseMax,
      maxDynamicConcurrency: dynamicMax,
      conservativeLimit,
      effectiveLimit: Math.min(HARD_MAX_CONCURRENCY, conservativeLimit),
      inCooldown: true,
      cautiousRecovery: false,
    };
  }

  if (lastRiskAtMs > 0 && nowMs - lastRiskAtMs < healthWindowMs) {
    return {
      baseMaxConcurrency: baseMax,
      maxDynamicConcurrency: dynamicMax,
      conservativeLimit,
      effectiveLimit: Math.min(HARD_MAX_CONCURRENCY, baseMax),
      inCooldown: false,
      cautiousRecovery: true,
    };
  }

  return {
    baseMaxConcurrency: baseMax,
    maxDynamicConcurrency: dynamicMax,
    conservativeLimit,
    effectiveLimit: Math.min(HARD_MAX_CONCURRENCY, dynamicMax),
    inCooldown: false,
    cautiousRecovery: false,
  };
}

/**
 * 纯函数：清理僵尸活跃槽（超时租约或进程已退出）以及超时/死进程排队项。
 * @param {object} state
 * @param {number} [nowMs=Date.now()]
 * @param {(pid: number) => boolean} [isAliveFn=isPidAlive]
 */
export function pruneSchedulerState(state, nowMs = Date.now(), isAliveFn = isPidAlive, preserveTaskId = null) {
  const normalized = normalizeState(state);
  const prunedActiveIds = [];
  const prunedQueueIds = [];

  const nextActive = [];
  for (const slot of normalized.activeTasks) {
    if (preserveTaskId && slot.taskId === preserveTaskId) {
      nextActive.push(slot);
      continue;
    }
    const expired = Number.isFinite(slot.expiresAtMs) && nowMs >= slot.expiresAtMs;
    const deadPid = Number.isInteger(slot.ownerPid) && slot.ownerPid > 0 && !isAliveFn(slot.ownerPid);
    if (expired || deadPid) {
      prunedActiveIds.push(slot.taskId);
    } else {
      nextActive.push(slot);
    }
  }

  const nextQueue = [];
  for (const entry of normalized.queue) {
    const expired = Number.isFinite(entry.expiresAtMs) && nowMs >= entry.expiresAtMs;
    const deadPid = Number.isInteger(entry.ownerPid) && entry.ownerPid > 0 && !isAliveFn(entry.ownerPid);
    if (expired || deadPid) {
      prunedQueueIds.push(entry.taskId);
    } else {
      nextQueue.push(entry);
    }
  }

  return {
    state: {
      ...normalized,
      activeTasks: nextActive,
      queue: nextQueue,
    },
    prunedActiveIds,
    prunedQueueIds,
  };
}

/**
 * 写入按 taskId 隔离的心跳文件（`.local/tasks/<taskId>.heartbeat.json`）。
 * @param {string} tasksDir
 * @param {string} taskId
 * @param {{ lastActivityMs?: number, toolName?: string }} [info]
 */
export function writeTaskHeartbeat(tasksDir, taskId, info = {}) {
  if (!tasksDir) return null;
  const safeId = assertValidTaskId(taskId);
  const heartbeatPath = path.join(tasksDir, `${safeId}.heartbeat.json`);
  const record = {
    taskId: safeId,
    lastActivityMs: Number.isFinite(info.lastActivityMs) ? info.lastActivityMs : Date.now(),
    ...(info.toolName ? { toolName: String(info.toolName) } : {}),
  };
  writeJsonAtomic(heartbeatPath, record);
  return record;
}

/**
 * 读取指定 taskId 的独立心跳时间戳（毫秒），不存在或损坏时返回 null。
 * @param {string} tasksDir
 * @param {string} taskId
 * @returns {number | null}
 */
export function readTaskHeartbeatMs(tasksDir, taskId) {
  if (!tasksDir) return null;
  const safeId = assertValidTaskId(taskId);
  const heartbeatPath = path.join(tasksDir, `${safeId}.heartbeat.json`);
  try {
    if (!fs.existsSync(heartbeatPath)) return null;
    const raw = fs.readFileSync(heartbeatPath, 'utf8').trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return Number.isFinite(parsed?.lastActivityMs) ? parsed.lastActivityMs : null;
  } catch {
    return null;
  }
}

/**
 * 创建跨进程弹性并发调度器，基于 `.local/scheduler.lock` 与 `.local/scheduler-state.json`
 * 实现多进程共享的 5 -> 9 动态扩容、风控退避冷却、超限 FIFO 排队与僵尸槽自动回收。
 * @param {{
 *   statePath: string,
 *   lockPath: string,
 *   tasksDir?: string,
 *   getConfig?: () => object,
 *   now?: () => number,
 *   isAliveFn?: (pid: number) => boolean,
 * }} options
 */
export function createCrossProcessScheduler(options) {
  const {
    statePath,
    lockPath,
    tasksDir,
    getConfig = () => ({}),
    now = () => Date.now(),
    isAliveFn = isPidAlive,
  } = options;

  function readStateDisk() {
    if (!fs.existsSync(statePath)) {
      return createEmptyState();
    }
    try {
      const raw = fs.readFileSync(statePath, 'utf8').trim();
      return raw ? normalizeState(JSON.parse(raw)) : createEmptyState();
    } catch {
      return createEmptyState();
    }
  }

  function mutateState(mutator, mutateOptions = {}) {
    return withFileLockSync(lockPath, () => {
      const nowMs = now();
      const rawState = readStateDisk();
      const preserveId = mutateOptions?.preserveTaskId || null;
      const { state: prunedState, prunedActiveIds, prunedQueueIds } = pruneSchedulerState(
        rawState,
        nowMs,
        isAliveFn,
        preserveId,
      );
      const changedByPrune = prunedActiveIds.length > 0 || prunedQueueIds.length > 0;
      const cfg = getConfig() || {};
      const result = mutator(prunedState, cfg, nowMs, { prunedActiveIds, prunedQueueIds });
      if (result.persist || changedByPrune) {
        result.nextState.updatedAtMs = nowMs;
        writeJsonAtomic(statePath, result.nextState);
      }
      return result.output;
    });
  }

  function buildStatusPayload(state, cfg, nowMs) {
    const limits = computeEffectiveLimit(state, cfg, nowMs);
    return {
      ...limits,
      cooldownUntilMs: state.cooldownUntilMs || 0,
      lastRiskAtMs: state.lastRiskAtMs || 0,
      lastRiskReason: state.lastRiskReason || '',
      activeCount: state.activeTasks.length,
      queueLength: state.queue.length,
      activeTasks: state.activeTasks.map((t) => ({
        taskId: t.taskId,
        ownerPid: t.ownerPid,
        allowedRoot: t.allowedRoot,
        mode: t.mode,
        status: t.status,
        tabTargetId: t.tabTargetId || null,
        tabLabel: t.tabLabel || null,
        acquiredAtMs: t.acquiredAtMs,
        lastActivityMs: t.lastActivityMs,
        expiresAtMs: t.expiresAtMs,
      })),
      queuedTasks: state.queue.map((q, idx) => ({
        taskId: q.taskId,
        ownerPid: q.ownerPid,
        allowedRoot: q.allowedRoot,
        mode: q.mode,
        position: idx + 1,
        enqueuedAtMs: q.enqueuedAtMs,
        expiresAtMs: q.expiresAtMs,
      })),
    };
  }

  /** 查询全局跨进程调度状态 */
  function getStatus() {
    return mutateState((state, cfg, nowMs) => ({
      persist: false,
      nextState: state,
      output: buildStatusPayload(state, cfg, nowMs),
    }));
  }

  /** 读取未执行自动修剪的原始活跃槽位清单（供 Watchdog 按「先验结果 -> 轨 2 收敛 -> 再释槽」顺序安全回收） */
  function inspectActiveTasksRaw() {
    return withFileLockSync(lockPath, () => {
      const rawState = readStateDisk();
      return rawState.activeTasks.map((t) => ({ ...t }));
    });
  }

  /**
   * 尝试获取并发槽位；若当前已满或 FIFO 队列前方存在等待项，则按 `enqueueOnBusy` 决定自动入队或返回忙碌。
   * @param {{
   *   taskId: string,
   *   ownerPid?: number,
   *   allowedRoot?: string,
   *   mode?: 'read_only' | 'read_write',
   *   leaseTtlMs?: number,
   *   queueTimeoutMs?: number,
   *   enqueueOnBusy?: boolean,
   * }} params
   */
  function tryAcquire(params) {
    const taskId = assertValidTaskId(params?.taskId);
    const ownerPid = Number.isInteger(params?.ownerPid) && params.ownerPid > 0 ? params.ownerPid : process.pid;
    const allowedRoot = typeof params?.allowedRoot === 'string' && params.allowedRoot.trim()
      ? path.resolve(params.allowedRoot.trim())
      : '';
    const mode = params?.mode === 'read_write' ? 'read_write' : 'read_only';
    const enqueueOnBusy = params?.enqueueOnBusy !== false;

    return mutateState((state, cfg, nowMs) => {
      if (state.activeTasks.some((t) => t.taskId === taskId)) {
        return {
          persist: false,
          nextState: state,
          output: {
            acquired: false,
            duplicate: true,
            code: 'CONCURRENCY_LIMIT_REACHED',
            error: `任务 ${taskId} 已占用活跃槽位`,
            status: buildStatusPayload(state, cfg, nowMs),
          },
        };
      }

      const limits = computeEffectiveLimit(state, cfg, nowMs);
      const leaseTtlMs = clampInt(params?.leaseTtlMs ?? cfg.leaseTtlMs, DEFAULT_LEASE_TTL_MS, 1000, 7_200_000);
      const queueTimeoutMs = clampInt(params?.queueTimeoutMs ?? cfg.queueTimeoutMs, DEFAULT_QUEUE_TIMEOUT_MS, 500, 3_600_000);

      const queueIdx = state.queue.findIndex((q) => q.taskId === taskId);
      const isQueueHead = state.queue.length === 0 || queueIdx === 0;

      if (state.activeTasks.length < limits.effectiveLimit && isQueueHead) {
        if (queueIdx === 0) {
          state.queue.shift();
        }
        const slot = {
          taskId,
          ownerPid,
          allowedRoot,
          mode,
          status: 'dispatched',
          tabTargetId: null,
          tabLabel: null,
          acquiredAtMs: nowMs,
          lastActivityMs: nowMs,
          expiresAtMs: nowMs + leaseTtlMs,
        };
        state.activeTasks.push(slot);
        return {
          persist: true,
          nextState: state,
          output: {
            acquired: true,
            queued: false,
            slot,
            status: buildStatusPayload(state, cfg, nowMs),
          },
        };
      }

      if (!enqueueOnBusy) {
        return {
          persist: false,
          nextState: state,
          output: {
            acquired: false,
            queued: queueIdx !== -1,
            position: queueIdx !== -1 ? queueIdx + 1 : state.queue.length + 1,
            status: buildStatusPayload(state, cfg, nowMs),
          },
        };
      }

      let position;
      if (queueIdx !== -1) {
        state.queue[queueIdx].ownerPid = ownerPid;
        state.queue[queueIdx].expiresAtMs = Math.max(state.queue[queueIdx].expiresAtMs, nowMs + queueTimeoutMs);
        position = queueIdx + 1;
      } else {
        state.queue.push({
          taskId,
          ownerPid,
          allowedRoot,
          mode,
          enqueuedAtMs: nowMs,
          expiresAtMs: nowMs + queueTimeoutMs,
        });
        position = state.queue.length;
      }

      return {
        persist: true,
        nextState: state,
        output: {
          acquired: false,
          queued: true,
          position,
          status: buildStatusPayload(state, cfg, nowMs),
        },
      };
    });
  }

  /**
   * 轮询 FIFO 队列：若已轮到队首且存在可用槽位则直接晋升为活跃任务。
   * @param {{ taskId: string, ownerPid?: number, allowedRoot?: string, mode?: 'read_only'|'read_write', leaseTtlMs?: number, queueTimeoutMs?: number }} params
   */
  function pollQueue(params) {
    return tryAcquire({ ...params, enqueueOnBusy: false });
  }

  /** 更新活跃任务的元信息（如 tabTargetId / tabLabel / status / lease） */
  function updateTask(taskId, patch = {}) {
    const safeId = assertValidTaskId(taskId);
    return mutateState((state, cfg, nowMs) => {
      const idx = state.activeTasks.findIndex((t) => t.taskId === safeId);
      if (idx === -1) {
        return { persist: false, nextState: state, output: { updated: false, task: null } };
      }
      const cur = state.activeTasks[idx];
      const leaseTtlMs = clampInt(patch.leaseTtlMs ?? cfg.leaseTtlMs, DEFAULT_LEASE_TTL_MS, 1000, 7_200_000);
      const next = {
        ...cur,
        ...(typeof patch.tabTargetId === 'string' ? { tabTargetId: patch.tabTargetId } : {}),
        ...(typeof patch.tabLabel === 'string' ? { tabLabel: patch.tabLabel } : {}),
        ...(typeof patch.status === 'string' ? { status: patch.status } : {}),
        ...(Number.isFinite(patch.lastActivityMs) ? { lastActivityMs: patch.lastActivityMs } : {}),
        expiresAtMs: Number.isFinite(patch.expiresAtMs) ? patch.expiresAtMs : Math.max(cur.expiresAtMs, nowMs + leaseTtlMs),
      };
      state.activeTasks[idx] = next;
      return {
        persist: true,
        nextState: state,
        output: { updated: true, task: next, status: buildStatusPayload(state, cfg, nowMs) },
      };
    });
  }

  /** 记录指定 taskId 的工具调用心跳（更新状态表租约 + 独立 `.heartbeat.json`） */
  function touchTask(taskId, info = {}) {
    const safeId = assertValidTaskId(taskId);
    const nowMs = now();
    if (tasksDir) {
      try {
        writeTaskHeartbeat(tasksDir, safeId, {
          lastActivityMs: nowMs,
          toolName: info.toolName,
        });
      } catch {
        // 心跳文件落盘异常不阻断工具执行
      }
    }
    return mutateState(
      (state, cfg, lockedNowMs) => {
        const idx = state.activeTasks.findIndex((t) => t.taskId === safeId);
        if (idx === -1) {
          return { persist: false, nextState: state, output: { touched: false, lastActivityMs: nowMs } };
        }
        const leaseTtlMs = clampInt(info.leaseTtlMs ?? cfg.leaseTtlMs, DEFAULT_LEASE_TTL_MS, 1000, 7_200_000);
        const cur = state.activeTasks[idx];
        state.activeTasks[idx] = {
          ...cur,
          ...(Number.isInteger(info.ownerPid) && info.ownerPid > 0 ? { ownerPid: info.ownerPid } : {}),
          lastActivityMs: lockedNowMs,
          expiresAtMs: Math.max(cur.expiresAtMs, lockedNowMs + leaseTtlMs),
        };
        return {
          persist: true,
          nextState: state,
          output: { touched: true, lastActivityMs: lockedNowMs },
        };
      },
      info.renewLease ? { preserveTaskId: safeId } : {},
    );
  }

  /** 触发风控 / CAPTCHA / 限流冷却退避 */
  function reportRisk({ taskId = '', reason = 'RISK_DETECTED', cooldownDurationMs } = {}) {
    return mutateState((state, cfg, nowMs) => {
      const cooldownMs = clampInt(
        cooldownDurationMs ?? cfg.cooldownDurationMs,
        DEFAULT_RISK_COOLDOWN_MS,
        1000,
        3_600_000,
      );
      state.lastRiskAtMs = nowMs;
      state.lastRiskReason = String(reason || 'RISK_DETECTED');
      state.cooldownUntilMs = Math.max(state.cooldownUntilMs || 0, nowMs + cooldownMs);
      return {
        persist: true,
        nextState: state,
        output: {
          recorded: true,
          taskId: taskId || null,
          status: buildStatusPayload(state, cfg, nowMs),
        },
      };
    });
  }

  /** 释放槽位或安全出队；若终态为风控/人工接管自动记入退避冷却 */
  function release(taskId, { status, reason } = {}) {
    const safeId = assertValidTaskId(taskId);
    return mutateState((state, cfg, nowMs) => {
      const beforeActive = state.activeTasks.length;
      const beforeQueue = state.queue.length;
      state.activeTasks = state.activeTasks.filter((t) => t.taskId !== safeId);
      state.queue = state.queue.filter((q) => q.taskId !== safeId);

      let riskTriggered = false;
      if (isRiskTrigger(status, reason)) {
        const cooldownMs = clampInt(cfg.cooldownDurationMs, DEFAULT_RISK_COOLDOWN_MS, 1000, 3_600_000);
        state.lastRiskAtMs = nowMs;
        state.lastRiskReason = String(reason || status || 'RISK_DETECTED');
        state.cooldownUntilMs = Math.max(state.cooldownUntilMs || 0, nowMs + cooldownMs);
        riskTriggered = true;
      }

      const changed = beforeActive !== state.activeTasks.length || beforeQueue !== state.queue.length || riskTriggered;
      return {
        persist: changed,
        nextState: state,
        output: {
          released: beforeActive !== state.activeTasks.length || beforeQueue !== state.queue.length,
          riskTriggered,
          status: buildStatusPayload(state, cfg, nowMs),
        },
      };
    });
  }

  /** 查询单个 taskId 的调度上下文与独立最新心跳 */
  function getTask(taskId) {
    const safeId = assertValidTaskId(taskId);
    const heartbeatMs = readTaskHeartbeatMs(tasksDir, safeId);
    return mutateState((state) => {
      const active = state.activeTasks.find((t) => t.taskId === safeId) || null;
      const queued = state.queue.find((q) => q.taskId === safeId) || null;
      if (!active && !queued && heartbeatMs === null) {
        return { persist: false, nextState: state, output: null };
      }
      const bestActivityMs = Math.max(
        Number.isFinite(active?.lastActivityMs) ? active.lastActivityMs : 0,
        Number.isFinite(heartbeatMs) ? heartbeatMs : 0,
      ) || null;
      return {
        persist: false,
        nextState: state,
        output: {
          ...(active || queued || { taskId: safeId }),
          queued: Boolean(queued && !active),
          lastActivityMs: bestActivityMs,
        },
      };
    });
  }

  /** 获取除指定 taskId 外所有活跃任务持有的 Ego tabTargetId 列表 */
  function listActiveTabTargetIds(excludeTaskId = '') {
    return mutateState((state) => {
      const ids = state.activeTasks
        .filter((t) => t.taskId !== excludeTaskId && typeof t.tabTargetId === 'string' && t.tabTargetId.trim())
        .map((t) => t.tabTargetId.trim());
      return { persist: false, nextState: state, output: Array.from(new Set(ids)) };
    });
  }

  /**
   * 申请槽位；若队列已满则自动在跨进程 FIFO 队列中排队等待直到获批或超时。
   * @param {{
   *   taskId: string,
   *   ownerPid?: number,
   *   allowedRoot?: string,
   *   mode?: 'read_only' | 'read_write',
   *   leaseTtlMs?: number,
   *   queueTimeoutMs?: number,
   *   pollIntervalMs?: number,
   * }} params
   */
  async function waitAndAcquire(params) {
    const first = tryAcquire({ ...params, enqueueOnBusy: true });
    if (first.acquired || first.duplicate) {
      return first;
    }

    const cfg = getConfig() || {};
    const queueTimeoutMs = clampInt(params?.queueTimeoutMs ?? cfg.queueTimeoutMs, DEFAULT_QUEUE_TIMEOUT_MS, 200, 3_600_000);
    const pollIntervalMs = clampInt(params?.pollIntervalMs, 150, 20, 2000);
    const deadline = now() + queueTimeoutMs;

    while (now() < deadline) {
      await sleepAsync(pollIntervalMs);
      const polled = pollQueue(params);
      if (polled.acquired) {
        return { ...polled, waitedInQueue: true };
      }
    }

    release(params.taskId, { status: 'failed', reason: 'queue_timeout' });
    return {
      acquired: false,
      timedOut: true,
      code: 'QUEUE_TIMEOUT',
      error: `排队等待空闲槽位超时 (${queueTimeoutMs}ms)`,
      status: getStatus(),
    };
  }

  return {
    getStatus,
    inspectActiveTasksRaw,
    tryAcquire,
    pollQueue,
    updateTask,
    touchTask,
    reportRisk,
    release,
    getTask,
    listActiveTabTargetIds,
    waitAndAcquire,
  };
}

/**
 * 创建优先直连本地 Bridge `/api/scheduler/*`、离线时自动回退本地跨进程文件锁调度器的统一客户端。
 * 仅当远端 `/health` 报告的 `localDirFingerprint` 与当前工作沙盒一致时才走 HTTP，避免测试误连宿主 Bridge。
 * @param {{
 *   getConfig: () => object,
 *   paths: { localDir: string, tasksDir: string, schedulerStatePath: string, schedulerLockPath: string },
 *   localScheduler?: ReturnType<typeof createCrossProcessScheduler>,
 *   useBridgeHttp?: boolean,
 * }} options
 */
export function createSchedulerClient(options) {
  const { getConfig, paths, useBridgeHttp = true } = options;
  const localFingerprint = computeLocalDirFingerprint(paths.localDir);
  const localScheduler = options.localScheduler || createCrossProcessScheduler({
    statePath: paths.schedulerStatePath,
    lockPath: paths.schedulerLockPath,
    tasksDir: paths.tasksDir,
    getConfig,
  });

  async function requestBridge(method, urlPath, body) {
    if (!useBridgeHttp) return null;
    const cfg = getConfig() || {};
    const rawHost = String(cfg.host || '127.0.0.1').trim();
    const host = rawHost === '0.0.0.0' || rawHost === '::' ? '127.0.0.1' : rawHost;
    const port = Number(cfg.port);
    if (!Number.isInteger(port) || port <= 0) return null;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    try {
      const healthRes = await fetch(`http://${host}:${port}/health`, { signal: controller.signal });
      if (!healthRes.ok) return null;
      const health = await healthRes.json();
      if (health?.localDirFingerprint !== localFingerprint) {
        return null;
      }

      const res = await fetch(`http://${host}:${port}${urlPath}`, {
        method,
        headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    localFingerprint,
    localScheduler,

    async getStatus() {
      const remote = await requestBridge('GET', '/api/scheduler/status');
      return remote || localScheduler.getStatus();
    },

    async tryAcquire(params) {
      const remote = await requestBridge('POST', '/api/scheduler/acquire', params);
      return remote || localScheduler.tryAcquire(params);
    },

    async pollQueue(params) {
      const remote = await requestBridge('POST', '/api/scheduler/poll', params);
      return remote || localScheduler.pollQueue(params);
    },

    async waitAndAcquire(params) {
      const first = await this.tryAcquire({ ...params, enqueueOnBusy: true });
      if (first.acquired || first.duplicate) {
        return first;
      }

      const cfg = getConfig() || {};
      const queueTimeoutMs = clampInt(params?.queueTimeoutMs ?? cfg.queueTimeoutMs, DEFAULT_QUEUE_TIMEOUT_MS, 200, 3_600_000);
      const pollIntervalMs = clampInt(params?.pollIntervalMs, 150, 20, 2000);
      const deadline = Date.now() + queueTimeoutMs;

      while (Date.now() < deadline) {
        await sleepAsync(pollIntervalMs);
        const polled = await this.pollQueue(params);
        if (polled.acquired) {
          return { ...polled, waitedInQueue: true };
        }
      }

      await this.release(params.taskId, { status: 'failed', reason: 'queue_timeout' });
      return {
        acquired: false,
        timedOut: true,
        code: 'QUEUE_TIMEOUT',
        error: `排队等待空闲槽位超时 (${queueTimeoutMs}ms)`,
        status: await this.getStatus(),
      };
    },

    async updateTask(taskId, patch) {
      const remote = await requestBridge('POST', '/api/scheduler/update', { taskId, ...patch });
      return remote || localScheduler.updateTask(taskId, patch);
    },

    async touchTask(taskId, info) {
      const remote = await requestBridge('POST', '/api/scheduler/heartbeat', { taskId, ...info });
      return remote || localScheduler.touchTask(taskId, info);
    },

    async reportRisk(payload) {
      const remote = await requestBridge('POST', '/api/scheduler/risk', payload);
      return remote || localScheduler.reportRisk(payload);
    },

    /** 向 Bridge Companion 上报「等待人工授权」告警（Bridge 离线时静默忽略） */
    async reportWaitingState(payload) {
      return await requestBridge('POST', '/api/companion/waiting', payload);
    },

    /** 读取 Bridge Companion 只读状态（含 waitingStateAlerts），Bridge 离线时返回 null */
    async getCompanionState() {
      return await requestBridge('GET', '/api/companion/state');
    },

    /** 清除指定 taskId 的等待人工告警 */
    async clearWaitingState(taskId) {
      return await requestBridge('DELETE', `/api/companion/waiting/${encodeURIComponent(taskId)}`);
    },

    async release(taskId, info) {
      const remote = await requestBridge('POST', '/api/scheduler/release', { taskId, ...info });
      return remote || localScheduler.release(taskId, info);
    },

    async getTask(taskId) {
      const remote = await requestBridge('GET', `/api/scheduler/task/${encodeURIComponent(taskId)}`);
      if (remote && remote.task !== undefined) return remote.task;
      return localScheduler.getTask(taskId);
    },

    async getTaskLastActivityMs(taskId) {
      const task = await this.getTask(taskId);
      if (task && Number.isFinite(task.lastActivityMs)) {
        return task.lastActivityMs;
      }
      return readTaskHeartbeatMs(paths.tasksDir, taskId);
    },

    async listActiveTabTargetIds(excludeTaskId = '') {
      const status = await this.getStatus();
      const list = Array.isArray(status?.activeTasks) ? status.activeTasks : [];
      return Array.from(
        new Set(
          list
            .filter((t) => t.taskId !== excludeTaskId && typeof t.tabTargetId === 'string' && t.tabTargetId.trim())
            .map((t) => t.tabTargetId.trim()),
        ),
      );
    },
  };
}
