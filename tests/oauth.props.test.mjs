import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  buildAuthorizationServerMetadata,
  buildProtectedResourceMetadata,
  computePkceS256,
  createOAuthManager,
  DEFAULT_SCOPE,
  OAuthError,
  validateRedirectUri,
  verifyPkceS256,
} from '../src/bridge/oauth.mjs';
import { createBridgeServer } from '../src/bridge/server.mjs';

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

function randomVerifier(rng, len) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';
  let out = '';
  for (let i = 0; i < len; i += 1) {
    out += alphabet[Math.floor(rng() * alphabet.length)];
  }
  return out;
}

function randomSlug(rng, minLen = 4, maxLen = 10) {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const len = minLen + Math.floor(rng() * (maxLen - minLen + 1));
  let out = '';
  for (let i = 0; i < len; i += 1) {
    out += chars[Math.floor(rng() * chars.length)];
  }
  return out;
}

function mutateSingleByte(str, rng) {
  const idx = Math.floor(rng() * str.length);
  const orig = str[idx];
  const candidates = ['A', 'B', 'z', '0', '-', '_'].filter((c) => c !== orig);
  const replacement = pick(rng, candidates);
  return `${str.slice(0, idx)}${replacement}${str.slice(idx + 1)}`;
}

describe('OAuth 2.1 属性测试与协议闭环验证 (oauth.props)', () => {
  let tempRoot;
  let storePath;
  let staticClients;
  let manager;

  before(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'guw-oauth-props-'));
    storePath = path.join(tempRoot, '.local', 'oauth-store.json');
    staticClients = [
      {
        client_id: 'static-gemini-client',
        client_secret: 'static-gemini-secret-xyz',
        client_name: 'Gemini Web Manual Client',
        redirect_uris: ['https://gemini.google.com/oauth/callback'],
        token_endpoint_auth_method: 'client_secret_post',
      },
    ];
    manager = createOAuthManager({
      storePath,
      getConfig: () => ({ oauthClients: staticClients }),
    });
  });

  after(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('属性 1（130 组）：PKCE S256 合法 verifier 必通过，任意 1 字节篡改及非 S256 方法必拒绝', () => {
    const seed = 20261220;
    const rng = createRng(seed);

    const client = manager.registerClient({
      client_name: 'PKCE Props Client',
      redirect_uris: ['https://gemini.google.com/oauth/cb'],
      token_endpoint_auth_method: 'none',
    });

    for (let i = 0; i < 130; i += 1) {
      const len = 43 + Math.floor(rng() * (128 - 43 + 1));
      const verifier = randomVerifier(rng, len);
      const challenge = computePkceS256(verifier);

      assert.equal(
        verifyPkceS256(verifier, challenge),
        true,
        `seed=${seed} case=${i} 合法 PKCE verifier 未通过校验: len=${len}`,
      );

      const tamperedVerifier = mutateSingleByte(verifier, rng);
      assert.equal(
        verifyPkceS256(tamperedVerifier, challenge),
        false,
        `seed=${seed} case=${i} 篡改 verifier 后竟然通过校验: verifier=${verifier}`,
      );

      const tamperedChallenge = mutateSingleByte(challenge, rng);
      assert.equal(
        verifyPkceS256(verifier, tamperedChallenge),
        false,
        `seed=${seed} case=${i} 篡改 challenge 后竟然通过校验: challenge=${challenge}`,
      );

      // 非 S256 方法在授权参数阶段必被拒绝
      assert.throws(
        () => manager.validateAuthorizeParams({
          client_id: client.client_id,
          redirect_uri: 'https://gemini.google.com/oauth/cb',
          response_type: 'code',
          code_challenge: challenge,
          code_challenge_method: pick(rng, ['plain', 'S512', '']),
        }),
        (err) => err instanceof OAuthError && err.error === 'invalid_request',
        `seed=${seed} case=${i} 非 S256 方法未被拦截`,
      );
    }
  });

  it('属性 2（140 组）：redirect_uri 开放重定向防御，拦截非注册/非https/fragment/userinfo/路径穿越变体', () => {
    const seed = 20261221;
    const rng = createRng(seed);

    const registeredUri = 'https://app.example.com/oauth/callback';
    const client = manager.registerClient({
      client_name: 'Redirect Defense Client',
      redirect_uris: [registeredUri, 'http://127.0.0.1:49152/callback', 'http://localhost:3000/cb'],
      token_endpoint_auth_method: 'none',
    });

    for (let i = 0; i < 140; i += 1) {
      const slug = randomSlug(rng);
      const mode = i % 7;
      let evilUri;

      if (mode === 0) {
        // 非 https 外域
        evilUri = `http://${slug}.evil.com/oauth/callback`;
      } else if (mode === 1) {
        // 含 fragment (#)
        evilUri = `${registeredUri}#access_token=${slug}`;
      } else if (mode === 2) {
        // 含 userinfo (@) 欺骗
        evilUri = `https://app.example.com@${slug}.evil.com/oauth/callback`;
      } else if (mode === 3) {
        // 路径穿越（明文与编码）
        const hop = pick(rng, ['..', '%2e%2e', '%2E%2E', '%252e%252e']);
        evilUri = `https://app.example.com/oauth/${hop}/${slug}`;
      } else if (mode === 4) {
        // 危险协议
        evilUri = pick(rng, [
          `javascript:alert('${slug}')`,
          `data:text/html,<script>${slug}</script>`,
          `file:///C:/Users/${slug}`,
          `ftp://example.com/${slug}`,
        ]);
      } else if (mode === 5) {
        // localhost 伪造前缀与非回环 IP
        evilUri = pick(rng, [
          `http://localhost.evil.com/${slug}`,
          `http://127.0.0.2:3000/${slug}`,
          `http://192.168.1.10/${slug}`,
        ]);
      } else {
        // 合法 https 但未注册或追加子路径/参数（精确匹配防线）
        evilUri = pick(rng, [
          `${registeredUri}/${slug}`,
          `${registeredUri}?next=https://evil.com/${slug}`,
          `https://evil.com/${slug}`,
        ]);
      }

      if (mode !== 6) {
        assert.throws(
          () => validateRedirectUri(evilUri),
          (err) => err instanceof OAuthError && err.error === 'invalid_redirect_uri',
          `seed=${seed} case=${i} mode=${mode} 危险 URI 未被 validateRedirectUri 拦截: ${evilUri}`,
        );
      }

      assert.throws(
        () => manager.validateAuthorizeParams({
          client_id: client.client_id,
          redirect_uri: evilUri,
          response_type: 'code',
        }),
        (err) => err instanceof OAuthError && err.error === 'invalid_redirect_uri',
        `seed=${seed} case=${i} mode=${mode} 非注册 URI 未被授权端点拦截: ${evilUri}`,
      );
    }
  });

  it('属性 3（120 组）：authorization_code 单次消费防重放与 client_id 绑定校验', () => {
    const seed = 20261222;
    const rng = createRng(seed);

    const clientA = manager.registerClient({
      client_name: 'Client A',
      redirect_uris: ['https://a.example.com/cb'],
      token_endpoint_auth_method: 'client_secret_post',
    });
    const clientB = manager.registerClient({
      client_name: 'Client B',
      redirect_uris: ['https://b.example.com/cb'],
      token_endpoint_auth_method: 'client_secret_post',
    });

    for (let i = 0; i < 120; i += 1) {
      const verifier = randomVerifier(rng, 48);
      const challenge = computePkceS256(verifier);
      const state = `st_${randomSlug(rng)}_${i}`;

      const { csrfToken } = manager.renderAuthorizePage({
        client_id: clientA.client_id,
        redirect_uri: 'https://a.example.com/cb',
        response_type: 'code',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state,
      });

      const submitted = manager.submitAuthorization({
        csrf_token: csrfToken,
        client_id: clientA.client_id,
        redirect_uri: 'https://a.example.com/cb',
        response_type: 'code',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state,
        decision: 'approve',
      });
      assert.equal(submitted.approved, true);
      assert.ok(submitted.code);

      if (i % 2 === 0) {
        // 偶数轮：Client B 尝试劫持 Client A 的授权码 -> 必拒绝且立即消费作废
        assert.throws(
          () => manager.exchangeToken({
            body: {
              grant_type: 'authorization_code',
              code: submitted.code,
              client_id: clientB.client_id,
              client_secret: clientB.client_secret,
              redirect_uri: 'https://a.example.com/cb',
              code_verifier: verifier,
            },
          }),
          (err) => err instanceof OAuthError && err.error === 'invalid_grant',
          `seed=${seed} case=${i} 跨客户端劫持授权码未被阻止`,
        );

        // 随后原 Client A 再拿同一 code 兑换也应失效（已消费即焚）
        assert.throws(
          () => manager.exchangeToken({
            body: {
              grant_type: 'authorization_code',
              code: submitted.code,
              client_id: clientA.client_id,
              client_secret: clientA.client_secret,
              redirect_uri: 'https://a.example.com/cb',
              code_verifier: verifier,
            },
          }),
          (err) => err instanceof OAuthError && err.error === 'invalid_grant',
          `seed=${seed} case=${i} 被劫持探测后的授权码未作废`,
        );
      } else {
        // 奇数轮：Client A 首次成功兑换，二次重放必拒绝
        const tokens = manager.exchangeToken({
          body: {
            grant_type: 'authorization_code',
            code: submitted.code,
            client_id: clientA.client_id,
            client_secret: clientA.client_secret,
            redirect_uri: 'https://a.example.com/cb',
            code_verifier: verifier,
          },
        });
        assert.equal(tokens.token_type, 'Bearer');
        assert.equal(manager.verifyAccessToken(tokens.access_token), true);

        assert.throws(
          () => manager.exchangeToken({
            body: {
              grant_type: 'authorization_code',
              code: submitted.code,
              client_id: clientA.client_id,
              client_secret: clientA.client_secret,
              redirect_uri: 'https://a.example.com/cb',
              code_verifier: verifier,
            },
          }),
          (err) => err instanceof OAuthError && err.error === 'invalid_grant',
          `seed=${seed} case=${i} 授权码重放攻击未被拒绝`,
        );
      }
    }
  });

  it('元数据构建函数与静态预设 oauthClients (Basic Auth) + Refresh Token 轮换正确性', () => {
    const prm = buildProtectedResourceMetadata('https://bridge.example.com/');
    assert.deepEqual(prm, {
      resource: 'https://bridge.example.com/mcp',
      authorization_servers: ['https://bridge.example.com'],
      bearer_methods_supported: ['header'],
      scopes_supported: ['mcp:tools'],
    });

    const asm = buildAuthorizationServerMetadata('https://bridge.example.com///');
    assert.equal(asm.issuer, 'https://bridge.example.com');
    assert.equal(asm.authorization_endpoint, 'https://bridge.example.com/oauth/authorize');
    assert.equal(asm.token_endpoint, 'https://bridge.example.com/oauth/token');
    assert.equal(asm.registration_endpoint, 'https://bridge.example.com/oauth/register');
    assert.deepEqual(asm.code_challenge_methods_supported, ['S256']);

    const { csrfToken } = manager.renderAuthorizePage({
      client_id: 'static-gemini-client',
      redirect_uri: 'https://gemini.google.com/oauth/callback',
      response_type: 'code',
      state: 'manual-state',
    });
    const { code } = manager.submitAuthorization({
      csrf_token: csrfToken,
      client_id: 'static-gemini-client',
      redirect_uri: 'https://gemini.google.com/oauth/callback',
      response_type: 'code',
      state: 'manual-state',
      decision: 'approve',
    });

    const basicHeader = `Basic ${Buffer.from('static-gemini-client:static-gemini-secret-xyz', 'utf8').toString('base64')}`;
    const issued = manager.exchangeToken({
      authHeader: basicHeader,
      body: {
        grant_type: 'authorization_code',
        code,
        redirect_uri: 'https://gemini.google.com/oauth/callback',
      },
    });
    assert.equal(manager.verifyAccessToken(issued.access_token), true);

    // Refresh Token 轮换
    const refreshed = manager.exchangeToken({
      authHeader: basicHeader,
      body: {
        grant_type: 'refresh_token',
        refresh_token: issued.refresh_token,
      },
    });
    assert.notEqual(refreshed.access_token, issued.access_token);
    assert.notEqual(refreshed.refresh_token, issued.refresh_token);
    assert.equal(manager.verifyAccessToken(refreshed.access_token), true);

    // 旧 Refresh Token 失效
    assert.throws(
      () => manager.exchangeToken({
        authHeader: basicHeader,
        body: {
          grant_type: 'refresh_token',
          refresh_token: issued.refresh_token,
        },
      }),
      (err) => err instanceof OAuthError && err.error === 'invalid_grant',
    );
  });

  it('P3（120 组）：OAuth scope 白名单/POST 一致性 & PKCE 降级防护', () => {
    const seed = 20261233;
    const rng = createRng(seed);
    const publicClient = manager.registerClient({
      client_name: 'Public PKCE Enforce Client',
      redirect_uris: ['https://public.example.com/cb'],
      token_endpoint_auth_method: 'none',
    });
    const confidentialClient = manager.registerClient({
      client_name: 'Confidential Client',
      redirect_uris: ['https://conf.example.com/cb'],
      token_endpoint_auth_method: 'client_secret_post',
    });

    const evilScopes = [
      'mcp:tools:admin',
      'evil mcp:tools',
      'mcp:tools admin',
      'admin',
      'read write',
      'mcp:tool',
      'root:*',
    ];

    for (let i = 0; i < 120; i += 1) {
      const verifier = randomVerifier(rng, 48);
      const challenge = computePkceS256(verifier);

      // 1) 越权或包含非白名单令牌的 scope 必须抛出 invalid_scope
      const badScope = `${pick(rng, evilScopes)} ${randomSlug(rng, 3, 5)}`;
      assert.throws(
        () => manager.validateAuthorizeParams({
          client_id: publicClient.client_id,
          redirect_uri: 'https://public.example.com/cb',
          response_type: 'code',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          scope: badScope,
        }),
        (err) => err instanceof OAuthError && err.statusCode === 400 && err.error === 'invalid_scope',
        `seed=${seed} case=${i} 越权 scope 未被拒绝: ${badScope}`,
      );

      // 2) 公共客户端缺失 code_challenge，或传了 code_challenge_method 但缺失 code_challenge，必被拒绝
      assert.throws(
        () => manager.validateAuthorizeParams({
          client_id: publicClient.client_id,
          redirect_uri: 'https://public.example.com/cb',
          response_type: 'code',
          scope: DEFAULT_SCOPE,
        }),
        (err) => err instanceof OAuthError && err.statusCode === 400 && err.error === 'invalid_request',
        `seed=${seed} case=${i} 公共客户端缺失 PKCE 未被拒绝`,
      );

      assert.throws(
        () => manager.validateAuthorizeParams({
          client_id: confidentialClient.client_id,
          redirect_uri: 'https://conf.example.com/cb',
          response_type: 'code',
          code_challenge_method: pick(rng, ['S256', 'plain']),
          code_challenge: '',
          scope: DEFAULT_SCOPE,
        }),
        (err) => err instanceof OAuthError && err.statusCode === 400 && err.error === 'invalid_request',
        `seed=${seed} case=${i} 空 code_challenge 带 method 未被拒绝`,
      );

      // 3) POST 表单阶段篡改 scope 或 state 必须被拒绝
      const state = `st_${randomSlug(rng)}_${i}`;
      const { csrfToken } = manager.renderAuthorizePage({
        client_id: publicClient.client_id,
        redirect_uri: 'https://public.example.com/cb',
        response_type: 'code',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state,
      });

      assert.throws(
        () => manager.submitAuthorization({
          csrf_token: csrfToken,
          client_id: publicClient.client_id,
          redirect_uri: 'https://public.example.com/cb',
          response_type: 'code',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          state: i % 2 === 0 ? state : `${state}_tampered`,
          scope: i % 2 === 0 ? `${DEFAULT_SCOPE} extra_${randomSlug(rng)}` : DEFAULT_SCOPE,
          decision: 'approve',
        }),
        (err) => err instanceof OAuthError && err.statusCode === 400,
        `seed=${seed} case=${i} POST 参数篡改未被拦截`,
      );
    }
  });
});

