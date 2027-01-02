# 独立救援工具链（docs/RESCUE.md）

> **状态注记（2027-01-02）**：1.3.2 正式版已发布到 npm `latest`。下文仍出现的 r2/r4/r5、最终候选、`latest = 1.3.1` 或 855491 B 旧指纹等为发布前的历史候选记录；最终发布物以 [1.3.2 发布说明](releases/1.3.2.md) 与 registry 为准。

> 适用版本：**dsh-drydock 1.3.2**（**正式版 1.3.2（2027-01-02 已发布到 latest）**；线上 `latest` = 1.3.1、`next` = 1.3.2-rc.3；桌面通道预览 1.2.3-desktop.1）。独立救援工具链口径沿用 1.3.0；1.3.2 的增量是桌面委托下的安全救援（rc.2 引入，见 §五；rc.3 新增桌面官方可选包页签、操作历史 / 一键撤销、场景方案，不改变安全救援口径，见 [策略与配置.md](策略与配置.md)；1.3.2 相对 rc.3 新增 issue #28/#29 修复——含进程树回收与看门狗维护窗口——以及卸载隔离预演（L1 单测通过；r4 定向 `test-mod-cards-ui` 111/111、`test-mod-cards` 16/16、`test-mod-bundle-owners` 10/10、`test-launcher-identity` 12/12 通过（r5 仅 README 文本更新、代码相同）（A 搜索含 `descriptionFull`、B `summaryHasMore` 才显示摘要按钮已收紧）；r4 全量 `npm test` 103 段 EXIT=0（286s，2027-01-01 16:00:39–16:05:26，5858 行，全链到底；r5 仅 README 文本更新、代码/测试字节相同）；过渡候选 r2 的 321s 全量与 25/25 隔离 / gate-check 证据仅历史，不是最终；隔离实测发现并修复卸载预演误传 install-only 参数；旧 `0a9f` / r2(4d1f) 均被替代；r5 最终候选 855491 B / 86 files / SHA-256 `012D3CF6…` 已完成本地验收（未安装到 live 3081）））。核心卖点一句话：**引擎不可用时，宿主编排的恢复界面（含插件市场内建的恢复面板）能力受限；本工具的差异是进程级的**——救援链跑在独立进程、独立端口，不依赖主引擎是否活着。

## 一、三个工具

| 工具 | 用途 | 用法 |
| --- | --- | --- |
| `bin/open-boot.mjs` | **唯一网页入口 + 常驻守护**（3081）：`/` 是「打开即启动」页；**`/plugins` 是兜底管理页**；`/rescue` 是救援页。设为浏览器主页即「打开即启动」。平时完全隐藏，只有引擎需要拉起时才弹一个可见启动窗口（`--no-window` 可关）。健康判定 = HTTP 握手 + 身份指纹；写接口带 Origin + 每进程令牌防护；`--uninstall` 一键清理（退出码 0/1/2，2 = 归属未确认时不动任何进程） | `npx dsh-drydock` |
| `bin/rescue-daemon.mjs` | **独立备份救援守护**（默认端口 **3082**）：自包含中文救援页 + `verify/fix/start/stop/status` API，不依赖主引擎。**不与 3081 抢端口**（被占时明确报错退出，不静默漂移） | `npx dsh-drydock-rescue`（默认 3082） |
| `bin/dsh-boot.mjs` / `.cmd` | **Steam 式启动序列**：verify → 自动隔离坏插件 → 启动 → 健康等待。`--repair-only` 只自检 + 修复不启动；退出码 0=就绪 / 1=启动失败 / 2=修复未完成；启动即失败会**立即返回**并打印日志绝对路径 | `npx dsh-drydock-boot`（Windows 双击：**包内** `bin\dsh-boot.cmd`） |

装好后三个命令来自 `package.json` 的 `bin` 字段（`dsh-drydock` / `dsh-drydock-boot` / `dsh-drydock-rescue`）；不安装也能用 `npx`，或直接跑包内文件（路径与 cwd 无关）：

```sh
node "$DSH_HOME/profiles/web/node_modules/dsh-drydock/bin/open-boot.mjs" --status
```

