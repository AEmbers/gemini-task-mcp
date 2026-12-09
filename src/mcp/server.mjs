#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadOrInitConfig, saveConfigPatch, updateAllowedRootsAtomic } from '../bridge/config.mjs';
import { isPidAlive, withFileLock } from '../bridge/lock.mjs';
import { createSchedulerClient, readTaskHeartbeatMs } from '../bridge/scheduler.mjs';
import { detectCloudflared, probeTunnelHealth, validateTunnelUrl } from '../bridge/tunnel.mjs';
import {
  ConcurrencyGuard,
  detectEgoBrowser,
  dispatchViaEgoBrowser,
  HUMAN_ACTION_GUIDANCE,
  probeGeminiTabWaitingState,
  WAITING_STATE_REASONS,
} from '../dispatcher/ego-driver.mjs';
import {
  buildDispatchPrompt,
  createTaskRecord,
  readTaskBundle,
  saveTaskMeta,
  TASK_STATES,
  TERMINAL_STATES,
  transitionTaskState,
} from '../dispatcher/protocol.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '../..');
const BRIDGE_ENTRY = path.join(PROJECT_ROOT, 'src', 'bridge', 'server.mjs');

const SERVER_NAME = 'gemini-task';
const SERVER_VERSION = '0.2.0';

/** 默认等待任务落盘超时毫秒数（15 分钟） */
export const DEFAULT_WAIT_TIMEOUT_MS = 900_000;
/** 单次派单可配置的最大基础等待超时毫秒数（30 分钟） */
export const MAX_WAIT_TIMEOUT_MS = 1_800_000;
/** 检测到 Bridge 活跃调用后的续命窗口（5 分钟） */
export const DEFAULT_ACTIVITY_EXTEND_MS = 300_000;
/** 含自动续命在内的兜底总超时上限（30 分钟） */
export const DEFAULT_MAX_TOTAL_TIMEOUT_MS = 1_800_000;
/** 任务静默多久后开始只读巡检网页端权限弹窗（45 秒） */
export const DEFAULT_STALE_PROBE_DELAY_MS = 45_000;
/** 首次巡检后再次复查的间隔（30 秒） */
export const DEFAULT_STALE_PROBE_INTERVAL_MS = 30_000;

/** MCP 工具列表定义 */
export const MCP_TOOLS = [
  {
    name: 'gemini_ultra_doctor',
    description: '自检 Node.js 环境、本地 Bridge 健康状态、公网隧道（cloudflared / tunnelUrl）、白名单目录与 ego-browser.exe 可用性。',
    inputSchema: {
      type: 'object',
      properties: {
        probeTunnel: {
          type: 'boolean',
          description: '是否对已配置的 tunnelUrl 发起公网 /health 连通性探测，默认 true',
          default: true,
        },
      },
    },
  },
  {
    name: 'gemini_ultra_bridge_control',
    description: '控制本地受控 Bridge 服务与配置（查看状态、启停后台进程、查看审计日志尾部、配置 allowedRoots / tunnelUrl）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'start', 'stop', 'audit_tail', 'configure_roots', 'add_roots', 'remove_roots'],
          description: '管理动作（支持原子增量 add_roots / remove_roots 与 configure_roots）',
        },
        allowedRoots: {
          type: 'array',
          items: { type: 'string' },
          description: '目录白名单路径列表（configure_roots / add_roots / remove_roots 时生效）',
        },
        merge: {
          type: 'boolean',
          description: '仅 configure_roots 时生效：为 true 时在跨进程文件锁保护下与已有白名单原子合并，不覆盖其他工作区',
          default: false,
        },
        tunnelUrl: {
          type: 'string',
          description: '可选同步更新公网 HTTPS 隧道域名（configure_roots / add_roots 时生效）',
        },
        bridgeDisplayName: {
          type: 'string',
          description: '可选同步更新 Gemini 关联应用显示名称（如 Gemini Task）',
        },
        lines: {
          type: 'integer',
          description: '当 action 为 audit_tail 时返回的最近日志条数，默认 20',
          default: 20,
        },
      },
    },
  },
  {
    name: 'gemini_ultra_dispatch',
    description: '创建标准派单任务单并通过 ego-browser 投递到 Google AI Ultra 网页端（跨进程弹性并发默认 5 / 动态最高 9 / 超限 FIFO 排队），等待或异步监听 .local/tasks/<taskId>.json 结果；任务静默后会只读巡检网页端权限弹窗/等待输入并自动移交人工。',
    inputSchema: {
      type: 'object',
      required: ['allowedRoot', 'goal'],
      properties: {
        allowedRoot: {
          type: 'string',
          description: '本次任务授权的工作区根目录（必须在 Bridge allowedRoots 白名单内）',
        },
        goal: {
          type: 'string',
          description: '清晰具体的任务目标与约束描述',
        },
        mode: {
          type: 'string',
          enum: ['read_only', 'read_write'],
          description: '只读调研或受控读写模式，默认 read_only',
          default: 'read_only',
        },
        acceptanceCriteria: {
          type: 'array',
          items: { type: 'string' },
          description: '明确验收标准清单',
        },
        contextFiles: {
          type: 'array',
          items: { type: 'string' },
          description: '建议优先阅读的文件路径列表',
        },
        async: {
          type: 'boolean',
          description: '是否异步投递后立即返回 taskId（后台监听结果落盘），默认 false',
          default: false,
        },
        waitTimeoutMs: {
          type: 'integer',
          description: '同步等待结果落盘基础超时毫秒数，默认 900000（15 分钟），且只要本地 Bridge 仍有活跃工具调用将自动续命（最长 30 分钟）',
          default: 900000,
        },
        dryRun: {
          type: 'boolean',
          description: '仅生成协议与任务单而不实际拉起 ego-browser（用于调试或联调验证），默认 false',
          default: false,
        },
      },
    },
  },
  {
    name: 'gemini_ultra_status',
    description: '查询指定任务（或最近任务列表）当前状态与本地 Bridge .local/audit.jsonl 关联审计轨迹；卡在网页端 MCP 权限弹窗/等待输入时返回 needsHumanAction、toolName 与 waitingStateAlerts。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: '任务单号；留空则列出最近任务' },
        auditLimit: { type: 'integer', description: '附加返回的最近审计条数，默认 20', default: 20 },
      },
    },
  },
  {
    name: 'gemini_ultra_result',
    description: '读取 .local/tasks/<taskId>.json 中由 Bridge report_task_result 落盘的结构化任务结果。',
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      properties: {
        taskId: { type: 'string', description: '任务单号' },
      },
    },
  },
];

