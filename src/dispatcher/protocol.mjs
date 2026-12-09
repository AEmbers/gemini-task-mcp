import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_BRIDGE_CONFIG, writeJsonAtomic } from '../bridge/config.mjs';
import { assertValidTaskId } from '../bridge/tools.mjs';

/** 任务状态枚举 */
export const TASK_STATES = Object.freeze({
  QUEUED: 'queued',
  DISPATCHED: 'dispatched',
  RUNNING: 'running',
  COMPLETED: 'completed',
  FAILED: 'failed',
  NEEDS_HUMAN_ACTION: 'needs_human_action',
});

/** 终态集合 */
export const TERMINAL_STATES = new Set([
  TASK_STATES.COMPLETED,
  TASK_STATES.FAILED,
  TASK_STATES.NEEDS_HUMAN_ACTION,
]);

/** 状态机合法迁移表 */
export const ALLOWED_TRANSITIONS = Object.freeze({
  [TASK_STATES.QUEUED]: [
    TASK_STATES.DISPATCHED,
    TASK_STATES.FAILED,
    TASK_STATES.NEEDS_HUMAN_ACTION,
  ],
  [TASK_STATES.DISPATCHED]: [
    TASK_STATES.RUNNING,
    TASK_STATES.COMPLETED,
    TASK_STATES.FAILED,
    TASK_STATES.NEEDS_HUMAN_ACTION,
  ],
  [TASK_STATES.RUNNING]: [
    TASK_STATES.COMPLETED,
    TASK_STATES.FAILED,
    TASK_STATES.NEEDS_HUMAN_ACTION,
  ],
  [TASK_STATES.COMPLETED]: [],
  [TASK_STATES.FAILED]: [],
  [TASK_STATES.NEEDS_HUMAN_ACTION]: [],
});

/** 非法状态迁移异常 */
export class InvalidStateTransitionError extends Error {
  /**
   * @param {string} from
   * @param {string} to
   */
  constructor(from, to) {
    super(`非法的任务状态迁移: ${from} -> ${to}`);
    this.name = 'InvalidStateTransitionError';
    this.code = 'INVALID_STATE_TRANSITION';
    this.from = from;
    this.to = to;
  }
}

/**
 * 生成安全唯一的 taskId。
 * @returns {string}
 */
export function generateTaskId() {
  const stamp = Date.now().toString(36);
  const rand = crypto.randomBytes(4).toString('hex');
  return `guw_${stamp}_${rand}`;
}

/**
 * 检查状态迁移是否合法。
 * @param {string} fromState
 * @param {string} toState
 * @returns {boolean}
 */
export function canTransition(fromState, toState) {
  const allowed = ALLOWED_TRANSITIONS[fromState];
  if (!Array.isArray(allowed)) return false;
  return allowed.includes(toState);
}

/**
 * 创建初始任务状态记录（初始状态为 `queued`）。
 * @param {{ taskId?: string, allowedRoot: string, mode?: 'read_only' | 'read_write', goal: string, bridgeDisplayName?: string }} params
 */
export function createTaskRecord(params) {
  const taskId = params.taskId ? assertValidTaskId(params.taskId) : generateTaskId();
  const mode = params.mode === 'read_write' ? 'read_write' : 'read_only';
  const now = new Date().toISOString();

  return {
    taskId,
    status: TASK_STATES.QUEUED,
    mode,
    allowedRoot: path.resolve(params.allowedRoot),
    goal: String(params.goal || '').trim(),
    bridgeDisplayName: String(params.bridgeDisplayName || DEFAULT_BRIDGE_CONFIG.bridgeDisplayName).trim(),
    createdAt: now,
    updatedAt: now,
    history: [
      {
        from: null,
        to: TASK_STATES.QUEUED,
        at: now,
        reason: 'created',
      },
    ],
  };
}

/**
 * 执行状态机迁移并记录审计历史，若迁移非法则抛出 `InvalidStateTransitionError`。
 * @param {object} record
 * @param {string} nextState
 * @param {string} [reason='']
 * @returns {object} 更新后的新状态记录
 */
export function transitionTaskState(record, nextState, reason = '') {
  if (!record || typeof record !== 'object' || !record.status) {
    throw new Error('无效的任务记录对象');
  }
  if (!canTransition(record.status, nextState)) {
    throw new InvalidStateTransitionError(record.status, nextState);
  }
  const now = new Date().toISOString();
  return {
    ...record,
    status: nextState,
    updatedAt: now,
    ...(reason ? { lastReason: reason } : {}),
    history: [
      ...(Array.isArray(record.history) ? record.history : []),
      {
        from: record.status,
        to: nextState,
        at: now,
        reason,
      },
    ],
  };
}

/**
 * 持久化任务元数据到 `.local/tasks/<taskId>.meta.json`。
 * @param {string} tasksDir
 * @param {object} record
 */
export function saveTaskMeta(tasksDir, record) {
  const taskId = assertValidTaskId(record.taskId);
  const metaPath = path.join(tasksDir, `${taskId}.meta.json`);
  writeJsonAtomic(metaPath, record);
  return metaPath;
}

