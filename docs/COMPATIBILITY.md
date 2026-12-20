# 环境要求与兼容矩阵（docs/COMPATIBILITY.md）

> 适用版本：**dsh-drydock 1.3.0-rc.3**（web 预发布 / `next`；正式通道 `latest` 仍为 **1.2.4**、桌面通道预览 **1.2.3-desktop.1**，均不含 0.3）。口径以 `package.json` 的 `version`、`engines.node`、`engines.dsh` 为准；本文是便于阅读的说明。

## 一、环境要求

- **平台**：Windows 10/11（已实测）· macOS / Linux（仅 Node 层实验性 CI，全局根路径与开机自启未实测；`/rescue` 与三个 bin 工具设计上跨平台，macOS / Linux 请用 `--supervise` 配合 systemd / launchd）。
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
| **0.3.0-rc.1 起（web）**（`>=0.3.0-rc.1 <0.4.0-0`） | **1.3.0-rc.3**（`next` 预发布） | 2026-12-16 隔离 canary 实测（`dsh-web-0.3.0-rc.2` 复核行，`compat/reviewed-hosts.json`，到期 2027-01-15；`kernelRange` 自 1.3.0-rc.2 起下调到 `>=0.3.0-rc.1`，**rc.1 未单独实测，实测仍为 0.3.0-rc.2**）：drydock 条目加载、官方插件页条目停用、`client.inject` 4/4、`/?token` 登录后 200、`/rescue` 未登录 401（unauthorized）→ 带 `dsh-auth-*` cookie 200、`client.js` 200；**未覆盖**：snapshot/RPC 实调、0.3 桌面形态、0.3.0-rc.2 之后的 0.3 版本与 0.3 稳定版。**只发 `next`**，不覆盖 `latest` / `desktop` |
| **≥ 0.1.7-rc.2**（含 0.2.x，`<0.3.0-0`） | **1.2.4**（`latest`，推荐）／ 1.3.0-rc.3（`next`，同区间支持）／ 1.2.3 / 1.1.x / 1.0.x | 独立插件页 + 兜底页 + 救援工具链全套；1.2.4 修复 Windows `.cmd` 启动引擎日志丢失 + 市场页 README 入口/自荐条/安装预演 + 客户端减重；1.1.x 实测于 0.2.2-rc.5，1.0.x 实测于 0.2.x 引擎；桌面通道预览 1.2.3-desktop.1 完成隔离引擎验证，真实桌面 UI 复核（C6-③）待完成 |
| 0.1.6 及以后 | **1.2.4**（推荐）／ 1.2.3 / 1.1.x / 1.0.x | 官方 0.1.6 起内置插件管理页，本包在网页形态接管（停用 `ui-plugin-manager` + 用自己的行 id `drydock`）；官方桌面形态保留官方插件页；0.1.6-alpha.x 未单独实测 |
| **0.1.7-rc.2 之前**（0.1.0-rc.6 ~ 0.1.5） | **不支持** | 本包的 `engines.dsh` 下界就是 `0.1.7-rc.2`；旧引擎请留在旧包名的历史版本（该包已挂弃用提示，包未删除） |

> **一句话**：引擎 `>=0.1.7-rc.2 <0.3.0-0` 用 **1.2.4**（网页 `latest`）或 **1.3.0-rc.3**（`next`）；引擎 `>=0.3.0-rc.1 <0.4.0-0` 用 **1.3.0-rc.3**（`next`，实测仅 0.3.0-rc.2 web，rc.1 未单独实测）。0.3 稳定版、0.3 桌面形态未实测；桌面通道预览 1.2.3-desktop.1 不含 0.3。回退同一包名：`dsh plugin --profile web add dsh-drydock@1.2.4`（回网页正式版）。

