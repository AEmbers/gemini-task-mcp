import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadOrInitConfig } from './config.mjs';
import {
  buildAuthorizationServerMetadata,
  buildProtectedResourceMetadata,
  createOAuthManager,
  OAuthError,
} from './oauth.mjs';
import { SecurityError } from './security.mjs';
import { BRIDGE_TOOL_DEFINITIONS, createBridgeToolExecutor } from './tools.mjs';

const SERVER_NAME = 'gemini-ultra-worker-bridge';
const SERVER_VERSION = '0.1.0';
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
  fs.mkdirSync(path.dirname(auditLogPath), { recursive: true });
  fs.appendFileSync(auditLogPath, `${JSON.stringify(entry)}\n`, 'utf8');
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

  const executeTool = createBridgeToolExecutor({
    getConfig: getEffectiveConfig,
    tasksDir: paths.tasksDir,
  });

  const oauth = createOAuthManager({
    storePath: paths.oauthStorePath,
    getConfig: getEffectiveConfig,
  });

  const sessions = new Set();
  let actualPort = loaded.config.port;

  function isAuthorizedRequest(req, cfg) {
    if (verifyBearerHeader(req.headers.authorization, cfg.token)) {
      return true;
    }
    const provided = extractBearerToken(req.headers.authorization);
    if (!provided) return false;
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
      const startedAt = Date.now();
      let blocked = false;
      let blockedReason = '';
      let status = 'ok';

      try {
        const result = await executeTool(toolName, toolArgs);
        appendAuditLog(paths.auditLogPath, {
          timestamp: new Date().toISOString(),
          tool: toolName,
          args: summarizeToolArgs(toolName, toolArgs),
          durationMs: Date.now() - startedAt,
          blocked: false,
          status: 'ok',
        });
        return {
          status: 200,
          body: {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            },
          },
        };
      } catch (err) {
        blocked = err instanceof SecurityError || Boolean(err?.blocked);
        blockedReason = blocked ? err.message : '';
        status = blocked ? 'blocked' : 'error';

        appendAuditLog(paths.auditLogPath, {
          timestamp: new Date().toISOString(),
          tool: toolName,
          args: summarizeToolArgs(toolName, toolArgs),
          durationMs: Date.now() - startedAt,
          blocked,
          ...(blockedReason ? { blockedReason } : {}),
          status,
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
        sendJson(res, 200, {
          ok: true,
          service: SERVER_NAME,
          version: SERVER_VERSION,
          bridgeDisplayName: cfg.bridgeDisplayName,
          port: cfg.port,
          allowedRootsCount: cfg.allowedRoots.length,
          tunnelConfigured: Boolean(cfg.tunnelUrl),
          oauthEnabled: true,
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

      sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
      if (err instanceof OAuthError) {
        const extra = err.statusCode === 401 && err.error === 'invalid_client'
          ? { 'www-authenticate': 'Basic realm="gemini-ultra-worker-bridge"' }
          : {};
        sendJson(res, err.statusCode, err.toJSON(), extra);
        return;
      }
      sendJson(res, 500, { error: err.message || 'Internal Server Error' });
    }
  });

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
    getEffectiveConfig,
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/** CLI 直接启动入口 */
async function main() {
  const instance = await createBridgeServer();
  const cfg = instance.getEffectiveConfig();
  fs.mkdirSync(instance.paths.localDir, { recursive: true });
  fs.writeFileSync(
    instance.paths.pidPath,
    JSON.stringify({ pid: process.pid, host: instance.host, port: instance.port, startedAt: new Date().toISOString() }),
    'utf8',
  );

  process.stderr.write(
    `[${SERVER_NAME}] Listening on http://${instance.host}:${instance.port}/mcp (bridge="${cfg.bridgeDisplayName}", allowedRoots=${cfg.allowedRoots.length})\n`,
  );

  const cleanup = async () => {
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

  process.on('SIGINT', () => void cleanup());
  process.on('SIGTERM', () => void cleanup());
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    process.stderr.write(`[${SERVER_NAME}] 启动失败: ${err.stack || err.message}\n`);
    process.exit(1);
  });
}
