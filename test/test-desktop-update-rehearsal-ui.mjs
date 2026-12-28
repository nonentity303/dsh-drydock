#!/usr/bin/env node
// test/test-desktop-update-rehearsal-ui.mjs — 1.3.2-rc.2（delegated 预演）：桌面委托页「预演并更新」的客户端渲染与交互
// （jsdom，真实打包产物 lib/client.js）。
// 覆盖：
//   1) 「预演并更新」按钮 → 打开隔离预演对话框（ShadowUpdateDialog）→ 先调 modShadowTest("pkg", null)；
//      预演通过前 api.update 一次都不调；通过后出现「立即更新」→ 点击才 api.update(["pkg"]) → 成功反馈；
//   2) 预演失败 → 不出现「立即更新」/ 不调 api.update；失败原因可见，给重试按钮；
//   3) 预演 RPC 缺失 → 明说不可用（delegatedRehearsalUnavailable），不打开对话框、不调 api.update（禁止静默直更）；
//   4) 预演通过但 host 侧闸门拒绝（update 条目 failed，message 未通过隔离预演）→ 弹窗显示错误、面板显示错误反馈，
//      不显示「已更新」。
// 用法：node test/test-desktop-update-rehearsal-ui.mjs（先 node build.mjs）
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import { JSDOM } from "jsdom";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react-dom/test-utils";

const require = createRequire(import.meta.url);
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div><div id='root2'></div><div id='root3'></div><div id='root4'></div></body></html>", { url: "http://127.0.0.1:3080/" });
global.window = dom.window;
global.document = dom.window.document;
Object.defineProperty(global, "navigator", { value: dom.window.navigator, configurable: true });
global.HTMLElement = dom.window.HTMLElement;
global.Node = dom.window.Node;
global.getComputedStyle = dom.window.getComputedStyle;
global.CSS = dom.window.CSS;
global.IS_REACT_ACT_ENVIRONMENT = true;

let handoff = null;
const sandbox = {
	window: {
		__ModuleLoader__: { load: (h) => { handoff = h; } },
		navigator: { language: "zh-CN" },
		localStorage: dom.window.localStorage,
		addEventListener: dom.window.addEventListener.bind(dom.window),
		removeEventListener: dom.window.removeEventListener.bind(dom.window)
	},
	console,
	URL,
	setTimeout,
	clearTimeout,
	setInterval,
	clearInterval
};
vm.createContext(sandbox);
if (!existsSync("lib/client.js")) {
	console.error("[错误] 缺 lib/client.js：先跑 `node build.mjs`（或直接 `npm test`，会先构建）。");
	process.exit(1);
}
vm.runInContext(readFileSync("lib/client.js", "utf8"), sandbox, { filename: "lib/client.js" });
if (!handoff) throw new Error("bundle did not register");
const exportsObj = handoff.factory((id) => require(id));
const { PluginManagerProPage } = exportsObj;
if (typeof PluginManagerProPage !== "function") throw new Error("no PluginManagerProPage export");