共享模块：`lib/preflight.mjs`（独立自检 / 修复，与宿主 `verifyProfile` / `fixProfile` 同源逻辑）、`lib/enginectl.mjs`（引擎探测 / 启动 / 停止 / pid 管理 + 写接口防护）。

## 二、常驻与开机自启

| 命令 | 作用 |
| --- | --- |
| `npx dsh-drydock --supervise [--interval 60] [--heartbeat-min 10]` | **常驻守护**：静默确保 3081 有服务；锁端口（`port+1000`）单实例；只有 HTTP 握手失败才拉起，绝不误杀健康实例。四类日志行（状态变化 / 心跳 / 退出 / 未捕获异常）写入 `profile/open-boot-supervisor.log` |
| `npx dsh-drydock --ensure` | 一次性确保 3081（桌面快捷方式用，退出码 0/1） |
| `npx dsh-drydock --status` | **状态自检 + 健康留痕**：启动器（握手 + 身份）/ 守护（锁端口归属）/ 引擎（3080 握手）/ PID 文件 / cwd / 日志与最后心跳；退出码 0 = 启动器健康；端口属于别人时报告占用 pid。每次追加一行 `profile/health.log`（保留 7 天 / 1000 行） |
| `npx dsh-drydock --install-autostart [--external-dir <dir>]` | **写开机自启**（Windows）：HKCU `Run\DSHWebFront` + `open-boot-autostart.vbs`（登录静默常驻）与 `open-boot-ui.vbs`（确保 3081 后打开浏览器）。包装脚本正文纯 ASCII 并自解析路径，中文用户名 / 含空格路径不乱码。**1.2.0 E1**：同时把最小运行集复制到外置根（默认 `%LOCALAPPDATA%\dsh-drydock\<version>\`，`--external-dir` 覆盖），Run 键指向**外置** `.vbs` —— `~/.dsh` 整个被删后 3081 仍能起来 |
| `npx dsh-drydock --uninstall-autostart` / `--autostart-status` | 移除自启 / 查看状态（shim 是否存在、守护是否存活、端口是否属于本启动器；1.2.0 起还报 `external=ok|missing|stale` 与 `externalVersion`）；未安装时**幂等**（退出码 0）。`--uninstall-autostart` 会写墓碑 `autostart.disabled`，**之后不会被自愈复活** |
| `npx dsh-drydock --supervise ...` | 1.2.0 E2：每个心跳做三项自启校验（Run 键 / `.vbs` 且能解析出 open-boot.mjs / 锁端口归属），任一失败**进程内**重建自启，并在 `health.log` 记 `autostart-repaired`；30 分钟同因防抖、连续失败 3 次停止告警；从没装过自启的 profile 不会被擅自安装 |
| `npx dsh-drydock --uninstall` | **卸载闭环**：三重归属校验停守护（pid 文件 + 锁端口 `port+1000` + 进程镜像；拒绝并绝不动别的进程）→ 删 **所有** `DSHWeb*` Run 值（含历史 `DSHWebRescue`）→ 删两个 `.vbs` shim → 清 `.open-boot.pid`（**日志保留**）。退出码 **0** 完成（含确认「无可清理」）/ **1** 出错 / **2** **归属未确认**（探测不可用：不动任何进程、保留 pid，绝不谎报完成）。引擎 3080 不动。管理器卸载自身前会自动调用它 |
| `npx dsh-drydock --help` / `npx dsh-drydock-boot --help` | 显示用法（未知参数会报错，不再被静默忽略） |

> 完整命令 / 退出码表、`--uninstall` 四步与排错表见 [LAUNCHER.md](LAUNCHER.md) §4；端口分工见 [COMPATIBILITY.md](COMPATIBILITY.md)。

## 三、健康判定与「停引擎」的安全性

- **就绪 = HTTP 握手成功且响应带 dsh 身份指纹**；裸 TCP 监听器一律判不健康。3080 / 3081 / 3082 被别的程序占用时，工具**明确报错而不是假装就绪**，也绝不静默换端口。
- `stopEngine()` 前三重校验（pid 存活 / 进程镜像 / 端口归属），不过一律拒绝；救援页提供「强制停止」（`POST /api/stop {"force":true}`）。
- PID 文件均为 JSON：`profile/.rescue-daemon.pid`（引擎）/ `.open-boot.pid`（启动器）。
- **工作目录**：引擎与启动器使用**稳定 cwd**（默认用户主目录；`--cwd <dir>` 或 `DSH_ENGINE_CWD` 覆盖）。早期版本把 cwd 放在包内，自更新 / 卸载时锁住目录（`ERR_PNPM_EPERM`）。
- ⚠️ **实现注意**：自启包装脚本一律「wscript → node」，不用隐藏 PowerShell（会被部分杀软误判删除）；守护拉起引擎时刻意不加 `windowsHide`。

## 四、救援流程速查

| 症状 | 入口 |
| --- | --- |
| 引擎在跑，但 3080 界面 / 插件页异常 | 3080 右下角 🛟 救援球，或从插件页进入 `http://127.0.0.1:3080/rescue`；桌面版点击 🛟 打开官方右侧栏「快速检查与修复」卡片（右侧栏不可用回退 3081 外部控制台） |
| 引擎起不来、3080 打不开 | `http://127.0.0.1:3081/`：自检 → 修复 → 启动 → 跳转带 token 的入口 URL |
| 插件被禁用到界面起不来 | `http://127.0.0.1:3081/plugins` 直接 toggle（该页不依赖引擎） |
| 某个插件把引擎打挂 | 3081 `/plugins` → mod 体检看 verdict → 禁用观察或卸载（带备份与验证） |
| 卸载 / 更新被引擎占用 | 拒绝硬删并引导：先禁用 → 重启引擎 → 再操作 |
| 需要独立于 3081 的备份救援入口 | `npx dsh-drydock-rescue`（默认 3082，不抢端口） |
| 想知道 3080/3081/3082/4081 到底什么状态 | `npx dsh-drydock --status`（并追加一条 `health.log` 留痕） |
| 命令行一键自检 + 启动 | `npx dsh-drydock-boot`（启动）或 `npx dsh-drydock-boot --repair-only`（只自检 + 修复） |
| 彻底移除启动器 | `npx dsh-drydock --uninstall`（退出码 2 = 归属未确认：不动任何进程） |
| **想先看「救援页长什么样」但不想动配置** | `http://127.0.0.1:3081/preview`（1.2.0 A2 演习模式：只读检查 + 修复计划 dry-run，底部写操作 409、**不落盘**；`?apply=1` 不能绕过） |
| **恢复后 3081 起不来**（自启还在、`~/.dsh` 已恢复） | 1.2.0 E2 会在 ≤1 个心跳内自动重建；`--autostart-status` 看 `autostart-repaired` 记录；墓碑存在时先 `--install-autostart` |
| **整份 `~/.dsh` 被删 / 被破坏** | 1.2.0 E1：外置根 `%LOCALAPPDATA%\dsh-drydock\<version>\open-boot-autostart.vbs` 仍可拉起 3081；恢复数据用外部备份插件（`E:\DSH-Backups` 等），救援页「数据恢复（外部备份）」区块只负责拉起它的恢复程序 |
| **想知道「上一次真正跑通的配置」** | `npx dsh-drydock-last-good --status` / `--diff` / `--rollback --yes`（1.2.0 A1；只认健康 + 稳定 + 无崩溃签名的启动，回滚前自动留 `pre-rollback-<ts>`） |

