/**
 * bundles-official.mjs — 官方 bundle 目录（官方保护集 + 隐藏集 + 模板 + 分区纯函数 + 0.3 清单集合）。
 *
 * 数据源：`@deepseek-ai/dsh-official-bundles`（**动态 import**，绝不写进 dependencies / peerDependencies）。
 * 该包导出（0.3.0-rc.2 实测，lib/index.js）：
 *   - PROTECTED_PLUGINS       16 项：插件管理器拒绝停用/卸载的“管理必需”包
 *   - HIDDEN_BUNDLES          11 项：内置 profile bundle + 常驻/工具/宿主 bundle（无插件页）
 *   - PROFILE_TEMPLATES        7 个模板：acp / web / headless / sdk / sdk-preset / sdk-minimal / cua-mcp
 *   - DEFAULT_PROFILE_BUNDLES  1 项：`@deepseek-ai/dsh-base`
 *   - 0.3 新增分区分组（可选导出，0.2.2 官方模块没有）：
 *     RETIRED_BUNDLES（4）、DESKTOP_ONLY_BUNDLES（1）、CONNECTOR_BUNDLES（7）、
 *     ON_DEMAND_BUNDLES（2）、OPTIONAL_BUNDLES（19）、EXTENSION_BUNDLES（4）、
 *     EXPERIMENTAL_BUNDLES（19）、MORE_BUNDLES（12）、INSTALLATION_OWNED_PROFILE_TUPLES
 *
 * 静态回落副本 = 0.3.0-rc.2 的逐字副本（PROTECTED 16 / HIDDEN 11 / 模板 7 / 新集合齐全）。
 * 0.2.2-rc.5 官方模块只导出前四项——本文件的校验对后一组新集合按“可选”处理，因此 0.2.2
 * 宿主的动态 import 仍走 official 分支（不会因为缺新导出而整包回落成 0.3 数据）。
 *
 * 为什么要动态 import + 静态回落：drydock 的安装形态决定了它**解析不到**这个包 ——
 * 官方 dsh 把 `@deepseek-ai/dsh-official-bundles` 放在自己的嵌套 node_modules
 * （`<npm全局根>/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-official-bundles`），
 * profile 的 node_modules 里没有。所以默认 loader 依次尝试：
 *   ① 裸说明符 `@deepseek-ai/dsh-official-bundles`（hoisted 布局 / 开发仓库里可能可解析）
 *   ② 各 npm 全局根下的 `…/dsh-official-bundles/lib/index.js`
 *   ③ 各 npm 全局根下 `<root>/@deepseek-ai/dsh/node_modules/…/lib/index.js`（**本机真实布局**）
 * 全部失败（包没装 / 老版本 / 导出缺失 / 导出为空集）→ **静态回落副本**，并明确标注 source/reason。
 *
 * 分区口径（“退役包”与“移出保护表”是两回事，均在数据里可区分）：
 *   - `DRYDOCK_RETIRED_PACKAGES`（drydock 本地记录）：0.2.2-rc.5 的保护集成员、0.3 起整包不再发布
 *     （`@deepseek-ai/dsh-client-ui-settings-plugin-inventory`）。0.2.2 上官方保护集仍含它、分类仍是
 *     core；0.3 数据下用 `isRetiredBundle()` / `classifyBundle(..., { retiredSet })` 判为 retired。
 *   - 官方 `RETIRED_BUNDLES`（4 项，0.3 导出）：更早版本发布、安装里不再携带、app-boot 会从 profile 移除的包。
 *   - 移出保护表但仍在发布的包（如 `@deepseek-ai/dsh-experimental-terminal-bundle` 从 HIDDEN 移到
 *     OPTIONAL/EXPERIMENTAL/MORE）：不是退役，isRetiredBundle() 为 false，出现在 optional 等集合里。
 *
 * 红线（契约 §5.7）：不新增运行时依赖；本文件只做「读 + 纯函数」，不写盘、不发网络。
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { npmGlobalRoots } from "./platform.js";

export const OFFICIAL_BUNDLES_PACKAGE = "@deepseek-ai/dsh-official-bundles";

/** 静态回落副本的冻结版本（= 官方包自身版本；升级官方包后这里要同步复核）。 */
export const FALLBACK_SNAPSHOT_VERSION = "0.3.0-rc.2";

/**
 * 静态回落副本：PROTECTED_PLUGINS（16 项，逐字取自 0.3.0-rc.2 官方 lib/index.js）。
 * ⚠ 顺序与官方一致；**一个字符都不能改**——客户端按包名精确匹配。
 */
