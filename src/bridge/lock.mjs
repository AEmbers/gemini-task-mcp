import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * 同步休眠指定毫秒数（基于 Atomics.wait 避免空转占用 CPU）。
 * @param {number} ms
 */
export function sleepSync(ms) {
  const duration = Math.max(1, Math.floor(ms));
  const buf = new SharedArrayBuffer(4);
  const view = new Int32Array(buf);
  Atomics.wait(view, 0, 0, duration);
}

/**
 * 异步休眠指定毫秒数。
 * @param {number} ms
 * @returns {Promise<void>}
 */
export function sleepAsync(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(1, Math.floor(ms))));
}

/**
 * 检测给定操作系统 PID 是否仍然存活。
 * @param {unknown} pid
 * @returns {boolean}
 */
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM 表示进程存活但当前权限不足以发送信号；ESRCH 表示进程不存在
    if (err?.code === 'EPERM') {
      return true;
    }
    return false;
  }
}

/**
 * 尝试读取并判断锁文件是否已失效（持有者 PID 已退出，或超过 staleMs 租约）。
 * 注意：若锁文件刚被创建尚未写完内容（< 500ms 且内容为空/半写），不将其误判为过期锁。
 * @param {string} lockPath
 * @param {number} staleMs
 * @returns {boolean}
 */
function isLockFileStale(lockPath, staleMs) {
  let stat;
  try {
    stat = fs.statSync(lockPath);
  } catch (err) {
    return err?.code === 'ENOENT';
  }

  const fileAgeMs = Math.max(0, Date.now() - stat.mtimeMs);
  let raw = '';
  try {
    raw = fs.readFileSync(lockPath, 'utf8').trim();
  } catch (err) {
    if (err?.code === 'ENOENT') return true;
    return fileAgeMs >= staleMs;
  }

  if (!raw) {
    return fileAgeMs > Math.min(500, staleMs);
  }

  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return fileAgeMs > Math.min(500, staleMs);
  }

  const ownerPid = Number(parsed?.pid);
  const acquiredAtMs = Number(parsed?.acquiredAtMs);
  if (!isPidAlive(ownerPid)) {
    return true;
  }
  if (Number.isFinite(acquiredAtMs) && Date.now() - acquiredAtMs >= staleMs) {
    return true;
  }
  return fileAgeMs >= staleMs;
}

/**
 * 仅当磁盘锁文件仍属于当前 token 时释放锁，防止慢进程误删其他进程的锁。
 * @param {string} lockPath
 * @param {string} token
 */
function releaseLockIfOwned(lockPath, token) {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8').trim();
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed?.token && parsed.token !== token) {
        return;
      }
    }
    fs.unlinkSync(lockPath);
  } catch {
    // 锁已被清理或不再存在
  }
}

/**
 * 单次尝试以 O_CREAT|O_EXCL ('wx') 创建排他锁文件。
 * @param {string} lockPath
 * @param {string} token
 * @returns {boolean}
 */
function tryCreateExclusiveLock(lockPath, token) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  let fd = null;
  try {
    fd = fs.openSync(lockPath, 'wx');
    const payload = JSON.stringify({
      pid: process.pid,
      token,
      acquiredAtMs: Date.now(),
    });
    fs.writeFileSync(fd, payload, 'utf8');
    return true;
  } catch (err) {
    // Windows NTFS 下对刚被 unlink 且处于 delete-pending 状态的锁文件执行 'wx' 会瞬时抛出 EPERM/EBUSY
    if (
      err?.code === 'EEXIST'
      || (process.platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES'))
    ) {
      return false;
    }
    throw err;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // 忽略关闭异常
      }
    }
  }
}

/**
 * 同步获取跨进程文件锁并执行回调，完成后保证释放锁。
 * @template T
 * @param {string} lockPath
 * @param {() => T} fn
 * @param {{ timeoutMs?: number, staleMs?: number, retryMinMs?: number, retryMaxMs?: number }} [options]
 * @returns {T}
 */
export function withFileLockSync(lockPath, fn, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 10_000;
  const staleMs = Number.isFinite(options.staleMs) && options.staleMs > 0 ? options.staleMs : 15_000;
  const retryMinMs = Number.isFinite(options.retryMinMs) && options.retryMinMs > 0 ? options.retryMinMs : 5;
  const retryMaxMs = Number.isFinite(options.retryMaxMs) && options.retryMaxMs >= retryMinMs ? options.retryMaxMs : 25;

  const token = crypto.randomBytes(8).toString('hex');
  const deadline = Date.now() + timeoutMs;

  while (true) {
    if (tryCreateExclusiveLock(lockPath, token)) {
      break;
    }

    if (isLockFileStale(lockPath, staleMs)) {
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // 可能已被其他竞争者抢先清理
      }
      continue;
    }

    if (Date.now() >= deadline) {
      const err = new Error(`获取跨进程文件锁超时 (${timeoutMs}ms): ${lockPath}`);
      err.code = 'FILE_LOCK_TIMEOUT';
      throw err;
    }

    const jitter = retryMinMs + Math.floor(Math.random() * (retryMaxMs - retryMinMs + 1));
    sleepSync(jitter);
  }

  try {
    return fn();
  } finally {
    releaseLockIfOwned(lockPath, token);
  }
}

/**
 * 异步获取跨进程文件锁并执行回调，完成后保证释放锁。
 * @template T
 * @param {string} lockPath
 * @param {() => Promise<T> | T} fn
 * @param {{ timeoutMs?: number, staleMs?: number, retryMinMs?: number, retryMaxMs?: number }} [options]
 * @returns {Promise<T>}
 */
export async function withFileLock(lockPath, fn, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 30_000;
  const staleMs = Number.isFinite(options.staleMs) && options.staleMs > 0 ? options.staleMs : 90_000;
  const retryMinMs = Number.isFinite(options.retryMinMs) && options.retryMinMs > 0 ? options.retryMinMs : 10;
  const retryMaxMs = Number.isFinite(options.retryMaxMs) && options.retryMaxMs >= retryMinMs ? options.retryMaxMs : 40;

  const token = crypto.randomBytes(8).toString('hex');
  const deadline = Date.now() + timeoutMs;

  while (true) {
    if (tryCreateExclusiveLock(lockPath, token)) {
      break;
    }

    if (isLockFileStale(lockPath, staleMs)) {
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // 可能已被其他竞争者抢先清理
      }
      continue;
    }

    if (Date.now() >= deadline) {
      const err = new Error(`获取跨进程文件锁超时 (${timeoutMs}ms): ${lockPath}`);
      err.code = 'FILE_LOCK_TIMEOUT';
      throw err;
    }

    const jitter = retryMinMs + Math.floor(Math.random() * (retryMaxMs - retryMinMs + 1));
    await sleepAsync(jitter);
  }

  try {
    return await fn();
  } finally {
    releaseLockIfOwned(lockPath, token);
  }
}
