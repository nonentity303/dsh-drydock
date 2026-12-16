/**
 * badge.mjs — 从证据生成最小徽章（`badge-v1.json`）并渲染成中文 Markdown（T4）。
 *
 * 口径：
 *   - 徽章只放**最小字段**：插件标识、实测宿主标识、结论、实测/失效时间、证据地址；
 *   - `hostRange` 是**实测宿主标识**（`形态/版本`，如 `web/0.2.2-rc.5`），不是 semver 兼容范围；
 *     版本取不到时写 `形态/unknown`，不编版本号；
 *   - 必须带 `expiresAt`：徽章是会过期的事实记录，不是永久背书；渲染文本里直接写出到期日。
 */
import { BADGE_SCHEMA, BadgeV1, VERDICTS, verdictLabel } from "./evidence-schema.mjs";
import { dateOnly, defaultEvidencePath } from "./evidence.mjs";

/** zod 问题路径渲染（本模块只用于把错误说清楚，不重复 evidence.mjs 的完整中文映射）。 */
function pathText(path) {
	if (!Array.isArray(path) || path.length === 0) return "根对象";
	return path.map((segment) => (typeof segment === "number" ? `[${segment}]` : String(segment))).join(".");
}

/**
 * 从证据生成徽章。
 * @param {object} evidence 证据对象（`buildBadge` 只读它，不改它）
 * @param {{evidenceUrl?: string|null}} [options] `evidenceUrl` 缺省时用证据的仓库内相对路径
 * @returns {object} 符合 `badge-v1.json` 的徽章对象
 */
export function buildBadge(evidence, { evidenceUrl = null } = {}) {
	if (evidence === null || typeof evidence !== "object" || Array.isArray(evidence)) {
		throw new Error("buildBadge 失败：需要证据对象");
	}
	const plugin = evidence.plugin;
	if (plugin === null || typeof plugin !== "object" || typeof plugin.name !== "string" || plugin.name === "" || typeof plugin.version !== "string" || plugin.version === "") {
		throw new Error("buildBadge 失败：证据里缺少 plugin.name / plugin.version（无法标识是哪个插件）");
	}
	if (!VERDICTS.includes(evidence.verdict)) {
		throw new Error(`buildBadge 失败：verdict 只能是 ${VERDICTS.join(" / ")}，实际 ${JSON.stringify(evidence.verdict)}`);
	}
	if (typeof evidence.testedAt !== "string" || dateOnly(evidence.testedAt) === null || typeof evidence.expiresAt !== "string" || dateOnly(evidence.expiresAt) === null) {
		throw new Error("buildBadge 失败：证据缺少合法的 testedAt / expiresAt（徽章必须带有效期）");
	}
	const form = typeof evidence.host?.form === "string" && evidence.host.form !== "" ? evidence.host.form : "unknown";
	const hostVersion = typeof evidence.host?.version === "string" && evidence.host.version !== "" ? evidence.host.version : "unknown";
	const url = typeof evidenceUrl === "string" && evidenceUrl !== "" ? evidenceUrl : defaultEvidencePath(evidence);

	const badge = {
		schema: BADGE_SCHEMA,
		plugin: { name: plugin.name, version: plugin.version },
		hostRange: `${form}/${hostVersion}`,
		verdict: evidence.verdict,
		testedAt: evidence.testedAt,
		expiresAt: evidence.expiresAt,
		evidenceUrl: url
	};
	const checked = BadgeV1.safeParse(badge);
	if (!checked.success) {
		throw new Error(`buildBadge 失败：生成的徽章不符合 badge-v1（${checked.error.issues.map((issue) => `${pathText(issue.path)} ${issue.message}`).join("；")}）`);
	}
	return badge;
}

/**
 * 渲染成一句中文 Markdown：插件名 + verdict + 实测宿主 + 到期日。
 * @param {object} badge
 * @returns {string}
 */
export function renderBadgeMarkdown(badge) {
	if (badge === null || typeof badge !== "object" || Array.isArray(badge)) {
		throw new Error("renderBadgeMarkdown 失败：需要徽章对象");
	}
	const checked = BadgeV1.safeParse(badge);
	if (!checked.success) {
		throw new Error(`renderBadgeMarkdown 失败：徽章字段不完整（${checked.error.issues.map((issue) => `${pathText(issue.path)} ${issue.message}`).join("；")}）`);
	}
	const value = checked.data;
	const label = verdictLabel(value.verdict);
	const tested = dateOnly(value.testedAt) ?? "未知";
	const expires = dateOnly(value.expiresAt) ?? "未知";
	const target = `**${value.plugin.name}@${value.plugin.version}**`;
	const link = /^https?:\/\//i.test(value.evidenceUrl) ? `[证据](${value.evidenceUrl})` : `证据：\`${value.evidenceUrl}\``;
	return `${target} 在 ${value.hostRange} 宿主上 drydock 实测：${label}（${value.verdict}）；${tested} 测试，**${expires} 到期**，过期即失效、不构成永久兼容背书。${link}`;
}
