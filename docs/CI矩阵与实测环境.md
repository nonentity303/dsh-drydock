# CI 矩阵与实测环境（docs/CI矩阵与实测环境.md）

> 2026-12-25 重设计，随 1.3.1-rc.1 候选后的 CI 调整生效。工作流：[`.github/workflows/test.yml`](../.github/workflows/test.yml)；本地工具：[`tools/dev/verify-isolated-engine.mjs`](../tools/dev/verify-isolated-engine.mjs) · [`tools/dev/ci-report.mjs`](../tools/dev/ci-report.mjs)。`release.yml`（tag 触发的 OIDC 发布）未改，仍只从 **Windows + Node 24** 的 verify 之后发布。

## 1. 为什么重做

旧的 `test.yml` 实际上只有 **Windows Node 22/24** 两条阻断腿：Ubuntu/macOS 腿是 `continue-on-error: true` 的实验腿，而且 Ubuntu 在 `test/test-diagnostics.mjs` 的 C-30/C-33 假红；旧 canary 腿固定 Ubuntu + DSH 0.3.0-rc.2，GitHub 上长期没有实际 job（失败且不阻断）。这些腿都只跑 Node 层测试，**没有安装真实 DSH 引擎**，因此不能回答「这个包在真实 0.2/0.3 引擎、不同系统上能否启动页面、策略是否可写」。

另外，本地 `verify-isolated-engine.mjs` 曾把 0.3 的 `/plugins-launcher`、`/rescue` 未登录 401 body 硬断言为 drydock 中文文案；0.3 由 webserver 先拦截返回 `unauthorized`，所以 33080 上得到过 **13 PASS / 2 FAIL 的假失败**。新脚本按 DSH 版本分支断言。

## 2. 现实环境口径（2026-12-25 查询）

