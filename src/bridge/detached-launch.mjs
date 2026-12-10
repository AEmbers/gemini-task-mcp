import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isPidAlive } from './lock.mjs';

const DEFAULT_PROC_CACHE_TTL_MS = 30_000;
/** @type {Map<number, { fetchedAtMs: number, found: boolean, info: { ProcessId?: number, ParentProcessId?: number, Name?: string, CommandLine?: string } | null }>} */
const win32ProcessCache = new Map();

/**
 * 清除指定 PID（或全部）的 Windows 进程信息缓存。
 * @param {number} [pid]
 */
export function clearProcessInfoCache(pid) {
  if (Number.isInteger(pid) && pid > 0) {
    win32ProcessCache.delete(pid);
  } else {
    win32ProcessCache.clear();
  }
}

/**
 * 按 Windows `CommandLineToArgvW` 规则精确转义单个命令行参数。
 * 保证含空格、中文字符、引号、反斜杠、`$` 与特殊符号的参数可逆且零注入。
 *
 * @param {unknown} arg
 * @returns {string}
 */
export function quoteWindowsCommandArg(arg) {
  const str = String(arg ?? '');
  if (str.includes('\0')) {
    throw new Error('命令行参数不能包含空字节 (NUL)');
  }
  if (str.length === 0) {
    return '""';
  }
  if (!/[\s"]/.test(str)) {
    return str;
  }

  let out = '"';
  let backslashes = 0;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (ch === '\\') {
      backslashes += 1;
    } else if (ch === '"') {
      out += `${'\\'.repeat(backslashes * 2 + 1)}"`;
      backslashes = 0;
    } else {
      if (backslashes > 0) {
        out += '\\'.repeat(backslashes);
        backslashes = 0;
      }
      out += ch;
    }
  }
  if (backslashes > 0) {
    out += '\\'.repeat(backslashes * 2);
  }
  out += '"';
  return out;
}

/**
 * 拼装合法的 Windows `CreateProcess` / `Win32_Process.Create` 命令行字符串。
 *
 * @param {string} command
 * @param {string[]} [args=[]]
 * @returns {string}
 */
export function buildWindowsCommandLine(command, args = []) {
  if (typeof command !== 'string' || !command.trim()) {
    throw new Error('可执行命令必须为非空字符串');
  }
  const argList = Array.isArray(args) ? args : [];
  return [quoteWindowsCommandArg(command), ...argList.map((a) => quoteWindowsCommandArg(a))].join(' ');
}

/**
 * 将 PowerShell 脚本文本编码为 `-EncodedCommand` 所需的 UTF-16LE Base64。
 *
 * @param {string} script
 * @returns {string}
 */
export function encodePowerShellCommand(script) {
  return Buffer.from(String(script ?? ''), 'utf16le').toString('base64');
}

/**
 * 清理 Windows 子进程环境变量字典：剔除 `=` 开头的伪变量、空键、undefined 与含空字节项。
 *
 * @param {NodeJS.ProcessEnv | Record<string, unknown>} [rawEnv]
 * @returns {Record<string, string>}
 */
export function sanitizeEnvForWindows(rawEnv = process.env) {
  /** @type {Record<string, string>} */
  const clean = {};
  if (!rawEnv || typeof rawEnv !== 'object') {
    return clean;
  }
  for (const [k, v] of Object.entries(rawEnv)) {
    if (!k || k.startsWith('=') || k.includes('\0') || v === undefined || v === null) {
      continue;
    }
    const val = String(v);
    if (val.includes('\0')) {
      continue;
    }
    clean[k] = val;
  }
  return clean;
}

/**
 * 构造供 `Win32_Process.Create` 使用的 PowerShell 脚本（载荷以 UTF-8 Base64 JSON 注入，
 * 完全规避引号、空格、中文路径与 `$` 展开失效，同时通过 `EnvironmentVariables` 继承自定义 env）。
 *
 * @param {{ commandLine: string, cwd?: string, inheritEnv?: boolean }} payload
 * @returns {string}
 */
