/**
 * mod-cards.mjs — 「全部插件」页 mod 卡片聚合的纯函数（无 React / DOM 依赖，node --test 直接单测）。
 *
 * 背景（用户 2026-12-31 需求）：大型插件（如 dsh-plugin-wallpaper-engine）可能有多个子包/多个条目，
 * 原先「按 entry 一行」的渲染会把同一 packageName 的条目拆散在核心 / 内置 / 用户多个分区里。
 * 这里提供：
 *   - sectionKeyOfEntry / sectionRank：分区判定（优先级 core > builtin > user）；
 *   - groupModCards：有 bundleName 的条目按**所属 bundle** 聚合（子包的真实 packageName 各不相同），
 *     否则退回按 packageName 聚合；bundle 卡的主条目优先取主包本身，卡片分区跟随主条目；
 *   - buildModSections：先做仅可更新裁剪，再聚合成卡片；来源筛选按卡片（主条目来源）做，搜索命中任一子条目就保留整张卡；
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

/**
 * 卡片的聚合键：host 标明了用户 bundle 归属时按 bundleName（子包的真实 packageName 各不相同）；
 * 否则退回旧规则 packageName（兼容 core/内置与旧夹具）；再缺就 moduleName / configId / entryId。
 */
export function modCardKey(entry) {
	for (const field of ["bundleName", "packageName", "moduleName", "configId", "entryId"]) {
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

/** locale 文本 map 必须是非数组的普通对象；任何异常结构都按「没有本地化摘要」处理。 */
function isLocaleTextMap(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** 取 map 某语言的文本：优先让官方 LocaleRuntime.resolveText（按 active 的 fallback 链）解析；
 *  没给 resolver 时按 active → 主语言子标签 → en 的同一兜底顺序找。只返回非空字符串。 */
function localizedTextOf(map, locale, resolveText) {
	if (!isLocaleTextMap(map)) return "";
	const active = typeof locale === "string" ? locale.trim().toLowerCase() : "";
	if (typeof resolveText === "function" && active !== "") {
		try {
			const resolved = resolveText(map);
			if (typeof resolved === "string" && resolved.trim() !== "") return resolved;
		} catch { /* 旧 runtime / 坏 map：退回内置候选链 */ }
	}
	const candidates = [];
	if (active !== "") {
		candidates.push(active);
		const primary = active.split("-")[0];
		if (primary !== active) candidates.push(primary);
	}
	if (!candidates.includes("en")) candidates.push("en");
	for (const key of candidates) {
		const text = map[key];
		if (typeof text === "string" && text.trim() !== "") return text;
	}
	return "";
}

/**
 * 条目的可展开摘要：有 locale 时先取 descriptionFullByLocale（按当前界面语言），再取旧 descriptionFull；
 * 旧宿主没有 locale map / descriptionFull 时退回 description。返回值永远是字符串（不把 map 交给 React）。
 */
function summaryOfEntry(entry, options = {}) {
	const active = typeof options.locale === "string" ? options.locale.trim() : "";
	if (active !== "") {
		const localizedFull = localizedTextOf(entry?.descriptionFullByLocale, active, options.resolveText);
		if (localizedFull !== "") return localizedFull;
	}
	if (typeof entry?.descriptionFull === "string" && entry.descriptionFull.trim() !== "") return entry.descriptionFull;
	if (active !== "") {
		const localizedShort = localizedTextOf(entry?.descriptionByLocale, active, options.resolveText);
		if (localizedShort !== "") return localizedShort;
	}
	if (typeof entry?.description === "string" && entry.description.trim() !== "") return entry.description;
	return "";
}

/** 与卡片摘要同一语言的「短简介」，供 summaryHasMore（是否需要展开按钮）比较；无 locale 时等同旧 entry.description。 */
function shortSummaryOfEntry(entry, options = {}) {
	const active = typeof options.locale === "string" ? options.locale.trim() : "";
	if (active !== "") {
		const localizedShort = localizedTextOf(entry?.descriptionByLocale, active, options.resolveText);
		if (localizedShort !== "") return localizedShort;
	}
	return typeof entry?.description === "string" ? entry.description : "";
}

/** 卡片摘要：主条目的完整摘要优先，否则取组内第一条非空摘要。 */
export function cardSummaryOf(entries, primary, options = {}) {
	const own = summaryOfEntry(primary, options);
	if (own !== "") return own;
	for (const entry of entries) {
		const summary = summaryOfEntry(entry, options);
		if (summary !== "") return summary;
	}
	return "";
}

/** locale map 的所有非空字符串值（用于与界面语言无关的搜索）。 */
function localizedValues(map) {
	if (!isLocaleTextMap(map)) return [];
	return Object.values(map).filter((value) => typeof value === "string" && value.trim() !== "");
}

/**
 * 把（已过滤的）条目按 bundleName / packageName 聚合为卡片。
 *  - bundle 卡：主条目优先 packageName === bundleName 的主包本身；卡片分区跟随主条目
 *    （例如用户安装壁纸引擎的主包归 user，不能因为子包被 host 标成 builtin 就把整张卡挪到内置）；
 *  - 非 bundle 卡（core/内置/旧夹具）：归属分区 = 组内条目里重要性最高者（core > builtin > user）；
 *    主条目 = 组内第一个属于归属分区的条目；
 *  - 卡片顺序 = 组内第一条在输入里出现的顺序（稳定）。
 * @param entries 条目数组
 * @param options { sectionOf?: (entry) => "core"|"builtin"|"user", locale?: string, resolveText?: (map) => string }
 * @returns [{ key, packageName, section, primary, entries, total, enabledCount, updatableCount, hasUserEntry, hasBuiltinEntry, status, summary, summaryShort, sections }]
 */
export function groupModCards(entries, options = {}) {
	const sectionOf = typeof options.sectionOf === "function" ? options.sectionOf : sectionKeyOfEntry;
	const summaryOptions = { locale: options.locale, resolveText: options.resolveText };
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
		const isBundleCard = bucket.some((entry) => typeof entry?.bundleName === "string" && entry.bundleName === key);
		const sections = [];
		for (const entry of bucket) {
			const section = sectionOf(entry);
			if (!sections.includes(section)) sections.push(section);
		}
		let primary;
		let section;
		if (isBundleCard) {
			primary = bucket.find((entry) => entry.packageName === key)
				?? bucket.find((entry) => entry.moduleName === key)
				?? bucket.find((entry) => entry.configId === key)
				?? bucket[0];
			section = sectionOf(primary) ?? "builtin";
		} else {
			let best = null;
			for (const entry of bucket) {
				const candidate = sectionOf(entry);
				if (best === null || sectionRank(candidate) < sectionRank(best)) best = candidate;
			}
			section = best ?? "builtin";
			primary = bucket.find((entry) => sectionOf(entry) === section) ?? bucket[0];
		}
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
			summary: cardSummaryOf(bucket, primary, summaryOptions),
			// summaryHasMore 与 summary 必须同一语言：英文 summary 不能拿中文短简介比长度。
			summaryShort: shortSummaryOfEntry(primary, summaryOptions)
		});
	}
	return cards;
}

