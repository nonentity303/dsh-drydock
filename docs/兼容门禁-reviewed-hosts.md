# 兼容门禁与 reviewed-hosts 复核表

> 实现：`lib/compat.mjs` + `compat/reviewed-hosts.json`；测试：`test-compat.mjs`；接线：`lib/preflight.mjs`（`preflightHostGate` 薄壳）与 `lib/index.js`（install/update/市场安装前的门禁）。
> 本文写清三件事：**门禁凭什么拦**、**表怎么维护**、**为什么不构成背书**。

---

## 1. 它解决什么问题

drydock 会在用户 profile 里执行 `pnpm add`（安装 / 更新 / 市场一键安装 / 下载目录自动安装）。
插件可以在自己的 `package.json` 里声明「我要求哪个 DSH 版本」：

- `engines.dsh`：**存在时单独裁决**，`semver.satisfies(runtimeVersion, range, { includePrerelease: true })`；
- 否则逐个检查 `peerDependencies` 里 `@deepseek-ai/dsh` 与 `@deepseek-ai/dsh-*` 的范围
  （`workspace:^` / `workspace:~` / `workspace:*` 视为「当前版本」）；
- 不满足 → **宿主拒绝加载该插件**。

这不是 drydock 的偏好，是宿主 `@deepseek-ai/dsh-app-boot` 的 `evaluatePluginCompatibility` /
`unmetRequirements` 的加载判定。所以 drydock 在动手装之前先问三个问题：

1. **这个宿主我们复核过吗？**（内核版本 × 桌面壳版本两个维度）
2. **目标包声明的要求，本机宿主满足吗？**（复刻宿主口径，不做第二套 semver）
3. **如果拒绝，用户有明确的出路吗？**（中文原因 + `--force` 的代价 + 审计留痕）

## 2. 双维度：内核 × 桌面壳

宿主 = **内核版本** + （桌面形态才有的）**桌面壳版本**。同一个插件在内核版本相同时，
桌面壳版本不同也可能表现不同（加载时序、端口、渲染进程），所以表里每条规则有两个范围：

| 字段 | 含义 | 取值 |
|---|---|---|
| `form` | 宿主形态 | `web` / `desktop`（`unknown` **不许写进表**） |
| `kernelRange` | **必填**。DSH 内核版本范围（= `@deepseek-ai/dsh-app-boot` 的 `package.json` 版本，也就是宿主判定用的 `runtimeVersion`） | 例：`>=0.2.2-rc.5 <0.3.0-0` |
| `shellRange` | 桌面壳版本范围。`null` = **该规则不适用于桌面壳（web 形态）**；`"*"` = 任意壳版本 | 例：`"*"`、`>=0.2.2-rc.5 <0.3.0-0`（桌面壳版本 = 桌面 runtime 的 `release.version`，不是 Electron 版本） |

匹配规则（`evaluateHostGate`）：`form` 必须相等 → `kernelRange` 必须命中 → `shellRange` 为 `null` 时要求
`form === "web"`，为 `"*"` 时不看壳版本，否则壳版本必须存在且命中。**一条规则只对它能证明的维度放行。**

## 3. 30 天过期即失效（不永久背书）

- 每条规则有 `reviewedAt`（实测时间）与 `expiresAt`（失效时间）；表头 `defaultTtlDays` 默认 **30** 天，
  某条规则没写 `expiresAt` 时按 `reviewedAt + defaultTtlDays` 计算。
- `expiresAt <= now` 的规则**不再产生 pass**：install/update 一律按「过期」拒绝（`review-expired`），
  repair/fix 降级为 warn。message 里会写清到期时间与复核时间。
- 为什么过期即失效：宿主与插件都在动。30 天前的实测不能代表今天的组合；「一次通过 + 永久绿」正是
  这类表最容易骗人的地方。**过期不是提醒，是失效**——过期之后 drydock 的态度与「没复核过」一样。

## 4. 三态语义（唯一权威表）

| 场景 | install / update | repair / fix |
|---|---|---|
| 命中**未过期**规则 | `pass`（`gate-pass`） | `pass` |
| 未命中（未验证宿主，含 `form=unknown`、取不到内核版本、表缺失/为空） | **`refuse`**（`unreviewed-host`） | `warn` |
| 命中但**已过期** | **`refuse`**（`review-expired`） | `warn` |
| 目标包 `engines.dsh` / DSH peers 不满足（复刻宿主判定） | **`refuse`**（`requirements-unmet`） | 同 `refuse`（这是硬事实，不是偏好） |
| 取不到目标包的 `engines` / `peerDependencies`（registry 元数据 / 归档清单读不到） | **`warn`**（`target-metadata-unavailable`，**不拦**） | `warn` |
| 目标包要求的 DSH peer 在本机找不到 | `warn`（`peer-missing`，不拦） | `warn` |
| `--force` / `DSH_DRYDOCK_FORCE_HOST=1` 且本应 refuse | 允许，但 `verdict=warn` + `forced=true` + **写审计**（`force-applied`） | 允许 |