- `engines.dsh`：`1.3.0-rc.2` 起为 `>=0.1.7-rc.2 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0`（由发布前整合在 `package.json` 切换）；`latest` 1.2.4 与 `desktop` 1.2.3-desktop.1 仍为 `>=0.1.7-rc.2 <0.3.0-0`。
- 静态官方清单回落自 1.3.0 起对齐 0.3.0-rc.2：`PROTECTED_PLUGINS` 16 / `HIDDEN_BUNDLES` 11 / `PROFILE_TEMPLATES` 7 / `RETIRED_BUNDLES` 4（W5）。
- 「已实测」记录来自彩排环境、干净环境装机报告与真机安装存档（`docs/releases/0.9.0-verify.md` 等）；开发工作区的 `upgrade-rehearsal/`、`audit/install-090/` 不进 npm 包。
- 测试数量的口径以 `node test/test-launcher.mjs --strict` 的输出为准（会随代码树变化，不在文档里写死数字）。

### 二之一、发布通道 × 宿主（2026-11-27 起）

同一个包、同一份产物，靠**运行期能力门控**适配不同宿主；通道只决定"从哪个 dist-tag 装"，不决定代码分支。口径见 [`版本与轨道.md`](版本与轨道.md)。

| 通道（dist-tag） | 宿主形态 | 状态 | 验证程度 |
| --- | --- | --- | --- |
| `latest` | 网页 / 引擎宿主（3080 + 3081 启动器） | ✅ 正式支持 | **1.2.4**（不含 0.3）：真机 + 隔离环境 + CI 全量回归 |
| `next` | 网页 / 引擎宿主（3080 + 3081 启动器） | ⚠️ 预发布通道 | **1.3.0-rc.3**（含 0.3 适配，0.3.0-rc.1 起）：0.2.2-rc.5 与 0.3.0-rc.2 web 隔离验证通过（`compat/reviewed-hosts.json` 的 `dsh-web-0.3.0-rc.2` 行，到期 2027-01-15）；**只发 `next`，不覆盖 `latest` / `desktop`**；0.3 桌面形态与 0.3.0-rc.2 之后版本未测 |
| `desktop` | 官方桌面宿主（Windows / macOS，`dsh-app://app`） | ⚠️ 预发布通道 | **2026-12-15 真机安装/重启验证通过（部分），C6 未全项**：官方插件页仍在、drydock 显示于插件列表、doctor EXIT 0（hostDescriptor form=desktop、shell 0.2.2-rc.5）；图标修复经官方 `readPluginMeta` 验证（返回 data URL）。门禁形态改引擎事实优先 + 桌面壳版本接入（1.2.4），C6 ①②在隔离环境预演通过；**C6-③ 真机控制台无同名 slot 报错 / 侧边栏无第二入口待用户复核**，复核表 desktop 行未写；当前 `1.2.3-desktop.1`，**不含 0.3**；预发布通道，尚非完整认证 |
| `community` | 社区桌面发行版 | ⛔ **占位**（`enabled: false`） | 未定义形态；恢复前需先补宿主定义与核对表 |

**首启环境探测（1.1.0 起）**：装完第一次启动会把判定结果写进 `<DSH_HOME>/.drydock/host-profile.json`
（证据 + 能力表 id + TTL 30 天）。环境专属模块按能力表**惰性装载**，不适用的一律不 `import`；
`npx dsh-drydock-modules --audit` 打印"本环境永远不会执行的文件 + 行数"。
显式覆盖：`DSH_DRYDOCK_HOST=web|desktop`（测试/运维用）；关掉探测：`DSH_DRYDOCK_NO_HOST_PROBE=1`。
详见 [`环境自适应与剥离.md`](环境自适应与剥离.md)。

### 二之二、客户端 slots 服务（0.2.2 口径）

