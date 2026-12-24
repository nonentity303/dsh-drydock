# 安装 / 更新 / 卸载 / 回退（docs/INSTALL.md）

> 适用版本：**dsh-drydock 1.3.0**（web 正式版 / `latest` 通道，含 0.3 适配；桌面通道预览 **1.2.3-desktop.1**，不含 0.3）。安装方式与命令保持不变；版本号以 `package.json` 与 npm 的 dist-tags 为准（`npm view dsh-drydock dist-tags`）。
> 环境要求与兼容矩阵见 [COMPATIBILITY.md](COMPATIBILITY.md)；权限与数据范围见 [SECURITY.md](SECURITY.md)。
>
> ⚠️ **DSH 0.3.0-rc.1 ~ 0.3.0-rc.5 由 drydock 1.3.0（`latest`，`1.3.0-rc.3` 起引入）适配（web 形态实测 0.3.0-rc.2 与 0.3.0-rc.5，rc.1 未单独实测）**：先装 1.3.0，再升引擎；1.2.x（含 1.2.6）的 `engines.dsh` 上界仍是 `<0.3.0-0`，0.3 宿主会跳过整个 bundle（连它的 patch 一起）。DSH 0.3 另要求 Node `^24.22.3 || >=26.13.1`；0.3 桌面形态未测。升级清单见 [FAQ.md](FAQ.md)「0.3 升级前检查清单」。

## 一、推荐方式：用 `dsh plugin` 装进 profile

```sh
# 1) 网页版（正式通道 = npm dist-tag latest；含 DSH 0.3 适配，0.3.0-rc.1 起）——显式版本号，不会被 24 小时冷静期挡住
dsh plugin --profile web add dsh-drydock@1.3.0

# 2) 网页正式通道（latest）当前 = 1.3.0（含 0.3）；发版满 24 小时后可以用 latest
dsh plugin --profile web add dsh-drydock

# 3) 离线 tgz（GitHub Release 页下载对应通道的 v1.3.0 资产，或在自己机器上 npm pack 生成）
dsh plugin --profile web add ./dsh-drydock-1.3.0.tgz

# 4) 回退网页正式版（1.x 之间回退走同一包名，不需要旧包；1.3.0 回退到 1.2.6）
dsh plugin --profile web add dsh-drydock@1.2.6

# 重启 web 生效（客户端 bundle 在引擎启动时加载）
dsh web
```

`<profile>` 默认是 `web`（即 `~/.dsh/profiles/web`）；用 `dsh plugin --help` 可查看本机 `dsh` 支持的全部参数。

### 一之二、桌面版（官方 DSH Desktop，独立 `desktop` profile）

```sh
# 1) 先启动一次桌面版（初始化 desktop profile）→ 从系统托盘完全退出
# 2) 用桌面版自带 CLI 执行（Windows 示例；按实际安装位置调整）
"%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add dsh-drydock@desktop
# 3) 重新打开桌面版（桌面会热应用 profile 变更；改 profile 前先备份 package.json / cordis.patch.yml）
```

