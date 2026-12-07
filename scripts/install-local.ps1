<#
.SYNOPSIS
    一键将 gemini-ultra-worker 部署到本机 Antigravity 插件目录，并保留已有 .local 运行时配置与数据。
#>
param(
    [string]$TargetDir = (Join-Path $env:USERPROFILE ".gemini\config\plugins\gemini-ultra-worker")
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
        "ultra" = @{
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

Write-Host "[gemini-ultra-worker] 部署完成！"
Write-Host "[gemini-ultra-worker] MCP 入口: $McpServerEntry"
Write-Host "[gemini-ultra-worker] 本地配置: $LocalConfig"
