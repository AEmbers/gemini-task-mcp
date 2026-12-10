import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { withFileLock } from '../bridge/lock.mjs';

const execFileAsync = promisify(execFile);

/** 默认 Ego Lite 可执行文件路径（按当前用户目录自动解析） */
export const DEFAULT_EGO_BIN = path.join(
  os.homedir(),
  '.local',
  'share',
  'ego',
  'active_version_dir',
  process.platform === 'win32' ? 'ego-browser.exe' : 'ego-browser',
);
/** Gemini 网页端入口 */
export const GEMINI_WEB_URL = 'https://gemini.google.com/app';
/** 默认基础并发上限（支持多会话多工作区真并发，健康期可动态扩至 9） */
export const MAX_DISPATCH_CONCURRENCY = 5;
/** 全局并发硬上限 */
export const HARD_MAX_DISPATCH_CONCURRENCY = 9;
/** 单一常驻复用的 Ego TaskSpace 名称 */
export const FIXED_EGO_SPACE_NAME = 'Gemini Task';
/** 历史遗留按 taskId 命名的孤儿 Ego TaskSpace 前缀 */
export const LEGACY_EGO_SPACE_PREFIX = 'gemini-ultra-worker-guw_';

/** 需人工介入的网页端等待原因（纯用户授权待点，非 Google 风控） */
export const WAITING_STATE_REASONS = Object.freeze({
  MCP_TOOL_PERMISSION_REQUIRED: 'MCP_TOOL_PERMISSION_REQUIRED',
  WEB_WAITING_FOR_USER_INPUT: 'WEB_WAITING_FOR_USER_INPUT',
  NOT_LOGGED_IN: 'NOT_LOGGED_IN',
  CAPTCHA_OR_HUMAN_CHECK: 'CAPTCHA_OR_HUMAN_CHECK',
  RESPONSE_FINISHED: 'RESPONSE_FINISHED',
  WEB_CONNECTION_FAILED: 'WEB_CONNECTION_FAILED',
});

/** 已知网页端本地服务连接失败 / 超时中断横幅特征 */
export const WEB_ERROR_BANNER_RE = /(?:本地服务连接错误|任务执行因本地服务连接错误失败|502\s+Bad\s+Gateway|DEADLINE_EXCEEDED|诊断环境初始化因服务连接故障而失败|503\s+Service\s+Unavailable)/i;

/**
 * 计算文本的 SHA-256 摘要，用于轨 2 连续两次采样稳定性校验。
 * @param {string} text
 * @returns {string}
 */