let checks = 0;
function ok(condition, message) {
	checks += 1;
	if (!condition) throw new Error(message);
}
const t = (k) => k;
const flush = async () => { await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
const find = (rootEl, sel) => rootEl.querySelector(sel);

const delegatedPolicy = {
	mode: "delegated", adapter: "official-desktop", code: "ok", reason: "桌面形态：已委托官方插件管理器",
	probe: { phase: "ok", full: true, fastMs: 2, fingerprint: "abc123", version: "0.3.0-rc.5" },
	values: { packages: "on", rescue: "on", console: "auto" },
	source: { packages: "default", rescue: "default", console: "default" },
	issues: [],
	capabilities: {
		local: { allow: false, code: "desktop", reason: "桌面形态不直接改 profile" },
		repair: { allow: true, code: "ok", reason: "桌面安全救援委托给官方插件管理器" },
		service: { allow: false, code: "desktop", reason: "桌面形态不拉启动器服务" },
		rescueConsole: { allow: false, code: "desktop", reason: "" },
		packages: { allow: false, code: "later", reason: "" },
		delegate: { allow: true, code: "ok", reason: "启停/更新/卸载委托给官方插件管理器" },
		quarantine: { allow: true, code: "ok", reason: "委托给官方插件管理器" },
		selfUpdate: { allow: true, code: "ok", reason: "桌面自更新委托给官方插件管理器" },
		market: { allow: false, code: "later", reason: "" },
		scenarios: { allow: false, code: "later", reason: "" }
	}
};
const baseEntries = [
	{ entryId: "e-user-a", configId: "alpha", moduleName: "alpha-plugin", packageName: "alpha-plugin", description: "", necessity: "optional", enabled: true, phase: "active", error: null, protected: false, protectionReason: null, archived: false, origin: "user", section: "user", source: "npm", sourceOverride: null, installedVersion: "1.0.0", latestVersion: "1.2.0", updateSource: "官方源", updateSourceTrust: "authoritative", updateDegraded: false, updateReason: null, needsUpdate: true, managed: true }
];
function makeSnapshot(entries) {
	return { profileName: "desktop", hostForm: "desktop", policy: delegatedPolicy, entries, sources: [], official: null, lastRefresh: null };
}
const shadowPassFor = (packageName) => ({
	packageName, state: "pass", ok: true, phase: "cleanup", ms: 4200, port: 33091, profile: "shadow-test",
	spec: `${packageName}@1.2.0`, targets: [packageName], reason: null, logTail: "",
	startedAt: "t0", finishedAt: "t1", steps: []
});
const shadowFailFor = (packageName, reason) => ({ ...shadowPassFor(packageName), state: "fail", ok: false, phase: "install", reason });

/** 极简委托页 API 工厂：可切换预演结果 / 关掉预演 RPC / 注入 update 的返回形状。 */
function makeApi({ shadowMode = "pass", breakShadowRpc = false, updateOverride = null } = {}) {
	const calls = { shadowTest: [], shadowStatus: 0, update: [] };
	let current = makeSnapshot(baseEntries.map((e) => ({ ...e })));
	const api = {
		list: async () => current,
		refresh: async () => current,
		setEnabled: async () => ({ items: [], snapshot: current }),
		update: async (names) => {
			calls.update.push(names);
			if (typeof updateOverride === "function") return updateOverride(names, current);
			const next = current.entries.map((e) => (names.includes(e.packageName) ? { ...e, installedVersion: e.latestVersion ?? e.installedVersion, needsUpdate: false } : e));
			current = makeSnapshot(next);
			return { items: names.map((n) => ({ packageName: n, status: "updated", message: "已更新。" })), snapshot: current };
		},
		modShadowTest: async (packageName, options) => {
			calls.shadowTest.push([packageName, options]);
			return shadowMode === "pass" ? shadowPassFor(packageName) : shadowFailFor(packageName, "隔离安装 alpha-plugin@1.2.0 失败：模拟错误");
		},
		modShadowTestStatus: async (packageName) => {
			calls.shadowStatus += 1;
			return shadowMode === "pass" ? shadowPassFor(packageName) : shadowFailFor(packageName, "隔离安装 alpha-plugin@1.2.0 失败：模拟错误");
		}
	};
	if (breakShadowRpc) {
		delete api.modShadowTest;
		delete api.modShadowTestStatus;
	}
	return { api, calls, snapshot: () => current };
}
const click = async (el) => {
	await act(async () => { el.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	await flush();
	await flush();
};

// —— 1. 成功路径：点「预演并更新」→ modShadowTest → 通过后才有「立即更新」→ 才 api.update ——
{
	const { api, calls } = makeApi();
	const rootEl = document.getElementById("root");
	const root = createRoot(rootEl);
	await act(async () => { root.render(React.createElement(PluginManagerProPage, { ...api, t })); });
	await flush();
	const updateBtn = find(rootEl, '[data-delegated-update="alpha-plugin"]');
	ok(updateBtn !== null, "可更新的包应出现「预演并更新」按钮");
	ok(updateBtn.textContent === "updateWithShadow", `按钮文案应为 updateWithShadow（预演并更新），实际 ${updateBtn.textContent}`);
	ok(find(rootEl, "[data-shadow-update-dialog]") === null, "初始不应有预演对话框");

	await click(updateBtn);
	ok(find(rootEl, "[data-shadow-update-dialog]") !== null, "点「预演并更新」应先打开隔离预演对话框");
	ok(calls.shadowTest.length === 1 && calls.shadowTest[0][0] === "alpha-plugin" && calls.shadowTest[0][1] === null, `应先调用 modShadowTest("alpha-plugin", null)，实际 ${JSON.stringify(calls.shadowTest)}`);
	ok(calls.update.length === 0, "预演通过前 api.update 一次都不能调（禁止静默直更）");
	ok(find(rootEl, "[data-shadow-update-mode-label]")?.textContent === "shadowUpdateModeSingle", "逐包更新应使用 single 模式（与网页版单行一致）");
	const nowBtn = find(rootEl, "[data-shadow-update-now]");
	ok(nowBtn !== null, "预演通过后应出现「立即更新」按钮");

	await click(nowBtn);
	ok(calls.update.length === 1 && JSON.stringify(calls.update[0]) === JSON.stringify(["alpha-plugin"]), `通过后点「立即更新」应调用 update(["alpha-plugin"])，实际 ${JSON.stringify(calls.update)}`);
	ok(find(rootEl, '[data-delegated-update="alpha-plugin"]') === null, "更新完成后不应再显示该包的更新按钮");
	ok((find(rootEl, '[data-delegated-feedback="success"]')?.textContent ?? "").includes("alpha-plugin"), "更新成功后应显示带包名的成功反馈");
	await act(async () => { root.unmount(); });
}

// —— 2. 预演失败：不给「立即更新」、不调 update；原因可见 + 可重试 ——
{
	const { api, calls } = makeApi({ shadowMode: "fail" });
	const rootEl = document.getElementById("root2");
	const root = createRoot(rootEl);
	await act(async () => { root.render(React.createElement(PluginManagerProPage, { ...api, t })); });
	await flush();
	await click(find(rootEl, '[data-delegated-update="alpha-plugin"]'));
	ok(find(rootEl, "[data-shadow-update-dialog]") !== null, "预演失败也要留在对话框里给原因");
	ok(calls.shadowTest.length === 1, "应发起一次 modShadowTest");
	ok(find(rootEl, "[data-shadow-update-now]") === null, "预演失败时绝不能出现「立即更新」按钮");
	ok(calls.update.length === 0, "预演失败时绝不能调用 api.update");
	const reasonEl = find(rootEl, "[data-shadow-update-reason]");
	ok(reasonEl !== null && reasonEl.textContent.includes("模拟错误"), "应显示预演失败原因");
	ok(find(rootEl, "[data-shadow-update-retry]") !== null, "预演失败后应提供重试按钮");
	ok(find(rootEl, '[data-shadow-update-dialog-state]')?.textContent === "selfUpdateTestFailed", "状态应显示预演失败");
	await act(async () => { root.unmount(); });
}

// —— 3. 预演 RPC 缺失：明说不可用，不打开对话框，不调 update ——
{
	const { api, calls } = makeApi({ breakShadowRpc: true });
	const rootEl = document.getElementById("root3");
	const root = createRoot(rootEl);
	await act(async () => { root.render(React.createElement(PluginManagerProPage, { ...api, t })); });
	await flush();
	const updateBtn = find(rootEl, '[data-delegated-update="alpha-plugin"]');
	ok(updateBtn !== null, "RPC 缺失时更新按钮仍应可见（点击给出明确错误）");
	await click(updateBtn);
	ok(find(rootEl, "[data-shadow-update-dialog]") === null, "预演 RPC 缺失时不应假装能打开预演");
	ok(calls.update.length === 0, "预演 RPC 缺失时绝不能退回直接 update");
	const fb = find(rootEl, '[data-delegated-feedback="error"]');
	ok(fb !== null && fb.textContent.includes("delegatedRehearsalUnavailable"), `应显示预演不可用的明确原因，实际 ${fb?.textContent ?? "(无)"}`);
	await act(async () => { root.unmount(); });
}

// —— 4. 预演通过但 host 闸门拒绝：弹窗显示错误、面板错误反馈，不显示已更新 ——
{
	const gateMessage = "未通过隔离预演（通过的是 1.0.0，本次要装的是 1.2.0）：请点「预演并更新」在隔离环境预演通过后再点「立即更新」；drydock 不会跳过预演直接更新。";
	const { api, calls } = makeApi({
		updateOverride: (names, current) => ({ items: names.map((n) => ({ packageName: n, status: "failed", message: gateMessage })), snapshot: current })
	});
	const rootEl = document.getElementById("root4");
	const root = createRoot(rootEl);
	await act(async () => { root.render(React.createElement(PluginManagerProPage, { ...api, t })); });
	await flush();
	await click(find(rootEl, '[data-delegated-update="alpha-plugin"]'));
	const nowBtn = find(rootEl, "[data-shadow-update-now]");
	ok(nowBtn !== null, "预演通过后应出现「立即更新」");
	await click(nowBtn);
	ok(calls.update.length === 1, "应尝试调用一次 api.update（由 host 闸门拒绝）");
	const dialog = find(rootEl, "[data-shadow-update-dialog]");
	ok(dialog !== null && dialog.textContent.includes("未通过隔离预演"), "弹窗应显示 host 返回的拒绝原因");
	ok(find(rootEl, '[data-delegated-feedback="error"]')?.textContent.includes("未通过隔离预演"), "面板应显示错误反馈");
	ok(find(rootEl, '[data-delegated-feedback="success"]') === null, "被 host 闸门拒绝时绝不能显示成功");
	ok(find(rootEl, "[data-shadow-update-now]") === null, "拒绝后不应还有「立即更新」按钮");
	await act(async () => { root.unmount(); });
}

console.log(`DESKTOP UPDATE REHEARSAL UI OK: ${checks} checks`);
