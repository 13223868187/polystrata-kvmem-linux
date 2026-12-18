# KVMem × PolyStrata on Linux — 迁移包

本包用于把 Windows/WSL 上已经跑通的 KVMem × PolyStrata 部署，迁移到一台**裸机 Linux**（Ubuntu Server 24.04）上继续测试与部署。

**目标**：验证 Linux 版 KVMem + PolyStrata 引擎能否正常工作（含 KVMem 的 KV 虚拟化路径），再按方案第 5 节逐项验收。

## 包信息

| 项 | 值 |
| --- | --- |
| 打包日期 | 2026-12-18（三次修订：源码已并入公开仓库） |
| 来源环境 | WSL2 + Ubuntu 24.04 + CUDA 13.2.86 + RTX 4060 Laptop（sm_89） |
| 源码仓库 | [`13223868187/polystrata-kvmem`](https://github.com/13223868187/polystrata-kvmem)（公开，分支 `main`），kvmem 与 polystrata（v0.2.20-poly.13 + 10 个补丁）已合并进同一棵树 |
| 包内 | 文档 6 篇、脚本 9 个、网关 7 个、参数快照 2 份、证据 7 份、本 README（共 32 个文件，随仓库一起分发） |
| 包外 | 源码（随仓库 clone 得到）、构建产物（`scripts/03` 生成）、模型（**不必拷**，见下） |

**源码不再需要打补丁**：`scripts/02-clone-repo.sh` 只做 `git clone`，polystrata 的 10 个补丁已经提交在仓库里。目录布局也变了——没有 `backends/polystrata/` 这层，仓库根就是前端根：`tools/polystrata/`、`terminal/`、`engine/`、`kvmem/`。

**给 Linux 上 agent 的第一句话**：先读 [`docs/04-Agent交接说明.md`](docs/04-Agent交接说明.md)，再按 [`scripts/`](scripts/) 顺序跑。第 1 节写了已完成的验收，第 5 节是踩过的坑，能避免重复试错。**然后读 [`docs/06-不拷模型与网关适配.md`](docs/06-不拷模型与网关适配.md)**——那里是这次新增的：模型不用拷、网关改了什么、kvmem 的 57 个参数怎么沿用。网关**已经改好**（`gateway/server.mjs`），直接用，不用照着 `PATCHES.md` 重做。

## 当前结论（一句话）

Linux CUDA 路线**已被实机证明可用，验收已结束**：`strata-poly` 在 WSL2 + CUDA 13.2 + RTX 4060 Laptop（sm_89）上编译通过、加载 Qwen4-35B-A3B 成功、KVMem 生效（`kvmem.enabled=true`）、OpenAI 兼容接口端到端出字 11.4 tok/s。**A1–A4 验收全部通过**（不变量门 14/14、单元测试 2/2、冒烟、258,064 token 长上下文召回 FOUND）；A5 性能基线、A6 三次起停经用户决定不跑。

**单会话 256K 上下文已实测可用**：`--context 262144 --budget 32768 --reserve 4096 --host-mib 4096 --retained-sessions 1`，详见 [docs/02](docs/02-进度与环境实测.md) 7.0c。

**模型不必拷贝**：WSL 上直读 `/mnt/d`（9p）已跑出 11.4 tok/s，4K 随机读只比 ext4 慢 2 倍（2905 vs 5932 IOPS）。裸机用 SMB 挂载 Windows 的 D 盘即可，详见 [docs/06](docs/06-不拷模型与网关适配.md) §1。

## 目录结构

```
KVMem-PolyStrata-Linux/
├── README.md                     入口（本文件）
├── docs/
│   ├── 01-部署方案-原始.md        你提供的原始方案（未改动）
│   ├── 02-进度与环境实测.md       已在 WSL 上完成的每一步、实测数据、与方案的偏差
│   ├── 03-测试清单与待办.md       验收结果（A1–A4 通过，A5/A6 不跑）
│   ├── 04-Agent交接说明.md        给新系统里 agent 的上下文：路径、参数、坑、错误原文
│   ├── 05-模型文件清单.md         GGUF 文件与用途（含「其实不用拷」的更正）
│   └── 06-不拷模型与网关适配.md   9p 实测、网关移植清单、kvmem 参数沿用对照
├── args/
│   ├── windows-argv.txt           Windows 侧网关实际拼出的 57 个参数（逐行）
│   └── windows-spawn-raw.json     同上，原始 JSON（含 env / cwd / pathPrepend）
├── scripts/
│   ├── 00-install-nvidia-driver.sh  裸机 NVIDIA 驱动（R580+）
│   ├── 01-install-toolchain.sh      编译依赖 + CUDA 13.2 + 前端 Python 依赖
│   ├── 02-clone-repo.sh             git clone 公开仓库到 $HOME/polystrata-kvmem + 校验布局
│   ├── 03-build.sh                  编译 strata-poly（自动识别 sm_xx）+ 测试目标
│   ├── 04-launch-server.sh          按方案 4.1 起服务（python 适配器 + CUDA worker）
│   ├── 05-verify.sh                 /health /props /v1/models /api/monitor/snapshot + 一轮对话
│   ├── 06-invariants.sh             KVMem 不变量门（含低内存机器的替代跑法）
│   ├── 07-launch-with-gateway-args.sh  用网关的 57 个参数起服务（参数沿用验证）
│   └── 08-bench-fs.sh               9p vs ext4 读性能自测（决定要不要拷模型）
├── gateway/
│   ├── server.mjs                 **已打好 Linux 补丁**（可直接用，非原件）
│   ├── phone-tunnel.mjs           原样拷贝（config 里 enabled=false 即不启用）
│   ├── package.json               只有 undici ^8.14.0
│   ├── config.linux.json         网关配置的 Linux 版（路径已换、Windows 项已删）
│   ├── start-gateway.sh           启动（前台 / --daemon 写 logs/gateway.pid）
│   ├── stop-gateway.sh            停止（--all 连推理后端一起杀）
│   └── PATCHES.md                 server.mjs 改动的 6 处逐行 diff + 为什么不改另外 3 处
└── evidence/                      WSL 上跑出来的原始证据（构建、测试、运行日志摘要）
    ├── 01–05                       编译 / ctest / 冒烟 / 直载 / 不变量
    ├── 06-gateway-linux.txt        网关在 WSL 上的启动、懒启动、杀进程、控制脚本实测
    └── 07-fs-bench.txt             9p vs ext4 三组读数
```

## 新系统上的用法

先在 Linux 上把仓库 clone 下来，然后**按顺序**执行：

```bash
cd ~/polystrata-kvmem/handoff/scripts
chmod +x *.sh

./00-install-nvidia-driver.sh     # 已装好 R580+ 驱动可跳过；脚本会先检测
./01-install-toolchain.sh         # apt 依赖 + CUDA 13.2 + /opt/kvmem-venv
./02-clone-repo.sh                # clone 到 ~/polystrata-kvmem（补丁已在内，无需应用）
./03-build.sh                     # 产出 ~/polystrata-kvmem/build-polystrata/strata-poly
./04-launch-server.sh             # 前台起服务，Ctrl+C 停
# 另开一个终端：
./05-verify.sh                    # 健康检查 + 一轮对话

# 可选：
./08-bench-fs.sh                  # 先量一下你机器上 9p/SMB 的随机读，再决定要不要拷模型
./07-launch-with-gateway-args.sh  # 用网关那套 57 个参数起服务（参数沿用验证）

# 网关（要对外提供 OpenAI 兼容端点时）：
cd ../gateway
cp config.linux.json config.json
npm install                       # 只装 undici
./start-gateway.sh                # 前台；加 --daemon 后台跑，日志 logs/
./stop-gateway.sh                 # 停；--all 连推理后端一起杀
```

> **网关已经改好并实测过**，不需要照着 PATCHES.md 再改一遍（那份文档是给想自己改的人看的对照）。
> 在 WSL 上验证过的：启动、`/health`、`/v1/models`（3 条 SPEC v1.1 字段齐全）、`/admin/status`、懒启动 detached 进程组、`kill(-pid)` 连父子进程一起清、start/stop 脚本（含 `--daemon`、重复启动拒绝、幂等停止、缺 config 保护）。详见 [evidence/06](evidence/06-gateway-linux.txt)。
> **没验证的**：真实 strata-poly 的懒启动、端到端出字、128K 长 prompt 是否触发 undici 超时、真实进程名的 `killOwnedBackends()` 匹配——这些要 GPU 裸机。

> `04-launch-server.sh` 的**默认值就是单会话 256K 长上下文**（`CONTEXT=262144 BUDGET=32768 RESERVE=4096 HOST_MIB=4096 RETAINED_SESSIONS=1`），已实测 258,064 token 召回通过。
> 想跑小上下文冒烟：`CONTEXT=8192 BUDGET=4096 RESERVE=1024 HOST_MIB=2048 PREFILL=128 ./04-launch-server.sh`

> 脚本会自动探测 venv（`/opt/kvmem-venv` → `$HOME/venv`）和模型目录（`~/models/qwen4` → `/mnt/d/ninfer/models/qwen4`），WSL 阶段不用手工传环境变量。

模型**不需要拷**：WSL 上直读 `/mnt/d` 已验证可用（11.4 tok/s）。裸机走 SMB 挂载，或按 [docs/05-模型文件清单.md](docs/05-模型文件清单.md) 的「拷贝建议（可选）」处理。路径不是 `~/models/qwen4` 时传 `MODELS=` 环境变量。

## 关键前提

- Ubuntu Server 24.04 LTS，**不装桌面**
- NVIDIA 驱动 **≥ R580**（CUDA 13.2 要求），推荐 `sudo ubuntu-drivers install` 装到 580.196.x
- 磁盘 ≥ 100 GB（模型 23 GB + CUDA 工具链 ~6 GB + 构建产物 ~3 GB）
- 内存 15 GB 级别即可跑，但 35B 需要靠磁盘/内存流式专家，速度受限（见 02 文档实测）

## 迁移后第一件事

让 agent 先读 [docs/04-Agent交接说明.md](docs/04-Agent交接说明.md)，那里写了已经在 WSL 上验证过的确切命令、参数组合和踩过的坑，能避免它重复试错。
