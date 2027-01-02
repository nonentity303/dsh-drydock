# 环境要求与兼容矩阵（docs/COMPATIBILITY.md）

> **状态注记（2027-01-02）**：1.3.2 正式版已发布到 npm `latest`。下文仍出现的 r2/r4/r5、最终候选、`latest = 1.3.1` 或「尚未发布」等为该正式版发布前的历史候选记录，非当前通道状态；最终构建哈希与完整验证见 [1.3.2 发布说明](releases/1.3.2.md)。

> 适用版本：**dsh-drydock 1.3.2**（**正式版 1.3.2（2027-01-02 已发布到 latest）**；已发布版本：`latest` = 1.3.1、`next` = 1.3.2-rc.3；桌面通道预览 **1.2.3-desktop.1**，不含 0.3）。口径以 `package.json` 的 `version`、`engines.node`、`engines.dsh` 为准；本文是便于阅读的说明。引擎区间不变；1.3.0 适配 0.3 web，1.3.1 加 INI 策略/能力分流，1.3.2-rc.1 起桌面 0.3 形态经官方 `pluginManager` 委托（见 [策略与配置.md](策略与配置.md)），1.3.2-rc.2 补齐包安装 / 自更新 / 安全救援委托；**1.3.2-rc.3 补齐桌面官方可选包管理入口、操作历史 / 一键撤销与场景方案**（`scenarios` 在桌面 delegated 放行，`market` 仍 `later`；rc.3 新增能力已在 0.3.0-rc.5 隔离环境实测，真实 Electron 关键路径已验收：5 个独立配置页入口与卸载影响预览后取消，未逐项人工点击全部写操作）。本地候选 **1.3.2** 在 rc.3 基础上新增 issue #28/#29 低风险修复、Web「全部插件」页 mod 卡片 / 折叠菜单与卸载隔离预演；这些增量已跑 L1 单元 / 契约测试与 上一候选（摘要全文修复前）的 102 段 `npm test`（EXIT=0），隔离实测发现并修复卸载预演误传 install-only 参数，**过渡候选 r2（其后收紧 A/B 两边界，已非最终） 全量 `npm test` 102 段 EXIT=0（321s，21:11:08–约 21:16:29，全链到底），真实浏览器 demo PASS（585 全文、三行裁剪、展开收起、复位），r2 官方隔离验收 PASS 25/25、gate-check ok=true（过渡候选证据，非最终）；r4 定向 `test-mod-cards-ui` 111/111、`test-mod-cards` 16/16、`test-mod-bundle-owners` 10/10、`test-launcher-identity` 12/12 通过（r5 仅 README 文本更新、代码相同）；r4 全量 `npm test` 103 段 EXIT=0（286s，2027-01-01 16:00:39–16:05:26，5858 行，全链到底；r5 仅 README 文本更新、代码/测试字节相同）；r5 最终候选 855491 B / 86 files / SHA-256 `012D3CF6…` 已完成本地验收（未安装到 live 3081）**。

## 一、环境要求

- **平台**：Windows 10/11（真机已实测；GitHub CI 以 windows-2022/2025 近似）· macOS / Linux：Node 全量矩阵与真实引擎 smoke 已于 2026-12-25 GitHub CI 实跑（Windows 2025/2022、Ubuntu 24.04/26.04、macOS 26 arm64/macOS 15 Intel × DSH 0.2.2-rc.5 / 0.3.0-rc.2/rc.4/rc.5；详见 [CI矩阵与实测环境.md](CI矩阵与实测环境.md)）。真实 Electron 桌面宿主 / GUI 人工验收与开机自启仍只 Windows 或手动复核；macOS / Linux 的 `--supervise` 请配合 launchd / systemd。
- **Node.js**：`engines.node` 声明 **`>=22.12.0`**（1.1.0 起收紧；`build.mjs` 在 `npm test` / `prepack` 里做同口径门禁，低于下限直接拒绝构建/打包）。Node 18 已 EOL、pnpm 11 也不再支持 18/20/21；DSH 0.2.x 本体要求 Node ≥24.9，DSH 0.3 要求 Node `^24.22.3 || >=26.13.1`，**实际请用 Node 24.x**。
- **DeepSeek Harness**：`dsh`（全局安装或 npx），引擎版本要求见下方矩阵。
- **pnpm**：`dsh plugin` 与更新功能依赖 pnpm（`dsh plugin add` 底层即 pnpm）。
- **本地回环端口**（均只监听 `127.0.0.1`）：

