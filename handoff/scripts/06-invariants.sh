#!/bin/bash
# 06 - KVMem 不变量门（方案 5.1）
#
# 与方案原文的三处不同（都已在 WSL 上确认）：
#   1) 脚本要求 --binary 和 --model，方案里漏写了
#   2) 脚本内部写死 "--kvmem-host-mib 12288"，小内存机器会失败；
#      设置 KVMEM_HOST_MIB 后本脚本会在 /tmp 里生成一份改过参数的副本再跑，不动仓库文件
#   3) 每项都要完整加载一次模型，耗时很长（单次加载约 65 s 起）
#
# 关于预期行数（旧版本写「13/13」是错的，见 docs/02 第 7 节）：
#   - 裸跑（不带 --dmtp-dir / --inkling-model）：14 行结果
#       13 个无条件 check() 调用点，其中「basinkv / kv-resident」那处在 for 里展开 2 次
#       => 12 个单次 + 1 个 ×2 = 14 行
#   - 加 --dmtp-dir：+3 行（17 行）
#   - 加 --inkling-model：+1 行（18 行）
#
# 用法：
#   ./06-invariants.sh                     # 原样跑（默认 host-mib 12288）
#   KVMEM_HOST_MIB=4096 ./06-invariants.sh # 低内存机器（同时改断言，不会假失败）
set -uo pipefail

PROJ=${PROJ:-$HOME/polystrata-kvmem}
BUILD=${BUILD:-$PROJ/build-polystrata}
KVMEM_HOST_MIB=${KVMEM_HOST_MIB:-}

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

# 模型目录：裸机是 ~/models/qwen4，WSL 实测在 /mnt/d/ninfer/models/qwen4
if [ -z "${MODELS:-}" ]; then
  if [ -d "$HOME/models/qwen4" ]; then
    MODELS=$HOME/models/qwen4
  elif [ -d /mnt/d/ninfer/models/qwen4 ]; then
    MODELS=/mnt/d/ninfer/models/qwen4
  else
    MODELS=$HOME/models/qwen4
  fi
fi

MODEL=${MODEL:-$MODELS/Qwen4-35B-A3B-Uncensored-UD-IQ2_XS-00001-of-00002.gguf}

export PATH=/usr/local/cuda/bin:$PATH
cd "$PROJ" || exit 1

if [ ! -f "$MODEL" ]; then
  echo "缺少模型：$MODEL" >&2
  echo "用 MODELS=<目录> 指定，或参照 docs/05-模型文件清单.md 拷贝。" >&2
  exit 1
fi
if [ ! -x "$VENV/bin/python" ]; then
  echo "venv 不存在：$VENV（先跑 scripts/01-install-toolchain.sh，或用 VENV=<路径> 指定）" >&2
  exit 1
fi

SCRIPT=$PROJ/tools/polystrata/kvmem_invariants.py

if [ ! -f "$SCRIPT" ]; then
  echo "找不到不变量脚本：$SCRIPT" >&2
  echo "PROJ 应指向仓库根（默认 \$HOME/polystrata-kvmem）。" >&2
  exit 1
fi

if [ -n "$KVMEM_HOST_MIB" ]; then
  echo "使用 host-mib=$KVMEM_HOST_MIB 的副本（不改仓库文件）"
  # 用 python 做精确替换，避开 --kvmem-sink-tokens 的 12288：
  #   1) 三处 "--kvmem-host-mib", "12288"  （COMMON / dmtp_common / inkling 命令）
  #   2) 一处断言 field(text,"KVMEM_HOST","host_mib") == "12288"
  "$VENV/bin/python" - "$SCRIPT" "$KVMEM_HOST_MIB" > /tmp/kvmem_invariants_local.py <<'PY'
import sys

path, host_mib = sys.argv[1], sys.argv[2]
text = open(path, encoding="utf-8").read()

before = text
text = text.replace('"--kvmem-host-mib", "12288"', f'"--kvmem-host-mib", "{host_mib}"')
args_hits = before.count('"--kvmem-host-mib", "12288"')

old_assert = 'field(text, "KVMEM_HOST", "host_mib") == "12288"'
new_assert = f'field(text, "KVMEM_HOST", "host_mib") == "{host_mib}"'
assert_hits = before.count(old_assert)
text = text.replace(old_assert, new_assert)

# 保险：不允许误改 sink-tokens
assert '"--kvmem-sink-tokens", "12288"' in text, "sink-tokens 被误改，中止"
sys.stderr.write(f"patched: host-mib 参数 {args_hits} 处, 断言 {assert_hits} 处\n")
sys.stdout.write(text)
PY
  if [ $? -ne 0 ] || [ ! -s /tmp/kvmem_invariants_local.py ]; then
    echo "生成副本失败，中止" >&2
    exit 1
  fi
  SCRIPT=/tmp/kvmem_invariants_local.py
  grep -n 'kvmem-host-mib\|KVMEM_HOST.*host_mib' "$SCRIPT" | head -5
else
  echo "原样运行：脚本内部会用 --kvmem-host-mib 12288（内存不足会失败）"
fi

echo
echo "预期：裸跑 14 行结果（旧文档写的 13 是错的），全 PASS 时 rc=0"
echo
"$VENV/bin/python" "$SCRIPT" \
  --binary "$BUILD/strata-poly" \
  --model "$MODEL"
rc=$?
echo "INVARIANTS_RC=$rc"
exit "$rc"
