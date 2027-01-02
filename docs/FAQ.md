# 常见问题与排错（docs/FAQ.md）

> **状态注记（2027-01-02）**：1.3.2 正式版已发布到 npm `latest`。下文仍出现的 r2/r4/r5、最终候选、`latest = 1.3.1` 或「已跑 L1」等为该正式版发布前的历史候选记录，非当前通道状态；当前 `latest=1.3.2`、`next=1.3.2-rc.3`、`desktop=1.2.3-desktop.1`（以 registry 为准）。

> 适用版本：**dsh-drydock 1.3.2**（**正式版 1.3.2（2027-01-02 发布；当前 `latest`）**；`next` = 1.3.2-rc.3、`desktop` = 1.2.3-desktop.1；实测宿主 0.2.2-rc.5 与 0.3.0-rc.2 / 0.3.0-rc.5 web；桌面委托后端、rc.3 新增能力均在 0.3.0-rc.5 隔离实测；真实 Electron 关键路径验收了 5 个独立配置页入口与卸载影响预览后取消，未逐项人工点击全部写操作）。1.3.2 相对 rc.3 的增量（issue #28/#29 修复、Web bundle 卡片 / 折叠菜单、卸载隔离预演与 A/B/C 三项修复）已在最终源码通过回归与隔离实测；下列 r2/r4/r5 数字仅保留为历史候选记录；隔离实测发现并修复卸载预演误传 install-only 参数，**过渡候选 r2（其后收紧 A/B 两边界，已非最终） 全量 `npm test` 102 段 EXIT=0（321s，21:11:08–约 21:16:29，全链到底），真实浏览器 demo PASS（585 全文、三行裁剪、展开收起、复位），r2 官方隔离验收 PASS 25/25、gate-check ok=true（过渡候选证据，非最终）；r4 定向 `test-mod-cards-ui` 111/111、`test-mod-cards` 16/16、`test-mod-bundle-owners` 10/10、`test-launcher-identity` 12/12 通过（r5 仅 README 文本更新、代码相同）；r4 全量 `npm test` 103 段 EXIT=0（286s，2027-01-01 16:00:39–16:05:26，5858 行，全链到底；r5 仅 README 文本更新、代码/测试字节相同）；r5 最终候选 855491 B / 86 files / SHA-256 `012D3CF6…` 已完成本地验收（未安装到 live 3081）**。通道口径：`latest` = **1.3.2**（正式版，2027-01-02 发布；含 0.3 适配、INI 策略/能力分流与 1.3.2 新功能）、`next` = **1.3.2-rc.3**（已发布；新增官方可选包管理入口 / 桌面操作历史与一键撤销 / 桌面场景方案；上一预发布为 1.3.2-rc.2）、桌面通道 `desktop` = **1.2.3-desktop.1**（不含 0.3；自更新跟核心 `latest`）。安装细节见 [INSTALL.md](INSTALL.md)；升级 0.3 先看下方「0.3 升级前检查清单」；救援见 [RESCUE.md](RESCUE.md)；安全口径见 [SECURITY.md](SECURITY.md)。**INI 策略、桌面能力分流与诊断 CLI 见 [策略与配置.md](策略与配置.md)。**

## 一、安装与升级