| 端口 | 归属 | 可覆盖 |
| --- | --- | --- |
| 3080 | 引擎主界面（`dsh web`） | `DSH_ENGINE_PORT` |
| 3081 | 启动器 open-boot：启动页 `/` · 兜底页 `/plugins` · 救援页 `/rescue` | `DSH_LAUNCHER_PORT` |
| 3082 | 备份救援守护（`npx dsh-drydock-rescue`） | `--port` |
| 4081 | 守护单实例锁（= 3081 + 1000） | 随 3081 推导 |

端口被别的进程占用时工具**明确报错、不静默换端口**；`--status` 会报告占用者 pid。

## 二、引擎兼容矩阵（引擎 × 管理器）

| 你的 DSH 引擎 | 本管理器版本 | 说明 |
| --- | --- | --- |
| **0.3.0-rc.1 起（web）**（`>=0.3.0-rc.1 <0.4.0-0`） | **1.3.0 / 1.3.1**（`latest` 为 1.3.1） | 2026-12-16 隔离 canary 实测 0.3.0-rc.2，2026-12-23/24 追加 0.3.0-rc.5 隔离实测（`compat/reviewed-hosts.json` 复核行，到期 2027-01-15；`kernelRange` 自 1.3.0-rc.2 起下调到 `>=0.3.0-rc.1`，**rc.1 未单独实测，实测为 0.3.0-rc.2 与 0.3.0-rc.5**）：drydock 未豁免 add 成功、动态断言 pass、`/?token` 登录后 200、`/rescue` 未登录 401（unauthorized）→ 带 `dsh-auth-*` cookie 200、`client.js` 200；0.3.0-rc.5 上 snapshot 与 16 条只读 RPC 全部 `200 ok:true`，官方 bundle 清单与 rc.2 逐项一致；**该 web 复核未覆盖**：0.3 桌面真实 Electron 窗口 / 0.2.2-rc.5 桌面、0.3.0-rc.1、0.3 稳定版、rc.5 之外未逐一实测的 rc。0.3 桌面形态自 1.3.2-rc.1 起经官方 `pluginManager` 委托（0.3.0-rc.5 隔离实测：委托后端 + rc.2 包安装 / `fixProfile` / `locked`）；1.3.2-rc.3 补官方可选包管理 / 操作历史撤销 / 场景方案，已在 0.3.0-rc.5 隔离桌面环境实测（已发布 `next`）；本地候选 `1.3.2` 的增量（issue #28/#29 修复、Web mod 卡片、卸载隔离预演）已跑 L1 单测与 上一候选（摘要全文修复前）的 102 段 `npm test`（EXIT=0）；隔离实测发现并修复卸载预演误传 install-only 参数，过渡候选 r2（其后收紧 A/B 两边界，已非最终） 全量 `npm test` 102 段 EXIT=0（321s，21:11:08–约 21:16:29，全链到底），真实浏览器 demo PASS（585 全文、三行裁剪、展开收起、复位），r2 官方隔离验收 PASS 25/25、gate-check ok=true（过渡候选证据，非最终）；r4 定向 `test-mod-cards-ui` 111/111、`test-mod-cards` 16/16、`test-mod-bundle-owners` 10/10、`test-launcher-identity` 12/12 通过（r5 仅 README 文本更新、代码相同）；r4 全量 `npm test` 103 段 EXIT=0（286s，2027-01-01 16:00:39–16:05:26，5858 行，全链到底；r5 仅 README 文本更新、代码/测试字节相同）；r5 最终候选 855491 B / 86 files / SHA-256 `012D3CF6…` 已完成本地验收（未安装到 live 3081）；`desktop` 1.2.3-desktop.1 不含 0.3 |
| **≥ 0.1.7-rc.2**（含 0.2.x，`<0.3.0-0`） | **1.3.1**（`latest`，推荐）／ 1.2.6 / 1.2.5 / 1.2.4 / 1.2.3 / 1.1.x / 1.0.x | 独立插件页 + 兜底页 + 救援工具链全套；1.3.0 起含 DSH 0.3 适配（见上行）与桌面救援入口/控制面收口（1.3.0-rc.3 引入）；1.2.6 安全加固（核心包锁、救援页 CSP/nonce、命令注入与路径脱敏、自更新/供应链/恢复边界等审计修复）；1.2.5 修复更新预演性能（并发端口预留、组合批量安装、预算闭合、复用预演结果、轮询托管）；1.2.4 修复 Windows `.cmd` 启动引擎日志丢失 + 市场页 README 入口/自荐条/安装预演 + 客户端减重；1.1.x 实测于 0.2.2-rc.5，1.0.x 实测于 0.2.x 引擎；桌面通道预览 1.2.3-desktop.1 完成隔离引擎验证，真实桌面 UI 复核（C6-③）待完成 |
| 0.1.6 及以后 | **1.3.1**（`latest`，推荐）／ 1.2.6 / 1.2.5 / 1.2.4 / 1.2.3 / 1.1.x / 1.0.x | 官方 0.1.6 起内置插件管理页，本包在网页形态接管（停用 `ui-plugin-manager` + 用自己的行 id `drydock`）；官方桌面形态保留官方插件页；0.1.6-alpha.x 未单独实测 |
| **0.1.7-rc.2 之前**（0.1.0-rc.6 ~ 0.1.5） | **不支持** | 本包的 `engines.dsh` 下界就是 `0.1.7-rc.2`；旧引擎请留在旧包名的历史版本（该包已挂弃用提示，包未删除） |

