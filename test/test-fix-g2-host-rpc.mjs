#!/usr/bin/env node
import {profile as ddProfile, inProfile} from "./dd13-fixture.mjs";
/**
 * test-fix-g2-host-rpc.mjs — 1.2.5 G2 安全修复回归（B-06 宿主准入兜底 / B-07 市场预演异常收敛）。
 *
 * 钉住的契约：
 *   B-06（hostAdmissionRejection）：没有 ctx.connection.requestRejection 时不再无条件放行——
 *       仅 socket.remoteAddress 为回环地址（127.0.0.1 / ::1 / ::ffff:127.0.0.1）或请求桩无 socket 时放行；
 *       非回环来源一律 403，/rescue 与 /plugins-launcher 同样拒绝；有 connection 时行为不变（401/403 透传）。
 *   B-07（marketRehearse / pruneMarketRehearsals）：
 *       prepareMarketTarget 抛错 → 状态收敛为 fail（reason 带异常），不留 running、不占 shadowFlight；
 *       runShadowBootTest 同步抛错 → 释放 shadowFlight、回收 prepared、状态 fail；
 *       prune 回收超时仍在 running 的预演（code=rehearsal-timeout）并释放 shadowFlight。
 *   B-08（记录，不改 schema）：破坏性 RPC（uninstallPackages/restartHarness/undoOperation…）仍是原签名，
 *       本测试只钉住「本次未强加必填 confirm」这一事实，残余风险见交接说明。
 *
 * 用法：node test/test-fix-g2-host-rpc.mjs
 * 退出码：0 = 全绿；1 = 有 FAIL。
 */
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PluginManagerPro } from "../lib/index.js";
import { TYPERT_REMOTE } from "../lib/remote.js";

