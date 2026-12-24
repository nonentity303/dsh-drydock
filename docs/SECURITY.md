# 安全口径：权限、信任模型、下载 provenance（docs/SECURITY.md）

> 适用版本：**dsh-drydock 1.3.0**（web 正式版 / `latest` 通道；桌面通道预览 1.2.3-desktop.1，不含 0.3）；各 dist-tag 的当前版本以 npm 页面为准。本文回答「它到底动了我什么」「更新源凭什么可信」「哪些边界没做」；1.2.6 安全加固（活跃 turn 只读探测、noopener、路径打码、junction/重解析点拒绝、发布后验签/CI 等）继续适用。
> 安装命令见 [INSTALL.md](INSTALL.md)；命令行与退出码见 [LAUNCHER.md](LAUNCHER.md)；进程架构见 [ARCHITECTURE.md](ARCHITECTURE.md)。

## 一、权限与数据范围

> 所有读写都在**本机 profile 目录**与**你自己配置的更新源**范围内（另有一处只读扫描：`<DSH_HOME>/sessions/**` 的会话日志，只提取 turn 起止 / `seq` / `time` 元数据，用于自更新前判断有无活跃 turn，见下表）：没有账号、没有云端、没有遥测。写文件前都会先留 `.rescue-bak-*` 备份，写盘用「临时文件 + 改名」的原子写法。

| 数据 | 用途 | 是否外传 |
| --- | --- | --- |
| `~/.dsh/profiles/<名字>/package.json` | 读已装插件清单（`dependencies` / `dsh.bundle` / `dsh.client`）；安装、卸载、场景等操作会写回，改前备份 | 否 |
| `~/.dsh/profiles/<名字>/cordis.patch.yml` | 读 / 写插件启用状态与隔离行（只动带归属标记的部分，改前备份） | 否 |
| `~/.dsh/profiles/<名字>/plugin-manager.json`（侧车） | 操作历史（20 条）、场景方案、来源人工修正、待清理列表、更新源配置、`pendingDownloads` 来源记录 | 否 |
| `~/.dsh/profiles/<名字>/node_modules/**` | 读依赖反向图与包简介；卸载 / 隔离时经 `pnpm` 删除（Windows 文件锁残留登记下次启动清理） | 否（装卸时由 pnpm 访问 registry） |
| `~/.dsh/profiles/<名字>/vendor/downloads/*.tgz` | 浏览器下载的归档暂存；仍被依赖引用的归档绝不删除 | 否 |
| `$DSH_HOME/downloads/*` | 「下载目录自动安装」扫描归档；只有带 provenance 记录（包名 + 版本 + 来源 + 摘要）的归档才会被自动安装；写 `.installed` / `.failed` 标记 | 否 |
| `$DSH_HOME/sessions/**/session.vN.jsonl[.zstd]` | **只读**扫描活跃 turn 边界（`lib/active-turn.mjs`）：只提取 `turn/start`、`turn/end`、`seq`、`time` 等元数据，不保留、不记录、不导出消息正文；用于自更新 / 停引擎前判断是否正有活跃 turn；读不到或解不开 → `unknown` 并 fail-closed（不当作 idle） | 否（不写入、不外传） |
| 本机 npm 全局根（Windows `%APPDATA%\npm`；macOS/Linux `npm root -g` 及常见路径） | **只读**：定位引擎自带的 `@deepseek-ai/*`、提取简介 | 否 |
| 更新源（npm registry / GitHub / 你加的镜像） | 查询最新版本、下载归档 | **只查询**，不上传本地数据 |
| GitHub API `api.github.com` / `raw.githubusercontent.com` / `codeload.github.com` | 读 release 与仓库 `package.json`、下载 tgz | 同上 |
| npm 搜索端点 `registry.npmjs.org/-/v1/search` | 插件市场按关键词搜包（1.1.6 起替代第三方精选目录） | **只查询**，不上传本地数据 |
| GitHub API `api.github.com`（`topic:dsh-plugin` 搜索） | 市场搜索在 registry 不可用时的降级兜底 | 同上 |
| 本机回环端口 3080 / 3081 / 3082 / 4081 | 主界面 / 启动器 / 备份救援 / 守护锁；全部只绑 `127.0.0.1` | 否（不出本机） |
| Windows 注册表 `HKCU\...\Run\DSHWebFront` + profile 内 `open-boot-autostart.vbs` / `open-boot-ui.vbs` | **仅在显式执行 `--install-autostart` 时写入**；`--uninstall-autostart` / `--uninstall` 可清理 | 否 |
| profile 内 `.rescue-daemon.pid`、`.open-boot.pid`、`rescue-daemon.log`、`open-boot-supervisor.log`、`health.log` | 守护 / 启动器的 PID、日志与自检留痕（`health.log` 保留 7 天 / 1000 行） | 否 |

