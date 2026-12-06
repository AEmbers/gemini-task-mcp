import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createBridgeServer } from '../src/bridge/server.mjs';

async function postMcp(baseUrl, token, body) {
  const headers = { 'content-type': 'application/json' };
  if (token !== undefined) {
    headers.authorization = `Bearer ${token}`;
  }
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    json: text ? JSON.parse(text) : null,
  };
}

describe('Bridge Streamable HTTP 端到端测试 (bridge.e2e)', () => {
  let tempRoot;
  let projectDir;
  let workspaceDir;
  let bridge;
  let baseUrl;
  let token;

  before(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'guw-e2e-'));
    projectDir = path.join(tempRoot, 'plugin-runtime');
    workspaceDir = path.join(tempRoot, 'repo');
    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });

    // 初始化临时 Git 仓库以便测试 git_status / git_diff
    execFileSync('git', ['init'], { cwd: workspaceDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: workspaceDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: workspaceDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(workspaceDir, 'hello.txt'), 'line1\nline2\n', 'utf8');
    execFileSync('git', ['add', 'hello.txt'], { cwd: workspaceDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: workspaceDir, stdio: 'ignore' });

    // 隔离本地运行目录
    process.env.GEMINI_ULTRA_LOCAL_DIR = path.join(projectDir, '.local');
    process.env.GEMINI_ULTRA_CONFIG_PATH = path.join(projectDir, '.local', 'local.config.json');

    bridge = await createBridgeServer({
      projectRoot: projectDir,
      host: '127.0.0.1',
      port: 0,
      allowedRoots: [workspaceDir],
    });

    token = bridge.getEffectiveConfig().token;
    baseUrl = `http://${bridge.host}:${bridge.port}`;
  });

  after(async () => {
    if (bridge) await bridge.close();
    delete process.env.GEMINI_ULTRA_LOCAL_DIR;
    delete process.env.GEMINI_ULTRA_CONFIG_PATH;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('GET /health 返回健康状态且绝不泄露 Token', async () => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    const bodyText = await res.text();
    const json = JSON.parse(bodyText);
    assert.equal(json.ok, true);
    assert.equal(json.allowedRootsCount, 1);
    assert.equal(bodyText.includes(token), false, '健康检查接口绝对不能包含 Bearer Token');
  });

  it('POST /mcp 缺失或错误 Bearer Token 返回 401', async () => {
    const noAuth = await postMcp(baseUrl, undefined, { jsonrpc: '2.0', id: 1, method: 'ping' });
    assert.equal(noAuth.status, 401);

    const badAuth = await postMcp(baseUrl, 'wrong-token-value', { jsonrpc: '2.0', id: 2, method: 'ping' });
    assert.equal(badAuth.status, 401);
  });

  it('MCP initialize / notifications/initialized / tools/list 完整协议流程', async () => {
    const initRes = await postMcp(baseUrl, token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', clientInfo: { name: 'test', version: '1.0' } },
    });
    assert.equal(initRes.status, 200);
    assert.ok(initRes.headers.get('mcp-session-id'));
    assert.equal(initRes.json.result.serverInfo.name, 'gemini-ultra-worker-bridge');

    const notifRes = await postMcp(baseUrl, token, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    assert.equal(notifRes.status, 202);

    const listRes = await postMcp(baseUrl, token, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
    });
    assert.equal(listRes.status, 200);
    const tools = listRes.json.result.tools;
    const toolNames = tools.map((t) => t.name);
    const readOnlyTools = ['list_directory', 'read_file', 'search_files', 'git_status', 'git_diff'];
    const writeExecTools = ['write_file', 'edit_file', 'run_command'];
    const expectedTools = [...readOnlyTools, ...writeExecTools, 'report_task_result'];

    assert.equal(tools.length, expectedTools.length, 'tools/list 返回工具数量应为 9');
    for (const expected of expectedTools) {
      assert.ok(toolNames.includes(expected), `tools/list 缺少工具: ${expected}`);
    }

    for (const tool of tools) {
      assert.ok(tool.annotations && typeof tool.annotations === 'object', `${tool.name} 缺少 annotations`);
      assert.equal(typeof tool.annotations.title, 'string', `${tool.name} annotations.title 应为字符串`);
      assert.ok(tool.annotations.title.trim().length > 0, `${tool.name} annotations.title 不能为空`);
      assert.equal(typeof tool.annotations.readOnlyHint, 'boolean', `${tool.name} 缺少 readOnlyHint`);
      assert.equal(typeof tool.annotations.destructiveHint, 'boolean', `${tool.name} 缺少 destructiveHint`);
      assert.equal(typeof tool.annotations.idempotentHint, 'boolean', `${tool.name} 缺少 idempotentHint`);
      assert.equal(tool.annotations.openWorldHint, false, `${tool.name} openWorldHint 应为 false`);

      if (readOnlyTools.includes(tool.name)) {
        assert.equal(tool.annotations.readOnlyHint, true, `${tool.name} readOnlyHint 应为 true`);
        assert.equal(tool.annotations.destructiveHint, false, `${tool.name} destructiveHint 应为 false`);
        assert.equal(tool.annotations.idempotentHint, true, `${tool.name} idempotentHint 应为 true`);
      } else if (writeExecTools.includes(tool.name)) {
        assert.equal(tool.annotations.readOnlyHint, false, `${tool.name} readOnlyHint 应为 false`);
        assert.equal(tool.annotations.destructiveHint, true, `${tool.name} destructiveHint 应为 true`);
      } else if (tool.name === 'report_task_result') {
        assert.equal(tool.annotations.readOnlyHint, false, 'report_task_result readOnlyHint 应为 false');
        assert.equal(tool.annotations.destructiveHint, false, 'report_task_result destructiveHint 应为 false');
        assert.equal(tool.annotations.idempotentHint, true, 'report_task_result idempotentHint 应为 true');
      }
    }
  });

  it('完整读写改代码 + Git + 命令执行 + 任务回传落盘 + 审计轨迹闭环', async () => {
    const targetFile = path.join(workspaceDir, 'src', 'demo.mjs');

    // 1. write_file
    const writeRes = await postMcp(baseUrl, token, {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'write_file',
        arguments: {
          path: targetFile,
          content: 'export const a = 1;\nexport const b = 1;\nexport const c = 3;\n',
        },
      },
    });
    assert.equal(writeRes.json.result.isError, undefined);
    const writePayload = JSON.parse(writeRes.json.result.content[0].text);
    assert.equal(writePayload.written, true);

    // 2. read_file 按行切片
    const readRes = await postMcp(baseUrl, token, {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: 'read_file',
        arguments: { path: targetFile, startLine: 2, endLine: 3 },
      },
    });
    const readPayload = JSON.parse(readRes.json.result.content[0].text);
    assert.equal(readPayload.content, 'export const b = 1;\nexport const c = 3;');

    // 3. edit_file 多处匹配未传 replaceAll 时必须报错拒绝
    const ambigRes = await postMcp(baseUrl, token, {
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: {
        name: 'edit_file',
        arguments: { path: targetFile, target: '= 1;', replacement: '= 2;' },
      },
    });
    assert.equal(ambigRes.json.result.isError, true);

    // 4. edit_file 精确单处替换
    const editRes = await postMcp(baseUrl, token, {
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: {
        name: 'edit_file',
        arguments: {
          path: targetFile,
          target: 'export const b = 1;',
          replacement: 'export const b = 42;',
        },
      },
    });
    assert.equal(editRes.json.result.isError, undefined);
    assert.ok(fs.readFileSync(targetFile, 'utf8').includes('export const b = 42;'));

    // 5. search_files & list_directory
    const searchRes = await postMcp(baseUrl, token, {
      jsonrpc: '2.0',
      id: 14,
      method: 'tools/call',
      params: {
        name: 'search_files',
        arguments: { root: workspaceDir, query: 'const b = 42' },
      },
    });
    const searchPayload = JSON.parse(searchRes.json.result.content[0].text);
    assert.equal(searchPayload.count, 1);

    const listRes = await postMcp(baseUrl, token, {
      jsonrpc: '2.0',
      id: 15,
      method: 'tools/call',
      params: {
        name: 'list_directory',
        arguments: { path: workspaceDir, recursive: true },
      },
    });
    const listPayload = JSON.parse(listRes.json.result.content[0].text);
    assert.ok(listPayload.entries.some((e) => e.name === 'src/demo.mjs'));
    assert.equal(listPayload.entries.some((e) => e.name.includes('.git')), false, 'list_directory 不应暴露 .git');

    // 6. git_status & run_command（正常命令 + 拦截高危命令）
    const gitRes = await postMcp(baseUrl, token, {
      jsonrpc: '2.0',
      id: 16,
      method: 'tools/call',
      params: { name: 'git_status', arguments: { cwd: workspaceDir } },
    });
    assert.ok(JSON.parse(gitRes.json.result.content[0].text).stdout.includes('demo.mjs'));

    const cmdRes = await postMcp(baseUrl, token, {
      jsonrpc: '2.0',
      id: 17,
      method: 'tools/call',
      params: {
        name: 'run_command',
        arguments: { command: 'node -e "console.log(21 * 2)"', cwd: workspaceDir },
      },
    });
    const cmdPayload = JSON.parse(cmdRes.json.result.content[0].text);
    assert.equal(cmdPayload.exitCode, 0);
    assert.equal(cmdPayload.stdout.trim(), '42');

    const blockedCmdRes = await postMcp(baseUrl, token, {
      jsonrpc: '2.0',
      id: 18,
      method: 'tools/call',
      params: {
        name: 'run_command',
        arguments: { command: 'git push --force origin main', cwd: workspaceDir },
      },
    });
    assert.equal(blockedCmdRes.json.result.isError, true);
    const blockedCmdPayload = JSON.parse(blockedCmdRes.json.result.content[0].text);
    assert.equal(blockedCmdPayload.blocked, true);

    // 7. report_task_result 原子落盘
    const taskId = 'guw_e2e_task_001';
    const reportRes = await postMcp(baseUrl, token, {
      jsonrpc: '2.0',
      id: 19,
      method: 'tools/call',
      params: {
        name: 'report_task_result',
        arguments: {
          taskId,
          status: 'completed',
          summary: 'E2E 闭环写入并验证通过',
          modifiedFiles: [targetFile],
          testResults: { command: 'node -e ...', passed: true },
        },
      },
    });
    const reportPayload = JSON.parse(reportRes.json.result.content[0].text);
    assert.equal(reportPayload.saved, true);
    assert.ok(fs.existsSync(reportPayload.taskFile));

    // 8. 校验 .local/audit.jsonl 审计日志
    const auditLines = fs
      .readFileSync(bridge.paths.auditLogPath, 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    assert.ok(auditLines.some((a) => a.tool === 'write_file' && a.status === 'ok'));
    assert.ok(auditLines.some((a) => a.tool === 'run_command' && a.blocked === true && a.status === 'blocked'));
    assert.ok(auditLines.some((a) => a.tool === 'report_task_result' && a.args?.taskId === taskId));
  });
});
