/**
 * 市场搜索的相关度打分（1.1.6 重构）—— 纯函数，无网络、无宿主依赖，便于单测。
 *
 * 做法抄自 dshmarket（github.com/dsh-market/dsh-market）：
 *  - 归一化三件套（NFKC + 小写 + 汉字↔拉丁边界插空格 + 非字母数字折空格），让
 *    `MCP管理` ≡ `mcp 管理`、`@scope/name` ≡ `scope name`；
 *  - 字段分层权重（名字 700 / 作者 400 / 描述 280 / 关键词 240 / 仓库主页 180）+ 档内微调
 *    （整字段精确 +300 > 连续短语 +200 > 单 token 整词 +166 > 词都散落 +150）；
 *  - 同字段 AND（多关键词必须都出现在同一个字段里，避免跨字段拼凑出的假命中）；
 *  - 它没做、我们补的两点：① 跨字段 AND 的**低档保底召回**（120）；② 手写同义词组，
 *    同义词命中的权重恒低于任何字面命中（floor(描述权重/10)）。
 *  - 同分时保留调用方给的顺序（= npm 搜索的流行度序）。
 */

/** 字段分层权重。 */
export const MARKET_FIELD_WEIGHT = { name: 700, owner: 400, description: 280, keywords: 240, meta: 180 };

/** 查询词的同义词组（手写；拉丁词按整词匹配，避免 git ∩ digital 这类误命中）。 */
export const MARKET_SYNONYMS = [
	["通知", "notify", "notification", "提醒"],
	["语音", "tts", "stt", "speech", "朗读"],
	["翻译", "translate", "translation"],
	["主题", "theme", "skin", "皮肤"],
	["记忆", "memory", "remember"],
	["浏览器", "browser", "chrome", "playwright"],
	["搜索", "search", "websearch"],
	["手机", "mobile", "remote", "远程"],
	["定时", "schedule", "cron", "定期"],
	["壁纸", "wallpaper", "background", "背景"],
	["图片", "image", "生图", "绘图", "vision"],
	["表格", "excel", "xlsx", "spreadsheet"],
	["监控", "monitor", "统计", "stats", "usage"],
	["快捷键", "shortcut", "keymap"],
	["终端", "terminal", "shell", "bash"]
];

const CJK = "\u4e00-\u9fff";

/** 归一化：NFKC + 小写 + 汉字↔拉丁边界插空格 + 非字母数字折成空格。 */
export function marketSearchText(value) {
	return String(value ?? "")
		.normalize("NFKC")
		.toLowerCase()
		.replace(new RegExp(`([${CJK}])([a-z0-9])`, "g"), "$1 $2")
		.replace(new RegExp(`([a-z0-9])([${CJK}])`, "g"), "$1 $2")
		.replace(new RegExp(`[^a-z0-9${CJK}]+`, "g"), " ")
		.trim();
}

/** 同义词展开：查询词命中某组任一词 → 该组其它词也算同义词命中。 */
export function marketSynonymSet(tokens) {
	const out = new Set();
	for (const group of MARKET_SYNONYMS) {
		const hit = group.some((term) => {
			const t = marketSearchText(term);
			if (t === "") return false;
			return /^[a-z0-9 ]+$/.test(t) && !t.includes(" ")
				? tokens.some((token) => token === t || token === `${t}s`)
				: tokens.some((token) => token.includes(t) || t.includes(token));
		});
		if (hit) for (const term of group) out.add(term);
	}
	return out;
}

/** 单字段相关度：所有 token 必须同字段命中（AND），再按 精确 / 短语 / 散落 加分。 */
export function marketFieldRelevance(text, tokens, query) {
	if (text === "") return 0;
	if (!tokens.every((token) => text.includes(token))) return 0;
	if (text === query) return 300;
	if (text.includes(query)) return 200;
	if (tokens.length === 1 && text.split(" ").includes(tokens[0])) return 166;
	return 150;
}

/** 条目相关度（0 = 不相关）。 */
export function marketItemScore(item, tokens, normalized, synonyms) {	const fields = [
		MARKET_FIELD_WEIGHT.name, marketSearchText(item.name),
		MARKET_FIELD_WEIGHT.name, marketSearchText(item.npm ?? ""),
		MARKET_FIELD_WEIGHT.owner, marketSearchText(item.publisher ?? ""),
		MARKET_FIELD_WEIGHT.description, marketSearchText(item.description ?? ""),
		MARKET_FIELD_WEIGHT.keywords, marketSearchText((item.keywords ?? []).join(" ")),
		MARKET_FIELD_WEIGHT.meta, marketSearchText(`${item.repository ?? ""} ${item.homepage ?? ""}`)
	];
	let best = 0;
	for (let i = 0; i < fields.length; i += 2) {
		const relevance = marketFieldRelevance(fields[i + 1], tokens, normalized);
		if (relevance > 0) best = Math.max(best, fields[i] + relevance);
	}
	if (best === 0) {
		// 跨字段 AND 保底召回（dshmarket 不做这条，「名字里一个词 + 描述里一个词」会整条搜不到）
		const haystack = fields.filter((_, index) => index % 2 === 1).join(" ");
		if (tokens.every((token) => haystack.includes(token))) best = 120;
	}
	if (best === 0 && synonyms.size > 0) {
		const synonymText = marketSearchText([item.name, item.publisher ?? "", item.description ?? "", (item.keywords ?? []).join(" ")].join(" "));
		const words = synonymText.split(" ");
		const hit = [...synonyms].some((term) => {
			const t = marketSearchText(term);
			if (t === "") return false;
			return /^[a-z0-9]+$/.test(t) ? words.includes(t) || words.includes(`${t}s`) : synonymText.includes(t);
		});
		if (hit) best = Math.floor(MARKET_FIELD_WEIGHT.description / 10);
	}
	return best;
}

/** 单条目的相关度分数（0 = 与查询无关）。宿主用它来**过滤**零分结果。 */
export function marketRelevance(item, query) {
	const normalized = marketSearchText(query);
	const tokens = normalized.split(" ").filter(Boolean);
	if (tokens.length === 0) return 0;
	return marketItemScore(item, tokens, normalized, marketSynonymSet(tokens));
}

/** 排序：相关度降序，同分保留原顺序（npm 搜索的流行度序）。 */
export function rankMarketResults(items, query) {
	const normalized = marketSearchText(query);
	const tokens = normalized.split(" ").filter(Boolean);
	if (tokens.length === 0) return items;
	const synonyms = marketSynonymSet(tokens);
	return items
		.map((item, index) => ({ item, index, score: marketItemScore(item, tokens, normalized, synonyms) }))
		.sort((a, b) => (b.score - a.score) || (a.index - b.index))
		.map((row) => row.item);
}
