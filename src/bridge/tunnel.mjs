import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { clearProcessInfoCache, launchDetachedProcess, verifyProcessIdentity } from './detached-launch.mjs';
import { isPidAlive } from './lock.mjs';

/** Windows 下常见 cloudflared 安装路径 */
function getCandidateCloudflaredPaths() {
  const localAppData = process.env.LOCALAPPDATA || '';
  return [
    process.env.CLOUDFLARED_BIN,
    'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
    'C:\\Program Files\\cloudflared\\cloudflared.exe',
    localAppData ? path.join(localAppData, 'cloudflared', 'cloudflared.exe') : '',
  ].filter(Boolean);
}

/**
 * 检测本机是否安装 `cloudflared` 并返回可执行路径与版本信息。
 * @returns {{ installed: boolean, binPath: string | null, version: string | null }}
 */
export function detectCloudflared() {
  const candidates = getCandidateCloudflaredPaths();

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      const version = readCloudflaredVersion(candidate);
      if (version) {
        return { installed: true, binPath: candidate, version };
      }
    }
  }

  // 回退通过 where.exe / which 查找 PATH
  const finder = process.platform === 'win32' ? 'where.exe' : 'which';
  try {
    const out = execFileSync(finder, ['cloudflared'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
    const firstLine = out.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    if (firstLine && fs.existsSync(firstLine)) {
      return {
        installed: true,
        binPath: firstLine,
        version: readCloudflaredVersion(firstLine),
      };
    }
  } catch {
    // 未找到 cloudflared
  }

  return { installed: false, binPath: null, version: null };
}

function readCloudflaredVersion(binPath) {
  try {
    const out = execFileSync(binPath, ['--version'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
    return out.trim();
  } catch {
    return null;
  }
}

/**
 * 校验公网隧道 URL 格式（必须为合法 HTTPS URL，不能指向 localhost/127.0.0.1 供云端回调）。
 * @param {string} tunnelUrl
 * @returns {{ configured: boolean, valid: boolean, normalizedUrl: string, reason: string }}
 */
export function validateTunnelUrl(tunnelUrl) {
  if (typeof tunnelUrl !== 'string' || !tunnelUrl.trim()) {
    return {
      configured: false,
      valid: false,
      normalizedUrl: '',
      reason: '未配置 tunnelUrl（需公网 HTTPS 隧道域名供 gemini.google.com 关联应用回调）',
    };
  }

  const trimmed = tunnelUrl.trim().replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      configured: true,
      valid: false,
      normalizedUrl: trimmed,
      reason: 'tunnelUrl 不是合法的 URL',
    };
  }

  if (parsed.protocol !== 'https:') {
    return {
      configured: true,
      valid: false,
      normalizedUrl: trimmed,
      reason: 'tunnelUrl 必须使用 https:// 协议',
    };
  }

  if (['localhost', '127.0.0.1', '::1'].includes(parsed.hostname.toLowerCase())) {
    return {
      configured: true,
      valid: false,
      normalizedUrl: trimmed,
      reason: 'tunnelUrl 不能使用回环地址，否则 Gemini 网页端无法直连',
    };
  }

  return {
    configured: true,
    valid: true,
    normalizedUrl: `${parsed.origin}${parsed.pathname === '/' ? '' : parsed.pathname}`,
    reason: 'ok',
  };
}

/**
 * 纯函数：生成 Quick Tunnel 或 Named Tunnel 的启动命令与参数。
 * @param {{ port: number, host?: string, binPath?: string, tunnelName?: string, tunnelToken?: string }} options
 * @returns {{ bin: string, args: string[], commandLine: string, mode: 'quick' | 'named' }}
 */
export function buildTunnelLaunchSpec(options) {
  const port = Number(options?.port) || 37820;
  const host = options?.host || '127.0.0.1';
  const bin = options?.binPath || 'cloudflared';

  if (options?.tunnelToken) {
    const args = ['tunnel', 'run', '--token', options.tunnelToken];
    return {
      bin,
      args,
      commandLine: `"${bin}" tunnel run --token <REDACTED>`,
      mode: 'named',
    };
  }

  if (options?.tunnelName) {
    const args = ['tunnel', 'run', options.tunnelName];
    return {
      bin,
      args,
      commandLine: `"${bin}" tunnel run ${options.tunnelName}`,
      mode: 'named',
    };
  }

  const target = `http://${host}:${port}`;
  const args = ['tunnel', '--url', target];
  return {
    bin,
    args,
    commandLine: `"${bin}" tunnel --url ${target}`,
    mode: 'quick',
  };
}

/**
 * 探测隧道 `/health` 公网连通性。
 * @param {string} tunnelUrl
 * @param {number} [timeoutMs=6000]
 * @returns {Promise<{ ok: boolean, status?: number, body?: unknown, error?: string }>}
 */
export async function probeTunnelHealth(tunnelUrl, timeoutMs = 6000) {
  const check = validateTunnelUrl(tunnelUrl);
  if (!check.valid) {
    return { ok: false, error: check.reason };
  }

  const healthUrl = `${check.normalizedUrl}/health`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(healthUrl, {
      method: 'GET',
      signal: controller.signal,
    });
    const text = await res.text();
    let body = text;
    try {
      body = JSON.parse(text);
    } catch {
      // 非 JSON 按原文保留
    }
    return {
      ok: res.ok && Boolean(body?.ok),
      status: res.status,
      body,
    };
  } catch (err) {
    return {
      ok: false,
      error: err.name === 'AbortError' ? `请求超时 (${timeoutMs}ms)` : err.message,
    };
  } finally {
    clearTimeout(timer);
  }
}

