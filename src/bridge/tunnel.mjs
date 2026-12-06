import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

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