/**
 * 搜索 / 来源 / 仅可更新 过滤 + 聚合。
 * - 仅可更新：仍按 entry 裁剪（只有 managed 且 needsUpdate 的条目）；但 bundle 卡的身份不随裁剪漂移 ——
 *   若主包本身不在可更新子集里，卡的 primary / 分区 / 来源仍取未过滤时那张 bundle 卡的 canonical 主条目
 *   （否则只剩一个可更新子包时，卡会改叫子包名、换区，originFilter=user 时整卡消失）；
 * - 来源：按卡片主条目判定（子包的 origin=builtin 不把用户安装的主卡挪进内置筛选项）；
 * - 搜索：对卡片内任一条目的 configId / description / descriptionFull / 所有语言的 locale 摘要 /
 *   moduleName / packageName / bundleName 匹配（搜索与界面语言无关：中英关键词都能找），
 *   命中后保留组内当前可见的**全部**条目（整张卡保留，不漏掉其它子包）。
 * 返回按 core → builtin → user 排序的分区数组（每个分区含 cards 与 entries 扁平列表，便于计数）。
 */
export function buildModSections(entries, options = {}) {
	const list = Array.isArray(entries) ? entries.filter((entry) => entry !== null && entry !== undefined) : [];
	const sectionOf = typeof options.sectionOf === "function" ? options.sectionOf : sectionKeyOfEntry;
	const query = typeof options.query === "string" ? options.query.trim().toLocaleLowerCase() : "";
	const originFilter = typeof options.originFilter === "string" ? options.originFilter : "all";
	const onlyUpdatable = options.onlyUpdatable === true;
	const summaryOptions = { locale: options.locale, resolveText: options.resolveText };
	let visible = onlyUpdatable
		? list.filter((entry) => entry.needsUpdate === true && entry.managed === true)
		: list;
	let cards = groupModCards(visible, { sectionOf, ...summaryOptions });
	if (onlyUpdatable) {
		const canonical = new Map(groupModCards(list, { sectionOf, ...summaryOptions }).map((card) => [card.key, card]));
		cards = cards.map((card) => {
			const whole = canonical.get(card.key);
			const isBundleCard = card.entries.some((entry) => typeof entry?.bundleName === "string" && entry.bundleName === card.key);
			if (whole === undefined || !isBundleCard || whole.primary === card.primary) return card;
			return {
				...card,
				primary: whole.primary,
				section: whole.section,
				summary: cardSummaryOf(card.entries, whole.primary, summaryOptions),
				summaryShort: shortSummaryOfEntry(whole.primary, summaryOptions)
			};
		});
	}
	if (originFilter !== "all") cards = cards.filter((card) => card.primary?.origin === originFilter);
	if (query !== "") {
		cards = cards.filter((card) => card.entries.some((entry) =>
			[entry.configId, entry.description, entry.descriptionFull, entry.moduleName, entry.packageName, entry.bundleName,
				...localizedValues(entry.descriptionByLocale), ...localizedValues(entry.descriptionFullByLocale)].some((value) =>
				String(value ?? "").toLocaleLowerCase().includes(query))));
	}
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
