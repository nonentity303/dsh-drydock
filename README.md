<p align="center"><img src="docs/images/logo.svg" width="88" height="88" alt="DSH 引擎船坞 drydock"></p>

# DSH 引擎船坞（dsh-drydock）

> **引擎的备用船坞：熄火时能靠岸，坏了能修，改错了能退。**
> DSH 起不来时，独立入口仍然在：启动前自检、坏插件隔离、引擎拉起与救援（3081 / 3082），以及一个顺手的插件管理台。官方与插件市场负责「装进来」；船坞负责「装完之后」——**装坏了能撤，引擎崩了能救**。

![dsh](https://img.shields.io/badge/dsh-0.1.7%20~%200.2.x%20%2B%200.3.0--rc.x-blue) ![license](https://img.shields.io/badge/license-MIT-green) ![latest](https://img.shields.io/npm/v/dsh-drydock?label=latest&color=orange) ![desktop](https://img.shields.io/npm/v/dsh-drydock/desktop?label=desktop&color=blue) ![next](https://img.shields.io/npm/v/dsh-drydock/next?label=next&color=lightgrey) ![npm](https://img.shields.io/npm/dt/dsh-drydock) [![dsh-plugin](https://img.shields.io/badge/dsh-plugin-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)

> 社区/本地插件，非 DSH 官方包。npm：`dsh-drydock`（原名 `dsh-plugin-manager-pro`，旧包已挂弃用提示、不删包）· GitHub：[nonentity303/dsh-drydock](https://github.com/nonentity303/dsh-drydock) · 跨平台（Windows 已实测；macOS / Linux 仅 Node 层实验性 CI，全局根路径与开机自启未实测）
>
> **本页对应版本：1.3.1**（本地候选，尚未发布；按正式版口径投 `latest` 通道，发布后成为 `latest`）；当前线上网页 `latest` = **1.3.0**（含 DSH 0.3 适配，web 实测 0.3.0-rc.2 与 0.3.0-rc.5（隔离，含 snapshot/RPC 只读实调），rc.1 未单独实测），网页预发布 `next` = **1.3.1-rc.2**（2026-12-26 已发布），桌面通道预览仍为 **1.2.3-desktop.1**（不含 0.3）。1.3.1 在 1.3.0 的 0.3 适配与 1.3.1-rc 的 INI 策略/探测/adapter 能力分流（见 [docs/策略与配置.md](docs/策略与配置.md)）之上开放**桌面委托**：桌面形态的条目启停/插件更新/用户插件卸载交给官方 `pluginManager` 执行（不跑 pnpm、不改写 profile 清单），0.3.0-rc.5 桌面实测；市场、场景、自更新与一键修复仍未开放。线上 `latest` / `desktop` / `next` 的当前版本以三个实时徽章为准（npm 页面或第三方目录（ADP 等）里的文档快照可能滞后）。刚发布的版本会被 pnpm 的 **24 小时冷静期**（`minimumReleaseAge`）挡住，装不到时请**显式写版本号**（或 `--config.minimumReleaseAge=0`）。通道口径见 [docs/版本与轨道.md](docs/版本与轨道.md)。
>
> ⚠️ **DSH 0.3.0-rc.1 ~ 0.3.0-rc.5 由 1.3.0（`latest`，`1.3.0-rc.3` 起引入）适配**（web 形态实测 0.3.0-rc.2 与 0.3.0-rc.5，rc.1 未单独实测；先装 1.3.0 再升引擎，检查清单见 [docs/FAQ.md](docs/FAQ.md)「0.3 升级前检查清单」）。1.2.x（含 1.2.6）不含 0.3（`engines.dsh` 上界仍 `<0.3.0-0`），0.3 宿主会跳过整个 bundle；0.3 桌面形态自 1.3.1 起经官方 `pluginManager` 委托适配（0.3.0-rc.5 实测）。详见 [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) §六。

## 安装（30 秒）

```sh
# 网页版（正式通道 = npm dist-tag latest；含 DSH 0.3 适配，0.3.0-rc.1 起）——显式版本号不受 24h 冷静期影响
dsh plugin --profile web add dsh-drydock@1.3.0
dsh plugin --profile web add dsh-drydock@1.3.1-rc.2   # 当前 next 预发布；1.3.1 本地候选尚未发布（发布后进 latest），见 docs/releases/1.3.1.md

# 桌面版（官方 DSH Desktop，独立 desktop profile；桌面通道 = npm dist-tag desktop，当前 1.2.3-desktop.1）
#   先启动一次桌面版（初始化 desktop profile）→ 从系统托盘完全退出 → 用桌面版自带 CLI 执行 → 重开
#   Windows 示例（按实际安装位置调整）；全局 dsh 会拒绝 --profile desktop
"%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add dsh-drydock@desktop
# 离线 tgz（从 GitHub Release 下载对应通道的资产；或 npm pack 自建）
dsh plugin --profile web add ./dsh-drydock-1.3.0.tgz
#   桌面离线包：必须用桌面自带 CLI，且用桌面通道资产
"%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add ./dsh-drydock-1.2.3-desktop.1.tgz

# 回退：网页版回上一个正式版 1.2.6（1.x 之间回退同一包名）；桌面版建议先卸载，别直接回退到 1.1.7-desktop.1
dsh plugin --profile web add dsh-drydock@1.2.6

# 重启 web 生效（客户端 bundle 只在引擎启动时加载）
dsh web
```

离线包下载页：[Releases](https://github.com/nonentity303/dsh-drydock/releases) —— 网页正式版选 `v1.3.0` 的 `dsh-drydock-1.3.0.tgz`（预发布 `v1.3.1-rc.2` / `v1.3.1-rc.1` / `v1.3.0-rc.3` 的 rc 资产仍可下载；1.3.1 候选发布后才有 `v1.3.1` 资产）；桌面通道选 Pre-release `v1.2.3-desktop.1` 的 `dsh-drydock-1.2.3-desktop.1.tgz`。

网页版装好后两个入口：**3080 侧边栏「插件管理」**（接管引擎内置插件页）与 **3081 兜底页** `http://127.0.0.1:3081/plugins`（主页设 `http://127.0.0.1:3081/` = 打开即自检 → 修复 → 启动）；桌面版装好后 **官方插件页保留**（drydock 以插件行显示），不再注册侧边栏「插件管理」入口；救援球 🛟 与诊断/救援后端仍在，**点击救援球打开官方右侧栏「快速检查与修复」卡片**（右侧栏不可用时回退 3081 外部控制台）；桌面 profile 下 3081/3082 控制面只读（不启停引擎，应用运行期写操作 409；运行中按进程探测并辅以写锁，探测失败时保守只读），应用完全退出后可离线修复与改插件。1.3.1 起桌面形态的侧边栏「插件管理」显示委托面板：可对已安装条目启停、更新与卸载用户插件（委托官方插件管理器），市场/场景/自更新/一键修复等仍未开放。桌面入口与命令见 [docs/能力总览.md](docs/能力总览.md) §七。

- **不想装进 profile？** `npx dsh-drydock` 起 3081 启动器 · `npx dsh-drydock-boot --repair-only` 命令行自检修复 · `npx dsh-drydock-rescue` 起 3082 备份救援。**它自己怎么升级？** 管理台「预演并更新」先在隔离环境预演、通过才装；或 `npx dsh-drydock-update --check | --fetch | --now | --later`（只认 https + SRI，失败自动回滚）→ [docs/自更新.md](docs/自更新.md)。

## 权限与数据边界（一句话版）

- **只动本机 profile，不碰凭据与会话正文**：读写限于当前 profile 下的 `package.json`、`cordis.patch.yml`、`plugin-manager.json`、`node_modules/`、`vendor/downloads/` 与 `$DSH_HOME/downloads/`（写前留 `.rescue-bak-*` 备份）；不读取/不打包/不上传会话消息正文、`settings.yaml`、`.credentials.yaml`（API Key）；唯一例外是自更新前的只读活跃 turn 探测：只扫描会话日志的 turn 起止 / `seq` / `time` 元数据，不保留正文、不写入、不外传（见 SECURITY 数据表）；无账号、无云端、无遥测；只绑 `127.0.0.1` 回环；自启注册表项仅显式 `--install-autostart` 写入。完整口径见 [docs/SECURITY.md](docs/SECURITY.md)「一、权限与数据范围」。

## 功能总览

| 能力 | 一句话 | 细节 |
| --- | --- | --- |
| **独立救援工具链** | 3081 启动器/兜底页/救援页 + 3082 备份守护跑在独立进程、独立端口，不依赖 Cordis；`verify/fix/start/stop/status` 带退出码 | [RESCUE](docs/RESCUE.md) |
| **更新前预演** | 批量更新先隔离预演再更新：逐个独立 / 组合本批 / 全环境；自更新同样预演通过才给「安装并重启」，失败可回滚。**预演不是沙箱：候选代码以当前用户权限运行** | [自更新](docs/自更新.md) |
| **事务化卸载 / 回滚 / 撤销** | 影响预览 + 体检结论 → 备份 → 卸载 → 逐项验证，失败自动回滚；最近 20 次操作一键撤销，插件组合存为场景 | [USAGE](docs/USAGE.md) |
| **更新源信任模型 + provenance** | registry 权威、自定义源默认兜底；`http://` 源标「明文 · 仅兜底」；仅 `@deepseek-ai/*` 走 `next`；下载目录安装必须对上 provenance | [SECURITY](docs/SECURITY.md) |
| **3081 兜底页 + 看门狗** | 引擎挂了也能启停 / 更新 / 卸载 / 体检 / 重启；连续 2 次不健康自动拉起（你点「停止引擎」它不动手） | [USAGE](docs/USAGE.md) · [RESCUE](docs/RESCUE.md) |
| **运维内核** | `doctor` 回答“我在什么宿主、复核过没有、哪些补丁要重放”；装/更新过复核门禁；`verify` 产出 30 天有效证据 | [兼容门禁](docs/兼容门禁-reviewed-hosts.md) · [补丁清点](docs/补丁清点与升级.md) |
| **桌面版（预览）** | 官方桌面**保留官方插件页**（1.2.3-desktop.1 起按 profile 条件化，web 仍由 drydock 接管）；桌面端只保留救援球与诊断/救援后端，不注册「插件管理」入口、不接管、不自启；1.3.0-rc.3 起救援球打开官方右侧栏「快速检查与修复」卡片、桌面控制面只读（不启停引擎） | [能力总览](docs/能力总览.md) |
| **1.2 救援连续性** | 自启自愈（E2）+ 救援层外置（E1：`~/.dsh` 被删后 3081 仍能起来）+ last-good 快照回滚（A1）+ `/preview` 演习（A2） | [RESCUE](docs/RESCUE.md) |
| **崩溃归因 / 数据恢复 / 隔离试跑** | 崩溃日志按签名归类；备份能力只读探测 + 救援页「数据恢复（外部备份）」入口；隔离试跑 `probe`（默认关，**不是沙箱**：候选代码以当前用户权限运行，不做恶意代码判定；收窄环境变量也不隔离文件系统与进程权限） | [崩溃归因](docs/崩溃归因.md) · [SECURITY](docs/SECURITY.md) |

## 升级自查（0.9.1 之前的老用户）

> ⛔ **0.9.1 之前的 `dsh-plugin-manager-pro`（含 `0.9.1-rc2`）已淘汰**：存在已知供应链风险，Node < 22.14 加载即崩。npm 已挂**强化弃用提示**（不删包，但请勿使用）。

```sh
dsh plugin --profile web remove dsh-plugin-manager-pro   # 移除旧包（保留 profile 备份）
dsh plugin --profile web add dsh-drydock@1.3.0           # 安装唯一推荐入口
dsh web                                                   # 重启生效
```

1.x 之间回退用同一包名；引擎 `>=0.1.7-rc.2 <0.3.0-0` 或 `>=0.3.0-rc.1 <0.4.0-0` 均用 `latest` 1.3.0（0.3.0-rc.2 与 0.3.0-rc.5 web 实测，rc.1 未单独实测；0.3 桌面形态未测）；`next` 当前为 1.3.1-rc.1（已发布），1.3.1-rc.2 是本地候选。详见 [docs/INSTALL.md](docs/INSTALL.md) §十 与 [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md)。

## 入口速查

| 入口 | 地址 | 用途 |
| --- | --- | --- |
| 管理台（3080） | `http://127.0.0.1:3080` → 侧边栏「插件管理」 | 日常入口：看 / 装 / 配 / 卸 / 救引擎 |
| 兜底管理页（3081） | `http://127.0.0.1:3081/plugins` | 引擎不可用时仍可启停 / 更新 / 卸载 / 体检 / 重启 |
| 启动页（3081） | `http://127.0.0.1:3081/` | 打开即自检 → 修复 → 启动（设为浏览器主页最省心） |
| 救援页（3081） | `http://127.0.0.1:3081/rescue` | verify / fix / start / stop / status |
| 救援球 🛟 | 3080 右下角浮动按钮 | 可拖动换位；设置页损坏时的入口；桌面版点击打开官方右侧栏「快速检查与修复」卡片（不可用回退 3081） |

> 引擎内的 `/rescue`（3080）经宿主准入：从应用内（救援球 / 插件页）进入正常，地址栏直开会被 403。引擎起不来请用 3081。桌面版不注册这些引擎内入口，救援球只打开官方右侧栏卡片、`/rescue` 不再是桌面主入口（仍可直达应急），入口与命令见 [docs/能力总览.md](docs/能力总览.md) §七。

## 坏了怎么办

| 症状 | 入口 |
| --- | --- |
| 引擎在跑，但 3080 界面 / 插件页异常 | 3080 右下角 🛟，或从插件页进 `/rescue` |
| 引擎起不来、3080 打不开 | `http://127.0.0.1:3081/`：自检 → 修复 → 启动 |
| 插件被禁用到界面起不来 / 把引擎打挂 | `http://127.0.0.1:3081/plugins` 直接开关、体检、卸载 |
| 想知道各端口状态 / 彻底移除启动器 | `npx dsh-drydock --status` · `npx dsh-drydock --uninstall` |

更多口径见 [docs/RESCUE.md](docs/RESCUE.md) 与 [docs/FAQ.md](docs/FAQ.md)；桌面版入口与命令见 [docs/能力总览.md](docs/能力总览.md) §七。

## 环境与端口

Windows 10/11（已实测）· macOS / Linux（仅 Node 层实验性 CI，未实测）；Node ≥ 22.12（建议 24.x；DSH 0.3 要求 Node `^24.22.3 || >=26.13.1`）；DSH 引擎 `>=0.1.7-rc.2 <0.3.0-0` 或 `>=0.3.0-rc.1 <0.4.0-0`（1.3.0；0.3 实测 0.3.0-rc.2 与 0.3.0-rc.5 web，rc.1 未单独实测；0.3 桌面形态未测）+ pnpm。端口仅监听 `127.0.0.1`：**3080** 引擎 · **3081** 启动器 · **3082** 备份救援 · **4081** 守护锁。详见 [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md)。

## 文档索引

| 文档 | 内容 |
| --- | --- |
| [docs/能力总览.md](docs/能力总览.md) | 五类能力的完整说明、日常怎么用、管什么 / 不管什么、桌面版命令 |
| [docs/INSTALL.md](docs/INSTALL.md) | 安装 / 更新 / 卸载 / 回退 / 离线 tgz / 24h 冷静期 / 开机自启 / 从旧包升级 / **桌面版安装** |
| [docs/USAGE.md](docs/USAGE.md) | 管理台分区模型与页签、事务化卸载、操作历史、场景方案、插件市场、兜底页 |
| [docs/SECURITY.md](docs/SECURITY.md) | 信任模型、下载 provenance、写接口防护、救援路由准入、威胁模型 |
| [docs/RESCUE.md](docs/RESCUE.md) | 独立救援工具链、救援流程速查、3081 API、工作原理、3082 |
| [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) | 环境要求、引擎兼容矩阵、平台与端口 |
| [docs/自更新.md](docs/自更新.md) | 自更新链路、预演（隔离装一遍 + 起一遍）、门禁与回滚 |
| [CHANGELOG.md](CHANGELOG.md) · [docs/releases/](docs/releases/) | **完整版本历史**与逐版发布说明（1.1.0 / 1.1.4 等旧版细节都在这里） |
| [docs/README.md](docs/README.md) | 全部文档索引（含运维内核、发布流程、证据 schema） |

## 许可证

MIT。补丁持久化机制借鉴 [hrhgit/deepseek-harness-plugin-manager](https://github.com/hrhgit/deepseek-harness-plugin-manager)（MIT）。

English: [README.en.md](README.en.md)（精简入口）。
