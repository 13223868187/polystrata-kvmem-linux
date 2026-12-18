#!/bin/bash
# 00 - 裸机 NVIDIA 驱动（R580+，CUDA 13.2 的前提）
# 已装好可用驱动时直接跳过。
# 注意：不要在装了本脚本的驱动后再装 cuda / cuda-drivers 元包，二者会冲突。
set -uo pipefail

echo "== 1. 现有驱动检查 =="
if command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi >/dev/null 2>&1; then
  echo "已有可用驱动，跳过安装。"
  nvidia-smi --query-gpu=name,driver_version,memory.total --format=csv
  echo
  echo "GPU UUID（起服务时的 --gpu 参数）："
  nvidia-smi --query-gpu=uuid --format=csv,noheader
  exit 0
fi

echo "未检测到可用 NVIDIA 驱动，开始安装。"
echo
echo "== 2. Secure Boot 状态 =="
if command -v mokutil >/dev/null 2>&1; then
  mokutil --sb-state || true
  echo "如果上面显示 Secure Boot enabled，安装完成后 nvidia-smi 可能报 'No devices were found'，"
  echo "需要重启进入 MOK 管理界面录入密钥，或先在 BIOS 里关掉 Secure Boot。"
else
  echo "mokutil 未安装，跳过（apt 装好后再看也可以）。"
fi

echo
echo "== 3. 安装驱动 =="
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends ubuntu-drivers-common pciutils

echo "--- 可用/推荐驱动 ---"
ubuntu-drivers devices || true

echo "--- 安装推荐版本 ---"
ubuntu-drivers install

echo
echo "== 4. 校验 =="
if nvidia-smi >/dev/null 2>&1; then
  nvidia-smi --query-gpu=name,driver_version,memory.total --format=csv
  nvidia-smi | grep -i "CUDA Version" || true
else
  echo "nvidia-smi 仍不可用。通常是 Secure Boot 未签名或尚未重启。"
  echo "请先重启：sudo reboot，然后再跑一次本脚本确认。"
  exit 1
fi
