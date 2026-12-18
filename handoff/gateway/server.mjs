#!/usr/bin/env node
/**
 * D:\ninfer\gateway\server.mjs
 *
 * 统一模型网关：一个端口（默认 8100）同时暴露
 *   - Ollama 的 5 个模型（走原生 /api/chat 以支持 num_ctx / think）
 *   - 8 个 llama.cpp Bonsai 变体（懒启动，同一时刻只跑一个）
 *   - 1 个 NInfer 玩具模型（懒启动）
 *
 * 对外协议：OpenAI 兼容 + dsh-openai-metadata SPEC v1.1 扩展字段。
 *
 * 设计约束（8GB 显存）：
 *   - llama / ninfer 后端同一时刻只能有一个在跑，切换时先杀旧的。
 *   - 启动 llama 前会把 Ollama 已加载的模型卸载（keep_alive:0）腾显存。
 */

import http from 'node:http';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPhoneTunnel } from './phone-tunnel.mjs';

// Node 内置 fetch（undici）默认 headersTimeout 300 秒。
// KVMem 处理 128K token 的 prefill 要 5 分以上、250K 要 5 分钟，
// 会在网关这一层先抛 UND_ERR_HEADERS_TIMEOUT，客户端看到 502。
// 覆盖全局 dispatcher，把两个超时都拉到 30 分钟。
import { Agent, setGlobalDispatcher } from 'undici';
setGlobalDispatcher(new Agent({ headersTimeout: 1_800_000, bodyTimeout: 1_800_000 }));

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.join(__dirname, 'config.json');
const LOG_DIR = path.join(__dirname, 'logs');

const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));

const PORT = cfg.port ?? 8100;
// Linux 上绑 '::' 默认只收 IPv6（不设 IPV6_V6ONLY），IPv4 客户端连不上；
// 所以默认改成 '0.0.0.0'。要双栈就把 host 写 '::' 并在 listen 时传 { ipv6Only: false }。
const HOST = cfg.host ?? '0.0.0.0';
const OLLAMA = cfg.ollamaBase ?? 'http://127.0.0.1:11434';
const INTERNAL_LLAMA_PORT = cfg.internalLlamaPort ?? 8199;
const INTERNAL_NINFER_PORT = cfg.internalNinferPort ?? 8198;
const INTERNAL_POLYSTRATA_PORT = cfg.internalPolystrataPort ?? 8197;

/** 后端 → 内部端口 */
function backendPort(backend) {
  if (backend === 'ninfer') return INTERNAL_NINFER_PORT;
  if (backend === 'polystrata') return INTERNAL_POLYSTRATA_PORT;
  return INTERNAL_LLAMA_PORT;
}

/** 健康检查路径：llama.cpp 有 /health；ninfer 与 KVMem 用 /v1/models */
function backendHealthPath(backend) {
  return backend === 'llama' ? '/health' : '/v1/models';
}

/** 需要把 reasoning_effort 归一化到白名单的后端 */
function needsEffortNormalization(backend) {
  return backend === 'llama' || backend === 'polystrata';
}
const LOAD_TIMEOUT = cfg.loadTimeoutMs ?? 240000;
const LOG_REQ = cfg.logRequests ?? true;

fs.mkdirSync(LOG_DIR, { recursive: true });

/* ------------------------------------------------------------------ */
/* 日志                                                                */
/* ------------------------------------------------------------------ */

const stamp = () => new Date().toISOString().slice(11, 23);
// 2026-11-30: 控制台 + 文件双写。
// 之前靠 start-gateway.bat 的 `>> logs\boot.log 2>> logs\boot.err.log` 重定向，
// 结果双击后控制台一片黑、用户以为没启动。现在 node 自己两处都写。
const BOOT_LOG = path.join(LOG_DIR, 'boot.log');
const BOOT_ERR = path.join(LOG_DIR, 'boot.err.log');
const fmtArg = (x) => {
  if (typeof x === 'string') return x;
  if (x instanceof Error) return x.stack ?? x.message;
  try { return JSON.stringify(x); } catch { return String(x); }
};
const tee = (file, line) => { try { fs.appendFileSync(file, line + '\n'); } catch { /* ignore */ } };
const log = (...a) => {
  const line = `[${stamp()}] ${a.map(fmtArg).join(' ')}`;
  console.log(line);
  tee(BOOT_LOG, line);
};
const errlog = (...a) => {
  const line = `[${stamp()}] ${a.map(fmtArg).join(' ')}`;
  console.error(line);
  tee(BOOT_ERR, line);
};

/* ------------------------------------------------------------------ */
/* 手机反向隧道                                                        */
/* ------------------------------------------------------------------ */

/**
 * 把本机 127.0.0.1:PORT 反向映射到手机的 127.0.0.1:PORT，手机侧只需访问回环地址。
 * 见 phone-tunnel.mjs；config.json 里 phoneTunnel 可关闭或改端口。
 */
const tunnel = createPhoneTunnel(
  { port: PORT, ...(cfg.phoneTunnel ?? {}) },
  log,
);

/* ------------------------------------------------------------------ */
/* 后端状态                                                            */
/* ------------------------------------------------------------------ */

/** 当前在跑的本地后端（llama / ninfer），同一时刻最多一个 */
let live = null; // { id, backend, port, proc, startedAt }
/** 串行化启动/切换，避免并发请求各自拉一个进程 */
let switchChain = Promise.resolve();
const serialize = (fn) => {
  const p = switchChain.then(fn, fn);
  switchChain = p.catch(() => {});
  return p;
};

/* ------------------------------------------------------------------ */
/* 工具                                                                */
/* ------------------------------------------------------------------ */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function runCmd(cmd, args) {
  return new Promise((resolve) => {
    try {
      const p = spawn(cmd, args, { stdio: 'ignore', windowsHide: true });
      p.on('exit', (code) => resolve(code ?? 0));
      p.on('error', () => resolve(-1));
    } catch {
      resolve(-1);
    }
  });
}

async function killProc(pid) {
  if (!pid) return;
  // Linux：先杀整个进程组（detached:true 时子进程自成一组，能一次带走 python → strata-poly 这条链），
  // 失败再退回单进程。Windows 上 process.kill 不支持负 pid，会走 catch。
  try { process.kill(-pid, 'SIGKILL'); return; } catch { /* fallthrough */ }
  try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ }
}

/**
 * 只杀我们自己起的后端进程。
 * 不能用 pkill -f llama-server —— Ollama 内部也用同名进程，一刀切会把 Ollama 正在跑的模型一起干掉。
 * 这里按命令行特征筛，只清理本项目的：
 *   - strata-poly / strata-vision（KVMem worker）
 *   - polystrata/server.py（KVMem 前端）
 *   - infer-serve / ninfer-kvmem-server（ninfer 后端）
 *   - llama-server 但命令行里带本仓库路径的（避免误伤 Ollama）
 */
async function killOwnedBackends() {
  const patterns = [
    'strata-poly',
    'strata-vision',
    'polystrata/server\\.py',
    'infer-serve',
    'ninfer-kvmem-server',
    'llama-server.*kvmem',
  ];
  let killed = 0;
  for (const pat of patterns) {
    let out = '';
    try {
      out = await new Promise((resolve) => {
        const p = spawn('pgrep', ['-f', pat], { stdio: ['ignore', 'pipe', 'ignore'] });
        let buf = '';
        p.stdout.on('data', (d) => { buf += d.toString(); });
        p.on('close', () => resolve(buf));
        p.on('error', () => resolve(''));
      });
    } catch {
      continue;
    }
    for (const line of out.split('\n')) {
      const pid = parseInt(line.trim(), 10);
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
        try { process.kill(pid, 'SIGKILL'); killed++; } catch { /* 已退出 */ }
      }
    }
  }
  return killed;
}

async function httpJson(url, opts = {}, timeoutMs = 5000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await fetch(url, { ...opts, signal: ac.signal });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON */ }
    return { ok: r.ok, status: r.status, json, text };
  } catch (e) {
    return { ok: false, status: 0, json: null, text: String(e?.message ?? e) };
  } finally {
    clearTimeout(t);
  }
}

