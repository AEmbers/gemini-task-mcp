import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { writeJsonAtomic } from '../src/bridge/config.mjs';
import {
  buildWindowsCommandLine,
  buildWmiCreateScript,
  decodeWmiCreateScriptPayload,
  encodePowerShellCommand,
  launchDetachedProcess,
  parseWmiCreateOutput,
  quoteWindowsCommandArg,
} from '../src/bridge/detached-launch.mjs';
import { computeLocalDirFingerprint } from '../src/bridge/scheduler.mjs';
import { appendSanitizedLog } from '../src/bridge/security.mjs';
import { getTunnelStatus, restartTunnel } from '../src/bridge/tunnel.mjs';
import { isWatchdogAlive } from '../src/watchdog/daemon.mjs';

function createRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, list) {
  return list[Math.floor(rng() * list.length)];
}

function randomChars(rng, alphabet, minLen, maxLen) {
  const len = minLen + Math.floor(rng() * (maxLen - minLen + 1));
  let out = '';
  for (let i = 0; i < len; i += 1) {
    out += alphabet[Math.floor(rng() * alphabet.length)];
  }
  return out;
}

/**
 * 参考实现：按 Microsoft C/C++ Runtime `CommandLineToArgvW` 语义解析命令行，
 * 用于验证 `buildWindowsCommandLine` 与 `quoteWindowsCommandArg` 的可逆性。
 */
function parseWindowsCommandLine(cmdLine) {
  const args = [];
  let i = 0;
  const len = cmdLine.length;

  while (i < len) {
    while (i < len && (cmdLine[i] === ' ' || cmdLine[i] === '\t')) {
      i += 1;
    }
    if (i >= len) break;

    let current = '';
    let inQuotes = false;

    while (i < len) {
      const ch = cmdLine[i];
      if (!inQuotes && (ch === ' ' || ch === '\t')) {
        break;
      }

      if (ch === '\\') {
        let bsCount = 0;
        while (i < len && cmdLine[i] === '\\') {
          bsCount += 1;
          i += 1;
        }
        if (i < len && cmdLine[i] === '"') {
          current += '\\'.repeat(Math.floor(bsCount / 2));
          if (bsCount % 2 === 1) {
            current += '"';
            i += 1;
          } else {
            // 偶数个反斜杠后跟未转义引号，不吞掉该引号，留给外层切换引号状态
            if (inQuotes && i + 1 < len && cmdLine[i + 1] === '"') {
              current += '"';
              i += 2;
            } else {
              inQuotes = !inQuotes;
              i += 1;
            }
          }
        } else {
          current += '\\'.repeat(bsCount);
        }
        continue;
      }

      if (ch === '"') {
        if (inQuotes && i + 1 < len && cmdLine[i + 1] === '"') {
          current += '"';
          i += 2;
        } else {
          inQuotes = !inQuotes;
          i += 1;
        }
        continue;
      }

      current += ch;
      i += 1;
    }

    args.push(current);
  }

  return args;
}