**GitHub-hosted runner 标签**（来源：[actions/runner-images README](https://github.com/actions/runner-images)，只取固定标签，不用 `-latest` 以免镜像漂移）：

| 用途 | 标签 | 说明 |
|---|---|---|
| Windows web | `windows-2025`（Windows Server 2025）、`windows-2022` | hosted runner 没有 Windows 11 消费者桌面；这是最接近的服务器环境 |
| Linux web | `ubuntu-24.04`、`ubuntu-26.04` | x64 |
| macOS web | `macos-26`（arm64）、`macos-15-intel`（x64） | 两种常见 Apple Silicon / Intel 架构 |
| 桌面宿主 | 无 hosted 标签 | 真实 Electron 桌面不在 hosted runner 伪造；见 §7 |

**版本约束**（`npm view @deepseek-ai/dsh@<ver>` 与 `package.json`）：

| 组件 | 约束 / 实测 |
|---|---|
| drydock `engines.node` | `>=22.12.0` |
| drydock `engines.dsh` | `>=0.1.7-rc.2 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0`（覆盖 0.2.2-rc.5 与 0.3.0-rc.1+） |
| DSH 0.2.2-rc.5（最后一个 0.2 rc） | engines `node >=24.9.0`；后续 0.2.3 只有 alpha（未纳入必需矩阵） |
| DSH 0.3.0-rc.2 / rc.4 / rc.5 | engines `^24.22.3 || >=26.13.1` |
| 查到的 npm DSH dist-tags | `latest=0.3.0-rc.4`、`next=0.3.0-rc.5`、`alpha=0.4.0-alpha.1` |
| pnpm 11 | 要求 Node `>=22.13`；所以完整 `npm test` 用 Node 22.24.0 / 24.22.3 / 26.15.0，**Node 22.12.0 只跑不装 pnpm 的最低线构建腿** |

代表版本选 **0.2.2-rc.5**（0.2 线最后 rc）、**0.3.0-rc.2**（支持区间的第一个 0.3 rc）、**0.3.0-rc.4**（npm `latest`）、**0.3.0-rc.5**（npm `next`，当前 3080 实际运行线）。

## 3. GitHub Actions 结构（`.github/workflows/test.yml`）

触发：`push` 到 `master`、所有 `pull_request`、`workflow_dispatch`。权限 `contents: read`，无 `id-token`；concurrency `test-${{ github.ref }}`。8 个 job 定义，展开为约 31 个作业实例（矩阵 + report）。**没有 job 级 `continue-on-error`**；平台不适用断言必须在测试中显式 SKIP 或做平台分支的真实断言。

| job | 实例数 | 运行环境 | 内容 |
|---|---:|---|---|
| `unit` | 11 | win2025 × Node 22.24.0/24.22.3/26.15.0；win2022 × 24.22.3；ubu24 × 三条 Node；ubu26 × 24.22.3；macos-26 × 24.22.3/26.15.0；macos-15-intel × 24.22.3 | `npm ci` + pnpm 11 + `npm test`（全量 Node/契约/渲染/集成/启动器/策略/host 测试） |
| `min-node` | 2 | win2025 / ubu24，Node 22.12.0 | 不装 pnpm（其要求 >=22.13）；`node build.mjs` + `workflow-check` + `test-workflow-check` + `test-bundle`，守住 `engines.node` 最低声明线 |
| `gate-check` | 1 | winserver 2025，Node 24.22.3 | `workflow-check` + `gate-check`（compat/channels/schema/vendor/docs/pack）+ `test-channels` + `test-ci-report` |
| `audit` | 1 | ubuntu-24.04，Node 24.22.3 | C-07 运行时依赖审计 `npm audit --omit=dev --json --audit-level=high`（重试 + 网络不可用放行；见 §6） |
| `pack` | 1 | ubuntu-24.04，Node 24.22.3 | `npm pack` 一份候选 tgz → artifact `drydock-candidate-tgz`，所有 smoke 共用、校验同一字节 |
| `engine-smoke` | 12 | 6 个固定 OS 标签 × 代表 DSH 版本 | 安装隔离 `@deepseek-ai/dsh@<ver>` → `verify-isolated-engine`；见下表 |
| `desktop-contract` | 2 | win2025 + macos-15-intel，Node 24.22.3 | build + `test-desktop` + `test-dd13-host` + `test-preflight-desktop`；job 名明确 **not real Electron**（macos-26 arm64 的同批契约由 unit/engine-smoke 的 macos-26 腿覆盖；hosted macos-26 该 job 排队 12–16 分钟仍被 cancelled 无 steps，故换可用 Intel 池） |
| `report` | 1 | ubuntu-24.04，Node 24.22.3 | `if: always()`、`needs` 全部 → 下载 `ci-evidence-*` → `ci-report --dir --out` 写 Markdown + `GITHUB_STEP_SUMMARY` → 上传 `ci-matrix-report` |

### 3.1 engine-smoke 矩阵（12 条代表抽样，不是笛卡尔积）

| id | Runner | Node | DSH |
|---|---|---|---:|
| `win2025-n24-dsh022rc5` | windows-2025 | 24.22.3 | 0.2.2-rc.5 |
| `win2025-n24-dsh030rc4` | windows-2025 | 24.22.3 | 0.3.0-rc.4 |
| `win2025-n26-dsh030rc5` | windows-2025 | 26.15.0 | 0.3.0-rc.5 |
| `win2022-n24-dsh030rc2` | windows-2022 | 24.22.3 | 0.3.0-rc.2 |
| `ubu24-n24-dsh022rc5` | ubuntu-24.04 | 24.22.3 | 0.2.2-rc.5 |
| `ubu24-n24-dsh030rc4` | ubuntu-24.04 | 24.22.3 | 0.3.0-rc.4 |
| `ubu24-n26-dsh030rc5` | ubuntu-24.04 | 26.15.0 | 0.3.0-rc.5 |
| `ubu26-n24-dsh030rc2` | ubuntu-26.04 | 24.22.3 | 0.3.0-rc.2 |
| `macos26-n26-dsh030rc5` | macos-26 | 26.15.0 | 0.3.0-rc.5 |
| `macos26-n24-dsh030rc4` | macos-26 | 24.22.3 | 0.3.0-rc.4 |
| `macos15intel-n24-dsh030rc5` | macos-15-intel | 24.22.3 | 0.3.0-rc.5 |
| `macos15intel-n24-dsh022rc5` | macos-15-intel | 24.22.3 | 0.2.2-rc.5 |

每个 OS 家族同时有 0.2 与 0.3；四个 DSH 版本都出现；Windows 2022/2025 与 macOS 两种架构都出现。smoke job 的步骤是：`npm ci` → 下载 pack artifact → `pnpm/action-setup@v4`（DSH 的 `dsh plugin add` 会 spawn pnpm）→ `npm install --prefix "$RUNNER_TEMP/dsh-runtime-<id>" @deepseek-ai/dsh@<ver>` → 隔离 home + **`--profile web`** + 端口 33080 跑 `verify-isolated-engine --dsh-prefix … --expected-dsh … --lane <id> --evidence …` → `if: always()` 上传 `ci-evidence-<id>`。

## 4. 本地 smoke 与 33080（和 CI 同一条验收链）

```powershell
# 0.3.0-rc.5 真引擎；本机既有 runtime 路径示例
node tools/dev/verify-isolated-engine.mjs `
  --tgz E:\harness\项目\dsh-drydock\dsh-drydock-1.3.1-rc.1.tgz `
  --dsh-prefix E:\harness\.dsh-tmp\dsh03-rc5-runtime `
  --expected-dsh 0.3.0-rc.5 `
  --home E:\harness\.dsh-tmp\ci-lead\home-rc5 `
  --profile web --port 33080 --lane win-local-dsh030rc5 `
  --evidence E:\harness\.dsh-tmp\ci-lead\evidence\win-local-dsh030rc5.json

# 报告（可重复汇总多份 evidence；--dir 下只认 drydock-engine-smoke/*）
node tools/dev/ci-report.mjs --dir E:\harness\.dsh-tmp\ci-lead\evidence --out E:\harness\.dsh-tmp\ci-lead\ci-report.md
```

`verify-isolated-engine` 关键接口：

- `--tgz <tgz>`（必填）、`--home <隔离 DSH_HOME>`、`--profile <name>`、`--port <port>`（默认 33080；3080/3081 拒绝）、`--keep`。
- `--dsh-prefix <runtime>`：从 `<runtime>/node_modules/@deepseek-ai/dsh/package.json` 取 bin/version；也可用 `DSH_VERIFY_DSH_BIN` 或 PATH 的 `dsh`。`--expected-dsh` 校验版本一致。
- `--evidence <json>`：成功、失败、参数错都写 `drydock-engine-smoke/1` 结构化证据（平台、Node、DSH、drydock、tgz sha256、checks/failures、lane；**不含 token/cookie**）。
- `--lane <label>` 是矩阵里的唯一 id；`--reap-leftover` 仅用于显式清理已验证的同 profile/同端口残留，默认只停本次自己启动的引擎。
- **`--profile web` 才测 local 策略**：1.3.1 的 `factsOf` 只认 `profileContext.name === 'web'|'desktop'`。自定义 profile 名（`t114` 等）会按设计安全回退 `unknown/safe/read-only`；脚本对自定义名只断言这个回退并记一条 `SKIP(policy-local-web-profile)`，**不伪造 local PASS**。CI 每个 job 用独立 home，所以可以安全使用 `--profile web`。
- 跨平台：端口用 Node `net` 探测；停止用 child 自己的 pid（Windows `taskkill /T /F`；POSIX 进程组 SIGTERM→SIGKILL）；Windows/Linux/macOS 都可用。

本地 33080 实跑（2026-12-25，本机 Node 26.15.0，候选 tgz sha256 `76f2ce9b…fa5ca`）：

| 场景 | 结果 | 证据 |
|---|---|---|
| DSH 0.3.0-rc.5，`--profile web`，33080 | **26 PASS / 0 FAIL / 0 SKIP**（10.9s） | `.dsh-tmp/ci-lead/evidence/win-local-dsh030rc5.json` |
| DSH 0.2.2-rc.5，`--profile web`，33080 | **26 PASS / 0 FAIL / 0 SKIP**（14.1s） | `.dsh-tmp/ci-lead/evidence/win-local-dsh022rc5.json` |
| 旧脚本首轮（re-check） | 13 PASS / 2 FAIL（401 文案 stale）；已由版本分支修掉 | `.dsh-tmp/drydock-131-verify-33080.log` |
| 合成失败报告演示 | 4 FAIL / 1 invalid / 1 ignored → exit 1，按 4 类失败归并 + invalid/ignored 明列 | `.dsh-tmp/ci-smoke-tools/demo-report.md` |

## 5. 实测发现的真实差异与常见问题

这些是 CI 要**正确反馈**的典型事项，不是一律判成「产品坏了」：

1. **0.2 vs 0.3 的未认证响应不同**：0.2.2-rc.5 下 `/rescue`、`/plugins-launcher` 无 cookie 会进入 drydock，返回 401 + 139 B 中英文文案；0.3.0-rc.5 由 webserver 先拦，401 body 是 `unauthorized`（两类下 `/` 无 cookie 也都是 webserver 401）。带 `dsh-auth-*` cookie 后两者都是 `/rescue` 200 HTML（15923 B）、`/plugins-launcher` 200 JSON、`client.js` 200（226114 B）。**正确的断言按宿主版本分支，不把 0.2 的文案硬套 0.3**。
2. **local 策略与 profile 名**：1.3.1 只对官方 `web`/`desktop` 授予官方事实；自定义 profile 名在 0.2 与 0.3 都安全回退 read-only。CI 要用 `--profile web` 才是测 local 策略，否则应把它当安全回退 SKIP，不能算包坏。
3. **`policyStatus` 返回的是 `DrydockPolicy` view 本身**（不是 `{policy}`）；`list` 才把同一 view 放在 `value.policy`。2 个版本一致的 local 结论：`form=web, adapter=official-web, mode=local, probe.phase=ok`（0.2 probe.version=`0.2.2-rc.5`、entries=207；0.3.0-rc.5 entries=241）。
4. **临时路径 canonicalize**：GitHub Windows runner 的 `TMP` 可能是 8.3 短名（`RUNNER~1`），macOS `/var/folders` 是指向 `/private/var/folders` 的符号链接；1.3.1 的 `regularDirectory` 要求 `realpath==resolve`（防链接父目录），因此测试夹具必须先 `realpathSync.native(tmpdir())`。这解释并修掉了 `test-dd13-host`、`test-market-rehearse`、`test-launcher`、`test-desktop-console`、`test-profile-snapshot`、`test-fix-g1-core-lock`、`test-mod-list`、`test-escape-hatch`、`test-fix-g1-rescue-xss` 在 Windows/macOS 上的假红。**双保险**：`unit` 与 `desktop-contract` 的测试 step 把 `TMPDIR`/`TEMP`/`TMP` 统一指向 `${{ runner.temp }}`（step 级 env 才能用 runner 上下文），使后续任何 `tmpdir()` 夹具也拿到规范真实路径。
5. **干净 checkout 的 `lib/client.js` 白名单时序**：`gate-check` 曾在 `npm pack`（prepack 构建）**之前**展开 `package.json.files`，CI 无旧构建产物 -> 刚落盘的 `lib/client.js` 被误报不在白名单；改为 pack/fallback build 之后展开。本地有旧构建产物时不会暴露。
6. **Linux Node 26 的 `/proc/<pid>/comm`**：真实值是 `node-mainthread`（Node 24 上曾为 `MainThread`）；C-07 测试改为接受 node/mainthread 系列真实值，不是静默跳过。
7. **Windows 上自卸载后立刻重装的 pnpm 夹具**：`test-integration` L9 分支②重装同一本地 tgz 在 GitHub Windows runner 第一次 `pnpm add` 偶发 EPERM（status 4294963248），重试可成功；测试对夹具重装做最多 3 次重试并打印 WARN，不改被断言的卸载/历史语义。本机 Node 24 复现同型 `[ERR_SQLITE_ERROR]`（pnpm 11 在旧 store 上）；GitHub 的全新 store 只表现重试可过的 EPERM。不是产品写入 bug。
8. **audit 空 stdout 的 Ubuntu/npm 差异**：ubuntu-24.04 的 `npm audit --omit=dev --json --audit-level=high` 在无漏洞时曾出现空 stdout + exit 0；脚本在 **exit 0 且无 `data.error`** 时明确记「按退出码通过（stdout 为空/无 metadata）」，有 JSON 且 high/critical>0 仍 FAIL；exit≠0 且无法解析仍重试/走原网络波动放行口径。Windows 同版本正常输出 JSON。
9. **desktop-contract 不是 Electron 真机**：真实 .vbs/注册表自启只 Windows；POSIX 的 E2 自愈测试显式 SKIP（带原因）。`test/test-rescue-external` 仍跑其它跨平台 E1 契约。
10. **毫秒时钟抖动**：`test-host-strip` 的 `--refresh` 断言要求 `profiledAt` 变化；高速 Ubuntu Node 26 上前后两次可落在同一毫秒，测试在 force 前等待 5ms（不改产品时钟精度）。仅测试夹具时序，不是产品缺陷。

## 6. 报告怎么读

- GitHub Actions → 本次 run → 汇总页 **Job Summary** 有 `ci-report` 生成的 Markdown；Artifacts 里有 **`ci-matrix-report`**（汇总）和各 `ci-evidence-<id>`（单 lane 原始 JSON）。
- 报告全局判定：`✅ 全部通过` / `❌ 存在失败，且证据不完整` 等；先看「证据矩阵」找 FAIL 的 Lane，再读「失败详情」与「失败归类与排查建议」；invalid/ignored 文件会单独列出，不会静默丢。
- 常见 `failures[].category`：`install-failed`（装包/pnpm/版本不适用 → 看 dsh engine、pnpm 是否存在、Node 版本、网络）、`entry-missing`（页面/客户端未挂载 → 看 DSH 版本适配/构建产物/注入项）、`dsh-auth-contract`（未认证/带 cookie 状态与宿主版本不符）、`policy-not-local`（web 策略没落到 local → 是否用官方 `web` profile、宿主事实/权限/锁）、`version-mismatch`、`tgz-input`、`runtime-missing`、`lifecycle`（端口/进程清理）。
- 单条 smoke job 自己失败会让合并门禁红；report job 只是汇总（`if: always`），即使某个 smoke 失败也会产出可读报告并上传（除非零证据/无效证据，此时 ci-report 非 0 并在日志中说明）。
- 本地报告：`node tools/dev/ci-report.mjs --dir <evidence目录> --out <md>`；`--strict` 才会因任一 FAIL evidence 返回非 0（CI 不传 `--strict`，由各 smoke job 承担门禁）。

## 7. 真实桌面（Electron）——手动 / self-hosted，自动 CI 不伪造

GitHub-hosted runner 没有官方 DSH Desktop 安装源 / GUI 会话；因此自动 CI 的 `desktop-contract` 只验证：

- `test-desktop.mjs`（`cordis.patch.yml` 条件 `disabled`、`hostForm`、引擎区间等纯逻辑）；
- `test-dd13-host.mjs`（真实 PluginManagerPro + Typert codec 的 web/desktop/community 三表单、31 个写入口拒绝、队列再验、指纹重探；desktop 为只读 `official-desktop`）；
- `test-preflight-desktop.mjs`（Windows/macOS 安装目录、app.asar、asar.unpacked、资源目录 fixture 语义；在 Windows 2025 + macOS 15 Intel 上跑）。

真实桌面发布前的手动清单（在对应机器执行，不写入自动绿灯）：

1. Windows 11 + 官方 DSH Desktop 0.2.2-rc.5（参考宿主）及 macOS 官方桌面（有可用版本时）：用**桌面自带 CLI**（`resources/runtime/cli/bin/dsh.cmd` 或对应 dsh）装候选 tgz 到 `desktop` profile，重启桌面版。
2. 看官方插件页仍保留、插件列表中可见 drydock；`snapshot.hostForm=desktop`；不注册 `main`/`sidebar.panellist`/`settings.plugins.tab`；3081/3082 在桌面运行中只读（409 `desktop-managed`/`desktop-locked`），修复/预览只读可用。
3. 记录桌面壳版本 / DSH 内核版本 / 证据到发布内部区；桌面 0.3 如果没有可用宿主，明说未测，不得因 web 绿灯写成已适配。

## 8. 边界与已知未覆盖

- 0.2 只取 0.2.2-rc.5；0.2.3-alpha.\* 不进入必需矩阵（alpha），可另跑 canary。
- 0.3 取 rc.2 / rc.4 / rc.5 三个代表，不代表所有 rc 都逐一跑过；0.3 稳定版 / 0.4 alpha 不在支持区间。
- Windows hosted runner 是 Server 2022/2025，不是 Windows 11 家庭版或 Windows 10 桌面；真实 Win11 桌面（Electron/UAC/注册表/用户环境）仍需手动复核。
- 自动 CI 不在真机运行 DSH Desktop Electron；`desktop-contract` 是形态/契约级验证（见 §7）。
- `engine-smoke` 使用的端口 33080 是每个隔离 job 内部地址；不接触 3080/3081/3082，也不对真实用户 profile 写入。每个 job 用隔离 `$RUNNER_TEMP/home-<id>` 与 `--profile web`，结束清 profile/停自身引擎。
- 周期触发：新 test.yml 只有 `push master`、`pull_request`、`workflow_dispatch`，不含每晚定时；需要每晚可另加 `schedule`（当前先按变更触发控成本）。
- `release.yml` 仍是 `windows-latest` verify 后 OIDC 发布；本矩阵在 PR/master 上提供更广环境证据，**不改变发布通道**（1.3.1-rc.1 仍只应投 `next`，不升 `latest`）。

### 待优化（TODO）标记

> 用户 2026-12-26 要求：对有问题的两个测试打上 `待优化` 标记。以下是 2026-12-25 PR run `51812391358` 里最后两个异常项的标记（**均不是断言失败**，是 hosted `macos-26` arm64 调度问题）；以及两处已观察到的瞬时/时钟类不稳定，一并保留为待优化观察。

| 项 | 标记 | 现象 / 原因 | 处理 |
|---|---|---|---|
| `unit / macos-26 / node 26.15.0` | **TODO(待优化)** | 2026-12-25 run `51812391358`：16:10:48→16:25:49 排队 15 分钟、`steps=[]`，被后续 push 的并发取消；同一 lane 在 run `51810114229` 等前轮已通过。工作流矩阵条目已加 `TODO(待优化)` 注释 | 保留门禁，不放松；待优化 macos-26 runner 调度/重试策略或换车道 |
| `engine-smoke / macos26-n24-dsh030rc4 / macos-26 / node 24.22.3 / dsh 0.3.0-rc.4` | **TODO(待优化)** | 同上：16:10:59→16:26:08 排队约 15 分钟无 steps 被并发取消；run `51810114229` 的 12/12 engine-smoke 已包含它并 PASS 26/0/0。矩阵条目已加 `TODO(待优化)` 注释 | 保留门禁，不放松；与上项一起优化 macos-26 队列 |
| `test-host-strip` 的 `profiledAt` 断言 | 待优化（观察） | 高速 Linux runner 上 force 前后同毫秒偶发；已加 5ms 等待并复跑通过 | 测试时序加固已落地；仍列观察项 |
| macOS Intel + DSH 0.2.2-rc.5 的 `policyStatus` 探查 | 待优化（flaky） | run `51807754033` 曾 `probe-failed`（旧 smoke 误 SKIP）；下一轮 strict 同 lane 26/0/0 local 通过 | smoke 已收紧为 `policy-not-local` FAIL，不再 SKIP；疑似 1400ms probe timeout，候选 `dd13-runtime` 的探查超时/重试待后续优化（勿写成已修复） |

## 9. 2026-12-25 实跑记录

PR：<https://github.com/nonentity303/dsh-drydock/pull/27>（**已 MERGED**，fast-forward 到 master `1ac30bf`；2026-12-26 00:26 UTC 合入）。**发布**：tag `v1.3.1-rc.1` → `1ac30bf`；Release run `51814316453` verify+publish 成功；npm **`next=1.3.1-rc.1`**、`latest=1.3.0`、`desktop=1.2.3-desktop.1`；GitHub Pre-release <https://github.com/nonentity303/dsh-drydock/releases/tag/v1.3.1-rc.1>（asset sha256 `76f2ce9b…fa5ca` 与 registry 相同，attestation 端点 200 / 2 条）。未装 3080。

- **run `51810114229`（`60a352a`）**：30 个 job 成功 —— `unit` **11/11**（Win2025/2022、Ubuntu24.04/26.04、macOS 26 arm64 + macOS 15 Intel；Node 22.24.0/24.22.3/26.15.0）、`min-node` 2/2、`gate-check`、`audit`、`pack`、**`engine-smoke` 12/12（各 26 PASS / 0 FAIL / 0 SKIP）**、`desktop-contract` Windows、`report`（ci-report 报告 artifact：**12 valid / 12 PASS / 0 FAIL**，Windows 4 + macOS 4 + Linux 4）。唯一非成功项：`desktop-contract / macos-26` 连续两轮排队 12–16 分钟未分到 hosted runner，GitHub 标 `cancelled`、`steps=[]`（不是测试失败）；故把该腿改到 `macos-15-intel`，macOS 26 arm64 的同批契约仍由 unit/engine-smoke 的 macos-26 腿覆盖。
- **run `51812391358`（`f1cec43`）最终**：**28 成功 / 2 cancelled / 0 failed 断言**。被取消的是仍在排队的 `unit / macos-26 / node 26.15.0` 与 `engine-smoke / macos26-n24-dsh030rc4`（`steps=[]`，因后续 push 触发并发取消；已按要求在 workflow 矩阵条目与 §8 表中加 `TODO(待优化)` 标记）。随后 PR #27 快进合入 master（`1ac30bf`），触发 master Test run `51814306055`。

本轮真跑曾观察到一次 **macOS-15-Intel + DSH 0.2.2-rc.5 的 `policyStatus` 返回 `web/safe/read-only/probe-failed`**（旧 smoke 对 0.2 RPC 的可用形状误走 SKIP）；下一轮同一 lane 在收紧断言后得到 local（26/0/0），说明该次是慢启动/探查超时类瞬时失败，仍应作为 flaky 风险观察。CI 现在只要 RPC 返回可识别策略对象而 web profile 非 local，就明确 FAIL `policy-not-local`，不再静默 SKIP。

本机全量 `npm test`（最终 CI 改动后）：`E:\harness\.dsh-tmp\ci-lead-npm-test.log`，exit 0。33080 真引擎 0.3.0-rc.5 / 0.2.2-rc.5 均 26 PASS / 0 FAIL / 0 SKIP（见 §4）。
