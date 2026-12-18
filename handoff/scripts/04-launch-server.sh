#!/bin/bash
# 04 - 按方案 4.1 起服务：python 适配器 + CUDA worker（前台运行，Ctrl+C 停）
#
# 注：--ple-gguf 现在可以省略（引擎自动探测 PLE 所在分片，见 docs/06 §3.3）。
# 本脚本仍显式传，因为显式传能在分片不全时立刻报错，比自动探测失败更早暴露问题。
# server.py 没有 --ple-gguf 参数，用 "--" 之后的剩余参数透传给 worker。
#
# 仓库布局（polystrata-kvmem）：
#   $PROJ/engine/          引擎源
#   $PROJ/kvmem/           KVMem 核心
#   $PROJ/terminal/        Python 前端（serve/server.py）
#   $PROJ/tools/polystrata 适配器入口
#   $PROJ/build-polystrata 构建产物
#
# 可调环境变量：
#   PROJ=$HOME/polystrata-kvmem
#   CONTEXT=262144 BUDGET=32768 RESERVE=4096 HOST_MIB=4096 PREFILL=512
#   KVTYPE=q8_0 BLOCK_TOKENS=32 MTP_DRAFTS=0 PORT=18200 RETAINED_SESSIONS=1
#   MODELS=/mnt/winmodels/ninfer/models/qwen4   （模型放别处时指定，脚本会自动探测）
#
# 默认值 = 本项目单会话 256K 长上下文配置（已实测 258,064 token 召回通过）。
# 想跑小上下文冒烟：CONTEXT=8192 BUDGET=4096 RESERVE=1024 HOST_MIB=2048 PREFILL=128
# 想用网关那套 57 个参数：scripts/07-launch-with-gateway-args.sh
set -euo pipefail

PROJ=${PROJ:-$HOME/polystrata-kvmem}
BUILD=${BUILD:-$PROJ/build-polystrata}

# venv：裸机是 /opt/kvmem-venv，WSL 实测是 $HOME/venv
if [ -z "${VENV:-}" ]; then
  if [ -x /opt/kvmem-venv/bin/python ]; then
    VENV=/opt/kvmem-venv
  elif [ -x "$HOME/venv/bin/python" ]; then
    VENV=$HOME/venv
  else
    VENV=/opt/kvmem-venv
  fi
fi

# 模型目录：裸机是 ~/models/qwen4；WSL 实测在 /mnt/d/ninfer/models/qwen4；也支持 SMB 挂载点
if [ -z "${MODELS:-}" ]; then
  for d in "$HOME/models/qwen4" /mnt/d/ninfer/models/qwen4 /mnt/winmodels/ninfer/models/qwen4; do
    if [ -d "$d" ]; then MODELS=$d; break; fi
  done
  MODELS=${MODELS:-$HOME/models/qwen4}
fi

MODEL=${MODEL:-$MODELS/Qwen4-35B-A3B-Uncensored-UD-IQ2_XS-00001-of-00002.gguf}
# 显式给 PLE 时要求文件存在；留空则让引擎自动探测（见 docs/06 §3.3）
PLE=${PLE-$MODELS/Qwen4-35B-A3B-ngram-IQ4_NL.gguf}
[ -n "$PLE" ] && [ ! -f "$PLE" ] && PLE=

CONTEXT=${CONTEXT:-262144}
BUDGET=${BUDGET:-32768}
RESERVE=${RESERVE:-4096}
HOST_MIB=${HOST_MIB:-4096}
PREFILL=${PREFILL:-512}
KVTYPE=${KVTYPE:-q8_0}
BLOCK_TOKENS=${BLOCK_TOKENS:-32}
MTP_DRAFTS=${MTP_DRAFTS:-0}
PORT=${PORT:-18200}
HOST=${HOST:-127.0.0.1}
# 本项目单会话：1 时 server.py 不传 --kvmem-sessions，host 配额不被其他会话摊薄，
# host-mib 4096 即可覆盖 256K 全量 KV（官方默认 12288 是按 4 会话算的）。
RETAINED_SESSIONS=${RETAINED_SESSIONS:-1}

if [ -z "${STRATA_API_KEY:-}" ] && [ -r /root/.polystrata-api-key ]; then
  export STRATA_API_KEY=$(cat /root/.polystrata-api-key)
fi

export PATH=/usr/local/cuda/bin:$PATH
cd "$PROJ"

echo "== 前置检查 =="
for f in "$BUILD/strata-poly" "$MODEL" "$PROJ/tools/polystrata/server.py" "$PROJ/terminal/serve/server.py"; do
  if [ ! -f "$f" ]; then
    echo "缺少文件：$f" >&2
    exit 1
  fi
done
if [ -n "$PLE" ] && [ ! -f "$PLE" ]; then
  echo "PLE 文件不存在：$PLE（留空 PLE= 可让引擎自动探测）" >&2
  exit 1
fi
if ! nvidia-smi >/dev/null 2>&1; then
  echo "nvidia-smi 不可用，先跑 scripts/00-install-nvidia-driver.sh" >&2
  exit 1
fi
if [ ! -x "$VENV/bin/python" ]; then
  echo "venv 不存在：$VENV，先跑 scripts/01-install-toolchain.sh" >&2
  exit 1
fi

GPU=$(nvidia-smi --query-gpu=uuid --format=csv,noheader | head -1)
echo "project   : $PROJ"
echo "gpu       : $GPU"
echo "model     : $MODEL"
echo "ple       : ${PLE:-（自动探测）}"
echo "context   : $CONTEXT  budget: $BUDGET  reserve: $RESERVE"
echo "host-mib  : $HOST_MIB  prefill: $PREFILL  kv: $KVTYPE"
echo "sessions  : $RETAINED_SESSIONS (本项目单会话)"
echo "host      : $HOST  port: $PORT"

if [ -n "$PLE" ]; then EXTRA=(--ple-gguf "$PLE"); else EXTRA=(); fi
if [ "$MTP_DRAFTS" != "0" ]; then
  MTP=(--mtp-drafts "$MTP_DRAFTS")
else
  MTP=()
fi

echo
ARGS=(
  "$VENV/bin/python" "$PROJ/tools/polystrata/server.py"
  --source "$PROJ"
  --worker "$BUILD/strata-poly"
  --model "$MODEL"
  --backend cuda --gpu "$GPU"
  --host "$HOST" --port "$PORT"
  --context "$CONTEXT" --budget "$BUDGET" --reserve "$RESERVE"
  --host-mib "$HOST_MIB" --prefill "$PREFILL" --kv-type "$KVTYPE"
  --kvmem-block-tokens "$BLOCK_TOKENS"
  --retained-sessions "$RETAINED_SESSIONS"
)
[ ${#MTP[@]} -gt 0 ] && ARGS+=("${MTP[@]}")
# 只有确实要透传给 worker 时才加 `--`，避免给 server.py 一个空的 REMAINDER
[ ${#EXTRA[@]} -gt 0 ] && ARGS+=(-- "${EXTRA[@]}")

exec "${ARGS[@]}"