> **一句话**：引擎 `>=0.1.7-rc.2 <0.3.0-0` 或 `>=0.3.0-rc.1 <0.4.0-0` 用 **`latest` 1.3.1**（网页正式版，含 0.3 适配与 INI 策略/能力分流；0.3 实测 0.3.0-rc.2 与 0.3.0-rc.5 web，rc.1 未单独实测）；`next` 已发布 1.3.2-rc.3（预发布；桌面 0.3 形态经官方 `pluginManager` 委托，0.3.0-rc.5 隔离实测覆盖委托后端与 rc.3 官方可选包启停/撤销、安装/卸载/条目/场景撤销与锁拒绝，隔离 home 清单最终逐字节恢复；真实 Electron 已验收 5 个独立配置页入口与卸载影响预览后取消，未逐项人工验收全部写操作；桌面自更新 `updateBundle` 真实网络正向路径仅夹具；0.2.2-rc.5 桌面未测）；`1.3.2` 尚未发布（本轮最终候选已完成本地验收（未安装到 live 3081）；在 rc.3 上新增 issue #28/#29 修复、Web mod 卡片 / 折叠菜单与卸载隔离预演；已跑 L1 单测与 上一候选（摘要全文修复前）的 102 段 `npm test`（EXIT=0），隔离实测发现并修复卸载预演误传 install-only 参数，过渡候选 r2（其后收紧 A/B 两边界，已非最终） 全量 `npm test` 102 段 EXIT=0（321s，21:11:08–约 21:16:29，全链到底），真实浏览器 demo PASS（585 全文、三行裁剪、展开收起、复位），r2 官方隔离验收 PASS 25/25、gate-check ok=true（过渡候选证据，非最终）；r4 定向 `test-mod-cards-ui` 111/111、`test-mod-cards` 16/16、`test-mod-bundle-owners` 10/10、`test-launcher-identity` 12/12 通过（r5 仅 README 文本更新、代码相同）；r4 全量 `npm test` 103 段 EXIT=0（286s，2027-01-01 16:00:39–16:05:26，5858 行，全链到底；r5 仅 README 文本更新、代码/测试字节相同）；r5 最终候选 855491 B / 86 files / SHA-256 `012D3CF6…` 已完成本地验收（未安装到 live 3081））；0.3 稳定版未测；桌面通道预览 1.2.3-desktop.1 不含 0.3（1.3.x 起桌面用户使用核心 `latest` / 显式版本号）。回退同一包名：`dsh plugin --profile web add dsh-drydock@1.2.6`（回上一个网页正式版）。