describe('MCP OAuth 2.1 真实 HTTP E2E 全链路闭环测试 (oauth.e2e)', () => {
  let tempRoot;
  let projectDir;
  let workspaceDir;
  let bridge;
  let baseUrl;
  let staticToken;

  before(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'guw-oauth-e2e-'));
    projectDir = path.join(tempRoot, 'plugin-runtime');
    workspaceDir = path.join(tempRoot, 'workspace');
    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });

    process.env.GEMINI_ULTRA_LOCAL_DIR = path.join(projectDir, '.local');
    process.env.GEMINI_ULTRA_CONFIG_PATH = path.join(projectDir, '.local', 'local.config.json');

    bridge = await createBridgeServer({
      projectRoot: projectDir,
      host: '127.0.0.1',
      port: 0,
      allowedRoots: [workspaceDir],
    });
    staticToken = bridge.getEffectiveConfig().token;
    baseUrl = `http://${bridge.host}:${bridge.port}`;
  });

  after(async () => {
    if (bridge) await bridge.close();
    delete process.env.GEMINI_ULTRA_LOCAL_DIR;
    delete process.env.GEMINI_ULTRA_CONFIG_PATH;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('完整 OAuth 2.1 发现 -> 注册 -> 授权 -> PKCE 换券 -> 调用 /mcp 全绿并向后兼容静态 Token', async () => {
    // 1. 未授权 POST /mcp 和 GET /mcp 返回 401 + 标准 WWW-Authenticate
    const unauthPost = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    });
    assert.equal(unauthPost.status, 401);
    const wwwAuth = unauthPost.headers.get('www-authenticate');
    assert.ok(wwwAuth && wwwAuth.includes(`resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`));

    const unauthGet = await fetch(`${baseUrl}/mcp`);
    assert.equal(unauthGet.status, 401);
    assert.ok(unauthGet.headers.get('www-authenticate')?.includes('resource_metadata='));

    // 2. OPTIONS 预检返回 CORS 头
    const preflight = await fetch(`${baseUrl}/mcp`, { method: 'OPTIONS' });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), '*');

    // 3. 拉取 RFC 9728 & RFC 8414 元数据（同时检查 X-Forwarded-Proto/Host 推导）
    const prmRes = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`);
    assert.equal(prmRes.status, 200);
    const prm = await prmRes.json();
    assert.equal(prm.resource, `${baseUrl}/mcp`);
    assert.deepEqual(prm.authorization_servers, [baseUrl]);

    const prmSubRes = await fetch(`${baseUrl}/.well-known/oauth-protected-resource/mcp`);
    assert.equal(prmSubRes.status, 200);

    const asmRes = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`, {
      headers: {
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'mcp-proxy.example.com',
      },
    });
    assert.equal(asmRes.status, 200);
    const asmForwarded = await asmRes.json();
    assert.equal(asmForwarded.issuer, 'https://mcp-proxy.example.com');
    assert.equal(asmForwarded.token_endpoint, 'https://mcp-proxy.example.com/oauth/token');

    const oidcRes = await fetch(`${baseUrl}/.well-known/openid-configuration`);
    assert.equal(oidcRes.status, 200);
    const asm = await oidcRes.json();
    assert.equal(asm.registration_endpoint, `${baseUrl}/oauth/register`);

    // 4. RFC 7591 动态客户端注册
    const redirectUri = 'https://gemini.google.com/oauth/mcp-callback';
    const regRes = await fetch(asm.registration_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Google Gemini Custom MCP',
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: 'client_secret_post',
      }),
    });
    assert.equal(regRes.status, 201);
    const regData = await regRes.json();
    assert.ok(regData.client_id);
    assert.ok(regData.client_secret);

    // 5. GET /oauth/authorize 渲染中文授权确认页并提取 csrf_token
    const codeVerifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk_extra_entropy';
    const codeChallenge = computePkceS256(codeVerifier);
    const state = 'gemini-e2e-state-999';

    const authPageUrl = new URL(asm.authorization_endpoint);
    authPageUrl.searchParams.set('client_id', regData.client_id);
    authPageUrl.searchParams.set('redirect_uri', redirectUri);
    authPageUrl.searchParams.set('response_type', 'code');
    authPageUrl.searchParams.set('code_challenge', codeChallenge);
    authPageUrl.searchParams.set('code_challenge_method', 'S256');
    authPageUrl.searchParams.set('scope', 'mcp:tools');
    authPageUrl.searchParams.set('state', state);

    const authGetRes = await fetch(authPageUrl);
    assert.equal(authGetRes.status, 200);
    // 回归门禁：Chromium 的 CSP `form-action 'self'` 会拦截跨源 OAuth 302 回调，严禁在授权页出现
    const authCsp = authGetRes.headers.get('content-security-policy') || '';
    assert.ok(!authCsp.includes("form-action 'self'"), `CSP 严禁包含 form-action 'self'，实际: ${authCsp}`);
    assert.ok(authCsp.includes("frame-ancestors 'none'"), `CSP 应防点击劫持，实际: ${authCsp}`);
    const html = await authGetRes.text();
    assert.ok(html.includes('Google Gemini Custom MCP'));
    assert.ok(html.includes('允许授权'));

    const csrfMatch = html.match(/name="csrf_token"\s+value="([^"]+)"/);
    assert.ok(csrfMatch, '授权页面缺少 csrf_token 隐藏字段');
    const csrfToken = csrfMatch[1];

    // 6. POST /oauth/authorize 提交允许授权并拿到 302 回调 code
    const authForm = new URLSearchParams({
      csrf_token: csrfToken,
      client_id: regData.client_id,
      redirect_uri: redirectUri,
      response_type: 'code',
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      scope: 'mcp:tools',
      state,
      decision: 'approve',
    });

    const authPostRes = await fetch(asm.authorization_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: authForm.toString(),
      redirect: 'manual',
    });
    assert.equal(authPostRes.status, 302);
    const locationHeader = authPostRes.headers.get('location');
    assert.ok(locationHeader && locationHeader.startsWith(redirectUri));

    const callbackUrl = new URL(locationHeader);
    const authCode = callbackUrl.searchParams.get('code');
    assert.ok(authCode);
    assert.equal(callbackUrl.searchParams.get('state'), state);

    // 7. POST /oauth/token 换取 access_token 与 refresh_token
    const tokenForm = new URLSearchParams({
      grant_type: 'authorization_code',
      code: authCode,
      redirect_uri: redirectUri,
      client_id: regData.client_id,
      client_secret: regData.client_secret,
      code_verifier: codeVerifier,
    });

    const tokenRes = await fetch(asm.token_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: tokenForm.toString(),
    });
    assert.equal(tokenRes.status, 200);
    const tokenData = await tokenRes.json();
    assert.equal(tokenData.token_type, 'Bearer');
    assert.equal(tokenData.expires_in, 2592000);
    assert.ok(tokenData.access_token);
    assert.ok(tokenData.refresh_token);

    // 确认 .local/oauth-store.json 持久化且不存明文敏感凭证
    const rawStore = fs.readFileSync(bridge.paths.oauthStorePath, 'utf8');
    assert.equal(rawStore.includes(tokenData.access_token), false, 'store 中禁止保存明文 access_token');
    assert.equal(rawStore.includes(tokenData.refresh_token), false, 'store 中禁止保存明文 refresh_token');
    assert.equal(rawStore.includes(regData.client_secret), false, 'store 中禁止保存明文 client_secret');

    // 8. 携带 OAuth access_token 调 /mcp initialize 与 tools/list
    const initRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${tokenData.access_token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', clientInfo: { name: 'gemini-web', version: '1.0' } },
      }),
    });
    assert.equal(initRes.status, 200);
    const initJson = await initRes.json();
    assert.equal(initJson.result.serverInfo.name, 'gemini-ultra-worker-bridge');

    const toolsRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${tokenData.access_token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
      }),
    });
    assert.equal(toolsRes.status, 200);
    const toolsJson = await toolsRes.json();
    assert.equal(toolsJson.result.tools.length, 9);

    // 9. 验证静态 config.token 向后兼容仍有效
    const staticPingRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${staticToken}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
    });
    assert.equal(staticPingRes.status, 200);
  });
});
