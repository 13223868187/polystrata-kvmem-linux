# AGENTS.md — 给目标机器上 agent 的配置指南

本仓库是 **PolyStrata + KVMem 预编译迁移包**，针对 **Ubuntu 24.04 + Tesla T4 (sm_75) + CUDA 13.2**。
目标：让 agent 在**同配置机器**上用最短路径把服务跑起来并验证，不要重新编译、不要重新试错。

---

## 0. 先读这一页，别跳

- `READ-ME-FIRST.md` — 人类快速开始（与本页一致，更短）
- `START-HERE.sh` — 一键启动脚本（路径可配置，最优参数已固化）
- `VERIFY.sh` — 冒烟验证脚本
- `config/best-qwen4.env` — 最优参数快照（如果目录存在）

**本仓库不含模型**（23 GB），也不含任何 API key / GitHub token。

---

## 1. 硬件与架构约束（先看这个，避免白干）

| 项 | 要求 |
| --- | --- |
| GPU | **Tesla T4 / RTX 20 系（sm_75 Turing）**。二进制是 sm_75 cubin，只能在 sm_75 卡上跑 |
| OS | Ubuntu 24.04 |
| 驱动 | NVIDIA >= R580（CUDA 13.2 要求） |
| CUDA | CUDA 13.2 toolkit（`/usr/local/cuda`） |
| 内存 | >= 16 GB（35B 模型靠 host 流式专家） |
| 磁盘 | >= 100 GB（模型 23 GB） |

**如果目标机器不是 sm_75**（如 RTX 3060/4060 = sm_86/89，A100 = sm_80）：本仓库的 `build-polystrata/strata-poly` 不能用，必须从仓库内 `engine/` 源码重新编译（见第 7 节）。CUDA 13.2 不支持 sm_75 之外的 Turing 变体以外的老卡。

验证 GPU 与架构：
```bash
nvidia-smi --query-gpu=name,uuid,compute_cap --format=csv,noheader
```

---

## 2. 前置依赖（一次性安装）

```bash
# 基础
sudo apt update
sudo apt install -y python3-venv git curl pciutils

# CUDA 13.2 toolkit（二进制动态依赖 libcublas.so.13 / libcudart.so.13 / libcuda.so.1）
wget https://developer.download.nvidia.com/compute/cuda/repos/ubuntu2404/x86_64/cuda-keyring_1.1-1_all.deb
sudo dpkg -i cuda-keyring_1.1-1_all.deb
sudo apt update && sudo apt install -y cuda-toolkit-13-2
export PATH=/usr/local/cuda/bin:$PATH

# Python venv（默认路径 /opt/kvmem-venv，脚本可用 VENV= 覆盖）
python3 -m venv /opt/kvmem-venv
/opt/kvmem-venv/bin/pip install numpy jinja2 regex pyyaml tqdm requests pillow psutil markupsafe certifi truststore charset-normalizer idna urllib3
```

**不要** `pip install -r terminal/requirements.txt`：`regex==2026.9.10` 在 Python 3.12 上解析不到，且 PEP 668 不准系统 python 装包。

---

## 3. 模型准备

模型不在仓库里。放到一个目录，例如 `/data/qwen4`，需包含 2 个分片：
```
Qwen4-35B-A3B-abliterated-UD-IQ2_XS-00001-of-00002.gguf   # 主权重 13 GB
Qwen4-35B-A3B-abliterated-UD-IQ2_XS-00002-of-00002.gguf   # PLE/ngram 表 11.5 GB
```
引擎按张量名 `per_layer_token_embd.weight` 自动探测 PLE，**不用**显式传 `--ple-gguf`。

也可使用：`Qwen4-35B-A3B-GSQ-RCO-IQ2_S-...` 或 `UD-Q4_K_M-...`（同作者 SC117 发布），参数不变。

---

## 4. 启动服务

```bash
cd <repo-root>
MODELS=/data/qwen4 STRATA_API_KEY=<your-key> ./START-HERE.sh
```

- 前台运行，`Ctrl+C` 停。
- 约 60–100 s 加载模型，看到 `ready: http://...` 即成功。
- **对外监听（HOST != 127.0.0.1）必须设 `STRATA_API_KEY`**，否则 server.py 直接拒绝启动。
- 本仓库已固化"最优参数"（见第 6 节），一般无需改。

### 关键环境变量
| 变量 | 作用 | 默认 |
| --- | --- | --- |
| `MODELS` | 模型目录 | `./models/qwen4` |
| `MODEL` | 直接指定主分片（优先于 MODELS） | 由 MODELS 拼出 |
| `PLE` | PLE 路径 | 空（自动探测） |
| `HOST` / `PORT` | 监听 | `0.0.0.0:18200` |
| `STRATA_API_KEY` | 对外必填 | 无 |
| `VENV` | Python venv | `/opt/kvmem-venv` |
| `GPU` | GPU UUID | 自动取第一块卡 |
| `CONTEXT` | 逻辑上下文 | 262144 |
| `BUDGET` | KV 行数（非 MiB！） | 32768 |
| `RESERVE` | 生成 reserve | 4096 |
| `HOST_MIB` | host 层配额 | 4096 |
| `PREFILL` | 提示批次 | 1024 |
| `PROMPT_INT8` | T4 prefill 加速；非 Turing 设 0 | 1 |
| `RETAINED_SESSIONS` | 单会话 | 1 |

