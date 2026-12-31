// test-render.mjs — 在 jsdom 中真实渲染 PluginManagerTab，复现「搜索 + 点开关」交互
// 用法: node test-render.mjs
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import { JSDOM } from "jsdom";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react-dom/test-utils";

const require = createRequire(import.meta.url);

// ---- 1. jsdom 环境
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://127.0.0.1:3080/" });
global.window = dom.window;
global.document = dom.window.document;
Object.defineProperty(global, "navigator", { value: dom.window.navigator, configurable: true });
global.HTMLElement = dom.window.HTMLElement;
global.Node = dom.window.Node;
global.getComputedStyle = dom.window.getComputedStyle;
global.CSS = dom.window.CSS;

// ---- 2. 通过 __ModuleLoader__ 契约加载打包后的 client bundle
let handoff = null;
const sandbox = {
	window: {
		__ModuleLoader__: {
			load: (h) => {
				handoff = h;
			}
		},
		navigator: { language: "en-US" }
	},
	console,
	URL,
	setTimeout,
	clearTimeout,
	// 1.1.6「预演并更新」向导点「立即更新」后 busy=update:* 会挂进度轮询 effect（setInterval）；
	// 真浏览器两者都有，vm 沙箱此前只注了 setTimeout —— 补齐避免 ReferenceError。
	setInterval,
	clearInterval
};
vm.createContext(sandbox);
// lib/client.js 是**构建产物，从 1.0.5 起不入库**（.gitignore）：新克隆的仓库直接单跑本文件会缺产物。
// 给一条能照做的提示，不要抛出难懂的 ENOENT。
if (!existsSync("lib/client.js")) {
	console.error("[错误] 缺 lib/client.js：它是构建产物、已不入库。先跑 `node build.mjs`（或直接 `npm test`，会先构建）。");
	process.exit(1);
}
const code = readFileSync("lib/client.js", "utf8");
vm.runInContext(code, sandbox, { filename: "lib/client.js" });
if (!handoff) throw new Error("bundle did not register");
const exportsObj = handoff.factory((id) => require(id));
const { PluginManagerTab, MarketPanel, shouldDebounceSearch, SEARCH_DEBOUNCE_MS, VISIBLE_ROWS_INITIAL, VISIBLE_ROWS_STEP, NARROW_PANEL_WIDTH, WIDE_ROW_LAYOUT, NARROW_ROW_LAYOUT } = exportsObj;
if (typeof PluginManagerTab !== "function") throw new Error("no PluginManagerTab export");
if (typeof MarketPanel !== "function") throw new Error("no MarketPanel export");
if (typeof shouldDebounceSearch !== "function") throw new Error("no shouldDebounceSearch export (P-05)");
// A4：渐进渲染窗口常量必须从客户端导出（测试据此断言行数，避免与实现各写一份魔法数字）
if (!Number.isInteger(VISIBLE_ROWS_INITIAL) || VISIBLE_ROWS_INITIAL <= 0) throw new Error(`A4: VISIBLE_ROWS_INITIAL export missing/bad: ${VISIBLE_ROWS_INITIAL}`);
if (!Number.isInteger(VISIBLE_ROWS_STEP) || VISIBLE_ROWS_STEP <= 0) throw new Error(`A4: VISIBLE_ROWS_STEP export missing/bad: ${VISIBLE_ROWS_STEP}`);

// ---- 2b. P-05：搜索防抖的纯函数语义（可证伪：修复前没有「输入值 ≠ 生效过滤值」这个概念，
//          过滤在每次 onChange 同步执行；现在必须由 shouldDebounceSearch 决定是否起定时器）
{
	const cases = [
		{ query: "theme", filterQuery: "", want: true, why: "刚输入、过滤值还没跟上 → 必须起防抖定时器" },
		{ query: "theme", filterQuery: "theme", want: false, why: "过滤值已跟上 → 不再起定时器（不做多余重建）" },
		{ query: "", filterQuery: "theme", want: true, why: "清空搜索（本项最贵：199 行重建）→ 同样走防抖等停顿" },
		{ query: "", filterQuery: "", want: false, why: "初始态一致 → 不起定时器" }
	];
	for (const c of cases) {
		const got = shouldDebounceSearch(c.query, c.filterQuery);
		if (got !== c.want) throw new Error(`P-05 shouldDebounceSearch(${JSON.stringify(c.query)}, ${JSON.stringify(c.filterQuery)}) = ${got}，期望 ${c.want}（${c.why}）`);
	}
	if (!(SEARCH_DEBOUNCE_MS >= 100 && SEARCH_DEBOUNCE_MS <= 150)) {
		throw new Error(`P-05 防抖窗口不在审计建议的 100–150 ms 区间：${SEARCH_DEBOUNCE_MS}`);
	}
	console.log(`RESULT: PASS - P-05 search debounce pure logic (${cases.length} cases, window ${SEARCH_DEBOUNCE_MS}ms)`);
}

// ---- 3. 构造一个真实感 snapshot（覆盖 needsUpdate/managed/protected 各状态；e1/e2 架构自带，e3-e6 用户安装）
const entries = [
	{ entryId: "e1", configId: "agent", moduleName: "@deepseek-ai/dsh-agent", packageName: "@deepseek-ai/dsh-agent", description: "Agent 核心", necessity: "core", enabled: true, phase: "active", error: null, protected: true, protectionReason: "必需", archived: false, origin: "builtin", installedVersion: "0.1.0-rc.6", latestVersion: "0.1.0-rc.6", updateSource: "官方源 (npm)", needsUpdate: false, managed: false },
	{ entryId: "e2", configId: "ui-theme", moduleName: "@deepseek-ai/dsh-client-ui-theme", packageName: "@deepseek-ai/dsh-client-ui-theme", description: "主题", necessity: "recommended", enabled: true, phase: "active", error: null, protected: false, protectionReason: null, archived: false, origin: "builtin", installedVersion: "0.1.0-rc.6", latestVersion: "0.1.0-rc.9", updateSource: "官方源 (npm)", needsUpdate: true, managed: false },
	{ entryId: "e3", configId: "community-mod", moduleName: "community-mod", packageName: "community-mod", description: "社区插件", necessity: "optional", enabled: false, phase: null, error: null, protected: false, protectionReason: null, archived: false, origin: "user", installedVersion: "1.0.0", latestVersion: "1.2.0", updateSource: "官方源 (npm)", needsUpdate: true, managed: true },
	{ entryId: "e4", configId: "broken-mod", moduleName: "broken-mod", packageName: "broken-mod", description: "坏插件", necessity: "recommended", enabled: false, phase: "failed", error: "boom", protected: false, protectionReason: null, archived: false, origin: "user", installedVersion: "1.0.0", latestVersion: "1.0.0", updateSource: "官方源 (npm)", needsUpdate: false, managed: true },
	{ entryId: "e5", configId: "pkg-no-version", moduleName: "pkg-no-version", packageName: "pkg-no-version", description: "无版本", necessity: "optional", enabled: true, phase: "active", error: null, protected: false, protectionReason: null, archived: false, origin: "user", installedVersion: "0.1.0", latestVersion: null, updateSource: null, updateReason: "not-found", needsUpdate: null, managed: true },
	{ entryId: "e6", configId: "vision-router", moduleName: "dsh-vision-router", packageName: "dsh-vision-router", description: "视觉路由（自带配置）", necessity: "optional", enabled: true, phase: "active", error: null, protected: false, protectionReason: null, archived: false, origin: "user", installedVersion: "1.3.0", latestVersion: null, updateSource: null, updateReason: "network", needsUpdate: null, managed: true }
];
const makeSnapshot = (entriesMut) => ({
	profileName: "web",
	entries: entriesMut ?? entries,
	sources: [
		{ name: "官方源 (npm)", url: "https://registry.npmjs.org", enabled: true, official: true, type: "registry" },
		{ name: "GitHub 官方仓库", url: "https://github.com/deepseek-ai/deepseek-harness", enabled: true, official: true, type: "github" },
		{ name: "npmmirror 镜像", url: "https://registry.npmmirror.com", enabled: false, official: false, type: "registry" }
	]
});

// ---- 4. 渲染并模拟交互
const root = createRoot(document.getElementById("root"));
const calls = { list: 0, setEnabled: 0, update: 0, refresh: 0, setSources: 0, getSources: 0 };
const api = {
	list: async () => {
		calls.list++;
		return makeSnapshot();
	},
	refresh: async () => {
		calls.refresh++;
		return makeSnapshot();
	},
	setEnabled: async (entryId, enabled) => {
		calls.setEnabled++;
		// 模拟成功收据：entries 中该行 enabled 翻转
		const next = entries.map((e) => (e.entryId === entryId ? { ...e, enabled } : e));
		return { enabled, items: [{ entryId, status: "changed", message: null }], snapshot: makeSnapshot(next) };
	},
	update: async (names) => {
		calls.update++;
		return { items: names.map((n) => ({ packageName: n, status: "updated", message: "ok", installedVersion: "1.2.0", latestVersion: "1.2.0" })), snapshot: makeSnapshot() };
	},
	setSources: async (sources) => {
		calls.setSources++;
		return makeSnapshot();
	},
	// A5：当前客户端本就不调用 getSources()（更新源随 list() 快照一起下发）。这里加计数包装，
	// 一旦将来有人「顺手」补一次独立 RPC，断言会立刻失败，防回归。
	getSources: async () => {
		calls.getSources++;
		return makeSnapshot();
	}
};
const t = (k) => k;

let renderError = null;
try {
	await act(async () => {
		root.render(React.createElement(PluginManagerTab, { ...api, t }));
	});
	console.log("initial render OK; list calls:", calls.list);

	// A5：挂载只发一次 list() RPC；不得单独再发 getSources()（来源随 list 快照下发）。
	// 这里必须在后续场景（root2/root3… 复用同一份 api/calls 计数）挂载前断言，否则计数会被叠加。
	if (calls.list !== 1) throw new Error(`A5：挂载后 list 调用次数应为 1，实际 ${calls.list}`);
	if (calls.getSources !== 0) throw new Error(`A5：挂载不应调用 getSources()，实际 ${calls.getSources} 次`);
	console.log("RESULT: PASS - A5 mount RPC (list=1, getSources=0)");

	// 来源筛选：用户安装 chips（展开 recommended/optional 后断言）
	const rootEl = document.getElementById("root");
	const findBtnByText = (text) => Array.from(rootEl.querySelectorAll("button")).find((b) => b.textContent.includes(text));
	const findHeader = (text) => Array.from(rootEl.querySelectorAll("header")).find((h) => h.textContent.startsWith(text));
	const originUserChip = findBtnByText("originUser");
	if (!originUserChip) throw new Error("origin user chip not found");
	await act(async () => {
		originUserChip.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
	});
	if (rootEl.textContent.includes("agent")) throw new Error("builtin entry still visible after originUser filter");
	await act(async () => {
		findHeader("necessityUser").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
	});
	const textAfterUser = rootEl.textContent;
	if (!textAfterUser.includes("broken-mod") || !textAfterUser.includes("community-mod")) {
		throw new Error("user entries missing after originUser filter: " + textAfterUser.slice(0, 300));
	}
	if (!textAfterUser.includes("originUser")) throw new Error("user badge not rendered on rows");
	// 架构自带
	await act(async () => {
		findBtnByText("originBuiltin").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
	});
	await act(async () => {
		findHeader("necessityBuiltin").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
	});
	const textAfterBuiltin = rootEl.textContent;
	if (!textAfterBuiltin.includes("agent") || textAfterBuiltin.includes("community-mod")) {
		throw new Error("builtin filter wrong: " + textAfterBuiltin.slice(0, 300));
	}
	// 全部
	await act(async () => {
		findBtnByText("originAll").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
	});
	if (!rootEl.textContent.includes("community-mod")) throw new Error("originAll reset failed");
	console.log("RESULT: PASS - origin filter (user/builtin/all) + user badges");

	// C-09 文案（弱网）：版本未知必须区分「网络不可达，可重试」(e6 updateReason=network)
	// 与「源里没有此插件/无更新」(e5 updateReason=not-found)，不能再一律显示「版本未知」
	if (!rootEl.textContent.includes("versionNetworkError")) throw new Error("network-reason version hint missing (C-09): " + rootEl.textContent.slice(0, 300));
	if (!rootEl.textContent.includes("versionNotFound")) throw new Error("not-found version hint missing (C-09)");
	console.log("RESULT: PASS - C-09 version hints (network / not-found) rendered distinctly");

	// 搜索
	// 注意（P-05）：这里**不能**用 jsdom 驱动文本输入做行为断言 —— 实测 React 18.3.1 + jsdom 24
	// 不投递 input/change 事件（onChange 永不触发；值跟踪器也已被直接赋值污染），
	// 因此「清空搜索每键延迟」只在真浏览器里测（audit/verify-090/rc2-perf-probe.mjs --section browser）。
	// 防抖逻辑本身用纯函数断言（见下方 P-05 段）。
	const searchInput = document.querySelector('input[type="search"]');
	if (!searchInput) throw new Error("search input not found");
	await act(async () => {
		searchInput.value = "theme";
		searchInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
	});
	console.log("search render OK（jsdom 不投递 input 事件，行为断言见纯函数段）");

	// 点开关（搜索过滤后可见的行）
	const checkbox = document.querySelector('input[type="checkbox"]');
	if (!checkbox) throw new Error("no checkbox found");
	await act(async () => {
		checkbox.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
	});
	console.log("toggle render OK; setEnabled calls:", calls.setEnabled);
} catch (error) {
	renderError = error;
	console.error("RENDER/INTERACTION ERROR:", error && error.stack ? error.stack : error);
	process.exitCode = 1;
}

if (!renderError) {
	console.log("RESULT: PASS - search + toggle interaction renders without error");
}

// ---- 5. 失败路径：setEnabled 抛错 -> 应显示错误反馈而非崩溃
const root2 = document.createElement("div");
document.body.appendChild(root2);
const root2Instance = createRoot(root2);
const apiFail = {
	...api,
	setEnabled: async () => {
		throw new Error("host refused");
	}
};
let failError = null;
try {
	await act(async () => {
		root2Instance.render(React.createElement(PluginManagerTab, { ...apiFail, t }));
	});
	await act(async () => {
		// v5 分区重构：默认只展开 core 区，fixture 里没有核心组件条目 → 先点开第一个分区头
		const sectionHeader = Array.from(root2.querySelectorAll("header")).find((h) => h.textContent.startsWith("necessity"));
		if (sectionHeader) sectionHeader.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
	});
	await act(async () => {
		// 注意：act 回调结束时才 flush 重渲染，点击后的查询必须放进下一个 act
		const checkbox = document.querySelector('#root + div input[type="checkbox"]') ?? root2.querySelector('input[type="checkbox"]');
		if (!checkbox) throw new Error("no checkbox in fail instance");
		checkbox.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
	});
	// 等待异步错误反馈渲染
	await new Promise((resolve) => setTimeout(resolve, 50));
	await act(async () => {});
	const alertText = root2.textContent;
	if (!alertText.includes("host refused")) throw new Error("failure feedback not rendered: " + alertText);
	console.log("RESULT: PASS - setEnabled failure shows feedback without crashing");
} catch (error) {
	failError = error;
	console.error("FAILURE-PATH ERROR:", error && error.stack ? error.stack : error);
	process.exitCode = 1;
}

// ---- 6. 受保护行的开关应 disabled（v4 分区重构后按 configId 定位受保护行，不再假设它是第一行）
if (!failError) {
	// 展开所有分区（受保护的 agent 条目在 builtin 区；只点「▸」折叠态的头，避免把已展开的分区点关）
	const closedHeaders = Array.from(root2.querySelectorAll("header")).filter((h) => h.textContent.startsWith("necessity") && h.textContent.includes("▸"));
	await act(async () => {
		for (const h of closedHeaders) h.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
	});
	const agentRow = Array.from(root2.querySelectorAll("li")).find((li) => li.textContent.includes("agent"));
	const protectedCheckbox = agentRow ? agentRow.querySelector('input[type="checkbox"]') : null;
	const firstRowProtected = entries[0].protected;
	if (!agentRow) {
		console.error("FAIL: protected entry row (agent) not rendered");
		process.exitCode = 1;
	} else if (firstRowProtected && protectedCheckbox && !protectedCheckbox.disabled) {
		console.error("FAIL: protected entry toggle should be disabled");
		process.exitCode = 1;
	} else {
		console.log("RESULT: PASS - protected entry toggle is disabled");
	}
}

