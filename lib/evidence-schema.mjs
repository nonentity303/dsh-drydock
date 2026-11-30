/**
 * evidence-schema.mjs — T4「实测证据 / 汇总矩阵 / 徽章」三件套的 **zod 单一真源**（1.1.0 起）。
 *
 * 为什么单独一个文件：证据是拿给别人（用户、插件作者、索引页）看的事实记录，字段一旦散落在
 * compose / CLI / 文档三处就会漂移。这里只做两件事：
 *   1. 把三类数据的字段约束（哪些必填、哪些可空、`verdict` 只有三种取值）写死在一处；
 *   2. 导出 `JSON_SCHEMA_FILES`，交给 `tools/dev/gen-schema.mjs` 生成 draft 2020-12 的 JSON Schema。
 *
 * 口径（细节见 `schema/README.md`，这里不重复承诺）：
 *   - 证据只声称「在某个宿主、某个时间点测过」，`expiresAt` 之后自动失效（默认 30 天）；
 *   - 不写「兼容」「认证」「长期支持」这类结论；失败证据照样落盘（`verdict: "fail"`）。
 *
 * 依赖：zod + `lib/host-profile.mjs` 的宿主形态枚举（形态全仓只认一处，不另抄一份）。
 */
import { z } from "zod";
import { HOST_FORMS } from "./host-profile.mjs";

/** 证据数据里的 `schema` 字面量（注意：不是 JSON Schema 的 `$schema`）。 */
export const EVIDENCE_SCHEMA = "drydock-evidence/1";
/** 汇总矩阵数据里的 `schema` 字面量。 */
export const MATRIX_SCHEMA = "drydock-matrix/1";
/** 徽章数据里的 `schema` 字面量。 */
export const BADGE_SCHEMA = "drydock-badge/1";

/**
 * 生成文件中 `$id` 用的 URI。`.invalid` 是 RFC 2606 保留域名，**故意不可解析**：
 * 明确表示「这只是标识符，不会联网取用」。
 */
export const EVIDENCE_JSON_SCHEMA_ID = "https://dsh-drydock.invalid/schema/evidence-v1.json";
export const MATRIX_JSON_SCHEMA_ID = "https://dsh-drydock.invalid/schema/matrix-v1.json";
export const BADGE_JSON_SCHEMA_ID = "https://dsh-drydock.invalid/schema/badge-v1.json";

/** 证据默认有效期（天）。过期即失效，不续期、不自动重测。 */
export const DEFAULT_TTL_DAYS = 30;
/** 一天的毫秒数（过期判定的唯一时间单位）。 */
export const DAY_MS = 24 * 60 * 60 * 1000;

/** 三种结论。没有第四种：宁可 `fail`，也不给「部分可用」这类模糊结论。 */
export const VERDICTS = Object.freeze(["pass", "warn", "fail"]);
/** 结论的中文说法（证据摘要 / 徽章共用一处，避免两处措辞不一致）。 */
export const VERDICT_LABELS = Object.freeze({
	pass: "通过",
	warn: "有待确认",
	fail: "未通过"
});

/** `evidenceHash` 形态：sha256 小写十六进制（64 位）。 */
export const EVIDENCE_HASH_PATTERN = /^[a-f0-9]{64}$/;
/** `tarballSha512` 形态：sha512 小写十六进制（128 位）。 */
export const TARBALL_SHA512_PATTERN = /^[a-f0-9]{128}$/;

/** 时间戳口径：只接受 UTC ISO（`Z` 结尾），与 `new Date().toISOString()` 的输出一致。 */
const isoDateTime = z.iso.datetime({ offset: false });

/** 工具标识（谁产出的证据）。 */
export const ToolV1 = z.strictObject({
	name: z.string().min(1),
	version: z.string().min(1)
});

/**
 * 宿主标识。`version` / `kernel` / `shell` 允许 `null`：取不到就写 `null`，
 * 由 `checks` 与 `verdict` 说明，**绝不编一个版本号**。
 */
export const HostV1 = z.strictObject({
	form: z.enum(HOST_FORMS),
	version: z.string().min(1).nullable(),
	kernel: z.string().min(1).nullable(),
	shell: z.string().min(1).nullable()
});

/** 隔离 profile 名（只记名字，不落绝对路径，避免把家目录写进证据）。 */
export const ProfileV1 = z.strictObject({
	name: z.string().min(1)
});

