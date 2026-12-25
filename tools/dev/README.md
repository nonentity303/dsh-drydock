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
| `verify-isolated-engine.mjs` | 隔离引擎一条命令验收（跨平台、DSH 版本感知）：`--tgz <包> [--dsh-prefix <runtime>] [--profile t114] [--port 33080] [--home <隔离 DSH_HOME>] [--expected-dsh <版本>] [--evidence <json>] [--lane <标签>] [--keep] [--reap-leftover]` → 全新 web profile + 装包 + 起引擎 + 断言（`/` 200 含 `dsh-drydock/client.js`、client.js 200、`/nope-xyz` 404、版本一致；0.2.x：`/plugins-launcher`/`/rescue` 401 drydock 中文文案；0.3.x：无 token 401 generic unauthorized、带 cookie 200 JSON/HTML + policyStatus/list 只读 RPC）→ 停引擎/清端口/清 profile；纯 Node 无依赖，绝不碰 3080/3081 与 `~/.dsh`。详见下文 |
| `ci-report.mjs` | 汇总 CI 各 lane 的 `--evidence` JSON：`--dir <artifacts 目录> --out <report.md> [--title <标题>] [--strict]` → 中文 Markdown 矩阵（环境/DSH/Node/drydock/结果/失败 id+名称）、失败归类与排查建议、invalid/ignored 证据完整性；递归扫描 `*.json`，只识别 schema `drydock-engine-smoke/*`；无有效证据或 invalid 证据 exit 1；`GITHUB_STEP_SUMMARY` 存在时追加同一份 Markdown。详见下文 |
| `verify-dsh03.mjs` | 0.3.0-rc.2 接触面只读实测（W2）：给定 0.3 隔离运行时/引擎日志对拍 10 项接触面，纯 Node 内置模块 + fetch，无写入真实 `~/.dsh`；证据 JSON 在 `test/fixtures/dsh03/contact-evidence.json` |
| `verify-dsh03-canary.mjs` | 0.3 canary CI 驱动（W7）：隔离 home 装 0.3.0-rc.2、记录未豁免 add 退出码、`allow-version` 后装候选 tgz、起隔离 0.3 引擎并调 `verify-dsh03.mjs --scenario exempt`，证据写 `<work-dir>/evidence`（token 脱敏）；`--runtime/--work-dir/--tgz` 见 CI workflow |
| `bench-pages.mjs` | 1.1.4 性能基准（A1 自更新状态进程内 vs CLI spawn、A3 snapshot 冷/热与文件探测次数、A4 jsdom 344 条目渐进渲染）；人读表或 `--json`；不进 `npm test`（墙钟抖动），只做证据 |
| `pack.mjs` | `node build.mjs` + `npm pack` 的等价封装（正式口径见 `docs/RELEASING.md`） |
| `release-body.mjs` | 从 `docs/releases/<版本>.md` 只取公开区（`<!-- drydock:internal -->` 之后是测试证据/复核记录/发布记录等内部状态区）作为 GitHub Release 正文；`--check` 校验格式，`--out <文件>` 写出；格式规范见 `docs/RELEASING.md` §10 |
| `release-ready.mjs` | 发布就绪只读检查（版本/CHANGELOG/发布说明/公开正文格式/tag/通道/tarball 白名单/registry/CI）；用法见文件头 |
| `push-via-api.mjs` | `github.com:443` 被墙时用 GitHub Git Data API 推送本地 commit（`gh auth token`） |
| `artifacts/` | 历史 tarball 归档（`*.tgz` 已被 `.gitignore` 忽略，永远不会进发布物） |

## CI 隔离引擎 smoke（verify-isolated-engine.mjs）

一条命令把候选 drydock tgz 装进**隔离** DSH_HOME 的全新 profile、起引擎、做 HTTP/只读 RPC 断言、收尾。纯 Node（>=22，内置 fetch）无第三方依赖，不碰 3080/3081 与真实 `~/.dsh`。CI 每个 job 用各自 runner.temp 目录：

```bash
node tools/dev/verify-isolated-engine.mjs \
  --tgz ./dsh-drydock-1.3.1-rc.1.tgz \
  --dsh-prefix "$RUNNER_TEMP/dsh-runtime" \
  --home "$RUNNER_TEMP/home" --profile web --port 33080 \
  --lane "windows-2025|dsh-0.3.0-rc.5|node-24" \
  --evidence "$RUNNER_TEMP/evidence/win-03.json"
```

