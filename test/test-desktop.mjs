#!/usr/bin/env node
/**
 * test-desktop.mjs — 桌面适配（1.2.3-desktop.1）的离线验收：
 *   1) cordis.patch.yml 的 ui-plugin-manager disabled 用 !!js 在 desktop/web 下取值正确；
 *   2) engines.dsh 覆盖 0.2.2 与 0.3.0-rc.2（0.3 稳定版仍在上界外）；
 *   3) snapshot 契约 hostForm 可选（旧宿主兼容；非法值拒绝）；
 *   4) hostFormForSnapshot 按引擎 profile 事实判定（desktop/web/克隆 profile/覆盖/画像回退）；
 *   5) client 门控纯函数 + 三处槽位注册受 takeoverOfficialPage 控制。
 *
 * 只读、离线；无网络、无 spawn。
 */
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
let checks = 0;
function ok(condition, message) {
	checks += 1;
	if (!condition) throw new Error(message);
}

// ---- 1) cordis.patch.yml 的条件化 disabled（官方惯例：ctx.get('profileContext')）----
const patch = readFileSync(join(ROOT, "cordis.patch.yml"), "utf8");
const matched = /disabled:\s*!!js\s+(['"])([\s\S]*?)\1/.exec(patch);
ok(matched !== null, "cordis.patch.yml 缺 !!js disabled 表达式");
const expression = matched[2];
ok(/ctx\.get\('profileContext'\)\?\.name/.test(expression), "disabled 应使用官方 dsh-web-app 的 ctx.get('profileContext') 门控写法");
const evaluate = (profileName) => new Function(
	"process",
	"ctx",
	`return (${expression});`
)({ env: {} }, {
	get: (name) => (name === "profileContext" && profileName !== null ? { name: profileName } : undefined)
});
ok(evaluate("desktop") === false, "desktop profile 下应保留官方插件页（disabled=false）");
ok(evaluate("web") === true, "web profile 下应禁用官方插件页（disabled=true）");
ok(evaluate("headless") === true, "headless 沿用网页形态（disabled=true）");
ok(evaluate(null) === true, "profileContext 缺失时 fail-closed（disabled=true）");
ok(!/- id: ui-plugin-manager\s*\n\s*disabled: true\b/.test(patch), "ui-plugin-manager 不能再用静态 disabled: true");
ok(/- insert:\s*\n\s*- id: drydock\s*\n\s*name: 'dsh-drydock'/.test(patch), "insert drydock 行丢失");

// ---- 2) engines 范围承诺（0.2.2、0.3.0-rc.1 与 0.3.0-rc.2 在范围内、0.3 稳定版未承诺）----
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
ok(pkg.engines?.dsh === ">=0.1.7-rc.2 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0", `engines.dsh 应为 >=0.1.7-rc.2 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0（0.2.2、0.3.0-rc.1、0.3.0-rc.2 在范围内、0.3 稳定版未承诺），实际 ${pkg.engines?.dsh}`);
ok(/^\d+\.\d+\.\d+$/.test(pkg.version) || /-(?:desktop|rc\.)/.test(pkg.version), `工作副本版本应是网页正式版 X.Y.Z、网页预发布 X.Y.Z-rc.N 或桌面通道预发布 X.Y.Z-desktop.N，实际 ${pkg.version}`);

// ---- 2bis) 官方插件页图标：包根 manifest.icon 必须在包内且是可解码的 SVG ----
// 官方插件页（含桌面形态）由 @deepseek-ai/dsh-app-boot 的 readPluginMeta 读取 icon 字段并转 data URL；
// 没有 icon 字段时页面保留默认占位图（本轮修复：drydock 在官方插件启停栏不显示自己的 logo）。
const iconRel = pkg.icon;
ok(typeof iconRel === "string" && iconRel !== "", "package.json 缺 icon 字段（官方插件页不会显示 drydock logo）");
ok(!iconRel.startsWith("/") && !/^[A-Za-z][A-Za-z\d+.-]*:/.test(iconRel), "icon 必须是相对路径");
const iconPath = join(ROOT, iconRel);
ok(existsSync(iconPath), `icon 文件不存在：${iconRel}`);
const iconSize = statSync(iconPath).size;
ok(iconSize > 0 && iconSize <= 256 * 1024, `icon 必须 ≤256 KiB，实际 ${iconSize}`);
const iconText = readFileSync(iconPath, "utf8").trimStart();
ok(iconText.startsWith("<svg"), "icon 应为 SVG（logo.svg）");
ok(!iconText.includes("currentColor") && !iconText.includes("href="), "icon SVG 必须自包含（不含 currentColor/外部 href）");
ok(Array.isArray(pkg.files) && pkg.files.includes("assets"), "files 白名单必须包含 assets（否则图标不随包发布）");

// ---- 3) remote snapshot 契约：hostForm 可选 ----
const { TYPERT_REMOTE } = await import("../lib/remote.js");
const methods = new Map(TYPERT_REMOTE.descriptors.map((d) => [d.method, d]));
const list = methods.get("list");
ok(list !== undefined, "remote 缺 list 描述符");
const base = { profileName: "web", entries: [], sources: [] };
for (const form of [undefined, "web", "desktop", "unknown"]) {
	list.result.schema.parse(form === undefined ? base : { ...base, hostForm: form });
}
let rejected = false;
try {
	list.result.schema.parse({ ...base, hostForm: "tablet" });
} catch {
	rejected = true;
}
ok(rejected, "hostForm 非法值必须被 schema 拒绝");

// ---- 4) hostFormForSnapshot：引擎事实优先，克隆 profile 不能自证 ----
const { PluginManagerPro } = await import("../lib/index.js");
const callHostForm = ({ profileName, suffix, override, cache }) => {
	const saved = { host: process.env.DSH_DRYDOCK_HOST, suffix: process.env.DSH_USER_AGENT_SUFFIX };
	try {
		if (override === undefined) delete process.env.DSH_DRYDOCK_HOST;
		else process.env.DSH_DRYDOCK_HOST = override;
		if (suffix === undefined) delete process.env.DSH_USER_AGENT_SUFFIX;
		else process.env.DSH_USER_AGENT_SUFFIX = suffix;
		return PluginManagerPro.prototype.hostFormForSnapshot.call({
			location: { profileName },
			hostFormOf: () => cache ?? null
		});
	} finally {
		if (saved.host === undefined) delete process.env.DSH_DRYDOCK_HOST;
		else process.env.DSH_DRYDOCK_HOST = saved.host;
		if (saved.suffix === undefined) delete process.env.DSH_USER_AGENT_SUFFIX;
		else process.env.DSH_USER_AGENT_SUFFIX = saved.suffix;
	}
};
ok(callHostForm({ profileName: "desktop" }) === "desktop", "desktop profile → hostForm=desktop");
ok(callHostForm({ profileName: "web" }) === "web", "web profile → hostForm=web");
ok(callHostForm({ profileName: "desktop-verify" }) === "web", "克隆 profile desktop-verify 不能自证为桌面");
ok(callHostForm({ profileName: "", suffix: "dsh-profile/desktop" }) === "desktop", "引擎 suffix 表明 desktop");
ok(callHostForm({ profileName: "", cache: "web" }) === "web", "缺 profile 名时回落画像缓存");
ok(callHostForm({ profileName: "", cache: "desktop" }) === "desktop", "缺 profile 名时画像缓存可判 desktop");
// 覆盖只服务诊断/画像，不能改 snapshot.hostForm（否则与 patch 的 profileContext 门控打架）
ok(callHostForm({ profileName: "web", override: "desktop" }) === "web", "DSH_DRYDOCK_HOST 覆盖不得改变 snapshot.hostForm（web）");
ok(callHostForm({ profileName: "desktop", override: "web" }) === "desktop", "DSH_DRYDOCK_HOST 覆盖不得改变 snapshot.hostForm（desktop）");

// ---- 4bis) preflight 门禁形态与 snapshot.hostForm 同源（W1）----
const { preflightHostGate } = await import("../lib/preflight.mjs");
const callPreflightForm = async ({ profileName, suffix, override, cache }) => {
	const dshHome = mkdtempSync(join(tmpdir(), "drydock-desktop-parity-"));
	try {
		if (cache !== undefined) {
			mkdirSync(join(dshHome, ".drydock"), { recursive: true });
			writeFileSync(join(dshHome, ".drydock", "host-profile.json"), JSON.stringify({ form: cache }), "utf8");
		}
		const env = {};
		if (suffix !== undefined) env.DSH_USER_AGENT_SUFFIX = suffix;
		if (override !== undefined) env.DSH_DRYDOCK_HOST = override;
		const result = await preflightHostGate({
			target: null,
			mode: "install",
			env,
			dshHome,
			profileName,
			table: { schema: "drydock-reviewed-hosts/1", updatedAt: "2026-11-30T00:00:00.000Z", defaultTtlDays: 30, hosts: [] },
			now: new Date("2026-11-30T12:00:00.000Z")
		});
		return result.host.form;
	} finally {
		rmSync(dshHome, { recursive: true, force: true });
	}
};
const parityCases = [
	{ label: "事实 desktop（profile 名）+ 缓存 web", input: { profileName: "desktop", cache: "web" }, expected: "desktop" },
	{ label: "事实 desktop（引擎 suffix）+ 缓存 web", input: { profileName: "web", suffix: "dsh-profile/desktop", cache: "web" }, expected: "desktop" },
	{ label: "事实 web（profile 名）+ 缓存 desktop", input: { profileName: "web", cache: "desktop" }, expected: "web" },
	{ label: "克隆 profile desktop-verify + 缓存 desktop", input: { profileName: "desktop-verify", cache: "desktop" }, expected: "web" },
	{ label: "缺 profile 名 → 缓存 desktop 兜底", input: { profileName: "", cache: "desktop" }, expected: "desktop" },
	{ label: "缺 profile 名 + 引擎 suffix desktop → desktop", input: { profileName: "", suffix: "dsh-profile/desktop", cache: "web" }, expected: "desktop" },
	{ label: "覆盖 DSH_DRYDOCK_HOST=desktop 不改 web 事实", input: { profileName: "web", override: "desktop" }, expected: "web" }
];
for (const item of parityCases) {
	const snapshotForm = callHostForm({ profileName: item.input.profileName, suffix: item.input.suffix, override: item.input.override, cache: item.input.cache });
	const preflightForm = await callPreflightForm(item.input);
	ok(preflightForm === item.expected, `preflight 形态不符：${item.label}（期望 ${item.expected}，实测 ${preflightForm}）`);
	ok(snapshotForm === preflightForm, `preflight 与 snapshot.hostForm 不同源：${item.label}（snapshot=${snapshotForm}，preflight=${preflightForm}）`);
}

// ---- 5) client 门控 ----
const clientSrc = readFileSync(join(ROOT, "src", "client.jsx"), "utf8");
const code = readFileSync(join(ROOT, "lib", "client.js"), "utf8");
let handoff = null;
const sandbox = {
	window: {
		__ModuleLoader__: {
			load: (h) => {
				handoff = h;
			}
		},
		navigator: { language: "en-US" }
	},
	console,
	URL,
	setTimeout,
	clearTimeout,
	setInterval,
	clearInterval
};
vm.runInNewContext(code, sandbox, { filename: "lib/client.js" });
ok(handoff !== null, "client bundle 未注册 __ModuleLoader__");
const clientExports = handoff.factory((id) => require(id));
const gate = clientExports.shouldTakeOverPluginPage;
ok(typeof gate === "function", "shouldTakeOverPluginPage 未导出");
ok(gate("http:", "web") === true, "web 应接管");
ok(gate("http:", undefined) === true, "旧宿主（无 hostForm）应照旧接管");
ok(gate("dsh-app:", "web") === false, "dsh-app 页面不接管");
ok(gate("http:", "desktop") === false, "hostForm=desktop 不接管");
ok(gate("dsh-app:", undefined) === false, "桌面协议优先");
ok(gate("http:", "unknown") === true, "unknown 按 web 表回落");

ok(clientSrc.includes("shouldTakeOverPluginPage(pageProtocol, hostForm)"), "client 未用 hostForm 计算门控");
ok(clientSrc.includes("scope.remote.pluginManagerPro.list()"), "client 未读取 snapshot");

// ---- 6) apply(ctx) 行为级门控：真实调用导出的 apply（mock 宿主服务），看三处槽位是否注册 ----
// P2：web 形态接管官方 plugins（settings.section + sidebar + main）；desktop 不接管官方插件页。
// 1.3.2-rc.1：desktop 改用 drydock 自有 sidebar id + main key 注册委托主页面（不占官方 plugins）。
const runApply = async (protocol, hostForm, { failList = false } = {}) => {
	sandbox.window.location = { protocol };
	const injected = [];
	const injectCalls = [];
	const pending = [];
	const registrations = [];
	const remote = {
		$mount: async () => async () => {},
		pluginManagerPro: {
			list: async () => {
				if (failList) throw new Error("list failed (test)");
				return {
					ok: true,
					value: { profileName: hostForm === "desktop" ? "desktop" : "web", hostForm, entries: [], sources: [] }
				};
			}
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
					if (step !== null && step !== undefined && step.value !== null && step.value !== undefined && typeof step.value.then === "function") step.value.catch(() => {});
				}
			} catch { /* 只记录注册项；渲染组件不是本测试的职责（见 test-desktop-delegated-entry.mjs） */ }
			return () => {};
		},
		register: (options) => {
			registrations.push(options);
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
			injectCalls.push(Array.isArray(deps) ? deps.join(",") : String(deps));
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
	const dispose = await clientExports.apply(ctx);
	await Promise.all(pending);
	await new Promise((resolve) => setTimeout(resolve, 20));
	await dispose();
	return { slots: injected.sort(), layout: injectCalls.includes("layout"), registrations };
};
const webSlots = ["settings.section", "sidebar.panellist", "main", "sidebar.right.pane.tab"].sort();
const desktopSlots = ["sidebar.panellist", "main", "sidebar.right.pane.tab"].sort();
const expectApply = (result, takeover, label) => {
	ok(JSON.stringify(result.slots) === JSON.stringify(takeover ? webSlots : desktopSlots), `${label}（槽位）`);
	ok(result.layout === takeover, `${label}（layout 互操作）`);
	const sidebar = result.registrations.find((r) => r.name === "sidebar.panellist");
	const main = result.registrations.find((r) => r.name === "main");
	if (takeover) {
		ok(sidebar?.id === "plugins" && main?.key === "plugins", `${label}（网页应接管官方 plugins id/key）`);
		ok(result.registrations.some((r) => r.name === "settings.section"), `${label}（网页应注册 settings.section）`);
	} else {
		ok(sidebar !== undefined && main !== undefined, `${label}（桌面应注册自有 sidebar + main）`);
		ok(sidebar.id !== "plugins" && sidebar.id === main.key, `${label}（桌面入口 id/key 相同且不占官方 plugins）`);
		ok(!result.registrations.some((r) => r.name === "settings.section" || r.name === "sidebar.panellist" && r.id === "plugins" || r.name === "main" && r.key === "plugins"), `${label}（桌面不得接管官方插件页槽位）`);
	}
};
expectApply(await runApply("http:", "web"), true, "apply：web 形态应注册三处插件页槽位");
expectApply(await runApply("http:", undefined), true, "apply：旧宿主无 hostForm 应照旧接管");
expectApply(await runApply("http:", "unknown"), true, "apply：unknown 按 web 表回落并接管");
expectApply(await runApply("http:", "web", { failList: true }), true, "apply：list 失败时网页形态应回退注册");
expectApply(await runApply("dsh-app:", "desktop"), false, "apply：dsh-app 桌面形态注册自有委托入口");
expectApply(await runApply("http:", "desktop"), false, "apply：hostForm=desktop 注册自有委托入口");
expectApply(await runApply("dsh-app:", "web"), false, "apply：dsh-app 协议优先，注册自有委托入口");

console.log(`ALL DESKTOP TESTS PASSED (${checks} checks)`);
process.exit(0);
