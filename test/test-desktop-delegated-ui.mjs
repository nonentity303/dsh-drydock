#!/usr/bin/env node
// test/test-desktop-delegated-ui.mjs — 1.3.2（P7）：桌面「官方委托」模式的客户端渲染与交互（jsdom，真实打包产物 lib/client.js）。
// 只跑构建产物，不 spawn、不触网。覆盖：
//   1) delegated 快照下 PluginManagerProPage 走委托主页面：默认「插件列表」页签，只列 origin==="user" 的包；
//      出现「插件列表 / 官方可选包 / 操作与场景」三个页签，不出现市场/维护页签；切页前不提前渲染另两个面板；
//   2) 条目启停按钮 → api.setEnabled(entryId, !enabled)；
//   3) 只有 needsUpdate === true 的包才出现「预演并更新」按钮 → 先 modShadowTest（隔离预演对话框）→
//      通过后才出现「立即更新」→ api.update([packageName])；预演通过前不得调 update；
//   4) 卸载先走 UninstallFlow 的离线预览 → 确认后才调 api.uninstallPackages([pkg], { cascade }) → 完成后 reload；
//   5) 「检查更新」→ api.refresh()；
//   6) 右侧栏 RescueDockPanel 在 delegated 模式下渲染救援面板（诊断/启动前自检/卸载清单），1.3.2-rc.2 起放开
//      安全救援动作（隔离失败条目 repairHarness / 重启指引 restartHarness / 安全修复 fixProfile），仍隐藏自动隔离、下载目录；
//   7) 没有官方 manager（read-only 'manager'）时 PluginManagerProPage 仍走只读策略视图，不渲染委托面板。
// 用法：node test/test-desktop-delegated-ui.mjs（先 node build.mjs）
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import { JSDOM } from "jsdom";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react-dom/test-utils";

const require = createRequire(import.meta.url);
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div><div id='root2'></div><div id='root3'></div><div id='root4'></div><div id='root5'></div></body></html>", { url: "http://127.0.0.1:3080/" });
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
const { PluginManagerProPage, RescueDockPanel } = exportsObj;
if (typeof PluginManagerProPage !== "function") throw new Error("no PluginManagerProPage export");
if (typeof RescueDockPanel !== "function") throw new Error("no RescueDockPanel export");

let checks = 0;
function ok(condition, message) {
	checks += 1;
	if (!condition) throw new Error(message);
}
const t = (k) => k;
const flush = async () => { await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };

// ---- 快照与策略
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
	{ entryId: "e-user-a", configId: "alpha", moduleName: "alpha-plugin", packageName: "alpha-plugin", description: "", necessity: "optional", enabled: true, phase: "active", error: null, protected: false, protectionReason: null, archived: false, origin: "user", section: "user", source: "npm", sourceOverride: null, installedVersion: "1.0.0", latestVersion: "1.2.0", updateSource: "官方源", updateSourceTrust: "authoritative", updateDegraded: false, updateReason: null, needsUpdate: true, managed: true },
	{ entryId: "e-user-b", configId: "beta", moduleName: "beta-plugin", packageName: "beta-plugin", description: "", necessity: "optional", enabled: false, phase: null, error: null, protected: false, protectionReason: null, archived: false, origin: "user", section: "user", source: "npm", sourceOverride: null, installedVersion: "1.0.0", latestVersion: "1.0.0", updateSource: "官方源", updateSourceTrust: "authoritative", updateDegraded: false, updateReason: null, needsUpdate: false, managed: true },
	{ entryId: "e-user-c", configId: "gamma", moduleName: "gamma-plugin", packageName: "gamma-plugin", description: "", necessity: "optional", enabled: true, phase: "active", error: null, protected: false, protectionReason: null, archived: false, origin: "user", section: "user", source: "npm", sourceOverride: null, installedVersion: "0.1.0", latestVersion: null, updateSource: null, updateSourceTrust: null, updateDegraded: false, updateReason: "network", needsUpdate: null, managed: true },
	{ entryId: "e-builtin", configId: "agent", moduleName: "@deepseek-ai/dsh-agent", packageName: "@deepseek-ai/dsh-agent", description: "", necessity: "core", enabled: true, phase: "active", error: null, protected: true, protectionReason: "必需", archived: false, origin: "builtin", section: "core", source: "builtin", sourceOverride: null, installedVersion: "0.3.0-rc.5", latestVersion: "0.4.0", updateSource: "官方源", updateSourceTrust: "authoritative", updateDegraded: false, updateReason: null, needsUpdate: true, managed: false }
];
function makeSnapshot(entriesMut, policy) {
	return { profileName: "desktop", hostForm: "desktop", policy: policy ?? delegatedPolicy, entries: entriesMut ?? baseEntries, sources: [], official: null, lastRefresh: { at: 1, durationMs: 1200, budgetMs: 90000, aborted: false, checked: 4, total: 4 } };
}
function find(rootEl, sel) { return rootEl.querySelector(sel); }
function btnByText(rootEl, text) { return Array.from(rootEl.querySelectorAll("button")).find((b) => b.textContent.includes(text)) ?? null; }

