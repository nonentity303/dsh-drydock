# tools/dev —— 开发用一次性脚本（不随包发布）

这些脚本**不在 `package.json` 的 `files` 白名单里**，只服务本机开发/验证，不承诺跨机器可移植性（虽然已尽量参数化）。
所有路径都从环境推导：`$env:USERPROFILE` / `$env:DSH_HOME` / `$env:APPDATA` / `$PSScriptRoot` / `homedir()` / `tmpdir()`。

| 脚本 | 用途 |
|---|---|
| `restart-main.ps1` | 重启主引擎（默认 profile `web`、端口 3080）并跑 `verify-main-smoke.mjs`。日志落 `$DSH_HOME\logs` |
| `start-v08.ps1` | 起一个**隔离**引擎（profile `web-v08`、端口 3082）→ 跑 `verify-v08.mjs` → 关掉它。绝不碰 3080/3081 |
| `verify-main-smoke.mjs` | 对运行中的实例做只读端点冒烟（`VERIFY_PORT`/`VERIFY_PROFILE_DIR` 可覆盖） |
| `verify-v08.mjs` | v0.8+ E2E（卸载事务/撤销/场景/来源覆盖…）；结果 JSON 默认写 `tmpdir()`，可用 `V08_E2E_OUT` 指定 |
| `verify-origin.mjs` | 来源字段端点检查；结果 JSON 默认写 `tmpdir()`，可用 `ORIGIN_VERIFY_OUT` 指定 |
| `verify-recovery.mjs` | 救援链路端点检查；结果 JSON 默认写 `tmpdir()`（`RECOVERY_VERIFY_OUT`） |
| `verify-refresh.mjs` | 刷新耗时/缓存检查；结果 JSON 默认写 `tmpdir()`（`REFRESH_VERIFY_OUT`） |
| `verify-sandbox.mjs` | 沙箱 profile（默认 `~/.dsh/profiles/web-test`，`VERIFY_PROFILE_DIR` 可覆盖）的隔离验证 |
| `verify-stable.mjs` | 稳定性冒烟；结果 JSON 默认写 `tmpdir()`（`STABLE_VERIFY_OUT`） |
| `verify-isolated-engine.mjs` | 隔离引擎一条命令验收：`--tgz <包> [--profile t114] [--port 33080] [--home E:\harness\.dsh-test-engine] [--keep]` → 全新 web profile + 装包 + 起引擎 + 断言（`/` 200 含 `dsh-drydock/client.js`、`/plugins-launcher`/`/rescue` 401 drydock 文案、`/nope-xyz` 404、版本一致）→ 停引擎/清端口/清 profile；纯 Node 无依赖，绝不碰 3080/3081 与 `~/.dsh` |
| `verify-dsh03.mjs` | 0.3.0-rc.2 接触面只读实测（W2）：给定 0.3 隔离运行时/引擎日志对拍 10 项接触面，纯 Node 内置模块 + fetch，无写入真实 `~/.dsh`；证据 JSON 在 `test/fixtures/dsh03/contact-evidence.json` |
| `verify-dsh03-canary.mjs` | 0.3 canary CI 驱动（W7）：隔离 home 装 0.3.0-rc.2、记录未豁免 add 退出码、`allow-version` 后装候选 tgz、起隔离 0.3 引擎并调 `verify-dsh03.mjs --scenario exempt`，证据写 `<work-dir>/evidence`（token 脱敏）；`--runtime/--work-dir/--tgz` 见 CI workflow |
| `bench-pages.mjs` | 1.1.4 性能基准（A1 自更新状态进程内 vs CLI spawn、A3 snapshot 冷/热与文件探测次数、A4 jsdom 344 条目渐进渲染）；人读表或 `--json`；不进 `npm test`（墙钟抖动），只做证据 |
| `pack.mjs` | `node build.mjs` + `npm pack` 的等价封装（正式口径见 `docs/RELEASING.md`） |
| `release-body.mjs` | 从 `docs/releases/<版本>.md` 只取公开区（`<!-- drydock:internal -->` 之后是测试证据/复核记录/发布记录等内部状态区）作为 GitHub Release 正文；`--check` 校验格式，`--out <文件>` 写出；格式规范见 `docs/RELEASING.md` §10 |
| `release-ready.mjs` | 发布就绪只读检查（版本/CHANGELOG/发布说明/公开正文格式/tag/通道/tarball 白名单/registry/CI）；用法见文件头 |
| `push-via-api.mjs` | `github.com:443` 被墙时用 GitHub Git Data API 推送本地 commit（`gh auth token`） |
| `artifacts/` | 历史 tarball 归档（`*.tgz` 已被 `.gitignore` 忽略，永远不会进发布物） |

## 约定

- **不要在仓库根写日志/JSON**：这些脚本的输出都指向 `$DSH_HOME\logs` 或 `tmpdir()`。
  仓库根只放源码、配置、`build.mjs`、四个 `test-*.mjs` 与文档。
- **随机端口/临时目录**：给启动器写自动化测试时请照 `test-launcher.mjs` 的做法（`listen(0)` 取空闲端口 + `mkdtemp` 临时 profile），
  不要用 3080/3081 或真 profile。
- 一键回归：仓库根 `npm test`（其中 `test-launcher.mjs` 覆盖启动器/救援链路）。