function safeReadJsonFile(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return raw.trim() ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/**
 * 读取任务元数据（`.meta.json`）与 Bridge 回传结果（`.json`）。
 * 对损坏 JSON 安全兜底返回 `null`，避免崩溃。
 * @param {string} tasksDir
 * @param {string} taskId
 */
export function readTaskBundle(tasksDir, taskId) {
  const safeId = assertValidTaskId(taskId);
  const metaPath = path.join(tasksDir, `${safeId}.meta.json`);
  const resultPath = path.join(tasksDir, `${safeId}.json`);

  const meta = safeReadJsonFile(metaPath);
  const result = safeReadJsonFile(resultPath);

  return { taskId: safeId, meta, result, metaPath, resultPath };
}

/**
 * 生成发往 Google AI Ultra 网页端的标准化派单协议 Prompt。
 * 包含 `@<bridgeDisplayName>` 触发词、工作区路径范围、模式工具说明、`taskId` 与末尾调用 `report_task_result` 回传契约。
 * @param {{
 *   taskId: string,
 *   bridgeDisplayName?: string,
 *   allowedRoot: string,
 *   mode?: 'read_only' | 'read_write',
 *   goal: string,
 *   acceptanceCriteria?: string[] | string,
 *   contextFiles?: string[]
 * }} options
 * @returns {string}
 */
export function buildDispatchPrompt(options) {
  const taskId = assertValidTaskId(options?.taskId);
  const bridgeDisplayName = String(options?.bridgeDisplayName || DEFAULT_BRIDGE_CONFIG.bridgeDisplayName).trim();
  if (!bridgeDisplayName) {
    throw new Error('bridgeDisplayName 不能为空');
  }
  if (typeof options?.allowedRoot !== 'string' || !options.allowedRoot.trim()) {
    throw new Error('allowedRoot 不能为空');
  }
  const allowedRoot = path.resolve(options.allowedRoot.trim());

  const goal = typeof options?.goal === 'string' ? options.goal.trim() : '';
  if (!goal) {
    throw new Error('goal 不能为空');
  }

  const mode = options?.mode === 'read_write' ? 'read_write' : 'read_only';
  const criteriaList = Array.isArray(options?.acceptanceCriteria)
    ? options.acceptanceCriteria.map((c) => String(c).trim()).filter(Boolean)
    : typeof options?.acceptanceCriteria === 'string' && options.acceptanceCriteria.trim()
      ? [options.acceptanceCriteria.trim()]
      : ['基于实际读取的文件内容或运行结果给出结论，未确认的细节请明确标出。'];

  const contextFiles = Array.isArray(options?.contextFiles)
    ? options.contextFiles.map((f) => String(f).trim()).filter(Boolean)
    : [];

  const modeRule = mode === 'read_only'
    ? [
        '- **工作模式**: 只读调研 (`read_only`)',
        `- **可用工具**: 仅使用只读工具 \`list_directory\`、\`read_file\`、\`search_files\`、\`git_status\`、\`git_diff\` 查看目录与代码，末尾调用 \`report_task_result\` 回传结果；不要调用 \`write_file\`、\`edit_file\` 或 \`run_command\`。每次调用工具时请一并传入 \`taskId: "${taskId}"\`。`,
      ].join('\n')
    : [
        '- **工作模式**: 工程协作 (`read_write`)',
        `- **可用工具**: 可在工作目录内使用 \`list_directory\`、\`read_file\`、\`search_files\`、\`git_status\`、\`git_diff\`、\`write_file\`、\`edit_file\`、\`run_command\`；修改后请运行相关测试或检查命令确认结果。每次调用工具时请一并传入 \`taskId: "${taskId}"\`。`,
      ].join('\n');

  const contextLines = contextFiles.length > 0
    ? ['', '### 优先参考文件', ...contextFiles.map((f) => `- \`${f}\``)]
    : [];

  return [
    `@${bridgeDisplayName}`,
    '',
    '请使用已连接的本地工程工具协助完成以下开发任务，文件操作仅限本次指定的工作目录范围。',
    '',
    '### 任务信息',
    `- **taskId**: \`${taskId}\``,
    `- **工作目录 (allowedRoot)**: \`${allowedRoot}\``,
    modeRule,
    '',
    '### 任务目标',
    goal,
    ...contextLines,
    '',
    '### 完成标准',
    ...criteriaList.map((item, idx) => `${idx + 1}. ${item}`),
    '',
    '### 结果回传',
    '任务结束前（无论完成、失败或需要进一步确认），请调用一次 `report_task_result` 工具提交结构化结果：',
    '```json',
    JSON.stringify(
      {
        taskId,
        status: 'completed | failed | needs_human_action',
        summary: '简明准确的结论或改动说明',
        modifiedFiles: [],
        testResults: { command: '', passed: true, summary: '' },
        notes: '补充说明或后续建议',
      },
      null,
      2,
    ),
    '```',
    `请保持 \`taskId\` 为 \`${taskId}\`。`,
  ].join('\n');
}
