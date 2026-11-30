/**
 * evidence.mjs — 实测证据的规范化、哈希、校验与摘要（T4）。
 *
 * 三块职责，全部是纯函数（时间/输入都可注入）：
 *   1. `canonicalJson` / `evidenceHash`：把证据规范化（键排序）后取 sha256，用来证明「证据没被改过」；
 *   2. `composeEvidence`：补齐 `schema` / 工具信息 / 时间 / 失效时间 / 哈希，并按 zod 校验必填；
 *   3. `validateEvidence` / `isExpired` / `summarizeEvidence`：给 CLI 与文档用的判定与中文摘要。
 *
 * 边界：本模块只算不写盘（写盘在 `lib/matrix.mjs` 与后续 CLI），不联网、不 spawn。
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DEFAULT_TTL_DAYS, DAY_MS, EVIDENCE_SCHEMA, EvidenceV1, VERDICTS, verdictLabel } from "./evidence-schema.mjs";

/** §7.2 契约名：证据数据的 schema 字面量（`"drydock-evidence/1"`）。 */
export const EVIDENCE_SCHEMA_ID = EVIDENCE_SCHEMA;

/**
 * 证据的默认公开地址前缀（GitHub raw）。`evidence/` **不进 npm 包**（它跟仓库走），
 * 所以证据地址必须指向仓库而不是包内相对路径。
 */
export const EVIDENCE_URL_BASE = "https://raw.githubusercontent.com/nonentity303/dsh-drydock/master/evidence";

/**
 * 拼证据地址：`base` 当**目录前缀**处理（去掉末尾 `/` 再拼文件名），文件名只取 basename。
 * @param {string} fileName
 * @param {{base?: string}} [options]
 * @returns {string}
 */
export function evidenceFileUrl(fileName, { base = EVIDENCE_URL_BASE } = {}) {
	const baseText = typeof base === "string" ? base.trim().replace(/\/+$/, "") : "";
	const name = String(fileName ?? "").replace(/^.*[\\/]/, "");
	if (baseText === "") return name;
	return name === "" ? baseText : `${baseText}/${name}`;
}

/**
 * 读本工具自己的 `package.json` 拿工具名/版本（证据里的 `tool` 字段；CLI 必须显式用它，
 * 不许把版本写死）。只返回 `{name, version}`（证据 schema 是严格对象，别塞额外字段）；
 * 读不到就 `unknown`，不编版本号。
 * @param {{fsx?: object, packageFile?: string}} [options]
 * @returns {{name: string, version: string}}
 */
export function readToolInfo({ fsx = null, packageFile = null } = {}) {
	let file = packageFile;
	if (typeof file !== "string" || file === "") {
		try {
			file = fileURLToPath(new URL("../package.json", import.meta.url));
		} catch {
			return { name: "dsh-drydock", version: "unknown" };
		}
	}
	const read = fsx !== null && typeof fsx?.readFileSync === "function" ? fsx.readFileSync.bind(fsx) : readFileSync;
	try {
		const manifest = JSON.parse(String(read(file, "utf8")).replace(/^\uFEFF/, ""));
		return {
			name: typeof manifest?.name === "string" && manifest.name !== "" ? manifest.name : "dsh-drydock",
			version: typeof manifest?.version === "string" && manifest.version !== "" ? manifest.version : "unknown"
		};
	} catch {
		return { name: "dsh-drydock", version: "unknown" };
	}
}

/** sha256 小写十六进制。 */
export function sha256Hex(text) {
	return createHash("sha256").update(String(text), "utf8").digest("hex");
}

/**
 * 规范化：对象键递归按字母序，其余保持 JSON 语义（数组顺序不变、`undefined` 属性丢弃、
 * 数组里的 `undefined` 记 `null`、`NaN`/`Infinity` 记 `null`、`Date` 转 ISO）。
 * @param {unknown} value
 * @returns {unknown}
 */
function normalizeValue(value) {
	if (value === null) return null;
	if (value instanceof Date) {
		const time = value.getTime();
		return Number.isFinite(time) ? value.toISOString() : null;
	}
	const kind = typeof value;
	if (kind === "string" || kind === "boolean") return value;
	if (kind === "number") return Number.isFinite(value) ? value : null;
	if (kind === "bigint") return `${value}n`;
	if (Array.isArray(value)) return value.map((item) => (item === void 0 ? null : normalizeValue(item)));
	if (kind === "object") {
		const sorted = {};
		for (const key of Object.keys(value).sort()) {
			if (value[key] === void 0) continue;
			sorted[key] = normalizeValue(value[key]);
		}
		return sorted;
	}
	return null;
}

/**
 * 稳定序列化：同一份数据（键序不同的两份对象）得到逐字节相同的字符串。
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalJson(value) {
	return JSON.stringify(normalizeValue(value));
}

/**
 * 证据哈希：对「除 `evidenceHash` 外的规范化 JSON」取 sha256。
 * @param {object} evidence
 * @returns {string} 64 位小写十六进制
 */
