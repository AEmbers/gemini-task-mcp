import crypto from 'node:crypto';
import fs from 'node:fs';
import { writeJsonAtomic } from './config.mjs';

export const DEFAULT_SCOPE = 'mcp:tools';
export const AUTH_CODE_TTL_MS = 5 * 60 * 1000;
export const CSRF_TOKEN_TTL_MS = 10 * 60 * 1000;
export const ACCESS_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
export const REFRESH_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;

const SUPPORTED_AUTH_METHODS = new Set(['none', 'client_secret_post', 'client_secret_basic']);
const SUPPORTED_GRANT_TYPES = new Set(['authorization_code', 'refresh_token']);
const SUPPORTED_SCOPES = new Set([DEFAULT_SCOPE]);
const PKCE_VERIFIER_REGEX = /^[A-Za-z0-9\-._~]{43,128}$/;
const PKCE_CHALLENGE_REGEX = /^[A-Za-z0-9\-_]{43,128}$/;

/** 标准 OAuth 2.1 协议错误 */
export class OAuthError extends Error {
  /**
   * @param {number} statusCode
   * @param {string} error
   * @param {string} errorDescription
   */
  constructor(statusCode, error, errorDescription) {
    super(errorDescription || error);
    this.name = 'OAuthError';
    this.statusCode = statusCode;
    this.error = error;
    this.errorDescription = errorDescription || error;
  }

  toJSON() {
    return {
      error: this.error,
      error_description: this.errorDescription,
    };
  }
}

/**
 * 规范化对外访问基准源地址（去除尾斜杠）。
 * @param {string} publicOrigin
 * @returns {string}
 */
export function normalizePublicOrigin(publicOrigin) {
  if (typeof publicOrigin !== 'string' || !publicOrigin.trim()) {
    throw new OAuthError(500, 'server_error', '缺少有效的 publicOrigin');
  }
  return publicOrigin.trim().replace(/\/+$/, '');
}

/**
 * 构建 RFC 9728 OAuth 2.0 Protected Resource Metadata 文档。
 * @param {string} publicOrigin
 * @returns {object}
 */
export function buildProtectedResourceMetadata(publicOrigin) {
  const origin = normalizePublicOrigin(publicOrigin);
  return {
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    bearer_methods_supported: ['header'],
    scopes_supported: [DEFAULT_SCOPE],
  };
}

/**
 * 构建 RFC 8414 OAuth 2.0 Authorization Server Metadata 文档。
 * @param {string} publicOrigin
 * @returns {object}
 */
export function buildAuthorizationServerMetadata(publicOrigin) {
  const origin = normalizePublicOrigin(publicOrigin);
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    scopes_supported: [DEFAULT_SCOPE],
  };
}

/**
 * 计算文本的 SHA-256 摘要（Buffer）。
 * @param {string} value
 * @returns {Buffer}
 */
