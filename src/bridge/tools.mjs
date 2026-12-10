import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { writeJsonAtomic } from './config.mjs';
import { withFileLockSync } from './lock.mjs';
import { assertAllowedPath, assertSafeCommand, isSensitiveSegment, SecurityError } from './security.mjs';
import { isRecoverableFailedRecord, TASK_STATES, transitionTaskState } from '../dispatcher/protocol.mjs';

const execFileAsync = promisify(execFile);

const MAX_COMMAND_OUTPUT_BYTES = 32 * 1024;
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
const MAX_COMMAND_TIMEOUT_MS = 120_000;
const TASK_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$/;
const ALLOWED_TASK_STATUSES = new Set(['completed', 'failed', 'needs_human_action']);
const READ_ONLY_FORBIDDEN_TOOLS = new Set(['write_file', 'edit_file', 'run_command']);
const TASK_ID_SCHEMA_PROP = {
  type: 'string',
  description: '当前派单任务单号（用于多会话并发工作区隔离、只读门禁与独立心跳续命）',
};

/**
 * 截断过长命令输出，避免响应体膨胀。
 * @param {string} text
 * @param {number} [maxBytes=MAX_COMMAND_OUTPUT_BYTES]
 * @returns {{ text: string, truncated: boolean }}
 */
function truncateOutput(text, maxBytes = MAX_COMMAND_OUTPUT_BYTES) {
  const buf = Buffer.from(text || '', 'utf8');
  if (buf.byteLength <= maxBytes) {
    return { text: text || '', truncated: false };
  }
  const sliced = buf.subarray(0, maxBytes).toString('utf8');
  return {
    text: `${sliced}\n...[输出已截断，超过 ${maxBytes} 字节]`,
    truncated: true,
  };
}

/**
 * 校验 taskId 格式安全，防止路径穿越。
 * @param {string} taskId
 * @returns {string}
 */
export function assertValidTaskId(taskId) {
  if (typeof taskId !== 'string' || !TASK_ID_REGEX.test(taskId)) {
    throw new SecurityError('无效的 taskId 格式（仅允许 3-64 位字母、数字、下划线或短横线）', 'INVALID_TASK_ID');
  }
  return taskId;
}

