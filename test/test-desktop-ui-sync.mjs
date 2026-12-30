#!/usr/bin/env node
// test/test-desktop-ui-sync.mjs — 1.3.2-rc.3：桌面委托页与网页版管理台同步（jsdom，真实打包产物 lib/client.js）。
// 只跑构建产物，不 spawn、不触网。覆盖：
//   1) 委托页三页签：插件列表（默认）/ 官方可选包 / 操作与场景；没有市场/维护页签；切页前不提前拉数据；
//   2) 官方可选包：走宿主缓存 api.officialBundles（不直连 officialApi）；启用调用 officialSetBundleEnabled(name,true)；
//      撤销版本豁免调用 officialSetVersionExemption(pkg, runtime)；
//   3) 操作与场景 → 历史：operationHistory 加载；撤销调用 undoOperation(id)，result.snapshot 立即写回列表（即使 list 重载尚未返回）；
//   4) 场景：列表 / 保存 / 预览（dryRun=true，展示受保护项）/ 确认应用（dryRun=false，显示跳过项）/ onSnapshot 刷新；
//   5) 能力关闭：scenarios.allow=false 给出原因且不渲染场景写面板；delegate.allow=false 时历史/场景只读列表仍显示，写按钮不渲染；
//      官方可选包只读提示与启停/撤销按钮同样隐藏。
// 用法：node test/test-desktop-ui-sync.mjs（先 node build.mjs）
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import { JSDOM } from "jsdom";
import React from "react";