| 现象 | 原因与解决 |
| --- | --- |
| 装完界面还是旧的 / 新页面不出现 | 客户端 bundle 在引擎**启动时**加载：**必须重启 `dsh web`**（或让启动器重新拉起引擎） |
| 装了 1.1.4 但还是旧版本 | ① 没重启；② 24 小时冷静期（`minimumReleaseAge`）把不带版本号的 add 解析到旧版——**显式写 `dsh-drydock@1.1.4`**，或把版本加入 profile `pnpm-workspace.yaml` 的 `minimumReleaseAgeExclude` |
| `dsh plugin add` 报 "Already up to date" 不更新 | pnpm 按版本号缓存 tarball：**修改后必须升版本号**再 add |
| 从 `dsh-plugin-manager-pro` 升级后两个入口都在 | 旧包没移除干净：`dsh plugin --profile web remove dsh-plugin-manager-pro` 后再 `dsh web`；同一 profile 只保留一个插件管理器 |
| 还在 0.9.1 之前的旧包（含 `0.9.1-rc2`） | 已淘汰（供应链风险 / Node < 22.14 加载即崩，npm 已挂强化弃用提示）：`dsh plugin --profile web remove dsh-plugin-manager-pro && dsh plugin --profile web add dsh-drydock@^1.1.4` |
| 装的是 1.1.1 / 1.1.2 | 这两个版本带**自更新链路缺陷**（`--fetch` 假失败 / 装完重启必抛错），npm 已 deprecate：请升级到 **1.1.4**（`dsh plugin --profile web add dsh-drydock@1.1.4` + 重启引擎） |
| 在 profile 里 `npm install` 报 `ERESOLVE` | 不要在 profile 里用 npm 装；用 `dsh plugin --profile web add`（pnpm 复用引擎自带的 `@deepseek-ai/*`），详见 [INSTALL.md](INSTALL.md) §2 |
| 刚发版装不到 | pnpm 24 小时冷静期，见上；或改用离线 tgz |
| 卸载后自启 / 守护还在 | `npx dsh-drydock --uninstall-autostart`，必要时 `npx dsh-drydock --uninstall`（退出码 2 = 归属未确认，不动任何进程） |

## 一之二、DSH 0.3 升级前检查清单

> 适用：准备把 DSH 引擎从 0.2.x 升到 **0.3.0-rc.1 ~ 0.3.0-rc.5**（web 形态实测 0.3.0-rc.2 与 0.3.0-rc.5，rc.1 未单独实测）的用户。**顺序：先装 drydock 适配版，再升引擎**——反过来 0.3 宿主会因 `engines.dsh` 不满足而跳过整个 drydock bundle（连它的 patch 一起）。

1. **先把 Node 升到位**：DSH 0.3 要求 Node `^24.22.3 || >=26.13.1`（本包 `engines.node` 仍是 `>=22.12.0`）。
2. **备份 `~/.dsh`**（profile、配置与凭据都在里面）。
3. **装 drydock 的 0.3 适配版**：`dsh plugin --profile web add dsh-drydock@1.3.0`（正式版 `latest` 已含 0.3 适配；显式版本号不受 24 小时冷静期影响；也可用 `dsh-drydock@next`）。**1.2.x（含 1.2.6）不含 0.3**（`engines.dsh` 上界仍 `<0.3.0-0`）；也不要对 1.2.x 用 `compatibility.json` / `dsh plugin --profile web allow-version` 强行豁免当作已适配。
4. **再升 DSH 引擎**：1.3.0 的 `engines.dsh` 区间为 `>=0.1.7-rc.2 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0`，覆盖 0.3.0-rc.1 起。