function logStderr(msg) {
  process.stderr.write(`[${SERVER_NAME}] ${msg}\n`);
}

function mcpTextResult(payload, isError = false) {
  const res = {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  };
  if (isError) res.isError = true;
  return res;
}

/**
 * 探测本地 Bridge `/health`。
 */
async function probeLocalBridge(host, port, timeoutMs = 2000) {
  const url = `http://${host}:${port}/health`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    const data = await res.json();
    return { reachable: res.ok && Boolean(data?.ok), url, status: res.status, data };
  } catch (err) {
    return { reachable: false, url, error: err.message };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 从 `.local/audit.jsonl` 文件尾部按块（32KB 起步按需倍增）逆向读取末尾 N 条结构化记录，
 * 避免大日志文件全量读入内存。
 */
export function readAuditTail(auditLogPath, limit = 20) {
  const safeLimit = Math.max(1, Math.min(Number(limit) || 20, 200));
  let stat;
  try {
    stat = fs.statSync(auditLogPath);
  } catch {
    return [];
  }
  if (!stat.isFile() || stat.size === 0) {
    return [];
  }

  const fd = fs.openSync(auditLogPath, 'r');
  try {
    let pos = stat.size;
    let chunkSize = 32 * 1024;
    const chunks = [];
    let selectedLines = [];

    while (pos > 0) {
      const readLen = Math.min(chunkSize, pos);
      const start = pos - readLen;
      const buf = Buffer.allocUnsafe(readLen);
      fs.readSync(fd, buf, 0, readLen, start);
      chunks.unshift(buf);
      pos = start;

      const text = Buffer.concat(chunks).toString('utf8');
      let searchText = text;
      if (pos > 0) {
        const firstNl = text.indexOf('\n');
        if (firstNl === -1) {
          chunkSize = Math.min(chunkSize * 2, 1024 * 1024);
          continue;
        }
        searchText = text.slice(firstNl + 1);
      }

      const nonEmptyLines = searchText.split(/\r?\n/).filter((l) => l.trim().length > 0);
      if (nonEmptyLines.length >= safeLimit || pos === 0) {
        selectedLines = nonEmptyLines.slice(-safeLimit);
        break;
      }

      chunkSize = Math.min(chunkSize * 2, 1024 * 1024);
    }

    return selectedLines.map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return { raw: line };
      }
    });
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 根据最近一次 Bridge 活动时间戳计算当前有效截止时间（支持活跃自动续命且受硬上限约束）。
 * @param {{
 *   startedAtMs: number,
 *   currentDeadlineMs: number,
 *   lastActivityMs: number | null | undefined,
 *   activityExtendMs: number,
 *   hardMaxDeadlineMs: number
 * }} params
 * @returns {number}
 */
export function computeEffectiveDeadline({
  startedAtMs,
  currentDeadlineMs,
  lastActivityMs,
  activityExtendMs,
  hardMaxDeadlineMs,
}) {
  const cappedCurrent = Math.min(hardMaxDeadlineMs, currentDeadlineMs);
  if (
    Number.isFinite(lastActivityMs) &&
    lastActivityMs > startedAtMs &&
    Number.isFinite(activityExtendMs) &&
    activityExtendMs > 0
  ) {
    return Math.min(hardMaxDeadlineMs, Math.max(cappedCurrent, lastActivityMs + activityExtendMs));
  }
  return cappedCurrent;
}