// ---- 7. 插件市场：目录加载失败 -> 显示错误 + 重试按钮（先于成功用例，确保模块缓存未命中）
// 1.1.6：市场改成「搜索即用」——夹具也换成宿主 marketSearch 的返回形状
const marketSearchFixture = {
	query: "market",
	source: "npm-search",
	hasMore: false,
	notice: null,
	items: [
		{ name: "dsh-market", version: "1.2.0", npm: "dshmarket", repository: "https://github.com/dsh-market/dsh-market", homepage: null, publisher: "fkysly", updatedAt: "2025-06-01", description: "Visual plugin market", keywords: ["dsh-plugin", "market"], stars: null },
		{ name: "dsh-theme-zen", version: "0.3.1", npm: "dsh-theme-zen", repository: null, homepage: null, publisher: "zen", updatedAt: "2025-06-01", description: "A calm theme", keywords: ["dsh-plugin", "theme"], stars: null },
		{ name: "community-mod", version: "1.0.0", npm: "community-mod", repository: null, homepage: null, publisher: "comm", updatedAt: "2024-01-01", description: "Community module", keywords: ["dsh-plugin"], stars: null }
	]
};
const findButton = (container, text) => {
	for (const btn of container.querySelectorAll("button")) {
		if (btn.textContent.trim() === text) return btn;
	}
	return null;
};
const settle = async (ms = 30) => {
	await new Promise((resolve) => setTimeout(resolve, ms));
	await act(async () => {});
};
// 1.3.2（mod 卡片）：卡片的折叠菜单默认收起 —— 表格层的操作（预演更新、市场详情、配置入口、卸载、换源）都在菜单里。
// 先点「展开详情」；若该卡已展开（aria-expanded=true）则不动（点它会 toggle 收回）。
const expandModCard = async (container, key) => {
	const toggle = container.querySelector(`[data-mod-card-toggle="${key}"]`);
	if (!toggle) throw new Error(`mod card toggle missing: ${key}`);
	if (toggle.getAttribute("aria-expanded") !== "true") {
		await act(async () => { toggle.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
		await settle(10);
	}
};

const root3 = document.createElement("div");
document.body.appendChild(root3);
const root3Instance = createRoot(root3);
let marketError = null;
try {
	const root3b = document.createElement("div");
	document.body.appendChild(root3b);
	const root3bInstance = createRoot(root3b);
	await act(async () => {
		root3bInstance.render(React.createElement(MarketPanel, {
			marketSearch: async () => { throw new Error("offline"); },
			marketInstall: async () => ({ status: "failed", packageName: null, url: null, method: null, message: "n/a" }),
			busy: false, t, entries: [], initialQuery: "wallpaper"
		}));
	});
	await settle(60);
	const text3 = root3b.textContent;
	if (!text3.includes("marketLoadFail") || !text3.includes("offline")) {
		throw new Error("market search failure feedback not rendered: " + text3.slice(0, 300));
	}
	if (!text3.includes("marketRetry")) throw new Error("market retry button missing");
	await act(async () => { root3bInstance.unmount(); });
	console.log("RESULT: PASS - market search failure shows error + retry");
} catch (error) {
	marketError = error;
	console.error("MARKET FAILURE-PATH ERROR:", error && error.stack ? error.stack : error);
	process.exitCode = 1;
}

// ---- 8. 插件市场（1.1.6 搜索版）：结果渲染 / 已装徽标 / 两步安装 / 加载更多
const marketCalls = [];
let marketError2 = null;
try {
	const root4b = document.createElement("div");
	document.body.appendChild(root4b);
	const root4bInstance = createRoot(root4b);
	const searchCalls = [];
	const apiMarket = {
		marketSearch: async (query, options) => {
			searchCalls.push({ query, options });
			return marketSearchFixture;
		},
		marketInstall: async (target, dryRun) => {
			marketCalls.push({ target, dryRun });
			return { status: "installed", packageName: target.npm ?? target.name, url: target.repository ?? "", method: target.npm ? "npm" : "github", message: "installed ok" };
		}
	};
	await act(async () => {
		root4bInstance.render(React.createElement(MarketPanel, {
			...apiMarket, busy: false, t, entries: [{ entryId: "e1", packageName: "community-mod", needsUpdate: false, managed: true }], initialQuery: "market"
		}));
	});
	await settle(80);

	const text = () => root4b.textContent;
	if (searchCalls.length === 0) throw new Error("market search was not called for the initial query");
	if (searchCalls[0].query !== "market" || searchCalls[0].options.from !== 0) {
		throw new Error("market search args wrong: " + JSON.stringify(searchCalls[0]));
	}
	if (!text().includes("dsh-market") || !text().includes("Visual plugin market")) {
		throw new Error("search results not rendered: " + text().slice(0, 400));
	}
	// 结果卡片展示版本 / 发布者
	if (!text().includes("v1.2.0") || !text().includes("@fkysly")) throw new Error("result card version/publisher missing");
	// community-mod 已装（entries 里有 packageName=community-mod）→ 徽标
	if (!text().includes("marketInstalledBadge")) {
		throw new Error("installed badge missing: " + text().slice(0, 400));
	}
	console.log("RESULT: PASS - market search renders result cards with version/publisher and installed badge");

	// 两步安装：安装 → 确认 → 调 marketInstall（npm 名优先）→ 徽标出现
	await act(async () => {
		findButton(root4b, "marketInstall").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
	});
	if (!text().includes("marketConfirmInstall")) throw new Error("confirm state not armed");
	await act(async () => {
		findButton(root4b, "marketConfirmInstall").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
	});
	await settle(60);
	if (marketCalls.length !== 1) throw new Error(`marketInstall not called exactly once: ${marketCalls.length}`);
	if (marketCalls[0].target.npm !== "dshmarket" || marketCalls[0].dryRun !== false) {
		throw new Error("marketInstall target wrong: " + JSON.stringify(marketCalls[0]));
	}
	if (!text().includes("installed ok")) throw new Error("install feedback missing");
	if ((text().match(/marketInstalledBadge/g) || []).length !== 2) throw new Error("expected 2 installed badges after install");
	console.log("RESULT: PASS - two-step install calls host with the npm name and marks installed");
	await act(async () => { root4bInstance.unmount(); });
} catch (error) {
	marketError2 = error;
	console.error("MARKET RENDER ERROR:", error && error.stack ? error.stack : error);
	process.exitCode = 1;
}

// ---- 8b. GitHub 兜底条目必须能渲染（description 是字符串、无 version/npm），且追加按名去重
let marketFallbackShapeError = null;
try {
	const rootFb = document.createElement("div");
	document.body.appendChild(rootFb);
	const rootFbInstance = createRoot(rootFb);
	const pages = [
		{
			query: "wallpaper", source: "github-fallback", hasMore: true, notice: "npm 搜索不可用（timeout）；已改用 GitHub 搜索兜底。",
			items: [{ name: "owner/dsh-wallpaper", version: null, npm: null, repository: "https://github.com/owner/dsh-wallpaper", homepage: null, publisher: "owner", updatedAt: "2026-11-30", description: "github fallback entry", keywords: ["dsh-plugin"], stars: 42 }]
		},
		{
			query: "wallpaper", source: "github-fallback", hasMore: false, notice: null,
			items: [{ name: "owner/dsh-wallpaper", version: null, npm: null, repository: "https://github.com/owner/dsh-wallpaper", homepage: null, publisher: "owner", updatedAt: "2026-11-30", description: "github fallback entry", keywords: ["dsh-plugin"], stars: 42 }]
		}
	];
	let call = 0;
	await act(async () => {
		rootFbInstance.render(React.createElement(MarketPanel, {
			marketSearch: async () => pages[Math.min(call++, pages.length - 1)],
			marketInstall: async () => ({ status: "failed", packageName: null, url: null, method: null, message: "n/a" }),
			busy: false, t, entries: [], initialQuery: "wallpaper"
		}));
	});
	await settle(80);
	const textFb = rootFb.textContent;
	if (!textFb.includes("github fallback entry")) throw new Error("fallback shape: description (string) not rendered");
	if (!textFb.includes("★ 42")) throw new Error("fallback shape: stars number not rendered");
	if (textFb.includes("★ " ) && !textFb.includes("★ 42")) throw new Error("fallback shape: bare star glyph rendered");
	if (!textFb.includes("npm 搜索不可用")) throw new Error("fallback shape: transport notice missing");
	// 第二页重复同一条 → 追加去重后仍只有一行；hasMore=false 后按钮消失
	await act(async () => {
		const more = Array.from(rootFb.querySelectorAll("button")).find((b) => b.textContent.trim() === "marketMore");
		if (!more) throw new Error("fallback shape: load-more button missing on first page");
		more.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
	});
	await settle(80);
	const rows = Array.from(rootFb.querySelectorAll("strong")).filter((s) => s.textContent === "owner/dsh-wallpaper");
	if (rows.length !== 1) throw new Error("fallback shape: duplicate row after load-more (got " + rows.length + ")");
	console.log("RESULT: PASS - github fallback entries render (string description, stars) and load-more dedupes");
	await act(async () => { rootFbInstance.unmount(); });
} catch (error) {
	marketFallbackShapeError = error;
	console.error("MARKET FALLBACK-SHAPE ERROR:", error && error.stack ? error.stack : error);
	process.exitCode = 1;
}

// ---- 8c.（W13 / 1.2.4）市场卡片 README/仓库入口（F1）+ 自荐提示条（F2）
let marketW13Error = null;
try {
	// 假 localStorage 挂到 vm 沙箱的 window 上（bundle 里的 `window` 即 sandbox.window）。
	const promoStorage = new Map();
	sandbox.window.localStorage = {
		getItem: (key) => (promoStorage.has(key) ? promoStorage.get(key) : null),
		setItem: (key, value) => { promoStorage.set(key, String(value)); },
		removeItem: (key) => { promoStorage.delete(key); }
	};
	const PROMO_KEY = "dsh-drydock.marketPromo.v1";
	if (promoStorage.size !== 0) throw new Error("W13: fake localStorage should start empty");

	const w13Root = document.createElement("div");
	document.body.appendChild(w13Root);
	const w13RootInstance = createRoot(w13Root);
	const w13Search = async () => ({
		query: "market", source: "npm-search", hasMore: false, notice: null,
		items: [
			{ name: "dsh-market", version: "1.2.0", npm: "dshmarket", repository: "https://github.com/dsh-market/dsh-market", homepage: null, publisher: "fkysly", updatedAt: "2025-06-01", description: "Visual plugin market", keywords: ["dsh-plugin"], stars: null },
			{ name: "dsh-theme-zen", version: "0.3.1", npm: "dsh-theme-zen", repository: null, homepage: null, publisher: "zen", updatedAt: "2025-06-01", description: "A calm theme", keywords: ["dsh-plugin"], stars: null },
			{ name: "owner/dsh-wallpaper", version: null, npm: null, repository: "javascript:alert(1)", homepage: "data:text/html,<b>x</b>", publisher: "owner", updatedAt: "2025-06-01", description: "bad links only", keywords: ["dsh-plugin"], stars: null }
		]
	});
	await act(async () => {
		w13RootInstance.render(React.createElement(MarketPanel, {
			marketSearch: w13Search,
			marketInstall: async () => ({ status: "failed", packageName: null, url: null, method: null, message: "n/a" }),
			busy: false, t, entries: [], initialQuery: "market"
		}));
	});
	await settle(80);

	// F2：提示条首次显示，链接新标签 + noopener/noreferrer，两个关闭入口
	const promo = w13Root.querySelector("[data-market-promo]");
	if (!promo) throw new Error("W13: market promo bar not rendered on first open");
	if (promo.textContent.includes("marketPromoText") === false) throw new Error("W13: promo text missing");
	const promoLinks = Array.from(promo.querySelectorAll("a"));
	if (promoLinks.length !== 2) throw new Error(`W13: promo should have 2 links, got ${promoLinks.length}`);
	for (const anchor of promoLinks) {
		if (anchor.getAttribute("target") !== "_blank") throw new Error("W13: promo link target must be _blank");
		const rel = anchor.getAttribute("rel") || "";
		if (!rel.includes("noopener") || !rel.includes("noreferrer")) throw new Error(`W13: promo link rel insecure: ${rel}`);
		if (!String(anchor.getAttribute("href")).startsWith("https://github.com/")) throw new Error("W13: promo link must be https github");
	}
	if (!promoLinks.some((a) => a.getAttribute("href") === "https://github.com/nonentity303/dsh-drydock#readme")) throw new Error("W13: README link wrong");
	if (!promoLinks.some((a) => a.getAttribute("href") === "https://github.com/nonentity303/dsh-drydock")) throw new Error("W13: GitHub link wrong");
	const foreverBtn = promo.querySelector("button[data-market-promo-forever]") ?? Array.from(promo.querySelectorAll("button")).find((b) => b.textContent.includes("marketPromoDismissForever"));
	const sessionBtn = Array.from(promo.querySelectorAll("button")).find((b) => b.textContent.trim() === "✕");
	if (!foreverBtn || !sessionBtn) throw new Error("W13: promo close buttons missing");

	// F1：卡片入口优先级 —— repository 是 GitHub → README 链到规范化仓库；无仓库主页 → npm 页兜底；非法入口不渲染坏链接
	const links = Array.from(w13Root.querySelectorAll("a[data-market-link]"));
	const linkOfRow = (name) => {
		const strong = Array.from(w13Root.querySelectorAll("strong")).find((s) => s.textContent === name);
		if (!strong) return null;
		const row = strong.closest("div").parentElement;
		return Array.from(row.querySelectorAll("a[data-market-link]"))[0] ?? null;
	};
	const ghLink = linkOfRow("dsh-market");
	if (!ghLink) throw new Error("W13: GitHub README link missing on dsh-market card");
	if (ghLink.getAttribute("href") !== "https://github.com/dsh-market/dsh-market#readme") throw new Error("W13: github href not normalized: " + ghLink.getAttribute("href"));
	if (ghLink.getAttribute("target") !== "_blank") throw new Error("W13: card link target must be _blank");
	const ghRel = ghLink.getAttribute("rel") || "";
	if (!ghRel.includes("noopener") || !ghRel.includes("noreferrer")) throw new Error("W13: card link rel insecure: " + ghRel);
	if (ghLink.textContent !== "marketReadme") throw new Error("W13: GitHub card label should be README, got " + ghLink.textContent);
	const npmLink = linkOfRow("dsh-theme-zen");
	if (!npmLink) throw new Error("W13: npm fallback link missing on dsh-theme-zen card");
	if (npmLink.getAttribute("href") !== "https://www.npmjs.com/package/dsh-theme-zen#readme") throw new Error("W13: npm fallback href wrong: " + npmLink.getAttribute("href"));
	if (npmLink.textContent !== "marketNpmPage") throw new Error("W13: npm card label wrong: " + npmLink.textContent);
	if (linkOfRow("owner/dsh-wallpaper") !== null) throw new Error("W13: entry with only unsafe URLs and invalid npm name must not render a link");
	for (const anchor of links) {
		const href = String(anchor.getAttribute("href"));
		if (!href.startsWith("https://")) throw new Error("W13: rendered non-https card link: " + href);
	}
	console.log("RESULT: PASS - W13 market cards render normalized README/GitHub and safe npm fallback links");

	// F2：✕ 当次隐藏（不写 localStorage），重挂载（刷新）后仍显示
	await act(async () => {
		sessionBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
	});
	if (w13Root.querySelector("[data-market-promo]")) throw new Error("W13: promo bar should hide after ✕");
	if (promoStorage.size !== 0) throw new Error("W13: ✕ must not persist to localStorage");
	await act(async () => { w13RootInstance.unmount(); });
	const w13Root2 = document.createElement("div");
	document.body.appendChild(w13Root2);
	const w13Root2Instance = createRoot(w13Root2);
	await act(async () => {
		w13Root2Instance.render(React.createElement(MarketPanel, {
			marketSearch: w13Search,
			marketInstall: async () => ({ status: "failed", packageName: null, url: null, method: null, message: "n/a" }),
			busy: false, t, entries: [], initialQuery: "market"
		}));
	});
	await settle(80);
	if (!w13Root2.querySelector("[data-market-promo]")) throw new Error("W13: promo bar should reappear after refresh when only ✕ was used");
	console.log("RESULT: PASS - W13 promo ✕ hides only for the current mount (no persistence)");

	// F2：「不再提示」写 localStorage 并持久隐藏（重挂载后也不显示）
	const foreverBtn2 = Array.from(w13Root2.querySelectorAll("[data-market-promo] button")).find((b) => b.textContent.includes("marketPromoDismissForever"));
	await act(async () => {
		foreverBtn2.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
	});
	if (w13Root2.querySelector("[data-market-promo]")) throw new Error("W13: promo bar should hide after 不再提示");
	if (promoStorage.get(PROMO_KEY) !== "dismissed") throw new Error(`W13: localStorage key/value wrong: ${promoStorage.get(PROMO_KEY)}`);
	await act(async () => { w13Root2Instance.unmount(); });
	const w13Root3 = document.createElement("div");
	document.body.appendChild(w13Root3);
	const w13Root3Instance = createRoot(w13Root3);
	await act(async () => {
		w13Root3Instance.render(React.createElement(MarketPanel, {
			marketSearch: w13Search,
			marketInstall: async () => ({ status: "failed", packageName: null, url: null, method: null, message: "n/a" }),
			busy: false, t, entries: [], initialQuery: "market"
		}));
	});
	await settle(80);
	if (w13Root3.querySelector("[data-market-promo]")) throw new Error("W13: promo bar must stay hidden after 不再提示 + refresh");
	await act(async () => { w13Root3Instance.unmount(); });
	console.log("RESULT: PASS - W13 promo 不再提示 persists to localStorage dsh-drydock.marketPromo.v1 and stays hidden");

	// i18n：新键在 zh/en 两份字典都存在（bundle 源码里每个键至少出现 2 次），并且两条语言文案都在
	const bundleSrc = readFileSync("lib/client.js", "utf8");
	for (const key of ["marketReadme", "marketHomepage", "marketNpmPage", "marketLinkSource", "marketPromoText", "marketPromoReadme", "marketPromoGithub", "marketPromoDismissForever", "marketPromoDismissSession"]) {
		// 每条键在 zh 与 en 两份字典里各出现一次（对象字面量 `key: "..."`），共至少 2 次
		const occurrences = bundleSrc.split(`${key}:`).length - 1;
		if (occurrences < 2) throw new Error(`W13: i18n key ${key} missing in zh/en dictionaries (found ${occurrences})`);
	}
	// esbuild 把非 ASCII 转义成 \uXXXX，检查中文文案前先解码
	const decodedBundle = bundleSrc.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
	if (!decodedBundle.includes("DSH 引擎船坞") || !bundleSrc.includes("DSH engine drydock")) throw new Error("W13: zh/en promo text missing in bundle");
	console.log("RESULT: PASS - W13 i18n keys and zh/en promo copy exist in bundle");
} catch (error) {
	marketW13Error = error;
	console.error("MARKET W13 ERROR:", error && error.stack ? error.stack : error);
	process.exitCode = 1;
}

// ---- 8d.（W14 / 1.2.4）市场安装预演：确认 → 预演（pass）→ 点「立即安装」提交同一 key → 徽标；旧宿主提示后回退直装
let marketW14Error = null;
try {
	const reserve14 = document.createElement("div");
	document.body.appendChild(reserve14);
	const reserve14Instance = createRoot(reserve14);
	const w14 = { rehearseCalls: [], statusCalls: [], commitCalls: [], installCalls: [], restartCalls: 0 };
	const passState = {
		key: "mkt-w14", state: "pass", ok: true, phase: "cleanup", ms: 1200, port: 33111, profile: "p",
		spec: "dshmarket@1.2.1", reason: null, logTail: null, startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:00:01.000Z",
		steps: [{ phase: "prepare", ok: true, ms: 5 }], packageName: "dshmarket", method: "npm", version: "1.2.1", code: null, expiresAt: "2099-01-01T00:00:00.000Z"
	};
	await act(async () => {
		reserve14Instance.render(React.createElement(MarketPanel, {
			marketSearch: async () => marketSearchFixture,
			marketInstall: async (target, dryRun) => { w14.installCalls.push({ target, dryRun }); return { status: "installed", packageName: target.npm ?? target.name, url: "", method: "npm", message: "direct ok" }; },
			marketRehearse: async (target) => { w14.rehearseCalls.push(target); return passState; },
			marketRehearseStatus: async (key) => { w14.statusCalls.push(key); return passState; },
			marketCommitInstall: async (key) => { w14.commitCalls.push(key); return { status: "installed", packageName: "dshmarket", url: "https://registry.npmjs.org/dshmarket", method: "npm", message: "rehearsed-installed ok", code: null }; },
			marketRehearseSupport: () => ({ available: true, reason: null }),
			restartHarness: async () => { w14.restartCalls += 1; return { accepted: true, message: "restart-queued-ok" }; },
			busy: false, t, entries: [], initialQuery: "market"
		}));
	});
	await settle(80);
	await act(async () => { findButton(reserve14, "marketInstall").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	if (!reserve14.textContent.includes("marketConfirmInstall")) throw new Error("W14: confirm state not armed");
	await act(async () => { findButton(reserve14, "marketConfirmInstall").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	await settle(80);
	if (w14.installCalls.length !== 0) throw new Error(`W14: direct marketInstall called despite rehearsal support (${w14.installCalls.length})`);
	if (w14.rehearseCalls.length !== 1) throw new Error(`W14: marketRehearse not called exactly once (${w14.rehearseCalls.length})`);
	const target0 = w14.rehearseCalls[0];
	if (target0.name !== "dsh-market" || target0.npm !== "dshmarket" || target0.url !== "https://github.com/dsh-market/dsh-market") {
		throw new Error("W14: rehearsal target wrong: " + JSON.stringify(target0));
	}
	const dialog = reserve14.querySelector('[data-shadow-update-dialog][data-shadow-update-mode="install"]');
	if (!dialog) throw new Error("W14: install rehearsal dialog not rendered");
	if (!dialog.textContent.includes("marketRehearseDialogTitle") || !dialog.textContent.includes("marketRehearseMode")) throw new Error("W14: dialog title/mode label missing: " + dialog.textContent.slice(0, 200));
	if (!dialog.textContent.includes("dsh-market")) throw new Error("W14: dialog target name missing");
	if (!dialog.textContent.includes("v1.2.1")) throw new Error("W14: dialog target version missing: " + dialog.textContent.slice(0, 200));
	if (!dialog.textContent.includes("marketRehearsePassHint")) throw new Error("W14: pass hint missing");
	// 预演通过不安装
	if (w14.commitCalls.length !== 0) throw new Error("W14: pass alone must not commit install");
	const nowBtn = dialog.querySelector("[data-shadow-update-now]");
	if (!nowBtn) throw new Error("W14: install-now button missing");
	await act(async () => { nowBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	await settle(80);
	if (w14.commitCalls.length !== 1 || w14.commitCalls[0] !== "mkt-w14") throw new Error("W14: commit key wrong: " + JSON.stringify(w14.commitCalls));
	if (w14.installCalls.length !== 0) throw new Error("W14: fallback direct marketInstall must not be called");
	if (!reserve14.textContent.includes("rehearsed-installed ok")) throw new Error("W14: installed feedback missing");
	if (!reserve14.textContent.includes("marketInstalledBadge")) throw new Error("W14: installed badge missing after commit");
	// 安装完成后弹窗留在 done 阶段：提供显式「重启引擎生效」入口（不自动重启，避免打断会话）
	const doneDialog = reserve14.querySelector('[data-shadow-update-dialog][data-shadow-update-mode="install"]');
	if (!doneDialog) throw new Error("W14: dialog should stay open in done phase to offer restart");
	if (!doneDialog.querySelector("[data-shadow-update-restart]")) throw new Error("W14: restart-engine button missing after install");
	if (!doneDialog.querySelector("[data-shadow-update-restart-hint]")) throw new Error("W14: restart hint missing after install");
	if (w14.restartCalls !== 0) throw new Error("W14: restart must not be automatic after install");
	await act(async () => { doneDialog.querySelector("[data-shadow-update-restart]").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	await settle(50);
	if (w14.restartCalls !== 1) throw new Error(`W14: restartHarness not called exactly once (${w14.restartCalls})`);
	if (!reserve14.textContent.includes("restart-queued-ok")) throw new Error("W14: restart result feedback missing");
	const closeDone14 = Array.from(doneDialog.querySelectorAll("button")).find((b) => b.textContent.trim() === "selfUpdateClose");
	if (!closeDone14) throw new Error("W14: close button missing in done phase");
	await act(async () => { closeDone14.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	await settle(50);
	if (reserve14.querySelector('[data-shadow-update-dialog][data-shadow-update-mode="install"]')) throw new Error("W14: dialog should close after explicit close click");
	console.log("RESULT: PASS - W14 install rehearsal: confirm → rehearse pass → install-now commits same key → badge → explicit restart engine → close");
	await act(async () => { reserve14Instance.unmount(); });

	// 预演失败：对话框显示 fail 与原因，不出现「立即安装」，不提交
	const reserve14b = document.createElement("div");
	document.body.appendChild(reserve14b);
	const reserve14bInstance = createRoot(reserve14b);
	let commitFailCount = 0;
	await act(async () => {
		reserve14bInstance.render(React.createElement(MarketPanel, {
			marketSearch: async () => marketSearchFixture,
			marketInstall: async () => ({ status: "failed", packageName: null, url: null, method: null, message: "n/a" }),
			marketRehearse: async () => ({ ...passState, key: "mkt-fail", state: "fail", ok: false, reason: "隔离环境启动失败", code: "rehearsal-failed", version: null }),
			marketRehearseStatus: async () => ({ ...passState, key: "mkt-fail", state: "fail", ok: false, reason: "隔离环境启动失败", code: "rehearsal-failed", version: null }),
			marketCommitInstall: async () => { commitFailCount += 1; return { status: "installed", packageName: "dsh-market", url: "", method: "npm", message: "oops" }; },
			marketRehearseSupport: () => ({ available: true, reason: null }),
			busy: false, t, entries: [], initialQuery: "market"
		}));
	});
	await settle(80);
	await act(async () => { findButton(reserve14b, "marketInstall").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	await act(async () => { findButton(reserve14b, "marketConfirmInstall").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	await settle(80);
	const failDialog = reserve14b.querySelector('[data-shadow-update-dialog][data-shadow-update-mode="install"]');
	if (!failDialog) throw new Error("W14: fail dialog missing");
	if (!failDialog.textContent.includes("隔离环境启动失败")) throw new Error("W14: fail reason not shown: " + failDialog.textContent.slice(0, 300));
	if (failDialog.querySelector("[data-shadow-update-now]")) throw new Error("W14: install-now must not appear on failed rehearsal");
	if (commitFailCount !== 0) throw new Error("W14: failed rehearsal must not commit");
	await act(async () => { reserve14bInstance.unmount(); });
	console.log("RESULT: PASS - W14 failed rehearsal shows reason and blocks install");

	// 旧宿主（无预演 RPC）：明确提示后回退直装
	const reserve14c = document.createElement("div");
	document.body.appendChild(reserve14c);
	const reserve14cInstance = createRoot(reserve14c);
	const oldCalls = [];
	await act(async () => {
		reserve14cInstance.render(React.createElement(MarketPanel, {
			marketSearch: async () => marketSearchFixture,
			marketInstall: async (target, dryRun) => { oldCalls.push({ target, dryRun }); return { status: "installed", packageName: target.npm ?? target.name, url: "", method: "npm", message: "old-host ok" }; },
			marketRehearseSupport: () => ({ available: false, reason: "old-host-no-rehearse" }),
			busy: false, t, entries: [], initialQuery: "market"
		}));
	});
	await settle(80);
	await act(async () => { findButton(reserve14c, "marketInstall").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	await act(async () => { findButton(reserve14c, "marketConfirmInstall").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	await settle(80);
	if (oldCalls.length !== 1) throw new Error(`W14: old-host fallback should call marketInstall once (${oldCalls.length})`);
	if (!reserve14c.textContent.includes("old-host-no-rehearse")) throw new Error("W14: old-host fallback prompt missing");
	if (!reserve14c.textContent.includes("old-host ok")) throw new Error("W14: old-host install feedback missing");
	if (reserve14c.querySelector('[data-shadow-update-dialog][data-shadow-update-mode="install"]')) throw new Error("W14: old host must not open rehearsal dialog");
	await act(async () => { reserve14cInstance.unmount(); });
	console.log("RESULT: PASS - W14 old host without RPC prompts clearly then falls back to direct install");

	// i18n：W14 新键在 zh/en 两份字典都存在
	const bundleSrc14 = readFileSync("lib/client.js", "utf8");
	for (const key of ["marketRehearseDialogTitle", "marketRehearseMode", "marketRehearseTesting", "marketRehearseInstallNow", "marketRehearsePassHint", "marketRehearseInstalling", "marketRehearseInstallingShort", "marketRehearseCommitFailed", "marketRehearseTimeout", "marketRehearseStale", "marketRehearseUnavailable", "marketRehearsing", "marketSearchDone", "shadowUpdateRestart", "shadowUpdateRestartHint", "shadowUpdateRestarting", "shadowUpdateRestartQueued"]) {
		const occurrences = bundleSrc14.split(`${key}:`).length - 1;
		if (occurrences < 2) throw new Error(`W14: i18n key ${key} missing in zh/en dictionaries (found ${occurrences})`);
	}
	const decoded14 = bundleSrc14.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
	if (!decoded14.includes("预演并安装") || !bundleSrc14.includes("Rehearse & install")) throw new Error("W14: zh/en rehearsal dialog copy missing in bundle");
	console.log("RESULT: PASS - W14 i18n keys and zh/en rehearsal copy exist in bundle");
} catch (error) {
	marketW14Error = error;
	console.error("MARKET W14 ERROR:", error && error.stack ? error.stack : error);
	process.exitCode = 1;
}

// ---- 9. 第三方配置出口（0.1.7：plugins.row.config / plugins.bundle.config）
//      验收点：只有**已注册**的键才产生按钮与出口；summary/page 走框架 renderSlot 三项签名；
//      未注册键既不渲染也不调用 renderSlot（stub 对未知键直接抛错）。
const root5 = document.createElement("div");
document.body.appendChild(root5);
const root5Instance = createRoot(root5);
let configCardsError = null;
try {
	const renderCalls = [];
	const renderSlotStub = (key, ownerProps, opts) => {
		renderCalls.push({ key, view: ownerProps?.view, entryKey: opts?.entryKey, only: opts?.only });
		if (key === "plugins.row.config" && opts?.entryKey === "dsh-vision-router#vision-router") {
			return ownerProps?.view === "summary"
				? React.createElement("span", null, "ROW-SUMMARY")
				: React.createElement("div", null, "ROW-PAGE");
		}
		if (key === "plugins.bundle.config" && opts?.entryKey === "dsh-vision-router") {
			return ownerProps?.view === "summary" ? null : React.createElement("div", null, "BUNDLE-PAGE");
		}
		throw new Error(`unregistered slot key rendered: ${key} entryKey=${opts?.entryKey}`);
	};
	const configSurfaces = (() => {
		// 与产品代码一样：getSnapshot 必须返回稳定引用，否则 useSyncExternalStore 会无限重渲染
		const snapshot = { rows: ["dsh-vision-router#vision-router"], bundles: ["dsh-vision-router"] };
		return { getSnapshot: () => snapshot, subscribe: () => () => {} };
	})();
	await act(async () => {
		root5Instance.render(React.createElement(PluginManagerTab, { ...api, t, renderSlot: renderSlotStub, configSurfaces }));
	});
	await settle();
	const text5 = () => root5.textContent;
	const userHeader5 = Array.from(root5.querySelectorAll("header")).find((h) => h.textContent.startsWith("necessityUser"));
	if (!userHeader5) throw new Error("user section header missing");
	await act(async () => {
		userHeader5.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
	});
	// 1.3.2（mod 卡片）：摘要与配置入口聚合到卡片折叠菜单里 —— 先点该卡的「展开详情」再断言。
	const openCardMenu = async (container, cardKey) => {
		const toggle = container.querySelector(`[data-mod-card-toggle="${cardKey}"]`);
		if (!toggle) throw new Error(`mod card toggle missing: ${cardKey}`);
		if (toggle.getAttribute("aria-expanded") !== "true") {
			await act(async () => {
				toggle.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
			});
			await settle(10);
		}
	};
	await openCardMenu(root5, "dsh-vision-router");
	// 行内 summary（契约的 view:'summary'）+ 行内配置按钮（折叠菜单内的子条目行）
	if (!text5().includes("ROW-SUMMARY")) throw new Error("row summary (view:'summary') not rendered after opening the card menu: " + text5().slice(0, 300));
	const rowConfigBtn = Array.from(root5.querySelectorAll("button")).find((b) => b.textContent.includes("configEntry"));
	if (!rowConfigBtn) throw new Error("row config button missing on dsh-vision-router row");
	const bundleConfigBtn = Array.from(root5.querySelectorAll("button")).find((b) => b.textContent.includes("configBundleEntry"));
	if (!bundleConfigBtn) throw new Error("bundle config button missing on dsh-vision-router row");
	// 未注册的插件（community-mod / pkg-no-version）不应有配置按钮：只允许 vision-router 这一行出现 2 个
	const configBtnCount = Array.from(root5.querySelectorAll("button")).filter((b) => /configEntry|configBundleEntry/.test(b.textContent)).length;
	if (configBtnCount !== 2) throw new Error(`expected exactly 2 config buttons (row+bundle on one entry), got ${configBtnCount}`);
	// 1.3.2（mod 卡片）：配置按钮在折叠菜单的子条目行（li[data-entry-row]）里；外层卡片 li[data-mod-card] 也会包含文本，
	// 所以「按钮只属于匹配的那一行」用最内层 li 断言。
	const rowsWithConfig = Array.from(root5.querySelectorAll("li")).filter((li) => /configEntry|configBundleEntry/.test(li.textContent) && !Array.from(li.querySelectorAll("li")).some((inner) => /configEntry|configBundleEntry/.test(inner.textContent)));
	if (rowsWithConfig.length !== 1) throw new Error(`config buttons must be confined to the matched row, got ${rowsWithConfig.length} rows`);
	// 展开 page 视图：行配置按钮 -> ROW-PAGE；包配置按钮 -> BUNDLE-PAGE
	await act(async () => {
		rowConfigBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
	});
	await settle(30);
	if (!text5().includes("ROW-PAGE")) {
		throw new Error("row config page view not rendered: " + text5().slice(0, 400));
	}
	await act(async () => {
		bundleConfigBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
	});
	await settle(30);
	if (!text5().includes("BUNDLE-PAGE")) {
		throw new Error("bundle config page view not rendered: " + text5().slice(0, 400));
	}
	// 所有 renderSlot 调用都必须是「已声明 + 已注册」的那两个键
	const badCalls = renderCalls.filter((c) => !(
		(c.key === "plugins.row.config" && c.entryKey === "dsh-vision-router#vision-router") ||
		(c.key === "plugins.bundle.config" && c.entryKey === "dsh-vision-router")
	));
	if (badCalls.length > 0) throw new Error("unexpected renderSlot calls: " + JSON.stringify(badCalls));
	console.log("RESULT: PASS - third-party config outlets (row.config summary+page, bundle.config page, registered keys only)");

	// 降级：没有 renderSlot（设置页 tab 上下文）时不得出现任何配置按钮
	const root6 = document.createElement("div");
	document.body.appendChild(root6);
	const root6Instance = createRoot(root6);
	await act(async () => {
		root6Instance.render(React.createElement(PluginManagerTab, { ...api, t, configSurfaces }));
	});
	await settle();
	const header6 = Array.from(root6.querySelectorAll("header")).find((h) => h.textContent.startsWith("necessityOptional"));
	if (header6) {
		await act(async () => {
			header6.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
		});
		await settle();
	}
	if (root6.textContent.includes("configEntry") || root6.textContent.includes("configBundleEntry")) {
		throw new Error("config buttons must not render without renderSlot: " + root6.textContent.slice(0, 300));
	}
	console.log("RESULT: PASS - no dead config buttons without renderSlot (settings-tab degradation)");
} catch (error) {
	configCardsError = error;
	console.error("CONFIG-OUTLET ERROR:", error && error.stack ? error.stack : error);
	process.exitCode = 1;
}

// ---- 9b. configSurfacesFor 纯函数（键匹配规则，含未注册键与跨包误配）
try {
	const { configSurfacesFor } = exportsObj;
	if (typeof configSurfacesFor !== "function") throw new Error("configSurfacesFor not exported");
	const freeSearch = { packageName: "dsh-free-search", moduleName: "dsh-free-search", configId: "web-search-free" };
	const surfaces = { rows: ["dsh-free-search#web-search-free", "dsh-vision-router#vision-router"], bundles: ["dshmarket", "dsh-recall-plugin"] };
	const hit = configSurfacesFor(freeSearch, surfaces);
	if (hit.rows.length !== 1 || hit.rows[0].key !== "dsh-free-search#web-search-free" || hit.rows[0].rowId !== "web-search-free") {
		throw new Error("row key match wrong: " + JSON.stringify(hit));
	}
	if (hit.bundles.length !== 0) throw new Error("free-search must not match bundle keys: " + JSON.stringify(hit.bundles));
	const market = configSurfacesFor({ packageName: "dshmarket", moduleName: "dshmarket", configId: "dsh-market" }, surfaces);
	if (market.bundles.length !== 1 || market.bundles[0].key !== "dshmarket" || market.rows.length !== 0) {
		throw new Error("bundle key match wrong: " + JSON.stringify(market));
	}
	const recall = configSurfacesFor({ packageName: "dsh-recall-plugin", moduleName: "dsh-recall-plugin", configId: "recall" }, surfaces);
	if (recall.bundles.length !== 1 || recall.bundles[0].key !== "dsh-recall-plugin") throw new Error("recall bundle key wrong: " + JSON.stringify(recall));
	// 同一个包的多行 → 逐个列出（前缀匹配的语义：行属于包）
	const routers = configSurfacesFor({ packageName: "dsh-vision-router", moduleName: "dsh-vision-router", configId: "vision-router" }, surfaces);
	if (routers.rows.length !== 1 || routers.rows[0].rowId !== "vision-router") throw new Error("vision-router row key wrong: " + JSON.stringify(routers));
	// 未注册 / 无匹配 → 全空（不产生空白按钮）
	const none = configSurfacesFor({ packageName: "community-mod", moduleName: "community-mod", configId: "community-mod" }, surfaces);
	if (none.rows.length !== 0 || none.bundles.length !== 0) throw new Error("unmatched entry should have no outlets");
	if (configSurfacesFor(freeSearch, undefined).rows.length !== 0) throw new Error("undefined surfaces must degrade to empty");
	console.log("RESULT: PASS - configSurfacesFor key matching (row `pkg#rowId` / bundle `pkg`, no false hits)");
} catch (error) {
	configCardsError = error;
	console.error("CONFIG-SURFACES ERROR:", error && error.stack ? error.stack : error);
	process.exitCode = 1;
}

// ---- 10. 官方内置（可选）子页：C4（无 renderSlot 不得留死按钮）+ C5（卡片一行说明走 view:'summary'）----
const root7 = document.createElement("div");
document.body.appendChild(root7);
const root7Instance = createRoot(root7);
let officialError = null;
try {
	const { OfficialPluginsPanel } = exportsObj;
	if (typeof OfficialPluginsPanel !== "function") throw new Error("OfficialPluginsPanel not exported");
	const officialApi = {
		listBundles: async () => [
			{ name: "@deepseek-ai/dsh-experimental-voice-input-bundle", version: "0.1.7-rc.2", description: "voice", enabled: false, installed: true, optional: true },
			{ name: "dsh-free-search", version: "0.4.39", description: "search", enabled: true, installed: true, optional: false }
		],
		listVersionExemptions: async () => ({ exemptions: {} }),
		setBundleEnabled: async () => ({ ok: true })
	};
	const itemSnapshot = null; // 占位（真正的 itemsSource 见下）
	const itemsSource = (() => {
		const snapshot = [{ id: "shell", label: "终端" }, { id: "web-search", label: "网页搜索" }];
		return { getSnapshot: () => snapshot, subscribe: () => () => {} };
	})();
	const renderCalls = [];
	const renderSlotStub = (key, ownerProps, opts) => {
		renderCalls.push({ key, view: ownerProps?.view, only: opts?.only });
		if (key !== "plugins.item") throw new Error("unexpected key in OfficialPluginsPanel: " + key);
		if (ownerProps?.view === "summary") return React.createElement("span", null, `ITEM-SUMMARY-${opts?.only}`);
		return React.createElement("div", null, `ITEM-PAGE-${opts?.only}`);
	};
	await act(async () => {
		root7Instance.render(React.createElement(OfficialPluginsPanel, { officialApi, itemsSource, renderSlot: renderSlotStub, t }));
	});
	await settle(60);
	const text7 = () => root7.textContent;
	if (!text7().includes("ITEM-SUMMARY-shell") || !text7().includes("ITEM-SUMMARY-web-search")) {
		throw new Error("official item summary (view:'summary') not rendered: " + text7().slice(0, 400));
	}
	const openBtn = Array.from(root7.querySelectorAll("button")).find((b) => b.textContent.trim() === "officialOpen");
	if (!openBtn) throw new Error("official item open button missing with renderSlot available");
	await act(async () => {
		openBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
	});
	await settle(30);
	if (!text7().includes("ITEM-PAGE-shell")) throw new Error("official item page view not rendered: " + text7().slice(0, 400));
	// 可选组合包 + 官方插件都渲染
	if (!text7().includes("语音输入") || !text7().includes("终端")) throw new Error("official bundle/item cards missing");
	// C4：没有 renderSlot（设置页 tab 上下文）→ 不得出现「打开配置页」死按钮，改为提示
	const root8 = document.createElement("div");
	document.body.appendChild(root8);
	const root8Instance = createRoot(root8);
	await act(async () => {
		root8Instance.render(React.createElement(OfficialPluginsPanel, { officialApi, itemsSource, t }));
	});
	await settle(60);
	if (root8.textContent.includes("officialOpen")) throw new Error("dead open button rendered without renderSlot");
	if (!root8.textContent.includes("configMainPageHint")) throw new Error("settings-tab hint missing: " + root8.textContent.slice(0, 300));
	console.log("RESULT: PASS - official panel (item summary/page via renderSlot, no dead button without it)");
} catch (error) {
	officialError = error;
	console.error("OFFICIAL PANEL ERROR:", error && error.stack ? error.stack : error);
	process.exitCode = 1;
}

// ---- 10b. 官方内置页：宿主缓存优先（1.1.5：引擎 listBundles 每次 ~650ms，UI 改走宿主快 RPC）----
const rootOfficialHost = document.createElement("div");
document.body.appendChild(rootOfficialHost);
const rootOfficialHostInstance = createRoot(rootOfficialHost);
let officialHostError = null;
try {
	const { OfficialPluginsPanel } = exportsObj;
	let officialCalls = 0;
	const officialApi = {
		listBundles: async () => {
			officialCalls += 1;
			throw new Error("宿主缓存可用时不应调用官方 remote");
		},
		listVersionExemptions: async () => ({ exemptions: {} }),
		setBundleEnabled: async () => ({ ok: true })
	};
	const hostCalls = { read: 0, refresh: 0, setEnabled: [] };
	const bundle = { name: "@deepseek-ai/dsh-experimental-voice-input-bundle", version: "0.1.7-rc.2", description: "voice", enabled: false, installed: true, optional: true };
	const hostApi = {
		officialBundles: async () => {
			hostCalls.read += 1;
			return { ok: true, available: true, bundles: [bundle], exemptions: {}, cachedAt: "2026-12-03T12:00:00.000Z", ageMs: 12, stale: false, fromCache: true, degraded: false, reason: null, ms: 0.2, calls: 1, refreshing: false };
		},
		officialBundlesRefresh: async () => {
			hostCalls.refresh += 1;
			return { ok: true, available: true, bundles: [{ ...bundle, enabled: true }], exemptions: {}, cachedAt: "2026-12-03T12:01:00.000Z", ageMs: 0, stale: false, fromCache: false, degraded: false, reason: null, ms: 650, calls: 2, refreshing: false };
		},
		officialSetBundleEnabled: async (name, enabled) => {
			hostCalls.setEnabled.push([name, enabled]);
			return { ok: true, message: "ok" };
		}
	};
	// 注意：useSyncExternalStore 的 getSnapshot 必须返回稳定引用，否则每次渲染都会判"变了"→ 无限重渲染
	const EMPTY_ITEMS = [];
	const emptyItems = { getSnapshot: () => EMPTY_ITEMS, subscribe: () => () => {} };
	await act(async () => {
		rootOfficialHostInstance.render(React.createElement(OfficialPluginsPanel, { officialApi, hostApi, itemsSource: emptyItems, t }));
	});
	await settle(60);
	const text9 = () => rootOfficialHost.textContent;
	if (officialCalls !== 0) throw new Error(`宿主缓存可用时不应回落到官方 remote（实际调用 ${officialCalls} 次）`);
	if (!text9().includes("officialCacheHint")) throw new Error("缓存来源提示缺失（应显示 officialCacheHint）: " + text9().slice(0, 300));
	if (!text9().includes("语音输入")) throw new Error("宿主缓存的 bundle 未渲染: " + text9().slice(0, 300));
	// 手动刷新 → 走宿主强制刷新，且用返回的新数据重渲染
	const refreshBtn = Array.from(rootOfficialHost.querySelectorAll("button")).find((b) => b.textContent.trim() === "officialRefresh");
	if (!refreshBtn) throw new Error("刷新按钮缺失（有宿主缓存时必须给手动刷新出口）");
	await act(async () => {
		refreshBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
	});
	await settle(60);
	if (hostCalls.refresh !== 1) throw new Error(`点刷新应调用一次宿主强制刷新（实际 ${hostCalls.refresh}）`);
	if (officialCalls !== 0) throw new Error("刷新不应回落到官方 remote");
	// 启用/停用 → 走宿主写代理（写成功后宿主自己失效缓存）
	const enableBtn = Array.from(rootOfficialHost.querySelectorAll("button")).find((b) => b.textContent.trim() === "officialDisable");
	if (!enableBtn) throw new Error("刷新后应显示「停用」（新数据 enabled:true）");
	await act(async () => {
		enableBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
	});
	await settle(60);
	if (hostCalls.setEnabled.length !== 1 || hostCalls.setEnabled[0][1] !== false) {
		throw new Error("写操作应走宿主代理并传 enabled=false，实际 " + JSON.stringify(hostCalls.setEnabled));
	}
	console.log("RESULT: PASS - official panel uses host cache first, manual refresh + writes go through host proxy");
} catch (error) {
	officialHostError = error;
	console.error("OFFICIAL HOST-CACHE ERROR:", error && error.stack ? error.stack : error);
	process.exitCode = 1;
}

// ---- 10c. 官方内置页：宿主不可用 / RPC 抛错时回落到官方 remote（与 1.1.4 行为一致）----
const rootOfficialFallback = document.createElement("div");
document.body.appendChild(rootOfficialFallback);
const rootOfficialFallbackInstance = createRoot(rootOfficialFallback);
let officialFallbackError = null;
try {
	const { OfficialPluginsPanel } = exportsObj;
	let directCalls = 0;
	const officialApi = {
		listBundles: async () => {
			directCalls += 1;
			return [{ name: "dsh-free-search", version: "0.4.39", description: "search", enabled: true, installed: true, optional: true }];
		},
		listVersionExemptions: async () => ({ exemptions: {} }),
		setBundleEnabled: async () => ({ ok: true })
	};
	const failingHost = {
		officialBundles: async () => {
			throw new Error("rpc unavailable");
		}
	};
	// 注意：useSyncExternalStore 的 getSnapshot 必须返回稳定引用，否则每次渲染都会判"变了"→ 无限重渲染
	const EMPTY_ITEMS = [];
	const emptyItems = { getSnapshot: () => EMPTY_ITEMS, subscribe: () => () => {} };
	await act(async () => {
		rootOfficialFallbackInstance.render(React.createElement(OfficialPluginsPanel, { officialApi, hostApi: failingHost, itemsSource: emptyItems, t }));
	});
	await settle(60);
	if (directCalls !== 1) throw new Error(`宿主 RPC 抛错时必须回落到官方 remote（实际 ${directCalls} 次）`);
	if (!rootOfficialFallback.textContent.includes("免费搜索") && !rootOfficialFallback.textContent.includes("dsh-free-search")) {
		throw new Error("回落数据未渲染: " + rootOfficialFallback.textContent.slice(0, 300));
	}
	console.log("RESULT: PASS - official panel falls back to the engine remote when the host RPC fails");
} catch (error) {
	officialFallbackError = error;
	console.error("OFFICIAL FALLBACK ERROR:", error && error.stack ? error.stack : error);
	process.exitCode = 1;
}

// ---- 10d. 设置页入口卡片（1.1.5）：只给定位说明 + 跳转，不嵌套整个管理器 ----
let settingsEntryError = null;
try {
	const { SettingsEntryPanel } = exportsObj;
	if (typeof SettingsEntryPanel !== "function") throw new Error("SettingsEntryPanel not exported");
	let jumps = 0;
	const host = document.createElement("div");
	document.body.appendChild(host);
	const instance = createRoot(host);
	await act(async () => {
		instance.render(React.createElement(SettingsEntryPanel, { t, openSidebar: () => { jumps += 1; } }));
	});
	await settle(20);
	const text = host.textContent;
	if (!text.includes("settingsEntryTitle")) throw new Error("设置入口卡片缺标题：" + text.slice(0, 200));
	if (!text.includes("settingsEntryBody")) throw new Error("设置入口卡片缺说明");
	const openBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent.includes("settingsEntryOpen"));
	if (!openBtn) throw new Error("设置入口卡片缺「在侧边栏打开」按钮");
	await act(async () => {
		openBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
	});
	await settle(20);
	if (jumps !== 1) throw new Error(`点按钮应调用一次 openSidebar（实际 ${jumps}）`);
	// 没有 layout 时按钮必须禁用而不是静默无效
	const host2 = document.createElement("div");
	document.body.appendChild(host2);
	const instance2 = createRoot(host2);
	await act(async () => {
		instance2.render(React.createElement(SettingsEntryPanel, { t, openSidebar: null }));
	});
	await settle(20);
	const disabledBtn = Array.from(host2.querySelectorAll("button")).find((b) => b.textContent.includes("settingsEntryOpen"));
	if (!disabledBtn || disabledBtn.disabled !== true) throw new Error("拿不到 layout 时按钮应禁用");
	// 关键回归：设置页那条注册不得再把整个管理器页面塞进去（静态断言，防止回退）
	const src = readFileSync(new URL("../src/client.jsx", import.meta.url), "utf8");
	const settingsBlock = src.slice(src.lastIndexOf('"settings.section"'), src.indexOf('"sidebar.panellist"'));
	if (/PluginManagerProPage/.test(settingsBlock)) throw new Error("settings.section 入口又渲染了 PluginManagerProPage（会变成超 mini 嵌套）");
	console.log("RESULT: PASS - settings entry card（跳转/禁用两态；不嵌套整个管理器）");
} catch (error) {
	settingsEntryError = error;
	console.error("SETTINGS ENTRY ERROR:", error && error.stack ? error.stack : error);
	process.exitCode = 1;
}

// ---- 11. 行内卸载按钮：用户安装行有「卸载」，架构自带行没有 ----
// 1.3.2（mod 卡片）：卸载按钮从行内挪进折叠菜单 —— root5 的 user 分区已展开且 dsh-vision-router 的卡片菜单已展开（见 ---- 9.）。
// 现在逐张点开用户插件的卡片菜单，数「卸载」按钮：用户条目（e3/e4/e5/e6）各 1 个，builtin 行没有。
{
	const openCardMenu11 = async (container, cardKey) => {
		const toggle = container.querySelector(`[data-mod-card-toggle="${cardKey}"]`);
		if (!toggle) throw new Error(`mod card toggle missing: ${cardKey}`);
		if (toggle.getAttribute("aria-expanded") !== "true") {
			await act(async () => { toggle.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
			await settle(10);
		}
	};
	var userCardKeys11 = Array.from(root5.querySelectorAll("[data-mod-card]"))
		.filter((li) => li.getAttribute("data-mod-card-section") === "user")
		.map((li) => li.getAttribute("data-mod-card"));
	// 手风琴：逐张打开用户卡片的折叠菜单 → 每张卡菜单里都有「卸载」按钮；任一时刻整页只展开一张卡（卸载按钮也只有 1 个）。
	const openMenus11 = () => root5.querySelectorAll("[data-mod-card-menu]").length;
	for (const key of userCardKeys11) {
		await openCardMenu11(root5, key);
		if (openMenus11() !== 1) throw new Error(`accordion: opening card ${key} should leave exactly 1 open menu, got ${openMenus11()}`);
		const btn = root5.querySelector(`[data-mod-card-uninstall="${key}"]`);
		if (!btn || !btn.textContent.includes("rescueUninstall")) throw new Error(`mod card ${key}: uninstall button missing in collapsed menu`);
		if (root5.querySelectorAll("[data-mod-card-uninstall]").length !== 1) throw new Error("only the open card's menu may show an uninstall button");
	}
	const agentCard = Array.from(root5.querySelectorAll("[data-mod-card]")).find((li) => li.textContent.includes("agent"));
	if (agentCard !== undefined && agentCard.querySelector("[data-mod-card-uninstall]") !== null) {
		throw new Error("builtin card should not have uninstall button");
	}
	// 开关回折当前这张后：菜单收起、卸载按钮随之消失
	const lastKey11 = userCardKeys11[userCardKeys11.length - 1];
	await act(async () => { root5.querySelector(`[data-mod-card-toggle="${lastKey11}"]`).dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	if (openMenus11() !== 0) throw new Error("toggle on the same card must collapse its menu");
	// 重新展开一张用户卡，恢复给后续 ---- 12 的调用方使用的状态
	await openCardMenu11(root5, "community-mod");
}
console.log("RESULT: PASS - row uninstall buttons (moved into the card's collapsible menu; user entries only; accordion)");

// ---- 12. 卸载影响预览：P1-4 三类体检 + 结论行 + L9 自启清理报告 ----
//      验收点：预览顶部有结论行（safe/caution/risky + 一句理由）；三类检查按 severity 分级渲染；
//              isSelf 时提示「卸载前会清理开机自启」；卸载报告渲染 L9 清理结果（含失败/跳过）。
const root9 = document.createElement("div");
document.body.appendChild(root9);
const root9Instance = createRoot(root9);
let impactError = null;
const expandUserSection = async (container) => {
	const header = Array.from(container.querySelectorAll("header")).find((h) => h.textContent.startsWith("necessityUser"));
	if (header !== undefined) {
		await act(async () => {
			header.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
		});
	}
};
const openUninstallFlow = async (container, rowText) => {
	// 1.3.2（mod 卡片）：「卸载」按钮在卡片折叠菜单里 —— 先找到该包名/名称对应的卡片并展开其菜单，再点卸载。
	const card = Array.from(container.querySelectorAll("[data-mod-card]")).find((li) => li.textContent.includes(rowText));
	if (card === undefined) throw new Error(`uninstall card not found: ${rowText}`);
	const cardKey = card.getAttribute("data-mod-card");
	const toggle = card.querySelector("[data-mod-card-toggle]");
	if (toggle.getAttribute("aria-expanded") !== "true") {
		await act(async () => {
			toggle.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
		});
		await settle(10);
	}
	const button = card.querySelector("[data-mod-card-uninstall]") ?? Array.from(card.querySelectorAll("button")).find((b) => b.textContent.includes("rescueUninstall"));
	if (button === undefined || button === null) throw new Error(`uninstall button not found in card menu: ${rowText} (card=${cardKey})`);
	await act(async () => {
		button.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
	});
	await settle(30);
};
try {
	const makePreview = (overrides) => ({
		packages: [{
			packageName: "community-mod", spec: "^1.0.0", inBundles: true, patchRows: 1,
			affectedEntries: [{ configId: "community-mod", moduleName: "community-mod", enabled: true }],
			dependents: [{ packageName: "dep-mod", type: "dependencies", spec: "^1.0.0" }],
			isSelf: false,
			checks: [
				{ id: "dependency-break", severity: "high", title: "dep-mod 依赖 community-mod", detail: "dep-mod 在 dependencies 里声明了 community-mod@^1.0.0。" },
				{ id: "patch-residue", severity: "warning", title: "patch 残留：insert: id=demo-row", detail: "cordis.patch.yml 里仍有与 community-mod 关联的条目。" },
				{ id: "duplicate-port", severity: "info", title: "重复端口：3081", detail: "卸载后仍有 other-mod 声明同一端口 3081。" }
			],
			verdict: "risky",
			verdictReason: "体检发现 1 项高风险、1 项提示、1 项信息：dep-mod 依赖 community-mod。",
			canUninstall: true,
			...overrides
		}]
	});
	// —— 12a. 三类体检 + 高风险结论行 ——
	let previewFor = makePreview({});
	let reportFor = null;
	const impactApi = {
		...api,
		uninstallPreview: async (names) => {
			if (names[0] !== previewFor.packages[0].packageName) throw new Error(`uninstallPreview called with ${JSON.stringify(names)}`);
			return previewFor;
		},
		uninstallPackages: async (names, options) => ({
			items: [{
				packageName: names[0], status: "removed", message: "已卸载，重启 profile 后生效。",
				affectedEntries: names, removedPatchRows: 1, dependentPackages: [], verifyOk: true, residuals: [], backupPath: "/tmp/backup.json",
				isSelf: false, autostartCleanup: null,
				...(reportFor ?? {})
			}],
			snapshot: makeSnapshot()
		}),
		// 1.3.2：卸载预演（通过才允许确认）—— 与真实 host 同形：启动返回 running，状态轮询返回 pass。
		modUninstallRehearse: async (packageName, options) => ({ state: "running", packageName, phase: "prepare", steps: [], warnings: [] }),
		modUninstallRehearseStatus: async (packageName) => ({ state: "pass", packageName, phase: "cleanup", ms: 1200, steps: [
			{ phase: "prepare", ok: true, ms: 100 }, { phase: "install", ok: true, ms: 300 }, { phase: "uninstall", ok: true, ms: 400 },
			{ phase: "stop", ok: true, ms: 100 }, { phase: "cleanup", ok: true, ms: 100 }
		], reason: null, logTail: "", warnings: [] })
	};
	await act(async () => {
		root9Instance.render(React.createElement(PluginManagerTab, { ...impactApi, t }));
	});
	await expandUserSection(root9);
	await openUninstallFlow(root9, "community-mod");
	const verdictEl = root9.querySelector("[data-check-verdict]");
	if (verdictEl === null) throw new Error("verdict line not rendered: " + root9.textContent.slice(0, 300));
	if (verdictEl.getAttribute("data-check-verdict") !== "risky") throw new Error(`verdict attr wrong: ${verdictEl.getAttribute("data-check-verdict")}`);
	if (!verdictEl.textContent.includes("uninstallVerdictRisky")) throw new Error("verdict label (risky) not rendered: " + verdictEl.textContent);
	const reasonEl = root9.querySelector("[data-check-reason]");
	if (reasonEl === null || !reasonEl.textContent.includes("1 项高风险")) throw new Error("verdict reason not rendered: " + (reasonEl?.textContent ?? "null"));
	const checkRows = Array.from(root9.querySelectorAll("[data-check-id]"));
	if (checkRows.length !== 3) throw new Error(`expected 3 check rows, got ${checkRows.length}`);
	const bySeverity = Object.fromEntries(checkRows.map((row) => [row.getAttribute("data-check-id"), row.getAttribute("data-check-severity")]));
	if (bySeverity["dependency-break"] !== "high") throw new Error(`dependency-break severity wrong: ${JSON.stringify(bySeverity)}`);
	if (bySeverity["patch-residue"] !== "warning") throw new Error(`patch-residue severity wrong: ${JSON.stringify(bySeverity)}`);
	if (bySeverity["duplicate-port"] !== "info") throw new Error(`duplicate-port severity wrong: ${JSON.stringify(bySeverity)}`);
	if (!checkRows.some((row) => row.textContent.includes("uninstallCheckHigh"))) throw new Error("high-risk badge label not rendered");
	if (!checkRows.some((row) => row.textContent.includes("uninstallCheckInfo"))) throw new Error("info badge label not rendered");
	if (root9.querySelector("[data-self-hint]") !== null) throw new Error("self hint must not render for a normal package");
	console.log("RESULT: PASS - uninstall impact preview (verdict line + 3 graded checks)");

	// —— 12b. 卸载报告：L9 自启清理（cleaned）+ 自我卸载提示 ——
	// 1.3.2：确认卸载前必须先「预演卸载」并通过；未预演时按钮禁用。
	{
		const confirm0 = root9.querySelector("[data-uninstall-confirm]");
		if (confirm0 === null) throw new Error("confirm button not found");
		if (!confirm0.disabled) throw new Error("confirm uninstall must be disabled before a rehearsal passes");
		const start9 = root9.querySelector("[data-mod-rehearse-start]");
		if (start9 === null) throw new Error("rehearse start button missing");
		await act(async () => { start9.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
		await settle(1800);
		const gate9 = root9.querySelector("[data-uninstall-flow='1']");
		if (gate9.getAttribute("data-mod-rehearse-gate") !== "pass") throw new Error("rehearsal should pass and open the gate");
		if (root9.querySelector("[data-uninstall-confirm]").disabled) throw new Error("confirm uninstall should be enabled after rehearsal passes");
	}
	await act(async () => {
		const confirm = findButton(root9, "uninstallConfirm");
		if (confirm === null) throw new Error("confirm button not found");
		confirm.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
	});
	await settle(40);
	const autostartRow = root9.querySelector("[data-autostart-cleanup]");
	if (autostartRow !== null) throw new Error("autostart cleanup row must not render for a normal package uninstall");
	if (root9.querySelector("[data-self-uninstalled]") !== null) throw new Error("self-uninstall hint must not render for a normal package");
	console.log("RESULT: PASS - normal uninstall report has no autostart cleanup row");

	// —— 12c. 管理器自身：isSelf 提示 + 自启清理结果 + 自我卸载说明 ——
	previewFor = makePreview({
		packageName: "dsh-drydock",
		isSelf: true,
		dependents: [],
		checks: [{ id: "self-uninstall", severity: "warning", title: "将被卸载的是管理器自身", detail: "卸载前会先调用包内 bin/open-boot.mjs --uninstall 清理开机自启。" }],
		verdict: "caution",
		verdictReason: "体检发现 1 项提示：将被卸载的是管理器自身。"
	});
	reportFor = {
		isSelf: true,
		autostartCleanup: { status: "cleaned", exitCode: 0, message: "开机自启已清理（exit 0）", command: "node bin/open-boot.mjs --uninstall --profile /p" }
	};
	const root10 = document.createElement("div");
	document.body.appendChild(root10);
	const root10Instance = createRoot(root10);
	// 管理器自身的行：origin=user（profile 依赖）+ protected（3080 界面内不可自禁，统一口径），但可以卸载（L9）
	const selfEntries = [...entries, {
		entryId: "e7", configId: "drydock", moduleName: "dsh-drydock", packageName: "dsh-drydock",
		description: "引擎船坞（插件管理器）", necessity: "optional", enabled: true, phase: "active", error: null,
		protected: true, protectionReason: "管理器不能在自身管理界面（3080）中停用自己；如需禁用或卸载，请前往启动器兜底页（3081 /plugins）或使用 dsh 命令行——兜底页独立于引擎存活，禁用后仍可恢复。", archived: false, origin: "user",
		installedVersion: "0.9.1", latestVersion: null, updateSource: null, needsUpdate: null, managed: false
	}];
	const selfApi = { ...impactApi, list: async () => makeSnapshot(selfEntries) };
	await act(async () => {
		root10Instance.render(React.createElement(PluginManagerTab, { ...selfApi, t }));
	});
	await expandUserSection(root10);
	await openUninstallFlow(root10, "dsh-drydock");
	const selfVerdict = root10.querySelector("[data-check-verdict]");
	if (selfVerdict === null || selfVerdict.getAttribute("data-check-verdict") !== "caution") throw new Error(`self verdict wrong: ${selfVerdict?.getAttribute("data-check-verdict")}`);
	const selfHint = root10.querySelector("[data-self-hint]");
	if (selfHint === null || !selfHint.textContent.includes("uninstallSelfHint")) throw new Error("self uninstall hint missing: " + root10.textContent.slice(0, 400));
	await act(async () => {
		const start10 = root10.querySelector("[data-mod-rehearse-start]");
		if (start10 === null) throw new Error("rehearse start button missing (self)");
		start10.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
	});
	await settle(1800);
	await act(async () => {
		const confirm = findButton(root10, "uninstallConfirm");
		if (confirm === null) throw new Error("confirm button not found (self)");
		if (confirm.disabled) throw new Error("confirm (self) should be enabled after rehearsal passes");
		confirm.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
	});
	await settle(40);
	const cleanupRow10 = root10.querySelector("[data-autostart-cleanup]");
	if (cleanupRow10 === null) throw new Error("autostart cleanup row missing for self uninstall");
	if (cleanupRow10.getAttribute("data-autostart-cleanup") !== "cleaned") throw new Error(`autostart cleanup status wrong: ${cleanupRow10.getAttribute("data-autostart-cleanup")}`);
	if (!cleanupRow10.textContent.includes("uninstallAutostartCleaned") || !cleanupRow10.textContent.includes("uninstallAutostartTitle")) {
		throw new Error("autostart cleanup labels missing: " + cleanupRow10.textContent);
	}
	if (root10.querySelector("[data-self-uninstalled]") === null) throw new Error("self-uninstalled notice missing");
	console.log("RESULT: PASS - self uninstall (hint + L9 autostart cleanup report)");

	// —— 12d. 安全结论 + 无检查项 + 旧宿主（无 checks/verdict 字段）降级 ——
	previewFor = makePreview({ packageName: "pkg-no-version", dependents: [], checks: [], verdict: "safe", verdictReason: "没有依赖断裂、补丁残留或 service/端口冲突。" });
	const root11 = document.createElement("div");
	document.body.appendChild(root11);
	const root11Instance = createRoot(root11);
	await act(async () => {
		root11Instance.render(React.createElement(PluginManagerTab, { ...impactApi, t }));
	});
	await expandUserSection(root11);
	await openUninstallFlow(root11, "pkg-no-version");
	const safeVerdict = root11.querySelector("[data-check-verdict]");
	if (safeVerdict === null || safeVerdict.getAttribute("data-check-verdict") !== "safe") throw new Error(`safe verdict wrong: ${safeVerdict?.getAttribute("data-check-verdict")}`);
	if (root11.querySelector("[data-check-empty]") === null) throw new Error("empty-check placeholder missing");
	if (!safeVerdict.textContent.includes("uninstallVerdictSafe")) throw new Error("safe verdict label missing");
	// 旧宿主：预览里没有 checks/verdict/isSelf（新客户端 + 旧宿主混跑）时不得崩
	previewFor = makePreview({ packageName: "broken-mod", dependents: [] });
	delete previewFor.packages[0].checks;
	delete previewFor.packages[0].verdict;
	delete previewFor.packages[0].verdictReason;
	delete previewFor.packages[0].isSelf;
	const root12 = document.createElement("div");
	document.body.appendChild(root12);
	const root12Instance = createRoot(root12);
	await act(async () => {
		root12Instance.render(React.createElement(PluginManagerTab, { ...impactApi, t }));
	});
	await expandUserSection(root12);
	// broken-mod 现按 origin=user 归入 user 分区，expandUserSection 已展开，无需再点其它分区头
	await openUninstallFlow(root12, "broken-mod");
	const legacyVerdict = root12.querySelector("[data-check-verdict]");
	if (legacyVerdict === null || legacyVerdict.getAttribute("data-check-verdict") !== "safe") throw new Error("legacy host preview should degrade to safe verdict");
	if (root12.querySelector("[data-check-empty]") === null) throw new Error("legacy host preview should show empty-check placeholder");
	console.log("RESULT: PASS - safe verdict / empty checks / legacy-host degradation");
} catch (error) {
	impactError = error;
	console.error("UNINSTALL IMPACT ERROR:", error && error.stack ? error.stack : error);
	process.exitCode = 1;
}

// ---- 13. 分区归属按 origin 判定（v5 分区重构）：核心组件（包名白名单）/ 引擎内置组件（origin=builtin）/ 用户插件（origin=user）+ 行内「推荐」小标签 ----
let originSectionError = null;
try {
	const originEntries = [
		{ entryId: "o1", configId: "web-runtime", moduleName: "@deepseek-ai/dsh-web-app", packageName: "@deepseek-ai/dsh-web-app", description: "引擎核心", necessity: "core", enabled: true, phase: "active", error: null, protected: true, protectionReason: "引擎必需", archived: false, origin: "builtin", installedVersion: "1.0.0", latestVersion: null, updateSource: null, needsUpdate: null, managed: false },
		{ entryId: "o2", configId: "agent-team", moduleName: "@deepseek-ai/dsh-agent-team", packageName: "@deepseek-ai/dsh-agent-team", description: "引擎内置 bundle", necessity: "core", enabled: true, phase: "active", error: null, protected: false, protectionReason: null, archived: false, origin: "builtin", installedVersion: "1.0.0", latestVersion: null, updateSource: null, needsUpdate: null, managed: false },
		{ entryId: "o3", configId: "browser-control", moduleName: "@caob23/dsh-browser-control", packageName: "@caob23/dsh-browser-control", description: "浏览器控制", necessity: "optional", enabled: true, phase: "active", error: null, protected: false, protectionReason: null, archived: false, origin: "builtin", installedVersion: "1.0.0", latestVersion: null, updateSource: null, needsUpdate: null, managed: false },
		{ entryId: "o4", configId: "user-mod", moduleName: "user-mod", packageName: "user-mod", description: "用户安装", necessity: "optional", enabled: false, phase: null, error: null, protected: false, protectionReason: null, archived: false, origin: "user", installedVersion: "1.0.0", latestVersion: null, updateSource: null, needsUpdate: null, managed: true }
	];
	const root13 = document.createElement("div");
	document.body.appendChild(root13);
	const root13Instance = createRoot(root13);
	const originApi = { ...api, list: async () => makeSnapshot(originEntries) };
	await act(async () => {
		root13Instance.render(React.createElement(PluginManagerTab, { ...originApi, t }));
	});
	const headerOf = (key) => Array.from(root13.querySelectorAll("header")).find((h) => h.textContent.startsWith(key));
	const coreHeader = headerOf("necessityCore");
	const builtinHeader = headerOf("necessityBuiltin");
	const userHeader = headerOf("necessityUser");
	if (!coreHeader || !builtinHeader || !userHeader) throw new Error("expected 3 section headers (core/builtin/user), got: " + root13.textContent.slice(0, 200));
	// 核心区：默认展开，只含 dsh-web-app；necessity="core" 的 agent-team 必须被降级进 builtin（引擎 necessity 不驱动分区）
	const coreText = coreHeader.parentElement.textContent;
	if (!coreText.includes("web-runtime")) throw new Error("core section must contain dsh-web-app entry");
	if (coreText.includes("agent-team")) throw new Error("engine necessity=core must NOT drive sectioning (agent-team leaked into core)");
	if (!coreText.includes("1/1")) throw new Error("core section count wrong: " + coreText.slice(0, 120));
	// 内置区：origin=builtin 非 core 全部归入（含 necessity=recommended/core 信号均无效）
	await act(async () => { builtinHeader.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	const builtinText = builtinHeader.parentElement.textContent;
	if (!builtinText.includes("agent-team") || !builtinText.includes("browser-control")) throw new Error("builtin section must contain arch entries by origin");
	if (!builtinText.includes("2/2")) throw new Error("builtin section count wrong: " + builtinText.slice(0, 200));
	if (!builtinText.includes("badgeBuiltin")) throw new Error("builtin rows must carry badgeBuiltin");
	// 推荐 tag：browser-control 在推荐加装清单 → 行内 recommendedTag；agent-team 不应带
	const bcRow = Array.from(root13.querySelectorAll("li")).find((li) => li.textContent.includes("browser-control"));
	const atRow = Array.from(root13.querySelectorAll("li")).find((li) => li.textContent.includes("agent-team"));
	if (!bcRow || !bcRow.textContent.includes("recommendedTag")) throw new Error("browser-control row must carry inline recommendedTag");
	if (atRow.textContent.includes("recommendedTag")) throw new Error("arch bundle must not carry recommendedTag");
	// 用户区：origin=user
	await act(async () => { userHeader.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	const userText = userHeader.parentElement.textContent;
	if (!userText.includes("user-mod") || !userText.includes("badgeUser")) throw new Error("user section must contain origin=user entries with badgeUser");
	console.log("RESULT: PASS - origin-based sectioning (core whitelist / builtin / user) + inline recommended tag");
} catch (error) {
	originSectionError = error;
	console.error("ORIGIN-SECTION ERROR:", error && error.stack ? error.stack : error);
	process.exitCode = 1;
}

// ---- 14. 弱网（C-04/C-09）：目录整体失败（source=error）时必须给「网络不可达，可重试」文案 + 重试按钮，
//          而不是把真实原因（断网/代理）藏起来显示成「操作超时」。
const root14 = document.createElement("div");
document.body.appendChild(root14);
const root14Instance = createRoot(root14);
let marketError3 = null;
try {
	const root14b = document.createElement("div");
	document.body.appendChild(root14b);
	const root14bInstance = createRoot(root14b);
	// C-09：降级/失败原因要如实说清（宿主 marketSearch 用 notice 带回），并给重试
	await act(async () => {
		root14bInstance.render(React.createElement(MarketPanel, {
			marketSearch: async () => ({ query: "wallpaper", source: "github-fallback", items: [], hasMore: false, notice: "npm 搜索不可用（timeout）；已改用 GitHub 搜索兜底。" }),
			marketInstall: async () => ({ status: "failed", packageName: null, url: null, method: null, message: "n/a" }),
			busy: false, t, entries: [], initialQuery: "wallpaper"
		}));
	});
	await settle(60);
	const text14 = root14b.textContent;
	if (!text14.includes("npm 搜索不可用")) {
		throw new Error("market fallback notice missing (C-09): " + text14.slice(0, 300));
	}
	if (!text14.includes("marketEmpty")) throw new Error("market empty hint missing after a zero-result search");
	if (root14b.querySelector('button[title="marketSearchRun"]') === null) throw new Error("market search button missing");
	await act(async () => { root14bInstance.unmount(); });
	console.log("RESULT: PASS - market fallback notice + empty hint rendered (C-04/C-09)");
} catch (error) {
	marketError3 = error;
	console.error("MARKET NETWORK-ERROR PATH ERROR:", error && error.stack ? error.stack : error);
	process.exitCode = 1;
}

// ---- 1.1.0：管理器自身更新卡片（有 pending → 「现在 / 稍后」；桌面形态 → 只提示；点了要调决策）
let selfUpdateError = null;
try {
	const decisions = [];
	const pendingSelf = {
		ok: true,
		message: "",
		currentVersion: "1.1.0-desktop.1",
		channel: "desktop",
		form: "web",
		canApply: true,
		prompt: "",
		pending: {
			targetVersion: "1.1.0-desktop.2",
			currentVersion: "1.1.0-desktop.1",
			channel: "desktop",
			phase: "pending",
			decision: null,
			stagedFile: "C:/tmp/dsh-drydock-1.1.0-desktop.2.tgz",
			source: "registry",
			fetchedAt: null
		}
	};
	const root15 = document.createElement("div");
	document.body.appendChild(root15);
	const root15Instance = createRoot(root15);
	await act(async () => {
		root15Instance.render(React.createElement(PluginManagerTab, {
			...api,
			t,
			selfUpdateStatus: async () => pendingSelf,
			selfUpdatePrepare: async () => pendingSelf,
			selfUpdateDecide: async (decision) => {
				decisions.push(decision);
				return { ...pendingSelf, message: `decided:${decision}` };
			}
		}));
	});
	await settle(20);
	const banner = root15.querySelector("[data-self-update-banner]");
	if (banner === null) throw new Error("self-update banner missing（有 pending 时必须出现）");
	if (!banner.textContent.includes("1.1.0-desktop.1") || !banner.textContent.includes("1.1.0-desktop.2")) {
		throw new Error(`banner 没写版本对比：${banner.textContent.slice(0, 200)}`);
	}
	const runDialogBtn = Array.from(banner.querySelectorAll("button")).find((b) => b.textContent.includes("selfUpdateRunDialog"));
	const laterBtn = Array.from(banner.querySelectorAll("button")).find((b) => b.textContent.includes("selfUpdateLater"));
	if (!runDialogBtn || !laterBtn) throw new Error(`「预演并更新 / 稍后」按钮缺失：${banner.textContent.slice(0, 200)}`);
	await act(async () => {
		laterBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
	});
	await settle(20);
	if (decisions.length !== 1 || decisions[0] !== "later") throw new Error(`点「稍后」没调到 selfUpdateDecide("later")：${JSON.stringify(decisions)}`);
	if (!root15.textContent.includes("decided:later")) throw new Error("决策后的反馈没渲染");
	console.log("RESULT: PASS - self-update banner（预演并更新 / 稍后 → 调 selfUpdateDecide）");

	// 桌面形态：canApply=false → 只给提示，不给「现在」按钮
	const root16 = document.createElement("div");
	document.body.appendChild(root16);
	const root16Instance = createRoot(root16);
	await act(async () => {
		root16Instance.render(React.createElement(PluginManagerTab, {
			...api,
			t,
			selfUpdateStatus: async () => ({ ...pendingSelf, form: "desktop", canApply: false }),
			selfUpdatePrepare: async () => pendingSelf,
			selfUpdateDecide: async () => pendingSelf
		}));
	});
	await settle(20);
	const banner16 = root16.querySelector("[data-self-update-banner]");
	if (banner16 === null) throw new Error("桌面形态也应显示更新卡片（只是不给安装按钮）");
	if (banner16.textContent.includes("selfUpdateNow")) throw new Error("桌面形态不应出现「现在升级」按钮");
	if (!banner16.textContent.includes("selfUpdateDesktopOnly")) throw new Error("桌面形态缺提示文案");
	console.log("RESULT: PASS - self-update banner（桌面形态只提示、不自动装）");

	// 1.2.0（B2）：预演阶段 + 回执。bundle 需先 `node build.mjs`（lib/client.js 是构建产物）。
	const shadowingSelf = {
		...pendingSelf,
		pending: { ...pendingSelf.pending, phase: "shadowing" }
	};
	const root17 = document.createElement("div");
	document.body.appendChild(root17);
	const root17Instance = createRoot(root17);
	await act(async () => {
		root17Instance.render(React.createElement(PluginManagerTab, { ...api, t, selfUpdateStatus: async () => shadowingSelf }));
	});
	await settle(20);
	const banner17 = root17.querySelector("[data-self-update-banner]");
	if (banner17 === null) throw new Error("shadowing 态 banner 缺失");
	const shadowing17 = banner17.querySelector("[data-self-update-shadowing]");
	if (shadowing17 === null) throw new Error("B2：phase=shadowing 时必须显示「预演中」标记（data-self-update-shadowing）——若本次未构建 lib/client.js，请先 node build.mjs");
	if (!shadowing17.textContent.includes("selfUpdateShadowing")) throw new Error(`预演标记文案缺失：${shadowing17.textContent}`);

	// 回执：版本 / 停机 / 回滚点；旧宿主没有 receipt 字段 → 不渲染（向后兼容）
	const receiptData = {
		...pendingSelf,
		pending: null,
		receipt: {
			schema: "drydock-update-receipt/1",
			id: "20261206T010000Z-1",
			from: "1.1.4",
			to: "1.2.0",
			channel: "latest",
			form: "web",
			startedAt: "2026-12-06T01:00:00.000Z",
			finishedAt: "2026-12-06T01:00:13.000Z",
			downtimeMs: 12400,
			activeTurn: { state: "idle", reason: null },
			bypass: null,
			shadow: { ok: true, ms: 41300, port: 33093, cleanup: "removed" },
			steps: [],
			rollback: { applied: false, to: null, ok: null },
			evidence: null,
			exitCode: 0
		}
	};
	const root18 = document.createElement("div");
	document.body.appendChild(root18);
	const root18Instance = createRoot(root18);
	await act(async () => {
		root18Instance.render(React.createElement(PluginManagerTab, { ...api, t, selfUpdateStatus: async () => receiptData }));
	});
	await settle(20);
	const receiptEl = root18.querySelector("[data-self-update-receipt]");
	if (receiptEl === null) throw new Error("B2：有回执时必须渲染 data-self-update-receipt（若本次未构建 lib/client.js，请先 node build.mjs）");
	// 数值走 data-* 属性（测试里的 t 是恒等 `t(k) => k`，翻译文案里的 {from}/{to} 不会被替换）
	if (receiptEl.getAttribute("data-from") !== "1.1.4") throw new Error(`回执 data-from 不对：${receiptEl.getAttribute("data-from")}`);
	if (receiptEl.getAttribute("data-to") !== "1.2.0") throw new Error(`回执 data-to 不对：${receiptEl.getAttribute("data-to")}`);
	if (receiptEl.getAttribute("data-downtime-ms") !== "12400") throw new Error(`回执 data-downtime-ms 不对：${receiptEl.getAttribute("data-downtime-ms")}`);
	const receiptText = receiptEl.textContent;
	if (!receiptText.includes("selfUpdateReceiptLine")) throw new Error(`回执没写版本对比：${receiptText}`);
	if (!receiptText.includes("selfUpdateReceiptDowntime")) throw new Error(`回执没写停机时长字段：${receiptText}`);
	if (!receiptText.includes("selfUpdateReceiptRollbackPoint")) throw new Error(`回执没写回滚点：${receiptText}`);
	if (!receiptText.includes("selfUpdateReceiptShadowPassed")) throw new Error(`回执没写预演结果：${receiptText}`);
	const root18b = document.createElement("div");
	document.body.appendChild(root18b);
	const root18bInstance = createRoot(root18b);
	await act(async () => {
		root18bInstance.render(React.createElement(PluginManagerTab, { ...api, t, selfUpdateStatus: async () => pendingSelf }));
	});
	await settle(20);
	if (root18b.querySelector("[data-self-update-receipt]") !== null) throw new Error("没有 receipt 字段时不应渲染回执行（旧宿主兼容）");
	console.log("RESULT: PASS - self-update banner（shadowing 阶段 + 回执展示 + 旧宿主无回执不渲染）");
} catch (error) {
	selfUpdateError = error;
	console.error("SELF-UPDATE BANNER ERROR:", error && error.stack ? error.stack : error);
	process.exitCode = 1;
}

// ---- 1.1.5：自更新弹窗（预演通过才给「安装并重启」，失败只给原因/日志）----
let selfUpdateDialogError = null;
try {
	const { SelfUpdateDialog } = exportsObj;
	if (typeof SelfUpdateDialog !== "function") throw new Error("SelfUpdateDialog not exported");
	const dialogData = {
		ok: true,
		message: "",
		currentVersion: "1.1.4",
		channel: "latest",
		form: "web",
		canApply: true,
		prompt: "",
		pending: { targetVersion: "1.1.5", currentVersion: "1.1.4", channel: "latest", phase: "pending", decision: null, stagedFile: null, source: "registry", fetchedAt: null }
	};
	const passed = {
		state: "pass",
		ok: true,
		phase: "done",
		ms: 20200,
		port: 33090,
		profile: "shadow-20261203",
		spec: "dsh-drydock@1.1.5",
		reason: null,
		logTail: "dsh web: http://127.0.0.1:33090/?token=***",
		startedAt: "2026-12-03T13:58:00.000Z",
		finishedAt: "2026-12-03T13:58:20.200Z",
		steps: [
			{ phase: "prepare", ok: true, ms: 20, detail: "" },
			{ phase: "install", ok: true, ms: 1600, detail: "" },
			{ phase: "start", ok: true, ms: 14900, detail: "" },
			{ phase: "ready", ok: true, ms: 0, detail: "" },
			{ phase: "stop", ok: true, ms: 200, detail: "" },
			{ phase: "cleanup", ok: true, ms: 400, detail: "" }
		]
	};
	const failed = { ...passed, state: "fail", ok: false, phase: "start", reason: "启动超时：180s 内没有可登录入口" };

	const makeProps = (overrides) => ({
		t,
		data: dialogData,
		selfUpdateTest: async () => passed,
		selfUpdateTestStatus: async () => passed,
		selfUpdatePrepare: async () => ({ ok: true, message: "已暂存" }),
		selfUpdateDecide: async () => ({ ok: true, message: "已开始升级" }),
		onClose: () => {},
		onAfterInstall: () => {},
		...overrides
	});

	// A. 预演通过 → 出现可用的「安装并重启」；点它走 prepare → decide("now")
	let prepared = 0;
	const decisions = [];
	const hostA = document.createElement("div");
	document.body.appendChild(hostA);
	const instA = createRoot(hostA);
	await act(async () => {
		instA.render(React.createElement(SelfUpdateDialog, makeProps({
			selfUpdatePrepare: async () => { prepared += 1; return { ok: true, message: "已暂存" }; },
			selfUpdateDecide: async (d) => { decisions.push(d); return { ok: true, message: "已开始升级" }; }
		})));
	});
	await settle(80);
	const dlgA = hostA.querySelector("[data-self-update-dialog]");
	if (dlgA === null) throw new Error("自更新弹窗未渲染");
	if (!dlgA.textContent.includes("selfUpdateTestPassed")) throw new Error("通过时缺「预演通过」状态：" + dlgA.textContent.slice(0, 200));
	if (!dlgA.textContent.includes("1.1.4") || !dlgA.textContent.includes("1.1.5")) throw new Error("弹窗应显示当前 → 目标版本");
	const phasesA = dlgA.querySelector("[data-self-update-phases]");
	if (phasesA === null || !phasesA.textContent.includes("selfUpdatePhaseCleanup")) throw new Error("阶段列表缺失（应含 6 个阶段）");
	const installBtn = dlgA.querySelector("[data-self-update-install]");
	if (installBtn === null) throw new Error("预演通过时必须出现「安装并重启」按钮");
	if (installBtn.disabled === true) throw new Error("预演通过时安装按钮不应禁用");
	await act(async () => {
		installBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
	});
	await settle(80);
	if (prepared !== 1) throw new Error(`安装应调用一次 selfUpdatePrepare（实际 ${prepared}）`);
	if (decisions[0] !== "now") throw new Error(`安装应调用 selfUpdateDecide("now")（实际 ${JSON.stringify(decisions)}）`);
	if (!hostA.textContent.includes("已开始升级")) throw new Error("安装后的反馈未渲染");

	// B. 预演失败 → 不出现安装按钮；给原因 + 重试
	const hostB = document.createElement("div");
	document.body.appendChild(hostB);
	const instB = createRoot(hostB);
	await act(async () => {
		instB.render(React.createElement(SelfUpdateDialog, makeProps({
			selfUpdateTest: async () => failed,
			selfUpdateTestStatus: async () => failed
		})));
	});
	await settle(80);
	const dlgB = hostB.querySelector("[data-self-update-dialog]");
	if (dlgB === null) throw new Error("失败态弹窗未渲染");
	if (hostB.querySelector("[data-self-update-install]") !== null) throw new Error("预演失败时不得出现安装按钮");
	if (!dlgB.textContent.includes("selfUpdateTestFailed")) throw new Error("失败态缺「预演失败」");
	const reasonB = dlgB.querySelector("[data-self-update-reason]");
	if (reasonB === null || !reasonB.textContent.includes("启动超时")) throw new Error("失败原因未展示");
	if (hostB.querySelector("[data-self-update-retry]") === null) throw new Error("失败态应给「重试」");

	// C. 桌面形态（canApply=false）→ 通过也不给安装按钮，给桌面提示
	const hostC = document.createElement("div");
	document.body.appendChild(hostC);
	const instC = createRoot(hostC);
	await act(async () => {
		instC.render(React.createElement(SelfUpdateDialog, makeProps({ data: { ...dialogData, canApply: false, form: "desktop" } })));
	});
	await settle(80);
	if (hostC.querySelector("[data-self-update-install]") !== null) throw new Error("桌面形态不应出现安装按钮");
	if (hostC.querySelector("[data-self-update-desktop]") === null) throw new Error("桌面形态应给「不自动安装」提示");

	// C2. 没有待更新（已是最新）→ 不出现安装按钮，并给「registry 可能还没发布」的预期说明
	const hostC2 = document.createElement("div");
	document.body.appendChild(hostC2);
	const instC2 = createRoot(hostC2);
	await act(async () => {
		instC2.render(React.createElement(SelfUpdateDialog, makeProps({ data: { ...dialogData, pending: null } })));
	});
	await settle(80);
	if (hostC2.querySelector("[data-self-update-install]") !== null) throw new Error("没有待更新时不应出现安装按钮");
	const hintC2 = hostC2.querySelector("[data-self-update-no-pending-hint]");
	if (hintC2 === null) throw new Error("没有待更新时应给一句预期说明（否则用户会把 registry 404 当成坏了）");
	if (!hintC2.textContent.includes("selfUpdateNoPendingHint")) throw new Error("预期说明文案缺失");

	// C3. 1.2.0（B2）：`--now` 被活跃 turn 拒绝（CLI 人话含 turn-unknown）→ 不显示「已安装」，给专门提示 + 重试
	const hostC3 = document.createElement("div");
	document.body.appendChild(hostC3);
	const instC3 = createRoot(hostC3);
	await act(async () => {
		instC3.render(React.createElement(SelfUpdateDialog, makeProps({
			selfUpdatePrepare: async () => ({ ok: true, message: "已暂存" }),
			selfUpdateDecide: async () => ({ ok: false, message: "turn-unknown：无法确认当前是否有活跃 turn；确认没有任务时加 --force-restart" })
		})));
	});
	await settle(80);
	const installBtnC3 = hostC3.querySelector("[data-self-update-install]");
	if (installBtnC3 === null) throw new Error("预演通过后应有安装按钮");
	await act(async () => {
		installBtnC3.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
	});
	await settle(80);
	const dialogStateC3 = hostC3.querySelector("[data-self-update-dialog-state]");
	if (dialogStateC3 === null || dialogStateC3.textContent.includes("selfUpdateDone")) throw new Error("被 turn 拒绝时不能显示「已安装」");
	const turnHint = hostC3.querySelector("[data-self-update-turn-hint]");
	if (turnHint === null) throw new Error("B2：被活跃 turn 拒绝时应显示 data-self-update-turn-hint（若本次未构建 lib/client.js，请先 node build.mjs）");
	if (!turnHint.textContent.includes("selfUpdateTurnHint")) throw new Error(`turn 提示文案缺失：${turnHint.textContent}`);
	if (hostC3.querySelector("[data-self-update-retry]") === null) throw new Error("被 turn 拒绝后应给「重试」");
	console.log("RESULT: PASS - self-update turn-rejected（拒绝时不显示已安装 + turn 提示 + 重试）");

	// D. banner 的「预演并更新」能把弹窗打开（不直接升级）
	const hostD = document.createElement("div");
	document.body.appendChild(hostD);
	const instD = createRoot(hostD);
	const pendingSelf = { ok: true, message: "", currentVersion: "1.1.4", channel: "latest", form: "web", canApply: true, prompt: "", pending: dialogData.pending };
	await act(async () => {
		instD.render(React.createElement(PluginManagerTab, {
			...api,
			t,
			selfUpdateStatus: async () => pendingSelf,
			selfUpdateTest: async () => passed,
			selfUpdateTestStatus: async () => passed,
			selfUpdatePrepare: async () => ({ ok: true, message: "已暂存" }),
			selfUpdateDecide: async () => ({ ok: true, message: "已开始升级" })
		}));
	});
	await settle(40);
	const openBtn = hostD.querySelector("[data-open-self-update-dialog]");
	if (openBtn === null) throw new Error("banner 缺「预演并更新」入口");
	await act(async () => {
		openBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
	});
	await settle(120);
	if (hostD.querySelector("[data-self-update-dialog]") === null) throw new Error("点「预演并更新」后弹窗未出现");
	if (hostD.querySelector("[data-self-update-install]") === null) throw new Error("弹窗自动预演通过后应出现安装按钮");
	console.log("RESULT: PASS - self-update dialog（通过才给安装 / 失败只给原因与重试 / 桌面不给装 / banner 能打开）");
} catch (error) {
	selfUpdateDialogError = error;
	console.error("SELF-UPDATE DIALOG ERROR:", error && error.stack ? error.stack : error);
	process.exitCode = 1;
}

// ---- A4（1.1.4 性能收口）：分区渐进渲染 ----
//      审计基线：344 行全展开首帧 7,355 DOM 节点。验收口径：单分区 220 条时首屏最多 VISIBLE_ROWS_INITIAL 行，
//      「显示更多（剩余 N）」按钮文案带剩余数，点一次 +VISIBLE_ROWS_STEP，筛选变化后窗口重置。
//      jsdom 没有 IntersectionObserver：这里只走按钮路径（不注入 IO 桩，保持简单；IO 分支由 typeof 守卫降级）。
let progressiveError = null;
try {
	const BULK = 220;
	const bulkEntries = Array.from({ length: BULK }, (_, i) => ({
		entryId: `bulk-${i}`,
		configId: `bulk-mod-${i}`,
		moduleName: `bulk-mod-${i}`,
		packageName: `bulk-mod-${i}`,
		description: `批量条目 ${i}`,
		necessity: "recommended",
		enabled: true,
		phase: "active",
		error: null,
		protected: false,
		protectionReason: null,
		archived: false,
		origin: "builtin",
		installedVersion: "1.0.0",
		latestVersion: null,
		updateSource: null,
		needsUpdate: null,
		managed: false
	}));
	const bulkApi = { ...api, list: async () => makeSnapshot(bulkEntries) };
	const root17 = document.createElement("div");
	document.body.appendChild(root17);
	const root17Instance = createRoot(root17);
	await act(async () => {
		root17Instance.render(React.createElement(PluginManagerTab, { ...bulkApi, t }));
	});
	await settle();
	const bulkHeader = Array.from(root17.querySelectorAll("header")).find((h) => h.textContent.startsWith("necessityBuiltin"));
	if (!bulkHeader) throw new Error("A4: 220 条同区条目应渲染出 necessityBuiltin 分区头");
	await act(async () => {
		bulkHeader.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
	});
	await settle();
	// 1.3.2（mod 卡片）：窗口按聚合后的卡片数计算（这里 220 条各 pali packageName，1 条 = 1 张卡）；每条只渲染卡片表层，子条目行在折叠菜单展开后才出现。
	const rowsIn = () => root17.querySelectorAll("li[data-mod-card]").length;
	const moreButton = () => Array.from(root17.querySelectorAll("button")).find((b) => b.textContent.includes("showMoreRows"));

	// 1) 首屏窗口：只渲染 VISIBLE_ROWS_INITIAL 行（220 条全渲染 = A4 未生效）
	if (rowsIn() !== VISIBLE_ROWS_INITIAL) {
		throw new Error(`A4: 首屏渲染行数应为 ${VISIBLE_ROWS_INITIAL}，实际 ${rowsIn()}`);
	}
	// 2) 余量按钮：t 是恒等函数 → 文案就是 key「showMoreRows」；剩余数由 data-remaining 断言（220-80=140）
	const firstMore = moreButton();
	if (firstMore === undefined) throw new Error("A4: 还有 140 行时「显示更多」按钮缺失");
	if (firstMore.textContent.trim() !== "showMoreRows") {
		throw new Error(`A4: 按钮文案错误（t 恒等时应只剩 key）："${firstMore.textContent}"`);
	}
	if (firstMore.getAttribute("data-remaining") !== String(BULK - VISIBLE_ROWS_INITIAL)) {
		throw new Error(`A4: 剩余数应为 ${BULK - VISIBLE_ROWS_INITIAL}，实际 ${firstMore.getAttribute("data-remaining")}`);
	}
	// 无 IO 环境不得挂哨兵（哨兵是 aria-hidden 的 li）；列表尾部只多一个按钮 li
	if (typeof IntersectionObserver !== "function") {
		const sentinels = root17.querySelectorAll("li[aria-hidden='true']").length;
		if (sentinels !== 0) throw new Error(`A4: 无 IntersectionObserver 时不应挂哨兵，实际 ${sentinels} 个`);
	}
	console.log(`RESULT: PASS - A4 first paint caps a ${BULK}-row section at ${VISIBLE_ROWS_INITIAL} rows + show-more (remaining ${BULK - VISIBLE_ROWS_INITIAL})`);

	// 3) 点一次「显示更多」→ +VISIBLE_ROWS_STEP
	await act(async () => {
		firstMore.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
	});
	await settle();
	const afterOne = rowsIn();
	if (afterOne !== VISIBLE_ROWS_INITIAL + VISIBLE_ROWS_STEP) {
		throw new Error(`A4: 点击「显示更多」后行数应为 ${VISIBLE_ROWS_INITIAL + VISIBLE_ROWS_STEP}，实际 ${afterOne}`);
	}
	const secondMore = moreButton();
	if (secondMore === undefined || secondMore.getAttribute("data-remaining") !== String(BULK - VISIBLE_ROWS_INITIAL - VISIBLE_ROWS_STEP)) {
		throw new Error(`A4: 续页后剩余数应更新为 ${BULK - VISIBLE_ROWS_INITIAL - VISIBLE_ROWS_STEP}，按钮=${secondMore === undefined ? "缺失" : secondMore.getAttribute("data-remaining")}`);
	}
	console.log(`RESULT: PASS - A4 show-more adds ${VISIBLE_ROWS_STEP} rows (${VISIBLE_ROWS_INITIAL} -> ${afterOne}) and updates the remaining count`);

	// 4) 来源筛选变化 → 各分区窗口重置回首屏（不保留已放出的 160 行）
	const findChip = (text) => Array.from(root17.querySelectorAll("button")).find((b) => b.textContent.includes(text));
	const builtinChip = findChip("originBuiltin");
	if (builtinChip === undefined) throw new Error("A4: 来源筛选 chip 缺失");
	await act(async () => {
		builtinChip.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
	});
	await settle();
	if (rowsIn() !== VISIBLE_ROWS_INITIAL) {
		throw new Error(`A4: 筛选变化后窗口应重置为 ${VISIBLE_ROWS_INITIAL}，实际 ${rowsIn()}`);
	}
	console.log("RESULT: PASS - A4 filter change resets the section window to the first page");

	// 5) 连续续页直至全部放出 → 按钮消失（240 的窗口被 slice 截到 220，余量归零）
	for (let k = 0; k < 2; k += 1) {
		const button = moreButton();
		if (button === undefined) throw new Error(`A4: 第 ${k + 1} 次续页前「显示更多」按钮已消失`);
		await act(async () => {
			button.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
		});
		await settle();
	}
	if (rowsIn() !== BULK) throw new Error(`A4: 连续续页后应渲染全部 ${BULK} 行，实际 ${rowsIn()}`);
	if (moreButton() !== undefined) throw new Error("A4: 行已全部渲染，「显示更多」按钮应消失");
	console.log(`RESULT: PASS - A4 repeated show-more reaches all ${BULK} rows and hides the button`);
} catch (error) {
	progressiveError = error;
	console.error("PROGRESSIVE RENDER ERROR:", error && error.stack ? error.stack : error);
	process.exitCode = 1;
}

// ---- 19.（1.1.6 修复）行内「市场详情」在页签壳下应跳外层市场页签（onOpenMarket），不再静默无反馈
let marketJumpError = null;
try {
	const root18 = document.createElement("div");
	document.body.appendChild(root18);
	const root18Instance = createRoot(root18);
	const jumpCalls = [];
	// 1.1.6 反馈：切页**不许等网络** —— 这里让 marketSearch 永不 resolve，
	// 若还残留「先预取/先 await 再切页」的实现，jumpCalls 会一直为空。
	let searchPending = 0;
	await act(async () => {
		root18Instance.render(React.createElement(PluginManagerTab, {
			...api, t, embedded: true,
			marketSearch: () => { searchPending += 1; return new Promise(() => {}); },
			onOpenMarket: (seedQuery) => { jumpCalls.push(seedQuery); }
		}));
	});
	await settle();
	// 展开用户插件分区拿到行内按钮（e3 community-mod：origin=user、非 core）
	await expandUserSection(root18);
	await settle();
	await expandModCard(root18, "community-mod");
	const card18 = root18.querySelector('[data-mod-card="community-mod"]');
	const row18 = card18 ?? Array.from(root18.querySelectorAll("li[data-entry-row]")).find((li) => li.textContent.includes("community-mod"));
	if (!row18) throw new Error("market jump: community-mod row not rendered");
	const detailBtn18 = findButton(row18, "marketDetail");
	if (!detailBtn18) throw new Error("market jump: marketDetail button missing on user row");
	await act(async () => { detailBtn18.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	await settle(20);
	if (JSON.stringify(jumpCalls) !== JSON.stringify(["community-mod"])) {
		throw new Error("market jump: onOpenMarket should fire immediately (search must not gate the tab switch), got " + JSON.stringify(jumpCalls));
	}
	if (searchPending !== 0) throw new Error("market jump: switching tabs must not trigger a search first (called " + searchPending + " times)");
	// 嵌入模式下不应再挂内嵌市场面板（否则用户看到的是列表里多一块、而不是跳到市场页签）
	if (root18.textContent.includes("marketSearch")) {
		throw new Error("market jump: embedded mode must not mount the inline market panel when onOpenMarket is provided");
	}
	console.log("RESULT: PASS - row market-detail hands the seed to onOpenMarket (outer market tab) instead of a silent inline panel");
} catch (error) {
	marketJumpError = error;
	console.error("MARKET JUMP ERROR:", error && error.stack ? error.stack : error);
	process.exitCode = 1;
}

// ---- 19b.（1.1.6 搜索版）已安装插件搜不到时说清「已装在本机」，并且不再给误导的 npm 直装
let marketAltError = null;
try {
	const root18c = document.createElement("div");
	document.body.appendChild(root18c);
	const root18cInstance = createRoot(root18c);
	await act(async () => {
		root18cInstance.render(React.createElement(MarketPanel, {
			marketSearch: async (query) => ({ query, source: "npm-search", items: [], hasMore: false, notice: null }),
			marketInstall: async () => ({ status: "failed", packageName: null, url: null, method: null, message: "n/a" }),
			busy: false, t,
			entries: [{ entryId: "e1", packageName: "dsh-drydock", needsUpdate: false, managed: true }],
			initialQuery: "dsh-drydock"
		}));
	});
	await settle(60);
	const installedHint = root18c.querySelector("[data-market-installed-hint]");
	if (!installedHint) throw new Error("market installed hint: expected an 'already installed' note for an installed package");
	const npmDirect = Array.from(root18c.querySelectorAll("button")).some((b) => b.textContent.trim() === "marketDirectNpm");
	if (npmDirect) throw new Error("market installed hint: must not offer npm direct-install for the manager itself");
	console.log("RESULT: PASS - market empty state says 'already installed' instead of offering a wrong npm direct install");
	await act(async () => { root18cInstance.unmount(); });
} catch (error) {
	marketAltError = error;
	console.error("MARKET ALT ERROR:", error && error.stack ? error.stack : error);
	process.exitCode = 1;
}

// ---- 19c.（1.2.4）市场刷新按钮反馈：搜索中按钮显示「…」+ 加载提示（即使已有结果），完成后显示耗时/条数
let marketRefreshError = null;
try {
	const root18d = document.createElement("div");
	document.body.appendChild(root18d);
	const root18dInstance = createRoot(root18d);
	let resolveSearch = null;
	let searchCalls18d = 0;
	await act(async () => {
		root18dInstance.render(React.createElement(MarketPanel, {
			marketSearch: (query) => {
				searchCalls18d += 1;
				return new Promise((resolve) => {
					resolveSearch = () => resolve({ query, source: "npm-search", items: [{ name: "dshmarket", packageName: "dshmarket", version: "1.2.1", description: "m", url: "https://github.com/dsh-market/dsh-market", npm: "dshmarket" }], hasMore: false, notice: null });
				});
			},
			marketInstall: async () => ({ status: "failed", packageName: null, url: null, method: null, message: "n/a" }),
			busy: false, t, entries: [],
			initialQuery: "market"
		}));
	});
	await settle(60);
	const refreshBtn = root18d.querySelector("[data-market-refresh]");
	if (!refreshBtn) throw new Error("market refresh: refresh button missing");
	if (refreshBtn.textContent.trim() !== "…") throw new Error("market refresh: button should show … while searching, got " + refreshBtn.textContent);
	if (!root18d.querySelector("[data-market-loading]")) throw new Error("market refresh: loading hint missing while searching");
	await act(async () => { resolveSearch(); });
	await settle(80);
	if (!root18d.querySelector("[data-market-refresh-feedback]")) throw new Error("market refresh: completion feedback missing");
	const feedbackText = root18d.querySelector("[data-market-refresh-feedback]").textContent;
	if (!feedbackText.includes("marketSearchDone")) throw new Error("market refresh: feedback should mention marketSearchDone: " + feedbackText);
	if (!/\d+\.\ds|\(\d+\)/.test(feedbackText)) throw new Error("market refresh: feedback should include elapsed time / count: " + feedbackText);
	if (refreshBtn.textContent.trim() !== "↻") throw new Error("market refresh: button should restore to ↻ after search");
	// 已有结果时再点刷新：加载提示仍应出现（之前只在空结果时显示），按钮回到「…」
	await act(async () => { refreshBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	await settle(40);
	if (searchCalls18d !== 2) throw new Error("market refresh: clicking refresh should re-search (calls=" + searchCalls18d + ")");
	if (refreshBtn.textContent.trim() !== "…") throw new Error("market refresh: button should show … on manual refresh");
	if (!root18d.querySelector("[data-market-loading]")) throw new Error("market refresh: loading hint should show even with existing results");
	await act(async () => { resolveSearch(); });
	await settle(60);
	console.log("RESULT: PASS - market refresh button shows loading/feedback (… → search → elapsed/count)");
	await act(async () => { root18dInstance.unmount(); });
} catch (error) {
	marketRefreshError = error;
	console.error("MARKET REFRESH ERROR:", error && error.stack ? error.stack : error);
	process.exitCode = 1;
}

// ---- 20.（1.1.6）独立模式下「市场详情」仍走内嵌面板；搜不到时给「npm 直装」兜底而不是死路
let marketFallbackError = null;
try {
	const root19 = document.createElement("div");
	document.body.appendChild(root19);
	const root19Instance = createRoot(root19);
	const directCalls = [];
	const apiMarket2 = {
		...api,
		// 搜不到（真实场景：registry 上没这个包）——面板应给「从 npm 直装」兜底
		marketSearch: async (query) => ({ query, source: "npm-search", items: [], hasMore: false, notice: null }),
		marketInstall: async (target, dryRun) => {
			directCalls.push({ target, dryRun });
			return { status: "installed", packageName: target.npm ?? target.name, url: "https://registry.npmjs.org/" + target.npm, method: "npm", message: "installed ok" };
		}
	};
	await act(async () => {
		root19Instance.render(React.createElement(PluginManagerTab, { ...apiMarket2, t }));
	});
	await settle();
	// broken-mod 搜不到 → 行内打开市场面板后 query=broken-mod → 空态 + 直装按钮
	await expandUserSection(root19);
	await settle();
	await expandModCard(root19, "broken-mod");
	const row19b = Array.from(root19.querySelectorAll("li[data-entry-row]")).find((li) => li.textContent.includes("broken-mod"))
		?? root19.querySelector('[data-mod-card="broken-mod"]')
		?? Array.from(root19.querySelectorAll("li")).find((li) => li.textContent.includes("broken-mod"));
	if (!row19b) throw new Error("market fallback: broken-mod row not found after expanding sections");
	const detailBtn19 = Array.from(row19b.querySelectorAll("button")).find((b) => b.textContent.trim() === "marketDetail")
		?? Array.from(root19.querySelectorAll("button")).find((b) => b.textContent.trim() === "marketDetail" && root19.contains(b));
	if (!detailBtn19) throw new Error("market fallback: marketDetail button missing");
	await act(async () => { detailBtn19.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	await settle(120);
	const text19 = root19.textContent;
	// placeholder 不进 textContent → 用面板标题 key 断言内嵌面板已打开
	if (!text19.includes("marketTitle")) throw new Error("market fallback: inline market panel did not open in standalone mode: " + text19.slice(0, 300));
	if (!text19.includes("marketEmpty")) throw new Error("market fallback: empty-state hint missing");
	const directBtn = findButton(root19, "marketDirectNpm");
	if (!directBtn) throw new Error("market fallback: direct npm install button missing for an unsearchable package");
	await act(async () => { directBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	await settle(60);
	if (directCalls.length !== 1 || directCalls[0].target.npm !== "broken-mod" || directCalls[0].target.name !== "broken-mod") {
		throw new Error("market fallback: marketInstall should be called once with the npm name, got " + JSON.stringify(directCalls));
	}
	if (!root19.textContent.includes("installed ok")) throw new Error("market fallback: install feedback missing");
	console.log("RESULT: PASS - standalone market panel keeps the inline behavior and offers npm direct-install for unsearchable names");
} catch (error) {
	marketFallbackError = error;
	console.error("MARKET FALLBACK ERROR:", error && error.stack ? error.stack : error);
	process.exitCode = 1;
}

// ---- 21.（1.1.6）「预演并更新」向导弹窗：行内单包 / 批量所选共用（先隔离预演，通过才真正更新）
let shadowUpdateError = null;
try {
	const shadowCalls = { test: [], status: [], update: [] };
	const shadowPassSteps = [
		{ phase: "prepare", ok: true, ms: 120 },
		{ phase: "install", ok: true, ms: 900 },
		{ phase: "start", ok: true, ms: 1500 },
		{ phase: "ready", ok: true, ms: 1100 },
		{ phase: "stop", ok: true, ms: 300 },
		{ phase: "cleanup", ok: true, ms: 80 }
	];
	const updateReceipt = (names) => ({ items: names.map((n) => ({ packageName: n, status: "updated", message: "ok", installedVersion: "1.2.0", latestVersion: "1.2.0" })), snapshot: makeSnapshot() });
	const apiShadow = {
		...api,
		updateBrowser: async (names) => { calls.updateBrowser = (calls.updateBrowser ?? 0) + 1; return updateReceipt(names); },
		updateProgress: async () => ({ state: "idle" }),
		modShadowTest: async (targets) => {
			shadowCalls.test.push(targets);
			// 启动即返回 running（与宿主 modShadowTest 语义一致），通过 1.5s 轮询拿到 pass
			return { state: "running", packageName: Array.isArray(targets) ? targets.join(" + ") : targets, ms: null, port: null, reason: null, logTail: "", steps: [], phase: "prepare" };
		},
		modShadowTestStatus: async (key) => {
			shadowCalls.status.push(key);
			return { state: "pass", packageName: key, ms: 4200, port: 33091, reason: null, logTail: "", steps: shadowPassSteps, phase: "cleanup" };
		}
	};

	// A. 行内单包：点「预演并更新」→ 弹窗自动预演 → 通过出「立即更新」→ 点击走 updateOne(updateBrowser)
	const root20 = document.createElement("div");
	document.body.appendChild(root20);
	const root20Instance = createRoot(root20);
	await act(async () => {
		root20Instance.render(React.createElement(PluginManagerTab, { ...apiShadow, t }));
	});
	await settle();
	await expandUserSection(root20);
	await settle();
	await expandModCard(root20, "community-mod");
	const row20 = Array.from(root20.querySelectorAll("li[data-entry-row]")).find((li) => li.textContent.includes("community-mod"));
	if (!row20) throw new Error("shadow update: community-mod row not rendered");
	const rowBtn20 = row20.querySelector("[data-shadow-update-one]");
	if (!rowBtn20) throw new Error("shadow update: row button [data-shadow-update-one] missing");
	if (rowBtn20.textContent.trim() !== "updateWithShadow") throw new Error("shadow update: row button label should be updateWithShadow, got " + rowBtn20.textContent.trim());
	// UI 简化：行内不再有独立「预演」按钮（并入向导弹窗）
	const rowBtnTexts20 = Array.from(row20.querySelectorAll("button")).map((b) => b.textContent.trim());
	if (rowBtnTexts20.includes("shadowTest")) throw new Error("shadow update: standalone dry-run button must be gone from rows (merged into the wizard)");
	await act(async () => { rowBtn20.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	await settle(60);
	const dlg20 = root20.querySelector("[data-shadow-update-dialog]");
	if (!dlg20) throw new Error("shadow update: dialog did not open after row click");
	const targetsLine20 = dlg20.querySelector("[data-shadow-update-targets]");
	if (!targetsLine20 || !targetsLine20.textContent.includes("community-mod") || !targetsLine20.textContent.includes("1.0.0 → 1.2.0")) {
		throw new Error("shadow update: target line missing name/version, got " + (targetsLine20?.textContent ?? "(none)"));
	}
	// 预演中：状态徽标是「预演中…」，且此时不得出现「立即更新」
	if (!dlg20.textContent.includes("selfUpdateTesting")) throw new Error("shadow update: dialog should be in shadow (testing) phase on open");
	if (dlg20.querySelector("[data-shadow-update-now]") !== null) throw new Error("shadow update: update button must not appear before the dry run passes");
	// 轮询拿到 pass（首次轮询在 1.5s 后）→ 步骤条 + 「立即更新」
	await settle(1700);
	if (!dlg20.textContent.includes("selfUpdateTestPassed")) throw new Error("shadow update: dialog should show pass state after polling, got: " + dlg20.textContent.slice(0, 300));
	if (!dlg20.textContent.includes("selfUpdatePhaseReady")) throw new Error("shadow update: phase steps missing");
	const nowBtn20 = dlg20.querySelector("[data-shadow-update-now]");
	if (!nowBtn20 || nowBtn20.disabled) throw new Error("shadow update: [data-shadow-update-now] should be enabled after pass");
	await act(async () => { nowBtn20.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	await settle(80);
	if (calls.updateBrowser !== 1) throw new Error(`shadow update: 立即更新 should hit updateBrowser once, got ${calls.updateBrowser ?? 0}`);
	if (!root20.textContent.includes("shadowUpdateDone")) throw new Error("shadow update: done state missing after update");
	const closeBtn20 = Array.from(dlg20.querySelectorAll("button")).find((b) => b.textContent.trim() === "selfUpdateClose");
	if (!closeBtn20) throw new Error("shadow update: close button missing in done state");
	await act(async () => { closeBtn20.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	await settle(40);
	if (root20.querySelector("[data-shadow-update-dialog]") !== null) throw new Error("shadow update: dialog should close");
	if (shadowCalls.test.length !== 1 || shadowCalls.test[0] !== "community-mod") {
		throw new Error("shadow update: modShadowTest should run once with the package name, got " + JSON.stringify(shadowCalls.test));
	}
	if (shadowCalls.status.length === 0 || shadowCalls.status[0] !== "community-mod") {
		throw new Error("shadow update: status polling should use the package key, got " + JSON.stringify(shadowCalls.status));
	}
	console.log("RESULT: PASS - row dry-run&update wizard: auto shadow -> pass -> update now -> done -> close");

	// B. 批量所选：勾两行 → 工具条「预演并更新所选」→ 组合预演（数组 + __combined__）→ 通过后一键更新
	const entries21 = [...entries, { entryId: "e7", configId: "second-mod", moduleName: "second-mod", packageName: "second-mod", description: "第二个待更插件", necessity: "optional", enabled: true, phase: "active", error: null, protected: false, protectionReason: null, archived: false, origin: "user", installedVersion: "2.0.0", latestVersion: "2.1.0", updateSource: "官方源 (npm)", needsUpdate: true, managed: true }];
	const apiShadowBatch = {
		...apiShadow,
		list: async () => makeSnapshot(entries21),
		refresh: async () => makeSnapshot(entries21),
		update: async (names) => { shadowCalls.update.push(names); return updateReceipt(names); }
	};
	const root21 = document.createElement("div");
	document.body.appendChild(root21);
	const root21Instance = createRoot(root21);
	await act(async () => {
		root21Instance.render(React.createElement(PluginManagerTab, { ...apiShadowBatch, t }));
	});
	await settle();
	await expandUserSection(root21);
	await settle();
	// 勾选 community-mod 与 second-mod 两行的批量勾选框（aria-label 含「批量更新」）
	const batchChecks21 = Array.from(root21.querySelectorAll('input[type="checkbox"][aria-label*="批量更新"]'))
		.filter((box) => { const row = box.closest("li"); return row !== null && (row.textContent.includes("community-mod") || row.textContent.includes("second-mod")); });
	if (batchChecks21.length !== 2) throw new Error("shadow update batch: expected 2 batch checkboxes, got " + batchChecks21.length);
	await act(async () => {
		for (const box of batchChecks21) box.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
	});
	await settle(40);
	// 旧的两个并排按钮（一键更新所选 / 组合预演所选）应被单按钮取代
	const toolbar21 = Array.from(root21.querySelectorAll("button")).filter((b) => b.textContent.trim() === "batchShadowUpdate");
	if (toolbar21.length !== 1) throw new Error("shadow update batch: expected exactly one batchShadowUpdate button, got " + toolbar21.length);
	if (root21.textContent.includes("batchUpdateSelected") || root21.textContent.includes("batchCombinedTest")) {
		throw new Error("shadow update batch: old two-button toolbar should be replaced by the single wizard entry");
	}
	await act(async () => { toolbar21[0].dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	await settle(60);
	const dlg21 = root21.querySelector("[data-shadow-update-dialog]");
	if (!dlg21) throw new Error("shadow update batch: dialog did not open");
	if (!dlg21.textContent.includes("shadowUpdateCombinedCount")) throw new Error("shadow update batch: combined targets line missing, got: " + dlg21.textContent.slice(0, 300));
	if (!dlg21.textContent.includes("second-mod") || !dlg21.textContent.includes("community-mod")) throw new Error("shadow update batch: package list missing");
	await settle(1700);
	const nowBtn21 = dlg21.querySelector("[data-shadow-update-now]");
	if (!nowBtn21) throw new Error("shadow update batch: update button missing after combined pass");
	await act(async () => { nowBtn21.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	await settle(80);
	if (shadowCalls.update.length !== 1 || JSON.stringify(shadowCalls.update[0]) !== JSON.stringify(["community-mod", "second-mod"])) {
		throw new Error("shadow update batch: update should run once with both selected names, got " + JSON.stringify(shadowCalls.update));
	}
	if (shadowCalls.test[1] !== undefined) {
		const request21 = shadowCalls.test[1];
		if (!Array.isArray(request21) || request21.join("+") !== "community-mod+second-mod") {
			throw new Error("shadow update batch: combined shadow should get the name array, got " + JSON.stringify(request21));
		}
	} else {
		throw new Error("shadow update batch: combined modShadowTest never ran");
	}
	const statusKeys21 = shadowCalls.status.filter((k) => k === "__combined__");
	if (statusKeys21.length === 0) throw new Error("shadow update batch: status polling should use __combined__");
	if (!root21.textContent.includes("shadowUpdateDone")) throw new Error("shadow update batch: done state missing");
	console.log("RESULT: PASS - batch toolbar wizard: combined dry run (array + __combined__) -> pass -> update both in one go");

	// C. 复核修复 H1：宿主返回的 pass 若是「上一次不同批次」的结果（spec 不含本批目标）→ 必须判失败，不许出现「立即更新」
	const root22 = document.createElement("div");
	document.body.appendChild(root22);
	const root22Instance = createRoot(root22);
	const apiStale = {
		...apiShadow,
		modShadowTestStatus: async (key) => ({ state: "pass", packageName: key, spec: "other-mod@9.9.9", ms: 4200, port: 33091, reason: null, logTail: "", steps: shadowPassSteps, phase: "cleanup" })
	};
	await act(async () => {
		root22Instance.render(React.createElement(PluginManagerTab, { ...apiStale, t }));
	});
	await settle();
	await expandUserSection(root22);
	await settle();
	await expandModCard(root22, "community-mod");
	const row22 = Array.from(root22.querySelectorAll("li[data-entry-row]")).find((li) => li.textContent.includes("community-mod"));
	await act(async () => { row22.querySelector("[data-shadow-update-one]").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	await settle(60);
	await settle(1700);
	const dlg22 = root22.querySelector("[data-shadow-update-dialog]");
	if (!dlg22) throw new Error("shadow update stale: dialog did not open");
	if (dlg22.querySelector("[data-shadow-update-now]") !== null) throw new Error("shadow update stale: update button must NOT appear for a stale (other batch) pass");
	if (!dlg22.textContent.includes("shadowUpdateStaleSpec")) throw new Error("shadow update stale: stale-spec reason missing, got: " + dlg22.textContent.slice(0, 300));
	await act(async () => { root22Instance.unmount(); });
	console.log("RESULT: PASS - stale combined pass (spec does not cover targets) is rejected, no update button");

	// D. 复核修复 M2：更新本身失败 → 弹窗进 error 并把原因说出来，不能显示「已更新」
	const root23 = document.createElement("div");
	document.body.appendChild(root23);
	const root23Instance = createRoot(root23);
	const apiFail = {
		...apiShadow,
		updateBrowser: async (names) => ({ items: names.map((n) => ({ packageName: n, status: "failed", message: "boom-install-failed", installedVersion: "1.0.0", latestVersion: "1.2.0" })), snapshot: makeSnapshot() })
	};
	await act(async () => {
		root23Instance.render(React.createElement(PluginManagerTab, { ...apiFail, t }));
	});
	await settle();
	await expandUserSection(root23);
	await settle();
	await expandModCard(root23, "community-mod");
	const row23 = Array.from(root23.querySelectorAll("li[data-entry-row]")).find((li) => li.textContent.includes("community-mod"));
	await act(async () => { row23.querySelector("[data-shadow-update-one]").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	await settle(60);
	await settle(1700);
	const dlg23 = root23.querySelector("[data-shadow-update-dialog]");
	const nowBtn23 = dlg23?.querySelector("[data-shadow-update-now]");
	if (!nowBtn23) throw new Error("shadow update failed-update: update button missing after pass");
	await act(async () => { nowBtn23.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	await settle(120);
	if (root23.textContent.includes("shadowUpdateDone")) throw new Error("shadow update failed-update: must not report 已更新 when the update failed");
	if (!root23.textContent.includes("boom-install-failed")) throw new Error("shadow update failed-update: failure reason not surfaced in the dialog");
	if (dlg23.querySelector("[data-shadow-update-retry]") === null) throw new Error("shadow update failed-update: retry button missing in error state");
	await act(async () => { root23Instance.unmount(); });
	console.log("RESULT: PASS - update failure surfaces reason in the wizard (no false 已更新)");

	// E. 更新提示：结果留在页面上（不再定时自动隐藏），只有用户点 ✕ 才收起；下一次更新会再出现
	const apiProgress = {
		...apiShadow,
		updateProgress: async () => ({
			state: "done", summary: "1 个包已更新", total: 1, done: 1, current: null, reason: null,
			items: [{ packageName: "community-mod", status: "updated", message: "ok" }]
		})
	};
	const root24 = document.createElement("div");
	document.body.appendChild(root24);
	const root24Instance = createRoot(root24);
	await act(async () => {
		root24Instance.render(React.createElement(PluginManagerTab, { ...apiProgress, t }));
	});
	await settle();
	await expandUserSection(root24);
	await settle();
	await expandModCard(root24, "community-mod");
	const row24 = Array.from(root24.querySelectorAll("li[data-entry-row]")).find((li) => li.textContent.includes("community-mod"));
	await act(async () => { row24.querySelector("[data-shadow-update-one]").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	await settle(60);
	await settle(1700);
	const nowBtn24 = root24.querySelector("[data-shadow-update-dialog] [data-shadow-update-now]");
	if (!nowBtn24) throw new Error("progress notice: update button missing after pass");
	await act(async () => { nowBtn24.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	await settle(150);
	const notice1 = root24.querySelector("[data-update-progress]");
	if (!notice1) throw new Error("progress notice: progress block missing after a finished update");
	// 「不再定时隐藏」：多等一拍（含旧实现的 8s 定时器语义已删除）仍在
	await settle(600);
	if (root24.querySelector("[data-update-progress]") === null) throw new Error("progress notice: block must stay until the user dismisses it");
	const dismissBtn = root24.querySelector("[data-progress-dismiss]");
	if (!dismissBtn) throw new Error("progress notice: dismiss (✕) button missing");
	await act(async () => { dismissBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	await settle(80);
	if (root24.querySelector("[data-update-progress]") !== null) throw new Error("progress notice: block should be gone after clicking ✕");
	// 关掉上一轮向导，再发起一次更新 → 收起状态重置，提示重新出现
	const closeBtn24 = Array.from(root24.querySelectorAll("[data-shadow-update-dialog] button")).find((b) => b.textContent.trim() === "selfUpdateClose");
	if (!closeBtn24) throw new Error("progress notice: wizard close button missing");
	await act(async () => { closeBtn24.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	await settle(60);
	// 新一次更新 → 收起状态重置，提示重新出现
	// 1.3.2（mod 卡片）：上一次点「预演并更新」时菜单已自动收起（开始操作其他 mod → 折叠），再次操作前重新展开。
	await expandModCard(root24, "community-mod");
	const row24b = Array.from(root24.querySelectorAll("li[data-entry-row]")).find((li) => li.textContent.includes("community-mod"));
	await act(async () => { row24b.querySelector("[data-shadow-update-one]").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	await settle(60);
	await settle(1700);
	const nowBtn24b = root24.querySelector("[data-shadow-update-dialog] [data-shadow-update-now]");
	if (!nowBtn24b) throw new Error("progress notice: second update button missing after pass");
	await act(async () => { nowBtn24b.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	await settle(150);
	if (root24.querySelector("[data-update-progress]") === null) throw new Error("progress notice: a new update must bring the notice back");
	await act(async () => { root24Instance.unmount(); });
	console.log("RESULT: PASS - update notice stays until dismissed by ✕ and comes back on the next update");
} catch (error) {
	shadowUpdateError = error;
	console.error("SHADOW UPDATE ERROR:", error && error.stack ? error.stack : error);
	process.exitCode = 1;
}

// ---- 1.1.7：更新前预演策略（逐个独立 / 组合 / 全环境）+ 批量「预演并更新全部」不再直更
let policyError = null;
try {
	const entriesPolicy = [...entries, {
		entryId: "e7", configId: "second-mod", moduleName: "second-mod", packageName: "second-mod",
		description: "第二个待更插件", necessity: "optional", enabled: true, phase: "active", error: null,
		protected: false, protectionReason: null, archived: false, origin: "user",
		installedVersion: "2.0.0", latestVersion: "2.1.0", updateSource: "官方源 (npm)", needsUpdate: true, managed: true
	}];
	const policyPassSteps = [
		{ phase: "prepare", ok: true, ms: 100 }, { phase: "install", ok: true, ms: 800 },
		{ phase: "start", ok: true, ms: 1200 }, { phase: "ready", ok: true, ms: 900 },
		{ phase: "stop", ok: true, ms: 200 }, { phase: "cleanup", ok: true, ms: 60 }
	];
	const passResult = (key) => ({ state: "pass", packageName: key, ms: 3800, port: 33091, reason: null, logTail: "", steps: policyPassSteps, phase: "cleanup" });
	const makePolicyApi = (rehearsal, overrides = {}, policyEntries = entriesPolicy) => {
		const policyCalls = { set: [], test: [], status: [], update: [], browser: [] };
		const apiPolicy = {
			...api,
			list: async () => makeSnapshot(policyEntries),
			refresh: async () => makeSnapshot(policyEntries),
			getUpdateConfig: async () => ({ rehearsal }),
			setUpdateConfig: async (config) => { policyCalls.set.push(config); return config; },
			updateProgress: async () => ({ state: "idle" }),
			modShadowTest: async (...callArgs) => {
				// 宿主 remote 描述符要求 2 个参数（与 typert 的 arity 校验同口径）：
				// 少传一个在真机上会得到 "expected 2 argument(s), got 1" —— 这里用同样严格的桩守住。
				if (callArgs.length < 2) throw new Error("client api: pluginManagerPro/modShadowTest expected 2 argument(s), got 1");
				const [targets, options] = callArgs;
				policyCalls.test.push({ targets, options: options ?? null });
				return { state: "running", packageName: Array.isArray(targets) ? targets.join(" + ") : targets, ms: null, port: null, phase: "prepare", reason: null, logTail: "", steps: [] };
			},
			modShadowTestStatus: async (key) => {
				policyCalls.status.push(key);
				return overrides.status ? overrides.status(key) : passResult(key);
			},
			updateBrowser: async (names) => {
				policyCalls.browser.push(names);
				return { items: names.map((n) => ({ packageName: n, status: "up-to-date", message: null, installedVersion: "2.1.0", latestVersion: "2.1.0" })), snapshot: makeSnapshot(policyEntries) };
			},
			update: async (names) => {
				policyCalls.update.push(names);
				return { items: names.map((n) => ({ packageName: n, status: "updated", message: "ok", installedVersion: "2.1.0", latestVersion: "2.1.0" })), snapshot: makeSnapshot(policyEntries) };
			}
		};
		return { apiPolicy, policyCalls };
	};
	const openPolicyRoot = async (apiPolicy) => {
		const root = document.createElement("div");
		document.body.appendChild(root);
		const instance = createRoot(root);
		await act(async () => { instance.render(React.createElement(PluginManagerTab, { ...apiPolicy, t })); });
		await settle();
		return { root, instance };
	};
	const closeDialog = async (root) => {
		const dialog = root.querySelector("[data-shadow-update-dialog]");
		if (!dialog) return;
		const closeBtn = Array.from(dialog.querySelectorAll("button")).find((b) => b.textContent.trim() === "selfUpdateClose");
		if (closeBtn) {
			await act(async () => { closeBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
			await settle(60);
		}
	};
	const pickPolicy = async (root, value) => {
		const select = root.querySelector("[data-rehearsal-policy] select");
		if (!select) throw new Error("policy: rehearsal select missing");
		select.value = value;
		await act(async () => { select.dispatchEvent(new dom.window.Event("change", { bubbles: true })); });
		await settle(80);
	};

	// A. 默认 combined：批量按钮先预演（绝不直更），通过后才更新
	const { apiPolicy: apiCombined, policyCalls: callsCombined } = makePolicyApi("combined");
	const { root: rootP1, instance: instanceP1 } = await openPolicyRoot(apiCombined);
	const selectP1 = rootP1.querySelector("[data-rehearsal-policy] select");
	if (!selectP1) throw new Error("policy: rehearsal select missing");
	if (selectP1.value !== "combined") throw new Error("policy: expected combined default, got " + selectP1.value);
	const batchP1 = rootP1.querySelector("[data-batch-rehearse]");
	if (!batchP1) throw new Error("policy: batch rehearse button missing");
	if (!batchP1.textContent.includes("batchUpdateAll")) throw new Error("policy: batch button should be labeled 预演并更新全部, got: " + batchP1.textContent);
	await act(async () => { batchP1.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	await settle(60);
	const dlgP1 = rootP1.querySelector("[data-shadow-update-dialog]");
	if (!dlgP1) throw new Error("policy: dialog did not open");
	if (dlgP1.getAttribute("data-shadow-update-mode") !== "combined") throw new Error("policy: combined mode not propagated");
	if (!dlgP1.textContent.includes("shadowUpdateModeCombined")) throw new Error("policy: combined mode label missing");
	if (callsCombined.test.length !== 1) throw new Error("policy: rehearsal should start once, got " + callsCombined.test.length);
	if (callsCombined.update.length !== 0 || callsCombined.browser.length !== 0) throw new Error("policy: batch must NOT update before the rehearsal passes");
	const firstTest = callsCombined.test[0];
	if (!Array.isArray(firstTest.targets) || firstTest.targets.join("+") !== "community-mod+second-mod") throw new Error("policy: combined rehearsal should get both names, got " + JSON.stringify(firstTest.targets));
	await settle(1700);
	const nowP1 = dlgP1.querySelector("[data-shadow-update-now]");
	if (!nowP1) throw new Error("policy: update button missing after pass");
	await act(async () => { nowP1.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	await settle(120);
	if (callsCombined.update.length !== 1 || JSON.stringify(callsCombined.update[0]) !== JSON.stringify(["community-mod", "second-mod"])) {
		throw new Error("policy: update should run once with both names, got " + JSON.stringify(callsCombined.update));
	}
	await closeDialog(rootP1);
	// 切换策略 → 持久化到宿主
	await pickPolicy(rootP1, "full");
	if (callsCombined.set.length !== 1 || callsCombined.set[0].rehearsal !== "full") throw new Error("policy: setUpdateConfig should persist full, got " + JSON.stringify(callsCombined.set));
	// B. full：整份依赖集一起预演（options.mode=full，轮询 __full__）
	await act(async () => { rootP1.querySelector("[data-batch-rehearse]").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	await settle(60);
	const dlgP2 = rootP1.querySelector("[data-shadow-update-dialog]");
	if (!dlgP2) throw new Error("policy: full dialog did not open");
	if (dlgP2.getAttribute("data-shadow-update-mode") !== "full") throw new Error("policy: full mode not propagated");
	const fullTest = callsCombined.test[callsCombined.test.length - 1];
	if (fullTest.options === null || fullTest.options.mode !== "full") throw new Error("policy: full rehearsal should pass {mode:'full'}, got " + JSON.stringify(fullTest.options));
	await settle(1700);
	if (!callsCombined.status.includes("__full__")) throw new Error("policy: full rehearsal should poll __full__, got " + JSON.stringify(callsCombined.status));
	const nowP2 = dlgP2.querySelector("[data-shadow-update-now]");
	if (!nowP2) throw new Error("policy: full update button missing after pass");
	await act(async () => { nowP2.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	await settle(120);
	if (callsCombined.update.length !== 2) throw new Error("policy: full update should run once more, got " + callsCombined.update.length);
	await act(async () => { instanceP1.unmount(); });

	// C. single：逐包独立预演（每个包一次请求 + 轮询各自 key），通过后一起更新
	const { apiPolicy: apiSingle, policyCalls: callsSingle } = makePolicyApi("single");
	const { root: rootP3, instance: instanceP3 } = await openPolicyRoot(apiSingle);
	await act(async () => { rootP3.querySelector("[data-batch-rehearse]").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	await settle(60);
	const dlgP3 = rootP3.querySelector("[data-shadow-update-dialog]");
	if (!dlgP3) throw new Error("policy: single dialog did not open");
	if (dlgP3.getAttribute("data-shadow-update-mode") !== "single") throw new Error("policy: single mode not propagated");
	await settle(3600);
	if (callsSingle.test.length !== 2) throw new Error("policy: single mode should rehearse each package once, got " + callsSingle.test.length);
	if (!callsSingle.test.every((item) => typeof item.targets === "string")) throw new Error("policy: single mode must send one package name per request, got " + JSON.stringify(callsSingle.test));
	if (!callsSingle.status.includes("community-mod") || !callsSingle.status.includes("second-mod")) throw new Error("policy: single mode should poll each package key, got " + JSON.stringify(callsSingle.status));
	const nowP3 = dlgP3.querySelector("[data-shadow-update-now]");
	if (!nowP3) throw new Error("policy: single mode update button missing after both passed");
	await act(async () => { nowP3.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	await settle(120);
	if (callsSingle.update.length !== 1 || JSON.stringify(callsSingle.update[0]) !== JSON.stringify(["community-mod", "second-mod"])) {
		throw new Error("policy: single mode should update both passed packages, got " + JSON.stringify(callsSingle.update));
	}
	await act(async () => { instanceP3.unmount(); });

	// D. single 部分失败：只更新通过的包，失败项进「部分预演失败」态
	const { apiPolicy: apiPartial, policyCalls: callsPartial } = makePolicyApi("single", {
		status: (key) => key === "second-mod"
			? { state: "fail", packageName: key, ms: 900, port: 33091, reason: "peer mismatch", logTail: "", steps: [{ phase: "install", ok: false, ms: 500, detail: "peer mismatch" }], phase: "install" }
			: passResult(key)
	});
	const { root: rootP4, instance: instanceP4 } = await openPolicyRoot(apiPartial);
	await act(async () => { rootP4.querySelector("[data-batch-rehearse]").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	await settle(3600);
	const dlgP4 = rootP4.querySelector("[data-shadow-update-dialog]");
	if (!dlgP4) throw new Error("policy: partial dialog missing");
	const partialBtn = dlgP4.querySelector("[data-shadow-update-partial]");
	if (!partialBtn) throw new Error("policy: partial state should offer updating the passed packages");
	if (!dlgP4.textContent.includes("peer mismatch")) throw new Error("policy: partial state should show the failed package reason");
	await act(async () => { partialBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	await settle(120);
	// 单包走 updateOne → updateBrowser；关键：失败包（second-mod）不能进更新列表
	if (callsPartial.browser.length !== 1 || JSON.stringify(callsPartial.browser[0]) !== JSON.stringify(["community-mod"])) {
		throw new Error("policy: partial update must only update the passed package, got browser=" + JSON.stringify(callsPartial.browser) + " update=" + JSON.stringify(callsPartial.update));
	}
	if (callsPartial.update.length !== 0) throw new Error("policy: partial single-target update must not go through batch update, got " + JSON.stringify(callsPartial.update));
	if (!rootP4.textContent.includes("shadowUpdateDone")) throw new Error("policy: partial update should finish");
	await act(async () => { instanceP4.unmount(); });

	// E. 1.2.5（P1-9 / C10）：组合预演混入 link:/workspace: 包 —— 宿主跳过本地依赖并判 pass，
	// 状态 targets 仍含全部请求名、spec 末尾带「（已跳过本地依赖：local-mod）」。客户端不得再判过期。
	const localEntry = {
		entryId: "e8", configId: "local-mod", moduleName: "local-mod", packageName: "local-mod",
		description: "本地依赖", necessity: "optional", enabled: true, phase: "active", error: null,
		protected: false, protectionReason: null, archived: false, origin: "user",
		installedVersion: "1.0.0", latestVersion: "1.1.0", updateSource: "本地路径", needsUpdate: true, managed: true
	};
	const entriesC10 = [...entriesPolicy, localEntry];
	const skippedSpec = "community-mod@2.1.0 + second-mod@2.1.0（已跳过本地依赖：local-mod）";
	const allC10 = ["community-mod", "second-mod", "local-mod"];
	const openC10 = async (statusResult) => {
		const made = makePolicyApi("combined", { status: (key) => ({ ...passResult(key), ...statusResult }) }, entriesC10);
		const opened = await openPolicyRoot(made.apiPolicy);
		await act(async () => { opened.root.querySelector("[data-batch-rehearse]").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
		await settle(1700);
		const dialog = opened.root.querySelector("[data-shadow-update-dialog]");
		if (!dialog) throw new Error("C10: dialog missing");
		return { ...opened, dialog, calls: made.policyCalls };
	};
	// E1：旧宿主 targets 仍列全部请求名（含被跳过的本地包），spec 带跳过后缀
	const c10Targets = await openC10({ spec: skippedSpec, targets: allC10 });
	if (!c10Targets.dialog.querySelector("[data-shadow-update-now]")) throw new Error("C10: old-host targets + skipped suffix should be accepted (now button missing)");
	if (c10Targets.dialog.textContent.includes("shadowUpdateStaleSpec")) throw new Error("C10: stale spec label should not appear for skipped local dep");
	await act(async () => { c10Targets.instance.unmount(); });
	// E2：1.2.5 宿主给出 covered（实际覆盖集，被跳过的本地包不在其中）—— 跳过后缀仍应兜底通过
	const c10Covered = await openC10({ covered: ["community-mod", "second-mod"], spec: skippedSpec });
	if (!c10Covered.dialog.querySelector("[data-shadow-update-now]")) throw new Error("C10: covered field + skipped suffix should be accepted");
	await act(async () => { c10Covered.instance.unmount(); });
	// E3：1.2.5 宿主 targets 改为实际覆盖集（不含本地包），spec 带跳过后缀
	const c10NewTargets = await openC10({ targets: ["community-mod", "second-mod"], spec: skippedSpec });
	if (!c10NewTargets.dialog.querySelector("[data-shadow-update-now]")) throw new Error("C10: new-host covered targets + skipped suffix should be accepted");
	await act(async () => { c10NewTargets.instance.unmount(); });

	// F. 1.2.5（P2-2 C12 / P1-8）：single 中途失败早停 + 剩余包标注跳过 + 仅更新已通过项
	{
		const { apiPolicy: apiStop, policyCalls: callsStop } = makePolicyApi("single", {
			status: (key) => key === "second-mod"
				? { state: "fail", packageName: key, ms: 900, reason: "peer mismatch", logTail: "", steps: [], phase: "install" }
				: passResult(key)
		}, entriesC10);
		const { root: rootP6, instance: instanceP6 } = await openPolicyRoot(apiStop);
		await act(async () => { rootP6.querySelector("[data-batch-rehearse]").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
		await settle(3300);
		const dlgP6 = rootP6.querySelector("[data-shadow-update-dialog]");
		if (!dlgP6) throw new Error("C12: dialog missing");
		if (callsStop.test.length !== 2) throw new Error("C12: single should stop early after community-mod pass + second-mod fail, got test calls " + JSON.stringify(callsStop.test));
		if (callsStop.test.some((item) => item.targets === "local-mod")) throw new Error("C12: remaining packages must not be rehearsed after a failure");
		if (!dlgP6.textContent.includes("shadowUpdateSkippedAfterFailure")) throw new Error("C12: skipped remaining packages should be labelled");
		const partialP6 = dlgP6.querySelector("[data-shadow-update-partial]");
		if (!partialP6) throw new Error("C12: partial button missing");
		await act(async () => { partialP6.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
		await settle(120);
		if (callsStop.browser.length !== 1 || JSON.stringify(callsStop.browser[0]) !== JSON.stringify(["community-mod"])) {
			throw new Error("C12: only the passed package should be updated, got " + JSON.stringify(callsStop.browser));
		}
		await act(async () => { instanceP6.unmount(); });
	}

	// G. 1.2.5（P2-2 C12）：single 策略下批量 >20 个包 → 自动改走 full 并提示
	{
		const manyEntries = Array.from({ length: 21 }, (_, i) => ({
			entryId: "mx" + i, configId: "mod-" + i, moduleName: "mod-" + i, packageName: "mod-" + i,
			description: "批量包 " + i, necessity: "optional", enabled: true, phase: "active", error: null,
			protected: false, protectionReason: null, archived: false, origin: "user",
			installedVersion: "1.0.0", latestVersion: "1.1.0", updateSource: "官方源 (npm)", needsUpdate: true, managed: true
		}));
		const { apiPolicy: apiMany, policyCalls: callsMany } = makePolicyApi("single", {}, manyEntries);
		const { root: rootP7, instance: instanceP7 } = await openPolicyRoot(apiMany);
		await act(async () => { rootP7.querySelector("[data-batch-rehearse]").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
		await settle(80);
		const dlgP7 = rootP7.querySelector("[data-shadow-update-dialog]");
		if (!dlgP7) throw new Error("C12: dialog missing for 21 packages");
		if (dlgP7.getAttribute("data-shadow-update-mode") !== "full") throw new Error("C12: >20 packages in single mode should switch to full, got " + dlgP7.getAttribute("data-shadow-update-mode"));
		if (!rootP7.textContent.includes("batchShadowSingleTooMany")) throw new Error("C12: switching to full should explain why");
		const lastMany = callsMany.test[callsMany.test.length - 1];
		if (!lastMany || lastMany.options === null || lastMany.options.mode !== "full") throw new Error("C12: switched full rehearsal should pass {mode:'full'}, got " + JSON.stringify(lastMany));
		await act(async () => { instanceP7.unmount(); });
	}
	console.log("RESULT: PASS - 1.1.7 rehearsal policy: batch rehearse-first (no direct update), combined/full/single modes + partial pass updates only passed packages");
} catch (error) {
	policyError = error;
	console.error("POLICY ERROR:", error && error.stack ? error.stack : error);
	process.exitCode = 1;
}

// ---- 7b. 窄面板布局（2026-12-10）：面板宽 600 → 行折成「摘要整行 + 徽章行 + 按键行」
// 背景（真机实测）：半屏 + 缩放 / 小窗时面板内容宽掉到 540 左右，旧布局里右侧按键列是
// flex:none + nowrap ⇒ 摘要列被压到 0（中文一字一行、单行 897px 高），最后几枚按键溢出到
// section 的 overflow:hidden 之外（市场详情/配置整枚消失）。
let narrowLayoutError = null;
try {
	if (!Number.isInteger(NARROW_PANEL_WIDTH) || NARROW_PANEL_WIDTH <= 0) throw new Error(`NARROW_PANEL_WIDTH 导出缺失/非法：${NARROW_PANEL_WIDTH}`);
	if (typeof WIDE_ROW_LAYOUT !== "object" || WIDE_ROW_LAYOUT === null) throw new Error("WIDE_ROW_LAYOUT 未导出");
	if (typeof NARROW_ROW_LAYOUT !== "object" || NARROW_ROW_LAYOUT === null) throw new Error("NARROW_ROW_LAYOUT 未导出");
	const wide = WIDE_ROW_LAYOUT;
	const narrow = NARROW_ROW_LAYOUT;
	if (wide.row.flexWrap !== "nowrap") throw new Error("宽布局下插件行不该换行");
	if (wide.main.flex !== "1 1 auto") throw new Error(`宽布局摘要列应为 flex:1 1 auto，实为 ${wide.main.flex}`);
	if (wide.main.minWidth !== 240) throw new Error(`宽布局摘要列必须有 240px 保底（否则面板 800~880 一段会被压成竖条），实为 ${wide.main.minWidth}`);
	if (wide.side.flex !== "0 1 auto" || wide.side.minWidth !== 0) throw new Error("宽布局右侧按键列必须可收缩（面板不够宽时在列内折行，而不是撑破行）");
	if (wide.side.maxWidth !== "100%") throw new Error("宽布局右侧按键列要限制 maxWidth 100%");
	if (wide.actions.flexWrap !== "wrap" || wide.badges.flexWrap !== "wrap") throw new Error("宽布局按键行/徽章行也要允许折行（配合可收缩的按键列）");
	if (wide.status.width !== 86) throw new Error(`宽布局状态列应为 86px，实为 ${wide.status.width}`);
	if (narrow.row.flexWrap !== "wrap") throw new Error("窄布局下插件行必须允许换行");
	if (narrow.main.flex !== "1 1 200px") throw new Error(`窄布局摘要列必须有 200px 基准宽（否则又被压成 0），实为 ${narrow.main.flex}`);
	if (narrow.side.flex !== "0 1 100%" || narrow.side.maxWidth !== "100%") throw new Error("窄布局右侧按键列必须独占一整行（flex-basis 100%）");
	if (narrow.status.width !== 64) throw new Error(`窄布局状态列应让到 64px，实为 ${narrow.status.width}`);
	if (narrow.badges.justifyContent !== "flex-end") throw new Error("窄布局徽章/开关行应右对齐");
	if (narrow.actions.justifyContent !== "flex-end") throw new Error("窄布局操作键行应右对齐（跟随开关列，避免孤零零的 🔒 飘在左侧）");
	if (narrow.badges.flexWrap !== "wrap" || narrow.actions.flexWrap !== "wrap") throw new Error("窄布局按键行必须能换行，否则依旧溢出被裁");
	console.log(`RESULT: PASS - narrow panel layout mapping (breakpoint ${NARROW_PANEL_WIDTH}px, wide 仍单行/摘要保底 240px/按键列可收缩折行, narrow 折三段)`);

	// 真渲染：给 bundle 注入一个只会报 600px 的 ResizeObserver，断言它真的切到窄布局并落到 DOM 上
	const rootN = document.createElement("div");
	document.body.appendChild(rootN);
	const instanceN = createRoot(rootN);
	const prevResizeObserver = sandbox.ResizeObserver;
	sandbox.ResizeObserver = class {
		constructor(callback) {
			this.callback = callback;
		}
		observe() {
			this.callback([{ contentRect: { width: 600 } }]);
		}
		disconnect() {}
	};
	await act(async () => {
		instanceN.render(React.createElement(PluginManagerTab, { ...api, t }));
	});
	const panelN = rootN.querySelector("section[data-panel-layout]");
	if (!panelN) throw new Error("面板根节点缺少 data-panel-layout 标记");
	if (panelN.getAttribute("data-panel-layout") !== "narrow") throw new Error(`ResizeObserver 报 600px 时应切窄布局，实为 ${panelN.getAttribute("data-panel-layout")}`);
	// 行只在分组展开时才渲染：点开第一个分区头（fixture 的 e1 落在「引擎内置组件」区）
	await act(async () => {
		const sectionHeaderN = Array.from(rootN.querySelectorAll("header")).find((h) => h.textContent.startsWith("necessity"));
		if (sectionHeaderN) sectionHeaderN.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
	});
	// 1.3.2（mod 卡片）：卡片表层（data-mod-card-head）用 layout.row（窄=可换行 / 宽=单行）渲染；
	// 折叠菜单里的子条目行（data-entry-row-flex）同样用 layout.row，展开后才存在 —— 先展开第一张卡的折叠菜单。
	const cardHeadN = rootN.querySelector("[data-mod-card-head]");
	if (!cardHeadN || cardHeadN.style.flexWrap !== "wrap") throw new Error("窄布局下卡片表层行没有换行");
	const firstToggleN = rootN.querySelector("[data-mod-card-toggle]");
	if (firstToggleN) {
		await act(async () => { firstToggleN.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	}
	const rowFlexN = rootN.querySelector("[data-entry-row-flex]");
	if (!rowFlexN || rowFlexN.style.flexWrap !== "wrap") throw new Error("窄布局下插件行没有换行");
	const sideN = rootN.querySelector("[data-mod-card-side]") ?? rootN.querySelector("[data-entry-row-side]");
	if (!sideN || sideN.style.flexBasis !== "100%") throw new Error("窄布局下右侧按键列没有独占一行");
	await act(async () => {
		instanceN.unmount();
	});
	sandbox.ResizeObserver = prevResizeObserver;
	// 负对照：没有 ResizeObserver（jsdom 缺省 / 老浏览器）时必须退回宽布局
	const panelWide = document.querySelector("#root section[data-panel-layout]");
	if (!panelWide || panelWide.getAttribute("data-panel-layout") !== "wide") throw new Error("无 ResizeObserver 时应退回宽布局");
	console.log("RESULT: PASS - narrow layout renders at 600px panel (fake ResizeObserver) + wide fallback control");
} catch (error) {
	narrowLayoutError = error;
	console.error("NARROW LAYOUT ERROR:", error && error.stack ? error.stack : error);
	process.exitCode = 1;
}

if (!renderError && !failError && !marketError && !marketError2 && !marketFallbackShapeError && !configCardsError && !officialError && !impactError && !originSectionError && !marketError3 && !selfUpdateError && !progressiveError && !marketJumpError && !marketAltError && !marketFallbackError && !shadowUpdateError && !policyError && !narrowLayoutError) {
	console.log("ALL RENDER TESTS PASSED");
}