/** 隧道重启退避阶梯（1s -> 2s -> 5s -> 15s -> 30s） */
export const TUNNEL_BACKOFF_MS = Object.freeze([1000, 2000, 5000, 15_000, 30_000]);
/** 滑动窗口时长（5 分钟） */
export const TUNNEL_DEGRADED_WINDOW_MS = 300_000;
/** 滑动窗口内连续/累计失败熔断阈值 */
export const TUNNEL_DEGRADED_FAILURE_THRESHOLD = 4;

/**
 * 解析当前生效的隧道运行模式（`ssh_keepalive` 或 `cloudflared`）。
 * @param {{ config?: { tunnelMode?: string }, paths?: { tunnelKeepalivePath?: string } }} [params]
 * @returns {'ssh_keepalive' | 'cloudflared'}
 */
export function detectTunnelMode(params = {}) {
  const configured = params?.config?.tunnelMode || 'auto';
  if (configured === 'ssh_keepalive' || configured === 'cloudflared') {
    return configured;
  }
  const keepalivePath = params?.paths?.tunnelKeepalivePath;
  if (typeof keepalivePath === 'string' && keepalivePath && fs.existsSync(keepalivePath)) {
    return 'ssh_keepalive';
  }
  return 'cloudflared';
}

/**
 * 读取 `.local/tunnel.pid` 中的 PID（兼容纯数字文本与 JSON `{ pid }` 格式）。
 * @param {string} tunnelPidPath
 * @returns {number | null}
 */
export function readTunnelPid(tunnelPidPath) {
  if (typeof tunnelPidPath !== 'string' || !tunnelPidPath || !fs.existsSync(tunnelPidPath)) {
    return null;
  }
  try {
    const raw = fs.readFileSync(tunnelPidPath, 'utf8').trim();
    if (!raw) return null;
    if (/^\d+$/.test(raw)) {
      const pid = Number.parseInt(raw, 10);
      return Number.isInteger(pid) && pid > 0 ? pid : null;
    }
    const parsed = JSON.parse(raw);
    const pid = Number(parsed?.pid);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/**
 * 根据隧道模式构造进程命令行特征匹配器，防止 Windows PID 复用误判。
 * @param {'ssh_keepalive' | 'cloudflared'} mode
 */
export function buildTunnelProcessMatcher(mode) {
  return mode === 'ssh_keepalive'
    ? { commandLinePattern: /tunnel-keepalive/i }
    : { commandLinePattern: /cloudflared/i };
}

/**
 * 汇总双模隧道实时运行状态（支持 `ssh_keepalive` 与 `cloudflared`，结合 PID 身份校验与可选公网 `/health` 状态）。
 * @param {{
 *   config: object,
 *   paths: object,
 *   isAliveFn?: (pid: number) => boolean,
 *   verifyProcessFn?: (pid: number, matcher?: object) => { alive: boolean, matched: boolean | null, processInfo?: object | null },
 *   bypassCache?: boolean,
 *   remoteHealth?: { ok?: boolean, status?: number } | null,
 * }} params
 */
export function getTunnelStatus({
  config,
  paths,
  isAliveFn = isPidAlive,
  verifyProcessFn,
  bypassCache = false,
  remoteHealth = null,
}) {
  const mode = detectTunnelMode({ config, paths });
  const keepaliveScriptPath = paths?.tunnelKeepalivePath || '';
  const keepaliveScriptExists = Boolean(keepaliveScriptPath && fs.existsSync(keepaliveScriptPath));
  const pid = readTunnelPid(paths?.tunnelPidPath || '');
  const osAlive = pid !== null ? isAliveFn(pid) : false;
  let pidMatched = null;
  let pidReused = false;
  let pidAlive = false;

  if (pid !== null && osAlive) {
    const identity = verifyProcessIdentity(pid, buildTunnelProcessMatcher(mode), {
      isAliveFn,
      verifyProcessFn,
      bypassCache,
    });
    pidMatched = identity.matched;
    pidReused = identity.alive && identity.matched === false;
    pidAlive = identity.alive && identity.matched !== false;
  }

  const cloudflared = mode === 'cloudflared' || !keepaliveScriptExists ? detectCloudflared() : { installed: false, binPath: null, version: null };
  const urlCheck = validateTunnelUrl(config?.tunnelUrl || '');

  return {
    mode,
    configuredMode: config?.tunnelMode || 'auto',
    keepaliveScriptPath,
    keepaliveScriptExists,
    pid,
    pidAlive,
    pidMatched,
    pidReused,
    remoteOk: remoteHealth ? Boolean(remoteHealth.ok) : null,
    cloudflared,
    config: urlCheck,
  };
}

function defaultKillProcessTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)], {
        timeout: 5000,
        windowsHide: true,
        stdio: 'ignore',
      });
      return;
    } catch {
      // 回退普通 kill
    }
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // 忽略进程已退出
  }
}

