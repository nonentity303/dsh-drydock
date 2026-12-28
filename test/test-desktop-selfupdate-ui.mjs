#!/usr/bin/env node
// test/test-desktop-selfupdate-ui.mjs — 1.3.2-rc.2（B4）：桌面 delegated 主页面的管理器自更新（jsdom，真实打包产物 lib/client.js）。
// 只跑构建产物，不 spawn、不触网。覆盖：
//   1) delegated + selfUpdate 能力允许时，主页显示自更新卡片（pending 版本、canApply=true 时出现「预演并更新…」入口）；
//   2) 点入口打开 SelfUpdateDialog → 自动隔离预演通过后出现「安装并重启」；文案走 selfUpdateInstallHintDelegated（不再写死桌面不能自更新）；
//   3) 点「安装并重启」→ selfUpdatePrepare() → selfUpdateDecide("now") → 显示宿主返回的 message，并 reload；
//   4) canApply=false（无官方委托/被关闭）→ 不出现入口，只显示 selfUpdateDesktopOnly 文案；
//   5) selfUpdate 能力不允许 → 不显示自更新卡片；
//   6) 无 pending 时给「检查自身更新」+「预演当前版本」入口。
// 用法：node test/test-desktop-selfupdate-ui.mjs（先 node build.mjs）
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

// ---- 委托策略（rc.2：selfUpdate 开放）----
const baseCaps = {
	local: { allow: false, code: "desktop", reason: "" },
	repair: { allow: true, code: "ok", reason: "" },
	service: { allow: false, code: "desktop", reason: "" },
	rescueConsole: { allow: false, code: "desktop", reason: "" },
	packages: { allow: false, code: "later", reason: "" },
	delegate: { allow: true, code: "ok", reason: "" },
	quarantine: { allow: true, code: "ok", reason: "" },
	selfUpdate: { allow: true, code: "ok", reason: "桌面自更新委托给官方插件管理器" },
	market: { allow: false, code: "later", reason: "" },
	scenarios: { allow: false, code: "later", reason: "" }
};
const delegatedPolicy = {
	mode: "delegated", adapter: "official-desktop", code: "ok", reason: "桌面形态：已委托官方插件管理器",
	probe: { phase: "ok", full: true, fastMs: 2, fingerprint: "abc123", version: "0.3.0-rc.5" },
	values: { packages: "on", rescue: "on", console: "auto" },
	source: { packages: "default", rescue: "default", console: "default" },
	issues: [],
	capabilities: baseCaps
};
function makeSnapshot(policy) {
	return { profileName: "desktop", hostForm: "desktop", policy: policy ?? delegatedPolicy, entries: [], sources: [], official: null, lastRefresh: null };
}

const pendingSelf = {
	ok: true, message: "", currentVersion: "1.3.2-rc.1", channel: "latest", form: "desktop", canApply: true, prompt: "", receipt: null,
	pending: { currentVersion: "1.3.2-rc.1", targetVersion: "1.3.2-rc.2", channel: "latest", phase: "pending", decision: null, stagedFile: null, source: "registry", fetchedAt: null }
};
const passed = {
	state: "pass", ok: true, phase: "done", ms: 20200, port: 33090, profile: "shadow-x", spec: "dsh-drydock@1.3.2-rc.2",
	reason: null, logTail: "", startedAt: "2026-12-28T00:00:00.000Z", finishedAt: "2026-12-28T00:00:20.000Z",
	steps: [
		{ phase: "prepare", ok: true, ms: 20, detail: "" },
		{ phase: "install", ok: true, ms: 1600, detail: "" },
		{ phase: "start", ok: true, ms: 14900, detail: "" },
		{ phase: "ready", ok: true, ms: 0, detail: "" },
		{ phase: "stop", ok: true, ms: 200, detail: "" },
		{ phase: "cleanup", ok: true, ms: 400, detail: "" }
	]
};

