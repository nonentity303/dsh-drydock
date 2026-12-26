// 1.3.1-rc.2：更新/卸载等写操作的活跃 Agent 会话门禁。
// 宿主侧走真实 PluginManagerPro + Typert codec（假注册表），客户端走真实 DOM（jsdom）。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import { openHost } from "./dd13-host-fixture.mjs";
import {
	createAgentSessionGate, runWithAgentSessionGate, AgentSessionGateCancelled, sessionGateCode
} from "../src/agent-session-gate.mjs";

let passed = 0;
const ok = (name) => { passed++; console.log(`PASS ${name}`); };
const sleep = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(check, label = "DOM condition") {
	for (let i = 0; i < 200; i++) {
		const value = check();
		if (value) return value;
		await sleep(5);
	}
	throw new Error(`timeout waiting for ${label}`);
}

// ---- A. 错误识别与客户端重试器（不依赖 DOM）
{
	assert.equal(sessionGateCode(Object.assign(new Error("busy"), { code: "agent-sessions-active" })), "agent-sessions-active");
	assert.equal(sessionGateCode(new Error("agent-sessions-unknown: registry broken")), "agent-sessions-unknown");
	assert.equal(sessionGateCode(Object.assign(new Error("read-only"), { code: "read-only" })), "");
	assert.equal(sessionGateCode(new Error("ordinary failure")), "");
	let attempts = 0;
	let asked = 0;
	const result = await runWithAgentSessionGate(async () => {
		attempts++;
		if (attempts === 1) throw Object.assign(new Error("agent-sessions-active: busy"), { code: "agent-sessions-active" });
		return "written";
	}, async () => { asked++; });
	assert.equal(result, "written");
	assert.equal(attempts, 2);
	assert.equal(asked, 1);
	let untouched = 0;
	let askedOnPlain = 0;
	await assert.rejects(runWithAgentSessionGate(async () => { untouched++; throw new Error("database busy"); }, async () => { askedOnPlain++; }), /database busy/);
	assert.equal(untouched, 1);
	assert.equal(askedOnPlain, 0);
	let afterCancel = 0;
	const cancelled = await runWithAgentSessionGate(async () => {
		afterCancel++;
		throw Object.assign(new Error("agent-sessions-active: busy"), { code: "agent-sessions-active" });
	}, async () => { throw new AgentSessionGateCancelled("cancelled"); }).then(() => null, (error) => error);
	assert.ok(cancelled instanceof AgentSessionGateCancelled);
	assert.equal(cancelled.sessionGateCancelled, true);
	assert.equal(afterCancel, 1);
	ok("门禁错误识别、仅对结构化拒绝弹窗并在结束后重试、取消不重试");
}

