import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from '../bridge/config.mjs';
import { withFileLockSync } from '../bridge/lock.mjs';
import { redactPayload, redactSecrets } from '../bridge/security.mjs';
import { assertValidTaskId } from '../bridge/tools.mjs';
import { TASK_STATES } from './protocol.mjs';

/**
 * 解析 `git status --porcelain --untracked-files=all` 输出为条目数组。
 * @param {string} stdout
 * @returns {Array<{ path: string, status: string }>}
 */
export function parseGitPorcelainLines(stdout) {
  if (typeof stdout !== 'string' || !stdout.trim()) return [];
  const entries = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine || rawLine.length < 4) continue;
    const status = rawLine.slice(0, 2);
    let filePath = rawLine.slice(3).trim();
    if (!filePath) continue;
    // 处理重命名 `old -> new`
    const arrowIdx = filePath.indexOf(' -> ');
    if (arrowIdx !== -1) {
      filePath = filePath.slice(arrowIdx + 4).trim();
    }
    if (filePath.startsWith('"') && filePath.endsWith('"')) {
      filePath = filePath.slice(1, -1);
    }
    entries.push({ path: filePath.replace(/\\/g, '/'), status });
  }
  return entries;
}

function hashFileSignature(rootDir, relPath) {
  try {
    const abs = path.resolve(rootDir, relPath);
    const stat = fs.statSync(abs);
    if (!stat.isFile()) return `dir:${stat.mtimeMs}`;
    if (stat.size > 2 * 1024 * 1024) {
      return `large:${stat.size}:${stat.mtimeMs}`;
    }
    const buf = fs.readFileSync(abs);
    return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
  } catch {
    return 'deleted';
  }
}

/**
 * 采集派单前工作区轻量 Git 只读基线快照（`gitHead` + 已脏文件及签名）。
 * 若目录非 Git 仓库或 git 不可用，安全降级返回空基线。
 * @param {string} allowedRoot
 * @returns {{ isGitRepo: boolean, gitHead: string | null, dirtyFilesAtStart: string[], dirtySignatures: Record<string, string>, collectedAt: string }}
 */
export function collectGitBaseline(allowedRoot) {
  const collectedAt = new Date().toISOString();
  if (typeof allowedRoot !== 'string' || !allowedRoot.trim() || !fs.existsSync(allowedRoot)) {
    return { isGitRepo: false, gitHead: null, dirtyFilesAtStart: [], dirtySignatures: {}, collectedAt };
  }
  const cwd = path.resolve(allowedRoot);
  try {
    let gitHead = null;
    try {
      gitHead = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd,
        encoding: 'utf8',
        timeout: 4000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim() || null;
    } catch {
      gitHead = null;
    }

    const porcelain = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], {
      cwd,
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const parsed = parseGitPorcelainLines(porcelain);
    const dirtyFilesAtStart = [];
    const dirtySignatures = {};
    for (const item of parsed) {
      dirtyFilesAtStart.push(item.path);
      dirtySignatures[item.path] = `${item.status}:${hashFileSignature(cwd, item.path)}`;
    }
    return {
      isGitRepo: true,
      gitHead,
      dirtyFilesAtStart,
      dirtySignatures,
      collectedAt,
    };
  } catch {
    return { isGitRepo: false, gitHead: null, dirtyFilesAtStart: [], dirtySignatures: {}, collectedAt };
  }
}

/**
 * 纯函数：将基线脏文件集合 $B$ 与当前脏文件集合 $C$ 做差分，排除任务前已存在且未发生二次变更的基线脏文件。
 * @param {{ dirtyFilesAtStart?: string[], dirtySignatures?: Record<string, string> } | null | undefined} baseline
 * @param {Array<{ path: string, status?: string, signature?: string }>} currentEntries
 * @returns {{ modifiedFiles: string[], newFiles: string[], baselineDirtyFiles: string[], allDirtyFiles: string[] }}
 */
export function diffBaselineAndCurrentDirty(baseline, currentEntries = []) {
  const baseList = Array.isArray(baseline?.dirtyFilesAtStart)
    ? baseline.dirtyFilesAtStart.map((p) => String(p).replace(/\\/g, '/'))
    : [];
  const baseSet = new Set(baseList);
  const baseSigs = baseline?.dirtySignatures && typeof baseline.dirtySignatures === 'object'
    ? baseline.dirtySignatures
    : {};

  const modifiedFiles = [];
  const newFiles = [];
  const allDirtyFiles = [];

  for (const raw of currentEntries) {
    if (!raw || typeof raw.path !== 'string' || !raw.path.trim()) continue;
    const normPath = raw.path.replace(/\\/g, '/');
    const status = typeof raw.status === 'string' ? raw.status : ' M';
    allDirtyFiles.push(normPath);

    if (baseSet.has(normPath)) {
      const prevSig = baseSigs[normPath];
      const curSig = raw.signature;
      // 基线已有且签名未变化（或未采集签名），视为基线原有脏文件，不归因于当前任务
      if (!prevSig || !curSig || prevSig === curSig) {
        continue;
      }
      modifiedFiles.push(normPath);
      continue;
    }

    if (status.includes('?') || status.includes('A')) {
      newFiles.push(normPath);
    }
    modifiedFiles.push(normPath);
  }

  return {
    modifiedFiles: Array.from(new Set(modifiedFiles)),
    newFiles: Array.from(new Set(newFiles)),
    baselineDirtyFiles: Array.from(baseSet),
    allDirtyFiles: Array.from(new Set(allDirtyFiles)),
  };
}