> **不会碰的东西（准确口径）**：不读取、不打包、不上传会话消息正文，`lib/` 里也没有读取 `settings.yaml`、`.credentials.yaml`（API Key）的代码路径。唯一例外是 `lib/active-turn.mjs`：它只读扫描 `<DSH_HOME>/sessions/**` 会话日志的 turn 边界元数据（`turn/start`、`turn/end`、`seq`、`time`），不保留 / 不记录 / 不导出消息正文、不写入文件、不外传；仅用于自更新 / 停引擎前判断是否正有活跃 turn，读不到或解不开时返回 `unknown`（fail-closed，不当作空闲）。

## 二、更新源信任模型（1.0.3 起口径，1.0.4 未变）

- **默认更新源（三个）**：npm 官方（`registry.npmjs.org`）/ GitHub 官方仓库 / npmmirror 镜像（`registry.npmmirror.com`）。
- **registry 版本权威**：权威源给出确定版本时，**只在权威源之间**取最高（并列随机），其它源不参与这次裁决；权威源都没有版本时才降级兜底，并在界面与回执里标 `degraded`。
- **自定义源默认只作兜底**：用户新增的源落在 `custom` 层，默认 `authoritative: false`，**不再与官方源混比**；要让它独立裁决版本，必须显式 `authoritative: true`（内网 / 离线部署用，意味着「此后版本裁决与安装均来自该源」）。
- **`http://` 源允许但默认「明文 · 仅兜底」**：内网 registry / 代理是真实场景，所以不禁止；但默认不进权威层。升权威需显式 `authoritative: true`，明文源还要再给 `allowInsecure: true` 才真正生效，否则自动降级并把原因写进可读 note（不静默）。
- **`official` 徽标由服务端判定**：内置权威白名单只有 npm 官方与 npmmirror（按规范化 URL 比较），客户端提交的 `official` 一律忽略。
- **只有 `@deepseek-ai/*` 有 `next` 轨道**：仅该命名空间（且源是内置权威源）才优先 `dist-tags.next`；其余包只取 `latest`，`latest` 本身是 semver 预发布（含 `-`）时视为「无可用版本」——不把 RC 推给普通用户。
- **熔断**：源级 403/429 冷却（GitHub API 10 分钟）、全量刷新 8 并发、结果缓存 30 分钟。

实现位置：`lib/aggregate.js` + `lib/compare-versions.js`（信任层按源 `authoritative` 判定，而不是按源类型）。

## 三、下载 provenance 与校验

- **下载优先级**：① 浏览器原生下载（隐藏 iframe，NDM 等扩展可捕获）→ ② 外部下载软件 → ③ 内置下载器兜底（HTTP 直链 / aria2c / P2P magnet·torrent）。
- **下载目录自动安装需来源记录**：`.tgz` / `.tar.gz` 放进 `$DSH_HOME\downloads` 后，先读归档内 `package.json`；只有能与管理器自己生成的下载记录（包名 + 版本 + 来源 + 期望摘要，7 天有效）对上的才自动安装；对不上的拒绝并写 `.failed`。安装成功后记录移除。
- **校验口径**：只有内容摘要（integrity / shasum）才算「已校验」，**字节数单独存在不算**；重定向逐跳校验，任何一跳降级到明文 `http` 都拒绝（除非显式 `allowInsecure`）；无摘要的下载默认拒绝，`security.unverifiedDownloads: allow` 放行时回执也会明说「未校验」。
- 实现位置：`lib/downloader.js`（流式 HTTP）+ 侧车 `pendingDownloads` 比对。

## 四、本地写接口与页面防护

### 4.1 3081 写接口（0.9.1 起）

写接口（`POST /api/boot`、`/rescue/api/start|fix|stop` 等）需要：

