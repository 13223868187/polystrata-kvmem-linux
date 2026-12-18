#!/bin/bash
# 05 - 验证：方案 5.3 的四项 + 一轮对话
# 前提：04-launch-server.sh 已在另一个终端跑着。
set -uo pipefail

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
BASE=${BASE:-http://127.0.0.1:18200}
FAIL=0

check() { # check <名称> <期望关键词> <实际内容>
  local name=$1 want=$2 body=$3
  if printf '%s' "$body" | grep -q "$want"; then
    echo "PASS  $name  (含 \"$want\")"
  else
    echo "FAIL  $name  (期望含 \"$want\")"
    printf '%s\n' "$body" | head -c 400
    echo
    FAIL=1
  fi
}

echo "== 1. /health =="
code=$(curl -s -o /tmp/kvmem_health.txt -w '%{http_code}' "$BASE/health" || echo 000)
if [ "$code" = "200" ]; then echo "PASS  /health 200"; else echo "FAIL  /health -> $code"; FAIL=1; fi

echo
echo "== 2. /props 里的 kvmem.enabled =="
props=$(curl -s "$BASE/props" || true)
check "kvmem.enabled" '"enabled": true' "$props"

echo
echo "== 3. /api/monitor/snapshot 的 backend =="
snap=$(curl -s "$BASE/api/monitor/snapshot" || true)
check "backend=polystrata" '"backend": "polystrata"' "$snap"

echo
echo "== 4. /v1/models =="
models=$(curl -s "$BASE/v1/models" || true)
check "模型已加载" '"status"' "$models"

echo
echo "== 5. 一轮对话 =="
cat > /tmp/kvmem_req.json <<'JSON'
{
  "model": "kvmem-polystrata-qwen4",
  "messages": [{"role": "user", "content": "Reply with exactly: KVMem on PolyStrata works."}],
  "max_tokens": 64,
  "temperature": 0.2,
  "stream": false
}
JSON
start=$(date +%s)
resp=$(curl -s -X POST "$BASE/v1/chat/completions" -H 'Content-Type: application/json' -d @/tmp/kvmem_req.json || true)
end=$(date +%s)
if printf '%s' "$resp" | grep -q '"total_tokens"'; then
  echo "PASS  对话返回（$((end - start)) s）"
  printf '%s' "$resp" | tr ',' '\n' | grep -E '"(prompt_n|predicted_n|prompt_per_second|predicted_per_second|content)"' | head -8
else
  echo "FAIL  对话未返回正常结构"
  printf '%s\n' "$resp" | head -c 400
  FAIL=1
fi

echo
if [ "$FAIL" = "0" ]; then echo "全部通过"; else echo "有失败项，见上"; fi
exit "$FAIL"