**实测范围（只写已验证的）**：0.3 适配在 **0.3.0-rc.2 与 0.3.0-rc.5 的 web 形态**做过隔离 canary 实测（rc.5：drydock 1.3.0 候选未豁免 add 成功、动态断言 pass、`/?token` 登录后 200、`/rescue` 未登录 401 → 带 `dsh-auth-*` cookie 200、`client.js` 200；snapshot 与 16 条只读 RPC 全部 `200 ok:true`；rc.5 与 rc.2 的官方 bundle 清单逐项一致）；旧版 **0.2.2-rc.5 web** 仍兼容。0.3.0-rc.1 按用户反馈纳入 `engines.dsh` 与复核行区间（`>=0.3.0-rc.1`），但**未单独实测**。**未覆盖**：0.2.2-rc.5 桌面、0.3 桌面真实 Electron 窗口、0.3.0-rc.1、0.3 稳定版、0.3.0-rc.5 之外未逐一实测的 rc。0.3 桌面形态自 1.3.2-rc.1 起经官方 `pluginManager` 委托：0.3.0-rc.5 桌面隔离实测覆盖委托后端与 rc.2 的包安装（`inspectInstall` accepted → `installBundle` 真实安装 `dsh-whale-widget@0.4.3` → `uninstallPackages` removed → 恢复逐字节一致）、`fixProfile`（注入不存在的 bundle → verify ok）、rc.2 时 `marketSearch` / `scenarioSave` 被拒 `later`（rc.3 起 `scenarioSave` 在桌面 delegated 放行，`marketSearch` 仍被拒）、锁文件存在时 `policyStatus` read-only / `locked` 且 `setEnabled` 被拒 `locked`；**rc.3 新增的桌面官方可选包管理、操作历史 / 一键撤销、场景方案已在 0.3.0-rc.5 隔离桌面环境实测**（官方可选包启停→撤销；安装→撤销；启停→撤销；场景预览/应用/更新/删除/撤销；卸载→撤销重装；锁下场景与撤销均拒；隔离 home 清单最终逐字节恢复），真实 Electron 窗口人工验收未做；真实 Electron 人工点击、桌面自更新 `updateBundle` 的正向真实网络路径（仅夹具）、`pendingBuilds` 批准重试与中途取消的真实成功路径（取消链路由夹具补测）未测。

**升级后 drydock 不见了 / 引擎起不来**：先开 **3081** `http://127.0.0.1:3081/`（独立进程，0.3 下仍可用）→ 自检 → 修复 → 启动；0.3 的 3080 `/rescue` 需先登录引擎（未登录 401，带 `dsh-auth-*` cookie 后 200）；看 `<DSH_HOME>/logs/web.log`，或跑 `npx dsh-drydock-doctor` 离线诊断。兼容复核表见 [COMPATIBILITY.md](COMPATIBILITY.md) §二。

## 二、使用与界面

