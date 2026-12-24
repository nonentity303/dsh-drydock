// test-right-dock.mjs — 1.3.0-rc.3 官方右侧栏「快速检查与修复」与悬浮球入口的行为测试
// 用法: node build.mjs && node test/test-right-dock.mjs（lib/client.js 是构建产物、不入库）
// 覆盖：① 源码静态约束（不再 window.open("/rescue")、座位/服务轮询/inject 数组不变、球文案保留）
//       ② 悬浮球单击 → 官方右侧栏 tab（openTab 传对 kind，不 fetch、不 window.open）
//       ③ 右侧栏服务晚到（启动竞态）→ 点球短等后仍开 tab；服务缺失时轮询到出现为止
//       ④ 回退：座位缺席 / openTab 抛错 / 服务拿不到 → 打开外部控制台（启动器实报端口或 3081，绝不 /rescue）
//       ⑤ window.open 返回 null / 抛错 → 出现含地址的非阻塞提示
//       ⑥ tab 内容真实渲染 RescuePanel：标题、user 插件清单（不含 builtin）、诊断被调用
//       ⑦ cleanup：球移除、tab 与 seat 注册释放、等待轮询定时器清除
//       ⑧ 重复 apply/cleanup：cleanup 幂等；卸载后同进程重挂不残留、可重新注册并打开
//       ⑨ cleanup 后服务晚到：轮询定时器已停，不再注册右侧栏 tab
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import { JSDOM } from "jsdom";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react-dom/test-utils";

const require = createRequire(import.meta.url);
const SOURCE_PATH = "src/client.jsx";
const BUNDLE_PATH = "lib/client.js";
const LAUNCHER_HEALTH_FALLBACK = "http://127.0.0.1:3081/plugins#health";

if (!existsSync(BUNDLE_PATH)) {
	console.error("[错误] 缺 lib/client.js：它是构建产物、已不入库。先跑 `node build.mjs`（或 `npm test`，会先构建）。");
	process.exit(1);
}
const source = readFileSync(SOURCE_PATH, "utf8");
const bundle = readFileSync(BUNDLE_PATH, "utf8");