function readFileMtimeMsSafe(filePath) {
  if (typeof filePath !== 'string' || !filePath) return null;
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * 等待 `.local/tasks/<taskId>.json` 落盘，并支持基于 Bridge 审计活动时间的自动续命，
 * 以及任务静默后的**只读**网页端等待状态巡检（权限弹窗 / 等待输入 / 登录 / CAPTCHA）。
 *
 * 巡检时序不变量：
 * - 任务持续有该 taskId 专属心跳（Bridge 工具调用）时，绝不触发任何巡检（0 次开销）；
 * - 静默超过 `staleProbeDelayMs` 后首次巡检，之后每 `staleProbeIntervalMs` 复查一次；
 * - 一旦命中 `needs_human_action`，立即提前结束等待并返回该状态，不再死等总超时。
 *
 * @param {string} tasksDir
 * @param {string} taskId
 * @param {number} timeoutMs
 * @param {number} [pollIntervalMs=1500]
 * @param {{
 *   auditLogPath?: string,
 *   getLastActivityMs?: () => (number | null | undefined),
 *   activityExtendMs?: number,
 *   maxTotalTimeoutMs?: number,
 *   now?: () => number,
 *   probeWaitingState?: () => Promise<object> | object,
 *   staleProbeDelayMs?: number,
 *   staleProbeIntervalMs?: number,
 * }} [options]
 */
export async function waitForTaskResultFile(tasksDir, taskId, timeoutMs, pollIntervalMs = 1500, options = {}) {
  const nowFn = typeof options?.now === 'function' ? options.now : Date.now;
  const startedAtMs = nowFn();
  const maxTotalTimeoutMs = Number.isFinite(options?.maxTotalTimeoutMs) && options.maxTotalTimeoutMs > 0
    ? Math.max(timeoutMs, options.maxTotalTimeoutMs)
    : Math.max(timeoutMs, DEFAULT_MAX_TOTAL_TIMEOUT_MS);
  const activityExtendMs = Number.isFinite(options?.activityExtendMs) && options.activityExtendMs >= 0
    ? options.activityExtendMs
    : DEFAULT_ACTIVITY_EXTEND_MS;
  const staleProbeDelayMs = Number.isFinite(options?.staleProbeDelayMs) && options.staleProbeDelayMs >= 0
    ? options.staleProbeDelayMs
    : DEFAULT_STALE_PROBE_DELAY_MS;
  const staleProbeIntervalMs = Number.isFinite(options?.staleProbeIntervalMs) && options.staleProbeIntervalMs >= 0
    ? options.staleProbeIntervalMs
    : DEFAULT_STALE_PROBE_INTERVAL_MS;
  const probeWaitingState = typeof options?.probeWaitingState === 'function' ? options.probeWaitingState : null;
  let lastProbeAtMs = null;

  const hardMaxDeadlineMs = startedAtMs + maxTotalTimeoutMs;
  let deadline = Math.min(hardMaxDeadlineMs, startedAtMs + timeoutMs);

  const getLastActivityMs = typeof options?.getLastActivityMs === 'function'
    ? options.getLastActivityMs
    : () => {
        const hb = readTaskHeartbeatMs(tasksDir, taskId);
        if (hb !== null) return hb;
        return options?.auditLogPath ? readFileMtimeMsSafe(options.auditLogPath) : null;
      };

  while (nowFn() < deadline) {
    const bundle = readTaskBundle(tasksDir, taskId);
    if (bundle.result) {
      return bundle.result;
    }
    const lastActivityMs = await Promise.resolve(getLastActivityMs());
    deadline = computeEffectiveDeadline({
      startedAtMs,
      currentDeadlineMs: deadline,
      lastActivityMs,
      activityExtendMs,
      hardMaxDeadlineMs,
    });
    if (nowFn() >= deadline) {
      break;
    }

    if (probeWaitingState) {
      const currentMs = nowFn();
      const idleSinceMs = Math.max(startedAtMs, Number.isFinite(lastActivityMs) ? Number(lastActivityMs) : 0);
      const idleMs = currentMs - idleSinceMs;
      const shouldProbe = idleMs >= staleProbeDelayMs
        && (lastProbeAtMs === null || currentMs - lastProbeAtMs >= staleProbeIntervalMs);
      if (shouldProbe) {
        lastProbeAtMs = currentMs;
        let probeResult = null;
        try {
          probeResult = await probeWaitingState();
        } catch {
          probeResult = null;
        }
        if (probeResult && typeof probeResult === 'object' && probeResult.waiting === true) {
          const reason = probeResult.reason || WAITING_STATE_REASONS.MCP_TOOL_PERMISSION_REQUIRED;
          return {
            status: TASK_STATES.NEEDS_HUMAN_ACTION,
            reason,
            toolName: probeResult.toolName || null,
            url: probeResult.url || null,
            spaceId: probeResult.spaceId || null,
            tabTargetId: probeResult.tabTargetId || null,
            message: probeResult.message || HUMAN_ACTION_GUIDANCE,
            handedOff: Boolean(probeResult.handedOff),
            waitingState: probeResult,
            source: 'tab_waiting_probe',
          };
        }
      }
    }

    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }
  return null;
}

/**
 * 创建可独立测试的 MCP 请求处理器实例。
 * @param {{ projectRoot?: string, configPath?: string, concurrencyGuard?: ConcurrencyGuard, useBridgeHttp?: boolean }} [options]
 */
export function createMcpServerCore(options = {}) {
  const projectRoot = options.projectRoot || PROJECT_ROOT;
  const configPath = options.configPath;
  const legacyGuard = options.concurrencyGuard || null;
  const dispatchDriver = typeof options.dispatchDriver === 'function' ? options.dispatchDriver : dispatchViaEgoBrowser;
  const minWaitTimeoutMs = Number.isFinite(options.minWaitTimeoutMs) && options.minWaitTimeoutMs > 0
    ? options.minWaitTimeoutMs
    : 1000;
  const pollIntervalMs = Number.isFinite(options.pollIntervalMs) && options.pollIntervalMs > 0
    ? options.pollIntervalMs
    : 1500;

  function buildSchedulerClient() {
    const { paths } = loadOrInitConfig({ projectRoot, configPath });
    return createSchedulerClient({
      getConfig: () => loadOrInitConfig({ projectRoot, configPath }).config,
      paths,
      useBridgeHttp: options.useBridgeHttp !== false,
    });
  }

  async function handleDoctor(args = {}) {
    const { config, paths } = loadOrInitConfig({ projectRoot, configPath });
    const localBridge = await probeLocalBridge(config.host, config.port);
    const cloudflared = detectCloudflared();
    const tunnelCheck = validateTunnelUrl(config.tunnelUrl);
    const shouldProbeTunnel = args?.probeTunnel !== false;
    const tunnelProbe = shouldProbeTunnel && tunnelCheck.valid
      ? await probeTunnelHealth(tunnelCheck.normalizedUrl)
      : null;

    const rootsStatus = config.allowedRoots.map((root) => ({
      path: root,
      exists: fs.existsSync(root),
    }));
    const egoBrowser = detectEgoBrowser();
    const schedulerClient = buildSchedulerClient();
    const schedStatus = await schedulerClient.getStatus();

    const warnings = [];
    if (!localBridge.reachable) warnings.push('本地 Bridge 未运行，可使用 gemini_ultra_bridge_control(action="start") 启动。');
    if (rootsStatus.length === 0) warnings.push('尚未配置 allowedRoots 白名单目录。');
    if (!tunnelCheck.valid) warnings.push(`公网隧道待配置：${tunnelCheck.reason}`);
    if (!egoBrowser.installed) warnings.push(`未检测到 ego-browser.exe: ${egoBrowser.binPath}`);

    return mcpTextResult({
      ok: warnings.length === 0,
      nodeVersion: process.version,
      projectRoot,
      configPath: paths.configPath,
      tokenConfigured: Boolean(config.token && config.token.length >= 16),
      bridgeDisplayName: config.bridgeDisplayName,
      localBridge,
      tunnel: {
        cloudflared,
        config: tunnelCheck,
        remoteHealth: tunnelProbe,
      },
      allowedRoots: rootsStatus,
      egoBrowser,
      concurrency: {
        ...schedStatus,
        maxConcurrency: schedStatus.effectiveLimit,
      },
      warnings,
    });
  }

  async function handleBridgeControl(args = {}) {
    const action = args?.action;
    const { config, paths } = loadOrInitConfig({ projectRoot, configPath });

    if (action === 'status') {
      const health = await probeLocalBridge(config.host, config.port);
      const pidInfo = fs.existsSync(paths.pidPath)
        ? JSON.parse(fs.readFileSync(paths.pidPath, 'utf8'))
        : null;
      return mcpTextResult({
        running: health.reachable,
        health,
        pidInfo,
        configPath: paths.configPath,
        allowedRoots: config.allowedRoots,
        tunnelUrl: config.tunnelUrl,
        bridgeDisplayName: config.bridgeDisplayName,
      });
    }

    if (action === 'start') {
      const existing = await probeLocalBridge(config.host, config.port);
      if (existing.reachable) {
        return mcpTextResult({ started: false, alreadyRunning: true, health: existing });
      }

      return await withFileLock(
        paths.bridgeStartLockPath,
        async () => {
          const secondProbe = await probeLocalBridge(config.host, config.port, 1000);
          if (secondProbe.reachable) {
            return mcpTextResult({ started: false, alreadyRunning: true, health: secondProbe });
          }

          if (fs.existsSync(paths.pidPath)) {
            try {
              const pidData = JSON.parse(fs.readFileSync(paths.pidPath, 'utf8'));
              const existingPid = Number(pidData?.pid);
              if (isPidAlive(existingPid) && existingPid !== process.pid) {
                const waitDeadline = Date.now() + 3000;
                while (Date.now() < waitDeadline) {
                  const p = await probeLocalBridge(config.host, config.port, 600);
                  if (p.reachable) {
                    return mcpTextResult({ started: false, alreadyRunning: true, pid: existingPid, health: p });
                  }
                  await new Promise((r) => setTimeout(r, 150));
                }
              } else {
                fs.unlinkSync(paths.pidPath);
              }
            } catch {
              try {
                fs.unlinkSync(paths.pidPath);
              } catch {
                // 忽略陈旧 pid 清理失败
              }
            }
          }

          fs.mkdirSync(paths.localDir, { recursive: true });
          const logFd = fs.openSync(paths.bridgeLogPath, 'a');
          const child = spawn(process.execPath, [BRIDGE_ENTRY], {
            cwd: projectRoot,
            detached: true,
            windowsHide: true,
            stdio: ['ignore', logFd, logFd],
            env: {
              ...process.env,
              GEMINI_ULTRA_LOCAL_DIR: paths.localDir,
              GEMINI_ULTRA_CONFIG_PATH: paths.configPath,
            },
          });
          child.unref();
          fs.closeSync(logFd);

          const deadline = Date.now() + 5000;
          while (Date.now() < deadline) {
            const probe = await probeLocalBridge(config.host, config.port, 800);
            if (probe.reachable) {
              return mcpTextResult({ started: true, pid: child.pid, health: probe });
            }
            await new Promise((r) => setTimeout(r, 200));
          }

          return mcpTextResult({
            started: false,
            pid: child.pid,
            error: `Bridge 在 5 秒内未响应 /health，请检查日志 ${paths.bridgeLogPath}`,
          }, true);
        },
        { timeoutMs: 15_000, staleMs: 15_000 },
      );
    }

    if (action === 'stop') {
      if (!fs.existsSync(paths.pidPath)) {
        const probe = await probeLocalBridge(config.host, config.port, 800);
        return mcpTextResult({
          stopped: !probe.reachable,
          message: probe.reachable
            ? '未找到 bridge.pid，但端口仍在监听，可能由外部终端手动启动'
            : 'Bridge 当前未在运行',
        }, probe.reachable);
      }

      const pidData = JSON.parse(fs.readFileSync(paths.pidPath, 'utf8'));
      const pid = Number(pidData?.pid);
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 'SIGTERM');
        } catch (err) {
          if (err.code !== 'ESRCH') {
            return mcpTextResult({ stopped: false, pid, error: err.message }, true);
          }
        }
      }
      try {
        fs.unlinkSync(paths.pidPath);
      } catch {
        // 忽略清理失败
      }
      return mcpTextResult({ stopped: true, pid });
    }

    if (action === 'audit_tail') {
      const limit = Number.parseInt(args?.lines, 10) || 20;
      const entries = readAuditTail(paths.auditLogPath, limit);
      return mcpTextResult({
        auditLogPath: paths.auditLogPath,
        count: entries.length,
        entries,
      });
    }

    if (action === 'configure_roots' || action === 'add_roots' || action === 'remove_roots') {
      const nextRoots = Array.isArray(args?.allowedRoots) ? args.allowedRoots : undefined;
      if (nextRoots && action !== 'remove_roots') {
        for (const root of nextRoots) {
          if (!fs.existsSync(path.resolve(root))) {
            return mcpTextResult({ error: `目录不存在: ${root}` }, true);
          }
        }
      }

      if (action === 'add_roots' || action === 'remove_roots' || args?.merge === true) {
        const atomicAction = action === 'remove_roots' ? 'remove' : 'add';
        const updated = updateAllowedRootsAtomic(
          {
            action: atomicAction,
            roots: nextRoots || [],
            ...(typeof args?.tunnelUrl === 'string' ? { tunnelUrl: args.tunnelUrl } : {}),
            ...(typeof args?.bridgeDisplayName === 'string' ? { bridgeDisplayName: args.bridgeDisplayName } : {}),
          },
          { projectRoot, configPath },
        );
        return mcpTextResult({
          updated: true,
          action,
          configPath: paths.configPath,
          allowedRoots: updated.allowedRoots,
          tunnelUrl: updated.tunnelUrl,
          bridgeDisplayName: updated.bridgeDisplayName,
        });
      }

      const patch = {};
      if (nextRoots) patch.allowedRoots = nextRoots;
      if (typeof args?.tunnelUrl === 'string') patch.tunnelUrl = args.tunnelUrl;
      if (typeof args?.bridgeDisplayName === 'string') patch.bridgeDisplayName = args.bridgeDisplayName;

      const updated = saveConfigPatch(patch, { projectRoot, configPath });
      return mcpTextResult({
        updated: true,
        action,
        configPath: paths.configPath,
        allowedRoots: updated.allowedRoots,
        tunnelUrl: updated.tunnelUrl,
        bridgeDisplayName: updated.bridgeDisplayName,
      });
    }

    return mcpTextResult({ error: `不支持的 action: ${action}` }, true);
  }

  async function handleDispatch(args = {}) {
    const { config, paths } = loadOrInitConfig({ projectRoot, configPath });
    const allowedRoot = typeof args?.allowedRoot === 'string' ? path.resolve(args.allowedRoot) : '';
    const goal = typeof args?.goal === 'string' ? args.goal.trim() : '';

    if (!allowedRoot || !goal) {
      return mcpTextResult({ error: 'allowedRoot 与 goal 均为必填参数' }, true);
    }

    const mode = args?.mode === 'read_write' ? 'read_write' : 'read_only';
    const isAsync = Boolean(args?.async);
    const dryRun = Boolean(args?.dryRun);
    const waitTimeoutMs = Math.min(
      Math.max(Number(args?.waitTimeoutMs) || DEFAULT_WAIT_TIMEOUT_MS, minWaitTimeoutMs),
      MAX_WAIT_TIMEOUT_MS,
    );
    const schedulerClient = buildSchedulerClient();
    /** 派单成功后回填，用于构造只读巡检所需的 tabTargetId */
    let driverResRef = {};

    /**
     * 构造等待选项；`probeWaitingState` 仅在拿到 tabTargetId 后启用，且可被测试注入覆盖。
     * 正常高频调用工具的任务有持续心跳，巡检 0 次、0 开销。
     */
    const buildWaitOptions = () => {
      const waitOptions = {
        getLastActivityMs: () => schedulerClient.getTaskLastActivityMs(record.taskId),
        activityExtendMs: Number.isFinite(options.activityExtendMs)
          ? options.activityExtendMs
          : DEFAULT_ACTIVITY_EXTEND_MS,
        maxTotalTimeoutMs: Number.isFinite(options.maxTotalTimeoutMs)
          ? Math.max(waitTimeoutMs, options.maxTotalTimeoutMs)
          : Math.max(waitTimeoutMs, DEFAULT_MAX_TOTAL_TIMEOUT_MS),
        staleProbeDelayMs: Number.isFinite(options.staleProbeDelayMs)
          ? options.staleProbeDelayMs
          : DEFAULT_STALE_PROBE_DELAY_MS,
        staleProbeIntervalMs: Number.isFinite(options.staleProbeIntervalMs)
          ? options.staleProbeIntervalMs
          : DEFAULT_STALE_PROBE_INTERVAL_MS,
      };

      const tabTargetId = typeof driverResRef.targetId === 'string' ? driverResRef.targetId.trim() : '';
      if (!dryRun && tabTargetId) {
        if (typeof options.probeWaitingState === 'function') {
          waitOptions.probeWaitingState = () => options.probeWaitingState({
            taskId: record.taskId,
            tabTargetId,
            spaceName: options.egoSpaceName,
          });
        } else {
          waitOptions.probeWaitingState = () => probeGeminiTabWaitingState({
            taskId: record.taskId,
            tabTargetId,
            egoScriptsDir: paths.egoScriptsDir,
            egoDeliveryLockPath: paths.egoDeliveryLockPath,
            spaceName: options.egoSpaceName,
            activeTabTargetIds: () => schedulerClient.listActiveTabTargetIds(record.taskId),
          });
        }
      }
      return waitOptions;
    };

    // 创建任务记录（queued）并申请并发槽位（超限自动进入跨进程 FIFO 队列等待）
    let record = createTaskRecord({
      allowedRoot,
      mode,
      goal,
      bridgeDisplayName: config.bridgeDisplayName,
    });
    saveTaskMeta(paths.tasksDir, record);

    if (legacyGuard) {
      try {
        legacyGuard.acquire(record.taskId);
      } catch (err) {
        return mcpTextResult({
          dispatched: false,
          error: err.message,
          code: err.code,
          activeTasks: legacyGuard.listActive(),
        }, true);
      }
    }

    const acquired = await schedulerClient.waitAndAcquire({
      taskId: record.taskId,
      ownerPid: process.pid,
      allowedRoot,
      mode,
      leaseTtlMs: config.leaseTtlMs,
      queueTimeoutMs: options.queueTimeoutMs ?? config.queueTimeoutMs,
      pollIntervalMs: options.queuePollIntervalMs ?? 150,
    });

    if (!acquired.acquired) {
      if (legacyGuard) legacyGuard.release(record.taskId);
      try {
        record = transitionTaskState(record, TASK_STATES.FAILED, acquired.code || 'queue_timeout');
        saveTaskMeta(paths.tasksDir, record);
      } catch {
        // 忽略状态收尾异常
      }
      return mcpTextResult({
        dispatched: false,
        taskId: record.taskId,
        error: acquired.error || '并发队列等待超时',
        code: acquired.code || 'QUEUE_TIMEOUT',
        concurrency: acquired.status || null,
      }, true);
    }

    const releaseAll = async (finalStatus, reason) => {
      if (legacyGuard) legacyGuard.release(record.taskId);
      try {
        await schedulerClient.release(record.taskId, { status: finalStatus, reason });
      } catch {
        // 忽略调度器释放异常
      }
      try {
        await schedulerClient.clearWaitingState(record.taskId);
      } catch {
        // 忽略告警清理异常
      }
    };

    try {
      const prompt = buildDispatchPrompt({
        taskId: record.taskId,
        bridgeDisplayName: config.bridgeDisplayName,
        allowedRoot,
        mode,
        goal,
        acceptanceCriteria: args?.acceptanceCriteria,
        contextFiles: args?.contextFiles,
      });

      record = transitionTaskState(record, TASK_STATES.DISPATCHED, 'prompt_built');
      saveTaskMeta(paths.tasksDir, record);

      let taskUpdatedInLock = false;
      const syncTabBinding = async (res) => {
        if (dryRun || taskUpdatedInLock || !res?.ok) return;
        taskUpdatedInLock = true;
        await schedulerClient.updateTask(record.taskId, {
          status: TASK_STATES.RUNNING,
          ...(typeof res.targetId === 'string' && res.targetId ? { tabTargetId: res.targetId } : {}),
          ...(typeof res.tabLabel === 'string' && res.tabLabel ? { tabLabel: res.tabLabel } : {}),
        });
      };

      const driverRes = await dispatchDriver({
        taskId: record.taskId,
        prompt,
        egoScriptsDir: paths.egoScriptsDir,
        egoDeliveryLockPath: paths.egoDeliveryLockPath,
        getActiveTabTargetIds: () => schedulerClient.listActiveTabTargetIds(record.taskId),
        onDispatched: syncTabBinding,
        dryRun,
      });

      if (!driverRes.ok) {
        const nextState = driverRes.status === TASK_STATES.NEEDS_HUMAN_ACTION
          ? TASK_STATES.NEEDS_HUMAN_ACTION
          : TASK_STATES.FAILED;
        record = transitionTaskState(record, nextState, driverRes.reason || driverRes.message);
        saveTaskMeta(paths.tasksDir, record);
        await releaseAll(nextState, driverRes.reason || driverRes.message);

        return mcpTextResult({
          dispatched: false,
          taskId: record.taskId,
          status: record.status,
          reason: driverRes.reason,
          message: driverRes.message,
          driverRes,
        }, nextState === TASK_STATES.FAILED);
      }

      if (!dryRun && !taskUpdatedInLock) {
        await syncTabBinding(driverRes);
      }
      driverResRef = driverRes || {};

      /**
       * 将任务转为 needs_human_action 并安全释放调度槽位。
       * 注意：`MCP_TOOL_PERMISSION_REQUIRED` / `WEB_WAITING_FOR_USER_INPUT` 属于用户授权待点，
       * 由 scheduler.isRiskTrigger 白名单排除，绝不触发风控并发收缩冷却。
       */
      const markNeedsHumanAction = async (probeResult) => {
        const latest = readTaskBundle(paths.tasksDir, record.taskId).meta || record;
        const reason = probeResult.reason || WAITING_STATE_REASONS.MCP_TOOL_PERMISSION_REQUIRED;
        const waitingForHuman = {
          reason,
          toolName: probeResult.toolName || null,
          url: probeResult.url || null,
          spaceId: probeResult.spaceId || null,
          tabTargetId: probeResult.tabTargetId || driverResRef.targetId || null,
          message: probeResult.message || HUMAN_ACTION_GUIDANCE,
          handedOff: Boolean(probeResult.handedOff),
          detectedAt: new Date().toISOString(),
        };

        if (!TERMINAL_STATES.has(latest.status)) {
          try {
            record = {
              ...transitionTaskState(latest, TASK_STATES.NEEDS_HUMAN_ACTION, reason),
              waitingForHuman,
            };
            saveTaskMeta(paths.tasksDir, record);
          } catch {
            record = latest;
          }
        } else {
          record = latest;
        }

        // 释放槽位（权限/输入等待原因不会触发风控冷却）
        if (legacyGuard) legacyGuard.release(record.taskId);
        try {
          await schedulerClient.release(record.taskId, { status: TASK_STATES.NEEDS_HUMAN_ACTION, reason });
        } catch {
          // 忽略调度器释放异常
        }

        // Bridge Companion 告警（伴侣面板 + gemini_ultra_status 高亮）
        try {
          await schedulerClient.reportWaitingState({
            taskId: record.taskId,
            reason,
            toolName: waitingForHuman.toolName,
            url: waitingForHuman.url,
            spaceId: waitingForHuman.spaceId,
            tabTargetId: waitingForHuman.tabTargetId,
            message: waitingForHuman.message,
          });
        } catch {
          // Bridge 离线时静默忽略，任务 .meta.json 已保留完整告警信息
        }

        return waitingForHuman;
      };

      record = transitionTaskState(record, TASK_STATES.RUNNING, 'submitted_to_gemini_web');
      saveTaskMeta(paths.tasksDir, record);

      if (isAsync || dryRun) {
        if (dryRun) {
          await releaseAll(TASK_STATES.COMPLETED, 'dry_run');
        } else {
          // 后台监听结果落盘；若超时则先将 .meta.json 推进到终态 failed 再释放并发槽位
          void waitForTaskResultFile(paths.tasksDir, record.taskId, waitTimeoutMs, pollIntervalMs, buildWaitOptions())
            .then(async (res) => {
              if (res && res.source === 'tab_waiting_probe') {
                await markNeedsHumanAction(res);
                return;
              }
              const latest = readTaskBundle(paths.tasksDir, record.taskId).meta || record;
              if (TERMINAL_STATES.has(latest.status)) {
                await releaseAll(latest.status, latest.lastReason || 'already_terminal');
                return;
              }
              if (res && TERMINAL_STATES.has(res.status)) {
                saveTaskMeta(paths.tasksDir, transitionTaskState(latest, res.status, 'bridge_reported'));
                await releaseAll(res.status, 'bridge_reported');
              } else {
                saveTaskMeta(paths.tasksDir, transitionTaskState(latest, TASK_STATES.FAILED, 'async_wait_timeout'));
                await releaseAll(TASK_STATES.FAILED, 'async_wait_timeout');
              }
            })
            .catch(async () => {
              try {
                const latest = readTaskBundle(paths.tasksDir, record.taskId).meta || record;
                if (!TERMINAL_STATES.has(latest.status)) {
                  saveTaskMeta(paths.tasksDir, transitionTaskState(latest, TASK_STATES.FAILED, 'async_wait_error'));
                }
              } catch {
                // 忽略兜底状态落盘异常
              }
              await releaseAll(TASK_STATES.FAILED, 'async_wait_error');
            });
        }

        return mcpTextResult({
          dispatched: true,
          async: isAsync,
          dryRun,
          waitedInQueue: Boolean(acquired.waitedInQueue),
          taskId: record.taskId,
          status: record.status,
          tabTargetId: driverRes.targetId || null,
          tabLabel: driverRes.tabLabel || null,
          resultFile: path.join(paths.tasksDir, `${record.taskId}.json`),
          promptPreview: prompt,
        });
      }

      // 同步等待 .local/tasks/<taskId>.json 落盘
      const result = await waitForTaskResultFile(paths.tasksDir, record.taskId, waitTimeoutMs, pollIntervalMs, buildWaitOptions());
      if (!result) {
        record = transitionTaskState(record, TASK_STATES.FAILED, 'wait_timeout');
        saveTaskMeta(paths.tasksDir, record);
        await releaseAll(TASK_STATES.FAILED, 'wait_timeout');
        return mcpTextResult({
          dispatched: true,
          taskId: record.taskId,
          status: TASK_STATES.FAILED,
          error: `等待结果文件超时 (${waitTimeoutMs}ms)，可通过 gemini_ultra_status / gemini_ultra_result 继续排查`,
        }, true);
      }

      if (result.source === 'tab_waiting_probe') {
        const waitingForHuman = await markNeedsHumanAction(result);
        return mcpTextResult({
          dispatched: true,
          taskId: record.taskId,
          status: record.status,
          needsHumanAction: true,
          reason: waitingForHuman.reason,
          toolName: waitingForHuman.toolName,
          message: waitingForHuman.message,
          guidance: HUMAN_ACTION_GUIDANCE,
          tabTargetId: waitingForHuman.tabTargetId,
          url: waitingForHuman.url,
          spaceId: waitingForHuman.spaceId,
          handedOff: waitingForHuman.handedOff,
          waitingForHuman,
        });
      }

      const terminalStatus = TERMINAL_STATES.has(result.status) ? result.status : TASK_STATES.COMPLETED;
      record = transitionTaskState(record, terminalStatus, 'bridge_reported');
      saveTaskMeta(paths.tasksDir, record);
      await releaseAll(terminalStatus, 'bridge_reported');

      return mcpTextResult({
        dispatched: true,
        waitedInQueue: Boolean(acquired.waitedInQueue),
        taskId: record.taskId,
        status: record.status,
        result,
      });
    } catch (err) {
      try {
        if (!TERMINAL_STATES.has(record.status)) {
          record = transitionTaskState(record, TASK_STATES.FAILED, err.message);
          saveTaskMeta(paths.tasksDir, record);
        }
      } catch {
        // 忽略状态收尾异常
      }
      await releaseAll(TASK_STATES.FAILED, err.message);
      return mcpTextResult({ error: err.message, taskId: record.taskId }, true);
    }
  }

  async function handleStatus(args = {}) {
    const { paths } = loadOrInitConfig({ projectRoot, configPath });
    const auditLimit = Number.parseInt(args?.auditLimit, 10) || 20;
    const recentAudit = readAuditTail(paths.auditLogPath, auditLimit);
    const schedulerClient = buildSchedulerClient();
    const companionState = await schedulerClient.getCompanionState().catch(() => null);
    const waitingStateAlerts = Array.isArray(companionState?.waitingStateAlerts)
      ? companionState.waitingStateAlerts
      : [];

    if (args?.taskId) {
      const bundle = readTaskBundle(paths.tasksDir, args.taskId);
      const metaStatus = bundle.meta?.status;
      const isTimeoutMeta =
        metaStatus === TASK_STATES.FAILED &&
        (bundle.meta?.lastReason === 'async_wait_timeout' || bundle.meta?.lastReason === 'wait_timeout');
      const lateResultRecovered = Boolean(
        isTimeoutMeta &&
        bundle.result?.status &&
        TERMINAL_STATES.has(bundle.result.status),
      );
      const effectiveStatus = lateResultRecovered
        ? bundle.result.status
        : TERMINAL_STATES.has(metaStatus)
          ? metaStatus
          : (bundle.result?.status || metaStatus || 'unknown');
      const alert = waitingStateAlerts.find((item) => item?.taskId === bundle.taskId) || null;
      const waitingForHuman = bundle.meta?.waitingForHuman || alert || null;
      return mcpTextResult({
        taskId: bundle.taskId,
        status: effectiveStatus,
        ...(lateResultRecovered ? { lateResultRecovered: true } : {}),
        ...(waitingForHuman ? {
          needsHumanAction: true,
          waitingForHuman,
          guidance: waitingForHuman.message || HUMAN_ACTION_GUIDANCE,
        } : {}),
        waitingStateAlerts: alert ? [alert] : [],
        meta: bundle.meta,
        result: bundle.result,
        recentAudit,
      });
    }

    const files = fs.existsSync(paths.tasksDir)
      ? fs.readdirSync(paths.tasksDir).filter((f) => f.endsWith('.meta.json'))
      : [];
    const tasks = files
      .map((f) => {
        try {
          return JSON.parse(fs.readFileSync(path.join(paths.tasksDir, f), 'utf8'));
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
      .slice(0, 20);

    const schedStatus = await schedulerClient.getStatus();
    const activeIds = legacyGuard
      ? legacyGuard.listActive()
      : (schedStatus.activeTasks || []).map((t) => t.taskId);

    return mcpTextResult({
      activeConcurrency: activeIds,
      concurrency: schedStatus,
      waitingStateAlerts,
      tasks,
      recentAudit,
    });
  }

  async function handleResult(args = {}) {
    const { paths } = loadOrInitConfig({ projectRoot, configPath });
    const bundle = readTaskBundle(paths.tasksDir, args?.taskId);
    if (!bundle.result) {
      return mcpTextResult({
        found: false,
        taskId: bundle.taskId,
        status: bundle.meta?.status || 'pending_or_unknown',
        meta: bundle.meta,
        message: '尚未收到 Bridge report_task_result 落盘结果',
      });
    }
    return mcpTextResult({
      found: true,
      taskId: bundle.taskId,
      result: bundle.result,
    });
  }

  /**
   * 处理单条 JSON-RPC 2.0 消息并返回响应对象（通知返回 null）。
   */
  async function handleJsonRpcMessage(msg) {
    if (!msg || typeof msg !== 'object') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    }

    const { id, method, params } = msg;
    const hasId = id !== undefined && id !== null;
    if (!hasId) {
      return null;
    }

    try {
      if (method === 'initialize') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: params?.protocolVersion || '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: {
              name: SERVER_NAME,
              version: SERVER_VERSION,
            },
          },
        };
      }

      if (method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} };
      }

      if (method === 'tools/list') {
        return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
      }

      if (method === 'tools/call') {
        const toolName = params?.name;
        const toolArgs = params?.arguments || {};
        let result;
        if (toolName === 'gemini_ultra_doctor') {
          result = await handleDoctor(toolArgs);
        } else if (toolName === 'gemini_ultra_bridge_control') {
          result = await handleBridgeControl(toolArgs);
        } else if (toolName === 'gemini_ultra_dispatch') {
          result = await handleDispatch(toolArgs);
        } else if (toolName === 'gemini_ultra_status') {
          result = await handleStatus(toolArgs);
        } else if (toolName === 'gemini_ultra_result') {
          result = await handleResult(toolArgs);
        } else {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `未知工具: ${toolName}` },
          };
        }
        return { jsonrpc: '2.0', id, result };
      }

      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `不支持的方法: ${method}` },
      };
    } catch (err) {
      logStderr(`处理 ${method} 异常: ${err.stack || err.message}`);
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: err.message || '内部执行错误' },
      };
    }
  }

  return {
    handleJsonRpcMessage,
  };
}