排错顺序建议：① 开 `http://127.0.0.1:3081/` →「检查 → 修复 → 启动」；② `npx dsh-drydock-boot --repair-only` 看隔离清单；③ `npx dsh-drydock --status` 看启动器 / 守护 / 引擎真实状态与最后一条 `health.log`；④ 交互式启动 `npx dsh-drydock-boot`。

## 五、救援与自动隔离能力（3080 内）

- **独立救援页 `/rescue`**：自包含 HTML 直连宿主网关，UI 全坏仍可诊断 / 隔离 / 一键修复 / 重启 / 卸载。
- **宿主准入**：引擎内 `/rescue` 与 `/plugins-launcher` 走 `ctx.connection.requestRejection`（未认证 401 / Host・Origin 不符 403 / 判定异常 fail-closed 403）；从应用内进入正常，地址栏直开会被 403 拒绝。详见 [SECURITY.md](SECURITY.md) §4.4。
- **DSH 0.3 上的鉴权（0.3.0-rc.2 实测）**：0.3 改为登录鉴权——`/rescue` 未登录返回 401（unauthorized），登录引擎后带 `dsh-auth-*` cookie 返回 200；`/plugins-launcher` 同样未登录 401、登录后 200（0.3 会话实测）。**3081 的独立救援页 `/rescue` 与 `/plugins` 不受影响**（独立进程），引擎起不来或未登录时照常用 3081。
- **浮动救援球**：右下角 🛟，可拖动换位（位置记忆），设置页损坏时的入口。
- **桌面版入口（1.3.0-rc.3 起）**：保留悬浮球与拖动；点击改为打开官方右侧栏「快速检查与修复」卡片（复用 `RescuePanel`），右侧栏不可用时回退 `http://127.0.0.1:3081/` 外部控制台；`/rescue` 不再作为桌面主入口（仍可直达应急）；web 端不回归。注意：桌面不会自动启动 3081/3082，当前右侧栏的 mod 体检入口仍会尝试打开 3081（见已知限制第 7 条）。
- **桌面控制面只读（1.3.0-rc.3 起）**：`profiles/desktop` 下 3081/3082 不启动、不停止、不重启引擎（409 `desktop-managed`）；桌面应用运行中（按进程探测；探测失败按只读保守处理）或 `profiles/desktop/lock` 存在时，修复/插件增删改/更新等写操作只读（409 `desktop-locked`），应用完全退出后可离线修复与改插件；只读诊断/verify/preview 保留；web 行为不变。
- **自动隔离**：可选开关（**默认关**），只隔离**连续失败达阈值**的插件；界面骨架与基础设施条目在保护集内，永不自动禁用。
- **启动前自检**：`verifyProfile` / `fixProfile`——坏 bundle 会在启动阶段拖垮引擎，一键检查与隔离修复。
- **运行期失败条目自动隔离**：启动失败后自动**解析启动日志 → 隔离失败条目 → 重试**；隔离行带备份可逆（3081 的「重启引擎」也会执行一次）。
- **桌面委托下的安全救援（1.3.2-rc.2，`mode=delegated`）**：`repair` 能力开放（`rescue=off` 仍关闭；`engine` / `local` 仍拒绝）。右侧栏「快速检查与修复」在委托模式开放三个安全入口：
  - **安全修复（`fixProfile`）**：先只读 verify；对解析失败的坏 bundle 经官方 `pluginManager.setBundleEnabled(name, false)` 停用（不是 remove；drydock 不写 `package.json`），动作记「disable-bundle（官方委托）」。`cordis.patch.yml` 损坏属文件层问题：drydock 不做任何文件写，只给出人工/离线修复指引（退出应用后跑 `dsh-drydock-boot --repair-only`）。最后重新 verify，`ok` 以最终校验为准（残留问题 → `ok:false`）。
  - **隔离失败条目（`repairHarness`）**：按 `diagnose()` 的失败条目，经官方 `setPluginEnabled(name, false)` 停用；`RESCUE_NEVER` 保护集内条目永不自动停用；不写 reset-toggles 文件、不直接写补丁文件。
  - **重启指引（`restartHarness`）**：不再返回 `desktop` 拒绝，但也不 spawn、不退出、不拉起 Electron —— 返回 `accepted:false` 与提示：桌面应用由 DSH 托管，请从系统托盘退出后重新打开 DSH 桌面版（drydock 不会结束或拉起 Electron）。
  - **仍不开放**：自动隔离开关、下载目录、`setRescueConfig`、更新源 / 市场入口。桌面 profile 的 3081/3082 控制面仍只读（见下方已知限制 5）；这里的写入口只指应用内经官方 `pluginManager` 委托的安全动作。
  - **开关收紧**：`rescue=off` 时 `repair` 主题关闭（`fixProfile` / `repairHarness` 被拒）且 `quarantine` 关闭，但 `restartHarness` 走 `delegate` 门控、不重复断言 `engine`（桌面分支只返回手动重启指引），**手动重启指引仍可用**；`packages=off` 时 `delegate='disabled'`，`fixProfile` / `repairHarness` / `restartHarness` 与 `installBundle` 一并被拒。
  - **验证边界**：0.3.0-rc.5 桌面（隔离 profile）实测过 rc.1 委托后端与 rc.2 的 `verifyProfile` → `fixProfile`（注入不存在的 bundle）→ `verifyProfile` ok；`repairHarness` / `restartHarness` 的真实桌面流程、真实 Electron 窗口人工点击 / 重启未验收（`repairHarness` / `restartHarness` 仅由宿主夹具 / 离线测试覆盖）；0.2.2-rc.5 桌面未测。

