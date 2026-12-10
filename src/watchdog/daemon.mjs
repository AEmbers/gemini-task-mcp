#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadOrInitConfig, writeJsonAtomic } from '../bridge/config.mjs';
import { clearProcessInfoCache, launchDetachedProcess, verifyProcessIdentity } from '../bridge/detached-launch.mjs';
import { isPidAlive, sleepSync, withFileLockSync } from '../bridge/lock.mjs';
import { computeLocalDirFingerprint, createCrossProcessScheduler, readTaskHeartbeatMs } from '../bridge/scheduler.mjs';
import { appendSanitizedLog, redactSecrets } from '../bridge/security.mjs';
import {
  createTunnelHealthTracker,
  getTunnelStatus,
  probeTunnelHealth,
  restartTunnel,
  validateTunnelUrl,
} from '../bridge/tunnel.mjs';
import {
  classifyGeminiTabWaitingState,
  computeResponseHash,
  HUMAN_ACTION_GUIDANCE,
  probeGeminiTabWaitingState,
  WAITING_STATE_REASONS,
} from '../dispatcher/ego-driver.mjs';
import {
  appendTaskEvent,
  buildTaskHandoff,
  collectGitBaseline,
  computeIncrementalGitDiff,
  readTaskAuditSummary,
  saveTaskHandoff,
} from '../dispatcher/events.mjs';
import {
  ALL_TERMINAL_STATES,
  isRecoverableFailedRecord,
  mutateTaskMetaAtomic,
  readTaskBundle,
  TASK_STATES,
  TERMINAL_STATES,
  transitionTaskState,
} from '../dispatcher/protocol.mjs';
import { createNotificationDispatcher } from './notify.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_PROJECT_ROOT = path.resolve(__dirname, '../..');
const BRIDGE_ENTRY = path.join(DEFAULT_PROJECT_ROOT, 'src', 'bridge', 'server.mjs');
const WATCHDOG_ENTRY = __filename;

export const WATCHDOG_VERSION = '0.2.0';
export const DEFAULT_LOCAL_PROBE_INTERVAL_MS = 5000;
export const DEFAULT_REMOTE_PROBE_INTERVAL_MS = 15_000;
export const DEFAULT_TASK_SCAN_INTERVAL_MS = 3000;
export const DEFAULT_WATCHDOG_STALE_MS = 30_000;
export const DEFAULT_WATCHDOG_STARTUP_GRACE_MS = 15_000;
export const DEFAULT_STALE_PROBE_DELAY_MS = 45_000;
export const DEFAULT_STALE_PROBE_INTERVAL_MS = 30_000;
export const DEFAULT_DOM_CONVERGENCE_GRACE_MS = 15_000;
export const DEFAULT_ZOMBIE_GRACE_MS = 90_000;
export const BRIDGE_RESTART_BACKOFF_MS = Object.freeze([1000, 2000, 5000, 15_000]);

function safeStderrWrite(text) {
  try {
    process.stderr.write(text);
  } catch {
    // 忽略无 stdio 句柄场景下的写入异常
  }
}

function appendWatchdogFileLog(paths, level, message, knownSecrets = [], nowMs = Date.now()) {
  const logPath = paths?.watchdogLogPath || (paths?.localDir ? path.join(paths.localDir, 'watchdog.log') : '');
  if (!logPath) return;
  try {
    appendSanitizedLog(logPath, {
      level,
      message,
      knownSecrets,
      nowMs,
    });
  } catch {
    // 忽略日志写入异常
  }
}

function readJsonSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/**
 * 判断 Watchdog 守护进程是否正在存活。
 * 结合 `watchdog.pid` / `watchdog.lock`、`.local/watchdog-state.json` 心跳新鲜度与进程命令行特征，
 * 防止 Windows PID 复用误判无关进程存活。
 *
 * @param {{ localDir?: string, watchdogPidPath?: string, watchdogLockPath?: string, watchdogStatePath?: string }} paths
 * @param {(pid: number) => boolean} [isAliveFn=isPidAlive]
 * @param {{
 *   nowMs?: number,
 *   staleMs?: number,
 *   startupGraceMs?: number,
 *   bypassCache?: boolean,
 *   verifyProcessFn?: (pid: number, matcher?: object) => { alive: boolean, matched: boolean | null, processInfo?: object | null },
 * }} [options]
 * @returns {{ alive: boolean, pid: number | null, pidInfo: object | null, state?: object | null, reason?: string }}
 */
export function isWatchdogAlive(paths, isAliveFn = isPidAlive, options = {}) {
  const pidInfo = readJsonSafe(paths?.watchdogPidPath);
  const lockInfo = readJsonSafe(paths?.watchdogLockPath);
  const state = readJsonSafe(paths?.watchdogStatePath);
  const expectedFingerprint = paths?.localDir ? computeLocalDirFingerprint(paths.localDir) : '';

  const candidates = [
    { pid: Number(pidInfo?.pid), info: pidInfo },
    { pid: Number(lockInfo?.pid), info: lockInfo },
  ];
  const candidate = candidates.find((c) => Number.isInteger(c.pid) && c.pid > 0 && isAliveFn(c.pid));
  if (!candidate) {
    return { alive: false, pid: null, pidInfo: null, state, reason: 'pid_dead_or_missing' };
  }

  const pid = candidate.pid;
  const info = candidate.info;
  if (
    expectedFingerprint
    && info?.localDirFingerprint
    && info.localDirFingerprint !== expectedFingerprint
  ) {
    return { alive: false, pid: null, pidInfo: null, state, reason: 'fingerprint_mismatch' };
  }

  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const staleMs = Number.isFinite(options.staleMs) && options.staleMs > 0
    ? options.staleMs
    : DEFAULT_WATCHDOG_STALE_MS;
  const startupGraceMs = Number.isFinite(options.startupGraceMs) && options.startupGraceMs >= 0
    ? options.startupGraceMs
    : DEFAULT_WATCHDOG_STARTUP_GRACE_MS;

  const stateMatches = Boolean(
    state
    && Number(state.pid) === pid
    && (!expectedFingerprint || !state.localDirFingerprint || state.localDirFingerprint === expectedFingerprint)
    && Number.isFinite(state.updatedAtMs),
  );
  const stateAgeMs = stateMatches ? Math.max(0, nowMs - state.updatedAtMs) : Number.POSITIVE_INFINITY;
  if (stateMatches && stateAgeMs <= staleMs) {
    return { alive: true, pid, pidInfo: info, state, reason: 'state_fresh' };
  }

  const useCustomAliveOnly = isAliveFn !== isPidAlive && typeof options.verifyProcessFn !== 'function';
  const identity = useCustomAliveOnly
    ? { alive: true, matched: true, source: 'custom_is_alive' }
    : verifyProcessIdentity(
        pid,
        { commandLinePattern: /daemon\.mjs/i },
        {
          isAliveFn,
          verifyProcessFn: options.verifyProcessFn,
          bypassCache: options.bypassCache,
        },
      );

  if (!identity.alive || identity.matched === false) {
    return { alive: false, pid: null, pidInfo: null, state, reason: 'pid_reused_or_mismatch' };
  }

  if (stateMatches && stateAgeMs > staleMs && identity.matched !== true) {
    return { alive: false, pid: null, pidInfo: null, state, reason: 'state_stale' };
  }

  const startedAtMs = Date.parse(pidInfo?.startedAt || '') || Number(lockInfo?.acquiredAtMs) || 0;
  const withinStartupGrace = startedAtMs > 0 && nowMs - startedAtMs <= startupGraceMs;
  if (withinStartupGrace || identity.matched === true) {
    return { alive: true, pid, pidInfo: info, state, reason: withinStartupGrace ? 'startup_grace' : 'process_verified' };
  }

  return { alive: false, pid: null, pidInfo: null, state, reason: 'state_missing_and_unverified' };
}

