# 代理服务器搭建全过程（可复用）

本文件记录在这台机器上搭建 HTTP 代理的完整过程，用于**同配置机器复用**。
环境：Ubuntu 24.04 容器，**无公网 IP**、**无 systemd**（PID 1 是 supervisord）、已有 **frp 内网穿透**把本机 22 端口映射到公网。

## 架构

```
你的 Windows --SSH -L 3128--> frp 公网:端口 --> 本机 127.0.0.1:22 (sshd)
                                                      |
                                          本机 127.0.0.1:3128 (Squid)
                                                      |
                                                  外网
```

关键点：**Squid 只监听/允许回环 127.0.0.1**，外部无法直连；安全靠 SSH 隧道 + frp 提供，不需要给 Squid 设密码，也不需要给机器绑公网 IP。

---

## 前置条件

1. 本机已有 frp 客户端（frpc）由 supervisord 托管，配置 `/etc/frpc.ini` 形如：
   ```ini
   [common]
   user = <frp用户>
   sakura_mode = true
   login_fail_exit = false
   server_addr = <frp服务器域名>
   server_port = 8088

   [ssh]
   type = tcp
   local_ip = 127.0.0.1
   local_port = 22
   remote_port = <公网映射端口>
   ```
   验证隧道：`timeout 5 bash -c 'exec 3<>/dev/tcp/<frp服务器>/<端口> && head -c 60 <&3'`
   应返回 `SSH-2.0-OpenSSH_...`。

2. sshd 已运行并允许 root 登录（`PermitRootLogin yes`、`PasswordAuthentication yes`），root 密码已知。

3. 本机出网已可达目标站点（先直连测 `curl -I https://www.google.com`）。

---

## 服务端步骤（本机）

### 1. 安装 Squid
```bash
apt-get update
apt-get install -y --no-install-recommends squid apache2-utils
```

### 2. 配置 Squid（无密码，仅回环）
写 `/etc/squid/squid.conf`：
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
语法检查：`squid -k parse`（`WARNING: HTTP requires the use of Via` 可忽略）。

说明：
- 早期版本曾配置 basic 认证（`auth_param basic ...` + `acl authenticated`）；后改为无密码，因为唯一入口是 SSH 隧道，且避免明文密码。
- 若要恢复带密码：用 `htpasswd -c /etc/squid/passwd <user>` 生成密码文件，配置 `auth_param basic program /usr/lib/squid/basic_ncsa_auth /etc/squid/passwd` 与 `acl authenticated proxy_auth REQUIRED`，并把 `http_access allow allowed_ip` 改为 `http_access allow authenticated allowed_ip`。

### 3. 加入 supervisord 开机自启（关键：本机无 systemd）
写 `/usr/local/share/supervisor/squid.conf`（该目录是 supervisord 的 include 路径，与 frpc.conf、sshd.conf 同级）：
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
注意：必须用 `-N`（前台模式），不能 `-D`（daemon），否则 supervisor 管不住。

让 supervisord 重载：
```bash
# 停掉手动启动的 squid（如有）
squid -k shutdown 2>/dev/null || true
# 给 PID 1 发 SIGHUP 重载配置
kill -HUP 1
sleep 5
ss -tlnp | grep 3128   # 应看到 squid 监听
```
验证进程归属：`ps -ef | grep squid`，父进程应为 PID 1（supervisord）。

### 4. 本机自测
```bash
curl -x http://127.0.0.1:3128 -o /dev/null -w '%{http_code}\n' https://www.google.com
# 期望 200
tail -5 /var/log/squid/access.log
# 期望 TCP_TUNNEL/200 ... CONNECT www.google.com:443
```

---

## 客户端步骤（Windows）

### 方式一：Windows 自带 OpenSSH（手动输密码）
```powershell
ssh -N -L 3128:127.0.0.1:3128 -p <frp公网端口> root@<frp服务器域名>
# 提示密码时输入 root 密码
```
保持该窗口开着（隧道保持中）。

### 方式二：PuTTY plink（全自动，无需交互）
安装 PuTTY 后，双击 bat 或运行：
```bat
plink.exe -batch -N -L 3128:127.0.0.1:3128 -P <frp公网端口> -pw <root密码> root@<frp服务器域名>
```
- `-batch`：不提示 "Press Return to begin session"
- `-N`：只建隧道，不执行远程命令
- `-pw`：自动输密码

### 客户端验证
```powershell
curl.exe -x http://127.0.0.1:3128 -I https://www.google.com
# 期望 HTTP/1.1 200 Connection established
```
浏览器/应用：代理填 `127.0.0.1:3128`，因服务端已去认证，**无需用户名密码**。

---

## 踩坑记录（重要）

1. **CloudStudio 端口预览不能当代理**：预览域名是 HTTP 网关（Server: stgw），对 `CONNECT` 方法返回 400，SSH 协议也返回 400。必须用 frp 这类 TCP 隧道 + SSH。
2. **本机无公网 IP**：`hostname -I` 只有 172.x 内网地址，外部 IP 查询返回多个不同地址（共享 NAT 出口）。不能靠"公网 IP:3128"直连。
3. **无 systemd**：`systemctl` 报 "System has not been booted with systemd"。PID 1 是 supervisord，必须走 `/usr/local/share/supervisor/*.conf` 做自启。
4. **frp 隧道回环**：从本机连 `frp域名:端口` 有时超时（NAT 回环），但外部连正常。测试以外部客户端为准。
5. **Windows bat 中文乱码**：bat 文件必须纯 ASCII + CRLF 行尾（加 `.gitattributes`：`*.bat text eol=crlf`），否则 cmd 把中文按 GBK 解析成乱指令。
6. **plink 交互提示**：不加 `-batch` 会停在 "Access granted. Press Return to begin session."，加上后全自动。
7. **Squid 认证**：最初配了 basic 认证，后发现经 SSH 隧道入口只有回环，去掉认证更安全省事；但仍保留 IP 白名单。

---

## 安全说明

- Squid 仅允许 `127.0.0.1`，外部直连 3128 会被 `http_access deny all` 拒绝。
- 访问凭据是 SSH 的 root 密码（或公钥），不要写进公开仓库。
- frp 隧道端口对应本机 22，等同于把 SSH 暴露公网，务必保证 root 密码强度，或改用公钥认证并关闭密码登录。
- 用途请遵守云服务商条款与当地法规。

---

## 本次使用的实际值（部署时替换）

| 项 | 本机值 |
| --- | --- |
| frp 服务器 | 见 `/etc/frpc.ini` 的 `server_addr` |
| frp 公网端口 | 见 `/etc/frpc.ini` 的 `remote_port` |
| Squid 端口 | 3128 |
| 代理认证 | 无（仅回环 IP 限制） |
