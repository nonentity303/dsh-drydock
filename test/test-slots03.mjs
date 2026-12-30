#!/usr/bin/env node
/**
 * test-slots03.mjs — W4（1.3.0）0.3 槽位适配验收：
 *   1) settings.section 入口迁移（0.2.2 / 0.3 都注册，不再用已消失的 settings.plugins.tab）；
 *   2) 0.2.2-like 只声明 7 个 plugins.* children，0.3-like 声明 10 个（含 add.actions/tab/item.control）；
 *   3) pluginNavigation provide {openList, openItem, openBundle}；
 *   4) 可选槽位注入缺失（同步抛错 / rejection）时 main 与 sidebar.panellist 仍成功注册；
 *   5) 渲染位：plugins.add.actions / plugins.tab / plugins.item.control 按 0.3 语义出槽；
 *   6) 桌面门控不变（shouldTakeOverPluginPage 桌面不接管；桌面仍保留右侧栏救援入口注入）；
 *   7) dsh.client.inject 4 包 + client.jsx inject 表保持。
 *
 * 只读、离线；无网络、无 spawn。用法：node test/test-slots03.mjs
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
const sorted = (list) => [...list].sort();

const bundlePath = join(ROOT, "lib", "client.js");
if (!existsSync(bundlePath)) {
	console.error("[错误] 缺 lib/client.js：先跑 `node build.mjs`。");
	process.exit(1);
}

// ---- 1. 加载 client bundle（vm，不依赖 jsdom；渲染测试随后另建 jsdom 环境）----
let handoff = null;
const sandbox = {
	window: {
		__ModuleLoader__: {
			load: (h) => {
				handoff = h;
			}
		},
		navigator: { language: "en-US" },
		__events: [],
		addEventListener: () => {},
		removeEventListener: () => {},
		dispatchEvent: (event) => {
			sandbox.window.__events.push(event);
			return true;
		}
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
const {
	PluginManagerTab,
	PluginManagerProPage,
	OfficialPluginsPanel,
	apply,
	inject,
	shouldTakeOverPluginPage,
	detectModernPluginSlots,
	pluginSlotChildren,
	safeSlotInject,
	safeRenderSlot
} = C;
for (const [name, fn] of Object.entries({ PluginManagerTab, PluginManagerProPage, OfficialPluginsPanel, apply, shouldTakeOverPluginPage, detectModernPluginSlots, pluginSlotChildren, safeSlotInject, safeRenderSlot })) {
	ok(typeof fn === "function", `client 导出缺函数：${name}`);
}

// ---- 2. 静态契约 ----
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const clientInject = pkg.dsh?.client?.inject;
ok(Array.isArray(clientInject), "package.json 缺 dsh.client.inject");
ok(JSON.stringify(sorted(clientInject)) === JSON.stringify(sorted([
	"@deepseek-ai/dsh-client-ui-renderer",
	"@deepseek-ai/dsh-client-ui-settings",
	"@deepseek-ai/dsh-client-locale",
	"@deepseek-ai/dsh-api-gateway"
])), "dsh.client.inject 4 包清单不符");
ok(JSON.stringify(inject) === JSON.stringify(["slots", "locale", "remote"]), "client.jsx inject 表被改动");

const src = readFileSync(join(ROOT, "src", "client.jsx"), "utf8");
ok(!src.includes('registerSettingsEntry("settings.plugins.tab")') && !src.includes('slots.inject("settings.plugins.tab"') && !src.includes('name: "settings.plugins.tab"'), "client.jsx 仍注册已消失的 settings.plugins.tab");
ok(src.includes('"settings.section"'), "client.jsx 未注册 settings.section");
for (const slot of ["plugins.add.actions", "plugins.tab", "plugins.item.control"]) {
	ok(src.includes(`"${slot}"`), `client.jsx 缺少 0.3 新槽位渲染/声明：${slot}`);
}
ok(src.includes("openList") && src.includes("openItem") && src.includes("openBundle"), "pluginNavigation 缺少 openList/openItem/openBundle");
ok(src.includes('safeSlotInject(scope, "sidebar.panellist"'), "sidebar.panellist 未走安全注入");
ok(src.includes('safeSlotInject(scope, "main"'), "main 未走安全注入");
ok(/shouldTakeOverPluginPage\(pageProtocol, hostForm\)/.test(src), "桌面门控判断被改动");
ok(shouldTakeOverPluginPage("dsh-app:", "web") === false && shouldTakeOverPluginPage("http:", "desktop") === false && shouldTakeOverPluginPage("http:", "web") === true, "shouldTakeOverPluginPage 行为被改动");

// ---- 3. 纯函数：children 集合 / 版本探测 / 安全注入 / 安全渲染 ----
const legacyKeys = sorted(Object.keys(pluginSlotChildren(false)));
ok(JSON.stringify(legacyKeys) === JSON.stringify(sorted([
	"plugins.item", "plugins.bundle.activation", "plugins.bundle.config", "plugins.row.config",
	"plugins.detail.actions", "plugins.detail.badge", "plugins.detail.section"
])), "0.2.x children 应保持旧 7 个");
const modern = pluginSlotChildren(true);
const modernKeys = sorted(Object.keys(modern));
ok(JSON.stringify(modernKeys) === JSON.stringify(sorted([
	"plugins.add.actions", "plugins.tab", "plugins.item", "plugins.item.control",
	"plugins.bundle.activation", "plugins.bundle.config", "plugins.row.config",
	"plugins.detail.actions", "plugins.detail.badge", "plugins.detail.section"
])), "0.3+ children 应为 10 个");
ok(modern["plugins.add.actions"].kind === "list" && modern["plugins.add.actions"].scope === "root", "plugins.add.actions 应为 list/root");
ok(modern["plugins.tab"].kind === "list" && modern["plugins.tab"].scope === "root", "plugins.tab 应为 list/root");
ok(modern["plugins.item.control"].kind === "keyed" && modern["plugins.item.control"].scope === "root", "plugins.item.control 应为 keyed/root");

{
	const saved = sandbox.window.__DSH_BOOT__;
	sandbox.window.__DSH_BOOT__ = { release: { version: "0.2.2-rc.5" } };
	ok(detectModernPluginSlots({}) === false, "0.2.2 应判 legacy");
	sandbox.window.__DSH_BOOT__ = { release: { version: "0.3.0-rc.2" } };
	ok(detectModernPluginSlots({}) === true, "0.3.0 应判 modern");
	sandbox.window.__DSH_BOOT__ = { release: { version: "0.10.0" } };
	ok(detectModernPluginSlots({}) === true, "0.10 应判 modern");
	delete sandbox.window.__DSH_BOOT__;
	ok(detectModernPluginSlots({ specOf: (name) => (name === "settings.section" ? {} : undefined) }) === true, "无版本时仅声明 settings.section 应判 modern");
	ok(detectModernPluginSlots({ specOf: (name) => (name === "settings.section" || name === "settings.plugins.tab" ? {} : undefined) }) === false, "无版本时仍有 settings.plugins.tab 应判 legacy");
	ok(detectModernPluginSlots({}) === false, "探测失败应回落 0.2.x");
	if (saved === undefined) delete sandbox.window.__DSH_BOOT__;
	else sandbox.window.__DSH_BOOT__ = saved;
}
{
	ok(safeSlotInject(null, "x", () => {}) === null, "safeSlotInject 对空 scope 应返回 null");
	ok(safeSlotInject({ slots: {} }, "x", () => {}) === null, "slots.inject 缺失应返回 null");
	let thrown = false;
	try {
		safeSlotInject({ slots: { inject: () => { throw new Error("missing slot (test)"); } } }, "x", () => ({}));
	} catch { thrown = true; }
	ok(!thrown, "safeSlotInject 不得让同步抛错外溢");
	const rejected = safeSlotInject({ slots: { inject: () => Promise.reject(new Error("missing slot (test)")) } }, "x", () => ({}));
	ok(rejected !== null && typeof rejected.then === "function", "safeSlotInject 应返回 promise 供 catch");
	await rejected.catch(() => {});
	ok(safeRenderSlot(undefined, "x", {}) === null, "safeRenderSlot 无 renderSlot 应返回 null");
	ok(safeRenderSlot(() => { throw new Error("render boom"); }, "x", {}) === null, "safeRenderSlot 抛错应降级 null");
	ok(safeRenderSlot(() => "ok", "x", {}) === "ok", "safeRenderSlot 正常返回值透传");
}

// ---- 4. apply(ctx) 行为断言：0.2.2-like / 0.3-like / 缺失槽位 / 桌面门控 ----
const runApply = async ({
	version,
	slotsSpec,
	pid = "http:",
	hostForm = "web",
	failInject = {},
	tabEntries = [],
	pluginNavigation = null
} = {}) => {
	sandbox.window.location = { protocol: pid };
	if (version === undefined) delete sandbox.window.__DSH_BOOT__;
	else sandbox.window.__DSH_BOOT__ = { release: { version }, entries: [] };
	sandbox.window.__events = [];
	const warnings = [];
	const savedConsole = sandbox.console;
	sandbox.console = {
		warn: (...args) => warnings.push(args.map((v) => String(v)).join(" ")),
		log: () => {},
		error: () => {}
	};
	const injected = [];
	const registrations = [];
	const pending = [];
	const injectCalls = [];
	const layoutState = { selectPanels: [], provided: null };
	const getService = (name) => (name === "pluginNavigation" ? pluginNavigation : undefined);
	const slots = {
		inject: (name, callback) => {
			injected.push(name);
			if (failInject[name] === "throw") throw new Error(`slot ${name} missing (test)`);
			if (failInject[name] === "reject") return Promise.reject(new Error(`slot ${name} rejected (test)`));
			try {
				const r = callback();
				if (r !== null && r !== undefined && typeof r.next === "function") {
					const step = r.next();
					if (step !== null && step !== undefined && step.value !== null && step.value !== undefined && typeof step.value.then === "function") {
						step.value.catch(() => {});
					}
				}
			} catch { /* 记录注册即可 */ }
			return () => {};
		},
		register: (options) => {
			registrations.push(options);
			return () => {};
		},
		entriesOfSlot: (name) => (name === "plugins.tab" ? tabEntries : []),
		getVersion: () => 0,
		subscribe: () => () => {},
		specOf: (name) => (slotsSpec && Object.prototype.hasOwnProperty.call(slotsSpec, name) ? slotsSpec[name] : undefined)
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
			list: async () => ({ ok: true, value: { profileName: hostForm === "desktop" ? "desktop" : "web", hostForm, entries: [], sources: [] } })
		}
	};
	const makeScope = () => ({
		remote,
		locale,
		slots,
		get: getService,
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
		get: getService,
		inject: (deps, callback) => {
			injectCalls.push(Array.isArray(deps) ? deps.join(",") : String(deps));
			const scope = makeScope();
			if (Array.isArray(deps) && deps.includes("layout")) {
				scope.layout = { selectPanel: (id) => layoutState.selectPanels.push(id) };
				scope.reflect = { provide: (name, value) => { layoutState.provided = { name, value }; return () => {}; } };
				scope.get = () => undefined;
			}
			const result = callback(scope);
			if (result !== undefined && result !== null && typeof result.then === "function") pending.push(result);
			return { dispose: async () => {} };
		}
	};
	try {
		const dispose = await apply(ctx);
		await Promise.all(pending);
		await new Promise((resolve) => setTimeout(resolve, 25));
		await dispose();
	} finally {
		sandbox.console = savedConsole;
	}
	const main = registrations.find((r) => r.name === "main");
	return {
		injected,
		registrations,
		main,
		settings: registrations.find((r) => r.name === "settings.section"),
		layout: injectCalls.includes("layout"),
		provided: layoutState.provided,
		selectPanels: layoutState.selectPanels,
		warnings,
		events: sandbox.window.__events
	};
};

