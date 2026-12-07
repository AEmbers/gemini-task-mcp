import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createCompanionSidecarServer } from '../sidecars/ultra_companion/main.mjs';
import {
  attachInterjectionsToResult,
  classifyTool,
  createCompanionManager,
  DEFAULT_INTERJECTION_TTL_MS,
  MAX_DELIVERED_INTERJECTIONS,
} from '../src/bridge/companion.mjs';
import { loadOrInitConfig } from '../src/bridge/config.mjs';
import { SecurityError } from '../src/bridge/security.mjs';
import { createBridgeServer, isLocalDirectRequest } from '../src/bridge/server.mjs';

/** 确定性种子 PRNG（Mulberry32） */
function createRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length)];
}

function randomToken(rng, len = 8) {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < len; i += 1) {
    out += chars[Math.floor(rng() * chars.length)];
  }
  return out;
}

/** 构造原始 HTTP 请求（支持精确控制转发请求头，验证 403 拦截） */
function rawHttpRequest(port, method, urlPath, headers = {}, bodyStr = '') {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: urlPath,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode, text, headers: res.headers });
        });
      },
    );
    req.on('error', reject);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

async function postMcp(baseUrl, token, body) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

describe('Companion 伴侣状态机/门禁/插话/本机直连安全属性测试', () => {
  let tempRoot;

  before(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'guw-comp-'));
  });

  after(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('属性 1（120 组）：工具分类映射覆盖 read / write / exec / always_allow', () => {
    const seed = 20261221;
    const rng = createRng(seed);
    const readTools = ['list_directory', 'read_file', 'search_files', 'git_status', 'git_diff'];
    const writeTools = ['write_file', 'edit_file'];
    const execTools = ['run_command'];

    for (let i = 0; i < 120; i += 1) {
      const r = pick(rng, readTools);
      const w = pick(rng, writeTools);
      const e = pick(rng, execTools);
      const unknown = `custom_tool_${randomToken(rng, 6)}`;

      assert.equal(classifyTool(r), 'read', `种子 ${seed} 第 ${i} 组 ${r} 应归类为 read`);
      assert.equal(classifyTool(w), 'write', `种子 ${seed} 第 ${i} 组 ${w} 应归类为 write`);
      assert.equal(classifyTool(e), 'exec', `种子 ${seed} 第 ${i} 组 ${e} 应归类为 exec`);
      assert.equal(classifyTool('report_task_result'), 'always_allow', 'report_task_result 必须始终放行');
      assert.equal(classifyTool(unknown), null, `未知工具 ${unknown} 不应误归类`);
    }
  });

  it('属性 2（120 组）：权限策略（auto / ask / deny）、会话同类放行、超时拒绝与 report_task_result 始终放行', async () => {
    const seed = 20261222;
    const rng = createRng(seed);
    const categories = ['read', 'write', 'exec'];
    const toolsByCat = {
      read: ['list_directory', 'read_file', 'search_files', 'git_status', 'git_diff'],
      write: ['write_file', 'edit_file'],
      exec: ['run_command'],
    };

    for (let i = 0; i < 120; i += 1) {
      const policies = {
        read: pick(rng, ['auto', 'ask', 'deny']),
        write: pick(rng, ['auto', 'ask', 'deny']),
        exec: pick(rng, ['auto', 'ask', 'deny']),
      };
      let savedSnapshot = null;
      const mgr = createCompanionManager({
        initialPolicies: policies,
        approvalTimeoutMs: 40,
        savePolicies: (p) => {
          savedSnapshot = p;
        },
      });

      try {
        // report_task_result 无论三类策略如何配置均必须直接放行
        const reportRes = await mgr.checkAndAwaitApproval('report_task_result', { taskId: `t_${i}` });
        assert.equal(reportRes.allowed, true);

        const cat = pick(rng, categories);
        const toolName = pick(rng, toolsByCat[cat]);
        const policy = policies[cat];

        if (policy === 'auto') {
          const res = await mgr.checkAndAwaitApproval(toolName, { idx: i });
          assert.equal(res.allowed, true);
        } else if (policy === 'deny') {
          await assert.rejects(
            () => mgr.checkAndAwaitApproval(toolName, { idx: i }),
            (err) => err instanceof SecurityError && err.code === 'TOOL_POLICY_DENIED',
          );
        } else {
          // ask 模式：分支覆盖 approve / approve_session / deny / timeout
          const branch = i % 4;
          const pendingPromise = mgr.checkAndAwaitApproval(toolName, { idx: i });
          const state = mgr.getState();
          assert.equal(state.pendingApprovals.length, 1);
          const aprId = state.pendingApprovals[0].id;

          if (branch === 0) {
            mgr.resolveApproval(aprId, { decision: 'approve' });
            const res = await pendingPromise;
            assert.equal(res.allowed, true);
            // 单次 approve 后，同类下次仍需挂起，验证不会误设为 session 放行
            const secondPromise = mgr.checkAndAwaitApproval(toolName, { idx: i });
            assert.equal(mgr.getState().pendingApprovals.length, 1);
            const secondId = mgr.getState().pendingApprovals[0].id;
            mgr.resolveApproval(secondId, { decision: 'deny' });
            await assert.rejects(() => secondPromise, (err) => err instanceof SecurityError);
          } else if (branch === 1) {
            mgr.resolveApproval(aprId, { decision: 'approve_session' });
            const res = await pendingPromise;
            assert.equal(res.allowed, true);
            // 本会话同类放行后，同类别其他工具应直接放行
            const anotherTool = pick(rng, toolsByCat[cat]);
            const autoPass = await mgr.checkAndAwaitApproval(anotherTool, { idx: i });
            assert.equal(autoPass.allowed, true);
            assert.equal(autoPass.sessionApproved, true);
          } else if (branch === 2) {
            mgr.resolveApproval(aprId, { decision: 'deny', reason: '测试拒绝' });
            await assert.rejects(
              () => pendingPromise,
              (err) => err instanceof SecurityError && err.code === 'TOOL_APPROVAL_DENIED',
            );
          } else {
            // 超时自动拒绝
            await assert.rejects(
              () => pendingPromise,
              (err) => err instanceof SecurityError && err.code === 'TOOL_APPROVAL_TIMEOUT',
            );
          }
        }

        // 测试策略更新触发持久化回调
        mgr.setPolicies({ [cat]: 'auto' });
        assert.equal(savedSnapshot[cat], 'auto');
      } finally {
        mgr.destroy();
      }
    }
  });

  it('属性 3（120 组）：中途插话队列支持补充/打断、按序消费、30分钟过期、撤回与 50 条历史上限', () => {
    const seed = 20261223;
    const rng = createRng(seed);

    for (let i = 0; i < 120; i += 1) {
      let clock = 1_700_000_000_000 + i * 1000;
      const mgr = createCompanionManager({
        now: () => clock,
        interjectionTtlMs: DEFAULT_INTERJECTION_TTL_MS,
      });

      // 1. 先插入一条即将过期的插话
      const expiredItem = mgr.addInterjection({
        mode: rng() > 0.5 ? 'supplement' : 'interrupt',
        text: `expired-${randomToken(rng, 8)}`,
      });
      // 推进时钟刚好到 30 分钟
      clock += DEFAULT_INTERJECTION_TTL_MS;
      assert.deepEqual(mgr.consumePendingInterjections(), [], '超过 30 分钟的插话必须自动过期');
      assert.equal(mgr.getState().pendingInterjections.length, 0);

      // 2. 插入有效插话（其中随机撤回 1 条）
      const valid1 = mgr.addInterjection({ mode: 'supplement', text: `note-${i}-${randomToken(rng, 5)}` });
      const toWithdraw = mgr.addInterjection({ mode: 'interrupt', text: `withdraw-${i}` });
      const valid2 = mgr.addInterjection({ mode: 'interrupt', text: `turn-${i}-${randomToken(rng, 5)}` });

      assert.notEqual(expiredItem.id, valid1.id);
      const withdrawn = mgr.withdrawInterjection(toWithdraw.id);
      assert.equal(withdrawn.withdrawn, true);

      // 在 30 分钟内消费，必须严格按 FIFO 顺序仅消费 valid1, valid2
      clock += DEFAULT_INTERJECTION_TTL_MS - 1;
      const batch = mgr.consumePendingInterjections();
      assert.equal(batch.length, 2);
      assert.equal(batch[0].id, valid1.id);
      assert.equal(batch[1].id, valid2.id);
      assert.deepEqual(mgr.consumePendingInterjections(), [], '消费后待送达队列必须清空');

      // 3. 验证 attachInterjectionsToResult 注入与无插话时保持原样
      const raw = { path: '/tmp/a.txt', written: true };
      const unchanged = attachInterjectionsToResult(raw, []);
      assert.deepEqual(unchanged, raw);
      assert.equal('_companion_interjections' in unchanged, false);

      const injected = attachInterjectionsToResult(raw, batch);
      assert.equal(injected.written, true);
      assert.equal(injected._companion_interjections.length, 2);
      assert.equal(injected._companion_note, valid1.text);
      assert.equal(injected._companion_interrupt, valid2.text);
      assert.ok(injected._companion_interrupt_notice.startsWith('[USER_INTERRUPT]'));

      // 4. 验证已送达历史最多保留 50 条
      for (let k = 0; k < 60; k += 1) {
        mgr.addInterjection({ mode: 'supplement', text: `hist-${k}` });
        mgr.consumePendingInterjections();
      }
      assert.equal(
        mgr.getState().deliveredInterjections.length,
        MAX_DELIVERED_INTERJECTIONS,
        '已送达历史记录不得超过 50 条',
      );
      mgr.destroy();
    }
  });

  it('属性 4（120 组）：isLocalDirectRequest 仅放行本机直连且绝不放行含转发头请求，管理接口 403 且绝不泄露 Token', async () => {
    const seed = 20261224;
    const rng = createRng(seed);
    const allowedIps = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];
    const remoteIps = ['10.0.0.1', '192.168.1.10', '172.16.0.5', '8.8.8.8', '::ffff:192.168.0.2', ''];
    const forwardHeaders = ['x-forwarded-for', 'x-forwarded-host', 'cf-connecting-ip'];

    for (let i = 0; i < 120; i += 1) {
      const localIp = pick(rng, allowedIps);
      assert.equal(
        isLocalDirectRequest({ socket: { remoteAddress: localIp }, headers: { host: '127.0.0.1:37820' } }),
        true,
        `种子 ${seed} 第 ${i} 组纯本机直连 ${localIp} 应放行`,
      );

      const badIp = pick(rng, remoteIps);
      assert.equal(
        isLocalDirectRequest({ socket: { remoteAddress: badIp }, headers: {} }),
        false,
        `种子 ${seed} 第 ${i} 组非本机地址 ${badIp} 必须拒绝`,
      );

      const badHeader = pick(rng, forwardHeaders);
      assert.equal(
        isLocalDirectRequest({
          socket: { remoteAddress: localIp },
          headers: { [badHeader]: `${randomToken(rng, 4)}.example.com` },
        }),
        false,
        `种子 ${seed} 第 ${i} 组携带转发头 ${badHeader} 必须拒绝`,
      );
    }

    // 真实 HTTP 服务器 403 拦截与零 Token 泄露验证
    const localSandbox = path.join(tempRoot, 'sec-local');
    const workspaceDir = path.join(tempRoot, 'sec-ws');
    fs.mkdirSync(localSandbox, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });

    const prevLocal = process.env.GEMINI_ULTRA_LOCAL_DIR;
    const prevCfg = process.env.GEMINI_ULTRA_CONFIG_PATH;
    process.env.GEMINI_ULTRA_LOCAL_DIR = localSandbox;
    process.env.GEMINI_ULTRA_CONFIG_PATH = path.join(localSandbox, 'local.config.json');

    const bridge = await createBridgeServer({
      projectRoot: tempRoot,
      host: '127.0.0.1',
      port: 0,
      allowedRoots: [workspaceDir],
    });
    const secretToken = bridge.getEffectiveConfig().token;

    try {
      const stateOk = await rawHttpRequest(bridge.port, 'GET', '/api/companion/state');
      assert.equal(stateOk.status, 200);
      assert.equal(stateOk.text.includes(secretToken), false, 'state 接口绝不能包含明文 token');

      for (const hdr of forwardHeaders) {
        const blockedGet = await rawHttpRequest(bridge.port, 'GET', '/api/companion/state', {
          [hdr]: '203.0.113.9',
        });
        assert.equal(blockedGet.status, 403, `GET /api/companion/state 携带 ${hdr} 必须返回 403`);

        const blockedPost = await rawHttpRequest(
          bridge.port,
          'POST',
          '/api/companion/interject',
          { 'content-type': 'application/json', [hdr]: '203.0.113.9' },
          JSON.stringify({ mode: 'interrupt', text: 'hijack' }),
        );
        assert.equal(blockedPost.status, 403, `POST /api/companion/interject 携带 ${hdr} 必须返回 403`);
      }
    } finally {
      await bridge.close();
      if (prevLocal === undefined) delete process.env.GEMINI_ULTRA_LOCAL_DIR;
      else process.env.GEMINI_ULTRA_LOCAL_DIR = prevLocal;
      if (prevCfg === undefined) delete process.env.GEMINI_ULTRA_CONFIG_PATH;
      else process.env.GEMINI_ULTRA_CONFIG_PATH = prevCfg;
    }
  });

  it('端到端集成：审批挂起放行 + 插话随 tools/call 送达 + SSE 事件流 + Sidecar 反向代理与 UI 渲染', async () => {
    const rtRoot = path.join(tempRoot, 'e2e-rt');
    const wsDir = path.join(tempRoot, 'e2e-ws');
    const extraDir = path.join(tempRoot, 'e2e-extra');
    fs.mkdirSync(rtRoot, { recursive: true });
    fs.mkdirSync(wsDir, { recursive: true });
    fs.mkdirSync(extraDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'sample.txt'), 'hello companion\n', 'utf8');

    const prevLocal = process.env.GEMINI_ULTRA_LOCAL_DIR;
    const prevCfg = process.env.GEMINI_ULTRA_CONFIG_PATH;
    const localDir = path.join(rtRoot, '.local');
    const configPath = path.join(localDir, 'local.config.json');
    process.env.GEMINI_ULTRA_LOCAL_DIR = localDir;
    process.env.GEMINI_ULTRA_CONFIG_PATH = configPath;

    const bridge = await createBridgeServer({
      projectRoot: rtRoot,
      configPath,
      host: '127.0.0.1',
      port: 0,
      allowedRoots: [wsDir],
      approvalTimeoutMs: 5000,
    });
    const token = bridge.getEffectiveConfig().token;
    const bridgeOrigin = `http://127.0.0.1:${bridge.port}`;

    // 将桥接实际端口写回配置以便 Sidecar 探测与代理
    const loaded = loadOrInitConfig({ projectRoot: rtRoot, configPath });
    assert.equal(Boolean(loaded.config.toolPolicies), true);

    const sidecar = await createCompanionSidecarServer({
      projectRoot: rtRoot,
      configPath,
      port: 0,
      autoStartBridge: false,
    });

    // 临时写入实际随机端口供 sidecar 代理定位（覆盖测试期 port=0）
    const cfgOnDisk = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    cfgOnDisk.port = bridge.port;
    fs.writeFileSync(configPath, JSON.stringify(cfgOnDisk, null, 2), 'utf8');

    try {
      // 1. Sidecar 首页与代理验证
      const homeRes = await fetch(`${sidecar.origin}/`);
      assert.equal(homeRes.status, 200);
      const html = await homeRes.text();
      assert.ok(html.includes('Gemini Ultra 伴侣'));
      assert.ok(html.includes('中途插话'));

      // Sidecar 反向代理带上 x-forwarded-for 时必须拦截为 403
      const sidecarBlocked = await rawHttpRequest(sidecar.port, 'GET', '/api/companion/state', {
        'x-forwarded-for': '1.2.3.4',
      });
      assert.equal(sidecarBlocked.status, 403);

      // 2. 通过 Sidecar 代理开启 SSE 监听
      const sseAbort = new AbortController();
      const sseRes = await fetch(`${sidecar.origin}/api/companion/events`, { signal: sseAbort.signal });
      assert.equal(sseRes.status, 200);
      const sseReader = sseRes.body.getReader();
      const decoder = new TextDecoder();
      let sseBuffer = '';

      const waitForSseText = async (needle) => {
        const deadline = Date.now() + 4000;
        while (!sseBuffer.includes(needle)) {
          if (Date.now() > deadline) {
            throw new Error(`SSE 等待片段超时: ${needle}\n当前缓冲:\n${sseBuffer}`);
          }
          const { value, done } = await sseReader.read();
          if (done) break;
          sseBuffer += decoder.decode(value, { stream: true });
        }
      };

      await waitForSseText('event: snapshot');

      // 3. 无插话时调用 read_file，返回结构必须完全不含 _companion_* 字段
      const cleanRead = await postMcp(bridgeOrigin, token, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'read_file', arguments: { path: path.join(wsDir, 'sample.txt') } },
      });
      const cleanPayload = JSON.parse(cleanRead.json.result.content[0].text);
      assert.equal(cleanPayload.content, 'hello companion\n');
      assert.equal('_companion_interjections' in cleanPayload, false);

      // 4. 通过 Sidecar 代理将 write 设为 ask，并持久化到 config
      const policyRes = await fetch(`${sidecar.origin}/api/companion/policies`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ write: 'ask' }),
      });
      assert.equal(policyRes.status, 200);
      const diskAfterPolicy = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      assert.equal(diskAfterPolicy.toolPolicies.write, 'ask');
      await waitForSseText('event: policies_updated');

      // 5. 入队一条补充插话并立即通过 DELETE 撤回，再入队一条转向打断插话，并挂起 write_file 调用等待审批
      const tmpInjRes = await fetch(`${sidecar.origin}/api/companion/interject`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'supplement', text: '待撤回的补充说明' }),
      });
      assert.equal(tmpInjRes.status, 201);
      const tmpInjJson = await tmpInjRes.json();
      const delInjRes = await fetch(`${sidecar.origin}/api/companion/interject/${tmpInjJson.interjection.id}`, {
        method: 'DELETE',
      });
      assert.equal(delInjRes.status, 200);
      await waitForSseText('event: interjection_withdrawn');

      const injRes = await fetch(`${sidecar.origin}/api/companion/interject`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'interrupt', text: '优先只改函数注释，不要改动逻辑' }),
      });
      assert.equal(injRes.status, 201);
      await waitForSseText('event: interjection_queued');

      const targetWritePath = path.join(wsDir, 'out.txt');
      const writeCallPromise = postMcp(bridgeOrigin, token, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'write_file', arguments: { path: targetWritePath, content: 'ok' } },
      });

      await waitForSseText('event: approval_requested');
      const stateRes = await fetch(`${sidecar.origin}/api/companion/state`);
      const stateJson = await stateRes.json();
      assert.equal(stateJson.pendingApprovals.length, 1);
      const pendingId = stateJson.pendingApprovals[0].id;

      // 批准执行
      const resolveRes = await fetch(`${sidecar.origin}/api/companion/approvals/${pendingId}/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'approve' }),
      });
      assert.equal(resolveRes.status, 200);

      const writeCallOut = await writeCallPromise;
      const writePayload = JSON.parse(writeCallOut.json.result.content[0].text);
      assert.equal(writePayload.written, true);
      assert.equal(writePayload._companion_interjections.length, 1);
      assert.ok(writePayload._companion_interrupt_notice.includes('[USER_INTERRUPT]'));

      // 6. 添加与移除白名单目录持久化校验
      const addRootRes = await fetch(`${sidecar.origin}/api/companion/roots`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'add', path: extraDir }),
      });
      assert.equal(addRootRes.status, 200);
      const addRootJson = await addRootRes.json();
      assert.ok(addRootJson.allowedRoots.includes(path.resolve(extraDir)));

      const removeRootRes = await fetch(`${sidecar.origin}/api/companion/roots`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'remove', path: extraDir }),
      });
      assert.equal(removeRootRes.status, 200);
      const removeRootJson = await removeRootRes.json();
      assert.equal(removeRootJson.allowedRoots.includes(path.resolve(extraDir)), false);

      sseAbort.abort();
      await sseReader.cancel().catch(() => {});
    } finally {
      await sidecar.close();
      await bridge.close();
      if (prevLocal === undefined) delete process.env.GEMINI_ULTRA_LOCAL_DIR;
      else process.env.GEMINI_ULTRA_LOCAL_DIR = prevLocal;
      if (prevCfg === undefined) delete process.env.GEMINI_ULTRA_CONFIG_PATH;
      else process.env.GEMINI_ULTRA_CONFIG_PATH = prevCfg;
    }
  });
});
