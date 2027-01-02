#!/usr/bin/env node
/**
 * test-perf.mjs — 1.1.4 性能收口的可证伪断言（离线、无网络、无引擎）。
 *
 * 覆盖：
 *   A1（自更新状态进程内读取）
 *     ① `readSelfUpdateStatus()` 与 `bin/drydock-update.mjs --status --json` **逐字段一致**
 *        （pending / applied / stale(目标≤已装) / desktop 形态四组；state/prompt/canApply/channel）；
 *     ② host 的 `selfUpdateStatus()` 不再走 `runSelfUpdateCli`（把 CLI 方法打桩计数必须为 0），
 *        且耗时远低于「spawn 一个 node」的量级（本机 CLI 实测 ~130–180ms，进程内 ~0.2ms）。
 *   A3（首启预热）
 *     ③ `preheatDelayMs=20` 时 120ms 内 `snapshot()` 恰好被调用 1 次（把冷路径挪到启动窗口）；
 *     ④ `preheat:false` 时调用 0 次（可关，测试/嵌入场景不被后台任务打扰）。
 *
 * 为什么断言「调用次数」而不是墙钟：墙钟在 CI 会抖；次数是可证伪的行为契约。
 *
 * 用法：node test/test-perf.mjs
 * 退出码：0 = 全绿；1 = 有断言失败。
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { readSelfUpdateStatus, writeState } from "../lib/self-update.mjs";
import { PluginManagerPro } from "../lib/index.js";

const TMP = mkdtempSync(join(tmpdir(), "drydock-perf-"));
const HOME = join(TMP, ".dsh");
const PROFILE_DIR = join(HOME, "profiles", "t");
mkdirSync(join(PROFILE_DIR, "node_modules", "dsh-drydock"), { recursive: true });
writeFileSync(join(PROFILE_DIR, "package.json"), JSON.stringify({ name: "dsh-profile-t", private: true, dependencies: { "dsh-drydock": "file:x" } }, null, 2));
const setInstalledVersion = (version) =>
	writeFileSync(join(PROFILE_DIR, "node_modules", "dsh-drydock", "package.json"), JSON.stringify({ name: "dsh-drydock", version }, null, 2));

const stateOf = (over = {}) => ({
	phase: "pending",
	name: "dsh-drydock",
	form: "web",
	channel: "latest",
	currentVersion: "1.1.3",
	targetVersion: "1.1.4",
	stagedFile: join(HOME, ".drydock", "self-update", "dsh-drydock-1.1.4.tgz"),
	integrity: "sha512-abcdef",
	registry: "https://registry.npmjs.org",
	source: "registry",
	fetchedAt: new Date().toISOString(),
	dshHome: HOME,
	profileDir: PROFILE_DIR,
	...over
});

const results = [];
async function check(name, fn) {
	try {
		const detail = await fn();
		results.push({ name, ok: true, detail: detail ?? "" });
		console.log(`[OK]   ${name}${detail ? ` — ${detail}` : ""}`);
	} catch (error) {
		results.push({ name, ok: false, detail: error instanceof Error ? error.message : String(error) });
		console.error(`[FAIL] ${name} — ${error instanceof Error ? error.message : String(error)}`);
	}
}
function eq(actual, expected, label) {
	if (JSON.stringify(actual) !== JSON.stringify(expected)) {
		throw new Error(`${label}：进程内 ${JSON.stringify(actual)} ≠ CLI ${JSON.stringify(expected)}`);
	}
}

/** 跑一次 CLI `--status --json`（唯一保留的子进程用法，用来做「同源对拍」）。 */
function cliStatus() {
	// 显式指定 --form web：本用例的对拍基准是下方 readSelfUpdateStatus({ form: "web" })。
	// 不传时 CLI 会探测运行环境；在真实桌面机上（DSH_PROFILE=desktop）会把 canApply 判成 false，
	// 使这个纯状态对拍用例因运行环境不同而假红。形态差异由 A1 ④ 单独覆盖。
	const stdout = execFileSync(process.execPath, ["bin/drydock-update.mjs", "--status", "--json", "--home", HOME, "--profile", "t", "--form", "web"], {
		env: { ...process.env, DSH_HOME: HOME },
		encoding: "utf8",
		cwd: join(import.meta.dirname, "..")
	});
	return JSON.parse(stdout);
}

