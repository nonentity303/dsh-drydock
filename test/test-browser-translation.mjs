#!/usr/bin/env node
/**
 * test-browser-translation.mjs — 1.3.1 浏览器自动翻译 removeChild 回归
 *
 * 事故现场（3080，Edge 自动翻译）：Microsoft Translator 把 React 持有的文本节点替换成
 * <font _mstmutation="1">；装官方可选包后宿主缓存刷新，「缓存已过期」那段文本被条件渲染删掉，
 * React 对已脱离 DOM 的旧 TextNode 调 removeChild → NotFoundError，TabBoundary 显示
 * 「插件管理器渲染出错：…请刷新页面后重试」。
 *
 * 本测试在 jsdom 里用真实 PluginManagerProPage 复刻这个交互：
 *   A. 只靠组件根元素上的 translate="no" / .notranslate：守规翻译器只改写未声明的对照文本，
 *      drydock 子树零改写；点击「启用」后缓存提示消失也不崩、无 boundary 报错。
 *   B. SettingsEntryPanel / ProPage 只读壳也自带根级声明。
 *   C. apply(ctx) 给 documentElement 落 translate="no" + .notranslate + google notranslate meta，
 *      重复 apply 不重复插 meta；dispose 后页面仍保持退出翻译。
 *
 * 只读、离线；无网络、无 spawn。用法：node test/test-browser-translation.mjs（先 node build.mjs）
 */
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(ROOT);
const require = createRequire(import.meta.url);
let checks = 0;
function ok(condition, message) {
	checks += 1;
	if (!condition) throw new Error(message);
}

const bundlePath = join(ROOT, "lib", "client.js");
if (!existsSync(bundlePath)) {
	console.error("[错误] 缺 lib/client.js：先跑 `node build.mjs`。");
	process.exit(1);
}

// ---- 加载 client bundle（与 test-slots03 相同的 __ModuleLoader__ 契约）----
let handoff = null;
const sandbox = {
	window: {
		__ModuleLoader__: {
			load: (h) => { handoff = h; }
		},
		navigator: { language: "en-US" },
		__events: [],
		addEventListener: () => {},
		removeEventListener: () => {},
		dispatchEvent: (event) => { sandbox.window.__events.push(event); return true; }
	},
	CustomEvent: class CustomEvent {
		constructor(type, init) {
			this.type = type;
			this.detail = init ? init.detail : undefined;
		}
	},
	console,
	URL,
	setTimeout,
	clearTimeout,
	setInterval,
	clearInterval
};
vm.runInNewContext(readFileSync(bundlePath, "utf8"), sandbox, { filename: "lib/client.js" });
ok(handoff !== null, "client bundle 未注册 __ModuleLoader__");
const C = handoff.factory((id) => require(id));
for (const name of ["PluginManagerProPage", "SettingsEntryPanel", "apply"]) {
	ok(typeof C[name] === "function", `client 导出缺函数：${name}`);
}

// ---- jsdom 环境（只把 React 挂在宿主侧；bundle 仍跑在 vm sandbox 里）----
const { JSDOM } = require("jsdom");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { act } = require("react-dom/test-utils");

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://127.0.0.1:3080/" });
global.window = dom.window;
global.document = dom.window.document;
Object.defineProperty(global, "navigator", { value: dom.window.navigator, configurable: true });
global.HTMLElement = dom.window.HTMLElement;
global.Node = dom.window.Node;
global.getComputedStyle = dom.window.getComputedStyle;
global.CSS = dom.window.CSS;
const doc = dom.window.document;
sandbox.window.localStorage = dom.window.localStorage;
// 1.3.1 修复在 apply 里读 documentElement；bundle 的 window 是 sandbox 的普通对象，需显式接上 jsdom document
sandbox.window.document = doc;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const settle = (ms = 30) => act(async () => {
	await Promise.resolve();
	await sleep(ms);
});
const stableSource = (value) => ({ getSnapshot: () => value, subscribe: () => () => {} });