// ---- 1) 委托主页面
let current = makeSnapshot();
const calls = { list: 0, setEnabled: [], update: [], refresh: 0, uninstallPreview: [], uninstall: [], uninstallRehearse: [], uninstallRehearseStatus: [], getUpdateConfig: 0, repair: 0, restart: 0, fixProfile: 0, verifyProfile: 0, shadowTest: [], shadowStatus: 0 };
const shadowPassFor = (packageName) => ({
	packageName, state: "pass", ok: true, phase: "cleanup", ms: 4200, port: 33091, profile: "shadow-test",
	spec: `${packageName}@1.2.0`, targets: [packageName], reason: null, logTail: "",
	startedAt: null, finishedAt: null, steps: []
});
const api = {
	list: async () => { calls.list += 1; return current; },
	policyStatus: async () => delegatedPolicy,
	getUpdateConfig: async () => { calls.getUpdateConfig += 1; return { rehearsal: "combined" }; },
	refresh: async () => { calls.refresh += 1; return current; },
	setEnabled: async (entryId, enabled) => {
		calls.setEnabled.push([entryId, enabled]);
		const next = current.entries.map((e) => (e.entryId === entryId ? { ...e, enabled, phase: enabled ? "active" : null } : e));
		current = makeSnapshot(next);
		return { enabled, items: [{ entryId, status: "changed", message: null }], snapshot: current };
	},
	update: async (names) => {
		calls.update.push(names);
		const next = current.entries.map((e) => (names.includes(e.packageName) ? { ...e, installedVersion: e.latestVersion ?? e.installedVersion, needsUpdate: false } : e));
		current = makeSnapshot(next);
		return { items: names.map((n) => ({ packageName: n, status: "updated", message: "已更新。" })), snapshot: current };
	},
	// 1.3.2-rc.2（delegated 预演）：桌面委托页的「预演并更新」先调 modShadowTest，通过后才 api.update。
	modShadowTest: async (packageName, options) => {
		calls.shadowTest.push([packageName, options]);
		return shadowPassFor(packageName);
	},
	modShadowTestStatus: async (packageName) => {
		calls.shadowStatus += 1;
		return shadowPassFor(packageName);
	},
	uninstallPreview: async (names) => {
		calls.uninstallPreview.push(names);
		return { packages: names.map((n) => ({ packageName: n, spec: "file:/x.tgz", canUninstall: true, verdict: "safe", verdictReason: "仅影响该插件自身", affectedEntries: [{ configId: n }], inBundles: false, patchRows: 0, checks: [], dependents: [], isSelf: false })) };
	},
	uninstallPackages: async (names, options) => {
		calls.uninstall.push([names, options]);
		current = makeSnapshot(current.entries.filter((e) => !names.includes(e.packageName)));
		return { items: names.map((n) => ({ packageName: n, status: "removed", message: `已由官方插件管理器卸载 ${n}。`, verifyOk: true, removedPatchRows: 0, dependentPackages: [], residuals: [], isSelf: false, autostartCleanup: null })), snapshot: current };
	},
	// 1.3.2：卸载预演（用户要求「预演通过才允许确认卸载」）。委托页若宿主没有这两个 RPC（旧桌面宿主）会走 unsupported 分支。
	modUninstallRehearse: async (packageName, options) => {
		calls.uninstallRehearse.push([packageName, options]);
		return { packageName, state: "pass", ok: true, phase: "cleanup", ms: 50, reason: null, logTail: "", steps: [], warnings: [] };
	},
	modUninstallRehearseStatus: async (packageName) => {
		calls.uninstallRehearseStatus.push(packageName);
		return { packageName, state: "pass", ok: true, phase: "cleanup", ms: 50, reason: null, logTail: "", steps: [], warnings: [] };
	},
	diagnose: async () => ({ issues: [] }),
	verifyProfile: async () => { calls.verifyProfile += 1; return { ok: true, issues: [] }; },
	getRescueConfig: async () => ({ autoQuarantine: false }),
	getDownloadConfig: async () => ({ dir: null }),
	quarantine: async (ids) => ({ items: ids.map((entryId) => ({ entryId, status: "disabled", message: null })), snapshot: current }),
	// 1.3.2-rc.2：委托安全救援的三个 host 方法桩（客户端只按返回形状渲染）
	repairHarness: async () => {
		calls.repair += 1;
		return { actions: [{ action: "disable-entry", detail: "alpha：已由官方插件管理器停用（委托）" }], restartCommand: "请从系统托盘退出后重新打开 DSH 桌面版", snapshot: current };
	},
	restartHarness: async () => {
		calls.restart += 1;
		return { accepted: false, message: "桌面应用由 DSH 托管：请从系统托盘退出后重新打开 DSH 桌面版（drydock 不会结束或拉起 Electron）。" };
	},
	fixProfile: async () => {
		calls.fixProfile += 1;
		return { ok: true, actions: [{ action: "disable-bundle", detail: "bad-bundle：已停用（官方委托）" }], message: "安全修复完成" };
	}
};

