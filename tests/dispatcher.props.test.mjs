import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_BRIDGE_CONFIG } from '../src/bridge/config.mjs';
import { buildTunnelLaunchSpec, validateTunnelUrl } from '../src/bridge/tunnel.mjs';
import { buildEgoDispatchScript, ConcurrencyGuard, ConcurrencyLimitError } from '../src/dispatcher/ego-driver.mjs';
import {
  ALLOWED_TRANSITIONS,
  buildDispatchPrompt,
  canTransition,
  createTaskRecord,
  InvalidStateTransitionError,
  TASK_STATES,
  transitionTaskState,
} from '../src/dispatcher/protocol.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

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

describe('Dispatcher 协议/状态机/并发锁属性测试与 MCP Stdio 测试', () => {
  let tempDir;

  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'guw-disp-'));
  });

  after(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('属性 1（120 组）：buildDispatchPrompt 必含 @bridge、边界、taskId、模式约束与 report_task_result 契约，且不含误拒敏感词', () => {
    const seed = 20261212;
    const rng = createRng(seed);
    const blockedPhrases = ['安全红线', '私钥', '破坏性命令', '严禁越出', '严禁'];

    for (let i = 0; i < 120; i += 1) {
      const taskId = `guw_${randomToken(rng, 6)}_${i}`;
      const bridgeDisplayName = i % 5 === 0 ? undefined : `Bridge-${randomToken(rng, 4)}`;
      const expectedBridge = bridgeDisplayName || 'Gemini Ultra Worker Bridge';
      const allowedRoot = path.join(tempDir, `repo-${i}`);
      const mode = rng() > 0.5 ? 'read_only' : 'read_write';
      const goal = `完成模块 ${randomToken(rng, 6)} 分析与验证`;

      const prompt = buildDispatchPrompt({
        taskId,
        bridgeDisplayName,
        allowedRoot,
        mode,
        goal,
        acceptanceCriteria: [`验证点 ${i}`],
        contextFiles: [`src/${randomToken(rng, 5)}.mjs`],
      });

      assert.ok(prompt.startsWith(`@${expectedBridge}`), `种子 ${seed} 第 ${i} 组缺少 @触发词`);
      assert.ok(prompt.includes(taskId), `种子 ${seed} 第 ${i} 组缺少 taskId`);
      assert.ok(prompt.includes(path.resolve(allowedRoot)), `种子 ${seed} 第 ${i} 组缺少 allowedRoot`);
      assert.ok(prompt.includes('report_task_result'), `种子 ${seed} 第 ${i} 组缺少回传协议`);
      for (const phrase of blockedPhrases) {
        assert.equal(prompt.includes(phrase), false, `种子 ${seed} 第 ${i} 组不应包含容易触发误拒的词汇: ${phrase}`);
      }
      if (mode === 'read_only') {
        assert.ok(prompt.includes('只读调研 (`read_only`)'), `种子 ${seed} 第 ${i} 组 read_only 约束缺失`);
        assert.ok(prompt.includes('不要调用 `write_file`'), `种子 ${seed} 第 ${i} 组 read_only 工具说明缺失`);
      } else {
        assert.ok(prompt.includes('工程协作 (`read_write`)'), `种子 ${seed} 第 ${i} 组 read_write 约束缺失`);
        assert.ok(prompt.includes('`run_command`'), `种子 ${seed} 第 ${i} 组 read_write 工具说明缺失`);
      }
    }
  });

  it('默认 bridgeDisplayName 对齐为 Gemini Ultra Worker Bridge 且 Ego 派单脚本在输入前切换至 Task 模式', () => {
    assert.equal(DEFAULT_BRIDGE_CONFIG.bridgeDisplayName, 'Gemini Ultra Worker Bridge');
    const rec = createTaskRecord({ allowedRoot: tempDir, goal: '默认名称校验' });
    assert.equal(rec.bridgeDisplayName, 'Gemini Ultra Worker Bridge');

    const script = buildEgoDispatchScript({
      taskId: rec.taskId,
      prompt: '@Gemini Ultra Worker Bridge hello',
    });
    const switchIdx = script.indexOf('switch to Gemini Task mode');
    const focusIdx = script.indexOf('focus Gemini prompt input');
    assert.ok(switchIdx !== -1, '脚本缺少 Task 模式切换点击');
    assert.ok(focusIdx !== -1, '脚本缺少输入框点击');
    assert.ok(switchIdx < focusIdx, 'Task 模式切换必须位于点击输入框之前');
    assert.ok(script.includes('任务|tasks?'), '脚本缺少中文「任务」与英文「Task」模式识别规则');
  });

  it('属性 2（120 组）：任务状态机严格校验合法与非法迁移', () => {
    const seed = 20261213;
    const rng = createRng(seed);
    const allStates = Object.values(TASK_STATES);

    for (let i = 0; i < 120; i += 1) {
      let rec = createTaskRecord({
        taskId: `guw_sm_${i}_${randomToken(rng, 4)}`,
        allowedRoot: tempDir,
        goal: '测试状态机迁移',
      });
      assert.equal(rec.status, TASK_STATES.QUEUED);

      // 随机演进直到终态或达到步数上限
      for (let step = 0; step < 6; step += 1) {
        const candidate = pick(rng, allStates);
        const isLegal = canTransition(rec.status, candidate);
        assert.equal(
          isLegal,
          ALLOWED_TRANSITIONS[rec.status].includes(candidate),
          `种子 ${seed} 第 ${i} 组 canTransition 不一致`,
        );

        if (isLegal) {
          rec = transitionTaskState(rec, candidate, `step-${step}`);
          assert.equal(rec.status, candidate);
        } else {
          assert.throws(
            () => transitionTaskState(rec, candidate, 'illegal'),
            (err) => err instanceof InvalidStateTransitionError,
            `种子 ${seed} 第 ${i} 组非法迁移未抛出异常: ${rec.status} -> ${candidate}`,
          );
        }
      }
    }
  });

  it('属性 3（120 组）：ConcurrencyGuard(1) 并发上限锁互斥不变量', () => {
    const seed = 20261214;
    const rng = createRng(seed);
    const guard = new ConcurrencyGuard(1);

    for (let i = 0; i < 120; i += 1) {
      const idA = `guw_a_${i}_${randomToken(rng, 4)}`;
      const idB = `guw_b_${i}_${randomToken(rng, 4)}`;

      guard.acquire(idA);
      assert.equal(guard.isLocked(), true);
      assert.deepEqual(guard.listActive(), [idA]);

      assert.throws(
        () => guard.acquire(idB),
        (err) => err instanceof ConcurrencyLimitError && err.activeTaskId === idA,
        `种子 ${seed} 第 ${i} 组未能阻止并发重入`,
      );

      guard.release(idA);
      assert.equal(guard.isLocked(), false);

      // 释放后应允许下一个任务立即获取
      guard.acquire(idB);
      assert.deepEqual(guard.listActive(), [idB]);
      guard.release(idB);
    }
  });

  it('隧道 URL 校验与启动指令构建纯函数测试', () => {
    assert.equal(validateTunnelUrl('').valid, false);
    assert.equal(validateTunnelUrl('http://abc.trycloudflare.com').valid, false);
    assert.equal(validateTunnelUrl('https://127.0.0.1:37820').valid, false);
    assert.equal(validateTunnelUrl('https://demo.trycloudflare.com/').normalizedUrl, 'https://demo.trycloudflare.com');

    const quick = buildTunnelLaunchSpec({ port: 37820 });
    assert.equal(quick.mode, 'quick');
    assert.deepEqual(quick.args, ['tunnel', '--url', 'http://127.0.0.1:37820']);

    const named = buildTunnelLaunchSpec({ port: 37820, tunnelName: 'my-bridge' });
    assert.equal(named.mode, 'named');
    assert.deepEqual(named.args, ['tunnel', 'run', 'my-bridge']);
  });

  it('MCP Stdio Server 真实进程调用 initialize / tools/list / gemini_ultra_doctor / dryRun dispatch', async () => {
    const localSandbox = path.join(tempDir, 'mcp-local');
    const serverEntry = path.join(PROJECT_ROOT, 'src', 'mcp', 'server.mjs');

    const child = spawn(process.execPath, [serverEntry], {
      cwd: PROJECT_ROOT,
      env: {
        ...process.env,
        GEMINI_ULTRA_LOCAL_DIR: localSandbox,
        GEMINI_ULTRA_CONFIG_PATH: path.join(localSandbox, 'local.config.json'),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const responses = new Map();
    const waiters = new Map();
    let stdoutBuf = '';

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const msg = JSON.parse(trimmed);
        responses.set(msg.id, msg);
        const w = waiters.get(msg.id);
        if (w) {
          waiters.delete(msg.id);
          w(msg);
        }
      }
    });

    function rpc(id, method, params = {}) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`RPC ${method} 超时`)), 8000);
        waiters.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    }

    try {
      const init = await rpc(1, 'initialize', { protocolVersion: '2024-11-05' });
      assert.equal(init.result.serverInfo.name, 'gemini-ultra-worker');

      const list = await rpc(2, 'tools/list');
      const names = list.result.tools.map((t) => t.name);
      assert.deepEqual(names, [
        'gemini_ultra_doctor',
        'gemini_ultra_bridge_control',
        'gemini_ultra_dispatch',
        'gemini_ultra_status',
        'gemini_ultra_result',
      ]);

      const doctor = await rpc(3, 'tools/call', {
        name: 'gemini_ultra_doctor',
        arguments: { probeTunnel: false },
      });
      const doctorJson = JSON.parse(doctor.result.content[0].text);
      assert.equal(doctorJson.tokenConfigured, true);
      assert.ok(doctorJson.nodeVersion.startsWith('v'));

      const dispatch = await rpc(4, 'tools/call', {
        name: 'gemini_ultra_dispatch',
        arguments: {
          allowedRoot: tempDir,
          goal: '干跑校验协议生成',
          mode: 'read_only',
          dryRun: true,
        },
      });
      const dispatchJson = JSON.parse(dispatch.result.content[0].text);
      assert.equal(dispatchJson.dispatched, true);
      assert.equal(dispatchJson.dryRun, true);
      assert.ok(dispatchJson.taskId.startsWith('guw_'));

      const status = await rpc(5, 'tools/call', {
        name: 'gemini_ultra_status',
        arguments: { taskId: dispatchJson.taskId },
      });
      const statusJson = JSON.parse(status.result.content[0].text);
      assert.equal(statusJson.status, 'running');
    } finally {
      child.stdin.end();
      child.kill('SIGTERM');
    }
  });
});
