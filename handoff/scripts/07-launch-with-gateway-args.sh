#!/bin/bash
# 07 - 用 Windows 网关那套参数起服务（验证「kvmem 参数沿用」是否可行）
#
# 与 04 的区别：04 是本项目实测调好的精简参数；07 是网关里 5 条 polystrata 模型
# 实际在用的 57 个 token，逐字照搬（除了 Windows 专有的 --gpu UUID 与 2 个
# Linux 侧不存在的环境变量，见 docs/06 §3）。
#
# 用途：Linux 侧 agent 用这个脚本确认参数兼容，再决定网关要不要接法 A/B。
#
# 可调环境变量：
#   PROJ=$HOME/polystrata-kvmem
#   MODELS=/mnt/winmodels/ninfer/models/qwen4
#   MODEL=<主分片路径>         默认 UD-IQ2_XS
#   PORT=18200                 server.py 端口（网关内部用 8197）
#   NO_ELASTIC=1               不传 --elastic-experts-headroom（Linux 上它空转，见 docs/06 §3.4）
set -euo pipefail

PROJ=${PROJ:-$HOME/polystrata-kvmem}
BUILD=${BUILD:-$PROJ/build-polystrata}

if [ -z "${VENV:-}" ]; then
  if [ -x /opt/kvmem-venv/bin/python ]; then VENV=/opt/kvmem-venv
  elif [ -x "$HOME/venv/bin/python" ]; then VENV=$HOME/venv
  else VENV=/opt/kvmem-venv; fi
fi

if [ -z "${MODELS:-}" ]; then
  for d in "$HOME/models/qwen4" /mnt/d/ninfer/models/qwen4 /mnt/winmodels/ninfer/models/qwen4; do
    if [ -d "$d" ]; then MODELS=$d; break; fi
  done
  MODELS=${MODELS:-$HOME/models/qwen4}
fi

MODEL=${MODEL:-$MODELS/Qwen4-35B-A3B-Uncensored-UD-IQ2_XS-00001-of-00002.gguf}
# 模型别名：网关按这个 id 暴露，默认与网关里那条一致
MODEL_ALIAS=${MODEL_ALIAS:-qwen4-35b-a3b-ud-iq2xs}
PORT=${PORT:-18200}
NO_ELASTIC=${NO_ELASTIC:-0}

echo "== 前置检查 =="
for f in "$BUILD/strata-poly" "$MODEL"; do
  [ -f "$f" ] || { echo "缺少文件：$f" >&2; exit 1; }
done
[ -x "$VENV/bin/python" ] || { echo "venv 不存在：$VENV" >&2; exit 1; }
nvidia-smi >/dev/null 2>&1 || { echo "nvidia-smi 不可用" >&2; exit 1; }

# --gpu：Windows 的 GPU UUID 在 Linux 上无效，这里按本机第一块卡取
GPU=$(nvidia-smi --query-gpu=uuid --format=csv,noheader | head -1)

# 环境变量：只设 Linux 侧真实存在的 4 个（docs/06 §3.2）
export STRATA_FATTN=1
export STRATA_FDEC=1
export CUDA_DEVICE_ORDER=PCI_BUS_ID
export STRATA_UNDECLARED_TOOL_CALLS=call
# 刻意不设（Linux 源码里 0 处，设了也不读）：
#   STRATA_REASONING_LOOP_RECOVERY=recover
#   STRATA_REPEAT_STOP_TOKENS=64

# worker 侧参数（`--` 之后）
WORKER=(
  --expert-swaps 256
  --defer-rank 0
)
if [ "$NO_ELASTIC" != "1" ]; then
  WORKER=(--elastic-experts-headroom "${WORKER[@]}")
fi

echo "project: $PROJ"
echo "gpu    : $GPU"
echo "model  : $MODEL"
echo "port   : $PORT"
echo "env    : FATTN=1 FDEC=1 CUDA_DEVICE_ORDER=PCI_BUS_ID UNDECLARED_TOOL_CALLS=call"
echo "worker : ${WORKER[*]}"
echo

cd "$PROJ"
exec "$VENV/bin/python" "$PROJ/tools/polystrata/server.py" \
  --source "$PROJ" \
  --worker "$BUILD/strata-poly" \
  --model "$MODEL" \
  --gpu "$GPU" \
  --port "$PORT" \
  --kvmem-block-tokens 32 \
  --thinking-mode default \
  --no-preserve-thinking \
  --budget 32768 \
  --host-mib 4096 \
  --prefill 512 \
  --sink 10240 \
  --recent 1024 \
  --retained-sessions 1 \
  --model-alias "$MODEL_ALIAS" \
  --context 262144 \
  --reserve 4096 \
  --vram-reserve-mib 256 \
  --concurrency 1 \
  --max-tokens 32768 \
  --kv-type q8_0 \
  --mtp-drafts 3 \
  --query-scorer page-softmax \
  --score-agg mean \
  --graph-alpha 0.2 \
  --no-lrfu \
  --thinking-budget 8192 \
  -- "${WORKER[@]}"
