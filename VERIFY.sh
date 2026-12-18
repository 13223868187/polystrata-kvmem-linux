#!/bin/bash
# 冒烟验证：服务需已用 START-HERE.sh 启动
set -uo pipefail
BASE=${BASE:-http://127.0.0.1:18200}
KEY=${STRATA_API_KEY:-}
[ -z "$KEY" ] && [ -r /root/.polystrata-api-key ] && KEY=$(cat /root/.polystrata-api-key)
AUTH=(); [ -n "$KEY" ] && AUTH=(-H "Authorization: Bearer $KEY")
FAIL=0
chk(){ printf '%s' "$2" | grep -q "$3" && echo "PASS  $1" || { echo "FAIL  $1 (期望含 $3)"; printf '%s\n' "$2" | head -c 300; FAIL=1; }; }
echo "== /health =="
code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/health" || echo 000)
[ "$code" = 200 ] && echo "PASS  /health 200" || { echo "FAIL  /health -> $code"; FAIL=1; }
echo "== /props kvmem.enabled =="
chk "kvmem.enabled" "$(curl -s "${AUTH[@]}" "$BASE/props")" '"enabled": true'
echo "== snapshot backend =="
chk "backend=polystrata" "$(curl -s "${AUTH[@]}" "$BASE/api/monitor/snapshot")" '"backend": "polystrata"'
echo "== /v1/models =="
chk "models" "$(curl -s "${AUTH[@]}" "$BASE/v1/models")" '"id"'
echo "== 一轮对话 =="
resp=$(curl -s -X POST "$BASE/v1/chat/completions" -H 'Content-Type: application/json' "${AUTH[@]}" \
  -d '{"model":"kvmem-polystrata-qwen35","messages":[{"role":"user","content":"Reply with exactly: OK"}],"max_tokens":32,"temperature":0.2,"reasoning_effort":"none"}')
if printf '%s' "$resp" | grep -q '"total_tokens"'; then
  echo "PASS  对话返回"
  printf '%s' "$resp" | python3 -c 'import sys,json;d=json.load(sys.stdin);print("content:",repr(d["choices"][0]["message"].get("content")));print("decode tok/s:",d["timings"]["predicted_per_second"])'
else
  echo "FAIL  对话未返回正常结构"; printf '%s\n' "$resp" | head -c 300; FAIL=1
fi
exit $FAIL