async function waitHealthy(port, pathname, timeoutMs, proc) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    // 进程提前退出就别再空等了（参数错误会立刻死）
    if (proc && proc.exitCode !== null) return { ok: false, exited: true, code: proc.exitCode };
    const r = await httpJson(`http://127.0.0.1:${port}${pathname}`, {}, 2000);
    if (r.ok) return { ok: true };
    await sleep(500);
  }
  return { ok: false, exited: false };
}

/* ------------------------------------------------------------------ */
/* Ollama 辅助                                                         */
/* ------------------------------------------------------------------ */

async function ollamaLoaded() {
  const r = await httpJson(`${OLLAMA}/api/ps`, {}, 3000);
  if (!r.ok || !r.json?.models) return [];
  return r.json.models.map((m) => m.name || m.model).filter(Boolean);
}

async function ollamaUnloadAll() {
  const loaded = await ollamaLoaded();
  for (const name of loaded) {
    await httpJson(`${OLLAMA}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: name, keep_alive: 0 }),
    }, 10000);
  }
  if (loaded.length) log('ollama 卸载：', loaded.join(', '));
  return loaded;
}

let showCache = new Map(); // name -> { at, info }
const SHOW_TTL = 60000;

async function ollamaShow(name) {
  const c = showCache.get(name);
  if (c && Date.now() - c.at < SHOW_TTL) return c.info;
  const r = await httpJson(`${OLLAMA}/api/show`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: name }),
  }, 8000);
  const info = r.ok ? r.json : null;
  if (info) showCache.set(name, { at: Date.now(), info });
  return info;
}

/* ------------------------------------------------------------------ */
/* 模型清单（config + Ollama 动态发现）                                */
/* ------------------------------------------------------------------ */

const configModels = cfg.models ?? [];
const byId = new Map(configModels.map((m) => [m.id, m]));

function modalitiesFromCaps(caps) {
  const out = ['text'];
  if (caps?.includes('vision')) out.push('image');
  if (caps?.includes('audio')) out.push('audio');
  return out;
}

function ollamaArch(info) {
  const mi = info?.model_info ?? {};
  const key = Object.keys(mi).find((k) => k.endsWith('.context_length'));
  return key ? key.slice(0, -'.context_length'.length) : null;
}

function modelRecord(m) {
  const rec = {
    id: m.id,
    object: 'model',
    created: m.created ?? 0,
    owned_by: m.owned_by ?? 'gateway',
  };
  if (m.name) rec.name = m.name;

  const ctx = m.context_length;
  const maxOut = m.max_completion_tokens;
  if (ctx || maxOut) {
    rec.top_provider = {};
    if (ctx) rec.top_provider.context_length = ctx;
    if (maxOut) rec.top_provider.max_completion_tokens = maxOut;
    if (ctx) rec.context_length = ctx;
  }

  const input = m.input ?? ['text'];
  rec.architecture = {
    input_modalities: input,
    output_modalities: ['text'],
    modality: `${input.join('+')}->text`,
  };

  if (m.reasoning) {
    const r = { supported_efforts: m.reasoning.supported_efforts ?? [] };
    if (m.reasoning.default_effort) r.default_effort = m.reasoning.default_effort;
    if (typeof m.reasoning.mandatory === 'boolean') r.mandatory = m.reasoning.mandatory;
    rec.reasoning = r;
  }

  if (Array.isArray(m.supported_parameters)) rec.supported_parameters = m.supported_parameters;

  // 本地模型免费
  rec.pricing = { unit: 'credits', per: 1000, prompt: '0', completion: '0' };

  return rec;
}

async function buildModelList() {
  const out = configModels.map(modelRecord);
  const seen = new Set(configModels.map((m) => m.id));
  const hidden = new Set(Array.isArray(cfg.hidden) ? cfg.hidden : []);

  // 动态补上 config 里没写、但 Ollama 里存在的模型
  const tags = await httpJson(`${OLLAMA}/api/tags`, {}, 4000);
  const list = tags.ok ? (tags.json?.models ?? []) : [];
  for (const t of list) {
    const name = t.name ?? t.model;
    if (!name || seen.has(name) || hidden.has(name)) continue;
    seen.add(name);
    const info = await ollamaShow(name);
    const arch = ollamaArch(info);
    const ctx = arch ? info?.model_info?.[`${arch}.context_length`] : undefined;
    const caps = info?.capabilities ?? [];
    out.push(modelRecord({
      id: name,
      name: `${name}（自动发现）`,
      owned_by: 'ollama',
      context_length: ctx,
      max_completion_tokens: 16384,
      input: modalitiesFromCaps(caps),
      reasoning: caps.includes('thinking')
        ? { supported_efforts: ['none', 'medium'], default_effort: 'medium', mandatory: false }
        : undefined,
      supported_parameters: ['max_tokens', 'temperature', 'top_p', 'top_k', 'stop', 'seed', 'tools', 'tool_choice', 'reasoning', 'reasoning_effort'],
    }));
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 后端启动 / 切换                                                     */
/* ------------------------------------------------------------------ */

function logFileFor(id) {
  const safe = id.replace(/[^A-Za-z0-9._-]+/g, '_');
  return path.join(LOG_DIR, `${safe}.log`);
}

async function stopLive(reason) {
  if (!live) return;
  log(`停止 ${live.id}（${reason}）`);
  try { await killProc(live.proc?.pid); } catch { /* ignore */ }
  // 兜底：只清 D:\ninfer 下的后端，绝不碰 Ollama 自己的 llama-server
  const n = await killOwnedBackends();
  if (n > 0) log(`  清理残留 ${n} 个进程`);
  live = null;
  await sleep(600);
}

async function startBackend(model) {
  const sp = model.spawn;
  if (!sp) throw new Error(`模型 ${model.id} 缺少 spawn 配置`);

  const port = backendPort(model.backend);

  // 已经是对的这个模型就直接用
  if (live && live.id === model.id) return live;

  await stopLive('切换模型');

  if (cfg.evictOllamaBeforeLlama !== false) {
    await ollamaUnloadAll();
  }

  const args = [...(sp.args ?? [])];
  // 端口与监听地址由网关注入，避免脚本里写死
  // KVMem 的 server.py 重复传 --host/--port 是安全的（argparse 后者覆盖前者）
  // 但 config 里可以用单独的 `--` 把 worker（strata-poly.exe）参数透传给包装器；
  // 包装器只认 `--` 之前的选项，所以 --host/--port 必须插在 `--` 之前，否则会被
  // 当成 worker 参数而报 "unrecognized arguments"。
  const hostArgs = ['--host', '127.0.0.1', '--port', String(port)];
  const sepAt = args.indexOf('--');
  if (sepAt >= 0) args.splice(sepAt, 0, ...hostArgs);
  else args.push(...hostArgs);
  if (model.backend === 'ninfer' && sp.args?.includes('--model-id')) {
    // ninfer 已在 args 里带 --model-id
  }

  const out = fs.openSync(logFileFor(model.id), 'a');
  const env = { ...process.env, ...(sp.env ?? {}) };
  // spawn.pathPrepend：worker 二进制不在 PATH 里时（如 CUDA 运行库在 /usr/local/cuda/lib64），
  // 直接 spawn 会找不到 .so。用 path.delimiter 拼，Linux 是 ':'、Windows 是 ';'。
  if (Array.isArray(sp.pathPrepend) && sp.pathPrepend.length) {
    const cur = env.PATH ?? env.Path ?? '';
    env.PATH = [...sp.pathPrepend, cur].filter(Boolean).join(path.delimiter);
  }

  log(`启动 ${model.id} → :${port}`);
  log(`  ${sp.engine}`);
  log(`  ${args.join(' ')}`);

  const proc = spawn(sp.engine, args, {
    cwd: sp.cwd ?? path.dirname(sp.engine),
    env,
    stdio: ['ignore', out, out],
    // detached:true 让子进程自成进程组，killProc 才能用 -pid 一次杀掉 python → strata-poly 整条链
    detached: true,
    windowsHide: true,
  });

  proc.on('exit', (code, sig) => {
    if (live && live.proc === proc) {
      errlog(`${model.id} 退出 code=${code} sig=${sig}`);
      live = null;
    }
  });

  live = { id: model.id, backend: model.backend, port, proc, startedAt: Date.now() };

  const healthPath = backendHealthPath(model.backend);
  const h = await waitHealthy(port, healthPath, LOAD_TIMEOUT, proc);
  if (!h.ok) {
    await stopLive('启动失败');
    const tail = readLogTail(logFileFor(model.id), 20);
    const why = h.exited ? `进程已退出 code=${h.code}` : `启动超时（${LOAD_TIMEOUT}ms）`;
    throw new Error(`模型 ${model.id} ${why}。日志尾部：\n${tail}`);
  }
  log(`${model.id} 就绪（${((Date.now() - live.startedAt) / 1000).toFixed(1)}s）`);
  return live;
}

function readLogTail(file, lines = 20) {
  try {
    const all = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
    return all.slice(-lines).join('\n');
  } catch {
    return '(无法读取日志)';
  }
}

/* ------------------------------------------------------------------ */
/* 请求体转换：OpenAI → Ollama 原生 /api/chat                          */
/* ------------------------------------------------------------------ */

function extractImages(content) {
  const images = [];
  let text = '';
  if (typeof content === 'string') return { text: content, images };
  if (Array.isArray(content)) {
    for (const part of content) {
      if (part?.type === 'text') text += part.text ?? '';
      else if (part?.type === 'image_url') {
        const url = part.image_url?.url ?? '';
        const m = /^data:[^;]+;base64,(.*)$/s.exec(url);
        if (m) images.push(m[1]);
      }
    }
  }
  return { text, images };
}

// OpenAI 线上格式里 assistant.tool_calls[].function.arguments 是【JSON 字符串】，
// 而 Ollama 原生 /api/chat 要求它是【对象】。直接透传会让 llama.cpp/Go 侧把它当成
// 缺失右括号的对象去解析，报 `Value looks like object, but can't find closing '}' symbol` 的 400。
// 这里统一做 string -> object 归一化；解析失败的（历史里被 num_predict 截断的半截 JSON）
// 退化成 {}，保证多轮工具会话能继续而不是整轮 400。
function parseToolArguments(args) {
  if (args == null) return {};
  if (typeof args === 'object') return args;
  if (typeof args !== 'string') return { value: args };
  const raw = args.trim();
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    return v !== null && typeof v === 'object' ? v : { value: v };
  } catch {
    // 轻度修复：补齐被截断的右括号/右引号
    let s = raw;
    let depth = 0, inStr = false, esc = false;
    for (const ch of s) {
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === '"') { inStr = !inStr; continue; }
      if (inStr) continue;
      if (ch === '{' || ch === '[') depth++;
      else if (ch === '}' || ch === ']') depth--;
    }
    if (inStr) s += '"';
    for (; depth > 0; depth--) s += '}';
    try {
      const v = JSON.parse(s);
      return v !== null && typeof v === 'object' ? v : {};
    } catch {
      return {};
    }
  }
}

