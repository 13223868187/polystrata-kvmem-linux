# 04 Agent 交接说明

> 给在新 Linux 系统上继续干活的 agent。先读完这一页，再动手。
> 目标不是"重新探索"：Linux CUDA 版 KVMem × PolyStrata 已经跑通，**验收也已结束**（A1–A4 通过，A5/A6 用户决定不跑）。你的任务是**在裸机上复现**，而不是重新试错。
>
> 最短路径：`scripts/00` → `01` → `02` → `03` → `04` → `05`。每步失败时看第 5 节的坑表。
> 要对外提供端点时再加 `gateway/`（第 4.5 节），那份已经打好补丁、在 WSL 上实跑过。

## 1. 现状（不要重复验证的部分）

以下均已在 WSL2 + Ubuntu 24.04 + CUDA 13.2 + RTX 4060 Laptop（sm_89）上实测通过：

- `strata-poly` 编译成功（182/182，无错误，仅 nvcc 警告）
- `poly_kvmem_history_test`、`poly_kvmem_sessions_test` 两个 ctest **2/2 通过**
- 模型 `Qwen4-35B-A3B-Uncensored-UD-IQ2_XS`（IQ2_XS 张量）+ `ngram-IQ4_NL` PLE 表加载成功
- 服务按方案 4.1 起在 `:18200`，`/health` 200、`/props` 有 `kvmem.enabled=true`、`/api/monitor/snapshot` 的 `backend=polystrata`、`/v1/models` 有 `kvmem-polystrata-qwen4`
- OpenAI 兼容接口出字：prefill 4.9 tok/s、decode 11.4 tok/s、专家缓存命中 78.5%
- **KVMem 不变量门 14/14 通过、rc=0**（2026-12-15 17:26–17:37，原始参数 `--kvmem-budget 36864 --kvmem-host-mib 12288`，11 分 07 秒，显存回收至 0 MiB，见 `evidence/05-invariants.txt`）
- **单会话 256K 长上下文可用**：`--context 262144 --budget 32768 --reserve 4096 --host-mib 4096 --retained-sessions 1`，实测 258,064 token 请求通过且召回 FOUND（227 s），显存 6889/8188 MiB，停机回收 0 MiB

**没做的**：MTP 接受率、三次起停稳定性（A5/A6）。用户在等你确认测试时机，**未获指示不要自行开跑长测试**。

> ⚠️ 常见误解一：`--kvmem-budget 36864` 的 36864 是 **KV 行数（token）**，不是 MiB。实际显存 = 36864 × 12160 B ≈ 448 MiB，8 GB 卡完全放得下（`maximum_budget` 实测 51680）。判断能否运行请用 `--kvmem-plan-budget` 的输出，不要看数字大小。
>
> ⚠️ 常见误解二：`maximum_budget` 小 **不代表逻辑上下文受限**。它被 `--max-context` 夹住，描述的是物理 KV 能放多少行。逻辑上下文由 `--max-context` 决定，8 GB 卡上 256K 完全可用。详见 02 文档 7.0b。
>
> ⚠️ 本项目是**单会话**，所以 `--retained-sessions 1`，`--host-mib` 只需 4096（256K 全量 KV 3040 MiB）。官方默认 12288 是按 4 会话算的，不要照抄。详见 02 文档 7.0c。

## 2. 目录与路径约定

| 用途 | 默认路径 | 来源 |
| --- | --- | --- |
| 源码 | `~/polystrata-kvmem` | `scripts/02-clone-repo.sh`（clone 公开仓库 `13223868187/polystrata-kvmem` 的 `main`，不需要 token） |
| 构建目录 | `~/polystrata-kvmem/build-polystrata` | `scripts/03-build.sh` |
| worker 二进制 | `~/polystrata-kvmem/build-polystrata/strata-poly` | 同上 |
| Python venv | `/opt/kvmem-venv` | `scripts/01-install-toolchain.sh`（WSL 阶段实际是 `$HOME/venv`，脚本会自动探测） |
| 模型目录 | `~/models/qwen4` | 用户手动拷贝，见 `05-模型文件清单.md`（WSL 阶段实际是 `/mnt/d/ninfer/models/qwen4`，脚本会自动探测） |
| 服务地址 | `http://127.0.0.1:18200` | `scripts/04-launch-server.sh` |