const expectedSlots = sorted(["settings.section", "sidebar.panellist", "main", "sidebar.right.pane.tab"]);
const assertNav = (result, label) => {
	ok(result.provided !== null && result.provided.name === "pluginNavigation", `${label}：未 provide pluginNavigation`);
	const nav = result.provided.value;
	ok(typeof nav.openList === "function" && typeof nav.openItem === "function" && typeof nav.openBundle === "function", `${label}：pluginNavigation 缺 openList/openItem/openBundle`);
	result.selectPanels.length = 0;
	nav.openList();
	ok(JSON.stringify(result.selectPanels) === JSON.stringify(["plugins"]), `${label}：openList 应选 plugins 面板`);
	nav.openItem("acme-mod");
	ok(result.selectPanels.length === 2 && result.selectPanels[1] === "plugins", `${label}：openItem 应先选 plugins 面板`);
	const lastEvent = result.events[result.events.length - 1];
	ok(lastEvent && lastEvent.type === "dsh-drydock:open-plugin-item" && lastEvent.detail?.id === "acme-mod", `${label}：openItem 应派发 open-plugin-item 事件`);
	nav.openBundle("acme-mod");
	ok(result.selectPanels[result.selectPanels.length - 1] === "plugins", `${label}：openBundle 兼容路径失效`);
};