- `engines.dsh`：`1.3.0`（`1.3.0-rc.2` 起）为 `>=0.1.7-rc.2 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0`；1.3.1、1.3.2-rc.1 / rc.2 / rc.3 与 1.3.2 同区间；`desktop` 1.2.3-desktop.1 与 1.2.x 仍为 `>=0.1.7-rc.2 <0.3.0-0`（不含 0.3）。
- 静态官方清单回落自 1.3.0 起对齐 0.3.0-rc.2：`PROTECTED_PLUGINS` 16 / `HIDDEN_BUNDLES` 11 / `PROFILE_TEMPLATES` 7 / `RETIRED_BUNDLES` 4（W5）。
- 「已实测」记录来自彩排环境、干净环境装机报告与真机安装存档（`docs/releases/0.9.0-verify.md` 等）；开发工作区的 `upgrade-rehearsal/`、`audit/install-090/` 不进 npm 包。
- 测试数量的口径以 `node test/test-launcher.mjs --strict` 的输出为准（会随代码树变化，不在文档里写死数字）。

### 二之一、发布通道 × 宿主（2026-11-27 起）

同一个包、同一份产物，靠**运行期能力门控**适配不同宿主；通道只决定"从哪个 dist-tag 装"，不决定代码分支。口径见 [`版本与轨道.md`](版本与轨道.md)。

| 通道（dist-tag） | 宿主形态 | 状态 | 验证程度 |
| --- | --- | --- | --- |
| `latest` | 网页 / 引擎宿主（3080 + 3081 启动器） | ✅ 正式支持 | **1.3.1**（2026-12-27 发布；含 0.3 适配与 P2+P3 策略/能力分流；1.3.0 起 0.3 适配）：真机 + 隔离环境 + CI 全量回归；0.3 实测 0.3.0-rc.2 与 0.3.0-rc.5 web（见 §二，rc.5 含 snapshot/RPC 只读实调；桌面两项已知限制已修）；桌面 0.3 形态经官方委托（1.3.2-rc.1 起），真实 Electron 人工未测；1.3.2 尚未发布（本轮最终候选已完成本地验收，尚未安装到 live 3081） |
| `next` | 网页 / 引擎宿主（3080 + 3081 启动器） | ⚠️ 预发布通道 | **1.3.2-rc.3**（已发布预发布；新增官方可选包管理入口、桌面操作历史 / 一键撤销、桌面场景方案；`scenarios` 在桌面 delegated 放行，`market` 仍 `later`）。含 0.3 适配；0.3.0-rc.5 隔离桌面环境已实测委托后端、官方可选包启停→撤销、安装/卸载/条目/场景撤销、锁拒绝，隔离 home 清单最终逐字节恢复；真实 Electron 已验收 5 个独立配置页入口与卸载影响预览后取消，未逐项人工验收全部写操作；桌面自更新 `updateBundle` 真实网络正向路径仅夹具；0.2.2-rc.5、`pendingBuilds` 批准重试与中途取消真实成功路径未测。`latest=1.3.1`、`desktop=1.2.3-desktop.1` 未动；1.3.2 尚未发布（本轮最终候选已完成本地验收，尚未安装到 live 3081） |
| `desktop` | 官方桌面宿主（Windows / macOS，`dsh-app://app`） | ⚠️ 预发布通道 | **2026-12-15 真机安装/重启验证通过（部分），C6 未全项**：官方插件页仍在、drydock 显示于插件列表、doctor EXIT 0（hostDescriptor form=desktop、shell 0.2.2-rc.5）；图标修复经官方 `readPluginMeta` 验证（返回 data URL）。门禁形态改引擎事实优先 + 桌面壳版本接入（1.2.4），C6 ①②在隔离环境预演通过；**C6-③ 真机控制台无同名 slot 报错 / 侧边栏无第二入口待用户复核**，复核表 desktop 行未写；当前 `1.2.3-desktop.1`，**不含 0.3**；预发布通道，尚非完整认证 |
| `community` | 社区桌面发行版 | ⛔ **占位**（`enabled: false`） | 未定义形态；恢复前需先补宿主定义与核对表 |

