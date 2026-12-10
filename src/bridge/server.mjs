import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  attachInterjectionsToResult,
  createCompanionManager,
} from './companion.mjs';
import { loadOrInitConfig, saveConfigPatch, updateAllowedRootsAtomic } from './config.mjs';
import { verifyProcessIdentity } from './detached-launch.mjs';
import { isPidAlive } from './lock.mjs';
import {
  buildAuthorizationServerMetadata,
  buildProtectedResourceMetadata,
  createOAuthManager,
  OAuthError,
} from './oauth.mjs';
import { computeLocalDirFingerprint, createCrossProcessScheduler } from './scheduler.mjs';
import { appendSanitizedLog, redactSecrets, SecurityError } from './security.mjs';
import { BRIDGE_TOOL_DEFINITIONS, createBridgeToolExecutor } from './tools.mjs';
import { appendTaskEvent, buildTaskHandoff, readTaskAuditSummary, saveTaskHandoff } from '../dispatcher/events.mjs';
import { isRecoverableFailedRecord, mutateTaskMetaAtomic, TASK_STATES, TERMINAL_STATES, transitionTaskState } from '../dispatcher/protocol.mjs';
import { ensureWatchdogRunning } from '../watchdog/daemon.mjs';

const SERVER_NAME = 'gemini-ultra-worker-bridge';
const SERVER_VERSION = '0.3.0';
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const CORS_HEADERS = Object.freeze({
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
  'access-control-allow-headers': 'Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version',
  'access-control-expose-headers': 'Mcp-Session-Id, WWW-Authenticate',
});

/**
 * 提取 `Authorization: Bearer <token>` 中的裸令牌。
 * @param {string | undefined} authHeader
 * @returns {string}
 */
export function extractBearerToken(authHeader) {
  if (typeof authHeader !== 'string') return '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

/**
 * 常量时间校验 `Authorization: Bearer <token>` 请求头。
 * 通过对期望值与输入值取 SHA-256 摘要后调用 `crypto.timingSafeEqual`，避免长度泄露与时序侧信道。
 * @param {string | undefined} authHeader
 * @param {string} expectedToken
 * @returns {boolean}
 */
export function verifyBearerHeader(authHeader, expectedToken) {
  if (typeof expectedToken !== 'string' || !expectedToken) {
    return false;
  }
  const provided = extractBearerToken(authHeader);
  if (!provided) return false;

  const expectedDigest = crypto.createHash('sha256').update(expectedToken, 'utf8').digest();
  const providedDigest = crypto.createHash('sha256').update(provided, 'utf8').digest();
  return crypto.timingSafeEqual(expectedDigest, providedDigest);
}

const FORBIDDEN_FORWARD_HEADERS = new Set([
  'x-forwarded-for',
  'x-forwarded-host',
  'cf-connecting-ip',
]);
const ALLOWED_LOCAL_REMOTE_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const COMPANION_APPROVAL_RESOLVE_RE = /^\/api\/companion\/approvals\/([^/]+)\/resolve$/;
const COMPANION_INTERJECT_WITHDRAW_RE = /^\/api\/companion\/interject\/([^/]+)$/;
const COMPANION_WAITING_DELETE_RE = /^\/api\/companion\/waiting\/([^/]+)$/;
const SCHEDULER_TASK_GET_RE = /^\/api\/scheduler\/task\/([^/]+)$/;
const ensuredAuditDirs = new Set();

/**
 * 校验请求是否为本机直连（严禁经由反向代理或公网隧道访问本地伴侣管理接口）。
 * 仅允许 `remoteAddress` 为 `127.0.0.1` / `::1` / `::ffff:127.0.0.1`
 * 且请求头绝对不含 `x-forwarded-for`、`x-forwarded-host`、`cf-connecting-ip`。
 * @param {http.IncomingMessage | { socket?: { remoteAddress?: string }, connection?: { remoteAddress?: string }, headers?: Record<string, unknown> }} req
 * @returns {boolean}
 */
export function isLocalDirectRequest(req) {
  const remote = String(req?.socket?.remoteAddress || req?.connection?.remoteAddress || '')
    .trim()
    .toLowerCase();
  if (!ALLOWED_LOCAL_REMOTE_ADDRS.has(remote)) {
    return false;
  }

  const headers = req?.headers;
  if (headers && typeof headers === 'object') {
    for (const key of Object.keys(headers)) {
      const lower = key.toLowerCase();
      if (FORBIDDEN_FORWARD_HEADERS.has(lower) && headers[key] !== undefined) {
        return false;
      }
    }
  }
  return true;
}

/**
 * 对管理接口构造安全脱敏的 Bridge 状态摘要（严禁包含明文 token）。
 * @param {object} cfg
 * @param {number} actualPort
 * @returns {object}
 */
function buildSafeBridgeInfo(cfg, actualPort) {
  const cleanTunnel = typeof cfg?.tunnelUrl === 'string' ? cfg.tunnelUrl.trim().replace(/\/+$/, '') : '';
  return {
    service: SERVER_NAME,
    version: SERVER_VERSION,
    host: cfg.host,
    port: actualPort,
    bridgeDisplayName: cfg.bridgeDisplayName,
    allowedRoots: Array.isArray(cfg.allowedRoots) ? [...cfg.allowedRoots] : [],
    tunnelUrl: cleanTunnel,
    mcpEndpoint: cleanTunnel ? `${cleanTunnel}/mcp` : '',
    tokenConfigured: Boolean(cfg.token),
  };
}

/**
 * 推导对外访问的基准 Origin（优先取 tunnelUrl，其次取代理头或 Host）。
 * @param {http.IncomingMessage} req
 * @param {object} config
 * @param {number} actualPort
 * @returns {string}
 */
export function derivePublicOrigin(req, config, actualPort) {
  if (typeof config?.tunnelUrl === 'string' && config.tunnelUrl.trim()) {
    return config.tunnelUrl.trim().replace(/\/+$/, '');
  }
  const rawProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const proto = rawProto === 'https' || rawProto === 'http' ? rawProto : 'http';
  const rawHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  const host = rawHost || `${config?.host || '127.0.0.1'}:${actualPort}`;
  return `${proto}://${host}`.replace(/\/+$/, '');
}

/**
 * 对工具调用参数进行脱敏摘要，防止在审计日志中记录大文本内容或敏感信息。
 * @param {string} toolName
 * @param {object} args
 * @returns {object}
 */
export function summarizeToolArgs(toolName, args = {}) {
  const safe = {};
  if (args.path) safe.path = String(args.path);
  if (args.root) safe.root = String(args.root);
  if (args.cwd) safe.cwd = String(args.cwd);
  if (args.filePath) safe.filePath = String(args.filePath);
  if (args.taskId) safe.taskId = String(args.taskId);
  if (args.status) safe.status = String(args.status);
  if (args.query) safe.query = String(args.query).slice(0, 120);
  if (args.command) safe.command = String(args.command).slice(0, 200);
  if (typeof args.content === 'string') safe.contentLength = args.content.length;
  if (typeof args.target === 'string') safe.targetLength = args.target.length;
  if (typeof args.replacement === 'string') safe.replacementLength = args.replacement.length;
  if (args.startLine !== undefined) safe.startLine = args.startLine;
  if (args.endLine !== undefined) safe.endLine = args.endLine;
  safe.tool = toolName;
  return safe;
}

/**
 * 追加写入一条结构化审计记录到 `.local/audit.jsonl`。
 * @param {string} auditLogPath
 * @param {object} entry
 */
export function appendAuditLog(auditLogPath, entry) {
  const dir = path.dirname(auditLogPath);
  const line = `${JSON.stringify(entry)}\n`;
  if (!ensuredAuditDirs.has(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    ensuredAuditDirs.add(dir);
  }
  try {
    fs.appendFileSync(auditLogPath, line, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      fs.mkdirSync(dir, { recursive: true });
      ensuredAuditDirs.add(dir);
      fs.appendFileSync(auditLogPath, line, 'utf8');
    } else {
      throw err;
    }
  }
}

/**
 * 读取 HTTP 请求体（限制最大字节数）。
 * @param {http.IncomingMessage} req
 * @returns {Promise<string>}
 */
function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('请求体超过大小限制'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...CORS_HEADERS,
    ...extraHeaders,
  });
  res.end(body);
}

function sendLocalJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function sendHtml(res, statusCode, html, extraHeaders = {}) {
  // 注意：Chromium 的 CSP `form-action 'self'` 会连带拦截表单 POST 后的跨源 302 OAuth 回调，
  // 导致授权点击后跳转至 Google redirect_uri 时被浏览器静默中止，因此这里严禁限制 form-action 为 'self'。
  res.writeHead(statusCode, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'self'; frame-ancestors 'none'",
    'x-frame-options': 'DENY',
    ...extraHeaders,
  });
  res.end(html);
}

/**
 * 按 Content-Type 解析 form-urlencoded 或 JSON 请求体。
 * @param {http.IncomingMessage} req
 * @param {string} rawBody
 * @returns {Record<string, unknown>}
 */
function parseStructuredBody(req, rawBody) {
  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  const trimmed = (rawBody || '').trim();

  if (contentType.includes('application/x-www-form-urlencoded')) {
    return Object.fromEntries(new URLSearchParams(rawBody).entries());
  }
  if (contentType.includes('application/json') || trimmed.startsWith('{')) {
    return trimmed ? JSON.parse(trimmed) : {};
  }
  return Object.fromEntries(new URLSearchParams(rawBody).entries());
}

/**
 * 创建并启动受控本地 MCP Streamable HTTP Bridge 服务。
 * @param {{ projectRoot?: string, configPath?: string, host?: string, port?: number, allowedRoots?: string[], token?: string }} [options]
 */