// ── A1 ①：四组状态逐字段对拍 ───────────────────────────────
await check("A1 ① 进程内状态与 CLI --status --json 逐字段一致（pending/applied/stale/desktop）", () => {
	const cases = [
		["pending（1.1.3 → 1.1.4）", "1.1.3", "1.1.3", {}],
		["applied（已装 1.1.4）", "1.1.4", "1.1.4", { phase: "applied" }],
		["stale（target ≤ 已装）", "1.1.4", "1.1.4", {}],
		["desktop 形态（只提示不自动装）", "1.1.3", "1.1.3", { form: "desktop" }]
	];
	for (const [label, installed, currentVersion, over] of cases) {
		rmSync(join(HOME, ".drydock"), { recursive: true, force: true });
		setInstalledVersion(installed);
		writeState(stateOf(over), { dshHome: HOME });
		const cli = cliStatus();
		const mem = readSelfUpdateStatus({ dshHome: HOME, currentVersion, form: "web" });
		eq(mem.state, cli.state, `${label} state`);
		eq(mem.prompt, cli.prompt, `${label} prompt`);
		eq(mem.canApply, cli.canApply, `${label} canApply`);
		eq(mem.channel, cli.channel, `${label} channel`);
	}
	return "4 组 × 4 字段一致";
});

