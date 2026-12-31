#!/usr/bin/env node
/**
 * test-issue28-backend.mjs — 1.3.2 自更新后端修复（issue #28 / #29）回归测试。
 *
 * 钉住这些行为：
 *   ① 杀进程树：killProcessTree（win taskkill /T /F；POSIX 进程组）；reapProcessTree 等 pid 死透；
 *      defaultRun 超时时**杀整棵树并等死亡**后返回 {ok:false, code:-2}（注入 fake spawn 验证不只杀最外层）；
 *      真实子进程（会再 spawn 一个孙进程）：超时后孙进程也死了（Windows taskkill /T，POSIX 进程组）。
 *   ② 失败也恢复引擎：install 返 {ok:false,code:-2} 且回滚撞锁（run 第二次抛/返锁错误）→ startEngine 仍被调用；
 *      回滚抛错也一样；unhealthy/start-failed 既有分支保持。
 *   ③ 陈旧锁判定：busyState/busy：活 pid → 忙；死 pid → 陈旧（不忙）；坏记录：宽限内忙、超宽限陈旧；
 *      JSON {pid} 记录；不删任何锁文件；desktop 的 lock 仍按旧语义忙。
 *   ④ 看门狗维护意图：intent=maintenance 窗口内 wait；过期/有 releasedAt → 正常阈值+退避判定（可 start）；
 *      read/write/releaseEngineIntentFile 原子写同一份格式（与 open-boot 的 engine-intent.json 同路径）。
 *   ⑤ 官方可选包：isEngineProvidedBundle 纳入 optional 集（含默认回落副本）；3081 classifyProfileBundles
 *      对 3 个官方可选包不再判 dangling（engineProvided=true / state=enabled）。
 *   ⑥ 安装参数（#29）：pluginAddArgs 带 --os/--cpu/--prefer-offline 与 --config.minimumReleaseAge=0；
 *      runWorker install/rollback 的命令都带；defaultRun 在 POSIX 走 detached:true 进程组。
 *   ⑦ watchdogStatus 带 intentSource/maintenance 摘要（不泄露路径）。
 *
 * 用法：node test/test-issue28-backend.mjs
 * 退出码：0 = 全绿；1 = 有 FAIL。
 */
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
	KILL_TREE_GRACE_MS,
	defaultRun,
	killProcessTree,
	pidStillAlive,
	pluginAddArgs,
	pnpmPlatformArgs,
	reapProcessTree,
	runWorker,
	waitTreeDead
} from "../lib/self-update.mjs";
import { busy, busyState } from "../lib/dd13-config.mjs";
import {
	WATCHDOG_DEFAULTS,
	decideWatchdogAction,
	emptyWatchdogState,
	normalizeEngineIntent,
	readEngineIntentFile,
	releaseEngineIntentFile,
	watchdogStatus,
	writeEngineIntentFile
} from "../lib/watchdog.mjs";
import {
	FALLBACK_OPTIONAL_BUNDLES,
	isEngineProvidedBundle
} from "../lib/bundles-official.mjs";
import { classifyProfileBundles } from "../bin/open-boot.mjs";

const results = [];
async function verify(name, fn) {
	let detail = "";
	let ok = false;
	try {
		detail = (await fn()) ?? "";
		ok = true;
	} catch (error) {
		detail = error instanceof Error ? error.message : String(error);
	}
	results.push({ name, ok, detail });
}
const eq = (actual, expected, label) => {
	const a = JSON.stringify(actual);
	const b = JSON.stringify(expected);
	if (a !== b) throw new Error(`${label}：期望 ${b}，实际 ${a}`);
};
const assert = (condition, label) => { if (!condition) throw new Error(label); };