| 现象 | 原因与解决 |
| --- | --- |
| 启停插件后列表状态没变 | 引擎在启动时套用条目：配置已写入，**重启引擎后生效**（界面会在需要重启时提示） |
| **3081 禁用/启用后，3080 的列表里找不到/多出来** | 3080 与 3081 兜底页**共用同一个 profile**，而引擎**只在启动时**读配置（dsh 引擎没有文件监听）。所以：① 任何一页的开关都要**重启引擎**才收敛；② 每次启动前会跟"上次成功启动"比对配置，有变化会写进日志并在 3081 兜底页顶部显示「与上次启动相比的配置变更」（区分"管理台改的"与"未经管理台的改动"）；③ 两页的成员与分区现在同源：3080 也会把"装了但没启用"的插件显示成只读行，并指向 3081 去启用 |
| 列表分区和我认知的不一样 | 1.0 起按来源三分区（核心组件 / 引擎内置组件 / 用户插件）；「推荐」只是行内标签，不再是分区 |
| 想禁用管理器自己 | 3080 界面内**不可自禁**：去 `http://127.0.0.1:3081/plugins`（独立于引擎存活）或用 `dsh plugin remove`；3080 内允许的是**卸载**（额外警告路径，自动清理自启） |
| 桌面版（delegated）怎么装插件 | 进桌面侧边栏 drydock 自有的「插件管理」入口 →「安装插件」区：输入 npm 包名 / 本地 tgz 或目录路径 / Git 地址 →「检查」（`inspectInstall`，只读）→ 检查通过才可「安装」。实际由官方 `pluginManager.installBundle` 执行（drydock 不跑 pnpm、不直接改 profile 清单）；`./`、`../` 与 `file:` / `link:` 后的相对路径相对当前 profile 目录（典型 `~/.dsh/profiles/desktop`）解析，建议填写绝对路径；盘符 / 绝对路径原样使用。若官方返回待批准的 pnpm 构建脚本，界面会列出脚本，需你显式点「允许这些脚本并重试」（不会自动批准）；安装中可取消（`cancelInstall`）。官方写锁（`package.json.lock`）存在时只读拒绝；结果可能是 installed / restart-required（需重启）/ failed / cancelled |
| 桌面版（delegated）自更新怎么走 | 1.3.2-rc.2 起 `selfUpdate` 开放：「预演并更新」仍在隔离环境预演并暂存（`selfUpdatePrepare` → CLI `--fetch`），点「安装并重启」则改走官方 `updateBundle('dsh-drydock', 目标版本)`（不再跑 CLI `--now`）。**仅 registry 来源的 bundle 可更新**；本地 tgz 装的 drydock 请到官方插件页重新安装。失败由官方自动尝试恢复旧版并保留 pending；桌面自更新查核心 `latest`（1.3.x 起），不是旧 `desktop` 通道 |
| 桌面版点「安全修复 / 隔离失败条目 / 重启」会写文件或重启 Electron 吗 | 不会直接写文件、不 spawn pnpm、不杀/拉 Electron。`fixProfile` 只对坏 bundle 经官方 `setBundleEnabled(name,false)` 停用；`cordis.patch.yml` 损坏时只给人工指引（退出应用后 `dsh-drydock-boot --repair-only`），不改文件。`repairHarness` 只经官方 `setPluginEnabled(name,false)` 停用失败条目（保护集不动）。`restartHarness` 只返回手动重启指引：从系统托盘退出后重开 DSH 桌面版。自动隔离开关、下载目录、`setRescueConfig` 仍不开放 |
| 桌面版怎么用场景方案 / 会直接写 profile 吗 | 1.3.2-rc.3 起桌面 delegated 委托面板新增「操作与场景」页签（复用 Web 同款组件）：保存/更新/删除只写 drydock 侧车；预览只读展示将变更的条目，确认应用后逐条经官方 `pluginManager.setPluginEnabled` 执行（不直接写 profile），受保护 / 不可寻址条目跳过并给原因，官方返回 `restart-required` 时提示重启，成功变更记入可撤销历史。`scenarios=off`、`packages=off`、锁或 manager 不可用时拒绝；市场仍不开放（`market` 为 `later`） |
| 桌面版怎么撤销启停 / 安装 / 卸载 / 更新 | 1.3.2-rc.3 起「操作与场景」页签展示操作历史，可一键撤销可逆步骤：经官方 `pluginManager` 恢复启停 / 隔离 / 官方 bundle 开关，撤销安装时移除刚装包、撤销卸载时按原 spec / 精确版本重装、可靠时回退更新；只记录官方成功且确有改变的操作，未知 / 已撤销的安全返回；版本豁免不自动重授；不直接写 profile、不 spawn pnpm |
| 桌面版「官方可选包」页签与官方「插件」页差在哪 | 1.3.2-rc.3 起 drydock 委托面板新增「官方可选包」页签，复用 Web 同款组件与官方清单 / 宿主缓存，启停经官方 `officialSetBundleEnabled`、版本豁免经 `officialSetVersionExemption`；drydock 不接管官方 `plugins` id/key，官方「插件」页保留，两处并存；版本豁免变更只记历史、撤销不自动重授 |
| 第三方插件没有 ⚙ 配置入口 | 它尚未注册 `plugins.row.config` 槽位（或还没适配 0.1.7 的 slots）——请向插件作者反馈；未注册槽位不会出现空按钮 |
| 浏览器报 `waiting for service: remote.xxx` | inject 只放**本插件依赖的服务**（当前为 `@deepseek-ai/dsh-client-ui-renderer` / `dsh-client-ui-settings` / `dsh-client-locale` / `dsh-api-gateway`）；**不能**把自身挂载的 remote / slot 写进 inject（会死锁在等自己） |
| 卸载时提示要重启 / 文件被占用（EBUSY） | 引擎运行中且目标启用时拒绝硬删：先禁用 → 重启引擎 → 再操作；Windows 文件锁残留登记 `pendingRemovals`，下次启动自动清理 |
| 卸载后提示「未知」 | `pnpm remove` 超时或进程状态不明时**不盲目回滚**（避免把半删状态变成更坏状态），请人工确认结果 |
| 卸载要先做「隔离预演」/ 确认按钮是灰的 | 1.3.2 起，Web 与桌面委托的卸载都有硬闸门：先在隔离环境按**同一移除计划（含级联展开）**装依赖 → `dsh plugin remove` → 校验 → 启隔离引擎到就绪，通过才启用确认；通过记录有效 10 分钟，重启宿主后需重做。旧宿主缺该 RPC 时显示「不支持」并禁用确认，不静默直接卸载。管理器自身（`dsh-drydock`）不走预演，仍走原路径 |
| 场景应用后没变化 | 场景只改启停状态，同样可能要**重启引擎**生效；应用前会展示变更预览。1.3.2-rc.3 起桌面 delegated 下保存/更新/删除只写侧车，应用先只读 dry-run 预览，确认后经官方 `setPluginEnabled` 执行并记可撤销历史，受保护 / 不可寻址条目跳过并给原因，官方返回 `restart-required` 时提示重启 |

