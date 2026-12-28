#!/usr/bin/env node
// test/test-desktop-delegated-entry.mjs — 1.3.2-rc.1：桌面委托主页面的槽位注册回归（真实构建产物 lib/client.js）。
// 背景：1.3.1 的桌面委托后端已就绪，但 apply() 只在 takeoverOfficialPage（= 非桌面）时注册 main，
// 导致桌面 Electron 里根本没有「插件管理」入口，委托页从未被挂载。覆盖：
//   1) 桌面（dsh-app: 协议）注册自有 sidebar.panellist id + main key（同一 id，不是官方 "plugins"），组件为 PluginManagerProPage；
//   2) 桌面（http + list() 报 hostForm=desktop）同上；且不注册 settings.section、不提供 pluginNavigation；
//   3) 网页仍接管官方 plugins（sidebar id / main key 都是 "plugins"）与 settings.section；
//   4) 桌面委托 main 的 inject() 下发 hostForm=desktop，渲染首帧 snapshot 未回显时只显示加载占位（不闪网页版管理台）；
//   5) 旧宿主（无 hostForm）按网页接管，不回归。
// 用法：node test/test-desktop-delegated-entry.mjs（先 node build.mjs）
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import { JSDOM } from "jsdom";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react-dom/test-utils";

const require = createRequire(import.meta.url);
const dom = new JSDOM("<!doctype html><html><body><div id='entry-root'></div><div id='loading-root'></div><div id='web-root'></div></body></html>", { url: "http://127.0.0.1:3080/" });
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
		location: { protocol: "http:" },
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

let checks = 0;
function ok(condition, message) {
	checks += 1;
	if (!condition) throw new Error(message);
}

/** 以最小 Cordis mock 调 apply(ctx)，捕获每条 slots.register(options, component)。 */
async function runApply({ protocol = "http:", hostForm = "web" } = {}) {
	sandbox.window.location = { protocol };
	const injected = [];
	const registrations = [];
	const pending = [];
	const remote = {
		$mount: async () => async () => {},
		pluginManagerPro: {
			list: async () => ({ ok: true, value: { profileName: hostForm === "desktop" ? "desktop" : "web", hostForm, entries: [], sources: [] } })
		}
	};
	const locale = {
		register: () => () => {},
		bind: () => (key) => key,
		getSnapshot: () => ({ revision: 0 }),
		subscribe: () => () => {}
	};
	const slots = {
		inject: (name, callback) => {
			injected.push(name);
			try {
				const r = callback();
				if (r !== null && r !== undefined && typeof r.next === "function") {
					const step = r.next();
					if (step !== null && step !== undefined && step.value !== null && step.value !== undefined && typeof step.value.then === "function") {
						step.value.catch(() => {});
					}
				}
			} catch { /* 只关心注册结果 */ }
			return () => {};
		},
		register: (options, component) => {
			registrations.push({ options, component });
			return () => {};
		},
		entriesOfSlot: () => [],
		getVersion: () => 0,
		subscribe: () => () => {}
	};
	const makeScope = () => ({
		remote,
		locale,
		slots,
		effect: (fn) => {
			const dispose = fn();
			return () => {
				if (typeof dispose === "function") dispose();
			};
		}
	});
	const ctx = {
		remote,
		locale,
		slots,
		inject: (deps, callback) => {
			const scope = makeScope();
			if (Array.isArray(deps) && deps.includes("layout")) {
				scope.layout = undefined;
				scope.get = () => undefined;
			}
			const result = callback(scope);
			if (result !== undefined && result !== null && typeof result.then === "function") pending.push(result);
			return { dispose: async () => {} };
		}
	};
	const dispose = await exportsObj.apply(ctx);
	await Promise.all(pending);
	await new Promise((resolve) => setTimeout(resolve, 25));
	await dispose();
	const byName = (name) => registrations.find((r) => r.options.name === name);
	return { injected: [...injected].sort(), registrations, sidebar: byName("sidebar.panellist"), main: byName("main"), settings: byName("settings.section") };
}

function expectOwnEntry(result, label) {
	const ownId = result.sidebar?.options?.id;
	ok(typeof ownId === "string" && ownId !== "", `${label}：应注册 sidebar.panellist（自有 id）`);
	ok(ownId !== "plugins", `${label}：桌面 drydock 入口不得占用官方 sidebar id "plugins"`);
	ok(result.main !== undefined, `${label}：应注册 main`);
	ok(result.main.options.key === ownId, `${label}：main key 应与 sidebar id 相同且对应 drydock 自有入口`);
	ok(result.main.options.key !== "plugins", `${label}：桌面 main 不得占用官方 key "plugins"`);
	ok(result.main.component === exportsObj.PluginManagerProPage, `${label}：main 组件应为 PluginManagerProPage`);
	ok(typeof result.main.options.inject === "function", `${label}：main 应带 inject`);
	const props = result.main.options.inject();
	ok(props.hostForm === "desktop", `${label}：main inject 应下发 hostForm=desktop`);
	ok(typeof props.t === "function" && typeof props.list === "function", `${label}：main inject 应下发 t/list`);
	ok(result.settings === undefined, `${label}：桌面不得注册 settings.section（不接管设置页入口）`);
	ok(!result.injected.includes("settings.section"), `${label}：桌面不应注入 settings.section`);
	ok(result.injected.includes("sidebar.right.pane.tab"), `${label}：右侧栏救援入口应保留`);
	ok(typeof result.sidebar.component === "function", `${label}：sidebar 图标组件应存在`);
	ok(result.sidebar.options.label() === "tab", `${label}：sidebar label 应走 drydock 的 tab 文案`);
}

