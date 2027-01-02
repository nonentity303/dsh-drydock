# 变更日志（Changelog）

> 本文件**由脚本生成**，请勿手工编辑：发布说明改完后执行 `node tools/dev/gen-changelog.mjs`。
> 校验：`node tools/dev/gen-changelog.mjs --check`（不一致 → exit 1）。
>
> 数据来源：`docs/releases/*.md`（每个版本倒序排列，完整说明见对应文件）；生成规则见 [`tools/dev/gen-changelog.mjs`](tools/dev/gen-changelog.mjs)。
> 日期口径：发布说明里的内联日期，或脚本内 `RELEASE_DATES` 表（来源逐条列在脚本注释里）；**找不到出处就不写日期**
> （新版本发布后把发布日期回填进发布说明再重跑本脚本即可 —— 见 `docs/RELEASING.md` §10 第 13 步）。
> GitHub Releases 另见 <https://github.com/nonentity303/dsh-drydock/releases>。

## [Unreleased]

> 尚未发布的改动不在本文件；开发中的版本号见 `package.json` 的 `version`（发布流程见 [`docs/RELEASING.md`](docs/RELEASING.md)）。

## [1.3.2] - 2027-01-02

> `dsh-drydock@1.3.2` 是 1.3.x 桌面功能主干的正式版，发布到 npm `latest` 并作为 GitHub Release 的稳定版。它在继承 `1.3.2-rc.1`～`1.3.2-rc.3` 的官方桌面委托能力之上，补齐 issue #28/#29 的修复与部分安装加速、Web「全部插件」的 bundle 卡片与折叠菜单、卸载隔离预演，以及隐藏标签预演收敛、管理器自身版本口径、场景撤销持久性三项修复。`market` 仍不开放，留待 1.3.3。

### Changed · 变更

