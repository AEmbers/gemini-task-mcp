import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_BRIDGE_CONFIG, writeJsonAtomic } from '../src/bridge/config.mjs';
import { createBridgeToolExecutor } from '../src/bridge/tools.mjs';
import { buildTunnelLaunchSpec, validateTunnelUrl } from '../src/bridge/tunnel.mjs';
import {
  buildEgoDispatchScript,
  ConcurrencyGuard,
  ConcurrencyLimitError,
  FIXED_EGO_SPACE_NAME,
  LEGACY_EGO_SPACE_PREFIX,
  parseEgoDriverOutput,
  readEgoDriverResultFile,
} from '../src/dispatcher/ego-driver.mjs';
import {
  ALLOWED_TRANSITIONS,
  buildDispatchPrompt,
  canTransition,
  createTaskRecord,
  InvalidStateTransitionError,
  readTaskBundle,
  saveTaskMeta,
  TASK_STATES,
  TERMINAL_STATES,
  transitionTaskState,
} from '../src/dispatcher/protocol.mjs';
import {
  computeEffectiveDeadline,
  createMcpServerCore,
  DEFAULT_WAIT_TIMEOUT_MS,
  MAX_WAIT_TIMEOUT_MS,
  readAuditTail,
  waitForTaskResultFile,
} from '../src/mcp/server.mjs';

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
      const expectedBridge = bridgeDisplayName || 'Gemini Task';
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

  it('默认 bridgeDisplayName 对齐为 Gemini Task 且 Ego 派单脚本在输入前切换至 Task 模式', () => {
    assert.equal(DEFAULT_BRIDGE_CONFIG.bridgeDisplayName, 'Gemini Task');
    const rec = createTaskRecord({ allowedRoot: tempDir, goal: '默认名称校验' });
    assert.equal(rec.bridgeDisplayName, 'Gemini Task');

    const script = buildEgoDispatchScript({
      taskId: rec.taskId,
      prompt: '@Gemini Task hello',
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
        GEMINI_ULTRA_DISABLE_WATCHDOG: '1',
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
      assert.equal(init.result.serverInfo.name, 'gemini-task');

      const list = await rpc(2, 'tools/list');
      const names = list.result.tools.map((t) => t.name);
      assert.deepEqual(names, [
        'gemini_ultra_doctor',
        'gemini_ultra_bridge_control',
        'gemini_ultra_dispatch',
        'gemini_ultra_status',
        'gemini_ultra_result',
        'gemini_ultra_await',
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

  it('Antigravity 宿主工具拼接全名长度不超过 64 字符防回退校验', () => {
    const pluginJson = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'plugin.json'), 'utf8'));
    const mcpConfig = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'mcp_config.json'), 'utf8'));
    const installScript = fs.readFileSync(path.join(PROJECT_ROOT, 'scripts', 'install-local.ps1'), 'utf8');
    const serverKeys = Object.keys(mcpConfig.mcpServers || {});

    assert.deepEqual(serverKeys, ['mcp']);
    assert.ok(installScript.includes('"mcp" = @{'), 'install-local.ps1 必须使用短 server key "mcp"');
    assert.ok(!installScript.includes('"gemini-ultra-worker" = @{'), '严禁在 install-local.ps1 回退超长 server key');

    // 从 src/mcp/server.mjs 动态导入工具定义做全量长度断言
    return import('../src/mcp/server.mjs').then(({ MCP_TOOLS }) => {
      assert.equal(MCP_TOOLS.length, 6);
      for (const serverKey of serverKeys) {
        for (const tool of MCP_TOOLS) {
          const fullName = `mcp_${pluginJson.name}_${serverKey}_${tool.name}`;
          assert.ok(
            fullName.length <= 64,
            `工具全名超 64 字符上限 (${fullName.length}): ${fullName}`,
          );
        }
      }
    });
  });

  it('属性 4（120 组）：parseEgoDriverOutput 同时检索 stdout 与 stderr 中的 __GEMINI_ULTRA_EGO_RESULT__ 标记', () => {
    const seed = 20261225;
    const rng = createRng(seed);

    for (let i = 0; i < 120; i += 1) {
      const payload = {
        ok: i % 3 !== 0,
        status: pick(rng, ['running', 'needs_human_action']),
        taskId: `guw_ego_${i}_${randomToken(rng, 5)}`,
        note: randomToken(rng, 10),
      };
      const markerLine = `__GEMINI_ULTRA_EGO_RESULT__:${JSON.stringify(payload)}`;
      const noiseA = `debug log ${randomToken(rng, 12)}\r\nwarning: ${randomToken(rng, 8)}`;
      const noiseB = `tail info ${randomToken(rng, 10)}`;

      const mode = i % 4;
      if (mode === 0) {
        // Windows 下 ego-browser nodejs 把 console.log 打到 stderr，stdout 为空或仅杂音
        const parsed = parseEgoDriverOutput(noiseA, `${noiseA}\r\n${markerLine}\r\n${noiseB}`);
        assert.deepEqual(parsed, payload, `种子 ${seed} 第 ${i} 组 stderr 标记解析失败`);
      } else if (mode === 1) {
        // 标准 stdout 输出（向后兼容单参数调用）
        const parsed = parseEgoDriverOutput(`${noiseA}\n${markerLine}\n${noiseB}`);
        assert.deepEqual(parsed, payload, `种子 ${seed} 第 ${i} 组 stdout 单参解析失败`);
      } else if (mode === 2) {
        // 前面存在非 JSON 碎片，紧跟合法 stderr 标记
        const badLine = '__GEMINI_ULTRA_EGO_RESULT__:{broken_json';
        const parsed = parseEgoDriverOutput('', `${markerLine}\n${badLine}`);
        assert.deepEqual(parsed, payload, `种子 ${seed} 第 ${i} 组应跳过非法 JSON 碎片并解析有效标记`);
      } else {
        // 两者均无标记时返回 null
        const parsed = parseEgoDriverOutput(noiseA, noiseB);
        assert.equal(parsed, null, `种子 ${seed} 第 ${i} 组无标记应返回 null`);
      }
    }
  });

  it('P6（100 组）：ConcurrencyGuard 整数容量/非法 taskId、async 超时终态一致性 & 损坏 JSON 不崩溃', async () => {
    const seed = 20261236;
    const rng = createRng(seed);
    const badCapacities = [0, -1, -5, NaN, Infinity, 0.5, 1.9, 2.7];
    const invalidTaskIds = ['', '   ', null, undefined, 123, {}];
    const corruptedJsons = ['{broken_json', '', '   ', '[1, 2,', 'undefined'];

    // 1) ConcurrencyGuard 容量取整/下界 >= 1、非法 taskId 拦截与损坏 JSON 兜底（100 组）
    for (let i = 0; i < 100; i += 1) {
      const capInput = pick(rng, badCapacities);
      const expectedCap = Number.isFinite(Number(capInput)) ? Math.max(1, Math.floor(Number(capInput))) : 1;
      const g = new ConcurrencyGuard(capInput);
      assert.equal(g.maxConcurrency, expectedCap, `seed=${seed} case=${i} maxConcurrency 规范化异常`);

      const badId = pick(rng, invalidTaskIds);
      assert.throws(
        () => g.acquire(badId),
        TypeError,
        `seed=${seed} case=${i} 非法 taskId 未被拒绝: ${JSON.stringify(badId)}`,
      );

      // 损坏 JSON 的 .meta.json 与 .json 读取不得崩溃
      const bundleDir = path.join(tempDir, 'corrupt-bundles');
      fs.mkdirSync(bundleDir, { recursive: true });
      const tid = `guw_bad_${i}_${randomToken(rng, 4)}`;
      fs.writeFileSync(path.join(bundleDir, `${tid}.meta.json`), pick(rng, corruptedJsons), 'utf8');
      fs.writeFileSync(path.join(bundleDir, `${tid}.json`), pick(rng, corruptedJsons), 'utf8');

      const bundle = readTaskBundle(bundleDir, tid);
      assert.equal(bundle.taskId, tid);
      assert.equal(bundle.meta, null);
      assert.equal(bundle.result, null);
    }

    // 2) async: true 超时终态一致性（100 组：分 10 批并发沙盒执行）
    for (let batch = 0; batch < 10; batch += 1) {
      await Promise.all(
        Array.from({ length: 10 }, async (_, offset) => {
          const i = batch * 10 + offset;
          const sandboxDir = path.join(tempDir, `async-timeout-${i}`);
          const configPath = path.join(sandboxDir, '.local', 'local.config.json');
          const guard = new ConcurrencyGuard(1);
          const core = createMcpServerCore({
            projectRoot: sandboxDir,
            configPath,
            concurrencyGuard: guard,
            dispatchDriver: async () => ({ ok: true, status: 'running' }),
            minWaitTimeoutMs: 15,
            pollIntervalMs: 5,
          });

          const resp = await core.handleJsonRpcMessage({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'gemini_ultra_dispatch',
              arguments: {
                allowedRoot: sandboxDir,
                goal: `异步超时测试 ${i}`,
                async: true,
                waitTimeoutMs: 20,
              },
            },
          });

          const payload = JSON.parse(resp.result.content[0].text);
          assert.equal(payload.dispatched, true);
          assert.equal(payload.status, TASK_STATES.RUNNING);

          // 等待后台超时释放锁，并验证释放锁前 .meta.json 已落盘为终态 failed
          const deadline = Date.now() + 2000;
          while (guard.isLocked() && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 10));
          }
          assert.equal(guard.isLocked(), false, `case=${i} 超时后并发锁未释放`);

          const tasksDir = path.join(sandboxDir, '.local', 'tasks');
          const bundle = readTaskBundle(tasksDir, payload.taskId);
          assert.equal(bundle.meta?.status, TASK_STATES.FAILED, `case=${i} async 超时未落盘终态 failed`);
          assert.equal(bundle.meta?.lastReason, 'async_wait_timeout');
        }),
      );
    }
  });

  it('P7（100 组）：终态单调吸收性与迟到 report_task_result 防覆写', async () => {
    const seed = 20261237;
    const rng = createRng(seed);
    const terminalList = Array.from(TERMINAL_STATES);

    const p7Root = path.join(tempDir, 'p7-monotonic');
    const configPath = path.join(p7Root, '.local', 'local.config.json');
    const tasksDir = path.join(p7Root, '.local', 'tasks');
    fs.mkdirSync(tasksDir, { recursive: true });

    const executor = createBridgeToolExecutor({
      getConfig: () => ({ allowedRoots: [p7Root] }),
      tasksDir,
    });
    const core = createMcpServerCore({
      projectRoot: p7Root,
      configPath,
    });

    for (let i = 0; i < 100; i += 1) {
      const taskId = `guw_p7_${i}_${randomToken(rng, 5)}`;
      const initialTerminal = pick(rng, terminalList);
      const lateStatus = pick(rng, terminalList);

      let rec = createTaskRecord({
        taskId,
        allowedRoot: p7Root,
        goal: `终态不可逆验证 ${i}`,
      });
      rec = transitionTaskState(rec, TASK_STATES.DISPATCHED, 'dispatched');
      rec = transitionTaskState(rec, TASK_STATES.RUNNING, 'running');
      rec = transitionTaskState(rec, initialTerminal, 'settled');
      saveTaskMeta(tasksDir, rec);

      // 迟到 report_task_result 试图覆写已有终态，必须拒绝
      await assert.rejects(
        () => executor('report_task_result', {
          taskId,
          status: lateStatus,
          summary: `迟到回传 ${i}`,
        }),
        (err) => err.code === 'TASK_ALREADY_TERMINAL',
        `seed=${seed} case=${i} 终态 (${initialTerminal}) 被迟到回传 (${lateStatus}) 覆写`,
      );

      // 即使存在历史冲突的 .json，handleStatus 仍必须以 .meta.json 的终态为准（单调不可逆）
      const conflictingStatus = terminalList.find((s) => s !== initialTerminal);
      writeJsonAtomic(path.join(tasksDir, `${taskId}.json`), {
        taskId,
        status: conflictingStatus,
        summary: 'conflicting result',
      });

      const statusRes = await core.handleJsonRpcMessage({
        jsonrpc: '2.0',
        id: i + 10,
        method: 'tools/call',
        params: {
          name: 'gemini_ultra_status',
          arguments: { taskId },
        },
      });
      const statusPayload = JSON.parse(statusRes.result.content[0].text);
      assert.equal(
        statusPayload.status,
        initialTerminal,
        `seed=${seed} case=${i} handleStatus 终态被逆转: 期望 ${initialTerminal}, 实际 ${statusPayload.status}`,
      );
    }
  });

  it('readAuditTail 尾部按块逆向读取大文件末尾 N 条记录（含跨块多字节 UTF-8）', () => {
    const bigAuditPath = path.join(tempDir, 'big-audit.jsonl');
    const lines = [];
    for (let i = 0; i < 1200; i += 1) {
      lines.push(JSON.stringify({ idx: i, msg: `中文日志条-${i}-${'测试'.repeat(20)}` }));
    }
    fs.writeFileSync(bigAuditPath, `${lines.join('\n')}\n`, 'utf8');

    const tail = readAuditTail(bigAuditPath, 15);
    assert.equal(tail.length, 15);
    assert.equal(tail[0].idx, 1185);
    assert.equal(tail[14].idx, 1199);
    assert.ok(tail[14].msg.startsWith('中文日志条-1199-'));
  });

  it('P8（120 组）：关联 AEmbers/gemini-task-mcp#1 — Task 按钮轮询唤醒、fail-closed 拦截与 stdout/stderr 解析鲁棒性', () => {
    const seed = 20261238;
    const rng = createRng(seed);

    for (let i = 0; i < 120; i += 1) {
      const taskId = `guw_p8_${i}_${randomToken(rng, 5)}`;
      const prompt = `@Bridge-${randomToken(rng, 4)} goal-${randomToken(rng, 6)}`;
      const script = buildEgoDispatchScript({ taskId, prompt });

      assert.ok(script.includes('for (let probeAttempt = 0; probeAttempt < 16'), `seed=${seed} case=${i} 缺少 Task 按钮轮询重试`);
      assert.ok(script.includes('if (probeAttempt === 3)'), `seed=${seed} case=${i} 缺少输入框唤醒逻辑`);
      assert.ok(script.includes('if (!taskModeResult.found)'), `seed=${seed} case=${i} 缺少未找到 Task 按钮时的阻断拦截`);

      const handoffIdx = script.indexOf('reason: "TASK_MODE_BUTTON_NOT_FOUND"');
      const insertIdx = script.indexOf('await page.keyboard.insertText(PAYLOAD.prompt)');
      assert.ok(handoffIdx !== -1 && insertIdx !== -1 && handoffIdx < insertIdx, `seed=${seed} case=${i} 未在发送前阻断`);

      const payload = {
        ok: rng() > 0.3,
        status: pick(rng, ['running', 'needs_human_action']),
        taskId,
        note: `中文-${randomToken(rng, 6)}`,
      };
      const markerLine = `__GEMINI_ULTRA_EGO_RESULT__:${JSON.stringify(payload)}`;
      const noise = `noise-${randomToken(rng, 10)}\n__GEMINI_ULTRA_EGO_RESULT__:{broken_json\r\n`;
      const useStderr = rng() > 0.5;
      const out = useStderr ? 'stdout log line\n' : `${noise}${markerLine}\r\n`;
      const err = useStderr ? `${noise}${markerLine}\r\n\r\n` : 'stderr warning\n';

      const parsed = parseEgoDriverOutput(out, err);
      assert.deepEqual(parsed, payload, `seed=${seed} case=${i} parseEgoDriverOutput 解析不一致`);
    }
  });

  it('属性 A（120 组）：关联 AEmbers/gemini-task-mcp#3 — computeEffectiveDeadline 活跃续命单调且受硬上限约束', () => {
    const seed = 20261239;
    const rng = createRng(seed);

    assert.equal(DEFAULT_WAIT_TIMEOUT_MS, 900_000);
    assert.equal(MAX_WAIT_TIMEOUT_MS, 1_800_000);

    for (let i = 0; i < 120; i += 1) {
      const startedAtMs = 1_700_000_000_000 + Math.floor(rng() * 1_000_000);
      const baseTimeout = 60_000 + Math.floor(rng() * 600_000);
      const currentDeadlineMs = startedAtMs + baseTimeout;
      const extendMs = 30_000 + Math.floor(rng() * 300_000);
      const hardMaxDeadlineMs = startedAtMs + baseTimeout + Math.floor(rng() * 1_200_000);

      // 分支 1：有晚于 startedAtMs 的活跃事件
      const activeAt = startedAtMs + 1 + Math.floor(rng() * (baseTimeout + 300_000));
      const nextActive = computeEffectiveDeadline({
        startedAtMs,
        currentDeadlineMs,
        lastActivityMs: activeAt,
        activityExtendMs: extendMs,
        hardMaxDeadlineMs,
      });
      const expectedActive = Math.min(hardMaxDeadlineMs, Math.max(Math.min(hardMaxDeadlineMs, currentDeadlineMs), activeAt + extendMs));
      assert.equal(nextActive, expectedActive, `seed=${seed} case=${i} 活跃续命计算偏差`);
      assert.ok(nextActive <= hardMaxDeadlineMs, `seed=${seed} case=${i} 超过 hardMaxDeadlineMs`);
      assert.ok(nextActive >= Math.min(hardMaxDeadlineMs, currentDeadlineMs), `seed=${seed} case=${i} 活跃续命不应缩短原 deadline`);

      // 分支 2：无活跃或历史残留时间戳（<= startedAtMs / null / NaN）绝不延长
      const inactiveCandidates = [startedAtMs, startedAtMs - 5000, 0, null, undefined, Number.NaN];
      const inactiveAt = pick(rng, inactiveCandidates);
      const nextInactive = computeEffectiveDeadline({
        startedAtMs,
        currentDeadlineMs,
        lastActivityMs: inactiveAt,
        activityExtendMs: extendMs,
        hardMaxDeadlineMs,
      });
      assert.equal(
        nextInactive,
        Math.min(hardMaxDeadlineMs, currentDeadlineMs),
        `seed=${seed} case=${i} 无活跃事件不应延长 deadline`,
      );
    }
  });

  it('属性 B（100 组）：关联 AEmbers/gemini-task-mcp#3 — Ego 脚本异常兜底、resultFilePath 直写与读回容错', () => {
    const seed = 20261240;
    const rng = createRng(seed);
    const resultDir = path.join(tempDir, 'ego-result-files');
    fs.mkdirSync(resultDir, { recursive: true });

    for (let i = 0; i < 100; i += 1) {
      const taskId = `guw_p9_${i}_${randomToken(rng, 5)}`;
      const resultFilePath = path.join(resultDir, `dispatch-${taskId}.result.json`);
      const script = buildEgoDispatchScript({
        taskId,
        prompt: `@Bridge goal ${randomToken(rng, 6)}`,
        resultFilePath,
      });

      assert.ok(script.includes('import fs from "node:fs";'), `seed=${seed} case=${i} 缺少 fs 导入`);
      assert.ok(script.includes('fs.writeFileSync(PAYLOAD.resultFilePath'), `seed=${seed} case=${i} 缺少 resultFilePath 直写`);
      assert.ok(script.includes('reason: "EGO_SCRIPT_EXCEPTION"'), `seed=${seed} case=${i} 缺少顶层异常捕获`);

      const payload = {
        ok: rng() > 0.4,
        status: pick(rng, ['running', 'needs_human_action', 'failed']),
        taskId,
        note: `中文-${randomToken(rng, 6)}`,
      };
      fs.writeFileSync(resultFilePath, JSON.stringify(payload), 'utf8');
      assert.deepEqual(readEgoDriverResultFile(resultFilePath), payload, `seed=${seed} case=${i} 合法 JSON 读取不一致`);

      // 损坏/空/不存在文件必须安全返回 null
      const badPath = path.join(resultDir, `bad-${taskId}.result.json`);
      const badContent = pick(rng, ['', '   \n', '{broken json', '123', '"just string"']);
      fs.writeFileSync(badPath, badContent, 'utf8');
      assert.equal(readEgoDriverResultFile(badPath), null, `seed=${seed} case=${i} 非对象/损坏结果应返回 null`);
      assert.equal(readEgoDriverResultFile(path.join(resultDir, `missing-${taskId}.json`)), null);
    }
  });

  it('集成测试（Issue #3）：waitForTaskResultFile 支持 Bridge 活动续命，且 handleStatus 可恢复超时后迟到终态结果', async () => {
    const caseRoot = path.join(tempDir, 'late-recover');
    const tasksDir = path.join(caseRoot, '.local', 'tasks');
    const auditLogPath = path.join(caseRoot, '.local', 'audit.jsonl');
    const configPath = path.join(caseRoot, '.local', 'local.config.json');
    fs.mkdirSync(tasksDir, { recursive: true });
    fs.writeFileSync(auditLogPath, '{"init":true}\n', 'utf8');

    // 1. 验证 waitForTaskResultFile 在基础 40ms 超时内靠模拟活动续命成功等到 90ms 后才落盘的结果
    const taskId = 'guw_ext_001_abc';
    const startMs = Date.now();
    let simulatedActivityMs = startMs + 10;

    setTimeout(() => {
      simulatedActivityMs = Date.now();
    }, 20);
    setTimeout(() => {
      writeJsonAtomic(path.join(tasksDir, `${taskId}.json`), {
        taskId,
        status: TASK_STATES.COMPLETED,
        summary: '靠 Bridge 活动续命等待成功',
      });
    }, 90);

    const waited = await waitForTaskResultFile(tasksDir, taskId, 40, 15, {
      auditLogPath,
      getLastActivityMs: () => simulatedActivityMs,
      activityExtendMs: 120,
      maxTotalTimeoutMs: 500,
    });
    assert.ok(waited, '活动续命期间应等到迟到落盘的结果');
    assert.equal(waited.status, TASK_STATES.COMPLETED);

    // 2. 验证 handleStatus 对因超时先标记 failed (async_wait_timeout) 但随后有 .json 终态的任务自动恢复
    const lateTaskId = 'guw_late_002_xyz';
    let rec = createTaskRecord({ taskId: lateTaskId, allowedRoot: caseRoot, goal: '迟到结果恢复验证' });
    rec = transitionTaskState(rec, TASK_STATES.DISPATCHED, 'dispatched');
    rec = transitionTaskState(rec, TASK_STATES.RUNNING, 'running');
    rec = transitionTaskState(rec, TASK_STATES.FAILED, 'async_wait_timeout');
    saveTaskMeta(tasksDir, rec);
    writeJsonAtomic(path.join(tasksDir, `${lateTaskId}.json`), {
      taskId: lateTaskId,
      status: TASK_STATES.COMPLETED,
      summary: '实际已完成',
    });

    const core = createMcpServerCore({ projectRoot: caseRoot, configPath });
    const statusRes = await core.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/call',
      params: { name: 'gemini_ultra_status', arguments: { taskId: lateTaskId } },
    });
    const statusPayload = JSON.parse(statusRes.result.content[0].text);
    assert.equal(statusPayload.status, TASK_STATES.COMPLETED);
    assert.equal(statusPayload.lateResultRecovered, true);
  });

  it('属性 C（100 组）：关联 AEmbers/gemini-task-mcp#4 — 固定复用单一 Ego Space 且自动清理历史孤儿 Space', () => {
    const seed = 20261241;
    const rng = createRng(seed);

    for (let i = 0; i < 100; i += 1) {
      const taskId = `guw_space_${i}_${randomToken(rng, 6)}`;
      const script = buildEgoDispatchScript({
        taskId,
        prompt: `@Bridge task ${randomToken(rng, 6)}`,
      });

      assert.equal(
        script.includes(`"spaceName":"${FIXED_EGO_SPACE_NAME}"`),
        true,
        `seed=${seed} case=${i} 缺少固定 spaceName=${FIXED_EGO_SPACE_NAME}`,
      );
      assert.equal(
        script.includes(`gemini-ultra-worker-${taskId}`),
        false,
        `seed=${seed} case=${i} 不应按 taskId 创建新 Space`,
      );
      assert.ok(script.includes('await listTaskSpaces()'), `seed=${seed} case=${i} 缺少 listTaskSpaces() 探测`);
      assert.ok(script.includes('claimTaskSpace(entry.id)'), `seed=${seed} case=${i} 缺少 claimTaskSpace 复用`);
      assert.ok(script.includes('takeOverTaskSpace(entry.id)'), `seed=${seed} case=${i} 缺少 takeOverTaskSpace 接管`);
      assert.ok(script.includes('await task.adopt('), `seed=${seed} case=${i} 缺少 task.adopt 复用已有页签`);
      assert.ok(
        script.includes(`"legacySpacePrefix":"${LEGACY_EGO_SPACE_PREFIX}"`) &&
        script.includes('s.name === "gemini-ultra-worker"') &&
        script.includes('await oldTask.finish({ keep: [] })'),
        `seed=${seed} case=${i} 缺少历史孤儿 Space 自动清理逻辑`,
      );
    }
  });
});
