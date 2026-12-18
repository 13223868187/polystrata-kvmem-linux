# 网关移植补丁说明（`D:\ninfer\gateway` → Linux）

本目录只放**配置**与**补丁说明**，不放 `server.mjs` 本体（62.9 KB，从原机器带过来更省事）。
把原 `server.mjs` 拷到本目录后，按下面 6 处改。

---

## 一、必改 6 处

### 1. 杀进程：`taskkill` → `SIGKILL`

`server.mjs:143`（以及 148、159 行的两处调用）

```diff
- await runCmd('taskkill', ['/F', '/T', '/PID', String(pid)]);
+ try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch {} }
```

> 前提：`spawn` 时加 `detached: true`，让子进程自成一个进程组，`-pid` 才能一次杀掉 `python → strata-poly` 这条链。
> 若不改 `detached`，退回 `spawn('pkill', ['-9', '-P', String(pid)])` 只杀直接子进程。

### 2. 清理残留进程：PowerShell → `pgrep` / `pkill`

`server.mjs:152-175` 的 `killOwnedBackends()` 整段替换。原文是拼一段 PowerShell 脚本交给 `powershell.exe -Command`，用 `Get-CimInstance Win32_Process` 按可执行名与路径 `D:\ninfer\*` 过滤。

```diff
- async function killOwnedBackends() {
-   const script = `
-     Get-CimInstance Win32_Process | Where-Object {
-       ($_.Name -in @('llama-server.exe','infer-serve.exe','strata-poly.exe','strata-vision.exe','ninfer-kvmem-server.exe') -or
-        $_.CommandLine -match 'polystrata[\\\\/]server\\.py') -and
-       $_.ExecutablePath -like 'D:\\ninfer\\*'
-     } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
-   `;
-   await runCmd('powershell.exe', ['-NoProfile','-NonInteractive','-Command', script]);
- }
+ async function killOwnedBackends() {
+   const patterns = [
+     'strata-poly', 'strata-vision',
+     'polystrata/server\\.py', 'tools/polystrata/server\\.py',
+     'ninfer-kvmem-server',
+   ];
+   for (const p of patterns) {
+     try {
+       const out = await runCmdCapture('pgrep', ['-f', p]);
+       for (const line of out.split('\n')) {
+         const pid = parseInt(line.trim(), 10);
+         if (Number.isInteger(pid) && pid !== process.pid) {
+           try { process.kill(pid, 'SIGKILL'); } catch {}
+         }
+       }
+     } catch { /* pgrep 无匹配时退出码 1，忽略 */ }
+   }
+ }
```

`runCmd` 原本丢弃输出，需要补一个返回 stdout 的 `runCmdCapture`：

```js
function runCmdCapture(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.on('error', reject);
    p.on('close', (code) => (code === 0 || code === 1 ? resolve(out) : reject(new Error(`${cmd} exit ${code}`))));
  });
}
```

### 3. PATH 分隔符：`;` → `:`

`server.mjs:392`

```diff
- env.PATH = [...sp.pathPrepend, cur].filter(Boolean).join(';');
+ env.PATH = [...sp.pathPrepend, cur].filter(Boolean).join(path.delimiter);
```

`path.delimiter` 在 Linux 上就是 `':'`，跨平台安全。

### 4. 监听地址：`"::"` → `"0.0.0.0"`

`config.json` 的 `host` 字段（`server.mjs:40-42` 读它）。

```diff
- "host": "::",
+ "host": "0.0.0.0",
```

原因：Windows 上 Node 绑 `::` 默认不设 `IPV6_V6ONLY`，一个 socket 同时收 IPv4/IPv6；Linux 上 `::` 默认只收 IPv6，IPv4 客户端连不上。若确实要双栈，改 `server.listen(port, host, { ipv6Only: false })` 并保留 `"::"`。

### 5. 手机隧道：整段禁用

`phone-tunnel.mjs` 硬编码了 Windows 路径与工具：

| 行 | 内容 |
| --- | --- |
| 21 | `const SSH = process.env.PHONE_TUNNEL_SSH \|\| 'C:\\Windows\\System32\\OpenSSH\\ssh.exe';` |
| 37, 120 | `execFile('powershell.exe', ...)` |
| 69, 99 | `spawn('taskkill', ...)` |
| 114 | `Get-CimInstance Win32_Process -Filter "Name='ssh.exe'"` |