/**
 * 读取 Watchdog 状态与最近一次基础设施巡检快照。
 * @param {{ localDir?: string, watchdogPidPath?: string, watchdogLockPath?: string, watchdogStatePath?: string }} paths
 */
export function getWatchdogStatus(paths) {
  const life = isWatchdogAlive(paths);
  const state = life.state ?? readJsonSafe(paths?.watchdogStatePath);
  return {
    alive: life.alive,
    pid: life.pid,
    startedAt: life.pidInfo?.startedAt || null,
    launchMethod: life.pidInfo?.launchMethod || state?.launchMethod || null,
    reason: life.reason || null,
    state: state || null,
  };
}

/**
 * 停止正在运行的 Watchdog 守护进程并清理 PID/Lock 文件。
 * @param {{ localDir?: string, watchdogPidPath?: string, watchdogLockPath?: string, watchdogStatePath?: string }} paths
 */
export function stopWatchdog(paths) {
  const life = isWatchdogAlive(paths, isPidAlive, { bypassCache: true });
  if (life.alive && life.pid && life.pid !== process.pid) {
    const identity = verifyProcessIdentity(life.pid, { commandLinePattern: /daemon\.mjs/i }, { bypassCache: true });
    if (identity.matched !== false) {
      try {
        process.kill(life.pid, 'SIGTERM');
      } catch {
        // 忽略终止异常
      }
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && isPidAlive(life.pid)) {
        sleepSync(50);
      }
      if (isPidAlive(life.pid)) {
        try {
          process.kill(life.pid, 'SIGKILL');
        } catch {
          // 忽略强杀异常
        }
      }
      clearProcessInfoCache(life.pid);
    }
  }
  for (const fp of [paths?.watchdogPidPath, paths?.watchdogLockPath]) {
    if (fp) {
      try {
        fs.rmSync(fp, { force: true });
      } catch {
        // 忽略清理异常
      }
    }
  }
  return { stopped: true, previousPid: life.pid };
}

/**
 * 按需脱离 Job Object 懒启动独立单实例 Watchdog 守护进程。
 * @param {ReturnType<import('../bridge/config.mjs').resolveLocalPaths>} paths
 * @param {{ projectRoot?: string, configPath?: string, waitReadyMs?: number }} [options]
 */
export function ensureWatchdogRunning(paths, options = {}) {
  if (!paths?.localDir || process.env.GEMINI_ULTRA_DISABLE_WATCHDOG === '1') {
    return { started: false, alreadyRunning: false, disabled: true };
  }
  const initial = isWatchdogAlive(paths);
  if (initial.alive) {
    return { started: false, alreadyRunning: true, pid: initial.pid };
  }

  return withFileLockSync(
    paths.watchdogStartLockPath || path.join(paths.localDir, 'watchdog-start.lock'),
    () => {
      const recheck = isWatchdogAlive(paths);
      if (recheck.alive) {
        return { started: false, alreadyRunning: true, pid: recheck.pid };
      }

      fs.mkdirSync(paths.localDir, { recursive: true });
      const logPath = paths.watchdogLogPath || path.join(paths.localDir, 'watchdog.log');
      const launched = launchDetachedProcess({
        command: process.execPath,
        args: [WATCHDOG_ENTRY],
        cwd: options.projectRoot || paths.projectRoot || DEFAULT_PROJECT_ROOT,
        logPath,
        env: {
          ...process.env,
          GEMINI_ULTRA_LOCAL_DIR: paths.localDir,
          GEMINI_ULTRA_CONFIG_PATH: paths.configPath,
        },
      });

      const waitReadyMs = Number.isFinite(options.waitReadyMs) ? options.waitReadyMs : 1200;
      const deadline = Date.now() + waitReadyMs;
      while (Date.now() < deadline) {
        const life = isWatchdogAlive(paths);
        if (life.alive) {
          return {
            started: true,
            alreadyRunning: false,
            pid: life.pid,
            launchMethod: launched.launchMethod,
          };
        }
        sleepSync(50);
      }
      return {
        started: true,
        alreadyRunning: false,
        pid: launched.pid,
        launchMethod: launched.launchMethod,
      };
    },
    { timeoutMs: 10_000, staleMs: 10_000 },
  );
}

/**
 * 构建 Watchdog 核心调度、三轨结果收敛与基础设施自愈服务（支持依赖注入与纯逻辑属性测试）。
 */