![维护 → 救砖：诊断中心](images/pm-maintenance-rescue.png)

<sub>**图 1** · 维护页签的「诊断中心」实拍：一键修复引擎 / 重启引擎 / 启动前自检 / 失败插件自动隔离。源图：`docs/images/pm-maintenance-rescue.png`。</sub>

## 六、API 参考（3081）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/status` | 启动器 + 引擎状态 |
| POST | `/api/boot` | 自检启动（单飞闸门） |
| POST | `/api/launcher/stop` | 优雅停止本启动器（pid 归属校验） |
| GET/POST | `/plugins/api/bundles` | 列出 / 启停 bundle（写前备份） |
| GET | `/plugins/api/updates` | `pnpm outdated` 投影用户插件 |
| POST | `/plugins/api/update` | 更新单个用户插件（EBUSY 引导） |
| POST | `/plugins/api/uninstall` | 事务性卸载（steps 日志；超时 / 进程不明时标记「未知」不回滚） |
| GET | `/plugins/api/health` | mod 体检（只读） |
| POST | `/plugins/api/engine/restart` | 重启引擎（失败条目自动隔离一次） |
| GET/POST | `/rescue/api/*` | 救援中心 verify / fix / start / stop / status |
| GET/POST | `/preview/api/*` | 1.2.0 演习模式：verify / status 只读；fix 走 dry-run；start / stop → 409 `preview-noop` |
| POST | `/rescue/api/backup-restore` | 1.2.0 E4：拉起**外部备份**的恢复程序（目录只能来自服务端 E3 探测；未命中 → 409 `backup-not-detected`；演习模式 → 409 `preview-noop`） |
| GET | `/rescue` | 引擎内救援页（HTML；经宿主准入） |
| GET | `/preview` | 1.2.0 演习页（HTML；与 `/rescue` 同一 UI，服务端强制只读） |
| GET | `/plugins-launcher` | 启动器入口信息（JSON；经宿主准入） |