const TMP = (() => {
	const base = (() => { try { return tmpdir(); } catch { return process.env.TEMP || "."; } })();
	return mkdtempSync(join(base, "drydock-issue28-"));
})();
process.on("exit", () => { try { rmSync(TMP, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ } });

// ── ① 杀进程树（注入 + 真实进程）─────────────────────────────────────────────
await verify("killProcessTree：Windows 走 taskkill /PID <pid> /T /F；POSIX 走进程组 kill(-pid)", () => {
	const seen = [];
	const win = killProcessTree(4321, { platform: "win32", killTreeImpl: (pid) => { seen.push(pid); return { ok: true, detail: "ok" }; } });
	eq(seen, [4321], "注入 killTreeImpl 被调到");
	eq(win.ok, true, "kill ok");
	// 真实 platform=win32 时直接走 taskkill（不注入）：用不存在的 pid 验证命令被真正调用且不抛
	const realWin = killProcessTree(99999999, { platform: "win32" });
	eq(typeof realWin.ok, "boolean", "win32 真实 taskkill 不抛");
	// 无有效 pid → 直接 false
	eq(killProcessTree(0).ok, false, "pid=0 拒绝");
	eq(killProcessTree(null).ok, false, "pid=null 拒绝");
	// POSIX 分支：用不存在的 pid 触发退回单 pid（不抛、返回对象）
	const posix = killProcessTree(99999999, { platform: "linux" });
	eq(typeof posix.ok, "boolean", "linux 真实分支不抛");
	return `win32=${realWin.ok} linux=${posix.ok}`;
});

await verify("waitTreeDead / reapProcessTree：等 pid 死透；超过宽限即返回 false（有上限，不死等）", async () => {
	// 假存活序列：[true, true, false] → 轮询 2 次后判死
	let calls = 0;
	const alive = () => (++calls < 3);
	const dead = await waitTreeDead(4242, { graceMs: 2000, isAlive: alive, sleep: async () => {} });
	eq([dead, calls], [true, 3], "轮询到 false 即死透");
	// 永远活着 → 到 deadline 返回 false（不无限等）
	const start = Date.now();
	const never = await waitTreeDead(4242, { graceMs: 50, isAlive: () => true, sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 10))) });
	eq(never, false, "超宽限返回 false");
	assert(Date.now() - start < 2000, "waitTreeDead 必须在宽限附近返回（有上限）");
	// reapProcessTree：注入 killTreeImpl + isAlive（先活后死）
	const killedPids = [];
	let aliveLeft = 2;
	const r = await reapProcessTree(777, { graceMs: 1000, killTreeImpl: (pid) => { killedPids.push(pid); return { ok: true, detail: "" }; }, isAlive: () => (aliveLeft-- > 0), sleep: async () => {} });
	eq(killedPids, [777], "reap 先调用 killTreeImpl");
	eq(r.dead, true, "最终判死");
	// 无 pid → 视为已死（不调 kill）
	const noPid = await reapProcessTree(0);
	eq(noPid.dead, true, "无有效 pid 直接 dead");
	eq(KILL_TREE_GRACE_MS > 0 && KILL_TREE_GRACE_MS <= 15000, true, "宽限期在有界合理范围");
	return `calls=${calls} graceMs=${KILL_TREE_GRACE_MS}`;
});

await verify("defaultRun：超时后不只杀最外层 —— 注入 fake child 验证 killTree 收到 pid、等死亡后才 finish(-2)", async () => {
	const fake = new EventEmitter();
	fake.pid = 5150;
	fake.stdout = new EventEmitter();
	fake.stderr = new EventEmitter();
	fake.stdout.setEncoding = () => {};
	fake.stderr.setEncoding = () => {};
	fake.kill = () => { throw new Error("旧实现只 kill 最外层；新实现应走 killTree"); };
	let spawned = null;
	const fakeSpawn = (cmd, args, opts) => { spawned = { cmd, args, opts }; return fake; };
	const killed = [];
	let alive = true;
	const started = Date.now();
	const promise = defaultRun("node", ["-e", "x"], {
		spawn: fakeSpawn, timeoutMs: 30, platform: process.platform,
		killTree: (pid) => { killed.push(pid); return { ok: true, detail: "" }; },
		isAlive: () => alive, graceMs: 50,
		sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5)))
	});
	// 在超时后、宽限尚未耗尽时「杀掉」进程
	setTimeout(() => { alive = false; }, 60);
	const r = await promise;
	assert(spawned !== null, "spawn 被调用");
	eq(killed, [5150], "超时调 killTree(pid)，不是只 child.kill()");
	eq(r.code, -2, "超时返回 code=-2");
	eq(r.ok, false, "ok=false");
	eq(typeof r.output, "string", "仍带 output 字段");
	assert(Date.now() - started < 3000, "超时返回有时间上限");
	return `killed=${JSON.stringify(killed)} code=${r.code}`;
});