| 参数 | 说明 |
|---|---|
| `--tgz <file>` | 必填，本地 drydock tgz；读 `package/package.json` 校验包名/版本并算 sha256/字节数 |
| `--dsh-prefix <dir>` | 解析 `<dir>/node_modules/@deepseek-ai/dsh/package.json` 的 `bin`（字符串或 `bin.dsh`），并读 `version` 决定 0.2/0.3 语义；**不需要 dsh 在 PATH**。未给时依次回退 `DSH_VERIFY_DSH_BIN`、纯 Node 扫 PATH（Windows `.cmd/.ps1` 与 POSIX symlink 都会沿真实路径找到包目录） |
| `--expected-dsh <ver>` | 断言运行时版本一致；package.json 没 version 时也用它兜底分支（两者都没有会 FAIL，不会默认当 0.2） |
| `--profile <name>` | 隔离 home 下的 profile，默认 `t114`；`web` = DSH 内置 web 模板（见下） |
| `--home <dir>` | 隔离 DSH_HOME；默认 Windows `E:\harness\.dsh-test-engine`、其它 OS `tmpdir()/dsh-test-engine`；拒绝真实 `~/.dsh` |
| `--port <port>` | 默认 33080；拒绝 3080/3081。就绪后以日志里 token URL 的端口为准（与 `--port` 不一致会 FAIL `engine-port-honored`） |
| `--evidence <file>` | 结束（含失败/参数错误/启动前异常）写 `drydock-engine-smoke/1` JSON；父目录自动创建 |
| `--lane <label>` | 可选矩阵 lane 标签，写进 `evidence.lane`，便于多个同名 profile 的 lane 区分 |
| `--keep` | 保留本次新建的 profile（默认清理） |
| `--reap-leftover` | 才允许停「同 profile + 同端口且命令行可验证为 dsh node 引擎」的残留进程；默认不杀任何非本次启动的进程 |

跨平台实现：端口空闲用 Node `net` 绑定探测（不依赖 netstat）；只停本次 `spawn` 的子进程——POSIX `SIGTERM` → 超时 `SIGKILL`（detached 进程组），Windows `taskkill /PID /T /F`；PID 存活用 `process.kill(pid,0)`；`--reap-leftover` 的残留识别在 Windows 用 PowerShell CIM/tasklist/netstat、Linux 用 `/proc`、macOS 用 `ps`/`lsof`（这些不是主流程依赖）。

### DSH 版本分支

- **0.2.x**（旧语义，保留旧断言）：无 token 的 `/plugins-launcher`、`/rescue` → 401 + drydock 自己的中文 401 文案。带 cookie 的路由尝试成功记 PASS，否则记 SKIP（带原因，不伪造 PASS）；RPC 不可用/结构不同也记 SKIP。
- **0.3.x**：webserver 认证先拦截——无 token → 401 + 通用 `unauthorized`；token 登录拿 cookie 后 `/plugins-launcher` → 200 可解析 JSON、`/rescue` → 200 HTML。另对真实网关做只读 RPC：`POST {origin}/api/pluginManagerPro/policyStatus`（resultType=DrydockPolicy，`result.value` **直接**是 policy 对象）与 `pluginManagerPro/list`（`value.policy` + `value.entries`），要求 `result.ok` 且 `form=web` / `adapter=official-web` / `mode=local` / `probe.phase=ok` / entries>0。
- 公共断言：`/` 200 且含 `dsh-drydock/client.js`、drydock client.js → 200 JavaScript、`/nope-xyz` → 404、profile bundles 含 `dsh-drydock`、安装版本与 tgz 一致。

### profile 名与本地策略（重要）

drydock 1.3.1 的本地 web 策略只授予 profile 名 **`web`**（DSH 内置 web 模板；`desktop` 是只读基线）。