## 三、引擎起不来 / 插件把引擎打挂

| 现象 | 原因与解决 |
| --- | --- |
| 引擎起不来（坏 bundle 进了 `package.json`） | 开 `http://127.0.0.1:3081/` → 自检 → 修复 → 启动；或 `npx dsh-drydock-boot --repair-only`；再不行 `npx dsh-drydock-rescue` 用 3082 备份救援 |
| 插件被禁用到界面起不来 | 开 `http://127.0.0.1:3081/plugins` 直接 toggle（不依赖引擎） |
| 某个插件把引擎打挂 | 3081 `/plugins` → mod 体检 verdict（ok / suspect / broken）→ 禁用观察或卸载 |
| 不知道 3080/3081/3082/4081 状态 | `npx dsh-drydock --status`（追加 `health.log` 留痕）；端口属于别人会报告占用 pid |
| 3081 打不开 / 端口被占 | 端口属于别的进程：`--status` 报告 pid；杀掉或改 `--port` 并同步更新浏览器主页（工具**绝不**静默换端口） |
| 3081 给不出带 token 的入口链接 | 启动器拉起的引擎会把 token 行写进 `<DSH_HOME>/logs/web.log`；手工/其他路径启动的不会。升级到含修复的版本后，`/rescue` 重启引擎一次即可恢复 |
| 3080 `/rescue` 地址栏直开报 403 | 引擎内救援路由经宿主准入（无来源顶层导航被拒）：请从应用内（救援球 / 插件页）进入，或用 3081 的独立救援页。桌面版请点击救援球打开官方右侧栏「快速检查与修复」卡片（右侧栏不可用回退 3081 控制台）；`/rescue` 不再作为桌面主入口（仍可直达应急） |
| 桌面版自检报官方 experimental bundle 不可解析 | 1.3.0-rc.3 及更早在官方桌面 0.2.2-rc.5 上会把引擎内置的 `@deepseek-ai/dsh-experimental-plugin-market-bundle` 与 `@deepseek-ai/dsh-experimental-forge-bundle` 误报为「包未安装或未声明 dsh.bundle」——preflight 未扫描 `app.asar/dsh/node_modules` 的已知误报。**已在 1.3.0 正式版修复**：preflight 与 index 的 bundle 解析统一补扫桌面宿主 resources（loose 与 `app.asar` 归档内 `dsh/node_modules`、`node_modules`）；rc.3 及更早请**不要隔离/禁用**这两个官方 bundle（引擎实际可启动），升级到 1.3.0 即可。详见 [releases/1.3.0.md](releases/1.3.0.md) |
| 桌面版点 mod 体检拒绝访问 | 桌面形态不自启 3081/3082；右侧栏的 mod 体检链接回退 `http://127.0.0.1:3081/plugins#health`，当前会连接失败。可手动启动 3081 控制台，或等待后续按桌面能力隐藏/内置化 |
| 走开一段时间回来，引擎没了（但 3081 还活着） | 1.1.0 起常驻守护有**引擎看门狗**：连续 2 次健康探测失败（约 2 分钟）就按「重启引擎」同一条直达路径自动拉起；若你之前点过「停止引擎」，它不会动手。看 `/api/status` 的 `watchdog` 字段（意图 / 掉线起点 / 自动拉起次数）或 3081 `/plugins` 的引擎状态行 |
| 3081 页面能开但一直转圈 / 显示异常 | 旧版本在"启动器自己卡死但仍占着 3081 端口"时会永远判成"外人占用"。1.1.0 起：占用者与 pid 文件一致且是 node → 等 15 s 仍不通就回收重拉；真正的别的进程仍只报告不动手 |
| 点「启动」不行、点「重启」才行 | 1.1.0 已对齐：可见启动窗口超时后会回退到「重启引擎」用的直达启动路径，两条路能力一致 |

