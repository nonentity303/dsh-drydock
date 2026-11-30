# drydock 实测证据样例（evidence/）

本目录是 `dsh-drydock` **浅档实测**的样例证据：由 `bin/drydock-verify.mjs` 对**本地 tarball** 离线跑出来，
再用 `bin/drydock-matrix.mjs` 汇总成仓库根的 `matrix.json`。

> 口径先说清：证据只声明「**在某个宿主、某个时间点、按某个检查清单测过**」，
> **默认 30 天有效，过期即失效**；它不构成兼容承诺、不做认证、不提供长期支持（`pass` 也只对当时的
> spec + 宿主版本 + 工具版本成立）。失败证据同样落盘并进矩阵——不让失败悄悄消失。

## 1. 内容

| 文件 | 说明 | 本次结论 |
|---|---|---|
| `dsh-drydock@1.1.0-rc.2.json` | 对 `dsh-drydock-1.1.0-rc.2.tgz`（从 GitHub Release 下载或 `npm pack` 自建，**离线**跑）的浅档实测 | `pass`（5 项全通过） |
| `samples/drydock-broken-sample@0.0.1.json` | **故意失败**样例：包内 `dsh.bundle.patch` 指向的 `./missing.patch.yml` 不存在 | `fail`（`loadable-declaration` 失败） |
| `samples/fixtures/drydock-broken-sample-0.0.1.tgz` | 上面失败样例用的坏 tgz（tar+gzip 手造，仅含 `package.json` 与 `README.md`） | — |
| `../matrix.json`（仓库根） | **只汇总本目录顶层**的真实证据（不含过期；过期条数记 `skippedExpired`）；`samples/` 是刻意保留的反例，**不进矩阵** | 1 条，跳过过期 0 份 |

宿主事实：`web` 形态 / 内核 `0.2.2-rc.5`（版本来源：`@deepseek-ai/dsh-app-boot` 的 `package.json`，
即宿主 `evaluatePluginCompatibility` 用的 runtimeVersion；`probeHostVersion` 读不到时按这个只读兜底）。

## 2. 复现命令（全部相对仓库根、离线、不装任何东西）

```bash
# ① 真包浅档实测（应 exit 0，verdict=pass）
node bin/drydock-verify.mjs ./dsh-drydock-1.1.0-rc.2.tgz --out evidence   # tgz 需先从 Release 下载或 npm pack 产出

# ② 故意失败样例（应 exit 1，verdict=fail，证据照常落盘；输出到 samples/ 以免污染矩阵）
node bin/drydock-verify.mjs evidence/samples/fixtures/drydock-broken-sample-0.0.1.tgz --out evidence/samples

# ③ 汇总矩阵（写仓库根 matrix.json）并校验
node bin/drydock-matrix.mjs --write
node bin/drydock-matrix.mjs --check      # 矩阵最新且无过期证据 → exit 0

# ④ 取徽章（中文 Markdown；加 --json 取 badge-v1 片段）
node bin/drydock-badge.mjs dsh-drydock --markdown
```

注意：

- 证据**30 天后自动过期**（`expiresAt = testedAt + 30 天`）。过期后 `drydock-matrix --check` 会 exit 1、
  `drydock-badge` 会挑不到未过期证据——这是设计行为，重跑 `drydock-verify` 产生新证据即可，**不续期**。
- 验证只读本地 tarball（`npm pack` 产物，包根目录 `package/`）；`包名@版本` 这类 registry spec 会被明确拒绝
  （`code=spec-unavailable`，registry 安装实测属 T5），不联网、不下载。
- `--deep` 只登记 T5 的两项（`deps-resolvable` / `boot-smoke`）为 `skipped:true`，结论降为 `warn`；不会假装跑过。

## 3. 证据地址与「不永久背书」

- `evidence/` **不进 npm 包**，所以 badge 的 `evidenceUrl` 指向仓库：
  `https://raw.githubusercontent.com/nonentity303/dsh-drydock/master/evidence/<文件名>`。
- badge 里的 `hostRange` 是**实测宿主标识**（`web/0.2.2-rc.5`），不是 semver 兼容范围；
  宿主版本取不到时写 `web/unknown`，不编版本号。
- 当前徽章输出（由 `node bin/drydock-badge.mjs dsh-drydock --markdown` 生成）：

```markdown
**dsh-drydock@1.1.0-rc.2** 在 web/0.2.2-rc.5 宿主上 drydock 实测：通过（pass）；2026-11-30 测试，**2026-12-30 到期**，过期即失效、不构成永久兼容背书。[证据](https://raw.githubusercontent.com/nonentity303/dsh-drydock/master/evidence/dsh-drydock@1.1.0-rc.2.json)
```

## 4. 泄露纪律

证据里只允许出现：包名/版本、文件名、sha512、宿主形态与版本、工具版本、ISO 时间、检查结论。
**不写**绝对路径、家目录、用户名、任何凭据类信息——`test-evidence.mjs` 与
`test-evidence-cli.mjs` 都有正则扫描断言（用户目录两种写法、`/home/`、`AppData/`、盘符绝对路径，
以及凭据类词汇：令牌、密码、认证头等）。

`reproducible` 检查项记录的是 spec **文件名**（不是路径）与命令 `node bin/drydock-verify.mjs <文件名>`，
因此在任何机器上重跑都得到同一条可复现描述。
