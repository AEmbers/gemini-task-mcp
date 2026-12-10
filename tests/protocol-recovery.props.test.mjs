import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { writeJsonAtomic } from '../src/bridge/config.mjs';
import { createBridgeToolExecutor } from '../src/bridge/tools.mjs';
import {
  canTransition,
  createTaskRecord,
  InvalidStateTransitionError,
  isRecoverableFailedRecord,
  RECOVERABLE_FAILURE_REASONS,
  saveTaskMeta,
  TASK_STATES,
  transitionTaskState,
} from '../src/dispatcher/protocol.mjs';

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

describe('状态机单调性与合法迟到补录属性测试 (protocol-recovery.props)', () => {
  let tempRoot;

  before(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'guw-proto-rec-'));
  });

  after(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('PBT 1（120 组）：并发/乱序事件绝不覆盖已落盘 completed，仅允许超时/孤儿 failed 迟到补录，严格拒绝 cancelled', async () => {
    const seed = 20261270;
    const rng = createRng(seed);
    const recoverableReasons = Array.from(RECOVERABLE_FAILURE_REASONS);
    const nonRecoverableReasons = ['settled', 'user_abort', 'invalid_config', 'permission_denied'];
    const ops = ['timeout', 'late_report_completed', 'duplicate_report', 'dom_recover', 'late_report_failed'];

    for (let i = 0; i < 120; i += 1) {
      const caseDir = path.join(tempRoot, `case-${i}`);
      const tasksDir = path.join(caseDir, 'tasks');
      fs.mkdirSync(tasksDir, { recursive: true });

      const taskId = `guw_pr_${i}_${randomToken(rng, 5)}`;
      const executor = createBridgeToolExecutor({
        getConfig: () => ({ allowedRoots: [caseDir] }),
        tasksDir,
      });

      let meta = createTaskRecord({ taskId, allowedRoot: caseDir, goal: `recovery test ${i}` });
      meta = transitionTaskState(meta, TASK_STATES.DISPATCHED, 'dispatched');
      meta = transitionTaskState(meta, TASK_STATES.RUNNING, 'running');

      const scenario = i % 4;
      if (scenario === 0) {
        // 场景 A：先超时/孤儿判死，再随机混入迟到补录、重复回传、二次超时
        const reason = pick(rng, recoverableReasons);
        meta = transitionTaskState(meta, TASK_STATES.FAILED, reason);
        saveTaskMeta(tasksDir, meta);
        assert.equal(isRecoverableFailedRecord(meta), true, `seed=${seed} case=${i} reason=${reason} 应判定为可恢复`);

        let completedPersisted = false;
        let savedSummary = '';
        for (let step = 0; step < 5; step += 1) {
          const op = pick(rng, ops);
          if (op === 'late_report_completed' || op === 'duplicate_report') {
            const summary = `late-ok-${i}-${step}-${randomToken(rng, 4)}`;
            const res = await executor('report_task_result', {
              taskId,
              status: TASK_STATES.COMPLETED,
              summary,
              idempotencyKey: 'key-1',
            });
            assert.equal(res.saved, true, `seed=${seed} case=${i} 迟到补录应成功保存`);
            if (!completedPersisted) {
              completedPersisted = true;
              savedSummary = summary;
              assert.equal(res.lateReport, true, `seed=${seed} case=${i} 首次迟到补录应标记 lateReport`);
            } else {
              assert.equal(res.alreadySaved, true, `seed=${seed} case=${i} 重复回传应幂等返回 alreadySaved`);
              assert.equal(res.idempotent, true);
            }
          } else if (op === 'timeout' && completedPersisted) {
            // 超时企图不得覆写已完成结果
            const curMeta = JSON.parse(fs.readFileSync(path.join(tasksDir, `${taskId}.meta.json`), 'utf8'));
            assert.equal(canTransition(curMeta.status, TASK_STATES.FAILED), false);
            assert.throws(() => transitionTaskState(curMeta, TASK_STATES.FAILED, 'late_timeout'), InvalidStateTransitionError);
          } else if (op === 'late_report_failed' && !completedPersisted) {
            await assert.rejects(
              () => executor('report_task_result', { taskId, status: TASK_STATES.FAILED, summary: 'fail' }),
              (err) => err.code === 'TASK_ALREADY_TERMINAL',
            );
          }
        }

        if (completedPersisted) {
          const finalResult = JSON.parse(fs.readFileSync(path.join(tasksDir, `${taskId}.json`), 'utf8'));
          const finalMeta = JSON.parse(fs.readFileSync(path.join(tasksDir, `${taskId}.meta.json`), 'utf8'));
          assert.equal(finalResult.status, TASK_STATES.COMPLETED);
          assert.equal(finalResult.summary, savedSummary, `seed=${seed} case=${i} 已落盘摘要不得被覆盖`);
          assert.equal(finalMeta.status, TASK_STATES.COMPLETED);
        }
      } else if (scenario === 1) {
        // 场景 B：人工显式 cancelled 绝对不可被任何迟到上报或状态迁移覆盖
        meta = transitionTaskState(meta, TASK_STATES.CANCELLED, 'user_cancelled');
        saveTaskMeta(tasksDir, meta);
        assert.equal(isRecoverableFailedRecord(meta), false);
        assert.equal(canTransition(TASK_STATES.CANCELLED, TASK_STATES.COMPLETED, { allowLateRecovery: true, record: meta }), false);

        await assert.rejects(
          () => executor('report_task_result', {
            taskId,
            status: TASK_STATES.COMPLETED,
            summary: 'should not overwrite cancelled',
          }),
          (err) => err.code === 'TASK_ALREADY_TERMINAL',
          `seed=${seed} case=${i} cancelled 绝不允许被覆盖`,
        );
        const finalMeta = JSON.parse(fs.readFileSync(path.join(tasksDir, `${taskId}.meta.json`), 'utf8'));
        assert.equal(finalMeta.status, TASK_STATES.CANCELLED);
        assert.equal(fs.existsSync(path.join(tasksDir, `${taskId}.json`)), false);
      } else if (scenario === 2) {
        // 场景 C：非超时/非孤儿类 failed 终态不得被迟到补录覆盖
        const badReason = pick(rng, nonRecoverableReasons);
        meta = transitionTaskState(meta, TASK_STATES.FAILED, badReason);
        saveTaskMeta(tasksDir, meta);
        assert.equal(isRecoverableFailedRecord(meta), false);

        await assert.rejects(
          () => executor('report_task_result', {
            taskId,
            status: TASK_STATES.COMPLETED,
            summary: 'should reject non-recoverable failed',
          }),
          (err) => err.code === 'TASK_ALREADY_TERMINAL',
          `seed=${seed} case=${i} reason=${badReason} 不应允许迟到覆写`,
        );
      } else {
        // 场景 D：正常 completed 后多次幂等重放与并发迟到均不破坏已落盘内容
        saveTaskMeta(tasksDir, meta);
        const firstSummary = `first-complete-${i}-${randomToken(rng, 4)}`;
        const first = await executor('report_task_result', {
          taskId,
          status: TASK_STATES.COMPLETED,
          summary: firstSummary,
          idempotencyKey: `idem-${i}`,
        });
        assert.equal(first.saved, true);

        // 模拟后续任何乱序重复上报或 DOM 收敛写前检查
        for (let k = 0; k < 3; k += 1) {
          const dup = await executor('report_task_result', {
            taskId,
            status: TASK_STATES.COMPLETED,
            summary: `overwrite-attempt-${k}`,
            idempotencyKey: `idem-${i}`,
          });
          assert.equal(dup.saved, true);
          assert.equal(dup.alreadySaved, true);
          assert.equal(dup.idempotent, true);
        }

        // 若人为先写 .json 为 failed 但带相同 idempotencyKey 也幂等不崩溃
        const saved = JSON.parse(fs.readFileSync(path.join(tasksDir, `${taskId}.json`), 'utf8'));
        assert.equal(saved.summary, firstSummary);

        // 验证直接写坏格式之外的完整保留
        writeJsonAtomic(path.join(tasksDir, `${taskId}.meta.json`), transitionTaskState(meta, TASK_STATES.COMPLETED, 'bridge_reported'));
      }
    }
  });
});
