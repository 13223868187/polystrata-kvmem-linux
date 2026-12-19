# 代理服务器搭建全过程（可复用）

本文件记录 HTTP 代理（Squid）的完整搭建过程，用于**同配置机器复用**。
提供两种模式，按需选一种：

| 模式 | 适用场景 | 是否需要 frp / SSH 隧道 |
| --- | --- | --- |
| **模式 A：公网直连**（推荐） | **目标机器有公网 IP** | ❌ 不需要 |
| **模式 B：无公网 IP + frp 隧道** | 机器在 NAT 后，但有 frp 穿透 | ✅ 需要 |

当前这台机器（无公网 IP）用的是模式 B；你要复用的**目标机器有公网 IP，用模式 A 即可**。

---

## 模式 A：公网直连（目标机器有公网 IP）

### 架构
```
客户端 --HTTP代理--> 服务器公网IP:3128 (Squid) --> 外网
```
无需 frpc、无需 SSH 隧道、无需密码（如要加密码见文末）。

### 1. 安装
```bash
apt-get update
apt-get install -y --no-install-recommends squid
```

### 2. 配置（`/etc/squid/squid.conf`）
```
# 允许所有来源，无认证
http_port 3128
http_access allow all

access_log /var/log/squid/access.log
cache_log /var/log/squid/cache.log
cache deny all

via off
forwarded_for off
request_header_access X-Forwarded-For deny all
```
语法检查：`squid -k parse`（`WARNING: HTTP requires the use of Via` 可忽略）。

**安全建议**：如果只想让特定 IP 用，把 `http_access allow all` 改成：
```
acl allowed_ip src <你的设备IP>/32
http_access allow allowed_ip
http_access deny all
```

### 3. 开机自启（关键：若机器无 systemd，用 supervisord）
如果目标机器是标准 Ubuntu（有 systemd）：
```bash
systemctl enable --now squid
```

如果是容器环境（PID 1 是 supervisord，无 systemd）：
写 `/usr/local/share/supervisor/squid.conf`（该目录是 supervisord 的 include 路径）：
```ini
[program:squid]
command=/usr/sbin/squid -N -d 1
autostart=true
autorestart=true
startsecs=3
stopsignal=TERM
stopwaitsecs=10
stdout_logfile=/dev/stdout
stdout_logfile_maxbytes=0
redirect_stderr=true
```
注意必须用 `-N`（前台模式），不能用 `-D`（daemon），否则 supervisor 管不住。
重载：`kill -HUP 1`，等 5 秒，`ss -tlnp | grep 3128` 确认监听。

### 4. 云安全组 / 防火墙
在云平台控制台放行 **TCP 3128**，来源限定为你的设备 IP（不要 `0.0.0.0/0`）。
系统防火墙如有：`ufw allow from <设备IP> to any port 3128`。

### 5. 验证
```bash
# 服务器端本机
curl -x http://127.0.0.1:3128 -o /dev/null -w '%{http_code}\n' https://www.google.com
# 客户端（另一台机器）
curl -x http://<服务器公网IP>:3128 -I https://www.google.com
# 期望 HTTP/1.1 200 Connection established
```

### 6. 客户端使用
```bash
export http_proxy=http://<服务器公网IP>:3128
export https_proxy=http://<服务器公网IP>:3128
```
浏览器：代理填 `<公网IP>:3128`，无密码。

---

## 模式 B：无公网 IP + frp + SSH 隧道（本机当前用法）

### 架构
```
Windows --SSH -L 3128--> frp公网:端口 --> 本机 127.0.0.1:22 (sshd)
                                              |
                                  127.0.0.1:3128 (Squid, 仅回环)
                                              |
                                           外网
```
Squid 只监听回环，靠 SSH 隧道 + frp 提供入口，**不需要给机器绑公网 IP**。

### 服务端
1. **安装**：同模式 A 第 1 步。
2. **Squid 配置**（仅回环、无密码）：
   ```
   http_port 3128
   acl allowed_ip src 127.0.0.1/32
   http_access allow allowed_ip
   http_access deny all
   access_log /var/log/squid/access.log
   cache_log /var/log/squid/cache.log
   cache deny all
   via off
   forwarded_for off
   request_header_access X-Forwarded-For deny all
   ```