export function computeResponseHash(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

/**
 * 判断可见按钮文本是否为「停止生成」动作按钮。
 * @param {string} text
 * @returns {boolean}
 */
export function isStopButtonText(text) {
  const raw = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
  if (!raw) return false;
  return /^(?:停止回答|停止生成|停止|stop\s+generating|stop\s+response|stop)(?=$|[\s.,!?:;()（）\[\]【】])/i.test(raw);
}

/**
 * 判断可见按钮文本是否为回复结束后的反馈/操作按钮（排除行内代码块复制按钮 `复制代码` / `Copy code`）。
 * @param {string} text
 * @returns {boolean}
 */
export function isFeedbackButtonText(text) {
  const raw = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
  if (!raw) return false;
  if (/^(?:复制代码|copy\s+code)(?=$|[\s.,!?:;()（）\[\]【】])/i.test(raw)) return false;
  return /^(?:答得好|答得不好|复制|good\s+response|bad\s+response|copy(?:\s+response)?)(?=$|[\s.,!?:;()（）\[\]【】])/i.test(raw);
}

/** 命中权限/输入等待时给用户的清晰中文指引 */
export const HUMAN_ACTION_GUIDANCE = '请在 Ego 浏览器点击「始终允许」或前往「查看权限」为 Gemini Task 开启该工具权限，然后等待任务继续。';

/**
 * 判断某个可见按钮文本是否属于 MCP 工具权限确认动作按钮（仅识别放行动作，绝不据此自动点击）。
 * @param {string} text
 * @returns {boolean}
 */
export function isPermissionPromptButtonText(text) {
  const raw = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
  if (!raw) return false;
  if (raw.startsWith('始终允许') || raw.startsWith('允许一次')) return true;
  return /^(always allow|allow once)\b/i.test(raw);
}

/**
 * 从权限弹窗正文中提取被请求授权的工具名（如 `Write File`）。
 * @param {string} bodyText
 * @returns {string | null}
 */
export function extractPermissionToolName(bodyText) {
  const text = typeof bodyText === 'string' ? bodyText : '';
  if (!text) return null;

  const quotedPatterns = [
    /要允许\s*Gemini\s*使用\s*[“"「『']([^”"」』'\n]{1,80})[”"」』']/i,
    /允许\s*Gemini\s*使用\s*[“"「『']([^”"」』'\n]{1,80})[”"」』']/i,
    /Allow\s+Gemini\s+to\s+use\s*[“"「『']([^”"」』'\n]{1,80})[”"」』']/i,
    /(?:wants|would like|is requesting)\s+to\s+use\s*[“"「『']([^”"」』'\n]{1,80})[”"」』']/i,
    /Gemini\s*(?:想要|将|会|需要)?\s*使用\s*[“"「『']([^”"」』'\n]{1,80})[”"」』']/i,
  ];
  for (const pattern of quotedPatterns) {
    const match = text.match(pattern);
    if (match && match[1] && match[1].trim()) {
      return match[1].trim().slice(0, 80);
    }
  }

  const unquotedPatterns = [
    /要允许\s*Gemini\s*使用\s*(.+?)\s*吗/,
    /Allow\s+Gemini\s+to\s+use\s+(.+?)\s*[\?\n]/i,
  ];
  for (const pattern of unquotedPatterns) {
    const match = text.match(pattern);
    if (match && match[1] && match[1].trim()) {
      return match[1].trim().replace(/^[“"「『']|[”"」』']$/g, '').trim().slice(0, 80);
    }
  }
  return null;
}

/**
 * 纯函数：对网页端页签快照做**只读**等待状态分类。
 *
 * 严格防误判：MCP 权限确认必须同时存在真实可见的权限动作按钮（`始终允许` / `允许一次` /
 * `Always allow` / `Allow once`），仅正文提到工具名（如模型回复里的 `"Write File"`）绝不判为等待。
 *
 * @param {{
 *   url?: string,
 *   title?: string,
 *   bodyText?: string,
 *   bodySample?: string,
 *   mainText?: string,
 *   lastResponseText?: string,
 *   dialogText?: string,
 *   webErrorBanner?: string | boolean,
 *   buttons?: string[],
 *   hasInput?: boolean,
 *   hasRecaptchaFrame?: boolean,
 *   hasSignInCta?: boolean,
 *   hasStopButton?: boolean,
 *   hasFeedbackButtons?: boolean,
 *   hasPermissionButtons?: boolean,
 * }} [snapshot]
 * @returns {{
 *   waiting: boolean,
 *   status: 'running' | 'needs_human_action' | 'response_finished' | 'failed',
 *   reason: string | null,
 *   responseState: string,
 *   responseFinished: boolean,
 *   webConnectionFailed: boolean,
 *   hasStopButton: boolean,
 *   hasFeedbackButtons: boolean,
 *   hasPermissionButtons: boolean,
 *   toolName: string | null,
 *   message: string,
 *   url: string,
 * }}
 */
export function classifyGeminiTabWaitingState(snapshot = {}) {
  const snap = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const url = typeof snap.url === 'string' ? snap.url : '';
  const lowerUrl = url.toLowerCase();
  const dialogText = typeof snap.dialogText === 'string' ? snap.dialogText : '';
  const mainText = typeof snap.mainText === 'string'
    ? snap.mainText
    : (typeof snap.bodyText === 'string'
      ? snap.bodyText
      : (typeof snap.bodySample === 'string' ? snap.bodySample : ''));
  const lastResponseText = typeof snap.lastResponseText === 'string' && snap.lastResponseText
    ? snap.lastResponseText
    : mainText;
  const effectiveBodyText = dialogText && mainText
    ? `${dialogText}\n${mainText}`
    : (dialogText || mainText);

  const buttons = Array.isArray(snap.buttons)
    ? snap.buttons.filter((item) => typeof item === 'string')
    : [];
  const hasPermissionButtons = Boolean(snap.hasPermissionButtons) || buttons.some(isPermissionPromptButtonText);
  const hasStopButton = Boolean(snap.hasStopButton) || buttons.some(isStopButtonText);
  const hasFeedbackButtons = Boolean(snap.hasFeedbackButtons) || buttons.some(isFeedbackButtonText);

  const baseFlags = {
    responseFinished: false,
    webConnectionFailed: false,
    hasStopButton,
    hasFeedbackButtons,
    hasPermissionButtons,
  };

  const hasRecaptchaFrame = Boolean(snap.hasRecaptchaFrame);
  const captchaText = /verify you are human|unusual traffic|i'm not a robot|人机验证|安全验证|验证码/i.test(effectiveBodyText);
  if (hasRecaptchaFrame || lowerUrl.includes('/sorry/') || captchaText) {
    return {
      waiting: true,
      status: 'needs_human_action',
      reason: WAITING_STATE_REASONS.CAPTCHA_OR_HUMAN_CHECK,
      responseState: WAITING_STATE_REASONS.CAPTCHA_OR_HUMAN_CHECK,
      ...baseFlags,
      toolName: null,
      message: '检测到人机验证或验证码挑战，已停止自动操作，请用户在 Ego 浏览器中亲自完成。',
      url,
    };
  }

  const hasSignInCta = Boolean(snap.hasSignInCta);
  const signedOut = lowerUrl.includes('accounts.google.com')
    || lowerUrl.includes('/signin')
    || (snap.hasInput === false && (hasSignInCta || /\bsign in\b|登录/.test(effectiveBodyText)));
  if (signedOut) {
    return {
      waiting: true,
      status: 'needs_human_action',
      reason: WAITING_STATE_REASONS.NOT_LOGGED_IN,
      responseState: WAITING_STATE_REASONS.NOT_LOGGED_IN,
      ...baseFlags,
      toolName: null,
      message: '检测到 Gemini 网页端未登录或需要重新验证账号，请在 Ego 浏览器中登录后重试。',
      url,
    };
  }

  if (hasPermissionButtons) {
    const toolName = extractPermissionToolName(effectiveBodyText);
    return {
      waiting: true,
      status: 'needs_human_action',
      reason: WAITING_STATE_REASONS.MCP_TOOL_PERMISSION_REQUIRED,
      responseState: WAITING_STATE_REASONS.MCP_TOOL_PERMISSION_REQUIRED,
      ...baseFlags,
      toolName,
      message: HUMAN_ACTION_GUIDANCE,
      url,
    };
  }

  if (/正在等待你输入|等待你输入|waiting for your input/i.test(effectiveBodyText)) {
    return {
      waiting: true,
      status: 'needs_human_action',
      reason: WAITING_STATE_REASONS.WEB_WAITING_FOR_USER_INPUT,
      responseState: WAITING_STATE_REASONS.WEB_WAITING_FOR_USER_INPUT,
      ...baseFlags,
      toolName: null,
      message: 'Gemini 网页端正在等待你输入，请在 Ego 浏览器中查看并回复后继续。',
      url,
    };
  }

  if (hasStopButton) {
    return {
      waiting: false,
      status: 'running',
      reason: null,
      responseState: 'GENERATING',
      ...baseFlags,
      toolName: null,
      message: '',
      url,
    };
  }

  const bannerStr = typeof snap.webErrorBanner === 'string' ? snap.webErrorBanner.trim() : '';
  const hasExplicitBanner = Boolean(bannerStr) || snap.webErrorBanner === true;
  const webErrorInResponse = WEB_ERROR_BANNER_RE.test(lastResponseText);

  if (!hasStopButton && !hasPermissionButtons && (hasFeedbackButtons || hasExplicitBanner)) {
    if (hasExplicitBanner || webErrorInResponse) {
      return {
        waiting: false,
        status: 'failed',
        reason: WAITING_STATE_REASONS.WEB_CONNECTION_FAILED,
        responseState: WAITING_STATE_REASONS.WEB_CONNECTION_FAILED,
        ...baseFlags,
        responseFinished: true,
        webConnectionFailed: true,
        toolName: null,
        message: bannerStr || '检测到 Gemini 网页端遭遇本地服务连接故障或请求超时并停止生成。',
        url,
      };
    }

    return {
      waiting: false,
      status: 'response_finished',
      reason: WAITING_STATE_REASONS.RESPONSE_FINISHED,
      responseState: WAITING_STATE_REASONS.RESPONSE_FINISHED,
      ...baseFlags,
      responseFinished: true,
      webConnectionFailed: false,
      toolName: null,
      message: '检测到网页端已完成回答生成（未检测到停止按钮且出现反馈操作栏）。',
      url,
    };
  }

  return {
    waiting: false,
    status: 'running',
    reason: null,
    responseState: 'UNKNOWN',
    ...baseFlags,
    toolName: null,
    message: '',
    url,
  };
}

/** 并发锁冲突异常 */
export class ConcurrencyLimitError extends Error {
  /**
   * @param {string | null} activeTaskId
   */
  constructor(activeTaskId) {
    super(`并发上限为 ${MAX_DISPATCH_CONCURRENCY}，当前存在活跃任务 (${activeTaskId})，请等待其完成或检查状态后再派单`);
    this.name = 'ConcurrencyLimitError';
    this.code = 'CONCURRENCY_LIMIT_REACHED';
    this.activeTaskId = activeTaskId;
  }
}

/**
 * 并发上限锁管理器（默认 `MAX_DISPATCH_CONCURRENCY = 5`）。
 */
export class ConcurrencyGuard {
  /**
   * @param {number} [maxConcurrency=MAX_DISPATCH_CONCURRENCY]
   */
  constructor(maxConcurrency = MAX_DISPATCH_CONCURRENCY) {
    const parsed = Number(maxConcurrency);
    this.maxConcurrency = Number.isFinite(parsed) ? Math.max(1, Math.floor(parsed)) : 1;
    /** @type {Set<string>} */
    this.activeTasks = new Set();
  }

  /**
   * 尝试占用一个并发槽位；超限则抛出 `ConcurrencyLimitError`。
   * @param {string} taskId
   */
  acquire(taskId) {
    if (typeof taskId !== 'string' || !taskId.trim()) {
      throw new TypeError('taskId 必须为非空字符串');
    }
    if (this.activeTasks.has(taskId)) {
      throw new ConcurrencyLimitError(taskId);
    }
    if (this.activeTasks.size >= this.maxConcurrency) {
      const [first] = this.activeTasks;
      throw new ConcurrencyLimitError(first || null);
    }
    this.activeTasks.add(taskId);
  }

  /**
   * 释放指定 taskId 占用的并发槽位。
   * @param {string} taskId
   */
  release(taskId) {
    this.activeTasks.delete(taskId);
  }

  /** 当前是否已达并发上限 */
  isLocked() {
    return this.activeTasks.size >= this.maxConcurrency;
  }

  /** 返回当前活跃任务 ID 列表 */
  listActive() {
    return Array.from(this.activeTasks);
  }
}

/**
 * 解析并检查本机 `ego-browser.exe` 状态。
 * @param {string} [customBin]
 * @returns {{ installed: boolean, binPath: string }}
 */
export function detectEgoBrowser(customBin) {
  const binPath = customBin || process.env.GEMINI_ULTRA_EGO_BIN || DEFAULT_EGO_BIN;
  return {
    installed: fs.existsSync(binPath),
    binPath,
  };
}

/**
 * 纯函数：在固定 `"Gemini Task"` Space 内为当前派单规划独立页签分配与 `finish({ keep })` 保留集合。
 * 硬不变量：
 * 1. 任何在 `activeTabTargetIds` 中的其他活跃任务页签绝不会被选中覆写、跳转或关闭；
 * 2. 任何非 agent 创建的页签（`openedBy !== 'agent'`）绝不会被劫持或关闭；
 * 3. `keepTargetIds` 必包含全部活跃任务页签 + 当前任务目标页签；
 * 4. 仅在空闲 agent 页签超出 `maxIdleTabs` 时将其列入 `closeTargetIds` 防内存膨胀。
 *
 * @param {{
 *   tabs?: Array<{ targetId?: string, label?: string, url?: string, openedBy?: string }>,
 *   activeTabTargetIds?: string[],
 *   maxIdleTabs?: number,
 * }} [params]
 */
export function planEgoTabAllocation(params = {}) {
  const tabs = Array.isArray(params.tabs) ? params.tabs : [];
  const activeSet = new Set(
    (Array.isArray(params.activeTabTargetIds) ? params.activeTabTargetIds : [])
      .filter((id) => typeof id === 'string' && id.trim().length > 0)
      .map((id) => id.trim()),
  );
  const maxIdleTabs = Number.isFinite(params.maxIdleTabs) && params.maxIdleTabs >= 0
    ? Math.floor(params.maxIdleTabs)
    : 2;

  const activeTabs = [];
  const idleAgentTabs = [];

  for (const t of tabs) {
    if (!t || typeof t.targetId !== 'string' || !t.targetId.trim()) continue;
    const targetId = t.targetId.trim();
    if (activeSet.has(targetId)) {
      activeTabs.push(t);
    } else if (t.openedBy === 'agent') {
      idleAgentTabs.push(t);
    }
  }

  // 优先复用空白页签，其次复用空闲 Gemini 历史页签；若无空闲 agent 页签则新建页签
  const blankIdle = idleAgentTabs.find((t) => !t.url || t.url === 'about:blank');
  const reusableTab = blankIdle || idleAgentTabs[0] || null;
  const reuseTargetId = reusableTab ? reusableTab.targetId : null;
  const needNewPage = !reuseTargetId;

  const remainingIdle = idleAgentTabs.filter((t) => t.targetId !== reuseTargetId);
  const keptIdleTabs = remainingIdle.slice(0, maxIdleTabs);
  const excessIdleTabs = remainingIdle.slice(maxIdleTabs);

  const keepTargetIds = Array.from(new Set([
    ...activeTabs.map((t) => t.targetId),
    ...(reuseTargetId ? [reuseTargetId] : []),
    ...keptIdleTabs.map((t) => t.targetId),
  ]));

  return {
    needNewPage,
    reuseTargetId,
    activeTargetIds: activeTabs.map((t) => t.targetId),
    keptIdleTargetIds: keptIdleTabs.map((t) => t.targetId),
    closeTargetIds: excessIdleTabs.map((t) => t.targetId),
    keepTargetIds,
  };
}

/**
 * 生成在 `ego-browser nodejs` 中执行的 ESM 脚本源码。
 * 注意：严格复用用户已有登录态（不指定新 profile），遇到登录页或验证码/人机验证立即调用 `task.handOff()` 并停止，绝不绕过验证码。
 * 多并发安全：基于 `activeTabTargetIds` 绝不触碰或关闭其他正在运行的活跃任务页签，仅复用空闲页签或调用 `newPage()` 新开独立标签页。
 * @param {{
 *   taskId: string,
 *   prompt: string,
 *   targetUrl?: string,
 *   resultFilePath?: string,
 *   spaceName?: string,
 *   activeTabTargetIds?: string[],
 *   maxIdleTabs?: number,
 * }} options
 * @returns {string}
 */
export function buildEgoDispatchScript(options) {
  const payloadJson = JSON.stringify({
    taskId: options.taskId,
    prompt: options.prompt,
    targetUrl: options.targetUrl || GEMINI_WEB_URL,
    resultFilePath: typeof options.resultFilePath === 'string' ? options.resultFilePath : '',
    spaceName: typeof options.spaceName === 'string' && options.spaceName.trim()
      ? options.spaceName.trim()
      : FIXED_EGO_SPACE_NAME,
    legacySpacePrefix: LEGACY_EGO_SPACE_PREFIX,
    activeTabTargetIds: Array.isArray(options.activeTabTargetIds)
      ? options.activeTabTargetIds.filter((id) => typeof id === 'string' && id.trim())
      : [],
    maxIdleTabs: Number.isFinite(options.maxIdleTabs) && options.maxIdleTabs >= 0
      ? Math.floor(options.maxIdleTabs)
      : 2,
  });

  return `// Auto-generated by gemini-ultra-worker for task ${options.taskId}
import fs from "node:fs";
const PAYLOAD = ${payloadJson};
const MARKER = "__GEMINI_ULTRA_EGO_RESULT__:";

function emit(obj) {
  const serialized = JSON.stringify(obj);
  if (PAYLOAD.resultFilePath) {
    try {
      fs.writeFileSync(PAYLOAD.resultFilePath, serialized, "utf8");
    } catch {
      // 忽略结果文件写入异常，继续通过标准输出兜底
    }
  }
  console.log(MARKER + serialized);
}

async function acquireSpaceByEntry(entry) {
  if (entry.ownership === "user") {
    return await claimTaskSpace(entry.id);
  }
  if (entry.ownership === "agentDelegatedToUser") {
    return await takeOverTaskSpace(entry.id);
  }
  return await taskSpace(entry.id);
}

function planTabs(tabs, activeTabTargetIds, maxIdleTabs) {
  const activeSet = new Set((activeTabTargetIds || []).filter(Boolean));
  const activeTabs = [];
  const idleAgentTabs = [];
  for (const t of tabs || []) {
    if (!t || !t.targetId) continue;
    if (activeSet.has(t.targetId)) {
      activeTabs.push(t);
    } else if (t.openedBy === "agent") {
      idleAgentTabs.push(t);
    }
  }
  const blankIdle = idleAgentTabs.find((t) => !t.url || t.url === "about:blank");
  const reusableTab = blankIdle || idleAgentTabs[0] || null;
  const reuseTargetId = reusableTab ? reusableTab.targetId : null;
  const remainingIdle = idleAgentTabs.filter((t) => t.targetId !== reuseTargetId);
  const keptIdleTabs = remainingIdle.slice(0, maxIdleTabs);
  const excessIdleTabs = remainingIdle.slice(maxIdleTabs);
  return {
    needNewPage: !reuseTargetId,
    reuseTargetId,
    activeTabs,
    keptIdleTabs,
    excessIdleTabs,
  };
}

try {
const spaces = await listTaskSpaces();
const legacyCleaned = [];
for (const s of spaces) {
  if (
    s &&
    typeof s.name === "string" &&
    s.name !== PAYLOAD.spaceName &&
    (s.name === "gemini-ultra-worker" || s.name.startsWith(PAYLOAD.legacySpacePrefix))
  ) {
    try {
      const oldTask = await acquireSpaceByEntry(s);
      await oldTask.finish({ keep: [] });
      legacyCleaned.push(s.name);
    } catch {
      // 忽略单个历史空间清理异常，避免阻塞本次派单
    }
  }
}

const targetEntry = spaces.find((s) => s && s.name === PAYLOAD.spaceName);
const task = targetEntry ? await acquireSpaceByEntry(targetEntry) : await taskSpace(PAYLOAD.spaceName);
const allTabs = await task.tabs();
const managedPages = await task.pages();
const allocation = planTabs(allTabs, PAYLOAD.activeTabTargetIds, PAYLOAD.maxIdleTabs);

async function ensureManagedLabel(tabItem) {
  if (!tabItem) return null;
  if (tabItem.label) return tabItem.label;
  const existing = managedPages.find((p) => p && p.targetId === tabItem.targetId);
  if (existing && existing.label) return existing.label;
  const adopted = await task.adopt(tabItem.page);
  return adopted.label;
}

const keepLabelsSet = new Set();
for (const activeTab of allocation.activeTabs) {
  try {
    const lbl = await ensureManagedLabel(activeTab);
    if (lbl) keepLabelsSet.add(lbl);
  } catch {
    // 忽略单个活跃页签 adopt 异常（未 adopt 的旧页签不会被 finish 关闭）
  }
}
for (const idleTab of allocation.keptIdleTabs) {
  try {
    const lbl = await ensureManagedLabel(idleTab);
    if (lbl) keepLabelsSet.add(lbl);
  } catch {
    // 忽略空闲页签 adopt 异常
  }
}
for (const excessTab of allocation.excessIdleTabs) {
  try {
    // 仅 adopt 多余空闲页签但不加入 keepLabelsSet，finish 时会自动安全关闭释放内存
    await ensureManagedLabel(excessTab);
  } catch {
    // 忽略多余页签清理异常
  }
}

let page = null;
if (!allocation.needNewPage && allocation.reuseTargetId) {
  const managedMatch = managedPages.find((p) => p && p.targetId === allocation.reuseTargetId);
  if (managedMatch) {
    page = managedMatch;
  } else {
    const tabMatch = allTabs.find((t) => t && t.targetId === allocation.reuseTargetId);
    if (tabMatch) {
      page = tabMatch.label ? task.page(tabMatch.label) : await task.adopt(tabMatch.page);
    }
  }
}
if (!page) {
  page = await task.newPage();
}
keepLabelsSet.add(page.label);
const keepLabels = Array.from(keepLabelsSet);

await page.goto(PAYLOAD.targetUrl, { waitUntil: "domcontentloaded", timeout: 45000 });
await page.waitForTimeout(2000);

const pageState = await page.evaluate(() => {
  const url = window.location.href;
  const title = document.title || "";
  const bodyText = (document.body?.innerText || "").slice(0, 6000);
  const hasRecaptchaFrame = Boolean(
    document.querySelector('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="challenges.cloudflare.com"], #captcha-form')
  );
  const hasSignInCta = Boolean(
    document.querySelector('a[href*="accounts.google.com"], button[data-identifier]')
  );
  const inputEl = document.querySelector(
    'rich-textarea [contenteditable="true"], div.ql-editor[contenteditable="true"], textarea[aria-label], div[role="textbox"][contenteditable="true"]'
  );
  return {
    url,
    title,
    bodySample: bodyText.slice(0, 1200),
    hasRecaptchaFrame,
    hasSignInCta,
    hasInput: Boolean(inputEl),
  };
});

const lowerUrl = String(pageState.url || "").toLowerCase();
const lowerText = String(pageState.bodySample || "").toLowerCase();

if (
  lowerUrl.includes("accounts.google.com") ||
  lowerUrl.includes("/signin") ||
  (!pageState.hasInput && (pageState.hasSignInCta || /\\bsign in\\b|登录/.test(lowerText)))
) {
  await task.handOff();
  emit({
    ok: false,
    status: "needs_human_action",
    reason: "NOT_LOGGED_IN",
    message: "检测到 Gemini 网页端未登录或需要重新验证账号，已暂停并移交用户在 Ego 浏览器中登录。",
    url: pageState.url,
    spaceId: task.spaceId,
  });
} else if (
  pageState.hasRecaptchaFrame ||
  lowerUrl.includes("/sorry/") ||
  /verify you are human|unusual traffic|i'm not a robot|人机验证|安全验证/.test(lowerText)
) {
  await task.handOff();
  emit({
    ok: false,
    status: "needs_human_action",
    reason: "CAPTCHA_OR_HUMAN_CHECK",
    message: "检测到人机验证或验证码挑战，按安全规则已停止自动操作，请用户在 Ego 浏览器中亲自完成。",
    url: pageState.url,
    spaceId: task.spaceId,
  });
} else if (!pageState.hasInput) {
  await task.handOff();
  emit({
    ok: false,
    status: "needs_human_action",
    reason: "PROMPT_INPUT_NOT_FOUND",
    message: "未定位到 Gemini 对话输入框，请用户在 Ego 浏览器中检查页面状态。",
    url: pageState.url,
    spaceId: task.spaceId,
  });
} else {
  const inputSelector = 'rich-textarea [contenteditable="true"], div.ql-editor[contenteditable="true"], div[role="textbox"][contenteditable="true"], textarea[aria-label]';

  // 在点击输入前，轮询等待并自动切换至 Gemini「任务」(Task) Agent 模式；
  // 若 SPA 延迟水合导致 [对话 | 任务] 药丸未及时挂载，在第 3 轮时轻量唤醒输入框后再继续探测。
  let taskModeResult = { found: false, switched: false, alreadyActive: false, reason: "TASK_MODE_BUTTON_NOT_FOUND", attempts: 0 };
  for (let probeAttempt = 0; probeAttempt < 16; probeAttempt += 1) {
    if (probeAttempt === 3) {
      try {
        await page.click(inputSelector);
      } catch {
        // 忽略唤醒输入框的偶发异常，继续轮询
      }
      await page.waitForTimeout(300);
    }

    const probe = await page.evaluate(() => {
      const isVisible = (el) => {
        if (!el || typeof el.getBoundingClientRect !== "function") return false;
        const style = window.getComputedStyle(el);
        if (!style || style.display === "none" || style.visibility === "hidden" || Number.parseFloat(style.opacity) === 0) {
          return false;
        }
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };

      const modePattern = /^(任务|tasks?)(\s*(beta|new))?$/i;
      const candidates = Array.from(
        document.querySelectorAll('button, [role="button"], [role="tab"], [role="radio"], [role="menuitem"], [role="option"]')
      ).filter((el) => {
        if (!isVisible(el)) return false;
        if (el.disabled || el.getAttribute("aria-disabled") === "true") return false;
        const text = (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim();
        const aria = (el.getAttribute("aria-label") || "").replace(/\\s+/g, " ").trim();
        return modePattern.test(text) || modePattern.test(aria);
      });

      if (candidates.length === 0) {
        return { found: false, switched: false, alreadyActive: false, reason: "TASK_MODE_BUTTON_NOT_FOUND" };
      }

      candidates.sort((a, b) => {
        const score = (el) => {
          let s = 0;
          if (!el.closest('nav, aside, [role="navigation"]')) s += 10;
          if (el.matches('button, [role="tab"], [role="radio"]')) s += 5;
          return s;
        };
        return score(b) - score(a);
      });

      const target = candidates[0];
      const label = (target.innerText || target.getAttribute("aria-label") || "").replace(/\\s+/g, " ").trim();
      const alreadyActive =
        target.getAttribute("aria-selected") === "true" ||
        target.getAttribute("aria-pressed") === "true" ||
        target.getAttribute("aria-checked") === "true" ||
        target.getAttribute("data-selected") === "true";

      if (alreadyActive) {
        return { found: true, switched: false, alreadyActive: true, label };
      }

      document.querySelectorAll('[data-guw-task-mode-btn]').forEach((el) => el.removeAttribute('data-guw-task-mode-btn'));
      target.setAttribute('data-guw-task-mode-btn', 'true');
      return { found: true, switched: true, alreadyActive: false, label };
    });

    taskModeResult = { ...probe, attempts: probeAttempt + 1 };
    if (taskModeResult.found) {
      break;
    }
    await page.waitForTimeout(350);
  }

  if (!taskModeResult.found) {
    await task.handOff();
    emit({
      ok: false,
      status: "needs_human_action",
      reason: "TASK_MODE_BUTTON_NOT_FOUND",
      message: "未定位到 Gemini「任务」(Task) 模式按钮，已停止投递以免误发至普通对话模式，请在 Ego 浏览器中检查页面模式切换。",
      url: pageState.url,
      spaceId: task.spaceId,
      taskModeSwitch: taskModeResult,
    });
  } else {
    if (taskModeResult.switched) {
      try {
        await page.click('[data-guw-task-mode-btn="true"]', { label: "switch to Gemini Task mode" });
      } catch {
        await page.evaluate(() => {
          const btn = document.querySelector('[data-guw-task-mode-btn="true"]');
          if (btn) btn.click();
        });
      }

      // 等待模式切换完成并确认输入框重新就绪后再点击输入
      await page.waitForTimeout(1000);
      for (let attempt = 0; attempt < 15; attempt += 1) {
        const ready = await page.evaluate((sel) => {
          const el = document.querySelector(sel);
          if (!el) return false;
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        }, inputSelector);
        if (ready) break;
        await page.waitForTimeout(400);
      }
      await page.waitForTimeout(400);
    }

    await page.click(inputSelector, { label: "focus Gemini prompt input" });
    await page.keyboard.insertText(PAYLOAD.prompt);
    await page.waitForTimeout(500);

    const sendClicked = await page.evaluate(() => {
      const candidates = [
        'button[aria-label*="Send"]',
        'button[aria-label*="发送"]',
        'button[data-test-id="send-button"]',
        'button.send-button',
      ];
      for (const sel of candidates) {
        const btn = document.querySelector(sel);
        if (btn && !btn.disabled && btn.getAttribute("aria-disabled") !== "true") {
          btn.click();
          return true;
        }
      }
      return false;
    });

    if (!sendClicked) {
      await page.keyboard.press("Enter");
    }

    await page.waitForTimeout(1500);
    await task.finish({ keep: keepLabels });
    emit({
      ok: true,
      status: "running",
      message: "已将任务指令投递至 Gemini 网页端会话，等待其调用本地 Bridge 执行并回传结果。",
      url: pageState.url,
      spaceId: task.spaceId,
      spaceName: PAYLOAD.spaceName,
      targetId: page.targetId || null,
      tabLabel: page.label || null,
      keptLabels: keepLabels,
      spaceReused: Boolean(targetEntry),
      legacySpacesCleaned: legacyCleaned.length,
      taskModeSwitch: taskModeResult,
    });
  }
}
} catch (err) {
  emit({
    ok: false,
    status: "failed",
    reason: "EGO_SCRIPT_EXCEPTION",
    message: err && err.message ? err.message : String(err),
  });
}
`;
}

/**
 * 生成**纯只读**页签巡检 ESM 脚本（在 `ego-browser nodejs` 中执行）。
 *
 * 安全红线（写入脚本源码的硬约束）：
 * 1. 绝不调用 `page.goto` / `page.reload` / `page.refresh`，避免打断正在执行的对话；
 * 2. 绝不点击任何授权按钮（不包含任何 `click` 授权动作），仅采集可见 DOM 快照；
 * 3. `task.finish({ keep: keepLabels })` 严格保留所有已托管页签（含全部活跃并发任务页签），
 *    未 adopt 的页签也不会被 finish 关闭，因此巡检不会误关其他 Tab。
 *
 * @param {{ taskId: string, tabTargetId: string, spaceName?: string, resultFilePath?: string }} options
 * @returns {string}
 */
export function buildEgoProbeWaitingScript(options = {}) {
  const payloadJson = JSON.stringify({
    taskId: options.taskId,
    tabTargetId: options.tabTargetId,
    spaceName: typeof options.spaceName === 'string' && options.spaceName.trim()
      ? options.spaceName.trim()
      : FIXED_EGO_SPACE_NAME,
    resultFilePath: typeof options.resultFilePath === 'string' ? options.resultFilePath : '',
    activeTabTargetIds: Array.isArray(options.activeTabTargetIds)
      ? options.activeTabTargetIds.filter((id) => typeof id === 'string' && id.trim())
      : [],
  });

  return `// Auto-generated read-only waiting-state probe for task ${options.taskId}
import fs from "node:fs";
const PAYLOAD = ${payloadJson};
const MARKER = "__GEMINI_ULTRA_EGO_RESULT__:";

function emit(obj) {
  const serialized = JSON.stringify(obj);
  if (PAYLOAD.resultFilePath) {
    try {
      fs.writeFileSync(PAYLOAD.resultFilePath, serialized, "utf8");
    } catch {
      // 忽略结果文件写入异常，继续通过标准输出兜底
    }
  }
  console.log(MARKER + serialized);
}

async function acquireSpaceByEntry(entry) {
  if (entry.ownership === "user") {
    return await claimTaskSpace(entry.id);
  }
  if (entry.ownership === "agentDelegatedToUser") {
    return await takeOverTaskSpace(entry.id);
  }
  return await taskSpace(entry.id);
}

try {
  const spaces = await listTaskSpaces();
  const entry = spaces.find((s) => s && s.name === PAYLOAD.spaceName);
  const task = entry ? await acquireSpaceByEntry(entry) : await taskSpace(PAYLOAD.spaceName);

  let pages = [];
  let pagesRead = true;
  try {
    pages = await task.pages();
  } catch {
    pages = [];
    pagesRead = false;
  }
  // 只保留既有已托管页签，绝不 adopt 新页签、绝不关闭任何页签
  const keepLabelSet = new Set(pages.map((p) => p && p.label).filter(Boolean));

  // 兜底：为其他活跃并发任务页签补登 label（仅 agent 页签），确保 keep 集合完整
  const activeSet = new Set((PAYLOAD.activeTabTargetIds || []).filter(Boolean));
  if (activeSet.size > 0 && pagesRead) {
    let tabsForActive = [];
    try {
      tabsForActive = await task.tabs();
    } catch {
      tabsForActive = [];
    }
    for (const activeId of activeSet) {
      if (pages.some((p) => p && p.targetId === activeId)) continue;
      const activeTab = tabsForActive.find((t) => t && t.targetId === activeId);
      if (!activeTab || activeTab.openedBy !== "agent") continue;
      try {
        const adopted = activeTab.label ? task.page(activeTab.label) : await task.adopt(activeTab.page);
        if (adopted && adopted.label) keepLabelSet.add(adopted.label);
      } catch {
        // 忽略单个活跃页签补登异常
      }
    }
  }

  let targetPage = pages.find((p) => p && p.targetId === PAYLOAD.tabTargetId) || null;
  if (!targetPage) {
    let tabs = [];
    try {
      tabs = await task.tabs();
    } catch {
      tabs = [];
    }
    const matched = tabs.find((t) => t && t.targetId === PAYLOAD.tabTargetId);
    if (matched) {
      if (matched.label) {
        try {
          targetPage = task.page(matched.label);
        } catch {
          targetPage = null;
        }
      }
      if ((!targetPage || typeof targetPage.evaluate !== "function") && matched.page) {
        try {
          targetPage = await task.adopt(matched.page);
          if (targetPage && targetPage.label) {
            keepLabelSet.add(targetPage.label);
          }
        } catch {
          targetPage = null;
        }
      }
    }
  }
  const keepLabels = Array.from(keepLabelSet);

  if (!targetPage || typeof targetPage.evaluate !== "function") {
    if (pagesRead) {
      await task.finish({ keep: keepLabels });
    }
    emit({
      ok: false,
      status: "tab_not_found",
      reason: "TAB_TARGET_NOT_FOUND",
      message: "未在 Ego TaskSpace 中定位到可评估的目标页签",
      taskId: PAYLOAD.taskId,
      tabTargetId: PAYLOAD.tabTargetId,
      spaceId: task.spaceId,
      keptLabels: keepLabels,
    });
  } else {
    const snapshot = await targetPage.evaluate(() => {
      const NAV_EXCLUDE_SEL = 'nav, aside, [role="navigation"]';
      const isInsideNav = (el) => Boolean(el && typeof el.closest === "function" && el.closest(NAV_EXCLUDE_SEL));
      const isVisible = (el) => {
        if (!el || typeof el.getBoundingClientRect !== "function") return false;
        const style = window.getComputedStyle(el);
        if (!style || style.display === "none" || style.visibility === "hidden" || Number.parseFloat(style.opacity) === 0) {
          return false;
        }
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };

      const extractCleanText = (root) => {
        if (!root) return "";
        if (isInsideNav(root)) return "";
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
          acceptNode(node) {
            const parent = node.parentElement;
            if (!parent || isInsideNav(parent)) return NodeFilter.FILTER_REJECT;
            const tag = parent.tagName;
            if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT") return NodeFilter.FILTER_REJECT;
            return NodeFilter.FILTER_ACCEPT;
          },
        });
        const chunks = [];
        let cur;
        while ((cur = walker.nextNode())) {
          const val = cur.nodeValue;
          if (val && val.trim()) chunks.push(val.trim());
        }
        return chunks.join("\\n");
      };

      const mainEl = document.querySelector('main, [role="main"]') || null;
      const mainTextRaw = mainEl ? extractCleanText(mainEl) : extractCleanText(document.body);
      const mainText = mainTextRaw.slice(-24000);

      let lastResponseText = "";
      const responseRoot = mainEl || document.body;
      if (responseRoot) {
        const respEls = Array.from(
          responseRoot.querySelectorAll(
            'model-response, [data-message-author-role="model"], [data-message-author-role="assistant"], .model-response-text, .response-container, message-content'
          )
        ).filter((el) => !isInsideNav(el) && isVisible(el));
        for (let i = respEls.length - 1; i >= 0; i -= 1) {
          const txt = extractCleanText(respEls[i]);
          if (txt.trim()) {
            lastResponseText = txt.slice(-24000);
            break;
          }
        }
      }
      if (!lastResponseText) {
        lastResponseText = mainText;
      }

      const dialogChunks = [];
      for (const dlg of document.querySelectorAll('[role="dialog"], [role="alertdialog"], .cdk-overlay-container')) {
        if (isInsideNav(dlg) || !isVisible(dlg)) continue;
        const txt = extractCleanText(dlg);
        if (txt.trim()) dialogChunks.push(txt.trim());
      }
      const dialogText = dialogChunks.join("\\n").slice(-6000);

      let webErrorBanner = "";
      if (responseRoot) {
        for (const errEl of responseRoot.querySelectorAll('[role="alert"], .error-card, .tool-error, [data-test-id*="error"]')) {
          if (isInsideNav(errEl) || !isVisible(errEl)) continue;
          const txt = extractCleanText(errEl).trim();
          if (txt) webErrorBanner = txt.slice(-1500);
        }
      }

      const buttonTexts = [];
      const seen = new Set();
      const buttonRoots = [];
      if (mainEl) buttonRoots.push(mainEl);
      for (const dlg of document.querySelectorAll('[role="dialog"], [role="alertdialog"], .cdk-overlay-container')) {
        if (!isInsideNav(dlg)) buttonRoots.push(dlg);
      }
      if (buttonRoots.length === 0 && document.body) buttonRoots.push(document.body);

      for (const root of buttonRoots) {
        for (const el of root.querySelectorAll('button, [role="button"], [role="menuitem"]')) {
          if (isInsideNav(el) || !isVisible(el)) continue;
          const text = ((el.innerText || el.textContent || "") + " " + (el.getAttribute("aria-label") || ""))
            .replace(/\\s+/g, " ")
            .trim();
          if (!text || seen.has(text)) continue;
          seen.add(text);
          buttonTexts.push(text.slice(0, 80));
          if (buttonTexts.length >= 60) break;
        }
        if (buttonTexts.length >= 60) break;
      }

      const inputEl = document.querySelector(
        'rich-textarea [contenteditable="true"], div.ql-editor[contenteditable="true"], textarea[aria-label], div[role="textbox"][contenteditable="true"]'
      );
      const combinedBody = dialogText ? (dialogText + "\\n" + mainText).slice(-24000) : mainText;
      return {
        url: window.location.href,
        title: document.title || "",
        bodyText: combinedBody,
        mainText,
        lastResponseText,
        dialogText,
        webErrorBanner,
        buttons: buttonTexts,
        hasInput: Boolean(inputEl),
        hasRecaptchaFrame: Boolean(
          document.querySelector('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="challenges.cloudflare.com"], #captcha-form')
        ),
        hasSignInCta: Boolean(document.querySelector('a[href*="accounts.google.com"], button[data-identifier]')),
      };
    });

    if (pagesRead) {
      await task.finish({ keep: keepLabels });
    }
    emit({
      ok: true,
      status: "probed",
      taskId: PAYLOAD.taskId,
      tabTargetId: PAYLOAD.tabTargetId,
      spaceId: task.spaceId,
      tabLabel: targetPage.label || null,
      keptLabels: keepLabels,
      snapshot,
    });
  }
} catch (err) {
  emit({
    ok: false,
    status: "failed",
    reason: "EGO_PROBE_EXCEPTION",
    message: err && err.message ? err.message : String(err),
  });
}
`;
}

/**
 * 生成仅调用 `task.handOff()` 的人工接管脚本（绝不点击任何授权按钮）。
 * @param {{ taskId: string, spaceName?: string, resultFilePath?: string }} options
 * @returns {string}
 */
export function buildEgoHandOffScript(options = {}) {
  const payloadJson = JSON.stringify({
    taskId: options.taskId,
    spaceName: typeof options.spaceName === 'string' && options.spaceName.trim()
      ? options.spaceName.trim()
      : FIXED_EGO_SPACE_NAME,
    resultFilePath: typeof options.resultFilePath === 'string' ? options.resultFilePath : '',
  });

  return `// Auto-generated human hand-off for task ${options.taskId}
import fs from "node:fs";
const PAYLOAD = ${payloadJson};
const MARKER = "__GEMINI_ULTRA_EGO_HANDOFF__:";

function emit(obj) {
  const serialized = JSON.stringify(obj);
  if (PAYLOAD.resultFilePath) {
    try {
      fs.writeFileSync(PAYLOAD.resultFilePath, serialized, "utf8");
    } catch {
      // 忽略结果文件写入异常
    }
  }
  console.log(MARKER + serialized);
}

async function acquireSpaceByEntry(entry) {
  if (entry.ownership === "user") {
    return await claimTaskSpace(entry.id);
  }
  if (entry.ownership === "agentDelegatedToUser") {
    return await takeOverTaskSpace(entry.id);
  }
  return await taskSpace(entry.id);
}

try {
  const spaces = await listTaskSpaces();
  const entry = spaces.find((s) => s && s.name === PAYLOAD.spaceName);
  const task = entry ? await acquireSpaceByEntry(entry) : await taskSpace(PAYLOAD.spaceName);
  let pages = [];
  let pagesRead = true;
  try {
    pages = await task.pages();
  } catch {
    pages = [];
    pagesRead = false;
  }
  const keepLabels = pages.map((p) => p && p.label).filter(Boolean);
  await task.handOff();
  if (pagesRead) {
    await task.finish({ keep: keepLabels });
  }
  emit({ ok: true, status: "handed_off", taskId: PAYLOAD.taskId, spaceId: task.spaceId, keptLabels: keepLabels });
} catch (err) {
  emit({
    ok: false,
    status: "failed",
    reason: "EGO_HANDOFF_EXCEPTION",
    message: err && err.message ? err.message : String(err),
  });
}
`;
}

/**
 * 只读巡检目标页签是否卡在 MCP 权限弹窗 / 等待输入 / 登录 / CAPTCHA。
 * 复用 `.local/ego-delivery.lock` 短锁避免与其他并发投递冲突；绝不 `page.goto`、绝不点击授权按钮、
 * 绝不刷新页签；命中人工介入状态时通过独立脚本调用 `task.handOff()` 呼出 Ego 窗口。
 *
 * @param {{
 *   taskId: string,
 *   tabTargetId: string,
 *   egoScriptsDir: string,
 *   egoDeliveryLockPath?: string,
 *   egoBin?: string,
 *   timeoutMs?: number,
 *   deliveryLockTimeoutMs?: number,
 *   spaceName?: string,
 *   activeTabTargetIds?: string[] | (() => Promise<string[]> | string[]),
 *   handOffOnWaiting?: boolean,
 *   dryRun?: boolean,
 * }} options
 * @returns {Promise<{
 *   ok: boolean,
 *   waiting: boolean,
 *   status: string,
 *   reason: string | null,
 *   toolName: string | null,
 *   message: string,
 *   url?: string,
 *   spaceId?: string | null,
 *   tabTargetId?: string,
 *   handedOff?: boolean,
 *   keptLabels?: string[],
 *   snapshot?: object,
 * }>}
 */
export async function probeGeminiTabWaitingState(options = {}) {
  const notWaiting = (patch) => ({
    ok: false,
    waiting: false,
    status: 'running',
    reason: null,
    toolName: null,
    message: '',
    ...patch,
  });

  if (typeof options.taskId !== 'string' || !options.taskId.trim()) {
    return notWaiting({ reason: 'TASK_ID_MISSING' });
  }
  if (typeof options.tabTargetId !== 'string' || !options.tabTargetId.trim()) {
    return notWaiting({ reason: 'TAB_TARGET_ID_MISSING' });
  }
  if (typeof options.egoScriptsDir !== 'string' || !options.egoScriptsDir.trim()) {
    return notWaiting({ reason: 'EGO_SCRIPTS_DIR_MISSING' });
  }
  if (options.dryRun) {
    return notWaiting({ ok: true, reason: 'DRY_RUN' });
  }

  const egoCheck = detectEgoBrowser(options.egoBin);
  if (!egoCheck.installed) {
    return notWaiting({ reason: 'EGO_BROWSER_MISSING', message: `未找到 ego-browser.exe（期望路径: ${egoCheck.binPath}）` });
  }

  const taskId = options.taskId.trim();
  const tabTargetId = options.tabTargetId.trim();
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 45_000;
  const lockPath = options.egoDeliveryLockPath
    || path.join(path.dirname(options.egoScriptsDir), 'ego-delivery.lock');
  const activeTabTargetIds = typeof options.activeTabTargetIds === 'function'
    ? await options.activeTabTargetIds()
    : (Array.isArray(options.activeTabTargetIds) ? options.activeTabTargetIds : []);

  return await withFileLock(
    lockPath,
    async () => {
      fs.mkdirSync(options.egoScriptsDir, { recursive: true });
      const scriptPath = path.join(options.egoScriptsDir, `probe-${taskId}.mjs`);
      const resultFilePath = path.join(options.egoScriptsDir, `probe-${taskId}.result.json`);
      fs.rmSync(resultFilePath, { force: true });
      fs.writeFileSync(
        scriptPath,
        buildEgoProbeWaitingScript({
          taskId,
          tabTargetId,
          spaceName: options.spaceName,
          resultFilePath,
          activeTabTargetIds,
        }),
        'utf8',
      );

      const scriptUrl = pathToFileURL(path.resolve(scriptPath)).href;
      const entryExpr = `await import(${JSON.stringify(scriptUrl)})`;

      let parsed = null;
      try {
        const { stdout, stderr } = await execFileAsync(
          egoCheck.binPath,
          ['nodejs', '-e', entryExpr],
          { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, windowsHide: true },
        );
        parsed = readEgoDriverResultFile(resultFilePath) || parseEgoDriverOutput(stdout, stderr);
      } catch (err) {
        parsed = readEgoDriverResultFile(resultFilePath) || parseEgoDriverOutput(err.stdout, err.stderr);
        if (!parsed) {
          return notWaiting({
            reason: 'EGO_PROBE_EXEC_ERROR',
            message: err && err.message ? err.message : String(err),
          });
        }
      }

      if (!parsed || typeof parsed !== 'object') {
        return notWaiting({ reason: 'EGO_PROBE_OUTPUT_UNPARSABLE' });
      }
      if (!parsed.ok) {
        return notWaiting({
          reason: parsed.reason || 'EGO_PROBE_FAILED',
          message: parsed.message || '',
          spaceId: parsed.spaceId || null,
          snapshot: null,
        });
      }

      const snapshot = parsed.snapshot && typeof parsed.snapshot === 'object' ? parsed.snapshot : {};
      const classified = classifyGeminiTabWaitingState(snapshot);
      let handedOff = false;
      if (classified.waiting && options.handOffOnWaiting !== false) {
        handedOff = await runEgoHandOff({
          taskId,
          spaceName: options.spaceName,
          egoScriptsDir: options.egoScriptsDir,
          egoBin: egoCheck.binPath,
          timeoutMs,
        });
      }

      return {
        ok: true,
        waiting: classified.waiting,
        status: classified.status,
        reason: classified.reason,
        responseState: classified.responseState,
        responseFinished: classified.responseFinished,
        webConnectionFailed: classified.webConnectionFailed,
        hasStopButton: classified.hasStopButton,
        hasFeedbackButtons: classified.hasFeedbackButtons,
        hasPermissionButtons: classified.hasPermissionButtons,
        toolName: classified.toolName,
        message: classified.message,
        url: classified.url || snapshot.url || '',
        spaceId: parsed.spaceId || null,
        tabTargetId,
        handedOff,
        keptLabels: Array.isArray(parsed.keptLabels) ? parsed.keptLabels : [],
        snapshot,
      };
    },
    { timeoutMs: Math.max(Number(options.deliveryLockTimeoutMs) || 0, 15_000), staleMs: Math.max(timeoutMs + 15_000, 120_000) },
  );
}

/**
 * 执行人工接管脚本（仅 `task.handOff()`，绝不点击授权按钮）。
 * @param {{ taskId: string, spaceName?: string, egoScriptsDir: string, egoBin: string, timeoutMs: number }} params
 * @returns {Promise<boolean>}
 */
async function runEgoHandOff(params) {
  try {
    const scriptPath = path.join(params.egoScriptsDir, `handoff-${params.taskId}.mjs`);
    const resultFilePath = path.join(params.egoScriptsDir, `handoff-${params.taskId}.result.json`);
    fs.rmSync(resultFilePath, { force: true });
    fs.writeFileSync(
      scriptPath,
      buildEgoHandOffScript({ taskId: params.taskId, spaceName: params.spaceName, resultFilePath }),
      'utf8',
    );
    const scriptUrl = pathToFileURL(path.resolve(scriptPath)).href;
    const entryExpr = `await import(${JSON.stringify(scriptUrl)})`;
    try {
      await execFileAsync(params.egoBin, ['nodejs', '-e', entryExpr], {
        timeout: params.timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      });
    } catch {
      // execFile 非零退出时仍尝试读取结果文件
    }
    const result = readEgoDriverResultFile(resultFilePath);
    return Boolean(result && result.ok);
  } catch {
    return false;
  }
}

/**
 * 安全读取 `ego-browser` 派单脚本直接落盘的结果文件。
 * @param {string} [resultFilePath]
 * @returns {object | null}
 */
export function readEgoDriverResultFile(resultFilePath) {
  if (typeof resultFilePath !== 'string' || !resultFilePath.trim()) {
    return null;
  }
  try {
    if (!fs.existsSync(resultFilePath)) return null;
    const raw = fs.readFileSync(resultFilePath, 'utf8').trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 解析 `ego-browser nodejs` 标准输出与标准错误流中的结构化结果标记。
 * 说明：Windows 下 `ego-browser nodejs` 可能将 `console.log` 输出到 `stderr`，
 * 因此需同时扫描 `stdout` 与 `stderr`。
 * @param {string} [stdout]
 * @param {string} [stderr]
 * @returns {object | null}
 */
export function parseEgoDriverOutput(stdout, stderr = '') {
  const marker = '__GEMINI_ULTRA_EGO_RESULT__:';
  const combined = [stdout, stderr]
    .filter((part) => typeof part === 'string' && part.length > 0)
    .join('\n');
  if (!combined) return null;

  const lines = combined.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const idx = lines[i].indexOf(marker);
    if (idx !== -1) {
      const jsonPart = lines[i].slice(idx + marker.length).trim();
      if (!jsonPart) continue;
      try {
        return JSON.parse(jsonPart);
      } catch {
        // 忽略非合法 JSON 碎片，继续向前检索
      }
    }
  }
  return null;
}

/**
 * 通过 `ego-browser.exe` 向 `https://gemini.google.com/app` 投递任务指令。
 * 投递过程受跨进程 Ego 投递互斥短锁保护，避免多进程抢焦点或混写 prompt；提交后立即释放短锁。
 * @param {{
 *   taskId: string,
 *   prompt: string,
 *   egoScriptsDir: string,
 *   egoDeliveryLockPath?: string,
 *   egoBin?: string,
 *   timeoutMs?: number,
 *   deliveryLockTimeoutMs?: number,
 *   activeTabTargetIds?: string[],
 *   getActiveTabTargetIds?: () => Promise<string[]> | string[],
 *   onDispatched?: (result: object) => Promise<void> | void,
 *   maxIdleTabs?: number,
 *   dryRun?: boolean
 * }} options
 */
export async function dispatchViaEgoBrowser(options) {
  const {
    taskId,
    prompt,
    egoScriptsDir,
    egoDeliveryLockPath,
    egoBin,
    timeoutMs = 90_000,
    deliveryLockTimeoutMs = 90_000,
    dryRun = false,
  } = options;

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      status: 'running',
      message: 'dryRun 模式：已生成派单协议，未实际启动 ego-browser。',
      promptLength: prompt.length,
    };
  }

  const egoCheck = detectEgoBrowser(egoBin);
  if (!egoCheck.installed) {
    return {
      ok: false,
      status: 'needs_human_action',
      reason: 'EGO_BROWSER_MISSING',
      message: `未找到 ego-browser.exe（期望路径: ${egoCheck.binPath}）`,
    };
  }

  const lockPath = egoDeliveryLockPath || path.join(path.dirname(egoScriptsDir), 'ego-delivery.lock');

  return await withFileLock(
    lockPath,
    async () => {
      const activeTabTargetIds = typeof options.getActiveTabTargetIds === 'function'
        ? await options.getActiveTabTargetIds()
        : (Array.isArray(options.activeTabTargetIds) ? options.activeTabTargetIds : []);

      fs.mkdirSync(egoScriptsDir, { recursive: true });
      const scriptPath = path.join(egoScriptsDir, `dispatch-${taskId}.mjs`);
      const resultFilePath = path.join(egoScriptsDir, `dispatch-${taskId}.result.json`);
      fs.rmSync(resultFilePath, { force: true });
      fs.writeFileSync(
        scriptPath,
        buildEgoDispatchScript({
          taskId,
          prompt,
          resultFilePath,
          activeTabTargetIds,
          maxIdleTabs: options.maxIdleTabs,
        }),
        'utf8',
      );

      const scriptUrl = pathToFileURL(path.resolve(scriptPath)).href;
      const entryExpr = `await import(${JSON.stringify(scriptUrl)})`;

      try {
        const { stdout, stderr } = await execFileAsync(
          egoCheck.binPath,
          ['nodejs', '-e', entryExpr],
          {
            timeout: timeoutMs,
            maxBuffer: 2 * 1024 * 1024,
            windowsHide: true,
          },
        );

        const parsed = readEgoDriverResultFile(resultFilePath) || parseEgoDriverOutput(stdout, stderr);
        if (!parsed) {
          return {
            ok: false,
            status: 'failed',
            reason: 'EGO_OUTPUT_UNPARSABLE',
            message: 'ego-browser 未返回结构化派单状态',
            stdout: stdout.slice(-1000),
            stderr: stderr.slice(-500),
          };
        }
        if (parsed.ok && typeof options.onDispatched === 'function') {
          await options.onDispatched(parsed);
        }
        return parsed;
      } catch (err) {
        const parsed = readEgoDriverResultFile(resultFilePath) || parseEgoDriverOutput(err.stdout, err.stderr);
        if (parsed) {
          if (parsed.ok && typeof options.onDispatched === 'function') {
            await options.onDispatched(parsed);
          }
          return parsed;
        }
        return {
          ok: false,
          status: 'failed',
          reason: 'EGO_EXEC_ERROR',
          message: err.message,
          stdout: String(err.stdout || '').slice(-1000),
          stderr: String(err.stderr || '').slice(-500),
        };
      }
    },
    { timeoutMs: deliveryLockTimeoutMs, staleMs: Math.max(timeoutMs + 15_000, 120_000) },
  );
}
