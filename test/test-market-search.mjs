// test-market-search.mjs — 1.1.6 市场搜索的纯函数（归一化 / 字段权重 / 跨字段保底 / 同义词 / 排序稳定性）
// 用法: node test-market-search.mjs
import { marketSearchText, marketFieldRelevance, marketSynonymSet, marketRelevance, rankMarketResults, MARKET_FIELD_WEIGHT } from "../lib/market-search.mjs";

let failed = 0;
const results = [];
const check = (name, fn) => {
	try {
		fn();
		results.push({ ok: true, name });
	} catch (error) {
		failed += 1;
		results.push({ ok: false, name, detail: error instanceof Error ? error.message : String(error) });
	}
};
const eq = (actual, expected, label) => {
	const a = JSON.stringify(actual);
	const b = JSON.stringify(expected);
	if (a !== b) throw new Error(`${label}：期望 ${b}，实际 ${a}`);
};
const assert = (value, label) => {
	if (value !== true) throw new Error(label);
};
const item = (over = {}) => ({ name: "", npm: null, publisher: null, description: null, keywords: [], repository: null, homepage: null, ...over });

// ---------------------------------------------------------------- 归一化

check("① 归一化：NFKC / 小写 / 汉字↔拉丁插空格 / 符号折空格", () => {
	eq(marketSearchText("MCP管理"), "mcp 管理", "中英混排");
	eq(marketSearchText("管理MCP"), "管理 mcp", "反序混排");
	eq(marketSearchText("@Scope/Name"), "scope name", "scope 折空格");
	eq(marketSearchText("ＤＳＨ　壁纸"), "dsh 壁纸", "全角 → 半角并压空格");
	eq(marketSearchText("  a__b  "), "a b", "下划线折空格 + trim");
});

// ---------------------------------------------------------------- 字段相关度

check("② 单字段相关度：精确 300 > 短语 200 > 整词 166 > 散落 150；缺 token 归零", () => {
	// 散落：两个 token 都在，但 query 不是连续短语（"wallpaper" 含 wall/paper）
	eq(marketFieldRelevance("wallpaper", ["wall", "paper"], "wall paper"), 150, "散落");
	// 整词：单 token，且 query 不是它的一部分（多词 query 才走这条：text 里有整词但不连续）
	eq(marketFieldRelevance("dsh wallpaper engine", ["engine"], "engine helper"), 166, "整词");
	// 短语：query 连续出现在 text 里
	eq(marketFieldRelevance("wallpaper engine", ["engine"], "engine"), 200, "短语");
	// 精确：整字段等于 query
	eq(marketFieldRelevance("wallpaper", ["wallpaper"], "wallpaper"), 300, "精确");
	eq(marketFieldRelevance("wallpaper", ["wallpaper", "engine"], "wallpaper engine"), 0, "少一个 token");
	eq(marketFieldRelevance("", ["x"], "x"), 0, "空字段");
});

// ---------------------------------------------------------------- 权重排序

check("③ 名字命中优先于描述命中（700 vs 280），同分保留原顺序", () => {
	const list = [
		item({ name: "aaa-thing", description: "a wallpaper helper" }),
		item({ name: "dsh-wallpaper", description: "nothing" }),
		item({ name: "zzz-wallpaper", description: "also wallpaper" })
	];
	eq(rankMarketResults(list, "wallpaper").map((x) => x.name), ["dsh-wallpaper", "zzz-wallpaper", "aaa-thing"], "排序");
	// 两条名字命中的分数相同 → 保持输入顺序
	eq(rankMarketResults([item({ name: "b-wallpaper" }), item({ name: "a-wallpaper" })], "wallpaper").map((x) => x.name), ["b-wallpaper", "a-wallpaper"], "同分稳定");
});

check("④ 精确包名最高档：text===query 得 700+300", () => {
	const list = [item({ name: "dsh-drydock" }), item({ name: "dsh-drydock-plus" })];
	eq(rankMarketResults(list, "dsh-drydock").map((x) => x.name), ["dsh-drydock", "dsh-drydock-plus"], "精确名优先");
});