- 0.2.2 起不再有独立的 **`@deepseek-ai/dsh-client-ui-slots`** 包；`slots` 服务（`entriesOfSlot` / `slots.inject`）由 **`@deepseek-ai/dsh-client-ui-renderer`** 提供。本包 client 仍用 `scope.slots.*`，**不新增** `dsh-client-ui-slots` 依赖。
- 桌面形态下自研 client 不注册 `main` / `sidebar.panellist` / `settings.plugins.tab` 三处槽位（页面协议 `dsh-app:` 或远端快照的 `hostForm=desktop` 任一命中即跳过），避免与官方插件页同名 key 冲突；网页形态保持原样。
- 同名 key / 重复子槽位声明仍是硬冲突；`cordis.patch.yml` 头注释已同步去掉「`dsh-client-ui-slots` 会抛错」的旧说法。
- 桌面 profile 的安装/排查命令请用**桌面版自带 CLI**（`resources\runtime\cli\bin\dsh.cmd`）；npm 全局/引擎 CLI 对 `--profile desktop` 会拒绝。
- **1.3.0-rc.3 桌面入口与控制面**：桌面版点击救援球 🛟 打开官方右侧栏「快速检查与修复」卡片（复用 RescuePanel；右侧栏不可用时回退 3081 外部控制台），`/rescue` 不再是桌面主入口（仍可直达应急）；桌面 profile 下 3081/3082 控制面不启动/停止/重启引擎（409 `desktop-managed`），桌面应用运行中（按进程探测；探测失败按只读保守处理）或 `profiles/desktop/lock` 存在时修复/插件增删改/更新等写操作只读（409 `desktop-locked`），应用完全退出后可离线修复与改插件；只读诊断/verify/preview 保留；web 行为不变。
- **桌面已知未适配（1.3.0-rc.3 真机实测，待修）**：① preflight 未扫描桌面引擎 `app.asar/dsh/node_modules`，会把内置的 `@deepseek-ai/dsh-experimental-plugin-market-bundle` / `@deepseek-ai/dsh-experimental-forge-bundle` 误报为坏 bundle（引擎实际可启动；**不要隔离**这两个官方包）；② 右侧栏 mod 体检入口仍依赖 3081 控制台，桌面形态不自启 3081/3082，当前会连接失败。详见 [releases/1.3.0-rc.3.md](releases/1.3.0-rc.3.md)。

## 三、旧版本（0.9.1 之前）为什么不支持

- `dsh-plugin-manager-pro` 的 0.9.1 之前版本（含 `0.9.1-rc2`）**已淘汰**：存在已知供应链风险，且 Node < 22.14 加载即崩；npm 上已挂**强化弃用提示**（不删包，历史版本仍可安装，但不要用）。
- 升级路径：`dsh plugin --profile web remove dsh-plugin-manager-pro && dsh plugin --profile web add dsh-drydock@1.3.0-rc.3`（0.2.x 引擎也可用 `@1.2.4`；显式版本号不受 24h 冷静期影响），详见 [INSTALL.md](INSTALL.md) §10。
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
2. 引擎跨大版本（如 0.2.x → 0.3.x）前先看 [releases/](releases/) 与 [FAQ.md](FAQ.md)「0.3 升级前检查清单」：**0.3.0-rc.1 起由 1.3.0-rc.3（`next`）适配**（仅 web 形态实测 0.3.0-rc.2）；先装适配版、再升引擎。`latest` 1.2.4 的 `engines.dsh` 上界仍是 `<0.3.0-0`，0.3 的 profile 加载会跳过整个不满足要求的 bundle（连它的 patch 一起）；不要用 `compatibility.json` / `dsh plugin --profile web allow-version` 对 1.2.x 强行豁免当作已适配。
3. DSH 0.3 自身把 Node 下限抬到 `^24.22.3 || >=26.13.1`（本包 `engines.node` 仍是 `>=22.12.0`）；升级 DSH 前先把 Node 升到位并备份 `~/.dsh`。
4. 官方桌面版升到 0.3.x 后，`1.2.3-desktop.1`（及任何不含 0.3 的版本）同样会被跳过；**0.3 桌面形态未实测**，桌面版自动更新前先确认 drydock 桌面通道已有 0.3 适配版。
5. 升级前建议记一次 `npx dsh-drydock --status` 的输出（含最后一条 `health.log`），出问题时便于对比。
6. 引擎有内置插件管理器（≥0.1.6）；本包接管时靠 `cordis.patch.yml` 停用它（仅网页/非 desktop profile；官方桌面形态保留官方页）。若引擎改了这个内部行 id，本包需要跟随发版——请先看发布说明再升级引擎。
