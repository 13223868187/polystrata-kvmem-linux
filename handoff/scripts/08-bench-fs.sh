#!/bin/bash
# 08 - 9p / SMB / ext4 读性能自测：决定模型要不要拷到本地盘
#
# 背景：旧文档说「必须拷到 ext4，放 9p 会严重拖慢」。2026-12-17 复测发现 4K 随机读
# 只慢 2 倍（不是 10 倍），而模型加载后权重常驻显存，decode 速度与文件系统无关。
# 本脚本在**你的机器上**重跑一遍那个对比，给出你自己的数字，再决定。
#
# 用法：
#   ./08-bench-fs.sh                        # 自动探测模型目录
#   MODELS=/mnt/winmodels/ninfer/models/qwen4 ./08-bench-fs.sh
#   LOCAL=/root/_bench ./08-bench-fs.sh     # 对照组放哪（需要 512 MiB 空闲）
#
# 判据（经验值）：
#   4K 随机读 9p/SMB 若 < 1000 IOPS  → 建议拷本地
#   4K 随机读若 ≥ 2000 IOPS          → 直接读即可，省 23 GB 磁盘
set -euo pipefail

MODELS=${MODELS:-}
if [ -z "$MODELS" ]; then
  for d in "$HOME/models/qwen4" /mnt/d/ninfer/models/qwen4 /mnt/winmodels/ninfer/models/qwen4; do
    if [ -d "$d" ]; then MODELS=$d; break; fi
  done
fi
[ -n "$MODELS" ] && [ -d "$MODELS" ] || { echo "找不到模型目录，用 MODELS= 指定" >&2; exit 1; }

LOCAL=${LOCAL:-/root/_bench_ext4}
SEQ_MB=${SEQ_MB:-512}
RAND_N=${RAND_N:-3000}
BLK=${BLK:-4096}

# 挑一个够大的 gguf 当被测文件
SRC=$(find "$MODELS" -maxdepth 1 -name '*.gguf' -size +2G -printf '%s\t%p\n' 2>/dev/null | sort -rn | head -1 | cut -f2)
[ -n "$SRC" ] || { echo "$MODELS 下没有 >2G 的 gguf" >&2; exit 1; }

echo "== 环境 =="
df -T "$MODELS" "$LOCAL" 2>/dev/null | awk 'NR==1 || /9p|ext4|cifs|drvfs|overlay/'
echo "源文件 : $SRC ($(du -h "$SRC" | cut -f1))"
echo

# 对照组：拷一份到本地盘
mkdir -p "$LOCAL"
DST="$LOCAL/bench-$(basename "$SRC")"
if [ ! -f "$DST" ]; then
  echo "准备对照组：拷贝 512 MiB 到 $LOCAL ..."
  head -c $((SEQ_MB * 1024 * 1024)) "$SRC" > "$DST"
fi

cat > /tmp/_bench.py <<'PY'
import os, sys, time, random
path, mode, arg = sys.argv[1], sys.argv[2], int(sys.argv[3])
size = os.path.getsize(path)
f = open(path, 'rb', buffering=0)
if mode == 'seq':
    n = min(arg * 1024 * 1024, size)
    t0 = time.perf_counter(); off = 0
    while off < n:
        b = f.read(min(4 << 20, n - off))
        if not b: break
        off += len(b)
    dt = time.perf_counter() - t0
    print(f"{off/dt/1048576:8.0f} MB/s   ({off>>20} MiB in {dt:.2f} s)")
else:
    random.seed(42)
    blk = int(os.environ.get('BLK', '4096'))
    offs = [random.randrange(0, size - blk) // blk * blk for _ in range(arg)]
    t0 = time.perf_counter()
    for o in offs:
        f.seek(o); f.read(blk)
    dt = time.perf_counter() - t0
    print(f"{arg/dt:8.0f} IOPS     ({arg*blk/dt/1048576:.1f} MB/s, blk={blk})")
PY

drop() { sync; echo 3 > /proc/sys/vm/drop_caches 2>/dev/null || true; }

echo "== 顺序读 ${SEQ_MB} MiB（drop_caches 后）=="
for tag in 源 本地; do
  drop
  [ "$tag" = 源 ] && P="$SRC" || P="$DST"
  printf '%-4s ' "$tag"; python3 /tmp/_bench.py "$P" seq "$SEQ_MB"
done

echo
echo "== ${BLK}B 随机读 ${RAND_N} 次（drop_caches 后）=="
for tag in 源 本地; do
  drop
  [ "$tag" = 源 ] && P="$SRC" || P="$DST"
  printf '%-4s ' "$tag"; BLK=$BLK python3 /tmp/_bench.py "$P" rand "$RAND_N"
done

echo
echo "== ${BLK}B 随机读 ${RAND_N} 次（页缓存热，测缓存上限）=="
for tag in 源 本地; do
  [ "$tag" = 源 ] && P="$SRC" || P="$DST"
  printf '%-4s ' "$tag"; BLK=$BLK python3 /tmp/_bench.py "$P" rand "$RAND_N"
done

echo
echo "提示：第一组随机读才是模型加载/专家回读的真实场景。"
echo "      顺序读慢只影响首次加载（一次性），decode 时权重已在显存。"