- `--profile web`：在隔离 DSH_HOME 中允许（不走 `--from-default-profile`，由 `dsh plugin add` 初始化 shipped web 模板）；RPC 真断言 `form=web` / `adapter=official-web` / `mode=local` / `probe.phase=ok`。**CI 要覆盖本地 web 策略请传 `--profile web`**（每个 job 的 `--home` 独立，不冲突；用 `--lane` 或 evidence 文件名区分 lane）。
- 其它自定 profile 名（含默认 `t114`、`ci-<id>`）：按设计得到 `unknown/safe/read-only/unverified/unknown` 安全回退；脚本真调 RPC 断言该回退，并额外记一条 SKIP `policy-local-web-profile`，说明本地 web 策略未在本 profile 上覆盖。其它 shipped 模板名（acp/headless/sdk/sdk-minimal）仍拒绝。

### 退出码与 evidence

- exit `0`：全 PASS（允许 SKIP）；`1`：有 FAIL / 未捕获异常 / 证据写失败；`2`：参数用法错误；`130`：SIGINT。
- evidence schema `drydock-engine-smoke/1`：`result`、`platform{os,release,arch}`、`node`、`dshVersion`、`drydockVersion`、`tgz{path,sha256,bytes}`、`profile`、`lane`、`port`、`authSemantics`、`checks[{id,status,name,detail}]`、`failures[{id,name,detail,category}]`、`skipped`。detail 里的 token 一律脱敏；cookie 不落盘。
- 引擎日志在 `<home>/logs/verify-<profile>.log`（init/add 日志同目录），token 行以 `token=<redacted>` 打印。

## CI 报告（ci-report.mjs）

```bash
node tools/dev/ci-report.mjs --dir "$RUNNER_TEMP/evidence" --out "$RUNNER_TEMP/ci-report.md"
```

- 递归扫描 `--dir` 下所有 `*.json`；只把 `schema` 以 `drydock-engine-smoke/` 开头的对象当 evidence，其它 JSON 计入 `ignored`（报告列文件名，不静默丢弃）。
- 坏 JSON / 缺字段 / `checks: []` 的 evidence 计入 `invalid` 并在报告「证据完整性」逐条列出；**没有任何有效 evidence、目录不存在、存在 invalid、写文件失败 → exit 1**（仍会写报告）。`--strict` 才会因 evidence 为 FAIL 而 exit 1；默认只汇总、不替代各 job 的门禁（FAIL evidence 仍会以醒目 ❌ 标出）。
- 报告内容：醒目全局判定；`总览`（有效 / PASS / FAIL / invalid / ignored）；`平台汇总`；`证据矩阵`（按 平台 Windows→macOS→Linux → DSH → drydock → Node 排序；列：Lane（有则显示）/ 环境 / DSH / Node / drydock / 结果 / P·F·S / 失败 id+名称 / 证据文件）；`失败详情`；`失败归类与排查建议`（`dsh-auth-contract`、`entry-missing`、`policy-not-local`、`install-failed`、`version-mismatch`、`tgz-input`、`runtime-missing`、`lifecycle`、`usage`、`unexpected`、`other`；优先用 `failures[].category`，否则按 id/name 推断）；`证据完整性`。
- `--title <text>` 可选；若环境变量 `GITHUB_STEP_SUMMARY` 非空，同一份 Markdown 会**追加**到该文件（保留已有内容、不覆盖）——workflow 不要再手动追加一次，避免重复。
- 本报告只汇总 `--dir` 里实际存在的 evidence：某个 lane 根本没上传产物时脚本无法知道「应有几份」——请保证 CI artifact 下载的 pattern 覆盖全部 lane，并留意 invalid/ignored 计数。
- 测试：`node test/test-ci-report.test.mjs`（117 项断言：排序、失败归类、invalid/ignored、无证据非 0、GITHUB_STEP_SUMMARY 追加、`--strict`、真实 CLI 子进程）。

## 约定

- **不要在仓库根写日志/JSON**：这些脚本的输出都指向 `$DSH_HOME\logs` 或 `tmpdir()`。
  仓库根只放源码、配置、`build.mjs`、四个 `test-*.mjs` 与文档。
- **随机端口/临时目录**：给启动器写自动化测试时请照 `test-launcher.mjs` 的做法（`listen(0)` 取空闲端口 + `mkdtemp` 临时 profile），
  不要用 3080/3081 或真 profile。
- 一键回归：仓库根 `npm test`（其中 `test-launcher.mjs` 覆盖启动器/救援链路）。
