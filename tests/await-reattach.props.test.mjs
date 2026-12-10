import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { appendTaskEvent, readTaskEvents } from '../src/dispatcher/events.mjs';
import { createTaskRecord, saveTaskMeta, TASK_STATES, transitionTaskState } from '../src/dispatcher/protocol.mjs';
import { clampAwaitTimeoutMs, createMcpServerCore, MAX_AWAIT_TIMEOUT_MS } from '../src/mcp/server.mjs';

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

function randomToken(rng, len = 5) {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < len; i += 1) {
    out += chars[Math.floor(rng() * chars.length)];
  }
  return out;
}

describe('gemini_ultra_await 游标无漏无重与超时钳位属性测试 (await-reattach.props)', () => {
  let tempRoot;

  before(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'guw-await-props-'));
  });

  after(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('PBT 1（110 组）：任意超大 timeoutMs 恒被钳位到 <= 90_000ms，且断线重连 sinceSeq 终态并集严格无漏无重', async () => {
    const seed = 20261276;
    const rng = createRng(seed);
    const oversizedInputs = [90_001, 180_000, 900_000, 99_999_999, Number.MAX_SAFE_INTEGER, Infinity, -100, NaN, '999999'];

    for (let i = 0; i < 110; i += 1) {
      const badTimeout = pick(rng, oversizedInputs);
      const clamped = clampAwaitTimeoutMs(badTimeout);
      assert.ok(
        clamped > 0 && clamped <= MAX_AWAIT_TIMEOUT_MS && MAX_AWAIT_TIMEOUT_MS === 90_000,
        `seed=${seed} case=${i} 超时未钳位到 <=90_000: input=${badTimeout} output=${clamped}`,
      );

      const caseDir = path.join(tempRoot, `await-case-${i}`);
      const localDir = path.join(caseDir, '.local');
      const tasksDir = path.join(localDir, 'tasks');
      const configPath = path.join(localDir, 'local.config.json');
      const paths = {
        eventsLogPath: path.join(localDir, 'events.jsonl'),
        eventsLockPath: path.join(localDir, 'events.lock'),
      };
      fs.mkdirSync(tasksDir, { recursive: true });

      const groupId = `grp_${i}`;
      const taskCount = 2 + Math.floor(rng() * 4);
      const taskIds = [];
      const expectedTerminals = [];

      // 创建多任务与混合干扰噪声任务事件，随后切分多个 sinceSeq 消费窗口验证无漏无重
      for (let t = 0; t < taskCount; t += 1) {
        const tid = `guw_aw_${i}_${t}_${randomToken(rng, 4)}`;
        taskIds.push(tid);
        let rec = createTaskRecord({ taskId: tid, allowedRoot: caseDir, goal: `await ${tid}`, groupId });
        rec = transitionTaskState(rec, TASK_STATES.DISPATCHED, 'dispatched');
        rec = transitionTaskState(rec, TASK_STATES.RUNNING, 'running');
        saveTaskMeta(tasksDir, rec);
        appendTaskEvent(paths, { taskId: tid, groupId, prevStatus: 'dispatched', status: 'running', reason: 'submitted' });
      }

      // 插入非本批次干扰任务事件
      appendTaskEvent(paths, { taskId: `guw_other_${i}`, groupId: 'other', prevStatus: 'running', status: 'completed', reason: 'done' });

      const core = createMcpServerCore({
        projectRoot: caseDir,
        configPath,
        useBridgeHttp: false,
        minAwaitTimeoutMs: 10,
        awaitPollIntervalMs: 5,
      });

      const consumed = [];
      let cursor = 0;
      const seenKeys = new Set();

      // 分批推进终态并交替调用 gemini_ultra_await（含超大 timeoutMs 实测秒返）
      const pendingLateRecoveries = [];
      for (let t = 0; t < taskCount; t += 1) {
        const tid = taskIds[t];
        const termStatus = pick(rng, [TASK_STATES.COMPLETED, TASK_STATES.FAILED, TASK_STATES.NEEDS_HUMAN_ACTION]);
        const meta = JSON.parse(fs.readFileSync(path.join(tasksDir, `${tid}.meta.json`), 'utf8'));
        const nextMeta = transitionTaskState(meta, termStatus, termStatus === TASK_STATES.FAILED ? 'async_wait_timeout' : 'done');
        saveTaskMeta(tasksDir, nextMeta);
        const evt = appendTaskEvent(paths, {
          taskId: tid,
          groupId,
          prevStatus: TASK_STATES.RUNNING,
          status: termStatus,
          reason: nextMeta.lastReason,
        });
        expectedTerminals.push(`${tid}:${termStatus}:${evt.seq}`);

        if (termStatus === TASK_STATES.FAILED && rng() > 0.5) {
          pendingLateRecoveries.push({ tid, nextMeta });
        }

        const resp = await core.handleJsonRpcMessage({
          jsonrpc: '2.0',
          id: t + 1,
          method: 'tools/call',
          params: {
            name: 'gemini_ultra_await',
            arguments: {
              taskIds,
              sinceSeq: cursor,
              mode: 'any',
              timeoutMs: 999_999_999,
            },
          },
        });
        const payload = JSON.parse(resp.result.content[0].text);
        assert.ok(payload.timeoutMs <= 90_000, `seed=${seed} case=${i} await 返回 timeoutMs 超过 90s`);
        for (const item of payload.settled) {
          const key = `${item.taskId}:${item.status}:${item.seq}`;
          assert.equal(seenKeys.has(key), false, `seed=${seed} case=${i} 发现重复消费终态: ${key}`);
          seenKeys.add(key);
          consumed.push(key);
        }
        cursor = payload.nextSeq;
      }

      // 在后续重连窗口模拟迟到补录 completed
      for (const late of pendingLateRecoveries) {
        const recMeta = transitionTaskState(late.nextMeta, TASK_STATES.COMPLETED, 'late_bridge_reported', { allowLateRecovery: true });
        saveTaskMeta(tasksDir, recMeta);
        const lateEvt = appendTaskEvent(paths, {
          taskId: late.tid,
          groupId,
          prevStatus: TASK_STATES.FAILED,
          status: TASK_STATES.COMPLETED,
          reason: 'late_bridge_reported',
        });
        expectedTerminals.push(`${late.tid}:${TASK_STATES.COMPLETED}:${lateEvt.seq}`);

        const lateResp = await core.handleJsonRpcMessage({
          jsonrpc: '2.0',
          id: 500 + lateEvt.seq,
          method: 'tools/call',
          params: {
            name: 'gemini_ultra_await',
            arguments: { taskIds, sinceSeq: cursor, mode: 'any', timeoutMs: 999_999_999 },
          },
        });
        const latePayload = JSON.parse(lateResp.result.content[0].text);
        for (const item of latePayload.settled) {
          const key = `${item.taskId}:${item.status}:${item.seq}`;
          assert.equal(seenKeys.has(key), false, `seed=${seed} case=${i} 迟到重连重复消费终态: ${key}`);
          seenKeys.add(key);
          consumed.push(key);
        }
        cursor = latePayload.nextSeq;
      }

      // 再空等一轮短窗口确认不重复返回已消费终态
      const extraResp = await core.handleJsonRpcMessage({
        jsonrpc: '2.0',
        id: 999,
        method: 'tools/call',
        params: {
          name: 'gemini_ultra_await',
          arguments: { groupId, sinceSeq: cursor, mode: 'all', timeoutMs: 20 },
        },
      });
      const extraPayload = JSON.parse(extraResp.result.content[0].text);
      assert.equal(extraPayload.settled.length, 0, `seed=${seed} case=${i} cursor 之后不应重复返回已消费终态`);

      const rawFull = readTaskEvents(paths.eventsLogPath, { sinceSeq: 0, taskIds })
        .events
        .filter((e) => [TASK_STATES.COMPLETED, TASK_STATES.FAILED, TASK_STATES.NEEDS_HUMAN_ACTION].includes(e.status))
        .map((e) => `${e.taskId}:${e.status}:${e.seq}`);

      assert.deepEqual(
        new Set(consumed),
        new Set(rawFull),
        `seed=${seed} case=${i} 断线重连消费终态并集与全量事件流不一致`,
      );
    }
  });

  it('同步 gemini_ultra_dispatch (async: false) 达 90s 安全窗口时优雅返回 running_detached 而非判死', async () => {
    const sandbox = path.join(tempRoot, 'sync-detach');
    const localDir = path.join(sandbox, '.local');
    const configPath = path.join(localDir, 'local.config.json');
    fs.mkdirSync(sandbox, { recursive: true });

    const core = createMcpServerCore({
      projectRoot: sandbox,
      configPath,
      useBridgeHttp: false,
      dispatchDriver: async () => ({ ok: true, status: 'running', targetId: 'TAB_DETACH' }),
      minWaitTimeoutMs: 15,
      pollIntervalMs: 5,
      maxSyncWaitMs: 30,
    });

    const resp = await core.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'gemini_ultra_dispatch',
        arguments: {
          allowedRoot: sandbox,
          goal: '验证同步超窗优雅交接',
          async: false,
          waitTimeoutMs: 60_000,
        },
      },
    });
    const payload = JSON.parse(resp.result.content[0].text);
    assert.equal(payload.dispatched, true);
    assert.equal(payload.status, 'running_detached');
    assert.ok(payload.taskId.startsWith('guw_'));
  });
});