/**
 * 按当前隧道模式安全重启公网隧道（先校验旧 PID 身份并清理旧树，再脱离 Job Object 拉起）。
 * @param {{
 *   config: object,
 *   paths: object,
 *   spawnFn?: typeof spawn,
 *   launchFn?: typeof launchDetachedProcess,
 *   killTreeFn?: (pid: number) => void,
 *   isAliveFn?: (pid: number) => boolean,
 *   verifyProcessFn?: (pid: number, matcher?: object) => { alive: boolean, matched: boolean | null },
 * }} params
 * @returns {{ restarted: boolean, mode: string, pid?: number | null, launchMethod?: string, error?: string }}
 */
export function restartTunnel({
  config,
  paths,
  spawnFn = spawn,
  launchFn,
  killTreeFn = defaultKillProcessTree,
  isAliveFn = isPidAlive,
  verifyProcessFn,
}) {
  const mode = detectTunnelMode({ config, paths });
  const oldPid = readTunnelPid(paths?.tunnelPidPath || '');
  if (oldPid && isAliveFn(oldPid)) {
    const identity = verifyProcessIdentity(oldPid, buildTunnelProcessMatcher(mode), {
      isAliveFn,
      verifyProcessFn,
      bypassCache: true,
    });
    // 仅当进程确认为目标隧道进程（或无法判定时保守沿用）才清理，绝不误杀已复用的无关进程
    if (identity.matched !== false) {
      killTreeFn(oldPid);
      clearProcessInfoCache(oldPid);
    }
  }
  if (paths?.tunnelPidPath) {
    try {
      fs.rmSync(paths.tunnelPidPath, { force: true });
    } catch {
      // 忽略旧 pid 清理失败
    }
  }

  const effectiveLaunch = typeof launchFn === 'function'
    ? launchFn
    : (opts) => launchDetachedProcess({
        ...opts,
        spawnFn,
        // 若调用方显式注入自定义 spawnFn（如测试桩），走回退路径确保测试桩被调用
        preferWmi: spawnFn === spawn ? undefined : false,
      });

  if (mode === 'ssh_keepalive') {
    const scriptPath = paths?.tunnelKeepalivePath;
    if (!scriptPath || !fs.existsSync(scriptPath)) {
      return { restarted: false, mode, error: `缺少 SSH 保活脚本: ${scriptPath || '(未配置)'}` };
    }
    const psBin = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
    const launched = effectiveLaunch({
      command: psBin,
      args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', scriptPath],
      cwd: paths.localDir,
    });
    return {
      restarted: true,
      mode,
      pid: launched?.pid || null,
      launchMethod: launched?.launchMethod || 'spawn_detached',
    };
  }

  const cf = detectCloudflared();
  if (!cf.installed || !cf.binPath) {
    return { restarted: false, mode, error: '未检测到 cloudflared 可执行文件' };
  }
  const spec = buildTunnelLaunchSpec({
    port: config?.port || 37820,
    host: config?.host || '127.0.0.1',
    binPath: cf.binPath,
  });
  const launched = effectiveLaunch({
    command: spec.bin,
    args: spec.args,
    cwd: paths?.localDir || process.cwd(),
    logPath: paths?.tunnelLogPath,
  });
  if (launched?.pid && paths?.tunnelPidPath) {
    try {
      fs.writeFileSync(paths.tunnelPidPath, `${launched.pid}\n`, 'utf8');
    } catch {
      // 忽略 pid 写入失败
    }
  }
  return {
    restarted: true,
    mode,
    pid: launched?.pid || null,
    launchMethod: launched?.launchMethod || 'spawn_detached',
  };
}

