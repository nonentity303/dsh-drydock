# 架构（dsh-drydock，原名 dsh-plugin-manager-pro）

> **状态注记（2027-01-02）**：1.3.2 正式版已发布到 npm `latest`；下文候选/history 字样与旧指纹均属发布前记录，最终发布物见 [1.3.2 发布说明](releases/1.3.2.md)。

> 面向读者：想知道「它由哪些进程、文件、槽位组成，边界在哪」的人。
> 命令与退出码见 [LAUNCHER.md](LAUNCHER.md)；发布与打包见 [RELEASING.md](RELEASING.md)；使用说明见仓库根 [README.md](../README.md)；版本变更见 [CHANGELOG.md](../CHANGELOG.md)。
>
> 本文描述**当前开发树**（`master` 分支）的实现；版本号以 `package.json` / `status.json` 与 README 徽章为准，不在正文写死。代码锚点一律写「文件 + 符号名」——行号会随源码变动，不写入文档。

## 1. 一图看懂

```text
            ┌──────────────────────────────────────────────────────────────┐
   浏览器 ──▶│ 3080  dsh 引擎（DeepSeek Harness web）                       │
            │        ├─ 插件页（本包接管：main key=plugins + 五分区）        │
            │        └─ /rescue 救援页 ← 本包 host 用引擎 webServer 注册     │
            └──────────────────────────────────────────────────────────────┘
                    ▲ 自检/修复/拉起/停止（HTTP 握手 + 身份指纹）
                    │
            ┌───────┴───────────────────────┐        ┌──────────────────────────┐
            │ 3081  open-boot（唯一网页入口）│        │ 3082  rescue-daemon       │
            │  GET /            启动页       │        │  GET /        救援页      │
            │  GET /rescue      救援页       │        │  GET /api/verify|status   │
            │  GET /api/status               │        │  POST /api/fix|start|stop │
            │  POST /api/boot（单飞）        │        │  （独立备份入口，默认 3082）│
            │  /rescue/api/*（复用 3082 实现）│        └──────────────────────────┘
            │  锁端口 = 3081+1000 = 4081     │
            └───────────────────────────────┘
                     │  纯 Node，不依赖主进程；主引擎挂了仍可用
                     ▼
            <profile>/package.json · cordis.patch.yml · plugin-manager.json
                     （自检/修复/隔离只碰这几个文件 + node_modules）
```

**为什么要有独立进程**：`/rescue`（3080）是本包 host 侧通过引擎 `webServer` 注册的（`lib/index.js` 的 `ctx.inject(["webServer"])` → `webServer.register({ path: "/rescue" })`），**引擎起不来它就一起没了**。3081/3082 的服务是纯 Node 进程，不 import 引擎，所以引擎宕机时仍能自检、修复、把引擎拉起来。

## 2. 进程 / 端口一览

| 端口 | 归属 | 角色 | 代码 | 健康判据 |
|---|---|---|---|---|
| **3080** | dsh 引擎 | 主界面 + 本包 host + `/rescue` | 引擎自身 | **HTTP 握手 + 身份指纹**（`enginectl.engineHealth`） |
| **3081** | `bin/open-boot.mjs` | **唯一网页入口**：启动页 `/`、救援页 `/rescue`、`/api/status`、`POST /api/boot`、`/rescue/api/*` | `bin/open-boot.mjs` | `GET /api/status` 的 JSON `app === "dsh-open-boot"`（`enginectl.launcherHealth`） |
| **3081+1000 = 4081** | `bin/open-boot.mjs --supervise` | **守护单实例锁**（`--port N` → 锁端口 `N+1000`，只 bind 回环） | `open-boot.mjs` 的 `acquireLock` / `--supervise` | 能 bind 锁端口 = 本机没有第二个守护 |
| **3082** | `bin/rescue-daemon.mjs` | **独立备份救援入口**（`verify/fix/start/stop/status` API） | `bin/rescue-daemon.mjs` 的 `PORT_DEFAULT` | `app === "dsh-rescue-daemon"` |