/**
 * 计算相对于派单基线的增量 Git 差异与 diff stat。
 * @param {string} allowedRoot
 * @param {object | null | undefined} baseline
 * @returns {{ modifiedFiles: string[], newFiles: string[], baselineDirtyFiles: string[], allDirtyFiles: string[], gitDiffStat: string }}
 */
export function computeIncrementalGitDiff(allowedRoot, baseline = null) {
  const empty = {
    modifiedFiles: [],
    newFiles: [],
    baselineDirtyFiles: Array.isArray(baseline?.dirtyFilesAtStart) ? [...baseline.dirtyFilesAtStart] : [],
    allDirtyFiles: [],
    gitDiffStat: '',
  };
  if (typeof allowedRoot !== 'string' || !allowedRoot.trim() || !fs.existsSync(allowedRoot)) {
    return empty;
  }
  const cwd = path.resolve(allowedRoot);
  try {
    const porcelain = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], {
      cwd,
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const parsed = parseGitPorcelainLines(porcelain).map((item) => ({
      ...item,
      signature: `${item.status}:${hashFileSignature(cwd, item.path)}`,
    }));
    const diffed = diffBaselineAndCurrentDirty(baseline, parsed);

    let gitDiffStat = '';
    try {
      const statOut = execFileSync('git', ['diff', '--stat'], {
        cwd,
        encoding: 'utf8',
        timeout: 4000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      const lines = statOut ? statOut.split(/\r?\n/) : [];
      gitDiffStat = lines.length > 0 ? lines[lines.length - 1].trim() : '';
    } catch {
      gitDiffStat = '';
    }

    return {
      ...diffed,
      gitDiffStat,
    };
  } catch {
    return empty;
  }
}

/**
 * 读取 `.local/events.jsonl` 的最新单调序号 `seq`。
 * @param {string} eventsLogPath
 * @returns {number}
 */
export function getLatestEventSeq(eventsLogPath) {
  if (typeof eventsLogPath !== 'string' || !eventsLogPath || !fs.existsSync(eventsLogPath)) {
    return 0;
  }
  try {
    const raw = fs.readFileSync(eventsLogPath, 'utf8');
    const lines = raw.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i].trim();
      if (!line) continue;
      try {
        const parsed = JSON.parse(line);
        if (Number.isInteger(parsed?.seq) && parsed.seq >= 0) {
          return parsed.seq;
        }
      } catch {
        // 忽略尾部损坏行
      }
    }
  } catch {
    // 忽略读取异常
  }
  return 0;
}

/**
 * 在跨进程文件锁保护下追加写入一条单调递增 `seq` 事件到 `.local/events.jsonl`。
 * @param {{ eventsLogPath: string, eventsLockPath?: string }} paths
 * @param {{
 *   taskId: string,
 *   groupId?: string | null,
 *   prevStatus?: string | null,
 *   status: string,
 *   reason?: string,
 *   recoverySource?: string | null,
 *   summaryPreview?: string,
 *   ts?: string,
 * }} event
 * @param {string[]} [knownSecrets=[]]
 */
export function appendTaskEvent(paths, event, knownSecrets = []) {
  const eventsLogPath = paths?.eventsLogPath;
  if (!eventsLogPath) {
    throw new Error('缺少 eventsLogPath');
  }
  const lockPath = paths.eventsLockPath || `${eventsLogPath}.lock`;

  return withFileLockSync(lockPath, () => {
    fs.mkdirSync(path.dirname(eventsLogPath), { recursive: true });
    const prevSeq = getLatestEventSeq(eventsLogPath);
    const seq = prevSeq + 1;
    const record = {
      seq,
      ts: event.ts || new Date().toISOString(),
      taskId: String(event.taskId || ''),
      groupId: typeof event.groupId === 'string' && event.groupId.trim() ? event.groupId.trim() : null,
      prevStatus: event.prevStatus ?? null,
      status: String(event.status || ''),
      reason: redactSecrets(String(event.reason || ''), knownSecrets),
      recoverySource: event.recoverySource ?? null,
      summaryPreview: redactSecrets(String(event.summaryPreview || '').slice(0, 320), knownSecrets),
    };
    fs.appendFileSync(eventsLogPath, `${JSON.stringify(record)}\n`, 'utf8');
    return record;
  });
}

