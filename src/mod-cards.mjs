/**
 * mod-cards.mjs — 「全部插件」页 mod 卡片聚合的纯函数（无 React / DOM 依赖，node --test 直接单测）。
 *
 * 背景（用户 2026-12-31 需求）：大型插件（如 dsh-plugin-wallpaper-engine）可能有多个子包/多个条目，
 * 原先「按 entry 一行」的渲染会把同一 packageName 的条目拆散在核心 / 内置 / 用户多个分区里。
 * 这里提供：
 *   - sectionKeyOfEntry / sectionRank：分区判定（优先级 core > builtin > user）；
 *   - groupModCards：按 packageName 聚合为一张卡片，取最高优先级分区作为归属分区，选中「主条目」；
 *   - buildModSections：在聚合之前先按 entry 过滤（搜索/来源/仅可更新）；搜索命中任一子条目就保留整张卡；
 *   - nextExpandedCard：手风琴折叠状态（同一时刻最多一张卡展开；点同一张卡 = toggle）；
 *   - safeExternalUrl / npmPackageUrl / repositoryLinkFor：仓库跳转链接（只允许 http/https，缺仓库时退回 npm 页）。
 */

/** 分区展示顺序（重要性从高到低）。 */
export const MOD_SECTION_ORDER = Object.freeze(["core", "builtin", "user"]);

/** 数字越小越重要；用于跨分区合并时取最高优先级的分区。 */
export const MOD_SECTION_RANK = Object.freeze({ core: 0, builtin: 1, user: 2 });

// 与 client 侧旧实现保持一致（1.1.0 起优先采纳 host 投影的 entry.section）。
const CORE_PACKAGE_NAMES = new Set(["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"]);

/**
 * 条目归属哪个分区（与 client.jsx 原实现逐字一致，已迁入本模块以便单测与界面共用一份）。
 * 优先采纳 host 投影的 entry.section；缺失时退回本地规则（CORE_PACKAGE_NAMES + origin）。
 */
export function sectionKeyOfEntry(entry) {
	const hosted = entry?.section;
	if (hosted === "core" || hosted === "builtin" || hosted === "user") return hosted;
	const pkg = String(entry?.packageName ?? entry?.moduleName ?? entry?.configId ?? "").toLocaleLowerCase();
	if (CORE_PACKAGE_NAMES.has(pkg)) return "core";
	if (entry?.origin === "user") return "user";
	return "builtin";
}

/** 分区重要性排序值：core=0, builtin=1, user=2；未知分区排最后。 */
export function sectionRank(section) {
	const rank = MOD_SECTION_RANK[section];
	return typeof rank === "number" ? rank : 99;
}

/** 卡片的聚合键：同一 packageName 的条目进同一张卡；缺 packageName 的旧夹具退回 moduleName / configId / entryId。 */
export function modCardKey(entry) {
	for (const field of ["packageName", "moduleName", "configId", "entryId"]) {
		const value = entry?.[field];
		if (typeof value === "string" && value.trim() !== "") return value;
	}
	return "";
}

/** 点同一张卡的按钮 = toggle；点另一张卡 = 原来的自动收起（返回新展开的卡键）；传 null = 全部收起。 */
export function nextExpandedCard(current, clicked) {
	if (clicked === null || clicked === undefined || clicked === "") return null;
	return current === clicked ? null : clicked;
}

/** 单条目状态（与 client 原 statusOf 相同）：错误 > 需更新 > 启用 > 未启用。 */
export function entryStatusOf(entry) {
	if (entry?.phase === "failed" || entry?.error) return "error";
	if (entry?.needsUpdate === true) return "update";
	return entry?.enabled ? "enabled" : "disabled";
}

/** 卡片级状态：任一子条目错误 → error；任一需更新 → update；任一启用 → enabled；否则 disabled。 */
export function cardStatusOf(entries) {
	const list = Array.isArray(entries) ? entries : [];
	if (list.some((entry) => entryStatusOf(entry) === "error")) return "error";
	if (list.some((entry) => entry?.needsUpdate === true)) return "update";
	if (list.some((entry) => entry?.enabled === true)) return "enabled";
	return "disabled";
}