写接口（POST）需要同源 `Origin` + `X-DSH-PM-Token`（页面 meta 自动携带，不落盘、不写日志）；`/rescue` 与 `/plugins-launcher` 另经**宿主准入**（未认证 401、Host/Origin 不符 403、判定异常 fail-closed 403）。3082 还有 Host 校验前置（非回环 Host → 421），见 [SECURITY.md](SECURITY.md) §4.3。
桌面 profile（`profiles/desktop`）下：引擎启动/停止/重启类写接口返回 **409 `desktop-managed`**；桌面应用运行中（按进程探测；探测失败按只读保守处理）或 `profiles/desktop/lock` 存在时，修复/插件增删改/更新等写接口返回 **409 `desktop-locked`**；读接口与 3081 `/preview` 演习保留。

## 七、工作原理

- **独立自检**（`lib/preflight.mjs`）：纯 Node 的 `verifyProfile` / `fixProfile`，不依赖 Cordis 运行时；坏 bundle、重复 loader 条目、补丁残留都能在启动前查出来并隔离修复。
- **引擎生命周期**（`lib/enginectl.mjs`）：探测 3080（HTTP 握手 + 身份指纹）、区分「端口被占」与「引擎没起」、带归属校验的停止 / 强制停止、pid 文件管理。
- **引导解析**：启动失败时读引擎日志尾部，按包聚合失败原因，隔离失败条目后重试一次（隔离行带 `.rescue-bak-*` 备份，可撤销）。
- **token 入口 URL**：从 `<DSH_HOME>/logs/web.log` 提取带 token 的入口链接并跳转。