const failures = [];
let checks = 0;
const ok = (cond, label, detail = "") => {
	checks += 1;
	if (cond) {
		console.log(`[OK  ] ${label}${detail ? ` — ${detail}` : ""}`);
		return;
	}
	failures.push(`${label}${detail ? ` — ${detail}` : ""}`);
	console.error(`[FAIL] ${label}${detail ? ` — ${detail}` : ""}`);
};
const eq = (actual, expected, label) => ok(JSON.stringify(actual) === JSON.stringify(expected), label, `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);

const profileDir = ddProfile("dsh-g2-host-rpc-");
writeFileSync(join(profileDir, "package.json"), JSON.stringify({ name: "g2-host-rpc-profile", private: true, dependencies: {} }, null, 2), "utf8");

function makeCtx(getConnection) {
	return {
		loader: {
			ctx: { baseUrl: pathToFileURL(profileDir + "/").href },
			entries: () => [],
			resolve: () => undefined
		},
		on: () => {},
		inject: (_servs, _okCb, failCb) => { if (typeof failCb === "function") failCb(); },
		logger: { info: () => {} },
		reflect: { provide: () => {} },
		get: (name) => (name === "connection" ? getConnection?.() : undefined)
	};
}
function makeRes() {
	return {
		status: 0,
		headers: null,
		body: "",
		writeHead(status, headers) { this.status = status; this.headers = headers ?? null; return this; },
		end(body) { this.body = body === undefined ? "" : String(body); return this; }
	};
}

// ================================================================ B-06
console.log("== B-06：无 connection 时的回环兜底 ==");
{
	const svc = new PluginManagerPro(makeCtx(() => undefined));
	ok(svc.hostAdmissionRejection({ method: "GET", headers: { host: "127.0.0.1:33080" } }) === null, "请求桩无 socket.remoteAddress → 保留旧行为放行（测试/进程内调用）");
	for (const addr of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
		const req = { method: "GET", headers: { host: "127.0.0.1:33080" }, socket: { remoteAddress: addr } };
		ok(svc.hostAdmissionRejection(req) === null, `回环来源 ${addr} 放行`);
	}
	for (const addr of ["192.168.1.9", "10.0.0.5", "203.0.113.7", "::ffff:192.168.1.9", "2001:db8::1", ""]) {
		const req = { method: "GET", headers: { host: "127.0.0.1:33080" }, socket: { remoteAddress: addr } };
		ok(svc.hostAdmissionRejection(req) === 403, `非回环来源 ${JSON.stringify(addr)} → 403`);
	}
	// 路由层：/rescue 与 /plugins-launcher 同样拒绝非回环来源
	for (const [label, call] of [
		["/rescue", (req, res) => svc.serveRescue(req, res)],
		["/plugins-launcher", (req, res) => svc.serveLauncherInfo(req, res)]
	]) {
		const req = { method: "GET", headers: { host: "127.0.0.1:33080" }, socket: { remoteAddress: "192.168.1.9" } };
		const res = makeRes();
		call(req, res);
		ok(res.status === 403 && /Forbidden|已拒绝/.test(res.body), `无 connection + 非回环 → ${label} 403`, `status=${res.status}`);
		const reqLoop = { method: "GET", headers: { host: "127.0.0.1:33080" }, socket: { remoteAddress: "127.0.0.1" } };
		const resLoop = makeRes();
		call(reqLoop, resLoop);
		ok(resLoop.status === 200, `无 connection + 回环 → ${label} 200`, `status=${resLoop.status}`);
	}
	// 有 connection 时行为不变：直接透传，不做回环判定
	let seen = null;
	const svc2 = new PluginManagerPro(makeCtx(() => ({ requestRejection(payload) { seen = payload; return 401; } })));
	const req = { method: "GET", headers: { host: "127.0.0.1:33080" }, socket: { remoteAddress: "192.168.1.9" } };
	eq(svc2.hostAdmissionRejection(req), 401, "有 connection：非回环来源也走宿主判定（返回 401，不被本地兜底改写）");
	ok(seen?.headers === req.headers, "有 connection：headers 原样透传");
	const svc3 = new PluginManagerPro(makeCtx(() => ({ requestRejection() { throw new Error("boom"); } })));
	eq(svc3.hostAdmissionRejection(req), 403, "有 connection 且判定抛错：fail-closed 403");
}

// ================================================================ B-07
console.log("== B-07：市场预演异常收敛 ==");
{
	const svc = new PluginManagerPro(inProfile(makeCtx(() => undefined)), { protectedEntries: [], settleTimeoutMs: 100, preheat: false });
	svc.cleanupPreparedMarketTarget = async () => {};
	svc.runShadowBootTest = async (state) => {
		state.state = "pass";
		state.ok = true;
	};

	// 1) prepareMarketTarget 异步抛错 → fail，不留 running，不占 shadowFlight
	svc.prepareMarketTarget = async () => { throw new Error("preflight boom"); };
	const r1 = await svc.marketRehearse({ name: "boom-pkg", npm: "boom-pkg", url: "" });
	ok(r1.state === "fail" && r1.ok === false, "prepare 抛错 → 返回 fail", `state=${r1.state} code=${r1.code}`);
	eq(r1.code, "rehearsal-failed", "prepare 抛错 → code=rehearsal-failed");
	ok(typeof r1.reason === "string" && r1.reason.includes("preflight boom"), "prepare 抛错 → reason 带异常原文", String(r1.reason));
	const st1 = svc.marketRehearsalStates.get(r1.key);
	ok(st1 !== undefined && st1.state === "fail" && st1.state !== "running", "状态表已收敛为 fail（不残留 running）");
	ok(st1?.expiresAt && Number.isFinite(Date.parse(st1.expiresAt)), "fail 状态带 expiresAt 供后续 prune");
	ok(svc.shadowFlightTaken() === false, "prepare 抛错不占 shadowFlight");
	// 状态收敛后能立刻再开一场（没有 running 挡住）
	svc.prepareMarketTarget = async (target) => ({
		ok: true,
		prepared: {
			packageName: target.name,
			realName: target.name,
			method: "npm",
			version: "1.0.0",
			url: `https://registry.npmjs.org/${target.npm}`,
			sourceUrl: `https://registry.npmjs.org/${target.npm}`,
			installSpec: `${target.npm}@1.0.0`,
			displaySpec: `${target.npm}@1.0.0`,
			artifactPath: null,
			stagedFiles: [],
			target
		}
	});
	const r2 = await svc.marketRehearse({ name: "next-pkg", npm: "next-pkg", url: "" });
	ok(r2.state === "pass" && r2.ok === true, "异常收敛后下一场预演可正常 pass（不永久 rehearsal-busy）", `state=${r2.state} code=${r2.code}`);
	// runShadowBootTest 是异步的：等 then/finally 的微任务链跑完再断言单飞槽释放
	await new Promise((resolve) => setImmediate(resolve));
	ok(svc.shadowFlightTaken() === false, "正常路径 finally 释放 shadowFlight");

	// 2) runShadowBootTest 同步抛错 → fail + 释放 shadowFlight + 回收 prepared
	const svcSync = new PluginManagerPro(inProfile(makeCtx(() => undefined)), { protectedEntries: [], settleTimeoutMs: 100, preheat: false });
	let cleanedSync = 0;
	svcSync.cleanupPreparedMarketTarget = async () => { cleanedSync += 1; };
	const fakePrepared = { packageName: "sync-pkg", realName: "sync-pkg", method: "npm", version: "1.2.3", url: "https://registry.npmjs.org/sync-pkg", sourceUrl: "https://registry.npmjs.org/sync-pkg", installSpec: "sync-pkg@1.2.3", displaySpec: "sync-pkg@1.2.3", artifactPath: null, stagedFiles: [], target: { name: "sync-pkg", npm: "sync-pkg", url: "" } };
	svcSync.prepareMarketTarget = async () => ({ ok: true, prepared: fakePrepared });
	svcSync.runShadowBootTest = () => { throw new Error("runner sync boom"); };
	const r3 = await svcSync.marketRehearse({ name: "sync-pkg", npm: "sync-pkg", url: "" });
	ok(r3.state === "fail" && r3.code === "rehearsal-failed" && String(r3.reason).includes("runner sync boom"), "runner 同步抛错 → fail 并带异常原文", `state=${r3.state} code=${r3.code}`);
	ok(svcSync.shadowFlightTaken() === false, "runner 同步抛错 → 释放 shadowFlight");
	ok(cleanedSync >= 1, "runner 同步抛错 → 回收 prepared 制品", `cleaned=${cleanedSync}`);

	// 3) prune 回收超时 running（模拟预演崩溃/未收敛）
	const svcPrune = new PluginManagerPro(inProfile(makeCtx(() => undefined)), { protectedEntries: [], settleTimeoutMs: 100, preheat: false });
	svcPrune.marketRehearsalTimeoutMs = 1000;
	let cleanedPrune = 0;
	svcPrune.cleanupPreparedMarketTarget = async () => { cleanedPrune += 1; };
	const oldStarted = new Date(Date.now() - 120000).toISOString();
	svcPrune.marketRehearsalStates.set("mkt-stale", {
		key: "mkt-stale",
		state: "running",
		ok: null,
		phase: "boot",
		startedAt: oldStarted,
		expiresAt: null,
		prepared: { packageName: "stale-pkg", installSpec: "stale-pkg@1.0.0" }
	});
	ok(svcPrune.claimShadowFlight("marketRehearse", "mkt-stale", "stale-pkg@1.0.0") === true, "预置：超时预演持有 shadowFlight");
	svcPrune.pruneMarketRehearsals();
	const stale = svcPrune.marketRehearsalStates.get("mkt-stale");
	ok(stale !== undefined && stale.state === "fail" && stale.code === "rehearsal-timeout", "prune 回收超时 running → fail/rehearsal-timeout", `state=${stale?.state} code=${stale?.code}`);
	ok(stale?.prepared === null && cleanedPrune >= 1, "prune 回收时清理 prepared", `prepared=${JSON.stringify(stale?.prepared)} cleaned=${cleanedPrune}`);
	ok(svcPrune.shadowFlightTaken() === false, "prune 回收时释放 shadowFlight");
	// 未超时的 running 不回收
	svcPrune.marketRehearsalStates.set("mkt-fresh", {
		key: "mkt-fresh",
		state: "running",
		ok: null,
		phase: "boot",
		startedAt: new Date().toISOString(),
		expiresAt: null,
		prepared: null
	});
	svcPrune.pruneMarketRehearsals();
	eq(svcPrune.marketRehearsalStates.get("mkt-fresh")?.state, "running", "未超时的 running 不被 prune 误回收");
}