export const FALLBACK_PROTECTED_PLUGINS = Object.freeze([
	"@deepseek-ai/dsh-plugin-manager",
	"@deepseek-ai/cordis-plugin-loader",
	"@deepseek-ai/cordis-plugin-include",
	"@deepseek-ai/dsh-api-gateway",
	"@deepseek-ai/dsh-host-webserver",
	"@deepseek-ai/dsh-client-modules",
	"@deepseek-ai/dsh-client-ui-plugin-manager",
	"@deepseek-ai/dsh-host-plugin-inventory",
	"@deepseek-ai/dsh-typert-registry",
	"@deepseek-ai/dsh-api-remotes",
	"@deepseek-ai/dsh-api-remote-access",
	"@deepseek-ai/cordis-plugin-timer",
	"@deepseek-ai/dsh-client-connection",
	"@deepseek-ai/dsh-host-frontend-static",
	"@deepseek-ai/dsh-tools",
	"@deepseek-ai/dsh-hmr"
]);

/**
 * 静态回落副本：HIDDEN_BUNDLES（11 项，逐字取自 0.3.0-rc.2 官方 lib/index.js）。
 * base / web-app / desktop-host / headless / sdk-app / sdk-preset / acp-app / sdk-minimal /
 * cua-mcp / experimental-tool-worktree / client-ui-exec-host。
 */
export const FALLBACK_HIDDEN_BUNDLES = Object.freeze([
	"@deepseek-ai/dsh-base",
	"@deepseek-ai/dsh-web-app",
	"@deepseek-ai/dsh-desktop-host",
	"@deepseek-ai/dsh-headless",
	"@deepseek-ai/dsh-sdk-app",
	"@deepseek-ai/dsh-sdk-preset",
	"@deepseek-ai/dsh-acp-app",
	"@deepseek-ai/dsh-sdk-minimal",
	"@deepseek-ai/dsh-cua-mcp",
	"@deepseek-ai/dsh-experimental-tool-worktree",
	"@deepseek-ai/dsh-client-ui-exec-host"
]);

/** 静态回落副本：PROFILE_TEMPLATES（7 个模板，逐字取自 0.3.0-rc.2 官方 lib/index.js）。 */
export const FALLBACK_PROFILE_TEMPLATES = Object.freeze({
	acp: Object.freeze({ bundles: Object.freeze(["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-acp-app"]) }),
	web: Object.freeze({ bundles: Object.freeze(["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"]) }),
	headless: Object.freeze({ bundles: Object.freeze(["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-headless"]) }),
	sdk: Object.freeze({ bundles: Object.freeze(["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-sdk-app"]) }),
	"sdk-preset": Object.freeze({ bundles: Object.freeze(["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-sdk-app", "@deepseek-ai/dsh-sdk-preset"]) }),
	"sdk-minimal": Object.freeze({ bundles: Object.freeze(["@deepseek-ai/dsh-sdk-minimal"]) }),
	"cua-mcp": Object.freeze({ bundles: Object.freeze(["@deepseek-ai/dsh-cua-mcp"]) })
});

/** 静态回落副本：DEFAULT_PROFILE_BUNDLES（0.3.0-rc.2 官方 lib/index.js）。 */
export const FALLBACK_DEFAULT_PROFILE_BUNDLES = Object.freeze(["@deepseek-ai/dsh-base"]);

/** 静态回落副本：RETIRED_BUNDLES（4 项，0.3.0-rc.2 官方导出；更早版本发布、安装不再携带）。 */
export const FALLBACK_RETIRED_BUNDLES = Object.freeze([
	"@deepseek-ai/dsh-experimental-schedule-bundle",
	"@deepseek-ai/dsh-experimental-agent-team-profile",
	"@deepseek-ai/dsh-personalized-recommendations",
	"@deepseek-ai/dsh-deepseek-chat-import"
]);

/** 静态回落副本：DESKTOP_ONLY_BUNDLES（1 项，0.3.0-rc.2 官方导出）。 */
export const FALLBACK_DESKTOP_ONLY_BUNDLES = Object.freeze([
	"@deepseek-ai/dsh-office-frame-forwarding-bundle"
]);

/** 静态回落副本：CONNECTOR_BUNDLES（7 项，0.3.0-rc.2 官方导出）。 */
export const FALLBACK_CONNECTOR_BUNDLES = Object.freeze([
	"@deepseek-ai/dsh-feishu",
	"@deepseek-ai/dsh-wecom",
	"@deepseek-ai/dsh-dingtalk",
	"@deepseek-ai/dsh-tencent-meeting",
	"@deepseek-ai/dsh-notion",
	"@deepseek-ai/dsh-tencent-docs",
	"@deepseek-ai/dsh-linear"
]);

