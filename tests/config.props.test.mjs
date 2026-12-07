import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { loadOrInitConfig, saveConfigPatch } from '../src/bridge/config.mjs';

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

function randomHex(rng, len = 16) {
  const chars = '0123456789abcdef';
  let out = '';
  for (let i = 0; i < len; i += 1) {
    out += chars[Math.floor(rng() * chars.length)];
  }
  return out;
}

const ENV_KEYS = [
  'GEMINI_ULTRA_BRIDGE_TOKEN',
  'GEMINI_ULTRA_ALLOWED_ROOTS',
  'GEMINI_ULTRA_TUNNEL_URL',
  'GEMINI_ULTRA_BRIDGE_PORT',
  'GEMINI_ULTRA_BRIDGE_HOST',
  'GEMINI_ULTRA_BRIDGE_NAME',
];

describe('Config 配置隔离与缓存属性测试 (config.props)', () => {
  let tempRoot;
  let savedEnv;

  before(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'guw-cfg-props-'));
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  });

  after(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('P4（100 组）：saveConfigPatch 环境变量隔离不变量（绝不将临时 env 固化进磁盘）', () => {
    const seed = 20261234;
    const rng = createRng(seed);
    const policies = ['auto', 'ask', 'deny'];

    for (let i = 0; i < 100; i += 1) {
      const caseDir = path.join(tempRoot, `case-${i}`);
      const configPath = path.join(caseDir, '.local', 'local.config.json');
      const diskRoot = path.join(caseDir, 'disk-workspace');
      const envRoot = path.join(caseDir, 'env-workspace');
      fs.mkdirSync(diskRoot, { recursive: true });
      fs.mkdirSync(envRoot, { recursive: true });

      for (const k of ENV_KEYS) delete process.env[k];

      const diskToken = `disk_tok_${randomHex(rng, 24)}`;
      const diskPort = 37000 + (i % 500);
      const diskTunnel = `https://disk-${i}.trycloudflare.com`;
      const diskName = `DiskBridge-${i}`;

      saveConfigPatch(
        {
          host: '127.0.0.1',
          port: diskPort,
          token: diskToken,
          allowedRoots: [diskRoot],
          tunnelUrl: diskTunnel,
          bridgeDisplayName: diskName,
        },
        { projectRoot: caseDir, configPath },
      );

      // 注入一组完全不同的临时环境变量
      const envToken = `env_tok_${randomHex(rng, 24)}`;
      const envPort = 48000 + (i % 500);
      const envTunnel = `https://env-${i}.trycloudflare.com`;
      const envName = `EnvBridge-${i}`;
      process.env.GEMINI_ULTRA_BRIDGE_TOKEN = envToken;
      process.env.GEMINI_ULTRA_ALLOWED_ROOTS = envRoot;
      process.env.GEMINI_ULTRA_TUNNEL_URL = envTunnel;
      process.env.GEMINI_ULTRA_BRIDGE_PORT = String(envPort);
      process.env.GEMINI_ULTRA_BRIDGE_HOST = '0.0.0.0';
      process.env.GEMINI_ULTRA_BRIDGE_NAME = envName;

      // 仅修补 toolPolicies，不触碰被 env 覆盖的字段
      const patchedPolicy = {
        read: pick(rng, policies),
        write: pick(rng, policies),
        exec: pick(rng, policies),
      };
      const runtimeAfterPatch = saveConfigPatch(
        { toolPolicies: patchedPolicy },
        { projectRoot: caseDir, configPath },
      );

      // 运行时返回值应反映 env 覆盖 + 新 patch
      assert.equal(runtimeAfterPatch.token, envToken);
      assert.equal(runtimeAfterPatch.port, envPort);
      assert.equal(runtimeAfterPatch.host, '0.0.0.0');
      assert.equal(runtimeAfterPatch.tunnelUrl, envTunnel);
      assert.equal(runtimeAfterPatch.bridgeDisplayName, envName);
      assert.deepEqual(runtimeAfterPatch.allowedRoots, [path.resolve(envRoot)]);
      assert.deepEqual(runtimeAfterPatch.toolPolicies, patchedPolicy);

      // 磁盘 JSON 必须保留纯磁盘值，绝不被 env 覆盖值污染
      const onDisk = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      assert.equal(onDisk.token, diskToken, `seed=${seed} case=${i} 磁盘 token 被临时环境变量污染`);
      assert.equal(onDisk.port, diskPort, `seed=${seed} case=${i} 磁盘 port 被临时环境变量污染`);
      assert.equal(onDisk.host, '127.0.0.1', `seed=${seed} case=${i} 磁盘 host 被临时环境变量污染`);
      assert.equal(onDisk.tunnelUrl, diskTunnel, `seed=${seed} case=${i} 磁盘 tunnelUrl 被临时环境变量污染`);
      assert.equal(onDisk.bridgeDisplayName, diskName, `seed=${seed} case=${i} 磁盘 bridgeDisplayName 被临时环境变量污染`);
      assert.deepEqual(onDisk.allowedRoots, [path.resolve(diskRoot)], `seed=${seed} case=${i} 磁盘 allowedRoots 被临时环境变量污染`);
      assert.deepEqual(onDisk.toolPolicies, patchedPolicy);

      // 移除临时环境变量后再次 loadOrInitConfig，必须恢复纯磁盘原值
      for (const k of ENV_KEYS) delete process.env[k];
      const reloaded = loadOrInitConfig({ projectRoot: caseDir, configPath });
      assert.equal(reloaded.config.token, diskToken);
      assert.equal(reloaded.config.port, diskPort);
      assert.equal(reloaded.config.tunnelUrl, diskTunnel);
      assert.deepEqual(reloaded.config.allowedRoots, [path.resolve(diskRoot)]);
      assert.deepEqual(reloaded.config.toolPolicies, patchedPolicy);
    }
  });
});