- **委托面板**：drydock 自有侧边栏入口进入官方 `pluginManager` 委托面板，保留官方「插件」页。桌面 `mode=delegated` 下启停、更新、隔离、安装、卸载、官方可选包与版本豁免交由官方执行；`local` / `engine` / `market` 仍不开放。
- **安装、自更新与安全救援**：`inspectInstall` 只读检查，`installBundle` / `cancelInstall` 走委托；自更新先隔离预演，再经官方 `updateBundle`；`fixProfile` / `repairHarness` 只通过官方修复路径，`restartHarness` 只给出手动重启指引。
- **操作历史、撤销与场景**：委托面板提供官方可选包、操作与场景页签。可撤销启停、隔离、官方 bundle 开关、安装、卸载、更新与场景应用；场景保存在 drydock 侧车，应用前预览，确认后逐条走官方 `setPluginEnabled`。详细边界见 [1.3.2-rc.3 发布说明](1.3.2-rc.3.md)。
- **按用户安装的 bundle 聚合卡片**：从磁盘读取已声明的用户 bundle 及其 `dsh.bundle.patch` 顶层 `insert` 行，建立 entry → bundle 归属；不依赖运行期 `listBundles`。bundle patch 只允许包内相对路径，跨 bundle 的歧义归属不猜测；取不到归属时回退按 packageName 聚合。子包保持各自 origin，显示「子包」徽章；分区、来源计数和摘要取 canonical 主条目。
- **向下展开与手风琴**：卡片菜单展示摘要、子包包名、逐条目的启停 / 更新预演 / 市场详情 / 配置槽位 / 自选更新源 / 仓库链接 / 卸载。同一时间只展开一张卡；操作、快照变更或切换筛选后自动收起。
- **摘要跟随界面语言、支持全文**：摘要按宿主当前 locale 读取包内官方 `locale/<lang>.json`，切换语言即时重渲染。默认显示三行（54px）预览；仅当完整摘要确实比短简介更丰富时显示展开按钮，展开可读全文。搜索覆盖各语言摘要及 `descriptionFull`；「仅可更新」不改变卡片的 canonical 主条目、分区或摘要。
- **隔离卸载预演**：Web 增加 `modUninstallRehearse` / `modUninstallRehearseStatus`，桌面委托也接入同一通过记录。预演在隔离目录按真实卸载的移除计划执行：装依赖、运行 `dsh plugin remove`、清理隔离 profile 的依赖 / bundles / patch、自检并验证可启动；通过才解锁确认卸载，记录 10 分钟有效且计划变化即失效。管理器自身不经此预演。
- **隐藏标签也能收敛**：卸载预演在前台切到后台时仍按真实截止时间轮询终态；主页保持正常时显示「预演中…」，宿主已通过则回到前台立即可确认；取消后重新打开必须重新预演。
- **管理器自身版本**：自身版本以当前 profile 已安装的权威 manifest 为准，不受 registry 旧 latest 或缓存影响；刷新 / 切标签保持 `1.3.2`，隔离预演默认目标为当前版本。
- **场景撤销真实落盘**：撤销后回读 desired 配置与历史侧车，确认真实回退才标成功；Web 失败不标已撤销、桌面委托只有实际 changed 才标成功，重载后状态一致。
- **预演与卸载参数分离**：隔离 `remove` 只带 `--config.store-dir` 与 `--config.minimumReleaseAge=0`；`--os/--cpu/--prefer-offline` 只用于 `install` / `add`。
- **超时回收与恢复**：自更新 worker 与隔离预演超时按进程树结束并等待退出；安装失败、回滚撞锁也恢复引擎；回滚失败如实返回。
- **陈旧锁、看门狗维护窗口与官方可选包**：`busyState` 解析锁内 PID 判活且不删锁；更新期间写维护意图，让看门狗在窗口内让路；官方可选包不再误报为声明缺失。
- **3081 启动器**：`/rescue` 慢启动沿用调用方的 `waitMs`（默认 90s）；回收旧启动器前校验命令行中的脚本、端口与 profile，降低 PID 复用误杀面；POSIX 与 `--uninstall` 路径的残余风险见「已知限制」。
- **安装加速（issue #29 部分）**：安装 / 回滚 / 隔离预演使用 `--config.minimumReleaseAge=0`、平台裁剪与 `--prefer-offline`；未加 `--offline`、`--trust-lockfile` 或 `--ignore-scripts`。
- **兼容口径**：Node `>=22.12.0`；DSH `>=0.1.7-rc.2 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0`。
- **发布物**：最终修复源码树的 `npm pack` tgz（文件名 `dsh-drydock-1.3.2.tgz`，86 files）；以 CI `verify` 打包、`publish` 上传的同一 sha256/512 为准。`lib/index.js` = `E6BE8A52A2DD84E28E03AA3895608FE5879C3A58B3E4DA476D8C7D4D6731FEE9`（454077 B）；`lib/client.js` = `983586571FF6940D4B397E1181D447D58B75112EC4A29003233392D140CC3D2A`（310577 B）。这些是接管 r4/r5 的最终 P1 修复构建，不再是 r5 的旧哈希。
- **三项 P1 回归（最终源码）**：`test/test-regression-a-uninstall-flow.mjs` 44/44、`test/test-regression-b-self-version.mjs` 23/23、`test/test-regression-c-undo.mjs` 59/59；修复前源码上均有可复现的失败断言（B 修复前 11 条失败）。r4 全量 103 段 EXIT=0 是此前快照；最终工作树还改变了源码与测试，以下最终发布门禁/全量结果覆盖最终字节。最终全量链包含 `test-security-provenance.mjs`、`test-downloader.mjs`、`test-ux.mjs`、`test-launcher.mjs`、`test-docs.mjs` 以及其余构建 / 契约 / 集成 / UI / 桌面适配套件；结果见下条。
- **实测更迭**：Edge 159 隔离 Web 覆盖隐藏预演、取消重开、场景应用/撤销/reload、真实卸载预演与确认，详见 `dev-docs/drydock-1.3.2-追加验收-20270102/报告.md`；Firefox 162.0.2 最终实机 A/B/C 通过、系统常规安装版经交互会话启动，详见 `dev-docs/drydock-1.3.2-firefox补测-20270102/报告.md`。billion-context@0.1.219 只是隔离后置条件测试，不加入发布物依赖。
- **最终字节验证**：对最终源码树的隔离工作副本执行 `npm ci`、构建（两个 lib 哈希与上列最终哈希一致）与全量 `npm test`：EXIT=0，321.6s，6004 行（含安全溯源、下载、UX、启动器、文档与其余全部套件）；随后 `test/test-docs.mjs` 24/24、`gate-check --json` EXIT=0、`release-ready --tgz` 全项通过。
- **发布物指纹**：最终 tgz 858,012 B、86 files，SHA-256 `D84BE4A51474A19D3CEF0CD5F72252A542F034B920356B9C956ED96CB727C1E9`；npm SHA-512 integrity `sha512-BVAhP2JTSxc2U82xE4NZA0PiJNaUne2XumFk3PXNn19hbvtnmXwgGg1lTo/TyIcfdMNEwf44x+Cg5IY0jhIkDg==`。registry 下载件、GitHub Release 附件与本地最终 pack 三处逐字节一致。
- **提交、tag 与 CI**：发布内容提交 `99002dde8378bf43333c32baf781e5dc92d1ac5d`；首个 Test run `53246266072` 因新加启动器身份用例在 POSIX 仍拿 Windows 路径作夹具而 7 个 Linux/macOS unit 失败，Windows 通过。仅修测试夹具（不改发布源码）的 `590819644e9d4bff21153662a0458f18199976cc` 已推送，定向用例 12/12；最终 master Test run [`53247367229`](https://github.com/nonentity303/dsh-drydock/actions/runs/53247367229) **success**（30 jobs）。轻量 tag `v1.3.2` 指向最终 HEAD；Release to npm run [`53248322433`](https://github.com/nonentity303/dsh-drydock/actions/runs/53248322433) **success**，`verify` 与 `publish` 都绿，未重打 tag。
- **registry 与 GitHub Release**：npm `latest=1.3.2`，`next=1.3.2-rc.3`、`desktop=1.2.3-desktop.1` 未动；`https://registry.npmjs.org/-/npm/v1/attestations/dsh-drydock@1.3.2` HTTP 200、2 份 attestation（npm publish 与 SLSA provenance v1）。GitHub Release [`v1.3.2`](https://github.com/nonentity303/dsh-drydock/releases/tag/v1.3.2) 为最新正式版（非 draft、非 prerelease），仅 1 个附件 `dsh-drydock-1.3.2.tgz`，GitHub digest `sha256:d84be4a5…c1e9`；正文取公开区 3796 字符，不含内部区。发布后 `status.json --write --online` 已回读三通道。未对用户 live 3080/3081 执行安装或重启，留给用户自行升级。

> 完整发布说明：[`docs/releases/1.3.2.md`](docs/releases/1.3.2.md)

## [1.3.2-rc.3] - 2026-12-30（预发布）

> 预发布（已发布 npm `next`）：`dsh-drydock@1.3.2-rc.3`，semver 低于正式版 `1.3.2`；只投 npm `next`。`latest` 仍为已发布的 `1.3.1`，`desktop` 通道仍为 `1.2.3-desktop.1`。引擎范围不变：`>=0.1.7-rc.2 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0`。装法：`dsh plugin --profile web add dsh-drydock@next`（或 `@1.3.2-rc.…

### Added · 新增

- **桌面官方可选包管理入口**：委托面板新增「官方可选包」页签，复用 Web 端同款官方清单组件与宿主 `officialBundles` / `officialBundlesRefresh` 缓存（按能力与主题门控），列出官方可选 bundle 的启停状态；开启/停用经官方 `officialSetBundleEnabled`，版本豁免/撤销豁免经官方 `officialSetVersionExemption`，由官方 `pluginManager` 执行。桌面仍**不抢占官方 `plugins` 页**：官方「插件」页照旧保留，drydock 只在自己侧边栏的「插件管理」入口里增加页签，不注册或接管官方 `plugins` id/key、不改官方页的槽位。「自带配置页的官方插件」不在 drydock 面板内重复渲染，条目标题旁改成指向官方「插件」页的准确说明，并提供「打开配置页」按钮，经官方 `pluginNavigation.openItem(id)` 跳到对应官方条目；官方导航服务不可用时如实提示到「插件」页手动打开，不显示错误的「插件管理」页指引。
- **桌面操作历史 / 一键撤销**：委托面板新增「操作与场景」页签，复用同款 `HistoryPanel`。桌面委托成功且确实改变了状态的条目会记入历史（随 drydock 侧车 `plugin-manager.json` 持久化，跨重启保留），可按条撤销，撤销成功后用返回的 `snapshot` 立即刷新界面。覆盖的委托动作包括：条目启停（撤销恢复原启停状态）、隔离（撤销恢复被停用的条目，`RESCUE_NEVER` 保护集不动）、官方 bundle 启停（撤销恢复原状态）、安装（撤销经官方 `removeBundle` 卸载刚装上的包，校验包名/版本避免误删）、卸载（撤销经官方 `installBundle` 重装被成功卸载的包，尽量保留原 spec / 精确版本 / enabled 状态，级联卸载按依赖顺序恢复）、更新（仅在可靠知道更新前版本且来源可重装时给出撤销；经官方入口回到旧版，可能先 `removeBundle` 再 `installBundle`）。版本豁免属已接受风险的豁免，只留历史、**撤销不会自动重新授予豁免**。失败或跳过的动作不记可撤销历史；撤销调用本身失败时返回 `ok:false` + 中文说明 + 最新 `snapshot`，不标记为已撤销；已撤销记录不会二次撤销，未知记录 / 已撤销 / 无可撤销内容的记录安全返回。桌面撤销只调用官方 `pluginManager`（`setPluginEnabled` / `setBundleEnabled` / `removeBundle` / `installBundle` 等），**不 spawn pnpm、不直接写 profile 清单/patch**；来源不可恢复时不宣称可撤销，并如实提示。
- **桌面场景方案**：委托面板的「操作与场景」页签复用同款 `ScenarioPanel`。桌面 `delegated` 下保存 / 更新 / 删除场景只写 drydock 自己的侧车（`plugin-manager.json`），不改官方 profile 清单/patch；保存与更新按当前可见条目（含桌面 loader 条目，按 `configId`）记录启停状态。应用场景时：
- `dryRun=true` 为只读预览，返回既有形状的变更项（`configId` / `moduleName` / `enabled` / `current` / `changed` / `protected` / `reason` / `status`），不写历史、不触发 Agent 会话门控；
- `dryRun=false` 对每个需要变更的条目经官方 `pluginManager.setPluginEnabled(entryId, target)` 执行，**不直接 `writeDesiredState`、不直接写 profile、不等 loader 收敛写盘**；protected / `RESCUE_NEVER` / 官方 `readOnlyReason`（例如 `unaddressable` 的市场托管条目 `mkt-*`）跳过并给出中文原因；成功项记为可撤销历史（撤销回到应用前状态）；返回 `{items, scenarios, snapshot}`，`status` 取 `changed` / `failed` / `skipped` / `none`，官方返回 `restart-required` 仍算 `changed` 并带原因。实际应用沿用 `serializeGuarded` 与活跃 Agent 会话空闲检查，受写锁与官方 `operation` 约束。

### Changed · 变更

- **桌面能力口径**：`scenarios` 在官方桌面 `delegated` 下由 `later` 改为开放（与 `delegate` / `packages` / `scenarios=off` 同一套门控）；`undoOperation`、`scenarioSave`、`scenarioUpdate`、`scenarioDelete`、`scenarioApply` 加入桌面委托可放行清单，`scenarioList` 仍为只读入口。`packages=off`（`delegate='disabled'`）、`scenarios=off`、写锁 / 官方 `operation` 进行中（`locked`）、官方 manager 缺失或契约不满足（`manager`）仍拒绝写入；排队中的请求到期复检同样按同一组能力复查。`market` 仍为 `later`（市场未开放），`local` / `engine` 仍拒绝，更新源编辑、下载目录与自动隔离开关仍不开放。
- **桌面委托页导航**：`delegated` 委托页改为与 Web 相近的页签导航——保留原「我的插件 / 插件列表」页签（现有列表、检查更新、安装、卸载、自更新、预演并更新等交互与 `data-*` 钩子保持不变），新增「官方可选包」与「操作与场景」页签；切换页签后再渲染对应面板，不复制另一套业务逻辑。桌面不渲染市场页签；能力关闭时按 Web 同口径给出原因或隐藏会必然失败的写按钮（只读列表仍可看）。中英文案同步。
- **宿主侧委托方法**：`lib/dd13-runtime.mjs` 的 `desktopDelegated` 加入 `undoOperation`、`scenarioSave`、`scenarioUpdate`、`scenarioDelete`、`scenarioApply`（均仍经 `protectMethod` 门控，`scenarios` 主题继续断言 `scenarios` 能力，排队复查 `checkQueued` 覆盖 `scenarios=off` / `packages=off` 收紧）；桌面撤销历史扩展为只接受受控白名单字段的官方委托步骤（防侧车注入路径 / 命令），旧记录仍可读。Web 的本地撤销、场景保存/应用、市场与管理台原能力保持不变，两种形态复用同款 UI 组件。
- **版本口径**：README / README.en / 策略与配置 / 1.3.x 方针 / 版本与轨道 / 自更新 / RESCUE / 能力总览 / COMPATIBILITY / FAQ / docs 索引与本说明统一到 `1.3.2-rc.3`（**已发布预发布，npm `next`**）；`status.json` 的 `working.version` 同步（`generatedAt` 由生成器写入）。
- 版本统一：`package.json`、`package-lock.json` 根版本与 `status.json` working.version 均 `1.3.2-rc.3`；`dd13-policy.mjs` 的 `release='1.3.2'` 保持不变；README / README.en / docs 当前口径同步；rc.1 / rc.2 历史发布说明未改。更新后重跑 `node tools/dev/release-body.mjs 1.3.2-rc.3 --check` OK、`node tools/dev/gen-changelog.mjs --check` 无差异、`test-release-body` 15/15、`test-channels` 16 checks、`test-docs` 24/24、`test-fix-g4-docs` 20/20（输出在 `evidence-1.3.2-rc.3/docs-checks.log`）。
- 文档状态句已据本轮隔离实测与真实窗口 CUA 关键路径结果更新：不写入未实测项；完整功能人工验收仍非全覆盖。

> 完整发布说明：[`docs/releases/1.3.2-rc.3.md`](docs/releases/1.3.2-rc.3.md)

## [1.3.2-rc.2] - 2026-12-28（预发布）

> 预发布（已发布 npm `next`）：`dsh-drydock@1.3.2-rc.2`，semver 低于正式版 `1.3.2`；`latest` 仍为 `1.3.1`、`desktop` 通道仍为 `1.2.3-desktop.1`。装法：`dsh plugin --profile web add dsh-drydock@next`（或 `@1.3.2-rc.2`）。引擎范围不变：`>=0.1.7-rc.2 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0`。 仍未做完（用户 2026-…

### Added · 新增

- **桌面包安装委托（`inspectInstall` / `installBundle` / `cancelInstall`）**：委托面板在 `delegated` 模式下新增「安装插件」区，可输入 npm 包名、本地 tgz / 目录路径或 Git 地址 → 先「检查」（`inspectInstall`，只读，不写 profile）→ 仅检查通过（accepted）才可「安装」。`installBundle` 在桌面经官方 `pluginManager.installBundle(spec, options)` 执行（drydock 自己不跑 pnpm、不直接改 profile 清单）；`options` 只透传白名单字段（`requestId` / `approvedBuilds` / `registry` / `saveExact` / `enabled`）。结果区分 installed / restart-required / failed / cancelled；错误码翻译成可读文案；官方返回 `pendingBuilds`（pnpm 构建脚本待批准）时列出脚本，**必须用户显式点「允许这些脚本并重试」**后带 `approvedBuilds` 重试，绝不自动批准。安装中可「取消安装」（`cancelInstall`）。`./`、`../` 与 `file:` / `link:` 后的相对路径相对**当前 profile 目录**（典型 `~/.dsh/profiles/desktop`）解析，建议填写绝对路径；盘符 / 绝对路径原样使用。非桌面形态调用这些入口仍被拒绝；桌面委托写操作沿用活跃 Agent 会话保护与官方写锁（`package.json.lock` 存在 → `locked` 只读）；旧宿主没有这些 RPC 时界面给出中文提示。
- **桌面自更新委托（`selfUpdate` 能力开放）**：`delegated` 模式下管理台的「预演并更新」仍先走 `selfUpdatePrepare`（CLI `--fetch`：只读网络 + 暂存，不安装）；`selfUpdateTest` 仍在隔离 home / 端口做 shadow-boot（不碰当前 profile），桌面 delegated 下正向可用、受 `selfUpdate` 主题能力约束；「安装并重启」则经 `selfUpdateDecide('now')` 改为调用官方 `pluginManager.updateBundle('dsh-drydock', targetVersion)`，不再在桌面跑 CLI `--now`。仅 `update === 'registry'` 的 bundle 可更新；本地 tgz 来源的 drydock 请到官方插件页重装（官方 `updateBundle` 不管）；失败时由官方自动尝试恢复旧版，drydock 保留待处理状态并如实给出原因；成功后更新本地自更新状态并刷新当前版本。
- **桌面安全救援（`repair` 能力开放）**：`fixProfile` 在桌面先做只读校验（verify），对解析失败的坏 bundle 经官方 `setBundleEnabled(name, false)` 停用（不是 remove，drydock 不写 `package.json`）；`cordis.patch.yml` 损坏时不做任何文件写，只给出人工/离线修复指引（退出应用后 `dsh-drydock-boot --repair-only`）；最后重新 verify，返回 `ok` 与最终校验一致。`repairHarness` 按诊断出的失败条目，经官方 `setPluginEnabled(name, false)` 停用，保护集（`RESCUE_NEVER`）内条目永不自动停用，不写 reset-toggles / 补丁文件。`restartHarness` 不再返回 `desktop` 拒绝，而是**只给手动重启指引**（从系统托盘退出后重新打开 DSH 桌面版）：不 spawn pnpm、不退出或拉起 Electron，返回 `accepted:false`。右侧栏委托模式开放「安全修复 / 隔离失败条目 / 重启指引」入口；自动隔离开关、下载目录与 `setRescueConfig` 仍不开放。

### Changed · 变更

- **桌面自更新通道口径（1.3.x）**：`DIST_TAG_BY_FORM.desktop` 改为核心 `latest`（即 web / desktop / unknown 都查 `latest`）；桌面用户装核心 1.3.x 包，自更新也跟核心 `latest`。`desktop` dist-tag 停在 `1.2.3-desktop.1`（不含 0.3），只作旧件保留。CLI 的 `canSelfApply('desktop')` 仍为 false，web 的 CLI 自装路径不变。
- **桌面能力口径**：`delegated` 下 `repair`、`selfUpdate` 由拒绝改为开放（沿用 `delegate` 的 manager 门控）；`local` / `engine` / `market` / `scenarios` 仍不开放（市场与场景属 1.3.3）；外部控制台 / 只读 / 未确认宿主的判定不变。收紧口径：`rescue=off` 时 `repair` 主题关闭（`fixProfile` / `repairHarness` 被拒）且 `quarantine` 关闭，但 `restartHarness` 走 `delegate` 门控、不重复断言 `engine`，**手动重启指引仍可用**；`packages=off` 时 `delegate='disabled'`，`installBundle` / `fixProfile` / `repairHarness` / `restartHarness` 与自更新委托一并被拒；`selfUpdate=off` 仍关自更新主题。
- **新增的桌面委托 RPC**：`inspectInstall`（只读）、`installBundle`、`cancelInstall`、`selfUpdatePrepare`、`selfUpdateTest`、`selfUpdateDecide`、`fixProfile`、`repairHarness`、`restartHarness`。仍被拒绝的写入口：`resetToggles`、`undoOperation`、`setSources`、`setSourceOverride`、`setUpdateConfig`、`setRescueConfig`、`checkDownloads`（`desktop`）；`scenarioSave`、`marketSearch` 等（`later`）。
- 版本口径：README / README.en / 策略与配置 / 1.3.x 方针 / 版本与轨道 / 自更新 / RESCUE / 能力总览 / COMPATIBILITY / FAQ / docs 索引与本说明统一到 `1.3.2-rc.2`；`status.json` 的 `working.version` 同步（`generatedAt` 2026-12-28）。

### Fixed · 修复

- **verifyProfile 在真 Electron 误报 4 个官方 bundle「不可解析」**：Electron 的 fs 把 `app.asar` 当虚拟目录（statSync 报目录、openSync ENOENT）。`lib/desktop-runtime.mjs` 新增 `openArchiveFile`（临时 `process.noAsar=true` 再 openSync）与 `statArchiveFile`；`readArchiveEntry` / `resolveBundleFromDesktop` 在真 Electron 下可读 `app.asar` 内官方 bundle。`electron-run-as-node` 只读复验（`evidence-1.3.2-rc.2/smoke-electron-rescue-asar.mjs`）：4 个 bundle resolve 全为 true；`verifyProfile(真 desktop profile) = {ok:true, issues:[]}`；diagnostics 的 app.asar 项由 null 转正常。`verifyProfileNow` 同步 preflight：跳过 patch 中已 `disabled: true` 的 bundle；`resetToggles` 桌面硬拒绝（`code:'desktop'`）；`desktopFixProfile` 对官方 `management-required` 改为 `manual` 指引（不绕过官方锁）。
- **`mkt-*` 条目停用/隔离报 unaddressable**：`lib/index.js` 新增 `officialReadOnlyReason(manager, entryId)`：先调官方 `listPlugins()` 判 `readOnlyReason`（`management-required` / `unaddressable`）；`setEnabled` / `quarantine` / `repairHarness` 命中则 `skipped` + 中文指引（不调用 `setPluginEnabled`，不再报失败）；`listPlugins` 抛错时 fail-open 交回官方判定。delegated 页与救援卡片里 `entryId` 以 `mkt-` 开头的条目不显示启停按钮，改显示「由插件市场托管（无官方写地址）」（i18n `delegatedMarketManaged` / `delegatedMarketManagedHint`）。
- **delegated 桌面更新补回隔离预演**（用户反馈「更新隔离预演被阉割了」）：`dd13-runtime.desktopDelegated` 加入 `modShadowTest`（仍走 `delegate` 能力；`packages=off` / 锁 / manager 缺失仍拒）；`shadow-boot.mjs` 认桌面内置引擎（`DSH_INSTALL_DIR` → app.asar 内 `@deepseek-ai/dsh/lib/bin.js`，子进程透传 `ELECTRON_RUN_AS_NODE=1`）。delegated 页「更新」→「预演并更新」→ `modShadowTest` → pass 后才出现「立即更新」。host 侧 `desktopUpdateRehearsalGate`：无「同包 + 同目标版本 + 未过期（10 分钟）」pass 记录 → `status:"failed"`, `code:"rehearsal-required"`，不调官方 `updateBundle`；pass 由 `runShadowBootTest` 在 `state==="pass"` 时登记、更新成功后消耗。`desktopLatestTarget` / `desktopUpdateTarget` 让预演与真正更新共用同一目标版本解析。delegated 页无批量勾选：逐包固定 `single`；web 的 combined/full 不受影响；host `modShadowTest` 本身兼容 desktop combined/full。
- 事实记录：用户点更新 `@240xu/dsh-message-ops`（0.80.7→0.80.22，当时走的是未修前的官方 `updateBundle` 直更）后出现 `webserver: duplicate exact route "/api/message-ops/messages"`；该包已从真机 profile 的依赖与 bundles 中移除（非本仓库代码）。**1.3.2-rc.2 没有、也不包含这个第三方插件。**
- 文档：`docs/1.3.x版本目标与大方针.md` §4.5 1.3.3 新增「web UI 管理器多子包聚合成一张卡片」（用户 2026-12-28 要求，1.3.2 不做）；§4.4 记用户 2026-12-29 口径：**1.3.2 还剩下官方可选包管理（变相夺舍官方插件页）、回滚与场景没做，期望 ≥90% 体验和 web 看齐 → 本批只发 1.3.2-rc 预发布（next），不标 latest**。README / `docs/能力总览.md` 补上述委托能力。

> 完整发布说明：[`docs/releases/1.3.2-rc.2.md`](docs/releases/1.3.2-rc.2.md)

## [1.3.2-rc.1] - 2026-12-28（预发布）

> 预发布：本版只投 npm `next`；semver 低于正式版 `1.3.2`，`latest` 仍为已发布的 `1.3.1`，`desktop` 通道仍为 `1.2.3-desktop.1`。 装法：`dsh plugin --profile web add dsh-drydock@next`（或显式 `dsh-drydock@1.3.2-rc.1` / 离线 tgz `dsh-drydock-1.3.2-rc.1.tgz`）；桌面形态请在应用内插件页安装同一版本，或把 desktop profile 的…

### Added · 新增

- **桌面「插件管理」入口与委托面板（相对已发布 `latest` 1.3.1 的桌面用户）**：能确认官方桌面宿主且官方 `pluginManager` 契约完整时 `mode=delegated`，可经官方服务完成条目启停/隔离、插件更新、用户插件卸载、官方 bundle 开关与版本豁免、`refresh`；不跑 pnpm、不直接改写 profile 清单或 patch。`packages=off` / `rescue=off` 仍可收紧；没有合格官方管理器时回退只读并显示原因。
- 委托模式下右侧栏「快速检查与修复」（`RescueDockPanel`）保留只读诊断、启动前自检、问题条目停用与用户插件卸载，隐藏未委托的一键救援、重启、自动隔离、修复配置与下载目录；委托页底部用 `delegatedHint`、右侧栏用 `rescueHintDelegated` 说明可/不可用范围。

### Changed · 变更

- 版本线回到 **1.3.2-rc.1**（预发布，只投 `next`）；`dd13-policy.mjs` 的 `release` 口径改为 `1.3.2`；README 与策略文档改为“1.3.1 已发布（P2+P3）/ 1.3.2 桌面功能主干（P7）”；`docs/releases/1.3.1.md` 文首加更正（其“桌面侧边栏委托主页面”“delegated 策略卡”两项当时未生效）。
- 桌面其它写入口仍被拒绝：`resetToggles`、`undoOperation`、`setSources`、`setSourceOverride`、`setUpdateConfig`、`setRescueConfig`、`fixProfile`、`repairHarness`、`restartHarness`、`checkDownloads` 返回 `desktop`；`selfUpdatePrepare`、`scenarioSave`、`marketSearch` 等返回 `later`。`selfUpdate` 在桌面固定为 `later`。
- **实测口径**：委托后端于 DSH 0.3.0-rc.5 桌面（隔离 desktop profile）实测；本候选修复的槽位注册、首帧占位与委托 UI 交互由 jsdom 离线测试覆盖（对真实构建产物 `lib/client.js`），**未在真实 Electron 窗口人工点击**。
- **桌面已开放（本候选）**：条目启停/隔离、插件更新、用户插件卸载、官方 bundle 开关/版本豁免、`refresh`。**尚未开放**：包安装（添加插件）委托、管理器自更新、桌面安全救援（修复/重启/自愈）、市场、场景、更新源编辑、下载目录。它们留给正式 1.3.2（市场/场景等属 1.3.3）。
- 官方「插件」页与 drydock 自有入口并存（不占 `plugins`）；桌面 profile 的 3081/3082 控制面仍只读，应用完全退出后可离线修复与改插件。
- 实测范围：DSH 0.3.0-rc.5 桌面委托后端；0.2.2-rc.5 桌面、0.3.0-rc.1 桌面、macOS / Linux 桌面未测。Web 的 `local` 策略与 1.3.1 相同。

### Fixed · 修复

- **桌面委托主页面漏注册**：`PluginManagerProPage` 此前只在 `takeoverOfficialPage`（桌面恒为 false）分支注册，桌面 Electron 里没有任何入口能打开委托页。现在桌面形态在**保留官方「插件」页**的前提下，用 drydock 自有的 `sidebar.panellist` id `drydock-plugins`（order 100）与同名 `main` key 追加侧边栏「插件管理」入口：不占官方 `plugins` id/key，不注册 `settings.section`，不提供 `pluginNavigation`，不接管 layout。
- **桌面首帧占位**：委托入口在 `hostForm=desktop` 且 `list()` 快照尚未回显时只显示「正在读取插件…」，之后按 `policy.mode` 进入委托面板或只读策略视图，不再先渲染需要 `plugins.*` 子槽位的网页版管理台。

> 完整发布说明：[`docs/releases/1.3.2-rc.1.md`](docs/releases/1.3.2-rc.1.md)

## [1.3.1] - 2026-12-27

> 通道：正式版，发布时投 npm `latest`；`desktop` 通道保持 `1.2.3-desktop.1`。引擎范围不变：`>=0.1.7-rc.2 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0`。本版汇总 1.3.1-rc.1 / 1.3.1-rc.2 的全部 1.3.1 策略与能力分流改动。 装法：`dsh plugin --profile web add dsh-drydock@latest`（或显式 `dsh-drydock@1.3.1` / 离线 tgz `dsh-dr…

### Added · 新增

- **桌面委托模式（`mode=delegated`，adapter `official-desktop`）**：`dd13-runtime.mjs` 识别官方 `pluginManager` 服务，只有宿主归属（`@deepseek-ai/dsh`）、profileContext 与目录一致、profile 名与目录名一致、安装锚点合法、官方服务满足最小契约时才返回该服务；否则桌面仍为 `mode=read-only`、`code=manager`，所有写入拒绝。`delegate` 与 `quarantine` 能力随委托开放，`local` / `repair` / `selfUpdate` / `market` / `scenarios` 仍为 `later`。
- **委托的 7 个 RPC**：`setEnabled`、`quarantine`、`uninstallPackages`、`update`、`officialSetBundleEnabled`、`officialSetVersionExemption`、`refresh`。桌面 `setEnabled`/`quarantine`/`officialSetBundleEnabled`/`officialSetVersionExemption` 转调官方 `setPluginEnabled` / `setBundleEnabled` / `setVersionExemption`；`update` 的每个包走官方 `updateBundle`（不在官方纳管范围或已是最新的包给明确 `not-managed` / `up-to-date` 提示）；`uninstallPackages` 走官方 `removeBundle`（`cascade` 时先卸载依赖方再卸载目标，报告仍按 drydock 客户端已有形状返回）。官方返回 `restart-required` 时如实提示重启；失败码（`management-required`、`unknown-plugin`、`not-removable`、`invalid-spec`、`bundle-in-use` 等）翻译成可读文案。
- **桌面委托主页面组件（1.3.1 未注册进槽位，见文首更正；1.3.2-rc.1 起才可从桌面侧边栏进入）**：`PluginManagerProPage` 在 `delegated` 模式下只渲染用户安装的插件包，提供「检查更新 / 启停 / 更新（仅可更新时）/ 卸载（离线预览后确认）」，不渲染市场、场景、维护页签，也不接管官方插件页。右侧栏「快速检查与修复」（`RescueDockPanel`）在委托模式下保留只读诊断、启动前自检、问题条目停用与用户插件卸载，隐藏未委托的一键救援、重启、自动隔离、修复配置与下载目录。
- **桌面策略说明（1.3.1 的 delegated 页面并未渲染 `PolicyStatus`，见文首更正）**：委托页底部实际用 `delegatedHint`、右侧栏用 `rescueHintDelegated` 说明委托范围（启停 / 更新 / 卸载）与仍未开放的项。

### Changed · 变更

- `dd13-policy.mjs` 的 `release` 口径为 `1.3.1`：桌面且有合格官方管理器 → `delegated`；桌面但无管理器 → `read-only`（`manager`）；桌面 `selfUpdate` 固定 `later`（即使 `delegate` 开放），`market` / `scenarios` 仍 `later`。`packages=off` / `rescue=off` 仍可收紧委托能力。
- 桌面形态的其它写入口仍被拒绝：`resetToggles`、`undoOperation`、`setSources`、`setSourceOverride`、`setUpdateConfig`、`setRescueConfig`、`fixProfile`、`repairHarness`、`restartHarness`、`checkDownloads` 返回 `desktop`；`selfUpdatePrepare`、`scenarioSave`、`marketSearch` 等返回 `later`。
- **本版桌面开放范围**：条目启停、插件更新、用户插件卸载（经官方 `pluginManager` 委托）。**尚未开放**：市场安装、场景应用、管理器自更新、一键救援/修复/重启/自动隔离、更新源编辑、下载目录。
- 桌面委托依赖 DSH 0.3 官方 `pluginManager` 服务；没有该服务（或契约不完整/来源不可信）的桌面宿主保持只读基线并显示原因，不降级成直接改写 profile。
- 旧宿主客户端不认识的 `policy.mode=delegated` 会按原只读逻辑处理（不会被误判为可写）。
- 实测范围：DSH 0.3.0-rc.5 桌面（Electron 应用，独立 `desktop` profile）。DSH 0.2.x 桌面、0.3.0-rc.1 桌面、macOS / Linux 桌面未在本轮实测。

> 完整发布说明：[`docs/releases/1.3.1.md`](docs/releases/1.3.1.md)

## [1.3.1-rc.2] - 2026-12-26（预发布）

> 通道：只投 `next`（web 预发布）；`latest` 保持 `1.3.0`、`desktop` 保持 `1.2.3-desktop.1`。引擎范围不变：`>=0.1.7-rc.2 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0`，桌面适配仍留到 1.3.2。

### Changed · 变更

- 仅 web 本地写路径提供新会话选择框；桌面仍为只读基线，能力表与 INI 口径同 1.3.1-rc.1。
- 状态来源为运行中 `ctx.agents` 的实时 `status`，不是 `sessions/*.jsonl` 或自更新的文件探测；后者仍只用于 `drydock-update --now` CLI 的 wait/force 路径，两个入口不混用。
- 「强制打断」取消的是运行中的 Agent；如果 8 秒等待期内仍有会话存活，界面会继续显示 remaining 与原因，你可以继续等待或再次确认打断，不会假报完成或直接放行写入。
- 浏览器翻译修复是主动退出自动翻译；若用户的翻译流程**不遵守**网页 `translate="no"`，本轮无法从插件侧修复 React 被改写后的全部 DOM 异常。受影响的管理器页面在刷新后恢复。
- 采样范围同 rc.1：web 实测 0.3.0-rc.2 / 0.3.0-rc.5；DSH Electron 桌面与 0.3 桌面形态未测，不在本版适配范围。

### Fixed · 修复

- **浏览器自动翻译后安装/更新触发 `NotFoundError: removeChild`**：Edge / Chrome 的页面翻译会把 React 管理的文本节点替换成 `<font>`，之后条件文本消失时 React 仍试图移除旧节点，`TabBoundary` 就报「插件管理器渲染出错」。现在由 drydock 声明整个 DSH 页面退出自动翻译（`<html translate="no">`、`.notranslate` 与 Google `notranslate` meta），并为管理器页面、加载/错误态、入口卡、右侧救援栏、悬浮球和提示各自加上 `translate="no"` + `notranslate` 兜底。页面若已被翻译过，请更新并重启后刷新一次，让 DOM 回到原始节点；这不影响手动复制文本。
- **正常模式不再把策略调试卡片留在插件管理器顶部**：去掉页头的 `official-web · local` /「生效配置与能力」卡片，标题与功能页签直接作为首屏内容；右侧救援栏正常时也从救援面板开始。只读或能力受限时仍显示策略卡说明原因，只读诊断与启动自检仍可从降级视图、维护 → 救援及右侧救援栏使用。浏览器的翻译 opt-out jsdom 回归新增断言，防止策略调试卡片再次常驻正常管理台。
- **新增 Agent 会话保护**（`src/client.jsx`、`lib/index.js`、远程 `agentSessionStatus` / `interruptAgentSessions`）：安装、更新、卸载、启停/隔离插件、重置开关、修复 profile/引擎、撤销操作、应用场景、重启以及管理器自更新等真正写入或重启前，宿主读取**实时 Agent 注册表**；仍有会话时拒绝写入并让管理器弹出选择：
- **等待会话结束**：显示运行中的会话，轮询宿主确认全部 `idle` 后自动继续原操作，期间不打断任何会话。
- **强制打断**：与用户点「停止」相同，用 `cancel({ kind: "user" })` 取消运行中的 Agent，并等待它们收敛到 `idle`；成功后才重试原操作。会清空这些 Agent 排队/ steering 的待处理输入。
- **取消本次操作**：不打断、不写入。未知注册表状态不会猜测成空闲；不提供强打断，只允许重试检查或取消。
- 轮询只读、纯预览、空检查下载目录、失效的预演键不弹门禁；下载轮询只在真正落盘安装前检查。宿主在队列真正执行前再次复查，避免弹窗期间新开的会话被静默影响。旧宿主没有实时注册表时返回 `unsupported` 并保留原有写行为。
- **冷启动首次完整探测超时后此前会一直卡在安全只读**：现在仅对 1.4 秒超时做退避重试（约 0.5s、1s、2s、4s、8s、15s、30s，之后每 30s），每次重试仍先进入 pending/只读，只有真实探针 `ok` 才恢复可写；坏清单等非超时错误不重试，也不会把超时当作放行依据。这修复了隔离验收中真实 DSH 0.3.0-rc.5 冷启动偶尔显示 `probe-failed / adapter=safe / read-only` 且必须改指纹或重启才恢复的问题。

> 完整发布说明：[`docs/releases/1.3.1-rc.2.md`](docs/releases/1.3.1-rc.2.md)

## [1.3.1-rc.1] - 2026-12-25（预发布）

> 通道：`next`（web 预发布，只发 next）；`latest` 保持 `1.3.0`、`desktop` 保持 `1.2.3-desktop.1`，本版不动。 引擎范围不变：`>=0.1.7-rc.2 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0`。本版不做 1.3.x 桌面适配（桌面官方 pluginManager 委托留到 1.3.2）。

### Added · 新增

- **分层 INI 策略**（`lib/dd13-policy.mjs`、`lib/dd13-config.mjs`）：内置 → 全局 `<DSH_HOME>/.drydock/drydock.ini` → profile `<profile>/.drydock/drydock.ini` → env → CLI；每项带来源（provenance）。支持 `mode`（auto/safe/web/desktop）、`adapter`、`label`、`controlPort`/`rescuePort`、`packages`/`rescue`/`selfUpdate`/`market`/`scenarios`（仅 auto/off）。未知键与外来节保留并告警；一层有错整层作废，任何错误回落只读基线。写盘走 `.writing` 锁 + 临时文件 + fsync + rename + 校验（API 目前只供内部/测试调用，尚无 Web 设置向导）。
- **能力表与统一门禁**（`lib/dd13-runtime.mjs`）：`inspect/local/engine/repair/delegate/selfUpdate/quarantine/market/scenarios` 九项能力；真实 `PluginManagerPro` 构造时对当前 profile 做宿主核对（realpath、profile 名与目录、安装锚点版本、清单）；48 个远程 RPC **逐个归类**为只读（18）或受保护写（31），未分类测试直接失败。写入前 `await` 最新探针并 `assertCapability`，队列中的请求在真正执行前再次复核（`checkQueued`），避免排队期间策略被改后被旧请求绕过。
- **运行期指纹探测**：构造后快探测 + 后台完整校验（≤1.4s 默认）；缓存只记录「指纹摘要」不授予权限——每次判定都重新核对 host facts，引擎版本/Node/锚点与 profile 的 size/mtime/ctime/ino/startedBundles 任一变化 → 立刻 `pending`/只读并完整重探（`probe.full=true`）；超时/拒绝一律 `probe-failed`/只读。
- **新增只读 RPC `policyStatus`**：无参数返回与 `snapshot().policy` 相同的视图（form/adapter/mode/code/reason、values+source、issues、probe、capabilities）；`snapshot.policy` 也随插件列表下发（旧宿主缺字段时客户端按旧行为兼容）。`drydock-policy` CLI（`--home [--profile] [--list] [--mode safe]`）输出离线只读预览；npm script `test:13` / `doctor:13`。
- **管理台策略块**：显示 adapter/mode/code/探针/来源/问题/9 项能力及「只读诊断」「验证 profile」两个只读按钮；只读形态下只渲染策略视图与「刷新策略」，不再展示写入按钮；自更新按钮、市场、场景、维护（救援）各页也按能力禁用或显示原因。
- **3081/3082 控制面接入策略**：`open-boot` / `rescue-daemon` 各写入口在原有桌面锁/引擎托管检查之后追加 `consolePolicy`（拒绝时返回 409 + code），并让 `[drydock]` 的 `controlPort`/`rescuePort` 生效（env / `--port` 仍更优先）。desktop 仅在应用已确认退出且无锁时允许离线修复，引擎启停始终拒绝。
- **文档**：新增 [docs/策略与配置.md](../策略与配置.md)（字段、优先级、能力表、CLI、边界）；README/README.en/版本与轨道更新到候选口径（只升 next，不升 latest）。

### Changed · 变更

- 引擎区间不变；web 合法宿主在默认 INI 下能力与 1.3.0 一致（本版不改变默认日常路径）。
- **1.3.1 桌面仍是只读基线**：`official-desktop` 的 `delegate/market/scenarios/selfUpdate/local/quarantine/repair` 为 `later`（当前批次未开放），只有 `inspect` 始终可用；不要用 `mode=desktop` 或 `adapter=official-desktop` 企图解锁。给真实桌面宿主使用的官方委托留到 1.3.2；第三方 adapter 文档、向导、场景市场留到 1.3.3。
- 第三方只读 registry 仅保留一个静态示例（`studio-v1`，profile `studio`，包 `@sample/studio-shell@1.0.0`），不能放宽写策略；没有在线注册 adapter 的入口。
- 采样范围沿用上一版：web 实测 0.3.0-rc.2 与 0.3.0-rc.5；0.1.7-rc.2 ~ 0.2.2-rc.x 历史实测、0.3.0-rc.1 / rc.3 / rc.4 未单独实测；**DSH Electron 桌面与 0.3 桌面形态未测**（也不在本版适配范围）。
- `drydock-policy` 离线输出带 `verified:false`，**永不代表可写**；生效能力以运行中宿主的 `policyStatus` 为准。
- 已知保守点：未知的 `.writing`/锁标记不会被自动回收（避免误删正在进行的写）；需要人工确认后清理。

### Fixed · 修复

- **运行期指纹变化后的 re-probe 竞态**：`ready` 以前可能返回上一轮已完成的探针，写入口 `await` 旧 Promise 后 `current()` 才发现指纹变化并以 `pending` 拒绝（真实可写被拒）。现在 `await ready` 先核对指纹、等待变化后新起的那一轮；`pending` 期间快照仍如实显示只读。
- **慢探针首屏卡在只读壳**：`pending` 时客户端管理台每 500ms 轮询 `list()` 直到出终态；右侧栏卡片在 `pending` 时再取一次 `policyStatus`（宿主 await ready 后返回终态）。
- **官方插件缓存时间戳不能过线格式编解码**（1.3.0 遗留）：`officialBundles` / `officialBundlesRefresh` 的缓存时间由数字改为 ISO 字符串（或 `null`），冷读、命中、强刷、降级读均可通过 Typert codec。
- **客户端远程调用定时器泄漏**：成功返回也 `finally` 清理超时 timer（原实现每次调用留 30s～5min 的悬空定时器）。
- **策略读取与写入口热更新**：每次状态查询/写入都重新读取两级 INI 并在队列执行前复核；配置改为 `safe`、只读锁出现或指纹变化后，无需重启即可拒绝下一次写入。
- 部署接线补齐了 1.3.0 decorator 名单中缺席的 12 个 Remote（如 `selfUpdatePrepare/Decide`、`officialBundles*`、`updateProgress`、`modShadowTest*`），使它们真正被门禁覆盖。

> 完整发布说明：[`docs/releases/1.3.1-rc.1.md`](docs/releases/1.3.1-rc.1.md)

## [1.3.0] - 2026-12-24

> 通道：`latest` = 1.3.0（web 正式版，含 DSH 0.3 适配）；`next` 仍为 `1.3.0-rc.3`、`desktop` 仍为 `1.2.3-desktop.1`，本版不动它们。 引擎范围：`engines.dsh = >=0.1.7-rc.2 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0`；0.3 适配实测 web 形态 0.3.0-rc.2 与 0.3.0-rc.5（0.3.0-rc.1 未单独实测；0.3 桌面形态未测）。 合并口径：1.3.0 是 `r…

### Added · 新增

- **DSH 0.3 客户端槽位**：`settings.section` 设置入口、10 个 `plugins.*` 子槽位（含新增 `plugins.tab` / `plugins.item.control` / `plugins.add.actions`）、`pluginNavigation` 补 `openList` / `openItem` / `openBundle`；可选槽位缺失时容错。
- **0.3 官方清单回落**：`lib/bundles-official.mjs` 跟随 0.3 的 `PROTECTED_PLUGINS` / `HIDDEN_BUNDLES` / `PROFILE_TEMPLATES` / `RETIRED_BUNDLES`；新增 `test/test-bundles-03.mjs`。
- **0.3 canary CI**：`.github/workflows/canary-dsh03.yml`（非门禁）与 `tools/dev/verify-dsh03-canary.mjs`（隔离 DSH_HOME + 0.3.0-rc.x 运行时）。
- **桌面救援卡片**：`sidebar.right.pane.tab` 注册「快速检查与修复」，复用 `RescuePanel`；救援球拖动/位置记忆/清理幂等保留。
- **桌面控制面只读**：`lib/desktop-console.mjs` 统一判定（仅 `profiles/desktop`），3081/3082 共用同一套 409 响应与诊断字段；新增 `test/test-desktop-console.mjs`（50 项）、`test/test-right-dock.mjs`、`test/test-escape-hatch.mjs`。
- **桌面 preflight 扫描**：`verifyProfile`/`fixProfile` 的 bundle 解析补扫桌面宿主 `resources`（`app.asar.unpacked/dsh/node_modules`、`dsh/node_modules`、以及 `app.asar` 归档内 `dsh/node_modules/<pkg>/package.json`），官方 `@deepseek-ai/dsh-experimental-plugin-market-bundle` / `forge-bundle` 不再被误报，也不会被一键修复隔离；新增 `test/test-preflight-desktop.mjs`。

### Changed · 变更

- **DSH 0.3 适配收口**：0.3 门禁（双区间 engines/peers）、官方清单跟随、设置入口与插件页新槽位、`pluginNavigation` 三方法、0.3 canary CI 腿、升级前检查清单；0.3 snapshot/RPC 首次实调通过（0.3.0-rc.5 隔离 web，16 条只读 RPC 全部 `200 ok:true`）。
- **3080/rescue 入口迁移**：悬浮球保留，点击打开官方右侧栏「快速检查与修复」卡片（复用 `RescuePanel`），右侧栏不可用时回退 3081 外部控制台；`/rescue` 退为主入口但保留 dormant 路由。
- **3081/3082 桌面感知**：桌面 profile 下独立控制面不启动/不停止/不重启引擎（409 `desktop-managed`）；桌面应用运行中（进程探测 + 写锁，探测失败保守只读）写操作 409 `desktop-locked`；离线后可修复与改插件；3081 `/plugins` 与启动页在桌面形态不再指向 3080。
- **合入 1.2.5 / 1.2.6**：更新预演性能与可靠性修复（9 项 P1）与安全加固（A/B/C/D 组）全部带回 1.3.0。
- **3081 `/plugins` 与启动页桌面化**：桌面形态隐藏「主界面」与引擎地址入口、禁用重启/停止按钮并提示从桌面应用退出/重开；启动页不再假设 3080。web 形态不变。
- **桌面形态隐藏 mod 体检入口**：右侧栏「快速检查与修复」在桌面不渲染依赖 3081 的「🩺 mod 体检」按钮与提示（改用启动前自检/诊断）；web 形态保留 3081 入口。
- **版本与轨道**：登记 1.3.x「功能车次」显式例外（1.3.1/1.3.2/1.3.3 可携带功能，对应 `docs/1.3.x版本目标与大方针.md` §5.1），`test/test-channels.mjs` 同步断言。
- **文档/兼容矩阵**：README、README.en、COMPATIBILITY、FAQ、INSTALL、LAUNCHER、RESCUE、SECURITY、USAGE、能力总览、版本与轨道同步 1.3.0 口径；1.2.6 安全口径与 1.3.0 桌面口径合并保留。
- 2026-12-24 发布（用户授权「推送到 git 和 npm」）：npm `dsh-drydock@1.3.0` 经 CI OIDC（`release.yml` run 51569727751，verify + publish 全绿）发布 → dist-tag `latest` = **1.3.0**（next 仍 1.3.0-rc.3、desktop 仍 1.2.3-desktop.1）；attestations 2 条（`GET /-/npm/v1/attestations/dsh-drydock@1.3.0` → 200）。
- 提交 / 标签：`release/1.3.0` = 7885088 → `master` = 51c0809（Merge）；tag `v1.3.0` 指向 51c0809。
- 发布物（D1 同字节）：registry tarball = CI artifact = GitHub Release asset：`dsh-drydock-1.3.0.tgz`，769948 B，sha256 `5E45E3CF11C7E403CEADC3BAA0F026AC8C1B131D1C4171C53A2AA0B96C7A1B59`。GitHub Release <https://github.com/nonentity303/dsh-drydock/releases/tag/v1.3.0>（Latest，非 prerelease；正文 = `release-body.mjs 1.3.0` 导出的公开区）。
- 发布前门禁：master `Test` run 51567953106 的 Windows node 22 / node 24 门禁 success（Ubuntu 实验腿 failure 非门禁、macOS queued）；本地全量 `npm test` exit 0（`.dsh-tmp\drydock-130-npm-test-2026-12-24j.log`）；`release-ready` 通过；`test-docs` 24/24、`test-release-body` 15/15。
- 发布含本轮全部改动：获取插件页签与添加插件归位、open-boot 进程树杀保护、手动 `dsh web`（无 --port）认领、dshmarket 搜包转接、隔离预演 0.3 适配（compatibility.json 豁免复制 + dsh 跟随当前运行引擎）、README/README.en 的 `dsh-plugin` 徽章。
- 待办：3080 的 profile 已装本地 b11（等价 51c0809，只是 README 少徽章）；发布后收尾时切回 registry `dsh-drydock@1.3.0` 并重启。

### Fixed · 修复

- **合并带回 1.2.5 性能修复（9 项 P1）**：预演通过后 `--already-tested` 复用（1.2.6 起收紧为仅进程内凭证）、组合/全环境预演 120 批合并、full 预演 21–200、跨入口单飞 + 端口预留、预算闭合（180s/360s + 恢复/清理预留）、重启/回滚只等一层就绪、`--now`/worker 进程锁、客户端轮询托管（in-flight/可见性/退避）、`link:`/`workspace:` 覆盖判定。
- **合并带回 1.2.6 安全加固**：A-01 核心包锁 fail-closed、A-02 救援/演习页每请求 nonce CSP、A-03 启动脚本命令注入、A-04 无令牌 GET JSON 路径脱敏、D-01 救援守护页 XSS、D-02 `noopener`；B 组自更新/预演/宿主准入；C 组来源与下载、备份恢复 pin 与 junction 拒绝、归档上限、发布链 CI 加固；C-07 CI 运行时依赖审计门禁；C-08 恢复 manifest 白名单。
- **桌面两项已知限制修复**：preflight 官方 bundle 误报/误隔离（见上）；桌面 mod 体检入口不再指向不存在的 3081。
- **桌面 HTTP 状态脱敏**：`desktop.lockPath` / `profileDir` 在 `/api/status` 中被 `<profile>` 占位符替换（与 1.2.6 A-04 同口径）。
- **3082 自身 `/api/status` 自探递归修复**：合并后跑 `test-escape-hatch` 暴露——3082 的 `launcherHealth(ctx.port)` 探的是自己的端口，每层 `/api/status` 再发一次 `/api/status`（每次 ~1.5s 超时、请求无限增殖，30s 等待超时）。改为 `launcherHealth(ctx.launcherPort ?? ctx.port)`，3082 显式传 `launcherPortFromEnv()`；open-boot 复用 `handleApi` 时 `ctx.port` 仍是启动器自身端口，语义不变。修复后 3082 响应 ~80ms，`test-escape-hatch` 7/7 通过。
- **DSH 0.3.0-rc.5 真机：3081/3082 引擎识别与 PID 认领**：0.3 未登录 `GET /` 返回 401 + 登录/设备配对页（`<title>Connect to this Host</title>`、`<dsh-device-pairing>`），不含 0.2.x 的四个旧指纹 → `engineHealth` 把活着的 0.3 引擎判成「不是 dsh 引擎（HTTP 握手失败）」、3081 `engineUp=false`、watchdog 反复尝试重启。修复：`ENGINE_MARKERS` 增加 `<dsh-device-pairing>` 与 `Connect to this Host`（`lib/enginectl.mjs`）；没有 PID 文件时（0.3 首启旧握手超时会让 startEngine 删掉 pid 文件）`refreshEnginePid` 与 `stopEngine` 改按「node 映像 + `dsh … web --port <本端口>` 命令行」认领端口主人（同一强度证据，只写 PID 文件 `pidSource=portOwner-claim`，不杀进程）——抽出 `isDshWebCommandLine`（`lib/watchdog.mjs`）。新增 `test/test-engine-marker03.mjs`（8 项）+ `test-watchdog` 的命令行断言。真机复核：3081 `version=1.3.0 / engineUp=true / engineMarker=<dsh-device-pairing>`、`watchdog.consecutiveFailures=0`、PID 文件 `{"pid":1456,"pidSource":"portOwner-claim"}`。
- **0.3 插件页槽位归属（B/D 方案，用户 2026-12-24 拍板）**：0.3 的 W4 槽位让 dshmarket 的「插件市场」tab、`plugins.add.actions`（dshmarket「从插件市场安装」+ 官方「让 Agent 创建插件」）常驻我们的接管页 → ① 自有 tab 改名「精选市场」（en: Curated Market）与 dshmarket 的「插件市场」区分；② 第三方 `plugins.tab` 与自有/其他 label 重名时自动加「（来源 id）」（如「插件市场（dshmarket）」，`thirdPartyTabSuffix`）；③ `plugins.add.actions` 收进「＋ 添加插件」折叠按钮（`data-plugin-add-actions-toggle`，默认折叠，点开才渲染槽位）；④ 页面头部加开关「显示第三方插件注入的入口（dshmarket 等；重名带来源）」（`data-allow-third-party-slots`，localStorage `dsh-drydock.third-party-slots`，默认开）；关掉后 `plugins.tab` / `plugins.add.actions` / `plugins.item.control` 都不渲染。`test-slots03` 扩到 104 项（折叠、开关、重名后缀、关掉后不渲染）。*（搜包转接 dshmarket 目录见下条）*
- **搜包转接 dshmarket 公共目录**：`marketSearch` 先用 `https://dshmarket.com/index.json`（format 1，8979 条，中英描述/作者/★数）按关键词搜索并分页，命中即返回 `source=dshmarket-index`；零命中或目录不可用（默认 8s 超时、成功缓存 1h、失败缓存 30s、同查询并发去重）自动降级现有 npm 搜索并在 `notice` 里告知（界面已有提示样式）；带 `keywords:` / `scope:` / `author:` / `maintainer:` / `publisher:` 限定词的查询直走 npm。纯包名查询再直查 npm packument 补一条（目录未收录的新包置顶；版本/日期以 npm 为准，★与中文描述保留）。新模块 `lib/dshmarket-search.mjs`，`DSH_DRYDOCK_NO_DSHMARKET=1` 可整体关闭；新增 `test/test-dshmarket-search.mjs`（25 项：解析/中文检索/分页/合并/缓存/失败降级）。dshso 未接入、界面暂未标注 source（host 已返回 `source` 字段）。
- **插件页二次打磨（用户 14:52 / 15:16 反馈）**：① 页头/顶部不再常驻「显示第三方插件注入的入口」开关与「预演策略」——连同「重置开关」一起收进「维护 → 管理器配置」新子页签（维护 = 更新源 / 救援 / 管理器配置）；② 「全部插件」工具条分层：第一行 = 搜索 + 「＋ 添加插件」（默认折叠）+ 刷新；展开的添加区独占下一行（刷新不再被挤掉行）；有更新时才出现独立的更新条（可更新数 + 预演并更新全部 + 全选可更新 / 仅显示可更新）；③ 卸载确认卡片挂载时自动 `scrollIntoView` 到可见位置，不再需要手动往回滚。`test-slots03` 111 项、`test-render` 全过。
- **「获取插件」页签归位（用户 16:xx 反馈）**：① 自有「精选市场」改名「获取插件」（中文 tab 与市场卡片标题；en：Get plugins）；② 「＋ 添加插件」折叠按钮（`data-plugin-add-actions-toggle`）与 `plugins.add.actions` 聚合卡片从「全部插件」工具条挪到「获取插件」页签——按钮与市场搜索同一行，展开卡片在提示行下方；「全部插件」页签不再有这两者（`MarketPanel` 新增 `addActionsToggle`/`addActionsPanel` 两个可选插槽，状态由 `PluginManagerProPage` 持有）。`test-slots03` 扩到 116 项（ProPage 验收：获取插件页签有折叠按钮、默认不渲染槽位、点开渲染且 owner 带 `onDismiss`、全部插件页签没有；第三方槽位开关关掉后不显示按钮/槽位）。
- **重启引擎不再连坐 open-boot 启动器**：真机 2026-12-24 15:39 从 3081 `POST /plugins/api/engine/restart` 重启 3080 时，旧引擎被 `killEngineTreeChecked` 结束后 open-boot 守护与 3081 服务同时消失（3081 不再监听、重启请求 ECONNRESET、新引擎无人自动拉起、用户只能手动启动 3080）。修复：抽出 `engineChildKillVerdict(row, profileDir)`（`lib/enginectl.mjs`），任何命令行含 `open-boot.mjs` 的 node 子进程（启动器/守护）一律保护、绝不随引擎结束；其余「node + 含本 profile 路径」的子进程照旧清理（树杀收敛能力不变）。新增 `test/test-engine-child-protect.mjs`（10 项，已挂进 `npm test`）。
- **手动 `dsh web`（无 `--port`）也能被认领/重启**：16:40 实测用户手动起的 3080（pid 17468）命令行是 `"node" "…\@deepseek-ai\dsh\lib\bin.js" web`（默认端口 3080、无 `--port`），而 `isDshWebCommandLine` 要求命令行必须显式带 `--port <port>` → `refreshEnginePid` 每次心跳都检验失败（无日志的 ok:false），`.rescue-daemon.pid` 停在旧的 1456；点重启又因「停止旧引擎未通过校验（pid 1456 已不存在，端口占用者 17468 不一致）」被拒。修复（`lib/watchdog.mjs`）：命令行是 `dsh … web` 且**没有**显式标端口时认（端口主人已由 `portOwnerProbe(port)` 独立证实就是该 pid）；显式标了别的端口仍拒。`test-watchdog` 21/21（原「无 --port 拒绝」断言按真机形状改为接受，并新增「显式别的端口拒绝」）。
- **搜包真的走 dshmarket 了（修 0.3 host 包装 fetch 导致的误关）**：真机重启后 `marketSearch` 仍返回 `source=npm-search`、`notice=null` —— 排查发现 0.3 宿主加载插件后会包装 `globalThis.fetch`，原「加载后 fetch 被替换 ⇒ 自动跳过 dshmarket（防测试桩被绕过）」的判据在真机恒为 true，导致静默退回 npm 且没有 notice。修复：删除该自动判据（`lib/dshmarket-search.mjs` 去掉 `dshmarketFetchWasReplaced`、`lib/index.js` 只认 `DSH_DRYDOCK_NO_DSHMARKET=1` 显式关闭）；`test-integration` 的桩网络段显式设该 env 并在结束时还原；`test-dshmarket-search` 新增 3 项 host 回归（import 后替换 globalThis.fetch 仍应 `source=dshmarket-index`、保留 ★、不误打 npm）→ 28/28。
- **隔离预演适配 DSH 0.3（并「跟着本地已安装引擎走」）**：① 真机发现 0.3 的 `dsh plugin add` 会按 `engines.dsh` 拒绝不兼容插件——本机 `@dmh2002/dsh-connect-qoder@1.27.1` 靠当前 profile 的 `compatibility.json` 精确豁免才能在 0.3 上跑；隔离预演开的是全新临时 profile，没带这本豁免 → 全环境预演（15 个 registry 依赖）在安装阶段被拒（`Plugin @dmh2002/dsh-connect-qoder@1.27.1 is incompatible with dsh 0.3.0-rc.5`）。修复：`runShadowBoot` 新增 `compatibilityFrom`，把源 profile 的 `compatibility.json` 逐字复制进临时 profile（只读源、只写临时目录；缺文件/坏 JSON 不挡预演），host `runShadowBootTest` 传 `this.location.directory`。② 隔离预演/试跑的 dsh 解析新增「当前运行引擎」优先：宿主在 dsh 引擎进程里跑时直接用 `process.argv[1]`（`…/@deepseek-ai/dsh/lib/bin.js`），不再只靠 PATH 搜索碰运气；`prepare` 步骤 detail 记录所用 dsh 版本与来源（`引擎 dsh 0.3.0-rc.5（当前运行引擎/PATH 查找）`）防止悄然回退 0.2.x。③ 真机实跑（0.3.0-rc.5，独立 DSH_HOME + 端口 33180/33181）：单包预演 ok 20.3s（install 8.2s / start 11.9s）；全环境（15 个包，端口隔离禁用 browser-bridge 9777）ok 61.7s（install 38.4s）。`test-shadow-boot` 36 项（新增 2 项：豁免复制/坏 JSON 不挡）；证据 `E:\harness\.dsh-tmp\shadow03-real-test2.log`、`shadow03-full-test3.log`。

> 完整发布说明：[`docs/releases/1.3.0.md`](docs/releases/1.3.0.md)

## [1.2.6] - 2026-12-23

> 状态：已发布（2026-12-23）。 `dsh-drydock@1.2.6` 经 CI OIDC 发布到 npm `latest`，tag `v1.2.6`（指向 `f05ab22`）；attestation 与 provenance subject 已核对通过。 1.2.6 是 1.2.5 的安全加固版：在保留 1.2.5 预览性能修复的基础上，按 2026-12-22/23 安全审计（A/B/C/D/E 与 G2 独立复核）收口 HTTP/救援页、命令执行、更新与下载来源校验、备份恢复、发布链 CI 等…

### Security · 安全

- **A-01 核心包锁**：`isCoreBundle()` 三处漏传参数修复，核心组件不会被预演/市场误判为可禁用或可替换；新增 `test/test-fix-g1-core-lock.mjs`。
- **A-02 救援页/演习页 CSP + nonce**：3082 rescue-daemon 与 3081 `/rescue`、`/preview` 每个 HTML 请求生成随机 nonce，HTTP 响应头 CSP 与页面 `<meta>` CSP 使用同一策略，`script-src 'nonce-<随机>'` 取代 `'unsafe-inline'`；页面脚本统一带 nonce、事件改 `addEventListener`、动态文本改 `textContent`。3081 `/`、`/plugins` 页面保留既有静态 CSP。
- **D-01 救援守护页存储型 XSS**：`show()` 不再用 `innerHTML` 拼接 profile 内不可信文本，改用 `textContent` 安全写入。
- **D-02 `/plugins` 页 `noopener`**：`window.open` 补 `noopener`，3081 → 3080 不再获得 `window.opener`。
- **A-03 启动脚本命令注入**：生成的 `dsh-launcher.cmd` 对所有变量加引号并拒绝 cmd 元字符，路径含元字符不再能注入命令；新增 `test/test-fix-g1-launcher-cmd.mjs`。
- **A-04 无令牌 GET JSON 路径脱敏**：3081 `/api/status`、转发的 `/rescue|/preview/api/*` 与 3082 的 `/api/status`、`/api/verify`、`/api/fix|start|stop|backup-restore` 把 profile / home / cwd / 备份目录 / 启动脚本 / 日志 / node 路径替换成 `<profile>` / `<home>` / `<cwd>` / `<backup>` / `<launcherCmd>` / `<webLog>` / `<node>`；字段名与健康诊断语义保留，并新增不含路径的名字字段（`profileName`、`backup.dirName` 等）。HTML 救援页与恢复确认弹窗仍显示真实备份目录与将执行的恢复脚本绝对路径（C-03 需要）。
- **B-01 自更新版本号校验**：自更新目标版本、状态版本与安装目标走白名单校验，禁止把未校验的版本号拼进 `cmd.exe` 命令串；新增 `test/test-fix-g2-self-update.mjs`。
- **B-02 `--already-tested` 判据**：复用预演结果必须证明来自当前进程的已验证来源（`proven:true`），不能靠伪造持久化字段跳过 Phase 1。
- **B-03 自更新锁**：坏 JSON / 未知 schema 不再立即接管；锁的读-判-写与释放按 owner 校验，避免删除他人活跃锁。
- **B-04 隔离预演环境**：shadow-boot 不再把宿主全量环境变量和真实 `HOME` 直接交给候选插件，改为最小环境白名单；**仍不是沙箱**，候选代码以当前用户权限运行。
- **B-05 shadow-boot 参数安全**：取消 `shell:true` 回退路径，Windows 下逐参引用并拒绝 `%` 展开。
- **B-06 宿主准入兜底**：宿主没有 `ctx.connection.requestRejection` 时，回环校验兜底而非未认证放行。
- **B-07 `marketRehearse` 异常收口**：`prepareMarketTarget` 抛错时状态落到失败并释放预演槽，不再永久卡在 `running`。
- **B-08 破坏性 RPC 的授权域（残余，未改代码）**：`lib/remote.js` 的破坏性 RPC 与只读 RPC 仍共用同一授权域，无法在本层区分请求来源；`owner` 会话即信任边界，远程接入（`remote-access`）场景需由消费者自行限制来源或加确认。已写入 `SECURITY.md` 与 `FAQ.md`。
- **C-01 浏览器更新来源**：`unverifiedDownloads: deny` 下无 provenance 记录的 tgz 不得被安装，也不再进入 pending；显式 allow 才放行并记录 unverified。新增 `test/test-fix-g2-download.mjs`。
- **C-02 下载重定向主机校验**：下载器逐跳重定向按目标主机白名单/私网拦截校验，不跟随任意 Location；新增 `test/test-fix-g3-downloader.mjs`。
- **C-03 备份恢复脚本执行边界**：外部备份探测目录里的 `rescue.mjs` / `点我恢复.bat` 不再按“目录内有个脚本”就执行。`rescue.mjs` 必须先在终端用本机 CLI `node bin/rescue-daemon.mjs --trust-backup <dir> [--profile <dir>]` pin 其 SHA-256（`--untrust-backup` 移除、`--list-backup-trust` 查看），哈希不符或未 pin 一律拒绝；`点我恢复.bat` 永不自动执行，仅提示当前用户权限的恢复路径。不新增 HTTP 一键授权。**F-01 补充（红队复核）**：Windows NTFS junction 在普通 `realpathSync` 下不展开，pin/拉起两处改用 `realpathSync.native` 并统一走 `resolveTrustedBackupDir`，junction/符号链接/重解析点目录一律拒绝；新增 `test/test-fix-g3-junction.mjs`。新增 `test/test-fix-g3-rescue-whitelist.mjs`。
- **C-04 归档解压上限**：downloads 目录 tgz 在 provenance 前按大小/解压总量/条目数上限校验，压缩炸弹与畸形 tar 被拒绝且不越界读取。
- **C-05 发布链 CI 加固**：`.github/workflows/release.yml` 拆分 test/build 与 publish job；只有 publish job 持有 `id-token: write`，运行第三方代码的 `npm ci`/`npm test` 仅在 `contents: read` 的 job 中执行；所有 actions 钉 commit SHA；`npm audit signatures` 失败即阻断，release 资产增加 subject digest / 证书身份比对（`gh attestation verify` + sha256/sha512 比对）。同步更新 `tools/dev/workflow-check.mjs` 与 `test/test-workflow-check.mjs`。
- **C-06 last-good 状态目录约束**：`state.json` 的 `entry.dir` 校验限制在槽目录内，`rmSync` 与读取不能越出槽目录。
- **C-07 CI 运行时依赖审计门禁**：test workflow 新增 `npm audit --omit=dev --json` 检查，仅 `high`/`critical` 阻断；报告拿不到（网络/registry 波动）时最多重试 3 次，仍不可用则告警放行，避免误杀。
- **C-08 恢复 manifest 白名单**：恢复时校验 manifest 只列 `BACKUP_FILES`，被篡改的 bundle 不能向 targetDir 内任意相对路径写入。
- `docs/SECURITY.md`：更新 1.2.6 基线、活跃 turn 只读扫描（只读 `sessions/**/session.vN.jsonl[.zstd]` 的 turn 元数据，不读正文/不写入/不外传，fail-closed unknown）、`engines.node` / zstd 版本口径、CSP/nonce、A-04 脱敏、B-08 残余、C-03 pin CLI 与备份恢复边界。
- `README.md` / `README.en.md` / `docs/FAQ.md` / `docs/LAUNCHER.md` / `docs/RESCUE.md` / `docs/INSTALL.md` / `docs/COMPATIBILITY.md` 同步 1.2.6 版本、信任模型、令牌（每进程随机、非一次性）、隔离预演免责与救援 CLI 口径。
- 新增 `test/test-fix-g4-docs.mjs`，把上述口径与发布链权限/验签断言钉住。

> 完整发布说明：[`docs/releases/1.2.6.md`](docs/releases/1.2.6.md)

## [1.2.5] - 2026-12-22

> 状态：已发布（2026-12-22）。 `dsh-drydock@1.2.5` 经 CI OIDC 发布到 npm `latest`，tag `v1.2.5`，attestation HTTP 200；3080 正式 profile 已完成 1.2.4 → 1.2.5 本地自更新实测。 本版是基于 1.2.4 的性能修复版：只修更新预演与自更新链路的性能、预算和正确性问题，不引入 0.3 适配，不改变更新源信任模型。 通道：`latest` 为 1.2.5（web 正式版）；`next` 为 `1.3.0-r…

### Changed · 变更

- **端口与日志**：`pickPort`/隔离端口探测按剩余预算约束；就绪轮询改为只读增量日志，减少每 200 ms 整文件读取；profile 名加 pid/随机尾防同秒撞名。
- **依赖定位**：`resolveDshBinary()` 改为异步探测并缓存，避免 PATH 未命中时在宿主事件循环同步卡 10 s。
- **隔离目录**：保留隔离 pnpm store 复用；`shadow-boot-*.log` 按 7 天/100 份清理；结果新增 `storeUsageBytes`（暂无 UI 入口）。
- **市场安装**：npm 源 commit 安装加 `--prefer-offline`（复用隔离 pnpm store，未复用同一 tarball 句柄）；`assessUpdateTargets` 4 路并行 + 2 分钟裁决缓存（未设总预算封顶）。
- **停止引擎**：合并 `stopEngine` 的两次 PowerShell 查询，减少约 1.5–2 s 固定开销；真实引擎仍保持不带 `/T` 的安全语义。
- **WMI 拉起 worker**：成功路径 8 s 上限并留日志；失败回退 detached spawn 并留痕（Windows Job 继承边界仍需真机复核）。
- **客户端渲染**：耗时秒数拆独立子组件；进度快照浅比较；`results` 用 Map；full 目标列表渐进渲染；`MarketPanel` memo + 稳定 key。
- 2026-12-22：`v1.2.5` tag 推送到 `origin`（指向 `c999356`），触发 `.github/workflows/release.yml` run `51054071462`，9m45s 全绿；npm `dist-tags.latest=1.2.5`，`dist.integrity=sha512-LUkw6n8HuCthSdOG1kNjaKY20BH98mE0YfJOc9uAeIczxPd7eqIAkI2bSPmYf/4yJpJb1OQYJZH/YUmjiL683A==`，attestation 端点 HTTP 200（14,873 B）。
- 2026-12-22：`status.json` 已用 `sync-status --write --online` 刷新（三通道 `publishedVersion` 与 `registry.distTags`）；`status.json` 与发布说明收尾提交随后推送。
- 2026-12-22：3080 正式 profile 以本地 tgz 自更新 1.2.4 → 1.2.5（停机 25.1 s，shadow 24.3 s）；发布后 `web` profile 依赖已切回 registry `dsh-drydock@1.2.5`，重启助手已排队（结果 `E:\harness\.dsh-tmp\audit-125\post-release-restart-result.json`）。
- 2026-12-22：GitHub Release [v1.2.5](https://github.com/nonentity303/dsh-drydock/releases/tag/v1.2.5) 已创建，附件 `dsh-drydock-1.2.5.tgz` 713,733 B / sha256 `1c6c6db52161e2dbcd34a749591eb5419231cf1b06a8022d6204a2098f0e7795`（与 registry 下载件一致）。
- 复核包：`E:\harness\dev-docs\drydock-1.2.5-复核包.md` §12 已登记发布记录。

### Fixed · 修复

- 组合预演不再对每个包各起一次 CLI + pnpm 解析，改为按批（默认 120 个/批，与全环境一致）合并 `plugin add`；`link:`/`workspace:` 跳过规则与每包目标版本保持不变。
- 结果里保留已装/未装边界；先一次性预解析本批 spec，任一失败即停，不再为后续批付安装成本（组合上限 20，实际只有 1 批）。
- `full` 模式的名字数组上限放宽到 200（与 `FULL_ENV_MAX_DEPS` 对齐）；`combined` 仍保留 20 个上限，UI 的「一次最多 20 个」不再误伤 full。
- 宿主在 full 下仍以 `buildFullEnvDeps()` 的整份 profile 依赖为准，不依赖调用方把 200 个名字逐一传全。
- `shadow-boot` 增加模块级 `INFLIGHT_PORTS`：`pickPort` 选中即登记、结束时释放；同一进程内两场预演不会拿到同一个 33090。
- 宿主 `selfUpdateTest` / `modShadowTest` / `marketRehearse` 共用跨入口单飞槽：忙时直接返回明确原因（同 key 的 `modShadowTest` 仍可续看），避免单包、组合、市场三条入口同时进入隔离安装。
- 修复「后完成安装的那场启动时 EADDRINUSE，整套安装白付」。
- 进入启动阶段前检查剩余预算：不足 `SHADOW_MIN_START_MS`（15 s）时不拉起引擎，直接以 `budget-exhausted` 收口。
- `stop`/`cleanup` 预留 `SHADOW_CLEANUP_RESERVE_MS`（15 s）计入总预算，避免「180 s 到了再花 0.5 s 收尾」。
- 默认预算统一走 `lib/shadow-budget.mjs`：预演默认 180 s、全环境 360 s；worker 与 CLI 显式传入，不再各自写死。
- `startEngine` 成功即代表已通过其内部 `waitForEngine`；自更新与回滚路径不再在外层重复等一次 45 s。失败路径最坏等待从约 180 s 降到约 90 s。
- 自更新入口用 `.drydock/self-update.lock`（`wx` 创建，写 pid/startedAt/target）防止两个 `--now`、UI 与 CLI 并发停引擎/装包/回滚；已有活跃锁时拒绝并给出正在运行的状态，30 分钟或 pid 已死可接管。
- 锁用 `wx` 原子创建；状态写入保留 tmp+rename（本版未新增 fsync，仍依赖原子 rename）。
- 更新进度、预演、下载、后台监视的轮询改为递归 `setTimeout` + in-flight 守卫；页面隐藏时暂停、`visibilitychange` 回前台补一拍；组件卸载清 timer 与 `AbortController`。
- 单拍 RPC 失败自动重试 3 次并退避；预演 key 存入 ref，重试优先 attach 宿主仍在跑的预演，不再因一次瞬时错误整轮报错并触发 `rehearsal-busy`；10 分钟超时成为明确可重试终态。
- 自更新弹窗与市场预演共用同一套托管规则。
- 客户端优先使用宿主返回的 `targets` / `covered` 判定目标是否覆盖；只有缺字段时才解析 `（已跳过本地依赖：…）` 后缀。宿主已 pass 的组合预演不再被客户端误判为过期。

> 完整发布说明：[`docs/releases/1.2.5.md`](docs/releases/1.2.5.md)

## [1.3.0-rc.3] - 2026-12-20（预发布）

> 通道：`next`（web 预发布，只发 next）；`latest` 保持 `1.2.4`、`desktop` 保持 `1.2.3-desktop.1`，本版不动。 引擎范围：`engines.dsh = >=0.1.7-rc.2 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0`；0.3 适配实测 0.3.0-rc.2 web，0.3.0-rc.1 纳入门禁区间但未单独实测；0.3 桌面形态未测。

### Added · 新增

- 版本号与文档同步到 `1.3.0-rc.3`：README、`docs/COMPATIBILITY.md`、`docs/INSTALL.md`、`docs/FAQ.md`、`docs/RESCUE.md`、`docs/SECURITY.md`、`docs/USAGE.md`、`docs/能力总览.md`、`docs/版本与轨道.md`。
- 本版继续包含 1.3.0-rc.2 的 DSH 0.3 web 适配、发布说明公开正文格式，以及 1.2.4 的 Windows `.cmd` 启动引擎日志修复、市场页 README 入口 / 自荐条 / 安装预演与客户端减重。

### Fixed · 修复

- **桌面救援球改开官方右侧栏卡片**：保留悬浮球 🛟 与拖动换位；点击打开官方右侧栏「快速检查与修复」卡片（复用 `RescuePanel`）；右侧栏不可用时回退 `http://127.0.0.1:3081/` 外部控制台；`/rescue` 不再作为桌面主入口（仍可直达应急）；web 端不回归。
- **桌面控制面只读**：`profiles/desktop` 下 3081/3082 控制面不启动、不停止、不重启引擎（409 `desktop-managed`）；桌面应用运行中（按进程探测；探测失败按只读保守处理）或 `profiles/desktop/lock` 存在时，修复 / 插件增删改 / 更新等写操作只读（409 `desktop-locked`）；应用完全退出后可离线修复与改插件；只读诊断 / verify / preview 保留；web 行为不变。

> 完整发布说明：[`docs/releases/1.3.0-rc.3.md`](docs/releases/1.3.0-rc.3.md)

## [1.3.0-rc.2] - 2026-12-16（预发布）

> 通道：`next`（web 预发布，只发 next）；`latest` 保持 `1.2.4`、`desktop` 保持 `1.2.3-desktop.1`，本版不动。 引擎范围：`engines.dsh = >=0.1.7-rc.2 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0`；0.3 适配实测 0.3.0-rc.2 web，0.3.0-rc.1 按用户反馈纳入门禁区间但未单独实测；0.3 桌面形态未测。

### Added · 新增

- **发布说明公开正文格式固化**：`docs/RELEASING.md` 明确 `docs/releases/<版本>.md` 分公开区与内部状态区，以单行 `<!-- drydock:internal -->` 分隔；公开区禁止出现内部过程性信息（复核状态、测试明细、发布流水等）与 `evidence/` 路径。
- 新增生成器 `tools/dev/release-body.mjs`（`<版本|路径> [--out <文件>] [--check]`，导出 `extractReleaseBody` 等）与检查器：`tools/dev/publish-all.mjs` 改为只把公开区作为 GitHub Release 正文（格式不合格直接 FAIL、不建 Release）；`test/test-docs.mjs` 与 `tools/dev/release-ready.mjs`（`release-body` 项）检查当前版本发布说明格式；新增 `test/test-release-body.mjs` 并挂进 `npm test`。
- 发布说明整理：`docs/releases/1.2.4.md` / `docs/releases/1.3.0-rc.1.md` 把内部状态段移到分隔标记之后、移除公开区里的证据文件名与状态行。

### Changed · 变更

- 推送：`release/1.3.0` @ `2e54cb9` 与 tag `v1.3.0-rc.2` → `origin`（tag 指向 `2e54cb9`）。
- CI：`.github/workflows/release.yml` run [49821075101](https://github.com/nonentity303/dsh-drydock/actions/runs/49821075101) 成功（9m42s）；同一提交触发的 `canary-dsh03.yml`（非门禁腿）失败，不阻塞发布。
- npm：`1.3.0-rc.2` 已发布，`dist-tags.next = 1.3.0-rc.2`（`latest = 1.2.4`、`desktop = 1.2.3-desktop.1` 未动）；attestation 端点 HTTP 200，2 条（publish v0.1 + SLSA provenance v1）。
- 双轨同字节：registry 下载件 = 本地 pack 件 = GitHub Release 附件，`701,068 B` / `sha256 6b8fbbe2cc1d96f0535925f2a10a529fe174a9933dc931a2b68bba55dc18c8c6`。
- GitHub Release：`v1.3.0-rc.2` 为 Pre-release（`--latest=false`），标题 `1.3.0-rc.2`，正文为 `release-body.mjs` 导出的公开区（2410 字符，无内部状态词），附件 `dsh-drydock-1.3.0-rc.2.tgz`（registry 下载件；首次误用临时文件名 `registry-130-rc2.tgz`，已删除该资产并按要求重传正确文件名）。

### Fixed · 修复

- **0.3 兼容门禁纳入 0.3.0-rc.1**：`package.json` 的 `engines.dsh` 与 `peerDependencies`（`@deepseek-ai/dsh-home-paths`、`@deepseek-ai/dsh-typert-protocol`）区间改为 `>=0.1.7-rc.2 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0`；`compat/reviewed-hosts.json` 的 `dsh-web-0.3.0-rc.2` 行 `kernelRange` 同步下调到 `>=0.3.0-rc.1 <0.4.0-0` 并在 notes 诚实注明 **rc.1 未单独实测（实测仍为 rc.2）**。
- 文档与测试口径同步：`test/test-desktop.mjs` 的 `engines.dsh` 断言、`test/test-escape-hatch.mjs` 增加 0.3.0-rc.1 覆盖断言；`README.md` / `README.en.md` / `docs/COMPATIBILITY.md` / `docs/FAQ.md` / `docs/INSTALL.md` / `docs/版本与轨道.md` 更新版本号与区间说明。

> 完整发布说明：[`docs/releases/1.3.0-rc.2.md`](docs/releases/1.3.0-rc.2.md)

## [1.3.0-rc.1] - 2026-12-16（预发布）

> ⚠️ 未在实际生产环境验证：仅完成隔离引擎（DSH 0.3.0-rc.2 web、隔离 DSH_HOME）实测，未在真实生产 profile / 3080 环境运行过；0.3 桌面形态未测，snapshot/RPC 未实调。 通道：`next`（web 预发布，只发 next）；`latest` 保持 `1.2.3`（`1.2.4` 待本地自更新复核后另行推送）、`desktop` 保持 `1.2.3-desktop.1`，本版不动。 引擎范围：`engines.dsh = >=0.1.7-rc.2 <0.3…

### Added · 新增

- `lib/bundles-official.mjs` 回落快照升级到 `0.3.0-rc.2`：`PROTECTED 16 / HIDDEN 11 / TEMPLATES 7`，新增 `RETIRED 4 / DESKTOP_ONLY 1 / CONNECTOR 7 / ON_DEMAND 2 / OPTIONAL 19 / EXTENSION 4 / EXPERIMENTAL 19 / MORE 12` 与 `INSTALLATION_OWNED_PROFILE_TUPLES`；退役包 `DRYDOCK_RETIRED_PACKAGES = ["@deepseek-ai/dsh-client-ui-settings-plugin-inventory"]`；`classifyBundle` 新增可选 `retiredSet` 参数、新增 `isRetiredBundle`；`officialCatalog`/`wireOfficialCatalog` 带 `discontinued`。新集合按可选校验（缺失=空集、坏类型=整包回落）。
- 新增 `test/fixtures/bundles-official/{0.2.2-rc.5,0.3.0-rc.2}.json` 与 `test/test-bundles-03.mjs`；`test/test-bundle.mjs` 按 0.3 `DESKTOP_ONLY_BUNDLES` 判版本、`test/test-mod-list.mjs` 隐藏样本钉 `@deepseek-ai/dsh-headless`；`tools/dev/verify-dsh03.mjs` 的 `official-bundles-exports` 升级为 8 新集合。
- 事实澄清：0.2.2-rc.5 官方包也导出部分新集合（RETIRED 2/OPTIONAL 16/EXPERIMENTAL 15/EXTENSION 3/MORE 11/ON_DEMAND 2/INSTALLATION_OWNED），缺 DESKTOP_ONLY/CONNECTOR；`dsh-experimental-terminal-bundle` 只是移出 HIDDEN，非退役。
- `src/client.jsx` 只注册 `settings.section`（order 60）作为入口（0.2.2 与 0.3 都由它提供）；`pluginNavigation` 提供 `{ openList, openItem, openBundle }`；`sidebar.panellist`/`main` 走安全注入。
- 版本探测：优先 `window.__DSH_BOOT__.release.version`，否则 `settings.section` 存在且 `settings.plugins.tab` 不存在 → 0.3，否则回落 0.2.x；0.3 走 `LEGACY_PLUGIN_CHILDREN`(7) / `MODERN_PLUGIN_CHILDREN`(10，含 `plugins.add.actions list/root`、`plugins.tab list/root`、`plugins.item.control keyed/root`)，槽位缺失/抛错降级不崩。
- 新增 `test/test-slots03.mjs`（91 checks）；`test/test-desktop.mjs` / `test/test-render.mjs` 槽位预期同步。bundle `P-01 = 199,846 B / gzip 50,466 B`（预算内）。
- `docs/RESCUE.md` 新增「十、逃生舱契约」：0.3 拒载（`engines.dsh` 不满足）时 3081 `/plugins`、3082 `/rescue` 仍可用，内核未知走 `warn` 放行不 fail-closed。
- 新增 `test/test-escape-hatch.mjs`（默认 7 项 + `--with-engine` 8 项）；`package.json` 增加 `test:escape-hatch` / `test:escape-hatch-engine` 并把默认腿挂进 `npm test`。
- 新增 `.github/workflows/canary-dsh03.yml`（Node 24.22.3，`continue-on-error: true`，workflow_dispatch / schedule / PR / push master+release/1.3.0）与 `tools/dev/verify-dsh03-canary.mjs`（未豁免 add 记录退出码 → 精确版本豁免后 add → 隔离 0.3 引擎启动 → 调 `verify-dsh03 --scenario exempt` → 证据 token 脱敏）。
- 本地端到端：verdict=pass（W7 回执：未豁免 add=1、豁免后 add=0；引擎 49921；drydock 加载=true、官方插件页不加载、client.inject 4/4、`/rescue` 未登录 401 → cookie 200、`client.js` 200）。1.3.0-rc.1 最终候选 tgz 复跑：verdict=pass、未豁免 add 退出码=0（engines 已含 0.3，无需豁免）、动态 `drydockEntry=true officialPluginManagerEntry=false inject4=4/4 /rescue(noCookie)=401 /rescue(cookie)=200 client.js=200`、接触面 9 pass/1 fail/1 unknown。
- 修复 `tools/dev/verify-dsh03.mjs` 的 platform 取值为 `process.platform`；`official-page-slots` 与 `plugin-navigation-port` 两条静态启发式按 W4 后的实现更新（children 改扫槽位名常量、pluginNavigation 键窗口放宽到 60 行），剩下 1 fail 为 `webserver-rescue`（0.3 鉴权语义变化，已知设计差异）、1 unknown 为 0.3 desktop；`tools/dev/README.md` 登记 canary 脚本。
- `compat/reviewed-hosts.json` 新增 `dsh-web-0.3.0-rc.2` 行（form=web、`kernelRange=>=0.3.0-rc.2 <0.4.0-0`、`shellRange=null`、复核 2026-12-16、到期 2027-01-15；不写 desktop 0.3 行，notes 写明未覆盖 snapshot/RPC 实调、desktop、rc.2 之后版本）；`engines.dsh` 与 `peerDependencies`（`@deepseek-ai/dsh-home-paths`、`dsh-typert-protocol`）同步到新区间；版本切 `1.3.0-rc.1`。
- 新增 0.3.0-rc.2 web 浅档验证证据（5 项 pass，证据有效期至 2027-01-15）并重建 `matrix.json`（3 条、0 过期、工具 `1.3.0-rc.1`）。
- 文档同步 1.3.0-rc.1 / `next` 通道与 0.3 口径：`docs/FAQ.md` 新增「DSH 0.3 升级前检查清单」（Node `^24.22.3 || >=26.13.1` → 备份 `~/.dsh` → 装 `dsh-drydock@1.3.0-rc.1`/`@next` → 再升引擎；附 drydock 消失时的就诊入口），`docs/COMPATIBILITY.md` 加 0.3 行与通道拆表，`docs/INSTALL.md` / `docs/USAGE.md` / `docs/SECURITY.md` / `docs/RESCUE.md` / `docs/版本与轨道.md` / `README.md`(119 行) / `README.en.md`(116 行) 同步；不改 1.2.4 发布说明。
- `test/test-desktop.mjs` 版本/引擎断言与 `test/test-escape-hatch.mjs` 拒载模拟区间随 1.3 口径更新（拒载模拟改用显式不兼容区间，不再依赖候选 `engines.dsh`）。

### Changed · 变更

- tag `v1.3.0-rc.1` 指向 `33ad3e1`（分支 `release/1.3.0`）；CI run `49795210040`（push tag，约 10m1s）全绿（回归测试 / 发布通道 / npm OIDC 发布 / registry 核对 / provenance+attestation 核对）。
- npm：`next=1.3.0-rc.1`（`latest=1.2.3`、`desktop=1.2.3-desktop.1` 未动）；发布件 698,428 B / 75 文件 / sha256 `cf04d58b…0478c`，与本地候选 tgz 逐字节一致；attestation `GET /-/npm/v1/attestations/dsh-drydock@1.3.0-rc.1` = 200（2 条：publish + SLSA provenance）。
- GitHub Pre-release `v1.3.0-rc.1`（非 Latest，资产 = registry 同字节 `dsh-drydock-1.3.0-rc.1.tgz`），发布说明含「未在实际生产环境验证」标注。

> 完整发布说明：[`docs/releases/1.3.0-rc.1.md`](docs/releases/1.3.0-rc.1.md)

## [1.2.4] - 2026-12-16

> 已在真实生产环境验证（2026-12-16）：3080 正式 profile 经本地自更新（1.2.3 → 1.2.4）+ 重启安装成功；期间发现并修复「管理器页面消失」回归（见 Fixed · 四），修复后 3080 管理器页面恢复正常。 通道：`latest`（web 正式版）；`next` 为 `1.3.0-rc.1`（0.3 适配预发布，本版不动）、`desktop` 仍为 `1.2.3-desktop.1`，本版不动。 引擎范围不变：`engines.dsh = >=0.1.7-rc.2 <0.3.…

### Added · 新增

- 市场卡片新增 README / 仓库外链（`lib/market-links.mjs` 纯函数：GitHub README/仓库 → https 主页 → npm 页，`noopener noreferrer` + 新标签）。
- 市场页顶部自荐/求 Star 提示条：✕ 当次隐藏，「不再提示」持久化到 localStorage `dsh-drydock.marketPromo.v1`；zh/en；桌面官方页不显示。
- 客户端不再打包 `zod`：改用 `lib/remote-wire.mjs` 无 zod 线格式描述符（48 个，与宿主 zod 描述符逐项一致；host 端校验仍用 zod，wire 格式 / RPC 名称不变）。
- 体积：raw `392,002 → 198,007 B`，gzip `104,766 → 49,823 B`（预算保持 raw ≤393,000 / gzip ≤100,000，未抬预算、未加运行时依赖）。
- 在隔离 web 宿主 0.2.2-rc.5 上续期 `compat/reviewed-hosts.json` 的 `web` 行（TTL 30 天，到期 2027-01-15，`kernelRange` 不变），`matrix.json` 对齐，并补充隔离验证证据。
- CI 新增实验性 `macos-latest` 腿（`continue-on-error: true`），平台相关用例显式 skip；README/README.en 的平台表述同步改为「Windows 已实测；macOS/Linux 仅 Node 层实验性 CI，未实测」。
- `docs/ARCHITECTURE.md` 去写死版本行与行号锚点；清理 `docs/`（含历史发布说明）里失效的 `dev-docs/` 引用，新增 `docs/dev-notes/README.md` 并登记索引。

### Changed · 变更

- 通道：`latest`（web）；tag `v1.2.4`（`b9601d4`，分支 `feat/1.2.4-window`）。
- CI：`Release to npm` run `49808616714` **success**（11m45s）；发布到 npm（OIDC）与发布后核对 / attestation 步骤全过。
- registry：`dsh-drydock@1.2.4`（dist-tags：`latest=1.2.4`、`next=1.3.0-rc.1`、`desktop=1.2.3-desktop.1`）；发布件 **696,132 B / sha256 `FDDDC7A0…934F7`**（与本地候选 `pack-124-v3` 逐字节一致），integrity `sha512-H7+wcxlwRts8DTVdTt7yl1RnmsASMStYAtwMrFPQWG7F82QEKUQV0jeFNVjTyj7VXu5X4DXSzTEzi8SD4ijg4w==`，shasum `d3a5552f…3dd4`；attestation `GET /-/npm/v1/attestations/dsh-drydock@1.2.4` = **200（2 条：publish v0.1 + SLSA provenance v1）**。
- GitHub Release：`v1.2.4`（非 prerelease、现为 Latest；标题「v1.2.4 — Windows 启动器令牌日志修复 + 市场页安装预演与刷新反馈 + 客户端减重」；资产 = registry 下载的同字节 `dsh-drydock-1.2.4.tgz`；正文已剔除待复核/测试证据等内部状态信息）。
- 用户 2026-12-16 21:30 授权「可以开始推送了」。

### Fixed · 修复

- **现象**：3081 启动器/3082 守护在 Windows 上拉起引擎后，`<DSH_HOME>/logs/web.log` 里没有本次 token 行，3081 显示「引擎已运行，但拿不到登录链接」。
- **根因**：`lib/enginectl.mjs` 的 `.cmd/.bat` 分支用 `detached: true` + stdio 文件描述符启动时，Windows 下（经 shim 再拉起 node 的双层进程）子进程写入 stdout 的令牌行没有落到 `web.log`。
- **修复**：`.cmd/.bat` 分支去掉 `detached: true`，保留 `windowsHide: true`、`windowsVerbatimArguments: true` 与 stdio fd，`child.unref()` 照旧；`.exe/.com` 直接 spawn 与非 Windows 路径不变。新增 `test/test-boot-spawn.mjs`（修复前 1/5 通过 → 修复后 5/5）。
- **兼容行为**：`bin/open-boot.mjs` 的登录链接等待从 2s 放宽到 10s（轮询 `web.log` 大小/mtime/新行）；`/api/status` 增加 `loginLink` 诊断（只记状态：`logPath/exists/mtime/hasTokenLine/lastTokenValid/lastTokenCheckedAt`，**不记 token 值**）；确认「引擎已运行但拿不到 token」时给出「到 `/rescue` 重启引擎一次」的出路文案（升级到本版后的语义）。
- **文档**：`docs/FAQ.md`、`docs/RESCUE.md` 改为「启动器拉起的引擎会落 web.log；手工/其他路径启动的不会；升级到含修复版本后，`/rescue` 重启引擎一次即可恢复」。
- `lib/preflight.mjs` 的 `detectHostForm` 改为与 `lib/index.js` 的 `hostFormForSnapshot()` 同源：`DSH_USER_AGENT_SUFFIX === "dsh-profile/desktop"` 或 profile 名 `desktop` → desktop；其它非空 profile → web；无 profile 事实时回落 `<DSH_HOME>/.drydock/host-profile.json`；仍无 → `unknown`（不再猜 web）。不再用 `DSH_DRYDOCK_HOST` / `ELECTRON_RUN_AS_NODE` 当桌面证据。
- `assembleHostFacts()` 的 `shell` 接入 `desktop-runtime.json` 的 `release.version`（复用既有 asar 只读解析，读不到返回 `null` 不命中桌面行）。
- **现象**：在 3080 正式 profile 用 `drydock-update --accept-local ... --now --force-restart` 从 1.2.3 升 1.2.4 时，worker 停在「预演新版本 — 通过」后消失，状态文件卡在 `running`，引擎停着、高版本未安装。
- **根因**：Windows 下引擎子进程位于 DSH 的 Job Object（`KILL_ON_JOB_CLOSE`），自更新停引擎时 worker 也被连带杀掉。
- **修复**：`lib/self-update.mjs` 的 `spawnDetachedWorker` 在 Windows 通过 WMI `Win32_Process.Create`（PowerShell 调用，脱离 Job）拉起 worker，失败回退普通 detached spawn；`bin/drydock-update.mjs --log <file>` 给 worker 落日志。回归测试：`test/test-self-update.mjs`（WMI 路径 / 回退 / 日志）。
- **现象**：1.2.4 装上并重启后，3080 侧边栏「插件管理」入口与 main/plugins 面板全部消失（页面只剩部分导航）。
- **根因**：W3 的 `lib/remote-wire.mjs` 轻量描述符只有 `{ mode: "strict", typeSymbol }`；0.2.2 的 `@deepseek-ai/dsh-typert-registry` 在 `ctx.remote.$mount()` 校验每个 strict codec 必须有 `create()` 工厂，缺失即抛 `strict codec has no create() factory`，导致客户端插件 apply 中断。
- **修复**：`strict()` 补回零依赖轻量 `create()`（返回 `parse` 透传 / `safeParse` 成功对象，不引入 zod）；`test/test-bundle.mjs` 断言所有 result/参数 codec 均带 `create()` 且不是 zod 结构。

> 完整发布说明：[`docs/releases/1.2.4.md`](docs/releases/1.2.4.md)

## [1.2.3-desktop.1] - 2026-12-15（预发布·桌面通道）

> 预发布（桌面通道）：`1.2.3-desktop.1` 的 semver 低于同核心正式版 `1.2.3`，不会顶掉 `latest`；本版只发布到 npm dist-tag `desktop`。 安装（桌面 profile 必须用桌面版自带 CLI `resources\runtime\cli\bin\dsh.cmd`）：`dsh plugin --profile desktop add dsh-drydock@desktop`（或显式 `@1.2.3-desktop.1`；桌面通道不要写“装最新版”）。n…

### Added · 新增

- `lib/remote.js` 的 snapshot 增加可选字段 `hostForm`（`web` / `desktop` / `unknown`）；旧宿主不返回该字段，客户端按网页版处理（本次**没有**新增 `hostWarnings`）。
- `hostFormForSnapshot()` 只认当前 Host 的运行事实：`DSH_USER_AGENT_SUFFIX === "dsh-profile/desktop"` → 当前 profile 名（只有 `desktop` 算桌面；其它非空 profile 按 web，**克隆 profile 不会自证为桌面**）→ 缺 profile 名时回落首启画像缓存（`<DSH_HOME>/.drydock/host-profile.json`，TTL 30 天）。`DSH_DRYDOCK_HOST` 覆盖只服务诊断/画像，**不改** snapshot.hostForm（避免与 patch 的 profileContext 门控打架）。
- 官方桌面不经过 open-boot 首启入口：`lib/index.js` 在 `desktop` profile 启动时惰性 `import("./host-profile.mjs")` 补写首启画像（失败不阻断；不碰 profile / 锁；遵守 host 入口不静态 import 的白名单）。
- 守护/诊断侧仍可看到宿主形态与桌面壳版本（`host-descriptor` 维持独立只读视图）。

### Changed · 变更

- `cordis.patch.yml` 头注释：去掉过时的「`dsh-client-ui-slots` 会抛错」，改为「slots 由 renderer 提供；同名 key / 重复子槽位声明仍是硬冲突；桌面形态保留官方页」。
- README / README.en / `docs/版本与轨道.md`：桌面 profile 安装命令旁写明使用桌面版自带 CLI（全局 `dsh` 会拒绝 `--profile desktop`）；README 版本行同步为 `1.2.3-desktop.1`。
- `docs/COMPATIBILITY.md`、`docs/能力总览.md`、`docs/ARCHITECTURE.md`、`docs/USAGE.md`、`docs/宿主描述与桌面消歧.md`、`docs/兼容门禁-reviewed-hosts.md`：同步桌面状态（2026-12-15 真机安装重启后官方插件页显示、doctor 通过，C6 其余项待补）、slots 服务口径、桌面壳版本口径（`desktop-runtime.json` 的 `release.version`，不是 Electron 版本）与条件化 patch 说明。
- 本发布说明与 `CHANGELOG.md`（由 `tools/dev/gen-changelog.mjs` 生成，不手改）。

### Fixed · 修复

- `- id: ui-plugin-manager` 的 `disabled` 由静态 `true` 改为 boot 期条件表达式 `!!js "ctx.get('profileContext')?.name !== 'desktop'"`：**网页 / 其它 profile 仍停用官方页**（维持本包接管行为），**官方桌面（profile=`desktop`）保留官方插件页**；`profileContext` 缺失时 fail-closed（仍停用），不改变网页语义。
- 判定用官方 `dsh-web-app`（0.2.2-rc.5）自己的桌面门控写法 `ctx.get('profileContext')?.name`；不检查 `profiles/desktop/lock`（官方桌面正常运行时没有 lock，它只是写入互斥的瞬态文件），也不用 `require`（`!!js` 求值环境里没有 `require`）。
- 之前的坏路径：静态停用 + drydock 接管 → 桌面自带插件页/市场入口消失，而 drydock 在桌面又拒绝 pnpm 增删（单实例锁）；或官方 `PROTECTED_PLUGINS` 强行保留页面 → drydock 再注册同名 `main` key / `sidebar.panellist` id → 同名槽位硬冲突、插件页白屏。
- 行 id 仍为 `drydock`（不占官方 `plugin-manager`），`- insert` 不变。
- `settings.plugins.tab` / `sidebar.panellist` / `main`（key=`plugins`）三处 `slots.inject` 改为**仅在非桌面形态执行**：页面协议为 `dsh-app:` 或 `snapshot.hostForm === "desktop"` **任一命中**时跳过（同时跳过与 `layout` 的互操作 / 面板恢复）；旧宿主没有 `hostForm` 时照旧接管，桌面形态不再与官方页抢同名 key。
- 桌面形态保留官方插件页；drydock 的救援球与后端能力（诊断 / 救援等）仍在，**不额外注册**「插件管理」入口。
- `scope.slots` 服务由 `@deepseek-ai/dsh-client-ui-renderer` 提供（0.2.2 起已无独立的 `@deepseek-ai/dsh-client-ui-slots` 包）；**不新增包依赖**，`dsh.client.inject` 仍为 renderer / settings / locale / api-gateway。
- hostForm 读取有 2 秒上限，读不到时按网页版处理；`apply` 的异步门控带移除后不注册的卫语句，避免释放后往 inactive ctx 挂槽位。
- 官方桌面插件启停栏的卡片/行由 `@deepseek-ai/dsh-app-boot` 的 `readPluginMeta` 读取包根 `package.json.icon`（或导出 `<pkg>/icon`）并转成 data URL；drydock 之前没有 `icon` 字段，官方页只能显示默认占位图。
- 本版在包根增加 `"icon": "./assets/logo.svg"`，并把 README 同款品牌 logo（DeepSeek 白鲸 + 插件货箱）放进包内 `assets/logo.svg`（`files` 白名单已有 `assets`）。网页形态的 drydock 自管页面原本就内联同一 logo mark，不受影响。

> 完整发布说明：[`docs/releases/1.2.3-desktop.1.md`](docs/releases/1.2.3-desktop.1.md)

## [1.2.3] - 2026-12-10

> 状态：已复核通过并发布（用户 2026-12-10 23:2x 明确同意后走 CI/OIDC）。发布记录见文末。 背景：上一版 1.2.2 曾在我未获授权时被推上 npm，已按用户指示 `npm unpublish` 撤回（`latest` 回到 1.2.1、 `dsh-drydock-1.2.2.tgz` 404、远端 tag `v1.2.2` 已删）。本次 1.2.3 的代码含 1.2.2 的全部改动。

### Changed · 变更

- **插件摘要被压成竖条**：中文每行只剩 1–3 个字，单行 `li` 实测高 **897px**（dsh-backup）、**627px**（web-search-free）；
- **按键被裁掉**：行内按键溢出到分组容器外，`市场详情 / ⚙ 配置 / ⚙ 插件配置` 整枚看不见（480px 视口下 `⚙ 插件配置` 溢出 **211px**）。
- 通道：`latest`（web）；tag `v1.2.3`（master `bd1d5f8`）。
- **首次发布失败**：run `48581600306` 的「发布到 npm（OIDC）」步骤报 `TLOG_CREATE_ENTRY_ERROR (409) an equivalent entry already exists in the transparency log` —— Sigstore 拒绝重复的 tlog 条目，`npm publish` 未落库（registry 上当时仍 `latest=1.2.1`、1.2.3 与 tarball 均 404）。按 `docs/RELEASING.md` 的失败口径处理：**不重打 tag、不删 tag**，`gh run rerun --failed` 重跑同一步 → **`Release to npm` run `48581600306` 由 failure → success**（发布后核对 / attestation 两步全过）。
- registry：`dsh-drydock@1.2.3`（dist-tags：`latest=1.2.3`、`desktop=1.1.7-desktop.1`、`next=1.1.0-rc.2`）；发布件 **733,507 B / 72 文件 / sha256 `E80C1892…83D3`**（与本地 `npm pack` **逐字节一致**）， integrity `sha512-bM49XT6bn7hFlChPjFflz/…/XYFbf67w==`，shasum `80c2517c…901ec`； attestation `GET /-/npm/v1/attestations/dsh-drydock@1.2.3` = **200（2 条）**。
- GitHub Release：`v1.2.3`（标记 Latest，资产 = **registry 下载的同字节** `dsh-drydock-1.2.3.tgz`，首次上传时文件名取错成 `registry-1.2.3.tgz`，已删除并用标准文件名重传）。
- master CI：Test run `48580786642`（`bd1d5f8`）windows-latest node22/24 门禁 **success**（ubuntu 实验腿红，已知非门禁）。
- 本机：3080 profile 依赖切到 registry `dsh-drydock@1.2.3`（引擎重启由用户执行）；隔离引擎 33080 已停。

### Fixed · 修复

- `useNarrowPanel(node)` + `NARROW_PANEL_WIDTH = 830`：用 **ResizeObserver 量面板自身宽度**（不是视口宽度 —— 侧栏、分屏、浏览器缩放都会让两者不同），< 830px 切窄布局。回调 ref + 节点为依赖（面板要等 `list()` 回来才挂载，用 `useRef` 的 effect 只跑首轮、节点还不存在就再也观察不到）；跨断点才 `setState`，拖侧栏不狂重渲染。
- 两套模块级行布局 `WIDE_ROW_LAYOUT` / `NARROW_ROW_LAYOUT`（不每次渲染造对象，也便于断言）：
- **宽**（≥ 830px）：单行三段 `[状态][摘要][右侧按键列]`；本次新增**摘要保底 240px**，右侧列改 `flex: 0 1 auto` 且内层 `flexWrap: wrap` —— 面板 800~880 一段不再把摘要压成 181px 竖条，按键在列内折行、不再撑破行被裁。
- **窄**（< 830px）：`[状态][摘要]` 占满第一行（摘要 `flex-basis: 200px`），右侧列 `flex-basis: 100%` 落到第二行起；徽章/开关行与操作键行各自 `flexWrap: wrap` 且右对齐；状态列 86 → **64px**，宽度让给摘要。
- 无 ResizeObserver（jsdom 单测 / 老浏览器）时**恒为宽布局**，与修复前一致。
- 「全部展开 / 全部收起」点击区 — 56×20（低于 24px 触控标准） — `linkButtonStyle` padding 2/4 → 5/8，约 56×26
- 「重置开关」与「↻」 — 分散在同一 flex 里，窄屏换行时 ↻ 被甩到下一行独占一行 — 包成不换行的按钮组，永远相邻
- 分组头标题 — 长标题 + 计数在极窄屏互相挤压 — 标题 `minWidth:0` + ellipsis，计数 `flex:none`
- 窄屏行间距 — `rowGap: 8` — `rowGap: 6`（三段更紧凑，一屏多看一行）

> 完整发布说明：[`docs/releases/1.2.3.md`](docs/releases/1.2.3.md)

## [1.2.1] - 2026-12-08

> 发布记录（2026-12-08 14:1x CST） - 通道：`latest`（web）；tag `v1.2.1`（master `ccfa4bd`）→ release run `48000223340` success，带 attestation（`GET /-/npm/v1/attestations/dsh-drydock@1.2.1` = 200）。 - registry：`dsh-drydock@1.2.1`（dist-tags：`latest=1.2.1`、`desktop=1.1.7-deskt…

### Fixed · 修复

- install 后跑一次 `dsh --profile <p> --dump-config`（boot-free，输出是补丁分层），扫描带固定 `port` 的条目；
- 端口满足任一条件即判定冲突：**已被宿主监听**（复用模块 `isPortFree` 探针）/ **属保留端口**（3080·3081·33080）/ **等于预演自身端口**；
- 只对隔离 profile 的 `cordis.patch.yml` 追加 `- id: <id> disabled: true`（DSH loader 按 id 覆盖字段，能压过 bundle patch 的 insert/config）；
- **通用、不按插件名单**：凡端口写在配置里的插件都覆盖；端口空闲时不降级（该插件仍会被真实启动并验证）；
- fail-open：dump/改写失败只记「宿主端口隔离跳过/未生效」，不阻断预演；
- 端口写死在代码里的插件由 start 失败分类兜底：`EADDRINUSE` → 显式标注「宿主端口冲突」；
- 顺带加固：引擎 `exit/error` 在启动后立即挂监听，150ms 观察窗口内的快速失败不再被误报成「预算内未就绪」。

> 完整发布说明：[`docs/releases/1.2.1.md`](docs/releases/1.2.1.md)

## [1.2.0] - 2026-12-07

> 发布记录（2026-12-07 22:40 CST） - 通道：`latest`（web）；tag `v1.2.0`（master `e95055a`）→ release run `47843952235` success，带 attestation（`GET /-/npm/v1/attestations/dsh-drydock@1.2.0` = 200，2 条）。 - registry：`dsh-drydock@1.2.0`（dist-tags：`latest=1.2.0`、`desktop=1.1.7-d…

### Added · 新增

- 只认证「**真的跑通**」的启动：R1 引擎健康（HTTP 握手 + dsh 身份指纹）→ R2 稳定窗口（默认 20s 内没有重启/新增失败）→ R3 无崩溃签名（吃 `lib/crash-signatures.mjs` 的正式表）→ R4 快照可写（fail-open）。
- 三条「不认账」规则：进程数为 0、120s 内未通过握手、快照得到 0 个文件 —— 一律**不刷新** last-good。
- 快照槽 `<DSH_HOME>/.drydock/last-good/<profileKey>/`，白名单只含 `package.json` / `cordis.patch.yml` / `cordis.yml` / `pnpm-lock.yaml` / `pnpm-workspace.yaml` / `plugin-manager.json` / `.plugin-manager/boot-snapshot.json`；**绝不含** `node_modules`、`.env`、`.credentials.yaml`、`sessions/`。
- 认证快照保留 5 份；回滚前自动 `pre-rollback-<ts>`（10 份）；`--diff` 给出 added/removed/changed 三类；`--rollback` 必须 `--yes` 两步确认，且要求引擎已停（未停 → exit 2，**不动任何文件**）；回滚后自动起引擎并等健康，失败 → exit 1 + 保留现场。
- 接线：`bin/open-boot.mjs --supervise` 每个心跳调用（lib 内幂等，同一次启动不 churn）；任何异常/写失败只记日志，**永不拦引擎**。
- `/preview` 与 `/rescue` 共用同一套 UI 与只读检查；顶部常驻横幅「演习模式 · 不会写入任何配置 · 启动/停止引擎被服务端拒绝」，页面注入 `<meta name="dsh-preview">`。
- **服务端强制**：`fixProfile(dir, { dryRun: true })` 只算计划（`plan` 动作序列）不落盘；`POST /preview/api/start|stop` → 409 `preview-noop`；令牌/Origin 判定与真实救援页完全一致（缺令牌 401，不因演习降级）；`?apply=1` 不能打开写能力。
- 计划与真修共用同一份判定 —— 演习看到的动作不会与真修漂移（`test-preview` 用同一 profile 副本对比）。
- 正式签名 6 条（每条带脱敏样例与 sha256）：插件加载 / 启动握手 / 运行中三类；裸 `ENOENT` **不命中**，`ENOENT … package.json` 归 `plugin-load-enoent`。
- `doctor --json` 顶层新增 `crashAttribution`（available/scanned/matched/unknown/byPhase/entries）与 `presetDangling`；未匹配行进 `unknown` 桶并保留前 3 条脱敏原文，**绝不静默丢弃**。
- `PROVISIONAL` 候选签名（来自同行清单的二手转述）**不进 doctor 输出**，只在文档里列「待核验」。
- preset 悬空：配置层（dump-config 可注入 / `DSH_DRYDOCK_DUMP_CONFIG`）与会话层（可读则计数，zstd 不可用/格式不符 → `unavailable`），只读不修。
- 每次卸载在 legacy `.rescue-bak-*` 之后、删除之前产出一个备份包：`<profile>/.plugin-manager/backups/<id>/`，含 `manifest.json`（`drydock-backup/1`、逐文件 sha256）+ `files/`（白名单 5 个配置）+ `rescue/rescue.mjs` + `rescue/如何恢复.md` + `README.txt`。
- `rescue.mjs` **零依赖、自包含**（只用 Node 内置模块、不 import drydock）：`--list / --check / --restore --dry-run / --restore --apply / --help`；恢复前强制 dry-run 预览、覆盖前留 `.pre-restore-<ts>`、重复 apply 幂等报 `noop`；Node < 20 给手动复制说明（exit 2）。
- 凭据文件与会话数据**永不入包**（`sk-` / `API_KEY=` / `.credentials` 字节扫描 0 命中）；备份失败只记日志、不阻断卸载。
- `--install-autostart` 把最小运行集（`package.json` + `bin/` + `lib/` + `node_modules/yaml`，约 3.9 MB）复制到外置根（默认 `%LOCALAPPDATA%\dsh-drydock\<version>\`，`--external-dir` 覆盖），外置 `.vbs` 也落外置根、Run 键指向它；`--profile-name` 让外置 `.vbs` 正文保持纯 ASCII（中文用户名不乱码）。
- 启动时三方比对（外置副本 vs 自身包 vs 源副本）逐文件 sha256，不一致**原子刷新**（临时目录 + rename，失败只告警）；外置缺失 → 回落 profile 内路径（1.1.7 行为）。
- `--autostart-status` 增 `external=ok|missing|stale` + `externalVersion`；`--uninstall` 只清理「归属标记 = 本 profile」的外置副本。
- `--supervise` 每个心跳做三项校验（Run 键存在 / `.vbs` 存在且能解析出 open-boot.mjs / 锁端口持有者是自己），任一失败 → **进程内**重建自启（不 spawn 外部进程），`health.log` 记 `autostart-repaired`（原因 / 旧值 / 新值）。
- 30 分钟同因防抖；连续失败 3 次停止并告警；`autostart.disabled` 墓碑存在时**不复活**；只对装过自启的 profile 生效（不擅自给手工 `--supervise` 的 profile 装自启）。
- 只读探测：候选目录（`DSH_BACKUP_DIR` → 常见默认）→ marker 契约（`rescue.mjs` + `auto.json` 或 `*.tar.gz.sha256`）→ 新鲜度/周期；`/api/status`、doctor JSON、救援页都显示「最近 X 小时前 / 每 N 小时」。
- `doctor --json` 新增 `backup` 段；`GET /rescue` 仅在命中时渲染「数据恢复（外部备份）」区块；`POST /rescue/api/backup-restore` 只**拉起**外部程序（Windows 优先 `点我恢复.bat`，否则 `node rescue.mjs`），目录只能来自服务端探测，请求体不能指定路径；未命中 409、演习模式 409。
- 边界：不 import 对方代码、不解析归档、不读凭据、不纳入 drydock 事务回滚。
- `lib/profile-snapshot.mjs`：在写 profile 之前留最小快照到 `<profile>/.plugin-manager/snapshots/<时间戳>/`，只覆盖 `package.json` / `cordis.patch.yml` / `pnpm-lock.yaml` / `plugin-manager.json` 四个配置面文件（存在才拷），**绝不**碰 `node_modules`、`.credentials.yaml`、`.env`、`sessions/`、`downloads/`。
- 内容相同**不重复产快照**（同一配置反复启停不刷配额）；保留最近 20 份，只在新快照成功后清理最旧；写失败 fail-open（只记日志，绝不断主流程）。
- 接线：宿主 `setEnabled` / `resetToggles` / `uninstallOne` 与 3081 兜底页 `setBundleEnabled` 写盘前各留一次；与 B1 备份包、A1 last-good 分工明确（B1 = 卸载救援包、A1 = 启动认证快照、E5 = 日常写前快照）。
- **问题**：同一个 profile，3080 卸载两个插件都回滚（报错还不同），3081 两个都能卸载（其中一个只警告）。根因是两套算法口径不同：3080 卸后跑**全 profile** verify（含卸载前就存在的无关问题）→ 任一 issue 整单回滚； 3081 只验目标包后置条件，不满足只 warn。另外两个 3080 的 pnpm remove 未排除 pnpm 的 24h 冷静期，可能被 policy 直接打回。
- **修法（`lib/uninstall-verify.mjs`，两边共用）**：
- pnpm remove 统一带 `--config.minimumReleaseAge=0`（卸载不该被安装期策略挡住）；
- 后置条件只认**目标包**（依赖 / bundles / patch）+ **本次新引入**的 bundle/patch 问题；卸载前已存在的问题列入 baseline，不再触发回滚；patch 残留 / pnpm ls 残留降级为 **warning**（与 3081 一致）；
- 3080 的 patch 清理改为按包名正则（与 3081 同源），禁用/未加载插件的 patch 行也能清干净。
- 测试：`test/test-uninstall-parity.mjs` **8/8**（冷静期参数 / 无关问题不回滚 / 新问题回滚 / 残留只警告 / 三形态 patch / 两边同源）。
- `drydock-verify` 支持本地 tgz / `name@version` / `github:owner/repo#ref`；`--install` 在隔离 home + 空闲端口真装一次，产出 `evidence/<name>@<version>.json`（`install-probe` / `boot-smoke`，30 天 TTL，沿用 evidence-v1 不升 schema）。
- 安装门禁（`hostGateRefusals` 之后）默认**关**：`DSH_DRYDOCK_PROBE=1` 才启用；probe 失败 → 拒绝（`install-probe-failed`，带证据路径）；超时/不可用 → 放行 + warn；`detectDuplicateCore` 检查 `@deepseek-ai/*` 核心包双实例（warn/pass）。
- **安全边界（README / SECURITY / UI 三处一致）：probe 会以当前用户权限执行第三方插件代码，不是沙箱，不做恶意代码判定。**
- 更新流程改为：phase 0 活跃 turn 探测（`active` / `unknown` fail-closed，`--force-restart` 才继续并记 bypass）→ phase 1 shadow boot（隔离 home/端口起新版本，失败**不停正式引擎**）→ 停引擎 → 装 → 起+健康 → 回执；`--skip-shadow` 显式跳过。
- `lib/active-turn.mjs`：只读接口 / 会话 zstd 事件重算，读不到一律 `unknown`（绝不当作 idle）。
- 回执 `drydock-update-receipt/1` 落 `<DSH_HOME>/.drydock/self-update/receipts/<id>.json`（原子写、保留 20 份；from/to/downtimeMs/shadow/steps/rollback/exitCode，不含凭据与绝对家目录）；3080 自更新卡片与 `--status` 可见。
- 状态 schema 升 2，`readState` 兼容 1（旧状态迁移为「无预演记录」）。

### Changed · 变更

- 安装门禁多一道可选的 probe（默认关，行为与 1.1.7 一致）。
- 救援页与 3081 兜底页新增「演习」「数据恢复（外部备份）」入口；`/api/status` 新增 `backup` 字段与 `previewPage/previewApiPrefix`。
- `doctor --json` 只增字段（`crashAttribution` / `presetDangling` / `lastGood` / `backup`），不改既有字段。
- 仓库新增 `assets/`（随 npm 包发布：`files` 加 `"assets"`）；新增两个 bin：`dsh-drydock-last-good`。

> 完整发布说明：[`docs/releases/1.2.0.md`](docs/releases/1.2.0.md)

## [1.1.7-desktop.1] - 2026-12-05（预发布·桌面通道）

> 发布记录（2026-12-05 20:59 完成） - 通道：`desktop`（预发布）；tag `v1.1.7-desktop.1` → CI OIDC 发布（release run `47522005262`，success），带 attestation（`GET /-/npm/v1/attestations/dsh-drydock@1.1.7-desktop.1` = 200，2 条）。 - registry：`dsh-drydock@1.1.7-desktop.1`；dist-tags：`lates…

### Added · 新增

- `lib/desktop-runtime.mjs`：`readResourcesRuntime()` / `normalizeRelease()` / 读取上限常量（纯只读，无写盘、无 spawn）。
- `test/test-diagnostics.mjs`：C-38 归档根布局、C-39 `dsh/` 官方布局（真 asar 头，断言有界读取与 `dshVersion`）、 C-40 doctor JSON 三处版本一致；C-29 改为「非归档/坏归档 → 中文降级说明」。
- `test/test-host-descriptor.mjs` ⑫：安装目录优先、`dshVersion` 作为内核证据（社区改造版形态）。

### Fixed · 修复

- **桌面宿主：按 asar 归档头只读解析 `desktop-runtime.json`（新增 `lib/desktop-runtime.mjs`）**
- 普通 Node 进程读不到 `app.asar` 归档内部路径，之前只能报 `warning`；现在自己解析归档头，按条目读内容前 128 KiB。
- 位置同时支持 **归档根**（社区改造版，如 anywhere-labs 的 DSH NEXT）与 **`dsh/` 子目录**（官方 0.2.2-rc.5， `main.js` 里 `resources.dsh = join(app.getAppPath(), "dsh")`），以及 `app.asar.unpacked` / 已解包副本。
- `release` 同时支持**字符串**（旧格式）与**对象**（`version` / `hostProtocolVersion` / `nodeVersion` / `pnpmVersion`），对象里若带 `dshVersion`（社区改造版的「内置 dsh 版本」）一并读出并在报告里单列。
- 有界读取：归档头 ≤ 16 MiB、描述符内容 ≤ 128 KiB，绝不整读 4.7 MB 的 `files` 清单。
- 坏归档 / 找不到条目一律给中文原因（`warning` + `error`），不崩、不静默。
- **doctor 两段用同一份安装目录候选（issue #18 的直接症状）**
- `discoverDesktopInstalls()` 的结果之前只喂给 `collectDiagnostics()`，没喂给 `describeHost()`；现在两段共用 `defaultResourcesDirs() + discoverDesktopInstalls()` 的去重集合 → 「桌面宿主」段与「宿主描述」段版本一致。
- **内核版本以宿主自带运行时为第一证据**
- `release.dshVersion` 存在时直接作为 `kernel.version`（来源 `desktop-runtime.json`）；只有它缺失才回落原口径（profile 依赖树 / `@deepseek-ai/dsh-app-boot`），不再拿本机 web profile 的版本顶替桌面宿主。
- **安装目录优先于 profile 旧格式**
- 壳版本读取顺序：安装目录资源 → profile 内 `desktop-runtime.json`（旧字符串 / `appVersion` 仍兼容）；两者都有时以安装目录为准。

> 完整发布说明：[`docs/releases/1.1.7-desktop.1.md`](docs/releases/1.1.7-desktop.1.md)

## [1.1.7] - 2026-12-05

> 发布记录（2026-12-05 19:00 完成） - 通道：`latest`（web）；tag `v1.1.7` → CI OIDC 发布（release run `47511485365`，success），带 attestation（`GET /-/npm/v1/attestations/dsh-drydock@1.1.7` = 200，2 条：publish v0.1 + slsa provenance v1）。 - registry：`dsh-drydock@1.1.7`（dist-tags：`la…

### Added · 新增

- **更新前预演策略（用户可设，侧车持久化）**
- `逐个独立`：每个待更新插件各自一个隔离环境预演（只装它自己的目标版本）；逐包记录结果， **部分失败时只更新通过的包**，失败项列出原因、可重试。
- `组合（本批）`：本批待更新插件放进**同一个**隔离环境一起装、一起起（1.1.6 的组合预演行为，默认值）。
- `全环境（全部插件）`：把**整份 profile 依赖集**（含未更新插件，按已装精确版本）+ 本批目标版本一起装进一个隔离环境再启动一次；首次装整份依赖集预算放宽到 6 分钟。
- 新增 RPC：`getUpdateConfig()` / `setUpdateConfig({ rehearsal })`；非法值明确拒绝（不会静默改成默认值）。旧侧车/旧宿主读不到时回落 `combined` —— **绝不静默跳过预演**。
- 弹窗按模式显示：`逐个独立预演（N 个包）` / `组合预演（N 个包）` / `全环境预演（整份插件环境 + N 个更新）`，并给出对应标题、进度与部分通过态。
- **Shadow boot 全环境路径**：`options.fullDeps`（名字 → 版本）→ 一次 `dsh plugin add`（按 60 个/批分块）装完整份依赖集；结果 `spec=full-env:<N>`，安装步骤里写明隔离 store 与包数。刻意**不复制真实 profile 的 `cordis.patch.yml`**：那会把真实环境的服务端口/凭据配置（如浏览器桥 9777）搬进预演引擎，和正在跑的 3080 抢端口 —— 预演必须没有真实副作用。

### Changed · 变更

- **仓库首页二次修剪（GitHub 首页 = 短入口）**：`README.md` 180 → **112 行**、`README.en.md` 140 → **96 行**；安装命令之后新增**功能总览**（7 条能力 + 一行细节链接）。1.1.4 / 1.1.0 等旧版更新历史不再堆在首页 —— 完整版本历史在 `CHANGELOG.md` 与 `docs/releases/`（逐版发布说明）；能力细节、日常用法、边界与桌面版命令移入新增的 `docs/能力总览.md`（已登记 docs 索引）。`test-docs.mjs` 的行数上限同步收紧为 **120 / 120**。

### Fixed · 修复

- **自更新「预演当前版本」莫名切回会话（根因）**
- 现象：点「预演当前版本」→ 弹窗开始隔离预演 → 过几秒整个界面跳回当前会话，预演弹窗消失。
- 根因（实测链路）：预演只隔离了 `DSH_HOME`，但**没有隔离 pnpm store**。pnpm 的 store 是内容寻址的，同一版本在真实 profile 与隔离 profile 里会**硬链接到同一个 inode**；预演重新 link/unlink 这个 inode 时，真实 profile 里 `node_modules/dsh-drydock/lib/client.js` 的 **ctime 被改**（实测预演后 ctime 从 15:26 变为 17:47）。 DSH 客户端的 HMR 用 `mtimeMs + ctimeMs + size` 算 bundle rev（`dsh-client-modules` 的 `artifactRevision`）， ctime 一变就下发 `reload` 帧 → 拆掉 dsh-drydock 客户端 fiber 再重新 apply → 布局的 `retainMainPanels` 发现 `main/plugins` 短暂不存在 → `activePanelId = null` → **界面回到会话**。
- 修法：`lib/shadow-boot.mjs` 的所有预演安装（单包/组合/全环境、自更新与用户 mod 共用）都固定带 `--config.store-dir=<隔离 DSH_HOME>/pnpm-store`，隔离 profile 的硬链接改指向自己的新 inode；实测预演前后真实 profile 的 `lib/client.js` **mtime / ctime / size 完全一致**。
- 附带修掉一个假失败：模板 profile 的 `pnpm-workspace.yaml` 没有 `minimumReleaseAge: 0`（真实 profile 有），预演「刚发布的新版本」会被 pnpm 的 24h 冷静期拦住 —— 现在预演命令同样补 `--config.minimumReleaseAge=0`。
- 再加一层兜底：客户端在 fiber 被 HMR 拆除前记住「用户正停在插件管理页」，新代码 apply 后自动选回该面板（只在本插件刚被换掉、且用户没有自己切走时生效）。
- **管理器「检查更新」跳过预演（直更）**
- 现象：顶部「检查更新 (N)」按钮实际执行的是 `updateAll` —— 直接 pnpm 更新，没有预演。
- 修法：该按钮改为 **「预演并更新全部 (N)」**，点击先按用户设置的策略隔离预演，**预演通过才更新**； RPC 缺席（旧宿主）时明确提示「已跳过预演」，不再静默直更。批量工具条「预演并更新所选」同样遵循策略。
- 行内「内置」按钮保留为**明确的排障兜底**（提示文案改为「跳过预演，直接用内置下载器」），不再是默认路径。

> 完整发布说明：[`docs/releases/1.1.7.md`](docs/releases/1.1.7.md)

## [1.1.6] - 2026-12-05

> 发布记录（2026-12-05 15:21 完成） - 通道：`latest`（web）；tag `v1.1.6` → CI OIDC 发布，带 attestation（`GET /-/npm/v1/attestations/dsh-drydock@1.1.6` = 200，2 条）。 - registry：`dsh-drydock@1.1.6`（dist-tags：`latest=1.1.6`、`desktop=1.1.0-desktop.3`、`next=1.1.0-rc.2`）。 - GitHub Re…

### Added · 新增

- **用户 mod 隔离预演（item 1 + 新需求 8）**
- 自更新预演链路（1.1.5 的 `lib/shadow-boot.mjs`）推广到任意用户插件—— 在隔离 `DSH_HOME` + 临时端口（33090 起）把目标版本完整装一遍、起一遍，跑完即清理，**不碰正在运行的插件**。入口见 Fixed「更新动作改为预演并更新」：单包/批量都从同一个向导弹窗发起（打开即自动预演）。
- **组合预演**：勾选多个包（一次最多 20 个，超过在勾选入口就提示）后点「预演并更新所选」—— 同一隔离环境逐个装完再起一遍；`link:`/`workspace:` 本地依赖自动跳过（全跳过则明确报错）。 `shadow-boot` 新增 `specs` 数组路径（`normalizeSpecsOption`）。
- 状态轮询：客户端 1.5s 轮 `modShadowTestStatus`（上限 6 分钟），阶段步骤条（prepare→install→start→ready→stop→cleanup）在弹窗里实时推进。行内预演小字块、以及「预演结果按行缓存在会话内」的旧实现已删除，预演状态统一只在弹窗里看。
- key 约定：组合预演用 `"__combined__"`，单包用包名；logTag 分别为 `modShadowTestCombined` / `modShadowTest`。
- **360 式批量更新（新需求 7）**
- 可更新行出勾选框；工具栏「全选可更新/取消全选」；勾选后出批量工具条：**预演并更新所选 / 取消选择** （组合预演通过才真正更新，见 Fixed「更新动作改为预演并更新」）。
- `updateAll` 支持名单覆盖（批量条传勾选名单，不传 = 原全量行为）；跑批完成自动清空勾选。
- **更新进度可见反馈（item 2）**
- 新增 `lib/update-progress.mjs`：进程内进度状态机（`createUpdateProgress`，running/done/failed + 逐包 items）。
- 客户端跑批期间 1.5s 轮询 `updateProgress` 渲染进度块（总体 X/Y + 当前包 + 逐包状态，maxHeight 132 可滚动）； busy 结束后补拉一拍收尾快照。**结果由用户手动收起**（块右上角 ✕，参考手机后台通知），不再定时自动消失；收起状态记在 ref 里，后续轮询不会把它弹回来，下一次更新开始时自动重置。

### Changed · 变更

- RPC 面：新增 `updateProgress` / `modShadowTest(packageName | packageName[])` / `modShadowTestStatus(packageName)` 三条（`lib/remote.js`）；`modShadowTest` 参数 schema 为 `string | string[≤20]` union；客户端另用 `modShadowTestSupport()` 探测预演能力（旧宿主降级用）。
- RPC 面（市场重构）：`marketCatalog()` **删除**，改为 `marketSearch(query, {size?, from?})` —— 返回 `{query, source, items, hasMore, notice}`；条目字段收敛为 `{name, version, npm, repository, homepage, publisher, updatedAt, description, keywords, stars}`。新增纯模块 `lib/market-search.mjs`（归一化 / 打分 / 同义词，宿主侧跑，不占 client bundle）。
- 文案：新增 8 个文案键（中英成对）——`shadowUpdateCombinedCount`、`shadowUpdateStaleSpec`、 `shadowUpdateUpdateFailed`、`shadowUpdateUnavailable`、`shadowUpdateKeepInBackground`、 `shadowUpdateCloseWhileUpdating`、`batchShadowUpdateLimit`、`batchShadowStaleSelect`。
- bundle 预算：P-01 raw 360→380 KB、gzip 100→105 KB（1.1.6 全部 UI 特性的功能增长，最终实测 **376,585 B / gzip 100,688 B**（市场去掉目录面板后反而比上一轮小 3 KB），预算为 raw ≤ 380000 B / gzip ≤ 105000 B，两项都在线内；提额理由写在 `test-bundle.mjs` 注释里）。
- `lib/index.js` 静态依赖面不变（update-gate / update-progress 均动态 import，不进 host 白名单）。

### Fixed · 修复

- **弱网更新超时静默（item 4）**：client 端 `update` RPC 超时从 30s 放宽到 **300s**；仍超时的转「后台进行中」—— `watchProgressInBackground` 每 3s 轮进度（上限 10 分钟），done/failed 自动补报 + 刷新快照，不再要求用户手动刷新。 need-download 120s 没等到落盘同理：转 10 分钟后台监视（15s 轮 `checkDownloads`），装好自动提示。
- **更新不可回滚（item 5）**：`updateOne`/`update` 成功后按包写 `recordHistory`（`restore-version` 形态，记录更新前版本），历史面板对「更新插件」也能一键撤销（`pnpm add name@旧版`）。历史提示文案同步补上「更新」。
- **更新缺少版本范围等校验（item 6）**：新增 `lib/update-gate.mjs`（参考 dshmarket 校验口径）：缩略 packument 之外**全量拉取目标版本 manifest**，校验 `engines`、`peerDependencies` 范围（`classifyPeerRange` 九态分类）、显式/隐式上界、host 内核版本要求；**硬拦**降级 / below-min / 显式 above-max / requirements-unmet / peer 范围冲突，**软告警**隐式上界 / peer 缺失 / peer 范围未知；registry 不可达时 fail-open（不因校验器自身故障挡更新）。 `assessUpdateTargets` 把校验结果并进每包的 needsUpdate 判定。
- **「内置插件」慢入口（item 3）**：drydock tab 的 `settings.plugins.tab` slot order 从 60 提到 **5**—— 官方清单 tab（order 10）不再是设置首屏，点开「插件管理」即达主面板，架空弹窗嵌套的慢路径。
- **「市场详情」点不动（装机追加反馈 1）**：页签壳（嵌入 ProPage）下行内「市场详情」原来只改内嵌局部 `showMarket`，外层页签不动、看起来毫无反馈。现在行内按钮经 `onOpenMarket` 把关键词 seed 抛给外层——自动切到「插件市场」页签并预置搜索词；独立（非嵌入）场景保留原内嵌面板行为。 **切页不等待网络**：点击即刻换页，搜索由面板自己发起（不再先 `await` 任何目录拉取）。
- **市场改成「搜索即用」（用户反馈：ADP 那 50 条预加载可以直接去掉）**：不再预加载 awesome-dsh-plugin 精选目录（只覆盖子集、管理器自身都不在里头，还要一次拉全量）；市场页变成**搜索栏 + 结果**：输入即搜（300ms 防抖，回车/↻ 立刻搜），结果分页「加载更多」。搜索走新增的 `marketSearch(query, {size, from})` RPC：
- 数据源是 npm registry 搜索（`text=<q> keywords:dsh-plugin`，用户自带 `keywords:`/`scope:`/`author:` 限定词时原样用）；
- **完整包名再直查 packument 补一条**，保证「搜准确包名」必中（不被搜索排序挤出前 N）；
- registry 不可用/零命中 → 退回 GitHub `topic:dsh-plugin` 搜索并按关键词本地过滤，`notice` 如实说明降级原因；
- **相关度打分搬到宿主侧**（新增 `lib/market-search.mjs`，抄 dshmarket 的思路）：归一化三件套（NFKC + 小写 + 汉字↔拉丁边界插空格）、字段分层权重（名字 700 / 作者 400 / 描述 280 / 关键词 240 / 仓库 180）+ 档内微调（精确 300 > 短语 200 > 整词 166 > 散落 150）、同字段 AND、跨字段 AND 低档保底召回（120，dshmarket 没做）、手写同义词组（壁纸/wallpaper、通知/notify、语音/tts…，同义词权重恒低于任何字面命中）。放在宿主侧做，客户端只渲染排好序的结果（**bundle 因此还小了 3.2 KB**）。
- 空态/无结果不再撞死胡同：已装的包说明「已装在本机」；管理器自身不给「从 npm 直装」（那等于把管理器换回 registry 旧版）；其余情况仍给「从 npm 直装」兜底（合法 npm 名才显示）。旧 `marketCatalog` RPC 与其客户端缓存/分类/排序/精选目录 UI 一并删除（`test-bundle.mjs` 的契约断言同步改成 `marketSearch`）。
- **「更新」动作本身改为「预演并更新」（装机追加反馈 3，参考 360 管家交互）**：
- 行内「更新 + 预演」两个并排按钮合并为一个**「预演并更新」**（`data-shadow-update-one`）——点击打开与自更新弹窗同形的向导（`ShadowUpdateDialog`，复用自更新弹窗骨架）：打开即自动隔离预演（阶段步骤条 prepare→install→start→ready→stop→cleanup 实时推进），**预演通过才出现「立即更新」**；失败给原因 + 重试 + 隔离日志，绝不盲更。
- 行内**「内置」直更按钮仍在**（`updateOneInternal`）：它**绕过预演**，直接更新内置件——内置件要的是快，不走 6 阶段隔离验证；「预演并更新」只用于用户 mod。
- 批量工具条「一键更新所选 + 组合预演所选」两个并排按钮合并为一个**「预演并更新所选」**：先把所选包放进同一隔离环境组合预演（`__combined__`），通过后一键更新全部；行内独立「预演」按钮与行内预演小字状态条随之移除（UI 简化，预演状态统一在弹窗里看）。
- 旧宿主没有预演 RPC 时会先做能力探测（`modShadowTestSupport()`），**明确提示「已跳过预演直接更新」**后再退回直更（此前是静默跳过，甚至直接抛 `not a function`）。
- 复用既有链路：预演走 `modShadowTest`/`modShadowTestStatus`，更新走 `updateOne`/`updateAll` （进度块、后台监视、历史回滚全部原样生效）。
- **预演失败原因只能看到半个包名**：宿主 `lib/shadow-boot.mjs` 的失败摘要原来「只取第一行 + 截 200 字符」，弹窗里常常停在半个包名（如 `…@deepsee`），根本看不出原因。现在改为 `failureDetail`：保留前 **8 行 / 上限 1200 字符**，超出会显式标注「完整输出见预演日志」；客户端的原因块自带滚动（maxHeight 160 + overflowY auto），长输出也能看完。
- **组合预演会误用上一批的结果**：`__combined__` 组合预演是宿主内的全局单槽，上一批还在跑时新一批若直接复用，会拿到上一批的 pass 并「盲更」。现在宿主记录本场预演的目标组，不同批次的请求直接返回明确失败（「上一次预演仍在进行（目标：…），与本批不是同一组」）；客户端再核对返回的 spec 是否覆盖本批目标，不覆盖就判失败并提示重试。
- **更新提示到点自己消失、看不完**：进度块原来在跑批结束后 **8s 自动清空**，用户正读到失败原因就没了。现在改成手动收起（块右上角 ✕，`data-progress-dismiss`）：结果一直留在页面上，点 ✕ 才收掉；收起后轮询不会再让它在同一次更新里重现，新一次更新开始时重置（与手机后台通知的手动划掉一致）。
- **更新失败也显示「已更新」**：`updateAll` 漏了 `return`，`updateOne`/`updateAll` 也不返回结果，弹窗无从判断成败。现在两者都返回 `{ok,message}` 收据；更新失败会进错误态并显示原因（可重试），不再无论成败都说「已更新」。
- **组合预演没给上限提示**：组合预演一次最多 **20 个包**——超过时在勾选入口就警告，宿主侧也返回人能看懂的原因，不再撞参数校验报错。
- **更新后勾选集残留**：勾选集每次随快照与「当前可更新集」求交，更新完不会残留「已选 3 个却点不动」的死状态；目标为空时给提示并清空勾选。
- **更新中关不掉弹窗**：更新进行中关闭按钮不再禁用（按钮文案变「收进后台」），关掉弹窗后更新 / 下载监视继续在后台跑，不再把用户卡 150s 等它跑完。
- **组合预演标题文案**：改为文案键 `shadowUpdateCombinedCount`（`{n} 个包（组合预演）`），中英齐全。
- **版本范围不对要等到「立即更新」才发现**：预演只验证「装得上、起得来」，版本范围（目标清单的 `engines.dsh` / `peerDependencies`）属于静态可判项，却留到真正更新时才被门禁拒 —— 于是出现「预演说通过、点更新却失败」的割裂。现在 `modShadowTest` / `selfUpdateTest` 在开隔离环境**之前**先用与更新门禁**同一个** `assessUpdateTargets()` 裁决：不满足就秒级失败（阶段=准备，不安装），并逐条列出「哪个 peer、要求什么范围、当前是什么」（实测 2.5s 出结论、装都没装）。
- **官方包的独立版本线被误当内核系**：`isDshPeerName` 原先把整个 `@deepseek-ai/` scope 都按内核版本比对，于是 `@deepseek-ai/cordis@^4.0.1`（已装 4.1.0，完全满足）被判「内核 0.2.2-rc.5 不满足」，把**本可更新的包拦死**（真机：dsh-thinking-levels 4.10.0→4.13.6 隔离预演通过、更新却被拒）。现在只有 `dsh` / `@deepseek-ai/dsh` / `@deepseek-ai/dsh-*` 算内核系，其余 peer（含 `@deepseek-ai/cordis` 这类独立版本线的官方包）按**已装版本**裁决，与 `lib/compat.mjs` 宿主门禁口径一致；修复后同一更新真机走通（4.10.0 → 4.13.6 落盘生效）。

> 完整发布说明：[`docs/releases/1.1.6.md`](docs/releases/1.1.6.md)

## [1.1.5] - 2026-12-03

> 发布记录：2026-12-03 经 CI / OIDC Trusted Publishing 发布（release run 47129754975 = success）： npm `latest=1.1.5`、attestation 2 条（补上了 1.1.4 手工 webauth 缺失的 provenance）、 registry tarball sha256 `4647c3a9…` 与本地/GitHub Release 资产三方一致；3080 已装 registry 版并复测。 定位：官方内置页提速 +…

### Changed · 变更

- **官方内置清单：宿主缓存 + 启动预热（A6 落地）**
- 新增 `lib/official-cache.mjs`：单飞 + stale-while-revalidate（TTL 60s）+ 写操作后精确失效；不写盘、不发网络。
- 宿主 `ctx.inject(["pluginManager"])` 直接调引擎服务的 `listBundles()` / `listVersionExemptions()`，并用 `officialBundles` / `officialBundlesRefresh` / `officialSetBundleEnabled` / `officialSetVersionExemption` 四条快 RPC 代理给 UI；写成功后宿主缓存立即失效。
- 启动后 `preheatDelayMs + 2s` 后台预热一次官方清单（`unref`，失败只记日志）——「首次打开」也命中缓存。
- 客户端「官方内置」页优先走宿主缓存，**拿不到就回落到引擎 official remote**（旧宿主行为不变）；新增「宿主缓存 · 更新于 HH:MM:SS」提示与手动「刷新」按钮；刷新失败时显示上次成功的数据 + 原因。
- 实测：缓存命中读 **0.16ms（中位）/ 0.44ms（P95）**（`lib/official-cache.mjs` 微基准，120 条假清单），对比引擎 `listBundles()` 的 **~650ms/次**。UI 侧渲染耗时不变（1.1.4 的 A4 继续生效）。
- 边界：引擎的宿主服务**不能禁用**（`tool-plugin-manager` 与设置页库存都依赖它）；本版只是让 UI 不再走它的慢读路径。
- **自更新：隔离预演弹窗（通过才给安装按钮）**
- 新增 `lib/shadow-boot.mjs`：在隔离 `DSH_HOME`（**系统临时目录**，不落用户 `~/.dsh`）+ 临时端口（33090 起自动挑空闲；**3080/3081/33080 一律拒绝**）建模板 profile → 装目标版本 → 起引擎 → 等就绪 → 停引擎（进程树）→ 清理；失败保留 `reason` + 脱敏日志尾部。
- 新增 `drydock-update --test [--spec <名@版本|tgz>] [--timeout 秒] [--keep] [--json]`（CLI 与 UI 共用同一实现）。
- **客户端改为弹窗**（`SelfUpdateDialog`）：「管理器自身」卡片点「预演并更新…」打开弹窗，展示 6 个阶段（准备/安装/启动/就绪/停止/清理）的实时状态、耗时；**预演通过才出现「安装并重启」** （内部走 prepare → decide('now') 既有链路），失败只给原因 + 可展开日志 + 重试，**不出现安装按钮**；桌面形态（`canApply=false`）不给安装按钮并说明原因。旧版「卡片里加一行结果」的呈现已删除。
- 目标版本：有「待安装更新」就测待装版本，否则测当前版本；单飞，不挡既有升级链路。
- 真实冒烟（本机隔离环境）：CLI 对本地 1.1.5 tgz **20.2s 通过**（隔离目录 `%TEMP%\dsh-drydock-shadow`，跑完清理）；隔离引擎 UI 实测预演通过 ~12s。失败/通过/桌面三态由 `test-render.mjs` 覆盖。
- 排障/演示钩子（默认关）：`DSH_DRYDOCK_SELFTEST_SPEC` 覆盖预演目标；`DSH_DRYDOCK_DEMO_PENDING=1` 合成待更新（仅演示用）。
- **兼容门禁：续期 + 到期预警**
- `compat/reviewed-hosts.json` 在本版重跑隔离验证后续期（`reviewedAt` / `expiresAt` 按 30 天窗口）。
- `lib/compat.mjs` 新增 `REVIEW_WARNING_DAYS=14` 与只读体检 `reviewExpiry(rule, now)`（ok/warning/expired/unknown）； `drydock-doctor` 的「兼容门禁」段提前 14 天打印 `⚠ … 将在 N 天后到期`，**不改变门禁判定**（未过期仍放行）。
- 新增 `tools/dev/renew-reviewed-hosts.mjs`（dry-run 默认，`--write` 才写盘并自动备份旧表；`--write` 必须带 `--notes`）。
- **GitHub / npm 门禁现代化**
- `.github/dependabot.yml`：npm（weekly，runtime/dev 分组，只收 minor/patch，大版本留给人工评审）+ github-actions。
- `test.yml`：Windows 增加 **Node 24** 全量腿（与 engines/release 对齐）；三条腿都跑 `workflow-check`；门禁腿补 `gen-schema --check` / `test-channels` / `test-docs` / `gate-check`。
- `release.yml`：发布后**强制校验 attestation**（`dist.attestations` 必须存在、`/-/npm/v1/attestations/<pkg>@<ver>` ≥1 条，缺失直接失败并打印 packument 片段）+ dist-tag / integrity 硬断言 + `concurrency` 防重复发布。（此前 1.1.4 因 npm 未配 Trusted Publisher 退回手工 webauth，**无 attestation**——本版把这条缺口变成 CI 硬门禁。）
- 新增 `tools/dev/gate-check.mjs`（本地一键门禁：compat-scan / channels / gen-schema / check-vendor / test-docs / npm-pack 内容清单， `--json`、`--only`，退出码 0/1/2）与 `tools/dev/workflow-check.mjs`（工作流结构自检，负控已验证会红）。
- **停机预算基线（只测不承诺）**
- 新增 `tools/dev/bench-downtime.mjs`：隔离环境「停 → 起 → 就绪」循环，输出每轮 `stopMs/startMs/downMs` 与中位/极值。
- 本机实测（n=3，Windows 10 / Node 24 / 隔离引擎）：**停机中位 11.7s**、最小 9.5s、最大 11.7s；其中停止本身 98–197ms，预算几乎全在「重新拉起 + 就绪」。n=3 不给百分位，**不作为 SLA 承诺**。
- 方法与局限见 `docs/bench/停机预算基线-2026-12-03.md`。

### Fixed · 修复

- **Linux 上 `verifyProfile` 必崩**（`lib/preflight.mjs`）：解析全局 npm 根时写了 `join(process.env.LOCALAPPDATA || process.env.APPDATA, "npm", "node_modules")`，Linux 上两个变量都不存在 → `join(undefined, …)` 抛 `ERR_INVALID_ARG_TYPE`，`.filter(Boolean)` 来不及生效，整条 `verifyProfile → resolveBundleExportsPatch` 崩掉（ubuntu CI 腿因此一直红）。改用 `lib/platform.js` 里候选表已被 test-bundle 钉死的 `npmGlobalRootsFor()`（Windows 的 `LOCALAPPDATA` 变体只在该平台追加），并新增 `test/test-preflight-roots.mjs`（真删 `APPDATA`/`LOCALAPPDATA` 复现 Linux 形状，11 断言）。
- **CI 假门禁**：Node 20 腿第一步 `node build.mjs` 就会被 `engines >=22.12` 拒绝构建，等于"每次都红、红了没人看"。`test.yml` 改为 **Windows 22/24（门禁）+ ubuntu 22/24（实验）**，并在文件头写清删除理由；`workflow-check` 增加对矩阵简写 `node: [22, 24]` 的识别，并新增 `test/test-workflow-check.mjs`（6 用例，含"缺 node 24 / write-all / 空 run 必须红"的负控）。
- **自启清理在非 Windows 上过早返回**（`bin/open-boot.mjs`）：`removeProfileRunValues` 只看 `process.platform` 就返回 `skipped`，把"假注册表 + 注入依赖"的可证伪测试路径也挡掉了（ubuntu 腿 t31 拿不到 `kept/backup` 而崩）。现在**无注入时保持原行为**（非 Windows 跳过），注入了 `listValues/deleteValue/exportKey` 就继续走纯逻辑路径——生产行为不变，测试可跨平台验证。
- **预演 0 秒失败（装机实测）**：宿主把 `<DSH_HOME>/.drydock/shadow` 当作隔离目录传给预演模块，那在用户真实 `~/.dsh` 里，被模块守卫正确拒绝（"dshHome 不能是 / 位于用户真实 ~/.dsh"）。改为不传、用 `lib/shadow-boot.mjs` 的默认值（`<系统临时目录>/dsh-drydock-shadow`）；CLI 帮助同步。回归：`test-shadow-boot.mjs` 新增"默认值不在 `~/.dsh` / host 不再拼路径 / 帮助无旧路径"三条。
- **预演「当前版本」报错看不懂（装机实测）**：没待更新时预演会去 registry 装「当前版本」，若该版本尚未发布，pnpm 只抛 `ERR_PNPM_FETCH_404 / No matching version`。现在两处都补了人话：预演失败原因里追加「**registry 上还没有这个版本：若尚未发布这是预期失败，发布后重试**」；弹窗在没有待更新时也常驻一句同样的预期说明。
- **设置页里嵌了一个"超 mini 管理器"**：官方「设置 → 内置插件」是弹窗里的窄面板，原先我们把带 6 个页签的完整管理器塞进它的 tab，形成多层嵌套。改为 `SettingsEntryPanel`：只给定位说明 + 「在侧边栏打开」（复用 `layout.selectPanel('plugins')`），完整页面只留侧边栏一个入口；jsdom 用例覆盖"跳转/禁用两态 + 不得再渲染整页"。

> 完整发布说明：[`docs/releases/1.1.5.md`](docs/releases/1.1.5.md)

## [1.1.4] - 2026-12-02

> 定位：安全修复 + 性能收口版。 修复 Dependabot #1 / GHSA-mrhx-c7xc-m3w5 / CVE-2023-54404：`zod < 4.6.6` 的 `$ZodArray` 在数组 schema 校验失败时为每个元素累积一条 issue，没有上限也不提前终止 —— 攻击者提交一个超大数组即可让校验进程内存暴涨直至 OOM。 本版把 zod 升到 `^4.6.6`（实测 4.6.6），并对所有对外入参数组再加一层业务上界（第二道闸）。 同批落地 3080 插件页性能收口（A1 自更新…

### Changed · 变更

- **A1** — 自更新状态改**进程内**读取：`readSelfUpdateStatus()` 与 CLI `--status` 同源（`lib/self-update.mjs`），host 不再 spawn；写盘/网络/worker 仍只在 CLI — 单次 **134–174ms → 0.1–0.2ms**（`test-perf.mjs` 断言 200 次中位 < 10ms，并断言 host 不调用 CLI）
- **A3** — 引擎启动后延迟 `preheatDelayMs`（默认 3s）后台预热一次 `snapshot()`（`timer.unref()`，失败只记日志） — 首次打开插件页不再吃 ~271ms 冷路径；`test-perf.mjs` 断言预热恰好 1 次、`preheat:false` 时 0 次
- **A4** — 客户端列表**分区渐进渲染**：每区首屏 80 行，`IntersectionObserver`（可用时）滚动自动续 80 行，无 IO 环境给「显示更多（剩余 N）」按钮；筛选变化重置窗口 — jsdom：220 行同区首屏从 220 行降到 80 行；344 行全展开 DOM 从 7,355 节点降到约 1,700（`test-render.mjs` 新增 5 条断言）
- **A5** — 页面挂载只发一次 `list()`，不再单独 `getSources()`（来源随快照下发） — `test-render.mjs` 断言挂载后 `list=1`、`getSources=0`
- 「全部插件」→「管理器自身」卡片 — 253 / 305 / 257ms — **60–68ms**（A1 生效）
- 「全部展开」→ ≥90 行 — 191–199ms / 216 行 — **126ms / 95 li（93 行）**（A4 生效）
- **「官方内置」→ 内容出现** — 685 / 787 / 680ms — **715 / 720 / 740ms（中位 720ms，基本没变）**
- 全新页面首次打开管理器→官方内容 — — — **1128ms**

### Security · 安全

- **依赖**：`zod` `^4.4.3` → **`^4.6.6`**（唯一运行时受影响依赖；`package-lock.json` 已同步，Dependabot 告警可在推送到默认分支后自动关闭）。
- **攻击面定位**（本仓库内真实可达的位置）：
- `lib/remote.js` 的 Typert RPC 描述符 —— `update(packageNames)`、`quarantine(entryIds)`、 `uninstallPackages(packageNames)`、`uninstallPreview(packageNames)`、`updateBrowser(packageNames)` 五个方法的入参都是**无长度约束**的 `z.array(z.string())`；`setSources(sources)` 同理。这些是浏览器 → 引擎的入参，校验在宿主进程里执行，超大数组会先在 zod 层累积 issue。
- `lib/evidence-schema.mjs` —— `evidence.checks` / `matrix.entries` 也是无上界数组（证据文件可能来自外部/CI）。
- **第二道闸（即使将来再出现同类线性/累积缺陷也不至于无界）**：
- 五个批处理入参 → `z.array(...).max(500)`；`setSources` → `.max(50)`。
- 证据 `checks` → `.max(100)`；矩阵 `entries` → `.max(10000)`；`schema/*.json` 已重新生成（带 `maxItems`）。
- **回归断言**：
- `test-bundle.mjs`：5 个批处理入参「接受 500 项 / 拒绝 10001 项」；
- `test-evidence.mjs`：`checks` 超过 100 项被拒绝。

> 完整发布说明：[`docs/releases/1.1.4.md`](docs/releases/1.1.4.md)

## [1.1.3] - 2026-11-30

> 定位：自更新链路收口版 + 撤回 1.1.1 / 1.1.2。 1.1.1 与 1.1.2 在真实机器上暴露了三个自更新缺陷（下载判定假失败、装完重启必抛错、暂存文件放在系统临时目录）， 且 1.1.2 的「重启抛错」会让用户在升级后卡在「新版本已装、引擎停着」。 1.1.3 把这条链一次修完并用隔离引擎真跑两轮验证（真实 registry 下载 → 停引擎 → 装 → 起 → 健康检查）， 两个有问题的中间版本已从 npm 撤下（详见 CHANGELOG / npm deprecate 说明）。 1.1.1…

### Changed · 变更

- 两个版本在 npm 上已挂 **deprecate**，提示「自更新链路有缺陷，请用 1.1.3+」；随后按需 unpublish（不保留可安装入口）。
- 它们的 GitHub Release 与 tag 保留，作为审计痕迹；**安装请用 1.1.3 或更早的 1.1.0**。
- 若你曾被装到 1.1.1/1.1.2：直接 `dsh plugin --profile web add dsh-drydock@1.1.3` 覆盖即可（profile 结构未变）。

### Fixed · 修复

- 1 — 下载成功判定词表不一致（1.1.0 / 1.1.1） — `--fetch` 打印「下载/校验失败：已通过 HTTP 直链下载（已通过 sha512 摘要校验）」，`self-update.json` 永远落不了 pending — `stageCandidate()` 按下载器真实词表判定（`downloaded` / 兼容 `ok`、`success`）
- 2 — 重启引擎参数形状错误（1.1.0 ~ 1.1.2） — worker 装完跳出 `The "path" argument must be of type string. Received undefined` → 新版本已装、**引擎停着**、状态 failed — 新增 `engineDeps()` 适配层：`startEngine` 收 `{profileDir, port}`、`stopEngine` 保持位置入参；CLI 统一走它
- 3 — 重启抛错不回滚（1.1.0 ~ 1.1.2） — 违背「失败自动回滚」承诺 — 重启抛错同样回滚，并**回滚后尝试把引擎重新拉起来**（失败只记录，不抛）
- 4 — 暂存文件放在系统临时目录 — 「稍后 → 明天再点现在」时 `%TEMP%` 可能已被清理 → 安装 ENOENT — 校验后立刻落到 `<DSH_HOME>/.drydock/self-update/`（跨卷 rename 失败则复制 + 删源）
- 5 — `running` 被误判「陈旧」 — 装完、重启尚未完成的窗口里，`--status` 直接报 applied，UI 提前显示「已是最新」 — `isStaleState()` 对**刚起步的 running**（10 分钟内）不再判陈旧；久拖不动的 running 仍按陈旧处理
- 6 — 管理台陈旧态误报 — 目标 ≤ 已装（stale / applied）仍被投影成 pending → 又显示「x → x」与「现在/稍后」按钮 — host RPC 投影：stale / applied → `pending: null`
- 7 — `--rollback` 写死形态 — 桌面形态下 `canSelfApply` 判定走错分支 — 用实测/画像得到的 `form`
- 8 — worker 端口取默认值 — 非默认端口（open-boot 指定端口）下会探/起错端口 — 优先取 `.rescue-daemon.pid` 里记录的真实端口

> 完整发布说明：[`docs/releases/1.1.3.md`](docs/releases/1.1.3.md)

## [1.1.2] - 2026-11-30

> ⛔ 本版已撤回（npm deprecate + unpublish）：它修好了 `--fetch` 假失败，但装完重启必抛错 （worker 把目录按位置传给只收选项对象的 `startEngine`）→ 升级后引擎会停着；暂存文件也仍在系统临时目录。 请改用 1.1.3（含全部修复与隔离引擎端到端验证）。保留本文件作为审计痕迹。 定位：自更新链路的热修。1.1.0 与 1.1.1 里，`dsh-drydock-update --fetch` 会假失败： `lib/downloader.js` 成功时返回 `…

### Fixed · 修复

- `lib/self-update.mjs` 的 `stageCandidate()`：按下载器的**真实**状态词表判定成功（`downloaded`），并保留 `ok` / `success` 旧词兼容（注入式 download 可能仍返回旧形态）。失败路径不变：`blocked` / `failed` 仍返回机器可读 code（如 `download-blocked`）；「成功但无文件路径」仍明确报 `download-no-file`。
- 真机影响：`dsh-drydock-update --fetch` 从「下载完就报失败、`self-update.json` 不落 pending」变为「下载 → 校验 → 暂存 → 写 pending → 提示现在/稍后」，管理台「管理器自身」卡片得以走到「现在升级」。

> 完整发布说明：[`docs/releases/1.1.2.md`](docs/releases/1.1.2.md)

## [1.1.1] - 2026-11-30

> ⛔ 本版已撤回（npm deprecate + unpublish）：`--fetch` 假失败、装完重启必抛错（引擎会停着）、 暂存文件在系统临时目录。请改用 1.1.3。保留本文件作为审计痕迹。 定位：运维内核（operations core）。把「我在什么宿主上」「这个宿主复核过没有」「升级后哪些本地补丁需要重放」「这次实测有什么证据」做成可读 + 可机读 + 有有效期的事实，并把这些判定接进真实的安装/更新路径。 边界：只做运维层（事务、回滚、依赖、兼容预检、诊断、证据）。不做发现/搜索/推荐/榜单，…

### Added · 新增

- 新增 `lib/host-descriptor.mjs`：一份可审计的「当前宿主」查询视图（`form` / `product` / `vendor` / `kernel` / `shell` / `profile` / `readOnly` / `evidence` / `warnings`）。
- **两个同名产品消歧**：`form=desktop` 只指 **DeepSeek 官方 Electron 桌面版**（`profiles/desktop` + `desktop-runtime.json` + `lock`）；**「DSH Desktop」（anywhere-labs）是社区客户端**，drydock 只做**只读识别**（`form=unknown`、`readOnly=true`、`community-client-readonly`），不接管、不写其 profile、不启停其进程。
- 判定优先级固定：`DSH_DRYDOCK_HOST` 覆盖 → 官方桌面 → 社区客户端（只读）→ web → unknown；**绝不回落 desktop**；命中与未命中的信号全部进 `evidence`。
- 内核版本口径与宿主 `getDshRuntimeVersion()` **同源**：app 侧产物读不到时，从 profile 依赖树解析 `@deepseek-ai/dsh-app-boot`（假包不采信、不拿 npm 全局 dsh 冒充）。
- `dsh-drydock-doctor` 新增「宿主描述」只读段（`--json` 字段固定）。文档：[docs/宿主描述与桌面消歧.md](../宿主描述与桌面消歧.md)。
- 新增 `compat/reviewed-hosts.json` + `lib/compat.mjs`：**双维度**复核表（DSH 内核 × 桌面壳），**30 天过期即失效**；未验证/已过期宿主的语义是 `pass / warn / refuse` 三态。
- 语义：`install` / `update` 未验证 → **拒绝**；`repair` / `fix` → 只警告；`engines.dsh` / DSH `peerDependencies` 不满足 → **一律拒绝**（复刻宿主 `evaluatePluginCompatibility` 的 `includePrerelease` 口径，本机与 `semver@7.8.6` 对拍 21,714 组差异 0）。
- 接线在**真实 pnpm 之前**：批量更新、单包 registry 更新、GitHub 归档更新、下载目录安装、市场安装五条路径。目标包元数据取不到时**只警告不拦截**；门禁模块不可用时**放行并记日志**（不把工具自身故障变成拦路虎）。
- 强制放行：`DSH_DRYDOCK_FORCE_HOST=1`（或 `--force`），每次强制都追加审计 `<DSH_HOME>/.drydock/compat-audit.jsonl`。
- 复核表**诚实维护**：1.1.1 只登记本机实测过的 `web` 宿主（DSH 0.2.2-rc.5）；**桌面轨道暂无规则** → 桌面形态的安装/更新会被拒绝，需真机实测后补条目（或显式强制）。文档：[docs/兼容门禁-reviewed-hosts.md](../兼容门禁-reviewed-hosts.md)。
- 新增 `lib/patch-inventory.mjs` + `bin/drydock-upgrade.mjs`：清点 `cordis.patch.yml` 的归属行（drydock / 旧标记 / 第三方 / 未识别）、锚点命中次数、`.rescue-bak-*` 历史备份，并给出升级后的**失效清单 + 重放建议**（含可粘贴的 YAML 片段）。
- **只提示、不自动写**：CLI 源码对 profile 零写调用（测试用源码扫描 + 两次运行字节不变双断言）；`--json` 给出稳定 `digest`，同一输入两次摘要相同。
- 退出码：`0` 全部完好 / `1` 有失效或需人工 / `2` 用法或环境不可读。文档：[docs/补丁清点与升级.md](../补丁清点与升级.md)。
- 新增 `schema/{evidence,matrix,badge}-v1.json`（JSON Schema draft 2020-12，**由 zod 生成**：`tools/dev/gen-schema.mjs --write/--check`，逐字节幂等）+ `schema/README.md`。
- 新增三个 CLI：`dsh-drydock-verify`（浅档 5 项检查：spec 解析 / 包名一致 / 可加载声明 / 宿主要求 / 可复现记录）、`dsh-drydock-matrix`（汇总未过期证据 → 仓库根 `matrix.json`）、`dsh-drydock-badge`（最小徽章字段）。
- **失败也产证据**（不静默）；`--deep` 只把 T5 的两项登记为 `skipped:true`（不假装跑过）；证据默认 **30 天过期**，「过期即失效、不构成永久背书」。
- `dsh-drydock-verify` 的 `host-requirements` **委托** `lib/compat.mjs`（不写第二套 semver）；`spec` 只支持本地 tgz，registry 安装实测属 T5，会明确 `spec-unavailable`。
- 样例证据：`evidence/dsh-drydock@1.1.0-rc.2.json`（pass）+ `evidence/samples/`（故意 fail，证明失败不静默）。

### Changed · 变更

- `package.json`：`files` 增加 `compat` 与 `schema`（否则装到用户机上没有复核表 → 全线拒绝，这是本版唯一的「发布即炸」项，已收口）；新增 4 个 bin（`-upgrade` / `-verify` / `-matrix` / `-badge`）；`scripts.test` 按序挂上 5 个新测试。
- `dsh-drydock-doctor` 新增「兼容门禁」「补丁清点」两段只读报告，并把路径打码口径扩展到新增段（报告仍不落盘、不写 profile）。
- `test-isolation.mjs` 把 `host-descriptor.mjs` 列入 host 入口**禁止静态 import**名单（它是桌面专用只读视图，会拉 envprobe）。

### Fixed · 修复

- `dsh plugin --profile` 现在收到 profile **名**而不是绝对路径（`lib/self-update.mjs` 的 `profileNameOf`；真机安装与回滚不再因 `invalid profile name "C:\\...\\profiles\\web"` 恒失败）。
- 陈旧 `self-update.json`（目标版本 ≤ 已装版本）一律按「无待处理更新」处理（`isStaleState`），管理台不再永远提示一个已经装好的版本。

> 完整发布说明：[`docs/releases/1.1.1.md`](docs/releases/1.1.1.md)

## [1.1.0] - 2026-11-28

> 发布日期：待发布（本地测试 → 3080 真机验收 → 发布，顺序见 `docs/RELEASING.md`） 通道：latest（`npm dist-tag latest`）；`desktop` 通道继续保留 `1.1.0-desktop.3`，不会因本版被顶掉。 相对 `1.0.4` 的增量 = 1.1.0-desktop.3 的全部内容（桌面版支持 / 首启剥离 / 自更新 / 3080–3081 列表一致性 / 启动配置差异感知） ＋ 2026-11-28 的引擎掉线调查与"外灾"看门狗（本版新增）。

### Added · 新增

- **自动拉起引擎** — 每轮巡检（默认 60 s）查 `engineHealth(3080)`；**连续 2 次**不健康才动手（单次抖动/引擎启动窗口不误判），用与「重启引擎」同一条 `startEngineWithQuarantine` 直达启动（不弹窗、不走 `dsh-boot`）
- **不跟用户对着干** — `<profile>/.drydock/engine-intent.json` 记录意图：用户点「停止引擎」→ `stop`，看门狗闭嘴；「重启」→ 让路 2 分钟；启动成功 → `start`
- **退避与上限** — 最小间隔 60 s、失败退避 30 s→60 s→120 s→300 s、每 1 小时最多 6 次；拉不起来就停手并留证据（不无限重启打爆现场）
- **启动器卡死自愈** — 3081 端口被**本工具自己的 pid**（pid 文件对得上 + 映像是 node）占着但握手失败 → 等 15 s 再确认，仍不通就回收重拉；真正的"外人"保持"只报告、不动手"
- **PID 陈旧自愈** — 引擎被"不写 PID 文件"的路径替换过时，心跳对端口主人做身份核对后**刷新 PID 文件**（不杀进程）；`stopEngine` 增加**收养分支**（node + `dsh … web` 命令行 + 持有本端口 三重校验），修掉 2026-11-25 记录的"重启引擎 PID 陈旧死锁"
- **顺带修掉的既有 bug** — `readLivePid()` 原本用 `readPidInfo()` 读**引擎的 `.rescue-daemon.pid`**，把引擎 pid 当成启动器 pid（会让"卡死启动器回收"判断错对象、甚至误杀引擎）；现改为读 `.open-boot.pid` 并校验 `app` 标记
- **可观测** — `/api/status` 新增 `watchdog`（意图 / 掉线起点 / 自动拉起次数 / 最近一次 / 下次重试 / 最近判定）与 `engineIntent`；3081 `/plugins` 每 30 s 自刷新引擎状态，自动拉起后已打开的页面会自己变绿

### Changed · 变更

- **不是 dsh 的空闲自杀。** 在 dsh `0.2.2-rc.5` 的全部 `@deepseek-ai/*` 包里搜 `autoExit / idleShutdown / exitWhenIdle / noClient / 空闲退出`：**0 命中**；`exitOnStdinEnd` 只用于 acp-app / sdk-app 两类 stdio 应用，`dsh-web-app` 不挂；引擎连续运行 11 小时以上（supervisor 心跳可证）也不会自己退出。
- **不是 Windows 休眠。** `powercfg /a` 显示本机只有 S0 低电量待机（Modern Standby），S3/休眠不可用；活动电源方案的**交流电空闲睡眠 = 0（永不）**；11-27 12:26 ~ 11-28 00:40 与 11-28 10:23 至今，系统事件日志里**没有任何** `Kernel-Power 42/506/507`（睡眠 / 连接待机进出）记录。
- **真实故障是两类（见 `open-boot-supervisor.log`）**：
- **引擎单独掉线**：11-27 16:32–18:32 心跳连续报 `引擎 3080 未就绪`，3081 一直是好的 —— 但**没有任何东西去拉起引擎**；
- **引擎掉线 + 启动器自己卡死**：11-28 11:13–13:06，3081 端口仍被本工具自己的 pid 14820 占着，但 HTTP 身份握手失败；守护把它判成 "foreign" 后**永远不再动它**。用户 13:06 回来手动点「重启引擎」， 13:07:50 由 open-boot 直达拉起（`<profile>/.rescue-daemon.pid` 的 `startedAt` / `launcherPid` 可证）。
- **为什么"启动"不行、"重启"才行**：`/api/boot` 的可见窗口路径（`dsh-boot` 窗口）45 s 内没等到健康就直接报失败，**不回退**到「重启引擎」用的直达启动；两条路径能力不对等。
- 首启环境探测 + 非本环境模块自动剥离（`lib/envprobe.mjs` / `lib/host-profile.mjs`）；
- 能力门控（`lib/capabilities.mjs`，中文理由，UI 按表渲染）；
- 离线只读诊断（`dsh-drydock-doctor`，`--json` / `--include-logs` / `--out`）；
- 官方目录三分区（`lib/bundles-official.mjs`，读官方 `PROTECTED_PLUGINS` / `HIDDEN_BUNDLES`）；
- 官方恢复后自愈（`dsh-drydock-boot --heal-recovery`，默认 dry-run，真写要双确认）；
- 官方通道重建救援 profile（`--rescue-profile`，桌面形态拒绝执行）；
- 自更新（`bin/drydock-update.mjs`，npm SRI 校验 → 暂存 → 现在/稍后 → detached worker，失败回滚）；
- 3080/3081 mod 列表一致性（两页共用 `classifyBundle` / `classifyProfileBundles`）；
- 启动配置差异感知（`lib/boot-snapshot.mjs`，只告警不拦启动）。

### Fixed · 修复

- **codeload 固定 commit SHA**（审查 S4） — GitHub 源码归档兜底不再用可移动的 `refs/tags/v<ver>`：先经 GitHub API 把 tag 解析成 commit SHA 再取 `/tar.gz/<sha>`（annotated tag 会解引用）；API 不可用时才回退 tag 并在 note 里明说。缓存 10 分钟，只缓存成功结果
- **源级 semaphore**（审查 P2） — 每个源按 type+URL 限并发：GitHub 源 **2**、其它源 **8**；165 包 × 每包并行打所有源不再把未认证 GitHub API（60 次/小时）打爆
- **批量 pnpm 合并**（审查 P2） — 同一 registry 源的多个待更新包合并成**一次** `pnpm add a@v1 b@v2 …`；失败自动按包拆分重试，逐包结果与失败原因不丢
- **engines 收紧**（审查 P1） — `engines.node` 提到 `>=22.12.0`；`build.mjs`（`npm test` / `prepack` / CI 都会跑）加版本门禁，低于声明下限直接拒绝构建/打包
- **发布链收敛**（审查 S5） — 正式版本只走 CI OIDC + `--provenance`；`publish-webauth.mjs` 要求 `DRYDOCK_ALLOW_UNATTESTED=1` 才运行；`publish-npm.mjs --apply` 发布后核验 npm attestation，缺失即失败（应急放行需同上环境变量）。见 `docs/RELEASING.md` §11.6

> 完整发布说明：[`docs/releases/1.1.0.md`](docs/releases/1.1.0.md)

## [1.0.4] - 2026-11-27

> 一句话：把"雷霆大 README"拆成第一屏就能看懂（特色 + 安装 + 升级自查）的入口页，细节移进 `docs/`；同时给 0.9.1 之前的旧包旧版加强弃用提示，并把 1.0.3 攻击测试发现的两处安全残留收口。

### Changed · 变更

- 第一屏 hero — 名称 + 「当引擎起不来的时候，它还在」+ 2 句价值 + badges
- 四个主打特色 — ① 独立救援工具链（3081/3082）② 事务化卸载/回滚/一键撤销 ③ 更新源信任模型 + 下载 provenance ④ 3081 兜底页 + 跨平台中文 UI
- 安装（30 秒） — `dsh plugin --profile web add dsh-drydock@1.0.4`（+ npx 备用、重启生效、24h 冷静期显式版本）
- 升级自查 — 0.9.1 之前旧版已淘汰 → 一条升级命令
- 入口速查 — 3080 插件管理 / 3081 `/plugins` / 3081 `/` / 3081 `/rescue` / 救援球
- 文档索引 — INSTALL / USAGE / SECURITY / RESCUE / COMPATIBILITY / FAQ / ARCHITECTURE / LAUNCHER / RELEASING / CHANGELOG / releases
- `docs/INSTALL.md` — 安装 / 更新 / 卸载 / 回退 / 离线 tgz / 24h 冷静期 / 自启 / 端口 / 重启生效
- `docs/USAGE.md` — 载体、管理台三分区与页签、事务化卸载、操作历史、场景方案、更新与下载、市场、兜底页
- `docs/SECURITY.md` — 权限与数据范围、更新源信任模型（1.0.3 口径）、下载 provenance、3081 防护、引擎救援路由准入、已知限制/威胁模型
- `docs/RESCUE.md` — 独立救援工具链、救援流程速查、3081 API 参考、工作原理、3082 说明
- `docs/COMPATIBILITY.md` — 环境要求、引擎兼容矩阵、Node 版本、平台
- `docs/FAQ.md` — 常见问题与排错
- `docs/README.md` — 文档索引（已更新）
- **README 变短**：根 README 只保留定位/特色/安装/升级/入口/文档索引；细节看 `docs/`。
- **0.9.1 之前版本在 npm 上显示更强弃用提示**，安装旧版会看到明确升级指引。
- **3082**：非回环 Host 访问返回 421（此前 200）；页面/API 响应新增安全头。
- **引擎内 `/rescue` 与 `/plugins-launcher`**：响应新增安全头；准入语义不变（应用内进入 200，地址栏直开 403，3081 救援页不受影响）。

> 完整发布说明：[`docs/releases/1.0.4.md`](docs/releases/1.0.4.md)

## [1.0.3] - 2026-11-27

> 一句话：把"谁有资格裁决版本"从源类型改成显式权威层——自定义源默认只作降级兜底、`http://` 默认标"明文 · 仅兜底"、`next` 只给 `@deepseek-ai/*`；顺手补掉下载目录 provenance 缺口、下载器两处收紧、救援页 XSS，以及 3081 启动器的一批加固与性能问题。

### Changed · 变更

- **README / README.en 同步 1.0.3 口径**：删掉过时表述（"正式发布版 1.0.0"、"npm 包名将在下个版本迁移"、"回退用 `dsh-plugin-manager-pro@0.8.2`"、插件超市 dshfind、"公平取最高版本"），补上：默认更新源三源、registry 版本权威、自定义源默认只兜底、`http://` 默认"明文 · 仅兜底"（升权威需 `authoritative`，明文还需 `allowInsecure`）、`@deepseek-ai/*` 才有 `next` 轨道、下载目录自动安装需 provenance、旧包已挂弃用提示不删包、`本页对应版本：1.0.3`。
- **`CHANGELOG.md`**：由 `docs/releases/*.md` 生成，本版条目随本文件落盘（`node tools/dev/gen-changelog.mjs`，`--check` 校验一致）。
- **新增 `test-docs.mjs`**（离线、零依赖，已挂进 `scripts.test` 末尾）：断言 README/README.en 的版本号 == `package.json` 的 `version`；README 不含 `dshfind` / `取最高版本` / `下个版本迁移` / `正式发布版 1.0.0`；`docs/releases/1.0.3.md` 存在且含 1.0.3；`CHANGELOG.md` 含 1.0.3。
- **自定义源不再和官方源混比版本**：加镜像 = 加速/兜底，不是把裁决权交出去。要让内网源独占权威，显式 `authoritative: true`（离线部署就是这样用）。
- **`http://` 源默认只兜底**：照常能配、能查版本，但不会赢过官方源；要升权威必须同时确认"允许明文 + 设为权威"。
- **普通包不再吃 `next`**：只有 `@deepseek-ai/*` 才优先 `next`；其余包只取 `latest`，且 `latest` 是预发布时视为"无可用版本"——再不会把 RC 推给你。
- **下载目录里的手工归档不再被自动安装**：必须能对上管理器自己生成的来源记录（包名 + 版本 + 来源 + 摘要，7 天有效）；对不上的写 `.failed`，确认可信后删掉再重试。
- **3081 只接受回环 Host 头**：用 `127.0.0.1:3081` / `localhost:3081` 访问；把非回环域名指到 3081 会拿到 421（这是有意的）。
- **救援路由需要浏览器会话**：引擎内 `/rescue` 与 `/plugins-launcher` 现在要求同源已认证（先在同一浏览器打开 3080 完成 `?token=` 登录，未认证得到 401）；**从应用内进入**（浮动救援球/插件页链接）正常，直接在地址栏打开 `/rescue` 因无来源会被 403 拒绝。无 Connection 服务的宿主/无头部署按旧行为放行。3081 启动器自带的救援页不受影响——引擎完全起不来时它仍是独立入口。

### Fixed · 修复

- **updates 接口缓存 + 单飞**：`checkUpdates` 模块级缓存 key=profile、TTL 30 分钟，并记录 `pnpm-lock.yaml` 的 mtime+size，TTL 内且 lockfile 未变直接返回（热调用 < 10ms）；并发请求复用同一个 in-flight Promise（不再第二次起 pnpm）；`pnpm --version` 成功结果缓存（失败不缓存）。既有 `DSH_PM_PNPM_TIMEOUT_MS` 逃生门保留。
- **runPnpm stdout/stderr 环形缓冲**：不再无限 `+=`，只保留末尾 16KB，超出部分丢头部并加 `<...已截断 N 字节>` 标记；返回值仍取末尾 400 字符。
- **`log()` 去 innerHTML**：启动页/兜底页的日志输出改为逐行建 `<div>`/`<span>` + `textContent`，不再 `out.innerHTML += ...`（日志内容来自 pnpm 与包名，属于不可信文本）。

### Security · 安全

- 权威层判定 — 按 `entry.authoritative === true`，**不再按源类型**；`lib/index.js` 内置权威白名单只有 `https://registry.npmjs.org`、`https://registry.npmmirror.com`（URL 规范化后比较，忽略结尾 `/`）
- `official` — 一律由服务端按白名单判定，**忽略客户端提交的 `official`**；`snapshot().sources` 暴露 `official` / `authoritative` / `insecure`
- 用户新增源 — 默认 `authoritative:false`（`custom` 层），只在**没有权威版本**时降级兜底并标 `degraded`；需要独立裁决必须显式 `authoritative:true`
- `http://` 源 — 允许配置（内网 registry / 代理是真实场景），默认标「明文 · 仅兜底」；升权威需同时显式 `authoritative:true` + `allowInsecure:true`，否则自动降级并把原因写进可读 note（不静默）
- UI — 更新源面板显示「官方 / 权威 / 明文 · 仅兜底」徽标；自定义源提供「权威」「允许明文」两个显式勾选（信任升级可见、可撤销）
- 审计 — `setSources` 把来源变更（前→后 URL 集合、authority 变化、是否 http）写进侧车 `history`（沿用现有结构与上限）
- 向后兼容 — 旧夹具（只有 `type`、没有 `authoritative`）按 `registry` = 权威、`github` = 非权威处理，旧断言不被大面积改写
- 仅当包名匹配 `^@deepseek-ai\//` **且**源是内置权威源时，才优先 `dist-tags.next`。
- 其余包只取 `tags.latest`；`latest` 本身是 semver 预发布（含 `-`）→ 视为无可用版本（NOT_FOUND），**不把 RC 推给普通用户**。
- 自定义源即使自己配了 `next` 也不采用。`@deepseek-ai/*` 行为保持不变。
- `updateBrowser` / `resolveDownloadUrl` 生成下载链接时，把期望写进侧车新字段 `pendingDownloads`：`{url, packageName, version, sourceName, expect:{integrity?, shasum?, size?}, at}`，保留最近 50 条，按包名+版本去重。
- `checkDownloads` 先解归档读 `package/package.json`（`node:zlib`，不新增依赖）拿 `name/version`，再找匹配且未过期（7 天）的来源记录。
- 无记录 → **拒绝并写 `.failed`**，提示"未找到来源记录（不是本管理器生成的下载链接）；确认可信后再删除 .failed 重试"（沿用删 `.failed` 作为显式确认）。
- 记录带摘要 → 先流式比对，不一致拒绝；安装成功后移除记录，失败保留（不重复噪音）。
- **size 不再算"已校验"**：`usable` 只看 integrity/shasum；只给 size 时按"未校验"拒绝（门禁 2 文案明说"只给了大小，大小不是内容摘要"），显式 `unverifiedDownloads: allow` 放行时回执只写"仅核对大小，未校验内容摘要"。
- **重定向逐跳校验**：`redirect:"manual"`，最多 5 跳，每跳用 `new URL(loc, current)` 解析且协议必须是 http/https；非 `allowInsecure` 时**任何一跳降级到 http 立即拒绝**（文案说明第几跳降级）；跨 host 不禁止（CDN 正常），超限报错。
- **Host 头校验**：请求入口只接受 `127.0.0.1:<port>` / `localhost:<port>` / `[::1]:<port>`（大小写不敏感），不匹配 → `421` + JSON `{ok:false,error:"Host 不被允许（仅接受回环地址）"}`，且在路由之前。
- **统一安全响应头**：所有响应（`sendHtml` / `sendJson` / 救援页）带 `X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、CSP（保留 `unsafe-inline` 以便页内脚本/样式与 `/plugins` 同源 fetch 照常工作）；`frame-ancestors 'none'`、`base-uri 'none'`。
- **`GET /plugins/api/bundles` 也要令牌**：GET 也走 `rejectWrite`（Origin + token），页面内联 `api()` 同步带 token 头。
- 两条路由在方法/参数处理之前先走宿主准入：`ctx.connection.requestRejection({headers})`，与 `/api` 同一套 Host/Origin fence + 浏览器会话认证。
- 结论映射：`401` 未认证 / `403` 来源不符 / `undefined` 放行；判定本身抛错时 **fail-closed 403**，避免"校验坏了就敞开"。
- **降级**：宿主没有 Connection 服务（headless、或引擎早于该服务）时保持旧行为（放行，仅适用于回环部署），只记一次日志——不因缺少可选服务让救援页整体不可用。
- 新增 `test-admission.mjs`（15 项，已挂进 `scripts.test`）：无服务降级、401/403、headers 原样透传、抛错 fail-closed、先准入后 405、告警只记一次。
- **实测（隔离测试引擎 33080 + 本版 tgz）**：未认证 `GET /rescue` → **401**、`GET /plugins-launcher` → **401**；用 `?token=` 建立浏览器 cookie 后 → `/rescue` **200**（HTML）、`/plugins-launcher` **200**（JSON）、认证后 `POST /rescue` → **405**。

> 完整发布说明：[`docs/releases/1.0.3.md`](docs/releases/1.0.3.md)

## [1.1.0-rc.2] - 2026-11-26（预发布）

> 一句话：1.1.0-rc.2 让 drydock 能装上 DSH 官方桌面版（Electron），但只做官方覆盖不到的那一块——引擎外灾备：离线只读诊断、官方恢复后自愈、走官方通道重建救援 profile。网页版行为一行未改。 ⚠️ 这是预发布版（rc.2），npm dist-tag 为 `next`，`latest` 仍是 1.0.2。 桌面版能力未在真实桌面环境做完整验收（本机未安装官方桌面版），详见 §⑧。

### Added · 新增

- **拿到一份能直接粘贴的诊断报告** — `npx dsh-drydock-doctor` — **只读**：不写盘、不碰锁、不启停进程。收集环境 / DSH_HOME 候选 / profile 清单 / 桌面锁 / 崩溃报告（`crash-<UTC>-<source>.log`）/ 插件操作记录 / 端口事实 / 引擎日志尾部；**自动脱敏**（令牌、用户名、`~` 缩写）
- **让官方恢复不只是"救活",还能"回到原样"** — `npx dsh-drydock-boot --heal-recovery` — 官方恢复会禁用第三方 bundle + 把 `cordis.patch.yml` 改名 `.bak-<时间戳>` + 建**空 patch** → 你的归属行/开关行/隔离行**全丢**。本命令从侧车与 `.rescue-bak-*` **重建**。默认 dry-run，`--apply --confirm <profile>` 才真写
- **走官方通道重建救援 profile** — `npx dsh-drydock-boot --rescue-profile` — 用官方 `dsh rescue --from-default-profile web`（官方 help 自己推荐的用法），**不碰 desktop profile**、不需要绕官方的 `rejectElectronProfile` 门禁
- 接管官方插件页 — ✅ — ❌ — 撞 `PROTECTED_PLUGINS`，失效形态是静默空白
- 现跑 pnpm 增删 — ✅ — ⛔ 门控 — Electron 持 `profiles/desktop/lock` 时**一律拒绝**
- 启停/配置热切换 — ✅ — 🟡 分级授权 — 允许 patch 级可逆写（有备份、只动归属行）；不做 pnpm 级
- 开机自启 / 浏览器即启动器 — ✅ — ❌ — 官方托盘/后台任务已覆盖，叠加=双份自启
- 内置插件市场 — ✅ — ❌ — 交给官方 market bundle + dshmarket
- 拉起/停止/重启引擎 — ✅ — ❌ — 单实例 + 特权 IPC 属应用；抢了就是"装了起不来"
- **离线只读诊断** — ✅ — ✅ **主战场** — 官方没有，普通用户最缺
- **恢复后自愈** — — — ✅ **主战场** — 官方恢复会埋掉运维层
- **官方通道重建救援 profile** — ✅ — ✅ **主战场** — 官方推荐的合法通道
- `probeEnv()` 判定 `web` / `desktop` / `unknown`，带 `confidence` 与中文 `reason`（多档证据全量记录，未命中项也记）；
- **不再假设 `~/.dsh`**：`--home` > `$DSH_HOME`（空白视为未设置）> `~/.dsh`；检测到多个候选 home 时**全部报出**并给 warning；
- **不再假设端口**：桌面版默认监听**系统分配的随机端口**（官方文档明示），所以端口只产**有序候选**（上限 8），实际健康判定仍用 **HTTP 握手 + dsh 身份指纹**——**裸 TCP 通过绝不算引擎就绪**；
- 宿主版本优先从 app 侧 `desktop-runtime.json` 的 `release.version` 读（含 `hostProtocolVersion`），**跟 npm 版本分开报**，且能原样处理 4 段测试版号。
- 新增**显式开关** `DSH_DRYDOCK_ALLOW_DESKTOP_ORIGIN=1`（默认关）——理由是同机 web + desktop 共存是常态，"存在 desktop profile"不等于"这次请求来自桌面页面"，写接口不能靠猜来放行；
- 放行后**只接受固定白名单** `dsh-app://app`（与桌面自己校验自家来源用的字面量逐字一致），**任何 `http(s)` 第三方源仍然 403**；
- 新增**桌面令牌通道**（`mintDesktopToken()` / `guardDesktopToken()`）：令牌只在内存与请求头，不写日志、不写 profile；
- **补上 CORS 预检**：`OPTIONS` 返回 `Access-Control-Allow-Origin`（回显精确 Origin，**不用 `*`**）+ `Allow-Headers: content-type, x-dsh-pm-token` + `Vary: Origin`，预检合法的请求在正式响应里也带 Allow 头——否则浏览器端会把预检拦掉，服务端根本收不到请求；
- "没有 Origin 就放行"那条既有路径**一行未动**（它是非浏览器本地工具的通道，也是 DNS rebinding 面的老防线）。
- `--heal-recovery` **默认 dry-run**（只打印计划，不动盘）；真写要 `--apply` + `--confirm <profileName>` 双确认；
- 桌面持锁 → **整个目录一个字节都不改**，退出码 `3`，并给"请从系统托盘完全退出后重开"的明确指引；
- 写前 `.rescue-bak-*` 备份 → 原子写（tmp + rename）→ **重读盘复检**（逐条核对 id/name/disabled + YAML 可解析 + 无 BOM）→ 任一步失败**自动回滚**；
- `cordis.patch.yml` 写盘一律**无 BOM**；读到 BOM 会剥离并**报告**（不静默）；
- **不写 `package.json`、不碰 `node_modules`、不写 `state.json`**（桌面场景）。

### Changed · 变更

- `package.json`：版本 `1.1.0-rc.1 → 1.1.0-rc.2`；新增 bin **`dsh-drydock-doctor`**；新增 `test:capabilities` / `test:origin` / `test:cors` / `test:diagnostics` / `test:rescue-profile` / **`test:desktop`**；`test` 串联全部新测试；
- npm `description` 首句改为**灾备语义**（"引擎外灾备与坞修"），把"插件管理"往后放——与定位一致；
- 桌面 profile 首次初始化用 **web 模板**的 bundle 列表（官方行为），因此三分区判定在 desktop profile 上与 web 一致。
- `npx dsh-pm-launcher` — **`npx dsh-drydock`** — 主入口：唯一网页入口 + 常驻守护（3081）
- `npx dsh-pm-boot` — **`npx dsh-drydock-boot`** — Steam 式启动序列 / `--heal-recovery` / `--rescue-profile`
- `npx dsh-pm-rescue` — **`npx dsh-drydock-rescue`** — 独立备份救援守护（3082）
- —（本版新增） — **`npx dsh-drydock-doctor`** — 离线只读诊断报告
- 旧命令**全部保留为别名**（`package.json` 的 `bin` 里两条指向同一文件），已写进脚本/快捷方式/文档的老命令**不会失效**。
- **启动链不受影响**：本机实测开机自启链（`HKCU\Run` → `open-boot-autostart.vbs` → `scripts\dsh-open-boot.cmd`）用的是**绝对文件路径** `node_modules\dsh-drydock\bin\open-boot.mjs`，不经过 bin 名。
- **有意不改**的旧标识（改了会断数据或断契约）：sidecar `plugin-manager.json`、备份目录 `.plugin-manager`、一次性令牌头 `X-DSH-PM-Token` / `<meta name="dsh-pm-token">`、环境变量 `DSH_PM_*`、RPC 命名空间 `pluginManagerPro`、类名 `PluginManagerPro`。

### Fixed · 修复

- **`test-launcher.mjs` 的高位端口假失败**（既存 flake，本版定位并修掉）：`freePort()` 可能取到 >64535 的临时端口，而守护锁端口 = 启动器端口 + 1000 越过 65535 → `lockPortOf()` 返回 `null` → open-boot 报"探测不可用"，3 条 F2 断言偶发假失败。现在 `freePort()` 按产品约束重取（≤64535）。
- `bin/dsh-boot.cmd` 补退出码 `3`（安全门拒绝）的提示分支；原先会显示 `UNKNOWN - exit code 3`。

> 完整发布说明：[`docs/releases/1.1.0-rc.2.md`](docs/releases/1.1.0-rc.2.md)

## [1.1.0-rc.1] - 2026-11-26（预发布）

> 一句话：把 1.0.1 更名时有意保留的那一半命名债补齐（命令名 `dsh-pm-*` → `dsh-drydock*`，旧名留别名），并集中修掉一批"用户感知不到工具在干活"的兜底页问题。 ⚠️ 请先读这条：本版未在任何真实用户环境做完整验收。 自动化测试（bundle / render / integration / launcher / 端口隔离 等 452+ 项）全绿，兜底页在隔离环境做过点击验证； 但没有在你的多插件真实 profile、也没有在 Windows 之外的平台上人工跑过全部入口。 想稳…

### Changed · 变更

- `npx dsh-pm-launcher` — **`npx dsh-drydock`** — 主入口：唯一网页入口 + 常驻守护（3081）
- `npx dsh-pm-boot` — **`npx dsh-drydock-boot`** — Steam 式启动序列
- `npx dsh-pm-rescue` — **`npx dsh-drydock-rescue`** — 独立备份救援守护（3082）
- 旧命令**全部保留为别名**（`package.json` 的 `bin` 里两条指向同一文件），已写进脚本/快捷方式/文档的老命令**不会失效**。
- **启动链不受影响**（实测）：本机 `HKCU\Run` → `open-boot-autostart.vbs` → `scripts\dsh-open-boot.cmd` 用的是**绝对文件路径** `node_modules\dsh-drydock\bin\open-boot.mjs`，不经过 bin 名。
- 同步更新 5 份文档的命令示例（`README.md` / `README.en.md` / `docs/LAUNCHER.md` / `docs/README-full.md` / `docs/RELEASING.md`）。

### Fixed · 修复

- **卡片顺序调整**：`更新检查结果` / `mod 体检` / `操作步骤日志` 三张"结果卡"从「用户插件」长列表**之后**移到工具栏**正下方**。它们是操作的结果，不是内容主体——列表再长也不该把结果顶出视口。
- **点击后自动到位**：`mod 体检` / `检查更新` / 卸载完成 都会自动 `scrollIntoView` 到对应卡片，并给 1.6s 高亮闪烁，让眼睛有落点。
- **直达链接**：3080 的「mod 体检」入口跳 `/plugins#health` 时，自动执行体检并滚到结果；新增 `hashchange` 监听（地址栏改 hash 也生效）。
- 刷新 — 完全静默 — 「刷新中…」→「已刷新：共 N 个组件（用户插件 N 个，已启用 N 个）」
- 检查更新 — 只禁用按钮、无开始提示 — 「检查中…」+ 开始提示 + 结果带前 3 个包名
- 🩺 mod 体检 — **零提示**，且接口异常会**永久禁用按钮** — 「体检中…」+ 汇总「正常/可疑/异常」计数（异常时点名）+ 卡片自动到位；`withBusy` 保证异常也恢复按钮
- 重启引擎 — 只禁用按钮 — 「重启中…」+ 「最长约 30s」+ 成功后给出入口地址
- 停止本启动器 — 无发起提示 — 「停止中…」+「引擎与本页面不受影响」
- 行内启停开关 — 只有结果、无发起提示 — 行变暗 + 「正在禁用 X…」→「已禁用 X，重启引擎后生效」
- 更新 / 卸载 — 部分路径静默、失败只说"失败" — 全程有发起/取消/结果；失败带**具体原因**（含 engine-busy 引导）
- 市场详情 — **完全静默**（弹窗被拦也不知道） — 成功提示已打开；被拦时给出手动 URL
- 核心组件开关 — 点了**毫无反应**（禁用的 input 吞掉鼠标事件） — 解释性提示「X 是引擎必需的核心组件，不能在这里禁用…」
- 主题 — 只有颜色变化 — 补一句"本页记忆；长按复位为自动"
- 确认框「取消」 — 静默 — 四类写操作取消都有"已取消"回执
- **体检/更新接口抛异常 → 按钮永久禁用**（`disabled=false` 写在 `await` 之后，异常就跳到不了）→ 统一 `withBusy` + `finally`。
- **启动页 409（已有启动流程在跑）只写一行日志、spinner 永转** → 补 `stopSpin()` 与明确提示。
- **toast 浮层盖住按钮会吃掉点击** → `#toasts{pointer-events:none}`（实测 `elementFromPoint` 已穿过）。
- `/`（启动页）：补「已等待 N 秒」计时 + 结束后的逐行结论输出，不再是"转圈到天荒地老"。
- `/rescue`（救援页）：五个按钮全部补「…中」发起文案 + 完成/取消回执，并防重复点击。
- **`test-launcher.mjs` 的高位端口假失败**（既存 flake，本版定位并修掉）：`freePort()` 可能取到 >64535 的临时端口，而守护锁端口 = 启动器端口 + 1000 越过 65535 → `lockPortOf()` 返回 `null` → open-boot 报"探测不可用"，导致 3 条 F2 断言**偶发假失败**。现在 `freePort()` 按产品约束（≤64535）在安全区间取端口。

> 完整发布说明：[`docs/releases/1.1.0-rc.1.md`](docs/releases/1.1.0-rc.1.md)

## [1.0.2] - 2026-11-26

> 一句话：修掉一条可被投毒的更新链——删掉"搜索猜来源"的 dshfind 源，给下载器加上完整性校验，并让 registry 版本权威化；同时并入 1.1.0-rc.1 已发布的命名债清理与兜底页体验修复。

### Changed · 变更

- `npx dsh-pm-launcher` — **`npx dsh-drydock`**
- `npx dsh-pm-boot` — **`npx dsh-drydock-boot`**
- `npx dsh-pm-rescue` — **`npx dsh-drydock-rescue`**
- `test-launcher.mjs` 的高位端口假失败（`freePort()` 取到 >64535 时守护锁端口越过 65535 → 误报"探测不可用"）

### Fixed · 修复

- 结果卡（更新 / mod 体检 / 步骤日志）**前移到工具栏下方**，并在点击后自动滚动 + 高亮；`/plugins#health` 直达也能立刻看到结果
- 12 个交互入口补齐「开始 + 结果」两段反馈；失败必带具体原因
- 修掉 3 个反馈类 bug：体检/更新接口异常导致按钮**永久禁用**、启动页 409 时 spinner 永转、toast 浮层**吃掉按钮点击**

### Security · 安全

- 默认更新源启用了 **dshfind**（"插件超市"）
- dshfind 在 GitHub 搜索 `topic:dsh-plugin <包名>`，**接受第一个 `package.json` name 匹配的仓库**——不校验 owner
- 跨源取**最高版本** → 攻击者伪造 `v999.0.0` 直接赢过真的 npm 发布
- 下载该仓库的 release 资产 / torrent / magnet / codeload 归档，**没有任何 hashCode 或签名校验**，还接受明文 `http://`
- 装进 profile → 生命周期脚本与插件代码在 agent host 里执行
- `DEFAULT_SOURCES` 不再包含 dshfind；`fetchLatestDshfindVersion`、缓存、失败合流键、下载解析分支全部删除（不留死代码）
- 已装用户的侧车 `plugin-manager.json` 里若还有 dshfind 条目，**读取时自动剔除**；旧客户端再提交也会被宿主丢弃
- UI 源列表：**4 个变 3 个**（npm 官方 / GitHub 官方仓库 / npmmirror 镜像）；"恢复默认源"不再塞回 dshfind
- ① 明文传输 — 中间人替换 / 降级劫持 — 默认**拒绝一切 `http://`**（含 `https` 跟随重定向后落到 `http` 的降级）
- ② 无从校验 — "伪造高版本 + 无摘要直装" — 拿不到可校验摘要的下载**默认拒绝**（fail-closed），且**不发起下载、不落盘**
- ③ 校验执行 — 内容被替换 — 给了摘要就**强制校验**：sha512/sha1/sha256（支持 npm SRI 多算法取最强、base64 与 hex 两种形态）+ 可选字节数；**边写盘边算**，包再大也不整体进内存；不匹配就删文件并失败
- registry 源给出确定版本时，**其它源一律不参与比较** → 伪造的 `v999.0.0` 永远不会被选中
- registry 没有版本时才回退到其它源，并标记 `degraded`（界面可提示"版本来自非官方源，未经 npm 校验"）
- 同一信任层内并列仍是随机（保留原来的公平性）
- **"插件超市（dshfind）"源没了**。靠它发现"同名 GitHub 仓库有新版 release"的包，不再从那条路拿到版本；如果包在 npm 上有新版，照常从 npm 更新。不再会出现"某个伪造仓库 v999.0.0 提示可更新"。
- **没有可校验摘要的下载默认被拒**。典型场景：自建 GitHub 仓库的 release 资产没有 `digest`、或用源码归档兜底。
- 提示语会告诉你怎么开
- 开启方式：profile 的 `cordis.patch.yml` 里给 `dsh-drydock` 加配置
- 开启后仍会**在回执里标注"未校验"**，不会静默放行
- **摘要不匹配、明文 `http://` 永远拒绝**，不受上述开关影响——内容已被篡改 / 传输可被替换时没有任何理由放行。

> 完整发布说明：[`docs/releases/1.0.2.md`](docs/releases/1.0.2.md)

## [1.0.1] - 2026-11-25

> 一句话：项目更名为 dsh-drydock（DSH 引擎船坞）——新 npm 包名 + 新 loader id，彻底摆脱与官方插件管理器的 id 冲突；同时完成端口覆盖补完（全链路支持非默认端口）与品牌视觉落地（DeepSeek 官方鲸形 + Docker 式货箱 logo 接入全部自有页面）。

### Added · 新增

- 在非默认端口下完整使用 — 端口全链路可覆盖：`DSH_LAUNCHER_PORT`（默认 3081）、`DSH_ENGINE_PORT`（默认 3080）、rescue-daemon `--port`（默认 3082）、守护锁端口自动推导（launcher+1000）——健康检查、身份指纹、页面跳转、锁端口、自动拉起、API 路径随端口一致联动；端口推导收敛到 `lib/ports.mjs` 单一事实源
- 用隔离模式做测试与二改 — 新增 `DSH_PM_SCRIPTS_DIR` / `DSH_PM_NO_SCRIPTS=1` 隔离开关，测试不再触碰真实 `~/.dsh/scripts`；交付 `tools/dev/test-extra-ports.mjs` 隔离测试引擎（69 项断言，临时 DSH_HOME + 自选端口可重复运行）
- 在自有页面看到品牌标识 — 管理台（3080）、启动页 / 兜底页 / 救援页（3081）、救援守护页（3082）四类页面头部加入 logo mark（主题自适应 currentColor，深浅主题均适配），并为各页补内联 SVG favicon（蓝底白鲸货箱，16px 可辨），消除 favicon 404

### Fixed · 修复

- **更名 dsh-drydock** — npm 包名 `dsh-plugin-manager-pro` → `dsh-drydock`；loader entry id → `drydock`（官方 DSH 0.1.6+ 已占用 `plugin-manager` id，旧 id 与官方插件管理器同装会冲突）；typert RPC 前缀、cordis patch 显示名、bin 自引用、README/文档同步
- 管理台与兜底页视觉更新 — 标题区 logo + 新双色规范（DeepSeek 品牌蓝 #4D6BFE + 白）；测试断言的文案与结构不变
- 有意保留旧标识 — sidecar 文件名 `plugin-manager.json`、备份目录 `<profile>/.plugin-manager`、bin 命令名（`dsh-pm-launcher` / `dsh-pm-boot` / `dsh-pm-rescue`）、`DSH_PM_*` 环境变量前缀等**存量用户数据面标识保持不变**，改名不影响既有数据与脚本
- 历史文档 — CHANGELOG 历史条目与 `docs/releases/` 旧版说明按发布时口径保留（旧名），不做追溯改写

> 完整发布说明：[`docs/releases/1.0.1.md`](docs/releases/1.0.1.md)

## [1.0.0] - 2026-11-24

> 一句话：插件管理的三个入口（3080 管理台 / 3081 兜底页 / 救援中心）全部重做定型——列表按来源三分区、管理器自身的禁用与卸载口径统一、卸载/更新/体检全链路事务化，并完整吸收 0.9.1-rc2 预发布的兼容性与性能加固（Node 18/20 修复、弱网韧性、bundle −67.9%）。

### Added · 新增

- **引擎挂了也能管插件** — 新增 3081 兜底页 `/plugins`（纯 Node 进程托管，不依赖引擎）：启停 / 批量更新（`pnpm outdated`）/ 事务性卸载 / mod 体检（verdict 三档）/ 重启引擎 / 停止启动器；扁平设计 + 深浅主题（跟随引擎外观与系统偏好）
- 在 3080 看到与引擎一致的来源分区 — 列表按来源三分区：**核心组件（白名单锁定）· 引擎内置组件 · 用户插件**；来源筛选（全部 / 架构自带 / 用户安装）与分区折叠计数联动
- 只把「推荐」给真正的第三方加装件 — 「推荐」从分区降级为行内标签（如 browser-control），重要引擎组件不再混入推荐清单
- 一页兜住救援流程 — 救援球可拖动换位（位置记忆）；3081 的「重启引擎」会自动隔离一次失败条目；救援流程速查表入文档
- 命令行管理启动器与救砖 — `dsh-pm-launcher` / `dsh-pm-boot` / `dsh-pm-rescue` 三个命令（v0.9 已有，1.0 文档与 `--help` 全面对齐）

### Fixed · 修复

- **管理器自身的禁用与卸载统一口径** — 管理器不能在自身管理界面（3080）中停用自己；如需禁用或卸载，请前往启动器兜底页（3081 /plugins）或使用 dsh 命令行——兜底页独立于引擎存活，禁用后仍可恢复。3080 内允许的例外是**卸载**（额外警告路径，卸载前自动清理开机自启）；3081 行徽章同步改为「管理器·本页可禁用/可卸载（3080 界面内不可自禁）」
- **文案中性化** — 全量去除拟人化措辞（「命脉」「救砖」→「核心组件」「救援」），中英文与文档同步
- 兜底页启停与引擎状态一致 — toggle 直接写 `dsh.profile.bundles`，写前自动备份；启动器并入插件管理后 3081 同时具备启动页 / 兜底页 / 救援页三入口
- 卸载失败可能留下半删状态或误回滚 — 事务性卸载：备份 → `pnpm remove` → 清理补丁条目 → 逐项验证，每步落日志、失败可回滚；`pnpm remove` 超时或进程状态不明时**不**盲目回滚，标记「未知」请人工确认
- 卸载/更新被运行中的引擎占用时硬删卡死 — EBUSY 引导：拒绝硬删，提示「先禁用 → 重启引擎 → 再操作」
- 启动器拉起引擎未透传 `--port`，引擎落到 3080 与启动器探测端口不一致（`EADDRINUSE` / 假健康） — 端口全链路透传，探测与实际一致
- smoke 把 `AbortError` 误判为「引擎已下线」 — 区分超时与真实下线
- EBUSY 报错直接抛原始异常 — `friendlyError` 输出可读指引
- 启动器对无效 token 的拒绝过严（引擎 0.2.2 返回 303） — token URL 校验接受 303 / 200+`__DSH_BOOT__`
- 引擎起不来却报"已就绪" — 就绪 = HTTP 握手 + 身份校验（与 0.9.0 一致，继续保留）
- **G1（blocker）** — 0.9.1 在 Node < 22.14 加载即崩（顶层具名导入 `node:module` 的 `findPackageJSON`，该导出 Node 22.14 才有）→ 改命名空间导入 + 运行时特性检测 + 可移植回退解析器，静态门禁 `node tools/dev/compat-scan.mjs --root .` 守住（本版 `blocker=0`）
- **F6** — `--uninstall` / `--uninstall-autostart` 修复跨 profile 误删自启：只删指向目标 profile 的值与死指针，其余报告不删；删前 reg export 备份
- **C-05~C-15（跨平台）** — 非 Windows 弹窗启动纯函数化（.command 脚本 + osascript 兜底 / gnome-terminal -- / konsole、xterm -e）+ 退出码校验；全局安装根多级兜底；端口归属 lsof→ss→/proc/net/tcp 兜底链；缺环境变量给显式诊断
- **弱网韧性（C-02/03/04/09）** — 网络失败不污染「无更新」负缓存（合流窗口 + 显式重试穿透）；refresh() 总预算 90s 到点中止在飞请求（客户端 240s→120s）；按源指数退避 + 熔断；404 与网络异常分文案（「网络不可达，可重试」）
- **性能 P-01** — 客户端 bundle minify + 裁剪 zod 未用 locale → **796,658 → 254KB（−67.9%）**，gzip 约 66KB
- **性能 P-02** — 宿主 README 简介结果级缓存（含负结果，TTL 5min + 包操作显式失效）→ 热快照文件探测 1,016 → 0 次、热中位 18.8 → 1.1 ms
- **性能 P-05** — 搜索过滤 120ms 防抖 + 纯函数单测（清空搜索每键重建 199 行 60–86ms → 只重建一次）

> 完整发布说明：[`docs/releases/1.0.0.md`](docs/releases/1.0.0.md)

## [0.9.1-rc2] - 2026-10-07（预发布）

> 一句话：0.9.1 在 Node 18/20 上装完就加载失败；0.9.1-rc2 把这个 blocker、弱网下"把网络失败说成无更新"的四连、以及跨平台六条一起修掉。 兼容性（Node 18 重新可用 / macOS·Linux 命令形态）+ 弱网（失败不再假装"无更新"、超时不再假超时）；界面零改版。 尝鲜安装：`npm i dsh-plugin-manager-pro@next`（等价于 `@0.9.1-rc2`）。 发布日期：2026-10-07（预发布；实际以 npm `next` 的时间戳与 G…

### Fixed · 修复

- **G1（blocker，Node 18/20 装完就加载失败）— 现象**：0.9.1 的 `lib/index.js` 顶层写 `import { findPackageJSON } from "node:module"`，而该导出 **Node 22.14.0 才有**。ESM「具名导入一个不存在的导出」在**链接期**抛 `SyntaxError: The requested module 'node:module' does not provide an export named 'findPackageJSON'`，模块体一行都不执行 → **插件整体加载失败**；而 `package.json` 那时已声明 `engines.node >= 18.0.0`。
- **修法**：顶层改为**命名空间导入**（`import * as nodeModule from "node:module"`）+ **运行时特性检测**：Node ≥ 22.14 仍走官方 `findPackageJSON`（行为完全不变）；旧版本走随包的**回退解析器**（`createRequire` → 包入口逐级向上找 `package.json` → 手工沿 `node_modules` 链与 pnpm 隔离目录兜底，覆盖"`exports` 没有导出 `./package.json`"的现代包）。
- **为什么不是"把 engines 提到 22.14"**：`@deepseek-ai/dsh` 自身**没有 `engines` 字段**，"引擎支持 18"这个外部依据并不存在，但反过来也没有依据要求 22.14 —— 于是本版用回退实现把 18 变成真的，**保留 `engines.node >= 18.0.0` 并让它可被门禁验证**。
- **门禁证据（静态扫描）**：`node tools/dev/compat-scan.mjs --root .` → `blocker=0 high=0 medium=0 low=19 ok=14`、**exit 0**（0.9.1 发布件上是 `blocker=1`、exit 2）；`declared engines.node = >=18.0.0`、`effective floor = (none above floor)`。残留 19 条 low 全部是 `z.union(...)` 被误判为 `Set#union` 的**同名误报**（zod 的 union），脚本自己标了"待人工核实"。
- **独立验证（第①步闸门，对打包后的 tgz）**：`rc2-compat-scan.mjs --tgz` → **exit 0**、`blocker=0 high=0 medium=0 low=19 ok=14`、`effective floor = (none above floor)`；对照 **0.9.1 发布件 → exit 2、`blocker=1`**（`lib/index.js:1 node:module → { findPackageJSON } min node >= 22.14.0`）。（出处：闸门报告 §4.1）
- **独立验证（Node 20 形状模拟，A/B 负控）**：用 `node:module` 的 `registerHooks()` 把裸 `node:module` 重定向到一个**故意不导出 `findPackageJSON`** 的 shim，再动态 import 包入口 —— **rc2 候选件 `IMPORT_OK`**（导出 `Config`/`PluginManagerPro`/`__internals`/`default`，且 `snapshot()` 正常列出真实装机插件），**0.9.1 发布件 `IMPORT_FAILED`**（`SyntaxError: The requested module 'node:module' does not provide an export named 'findPackageJSON'`）；旧形状下 `resolver_mode=fallback`、`stats={official:0, fallback:4}`，当前 Node 24 未 hook 时仍走官方路径（`resolver_mode=findPackageJSON`，行为不变）。（出处：闸门报告 §4.2；实测形状模拟，非真实 Node 20 进程）
- **F6（high，`--uninstall` 删掉别的 profile 的开机自启）— 现象**：`npx dsh-pm-launcher --uninstall` 旧实现把 `HKCU\...\Run` 下**所有** `DSHWeb*` 值一律删掉 —— 与 `--profile` 指向哪个 profile 无关。于是在临时/非默认 profile 上做卸载，会顺手删掉**真机 profile**的开机自启项（用户下次开机才发现"自启没了"）。
- **修法（按 profile 作用域）**：只删**指向目标 profile 目录内**的值，以及**死指针**（数据里的 `.vbs` 已不存在，含历史 `DSHWebRescue`）；其余一律**报告但不删**（指向别的 profile、别的工具写的 `DSHWeb*`、数据里没有 `.vbs` 路径）。
- **删前留证**：真要删之前先把整个 Run 键 `reg export` 到 `<profile>\.plugin-manager\registry-backup-<时间戳>.reg`（失败只告警、不阻断主流程）；输出分「已删除」「已跳过」两块，逐条带键名、类型、数据与**判定理由** —— 卸载日志本身就可当审计证据。
- **安全性**：缺少 `--profile` 时**拒绝清理**（不再有"删所有 DSHWeb*"的路径）；注册表读不到时不谎报"已清干净"，而是明确告警要求人工核对。
- **回归证据**：启动器套件新增第 16 组（`t31/F6`）断言 —— 含真实注册表诱饵用例"指向目标 profile 的值被删 / 指向别的 profile 的值仍在"（可证伪：旧行为会一并删掉）。
- **C-02 网络失败不再污染「无更新」负缓存**：三种版本查询在 catch 到网络异常后不再写长期负缓存（旧行为：一次 DNS 抖动 → 30 分钟 / dshfind 源 1 小时内的"重试"根本不联网）。现在网络类失败只进 **30 秒合流窗口**（作用仅是让并发请求别同时轰同一个源），且**显式手势（点"检查更新"/"更新"）会穿透**它，保证真的再联网一次；只有**确定性结论**（拿到版本号、404 明确无此包）才允许进负缓存。来源配置一改，缓存/合流窗口/退避状态**全部作废**。
- **C-03 检查更新有总预算、到点真的会停**：`refresh()` 新增**总预算 90 秒**（deadline 折算进每个单请求的超时，到点在飞请求 `abort`、后续批次不再发起），客户端"检查更新"超时 **240 秒 → 120 秒**（客户端预算 ≥ 宿主预算，不再出现"界面报超时、后台还在跑半小时"）。网络类失败按源**指数退避**（15 秒 → 10 分钟），同一次全量里同一源连续失败 5 次即**本批熔断**。
- **C-04 市场目录不再被全局串行队列顶成假超时**：`marketCatalog()` **移出全局 FIFO**（它只读网络 + 内存缓存，没有需要互斥的写操作），**缓存命中在排队之前**就返回，并按 key 去重；客户端超时 **20 秒 → 45 秒**（旧值低于宿主两次网络最坏的 8+10 秒，网络完全正常也会假超时）。
- **C-09 区分「包里没有」与「网络不可达」**：版本查询返回 `reason`（`not-found` / `network` / `timeout` / `backoff` / 无源），经 `snapshot.entries[].updateReason` 透传到界面文案 —— 404 走「更新源没有此插件/无更新」，网络类失败走「网络不可达，可重试」，403 走「更新源限流冷却中，稍后自动重试」，不再一律「版本未知」（文案原文见下一条）。
- **界面文案（实测原文，不是设计稿）**：行级 `network` / `timeout` → **「网络不可达，可重试」**（设计上两者**共用一句**，区别只在 `updateReason`）；`not-found` → **「更新源没有此插件/无更新」**；`backoff` → **「更新源限流冷却中，稍后自动重试」**；无 reason 时回落到「版本未知」；**汇总行** → **「网络较慢：检查更新已在总预算内中止（3s / 3s，已查 5/5），结果可能不完整（失败不会被缓存），网络恢复后可直接重试。」**（`refreshAborted` 行；0.9.1 完全没有这一行）。**注意：已发布的实现里并没有「超时已取消」这类字符串** —— 独立验证按实际实现取证（`src/client.jsx:2400/269`），本说明不写用户看不到的文案。（出处：闸门报告 §3.1）
- **独立验证（第①步闸门，真实本机 socket、零注入 fetch）**：`404` → 37 ms、5/5 `updateReason=not-found`、`VERSION_CACHE` 5 条（**确定性结论允许写负缓存**）、失败窗口 0 条；连接被拒（ECONNREFUSED）→ 4 ms、5/5 `network`、`VERSION_CACHE=0`、dshfind 1 小时搜索缓存 0 条、失败只进 30 秒合流（5 条）；**源恢复后立即 5/5 拿到真结论**（没有假负缓存）；**黑洞 + 2.5 秒预算 → 2,506 ms 返回、`aborted=true`、5/5 `timeout`、`VERSION_CACHE=0`**；`403` → 5/5 `backoff` 且有冷却记录；默认预算 + 黑洞 → 8,017 ms 返回（单请求 8 秒 `AbortSignal` 先到），**相对客户端 120 秒超时有 112 秒余量**。（出处：闸门报告 §3.1）
- **市场页独立验证（同闸门）**：目录请求自带 **8 秒**硬超时；先在黑洞桩上排一个 **20 秒预算**的检查更新，再并发调市场 → **6,107 ms 返回**（`source=live`、4,414 条），此刻检查更新仍在飞（`refresh_still_running_when_market_returned: true`）→ **确实没有排进全局 FIFO**；再点一次 → 0 ms 命中 10 分钟目录缓存；失败态渲染「重试」按钮 + **「网络不可达，可重试：目录请求全部失败（断网/代理/限流都可能），点击重试重新加载。」**。（出处：闸门报告 §3.2）
- **C-05（high）弹窗启动不再静默假成功**：命令构造抽成纯函数 —— macOS 不再把 shell 命令行递给 `open -a Terminal`（`open` 只接受文件/URL，旧写法必然报错却告知"已弹出"），改为生成 `.command` 脚本（`chmod 755`、纯 ASCII）+ `open -a Terminal <脚本>`，并留 `osascript` 兜底；Linux 不再依赖已被移除的 `gnome-terminal -e`（`gnome-terminal` 用 `--`，其余终端保留 `-e` 的候选链）。**启动后校验子进程的 error 事件与退出码**（端口出现监听者作强证据），失败返回 `ok:false` 让调用方退回静默启动；顺带修掉"子进程 error 无人监听会崩宿主进程"的隐患。
- **C-06（medium）全局根探测在 Windows 上从"必然失败"变为可用**：旧写法 `spawnSync("npm", …)` 在 Windows 上必然 `ENOENT`（Node 不按 PATHEXT 解析 `npm`→`npm.cmd`），而 `npm.cmd` 在 Node ≥18.20/20.12/22 又因安全加固抛 `EINVAL` —— 两条直连路都不通。现在改走 **`process.execPath` + `npm-cli.js`**（零 shell、零转义），并做多级兜底：`root -g` → `prefix -g` 派生根 → 平台默认路径 → 版本管理器扫描，**每个候选都做存在性校验**。
- **C-07（medium）端口归属探测有兜底链**：原来是"没有 `lsof` 就等于探测不可用"（精简发行版/容器/Alpine 常无 `lsof`）→ `--uninstall`/守护流程退化为"归属未确认，拒绝处理"并被卡住。现在按 **`lsof` → `ss -ltnp` → `/proc/net/tcp`（inode → `/proc/*/fd` 反查）**依次降级；三条都不可用时明确报"探测不可用，**不能据此断言端口空闲**"（保守，不假成功）。
- **C-13 / C-14（low）全局安装根覆盖与诊断**：`win32` 分支缺 `APPDATA` 时不再静默返回空候选 —— 回退 `USERPROFILE` / `LOCALAPPDATA` / 主目录推导路径，并把"缺哪个变量、退了哪条路"写进报告的 `problems`（显式诊断）；缺足够多时明说"全局插件探测不可用"，而不是"你没有全局插件"。覆盖面补上 macOS `/opt/homebrew`（Apple Silicon Homebrew）、Linux XDG 路径、Windows Volta / nvm-windows / pnpm 全局；每个候选标注是否**实测过**，未实测的明确写"未实测"。
- **C-15（low）`tools/dev/pack.mjs` 在 Node ≥ 22 上可用**：旧写法 `npm.cmd` 必抛 `EINVAL`（本机实测），现改走 `node + npm-cli.js`，并补 `--help` / `--dry-run` / `--no-build`。实测 `--help` 与真实 `npm pack --dry-run` 均 **exit 0**。（该脚本**不进 npm 包**，只影响仓库侧打包流程。）
- **独立验证（第①步闸门）**：Windows 实测 —— 退出码正/负控（`exit 0 → ok:true`；`exit 3 → ok:false, exitCode=3`；**命令不存在 → ENOENT 且宿主进程不崩**；端口出现监听者 → `ok:true`）；`--status` **exit 0 / 211 ms**（0.9.1 是同级的 184 ms，无回归）；P-03 全局根探测首调 **0.61 ms**（零 spawn）+ 约 0.5 s 后权威根自愈；`pack.mjs --help` 与 `--dry-run --no-build` 均 exit 0。**纯函数矩阵**（对候选件）覆盖：darwin 缺脚本**必须 `ok:false`**（不许退回 `open -a Terminal <shell 命令行>`）、darwin 有脚本走 `open -a Terminal <*.command>` + `osascript` 兜底、linux `gnome-terminal --`（其余终端保留 `-e`）、C-07 三级兜底链与三个解析器、C-13 三级环境变量兜底 + 5 条诊断、C-14 覆盖矩阵。**macOS / Linux 未真机运行**（纯函数 + 依赖注入），`NPM_GLOBAL_ROOT_COVERAGE` 里非 win32 项自身即标「未实测」。（出处：闸门报告 §3.3 / §3.4）
- **P-01 客户端 bundle 未 minify**：bundle **792,931 → 255,903 B（−67.7 %）**、行数 **18,482 → 81**、gzip（level 9）**120,937 → 66,250（−45.2 %）**、brotli **97,342 → 56,152**、zod locale 引用 **106 → 0**。（独立验证：闸门报告 §5.1，字节取自两个 tgz 的 `lib/client.js`）
- **P-02 每次 `snapshot()` 重做 1,016 次文件系统探测**：**热快照 fs 探测 1,016 → 0**（独立 fs 计数钩子，7 次抽样全 0）；热快照中位 **18.8 → 1.1 ms**、冷快照 **101 → 61.7 ms**。（闸门报告 §5.2 / §5.3）
- **P-03 回归消解（本版自己的修法一度引入）**：C-06 改走 `node + npm-cli.js` 后，首屏曾多出 ~190 ms 同步阻塞；现在快路径命中**零 spawn**，全局根探测首调 **0.61 ms**，约 0.5 s 后权威根自愈（期间 `problems` 明说"后台异步进行中"，不冒充权威）。（闸门报告 §3.3）
- **P-04 `--status` 开销**：候选件实测 **exit 0 / 211 ms**（0.9.1 同级 184 ms，**无回归**）。（闸门报告 §3.3）
- **代价如实写**：`snapshot_json_bytes` **93,582 → 97,621 B**（+4.0 KB，新增 `updateReason` 等字段）、`construct_ms` **1.7 → 2.4 ms**、`uninstallPreview_ms` 9.6 → 9.1 ms。
- **P-05 的界面项未改**：199 行全展开仍是 **4,544 个 DOM 节点**（无虚拟化）—— 本版**不改界面**；「清空搜索每键延迟」的真浏览器复测未取得（见 §⑧ 未实测边界 1）。
- **C-16**：`package.json` 的 `files` **显式列出 `README.en.md`**。此前英文 README 能进包只是靠 npm 对 `README*` 的自动附带规则（0.9.0 的包里有、0.9.1 才有），换打包器或 npm 改规则就会**静默消失**。核验：`npm pack --dry-run --json` → `version=0.9.1-rc2`、`entryCount=20`、清单含 `README.en.md`。
- **C-11 口径统一**：`engines.node = ">=18.0.0"` 与实现实际要求**一致**（由 G1 的回退路径保证），并由 `tools/dev/compat-scan.mjs` 静态门禁守住（blocker/high 命中即 exit 2/1）。引擎侧没有可用锚点：`@deepseek-ai/dsh` 自身无 `engines` 字段 —— 所以本插件的 Node 下限**只由自身扫描 + 门禁决定**，README 里已写明。
- **README（中/英）**：引擎兼容性矩阵、Node 口径与断言数按**本轮实测**更新；预发布版的装法与 semver 提醒写进首屏"我该装哪一版"。
- **`CHANGELOG.md` 生成口径**：生成器（`tools/dev/gen-changelog.mjs`）支持预发布版本号（`-rcN` / `-rc.N` / `-alpha.N` / `-beta.N`），排序改为**发布顺序（新→旧）**、预发布段头带**（预发布）**标注，并新增**静默漏版护栏**（`docs/releases/` 下有"版本号打头却没被识别"的文件时直接 exit 1，避免 `--check` 假绿）。

> 完整发布说明：[`docs/releases/0.9.1-rc2.md`](docs/releases/0.9.1-rc2.md)

## [0.9.1] - 2026-10-07

> 一句话：0.9.1 把「装坏了能救」往前推了一步——卸载前先体检、卸载后能清干净、本地写接口有防护、自检有留痕，并把工程文档补齐（架构 / 命令行口径 / CHANGELOG / 英文版）。 启动器与救砖链的命令行闭环 + 卸载侧安全网 + 文档工程化；界面零改版。 发布日期：2026-10-07（npm 发布时刻 2026-10-07T01:23:37Z；npm 与 GitHub Release 附件为同一份字节，sha256 `88C182B852AA5CCB73E67EA6298E102935BC39E…

### Added · 新增

- 一条命令把启动器痕迹清干净 — `npx dsh-pm-launcher --uninstall`：停**本 profile 的**守护（`.open-boot.pid` + 锁端口 `port+1000` + 进程镜像三重校验，不通过就不动别的进程）→ 删 `HKCU\...\Run` 下**所有** `DSHWeb*` 自启值（含历史 `DSHWebRescue`）→ 删两个 `.vbs` 包装脚本 → 清 pid。幂等（确认无可清理项也 exit 0，退出码三档见 §③），日志保留，引擎 3080 不动
- 卸载管理器不再留下自启残留 — 卸载本插件自身前，管理器会先调用包内的 `bin/open-boot.mjs --uninstall --profile <profile>`（能力探测：旧版本没有该参数就记「已跳过」并继续，不阻断卸载）；结果写进卸载报告与操作历史
- 卸载前先做一次体检 — 卸载预览顶部给出**结论行**（安全 / 需注意 / 有风险 + 一句理由），并列出三类检查：① **依赖断裂**（`dependencies` / `peerDependencies` 为高风险，`optionalDependencies` / `dsh.recommendedDeps` 为提示）② **补丁残留**（`cordis.patch.yml` 里与被卸载包关联的开关行 / insert 行，**只提示、绝不自动删除**）③ **service 与端口冲突**（同名 service / 同端口声明）
- 本地写接口有防护 — `POST /api/boot`、`/rescue/api/start|fix|stop` 需要**同源 `Origin`**（同机同端口白名单：`127.0.0.1` / `localhost` / `[::1]`，不按 `Host` 头派生）+ 页面注入的**一次性令牌**（`X-DSH-PM-Token`，48 位 hex、不落盘、每次启动都换、常量时间比较）；`boot`/`start` 还有**单飞**闸门（并发第二个 → 409）。第三方网页的 `fetch` 一律被拒（403/401），本地工具照常可用；读接口（`GET /api/status|verify`）保持开放
- 自检留下痕迹 — `npx dsh-pm-launcher --status` 每次都往 `<profile>/health.log` 追加一行（`<ISO> OK|FAIL boot=up@3081 engine=up@3080`），并在控制台打印「最近自检：…」；日志保留最近 **7 天 / 最多 1000 行**
- 救援入口收敛到一个端口 — open-boot 现在是 **3081 唯一网页入口**：`/` 是"打开即启动"页，**`/rescue` 是救援页**（含 `/rescue/api/*`，复用同一套实现）。独立备份入口 `npx dsh-pm-rescue` 退到 **3082**，不再与启动器抢端口
- 多实例 / 测试时换引擎端口 — 环境变量 `DSH_ENGINE_PORT` 可覆盖引擎端口（默认 **3080 不变**，仅测试与多实例用）
- 每次改动自动跑测试 — 新增 CI 工作流：push 到 `master` 与所有 PR 自动跑四套测试；**Windows 为门禁**（注册表 / shim / 端口归属这类断言只在 Windows 成立），Ubuntu 为实验性（`continue-on-error`，失败不阻塞合并）
- 查文档而不是翻源码 — 新增 `docs/ARCHITECTURE.md`（三进程 / 槽位契约 / 侧车字段 / 卸载事务）、`docs/LAUNCHER.md`（命令与退出码 / `--uninstall` 四步 / 写接口防护 / 故障排查 + 「文档条目 → 代码位置」核对表）、`CHANGELOG.md`（脚本生成）与英文版 `README.en.md`；`README.md` 首屏补上能力对比表与引擎兼容性矩阵

### Changed · 变更

- **启动页现在也认 `localhost` 与 `[::1]`** — 写接口的同源白名单由"只认 `http://127.0.0.1:<端口>`"扩为**同机同端口的三种等价写法**：`127.0.0.1` / `localhost` / `[::1]`。把浏览器主页写成 `http://localhost:3081/` 现在能正常"打开即启动"（此前会被判跨站 → 403）。端口必须与页面地址一致；第三方域名与其他端口一律 403
- **`--uninstall` 的退出码改为三档 0 / 1 / 2** — **0** = 完成（含确认无可清理项）/ **1** = 出错 / **2** = **归属未确认**：当系统探测（`netstat` / `tasklist`）不可用时，无法判断进程是不是本 profile 的守护 —— 此时**不停止任何进程**、**保留** `.open-boot.pid` 作为线索、**不报"卸载完成"**。脚本/自动化请按"只有 0 才算完成"处理
- **命令行取值不再静默回落默认目标** — `--profile` / `--port` 取值缺失、以 `-` 开头（被后面的开关占用）、空白、非数字或越界（端口）→ **用法错误**：解析立刻停止、用法打到 stderr、**exit 1**，且**零副作用**（不装崩溃日志、不写日志、不动注册表 / pid / 进程）。对三个会改全局自启项的子命令（`--uninstall` / `--install-autostart` / `--uninstall-autostart`），**任何**未识别的开关或多余位置参数（例如把 `--profile` 拼成 `--profle`）同样按用法错误拒绝。新增支持 **`--profile=<目录>`** 写法；其余模式（`--status` 等）仍保持"警告并忽略"以便不打断既有脚本
- **`rescue-daemon` 默认端口 3081 → 3082** — 与启动器同时使用时不再冲突：3081 归 open-boot（唯一网页入口），3082 是独立备份救援入口。如果你曾用 `--port 3082` 显式起它，现在直接 `npx dsh-pm-rescue` 即可
- **`/rescue` 的归属变了** — 0.9.0 及更早：救援页只挂在启动器的 `/` 流程里（或 3082 的服务上）。0.9.1：3081 的 `/rescue` 与 `/rescue/api/*` 就绪；3080 上的 `/rescue` 仍由引擎侧的 host 注册，需要引擎活着
- **`--uninstall-autostart` 未安装时退出码 1 → 0** — 幂等：脚本/自动化可以先无条件执行它，不再需要先探测是否存在
- **`--status` 不再是"纯只读"** — 它会写 `health.log`（这是自检留痕的设计）。不想要日志文件可以直接删掉该文件，下次 `--status` 会重新创建
- **端口被占用时的行为写进帮助** — 3081/3082 被非本工具进程占用 → 明确报错退出（`open-boot` 前台 exit 1；若端口上已是本启动器则 exit 0），**绝不静默漂移到别的端口**；`--help` 现在写明了 `--uninstall` 语义与端口分工
- 界面无变化 — 插件页、五个分区、行内配置与市场行为与 0.9.0 相同

### Fixed · 修复

- **用 `localhost` 打开启动页被误判为"跨站"（403）**：0.9.0 的同源检查只认 `http://127.0.0.1:<端口>`，于是在自己机器上把主页写成 `http://localhost:3081/` 时，"打开浏览器即自动自检 → 修复 → 启动"整条链路失效（页面能打开，但页内的启动请求被 403 拒掉）。现在 `localhost` 与 `[::1]` 与 `127.0.0.1` 等价（必须同端口），第三方域名仍然被拒。
- **`--uninstall` 在探测受限时会"假报完成"**：当 `netstat` / `tasklist` 被安全策略或受限会话拦下时，工具无法判断某个进程是不是本 profile 的守护，旧行为却仍然走完流程并以 exit 0 打印"卸载完成"。现在这种情况返回 **exit 2（归属未确认）**：不停止任何进程、保留 `.open-boot.pid`、明确提示人工核对，不再谎报成功。
- **未知 / 拼错开关会静默回落到"默认目标"**：三个会改动全局自启项的子命令旧行为是"忽略不认识的参数"——例如把 `--profile` 拼成 `--profle` 后，`npx dsh-pm-launcher --uninstall --profle D:\somewhere` 会**忽略那个拼错的开关**，转而对**默认 profile + 默认端口 3081** 动手：停掉真机 3081 的守护、删掉 `HKCU\...\Run` 下**全部** `DSHWeb*` 自启值，还以 exit 0 报成功；`--port` 取值非法时同样会静默落回默认端口。现在这三个子命令遇到任何未识别 token 一律**用法错误 exit 1 + 零副作用**，`--port` 取值也改为逐个校验（1–65535 的纯数字）。
- **受限环境（禁止命名管道）下的 pnpm 调用不再直接失败**：`spawnPnpm` 与卸载前的自启清理先走管道捕获，遇到 `spawn EPERM`（进程根本没启动、无副作用）会退化为 `stdio:"ignore"` 重试一次并按退出码判定；正常环境行为不变。
- **启动器测试的顺序敏感 flake 修掉**：注册表断言改为解析 `name/type/data` 后按 name 排序比较（Windows Run 键枚举顺序不固定），另加纯函数单测钉死规则；生产三件套（`bin/open-boot.mjs`、`bin/rescue-daemon.mjs`、`lib/enginectl.mjs`）哈希未因此变化。
- **文档里的端口与命令口径与实现对齐**：README 的端口表 / 工具表 / 救砖速查此前还是 0.9.0 的事实（救援守护默认 3081、与启动器互抢），现已改为 0.9.1 的 3081/3082 分工，并与 `docs/LAUNCHER.md` 同口径。

> 完整发布说明：[`docs/releases/0.9.1.md`](docs/releases/0.9.1.md)

## [0.9.0] - 2026-09-30

> 一句话：插件管理从"设置页里的一个清单"变成了独立插件页——从侧边栏直接进入，在一个页面里完成看插件、装插件、配插件、卸插件、救引擎。

### Added · 新增

- 从侧边栏/插件池直接打开「插件管理」 — 新增独立插件页，不再挤在设置页里的只读清单里
- 在一个页面里切换 5 个分区 — 「官方内置（可选）」「全部插件」「插件市场」「操作与场景」「维护」
- 直接在插件行内展开它的配置页 — 第三方插件注册的配置入口现在有落点：行内一行摘要 ＋ 展开后的完整配置卡片
- 在「官方内置（可选）」里一键启用/停用组合包 — 引擎自带、默认未启用的组合包，以及与版本豁免、自带配置页的官方插件
- 一键更新 / 安装 / 卸载 / 撤销 — 多更新源聚合取最高版本、插件市场一键安装、事务化卸载（预览 → 备份 → 删除 → 校验 → 回滚）、操作历史一键撤销、场景方案
- 用命令行管理启动器与救砖 — 新增 `dsh-pm-launcher` / `dsh-pm-boot` / `dsh-pm-rescue` 三个命令（见 ④）
- 界面语言切换后清单实时跟随 — 官方插件清单跟随界面语言与后注册的插件刷新，无需重启引擎
- 翻页、搜索、启用/禁用后不被拉回顶部 — 滚动位置会保留（长列表操作不再跳页）
- 设置页不可用时仍能进救援中心 — 右下角浮动救援球 / <http://127.0.0.1:3081/> 独立救援页

### Fixed · 修复

- 第三方插件的配置入口在该页面里没有任何落点（行内 ⚙ 不出现、也打不开配置页） — 行内 ⚙ 与展开的配置卡片都有真实出口；没有注册配置的插件不会出现空按钮
- 个别状态与按钮显示为"看不见"（配色令牌缺失、对比度失效） — 相关按钮与状态正常显示（令牌缺失时自动回退到可读颜色）
- 点「打开配置页」没有反应 — 配置页能真正打开
- 官方插件卡片只有标题、没有一行说明 — 卡片带一行简介（与内置插件页一致）
- 切换语言后官方卡片仍是旧语言；后注册的插件不出现 — 清单跟随语言与插件注册实时更新
- 禁用/启用插件后页面跳回顶部 — 滚动位置保留
- 「插件市场」「操作与场景」等入口缺失或不可用 — 5 个分区齐备，市场可浏览与安装
- 禁用/启用插件、应用场景方案后总是等到超时并提示"需要重启" — 即时生效，不再空等超时、不再谎报需要重启
- 插件运行期报错在诊断与救援页显示为空白 — 能读到真实错误文本
- 自动隔离可能把界面/基础设施类插件也写成禁用 — 只隔离真正反复失败的插件（连续失败阈值），且自动隔离默认关闭，需显式开启
- 从下载目录丢进来的归档不校验就安装、失败留残局 — 安装前校验，失败自动回滚
- Windows 上常因参数被拆开而装错包 — 参数按进程语义传递，含空格的路径也能正确工作
- 引擎起不来却报"已就绪"（端口上其实是别的程序） — 就绪 = HTTP 握手 + 身份校验；占用者不是引擎时明确报错
- 救援页「停止引擎」可能杀掉无关进程 — 停止前多重校验（进程/镜像/端口归属），不通过一律拒绝，需要时可在页面强制停止
- 启动失败要空等很久且不给日志路径 — 启动即失败会立即返回并打印引擎日志的绝对路径

> 完整发布说明：[`docs/releases/0.9.0.md`](docs/releases/0.9.0.md)

## [0.8.3-1] - 2026-09-28

> 本版是为 DSH 引擎 0.1.7-rc.2 升级做的兼容性修复，不含新功能，因此只打第四位版本号。

### Fixed · 修复

- **Typert strict codec 契约变更（引擎 0.1.7+ 必备）**
- 现象：在 0.1.7-rc.2 引擎上启动报 `typert-loader: dsh-plugin-manager-pro invocation "dsh-plugin-manager-pro#pluginManagerPro/list" result codec has no create() factory`，插件管理器整体不激活，设置页与插件列表全部消失。
- 原因：0.1.7 起 `dsh-typert-loader` 要求 strict codec 提供零参、返回 zod schema 的 **`create` 工厂**，不再读取旧的 `schema` 字段（`dsh-api-gateway` 的调用点从 `codec.schema.parse(v)` 改为 `codec.create().parse(v)`）。
- 修复：`lib/remote.js` 的 `strict()` 改为**双写** `schema` + `create: () => schema`。两代引擎的校验器都只做正向字段断言、不拒绝多余字段，因此同一份产物可同时用于 0.1.1-rc.2 与 0.1.7-rc.2。
- **客户端 inject 指向已删除的包**
- `dsh.client.inject` 里的 `@deepseek-ai/dsh-client-runtime` 在 0.1.7 已被拆解删除，改为官方 1:1 继任者 **`@deepseek-ai/dsh-client-ui-renderer`**（`slots` / `SlotRegistry` 的新提供者）。
- 说明：声明本身不会报错（新加载器对未知 inject 名静默跳过），改它是为了让客户端启动图的排序边正确、并消除 0.1.7 上的无谓告警。

> 完整发布说明：[`docs/releases/RELEASE_NOTES_0.8.3-1.md`](docs/releases/RELEASE_NOTES_0.8.3-1.md)

## [0.8.2] - 2026-09-04

> README 与发布文案清理（无代码变更）

### Changed · 变更

- **README.md**：移除排错表中与特定部署环境绑定的内容（自定义脚本路径、桌面快捷方式/PID 排查记录），改为与包内实际产物一致的通用的说明；安装示例改用 `<latest>` 占位符。
- **RELEASE_NOTES_0.8.1.md**：删除"本机常驻"描述，改为通用的参考部署说明（开机自启 / 计划任务 / 主页指向 3081），并同步更新 v0.8.1 Release 页文案。

> 完整发布说明：[`docs/releases/RELEASE_NOTES_0.8.2.md`](docs/releases/RELEASE_NOTES_0.8.2.md)

## [0.8.1] - 2026-09-04

> 运行期救砖补完 + 全部插件联网更新

### Fixed · 修复

- `isolateFailedEntries(profileDir, logText)`：从引擎启动日志解析失败条目，往 `cordis.patch.yml` 写归属标记的隔离行 `{id, name, disabled: true}`（带 `.rescue-bak-*` 备份，可逆）。
- `startEngineWithQuarantine`：启动失败 → 读日志（尾部 64KB）→ 自动隔离 → **重试一次**。
- `open-boot`（3081 启动器）、`rescue-daemon`（/api/start）、`dsh-boot` 三个入口全部生效；隔离后引擎恢复启动；更新/替换该插件后移除隔离行即可。

> 完整发布说明：[`docs/releases/RELEASE_NOTES_0.8.1.md`](docs/releases/RELEASE_NOTES_0.8.1.md)

## [0.8.0] - 2026-09-04

> 安全卸载 × 可撤销 × 场景化 —— 对标社区最佳实践的一轮体验与安全升级。

### Added · 新增

- 卸载前**影响预览**：展示依赖该包的已安装插件（反向依赖图：dependencies / peerDependencies / optionalDependencies）、将移除的 loader 条目、将清理的管理器开关行、bundles 声明。
- **四阶段事务**：备份（`package.json` + `cordis.patch.yml` → `.rescue-bak-<ts>`）→ 删除（仅目标包 + bundles/开关行，可选级联）→ **启动前自检验证** → 失败**自动回滚**（恢复备份 + 按原 spec 重装）。
- **卸载报告**：自检结果、清理开关行数、级联卸载包、残留目录列表。
- **残留清理**：Windows 文件锁导致的删除失败登记 `pendingRemovals`，下次启动自动重试。
- 支持 `file:`/`link:` 本地包（vendor tgz 安装场景）——与 registry 包同等对待。
- 最近 20 次操作（卸载 / 启停 / 隔离 / 场景应用 / 重置开关），侧车持久化、跨重启保留。
- 卸载 → 恢复备份文件 + 重装依赖；启停/隔离/场景 → 恢复期望开关状态。
- 撤销后自动复核，撤销导致校验失败时明确提示。
- 把当前插件启停状态保存为命名场景（「办公/写作/演示」…），一键应用。
- 应用前**变更预览**（哪些条目会切换、受保护条目标注 🔒 跳过），确认后才执行；可更新、删除。
- 自动判定来源标签：`builtin`（随 dsh 提供）/ `local`（file:/link:）/ `github`（仓库声明）/ `npm`（默认）。
- 每行可手动覆盖（npm / GitHub / 本地 / 内置），持久化到侧车；自动判定依据包清单 `repository` 与依赖 spec。
- 卸载时检测依赖链并提供级联模式；市场安装后提示缺失的 `dependencies` / `peerDependencies`（可选 `dsh.recommendedDeps`）。

### Changed · 变更

- 侧车文件 `plugin-manager.json` 升级 **v2**（overrides / history / scenarios / pendingRemovals），兼容旧版读取。
- `verifyProfile` 拆出 `verifyProfileNow` 供卸后校验复用；修复 pnpm 隔离布局下反向依赖图扫描（symlink 目录）。
- UI 新增「场景」「历史」面板、卸载预览对话框、来源选择器；中英文案同步。
- 新增测试：`test-integration.mjs`（进程内 host 集成：事务卸载/回滚/撤销/场景/来源/侧车）+ `verify-v08.mjs` + `start-v08.ps1`（独立端口 E2E）。

> 完整发布说明：[`docs/releases/RELEASE_NOTES_0.8.0.md`](docs/releases/RELEASE_NOTES_0.8.0.md)

## [0.7.4] - 2026-08-18

> 启动专项检查修复：preflight verify 识别"已被 patch 隔离"的坏 bundle，不再误报。

### Fixed · 修复

- `lib/preflight.mjs`：`verifyProfile` 现在会读取 cordis.patch.yml 中 `disabled: true` 的条目，**已被隔离的 bundle 不再算作问题**
- 背景：`fixProfile` 隔离坏 bundle 的方式是写 patch `{id, name, disabled: true}`（loader 会跳过，引擎可正常启动），但 verify 仍按"bundle 不可解析"报错 → 造成 verify/fix 循环误报、`dsh-boot --repair-only` 误判退出码 2
- 修复后：fix → 再 verify 返回 `ok: true`（实测通过）

> 完整发布说明：[`docs/releases/RELEASE_NOTES_0.7.4.md`](docs/releases/RELEASE_NOTES_0.7.4.md)

## [0.7.3] - 2026-08-18

> 0.7.2 的补丁：滚动恢复增加 `requestAnimationFrame` 存在性守卫（修复非浏览器环境/VM 测试崩溃）。

### Fixed · 修复

- `src/client.jsx`：`run()` 的滚动恢复改为 `restoreScroll()` 辅助函数，对 `requestAnimationFrame` / `window.scrollTo` 做 `typeof` 守卫——浏览器行为不变，SSR/VM sandbox 不再 ReferenceError

> 完整发布说明：[`docs/releases/RELEASE_NOTES_0.7.3.md`](docs/releases/RELEASE_NOTES_0.7.3.md)

## [1.1.0-desktop.3]（预发布·桌面通道）

> 发布日期：待发布（真机验收结论回填后再发） 通道：desktop（`npm dist-tag desktop`）；本版本不会动 `latest`。 版本口径见 [`../版本与轨道.md`](../版本与轨道.md)：桌面适配/迭代走预发布后缀，不顶动核心版本号。 相对 `1.1.0-desktop.2` 的增量：3080/3081 mod 列表一致性修复 ＋ 启动配置差异感知（DESIGN_1.0.5 方案 A/B/C/D）。

### Added · 新增

- **A** 启动快照 + 启动前 diff — `lib/boot-snapshot.mjs`：`<profile>/.plugin-manager/boot-snapshot.json`，**按引擎端口分键**、原子写、坏数据当无快照；`captureEngineState` / `diffEngineState`（added / removed / version-changed / patch-changed）；**只告警不拦启动**；启动成功后由 open-boot 写入
- **B** history 交叉核对定性质 — `classifyDiff()`：history 命中 → "上次管理台操作后没重启，本次启动已按当前状态加载"；未命中 → "配置变更未经过插件管理器，请确认来源"
- **C** 跨引擎重启提示 — 3080 的开关返回里追加"3080 与 3081 兜底页共用同一个 profile，所有使用它的引擎都要重启才会收敛"
- **D** supervisor 预检集成 — open-boot 拉起引擎前跑 diff，日志一行；兜底页新增「与上次启动相比的配置变更」卡片
- **首启环境探测 + 自动剥离**（`lib/envprobe.mjs` / `lib/capabilities.mjs` / `lib/host-profile.mjs`）：安装后首次启动探测宿主形态（`web` / `desktop` / `unknown`），把结论与证据原子写入 host profile； **非本环境的模块不会被加载**（惰性装载 + 剥离清单），`dsh-drydock-modules` 可随时审计"本环境永远不会执行的代码"。
- **能力门控**（M1）：一张能力表 + 中文理由，UI 按表渲染，**不散落 `if (isDesktop)`**；被关掉的入口可点开看理由。
- **来源防护 + CORS**（M2/M6）：桌面页面来源 `dsh-app://app` 走单独白名单；正式响应补 `Access-Control-Allow-Origin`/`Vary`；安全响应头与 1.0.3 的 `applySecurityHeaders` 合并（桌面与网页同一套）。
- **离线只读诊断**（M4）：`dsh-drydock-doctor`（人读 / `--json` / `--include-logs` / `--out`），不写盘、不碰锁、不启停进程。
- **官方目录三分区**（M3）：`lib/bundles-official.mjs` 直接读官方 `PROTECTED_PLUGINS`(17) / `HIDDEN_BUNDLES`(8) / `PROFILE_TEMPLATES`(5)，带静态回落副本。
- **恢复后自愈**（M5）：`dsh-drydock-boot --heal-recovery`（默认 dry-run，真写需双确认），从侧车与 `.rescue-bak-*` 重建被官方恢复埋掉的归属行。
- **官方通道救援 profile**（M5）：`dsh-drydock-boot --rescue-profile`（**桌面形态下拒绝执行**——绝不 spawn/kill 宿主）。
- **自更新**（`bin/drydock-update.mjs` + `lib/self-update.mjs`）：从权威源（npm https + `dist.integrity` SRI）或用户显式确认的本地 tgz 取包 → 校验 → 暂存 → **「现在 / 稍后」** → detached worker（停引擎 → 装 → 健康检查 → 重启，失败自动回滚）。桌面形态**不自动装**（profile 由 Electron 独占），只提示；选了「稍后」下次启动由 3081 启动器再提醒。对应 RPC：`selfUpdateStatus` / `selfUpdatePrepare` / `selfUpdateDecide`；**3080 插件页工具栏下方新增「管理器自身」卡片** （有 pending 出「现在升级 / 稍后」两个按钮；桌面形态只显示提示文案；升级中显示"引擎会重启，完成后刷新本页"）。 → [docs/自更新.md](../自更新.md)

### Fixed · 修复

- 3080 = `ctx.loader.entries()` → **只有已启用**的 bundle 有条目（被禁用的根本不出现）；
- 3081 = profile 清单 `dependencies ∪ dsh.profile.bundles` → 会列出"装了没启用""声明了没装"的；
- 分区：3080 用官方 `PROTECTED_PLUGINS / HIDDEN_BUNDLES`，3081 曾用硬编码 `CORE_BUNDLES`。
- `lib/bundles-official.mjs` 新增 `isEngineProvidedBundle()` —— 引擎自带（core / hidden）的 bundle 不在 `dependencies` 里是常态，不能被判成"悬空声明"（真机实测踩过）；
- 3080 侧 `mergeProfileOnlyBundles()`：把清单里有、loader 没有的名字补成**只读行**（`enabled:false` + 明确理由 + 指向 3081 去启用），并标出 `dangling:`（声明了但没装，引擎加载会报错）；
- 3081 侧 `classifyProfileBundles()`：三态 `enabled / disabled / dangling` + 与 3080 相同的 `section`（core / builtin / user）；
- 兜底页补徽章（核心 / 引擎内置 / 用户 / 未启用 / 声明未安装）与说明文案。

> 完整发布说明：[`docs/releases/1.1.0-desktop.3.md`](docs/releases/1.1.0-desktop.3.md)

## [0.7.2]

> 修复：禁用 mod 时设置画面崩坏/页面重置（陈年 UI bug）+ 启动器 stdio 崩溃。

### Fixed · 修复

- **UI：禁用 mod 后画面崩坏、页面重置到右上角**（陈年 bug，禁用功能本身正常）
- 根因（双路分析确认，见 `BUG_ANALYSIS_UI.md` / `BUG_ANALYSIS_STATE.md`）：
- `run()` 更新快照触发全量重渲染后**无滚动位置保存/恢复** → 页面跳回顶部
- `useMemo` 全依赖 `state` 引用 → 每次操作全量重算分组/统计/卡片映射
- 修复（`src/client.jsx`，最小侵入）：
- `run()` 操作前保存 `window.scrollY`，`setState` 后与 `catch` 中用 `requestAnimationFrame` 恢复滚动位置（带 `typeof` 守卫，SSR 安全）
- `sections` / `originCounts` / `cardForEntry` / `updatable` 的 `useMemo` 依赖从 `[state]` 收紧为 `[state.snapshot?.entries]`
- 不改变：禁用功能、折叠/分组/搜索、ConfigCardBoundary 生命周期
- **启动器 stdio 崩溃**（`lib/enginectl.mjs`）：`spawn` 的 `stdio` 传 `WriteStream` 对象（fd 为 null）导致 `The argument 'stdio' is invalid`、引擎无法拉起
- 修复：改用 `openSync()` 数字 fd（`stdio: ["ignore", fd, fd]`），已实测 spawn 成功

> 完整发布说明：[`docs/releases/RELEASE_NOTES_0.7.2.md`](docs/releases/RELEASE_NOTES_0.7.2.md)

## [0.7.1]

> v0.7.0 的修订版：移除 open-boot 的 `--front` 3080 端口接管模式（端口争抢/keep-alive 竞态导致引导页无限循环），统一为稳定的 3081 独立入口。

### Changed · 变更

- `bin/rescue-daemon.mjs` — **独立救砖守护**（3081）：自包含中文救援页 + verify/fix/start/stop/status API，不依赖主引擎 — `node bin/rescue-daemon.mjs --profile <dir>`
- `bin/open-boot.mjs` — **网页启动入口**（3081）：打开 `http://127.0.0.1:3081/` → 自动 自检→修复→启动 → 跳转 3080。设为浏览器主页即"打开即启动"，无端口争抢 — `node bin/open-boot.mjs --profile <dir>`
- `bin/dsh-boot.mjs` / `.cmd` — **Steam 式启动序列**：verify → 自动隔离坏插件 → 启动 → 健康等待；`--repair-only`；退出码 0/1/2 — 双击 `dsh-boot.cmd`
- `lib/preflight.mjs`：standalone 自检/修复（bundle 解析性 + patch 可解析性；坏 bundle 以 `disabled:true` 写入 patch 可逆隔离；损坏补丁备份后重建）——与 host 内 `verifyProfile/fixProfile` 同源
- `lib/enginectl.mjs`：引擎探测/拉起/停止/PID 管理公共模块

### Fixed · 修复

- **移除 open-boot `--front` 3080 接管**：该模式在引擎拉起期间会重新抢占 3080（`server.close()` 被浏览器 keep-alive 连接阻塞导致 boot 不触发、引导页无限循环）。保留 3081 独立入口（无端口争抢，稳定）
- **waitFor 状态判断**：`(entry.disabled ?? false) !== enabled`（undefined 场景与原逻辑等价，可读性重构）
- **log() ESM 化**：`require('fs')` → 导入的 `appendFileSync`（修复 HOST-REQUIRE 契约违规）
- **packageInfoOf 补 try-catch**；**engines 降至 ≥18**；**依赖维持 peerDependencies**
- **`files` 增加 `bin/`**（救砖工具进包）
- `dsh-web-start.ps1`：陈旧 PID 误判修复（web.pid 指向 svchost 等非 node 进程时不再拒绝启动）；移除 watchdog 循环启动
- `dsh-web-rescue.ps1`：yaml fallback 误判修复（注释开头的合法 patch 不再被判损坏）

> 完整发布说明：[`docs/releases/RELEASE_NOTES_0.7.1.md`](docs/releases/RELEASE_NOTES_0.7.1.md)

## [0.7.0]

> 主引擎启动失败时，`/rescue`（由主引擎注册）会随之瘫痪。v0.7.0 把救砖能力剥离为独立于主进程的工具链（零新依赖，纯 Node + 已有 yaml）：

### Added · 新增

- `bin/rescue-daemon.mjs` — **独立救砖守护**（端口 3081）：自包含中文救援页 + verify/fix/start/stop/status API，不依赖主引擎 — `node bin/rescue-daemon.mjs --profile <dir>`
- `bin/open-boot.mjs` — **浏览器访问即自检启动**：普通模式监听 3081（打开即 verify→fix→start→跳转 3080）；`--front` 常驻模式在引擎挂时接管 3080 端口，浏览器打开 3080 即触发自动拉起 — `node bin/open-boot.mjs --front`
- `bin/dsh-boot.mjs` / `.cmd` — **Steam 式启动序列**：verify → 自动隔离坏插件 → 启动 → 健康等待；`--repair-only` 供外部调用；退出码 0/1/2 — 双击 `dsh-boot.cmd` 或 `node bin/dsh-boot.mjs`
- `lib/preflight.mjs`：standalone 自检/修复（bundle 解析性 + patch 可解析性；坏 bundle 以 `disabled:true` 写入 patch 隔离，可逆；损坏补丁备份后重建）——与 host 内 `verifyProfile/fixProfile` 同源逻辑
- `lib/enginectl.mjs`：引擎探测/拉起/停止/PID 管理公共模块

### Fixed · 修复

- **waitFor 状态判断**：改为 `(entry.disabled ?? false) !== enabled`（对 undefined 场景与原逻辑完全等价，可读性重构）
- **log() ESM 化**：`require('fs')` → 导入的 `appendFileSync`（修复 HOST-REQUIRE 契约违规）
- **packageInfoOf 补 try-catch**：manifest 解析失败不再抛异常
- **Node 版本要求降至 ≥18**（engines 更新，无依赖硬性要求）
- **依赖管理**：维持 peerDependencies（避免 pnpm 双实例）
- **打包修复**：`files` 增加 `bin/`（否则救砖工具进不了安装包）
- `dsh-web-start.ps1`：**陈旧 PID 误判修复**——web.pid 指向 svchost 等非 node 进程时不再误判"已运行"而拒绝启动（此前导致桌面快捷方式双击无效）；同时移除 watchdog 循环启动逻辑（看门狗由 open-boot `--front` 常驻替代）
- `dsh-web-rescue.ps1`：**yaml fallback 误判修复**——以注释开头的合法 cordis.patch.yml 不再被误判为损坏

> 完整发布说明：[`docs/releases/RELEASE_NOTES_0.7.0.md`](docs/releases/RELEASE_NOTES_0.7.0.md)