export function buildWmiCreateScript({ commandLine, cwd = '', inheritEnv = true }) {
  if (typeof commandLine !== 'string' || !commandLine.trim()) {
    throw new Error('commandLine 不能为空');
  }
  if (commandLine.includes('\0') || (cwd && String(cwd).includes('\0'))) {
    throw new Error('WMI 启动参数不能包含空字节 (NUL)');
  }

  const payloadObj = {
    commandLine,
    cwd: typeof cwd === 'string' && cwd.trim() ? cwd : '',
    inheritEnv: inheritEnv !== false,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64');

  return [
    "$ProgressPreference = 'SilentlyContinue'",
    `$cfg = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payloadB64}')) | ConvertFrom-Json`,
    '$startupProps = @{ ShowWindow = [uint16]0 }',
    'if ($cfg.inheritEnv) {',
    '  $envList = New-Object System.Collections.Generic.List[string]',
    '  foreach ($entry in [System.Environment]::GetEnvironmentVariables().GetEnumerator()) {',
    '    $k = [string]$entry.Key',
    "    if ($k -and -not $k.StartsWith('=')) { $envList.Add((\"{0}={1}\" -f $k, [string]$entry.Value)) }",
    '  }',
    '  if ($envList.Count -gt 0) { $startupProps.EnvironmentVariables = $envList.ToArray() }',
    '}',
    '$startup = New-CimInstance -ClassName Win32_ProcessStartup -Property $startupProps -ClientOnly',
    '$argsMap = @{ CommandLine = [string]$cfg.commandLine; ProcessStartupInformation = $startup }',
    'if ($cfg.cwd) { $argsMap.CurrentDirectory = [string]$cfg.cwd }',
    '$res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments $argsMap',
    'Write-Output ("GUW_WMI_CREATE:{0}:{1}" -f $res.ReturnValue, $res.ProcessId)',
  ].join('\n');
}

/**
 * 从 `buildWmiCreateScript` 生成的脚本中无副作用解析出原始载荷（用于可逆性测试与诊断）。
 *
 * @param {string} script
 * @returns {{ commandLine: string, cwd: string, inheritEnv: boolean } | null}
 */
export function decodeWmiCreateScriptPayload(script) {
  if (typeof script !== 'string') return null;
  const match = script.match(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/);
  if (!match) return null;
  try {
    const json = Buffer.from(match[1], 'base64').toString('utf8');
    return JSON.parse(json);
  } catch {
    return null;
  }
}

/**
 * 解析 `Invoke-CimMethod Win32_Process.Create` 标准输出。
 * 仅当 `ReturnValue === 0` 且 `ProcessId` 为正整数时判定成功。
 *
 * @param {unknown} stdout
 * @returns {{ ok: boolean, returnValue: number | null, pid: number | null, error?: string }}
 */
export function parseWmiCreateOutput(stdout) {
  const text = typeof stdout === 'string' ? stdout.trim() : '';
  if (!text) {
    return { ok: false, returnValue: null, pid: null, error: 'WMI 输出为空' };
  }

  const markerMatch = text.match(/GUW_WMI_CREATE:(-?\d+):(\d*)/);
  if (markerMatch) {
    const returnValue = Number.parseInt(markerMatch[1], 10);
    const pid = markerMatch[2] ? Number.parseInt(markerMatch[2], 10) : null;
    if (returnValue === 0 && Number.isInteger(pid) && pid > 0) {
      return { ok: true, returnValue: 0, pid };
    }
    return {
      ok: false,
      returnValue,
      pid: null,
      error: returnValue !== 0
        ? `Win32_Process.Create 返回错误码 ${returnValue}`
        : `Win32_Process.Create 未返回有效 ProcessId (${markerMatch[2] || 'empty'})`,
    };
  }

  // 兼容直接 JSON 输出形式
  try {
    const parsed = JSON.parse(text);
    const returnValue = Number(parsed?.ReturnValue ?? parsed?.returnValue);
    const pid = Number(parsed?.ProcessId ?? parsed?.processId);
    if (returnValue === 0 && Number.isInteger(pid) && pid > 0) {
      return { ok: true, returnValue: 0, pid };
    }
    return {
      ok: false,
      returnValue: Number.isFinite(returnValue) ? returnValue : null,
      pid: null,
      error: `Win32_Process.Create 失败 (ReturnValue=${returnValue}, ProcessId=${pid})`,
    };
  } catch {
    return { ok: false, returnValue: null, pid: null, error: `无法解析 WMI 输出: ${text.slice(0, 160)}` };
  }
}

/**
 * 使用 `spawn(..., { detached: true, windowsHide: true })` + `unref()` 的通用回退启动器。
 */
function spawnDetachedFallback({
  command,
  args,
  cwd,
  env,
  logPath,
  stdio,
  spawnFn = spawn,
  fallbackReason,
}) {
  let openedLogFd = null;
  let resolvedStdio = stdio || 'ignore';

  if (!stdio && typeof logPath === 'string' && logPath.trim()) {
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      openedLogFd = fs.openSync(logPath, 'a');
      resolvedStdio = ['ignore', openedLogFd, openedLogFd];
    } catch {
      openedLogFd = null;
      resolvedStdio = 'ignore';
    }
  }

  try {
    const child = spawnFn(command, args, {
      cwd,
      env,
      detached: true,
      windowsHide: true,
      stdio: resolvedStdio,
    });
    if (typeof child?.unref === 'function') {
      child.unref();
    }
    return {
      pid: Number.isInteger(child?.pid) && child.pid > 0 ? child.pid : null,
      launchMethod: 'spawn_detached',
      child,
      ...(fallbackReason ? { fallbackReason } : {}),
    };
  } finally {
    if (openedLogFd !== null) {
      try {
        fs.closeSync(openedLogFd);
      } catch {
        // 忽略临时日志文件描述符关闭异常
      }
    }
  }
}