/** MCP 工具 Schema 定义列表（供 `tools/list` 暴露） */
export const BRIDGE_TOOL_DEFINITIONS = [
  {
    name: 'list_directory',
    description: '列出白名单目录内的子文件与子目录（自动过滤敏感路径）。',
    annotations: {
      title: 'List Directory',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: '目标目录绝对路径' },
        recursive: { type: 'boolean', description: '是否递归列出', default: false },
        maxEntries: { type: 'integer', description: '最大返回条目数，默认 200', default: 200 },
        taskId: TASK_ID_SCHEMA_PROP,
      },
    },
  },
  {
    name: 'read_file',
    description: '读取白名单目录内指定文件的 UTF-8 内容，支持按行范围切片。',
    annotations: {
      title: 'Read File',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: '目标文件绝对路径' },
        startLine: { type: 'integer', description: '起始行号（从 1 开始）' },
        endLine: { type: 'integer', description: '结束行号（含）' },
        taskId: TASK_ID_SCHEMA_PROP,
      },
    },
  },
  {
    name: 'search_files',
    description: '在白名单目录内按关键字或正则检索文件内容。',
    annotations: {
      title: 'Search Files',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      required: ['root', 'query'],
      properties: {
        root: { type: 'string', description: '检索根目录绝对路径' },
        query: { type: 'string', description: '搜索关键字或正则表达式' },
        isRegex: { type: 'boolean', description: '是否按正则解析 query', default: false },
        maxResults: { type: 'integer', description: '最大命中行数，默认 100', default: 100 },
        taskId: TASK_ID_SCHEMA_PROP,
      },
    },
  },
  {
    name: 'git_status',
    description: '查看白名单 Git 仓库当前工作区状态。',
    annotations: {
      title: 'Git Status',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      required: ['cwd'],
      properties: {
        cwd: { type: 'string', description: 'Git 仓库根目录绝对路径' },
        taskId: TASK_ID_SCHEMA_PROP,
      },
    },
  },
  {
    name: 'git_diff',
    description: '查看白名单 Git 仓库的差异内容（支持 staged 与单文件过滤）。',
    annotations: {
      title: 'Git Diff',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      required: ['cwd'],
      properties: {
        cwd: { type: 'string', description: 'Git 仓库根目录绝对路径' },
        staged: { type: 'boolean', description: '是否查看暂存区差异', default: false },
        filePath: { type: 'string', description: '可选限定单文件路径' },
        taskId: TASK_ID_SCHEMA_PROP,
      },
    },
  },
  {
    name: 'write_file',
    description: '写入或覆盖白名单目录内的文件（自动创建父目录，严禁写入敏感文件）。',
    annotations: {
      title: 'Write File',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      required: ['path', 'content'],
      properties: {
        path: { type: 'string', description: '目标文件绝对路径' },
        content: { type: 'string', description: '完整文件内容' },
        taskId: TASK_ID_SCHEMA_PROP,
      },
    },
  },
  {
    name: 'edit_file',
    description: '对白名单目录内文件执行精确文本替换；匹配多处且未传 replaceAll: true 时拒绝修改。',
    annotations: {
      title: 'Edit File',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      required: ['path', 'target', 'replacement'],
      properties: {
        path: { type: 'string', description: '目标文件绝对路径' },
        target: { type: 'string', description: '待替换的精确原文片段' },
        replacement: { type: 'string', description: '替换后的新文本' },
        replaceAll: { type: 'boolean', description: '是否替换所有匹配项', default: false },
        taskId: TASK_ID_SCHEMA_PROP,
      },
    },
  },
  {
    name: 'run_command',
    description: '在白名单 cwd 内执行受安全策略约束的命令（如测试、构建、类型检查），带超时和输出截断。',
    annotations: {
      title: 'Run Command',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      required: ['command', 'cwd'],
      properties: {
        command: { type: 'string', description: '待执行的命令字符串' },
        cwd: { type: 'string', description: '工作目录（必须在 allowedRoots 内）' },
        timeoutMs: { type: 'integer', description: '超时时间毫秒，默认 30000，上限 120000' },
        taskId: TASK_ID_SCHEMA_PROP,
      },
    },
  },
  {
    name: 'report_task_result',
    description: '任务完成/失败/需人工接管时强制调用此工具，将结构化结果原子落盘至 .local/tasks/<taskId>.json。',
    annotations: {
      title: 'Report Task Result',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      required: ['taskId', 'status', 'summary'],
      properties: {
        taskId: { type: 'string', description: '派发指令中的唯一任务单号' },
        status: {
          type: 'string',
          enum: ['completed', 'failed', 'needs_human_action'],
          description: '任务终态',
        },
        summary: { type: 'string', description: '结果摘要与关键结论' },
        modifiedFiles: {
          type: 'array',
          items: { type: 'string' },
          description: '改动文件路径列表',
        },
        testResults: {
          type: 'object',
          description: '本地命令或测试实测结果',
        },
        notes: { type: 'string', description: '补充说明、风险提示或未决项' },
        idempotencyKey: { type: 'string', description: '可选幂等去重键，重复回传相同键时安全返回已保存结果' },
      },
    },
  },
];

/**
 * 创建绑定动态配置读取器与 tasksDir 的 Bridge 工具执行器。
 * 支持按 `args.taskId` 进行工作区作用域隔离、只读任务写拦截与独立心跳上报。
 * @param {{
 *   getConfig: () => object,
 *   tasksDir: string,
 *   resolveTaskContext?: (taskId: string) => (object | null),
 *   onTaskActivity?: (taskId: string, toolName: string) => void,
 *   onTaskReported?: (record: object, info: { lateReport: boolean, existingMeta: object | null }) => Promise<void> | void,
 * }} context
 */