> 三进程架构（3080 / 3081 / 3082）、守护锁 `port+1000`、槽位契约见 [ARCHITECTURE.md](ARCHITECTURE.md)。

## 八、1.2.0 救援连续性（E1/E2）与 last-good / 演习（A1/A2）/ 数据恢复入口（E3/E4）

> 2026-12-07 事故驱动：`~/.dsh` 被破坏时，救援层与被保护对象同目录 → 重启后 3081 起不来；且本机当时没有任何数据备份。

- **E1 救援层外部化**：`--install-autostart` 把最小运行集（`package.json` + `bin/` + `lib/` + `node_modules/yaml`，约 3.9 MB）复制到外置根，外置 `.vbs` 也落外置根、Run 键指向它。启动器每次启动做「外置副本 vs 自身包」逐文件 sha256 比对，不一致**原子刷新**（临时目录 + rename，失败只告警不阻断）；外置缺失 → 回落 profile 内路径（1.1.7 行为）。`--uninstall` 只清理「归属标记 = 本 profile」的外置副本，绝不误删别的 profile。
- **E2 自启自愈**：`--supervise` 每个心跳判定三项（Run 键 / `.vbs` 可解析出 open-boot.mjs / 锁端口持有者是自己），失败 → 进程内重建（不 spawn 外部进程），`health.log` 记 `autostart-repaired`；防抖 30 分钟 / 连续失败 3 次停止 / `autostart.disabled` 墓碑不复活；**只对装过自启的 profile 生效**（不擅自给手工 supervise 的 profile 装自启）。
- **A1 last-good**：`bin/drydock-last-good.mjs`（新 bin）回答「上一次真正跑通的配置是哪一份」：R1 健康握手 / R2 稳定窗口（默认 20s）/ R3 无崩溃签名（吃 `lib/crash-signatures.mjs` 正式表）/ R4 快照可写（fail-open）；三条「不认账」规则（进程 0 / 超时未握手 / 0 文件）。`--status` / `--diff` / `--rollback --yes` 两步确认；回滚前留 `pre-rollback-<ts>`（10 份），认证快照保留 5 份；槽位 `<DSH_HOME>/.drydock/last-good/<profileKey>/`。
- **A2 演习模式**：`/preview` 与 `/rescue` 共用 UI，顶部常驻「演习模式 · 不会写入任何配置」；`fix` 只返回计划（`preview:true / applied:false / plan`），`start`/`stop` 409。服务端 `previewOnly` 是事实，不靠前端隐藏按钮。
- **E3 备份能力探测（只读）**：候选目录 `DSH_BACKUP_DIR` → 常见默认（`~/Desktop/DSH Backups`、`E:\DSH-Backups` 等）；marker = `rescue.mjs` + `auto.json`（或 `*.tar.gz.sha256`）；`/api/status`、doctor JSON、救援页都会显示「最近 X 小时前 / 每 N 小时」。**只探测、不读归档内容、不 spawn**。
- **E5 profile 最小快照**：启停 / 重置开关 / 卸载写盘前，自动把 4 个配置面文件（`package.json` / `cordis.patch.yml` / `pnpm-lock.yaml` / `plugin-manager.json`）留一份到 `<profile>/.plugin-manager/snapshots/<ts>/`；同内容不重复、保留 20 份、写失败不阻断。与 B1（卸载救援包）、A1（last-good）分工不同，互不替代。
- **E4 数据恢复入口**：仅当 E3 命中时在救援页渲染「数据恢复（外部备份）」区块；请求体不能指定目录，目录只来自服务端探测。自动拉起前必须已在 `<profile>/.drydock/backup-trust.json` 中按 SHA-256 pin 该目录的 `rescue.mjs` 且哈希校验一致，随后用 `node` 直接执行（**不代理、不解析**）；未 pin/哈希不符/相对路径/UNC/盘符根/符号链接一律拒绝。`点我恢复.bat` **不会被自动拉起**，只显示绝对路径供用户手动确认运行。**1.2.6 新增本机 CLI**（`bin/rescue-daemon.mjs`，不启动服务、不暴露 HTTP 一键授权）：`node bin/rescue-daemon.mjs --trust-backup <dir> [--profile <profileDir>]` 确认并 pin 该目录的 `rescue.mjs`、`--untrust-backup <dir>` 移除 pin、`--list-backup-trust` 只读列出；脚本内容变化后哈希失效，需重新确认并 pin。探测目录内的脚本如被执行都以当前用户权限运行，恢复前界面会显示将执行的脚本路径。