// 4a) 0.2.2-like：有 settings.section + settings.plugins.tab（官方旧清单声明）
const legacy = await runApply({
	version: "0.2.2-rc.5",
	slotsSpec: { "settings.section": { kind: "list" }, "settings.plugins.tab": { kind: "list" } }
});
ok(JSON.stringify(sorted(legacy.injected)) === JSON.stringify(expectedSlots), "0.2.2-like：应只注入 settings.section/sidebar.panellist/main");
ok(JSON.stringify(sorted(Object.keys(legacy.main.children))) === JSON.stringify(legacyKeys), "0.2.2-like：main children 应保持 7 个旧槽位");
ok(legacy.settings.inject().modernSlots === false, "0.2.2-like：modernSlots 应为 false");
ok(legacy.settings.inject().pluginTabsSource.getSnapshot().length === 0, "0.2.2-like：pluginTabsSource 应为空源");
assertNav(legacy, "0.2.2-like");
ok(legacy.warnings.length === 0, `0.2.2-like：不应有注入告警（${legacy.warnings.join(" | ")}）`);

// 4b) 0.3-like：settings.plugins.tab 消失、settings.section 存在、plugins.tab 有第三方页签
const tabEntries = [{ options: { id: "tp", label: () => "TP Tab" } }];
const modernRun = await runApply({
	version: "0.3.0-rc.2",
	slotsSpec: { "settings.section": { kind: "list" }, "plugins.add.actions": {}, "plugins.tab": {}, "plugins.item.control": {} },
	tabEntries
});
ok(JSON.stringify(sorted(modernRun.injected)) === JSON.stringify(expectedSlots), "0.3-like：应注入 settings.section/sidebar.panellist/main");
ok(JSON.stringify(sorted(Object.keys(modernRun.main.children))) === JSON.stringify(modernKeys), "0.3-like：main children 应为 10 个");
ok(modernRun.main.children["plugins.item.control"].kind === "keyed", "0.3-like：item.control 声明应保留 kind=keyed");
const modernSettingsProps = modernRun.settings.inject();
ok(modernSettingsProps.modernSlots === true, "0.3-like：modernSlots 应为 true");
ok(JSON.stringify(modernSettingsProps.pluginTabsSource.getSnapshot()) === JSON.stringify([{ id: "tp", label: "TP Tab" }]), "0.3-like：pluginTabsSource 应读到 plugins.tab 注册项");
assertNav(modernRun, "0.3-like");
ok(modernRun.warnings.length === 0, `0.3-like：不应有注入告警（${modernRun.warnings.join(" | ")}）`);
ok(modernRun.events.length >= 1, "0.3-like：openItem 应派发事件");

