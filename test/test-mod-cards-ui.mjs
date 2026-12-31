// test-mod-cards-ui.mjs — 1.3.2：mod 卡片聚合 / 向下折叠菜单 / 自动折叠 / 卸载预演 UI（jsdom + 真实构建产物 lib/client.js）
// 覆盖用户 2026-12-31 需求：
//   ① 同一 packageName 的多个子包跨分区聚合成一张卡片（dsh-plugin-wallpaper-engine 主包 builtin + 子包 user）
//   ② 卡片表层有「展开详情」按钮；点击向下展开折叠菜单（位于卡片内部、卡片之后）
//   ③ 折叠菜单聚合：自选更新源 select / 卸载按钮 / 摘要 / 子包包名（moduleName）/ 仓库跳转链接
//   ④ 自动折叠：点另一张卡「展开详情」时旧卡自动收起（手风琴，同一时刻最多一张）；开始操作（启停开关/换源/卸载）时自动折叠
//   ⑤ 卸载：UninstallFlow 先在隔离预演（缺 RPC 的旧宿主禁用确认并明示）；running→pass 过程先 running 再 pass；
//      cascade 变化作废旧 pass、需重新预演；预演失败不能确认；预演通过后确认才调用 uninstall
// 用法: node test/test-mod-cards-ui.mjs
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import { JSDOM } from "jsdom";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react-dom/test-utils";

const require = createRequire(import.meta.url);
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://127.0.0.1:3080/" });
global.window = dom.window;
global.document = dom.window.document;
Object.defineProperty(global, "navigator", { value: dom.window.navigator, configurable: true });
global.HTMLElement = dom.window.HTMLElement;
global.Node = dom.window.Node;
global.getComputedStyle = dom.window.getComputedStyle;
global.CSS = dom.window.CSS;

if (!existsSync("lib/client.js")) {
	console.error("缺 lib/client.js：先跑 node build.mjs");
	process.exit(1);
}
let handoff = null;
const sandbox = {
	window: { __ModuleLoader__: { load: (h) => { handoff = h; } }, navigator: { language: "zh-CN" } },
	console, URL, setTimeout, clearTimeout, setInterval, clearInterval
};
vm.createContext(sandbox);
vm.runInContext(readFileSync("lib/client.js", "utf8"), sandbox, { filename: "lib/client.js" });
const exportsObj = handoff.factory((id) => require(id));
const { PluginManagerTab, UninstallFlow } = exportsObj;
if (typeof PluginManagerTab !== "function") throw new Error("no PluginManagerTab export");
if (typeof UninstallFlow !== "function") throw new Error("no UninstallFlow export (需要从 client bundle 导出 UninstallFlow 供测试)");