function normalizeToolCalls(tcs) {
  if (!Array.isArray(tcs) || !tcs.length) return undefined;
  return tcs.map((tc) => ({
    ...tc,
    type: tc?.type ?? 'function',
    function: {
      name: tc?.function?.name ?? '',
      arguments: parseToolArguments(tc?.function?.arguments),
    },
  }));
}

function toOllamaChat(body, model) {
  const messages = [];
  const raw = body.messages ?? [];

  // tool_call_id -> function name，用于补全 tool 消息的 tool_name
  const callNames = new Map();
  for (const m of raw) {
    if (Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        const id = tc?.id;
        const nm = tc?.function?.name;
        if (id && nm) callNames.set(id, nm);
      }
    }
  }

  for (const m of raw) {
    const msg = { role: m.role };
    if (m.role === 'tool') {
      msg.role = 'tool';
      msg.content = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '');
      const name = m.tool_name ?? (m.tool_call_id ? callNames.get(m.tool_call_id) : undefined);
      if (name) msg.tool_name = name;
      messages.push(msg);
      continue;
    }
    if (m.role === 'assistant') {
      // 思考模型有时把正文留在 reasoning/content；保持原样，只归一化 tool_calls
      const { text, images } = extractImages(m.content);
      msg.content = text;
      if (images.length) msg.images = images;
      const tcs = normalizeToolCalls(m.tool_calls);
      if (tcs) msg.tool_calls = tcs;
      if (m.name) msg.name = m.name;
      messages.push(msg);
      continue;
    }
    const { text, images } = extractImages(m.content);
    msg.content = text;
    if (images.length) msg.images = images;
    const tcs = normalizeToolCalls(m.tool_calls);
    if (tcs) msg.tool_calls = tcs;
    if (m.name) msg.name = m.name;
    messages.push(msg);
  }

  const options = {};
  if (body.max_tokens != null) options.num_predict = body.max_tokens;
  else if (body.max_completion_tokens != null) options.num_predict = body.max_completion_tokens;
  if (body.temperature != null) options.temperature = body.temperature;
  if (body.top_p != null) options.top_p = body.top_p;
  if (body.top_k != null) options.top_k = body.top_k;
  if (body.min_p != null) options.min_p = body.min_p;
  if (body.presence_penalty != null) options.presence_penalty = body.presence_penalty;
  if (body.frequency_penalty != null) options.frequency_penalty = body.frequency_penalty;
  if (body.seed != null) options.seed = body.seed;
  if (Array.isArray(body.stop) && body.stop.length) options.stop = body.stop;
  else if (typeof body.stop === 'string') options.stop = [body.stop];

  // 上下文：网关按模型配置显式下发，避免 Ollama 回退到 OLLAMA_CONTEXT_LENGTH
  if (model.context_length) options.num_ctx = model.context_length;

  // 模型自带推理参数（如 num_gpu=99 强制全部层上 GPU）。请求里的同名字段优先。
  if (model.ollama_options && typeof model.ollama_options === 'object') {
    for (const [k, v] of Object.entries(model.ollama_options)) {
      if (options[k] == null) options[k] = v;
    }
  }

  const out = {
    model: model.id,
    messages,
    stream: !!body.stream,
    options,
  };
  if (Array.isArray(body.tools) && body.tools.length) out.tools = body.tools;

  // 思考开关
  const effort = body.reasoning_effort ?? body.reasoning?.effort;
  if (effort === 'none' || effort === 'off' || body.think === false) {
    out.think = false;
  } else if (effort) {
    out.think = true;
  }
  if (body.think === true) out.think = true;

  return out;
}

/* ------------------------------------------------------------------ */
/* 响应转换：Ollama 原生 → OpenAI                                      */
/* ------------------------------------------------------------------ */

function mapFinishReason(doneReason) {
  if (!doneReason) return 'stop';
  if (doneReason === 'length') return 'length';
  return 'stop';
}

function toolCallsToOpenAI(tcs) {
  if (!Array.isArray(tcs)) return undefined;
  return tcs.map((tc, i) => ({
    id: tc.id ?? `call_${Date.now().toString(36)}_${i}`,
    type: 'function',
    function: {
      name: tc.function?.name ?? '',
      arguments: typeof tc.function?.arguments === 'string'
        ? tc.function.arguments
        : JSON.stringify(tc.function?.arguments ?? {}),
    },
  }));
}

