import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sleepSync, withFileLockSync } from './lock.mjs';
import { normalizePathForCompare } from './security.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** 插件项目默认根目录 */
export const DEFAULT_PROJECT_ROOT = path.resolve(__dirname, '../..');

/** 允许的工具权限策略值 */
export const VALID_TOOL_POLICIES = Object.freeze(['auto', 'ask', 'deny']);

/** 默认工具权限策略（全部 auto 以保持 100% 向后兼容） */
export const DEFAULT_TOOL_POLICIES = Object.freeze({
  read: 'auto',
  write: 'auto',
  exec: 'auto',
});

/**
 * 规范化工具权限策略对象，非法或缺失值自动回退到 'auto'。
 * @param {unknown} rawPolicies
 * @returns {{ read: 'auto'|'ask'|'deny', write: 'auto'|'ask'|'deny', exec: 'auto'|'ask'|'deny' }}
 */
export function normalizeToolPolicies(rawPolicies) {
  const src = rawPolicies && typeof rawPolicies === 'object' ? rawPolicies : {};
  const pick = (val) => (VALID_TOOL_POLICIES.includes(val) ? val : 'auto');
  return {
    read: pick(src.read),
    write: pick(src.write),
    exec: pick(src.exec),
  };
}

/** 并发调度硬上限（全局硬封顶 9） */
export const HARD_MAX_CONCURRENCY = 9;

/** 允许的隧道模式 */
export const VALID_TUNNEL_MODES = Object.freeze(['auto', 'ssh_keepalive', 'cloudflared']);

/** 规范化隧道模式 */
export function normalizeTunnelMode(rawMode) {
  return VALID_TUNNEL_MODES.includes(rawMode) ? rawMode : 'auto';
}

/** 默认 Bridge 配置常量 */
export const DEFAULT_BRIDGE_CONFIG = Object.freeze({
  host: '127.0.0.1',
  port: 37820,
  allowedRoots: [],
  tunnelUrl: '',
  tunnelMode: 'auto',
  bridgeDisplayName: 'Gemini Task',
  extraBlockedPatterns: [],
  oauthClients: [],
  toolPolicies: DEFAULT_TOOL_POLICIES,
  maxConcurrency: 5,
  maxDynamicConcurrency: 9,
  queueTimeoutMs: 600_000,
  cooldownDurationMs: 180_000,
  leaseTtlMs: 1_900_000,
});

function clampInt(raw, fallback, min, max) {
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(num)));
}

/**
 * 规范化配置中的静态预设 OAuth 客户端列表（仅保留含有效 client_id 的条目）。
 * @param {unknown} rawClients
 * @returns {Array<{ client_id: string, client_secret?: string, client_name?: string, redirect_uris: string[], token_endpoint_auth_method?: string, scope?: string }>}
 */
function normalizeOAuthClients(rawClients) {
  if (!Array.isArray(rawClients)) return [];
  const list = [];
  for (const item of rawClients) {
    if (!item || typeof item !== 'object') continue;
    const clientId = typeof item.client_id === 'string' ? item.client_id.trim() : '';
    if (!clientId) continue;
    const redirectUris = Array.isArray(item.redirect_uris)
      ? item.redirect_uris.filter((u) => typeof u === 'string' && u.trim()).map((u) => u.trim())
      : [];
    const entry = {
      client_id: clientId,
      redirect_uris: redirectUris,
    };
    if (typeof item.client_secret === 'string' && item.client_secret.length > 0) {
      entry.client_secret = item.client_secret;
    }
    if (typeof item.client_name === 'string' && item.client_name.trim()) {
      entry.client_name = item.client_name.trim();
    }
    if (typeof item.token_endpoint_auth_method === 'string' && item.token_endpoint_auth_method.trim()) {
      entry.token_endpoint_auth_method = item.token_endpoint_auth_method.trim();
    }
    if (typeof item.scope === 'string' && item.scope.trim()) {
      entry.scope = item.scope.trim();
    }
    list.push(entry);
  }
  return list;
}

