# PolyStrata Proxy Tunnel - Windows one-click launcher (PowerShell)
# Run: powershell -ExecutionPolicy Bypass -File start-proxy-tunnel.ps1
# Effect: local 3128 -> frp tunnel -> cloud Squid proxy

$ErrorActionPreference = "Stop"
$HOST_FRP = "frp-fun.com"
$PORT_FRP = 28947
$USER = "root"
$PASS = "0214"
$LOCAL_PORT = 3128

Write-Host "=== PolyStrata Proxy Tunnel ===" -ForegroundColor Green
Write-Host "Tunnel: 127.0.0.1:$LOCAL_PORT -> $HOST_FRP`:$PORT_FRP -> Squid"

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
    Write-Host "Using plink: $plink" -ForegroundColor Yellow
    Write-Host "Keep this window open. Press Ctrl+C to stop." -ForegroundColor Gray
    & $plink -batch -N -L "${LOCAL_PORT}:127.0.0.1:3128" -P $PORT_FRP -pw $PASS "${USER}@${HOST_FRP}"
} else {
    Write-Host "plink not found. Using Windows OpenSSH (enter password $PASS)." -ForegroundColor Yellow
    Write-Host "Keep this window open. Press Ctrl+C to stop." -ForegroundColor Gray
    ssh -N -L "${LOCAL_PORT}:127.0.0.1:3128" -p $PORT_FRP "${USER}@${HOST_FRP}"
}