## 四、更新与下载

| 现象 | 原因与解决 |
| --- | --- |
| 更新看不到最新版 | registry 是权威源：权威源给出版本时只在权威源之间取最高；自定义源默认只兜底（`authoritative: false`）。内网源要独立裁决需显式 `authoritative: true`，明文源还需 `allowInsecure: true` |
| 自定义 `http://` 源没有生效 | 默认「明文 · 仅兜底」：既要有 `authoritative: true`，也要有 `allowInsecure: true`，否则自动降级并把原因写进可读 note |
| 普通包被推了 RC | 只有 `@deepseek-ai/*` 走 `next` 轨道；其余包只取 `latest`，`latest` 是预发布时视为无可用版本 |
| P2P 磁力链接无法下载 | 安装 aria2c（自动启用）或 webtorrent，或用 NDM / 比特彗星手动导入 |
| 下载目录里放了 tgz 但不自动安装 | 必须对上**来源记录 provenance**（包名 + 版本 + 来源 + 摘要，7 天有效）：不是本管理器生成的下载链接会写 `.failed` 拒绝；确认可信后删 `.failed` 重试 |
| 回执说「未校验」 | 只有内容摘要（integrity / shasum）才算已校验，字节数不算；无摘要的下载默认拒绝，`security.unverifiedDownloads: allow` 放行时会明说未校验 |

## 五、安全相关疑问