3. **开机自启**：同模式 A 第 3 步的 supervisord 部分（或 systemd）。
4. **frp 前置**：`/etc/frpc.ini` 把本机 22 映射到公网端口，由 supervisor 托管：
   ```ini
   [common]
   user = <frp用户>
   sakura_mode = true
   login_fail_exit = false
   server_addr = <frp服务器>
   server_port = 8088

   [ssh]
   type = tcp
   local_ip = 127.0.0.1
   local_port = 22
   remote_port = <公网端口>
   ```
   验证：`timeout 5 bash -c 'exec 3<>/dev/tcp/<frp服务器>/<端口> && head -c 60 <&3'` 应返回 `SSH-2.0-OpenSSH_...`。
5. **sshd**：`PermitRootLogin yes`、`PasswordAuthentication yes`，root 密码已知。

### 客户端（Windows）
```powershell
ssh -N -L 3128:127.0.0.1:3128 -p <frp端口> root@<frp服务器>
# 输 root 密码，保持窗口开着
```
或 plink 全自动：
```bat
plink.exe -batch -N -L 3128:127.0.0.1:3128 -P <frp端口> -pw <root密码> root@<frp服务器>
```
验证：`curl.exe -x http://127.0.0.1:3128 -I https://www.google.com`

---

## 两种模式对比

| 项 | 模式 A（公网 IP） | 模式 B（frp + SSH） |
| --- | --- | --- |
| Squid 来源限制 | `allow all` + 安全组限 IP | `127.0.0.1/32` |
| 客户端连 | `<公网IP>:3128` | `127.0.0.1:3128`（本地隧道） |
| 需要 frpc/sshd | 否 | 是 |
| 需要公网 IP | 是 | 否 |
| 加密 | 无（HTTP 明文，建议限 IP） | SSH 加密 |

---

## 踩坑记录

1. **CloudStudio 端口预览不能当代理**：它是 HTTP 网关（Server: stgw），对 `CONNECT` 返回 400，SSH 协议也返回 400。必须用 frp TCP 隧道或公网 IP 直连。
2. **无公网 IP**：`hostname -I` 只有内网地址，外部 IP 查询返回多个不同地址（共享 NAT 出口），不能靠"公网 IP:3128"直连。
3. **无 systemd**：`systemctl` 报 "System has not been booted with systemd"。PID 1 是 supervisord，必须走 `/usr/local/share/supervisor/*.conf` 自启。
4. **Squid 配置 `0.0.0.0/0`**：Squid 会报 "needs to be replaced by the term 'all'"，直接用 `http_access allow all`。
5. **frp 隧道回环**：从本机连 `frp域名:端口` 可能超时（NAT 回环），外部连正常，以外部测试为准。
6. **Windows bat 中文乱码**：bat 必须纯 ASCII + CRLF（加 `.gitattributes: *.bat text eol=crlf`）。
7. **plink 交互提示**：不加 `-batch` 会停在 "Press Return to begin session."。
8. **Squid 认证**：早期配过 basic 认证，后去掉——模式 A 靠安全组限 IP，模式 B 靠 SSH 隧道入口，都无需代理密码。
9. **陈旧 PID 文件导致 Squid 起不来**：Squid 异常退出后 `/run/squid.pid` 残留，PID 可能被复用给别的进程（如 agent-server），Squid 误判"已在运行"而拒绝启动，supervisord 反复重启失败。解决：supervisor 配置里启动前删 PID 文件：
   ```ini
   command=/bin/sh -c "rm -f /run/squid.pid && exec /usr/sbin/squid -N -d 1"
   ```
   手动恢复：`rm -f /run/squid.pid && squid -N -d 1`。

---

## 可选：给 Squid 加密码（模式 A 若不想限 IP）

```bash
apt-get install -y apache2-utils
htpasswd -c /etc/squid/passwd proxyuser   # 输入密码
```
配置加：
```
auth_param basic program /usr/lib/squid/basic_ncsa_auth /etc/squid/passwd
auth_param basic realm proxy
acl authenticated proxy_auth REQUIRED
http_access allow authenticated
http_access deny all
```
客户端：`curl -x http://<IP>:3128 -U proxyuser:<密码> ...`

---

## 当前配置速查

| 项 | 本机值 |
| --- | --- |
| 模式 | B（无公网 IP + frp + SSH） |
| Squid 端口 | 3128 |
| Squid 来源 | `allow all`（已改，但因无公网 IP 外部仍连不上） |
| 自启 | supervisord `/usr/local/share/supervisor/squid.conf` |
| frp | 见 `/etc/frpc.ini` |