// ---- B. 真实宿主：读注册表、写前拒绝、等待/强打断后的解锁、旧宿主兼容
const runningAgent = (id) => {
	const agent = {
		id, status: "running", causes: [],
		cancel(cause) { this.causes.push(cause); this.status = "idle"; },
		whenIdle() { return Promise.resolve(); }
	};
	return agent;
};
{
	const agent = runningAgent("session-running-1");
	const idle = { id: "session-idle-2", status: "idle", causes: [], cancel() { throw new Error("idle 不应被取消"); }, whenIdle: async () => {} };
	const agents = { list: () => [idle, agent], get: (id) => [idle, agent].find((item) => item.id === id) };
	const h = openHost("web", undefined, { agents });
	try {
		await h.host.dd.ready;
		const status = await h.rpc("agentSessionStatus");
		assert.equal(status.state, "active");
		assert.deepEqual(status.sessions, [{ id: "session-running-1" }]);
		assert.equal(status.canInterrupt, true);
		const before = readFileSync(join(h.dir, "cordis.patch.yml"), "utf8");
		for (const [label, call] of [
			["setEnabled", () => h.rpc("setEnabled", "demo", false)],
			["update", () => h.rpc("update", ["demo-package"])],
			["uninstallPackages", () => h.rpc("uninstallPackages", ["demo-package"], { cascade: false })],
			["restartHarness", () => h.rpc("restartHarness")],
			["repairHarness", () => h.rpc("repairHarness")],
			["fixProfile", () => h.rpc("fixProfile")],
			["scenarioApply", () => h.rpc("scenarioApply", "missing-scenario", false)],
			["selfUpdateDecide", () => h.rpc("selfUpdateDecide", "now")]
		]) {
			await assert.rejects(call, { code: "agent-sessions-active" }, `${label} 应在写入前被活跃会话拒绝`);
		}
		assert.equal(readFileSync(join(h.dir, "cordis.patch.yml"), "utf8"), before, "被拒绝的写入不得改 profile");
		// 失效/不存在的预演键只是返回 stale，不应弹窗；有效的预演制品才进入写入门禁。
		assert.equal((await h.rpc("marketCommitInstall", "missing-key")).code, "rehearsal-stale");
		const prepared = { packageName: "rehearsed-demo" };
		const rehearsal = { state: "pass", prepared, expiresAt: new Date(Date.now() + 600000).toISOString() };
		h.host.marketRehearsalStates.set("gate-rehearsal", rehearsal);
		await assert.rejects(h.rpc("marketCommitInstall", "gate-rehearsal"), { code: "agent-sessions-active" });
		assert.equal(rehearsal.prepared, prepared, "先拒绝后提交，被拒绝时不能提前消耗预演制品");

		// 纯读、纯检查目录、dry-run 不应弹门禁（否则自动轮询会不断打扰用户）。
		assert.equal((await h.rpc("checkDownloads")).installed.length, 0);
		const dryMarket = await h.host.marketInstall({}, true);
		assert.equal(dryMarket.code, "unsupported-source");
		await assert.rejects(h.host.scenarioApply("missing-scenario", true), (error) => !error.code && /场景不存在/.test(error.message));

		const interrupted = await h.rpc("interruptAgentSessions");
		assert.deepEqual(interrupted.interrupted, ["session-running-1"]);
		assert.deepEqual(interrupted.remaining, []);
		assert.equal(interrupted.state, "idle");
		assert.deepEqual(agent.causes, [{ kind: "user" }], "应与用户 Stop 使用相同的取消原因");
		assert.equal(idle.causes.length, 0, "空闲会话不取消");
		assert.equal((await h.rpc("agentSessionStatus")).state, "idle");
		const after = await h.rpc("resetToggles");
		assert.ok(Array.isArray(after.entries), "会话空闲后写操作应恢复放行");
		ok("真实宿主：只列运行中会话、九类写入在落盘前拒绝、纯读/dry-run 无门槛、等待/强打断后可继续写");
	} finally { h.close(); }
}
{
	// 有 whenIdle 但取消后暂时仍 running：不得宣称已打断；暴露 remaining 供 UI 继续等待/再次强打断。
	const agent = {
		id: "stubborn", status: "running", cancelCalls: 0,
		cancel() { this.cancelCalls++; }, whenIdle() { return new Promise(() => {}); }
	};
	const h = openHost("web", undefined, { agents: { list: () => [agent] } });
	try {
		await h.host.dd.ready;
		const started = Date.now();
		const result = await h.rpc("interruptAgentSessions");
		assert.deepEqual(result.interrupted, []);
		assert.deepEqual(result.remaining, ["stubborn"]);
		assert.equal(result.state, "active");
		assert.match(result.reason, /仍未结束|仍在运行/);
		assert.equal(agent.cancelCalls, 1);
		assert.ok(Date.now() - started >= 7900, "应给 whenIdle 有限等待（约 8 秒）而不是立即误报完成");
		await assert.rejects(h.rpc("setEnabled", "demo", false), { code: "agent-sessions-active" });
		ok("取消后仍有会话存活：如实返回 remaining 并在服务端再次拒绝写入");
	} finally { h.close(); }
}
{
	// 状态读坏 fail-closed；只读功能不受影响；旧宿主（无注册表）保持直通。
	const broken = openHost("web", undefined, { agents: { list() { throw new Error("registry exploded"); } } });
	try {
		await broken.host.dd.ready;
		const status = await broken.rpc("agentSessionStatus");
		assert.equal(status.state, "unknown");
		assert.equal(status.canInterrupt, false);
		assert.match(status.reason, /registry exploded/);
		await assert.rejects(broken.rpc("setEnabled", "demo", false), { code: "agent-sessions-unknown" });
		await assert.rejects(broken.rpc("interruptAgentSessions"), { code: "agent-sessions-unknown" });
		assert.ok((await broken.rpc("list")).entries.length >= 0, "读列表不受门禁影响");
	} finally { broken.close(); }
	const malformed = openHost("web", undefined, { agents: { list: () => [{ id: "bad", status: "mystery" }] } });
	try {
		await malformed.host.dd.ready;
		assert.equal((await malformed.rpc("agentSessionStatus")).state, "unknown");
		await assert.rejects(malformed.rpc("resetToggles"), { code: "agent-sessions-unknown" });
	} finally { malformed.close(); }
	const old = openHost("web");
	try {
		await old.host.dd.ready;
		assert.equal((await old.rpc("agentSessionStatus")).state, "unsupported");
		const snapshot = await old.rpc("resetToggles");
		assert.ok(Array.isArray(snapshot.entries), "旧宿主没有 agents 注册表时继续按原行为放行");
		ok("注册表异常/形状不符时 fail-closed；旧宿主缺少注册表时仍可写");
	} finally { old.close(); }
}