function ollamaToCompletion(resp, modelId) {
  const msg = resp?.message ?? {};
  const tcs = toolCallsToOpenAI(msg.tool_calls);
  const out = {
    id: `chatcmpl-${Date.now().toString(36)}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: modelId,
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: msg.content ?? '',
      },
      finish_reason: tcs ? 'tool_calls' : mapFinishReason(resp?.done_reason),
    }],
    usage: {
      prompt_tokens: resp?.prompt_eval_count ?? 0,
      completion_tokens: resp?.eval_count ?? 0,
      total_tokens: (resp?.prompt_eval_count ?? 0) + (resp?.eval_count ?? 0),
    },
  };
  if (msg.thinking) out.choices[0].message.reasoning_content = msg.thinking;
  if (tcs) out.choices[0].message.tool_calls = tcs;
  return out;
}

/* ------------------------------------------------------------------ */
/* 代理：Ollama 原生流式 → OpenAI SSE                                  */
/* ------------------------------------------------------------------ */

async function proxyOllamaChat(body, model, res) {
  const payload = toOllamaChat(body, model);
  const id = `chatcmpl-${Date.now().toString(36)}`;
  const created = Math.floor(Date.now() / 1000);

  const upstream = await fetch(`${OLLAMA}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  if (!upstream.ok) {
    const text = await upstream.text();
    res.writeHead(upstream.status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      error: { message: text || `upstream ${upstream.status}`, type: 'upstream_error', code: upstream.status },
    }));
    return;
  }

  if (!payload.stream) {
    const resp = await upstream.json();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(ollamaToCompletion(resp, model.id)));
    return;
  }

  // 流式
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
  const delta = (d, finish = null) => send({
    id, object: 'chat.completion.chunk', created, model: model.id,
    choices: [{ index: 0, delta: d, finish_reason: finish }],
  });

  delta({ role: 'assistant', content: '' });

  let buf = '';
  let sawToolCalls = false;
  const dec = new TextDecoder();

  try {
    for await (const chunk of upstream.body) {
      buf += dec.decode(chunk, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let obj;
        try { obj = JSON.parse(line); } catch { continue; }

        const msg = obj.message ?? {};
        if (msg.thinking) delta({ reasoning_content: msg.thinking });
        if (msg.content) delta({ content: msg.content });
        if (msg.tool_calls) {
          const tcs = toolCallsToOpenAI(msg.tool_calls);
          if (tcs) { delta({ tool_calls: tcs }); sawToolCalls = true; }
        }

        if (obj.done) {
          delta({}, sawToolCalls ? 'tool_calls' : mapFinishReason(obj.done_reason));
          send({
            id, object: 'chat.completion.chunk', created, model: model.id,
            choices: [],
            usage: {
              prompt_tokens: obj.prompt_eval_count ?? 0,
              completion_tokens: obj.eval_count ?? 0,
              total_tokens: (obj.prompt_eval_count ?? 0) + (obj.eval_count ?? 0),
            },
          });
        }
      }
    }
  } catch (e) {
    errlog('流式中断：', e?.message);
  } finally {
    res.write('data: [DONE]\n\n');
    res.end();
  }
}

/* ------------------------------------------------------------------ */
/* 思考缓存（reasoning cache）                                         */
/* ------------------------------------------------------------------ */
/*
 * 问题：多轮对话里，历史 assistant 消息只有 content、没有 reasoning_content。
 * 模型看到「前面几轮我都没思考」，就把整段回复写进 think 块、不吐 </think> 直接 EOS
 * → 全部内容落在 reasoning_content，content 为空（用户看到「正文没出来」）。
 *
 * 修法：把每轮回复的 reasoning_content 按「assistant 正文的哈希」缓存起来，
 * 下一轮请求里遇到同一条 assistant 消息时把 reasoning_content 回填进去。
 * 实测（3 轮历史 × 8 次）：正文空 5/8 → 0/8，think 标签泄漏 0/8，正文中位 0 → 104 字。
 */

const RC_CFG = cfg.reasoningCache ?? {};
const RC_ENABLED = RC_CFG.enabled !== false;
const RC_MAX = Math.max(1, RC_CFG.maxEntries ?? 500);
const RC_TTL_MS = Math.max(60_000, (RC_CFG.ttlHours ?? 12) * 3600_000);
const RC_PERSIST = RC_CFG.persist !== false;
const RC_PATH = path.join(LOG_DIR, 'reasoning-cache.json');
const RC_CAPTURE_LIMIT = 8 * 1024 * 1024;   // 单次 SSE 最多缓存 8 MiB 用于解析

/** key -> { r: 思考文本, t: 写入时间戳 ms }，Map 的插入顺序即 LRU 顺序 */
const rcMap = new Map();

const rcKey = (modelId, content) =>
  createHash('sha256').update(`${modelId}\u0000${content ?? ''}`, 'utf8').digest('hex');

function rcGet(key) {
  const hit = rcMap.get(key);
  if (!hit) return null;
  if (Date.now() - hit.t > RC_TTL_MS) { rcMap.delete(key); return null; }
  rcMap.delete(key);            // 刷新 LRU 位置
  rcMap.set(key, hit);
  return hit.r;
}

let rcSaveTimer = null;
function rcSaveSoon() {
  if (!RC_PERSIST || rcSaveTimer) return;
  rcSaveTimer = setTimeout(() => {
    rcSaveTimer = null;
    try {
      fs.writeFileSync(RC_PATH, JSON.stringify([...rcMap.entries()]), 'utf8');
    } catch (e) { errlog('思考缓存写入失败：', e?.message); }
  }, 3000);
  rcSaveTimer.unref?.();
}

function rcSet(key, reasoning) {
  if (!RC_ENABLED || !key || !reasoning) return;
  rcMap.delete(key);
  rcMap.set(key, { r: reasoning, t: Date.now() });
  while (rcMap.size > RC_MAX) {
    const oldest = rcMap.keys().next().value;
    rcMap.delete(oldest);
  }
  rcSaveSoon();
}

function rcLoad() {
  if (!RC_ENABLED || !RC_PERSIST) return;
  try {
    if (!fs.existsSync(RC_PATH)) return;
    const arr = JSON.parse(fs.readFileSync(RC_PATH, 'utf8'));
    if (!Array.isArray(arr)) return;
    const now = Date.now();
    for (const [k, v] of arr) {
      if (!v || typeof v.r !== 'string' || now - v.t > RC_TTL_MS) continue;
      rcMap.set(k, v);
    }
    log(`思考缓存已载入 ${rcMap.size} 条`);
  } catch (e) { errlog('思考缓存载入失败：', e?.message); }
}

/** 存一条：正文为空或没思考就不存（否则会污染缓存） */
function rememberReasoning(model, content, reasoning) {
  if (!RC_ENABLED) return;
  if (!content || !reasoning) return;
  if (content.trim().length < 2) return;
  rcSet(rcKey(model.id, content), reasoning);
}

/** 解析整段 SSE 文本，累计 content 与 reasoning_content */
function parseSSEAccum(text) {
  let content = '';
  let reasoning = '';
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const raw = line.slice(5).trim();
    if (!raw || raw === '[DONE]') continue;
    let o;
    try { o = JSON.parse(raw); } catch { continue; }
    const d = o?.choices?.[0]?.delta ?? o?.choices?.[0]?.message;
    if (!d) continue;
    if (typeof d.content === 'string') content += d.content;
    if (typeof d.reasoning_content === 'string') reasoning += d.reasoning_content;
    else if (typeof d.reasoning === 'string') reasoning += d.reasoning;
  }
  return { content, reasoning };
}

/**
 * 给历史里的 assistant 消息回填 reasoning_content。
 * 只在「思考开着」时做：关思考时模板走 enable_thinking=false，回填反而可能干扰。
 */
function applyReasoningCache(payload, model) {
  if (!RC_ENABLED) return payload;
  if (payload.chat_template_kwargs?.enable_thinking === false) return payload;
  if (payload.reasoning_effort === 'none' || payload.reasoning_effort === 'off') return payload;
  const msgs = payload.messages;
  if (!Array.isArray(msgs) || !msgs.length) return payload;

  let filled = 0;
  const out = msgs.map((m) => {
    if (!m || m.role !== 'assistant') return m;
    if (typeof m.reasoning_content === 'string' && m.reasoning_content) return m;
    if (!m.content) return m;
    const r = rcGet(rcKey(model.id, m.content));
    if (!r) return m;
    filled += 1;
    return { ...m, reasoning_content: r };
  });
  if (!filled) return payload;
  log(`  回填 reasoning_content：${filled}/${msgs.filter((m) => m?.role === 'assistant').length} 条`);
  return { ...payload, messages: out };
}

rcLoad();

/* ------------------------------------------------------------------ */
/* 代理：llama.cpp / ninfer（本来就是 OpenAI 兼容）                    */
/* ------------------------------------------------------------------ */

const EFFORT_RANK = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

