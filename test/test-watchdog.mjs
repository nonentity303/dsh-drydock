#!/usr/bin/env node
/**
 * test-watchdog.mjs — 引擎"外灾"看门狗的契约测试（离线；零网络、零真实引擎、零进程）。
 *
 * 背景：2026-11-28 用户"走开后引擎掉线、3081 启动流程覆盖不了、只能手动点重启"。
 * 修法是把"要不要自动拉起"抽成纯函数（lib/watchdog.mjs），由 `--supervise` 执行。
 * 本套件用假时钟钉住这些契约：
 *   ① 连续 N 次不健康才动手（单次握手抖动/引擎启动窗口不误判）；
 *   ② `intent=stop`（用户显式停止）绝不自动拉起；`intent=restart` 在让路窗口内等待；
 *   ③ 有最小间隔、失败退避、每小时上限；限流后不再动手；
 *   ④ 失败尝试次数决定退避档位；
 *   ⑤ 状态收敛：坏数据/旧字段当缺省，自动拉起成功计次并清空掉线状态；
 *   ⑥ 两条身份判据（own launcher / 可收养引擎）覆盖真实命令行与反例。
 *
 * 用法：node test-watchdog.mjs
 * 退出码：0 = 全绿；1 = 有 FAIL。
 */
import {
	WATCHDOG_DEFAULTS,
	applyHealthCheck,
	applyStartAttempt,
	attemptsInWindow,
	consecutiveAttemptFailures,
	decideWatchdogAction,
	emptyWatchdogState,
	isAdoptableEngineTarget,
	isDshWebCommandLine,
	isOwnLauncherOwner,
	normalizeWatchdogState,
	watchdogStatus
} from "../lib/watchdog.mjs";

