#!/bin/bash
# 03 - 编译 strata-poly（CUDA）+ KVMem 测试目标
#
# 与原始方案的三处差异（都已实测）：
#   1) STRATA_BUILD_TESTS=ON —— 否则方案 5.2 的 ctest 没有目标可跑
#   2) 裸机有真 libcuda.so.1，不需要方案 3.2 的 /tmp/cuda-stubs rpath 技巧
#   3) 引擎源在仓库根的 engine/（旧版在 backends/polystrata/engine/）
set -euo pipefail

PROJ=${PROJ:-$HOME/polystrata-kvmem}
BUILD=${BUILD:-$PROJ/build-polystrata}
JOBS=${JOBS:-}
export PATH=/usr/local/cuda/bin:$PATH

cd "$PROJ"

# 按本机 GPU 计算能力推导 CUDA 架构（8.9 -> 89-real）
CUDA_ARCH=${CUDA_ARCH:-}
if [ -z "$CUDA_ARCH" ]; then
  cap=$(nvidia-smi --query-gpu=compute_cap --format=csv,noheader 2>/dev/null | head -1 | tr -d ' .')
  if [ -n "$cap" ]; then
    CUDA_ARCH="${cap}-real"
  else
    CUDA_ARCH="89-real"
    echo "未能从 nvidia-smi 读到 compute_cap，退回 $CUDA_ARCH" >&2
  fi
fi

if [ -z "$JOBS" ]; then
  # 每 3 GB 内存放一个编译任务，避免 OOM
  mem_gb=$(awk '/MemTotal/ {printf "%d", $2/1024/1024}' /proc/meminfo)
  JOBS=$(( mem_gb / 3 ))
  [ "$JOBS" -lt 2 ] && JOBS=2
  [ "$JOBS" -gt 8 ] && JOBS=8
fi

echo "project   : $PROJ"
echo "build dir : $BUILD"
echo "CUDA arch : $CUDA_ARCH"
echo "parallel  : $JOBS"
echo "nvcc      : $(nvcc --version | tail -1)"

echo
echo "== 1. configure =="
cmake -S engine -B "$BUILD" -G Ninja \
  -DCMAKE_BUILD_TYPE=Release \
  -DSTRATA_ENABLE_CUDA=ON -DSTRATA_BUILD_TESTS=ON -DSTRATA_PORTABLE=ON \
  -DSTRATA_KVMEM_SOURCE_DIR="$PROJ/kvmem" \
  -DCMAKE_CUDA_ARCHITECTURES="$CUDA_ARCH" \
  2>&1 | tail -20

echo
echo "== 2. build strata-poly =="
cmake --build "$BUILD" --parallel "$JOBS" --target strata-poly 2>&1 | tail -15

echo
echo "== 3. build 测试目标（供方案 5.2 的 ctest 用）=="
cmake --build "$BUILD" --parallel "$JOBS" \
  --target poly_kvmem_history_test poly_kvmem_sessions_test 2>&1 | tail -8

echo
echo "== 4. 产物 =="
ls -la "$BUILD/strata-poly"

if [ "${RUN_TESTS:-0}" = "1" ]; then
  echo
  echo "== 5. 无模型测试 =="
  ctest --test-dir "$BUILD" --output-on-failure -R '^poly_kvmem_(history|sessions)_test$'
fi