- **同源 `Origin`**：同主机同端口白名单 `127.0.0.1` / `localhost` / `[::1]`，**绝不从 `Host` / `Referer` 推导**（`localhost:3081` 与 `127.0.0.1:3081` 等价，换端口不等价）；
- **每进程一枚令牌**（随机生成）：服务启动时 `randomBytes(24)` 生成 48 位十六进制令牌，只注入页面 `<meta name="dsh-pm-token">` 与请求头 `X-DSH-PM-Token`；**进程内不轮换、不落盘、不写日志**，进程存活期间可重复使用，每次启动轮换（重新生成）；缺 `Origin` 的本地工具仍须带令牌，否则 401；
- **单飞闸门**：boot / start 并发第二个请求返回 409。

所以第三方网页无法触发启动 / 停止；读接口（`GET /api/status|verify`）对本地工具保持开放，但**不返回本机绝对路径**：3081 `/api/status` 及经它转发的 `/rescue|/preview/api/*`（含 `verify` 的 `issues[]`）把 profile / home / 备份目录 / 启动脚本 / web.log 等路径替换为 `<profile>`、`<home>`、`<backup>`、`<launcherCmd>`、`<webLog>` 占位符，字段名与诊断语义保留，并新增 `profileName` / `backup.dirName` 等不含路径的名字字段供识别；救援页 HTML 与恢复确认弹窗仍显示真实备份目录与将执行的 `rescue.mjs` 绝对路径（C-03 需要，见 §4.6）。实现：`lib/enginectl.mjs`（`newApiToken` / `allowedOriginsOf` / `guardWriteRequest` / `createSingleFlight`）。

### 4.2 3081 / 3082 页面安全头与 CSP（1.0.4 起；1.2.6 起救援页 nonce CSP）

3081 启动器 / 3082 救援守护的响应统一带 `X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`。

- **救援页 / 演习页**（3081 `/rescue`、`/preview`；3082 `/`）：每请求生成随机 nonce，**HTTP 响应头 CSP 与页面 `<meta>` CSP 是同一策略**：`default-src 'none'; script-src 'nonce-<随机>'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; require-trusted-types-for 'script'`——不再有 `script-src 'unsafe-inline'`；页面脚本全部带 nonce、事件统一 `addEventListener`、动态文本统一 `textContent`（不再用 `innerHTML` 拼接或 `onclick` 属性）。
- **3081 `/` 启动页、`/plugins` 兜底页**：仍保留 `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`（既有内联脚本不动）。
- **3082 的 API / 421 / 401 / 403 / 204 等非 HTML 响应**：静态严格 CSP（`default-src 'none'; script-src 'none'; style-src 'none'; img-src 'none'; connect-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`），不加载脚本 / 样式 / 图片；3081 的 `/api/*` 与 `/rescue|/preview/api/*` API 响应仍继承公共头（`script-src 'unsafe-inline'`），但其只返回 JSON / 被浏览器直接导航也不会执行页面脚本。
- **本轮例外（残余）**：引擎内 3080 `/rescue`（`lib/rescue.js` 的 `RESCUE_HTML`）与 `/plugins-launcher` 仍用 `RESCUE_SECURITY_HEADERS` 的静态 `script-src 'unsafe-inline'`，该救援页仍含内联 `onclick` / `innerHTML`（数据经转义）；这些路由经 DSH 宿主准入（认证 / 来源校验，见 §4.4），本轮未改，计划下一版收紧。

### 4.3 3082 备份救援守护（1.0.4 起）

- **Host 校验前置**：只接受 `127.0.0.1:<port>` / `localhost:<port>` / `[::1]:<port>`（大小写不敏感、必须带端口），其余返回 **421** JSON（`{ok:false,code:421,error:"Host 不被允许（仅接受回环地址）"}`），防 DNS 重绑定。
- **全响应安全头**：HTML 救援页带 §4.2 的每请求 nonce CSP（HTTP 头与页面 `<meta>` 同一策略）；API / 421 / 401 / 403 等非 HTML 响应带静态严格 CSP。
- **无令牌 JSON 脱敏（A-04）**：`GET /api/status` 与 `/api/verify`、`/api/fix|start|stop|backup-restore` 的 JSON 响应对已知本机路径做占位替换（`<profile>` / `<home>` / `<cwd>` / `<backup>` / `<dsh>` / `<node>`）；`/api/status` 保留 `profileName`、`backup.dirName` 等不含路径的名字字段；字段名与健康诊断语义保留。HTML 救援页与确认弹窗仍显示真实备份目录与将执行的 `rescue.mjs` 绝对路径（C-03 需要）。
- 既有 **Origin + 每进程令牌** 写接口判定不变（令牌口径见 §4.1）。

