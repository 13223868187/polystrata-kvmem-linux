# PolyStrata 代理隧道一键启动脚本（Windows）
# 用法：右键"使用 PowerShell 运行"，或 powershell -ExecutionPolicy Bypass -File start-proxy-tunnel.ps1
# 作用：建立 SSH 隧道，把本地 3128 转发到云服务器的 Squid 代理

$ErrorActionPreference = "Stop"
$HOST_FRP = "frp-fun.com"
$PORT_FRP = 28947
$USER = "root"
$PASS = "0214"
$LOCAL_PORT = 3128

Write-Host "=== PolyStrata 代理隧道 ===" -ForegroundColor Green
Write-Host "隧道: 127.0.0.1:$LOCAL_PORT -> $HOST_FRP`:$PORT_FRP -> 云服务器 Squid" 

# 查找 plink.exe
$plinkPaths = @(
    "C:\Program Files\PuTTY\plink.exe",
    "C:\Program Files (x86)\PuTTY\plink.exe",
    "$env:LOCALAPPDATA\Programs\PuTTY\plink.exe",
    "C:\tools\plink.exe"
)
$plink = $null
foreach ($p in $plinkPaths) {
    if (Test-Path $p) { $plink = $p; break }
}

if ($plink) {
    Write-Host "使用 plink: $plink" -ForegroundColor Yellow
    Write-Host "隧道建立后保持此窗口开着。按 Ctrl+C 停止。" -ForegroundColor Gray
    & $plink -N -L "${LOCAL_PORT}:127.0.0.1:3128" -P $PORT_FRP -pw $PASS "${USER}@${HOST_FRP}"
} else {
    Write-Host "未找到 plink.exe，使用 Windows OpenSSH（需手动输入密码 $PASS）" -ForegroundColor Yellow
    Write-Host "隧道建立后保持此窗口开着。按 Ctrl+C 停止。" -ForegroundColor Gray
    ssh -N -L "${LOCAL_PORT}:127.0.0.1:3128" -p $PORT_FRP "${USER}@${HOST_FRP}"
}