export function evidenceHash(evidence) {
	if (evidence === null || typeof evidence !== "object" || Array.isArray(evidence)) {
		throw new Error("evidenceHash 需要一个证据对象（当前入参不是对象）");
	}
	const rest = {};
	for (const key of Object.keys(evidence)) {
		if (key === "evidenceHash") continue;
		rest[key] = evidence[key];
	}
	return sha256Hex(canonicalJson(rest));
}

/** 把 zod 的 issue 路径渲染成 `checks[0].detail` 这种可粘贴的形式。 */
function formatPath(path) {
	if (!Array.isArray(path) || path.length === 0) return "";
	let text = "";
	for (const segment of path) {
		if (typeof segment === "number") text += `[${segment}]`;
		else text += text === "" ? String(segment) : `.${String(segment)}`;
	}
	return text;
}

/** zod 错误代码 -> 中文说明（第三方英文原文只作兜底，不吞掉）。 */
function issueMessage(issue) {
	const path = formatPath(issue?.path);
	const label = path === "" ? "根对象" : `字段 ${path}`;
	switch (issue?.code) {
		case "invalid_type": {
			const expected = issue.expected ?? "未知类型";
			if (issue.received === "undefined") return `${label} 缺失（期望 ${expected}）`;
			return `${label} 类型不对：期望 ${expected}，实际 ${issue.received ?? typeof issue.input}`;
		}
		case "invalid_value": {
			const values = Array.isArray(issue.values) ? issue.values.map((value) => JSON.stringify(value)).join(" / ") : "";
			const actual = issue.input === void 0 ? "undefined" : JSON.stringify(issue.input);
			if (issue.input === void 0 && values !== "") return `${label} 缺失（只能是 ${values}）`;
			return values === "" ? `${label} 取值不合法：实际 ${actual}` : `${label} 取值不合法：只能是 ${values}，实际 ${actual}`;
		}
		case "invalid_format":
			return `${label} 格式不合法（${issue.format ?? "自定义格式"}），需要 UTC ISO 时间（Z 结尾）或规定的字符串格式`;
		case "too_small":
			return `${label} 太小：最小 ${issue.minimum}${issue.origin === "string" ? " 个字符" : ""}`;
		case "too_big":
			return `${label} 太大：最大 ${issue.maximum}`;
		case "not_multiple_of":
			return `${label} 必须是 ${issue.divisor} 的整数倍`;
		case "unrecognized_keys":
			return `${label} 出现未定义字段：${Array.isArray(issue.keys) ? issue.keys.join("、") : "未知"}`;
		case "invalid_union":
			return `${label} 不符合任何允许的形态`;
		default:
			return `${label} 不合法（${issue.message ?? "未知原因"}）`;
	}
}

/**
 * 校验证据对象（严格模式：多余字段也算问题，避免证据里混进未定义信息）。
 * @param {unknown} obj
 * @returns {{ok: boolean, issues: Array<{path: string, message: string}>, value: object|null}}
 */
export function validateEvidence(obj) {
	const parsed = EvidenceV1.safeParse(obj);
	if (parsed.success) return { ok: true, issues: [], value: parsed.data };
	return {
		ok: false,
		issues: parsed.error.issues.map((issue) => ({ path: formatPath(issue.path), message: issueMessage(issue) })),
		value: null
	};
}

/**
 * 组装证据：补 `schema` / `testedAt` / `expiresAt` / `evidenceHash`，按 zod 定义校验必填。
 *
 * @param {{
 *   tool: {name: string, version: string},
 *   host: object, profile: object, plugin: object, checks: object[],
 *   verdict: "pass"|"warn"|"fail",
 *   testedAt?: string, expiresAt?: string, ttlDays?: number, now?: Date
 * }} input
 * @returns {object} 完整证据（字段顺序与 schema 一致）
 */
export function composeEvidence(input = {}) {
	if (input === null || typeof input !== "object" || Array.isArray(input)) {
		throw new Error("composeEvidence 需要对象参数（含 tool/host/profile/plugin/checks/verdict）");
	}
	const now = input.now instanceof Date ? input.now : new Date();
	const ttlDays = input.ttlDays === void 0 ? DEFAULT_TTL_DAYS : input.ttlDays;
	if (typeof ttlDays !== "number" || !Number.isFinite(ttlDays) || ttlDays <= 0) {
		throw new Error(`composeEvidence 失败：ttlDays 必须是正数（天），实际 ${JSON.stringify(input.ttlDays)}`);
	}

	const testedAt = input.testedAt === void 0 ? now.toISOString() : input.testedAt;
	const testedMs = typeof testedAt === "string" ? Date.parse(testedAt) : Number.NaN;
	if (!Number.isFinite(testedMs)) {
		throw new Error(`composeEvidence 失败：testedAt 不是合法的 ISO 时间（实际 ${JSON.stringify(testedAt)}）`);
	}
	const expiresAt = input.expiresAt === void 0 ? new Date(testedMs + ttlDays * DAY_MS).toISOString() : input.expiresAt;

	const evidence = {
		schema: EVIDENCE_SCHEMA,
		tool: input.tool,
		host: input.host,
		profile: input.profile,
		plugin: input.plugin,
		checks: input.checks,
		verdict: input.verdict,
		testedAt,
		expiresAt,
		evidenceHash: ""
	};
	evidence.evidenceHash = evidenceHash(evidence);

	const checked = validateEvidence(evidence);
	if (!checked.ok) {
		throw new Error(`composeEvidence 失败：${checked.issues.map((issue) => issue.message).join("；")}`);
	}
	return evidence;
}

