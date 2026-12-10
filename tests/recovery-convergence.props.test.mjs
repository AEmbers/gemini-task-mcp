import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createCrossProcessScheduler } from '../src/bridge/scheduler.mjs';
import {
  buildEgoProbeWaitingScript,
  classifyGeminiTabWaitingState,
  WAITING_STATE_REASONS,
} from '../src/dispatcher/ego-driver.mjs';
import { diffBaselineAndCurrentDirty } from '../src/dispatcher/events.mjs';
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

describe('三轨收敛、主对话区防误判与 Git 基线差分属性测试 (recovery-convergence.props)', () => {
  let tempRoot;

  before(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'guw-conv-props-'));
  });

  after(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('PBT 1（120 组）：侧边栏混淆文本与 hasStopButton 存在时绝不误判或提前收敛', () => {
    const seed = 20261271;
    const rng = createRng(seed);
    const stopButtons = ['停止', '停止回答', '停止生成', 'Stop generating', 'Stop response'];
    const feedbackButtons = ['答得好', '答得不好', 'Good response', 'Bad response', '复制'];

    for (let i = 0; i < 120; i += 1) {
      const taskId = `guw_dom_${i}_${randomToken(rng, 5)}`;
      const script = buildEgoProbeWaitingScript({ taskId, tabTargetId: `TID_${i}` });
      assert.ok(script.includes('await task.adopt(matched.page)'), `seed=${seed} case=${i} 缺少 task.adopt 修复`);
      assert.ok(script.includes('typeof targetPage.evaluate !== "function"'), `seed=${seed} case=${i} 缺少 evaluate 断言`);
      assert.ok(script.includes('nav, aside, [role="navigation"]'), `seed=${seed} case=${i} 缺少导航栏排除`);

      // 1. 即使 sidebarText 充斥历史任务权限/报错关键词，只要 mainText 正常且存在 stopButton，绝不误判
      const stopBtn = pick(rng, stopButtons);
      const fbBtn = pick(rng, feedbackButtons);
      const classifiedGenerating = classifyGeminiTabWaitingState({
        url: 'https://gemini.google.com/app',
        sidebarText: '要允许 Gemini 使用“Write File”吗？ 始终允许 502 Bad Gateway DEADLINE_EXCEEDED',
        mainText: `正在处理任务 ${taskId}，请稍候...`,
        lastResponseText: '正在运行测试并分析代码...',
        buttons: [stopBtn, fbBtn, '复制代码'],
        hasInput: true,
      });
      assert.equal(classifiedGenerating.waiting, false, `seed=${seed} case=${i} sidebarText 不应触发等待`);
      assert.equal(classifiedGenerating.responseFinished, false, `seed=${seed} case=${i} 有停止按钮时绝不判完`);
      assert.equal(classifiedGenerating.webConnectionFailed, false, `seed=${seed} case=${i} 有停止按钮时绝不判连接失败`);
      assert.equal(classifiedGenerating.responseState, 'GENERATING');

      // 2. 无停止按钮 + 仅行内「复制代码」按钮 + 无反馈按钮，绝不提前判完
      const inlineCopyOnly = classifyGeminiTabWaitingState({
        url: 'https://gemini.google.com/app',
        mainText: '```js\nconsole.log(1)\n```',
        buttons: ['复制代码', 'Copy code'],
        hasInput: true,
      });
      assert.equal(inlineCopyOnly.responseFinished, false, `seed=${seed} case=${i} 仅代码块复制按钮不应提前判完`);

      // 3. 无停止按钮 + 有反馈按钮 + 无报错横幅 -> RESPONSE_FINISHED
      const finished = classifyGeminiTabWaitingState({
        url: 'https://gemini.google.com/app',
        mainText: `已完成调研 ${randomToken(rng, 10)}`,
        lastResponseText: `最终结论 ${randomToken(rng, 10)}`,
        buttons: [fbBtn],
        hasInput: true,
      });
      assert.equal(finished.responseFinished, true, `seed=${seed} case=${i} 应识别为 RESPONSE_FINISHED`);
      assert.equal(finished.responseState, WAITING_STATE_REASONS.RESPONSE_FINISHED);
    }
  });

  it('PBT 2（120 组）：基线脏文件 B 与当前脏文件 C 增量差分不变量（未二次修改的基线脏文件绝不归因于当前任务）', () => {
    const seed = 20261272;
    const rng = createRng(seed);

    for (let i = 0; i < 120; i += 1) {
      const baseCount = 1 + Math.floor(rng() * 5);
      const taskCount = Math.floor(rng() * 5);

      const dirtyFilesAtStart = [];
      const dirtySignatures = {};
      const currentEntries = [];
      const expectedModified = new Set();
      const expectedNew = new Set();

      for (let b = 0; b < baseCount; b += 1) {
        const p = `dirty_base_${b}_${randomToken(rng, 3)}.mjs`;
        const sig = ` M:${randomToken(rng, 8)}`;
        dirtyFilesAtStart.push(p);
        dirtySignatures[p] = sig;

        // 50% 保持原样，50% 在任务期又被修改
        if (rng() > 0.5) {
          currentEntries.push({ path: p, status: ' M', signature: sig });
        } else {
          currentEntries.push({ path: p, status: ' M', signature: `${sig}_changed` });
          expectedModified.add(p);
        }
      }

      for (let t = 0; t < taskCount; t += 1) {
        const isNew = rng() > 0.5;
        const p = `task_file_${t}_${randomToken(rng, 3)}.mjs`;
        currentEntries.push({
          path: p,
          status: isNew ? '??' : ' M',
          signature: `sig_${randomToken(rng, 8)}`,
        });
        expectedModified.add(p);
        if (isNew) expectedNew.add(p);
      }

      const diff = diffBaselineAndCurrentDirty({ dirtyFilesAtStart, dirtySignatures }, currentEntries);
      assert.deepEqual(
        new Set(diff.modifiedFiles),
        expectedModified,
        `seed=${seed} case=${i} 增量 modifiedFiles 与预期不符: actual=${JSON.stringify(diff.modifiedFiles)} expected=${JSON.stringify([...expectedModified])}`,
      );
      assert.deepEqual(
        new Set(diff.newFiles),
        expectedNew,
        `seed=${seed} case=${i} 增量 newFiles 与预期不符`,
      );
      assert.deepEqual(new Set(diff.baselineDirtyFiles), new Set(dirtyFilesAtStart));
    }
  });

  it('PBT 3（100 组）：正文双次哈希稳定 + 宽限期才触发 dom_plus_git 且必带 verifiedByTool=false，连接报错提前速败', async () => {
    const seed = 20261273;
    const rng = createRng(seed);

    for (let i = 0; i < 100; i += 1) {
      const caseDir = path.join(tempRoot, `conv-wd-${i}`);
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

      let nowMs = Date.now() + i * 100_000;
      const scheduler = createCrossProcessScheduler({
        statePath: path.join(localDir, 'scheduler-state.json'),
        lockPath: path.join(localDir, 'scheduler.lock'),
        tasksDir,
        now: () => nowMs,
      });

      const taskId = `guw_t2_${i}_${randomToken(rng, 4)}`;
      let meta = createTaskRecord({
        taskId,
        allowedRoot: caseDir,
        mode: 'read_write',
        goal: `convergence ${i}`,
        baselineGit: { gitHead: 'abc123', dirtyFilesAtStart: ['preexisting.txt'], dirtySignatures: {} },
      });
      meta = transitionTaskState(meta, TASK_STATES.DISPATCHED, 'dispatched');
      meta = transitionTaskState(meta, TASK_STATES.RUNNING, 'running');
      meta.tabTargetId = `TAB_${i}`;
      meta.createdAt = new Date(nowMs).toISOString();
      meta.updatedAt = new Date(nowMs).toISOString();
      saveTaskMeta(tasksDir, meta);
      scheduler.tryAcquire({ taskId, ownerPid: process.pid, allowedRoot: caseDir, mode: 'read_write' });

      const isConnError = i % 3 === 0;
      let sampleStep = 0;
      const stableAnswer = `完整结论 ${taskId} 改动已验证 ${randomToken(rng, 8)}`;

      const wd = createWatchdogService({
        projectRoot: caseDir,
        paths,
        getConfig: () => ({ host: '127.0.0.1', port: 37820, token: 'test_token_1234567890' }),
        scheduler,
        now: () => nowMs,
        staleProbeDelayMs: 1000,
        staleProbeIntervalMs: 500,
        domConvergenceGraceMs: 15_000,
        collectGitDiffFn: () => isConnError
          ? { modifiedFiles: [], newFiles: [], baselineDirtyFiles: ['preexisting.txt'], allDirtyFiles: ['preexisting.txt'], gitDiffStat: '' }
          : { modifiedFiles: ['src/new.mjs'], newFiles: ['src/new.mjs'], baselineDirtyFiles: ['preexisting.txt'], allDirtyFiles: ['preexisting.txt', 'src/new.mjs'], gitDiffStat: '1 file changed' },
        probeTabFn: async () => {
          sampleStep += 1;
          if (isConnError) {
            return {
              ok: true,
              waiting: false,
              responseState: WAITING_STATE_REASONS.WEB_CONNECTION_FAILED,
              message: '502 Bad Gateway',
              snapshot: {
                url: 'https://gemini.google.com/app',
                lastResponseText: '任务执行因本地服务连接错误失败 502 Bad Gateway',
                buttons: ['答得好', '复制'],
                webErrorBanner: '502 Bad Gateway',
              },
            };
          }
          // 第一次采样正文还在轻微变化（或刚首次命中），第二次之后才稳定
          const text = sampleStep === 1 ? `${stableAnswer} v1` : stableAnswer;
          return {
            ok: true,
            waiting: false,
            responseState: WAITING_STATE_REASONS.RESPONSE_FINISHED,
            snapshot: {
              url: 'https://gemini.google.com/app',
              lastResponseText: text,
              mainText: text,
              buttons: ['答得好', '答得不好'],
            },
          };
        },
      });

      // 推进静默时间触发首次巡检
      nowMs += 2000;
      await wd.tickTasks();

      if (isConnError) {
        const result = JSON.parse(fs.readFileSync(path.join(tasksDir, `${taskId}.json`), 'utf8'));
        const finalMeta = JSON.parse(fs.readFileSync(path.join(tasksDir, `${taskId}.meta.json`), 'utf8'));
        assert.equal(finalMeta.status, TASK_STATES.FAILED, `seed=${seed} case=${i} 连接失败应立即提前速败`);
        assert.equal(finalMeta.lastReason, 'WEB_BRIDGE_CONNECTION_ERROR');
        assert.equal(result.status, TASK_STATES.FAILED);
        assert.equal(scheduler.getStatus().activeCount, 0, `seed=${seed} case=${i} 连接速败后应释放槽位`);
      } else {
        // 首次采样或未满 15s 宽限期时绝不能提前收敛
        assert.equal(fs.existsSync(path.join(tasksDir, `${taskId}.json`)), false, `seed=${seed} case=${i} 首次采样不应提前收敛`);

        // 7s 后再次采样（v1 -> stableAnswer，哈希发生变化，重置宽限起点）
        nowMs += 7000;
        await wd.tickTasks();
        assert.equal(fs.existsSync(path.join(tasksDir, `${taskId}.json`)), false, `seed=${seed} case=${i} 文本变化后不应提前收敛`);

        // 再等 8s（距 stableAnswer 仅 8s < 15s），仍不能收敛
        nowMs += 8000;
        await wd.tickTasks();
        assert.equal(fs.existsSync(path.join(tasksDir, `${taskId}.json`)), false, `seed=${seed} case=${i} 宽限未满 15s 不应提前收敛`);

        // 再等 8s（距 stableAnswer 16s >= 15s 且哈希连续一致），触发轨 2 收敛
        nowMs += 8000;
        await wd.tickTasks();
        assert.equal(fs.existsSync(path.join(tasksDir, `${taskId}.json`)), true, `seed=${seed} case=${i} 双次哈希稳定+宽限届满应触发轨 2`);

        const result = JSON.parse(fs.readFileSync(path.join(tasksDir, `${taskId}.json`), 'utf8'));
        const finalMeta = JSON.parse(fs.readFileSync(path.join(tasksDir, `${taskId}.meta.json`), 'utf8'));
        assert.equal(result.status, TASK_STATES.COMPLETED);
        assert.equal(result.recoverySource, 'dom_plus_git');
        assert.equal(result.verifiedByTool, false, `seed=${seed} case=${i} 轨 2 结果必须标注 verifiedByTool=false`);
        assert.equal(result.verificationRequired, true);
        assert.deepEqual(result.modifiedFiles, ['src/new.mjs']);
        assert.equal(finalMeta.status, TASK_STATES.COMPLETED);
        assert.equal(scheduler.getStatus().activeCount, 0, `seed=${seed} case=${i} 轨 2 收敛后应释放槽位`);
      }
      wd.destroy();
    }
  });
});