// ================================================================ B-08（记录）
console.log("== B-08：破坏性 RPC 签名（本次未强加 confirm，残余风险记录） ==");
{
	const byMethod = new Map(TYPERT_REMOTE.descriptors.map((d) => [d.method, d]));
	for (const method of ["uninstallPackages", "restartHarness", "undoOperation", "scenarioApply", "selfUpdateDecide", "marketCommitInstall", "officialSetBundleEnabled", "modShadowTest"]) {
		const d = byMethod.get(method);
		ok(d !== undefined, `破坏性/变更类 RPC 仍注册：${method}`);
		ok(d !== undefined && d.parameters.every((p) => p.name !== "confirm"), `${method} 未新增必填 confirm 参数（保持既有 UI/测试兼容）`);
	}
	ok(byMethod.get("uninstallPackages")?.parameters.map((p) => p.name).join(",") === "packageNames,options", "uninstallPackages(packageNames, options) 签名不变");
	ok(byMethod.get("setSources")?.parameters.map((p) => p.name).join(",") === "sources,options", "setSources(sources, options) 仍走既有 options.confirm 二次确认");
}

rmSync(profileDir, { recursive: true, force: true });

console.log(`\n${failures.length === 0 ? "PASS" : "FAIL"} ${checks - failures.length} / ${checks}`);
if (failures.length > 0) {
	console.error("失败项：\n - " + failures.join("\n - "));
	process.exit(1);
}
process.exit(0);