/** 静态回落副本：ON_DEMAND_BUNDLES（2 项，0.3.0-rc.2 官方导出）。 */
export const FALLBACK_ON_DEMAND_BUNDLES = Object.freeze([
	"@deepseek-ai/dsh-subagent-claude-code",
	"@deepseek-ai/dsh-subagent-codex"
]);

/** 静态回落副本：OPTIONAL_BUNDLES（19 项，0.3.0-rc.2 官方导出）。 */
export const FALLBACK_OPTIONAL_BUNDLES = Object.freeze([
	"@deepseek-ai/dsh-timeline",
	"@deepseek-ai/dsh-office-frame-forwarding-bundle",
	"@deepseek-ai/dsh-experimental-session-search",
	"@deepseek-ai/dsh-experimental-ralph-bundle",
	"@deepseek-ai/dsh-experimental-terminal-bundle",
	"@deepseek-ai/dsh-experimental-badge-skill-bundle",
	"@deepseek-ai/dsh-experimental-session-titles-bundle",
	"@deepseek-ai/dsh-experimental-voice-input-bundle",
	"@deepseek-ai/dsh-read-aloud-bundle",
	"@deepseek-ai/dsh-experimental-cot-translation-bundle",
	"@deepseek-ai/dsh-experimental-auto-review",
	"@deepseek-ai/dsh-experimental-inspector-profile",
	"@deepseek-ai/dsh-experimental-liveshare",
	"@deepseek-ai/dsh-experimental-plugin-market-bundle",
	"@deepseek-ai/dsh-experimental-tool-worktree",
	"@deepseek-ai/dsh-experimental-forge-bundle",
	"@deepseek-ai/dsh-session-auto-resume",
	"@deepseek-ai/dsh-client-ui-connectors",
	"@deepseek-ai/dsh-client-ui-exec-host"
]);

/** 静态回落副本：EXTENSION_BUNDLES（4 项，0.3.0-rc.2 官方导出）。 */
export const FALLBACK_EXTENSION_BUNDLES = Object.freeze([
	"@deepseek-ai/dsh-experimental-voice-input-bundle",
	"@deepseek-ai/dsh-read-aloud-bundle",
	"@deepseek-ai/dsh-experimental-plugin-market-bundle",
	"@deepseek-ai/dsh-experimental-auto-review"
]);

/** 静态回落副本：EXPERIMENTAL_BUNDLES（19 项，0.3.0-rc.2 官方导出）。 */
export const FALLBACK_EXPERIMENTAL_BUNDLES = Object.freeze([
	"@deepseek-ai/dsh-timeline",
	"@deepseek-ai/dsh-experimental-terminal-bundle",
	"@deepseek-ai/dsh-experimental-voice-input-bundle",
	"@deepseek-ai/dsh-read-aloud-bundle",
	"@deepseek-ai/dsh-experimental-auto-review",
	"@deepseek-ai/dsh-experimental-inspector-profile",
	"@deepseek-ai/dsh-experimental-forge-bundle",
	"@deepseek-ai/dsh-experimental-tool-worktree",
	"@deepseek-ai/dsh-experimental-cot-translation-bundle",
	"@deepseek-ai/dsh-experimental-session-search",
	"@deepseek-ai/dsh-experimental-session-titles-bundle",
	"@deepseek-ai/dsh-experimental-badge-skill-bundle",
	"@deepseek-ai/dsh-experimental-ralph-bundle",
	"@deepseek-ai/dsh-experimental-plugin-market-bundle",
	"@deepseek-ai/dsh-experimental-liveshare",
	"@deepseek-ai/dsh-session-auto-resume",
	"@deepseek-ai/dsh-client-ui-connectors",
	"@deepseek-ai/dsh-client-ui-exec-host",
	"@deepseek-ai/dsh-office-frame-forwarding-bundle"
]);

