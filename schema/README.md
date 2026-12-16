# drydock 证据 schema（evidence / matrix / badge）

本目录的三份 JSON Schema（draft 2020-12）描述 drydock **实测证据**的机读形态，供 CLI、索引页、
后续供稿包（T6）使用。三份文件**不是手写的**：它们由 `lib/evidence-schema.mjs` 里的 zod 定义生成，
所以改了字段请改 zod 再重新生成，不要直接编辑生成物。

| 文件 | 对应数据 | 一句话用途 |
|---|---|---|
| `evidence-v1.json` | `schema: "drydock-evidence/1"` | 单插件、单宿主、一次实测的完整证据（落盘在 `evidence/*.json`） |
| `matrix-v1.json` | `schema: "drydock-matrix/1"` | 把多份未过期证据汇总成一张索引表（`matrix.json`） |
| `badge-v1.json` | `schema: "drydock-badge/1"` | 给索引/详情页用的最小字段（插件 + 宿主 + 结论 + 有效期） |

## 1. 字段

### evidence-v1.json（单次实测）

| 字段 | 类型 | 说明 |
|---|---|---|
| `schema` | 字面量 `"drydock-evidence/1"` | 数据版本；字段不兼容就换代，不做静默迁移 |
| `tool.name` / `tool.version` | string | 产出证据的工具（`dsh-drydock` 及其版本） |
| `host.form` | `web` / `desktop` / `unknown` | 宿主形态，与 `lib/host-profile.mjs` 的 `HOST_FORMS` 同口径 |
| `host.version` | string 或 `null` | 宿主版本；取不到写 `null`，**不编版本号** |
| `host.kernel` | string 或 `null` | DSH 内核版本 |
| `host.shell` | string 或 `null` | 桌面壳版本；web 形态与取不到时都是 `null` |
| `profile.name` | string | 隔离 profile 名（只记名字，不落绝对路径） |
| `plugin.name` / `plugin.version` | string | 被测插件 |
| `plugin.spec` | string | 请求形态（本地 `.tgz` 路径或 `name@version`） |
| `plugin.tarballSha512` | 128 位小写 hex 或 `null` | 本地 tarball 的 sha512；取不到写 `null` 并由 `checks` 说明 |
| `checks[].id` | string | 检查项标识（如 `spec-parse`、`loadable-declaration`） |
| `checks[].ok` | boolean | 这一项是否通过；失败**不静默**，必须带可读 `detail` |
| `checks[].detail` | string（非空） | 中文说明：通过说测了什么，失败说为什么 |
| `checks[].skipped` | `true`（可选） | 只允许 `true`：该项**没有执行/未实现**，不产出假 pass |
| `verdict` | `pass` / `warn` / `fail` | 总体结论；没有模糊档 |
| `testedAt` / `expiresAt` | ISO 时间（UTC，`Z` 结尾） | 实测时间与失效时间（默认 `testedAt + 30 天`） |
| `evidenceHash` | 64 位小写 hex | 对「除 `evidenceHash` 外的规范化 JSON」取 sha256，用于校验证据没被改过 |

`checks` 至少一项；时间只接受 `new Date().toISOString()` 那种 UTC 形态（带时区偏移的写法会被拒绝，
避免同一时刻出现两种字符串）。

### matrix-v1.json（汇总）

| 字段 | 说明 |
|---|---|
| `schema` | 字面量 `"drydock-matrix/1"` |
| `generatedAt` | 生成本矩阵的时间 |
| `tool` | 见上，`{name, version}` |
| `entries[]` | 每条 = 一份**未过期**证据的索引：`host`、`plugin`、`verdict`、`testedAt`、`expiresAt`、`evidencePath`（相对仓库根，不写绝对路径）、`evidenceHash` |
| `skippedExpired` | 被跳过的**过期**证据条数（跳过要计数，不静默） |

### badge-v1.json（徽章）

| 字段 | 说明 |
|---|---|
| `schema` | 字面量 `"drydock-badge/1"` |
| `plugin` | `{name, version}` |
| `hostRange` | **实测宿主标识**，形如 `web/0.2.2-rc.5`，不是 semver 兼容范围；宿主版本取不到时写 `web/unknown`（不编版本号） |
| `verdict` / `testedAt` / `expiresAt` | 取自证据 |
| `evidenceUrl` | 证据的可访问地址；drydock 不托管在线地址，默认给仓库内相对路径 |

## 2. 过期策略（默认 30 天，过期即失效）

- 证据生成时按 `expiresAt = testedAt + 30 天` 计算（`DEFAULT_TTL_DAYS = 30`，可配）。
- **判定口径**：`now >= expiresAt` 即过期（毫秒级比较，不向下取整——恰好第 30 天那一刻就算过期）。
  证据里已有 `expiresAt` 时以它为准；只有 `testedAt` 时按 `ttlDays` 现场推算；时间无法解析时**按过期处理**（宁可不背书）。
- 过期证据：不进入 `matrix.json`（只计入 `skippedExpired`）、不能用来生成 badge、人读摘要里会标「已过期」。
- 过期**不续期、不自动重测**：重新实测才会产生新证据。

## 3. 对外口径：不永久背书

- 证据只声称「在**某个宿主**、**某个时间点**、按**某个检查清单**测过」，不声称兼容、不构成认证、
  不承诺长期支持；`pass` 也只对当时的输入（spec + 宿主版本 + 工具版本）成立。
- `fail` 的证据同样落盘并展示——不让失败悄悄消失；`checks[].skipped` 明示没测的部分。
- badge 的 `hostRange` 是实测宿主标识（`形态/版本`），**不是兼容矩阵**；过期后 badge 失效。

## 4. 生成与校验

```bash
# 生成（原子写：tmp + rename）
node tools/dev/gen-schema.mjs --write

# 校验：重新生成并与磁盘逐字节比对（一致退出 0，差异退出 1 并打印摘要）
node tools/dev/gen-schema.mjs --check
```

- 生成参数固定为 `z.toJSONSchema(schema, { target: "draft-2020-12" })`；对象键**递归按字母序**排序、
  2 空格缩进、末尾换行，同一份 zod 定义生成的结果逐字节稳定。
- 数据里的 `schema`（如 `"drydock-evidence/1"`）是**数据版本号**；JSON Schema 的 `$schema` 是规范声明；
  两者不是一回事。
- 每份 schema 的 `$id` 使用 RFC 2606 保留域名 `dsh-drydock.invalid`，**故意不可解析**：它只是标识符，
  不会联网取用。
- 本目录只由 `tools/dev/gen-schema.mjs` 写入；手改生成物会被 `--check` 判为不一致。