要点：

- **`allowed=false` 时调用方必须不执行 pnpm**，返回中文可执行错误（`code: "host-gate-refused"`），
  写清：哪个维度没过、宿主版本是多少、规则命中的是哪条、确需强制时怎么强制。
- **取不到证据 ≠ 拒绝**：目标清单取不到只 warn（这是 §5.3 的硬要求）。但「宿主没被复核过」或
  「复核过期」是**确定结论**，按上表拒绝——两条口径不冲突：前者是证据缺失，后者是判定结果。
- repair/fix 一律不堵门：救援场景下用户已经在救火，门禁只能提醒不能拦。
- **强制生效时主 `code` 统一是 `force-applied`**；原始拒绝原因（`unreviewed-host` / `review-expired` /
  `requirements-unmet`）仍逐条留在 `reasons` 里，审计条目也一样——「放行了」不等于「没问题了」。
- 宿主内核版本**读不到**时不做 `requirements` 判定（拿 `null` 去比范围只会得出误导性的「不满足」），
  结论停在「未验证宿主」。这是刻意的：拒绝必须建立在确定的不匹配上。
- 判定的**幂等**：同一输入（同一 `host` / `target` / `now` / `table` / `force`）两次调用结果逐字节一致；
  `evaluateHostGate` 本身**不写任何文件**（审计由调用方显式调 `recordGateAudit`）。

## 5. 强制渠道与审计

| 渠道 | 用法 | 审计 |
|---|---|---|
| 环境变量 | `DSH_DRYDOCK_FORCE_HOST=1`（也认 `true` / `yes` / `on`；`0` / `false` 不算） | 必写 |
| 调用方参数 | `evaluateHostGate({ force: true })`（CLI/工具链用） | 必写 |

审计文件：**`<DSH_HOME>/.drydock/compat-audit.jsonl`**（机器级，不是 profile 级；`DSH_HOME` 口径与宿主一致：
非空 `$DSH_HOME` > `~/.dsh`）。一行一条 JSON：

```json
{"at":"2026-11-30T12:00:00.000Z","host":{"form":"web","kernel":"0.4.0","shell":null,"source":"host-profile.json"},"target":{"name":"dsh-x","version":"1.2.0"},"mode":"update","verdict":"warn","code":"force-applied","ruleId":"dsh-web-0.2.2-rc.5","forced":true,"force":{"env":true,"requested":true,"source":"env:DSH_DRYDOCK_FORCE_HOST"},"reasons":["unreviewed-host","force-applied"],"tool":{"name":"dsh-drydock","version":"1.1.0"}}
```

- 追加方式为 append（不重写历史）；写失败**不抛**、不阻断安装（只返回 `ok:false` 与中文原因）。
- 审计的目的是「事后能追责」，不是「事后算通过」：它**不会**把某条强制记录变成复核证据。

## 6. 「不永久背书」口径（对外统一说法）

drydock 是**插件变更的事务执行器 + 实测证据生产者**，不是认证机构。本文与代码里的用词必须照这个口径：

- 可以说：**「该宿主在某时间点被实测过，证据有效期 30 天」**；
- 不可以说：「兼容」「认证」「保证可用」「永久支持」；
- 表里只收**我们真的在本机 / 隔离引擎实测过**的宿主。没实测的一律不写，缺了就走 `unreviewed-host`
  ——**宁缺毋滥**。表缺一条的成本是「用户被提示一次」，写一条假规则的成本是「用户信了然后炸了」。

现状（截至 2026-12-16）：

- ✅ `web` 形态、内核 **0.2.2-rc.5** 已实测（隔离 `DSH_HOME` + 临时端口 33090 跑 `verify-isolated-engine`：
  15 PASS / 0 FAIL），规则 `dsh-web-0.2.2-rc.5`（`>=0.2.2-rc.5 <0.3.0-0`，上界沿宿主自己的兼容线），
  2026-12-16 续期，到期 **2027-01-15**。
