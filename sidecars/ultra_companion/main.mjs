#!/usr/bin/env node
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadOrInitConfig, saveConfigPatch, updateAllowedRootsAtomic } from '../../src/bridge/config.mjs';
import { clearProcessInfoCache, launchDetachedProcess, verifyProcessIdentity } from '../../src/bridge/detached-launch.mjs';
import { isPidAlive, withFileLock } from '../../src/bridge/lock.mjs';
import { computeLocalDirFingerprint, createCrossProcessScheduler } from '../../src/bridge/scheduler.mjs';
import { isLocalDirectRequest } from '../../src/bridge/server.mjs';
import { ensureWatchdogRunning, stopWatchdog } from '../../src/watchdog/daemon.mjs';
import { renderCompanionHtml } from './ui.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_PROJECT_ROOT = path.resolve(__dirname, '../..');
const DEFAULT_SIDE_PORT = Number.parseInt(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || '37821', 10);
const MAX_BODY_BYTES = 2 * 1024 * 1024;

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

function sendHtml(res, statusCode, html) {
  res.writeHead(statusCode, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-frame-options': 'SAMEORIGIN',
  });
  res.end(html);
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('请求体超出大小限制'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildSafeBridgeSnapshot(cfg) {
  const cleanTunnel = typeof cfg?.tunnelUrl === 'string' ? cfg.tunnelUrl.trim().replace(/\/+$/, '') : '';
  return {
    service: 'gemini-ultra-worker-bridge',
    version: '0.2.0',
    host: cfg.host || '127.0.0.1',
    port: cfg.port || 37820,
    bridgeDisplayName: cfg.bridgeDisplayName || 'Gemini Task',
    allowedRoots: Array.isArray(cfg.allowedRoots) ? [...cfg.allowedRoots] : [],
    tunnelUrl: cleanTunnel,
    mcpEndpoint: cleanTunnel ? `${cleanTunnel}/mcp` : '',
    tokenConfigured: Boolean(cfg.token),
  };
}

/**
 * 创建并启动 Antigravity 原生右侧边栏 Sidecar 服务。
 * @param {{
 *   projectRoot?: string,
 *   configPath?: string,
 *   host?: string,
 *   port?: number,
 *   autoStartBridge?: boolean,
 *   bridgeEntry?: string,
 * }} [options]
 */
export async function createCompanionSidecarServer(options = {}) {
  const projectRoot = options.projectRoot ? path.resolve(options.projectRoot) : DEFAULT_PROJECT_ROOT;
  const configPath = options.configPath;
  const bridgeEntry = options.bridgeEntry || path.join(projectRoot, 'src', 'bridge', 'server.mjs');
  const listenHost = options.host || '127.0.0.1';
  const listenPort = Number.isInteger(options.port) ? options.port : DEFAULT_SIDE_PORT;

  let managedBridgeChild = null;
  let lifecycleMutex = Promise.resolve();

  function loadCfg() {
    return loadOrInitConfig({ projectRoot, configPath });
  }

  function resolveBridgeTarget(cfg) {
    const rawHost = String(cfg.host || '127.0.0.1').trim();
    const targetHost = rawHost === '0.0.0.0' || rawHost === '::' ? '127.0.0.1' : rawHost;
    return { host: targetHost, port: cfg.port };
  }

  async function probeBridge(timeoutMs = 1500) {
    const { config, paths } = loadCfg();
    const expectedFingerprint = computeLocalDirFingerprint(paths.localDir);
    const { host, port } = resolveBridgeTarget(config);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`http://${host}:${port}/health`, { signal: controller.signal });
      const data = await res.json();
      const fpMatched = !data?.localDirFingerprint || data.localDirFingerprint === expectedFingerprint;
      return { running: res.ok && Boolean(data?.ok) && fpMatched, host, port, data };
    } catch {
      return { running: false, host, port };
    } finally {
      clearTimeout(timer);
    }
  }

  function getOfflineScheduler() {
    const { paths } = loadCfg();
    return createCrossProcessScheduler({
      statePath: paths.schedulerStatePath,
      lockPath: paths.schedulerLockPath,
      tasksDir: paths.tasksDir,
      getConfig: () => loadCfg().config,
    });
  }

  async function startBridgeInternal() {
    const existing = await probeBridge();
    if (existing.running) {
      return { running: true, alreadyRunning: true, host: existing.host, port: existing.port };
    }

    const { config, paths } = loadCfg();
    const expectedFingerprint = computeLocalDirFingerprint(paths.localDir);
    return await withFileLock(
      paths.bridgeStartLockPath,
      async () => {
        const secondProbe = await probeBridge();
        if (secondProbe.running) {
          return { running: true, alreadyRunning: true, host: secondProbe.host, port: secondProbe.port };
        }

        if (fs.existsSync(paths.pidPath)) {
          try {
            const pidData = JSON.parse(fs.readFileSync(paths.pidPath, 'utf8'));
            const existingPid = Number(pidData?.pid);
            const fpOk = !pidData?.localDirFingerprint || pidData.localDirFingerprint === expectedFingerprint;
            const identity = fpOk && isPidAlive(existingPid) && existingPid !== process.pid
              ? verifyProcessIdentity(existingPid, { commandLinePattern: /server\.mjs/i }, { bypassCache: true })
              : { alive: false, matched: false };

            if (identity.alive && identity.matched !== false) {
              const waitDeadline = Date.now() + 2500;
              while (Date.now() < waitDeadline) {
                const h = await probeBridge(600);
                if (h.running) {
                  return { running: true, alreadyRunning: true, host: h.host, port: h.port };
                }
                await sleep(150);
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
        try {
          fs.rmSync(paths.bridgeStopIntentPath, { force: true });
        } catch {
          // 忽略停机标记清理
        }

        const launched = launchDetachedProcess({
          command: process.execPath,
          args: [bridgeEntry],
          cwd: projectRoot,
          logPath: paths.bridgeLogPath,
          env: {
            ...process.env,
            GEMINI_ULTRA_LOCAL_DIR: paths.localDir,
            GEMINI_ULTRA_CONFIG_PATH: paths.configPath,
          },
        });

        let spawnError = null;
        if (launched.child) {
          managedBridgeChild = launched.child;
          launched.child.once('error', (err) => {
            spawnError = err;
          });
          launched.child.once('exit', () => {
            if (managedBridgeChild === launched.child) {
              managedBridgeChild = null;
            }
          });
        } else {
          managedBridgeChild = null;
        }

        const deadline = Date.now() + 6000;
        while (Date.now() < deadline) {
          if (spawnError) {
            throw spawnError;
          }
          if (launched.child && !managedBridgeChild && launched.child.exitCode !== null) {
            throw new Error(`Bridge 进程意外退出 (exitCode=${launched.child.exitCode})`);
          }
          const health = await probeBridge(800);
          if (health.running) {
            return {
              running: true,
              pid: launched.pid,
              launchMethod: launched.launchMethod,
              host: health.host,
              port: health.port,
            };
          }
          await sleep(150);
        }

        throw new Error(`Bridge 启动超时（期望监听 ${config.host}:${config.port}）`);
      },
      { timeoutMs: 15_000, staleMs: 15_000 },
    );
  }

  async function stopBridgeInternal() {
    const { paths } = loadCfg();
    try {
      fs.mkdirSync(paths.localDir, { recursive: true });
      fs.writeFileSync(paths.bridgeStopIntentPath, new Date().toISOString(), 'utf8');
    } catch {
      // 忽略停机标记写入异常
    }
    try {
      stopWatchdog(paths);
    } catch {
      // 忽略 Watchdog 停止异常
    }

    if (managedBridgeChild && !managedBridgeChild.killed) {
      const child = managedBridgeChild;
      try {
        child.kill('SIGTERM');
      } catch {
        // 忽略终止异常
      }
      const waitDeadline = Date.now() + 2500;
      while (managedBridgeChild === child && Date.now() < waitDeadline) {
        await sleep(100);
      }
      if (managedBridgeChild === child) {
        try {
          child.kill('SIGKILL');
        } catch {
          // 忽略强杀异常
        }
        managedBridgeChild = null;
      }
    }

    if (fs.existsSync(paths.pidPath)) {
      try {
        const pidInfo = JSON.parse(fs.readFileSync(paths.pidPath, 'utf8'));
        const pid = Number(pidInfo?.pid);
        if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
          const identity = verifyProcessIdentity(pid, { commandLinePattern: /server\.mjs/i }, { bypassCache: true });
          if (identity.matched !== false) {
            try {
              process.kill(pid, 'SIGTERM');
            } catch {
              // 进程可能已退出
            }
            clearProcessInfoCache(pid);
          }
        }
      } catch {
        // 忽略无效 pid 文件
      }
      try {
        fs.unlinkSync(paths.pidPath);
      } catch {
        // 忽略清理失败
      }
    }

    const deadline = Date.now() + 2500;
    while (Date.now() < deadline) {
      const health = await probeBridge(500);
      if (!health.running) {
        return { running: false };
      }
      await sleep(100);
    }

    const finalProbe = await probeBridge(500);
    return { running: finalProbe.running };
  }

  function runBridgeAction(action) {
    const task = lifecycleMutex.then(async () => {
      if (action === 'start') return await startBridgeInternal();
      if (action === 'stop') return await stopBridgeInternal();
      if (action === 'restart') {
        await stopBridgeInternal();
        return await startBridgeInternal();
      }
      const err = new Error(`无效的 Bridge 控制动作: ${action}`);
      err.statusCode = 400;
      throw err;
    });
    lifecycleMutex = task.catch(() => {});
    return task;
  }

  /** 离线兜底处理本地可写配置（白名单目录与策略） */
  async function handleOfflineFallback(req, res, pathname) {
    const loaded = loadCfg();
    const cfg = loaded.config;

    if (req.method === 'GET' && pathname === '/api/companion/state') {
      sendJson(res, 200, {
        ok: false,
        offline: true,
        bridge: buildSafeBridgeSnapshot(cfg),
        scheduler: getOfflineScheduler().getStatus(),
        policies: cfg.toolPolicies,
        sessionApprovedCategories: [],
        pendingApprovals: [],
        approvalHistory: [],
        pendingInterjections: [],
        deliveredInterjections: [],
        recentActivities: [],
        serverTime: new Date().toISOString(),
      });
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/scheduler/status') {
      sendJson(res, 200, {
        ok: true,
        offline: true,
        ...getOfflineScheduler().getStatus(),
      });
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/companion/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      });
      res.write('event: offline\ndata: {"offline":true}\n\n');
      res.end();
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/companion/policies') {
      const rawBody = await readRequestBody(req);
      let payload;
      try {
        payload = rawBody.trim() ? JSON.parse(rawBody) : {};
      } catch {
        sendJson(res, 400, { error: '请求体必须是合法 JSON' });
        return true;
      }
      const next = saveConfigPatch({ toolPolicies: payload }, { projectRoot, configPath });
      sendJson(res, 200, { ok: true, offline: true, policies: next.toolPolicies });
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/companion/roots') {
      const rawBody = await readRequestBody(req);
      let payload;
      try {
        payload = rawBody.trim() ? JSON.parse(rawBody) : {};
      } catch {
        sendJson(res, 400, { error: '请求体必须是合法 JSON' });
        return true;
      }

      const action = payload?.action;
      const rawTargetPath = typeof payload?.path === 'string' ? payload.path.trim() : '';
      if ((action !== 'add' && action !== 'remove') || !rawTargetPath) {
        sendJson(res, 400, { error: '参数无效' });
        return true;
      }

      const resolved = path.resolve(rawTargetPath);
      if (action === 'add' && (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory())) {
        sendJson(res, 400, { error: `目录不存在或不是有效目录: ${resolved}` });
        return true;
      }
      const saved = updateAllowedRootsAtomic(
        { action, roots: [resolved] },
        { projectRoot, configPath },
      );
      sendJson(res, 200, { ok: true, offline: true, allowedRoots: saved.allowedRoots });
      return true;
    }

    sendJson(res, 503, {
      ok: false,
      offline: true,
      error: 'Bridge 当前离线，请先点击顶部「启动」按钮',
    });
    return true;
  }

  /**
   * 反向代理 `/api/companion/*` 到本机 Bridge。
   * 严禁附带任何 x-forwarded-* / cf-connecting-ip 头，确保 Bridge 识别为本机直连。
   */
  function proxyToBridge(req, res, reqUrl) {
    const { config } = loadCfg();
    const { host, port } = resolveBridgeTarget(config);

    const forwardHeaders = {};
    for (const key of ['content-type', 'accept', 'content-length', 'last-event-id']) {
      if (req.headers[key] !== undefined) {
        forwardHeaders[key] = req.headers[key];
      }
    }

    const proxyReq = http.request(
      {
        host,
        port,
        method: req.method,
        path: `${reqUrl.pathname}${reqUrl.search}`,
        headers: forwardHeaders,
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode || 200, proxyRes.headers);
        proxyRes.pipe(res);
      },
    );

    proxyReq.on('error', async () => {
      if (res.headersSent) {
        if (!res.writableEnded) res.end();
        return;
      }
      try {
        await handleOfflineFallback(req, res, reqUrl.pathname);
      } catch (err) {
        if (!res.headersSent) {
          sendJson(res, 500, { error: err.message || 'Sidecar proxy fallback error' });
        }
      }
    });

    res.on('close', () => {
      if (!res.writableEnded && !proxyReq.destroyed) {
        proxyReq.destroy();
      }
    });

    if (req.method === 'GET' || req.method === 'HEAD') {
      proxyReq.end();
    } else {
      req.pipe(proxyReq);
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');

      if (req.method === 'GET' && reqUrl.pathname === '/') {
        sendHtml(res, 200, renderCompanionHtml());
        return;
      }

      if (req.method === 'GET' && reqUrl.pathname === '/health') {
        const bridgeHealth = await probeBridge(800);
        sendJson(res, 200, {
          ok: true,
          service: 'gemini-ultra-companion-sidecar',
          bridgeRunning: bridgeHealth.running,
          bridgePort: bridgeHealth.port,
        });
        return;
      }

      if (reqUrl.pathname === '/api/bridge/control' && req.method === 'POST') {
        if (!isLocalDirectRequest(req)) {
          sendJson(res, 403, { error: 'Forbidden', message: '仅允许本机直连控制 Bridge' });
          return;
        }
        const rawBody = await readRequestBody(req);
        let payload;
        try {
          payload = rawBody.trim() ? JSON.parse(rawBody) : {};
        } catch {
          sendJson(res, 400, { error: '请求体必须是合法 JSON' });
          return;
        }
        const action = payload?.action;
        if (!['start', 'restart', 'stop'].includes(action)) {
          sendJson(res, 400, { error: 'action 仅支持 start | restart | stop' });
          return;
        }
        const result = await runBridgeAction(action);
        const { config } = loadCfg();
        sendJson(res, 200, {
          ok: true,
          action,
          ...result,
          bridge: buildSafeBridgeSnapshot(config),
        });
        return;
      }

      if (reqUrl.pathname.startsWith('/api/companion/') || reqUrl.pathname.startsWith('/api/scheduler/')) {
        if (!isLocalDirectRequest(req)) {
          sendJson(res, 403, { error: 'Forbidden', message: '仅允许本机直连访问伴侣接口' });
          return;
        }
        proxyToBridge(req, res, reqUrl);
        return;
      }

      sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
      if (!res.headersSent) {
        const code = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
        sendJson(res, code, { error: err.message || 'Internal Server Error' });
      }
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, listenHost, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : listenPort;

  if (options.autoStartBridge !== false) {
    // 后台探测并按需启动 Bridge 与 Watchdog（不阻塞 Sidecar 首帧 Web UI 响应）
    void runBridgeAction('start').catch((err) => {
      process.stderr.write(`[ultra_companion] 自动拉起 Bridge 失败: ${err.message}\n`);
    });
    if (options.autoStartWatchdog !== false && process.env.GEMINI_ULTRA_DISABLE_WATCHDOG !== '1') {
      try {
        const { paths } = loadCfg();
        ensureWatchdogRunning(paths, { projectRoot, configPath, waitReadyMs: 0 });
      } catch {
        // 忽略 Watchdog 启动异常
      }
    }
  }

  return {
    server,
    host: listenHost,
    port: actualPort,
    origin: `http://${listenHost}:${actualPort}`,
    probeBridge,
    runBridgeAction,
    async close({ stopManagedBridge = false } = {}) {
      if (stopManagedBridge && managedBridgeChild) {
        await stopBridgeInternal();
      }
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

async function main() {
  const srv = await createCompanionSidecarServer();
  process.stderr.write(`[ultra_companion] Sidecar listening on ${srv.origin} (pid=${process.pid})\n`);

  const shutdown = async () => {
    // Sidecar 随 IDE 重载/关闭时绝不连带杀死后台 detached 的 Bridge 与 Watchdog
    await srv.close({ stopManagedBridge: false });
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    process.stderr.write(`[ultra_companion] 启动失败: ${err.stack || err.message}\n`);
    process.exit(1);
  });
}