- 端口被**非本工具进程**占用 → 明确报错退出，**不静默漂移**（`open-boot` exit 1；`rescue-daemon` exit 1）。
- 身份常量：`PID_APP = "dsh-web-engine"`、`LAUNCHER_APP = "dsh-open-boot"`、`RESCUE_APP = "dsh-rescue-daemon"`（`lib/enginectl.mjs`）。
- **多实例/测试逃生门**：环境变量 `DSH_ENGINE_PORT` 覆盖引擎端口（默认仍是 3080）—— `lib/enginectl.mjs` 的 `ENGINE_PORT`。
- **启动页的三种等价写法**：同机同端口的 `http://127.0.0.1:<端口>/`、`http://localhost:<端口>/`、`http://[::1]:<端口>/` 都能正常驱动写接口（同源白名单，见 §7 写接口防护）；换端口必须用同一个端口打开页面。

## 3. 插件页：五个分区与槽位契约

### 3.1 接管第一步：patch 层（包内 `cordis.patch.yml`）

官方 0.1.6 起自带插件管理页（行 id `ui-plugin-manager`，见 `@deepseek-ai/dsh-web-app/cordis.patch.yml`）。**同名槽位不能有两个宿主**，所以本包在 `cordis.patch.yml` 里做两件事：

| 动作 | 内容 | 原因 |
|---|---|---|
| 停用内置页（仅网页形态） | `- id: ui-plugin-manager` / `disabled: !!js "ctx.get('profileContext')?.name !== 'desktop'"` | 网页 profile：内置页与自研页都声明 `plugins.*` 子槽位 → 不关掉会冲突；官方桌面 profile：保留官方插件页（由 Electron 独占管理） |
| 插入自己的行 | `- insert: [{ id: drydock, name: 'dsh-drydock' }]` | **不与官方 `plugin-manager` 行 id 同名**（同名会让 profile 直接崩：`TypeError: duplicate loader entry id`）；旧包用行 id `plugin-manager-pro`，两代并存时各自只动自己的行 |

> 设置页那个只读清单 tab（`ui-settings-plugin-inventory`）**不再停用**：自研 tab 的 id 已从 `all` 改成 `pluginManagerPro`，不再冲突。
>
> 桌面形态（页面协议 `dsh-app:` 或远端快照 `hostForm=desktop`）下，下面的客户端三处槽位**不注册**，避免与官方插件页同名 key 冲突；`plugins.*` 子槽位由官方页自行声明。

### 3.2 客户端注册面（`src/client.jsx` → 构建产物 `lib/client.js`）

| 注册点 | key / id | 作用（仅网页形态；桌面形态跳过） |
|---|---|---|
| `main` | `key = "plugins"` | 主面板（插件页本体） |
| `sidebar.panellist` | `id = "plugins"` | 侧边栏一级入口「插件管理」 |
| `settings.plugins.tab` | `id = "pluginManagerPro"` | 设置 → 插件里的同名 tab（旧路径兼容） |

### 3.3 槽位契约：声明 7 个，真正渲染 3 个

`main` 注册时用 `children` **声明内置页原来的 7 个 `plugins.*` 子槽位**（`src/client.jsx` 的 `main` 注册），保证第三方插件往这些槽位注入的配置卡片有家可归：

| 子槽位 | kind | 本页是否渲染 | 渲染出口（代码） |
|---|---|---|---|
| `plugins.item` | list | ✅ | 官方插件卡片的摘要/配置页：`renderSlot("plugins.item", { view: "summary" \| "page" }, { only })` |
| `plugins.row.config` | keyed | ✅ | 行内摘要 + 展开的配置卡片：`renderSlot("plugins.row.config", { view }, { entryKey })` |
| `plugins.bundle.config` | keyed | ✅ | 包级配置卡片：`renderSlot("plugins.bundle.config", { view: "page" }, { entryKey })` |
| `plugins.bundle.activation` | keyed | ❌ 只声明 | — |
| `plugins.detail.actions` | list | ❌ 只声明 | — |
| `plugins.detail.badge` | list | ❌ 只声明 | — |
| `plugins.detail.section` | list | ❌ 只声明 | — |

规则与由来：

- `renderSlot` 只有**声明了 `plugins.*` children 的那条 `main` 注册**拿得到（框架契约）—— 这是"必须自己当宿主、不能只读别人的槽位"的原因。
- **未注册的键不会生成空按钮**：配置入口按 `plugins.row.config` / `plugins.bundle.config` 的**已注册键快照**渲染（`keysOf(...)` + 槽位版本订阅）。
- key 约定：`plugins.bundle.config` 的 key = **包名**；`plugins.row.config` 的 key = `<包名>#<行id>`（例：`dsh-free-search#web-search-free`）。
- 老引擎（无这些槽位）不报错：注入是静默 no-op，页面按自有数据渲染。

