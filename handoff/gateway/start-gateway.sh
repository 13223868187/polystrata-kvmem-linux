#!/bin/bash
# 起网关（前台，Ctrl+C 停）。等价于 Windows 的 start-gateway.bat。
#
# 用法：
#   ./start-gateway.sh              # 前台
#   ./start-gateway.sh --daemon     # 后台（写 logs/gateway.pid）
#
# 前置：
#   cp config.linux.json config.json    # 首次
#   npm install                          # 装 undici
set -euo pipefail
cd "$(dirname "$0")"

[ -f config.json ] || { echo "缺少 config.json，先 cp config.linux.json config.json" >&2; exit 1; }
[ -d node_modules/undici ] || { echo "缺少 undici，先 npm install" >&2; exit 1; }

mkdir -p logs

if [ "${1:-}" = "--daemon" ]; then
  if [ -f logs/gateway.pid ] && kill -0 "$(cat logs/gateway.pid)" 2>/dev/null; then
    echo "已在运行（pid $(cat logs/gateway.pid)）" >&2
    exit 1
  fi
  setsid nohup node server.mjs >> logs/boot.log 2>> logs/boot.err.log &
  echo $! > logs/gateway.pid
  sleep 1
  if kill -0 "$(cat logs/gateway.pid)" 2>/dev/null; then
    echo "网关已启动 pid=$(cat logs/gateway.pid)  日志: logs/boot.log"
    PORT=$(node -e "console.log(require('./config.json').port||8100)")
    echo "验证: curl -s http://127.0.0.1:$PORT/health"
  else
    echo "启动失败，看 logs/boot.err.log" >&2
    tail -20 logs/boot.err.log >&2 || true
    rm -f logs/gateway.pid
    exit 1
  fi
else
  exec node server.mjs
fi