| 疑问 | 回答 |
| --- | --- |
| 第三方网页能触发启动 / 停止吗？ | 不能：写接口要**同源 `Origin`**（同主机同端口，绝不由 `Host`/`Referer` 推导）+ **每进程随机令牌**（`X-DSH-PM-Token`，进程内不轮换、不落盘、不写日志），且有单飞闸门（403 / 401 / 409）。见 [SECURITY.md](SECURITY.md) §4 |
| 它会把我的数据传出去吗？ | 不会：没有账号、没有云端、没有遥测；只查询你配置的更新源。见 [SECURITY.md](SECURITY.md) §1 |
| 读得到我的 API Key 吗？ | 读不到：`lib/` 里没有读取 `settings.yaml` / `.credentials.yaml` 的代码路径。唯一只读扫描是 `lib/active-turn.mjs`：只提取 `<DSH_HOME>/sessions/**` 会话日志的 turn 起止 / `seq` / `time` 元数据，不保留消息正文、不写入文件、不外传；读不到或解不开 → `unknown`（fail-closed，不当作空闲）。见 [SECURITY.md](SECURITY.md) §1 |
| 远程打开同一个 owner 会话，能卸载 / 重启 / 更新吗？ | 本版破坏性 RPC 与只读 RPC 同属 `pluginManagerPro` 的 owner 授权域：**owner 会话 = 信任边界**，客户端有二次确认，但没有额外的本机来源约束或短期确认令牌（残余风险）。见 [SECURITY.md](SECURITY.md) §5 |
| GET 接口不校验令牌，会泄露本机路径吗？ | 3081 `/api/status` 与经它转发的 `/rescue\|/preview/api/*`、3082 自身的 `/api/status\|verify` 等 JSON 响应会把 profile / home / 备份目录 / cwd 等绝对路径替换成 `<profile>` 等占位符；HTML 救援页与恢复确认弹窗仍显示真实备份目录与将执行的 `rescue.mjs` 路径（C-03 需要）。见 [SECURITY.md](SECURITY.md) §4 |
| 救援页会被注入脚本吗？ | 3081 `/rescue`、`/preview` 与 3082 救援页每请求随机 nonce，HTTP 头与页面 `<meta>` CSP 同一策略（不再有 `script-src 'unsafe-inline'`），页面无内联事件、动态文本用 `textContent`；3081 `/`、`/plugins` 仍保留 `unsafe-inline`；引擎内 3080 `/rescue` 本轮未收紧（残余，经宿主准入）。见 [SECURITY.md](SECURITY.md) §4.2、§5 |
| 备份恢复会自动运行外部脚本吗？ | 只自动执行已 pin 且 SHA-256 匹配的 `rescue.mjs`（当前用户权限、用 `node` 直接执行，不经 `cmd`）；`点我恢复.bat` 永不自动执行，只显示路径供手动确认。pin 只能在本机终端用 `node bin/rescue-daemon.mjs --trust-backup <dir>` / `--untrust-backup` / `--list-backup-trust` 管理，救援页不提供一键授权。见 [SECURITY.md](SECURITY.md) §4.6 |
| 下载的包怎么保证没被篡改？ | 摘要校验 + 重定向逐跳明文检测 + provenance 来源记录；但只有摘要没有签名，挡不住恶意发布者（见 [SECURITY.md](SECURITY.md) §5） |

## 六、性能与延迟（1.1.5 实测口径）

> 数据来源：2026-12-02 真实 3080 + 真浏览器、长会话 6.62MB 下复测（1.1.3 vs 1.1.4）；
> 1.1.5 的「官方内置」页数据路径改动用宿主缓存微基准 + 隔离引擎验证（复核记录见 [releases/1.1.5.md](releases/1.1.5.md)）。
> 1.1.4 优化了「管理器自身」状态读取与列表渲染；1.1.5 把「官方内置」清单**搬到宿主侧缓存**，
> 于是 1.1.4 里「每次切过去 ~0.7s」这个引擎侧慢点不再出现在 UI 路径上。