// 4c) 无版本信号时靠槽位探测（只有 settings.section、无旧 tab）
const probed = await runApply({
	slotsSpec: { "settings.section": { kind: "list" } }
});
ok(JSON.stringify(sorted(Object.keys(probed.main.children))) === JSON.stringify(modernKeys), "无版本+仅 section：应判 0.3 并声明 10 children");
ok(probed.settings.inject().modernSlots === true, "无版本+仅 section：modernSlots=true");

// 4d) 缺失槽位：settings.section 同步抛错 / rejection / sidebar.panellist 抛错，main 仍注册
const thrown = await runApply({
	version: "0.3.0-rc.2",
	slotsSpec: { "settings.section": {} },
	failInject: { "settings.section": "throw" }
});
ok(JSON.stringify(sorted(thrown.injected)) === JSON.stringify(expectedSlots), "缺失 settings.section（throw）：其余槽位仍尝试注入");
ok(thrown.main !== undefined, "缺失 settings.section（throw）：main 仍应注册成功");
ok(thrown.registrations.some((r) => r.name === "sidebar.panellist"), "缺失 settings.section（throw）：sidebar.panellist 仍应注册");
ok(thrown.warnings.some((w) => w.includes("settings.section")), "缺失 settings.section（throw）：应记日志");

const rejectedSlot = await runApply({
	version: "0.3.0-rc.2",
	slotsSpec: { "settings.section": {} },
	failInject: { "settings.section": "reject" }
});
ok(rejectedSlot.main !== undefined && rejectedSlot.registrations.some((r) => r.name === "sidebar.panellist"), "缺失 settings.section（reject）：main/sidebar 仍应注册");
ok(rejectedSlot.warnings.some((w) => w.includes("settings.section")), "缺失 settings.section（reject）：应记日志");

const sidebarFailed = await runApply({
	version: "0.3.0-rc.2",
	slotsSpec: { "settings.section": {} },
	failInject: { "sidebar.panellist": "throw" }
});
ok(sidebarFailed.registrations.some((r) => r.name === "settings.section"), "缺失 sidebar.panellist：settings.section 仍注册");
ok(sidebarFailed.main !== undefined, "缺失 sidebar.panellist：main 仍注册");
ok(sidebarFailed.warnings.some((w) => w.includes("sidebar.panellist")), "缺失 sidebar.panellist：应记日志");

