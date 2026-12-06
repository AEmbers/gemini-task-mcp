import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from '../bridge/config.mjs';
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
    bridgeDisplayName: String(params.bridgeDisplayName || 'Gemineko Local Bridge').trim(),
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

/**
 * 读取任务元数据（`.meta.json`）与 Bridge 回传结果（`.json`）。
 * @param {string} tasksDir
 * @param {string} taskId
 */
export function readTaskBundle(tasksDir, taskId) {
  const safeId = assertValidTaskId(taskId);
  const metaPath = path.join(tasksDir, `${safeId}.meta.json`);
  const resultPath = path.join(tasksDir, `${safeId}.json`);

  const meta = fs.existsSync(metaPath)
    ? JSON.parse(fs.readFileSync(metaPath, 'utf8'))
    : null;
  const result = fs.existsSync(resultPath)
    ? JSON.parse(fs.readFileSync(resultPath, 'utf8'))
    : null;

  return { taskId: safeId, meta, result, metaPath, resultPath };
}

/**
 * 生成发往 Google AI Ultra 网页端的标准化派单协议 Prompt。
 * 强制包含 `@<bridgeDisplayName>` 触发词、工作区边界、模式约束、`taskId` 与末尾调用 `report_task_result` 交接要求。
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
  const bridgeDisplayName = String(options?.bridgeDisplayName || 'Gemineko Local Bridge').trim();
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
      : ['严格依据实际读取或实测输出给出结论，禁止臆测或编造未执行的结果。'];

  const contextFiles = Array.isArray(options?.contextFiles)
    ? options.contextFiles.map((f) => String(f).trim()).filter(Boolean)
    : [];

  const modeRule = mode === 'read_only'
    ? [
        '- **权限模式：只读调研 (`read_only`)**',
        '- 仅允许调用只读工具：`list_directory`、`read_file`、`search_files`、`git_status`、`git_diff`，以及末尾交接工具 `report_task_result`。',
        '- 严禁调用 `write_file`、`edit_file` 或执行任何修改文件/状态的 `run_command`。',
      ].join('\n')
    : [
        '- **权限模式：受控读写 (`read_write`)**',
        '- 允许在工作区白名单内调用 `read_file`、`search_files`、`list_directory`、`git_status`、`git_diff`、`write_file`、`edit_file`、`run_command`。',
        '- 任何修改后必须通过 `run_command` 运行对应测试或检查，确认实际结果后再回传。',
      ].join('\n');

  const contextSection = contextFiles.length > 0
    ? `\n### 优先参考文件\n${contextFiles.map((f) => `- \`${f}\``).join('\n')}\n`
    : '';

  return [
    `@${bridgeDisplayName}`,
    '',
    '你正在执行由本地 Antigravity 主控派发的受控工程子任务，请严格通过已挂载的本地 Bridge MCP 工具操作工作区。',
    '',
    '### 任务身份与工作区边界',
    `- **taskId**: \`${taskId}\``,
    `- **允许工作区根目录 (allowedRoot)**: \`${allowedRoot}\``,
    '- **安全红线**: 严禁越出 `allowedRoot`，严禁读取或修改 `.env`、`.env.*`、`.git/`、`local.config.json` 或私钥文件，严禁执行破坏性命令。',
    modeRule,
    '',
    '### 任务目标',
    goal,
    contextSection.trimEnd(),
    '### 验收标准',
    ...criteriaList.map((item, idx) => `${idx + 1}. ${item}`),
    '',
    '### 强制交接协议（任务结束前必须执行）',
    `无论任务成功、失败或因缺少信息/权限需人工介入，你在结束前**必须**调用一次 \`report_task_result\` 工具将结构化结果落盘：`,
    '```json',
    JSON.stringify(
      {
        taskId,
        status: 'completed | failed | needs_human_action',
        summary: '简明准确的结论或改动说明',
        modifiedFiles: [],
        testResults: { command: '', passed: true, summary: '' },
        notes: '未决风险或下一步建议',
      },
      null,
      2,
    ),
    '```',
    `请确保 \`taskId\` 与 \`${taskId}\` 完全一致。`,
  ]
    .filter((line) => line !== undefined)
    .join('\n');
}