const failures = [];
const checks = [];
const ok = (cond, label) => { checks.push(label); if (cond) console.log("OK:", label); else { failures.push(label); console.error("FAIL:", label); } };
const settle = async (ms = 30) => {
	await new Promise((resolve) => setTimeout(resolve, ms));
	await act(async () => {});
};
const click = async (node) => {
	await act(async () => { node.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
};
const changeSelect = async (node, value) => {
	await act(async () => {
		Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, "value").set.call(node, value);
		node.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
	});
};

// ---------- 快照：dsh-plugin-wallpaper-engine 主包（builtin）+ 3 个子包（user，散落在「用户」分区）----------
const WALL = "dsh-plugin-wallpaper-engine";
const snapshot = () => ({
	profileName: "web",
	sources: [{ name: "官方源 (npm)", url: "https://registry.npmjs.org", enabled: true, official: true, type: "registry" }],
	entries: [
		{ entryId: "w-main", configId: "wallpaper-engine", moduleName: WALL, packageName: WALL, description: "壁纸引擎主包：把 Windows 壁纸渲染到聊天背景", necessity: "recommended", enabled: true, phase: "active", error: null, protected: false, protectionReason: null, archived: false, origin: "builtin", section: "builtin", source: "npm", sourceOverride: null, installedVersion: "1.5.6", latestVersion: "1.5.6", updateSource: "官方源 (npm)", needsUpdate: false, managed: false, repositoryUrl: "git+https://github.com/elysia395/dsh-wallpaper-engine.git" },
		{ entryId: "w-fx", configId: "wallpaper-engine-fx", moduleName: "dsh-plugin-wallpaper-engine-fx", packageName: WALL, description: "点击拖尾效果", necessity: "optional", enabled: true, phase: "active", error: null, protected: false, protectionReason: null, archived: false, origin: "user", section: "user", source: "npm", sourceOverride: null, installedVersion: "1.5.6", latestVersion: "1.5.6", updateSource: "官方源 (npm)", needsUpdate: false, managed: true },
		{ entryId: "w-parallax", configId: "wallpaper-engine-parallax", moduleName: "dsh-plugin-wallpaper-engine-parallax", packageName: WALL, description: "视差效果", necessity: "optional", enabled: false, phase: null, error: null, protected: false, protectionReason: null, archived: false, origin: "user", section: "user", source: "npm", sourceOverride: null, installedVersion: "1.5.6", latestVersion: "1.5.6", updateSource: "官方源 (npm)", needsUpdate: false, managed: true },
		{ entryId: "solo", configId: "free-search", moduleName: "dsh-free-search", packageName: "dsh-free-search", description: "联网搜索插件", necessity: "optional", enabled: true, phase: "active", error: null, protected: false, protectionReason: null, archived: false, origin: "user", section: "user", source: "npm", sourceOverride: null, installedVersion: "1.7.9", latestVersion: "1.8.0", updateSource: "官方源 (npm)", needsUpdate: true, managed: true, repositoryUrl: "https://github.com/nonentity303/dsh-free-search" }
	]
});
const makeApi = (over = {}) => {
	const calls = { setEnabled: [], setSourceOverride: [], uninstallPreview: [], uninstall: [], rehearse: [], rehearseStatus: [] };
	const api = {
		list: async () => snapshot(),
		refresh: async () => snapshot(),
		setEnabled: async (entryId, enabled) => { calls.setEnabled.push([entryId, enabled]); return { enabled, items: [{ entryId, status: "changed", message: null }], snapshot: snapshot() }; },
		update: async (names) => ({ items: names.map((n) => ({ packageName: n, status: "updated", message: "ok" })), snapshot: snapshot() }),
		setSourceOverride: async (packageName, source) => { calls.setSourceOverride.push([packageName, source]); return snapshot(); },
		uninstallPreview: async (names) => { calls.uninstallPreview.push(names); return { packages: [{ packageName: names[0], spec: "1.5.6", inBundles: false, patchRows: 0, affectedEntries: [], dependents: [], isSelf: false, checks: [], verdict: "safe", verdictReason: "ok", canUninstall: true }] }; },
		uninstall: async (names, options) => { globalThis.__uninstallCount = (globalThis.__uninstallCount ?? 0) + 1; calls.uninstall.push([names, options]); return { items: [{ packageName: names[0], status: "removed", message: "已卸载", verifyOk: true, removedPatchRows: 0, dependentPackages: [], residuals: [], isSelf: false, autostartCleanup: null }], snapshot: snapshot() }; },
		modUninstallRehearse: async (packageName, options) => { calls.rehearse.push([packageName, options]); return { packageName, state: "running", phase: "prepare", steps: [], warnings: [] }; },
		modUninstallRehearseStatus: async (packageName) => { calls.rehearseStatus.push(packageName); return { packageName, state: "pass", ok: true, phase: "cleanup", ms: 10, steps: [{ phase: "prepare", ok: true, ms: 1 }, { phase: "install", ok: true, ms: 1 }, { phase: "uninstall", ok: true, ms: 1 }, { phase: "stop", ok: true, ms: 1 }, { phase: "cleanup", ok: true, ms: 1 }], reason: null, warnings: [] }; },
		...over
	};
	return { api, calls };
};
const t = (k) => k; // 文案键直接当文本（不依赖 i18n 表成品内容）
/** 展开全部分区（分区头默认只开 core；测试夹具没有 core 条目时要先点开 builtin/user 分区头）。 */
const expandAllSections = async (container) => {
	for (const header of Array.from(container.querySelectorAll("[data-mod-section-header]"))) {
		const section = header.parentElement;
		if (section && section.querySelector("[data-mod-card]") === null) {
			await act(async () => { header.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
			await settle(5);
		}
	}
	await settle(10);
};

// ============================================================ ① 卡片聚合 + 折叠菜单
{
	const { api, calls } = makeApi();
	const root = createRoot(document.getElementById("root"));
	await act(async () => { root.render(React.createElement(PluginManagerTab, { ...api, t })); });
	await settle();
	const el = document.getElementById("root");
	await expandAllSections(el);
	const cards = Array.from(el.querySelectorAll("[data-mod-card]"));
	ok(cards.length === 2, `4 个 entry（wallpaper 主包 builtin + 2 子包 user + free-search）聚合成 2 张卡（实际 ${cards.length}）`);
	const wall = el.querySelector(`[data-mod-card="${WALL}"]`);
	ok(wall !== null, "wallpaper 卡片按 packageName 聚合存在");
	ok(wall.getAttribute("data-mod-card-section") === "builtin" && wall.getAttribute("data-mod-card-count") === "3", "跨 builtin/user 的 3 个子包归入 builtin 分区的一张卡");
	ok(el.querySelectorAll(`[data-mod-card="${WALL}"]`).length === 1, "wallpaper 卡只出现一次（不因跨分区重复）");
	ok(el.querySelector('[data-mod-card="dsh-free-search"]') !== null, "另一张卡 = dsh-free-search（user 分区）");
	ok(wall.getAttribute("data-mod-card-open") === "false", "默认折叠");
	ok(wall.querySelector("[data-mod-card-menu]") === null, "折叠菜单默认不渲染（向下弹出）");
	const toggle = wall.querySelector("[data-mod-card-toggle]");
	ok(toggle !== null && toggle.getAttribute("aria-expanded") === "false", "卡片表层有「展开详情」按钮（aria-expanded=false）");
	ok(toggle.textContent.includes("modCardExpand"), "按钮文案 = 展开详情");
	ok(wall.querySelector("[data-mod-card-uninstall]") === null && wall.querySelector("[data-mod-card-source]") === null && wall.querySelector("[data-mod-repo-link]") === null, "折叠态表层不出现卸载/更新源/仓库链接");
	ok(wall.querySelector("[data-mod-card-summary]") === null, "折叠态不出现摘要");

	await click(toggle);
	await settle(10);
	ok(wall.getAttribute("data-mod-card-open") === "true" && toggle.getAttribute("aria-expanded") === "true", "点「展开详情」→ 展开（aria-expanded=true）");
	const menu = wall.querySelector("[data-mod-card-menu]");
	ok(menu !== null && wall.contains(menu), "折叠菜单向下弹出在卡片内部（位于卡片表层之后）");
	ok(menu.getAttribute("data-mod-card-menu") === WALL && toggle.getAttribute("aria-controls") === menu.id, "aria-controls 指向菜单 id");
	ok(wall.querySelector("[data-mod-card-summary]") !== null && wall.querySelector("[data-mod-card-summary]").textContent.includes("壁纸引擎主包"), "菜单含摘要");
	const sub = wall.querySelectorAll("[data-mod-subpackage]");
	ok(sub.length === 3, `菜单列出 3 个子包包名（实际 ${sub.length}）`);
	const modules = Array.from(wall.querySelectorAll("[data-mod-subpackage-module]")).map((n) => n.textContent);
	ok(modules.includes(WALL) && modules.includes("dsh-plugin-wallpaper-engine-fx") && modules.includes("dsh-plugin-wallpaper-engine-parallax"), "子包包名（moduleName）完整列出");
	ok(wall.querySelector("[data-mod-card-source]") !== null && wall.querySelector("[data-mod-card-source]").tagName === "SELECT", "菜单含自选更新源 select");
	ok(wall.querySelector("[data-mod-card-uninstall]") !== null && wall.querySelector("[data-mod-card-uninstall]").textContent.includes("rescueUninstall"), "菜单含卸载按钮");
	const repo = wall.querySelector("[data-mod-repo-link]");
	ok(repo !== null && repo.tagName === "A" && repo.getAttribute("href") === "https://github.com/elysia395/dsh-wallpaper-engine.git" && repo.getAttribute("target") === "_blank" && /noopener/.test(repo.getAttribute("rel") ?? ""), "菜单含仓库跳转按钮（git+ 归一 https，新窗口 + noopener）");
	ok(repo.getAttribute("data-mod-repo-kind") === "repository", "仓库链接来源 = 包 repository");

	// ===== ④ 自动折叠（手风琴）：点另一张卡 → 旧的自动收起
	const solo = el.querySelector('[data-mod-card="dsh-free-search"]');
	await click(solo.querySelector("[data-mod-card-toggle]"));
	await settle(10);
	ok(solo.getAttribute("data-mod-card-open") === "true", "点另一张卡 → 新卡展开");
	ok(wall.getAttribute("data-mod-card-open") === "false" && wall.querySelector("[data-mod-card-menu]") === null, "原卡自动折叠（同一时刻最多一张展开）");
	ok(el.querySelectorAll("[data-mod-card-menu]").length === 1, "整页只有一张卡展开");

	// 点同一张卡按钮 = toggle 收起
	await click(solo.querySelector("[data-mod-card-toggle]"));
	await settle(10);
	ok(solo.getAttribute("data-mod-card-open") === "false" && el.querySelectorAll("[data-mod-card-menu]").length === 0, "再点同一张卡 → 收起");

	// ===== 开始操作 → 自动折叠：换源（自选更新源）
	await click(wall.querySelector("[data-mod-card-toggle]"));
	await settle(10);
	ok(wall.getAttribute("data-mod-card-open") === "true", "重新展开 wallpaper 卡");
	await changeSelect(wall.querySelector("[data-mod-card-source]"), "github");
	await settle(10);
	ok(calls.setSourceOverride.length === 1 && calls.setSourceOverride[0][0] === WALL && calls.setSourceOverride[0][1] === "github", "菜单内自选更新源 → setSourceOverride(packageName, github)");
	ok(wall.getAttribute("data-mod-card-open") === "false" && el.querySelectorAll("[data-mod-card-menu]").length === 0, "换源操作开始后自动折叠");

	// ===== 开始操作 → 自动折叠：启停开关（表层）
	await click(wall.querySelector("[data-mod-card-toggle]"));
	await settle(10);
	const mainToggle = Array.from(wall.querySelectorAll("input[type=checkbox]")).find((n) => (n.getAttribute("aria-label") ?? "").includes("wallpaper-engine"));
	ok(mainToggle !== undefined, "卡片表层主条目有启停开关");
	await click(mainToggle);
	await settle(10);
	ok(calls.setEnabled.length === 1 && calls.setEnabled[0][0] === "w-main", "表层开关 → setEnabled(w-main, …)");
	ok(wall.getAttribute("data-mod-card-open") === "false", "启停操作后自动折叠");

	// ===== 开始操作 → 自动折叠：点击卸载（打开 UninstallFlow）
	await click(wall.querySelector("[data-mod-card-toggle]"));
	await settle(10);
	const unBtn = wall.querySelector("[data-mod-card-uninstall]");
	await click(unBtn);
	await settle(10);
	ok(wall.getAttribute("data-mod-card-open") === "false" && el.querySelectorAll("[data-mod-card-menu]").length === 0, "点卸载后自动折叠");
	ok(el.querySelector("[data-uninstall-flow]") !== null, "打开 UninstallFlow 卸载流程");
	ok(calls.uninstallPreview.some((names) => names[0] === WALL), "卸载前先 uninstallPreview(wallpaper)");
	ok(calls.uninstall.length === 0, "未预演通过前绝不调用 uninstall");
	await act(async () => { root.unmount(); });
	await settle(10);
}
console.log("✅ section ①③④ 完成");

// ============================================================ ② 筛选/搜索后自动折叠（jsdom 不投递 React onChange，用「仅看可更新」控件驱动）
{
	const { api } = makeApi();
	const root = createRoot(document.getElementById("root"));
	// embedded=true 才渲染「仅看可更新」按钮；只更新 free-search（needsUpdate=true）
	await act(async () => { root.render(React.createElement(PluginManagerTab, { ...api, t, embedded: true })); });
	await settle();
	const el = document.getElementById("root");
	await expandAllSections(el);
	await click(el.querySelector(`[data-mod-card-toggle="${WALL}"]`));
	await settle(10);
	ok(el.querySelector(`[data-mod-card="${WALL}"]`).getAttribute("data-mod-card-open") === "true", "展开 wallpaper 卡（筛选前）");
	const onlyBtn = Array.from(el.querySelectorAll("button")).find((b) => b.textContent.includes("onlyUpdatable"));
	ok(onlyBtn !== undefined, "找到「仅看可更新」筛选按钮");
	await click(onlyBtn);
	await settle(30);
	const after = Array.from(el.querySelectorAll("[data-mod-card]")).map((n) => n.getAttribute("data-mod-card"));
	ok(after.length === 1 && after[0] === "dsh-free-search", `仅看可更新 → 只剩可更新的 free-search 卡（实际 ${JSON.stringify(after)}）`);
	ok(el.querySelectorAll("[data-mod-card-menu]").length === 0, "筛选条件变化后自动折叠（展开的 wallpaper 卡被过滤掉且菜单收起）");
	// 切回全部 → 卡片恢复，但仍保持折叠
	await click(onlyBtn);
	await settle(30);
	ok(el.querySelector(`[data-mod-card="${WALL}"]`) !== null, "切回全部 → wallpaper 卡恢复");
	ok(el.querySelectorAll("[data-mod-card-menu]").length === 0, "筛选切回后仍保持折叠（不自动弹开）");
	await act(async () => { root.unmount(); });
	await settle(10);
}
console.log("✅ section ② 完成");

// ============================================================ ⑤ 卸载预演（UninstallFlow 单测）
const mkFlow = async (props = {}) => {
	const { api, calls } = makeApi(props.apiOver ?? {});
	const container = document.createElement("div");
	document.body.appendChild(container);
	let doneResult = null;
	const root = createRoot(container);
	await act(async () => {
		root.render(React.createElement(UninstallFlow, {
			packageName: WALL,
			preview: api.uninstallPreview,
			uninstall: api.uninstall,
			rehearse: props.noRehearse ? undefined : (props.rehearse ?? api.modUninstallRehearse),
			rehearseStatus: props.noRehearse ? undefined : (props.rehearseStatus ?? api.modUninstallRehearseStatus),
			t, onDone: (value) => { doneResult = value; }
		}));
	});
	await settle(20);
	return { root, container, calls, api, done: () => doneResult };
};
// 从全页（PluginManagerTab 内）打开卸载流程：卡片折叠菜单的「卸载」→ UninstallFlow（预演/确认/报告）
const openUninstallFromPage = async ({ noRehearse = false, rehearse = null, rehearseStatus = null } = {}) => {
	const { api, calls } = makeApi();
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	await act(async () => {
		root.render(React.createElement(PluginManagerTab, {
			...api,
			uninstallPackages: api.uninstall,
			modUninstallRehearse: noRehearse ? undefined : (rehearse ?? api.modUninstallRehearse),
			modUninstallRehearseStatus: noRehearse ? undefined : (rehearseStatus ?? api.modUninstallRehearseStatus),
			t
		}));
	});
	await settle(20);
	const el = container;
	await expandAllSections(el);
	await click(el.querySelector(`[data-mod-card-toggle="${WALL}"]`));
	await settle(10);
	await click(el.querySelector("[data-mod-card-uninstall]"));
	await settle(20);
	return { root, container: el, calls, api, flow: () => el.querySelector("[data-uninstall-flow]") };
};

// 1) 旧宿主（无预演 RPC）：禁用确认 + 明示不支持，不渲染预演按钮
{
	const flow = await mkFlow({ noRehearse: true });
	const c = flow.container;
	ok(c.querySelector("[data-mod-rehearse-gate='unsupported']") !== null, "旧宿主：gate=unsupported");
	ok(c.querySelector("[data-mod-rehearse-unsupported]") !== null, "旧宿主：明示「当前宿主不支持卸载预演」");
	ok(c.querySelector("[data-mod-rehearse-start]") === null, "旧宿主：不渲染预演按钮");
	const confirm = c.querySelector("[data-uninstall-confirm]");
	ok(confirm !== null && confirm.disabled === true, "旧宿主：确认卸载禁用（绝不静默跳过预演直卸）");
	ok(c.querySelector("[data-mod-rehearse-gate-reason]").textContent.includes("uninstallRehearseUnsupported"), "旧宿主：给出禁用原因");
	await act(async () => { flow.root.unmount(); });
	c.remove();
}

// 2) 正常流程：未预演禁用 → 开始预演（先 running）→ 轮询 pass → 确认启用 → 调用 uninstall
{
	let polls = 0;
	const { api, calls } = makeApi();
	const flow = await mkFlow({
		rehearse: async (packageName, options) => { calls.rehearse.push([packageName, options]); return { packageName, state: "running", phase: "prepare", steps: [], warnings: [] }; },
		rehearseStatus: async (packageName) => {
			polls += 1;
			calls.rehearseStatus.push(packageName);
			if (polls < 1) return { packageName, state: "running", phase: "install", steps: [], warnings: [] };
			return { packageName, state: "pass", ok: true, phase: "cleanup", ms: 5, steps: [{ phase: "prepare", ok: true, ms: 1 }, { phase: "install", ok: true, ms: 1 }, { phase: "uninstall", ok: true, ms: 1 }, { phase: "stop", ok: true, ms: 1 }, { phase: "cleanup", ok: true, ms: 1 }], reason: null, warnings: [] };
		}
	});
	const c = flow.container;
	ok(c.querySelector("[data-mod-rehearse-gate='none']") !== null, "初始 gate=none");
	ok(c.querySelector("[data-uninstall-confirm]").disabled === true, "未预演：确认禁用");
	ok(c.querySelector("[data-mod-rehearse-gate-reason]").textContent.includes("uninstallRehearseNotRun"), "未预演：禁用原因=请先预演");
	const startBtn = c.querySelector("[data-mod-rehearse-start]");
	ok(startBtn !== null && startBtn.textContent.includes("uninstallRehearseStart"), "有「预演卸载」按钮");
	await click(startBtn);
	ok(calls.rehearse.length === 1 && calls.rehearse[0][0] === WALL, "启动预演调 modUninstallRehearse(wallpaper)");
	ok(JSON.stringify(calls.rehearse[0][1]) === JSON.stringify({ cascade: false }), "默认 options={cascade:false}");
	ok(c.querySelector("[data-mod-rehearse='running']") !== null && c.querySelector("[data-mod-rehearse-result='running']") !== null, "预演中：显示 running + 已用秒数");
	ok(c.querySelector("[data-mod-rehearse-start]").disabled === true, "预演中：按钮禁用");
	ok(c.querySelector("[data-uninstall-confirm]").disabled === true, "预演中：确认仍禁用");
	await settle(1700);
	ok(calls.rehearseStatus.length >= 1 && calls.rehearseStatus[0] === WALL, "1.5s 后开始轮询 modUninstallRehearseStatus(wallpaper)");
	ok(c.querySelector("[data-mod-rehearse='pass']") !== null && c.querySelector("[data-mod-rehearse-result='pass']") !== null, "轮询 pass → 显示预演通过");
	ok(c.querySelector("[data-mod-rehearse-gate='pass']") !== null, "gate=pass");
	ok(c.querySelector("[data-uninstall-confirm]").disabled === false, "预演通过后确认启用");
	ok(calls.uninstall.length === 0 && flow.calls.uninstall.length === 0, "仅预演通过、未点确认 → 不调用 uninstall");
	// 查看阶段列表（running 或 fail 时展示；pass 后只剩结果行）
	ok(c.querySelector("[data-mod-rehearse='pass']") !== null, "pass 区块存在");
	await act(async () => { c.querySelector("[data-uninstall-confirm]").click(); });
	await settle(80);
	ok(flow.calls.uninstall.length === 1 && flow.calls.uninstall[0][0][0] === WALL && flow.calls.uninstall[0][1].cascade === false, "确认后调 uninstall([wallpaper], {cascade:false})");
	if (flow.calls.uninstall.length !== 1) console.log("   [debug uninstall]", JSON.stringify(flow.calls.uninstall), c.textContent.slice(-260));
	await act(async () => { flow.root.unmount(); });
	c.remove();
}
// 2b) 经「全部插件」页的卡片菜单打开卸载流程：同样要先预演；预演通过后确认才真正调 uninstallPackages
{
	let passNow = false;
	const opened = await openUninstallFromPage({
		rehearse: async (packageName, options) => { return { packageName, state: "running", phase: "prepare", steps: [], warnings: [] }; },
		rehearseStatus: async (packageName) => ({ packageName, state: "pass", ok: true, phase: "cleanup", ms: 5, steps: [], reason: null, warnings: [] })
	});
	const c = opened.container;
	ok(c.querySelector("[data-uninstall-flow]") !== null, "卡片菜单「卸载」→ 打开 UninstallFlow");
	ok(c.querySelector("[data-mod-card-open='true']") === null, "打开卸载流程后卡片已自动折叠");
	ok(c.querySelector("[data-mod-rehearse-start]") !== null, "新宿主（有 RPC）：显示「预演卸载」按钮");
	ok(c.querySelector("[data-uninstall-confirm]").disabled === true, "未预演：确认禁用");
	await click(c.querySelector("[data-mod-rehearse-start]"));
	await settle(1700);
	ok(c.querySelector("[data-mod-rehearse='pass']") !== null, "经页面打开的卸载流程：预演通过");
	ok(c.querySelector("[data-uninstall-confirm]").disabled === false, "预演通过后确认启用");
	await act(async () => { c.querySelector("[data-uninstall-confirm]").click(); });
	await settle(80);
	ok(opened.calls.uninstall.length === 1 && opened.calls.uninstall[0][0][0] === WALL, "确认后调 uninstallPackages([wallpaper], …)");
	if (opened.calls.uninstall.length !== 1) console.log("   [debug pageUninstall]", JSON.stringify(opened.calls.uninstall), c.textContent.slice(-200));
	await act(async () => { opened.root.unmount(); });
	c.remove();
}

// 3) 预演失败：不能确认 + 显示原因；重试按钮存在
{
	const { api, calls } = makeApi();
	const flow = await mkFlow({
		rehearse: async (packageName) => ({ packageName, state: "fail", ok: false, phase: "uninstall", ms: 3, steps: [{ phase: "uninstall", ok: false, ms: 3, detail: "fail" }], reason: "卸载预演失败：pkg 仍在依赖清单", warnings: [] })
	});
	const c = flow.container;
	await click(c.querySelector("[data-mod-rehearse-start]"));
	await settle(20);
	ok(c.querySelector("[data-mod-rehearse='fail']") !== null && c.querySelector("[data-mod-rehearse-result='fail']") !== null, "预演 fail → 显示失败");
	ok(c.querySelector("[data-mod-rehearse-reason]") !== null && c.querySelector("[data-mod-rehearse-reason]").textContent.includes("仍在依赖清单"), "展示失败原因");
	ok(c.querySelector("[data-uninstall-confirm]").disabled === true, "预演失败：确认禁用");
	ok(c.querySelector("[data-mod-rehearse-start]").textContent.includes("uninstallRehearseRetry"), "有「重试预演」按钮");
	ok(calls.uninstall.length === 0, "预演失败不调用 uninstall");
	await act(async () => { flow.root.unmount(); });
	c.remove();
}

// 4) 预演启动抛错 → fail + 确认禁用
{
	const flow = await mkFlow({ rehearse: async () => { throw new Error("RPC failed"); } });
	const c = flow.container;
	await click(c.querySelector("[data-mod-rehearse-start]"));
	await settle(20);
	ok(c.querySelector("[data-mod-rehearse='fail']") !== null && c.querySelector("[data-mod-rehearse-reason]").textContent.includes("RPC failed"), "启动抛错 → fail + 原因");
	ok(c.querySelector("[data-uninstall-confirm]").disabled === true, "启动抛错：确认禁用");
	await act(async () => { flow.root.unmount(); });
	c.remove();
}

// 5) 级联选项变化 → 旧 pass 作废、需重新预演（重新预演时带 cascade:true）
{
	let statusCalls = 0;
	const flow = await mkFlow({
		apiOver: {
			uninstallPreview: async (names) => ({ packages: [{ packageName: names[0], spec: "1.5.6", inBundles: false, patchRows: 0, affectedEntries: [], dependents: [{ packageName: "dep-pkg", type: "dependencies", spec: "^1.0.0" }], isSelf: false, checks: [], verdict: "caution", verdictReason: "有依赖", canUninstall: true }] })
		},
		rehearseStatus: async (packageName) => { statusCalls += 1; return { packageName, state: "pass", ok: true, phase: "cleanup", steps: [], warnings: [] }; }
	});
	const c = flow.container;
	await click(c.querySelector("[data-mod-rehearse-start]"));
	await settle(1700);
	ok(c.querySelector("[data-mod-rehearse-gate='pass']") !== null, "默认（不级联）预演通过");
	const cascade = c.querySelector("[data-uninstall-cascade]");
	ok(cascade !== null, "有级联复选框（dependents>0）");
	await act(async () => { cascade.click(); });
	await settle(20);
	ok(c.querySelector("[data-mod-rehearse-gate='none']") !== null, "勾选级联 → 旧 pass 作废（gate 回到 none）");
	ok(c.querySelector("[data-uninstall-confirm]").disabled === true, "级联变化后必须重新预演才能确认");
	const before = flow.calls.rehearse.length;
	await click(c.querySelector("[data-mod-rehearse-start]"));
	await settle(1700);
	ok(flow.calls.rehearse.length === before + 1 && JSON.stringify(flow.calls.rehearse.at(-1)[1]) === JSON.stringify({ cascade: true }), "重新预演带 {cascade:true}");
	ok(c.querySelector("[data-mod-rehearse-gate='pass']") !== null, "级联预演通过 → 可确认");
	await act(async () => { flow.root.unmount(); });
	c.remove();
}

console.log(`\n${failures.length === 0 ? "PASS" : "FAIL"} ${checks.length - failures.length} / ${checks.length}`);
if (failures.length > 0) { console.error("失败项：\n - " + failures.join("\n - ")); process.exit(1); }
process.exit(0);