- ⛔ **桌面形态（`form=desktop`）尚未写入复核表**：2026-12-15 已在官方桌面 0.2.2-rc.5 真机安装并重启
  （官方插件页显示、drydock 列表、doctor 通过、图标修复），并在隔离引擎验证了 P1/P3；但 C6 完整项
  （③ 真机控制台无同名 slot 报错 / 侧边栏无第二入口）尚未逐项跑完。preflight 的桌面壳版本缺口已闭环
  （W1：`assembleHostFacts` 接 `desktop-runtime.json` 的 `release.version`，形态改为引擎事实优先）。
  C6 未全齐前桌面宿主上的 install/update 仍按 `unreviewed-host` 拒绝；表仍不出 desktop 行。

## 7. 表怎么维护（人工，不自动生成）

1. **实测**：在隔离引擎（独立 `DSH_HOME` + 专用端口）或真机上，用该宿主跑一次真实的安装 +
   启动 + 卸载；记录内核版本（`@deepseek-ai/dsh-app-boot` 的 `package.json` 版本）与桌面壳版本
   （官方桌面从安装目录 `app.asar/dsh/desktop-runtime.json` 的 `release.version` 读，0.2.2-rc.5 读作
   `0.2.2-rc.5`；不是 Electron 版本；旧格式 `release` / `appVersion` 兼容）。
2. **抄写**：在 `compat/reviewed-hosts.json` 的 `hosts` 里加一条（或改证据日期续期）：
   `id` 唯一、`form` 合法、`kernelRange` 必填、`shellRange` 按形态给 `null` / `"*"` / 具体范围、
   `reviewedAt` = 实测时间、`expiresAt` = 实测时间 + 30 天、`notes` 写清**实测方式**与已知风险。
3. **续期**：不新增条目也行——重新实测之后只改 `reviewedAt` / `expiresAt`，`id` 保持不变
   （审计与文档引用都靠 `id`）。
4. **下线**：把 `expiresAt` 改成过去时间（而不是删条目）：删掉会让历史审计里的 `ruleId` 失去解释，
   改时间则语义明确=「这条证据失效了」。
5. **别做的事**：不要写 `form=tablet`/`unknown` 之类；不要为了让它通过把范围写宽（`*`）；
   不要用「某个包能装」代替「宿主实测」；不要自动生成这张表。
6. 每次改表都要跑 `node test/test-compat.mjs`（它会校验真实表的结构、日期顺序与 notes 非空）。

### 7.1 续期工具与到期预警（1.1.5 起）

手工抄日期容易漏字段；现在有工具：

```sh
# 1) 探测本机宿主 + 打印候选条目（dry-run，不写盘）
node tools/dev/renew-reviewed-hosts.mjs

# 2) 确认实测做过之后，才带凭据写入（会先把旧表备份成 reviewed-hosts.json.bak-<时间戳>）
node tools/dev/renew-reviewed-hosts.mjs --write --notes "1.1.5 续期：2026-12-03 在 0.2.2-rc.5 上重跑隔离引擎验收 15 PASS + drydock-verify"
```

- 工具只改 `reviewedAt` / `expiresAt` / `updatedAt` / `notes`，**不动 `kernelRange`**（范围由人判断）；
  有效期默认 30 天，上限 90 天——"过期即失效"是设计，不是参数。
- `--write` 必须带 `--notes`（≥10 字）：`notes` 是"凭什么说复核过"的唯一凭据，`test-compat` 会断言非空。
- **到期预警**：`lib/compat.mjs` 的 `reviewExpiry(rule, now)` 给四态（`ok` / `warning` / `expired` / `unknown`），
  预警阈值 `REVIEW_WARNING_DAYS = 14` 天。`node bin/drydock-doctor.mjs` 的「兼容门禁」段会打印
  `⚠ … 将在 N 天后到期`；它**只做体检、不改变门禁判定**（临近到期仍按 `pass` 放行，只有真的过期才 `review-expired` 拒绝）。
- 维护日历：每次续期后把"下次续期日"写进 `dev-docs/drydock-后续路线图与决策记录.md` 的体检日历；
  当前这条规则 `dsh-web-0.2.2-rc.5` 到期日为 **2027-01-15**。

## 8. 代码接口（`lib/compat.mjs`）