// 4e) 桌面形态（1.3.2-rc.1）：不接管官方 plugins，追加 drydock 自有 sidebar id + main key 的委托入口；仍只有右侧救援 tab
const desktopSlotNames = sorted(["sidebar.panellist", "main", "sidebar.right.pane.tab"]);
const assertDesktopEntry = (result, label) => {
	const sidebar = result.registrations.find((r) => r.name === "sidebar.panellist");
	ok(JSON.stringify(sorted(result.injected)) === JSON.stringify(desktopSlotNames), `${label}：只注入自有 sidebar/main + 右侧救援入口（实际 ${JSON.stringify(sorted(result.injected))}）`);
	ok(result.layout === false && result.provided === null, `${label}：不接管 layout/pluginNavigation`);
	ok(sidebar !== undefined && typeof sidebar.id === "string" && sidebar.id !== "plugins", `${label}：sidebar 应为 drydock 自有 id（不是官方 plugins）`);
	ok(result.main !== undefined && result.main.key === sidebar.id, `${label}：main key 应等于 drydock 自有 sidebar id`);
	ok(result.settings === undefined && !result.registrations.some((r) => r.name === "settings.section"), `${label}：不得注册 settings.section`);
	ok(!result.registrations.some((r) => r.id === "plugins" || r.key === "plugins"), `${label}：不得占官方 plugins 的 id/key`);
};
const desk = await runApply({ version: "0.3.0-rc.2", slotsSpec: { "settings.section": {} }, hostForm: "desktop" });
assertDesktopEntry(desk, "hostForm=desktop");
const appProto = await runApply({ version: "0.3.0-rc.2", slotsSpec: { "settings.section": {} }, pid: "dsh-app:" });
assertDesktopEntry(appProto, "dsh-app: 协议");
// 4f) 桌面只消费官方 pluginNavigation.openItem 做跳转，不 provide/覆盖官方导航；无服务时安全返回 false。
{
	const navOpened = [];
	const deskNav = await runApply({
		version: "0.3.0-rc.2",
		slotsSpec: { "settings.section": {} },
		hostForm: "desktop",
		pluginNavigation: { openItem: (id) => navOpened.push(id) }
	});
	const deskProps = deskNav.main.inject();
	ok(typeof deskProps.openOfficialItem === "function", "桌面 main 注入的 api 应提供 openOfficialItem 桥接");
	ok(deskProps.openOfficialItem("subagent") === true, "有官方 pluginNavigation 时应成功跳转到官方条目");
	ok(JSON.stringify(navOpened) === JSON.stringify(["subagent"]), `openOfficialItem 应调用官方 openItem("subagent")，实际 ${JSON.stringify(navOpened)}`);
	ok(deskProps.openOfficialItem("") === false, "空条目 id 不应调用官方导航");
	ok(deskNav.layout === false && deskNav.provided === null, "消费官方 pluginNavigation 不得变成接管或 provide 官方导航");
	const deskNoNav = await runApply({ version: "0.3.0-rc.2", slotsSpec: { "settings.section": {} }, hostForm: "desktop" });
	const noNavProps = deskNoNav.main.inject();
	ok(noNavProps.openOfficialItem("subagent") === false, "官方导航服务缺失时应安全返回 false，供 UI 显示失败指引");
}

// ---- 5. 渲染位（jsdom + React）：三处新槽位按 0.3 语义出槽 ----
const { JSDOM } = await import("jsdom");
const React = (await import("react")).default;
const { createRoot } = await import("react-dom/client");
const { act } = await import("react-dom/test-utils");
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://127.0.0.1:3080/" });
global.window = dom.window;
global.document = dom.window.document;
Object.defineProperty(global, "navigator", { value: dom.window.navigator, configurable: true });
global.HTMLElement = dom.window.HTMLElement;
global.Node = dom.window.Node;
global.getComputedStyle = dom.window.getComputedStyle;
global.CSS = dom.window.CSS;
// 1.3.0 B/D：组件在 vm sandbox 的 window 下读 localStorage（偏好开关），给它接上 jsdom 的 storage
sandbox.window.localStorage = dom.window.localStorage;

const t = (k) => k;
const renderInto = async (element) => {
	const container = dom.window.document.createElement("div");
	dom.window.document.body.appendChild(container);
	const root = createRoot(container);
	await act(async () => {
		root.render(element);
	});
	await act(async () => {
		await Promise.resolve();
		await new Promise((resolve) => setTimeout(resolve, 10));
	});
	return {
		container,
		close: async () => {
			await act(async () => {
				root.unmount();
			});
			container.remove();
		}
	};
};
const stableSource = (value) => ({ getSnapshot: () => value, subscribe: () => () => {} });
const spySlot = (calls) => (name, owner, opts) => {
	calls.push({ name, owner, opts });
	return React.createElement("span", { "data-slot-spy": name }, name);
};