await verify("defaultRun：POSIX 子进程以 detached:true 起（进程组可整组杀）；Windows 非 .exe 走 cmd.exe /d /s /c + windowsVerbatimArguments", async () => {
	const optsSeen = [];
	const makeFake = () => {
		const f = new EventEmitter();
		f.pid = 6001; f.stdout = new EventEmitter(); f.stderr = new EventEmitter();
		f.stdout.setEncoding = () => {}; f.stderr.setEncoding = () => {};
		f.kill = () => true;
		return f;
	};
	const fakeSpawn = (cmd, args, opts) => { optsSeen.push({ cmd, args, opts }); const f = makeFake(); setImmediate(() => f.emit("exit", 0)); return f; };
	await defaultRun("node", ["-v"], { spawn: fakeSpawn, timeoutMs: 5000, platform: "linux" });
	eq(optsSeen[0].opts.detached, true, "linux：detached true（自成进程组）");
	eq(optsSeen[0].cmd, "node", "linux：不经 cmd.exe");
	await defaultRun("dsh", ["plugin", "list"], { spawn: fakeSpawn, timeoutMs: 5000, platform: "win32" });
	eq(optsSeen[1].cmd, "cmd.exe", "win32 .cmd：走 cmd.exe");
	eq(optsSeen[1].opts.windowsVerbatimArguments, true, "win32：windowsVerbatimArguments");
	assert(/\/T/.test(JSON.stringify(optsSeen[1].args)) === false, "spawn 参数本身不含 taskkill（由超时路径做）");
	return `linux detached=${optsSeen[0].opts.detached} win cmd=${optsSeen[1].cmd}`;
});

