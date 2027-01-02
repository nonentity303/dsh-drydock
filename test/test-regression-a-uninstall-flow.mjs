// test-regression-a-uninstall-flow.mjs — drydock 1.3.2 A：卸载预演状态回流的先红后绿回归
//
// 复现背景（见 dev-docs/drydock-1.3.2-剩余缺陷实现交接-20270101.md 的 A 节）：
//   UninstallFlow.doRehearse 每拍 await sleepVisible(1500)。sleepVisible 在
//   document.visibilityState === "hidden"（或 document.hidden === true）时不扣 remaining、
//   也没有 visibilitychange 监听 —— 页面隐藏时循环永远到不了 rehearseStatus 调用，
//   即使宿主早已 pass，UI 仍永远 running，确认卸载永远 disabled。
// 本文件同时守住修复必须保留的语义：
//   - 隐藏页里已启动的预演最终必须回流（不依赖恢复可见）；
//   - 恢复可见要立即对账（visibilitychange 唤醒，不是再等 1.5s 的“可见时间”）；
//   - 6 分钟预算以“点击启动时刻”的绝对 deadline 为准，启动 RPC 的耗时也计入；
//   - 隐藏期间卡在 running 超过 deadline 也必须收敛为 fail（超时），不能无限 running；
//   - 切换 cascade / 切换 packageName 后旧轮询的迟到 pass 不得覆盖新状态；
//   - 取消/关闭面板后旧响应不再回流；
//   - 宿主：同包 running 重复启动不并行、通过凭据的 plan 与本次移除计划严格一致、
//     running 期间闸门不放行、pass 后同计划放行而不同计划仍拒。
//
// 用法: node build.mjs && node test/test-regression-a-uninstall-flow.mjs
// 说明: 只读 lib/client.js 构建产物；受控时钟只注入 vm sandbox 的 Date，不改生产逻辑。
//      当前（未修）实现下，标【红】的断言必须失败并让进程退出码为 1。

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { JSDOM } from "jsdom";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { PluginManagerPro } from "../lib/index.js";
import { profile as ddProfile, inProfile } from "./dd13-fixture.mjs";

const require = createRequire(import.meta.url);

// ============================================================ 基础环境（jsdom + 真实构建产物 lib/client.js）
// 默认读正式产物 lib/client.js；只有离线验证临时补丁时才用 DRYDOCK_CLIENT_BUNDLE 指到临时 bundle（不写入仓库产物）。
const CLIENT_BUNDLE = process.env.DRYDOCK_CLIENT_BUNDLE || "lib/client.js";
if (!existsSync(CLIENT_BUNDLE)) {
	console.error("缺 " + CLIENT_BUNDLE + "：先跑 node build.mjs");
	process.exit(1);
}

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://127.0.0.1:3080/" });
global.window = dom.window;
global.document = dom.window.document;
Object.defineProperty(global, "navigator", { value: dom.window.navigator, configurable: true });
global.HTMLElement = dom.window.HTMLElement;
global.Node = dom.window.Node;
global.getComputedStyle = dom.window.getComputedStyle;
global.CSS = dom.window.CSS;
global.IS_REACT_ACT_ENVIRONMENT = true;

// 页面可见性受控：给 document 盖两个 getter，并把同一个 document 交给 vm sandbox 的 bundle。
let pageHidden = false;
const doc = dom.window.document;
Object.defineProperty(doc, "hidden", { configurable: true, get: () => pageHidden });
Object.defineProperty(doc, "visibilityState", { configurable: true, get: () => (pageHidden ? "hidden" : "visible") });
const setPageHidden = (value) => { pageHidden = value; };
const emitVisibility = () => doc.dispatchEvent(new dom.window.Event("visibilitychange"));
const showPage = () => { pageHidden = false; emitVisibility(); };
const hidePage = () => { pageHidden = true; emitVisibility(); };

// 只影响 bundle 的受控时钟（宿主进程的 Date 不动）：自然走时 + 可跳变，用于 6 分钟 deadline 而不等 6 分钟。
let clockJumpMs = 0;
class FakeDate extends Date {
	constructor(...args) {
		if (args.length === 0) super(Date.now() + clockJumpMs);
		else super(...args);
	}
	static now() { return Date.now() + clockJumpMs; }
}
const advanceClock = (ms) => { clockJumpMs += ms; };

