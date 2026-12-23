#!/usr/bin/env node
/**
 * test-fix-g2-self-update.mjs — 1.2.5 G2 安全修复回归（B-01 命令注入 / B-02 判据可伪造 / B-03 更新锁）。
 *
 * 钉住的契约：
 *   B-01：dist-tag 版本号与回滚版本走 semver 白名单（拒空白/控制字符/& | < > ^ ( ) % 等）；
 *         cmd 参数逐参引用（含空白或 & | < > ^ ( ) 时加引号），`%` / `"` / 换行直接拒绝执行
 *         （不把元字符交给 shell），整条命令是 cmd.exe /d /s /c `"..."`；evaluateCandidate 对
 *         带注入元字符的 `target.version` 返回 bad-version；runWorker 的安装目标/回滚版本
 *         也过白名单；回滚版本非法时不执行 `dsh plugin add`。
 *   B-02：testResultReusable 只有进程内 proven:true 才可能 true；只凭持久化 state.testResult
 *         伪造新鲜同 spec 结果 → false；worker 收到 --already-tested 也不再跳过 Phase 1；
 *         持久化 state.skipShadow 不授权跳预演，只认本次显式 skipShadow 入参。
 *   B-03：锁用 wx 原子创建；坏/半截 JSON 按忙（lock-corrupt，不接管）；release 只删自己持有的
 *         （pid + nonce 校验，非持有者/错 nonce 不删）；stale 接管 = pid 死或租约超时；
 *         pid 活的活跃锁不让第二个 cli 抢；worker 可 CAS 接管 cli 锁。
 *
 * 不联网、不真实 spawn（沙箱 spawn EPERM）；defaultRun 的拒绝路径在 Windows 上先于 spawn 完成。
 * 用法：node test/test-fix-g2-self-update.mjs   （PASS 退出码 0，FAIL 退出码 1）
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	SELF_UPDATE_LOCK_SCHEMA,
	SELF_UPDATE_LOCK_TTL_MS,
	acquireSelfUpdateLock,
	defaultRun,
	evaluateCandidate,
	isSafeInstallTarget,
	isSafeStateVersion,
	isSafeVersion,
	localCandidate,
	lockPath,
	readState,
	writeState,
	quoteCmdArg,
	readSelfUpdateLock,
	releaseSelfUpdateLock,
	runWorker,
	testResultReusable,
	windowsCmdSpawnSpec
} from "../lib/self-update.mjs";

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
const tempDirs = [];
const makeTemp = (prefix) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
};

// ================================================================ B-01
console.log("== B-01：版本 / 安装目标 / 回滚版本 字符集白名单 ==");
{
	for (const good of ["1.2.6", "0.0.1", "1.2.6-rc.1", "1.2.6-beta.2", "1.2.6+build.5", "10.20.30"]) {
		ok(isSafeVersion(good), `isSafeVersion 接受 ${good}`);
	}
	const bad = ["1.2.6&echo PWNED", "1.2.6 | calc", "1.2.6 > x", "1.2.6 < x", "1.2.6 ^", "(1.2.6)", "1.2.6%PATH%", "1.2.6\nwhoami", "1.2.6\0", "1.2.6 ", " 1.2.6", "1.2", "v1.2.6", "1.2.6;id", "1.2.6'", "1.2.6\"", "", null, undefined, 123, "1.2.6-", "1.2.6+"];
	for (const v of bad) ok(!isSafeVersion(v), `isSafeVersion 拒绝 ${JSON.stringify(v)}`);
	ok(isSafeStateVersion("local:foo-bar.tgz") && !isSafeStateVersion("local:foo bar.tgz") && !isSafeStateVersion("local:a&b"), "isSafeStateVersion：local: 显示名同样拒空白/元字符");
	ok(isSafeInstallTarget("dsh-drydock@1.2.6"), "isSafeInstallTarget：安全版本目标通过");
	for (const t of ["dsh-drydock@1.2.6&echo PWNED", "dsh-drydock@1.2.6%PATH%", "dsh-drydock@1.2.6\nx", "C:\\tmp\\a%b.tgz", "C:\\tmp\\a\"b.tgz", "C:\\tmp\\a\rb.tgz", "dsh-drydock@1.2.6 | x"]) {
		ok(!isSafeInstallTarget(t), `isSafeInstallTarget 拒绝 ${JSON.stringify(t)}`);
	}
	ok(isSafeInstallTarget("C:\\Users\\x\\staging\\dsh-drydock-1.2.6.tgz"), "isSafeInstallTarget：普通暂存路径通过");

	// evaluateCandidate：target.version 带命令元字符 → bad-version，不产出 target
	const packument = (version) => ({
		name: "dsh-drydock",
		"dist-tags": { latest: version },
		versions: { [version]: { dist: { tarball: "https://registry.npmjs.org/dsh-drydock/-/dsh-drydock-1.2.6.tgz", integrity: "sha512-abc" } } }
	});
	const evil = evaluateCandidate({ name: "dsh-drydock", currentVersion: "1.2.0", form: "web", packument: packument("1.2.6&echo INJECTION_MARK") });
	ok(evil.ok === false && evil.code === "bad-version" && evil.target === undefined, `evaluateCandidate 拒绝带 & 的版本（code=${evil.code}）`);
	for (const v of ["1.2.6 | calc", "1.2.6\nx", "1.2.6%PATH%", "1.2.6^", "(1.2.6)", "1.2.6 > out.txt"]) {
		const r = evaluateCandidate({ name: "dsh-drydock", currentVersion: "1.2.0", form: "web", packument: packument(v) });
		ok(r.ok === false && r.code === "bad-version", `evaluateCandidate 拒绝 ${JSON.stringify(v)} → bad-version`, `code=${r.code}`);
	}
	const goodCand = evaluateCandidate({ name: "dsh-drydock", currentVersion: "1.2.0", form: "web", packument: packument("1.2.6") });
	ok(goodCand.ok === true && goodCand.target?.version === "1.2.6", "evaluateCandidate 正常版本通过", `code=${goodCand.code}`);

	// B-01 本地 tgz：文件名带空格/括号时 local:<文件名> 必须清洗成安全显示版本，状态可写可读。
	const localHome = mkdtempSync(join(tmpdir(), "drydock-g2-local-"));
	tempDirs.push(localHome);
	const localFile = join(localHome, "dsh-drydock-1.2.6 (1).tgz");
	writeFileSync(localFile, "not-a-real-tarball", "utf8");
	const localCand = await localCandidate({ file: localFile, name: "dsh-drydock", currentVersion: "1.2.5", form: "web", acceptLocal: true, dshHome: localHome });
	ok(localCand.ok === true && isSafeStateVersion(localCand.target?.version), "localCandidate：无法解析版本的文件名清洗为安全 local: 显示版本", `version=${localCand.target?.version}`);
	const localWrote = writeState({
		phase: "pending",
		name: "dsh-drydock",
		form: "web",
		channel: "latest",
		currentVersion: "1.2.5",
		targetVersion: localCand.target?.version,
		stagedFile: localFile,
		integrity: null,
		registry: null,
		source: "local-file",
		fetchedAt: new Date().toISOString(),
		dshHome: localHome
	}, { dshHome: localHome });
	ok(localWrote.ok === true && readState({ dshHome: localHome })?.targetVersion === localCand.target?.version, "localCandidate 状态写入后可被 readState 读回（不再被自愈丢弃）", `err=${localWrote.error ?? ""}`);
}

console.log("== B-01：cmd 逐参引用（% / 引号 / 换行拒绝；& | < > ^ ( ) 加引号）==");
{
	eq(quoteCmdArg("plain"), "plain", "普通参数不加引号");
	eq(quoteCmdArg("a b"), "\"a b\"", "含空白加引号");
	for (const meta of ["&", "|", "<", ">", "^", "(", ")"]) {
		eq(quoteCmdArg(`a${meta}b`), `"a${meta}b"`, `含 ${meta} 加引号（不被 cmd 当操作符）`);
	}
	for (const bad of ["100%PATH%", "a\"b", "a\nb", "a\rb", "a\0b"]) {
		let threw = false;
		try {
			quoteCmdArg(bad);
		} catch {
			threw = true;
		}
		ok(threw, `quoteCmdArg 拒绝 ${JSON.stringify(bad)}（不把危险字符交给 shell）`);
	}
	const spec = windowsCmdSpawnSpec("dsh", ["plugin", "add", "dsh-drydock@1.2.6&echo INJECTION_MARK"]);
	ok(spec.command === "cmd.exe" && spec.args[0] === "/d" && spec.args[1] === "/s" && spec.args[2] === "/c", "spawn spec 走 cmd.exe /d /s /c（非 /c 裸拼）");
	ok(spec.args[3].startsWith("\"") && spec.args[3].endsWith("\""), "整条命令外层再包一层引号（/s 会剥掉最外层）");
	ok(spec.args[3].includes("\"dsh-drydock@1.2.6&echo INJECTION_MARK\""), "注入参数被引号包住，& 不会成为命令分隔符");

	if (process.platform === "win32") {
		// % 在 Windows 上必须先于 spawn 被拒绝（不依赖真实 spawn，沙箱可跑）
		const r = await defaultRun("dsh", ["plugin", "add", "dsh-drydock@1.2.6%PATH%"]);
		ok(r.ok === false && r.code === -3 && r.output.includes("拒绝执行"), "defaultRun：含 % 的参数在 spawn 前被拒绝（code=-3）", `code=${r.code}`);
		const r2 = await defaultRun("dsh", ["plugin", "add", "dsh-drydock@1.2.6\nwhoami"]);
		ok(r2.ok === false && r2.code === -3, "defaultRun：含换行的参数被拒绝（code=-3）");
	} else {
		console.log("[SKIP] defaultRun 平台相关拒绝断言（非 win32）");
	}
}

// ================================================================ B-02
console.log("== B-02：预演结果不能靠持久化 state 自证、--already-tested/skipShadow 不再跳门禁 ==");
{
	const now = 10_000_000;
	const forged = {
		targetVersion: "1.2.6",
		testResult: { ok: true, spec: "dsh-drydock@1.2.6", at: now - 60_000 }
	};
	eq(testResultReusable(forged, { now }), false, "只凭伪造 state.testResult（无 proven）→ 不可复用");
	eq(testResultReusable(forged, { now, proven: true }), true, "同一 state + 进程内 proven:true → 可复用");
	eq(testResultReusable(forged, { now: now + 11 * 60_000, proven: true }), false, "proven 但超 TTL → 不可复用");
	eq(testResultReusable({ ...forged, targetVersion: "1.2.7" }, { now, proven: true }), false, "proven 但 spec 不符 → 不可复用");
	eq(testResultReusable({ ...forged, testResult: { ok: false, spec: "dsh-drydock@1.2.6", at: now } }, { now, proven: true }), false, "proven 但 ok:false → 不可复用");

	const dshHome = makeTemp("dsh-g2-su-home-");
	const profileDir = join(makeTemp("dsh-g2-su-prof-"), "profile");
	mkdirSync(profileDir, { recursive: true });
	writeFileSync(join(profileDir, "package.json"), JSON.stringify({ name: "g2-self-update-profile", private: true }, null, 2), "utf8");
	const baseState = () => ({
		schema: 2,
		form: "web",
		currentVersion: "1.2.0",
		targetVersion: "1.2.6",
		channel: "latest",
		phase: "pending",
		stagedFile: "dsh-drydock@1.2.6",
		// 攻击面：本机可写的状态文件里伪造"刚预演通过"，并且写入 skipShadow
		testResult: { ok: true, spec: "dsh-drydock@1.2.6", at: Date.now() - 1000 },
		skipShadow: true
	});
	const workerDeps = (shadowCalls, runCalls, overrides = {}) => ({
		run: async (cmd, args) => { runCalls.push(args); return { ok: true, code: 0, output: "" }; },
		health: async () => ({ ok: true }),
		detectActiveTurns: async () => ({ state: "idle" }),
		shadowBoot: async () => { shadowCalls.push(1); return { ok: true, ms: 5, port: 39999, cleanup: { ok: true } }; },
		stopEngine: async () => ({ ok: true }),
		startEngine: async () => ({ ok: true }),
		writeState: () => {},
		receiptMode: "none",
		...overrides
	});

	// 1) 伪造 state.testResult + --already-tested（alreadyTested:true），未显式 --skip-shadow → 必须照常跑 shadow
	let shadowA = [];
	let runA = [];
	const rA = await runWorker({
		state: baseState(),
		dshHome,
		profileDir,
		dshCmd: "dsh",
		deps: workerDeps(shadowA, runA, { alreadyTested: true, skipShadow: false })
	});
	ok(shadowA.length === 1, "伪造 testResult + --already-tested → shadow 必须重跑（不跳过）", `shadowCalls=${shadowA.length}`);
	ok(rA.ok === true && rA.receipt.shadow.cleanup === "removed", "照常完成升级且 shadow 回执不是 reused", `ok=${rA.ok} cleanup=${rA.receipt.shadow.cleanup}`);
	ok(runA.length === 1 && runA[0].includes("dsh-drydock@1.2.6"), "安装命令用的是白名单版本目标", `run=${JSON.stringify(runA[0] ?? null)}`);

	// 2) 伪造 state.skipShadow=true，但本次没有显式 skipShadow → 仍然跑 shadow
	let shadowB = [];
	const rB = await runWorker({
		state: baseState(),
		dshHome,
		profileDir,
		dshCmd: "dsh",
		deps: workerDeps(shadowB, [], { alreadyTested: false, skipShadow: false })
	});
	ok(shadowB.length === 1, "持久化 state.skipShadow=true 不授权跳预演（shadow 照常跑）", `shadowCalls=${shadowB.length}`);
	ok(rB.ok === true, "无显式 skipShadow 时正常完成");

	// 3) 显式 skipShadow:true（本次 CLI 标志）→ 才允许跳过
	let shadowC = [];
	const rC = await runWorker({
		state: baseState(),
		dshHome,
		profileDir,
		dshCmd: "dsh",
		deps: workerDeps(shadowC, [], { skipShadow: true })
	});
	ok(shadowC.length === 0, "显式 skipShadow:true → 允许跳过预演", `shadowCalls=${shadowC.length}`);
	ok(rC.ok === true && rC.receipt.shadow.cleanup === "skipped", "跳过时回执 cleanup=skipped", `cleanup=${rC.receipt.shadow.cleanup}`);

	// 4) 安装失败 → 回滚版本非法（状态里的 currentVersion 被改写）→ 不执行回滚命令
	let shadowD = [];
	let runD = [];
	const evilState = { ...baseState(), currentVersion: "1.2.6&echo PWNED" };
	const rD = await runWorker({
		state: evilState,
		dshHome,
		profileDir,
		dshCmd: "dsh",
		deps: workerDeps(shadowD, runD, {
			skipShadow: true,
			run: async (cmd, args) => {
				runD.push(args);
				if (args.includes("add")) return { ok: false, code: 1, output: "install boom" };
				return { ok: true, code: 0, output: "" };
			}
		})
	});
	ok(rD.ok === false && rD.code === "install-failed", "安装失败路径进入回滚判定", `code=${rD.code}`);
	const addCalls = runD.filter((args) => args.includes("add"));
	ok(addCalls.length === 1, "回滚版本非法 → 不执行 `dsh plugin add dsh-drydock@<evil>`（只跑了失败的那次安装）", `addCalls=${addCalls.length}`);
	ok(rD.rollback !== null && rD.rollback.ok === false && rD.rollback.version === "1.2.6&echo PWNED", "回执记录回滚被拒（ok=false）");
}

// ================================================================ B-03
console.log("== B-03：更新锁（wx 原子创建 / 坏 JSON 按忙 / 只释放自己的 / stale 接管）==");
{
	const dshHome = makeTemp("dsh-g2-lock-");
	const file = lockPath(dshHome);
	const readRaw = () => readFileSync(file, "utf8");
	const findDeadPid = () => {
		for (let pid = 400000; pid > 1000; pid -= 1) {
			let alive = false;
			try {
				process.kill(pid, 0);
				alive = true;
			} catch {
				alive = false;
			}
			if (!alive) return pid;
		}
		return 999999;
	};
	const deadPid = findDeadPid();
	const p1 = acquireSelfUpdateLock({ dshHome, role: "cli", pid: process.pid, target: "1.2.6" });
	ok(p1.ok === true && p1.takenOver === false && p1.lock?.nonce !== undefined && p1.lock.schema === SELF_UPDATE_LOCK_SCHEMA, "首次 acquire：wx 原子创建锁（带 nonce/schema）");
	ok(existsSync(file) && JSON.parse(readRaw()).pid === process.pid, "锁文件落盘且 schema 正确");
	const p2 = acquireSelfUpdateLock({ dshHome, role: "cli", pid: process.pid, target: "1.2.6" });
	ok(p2.ok === true && p2.alreadyHeld === true, "同一 pid 重复 acquire → alreadyHeld（不重写锁）");
	const p3 = acquireSelfUpdateLock({ dshHome, role: "worker", pid: process.pid, target: "1.2.6" });
	ok(p3.ok === true, "同 pid worker 获取 → 复用已持有的锁");

	// 非持有者 / 错 nonce 的 release 不得删锁
	const relOther = releaseSelfUpdateLock({ dshHome, pid: process.pid + 1, nonce: p1.lock.nonce });
	ok(relOther.ok === false && existsSync(file), "非持有者 release → 拒绝且锁仍在");
	const relBadNonce = releaseSelfUpdateLock({ dshHome, pid: process.pid, nonce: "not-the-owner-nonce" });
	ok(relBadNonce.ok === false && existsSync(file), "错 nonce release → 拒绝且锁仍在");
	const rel = releaseSelfUpdateLock({ dshHome, pid: process.pid, nonce: p1.lock.nonce });
	ok(rel.ok === true && !existsSync(file), "持有者（pid+nonce）release → 删除自己的锁");

	// 坏 / 半截 JSON：按忙处理，不接管、不改写
	const corrupt = "{\"schema\":\"" + SELF_UPDATE_LOCK_SCHEMA + "\",\"pid\":";
	writeFileSync(file, corrupt, "utf8");
	const c1 = acquireSelfUpdateLock({ dshHome, role: "worker", pid: process.pid });
	ok(c1.ok === false && c1.code === "lock-corrupt", "坏/半截 JSON 锁 → lock-corrupt（按忙处理，不接管）", `code=${c1.code}`);
	eq(readRaw(), corrupt, "坏锁文件原样保留（未被覆盖）");
	ok(acquireSelfUpdateLock({ dshHome, role: "cli", pid: process.pid }).code === "lock-corrupt", "坏锁对 cli 同样按忙");
	const relCorrupt = releaseSelfUpdateLock({ dshHome, pid: process.pid });
	ok(relCorrupt.ok === false && relCorrupt.code === "lock-corrupt" && existsSync(file), "release 不动坏锁文件");

	// 坏锁 mtime 超过 TTL → 才允许 CAS 接管
	const old = new Date(Date.now() - SELF_UPDATE_LOCK_TTL_MS - 60_000);
	utimesSync(file, old, old);
	const c2 = acquireSelfUpdateLock({ dshHome, role: "worker", pid: process.pid });
	ok(c2.ok === true && c2.takenOver === true, "坏锁超 TTL → CAS 接管", `code=${c2.code ?? "ok"}`);
	ok(JSON.parse(readRaw()).pid === process.pid && JSON.parse(readRaw()).schema === SELF_UPDATE_LOCK_SCHEMA, "接管后锁内容为合法新锁");

	// 活跃锁（同机活 pid）不让第二个 cli 抢；worker 可 CAS 接管 cli 锁
	releaseSelfUpdateLock({ dshHome, pid: process.pid });
	let holderPid = null;
	try {
		process.kill(process.ppid, 0);
		holderPid = process.ppid;
	} catch {
		holderPid = null;
	}
	if (holderPid !== null && holderPid !== process.pid) {
		writeFileSync(file, JSON.stringify({ schema: SELF_UPDATE_LOCK_SCHEMA, role: "cli", pid: holderPid, nonce: "holder-nonce", startedAt: new Date().toISOString(), startedAtMs: Date.now() }), "utf8");
		const cliBlocked = acquireSelfUpdateLock({ dshHome, role: "cli", pid: process.pid });
		ok(cliBlocked.ok === false && cliBlocked.code === "lock-active", "活 pid 持有活跃 lock → 第二个 cli 被拒（lock-active）", `code=${cliBlocked.code}`);
		const workerTake = acquireSelfUpdateLock({ dshHome, role: "worker", pid: process.pid });
		ok(workerTake.ok === true && workerTake.takenOver === true, "worker 可 CAS 接管活跃 cli 锁", `code=${workerTake.code ?? "ok"}`);
		releaseSelfUpdateLock({ dshHome, pid: process.pid, nonce: workerTake.lock?.nonce ?? null });
	} else {
		console.log("[SKIP] 活跃锁抢占断言（拿不到可用的父进程 pid）");
	}

	// stale：pid 死 → 可接管
	releaseSelfUpdateLock({ dshHome, pid: process.pid });
	writeFileSync(file, JSON.stringify({ schema: SELF_UPDATE_LOCK_SCHEMA, role: "worker", pid: deadPid, nonce: "dead", startedAt: new Date().toISOString(), startedAtMs: Date.now() }), "utf8");
	const s1 = acquireSelfUpdateLock({ dshHome, role: "cli", pid: process.pid, target: "1.2.6" });
	ok(s1.ok === true && s1.takenOver === true && s1.lock?.pid === process.pid, `pid 死（${deadPid}）→ 可接管`, `code=${s1.code ?? "ok"}`);

	// stale：pid 活但超过 30 分钟租约 → 可接管
	releaseSelfUpdateLock({ dshHome, pid: process.pid, nonce: s1.lock?.nonce ?? null });
	writeFileSync(file, JSON.stringify({ schema: SELF_UPDATE_LOCK_SCHEMA, role: "cli", pid: process.pid, nonce: "stale", startedAt: new Date(Date.now() - SELF_UPDATE_LOCK_TTL_MS - 60_000).toISOString(), startedAtMs: Date.now() - SELF_UPDATE_LOCK_TTL_MS - 60_000 }), "utf8");
	const s2 = acquireSelfUpdateLock({ dshHome, role: "worker", pid: process.pid + 1, target: "1.2.6" });
	ok(s2.ok === true && s2.takenOver === true, "pid 活但超 30 分钟租约 → 可接管", `code=${s2.code ?? "ok"}`);
	const parsed = readSelfUpdateLock({ dshHome });
	ok(parsed?.pid === process.pid + 1 && parsed?.role === "worker" && parsed?.nonce !== "stale", "接管后锁归属新 pid + 全新 nonce");
	releaseSelfUpdateLock({ dshHome, pid: process.pid + 1, nonce: s2.lock?.nonce ?? null });

	// 不认识的 schema：刚写入 → 保守 lock-active；旧文件 → CAS 接管
	writeFileSync(file, JSON.stringify({ schema: "other-tool/v9", pid: process.pid, nonce: "x" }), "utf8");
	const u1 = acquireSelfUpdateLock({ dshHome, role: "cli", pid: process.pid });
	ok(u1.ok === false && u1.code === "lock-active", "不认识的 schema 且刚写入 → lock-active（保守拒绝）", `code=${u1.code}`);
	// Windows 上 mtimeMs 带小数、Date.now() 取整，刚写入的锁可能出现负 age；负 age 绝不能当旧锁接管。
	const future = new Date(Date.now() + 30_000);
	utimesSync(file, future, future);
	const uneg = acquireSelfUpdateLock({ dshHome, role: "cli", pid: process.pid });
	ok(uneg.ok === false && uneg.code === "lock-active", "不认识的 schema 且 mtime 晚于当前时间（age 为负）→ lock-active（不接管）", `code=${uneg.code}`);
	const old2 = new Date(Date.now() - 120_000);
	utimesSync(file, old2, old2);
	const u2 = acquireSelfUpdateLock({ dshHome, role: "cli", pid: process.pid });
	ok(u2.ok === true && u2.takenOver === true, "不认识的 schema 旧文件 → CAS 接管", `code=${u2.code ?? "ok"}`);
	releaseSelfUpdateLock({ dshHome, pid: process.pid, nonce: u2.lock?.nonce ?? null });
}

for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });

console.log(`\n${failures.length === 0 ? "PASS" : "FAIL"} ${checks - failures.length} / ${checks}`);
if (failures.length > 0) {
	console.error("失败项：\n - " + failures.join("\n - "));
	process.exit(1);
}
console.log("RESULT: PASS — B-01 版本/引用白名单与 % 拒绝；B-02 伪造 testResult/skipShadow 不再跳预演；B-03 wx 锁/坏 JSON 按忙/仅持有者 release/stale 接管");
process.exit(0);