const require = createRequire(import.meta.url);
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div><div id='root2'></div><div id='root3'></div></body></html>", { url: "http://127.0.0.1:3080/" });
global.window = dom.window;
global.document = dom.window.document;
Object.defineProperty(global, "navigator", { value: dom.window.navigator, configurable: true });
global.HTMLElement = dom.window.HTMLElement;
global.Node = dom.window.Node;
global.getComputedStyle = dom.window.getComputedStyle;
global.CSS = dom.window.CSS;
global.IS_REACT_ACT_ENVIRONMENT = true;
// react-dom 必须在 global.window/document 就绪之后加载，受控输入才会被 value tracker 正确接管。
const { createRoot } = await import("react-dom/client");
const { act } = await import("react-dom/test-utils");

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
const flush2 = async () => { await flush(); await flush(); };
const click = async (el, message = "待点击元素不存在") => {
	ok(el !== null && el !== undefined, message);
	await act(async () => { el.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
};
const byText = (rootEl, selector, text) => Array.from(rootEl.querySelectorAll(selector)).find((b) => b.textContent.includes(text)) ?? null;
const setInputValue = async (input, value) => {
	const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value").set;
	await act(async () => {
		setter.call(input, value);
		input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
	});
};

// ---- 策略 / 快照 ----
const baseCapabilities = {
	local: { allow: false, code: "desktop", reason: "桌面形态不直接改 profile" },
	repair: { allow: true, code: "ok", reason: "桌面安全救援委托给官方插件管理器" },
	service: { allow: false, code: "desktop", reason: "桌面形态不拉启动器服务" },
	rescueConsole: { allow: false, code: "desktop", reason: "" },
	packages: { allow: false, code: "desktop", reason: "" },
	delegate: { allow: true, code: "ok", reason: "启停/更新/卸载委托给官方插件管理器" },
	quarantine: { allow: true, code: "ok", reason: "委托给官方插件管理器" },
	selfUpdate: { allow: true, code: "ok", reason: "桌面自更新委托给官方插件管理器" },
	market: { allow: false, code: "later", reason: "当前批次尚未开放市场安装" },
	scenarios: { allow: true, code: "ok", reason: "允许" }
};
const delegatedPolicy = {
	mode: "delegated", adapter: "official-desktop", code: "ok", reason: "桌面形态：已委托官方插件管理器",
	probe: { phase: "ok", full: true, fastMs: 2, fingerprint: "abc123", version: "0.3.0-rc.5" },
	values: { packages: "auto", rescue: "auto", scenarios: "auto", console: "auto" },
	source: { packages: "default", rescue: "default", scenarios: "default", console: "default" },
	issues: [],
	capabilities: baseCapabilities
};
const policyWith = (overrides) => ({ ...delegatedPolicy, capabilities: { ...baseCapabilities, ...overrides } });
const entry = (over = {}) => ({
	entryId: "e-user-a", configId: "alpha", moduleName: "alpha-plugin", packageName: "alpha-plugin", description: "",
	necessity: "optional", enabled: false, phase: null, error: null, protected: false, protectionReason: null, archived: false,
	origin: "user", section: "user", source: "npm", sourceOverride: null, installedVersion: "1.0.0", latestVersion: "1.0.0",
	updateSource: "官方源", updateSourceTrust: "authoritative", updateDegraded: false, updateReason: null, needsUpdate: false, managed: true,
	...over
});
let entriesState = [
	entry(),
	entry({ entryId: "e-user-b", configId: "beta", moduleName: "beta-plugin", packageName: "beta-plugin", enabled: true, phase: "active" })
];
function makeSnapshot(entries, policy) {
	return { profileName: "desktop", hostForm: "desktop", policy: policy ?? delegatedPolicy, entries, sources: [], official: null, lastRefresh: null };
}
let current = makeSnapshot(entriesState);

// ---- 宿主/接口桩（与网页版组件实际调用形状一致）----
let bundles = [{ name: "@deepseek-ai/dsh-demo", version: "0.3.0", optional: true, enabled: false, installed: false, error: null, description: "演示可选包" }];
let exemptions = { "dsh-drydock": ["0.3.0-rc.5"] };
let operations = [{ id: "op-1", label: "停用 alpha-plugin", detail: "alpha-plugin", at: "2026-12-30T00:10:00.000Z", action: "disable", undo: true, undone: false }];
const scenario = (id, name) => ({ id, name, createdAt: "2026-12-20T00:00:00.000Z", updatedAt: "2026-12-20T00:00:00.000Z", counts: { enabled: 1, disabled: 1 }, states: {} });
let scenarios = [scenario("sc-1", "演示")];
const cloneScenarios = () => scenarios.map((s) => ({ ...s, counts: { ...s.counts } }));
const cloneOperations = () => operations.map((o) => ({ ...o }));
const cloneBundles = () => bundles.map((b) => ({ ...b }));
const calls = {
	list: 0, officialBundles: 0, officialDirect: 0, officialSetBundleEnabled: [], officialSetVersionExemption: [], openOfficialItem: [],
	operationHistory: 0, undoOperation: [], scenarioList: 0, scenarioSave: [], scenarioApply: []
};
let deferNextList = false;
let pendingListResolve = null;
let failOpenOfficialItem = false;

const api = {
	list: async () => {
		calls.list += 1;
		if (deferNextList) {
			deferNextList = false;
			return await new Promise((resolve) => { pendingListResolve = () => resolve(current); });
		}
		return current;
	},
	officialBundles: async () => {
		calls.officialBundles += 1;
		return { available: true, bundles: cloneBundles(), exemptions: { ...exemptions }, cachedAt: "2026-12-30T00:00:00.000Z", stale: false, degraded: false, reason: null, calls: 1, ms: 1 };
	},
	officialBundlesRefresh: async () => api.officialBundles(),
	officialSetBundleEnabled: async (name, enabled) => {
		calls.officialSetBundleEnabled.push([name, enabled]);
		bundles = bundles.map((b) => (b.name === name ? { ...b, enabled } : b));
		return { ok: true, message: "已切换。" };
	},
	officialSetVersionExemption: async (packageVersion, runtimeVersion) => {
		calls.officialSetVersionExemption.push([packageVersion, runtimeVersion]);
		exemptions = {};
		return { ok: true, message: "已撤销豁免。" };
	},
	openOfficialItem: (id) => {
		calls.openOfficialItem.push(id);
		return !failOpenOfficialItem;
	},
	operationHistory: async () => {
		calls.operationHistory += 1;
		return { operations: cloneOperations() };
	},
	undoOperation: async (id) => {
		calls.undoOperation.push(id);
		operations = operations.map((o) => (o.id === id ? { ...o, undone: true } : o));
		entriesState = entriesState.map((e) => (e.entryId === "e-user-a" ? { ...e, enabled: true, phase: "active" } : e));
		current = makeSnapshot(entriesState);
		return { ok: true, message: "已撤销停用 alpha-plugin。", snapshot: current };
	},
	scenarioList: async () => {
		calls.scenarioList += 1;
		return { scenarios: cloneScenarios() };
	},
	scenarioSave: async (name) => {
		calls.scenarioSave.push(name);
		scenarios = [scenario(`sc-${scenarios.length + 1}`, name), ...scenarios];
		return { scenarios: cloneScenarios() };
	},
	scenarioUpdate: async () => ({ scenarios: cloneScenarios() }),
	scenarioDelete: async () => ({ scenarios: cloneScenarios() }),
	scenarioApply: async (id, dryRun) => {
		calls.scenarioApply.push([id, dryRun]);
		if (dryRun === true) {
			return {
				items: [
					{ configId: "beta", moduleName: "beta-plugin", current: true, enabled: false, changed: true, protected: false, reason: null, status: null },
					{ configId: "agent", moduleName: "@deepseek-ai/dsh-agent", current: true, enabled: false, changed: true, protected: true, reason: "受保护条目", status: null },
					{ configId: "alpha", moduleName: "alpha-plugin", current: true, enabled: true, changed: false, protected: false, reason: null, status: null }
				],
				scenarios: cloneScenarios(),
				snapshot: current
			};
		}
		entriesState = entriesState.map((e) => (e.entryId === "e-user-b" ? { ...e, enabled: false, phase: null } : e));
		current = makeSnapshot(entriesState);
		return {
			items: [
				{ configId: "beta", moduleName: "beta-plugin", current: true, enabled: false, changed: true, protected: false, reason: null, status: "changed" },
				{ configId: "agent", moduleName: "@deepseek-ai/dsh-agent", current: true, enabled: false, changed: true, protected: true, reason: "受保护条目", status: "skipped" },
				{ configId: "alpha", moduleName: "alpha-plugin", current: true, enabled: true, changed: false, protected: false, reason: null, status: "none" }
			],
			scenarios: cloneScenarios(),
			snapshot: current
		};
	}
};
// 桌面不应直连引擎 officialApi：若 OfficialPluginsPanel 错走直连，会撞上这些计数桩。
const officialApi = {
	listBundles: async () => { calls.officialDirect += 1; return []; },
	setBundleEnabled: async () => { calls.officialDirect += 1; },
	listVersionExemptions: async () => { calls.officialDirect += 1; return { exemptions: {} }; },
	setVersionExemption: async () => { calls.officialDirect += 1; }
};
const officialItems = [{ id: "subagent", label: "子智能体" }, { id: "web-search", label: "网页搜索与获取" }];
const officialItemsSource = { subscribe: () => () => {}, getSnapshot: () => officialItems };

// ---- 1) 默认插件列表页签 + 三页签存在、无市场页签 ----
const rootEl = document.getElementById("root");
const root = createRoot(rootEl);
await act(async () => { root.render(React.createElement(PluginManagerProPage, { ...api, t, officialApi, officialItemsSource, hostForm: "desktop" })); });
await flush2();
ok(rootEl.querySelector('[data-drydock-delegated="1"]') !== null, "delegated 模式应渲染委托主页面");
const nav = rootEl.querySelector('[data-delegated-tabs="1"]');
ok(nav !== null, "应渲染页签导航");
ok(nav.querySelectorAll("button[role='tab']").length === 3, `页签应恰好 3 个，实际 ${nav.querySelectorAll("button[role='tab']").length}`);
ok(rootEl.querySelector('[data-delegated-tab="list"]') !== null, "应有「插件列表」页签");
ok(rootEl.querySelector('[data-delegated-tab="official"]') !== null, "应有「官方可选包」页签");
ok(rootEl.querySelector('[data-delegated-tab="ops"]') !== null, "应有「操作与场景」页签");
ok(rootEl.querySelector('[data-delegated-tab="market"]') === null, "1.3.2 不应出现市场页签");
ok(!rootEl.textContent.includes("tabMarket") && !rootEl.textContent.includes("tabMaintenance"), "不应渲染市场/维护页签文案");
ok(rootEl.querySelector('[data-delegated-tab="list"]').getAttribute("aria-selected") === "true", "默认应选中「插件列表」页签");
ok(rootEl.textContent.includes("delegatedTabPlugins") && rootEl.textContent.includes("delegatedTabOfficial") && rootEl.textContent.includes("delegatedTabOps"), "页签文案应来自 i18n 字典");
ok(rootEl.textContent.includes("alpha-plugin") && rootEl.textContent.includes("beta-plugin"), "默认页签仍应显示现有用户插件列表");
ok(rootEl.querySelector('[data-delegated-install-section="1"]') !== null, "默认页签应保留委托安装区");
ok(calls.officialBundles === 0 && calls.operationHistory === 0 && calls.scenarioList === 0, `切页前不应提前加载官方包/操作历史/场景，实际 ${JSON.stringify({ officialBundles: calls.officialBundles, operationHistory: calls.operationHistory, scenarioList: calls.scenarioList })}`);
ok(calls.officialDirect === 0, "切页前不得直连官方引擎清单");

// ---- 2) 官方可选包：宿主缓存优先；启用/撤销豁免走宿主代理 ----
await click(rootEl.querySelector('[data-delegated-tab="official"]'), "应有官方可选包页签按钮");
await flush2();
ok(rootEl.querySelector('[data-delegated-official-panel="1"]') !== null, "点官方可选包页签后应渲染官方可选包面板");
ok(calls.officialBundles >= 1, `切到官方可选包后应调用 api.officialBundles，实际 ${calls.officialBundles}`);
ok(calls.officialDirect === 0, "官方可选包应优先走宿主缓存 api.officialBundles，不得直连 officialApi");
ok(rootEl.textContent.includes("@deepseek-ai/dsh-demo") && rootEl.textContent.includes("演示可选包"), "应显示官方可选包条目");
ok(rootEl.textContent.includes("officialItems") && rootEl.textContent.includes("子智能体"), "应显示自带配置页的官方插件条目");
ok(rootEl.querySelector('[data-official-config-hint="official"]') !== null && rootEl.textContent.includes("configOfficialPageHint"), "桌面应显示指向官方「插件」页的准确提示");
ok(!rootEl.textContent.includes("configMainPageHint"), "桌面不应再显示去「插件管理」页找配置页的错误提示");
const openSubagent = rootEl.querySelector('[data-official-open-item="subagent"]');
ok(openSubagent !== null && openSubagent.textContent.includes("officialOpen"), "独立配置页条目应提供「打开配置页」按钮");
await click(openSubagent, "应能点击打开官方配置页");
ok(calls.openOfficialItem.length === 1 && calls.openOfficialItem[0] === "subagent", `点击应调用官方 pluginNavigation.openItem("subagent") 同口径的桥接，实际 ${JSON.stringify(calls.openOfficialItem)}`);
failOpenOfficialItem = true;
await click(rootEl.querySelector('[data-official-open-item="web-search"]'));
await flush();
ok(calls.openOfficialItem.length === 2 && calls.openOfficialItem[1] === "web-search", "第二项应按自己的 id 打开，而不是固定项");
ok(rootEl.querySelector('[data-official-open-item="web-search"]') !== null && rootEl.textContent.includes("officialOpenConfigFailed"), "官方导航服务不可用时应给出明确失败提示");
failOpenOfficialItem = false;
const toggleBtn = rootEl.querySelector('[data-official-toggle="@deepseek-ai/dsh-demo"]');
ok(toggleBtn !== null && toggleBtn.textContent.includes("officialInstall"), "未启用的官方可选包应有启用按钮");
await click(toggleBtn);
await flush2();
ok(calls.officialSetBundleEnabled.length === 1 && JSON.stringify(calls.officialSetBundleEnabled[0]) === JSON.stringify(["@deepseek-ai/dsh-demo", true]), `启用应调用 officialSetBundleEnabled("@deepseek-ai/dsh-demo", true)，实际 ${JSON.stringify(calls.officialSetBundleEnabled)}`);
ok(calls.officialDirect === 0, "启用官方可选包不得走 officialApi 直连");
const toggleBtnAfter = rootEl.querySelector('[data-official-toggle="@deepseek-ai/dsh-demo"]');
ok(toggleBtnAfter !== null && toggleBtnAfter.textContent.includes("officialDisable"), "启用成功后应刷新为停用按钮");
ok(calls.officialBundles >= 2, "启用成功后应重新读取宿主缓存清单");
const revokeBtn = rootEl.querySelector('[data-official-revoke="dsh-drydock"]');
ok(revokeBtn !== null && revokeBtn.textContent.includes("exemptionRevoke"), "版本豁免条目应有撤销按钮");
await click(revokeBtn);
await flush2();
ok(calls.officialSetVersionExemption.length === 1 && JSON.stringify(calls.officialSetVersionExemption[0]) === JSON.stringify(["dsh-drydock", "0.3.0-rc.5"]), `撤销豁免应调用 officialSetVersionExemption("dsh-drydock", "0.3.0-rc.5")，实际 ${JSON.stringify(calls.officialSetVersionExemption)}`);
ok(rootEl.textContent.includes("exemptionsEmpty"), "撤销豁免后应刷新豁免列表为空");
ok(calls.officialDirect === 0, "撤销豁免不得走 officialApi 直连");

// ---- 3) 操作与场景 → 历史：加载 + 撤销 + result.snapshot 立即写回列表 ----
await click(rootEl.querySelector('[data-delegated-tab="ops"]'), "应有操作与场景页签按钮");
await flush2();
ok(rootEl.querySelector('[data-delegated-ops-panel="1"]') !== null, "点操作与场景页签后应渲染操作与场景面板");
ok(calls.operationHistory === 1, `切到操作页后应加载 operationHistory 一次，实际 ${calls.operationHistory}`);
ok(rootEl.textContent.includes("停用 alpha-plugin"), "应显示操作历史记录");
ok(rootEl.querySelector('[data-delegated-scenarios-disabled="1"]') === null, "scenarios.allow=true 时不应显示关闭提示");
ok(calls.scenarioList === 0, "默认历史子页签不应提前加载场景列表");
// 令撤销后的 list 重载挂起：若页面真用 result.snapshot 立即更新，切回列表页仍能看到 alpha-plugin 的新状态。
deferNextList = true;
const undoBtn = byText(rootEl.querySelector('[data-delegated-ops-panel="1"]'), "button", "historyUndo");
ok(undoBtn !== null, "历史记录应有撤销按钮");
await click(undoBtn);
await flush();
ok(calls.undoOperation.length === 1 && calls.undoOperation[0] === "op-1", `撤销应调用 undoOperation("op-1")，实际 ${JSON.stringify(calls.undoOperation)}`);
ok(pendingListResolve !== null, "撤销后应触发一次 list 重载（本测试已挂起它）");
ok(rootEl.textContent.includes("已撤销停用 alpha-plugin。"), "撤销成功应显示宿主返回的 message");
await click(rootEl.querySelector('[data-delegated-tab="list"]'));
await flush();
ok(rootEl.querySelector('[data-delegated-toggle="e-user-a"]') !== null && rootEl.querySelector('[data-delegated-toggle="e-user-a"]').textContent.includes("delegatedDisable"), "result.snapshot 应立即写回委托页：alpha-plugin 由停用变为已启用（不等 list 重载返回）");
ok(pendingListResolve !== null, "list 重载仍应处于挂起状态（证明列表来自 result.snapshot）");
pendingListResolve();
pendingListResolve = null;
await flush2();
ok(rootEl.querySelector('[data-delegated-toggle="e-user-a"]').textContent.includes("delegatedDisable"), "list 重载完成后 alpha-plugin 仍为已启用");

// ---- 4) 操作与场景 → 场景：列表 / 保存 / 预览 / 确认应用 / 跳过项 / onSnapshot ----
await click(rootEl.querySelector('[data-delegated-tab="ops"]'));
await flush();
ok(rootEl.querySelector('[data-delegated-ops-panel="1"]') !== null, "应回到操作与场景面板");
await click(rootEl.querySelector('[data-delegated-ops-tab="scenarios"]'), "应有场景子页签");
await flush2();
ok(calls.scenarioList === 1, `切到场景子页签后应加载 scenarioList 一次，实际 ${calls.scenarioList}`);
ok(rootEl.textContent.includes("演示"), "应显示已有场景列表");
ok(rootEl.querySelector('[data-scenario-name-input="1"]') !== null && rootEl.querySelector('[data-scenario-save="1"]') !== null, "有场景写能力时应显示保存表单");
const nameInput = rootEl.querySelector('[data-scenario-name-input="1"]');
await setInputValue(nameInput, "写作");
ok(rootEl.querySelector('[data-scenario-name-input="1"]').value === "写作", "场景名称输入框应受控更新");
await click(rootEl.querySelector('[data-scenario-save="1"]'));
await flush2();
ok(calls.scenarioSave.length === 1 && calls.scenarioSave[0] === "写作", `保存场景应调用 scenarioSave("写作")，实际 ${JSON.stringify(calls.scenarioSave)}`);
ok(rootEl.textContent.includes("写作") && rootEl.textContent.includes("scenarioSaved"), "保存成功后应显示新场景与成功反馈");
// 预览：dryRun=true
const applyBtn = rootEl.querySelector('[data-scenario-apply="sc-1"]');
ok(applyBtn !== null, "场景条目应有应用按钮");
await click(applyBtn);
await flush2();
ok(calls.scenarioApply.length === 1 && JSON.stringify(calls.scenarioApply[0]) === JSON.stringify(["sc-1", true]), `预览应调用 scenarioApply("sc-1", true)，实际 ${JSON.stringify(calls.scenarioApply)}`);
const previewEl = rootEl.querySelector('[data-scenario-preview="sc-1"]');
ok(previewEl !== null, "预览应渲染场景切换预览块");
ok(previewEl.textContent.includes("scenarioPreviewTitle"), "预览块应包含预览标题");
ok(previewEl.textContent.includes("beta") && previewEl.textContent.includes("statusEnabled") && previewEl.textContent.includes("statusDisabled"), "预览应显示条目当前 → 目标状态");
ok(previewEl.textContent.includes("agent") && previewEl.textContent.includes("受保护条目") && previewEl.textContent.includes("🔒"), "预览应显示受保护/会跳过的条目与原因");
ok(previewEl.querySelector('[data-scenario-apply-confirm="sc-1"]') !== null, "预览应提供确认切换按钮");
// 确认应用：dryRun=false
const listBeforeApply = calls.list;
await click(previewEl.querySelector('[data-scenario-apply-confirm="sc-1"]'));
await flush2();
ok(calls.scenarioApply.length === 2 && JSON.stringify(calls.scenarioApply[1]) === JSON.stringify(["sc-1", false]), `确认应用应调用 scenarioApply("sc-1", false)，实际 ${JSON.stringify(calls.scenarioApply)}`);
ok(calls.list > listBeforeApply, "场景应用 onSnapshot 后应触发 list 重载");
ok(rootEl.querySelector('[data-scenario-preview="sc-1"]') === null, "应用完成后应收起预览块");
const applyFeedback = rootEl.querySelector('[data-delegated-ops-panel="1"] [role="alert"]');
ok(applyFeedback !== null && applyFeedback.textContent.includes("scenarioApplied") && applyFeedback.textContent.includes("1 项切换") && applyFeedback.textContent.includes("1 项被保护跳过") && applyFeedback.textContent.includes("restartHint"), `应用反馈应显示变更数与跳过项，实际 ${applyFeedback?.textContent ?? "(无)"}`);
// onSnapshot 把 beta 从 enabled 改成 disabled → 切回列表页后应显示「启用」按钮。
await click(rootEl.querySelector('[data-delegated-tab="list"]'));
await flush();
const betaToggle = rootEl.querySelector('[data-delegated-toggle="e-user-b"]');
ok(betaToggle !== null && betaToggle.textContent.includes("delegatedEnable"), "场景应用 result.snapshot 应刷新委托页：beta-plugin 由启用变为停用");
ok(rootEl.querySelector('[data-delegated-tab="market"]') === null, "全流程结束仍不应出现市场页签");

// ---- 5) scenarios.allow=false：按网页版口径给出原因，不渲染场景写面板 ----
const policyNoScenarios = policyWith({
	scenarios: { allow: false, code: "disabled", reason: "场景写入已被策略关闭" }
});
const root2El = document.getElementById("root2");
const root2 = createRoot(root2El);
const apiNoScenarios = { ...api, list: async () => makeSnapshot(entriesState, policyNoScenarios) };
await act(async () => { root2.render(React.createElement(PluginManagerProPage, { ...apiNoScenarios, t, officialApi, officialItemsSource, hostForm: "desktop" })); });
await flush2();
await click(root2El.querySelector('[data-delegated-tab="ops"]'));
await flush2();
ok(root2El.querySelector('[data-delegated-ops-panel="1"]') !== null, "scenarios 关闭时操作页仍可进入（历史可用）");
await click(root2El.querySelector('[data-delegated-ops-tab="scenarios"]'), "应有场景子页签");
await flush2();
const disabledEl = root2El.querySelector('[data-delegated-scenarios-disabled="1"]');
ok(disabledEl !== null && disabledEl.textContent.includes("场景写入已被策略关闭"), `scenarios 关闭应按网页版口径显示 capability 原因，实际 ${disabledEl?.textContent ?? "(无)"}`);
ok(root2El.querySelector('[data-delegated-ops-panel="1"] [data-scenario-name-input="1"]') === null, "scenarios 关闭时不应显示场景保存表单");
ok(root2El.querySelector('[data-delegated-ops-panel="1"] [data-scenario-save="1"]') === null, "scenarios 关闭时不应显示保存按钮");
ok(root2El.querySelector('[data-delegated-ops-panel="1"] [data-scenario-apply]') === null, "scenarios 关闭时不应显示场景应用按钮");

// ---- 6) delegate.allow=false（如 packages=off）：历史/场景只读列表仍显示，写按钮隐藏；官方可选包只读 ----
const policyNoDelegate = policyWith({
	delegate: { allow: false, code: "disabled", reason: "策略已关闭委托写能力（delegate）" },
	scenarios: { allow: false, code: "disabled", reason: "策略已关闭场景写能力（scenarios）" }
});
const root3El = document.getElementById("root3");
const root3 = createRoot(root3El);
const apiNoDelegate = { ...api, list: async () => makeSnapshot(entriesState, policyNoDelegate) };
await act(async () => { root3.render(React.createElement(PluginManagerProPage, { ...apiNoDelegate, t, officialApi, officialItemsSource, hostForm: "desktop" })); });
await flush2();
ok(root3El.querySelector('[data-delegated-install-section="1"]') === null, "delegate 关闭时不应渲染会失败的安装区");
await click(root3El.querySelector('[data-delegated-tab="ops"]'));
await flush2();
ok(root3El.querySelector('[data-delegated-readonly-hint="delegate"]') !== null && root3El.querySelector('[data-delegated-readonly-hint="delegate"]').textContent.includes("策略已关闭委托写能力（delegate）"), "delegate 关闭时历史页应显示只读原因");
ok(root3El.textContent.includes("停用 alpha-plugin"), "delegate 关闭时历史只读列表仍应显示");
ok(byText(root3El.querySelector('[data-delegated-ops-panel="1"]'), "button", "historyUndo") === null, "delegate 关闭时不应渲染必然失败的撤销按钮");
await click(root3El.querySelector('[data-delegated-ops-tab="scenarios"]'));
await flush2();
ok(root3El.querySelector('[data-delegated-scenarios-disabled="1"]') !== null, "delegate/scenarios 关闭时场景页应显示原因");
ok(root3El.textContent.includes("演示"), "delegate 关闭时场景只读列表仍应显示");
ok(root3El.querySelector('[data-scenario-name-input="1"]') === null, "delegate 关闭时不应渲染场景名称输入框");
ok(root3El.querySelector('[data-scenario-save="1"]') === null, "delegate 关闭时不应渲染场景保存按钮");
ok(root3El.querySelector('[data-scenario-apply]') === null && root3El.querySelector('[data-scenario-update]') === null && root3El.querySelector('[data-scenario-delete]') === null, "delegate 关闭时不应渲染场景应用/更新/删除写按钮");
await click(root3El.querySelector('[data-delegated-tab="official"]'));
await flush2();
ok(root3El.querySelector('[data-official-readonly="1"]') !== null && root3El.querySelector('[data-official-readonly="1"]').textContent.includes("策略已关闭委托写能力（delegate）"), "delegate 关闭时官方可选包应说明只读原因");
ok(root3El.textContent.includes("@deepseek-ai/dsh-demo"), "delegate 关闭时官方可选包列表仍应显示");
ok(root3El.querySelector('[data-official-toggle]') === null && root3El.querySelector('[data-official-revoke]') === null, "delegate 关闭时不应渲染官方可选包启停/撤销豁免按钮");
ok(root3El.querySelector('[data-official-open-item="subagent"]') !== null, "delegate 关闭时官方配置页属于只读导航，仍应可直接打开");
ok(calls.officialDirect === 0, "全流程（含能力关闭）不得直连 officialApi");

await act(async () => { root.unmount(); root2.unmount(); root3.unmount(); });
console.log(`DESKTOP UI SYNC OK: ${checks} checks`);
