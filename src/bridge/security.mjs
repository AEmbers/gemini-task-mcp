import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** 安全校验异常（显式标记 blocked，便于审计日志分类记录） */
export class SecurityError extends Error {
  /**
   * @param {string} message
   * @param {string} [code='SECURITY_BLOCKED']
   */
  constructor(message, code = 'SECURITY_BLOCKED') {
    super(message);
    this.name = 'SecurityError';
    this.code = code;
    this.blocked = true;
  }
}

/** 默认高危命令正则拦截规则 */
const DEFAULT_BLOCKED_COMMAND_PATTERNS = [
  // Linux/macOS 根目录或家目录递归强删（含多斜杠、引号包裹、后置参数等变体）
  { name: 'rm_root_or_home', regex: /(?:(?:^|[;&|()])\s*|\s)rm\s+(?:-[^\n;|&]*\s+|--[a-z0-9-]+\s+)*["']?(?:\/+(?:\*)?|(?:~|\$\{HOME\}|\$HOME)(?:[\\/]+\*?)?|[A-Za-z]:[\\/]+(?:\*)?|\.\.(?:[\\/].*)?)["']?(?=\s|[;&|)]|$)/i },
  { name: 'rm_rf_root_flags_after', regex: /\brm\s+["']?(?:\/+(?:\*)?|~(?:[\\/]+\*?)?|\$HOME|\$\{HOME\})["']?\s+[^;\n|&]*(?:-rf|-fr|-r\s+-f|-f\s+-r|--recursive)/i },
  // Windows 递归强删与目录清空
  { name: 'win_del_sq_root', regex: /\b(?:del|erase)\b[^\n]*\/s[^\n]*\/q|\b(?:del|erase)\b[^\n]*\/q[^\n]*\/s/i },
  { name: 'win_rd_sq', regex: /\b(?:rd|rmdir)\b[^\n]*\/s[^\n]*\/q|\b(?:rd|rmdir)\b[^\n]*\/q[^\n]*\/s/i },
  { name: 'ps_remove_item_root', regex: /\b(?:Remove-Item|ri)\b(?=[^;\n|&]*\s-(?:Recurse|Force|r|fo)\b)(?=[^;\n|&]*(?:\s|=)["']?(?:[A-Za-z]:[\\/]+(?:\*)?|~(?:[\\/]+\*?)?|\/+(?:\*)?)["']?(?=\s|[;&|)]|$))/i },
  // 磁盘格式化、分区与擦除
  { name: 'format_drive', regex: /(?:^|[;&|()])\s*format(?:\.com|\.exe)?(?:\s+[A-Za-z]:|\s+\/[a-z])/i },
  { name: 'format_volume', regex: /\b(?:Format-Volume|Clear-Disk|Initialize-Disk)\b/i },
  { name: 'mkfs_cmd', regex: /\bmkfs(?:\.[a-z0-9]+)?\b/i },
  { name: 'diskpart_cmd', regex: /\bdiskpart\b/i },
  { name: 'bcdedit_cmd', regex: /\bbcdedit\b/i },
  { name: 'cipher_wipe', regex: /\bcipher\s+\/w:/i },
  // 关机重启
  { name: 'shutdown_cmd', regex: /(?:^|[;&|()])\s*(?:shutdown|reboot|poweroff|halt|Stop-Computer|Restart-Computer)\b/i },
  // Git 强制推送与破坏性历史改写（含 -f;cmd 与 +refspec 强推）
  { name: 'git_push_force', regex: /\bgit\s+push\b[^;\n|&]*(?:--force(?:-with-lease)?\b|\s-f(?=\s|[;&|)]|$)|\s\+(?:HEAD\b|[A-Za-z0-9_./-]+(?::[^\s;&|()]*)?))/i },
  // 注册表删除
  { name: 'reg_delete', regex: /\breg(?:\.exe)?\s+delete\b/i },
  // 重定向写物理盘或块设备
  { name: 'redirect_disk_device', regex: /(?:>|>>|\bof=)\s*(?:\/dev\/(?:sd[a-z]\d*|hd[a-z]\d*|nvme\d+n\d+(?:p\d+)?|vd[a-z]\d*|mmcblk\d+|disk\d+|zero|random)|\\\\\.\\PhysicalDrive\d+|\\\\\.\\[A-Za-z]:)/i },
  // dd 写盘
  { name: 'dd_raw_write', regex: /\bdd\b[^\n]*\bof=\/dev\//i },
  // Fork bomb
  { name: 'fork_bomb', regex: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/ },
  // 根目录全局权限破坏
  { name: 'chmod_chown_root', regex: /\b(?:chmod|chown)\b[^\n]*\s-R\s+[^\n]*\s\/(?:\s|$)/i },
];

const MAX_SYMLINK_DEPTH = 40;
const MAX_CACHED_PATTERNS = 512;
/** @type {Map<string, RegExp>} */
const compiledPatternCache = new Map();
/** @type {WeakMap<RegExp, RegExp>} */
const statelessRegExpCache = new WeakMap();

/**
 * 获取去除 /g 与 /y 状态标志的只读正则副本（不修改原 RegExp 对象）。
 * @param {RegExp} re
 * @returns {RegExp}
 */
function toStatelessRegExp(re) {
  if (!re.global && !re.sticky) return re;
  let cached = statelessRegExpCache.get(re);
  if (!cached) {
    cached = new RegExp(re.source, re.flags.replace(/[gy]/g, ''));
    statelessRegExpCache.set(re, cached);
  }
  return cached;
}

/**
 * 从缓存获取字符串模式编译后的正则对象。
 * @param {string} pattern
 * @returns {RegExp}
 */
function getCompiledStringPattern(pattern) {
  let cached = compiledPatternCache.get(pattern);
  if (!cached) {
    if (compiledPatternCache.size >= MAX_CACHED_PATTERNS) {
      compiledPatternCache.clear();
    }
    cached = new RegExp(pattern, 'i');
    compiledPatternCache.set(pattern, cached);
  }
  return cached;
}

/**
 * 归一化 Windows 盘符大小写与斜杠（仅用于路径安全边界比对，保留原始结构语义）。
 * @param {string} targetPath
 * @returns {string}
 */
export function normalizePathForCompare(targetPath) {
  let normalized = path.resolve(targetPath);
  if (process.platform === 'win32') {
    normalized = normalized.toLowerCase();
  }
  // 去除非根目录末尾斜杠
  if (normalized.length > 1 && !/^[A-Za-z]:\\$/i.test(normalized)) {
    normalized = normalized.replace(/[\\/]+$/, '');
  }
  return normalized;
}

function stripWinExtendedPrefix(target) {
  if (process.platform === 'win32' && target.startsWith('\\\\?\\') && !target.startsWith('\\\\?\\UNC\\')) {
    return target.slice(4);
  }
  return target;
}

/**
 * 逐级使用 `lstatSync` 检测符号链接（含悬空符号链接与 Windows Junction）并递归追踪目标，
 * 再解析已存在最深祖先目录的真实路径并拼接尚未创建的尾部路径段，防止任何符号链接逃逸白名单根目录。
 * @param {string} rawPath
 * @param {number} [depth=0]
 * @returns {string}
 */
export function resolveCanonicalWithMissingTail(rawPath, depth = 0) {
  if (depth > MAX_SYMLINK_DEPTH) {
    throw new SecurityError('符号链接解析层级过深，可能存在循环引用', 'PATH_SYMLINK_LOOP');
  }

  const resolved = path.resolve(rawPath);
  const parsed = path.parse(resolved);
  const root = parsed.root;
  const rest = resolved.slice(root.length);
  const segments = rest.split(/[\\/]+/).filter(Boolean);

  let current = root;
  let missingStartIdx = segments.length;

  for (let i = 0; i < segments.length; i += 1) {
    const candidate = path.join(current, segments[i]);
    let stat;
    try {
      stat = fs.lstatSync(candidate);
    } catch {
      missingStartIdx = i;
      break;
    }

    if (stat.isSymbolicLink()) {
      const rawTarget = stripWinExtendedPrefix(fs.readlinkSync(candidate));
      const resolvedTarget = path.resolve(path.dirname(candidate), rawTarget);
      const remaining = segments.slice(i + 1);
      const nextPath = remaining.length > 0
        ? path.join(resolvedTarget, ...remaining)
        : resolvedTarget;
      return resolveCanonicalWithMissingTail(nextPath, depth + 1);
    }

    current = candidate;
  }

  let realBase = current;
  try {
    realBase = fs.realpathSync(current);
  } catch {
    // 根路径不可访问时保留 current
  }

  let combined = realBase;
  for (let i = missingStartIdx; i < segments.length; i += 1) {
    combined = path.join(combined, segments[i]);
  }

  if (process.platform === 'win32') {
    combined = combined.replace(/^([a-z]):/, (_, drive) => `${drive.toUpperCase()}:`);
  }
  return combined;
}

/**
 * 检测原始输入中是否包含 URL/百分号编码的路径穿越或分隔符伪装（如 `%2e%2e`, `%2f`, `%5c`）。
 * @param {string} rawPath
 */
function assertNoEncodedTraversal(rawPath) {
  if (rawPath.includes('\0')) {
    throw new SecurityError('路径包含非法空字节 (NUL)', 'PATH_NULL_BYTE');
  }

  // 检查常见编码穿越模式（含双重编码 %252e）
  if (/%(?:25)?(?:2e|2f|5c)/i.test(rawPath)) {
    let decoded = rawPath;
    for (let i = 0; i < 3; i += 1) {
      try {
        const next = decodeURIComponent(decoded);
        if (next === decoded) break;
        decoded = next;
      } catch {
        break;
      }
    }
    const rawSegments = rawPath.split(/[\\/]+/);
    const decodedSegments = decoded.split(/[\\/]+/);
    const hasDotDotInDecoded = decodedSegments.some((s) => s === '..');
    const encodedDotPattern = /(?:^|[\\/]|%2f|%5c)(?:%2e|\.)(?:%2e|\.)(?:$|[\\/]|%2f|%5c)/i;
    if (hasDotDotInDecoded || encodedDotPattern.test(rawPath) || rawSegments.some((s) => /%2e/i.test(s))) {
      throw new SecurityError(`检测到编码路径穿越特征: ${rawPath}`, 'PATH_ENCODED_TRAVERSAL');
    }
  }
}

/**
 * 判断单个文件名/路径段是否命中敏感文件或目录规则。
 * @param {string} segment
 * @returns {boolean}
 */
export function isSensitiveSegment(segment) {
  if (!segment || typeof segment !== 'string') return false;
  // 剥离 Windows NTFS 备用数据流 (ADS) 后缀及尾部点号/空格后再匹配
  const stripped = segment.split(':')[0].replace(/[. ]+$/, '');
  if (!stripped) return false;
  const lower = stripped.toLowerCase();

  if (lower === '.git') return true;
  if (lower === '.env' || lower.startsWith('.env.')) return true;
  if (lower === 'local.config.json' || lower === 'oauth-store.json') return true;
  if (
    lower === 'id_rsa' || lower.startsWith('id_rsa.')
    || lower === 'id_ed25519' || lower.startsWith('id_ed25519.')
    || lower.startsWith('id_ecdsa')
    || lower.startsWith('id_dsa')
  ) {
    return true;
  }
  if (lower.endsWith('.pem') || lower.endsWith('.key') || lower.endsWith('.p12') || lower.endsWith('.pfx')) {
    return true;
  }
  if (lower === '.npmrc' || lower === '.pypirc' || lower === '.netrc') {
    return true;
  }
  return false;
}

/**
 * 校验目标路径是否在 `allowedRoots` 白名单根目录之内，并阻止敏感文件/目录读写与任意穿越逃逸。
 * @param {string} targetPath 目标文件或目录路径
 * @param {string[]} allowedRoots 允许访问的根目录列表
 * @returns {string} 解析并校验通过后的真实规范路径
 */
export function assertAllowedPath(targetPath, allowedRoots) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    throw new SecurityError('目标路径必须为非空字符串', 'PATH_EMPTY');
  }
  if (!Array.isArray(allowedRoots) || allowedRoots.length === 0) {
    throw new SecurityError('未配置 allowedRoots 白名单目录，拒绝所有文件与命令访问', 'ALLOWED_ROOTS_EMPTY');
  }

  assertNoEncodedTraversal(targetPath);

  const canonicalTarget = resolveCanonicalWithMissingTail(targetPath);
  const compareTarget = normalizePathForCompare(canonicalTarget);

  let matchedRoot = null;
  let matchedCanonicalRoot = null;

  for (const root of allowedRoots) {
    if (typeof root !== 'string' || !root.trim()) continue;
    const canonicalRoot = resolveCanonicalWithMissingTail(root);
    const compareRoot = normalizePathForCompare(canonicalRoot);

    const rootWithSep = compareRoot.endsWith(path.sep) ? compareRoot : `${compareRoot}${path.sep}`;
    if (compareTarget === compareRoot || compareTarget.startsWith(rootWithSep)) {
      matchedRoot = compareRoot;
      matchedCanonicalRoot = canonicalRoot;
      break;
    }
  }

  if (!matchedRoot || !matchedCanonicalRoot) {
    throw new SecurityError(`路径越界：${targetPath} 不在 allowedRoots 白名单内`, 'PATH_OUTSIDE_ALLOWED_ROOTS');
  }

  // 检查相对路径各段与最终文件名是否命中敏感保护名单
  const rel = path.relative(matchedRoot, compareTarget);
  const segmentsToCheck = rel ? rel.split(/[\\/]+/).filter(Boolean) : [];
  segmentsToCheck.push(path.basename(canonicalTarget));

  for (const seg of segmentsToCheck) {
    if (isSensitiveSegment(seg)) {
      throw new SecurityError(`禁止访问受保护的敏感路径或文件: ${seg}`, 'PATH_SENSITIVE_BLOCKED');
    }
  }

  return canonicalTarget;
}

/**
 * 校验待执行 Shell 命令是否安全，拦截高危破坏性指令与自定义黑名单模式。
 * @param {string} command
 * @param {Array<string | RegExp>} [extraBlockedPatterns=[]]
 * @returns {string} 校验通过的命令字符串
 */
export function assertSafeCommand(command, extraBlockedPatterns = []) {
  if (typeof command !== 'string' || !command.trim()) {
    throw new SecurityError('命令必须为非空字符串', 'COMMAND_EMPTY');
  }
  if (command.includes('\0')) {
    throw new SecurityError('命令包含非法空字节 (NUL)', 'COMMAND_NULL_BYTE');
  }

  for (const rule of DEFAULT_BLOCKED_COMMAND_PATTERNS) {
    if (rule.regex.test(command)) {
      throw new SecurityError(`命令触发安全拦截规则 (${rule.name})`, 'COMMAND_BLOCKED');
    }
  }

  if (Array.isArray(extraBlockedPatterns)) {
    for (const pattern of extraBlockedPatterns) {
      if (!pattern) continue;
      if (pattern instanceof RegExp) {
        const re = toStatelessRegExp(pattern);
        if (re.test(command)) {
          throw new SecurityError(`命令命中自定义拦截规则 (${pattern.source})`, 'COMMAND_CUSTOM_BLOCKED');
        }
      } else if (typeof pattern === 'string' && pattern.trim()) {
        const re = getCompiledStringPattern(pattern);
        if (re.test(command)) {
          throw new SecurityError(`命令命中自定义拦截规则 (${pattern})`, 'COMMAND_CUSTOM_BLOCKED');
        }
      }
    }
  }

  return command;
}

const SECRET_ENV_LINE_RE = /^([ \t]*(?:export\s+)?[A-Z0-9_]*(?:TOKEN|SECRET|KEY|PASSWORD|PASSWD|COOKIE|AUTH|CREDENTIAL)[A-Z0-9_]*[ \t]*=[ \t]*)(.+)$/gim;
const BEARER_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const KV_SECRET_RE = /\b(token|access_token|refresh_token|client_secret|api_key|apikey|password|passwd|secret|cookie|set-cookie)\s*([=:])\s*(?:"([^"\r\n]{4,})"|'([^'\r\n]{4,})'|([^\s,;'"`]{4,}))/gi;
const JSON_SECRET_RE = /("(?:token|access_token|refresh_token|client_secret|api_key|apiKey|password|secret|cookie|authorization)"\s*:\s*")([^"\r\n]{4,})(")/gi;
const PEM_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const KNOWN_TOKEN_PREFIX_RE = /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g;

/**
 * 对文本中的敏感凭据（Bearer Token、Cookie、`.env` 键值对、私钥块、已知密钥）进行严格脱敏。
 * @param {unknown} input
 * @param {string[]} [knownSecrets=[]]
 * @returns {string}
 */
export function redactSecrets(input, knownSecrets = []) {
  if (input === undefined || input === null) return '';
  let text = typeof input === 'string' ? input : JSON.stringify(input);
  if (!text) return '';

  if (Array.isArray(knownSecrets)) {
    for (const secret of knownSecrets) {
      if (typeof secret === 'string' && secret.trim().length >= 6) {
        const trimmed = secret.trim();
        if (text.includes(trimmed)) {
          text = text.split(trimmed).join('[REDACTED]');
        }
      }
    }
  }

  text = text.replace(PEM_KEY_RE, '[REDACTED_PRIVATE_KEY]');
  text = text.replace(BEARER_RE, '$1[REDACTED]');
  text = text.replace(JSON_SECRET_RE, '$1[REDACTED]$3');
  text = text.replace(KV_SECRET_RE, '$1$2[REDACTED]');
  text = text.replace(SECRET_ENV_LINE_RE, '$1[REDACTED]');
  text = text.replace(KNOWN_TOKEN_PREFIX_RE, '[REDACTED_TOKEN]');
  return text;
}

/**
 * 递归对任意结构化载荷执行凭据脱敏，返回全新对象。
 * @template T
 * @param {T} value
 * @param {string[]} [knownSecrets=[]]
 * @returns {T}
 */
export function redactPayload(value, knownSecrets = []) {
  if (typeof value === 'string') {
    return /** @type {T} */ (redactSecrets(value, knownSecrets));
  }
  if (Array.isArray(value)) {
    return /** @type {T} */ (value.map((item) => redactPayload(item, knownSecrets)));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (/^(?:token|access_token|refresh_token|client_secret|api_key|apiKey|password|secret|cookie|authorization)$/i.test(k) && typeof v === 'string' && v.length > 0) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactPayload(v, knownSecrets);
      }
    }
    return /** @type {T} */ (out);
  }
  return value;
}

const DEFAULT_LOG_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_LOG_MAX_LINE_CHARS = 4096;

/**
 * 将 UTF-8 字符串按最大字节数安全截断，保证不会切碎多字节 UTF-8 字符。
 * @param {Buffer} buf
 * @param {number} maxBytes
 * @returns {Buffer}
 */
function sliceBufferUtf8Safe(buf, maxBytes) {
  if (buf.length <= maxBytes) return buf;
  if (maxBytes <= 0) return Buffer.alloc(0);
  let end = maxBytes;
  // 若截断点处于 UTF-8 续字节 (10xxxxxx) 上，向前回退至多字节起始位置之前
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end);
}

/**
 * 常驻进程自身直接写入脱敏日志文件（单行归一化 + 单行长度上限 + 按字节阈值滚动裁剪）。
 * 绝不依赖父进程重定向的 stdout/stderr 句柄，兼容 Windows `Win32_Process.Create` 零 stdio 启动。
 *
 * @param {string} logPath
 * @param {{
 *   level?: string,
 *   message?: unknown,
 *   knownSecrets?: string[],
 *   maxBytes?: number,
 *   keepBytes?: number,
 *   maxLineChars?: number,
 *   nowMs?: number,
 * }} [options]
 * @returns {{ written: boolean, rotated: boolean, size: number }}
 */
export function appendSanitizedLog(logPath, options = {}) {
  if (typeof logPath !== 'string' || !logPath.trim()) {
    return { written: false, rotated: false, size: 0 };
  }

  const level = String(options.level || 'INFO').trim().toUpperCase() || 'INFO';
  const knownSecrets = Array.isArray(options.knownSecrets) ? options.knownSecrets : [];
  const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0
    ? Math.floor(options.maxBytes)
    : DEFAULT_LOG_MAX_BYTES;
  const keepBytesRaw = Number.isFinite(options.keepBytes) && options.keepBytes >= 0
    ? Math.floor(options.keepBytes)
    : Math.max(256, Math.floor(maxBytes / 2));
  const keepBytes = Math.min(keepBytesRaw, maxBytes);
  const maxLineChars = Number.isFinite(options.maxLineChars) && options.maxLineChars > 0
    ? Math.floor(options.maxLineChars)
    : DEFAULT_LOG_MAX_LINE_CHARS;
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();

  const rawText = typeof options.message === 'string'
    ? options.message
    : (options.message instanceof Error ? (options.message.stack || options.message.message) : String(options.message ?? ''));
  let safeMsg = redactSecrets(rawText, knownSecrets).replace(/\r\n|\r|\n/g, ' ').trim();
  if (safeMsg.length > maxLineChars) {
    safeMsg = `${safeMsg.slice(0, maxLineChars)}...(truncated)`;
  }

  const tsIso = new Date(nowMs).toISOString();
  let lineBuf = Buffer.from(`[${tsIso}] [${level}] ${safeMsg}\n`, 'utf8');
  if (lineBuf.length > maxBytes) {
    const prefix = Buffer.from(`[${tsIso}] [${level}] `, 'utf8');
    const suffix = Buffer.from('\n', 'utf8');
    const bodyBudget = Math.max(0, maxBytes - prefix.length - suffix.length);
    const bodyBuf = sliceBufferUtf8Safe(Buffer.from(safeMsg, 'utf8'), bodyBudget);
    lineBuf = Buffer.concat([prefix, bodyBuf, suffix]);
  }

  const dir = path.dirname(logPath);
  fs.mkdirSync(dir, { recursive: true });

  let existingSize = 0;
  try {
    const stat = fs.statSync(logPath);
    if (stat.isFile()) {
      existingSize = stat.size;
    }
  } catch {
    existingSize = 0;
  }

  if (existingSize + lineBuf.length <= maxBytes) {
    fs.appendFileSync(logPath, lineBuf);
    return { written: true, rotated: false, size: existingSize + lineBuf.length };
  }

  const bannerBuf = Buffer.from(`[${tsIso}] [INFO] [log-rotated prevBytes=${existingSize}]\n`, 'utf8');
  const includeBanner = bannerBuf.length + lineBuf.length <= maxBytes;
  const headerBuf = includeBanner ? bannerBuf : Buffer.alloc(0);
  const tailBudget = Math.max(0, Math.min(keepBytes, maxBytes - lineBuf.length - headerBuf.length));

  let tailBuf = Buffer.alloc(0);
  if (existingSize > 0 && tailBudget > 0) {
    const readLen = Math.min(existingSize, tailBudget);
    const startOffset = existingSize - readLen;
    let fd = null;
    try {
      fd = fs.openSync(logPath, 'r');
      const rawTail = Buffer.allocUnsafe(readLen);
      const bytesRead = fs.readSync(fd, rawTail, 0, readLen, startOffset);
      const sliced = rawTail.subarray(0, bytesRead);
      if (startOffset === 0) {
        tailBuf = sliced;
      } else {
        const nlIdx = sliced.indexOf(0x0a);
        tailBuf = nlIdx !== -1 ? sliced.subarray(nlIdx + 1) : Buffer.alloc(0);
      }
    } catch {
      tailBuf = Buffer.alloc(0);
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

  const finalBuf = Buffer.concat([headerBuf, tailBuf, lineBuf]);
  const tmpPath = `${logPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, finalBuf);
    fs.renameSync(tmpPath, logPath);
  } catch {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // 忽略临时文件清理异常
    }
    fs.writeFileSync(logPath, finalBuf);
  }

  return { written: true, rotated: true, size: finalBuf.length };
}