const rootEl = document.getElementById("root");
const root = createRoot(rootEl);
await act(async () => { root.render(React.createElement(PluginManagerProPage, { ...api, t })); });
await flush();
ok(find(rootEl, '[data-drydock-delegated="1"]') !== null, "delegated 模式必须渲染委托主页面");
const text = rootEl.textContent;
ok(text.includes("alpha-plugin") && text.includes("beta-plugin") && text.includes("gamma-plugin"), "委托页应列出用户安装的插件包");
ok(!text.includes("dsh-agent"), "委托页不应列出 builtin 条目");
ok(find(rootEl, '[data-delegated-tab="list"]') !== null && find(rootEl, '[data-delegated-tab="official"]') !== null && find(rootEl, '[data-delegated-tab="ops"]') !== null, "委托页应出现插件列表 / 官方可选包 / 操作与场景三个页签");
ok(text.includes("delegatedTabPlugins") && text.includes("delegatedTabOfficial") && text.includes("delegatedTabOps"), "三个页签应使用 i18n 文案");
ok(find(rootEl, '[data-delegated-tab="market"]') === null && !text.includes("tabMarket") && !text.includes("tabMaintenance"), "委托页不应出现市场/维护页签");
ok(find(rootEl, '[data-delegated-official-panel="1"]') === null && find(rootEl, '[data-delegated-ops-panel="1"]') === null, "默认插件列表页签下不应提前渲染官方可选包 / 操作与场景面板");
ok(find(rootEl, '[data-delegated-update="alpha-plugin"]') !== null, "可更新的包应出现更新按钮");
ok(find(rootEl, '[data-delegated-update="beta-plugin"]') === null, "已是最新的包不应出现更新按钮");
ok(find(rootEl, '[data-delegated-update="gamma-plugin"]') === null, "版本未知（needsUpdate=null）的包不应出现更新按钮");
ok(find(rootEl, '[data-delegated-toggle="e-user-a"]') !== null && find(rootEl, '[data-delegated-toggle="e-user-b"]') !== null, "每个用户条目应有启停按钮");

