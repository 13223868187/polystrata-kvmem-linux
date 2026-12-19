@echo off
chcp 65001 >nul
echo === PolyStrata 代理隧道 ===
echo 隧道: 127.0.0.1:3128 -^> frp-fun.com:28947 -^> 云服务器 Squid
echo.

set PLINK=
if exist "C:\Program Files\PuTTY\plink.exe" set PLINK="C:\Program Files\PuTTY\plink.exe"
if exist "C:\Program Files (x86)\PuTTY\plink.exe" set PLINK="C:\Program Files (x86)\PuTTY\plink.exe"

if defined PLINK (
    echo 使用 plink: %PLINK%
    echo 隧道建立后保持此窗口开着。按 Ctrl+C 停止。
    %PLINK% -N -L 3128:127.0.0.1:3128 -P 28947 -pw 0214 root@frp-fun.com
) else (
    echo 未找到 plink.exe，使用 Windows OpenSSH（会提示输入密码，输入 0214）
    echo 隧道建立后保持此窗口开着。按 Ctrl+C 停止。
    ssh -N -L 3128:127.0.0.1:3128 -p 28947 root@frp-fun.com
)
pause