/**
 * 启动 Stdio MCP 传输循环（同时兼容 newline-delimited JSON-RPC 与 Content-Length 帧格式）。
 */
function startStdioLoop() {
  const core = createMcpServerCore();
  let buffer = Buffer.alloc(0);
  let framingMode = 'newline'; // 若检测到 Content-Length 头则自动切换为 content-length 回包

  function writeResponse(payload) {
    if (!payload) return;
    const json = JSON.stringify(payload);
    if (framingMode === 'content-length') {
      const bodyBuf = Buffer.from(json, 'utf8');
      const header = `Content-Length: ${bodyBuf.byteLength}\r\n\r\n`;
      process.stdout.write(header);
      process.stdout.write(bodyBuf);
    } else {
      process.stdout.write(`${json}\n`);
    }
  }

  function dispatchRawMessage(rawText) {
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      logStderr(`JSON 解析失败: ${err.message}`);
      writeResponse({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }

    void core.handleJsonRpcMessage(parsed).then((response) => {
      if (response) writeResponse(response);
    });
  }

  function processBuffer() {
    while (buffer.length > 0) {
      const asStringHead = buffer.subarray(0, Math.min(buffer.length, 64)).toString('utf8');
      if (/^Content-Length:\s*\d+/i.test(asStringHead)) {
        framingMode = 'content-length';
        const headerEndCrlf = buffer.indexOf('\r\n\r\n');
        const headerEndLf = buffer.indexOf('\n\n');
        const sepIdx = headerEndCrlf !== -1 ? headerEndCrlf : headerEndLf;
        const sepLen = headerEndCrlf !== -1 ? 4 : 2;
        if (sepIdx === -1) return;

        const headerText = buffer.subarray(0, sepIdx).toString('utf8');
        const match = headerText.match(/Content-Length:\s*(\d+)/i);
        if (!match) {
          buffer = buffer.subarray(sepIdx + sepLen);
          continue;
        }
        const contentLength = Number.parseInt(match[1], 10);
        const totalLen = sepIdx + sepLen + contentLength;
        if (buffer.length < totalLen) return;

        const body = buffer.subarray(sepIdx + sepLen, totalLen).toString('utf8');
        buffer = buffer.subarray(totalLen);
        dispatchRawMessage(body);
        continue;
      }

      // 默认按 newline-delimited JSON-RPC 逐行解析
      const nlIdx = buffer.indexOf('\n');
      if (nlIdx === -1) return;
      const line = buffer.subarray(0, nlIdx).toString('utf8').trim();
      buffer = buffer.subarray(nlIdx + 1);
      if (!line) continue;
      dispatchRawMessage(line);
    }
  }

  process.stdin.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    processBuffer();
  });

  process.stdin.on('end', () => process.exit(0));
  process.on('SIGINT', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  startStdioLoop();
}
