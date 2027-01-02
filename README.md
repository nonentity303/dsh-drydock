<p align="center"><img src="docs/images/logo.svg" width="88" height="88" alt="DSH 引擎船坞 drydock"></p>

# DSH 引擎船坞（dsh-drydock）

> **引擎的备用船坞：熄火时能靠岸，坏了能修，改错了能退。**
>
> 官方插件页负责把插件「装进来」；drydock 负责「装好之后」——**装坏了能撤，引擎崩了能救**。

![dsh](https://img.shields.io/badge/dsh-0.1.7%20~%200.2.x%20%2B%200.3.0--rc.x-blue) ![license](https://img.shields.io/badge/license-MIT-green) ![latest](https://img.shields.io/npm/v/dsh-drydock?label=latest&color=orange) ![desktop](https://img.shields.io/npm/v/dsh-drydock/desktop?label=desktop&color=blue) ![next](https://img.shields.io/npm/v/dsh-drydock/next?label=next&color=lightgrey) [![dsh-plugin](https://img.shields.io/badge/dsh-plugin-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)

**本页对应版本：1.3.2**（正式版，2027-01-02 发布到 `latest`；包含桌面 0.3 委托、Web 全部插件卡片 / 卸载预演与三项 P1 回归修复。预发布通道仍为 `1.3.2-rc.3`，旧 `desktop` 通道为 `1.2.3-desktop.1`；线上实际状态以三个实时徽章为准）。社区插件，非 DSH 官方包；npm 包名 `dsh-drydock`。

![DSH Web 全部插件页：drydock 卡片展开后可见摘要、条目、更新源与卸载入口](https://raw.githubusercontent.com/nonentity303/dsh-drydock/master/assets/readme/all-plugins-zh.png)
<sub>**图** · 隔离引擎实拍（DSH Web + drydock 1.3.2，液态玻璃主题、无壁纸）：全部插件页按组合包聚合为卡片，展开 drydock 卡片可见摘要、条目、自选更新源与「卸载」。图源：`assets/readme/all-plugins-zh.png`。</sub>
## 能力总览

先看全貌，再按需要往下读。每条能力的完整说明在 [docs/能力总览.md](docs/能力总览.md)。

| 能力 | 一句话 | 细节 |
| --- | --- | --- |
| **独立救援工具链** | 3081 启动器 / 兜底页与 3082 备份守护独立于引擎；引擎起不来也能检查、修复、启停。 | [RESCUE](docs/RESCUE.md) |
| **更新前预演** | 先在隔离环境把目标包装一遍、起一遍，通过才更新；失败可回滚。**预演不是沙箱：候选代码以当前用户权限运行**。 | [自更新](docs/自更新.md) |
| **事务化卸载 / 回滚 / 撤销** | 卸载前先给影响预览，并可在隔离环境预演卸载；备份、失败自动回滚，操作历史可一键撤销，启停组合可存为场景。 | [USAGE](docs/USAGE.md) |
| **更新源信任模型 + provenance** | registry 权威、自定义源默认兜底；http 源明确标风险；下载目录安装必须对得上内容摘要与 provenance。 | [SECURITY](docs/SECURITY.md) |
| **3081 兜底页 + 看门狗** | 引擎挂了也能启停 / 更新 / 卸载；连续 2 次不健康自动拉起，你手动停止时它不插手。 | [USAGE](docs/USAGE.md) |
| **运维内核** | `doctor` 查宿主、兼容门禁与要重放的补丁；`verify` 产出 30 天有效证据。 | [兼容门禁](docs/兼容门禁-reviewed-hosts.md) · [补丁清点](docs/补丁清点与升级.md) |
| **桌面版** | 保留官方「插件」页，另有 drydock 侧边栏入口；委托模式下管插件、官方可选包、撤销与场景，运行中 3081/3082 只读。 | [桌面指南](docs/桌面版.md) · [版本适配](docs/版本适配.md) |
| **崩溃归因 / 数据恢复 / 隔离试跑 `probe`** | 崩溃日志按签名归类；数据恢复入口；隔离试跑 `probe` **不是沙箱**：候选代码以当前用户权限运行，不做恶意代码判定，也不隔离文件系统与进程权限（默认关）。 | [崩溃归因](docs/崩溃归因.md) · [SECURITY](docs/SECURITY.md) |

## 安装

### Web

```sh
# 当前正式版；显式版本号可避开新发布包的 24 小时冷静期
dsh plugin --profile web add dsh-drydock@1.3.2
dsh web
```
想试预发布，用 `@next`（当前 `1.3.2-rc.3`，已发布；也可显式写 `@1.3.2-rc.3`）。1.3.2 是当前正式版；刚发布时可用显式版本号避开 pnpm 的 24 小时新版本冷静期。

### DSH Desktop

先启动一次桌面版以初始化 profile，再从系统托盘**完全退出**；用桌面安装目录自带的 CLI（全局 `dsh` 会拒绝 `--profile desktop`），安装后重新打开桌面版。

```powershell
# DSH 0.3 Desktop 使用已包含官方委托的正式版 1.3.2；安装目录不同就改第一行
$dshCli = "C:\dsh\resources\runtime\cli\bin\dsh.cmd"
& $dshCli plugin --profile desktop add dsh-drydock@1.3.2
```

**选版本与离线包**：DSH 0.3 桌面的官方委托从 1.3.2-rc.1 起，当前正式版 1.3.2 已继承；旧 `desktop` 通道（1.2.3-desktop.1）不含 DSH 0.3。离线 `.tgz` 从 [GitHub Releases](https://github.com/nonentity303/dsh-drydock/releases) 取对应版本。完整对照见 [版本适配](docs/版本适配.md)。

## 文档导航

| 目标 / 问题 | 入口 | 里面有什么 |
| --- | --- | --- |
| 先搞懂它有哪些能力、边界在哪 | [能力总览](docs/能力总览.md) | 能力说明、日常用法、不管什么、故障先看哪里 |
| 安装、升级、回退、离线包 | [INSTALL](docs/INSTALL.md) | Web / 桌面安装、24h 冷静期、自启、卸载与回退 |
| 从旧包升级（0.9.1 之前） | [旧包升级自查](docs/INSTALL.md#legacy-upgrade) | 淘汰原因、移除旧包名与换到新包名的步骤；普通 1.x 用户不用迁移包名 |
| 我的 DSH 版本能用哪版、哪些功能是某版专属 | [版本适配](docs/版本适配.md) | DSH 0.3 / 桌面委托 / 各版本的适配起点与功能索引 |
| 使用桌面版、官方可选包、撤销与场景 | [桌面指南](docs/桌面版.md) | 三个页签、逐步操作、可撤销范围和失败处理 |
| 使用 Web 管理台、卸载、历史、场景 | [USAGE](docs/USAGE.md) | 分区与开关、事务化卸载、市场、兜底页 |
| 兼容要求、平台、Node 与端口 | [COMPATIBILITY](docs/COMPATIBILITY.md) | 环境要求、引擎兼容矩阵、复核范围 |
| 引擎起不来、界面打不开、要彻底清理 | [RESCUE](docs/RESCUE.md) · [LAUNCHER](docs/LAUNCHER.md) | 3081 / 3082 救援流程、退出码与命令行 |
| 具体报错或页面异常 | [FAQ](docs/FAQ.md) | 按症状查原因与处置 |
| 权限、来源信任、写入防护 | [SECURITY](docs/SECURITY.md) | 数据范围、provenance、准入与威胁模型 |
| 自更新、隔离预演与回滚 | [自更新](docs/自更新.md) | 预演门槛、回执、活跃会话检查 |
| 架构、策略、发版、全部文档 | [完整文档索引](docs/README.md) | 按主题分组的 docs 导航与开发入口 |

按任务查到入口后，每篇文档开头都先给摘要和下一步；版本变化见 [CHANGELOG](CHANGELOG.md) 与 [逐版发布说明](docs/releases/)。

## 安全与权限边界

- **只在本机工作**：服务只绑 `127.0.0.1`；无账号、无云端、无遥测。
- **只动本机 profile，不碰凭据与会话正文**：读写限于当前 profile 的 `package.json`、`cordis.patch.yml`、`plugin-manager.json`、`node_modules/`、`vendor/downloads/` 与 `$DSH_HOME/downloads/`，写前留 `.rescue-bak-*` 备份；不读取、不打包、不上传 `.credentials.yaml`（API Key）、`settings.yaml` 或消息正文。唯一例外是自更新前的**只读活跃 turn 探测**：只扫描会话日志的 turn 起止 / `seq` / `time` 元数据，不保留正文、不写入、不外传（详见 [SECURITY](docs/SECURITY.md)）。
- **源与摘要**：默认源包括 npm 官方 `registry.npmjs.org`、GitHub 与 `npmmirror`，registry 版本权威；自定义源默认 `authoritative: false`，只作兜底。`http://` 默认标「明文 · 仅兜底」，要升权威须显式 `authoritative: true` + `allowInsecure: true`。只有 `@deepseek-ai/*` 走 `next`；下载目录安装必须有 `provenance`，缺内容摘要默认拒装。

## 环境与平台

- **系统**：Windows 10/11 已实测；macOS / Linux 目前只有 Node 层实验性 CI，全局根路径与开机自启未实测。
- **运行时**：Node ≥ 22.12（建议 24.x；DSH 0.3 自身要求 `^24.22.3 || >=26.13.1`）+ pnpm。DSH 引擎要求见 [COMPATIBILITY](docs/COMPATIBILITY.md)。
- **端口**：全部只监听回环地址——`3080` 引擎、`3081` 启动器、`3082` 备份救援、`4081` 守护锁。

## 许可证

MIT。补丁持久化机制借鉴 [hrhgit/deepseek-harness-plugin-manager](https://github.com/hrhgit/deepseek-harness-plugin-manager)（MIT）。English: [README.en.md](README.en.md)。