/**
 * 统一后台脱离拉起入口：
 * - Windows 优先通过 `Win32_Process.Create` (WMI / CIM) 拉起，由系统 `WmiPrvSE.exe` 服务生成目标进程，
 *   100% 彻底脱离任何终端、Worker、Sidecar 或短命 Stdio MCP 的 Windows Job Object；
 * - 非 Windows 平台或 WMI 创建异常/返回非 0 时自动优雅降级为 `spawn(..., { detached: true })` + `unref()`。
 *
 * @param {{
 *   command: string,
 *   args?: string[],
 *   cwd?: string,
 *   env?: NodeJS.ProcessEnv | Record<string, unknown>,
 *   logPath?: string,
 *   stdio?: unknown,
 *   platform?: string,
 *   preferWmi?: boolean,
 *   timeoutMs?: number,
 *   execFileSyncFn?: typeof execFileSync,
 *   spawnFn?: typeof spawn,
 * }} options
 * @returns {{
 *   pid: number | null,
 *   launchMethod: 'win32_cim_create' | 'spawn_detached',
 *   commandLine?: string,
 *   child: import('node:child_process').ChildProcess | null,
 *   fallbackReason?: string,
 * }}
 */
export function launchDetachedProcess(options) {
  const {
    command,
    args = [],
    cwd = process.cwd(),
    env = process.env,
    logPath,
    stdio,
    platform = process.platform,
    preferWmi = process.env.GEMINI_ULTRA_DISABLE_WMI !== '1',
    timeoutMs = 10_000,
    execFileSyncFn = execFileSync,
    spawnFn = spawn,
  } = options || {};

  const baseEnv = sanitizeEnvForWindows(env);
  const effectiveCwd = typeof cwd === 'string' && cwd.trim() ? cwd : process.cwd();

  if (platform === 'win32' && preferWmi !== false) {
    let fallbackReason = '';
    try {
      const commandLine = buildWindowsCommandLine(command, args);
      const script = buildWmiCreateScript({
        commandLine,
        cwd: effectiveCwd,
        inheritEnv: true,
      });
      const encoded = encodePowerShellCommand(script);
      const wmiEnv = {
        ...baseEnv,
        GEMINI_ULTRA_LAUNCH_METHOD: 'win32_cim_create',
      };

      const stdout = execFileSyncFn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
        {
          encoding: 'utf8',
          windowsHide: true,
          timeout: timeoutMs,
          env: wmiEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );

      const parsed = parseWmiCreateOutput(stdout);
      if (parsed.ok && parsed.pid) {
        return {
          pid: parsed.pid,
          launchMethod: 'win32_cim_create',
          commandLine,
          child: null,
        };
      }
      fallbackReason = parsed.error || 'wmi_create_failed';
    } catch (err) {
      fallbackReason = err?.message || 'wmi_exec_error';
    }

    return spawnDetachedFallback({
      command,
      args,
      cwd: effectiveCwd,
      env: { ...baseEnv, GEMINI_ULTRA_LAUNCH_METHOD: 'spawn_detached' },
      logPath,
      stdio,
      spawnFn,
      fallbackReason,
    });
  }

  return spawnDetachedFallback({
    command,
    args,
    cwd: effectiveCwd,
    env: { ...baseEnv, GEMINI_ULTRA_LAUNCH_METHOD: 'spawn_detached' },
    logPath,
    stdio,
    spawnFn,
  });
}

/**
 * 同步查询指定 Windows PID 的 `Win32_Process` 元数据（带短 TTL 缓存防高频轮询开销）。
 *
 * @param {number} pid
 * @param {{
 *   bypassCache?: boolean,
 *   cacheTtlMs?: number,
 *   timeoutMs?: number,
 *   execFileSyncFn?: typeof execFileSync,
 * }} [options]
 * @returns {{ ok: boolean, found: boolean, info: { ProcessId?: number, ParentProcessId?: number, Name?: string, CommandLine?: string } | null, error?: string }}
 */
