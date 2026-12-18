# PolyStrata + KVMem 预编译迁移包

适用于 **Ubuntu 24.04 + Tesla T4 (sm_75) + CUDA 13.2**。免编译，clone 后直接起服务。

## 快速开始
```bash
git clone https://github.com/13223868187/polystrata-kvmem-ready.git
cd polystrata-kvmem-ready
MODELS=/path/to/qwen4 STRATA_API_KEY=<key> ./START-HERE.sh
# 另开终端：./VERIFY.sh
```

## 文档
- **给 agent 的完整配置指南**：[AGENTS.md](AGENTS.md)（环境、参数、补丁、纪律）
- **人类快速开始**：[READ-ME-FIRST.md](READ-ME-FIRST.md)
- **最优参数快照**：[config/best-qwen4.env](config/best-qwen4.env)

## 要点
- 预编译二进制 `build-polystrata/strata-poly`（sm_75，含 KVMem 绕过补丁）
- 最优参数已固化在 `START-HERE.sh`：256K 单会话 + 网关 7 项 + `--prompt-int8`
- 不含模型（23 GB）与任何密钥；模型用 `MODELS=` 指定
- 非 sm_75 机器需从 `engine/` 重编（见 AGENTS.md 第 7 节）