function normalizeEffortForLlama(body, model) {
  const allowed = model.reasoning?.supported_efforts ?? [];
  const raw = body.reasoning_effort ?? body.reasoning?.effort;
  const out = { ...body };

  if (raw === 'none' || raw === 'off') {
    // 用模板开关关掉思考（bonsai9/bonsai27/KVMem 的模板都认 enable_thinking）
    out.chat_template_kwargs = { ...(out.chat_template_kwargs ?? {}), enable_thinking: false };
    delete out.reasoning_effort;
    return out;
  }
  if (!raw) return out;

  const wants = raw === 'minimal' ? 'low' : raw;
  if (allowed.includes(wants)) {
    out.reasoning_effort = wants;
  } else {
    // 落在允许集合外的档位 → 用最接近的允许档
    const wantRank = EFFORT_RANK.indexOf(wants);
    let best = allowed.filter((a) => a !== 'none')
      .sort((a, b) => Math.abs(EFFORT_RANK.indexOf(a) - wantRank) - Math.abs(EFFORT_RANK.indexOf(b) - wantRank))[0];
    if (best) out.reasoning_effort = best;
    else delete out.reasoning_effort;
  }
  return out;
}

/**
 * 把散落的 system 消息收敛成「开头唯一一条」。
 *
 * Bonsai 2.5 的 chat_template 第 106 行是硬约束：
 *   {%- if message.role == 'system' and not loop.first %}{{ raise_exception('System message must be at the beginning.') }}
 * 也就是说只允许恰好一条 system，且必须是 messages[0]。DSH 这类客户端会在对话中间
 * 插 system（例如每轮追加一条系统提示），到后端就直接 400 invalid_prompt：
 *   `Error: Jinja Exception: System message must be at the beginning.`
 * 网关侧合并成一条置顶，内容按出现顺序用空行拼接。
 */
function normalizeSystemMessages(body) {
  const raw = Array.isArray(body.messages) ? body.messages : null;
  if (!raw) return body;
  const sys = [];
  const rest = [];
  for (const m of raw) {
    if (m?.role === 'system' || m?.role === 'developer') {
      const text = typeof m.content === 'string'
        ? m.content
        : Array.isArray(m.content)
          ? m.content.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join('')
          : '';
      if (text.trim()) sys.push(text.trim());
    } else {
      rest.push(m);
    }
  }
  // 没有 system，或本来就只有开头一条 —— 原样返回，不动请求
  const alreadyOk = sys.length === 0
    || (sys.length === 1 && (raw[0]?.role === 'system' || raw[0]?.role === 'developer'));
  if (alreadyOk) return body;
  const merged = sys.join('\n\n');
  return { ...body, messages: [{ role: 'system', content: merged }, ...rest] };
}

/** 非流式 JSON 响应里取 content / reasoning_content */function parseJSONAccum(text) {
  try {
    const o = JSON.parse(text);
    const m = o?.choices?.[0]?.message ?? {};
    return {
      content: typeof m.content === 'string' ? m.content : '',
      reasoning: typeof m.reasoning_content === 'string' ? m.reasoning_content
        : (typeof m.reasoning === 'string' ? m.reasoning : ''),
    };
  } catch {
    return { content: '', reasoning: '' };
  }
}

/* ------------------------------------------------------------------ */
/* 工具调用抢救（qwen4 / strata-poly）                                  */
/*                                                                     */
/* 引擎只把「名字能对上请求里已声明工具」的 <tool_call> 当成真调用；      */
/* 名字对不上（模型写 read，而客户端声明的是 read_file）时，它把整段      */
/* markup 原样退回正文，客户端看到「说要调工具但没调」。                  */
/* 日志证据：`writing a tool call: read` 紧接                      */
/*   `1 <tool_call> block(s) ... did not read as a call of a declared   */
/*    tool and went back as text`。                                     */
/* 网关侧补一遍：从正文抠出 markup，名字做一次模糊匹配，能对上就改写成    */
/* 真正的 tool_calls。流式下用小尾巴扣住，避免正文先漏出去。              */
/* ------------------------------------------------------------------ */

const MARKUP_OPEN = '<tool_call>';
const MARKUP_CLOSE = '</tool_call>';

function toolNameList(payload) {
  const list = [];
  for (const t of payload?.tools ?? []) {
    const n = t?.function?.name;
    if (typeof n === 'string' && n && !list.includes(n)) list.push(n);
  }
  return list;
}

const normToolName = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** 把模型写的名字对到请求里真正声明过的工具名；对不上返回 null */
function resolveToolName(name, declared) {
  if (!name) return null;
  if (declared.includes(name)) return name;
  const n = normToolName(name);
  if (!n) return null;
  const byNorm = declared.find((d) => normToolName(d) === n);
  if (byNorm) return byNorm;
  // read -> read_file / bash -> run_bash 这类只差前后缀的
  const cand = declared.filter((d) => {
    const dn = normToolName(d);
    return dn.startsWith(n) || dn.endsWith(n) || n.startsWith(dn) || n.endsWith(dn);
  });
  return cand.length === 1 ? cand[0] : null;
}

function coerceParamValue(raw) {
  const s = raw.replace(/^\n/, '').replace(/\n$/, '');
  const t = s.trim();
  if (!t) return '';
  if (/^-?\d+$/.test(t)) return Number(t);
  if (/^-?\d+\.\d+$/.test(t)) return Number(t);
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (t === 'null') return null;
  if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
    try { return JSON.parse(t); } catch { /* 当字符串用 */ }
  }
  return s;
}

/** 解析 qwen4 的 <tool_call><function=NAME><parameter=K>V</parameter></function></tool_call> */
function parseToolMarkup(text, declared) {
  const calls = [];
  let rest = text;
  for (;;) {
    const idx = rest.indexOf(MARKUP_OPEN);
    if (idx < 0) break;
    const end = rest.indexOf(MARKUP_CLOSE, idx + MARKUP_OPEN.length);
    if (end < 0) break;                       // 没闭合 → 剩下留在正文
    const body = rest.slice(idx + MARKUP_OPEN.length, end);
    rest = rest.slice(0, idx) + rest.slice(end + MARKUP_CLOSE.length);
    const fm = body.match(/<function\s*=\s*([^>\s]+)\s*>/);
    if (!fm) continue;
    const name = resolveToolName(fm[1], declared);
    if (!name) continue;
    const args = {};
    const re = /<parameter\s*=\s*([^>\s]+)\s*>([\s\S]*?)<\/parameter>/g;
    let pm;
    while ((pm = re.exec(body))) args[pm[1]] = coerceParamValue(pm[2]);
    calls.push({ name, arguments: args });
  }
  return { calls, rest };
}

/** 模型把工具调用写成纯 JSON 的情况 */
function parseJsonToolForm(text, declared) {
  const t = text.trim();
  if (!t.startsWith('{') || !t.endsWith('}')) return null;
  let o;
  try { o = JSON.parse(t); } catch { return null; }
  if (!o || typeof o !== 'object') return null;
  const name = resolveToolName(o.name ?? o.tool ?? o.tool_name ?? o.function, declared);
  if (!name) return null;
  const raw = o.arguments ?? o.parameters ?? o.args ?? o.input ?? {};
  const args = raw && typeof raw === 'object' ? raw : { value: raw };
  return { name, arguments: args };
}

/** 从正文里抢救工具调用；没有可抢救的返回 null */
function rescueToolCalls(content, declared) {
  if (typeof content !== 'string' || !content) return null;
  if (content.includes(MARKUP_OPEN)) {
    const { calls, rest } = parseToolMarkup(content, declared);
    if (calls.length) return { calls, content: rest.trim() };
  }
  const one = parseJsonToolForm(content, declared);
  if (one) return { calls: [one], content: '' };
  return null;
}

/** 正文尾巴上可能是 MARKUP_OPEN 的前缀 → 需要暂时扣住的字符数 */
function holdTailLen(text) {
  const max = Math.min(MARKUP_OPEN.length - 1, text.length);
  for (let n = max; n > 0; n--) {
    if (text.endsWith(MARKUP_OPEN.slice(0, n))) return n;
  }
  return 0;
}

let rescuedSeq = 0;
function makeRescuedCalls(calls) {
  const stamp = Date.now().toString(36);
  return calls.map((c, i) => ({
    index: i,
    id: `call_rescued_${stamp}_${rescuedSeq++}`,
    type: 'function',
    function: { name: c.name, arguments: JSON.stringify(c.arguments ?? {}) },
  }));
}