let handoff = null;
const sandbox = {
	window: { __ModuleLoader__: { load: (h) => { handoff = h; } }, navigator: { language: "zh-CN" } },
	console, URL, setTimeout, clearTimeout, setInterval, clearInterval,
	document: doc,
	Date: FakeDate
};
vm.createContext(sandbox);
vm.runInContext(readFileSync(CLIENT_BUNDLE, "utf8"), sandbox, { filename: CLIENT_BUNDLE });
const exportsObj = handoff.factory((id) => require(id));
const { UninstallFlow } = exportsObj;
if (typeof UninstallFlow !== "function") throw new Error("no UninstallFlow export (需要从 client bundle 导出 UninstallFlow 供测试)");

const failures = [];
const checks = [];
const ok = (cond, label) => { checks.push(label); if (cond) console.log("OK:", label); else { failures.push(label); console.error("FAIL:", label); } };
const settle = async (ms = 20) => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); }); };
const waitFor = async (predicate, timeoutMs = 4000) => {
	const until = Date.now() + timeoutMs;
	for (;;) {
		await settle(20);
		if (predicate()) return true;
		if (Date.now() >= until) return false;
	}
};
const click = async (node) => { await act(async () => { node.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); }); };

const WALL = "dsh-plugin-wallpaper-engine";
const gateOf = (container) => container.querySelector("[data-uninstall-flow]")?.getAttribute("data-mod-rehearse-gate") ?? "(no flow)";
const previewFor = (over = {}) => async (names) => ({
	packages: [{ packageName: names[0], spec: "1.5.6", inBundles: false, patchRows: 0, affectedEntries: [], dependents: [], isSelf: false, checks: [], verdict: "safe", verdictReason: "ok", canUninstall: true, ...over }]
});
const startResult = () => ({ packageName: WALL, state: "running", phase: "prepare", steps: [], warnings: [] });
const terminal = (state, extra = {}) => ({
	packageName: WALL, state, ok: state === "pass", phase: "cleanup", ms: 5,
	steps: [{ phase: "prepare", ok: true, ms: 1 }, { phase: "install", ok: true, ms: 1 }, { phase: "uninstall", ok: true, ms: 1 }, { phase: "stop", ok: true, ms: 1 }, { phase: "cleanup", ok: true, ms: 1 }],
	reason: state === "pass" ? null : "stub fail", warnings: [], ...extra
});

const renderFlow = async ({ rehearse, rehearseStatus, preview = previewFor(), extra = {} }) => {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	const calls = { uninstall: 0, done: [] };
	const props = {
		packageName: WALL,
		preview,
		uninstall: async () => { calls.uninstall += 1; return { items: [{ packageName: WALL, status: "removed", message: "ok", verifyOk: true, removedPatchRows: 0, dependentPackages: [], residuals: [], isSelf: false, autostartCleanup: null }] }; },
		rehearse,
		rehearseStatus,
		t: (k) => k,
		onDone: (value) => { calls.done.push(value); },
		...extra
	};
	await act(async () => { root.render(React.createElement(UninstallFlow, props)); });
	await settle(25);
	return { root, container, calls, props };
};
const cleanup = async (flow) => {
	await act(async () => { flow.root.unmount(); });
	flow.container.remove();
	await settle(40);
};
const resetVisibility = () => { pageHidden = false; clockJumpMs = 0; emitVisibility(); };

// 每个场景前：可见、时钟零偏移（旧实现残留的 sleepVisible 定时器会因 alive=false 自行退出）。
resetVisibility();