/**
 * 纯状态机：双模隧道连续失败探测、指数退避重启与 5 分钟滑动窗口熔断追踪器。
 * 保证任何故障风暴下，重启频率严格受退避阶梯与窗口熔断上限约束，不会无限 fork。
 *
 * @param {{
 *   backoffStepsMs?: readonly number[],
 *   windowMs?: number,
 *   degradedThreshold?: number,
 *   consecutiveFailuresToRestart?: number,
 * }} [options]
 */
export function createTunnelHealthTracker(options = {}) {
  const backoffStepsMs = Array.isArray(options.backoffStepsMs) && options.backoffStepsMs.length > 0
    ? options.backoffStepsMs
    : TUNNEL_BACKOFF_MS;
  const windowMs = Number.isFinite(options.windowMs) && options.windowMs > 0
    ? options.windowMs
    : TUNNEL_DEGRADED_WINDOW_MS;
  const degradedThreshold = Number.isFinite(options.degradedThreshold) && options.degradedThreshold > 0
    ? options.degradedThreshold
    : TUNNEL_DEGRADED_FAILURE_THRESHOLD;
  const consecutiveFailuresToRestart = Number.isFinite(options.consecutiveFailuresToRestart) && options.consecutiveFailuresToRestart > 0
    ? options.consecutiveFailuresToRestart
    : 2;

  let consecutiveFailures = 0;
  let backoffIndex = 0;
  let nextRestartAllowedAtMs = 0;
  let degraded = false;
  let degradedAtMs = 0;
  /** @type {number[]} */
  let failureTimestamps = [];
  let totalRestarts = 0;

  function pruneWindow(nowMs) {
    const cutoff = nowMs - windowMs;
    failureTimestamps = failureTimestamps.filter((ts) => ts >= cutoff);
  }

  return {
    getState() {
      return {
        consecutiveFailures,
        backoffIndex,
        nextRestartAllowedAtMs,
        degraded,
        degradedAtMs,
        recentFailureCount: failureTimestamps.length,
        totalRestarts,
      };
    },

    /**
     * 喂入一次探活结果，返回决策 `{ shouldRestart, degradedTransition, degraded, backoffMs }`。
     * @param {{ localOk: boolean, remoteOk: boolean, nowMs?: number }} probe
     */
    recordProbe({ localOk, remoteOk, nowMs = Date.now() }) {
      pruneWindow(nowMs);
      if (!localOk) {
        // 本地 Bridge 尚未就绪时不怪罪公网隧道，不触发隧道重启
        return {
          shouldRestart: false,
          degradedTransition: false,
          degraded,
          backoffMs: 0,
        };
      }

      if (remoteOk) {
        consecutiveFailures = 0;
        backoffIndex = 0;
        nextRestartAllowedAtMs = 0;
        degraded = false;
        degradedAtMs = 0;
        failureTimestamps = [];
        return {
          shouldRestart: false,
          degradedTransition: false,
          degraded: false,
          backoffMs: 0,
        };
      }

      consecutiveFailures += 1;
      failureTimestamps.push(nowMs);
      pruneWindow(nowMs);

      const wasDegraded = degraded;
      if (failureTimestamps.length >= degradedThreshold) {
        degraded = true;
        if (!wasDegraded) {
          degradedAtMs = nowMs;
        }
      }
      const degradedTransition = !wasDegraded && degraded;

      // 连续失败达阈值、当前未在退避冷却期且未熔断时触发重启
      let shouldRestart = false;
      let appliedBackoffMs = 0;
      if (!degraded && consecutiveFailures >= consecutiveFailuresToRestart && nowMs >= nextRestartAllowedAtMs) {
        shouldRestart = true;
        appliedBackoffMs = backoffStepsMs[Math.min(backoffIndex, backoffStepsMs.length - 1)];
        nextRestartAllowedAtMs = nowMs + appliedBackoffMs;
        backoffIndex = Math.min(backoffIndex + 1, backoffStepsMs.length);
        totalRestarts += 1;
      }

      return {
        shouldRestart,
        degradedTransition,
        degraded,
        backoffMs: appliedBackoffMs,
      };
    },
  };
}
