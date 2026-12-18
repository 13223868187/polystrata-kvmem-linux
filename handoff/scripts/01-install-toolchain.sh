#!/bin/bash
# 01 - 编译依赖 + CUDA 13.2 工具链 + 前端 Python 依赖
# 实测环境：Ubuntu 24.04，CUDA 13.2.86，gcc 13.3，cmake 3.28.3，ninja 1.11.1，python 3.12
set -euo pipefail

VENV=${VENV:-/opt/kvmem-venv}
MIRROR=${MIRROR:-https://pypi.tuna.tsinghua.edu.cn/simple}

if [ "$(id -u)" -ne 0 ]; then
  echo "请用 root 或 sudo 运行（需要 apt）。" >&2
  exit 1
fi

export DEBIAN_FRONTEND=noninteractive

echo "== 1. 基础编译依赖 =="
apt-get update
apt-get install -y --no-install-recommends \
  ca-certificates curl git build-essential cmake ninja-build \
  python3 python3-venv pciutils zstd

echo
echo "== 2. CUDA 13.2 工具链（只装 toolkit，不装驱动、不装 cuda 元包）=="
if [ ! -f /usr/share/keyrings/cuda-archive-keyring.gpg ] && [ ! -f /etc/apt/sources.list.d/cuda-ubuntu2404-x86_64.list ]; then
  curl -fsSL -o /tmp/cuda-keyring.deb \
    https://developer.download.nvidia.com/compute/cuda/repos/ubuntu2404/x86_64/cuda-keyring_1.1-1_all.deb
  dpkg -i /tmp/cuda-keyring.deb
  apt-get update
fi

if apt-cache show cuda-toolkit-13-2 >/dev/null 2>&1; then
  apt-get install -y cuda-toolkit-13-2
else
  echo "仓库里没有 cuda-toolkit-13-2，退回到最新 cuda-toolkit（可能不是 13.2，需自行确认）" >&2
  apt-get install -y cuda-toolkit
fi

echo 'export PATH=/usr/local/cuda/bin:$PATH' > /etc/profile.d/cuda.sh
export PATH=/usr/local/cuda/bin:$PATH

echo
echo "== 3. 版本确认 =="
nvcc --version | tail -2
cmake --version | head -1
ninja --version
gcc --version | head -1
nvidia-smi --query-gpu=name,driver_version,memory.total --format=csv || true

echo
echo "== 4. 前端 Python 依赖（PEP 668 环境，必须 venv）=="
python3 -m venv "$VENV"
"$VENV"/bin/pip install -q --upgrade pip
# 不固定版本：requirements.txt 里的 regex==2026.9.10 在 python3.12 上解析不到
"$VENV"/bin/pip install -q --index-url "$MIRROR" \
  numpy jinja2 regex pyyaml tqdm requests pillow psutil markupsafe certifi truststore \
  charset-normalizer idna urllib3

"$VENV"/bin/python - <<'EOF'
import regex, numpy, jinja2, PIL, yaml, psutil, requests
print("前端依赖 OK:", "numpy", numpy.__version__, "regex", regex.__version__)
EOF

echo
echo "完成。venv 在 $VENV，CUDA 在 /usr/local/cuda。"
