# 文档索引（按任务找，而不是按文件名猜）

> 一句话：**引擎熄火了，船坞还亮着灯。** 这份索引按「你现在想做什么」组织：
> 先看 30 秒选择器，再进对应的手册；不确定就先读 [能力总览](能力总览.md)。
>
> 口径：**README（仓库根）只做入口**；细节都在 `docs/`。版本以徽章 / `status.json` 为准，历史快照只作参考。

## 1. 30 秒选择器

| 你现在想做什么 | 先读 | 读完能做什么 |
|---|---|---|
| 第一次安装 / 升级 / 回退 / 换机器 | [INSTALL.md](INSTALL.md) | 用 `dsh plugin` 把 dsh-drydock 装进 web 或 desktop profile（desktop 用**桌面版自带 CLI**；全局 `dsh` 会拒绝 `--profile desktop`）；知道 24h 冷静期、重启生效、离线 tgz |
| 日常使用：开关插件、更新、卸载、市场 | [USAGE.md](USAGE.md) | 用 3080 管理台与 3081 兜底页完成全部日常操作 |
| 引擎起不来 / 界面打不开 / 插件把引擎打挂 | [RESCUE.md](RESCUE.md) | 用 3081 / 3082 / 救援球做检查、修复、启动、回滚；知道退出码与端口分工 |
| 担心安全与权限：它读了什么、发到哪 | [SECURITY.md](SECURITY.md) | 逐项权限、信任模型、provenance、写接口防护、1.2.0 新能力边界 |
| 排错：某个报错 / 某个页面不对 | [FAQ.md](FAQ.md) | 按症状查原因与处置；查不到就去 `doctor` 报告 |
| 看到崩溃日志，想知道属于哪类 | [崩溃归因.md](崩溃归因.md) | 按签名查崩溃阶段、根因、处置与对应 drydock 能力（只收真实样例验证过的条目） |
| 想让它自己升级（预演 / 回执 / 回滚） | [自更新.md](自更新.md) | 用 `--check/--fetch/--now/--later/--rollback`；知道活跃 turn 与 shadow 预演的门槛 |
| 想知道它管什么、不管什么、和 dshmarket 的边界 | [能力总览.md](能力总览.md) | 五类能力、桌面版命令、日常用法、明确的不做清单 |
| 兼容性 / 平台 / 端口 / Node 版本 | [COMPATIBILITY.md](COMPATIBILITY.md) | 端口表、引擎兼容矩阵、平台限制、包内容 |
| 了解 CI 矩阵 / 本地 33080 真引擎 smoke / 怎么读报告 | [CI矩阵与实测环境.md](CI矩阵与实测环境.md) | Windows/Linux/macOS × DSH 0.2/0.3 的分层 CI、33080 验收命令、ci-report 读法与真实桌面边界 |
| 命令行所有入口与退出码 | [LAUNCHER.md](LAUNCHER.md) | 三个 bin 的完整命令、`--uninstall` 闭环、自启、`health.log`、故障排查 |
| 改代码 / 看懂内部结构 | [ARCHITECTURE.md](ARCHITECTURE.md) | 三进程模型、分区与槽位、侧车、文件地图、救援数据流 |
| 发版 / 多通道 / 门禁 / 回滚 | [RELEASING.md](RELEASING.md) · [版本与轨道.md](版本与轨道.md) | 版本号、打包、CI OIDC / attestation、三条发布通道 |
| 桌面版（官方 Electron / 社区客户端） | [宿主描述与桌面消歧.md](宿主描述与桌面消歧.md) · [环境自适应与剥离.md](环境自适应与剥离.md) | 官方与社区同名消歧、首启探测、能力门控、模块剥离 |
| 兼容门禁 / 补丁清点 | [兼容门禁-reviewed-hosts.md](兼容门禁-reviewed-hosts.md) · [补丁清点与升级.md](补丁清点与升级.md) | 宿主复核表 30 天过期、安装门禁；升级后补丁失效清单与重放 |
| 证据 schema / 证据样例 | [../schema/README.md](../schema/README.md) · [../evidence/README.md](../evidence/README.md) | evidence / matrix / badge 的字段、30 天 TTL 与生成命令 |

## 2. 能力与机制（按机制）

| 机制 | 文档 |
|---|---|
| 独立救援工具链（3081 启动器 / 3082 守护 / 救援页 / `/preview` 演习 / 数据恢复入口） | [RESCUE.md](RESCUE.md) |
| 插件页分区、槽位契约、开关持久化、侧车 | [ARCHITECTURE.md](ARCHITECTURE.md) · [USAGE.md](USAGE.md) |
| 更新源信任模型、下载 provenance、写接口防护 | [SECURITY.md](SECURITY.md) |
| 自更新（权威源 + SRI + shadow 预演 + 回执） | [自更新.md](自更新.md) |
| 崩溃归因（doctor `crashAttribution`）与 preset 悬空 | [崩溃归因.md](崩溃归因.md) |
| `doctor` 报告、兼容门禁、补丁清点 | [兼容门禁-reviewed-hosts.md](兼容门禁-reviewed-hosts.md) · [补丁清点与升级.md](补丁清点与升级.md) |
| 桌面形态能力门控 / 模块剥离 | [环境自适应与剥离.md](环境自适应与剥离.md) · [宿主描述与桌面消歧.md](宿主描述与桌面消歧.md) |
| **1.3.1 策略与能力分流（INI / 探测 / drydock-policy）** | [策略与配置.md](策略与配置.md) |
| **1.3.2 桌面委托（包安装 / 自更新 / 安全救援）** | [策略与配置.md](策略与配置.md) · [releases/1.3.2-rc.2.md](releases/1.3.2-rc.2.md) |