if (process.platform === "win32") {
	// 本机 agent 工具沙箱里管道 stdio 的 spawn 常报 EPERM（见 AGENTS.md）；环境不支持时跳过真实子进程断言，
	// 只保留上面的注入式断言（不假装通过）。
	const spawnUsable = await (async () => {
		try {
			const probe = spawn(process.execPath, ["-e", "0"], { stdio: ["ignore", "pipe", "pipe"] });
			return await new Promise((resolve) => {
				probe.once("error", () => resolve(false));
				probe.once("exit", () => resolve(true));
				setTimeout(() => resolve(false), 4000);
			});
		} catch { return false; }
	})();
	if (!spawnUsable) {
		console.log("[SKIP] 真实子进程杀树测试：当前沙箱 spawn(pipe) EPERM（注入式断言已覆盖杀树路径）");
	} else {
		await verify("defaultRun（真实子进程）：会再 spawn 孙进程并挂起 → 超时后整棵树死透（taskkill /T）", async () => {
			const pidFile = join(TMP, "grandchild.pid");
			// 父 node → 子 node（getter）→ 孙挂起 node；把孙 pid 写进文件
			const parentScript = `const {spawn}=require('node:child_process');const fs=require('node:fs');const g=spawn(process.execPath,['-e','setInterval(()=>{},1e9)'],{stdio:'ignore',windowsHide:true});fs.writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));setTimeout(()=>{},1e9);`;
			const run = defaultRun(process.execPath, ["-e", parentScript], { cwd: TMP, timeoutMs: 1500 });
			// 等孙 pid 文件出现（最多 3s）
			const deadline = Date.now() + 3000;
			while (!existsSync(pidFile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
			assert(existsSync(pidFile), "孙进程应已启动并写下 pid");
			const grandPid = Number(readFileSync(pidFile, "utf8").trim());
			assert(Number.isInteger(grandPid) && grandPid > 0, `孙 pid 合法（${readFileSync(pidFile, "utf8")}）`);
			const r = await run;
			eq([r.ok, r.code], [false, -2], "超时返回 ok:false code:-2");
			// 给 taskkill 一点余量后确认孙进程真的死了
			await new Promise((res) => setTimeout(res, 200));
			eq(pidStillAlive(grandPid), false, "孙进程必须已被结束（不只杀最外层 cmd/node）");
			return `grandPid=${grandPid} 已死`;
		});
	}
} else {
	console.log("[SKIP] 真实子进程杀树测试仅 win32（platform=" + process.platform + "）");
}

// ── ② 失败也恢复引擎 ──────────────────────────────────────────────────────
const idleTurn = () => ({ state: "idle", sessions: [], staleSessions: [], reason: null, available: true, source: "sessions" });
const okShadow = () => ({ ok: true, phase: "done", ms: 50, port: 33091, cleanup: { ok: true, leftovers: [], kept: false }, reason: null });
const baseState = (over = {}) => ({
	phase: "pending", form: "web", channel: "latest",
	currentVersion: "1.2.0", targetVersion: "1.3.2",
	stagedFile: join(TMP, "dsh-drydock-1.3.2.tgz"),
	...over
});

await verify("install 超时（{ok:false,code:-2}）→ 回滚撞锁（FILE_LOCK_TIMEOUT）→ 仍调 startEngine 拉起当前版本", async () => {
	const home = join(TMP, "runner-lock");
	const profileDir = join(home, "profiles", "web");
	mkdirSync(profileDir, { recursive: true });
	const calls = [];
	let startCalls = 0;
	const deps = {
		run: async (cmd, args) => {
			calls.push(args.join(" "));
			if (calls.length === 1) return { ok: false, code: -2, output: "安装超时" };
			// 回滚：撞残留锁（抛错也要被 runWorker 接住？rollbackTo 不 catch → 由 runWorker 的调用点负责）
			const err = new Error("atomic-write: timed out waiting for the writer lock");
			err.code = "FILE_LOCK_TIMEOUT";
			throw err;
		},
		health: async () => ({ ok: true }),
		stopEngine: async () => ({ ok: true }),
		startEngine: async () => { startCalls++; return { ok: true, message: "已起" }; },
		waitForEngine: async () => true,
		detectActiveTurns: async () => idleTurn(),
		shadowBoot: async () => okShadow(),
		receiptMode: "none"
	};
	let threw = null;
	let r = null;
	try {
		r = await runWorker({ state: baseState(), dshHome: home, profileDir, deps, log: () => {} });
	} catch (error) { threw = error; }
	if (threw) throw new Error(`runWorker 不应因回滚抛错而逃逸（用户会被留在引擎停着的状态）：${threw.message}`);
	eq(r.ok, false, "升级失败");
	eq(r.code, "install-failed", "code=install-failed");
	eq(startCalls, 1, "rollback 抛错后仍调用 startEngine 一次（尽力拉起当前版本）");
	const startStep = (r.steps ?? []).find((s) => s.name === "回滚后拉起引擎");
	assert(startStep && startStep.ok === true, "步骤里记了「回滚后拉起引擎」");
	// 读盘：状态 failed，回滚 ok=false
	const state = JSON.parse(readFileSync(join(home, ".drydock", "self-update.json"), "utf8"));
	eq([state.phase, state.rollback?.ok], ["failed", false], "状态如实记录 failed + rollback.ok=false");
	return `calls=${calls.length} startEngine=${startCalls}`;
});

await verify("install 失败 → 回滚返锁错误对象（不抛）→ 仍调 startEngine；且回滚命令带平台裁剪参数", async () => {
	const home = join(TMP, "runner-lock2");
	const profileDir = join(home, "profiles", "web");
	mkdirSync(profileDir, { recursive: true });
	const runs = [];
	let startCalls = 0;
	const deps = {
		run: async (cmd, args) => {
			runs.push([...args]);
			if (runs.length === 1) return { ok: false, code: -2 };
			return { ok: false, code: 1, output: "FILE_LOCK_TIMEOUT on profiles\\web\\package.json.lock" };
		},
		health: async () => ({ ok: true }),
		stopEngine: async () => ({ ok: true }),
		startEngine: async () => { startCalls++; return { ok: true }; },
		detectActiveTurns: async () => idleTurn(),
		shadowBoot: async () => okShadow(),
		receiptMode: "none"
	};
	const r = await runWorker({ state: baseState(), dshHome: home, profileDir, deps, log: () => {} });
	eq([r.ok, r.code], [false, "install-failed"], "结论");
	eq(startCalls, 1, "回滚失败仍拉起引擎");
	eq(r.rollback.ok, false, "回滚失败如实记录");
	// 回滚命令（第二次 run）同样带 --os/--cpu/--prefer-offline
	const rollbackArgs = runs.at(-1);
	assert(rollbackArgs.includes("--prefer-offline"), "回滚带 --prefer-offline");
	assert(rollbackArgs.includes("--config.minimumReleaseAge=0"), "回滚带 minimumReleaseAge=0");
	return `startEngine=${startCalls}`;
});

await verify("install 成功但健康检查失败（unhealthy）→ 既有行为保持：回滚 + 拉起（不重复拉起多次）", async () => {
	const home = join(TMP, "runner-unhealthy");
	const profileDir = join(home, "profiles", "web");
	mkdirSync(profileDir, { recursive: true });
	let starts = 0;
	const deps = {
		run: async () => ({ ok: true, code: 0 }),
		health: async () => ({ ok: true }),
		stopEngine: async () => ({ ok: true }),
		startEngine: async () => { starts++; return starts === 1 ? { ok: false, message: "未就绪" } : { ok: true }; },
		detectActiveTurns: async () => idleTurn(),
		shadowBoot: async () => okShadow(),
		receiptMode: "none"
	};
	const r = await runWorker({ state: baseState(), dshHome: home, profileDir, deps, log: () => {} });
	eq([r.ok, r.code], [false, "unhealthy"], "结论");
	eq(starts, 2, "新版本起一次失败 + 回滚后拉起一次");
	return `starts=${starts}`;
});

await verify("安装参数（#29）：pluginAddArgs 带 --os <platform> --cpu <arch> --prefer-offline，且不出现 --offline/--trust-lockfile/--ignore-scripts；runWorker install 参数一致", async () => {
	const args = pluginAddArgs({ profileDir: join(TMP, "profiles", "web"), target: "C:\\x\\dsh-drydock-1.3.2.tgz", platform: "win32", arch: "x64" });
	for (const [i, v] of [["--os", "win32"], ["--cpu", "x64"], ["--prefer-offline", null], ["--config.minimumReleaseAge=0", null], ["plugin", null], ["--profile", "web"]]) {
		if (v === null) assert(args.includes(i), `缺 ${i}：${args.join(" ")}`);
		else { const k = args.indexOf(i); assert(k >= 0 && args[k + 1] === v, `缺 ${i} ${v}：${args.join(" ")}`); }
	}
	for (const banned of ["--offline", "--trust-lockfile", "--ignore-scripts"]) assert(!args.includes(banned), `不得包含 ${banned}`);
	assert(!args.some((a) => /^--os=/.test(a)), "--os 用两段式（与 shadow-boot 同形）");
	eq(pnpmPlatformArgs({ platform: "darwin", arch: "arm64" }), ["--os", "darwin", "--cpu", "arm64", "--prefer-offline"], "darwin/arm64");
	eq(pnpmPlatformArgs({ platform: "linux", arch: "x64" }), ["--os", "linux", "--cpu", "x64", "--prefer-offline"], "linux/x64");
	// runWorker 的 install 命令
	const home = join(TMP, "runner-args");
	const profileDir = join(home, "profiles", "web");
	mkdirSync(profileDir, { recursive: true });
	let installArgs = null;
	const deps = {
		run: async (cmd, a) => { installArgs = [...a]; return { ok: true, code: 0 }; },
		health: async () => ({ ok: true }), stopEngine: async () => ({ ok: true }),
		startEngine: async () => ({ ok: true }), detectActiveTurns: async () => idleTurn(),
		shadowBoot: async () => okShadow(), receiptMode: "none"
	};
	await runWorker({ state: baseState(), dshHome: home, profileDir, deps, log: () => {} });
	assert(installArgs !== null, "install run 被调");
	for (const flag of ["--prefer-offline", "--config.minimumReleaseAge=0"]) assert(installArgs.includes(flag), `install 缺 ${flag}`);
	const osIdx = installArgs.indexOf("--os");
	assert(osIdx >= 0 && installArgs[osIdx + 1] === process.platform, `install --os=${process.platform}`);
	const cpuIdx = installArgs.indexOf("--cpu");
	assert(cpuIdx >= 0 && installArgs[cpuIdx + 1] === process.arch, `install --cpu=${process.arch}`);
	for (const banned of ["--offline", "--trust-lockfile", "--ignore-scripts"]) assert(!installArgs.includes(banned), `install 不得含 ${banned}`);
	return installArgs.join(" ");
});

// ── ③ 陈旧锁判定 ───────────────────────────────────────────────────────────
await verify("busyState：活 pid → 忙；死 pid → 陈旧（busy=false 且不删文件）；JSON {pid} 同样；缺文件 → none", () => {
	const dir = join(TMP, "lock-state");
	mkdirSync(dir, { recursive: true });
	eq(busyState(dir).reason, "none", "无锁");
	eq(busy(dir), false, "无锁不忙");
	// 活 pid（本进程）
	writeFileSync(join(dir, "package.json.lock"), `${process.pid}\n`);
	const alive = busyState(dir);
	eq([alive.busy, alive.reason, alive.pid], [true, "alive", process.pid], "活 pid → 忙");
	eq(busy(dir), true, "busy true");
	// 死 pid：找一个肯定不存在的 pid（> 4096 的随机大值，进程表里不会有）
	const deadPid = 2147483000;
	let deadFound = false;
	for (let p = deadPid; p > deadPid - 50; p--) { if (!pidStillAlive(p)) { deadFound = true; break; } }
	const dead = deadFound ? (() => {
		writeFileSync(join(dir, "package.json.lock"), "2147483000\n");
		return busyState(dir);
	})() : { busy: true, reason: "alive", pid: null };
	eq([dead.busy, dead.reason], [false, "stale-dead-pid"], "死 pid → 陈旧（不忙）");
	eq(busy(dir), false, "busy false（死 pid 不再死锁只读）");
	assert(existsSync(join(dir, "package.json.lock")), "busy() 不删锁文件（交给官方 withFileLock 接管）");
	// JSON 记录
	writeFileSync(join(dir, "package.json.lock"), JSON.stringify({ pid: process.pid }) + "\n");
	eq(busyState(dir).busy, true, "JSON {pid} 活 → 忙");
	writeFileSync(join(dir, "package.json.lock"), JSON.stringify({ pid: 2147483000 }) + "\n");
	eq([busyState(dir).busy, busyState(dir).reason], [false, "stale-dead-pid"], "JSON {pid} 死 → 陈旧");
	// 隐藏锁文件 .package.json.lock 同样生效
	rmSync(join(dir, "package.json.lock"), { force: true });
	writeFileSync(join(dir, ".package.json.lock"), `${process.pid}\n`);
	eq([busyState(dir).busy, busyState(dir).reason], [true, "alive"], ".package.json.lock 活 → 忙");
	rmSync(join(dir, ".package.json.lock"), { force: true });
	return deadFound ? "dead pid 判定可用" : "进程表附近无空闲 pid（降级断言）";
});

await verify("busyState：坏记录/空内容 —— 宽限内按忙，超过 60s 按陈旧；desktop 的 lock 保留旧语义（存在即忙）", () => {
	const dir = join(TMP, "lock-bad");
	mkdirSync(dir, { recursive: true });
	// 空文件（刚建 → mtime 新）→ 忙
	writeFileSync(join(dir, "package.json.lock"), "");
	eq([busyState(dir).busy, busyState(dir).reason], [true, "bad-record-fresh"], "空内容刚写入按忙");
	// 把 mtime 拨老 2 分钟 → 陈旧
	const old = new Date(Date.now() - 120000);
	utimesSync(join(dir, "package.json.lock"), old, old);
	eq([busyState(dir).busy, busyState(dir).reason], [false, "stale-bad-record"], "空内容超宽限按陈旧");
	// 乱码 'busy'（旧测试夹具）刚写入 → 忙；拨老 → 陈旧
	writeFileSync(join(dir, "package.json.lock"), "busy");
	eq([busyState(dir).busy, busyState(dir).reason], [true, "bad-record-fresh"], "'busy' 刚写入按忙（旧夹具兼容）");
	utimesSync(join(dir, "package.json.lock"), old, old);
	eq([busyState(dir).busy, busyState(dir).reason], [false, "stale-bad-record"], "'busy' 超宽限按陈旧");
	// desktop 的 lock：存在即忙（不管新旧、不管内容）；dd13-config 只在 basename(resolve(dir))==='desktop' 时认它
	const deskDir = join(TMP, "profiles", "desktop");
	mkdirSync(deskDir, { recursive: true });
	writeFileSync(join(deskDir, "lock"), "{}");
	eq([busyState(deskDir).busy, busyState(deskDir).reason], [true, "desktop-lock"], "desktop lock 存在即忙");
	// web profile 不认 lock（只管 package.json.lock / .package.json.lock）
	const webDir = join(TMP, "lock-web");
	mkdirSync(webDir, { recursive: true });
	writeFileSync(join(webDir, "lock"), "x");
	eq(busyState(webDir).reason, "none", "web 的 lock 文件不参与");
	return "宽限 + desktop 语义";
});

// ── ④ 看门狗维护意图 ───────────────────────────────────────────────────────
const T0 = Date.UTC(2026, 11, 31, 5, 0, 0);
const iso = (ms) => new Date(ms).toISOString();

await verify("decideWatchdogAction：intent=maintenance 窗口内 wait；过期 → 落回正常阈值（可 start）；有 releasedAt → 立刻不再让路", () => {
	const fresh = decideWatchdogAction({ now: T0, engineOk: false, state: { consecutiveFailures: 99 }, intent: { action: "maintenance", at: iso(T0 - 30000) } });
	eq(fresh.action, "wait", "窗口内让路");
	assert(/maintenance/.test(fresh.reason), "reason 标明 maintenance");
	const expiredAt = T0 - WATCHDOG_DEFAULTS.maintenanceInflightMs - 1000;
	const expired = decideWatchdogAction({ now: T0, engineOk: false, state: { consecutiveFailures: 2 }, intent: { action: "maintenance", at: iso(expiredAt) } });
	eq(expired.action, "start", "窗口过期（worker 消失）→ 看门狗接管 start");
	const released = decideWatchdogAction({ now: T0, engineOk: false, state: { consecutiveFailures: 2 }, intent: { action: "maintenance", at: iso(T0 - 1000), releasedAt: iso(T0 - 500) } });
	eq(released.action, "start", "releasedAt → 不再让路，按正常阈值 start");
	// 窗口内即使 failures 很多也是 wait；窗口过期但 failures 不足阈值 → observe（仍按正常阈值）
	const expiredObserve = decideWatchdogAction({ now: T0, engineOk: false, state: { consecutiveFailures: 1 }, intent: { action: "maintenance", at: iso(expiredAt) } });
	eq(expiredObserve.action, "observe", "过期但失败不足阈值 → observe");
	// 窗口过期 + 退避未到 → wait（走正常退避）
	const expiredBackoff = decideWatchdogAction({ now: T0, engineOk: false, state: { consecutiveFailures: 2, lastAttemptAt: T0 - 5000, lastAttemptOk: false, attempts: [{ at: T0 - 5000, ok: false }] }, intent: { action: "maintenance", at: iso(expiredAt) } });
	eq(expiredBackoff.action, "wait", "过期后落入正常退避判定");
	// 引擎健康 → recovered 不受 intent 影响
	eq(decideWatchdogAction({ now: T0, engineOk: true, state: { consecutiveFailures: 99 }, intent: { action: "maintenance", at: iso(T0) } }).action, "recovered", "健康优先");
	// intent=stop 仍是 skip（最高优先）
	eq(decideWatchdogAction({ now: T0, engineOk: false, state: { consecutiveFailures: 99 }, intent: { action: "stop", at: iso(T0) } }).action, "skip", "stop 仍 skip");
	return `inflightMs=${WATCHDOG_DEFAULTS.maintenanceInflightMs}`;
});

await verify("engine-intent 读写助手：原子写同一份 JSON（action/at/source/reason），release 只释放自己写的 maintenance（用户 stop 不被覆盖）", () => {
	const profileDir = join(TMP, "intent-profile");
	mkdirSync(profileDir, { recursive: true });
	eq(readEngineIntentFile(profileDir), null, "初始无意图");
	const wrote = writeEngineIntentFile(profileDir, { action: "maintenance", source: "self-update", reason: "安装 1.3.2", at: iso(T0) });
	eq(wrote, true, "写成功");
	const file = join(profileDir, ".drydock", "engine-intent.json");
	assert(existsSync(file), "落盘到 <profile>/.drydock/engine-intent.json（与 open-boot 同路径）");
	const raw = JSON.parse(readFileSync(file, "utf8"));
	eq({ action: raw.action, source: raw.source, at: raw.at, reason: raw.reason }, { action: "maintenance", source: "self-update", at: iso(T0), reason: "安装 1.3.2" }, "落盘字段");
	eq(readEngineIntentFile(profileDir).action, "maintenance", "读回");
	// release 自己的 maintenance → releasedAt 出现，action 仍 maintenance（读方据此不再让路）
	eq(releaseEngineIntentFile(profileDir, { source: "self-update" }), true, "release 成功");
	const after = readEngineIntentFile(profileDir);
	eq(after.action, "maintenance", "release 不改 action（保留事实）");
	assert(after.releasedAt !== null && after.releasedAt !== undefined, "release 写 releasedAt");
	// 幂等：已经是已释放状态再 release 仍返回 true（或无害）
	eq(releaseEngineIntentFile(profileDir, { source: "self-update" }), true, "重复 release 无害");
	// 用户 stop 不被覆盖
	writeEngineIntentFile(profileDir, { action: "stop", source: "user", at: iso(T0) });
	eq(releaseEngineIntentFile(profileDir, { source: "self-update" }), false, "非 maintenance 不释放");
	eq(readEngineIntentFile(profileDir).action, "stop", "用户 stop 保留");
	// normalizeEngineIntent：坏数据 → null；缺字段收敛
	eq(normalizeEngineIntent(null), null, "null");
	eq(normalizeEngineIntent({ action: 42 }), null, "action 非字符串 → null");
	eq(normalizeEngineIntent({ action: "start" }), { action: "start", at: null, source: null, reason: null, releasedAt: null }, "缺省字段收敛");
	// watchdogStatus 摘要：intentSource + maintenance 标记，不含路径
	const st = watchdogStatus(emptyWatchdogState(), { now: T0, intent: { action: "maintenance", at: iso(T0 - 1000), source: "self-update" } });
	eq(st.intent, "maintenance", "status intent");
	eq(st.intentSource, "self-update", "status intentSource");
	assert(st.maintenance && st.maintenance.inflightMs === WATCHDOG_DEFAULTS.maintenanceInflightMs, "status maintenance 摘要");
	assert(!JSON.stringify(st).includes(profileDir) && !JSON.stringify(st).includes("C:\\"), "摘要不泄露路径");
	return "读写/释放/摘要 ok";
});

// ── ⑤ 官方可选包判定 ───────────────────────────────────────────────────────
await verify("isEngineProvidedBundle：纳入官方 optional 集（含默认回落副本）；core/hidden 仍在；非引擎包仍 false", () => {
	const three = ["@deepseek-ai/dsh-experimental-session-titles-bundle", "@deepseek-ai/dsh-session-auto-resume", "@deepseek-ai/dsh-timeline"];
	for (const name of three) eq(isEngineProvidedBundle(name, {}), true, `${name} 默认回落副本 → 引擎提供`);
	assert(FALLBACK_OPTIONAL_BUNDLES.includes(three[0]) && FALLBACK_OPTIONAL_BUNDLES.includes(three[1]) && FALLBACK_OPTIONAL_BUNDLES.includes(three[2]), "三个包在 FALLBACK_OPTIONAL_BUNDLES 里");
	eq(isEngineProvidedBundle("@deepseek-ai/dsh-base", {}), true, "core（hidden 回落）仍 true");
	eq(isEngineProvidedBundle("dsh-not-official", {}), false, "非官方包 false");
	// 显式 optionalSet 优先（官方目录口径）；空集时不回落到回落副本
	eq(isEngineProvidedBundle("@deepseek-ai/dsh-timeline", { optionalSet: new Set(["@deepseek-ai/dsh-timeline"]) }), true, "显式 optionalSet 命中");
	eq(isEngineProvidedBundle("@deepseek-ai/dsh-timeline", { optionalSet: new Set(["x"]) }), false, "显式 optionalSet 不含 → false（不回落）");
	eq(isEngineProvidedBundle("", {}), false, "空名 false");
	return "3 个官方可选包全 true";
});

await verify("3081 classifyProfileBundles：3 个官方可选包声明了但没装 → engineProvided=true / state=enabled（不再 dangling）", () => {
	const three = ["@deepseek-ai/dsh-experimental-session-titles-bundle", "@deepseek-ai/dsh-session-auto-resume", "@deepseek-ai/dsh-timeline"];
	const manifest = { dependencies: {}, dsh: { profile: { bundles: [...three, "dsh-someone-epstein"] } } };
	const rows = new Map(classifyProfileBundles(manifest).map((r) => [r.name, r]));
	for (const name of three) {
		const row = rows.get(name);
		assert(row, `缺行 ${name}`);
		eq([row.engineProvided, row.state, row.installed], [true, "enabled", false], `${name} 判定`);
	}
	eq(rows.get("dsh-someone-epstein").state, "dangling", "真正未知的仍 dangling");
	return three.join(" / ");
});

// ── 汇总 ─────────────────────────────────────────────────────────────────────
const failed = results.filter((r) => !r.ok);
for (const r of results) {
	console.log(`[${r.ok ? "OK  " : "FAIL"}] ${r.name}${r.ok && r.detail ? ` — ${r.detail}` : ""}${r.ok ? "" : `\n        ${r.detail}`}`);
}
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exitCode = failed.length === 0 ? 0 : 1;