- 桌面通道 = npm dist-tag `desktop`（当前 `1.2.3-desktop.1`，预发布）；`@desktop` 解析被 24h 冷静期挡住时，显式写 `@1.2.3-desktop.1`。
- **全局 `dsh` / 引擎 CLI 会拒绝 `--profile desktop`**（`profile "desktop" is managed exclusively by the Electron application`）；也可用桌面版自带插件页/市场安装。
- **GitHub Release 离线包**：桌面通道资产是 `dsh-drydock-1.2.3-desktop.1.tgz`（Release `v1.2.3-desktop.1`，Pre-release），必须用桌面版自带 CLI 装进 `desktop` profile；网页版的 `dsh-drydock-1.3.0.tgz`（或 `1.2.6`）不要装进 `desktop` profile，反之亦然。
- 桌面形态**保留官方插件页**（`cordis.patch.yml` 按 `profileContext.name` 条件化停用官方 `ui-plugin-manager`，只对 web 生效）；drydock 不注册侧边栏/设置入口，仅保留救援球与诊断/救援后端。入口与命令见 [能力总览](能力总览.md) §七。
- **1.3.0 桌面入口与控制面（1.3.0-rc.3 引入）**：点击救援球 🛟 打开官方右侧栏「快速检查与修复」卡片（复用 RescuePanel；右侧栏不可用时回退 3081 外部控制台），`/rescue` 不再是桌面主入口（仍可直达应急）；桌面 profile 下 3081/3082 控制面不启动/停止/重启引擎（409 `desktop-managed`），桌面应用运行中（按进程探测；探测失败按只读保守处理）或 `profiles/desktop/lock` 存在时修复/插件增删改/更新等写操作只读（409 `desktop-locked`），应用完全退出后可离线修复与改插件；只读诊断/verify/preview 保留；web 行为不变。
- ⚠️ **1.3.0 桌面（0.2.2-rc.5 真机实测；0.3 桌面未测）**：rc.3 的两项桌面已知限制——① preflight 误报引擎内置 `@deepseek-ai/dsh-experimental-plugin-market-bundle` / `@deepseek-ai/dsh-experimental-forge-bundle` 不可解析；② 右侧栏 mod 体检入口依赖 3081 而连接失败——**已在 1.3.0 正式版修复**：preflight/index 补扫桌面宿主 `app.asar/dsh/node_modules` 等 resources 路径（不再误报、不隔离官方包）；桌面形态隐藏 mod 体检入口并提示改用面板内「启动前自检 / 运行诊断」。桌面 3081/3082 页面层不再指向 3080 主界面、重启/停止按钮禁用并提示从系统托盘退出重开。详见 [releases/1.3.0.md](releases/1.3.0.md)。
- 桌面端不接管插件页、不自启、不写 `node_modules`；`1.2.3-desktop.1` 仍属桌面通道预发布（C6-③ 真机控制台无同名 slot 报错 / 侧边栏无第二入口待用户复核，复核表 desktop 行未写）。

## 二、为什么必须用 `dsh plugin … add`，不要在 profile 里 `npm install`

- 本包是**引擎插件**，运行时需要引擎自带的 `@deepseek-ai/*`。`dsh plugin add` 底层是 **pnpm**，profile 关闭了 `autoInstallPeers`，会直接复用引擎那份依赖，而不是装第二份。
- 引擎的 `@deepseek-ai/*` 在 npm 上是**预发布版本**（`-rc.*` / `-alpha.*`），版本史很乱（例如 `dsh-home-paths` 的 `latest` 停在 `0.0.1-rc.3`，而引擎实际装的是 `0.1.7-rc.2`）。用 **npm** 装会按 npm 自己的 peer 规则去解析这些预发布区间：不同 npm 版本表现不同——轻则警告，重则直接 `ERESOLVE`。
  - 这是**引擎包的客观情况，不是本插件的缺陷**；本包自己的运行期依赖只有 `yaml` 与 `zod`。
  - 若你的 npm 对预发布 peer 很严格，可加 `--legacy-peer-deps`（仍不推荐在 profile 里用 npm 装本包）。
- 结论：**装进 profile 一律走 `dsh plugin … add`**；`npm install` 只用于本仓库的开发依赖（见 [README.md](README.md) 索引里的「开发与测试」）。

## 三、24 小时冷静期（`minimumReleaseAge`）

pnpm 11 起默认有 24 小时冷静期（`minimumReleaseAge` 默认 1440 分钟）：**当天刚发布**的版本，不带版本号会解析到旧版本。三种处理：

1. **显式写版本号**（最可靠）：`dsh plugin --profile web add dsh-drydock@1.3.0`；
2. 把版本加入 profile 的 `pnpm-workspace.yaml`：

   ```yaml
   minimumReleaseAgeExclude:
     - dsh-drydock@1.3.0
   ```

3. 等满 24 小时后再装 `latest`。