`config.linux.json` 里已把 `phoneTunnel` 设成 `{"enabled": false}`，`server.mjs` 会跳过整个模块。要在 Linux 上恢复这个能力，把 `SSH` 改成 `'ssh'`、`taskkill` 改成 `process.kill`、PowerShell 查进程改成 `pgrep -f 'ssh .*-R'`，工作量约 1 小时。

### 6. 启动/停止脚本：`.bat`/`.ps1` → `.sh`

原包里的 `start-gateway.bat`（`chcp 936`、`where node`、`pause`）、`stop-gateway.bat`、`stop-gateway.ps1`、`unload-models.ps1` 全部是 Windows 专用，不打包。等价的：

```bash
# start-gateway.sh
#!/bin/bash
cd "$(dirname "$0")"
exec node server.mjs

# stop-gateway.sh
#!/bin/bash
pkill -f 'node .*server\.mjs' && echo stopped || echo 'not running'
```

`unload-models.ps1`（释放显存）在 Linux 上对应：

```bash
# unload-models.sh —— 杀掉所有推理进程，显存自然释放
pkill -f 'strata-poly|polystrata/server\.py|llama-server|infer-serve' || true
nvidia-smi --query-gpu=memory.used --format=csv
```

---

## 二、不要改的 3 处

### 1. undici 超时补丁（`server.mjs:26-31`）

```js
import { Agent, setGlobalDispatcher } from 'undici';
setGlobalDispatcher(new Agent({ headersTimeout: 1_800_000, bodyTimeout: 1_800_000 }));
```

**必须保留。** Node 内置 fetch 默认 `headersTimeout` 300 秒，KVMem 处理 128K token 的 prefill 要 5 分钟以上，会在网关这层先抛 `UND_ERR_HEADERS_TIMEOUT`，客户端看到 502。Linux 上同样会踩。

### 2. 全部路由

`/v1/models`、`/v1/models/:id`、`/v1/credits`、`/health`、`/admin/status`、`/admin/tunnel`、`/admin/tunnel/reconnect`、`/admin/unload`、`/admin/reasoning-cache`(+`/clear`)、`/v1/chat/completions`、`/chat/completions`、`/v1/*`、`/api/*` —— 全是纯 Node `http` 实现，零平台依赖。

### 3. `--host/--port` 插入位置（`server.mjs:375-380`）

```js
const hostArgs = ['--host', '127.0.0.1', '--port', String(port)];
const sepAt = args.indexOf('--');
if (sepAt >= 0) args.splice(sepAt, 0, ...hostArgs);
else args.push(...hostArgs);
```

`server.py` 用 `argparse.REMAINDER` 收 `--` 之后的参数，所以 `--host/--port` 必须插在**第一个** `--` 之前，否则会被当成 worker 参数报 `unrecognized arguments`。这段逻辑与平台无关，别动。

---

## 三、`windowsHide` 与错误文案

- `server.mjs:403` 的 `windowsHide: true`：Linux 上是无操作选项，留着不影响
- `server.mjs:1513` 错误文案 `'Ollama 未运行，请先启动 5-ollama.bat'`：顺手改成 `'Ollama 未运行，请先 systemctl start ollama'`
- `server.mjs:75`、`:388` 注释里提到 `.bat`/`native-process.ps1`：只是注释，不影响运行

---

## 四、验证清单

改完后逐条确认：

```bash
# 1. 语法
node --check server.mjs

# 2. 起网关（不启动任何后端）
node server.mjs &
sleep 2
curl -s http://127.0.0.1:8100/health
curl -s http://127.0.0.1:8100/v1/models | jq '.data[].id'

# 3. 懒启动一条 polystrata（会拉起 python + strata-poly）
curl -s http://127.0.0.1:8100/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"qwen4-35b-a3b-ud-iq2xs","messages":[{"role":"user","content":"hi"}],"max_tokens":8}'

# 4. 切换模型，确认旧进程被杀干净
curl -s ... -d '{"model":"qwen4-35b-a3b-gsq-iq2s", ...}'
pgrep -af 'strata-poly'   # 应该只剩一个

# 5. 128K 长 prompt 不超时（关键，验证 undici 补丁还在）
python3 - <<'PY'
import json, urllib.request
body = {"model":"qwen4-35b-a3b-ud-iq2xs",
        "messages":[{"role":"user","content":"x"*400000}],
        "max_tokens":8}
req = urllib.request.Request("http://127.0.0.1:8100/v1/chat/completions",
        data=json.dumps(body).encode(), headers={"Content-Type":"application/json"})
print(urllib.request.urlopen(req, timeout=900).read()[:200])
PY
```

5 条全过才算移植完成。