export function createWatchdogService(deps) {
  const {
    projectRoot = DEFAULT_PROJECT_ROOT,
    configPath,
    paths,
    getConfig = () => loadOrInitConfig({ projectRoot, configPath }).config,
    scheduler,
    now = Date.now,
    isAliveFn = isPidAlive,
    probeLocalBridgeFn,
    probeTunnelHealthFn = probeTunnelHealth,
    restartBridgeFn,
    restartTunnelFn = restartTunnel,
    probeTabFn,
    collectGitDiffFn = computeIncrementalGitDiff,
    sendOrcaFn,
    notifyBatchMs = 3000,
    staleProbeDelayMs = DEFAULT_STALE_PROBE_DELAY_MS,
    staleProbeIntervalMs = DEFAULT_STALE_PROBE_INTERVAL_MS,
    domConvergenceGraceMs = DEFAULT_DOM_CONVERGENCE_GRACE_MS,
    zombieGraceMs = DEFAULT_ZOMBIE_GRACE_MS,
    hardMaxTimeoutMs = 1_800_000,
    logFn,
  } = deps;

  const localFingerprint = computeLocalDirFingerprint(paths.localDir);
  const tunnelTracker = createTunnelHealthTracker();
  const notifyDispatcher = createNotificationDispatcher({
    paths,
    getConfig,
    sendOrcaFn,
    batchWindowMs: notifyBatchMs,
    now,
  });

  /** @type {Map<string, { firstFinishedAtMs: number, lastHash: string, lastSampleAtMs: number }>} */
  const domStabilityMap = new Map();
  /** @type {Map<string, number>} */
  const lastProbeAtMap = new Map();
  /** @type {Set<string>} */
  const trackedInFlightIds = new Set();

  let consecutiveLocalFailures = 0;
  let bridgeBackoffIdx = 0;
  let nextBridgeRestartAtMs = 0;
  /** @type {number[]} */
  let bridgeCrashTimestamps = [];
  let bridgeDegraded = false;
  let lastRemoteProbeAtMs = 0;
  let lastLocalOk = null;
  let bridgeRestartedSinceDown = false;
  let initialInfraLogged = false;
  const launchMethod = process.env.GEMINI_ULTRA_LAUNCH_METHOD || 'direct';

  function writeLog(level, message) {
    const cfg = getConfig() || {};
    const knownSecrets = cfg.token ? [cfg.token] : [];
    const safeMsg = redactSecrets(message, knownSecrets);
    if (typeof logFn === 'function') {
      logFn(level, safeMsg);
      return;
    }
    appendWatchdogFileLog(paths, level, safeMsg, knownSecrets, now());
  }

  function persistWatchdogState(extra = {}) {
    if (!paths?.watchdogStatePath) return;
    try {
      const cfg = getConfig() || {};
      const tStatus = getTunnelStatus({ config: cfg, paths });
      const tTrackerState = tunnelTracker.getState();
      writeJsonAtomic(paths.watchdogStatePath, {
        pid: process.pid,
        ppid: process.ppid,
        version: WATCHDOG_VERSION,
        launchMethod,
        localDirFingerprint: localFingerprint,
        bridgeDegraded,
        consecutiveLocalFailures,
        tunnelDegraded: tTrackerState.degraded,
        tunnelDegradedAtMs: tTrackerState.degradedAtMs,
        tunnelRecentFailures: tTrackerState.recentFailureCount,
        tunnelTotalRestarts: tTrackerState.totalRestarts,
        tunnelMode: tStatus.mode,
        tunnelPid: tStatus.pid,
        tunnelPidAlive: tStatus.pidAlive,
        updatedAtMs: now(),
        updatedAt: new Date(now()).toISOString(),
        ...extra,
      });
    } catch {
      // 忽略状态落盘异常
    }
  }

  function defaultProbeLocalBridge(cfg) {
    if (typeof probeLocalBridgeFn === 'function') {
      return probeLocalBridgeFn(cfg);
    }
    const rawHost = String(cfg.host || '127.0.0.1').trim();
    const host = rawHost === '0.0.0.0' || rawHost === '::' ? '127.0.0.1' : rawHost;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    return fetch(`http://${host}:${cfg.port}/health`, { signal: controller.signal })
      .then(async (res) => {
        const data = await res.json().catch(() => null);
        return {
          ok: res.ok && Boolean(data?.ok) && data?.localDirFingerprint === localFingerprint,
          status: res.status,
          data,
        };
      })
      .catch((err) => ({ ok: false, error: err.message }))
      .finally(() => clearTimeout(timer));
  }

  function defaultRestartBridge() {
    if (typeof restartBridgeFn === 'function') {
      return restartBridgeFn();
    }
    return withFileLockSync(
      paths.bridgeStartLockPath,
      () => {
        if (fs.existsSync(paths.bridgeStopIntentPath)) {
          return { restarted: false, reason: 'stop_requested' };
        }
        fs.mkdirSync(paths.localDir, { recursive: true });
        const launched = launchDetachedProcess({
          command: process.execPath,
          args: [BRIDGE_ENTRY],
          cwd: projectRoot,
          logPath: paths.bridgeLogPath,
          env: {
            ...process.env,
            GEMINI_ULTRA_LOCAL_DIR: paths.localDir,
            GEMINI_ULTRA_CONFIG_PATH: paths.configPath,
          },
        });
        return { restarted: true, pid: launched.pid, launchMethod: launched.launchMethod };
      },
      { timeoutMs: 10_000, staleMs: 10_000 },
    );
  }

  function defaultProbeTab(taskMeta, activeTabIds) {
    if (typeof probeTabFn === 'function') {
      return probeTabFn(taskMeta, activeTabIds);
    }
    if (!taskMeta?.tabTargetId) {
      return Promise.resolve({ ok: false, waiting: false, reason: 'TAB_TARGET_ID_MISSING' });
    }
    return probeGeminiTabWaitingState({
      taskId: taskMeta.taskId,
      tabTargetId: taskMeta.tabTargetId,
      egoScriptsDir: paths.egoScriptsDir,
      egoDeliveryLockPath: paths.egoDeliveryLockPath,
      activeTabTargetIds: activeTabIds,
    });
  }

  function writeHandoffAndEvent({ meta, result, prevStatus, reason, gitDiff }) {
    const cfg = getConfig() || {};
    const knownSecrets = cfg.token ? [cfg.token] : [];
    const auditSummary = readTaskAuditSummary(paths.auditLogPath, meta.taskId);
    const schedTask = scheduler?.getTask ? scheduler.getTask(meta.taskId) : null;
    const effectiveGitDiff = gitDiff || (
      meta.allowedRoot && (result?.modifiedFiles === undefined)
        ? collectGitDiffFn(meta.allowedRoot, meta.baselineGit)
        : null
    );
    const handoff = buildTaskHandoff({
      taskId: meta.taskId,
      meta,
      result,
      schedulerTask: schedTask,
      auditSummary,
      gitDiff: effectiveGitDiff,
      knownSecrets,
    });
    saveTaskHandoff(paths.tasksDir, handoff);

    const evt = appendTaskEvent(
      paths,
      {
        taskId: meta.taskId,
        groupId: meta.groupId || null,
        prevStatus: prevStatus ?? null,
        status: meta.status,
        reason,
        recoverySource: handoff.recoverySource,
        summaryPreview: handoff.summary,
        ts: new Date(now()).toISOString(),
      },
      knownSecrets,
    );
    return { handoff, event: evt };
  }

  function settleFromDiskResult(taskId, optionsSettle = {}) {
    const bundle = readTaskBundle(paths.tasksDir, taskId);
    if (!bundle.result || !bundle.meta) return null;
    if (bundle.meta.status === TASK_STATES.CANCELLED || bundle.meta.cancelled) return null;

    const resultStatus = TERMINAL_STATES.has(bundle.result.status)
      ? bundle.result.status
      : TASK_STATES.COMPLETED;

    const prevStatus = bundle.meta.status;
    let updatedMeta = bundle.meta;

    const canLateRecover = resultStatus === TASK_STATES.COMPLETED && isRecoverableFailedRecord(bundle.meta);
    if (!TERMINAL_STATES.has(bundle.meta.status) || canLateRecover) {
      const reason = optionsSettle.reason
        || (canLateRecover ? 'late_bridge_reported' : (bundle.result.recoverySource === 'dom_plus_git' ? 'dom_plus_git' : 'bridge_reported'));
      updatedMeta = mutateTaskMetaAtomic(paths.tasksDir, taskId, (cur) => {
        if (!cur) return null;
        if (cur.status === TASK_STATES.CANCELLED || cur.cancelled) return null;
        if (cur.status === resultStatus && cur.recoverySource === bundle.result.recoverySource) return null;
        const allowLate = resultStatus === TASK_STATES.COMPLETED && isRecoverableFailedRecord(cur);
        if (TERMINAL_STATES.has(cur.status) && !allowLate) return null;
        const next = transitionTaskState(cur, resultStatus, reason, { allowLateRecovery: allowLate });
        next.recoverySource = bundle.result.recoverySource || (allowLate ? 'late_bridge_tool' : 'bridge_tool');
        next.verifiedByTool = typeof bundle.result.verifiedByTool === 'boolean' ? bundle.result.verifiedByTool : true;
        return next;
      }) || bundle.meta;
    }

    const reason = updatedMeta.lastReason || optionsSettle.reason || 'bridge_reported';
    const { handoff } = writeHandoffAndEvent({
      meta: updatedMeta,
      result: bundle.result,
      prevStatus,
      reason,
    });

    if (scheduler?.release) {
      scheduler.release(taskId, { status: updatedMeta.status, reason });
    }
    domStabilityMap.delete(taskId);
    trackedInFlightIds.delete(taskId);

    notifyDispatcher.enqueue({
      taskId,
      status: updatedMeta.status,
      reason,
      handoff,
      notifyTarget: updatedMeta.notifyTarget || null,
    });

    return { meta: updatedMeta, result: bundle.result, handoff };
  }

  function convergeTrack2DomPlusGit(meta, probeResult) {
    const taskId = meta.taskId;
    const prevStatus = meta.status;
    const cfg = getConfig() || {};
    const knownSecrets = cfg.token ? [cfg.token] : [];
    const diff = collectGitDiffFn(meta.allowedRoot, meta.baselineGit);
    const snapshot = probeResult.snapshot || {};
    const rawWebText = String(snapshot.lastResponseText || snapshot.mainText || snapshot.bodyText || '').trim();
    const safeWebText = redactSecrets(rawWebText.slice(-24000), knownSecrets);
    const excerpt = safeWebText.slice(-300).replace(/\s+/g, ' ').trim();

    const resultRecord = {
      taskId,
      status: TASK_STATES.COMPLETED,
      recoverySource: 'dom_plus_git',
      verifiedByTool: false,
      verificationRequired: true,
      summary: `⚠️ [自动兜底回收：网页端已生成完整回答但未调用 report_task_result，verifiedByTool=false，请主控务必二次核对 git diff 与本地测试] ${excerpt || '已从主对话区提取回答正文。'}`,
      webResponseText: safeWebText,
      modifiedFiles: diff.modifiedFiles,
      newFiles: diff.newFiles,
      baselineDirtyFiles: diff.baselineDirtyFiles,
      gitDiffStat: diff.gitDiffStat,
      notes: '本结果由 Watchdog 通过 DOM 正文+Git 基线对比自动收敛，请主控务必二次核对 git diff 与本地测试。',
      reportedAt: new Date(now()).toISOString(),
    };

    const resultPath = path.join(paths.tasksDir, `${taskId}.json`);
    writeJsonAtomic(resultPath, resultRecord);

    const updatedMeta = mutateTaskMetaAtomic(paths.tasksDir, taskId, (cur) => {
      if (!cur) return null;
      if (cur.status === TASK_STATES.CANCELLED || cur.cancelled) return null;
      const allowLate = isRecoverableFailedRecord(cur);
      if (TERMINAL_STATES.has(cur.status) && !allowLate) return null;
      const next = transitionTaskState(cur, TASK_STATES.COMPLETED, 'dom_plus_git', { allowLateRecovery: allowLate });
      next.recoverySource = 'dom_plus_git';
      next.verifiedByTool = false;
      next.verificationRequired = true;
      return next;
    }) || meta;

    const { handoff } = writeHandoffAndEvent({
      meta: updatedMeta,
      result: resultRecord,
      prevStatus,
      reason: 'dom_plus_git',
      gitDiff: diff,
    });

    if (scheduler?.release) {
      scheduler.release(taskId, { status: TASK_STATES.COMPLETED, reason: 'dom_plus_git' });
    }
    domStabilityMap.delete(taskId);
    trackedInFlightIds.delete(taskId);

    notifyDispatcher.enqueue({
      taskId,
      status: TASK_STATES.COMPLETED,
      reason: 'dom_plus_git',
      handoff,
      notifyTarget: updatedMeta.notifyTarget || null,
    });

    writeLog('INFO', `轨 2 自动收敛完成: taskId=${taskId}, modifiedFiles=${diff.modifiedFiles.length}`);
    return { converged: true, recoverySource: 'dom_plus_git', handoff };
  }

  function failTaskTerminal(meta, reason, extra = {}) {
    const taskId = meta.taskId;
    const prevStatus = meta.status;
    if (TERMINAL_STATES.has(meta.status) || meta.status === TASK_STATES.CANCELLED) {
      return null;
    }

    const updatedMeta = mutateTaskMetaAtomic(paths.tasksDir, taskId, (cur) => {
      if (!cur || ALL_TERMINAL_STATES.has(cur.status)) return null;
      return {
        ...transitionTaskState(cur, TASK_STATES.FAILED, reason),
        ...(extra.waitingForHuman ? { waitingForHuman: extra.waitingForHuman } : {}),
      };
    });
    if (!updatedMeta) return null;

    if (extra.resultRecord) {
      writeJsonAtomic(path.join(paths.tasksDir, `${taskId}.json`), extra.resultRecord);
    }

    const { handoff } = writeHandoffAndEvent({
      meta: updatedMeta,
      result: extra.resultRecord || null,
      prevStatus,
      reason,
      gitDiff: extra.gitDiff,
    });

    if (scheduler?.release) {
      scheduler.release(taskId, { status: TASK_STATES.FAILED, reason });
    }
    domStabilityMap.delete(taskId);
    trackedInFlightIds.delete(taskId);

    notifyDispatcher.enqueue({
      taskId,
      status: TASK_STATES.FAILED,
      reason,
      handoff,
      notifyTarget: updatedMeta.notifyTarget || null,
    });
    return { meta: updatedMeta, handoff };
  }

  function markWaitingHuman(meta, probeResult) {
    const taskId = meta.taskId;
    const prevStatus = meta.status;
    if (ALL_TERMINAL_STATES.has(meta.status)) return null;

    const reason = probeResult.reason || WAITING_STATE_REASONS.MCP_TOOL_PERMISSION_REQUIRED;
    const waitingForHuman = {
      reason,
      toolName: probeResult.toolName || null,
      url: probeResult.url || null,
      spaceId: probeResult.spaceId || null,
      tabTargetId: probeResult.tabTargetId || meta.tabTargetId || null,
      message: probeResult.message || HUMAN_ACTION_GUIDANCE,
      handedOff: Boolean(probeResult.handedOff),
      detectedAt: new Date(now()).toISOString(),
    };

    const updatedMeta = mutateTaskMetaAtomic(paths.tasksDir, taskId, (cur) => {
      if (!cur || ALL_TERMINAL_STATES.has(cur.status)) return null;
      return {
        ...transitionTaskState(cur, TASK_STATES.NEEDS_HUMAN_ACTION, reason),
        waitingForHuman,
      };
    });
    if (!updatedMeta) return null;

    const { handoff } = writeHandoffAndEvent({
      meta: updatedMeta,
      result: null,
      prevStatus,
      reason,
    });

    if (scheduler?.release) {
      scheduler.release(taskId, { status: TASK_STATES.NEEDS_HUMAN_ACTION, reason });
    }
    if (typeof deps.reportWaitingFn === 'function') {
      void Promise.resolve(deps.reportWaitingFn(waitingForHuman)).catch(() => {});
    } else if (typeof probeLocalBridgeFn !== 'function') {
      const cfg = getConfig() || {};
      const rawHost = String(cfg.host || '127.0.0.1').trim();
      const host = rawHost === '0.0.0.0' || rawHost === '::' ? '127.0.0.1' : rawHost;
      if (Number.isInteger(cfg.port) && cfg.port > 0) {
        fetch(`http://${host}:${cfg.port}/api/companion/waiting`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ taskId, ...waitingForHuman }),
        }).catch(() => {});
      }
    }
    domStabilityMap.delete(taskId);
    trackedInFlightIds.delete(taskId);

    notifyDispatcher.enqueue({
      taskId,
      status: TASK_STATES.NEEDS_HUMAN_ACTION,
      reason,
      handoff,
      notifyTarget: updatedMeta.notifyTarget || null,
    });
    return { meta: updatedMeta, handoff };
  }

  async function evaluateTabProbeOutcome(meta, probeResult, currentMs) {
    if (!probeResult || !probeResult.ok) {
      return { action: 'probe_unavailable', reason: probeResult?.reason || 'PROBE_ERROR' };
    }

    const classified = probeResult.responseState
      ? probeResult
      : classifyGeminiTabWaitingState(probeResult.snapshot || {});

    if (classified.waiting === true) {
      const res = markWaitingHuman(meta, {
        ...probeResult,
        ...classified,
      });
      return { action: 'needs_human_action', ...res };
    }

    if (classified.responseState === WAITING_STATE_REASONS.WEB_CONNECTION_FAILED) {
      const auditSummary = readTaskAuditSummary(paths.auditLogPath, meta.taskId);
      const diff = collectGitDiffFn(meta.allowedRoot, meta.baselineGit);
      const hasChanges = diff.modifiedFiles.length > 0 || diff.newFiles.length > 0;
      const explicitBanner = Boolean(probeResult.snapshot?.webErrorBanner);

      // 若有真实增量文件修改且非系统启动直死横幅，走轨 2 兜底收敛并标注未验证
      if (hasChanges && !explicitBanner && auditSummary.count > 0) {
        return convergeTrack2DomPlusGit(meta, probeResult);
      }

      const cfg = getConfig() || {};
      const knownSecrets = cfg.token ? [cfg.token] : [];
      const partialText = redactSecrets(
        String(probeResult.snapshot?.lastResponseText || probeResult.snapshot?.mainText || '').slice(-8000),
        knownSecrets,
      );
      const resultRecord = {
        taskId: meta.taskId,
        status: TASK_STATES.FAILED,
        recoverySource: 'dom_plus_git',
        verifiedByTool: false,
        summary: `网页端遭遇本地服务连接故障提前停止生成 (${classified.message || 'WEB_BRIDGE_CONNECTION_ERROR'})`,
        webResponseText: partialText,
        modifiedFiles: diff.modifiedFiles,
        newFiles: diff.newFiles,
        gitDiffStat: diff.gitDiffStat,
        notes: 'Watchdog 检测到网页端连接报错横幅并提前结束等待，避免死等 900s。',
        reportedAt: new Date(currentMs).toISOString(),
      };
      const failed = failTaskTerminal(meta, 'WEB_BRIDGE_CONNECTION_ERROR', { resultRecord, gitDiff: diff });
      return { action: 'failed_fast', ...failed };
    }

    if (classified.responseState === WAITING_STATE_REASONS.RESPONSE_FINISHED) {
      const respText = String(probeResult.snapshot?.lastResponseText || probeResult.snapshot?.mainText || probeResult.snapshot?.bodyText || '');
      const hash = computeResponseHash(respText);
      const prev = domStabilityMap.get(meta.taskId);

      if (!prev || prev.lastHash !== hash) {
        domStabilityMap.set(meta.taskId, {
          firstFinishedAtMs: currentMs,
          lastHash: hash,
          lastSampleAtMs: currentMs,
        });
        return { action: 'grace_period_started', hash };
      }

      if (currentMs - prev.firstFinishedAtMs >= domConvergenceGraceMs) {
        // 再次确认磁盘尚无 .json 才走轨 2
        const bundle = readTaskBundle(paths.tasksDir, meta.taskId);
        if (bundle.result) {
          return { action: 'settled_from_disk', ...settleFromDiskResult(meta.taskId) };
        }
        return convergeTrack2DomPlusGit(meta, probeResult);
      }

      return { action: 'waiting_grace_period', remainingMs: domConvergenceGraceMs - (currentMs - prev.firstFinishedAtMs) };
    }

    // 仍在生成中（如存在停止按钮）
    if (classified.hasStopButton || classified.responseState === 'GENERATING') {
      domStabilityMap.delete(meta.taskId);
    }
    return { action: 'still_running' };
  }

  /**
   * 轨 3：Watchdog 启动或 Bridge 重启后的补偿扫描，修复 `.json`/`.meta.json` 状态撕裂与挂起页签。
   */
  async function startupReconcile() {
    if (!paths?.tasksDir || !fs.existsSync(paths.tasksDir)) return { scanned: 0, reconciled: 0 };
    const currentMs = now();
    const files = fs.readdirSync(paths.tasksDir);
    const metaFiles = files.filter((f) => f.endsWith('.meta.json'));
    let reconciled = 0;

    const activeSched = scheduler?.getStatus ? scheduler.getStatus() : { activeTasks: [] };
    const activeTabIds = (activeSched.activeTasks || []).map((t) => t.tabTargetId).filter(Boolean);

    for (const fileName of metaFiles) {
      const taskId = fileName.replace(/\.meta\.json$/, '');
      const bundle = readTaskBundle(paths.tasksDir, taskId);
      const meta = bundle.meta;
      if (!meta || meta.status === TASK_STATES.CANCELLED || meta.cancelled) continue;

      // 1. 若 .json 已落盘但 .meta.json 未同步（或为可恢复超时态）
      if (bundle.result) {
        const metaNeedsSync = !TERMINAL_STATES.has(meta.status)
          || (bundle.result.status === TASK_STATES.COMPLETED && isRecoverableFailedRecord(meta));
        if (metaNeedsSync) {
          const settled = settleFromDiskResult(taskId, { reason: 'watchdog_reconcile' });
          if (settled) reconciled += 1;
        }
        continue;
      }

      // 2. 仍处于未终态的任务
      if (!TERMINAL_STATES.has(meta.status)) {
        const schedTask = scheduler?.getTask ? scheduler.getTask(taskId) : null;
        const tabTargetId = schedTask?.tabTargetId || meta.tabTargetId || null;
        const lastActivityMs = Math.max(
          Date.parse(meta.updatedAt || '') || 0,
          readTaskHeartbeatMs(paths.tasksDir, taskId) || 0,
          schedTask?.lastActivityMs || 0,
        );
        const idleMs = currentMs - lastActivityMs;

        if (tabTargetId) {
          const probe = await defaultProbeTab({ ...meta, tabTargetId }, activeTabIds.filter((id) => id !== tabTargetId));
          if (probe?.ok) {
            const out = await evaluateTabProbeOutcome({ ...meta, tabTargetId }, probe, currentMs);
            if (out?.action && out.action !== 'still_running' && out.action !== 'grace_period_started') {
              reconciled += 1;
            }
            continue;
          }
          if (probe?.reason === 'TAB_TARGET_NOT_FOUND' && idleMs >= zombieGraceMs) {
            failTaskTerminal(meta, 'orphan_tab_closed_after_restart');
            reconciled += 1;
            continue;
          }
        }

        const ownerPid = schedTask?.ownerPid || meta.ownerPid;
        if (Number.isInteger(ownerPid) && ownerPid > 0 && !isAliveFn(ownerPid) && idleMs >= zombieGraceMs) {
          failTaskTerminal(meta, 'orphan_process_lost');
          reconciled += 1;
        }
      }
    }

    return { scanned: metaFiles.length, reconciled };
  }

  /**
   * 基础设施双层巡检（Bridge 本机探活 + 双模隧道公网探活与退避/熔断自愈）。
   */
  async function tickInfrastructure() {
    const currentMs = now();
    const cfg = getConfig() || {};
    const localRes = await defaultProbeLocalBridge(cfg);

    if (!localRes.ok) {
      consecutiveLocalFailures += 1;
      lastLocalOk = false;

      if (!initialInfraLogged) {
        initialInfraLogged = true;
        writeLog('WARN', `初始基础设施探活: localOk=false error=${localRes.error || localRes.status || 'unreachable'}`);
      }

      if (consecutiveLocalFailures >= 2 && !fs.existsSync(paths.bridgeStopIntentPath)) {
        bridgeCrashTimestamps = bridgeCrashTimestamps.filter((ts) => currentMs - ts < 60_000);
        if (bridgeCrashTimestamps.length >= 5) {
          bridgeDegraded = true;
          writeLog('ERROR', 'Bridge 60s 内连续重启 >= 5 次，进入 degraded 告警状态');
        } else if (currentMs >= nextBridgeRestartAtMs) {
          const backoffMs = BRIDGE_RESTART_BACKOFF_MS[Math.min(bridgeBackoffIdx, BRIDGE_RESTART_BACKOFF_MS.length - 1)];
          nextBridgeRestartAtMs = currentMs + backoffMs;
          bridgeBackoffIdx = Math.min(bridgeBackoffIdx + 1, BRIDGE_RESTART_BACKOFF_MS.length);
          bridgeCrashTimestamps.push(currentMs);
          bridgeRestartedSinceDown = true;
          const restartRes = defaultRestartBridge();
          writeLog('WARN', `本地 Bridge 探活失败，已触发自愈重启: ${JSON.stringify(restartRes)}`);
        }
      }
      persistWatchdogState();
      return { localOk: false, bridgeDegraded };
    }

    const recoveredFromDown = lastLocalOk === false && bridgeRestartedSinceDown;
    if (lastLocalOk === false) {
      writeLog('INFO', '本地 Bridge 探活恢复正常');
    }
    lastLocalOk = true;
    consecutiveLocalFailures = 0;
    bridgeBackoffIdx = 0;
    nextBridgeRestartAtMs = 0;
    bridgeDegraded = false;

    if (recoveredFromDown) {
      bridgeRestartedSinceDown = false;
      await startupReconcile();
    }

    const tunnelCheck = validateTunnelUrl(cfg.tunnelUrl || '');
    let remoteProbeSummary = null;
    if (tunnelCheck.valid && currentMs - lastRemoteProbeAtMs >= DEFAULT_REMOTE_PROBE_INTERVAL_MS) {
      lastRemoteProbeAtMs = currentMs;
      const remoteRes = await probeTunnelHealthFn(tunnelCheck.normalizedUrl);
      remoteProbeSummary = remoteRes;
      const decision = tunnelTracker.recordProbe({
        localOk: true,
        remoteOk: Boolean(remoteRes?.ok),
        nowMs: currentMs,
      });

      if (decision.shouldRestart) {
        const res = restartTunnelFn({ config: cfg, paths });
        writeLog('WARN', `公网隧道连续探活异常 (${remoteRes?.status || remoteRes?.error})，已触发重启 (mode=${res.mode}, restarted=${res.restarted}, pid=${res.pid || 'none'}, launchMethod=${res.launchMethod || 'unknown'})`);
      }
      if (decision.degradedTransition) {
        writeLog('ERROR', '公网隧道 5 分钟内连续失败 >= 4 次，写入 tunnel_degraded 事件并熔断新派单');
        appendTaskEvent(paths, {
          taskId: 'infra_tunnel',
          groupId: null,
          prevStatus: 'healthy',
          status: 'tunnel_degraded',
          reason: `公网隧道 ${tunnelCheck.normalizedUrl} 在 5 分钟内失败达熔断阈值`,
          recoverySource: null,
          summaryPreview: `隧道探测失败 (${remoteRes?.status || remoteRes?.error || 'unknown'})`,
          ts: new Date(currentMs).toISOString(),
        });
      }
    }

    if (!initialInfraLogged) {
      initialInfraLogged = true;
      const tStatus = getTunnelStatus({ config: cfg, paths, remoteHealth: remoteProbeSummary });
      writeLog(
        'INFO',
        `初始基础设施探活: localOk=true port=${cfg.port} tunnelMode=${tStatus.mode} tunnelPid=${tStatus.pid || 'none'} tunnelPidAlive=${tStatus.pidAlive} remoteOk=${remoteProbeSummary ? Boolean(remoteProbeSummary.ok) : 'skipped'}`,
      );
    }

    persistWatchdogState();
    return { localOk: true, tunnelState: tunnelTracker.getState() };
  }

  /**
   * 僵尸槽位清理：严格遵循「先核验结果 -> 再执行轨 2 DOM/Git 收敛 -> 最后释放 scheduler-state.json 槽位」顺序不变量。
   */
  async function reconcileZombieSlots(currentMs) {
    if (!scheduler?.getStatus && !scheduler?.inspectActiveTasksRaw) return { checked: 0, reclaimed: 0 };
    const activeTasks = typeof scheduler.inspectActiveTasksRaw === 'function'
      ? scheduler.inspectActiveTasksRaw()
      : (scheduler.getStatus().activeTasks || []);
    const activeTabIds = activeTasks.map((t) => t.tabTargetId).filter(Boolean);
    let reclaimed = 0;

    for (const slot of activeTasks) {
      const taskId = slot.taskId;
      const bundle = readTaskBundle(paths.tasksDir, taskId);
      const meta = bundle.meta;

      // 1. 若 .json 已存在，先完成收敛同步与通知，再释放槽位
      if (bundle.result) {
        settleFromDiskResult(taskId, { reason: 'watchdog_reconcile' });
        scheduler.release(taskId, { status: bundle.result.status || 'completed', reason: 'watchdog_reconcile' });
        reclaimed += 1;
        continue;
      }

      // 2. 若 .meta.json 已终态但槽位残留，直接释放槽位
      if (meta && ALL_TERMINAL_STATES.has(meta.status)) {
        scheduler.release(taskId, { status: meta.status, reason: meta.lastReason || 'meta_already_terminal' });
        reclaimed += 1;
        continue;
      }

      const hbMs = readTaskHeartbeatMs(paths.tasksDir, taskId);
      const lastActivityMs = Math.max(
        Number(slot.lastActivityMs) || 0,
        Number(hbMs) || 0,
        Number(slot.acquiredAtMs) || 0,
      );
      const idleMs = currentMs - lastActivityMs;
      const ownerDead = Number.isInteger(slot.ownerPid) && slot.ownerPid > 0 && !isAliveFn(slot.ownerPid);
      const leaseExpired = Number.isFinite(slot.expiresAtMs) && currentMs >= slot.expiresAtMs;

      // 活跃心跳未超时且租约未到期 -> 绝对禁止误回收
      if (idleMs < zombieGraceMs && !leaseExpired) {
        continue;
      }
      if (!ownerDead && !leaseExpired) {
        continue;
      }

      // 3. 若关联了页签，在释槽前必先巡检页签是否仍在生成或已完成可轨 2 收敛
      const tabTargetId = slot.tabTargetId || meta?.tabTargetId || null;
      if (tabTargetId && meta) {
        const probe = await defaultProbeTab({ ...meta, tabTargetId }, activeTabIds.filter((id) => id !== tabTargetId));
        if (probe?.ok) {
          const classified = probe.responseState ? probe : classifyGeminiTabWaitingState(probe.snapshot || {});
          if (classified.hasStopButton || classified.responseState === 'GENERATING') {
            // 页签仍在生成中 -> 严禁回收！更新租约续命并接管 ownerPid 为当前 Watchdog 进程
            scheduler.touchTask(taskId, {
              toolName: 'watchdog_generating_keepalive',
              renewLease: true,
              ownerPid: process.pid,
            });
            continue;
          }
          const out = await evaluateTabProbeOutcome({ ...meta, tabTargetId }, probe, currentMs);
          if (out?.action === 'grace_period_started' || out?.action === 'waiting_grace_period') {
            continue;
          }
          if (out?.converged || out?.action === 'needs_human_action' || out?.action === 'failed_fast' || out?.action === 'settled_from_disk') {
            reclaimed += 1;
            continue;
          }
        }
      }

      // 4. 确认无结果、无生成中页签后，标记孤儿失败并最后释放槽位
      if (meta && !ALL_TERMINAL_STATES.has(meta.status)) {
        failTaskTerminal(meta, ownerDead ? 'orphan_process_lost' : 'orphan_lease_expired');
      } else {
        scheduler.release(taskId, { status: TASK_STATES.FAILED, reason: 'orphan_slot_reclaimed' });
      }
      reclaimed += 1;
    }

    return { checked: activeTasks.length, reclaimed };
  }

  /**
   * 单次任务扫描与三轨结果收敛周期（建议每 3s 执行）。
   */
  async function tickTasks() {
    if (!paths?.tasksDir || !fs.existsSync(paths.tasksDir)) return { scanned: 0 };
    const currentMs = now();
    const files = fs.readdirSync(paths.tasksDir).filter((f) => f.endsWith('.meta.json'));
    const activeSched = scheduler?.getStatus ? scheduler.getStatus() : { activeTasks: [] };
    const activeTabIds = (activeSched.activeTasks || []).map((t) => t.tabTargetId).filter(Boolean);

    for (const fileName of files) {
      const taskId = fileName.replace(/\.meta\.json$/, '');
      const bundle = readTaskBundle(paths.tasksDir, taskId);
      const meta = bundle.meta;
      if (!meta || meta.status === TASK_STATES.CANCELLED || meta.cancelled) continue;

      // 轨 1/3：若 .json 落盘（正常或可恢复超时态迟到回传），立即收敛同步
      if (bundle.result) {
        const needsSync = !TERMINAL_STATES.has(meta.status)
          || (bundle.result.status === TASK_STATES.COMPLETED && isRecoverableFailedRecord(meta));
        if (needsSync) {
          settleFromDiskResult(taskId);
        }
        continue;
      }

      if (ALL_TERMINAL_STATES.has(meta.status)) {
        continue;
      }

      if (meta.status !== TASK_STATES.RUNNING && meta.status !== TASK_STATES.DISPATCHED) {
        continue;
      }

      const schedTask = scheduler?.getTask ? scheduler.getTask(taskId) : null;
      const tabTargetId = schedTask?.tabTargetId || meta.tabTargetId || null;
      const createdAtMs = Date.parse(meta.createdAt || '') || currentMs;
      const updatedAtMs = Date.parse(meta.updatedAt || '') || createdAtMs;
      const hbMs = readTaskHeartbeatMs(paths.tasksDir, taskId);
      const lastActivityMs = Math.max(updatedAtMs, hbMs || 0, schedTask?.lastActivityMs || 0);
      const idleMs = currentMs - lastActivityMs;

      const taskHardDeadlineMs = Math.min(
        createdAtMs + hardMaxTimeoutMs,
        Math.max(createdAtMs + (meta.waitTimeoutMs || 900_000), lastActivityMs + 300_000),
      );

      // 到达硬超时：先查 .json，再试巡检/轨 2，最后判超时并释槽
      if (currentMs >= taskHardDeadlineMs) {
        if (tabTargetId) {
          const finalProbe = await defaultProbeTab({ ...meta, tabTargetId }, activeTabIds.filter((id) => id !== tabTargetId));
          if (finalProbe?.ok) {
            const out = await evaluateTabProbeOutcome({ ...meta, tabTargetId }, finalProbe, currentMs);
            if (out?.converged || out?.action === 'needs_human_action' || out?.action === 'failed_fast' || out?.action === 'settled_from_disk') {
              continue;
            }
            if (out?.action === 'grace_period_started') {
              // 命中刚生成完毕，多宽限 1 个周期以便双次哈希确认
              continue;
            }
          }
        }
        failTaskTerminal(meta, 'async_wait_timeout');
        continue;
      }

      // 静默达到阈值后执行只读 DOM 巡检（若已在宽限期观察稳定性，缩短复查间隔为 15s）
      const inGrace = domStabilityMap.has(taskId);
      const probeInterval = inGrace ? Math.min(staleProbeIntervalMs, domConvergenceGraceMs) : staleProbeIntervalMs;
      const lastProbeAt = lastProbeAtMap.get(taskId) || 0;
      if (tabTargetId && idleMs >= staleProbeDelayMs && currentMs - lastProbeAt >= probeInterval) {
        lastProbeAtMap.set(taskId, currentMs);
        const probe = await defaultProbeTab({ ...meta, tabTargetId }, activeTabIds.filter((id) => id !== tabTargetId));
        if (probe?.ok) {
          await evaluateTabProbeOutcome({ ...meta, tabTargetId }, probe, currentMs);
        }
      }
    }

    await reconcileZombieSlots(currentMs);
    return { scanned: files.length };
  }

  return {
    localFingerprint,
    tunnelTracker,
    notifyDispatcher,
    startupReconcile,
    tickInfrastructure,
    tickTasks,
    reconcileZombieSlots,
    evaluateTabProbeOutcome,
    settleFromDiskResult,
    collectGitBaseline,
    async flushNotifications() {
      return await notifyDispatcher.flushAll();
    },
    destroy() {
      notifyDispatcher.destroy();
    },
  };
}

