import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** 插件项目默认根目录 */
export const DEFAULT_PROJECT_ROOT = path.resolve(__dirname, '../..');

/** 默认 Bridge 配置常量 */
export const DEFAULT_BRIDGE_CONFIG = Object.freeze({
  host: '127.0.0.1',
  port: 37820,
  allowedRoots: [],
  tunnelUrl: '',
  bridgeDisplayName: 'Gemini Ultra Worker Bridge',
  extraBlockedPatterns: [],
  oauthClients: [],
});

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

/**
 * 原子写入 JSON 文件（先写临时文件再重命名替换，防止半写损坏）。
 * @param {string} filePath
 * @param {unknown} data
 */
export function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tempPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tempPath, filePath);
}

/**
 * 加载或初始化 `.local/local.config.json`，并应用环境变量覆盖。
 * 注意：绝不将 Token 输出到标准输出或写入受 Git 跟踪的文件。
 * @param {{ projectRoot?: string, configPath?: string }} [options]
 * @returns {{ config: object, paths: ReturnType<typeof resolveLocalPaths>, created: boolean }}
 */
export function loadOrInitConfig(options = {}) {
  const paths = resolveLocalPaths(options.projectRoot);
  const targetConfigPath = options.configPath ? path.resolve(options.configPath) : paths.configPath;

  fs.mkdirSync(path.dirname(targetConfigPath), { recursive: true });
  fs.mkdirSync(paths.tasksDir, { recursive: true });

  let diskConfig = {};
  let created = false;
  let needsPersist = false;

  if (fs.existsSync(targetConfigPath)) {
    const raw = fs.readFileSync(targetConfigPath, 'utf8');
    diskConfig = raw.trim() ? JSON.parse(raw) : {};
  } else {
    created = true;
    needsPersist = true;
  }

  if (typeof diskConfig.token !== 'string' || diskConfig.token.trim().length < 16) {
    diskConfig.token = generateBearerToken();
    needsPersist = true;
  }

  const mergedDisk = {
    host: typeof diskConfig.host === 'string' && diskConfig.host.trim()
      ? diskConfig.host.trim()
      : DEFAULT_BRIDGE_CONFIG.host,
    port: Number.isInteger(diskConfig.port) && diskConfig.port >= 0 && diskConfig.port <= 65535
      ? diskConfig.port
      : DEFAULT_BRIDGE_CONFIG.port,
    token: diskConfig.token.trim(),
    allowedRoots: Array.isArray(diskConfig.allowedRoots)
      ? diskConfig.allowedRoots.filter((r) => typeof r === 'string' && r.trim()).map((r) => path.resolve(r))
      : [...DEFAULT_BRIDGE_CONFIG.allowedRoots],
    tunnelUrl: typeof diskConfig.tunnelUrl === 'string' ? diskConfig.tunnelUrl.trim() : '',
    bridgeDisplayName: typeof diskConfig.bridgeDisplayName === 'string' && diskConfig.bridgeDisplayName.trim()
      ? diskConfig.bridgeDisplayName.trim()
      : DEFAULT_BRIDGE_CONFIG.bridgeDisplayName,
    extraBlockedPatterns: Array.isArray(diskConfig.extraBlockedPatterns)
      ? diskConfig.extraBlockedPatterns.filter((p) => typeof p === 'string' && p.trim())
      : [],
    oauthClients: normalizeOAuthClients(diskConfig.oauthClients),
  };

  if (needsPersist) {
    writeJsonAtomic(targetConfigPath, mergedDisk);
  }

  // 应用环境变量覆盖（仅内存生效，避免将临时 env 固化进磁盘配置）
  const envRoots = parseAllowedRootsEnv(process.env.GEMINI_ULTRA_ALLOWED_ROOTS);
  const envPort = process.env.GEMINI_ULTRA_BRIDGE_PORT
    ? Number.parseInt(process.env.GEMINI_ULTRA_BRIDGE_PORT, 10)
    : undefined;

  const effectiveConfig = {
    ...mergedDisk,
    host: process.env.GEMINI_ULTRA_BRIDGE_HOST?.trim() || mergedDisk.host,
    port: Number.isInteger(envPort) && envPort >= 0 && envPort <= 65535 ? envPort : mergedDisk.port,
    token: process.env.GEMINI_ULTRA_BRIDGE_TOKEN?.trim() || mergedDisk.token,
    allowedRoots: envRoots ? envRoots.map((r) => path.resolve(r)) : mergedDisk.allowedRoots,
    tunnelUrl: process.env.GEMINI_ULTRA_TUNNEL_URL !== undefined
      ? process.env.GEMINI_ULTRA_TUNNEL_URL.trim()
      : mergedDisk.tunnelUrl,
    bridgeDisplayName: process.env.GEMINI_ULTRA_BRIDGE_NAME?.trim() || mergedDisk.bridgeDisplayName,
  };

  return {
    config: effectiveConfig,
    paths: {
      ...paths,
      configPath: targetConfigPath,
    },
    created,
  };
}

/**
 * 更新并持久化 `.local/local.config.json`（保留现有 token 等未修改字段）。
 * @param {Partial<typeof DEFAULT_BRIDGE_CONFIG> & { token?: string }} patch
 * @param {{ projectRoot?: string, configPath?: string }} [options]
 * @returns {object} 更新后的完整磁盘配置
 */
export function saveConfigPatch(patch, options = {}) {
  const { config, paths } = loadOrInitConfig(options);
  const next = {
    host: typeof patch.host === 'string' && patch.host.trim() ? patch.host.trim() : config.host,
    port: Number.isInteger(patch.port) && patch.port >= 0 && patch.port <= 65535 ? patch.port : config.port,
    token: typeof patch.token === 'string' && patch.token.trim().length >= 16 ? patch.token.trim() : config.token,
    allowedRoots: Array.isArray(patch.allowedRoots)
      ? Array.from(new Set(patch.allowedRoots.filter((r) => typeof r === 'string' && r.trim()).map((r) => path.resolve(r))))
      : config.allowedRoots,
    tunnelUrl: typeof patch.tunnelUrl === 'string' ? patch.tunnelUrl.trim() : config.tunnelUrl,
    bridgeDisplayName: typeof patch.bridgeDisplayName === 'string' && patch.bridgeDisplayName.trim()
      ? patch.bridgeDisplayName.trim()
      : config.bridgeDisplayName,
    extraBlockedPatterns: Array.isArray(patch.extraBlockedPatterns)
      ? patch.extraBlockedPatterns.filter((p) => typeof p === 'string' && p.trim())
      : config.extraBlockedPatterns,
    oauthClients: Array.isArray(patch.oauthClients)
      ? normalizeOAuthClients(patch.oauthClients)
      : config.oauthClients,
  };
  writeJsonAtomic(paths.configPath, next);
  return next;
}