/** 解析成毫秒；非法返回 null（绝不拿 `NaN` 去比较）。 */
function toTime(value) {
	if (value instanceof Date) {
		const time = value.getTime();
		return Number.isFinite(time) ? time : null;
	}
	if (typeof value === "number") return Number.isFinite(value) ? value : null;
	if (typeof value === "string") {
		const time = Date.parse(value);
		return Number.isFinite(time) ? time : null;
	}
	return null;
}

/** 证据的失效时刻（毫秒）：显式 `expiresAt` 优先，否则 `testedAt + ttlDays`；无法判定返回 null。 */
function expiryTime(evidence, ttlDays) {
	if (evidence === null || typeof evidence !== "object") return null;
	// 显式给了 expiresAt 就以它为准；给了但解析不了 -> null（按过期处理），不回落到 testedAt 续命。
	const hasExplicit = evidence.expiresAt !== void 0 && evidence.expiresAt !== null && evidence.expiresAt !== "";
	if (hasExplicit) return toTime(evidence.expiresAt);
	const tested = toTime(evidence.testedAt);
	if (tested === null) return null;
	const days = typeof ttlDays === "number" && Number.isFinite(ttlDays) && ttlDays > 0 ? ttlDays : DEFAULT_TTL_DAYS;
	return tested + days * DAY_MS;
}

/**
 * 过期判定：`now >= expiresAt` 即过期（毫秒级，不向下取整——恰好第 30 天那一刻就算过期）。
 * 证据里没有可用时间时**按过期处理**（宁可不背书）。
 * @param {object} evidence
 * @param {{now?: Date|number|string, ttlDays?: number}} [options]
 * @returns {boolean}
 */
export function isExpired(evidence, { now = new Date(), ttlDays = DEFAULT_TTL_DAYS } = {}) {
	const limit = expiryTime(evidence, ttlDays);
	if (limit === null) return true;
	const nowMs = toTime(now);
	if (nowMs === null) return true;
	return nowMs >= limit;
}

/** 取日期部分（`YYYY-MM-DD`）；非法输入返回 null。 */
export function dateOnly(value) {
	if (typeof value !== "string") return null;
	const time = Date.parse(value);
	if (!Number.isFinite(time)) return null;
	return new Date(time).toISOString().slice(0, 10);
}

/** 文件名片段净化：scoped 包名里的 `/`、空白等换成 `_`，保证能当相对路径用。 */
function sanitizeSegment(value) {
	return String(value ?? "unknown").replace(/[^A-Za-z0-9@._+-]+/g, "_");
}

/**
 * 证据的默认相对路径（相对仓库根）：`evidence/<name>@<version>.<hostForm>.json`。
 * 只用于「没显式给路径」的场景；写进矩阵/badge 的路径一律是相对路径，不写绝对路径。
 */
export function defaultEvidencePath(evidence) {
	const name = sanitizeSegment(evidence?.plugin?.name);
	const version = sanitizeSegment(evidence?.plugin?.version);
	const form = sanitizeSegment(evidence?.host?.form);
	return `evidence/${name}@${version}.${form}.json`;
}

/**
 * 一行中文摘要（给 CLI 人读输出 / 汇报用）。
 * @param {object} evidence
 * @returns {string}
 */
export function summarizeEvidence(evidence) {
	if (evidence === null || typeof evidence !== "object") return "证据摘要：输入不是对象，无法摘要。";
	const plugin = evidence.plugin ?? {};
	const host = evidence.host ?? {};
	const name = typeof plugin.name === "string" && plugin.name !== "" ? plugin.name : "未知插件";
	const version = typeof plugin.version === "string" && plugin.version !== "" ? plugin.version : "未知版本";
	const form = typeof host.form === "string" && host.form !== "" ? host.form : "未知形态";
	const hostVersion = typeof host.version === "string" && host.version !== "" ? host.version : "未知版本";
	const checks = Array.isArray(evidence.checks) ? evidence.checks.filter((item) => item !== null && typeof item === "object") : [];
	const skipped = checks.filter((item) => item.skipped === true).length;
	const failed = checks.filter((item) => item.ok === false && item.skipped !== true).length;
	const verdict = VERDICTS.includes(evidence.verdict) ? `${verdictLabel(evidence.verdict)}（${evidence.verdict}）` : `未知结论（${String(evidence.verdict)}）`;
	const expires = dateOnly(evidence.expiresAt) ?? "未知";
	const state = isExpired(evidence) ? "已过期" : "有效";
	return `${name}@${version} 在 ${form}/${hostVersion} 上的 drydock 实测：${verdict}；检查 ${checks.length} 项（失败 ${failed} 项、未实现 ${skipped} 项）；有效期至 ${expires}（${state}）。`;
}