/**
 * 模拟 Microsoft Translator（只模拟「遵守网页声明」的行为）：
 * 跳过祖先带 translate="no" 或 .notranslate 的文本；其余文本用新建的 <font _mstmutation="1"> +
 * 新文本节点 replaceChild 掉旧 TextNode（旧节点脱离 DOM、仅 React fiber 仍指向它）。
 * 不遵守声明的翻译器（或未加声明的旧 DOM）会改写全部文本并触发本测试针对的崩溃。
 */
const simulateTranslation = (scope) => {
	const walker = doc.createTreeWalker(scope, dom.window.NodeFilter.SHOW_TEXT);
	const targets = [];
	while (walker.nextNode()) {
		const node = walker.currentNode;
		if (!node.nodeValue || !node.nodeValue.trim()) continue;
		if (!node.parentElement || node.parentElement.closest("script,style")) continue;
		if (node.parentElement.closest('[translate="no"], .notranslate')) continue;
		targets.push(node);
	}
	for (const node of targets) {
		const font = doc.createElement("font");
		font.setAttribute("_mstmutation", "1");
		font.appendChild(doc.createTextNode(node.nodeValue));
		node.parentNode.replaceChild(font, node);
	}
	return targets.length;
};

const mount = async (element, host = doc.body) => {
	const container = doc.createElement("div");
	host.appendChild(container);
	const root = createRoot(container);
	await act(async () => { root.render(element); });
	await settle(60);
	return {
		container,
		close: async () => {
			await act(async () => { root.unmount(); });
			container.remove();
		}
	};
};

const labels = {
	officialIntro: "以下为引擎自带的官方可选组合包，启用后会安装到当前 profile。",
	officialTitle: "官方可选模块", officialOptional: "官方可选", officialNotEnabled: "未启用",
	officialEnabled: "已启用", officialInstalled: "已安装", officialInstall: "启用",
	officialInstalling: "启用中…", officialDisable: "停用", officialRefresh: "刷新",
	installHint: "『启用』会通过 pnpm 安装该组合包，可能需要一些时间。",
	officialRefreshOk: "已刷新", loading: "加载中…", retry: "重试"
};
const t = (key) => labels[key] ?? key;

/** 正常可写的官方 web 策略：主面板不应把策略/调试信息常驻在页头。 */
const makeLocalPolicy = () => ({
	adapter: "official-web", mode: "local", code: "ok", reason: "",
	probe: { version: "0.3.0-rc.5", phase: "ok", fastMs: 1 },
	values: {}, source: {}, issues: [],
	capabilities: ["local", "repair", "market", "scenarios"].reduce((all, key) => ({ ...all, [key]: { allow: true, reason: "" } }), {})
});

/** 官方可选包 fixture：安装前有 cachedAt 且 stale=true，安装后宿主缓存刷新为 cachedAt=null、stale=false。 */
const makeOfficialFixture = () => {
	let installed = false;
	let enabled = false;
	const hostApi = {
		officialBundles: async () => ({
			ok: true,
			available: true,
			bundles: [{ name: "@deepseek-ai/dsh-experimental-voice-input-bundle", version: "0.1.7-rc.2", description: "voice", enabled, installed, optional: true }],
			exemptions: {},
			cachedAt: installed ? null : "2026-12-26T04:00:00.000Z",
			ageMs: 1,
			stale: !installed,
			fromCache: true,
			degraded: false,
			reason: null
		}),
		officialSetBundleEnabled: async (name, en) => {
			await sleep(25);
			installed = true;
			enabled = en;
			return { ok: true, message: "ok" };
		}
	};
	const props = {
		t,
		list: async () => ({ profileName: "web", hostForm: "web", entries: [], sources: [], policy: makeLocalPolicy() }),
		setSources: async () => ({ profileName: "web", entries: [], sources: [] }),
		officialApi: null,
		officialBundles: hostApi.officialBundles,
		officialSetBundleEnabled: hostApi.officialSetBundleEnabled,
		officialItemsSource: stableSource([]),
		renderSlot: () => null,
		modernSlots: true,
		pluginTabsSource: stableSource([]),
		marketSearch: async () => ({ items: [] })
	};
	return { props, state: () => ({ installed, enabled }) };
};