### 3.4 页面的五个分区

| 分区 | 内容（实现见 `src/client.jsx`） |
|---|---|
| **官方内置（可选）** | 默认未启用的官方组合包（`agent-team-profile` / `voice-input` / `auto-review`…）、自带配置页的官方插件（`plugins.item`）、版本豁免 |
| **全部插件** | 插件清单：搜索、分类折叠（必须/推荐/可选）、来源筛选（架构自带/用户安装）、启停、行内配置、行内卸载、版本与来源 |
| **插件市场** | 目录 → 一键安装（npm 优先，GitHub 走内置下载器） |
| **操作与场景** | 卸载影响预览/体检、操作历史（撤销）、场景方案 |
| **维护** | 更新源、启动前自检、**救援中心**（一键修复/重启引擎/失败插件自动隔离）、下载目录、可卸载的 profile 依赖 |

## 4. 状态落地：patch 文件与侧车

### 4.1 开关（`<profile>/cordis.patch.yml`）

- `writeDesiredState()`（`lib/index.js`）**只改自己写的行**：新增行带 `commentBefore = "Managed by dsh-drydock. Remove this row to return control to higher-level configuration."`（改名前的旧行带 `Managed by dsh-plugin-manager-pro` 标记，仍被识别为自有行），已有行按 id+name 精确匹配后才改 `disabled` —— **用户自有的补丁行不会被碰**。
- 救援/隔离写的是 `{ id, name, disabled: true }`（同样带归属标记），可逆；改前一定留 `.rescue-bak-<时间戳>` 备份。
- 写盘走「临时文件 + `rename`」的原子写（`atomicWrite`），避免半截 YAML。

### 4.2 侧车（`<profile>/plugin-manager.json`，v2）

| 字段 | 内容 | 上限/说明 |
|---|---|---|
| `version` | 侧车 schema 版本（当前 **2**，v1 只有 `sources` + `rescue`，读取时自动补默认值） | `SIDECAR_VERSION` |
| `sources` | 更新源列表（名称/URL/启用/官方/类型 `registry\|github`） | 默认：npm 官方源、GitHub 官方仓库、npmmirror 镜像 |
| `rescue.autoQuarantine` | **自动隔离开关（默认 false）** | 见 §7 |
| `overrides.source` | 来源人工修正：包名 → `npm` / `github` / `local` / `builtin` | 非法标签丢弃 |
| `history` | 操作历史（卸载/启停/隔离/场景/重置开关），含 `undo` 描述 | 最多 **20** 条（`HISTORY_MAX`），新→旧 |
| `scenarios` | 场景方案 `{id, name, createdAt, updatedAt, states}` | `states` = `configId → bool` |
| `pendingRemovals` | Windows 文件锁导致删不掉的包目录，下次启动重试 | 见 §6 |
| `failureStreak` | 自动隔离的连续失败计数 `configId → 次数` | 跨启动累计，上限 16（H3） |

侧车是**纯本地文件**（不外传）；读不出/坏了就回落默认值，不阻塞启动。

## 5. 健康判定口径：HTTP 握手 + 身份指纹

| 探测 | 判据 | 代码 |
|---|---|---|
| 引擎 | `GET http://127.0.0.1:<engine>/` 返回 **HTTP 200–499** 且响应体含身份指纹之一：`dsh web authentication required` / `__DSH_BOOT__` / `DeepSeek Harness` / `dsh-api-gateway` | `enginectl.httpProbe` / `engineHealth`（`ENGINE_MARKERS`） |
| 启动器 | `GET /api/status` 的 JSON `app === "dsh-open-boot"` | `enginectl.launcherHealth` / `identifyLauncherJson` |
| 救援守护 | 同上，`app === "dsh-rescue-daemon"` | 同上 |
| 纯占用（不算健康） | `net.connect` 能连上 → 只说明"端口有人听" | `enginectl.probe` |

**裸 TCP 监听器一律判不健康**——这是刻意的：避免把"端口上有别的程序"误报成"引擎已就绪"。同理，`stopEngine()` 结束进程前做三重校验（pid 存活 / 进程镜像是 node·dsh / 端口占用者与记录的 pid 一致），不过就拒绝（需要时页面可"强制停止"）。