## 3. 开发与发布

| 主题 | 文档 |
|---|---|
| 目录与文件职责、进程/端口、数据落地 | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 版本号规则与三条发布通道 | [版本与轨道.md](版本与轨道.md) |
| 构建、打包、CI OIDC、attestation、发布核对表 | [RELEASING.md](RELEASING.md) |
| 兼容矩阵（引擎版本 × 平台） | [COMPATIBILITY.md](COMPATIBILITY.md) |
| CI 矩阵与本地实测 / 报告阅读 | [CI矩阵与实测环境.md](CI矩阵与实测环境.md) |
| 1.3.x 版本目标与大方针（临时） | [1.3.x版本目标与大方针.md](1.3.x版本目标与大方针.md)（**1.3.x 全部更新完成后删除**） |
| 证据生成与校验（`drydock-verify` / `matrix` / `badge`） | [../schema/README.md](../schema/README.md) · [../evidence/README.md](../evidence/README.md) |

## 4. 历史与归档（只作参考，不代表当前实现）

| 位置 | 内容 |
|---|---|
| [archive/README-v0.9.1-full.md](archive/README-v0.9.1-full.md) | v0.9.1 时代的完整手册存档（能力对比 / 兼容矩阵 / 故障排查） |
| [releases/](releases/) | 每个版本的发布说明（含历史 `RELEASE_NOTES_*` 与 0.9.0 装机验收报告）；`CHANGELOG.md` 由脚本汇总 |
| [bench/停机预算基线-2026-12-03.md](bench/停机预算基线-2026-12-03.md) | 停机预算基线（n=3，不是 SLA） |
| [images/](images/) | README / 文档用图（不进 npm 包） |
| [dev-notes/README.md](dev-notes/README.md) | 开发笔记目录说明；工作区内部 `dev-docs/`（不随仓库分发）的历史出处说明 |

> 0.9.x 的审计报告、1.0.0-rc.2 审查快照、1.1.0 桌面移植设计稿与 1.0.0 发布清单已移出仓库（留在工作区归档），避免把历史当现状。

## 5. 仓库根入口与常用命令

- 中文入口：[README.md](../README.md) · 英文入口：[README.en.md](../README.en.md) · 版本历史：[CHANGELOG.md](../CHANGELOG.md)
- 插件本体（host）：`lib/index.js`；客户端 UI：`src/client.jsx` → 构建产物 `lib/client.js`
- 救援工具链：`bin/open-boot.mjs` / `bin/dsh-boot.mjs` / `bin/rescue-daemon.mjs`（共享 `lib/preflight.mjs` / `lib/enginectl.mjs`）

```sh
npm ci                 # 依赖树来自 lockfile
node build.mjs         # src/client.jsx -> lib/client.js（可复现）
node test/test-bundle.mjs   # 构建产物契约
npm test               # 全量契约/单元/集成（离线）
```

## 1.3.2-rc.2（预发布，已发布 npm `next`）

[变更](releases/1.3.2-rc.2.md) —— 1.3.2 桌面功能主干（P7 核心）补齐：桌面包安装委托（`inspectInstall` / `installBundle` / `cancelInstall`，构建脚本待批准须显式确认后重试）、桌面自更新委托（`selfUpdate` 开放；桌面跟核心 `latest`；「现在」走官方 `updateBundle('dsh-drydock', version)`，仅 registry 来源；失败由官方恢复旧版）、桌面安全救援（`repair` 开放；`fixProfile` / `repairHarness` 只经官方停用坏 bundle / 失败条目，`restartHarness` 只给手动重启指引；不写文件、不 spawn pnpm、不杀/拉 Electron）。已发布 npm `next`（预发布；`latest` 仍为 1.3.1），GitHub Release `v1.3.2-rc.2` 附同字节 tgz。市场 / 场景属 1.3.3。

## 1.3.2-rc.1（预发布候选，只投 `next`）

[变更](releases/1.3.2-rc.1.md) —— 1.3.2 桌面功能主干（P7 核心）的首个候选：修复 1.3.1 桌面委托主页面漏注册（侧边栏用自有 `drydock-plugins` id + `main` key 追加「插件管理」，不占官方 `plugins`；首帧加载占位），并恢复版本/文档与方针一致（1.3.1 = 策略与能力分流）。委托范围限启停/更新/卸载/官方 bundle 开关与版本豁免（当时尚未包含包安装、自更新、桌面安全救援；三项已在 1.3.2-rc.2 补齐）。

## 1.3.1（已发布 `latest`，2026-12-27）

[变更](releases/1.3.1.md) —— 策略与能力分流正式版（P2 INI + P3 探测/adapter）：DSH 0.3 web 适配沿用 1.3.0，桌面只读基线；该版本误带了 1.3.2 的部分委托后端，但桌面委托主页面未注册（实际不可达），已在 1.3.2-rc.1 修复并加更正说明。`desktop` 通道保持 1.2.3-desktop.1。

## 1.3.1-rc.2（本地候选，未发布）

[变更](releases/1.3.1-rc.2.md) —— 在 rc.1 上修复浏览器自动翻译引发的 `removeChild`，移除正常模式管理台顶部的策略调试卡片，并为更新/卸载/重启等写操作加入实时 Agent 会话等待与强制打断；确认后只投 `next`，`latest` 与 `desktop` 不变。

## 1.3.1-rc.1（预发布候选）

[变更](releases/1.3.1-rc.1.md) · [策略与配置](策略与配置.md) —— 只投 `next`（后已被 1.3.1 正式版取代），`latest` 当时仍 1.3.0；桌面适配留到 1.3.2。