/** 把引擎的 strata_* 诊断字段记进日志（默认全部丢弃，出问题无从查起） */
function logStrataDiag(o, model) {
  for (const k of Object.keys(o ?? {})) {
    if (!k.startsWith('strata_')) continue;
    const v = o[k];
    if (v == null || (Array.isArray(v) && !v.length)) continue;
    log(`  [${model.id}] ${k}: ${JSON.stringify(v).slice(0, 400)}`);
  }
}

/** 非流式：整包缓冲，抢救完再一次性发出 */
async function pipeRescueJSON(body, res, { model, declaredTools, keep }) {
  const parts = [];
  for await (const c of body) { keep(c); parts.push(c); }
  const raw = Buffer.concat(parts).toString('utf8');
  let out = raw;
  try {
    const o = JSON.parse(raw);
    logStrataDiag(o, model);
    const msg = o?.choices?.[0]?.message;
    if (msg) {
      const got = rescueToolCalls(msg.content, declaredTools);
      if (got) {
        msg.content = got.content;
        msg.tool_calls = makeRescuedCalls(got.calls).map(({ index, ...rest }) => rest);
        o.choices[0].finish_reason = 'tool_calls';
        out = JSON.stringify(o);
        log(`  抢救工具调用（非流式）：${got.calls.map((c) => c.name).join(', ')}`);
      }
    }
  } catch (e) { errlog('响应解析失败，原样透传：', e?.message); }
  res.write(out);
}

/** 流式：正文里一旦出现 <tool_call> 就扣住，收尾时抢救 */
async function pipeRescueSSE(body, res, { model, declaredTools, keep }) {
  const dec = new TextDecoder('utf-8');
  let lineBuf = '';
  let acc = '';                 // 累计正文
  let emitted = 0;              // 已作为 content 发出的字符数
  let holding = false;          // 已看到完整 <tool_call>，后面不再发正文
  let sawRealCalls = false;     // 引擎已经给了真 tool_calls
  let envelope = null;          // {id, created, model}
  let lastEvent = null;         // 收尾用（带 usage/timings）
  let finishReason = 'stop';
  let usageSent = false;        // 引擎已单独发过 usage 帧 → 收尾别再带一次
  let pendingUsage = null;      // 引擎的 usage/timings 帧，压到 finish 之后再发

  const send = (obj) => { res.write(`data: ${JSON.stringify(obj)}\n\n`); };
  const env = (choice) => ({
    id: envelope?.id ?? `chatcmpl-${Date.now().toString(36)}`,
    object: 'chat.completion.chunk',
    created: envelope?.created ?? Math.floor(Date.now() / 1000),
    model: envelope?.model ?? model.id,
    choices: [choice],
  });
  const emitContent = (text) => {
    if (!text) return;
    send(env({ index: 0, delta: { content: text }, finish_reason: null }));
  };
  const flushSafe = () => {
    if (holding || sawRealCalls) return;
    const idx = acc.indexOf(MARKUP_OPEN, emitted);
    if (idx >= 0) {
      holding = true;
      emitContent(acc.slice(emitted, idx));
      emitted = idx;
      return;
    }
    const safeEnd = acc.length - holdTailLen(acc);
    if (safeEnd > emitted) {
      emitContent(acc.slice(emitted, safeEnd));
      emitted = safeEnd;
    }
  };

  const handleEvent = (raw) => {
    const line = raw.trim();
    if (!line.startsWith('data:')) {
      if (line && !line.startsWith(':')) res.write(`${raw}\n`);
      return;
    }
    const payloadText = line.slice(5).trim();
    if (!payloadText || payloadText === '[DONE]') return;   // [DONE] 收尾时补
    let o;
    try { o = JSON.parse(payloadText); } catch { res.write(`${raw}\n`); return; }
    if (!envelope && o.id) envelope = { id: o.id, created: o.created, model: o.model };
    lastEvent = o;
    logStrataDiag(o, model);

    const ch = o.choices?.[0];
    if (!ch) {
      // 只带 usage/timings 的帧：压到收尾之后再发（OpenAI 的顺序是 finish 在前、usage 在后）
      if (o.usage || o.timings) { pendingUsage = o; usageSent = true; return; }
      send(o);
      return;
    }
    if (ch.finish_reason) finishReason = ch.finish_reason;

    const d = ch.delta ?? {};
    const { content, ...other } = d;
    if (typeof content === 'string' && content) acc += content;
    if (Array.isArray(other.tool_calls) && other.tool_calls.length) sawRealCalls = true;
    if (Object.keys(other).length) {
      send(env({ index: 0, delta: other, finish_reason: null }));
    }
    flushSafe();
  };

  for await (const chunk of body) {
    keep(chunk);
    lineBuf += dec.decode(chunk, { stream: true });
    let nl;
    while ((nl = lineBuf.indexOf('\n')) >= 0) {
      const line = lineBuf.slice(0, nl);
      lineBuf = lineBuf.slice(nl + 1);
      if (line.trim()) handleEvent(line);
    }
  }
  lineBuf += dec.decode();
  if (lineBuf.trim()) handleEvent(lineBuf);

  // 收尾：决定扣住的正文是当成工具调用还是原样放出去
  if (holding && !sawRealCalls) {
    const got = rescueToolCalls(acc.slice(emitted), declaredTools);
    if (got) {
      if (got.content) emitContent(got.content);
      send(env({ index: 0, delta: { tool_calls: makeRescuedCalls(got.calls) }, finish_reason: null }));
      finishReason = 'tool_calls';
      log(`  抢救工具调用（流式）：${got.calls.map((c) => c.name).join(', ')}`);
    } else {
      emitContent(acc.slice(emitted));
    }
  } else {
    emitContent(acc.slice(emitted));
  }

  // 收尾帧：finish 在前
  let tail;
  if (lastEvent && !usageSent) {
    // 引擎没单独发过 usage 帧 → 复用它当收尾帧（顺带带上 usage/timings）
    tail = { ...lastEvent, choices: [{ index: 0, delta: {}, finish_reason: finishReason }] };
  } else {
    // 单独发过 → 收尾帧只放 finish，别把 usage 抄第二遍
    tail = env({ index: 0, delta: {}, finish_reason: finishReason });
    if (lastEvent?.usage && !usageSent) tail.usage = lastEvent.usage;
    if (lastEvent?.timings && !usageSent) tail.timings = lastEvent.timings;
  }
  send(tail);
  // usage 帧（若有）跟在 finish 之后，与 OpenAI 顺序一致
  if (pendingUsage) send(pendingUsage);
  res.write('data: [DONE]\n\n');
}

let inflight = 0;   // 正在生成中的请求数（单槽后端，>0 就是排队）

async function proxyOpenAI(body, model, port, res, endpoint = '/v1/chat/completions') {
  inflight += 1;
  try {
    return await proxyOpenAIInner(body, model, port, res, endpoint);
  } finally {
    inflight -= 1;
  }
}