// ============================================================ A1（红）：隐藏页里宿主已 pass，已启动的预演最终仍要回流
{
	resetVisibility();
	setPageHidden(true);
	let statusCalls = 0;
	const flow = await renderFlow({
		rehearse: async () => startResult(),
		rehearseStatus: async () => { statusCalls += 1; return terminal("pass"); }
	});
	const c = flow.container;
	ok(c.querySelector("[data-mod-rehearse-start]") !== null, "A1 夹具：preview 已加载、预演按钮出现");
	await click(c.querySelector("[data-mod-rehearse-start]"));
	ok(gateOf(c) === "running" && c.querySelector("[data-uninstall-confirm]").disabled === true, "A1 点击后本地 running、确认仍禁用（硬闸门不放宽）");
	const passed = await waitFor(() => c.querySelector("[data-mod-rehearse-gate='pass']") !== null, 4000);
	if (!passed) console.log("   [A1 红证据] document.hidden=" + document.hidden + " visibilityState=" + document.visibilityState + " statusCalls=" + statusCalls + " gate=" + gateOf(c) + " text=" + c.textContent.slice(0, 220));
	ok(passed, "A1【红】document.hidden=true / visibilityState=hidden 时宿主已 pass → 有限时间内 UI 回流 pass（不能永远 running）");
	ok(statusCalls >= 1, "A1 隐藏页里发生了 modUninstallRehearseStatus 轮询（不是等恢复可见才查）");
	ok(c.querySelector("[data-uninstall-confirm]")?.disabled === false, "A1 pass 后确认按钮解锁（仅因宿主状态为 pass）");
	ok(flow.calls.uninstall === 0, "A1 未点确认 → 绝不调用 uninstall");
	await cleanup(flow);
}

// ============================================================ A1b（红，守住 pollRpcWithRetry 的退避）：hidden 下首拍 status 抛错，重试等待也不能被隐藏冻结
{
	resetVisibility();
	setPageHidden(true);
	let statusCalls = 0;
	const flow = await renderFlow({
		rehearse: async () => startResult(),
		rehearseStatus: async () => {
			statusCalls += 1;
			if (statusCalls === 1) throw new Error("status rpc timeout");
			return terminal("pass");
		}
	});
	const c = flow.container;
	await click(c.querySelector("[data-mod-rehearse-start]"));
	const passed = await waitFor(() => c.querySelector("[data-mod-rehearse-gate='pass']") !== null, 5000);
	if (!passed) console.log("   [A1b 红证据] hidden 首拍 status 抛错后 statusCalls=" + statusCalls + " gate=" + gateOf(c) + "（退避 sleepVisible 被隐藏冻结）");
	ok(passed, "A1b【红】hidden 下首拍 rehearseStatus 抛错 → 重试退避用 sleepRehearsalPoll，不冻结 → 第二拍 pass 并回流");
	ok(statusCalls >= 2, "A1b 抛错后确实重试了 status（statusCalls>=2）");
	ok(c.querySelector("[data-uninstall-confirm]")?.disabled === false, "A1b 重试成功 pass 后确认解锁");
	await cleanup(flow);
}

// ============================================================ A2（红）：恢复可见立即对账（visibilitychange 唤醒，不等剩余 1.5s）
{
	resetVisibility();
	setPageHidden(true);
	let statusCalls = 0;
	const flow = await renderFlow({
		rehearse: async () => startResult(),
		rehearseStatus: async () => { statusCalls += 1; return terminal("pass"); }
	});
	const c = flow.container;
	await click(c.querySelector("[data-mod-rehearse-start]"));
	await settle(80);
	ok(gateOf(c) === "running" && statusCalls === 0, "A2 隐藏 80ms 时仍 running、尚未轮到 1.5s 的状态拍");
	showPage(); // hidden → visible + visibilitychange
	const woken = await waitFor(() => c.querySelector("[data-mod-rehearse-gate='pass']") !== null, 900);
	if (!woken) console.log("   [A2 红证据] 恢复可见 900ms 内 statusCalls=" + statusCalls + " gate=" + gateOf(c));
	ok(woken, "A2【红】恢复可见（visibilitychange）后立即对账 → 有限拍内 pass（旧 sleepVisible 要耗掉剩余 1.5s 可见时间）");
	await cleanup(flow);
}