WSL 阶段的路径是 `/root/kvmem`、`/root/venv`、`/mnt/d/ninfer/models/qwen4`，裸机上不要照抄。

**关于源码版本**：仓库 `13223868187/polystrata-kvmem` 是把 kvmem 前端、`kvmem/` 核心和 polystrata 引擎（v0.2.20-poly.13 + 10 个补丁）合成的一棵树，**没有子模块、没有补丁链**。`02-clone-repo.sh` 只做 `git clone --depth 1 --branch main`，之后断言关键路径存在。要换分支或换 fork：

```bash
BRANCH=<分支名> ./02-clone-repo.sh
REPO_SLUG=<owner>/<repo> ./02-clone-repo.sh
PROJ=<别的目录> ./02-clone-repo.sh
```

**目录布局变了**：仓库根就是前端根，没有 `backends/polystrata/` 这层。前端在 `tools/polystrata/` 与 `terminal/`，引擎在 `engine/`，KVMem 核心在 `kvmem/`。所以 `--source` 传**仓库根**（`~/polystrata-kvmem`），`-S` 传 `engine`。

## 3. 关键：三个方案里没有的必做动作

### 3.1 `--ple-gguf` 现在可以省（2026-12-17 复核，已推翻旧结论）

> **旧版说「必须传 `--ple-gguf`，否则静默跳过 PLE」——那是旧提交的行为。当前固定提交 `7c055a7` 已自动探测。**

`strata-poly` 的 Qwen4（`qwen4exp`）实现里，PLE 表（per-layer embedding，即所谓的 ngram 表）在主权重的**第二个分片**里。现在的代码会自己找：

源码 `engine/src/program/generate.cpp:5105-5112`（上游提交 `01529aaa8`，不是补丁）：

```cpp
// --ple-gguf defaults to the shard that holds the PLE table, found by name:
// shard 2 of the ISTA files and of Unsloth's UD-Q4_K_XL, shard 1 of Swift's
const strata::GgufModel model(o.native_shards);
if (o.ple_gguf.empty() && !o.no_ple) {
    size_t at = 0;
    if (model.find("per_layer_token_embd.weight", &at) != nullptr)
        o.ple_gguf = o.native_shards[at];
}
```

分片发现（`include/strata/artifact/gguf_split.hpp:23` `gguf_split_paths()`）是「给任一分片路径就枚举全部」，缺分片会抛 `missing model shard ... (is the download complete?)`。真找不到 PLE 表时（`generate.cpp:5194-5196`）**硬报错退出 2**，不是静默跳过。

**三组实测**（同模型 UD-IQ2_XS，`--tokens 1,2,3,4 --max-new 8`）：

| 组 | 做法 | 输出 | 备注 |
| --- | --- | --- | --- |
| A | 不传 `--ple-gguf` | `5,6,363,198,1,46474,4,5` | loaded 76.7 s，4842/10240 专家进 VRAM |
| B | 显式传 ngram 文件 | `5,6,363,198,1,46474,4,5` | **完全相同**，loaded 87.7 s |
| C | 传错文件（mmproj） | — | 硬报错 `missing or bad per_layer_token_embd.weight in --ple-gguf` |

所以：**默认不用传**。只有在模型分片不全、或你想强制指定某个 ngram 档位时才需要，用法仍然是 `-- --ple-gguf <路径>` 透传给 worker。

详见 [docs/06](06-不拷模型与网关适配.md) §3.3。

### 3.2 `strata-poly` 与 `strata-split` 是两套引擎，别看错

- 本路线用 **strata-poly**（`src/quant/types.cpp` 的 quant 表支持 IQ2_XS / IQ2_S / IQ3_XXS / IQ4_NL / MXFP4 等）
- `STRATA_BUILD_SPLIT=ON` 的 strata-split 用 `src/split/src/gguf.cpp`，其类型表**不含 IQ2_XS**，遇到会抛 `gguf: unknown ggml type 17`

所以：如果用户给的模型是 IQ2_XS，别开 `STRATA_BUILD_SPLIT`。

### 3.3 qwen4exp 的 KV 类型只有两种

`--kv-type` 只接受 `f16` / `q8_0`（KVMem 下）。`int8` / `int8k` / `fp8` 是 Gemma4 / Inkling2 用的，给 Qwen4 会被拒。

## 4. 已实测可用的完整命令

### 4.1 编译

