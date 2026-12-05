# 文档索引

| 文件 | 内容 |
|---|---|
| [能力总览.md](能力总览.md) | **能力与边界总览**：五类能力细节（独立救援 / 更新前预演 / 事务化卸载 / 信任模型 / 兜底页与看门狗 / 运维内核）、桌面版命令、日常怎么用、管什么 / 不管什么、故障入口速查 |
| [INSTALL.md](INSTALL.md) | **安装 / 更新 / 卸载 / 回退**：`dsh plugin` 安装四法、为什么不能在 profile 里 `npm install`、pnpm 24 小时冷静期、重启生效、更新与卸载命令、开机自启与常驻、端口分工、离线 tgz、从 0.9.1 之前旧包升级、版本核对 |
| [USAGE.md](USAGE.md) | **使用**：五个载体、管理台三分区模型与页签、管理器自身的禁用 / 卸载口径、事务化卸载（影响预览 / 体检 / 加固 / 卸载报告 / 历史 / 场景）、更新与下载、插件市场、3081 兜底页、插件页接管与开关持久化 |
| [SECURITY.md](SECURITY.md) | **安全口径**：权限与数据范围（逐项外传判定）、更新源信任模型（1.0.3 起，registry 权威 / 自定义源兜底 / `allowInsecure` / `next` 轨道）、下载 provenance 与校验、3081 写接口防护、页面安全头、3082 Host 校验、引擎救援路由宿主准入、威胁模型与已知限制 |
| [RESCUE.md](RESCUE.md) | **独立救援工具链**：三个 bin 工具、常驻与开机自启命令表、健康判定与「停引擎」安全性、救援流程速查、救援页能力、3081 API 参考、工作原理、已知限制 |
| [COMPATIBILITY.md](COMPATIBILITY.md) | **环境与兼容性**：平台 / Node / pnpm、端口表、引擎兼容矩阵、旧版本淘汰原因、运行期依赖与包内容、桌面与浏览器环境、升级引擎注意事项 |
| [FAQ.md](FAQ.md) | **常见问题与排错**：安装升级、使用界面、引擎起不来、更新下载、安全疑问 |
| [ARCHITECTURE.md](ARCHITECTURE.md) | **架构**：三进程（引擎 3080 / open-boot 3081 / 救援守护 3082）、守护锁 `port+1000`、插件页分区与槽位契约、开关持久化与侧车、健康判定口径、卸载事务数据流、文件地图 |
| [LAUNCHER.md](LAUNCHER.md) | **命令行口径**：三个 bin 的全部命令与退出码、`--uninstall` 卸载闭环、开机自启、`health.log` 留痕与轮转、端口表与冲突行为、写接口防护、故障排查，附「文档条目 → 代码位置」核对表 |
| [RELEASING.md](RELEASING.md) | **发布流程**：版本号、构建、打包、`vendor` 刷新与断言、lockfile/包管理器约定、publish 与 2FA/OIDC、24 小时冷静期、引擎升级彩排、发布核对表、**§11 多通道发布**（dist-tag 由 `release/channels.json` 派生）、**§12 门禁现代化**（Trusted Publisher 逐字配置 / attestation 校验 / `gate-check` / dependabot 分组） |
| [版本与轨道.md](版本与轨道.md) | **多端发布口径**：三条通道（web / desktop / community）、版本号怎么升（宿主动了只动后缀）、各通道安装命令、semver 排序坑（`-desktop.N < -rc.N`）、为什么不用 GitHub Packages 当主发行面 |
| [环境自适应与剥离.md](环境自适应与剥离.md) | **首启环境探测 + 自动剥离**：三层结构（探测落盘 / 能力表 / 模块登记与惰性装载）、剥离清单与行数、三条硬边界（文件级剥离 / 不 import / 不写别人的东西）、新增环境专属模块的做法 |
| [宿主描述与桌面消歧.md](宿主描述与桌面消歧.md) | **T1 宿主描述**：`lib/host-descriptor.mjs` 的字段与判定优先级；**DeepSeek 官方 Electron 桌面版**与 **anywhere-labs「DSH Desktop」社区客户端**同名消歧；社区客户端只读识别（不接管、不写其 profile）；与首启画像/能力表的分工 |
| [兼容门禁-reviewed-hosts.md](兼容门禁-reviewed-hosts.md) | **T2 兼容门禁**：`compat/reviewed-hosts.json` 双维度（内核 × 桌面壳）+ 30 天过期即失效；三态 pass / warn / refuse；install/update 未验证宿主默认拒绝、repair 只警告；`DSH_DRYDOCK_FORCE_HOST` 强制与审计留痕；表怎么人工维护 |
| [补丁清点与升级.md](补丁清点与升级.md) | **T3 补丁清点**：归属行（drydock / 旧标记 / 第三方 / 未识别）、锚点命中计数、升级后「补丁失效清单」与重放建议；`.rescue-bak-*` 历史备份；为什么**只提示不自动写**；`dsh-drydock-upgrade` 的用法与退出码 |
| [../schema/README.md](../schema/README.md) | **T4 证据 schema**：`evidence-v1` / `matrix-v1` / `badge-v1` 三份 JSON Schema 的字段、30 天过期策略、生成与校验命令（`tools/dev/gen-schema.mjs`）、「不永久背书」口径 |
| [../evidence/README.md](../evidence/README.md) | **T4 证据样例**：真实本地 tgz 的浅档实测（pass）+ 故意失败样例（fail）、复现命令、30 天过期与泄露纪律（证据只含包与版本信息） |
| [自更新.md](自更新.md) | **drydock 升级自己**：权威源 + SRI 校验 + 暂存 + 「现在/稍后」+ detached worker（停引擎→装→健康检查→重启→失败回滚）、门禁表与状态机、**1.1.5 客户端弹窗（预演通过才给安装按钮）**、还没接的部分（3081 兜底页提示条） |
| [archive/README-v0.9.1-full.md](archive/README-v0.9.1-full.md) | **v0.9.1 时代的归档全文**（能力对比 / 兼容矩阵 / 权限与数据范围 / 故障排查 / 救砖速查），**不是当前手册**，仅作历史参考；当前中文入口见仓库根 [README.md](../README.md) |
| [发布清单-rc2.md](发布清单-rc2.md) | **1.0.0 发布检查清单**（发 npm 前必跑项、dist-tag、回滚方案、发布后验证 URL、当日实测快照、一致性扫描结果；以 1.0.0-rc.2 名义起草，正式发行为 1.0.0）；口径仍以 RELEASING.md 为准 |
| [审查报告-rc2-2026-11-24.md](审查报告-rc2-2026-11-24.md) | **0.9.1-rc.2 时点的独立审查快照**（安全/性能/一致性逐条结论与修复建议）；历史材料，**不代表当前实现**，当前口径看 SECURITY.md / ARCHITECTURE.md |
| [桌面版移植-1.1.0设计.md](桌面版移植-1.1.0设计.md) | **桌面形态（`-desktop.N`）移植设计稿**：渲染进程来源 `dsh-app://app`、`guardWriteRequest` 的 Origin 白名单、token URL 在桌面端失效等 P0 项；设计快照，现状以 `docs/宿主描述与桌面消歧.md` 与代码为准 |
| [releases/](releases/) | 每个版本的发布说明（当前版本以 `docs/releases/` 中最新文件为准；历史 `RELEASE_NOTES_*.md` 原样归档；`0.9.0-verify.md` 是干净环境装机验收报告）。预发布版由 `gen-changelog.mjs` 一并收录，段头带「（预发布）」标注 |
| [bench/停机预算基线-2026-12-03.md](bench/停机预算基线-2026-12-03.md) | **停机预算基线（1.1.5）**：隔离引擎「停 → 起 → 就绪」3 轮实测（中位 11.7s / 9.5–11.7s；停止本身 98–197ms）、方法与局限（n=3 不给百分位、不是 SLA）、复跑命令 |
| [review/](review/) | 审计与评审期的分析材料（`BUG_ANALYSIS_*.md`、`OPTIMIZATION_PLAN.md`、`PROBLEMS_README.md`、`IMPROVEMENTS_VERIFIED.md`）——历史快照，**不代表当前实现状态** |
| [images/](images/) | README 与本 doc 集用的实拍图（0.9 界面截图；`README.md` 以绝对 URL 引用；**不进 npm 包**——`files` 白名单不含 `docs/`） |

