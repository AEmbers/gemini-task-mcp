import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createCompanionManager } from '../src/bridge/companion.mjs';
import { loadOrInitConfig, saveConfigPatch, updateAllowedRootsAtomic, writeJsonAtomic } from '../src/bridge/config.mjs';
import { isPidAlive, withFileLock } from '../src/bridge/lock.mjs';
import {
  computeEffectiveLimit,
  createCrossProcessScheduler,
  createSchedulerClient,
  HARD_MAX_CONCURRENCY,
  pruneSchedulerState,
  writeTaskHeartbeat,
} from '../src/bridge/scheduler.mjs';
import { SecurityError } from '../src/bridge/security.mjs';
import { createBridgeServer } from '../src/bridge/server.mjs';
import { createBridgeToolExecutor } from '../src/bridge/tools.mjs';
import { buildEgoDispatchScript, planEgoTabAllocation } from '../src/dispatcher/ego-driver.mjs';
import { createTaskRecord, saveTaskMeta, TASK_STATES, transitionTaskState } from '../src/dispatcher/protocol.mjs';
import { createMcpServerCore, waitForTaskResultFile } from '../src/mcp/server.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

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

function randomToken(rng, len = 6) {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < len; i += 1) {
    out += chars[Math.floor(rng() * chars.length)];
  }
  return out;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function runNodeEval(code, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
      cwd: PROJECT_ROOT,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (codeExit) => {
      if (codeExit !== 0) {
        reject(new Error(`子进程退出码 ${codeExit}: ${stderr || stdout}`));
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

describe('多会话弹性并发调度器、作用域隔离与多进程并发测试 (Issue #7)', () => {
  let tempRoot;

  before(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'guw-multi-'));
  });

  after(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('PBT 1（120 组）：弹性并发状态机（5 -> 9 动态扩容、超 9 FIFO 排队、风控退避与恢复、僵尸槽回收，永不超硬上限 9）', () => {
    const seed = 20261250;
    const rng = createRng(seed);

    for (let i = 0; i < 120; i += 1) {
      let nowMs = 1_700_000_000_000 + i * 10_000;
      const deadPids = new Set([990001, 990002]);
      const baseCfg = i % 3 === 0
        ? {
            maxConcurrency: 1 + Math.floor(rng() * 14),
            maxDynamicConcurrency: 1 + Math.floor(rng() * 18),
            cooldownDurationMs: 5000,
            healthWindowMs: 12_000,
            queueTimeoutMs: 8000,
            leaseTtlMs: 20_000,
          }
        : {
            maxConcurrency: 5,
            maxDynamicConcurrency: 9,
            cooldownDurationMs: 5000,
            healthWindowMs: 12_000,
            queueTimeoutMs: 8000,
            leaseTtlMs: 20_000,
          };

      const caseDir = path.join(tempRoot, `sched-case-${i}`);
      const sched = createCrossProcessScheduler({
        statePath: path.join(caseDir, 'scheduler-state.json'),
        lockPath: path.join(caseDir, 'scheduler.lock'),
        tasksDir: path.join(caseDir, 'tasks'),
        getConfig: () => baseCfg,
        now: () => nowMs,
        isAliveFn: (pid) => !deadPids.has(pid),
      });

      const limits = computeEffectiveLimit({}, baseCfg, nowMs);
      assert.ok(limits.effectiveLimit >= 1 && limits.effectiveLimit <= HARD_MAX_CONCURRENCY, `seed=${seed} case=${i} 超出硬上限 9`);
      assert.ok(limits.baseMaxConcurrency <= limits.maxDynamicConcurrency);
      assert.ok(limits.maxDynamicConcurrency <= HARD_MAX_CONCURRENCY);

      // 验证默认配置从 5 弹性扩至 9，第 10、11 个进入 FIFO 排队
      const acquiredIds = [];
      for (let k = 0; k < limits.effectiveLimit; k += 1) {
        const tid = `guw_s_${i}_${k}`;
        const res = sched.tryAcquire({ taskId: tid, ownerPid: process.pid, allowedRoot: caseDir, mode: 'read_only' });
        assert.equal(res.acquired, true, `seed=${seed} case=${i} slot=${k} 应获批`);
        assert.ok(res.status.activeCount <= HARD_MAX_CONCURRENCY);
        acquiredIds.push(tid);
      }

      const q1 = `guw_q1_${i}`;
      const q2 = `guw_q2_${i}`;
      const qRes1 = sched.tryAcquire({ taskId: q1, ownerPid: process.pid, allowedRoot: caseDir, mode: 'read_only' });
      const qRes2 = sched.tryAcquire({ taskId: q2, ownerPid: process.pid, allowedRoot: caseDir, mode: 'read_only' });
      assert.equal(qRes1.acquired, false);
      assert.equal(qRes1.queued, true);
      assert.equal(qRes1.position, 1);
      assert.equal(qRes2.queued, true);
      assert.equal(qRes2.position, 2);

      // 释放 1 个槽位后：q2 必须让位给队首 q1（严格 FIFO）
      sched.release(acquiredIds[0], { status: 'completed' });
      const q2Try = sched.pollQueue({ taskId: q2, ownerPid: process.pid });
      assert.equal(q2Try.acquired, false, `seed=${seed} case=${i} 队尾 q2 不应插队抢占 q1`);
      const q1Try = sched.pollQueue({ taskId: q1, ownerPid: process.pid });
      assert.equal(q1Try.acquired, true, `seed=${seed} case=${i} 队首 q1 应晋升`);

      // 触发风控/CAPTCHA 退避冷却
      sched.reportRisk({ taskId: q1, reason: 'CAPTCHA_OR_HUMAN_CHECK' });
      const riskStatus = sched.getStatus();
      assert.equal(riskStatus.inCooldown, true);
      assert.ok(riskStatus.effectiveLimit <= riskStatus.baseMaxConcurrency);
      if (riskStatus.baseMaxConcurrency > 1) {
        assert.ok(riskStatus.effectiveLimit < riskStatus.maxDynamicConcurrency);
      }

      // 冷却期结束后进入谨慎恢复期（<= baseMax），再过健康窗口恢复至 dynamicMax
      nowMs += 6000;
      const afterCooldown = sched.getStatus();
      assert.equal(afterCooldown.inCooldown, false);
      assert.equal(afterCooldown.effectiveLimit, afterCooldown.baseMaxConcurrency);

      nowMs += 10_000;
      const afterHealth = sched.getStatus();
      assert.equal(afterHealth.effectiveLimit, afterHealth.maxDynamicConcurrency);

      // 僵尸槽与死进程回收纯函数验证
      const rawZombie = {
        activeTasks: [
          { taskId: 'alive_ok', ownerPid: process.pid, expiresAtMs: nowMs + 10_000 },
          { taskId: 'dead_pid', ownerPid: 990001, expiresAtMs: nowMs + 10_000 },
          { taskId: 'expired_lease', ownerPid: process.pid, expiresAtMs: nowMs - 1 },
        ],
        queue: [
          { taskId: 'q_alive', ownerPid: process.pid, expiresAtMs: nowMs + 10_000 },
          { taskId: 'q_dead', ownerPid: 990002, expiresAtMs: nowMs + 10_000 },
          { taskId: 'q_expired', ownerPid: process.pid, expiresAtMs: nowMs },
        ],
      };
      const pruned = pruneSchedulerState(rawZombie, nowMs, (pid) => !deadPids.has(pid));
      assert.deepEqual(pruned.state.activeTasks.map((t) => t.taskId), ['alive_ok']);
      assert.deepEqual(pruned.state.queue.map((q) => q.taskId), ['q_alive']);
      assert.deepEqual(pruned.prunedActiveIds.sort(), ['dead_pid', 'expired_lease']);
      assert.deepEqual(pruned.prunedQueueIds.sort(), ['q_dead', 'q_expired']);
    }
  });

  it('真实多进程并发测试：6 个独立子进程并发增量更新 allowedRoots 零丢失', async () => {
    const cfgSandbox = path.join(tempRoot, 'mp-roots');
    const localDir = path.join(cfgSandbox, '.local');
    const configPath = path.join(localDir, 'local.config.json');
    fs.mkdirSync(localDir, { recursive: true });

    const initialRoot = path.join(cfgSandbox, 'ws-initial');
    fs.mkdirSync(initialRoot, { recursive: true });
    saveConfigPatch({ allowedRoots: [initialRoot] }, { projectRoot: cfgSandbox, configPath });

    const workerCount = 6;
    const expectedRoots = [path.resolve(initialRoot)];
    const workerRoots = [];
    for (let i = 0; i < workerCount; i += 1) {
      const r1 = path.join(cfgSandbox, `ws-worker-${i}-a`);
      const r2 = path.join(cfgSandbox, `ws-worker-${i}-b`);
      fs.mkdirSync(r1, { recursive: true });
      fs.mkdirSync(r2, { recursive: true });
      expectedRoots.push(path.resolve(r1), path.resolve(r2));
      workerRoots.push([r1, r2]);
    }

    const configModuleUrl = pathToFileURL(path.join(PROJECT_ROOT, 'src', 'bridge', 'config.mjs')).href;
    await Promise.all(
      workerRoots.map((roots) => runNodeEval(
        `import { updateAllowedRootsAtomic } from ${JSON.stringify(configModuleUrl)};
         updateAllowedRootsAtomic({ action: 'add', roots: ${JSON.stringify(roots)} }, { projectRoot: ${JSON.stringify(cfgSandbox)}, configPath: ${JSON.stringify(configPath)} });`,
        { GEMINI_ULTRA_LOCAL_DIR: localDir, GEMINI_ULTRA_CONFIG_PATH: configPath },
      )),
    );

    const finalCfg = loadOrInitConfig({ projectRoot: cfgSandbox, configPath, bypassCache: true }).config;
    assert.equal(finalCfg.allowedRoots.length, expectedRoots.length, '并发追加白名单发生丢失或重复');
    for (const r of expectedRoots) {
      assert.ok(finalCfg.allowedRoots.includes(r), `缺失白名单目录: ${r}`);
    }
  });

  it('PBT 2（120 组）：taskId 跨仓作用域越权拦截 & read_only 任务写/命令硬拒', async () => {
    const seed = 20261251;
    const rng = createRng(seed);
    const scopeDir = path.join(tempRoot, 'scope-iso');
    const repoA = path.join(scopeDir, 'repo-a');
    const repoB = path.join(scopeDir, 'repo-b');
    const tasksDir = path.join(scopeDir, '.local', 'tasks');
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });
    fs.mkdirSync(tasksDir, { recursive: true });
    fs.writeFileSync(path.join(repoA, 'a.txt'), 'hello A\n', 'utf8');
    fs.writeFileSync(path.join(repoB, 'b.txt'), 'hello B\n', 'utf8');

    const executor = createBridgeToolExecutor({
      getConfig: () => ({ allowedRoots: [repoA, repoB], extraBlockedPatterns: [] }),
      tasksDir,
    });

    for (let i = 0; i < 120; i += 1) {
      const mode = rng() > 0.5 ? 'read_only' : 'read_write';
      const ownRepo = rng() > 0.5 ? repoA : repoB;
      const otherRepo = ownRepo === repoA ? repoB : repoA;
      const ownFile = path.join(ownRepo, ownRepo === repoA ? 'a.txt' : 'b.txt');
      const otherFile = path.join(otherRepo, otherRepo === repoA ? 'a.txt' : 'b.txt');

      const taskId = `guw_scope_${i}_${randomToken(rng, 4)}`;
      let rec = createTaskRecord({ taskId, allowedRoot: ownRepo, mode, goal: '作用域隔离测试' });
      rec = transitionTaskState(rec, TASK_STATES.DISPATCHED, 'd');
      rec = transitionTaskState(rec, TASK_STATES.RUNNING, 'r');
      saveTaskMeta(tasksDir, rec);

      // 1. 同 taskId 正常读取自己工作区必须成功
      const okRead = await executor('read_file', { path: ownFile, taskId });
      assert.ok(okRead.content.includes('hello'), `seed=${seed} case=${i} 本工作区读失败`);

      // 2. 跨仓读取/搜索/写入其他白名单工作区必须硬拦截
      await assert.rejects(
        () => executor('read_file', { path: otherFile, taskId }),
        (err) => err instanceof SecurityError && err.code === 'TASK_SCOPE_VIOLATION',
        `seed=${seed} case=${i} 未拦截跨仓读越权`,
      );
      await assert.rejects(
        () => executor('write_file', { path: path.join(otherRepo, `evil-${i}.txt`), content: 'x', taskId }),
        (err) => err instanceof SecurityError && (err.code === 'TASK_SCOPE_VIOLATION' || err.code === 'TASK_READ_ONLY_VIOLATION'),
        `seed=${seed} case=${i} 未拦截跨仓写越权`,
      );

      // 3. read_only 任务即使在本工作区内调用写/命令工具也必须硬拒
      if (mode === 'read_only') {
        const writeTool = pick(rng, ['write_file', 'edit_file', 'run_command']);
        const writeArgs = writeTool === 'write_file'
          ? { path: path.join(ownRepo, 'ro.txt'), content: 'nope', taskId }
          : writeTool === 'edit_file'
            ? { path: ownFile, target: 'hello', replacement: 'hi', taskId }
            : { command: 'node -v', cwd: ownRepo, taskId };

        await assert.rejects(
          () => executor(writeTool, writeArgs),
          (err) => err instanceof SecurityError && err.code === 'TASK_READ_ONLY_VIOLATION',
          `seed=${seed} case=${i} read_only 未拦截 ${writeTool}`,
        );
      } else {
        const rwFile = path.join(ownRepo, `rw-${i}.txt`);
        const wRes = await executor('write_file', { path: rwFile, content: `v-${i}`, taskId });
        assert.equal(wRes.written, true);
      }
    }
  });

  it('PBT 3（100 组）：按 taskId 独立心跳续命防串台（他任务活跃绝不续命当前空闲任务）', async () => {
    const seed = 20261252;
    const rng = createRng(seed);
    const hbRoot = path.join(tempRoot, 'hb-iso');
    const tasksDir = path.join(hbRoot, '.local', 'tasks');
    const auditLogPath = path.join(hbRoot, '.local', 'audit.jsonl');
    fs.mkdirSync(tasksDir, { recursive: true });
    fs.writeFileSync(auditLogPath, '{"init":true}\n', 'utf8');

    const sched = createCrossProcessScheduler({
      statePath: path.join(hbRoot, '.local', 'scheduler-state.json'),
      lockPath: path.join(hbRoot, '.local', 'scheduler.lock'),
      tasksDir,
      getConfig: () => ({ maxConcurrency: 5, maxDynamicConcurrency: 9 }),
    });

    // 100 组心跳隔离校验：任务 A 高频续命绝不影响任务 B 独立心跳读取
    for (let i = 0; i < 100; i += 1) {
      const taskA = `guw_hba_${i}_${randomToken(rng, 4)}`;
      const taskB = `guw_hbb_${i}_${randomToken(rng, 4)}`;
      const t0 = 1_700_100_000_000 + i * 1000;
      writeTaskHeartbeat(tasksDir, taskA, { lastActivityMs: t0 + 500, toolName: 'read_file' });
      writeTaskHeartbeat(tasksDir, taskB, { lastActivityMs: t0 - 100, toolName: 'read_file' });

      const gotA = sched.getTask(taskA)?.lastActivityMs;
      const gotB = sched.getTask(taskB)?.lastActivityMs;
      assert.equal(gotA, t0 + 500, `seed=${seed} case=${i} taskA 心跳读取不匹配`);
      assert.equal(gotB, t0 - 100, `seed=${seed} case=${i} taskB 心跳被串台`);
    }

    // 真实并发异步等待验证：任务 A 靠自身心跳续命成功等到迟到结果；任务 B 不受 A 与全局 audit.jsonl 写入影响，按期超时
    const idA = 'guw_live_hb_a';
    const idB = 'guw_live_hb_b';
    const hbTimer = setInterval(() => {
      writeTaskHeartbeat(tasksDir, idA, { lastActivityMs: Date.now(), toolName: 'read_file' });
      fs.appendFileSync(auditLogPath, `${JSON.stringify({ taskId: idA, ts: Date.now() })}\n`, 'utf8');
    }, 15);

    setTimeout(() => {
      writeJsonAtomic(path.join(tasksDir, `${idA}.json`), {
        taskId: idA,
        status: TASK_STATES.COMPLETED,
        summary: 'A 靠独立心跳等待成功',
      });
    }, 110);
    setTimeout(() => {
      writeJsonAtomic(path.join(tasksDir, `${idB}.json`), {
        taskId: idB,
        status: TASK_STATES.COMPLETED,
        summary: 'B 过晚落盘',
      });
    }, 150);

    try {
      const [resA, resB] = await Promise.all([
        waitForTaskResultFile(tasksDir, idA, 50, 12, {
          getLastActivityMs: () => sched.getTask(idA)?.lastActivityMs ?? null,
          activityExtendMs: 120,
          maxTotalTimeoutMs: 400,
        }),
        waitForTaskResultFile(tasksDir, idB, 50, 12, {
          getLastActivityMs: () => sched.getTask(idB)?.lastActivityMs ?? null,
          activityExtendMs: 120,
          maxTotalTimeoutMs: 400,
        }),
      ]);
      assert.equal(resA?.status, TASK_STATES.COMPLETED, 'taskA 应凭借自身心跳续命成功等待结果');
      assert.equal(resB, null, 'taskB 无自身活动，绝不能被 taskA 或全局 audit.jsonl 误续命');
    } finally {
      clearInterval(hbTimer);
    }
  });

  it('PBT 4（120 组）：多 Tab planEgoTabAllocation 保留不变量（绝不误杀活跃 Tab 与用户 Tab）', () => {
    const seed = 20261253;
    const rng = createRng(seed);

    for (let i = 0; i < 120; i += 1) {
      const tabCount = 1 + Math.floor(rng() * 10);
      const maxIdleTabs = Math.floor(rng() * 4);
      const tabs = [];
      const activeTabTargetIds = [];

      for (let t = 0; t < tabCount; t += 1) {
        const targetId = `TID_${i}_${t}_${randomToken(rng, 4)}`;
        const openedBy = pick(rng, ['agent', 'agent', 'agent', 'user', 'unknown']);
        const url = pick(rng, ['about:blank', 'https://gemini.google.com/app', 'https://example.com']);
        tabs.push({ targetId, openedBy, url });
        if (openedBy === 'agent' && rng() > 0.45) {
          activeTabTargetIds.push(targetId);
        }
      }

      const plan = planEgoTabAllocation({ tabs, activeTabTargetIds, maxIdleTabs });
      const activeSet = new Set(activeTabTargetIds);
      const keepSet = new Set(plan.keepTargetIds);
      const closeSet = new Set(plan.closeTargetIds);

      if (plan.reuseTargetId) {
        assert.equal(activeSet.has(plan.reuseTargetId), false, `seed=${seed} case=${i} 不得复用其他活跃任务页签`);
        const reusedTab = tabs.find((x) => x.targetId === plan.reuseTargetId);
        assert.equal(reusedTab?.openedBy, 'agent', `seed=${seed} case=${i} 不得劫持非 agent 页签`);
        assert.ok(keepSet.has(plan.reuseTargetId), `seed=${seed} case=${i} reuseTargetId 必须在 keepTargetIds 中`);
      }

      for (const actId of activeTabTargetIds) {
        assert.ok(keepSet.has(actId), `seed=${seed} case=${i} 活跃页签 ${actId} 丢失`);
        assert.equal(closeSet.has(actId), false, `seed=${seed} case=${i} 严禁关闭活跃页签 ${actId}`);
      }

      for (const cid of plan.closeTargetIds) {
        const closedTab = tabs.find((x) => x.targetId === cid);
        assert.equal(closedTab?.openedBy, 'agent', `seed=${seed} case=${i} 严禁关闭用户/未知页签`);
        assert.equal(activeSet.has(cid), false);
        assert.notEqual(cid, plan.reuseTargetId);
      }

      assert.ok(plan.keptIdleTargetIds.length <= maxIdleTabs, `seed=${seed} case=${i} 保留空闲页签超过上限`);

      const script = buildEgoDispatchScript({
        taskId: `guw_tab_${i}`,
        prompt: '@Gemini Task hi',
        activeTabTargetIds,
        maxIdleTabs,
      });
      assert.ok(script.includes('await task.finish({ keep: keepLabels })'));
      assert.equal(script.includes('await task.finish({ keep: [page.label] })'), false);
    }
  });

  it('PBT 5（100 组）：Companion 按 taskId 定向插话与全局广播隔离不变量', () => {
    const seed = 20261254;
    const rng = createRng(seed);

    for (let i = 0; i < 100; i += 1) {
      const mgr = createCompanionManager();
      const taskA = `guw_ca_${i}_${randomToken(rng, 4)}`;
      const taskB = `guw_cb_${i}_${randomToken(rng, 4)}`;

      const injA = mgr.addInterjection({ mode: 'supplement', text: `only-A-${i}`, taskId: taskA });
      const injB = mgr.addInterjection({ mode: 'interrupt', text: `only-B-${i}`, taskId: taskB });
      const injAll = mgr.addInterjection({ mode: 'supplement', text: `all-${i}` });

      // taskA 消费：只拿到 injA 和 injAll，绝对不偷走 injB
      const gotA = mgr.consumePendingInterjections(taskA);
      assert.deepEqual(gotA.map((x) => x.id), [injA.id, injAll.id], `seed=${seed} case=${i} taskA 消费异常`);

      // 未指定 taskId 的调用绝不能抢走 injB
      assert.deepEqual(mgr.consumePendingInterjections(), [], `seed=${seed} case=${i} 无 taskId 不得抢走 taskB 插话`);

      // taskB 消费：拿到属于它的 injB
      const gotB = mgr.consumePendingInterjections(taskB);
      assert.deepEqual(gotB.map((x) => x.id), [injB.id], `seed=${seed} case=${i} taskB 消费异常`);
      assert.equal(mgr.getState().pendingInterjections.length, 0);
      mgr.destroy();
    }
  });

  it('真实多进程并发测试：4 个子进程同时 bridge_control(start) 单实例保证 + 多进程调度并发排队', async () => {
    const mpDir = path.join(tempRoot, 'mp-bridge-start');
    const localDir = path.join(mpDir, '.local');
    const configPath = path.join(localDir, 'local.config.json');
    const pidPath = path.join(localDir, 'bridge.pid');
    const freePort = await getFreePort();
    saveConfigPatch(
      { host: '127.0.0.1', port: freePort, allowedRoots: [mpDir], maxConcurrency: 2, maxDynamicConcurrency: 3 },
      { projectRoot: mpDir, configPath },
    );

    const mcpModuleUrl = pathToFileURL(path.join(PROJECT_ROOT, 'src', 'mcp', 'server.mjs')).href;
    let spawnedPid = null;
    try {
      // 4 个独立进程同时触发 gemini_ultra_bridge_control(start)
      const results = await Promise.all(
        Array.from({ length: 4 }, () => runNodeEval(
          `import { createMcpServerCore } from ${JSON.stringify(mcpModuleUrl)};
           const core = createMcpServerCore({ projectRoot: ${JSON.stringify(mpDir)}, configPath: ${JSON.stringify(configPath)} });
           const res = await core.handleJsonRpcMessage({
             jsonrpc: '2.0', id: 1, method: 'tools/call',
             params: { name: 'gemini_ultra_bridge_control', arguments: { action: 'start' } }
           });
           console.log(res.result.content[0].text);`,
          { GEMINI_ULTRA_LOCAL_DIR: localDir, GEMINI_ULTRA_CONFIG_PATH: configPath },
        )),
      );

      const parsed = results.map((r) => JSON.parse(r.stdout.trim()));
      const startedCount = parsed.filter((p) => p.started === true).length;
      const alreadyCount = parsed.filter((p) => p.alreadyRunning === true).length;
      assert.equal(startedCount, 1, `4 路并发启动应恰好只有 1 个 spawn 成功，实际: ${JSON.stringify(parsed)}`);
      assert.equal(alreadyCount, 3, `其余 3 路应复用已启动实例`);

      const pidData = JSON.parse(fs.readFileSync(pidPath, 'utf8'));
      spawnedPid = Number(pidData.pid);
      assert.equal(isPidAlive(spawnedPid), true);

      // 同时测试 5 个独立子进程通过同一个运行中 Bridge 的 /api/scheduler/* 并发抢 3 个动态槽位（2 个应自动 FIFO 排队后获批）
      const schedModuleUrl = pathToFileURL(path.join(PROJECT_ROOT, 'src', 'bridge', 'scheduler.mjs')).href;
      const cfgModuleUrl = pathToFileURL(path.join(PROJECT_ROOT, 'src', 'bridge', 'config.mjs')).href;
      const schedResults = await Promise.all(
        Array.from({ length: 5 }, (_, idx) => runNodeEval(
          `import { loadOrInitConfig } from ${JSON.stringify(cfgModuleUrl)};
           import { createSchedulerClient } from ${JSON.stringify(schedModuleUrl)};
           const { config, paths } = loadOrInitConfig({ projectRoot: ${JSON.stringify(mpDir)}, configPath: ${JSON.stringify(configPath)} });
           const client = createSchedulerClient({ getConfig: () => config, paths });
           const tid = 'guw_mp_${idx}_' + process.pid;
           const acq = await client.waitAndAcquire({ taskId: tid, ownerPid: process.pid, allowedRoot: ${JSON.stringify(mpDir)}, mode: 'read_only', pollIntervalMs: 40 });
           if (!acq.acquired) throw new Error('未获批: ' + JSON.stringify(acq));
           const st = await client.getStatus();
           await new Promise((r) => setTimeout(r, 140));
           await client.release(tid, { status: 'completed' });
           console.log(JSON.stringify({ tid, activeCount: st.activeCount, effectiveLimit: st.effectiveLimit, waited: Boolean(acq.waitedInQueue) }));`,
          { GEMINI_ULTRA_LOCAL_DIR: localDir, GEMINI_ULTRA_CONFIG_PATH: configPath },
        )),
      );

      const schedParsed = schedResults.map((r) => JSON.parse(r.stdout.trim()));
      for (const item of schedParsed) {
        assert.ok(item.activeCount <= 3, `并发活跃数 ${item.activeCount} 超过上限 3`);
      }
      assert.ok(schedParsed.some((item) => item.waited === true), '5 个并发抢 3 槽位应至少有任务触发 FIFO 排队等待');
    } finally {
      // 停止测试拉起的 Bridge 进程并强制兜底清理，确保绝不泄漏孤儿进程或挂起 npm test
      await runNodeEval(
        `import { createMcpServerCore } from ${JSON.stringify(mcpModuleUrl)};
         const core = createMcpServerCore({ projectRoot: ${JSON.stringify(mpDir)}, configPath: ${JSON.stringify(configPath)} });
         await core.handleJsonRpcMessage({
           jsonrpc: '2.0',
           id: 99,
           method: 'tools/call',
           params: { name: 'gemini_ultra_bridge_control', arguments: { action: 'stop' } },
         }).catch(() => {});`,
        { GEMINI_ULTRA_LOCAL_DIR: localDir, GEMINI_ULTRA_CONFIG_PATH: configPath },
      ).catch(() => {});

      if (!spawnedPid && fs.existsSync(pidPath)) {
        try {
          spawnedPid = Number(JSON.parse(fs.readFileSync(pidPath, 'utf8')).pid);
        } catch {
          // 忽略读取异常
        }
      }
      if (Number.isInteger(spawnedPid) && spawnedPid > 0 && isPidAlive(spawnedPid)) {
        try {
          process.kill(spawnedPid, 'SIGKILL');
        } catch {
          // 忽略强杀异常
        }
      }
    }
  });

  it('并发派单 tabTargetId 绑定时序不变量：首任务在释放投递锁前注册 tabTargetId，后续任务必能看见', async () => {
    const bindDir = path.join(tempRoot, 'tab-bind-race');
    const localDir = path.join(bindDir, '.local');
    const configPath = path.join(localDir, 'local.config.json');
    saveConfigPatch({ allowedRoots: [bindDir], maxConcurrency: 5, maxDynamicConcurrency: 9 }, { projectRoot: bindDir, configPath });

    const seenActiveTabs = [];
    let seq = 0;
    const core = createMcpServerCore({
      projectRoot: bindDir,
      configPath,
      useBridgeHttp: false,
      minWaitTimeoutMs: 50,
      pollIntervalMs: 10,
      async dispatchDriver(opts) {
        return await withFileLock(opts.egoDeliveryLockPath, async () => {
          const myActive = await opts.getActiveTabTargetIds();
          seenActiveTabs.push({ taskId: opts.taskId, myActive });
          seq += 1;
          await new Promise((r) => setTimeout(r, 15));
          const res = {
            ok: true,
            status: 'running',
            targetId: `TAB_${seq}`,
            tabLabel: `tab-${seq}`,
          };
          if (typeof opts.onDispatched === 'function') {
            await opts.onDispatched(res);
          }
          return res;
        });
      },
    });

    const [r1, r2] = await Promise.all([
      core.handleJsonRpcMessage({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'gemini_ultra_dispatch',
          arguments: { allowedRoot: bindDir, goal: '并发派单 A', async: true, waitTimeoutMs: 60 },
        },
      }),
      core.handleJsonRpcMessage({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'gemini_ultra_dispatch',
          arguments: { allowedRoot: bindDir, goal: '并发派单 B', async: true, waitTimeoutMs: 60 },
        },
      }),
    ]);

    const p1 = JSON.parse(r1.result.content[0].text);
    const p2 = JSON.parse(r2.result.content[0].text);
    assert.equal(p1.dispatched, true);
    assert.equal(p2.dispatched, true);
    // 第二个进入投递的任务必须能看到第一个任务的 tabTargetId（若未先于锁释放前写入则必漏）
    assert.equal(seenActiveTabs.length, 2);
    assert.deepEqual(seenActiveTabs[1].myActive, ['TAB_1']);
    await new Promise((r) => setTimeout(r, 120));
  });
});