// ---- A. 主面板：真实组件 + 真实缓存失效文本变化，根级声明挡住守规翻译器 ----
{
	const fixture = makeOfficialFixture();
	const stage = doc.createElement("div");
	const control = doc.createElement("div");
	control.id = "translator-control";
	control.textContent = "MS Translator control text";
	stage.appendChild(control);
	doc.body.appendChild(stage);
	ok(doc.documentElement.getAttribute("translate") === null, "组件层验收前 html 不应已有 translate=no（确保测的是根元素声明）");

	const view = await mount(React.createElement(C.PluginManagerProPage, fixture.props), stage);
	const panel = view.container.querySelector('[data-plugin-panel="drydock"]');
	ok(panel !== null, "ProPage 未渲染出主面板 [data-plugin-panel=drydock]");
	ok(panel.getAttribute("translate") === "no", "ProPage 根 section 缺 translate=no");
	ok(panel.classList.contains("notranslate"), "ProPage 根 section 缺 .notranslate");
	ok(view.container.textContent.includes(labels.officialIntro), "官方可选模块说明未渲染，fixture 状态不对");
	ok(view.container.querySelector('[data-drydock-policy]') === null, "正常可写的管理器不应在顶部渲染策略调试卡片");
	ok(!view.container.textContent.includes("生效配置与能力") && !view.container.textContent.includes("official-web · local"), "正常可写的管理器仍显示策略调试卡片标题或策略摘要");

	const wrapped = simulateTranslation(stage);
	ok(wrapped === 1 && control.querySelectorAll("font").length === 1, `翻译模拟应只改写未受保护的对照文本（实际改写 ${wrapped} 个）`);
	ok(view.container.querySelectorAll("font").length === 0, "声明了 translate=no 的 drydock 子树不应被翻译模拟改写");

	const enableButton = Array.from(view.container.querySelectorAll("button")).find((b) => b.textContent === labels.officialInstall);
	ok(enableButton !== undefined, "官方可选包列表缺少「启用」按钮");
	let escaped = null;
	try {
		await act(async () => {
			enableButton.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
		});
		await settle(140);
	} catch (error) {
		escaped = error;
	}
	ok(escaped === null, `启用官方可选包时出现未捕获异常：${escaped && escaped.message}`);
	ok(!view.container.textContent.includes("插件管理器渲染出错"), "启用后仍出现边界错误「插件管理器渲染出错」（旧 TextNode 被翻译替换导致 removeChild 崩）");
	ok(view.container.querySelectorAll("font").length === 0, "启用后的 drydock 子树不应有翻译器 <font>");
	ok(fixture.state().installed === true, "启用回调未执行，交互没有走到缓存刷新");
	await view.close();
	stage.remove();
}

// ---- B. 其它自带根级声明的导出面板 ----
{
	const view = await mount(React.createElement(C.SettingsEntryPanel, { t: (key) => key, openSidebar: () => {} }));
	const root = view.container.firstElementChild;
	ok(root !== null, "SettingsEntryPanel 未渲染");
	ok(root.getAttribute("translate") === "no" && root.classList.contains("notranslate"), "SettingsEntryPanel 根缺 translate=no / .notranslate");
	await view.close();
}
{
	const fixture = makeOfficialFixture();
	const policy = {
		adapter: "test", mode: "read-only", code: "ok", reason: "",
		probe: { version: "0.3.0-rc.5", phase: "ready", fastMs: 1 },
		values: {}, source: {}, issues: [],
		capabilities: { local: { allow: false, reason: "只读测试" } }
	};
	const snapshot = { profileName: "web", hostForm: "web", entries: [], sources: [], policy };
	const view = await mount(React.createElement(C.PluginManagerProPage, {
		...fixture.props,
		list: async () => snapshot
	}));
	const root = view.container.firstElementChild;
	ok(root !== null && root.querySelector('[data-drydock-policy="read-only"]') !== null, "只读策略快照应渲染只读壳");
	ok(root.getAttribute("translate") === "no" && root.classList.contains("notranslate"), "ProPage 只读壳根缺 translate=no / .notranslate");
	await view.close();
}