// 5a) OfficialPluginsPanel：plugins.item.control 只在 modernSlots=true 时渲染
{
	const calls = [];
	const itemsSource = stableSource([{ id: "acme", label: "Acme" }]);
	const hostApi = { officialBundles: async () => ({ available: true, bundles: [], exemptions: {} }) };
	const view = await renderInto(React.createElement(OfficialPluginsPanel, {
		officialApi: null,
		hostApi,
		itemsSource,
		renderSlot: spySlot(calls),
		modernSlots: true,
		t
	}));
	const control = calls.find((c) => c.name === "plugins.item.control");
	ok(control !== undefined, "渲染：modernSlots=true 应渲染 plugins.item.control");
	ok(control.opts && control.opts.entryKey === "acme", "渲染：plugins.item.control 应带 entryKey=条目 id");
	ok(view.container.querySelector('[data-plugin-slot="plugins.item.control"]') !== null, "渲染：item.control 槽位容器缺失");
	await view.close();
}
{
	const calls = [];
	const itemsSource = stableSource([{ id: "acme", label: "Acme" }]);
	const hostApi = { officialBundles: async () => ({ available: true, bundles: [], exemptions: {} }) };
	const view = await renderInto(React.createElement(OfficialPluginsPanel, {
		officialApi: null,
		hostApi,
		itemsSource,
		renderSlot: spySlot(calls),
		modernSlots: false,
		t
	}));
	ok(!calls.some((c) => c.name === "plugins.item.control"), "渲染：0.2.x 不得渲染 plugins.item.control");
	await view.close();
}

