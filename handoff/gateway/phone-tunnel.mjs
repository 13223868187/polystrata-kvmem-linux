#!/usr/bin/env node
/**
 * D:\ninfer\gateway\phone-tunnel.mjs
 *
 * 内置反向 SSH 隧道：把本机 127.0.0.1:<port> 映射到手机的 127.0.0.1:<port>，
 * 让手机侧永远只用 127.0.0.1 访问网关，不受热点网段漂移影响。
 *
 * 为什么放在网关里而不是单独的 ps1：
 *   - 网关起来隧道就起来，网关停了隧道就收掉，不再有"两个程序"的启动顺序问题；
 *   - 生命周期统一在 shutdown() 里收口，不会留下孤儿 ssh 进程；
 *   - /admin/status 里能直接看到隧道状态。
 *
 * 关键设计：手机热点 IP == 电脑的默认网关。Android 每次开热点都会随机换网段
 * （172.17 -> 10.37 -> 10.200），但没有 root 就改不了。所以这里**每次重连都重新
 * 解析默认网关**，网段怎么变都能自动跟上。
 */

import { spawn, execFile } from 'node:child_process';
import os from 'node:os';

const SSH = process.env.PHONE_TUNNEL_SSH || 'C:\\Windows\\System32\\OpenSSH\\ssh.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 手机热点地址 = 当前默认网关。
 * 排除 Tailscale / Loopback / 虚拟网卡，否则会拿到 100.64.x.x 的 tailnet 网关。
 */
function resolveHotspotIP() {
  const ps = [
    "$r = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue |",
    "  Where-Object { $_.InterfaceAlias -notmatch 'Tailscale|Loopback|vEthernet|Bluetooth|Npcap' } |",
    "  Sort-Object RouteMetric | Select-Object -First 1;",
    "if ($r) { Write-Output $r.NextHop }",
  ].join(' ');

  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps],
      { windowsHide: true, timeout: 8000 },
      (err, stdout) => {
        if (err) return resolve(null);
        const ip = String(stdout || '').trim().split(/\r?\n/).pop()?.trim();
        resolve(ip && /^\d+\.\d+\.\d+\.\d+$/.test(ip) ? ip : null);
      });
  });
}