export async function createBridgeServer(options = {}) {
  const loaded = loadOrInitConfig({
    projectRoot: options.projectRoot,
    configPath: options.configPath,
  });

  const paths = loaded.paths;
  const staticOverride = {
    ...(options.host !== undefined ? { host: options.host } : {}),
    ...(options.port !== undefined ? { port: options.port } : {}),
    ...(options.allowedRoots !== undefined ? { allowedRoots: options.allowedRoots } : {}),
    ...(options.token !== undefined ? { token: options.token } : {}),
  };

  /** 动态获取最新配置，支持热更新 allowedRoots */
  function getEffectiveConfig() {
    const latest = loadOrInitConfig({
      projectRoot: options.projectRoot,
      configPath: options.configPath,
    });
    return {
      ...latest.config,
      ...staticOverride,
    };
  }

  const localDirFingerprint = computeLocalDirFingerprint(paths.localDir);
  const scheduler = createCrossProcessScheduler({
    statePath: paths.schedulerStatePath,
    lockPath: paths.schedulerLockPath,
    tasksDir: paths.tasksDir,
    getConfig: getEffectiveConfig,
    now: options.now,
  });

  const executeTool = createBridgeToolExecutor({
    getConfig: getEffectiveConfig,
    tasksDir: paths.tasksDir,
    resolveTaskContext(taskId) {
      return scheduler.getTask(taskId);
    },
    onTaskActivity(taskId, toolName) {
      scheduler.touchTask(taskId, { toolName });
    },
    async onTaskReported(resultRecord, { lateReport }) {
      const taskId = resultRecord.taskId;
      const cfg = getEffectiveConfig();
      const knownSecrets = cfg.token ? [cfg.token] : [];
      const resultStatus = TERMINAL_STATES.has(resultRecord.status)
        ? resultRecord.status
        : TASK_STATES.COMPLETED;
      const reason = lateReport ? 'late_bridge_reported' : 'bridge_reported';

      let prevStatus = null;
      const updatedMeta = mutateTaskMetaAtomic(paths.tasksDir, taskId, (cur) => {
        if (!cur) return null;
        prevStatus = cur.status;
        if (cur.status === TASK_STATES.CANCELLED || cur.cancelled) return null;
        const allowLate = resultStatus === TASK_STATES.COMPLETED && isRecoverableFailedRecord(cur);
        if (TERMINAL_STATES.has(cur.status) && !allowLate && cur.status === resultStatus) {
          return null;
        }
        if (TERMINAL_STATES.has(cur.status) && !allowLate) return null;
        const next = transitionTaskState(cur, resultStatus, reason, { allowLateRecovery: allowLate });
        next.recoverySource = resultRecord.recoverySource || (allowLate ? 'late_bridge_tool' : 'bridge_tool');
        next.verifiedByTool = true;
        if (lateReport) next.lateReport = true;
        return next;
      });

      if (updatedMeta) {
        const auditSummary = readTaskAuditSummary(paths.auditLogPath, taskId);
        const schedTask = scheduler.getTask(taskId);
        const handoff = buildTaskHandoff({
          taskId,
          meta: updatedMeta,
          result: resultRecord,
          schedulerTask: schedTask,
          auditSummary,
          knownSecrets,
        });
        saveTaskHandoff(paths.tasksDir, handoff);
        appendTaskEvent(
          paths,
          {
            taskId,
            groupId: updatedMeta.groupId || null,
            prevStatus,
            status: updatedMeta.status,
            reason,
            recoverySource: handoff.recoverySource,
            summaryPreview: handoff.summary,
          },
          knownSecrets,
        );
      }

      scheduler.release(taskId, { status: resultStatus, reason });
      companion.clearWaitingState(taskId);
      companion.notifyEvent('task_reported', {
        taskId,
        status: resultStatus,
        lateReport: Boolean(lateReport),
      });
    },
  });

  const oauth = createOAuthManager({
    storePath: paths.oauthStorePath,
    getConfig: getEffectiveConfig,
  });

  const companion = createCompanionManager({
    initialPolicies: options.toolPolicies || loaded.config.toolPolicies,
    approvalTimeoutMs: options.approvalTimeoutMs,
    interjectionTtlMs: options.interjectionTtlMs,
    now: options.now,
    savePolicies(nextPolicies) {
      saveConfigPatch(
        { toolPolicies: nextPolicies },
        { projectRoot: options.projectRoot, configPath: options.configPath },
      );
    },
  });

  const sseClients = new Set();
  const sessions = new Set();
  let actualPort = loaded.config.port;
  let cachedStaticToken = '';
  /** @type {Buffer | null} */
  let cachedStaticTokenDigest = null;

  function isAuthorizedRequest(req, cfg) {
    const provided = extractBearerToken(req.headers.authorization);
    if (!provided) return false;

    const expected = cfg?.token;
    if (typeof expected === 'string' && expected.length > 0) {
      if (expected !== cachedStaticToken || !cachedStaticTokenDigest) {
        cachedStaticToken = expected;
        cachedStaticTokenDigest = crypto.createHash('sha256').update(expected, 'utf8').digest();
      }
      const providedDigest = crypto.createHash('sha256').update(provided, 'utf8').digest();
      if (crypto.timingSafeEqual(cachedStaticTokenDigest, providedDigest)) {
        return true;
      }
    }

    return oauth.verifyAccessToken(provided);
  }

  async function handleJsonRpc(msg, sessionHeader) {
    if (!msg || typeof msg !== 'object') {
      return { status: 400, body: { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } } };
    }

    const { id, method, params } = msg;
    const hasId = id !== undefined && id !== null;

    // 通知类消息（如 notifications/initialized）无 id，按 MCP Streamable HTTP 规范返回 202
    if (!hasId) {
      return { status: 202, body: null };
    }

    if (method === 'initialize') {
      const sessionId = sessionHeader || crypto.randomUUID();
      sessions.add(sessionId);
      const cfg = getEffectiveConfig();
      return {
        status: 200,
        headers: { 'mcp-session-id': sessionId },
        body: {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: params?.protocolVersion || '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: {
              name: SERVER_NAME,
              title: cfg.bridgeDisplayName,
              version: SERVER_VERSION,
            },
          },
        },
      };
    }

    if (method === 'ping') {
      return { status: 200, body: { jsonrpc: '2.0', id, result: {} } };
    }

    if (method === 'tools/list') {
      return {
        status: 200,
        body: {
          jsonrpc: '2.0',
          id,
          result: { tools: BRIDGE_TOOL_DEFINITIONS },
        },
      };
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      const argsSummary = summarizeToolArgs(toolName, toolArgs);
      const startedAt = Date.now();
      let blocked = false;
      let blockedReason = '';
      let status = 'ok';

      try {
        await companion.checkAndAwaitApproval(toolName, argsSummary);
        const rawResult = await executeTool(toolName, toolArgs);
        const delivered = companion.consumePendingInterjections(argsSummary.taskId || null);
        const finalResult = attachInterjectionsToResult(rawResult, delivered);
        const durationMs = Date.now() - startedAt;

        appendAuditLog(paths.auditLogPath, {
          timestamp: new Date().toISOString(),
          tool: toolName,
          args: argsSummary,
          durationMs,
          blocked: false,
          status: 'ok',
          ...(delivered.length > 0 ? { interjectionsDeliveredCount: delivered.length } : {}),
        });
        companion.recordActivity({
          toolName,
          argsSummary,
          durationMs,
          status: 'ok',
          blocked: false,
          interjectionsDeliveredCount: delivered.length,
        });

        return {
          status: 200,
          body: {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(finalResult, null, 2) }],
            },
          },
        };
      } catch (err) {
        blocked = err instanceof SecurityError || Boolean(err?.blocked);
        blockedReason = blocked ? err.message : '';
        status = blocked ? 'blocked' : 'error';
        const durationMs = Date.now() - startedAt;

        appendAuditLog(paths.auditLogPath, {
          timestamp: new Date().toISOString(),
          tool: toolName,
          args: argsSummary,
          durationMs,
          blocked,
          ...(blockedReason ? { blockedReason } : {}),
          status,
          error: err.message,
        });
        companion.recordActivity({
          toolName,
          argsSummary,
          durationMs,
          status,
          blocked,
          blockedReason,
          error: err.message,
        });

        return {
          status: 200,
          body: {
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(
                    {
                      error: err.message,
                      code: err.code || (blocked ? 'SECURITY_BLOCKED' : 'TOOL_EXECUTION_ERROR'),
                      blocked,
                    },
                    null,
                    2,
                  ),
                },
              ],
            },
          },
        };
      }
    }

    return {
      status: 200,
      body: {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      },
    };
  }

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');

      if (req.method === 'OPTIONS') {
        res.writeHead(204, CORS_HEADERS);
        res.end();
        return;
      }

      // 健康检查接口：绝不暴露 Token
      if (req.method === 'GET' && reqUrl.pathname === '/health') {
        const cfg = getEffectiveConfig();
        const schedStatus = scheduler.getStatus();
        sendJson(res, 200, {
          ok: true,
          service: SERVER_NAME,
          version: SERVER_VERSION,
          bridgeDisplayName: cfg.bridgeDisplayName,
          port: actualPort,
          allowedRootsCount: cfg.allowedRoots.length,
          tunnelConfigured: Boolean(cfg.tunnelUrl),
          oauthEnabled: true,
          localDirFingerprint,
          scheduler: {
            baseMaxConcurrency: schedStatus.baseMaxConcurrency,
            maxDynamicConcurrency: schedStatus.maxDynamicConcurrency,
            effectiveLimit: schedStatus.effectiveLimit,
            activeCount: schedStatus.activeCount,
            queueLength: schedStatus.queueLength,
            inCooldown: schedStatus.inCooldown,
          },
          timestamp: new Date().toISOString(),
        });
        return;
      }

      // RFC 9728 受保护资源元数据
      if (
        req.method === 'GET'
        && (reqUrl.pathname === '/.well-known/oauth-protected-resource'
          || reqUrl.pathname === '/.well-known/oauth-protected-resource/mcp')
      ) {
        const cfg = getEffectiveConfig();
        const publicOrigin = derivePublicOrigin(req, cfg, actualPort);
        sendJson(res, 200, buildProtectedResourceMetadata(publicOrigin));
        return;
      }

      // RFC 8414 授权服务器元数据（兼容 OpenID Discovery 探测路径）
      if (
        req.method === 'GET'
        && (reqUrl.pathname === '/.well-known/oauth-authorization-server'
          || reqUrl.pathname === '/.well-known/openid-configuration')
      ) {
        const cfg = getEffectiveConfig();
        const publicOrigin = derivePublicOrigin(req, cfg, actualPort);
        sendJson(res, 200, buildAuthorizationServerMetadata(publicOrigin));
        return;
      }

      // RFC 7591 动态客户端注册
      if (req.method === 'POST' && reqUrl.pathname === '/oauth/register') {
        const rawBody = await readRequestBody(req);
        let parsed;
        try {
          parsed = rawBody.trim() ? JSON.parse(rawBody) : {};
        } catch {
          throw new OAuthError(400, 'invalid_client_metadata', '请求体必须是合法 JSON');
        }
        const registered = oauth.registerClient(parsed);
        sendJson(res, 201, registered);
        return;
      }

      // OAuth 2.1 授权端点（确认页展示 & 表单提交）
      if (reqUrl.pathname === '/oauth/authorize') {
        if (req.method === 'GET') {
          const cfg = getEffectiveConfig();
          const queryParams = Object.fromEntries(reqUrl.searchParams.entries());
          const { html } = oauth.renderAuthorizePage(queryParams, cfg.bridgeDisplayName);
          sendHtml(res, 200, html);
          return;
        }
        if (req.method === 'POST') {
          const rawBody = await readRequestBody(req);
          let formParams;
          try {
            formParams = parseStructuredBody(req, rawBody);
          } catch {
            throw new OAuthError(400, 'invalid_request', '授权请求体解析失败');
          }
          const outcome = oauth.submitAuthorization(formParams);
          res.writeHead(302, {
            location: outcome.redirectTo,
            'cache-control': 'no-store',
            ...CORS_HEADERS,
          });
          res.end();
          return;
        }
        sendJson(res, 405, { error: 'Method Not Allowed' });
        return;
      }

      // OAuth 2.1 令牌端点
      if (req.method === 'POST' && reqUrl.pathname === '/oauth/token') {
        const rawBody = await readRequestBody(req);
        let body;
        try {
          body = parseStructuredBody(req, rawBody);
        } catch {
          throw new OAuthError(400, 'invalid_request', '令牌请求体解析失败');
        }
        const tokenResponse = oauth.exchangeToken({
          authHeader: req.headers.authorization,
          body,
        });
        sendJson(res, 200, tokenResponse);
        return;
      }

      if (reqUrl.pathname === '/mcp') {
        const cfg = getEffectiveConfig();
        if (!isAuthorizedRequest(req, cfg)) {
          const publicOrigin = derivePublicOrigin(req, cfg, actualPort);
          sendJson(res, 401, {
            error: 'Unauthorized',
            message: 'Missing or invalid Bearer token',
          }, {
            'www-authenticate': `Bearer resource_metadata="${publicOrigin}/.well-known/oauth-protected-resource"`,
          });
          return;
        }

        if (req.method === 'DELETE') {
          const sid = req.headers['mcp-session-id'];
          if (typeof sid === 'string') sessions.delete(sid);
          res.writeHead(204, CORS_HEADERS);
          res.end();
          return;
        }

        if (req.method !== 'POST') {
          sendJson(res, 405, { error: 'Method Not Allowed' });
          return;
        }

        const rawBody = await readRequestBody(req);
        let parsed;
        try {
          parsed = JSON.parse(rawBody);
        } catch {
          sendJson(res, 400, {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error' },
          });
          return;
        }

        const sessionHeader = typeof req.headers['mcp-session-id'] === 'string'
          ? req.headers['mcp-session-id']
          : undefined;

        if (Array.isArray(parsed)) {
          const responses = [];
          for (const item of parsed) {
            const handled = await handleJsonRpc(item, sessionHeader);
            if (handled.body !== null) responses.push(handled.body);
          }
          if (responses.length === 0) {
            res.writeHead(202, CORS_HEADERS);
            res.end();
            return;
          }
          sendJson(res, 200, responses);
          return;
        }

        const handled = await handleJsonRpc(parsed, sessionHeader);
        if (handled.status === 202 || handled.body === null) {
          res.writeHead(202, { ...CORS_HEADERS, ...(handled.headers || {}) });
          res.end();
          return;
        }
        sendJson(res, handled.status, handled.body, handled.headers);
        return;
      }

      // 本地弹性并发调度器 API（仅允许本机直连）
      if (reqUrl.pathname.startsWith('/api/scheduler/')) {
        if (!isLocalDirectRequest(req)) {
          sendLocalJson(res, 403, {
            error: 'Forbidden',
            code: 'LOCAL_DIRECT_ONLY',
            message: '本地调度器接口仅允许本机直连请求',
          });
          return;
        }

        if (req.method === 'GET' && reqUrl.pathname === '/api/scheduler/status') {
          sendLocalJson(res, 200, { ok: true, ...scheduler.getStatus() });
          return;
        }

        const taskMatch = reqUrl.pathname.match(SCHEDULER_TASK_GET_RE);
        if (req.method === 'GET' && taskMatch) {
          const taskId = decodeURIComponent(taskMatch[1]);
          sendLocalJson(res, 200, { ok: true, task: scheduler.getTask(taskId) });
          return;
        }

        if (req.method === 'POST') {
          const rawBody = await readRequestBody(req);
          let payload;
          try {
            payload = rawBody.trim() ? JSON.parse(rawBody) : {};
          } catch {
            sendLocalJson(res, 400, { error: '请求体必须是合法 JSON', code: 'INVALID_JSON' });
            return;
          }

          if (reqUrl.pathname === '/api/scheduler/acquire') {
            const out = scheduler.tryAcquire(payload);
            companion.notifyEvent('scheduler_updated', out.status);
            sendLocalJson(res, 200, { ok: true, ...out });
            return;
          }
          if (reqUrl.pathname === '/api/scheduler/poll') {
            const out = scheduler.pollQueue(payload);
            if (out.acquired) {
              companion.notifyEvent('scheduler_updated', out.status);
            }
            sendLocalJson(res, 200, { ok: true, ...out });
            return;
          }
          if (reqUrl.pathname === '/api/scheduler/update') {
            const out = scheduler.updateTask(payload?.taskId, payload);
            if (out.status) companion.notifyEvent('scheduler_updated', out.status);
            sendLocalJson(res, 200, { ok: true, ...out });
            return;
          }
          if (reqUrl.pathname === '/api/scheduler/heartbeat') {
            const out = scheduler.touchTask(payload?.taskId, payload);
            sendLocalJson(res, 200, { ok: true, ...out });
            return;
          }
          if (reqUrl.pathname === '/api/scheduler/release') {
            const out = scheduler.release(payload?.taskId, payload);
            companion.notifyEvent('scheduler_updated', out.status);
            sendLocalJson(res, 200, { ok: true, ...out });
            return;
          }
          if (reqUrl.pathname === '/api/scheduler/risk') {
            const out = scheduler.reportRisk(payload);
            companion.notifyEvent('scheduler_updated', out.status);
            sendLocalJson(res, 200, { ok: true, ...out });
            return;
          }
        }

        sendLocalJson(res, 404, { error: 'Not Found' });
        return;
      }

      // 本地伴侣管理 API（硬性安全红线：仅允许本机直连且禁止包含明文 Token）
      if (reqUrl.pathname.startsWith('/api/companion/')) {
        if (!isLocalDirectRequest(req)) {
          sendLocalJson(res, 403, {
            error: 'Forbidden',
            code: 'LOCAL_DIRECT_ONLY',
            message: '本地伴侣管理接口仅允许本机直连请求，禁止经由反向代理或公网隧道访问',
          });
          return;
        }

        if (req.method === 'GET' && reqUrl.pathname === '/api/companion/state') {
          const cfg = getEffectiveConfig();
          sendLocalJson(res, 200, {
            ok: true,
            bridge: buildSafeBridgeInfo(cfg, actualPort),
            scheduler: scheduler.getStatus(),
            ...companion.getState(),
          });
          return;
        }

        if (req.method === 'GET' && reqUrl.pathname === '/api/companion/events') {
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-store',
            connection: 'keep-alive',
          });

          const writeSse = (eventName, payload) => {
            if (res.writableEnded || res.destroyed) return;
            res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
          };

          const cfg = getEffectiveConfig();
          writeSse('snapshot', {
            ok: true,
            bridge: buildSafeBridgeInfo(cfg, actualPort),
            scheduler: scheduler.getStatus(),
            ...companion.getState(),
          });

          const unsubscribe = companion.subscribe((evt) => {
            writeSse(evt.type, evt);
          });

          const keepaliveTimer = setInterval(() => {
            if (!res.writableEnded && !res.destroyed) {
              res.write(': keepalive\n\n');
            }
          }, 15_000);
          if (typeof keepaliveTimer.unref === 'function') {
            keepaliveTimer.unref();
          }

          const clientRecord = {
            close() {
              clearInterval(keepaliveTimer);
              unsubscribe();
              if (!res.writableEnded && !res.destroyed) {
                res.end();
              }
            },
          };
          sseClients.add(clientRecord);

          res.on('close', () => {
            sseClients.delete(clientRecord);
            clientRecord.close();
          });
          return;
        }

        const resolveMatch = reqUrl.pathname.match(COMPANION_APPROVAL_RESOLVE_RE);
        if (req.method === 'POST' && resolveMatch) {
          const approvalId = decodeURIComponent(resolveMatch[1]);
          const rawBody = await readRequestBody(req);
          let payload;
          try {
            payload = rawBody.trim() ? JSON.parse(rawBody) : {};
          } catch {
            sendLocalJson(res, 400, { error: '请求体必须是合法 JSON', code: 'INVALID_JSON' });
            return;
          }
          const resolved = companion.resolveApproval(approvalId, payload);
          sendLocalJson(res, 200, { ok: true, ...resolved });
          return;
        }

        if (req.method === 'POST' && reqUrl.pathname === '/api/companion/policies') {
          const rawBody = await readRequestBody(req);
          let payload;
          try {
            payload = rawBody.trim() ? JSON.parse(rawBody) : {};
          } catch {
            sendLocalJson(res, 400, { error: '请求体必须是合法 JSON', code: 'INVALID_JSON' });
            return;
          }
          const policies = companion.setPolicies(payload);
          sendLocalJson(res, 200, { ok: true, policies, state: companion.getState() });
          return;
        }

        if (req.method === 'POST' && reqUrl.pathname === '/api/companion/interject') {
          const rawBody = await readRequestBody(req);
          let payload;
          try {
            payload = rawBody.trim() ? JSON.parse(rawBody) : {};
          } catch {
            sendLocalJson(res, 400, { error: '请求体必须是合法 JSON', code: 'INVALID_JSON' });
            return;
          }
          const interjection = companion.addInterjection(payload);
          sendLocalJson(res, 201, { ok: true, interjection });
          return;
        }

        const withdrawMatch = reqUrl.pathname.match(COMPANION_INTERJECT_WITHDRAW_RE);
        if (req.method === 'DELETE' && withdrawMatch) {
          const interjectionId = decodeURIComponent(withdrawMatch[1]);
          const result = companion.withdrawInterjection(interjectionId);
          sendLocalJson(res, 200, { ok: true, ...result });
          return;
        }

        if (req.method === 'POST' && reqUrl.pathname === '/api/companion/waiting') {
          const rawBody = await readRequestBody(req);
          let payload;
          try {
            payload = rawBody.trim() ? JSON.parse(rawBody) : {};
          } catch {
            sendLocalJson(res, 400, { error: '请求体必须是合法 JSON', code: 'INVALID_JSON' });
            return;
          }
          const alert = companion.reportWaitingState(payload);
          companion.notifyEvent('waiting_state_updated', alert);
          sendLocalJson(res, 200, { ok: true, alert });
          return;
        }

        const waitingDeleteMatch = reqUrl.pathname.match(COMPANION_WAITING_DELETE_RE);
        if (req.method === 'DELETE' && waitingDeleteMatch) {
          const taskId = decodeURIComponent(waitingDeleteMatch[1]);
          const result = companion.clearWaitingState(taskId);
          companion.notifyEvent('waiting_state_cleared', { taskId, ...result });
          sendLocalJson(res, 200, { ok: true, ...result });
          return;
        }

        if (req.method === 'POST' && reqUrl.pathname === '/api/companion/roots') {
          const rawBody = await readRequestBody(req);
          let payload;
          try {
            payload = rawBody.trim() ? JSON.parse(rawBody) : {};
          } catch {
            sendLocalJson(res, 400, { error: '请求体必须是合法 JSON', code: 'INVALID_JSON' });
            return;
          }

          const action = payload?.action;
          const rawTargetPath = typeof payload?.path === 'string' ? payload.path.trim() : '';
          if (action !== 'add' && action !== 'remove') {
            sendLocalJson(res, 400, { error: 'action 仅允许 add 或 remove', code: 'INVALID_ROOT_ACTION' });
            return;
          }
          if (!rawTargetPath) {
            sendLocalJson(res, 400, { error: 'path 必须为非空路径', code: 'INVALID_ROOT_PATH' });
            return;
          }

          const resolvedPath = path.resolve(rawTargetPath);
          if (action === 'add' && (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isDirectory())) {
            sendLocalJson(res, 400, {
              error: `目录不存在或不是有效目录: ${resolvedPath}`,
              code: 'ROOT_DIR_NOT_FOUND',
            });
            return;
          }

          const saved = updateAllowedRootsAtomic(
            { action, roots: [resolvedPath] },
            { projectRoot: options.projectRoot, configPath: options.configPath },
          );
          if (options.allowedRoots !== undefined) {
            staticOverride.allowedRoots = saved.allowedRoots;
          }
          companion.notifyEvent('roots_updated', { allowedRoots: saved.allowedRoots });
          sendLocalJson(res, 200, { ok: true, allowedRoots: saved.allowedRoots });
          return;
        }

        sendLocalJson(res, 404, { error: 'Not Found' });
        return;
      }

      sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
      if (err instanceof OAuthError) {
        const extra = err.statusCode === 401 && err.error === 'invalid_client'
          ? { 'www-authenticate': 'Basic realm="gemini-ultra-worker-bridge"' }
          : {};
        sendJson(res, err.statusCode, err.toJSON(), extra);
        return;
      }
      if (Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 500) {
        sendLocalJson(res, err.statusCode, {
          error: err.message,
          code: err.code || 'BAD_REQUEST',
        });
        return;
      }
      sendJson(res, 500, { error: err.message || 'Internal Server Error' });
    }
  });

  // 消除 Node 默认 5s keepAliveTimeout 与 nginx upstream 保持连接窗口的 502 竞态
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;
  server.requestTimeout = 300_000;

  const initialConfig = getEffectiveConfig();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(initialConfig.port, initialConfig.host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const address = server.address();
  actualPort = typeof address === 'object' && address ? address.port : initialConfig.port;

  return {
    server,
    port: actualPort,
    host: initialConfig.host,
    paths,
    oauth,
    companion,
    scheduler,
    getEffectiveConfig,
    async close() {
      companion.destroy();
      for (const client of Array.from(sseClients)) {
        client.close();
      }
      sseClients.clear();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function appendBridgeLifecycleLog(logPath, level, message, knownSecrets = []) {
  if (!logPath) return;
  try {
    appendSanitizedLog(logPath, {
      level,
      message,
      knownSecrets,
    });
  } catch {
    // 忽略生命周期日志写入失败
  }
}

function safeStderrWrite(text) {
  try {
    process.stderr.write(text);
  } catch {
    // 忽略无 stdio 句柄场景下的写入异常
  }
}

async function probeLocalBridgeIdentity(host, port, expectedFingerprint, timeoutMs = 1000) {
  const rawHost = String(host || '127.0.0.1').trim();
  const targetHost = rawHost === '0.0.0.0' || rawHost === '::' ? '127.0.0.1' : rawHost;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://${targetHost}:${port}/health`, { signal: controller.signal });
    const data = await res.json().catch(() => null);
    return {
      reachable: res.ok && Boolean(data?.ok),
      fingerprintMatched: data?.localDirFingerprint ? data.localDirFingerprint === expectedFingerprint : true,
      data,
    };
  } catch {
    return { reachable: false, fingerprintMatched: false, data: null };
  } finally {
    clearTimeout(timer);
  }
}

async function checkExistingBridgeAlive(existing, config, expectedFingerprint) {
  const existingPid = Number(existing?.pid);
  if (!Number.isInteger(existingPid) || existingPid <= 0 || existingPid === process.pid) {
    return { alive: false, pid: null };
  }
  if (!isPidAlive(existingPid)) {
    return { alive: false, pid: existingPid };
  }
  if (existing?.localDirFingerprint && existing.localDirFingerprint !== expectedFingerprint) {
    return { alive: false, pid: existingPid };
  }

  const probe = await probeLocalBridgeIdentity(
    existing?.host || config?.host || '127.0.0.1',
    existing?.port || config?.port || 37820,
    expectedFingerprint,
    1000,
  );
  if (probe.reachable) {
    return { alive: probe.fingerprintMatched, pid: existingPid };
  }

  // 若 /health 暂不可达，校验 PID 身份与启动年龄，防止 Windows PID 复用误判
  const identity = verifyProcessIdentity(existingPid, { commandLinePattern: /server\.mjs/i }, { bypassCache: true });
  if (identity.matched === false) {
    return { alive: false, pid: existingPid };
  }
  const startedAtMs = Date.parse(existing?.startedAt || '') || 0;
  const ageMs = startedAtMs > 0 ? Date.now() - startedAtMs : Number.POSITIVE_INFINITY;
  if (ageMs <= 10_000 && identity.alive) {
    return { alive: true, pid: existingPid };
  }
  return { alive: false, pid: existingPid };
}

/** CLI 直接启动入口 */
async function main() {
  const preLoaded = loadOrInitConfig();
  const knownSecrets = preLoaded.config?.token ? [preLoaded.config.token] : [];
  const logPath = preLoaded.paths.bridgeLogPath;
  const localDirFingerprint = computeLocalDirFingerprint(preLoaded.paths.localDir);
  const launchMethod = process.env.GEMINI_ULTRA_LAUNCH_METHOD || 'direct';

  process.on('uncaughtException', (err) => {
    appendBridgeLifecycleLog(logPath, 'FATAL', `uncaughtException: ${err?.stack || err?.message || err}`, knownSecrets);
    safeStderrWrite(`[${SERVER_NAME}] FATAL uncaughtException: ${redactSecrets(err?.message || err, knownSecrets)}\n`);
    process.exit(1);
  });

  process.on('unhandledRejection', (reason) => {
    const detail = reason instanceof Error ? reason.stack || reason.message : String(reason);
    appendBridgeLifecycleLog(logPath, 'ERROR', `unhandledRejection: ${detail}`, knownSecrets);
  });

  if (fs.existsSync(preLoaded.paths.pidPath)) {
    try {
      const existing = JSON.parse(fs.readFileSync(preLoaded.paths.pidPath, 'utf8'));
      const aliveCheck = await checkExistingBridgeAlive(existing, preLoaded.config, localDirFingerprint);
      if (aliveCheck.alive) {
        appendBridgeLifecycleLog(
          logPath,
          'WARN',
          `拒绝重复启动: 已有存活 Bridge 实例 pid=${aliveCheck.pid} fingerprint=${localDirFingerprint}`,
          knownSecrets,
        );
        safeStderrWrite(`[${SERVER_NAME}] 检测到已有存活 Bridge 实例 (pid=${aliveCheck.pid})，拒绝重复启动。\n`);
        process.exit(1);
      }
      fs.rmSync(preLoaded.paths.pidPath, { force: true });
    } catch {
      // 忽略损坏 pid 文件
    }
  }

  try {
    fs.rmSync(preLoaded.paths.bridgeStopIntentPath, { force: true });
  } catch {
    // 忽略停机标记清理
  }

  const instance = await createBridgeServer();
  instance.server.on('error', (err) => {
    appendBridgeLifecycleLog(logPath, 'ERROR', `http.Server error: ${err?.stack || err?.message || err}`, knownSecrets);
  });

  const cfg = instance.getEffectiveConfig();
  fs.mkdirSync(instance.paths.localDir, { recursive: true });
  fs.writeFileSync(
    instance.paths.pidPath,
    JSON.stringify({
      pid: process.pid,
      ppid: process.ppid,
      host: instance.host,
      port: instance.port,
      version: SERVER_VERSION,
      launchMethod,
      localDirFingerprint,
      startedAt: new Date().toISOString(),
    }),
    'utf8',
  );

  appendBridgeLifecycleLog(
    logPath,
    'INFO',
    `Bridge started pid=${process.pid} ppid=${process.ppid} version=${SERVER_VERSION} launchMethod=${launchMethod} listen=${instance.host}:${instance.port} allowedRoots=${cfg.allowedRoots.length} fingerprint=${localDirFingerprint}`,
    knownSecrets,
  );
  safeStderrWrite(
    `[${SERVER_NAME}] Listening on http://${instance.host}:${instance.port}/mcp (bridge="${cfg.bridgeDisplayName}", allowedRoots=${cfg.allowedRoots.length})\n`,
  );

  if (process.env.GEMINI_ULTRA_DISABLE_WATCHDOG !== '1') {
    try {
      ensureWatchdogRunning(instance.paths, { projectRoot: instance.paths.projectRoot, configPath: instance.paths.configPath, waitReadyMs: 0 });
    } catch (err) {
      appendBridgeLifecycleLog(logPath, 'WARN', `Watchdog 懒启动异常: ${err?.message || err}`, knownSecrets);
    }
  }

  let shuttingDown = false;
  const cleanup = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    appendBridgeLifecycleLog(logPath, 'INFO', `Bridge shutting down on signal=${signal} pid=${process.pid}`, knownSecrets);
    try {
      if (fs.existsSync(instance.paths.pidPath)) {
        fs.unlinkSync(instance.paths.pidPath);
      }
    } catch {
      // 忽略清理失败
    }
    await instance.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void cleanup('SIGINT'));
  process.on('SIGTERM', () => void cleanup('SIGTERM'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    try {
      const preLoaded = loadOrInitConfig();
      const knownSecrets = preLoaded.config?.token ? [preLoaded.config.token] : [];
      appendBridgeLifecycleLog(
        preLoaded.paths.bridgeLogPath,
        'FATAL',
        `Bridge 启动失败: ${err?.stack || err?.message || err}`,
        knownSecrets,
      );
    } catch {
      // 忽略启动失败兜底日志异常
    }
    safeStderrWrite(`[${SERVER_NAME}] 启动失败: ${err.stack || err.message}\n`);
    process.exit(1);
  });
}