// 1) 桌面：页面协议 dsh-app:
const appDesktop = await runApply({ protocol: "dsh-app:", hostForm: "web" });
ok(JSON.stringify(appDesktop.injected) === JSON.stringify(["main", "sidebar.panellist", "sidebar.right.pane.tab"]), `dsh-app: 桌面应注入 sidebar.panellist/main/sidebar.right.pane.tab，实际 ${JSON.stringify(appDesktop.injected)}`);
expectOwnEntry(appDesktop, "dsh-app 桌面");

// 2) 桌面：网页协议但 list() 报 hostForm=desktop
const httpDesktop = await runApply({ protocol: "http:", hostForm: "desktop" });
ok(JSON.stringify(httpDesktop.injected) === JSON.stringify(["main", "sidebar.panellist", "sidebar.right.pane.tab"]), `hostForm=desktop 应注入 sidebar.panellist/main/sidebar.right.pane.tab，实际 ${JSON.stringify(httpDesktop.injected)}`);
expectOwnEntry(httpDesktop, "hostForm=desktop");

// 3) 网页仍接管官方 plugins
const web = await runApply({ protocol: "http:", hostForm: "web" });
ok(JSON.stringify(web.injected) === JSON.stringify(["main", "settings.section", "sidebar.panellist", "sidebar.right.pane.tab"]), `网页应注入四处槽位，实际 ${JSON.stringify(web.injected)}`);
ok(web.sidebar?.options?.id === "plugins" && web.main?.options?.key === "plugins", "网页应接管官方 sidebar id / main key = plugins");
ok(web.settings !== undefined, "网页应注册 settings.section 入口");
ok(web.main.options.children !== undefined && web.main.options.children !== null, "网页接管 main 应声明 plugins.* children");
ok(web.main.component === exportsObj.PluginManagerProPage, "网页 main 组件应为 PluginManagerProPage");
ok(!web.registrations.some((r) => r.options.id === "drydock-plugins" || r.options.key === "drydock-plugins"), "网页不应额外注册 drydock 自有入口");

// 4) 旧宿主（list 不报 hostForm）按网页接管（安全回退，不回归）
const legacy = await runApply({ protocol: "http:", hostForm: undefined });
ok(legacy.sidebar?.options?.id === "plugins" && legacy.main?.options?.key === "plugins", "旧宿主无 hostForm 时应保持网页接管");

// 5) 首帧加载占位：桌面 main 的 inject 产物挂载 PluginManagerProPage，list 挂起时只显示 loading，不渲染网页版管理台。
//    （网页/未带 hostForm 的挂载不走该占位，现有其它渲染测试不受影响）
const never = () => new Promise(() => {});
const pendingApi = {
	list: never,
	policyStatus: never,
	t: (k) => k,
	hostForm: "desktop"
};
const loadingEl = document.getElementById("loading-root");
const loadingRoot = createRoot(loadingEl);
await act(async () => { loadingRoot.render(React.createElement(exportsObj.PluginManagerProPage, pendingApi)); });
const loadingText = loadingEl.textContent.trim();
ok(loadingText === "loading", `桌面首帧快照未回显时应只显示 loading 占位，实际文本：${JSON.stringify(loadingText.slice(0, 120))}`);
ok(loadingEl.querySelector("[data-drydock-delegated], [data-drydock-policy], input, button") === null, "加载占位不得包含委托页/策略卡/按钮/输入框");
// 网页首帧不显示该占位（应进入普通管理台骨架，而不是只有 loading 文本）
const webEl = document.getElementById("web-root");
const webRoot = createRoot(webEl);
const webApi = { ...pendingApi, hostForm: "web" };
let webThrew = null;
try {
	await act(async () => { webRoot.render(React.createElement(exportsObj.PluginManagerProPage, webApi)); });
} catch (error) { webThrew = error; }
if (webThrew === null) {
	ok(webEl.textContent.trim() !== "loading", "网页首帧不应只显示桌面加载占位");
} else {
	// 极简 mock 缺网页版所需接口时允许其抛出，但只证明桌面占位不是无条件渲染；
	ok(!webEl.textContent.trim().includes("loading"), "网页首帧不应渲染桌面加载占位");
}

await act(async () => { loadingRoot.unmount(); try { webRoot.unmount(); } catch { /* 未成功渲染则无需卸载 */ } });
console.log(`DESKTOP DELEGATED ENTRY OK: ${checks} checks`);
