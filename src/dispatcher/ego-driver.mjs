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