/**
 * 解析项目本地运行时目录及关键文件路径（均位于 .gitignore 忽略的 .local/ 下）。
 * @param {string} [projectRoot]
 * @returns {{ projectRoot: string, localDir: string, configPath: string, tasksDir: string, auditLogPath: string, pidPath: string, bridgeLogPath: string, egoScriptsDir: string }}
 */
export function resolveLocalPaths(projectRoot = DEFAULT_PROJECT_ROOT) {
  const root = path.resolve(projectRoot);
  const localDir = process.env.GEMINI_ULTRA_LOCAL_DIR
    ? path.resolve(process.env.GEMINI_ULTRA_LOCAL_DIR)
    : path.join(root, '.local');
  const configPath = process.env.GEMINI_ULTRA_CONFIG_PATH
    ? path.resolve(process.env.GEMINI_ULTRA_CONFIG_PATH)
    : path.join(localDir, 'local.config.json');

  return {
    projectRoot: root,
    localDir,
    configPath,
    tasksDir: path.join(localDir, 'tasks'),
    auditLogPath: path.join(localDir, 'audit.jsonl'),
    oauthStorePath: path.join(localDir, 'oauth-store.json'),
    pidPath: path.join(localDir, 'bridge.pid'),
    bridgeLogPath: path.join(localDir, 'bridge.log'),
    egoScriptsDir: path.join(localDir, 'ego-scripts'),
    configLockPath: `${configPath}.lock`,
    schedulerStatePath: path.join(localDir, 'scheduler-state.json'),
    schedulerLockPath: path.join(localDir, 'scheduler.lock'),
    bridgeStartLockPath: path.join(localDir, 'bridge-start.lock'),
    egoDeliveryLockPath: path.join(localDir, 'ego-delivery.lock'),
    eventsLogPath: path.join(localDir, 'events.jsonl'),
    eventsLockPath: path.join(localDir, 'events.lock'),
    watchdogPidPath: path.join(localDir, 'watchdog.pid'),
    watchdogLockPath: path.join(localDir, 'watchdog.lock'),
    watchdogStartLockPath: path.join(localDir, 'watchdog-start.lock'),
    watchdogLogPath: path.join(localDir, 'watchdog.log'),
    watchdogStatePath: path.join(localDir, 'watchdog-state.json'),
    tunnelPidPath: path.join(localDir, 'tunnel.pid'),
    tunnelLogPath: path.join(localDir, 'tunnel.log'),
    tunnelKeepalivePath: path.join(localDir, 'tunnel-keepalive.ps1'),
    inboxDir: path.join(localDir, 'inbox'),
    notifyLockPath: path.join(localDir, 'notify.lock'),
    bridgeStopIntentPath: path.join(localDir, 'bridge-stop.intent'),
  };
}

/**
 * 生成 256-bit 高熵随机 Bearer Token（64 位十六进制字符串）。
 * @returns {string}
 */
export function generateBearerToken() {
  return crypto.randomBytes(32).toString('hex');
}

/**
 * 解析环境变量中的 allowedRoots 列表（支持 JSON 数组或分号/逗号分隔）。
 * @param {string | undefined} rawValue
 * @returns {string[] | undefined}
 */
function parseAllowedRootsEnv(rawValue) {
  if (!rawValue || !rawValue.trim()) return undefined;
  const trimmed = rawValue.trim();
  if (trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return parsed.filter((item) => typeof item === 'string' && item.trim().length > 0);
    }
  }
  const sep = trimmed.includes(';') ? ';' : ',';
  return trimmed
    .split(sep)
    .map((item) => item.trim())
    .filter(Boolean);
}

const ensuredDirs = new Set();
/** @type {Map<string, { mtimeMs: number, size: number, mergedDisk: object }>} */
const configCache = new Map();

function ensureDirOnce(dirPath) {
  if (ensuredDirs.has(dirPath)) return;
  fs.mkdirSync(dirPath, { recursive: true });
  ensuredDirs.add(dirPath);
}

function cloneDiskConfig(cfg) {
  return {
    ...cfg,
    allowedRoots: [...cfg.allowedRoots],
    extraBlockedPatterns: [...cfg.extraBlockedPatterns],
    oauthClients: cfg.oauthClients.map((c) => ({
      ...c,
      redirect_uris: [...c.redirect_uris],
    })),
    toolPolicies: { ...cfg.toolPolicies },
  };
}

