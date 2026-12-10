import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { writeJsonAtomic } from '../src/bridge/config.mjs';
import { createCrossProcessScheduler, writeTaskHeartbeat } from '../src/bridge/scheduler.mjs';
import { createTunnelHealthTracker, detectTunnelMode, TUNNEL_BACKOFF_MS } from '../src/bridge/tunnel.mjs';
import { WAITING_STATE_REASONS } from '../src/dispatcher/ego-driver.mjs';
import { createTaskRecord, saveTaskMeta, TASK_STATES, transitionTaskState } from '../src/dispatcher/protocol.mjs';
import { createWatchdogService } from '../src/watchdog/daemon.mjs';

function createRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomToken(rng, len = 6) {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < len; i += 1) {
    out += chars[Math.floor(rng() * chars.length)];
  }
  return out;
}

describe('Watchdog 僵尸槽位回收与双模隧道自愈属性测试 (watchdog-healing.props)', () => {
  let tempRoot;

  before(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'guw-wd-props-'));
  });

  after(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('PBT 1（120 组）：活跃心跳/生成中页签零误回收；僵尸槽严格按「先验结果 -> 轨2收敛 -> 释槽」序推进', async () => {
    const seed = 20261274;
    const rng = createRng(seed);

    for (let i = 0; i < 120; i += 1) {
      const caseDir = path.join(tempRoot, `wd-case-${i}`);
      const localDir = path.join(caseDir, '.local');
      const tasksDir = path.join(localDir, 'tasks');
      fs.mkdirSync(tasksDir, { recursive: true });
      const paths = {
        projectRoot: caseDir,
        localDir,
        configPath: path.join(localDir, 'local.config.json'),
        tasksDir,
        auditLogPath: path.join(localDir, 'audit.jsonl'),
        eventsLogPath: path.join(localDir, 'events.jsonl'),
        eventsLockPath: path.join(localDir, 'events.lock'),
        watchdogStatePath: path.join(localDir, 'watchdog-state.json'),
        inboxDir: path.join(localDir, 'inbox'),
        notifyLockPath: path.join(localDir, 'notify.lock'),
      };

      let nowMs = Date.now() + i * 50_000;
      const liveKeepPid = 10000 + i;
      const victimPidA = 900000 + i * 2;
      const victimPidB = 900001 + i * 2;
      const alivePids = new Set([process.pid, liveKeepPid, victimPidA, victimPidB]);

      const scheduler = createCrossProcessScheduler({
        statePath: path.join(localDir, 'scheduler-state.json'),
        lockPath: path.join(localDir, 'scheduler.lock'),
        tasksDir,
        now: () => nowMs,
        isAliveFn: (pid) => alivePids.has(pid),
      });

      const activeId = `guw_alive_${i}_${randomToken(rng, 4)}`;
      const zombieWithJsonId = `guw_zjson_${i}_${randomToken(rng, 4)}`;
      const zombieDeadId = `guw_zdead_${i}_${randomToken(rng, 4)}`;

      for (const [tid, pid, tab] of [
        [activeId, liveKeepPid, `TAB_ALIVE_${i}`],
        [zombieWithJsonId, victimPidA, `TAB_ZJSON_${i}`],
        [zombieDeadId, victimPidB, `TAB_ZDEAD_${i}`],
      ]) {
        let meta = createTaskRecord({ taskId: tid, allowedRoot: caseDir, goal: `wd ${tid}` });
        meta = transitionTaskState(meta, TASK_STATES.DISPATCHED, 'dispatched');
        meta = transitionTaskState(meta, TASK_STATES.RUNNING, 'running');
        meta.tabTargetId = tab;
        meta.ownerPid = pid;
        meta.createdAt = new Date(nowMs).toISOString();
        meta.updatedAt = new Date(nowMs).toISOString();
        saveTaskMeta(tasksDir, meta);
        scheduler.tryAcquire({ taskId: tid, ownerPid: pid, allowedRoot: caseDir, leaseTtlMs: 120_000 });
        scheduler.updateTask(tid, { tabTargetId: tab });
      }

      // 1) activeId 有新鲜心跳
      writeTaskHeartbeat(tasksDir, activeId, { lastActivityMs: nowMs - 5000, toolName: 'read_file' });

      // 2) zombieWithJsonId 磁盘已有 .json，随后模拟所属进程突然死亡且超时
      writeJsonAtomic(path.join(tasksDir, `${zombieWithJsonId}.json`), {
        taskId: zombieWithJsonId,
        status: TASK_STATES.COMPLETED,
        summary: '已完成待收尾',
      });
      alivePids.delete(victimPidA);
      alivePids.delete(victimPidB);

      // 推进时间超过 zombieGraceMs (90s)
      nowMs += 95_000;
      // activeId 在推进期间刚刷新心跳
      writeTaskHeartbeat(tasksDir, activeId, { lastActivityMs: nowMs - 2000, toolName: 'search_files' });

      const wd = createWatchdogService({
        projectRoot: caseDir,
        paths,
        getConfig: () => ({ host: '127.0.0.1', port: 37820, token: 'tok_abcdef1234567890' }),
        scheduler,
        now: () => nowMs,
        isAliveFn: (pid) => alivePids.has(pid),
        zombieGraceMs: 90_000,
        probeTabFn: async (taskMeta) => {
          if (taskMeta.taskId === zombieDeadId) {
            return {
              ok: false,
              waiting: false,
              reason: 'TAB_TARGET_NOT_FOUND',
            };
          }
          return { ok: true, waiting: false, responseState: 'UNKNOWN', snapshot: {} };
        },
      });

      await wd.reconcileZombieSlots(nowMs);

      const postStatus = scheduler.getStatus();
      const remainingIds = postStatus.activeTasks.map((t) => t.taskId);
      assert.ok(remainingIds.includes(activeId), `seed=${seed} case=${i} 有新鲜心跳的任务绝不能被误回收`);
      assert.equal(remainingIds.includes(zombieWithJsonId), false, `seed=${seed} case=${i} 僵尸槽应已被回收`);
      assert.equal(remainingIds.includes(zombieDeadId), false, `seed=${seed} case=${i} 失联页签僵尸槽应已被回收`);

      // 验证 zombieWithJsonId 在释槽前已完成 .meta.json + .handoff.json 同步收敛
      const zJsonMeta = JSON.parse(fs.readFileSync(path.join(tasksDir, `${zombieWithJsonId}.meta.json`), 'utf8'));
      assert.equal(zJsonMeta.status, TASK_STATES.COMPLETED, `seed=${seed} case=${i} 僵尸槽释槽前必须先同步 .json 结果`);
      assert.ok(fs.existsSync(path.join(tasksDir, `${zombieWithJsonId}.handoff.json`)), `seed=${seed} case=${i} 必须生成 handoff.json`);

      // 验证仍在生成中的页签（即便租约将到期）绝对不会被误回收
      const genAliveId = `guw_genalive_${i}_${randomToken(rng, 4)}`;
      let gMeta = createTaskRecord({ taskId: genAliveId, allowedRoot: caseDir, goal: 'generating tab' });
      gMeta = transitionTaskState(gMeta, TASK_STATES.DISPATCHED, 'd');
      gMeta = transitionTaskState(gMeta, TASK_STATES.RUNNING, 'r');
      gMeta.tabTargetId = `TAB_GENALIVE_${i}`;
      gMeta.createdAt = new Date(nowMs).toISOString();
      gMeta.updatedAt = new Date(nowMs).toISOString();
      saveTaskMeta(tasksDir, gMeta);
      scheduler.tryAcquire({ taskId: genAliveId, ownerPid: process.pid, allowedRoot: caseDir, leaseTtlMs: 1000 });
      scheduler.updateTask(genAliveId, { tabTargetId: `TAB_GENALIVE_${i}`, expiresAtMs: nowMs + 1000 });

      nowMs += 95_000;
      writeTaskHeartbeat(tasksDir, activeId, { lastActivityMs: nowMs - 1000, toolName: 'read_file' });

      const wd2 = createWatchdogService({
        projectRoot: caseDir,
        paths,
        getConfig: () => ({ host: '127.0.0.1', port: 37820, token: 'tok_abcdef1234567890' }),
        scheduler,
        now: () => nowMs,
        isAliveFn: (pid) => alivePids.has(pid),
        zombieGraceMs: 90_000,
        probeTabFn: async (taskMeta) => {
          if (taskMeta.taskId === genAliveId) {
            return {
              ok: true,
              waiting: false,
              responseState: 'GENERATING',
              hasStopButton: true,
              snapshot: { buttons: ['Stop generating'] },
            };
          }
          return { ok: false, reason: 'TAB_TARGET_NOT_FOUND' };
        },
      });
      await wd2.reconcileZombieSlots(nowMs);
      const afterGen = scheduler.getStatus().activeTasks.map((t) => t.taskId);
      assert.ok(afterGen.includes(genAliveId), `seed=${seed} case=${i} 仍在生成中页签绝不可被误回收`);
      wd.destroy();
      wd2.destroy();
    }
  });

  it('PBT 2（120 组）：双模隧道模式识别、指数退避与 5 分钟滑动窗口熔断上限不变量', () => {
    const seed = 20261275;
    const rng = createRng(seed);

    for (let i = 0; i < 120; i += 1) {
      const modeDir = path.join(tempRoot, `tunnel-mode-${i}`);
      fs.mkdirSync(modeDir, { recursive: true });
      const keepalivePath = path.join(modeDir, 'tunnel-keepalive.ps1');
      const hasKeepalive = i % 2 === 0;
      if (hasKeepalive) {
        fs.writeFileSync(keepalivePath, '# keepalive\n', 'utf8');
      }

      assert.equal(
        detectTunnelMode({ config: { tunnelMode: 'auto' }, paths: { tunnelKeepalivePath: keepalivePath } }),
        hasKeepalive ? 'ssh_keepalive' : 'cloudflared',
        `seed=${seed} case=${i} auto 模式识别错误`,
      );
      assert.equal(detectTunnelMode({ config: { tunnelMode: 'ssh_keepalive' }, paths: { tunnelKeepalivePath: '' } }), 'ssh_keepalive');
      assert.equal(detectTunnelMode({ config: { tunnelMode: 'cloudflared' }, paths: { tunnelKeepalivePath: keepalivePath } }), 'cloudflared');

      // 随机连续故障序列检验退避与熔断上限
      const tracker = createTunnelHealthTracker();
      let nowMs = 1_700_000_000_000;
      let restartsInStorm = 0;
      let seenDegraded = false;
      const steps = 10 + Math.floor(rng() * 20);

      for (let s = 0; s < steps; s += 1) {
        nowMs += 5000 + Math.floor(rng() * 10_000);
        const localOk = rng() > 0.15;
        const decision = tracker.recordProbe({ localOk, remoteOk: false, nowMs });

        if (!localOk) {
          assert.equal(decision.shouldRestart, false, `seed=${seed} case=${i} 本地 Bridge 故障时不应重启隧道`);
        }
        if (decision.shouldRestart) {
          restartsInStorm += 1;
          assert.ok(TUNNEL_BACKOFF_MS.includes(decision.backoffMs), `seed=${seed} case=${i} 退避步长非法: ${decision.backoffMs}`);
        }
        if (decision.degraded) {
          seenDegraded = true;
          assert.equal(decision.shouldRestart, false, `seed=${seed} case=${i} 熔断后绝不应继续 fork 重启风暴`);
        }
      }

      const state = tracker.getState();
      assert.ok(restartsInStorm <= 3, `seed=${seed} case=${i} 熔断前窗口内重启次数过多: ${restartsInStorm}`);
      if (seenDegraded) {
        assert.equal(state.degraded, true);
      }

      // 恢复 200 后计数与熔断全部清零
      const recovered = tracker.recordProbe({ localOk: true, remoteOk: true, nowMs: nowMs + 1000 });
      assert.equal(recovered.degraded, false);
      assert.equal(tracker.getState().consecutiveFailures, 0);
      assert.equal(tracker.getState().backoffIndex, 0);
    }
  });
});