仓库根还有：中文入口 [README.md](../README.md)、精简英文入口 [README.en.md](../README.en.md)、脚本生成的版本历史 [CHANGELOG.md](../CHANGELOG.md)。

## 与本仓库相关的入口

- 插件本体（host）：`lib/index.js`；客户端 UI：`src/client.jsx` → 构建产物 `lib/client.js`
- 启动器 / 救砖：`bin/open-boot.mjs`、`bin/dsh-boot.mjs`、`bin/rescue-daemon.mjs`（共享库 `lib/preflight.mjs`、`lib/enginectl.mjs`）
- 开发与测试命令：

  ```sh
  npm install          # 如遇 npm 拦截 esbuild 安装脚本：npm approve-scripts esbuild
  npm ci               # 依赖树必须来自 lockfile（见 RELEASING.md §2bis）
  node build.mjs       # src/client.jsx -> lib/client.js（可复现：连跑两次哈希相同）
  node test/test-bundle.mjs # 构建产物契约（含 origin 来源契约）
  node test/test-render.mjs # jsdom 真渲染回归（分区模型 / 徽章 / 市场入口 / 预演并更新向导）
  node test/test-integration.mjs # host 逻辑进程内集成（需 devDependency @deepseek-ai/dsh-home-paths）
  node test/test-transactional.mjs # 事务性卸载回归
  node test/test-launcher.mjs      # 启动器全量回归（--strict 把已知写域外缺陷算失败）
  node test/test-docs.mjs          # 文档 / 版本号口径断言（离线、零依赖）
  node test/test-host-descriptor.mjs # T1 宿主描述 / 官方桌面 vs 社区客户端只读识别
  node test/test-compat.mjs        # T2 兼容门禁三态（semver 表驱动 / 过期 / force 审计）
  node test/test-patch-inventory.mjs # T3 补丁清点 + 幂等重放（只读断言）
  node test/test-evidence.mjs      # T4 evidence/matrix/badge schema 与 30 天过期
  node test/test-evidence-cli.mjs  # T4 verify / matrix / badge 三个 CLI
  node test/test-perf.mjs          # 1.1.4 性能收口：进程内状态与 CLI 对拍 + 预热 / 可关
  node test/test-official-cache.mjs # 1.1.5 官方清单宿主缓存（TTL / 单飞 / 写后失效 / 降级）
  node test/test-shadow-boot.mjs   # 1.1.5 自更新预演（端口与 ~/.dsh 守卫 / 超时 / 清理）
  node tools/dev/gate-check.mjs    # 1.1.5 一键门禁（compat-scan / channels / schema / docs / pack 清单）
  node tools/dev/workflow-check.mjs # 1.1.5 GitHub 工作流结构自检（负控会红）
  node tools/dev/bench-downtime.mjs --cycles 3 # 1.1.5 停机预算基线（隔离引擎）
  node tools/dev/renew-reviewed-hosts.mjs      # 1.1.5 复核表续期（dry-run；--write 需 --notes）
  npm run release:ready -- --tgz <包>          # 1.1.5 发布就绪检查（只读：版本/tag/通道/tarball/registry/CI）
  node tools/dev/restart-engine-3081.mjs --dry-run # 1.1.5 经 3081 官方 API 重启引擎（--dry-run 只读；不带参数才真重启）
  node tools/dev/bench-pages.mjs   # 1.1.4 性能基准（A1/A3/A4，可 --json）
  node tools/dev/verify-isolated-engine.mjs --tgz <包> # 隔离引擎一条命令验收（15 断言，不碰 3080/3081）
  node tools/dev/gen-schema.mjs --check # schema/*.json 是否与 zod 定义逐字节一致
  node tools/smoke-plugins-api.mjs # 独立端口 + 临时 DSH_HOME 的 /plugins API 冒烟
  npm run check:vendor        # 迁移件内容级校验（tgz 内文件 sha256 == 工作树）
  npm run pack                # build + npm pack（产出安装用 tarball）
  ```

- 开发用一次性脚本（不发布）：`tools/dev/`（含 `gen-changelog.mjs` 生成 CHANGELOG；详见 [tools/dev/README.md](../tools/dev/README.md)）
- 迁移包一致性检查：`npm run check:vendor`

> 用户手册入口：[README.md](../README.md)（安装 / 特色 / 升级自查 / 入口速查）；本目录 `INSTALL` / `USAGE` / `SECURITY` / `RESCUE` / `COMPATIBILITY` / `FAQ` 是拆分后的详解。
