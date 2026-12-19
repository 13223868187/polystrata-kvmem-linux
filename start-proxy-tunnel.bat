@echo off
chcp 437 >nul
echo === PolyStrata Proxy Tunnel ===
echo Tunnel: 127.0.0.1:3128 -^> frp-fun.com:28947 -^> Squid
echo.

set PLINK=
if exist "C:\Program Files\PuTTY\plink.exe" set PLINK="C:\Program Files\PuTTY\plink.exe"
if exist "C:\Program Files (x86)\PuTTY\plink.exe" set PLINK="C:\Program Files (x86)\PuTTY\plink.exe"

if defined PLINK (
    echo Using plink: %PLINK%
    echo Keep this window open. Press Ctrl+C to stop.
    %PLINK% -batch -N -L 3128:127.0.0.1:3128 -P 28947 -pw 0214 root@frp-fun.com
) else (
    echo plink not found. Using Windows OpenSSH.
    echo Enter password 0214 when prompted.
    echo Keep this window open. Press Ctrl+C to stop.
    ssh -N -L 3128:127.0.0.1:3128 -p 28947 root@frp-fun.com
)
pause