| 现象 | 原因与解决 |
| --- | --- |
| 重启引擎后**第一次**打开插件管理页要等几秒 | 正常：页面/客户端模块冷启动 + 引擎刚重启（文件缓存/JIT 冷）。A3 的「启动 3 秒后预热」会预热 drydock 自己的插件快照；**1.1.5** 起还会在启动后约 5 秒预热一次**官方清单**，所以「第一次点官方内置」通常也命中缓存。建议重启后等 3–5 秒再打开 |
| 「官方内置」页以前每次要 ~0.7s，现在呢 | **1.1.5 已修 UI 路径**：清单改由宿主缓存提供（`lib/official-cache.mjs`，TTL 60s + 写操作失效 + 启动预热）。缓存命中读实测 **0.16ms（中位）/ 0.44ms（P95）**，对比引擎 `listBundles()` **~650ms/次**（它每次同步重建 100+ 包清单，引擎侧仍无缓存）。页面上有「宿主缓存 · 更新于 HH:MM:SS」提示与「刷新」按钮；刷新失败会保留上次成功的数据并显示原因。根治（引擎加 TTL 缓存）仍需上游改动 |
| 「全部插件」页比以前快了吗 | 是。1.1.4 把自更新状态改成**进程内读取**：「全部插件」→「管理器自身」卡片从 **253–305ms 降到 60–68ms** |
| 展开列表后为什么每个分区只显示 80 行 / 行数比条目总数少 | 1.1.4 的分区渐进渲染（A4）：每区首屏 80 行，滚动到接近底部自动续 80 行，或点「显示更多（剩余 N）」；搜索 / 来源筛选变化会重置窗口。收益：344 行全展开的 DOM 从 7,355 节点降到约 1,700（实测 216 行 → 95 li / 93 行） |
| 「预演并更新」要等多久 / 会不会影响正在用的引擎 | 点「管理器自身」卡片的 **预演并更新…** 会开弹窗，先在**隔离 `DSH_HOME`（系统临时目录）+ 临时端口**里把目标版本装一遍、起一遍，跑完即清理，**全程不碰 3080/3081**。本机实测预演全程 **12–20 秒**（本地 tgz 约 12–20s；registry 装包再加下载时间），默认预算 180 秒（全环境策略放宽到 6 分钟）。**弹窗里通过才出现「安装并重启」**；失败只给原因 + 日志 + 重试，不出现安装按钮；桌面 delegated 下 1.3.2-rc.2 起可经官方 `updateBundle` 更新（按钮可见；仅 registry 来源，本地 tgz 只给重装指引） |
| 「预演当前版本」为什么不会再切回会话了 | 1.1.6 及更早的**根因**：预演只隔离了 `DSH_HOME`，没隔离 pnpm store —— 同一版本在两个 profile 里硬链接到同一个 inode，预演 link/unlink 会改真实 profile 里 `lib/client.js` 的 ctime；DSH 客户端 HMR 用 mtime+ctime+size 算 bundle rev，于是重载 drydock 客户端，布局把当前面板清空、界面回到会话。**1.1.7 修法**：预演固定带 `--config.store-dir=<隔离 DSH_HOME>/pnpm-store`（并补 `minimumReleaseAge=0`），真实 profile 一个字节、一个 ctime 都不动；客户端另有「被 HMR 换掉后把插件管理页选回来」的兜底 |
| 「更新前预演」怎么选 | 顶部「预演并更新全部」旁的**预演策略**（持久化在侧车）：`逐个独立` = 每个插件各自一个隔离环境，部分失败只更新通过的；`组合（本批）` = 本批待更新插件放同一个隔离环境（默认）；`全环境（全部插件）` = 整份插件集（含未更新插件）+ 本批目标版本一起装、一起起。三种都要**预演通过才更新**；「检查更新」不再直接更新 |
| 升级/重启大概断多久 | 本机隔离引擎基线（n=3，Windows 10 / Node 24）：**停机中位 11.7s**（9.5–11.7s），其中停止本身 98–197ms，几乎全在「重新拉起 + 就绪」。见 [bench/停机预算基线-2026-12-03.md](bench/停机预算基线-2026-12-03.md)；n=3 只作量级参考，不是 SLA |
| 切到很长的会话（几 MB）要多久 | 一般 **0.2–0.4s**（会话投影缓存已热）；很久没打开的 V3 会话首次会做**惰性迁移**（生成 V4 日志、原文件保留），属正常。会话越长、消息越多越慢；长期建议重要长任务结束后新开会话，旧会话留档 |
| 引擎占用高 / 越用越卡 | 先看 `~/.dsh/sessions` 体积（常见 100+ 文件、150MB+）与常驻重插件；可归档旧会话、少挂常驻插件，也**不要反复关掉 3080 标签页**（每次都要重新加载客户端 bundle） |

更多「现象 → 入口」速查见 [RESCUE.md](RESCUE.md) §4 与 [LAUNCHER.md](LAUNCHER.md) 的排错表。