/**
 * 原子写入 JSON 文件（先写临时文件再重命名替换，防止半写损坏）。
 * @param {string} filePath
 * @param {unknown} data
 */
export function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  ensureDirOnce(dir);
  const tempPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  try {
    fs.writeFileSync(tempPath, serialized, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      ensuredDirs.delete(dir);
      ensureDirOnce(dir);
      fs.writeFileSync(tempPath, serialized, 'utf8');
    } else {
      throw err;
    }
  }
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      fs.renameSync(tempPath, filePath);
      return;
    } catch (err) {
      if ((err?.code === 'EPERM' || err?.code === 'EBUSY') && attempt < 3) {
        sleepSync(5 * (attempt + 1));
        continue;
      }
      try {
        fs.unlinkSync(tempPath);
      } catch {
        // 忽略临时文件清理异常
      }
      throw err;
    }
  }
}

function normalizeDiskConfig(diskConfig) {
  let needsPersist = false;
  let token = typeof diskConfig.token === 'string' ? diskConfig.token.trim() : '';
  if (token.length < 16) {
    token = generateBearerToken();
    needsPersist = true;
  }

  const maxConcurrency = clampInt(
    diskConfig.maxConcurrency,
    DEFAULT_BRIDGE_CONFIG.maxConcurrency,
    1,
    HARD_MAX_CONCURRENCY,
  );
  const maxDynamicConcurrency = clampInt(
    diskConfig.maxDynamicConcurrency,
    DEFAULT_BRIDGE_CONFIG.maxDynamicConcurrency,
    maxConcurrency,
    HARD_MAX_CONCURRENCY,
  );

  const mergedDisk = {
    host: typeof diskConfig.host === 'string' && diskConfig.host.trim()
      ? diskConfig.host.trim()
      : DEFAULT_BRIDGE_CONFIG.host,
    port: Number.isInteger(diskConfig.port) && diskConfig.port >= 0 && diskConfig.port <= 65535
      ? diskConfig.port
      : DEFAULT_BRIDGE_CONFIG.port,
    token,
    allowedRoots: Array.isArray(diskConfig.allowedRoots)
      ? dedupeResolvedRoots(diskConfig.allowedRoots)
      : [...DEFAULT_BRIDGE_CONFIG.allowedRoots],
    tunnelUrl: typeof diskConfig.tunnelUrl === 'string' ? diskConfig.tunnelUrl.trim() : '',
    tunnelMode: normalizeTunnelMode(diskConfig.tunnelMode),
    bridgeDisplayName: typeof diskConfig.bridgeDisplayName === 'string' && diskConfig.bridgeDisplayName.trim()
      ? diskConfig.bridgeDisplayName.trim()
      : DEFAULT_BRIDGE_CONFIG.bridgeDisplayName,
    extraBlockedPatterns: Array.isArray(diskConfig.extraBlockedPatterns)
      ? diskConfig.extraBlockedPatterns.filter((p) => typeof p === 'string' && p.trim())
      : [],
    oauthClients: normalizeOAuthClients(diskConfig.oauthClients),
    toolPolicies: normalizeToolPolicies(diskConfig.toolPolicies),
    maxConcurrency,
    maxDynamicConcurrency,
    queueTimeoutMs: clampInt(diskConfig.queueTimeoutMs, DEFAULT_BRIDGE_CONFIG.queueTimeoutMs, 1000, 3_600_000),
    cooldownDurationMs: clampInt(diskConfig.cooldownDurationMs, DEFAULT_BRIDGE_CONFIG.cooldownDurationMs, 1000, 3_600_000),
    leaseTtlMs: clampInt(diskConfig.leaseTtlMs, DEFAULT_BRIDGE_CONFIG.leaseTtlMs, 5000, 7_200_000),
  };

  return { mergedDisk, needsPersist };
}