**首启环境探测（1.1.0 起）**：装完第一次启动会把判定结果写进 `<DSH_HOME>/.drydock/host-profile.json`
（证据 + 能力表 id + TTL 30 天）。环境专属模块按能力表**惰性装载**，不适用的一律不 `import`；
`npx dsh-drydock-modules --audit` 打印"本环境永远不会执行的文件 + 行数"。
显式覆盖：`DSH_DRYDOCK_HOST=web|desktop`（测试/运维用）；关掉探测：`DSH_DRYDOCK_NO_HOST_PROBE=1`。
详见 [`环境自适应与剥离.md`](环境自适应与剥离.md)。

### 二之二、客户端 slots 服务（0.2.2 口径）

- 0.2.2 起不再有独立的 **`@deepseek-ai/dsh-client-ui-slots`** 包；`slots` 服务（`entriesOfSlot` / `slots.inject`）由 **`@deepseek-ai/dsh-client-ui-renderer`** 提供。本包 client 仍用 `scope.slots.*`，**不新增** `dsh-client-ui-slots` 依赖。
- 桌面形态下自研 client 不接管官方 `plugins` id/key、不注册 `settings.plugins.tab`；1.3.2-rc.1 起以 drydock 自有 id `drydock-plugins` 注册 `sidebar.panellist` 与同名 `main` key 作为委托入口（官方插件页保留）；1.3.2-rc.3 起委托面板追加「官方可选包」「操作与场景」页签（复用 Web 同款组件），仍不接管官方插件页。网页形态保持原样（接管内置插件页）。
- 同名 key / 重复子槽位声明仍是硬冲突；`cordis.patch.yml` 头注释已同步去掉「`dsh-client-ui-slots` 会抛错」的旧说法。
- 桌面 profile 的安装/排查命令请用**桌面版自带 CLI**（`resources\runtime\cli\bin\dsh.cmd`）；npm 全局/引擎 CLI 对 `--profile desktop` 会拒绝。
- **1.3.0 桌面入口与控制面（1.3.0-rc.3 引入）**：桌面版点击救援球 🛟 打开官方右侧栏「快速检查与修复」卡片（复用 RescuePanel；右侧栏不可用时回退 3081 外部控制台），`/rescue` 不再是桌面主入口（仍可直达应急）；桌面 profile 下 3081/3082 控制面不启动/停止/重启引擎（409 `desktop-managed`），桌面应用运行中（按进程探测；探测失败按只读保守处理）或 `profiles/desktop/lock` 存在时修复/插件增删改/更新等写操作只读（409 `desktop-locked`），应用完全退出后可离线修复与改插件；只读诊断/verify/preview 保留；web 行为不变。
- **桌面两项已知限制已在 1.3.0 修复（针对 rc.3 在官方桌面 0.2.2-rc.5 真机实测的问题）**：① preflight 与 index 的 bundle 解析统一补扫桌面宿主 resources——loose（`app.asar.unpacked/dsh/node_modules`、`dsh/node_modules`、`node_modules`）与 `app.asar` 归档内 `dsh/node_modules`、`node_modules` 的 bundle manifest → 官方 `@deepseek-ai/dsh-experimental-plugin-market-bundle` / `-forge-bundle` 不再误报、不会被隔离；② 桌面形态隐藏右侧栏「mod 体检」入口并改提示用面板内「启动前自检 / 运行诊断」，web 形态保留 3081 入口。另：桌面 3081/3082 的 `/plugins` 与启动页不再给指向 3080 主界面的入口（主界面链接与「市场详情」隐藏、重启/停止按钮禁用并提示从系统托盘退出重开）。证据：隔离 fixture 测试 `test/test-preflight-desktop.mjs`、`test/test-rescue-dock-desktop.mjs`、`test/test-p5-desktop-pages.mjs`；**0.3 桌面形态仍无宿主可测**。详见 [releases/1.3.0.md](releases/1.3.0.md)。

## 三、旧版本（0.9.1 之前）为什么不支持