```bash
cmake -S engine -B build-polystrata -G Ninja \
  -DCMAKE_BUILD_TYPE=Release \
  -DSTRATA_ENABLE_CUDA=ON -DSTRATA_BUILD_TESTS=ON -DSTRATA_PORTABLE=ON \
  -DSTRATA_KVMEM_SOURCE_DIR="$HOME/polystrata-kvmem/kvmem" \
  -DCMAKE_CUDA_ARCHITECTURES=89-real
cmake --build build-polystrata --parallel 4 --target strata-poly
```

- `STRATA_BUILD_TESTS=ON` 是必要的（方案写的 OFF 与 5.2 的 ctest 自相矛盾）。只显式构建 `strata-poly`，不会把全部测试编出来。
- `STRATA_KVMEM_SOURCE_DIR` 必须指向**仓库里的 `kvmem/` 子目录**（即 `$HOME/polystrata-kvmem/kvmem`），不是仓库根。
- 并行度：16 核 / 9.7 GB 内存用 `--parallel 4` 稳定。裸机内存上来了可以提到 8。
- 裸机有真 `libcuda.so.1`，**不需要**方案 3.2 里的 `/tmp/cuda-stubs` rpath 技巧（在 WSL 里加了也无害）。

### 4.2 语法/装载最小验证（无需起服务，1 分钟出结果）

```bash
build-polystrata/strata-poly \
  --model ~/models/qwen4/...-00001-of-00002.gguf \
  --kv q8_0 --max-context 4096 --prompt-batch 128 --vram-reserve-mib 256 \
  --kvmem-host-mib 2048 --kvmem-block-tokens 32 \
  --window 1 --no-draft --lookup 0 --tokens 1,2,3,4 --max-new 8
```

（`--ple-gguf` 可省，见 3.1；要显式指定就在 `--model` 后加 `--ple-gguf <ngram>.gguf`。）

预期关键输出：`loaded in <N> s; <X> of <Y> routed experts in VRAM`、`prompt ... generated ... tok/s`。

### 4.3 起服务（方案 4.1 路线）

最小冒烟配置：

```bash
python3 tools/polystrata/server.py \
  --source . \
  --worker build-polystrata/strata-poly \
  --model <主分片>.gguf \
  --backend cuda --gpu "$(nvidia-smi --query-gpu=uuid --format=csv,noheader | head -1)" \
  --context 8192 --budget 4096 --reserve 1024 \
  --host-mib 2048 --prefill 128 --kv-type q8_0 \
  --kvmem-block-tokens 32
```

> `--ple-gguf` 不用传了（见 3.1）。想显式指定也可以：在末尾加 `-- --ple-gguf <ngram>.gguf`。

**单会话 256K 长上下文（推荐，已实测 258,064 token 召回通过）：**

```bash
python3 tools/polystrata/server.py \
  --source . \
  --worker build-polystrata/strata-poly \
  --model <主分片>.gguf \
  --backend cuda --gpu "$(nvidia-smi --query-gpu=uuid --format=csv,noheader | head -1)" \
  --context 262144 --budget 32768 --reserve 4096 \
  --host-mib 4096 --prefill 512 --kv-type q8_0 \
  --kvmem-block-tokens 32 \
  --retained-sessions 1
```

- `--retained-sessions 1` 是本项目的要求（单会话）。它让 `--host-mib` 只需 4096（256K × 12160 B = 3040 MiB）而不是官方 4 会话的 12288，省 8 GB 内存。原理见 02 文档 7.0c。
- `--gpu` 必须是 `GPU-<uuid>` 形式（CUDA 分支会用 `nvidia-smi` 校验）。HIP 才是设备序号。
- 首次启动会从 GGUF 导出 tokenizer/chat template 到本地缓存，需要 `regex` 等 Python 包，所以要用装了依赖的 venv python。
- 启动约 60–100 s（模型加载）。

### 4.4 前端 Python 依赖（容易卡住的地方）

Ubuntu 24.04 是 PEP 668 环境，系统 python 装不了包，必须 venv：

```bash
python3 -m venv /opt/kvmem-venv
/opt/kvmem-venv/bin/pip install -i https://pypi.tuna.tsinghua.edu.cn/simple \
  numpy jinja2 regex pyyaml tqdm requests pillow psutil markupsafe certifi truststore \
  charset-normalizer idna urllib3
```