function dedupeResolvedRoots(roots) {
  const seen = new Set();
  const result = [];
  for (const r of roots) {
    if (typeof r !== 'string' || !r.trim()) continue;
    const resolved = path.resolve(r.trim());
    const key = normalizePathForCompare(resolved);
    if (!seen.has(key)) {
      seen.add(key);
      result.push(resolved);
    }
  }
  return result;
}

function updateConfigCache(targetConfigPath, mergedDisk) {
  try {
    const stat = fs.statSync(targetConfigPath);
    configCache.set(targetConfigPath, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      mergedDisk: cloneDiskConfig(mergedDisk),
    });
  } catch {
    configCache.delete(targetConfigPath);
  }
}

/**
 * 仅加载并规范化纯磁盘配置（不应用环境变量覆盖），并利用 (configPath, mtimeMs, size) 缓存避免重复 IO/JSON 解析。
 */
function loadDiskConfigInternal(options = {}) {
  const paths = resolveLocalPaths(options.projectRoot);
  const targetConfigPath = options.configPath ? path.resolve(options.configPath) : paths.configPath;
  const resolvedPaths = {
    ...paths,
    configPath: targetConfigPath,
    configLockPath: `${targetConfigPath}.lock`,
  };

  let stat = null;
  try {
    stat = fs.statSync(targetConfigPath);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }

  if (stat && !options.bypassCache) {
    const cached = configCache.get(targetConfigPath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return {
        diskConfig: cloneDiskConfig(cached.mergedDisk),
        paths: resolvedPaths,
        created: false,
      };
    }
  }

  ensureDirOnce(path.dirname(targetConfigPath));
  ensureDirOnce(paths.tasksDir);

  let rawDisk = {};
  let created = false;
  let needsPersist = false;

  if (stat) {
    const raw = fs.readFileSync(targetConfigPath, 'utf8');
    rawDisk = raw.trim() ? JSON.parse(raw) : {};
  } else {
    created = true;
    needsPersist = true;
  }

  const normalized = normalizeDiskConfig(rawDisk);
  needsPersist = needsPersist || normalized.needsPersist;

  if (needsPersist) {
    writeJsonAtomic(targetConfigPath, normalized.mergedDisk);
  }
  updateConfigCache(targetConfigPath, normalized.mergedDisk);

  return {
    diskConfig: cloneDiskConfig(normalized.mergedDisk),
    paths: resolvedPaths,
    created,
  };
}

/**
 * 将运行时环境变量覆盖合并到纯磁盘配置上（仅内存生效，严禁写回磁盘）。
 */
function applyEnvOverrides(diskConfig) {
  const envRoots = parseAllowedRootsEnv(process.env.GEMINI_ULTRA_ALLOWED_ROOTS);
  const envPort = process.env.GEMINI_ULTRA_BRIDGE_PORT
    ? Number.parseInt(process.env.GEMINI_ULTRA_BRIDGE_PORT, 10)
    : undefined;
  const maxConcurrency = process.env.GEMINI_ULTRA_MAX_CONCURRENCY
    ? clampInt(process.env.GEMINI_ULTRA_MAX_CONCURRENCY, diskConfig.maxConcurrency, 1, HARD_MAX_CONCURRENCY)
    : diskConfig.maxConcurrency;
  const maxDynamicConcurrency = process.env.GEMINI_ULTRA_MAX_DYNAMIC_CONCURRENCY
    ? clampInt(process.env.GEMINI_ULTRA_MAX_DYNAMIC_CONCURRENCY, diskConfig.maxDynamicConcurrency, maxConcurrency, HARD_MAX_CONCURRENCY)
    : Math.max(maxConcurrency, diskConfig.maxDynamicConcurrency);

  return {
    ...diskConfig,
    host: process.env.GEMINI_ULTRA_BRIDGE_HOST?.trim() || diskConfig.host,
    port: Number.isInteger(envPort) && envPort >= 0 && envPort <= 65535 ? envPort : diskConfig.port,
    token: process.env.GEMINI_ULTRA_BRIDGE_TOKEN?.trim() || diskConfig.token,
    allowedRoots: envRoots ? dedupeResolvedRoots(envRoots) : diskConfig.allowedRoots,
    tunnelUrl: process.env.GEMINI_ULTRA_TUNNEL_URL !== undefined
      ? process.env.GEMINI_ULTRA_TUNNEL_URL.trim()
      : diskConfig.tunnelUrl,
    tunnelMode: process.env.GEMINI_ULTRA_TUNNEL_MODE
      ? normalizeTunnelMode(process.env.GEMINI_ULTRA_TUNNEL_MODE.trim())
      : normalizeTunnelMode(diskConfig.tunnelMode),
    bridgeDisplayName: process.env.GEMINI_ULTRA_BRIDGE_NAME?.trim() || diskConfig.bridgeDisplayName,
    maxConcurrency,
    maxDynamicConcurrency,
  };
}