| 导出 | 说明 |
|---|---|
| `REVIEWED_HOSTS_SCHEMA` | `"drydock-reviewed-hosts/1"` |
| `GATE_VERDICTS` | `["pass","warn","refuse"]`（顺序即严重度） |
| `FORCE_ENV` | `"DSH_DRYDOCK_FORCE_HOST"` |
| `parseVersion(version)` | → `{ core:[n,n,n], pre:string[]\|null } \| null` |
| `satisfiesRange(version, range)` | 复刻 `semver.satisfies(..., { includePrerelease: true })`；空/非法 range 一律 `false`，**不抛** |
| `loadReviewedHosts({ file, fsx, now })` | → `{ ok, table, issues:[{code,message,index?}], file }` |
| `evaluateHostGate(options)` | → `{ verdict, allowed, forceRequired, forced, code, ruleId, reasons, host, target, evaluatedAt, audit }` |
| `recordGateAudit({ entry, file, dshHome, fsx, now })` | 追加 JSONL，失败不抛 |
| `hostFromDescriptor(descriptor)` | T1 宿主描述 → `{ form, kernel:{version}, shell:{version}\|null }`；`readOnly`/社区客户端一律 `unknown` |
| `REVIEW_WARNING_DAYS` | `14`：复核表"即将到期"预警阈值（天） |
| `reviewExpiry(rule, now)` | → `{ state:"ok"\|"warning"\|"expired"\|"unknown", daysLeft, reviewedAt, expiresAt, message }`；只读体检，不进 `loadReviewedHosts().issues`、不改门禁判定 |

`reasons[].code` 取值：`gate-pass`、`rule-matched`、`unreviewed-host`、`host-version-unavailable`、
`review-expired`、`requirements-unmet`、`peer-missing`、`target-metadata-unavailable`、`force-applied`。

### 关于 `satisfiesRange` 的保真度

自带实现，**不引入 `semver` 依赖**。覆盖：`>=x <y`、`>`、`<=`、`<`、`=`、`^`、`~` / `~>`、`x.y.x` / `x` / `*`、
连字符区间（`1.2.3 - 2.3.4`）、`||`、预发布，以及 `includePrerelease: true` 的全部细节
（X-range 下界补 `-0`、`^`/`~` 的完整版本下界**不**补 `-0`、上界恒 `-0`、运算符与版本间允许空白）。
对拍记录：与宿主自带的 `semver@7.8.6`（`includePrerelease: true`）比对 **21,714 组**版本 × 范围组合，差异 **0**。
任一段语法不认识 → 整个 range 视为非法 → `false`（宿主侧会抛错，这里按不满足处理，不猜）。

## 9. 已知边界与取舍（写清，别当没有）

- **表缺失 / 为空 = 全部未复核**：`compat/reviewed-hosts.json` 必须随包发布（`package.json` 的 `files`
  要含 `compat`）。缺表的后果是 install/update 全线 `refuse`，这是故意的（宁可让用户看到一次明确拒绝，
  也不要静默放行一堆没证据的安装）。
- **取不到宿主内核版本**按未验证处理（install/update refuse）。`lib/index.js` 侧的取值顺序：
  `@deepseek-ai/dsh-app-boot/package.json` → `@deepseek-ai/dsh/package.json`（从模块位置与 profile 目录两个基点解析），
  都读不到才放弃。放弃时 message 会写明原因，并给出 `--force` 出路。
- **宿主形态判定在 host 侧很轻**（W1 起）：引擎事实优先——`DSH_USER_AGENT_SUFFIX === "dsh-profile/desktop"` 或
  profile 名为 `desktop` 判 `desktop`；其它非空 profile 名判 `web`；引擎没给 profile 事实时才回落到
  `<DSH_HOME>/.drydock/host-profile.json` 首启画像缓存，仍没有 → `unknown`。`DSH_DRYDOCK_HOST` 覆盖**不改变**门禁形态；
  `ELECTRON_RUN_AS_NODE` 不再单独作为桌面证据。这与 `snapshot.hostForm` 同源，且仍是**刻意**不做重量级探测
  （门禁不该在安装路径里扫盘）。壳版本只在 `desktop` 形态时复用 `lib/host-descriptor.mjs` 的 asar 只读解析。
- **registry 更新的目标清单拿不到**：registry 的 abbreviated metadata 不含 `engines`，所以「更新已有插件」
  通常只能校验宿主维度，目标包维度是 `target-metadata-unavailable` 的 warn。tgz 安装（下载目录 / 市场 GitHub 路径）
  能读包内 `package.json`，会做完整的 `requirements` 校验。
- **peer-missing 只提醒**：`@deepseek-ai/dsh-*` peer 常常由宿主内置提供，本机解析不到不等于宿主不接受，
  因此只 warn、不拦。
- **桌面形态复核表尚未写入**：桌面形态目前一律 `unreviewed-host`（真机安装/重启与官方页显示已验证；
  preflight 的形态与壳版本缺口已在 W1 闭环，但 C6 ③ 真机控制台/侧边栏检查仍需用户在本机 Windows 官方桌面
  0.2.2-rc.5 执行，未伪造结果）。这不是实现缺陷，是证据缺口（见 §6）。
