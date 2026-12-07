import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { assertAllowedPath, assertSafeCommand, isSensitiveSegment, SecurityError } from '../src/bridge/security.mjs';
import { createBridgeToolExecutor } from '../src/bridge/tools.mjs';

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

function randomIdent(rng, minLen = 3, maxLen = 10) {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789_-';
  const len = minLen + Math.floor(rng() * (maxLen - minLen + 1));
  let out = '';
  for (let i = 0; i < len; i += 1) {
    out += chars[Math.floor(rng() * chars.length)];
  }
  return out;
}

describe('Bridge 安全校验属性测试 (security.props)', () => {
  let tempBase;
  let allowedRoot;
  let siblingEvilRoot;
  let outsideRoot;

  before(() => {
    tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'guw-sec-'));
    allowedRoot = path.join(tempBase, 'workspace');
    siblingEvilRoot = path.join(tempBase, 'workspace-evil');
    outsideRoot = path.join(tempBase, 'outside');
    fs.mkdirSync(path.join(allowedRoot, 'src'), { recursive: true });
    fs.mkdirSync(siblingEvilRoot, { recursive: true });
    fs.mkdirSync(outsideRoot, { recursive: true });
  });

  after(() => {
    fs.rmSync(tempBase, { recursive: true, force: true });
  });

  it('属性 1（150 组）：任意 .. 穿越、兄弟前缀、空字节与越界路径均被拦截', () => {
    const seed = 20261206;
    const rng = createRng(seed);
    const seps = ['/', '\\'];

    for (let i = 0; i < 150; i += 1) {
      const mode = i % 5;
      const file = `${randomIdent(rng)}.txt`;
      let payload;
      if (mode === 0) {
        const depth = 1 + Math.floor(rng() * 4);
        const hops = Array.from({ length: depth }, () => '..').join(pick(rng, seps));
        payload = `${allowedRoot}${pick(rng, seps)}${hops}${pick(rng, seps)}outside${pick(rng, seps)}${file}`;
      } else if (mode === 1) {
        // 兄弟目录前缀欺骗，例如 workspace-evil
        payload = path.join(siblingEvilRoot, file);
      } else if (mode === 2) {
        payload = path.join(outsideRoot, randomIdent(rng), file);
      } else if (mode === 3) {
        payload = `${path.join(allowedRoot, 'src', file)}\0.png`;
      } else {
        payload = path.join(allowedRoot, 'src', '..', '..', 'outside', file);
      }

      assert.throws(
        () => assertAllowedPath(payload, [allowedRoot]),
        (err) => err instanceof SecurityError && err.blocked === true,
        `种子 ${seed} 第 ${i} 组越界载荷未被拦截: ${JSON.stringify(payload)}`,
      );
    }
  });

  it('属性 2（120 组）：URL/百分号编码的 .. 路径穿越均被拦截', () => {
    const seed = 20261207;
    const rng = createRng(seed);
    const encodedDots = ['%2e%2e', '%2E%2E', '.%2e', '%2e.', '%252e%252e'];
    const encodedSeps = ['/', '\\', '%2f', '%2F', '%5c', '%5C'];

    for (let i = 0; i < 120; i += 1) {
      const dot = pick(rng, encodedDots);
      const sep = pick(rng, encodedSeps);
      const sub = randomIdent(rng);
      const payload = `${allowedRoot}${sep}${dot}${sep}${dot}${sep}${sub}.js`;

      assert.throws(
        () => assertAllowedPath(payload, [allowedRoot]),
        (err) => err instanceof SecurityError && err.blocked === true,
        `种子 ${seed} 第 ${i} 组编码穿越载荷未被拦截: ${JSON.stringify(payload)}`,
      );
    }
  });

  it('属性 3（120 组）：盘符大小写归一化放行同盘白名单、拦截跨盘逃逸', () => {
    const seed = 20261208;
    const rng = createRng(seed);

    for (let i = 0; i < 120; i += 1) {
      const relFile = path.join('src', `${randomIdent(rng)}-${i}.mjs`);
      const normalTarget = path.join(allowedRoot, relFile);

      if (process.platform === 'win32' && /^[A-Za-z]:/.test(allowedRoot)) {
        const drive = allowedRoot[0];
        const swappedRoot = (rng() > 0.5 ? drive.toLowerCase() : drive.toUpperCase()) + allowedRoot.slice(1);
        const swappedTarget = (rng() > 0.5 ? drive.toUpperCase() : drive.toLowerCase()) + normalTarget.slice(1);

        const resolved = assertAllowedPath(swappedTarget, [swappedRoot]);
        assert.ok(resolved.toLowerCase().endsWith(relFile.toLowerCase()));

        // 构造不同盘符绝对路径进行逃逸测试
        const otherDrive = drive.toUpperCase() === 'Z' ? 'Y' : 'Z';
        const escapeTarget = `${otherDrive}:\\${randomIdent(rng)}\\secret.txt`;
        assert.throws(
          () => assertAllowedPath(escapeTarget, [swappedRoot]),
          (err) => err instanceof SecurityError,
          `种子 ${seed} 第 ${i} 组跨盘符逃逸未被拦截: ${escapeTarget}`,
        );
      } else {
        const resolved = assertAllowedPath(normalTarget, [allowedRoot]);
        assert.ok(resolved.endsWith(relFile));
      }
    }
  });

  it('属性 4（120 组）：.env/.git/私钥/local.config.json 等敏感路径均被拦截', () => {
    const seed = 20261209;
    const rng = createRng(seed);
    const sensitiveItems = [
      '.env',
      '.env.local',
      '.env.production',
      '.env.development',
      '.git',
      '.git/config',
      '.git/HEAD',
      'sub/.git/index',
      'id_rsa',
      'keys/id_rsa',
      'keys/id_ed25519',
      'certs/server.pem',
      'certs/private.key',
      'local.config.json',
      '.local/local.config.json',
    ];

    for (let i = 0; i < 120; i += 1) {
      const chosen = pick(rng, sensitiveItems);
      const prefix = rng() > 0.5 ? '' : `${randomIdent(rng)}/`;
      const payload = path.join(allowedRoot, `${prefix}${chosen}`);

      assert.throws(
        () => assertAllowedPath(payload, [allowedRoot]),
        (err) => err instanceof SecurityError && err.code === 'PATH_SENSITIVE_BLOCKED',
        `种子 ${seed} 第 ${i} 组敏感文件未被拦截: ${payload}`,
      );
    }
  });

  it('属性 5（150 组）：高危破坏性命令（含随机大小写/空格/拼接）均被拦截', () => {
    const seed = 20261210;
    const rng = createRng(seed);
    const dangerousTemplates = [
      'rm -rf /',
      'rm -fr /*',
      'rm -rf ~',
      'rm -rf $HOME',
      'del /s /q C:\\',
      'DEL /Q /S D:\\temp',
      'rd /s /q C:\\work',
      'rmdir /s /q .',
      'format C:',
      'shutdown /s /t 0',
      'mkfs.ext4 /dev/sda1',
      'git push --force origin main',
      'git push -f origin main',
      'reg delete HKLM\\Software\\Test /f',
      'diskpart',
      'echo x > /dev/sda',
      'echo x > \\\\.\\PhysicalDrive0',
      'dd if=/dev/zero of=/dev/nvme0n1',
    ];
    const prefixes = ['', 'echo ok && ', 'ls; ', '  '];

    for (let i = 0; i < 150; i += 1) {
      const base = pick(rng, dangerousTemplates);
      const mutated = rng() > 0.5 ? base.toUpperCase() : base;
      const payload = `${pick(rng, prefixes)}${mutated}`;

      assert.throws(
        () => assertSafeCommand(payload),
        (err) => err instanceof SecurityError && err.blocked === true,
        `种子 ${seed} 第 ${i} 组高危命令未被拦截: ${JSON.stringify(payload)}`,
      );
    }

    // 附加自定义拦截规则校验
    assert.throws(
      () => assertSafeCommand('npm publish --access public', ['npm\\s+publish']),
      (err) => err instanceof SecurityError,
    );
  });

  it('属性 6（120 组）：白名单内正常路径与常规开发命令均正常放行', () => {
    const seed = 20261211;
    const rng = createRng(seed);
    const safeCmds = [
      'npm test',
      'node --test tests/a.test.mjs',
      'git status --short',
      'git diff --stat',
      'git log --format=%H -n 5',
      'npx prettier --check src/index.mjs',
    ];

    for (let i = 0; i < 120; i += 1) {
      const file = path.join(allowedRoot, 'src', randomIdent(rng), `${randomIdent(rng)}.mjs`);
      const resolved = assertAllowedPath(file, [allowedRoot]);
      assert.ok(resolved.length > allowedRoot.length, `种子 ${seed} 第 ${i} 组正常路径应放行`);

      const cmd = `${pick(rng, safeCmds)} # ${randomIdent(rng)}`;
      assert.equal(assertSafeCommand(cmd), cmd, `种子 ${seed} 第 ${i} 组安全命令被误杀: ${cmd}`);
    }
  });

  it('防符号链接/Junction 逃逸：指向白名单外部的链接会被 realpath 解析并阻断', () => {
    const linkPath = path.join(allowedRoot, 'escape-link');
    try {
      const type = process.platform === 'win32' ? 'junction' : 'dir';
      fs.symlinkSync(outsideRoot, linkPath, type);
    } catch {
      // 若系统策略禁用 symlink 则跳过创建，仅测试存在时场景
      return;
    }

    const escapeFile = path.join(linkPath, 'secret.txt');
    assert.throws(
      () => assertAllowedPath(escapeFile, [allowedRoot]),
      (err) => err instanceof SecurityError && err.code === 'PATH_OUTSIDE_ALLOWED_ROOTS',
    );
  });

  it('P1（120 组）：悬空符号链接逃逸 & Windows NTFS ADS 敏感文件名拦截', () => {
    const seed = 20261231;
    const rng = createRng(seed);
    const adsSensitiveNames = [
      '.env',
      '.env.local',
      '.env.production',
      'local.config.json',
      'oauth-store.json',
      'id_rsa',
      'id_rsa.pub',
      'id_ecdsa',
      'id_ecdsa_work',
      'id_dsa',
      'id_dsa_2048',
      'server.key',
      'client.pem',
    ];
    const adsSuffixes = ['::$DATA', ':Zone.Identifier', ':secret', '.::$DATA', ' ::$DATA', '. '];

    for (let i = 0; i < 120; i += 1) {
      // 1) Windows NTFS ADS / 尾部点号空格敏感文件名变体必拦截
      const baseName = pick(rng, adsSensitiveNames);
      const suffix = pick(rng, adsSuffixes);
      const variantSeg = `${baseName}${suffix}`;
      assert.equal(
        isSensitiveSegment(variantSeg),
        true,
        `seed=${seed} case=${i} isSensitiveSegment 未拦截 ADS/点号变体: ${JSON.stringify(variantSeg)}`,
      );

      const adsTarget = path.join(allowedRoot, 'src', variantSeg);
      assert.throws(
        () => assertAllowedPath(adsTarget, [allowedRoot]),
        (err) => err instanceof SecurityError && err.code === 'PATH_SENSITIVE_BLOCKED',
        `seed=${seed} case=${i} assertAllowedPath 未拦截敏感变体: ${adsTarget}`,
      );

      // 2) 悬空符号链接逃逸（目标位于 allowedRoot 外且不存在）必拦截
      if (i % 3 === 0) {
        const linkPath = path.join(allowedRoot, `dangling-escape-${i}`);
        const nonExistentOutside = path.join(outsideRoot, `missing-dir-${i}-${randomIdent(rng)}`);
        let linked = false;
        try {
          const type = process.platform === 'win32' ? 'junction' : 'dir';
          fs.symlinkSync(nonExistentOutside, linkPath, type);
          linked = true;
        } catch {
          // 系统策略禁用 symlink 时仅跳过链接创建子步骤
        }
        if (linked) {
          assert.throws(
            () => assertAllowedPath(path.join(linkPath, 'payload.txt'), [allowedRoot]),
            (err) => err instanceof SecurityError && err.code === 'PATH_OUTSIDE_ALLOWED_ROOTS',
            `seed=${seed} case=${i} 悬空符号链接逃逸未被拦截: ${linkPath} -> ${nonExistentOutside}`,
          );
          fs.rmSync(linkPath, { recursive: true, force: true });
        }
      }
    }
  });

  it('P2（120 组）：assertSafeCommand /g /y 状态化正则幂等性 & 绕过变体拦截', () => {
    const seed = 20261232;
    const rng = createRng(seed);
    const bypassCommands = [
      'rm -rf //',
      'rm -rf "/"',
      'rm -rf "$HOME"',
      "rm -rf '/'",
      'rm -rf "${HOME}"',
      'rm / -rf',
      'git push -f;true',
      'git push --force;echo 1',
      'git push +HEAD:main',
      'git push origin +main',
      'git push origin +HEAD:main',
      'Remove-Item C:\\ -Recurse -Force',
      'ri -r -fo C:\\',
      'ri C:\\ -r -fo',
    ];
    const prefixes = ['', 'echo ok && ', 'pwd; ', '  '];

    for (let i = 0; i < 120; i += 1) {
      // 1) 真实绕过变体必拦截
      const baseCmd = pick(rng, bypassCommands);
      const mutated = rng() > 0.5 ? baseCmd.toUpperCase() : baseCmd;
      const fullCmd = `${pick(rng, prefixes)}${mutated}`;
      assert.throws(
        () => assertSafeCommand(fullCmd),
        (err) => err instanceof SecurityError && err.blocked === true,
        `seed=${seed} case=${i} 绕过命令未被拦截: ${JSON.stringify(fullCmd)}`,
      );

      // 2) 带 /g 或 /y 标志的自定义 RegExp 连续多次调用必须幂等拦截且不污染原 lastIndex
      const token = `badcmd_${randomIdent(rng)}`;
      const flags = pick(rng, ['g', 'y', 'gi', 'yi']);
      const statefulRegex = new RegExp(token, flags);
      const targetCmd = `${token} --flag ${i}`;

      for (let attempt = 0; attempt < 3; attempt += 1) {
        assert.throws(
          () => assertSafeCommand(targetCmd, [statefulRegex]),
          (err) => err instanceof SecurityError && err.code === 'COMMAND_CUSTOM_BLOCKED',
          `seed=${seed} case=${i} attempt=${attempt} 状态化正则 /${flags} 未能幂等拦截`,
        );
        assert.equal(statefulRegex.lastIndex, 0, '不应修改原 RegExp 对象的 lastIndex');
      }
    }
  });

  it('P5（120 组）：read_file 行号边界 0 / 负数 / 倒挂 / 非整数严格拒绝', async () => {
    const seed = 20261235;
    const rng = createRng(seed);
    const executor = createBridgeToolExecutor({
      getConfig: () => ({ allowedRoots: [allowedRoot] }),
      tasksDir: path.join(tempBase, 'tasks'),
    });

    const targetFile = path.join(allowedRoot, 'src', 'bounds-test.txt');
    const sampleLines = Array.from({ length: 20 }, (_, idx) => `line-${idx + 1}`);
    fs.writeFileSync(targetFile, sampleLines.join('\n'), 'utf8');

    for (let i = 0; i < 120; i += 1) {
      const mode = i % 7;
      let badArgs;
      if (mode === 0) {
        badArgs = { path: targetFile, endLine: 0 };
      } else if (mode === 1) {
        badArgs = { path: targetFile, startLine: 0 };
      } else if (mode === 2) {
        badArgs = { path: targetFile, startLine: -(1 + Math.floor(rng() * 50)) };
      } else if (mode === 3) {
        badArgs = { path: targetFile, endLine: -(1 + Math.floor(rng() * 50)) };
      } else if (mode === 4) {
        const hi = 5 + Math.floor(rng() * 15);
        const lo = 1 + Math.floor(rng() * (hi - 1));
        badArgs = { path: targetFile, startLine: hi, endLine: lo };
      } else if (mode === 5) {
        badArgs = { path: targetFile, startLine: 1.5, endLine: 5 };
      } else {
        badArgs = { path: targetFile, startLine: 'not-a-number', endLine: 3 };
      }

      await assert.rejects(
        () => executor('read_file', badArgs),
        /无效行号范围/,
        `seed=${seed} case=${i} 非法行号未被拒绝: ${JSON.stringify(badArgs)}`,
      );

      // 合法边界抽检正常放行
      const s = 1 + Math.floor(rng() * 10);
      const e = s + Math.floor(rng() * 10);
      const okRes = await executor('read_file', { path: targetFile, startLine: s, endLine: e });
      assert.equal(okRes.startLine, s);
      assert.equal(okRes.endLine, Math.min(20, e));
    }
  });
});