> ✅ **已修复（2026-11-28，1.1.0 起）**：引擎进程被**不写 PID 文件的路径**替换（引擎自重启 / 外部 restart helper 孤儿化新进程）后 `.rescue-daemon.pid` 陈旧 → 三重校验拒绝 → `/plugins` 重启引擎死锁的问题。`lib/enginectl.mjs` 已补两处：① 记录 pid 已死 + 端口有主时的**收养分支**（对端口主人跑镜像/命令行/身份指纹同强度校验，全过则改写 PID 文件，`pidSource=adopted`）；② 端口主人 ≠ 记录 pid 且记录已死时的 **PID 补写**（`refreshEnginePid`，`pidSource=portOwner`）。校验逻辑本身仍保留（PID 复用误杀保护）；极端环境探测不可用时仍可 rescue 页人工「强制停止」兜底。完整时间线与取证见工作区内部会话总结（不随仓库分发）。

## 6. 卸载事务（数据流）

```text
预览（只读） ──▶ 备份 ──▶ 删除 ──▶ 启动前自检 ──▶ 失败则回滚
   │              │        │           │              │
   │              │        │           │              └─ 恢复 package.json + cordis.patch.yml 备份，
   │              │        │           │                 按原 spec 重装依赖
   │              │        │           └─ verifyProfile（坏 bundle / 坏 patch 立刻暴露）
   │              │        └─ pnpm remove + 移除 bundles/开关行（可级联）
   │              └─ package.json / cordis.patch.yml → *.rescue-bak-<ts>
   └─ 影响预览 + 体检（依赖断裂 / patch 残留 / service·端口冲突）+ 结论行 safe|caution|risky
```

- **删不掉的目录**（Windows 文件锁）登记进 `pendingRemovals`，下次启动自动重试（`retryPendingRemovals`）。
- **卸载管理器自身**时先调用包内 `bin/open-boot.mjs --uninstall --profile <profile>` 清理开机自启/守护/shim（旧版本没有 `--uninstall` → 记为 `skipped`，不阻断卸载）。
- 每一步都写进侧车 `history`，可一键撤销（`undoOperation`）。

## 7. 救砖链路

| 能力 | 实现 | 触发方式 |
|---|---|---|
| 启动前自检 / 修复 | `lib/preflight.mjs` 的 `verifyProfile` / `fixProfile`（与 host 内方法同源） | 网页按钮、`--repair-only`、救援页 |
| 隔离启动期失败的条目 | `isolateFailedEntries()`：从引擎启动日志解析 `failed to apply loader entry …` → 往 patch 写带归属标记的隔离行（可逆） | 启动失败后自动重试一次（`startEngineWithQuarantine`） |
| 独立救援页 | 3081 `/rescue`（open-boot 内建，复用 3082 的 `handleApi`）、3082 `/`（rescue-daemon 自带页） | 引擎起不来时用 |
| 浮动救援球 | 页内自建 DOM（不受槽位体系影响），设置页坏了也能点 | 3080 页面右下角 🛟 |
| 写接口防护 | `guardWriteRequest`（同源 `Origin` = 同机同端口的 `127.0.0.1` / `localhost` / `[::1]` 白名单，**不按 `Host` 头派生**；缺 `Origin` 仍须令牌 + 每进程令牌 `X-DSH-PM-Token`）+ `createSingleFlight`（boot/start 并发第二个 → 409） | 见 [LAUNCHER.md](LAUNCHER.md) §4 |

自动隔离**默认关**（`rescue.autoQuarantine = false`），且只隔离连续失败达阈值的插件，界面骨架/基础设施条目在保护集内。

## 8. 文件地图

**profile 目录（`~/.dsh/profiles/<名字>/`）**

