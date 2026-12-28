#!/usr/bin/env node
// test/test-desktop-install-ui.mjs — 1.3.2-rc.2（A3）：桌面委托安装区的客户端渲染与交互（jsdom，真实打包产物 lib/client.js）。
// 只跑构建产物，不 spawn、不触网。覆盖：
//   1) delegated + delegate 能力允许时渲染「安装插件」区；delegate 不允许时不渲染；
//   2) 空 spec 点「检查」只给本地提示，不调用 api.inspectInstall；
//   3) 检查 → accepted 才出现「安装」按钮，显示 name@version / description / bundle；
//   4) 检查 refused / error → 显示原因，不出现「安装」按钮；
//   5) 安装调用 api.installBundle(spec, { requestId })；pendingBuilds 非空时显示警示块与脚本清单，
//      **不会自动批准**；点「允许这些脚本并重试」才带 approvedBuilds 重试；成功后清确认块/检查结果并 reload；
//   6) 安装中可点「取消安装」→ api.cancelInstall(requestId)（requestId 与 installBundle 收到的一致）；
//   7) 安装失败（无 pendingBuilds）→ error 反馈；安装中显示「正在安装…」进度提示。
// 用法：node test/test-desktop-install-ui.mjs（先 node build.mjs）
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import { JSDOM } from "jsdom";
import React from "react";

const require = createRequire(import.meta.url);
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div><div id='root2'></div></body></html>", { url: "http://127.0.0.1:3080/" });
global.window = dom.window;
global.document = dom.window.document;
Object.defineProperty(global, "navigator", { value: dom.window.navigator, configurable: true });
global.HTMLElement = dom.window.HTMLElement;
global.Node = dom.window.Node;
global.getComputedStyle = dom.window.getComputedStyle;
global.CSS = dom.window.CSS;
global.IS_REACT_ACT_ENVIRONMENT = true;
// 注意：react-dom 必须在 global.window/document 就绪之后加载（动态 import）—— 否则 React 的 value tracker
// 不会接管 input.value，原型 setter + input 事件也驱动不了受控输入的 onChange（test-render 的旧注记即此因）。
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
function deferred() {
	let resolve;
	let reject;
	const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
	return { promise, resolve, reject };
}

// ---- 快照与策略（rc.2：delegate / repair / selfUpdate 都开放）----
const delegatedPolicy = {
	mode: "delegated", adapter: "official-desktop", code: "ok", reason: "桌面形态：已委托官方插件管理器",
	probe: { phase: "ok", full: true, fastMs: 2, fingerprint: "abc123", version: "0.3.0-rc.5" },
	values: { packages: "on", rescue: "on", console: "auto" },
	source: { packages: "default", rescue: "default", console: "default" },
	issues: [],
	capabilities: {
		local: { allow: false, code: "desktop", reason: "" },
		repair: { allow: true, code: "ok", reason: "" },
		service: { allow: false, code: "desktop", reason: "" },
		rescueConsole: { allow: false, code: "desktop", reason: "" },
		packages: { allow: false, code: "later", reason: "" },
		delegate: { allow: true, code: "ok", reason: "安装/启停/更新/卸载委托给官方插件管理器" },
		quarantine: { allow: true, code: "ok", reason: "" },
		selfUpdate: { allow: true, code: "ok", reason: "" },
		market: { allow: false, code: "later", reason: "" },
		scenarios: { allow: false, code: "later", reason: "" }
	}
};
function makeSnapshot(policy) {
	return { profileName: "desktop", hostForm: "desktop", policy: policy ?? delegatedPolicy, entries: [], sources: [], official: null, lastRefresh: null };
}

const accepted = (spec, name, version, description) => ({
	ok: true, status: "accepted", spec, kind: "bundle", name, version, description,
	bundle: true, problem: null, reason: null, message: "可安装"
});
const refused = (spec, message) => ({
	ok: false, status: "refused", spec, kind: null, name: null, version: null, description: null,
	bundle: null, problem: "not-a-bundle", reason: message, message
});