// ---- C. apply(ctx)：页面级 opt-out、幂等、dispose 后保持 ----
const runApply = async () => {
	sandbox.window.location = { protocol: "http:" };
	sandbox.window.__DSH_BOOT__ = { release: { version: "0.3.0-rc.5" }, entries: [] };
	const pending = [];
	const savedConsole = sandbox.console;
	sandbox.console = { warn: () => {}, log: () => {}, error: () => {} };
	const slots = {
		inject: (name, callback) => {
			try {
				const result = callback();
				if (result !== null && result !== undefined && typeof result.next === "function") {
					const step = result.next();
					const value = step && step.value;
					if (value && typeof value.then === "function") pending.push(value.catch(() => {}));
				}
			} catch { /* 仅需让 apply 走完；槽位注册细节由 test-slots03 负责 */ }
			return () => {};
		},
		register: () => () => {},
		entriesOfSlot: () => [],
		getVersion: () => 0,
		subscribe: () => () => {},
		specOf: (name) => ({ "settings.section": { kind: "list" }, "sidebar.panellist": { kind: "list" }, "main": { kind: "list" }, "sidebar.right.pane.tab": { kind: "list" } }[name])
	};
	const locale = {
		register: () => () => {},
		bind: () => (key) => key,
		getSnapshot: () => ({ revision: 0 }),
		subscribe: () => () => {}
	};
	const remote = {
		$mount: async () => async () => {},
		pluginManagerPro: {
			list: async () => ({ ok: true, value: { profileName: "web", hostForm: "web", entries: [], sources: [] } })
		}
	};
	const makeScope = () => ({
		remote,
		locale,
		slots,
		effect: (fn) => {
			const dispose = fn();
			return () => { if (typeof dispose === "function") dispose(); };
		}
	});
	const ctx = {
		remote,
		locale,
		slots,
		inject: (deps, callback) => {
			const scope = makeScope();
			if (Array.isArray(deps) && deps.includes("layout")) {
				scope.layout = { selectPanel: () => {} };
				scope.reflect = { provide: () => () => {} };
				scope.get = () => undefined;
			}
			const result = callback(scope);
			if (result !== undefined && result !== null && typeof result.then === "function") pending.push(result.catch(() => {}));
			return { dispose: async () => {} };
		}
	};
	try {
		const dispose = await C.apply(ctx);
		await Promise.all(pending);
		await sleep(25);
		await dispose();
	} finally {
		sandbox.console = savedConsole;
	}
};

const html = doc.documentElement;
ok(html.getAttribute("translate") === null, "apply 前的组件测试不应改动 html");
await runApply();
const metaSelector = 'meta[name="google"][content="notranslate"]';
ok(html.getAttribute("translate") === "no", "apply 后 html 缺 translate=no");
ok(html.classList.contains("notranslate"), "apply 后 html 缺 .notranslate");
ok(doc.head.querySelectorAll(metaSelector).length === 1, "apply 后应恰好有一个 google notranslate meta");
ok(html.getAttribute("translate") === "no" && doc.head.querySelectorAll(metaSelector).length === 1, "dispose 后页面级退出翻译应保持（防 HMR 新旧实例互拆 / 页面中途恢复翻译）");

// 页面级声明下，守规翻译器整页零改写（包括 apply 自己挂出来的动态节点）
const docControl = doc.createElement("div");
docControl.textContent = "document-level translation control";
doc.body.appendChild(docControl);
ok(simulateTranslation(doc.body) === 0 && docControl.querySelectorAll("font").length === 0, "html translate=no 后守规翻译器不应再改写页面文本");
docControl.remove();

await runApply();
ok(doc.head.querySelectorAll(metaSelector).length === 1, "重复 apply 不应重复插入 google notranslate meta");
ok(html.getAttribute("translate") === "no" && html.classList.contains("notranslate"), "重复 apply 后页面级退出翻译仍在");

console.log(`BROWSER TRANSLATION OK: ${checks} checks`);
process.exit(0);