### 4.4 引擎内救援路由的宿主准入（1.0.3 起）

引擎内的 `/rescue` 与 `/plugins-launcher` 走宿主同一套准入（`ctx.connection.requestRejection`）：

- Host / Origin 不符 → **403**；浏览器未认证 → **401**；判定抛错 → **fail-closed 403**。
- 宿主没有 Connection 服务（headless / 早期引擎）或没有 `ctx.connection.requestRejection` 时，**按回环校验兜底**（仅放行回环请求，不再未认证全放行；1.2.6 B-06），并只记一次日志。
- **从应用内进入**（浮动救援球 / 插件页链接）可正常打开；直接在地址栏输入 `http://127.0.0.1:3080/rescue` 属无来源顶层导航，会被 403 拒绝——引擎完全起不来时请用 3081 的独立救援页。

### 4.5 引擎与端口

- 3080 / 3081 / 3082 / 4081 全部只绑 `127.0.0.1`，不出本机。
- 启动器 / 引擎健康判定 = **HTTP 握手成功且响应带 dsh 身份指纹**；裸 TCP 监听器一律判不健康，端口被别的进程占用时明确报错、不静默换端口。
- `stopEngine()` 前三重校验（pid 存活 / 进程镜像 / 端口归属），不过一律拒绝；救援页提供「强制停止」。

### 4.6 1.2.0 新增能力的边界（A1 / A2 / A4 / B1 / E3 / E4）