/**
 * 读取 `.local/events.jsonl` 中 `seq > sinceSeq` 的事件流，支持按 `taskIds` 或 `groupId` 过滤。
 * @param {string} eventsLogPath
 * @param {{ sinceSeq?: number, taskIds?: string[] | null, groupId?: string | null, limit?: number }} [options]
 * @returns {{ events: object[], latestSeq: number }}
 */
export function readTaskEvents(eventsLogPath, options = {}) {
  const sinceSeq = Number.isFinite(Number(options?.sinceSeq)) ? Math.max(0, Math.floor(Number(options.sinceSeq))) : 0;
  const taskIdSet = Array.isArray(options?.taskIds) && options.taskIds.length > 0
    ? new Set(options.taskIds.filter((id) => typeof id === 'string' && id.trim()))
    : null;
  const groupId = typeof options?.groupId === 'string' && options.groupId.trim() ? options.groupId.trim() : null;
  const limit = Number.isFinite(Number(options?.limit)) && Number(options.limit) > 0
    ? Math.floor(Number(options.limit))
    : 500;

  if (typeof eventsLogPath !== 'string' || !eventsLogPath || !fs.existsSync(eventsLogPath)) {
    return { events: [], latestSeq: sinceSeq };
  }

  const events = [];
  let latestSeq = sinceSeq;
  try {
    const raw = fs.readFileSync(eventsLogPath, 'utf8');
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (!Number.isInteger(parsed?.seq)) continue;
      if (parsed.seq > latestSeq) latestSeq = parsed.seq;
      if (parsed.seq <= sinceSeq) continue;
      if (taskIdSet && !taskIdSet.has(parsed.taskId)) continue;
      if (groupId && parsed.groupId !== groupId) continue;
      events.push(parsed);
      if (events.length >= limit) break;
    }
  } catch {
    // 忽略读取异常
  }

  return { events, latestSeq };
}

/**
 * 统计指定 `taskId` 在 `.local/audit.jsonl` 中的工具调用次数与最后一次工具调用时间。
 * @param {string} auditLogPath
 * @param {string} taskId
 * @returns {{ count: number, lastToolCall: string | null, lastAuditAt: string | null }}
 */
export function readTaskAuditSummary(auditLogPath, taskId) {
  if (typeof auditLogPath !== 'string' || !auditLogPath || !fs.existsSync(auditLogPath)) {
    return { count: 0, lastToolCall: null, lastAuditAt: null };
  }
  let count = 0;
  let lastToolCall = null;
  let lastAuditAt = null;
  try {
    const raw = fs.readFileSync(auditLogPath, 'utf8');
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || !line.includes(taskId)) continue;
      try {
        const entry = JSON.parse(line);
        if (entry?.args?.taskId === taskId) {
          count += 1;
          lastToolCall = entry.tool || lastToolCall;
          lastAuditAt = entry.timestamp || lastAuditAt;
        }
      } catch {
        // 忽略单行解析异常
      }
    }
  } catch {
    // 忽略读取异常
  }
  return { count, lastToolCall, lastAuditAt };
}

/**
 * 推导标准化交接下一步推荐动作。
 * @param {string} status
 * @param {string | null} recoverySource
 * @param {string | null} reason
 * @returns {string}
 */
export function deriveNextRecommendedAction(status, recoverySource, reason = '') {
  if (status === TASK_STATES.NEEDS_HUMAN_ACTION) {
    return 'resume_after_human_auth';
  }
  if (status === TASK_STATES.COMPLETED) {
    if (recoverySource === 'dom_plus_git') {
      return 'run_local_verification';
    }
    return 'run_local_verification';
  }
  if (status === TASK_STATES.FAILED) {
    if (/WEB_BRIDGE_CONNECTION_ERROR|WEB_CONNECTION_FAILED|502|DEADLINE_EXCEEDED/i.test(String(reason || ''))) {
      return 'inspect_web_answer';
    }
    return 'retry_with_narrow_scope';
  }
  return 'inspect_web_answer';
}

/**
 * 构造标准化任务交接清单（`.handoff.json` 契约，严格脱敏）。
 * @param {{
 *   taskId: string,
 *   meta?: object | null,
 *   result?: object | null,
 *   schedulerTask?: object | null,
 *   auditSummary?: { count: number, lastToolCall: string | null, lastAuditAt: string | null } | null,
 *   gitDiff?: { modifiedFiles?: string[], newFiles?: string[], gitDiffStat?: string } | null,
 *   knownSecrets?: string[],
 * }} params
 */