/** 卡片摘要：主条目的 description 优先，否则取组内第一条非空 description。 */
export function cardSummaryOf(entries, primary) {
	const own = typeof primary?.description === "string" ? primary.description.trim() : "";
	if (own !== "") return primary.description;
	for (const entry of entries) {
		if (typeof entry?.description === "string" && entry.description.trim() !== "") return entry.description;
	}
	return "";
}

/**
 * 把（已过滤的）条目按 packageName 聚合为卡片。
 *  - 归属分区 = 组内条目里重要性最高者（core > builtin > user）；跨分区分组的条目也收进同一张卡；
 *  - 主条目 = 组内第一个属于归属分区的条目（没有则取组内第一条），用于卡片表层的名称 / 开关 / 版本；
 *  - 卡片顺序 = 组内第一条在输入里出现的顺序（稳定）。
 * @param entries 条目数组
 * @param options { sectionOf?: (entry) => "core"|"builtin"|"user" }
 * @returns [{ key, packageName, section, primary, entries, total, enabledCount, updatableCount, hasUserEntry, hasBuiltinEntry, status, summary, sections }]
 */
export function groupModCards(entries, options = {}) {
	const sectionOf = typeof options.sectionOf === "function" ? options.sectionOf : sectionKeyOfEntry;
	const groups = new Map();
	for (const entry of Array.isArray(entries) ? entries : []) {
		if (entry === null || entry === undefined) continue;
		const key = modCardKey(entry);
		let bucket = groups.get(key);
		if (bucket === undefined) {
			bucket = [];
			groups.set(key, bucket);
		}
		bucket.push(entry);
	}
	const cards = [];
	for (const [key, bucket] of groups) {
		let best = null;
		const sections = [];
		for (const entry of bucket) {
			const section = sectionOf(entry);
			if (!sections.includes(section)) sections.push(section);
			if (best === null || sectionRank(section) < sectionRank(best)) best = section;
		}
		const section = best ?? "builtin";
		const primary = bucket.find((entry) => sectionOf(entry) === section) ?? bucket[0];
		const total = bucket.length;
		const enabledCount = bucket.filter((entry) => entry.enabled === true).length;
		const updatableCount = bucket.filter((entry) => entry.needsUpdate === true && entry.managed === true).length;
		cards.push({
			key,
			packageName: key,
			section,
			sections,
			primary,
			entries: bucket,
			total,
			enabledCount,
			updatableCount,
			hasUserEntry: bucket.some((entry) => entry.origin === "user"),
			hasBuiltinEntry: bucket.some((entry) => entry.origin !== "user"),
			status: cardStatusOf(bucket),
			summary: cardSummaryOf(bucket, primary)
		});
	}
	return cards;
}

/**
 * 搜索 / 来源 / 仅可更新 过滤 + 聚合。
 * 过滤放在分组之前、按 entry 做（沿用旧规则：configId / description / moduleName 包含关键字）；
 * 搜索命中组内任一子条目 → 该组在来源/可更新过滤后剩下的**全部**条目一起呈现（整张卡保留，不漏掉其它子包）。
 * 返回按 core → builtin → user 排序的分区数组（每个分区含 cards 与 entries 扁平列表，便于计数）。
 */
export function buildModSections(entries, options = {}) {
	const list = Array.isArray(entries) ? entries.filter((entry) => entry !== null && entry !== undefined) : [];
	const sectionOf = typeof options.sectionOf === "function" ? options.sectionOf : sectionKeyOfEntry;
	const query = typeof options.query === "string" ? options.query.trim().toLocaleLowerCase() : "";
	const originFilter = typeof options.originFilter === "string" ? options.originFilter : "all";
	const onlyUpdatable = options.onlyUpdatable === true;
	const eligible = list.filter((entry) => {
		if (onlyUpdatable && !(entry.needsUpdate === true && entry.managed === true)) return false;
		if (originFilter !== "all" && entry.origin !== originFilter) return false;
		return true;
	});
	let visible = eligible;
	if (query !== "") {
		const hitKeys = new Set();
		for (const entry of eligible) {
			const hit = [entry.configId, entry.description, entry.moduleName].some((value) =>
				String(value ?? "").toLocaleLowerCase().includes(query));
			if (hit) hitKeys.add(modCardKey(entry));
		}
		visible = eligible.filter((entry) => hitKeys.has(modCardKey(entry)));
	}
	const cards = groupModCards(visible, { sectionOf });
	return MOD_SECTION_ORDER.map((key) => {
		const inSection = cards.filter((card) => card.section === key);
		return {
			key,
			cards: inSection,
			entries: inSection.flatMap((card) => card.entries)
		};
	}).filter((section) => section.cards.length > 0);
}