/**
 * 加载或初始化 `.local/local.config.json`，并应用环境变量覆盖。
 * 注意：绝不将 Token 输出到标准输出或写入受 Git 跟踪的文件。
 * @param {{ projectRoot?: string, configPath?: string, bypassCache?: boolean }} [options]
 * @returns {{ config: object, paths: ReturnType<typeof resolveLocalPaths>, created: boolean }}
 */
export function loadOrInitConfig(options = {}) {
  const { diskConfig, paths, created } = loadDiskConfigInternal(options);
  return {
    config: applyEnvOverrides(diskConfig),
    paths,
    created,
  };
}

/**
 * 在跨进程文件锁保护下执行纯磁盘配置的原子读-改-写，防止多进程并发修改发生 Lost Update。
 * @param {(diskConfig: object) => object} mutator
 * @param {{ projectRoot?: string, configPath?: string }} [options]
 * @returns {object} 更新后的运行时生效配置
 */
export function mutateConfigAtomic(mutator, options = {}) {
  const basePaths = resolveLocalPaths(options.projectRoot);
  const targetConfigPath = options.configPath ? path.resolve(options.configPath) : basePaths.configPath;
  const lockPath = `${targetConfigPath}.lock`;

  return withFileLockSync(lockPath, () => {
    const { diskConfig, paths } = loadDiskConfigInternal({
      ...options,
      bypassCache: true,
    });
    const rawNext = mutator(cloneDiskConfig(diskConfig)) || diskConfig;
    const { mergedDisk } = normalizeDiskConfig(rawNext);
    writeJsonAtomic(paths.configPath, mergedDisk);
    updateConfigCache(paths.configPath, mergedDisk);
    return applyEnvOverrides(cloneDiskConfig(mergedDisk));
  });
}

/**
 * 更新并持久化 `.local/local.config.json`（仅基于纯磁盘配置应用 patch，绝不将临时环境变量固化进磁盘）。
 * 返回值为合并当前环境变量覆盖后的运行时生效配置。
 * @param {Partial<typeof DEFAULT_BRIDGE_CONFIG> & { token?: string }} patch
 * @param {{ projectRoot?: string, configPath?: string }} [options]
 * @returns {object} 更新后的运行时生效配置
 */