## 四、装完必须重启（客户端 bundle 只在启动时加载）

| 现象 | 原因 | 解决 |
| --- | --- | --- |
| 装完界面还是旧的 / 新页面不出现 | 客户端 bundle 在引擎**启动时**加载 | 重启 `dsh web`（或让 3081 启动器重新拉起引擎） |
| 启停插件后列表状态没变 | 引擎在启动时套用 `cordis.patch.yml` 条目 | 配置已写入，**重启引擎后生效**（界面会提示需要重启） |
| `dsh plugin add` 报 "Already up to date" 不更新 | pnpm 按版本号缓存 tarball | **修改后必须升版本号**再 add |

## 五、装好后的入口

| 入口 | 地址 | 说明 |
| --- | --- | --- |
| 管理台（3080） | `http://127.0.0.1:3080` → 侧边栏「插件管理」 | 接管引擎内置插件页；功能最全的日常入口 |
| 兜底管理页（3081） | `http://127.0.0.1:3081/plugins` | 纯 Node 进程托管，引擎不可用时仍可启停 / 更新 / 卸载 / 体检 / 重启 |
| 启动页（3081） | `http://127.0.0.1:3081/` | 打开即自检 → 修复 → 启动 → 跳转主界面（设为浏览器主页最省心） |
| 救援页（3081） | `http://127.0.0.1:3081/rescue` | verify / fix / start / stop / status |
| 救援球 🛟 | 3080 右下角浮动按钮 | 可拖动换位（位置记忆），设置页损坏时的入口 |

> 引擎内也注册了 `http://127.0.0.1:3080/rescue`，但它经宿主准入（0.2.x：从应用内进入正常、地址栏直开 403；DSH 0.3 改为登录鉴权：未登录 401，登录引擎后带 `dsh-auth-*` cookie 200）。引擎起不来请用 3081。
>
> 桌面版（官方 DSH Desktop）**不注册以上引擎内入口**：官方插件页保留，drydock 以插件行显示；1.3.0 起（1.3.0-rc.3 引入）点击救援球打开官方右侧栏「快速检查与修复」卡片（不可用回退 3081 外部控制台），3081/3082 控制面只读（不启停引擎；应用运行期写操作 409）。桌面入口与命令见 [能力总览](能力总览.md) §七。

## 六、更新

```sh
# 方式一：3081 兜底页 → 「检查更新」→「更新」
# 方式二：
pnpm update dsh-drydock --latest --dir <profile>
# 方式三（与安装相同，推荐显式版本号；网页正式 latest = 1.3.0，预发布 next = 1.3.0-rc.3）：
dsh plugin --profile web add dsh-drydock@1.3.0

# 桌面版：用桌面自带插件页/市场更新，或用桌面版自带 CLI（全局 dsh 会拒绝 --profile desktop）
"%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add dsh-drydock@desktop
```

更新源在引擎内按信任模型裁决（registry 权威、自定义源默认只兜底、明文源默认「明文 · 仅兜底」），完整口径见 [SECURITY.md](SECURITY.md) §3。

## 七、卸载

```sh
# 1) 卸载插件本体（会先自动调用 --uninstall 清理自启 / 守护 / shim）
dsh plugin --profile web remove dsh-drydock

# 2) Windows：清理开机自启（幂等，未安装时也是退出码 0）
npx dsh-drydock --uninstall-autostart

# 3) 需要时：彻底清理启动器痕迹（停守护 → 删 DSHWeb* 自启项 → 删 shim → 清 pid；日志保留）
npx dsh-drydock --uninstall
```

- 卸载前会先调用包内 `bin/open-boot.mjs --uninstall`（旧版本没有该能力 → 记为「已跳过」，不阻断卸载）。
- 也可在 3080 管理台内卸载自己（走额外警告路径，自动清理开机自启，结果写入卸载报告）；**禁用**自己则必须去 3081 兜底页或命令行——3080 界面里不能自禁。
- `--uninstall` 退出码：**0** 完成 / **1** 出错 / **2** 归属未确认（不动任何进程、保留 pid）；引擎 3080 与日志不动。
- **桌面版卸载/回退**：首选在桌面版自带插件页/市场卸载 drydock；或用桌面版自带 CLI 移除；改 `profiles/desktop/package.json` 前先备份。**不建议直接回退到 `1.1.7-desktop.1`**（旧版的静态 patch 会在桌面形态重新停用官方插件页）。

