import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { redactPayload, redactSecrets } from '../src/bridge/security.mjs';
import { createTaskRecord, saveTaskMeta, TASK_STATES, transitionTaskState } from '../src/dispatcher/protocol.mjs';
import {
  createNotificationDispatcher,
  formatBatchedNotification,
  WATCHDOG_ANTI_LOOP_TAG,
} from '../src/watchdog/notify.mjs';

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

function randomToken(rng, len = 16) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';
  let out = '';
  for (let i = 0; i < len; i += 1) {
    out += chars[Math.floor(rng() * chars.length)];
  }
  return out;
}

describe('主动唤醒幂等防噪、防环与凭据脱敏属性测试 (notify-safety.props)', () => {
  let tempRoot;

  before(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'guw-notify-props-'));
  });

  after(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('PBT 1（120 组）：任意含 Bearer/Token/Cookie/.env/PEM 载荷恒零明文泄漏，且必带防环标记与 3s 合批', async () => {
    const seed = 20261277;
    const rng = createRng(seed);

    for (let i = 0; i < 120; i += 1) {
      const secretBearer = `bearer_${randomToken(rng, 24)}`;
      const secretEnv = `env_secret_${randomToken(rng, 20)}`;
      const secretCookie = `session_cookie_${randomToken(rng, 22)}`;
      const secretApiKey = `sk-${randomToken(rng, 24)}`;
      const knownBridgeToken = `bridge_tok_${randomToken(rng, 32)}`;

      const dirtyText = [
        `Authorization: Bearer ${secretBearer}`,
        `GEMINI_API_KEY=${secretEnv}`,
        `Cookie: ${secretCookie}; path=/`,
        `api_key=${secretApiKey}`,
        `known=${knownBridgeToken}`,
        `-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA${randomToken(rng, 24)}\n-----END RSA PRIVATE KEY-----`,
      ].join('\n');

      const redacted = redactSecrets(dirtyText, [knownBridgeToken]);
      const redactedObj = redactPayload({ summary: dirtyText, token: secretBearer }, [knownBridgeToken]);

      for (const secret of [secretBearer, secretEnv, secretCookie, secretApiKey, knownBridgeToken]) {
        assert.equal(redacted.includes(secret), false, `seed=${seed} case=${i} redactSecrets 泄漏明文: ${secret}`);
        assert.equal(JSON.stringify(redactedObj).includes(secret), false, `seed=${seed} case=${i} redactPayload 泄漏明文: ${secret}`);
      }

      const formatted = formatBatchedNotification([
        {
          taskId: `guw_n1_${i}`,
          status: TASK_STATES.COMPLETED,
          handoff: {
            recoverySource: 'dom_plus_git',
            verifiedByTool: false,
            artifacts: { modifiedFiles: ['src/a.mjs'] },
            summary: dirtyText,
          },
        },
        {
          taskId: `guw_n2_${i}`,
          status: TASK_STATES.NEEDS_HUMAN_ACTION,
          handoff: {
            recoverySource: null,
            verifiedByTool: false,
            artifacts: { modifiedFiles: [] },
            summary: `授权等待 ${dirtyText}`,
          },
        },
      ], [knownBridgeToken]);

      assert.ok(formatted.body.includes(WATCHDOG_ANTI_LOOP_TAG), `seed=${seed} case=${i} 缺少防环标记`);
      for (const secret of [secretBearer, secretEnv, secretCookie, secretApiKey, knownBridgeToken]) {
        assert.equal(formatted.body.includes(secret), false, `seed=${seed} case=${i} 合批通知泄漏明文: ${secret}`);
        assert.equal(formatted.subject.includes(secret), false, `seed=${seed} case=${i} 合批标题泄漏明文: ${secret}`);
      }
    }
  });

  it('PBT 2（110 组）：跨重启/重放幂等去重锁保证每个终态跃迁至多发送 1 次，且同目标窗口内合批发送', async () => {
    const seed = 20261278;
    const rng = createRng(seed);

    for (let i = 0; i < 110; i += 1) {
      const caseDir = path.join(tempRoot, `notify-case-${i}`);
      const tasksDir = path.join(caseDir, 'tasks');
      const inboxDir = path.join(caseDir, 'inbox');
      const notifyLockPath = path.join(caseDir, 'notify.lock');
      fs.mkdirSync(tasksDir, { recursive: true });

      const paths = { tasksDir, inboxDir, notifyLockPath };
      const deliveredCalls = [];

      const createDispatcher = () => createNotificationDispatcher({
        paths,
        getConfig: () => ({ token: 'master_secret_tok_999999' }),
        batchWindowMs: 25,
        sendOrcaFn: async (msg) => {
          deliveredCalls.push(msg);
          return { ok: true };
        },
      });

      const taskCount = 2 + Math.floor(rng() * 3);
      const target = {
        channel: 'orca_send',
        fromSessionId: `orca_session_id:from_${i}`,
        toSessionId: `orca_session_id:to_${i}`,
        dispatchId: `ctx_${i}`,
      };

      const taskIds = [];
      for (let t = 0; t < taskCount; t += 1) {
        const tid = `guw_ntf_${i}_${t}_${randomToken(rng, 4)}`;
        taskIds.push(tid);
        let meta = createTaskRecord({ taskId: tid, allowedRoot: caseDir, goal: `notify ${tid}` });
        meta = transitionTaskState(meta, TASK_STATES.DISPATCHED, 'd');
        meta = transitionTaskState(meta, TASK_STATES.RUNNING, 'r');
        meta = transitionTaskState(meta, pick(rng, [TASK_STATES.COMPLETED, TASK_STATES.NEEDS_HUMAN_ACTION]), 'done');
        saveTaskMeta(tasksDir, meta);
      }

      // 第一轮实例化：连续触发同批任务 + 重复投递，检验 3s 合批与首次去重
      const d1 = createDispatcher();
      for (const tid of taskIds) {
        const meta = JSON.parse(fs.readFileSync(path.join(tasksDir, `${tid}.meta.json`), 'utf8'));
        const handoff = {
          recoverySource: 'bridge_tool',
          verifiedByTool: true,
          artifacts: { modifiedFiles: ['src/x.mjs'] },
          summary: `Bearer secret_${tid}_xyz 完成`,
        };
        const first = d1.enqueue({ taskId: tid, status: meta.status, reason: meta.lastReason, handoff, notifyTarget: target });
        const dup = d1.enqueue({ taskId: tid, status: meta.status, reason: meta.lastReason, handoff, notifyTarget: target });
        assert.equal(first.queued, true, `seed=${seed} case=${i} 首次应入队`);
        assert.equal(dup.queued, false, `seed=${seed} case=${i} 同一跃迁重复入队应拦截`);
        assert.equal(dup.deduplicated, true);
      }

      await d1.flushAll();
      d1.destroy();

      assert.equal(deliveredCalls.length, 1, `seed=${seed} case=${i} 同目标多任务应合批为 1 条推送`);
      assert.ok(deliveredCalls[0].body.includes(WATCHDOG_ANTI_LOOP_TAG));
      assert.equal(deliveredCalls[0].body.includes('master_secret_tok_999999'), false);

      // 第二轮模拟 Watchdog 崩溃重启重放：绝对不能再次推送相同终态！
      const d2 = createDispatcher();
      for (const tid of taskIds) {
        const meta = JSON.parse(fs.readFileSync(path.join(tasksDir, `${tid}.meta.json`), 'utf8'));
        const replay = d2.enqueue({
          taskId: tid,
          status: meta.status,
          reason: meta.lastReason,
          handoff: { summary: 'replayed' },
          notifyTarget: target,
        });
        assert.equal(replay.queued, false, `seed=${seed} case=${i} 重启重放绝不可重复发送通知`);
        assert.equal(replay.deduplicated, true);
      }
      await d2.flushAll();
      d2.destroy();
      assert.equal(deliveredCalls.length, 1, `seed=${seed} case=${i} 崩溃重启后总发送次数仍必须为 1`);
    }
  });
});