export function buildTaskHandoff(params) {
  const safeId = assertValidTaskId(params.taskId);
  const meta = params.meta && typeof params.meta === 'object' ? params.meta : null;
  const result = params.result && typeof params.result === 'object' ? params.result : null;
  const sched = params.schedulerTask && typeof params.schedulerTask === 'object' ? params.schedulerTask : null;
  const knownSecrets = Array.isArray(params.knownSecrets) ? params.knownSecrets : [];

  const status = result?.status || meta?.status || 'unknown';
  const recoverySource = result?.recoverySource ?? meta?.recoverySource ?? (result ? 'bridge_tool' : null);
  const verifiedByTool = typeof result?.verifiedByTool === 'boolean'
    ? result.verifiedByTool
    : (recoverySource === 'dom_plus_git' ? false : Boolean(result));
  const verificationRequired = status === TASK_STATES.COMPLETED && (!verifiedByTool || recoverySource === 'dom_plus_git');

  const baselineGit = meta?.baselineGit && typeof meta.baselineGit === 'object' ? meta.baselineGit : {};
  const gitDiff = params.gitDiff || {};
  const modifiedFiles = Array.isArray(result?.modifiedFiles) && result.modifiedFiles.length > 0
    ? result.modifiedFiles
    : (Array.isArray(gitDiff.modifiedFiles) ? gitDiff.modifiedFiles : []);
  const newFiles = Array.isArray(result?.newFiles)
    ? result.newFiles
    : (Array.isArray(gitDiff.newFiles) ? gitDiff.newFiles : []);
  const gitDiffStat = typeof result?.gitDiffStat === 'string'
    ? result.gitDiffStat
    : (typeof gitDiff.gitDiffStat === 'string' ? gitDiff.gitDiffStat : '');

  const rawSummary = result?.summary
    || meta?.waitingForHuman?.message
    || meta?.lastReason
    || '';
  const summary = redactSecrets(String(rawSummary), knownSecrets);

  const blockers = [];
  if (meta?.waitingForHuman) {
    blockers.push({
      reason: meta.waitingForHuman.reason || 'NEEDS_HUMAN_ACTION',
      toolName: meta.waitingForHuman.toolName || null,
      message: redactSecrets(meta.waitingForHuman.message || '', knownSecrets),
    });
  } else if (status === TASK_STATES.FAILED && meta?.lastReason) {
    blockers.push({
      reason: meta.lastReason,
      message: redactSecrets(result?.notes || result?.summary || meta.lastReason, knownSecrets),
    });
  }

  const handoff = {
    schemaVersion: 1,
    taskId: safeId,
    groupId: meta?.groupId || null,
    status,
    recoverySource,
    verifiedByTool,
    verificationRequired,
    allowedRoot: meta?.allowedRoot || sched?.allowedRoot || '',
    baseline: {
      gitHead: baselineGit.gitHead || null,
      dirtyFilesAtStart: Array.isArray(baselineGit.dirtyFilesAtStart) ? [...baselineGit.dirtyFilesAtStart] : [],
    },
    artifacts: {
      modifiedFiles: modifiedFiles.map((f) => String(f)),
      newFiles: newFiles.map((f) => String(f)),
      gitDiffStat,
    },
    summary,
    blockers,
    reattachContext: {
      webChatUrl: meta?.waitingForHuman?.url || meta?.webChatUrl || null,
      tabTargetId: sched?.tabTargetId || meta?.tabTargetId || meta?.waitingForHuman?.tabTargetId || null,
      lastToolCall: params.auditSummary?.lastToolCall || null,
      lastAuditAt: params.auditSummary?.lastAuditAt || null,
    },
    nextRecommendedAction: deriveNextRecommendedAction(status, recoverySource, meta?.lastReason),
    updatedAt: new Date().toISOString(),
  };

  return redactPayload(handoff, knownSecrets);
}

/**
 * 持久化 `.local/tasks/<taskId>.handoff.json`。
 * @param {string} tasksDir
 * @param {object} handoff
 */
export function saveTaskHandoff(tasksDir, handoff) {
  const safeId = assertValidTaskId(handoff.taskId);
  const handoffPath = path.join(tasksDir, `${safeId}.handoff.json`);
  writeJsonAtomic(handoffPath, handoff);
  return handoffPath;
}

/**
 * 读取 `.local/tasks/<taskId>.handoff.json`。
 * @param {string} tasksDir
 * @param {string} taskId
 * @returns {object | null}
 */
export function readTaskHandoff(tasksDir, taskId) {
  const safeId = assertValidTaskId(taskId);
  const handoffPath = path.join(tasksDir, `${safeId}.handoff.json`);
  if (!fs.existsSync(handoffPath)) return null;
  try {
    const raw = fs.readFileSync(handoffPath, 'utf8').trim();
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}