// ---- 2) 启停 → api.setEnabled(entryId, !enabled)
await act(async () => { find(rootEl, '[data-delegated-toggle="e-user-b"]').dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
await flush();
ok(calls.setEnabled.length === 1 && calls.setEnabled[0][0] === "e-user-b" && calls.setEnabled[0][1] === true, `启停应调用 setEnabled("e-user-b", true)，实际 ${JSON.stringify(calls.setEnabled)}`);
ok(find(rootEl, '[data-delegated-toggle="e-user-b"]').textContent.includes("delegatedDisable"), "启停成功后按钮应切换为停用");

// ---- 3) 预演并更新 → 先 modShadowTest，通过后才 api.update([packageName])
ok(find(rootEl, '[data-shadow-update-dialog]') === null, "初始不应有预演对话框");
await act(async () => { find(rootEl, '[data-delegated-update="alpha-plugin"]').dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
await flush();
ok(find(rootEl, '[data-shadow-update-dialog]') !== null, "点「预演并更新」应先打开隔离预演对话框");
ok(calls.shadowTest.length === 1 && calls.shadowTest[0][0] === "alpha-plugin" && calls.shadowTest[0][1] === null, `应先调用 modShadowTest("alpha-plugin", null)，实际 ${JSON.stringify(calls.shadowTest)}`);
ok(calls.update.length === 0, "预演通过前不得调用 api.update（禁止静默直更）");
const updateNowBtn = find(rootEl, '[data-shadow-update-now]');
ok(updateNowBtn !== null, "预演通过后应出现「立即更新」按钮");
await act(async () => { updateNowBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
await flush();
ok(calls.update.length === 1 && JSON.stringify(calls.update[0]) === JSON.stringify(["alpha-plugin"]), `更新应调用 update(["alpha-plugin"])，实际 ${JSON.stringify(calls.update)}`);
ok(find(rootEl, '[data-delegated-update="alpha-plugin"]') === null, "更新完成后不应再显示该包的更新按钮");
ok((find(rootEl, '[data-delegated-feedback="success"]')?.textContent ?? "").includes("alpha-plugin"), "更新成功后应显示成功反馈（带包名）");
// 关闭预演对话框（完成态关闭按钮文案 selfUpdateClose）
const closeShadowBtn = Array.from(rootEl.querySelectorAll('[data-shadow-update-dialog] button')).find((b) => b.textContent === "selfUpdateClose");
ok(closeShadowBtn !== undefined, "预演完成态应有「关闭」按钮");
await act(async () => { closeShadowBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
await flush();
ok(find(rootEl, '[data-shadow-update-dialog]') === null, "点关闭后预演对话框应收起");

// ---- 4) 检查更新 → api.refresh()
const refreshBtn = find(rootEl, '[data-delegated-refresh="true"]');
ok(refreshBtn !== null, "委托页应有检查更新按钮");
await act(async () => { refreshBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
await flush();
ok(calls.refresh === 1, `检查更新应调用 refresh() 一次，实际 ${calls.refresh}`);

// ---- 5) 卸载：预览 → 确认 → uninstallPackages([pkg], {cascade}) → 完成 → reload
const before = calls.list;
await act(async () => { find(rootEl, '[data-delegated-uninstall="beta-plugin"]').dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
await flush();
ok(calls.uninstallPreview.length === 1 && JSON.stringify(calls.uninstallPreview[0]) === JSON.stringify(["beta-plugin"]), `卸载前应先预览 beta-plugin，实际 ${JSON.stringify(calls.uninstallPreview)}`);
ok(find(rootEl, '[data-uninstall-flow="1"]') !== null, "应渲染 UninstallFlow 预览卡片");
ok(calls.uninstall.length === 0, "仅点开预览时不得直接调用 uninstallPackages");
// UninstallFlow 的确认按钮文案是 t("uninstallConfirm")；用文本定位，避免依赖按钮顺序
// 1.3.2：确认卸载前必须先「预演卸载」并通过 —— 未预演时按钮禁用；预演走 modUninstallRehearse(packageName, {cascade})。
const confirmBefore = rootEl.querySelector('[data-uninstall-flow="1"] [data-uninstall-confirm]');
ok(confirmBefore !== null && confirmBefore.textContent.includes("uninstallConfirm"), "预览卡片应有确认卸载按钮");
ok(confirmBefore.disabled === true, "未预演时确认卸载必须禁用");
ok(rootEl.querySelector('[data-uninstall-flow="1"]').getAttribute("data-mod-rehearse-gate") === "none", "未预演时闸门状态应为 none");
const rehearseBtn = rootEl.querySelector('[data-mod-rehearse-start]');
ok(rehearseBtn !== null, "卸载预演区块应有「预演卸载」按钮");
await act(async () => { rehearseBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
await flush();
ok(calls.uninstallRehearse.length === 1 && calls.uninstallRehearse[0][0] === "beta-plugin" && JSON.stringify(calls.uninstallRehearse[0][1]) === JSON.stringify({ cascade: false }), `应先调用 modUninstallRehearse("beta-plugin", {cascade:false})，实际 ${JSON.stringify(calls.uninstallRehearse)}`);
ok(calls.uninstall.length === 0, "预演通过前不得调用 uninstallPackages");
ok(rootEl.querySelector('[data-uninstall-flow="1"]').getAttribute("data-mod-rehearse-gate") === "pass", "预演通过后闸门应为 pass");
const confirmBtn = rootEl.querySelector('[data-uninstall-confirm]');
ok(confirmBtn !== null && confirmBtn.disabled === false, "预演通过后确认卸载应启用");
await act(async () => { confirmBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
await flush();
ok(calls.uninstall.length === 1 && JSON.stringify(calls.uninstall[0]) === JSON.stringify([["beta-plugin"], { cascade: false }]), `确认后应调用 uninstallPackages(["beta-plugin"], {cascade:false})，实际 ${JSON.stringify(calls.uninstall)}`);
ok(rootEl.textContent.includes("uninstallStatusremoved"), "卸载成功后应显示 removed 报告");
const doneBtn = btnByText(rootEl, "done");
ok(doneBtn !== null, "卸载报告应有完成按钮");
await act(async () => { doneBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
await flush();
ok(calls.list > before, "关闭卸载报告后应重新拉取快照（reload）");
ok(!rootEl.textContent.includes("beta-plugin"), "卸载完成后列表不应再出现被卸载的包");

// ---- 6) 右侧栏救援面板：delegated 模式下放开安全救援动作，自动隔离/下载目录仍隐藏
const root2El = document.getElementById("root2");
const root2 = createRoot(root2El);
await act(async () => { root2.render(React.createElement(RescueDockPanel, { api, t, hostForm: "desktop" })); });
await flush();
const dockText = root2El.textContent;
ok(find(root2El, '[data-drydock-rescue-dock="1"]') !== null, "右侧栏应渲染");
ok(root2El.querySelector('[data-drydock-policy]') === null, "delegated 模式下右侧栏不应显示只读拦截卡");
ok(dockText.includes("rescueTitle") && dockText.includes("rescueDiagnose"), "应渲染救援面板（标题/诊断按钮）");
ok(dockText.includes("verifyRun"), "启动前自检按钮保留");
ok(dockText.includes("rescueUninstall"), "卸载清单保留");
ok(find(root2El, '[data-rescue-repair="1"]') !== null, "delegated 模式应渲染安全救援按钮（隔离失败条目）");
ok(find(root2El, '[data-rescue-restart="1"]') !== null, "delegated 模式应渲染重启指引按钮");
ok(find(root2El, '[data-fix-profile="1"]') !== null, "delegated 模式应渲染安全修复按钮");
ok(root2El.querySelector('input[type="checkbox"]') === null, "delegated 模式不应渲染自动隔离复选框");
ok(!dockText.includes("dlCheck"), "delegated 模式不应渲染下载目录区");
ok(!dockText.includes("rescueModHealth"), "桌面形态不渲染 3081 mod 体检入口");
ok(dockText.includes("rescueHintDelegated"), "delegated 模式使用 rescueHintDelegated 文案");
// 1.3.2-rc.2：三个安全动作真的会调用 api，并把宿主返回的 message 显示出来（委托文案、需用户确认）
sandbox.window.confirm = () => true;
await act(async () => { find(root2El, '[data-rescue-repair="1"]').dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
await flush();
ok(calls.repair === 1, `点「隔离失败条目」应调用 repairHarness 一次，实际 ${calls.repair}`);
ok(root2El.textContent.includes("已由官方插件管理器停用（委托）") && root2El.textContent.includes("请从系统托盘退出后重新打开 DSH 桌面版"), "安全救援完成后应显示 actions 与重启指引");
await act(async () => { find(root2El, '[data-rescue-restart="1"]').dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
await flush();
ok(calls.restart === 1, `点「重启指引」应调用 restartHarness 一次，实际 ${calls.restart}`);
ok(root2El.textContent.includes("请从系统托盘退出后重新打开 DSH 桌面版（drydock 不会结束或拉起 Electron）"), "重启指引应显示宿主返回的 message（不假装已重启）");
await act(async () => { find(root2El, '[data-fix-profile="1"]').dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
await flush();
ok(calls.fixProfile === 1, `点「安全修复」应调用 fixProfile 一次，实际 ${calls.fixProfile}`);
ok(root2El.textContent.includes("安全修复完成") || root2El.textContent.includes("disable-bundle"), "安全修复完成后应显示结果/动作");
ok(calls.getUpdateConfig >= 1, "sanity: getUpdateConfig invoked");

// ---- 7) 没有官方 manager → read-only：不渲染委托面板
const readOnlyPolicy = { ...delegatedPolicy, mode: "read-only", code: "manager", reason: "桌面形态未发现官方插件管理器服务" };
const root3El = document.getElementById("root3");
const root3 = createRoot(root3El);
await act(async () => { root3.render(React.createElement(PluginManagerProPage, { ...api, list: async () => makeSnapshot(baseEntries, readOnlyPolicy), t })); });
await flush();
ok(find(root3El, '[data-drydock-delegated="1"]') === null, "read-only 模式不得渲染委托面板");
ok(root3El.textContent.includes("刷新策略"), "read-only 模式仍显示只读策略视图");

// ---- 8) 1.3.2-rc.2（reviewer）：delegated 但 repair.allow=false（如 rescue=off）→ 三个安全救援按钮不得渲染
const noRepairPolicy = {
	...delegatedPolicy,
	capabilities: {
		...delegatedPolicy.capabilities,
		repair: { allow: false, code: "disabled", reason: "rescue=off" },
		quarantine: { allow: false, code: "disabled", reason: "rescue=off" }
	}
};
const root4El = document.getElementById("root4");
const root4 = createRoot(root4El);
const apiNoRepair = { ...api, list: async () => makeSnapshot(baseEntries, noRepairPolicy) };
await act(async () => { root4.render(React.createElement(RescueDockPanel, { api: apiNoRepair, t, hostForm: "desktop" })); });
await flush();
ok(find(root4El, '[data-drydock-rescue-dock="1"]') !== null, "repair 关闭时右侧栏仍应渲染（delegated 不退回只读卡）");
ok(find(root4El, '[data-drydock-policy]') === null, "delegated 且 repair 关闭时仍不显示只读策略卡");
ok(find(root4El, '[data-rescue-repair="1"]') === null, "repair.allow=false 时不应渲染「隔离失败条目」按钮");
ok(find(root4El, '[data-rescue-restart="1"]') === null, "repair.allow=false 时不应渲染「重启指引」按钮");
ok(find(root4El, '[data-fix-profile="1"]') === null, "repair.allow=false 时不应渲染「安全修复」按钮");
ok(find(root4El, 'input[type="checkbox"]') === null, "delegated 仍不渲染自动隔离复选框");
ok(root4El.textContent.includes("rescueHintDelegated"), "repair 关闭时仍显示 delegated 提示文案");

// ---- 9) 1.3.2-rc.2（C）：delegated 救援面板里 dshmarket 热挂载的 mkt-* 失败条目：不渲染「停用」按钮（官方无写地址），
// 改显示「由插件市场托管」+ 指引；不再让用户点了才收 failed unaddressable。
const root5El = document.getElementById("root5");
const root5 = createRoot(root5El);
let quarantineCalls = 0;
const api5 = {
	...api,
	diagnose: async () => ({ issues: [{ entryId: "mkt-dsh-message-ops", configId: "dsh-message-ops", moduleName: "@240xu/dsh-message-ops", phase: "failed", error: "boom", suggestion: "disable", canUninstall: true }] }),
	quarantine: async (ids) => { quarantineCalls += 1; return { items: ids.map((entryId) => ({ entryId, status: "skipped", message: "无写地址" })), snapshot: current }; }
};
await act(async () => { root5.render(React.createElement(RescueDockPanel, { api: api5, t, hostForm: "desktop" })); });
await flush();
ok(root5El.textContent.includes("dsh-message-ops") && root5El.textContent.includes("@240xu/dsh-message-ops"), "救援面板应列出失败的 mkt-* 条目");
ok(find(root5El, '[data-rescue-market-managed="mkt-dsh-message-ops"]') !== null, "mkt-* 条目应显示插件市场托管提示");
ok(root5El.textContent.includes("delegatedMarketManagedHint"), "应显示市场托管指引文案（请去插件市场停用/卸载）");
ok(btnByText(root5El, "rescueDisable") === null, "delegated 下 mkt-* 条目不得渲染「停用」按钮（官方 pluginManager 无写地址）");
ok(quarantineCalls === 0, "渲染阶段不得调用 quarantine");

await act(async () => { root.unmount(); root2.unmount(); root3.unmount(); root4.unmount(); root5.unmount(); });
console.log(`DESKTOP DELEGATED UI OK: ${checks} checks`);