export function createBridgeToolExecutor(context) {
  const { getConfig, tasksDir, resolveTaskContext, onTaskActivity, onTaskReported } = context;

  function readMetaFallback(taskId) {
    if (!tasksDir) return null;
    const metaFile = path.join(tasksDir, `${taskId}.meta.json`);
    if (!fs.existsSync(metaFile)) return null;
    try {
      const raw = fs.readFileSync(metaFile, 'utf8').trim();
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  function resolveScopedRootsAndEnforceMode(toolName, args, config) {
    const rawTaskId = typeof args?.taskId === 'string' ? args.taskId.trim() : '';
    if (!rawTaskId) {
      return { taskId: null, taskCtx: null };
    }
    const taskId = assertValidTaskId(rawTaskId);
    const taskCtx = (typeof resolveTaskContext === 'function' ? resolveTaskContext(taskId) : null)
      || readMetaFallback(taskId);

    if (taskCtx && taskCtx.mode === 'read_only' && READ_ONLY_FORBIDDEN_TOOLS.has(toolName)) {
      throw new SecurityError(
        `只读任务 (${taskId}, mode=read_only) 禁止调用写入或命令工具: ${toolName}`,
        'TASK_READ_ONLY_VIOLATION',
      );
    }

    return { taskId, taskCtx };
  }

  function assertScopedAllowedPath(targetPath, config, taskCtx, taskId) {
    const resolvedGlobal = assertAllowedPath(targetPath, config.allowedRoots);
    if (taskCtx && typeof taskCtx.allowedRoot === 'string' && taskCtx.allowedRoot.trim()) {
      try {
        return assertAllowedPath(targetPath, [taskCtx.allowedRoot]);
      } catch (err) {
        if (err instanceof SecurityError) {
          throw new SecurityError(
            `任务作用域越界：任务 ${taskId} 仅授权访问 ${taskCtx.allowedRoot}，拒绝访问 ${targetPath}`,
            err.code === 'PATH_SENSITIVE_BLOCKED' ? err.code : 'TASK_SCOPE_VIOLATION',
          );
        }
        throw err;
      }
    }
    return resolvedGlobal;
  }

  async function listDirectory(args, scope) {
    const config = getConfig();
    const dirPath = assertScopedAllowedPath(args?.path, config, scope.taskCtx, scope.taskId);
    const recursive = Boolean(args?.recursive);
    const maxEntries = Math.min(Math.max(Number(args?.maxEntries) || 200, 1), 2000);

    const entries = [];
    let truncated = false;

    function walk(currentDir, prefix = '') {
      if (entries.length >= maxEntries) {
        truncated = true;
        return;
      }
      const dirents = fs.readdirSync(currentDir, { withFileTypes: true });
      dirents.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of dirents) {
        if (entries.length >= maxEntries) {
          truncated = true;
          return;
        }
        if (isSensitiveSegment(entry.name)) {
          continue;
        }
        const relName = prefix ? `${prefix}/${entry.name}` : entry.name;
        const type = entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other';
        entries.push({ name: relName, type });
        if (recursive && entry.isDirectory() && entry.name !== 'node_modules') {
          walk(path.join(currentDir, entry.name), relName);
        }
      }
    }

    walk(dirPath);
    return { path: dirPath, entries, count: entries.length, truncated };
  }

  async function readFile(args, scope) {
    const config = getConfig();
    const filePath = assertScopedAllowedPath(args?.path, config, scope.taskCtx, scope.taskId);
    const content = fs.readFileSync(filePath, 'utf8');
    const lines = content.split(/\r?\n/);
    const totalLines = lines.length;

    const parseLineBound = (rawVal, name, defaultVal) => {
      if (rawVal === undefined || rawVal === null) {
        return defaultVal;
      }
      if (typeof rawVal === 'boolean' || (typeof rawVal === 'string' && !rawVal.trim())) {
        throw new Error(`无效行号范围: ${name}=${rawVal}`);
      }
      const num = typeof rawVal === 'number' ? rawVal : Number(rawVal);
      if (!Number.isInteger(num) || num < 1) {
        throw new Error(`无效行号范围: ${name} 必须为 >= 1 的整数，实际为 ${rawVal}`);
      }
      return num;
    };

    const startLine = parseLineBound(args?.startLine, 'startLine', 1);
    const requestedEndLine = parseLineBound(args?.endLine, 'endLine', totalLines);
    if (requestedEndLine < startLine) {
      throw new Error(`无效行号范围: startLine=${startLine}, endLine=${requestedEndLine}`);
    }
    const endLine = Math.min(totalLines, requestedEndLine);
    if (endLine < startLine) {
      throw new Error(`无效行号范围: startLine=${startLine}, endLine=${endLine}`);
    }

    const slice = lines.slice(startLine - 1, endLine).join('\n');
    return {
      path: filePath,
      startLine,
      endLine,
      totalLines,
      content: slice,
    };
  }

  async function searchFiles(args, scope) {
    const config = getConfig();
    const rootDir = assertScopedAllowedPath(args?.root, config, scope.taskCtx, scope.taskId);
    const query = args?.query;
    if (typeof query !== 'string' || !query.length) {
      throw new Error('query 必须为非空字符串');
    }

    const isRegex = Boolean(args?.isRegex);
    const maxResults = Math.min(Math.max(Number(args?.maxResults) || 100, 1), 500);
    const matcher = isRegex ? new RegExp(query, 'i') : null;
    const lowerQuery = query.toLowerCase();

    const matches = [];
    let truncated = false;

    function walk(currentDir) {
      if (matches.length >= maxResults) {
        truncated = true;
        return;
      }
      const dirents = fs.readdirSync(currentDir, { withFileTypes: true });
      for (const entry of dirents) {
        if (matches.length >= maxResults) {
          truncated = true;
          return;
        }
        if (isSensitiveSegment(entry.name) || entry.name === 'node_modules') {
          continue;
        }
        const full = path.join(currentDir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile()) {
          let stat;
          try {
            stat = fs.statSync(full);
          } catch {
            continue;
          }
          if (stat.size > 1024 * 1024) continue;
          let text;
          try {
            text = fs.readFileSync(full, 'utf8');
          } catch {
            continue;
          }
          if (text.includes('\0')) continue;
          const lines = text.split(/\r?\n/);
          for (let i = 0; i < lines.length; i += 1) {
            const line = lines[i];
            const hit = matcher ? matcher.test(line) : line.toLowerCase().includes(lowerQuery);
            if (hit) {
              matches.push({
                path: full,
                line: i + 1,
                text: line.slice(0, 300),
              });
              if (matches.length >= maxResults) {
                truncated = true;
                return;
              }
            }
          }
        }
      }
    }

    walk(rootDir);
    return { root: rootDir, query, matches, count: matches.length, truncated };
  }

  async function gitStatus(args, scope) {
    const config = getConfig();
    const cwd = assertScopedAllowedPath(args?.cwd, config, scope.taskCtx, scope.taskId);
    const { stdout, stderr } = await execFileAsync('git', ['status', '--short', '--branch', '--untracked-files=all'], {
      cwd,
      timeout: 15_000,
      windowsHide: true,
    });
    return { cwd, stdout, stderr };
  }

  async function gitDiff(args, scope) {
    const config = getConfig();
    const cwd = assertScopedAllowedPath(args?.cwd, config, scope.taskCtx, scope.taskId);
    const gitArgs = ['diff'];
    if (args?.staged) gitArgs.push('--staged');
    if (args?.filePath) {
      const safeFile = assertScopedAllowedPath(args.filePath, config, scope.taskCtx, scope.taskId);
      gitArgs.push('--', safeFile);
    }
    const { stdout, stderr } = await execFileAsync('git', gitArgs, {
      cwd,
      timeout: 15_000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    });
    const out = truncateOutput(stdout);
    return { cwd, stdout: out.text, truncated: out.truncated, stderr };
  }

  async function writeFile(args, scope) {
    const config = getConfig();
    const filePath = assertScopedAllowedPath(args?.path, config, scope.taskCtx, scope.taskId);
    if (typeof args?.content !== 'string') {
      throw new Error('content 必须为字符串');
    }
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, args.content, 'utf8');
    return {
      path: filePath,
      bytes: Buffer.byteLength(args.content, 'utf8'),
      lines: args.content.split(/\r?\n/).length,
      written: true,
    };
  }

  async function editFile(args, scope) {
    const config = getConfig();
    const filePath = assertScopedAllowedPath(args?.path, config, scope.taskCtx, scope.taskId);
    const target = args?.target;
    const replacement = args?.replacement;
    const replaceAll = Boolean(args?.replaceAll);

    if (typeof target !== 'string' || target.length === 0) {
      throw new Error('target 必须为非空字符串');
    }
    if (typeof replacement !== 'string') {
      throw new Error('replacement 必须为字符串');
    }

    const original = fs.readFileSync(filePath, 'utf8');
    const parts = original.split(target);
    const occurrences = parts.length - 1;

    if (occurrences === 0) {
      throw new Error('未找到匹配的 target 文本，无法执行替换');
    }
    if (occurrences > 1 && !replaceAll) {
      throw new Error(`target 在文件中匹配到 ${occurrences} 处，请传入 replaceAll: true 或提供更精确的上下文`);
    }

    const updated = replaceAll
      ? parts.join(replacement)
      : `${parts[0]}${replacement}${original.slice(parts[0].length + target.length)}`;

    fs.writeFileSync(filePath, updated, 'utf8');
    return {
      path: filePath,
      occurrences,
      replaced: replaceAll ? occurrences : 1,
    };
  }

  async function runCommand(args, scope) {
    const config = getConfig();
    const cwd = assertScopedAllowedPath(args?.cwd, config, scope.taskCtx, scope.taskId);
    const command = assertSafeCommand(args?.command, config.extraBlockedPatterns);

    const requestedTimeout = Number.parseInt(args?.timeoutMs, 10);
    const timeoutMs = Number.isFinite(requestedTimeout)
      ? Math.min(Math.max(requestedTimeout, 500), MAX_COMMAND_TIMEOUT_MS)
      : DEFAULT_COMMAND_TIMEOUT_MS;

    const startedAt = Date.now();
    return await new Promise((resolve) => {
      const child = spawn(command, {
        cwd,
        shell: true,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const stdoutChunks = [];
      const stderrChunks = [];
      let stdoutLen = 0;
      let stderrLen = 0;
      let timedOut = false;
      const capBytes = MAX_COMMAND_OUTPUT_BYTES * 2;

      child.stdout.on('data', (chunk) => {
        if (stdoutLen < capBytes) {
          stdoutChunks.push(chunk);
          stdoutLen += chunk.length;
        }
      });

      child.stderr.on('data', (chunk) => {
        if (stderrLen < capBytes) {
          stderrChunks.push(chunk);
          stderrLen += chunk.length;
        }
      });

      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGTERM');
        } catch {
          // 忽略终止异常
        }
      }, timeoutMs);

      child.on('error', (err) => {
        clearTimeout(timer);
        resolve({
          cwd,
          command,
          exitCode: -1,
          timedOut,
          durationMs: Date.now() - startedAt,
          stdout: '',
          stderr: err.message,
          truncated: false,
        });
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        const rawOut = Buffer.concat(stdoutChunks).toString('utf8');
        const rawErr = Buffer.concat(stderrChunks).toString('utf8');
        const out = truncateOutput(rawOut);
        const err = truncateOutput(rawErr);
        resolve({
          cwd,
          command,
          exitCode: typeof code === 'number' ? code : (timedOut ? 124 : -1),
          timedOut,
          durationMs: Date.now() - startedAt,
          stdout: out.text,
          stderr: err.text,
          truncated: out.truncated || err.truncated,
        });
      });
    });
  }

  async function reportTaskResult(args) {
    const taskId = assertValidTaskId(args?.taskId);
    const status = args?.status;
    if (!ALLOWED_TASK_STATUSES.has(status)) {
      throw new Error(`无效的任务终态 status: ${status}`);
    }
    const summary = args?.summary;
    if (typeof summary !== 'string' || !summary.trim()) {
      throw new Error('summary 必须为非空字符串');
    }
    const idempotencyKey = typeof args?.idempotencyKey === 'string' && args.idempotencyKey.trim()
      ? args.idempotencyKey.trim()
      : null;

    const readJsonIfExists = (filePath) => {
      if (!fs.existsSync(filePath)) return null;
      try {
        const raw = fs.readFileSync(filePath, 'utf8');
        return raw.trim() ? JSON.parse(raw) : null;
      } catch {
        return null;
      }
    };

    const metaFile = path.join(tasksDir, `${taskId}.meta.json`);
    const targetFile = path.join(tasksDir, `${taskId}.json`);
    const reportLockPath = path.join(tasksDir, `${taskId}.report.lock`);

    const outcome = withFileLockSync(reportLockPath, () => {
      const existingResult = readJsonIfExists(targetFile);
      if (existingResult) {
        if (
          existingResult.status === TASK_STATES.COMPLETED
          || (idempotencyKey && existingResult.idempotencyKey === idempotencyKey)
        ) {
          return {
            idempotentHit: true,
            response: {
              saved: true,
              alreadySaved: true,
              idempotent: true,
              taskId,
              status: existingResult.status,
              taskFile: targetFile,
              reportedAt: existingResult.reportedAt || null,
            },
          };
        }
        if (ALLOWED_TASK_STATUSES.has(existingResult.status)) {
          const err = new Error(`任务 ${taskId} 结果已落盘并处于终态 (${existingResult.status})，拒绝重复覆写`);
          err.code = 'TASK_ALREADY_TERMINAL';
          throw err;
        }
      }

      const existingMeta = readJsonIfExists(metaFile);
      let isLateRecovery = false;
      if (existingMeta) {
        if (existingMeta.status === TASK_STATES.CANCELLED || existingMeta.cancelled === true) {
          // 人工已取消的任务严禁覆盖，仅旁路留存 .late.json 供审计
          try {
            writeJsonAtomic(path.join(tasksDir, `${taskId}.late.json`), {
              taskId,
              status,
              summary: summary.trim(),
              modifiedFiles: Array.isArray(args?.modifiedFiles)
                ? args.modifiedFiles.filter((f) => typeof f === 'string')
                : [],
              testResults: args?.testResults ?? null,
              notes: typeof args?.notes === 'string' ? args.notes : '',
              reportedAt: new Date().toISOString(),
              ignoredReason: 'task_cancelled',
            });
          } catch {
            // 忽略旁路审计写入失败
          }
          const err = new Error(`任务 ${taskId} 已被人工取消 (${existingMeta.status})，拒绝覆写终态`);
          err.code = 'TASK_ALREADY_TERMINAL';
          throw err;
        }

        isLateRecovery = status === TASK_STATES.COMPLETED && isRecoverableFailedRecord(existingMeta);
        if (!isLateRecovery && ALLOWED_TASK_STATUSES.has(existingMeta.status)) {
          const err = new Error(`任务 ${taskId} 已处于终态 (${existingMeta.status})，拒绝迟到回传覆写`);
          err.code = 'TASK_ALREADY_TERMINAL';
          throw err;
        }
      }

      const record = {
        taskId,
        status,
        summary: summary.trim(),
        modifiedFiles: Array.isArray(args?.modifiedFiles)
          ? args.modifiedFiles.filter((f) => typeof f === 'string')
          : [],
        testResults: args?.testResults ?? null,
        notes: typeof args?.notes === 'string' ? args.notes : '',
        recoverySource: isLateRecovery ? 'late_bridge_tool' : 'bridge_tool',
        verifiedByTool: true,
        ...(isLateRecovery ? { lateReport: true } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}),
        reportedAt: new Date().toISOString(),
      };

      writeJsonAtomic(targetFile, record);

      if (isLateRecovery && existingMeta) {
        const updatedMeta = transitionTaskState(
          existingMeta,
          TASK_STATES.COMPLETED,
          'late_bridge_reported',
          { allowLateRecovery: true },
        );
        updatedMeta.recoverySource = 'late_bridge_tool';
        updatedMeta.verifiedByTool = true;
        updatedMeta.lateReport = true;
        writeJsonAtomic(metaFile, updatedMeta);
      }

      return {
        idempotentHit: false,
        record,
        isLateRecovery,
        existingMeta,
        response: {
          saved: true,
          taskId,
          status,
          ...(isLateRecovery ? { lateReport: true, recoverySource: 'late_bridge_tool' } : {}),
          taskFile: targetFile,
          reportedAt: record.reportedAt,
        },
      };
    });

    if (!outcome.idempotentHit && typeof onTaskReported === 'function') {
      try {
        await onTaskReported(outcome.record, {
          lateReport: outcome.isLateRecovery,
          existingMeta: outcome.existingMeta,
        });
      } catch {
        // 回调通知异常不阻断工具返回已落盘结果
      }
    }

    return outcome.response;
  }

  const handlers = {
    list_directory: listDirectory,
    read_file: readFile,
    search_files: searchFiles,
    git_status: gitStatus,
    git_diff: gitDiff,
    write_file: writeFile,
    edit_file: editFile,
    run_command: runCommand,
    report_task_result: reportTaskResult,
  };

  /**
   * 按工具名执行 Bridge 工具。
   * @param {string} toolName
   * @param {object} args
   */
  return async function executeTool(toolName, args) {
    const fn = handlers[toolName];
    if (!fn) {
      const err = new Error(`未知 Bridge 工具: ${toolName}`);
      err.code = 'UNKNOWN_TOOL';
      throw err;
    }
    const safeArgs = args || {};
    const config = getConfig();
    const scope = resolveScopedRootsAndEnforceMode(toolName, safeArgs, config);
    if (scope.taskId && typeof onTaskActivity === 'function') {
      onTaskActivity(scope.taskId, toolName);
    }
    const result = await fn(safeArgs, scope);
    if (scope.taskId && typeof onTaskActivity === 'function') {
      onTaskActivity(scope.taskId, toolName);
    }
    return result;
  };
}
