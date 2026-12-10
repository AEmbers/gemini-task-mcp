<#
.SYNOPSIS
    一键将 gemini-ultra-worker 部署到本机 Antigravity 插件目录，并保留已有 .local 运行时配置与数据。
#>
param(
    [string]$TargetDir = (Join-Path $env:USERPROFILE ".gemini\config\plugins\gemini-task"),
    [switch]$StartServices
)

$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
Write-Host "[gemini-ultra-worker] 源目录: $RepoRoot"
Write-Host "[gemini-ultra-worker] 目标插件目录: $TargetDir"

if (-not (Test-Path $TargetDir)) {
    New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null
}

# 1. 显式保护已有的 .local 目录（包括 local.config.json、tasks、audit.jsonl）
$LocalDir = Join-Path $TargetDir ".local"
$LocalConfig = Join-Path $LocalDir "local.config.json"
$HasExistingConfig = Test-Path $LocalConfig
if ($HasExistingConfig) {
    Write-Host "[gemini-ultra-worker] 检测到已有 .local/local.config.json，将完整保留不覆盖。"
}

# 2. 需要同步的插件资产列表（严禁同步 .git / .local / node_modules）
$ItemsToCopy = @(
    "package.json",
    "plugin.json",
    "README.md",
    "CHANGELOG.md",
    "src",
    "tests",
    "rules",
    "skills",
    "scripts",
    "sidecars"
)

foreach ($Item in $ItemsToCopy) {
    $SrcPath = Join-Path $RepoRoot $Item
    $DstPath = Join-Path $TargetDir $Item
    if (-not (Test-Path $SrcPath)) {
        continue
    }

    if (Test-Path $SrcPath -PathType Container) {
        if (Test-Path $DstPath) {
            try {
                Remove-Item -Path $DstPath -Recurse -Force -ErrorAction Stop
            } catch {
                Write-Host "[gemini-ultra-worker] 目录 $Item 正被运行进程占用，将改为原地覆盖更新文件。"
            }
        }
        if (-not (Test-Path $DstPath)) {
            Copy-Item -Path $SrcPath -Destination $DstPath -Recurse -Force
        } else {
            Copy-Item -Path (Join-Path $SrcPath "*") -Destination $DstPath -Recurse -Force
        }
    } else {
        Copy-Item -Path $SrcPath -Destination $DstPath -Force
    }
}

# 3. 动态生成指向目标插件安装路径的 mcp_config.json
$McpServerEntry = Join-Path $TargetDir "src\mcp\server.mjs"
$McpConfigObj = @{
    mcpServers = @{
        "mcp" = @{
            command = "node"
            args = @($McpServerEntry)
        }
    }
}
$McpConfigJson = $McpConfigObj | ConvertTo-Json -Depth 5
$McpConfigPath = Join-Path $TargetDir "mcp_config.json"
[System.IO.File]::WriteAllText($McpConfigPath, "$McpConfigJson`n", [System.Text.UTF8Encoding]::new($false))

# 4. 若目标尚未初始化 .local/local.config.json，则安全初始化一份（不打印 Token）
if (-not $HasExistingConfig) {
    Push-Location $TargetDir
    try {
        & node -e "import('./src/bridge/config.mjs').then(m => { const r = m.loadOrInitConfig(); console.log('已初始化本地配置:', r.paths.configPath); })"
    } finally {
        Pop-Location
    }
}

# 5. 可选：通过 Win32_Process.Create 彻底脱离本安装脚本 Job Object 拉起 Bridge 与 Watchdog
if ($StartServices) {
    Push-Location $TargetDir
    try {
        $startCode = @'
import path from 'node:path';
import { loadOrInitConfig } from './src/bridge/config.mjs';
import { launchDetachedProcess } from './src/bridge/detached-launch.mjs';
import { ensureWatchdogRunning } from './src/watchdog/daemon.mjs';

const { paths } = loadOrInitConfig({ projectRoot: process.cwd() });
const bridgeRes = launchDetachedProcess({
  command: process.execPath,
  args: [path.join(process.cwd(), 'src', 'bridge', 'server.mjs')],
  cwd: process.cwd(),
  logPath: paths.bridgeLogPath,
  env: {
    ...process.env,
    GEMINI_ULTRA_LOCAL_DIR: paths.localDir,
    GEMINI_ULTRA_CONFIG_PATH: paths.configPath,
  },
});
const wdRes = ensureWatchdogRunning(paths, { projectRoot: process.cwd(), configPath: paths.configPath, waitReadyMs: 1200 });
console.log(JSON.stringify({ bridge: { pid: bridgeRes.pid, launchMethod: bridgeRes.launchMethod }, watchdog: wdRes }));
'@
        & node --input-type=module -e $startCode
    } finally {
        Pop-Location
    }
}

Write-Host "[gemini-ultra-worker] 部署完成！"
Write-Host "[gemini-ultra-worker] MCP 入口: $McpServerEntry"
Write-Host "[gemini-ultra-worker] 本地配置: $LocalConfig"