## 八、开机自启与常驻（Windows 为主）

| 命令 | 作用 |
| --- | --- |
| `npx dsh-drydock --supervise [--interval 60] [--heartbeat-min 10]` | 常驻守护：静默确保 3081 有服务；锁端口（`port+1000`）单实例；只有 HTTP 握手失败才拉起，绝不误杀健康实例 |
| `npx dsh-drydock --ensure` | 一次性确保 3081（桌面快捷方式用，退出码 0/1） |
| `npx dsh-drydock --status` | 状态自检 + 健康留痕：启动器 / 守护 / 引擎 / PID / cwd / 日志与最后心跳；每次追加一行 `profile/health.log`（保留 7 天 / 1000 行） |
| `npx dsh-drydock --install-autostart` | 写开机自启（Windows）：`HKCU\...\Run` + 登录静默常驻；包装脚本正文纯 ASCII，中文用户名 / 含空格路径不乱码 |
| `npx dsh-drydock --uninstall-autostart` / `--autostart-status` | 移除自启 / 查看状态；未安装时**幂等**（退出码 0） |
| `npx dsh-drydock --uninstall` | 卸载闭环：三重归属校验停守护 → 删 `HKCU\...\Run` 下**所有** `DSHWeb*` 值 → 删 shim → 清 pid（**日志保留**） |

> macOS / Linux 没有 `--install-autostart`，请用 `--supervise` 配合你自己的服务管理器（systemd / launchd）。

## 九、端口与离线部署

| 端口 | 归属 | 说明 |
| --- | --- | --- |
| 3080 | 引擎主界面 | 由 `dsh web` 监听 |
| 3081 | 启动器（open-boot） | 启动页 `/` · 兜底页 `/plugins` · 救援页 `/rescue` |
| 3082 | 备份救援守护（rescue-daemon） | `npx dsh-drydock-rescue` |
| 4081 | 守护单实例锁 | 3081 + 1000 |

- 全部只绑 `127.0.0.1`；可用 `DSH_LAUNCHER_PORT` / `DSH_ENGINE_PORT` 覆盖。
- 端口被别的进程占用时**明确报错退出，不静默漂移**；`--status` 会报告占用者 pid。
- 内网 / 离线：用方式 3 的 tgz 安装；更新源可配内网 registry（需显式 `authoritative: true`，明文源还需 `allowInsecure: true`，见 [SECURITY.md](SECURITY.md)）。

## 十、从旧包升级（0.9.1 之前的老用户必看）

⛔ **`dsh-plugin-manager-pro` 的 0.9.1 之前版本（含 `0.9.1-rc2`）已淘汰**：存在已知供应链风险，且 Node < 22.14 加载即崩；npm 上已挂**强化弃用提示**（不删包，历史版本仍可安装，但不要用）。升级：

```sh
dsh plugin --profile web remove dsh-plugin-manager-pro
dsh plugin --profile web add dsh-drydock@1.3.0
dsh web
```

- 新包名 `dsh-drydock` 是唯一推荐入口；1.x 之间回退同一包名。
- 0.9.1（旧包 latest）上已有的弃用提示保留，指向 `^1.0.4`。

## 十一、核对版本

```sh
npm view dsh-drydock dist-tags               # latest / desktop / next 三个通道
cat ~/.dsh/profiles/web/package.json         # web profile 里实际装的版本
# 桌面 profile 用桌面版自带 CLI 查看：
"%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop list
```

发布说明与逐版变更见 [releases/](releases/) 与 [CHANGELOG.md](../CHANGELOG.md)。
