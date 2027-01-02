# 文档导航

> **摘要**：dsh-drydock 在官方插件页之外，补上「装好之后」的管理与救援：可预演、可回滚、引擎起不来时还能修。

## 先读：能力总览

第一次来，先看 [能力总览.md](能力总览.md)：30 秒知道它是什么、有哪些能力、不管什么，再按下面的目标表挑一篇。它放在最前面，是因为版本会变，通用能力与边界先弄懂最省时间。根 [README](../README.md) 只保留通用能力、安装、安全边界和这份文档导航的入口。

## 按你现在想做什么找

| 你现在想…… | 先读这篇 | 读完能做什么 |
| --- | --- | --- |
| 想知道它整体能干什么、不干什么 | [能力总览.md](能力总览.md) | 30 秒摘要、能力边界、日常路径与故障先看哪里 |
| 先确认 DSH 版本能用哪版、哪些能力是某版专属 | [版本适配.md](版本适配.md) | 看不懂「桌面委托」「1.3.2」分别属于哪版时先看这里；含版本专属功能索引 |
| 第一次安装、升级、回退或换机器 | [INSTALL.md](INSTALL.md) | 选对 Web / 桌面和正式 / 预发布通道；用 `dsh plugin` 安装；避开冷静期等常见坑 |
| 从 0.9.1 之前的旧包升级（原 README 的升级自查） | [INSTALL.md · 第十节](INSTALL.md#legacy-upgrade) | 旧包已淘汰：移除旧包名、换到 dsh-drydock；普通 1.x 用户无需迁移 |
| 用 Web 管理台启停、更新、卸载插件 | [USAGE.md](USAGE.md) | 认清分区、按钮与预览；了解事务化卸载、历史、场景与兜底页 |
| 用桌面官方委托页、官方可选包、撤销与场景 | [桌面版.md](桌面版.md) | 认全三个页签；按步骤安装 / 回退 / 管场景，知道哪些操作可撤销 |
| 引擎起不来、插件把引擎打挂或要彻底清理启动器 | [RESCUE.md](RESCUE.md) | 用 3081 / 3082 / 救援球检查、修复、启动与回滚；知道退出码 |
| 遇到具体报错或页面不对 | [FAQ.md](FAQ.md) | 按症状找到可能原因与处置；知道哪些情况需要带证据来问 |
| 关心读了什么、发到哪、更新是否可信 | [SECURITY.md](SECURITY.md) | 权限数据范围、来源权威与兜底、下载 provenance、写入防护 |
| 想安全更新插件或管理器自身 | [自更新.md](自更新.md) | 预演流程、通过门槛、回滚与桌面 `updateBundle` 的差异 |
| 看兼容版本、平台与端口 | [COMPATIBILITY.md](COMPATIBILITY.md) | 引擎与 Node 要求、平台边界、端口与实测范围 |
| 追查崩溃属于哪一类 | [崩溃归因.md](崩溃归因.md) | 按已确认签名看崩溃阶段、原因与应对 |

## 当前版本状态

- **当前版本：1.3.2（正式版，2027-01-02 已发布到 `latest`）**，在 rc.1~rc.3 的桌面功能主干上包含 issue #28/#29 修复、Web 全部插件页 bundle 卡片 / 折叠菜单与卸载隔离预演，并修复摘要语言、3081 启动器身份校验与隐藏预演 / 自身版本 / 场景撤销三项问题。适配与专属功能见 [版本适配](版本适配.md)，逐版细节见 [1.3.2 发布说明](releases/1.3.2.md)，历史预发布见 [rc.3 发布说明](releases/1.3.2-rc.3.md)。
- **线上通道**：`latest = 1.3.2`，`next = 1.3.2-rc.3`，`desktop = 1.2.3-desktop.1`。规则与实时状态见 [版本与轨道](版本与轨道.md)。
- **版本历史**：[CHANGELOG](../CHANGELOG.md) 汇总全部版本；[releases/](releases/) 一版一份。本文不重复罗列发布摘要。

## 维护、设计与发布

| 主题 | 入口 | 说明 |
| --- | --- | --- |
| 命令行、退出码与清理 | [LAUNCHER.md](LAUNCHER.md) | 三个 bin 的完整命令、自启、日志与故障排查 |
| 内部结构、进程和文件地图 | [ARCHITECTURE.md](ARCHITECTURE.md) | 三进程模型、槽位、侧车、数据流 |
| 桌面能力如何判定与委托 | [策略与配置.md](策略与配置.md) | 策略档位、INI、适配器、桌面委托方法和能力门控 |
| 版本号、通道与发版 | [版本与轨道.md](版本与轨道.md) · [RELEASING.md](RELEASING.md) | 何时升版、三条发布通道、构建、CI 与回滚 |
| CI 矩阵与本地实测 | [CI矩阵与实测环境.md](CI矩阵与实测环境.md) | 平台 × 引擎的分层验证、33080 验收与报告读法 |
| 宿主识别与桌面适配 | [宿主描述与桌面消歧.md](宿主描述与桌面消歧.md) · [环境自适应与剥离.md](环境自适应与剥离.md) | 官方 / 社区宿主区分、首启探测与模块剥离 |
| 兼容门禁与本地补丁 | [兼容门禁-reviewed-hosts.md](兼容门禁-reviewed-hosts.md) · [补丁清点与升级.md](补丁清点与升级.md) | 宿主复核有效期、安装门禁、升级后补丁重放 |
| 证据与报告格式 | [schema/README.md](../schema/README.md) · [evidence/README.md](../evidence/README.md) | 机器可读证据的字段、TTL 与生成命令 |
| 1.3.x 阶段目标 | [1.3.x版本目标与大方针.md](1.3.x版本目标与大方针.md) | 功能车次与阶段边界；全部更新完成后移除 |

## 开发速查

```sh
npm ci                              # 从 lockfile 装依赖
node build.mjs                      # src/client.jsx -> lib/client.js
node test/test-bundle.mjs           # 构建产物契约
npm test                            # 全量离线契约 / 单元 / 集成
node tools/dev/gen-changelog.mjs --check   # CHANGELOG 与 releases 一致
```

- 代码地图：宿主 `lib/index.js`；客户端 `src/client.jsx` → `lib/client.js`；救援入口 `bin/open-boot.mjs` / `bin/dsh-boot.mjs` / `bin/rescue-daemon.mjs`。
- 改 README 或版本口径前先看根 [README](../README.md) 与发布说明格式；文档对外只描述已确认事实。

## 历史与归档

| 位置 | 内容 |
| --- | --- |
| [releases/](releases/) | 每个版本的发布说明；含旧版 `RELEASE_NOTES_*` 与历史验收报告 |
| [archive/README-v0.9.1-full.md](archive/README-v0.9.1-full.md) | v0.9.1 时代完整手册，仅作存档，不代表当前实现 |
| [bench/停机预算基线-2026-12-03.md](bench/停机预算基线-2026-12-03.md) | 停机预算基线（样本 n=3，不是 SLA） |
| [images/](images/) | 文档图片；部分为 1.3.0 / 更早版本截图，每张图旁注明拍摄时期 |
| [dev-notes/README.md](dev-notes/README.md) | 开发笔记说明与工作区内部资料的出处 |