// ---- 1) 自更新卡片 + 入口 ----
const calls = { list: 0, prepare: 0, decide: [], test: 0, testStatus: 0 };
let statusImpl = async () => pendingSelf;
let decideImpl = async () => ({ ok: true, message: "已通过官方插件管理器更新 drydock（1.3.2-rc.2）。", currentVersion: "1.3.2-rc.2", channel: "latest", form: "desktop", canApply: true, pending: null, prompt: "", receipt: null });
const api = {
	list: async () => { calls.list += 1; return makeSnapshot(); },
	refresh: async () => makeSnapshot(),
	selfUpdateStatus: async () => statusImpl(),
	selfUpdatePrepare: async () => { calls.prepare += 1; return { ok: true, message: "已暂存。", currentVersion: "1.3.2-rc.1", channel: "latest", form: "desktop", canApply: true, pending: pendingSelf.pending, prompt: "", receipt: null }; },
	selfUpdateDecide: async (decision) => { calls.decide.push(decision); return decideImpl(decision); },
	selfUpdateTest: async () => { calls.test += 1; return passed; },
	selfUpdateTestStatus: async () => { calls.testStatus += 1; return passed; }
};
const rootEl = document.getElementById("root");
const root = createRoot(rootEl);
await act(async () => { root.render(React.createElement(PluginManagerProPage, { ...api, t })); });
await flush();
ok(rootEl.querySelector('[data-drydock-delegated="1"]') !== null, "delegated 主页面应渲染");
const banner = rootEl.querySelector('[data-self-update-banner="1"]');
ok(banner !== null, "delegated + selfUpdate 允许时应显示自更新卡片");
ok(banner.textContent.includes("1.3.2-rc.1") && banner.textContent.includes("1.3.2-rc.2"), "卡片应显示 pending 的当前 → 目标版本");
ok(banner.textContent.includes("selfUpdateTitle"), "卡片应有管理器自身标题文案");
const openBtn = rootEl.querySelector('[data-open-self-update-dialog="1"]');
ok(openBtn !== null, "canApply=true 时应有打开自更新弹窗的入口（不再写死「桌面不能自更新」）");
ok(banner.textContent.includes("selfUpdateRunDialog"), "pending 时入口文案为「预演并更新…」");