// ---- C. 客户端真实 DOM：等待、强制打断、取消、未知状态
const labels = { agentGateCancelled: "CANCELLED" };
const t = (key) => labels[key] ?? key;
function dom() {
	const page = new JSDOM("<!doctype html><body><button id=\"origin\">origin</button></body>");
	page.window.document.getElementById("origin").focus();
	return page.window.document;
}
async function opens(doc) {
	return await waitFor(() => doc.querySelector('[role="dialog"][aria-modal="true"]'), "gate dialog");
}
{
	const doc = dom();
	let polls = 0;
	let interrupts = 0;
	const gate = createAgentSessionGate({
		t, document: doc, pollMs: 10,
		invoke: async (method) => {
			if (method === "interruptAgentSessions") { interrupts++; throw new Error("不应打断"); }
			polls++;
			return polls >= 3 ? { state: "idle", sessions: [], canInterrupt: true, reason: null } : { state: "active", sessions: [{ id: "s-wait" }], canInterrupt: true, reason: null };
		}
	});
	const flight = gate.request();
	const dialog = await opens(doc);
	assert.match(dialog.textContent, /s-wait/);
	assert.equal(dialog.querySelector('[data-agent-gate-action="wait"]').disabled, false);
	assert.equal(dialog.querySelector('[data-agent-gate-action="force"]').disabled, false);
	dialog.querySelector('[data-agent-gate-action="wait"]').click();
	await waitFor(() => doc.querySelector('[data-agent-gate-phase="waiting"]'), "waiting phase");
	assert.match(doc.querySelector("[data-agent-gate-live]").textContent, /agentGateWaiting/);
	await flight;
	assert.equal(polls, 3, "等待应轮询直到宿主确认 idle");
	assert.equal(interrupts, 0, "等待模式绝不调用强打断");
	assert.equal(doc.querySelector("[data-agent-session-gate]"), null, "结束后移除遮罩");
	assert.equal(doc.activeElement?.id, "origin", "结束后焦点回到原控件");
	ok("客户端等待：显示会话、轮询到 idle、自动继续，且不取消任何 Agent");
}
{
	const doc = dom();
	let running = true;
	const causes = [];
	let statusCalls = 0;
	const gate = createAgentSessionGate({
		t, document: doc, pollMs: 10,
		invoke: async (method) => {
			if (method === "interruptAgentSessions") {
				running = false;
				causes.push({ kind: "user" });
				return { interrupted: ["s-force"], remaining: [], state: "idle", reason: null };
			}
			statusCalls++;
			return running ? { state: "active", sessions: [{ id: "s-force" }], canInterrupt: true, reason: null } : { state: "idle", sessions: [], canInterrupt: true, reason: null };
		}
	});
	const flight = gate.request();
	let dialog = await opens(doc);
	dialog.querySelector('[data-agent-gate-action="force"]').click();
	await flight;
	assert.equal(causes.length, 1);
	assert.deepEqual(causes[0], { kind: "user" });
	assert.ok(statusCalls >= 2, "强打断后应重新读取状态并再次尝试原写入");
	assert.equal(doc.querySelector("[data-agent-session-gate]"), null);
	ok("客户端强制打断：先取消再复查 idle，之后才放行原操作");
}
{
	const doc = dom();
	const gate = createAgentSessionGate({
		t, document: doc, pollMs: 10,
		invoke: async (method) => {
			if (method === "interruptAgentSessions") throw new Error("不应打断");
			return { state: "active", sessions: [{ id: "s-cancel" }], canInterrupt: true, reason: null };
		}
	});
	const observed = gate.request().then(() => null, (error) => error);
	const dialog = await opens(doc);
	dialog.querySelector('[data-agent-gate-action="cancel"]').click();
	const error = await observed;
	assert.ok(error instanceof AgentSessionGateCancelled);
	assert.equal(error.message, "CANCELLED");
	assert.equal(doc.querySelector("[data-agent-session-gate]"), null);
	ok("客户端取消：抛出专用 Abort 错误，不打断也不写入");
}
{
	const doc = dom();
	let state = "unknown";
	let calls = 0;
	const gate = createAgentSessionGate({
		t, document: doc, pollMs: 10,
		invoke: async (method) => {
			if (method === "interruptAgentSessions") throw new Error("未知状态禁止强打断");
			calls++;
			return state === "unknown"
				? { state: "unknown", sessions: [], canInterrupt: false, reason: "registry exploded" }
				: { state: "idle", sessions: [], canInterrupt: true, reason: null };
		}
	});
	const flight = gate.request();
	const dialog = await opens(doc);
	assert.equal(doc.querySelector("[data-agent-session-gate]").dataset.agentGatePhase, "unknown");
	assert.equal(dialog.querySelector('[data-agent-gate-action="force"]'), null, "未知状态不提供强制打断");
	assert.match(dialog.textContent, /registry exploded/);
	state = "idle";
	dialog.querySelector('[data-agent-gate-action="retry"]').click();
	await flight;
	assert.equal(calls, 2, "重试检查重新读取宿主状态");
	assert.equal(doc.querySelector("[data-agent-session-gate]"), null);
	ok("客户端未知状态：不猜测为 idle、不给强打断，仅重试检查或取消");
}
{
	const doc = dom();
	let running = true;
	let interruptCalls = 0;
	const gate = createAgentSessionGate({
		t, document: doc, pollMs: 10,
		invoke: async (method) => {
			if (method === "interruptAgentSessions") {
				interruptCalls++;
				return { interrupted: [], remaining: ["s-still"], state: "active", reason: "仍在运行" };
			}
			return running ? { state: "active", sessions: [{ id: "s-still" }], canInterrupt: true, reason: null } : { state: "idle", sessions: [], canInterrupt: true, reason: null };
		}
	});
	const flight = gate.request();
	let dialog = await opens(doc);
	dialog.querySelector('[data-agent-gate-action="force"]').click();
	await waitFor(() => doc.querySelector("[data-agent-gate-phase]")?.dataset.agentGatePhase === "prompt" && doc.querySelector("[role=dialog]")?.textContent.includes("仍在运行"), "still-running notice");
	assert.equal(interruptCalls, 1);
	running = false;
	dialog = doc.querySelector("[role=dialog]");
	dialog.querySelector('[data-agent-gate-action="wait"]').click();
	await flight;
	assert.equal(doc.querySelector("[data-agent-session-gate]"), null);
	ok("强打断后仍存活：回到选择框并显示原因，可继续等待，不会假报已结束");
}
{
	const doc = dom();
	const gate = createAgentSessionGate({
		t, document: doc, pollMs: 10,
		invoke: async (method) => {
			if (method === "interruptAgentSessions") throw new Error("不应打断");
			return { state: "active", sessions: [{ id: "s-nocancel" }], canInterrupt: false, reason: null };
		}
	});
	const observed = gate.request().then(() => null, (error) => error);
	const dialog = await opens(doc);
	assert.equal(dialog.querySelector('[data-agent-gate-action="force"]').disabled, true, "不能安全取消时禁用强打断");
	dialog.querySelector('[data-agent-gate-action="cancel"]').click();
	assert.ok((await observed) instanceof AgentSessionGateCancelled);
	// 再测未知状态在等待中被发现：回退到 unknown 界面而不是放行。
	let phase = "active";
	let polls = 0;
	const secondDoc = dom();
	const gate2 = createAgentSessionGate({
		t, document: secondDoc, pollMs: 10,
		invoke: async (method) => {
			if (method === "interruptAgentSessions") throw new Error("不应打断");
			polls++;
			if (polls === 1) return { state: "active", sessions: [{ id: "s-2" }], canInterrupt: true, reason: null };
			return { state: phase, sessions: [], canInterrupt: false, reason: phase === "unknown" ? "registry vanished" : null };
		}
	});
	const flight2 = gate2.request();
	let dialog2 = await opens(secondDoc);
	phase = "unknown";
	dialog2.querySelector('[data-agent-gate-action="wait"]').click();
	await waitFor(() => secondDoc.querySelector("[data-agent-gate-phase]")?.dataset.agentGatePhase === "unknown", "unknown after wait");
	phase = "idle";
	secondDoc.querySelector('[data-agent-gate-action="retry"]').click();
	await flight2;
	assert.equal(secondDoc.querySelector("[data-agent-session-gate]"), null);
	ok("等待中注册表变未知：停止等待不放行；无安全取消能力时禁用强打断");
}

console.log(`RESULT: PASS - agent session gate (${passed} groups)`);
