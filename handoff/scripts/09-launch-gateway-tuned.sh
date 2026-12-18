#!/bin/bash
# 09 - 以网关调优参数起服务：04 的对外设置 + 用户指定的 7 项网关参数
#
# 与 04 相同：source/worker/backend/gpu/host 0.0.0.0/port/API key/模型 256K 单会话
# 相对 04 改变的 7 项（与网关 57-token argv 一致）：
#   --no-preserve-thinking, --sink 10240, --max-tokens 32768, --mtp-drafts 3,
#   --thinking-budget 8192, --expert-swaps 256, --defer-rank 0
# 不传 --elastic-experts-headroom（docs/06 §3.4：Linux 上接受但空转）
#
# prefill 加速（T4/Turing 专属，实测 2000-token prompt 664->915 tok/s）：
#   --prompt-int8（int8 tensor core）+ PREFILL=1024（worker --prompt-batch）
#   PREFILL 受 server.py 约束必须 <= RESERVE(4096)。
set -euo pipefail

PROJ=${PROJ:-$HOME/polystrata-kvmem}
BUILD=${BUILD:-$PROJ/build-polystrata}
VENV=/opt/kvmem-venv

D=/workspace/models/qwen4-sc117-ud
MODELS=${MODELS:-$D}
MODEL=${MODEL:-$D/Qwen4-35B-A3B-abliterated-UD-IQ2_XS-00001-of-00002.gguf}
PLE=${PLE:-}
CONTEXT=${CONTEXT:-262144}
BUDGET=${BUDGET:-32768}
RESERVE=${RESERVE:-4096}
HOST_MIB=${HOST_MIB:-4096}
PREFILL=${PREFILL:-1024}
KVTYPE=${KVTYPE:-q8_0}
BLOCK_TOKENS=${BLOCK_TOKENS:-32}
PORT=${PORT:-18200}
HOST=${HOST:-0.0.0.0}
RETAINED_SESSIONS=${RETAINED_SESSIONS:-1}

if [ -z "${STRATA_API_KEY:-}" ] && [ -r /root/.polystrata-api-key ]; then
  export STRATA_API_KEY=$(cat /root/.polystrata-api-key)
fi
export PATH=/usr/local/cuda/bin:$PATH
cd "$PROJ"

GPU=$(nvidia-smi --query-gpu=uuid --format=csv,noheader | head -1)

echo "gpu=$GPU  model=$MODEL  host=$HOST:$PORT"
echo "ctx=$CONTEXT budget=$BUDGET reserve=$RESERVE host-mib=$HOST_MIB"
echo "tuned: thinking=default preserve=off sink=10240 recent=1024 max-tokens=32768 mtp=3 thinking-budget=8192"
echo "prefill: prompt-int8=ON prompt-batch=$PREFILL"
echo "worker-extra: --prompt-int8 --expert-swaps 256 --defer-rank 0"

ARGS=(
  "$VENV/bin/python" "$PROJ/tools/polystrata/server.py"
  --source "$PROJ"
  --worker "$BUILD/strata-poly"
  --model "$MODEL"
  --backend cuda --gpu "$GPU"
  --host "$HOST" --port "$PORT"
  --context "$CONTEXT" --budget "$BUDGET" --reserve "$RESERVE"
  --host-mib "$HOST_MIB" --prefill "$PREFILL" --kv-type "$KVTYPE"
  --kvmem-block-tokens "$BLOCK_TOKENS" --retained-sessions "$RETAINED_SESSIONS"
  --thinking-mode default --no-preserve-thinking
  --sink 10240 --recent 1024
  --max-tokens 32768
  --mtp-drafts 3
  --thinking-budget 8192
  --query-scorer page-softmax --score-agg mean --graph-alpha 0.2
  --no-lrfu
  --concurrency 1
  --vram-reserve-mib 256
)
[ -n "$PLE" ] && ARGS+=(-- --ple-gguf "$PLE" --prompt-int8 --expert-swaps 256 --defer-rank 0) || ARGS+=(-- --prompt-int8 --expert-swaps 256 --defer-rank 0)

exec "${ARGS[@]}"