- `dsh-plugin-manager-pro` 的 0.9.1 之前版本（含 `0.9.1-rc2`）**已淘汰**：存在已知供应链风险，且 Node < 22.14 加载即崩；npm 上已挂**强化弃用提示**（不删包，历史版本仍可安装，但不要用）。
- 升级路径：`dsh plugin --profile web remove dsh-plugin-manager-pro && dsh plugin --profile web add dsh-drydock@1.3.0`（显式版本号不受 24h 冷静期影响），详见 [INSTALL.md](INSTALL.md) §10。
- 同一台机器上并存旧包与新包时，请只保留一个（旧包会与新版抢同一个插件页入口）。

## 四、运行期依赖与体积

- 运行期依赖只有 **`yaml`** 与 **`zod`**（外加引擎提供的 `@deepseek-ai/*` peer，由 profile 的 pnpm 复用）。
- npm 包只含 `lib/*.js`、`lib/*.mjs`、`bin`、`cordis.patch.yml`、`compat`（复核宿主表）、`schema`（证据/矩阵/徽章 JSON Schema）、`README.md`、`LICENSE`；`docs/`、测试与开发脚本**不进包**。
- 构建产物 `lib/client.js` 由 `node build.mjs` 从 `src/client.jsx` 生成（可复现：连跑两次哈希相同）。

## 五、桌面 / 浏览器环境

- 管理台跟随 DSH 主题变量；3081 兜底页与救援页是自包含 HTML（内联脚本 / 样式），不依赖 CDN，离线可用。
- 浏览器主页设为 `http://127.0.0.1:3081/` 即「打开即启动」；`127.0.0.1` / `localhost` / `[::1]` 视为同源等价（端口必须一致）。
- 下载功能优先走浏览器原生下载（NDM 等下载扩展可捕获），其次外部下载器，最后内置下载器兜底。

## 六、升级引擎时的注意事项

1. 引擎升级会重装 `@deepseek-ai/*`，管理器本身不用动；升级后**重启一次 `dsh web`**。
2. 引擎跨大版本（如 0.2.x → 0.3.x）前先看 [releases/](releases/) 与 [FAQ.md](FAQ.md)「0.3 升级前检查清单」：**0.3.0-rc.1 起由 1.3.0（`latest`，`1.3.0-rc.3` 起引入）适配**（web 形态实测 0.3.0-rc.2 与 0.3.0-rc.5）；先装适配版、再升引擎。1.2.x（含 1.2.6）的 `engines.dsh` 上界仍是 `<0.3.0-0`，0.3 的 profile 加载会跳过整个不满足要求的 bundle（连它的 patch 一起）；不要用 `compatibility.json` / `dsh plugin --profile web allow-version` 对 1.2.x 强行豁免当作已适配。
3. DSH 0.3 自身把 Node 下限抬到 `^24.22.3 || >=26.13.1`（本包 `engines.node` 仍是 `>=22.12.0`）；升级 DSH 前先把 Node 升到位并备份 `~/.dsh`。
4. 官方桌面版升到 0.3.x 后，`1.2.3-desktop.1`（及任何不含 0.3 的版本）同样会被跳过；1.3.x 核心包已适配 0.3，桌面形态自 1.3.2-rc.1 起经官方 `pluginManager` 委托（0.3.0-rc.5 隔离实测：委托后端 + rc.2 包安装 / `fixProfile` / 策略拒绝 / `locked`；rc.3 新增能力已在 0.3.0-rc.5 隔离桌面环境实测；真实 Electron 已做关键路径验收（5 个独立配置页入口 + 卸载影响预览后取消，未逐项人工点击全部写操作）；桌面自更新 `updateBundle` 真实网络正向路径仅夹具；0.2.2-rc.5 桌面未测）。1.3.x 起桌面用户使用核心 `latest` / 显式版本号，自更新也跟核心 `latest`；`desktop` 通道停在 `1.2.3-desktop.1` 只作旧件。
5. 升级前建议记一次 `npx dsh-drydock --status` 的输出（含最后一条 `health.log`），出问题时便于对比。
6. 引擎有内置插件管理器（≥0.1.6）；本包接管时靠 `cordis.patch.yml` 停用它（仅网页/非 desktop profile；官方桌面形态保留官方页）。若引擎改了这个内部行 id，本包需要跟随发版——请先看发布说明再升级引擎。