// ── A1 ②：host 侧不走 spawn，且耗时不是一个子进程的量级 ─────
await check("A1 ② host selfUpdateStatus() 不再调用 CLI、耗时 < 50ms", async () => {
	rmSync(join(HOME, ".drydock"), { recursive: true, force: true });
	setInstalledVersion("1.1.3");
	writeState(stateOf({}), { dshHome: HOME });
	const previousHome = process.env.DSH_HOME;
	process.env.DSH_HOME = HOME;
	try {
		const entries = [];
		const ctx = {
			loader: { ctx: { baseUrl: pathToFileURL(join(PROFILE_DIR, "package.json")).href }, entries: () => entries, resolve: () => undefined },
			on: () => {},
			inject: (s, okCb, failCb) => { if (typeof failCb === "function") failCb(); },
			logger: { info: () => {}, warn: () => {}, error: () => {} },
			reflect: { provide: () => {} }
		};
		const svc = new PluginManagerPro(ctx, { protectedEntries: [], settleTimeoutMs: 50, preheat: false });
		// 1.3.2：host 的 currentVersion 已固定取当前加载模块的 manifest（真实为仓库 1.3.2）。
		// 这里只验证「状态计算不 spawn CLI」的性能契约，用实例级覆盖模拟该模块的已装版本。
		svc.selfInstalledVersion = () => "1.1.3";
		let cliCalls = 0;
		svc.runSelfUpdateCli = async () => {
			cliCalls += 1;
			throw new Error("selfUpdateStatus 不允许再走 CLI");
		};
		const started = performance.now();
		const status = svc.selfUpdateStatus();
		if (typeof status?.then !== "function") throw new Error("selfUpdateStatus 应返回 Promise（RPC 契约）");
		// 注意：必须在 try 内 await ——`finally` 在 return 一个未决 Promise 时会先恢复 env，
		// 导致 host 侧在动态 import 之后解析 DSH_HOME 时读到旧值（本测试自己踩过这个坑）。
		const value = await status;
		const ms = performance.now() - started;
		if (cliCalls !== 0) throw new Error(`仍调用了 runSelfUpdateCli ${cliCalls} 次`);
		if (value?.ok !== true) throw new Error(`ok=${JSON.stringify(value?.ok)}；message=${value?.message}`);
		if (value?.currentVersion !== "1.1.3") throw new Error(`currentVersion=${JSON.stringify(value?.currentVersion)}`);
		if (value?.pending?.targetVersion !== "1.1.4") throw new Error(`pending=${JSON.stringify(value?.pending)}`);
		if (!(value?.prompt ?? "").includes("1.1.3 → 1.1.4")) throw new Error("prompt 缺少版本变化");
		if (!(ms < 50)) throw new Error(`耗时 ${ms.toFixed(1)}ms ≥ 50ms（疑似还在起子进程）`);
		return `${ms.toFixed(1)}ms（异步路径；CLI 基线 ~130–180ms）`;
	} finally {
		if (previousHome === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = previousHome;
	}
});

// ── A1 ④：canApply 按「当前机器形态」裁决（桌面形态不给「现在升级」）──
await check("A1 ④ host 按首启画像的形态裁决 canApply（desktop 形态 → false，web → true）", async () => {
	rmSync(join(HOME, ".drydock"), { recursive: true, force: true });
	setInstalledVersion("1.1.3");
	writeState(stateOf({}), { dshHome: HOME });
	const hostProfile = join(HOME, ".drydock", "host-profile.json");
	writeFileSync(hostProfile, JSON.stringify({ schema: 1, form: "desktop", profiledAt: new Date().toISOString() }));
	const previousHome = process.env.DSH_HOME;
	process.env.DSH_HOME = HOME;
	try {
		const ctx = {
			loader: { ctx: { baseUrl: pathToFileURL(join(PROFILE_DIR, "package.json")).href }, entries: () => [], resolve: () => undefined },
			on: () => {},
			inject: (s, okCb, failCb) => { if (typeof failCb === "function") failCb(); },
			logger: { info: () => {}, warn: () => {}, error: () => {} },
			reflect: { provide: () => {} }
		};
		const svc = new PluginManagerPro(ctx, { protectedEntries: [], settleTimeoutMs: 50, preheat: false });
		svc.selfInstalledVersion = () => "1.1.3";
		const desktop = await svc.selfUpdateStatus();
		if (desktop?.pending?.targetVersion !== "1.1.4") throw new Error(`desktop：pending=${JSON.stringify(desktop?.pending)}`);
		if (desktop?.canApply !== false) throw new Error(`desktop：canApply=${desktop?.canApply}（桌面形态不得给「现在升级」）`);
		if (!(desktop?.prompt ?? "").includes("1.1.3 → 1.1.4")) throw new Error("desktop：prompt 仍应按状态里的 web 形态渲染版本变化");
		writeFileSync(hostProfile, JSON.stringify({ schema: 1, form: "web", profiledAt: new Date().toISOString() }));
		const web = await svc.selfUpdateStatus();
		if (web?.canApply !== true) throw new Error(`web：canApply=${web?.canApply}`);
		return "desktop → canApply=false；web → canApply=true";
	} finally {
		if (previousHome === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = previousHome;
	}
});

// ── A1 ③：进程内读取的纯性能（200 次中位数） ────────────────
await check("A1 ③ readSelfUpdateStatus() 200 次中位 < 10ms（进程内）", () => {
	rmSync(join(HOME, ".drydock"), { recursive: true, force: true });
	writeState(stateOf({}), { dshHome: HOME });
	const samples = [];
	for (let i = 0; i < 200; i++) {
		const t0 = performance.now();
		readSelfUpdateStatus({ dshHome: HOME, currentVersion: "1.1.3", form: null });
		samples.push(performance.now() - t0);
	}
	samples.sort((a, b) => a - b);
	const median = samples[Math.floor(samples.length / 2)];
	if (!(median < 10)) throw new Error(`中位 ${median.toFixed(2)}ms ≥ 10ms`);
	return `中位 ${median.toFixed(3)}ms / P95 ${samples[Math.floor(samples.length * 0.95)].toFixed(3)}ms`;
});

// ── A3：首启预热 ───────────────────────────────────────────
await check("A3 ① preheatDelayMs=20 → 120ms 内 snapshot() 恰好预热 1 次", async () => {
	const previousHome = process.env.DSH_HOME;
	process.env.DSH_HOME = HOME;
	try {
		const entries = [];
		const ctx = {
			loader: { ctx: { baseUrl: pathToFileURL(join(PROFILE_DIR, "package.json")).href }, entries: () => entries, resolve: () => undefined },
			on: () => {},
			inject: (s, okCb, failCb) => { if (typeof failCb === "function") failCb(); },
			logger: { info: () => {}, warn: () => {}, error: () => {} },
			reflect: { provide: () => {} }
		};
		const svc = new PluginManagerPro(ctx, { protectedEntries: [], settleTimeoutMs: 50, preheat: true, preheatDelayMs: 20 });
		let calls = 0;
		const original = svc.snapshot.bind(svc);
		svc.snapshot = () => {
			calls += 1;
			return original();
		};
		await new Promise((resolvePromise) => setTimeout(resolvePromise, 120));
		if (calls !== 1) throw new Error(`预热调用次数 ${calls}（期望 1）`);
		return "1 次";
	} finally {
		if (previousHome === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = previousHome;
	}
});

await check("A3 ② preheat:false → 120ms 内 snapshot() 调用 0 次", async () => {
	const previousHome = process.env.DSH_HOME;
	process.env.DSH_HOME = HOME;
	try {
		const entries = [];
		const ctx = {
			loader: { ctx: { baseUrl: pathToFileURL(join(PROFILE_DIR, "package.json")).href }, entries: () => entries, resolve: () => undefined },
			on: () => {},
			inject: (s, okCb, failCb) => { if (typeof failCb === "function") failCb(); },
			logger: { info: () => {}, warn: () => {}, error: () => {} },
			reflect: { provide: () => {} }
		};
		const svc = new PluginManagerPro(ctx, { protectedEntries: [], settleTimeoutMs: 50, preheat: false });
		let calls = 0;
		const original = svc.snapshot.bind(svc);
		svc.snapshot = () => {
			calls += 1;
			return original();
		};
		await new Promise((resolvePromise) => setTimeout(resolvePromise, 120));
		if (calls !== 0) throw new Error(`preheat:false 仍被调用 ${calls} 次`);
		return "0 次";
	} finally {
		if (previousHome === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = previousHome;
	}
});

rmSync(TMP, { recursive: true, force: true });

const failed = results.filter((r) => !r.ok);
if (failed.length > 0) {
	console.error(`\n${failed.length} 项失败：${failed.map((f) => f.name).join("；")}`);
	process.exit(1);
}
console.log(`\nALL PERF TESTS PASSED (${results.length} checks)`);
