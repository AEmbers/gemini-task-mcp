import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  buildEgoHandOffScript,
  buildEgoProbeWaitingScript,
  classifyGeminiTabWaitingState,
  extractPermissionToolName,
  isPermissionPromptButtonText,
  probeGeminiTabWaitingState,
} from '../src/dispatcher/ego-driver.mjs';
import {
  computeEffectiveLimit,
  createCrossProcessScheduler,
  isPermissionWaitReason,
  isRiskTrigger,
} from '../src/bridge/scheduler.mjs';
import { TASK_STATES } from '../src/dispatcher/protocol.mjs';
import { waitForTaskResultFile } from '../src/mcp/server.mjs';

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

function randomToken(rng, len = 6) {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < len; i += 1) {
    out += chars[Math.floor(rng() * chars.length)];
  }
  return out;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('网页端 MCP 权限弹窗/等待输入只读检测与人工接管 (Issue #8)', () => {
  let tempRoot;

  before(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'guw-waiting-'));
  });

  after(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('PBT 1（140 组）：classifyGeminiTabWaitingState 精准识别中英文权限弹窗且严禁正文误判', () => {
    const seed = 20261259;
    const rng = createRng(seed);
    const toolNames = ['Write File', 'run_command', '编辑文件', 'Search Files', 'read_file'];
    const cnAllowButtons = ['始终允许', '允许一次'];
    const enAllowButtons = ['Always allow', 'Allow once'];
    const noiseButtons = ['发送', '停止', 'New chat', '分享', '复制'];
    const noiseLead = ['好的，我来处理。', '已完成分析。', 'Let me check.', '正在思考中...'];

    for (let i = 0; i < 140; i += 1) {
      const toolName = pick(rng, toolNames);
      const isEnglish = i % 2 === 1;
      const quote = pick(rng, ['“”', '""', '「」']);
      const openQuote = quote[0];
      const closeQuote = quote[1];
      const quotedTool = `${openQuote}${toolName}${closeQuote}`;
      const allowButtons = isEnglish ? enAllowButtons : cnAllowButtons;
      const browsers = rng() > 0.4 ? allowButtons : allowButtons.slice(0, 1);
      const buttons = [...browsers, '不允许', ...noiseButtons.slice(0, Math.floor(rng() * 3))];

      const bodyText = isEnglish
        ? `${pick(rng, noiseLead)}\nAllow Gemini to use ${quotedTool} to edit files in this app?\n${pick(rng, ['Always allow', 'Allow once'])}`
        : `${pick(rng, noiseLead)}\n要允许 Gemini 使用${quotedTool}吗？\n选择允许 Gemini 在此应用上执行操作`;
      const result = classifyGeminiTabWaitingState({
        url: 'https://gemini.google.com/app',
        bodyText,
        buttons,
      });

      assert.equal(result.waiting, true, `seed=${seed} case=${i} 权限弹窗应命中等待`);
      assert.equal(result.status, 'needs_human_action', `seed=${seed} case=${i} 状态错误`);
      assert.equal(result.reason, 'MCP_TOOL_PERMISSION_REQUIRED', `seed=${seed} case=${i} reason 错误`);
      assert.equal(result.toolName, toolName, `seed=${seed} case=${i} 工具名提取不一致`);

      // 防误判负样本：正文提到工具名与授权词，但没有任何真实权限确认按钮
      const negativeBody = isEnglish
        ? `I will use ${quotedTool} next. Always allow is just a phrase mentioned in chat.`
        : `我准备使用${quotedTool}，始终允许 只是正文里提到的一句话。`;
      const negative = classifyGeminiTabWaitingState({
        url: 'https://gemini.google.com/app',
        bodyText: negativeBody,
        buttons: noiseButtons,
        hasInput: true,
      });
      assert.equal(negative.waiting, false, `seed=${seed} case=${i} 严禁正文误判为权限弹窗`);
      assert.equal(negative.reason, null, `seed=${seed} case=${i} 负样本 reason 应为 null`);
    }
  });

  it('中文真实弹窗样本、纯等待输入、登录与 CAPTCHA 分类回归', () => {
    assert.equal(isPermissionPromptButtonText('始终允许'), true);
    assert.equal(isPermissionPromptButtonText('允许一次'), true);
    assert.equal(isPermissionPromptButtonText('Always allow'), true);
    assert.equal(isPermissionPromptButtonText('Allow once'), true);
    assert.equal(isPermissionPromptButtonText('不允许'), false);
    assert.equal(isPermissionPromptButtonText('发送'), false);

    const real = classifyGeminiTabWaitingState({
      url: 'https://gemini.google.com/app',
      bodyText: '要允许 Gemini 使用“Write File”吗？\n选择允许 Gemini 在此应用上执行操作',
      buttons: ['始终允许', '允许一次', '不允许'],
      hasInput: true,
    });
    assert.equal(real.reason, 'MCP_TOOL_PERMISSION_REQUIRED');
    assert.equal(real.toolName, 'Write File');
    assert.ok(real.message.includes('始终允许'));

    assert.equal(extractPermissionToolName('要允许 Gemini 使用“Write File”吗？'), 'Write File');
    assert.equal(extractPermissionToolName('Allow Gemini to use "run_command" here?'), 'run_command');

    const inputWaiting = classifyGeminiTabWaitingState({
      bodyText: '请查看上方的工具请求。\n正在等待你输入',
      buttons: ['发送'],
      hasInput: true,
    });
    assert.equal(inputWaiting.waiting, true);
    assert.equal(inputWaiting.reason, 'WEB_WAITING_FOR_USER_INPUT');

    const inputWaitingEn = classifyGeminiTabWaitingState({
      bodyText: 'Waiting for your input',
      buttons: [],
      hasInput: true,
    });
    assert.equal(inputWaitingEn.reason, 'WEB_WAITING_FOR_USER_INPUT');

    const captcha = classifyGeminiTabWaitingState({
      url: 'https://gemini.google.com/sorry/index',
      bodyText: 'Our systems have detected unusual traffic',
      buttons: [],
    });
    assert.equal(captcha.reason, 'CAPTCHA_OR_HUMAN_CHECK');

    const loggedOut = classifyGeminiTabWaitingState({
      url: 'https://accounts.google.com/signin',
      bodyText: 'Sign in to continue',
      buttons: [],
      hasInput: false,
    });
    assert.equal(loggedOut.reason, 'NOT_LOGGED_IN');

    // 无按钮且无等待输入文本 -> 绝不误判
    const plain = classifyGeminiTabWaitingState({
      url: 'https://gemini.google.com/app',
      bodyText: '正在调用 read_file 读取文件，稍后汇报。',
      buttons: ['停止'],
      hasInput: true,
    });
    assert.equal(plain.waiting, false);
  });

  it('PBT 2（110 组）：waitForTaskResultFile 巡检时序不变量（心跳期 0 次、静默命中即提前返回）', async () => {
    const seed = 20261260;
    const rng = createRng(seed);
    const tasksDir = path.join(tempRoot, 'probe-timing', 'tasks');
    fs.mkdirSync(tasksDir, { recursive: true });

    for (let i = 0; i < 110; i += 1) {
      const taskId = `guw_probe_${i}_${randomToken(rng, 5)}`;
      const mode = i % 3;

      if (mode === 0) {
        // 有持续该任务专属心跳 -> 巡检次数恒为 0
        let probeCount = 0;
        try {
          const res = await waitForTaskResultFile(tasksDir, taskId, 70, 6, {
            getLastActivityMs: () => Date.now(),
            activityExtendMs: 0,
            maxTotalTimeoutMs: 200,
            staleProbeDelayMs: 20,
            staleProbeIntervalMs: 10,
            probeWaitingState: async () => {
              probeCount += 1;
              return { waiting: true, reason: 'MCP_TOOL_PERMISSION_REQUIRED' };
            },
          });
          assert.equal(res, null, `seed=${seed} case=${i} 心跳期不应返回人工状态`);
          assert.equal(probeCount, 0, `seed=${seed} case=${i} 持续心跳时巡检次数必须为 0`);
        } finally {
          // 无需清理定时器
        }
      } else if (mode === 1) {
        // 静默达到阈值 -> 首次巡检立即命中并提前结束，不再死等总超时
        let probeCount = 0;
        const startedAt = Date.now();
        const res = await waitForTaskResultFile(tasksDir, taskId, 60_000, 5, {
          getLastActivityMs: () => null,
          activityExtendMs: 0,
          maxTotalTimeoutMs: 60_000,
          staleProbeDelayMs: 20,
          staleProbeIntervalMs: 10,
          probeWaitingState: async () => {
            probeCount += 1;
            return {
              waiting: true,
              reason: 'MCP_TOOL_PERMISSION_REQUIRED',
              toolName: 'Write File',
              message: '请人工授权',
            };
          },
        });
        const elapsed = Date.now() - startedAt;
        assert.ok(res, `seed=${seed} case=${i} 应提前返回人工状态`);
        assert.equal(res.status, TASK_STATES.NEEDS_HUMAN_ACTION, `seed=${seed} case=${i} 状态错误`);
        assert.equal(res.reason, 'MCP_TOOL_PERMISSION_REQUIRED', `seed=${seed} case=${i} reason 错误`);
        assert.equal(res.source, 'tab_waiting_probe', `seed=${seed} case=${i} source 错误`);
        assert.equal(probeCount, 1, `seed=${seed} case=${i} 首次命中应只巡检一次`);
        assert.ok(elapsed < 2_000, `seed=${seed} case=${i} 不得死等 60s 总超时 (${elapsed}ms)`);
      } else {
        // 巡检返回非等待 -> 继续等待直至短超时，期间按间隔复查
        let probeCount = 0;
        const res = await waitForTaskResultFile(tasksDir, taskId, 90, 5, {
          getLastActivityMs: () => null,
          activityExtendMs: 0,
          maxTotalTimeoutMs: 200,
          staleProbeDelayMs: 10,
          staleProbeIntervalMs: 15,
          probeWaitingState: async () => {
            probeCount += 1;
            return { waiting: false, reason: null };
          },
        });
        assert.equal(res, null, `seed=${seed} case=${i} 非等待巡检不应提前返回`);
        assert.ok(probeCount >= 1, `seed=${seed} case=${i} 静默后应至少巡检一次`);
      }
    }
  });

  it('PBT 3（120 组）：权限等待释放槽位但绝不触发风控冷却，CAPTCHA 仍正常冷却', () => {
    const seed = 20261261;
    const rng = createRng(seed);
    const cfg = {
      maxConcurrency: 5,
      maxDynamicConcurrency: 9,
      cooldownDurationMs: 60_000,
      healthWindowMs: 300_000,
      leaseTtlMs: 120_000,
    };
    const permissionReasons = ['MCP_TOOL_PERMISSION_REQUIRED', 'WEB_WAITING_FOR_USER_INPUT'];

    for (let i = 0; i < 120; i += 1) {
      const nowMs = 1_700_000_000_000 + i * 1000;
      const opts = {
        statePath: path.join(tempRoot, 'cooldown', `state-${i}.json`),
        lockPath: path.join(tempRoot, 'cooldown', `state-${i}.lock`),
        getConfig: () => cfg,
        now: () => nowMs,
      };
      const scheduler = createCrossProcessScheduler(opts);
      const taskId = `guw_cool_${i}_${randomToken(rng, 5)}`;
      const acquired = scheduler.tryAcquire({ taskId, ownerPid: process.pid, allowedRoot: tempRoot });
      assert.equal(acquired.acquired, true, `seed=${seed} case=${i} 应成功获取槽位`);

      const reason = pick(rng, permissionReasons);
      assert.equal(isPermissionWaitReason(reason), true, `seed=${seed} case=${i} 权限原因识别失败`);
      assert.equal(isRiskTrigger(TASK_STATES.NEEDS_HUMAN_ACTION, reason), false, `seed=${seed} case=${i} 权限等待不得判为风控`);

      const released = scheduler.release(taskId, { status: TASK_STATES.NEEDS_HUMAN_ACTION, reason });
      assert.equal(released.released, true, `seed=${seed} case=${i} 槽位应被释放`);
      assert.equal(released.riskTriggered, false, `seed=${seed} case=${i} 权限等待不得触发风控`);
      const status = computeEffectiveLimit(released.status, cfg, nowMs);
      assert.equal(status.inCooldown, false, `seed=${seed} case=${i} 权限等待绝不应进入冷却`);
      assert.equal(released.status.activeCount, 0, `seed=${seed} case=${i} 活跃槽位未清空`);

      // 真实 CAPTCHA 仍必须触发冷却
      if (i < 30) {
        const captchaScheduler = createCrossProcessScheduler({
          ...opts,
          statePath: path.join(tempRoot, 'cooldown', `captcha-${i}.json`),
          lockPath: path.join(tempRoot, 'cooldown', `captcha-${i}.lock`),
        });
        const captchaId = `guw_cap_${i}_${randomToken(rng, 5)}`;
        captchaScheduler.tryAcquire({ taskId: captchaId, ownerPid: process.pid, allowedRoot: tempRoot });
        const capReleased = captchaScheduler.release(captchaId, {
          status: TASK_STATES.NEEDS_HUMAN_ACTION,
          reason: 'CAPTCHA_OR_HUMAN_CHECK',
        });
        assert.equal(capReleased.riskTriggered, true, `seed=${seed} case=${i} CAPTCHA 必须触发风控`);
        assert.equal(computeEffectiveLimit(capReleased.status, cfg, nowMs).inCooldown, true, `seed=${seed} case=${i} CAPTCHA 必须进入冷却`);
      }
    }
  });

  it('PBT 4（100 组）：巡检脚本安全红线（不 goto / 不点击授权按钮）且 keep 严格保留活跃并发页签', () => {
    const seed = 20261262;
    const rng = createRng(seed);
    const forbidden = ['page.goto', 'page.reload', 'page.refresh', '.click(', '始终允许', '允许一次', 'Always allow', 'Allow once'];

    for (let i = 0; i < 100; i += 1) {
      const taskId = `guw_safety_${i}_${randomToken(rng, 5)}`;
      const tabTargetId = `TID_${i}_${randomToken(rng, 4)}`;
      const activeTabTargetIds = [];
      const activeCount = Math.floor(rng() * 5);
      for (let a = 0; a < activeCount; a += 1) {
        activeTabTargetIds.push(`TID_ACTIVE_${i}_${a}_${randomToken(rng, 4)}`);
      }

      const script = buildEgoProbeWaitingScript({ taskId, tabTargetId, activeTabTargetIds });
      for (const token of forbidden) {
        assert.equal(script.includes(token), false, `seed=${seed} case=${i} 巡检脚本触发安全红线: ${token}`);
      }
      assert.ok(script.includes('task.finish({ keep: keepLabels })'), `seed=${seed} case=${i} 缺少保留式 finish`);
      assert.ok(script.includes('const keepLabelSet = new Set('), `seed=${seed} case=${i} 缺少 keep 集合累积`);
      assert.ok(script.includes('activeTabTargetIds'), `seed=${seed} case=${i} 缺少活跃页签清单`);
      for (const activeId of activeTabTargetIds) {
        assert.ok(script.includes(JSON.stringify(activeId)), `seed=${seed} case=${i} 活跃页签 ${activeId} 未纳入 kept 集合依据`);
      }

      const handOffScript = buildEgoHandOffScript({ taskId });
      for (const token of ['page.goto', 'page.reload', '.click(', '始终允许', '允许一次', 'Always allow', 'Allow once']) {
        assert.equal(handOffScript.includes(token), false, `seed=${seed} case=${i} 接管脚本触发安全红线: ${token}`);
      }
      assert.ok(handOffScript.includes('await task.handOff()'), `seed=${seed} case=${i} 接管脚本必须调用 handOff`);
      assert.ok(handOffScript.includes('task.finish({ keep: keepLabels })'), `seed=${seed} case=${i} 接管脚本必须保留活跃页签`);
    }
  });

  it('probeGeminiTabWaitingState 在缺少 tabTargetId 时安全跳过，绝不启动浏览器', async () => {
    const result = await probeGeminiTabWaitingState({
      taskId: 'guw_probe_guard',
      tabTargetId: '',
      egoScriptsDir: path.join(tempRoot, 'probe-guard'),
    });
    assert.equal(result.ok, false);
    assert.equal(result.waiting, false);
    assert.equal(result.reason, 'TAB_TARGET_ID_MISSING');
  });
});
