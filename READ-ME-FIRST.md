# PolyStrata + KVMem 预编译迁移包

适用于：**Ubuntu 24.04 + Tesla T4 (sm_75) + NVIDIA 驱动 >= R580 + CUDA 13.2**。
同配置机器 clone 后直接起服务，无需 cmake / 编译 / 打补丁。

## 快速开始
```bash
git clone <this-repo> ~/polystrata-ready
cd ~/polystrata-ready
MODELS=/path/to/qwen4 STRATA_API_KEY=<key> ./START-HERE.sh
# 另开终端：
./VERIFY.sh
```
`MODELS` 指向含 `Qwen4-35B-A3B-...-00001-of-00002.gguf` 的目录（PLE 自动探测，在第二分片）。

## 前置条件
- CUDA 13.2 toolkit（`/usr/local/cuda`），二进制依赖 `libcublas.so.13`、`libcudart.so.13`、`libcuda.so.1`
- Python venv（默认 `/opt/kvmem-venv`，可 `VENV=` 覆盖），依赖：
  `numpy jinja2 regex pyyaml tqdm requests pillow psutil markupsafe certifi truststore charset-normalizer idna urllib3`
- 模型两个分片（23 GB），本仓库不含模型

## 已固化的最优参数（实测）
- 单会话 256K：`CONTEXT=262144 BUDGET=32768 RESERVE=4096 HOST_MIB=4096 RETAINED_SESSIONS=1`
- 网关 7 项：`--no-preserve-thinking --sink 10240 --recent 1024 --max-tokens 32768 --mtp-drafts 3 --thinking-budget 8192 --expert-swaps 256 --defer-rank 0`
- T4 prefill 加速：`--prompt-int8` + `--prefill 1024`（非 Turing 机器设 `PROMPT_INT8=0`）
- 实测：prefill ~850 tok/s（2.8K prompt），decode ~60-70 tok/s（MTP 接受率 ~70%）

## 可覆盖的环境变量
`MODELS MODEL PLE HOST PORT VENV GPU CONTEXT BUDGET RESERVE HOST_MIB PREFILL PROMPT_INT8 RETAINED_SESSIONS STRATA_API_KEY`

## 重要
- `build-polystrata/strata-poly` 是 **sm_75** 二进制，只适用于 T4 / RTX 20 系。其它架构需从源码重编（本仓库含 `engine/`）。
- 二进制含 KVMem `before()` 绕过补丁：移除了 `engine_.pos_ == stamp_.frontier` 硬校验（本机特定条件误报）。补丁前后源码：`engine/src/poly/kvmem.cpp` 与 `build-polystrata/kvmem.cpp.orig`。这是绕过而非根因修复。
- 对外监听（非 127.0.0.1）必须设 `STRATA_API_KEY`，客户端用 `Authorization: Bearer <key>` 或 `x-api-key`。
- 本仓库**不含**任何 API key / GitHub token；请勿提交此类凭据。