describe('Windows 脱离 Job Object 拉起、脱敏日志滚动与防 PID 复用属性测试 (detached-launch.props)', () => {
  let tempRoot;

  before(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'guw-detached-props-'));
  });

  after(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('PBT 1（120 组）：Windows 命令行拼装与 Base64 CIM 载荷可逆/零注入不变量（含中文/空格/引号/$）', () => {
    const seed = 20261281;
    const rng = createRng(seed);
    const specialTokens = [
      'C:\\Program Files\\nodejs\\node.exe',
      'D:\\工作区\\基米 猫\\Gemini Task\\src\\bridge\\server.mjs',
      'a b c',
      '',
      'quote"inside',
      'two""quotes',
      'trail\\slash\\',
      'slash\\"quote',
      'double\\\\"quote',
      "$env:USERPROFILE & calc.exe | echo 'hi'",
      '$(Remove-Item -Force C:\\)',
      '%LOCALAPPDATA%\\测试 目录\\app.exe',
      '中文参数`反引号;分号',
    ];

    for (let i = 0; i < 120; i += 1) {
      const cmd = i % 2 === 0
        ? 'C:\\Program Files\\nodejs\\node.exe'
        : `D:\\测试 目录_${i}\\基米猫 ${randomChars(rng, 'abc中文 _', 2, 6)}\\bin.exe`;
      const argCount = 1 + Math.floor(rng() * 6);
      const args = [];
      for (let j = 0; j < argCount; j += 1) {
        if (rng() < 0.7) {
          args.push(pick(rng, specialTokens));
        } else {
          args.push(randomChars(rng, 'abc123中文 \\"$&\t\'_', 0, 18));
        }
      }

      const cmdLine = buildWindowsCommandLine(cmd, args);
      const parsed = parseWindowsCommandLine(cmdLine);
      assert.deepEqual(
        parsed,
        [cmd, ...args],
        `seed=${seed} case=${i} 命令行编码不可逆: cmdLine=${cmdLine}`,
      );

      // Base64 CIM 脚本编码与载荷解码可逆性
      const cwd = `D:\\工作区\\中文 目录_${i}\\$sub`;
      const script = buildWmiCreateScript({ commandLine: cmdLine, cwd, inheritEnv: true });
      const encoded = encodePowerShellCommand(script);
      const decodedScript = Buffer.from(encoded, 'base64').toString('utf16le');
      assert.equal(decodedScript, script, `seed=${seed} case=${i} UTF-16LE Base64 往返不一致`);

      const payload = decodeWmiCreateScriptPayload(decodedScript);
      assert.ok(payload, `seed=${seed} case=${i} 无法解码载荷`);
      assert.equal(payload.commandLine, cmdLine, `seed=${seed} case=${i} commandLine 载荷损坏`);
      assert.equal(payload.cwd, cwd, `seed=${seed} case=${i} cwd 载荷损坏`);
      assert.equal(payload.inheritEnv, true);
    }

    assert.throws(() => quoteWindowsCommandArg('bad\0arg'), /空字节/);
    assert.throws(() => buildWmiCreateScript({ commandLine: 'node', cwd: 'C:\\bad\0dir' }), /空字节/);
  });

  it('PBT 2（120 组）：CIM 返回解析（ReturnValue === 0 + 合法 PID）与非零/错误自动回退 spawn_detached 不变量', () => {
    const seed = 20261282;
    const rng = createRng(seed);

    for (let i = 0; i < 120; i += 1) {
      const mode = i % 5;
      const expectedPid = 1000 + Math.floor(rng() * 50000);
      const fallbackPid = 60000 + Math.floor(rng() * 20000);
      let spawnCalls = 0;
      let spawnOptsSeen = null;
      let wmiEnvSeen = null;
      let unrefCalled = false;

      const mockSpawn = (_cmd, _args, opts) => {
        spawnCalls += 1;
        spawnOptsSeen = opts;
        return {
          pid: fallbackPid,
          unref() {
            unrefCalled = true;
          },
        };
      };

      if (mode === 0) {
        // 合法 WMI 成功返回（含 CLIXML / 前后噪声 / JSON 形式）
        const useJson = rng() < 0.3;
        const stdout = useJson
          ? JSON.stringify({ ReturnValue: 0, ProcessId: expectedPid })
          : `<# CLIXML #>\nGUW_WMI_CREATE:0:${expectedPid}\r\n`;
        const parsed = parseWmiCreateOutput(stdout);
        assert.equal(parsed.ok, true);
        assert.equal(parsed.pid, expectedPid);

        const res = launchDetachedProcess({
          command: 'C:\\Program Files\\nodejs\\node.exe',
          args: [`D:\\中文 目录\\worker_${i}.mjs`],
          cwd: `D:\\中文 目录`,
          env: { PATH: process.env.PATH || '', CUSTOM_KEY: `val_${i}` },
          platform: 'win32',
          execFileSyncFn: (_bin, _args, opts) => {
            wmiEnvSeen = opts.env;
            return stdout;
          },
          spawnFn: mockSpawn,
        });

        assert.equal(res.launchMethod, 'win32_cim_create', `seed=${seed} case=${i} 应使用 win32_cim_create`);
        assert.equal(res.pid, expectedPid);
        assert.equal(res.child, null);
        assert.equal(spawnCalls, 0, 'WMI 成功时绝不能回退调用 spawn');
        assert.equal(wmiEnvSeen.GEMINI_ULTRA_LAUNCH_METHOD, 'win32_cim_create');
        assert.equal(wmiEnvSeen.CUSTOM_KEY, `val_${i}`);
      } else if (mode === 1 || mode === 2) {
        // WMI 返回非 0 错误码或非法 PID -> 必须回退 spawn_detached
        const badRet = mode === 1 ? (1 + Math.floor(rng() * 24)) : 0;
        const badPid = mode === 1 ? expectedPid : (rng() < 0.5 ? 0 : '');
        const badOut = `GUW_WMI_CREATE:${badRet}:${badPid}`;
        assert.equal(parseWmiCreateOutput(badOut).ok, false);

        const res = launchDetachedProcess({
          command: 'node.exe',
          args: ['server.mjs'],
          cwd: tempRoot,
          platform: 'win32',
          execFileSyncFn: () => badOut,
          spawnFn: mockSpawn,
        });

        assert.equal(res.launchMethod, 'spawn_detached', `seed=${seed} case=${i} WMI 非法返回必须回退 spawn_detached`);
        assert.equal(res.pid, fallbackPid);
        assert.equal(spawnCalls, 1);
        assert.equal(unrefCalled, true);
        assert.equal(spawnOptsSeen.detached, true);
        assert.equal(spawnOptsSeen.windowsHide, true);
        assert.equal(spawnOptsSeen.env.GEMINI_ULTRA_LAUNCH_METHOD, 'spawn_detached');
        assert.ok(res.fallbackReason);
      } else if (mode === 3) {
        // powershell.exe 执行抛异常 -> 必须回退 spawn_detached
        const res = launchDetachedProcess({
          command: 'node.exe',
          args: ['daemon.mjs'],
          cwd: tempRoot,
          platform: 'win32',
          execFileSyncFn: () => {
            throw new Error(`powershell ENOENT case=${i}`);
          },
          spawnFn: mockSpawn,
        });

        assert.equal(res.launchMethod, 'spawn_detached');
        assert.equal(res.pid, fallbackPid);
        assert.equal(spawnCalls, 1);
        assert.equal(unrefCalled, true);
        assert.match(res.fallbackReason || '', /ENOENT/);
      } else {
        // 非 Windows 平台 -> 直接 spawn_detached
        const res = launchDetachedProcess({
          command: 'node',
          args: ['daemon.mjs'],
          cwd: tempRoot,
          platform: 'linux',
          execFileSyncFn: () => {
            throw new Error('非 Windows 平台不应调用 powershell');
          },
          spawnFn: mockSpawn,
        });

        assert.equal(res.launchMethod, 'spawn_detached');
        assert.equal(res.pid, fallbackPid);
        assert.equal(spawnCalls, 1);
        assert.equal(unrefCalled, true);
      }
    }
  });

  it('PBT 3（120 组）：脱敏日志文件写入与大小上限滚动裁剪不变量（零凭据泄露 + 严格有界 + 合法 UTF-8）', () => {
    const seed = 20261283;
    const rng = createRng(seed);

    for (let i = 0; i < 120; i += 1) {
      const logPath = path.join(tempRoot, 'logs', `bounded-${i}.log`);
      const maxBytes = 640 + Math.floor(rng() * 1400);
      const keepBytes = Math.floor(maxBytes * 0.55);
      const secret = `tok_secret_${randomChars(rng, 'abcdef0123456789', 14, 22)}`;
      const writes = 8 + Math.floor(rng() * 12);
      let lastMarker = '';

      for (let w = 0; w < writes; w += 1) {
        const marker = `MK_${i}_${w}`;
        lastMarker = marker;
        const msg = w % 3 === 0
          ? `探测事件 ${marker}\n换行内容 Bearer ${secret} 中文日志片段 ${'哈基米'.repeat(1 + Math.floor(rng() * 8))}`
          : `常规巡检 ${marker} token="${secret}" sk-testsecretvalue123456 detail=${randomChars(rng, 'xyz中文空格 ', 10, 80)}`;

        appendSanitizedLog(logPath, {
          level: w % 4 === 0 ? 'WARN' : 'INFO',
          message: msg,
          knownSecrets: [secret],
          maxBytes,
          keepBytes,
          maxLineChars: 180,
          nowMs: 1_796_886_000_000 + i * 1000 + w * 10,
        });

        const stat = fs.statSync(logPath);
        assert.ok(
          stat.size <= maxBytes,
          `seed=${seed} case=${i} write=${w} 日志体积 ${stat.size} 超过上限 ${maxBytes}`,
        );
      }

      const content = fs.readFileSync(logPath, 'utf8');
      assert.equal(content.includes(secret), false, `seed=${seed} case=${i} 日志绝不能泄露明文密钥`);
      assert.equal(content.includes('sk-testsecretvalue123456'), false, `seed=${seed} case=${i} 日志绝不能泄露 sk- 密钥`);
      assert.equal(content.includes('\uFFFD'), false, `seed=${seed} case=${i} 滚动裁剪后绝不能出现损坏 UTF-8 字符`);
      assert.ok(content.includes(lastMarker), `seed=${seed} case=${i} 最新日志条目必须保留在尾部`);
    }
  });

  it('PBT 4（100 组）：防 Windows PID 复用误判不变量（Watchdog 与隧道结合状态新鲜度/命令行特征判定）', () => {
    const seed = 20261284;
    const rng = createRng(seed);

    for (let i = 0; i < 100; i += 1) {
      const caseDir = path.join(tempRoot, `pid-reuse-${i}`);
      const localDir = path.join(caseDir, '.local');
      fs.mkdirSync(localDir, { recursive: true });
      const paths = {
        localDir,
        watchdogPidPath: path.join(localDir, 'watchdog.pid'),
        watchdogLockPath: path.join(localDir, 'watchdog.lock'),
        watchdogStatePath: path.join(localDir, 'watchdog-state.json'),
        tunnelPidPath: path.join(localDir, 'tunnel.pid'),
        tunnelKeepalivePath: path.join(localDir, 'tunnel-keepalive.ps1'),
      };
      fs.writeFileSync(paths.tunnelKeepalivePath, '# keepalive\n', 'utf8');

      const fp = computeLocalDirFingerprint(localDir);
      const fakePid = 40000 + i;
      const nowMs = 1_796_886_000_000 + i * 1000;

      // 场景 A：PID 在 OS 仍存活，但 watchdog-state.json 已过期且进程命令行不匹配 -> 判定为 PID 复用失活
      writeJsonAtomic(paths.watchdogPidPath, {
        pid: fakePid,
        localDirFingerprint: fp,
        startedAt: new Date(nowMs - 120_000).toISOString(),
      });
      writeJsonAtomic(paths.watchdogStatePath, {
        pid: fakePid,
        localDirFingerprint: fp,
        updatedAtMs: nowMs - 60_000,
      });

      const wdReused = isWatchdogAlive(paths, (p) => p === fakePid, {
        nowMs,
        verifyProcessFn: () => ({
          alive: true,
          matched: false,
          processInfo: { Name: 'notepad.exe', CommandLine: 'notepad.exe' },
        }),
      });
      assert.equal(wdReused.alive, false, `seed=${seed} case=${i} 陈旧状态且非 Watchdog 进程绝不能误判存活`);

      // 场景 B：watchdog-state.json 新鲜且指纹一致 -> 判定存活
      writeJsonAtomic(paths.watchdogStatePath, {
        pid: fakePid,
        localDirFingerprint: fp,
        updatedAtMs: nowMs - 2000,
      });
      const wdFresh = isWatchdogAlive(paths, (p) => p === fakePid, { nowMs });
      assert.equal(wdFresh.alive, true, `seed=${seed} case=${i} 新鲜心跳 Watchdog 应判定存活`);

      // 场景 C：tunnel.pid 指向已被无关进程复用的 PID -> getTunnelStatus 判假，且 restartTunnel 绝不误杀该 PID
      fs.writeFileSync(paths.tunnelPidPath, `${fakePid}\n`, 'utf8');
      const tunnelStatus = getTunnelStatus({
        config: { tunnelMode: 'auto', tunnelUrl: 'https://bridge.example.com' },
        paths,
        isAliveFn: (p) => p === fakePid,
        verifyProcessFn: () => ({
          alive: true,
          matched: false,
          processInfo: { Name: 'chrome.exe', CommandLine: 'chrome.exe' },
        }),
      });
      assert.equal(tunnelStatus.pidAlive, false, `seed=${seed} case=${i} 隧道 PID 复用应判 pidAlive=false`);
      assert.equal(tunnelStatus.pidReused, true);

      let killedPid = null;
      let spawnedTunnel = false;
      const restartRes = restartTunnel({
        config: { tunnelMode: 'auto', tunnelUrl: 'https://bridge.example.com' },
        paths,
        isAliveFn: (p) => p === fakePid,
        verifyProcessFn: () => ({ alive: true, matched: false }),
        killTreeFn: (p) => {
          killedPid = p;
        },
        spawnFn: () => {
          spawnedTunnel = true;
          return { pid: 77700 + i, unref() {} };
        },
      });
      assert.equal(killedPid, null, `seed=${seed} case=${i} PID 复用时绝不能 taskkill 无关进程`);
      assert.equal(restartRes.restarted, true);
      assert.equal(spawnedTunnel, true);
    }
  });
});