async function proxyOpenAIInner(body, model, port, res, endpoint) {
  let payload = body;
  if (needsEffortNormalization(model.backend)) payload = normalizeEffortForLlama(body, model);
  // 多轮：给历史 assistant 消息回填上一轮的 reasoning_content（方案 A）
  if (endpoint === '/v1/chat/completions') payload = applyReasoningCache(payload, model);
  // Bonsai 2.5 的模板要求 system 只能是开头唯一一条 → 把散落的 system 合并置顶
  if (endpoint === '/v1/chat/completions') payload = normalizeSystemMessages(payload);
  // 保证 model 字段与后端别名一致
  payload = { ...payload, model: model.spawn?.args
    ? (aliasOf(model) ?? model.id)
    : model.id };

  // 2026-11-30: 客户端断开就把上游一起取消。
  // 后端是单槽（--concurrency 1 / -np 1），以前用户关页面/刷新后上游还在跑，
  // 后面所有消息都堵在那一次生成后面，表现成「发出去没反应」。
  const ac = new AbortController();
  let clientGone = false;
  const onClientClose = () => {
    if (res.writableEnded) return;
    clientGone = true;
    try { ac.abort(); } catch { /* ignore */ }
    log(`  客户端已断开，取消上游 ${model.id}`);
  };
  res.on('close', onClientClose);

  let upstream;
  try {
    upstream = await fetch(`http://127.0.0.1:${port}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ac.signal,
    });
  } catch (e) {
    if (clientGone) { res.off('close', onClientClose); return; }
    // 上游后端在请求中途死掉/重置连接时，fetch 会抛 ECONNRESET。
    // 以前这里不接，异常逃逸成 unhandled rejection，直接杀掉整个网关进程。
    errlog('上游连接失败：', e?.cause?.code ?? e?.message ?? e);
    if (!res.headersSent) {
      return json(res, 502, {
        error: {
          message: `后端 ${model.id} 连接中断（${e?.cause?.code ?? e?.message ?? 'fetch failed'}），进程可能已崩溃，请重试`,
          type: 'upstream_unavailable',
          code: 'upstream_reset',
        },
      });
    }
    try { res.end(); } catch { /* ignore */ }
    return;
  }

  const ctype = upstream.headers.get('content-type') ?? 'application/json';

  if (!upstream.ok) {
    const text = await upstream.text();
    res.writeHead(upstream.status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(text || JSON.stringify({ error: { message: `upstream ${upstream.status}` } }));
    return;
  }

  res.writeHead(200, {
    'Content-Type': ctype,
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
  });

  if (!upstream.body) { res.end(); return; }

  // 边透传边攒，用于把本轮 reasoning_content 写进缓存（方案 A）
  const wantCache = endpoint === '/v1/chat/completions' && RC_ENABLED;
  const isSSE = ctype.includes('text/event-stream');
  // 用 Buffer 累积再一次性解码：按 chunk 各自 toString 会把多字节 UTF-8 拆坏，
  // 导致缓存 key 与下一轮客户端回传的正文对不上。
  const accChunks = [];
  let accSize = 0;
  let accTruncated = false;

  const keep = (chunk) => {
    if (!wantCache || accTruncated) return;
    accSize += chunk.length;
    if (accSize > RC_CAPTURE_LIMIT) { accTruncated = true; accChunks.length = 0; }
    else accChunks.push(chunk);
  };

  // 引擎把「名字对不上的工具调用」退回正文时，客户端就只看到一段文字。
  // 这里在透传路上补一遍抢救；chat/completions 之外（embeddings 等）不碰。
  const wantRescue = endpoint === '/v1/chat/completions' && (payload.tools?.length ?? 0) > 0;
  const rescueOpts = { model, declaredTools: toolNameList(payload), keep };

  try {
    if (wantRescue && isSSE) await pipeRescueSSE(upstream.body, res, rescueOpts);
    else if (wantRescue) await pipeRescueJSON(upstream.body, res, rescueOpts);
    else {
      for await (const chunk of upstream.body) {
        keep(chunk);
        if (!res.write(chunk)) await new Promise((r) => res.once('drain', r));
      }
    }
  } catch (e) {
    if (!clientGone) errlog('透传中断：', e?.message);
  }
  res.off('close', onClientClose);
  if (!clientGone) res.end();

  if (wantCache && !accTruncated && accChunks.length) {
    try {
      const text = Buffer.concat(accChunks).toString('utf8');
      const got = isSSE ? parseSSEAccum(text) : parseJSONAccum(text);
      if (got.reasoning && got.content) {
        rememberReasoning(model, got.content, got.reasoning);
        log(`  缓存思考 ${got.reasoning.length} 字（正文 ${got.content.length} 字）`);
      }
    } catch (e) { errlog('思考缓存解析失败：', e?.message); }
  }
}

function aliasOf(model) {
  const args = model.spawn?.args ?? [];
  const i = args.findIndex((a) => a === '--alias' || a === '-a');
  if (i >= 0 && args[i + 1]) return args[i + 1].split(',')[0];
  const k = args.findIndex((a) => a === '--model-alias');   // KVMem / PolyStrata
  if (k >= 0 && args[k + 1]) return args[k + 1];
  const j = args.findIndex((a) => a === '--model-id');
  if (j >= 0 && args[j + 1]) return args[j + 1];
  return null;
}

/* ------------------------------------------------------------------ */
/* HTTP 服务                                                           */
/* ------------------------------------------------------------------ */

function readBody(req, limit = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function json(res, code, obj) {
  const s = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(s) });
  res.end(s);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
  const p = url.pathname.replace(/\/+$/, '') || '/';

  if (LOG_REQ) log(`${req.method} ${p}`);

  try {
    /* ---------------- 模型列表（SPEC） ---------------- */
    if (req.method === 'GET' && (p === '/v1/models' || p === '/models')) {
      const data = await buildModelList();
      return json(res, 200, { object: 'list', data });
    }

    if (req.method === 'GET' && p.startsWith('/v1/models/')) {
      const id = decodeURIComponent(p.slice('/v1/models/'.length));
      const data = await buildModelList();
      const found = data.find((m) => m.id === id);
      if (!found) return json(res, 404, { error: { message: `model ${id} not found`, type: 'not_found' } });
      return json(res, 200, found);
    }

    /* ---------------- credits：本地免费，给 0 但格式合法 ---------------- */
    if (req.method === 'GET' && p === '/v1/credits') {
      return json(res, 200, {
        data: { total_credits: '0', total_usage: '0', remaining: '0', unit: 'credits', expires_at: null },
      });
    }

    /* ---------------- 健康 / 状态 ---------------- */
    if (req.method === 'GET' && (p === '/health' || p === '/')) {
      return json(res, 200, {
        ok: true,
        live: live ? { id: live.id, backend: live.backend, port: live.port, pid: live.proc?.pid } : null,
        models: configModels.length,
      });
    }

    if (req.method === 'GET' && p === '/admin/status') {
      const loaded = await ollamaLoaded();
      return json(res, 200, {
        live: live ? { id: live.id, backend: live.backend, port: live.port, pid: live.proc?.pid, uptimeS: Math.round((Date.now() - live.startedAt) / 1000) } : null,
        ollamaLoaded: loaded,
        configModels: configModels.map((m) => ({ id: m.id, backend: m.backend })),
        tunnel: tunnel.status(),
      });
    }

    /* ---------------- 隧道控制 ---------------- */
    if (req.method === 'GET' && p === '/admin/tunnel') {
      return json(res, 200, tunnel.status());
    }

    if (req.method === 'POST' && p === '/admin/tunnel/reconnect') {
      await tunnel.restart();
      return json(res, 200, { ok: true, ...tunnel.status() });
    }

    if (req.method === 'POST' && p === '/admin/unload') {
      await serialize(async () => { await stopLive('admin unload'); });
      await ollamaUnloadAll();
      return json(res, 200, { ok: true });
    }

    /* ---------------- 思考缓存（方案 A）诊断 ---------------- */
    if (req.method === 'GET' && p === '/admin/reasoning-cache') {
      const now = Date.now();
      const entries = [...rcMap.entries()].map(([k, v]) => ({
        key: k.slice(0, 12),
        chars: v.r.length,
        ageS: Math.round((now - v.t) / 1000),
        head: v.r.slice(0, 60),
      }));
      return json(res, 200, {
        enabled: RC_ENABLED,
        size: rcMap.size,
        maxEntries: RC_MAX,
        ttlHours: RC_TTL_MS / 3600_000,
        persist: RC_PERSIST,
        path: RC_PATH,
        entries: entries.slice(-50),
      });
    }

    if (req.method === 'POST' && p === '/admin/reasoning-cache/clear') {
      const n = rcMap.size;
      rcMap.clear();
      try { if (fs.existsSync(RC_PATH)) fs.unlinkSync(RC_PATH); } catch { /* ignore */ }
      return json(res, 200, { ok: true, cleared: n });
    }

    /* ---------------- 对话 ---------------- */
    if (req.method === 'POST' && (p === '/v1/chat/completions' || p === '/chat/completions')) {
      const raw = await readBody(req);
      let body;
      try { body = JSON.parse(raw.toString('utf8') || '{}'); }
      catch { return json(res, 400, { error: { message: '请求体不是合法 JSON', type: 'invalid_request_error' } }); }

      const id = body.model;
      if (!id) return json(res, 400, { error: { message: '缺少 model 字段', type: 'invalid_request_error' } });

      // 找模型：先 config，再 Ollama 动态发现
      let model = byId.get(id);
      if (!model) {
        const tags = await httpJson(`${OLLAMA}/api/tags`, {}, 4000);
        const exists = tags.ok && (tags.json?.models ?? []).some((t) => (t.name ?? t.model) === id);
        if (exists) {
          const info = await ollamaShow(id);
          const arch = ollamaArch(info);
          const ctx = arch ? info?.model_info?.[`${arch}.context_length`] : 32768;
          model = {
            id, backend: 'ollama', owned_by: 'ollama',
            context_length: Math.min(ctx ?? 32768, 262144),
          };
        }
      }
      if (!model) return json(res, 404, { error: { message: `未知模型 ${id}`, type: 'not_found', code: 'model_not_found' } });

      if (model.backend === 'ollama') {
        const tags = await httpJson(`${OLLAMA}/api/tags`, {}, 4000);
        if (!tags.ok) {
          return json(res, 502, { error: { message: 'Ollama 未运行，请先启动 5-ollama.bat', type: 'upstream_unavailable' } });
        }
        // 本地后端占着显存，Ollama 的 llama-server 会因 CUDA 初始化失败崩溃 → 先让出显存
        if (live) {
          await serialize(async () => { await stopLive('让位给 Ollama'); });
        }
        return await proxyOllamaChat(body, model, res);
      }

      // llama / ninfer：需要懒启动，串行化
      if (inflight > 0) {
        log(`  排队：前面还有 ${inflight} 个请求在用后端（单槽，需等它跑完）`);
      }
      const port = await serialize(async () => {
        const l = await startBackend(model);
        return l.port;
      });

      // 注意必须 await：不 await 的话 proxyOpenAI 的异常会绕过下面的 try/catch
      return await proxyOpenAI(body, model, port, res);
    }

    /* ---------------- 其余 /v1 透传（embeddings 等） ---------------- */
    if (req.method === 'POST' && p.startsWith('/v1/')) {
      const raw = await readBody(req);
      let body = {};
      try { body = JSON.parse(raw.toString('utf8') || '{}'); } catch { /* ignore */ }
      const id = body.model;
      const model = id ? byId.get(id) : null;
      if (!model) return json(res, 404, { error: { message: `未知模型 ${id}`, type: 'not_found' } });
      if (model.backend === 'ollama') {
        const upstream = await fetch(`${OLLAMA}${p}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: raw,
        });
        res.writeHead(upstream.status, { 'Content-Type': upstream.headers.get('content-type') ?? 'application/json' });
        res.end(Buffer.from(await upstream.arrayBuffer()));
        return;
      }
      const port = await serialize(async () => (await startBackend(model)).port);
      return await proxyOpenAI(body, model, port, res, p);
    }

    /* ---------------- Ollama 原生接口透传（方便直接用） ---------------- */
    if (p.startsWith('/api/')) {
      const raw = req.method === 'POST' ? await readBody(req) : null;
      const upstream = await fetch(`${OLLAMA}${p}`, {
        method: req.method,
        headers: { 'Content-Type': 'application/json' },
        body: raw && raw.length ? raw : undefined,
      });
      res.writeHead(upstream.status, {
        'Content-Type': upstream.headers.get('content-type') ?? 'application/json',
        'Cache-Control': 'no-cache, no-transform',
      });
      if (!upstream.body) { res.end(); return; }
      for await (const chunk of upstream.body) {
        if (!res.write(chunk)) await new Promise((r) => res.once('drain', r));
      }
      res.end();
      return;
    }

    return json(res, 404, { error: { message: `未知路径 ${p}`, type: 'not_found' } });
  } catch (e) {
    errlog('处理失败：', e?.stack ?? e);
    if (!res.headersSent) {
      return json(res, 500, { error: { message: String(e?.message ?? e), type: 'gateway_error' } });
    }
    try { res.end(); } catch { /* ignore */ }
  }
});