// ---- 1. 源码静态约束（不依赖构建产物）
{
	assert.ok(!/window\.open\(\s*["'`]\/rescue["'`]/.test(source), "悬浮球不得再默认 window.open('/rescue')");
	assert.ok(source.includes('"sidebar.right.pane.tab"'), "应通过 sidebar.right.pane.tab 座位接入官方右侧栏");
	assert.ok(source.includes('scope.get("sidebarRightTabs")') && source.includes('scope.get("sidebarRight")'), "应以 scope.get 轮询可选服务");
	assert.ok(source.includes('key: RESCUE_DOCK_ID'), "tab 本体 seat 的 key 必须是 tab 类型 id");
	assert.ok(source.includes("RESCUE_DOCK_POLL_MS") && source.includes("RESCUE_DOCK_POLL_MAX"), "等服务就绪的轮询应有上限");
	assert.ok(source.includes("RESCUE_DOCK_CLICK_WAIT_MS"), "点球时应为启动竞态留短等待");
	// 原有悬浮球文案 / 拖动 / 位置记忆 / 清理必须保留
	assert.ok(source.includes('rescueBall.textContent = "🛟"'));
	assert.ok(source.includes('rescueBall.title = "DSH 救援中心（可拖动换位；单击打开。设置页不可用时的救援入口）"'));
	assert.ok(source.includes('rescueBall.setAttribute("aria-label", "DSH 救援中心")'));
	assert.ok(source.includes('"dsh-rescue-ball"') && source.includes("pointerdown") && source.includes("pointermove"), "悬浮球拖动/位置记忆必须保留");
	const injectMatch = source.match(/const inject = \[([\s\S]*?)\];/);
	assert.ok(injectMatch, "找不到 inject 数组");
	const injectNames = [...injectMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
	assert.deepEqual(injectNames, ["slots", "locale", "remote"], "inject 数组不得加入可选服务（旧宿主会 park 插件）");
	console.log("RESULT: PASS - 源码静态约束（无 /rescue 默认打开；右侧栏座位/服务轮询/点击短等；inject 数组不变；球文案与拖动保留）");
}

// ---- 2. jsdom + __ModuleLoader__ 契约加载 client bundle
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://127.0.0.1:3080/" });
global.window = dom.window;
global.document = dom.window.document;
Object.defineProperty(global, "navigator", { value: dom.window.navigator, configurable: true });
global.HTMLElement = dom.window.HTMLElement;
global.Node = dom.window.Node;
global.getComputedStyle = dom.window.getComputedStyle;
global.CSS = dom.window.CSS;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
dom.window.localStorage.clear();

let handoff = null;
dom.window.__DSH_BOOT__ = { release: { version: "0.2.2-rc.5" } };
dom.window.__ModuleLoader__ = { load: (h) => { handoff = h; } };

let currentFetch = async () => { throw new Error("fetch 未配置"); };
let currentOpen = () => null;
dom.window.fetch = (...args) => currentFetch(...args);
Object.defineProperty(dom.window, "open", { value: (...args) => currentOpen(...args), configurable: true, writable: true });

const sandbox = {
	window: dom.window,
	document: dom.window.document,
	navigator: dom.window.navigator,
	localStorage: dom.window.localStorage,
	fetch: (...args) => currentFetch(...args),
	console,
	URL,
	setTimeout,
	clearTimeout,
	setInterval,
	clearInterval,
	queueMicrotask,
	AbortController
};
vm.createContext(sandbox);
vm.runInContext(bundle, sandbox, { filename: BUNDLE_PATH });
if (!handoff) throw new Error("bundle did not register");
const exportsObj = handoff.factory((id) => require(id));
const { apply, inject } = exportsObj;
assert.equal(typeof apply, "function", "bundle 应导出 apply");
assert.deepEqual([...inject], ["slots", "locale", "remote"], "构建产物里的 inject 数组应为 [slots, locale, remote]");
console.log(`RESULT: PASS - bundle 加载成功（${bundle.length} bytes，exports.apply 可用，inject 不变）`);

// ---- 3. 测试脚手架
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, label, timeout = 2500) {
	const start = Date.now();
	while (Date.now() - start < timeout) {
		if (predicate()) return true;
		await sleep(10);
	}
	assert.ok(predicate(), `等待超时：${label}`);
	return true;
}
const DEFAULT_ENTRIES = [
	{ entryId: "u1", configId: "user-demo", moduleName: "user-demo", packageName: "user-demo", origin: "user", description: "示例用户插件" },
	{ entryId: "b1", configId: "builtin-demo", moduleName: "@deepseek-ai/builtin-demo", packageName: "@deepseek-ai/builtin-demo", origin: "builtin", description: "内置插件" }
];
const BALL_SELECTOR = 'button[aria-label="DSH 救援中心"]';

function createHarness(opts = {}) {
	const {
		hostForm = "desktop",
		locale = "zh",
		sidebarPresent = true,
		servicesPresent = true,
		manualServices = false,
		openTabThrows = false,
		launcherUrl = null,
		fetchFails = false,
		openBehavior = "object", // object | null | throw
		listDelayMs = 0,
		entries = DEFAULT_ENTRIES
	} = opts;

	const calls = {
		featureDispose: 0, remoteDispose: 0, localeDispose: 0, list: 0, diagnose: 0,
		openTab: [], opens: [], fetch: [], tabs: [], seats: [], tabDisposed: 0, seatDisposed: 0, slotCleanups: 0
	};
	let tables = null;
	const t = (key) => {
		const table = tables !== null && tables[locale] !== undefined ? tables[locale] : null;
		const value = table !== null ? table[key] : undefined;
		return typeof value === "string" ? value : key;
	};
	const activeKinds = new Set();
	const makeTabsService = () => ({
		register(definition) {
			calls.tabs.push(definition);
			const kind = definition?.kind;
			if (activeKinds.has(kind)) throw new Error(`重复注册 kind: ${kind}`);
			activeKinds.add(kind);
			let disposed = false;
			return () => {
				if (disposed) return;
				disposed = true;
				activeKinds.delete(kind);
				calls.tabDisposed += 1;
			};
		}
	});
	const makeCtrlService = () => ({
		openTab(kind) {
			calls.openTab.push(kind);
			if (openTabThrows) throw new Error("openTab boom");
		}
	});
	let tabsService;
	let ctrlService;
	if (servicesPresent) {
		tabsService = makeTabsService();
		ctrlService = makeCtrlService();
	}
	const provideServices = () => {
		if (tabsService === undefined) tabsService = makeTabsService();
		if (ctrlService === undefined) ctrlService = makeCtrlService();
	};
	const scopeGet = (name) => {
		if (name === "sidebarRightTabs") return tabsService;
		if (name === "sidebarRight") return ctrlService;
		return undefined;
	};
	const slots = {
		specOf: (name) => (name === "settings.section" ? { kind: "single" } : undefined),
		inject(name, factory) {
			if (!sidebarPresent || name !== "sidebar.right.pane.tab") return undefined;
			const result = factory();
			if (typeof result === "function") {
				return () => { calls.slotCleanups += 1; result(); };
			}
			return result;
		},
		register(options, render) {
			if (options?.name === "sidebar.right.pane.tab") {
				calls.seats.push({ options, render });
				let disposed = false;
				return () => {
					if (disposed) return;
					disposed = true;
					calls.seatDisposed += 1;
				};
			}
			return () => {};
		}
	};
	const pro = {
		list: () => {
			calls.list += 1;
			const respond = () => ({ ok: true, value: { profileName: "desktop", hostForm, entries, sources: [] } });
			if (listDelayMs > 0) return new Promise((resolve) => setTimeout(() => resolve(respond()), listDelayMs));
			return Promise.resolve(respond());
		},
		diagnose: () => { calls.diagnose += 1; return Promise.resolve({ ok: true, value: { issues: [] } }); },
		getRescueConfig: () => Promise.resolve({ ok: true, value: { autoQuarantine: false } }),
		getDownloadConfig: () => Promise.resolve({ ok: true, value: { dir: "C:/tmp/dsh-downloads" } })
	};
	const featureScope = {
		remote: { pluginManagerPro: pro },
		locale: { bind: () => t, getSnapshot: () => ({ revision: 0 }), subscribe: () => () => {} },
		slots,
		get: scopeGet
	};
	const injectFn = (names, callback) => {
		const list = Array.isArray(names) ? names : [names];
		if (list.includes("remote.pluginManagerPro")) {
			callback(featureScope);
			return { dispose: async () => { calls.featureDispose += 1; } };
		}
		if (list.includes("remote.pluginManager")) {
			callback({ remote: {}, slots, get: scopeGet, locale: { bind: () => t } });
			return { dispose: async () => {} };
		}
		if (list.includes("layout")) {
			callback({ get: () => undefined, layout: undefined, effect: () => {} });
			return { dispose: async () => {} };
		}
		return { dispose: async () => {} };
	};
	const ctx = {
		remote: { $mount: async () => async () => { calls.remoteDispose += 1; } },
		locale: {
			register: (ns, value) => { tables = value; return () => { calls.localeDispose += 1; }; },
			bind: () => t
		},
		inject: injectFn
	};

	currentFetch = async (url) => {
		calls.fetch.push(String(url));
		if (fetchFails) throw new Error("fetch 失败");
		if (String(url) === "/plugins-launcher") return { ok: true, json: async () => ({ url: launcherUrl }) };
		throw new Error(`unexpected fetch: ${url}`);
	};
	currentOpen = (...args) => {
		calls.opens.push(args);
		if (openBehavior === "throw") throw new Error("window.open 被拦截");
		if (openBehavior === "null") return null;
		return { closed: false };
	};

	return {
		calls,
		ctx,
		t,
		provideServices,
		apply: () => apply(ctx),
		ball: () => dom.window.document.querySelector(BALL_SELECTOR),
		clickBall: (insideAct = true) => {
			const ball = dom.window.document.querySelector(BALL_SELECTOR);
			assert.ok(ball !== null, "应存在悬浮球");
			const doClick = () => ball.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
			return insideAct ? act(async () => { doClick(); await sleep(5); }) : (doClick(), sleep(5));
		}
	};
}

async function scenario(name, run) {
	dom.window.localStorage.clear();
	for (const el of [...dom.window.document.body.children]) el.remove();
	await run();
	for (const node of [...dom.window.document.body.children]) node.remove();
	console.log(`RESULT: PASS - ${name}`);
}

// ---- 场景 A：官方右侧栏就绪 → 点球打开 tab（openTab 传 drydock-rescue），不 fetch、不 window.open
await scenario("悬浮球 → 官方右侧栏 tab（座位注册、openTab、不打开 /rescue、不请求启动器）", async () => {
	const h = createHarness();
	let cleanup;
	await act(async () => { cleanup = await h.apply(); });
	assert.ok(h.ball() !== null, "apply 后应挂上悬浮球");
	await waitFor(() => h.calls.tabs.length === 1 && h.calls.seats.length === 1, "右侧栏 tab 注册");
	assert.equal(h.calls.tabs[0].id, "dsh-drydock/rescue", "tab 类型 id");
	assert.equal(h.calls.tabs[0].kind, "drydock-rescue", "tab kind");
	assert.equal(h.calls.tabs[0].keepMounted, true, "keepMounted 必须为 true（保住挂载的 React 树）");
	assert.equal(h.calls.tabs[0].title(), "快速检查与修复", "guide/tab 标题");
	assert.equal(h.calls.tabs[0].guide.length, 1, "应有一条 guide 描述");
	assert.equal(typeof h.calls.tabs[0].guide[0].icon, "function", "guide icon 应为组件");
	assert.equal(h.calls.seats[0].options.name, "sidebar.right.pane.tab", "seat 座位名");
	assert.equal(h.calls.seats[0].options.key, "dsh-drydock/rescue", "seat 的 key 必须等于 tab 类型 id");
	assert.equal(typeof h.calls.seats[0].render, "function", "seat 应带渲染函数");
	await h.clickBall();
	assert.deepEqual(h.calls.openTab, ["drydock-rescue"], "openTab 必须收到 kind 而非 id");
	assert.equal(h.calls.opens.length, 0, "右侧栏就绪时不得 window.open");
	assert.equal(h.calls.fetch.length, 0, "右侧栏就绪时不得请求 /plugins-launcher");
	assert.equal(dom.window.document.querySelectorAll("[data-drydock-rescue-hint]").length, 0, "成功时不应出现回退提示");
	await act(async () => { await cleanup(); });
	assert.equal(h.ball(), null, "cleanup 后悬浮球应被移除");
	assert.ok(h.calls.slotCleanups >= 1, "cleanup 应释放座位注入");
	assert.ok(h.calls.seatDisposed >= 1, "cleanup 应释放 tab 本体 seat");
	assert.ok(h.calls.tabDisposed >= 1, "cleanup 应释放 tab 类型注册");
});

// ---- 场景 B：启动竞态 → feature 回调还没跑完时点球，短等后仍开 tab（而不是立刻回退）
await scenario("启动竞态：点球时 feature 尚未完成 → 短等后打开右侧栏 tab（不早退外部控制台）", async () => {
	const h = createHarness({ listDelayMs: 260 });
	let cleanup;
	await act(async () => { cleanup = await h.apply(); });
	assert.ok(h.ball() !== null, "apply 后应立刻挂上悬浮球");
	assert.equal(h.calls.tabs.length, 0, "刚 apply 完、feature 仍在等 list（尚未注册 tab）");
	await act(async () => {
		h.ball().dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
		await sleep(900);
	});
	assert.deepEqual(h.calls.openTab, ["drydock-rescue"], "短等后应调用 openTab");
	assert.equal(h.calls.opens.length, 0, "短等成功时不得 window.open");
	assert.equal(dom.window.document.querySelectorAll("[data-drydock-rescue-hint]").length, 0, "短等成功时不应出现回退提示");
	await act(async () => { await cleanup(); });
});

// ---- 场景 C：可选服务晚到（启动竞态，get 先拿不到）→ 轮询到服务出现后完成注册
await scenario("右侧栏服务晚到：轮询 scope.get 直到出现并完成 tab 注册（上限内）", async () => {
	const h = createHarness({ sidebarPresent: true, servicesPresent: false });
	let cleanup;
	await act(async () => { cleanup = await h.apply(); });
	await waitFor(() => h.calls.list >= 1, "feature 的 list 调用");
	assert.equal(h.calls.tabs.length, 0, "服务未就绪时不应注册 tab");
	await sleep(350);
	assert.equal(h.calls.tabs.length, 0, "服务未就绪时仍在轮询，不应提前失败或注册");
	h.provideServices();
	await waitFor(() => h.calls.tabs.length === 1 && h.calls.seats.length === 1, "服务出现后注册 tab");
	await h.clickBall();
	assert.deepEqual(h.calls.openTab, ["drydock-rescue"], "服务晚到后点球仍走右侧栏");
	assert.equal(h.calls.opens.length, 0, "服务晚到后成功时不回退 window.open");
	await act(async () => { await cleanup(); });
});

// ---- 场景 D：座位缺席（旧宿主）→ 回退外部控制台：用启动器实报端口
await scenario("座位缺席（旧宿主）：点球回退外部控制台（启动器实报端口 4999）", async () => {
	const h = createHarness({ sidebarPresent: false, launcherUrl: "http://127.0.0.1:4999" });
	let cleanup;
	await act(async () => { cleanup = await h.apply(); });
	await waitFor(() => h.calls.list >= 1, "feature 的 list 调用");
	await sleep(30);
	assert.equal(h.calls.tabs.length, 0, "座位缺席时不应注册 tab");
	await h.clickBall();
	assert.deepEqual(h.calls.openTab, [], "不应调用 openTab");
	assert.equal(h.calls.opens.length, 1, "应 window.open 一次");
	assert.equal(h.calls.opens[0][0], "http://127.0.0.1:4999/plugins#health", "使用启动器实报端口，不是 /rescue");
	assert.ok(!String(h.calls.opens[0][0]).includes("/rescue"), "绝不能打开 /rescue");
	assert.equal(dom.window.document.querySelectorAll("[data-drydock-rescue-hint]").length, 0, "window.open 正常返回时不应出现提示");
	await act(async () => { await cleanup(); });
});

// ---- 场景 E：openTab 抛错 + 启动器地址取不到 → 回退默认 3081
await scenario("openTab 抛错且 /plugins-launcher 取不到地址 → 回退默认 3081 外部控制台", async () => {
	const h = createHarness({ sidebarPresent: true, servicesPresent: true, openTabThrows: true, fetchFails: true });
	let cleanup;
	await act(async () => { cleanup = await h.apply(); });
	await waitFor(() => h.calls.tabs.length === 1, "右侧栏 tab 注册");
	await h.clickBall();
	assert.deepEqual(h.calls.openTab, ["drydock-rescue"], "应尝试打开右侧栏 tab");
	assert.equal(h.calls.fetch.length, 1, "应尝试解析启动器地址");
	assert.equal(h.calls.opens.length, 1, "应回退 window.open 一次");
	assert.equal(h.calls.opens[0][0], LAUNCHER_HEALTH_FALLBACK, "地址解析失败时用默认 3081");
	assert.ok(!String(h.calls.opens[0][0]).includes("/rescue"), "绝不能打开 /rescue");
	await act(async () => { await cleanup(); });
});

// ---- 场景 F：window.open 抛错 → 出现含地址的非阻塞提示（role=status）
await scenario("window.open 抛错：出现含外部控制台地址的非阻塞提示（role=status）", async () => {
	const h = createHarness({ sidebarPresent: false, openBehavior: "throw", launcherUrl: "http://127.0.0.1:4999" });
	let cleanup;
	await act(async () => { cleanup = await h.apply(); });
	await waitFor(() => h.calls.list >= 1, "feature 的 list 调用");
	await sleep(30);
	await h.clickBall();
	assert.equal(h.calls.opens.length, 1, "应尝试 window.open");
	const hint = dom.window.document.querySelector("[data-drydock-rescue-hint]");
	assert.ok(hint !== null, "window.open 抛错后应出现提示");
	assert.equal(hint.getAttribute("role"), "status", "提示应为 role=status");
	assert.ok(hint.textContent.includes("http://127.0.0.1:4999/plugins#health"), `提示应包含地址，实际：${hint.textContent}`);
	assert.ok(hint.textContent.includes("右侧栏不可用"), `提示应说明回退原因，实际：${hint.textContent}`);
	await act(async () => { await cleanup(); });
	assert.equal(dom.window.document.querySelector("[data-drydock-rescue-hint]"), null, "cleanup 时提示也应清理");
});

// ---- 场景 G：桌面壳 window.open(http) 返回 null（已转系统浏览器）→ 仍给出含地址的提示（不误报成功）
await scenario("window.open 返回 null（桌面壳转系统浏览器/被拦截）：出现含地址提示", async () => {
	const h = createHarness({ sidebarPresent: false, openBehavior: "null", launcherUrl: "http://127.0.0.1:4999" });
	let cleanup;
	await act(async () => { cleanup = await h.apply(); });
	await waitFor(() => h.calls.list >= 1, "feature 的 list 调用");
	await sleep(30);
	await h.clickBall();
	assert.equal(h.calls.opens.length, 1, "应尝试 window.open");
	const hint = dom.window.document.querySelector("[data-drydock-rescue-hint]");
	assert.ok(hint !== null, "window.open 返回 null 时也应给出提示（无法与弹窗拦截区分）");
	assert.ok(hint.textContent.includes("http://127.0.0.1:4999/plugins#health"), "提示应包含地址");
	await act(async () => { await cleanup(); });
});

// ---- 场景 H：tab 内容真实渲染 RescuePanel（仅 user 插件、标题、诊断）
await scenario("tab 内容渲染：RescuePanel 真实挂载，标题/诊断生效，managed 只列 user 插件", async () => {
	const h = createHarness({ entries: DEFAULT_ENTRIES });
	let cleanup;
	await act(async () => { cleanup = await h.apply(); });
	await waitFor(() => h.calls.tabs.length === 1 && h.calls.seats.length === 1, "右侧栏 tab 注册");
	assert.equal(h.calls.diagnose, 0, "渲染前不应调用诊断");
	const seat = h.calls.seats[0];
	const element = seat.render();
	assert.ok(element !== null && element !== undefined, "seat 渲染函数应返回元素");
	const container = dom.window.document.createElement("div");
	dom.window.document.body.appendChild(container);
	const root = createRoot(container);
	await act(async () => { root.render(element); });
	await waitFor(() => h.calls.diagnose >= 1, "RescuePanel 挂载后调用 diagnose");
	await act(async () => { await sleep(30); });
	const panel = container.querySelector('[data-drydock-rescue-dock="1"]');
	assert.ok(panel !== null, "应渲染 data-drydock-rescue-dock 容器");
	assert.ok(container.textContent.includes("救援中心"), "应显示救援中心标题");
	assert.ok(container.textContent.includes("user-demo"), "managed 应列出 user 插件（configId）");
	assert.ok(!container.textContent.includes("builtin-demo"), "managed 不应列出 builtin 插件");
	assert.ok(container.textContent.includes("C:/tmp/dsh-downloads") || container.textContent.includes("dlDir"), "下载目录应来自 getDownloadConfig");
	assert.equal(h.calls.diagnose, 1, "初始挂载诊断调用一次");
	await act(async () => { await root.unmount(); });
	await act(async () => { await cleanup(); });
});

// ---- 场景 I：重复 apply/cleanup：cleanup 幂等、卸载后重挂不残留
await scenario("重复 apply/cleanup：cleanup 幂等；卸载后重挂可重新注册并打开 tab", async () => {
	const h = createHarness();
	let cleanup1;
	await act(async () => { cleanup1 = await h.apply(); });
	assert.ok(h.ball() !== null, "首次 apply 应挂上悬浮球");
	await waitFor(() => h.calls.tabs.length === 1 && h.calls.seats.length === 1, "首次右侧栏 tab 注册");
	await act(async () => { await cleanup1(); });
	assert.equal(h.ball(), null, "首次 cleanup 后悬浮球应移除");
	assert.equal(h.calls.tabDisposed, 1, "首次 cleanup 应释放 tab 类型注册");
	assert.equal(h.calls.seatDisposed, 1, "首次 cleanup 应释放 tab 本体 seat");
	assert.ok(h.calls.slotCleanups >= 1, "首次 cleanup 应释放座位注入");
	const featureDisposedAfterFirst = h.calls.featureDispose;
	const remoteDisposedAfterFirst = h.calls.remoteDispose;
	const localeDisposedAfterFirst = h.calls.localeDispose;
	await act(async () => { await cleanup1(); });
	assert.equal(h.ball(), null, "二次 cleanup 不得抛错或重建悬浮球");
	assert.equal(h.calls.tabDisposed, 1, "二次 cleanup 不得重复释放 tab 类型");
	assert.equal(h.calls.seatDisposed, 1, "二次 cleanup 不得重复释放 seat");
	assert.equal(h.calls.featureDispose, featureDisposedAfterFirst, "二次 cleanup 不得重复 dispose feature");
	assert.equal(h.calls.remoteDispose, remoteDisposedAfterFirst, "二次 cleanup 不得重复 dispose remote");
	assert.equal(h.calls.localeDispose, localeDisposedAfterFirst, "二次 cleanup 不得重复 dispose locale");
	// 同进程重新 apply：前一次已完整释放，同一 id/kind 必须能再次注册
	let cleanup2;
	await act(async () => { cleanup2 = await h.apply(); });
	assert.equal(dom.window.document.querySelectorAll(BALL_SELECTOR).length, 1, "重挂后应只有一个悬浮球");
	await waitFor(() => h.calls.tabs.length === 2 && h.calls.seats.length === 2, "重挂后右侧栏 tab 重新注册");
	await h.clickBall();
	assert.deepEqual(h.calls.openTab, ["drydock-rescue"], "重挂后 openTab 仍收到 kind");
	assert.equal(h.calls.opens.length, 0, "重挂后成功时不得回退 window.open");
	await act(async () => { await cleanup2(); });
	assert.equal(h.ball(), null, "重挂 cleanup 后悬浮球应移除");
	assert.equal(h.calls.tabDisposed, 2, "重挂 cleanup 应释放第二次 tab 注册");
	assert.equal(h.calls.seatDisposed, 2, "重挂 cleanup 应释放第二次 seat 注册");
});

// ---- 场景 J：cleanup 后轮询定时器已停，服务晚到也不再注册
await scenario("cleanup 释放轮询：服务晚到也不再注册右侧栏 tab", async () => {
	const h = createHarness({ sidebarPresent: true, servicesPresent: false });
	let cleanup;
	await act(async () => { cleanup = await h.apply(); });
	await waitFor(() => h.calls.list >= 1, "feature 的 list 调用");
	await sleep(300); // 让轮询至少跑一轮
	assert.equal(h.calls.tabs.length, 0, "服务未就绪时尚未注册");
	await act(async () => { await cleanup(); });
	h.provideServices();
	await sleep(700); // 若定时器未清，下一个 250ms 轮询就会注册
	assert.equal(h.calls.tabs.length, 0, "cleanup 后轮询定时器必须已清除");
	assert.equal(h.calls.seats.length, 0, "cleanup 后不得再注册 seat");
	assert.equal(h.calls.openTab.length, 0, "cleanup 后不得发生 openTab");
});

console.log("ALL RIGHT-DOCK TESTS PASSED");