**不要直接 `pip install -r terminal/requirements.txt`**：其中的 `regex==2026.9.10` 在 Python 3.12 上解析失败（pip 报 `Could not find a version that satisfies the requirement regex==2026.9.10 (from versions: none)`），而 PyPI 直连又很慢。实际做法是不固定版本 + 镜像。

### 4.5 网关（要对外提供 OpenAI 兼容端点时才用）

`gateway/` 里是**已经改好并实测过**的 Linux 版，不用照着 `PATCHES.md` 再改一遍：

```bash
cd gateway
cp config.linux.json config.json     # 改成你的路径：engine / model / cwd
npm install                          # 只装 undici ^8.14.0
./start-gateway.sh                   # 前台；--daemon 后台跑，日志在 logs/
./stop-gateway.sh                    # 停；--all 连推理后端一起杀
```

起完后 `:8100` 上：`/health`、`/v1/models`、`/v1/chat/completions`（懒启动）、`/admin/status`、`/admin/unload`。

已在 WSL 上验证：启动、`/health`、`/v1/models`（3 条 SPEC v1.1 字段齐全）、`/admin/status`、懒启动 detached 进程组、`kill(-pid)` 连父子进程一起清、start/stop 脚本（`--daemon`、重复启动拒绝、幂等停止、缺 config 保护）。证据见 `evidence/06-gateway-linux.txt`。

**没验证的（要 GPU 裸机）**：真实 strata-poly 的懒启动、端到端出字、128K 长 prompt 是否触发 undici 超时、真实进程名的 `killOwnedBackends()` 匹配。这四条在 `gateway/PATCHES.md` 第四节有对应的验证命令。

网关参数与 `scripts/07` 的对应关系见 [docs/06](06-不拷模型与网关适配.md) §3.1–3.2；`config.linux.json` 只保留了 3 条 polystrata 模型（去掉了 vision 与 ninfer），要加回去照原 Windows `config.json` 抄。

## 5. 已知坑（都踩过，附原始报错）

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `ModuleNotFoundError: No module named 'regex'` | 系统 python 没有前端依赖 | 用 venv，见 4.4 |
| `Could not find a version that satisfies the requirement regex==2026.9.10` | 该 pin 在 cp312 上无可用分发 | 去掉版本 pin |
| 服务在 `still starting (40 s)` 之后凭空消失 | 用 `nohup setsid` 起，wsl.exe 会话结束被连带杀掉 | 前台跑（tmux / systemd / 当前终端） |
| `nvidia-smi` 报 `No devices were found` | Secure Boot 下 DKMS 模块未签名 | 关 Secure Boot 或 `mokutil --import` 录入密钥 |
| `--kvmem-host-mib 12288` 时启动失败/OOM 或报 host tier 警告 | 12288 是官方按 **4 会话**算的（256K × 12160 B × 4），WSL 只有 9.7 GB | 本项目单会话，用 `--retained-sessions 1 --host-mib 4096` 即可覆盖 256K 全量 KV，警告消失。见 02 文档 7.0c |
| `ctest` 提示 `No tests were found!!!` | `-R` 正则被转义（`\$` 传到 bash 里成了字面量） | 用单引号原样写 `-R '^poly_kvmem_(history|sessions)_test$'` |
| `pkill -f strata-poly` 把自己的 shell 杀了（exit 15） | `-f` 匹配到了当前命令行自身 | 用括号技巧 `pkill -f 'strata[-]poly'` |

## 6. 验收状态：已结束

| 项 | 状态 |
| --- | --- |
| A1 不变量门 | ✅ 14/14，`evidence/05-invariants.txt` |
| A2 单元测试 | ✅ 2/2 |
| A3 启动冒烟 | ✅ |
| A4 召回/质量门 | ✅ 258,064 token 召回 FOUND |
| A5 性能基线 | ⏭️ 用户决定不跑 |
| A6 三次起停 | ⏭️ 用户决定不跑 |

**A1–A4 全部通过，A5/A6 经用户明确确认放弃（2026-12-15）。不需要再跑任何验证测试。**

后续如果要动性能（见 03 文档 C 节的可选项），先记录当前参数与基线再改。

## 7. 沟通约定

- 用户明确说过：**测试时机由他决定**，未获指示不要跑长测试。A5/A6 已被明确放弃，不要再提议跑。
- 报告要给数字，不要只说"正常/异常"。
- 改动参数前先记录当前参数与基线，便于回滚对比。