server.requestTimeout = 0;
server.headersTimeout = 0;

// ---------------------------------------------------------------------------
// 监听：默认 IPv4 通配（Linux 上 `::` 只收 IPv6，见 HOST 处的注释）
// 想双栈就把 config.json 的 host 改成 "::"，下面的 listenOnce 会带上 ipv6Only:false。
// `::` 绑不上时自动退回 0.0.0.0。
// ---------------------------------------------------------------------------
function listenOnce(host) {
  return new Promise((resolve, reject) => {
    const onError = (e) => { server.off('listening', onListening); reject(e); };
    const onListening = () => { server.off('error', onError); resolve(server.address()); };
    server.once('error', onError);
    server.once('listening', onListening);
    // Linux：绑 `::` 时显式关掉 IPV6_V6ONLY 才能同时接 IPv4
    const opts = host === '::' ? { ipv6Only: false } : {};
    server.listen(PORT, host, opts);
  });
}

/** 列出本机可用的局域网地址，启动日志里直接给出可用 URL。 */
function lanAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.internal) continue;
      if (a.family === 'IPv4' && a.address.startsWith('169.254.')) continue; // 自动私有地址
      if (a.family === 'IPv6' && /^fe80/i.test(a.address)) continue;        // 链路本地
      out.push({ name, family: a.family, address: a.address });
    }
  }
  return out;
}

async function startListening() {
  const candidates = HOST === '::' ? ['::', '0.0.0.0'] : [HOST];
  for (const host of candidates) {
    try {
      await listenOnce(host);
      const dual = host === '::';
      const shownHost = dual ? '0.0.0.0 / [::]' : host;
      log(`网关已启动 http://${shownHost}:${PORT}${dual ? '  （IPv4 + IPv6 双栈）' : '  （仅 IPv4）'}`);
      for (const a of lanAddresses()) {
        const url = a.family === 'IPv6'
          ? `http://[${a.address}]:${PORT}/v1`
          : `http://${a.address}:${PORT}/v1`;
        log(`  局域网 ${a.family.padEnd(4)} ${url}   (${a.name})`);
      }
      log(`  /v1/models            SPEC 模型清单`);
      log(`  /v1/chat/completions  对话（自动路由 + 懒启动）`);
      log(`  /admin/status         当前加载状态`);
      log(`  内部端口 llama=${INTERNAL_LLAMA_PORT} ninfer=${INTERNAL_NINFER_PORT} polystrata=${INTERNAL_POLYSTRATA_PORT}`);

      // 隧道与网关同生命周期：网关起来就建，网关停就收
      tunnel.start();
      return;
    } catch (e) {
      if (e?.code === 'EADDRINUSE') {
        errlog(`监听失败：端口 ${PORT} 已被占用（可能是上一次没退干净的网关）。`);
        throw e;
      }
      if (e?.code === 'EAFNOSUPPORT' || e?.code === 'EADDRNOTAVAIL' || e?.code === 'EPROTONOSUPPORT') {
        errlog(`监听 ${host} 失败（${e.code}），降级到下一个地址…`);
        continue;
      }
      throw e;
    }
  }
  throw new Error(`没有任何地址能监听 ${PORT}`);
}

startListening().catch((e) => {
  errlog('网关启动失败：', e?.stack ?? e);
  // 必须真的退出：uncaughtException 兜底会把 EADDRINUSE 吞掉，
  // 结果进程看着在跑、实际没监听 8100。
  process.exit(1);
});

async function shutdown() {
  log('收到退出信号，清理后端…');
  try { await tunnel.stop(); } catch (e) { errlog('隧道停止失败：', e?.message ?? e); }
  await stopLive('网关退出');
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// 兜底：网关是单点，绝不能因为一次请求的异常就整个退出。
// 曾经发生过：KVMem 后端在长生成中途被重置 → proxyOpenAI 的 fetch 抛 ECONNRESET
// → 逃逸成 unhandled rejection → Node 直接退出，8100 消失。
process.on('unhandledRejection', (reason) => {
  errlog('未捕获的 Promise 拒绝（已忽略，网关继续运行）：', reason?.stack ?? reason);
});
process.on('uncaughtException', (err) => {
  errlog('未捕获的异常（已忽略，网关继续运行）：', err?.stack ?? err);
});