- **A1 last-good 快照**：只允许白名单配置（`package.json`、`cordis.patch.yml`、`cordis.yml`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`、`plugin-manager.json`、`.plugin-manager/boot-snapshot.json`），**绝不**含 `node_modules/`、`.env`、`.credentials.yaml`、`sessions/`、`downloads/`；快照与回滚 fail-open 于启动（写不进只记日志、绝不拦引擎），回滚必须两步确认且要求引擎已停。
- **A2 `/preview` 演习模式**：与真实救援页共用只读检查，但**服务端强制** `previewOnly`（写接口 409 / fix 走 dry-run），**不能**从 URL（`?apply=1`）打开写能力；令牌与 Origin 判定与真实页完全一致，不因演习降级。
- **A4 隔离试跑（probe）**：**probe 会以当前用户权限执行第三方插件代码，不是沙箱，不做恶意代码判定。** 它只回答「这个包能不能装上、能不能拉起引擎」，不能回答「这个包安不安全」；默认关闭（`DSH_DRYDOCK_PROBE=1` 或界面勾选才启用），探针结束清理临时目录与端口；失败 = 拒绝（带证据路径），超时/不可用 = 放行 + warn（不把没测完当坏）。
- **B1 备份包**：每次卸载产出的 `<profile>/.plugin-manager/backups/<id>/` 只含 5 个白名单配置文件 + 零依赖 `rescue/rescue.mjs` + 中文说明；**凭据文件与会话数据永不入包**（由字节扫描测试钉住：`sk-` / `API_KEY=` / `.credentials` 0 命中）；恢复只写白名单、先强制 `--dry-run`、覆盖前留 `.pre-restore-<ts>`；包内会含 profile 名与插件清单，外发前请自行评估。
- **E3/E4 外部备份探测与恢复入口**：只做**只读探测**（目录 + `rescue.mjs` + `auto.json`/`*.tar.gz.sha256` marker）；不 import 对方代码、不解析归档内容、不代理凭据、不把对方目录纳入 drydock 事务回滚。**探测目录内的脚本（`rescue.mjs` / `点我恢复.bat`）如被执行，都以当前用户权限运行**；恢复动作必须由用户点击并经用户确认、由服务端用**自己探测到的目录**拉起（请求体不能指定路径），恢复前界面会显示将执行的脚本路径。**边界**：只自动执行在 `<profile>/.drydock/backup-trust.json` 中显式 pin 且 SHA-256 校验一致的 `rescue.mjs`（以当前用户权限用 `node` 直接拉起，不经 `cmd`）；`点我恢复.bat` **永不自动执行**，只返回绝对路径供用户手动确认运行；未 pin、哈希不符、脚本为符号链接、目录为相对路径/UNC/盘符根或经过符号链接/junction/重解析点（用 `realpathSync.native` 展开校验）一律拒绝。**1.2.6 新增本机 CLI**（`node bin/rescue-daemon.mjs`，不启动服务、不占端口、不暴露 HTTP 一键授权）：`--trust-backup <dir> [--profile <profileDir>]`（确认并 pin 该备份目录的 `rescue.mjs` 后退出）、`--untrust-backup <dir>`、`--list-backup-trust`；pin 文件为 `<profile>/.drydock/backup-trust.json`（仅 SHA-256 匹配的 `rescue.mjs` 由 `node` 拉起；脚本内容变化后哈希失效，需重新确认并 pin）。

### 4.7 桌面 profile 控制面只读（1.3.0 起，1.3.0-rc.3 引入）

- `profiles/desktop` 下 3081/3082 控制面不启动、不停止、不重启引擎（引擎启停/重启类写接口返回 **409 `desktop-managed`**）；引擎生命周期由官方桌面应用管理。
- 桌面应用运行中（按进程探测；探测失败按只读保守处理）或 `profiles/desktop/lock` 存在时，修复 / 插件增删改 / 更新等写操作返回 **409 `desktop-locked`**（只读）；应用完全退出后可离线修复与改插件；只读诊断 / verify / preview 保留。
- 桌面版点击救援球 🛟 打开官方右侧栏「快速检查与修复」卡片（右侧栏不可用时回退 3081 外部控制台）；`/rescue` 不再作为桌面主入口（仍可直达应急）。web profile 的行为不变。

## 五、威胁模型与已知限制（如实）

1. **只有摘要、没有签名**：校验锚定 registry / GitHub 摘要，挡传输篡改与投毒包体，**挡不住恶意发布者**；发布者签名（sigstore）未做。
2. **provenance 记录是本机信任**：`pendingDownloads` 在 profile 侧车，同用户可写；它挡的是「别的程序往 downloads 里丢包」，不是 OS 级隔离。
3. **Node / 引擎版本已收紧**：`package.json` 的 `engines.node` 为 `>=22.12.0`、`engines.dsh` 为 `>=0.1.7-rc.2 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0`（1.3.0 起含 0.3.0-rc.1 适配；0.3 实测仅 0.3.0-rc.2 web，0.3 桌面形态与 0.3 稳定版未测；1.2.x 仍为 `<0.3.0-0`，0.3.x 会被跳过）。自更新前的活跃 turn 探测要解 `.jsonl.zstd` 会话日志，依赖 Node 22.15+ / 24 的 `zlib.zstdDecompressSync`；当前 Node 不具备该能力时，探测 fail-closed 为 `unknown`（不当作空闲，不阻断其余功能）。
4. **codeload 兜底仍是 movable tag**（1.0.4 未改）。
5. **3080 破坏性 RPC 与只读 RPC 同属 owner 授权域（B-08，残余）**：`pluginManagerPro` 的 `uninstallPackages` / `update` / `marketInstall` / `selfUpdateDecide` / `restartHarness` / `undoOperation` 等只按 owner 会话放行；`lib/remote.js` 只有 Typert 描述符、拿不到请求来源，本轮无法加本机来源约束或短期确认令牌，`src/client.jsx` 也不在本轮范围；继续依赖 **owner 会话 = 信任边界**与客户端二次确认。被劫持 / 共享的 owner 会话仍可调用这些破坏性操作；建议下一版在宿主 `remote-access` 策略收紧或增加短期确认 ticket。
6. **英文详解文档暂未拆分**：`README.en.md` 为精简入口，细节以中文 `docs/` 为准。
7. **不做的清单**：备份/恢复的**实现本体**（轮换 / GFS / 加密 / 远端同步 / 会话格式修复——外部插件如 dsh-backup 已成熟，本工具只做探测与救援入口）；主题切换；安全静态扫描——同理不重复做。
8. **A1/A4 的真机证据边界**：A1 的「真实坏配置回滚」与 A4 的「真装坏包探针」只在注入式测试与隔离引擎验证过；未验证前**不要对外宣称**「已保证起不来也能恢复」。probe 的失败归类依赖 `lib/crash-signatures.mjs` 的正式签名表（只有带脱敏样例的条目才参与归因）。
9. **引擎内救援页 CSP 未收紧（残余）**：3080 的 `/rescue` 仍由 `lib/rescue.js` 的静态模板 `RESCUE_HTML` 提供，响应头仍是 `script-src 'unsafe-inline'`、页面仍用内联 `onclick` / `innerHTML`（文本经转义）；它经 DSH 宿主准入（认证 + 来源校验）保护，本轮只收紧了 3081 / 3082 的救援页与演习页 CSP（见 §4.2）。