/**
 * 仓库链接的安全校验：只接受 http(s) 绝对地址（以及常见 git 写法归一成 https）。
 * 拒绝 javascript: / data: / file: / ftp: / 协议相对地址 / 带账号密码的 URL / 控制字符。
 * @returns 规范化后的 href 或 null
 */
export function safeExternalUrl(raw) {
	if (typeof raw !== "string") return null;
	const value = raw.trim();
	if (value === "" || value.length > 2048) return null;
	if (/[\s\u0000-\u001f\u007f]/.test(value)) return null;
	let candidate = value;
	if (/^git\+https:\/\//i.test(candidate)) candidate = `https://${candidate.slice("git+https://".length)}`;
	else if (/^git\+http:\/\//i.test(candidate)) candidate = `http://${candidate.slice("git+http://".length)}`;
	else if (/^git@github\.com:/i.test(candidate)) candidate = `https://github.com/${candidate.slice("git@github.com:".length).replace(/\.git$/i, "")}`;
	else if (!/^https?:\/\//i.test(candidate)) return null;
	let url;
	try {
		url = new URL(candidate);
	} catch {
		return null;
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return null;
	if (url.username !== "" || url.password !== "") return null;
	return url.href;
}

const NPM_NAME_PATTERN = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;

/** npm 包页（兜底链接）：仅对合法 npm 包名生成，避免拼出坏链接。 */
export function npmPackageUrl(packageName) {
	const name = typeof packageName === "string" ? packageName.trim() : "";
	if (name === "" || name.length > 214) return null;
	if (!NPM_NAME_PATTERN.test(name)) return null;
	return `https://www.npmjs.com/package/${name}`;
}

/**
 * 单条目的仓库链接：entry.repositoryUrl（host project() 新字段）→ entry.repository → entry.repoUrl → npm 包页兜底。
 * 非 http(s) 的地址会被跳过；全部不可用返回 null（调用方不渲染坏链接）。
 * @returns { href, kind: "repository"|"npm" } | null
 */
export function repositoryLinkFor(entry, packageName) {
	const rawValues = [];
	for (const field of ["repositoryUrl", "repository", "repoUrl"]) {
		const raw = entry?.[field];
		if (typeof raw === "string") rawValues.push(raw);
		else if (raw !== null && raw !== undefined && typeof raw === "object" && typeof raw.url === "string") rawValues.push(raw.url);
	}
	for (const raw of rawValues) {
		const href = safeExternalUrl(raw);
		if (href !== null) return { href, kind: "repository" };
	}
	const npm = npmPackageUrl(typeof packageName === "string" && packageName !== "" ? packageName : modCardKey(entry));
	return npm === null ? null : { href: npm, kind: "npm" };
}

/** 卡片级仓库链接：组内任一子条目带合法仓库地址就用它，否则退回 npm 包页。 */
export function repositoryLinkForCard(card) {
	const entries = Array.isArray(card?.entries) ? card.entries : [];
	for (const entry of entries) {
		const raw = [entry?.repositoryUrl, entry?.repository, entry?.repoUrl]
			.map((value) => (typeof value === "string" ? value : (value !== null && value !== undefined && typeof value === "object" ? value.url : null)))
			.find((value) => safeExternalUrl(value) !== null);
		if (raw !== undefined) return { href: safeExternalUrl(raw), kind: "repository" };
	}
	const npm = npmPackageUrl(card?.packageName ?? card?.key ?? "");
	return npm === null ? null : { href: npm, kind: "npm" };
}