export function getProcessInfoWin32(pid, options = {}) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return { ok: true, found: false, info: null };
  }

  const cacheTtlMs = Number.isFinite(options.cacheTtlMs) && options.cacheTtlMs >= 0
    ? options.cacheTtlMs
    : DEFAULT_PROC_CACHE_TTL_MS;
  const nowMs = Date.now();
  if (!options.bypassCache && cacheTtlMs > 0) {
    const cached = win32ProcessCache.get(pid);
    if (cached && nowMs - cached.fetchedAtMs < cacheTtlMs) {
      return { ok: true, found: cached.found, info: cached.info };
    }
  }

  const execFn = options.execFileSyncFn || execFileSync;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 5000;
  const script = [
    "$ProgressPreference = 'SilentlyContinue'",
    `$p = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = ${pid}" -ErrorAction SilentlyContinue | Select-Object ProcessId, ParentProcessId, Name, CommandLine`,
    "if ($null -eq $p) { Write-Output 'GUW_PROC_NONE' } else { Write-Output ('GUW_PROC_JSON:' + ($p | ConvertTo-Json -Compress)) }",
  ].join('\n');
  const encoded = encodePowerShellCommand(script);

  try {
    const stdout = execFn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: timeoutMs,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const text = String(stdout || '').trim();
    if (text.includes('GUW_PROC_NONE')) {
      win32ProcessCache.set(pid, { fetchedAtMs: nowMs, found: false, info: null });
      return { ok: true, found: false, info: null };
    }
    const idx = text.indexOf('GUW_PROC_JSON:');
    if (idx === -1) {
      return { ok: false, found: false, info: null, error: '无法解析 Win32_Process 查询输出' };
    }
    const info = JSON.parse(text.slice(idx + 'GUW_PROC_JSON:'.length).trim());
    win32ProcessCache.set(pid, { fetchedAtMs: nowMs, found: true, info });
    return { ok: true, found: true, info };
  } catch (err) {
    return { ok: false, found: false, info: null, error: err?.message || 'Win32_Process 查询失败' };
  }
}

/**
 * 校验目标 PID 是否确实为预期的后台进程（防止 Windows PID 复用误判无关进程存活或误杀他进程）。
 *
 * @param {number | null | undefined} pid
 * @param {{
 *   namePattern?: RegExp,
 *   commandLinePattern?: RegExp,
 *   commandLineIncludes?: string[],
 * }} [matcher]
 * @param {{
 *   platform?: string,
 *   isAliveFn?: (pid: number) => boolean,
 *   verifyProcessFn?: (pid: number, matcher?: object) => { alive: boolean, matched: boolean | null, processInfo?: object | null },
 *   bypassCache?: boolean,
 *   cacheTtlMs?: number,
 *   execFileSyncFn?: typeof execFileSync,
 * }} [options]
 * @returns {{ alive: boolean, matched: boolean | null, indeterminate?: boolean, processInfo?: object | null, source: string }}
 */
export function verifyProcessIdentity(pid, matcher = {}, options = {}) {
  const numPid = Number(pid);
  if (!Number.isInteger(numPid) || numPid <= 0) {
    return { alive: false, matched: false, processInfo: null, source: 'invalid_pid' };
  }

  if (typeof options.verifyProcessFn === 'function') {
    const custom = options.verifyProcessFn(numPid, matcher);
    return {
      alive: Boolean(custom?.alive),
      matched: custom?.matched === undefined ? Boolean(custom?.alive) : custom.matched,
      processInfo: custom?.processInfo || null,
      source: 'custom_verifier',
    };
  }

  const isAliveFn = options.isAliveFn || isPidAlive;
  if (!isAliveFn(numPid)) {
    return { alive: false, matched: false, processInfo: null, source: 'pid_dead' };
  }

  const platform = options.platform || process.platform;
  if (platform !== 'win32') {
    return { alive: true, matched: true, processInfo: null, source: 'posix_pid' };
  }

  const query = getProcessInfoWin32(numPid, {
    bypassCache: options.bypassCache,
    cacheTtlMs: options.cacheTtlMs,
    execFileSyncFn: options.execFileSyncFn,
  });
  if (!query.ok) {
    return { alive: true, matched: null, indeterminate: true, processInfo: null, source: 'cim_query_error' };
  }
  if (!query.found || !query.info) {
    return { alive: false, matched: false, processInfo: null, source: 'cim_not_found' };
  }

  const procName = String(query.info.Name || '');
  const cmdLine = String(query.info.CommandLine || '');
  let matched = true;

  if (matcher?.namePattern instanceof RegExp && !matcher.namePattern.test(procName)) {
    matched = false;
  }
  if (matched && matcher?.commandLinePattern instanceof RegExp && !matcher.commandLinePattern.test(cmdLine)) {
    matched = false;
  }
  if (matched && Array.isArray(matcher?.commandLineIncludes)) {
    const lowerCmd = cmdLine.toLowerCase();
    for (const needle of matcher.commandLineIncludes) {
      if (needle && !lowerCmd.includes(String(needle).toLowerCase())) {
        matched = false;
        break;
      }
    }
  }

  return {
    alive: true,
    matched,
    processInfo: query.info,
    source: 'win32_cim_query',
  };
}