// ---- 1) 安装区渲染 + 空 spec 本地提示 ----
let current = makeSnapshot();
let inspectImpl = async (spec) => accepted(spec, "left-pad", "1.0.0", "一个示例插件包");
let installImpl = async () => ({ ok: true, status: "installed", code: "applied", message: "已安装 left-pad。", packageName: "left-pad", version: "1.0.0", pendingBuilds: [] });
let cancelImpl = async () => ({ ok: true, status: "cancelled", message: "已取消安装。" });
const calls = { list: 0, inspect: [], install: [], cancel: [] };
const api = {
	list: async () => { calls.list += 1; return current; },
	refresh: async () => current,
	inspectInstall: async (spec) => { calls.inspect.push(spec); return inspectImpl(spec); },
	installBundle: async (spec, options) => { calls.install.push([spec, options]); return installImpl(spec, options); },
	cancelInstall: async (requestId) => { calls.cancel.push(requestId); return cancelImpl(requestId); }
};

const rootEl = document.getElementById("root");
const root = createRoot(rootEl);
await act(async () => { root.render(React.createElement(PluginManagerProPage, { ...api, t })); });
await flush();
ok(rootEl.querySelector('[data-drydock-delegated="1"]') !== null, "delegated 模式必须渲染委托主页面");
ok(rootEl.querySelector('[data-delegated-install-section="1"]') !== null, "delegate 允许时应渲染「安装插件」区");
const input = rootEl.querySelector('[data-delegated-install-input="1"]');
ok(input !== null && typeof input.placeholder === "string" && input.placeholder.length > 0, "安装区应有输入框（带占位提示）");
ok(rootEl.querySelector('[data-delegated-install="1"]') === null, "还没检查通过时不应出现「安装」按钮");
await act(async () => { rootEl.querySelector('[data-delegated-inspect="1"]').dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
await flush();
ok(calls.inspect.length === 0, "空 spec 点「检查」不得调用 api.inspectInstall");
const warn = rootEl.querySelector('[data-delegated-feedback="warning"]');
ok(warn !== null && warn.textContent.includes("delegatedInstallNeedSpec"), "空 spec 应给本地提示 delegatedInstallNeedSpec");

// ---- 2) 输入 spec → 检查 accepted → 显示结果与「安装」按钮 ----
// React 18 + jsdom：直接赋值会被 React 的 value tracker 当成「值没变」，必须走原型上的原生 setter 再派发 input。
const nativeSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value").set;
await act(async () => {
	nativeSetter.call(input, "left-pad@1.0.0");
	input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
});
ok(rootEl.querySelector('[data-delegated-install-input="1"]').value === "left-pad@1.0.0", `输入框应受控更新为输入值（实际 ${JSON.stringify(rootEl.querySelector('[data-delegated-install-input="1"]').value)}）`);
await act(async () => { rootEl.querySelector('[data-delegated-inspect="1"]').dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
await flush();
ok(calls.inspect.length === 1 && calls.inspect[0] === "left-pad@1.0.0", `检查应调用 inspectInstall("left-pad@1.0.0")，实际 ${JSON.stringify(calls.inspect)}`);
const inspectResult = rootEl.querySelector('[data-delegated-inspect-result="accepted"]');
ok(inspectResult !== null, "检查通过应渲染 accepted 结果块");
ok(inspectResult.textContent.includes("left-pad") && inspectResult.textContent.includes("@1.0.0"), "检查结果应显示 name@version");
ok(inspectResult.textContent.includes("一个示例插件包"), "检查结果应显示 description");
ok(inspectResult.querySelector('[data-delegated-inspect-bundle="yes"]') !== null && inspectResult.textContent.includes("delegatedInstallBundleYes"), "检查结果应显示 bundle 可安装");
ok(rootEl.querySelector('[data-delegated-install="1"]') !== null, "检查 accepted 后应出现「安装」按钮");

// ---- 3) 安装（挂起）→ 进度提示 / 取消按钮 / 不自动批准 pendingBuilds ----
const pendingInstall = deferred();
installImpl = () => pendingInstall.promise;
await act(async () => { rootEl.querySelector('[data-delegated-install="1"]').dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
await flush();
ok(calls.install.length === 1 && calls.install[0][0] === "left-pad@1.0.0", `安装应调用 installBundle("left-pad@1.0.0", …)，实际 ${JSON.stringify(calls.install.map((c) => c[0]))}`);
const firstOptions = calls.install[0][1];
ok(firstOptions !== undefined && firstOptions !== null && typeof firstOptions === "object", "installBundle 第二参数必须是对象");
ok(typeof firstOptions.requestId === "string" && firstOptions.requestId.length > 0, "installBundle 应带 requestId（用于取消）");
ok(firstOptions.approvedBuilds === undefined, "首次安装不得携带 approvedBuilds");
ok(rootEl.textContent.includes("delegatedInstallInstalling"), "安装中应显示「正在安装…可能需要几分钟」进度提示");
ok(rootEl.querySelector('[data-delegated-cancel="1"]') !== null, "安装中应显示「取消安装」按钮");
pendingInstall.resolve({ ok: false, status: "failed", code: "build-scripts", message: "需要在界面确认允许构建脚本后重试：esbuild, left-pad", packageName: "left-pad", version: "1.0.0", pendingBuilds: ["esbuild", "left-pad"] });
await flush();
const buildsEl = rootEl.querySelector('[data-delegated-builds="1"]');
ok(buildsEl !== null, "pendingBuilds 非空时应显示构建脚本确认警示块");
ok(buildsEl.textContent.includes("esbuild") && buildsEl.textContent.includes("left-pad"), "警示块应列出待确认的脚本名");
ok(buildsEl.textContent.includes("delegatedInstallBuildsHint"), "警示块应说明脚本只在显式允许后才执行");
ok(calls.install.length === 1, "pendingBuilds 出现后绝不得自动重试/自动批准");
ok(rootEl.querySelector('[data-delegated-approve="1"]') !== null, "警示块应有「允许这些脚本并重试」按钮");

// ---- 4) 显式点「允许并重试」→ 带 approvedBuilds → 成功 → 清块/清检查结果/reload ----
installImpl = async () => ({ ok: true, status: "installed", code: "applied", message: "已安装 left-pad。", packageName: "left-pad", version: "1.0.0", pendingBuilds: [] });
const listBeforeApprove = calls.list;
await act(async () => { rootEl.querySelector('[data-delegated-approve="1"]').dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
await flush();
ok(calls.install.length === 2, `点允许并重试后应第二次调用 installBundle，实际 ${calls.install.length}`);
ok(calls.install[1][0] === "left-pad@1.0.0", "重试仍用同一 spec");
ok(JSON.stringify(calls.install[1][1].approvedBuilds) === JSON.stringify(["esbuild", "left-pad"]), `重试必须带完整的 approvedBuilds，实际 ${JSON.stringify(calls.install[1][1].approvedBuilds)}`);
ok(typeof calls.install[1][1].requestId === "string" && calls.install[1][1].requestId !== calls.install[0][1].requestId, "每次安装应有新的 requestId");
await flush();
ok(rootEl.querySelector('[data-delegated-builds="1"]') === null, "成功安装后应清除构建脚本确认块");
ok(rootEl.querySelector('[data-delegated-inspect-result]') === null, "成功安装后应清空检查结果");
ok(rootEl.querySelector('[data-delegated-install="1"]') === null, "成功安装后没有新的检查结果，不应再有「安装」按钮");
const okFeedback = rootEl.querySelector('[data-delegated-feedback="success"]');
ok(okFeedback !== null && okFeedback.textContent.includes("已安装 left-pad。"), "安装成功应显示宿主返回的 message");
ok(calls.list > listBeforeApprove, "安装成功后应重新拉取列表（reload）");

// ---- 5) 取消安装：cancelInstall(requestId) 与 installBundle 收到的一致 ----
await act(async () => {
	nativeSetter.call(rootEl.querySelector('[data-delegated-install-input="1"]'), "slow-pkg");
	rootEl.querySelector('[data-delegated-install-input="1"]').dispatchEvent(new dom.window.Event("input", { bubbles: true }));
});
ok(rootEl.querySelector('[data-delegated-inspect-result]') === null || rootEl.querySelector('[data-delegated-inspect-result="accepted"]') === null, "改输入应清空上一次接受的检查结果");
inspectImpl = async (spec) => accepted(spec, "slow-pkg", "2.0.0", "慢插件");
await act(async () => { rootEl.querySelector('[data-delegated-inspect="1"]').dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
await flush();
ok(rootEl.querySelector('[data-delegated-install="1"]') !== null, "slow-pkg 检查通过后应出现安装按钮");
const slowInstall = deferred();
installImpl = () => slowInstall.promise;
await act(async () => { rootEl.querySelector('[data-delegated-install="1"]').dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
await flush();
const slowReqId = calls.install[calls.install.length - 1][1].requestId;
ok(typeof slowReqId === "string" && slowReqId.length > 0, "slow-pkg 安装应带 requestId");
await act(async () => { rootEl.querySelector('[data-delegated-cancel="1"]').dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
await flush();
ok(calls.cancel.length === 1 && calls.cancel[0] === slowReqId, `取消安装应调用 cancelInstall(${slowReqId})，实际 ${JSON.stringify(calls.cancel)}`);
ok(rootEl.textContent.includes("已取消安装。"), "取消后应显示宿主返回的 message");
slowInstall.resolve({ ok: false, status: "cancelled", code: "cancelled", message: "安装已取消。", packageName: null, version: null, pendingBuilds: [] });
await flush();
ok(rootEl.querySelector('[data-delegated-cancel="1"]') === null, "在途安装收尾后应清除取消按钮");
ok(rootEl.querySelector('[data-delegated-install="1"]') !== null, "取消后仍保留检查通过的安装按钮（可再试）");

// ---- 6) 检查 refused → 显示原因、不出现安装按钮 ----
await act(async () => {
	nativeSetter.call(rootEl.querySelector('[data-delegated-install-input="1"]'), "not-a-plugin");
	rootEl.querySelector('[data-delegated-install-input="1"]').dispatchEvent(new dom.window.Event("input", { bubbles: true }));
});
inspectImpl = async (spec) => refused(spec, "不是可安装的插件包。");
await act(async () => { rootEl.querySelector('[data-delegated-inspect="1"]').dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
await flush();
const refusedEl = rootEl.querySelector('[data-delegated-inspect-result="refused"]');
ok(refusedEl !== null && refusedEl.textContent.includes("不是可安装的插件包。"), "检查 refused 应显示原因/拒绝文案");
ok(rootEl.querySelector('[data-delegated-install="1"]') === null, "检查 refused 时不得出现「安装」按钮");

// ---- 7) 检查抛错 → error 反馈，不出现安装按钮 ----
inspectImpl = async () => { throw new Error("inspect boom"); };
await act(async () => { rootEl.querySelector('[data-delegated-inspect="1"]').dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
await flush();
const errEl = rootEl.querySelector('[data-delegated-feedback="error"]');
ok(errEl !== null && errEl.textContent.includes("inspect boom"), "检查抛错应显示错误反馈");
ok(rootEl.querySelector('[data-delegated-inspect-result]') === null && rootEl.querySelector('[data-delegated-install="1"]') === null, "检查抛错后不应残留安装按钮");

// ---- 8) 安装失败（无 pendingBuilds）→ error 反馈，不显示确认块 ----
inspectImpl = async (spec) => accepted(spec, "bad-pkg", "3.0.0", "失败插件");
await act(async () => { rootEl.querySelector('[data-delegated-inspect="1"]').dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
await flush();
installImpl = async () => ({ ok: false, status: "failed", code: "incompatible-version", message: "版本不兼容：需要 >= 0.5.0", packageName: "bad-pkg", version: "3.0.0", pendingBuilds: [] });
await act(async () => { rootEl.querySelector('[data-delegated-install="1"]').dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
await flush();
const failEl = rootEl.querySelector('[data-delegated-feedback="error"]');
ok(failEl !== null && failEl.textContent.includes("版本不兼容：需要 >= 0.5.0"), "安装失败应显示宿主返回的失败原因");
ok(rootEl.querySelector('[data-delegated-builds="1"]') === null, "无 pendingBuilds 时不得显示构建脚本确认块");

// ---- 8b) 1.3.2-rc.2（reviewer）：pendingBuilds 出现后改输入（spec B）必须清掉旧的 pendingBuilds/pendingSpec ----
await act(async () => {
	nativeSetter.call(rootEl.querySelector('[data-delegated-install-input="1"]'), "pending-a");
	rootEl.querySelector('[data-delegated-install-input="1"]').dispatchEvent(new dom.window.Event("input", { bubbles: true }));
});
inspectImpl = async (spec) => accepted(spec, "pending-a", "1.0.0", "待确认构建脚本的插件");
await act(async () => { rootEl.querySelector('[data-delegated-inspect="1"]').dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
await flush();
installImpl = async () => ({ ok: false, status: "failed", code: "build-scripts", message: "需要确认构建脚本", packageName: "pending-a", version: "1.0.0", pendingBuilds: ["postinstall-a"] });
await act(async () => { rootEl.querySelector('[data-delegated-install="1"]').dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
await flush();
const buildsA = rootEl.querySelector('[data-delegated-builds="1"]');
ok(buildsA !== null && buildsA.textContent.includes("postinstall-a"), "pending-a 安装应显示构建脚本确认块");
const installCallsAfterPending = calls.install.length;
// 用户把输入改成 spec B：旧的 pendingBuilds 警示块必须立刻消失，绝不保留「允许并重试」去装 A
await act(async () => {
	nativeSetter.call(rootEl.querySelector('[data-delegated-install-input="1"]'), "pending-b");
	rootEl.querySelector('[data-delegated-install-input="1"]').dispatchEvent(new dom.window.Event("input", { bubbles: true }));
});
ok(rootEl.querySelector('[data-delegated-install-input="1"]').value === "pending-b", "输入框应显示新 spec pending-b");
ok(rootEl.querySelector('[data-delegated-builds="1"]') === null, "改输入后旧 pendingBuilds 警示块必须清除（不能再用旧 spec A 批准重试）");
ok(rootEl.querySelector('[data-delegated-approve="1"]') === null && rootEl.querySelector('[data-delegated-builds-dismiss="1"]') === null, "改输入后不应残留旧 spec 的「允许并重试 / 取消」按钮");
ok(rootEl.querySelector('[data-delegated-inspect-result]') === null && rootEl.querySelector('[data-delegated-install="1"]') === null, "改输入后检查结果与安装按钮也应清除");
ok(calls.install.length === installCallsAfterPending, "改输入不得触发任何安装调用");

// ---- 9) delegate 能力不允许 → 不渲染安装区 ----
const policyNoInstall = { ...delegatedPolicy, capabilities: { ...delegatedPolicy.capabilities, delegate: { allow: false, code: "off", reason: "delegated 已关闭" } } };
const root2El = document.getElementById("root2");
const root2 = createRoot(root2El);
await act(async () => { root2.render(React.createElement(PluginManagerProPage, { ...api, list: async () => makeSnapshot(policyNoInstall), t })); });
await flush();
ok(root2El.querySelector('[data-drydock-delegated="1"]') !== null, "delegate 关闭时仍走委托主页面");
ok(root2El.querySelector('[data-delegated-install-section="1"]') === null, "delegate 能力不允许时不应渲染安装区");
ok(root2El.querySelector('[data-delegated-install-input="1"]') === null, "delegate 能力不允许时不应渲染安装输入框");

await act(async () => { root.unmount(); root2.unmount(); });
console.log(`DESKTOP INSTALL UI OK: ${checks} checks`);