/** 静态回落副本：MORE_BUNDLES（12 项，0.3.0-rc.2 官方导出）。 */
export const FALLBACK_MORE_BUNDLES = Object.freeze([
	"@deepseek-ai/dsh-experimental-inspector-profile",
	"@deepseek-ai/dsh-timeline",
	"@deepseek-ai/dsh-experimental-terminal-bundle",
	"@deepseek-ai/dsh-experimental-cot-translation-bundle",
	"@deepseek-ai/dsh-experimental-session-search",
	"@deepseek-ai/dsh-experimental-session-titles-bundle",
	"@deepseek-ai/dsh-experimental-badge-skill-bundle",
	"@deepseek-ai/dsh-experimental-ralph-bundle",
	"@deepseek-ai/dsh-office-frame-forwarding-bundle",
	"@deepseek-ai/dsh-session-auto-resume",
	"@deepseek-ai/dsh-subagent-codex",
	"@deepseek-ai/dsh-subagent-claude-code"
]);

/** 静态回落副本：INSTALLATION_OWNED_PROFILE_TUPLES（0.3.0-rc.2 官方导出）。 */
export const FALLBACK_INSTALLATION_OWNED_PROFILE_TUPLES = Object.freeze({
	headless: Object.freeze(["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "@deepseek-ai/dsh-headless"])
});

/**
 * drydock 本地“退役包”记录：0.2.2-rc.5 的保护集成员、0.3 起整包不再发布（npm 404）。
 * 与官方 `RETIRED_BUNDLES`（更早版本发布、安装不再携带、app-boot 会从 profile 移除）不是同一张表；
 * 与“移出保护表但仍在发布”的包（如 dsh-experimental-terminal-bundle → OPTIONAL）也要区分。
 */
export const DRYDOCK_RETIRED_PACKAGES = Object.freeze([
	"@deepseek-ai/dsh-client-ui-settings-plugin-inventory"
]);

/**
 * drydock 自用额外锁定项（**不属于官方保护集**）。
 *
 * 为什么它存在：1.0.x 的三分区把这两个包白名单成「核心组件」区（lib/client.jsx 的
 * `CORE_PACKAGE_NAMES`，共享文件、由 lead 统一改）。1.1.0 M3 要求 web 侧分区**零回归**，
 * 因此 drydock 继续把它们当核心区（官方把它们放在 HIDDEN_BUNDLES，语义是"内置 bundle、无插件页"）。
 * 新增/删除这一项必须同时改 client 侧补丁，否则 host 的 `section` 与 client 的 `sectionKeyOfEntry` 会打架。
 */
export const DRYDOCK_LOCKED_CORE_PACKAGES = Object.freeze([
	"@deepseek-ai/dsh-base",
	"@deepseek-ai/dsh-web-app"
]);

/** 默认 loader 里逐个尝试的相对路径（相对每个 npm 全局根）。 */
const OFFICIAL_RELATIVE_FILES = Object.freeze([
	"@deepseek-ai/dsh-official-bundles/lib/index.js",
	"@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-official-bundles/lib/index.js"
]);

/**
 * 把模块名收敛成包级名字（scoped 取两段、其余取一段，统一小写）。
 * @param {unknown} name
 * @returns {string}
 */
export function bundleNameOf(name) {
	const text = typeof name === "string" ? name.trim() : "";
	if (text === "") return "";
	if (text.startsWith("cordis:")) return text;
	const lowered = text.toLocaleLowerCase();
	const parts = lowered.split("/").filter((part) => part !== "");
	if (lowered.startsWith("@")) return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : lowered;
	return parts[0] ?? lowered;
}

function toNameSet(value) {
	if (value instanceof Set) {
		const set = new Set();
		for (const item of value) if (typeof item === "string" && item.trim() !== "") set.add(item.trim());
		return set;
	}
	if (Array.isArray(value)) {
		const set = new Set();
		for (const item of value) if (typeof item === "string" && item.trim() !== "") set.add(item.trim());
		return set;
	}
	return null;
}

function toNameList(value) {
	if (!Array.isArray(value)) return null;
	return value.filter((item) => typeof item === "string" && item.trim() !== "").map((item) => item.trim());
}

function namesOf(value) {
	if (value instanceof Set) return [...value];
	if (Array.isArray(value)) return value.filter((item) => typeof item === "string");
	return [];
}

function normalizeTemplates(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
	const templates = {};
	for (const [name, entry] of Object.entries(value)) {
		if (typeof name !== "string" || name === "") return null;
		const bundles = toNameList(entry?.bundles);
		if (bundles === null || bundles.length === 0) return null;
		templates[name] = { bundles };
	}
	return Object.keys(templates).length === 0 ? null : templates;
}

/** 解析 INSTALLATION_OWNED_PROFILE_TUPLES：`{ profile: string[] }`。 */
function normalizeTuples(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
	const tuples = {};
	for (const [name, entry] of Object.entries(value)) {
		if (typeof name !== "string" || name === "") return null;
		const bundles = toNameList(entry);
		if (bundles === null || bundles.length === 0) return null;
		tuples[name] = bundles;
	}
	return tuples;
}

function cloneTuples(tuples) {
	const out = {};
	for (const [name, entry] of Object.entries(tuples ?? {})) out[name] = [...entry];
	return out;
}

/** 静态回落目录（永远可用；`reason` 说明为什么没走官方 import）。 */
export function fallbackOfficialCatalog(reason = "未尝试动态 import（调用方直接指定回落）", attempts = []) {
	return {
		protected: new Set(FALLBACK_PROTECTED_PLUGINS),
		hidden: new Set(FALLBACK_HIDDEN_BUNDLES),
		templates: cloneTemplates(FALLBACK_PROFILE_TEMPLATES),
		defaultProfileBundles: [...FALLBACK_DEFAULT_PROFILE_BUNDLES],
		retired: new Set(FALLBACK_RETIRED_BUNDLES),
		discontinued: new Set(DRYDOCK_RETIRED_PACKAGES),
		desktopOnly: new Set(FALLBACK_DESKTOP_ONLY_BUNDLES),
		connector: new Set(FALLBACK_CONNECTOR_BUNDLES),
		onDemand: new Set(FALLBACK_ON_DEMAND_BUNDLES),
		optional: new Set(FALLBACK_OPTIONAL_BUNDLES),
		extension: new Set(FALLBACK_EXTENSION_BUNDLES),
		experimental: new Set(FALLBACK_EXPERIMENTAL_BUNDLES),
		more: new Set(FALLBACK_MORE_BUNDLES),
		installationOwnedProfileTuples: cloneTuples(FALLBACK_INSTALLATION_OWNED_PROFILE_TUPLES),
		source: "fallback",
		reason,
		origin: null,
		snapshotVersion: FALLBACK_SNAPSHOT_VERSION,
		attempts: [...attempts]
	};
}

function cloneTemplates(templates) {
	const out = {};
	for (const [name, entry] of Object.entries(templates)) out[name] = { bundles: [...entry.bundles] };
	return out;
}

/**
 * 0.3 新增的可选导出（0.2.2-rc.5 官方模块没有它们）：导出名 → catalog 字段。
 * 存在时必须是 Set / 数组（类型不对 → 整个模块校验失败回落）；不存在按空集处理（兼容 0.2.2 官方）。
 */
const OPTIONAL_SET_EXPORTS = Object.freeze([
	["RETIRED_BUNDLES", "retired"],
	["DESKTOP_ONLY_BUNDLES", "desktopOnly"],
	["CONNECTOR_BUNDLES", "connector"],
	["ON_DEMAND_BUNDLES", "onDemand"],
	["OPTIONAL_BUNDLES", "optional"],
	["EXTENSION_BUNDLES", "extension"],
	["EXPERIMENTAL_BUNDLES", "experimental"],
	["MORE_BUNDLES", "more"]
]);

/**
 * 校验动态 import 到的官方模块：**四项核心导出必须齐全且非空**，否则整包回落。
 * 0.3 的八个可选集合（RETIRED/DESKTOP_ONLY/…）与 INSTALLATION_OWNED_PROFILE_TUPLES 按可选校验：
 * 0.2.2 官方没有它们，因此仍走 official 分支（不会把 0.3 fallback 数据强加到 0.2.2 宿主上）。
 * 不许"部分采用"——四项目核心缺一项就整包回落，source 不说谎（契约 §5.9 不许静默失败）。
 * @param {object|null|undefined} mod
 * @returns {{ok:true, protected:Set<string>, hidden:Set<string>, templates:object, defaultProfileBundles:string[], retired:Set<string>, desktopOnly:Set<string>, connector:Set<string>, onDemand:Set<string>, optional:Set<string>, extension:Set<string>, experimental:Set<string>, more:Set<string>, installationOwnedProfileTuples:object} | {ok:false, reason:string}}
 */
export function validateOfficialModule(mod) {
	const problems = [];
	const protectedSet = toNameSet(mod?.PROTECTED_PLUGINS);
	if (protectedSet === null) problems.push("缺少导出 PROTECTED_PLUGINS（应为 Set / 数组）");
	else if (protectedSet.size === 0) problems.push("PROTECTED_PLUGINS 是空集");
	const hiddenSet = toNameSet(mod?.HIDDEN_BUNDLES);
	if (hiddenSet === null) problems.push("缺少导出 HIDDEN_BUNDLES（应为 Set / 数组）");
	else if (hiddenSet.size === 0) problems.push("HIDDEN_BUNDLES 是空集");
	const templates = normalizeTemplates(mod?.PROFILE_TEMPLATES);
	if (templates === null) problems.push("缺少/为空导出 PROFILE_TEMPLATES（应为 { 模板名: { bundles: string[] } }）");
	const defaults = toNameList(mod?.DEFAULT_PROFILE_BUNDLES);
	if (defaults === null || defaults.length === 0) problems.push("缺少/为空导出 DEFAULT_PROFILE_BUNDLES");
	const optionalSets = {};
	for (const [exportName, field] of OPTIONAL_SET_EXPORTS) {
		const raw = mod?.[exportName];
		if (raw === undefined || raw === null) {
			optionalSets[field] = new Set();
			continue;
		}
		const set = toNameSet(raw);
		if (set === null) problems.push(`导出 ${exportName} 应为 Set / 数组`);
		else optionalSets[field] = set;
	}
	const rawTuples = mod?.INSTALLATION_OWNED_PROFILE_TUPLES;
	let tuples = {};
	if (rawTuples !== undefined && rawTuples !== null) {
		const normalized = normalizeTuples(rawTuples);
		if (normalized === null) problems.push("导出 INSTALLATION_OWNED_PROFILE_TUPLES 应为 { profile: string[] }");
		else tuples = normalized;
	}
	if (problems.length > 0) return { ok: false, reason: problems.join("；") };
	return { ok: true, protected: protectedSet, hidden: hiddenSet, templates, defaultProfileBundles: defaults, ...optionalSets, installationOwnedProfileTuples: tuples };
}

/**
 * 默认加载源（有序）：裸说明符 → 各 npm 全局根下的官方包文件。
 * 可注入 `roots` / `exists`，便于单测与受限环境。
 * @param {object} [options]
 * @param {string[]|null} [options.roots] npm 全局根候选（默认取 npmGlobalRoots()）
 * @param {(path:string)=>boolean} [options.exists]
 * @returns {{label:string, load:()=>Promise<object>}[]}
 */
export function officialLoaderCandidates({ roots = null, exists = existsSync } = {}) {
	const candidates = [{
		label: `裸说明符 ${OFFICIAL_BUNDLES_PACKAGE}`,
		load: () => import(OFFICIAL_BUNDLES_PACKAGE)
	}];
	let list = roots;
	if (list === null) {
		try {
			list = npmGlobalRoots();
		} catch {
			list = [];
		}
	}
	const seen = new Set();
	for (const root of list ?? []) {
		if (typeof root !== "string" || root === "") continue;
		for (const rel of OFFICIAL_RELATIVE_FILES) {
			const file = join(root, ...rel.split("/"));
			if (seen.has(file)) continue;
			seen.add(file);
			try {
				if (!exists(file)) continue;
			} catch {
				continue;
			}
			candidates.push({
				label: file,
				load: () => import(pathToFileURL(file).href)
			});
		}
	}
	return candidates;
}

/**
 * 解析官方目录（**永不抛异常**：最坏得到静态回落副本）。
 * @param {object} [options]
 * @param {()=>Promise<object>} [options.loader] 注入式加载器（测试用假 loader）
 * @param {string[]|null} [options.roots] 覆盖 npm 全局根候选
 * @param {(path:string)=>boolean} [options.exists]
 * @returns {Promise<object>}
 */
export async function officialCatalog(options = {}) {
	const attempts = [];
	const injected = options.loader;
	const sources = typeof injected === "function"
		? [{ label: "注入的 loader", load: injected }]
		: officialLoaderCandidates({ roots: options.roots ?? null, exists: options.exists ?? existsSync });
	for (const source of sources) {
		let mod;
		try {
			mod = await source.load();
		} catch (error) {
			const code = error?.code ? `${error.code} ` : "";
			const message = error instanceof Error ? error.message : String(error);
			attempts.push(`${source.label}: ${code}${message}`.trim());
			continue;
		}
		const validated = validateOfficialModule(mod);
		if (!validated.ok) {
			attempts.push(`${source.label}: 导出不完整 —— ${validated.reason}`);
			continue;
		}
		return {
			protected: validated.protected,
			hidden: validated.hidden,
			templates: validated.templates,
			defaultProfileBundles: validated.defaultProfileBundles,
			retired: validated.retired,
			discontinued: new Set(DRYDOCK_RETIRED_PACKAGES),
			desktopOnly: validated.desktopOnly,
			connector: validated.connector,
			onDemand: validated.onDemand,
			optional: validated.optional,
			extension: validated.extension,
			experimental: validated.experimental,
			more: validated.more,
			installationOwnedProfileTuples: validated.installationOwnedProfileTuples,
			source: "official",
			reason: null,
			origin: source.label,
			snapshotVersion: null,
			attempts
		};
	}
	const reason = sources.length === 0
		? "没有可用的官方包加载源（npm 全局根为空且裸说明符不可解析）"
		: `官方包 ${OFFICIAL_BUNDLES_PACKAGE} 不可用，已用静态回落副本（${FALLBACK_SNAPSHOT_VERSION}）：${attempts.join("；")}`;
	return fallbackOfficialCatalog(reason, attempts);
}

/**
 * 三分区判定（**纯函数**）：`"core" | "builtin" | "user"`；显式传 `retiredSet` 时还可能返回 `"retired"`。
 *
 * 判定顺序（先到先得）：
 *   1. `coreSet`    —— drydock 自用锁定项（见 {@link DRYDOCK_LOCKED_CORE_PACKAGES}），**不是**官方保护集
 *   2. `protectedSet` —— 官方 PROTECTED_PLUGINS（管理必需，拒绝停用/卸载）
 *   3. `hiddenSet`  —— 官方 HIDDEN_BUNDLES（内置 bundle，无插件页；即使被装成依赖也算"引擎内置"）
 *   4. `retiredSet` —— 可选：退役包（见 {@link DRYDOCK_RETIRED_PACKAGES} 与官方 RETIRED_BUNDLES）；
 *                      排在 protected/hidden 之后，因此旧宿主上“仍受保护”的包不会因退役名单被改判
 *   5. `origin === "user"` → 用户插件；否则 → 引擎内置组件
 *
 * 生产路径（lib/index.js 的 sectionOfEntry）不传 retiredSet → 输出与旧版完全一致（分区零回归）。
 *
 * @param {unknown} name 包名 / 模块名（内部收敛到包级名字 + 小写）
 * @param {{protectedSet?:Iterable<string>|null, hiddenSet?:Iterable<string>|null, coreSet?:Iterable<string>|null, retiredSet?:Iterable<string>|null, origin?:"builtin"|"user"|null}} [options]
 * @returns {"core"|"builtin"|"user"|"retired"}
 */
export function classifyBundle(name, { protectedSet = null, hiddenSet = null, coreSet = null, retiredSet = null, origin = "builtin" } = {}) {
	const key = bundleNameOf(name);
	if (key === "") return origin === "user" ? "user" : "builtin";
	const has = (set) => {
		if (set === null || set === void 0) return false;
		if (typeof set.has === "function") return set.has(key);
		if (Array.isArray(set)) return set.includes(key);
		return false;
	};
	if (has(coreSet)) return "core";
	if (has(protectedSet)) return "core";
	if (has(hiddenSet)) return "builtin";
	if (has(retiredSet)) return "retired";
	return origin === "user" ? "user" : "builtin";
}

/**
 * 是否属于“退役包”：官方 RETIRED_BUNDLES（0.3 导出）∪ drydock 记录的历史退役包
 * （{@link DRYDOCK_RETIRED_PACKAGES}，0.2.2 保护集里、0.3 起整包不再发布）。
 *
 * 与“移出保护表但仍在发布”的包（如 0.3 的 dsh-experimental-terminal-bundle：HIDDEN → OPTIONAL）
 * 明确区分：后者两套退役名单里都没有，返回 false；用 isPublishedOptionalBundle() 之类的集合判断
 * （catalog 的 optional/experimental/more 字段）可进一步确认它仍发布。
 *
 * @param {unknown} name
 * @param {{retiredSet?:Iterable<string>|null, discontinuedSet?:Iterable<string>|null}} [options]
 * @returns {boolean}
 */
export function isRetiredBundle(name, { retiredSet = null, discontinuedSet = null } = {}) {
	const key = bundleNameOf(name);
	if (key === "") return false;
	const has = (set) => {
		if (set === null || set === void 0) return false;
		if (typeof set.has === "function") return set.has(key);
		if (Array.isArray(set)) return set.includes(key);
		return false;
	};
	return has(retiredSet) || has(discontinuedSet);
}

/**
 * 这个 bundle 是不是**引擎自带**（不是靠 profile 的 `dependencies` 装出来的）。
 *
 * 为什么需要它：`@deepseek-ai/dsh-base` / `dsh-web-app` 等由引擎随包提供，它们会出现在
 * `dsh.profile.bundles` 里但**不出现在** profile 的 `dependencies` 里。若拿"在不在 dependencies"
 * 当"装没装"，就会把这两个核心组件误判成「声明了但没安装（悬空）」—— 真机实测踩到过。
 *
 * 1.3.2（issue #28）：官方 `OPTIONAL_BUNDLES`（0.3.0-rc.5 为 19 个）同样由全局 DSH 安装目录供给、
 * 不在 profile 的 `dependencies` 里；旧实现只认 core/hidden → 3081 把 3 个官方可选包
 * （dsh-experimental-session-titles-bundle / dsh-session-auto-resume / dsh-timeline）误标
 * 「引擎内置 · 声明未安装 · 引擎加载会报错」并禁用开关。现在把 `optionalSet` 也算「引擎提供」。
 * 未传 `optionalSet` 时退回静态回落副本 `FALLBACK_OPTIONAL_BUNDLES`（调用方没给官方目录时的兜底口径）。
 *
 * 两页（3080 管理台 / 3081 兜底页）必须用同一份判定，所以放在这里做纯函数。
 */
export function isEngineProvidedBundle(name, { hiddenSet = null, coreSet = null, optionalSet = null } = {}) {
	const key = bundleNameOf(name);
	if (key === "") return false;
	const inList = (set) => {
		if (set === null || set === void 0) return false;
		if (typeof set.has === "function") return set.has(key);
		if (Array.isArray(set)) return set.includes(key);
		return false;
	};
	if (inList(coreSet ?? DRYDOCK_LOCKED_CORE_PACKAGES)) return true;
	if (inList(hiddenSet)) return true;
	// 1.3.2：官方 optional 集（未传时用静态回落副本，保证旧调用方也认官方可选包）
	return inList(optionalSet ?? FALLBACK_OPTIONAL_BUNDLES);
}

/** 便于远程传输 / 测试断言：Set → 数组，保持目录顺序（JSON 安全）。 */
export function wireOfficialCatalog(catalog) {
	const protectedNames = catalog?.protected instanceof Set ? [...catalog.protected] : [...(catalog?.protected ?? [])];
	const hiddenNames = catalog?.hidden instanceof Set ? [...catalog.hidden] : [...(catalog?.hidden ?? [])];
	return {
		protected: protectedNames,
		hidden: hiddenNames,
		templates: cloneTemplates(catalog?.templates ?? {}),
		defaultProfileBundles: [...(catalog?.defaultProfileBundles ?? [])],
		retired: namesOf(catalog?.retired),
		discontinued: namesOf(catalog?.discontinued),
		desktopOnly: namesOf(catalog?.desktopOnly),
		connector: namesOf(catalog?.connector),
		onDemand: namesOf(catalog?.onDemand),
		optional: namesOf(catalog?.optional),
		extension: namesOf(catalog?.extension),
		experimental: namesOf(catalog?.experimental),
		more: namesOf(catalog?.more),
		installationOwnedProfileTuples: cloneTuples(catalog?.installationOwnedProfileTuples),
		source: catalog?.source === "official" ? "official" : "fallback",
		reason: typeof catalog?.reason === "string" ? catalog.reason : null,
		origin: typeof catalog?.origin === "string" ? catalog.origin : null,
		snapshotVersion: typeof catalog?.snapshotVersion === "string" ? catalog.snapshotVersion : null
	};
}

/** 官方 PROTECTED_PLUGINS（含来源标记）。 */
export async function officialProtectedPlugins(options = {}) {
	const catalog = await officialCatalog(options);
	const wire = wireOfficialCatalog(catalog);
	return { items: wire.protected, source: wire.source, reason: wire.reason, origin: wire.origin };
}

/** 官方 HIDDEN_BUNDLES（含来源标记）。 */
export async function officialHiddenBundles(options = {}) {
	const catalog = await officialCatalog(options);
	const wire = wireOfficialCatalog(catalog);
	return { items: wire.hidden, source: wire.source, reason: wire.reason, origin: wire.origin };
}

/** 官方 PROFILE_TEMPLATES + DEFAULT_PROFILE_BUNDLES（含来源标记）。 */
export async function officialProfileTemplates(options = {}) {
	const catalog = await officialCatalog(options);
	const wire = wireOfficialCatalog(catalog);
	return {
		templates: wire.templates,
		defaultProfileBundles: wire.defaultProfileBundles,
		source: wire.source,
		reason: wire.reason,
		origin: wire.origin
	};
}