/** 被实测的插件。`spec` 是请求形态（本地 tgz / name@version）；`tarballSha512` 取不到就 `null`。 */
export const PluginV1 = z.strictObject({
	name: z.string().min(1),
	version: z.string().min(1),
	spec: z.string().min(1),
	tarballSha512: z.string().regex(TARBALL_SHA512_PATTERN).nullable()
});

/**
 * 单项检查。`skipped: true` 表示「这一项没执行 / 未实现」——不假装跑过，也不产生 `ok: true`。
 * `detail` 必填：失败要能读懂为什么，所以不允许空字符串。
 */
export const CheckV1 = z.strictObject({
	id: z.string().min(1),
	ok: z.boolean(),
	detail: z.string().min(1),
	skipped: z.literal(true).optional()
});

/** 结论枚举。 */
export const VerdictV1 = z.enum(VERDICTS);

/** `evidence-v1.json`：单插件、单宿主、一次实测。 */
export const EvidenceV1 = z.strictObject({
	schema: z.literal(EVIDENCE_SCHEMA),
	tool: ToolV1,
	host: HostV1,
	profile: ProfileV1,
	plugin: PluginV1,
	checks: z.array(CheckV1).min(1).max(100), // 1.1.4 安全加固：证据文件也可能来自外部，数组要有上界
	verdict: VerdictV1,
	testedAt: isoDateTime,
	expiresAt: isoDateTime,
	evidenceHash: z.string().regex(EVIDENCE_HASH_PATTERN)
});

/** 矩阵条目：证据的索引行（`evidencePath` 是相对仓库根的路径，不是绝对路径）。 */
export const MatrixEntryV1 = z.strictObject({
	host: HostV1,
	plugin: PluginV1,
	verdict: VerdictV1,
	testedAt: isoDateTime,
	expiresAt: isoDateTime,
	evidencePath: z.string().min(1),
	evidenceHash: z.string().regex(EVIDENCE_HASH_PATTERN)
});

/** `matrix-v1.json`：全部未过期证据的汇总；`skippedExpired` 是被跳过的过期条数。 */
export const MatrixV1 = z.strictObject({
	schema: z.literal(MATRIX_SCHEMA),
	generatedAt: isoDateTime,
	tool: ToolV1,
	entries: z.array(MatrixEntryV1).max(10000), // 1.1.4 安全加固：同上（zod<4.6.6 的数组 issue 累积）
	skippedExpired: z.number().int().min(0)
});

/** 徽章只放最小字段：插件标识（名字 + 版本）。 */
export const PluginIdV1 = z.strictObject({
	name: z.string().min(1),
	version: z.string().min(1)
});

/**
 * `badge-v1.json`：索引/详情页最小字段。
 * `hostRange` 是**实测宿主标识**（`形态/版本`，如 `web/0.2.2-rc.5`），不是 semver 兼容范围——
 * 证据只支持「这个宿主测过」，不支持「这一系列宿主都行」。
 */
export const BadgeV1 = z.strictObject({
	schema: z.literal(BADGE_SCHEMA),
	plugin: PluginIdV1,
	hostRange: z.string().min(1),
	verdict: VerdictV1,
	testedAt: isoDateTime,
	expiresAt: isoDateTime,
	evidenceUrl: z.string().min(1)
});

/** 结论 -> 中文说法；非法值明确报出，不静默返回空字符串。 */
export function verdictLabel(verdict) {
	const label = VERDICT_LABELS[verdict];
	return typeof label === "string" ? label : `未知结论（${String(verdict)}）`;
}

/**
 * `gen-schema.mjs` 的生成清单：schema 目录下的文件名 -> zod schema + JSON Schema `$id`。
 * 新增文件只改这里，别在生成器里再列一遍。
 */
export const JSON_SCHEMA_FILES = Object.freeze([
	Object.freeze({ file: "evidence-v1.json", schema: EvidenceV1, id: EVIDENCE_JSON_SCHEMA_ID }),
	Object.freeze({ file: "matrix-v1.json", schema: MatrixV1, id: MATRIX_JSON_SCHEMA_ID }),
	Object.freeze({ file: "badge-v1.json", schema: BadgeV1, id: BADGE_JSON_SCHEMA_ID })
]);