export function createPhoneTunnel(options, log) {
  const cfg = options || {};
  const enabled = cfg.enabled !== false;
  const port = cfg.port ?? 8100;
  const sshAlias = cfg.sshAlias || 'phone';
  const reconnectMs = cfg.reconnectMs ?? 5000;
  const maxBackoffMs = cfg.maxBackoffMs ?? 60000;

  let child = null;
  let running = false;      // 用户层面的开关（stop 后不再重连）
  let attempt = 0;
  let lastError = null;
  let lastConnectedAt = null;
  let connects = 0;
  let currentHotspotIP = null;
  let loopPromise = null;

  // 兜底：网关被强杀（Stop-Process -Force，不触发 SIGTERM）时也要收掉 ssh，
  // 否则残留的 ssh 会占着手机侧的 127.0.0.1:<port>，下次启动 ExitOnForwardFailure 会连不上。
  process.on('exit', () => {
    if (child?.pid) {
      try {
        spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], {
          stdio: 'ignore', windowsHide: true, detached: true,
        }).unref();
      } catch { /* ignore */ }
    }
  });

  function status() {
    const alive = !!(child && child.exitCode === null && child.signalCode === null);
    return {
      enabled,
      running,
      connected: alive,
      pid: alive ? child.pid : null,
      port,
      sshAlias,
      hotspotIP: currentHotspotIP,
      connects,
      lastConnectedAt,
      lastError,
    };
  }

  function killChild() {
    if (!child) return;
    const pid = child.pid;
    child = null;
    if (!pid) return;
    // /T 连参数里的子进程一起收；忽略找不到的情况
    try {
      const p = spawn('taskkill', ['/F', '/T', '/PID', String(pid)], {
        stdio: 'ignore', windowsHide: true,
      });
      p.on('error', () => {});
    } catch { /* ignore */ }
  }

  /**
   * 清理上次崩溃留下的孤儿 ssh（命令行含 -R <port>:127.0.0.1:<port>）。
   * 不按名字 taskkill /IM ssh.exe —— 用户可能另有 ssh 会话。
   * 留着孤儿会让本次 ExitOnForwardFailure 直接失败，所以启动前必须先清。
   */
  function killStrayTunnels() {
    const marker = `-R ${port}:127.0.0.1:${port}`;
    const ps = [
      `Get-CimInstance Win32_Process -Filter "Name='ssh.exe'" -ErrorAction SilentlyContinue |`,
      `  Where-Object { $_.CommandLine -like '*${marker}*' } |`,
      `  ForEach-Object { taskkill /F /T /PID $_.ProcessId 2>$null | Out-Null; $_.ProcessId }`,
    ].join(' ');

    return new Promise((resolve) => {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps],
        { windowsHide: true, timeout: 8000 },
        (err, stdout) => {
          if (err) return resolve(0);
          const n = String(stdout || '').trim().split(/\r?\n/).filter((s) => /^\d+$/.test(s.trim())).length;
          resolve(n);
        });
    });
  }

  /** 单次连接尝试：解析网关 -> spawn ssh -> 等到进程退出 */
  async function attemptOnce() {
    const gw = await resolveHotspotIP();
    currentHotspotIP = gw;

    if (!gw) {
      lastError = '未找到热点网关（电脑可能没连手机热点）';
      return;
    }

    const args = [
      '-N',
      '-o', `HostName=${gw}`,
      '-o', 'ConnectTimeout=8',
      // 远端转发建不起来就让 ssh 直接退出，避免"看起来连上了其实没转发"
      '-o', 'ExitOnForwardFailure=yes',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=3',
      '-o', 'StrictHostKeyChecking=no',
      '-o', `UserKnownHostsFile=${os.homedir()}\\.ssh\\known_hosts`,
      '-R', `${port}:127.0.0.1:${port}`,
      sshAlias,
    ];

    log(`[tunnel] 连接手机 ${gw} (${sshAlias})，转发 ${port}:127.0.0.1:${port} -> 手机 127.0.0.1:${port}`);

    await new Promise((resolve) => {
      let settled = false;
      const done = () => { if (!settled) { settled = true; resolve(); } };

      let proc;
      try {
        proc = spawn(SSH, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
      } catch (e) {
        lastError = `无法启动 ssh: ${e?.message ?? e}`;
        return done();
      }

      child = proc;
      const startedAt = Date.now();
      let stderrTail = '';

      proc.stderr?.on('data', (d) => {
        stderrTail = (stderrTail + d.toString()).slice(-800);
      });

      // ssh -N 不打印任何成功信息，所以"活着"就是连通
      const readyTimer = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) {
          connects++;
          lastConnectedAt = new Date().toISOString();
          lastError = null;
          log(`[tunnel] 已连通（第 ${connects} 次）`);
        }
      }, 1200);

      proc.on('error', (e) => {
        lastError = `ssh 启动失败: ${e?.message ?? e}`;
      });

      proc.on('exit', (code, signal) => {
        clearTimeout(readyTimer);
        child = null;
        const ranS = Math.round((Date.now() - startedAt) / 1000);
        const why = stderrTail.trim().split(/\r?\n/).filter(Boolean).pop() || '';
        if (running) {
          lastError = why || `ssh 退出 code=${code} signal=${signal}`;
          log(`[tunnel] 断开（运行 ${ranS}s）${why ? ' — ' + why : ''}`);
        }
        done();
      });
    });
  }

  async function loop() {
    while (running) {
      attempt++;
      try {
        await attemptOnce();
      } catch (e) {
        lastError = String(e?.message ?? e);
        log(`[tunnel] 异常：${lastError}`);
      }
      if (!running) break;

      // 连上过就立刻重试（多半是网段变了）；连续失败则退避，最长 60s
      const delay = connects > 0 && attempt < 3
        ? reconnectMs
        : Math.min(reconnectMs * Math.max(1, attempt), maxBackoffMs);
      await sleep(delay);
      if (connects > 0) attempt = 0;
    }
  }

  return {
    status,
    start() {
      if (!enabled) { log('[tunnel] 已在 config.json 中禁用（phoneTunnel.enabled=false）'); return; }
      if (running) return;
      running = true;
      attempt = 0;
      log(`[tunnel] 启动：把本机 127.0.0.1:${port} 反向映射到手机`);
      loopPromise = (async () => {
        // 先把上次残留的孤儿 ssh 清掉，否则远端端口仍被占，本次转发必然失败
        const stray = await killStrayTunnels();
        if (stray > 0) log(`[tunnel] 清理残留 ssh ${stray} 个`);
        await loop();
      })();
    },
    async stop() {
      if (!running && !child) return;
      running = false;
      killChild();
      // 等循环自然退出，最多 3 秒
      if (loopPromise) {
        await Promise.race([loopPromise, sleep(3000)]);
        loopPromise = null;
      }
      log('[tunnel] 已停止');
    },
    /** 强制重连：网段变了但 ssh 还没自己发现时，可以从 /admin/tunnel 手动踢一下 */
    async restart() {
      killChild();
      attempt = 0;
      log('[tunnel] 手动重连');
    },
  };
}