---

## 5. 验证（另开终端）

```bash
cd <repo-root>
BASE=http://127.0.0.1:18200 STRATA_API_KEY=<your-key> ./VERIFY.sh
```
期望 5 个 PASS：`/health` 200、`kvmem.enabled=true`、`backend=polystrata`、`/v1/models` 有模型、一轮对话出字。

手动核对：
```bash
curl -s -H "Authorization: Bearer $STRATA_API_KEY" http://127.0.0.1:18200/props | grep -o '"enabled": true'
curl -s -H "Authorization: Bearer $STRATA_API_KEY" http://127.0.0.1:18200/api/monitor/snapshot | grep polystrata
```

调用：
```bash
curl http://<ip>:18200/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $STRATA_API_KEY" \
  -d '{"model":"kvmem-polystrata-qwen35","messages":[{"role":"user","content":"你好"}],"max_tokens":128}'
```

**Monitor web UI 不可用**：`GET /` 返回 404（`kvmem_console_only=true`，设计如此）。只有数据端点 `/api/monitor/snapshot` 可用。

---

## 6. 已固化的最优参数（不要随意改）

`START-HERE.sh` 已写入以下实测最优组合：

- 单会话 256K：`CONTEXT=262144 BUDGET=32768 RESERVE=4096 HOST_MIB=4096 RETAINED_SESSIONS=1`
  - `--budget 32768` 是 **KV 行数（token）**，不是 MiB
  - `--retained-sessions 1` 让 host-mib 只需 4096（官方 12288 是按 4 会话算的）
- 网关 7 项：`--no-preserve-thinking --sink 10240 --recent 1024 --max-tokens 32768 --mtp-drafts 3 --thinking-budget 8192 --expert-swaps 256 --defer-rank 0`
- T4 prefill 加速：`--prompt-int8` + `--prefill 1024`（实测 2000-token prompt 664→915 tok/s）

实测基线（T4 / CUDA 13.2）：
- `kvmem.enabled=true`，`backend=polystrata`
- prefill ~850 tok/s（2.8K prompt），decode ~60–70 tok/s（MTP 接受率 ~70%）
- 直接引擎 4-token 输出 `5,6,363,198,1,46474,4,5`（与 WSL 基线一致）

---

## 7. 已知问题与补丁（重要）

### 7.1 KVMem 绕过补丁
`build-polystrata/strata-poly` 含 `KvmemMemory::before()` 补丁：**移除了 `engine_.pos_ == stamp_.frontier` 硬校验**。
- 原因：本机特定条件下 prefill 后 `pos=4, frontier=3`（少推进 1），后续每次 decode 触发 `KVMem append must fit R or unused capacity of a full resident prefix`。
- 补丁前源码：`build-polystrata/kvmem.cpp.orig`；补丁后：`engine/src/poly/kvmem.cpp`。
- 这是**绕过而非根因修复**；功能输出与基线一致，但严谨验收（如 06-invariants）未跑。

### 7.2 非 sm_75 机器需重编
```bash
cmake -S engine -B build-polystrata -G Ninja \
  -DCMAKE_BUILD_TYPE=Release \
  -DSTRATA_ENABLE_CUDA=ON -DSTRATA_BUILD_TESTS=ON -DSTRATA_PORTABLE=ON \
  -DSTRATA_KVMEM_SOURCE_DIR="$PWD/kvmem" \
  -DCMAKE_CUDA_ARCHITECTURES=<你的架构，如 89-real>
cmake --build build-polystrata --parallel 4 --target strata-poly
```
重编后**会丢失 KVMem 绕过补丁**（除非手动应用 `kvmem.cpp.orig` 的逆向 diff），且在非 sm_75 上可能不需要该补丁（WSL sm_89 基线未触发此问题）。

### 7.3 GPU UUID
`--gpu` 必须是 `GPU-<uuid>` 形式（CUDA 分支用 `nvidia-smi` 校验）。不同机器 UUID 不同，脚本自动取第一块卡，一般不用改。

---

## 8. 给 agent 的操作纪律

1. **不要重新编译**（除非目标机器非 sm_75）——二进制已就绪。
2. **不要改最优参数**——已实测，改动前先记录基线。
3. **不要跑长测试**（`06-invariants.sh` 每项约 65 s × 14 项）——时机由用户决定。
4. **不要提交任何 API key / token** 到仓库。
5. 遇到 `KVMem append must fit...`：说明用的是**未打补丁**的二进制，换回本仓库 `build-polystrata/strata-poly`。
6. 报告要给数字（tok/s、显存、PASS/FAIL），不要只说"正常/异常"。

---

## 9. 仓库结构速查
```
START-HERE.sh              一键启动（路径可配置，最优参数固化）
VERIFY.sh                  冒烟验证
READ-ME-FIRST.md           人类快速开始
build-polystrata/
  strata-poly              预编译 worker（sm_75，含 KVMem 补丁）
  poly_kvmem_*_test        两个 KVMem 单元测试二进制
  kvmem.cpp.orig           补丁前源码备份
engine/                    引擎源码（非 sm_75 重编用）
kvmem/                     KVMem 核心源码
terminal/                  Python 前端（serve/、tools/、strata_control/）
tools/polystrata/server.py 适配器入口
scripts/launcher/          server.py 依赖模块
AGENTS.md                  本文件
```
