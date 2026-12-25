#!/usr/bin/env node
import {profile as ddProfile, inProfile} from "./dd13-fixture.mjs";
/**
 * test-dshmarket-search.mjs — dshmarket 公共目录搜索（1.3.0 B/D）离线测试。
 * 覆盖：解析（中英描述/作者/星级/日期）、中文关键词与分页、精确包名合并、
 *       抓取缓存（注入 fetchImpl，不访问网络）/失败降级/坏 JSON、非法输入。
 * 用法：node test/test-dshmarket-search.mjs
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	parseDshmarketIndex,
	searchDshmarket,
	mergeDshmarketExactHit,
	fetchDshmarketCatalog,
	resetDshmarketCache
} from "../lib/dshmarket-search.mjs";
import { PluginManagerPro } from "../lib/index.js";

let passed = 0;
let failed = 0;
function ok(name, condition, detail = "") {
	if (condition) { passed += 1; console.log(`PASS  ${name}`); }
	else { failed += 1; console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`); }
}

const DOC = {
	format: 1,
	title: { en: "Test catalog", zh: "测试目录" },
	plugins: [
		{
			name: "dsh-drydock",
			title: "nonentity303/dsh-drydock",
			description: { en: "Dock for DSH: recover and repair.", zh: "DSH 引擎船坞：熄火能靠岸，坏了能修。" },
			homepage: "https://github.com/nonentity303/dsh-drydock",
			repository: { url: "https://github.com/nonentity303/dsh-drydock" },
			metadata: { category: "tools", keywords: ["dock"], labels: [], sortKeys: { github_stars: 12, downloads_30d: 100 } },
			versions: [{ version: "1.2.6", publishTimestamp: 1798000000 }]
		},
		{
			name: "dsh-plan-note",
			title: "0-0-user/dsh-plan-note",
			description: { en: "Inline annotations for DSH plan review.", zh: "给 DSH 计划评审加选区批注。" },
			metadata: { category: "workflow", keywords: [], labels: [], sortKeys: { github_stars: 3, downloads_30d: 1720 } },
			versions: [{ version: "0.1.2", publishTimestamp: 1784000000 }]
		},
		{
			name: "@scope/other-tool",
			title: "weird",
			description: { en: "Browser automation helper." },
			metadata: { sortKeys: {} },
			versions: [{ version: "1.0.0", publishTimestamp: 1784000000 }]
		}
	]
};

// ---- 解析 ----
const parsed = parseDshmarketIndex(DOC);
ok("parse：返回 items/meta", Array.isArray(parsed.items) && parsed.meta?.total === 3, JSON.stringify(parsed.meta));
ok("parse：条目形状与 npm 搜索同形（无 {zh,en} 对象）",
	parsed.items.every((i) => typeof i.name === "string" && typeof i.description === "string" && typeof i.npm === "string" && typeof i.stars === "number" || i.stars === null));
const ship = parsed.items.find((i) => i.name === "dsh-drydock");
ok("parse：name/version/description(zh)", ship?.version === "1.2.6" && ship?.description.includes("引擎船坞"), JSON.stringify(ship));
ok("parse：publisher=title owner，stars/keywords/日期",
	ship?.publisher === "nonentity303" && ship?.stars === 12 && ship?.keywords?.[0] === "dock" && /^\d{4}-\d{2}-\d{2}$/.test(ship?.updatedAt ?? ""));
ok("parse：repository=https://…", ship?.repository === "https://github.com/nonentity303/dsh-drydock");
const other = parsed.items.find((i) => i.name === "@scope/other-tool");
ok("parse：无斜杠 title → publisher 退回 npm scope，无 zh → en 描述，缺 sortKeys → stars=null",
	other?.publisher === "@scope" && other?.description === "Browser automation helper." && other?.stars === null);
ok("parse：lang=en 取英文描述", parseDshmarketIndex(DOC, { lang: "en" }).items[0].description.includes("Dock for DSH"));
let threw = false;
try { parseDshmarketIndex("{bad json"); } catch { threw = true; }
ok("parse：坏 JSON 抛错（由 fetch 层转 ok:false）", threw);
threw = false;
try { parseDshmarketIndex({ format: 99, plugins: [] }); } catch { threw = true; }
ok("parse：format≠1 抛错", threw);
threw = false;
try { parseDshmarketIndex({ format: 1 }); } catch { threw = true; }
ok("parse：缺 plugins 抛错", threw);

// ---- 搜索 ----
const hit = searchDshmarket(parsed.items, "dsh-drydock");
ok("search：精确包名命中且排第一", hit.total === 1 && hit.items[0]?.name === "dsh-drydock", JSON.stringify(hit.total));
const zh = searchDshmarket(parsed.items, "批注");
ok("search：中文关键词命中 zh 描述", zh.total === 1 && zh.items[0]?.name === "dsh-plan-note", JSON.stringify(zh.total));
const multi = searchDshmarket(parsed.items, "DSH 计划");
ok("search：多 token AND", multi.total >= 1 && multi.items.every((i) => i.name === "dsh-plan-note"));
const none = searchDshmarket(parsed.items, "zzz-no-such-plugin");
ok("search：零命中 total=0，调用方据此降级 npm", none.total === 0 && none.items.length === 0 && none.hasMore === false);
const page1 = searchDshmarket(parsed.items, "dsh", { from: 0, size: 1 });
const page2 = searchDshmarket(parsed.items, "dsh", { from: 1, size: 1 });
ok("search：分页 from/size + hasMore + total", page1.items.length === 1 && page1.hasMore === true && page2.items.length === 1 && page2.hasMore === false && page1.total === 2, `p1=${page1.items.length}/${page1.hasMore} p2=${page2.items.length}/${page2.hasMore} total=${page1.total}`);
ok("search：空查询返回空（客户端不发）", searchDshmarket(parsed.items, "   ").total === 0);

// ---- 精确包名合并 ----
const exactNewer = { name: "dsh-drydock", version: "1.3.0", updatedAt: "2026-12-24", description: "npm 描述", publisher: null, npm: "dsh-drydock", repository: null, homepage: null, keywords: [], stars: null };
const sameName = mergeDshmarketExactHit(hit.items, exactNewer, 20);
ok("merge：同名只对齐 npm 版本/时间（保留目录的 stars/中文描述）",
	sameName.added === false && sameName.items[0].version === "1.3.0" && sameName.items[0].updatedAt === "2026-12-24" && sameName.items[0].stars === 12 && sameName.items[0].description.includes("引擎船坞"));
const added = mergeDshmarketExactHit(zeroItems(), exactNewer, 20);
function zeroItems() { return []; }
ok("merge：目录没收录的新包 → 放首位 + added=true", added.added === true && added.items[0]?.name === "dsh-drydock");
const trimmed = mergeDshmarketExactHit([{ name: "a" }, { name: "b" }], { name: "z" }, 2);
ok("merge：截图 size 上限", trimmed.items.length === 2 && trimmed.items[0].name === "z");

// ---- fetch + 缓存（注入 fetchImpl，不联网）----
let calls = 0;
const fetchOnce = async (url) => {
	calls += 1;
	if (url !== "https://dshmarket.com/index.json") throw new Error("unexpected url " + url);
	return { ok: true, status: 200, text: async () => JSON.stringify(DOC) };
};
resetDshmarketCache();
const first = await fetchDshmarketCatalog({ fetchImpl: fetchOnce, cachePath: null, timeoutMs: 2000 });
ok("fetch：首次成功 ok=true fromCache=false", first.ok === true && first.fromCache === false && first.items.length === 3 && calls === 1, JSON.stringify(first).slice(0, 120));
const second = await fetchDshmarketCatalog({ fetchImpl: fetchOnce, cachePath: null, timeoutMs: 2000 });
ok("fetch：二次命中内存缓存（不再打网络）", second.ok === true && second.fromCache === "memory" && calls === 1, `calls=${calls}`);

resetDshmarketCache();
let failCalls = 0;
const failFetch = async () => { failCalls += 1; throw new Error("network down"); };
const failed1 = await fetchDshmarketCatalog({ fetchImpl: failFetch, cachePath: null, timeoutMs: 2000 });
const failed2 = await fetchDshmarketCatalog({ fetchImpl: failFetch, cachePath: null, timeoutMs: 2000 });
ok("fetch：网络失败 → ok:false 不抛，且失败缓存内不重复打网络", failed1.ok === false && String(failed1.error).includes("dshmarket 目录请求失败") && failed2.ok === false && failCalls === 1, `failCalls=${failCalls}`);

resetDshmarketCache();
const badJson = await fetchDshmarketCatalog({ fetchImpl: async () => ({ ok: true, status: 200, text: async () => "{not json" }), cachePath: null, timeoutMs: 2000 });
ok("fetch：坏 JSON → ok:false，不抛", badJson.ok === false && String(badJson.error).includes("解析失败"), JSON.stringify(badJson));
resetDshmarketCache();
const badStatus = await fetchDshmarketCatalog({ fetchImpl: async () => ({ ok: false, status: 503, text: async () => "" }), cachePath: null, timeoutMs: 2000 });
ok("fetch：HTTP 非 2xx → ok:false", badStatus.ok === false && String(badStatus.error).includes("503"), JSON.stringify(badStatus));
resetDshmarketCache();
const timeout = await fetchDshmarketCatalog({ fetchImpl: async () => { const e = new Error("timed out"); e.name = "TimeoutError"; throw e; }, cachePath: null, timeoutMs: 2000 });
ok("fetch：TimeoutError → ok:false 且文案说明超时", timeout.ok === false && String(timeout.error).includes("超时"), JSON.stringify(timeout));

// ---- 1.3.0 真机回归（2026-12-24 17:54）：0.3 宿主加载插件后会包装 globalThis.fetch。
// 旧实现「加载后 fetch 被替换就自动关 dshmarket」在真机恒真 → marketSearch 永远悄悄退回 npm。
// 现在只认显式 env；这里模拟「import 之后 fetch 被替换」并断言 host 仍走 dshmarket 目录。
{
	const dir = ddProfile("dm-host-");
	writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "dm-host-test", private: true, dependencies: {} }, null, 2) + "\n", "utf8");
	const ctx = {
		loader: { ctx: { baseUrl: pathToFileURL(dir + "/").href }, entries: () => [], resolve: () => undefined },
		on: () => {},
		inject: (servs, okCb, failCb) => { if (typeof failCb === "function") failCb(); },
		logger: { info: () => {} },
		reflect: { provide: () => {} }
	};
	const svc = new PluginManagerPro(inProfile(ctx), { protectedEntries: [], settleTimeoutMs: 200 });
	svc.sources = [{ name: "test", url: "https://registry.npmjs.org", enabled: true, official: true, type: "registry" }];
	resetDshmarketCache();
	const realFetch = globalThis.fetch;
	const urls = [];
	globalThis.fetch = async (input) => {
		const url = typeof input === "string" ? input : input?.url ?? String(input);
		urls.push(url);
		if (url.includes("dshmarket.com/index.json")) return { ok: true, status: 200, text: async () => JSON.stringify(DOC) };
		throw new Error("unexpected fetch " + url);
	};
	try {
		const r = await svc.marketSearch("DSH 计划", { from: 0, size: 5 });
		ok("host：globalThis.fetch 被替换后仍走 dshmarket 目录（source=dshmarket-index）", r.source === "dshmarket-index", `source=${r.source} notice=${r.notice}`);
		ok("host：目录命中后保留 ★ 数", r.items[0]?.name === "dsh-plan-note" && r.items[0]?.stars === 3, JSON.stringify(r.items[0]).slice(0, 200));
		ok("host：目录命中后不再打 npm（fetch 桩只允许 dshmarket 目录）", urls.every((u) => u.includes("dshmarket.com/index.json")), urls.join(","));
	} catch (error) {
		ok("host：marketSearch 不应抛错", false, String(error?.stack ?? error));
	} finally {
		globalThis.fetch = realFetch;
		resetDshmarketCache();
		try { rmSync(dir, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
	}
}

console.log(`\n${failed === 0 ? "PASS" : "FAIL"} ${passed} / ${passed + failed}`);
process.exit(failed === 0 ? 0 : 1);