export function saveConfigPatch(patch, options = {}) {
  return mutateConfigAtomic((diskConfig) => {
    const nextMaxConcurrency = patch.maxConcurrency !== undefined
      ? clampInt(patch.maxConcurrency, diskConfig.maxConcurrency, 1, HARD_MAX_CONCURRENCY)
      : diskConfig.maxConcurrency;
    const nextMaxDynamic = patch.maxDynamicConcurrency !== undefined
      ? clampInt(patch.maxDynamicConcurrency, diskConfig.maxDynamicConcurrency, nextMaxConcurrency, HARD_MAX_CONCURRENCY)
      : Math.max(nextMaxConcurrency, diskConfig.maxDynamicConcurrency);

    return {
      host: typeof patch.host === 'string' && patch.host.trim() ? patch.host.trim() : diskConfig.host,
      port: Number.isInteger(patch.port) && patch.port >= 0 && patch.port <= 65535 ? patch.port : diskConfig.port,
      token: typeof patch.token === 'string' && patch.token.trim().length >= 16 ? patch.token.trim() : diskConfig.token,
      allowedRoots: Array.isArray(patch.allowedRoots)
        ? dedupeResolvedRoots(patch.allowedRoots)
        : diskConfig.allowedRoots,
      tunnelUrl: typeof patch.tunnelUrl === 'string' ? patch.tunnelUrl.trim() : diskConfig.tunnelUrl,
      tunnelMode: patch.tunnelMode !== undefined
        ? normalizeTunnelMode(patch.tunnelMode)
        : normalizeTunnelMode(diskConfig.tunnelMode),
      bridgeDisplayName: typeof patch.bridgeDisplayName === 'string' && patch.bridgeDisplayName.trim()
        ? patch.bridgeDisplayName.trim()
        : diskConfig.bridgeDisplayName,
      extraBlockedPatterns: Array.isArray(patch.extraBlockedPatterns)
        ? patch.extraBlockedPatterns.filter((p) => typeof p === 'string' && p.trim())
        : diskConfig.extraBlockedPatterns,
      oauthClients: Array.isArray(patch.oauthClients)
        ? normalizeOAuthClients(patch.oauthClients)
        : diskConfig.oauthClients,
      toolPolicies: patch.toolPolicies && typeof patch.toolPolicies === 'object'
        ? normalizeToolPolicies({ ...diskConfig.toolPolicies, ...patch.toolPolicies })
        : normalizeToolPolicies(diskConfig.toolPolicies),
      maxConcurrency: nextMaxConcurrency,
      maxDynamicConcurrency: nextMaxDynamic,
      queueTimeoutMs: patch.queueTimeoutMs !== undefined
        ? clampInt(patch.queueTimeoutMs, diskConfig.queueTimeoutMs, 1000, 3_600_000)
        : diskConfig.queueTimeoutMs,
      cooldownDurationMs: patch.cooldownDurationMs !== undefined
        ? clampInt(patch.cooldownDurationMs, diskConfig.cooldownDurationMs, 1000, 3_600_000)
        : diskConfig.cooldownDurationMs,
      leaseTtlMs: patch.leaseTtlMs !== undefined
        ? clampInt(patch.leaseTtlMs, diskConfig.leaseTtlMs, 5000, 7_200_000)
        : diskConfig.leaseTtlMs,
    };
  }, options);
}

/**
 * 原子增量更新白名单目录 `allowedRoots`（支持 add / remove / merge / replace，绝不覆盖其他进程并发追加的白名单）。
 * @param {{
 *   action?: 'add' | 'remove' | 'set',
 *   roots?: string[],
 *   merge?: boolean,
 *   tunnelUrl?: string,
 *   bridgeDisplayName?: string,
 * }} update
 * @param {{ projectRoot?: string, configPath?: string }} [options]
 * @returns {object} 更新后的运行时生效配置
 */
export function updateAllowedRootsAtomic(update, options = {}) {
  const action = update?.action || (update?.merge ? 'add' : 'set');
  const incomingRoots = Array.isArray(update?.roots)
    ? update.roots.filter((r) => typeof r === 'string' && r.trim()).map((r) => path.resolve(r.trim()))
    : [];

  return mutateConfigAtomic((diskConfig) => {
    let nextRoots = Array.isArray(diskConfig.allowedRoots) ? [...diskConfig.allowedRoots] : [];
    if (action === 'add') {
      nextRoots = dedupeResolvedRoots([...nextRoots, ...incomingRoots]);
    } else if (action === 'remove') {
      const removeKeys = new Set(incomingRoots.map((r) => normalizePathForCompare(r)));
      nextRoots = nextRoots.filter((r) => !removeKeys.has(normalizePathForCompare(r)));
    } else if (update?.roots !== undefined) {
      nextRoots = dedupeResolvedRoots(incomingRoots);
    }

    return {
      ...diskConfig,
      allowedRoots: nextRoots,
      ...(typeof update?.tunnelUrl === 'string' ? { tunnelUrl: update.tunnelUrl.trim() } : {}),
      ...(typeof update?.bridgeDisplayName === 'string' && update.bridgeDisplayName.trim()
        ? { bridgeDisplayName: update.bridgeDisplayName.trim() }
        : {}),
    };
  }, options);
}