// ============================================================ A3（红）：隐藏页里状态长期 running，超过 6 分钟 deadline 要 fail（不是无限 running）
{
	resetVisibility();
	setPageHidden(true);
	let statusCalls = 0;
	const flow = await renderFlow({
		rehearse: async () => startResult(),
		rehearseStatus: async () => { statusCalls += 1; return { packageName: WALL, state: "running", phase: "install", steps: [], warnings: [] }; }
	});
	const c = flow.container;
	await click(c.querySelector("[data-mod-rehearse-start]"));
	const polled = await waitFor(() => statusCalls >= 1, 3000);
	if (!polled) console.log("   [A3 红证据] 3s 内 statusCalls 仍为 0（隐藏页卡在 sleepVisible）gate=" + gateOf(c));
	ok(polled, "A3【红】隐藏页里也会按墙钟拍询状态（先拿到 running 而不是卡在 sleep）");
	advanceClock(360000); // 越过「点击起算」的 6 分钟绝对 deadline
	const failed = await waitFor(() => c.querySelector("[data-mod-rehearse-gate='fail']") !== null, 2600);
	if (!failed) console.log("   [A3 红证据] 越过 deadline 后 2.6s gate=" + gateOf(c) + "（current 仍 running → 应是 fail）");
	ok(failed, "A3【红】hidden 页面里 running 超过 deadline → fail 超时（不能永远 running）");
	ok(c.querySelector("[data-mod-rehearse-reason]")?.textContent.includes("uninstallRehearseTimeout") === true, "A3 超时文案 = uninstallRehearseTimeout");
	ok(c.querySelector("[data-uninstall-confirm]")?.disabled === true, "A3 超时 fail 后确认仍禁用");
	ok(c.querySelector("[data-mod-rehearse-start]")?.textContent.includes("uninstallRehearseRetry") === true, "A3 超时 fail 后仍可重试预演");
	await cleanup(flow);
}

// ============================================================ A4（红）：6 分钟从“点击启动时刻”起算（启动 RPC 的耗时也计入）
{
	resetVisibility();
	setPageHidden(true);
	let resolveStart = null;
	const startPending = new Promise((resolve) => { resolveStart = resolve; });
	let statusCalls = 0;
	const flow = await renderFlow({
		rehearse: () => startPending,
		rehearseStatus: async () => { statusCalls += 1; return { packageName: WALL, state: "running", phase: "install", steps: [], warnings: [] }; }
	});
	const c = flow.container;
	await click(c.querySelector("[data-mod-rehearse-start]"));
	await settle(30);
	advanceClock(20000); // 启动 RPC 已耗 20 秒（真实 withTimeout 上限 30s，仍合法）
	await act(async () => { resolveStart(startResult()); });
	await settle(30);
	advanceClock(345000); // 从点击起已 365 秒 > 360 秒；旧实现从 rehearse 返回后才起算，此时仍剩 355 秒
	showPage();
	const timedOut = await waitFor(() => c.querySelector("[data-mod-rehearse-gate='fail']") !== null, 900);
	if (!timedOut) console.log("   [A4 红证据] 点击后已 365s 仍 gate=" + gateOf(c) + " statusCalls=" + statusCalls + "（旧 deadline 从 rehearse 返回才起算）");
	ok(timedOut, "A4【红】6 分钟从点击启动的绝对 deadline 起算：启动耗时 20s + 之后 345s → 超时 fail（旧实现会再等 355s）");
	ok(c.querySelector("[data-mod-rehearse-reason]")?.textContent.includes("uninstallRehearseTimeout") === true, "A4 超时 cause 仍是 uninstallRehearseTimeout");
	await cleanup(flow);
}

// ============================================================ A5（保留语义）：级联选项变化 → 旧 pass 作废、需重新预演（带 cascade:true）
{
	resetVisibility();
	const rehearseArgs = [];
	const resolutions = [];
	let statusCalls = 0;
	const flow = await renderFlow({
		preview: previewFor({ dependents: [{ packageName: "dep-pkg", type: "dependencies", spec: "^1.0.0" }], verdict: "caution", verdictReason: "有依赖" }),
		rehearse: async (name, options) => { rehearseArgs.push([name, options]); return startResult(); },
		rehearseStatus: () => { statusCalls += 1; return new Promise((resolve) => { resolutions.push(resolve); }); }
	});
	const c = flow.container;
	await click(c.querySelector("[data-mod-rehearse-start]"));
	const firstPolled = await waitFor(() => statusCalls >= 1, 3000);
	ok(firstPolled, "A5 第一次 status RPC 发生（可见路径 1.5s 才第一拍）");
	ok(c.querySelector("[data-uninstall-cascade]")?.disabled === true, "A5 预演 running 时级联复选框禁用（不能中途切目标）");
	await act(async () => { resolutions[0](terminal("pass")); });
	await settle(50);
	ok(gateOf(c) === "pass" && c.querySelector("[data-uninstall-confirm]").disabled === false, "A5 默认（不级联）预演通过 → gate=pass、确认可用");
	ok(JSON.stringify(rehearseArgs[0]?.[1]) === JSON.stringify({ cascade: false }), "A5 默认首次启动 options={cascade:false}");
	const cascadeBox = c.querySelector("[data-uninstall-cascade]");
	ok(cascadeBox !== null && cascadeBox.disabled === false, "A5 预演结束后有 dependents → 级联复选框可操作");
	await act(async () => { cascadeBox.click(); });
	await settle(30);
	ok(gateOf(c) === "none" && c.querySelector("[data-uninstall-confirm]").disabled === true, "A5 勾选级联 → 旧的 pass 作废、gate 回 none、确认禁用（硬闸门不放宽）");
	await click(c.querySelector("[data-mod-rehearse-start]"));
	const secondPolled = await waitFor(() => statusCalls >= 2, 3000);
	ok(secondPolled, "A5 级联变更后重新预演 → 新 runId 开始轮询");
	ok(rehearseArgs.length === 2 && JSON.stringify(rehearseArgs[1][1]) === JSON.stringify({ cascade: true }), "A5 重新预演带 {cascade:true}");
	if (resolutions[1]) await act(async () => { resolutions[1](terminal("pass")); });
	await settle(50);
	ok(gateOf(c) === "pass" && c.querySelector("[data-uninstall-confirm]").disabled === false, "A5 新目标收到 pass 后才解锁确认");
	await cleanup(flow);
}