function sha256Buffer(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

/**
 * 计算文本的 SHA-256 十六进制摘要。
 * @param {string} value
 * @returns {string}
 */
function sha256Hex(value) {
  return sha256Buffer(value).toString('hex');
}

/**
 * 使用常量时间比对明文值与存储的 SHA-256 Hex 摘要。
 * @param {string} rawValue
 * @param {string} expectedSha256Hex
 * @returns {boolean}
 */
function verifySecretAgainstSha256Hex(rawValue, expectedSha256Hex) {
  if (typeof rawValue !== 'string' || !rawValue || typeof expectedSha256Hex !== 'string') {
    return false;
  }
  if (!/^[a-f0-9]{64}$/i.test(expectedSha256Hex)) {
    return false;
  }
  const actualDigest = sha256Buffer(rawValue);
  const expectedDigest = Buffer.from(expectedSha256Hex, 'hex');
  if (actualDigest.length !== expectedDigest.length) {
    return false;
  }
  return crypto.timingSafeEqual(actualDigest, expectedDigest);
}

/**
 * 计算 PKCE S256 挑战值：`base64url(sha256(code_verifier))`。
 * @param {string} codeVerifier
 * @returns {string}
 */
export function computePkceS256(codeVerifier) {
  return crypto.createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
}

/**
 * 常量时间校验 PKCE S256 (`code_verifier` -> `code_challenge`)。
 * @param {string} codeVerifier
 * @param {string} expectedChallenge
 * @returns {boolean}
 */
export function verifyPkceS256(codeVerifier, expectedChallenge) {
  if (typeof codeVerifier !== 'string' || !PKCE_VERIFIER_REGEX.test(codeVerifier)) {
    return false;
  }
  if (typeof expectedChallenge !== 'string' || !PKCE_CHALLENGE_REGEX.test(expectedChallenge)) {
    return false;
  }
  const actualChallenge = computePkceS256(codeVerifier);
  const actualBuf = Buffer.from(actualChallenge, 'utf8');
  const expectedBuf = Buffer.from(expectedChallenge, 'utf8');
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

/**
 * 严格校验 OAuth `redirect_uri` 安全性，防止开放重定向、XSS、Userinfo 欺骗与路径穿越。
 * 仅允许：
 * - `https://...`（无 userinfo、无 `#` fragment、无路径穿越段）
 * - `http://127.0.0.1...` / `http://localhost...` / `http://[::1]...`
 * @param {string} rawUri
 * @returns {string}
 */
export function validateRedirectUri(rawUri) {
  if (typeof rawUri !== 'string' || !rawUri || rawUri.length > 2048) {
    throw new OAuthError(400, 'invalid_redirect_uri', 'redirect_uri 必须为非空字符串');
  }
  if (/[\s\0\\]/.test(rawUri)) {
    throw new OAuthError(400, 'invalid_redirect_uri', 'redirect_uri 包含非法空白、空字节或反斜杠');
  }
  if (rawUri.includes('#')) {
    throw new OAuthError(400, 'invalid_redirect_uri', 'redirect_uri 禁止包含 fragment (#)');
  }
  if (!/^https?:\/\//i.test(rawUri)) {
    throw new OAuthError(400, 'invalid_redirect_uri', 'redirect_uri 仅支持 https:// 或回环 http:// 协议');
  }

  // 在 URL 规范化前拦截 authority userinfo (@) 与原始路径穿越特征
  const afterScheme = rawUri.replace(/^https?:\/\//i, '');
  const authorityEndIdx = afterScheme.search(/[/?]/);
  const authorityPart = authorityEndIdx === -1 ? afterScheme : afterScheme.slice(0, authorityEndIdx);
  if (!authorityPart || authorityPart.includes('@')) {
    throw new OAuthError(400, 'invalid_redirect_uri', 'redirect_uri 禁止包含 userinfo (@) 或空主机名');
  }

  const pathAndQuery = authorityEndIdx === -1 ? '' : afterScheme.slice(authorityEndIdx);
  const rawPath = pathAndQuery.split('?')[0];
  if (rawPath) {
    if (/%(?:25)?(?:2e|2f|5c)/i.test(rawPath)) {
      throw new OAuthError(400, 'invalid_redirect_uri', 'redirect_uri 路径禁止包含编码穿越或分隔符');
    }
    const rawSegments = rawPath.split('/');
    if (rawSegments.some((seg) => seg === '.' || seg === '..')) {
      throw new OAuthError(400, 'invalid_redirect_uri', 'redirect_uri 禁止包含 . 或 .. 路径穿越段');
    }
  }

  let parsed;
  try {
    parsed = new URL(rawUri);
  } catch {
    throw new OAuthError(400, 'invalid_redirect_uri', 'redirect_uri 格式不合法');
  }

  if (parsed.username || parsed.password || parsed.hash) {
    throw new OAuthError(400, 'invalid_redirect_uri', 'redirect_uri 禁止包含凭据或 fragment');
  }

  const protocol = parsed.protocol.toLowerCase();
  const hostname = parsed.hostname.toLowerCase();

  if (protocol === 'https:') {
    if (!hostname) {
      throw new OAuthError(400, 'invalid_redirect_uri', 'https redirect_uri 缺少主机名');
    }
  } else if (protocol === 'http:') {
    const isLoopback = hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
    if (!isLoopback) {
      throw new OAuthError(400, 'invalid_redirect_uri', 'http redirect_uri 仅允许 localhost / 127.0.0.1 / [::1]');
    }
  } else {
    throw new OAuthError(400, 'invalid_redirect_uri', '不支持的 redirect_uri 协议');
  }

  return rawUri;
}

/**
 * HTML 实体转义，防止授权页 XSS 注入。
 * @param {unknown} value
 * @returns {string}
 */
function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * 解析 HTTP Basic Auth 头 (`Authorization: Basic <b64>`)。
 * 按 RFC 6749 Section 2.3.1 兼容 URL 编码的 client_id 与 client_secret。
 * @param {string | undefined} authHeader
 * @returns {{ clientId: string, clientSecret: string } | null}
 */
function parseBasicAuthHeader(authHeader) {
  if (typeof authHeader !== 'string') return null;
  const match = authHeader.match(/^Basic\s+(.+)$/i);
  if (!match) return null;
  const encoded = match[1].trim();
  if (!encoded) return null;

  let decoded;
  try {
    decoded = Buffer.from(encoded, 'base64').toString('utf8');
  } catch {
    throw new OAuthError(401, 'invalid_client', '无效的 Basic 认证编码');
  }
  const colonIdx = decoded.indexOf(':');
  if (colonIdx === -1) {
    throw new OAuthError(401, 'invalid_client', 'Basic 认证凭据格式错误');
  }

  const rawId = decoded.slice(0, colonIdx);
  const rawSecret = decoded.slice(colonIdx + 1);

  const safeDecode = (val) => {
    try {
      return decodeURIComponent(val.replace(/\+/g, '%20'));
    } catch {
      return val;
    }
  };

  return {
    clientId: safeDecode(rawId),
    clientSecret: safeDecode(rawSecret),
  };
}

/**
 * 创建 OAuth 2.1 引擎与持久化管理实例。
 * @param {{ storePath: string, getConfig: () => object }} options
 */
export function createOAuthManager({ storePath, getConfig }) {
  /** 内存态 5 分钟单次消费授权码（键为 code 的 SHA-256 Hex） */
  const authCodes = new Map();
  /** 内存态 10 分钟单次消费 CSRF 会话（键为 csrfToken 的 SHA-256 Hex） */
  const csrfSessions = new Map();
  /** 基于 (storePath, mtimeMs, size) 的内存缓存，写时同步更新 */
  let storeCache = null;

  function createEmptyStore() {
    return {
      version: 1,
      clients: {},
      accessTokens: {},
      refreshTokens: {},
    };
  }

  function cloneStore(store) {
    return {
      version: 1,
      clients: { ...store.clients },
      accessTokens: { ...store.accessTokens },
      refreshTokens: { ...store.refreshTokens },
    };
  }

  function loadStore() {
    let stat;
    try {
      stat = fs.statSync(storePath);
    } catch {
      storeCache = null;
      return createEmptyStore();
    }

    if (storeCache && storeCache.mtimeMs === stat.mtimeMs && storeCache.size === stat.size) {
      return cloneStore(storeCache.store);
    }

    try {
      const raw = fs.readFileSync(storePath, 'utf8');
      if (!raw.trim()) {
        const empty = createEmptyStore();
        storeCache = { mtimeMs: stat.mtimeMs, size: stat.size, store: cloneStore(empty) };
        return empty;
      }
      const parsed = JSON.parse(raw);
      const normalized = {
        version: 1,
        clients: parsed && typeof parsed.clients === 'object' && parsed.clients ? parsed.clients : {},
        accessTokens: parsed && typeof parsed.accessTokens === 'object' && parsed.accessTokens ? parsed.accessTokens : {},
        refreshTokens: parsed && typeof parsed.refreshTokens === 'object' && parsed.refreshTokens ? parsed.refreshTokens : {},
      };
      storeCache = { mtimeMs: stat.mtimeMs, size: stat.size, store: cloneStore(normalized) };
      return normalized;
    } catch {
      storeCache = null;
      return createEmptyStore();
    }
  }

  function pruneExpiredStoreEntries(store, now = Date.now()) {
    for (const [hash, entry] of Object.entries(store.accessTokens)) {
      if (!entry || typeof entry.expires_at !== 'number' || entry.expires_at <= now) {
        delete store.accessTokens[hash];
      }
    }
    for (const [hash, entry] of Object.entries(store.refreshTokens)) {
      if (!entry || typeof entry.expires_at !== 'number' || entry.expires_at <= now) {
        delete store.refreshTokens[hash];
      }
    }
  }

  function pruneExpiredMemoryEntries(now = Date.now()) {
    for (const [code, rec] of authCodes.entries()) {
      if (!rec || rec.expiresAt <= now) authCodes.delete(code);
    }
    for (const [token, rec] of csrfSessions.entries()) {
      if (!rec || rec.expiresAt <= now) csrfSessions.delete(token);
    }
  }

  function saveStore(store) {
    pruneExpiredStoreEntries(store);
    writeJsonAtomic(storePath, store);
    try {
      const stat = fs.statSync(storePath);
      storeCache = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        store: cloneStore(store),
      };
    } catch {
      storeCache = null;
    }
  }

  /**
   * 按 client_id 查找已注册客户端（优先动态 store，其次 local.config.json 静态 oauthClients）。
   * @param {string} clientId
   * @returns {object | null}
   */
  function findClient(clientId) {
    if (typeof clientId !== 'string' || !clientId.trim()) return null;
    const store = loadStore();
    if (Object.hasOwn(store.clients, clientId) && store.clients[clientId]) {
      return {
        ...store.clients[clientId],
        source: 'dynamic',
      };
    }

    const cfg = typeof getConfig === 'function' ? getConfig() : {};
    const staticList = Array.isArray(cfg?.oauthClients) ? cfg.oauthClients : [];
    const matched = staticList.find((c) => c && c.client_id === clientId);
    if (!matched) return null;

    // 过滤并确保静态预设客户端的 redirect_uris 同样符合安全基线
    const safeUris = [];
    for (const u of Array.isArray(matched.redirect_uris) ? matched.redirect_uris : []) {
      try {
        safeUris.push(validateRedirectUri(u));
      } catch {
        // 忽略配置中的非法 URI，防止开放重定向
      }
    }

    const hasSecret = typeof matched.client_secret === 'string' && matched.client_secret.length > 0;
    const authMethod = matched.token_endpoint_auth_method
      || (hasSecret ? 'client_secret_post' : 'none');

    return {
      client_id: matched.client_id,
      client_secret_hash: hasSecret ? sha256Hex(matched.client_secret) : null,
      client_name: matched.client_name || matched.client_id,
      redirect_uris: safeUris,
      token_endpoint_auth_method: authMethod,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      scope: matched.scope || DEFAULT_SCOPE,
      source: 'static',
    };
  }

  /**
   * RFC 7591 动态客户端注册。
   * @param {object} payload
   */
  function registerClient(payload = {}) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new OAuthError(400, 'invalid_client_metadata', '注册请求体必须为 JSON 对象');
    }

    const rawRedirectUris = payload.redirect_uris;
    if (!Array.isArray(rawRedirectUris) || rawRedirectUris.length === 0 || rawRedirectUris.length > 20) {
      throw new OAuthError(400, 'invalid_redirect_uri', 'redirect_uris 必须为 1~20 个有效回调 URI 的数组');
    }

    const validatedUris = [];
    const seen = new Set();
    for (const uri of rawRedirectUris) {
      const checked = validateRedirectUri(uri);
      if (!seen.has(checked)) {
        seen.add(checked);
        validatedUris.push(checked);
      }
    }

    const authMethod = payload.token_endpoint_auth_method === undefined
      ? 'client_secret_post'
      : String(payload.token_endpoint_auth_method).trim();
    if (!SUPPORTED_AUTH_METHODS.has(authMethod)) {
      throw new OAuthError(
        400,
        'invalid_client_metadata',
        `不支持的 token_endpoint_auth_method: ${authMethod}`,
      );
    }

    const grantTypes = payload.grant_types === undefined
      ? ['authorization_code', 'refresh_token']
      : payload.grant_types;
    if (!Array.isArray(grantTypes) || grantTypes.length === 0 || grantTypes.some((g) => !SUPPORTED_GRANT_TYPES.has(g))) {
      throw new OAuthError(400, 'invalid_client_metadata', 'grant_types 仅支持 authorization_code 与 refresh_token');
    }

    const responseTypes = payload.response_types === undefined ? ['code'] : payload.response_types;
    if (!Array.isArray(responseTypes) || !responseTypes.includes('code') || responseTypes.some((r) => r !== 'code')) {
      throw new OAuthError(400, 'invalid_client_metadata', 'response_types 仅支持 ["code"]');
    }

    const clientName = typeof payload.client_name === 'string' && payload.client_name.trim()
      ? payload.client_name.trim().slice(0, 120)
      : 'MCP Client';

    const clientId = `guw_cli_${crypto.randomBytes(12).toString('hex')}`;
    const issuedAt = Math.floor(Date.now() / 1000);
    const hasSecret = authMethod !== 'none';
    const clientSecret = hasSecret ? `guw_sec_${crypto.randomBytes(24).toString('hex')}` : undefined;

    const record = {
      client_id: clientId,
      client_secret_hash: clientSecret ? sha256Hex(clientSecret) : null,
      client_name: clientName,
      redirect_uris: validatedUris,
      token_endpoint_auth_method: authMethod,
      grant_types: [...grantTypes],
      response_types: [...responseTypes],
      scope: DEFAULT_SCOPE,
      client_id_issued_at: issuedAt,
    };

    const store = loadStore();
    store.clients[clientId] = record;
    saveStore(store);

    return {
      client_id: clientId,
      ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
      client_id_issued_at: issuedAt,
      client_name: clientName,
      redirect_uris: validatedUris,
      token_endpoint_auth_method: authMethod,
      grant_types: record.grant_types,
      response_types: record.response_types,
      scope: record.scope,
    };
  }

  /**
   * 校验授权端点入参（先校验 client_id 与精确匹配的 redirect_uri，再校验 response_type 与 PKCE）。
   * @param {Record<string, string | undefined>} rawParams
   */
  function validateAuthorizeParams(rawParams) {
    const clientId = typeof rawParams.client_id === 'string' ? rawParams.client_id.trim() : '';
    const client = findClient(clientId);
    if (!client) {
      throw new OAuthError(400, 'invalid_client', '未知或未注册的 client_id');
    }

    const redirectUri = typeof rawParams.redirect_uri === 'string' ? rawParams.redirect_uri : '';
    if (!redirectUri) {
      throw new OAuthError(400, 'invalid_redirect_uri', '缺少 redirect_uri 参数');
    }
    validateRedirectUri(redirectUri);

    // 严格精确字符串匹配（防开放重定向）
    const exactMatch = client.redirect_uris.some((registered) => registered === redirectUri);
    if (!exactMatch) {
      throw new OAuthError(400, 'invalid_redirect_uri', 'redirect_uri 与客户端注册列表不匹配');
    }

    const responseType = typeof rawParams.response_type === 'string' ? rawParams.response_type.trim() : '';
    if (responseType !== 'code') {
      throw new OAuthError(400, 'unsupported_response_type', 'response_type 必须为 code');
    }

    const codeChallenge = typeof rawParams.code_challenge === 'string' ? rawParams.code_challenge.trim() : '';
    const codeChallengeMethod = typeof rawParams.code_challenge_method === 'string'
      ? rawParams.code_challenge_method.trim()
      : '';

    if (codeChallenge) {
      if (codeChallengeMethod !== 'S256') {
        throw new OAuthError(400, 'invalid_request', 'PKCE code_challenge_method 必须为 S256');
      }
      if (!PKCE_CHALLENGE_REGEX.test(codeChallenge)) {
        throw new OAuthError(400, 'invalid_request', 'code_challenge 格式不合法');
      }
    } else {
      if (codeChallengeMethod) {
        throw new OAuthError(400, 'invalid_request', '提供 code_challenge_method 时必须同时提供 code_challenge');
      }
      if (client.token_endpoint_auth_method === 'none') {
        throw new OAuthError(400, 'invalid_request', '公共客户端必须启用 PKCE (S256 code_challenge)');
      }
    }

    const state = typeof rawParams.state === 'string' ? rawParams.state : '';
    const rawScope = typeof rawParams.scope === 'string' ? rawParams.scope.trim() : '';
    let normalizedScope = DEFAULT_SCOPE;
    if (rawScope) {
      const scopeTokens = rawScope.split(/\s+/).filter(Boolean);
      for (const token of scopeTokens) {
        if (!SUPPORTED_SCOPES.has(token)) {
          throw new OAuthError(400, 'invalid_scope', `不支持的 scope: ${token}`);
        }
      }
      normalizedScope = Array.from(new Set(scopeTokens)).join(' ');
    }

    return {
      client,
      client_id: client.client_id,
      redirect_uri: redirectUri,
      response_type: 'code',
      code_challenge: codeChallenge,
      code_challenge_method: codeChallenge ? 'S256' : '',
      state,
      scope: normalizedScope,
    };
  }

  /**
   * 为 `GET /oauth/authorize` 签发 CSRF 会话并生成中文授权确认 HTML 页面。
   * @param {Record<string, string | undefined>} queryParams
   * @param {string} bridgeDisplayName
   * @returns {{ html: string, csrfToken: string }}
   */
  function renderAuthorizePage(queryParams, bridgeDisplayName = 'Gemineko Local Bridge') {
    pruneExpiredMemoryEntries();
    const validated = validateAuthorizeParams(queryParams);
    const csrfToken = crypto.randomBytes(24).toString('base64url');
    const csrfKey = sha256Hex(csrfToken);

    csrfSessions.set(csrfKey, {
      client_id: validated.client_id,
      redirect_uri: validated.redirect_uri,
      code_challenge: validated.code_challenge,
      code_challenge_method: validated.code_challenge_method,
      state: validated.state,
      scope: validated.scope,
      expiresAt: Date.now() + CSRF_TOKEN_TTL_MS,
    });

    let redirectOrigin = validated.redirect_uri;
    try {
      redirectOrigin = new URL(validated.redirect_uri).origin;
    } catch {
      // 保留完整文本
    }

    const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>授权访问 - ${escapeHtml(bridgeDisplayName)}</title>
  <style>
    :root { color-scheme: light dark; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      font-family: system-ui, -apple-system, "Segoe UI", Roboto, "Microsoft YaHei", sans-serif;
      background: #0f172a;
      color: #e2e8f0;
      padding: 20px;
    }
    .card {
      width: 100%;
      max-width: 460px;
      background: #1e293b;
      border: 1px solid #334155;
      border-radius: 14px;
      padding: 24px;
      box-shadow: 0 20px 45px rgba(0, 0, 0, 0.35);
    }
    h1 { margin: 0 0 8px; font-size: 20px; color: #f8fafc; }
    .sub { margin: 0 0 18px; font-size: 13px; color: #94a3b8; line-height: 1.5; }
    .box {
      background: #0f172a;
      border: 1px solid #334155;
      border-radius: 10px;
      padding: 14px;
      margin-bottom: 18px;
      font-size: 13px;
      line-height: 1.6;
    }
    .row { display: flex; justify-content: space-between; gap: 12px; margin-bottom: 6px; }
    .row:last-child { margin-bottom: 0; }
    .label { color: #94a3b8; flex-shrink: 0; }
    .value { color: #f1f5f9; word-break: break-all; text-align: right; font-weight: 500; }
    .actions { display: flex; gap: 10px; }
    button {
      flex: 1;
      border: 0;
      border-radius: 9px;
      padding: 11px 16px;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
    }
    .btn-allow { background: #3b82f6; color: #fff; }
    .btn-allow:hover { background: #2563eb; }
    .btn-deny { background: #334155; color: #e2e8f0; }
    .btn-deny:hover { background: #475569; }
  </style>
</head>
<body>
  <main class="card">
    <h1>授权连接到 ${escapeHtml(bridgeDisplayName)}</h1>
    <p class="sub">外部应用请求通过 MCP OAuth 2.1 访问本机受控工作区 Bridge，请核对应用信息后确认授权。</p>
    <div class="box">
      <div class="row"><span class="label">请求应用</span><span class="value">${escapeHtml(validated.client.client_name || validated.client_id)}</span></div>
      <div class="row"><span class="label">客户端 ID</span><span class="value">${escapeHtml(validated.client_id)}</span></div>
      <div class="row"><span class="label">回调域</span><span class="value">${escapeHtml(redirectOrigin)}</span></div>
      <div class="row"><span class="label">申请作用域</span><span class="value">${escapeHtml(validated.scope)}</span></div>
      <div class="row"><span class="label">PKCE 校验</span><span class="value">${validated.code_challenge ? 'S256 已启用' : '未启用'}</span></div>
    </div>
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}">
      <input type="hidden" name="client_id" value="${escapeHtml(validated.client_id)}">
      <input type="hidden" name="redirect_uri" value="${escapeHtml(validated.redirect_uri)}">
      <input type="hidden" name="response_type" value="code">
      <input type="hidden" name="scope" value="${escapeHtml(validated.scope)}">
      <input type="hidden" name="state" value="${escapeHtml(validated.state)}">
      <input type="hidden" name="code_challenge" value="${escapeHtml(validated.code_challenge)}">
      <input type="hidden" name="code_challenge_method" value="${escapeHtml(validated.code_challenge_method)}">
      <div class="actions">
        <button class="btn-deny" type="submit" name="decision" value="deny">拒绝</button>
        <button class="btn-allow" type="submit" name="decision" value="approve">允许授权</button>
      </div>
    </form>
  </main>
</body>
</html>`;

    return { html, csrfToken };
  }

  /**
   * 处理 `POST /oauth/authorize` 授权确认并签发 5 分钟单次消费授权码。
   * @param {Record<string, string | undefined>} formParams
   * @returns {{ approved: boolean, code?: string, redirectTo: string }}
   */
  function submitAuthorization(formParams = {}) {
    pruneExpiredMemoryEntries();
    const csrfToken = typeof formParams.csrf_token === 'string' ? formParams.csrf_token.trim() : '';
    if (!csrfToken) {
      throw new OAuthError(400, 'invalid_request', '缺少 csrf_token');
    }

    // O(1) 定位并立刻消费删除，确保 CSRF token 严格单次使用
    const csrfDigest = sha256Buffer(csrfToken);
    const csrfKey = csrfDigest.toString('hex');
    const session = csrfSessions.get(csrfKey);
    if (!session) {
      throw new OAuthError(400, 'invalid_request', 'csrf_token 无效或已失效，请重新发起授权');
    }
    csrfSessions.delete(csrfKey);

    if (!crypto.timingSafeEqual(csrfDigest, Buffer.from(csrfKey, 'hex')) || session.expiresAt <= Date.now()) {
      throw new OAuthError(400, 'invalid_request', '授权会话已过期，请刷新重试');
    }

    // 二次校验表单字段必须与 GET 阶段绑定的会话参数完全一致（含 scope）
    const validated = validateAuthorizeParams(formParams);
    if (
      validated.client_id !== session.client_id
      || validated.redirect_uri !== session.redirect_uri
      || validated.code_challenge !== session.code_challenge
      || validated.code_challenge_method !== session.code_challenge_method
      || validated.state !== session.state
      || validated.scope !== session.scope
    ) {
      throw new OAuthError(400, 'invalid_request', '授权参数与初始会话不一致');
    }

    const redirectTarget = new URL(validated.redirect_uri);
    const decision = typeof formParams.decision === 'string' ? formParams.decision.trim().toLowerCase() : 'approve';

    if (decision === 'deny') {
      redirectTarget.searchParams.set('error', 'access_denied');
      if (validated.state) {
        redirectTarget.searchParams.set('state', validated.state);
      }
      return {
        approved: false,
        redirectTo: redirectTarget.toString(),
      };
    }

    const code = `guw_code_${crypto.randomBytes(24).toString('base64url')}`;
    authCodes.set(sha256Hex(code), {
      client_id: validated.client_id,
      redirect_uri: validated.redirect_uri,
      code_challenge: validated.code_challenge,
      code_challenge_method: validated.code_challenge_method,
      scope: validated.scope,
      expiresAt: Date.now() + AUTH_CODE_TTL_MS,
    });

    redirectTarget.searchParams.set('code', code);
    if (validated.state) {
      redirectTarget.searchParams.set('state', validated.state);
    }

    return {
      approved: true,
      code,
      redirectTo: redirectTarget.toString(),
    };
  }

  /**
   * 校验 `/oauth/token` 的客户端认证凭据（支持 Basic、Post 与 None）。
   * @param {string | undefined} authHeader
   * @param {Record<string, string | undefined>} body
   * @returns {object}
   */
  function authenticateTokenClient(authHeader, body) {
    const basic = parseBasicAuthHeader(authHeader);
    const bodyClientId = typeof body.client_id === 'string' ? body.client_id.trim() : '';
    const bodyClientSecret = typeof body.client_secret === 'string' ? body.client_secret : '';

    if (basic && bodyClientSecret) {
      throw new OAuthError(400, 'invalid_request', '禁止同时在 Basic 请求头与请求体中传递客户端密钥');
    }
    if (basic && bodyClientId && basic.clientId !== bodyClientId) {
      throw new OAuthError(400, 'invalid_request', 'Basic 请求头与请求体 client_id 不一致');
    }

    const clientId = basic ? basic.clientId : bodyClientId;
    const clientSecret = basic ? basic.clientSecret : bodyClientSecret;

    if (!clientId) {
      throw new OAuthError(401, 'invalid_client', '缺少 client_id');
    }

    const client = findClient(clientId);
    if (!client) {
      throw new OAuthError(401, 'invalid_client', '无效的客户端凭据');
    }

    if (client.client_secret_hash) {
      if (!clientSecret || !verifySecretAgainstSha256Hex(clientSecret, client.client_secret_hash)) {
        throw new OAuthError(401, 'invalid_client', 'client_secret 校验失败');
      }
    } else if (clientSecret) {
      throw new OAuthError(401, 'invalid_client', '公共客户端不接受 client_secret');
    }

    return client;
  }

  /**
   * 签发并持久化 Access Token 与 Refresh Token。
   * @param {string} clientId
   * @param {string} scope
   * @param {object} [existingStore]
   */
  function issueTokenPair(clientId, scope, existingStore) {
    const store = existingStore || loadStore();
    const now = Date.now();
    const accessToken = `guw_at_${crypto.randomBytes(32).toString('base64url')}`;
    const refreshToken = `guw_rt_${crypto.randomBytes(32).toString('base64url')}`;

    const accessHash = sha256Hex(accessToken);
    const refreshHash = sha256Hex(refreshToken);

    store.accessTokens[accessHash] = {
      client_id: clientId,
      scope: scope || DEFAULT_SCOPE,
      created_at: now,
      expires_at: now + ACCESS_TOKEN_TTL_SECONDS * 1000,
    };

    store.refreshTokens[refreshHash] = {
      client_id: clientId,
      scope: scope || DEFAULT_SCOPE,
      created_at: now,
      expires_at: now + REFRESH_TOKEN_TTL_MS,
    };

    saveStore(store);

    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      refresh_token: refreshToken,
      scope: scope || DEFAULT_SCOPE,
    };
  }

  /**
   * 处理 `POST /oauth/token` 令牌签发与刷新请求。
   * @param {{ authHeader?: string, body: Record<string, string | undefined> }} params
   */
  function exchangeToken({ authHeader, body = {} }) {
    pruneExpiredMemoryEntries();
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new OAuthError(400, 'invalid_request', '请求体格式错误');
    }

    const client = authenticateTokenClient(authHeader, body);
    const grantType = typeof body.grant_type === 'string' ? body.grant_type.trim() : '';

    if (grantType === 'authorization_code') {
      const code = typeof body.code === 'string' ? body.code.trim() : '';
      const redirectUri = typeof body.redirect_uri === 'string' ? body.redirect_uri : '';
      const codeVerifier = typeof body.code_verifier === 'string' ? body.code_verifier : '';

      if (!code) {
        throw new OAuthError(400, 'invalid_request', '缺少授权码 code');
      }

      // O(1) 定位并立刻消费删除授权码，严格防重放与暴力探测
      const codeDigest = sha256Buffer(code);
      const codeKey = codeDigest.toString('hex');
      const codeRecord = authCodes.get(codeKey);
      if (!codeRecord) {
        throw new OAuthError(400, 'invalid_grant', '授权码无效或已消费');
      }
      authCodes.delete(codeKey);

      if (!crypto.timingSafeEqual(codeDigest, Buffer.from(codeKey, 'hex')) || codeRecord.expiresAt <= Date.now()) {
        throw new OAuthError(400, 'invalid_grant', '授权码已过期');
      }

      if (codeRecord.client_id !== client.client_id) {
        throw new OAuthError(400, 'invalid_grant', '授权码与 client_id 不匹配');
      }

      if (!redirectUri || redirectUri !== codeRecord.redirect_uri) {
        throw new OAuthError(400, 'invalid_grant', 'redirect_uri 与授权阶段不一致');
      }

      if (codeRecord.code_challenge) {
        if (!verifyPkceS256(codeVerifier, codeRecord.code_challenge)) {
          throw new OAuthError(400, 'invalid_grant', 'PKCE code_verifier 校验失败');
        }
      }

      return issueTokenPair(client.client_id, codeRecord.scope);
    }

    if (grantType === 'refresh_token') {
      const refreshToken = typeof body.refresh_token === 'string' ? body.refresh_token.trim() : '';
      if (!refreshToken) {
        throw new OAuthError(400, 'invalid_request', '缺少 refresh_token');
      }

      const store = loadStore();
      const now = Date.now();
      const rtDigest = sha256Buffer(refreshToken);
      const rtHash = rtDigest.toString('hex');
      const matchedEntry = Object.hasOwn(store.refreshTokens, rtHash) ? store.refreshTokens[rtHash] : null;

      if (
        !matchedEntry
        || !crypto.timingSafeEqual(rtDigest, Buffer.from(rtHash, 'hex'))
        || typeof matchedEntry.expires_at !== 'number'
        || matchedEntry.expires_at <= now
      ) {
        throw new OAuthError(400, 'invalid_grant', 'refresh_token 无效或已过期');
      }

      if (matchedEntry.client_id !== client.client_id) {
        throw new OAuthError(400, 'invalid_grant', 'refresh_token 与 client_id 不匹配');
      }

      // 轮换刷新令牌：作废旧 refresh_token，签发新令牌对
      delete store.refreshTokens[rtHash];
      return issueTokenPair(client.client_id, matchedEntry.scope, store);
    }

    throw new OAuthError(400, 'unsupported_grant_type', `不支持的 grant_type: ${grantType || '(empty)'}`);
  }

  /**
   * 使用常量时间比对校验未过期 OAuth `access_token`（O(1) 哈希索引 + timingSafeEqual）。
   * @param {string} rawBearer
   * @returns {boolean}
   */
  function verifyAccessToken(rawBearer) {
    if (typeof rawBearer !== 'string' || !rawBearer) return false;
    const store = loadStore();
    const now = Date.now();
    const tokenDigest = sha256Buffer(rawBearer);
    const tokenHash = tokenDigest.toString('hex');
    const entry = Object.hasOwn(store.accessTokens, tokenHash) ? store.accessTokens[tokenHash] : null;
    if (!entry) return false;
    if (!crypto.timingSafeEqual(tokenDigest, Buffer.from(tokenHash, 'hex'))) return false;
    return typeof entry.expires_at === 'number' && entry.expires_at > now;
  }

  return {
    storePath,
    findClient,
    registerClient,
    validateAuthorizeParams,
    renderAuthorizePage,
    submitAuthorization,
    exchangeToken,
    verifyAccessToken,
  };
}