| 文件 | 归属 | 说明 |
|---|---|---|
| `package.json` | 引擎 + 本包 | 已装插件清单；卸载/安装会改写（改前备份） |
| `cordis.patch.yml` | 引擎 + 本包（带归属标记的行） | 启停与隔离 |
| `plugin-manager.json` | 本包 | 侧车状态（§4.2） |
| `*.rescue-bak-<ts>` | 本包 | 事务与修复的备份（可回溯） |
| `.rescue-daemon.pid` / `.open-boot.pid` | 本包 | 引擎 / 启动器的 pid + 归属信息（JSON） |
| `rescue-daemon.log` / `open-boot-supervisor.log` / `health.log` | 本包 | 引擎日志、守护日志、自检留痕（`health.log` 轮转 7 天 / 1000 行） |
| `open-boot-autostart.vbs` / `open-boot-ui.vbs` | 本包 | 开机自启包装脚本（仅 `--install-autostart` 写；1.2.0 起另复制一份到外置根） |
| `.drydock/last-good/<profileKey>/` | 本包（1.2.0 A1） | last-good 快照槽（`state.json` + `snapshots/<seq>-<ts>/`；白名单配置，绝不含凭据/会话） |
| `.plugin-manager/backups/<id>/` | 本包（1.2.0 B1） | 卸载备份包：`manifest.json` + `files/` + `rescue/rescue.mjs`（零依赖救援控制台） |
| `.plugin-manager/snapshots/<ts>/` | 本包（1.2.0 E5） | profile 最小快照（4 个配置面文件；同内容去重、保留 20 份、fail-open） |
| `.drydock/autostart-installed.json` / `.drydock/autostart-heal.json` / `autostart.disabled` | 本包（1.2.0 E2） | 自启安装标记 / 自愈防抖状态 / 卸载墓碑（墓碑存在时自愈不得复活） |
| `vendor/downloads/*.tgz` | 本包 | 归档暂存（仍被依赖引用的不删） |

**仓库模块**