## 九、已知限制

1. **入口 token URL 依赖日志落盘**：启动器拉起的引擎会把 token 行写进 `<DSH_HOME>/logs/web.log`，3081 才拿得到可直接跳转的链接；手工/其他路径启动的引擎不会。升级到含修复的版本后，到 `/rescue` 执行一次「重启引擎」即可恢复。
2. **开机自启管理仅 Windows**（macOS / Linux 用 `--supervise` + 自己的服务管理器）。
3. **端口不漂移是有意设计**：被占用即报错，需要你手工处理占用者或改端口。
4. 3080 / 3081 / 3082 只绑回环地址，跨机器访问不在支持范围。
5. **桌面 profile 下 3081/3082 控制面只读（1.3.0-rc.3 起）**：不启动/停止/重启引擎（409 `desktop-managed`）；桌面应用运行中（按进程探测；探测失败按只读保守处理）或 `profiles/desktop/lock` 存在时写操作只读（409 `desktop-locked`），应用完全退出后可离线修复与改插件；只读诊断/verify/preview 保留。这是设计行为而非故障，引擎启停请用官方桌面应用。应用内委托面板的写操作走官方 `pluginManager`，不经 3081/3082。
6. **桌面启动前自检误报引擎内置 experimental bundle（1.3.0-rc.3 真机实测；1.3.0 已修复）**：官方桌面 0.2.2-rc.5 的 `@deepseek-ai/dsh-experimental-plugin-market-bundle` 与 `@deepseek-ai/dsh-experimental-forge-bundle` 内置在 `app.asar/dsh/node_modules`，rc.3 及更早的 preflight 未扫描该路径而误报。1.3.0 起 preflight 与 index 统一补扫桌面宿主 resources（loose 与 asar 归档），官方 bundle 正常解析、不会被隔离；旧版仍**不要隔离/禁用**这两个官方 bundle。
7. **桌面 mod 体检入口依赖 3081（1.3.0-rc.3 真机实测；1.3.0 已修复）**：右侧栏「快速检查与修复」的 mod 体检入口曾经指向 3081 控制台，桌面形态不自启 3081/3082 会连接失败。1.3.0 起桌面形态隐藏该入口，提示改用面板内「启动前自检 / 运行诊断」；web 形态保留 3081 入口。桌面 3081/3082 的 `/plugins` 与启动页也不再渲染指向 3080 主界面的链接/按钮，重启/停止按钮禁用并提示从系统托盘退出重开。

## 十、逃生舱契约（W6）

隔离 profile 模拟 0.3 拒载现场（drydock `engines.dsh` 不满足 `0.3.0-rc.2`）时，3081（`app=dsh-open-boot`）与 3082（`app=dsh-rescue-daemon`）仍能起且 `/api/status`、`/plugins`、`verify`/`fix` 可用（3081 还能完成 drydock 自卸载）；内核版本未知（无 `@deepseek-ai/dsh-app-boot` manifest）时两者同样可用，不走宿主门禁的 refuse 分支。真实 0.3.0-rc.2 引擎 `--dump-config` 输出 `skipping profile bundle "dsh-drydock"` 且配置树无 drydock patch 行，启动后首页 HTML drydock count 0 而官方插件页条目仍在（`test/test-escape-hatch.mjs` 覆盖；轻量跑 `node test/test-escape-hatch.mjs`，真实引擎腿 `node test/test-escape-hatch.mjs --with-engine`，需本机 0.3 runtime / profile 模板，可用 `ESCAPE_HATCH_ENGINE_RUNTIME` / `ESCAPE_HATCH_PROFILE_TEMPLATE` 覆盖）。