// ============================================================ A6（保留语义）：切换 packageName → 旧轮询迟到 pass 不覆盖；取消（onDone(false)）后不卸载
{
	resetVisibility();
	let currentStatusResolve = null;
	let statusCalls = 0;
	const flow = await renderFlow({
		rehearse: async () => startResult(),
		rehearseStatus: () => { statusCalls += 1; return new Promise((resolve) => { currentStatusResolve = resolve; }); }
	});
	const c = flow.container;
	await click(c.querySelector("[data-mod-rehearse-start]"));
	const firstPolled = await waitFor(() => statusCalls >= 1, 3000);
	ok(firstPolled, "A6 第一次 status RPC 发生");
	// 同组件换 packageName（模拟父层把目标从 A 换成 B，但保留同一个 UninstallFlow 实例）
	await act(async () => {
		flow.root.render(React.createElement(UninstallFlow, { ...flow.props, packageName: "dsh-plugin-other" }));
	});
	await settle(40);
	ok(gateOf(c) === "none", "A6 切换 packageName → runId 递增、旧预演状态作废（gate=none）");
	const oldResolve = currentStatusResolve;
	currentStatusResolve = null;
	await act(async () => { oldResolve(terminal("pass")); });
	await settle(80);
	ok(gateOf(c) === "none" && c.querySelector("[data-uninstall-confirm]").disabled === true, "A6 旧 packageName 的迟到 pass 不覆盖新目标");
	// 取消按钮：onDone(false)（父层据此关闭面板），不调用 uninstall；此后 unmount 让旧请求失活
	const cancelBtn = Array.from(c.querySelectorAll("button")).find((b) => b.textContent.trim() === "cancel");
	ok(cancelBtn !== undefined, "A6 有取消按钮");
	if (cancelBtn) await click(cancelBtn);
	ok(flow.calls.done.includes(false), "A6 取消 → onDone(false)");
	ok(flow.calls.uninstall === 0, "A6 取消/切换后绝不调用 uninstall");
	await cleanup(flow);
}