| 路径 | 职责 |
|---|---|
| `lib/index.js` | host 侧：清单/启停、事务化卸载与体检、历史/场景、市场、更新源聚合、`/rescue` 路由 |
| `lib/remote.js` | Typert 远程契约（客户端 ↔ host 的方法与载荷） |
| `lib/client.js` | 客户端 bundle（由 `src/client.jsx` 经 `node build.mjs` 打包生成，**不手改**） |
| `lib/readme-intro.js` | **插件简介提取（1.3.2 摘要全文）**：`extractIntro` / `readmeIntro` 仍是 80 字短简介（+ `…`）；`extractIntroFull` / `readmeIntroFull` / `readmeIntroInfo` 返回不截断全文，short / full 共用同一「文件@mtime」缓存（README zh → `package.json.description` → README.md 同优先级）；host `project` / `list` / `snapshot` 同时投影 `description`（80 字短）与 `descriptionFull`（不截断；旧宿主无该字段） |
| `lib/bundle-owner-rows.mjs` · `src/mod-cards.mjs` | **1.3.2「全部插件」页 mod 卡片**：`bundle-owner-rows` 只读用户已声明 bundle 的 `dsh.bundle.patch` 顶层 insert 行，按 `configId` / `moduleName` 定 entry → bundle 归属（不运行期调 `listBundles`；`resolveBundlePatchFile` 拒绝对路径、`..` 与 realpath 符号链接越界；同 id 同 name 跨 bundle → `null`；坏文件只退回无归属；host 缓存签名含依赖规格、bundle `package.json` 与各 patch 的 `mtimeMs:size`，缺失 / 非法也记入）；`src/mod-cards.mjs` 是客户端纯函数（`modCardKey` / `groupModCards` / `buildModSections` / 手风琴 / 仓库链接；`onlyUpdatable` 只裁剪可见成员，bundle 卡 canonical primary / section / summary / 来源不漂移），被 `src/client.jsx` import，也可 `node --test` 直接单测；`cardSummaryOf` 优先 `descriptionFull`，缺失 / 空白回退 `description`；`buildModSections` 搜索含 `descriptionFull`；客户端仅 `summaryHasMore`（`card.summary !== "" && card.summary !== entry.description`）时显示摘要按钮（完整短摘要 / 内置简介 / 旧宿主无完整全文不显示） |
| `lib/preflight.mjs` | standalone 自检/修复/隔离（无引擎依赖） |
| `lib/uninstall-verify.mjs` | **卸载口径同步（1.2.0）**：3080 host 与 3081 open-boot 共用的后置条件（依赖 / bundles / patch 残留 / 仅新增问题才失败；残留只 warning）+ `pnpmRemoveArgs`（卸载排除 24h 冷静期） |
| `lib/enginectl.mjs` | 引擎探测/拉起/停止、PID 文件、写接口防护共享件 |
| `bin/open-boot.mjs` / `bin/dsh-boot.mjs` / `bin/rescue-daemon.mjs` | 三个命令行入口（见 [LAUNCHER.md](LAUNCHER.md)） |
| `lib/capabilities.mjs` | 形态能力表（web / desktop 各一张，键集合一致 + 每项一句中文理由）—— **唯一的能力开关事实来源** |
| `lib/envprobe.mjs` | 环境探测：形态判定（`web`/`desktop`/`unknown`）+ home 候选 + 桌面锁 + 宿主版本 + 端口候选 |
| `lib/host-profile.mjs` | **首启探测与画像持久化**：`<DSH_HOME>/.drydock/host-profile.json`（模式/证据/时间，TTL 30 天，原子写、坏缓存自愈） |
| `lib/host-registry.mjs` | **环境专属模块登记 + 惰性装载 + 剥离清单**：能力不满足的模块不 `import`；`auditModules()` 出行数 |
| `lib/boot-snapshot.mjs` | **启动配置快照 + 差异告警**（DESIGN_1.0.5）：`<profile>/.plugin-manager/boot-snapshot.json` 按引擎端口分键；`captureEngineState` / `diffEngineState` / `classifyDiff`（history 定性）/ `updateEngineSnapshot` |
| `lib/self-update.mjs` | **自更新**（1.1.0 起）：权威源校验 / SRI 下载 / 暂存 / `--now` 起 detached worker（停引擎→装→健康检查→重启，失败回滚）/ 状态 `self-update.json`；`readSelfUpdateStatus()` 同时被 CLI `--status` 与 host（1.1.4 A1 进程内）使用 |
| `lib/compat.mjs` | **兼容门禁**（1.1.1 T2）：`compat/reviewed-hosts.json` 双维度（内核 × 桌面壳）复核表 + 宿主 semver `includePrerelease` 语义；未验证宿主默认拒绝、30 天过期即失效 |
| `lib/patch-inventory.mjs` | **本地补丁清点 + 幂等重放计划**（1.1.1 T3，只提示不写） |
| `lib/host-descriptor.mjs` | **宿主描述与桌面消歧**（1.1.1 T1，只读；桌面专用只读视图，host 入口不静态 import） |
| `lib/evidence.mjs` / `lib/evidence-schema.mjs` / `lib/matrix.mjs` / `lib/badge.mjs` / `lib/verify-checks.mjs` | **证据链**（1.1.1 T4）：evidence / matrix / badge v1 的生成、校验与 30 天过期策略 |
| `lib/sources.mjs` / `lib/aggregate.mjs` / `lib/compare-versions.js` / `lib/downloader.js` | 更新源信任模型（权威层 / 兜底 / 明文门禁）、版本聚合与下载器（HTTPS + SRI，P2P 可选） |
| `bin/drydock-update.mjs` / `bin/drydock-upgrade.mjs` / `bin/drydock-verify.mjs` / `bin/drydock-matrix.mjs` / `bin/drydock-badge.mjs` | 1.1.x 新增 CLI：自更新 / 补丁清点重放 / 证据与矩阵生成 |
| `lib/watchdog.mjs` | **引擎"外灾"看门狗（纯函数）**：连续 N 次不健康才拉起、`intent=stop/restart` 让路、退避与每小时上限、两条身份判据（占 3081 的是不是自己 / 端口主人能不能收养）；由 `bin/open-boot.mjs --supervise` 执行，`test-watchdog.mjs` 用假时钟覆盖 |
| `lib/bundles-official.mjs` | 官方 bundle 目录（保护集 / 隐藏集 / 模板）：纯函数 + 静态回落副本，host 侧唯一允许新增的静态依赖 |
| `lib/official-cache.mjs` | **官方内置清单缓存（1.1.5）**：内存 Map + 单飞 + stale-while-revalidate（TTL 60s）+ 写操作后失效；不写盘、不发网络。宿主 `ctx.inject(["pluginManager"])` 注入引擎服务，四条快 RPC（`officialBundles` / `officialBundlesRefresh` / `officialSetBundleEnabled` / `officialSetVersionExemption`）把 UI 与引擎 `listBundles()` 的 ~650ms 隔开 |
| `lib/shadow-boot.mjs` | **自更新预演（1.1.5）**：隔离 `DSH_HOME` + 临时端口建 profile → 装目标版本 → 起引擎 → 就绪判据 → 停进程树 → 清理；端口守卫（拒绝 3080/3081/33080）与 `~/.dsh` 守卫、`keep` 保留现场、日志脱敏；`drydock-update --test` 与「管理器自身」卡片的「测试」按钮共用。隔离 pnpm 参数分两组：`isolatedPnpmFlags`（store-dir + `minimumReleaseAge=0`，add / remove 共用）与 `isolatedPnpmInstallFlags`（另加 `--os/--cpu/--prefer-offline`，仅 install/add 用） |
| `lib/diagnostics.mjs` | 离线只读诊断报告（不写盘、不碰锁、不启停进程）；1.2.0 A3 增 `crashAttribution` / `presetDangling`，A1 增 `lastGood` 只读段，E3 增 `backup` 探测段 |
| `lib/crash-signatures.mjs` | **崩溃归因签名表（1.2.0 A3）**：正式签名每条带脱敏样例与 sha256，`PROVISIONAL` 候选不进 doctor；裸 `ENOENT` 不命中 |
| `lib/last-good.mjs` + `bin/drydock-last-good.mjs` | **last-good 快照与回滚（1.2.0 A1）**：R1 健康 / R2 稳定窗口 / R3 崩溃签名 / R4 fail-open；`--status` / `--diff` / `--rollback --yes` |
| `lib/autostart-heal.mjs` | **自启自愈判定（1.2.0 E2）**：三项校验、30 分钟防抖、连续失败 3 次停止、墓碑不复活（纯函数） |
| `lib/rescue-external.mjs` | **救援层外置（1.2.0 E1）**：最小运行集复制 / 三方 sha256 比对 / 原子刷新 / 归属清理 |
| `lib/backup-bundle.mjs` + `assets/rescue.mjs` | **备份包与零依赖救援控制台（1.2.0 B1）**：白名单 5 文件 + sha256 + `.pre-restore-<ts>`；脚本只 import Node 内置模块 |
| `lib/profile-snapshot.mjs` | **profile 最小快照（1.2.0 E5）**：写前留 4 文件快照、同内容去重、保留 20 份、fail-open（宿主与 3081 启停/卸载/重置前接线） |
| `lib/backup-detect.mjs` | **备份能力探测与外部快照联动（1.2.0 E3）**：只读 marker 契约 + 新鲜度；外部进程失败不阻断 |
| `lib/probe.mjs` + `bin/drydock-verify.mjs --install` | **隔离试跑（1.2.0 A4）**：registry / github / 本地 tgz → 隔离 home + 端口真装一次 → 证据；**不是沙箱，不做恶意代码判定**；门禁默认关 |
| `lib/active-turn.mjs` | **活跃 turn 探测（1.2.0 B2）**：只读接口 / 会话 zstd 事件重算；读不到一律 `unknown`（绝不当作 idle） |
| `lib/rescue-profile.mjs` | 走官方通道重建救援 profile + 官方恢复后的自愈（**桌面形态整体剥离**，见 [环境自适应与剥离.md](环境自适应与剥离.md)） |
| `bin/drydock-doctor.mjs` / `bin/drydock-modules.mjs` | 诊断报告 CLI；环境剥离审计 CLI（`--audit` / `--json` / `--refresh` / `--load`） |
| `release/channels.json` | 发布通道单一事实来源（dist-tag / 预发布标识 / 安装命令），见 [版本与轨道.md](版本与轨道.md) |
| `cordis.patch.yml` | 包内 patch 层（停用内置页 + 插入自己的行） |

## 9. 相关文档

- [LAUNCHER.md](LAUNCHER.md) —— 三个 bin 的全部命令、退出码、`--uninstall` 闭环、自启、`health.log`、故障排查
- [RELEASING.md](RELEASING.md) —— 版本号、构建、打包、`check:vendor`、发布核对表、引擎升级彩排
- [releases/](releases/) —— 每个版本的发布说明；[CHANGELOG.md](../CHANGELOG.md) 是脚本生成的汇总
- 仓库根 [README.md](../README.md) —— 安装/升级/回退、权限与数据范围、引擎兼容性矩阵、常见问题
