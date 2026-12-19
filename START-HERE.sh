#!/bin/bash
# PolyStrata + KVMem 一键启动（预编译二进制，免编译）
# 环境：Ubuntu 24.04 + NVIDIA 驱动 >= R580 + CUDA 13.2 + Python venv
# 用法：直接 ./START-HERE.sh（默认值已固化为本机当前模型与 PLE）
# 换模型：MODEL=/path/to/xxx.gguf [PLE=/path/to/ple.gguf] ./START-HERE.sh
set -euo pipefail
ROOT=$(cd "$(dirname "$0")" && pwd)
VENV=${VENV:-/opt/kvmem-venv}
MODELS=${MODELS:-$ROOT/../models}
# 默认模型：Q4_K_M 分片1；PLE 复用 IQ2_XS 目录的分片2
MODEL=${MODEL:-$MODELS/qwen4-sc117-q4km/Qwen4-35B-A3B-abliterated-UD-Q4_K_M-00001-of-00002.gguf}
PLE=${PLE:-$MODELS/qwen4-sc117-ud/Qwen4-35B-A3B-abliterated-UD-IQ2_XS-00002-of-00002.gguf}
# API key 不写入脚本（仓库公开）：从环境变量或本机文件读取
if [ -z "${STRATA_API_KEY:-}" ] && [ -r /root/.polystrata-api-key ]; then
  export STRATA_API_KEY=$(cat /root/.polystrata-api-key)
fi
HOST=${HOST:-0.0.0.0}; PORT=${PORT:-18200}
CONTEXT=${CONTEXT:-262144}; BUDGET=${BUDGET:-32768}; RESERVE=${RESERVE:-4096}
HOST_MIB=${HOST_MIB:-4096}; PREFILL=${PREFILL:-1024}; PROMPT_INT8=${PROMPT_INT8:-1}
RETAINED_SESSIONS=${RETAINED_SESSIONS:-1}

export PATH=/usr/local/cuda/bin:$PATH
cd "$ROOT"
for f in "$ROOT/build-polystrata/strata-poly" "$MODEL" "$ROOT/tools/polystrata/server.py" "$ROOT/terminal/serve/server.py"; do
  [ -f "$f" ] || { echo "缺少文件：$f" >&2; exit 1; }
done
[ -n "$PLE" ] && [ ! -f "$PLE" ] && { echo "PLE 不存在：$PLE" >&2; exit 1; }
nvidia-smi >/dev/null 2>&1 || { echo "nvidia-smi 不可用" >&2; exit 1; }
[ -x "$VENV/bin/python" ] || { echo "venv 不存在：$VENV" >&2; exit 1; }
GPU=${GPU:-$(nvidia-smi --query-gpu=uuid --format=csv,noheader | head -1)}

echo "root=$ROOT gpu=$GPU model=$MODEL host=$HOST:$PORT"
echo "ctx=$CONTEXT budget=$BUDGET reserve=$RESERVE host-mib=$HOST_MIB prefill=$PREFILL"
echo "tuned: no-preserve-thinking sink=10240 recent=1024 max-tokens=32768 mtp=3 thinking-budget=8192"
echo "prefill: int8=$PROMPT_INT8"

EXTRA=(--expert-swaps 256 --defer-rank 0)
[ "$PROMPT_INT8" = 1 ] && EXTRA+=(--prompt-int8)
[ -n "$PLE" ] && EXTRA=(--ple-gguf "$PLE" "${EXTRA[@]}")

exec "$VENV/bin/python" "$ROOT/tools/polystrata/server.py" \
  --source "$ROOT" \
  --worker "$ROOT/build-polystrata/strata-poly" \
  --model "$MODEL" \
  --backend cuda --gpu "$GPU" \
  --host "$HOST" --port "$PORT" \
  --context "$CONTEXT" --budget "$BUDGET" --reserve "$RESERVE" \
  --host-mib "$HOST_MIB" --prefill "$PREFILL" --kv-type q8_0 \
  --kvmem-block-tokens 32 --retained-sessions "$RETAINED_SESSIONS" \
  --thinking-mode default --no-preserve-thinking \
  --sink 10240 --recent 1024 \
  --max-tokens 32768 --mtp-drafts 3 --thinking-budget 8192 \
  --query-scorer page-softmax --score-agg mean --graph-alpha 0.2 \
  --no-lrfu --concurrency 1 --vram-reserve-mib 256 \
  -- "${EXTRA[@]}"