// 5b) 1.3.0（用户 2026-12-24 拍板）：「＋ 添加插件」与 plugins.add.actions 聚合卡片
//     已从「全部插件」工具条挪到「获取插件」页签——在 ProPage 上验收。
{
	dom.window.localStorage.clear();
	const calls = [];
	const snapshot = { profileName: "web", entries: [], sources: [] };
	const baseProps = {
		t,
		list: async () => snapshot,
		setSources: async () => snapshot,
		officialApi: null,
		officialBundles: async () => ({ available: true, bundles: [], exemptions: {} }),
		officialItemsSource: stableSource([]),
		renderSlot: spySlot(calls),
		modernSlots: true,
		pluginTabsSource: stableSource([]),
		marketSearch: async () => ({ items: [] })
	};
	const view = await renderInto(React.createElement(PluginManagerProPage, baseProps));
	const navButtons = () => Array.from(view.container.querySelectorAll("nav button"));
	const marketNav = navButtons().find((b) => b.textContent === "tabMarket");
	ok(marketNav !== undefined, "渲染：应有「获取插件」页签（tabMarket）");
	await act(async () => { marketNav.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	// 折叠状态：默认不渲染 plugins.add.actions；点「＋ 添加插件」才展开
	const addToggle = view.container.querySelector('[data-plugin-add-actions-toggle]');
	ok(addToggle !== null, "渲染：获取插件页签 modernSlots=true 应有「＋ 添加插件」折叠按钮");
	ok(calls.find((c) => c.name === "plugins.add.actions") === undefined, "渲染：折叠状态（默认）不渲染 plugins.add.actions");
	await act(async () => { addToggle.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	const addAction = calls.find((c) => c.name === "plugins.add.actions");
	ok(addAction !== undefined, "渲染：点「＋ 添加插件」后应渲染 plugins.add.actions");
	ok(addAction.owner && typeof addAction.owner.onDismiss === "function", "渲染：plugins.add.actions owner 应带 onDismiss");
	ok(view.container.querySelector('[data-plugin-slot="plugins.add.actions"]') !== null, "渲染：展开后 add.actions 槽位容器缺失");
	// 「全部插件」页签不再有折叠按钮与聚合槽位
	const listNav = navButtons().find((b) => b.textContent === "tabAll");
	ok(listNav !== undefined, "渲染：应有「全部插件」页签（tabAll）");
	await act(async () => { listNav.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	ok(view.container.querySelector('[data-plugin-add-actions-toggle]') === null, "渲染：全部插件页签不应再有添加插件折叠按钮（已挪到获取插件）");
	ok(view.container.querySelector('[data-plugin-slot="plugins.add.actions"]') === null, "渲染：全部插件页签不应再有 add.actions 槽位容器");
	await view.close();
}
{
	// 1.3.0 D：关掉第三方槽位后不渲染 add.actions（也不给折叠按钮）——同样在获取插件页签验收
	dom.window.localStorage.clear();
	dom.window.localStorage.setItem("dsh-drydock.third-party-slots", "0");
	const calls = [];
	const snapshot = { profileName: "web", entries: [], sources: [] };
	const view = await renderInto(React.createElement(PluginManagerProPage, {
		t,
		list: async () => snapshot,
		setSources: async () => snapshot,
		officialApi: null,
		officialBundles: async () => ({ available: true, bundles: [], exemptions: {} }),
		officialItemsSource: stableSource([]),
		renderSlot: spySlot(calls),
		modernSlots: true,
		pluginTabsSource: stableSource([]),
		marketSearch: async () => ({ items: [] })
	}));
	const marketNav = Array.from(view.container.querySelectorAll("nav button")).find((b) => b.textContent === "tabMarket");
	ok(marketNav !== undefined, "开关：应有「获取插件」页签");
	await act(async () => { marketNav.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	ok(!calls.some((c) => c.name === "plugins.add.actions"), "渲染：allowThirdPartySlots=false 不渲染 plugins.add.actions");
	ok(view.container.querySelector('[data-plugin-add-actions-toggle]') === null, "渲染：allowThirdPartySlots=false 不显示添加插件折叠按钮");
	await view.close();
	dom.window.localStorage.clear();
}

// 5c) PluginManagerProPage：plugins.tab 贡献页签渲染位
{
	const calls = [];
	const snapshot = { profileName: "web", entries: [], sources: [] };
	const baseProps = {
		t,
		list: async () => snapshot,
		setSources: async () => snapshot,
		officialApi: null,
		officialBundles: async () => ({ available: true, bundles: [], exemptions: {} }),
		officialItemsSource: stableSource([]),
		operationHistory: async () => ({ items: [] }),
		undoOperation: async () => ({ ok: true }),
		scenarioList: async () => ({ items: [] }),
		scenarioSave: async () => ({ ok: true }),
		scenarioUpdate: async () => ({ ok: true }),
		scenarioDelete: async () => ({ ok: true }),
		scenarioApply: async () => ({ ok: true }),
		diagnose: async () => ({ ok: true }),
		quarantine: async () => ({ ok: true }),
		repairHarness: async () => ({ ok: true }),
		restartHarness: async () => ({ ok: true }),
		uninstallPackages: async () => ({ ok: true }),
		uninstallPreview: async () => ({ ok: true }),
		getRescueConfig: async () => ({}),
		setRescueConfig: async () => ({ ok: true }),
		getDownloadConfig: async () => ({}),
		checkDownloads: async () => ({}),
		verifyProfile: async () => ({}),
		fixProfile: async () => ({}),
		renderSlot: spySlot(calls)
	};
	const tabsSource = stableSource([{ id: "tp", label: "TP Tab" }]);
	const view = await renderInto(React.createElement(PluginManagerProPage, {
		...baseProps,
		modernSlots: true,
		pluginTabsSource: tabsSource
	}));
	const navButtons = Array.from(view.container.querySelectorAll("nav button"));
	const tpButton = navButtons.find((b) => b.textContent === "TP Tab");
	ok(tpButton !== undefined, "渲染：0.3 贡献页签应出现在导航");
	await act(async () => {
		tpButton.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
	});
	const tabCall = calls.find((c) => c.name === "plugins.tab");
	ok(tabCall !== undefined, "渲染：切到贡献页签应渲染 plugins.tab");
	ok(tabCall.opts && tabCall.opts.only === "tp", "渲染：plugins.tab 应带 only=页签 id");
	ok(typeof tabCall.owner.openPackage === "function" && typeof tabCall.owner.closePage === "function", "渲染：plugins.tab owner 缺 openPackage/closePage");
	ok(view.container.querySelector('[data-plugin-slot="plugins.tab"]') !== null, "渲染：plugins.tab 槽位容器缺失");
	await view.close();
}
{
	const calls = [];
	const tabsSource = stableSource([{ id: "tp", label: "TP Tab" }]);
	const snapshot = { profileName: "web", entries: [], sources: [] };
	const view = await renderInto(React.createElement(PluginManagerProPage, {
		t,
		list: async () => snapshot,
		setSources: async () => snapshot,
		officialApi: null,
		officialBundles: async () => ({ available: true, bundles: [], exemptions: {} }),
		officialItemsSource: stableSource([]),
		renderSlot: spySlot(calls),
		modernSlots: false,
		pluginTabsSource: tabsSource
	}));
	const navButtons = Array.from(view.container.querySelectorAll("nav button"));
	ok(!navButtons.some((b) => b.textContent === "TP Tab"), "渲染：0.2.x 不得显示 0.3 贡献页签");
	await view.close();
}

// 5d) 1.3.0 B：第三方 plugins.tab 与自有标签重名 → 自动加「（来源）」；不重名 → 原样
{
	const tZh = (k) => (k === "tabMarket" ? "获取插件" : k === "thirdPartyTabSuffix" ? "（{id}）" : k);
	const snapshot = { profileName: "web", entries: [], sources: [] };
	const view = await renderInto(React.createElement(PluginManagerProPage, {
		t: tZh,
		list: async () => snapshot,
		setSources: async () => snapshot,
		officialApi: null,
		officialBundles: async () => ({ available: true, bundles: [], exemptions: {} }),
		officialItemsSource: stableSource([]),
		renderSlot: spySlot([]),
		modernSlots: true,
		pluginTabsSource: stableSource([
			{ id: "dshmarket", label: "获取插件" },
			{ id: "unique", label: "Unique Tab" }
		])
	}));
	const labels = Array.from(view.container.querySelectorAll("nav button")).map((b) => b.textContent);
	ok(labels.filter((l) => l === "获取插件").length === 1, "重名处理：drydock 自己的「获取插件」仍只出现一次");
	ok(labels.includes("获取插件（dshmarket）"), "重名处理：第三方同名 tab 应加「（dshmarket）」来源后缀");
	ok(labels.includes("Unique Tab"), "重名处理：不重名的第三方 tab 保持原名");
	// 1.3.0 打磨：开关挪到「维护」页签——页头/日常页签不再出现这个低频开关
	ok(view.container.querySelector('[data-allow-third-party-slots]') === null, "开关：默认页不再显示第三方槽位开关（挪到维护页签）");
	const maintButton = Array.from(view.container.querySelectorAll("nav button")).find((b) => b.textContent === "tabMaintenance");
	ok(maintButton !== undefined, "打磨：应有「维护」页签");
	await act(async () => { maintButton.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	const settingsButton = Array.from(view.container.querySelectorAll("button")).find((b) => b.textContent === "maintSettingsLabel");
	ok(settingsButton !== undefined, "打磨：维护页签内有「管理器配置」子页签");
	await act(async () => { settingsButton.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	ok(view.container.querySelector('[data-maintenance-settings]') !== null, "打磨：管理器配置子页签有设置卡片");
	ok(view.container.querySelector('[data-rehearsal-policy] select') !== null, "打磨：管理器配置里有预演策略选择");
	ok(view.container.querySelector('[data-allow-third-party-slots]')?.checked === true, "开关：位于维护-管理器配置且默认显示第三方槽位（勾选）");
	await view.close();
}
// 5e) 1.3.0 D：关掉开关后第三方 tab / 槽位消失（localStorage 持久化）
{
	dom.window.localStorage.clear();
	const snapshot = { profileName: "web", entries: [], sources: [] };
	const calls = [];
	const view = await renderInto(React.createElement(PluginManagerProPage, {
		t: (k) => k,
		list: async () => snapshot,
		setSources: async () => snapshot,
		officialApi: null,
		officialBundles: async () => ({ available: true, bundles: [], exemptions: {} }),
		officialItemsSource: stableSource([]),
		renderSlot: spySlot(calls),
		modernSlots: true,
		pluginTabsSource: stableSource([{ id: "dshmarket", label: "精选市场" }])
	}));
	const before = Array.from(view.container.querySelectorAll("nav button")).map((b) => b.textContent);
	ok(before.includes("精选市场"), "开关前：默认显示第三方 tab（精选市场 标签）");
	ok(view.container.querySelector('[data-allow-third-party-slots]') === null, "开关：非维护页签不显示开关");
	const maintButton = Array.from(view.container.querySelectorAll("nav button")).find((b) => b.textContent === "tabMaintenance");
	await act(async () => { maintButton.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	const settingsButton = Array.from(view.container.querySelectorAll("button")).find((b) => b.textContent === "maintSettingsLabel");
	ok(settingsButton !== undefined, "开关：维护页签内有「管理器配置」子页签");
	await act(async () => { settingsButton.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
	const toggle = view.container.querySelector('[data-allow-third-party-slots]');
	ok(toggle !== null, "开关：维护-管理器配置子页签应有第三方槽位开关");
	await act(async () => {
		toggle.click();
		await new Promise((resolve) => setTimeout(resolve, 10));
	});
	const after = Array.from(view.container.querySelectorAll("nav button")).map((b) => b.textContent);
	ok(!after.includes("精选市场"), "开关后：第三方 tab 消失");
	ok(dom.window.localStorage.getItem("dsh-drydock.third-party-slots") === "0", "开关：关掉后写入 localStorage=0");
	await view.close();
}
// 5f) 1.3.0 B：item.control 在 allowThirdPartySlots=false 时不渲染
{
	const calls = [];
	const itemsSource = stableSource([{ id: "acme", label: "Acme" }]);
	const hostApi = { officialBundles: async () => ({ available: true, bundles: [], exemptions: {} }) };
	const view = await renderInto(React.createElement(OfficialPluginsPanel, {
		officialApi: null, hostApi, itemsSource, renderSlot: spySlot(calls), modernSlots: true, allowThirdPartySlots: false, t: (k) => k
	}));
	ok(!calls.some((c) => c.name === "plugins.item.control"), "渲染：allowThirdPartySlots=false 不渲染 plugins.item.control");
	await view.close();
}

console.log(`W4 SLOTS OK: ${checks} checks`);
process.exit(0);