// ---- 2) 打开弹窗 → 自动预演通过 → 出现安装按钮（委托提示文案）----
await act(async () => { openBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
await flush();
await flush();
const dialog = rootEl.querySelector('[data-self-update-dialog]');
ok(dialog !== null, "点入口应打开 SelfUpdateDialog");
ok(calls.test === 1, `打开弹窗应自动调用一次 selfUpdateTest（实际 ${calls.test}）`);
const installBtn = dialog.querySelector('[data-self-update-install]');
ok(installBtn !== null, "canApply=true + 预演通过 + 有 pending 时应出现「安装并重启」按钮");
const hint = dialog.querySelector('[data-self-update-install-hint]');
ok(hint !== null && hint.textContent.includes("selfUpdateInstallHintDelegated"), "delegated 下应使用 selfUpdateInstallHintDelegated（官方插件管理器更新说明）");

// ---- 3) 安装 → prepare → decide("now") → 显示 message + reload ----
const listBefore = calls.list;
await act(async () => { installBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
await flush();
await flush();
ok(calls.prepare === 1, `点安装应先调用 selfUpdatePrepare 一次（实际 ${calls.prepare}）`);
ok(JSON.stringify(calls.decide) === JSON.stringify(["now"]), `随后应调用 selfUpdateDecide("now")（实际 ${JSON.stringify(calls.decide)}）`);
ok(rootEl.textContent.includes("已通过官方插件管理器更新 drydock（1.3.2-rc.2）。"), "安装完成后应显示宿主返回的 message");
ok(calls.list > listBefore, "安装完成后应 reload 列表（onAfterInstall → reload）");
// 1.3.2-rc.2（reviewer）：成功后 banner 必须立刻刷新 —— 不再显示旧 pending /「预演并更新…」
const bannerAfter = rootEl.querySelector('[data-self-update-banner="1"]');
ok(bannerAfter !== null, "安装成功后自更新卡片仍在");
ok(!bannerAfter.textContent.includes("selfUpdateRunDialog"), "安装成功后 banner 不应再显示「预演并更新…」（旧 pending 入口）");
ok(!bannerAfter.textContent.includes("1.3.2-rc.1 → 1.3.2-rc.2"), "安装成功后 banner 不应再显示旧的 1.3.2-rc.1 → 1.3.2-rc.2 pending 行");
ok(bannerAfter.textContent.includes("selfUpdateUpToDate") && bannerAfter.textContent.includes("1.3.2-rc.2"), "安装成功后 banner 应显示已是最新（新版本 1.3.2-rc.2）");
ok(bannerAfter.textContent.includes("selfUpdateCheck") && bannerAfter.textContent.includes("selfUpdatePretest"), "安装成功后 banner 回到「检查自身更新 / 预演当前版本」入口");

// ---- 4) canApply=false → 只有提示，没有入口 ----
const root2El = document.getElementById("root2");
const root2 = createRoot(root2El);
statusImpl = async () => ({ ...pendingSelf, canApply: false, form: "desktop" });
await act(async () => { root2.render(React.createElement(PluginManagerProPage, { ...api, t })); });
await flush();
const banner2 = root2El.querySelector('[data-self-update-banner="1"]');
ok(banner2 !== null, "canApply=false 时仍应显示自更新状态卡片");
ok(banner2.textContent.includes("selfUpdateDesktopOnly"), "canApply=false 时应显示无法在应用内安装的说明");
ok(root2El.querySelector('[data-open-self-update-dialog="1"]') === null, "canApply=false 时不应出现自更新弹窗入口");

// ---- 5) selfUpdate 能力不允许 → 不显示卡片 ----
const root3El = document.getElementById("root3");
const root3 = createRoot(root3El);
statusImpl = async () => pendingSelf;
const policyOff = { ...delegatedPolicy, capabilities: { ...baseCaps, selfUpdate: { allow: false, code: "off", reason: "selfUpdate=off" } } };
await act(async () => { root3.render(React.createElement(PluginManagerProPage, { ...api, list: async () => makeSnapshot(policyOff), t })); });
await flush();
ok(root3El.querySelector('[data-drydock-delegated="1"]') !== null, "selfUpdate 关闭时仍走委托主页面");
ok(root3El.querySelector('[data-self-update-banner="1"]') === null, "selfUpdate 能力不允许时不应显示自更新卡片");
ok(root3El.querySelector('[data-open-self-update-dialog="1"]') === null, "selfUpdate 能力不允许时不应出现自更新入口");

// ---- 6) 无 pending → 检查自身更新 + 预演当前版本 ----
const root4El = document.getElementById("root4");
const root4 = createRoot(root4El);
statusImpl = async () => ({ ...pendingSelf, canApply: true, pending: null, message: "", currentVersion: "1.3.2-rc.1" });
await act(async () => { root4.render(React.createElement(PluginManagerProPage, { ...api, t })); });
await flush();
const banner4 = root4El.querySelector('[data-self-update-banner="1"]');
ok(banner4 !== null, "无 pending 时仍应显示自更新卡片");
ok(banner4.textContent.includes("selfUpdateCheck") && banner4.textContent.includes("selfUpdatePretest"), "无 pending 时应给「检查自身更新」与「预演当前版本」");
ok(root4El.querySelector('[data-open-self-update-dialog="1"]') !== null, "预演当前版本入口应可打开自更新弹窗");

await act(async () => { root.unmount(); root2.unmount(); root3.unmount(); root4.unmount(); });
console.log(`DESKTOP SELFUPDATE UI OK: ${checks} checks`);