check("⑤ 多关键词：同字段 AND 命中优先，跨字段也能召回（保底 120）", () => {
	const second = item({ name: "dsh-memory", description: "store memories locally" });
	const cross = item({ name: "dsh-notes", description: "memory backup for git" });
	const out = rankMarketResults([cross, second], "memory");
	eq(out.map((x) => x.name), ["dsh-memory", "dsh-notes"], "memory 命中名字优先于描述");
	const two = rankMarketResults(
		[item({ name: "dsh-alpha", description: "wallpaper helper" }), item({ name: "dsh-wall", description: "alpha helpers" })],
		"wall alpha"
	);
	eq(two.length, 2, "两词都能跨字段召回");
});

// ---------------------------------------------------------------- 同义词

check("⑥ 同义词：命中组内任一词即展开；同义词权重恒低于任何字面命中", () => {
	const syn = marketSynonymSet(["wallpaper"]);
	assert(syn.has("壁纸") && syn.has("background"), "壁纸组应展开");
	// 字面命中（名字里就有 wallpaper）> 只有同义词命中（描述里是「壁纸」）> 完全无关
	const literal = item({ name: "dsh-wallpaper" });
	const synonymOnly = item({ name: "dsh-bg-switcher", description: "壁纸切换工具" });
	const unrelated = item({ name: "dsh-unrelated" });
	const out = rankMarketResults([unrelated, synonymOnly, literal], "wallpaper");
	eq(out.map((x) => x.name), ["dsh-wallpaper", "dsh-bg-switcher", "dsh-unrelated"], "字面 > 同义词 > 无关");
});

check("⑦ 同义词只按整词/子串边界匹配，不跨词误命中", () => {
	// 没有任何组收录 digital：数字类词不该拉出「终端」组
	eq([...marketSynonymSet(["digital"])].length, 0, "digital 不该展开任何组");
	assert(marketSynonymSet(["search"]).has("搜索"), "search 应展开出搜索组");
	assert(marketSynonymSet(["搜索"]).has("websearch"), "搜索 应展开出 websearch");
	// 复数容忍：tts 组内 speech 的复数形式也算命中
	assert(marketSynonymSet(["speech"]).has("语音"), "speech 应展开出语音组");
});

// ---------------------------------------------------------------- 边界

check("⑧ 空查询/无匹配：空查询原样返回；完全无关的条目排在最后但仍在结果里", () => {
	const list = [item({ name: "a" }), item({ name: "b" })];
	eq(rankMarketResults(list, "   ").length, 2, "空查询不丢条");
	const scored = rankMarketResults([item({ name: "zzz" }), item({ name: "wallpaper" })], "wallpaper");
	eq(scored.map((x) => x.name), ["wallpaper", "zzz"], "无关条目保留在尾部");
});

check("⑨ 权重常量与文档一致（名字 700 / 作者 400 / 描述 280 / 关键词 240 / 仓库 180）", () => {
	eq(MARKET_FIELD_WEIGHT, { name: 700, owner: 400, description: 280, keywords: 240, meta: 180 }, "权重表");
});

check("⑩ 不修改入参数组（纯函数）", () => {
	const list = [item({ name: "b-wallpaper" }), item({ name: "a-wallpaper" })];
	const before = list.map((x) => x.name);
	rankMarketResults(list, "wallpaper");
	eq(list.map((x) => x.name), before, "入参顺序不变");
});

check("⑪ marketRelevance：零分/正分判定（宿主用它过滤无关结果）", () => {
	const related = { name: "dsh-wallpaper", description: "wallpaper engine" };
	const unrelated = { name: "dsh-unrelated", description: "nothing here" };
	assert(marketRelevance(related, "wallpaper") > 0, "相关条目应 > 0");
	eq(marketRelevance(unrelated, "wallpaper"), 0, "无关条目应为 0");
	eq(marketRelevance(related, ""), 0, "空查询为 0");
	// 同义词也算相关（不然「壁纸」搜不到 wallpaper）
	assert(marketRelevance(related, "壁纸") > 0, "同义词命中应 > 0");
});

// ---------------------------------------------------------------- 收尾

for (const entry of results) console.log((entry.ok ? "PASS" : "FAIL") + " " + entry.name + (entry.ok ? "" : " — " + entry.detail));
console.log(`共 ${results.length} 项：${results.length - failed} 绿，${failed} 红`);
process.exitCode = failed > 0 ? 1 : 0;