/** CLI 独立守护进程入口 */
async function main() {
  const loaded = loadOrInitConfig();
  const paths = loaded.paths;
  fs.mkdirSync(paths.localDir, { recursive: true });
  const localDirFingerprint = computeLocalDirFingerprint(paths.localDir);
  const launchMethod = process.env.GEMINI_ULTRA_LAUNCH_METHOD || 'direct';
  const getCfg = () => loadOrInitConfig({ projectRoot: paths.projectRoot, configPath: paths.configPath }).config;
  const knownSecrets = () => {
    const cfg = getCfg();
    return cfg?.token ? [cfg.token] : [];
  };

  process.on('uncaughtException', (err) => {
    appendWatchdogFileLog(paths, 'FATAL', `uncaughtException: ${err?.stack || err?.message || err}`, knownSecrets());
    process.exit(1);
  });
  process.on('unhandledRejection', (reason) => {
    const msg = reason instanceof Error ? reason.stack || reason.message : String(reason);
    appendWatchdogFileLog(paths, 'ERROR', `unhandledRejection: ${msg}`, knownSecrets());
  });

  const existing = isWatchdogAlive(paths, isPidAlive, { bypassCache: true });
  if (existing.alive && existing.pid !== process.pid) {
    appendWatchdogFileLog(paths, 'INFO', `检测到已有存活 Watchdog 实例 (pid=${existing.pid})，当前重复进程退出`, knownSecrets());
    safeStderrWrite(`[gemini-task-watchdog] 检测到已有存活实例 (pid=${existing.pid})，退出。\n`);
    process.exit(0);
  }

  // 持有单实例锁文件
  writeJsonAtomic(paths.watchdogPidPath, {
    pid: process.pid,
    ppid: process.ppid,
    version: WATCHDOG_VERSION,
    launchMethod,
    localDirFingerprint,
    startedAt: new Date().toISOString(),
  });
  writeJsonAtomic(paths.watchdogLockPath, {
    pid: process.pid,
    localDirFingerprint,
    acquiredAtMs: Date.now(),
  });

  appendWatchdogFileLog(
    paths,
    'INFO',
    `Watchdog started pid=${process.pid} ppid=${process.ppid} version=${WATCHDOG_VERSION} launchMethod=${launchMethod} localProbeMs=${DEFAULT_LOCAL_PROBE_INTERVAL_MS} remoteProbeMs=${DEFAULT_REMOTE_PROBE_INTERVAL_MS} taskScanMs=${DEFAULT_TASK_SCAN_INTERVAL_MS} fingerprint=${localDirFingerprint}`,
    knownSecrets(),
  );

  const scheduler = createCrossProcessScheduler({
    statePath: paths.schedulerStatePath,
    lockPath: paths.schedulerLockPath,
    tasksDir: paths.tasksDir,
    getConfig: getCfg,
  });

  const service = createWatchdogService({
    projectRoot: paths.projectRoot,
    configPath: paths.configPath,
    paths,
    getConfig: getCfg,
    scheduler,
  });

  const reconcileSummary = await service.startupReconcile().catch((err) => {
    appendWatchdogFileLog(paths, 'ERROR', `startupReconcile 异常: ${err?.message || err}`, knownSecrets());
    return { scanned: 0, reconciled: 0 };
  });
  appendWatchdogFileLog(
    paths,
    'INFO',
    `启动补偿扫描完成: scanned=${reconcileSummary.scanned}, reconciled=${reconcileSummary.reconciled}`,
    knownSecrets(),
  );
  await service.tickInfrastructure().catch((err) => {
    appendWatchdogFileLog(paths, 'ERROR', `初始 tickInfrastructure 异常: ${err?.message || err}`, knownSecrets());
  });

  const infraTimer = setInterval(() => {
    void service.tickInfrastructure().catch(() => {});
  }, DEFAULT_LOCAL_PROBE_INTERVAL_MS);
  const taskTimer = setInterval(() => {
    void service.tickTasks().catch(() => {});
  }, DEFAULT_TASK_SCAN_INTERVAL_MS);

  let shuttingDown = false;
  const cleanup = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(infraTimer);
    clearInterval(taskTimer);
    appendWatchdogFileLog(paths, 'INFO', `Watchdog shutting down on signal=${signal} pid=${process.pid}`, knownSecrets());
    await service.flushNotifications().catch(() => {});
    service.destroy();
    for (const fp of [paths.watchdogPidPath, paths.watchdogLockPath]) {
      try {
        fs.rmSync(fp, { force: true });
      } catch {
        // 忽略清理异常
      }
    }
    safeStderrWrite(`[gemini-task-watchdog] 收到信号 ${signal}，已退出。\n`);
    process.exit(0);
  };

  process.on('SIGINT', () => void cleanup('SIGINT'));
  process.on('SIGTERM', () => void cleanup('SIGTERM'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    try {
      const loaded = loadOrInitConfig();
      const secrets = loaded.config?.token ? [loaded.config.token] : [];
      appendWatchdogFileLog(loaded.paths, 'FATAL', `Watchdog 启动失败: ${err?.stack || err?.message || err}`, secrets);
    } catch {
      // 忽略兜底日志异常
    }
    safeStderrWrite(`[gemini-task-watchdog] 启动失败: ${err.stack || err.message}\n`);
    process.exit(1);
  });
}
