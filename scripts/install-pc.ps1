$ErrorActionPreference = 'Stop'

$RepoRoot = Split-Path -Parent $PSScriptRoot
$BridgeScript = Join-Path $RepoRoot 'pc\pc-bridge.cjs'
$NodeExe = (Get-Command node -ErrorAction Stop).Source

$StartupDir = [Environment]::GetFolderPath('Startup')
$VbsPath = Join-Path $StartupDir 'AntigravityPadBridge.vbs'

$VbsContent = @"
Set WshShell = CreateObject("WScript.Shell")
WshShell.Run """$NodeExe"" ""$BridgeScript""", 0, False
"@

Set-Content -Path $VbsPath -Value $VbsContent -Encoding ASCII
Write-Host "已配置开机自启脚本: $VbsPath"

# 检查守护进程是否已在运行
$AlreadyRunning = $false
try {
    $null = Invoke-RestMethod -Uri 'http://127.0.0.1:4405/api/status' -TimeoutSec 2
    $AlreadyRunning = $true
} catch {
    $AlreadyRunning = $false
}

if (-not $AlreadyRunning) {
    Start-Process -FilePath $NodeExe -ArgumentList "`"$BridgeScript`"" -WindowStyle Hidden
    Start-Sleep -Seconds 2
}

Write-Host "正在打开本地配对控制台 http://127.0.0.1:4405 ..."
Start-Process 'http://127.0.0.1:4405/'
Write-Host "完成！你可以在控制台点击「生成 6 位配对码」或用平板扫码完成配对。"