const results = [];
function check(name, fn) {
	let detail = "";
	let ok = false;
	try {
		detail = fn() ?? "";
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
const assert = (cond, label) => { if (!cond) throw new Error(label); };

const T0 = Date.UTC(2026, 10, 28, 5, 0, 0); // 固定假时钟：2026-11-28T05:00:00Z
const iso = (ms) => new Date(ms).toISOString();

// ── ① 状态收敛 ───────────────────────────────────────────────────────────────
check("normalizeWatchdogState：坏数据/旧字段 → 安全缺省", () => {
	const s = normalizeWatchdogState({ consecutiveFailures: -3, attempts: "x", autoRestarts: "5", downSince: "abc" });
	eq(s.consecutiveFailures, 0, "consecutiveFailures");
	eq(s.attempts, [], "attempts");
	eq(s.autoRestarts, 0, "autoRestarts");
	eq(s.downSince, null, "downSince");
	eq(s.lastError, null, "lastError");
	eq(normalizeWatchdogState(null), emptyWatchdogState(), "null → empty");
});

check("normalizeWatchdogState：attempts 只保留末尾 N 条并清洗字段", () => {
	const attempts = Array.from({ length: 25 }, (_, i) => ({ at: T0 + i, ok: i % 2 === 0, error: 42 }));
	const s = normalizeWatchdogState({ attempts }, { maxAttempts: 20 });
	eq(s.attempts.length, 20, "长度");
	eq(s.attempts[0].at, T0 + 5, "保留末尾");
	eq(s.attempts[0].error, null, "非字符串错误置空");
});

// ── ② 健康检查折叠 ───────────────────────────────────────────────────────────
check("applyHealthCheck：连续失败累加，downSince 只在第一次记录", () => {
	let s = emptyWatchdogState();
	s = applyHealthCheck(s, { now: T0, engineOk: false });
	eq(s.consecutiveFailures, 1, "第 1 次");
	eq(s.downSince, T0, "downSince");
	eq(s.lastCheckAt, T0, "lastCheckAt");
	s = applyHealthCheck(s, { now: T0 + 60000, engineOk: false });
	eq(s.consecutiveFailures, 2, "第 2 次");
	eq(s.downSince, T0, "downSince 不变");
});

check("applyHealthCheck：健康 → 清空失败与 downSince，记 lastOkAt", () => {
	let s = applyHealthCheck(emptyWatchdogState(), { now: T0, engineOk: false });
	s = applyHealthCheck(s, { now: T0 + 60000, engineOk: true });
	eq(s.consecutiveFailures, 0, "失败清零");
	eq(s.downSince, null, "downSince 清空");
	eq(s.lastOkAt, T0 + 60000, "lastOkAt");
});

// ── ③ 核心判定 ───────────────────────────────────────────────────────────────
check("decide：引擎健康 → recovered（即使过去失败很多）", () => {
	const state = { consecutiveFailures: 9, downSince: T0 - 900000 };
	const d = decideWatchdogAction({ now: T0, engineOk: true, state });
	eq(d.action, "recovered", "action");
});

check("decide：intent=stop → skip（用户显式停止后绝不自动拉起）", () => {
	const d = decideWatchdogAction({
		now: T0, engineOk: false, state: { consecutiveFailures: 99, downSince: T0 - 900000 },
		intent: { action: "stop", at: iso(T0 - 60000) }
	});
	eq(d.action, "skip", "action");
});

check("decide：intent=restart 新鲜 → wait（让路窗口内不抢）", () => {
	const d = decideWatchdogAction({
		now: T0, engineOk: false, state: { consecutiveFailures: 5 },
		intent: { action: "restart", at: iso(T0 - 30000) }
	});
	eq(d.action, "wait", "action");
});

check("decide：intent=restart 已陈旧（超过窗口）→ 不再让路", () => {
	const d = decideWatchdogAction({
		now: T0, engineOk: false, state: { consecutiveFailures: 2 },
		intent: { action: "restart", at: iso(T0 - WATCHDOG_DEFAULTS.restartInflightMs - 1000) }
	});
	eq(d.action, "start", "action");
});

check("decide：失败不足阈值 → observe（单次抖动不误判）", () => {
	const d = decideWatchdogAction({ now: T0, engineOk: false, state: { consecutiveFailures: 1 } });
	eq(d.action, "observe", "action");
});

check("decide：达到阈值且无历史尝试 → start", () => {
	const d = decideWatchdogAction({ now: T0, engineOk: false, state: { consecutiveFailures: WATCHDOG_DEFAULTS.downThreshold } });
	eq(d.action, "start", "action");
});

check("decide：距上次拉起不足最小间隔 → wait", () => {
	const d = decideWatchdogAction({
		now: T0, engineOk: false,
		state: { consecutiveFailures: 2, lastAttemptAt: T0 - 10000, lastAttemptOk: true, attempts: [{ at: T0 - 10000, ok: true }] }
	});
	eq(d.action, "wait", "action");
});

check("decide：上次失败且退避未到 → wait，并给出 retryAt", () => {
	const lastAttemptAt = T0 - 90000;
	const state = {
		consecutiveFailures: 2, lastAttemptAt, lastAttemptOk: false,
		attempts: [
			{ at: lastAttemptAt - 300000, ok: false },
			{ at: lastAttemptAt - 120000, ok: false },
			{ at: lastAttemptAt, ok: false }
		]
	};
	const d = decideWatchdogAction({ now: T0, engineOk: false, state });
	eq(d.action, "wait", "action");
	const expectedRetry = lastAttemptAt + WATCHDOG_DEFAULTS.backoffMs[2];
	eq(d.retryAt, expectedRetry, "retryAt（第 3 次失败 → 120s 档）");
});

check("decide：最近 1 小时尝试次数达上限 → rate-limited", () => {
	const attempts = Array.from({ length: WATCHDOG_DEFAULTS.maxPerHour }, (_, i) => ({ at: T0 - 60000 * (i + 1), ok: false }));
	const state = { consecutiveFailures: 2, lastAttemptAt: T0 - 60000, lastAttemptOk: false, attempts };
	const d = decideWatchdogAction({ now: T0, engineOk: false, state });
	eq(d.action, "rate-limited", "action");
});

// ── ④ 尝试记录 ───────────────────────────────────────────────────────────────
check("applyStartAttempt：成功 → autoRestarts+1、lastRestartAt、清空掉线状态", () => {
	let s = applyHealthCheck(emptyWatchdogState(), { now: T0, engineOk: false });
	s = applyHealthCheck(s, { now: T0 + 60000, engineOk: false });
	s = applyStartAttempt(s, { now: T0 + 120000, ok: true });
	eq(s.autoRestarts, 1, "autoRestarts");
	eq(s.lastRestartAt, T0 + 120000, "lastRestartAt");
	eq(s.consecutiveFailures, 0, "失败清零");
	eq(s.downSince, null, "downSince 清空");
	eq(s.lastAttemptOk, true, "lastAttemptOk");
	eq(s.attempts.length, 1, "attempts 记一条");
});

check("applyStartAttempt：失败 → lastError 落盘、lastAttemptOk=false", () => {
	const s = applyStartAttempt(emptyWatchdogState(), { now: T0, ok: false, error: "端口被占用" });
	eq(s.lastAttemptOk, false, "lastAttemptOk");
	eq(s.lastError, "端口被占用", "lastError");
	eq(s.autoRestarts, 0, "不累加");
});

check("consecutiveAttemptFailures / attemptsInWindow", () => {
	let s = emptyWatchdogState();
	s = applyStartAttempt(s, { now: T0 - 30000, ok: false, error: "a" });
	s = applyStartAttempt(s, { now: T0 - 20000, ok: true });
	eq(consecutiveAttemptFailures(s), 0, "末尾成功 → 0");
	s = applyStartAttempt(s, { now: T0 - 10000, ok: false, error: "b" });
	eq(consecutiveAttemptFailures(s), 1, "末尾失败 → 1");
	eq(attemptsInWindow(s, { now: T0, windowMs: 60000 }), 3, "1 分钟内 3 条");
	eq(attemptsInWindow(s, { now: T0 + 120000, windowMs: 60000 }), 0, "窗口外 0 条");
});

// ── ⑤ 身份判据 ───────────────────────────────────────────────────────────────
check("isOwnLauncherOwner：pid 对得上 + node → true；其余组合 false", () => {
	eq(isOwnLauncherOwner({ owner: 100, recordedPid: 100, image: "node.exe" }), true, "标准");
	eq(isOwnLauncherOwner({ owner: 100, recordedPid: 101, image: "node.exe" }), false, "pid 不同");
	eq(isOwnLauncherOwner({ owner: 100, recordedPid: 100, image: "explorer.exe" }), false, "非 node");
	eq(isOwnLauncherOwner({ owner: null, recordedPid: 100, image: "node.exe" }), false, "无 owner");
	eq(isOwnLauncherOwner({ owner: 100, recordedPid: null, image: "node.exe" }), false, "无记录 pid");
});

check("isAdoptableEngineTarget：标准 dsh web 命令行 → 可收养", () => {
	const line = `"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\x\\AppData\\Roaming\\npm\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js" web --port 3080 --no-open`;
	eq(isAdoptableEngineTarget({ owner: 200, recordedPid: 100, recordedPidAlive: false, image: "node.exe", commandLine: line, port: 3080 }), true, "lib/bin.js web");
	const plain = `node.exe dsh web --port 3080`;
	eq(isAdoptableEngineTarget({ owner: 200, recordedPid: 100, recordedPidAlive: false, image: "node.exe", commandLine: plain, port: 3080 }), true, "dsh web");
});

check("isAdoptableEngineTarget：端口不符 / 不是 web / 旧 pid 还活着 / 非 node → 拒绝", () => {
	const line = `node.exe dsh web --port 3080`;
	const base = { owner: 200, recordedPid: 100, recordedPidAlive: false, image: "node.exe", commandLine: line, port: 3080 };
	eq(isAdoptableEngineTarget({ ...base, port: 3081 }), false, "端口不符");
	eq(isAdoptableEngineTarget({ ...base, commandLine: `node.exe dsh rescue --from-default-profile web --port 3080` }), false, "不是 web 子命令");
	eq(isAdoptableEngineTarget({ ...base, recordedPidAlive: true }), false, "旧 pid 还活着");
	eq(isAdoptableEngineTarget({ ...base, image: "powershell.exe" }), false, "非 node");
	eq(isAdoptableEngineTarget({ ...base, commandLine: "" }), false, "读不到命令行");
});

check("isDshWebCommandLine（1.3.0 0.3 无 PID 文件认领）：0.2/0.3 两种 node 形状 + 端口严格 → 认，其余拒", () => {
	// 0.3.0-rc.5 真机：cmd.exe → node …\\dsh\\lib\\bin.js web --port 3080 --no-open（端口主人是 node 子进程）
	const real03 = `"node" "C:\\Users\\Nonentity303\\AppData\\Roaming\\npm\\\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js" web --port 3080 --no-open`;
	eq(isDshWebCommandLine(real03, 3080), true, "0.3 真机命令行形状");
	eq(isDshWebCommandLine(real03, 3081), false, "端口不符拒绝");
	eq(isDshWebCommandLine(`node.exe dsh web --port 3080`, 3080), true, "dsh web 简写");
	// 1.3.0 真机（2026-12-24 16:40）：用户手动 `dsh web` 默认 3080、没带 --port（pid 17468）；
	// 端口主人由 portOwnerProbe 独立证实，命令行是 dsh web 且没标别的端口 → 必须认（否则 PID 文件永远陈旧，重启被拒）
	eq(isDshWebCommandLine(`"node" "C:\\Users\\x\\AppData\\Roaming\\npm\\\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js" web`, 3080), true, "无 --port 的 dsh web（默认端口）应认");
	eq(isDshWebCommandLine(`node.exe dsh web`, 3080), true, "dsh web 简写无 --port 也应认（端口已由端口探测证实）");
	eq(isDshWebCommandLine(`node.exe dsh web --port 3081`, 3080), false, "显式标了别的端口 → 拒绝");
	eq(isDshWebCommandLine(`node.exe something web --port 3080`, 3080), false, "非 dsh 命令拒绝");
	eq(isDshWebCommandLine("", 3080), false, "空命令行拒绝");
});

// ── ⑥ 状态摘要 ───────────────────────────────────────────────────────────────
check("watchdogStatus：摘要字段齐全且不泄露路径", () => {
	let s = applyHealthCheck(emptyWatchdogState(), { now: T0, engineOk: false });
	s = applyStartAttempt(s, { now: T0 + 60000, ok: false, error: "x" });
	const summary = watchdogStatus(s, { now: T0 + 120000, intent: { action: "start", at: iso(T0) } });
	eq(summary.enabled, true, "enabled");
	eq(summary.intent, "start", "intent");
	eq(summary.consecutiveFailures, 1, "consecutiveFailures");
	eq(summary.autoRestarts, 0, "autoRestarts");
	assert(typeof summary.lastDecision === "string" && summary.lastDecision.length > 0, "lastDecision");
	assert(!JSON.stringify(summary).includes("C:\\"), "摘要里不应出现路径");
});

// ── 汇总 ─────────────────────────────────────────────────────────────────────
const failed = results.filter((r) => !r.ok);
for (const r of results) {
	const mark = r.ok ? "ok  " : "FAIL";
	console.log(`[${mark}] ${r.name}${r.ok && r.detail ? `（${r.detail}）` : ""}${r.ok ? "" : `\n        ${r.detail}`}`);
}
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exitCode = failed.length === 0 ? 0 : 1;