// ============================================================ 宿主侧补充：单飞 / running→pass / 凭据 plan
console.log("== 宿主：modUninstallRehearse 单飞与凭据 ==");
{
	const dir = ddProfile("pm-a-regression-");
	const manifestPath = join(dir, "package.json");
	mkdirSync(join(dir, "node_modules", "pkg-a"), { recursive: true });
	mkdirSync(join(dir, "node_modules", "pkg-dep-a"), { recursive: true });
	writeFileSync(manifestPath, JSON.stringify({ name: "dsh-profile-web-test", private: true, dsh: { profile: { bundles: ["pkg-a", "pkg-dep-a"] } }, dependencies: { "pkg-a": "1.0.0", "pkg-dep-a": "1.0.0", "dsh-drydock": "1.3.2" } }, null, 2) + "\n", "utf8");
	writeFileSync(join(dir, "node_modules", "pkg-a", "package.json"), JSON.stringify({ name: "pkg-a", version: "1.0.0" }), "utf8");
	writeFileSync(join(dir, "node_modules", "pkg-dep-a", "package.json"), JSON.stringify({ name: "pkg-dep-a", version: "1.0.0", dependencies: { "pkg-a": "1.0.0" } }), "utf8");
	const entries = [];
	const ctx = inProfile({
		loader: {
			ctx: { baseUrl: pathToFileURL(join(dir, "package.json")).href.replace(/package\.json$/, "") },
			entries: () => entries,
			resolve: (id) => entries.find((e) => e.id === id)
		},
		on: () => {},
		inject: (services, okCb, failCb) => { if (typeof failCb === "function") failCb(); },
		logger: { info: () => {} },
		reflect: { provide: () => {} }
	});
	const svc = new PluginManagerPro(ctx, { protectedEntries: [], settleTimeoutMs: 100 });
	svc.__resolveDshHome = () => join(dir, "..");
	let releaseRunner = null;
	let runnerCalls = 0;
	let seenRemove = null;
	svc.__runShadowBoot = async (options) => {
		runnerCalls += 1;
		seenRemove = Array.isArray(options.removePackages) ? options.removePackages.slice() : null;
		await new Promise((resolve) => { releaseRunner = resolve; });
		return { ok: true, phase: "done", ms: 5, port: 33099, profile: "stub", reason: null, steps: [{ phase: "uninstall", ok: true, ms: 5 }], warnings: [], cleanup: { ok: true, leftovers: [], kept: false }, removePackages: options.removePackages };
	};
	const first = await svc.modUninstallRehearse("pkg-a", { cascade: true });
	ok(first.state === "running" && first.packageName === "pkg-a", "宿主：启动立即返回 running 投影（同一 Map 的 state 已 running）");
	ok(seenRemove !== null && seenRemove.join(",") === "pkg-a,pkg-dep-a", "宿主：cascade 移除计划 = pkg-a + 依赖它的 pkg-dep-a（进入隔离 remove）");
	const again = await svc.modUninstallRehearse("pkg-a", { cascade: true });
	ok(runnerCalls === 1 && again.state === "running", "宿主：同包 running 时重复启动不并行（runner 仍只 1 次、返回 running 投影）");
	const other = await svc.modUninstallRehearse("pkg-dep-a", { cascade: false });
	ok(other.state === "fail" && /另一场预演正在进行/.test(other.reason ?? "") && runnerCalls === 1, "宿主：另一包在预演进行中 → fail（单飞是全局的，不并行）");
	ok(svc.uninstallRehearsalGate(["pkg-a"], ["pkg-a", "pkg-dep-a"]).ok === false, "宿主：running 期间还没有通过凭据 → 闸门不放行");
	ok(typeof releaseRunner === "function", "宿主：runner 仍在等待（未提前收敛状态）");
	if (typeof releaseRunner === "function") releaseRunner();
	for (let i = 0; i < 200 && svc.uninstallRehearsalStateFor("pkg-a").state === "running"; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
	const final = await svc.modUninstallRehearseStatus("pkg-a");
	ok(final.state === "pass" && final.ok === true, "宿主：runner ok 后同一 Map 状态 running→pass（status 读到 pass）");
	const rec = svc.uninstallRehearsalPasses.get("pkg-a");
	ok(rec !== undefined && rec.plan.join(",") === "pkg-a,pkg-dep-a", "宿主：通过凭据的 plan 与本次 cascade 移除计划逐项一致");
	ok(svc.uninstallRehearsalGate(["pkg-a"], ["pkg-a", "pkg-dep-a"]).ok === true, "宿主：同计划（cascade）闸门放行");
	ok(svc.uninstallRehearsalGate(["pkg-a"], ["pkg-a"]).ok === false, "宿主：不同计划（漏 cascade）闸门仍拒（凭据不能泛化）");
	// 使用后消耗：下一轮必须重新预演
	svc.consumeUninstallRehearsalPass("pkg-a");
	ok(svc.uninstallRehearsalGate(["pkg-a"], ["pkg-a", "pkg-dep-a"]).ok === false, "宿主：凭据一次性消耗后必须重新预演");
	rmSync(dirname(dirname(dir)), { recursive: true, force: true });
}

console.log(`\n${failures.length === 0 ? "PASS" : "FAIL"} ${checks.length - failures.length} / ${checks.length}`);
if (failures.length > 0) { console.error("失败项：\n - " + failures.join("\n - ")); process.exit(1); }
process.exit(0);
