import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadOrInitConfig } from './config.mjs';
import { SecurityError } from './security.mjs';
import { BRIDGE_TOOL_DEFINITIONS, createBridgeToolExecutor } from './tools.mjs';

const SERVER_NAME = 'gemini-ultra-worker-bridge';
const SERVER_VERSION = '0.1.0';
const MAX_BODY_BYTES = 4 * 1024 * 1024;

/**
 * 常量时间校验 `Authorization: Bearer <token>` 请求头。
 * 通过对期望值与输入值取 SHA-256 摘要后调用 `crypto.timingSafeEqual`，避免长度泄露与时序侧信道。
 * @param {string | undefined} authHeader
 * @param {string} expectedToken
 * @returns {boolean}
 */
export function verifyBearerHeader(authHeader, expectedToken) {
  if (typeof authHeader !== 'string' || typeof expectedToken !== 'string' || !expectedToken) {
    return false;
  }
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  const provided = match[1].trim();
  if (!provided) return false;

  const expectedDigest = crypto.createHash('sha256').update(expectedToken, 'utf8').digest();
  const providedDigest = crypto.createHash('sha256').update(provided, 'utf8').digest();
  return crypto.timingSafeEqual(expectedDigest, providedDigest);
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
    ...extraHeaders,
  });
  res.end(body);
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

  const sessions = new Set();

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
          timestamp: new Date().toISOString(),
        });
        return;
      }

      if (reqUrl.pathname === '/mcp') {
        const cfg = getEffectiveConfig();
        if (!verifyBearerHeader(req.headers.authorization, cfg.token)) {
          sendJson(res, 401, {
            error: 'Unauthorized',
            message: 'Missing or invalid Bearer token',
          });
          return;
        }

        if (req.method === 'DELETE') {
          const sid = req.headers['mcp-session-id'];
          if (typeof sid === 'string') sessions.delete(sid);
          res.writeHead(204);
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
            res.writeHead(202);
            res.end();
            return;
          }
          sendJson(res, 200, responses);
          return;
        }

        const handled = await handleJsonRpc(parsed, sessionHeader);
        if (handled.status === 202 || handled.body === null) {
          res.writeHead(202, handled.headers || {});
          res.end();
          return;
        }
        sendJson(res, handled.status, handled.body, handled.headers);
        return;
      }

      sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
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
  const actualPort = typeof address === 'object' && address ? address.port : initialConfig.port;

  return {
    server,
    port: actualPort,
    host: initialConfig.host,
    paths,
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
