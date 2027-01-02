# AGENTS.md — 第三方 Agent 贡献规范

> 本文件面向**以 AI agent 身份向本仓库提交贡献**的贡献者。人类贡献者同样适用，可忽略「验证留证」类要求中专门针对 agent 的措辞。
> 冲突时以更严格者为准。开始写代码前，先读完本文件与 [docs/README.md](docs/README.md)。

## 1. 仓库是什么

- **dsh-drydock**：DSH（DeepSeek Harness）的社区插件，负责引擎「装好之后」的事务——预演更新、事务化卸载/回滚、3081 启动器与 3082 备份守护等救援工具链。定位句：**引擎的备用船坞**。
- **代码地图**：宿主 `lib/index.js`；客户端 `src/client.jsx` → 构建产物 `lib/client.js`（不入库）；救援入口 `bin/open-boot.mjs` / `bin/dsh-boot.mjs` / `bin/rescue-daemon.mjs`；测试在 `test/`；开发工具在 `tools/dev/`。
- **运行时**：Node ≥ 22.12（CI 门禁为 node 22 与 node 24 两档）+ pnpm；包管理锁文件唯一口径 `package-lock.json`。

## 2. 硬红线（违反 = 直接拒绝）

1. **生成物禁止手改**：`CHANGELOG.md`（由 `tools/dev/gen-changelog.mjs` 生成）与 `status.json`（由 `tools/dev/sync-status.mjs --write` 生成）。要改内容，改它的上游（`docs/releases/<version>.md` 等），让工具重新生成。
2. **README 是入口不是手册**：`README.md` 与 `README.en.md` 硬上限 120 行（`test-docs` 守门）。新增内容一律进 `docs/`，README 净增行数 = 0（加一段先删等量内容或挪进 docs 留一行链接）。中英两版必须同一结构、同一事实。
3. **根目录白名单制**：不得新增根目录文件（本文件 `AGENTS.md` 是例外，属维护者维护的贡献规范）。新内容问自己「能不能进 `docs/` 或 `tools/`」。构建产物（`lib/client.js`、`*.tgz`、`.npm-cache/`、`.e2e/`）不入库。临时脚本一律 `__` 前缀且**不提交**，用完删除。
4. **`docs/` 一类文档一个去处**：每个新 `.md` 必须登记进 `docs/README.md` 索引（`test-docs` 守门，漏登记 = 测试红）。文档内相对链接必须可达；文档只描述已确认事实，不许出现「待填/占位」。
5. **不碰发布链路**：不打 tag、不发 npm、不改发布通道配置与 CI 发布流程。发布是维护者专有流程，任何 PR 触及发布链路都会被拒绝。
6. **不碰用户数据面**：不得在任何代码、测试、文档、日志中读取、打包或提交凭据文件（如 `.credentials.yaml`）、API Key、会话消息正文。

## 3. 开发流程

1. **先验证再提交**：改 `lib/`/`src/`/`bin/` 后至少跑相关测试；提交前 `npm test`（含 build）全绿 + `node tools/dev/gate-check.mjs` 全绿。把验证命令和结果写进 PR 描述。
2. **测试三档**：L1 离线单元/契约（`test/*.mjs`）→ L2 隔离引擎（`tools/dev/verify-isolated-engine.mjs`，独立 `DSH_HOME` + 专用端口）→ L3 真机（用户在场，贡献者通常做不了）。**L3 没做过就不能声称「已支持」**；涉及宿主行为/安装/重启/预演的改动必须过 L2。
3. **共享文件所有权**：`lib/index.js`、`lib/remote.js`、`src/client.jsx`、`package.json` 由维护者主线控制。大改动请先开 issue 对齐方案；PR 尽量交付独立模块 + 测试，减少与主线文件的冲突面。
4. **文档改动**：只改「该改的那一层」——用户手册（`docs/*.md`）/ 机制文档 / 发布说明，不要跨层复述同一事实（一个机制只有一个权威文档，别处只放链接）。
5. **依赖**：只自动收 minor/patch；major 升级（react / jsdom / esbuild / Actions vN）由维护者按季度专项处理，不要在贡献 PR 里顺手升 major。

## 4. 提交与 PR 规范

1. **提交信息**：`<type>(<scope>): 中文摘要`，type 取 `feat/fix/perf/docs/chore/release/refactor`；正文写**为什么 + 证据**（验证命令 / 数字 / run id）。一个提交只做一件事。
2. **分支**：trunk-based；贡献分支从 `master` 切出，命名随意但一事一分支；PR 合并后分支会被自动删除。
3. **CI 门禁**：`windows-latest / node 22` 与 `node 24` 两档必须绿。已知非门禁项（如实验性 ubuntu/macos 腿）红不算阻塞，但别把新的红留给你。
4. **PR 描述**：写清动机、改动面、验证证据（跑了什么命令、结果如何）、是否影响兼容矩阵（`matrix.json` / `compat/`）。
5. **涉及 `.github/workflows` 的改动**：普通贡献者的 token 通常没有 `workflow` scope，推不动这类改动——请把方案写在 issue 里供维护者落地。

## 5. 环境注意事项（Windows 为主）

- 本仓库主要在 Windows 上开发与实测；macOS/Linux 目前只有 Node 层实验性 CI。
- 文件读写注意 UTF-8：不要用会按 ANSI/GBK 解码的脚本改含中文的文件；提交前 `git diff` 检查中文没有变成 `?`。
- 端口约定（全部只绑回环）：`3080` 引擎、`3081` 启动器、`3082` 备份救援、`4081` 守护锁；测试用隔离引擎时选专用端口（如 `33080`），不要占用以上端口。

## 6. 快速自检（提交 PR 前）

- [ ] `npm test` + `node tools/dev/gate-check.mjs` 全绿，证据写进 PR
- [ ] 没有手改 `CHANGELOG.md` / `status.json`
- [ ] 没有新增根目录文件；临时脚本没被提交
- [ ] 新增 `docs/*.md` 已登记进 `docs/README.md`；相对链接可达
- [ ] README 行数没变（或净增 ≤ 0）；中英文版事实一致
- [ ] 提交信息符合 `<type>(<scope>): 中文摘要`，一事一提交
- [ ] 没有碰发布链路、凭据、会话数据
