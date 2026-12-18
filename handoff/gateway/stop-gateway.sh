#!/bin/bash
# 停网关 + 释放显存。等价于 Windows 的 stop-gateway.bat / unload-models.ps1。
#
# 用法：
#   ./stop-gateway.sh           # 只停网关
#   ./stop-gateway.sh --all     # 停网关 + 杀所有推理后端（释放显存）
set -uo pipefail
cd "$(dirname "$0")"

stopped=0

# 1. 按 pid 文件停
if [ -f logs/gateway.pid ]; then
  pid=$(cat logs/gateway.pid)
  if kill -0 "$pid" 2>/dev/null; then
    kill -TERM "$pid" 2>/dev/null
    for _ in $(seq 20); do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done
    kill -0 "$pid" 2>/dev/null && kill -KILL "$pid" 2>/dev/null
    echo "已停止网关 pid=$pid"
    stopped=1
  fi
  rm -f logs/gateway.pid
fi

# 2. 兜底：pid 文件丢了也按命令行找
if pkill -f 'node .*server\.mjs' 2>/dev/null; then
  echo "已停止残留的 server.mjs"
  stopped=1
fi

# 3. --all：连推理后端一起杀，显存立刻释放
if [ "${1:-}" = "--all" ]; then
  for pat in 'strata-poly' 'strata-vision' 'polystrata/server\.py' \
             'infer-serve' 'ninfer-kvmem-server' 'llama-server.*kvmem'; do
    pkill -9 -f "$pat" 2>/dev/null && echo "  已杀 $pat"
  done
  stopped=1
  if command -v nvidia-smi >/dev/null 2>&1; then
    echo
    nvidia-smi --query-gpu=index,memory.used,memory.total --format=csv
  fi
fi

[ "$stopped" = 0 ] && echo "没有在跑的东西"
exit 0
