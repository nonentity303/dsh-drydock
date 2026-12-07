#!/usr/bin/env node
/**
 * test-autostart-heal.mjs — 自启自愈（E2）契约测试（离线；零网络、零真实注册表、零进程、零真实 fs）。
 *
 * 背景：2026-12-07 事故（`dev-docs/drydock-1.2-施工方案.md` §3.7.1 ②③）——
 * `~/.dsh` 被删后 `open-boot-autostart.vbs` 一起消失，而 Run 键仍指向它；旧 `--autostart-status`
 * 只报不修，必须人工 `--install-autostart`。E2 把「要不要修 / 怎么防抖 / 什么时候停手」抽进
 * `lib/autostart-heal.mjs`，由 `--supervise` 每个心跳调用（进程内重建，不 spawn 外部进程）。
 *
 * 本套件用**假注册表事实 + 假时钟 + 假 repair** 钉住这些契约：
 *   ① 三种故障（缺 Run 键 / 缺 .vbs / 锁端口被外人持有）各在 ≤1 个心跳内恢复；
 *   ② 同因 30 分钟防抖；不同原因不互相拖累；
 *   ③ 连续失败 3 次 → stopped + autostart-heal-gaveup，之后不再重试；
 *   ④ 墓碑（autostart.disabled）存在 → **不得复活**；从没装过（无安装标记）→ 不擅自安装；
 *   ⑤ 坏状态收敛、health.log 行格式、shim 目标解析（profile 内/外置两种形态）。
 *
 * 用法：node test/test-autostart-heal.mjs
 * 退出码：0 = 全绿；1 = 有 FAIL。
 */
import {
	AUTOSTART_HEAL_DEFAULTS, checkAutostart, decideHealAction, emptyHealState, formatHealEntry,
	healStatus, normalizeHealState, parseShimTarget, recordHealResult, runHealCycle
} from "../lib/autostart-heal.mjs";

const results = [];
async function check(name, fn) {
	let ok = false;
	let detail = "";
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

const T0 = Date.UTC(2026, 11, 7, 12, 0, 0); // 假时钟：2026-12-07T12:00:00Z
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const REASONS = ["run-key-missing", "shim-missing", "open-boot-missing", "lock-port-foreign"];
/** 三种故障的探针现场（其余两项健康）。 */
const BROKEN = {
	"run-key-missing": { runValue: null, shimPath: null, shimExists: false, shimTarget: null, openBootPath: null, openBootExists: false, lockPort: 4081, lockOwner: 4242, selfPid: 4242 },
	"shim-missing": { runValue: "\"wscript.exe\" //nologo \"C:\\p\\open-boot-autostart.vbs\"", shimPath: "C:\\p\\open-boot-autostart.vbs", shimExists: false, shimTarget: null, openBootPath: null, openBootExists: false, lockPort: 4081, lockOwner: 4242, selfPid: 4242 },
	"open-boot-missing": { runValue: "\"wscript.exe\" //nologo \"C:\\p\\open-boot-autostart.vbs\"", shimPath: "C:\\p\\open-boot-autostart.vbs", shimExists: true, shimTarget: { kind: "relative", value: "\\node_modules\\dsh-drydock\\bin\\open-boot.mjs" }, openBootPath: "C:\\p\\node_modules\\dsh-drydock\\bin\\open-boot.mjs", openBootExists: false, lockPort: 4081, lockOwner: 4242, selfPid: 4242 },
	"lock-port-foreign": { runValue: "\"wscript.exe\" //nologo \"C:\\p\\open-boot-autostart.vbs\"", shimPath: "C:\\p\\open-boot-autostart.vbs", shimExists: true, shimTarget: { kind: "relative", value: "\\node_modules\\dsh-drydock\\bin\\open-boot.mjs" }, openBootPath: "C:\\p\\node_modules\\dsh-drydock\\bin\\open-boot.mjs", openBootExists: true, lockPort: 4081, lockOwner: 999999, selfPid: 4242 }
};
const HEALTHY = {
	runValue: "\"wscript.exe\" //nologo \"C:\\p\\open-boot-autostart.vbs\"",
	shimPath: "C:\\p\\open-boot-autostart.vbs",
	shimExists: true,
	shimTarget: { kind: "relative", value: "\\node_modules\\dsh-drydock\\bin\\open-boot.mjs" },
	openBootPath: "C:\\p\\node_modules\\dsh-drydock\\bin\\open-boot.mjs",
	openBootExists: true,
	lockPort: 4081,
	lockOwner: 4242,
	selfPid: 4242
};
const reasonSet = (check) => check.failures.map((item) => item.reason);

// ── ① 包装脚本目标解析（profile 内 / 外置 / 绝对 / 垃圾）─────────────────────────
await check("parseShimTarget：profile 内形态（base & \\node_modules\\dsh-drydock\\bin\\open-boot.mjs）", () => {
	const text = "base   = fso.GetParentFolderName(WScript.ScriptFullName)\r\nscript = base & \"\\node_modules\\dsh-drydock\\bin\\open-boot.mjs\"\r\n";
	eq(parseShimTarget(text), { kind: "relative", value: "\\node_modules\\dsh-drydock\\bin\\open-boot.mjs" }, "解析结果");
});
await check("parseShimTarget：外置形态（base & \\bin\\open-boot.mjs）", () => {
	const target = parseShimTarget("script = base & \"\\bin\\open-boot.mjs\"");
	eq(target, { kind: "relative", value: "\\bin\\open-boot.mjs" }, "解析结果");
});
await check("parseShimTarget：绝对路径形态 + 非 open-boot.mjs / 空文本 → null", () => {
	eq(parseShimTarget("script = \"C:\\tools\\open-boot.mjs\""), { kind: "absolute", value: "C:\\tools\\open-boot.mjs" }, "绝对路径");
	assert(parseShimTarget("script = \"C:\\tools\\other.mjs\"") === null, "非 open-boot.mjs 必须返回 null");
	assert(parseShimTarget("") === null && parseShimTarget(null) === null, "空/非字符串必须返回 null");
});

// ── ② 三项校验 ───────────────────────────────────────────────────────────────
await check("checkAutostart：三项全过 → ok=true、failures=[]、锁端口归属=self", () => {
	const check = checkAutostart(HEALTHY);
	eq(check.failures, [], "failures");
	assert(check.ok === true, "ok 应为 true");
	eq(check.checks.lockPort.state, "self", "锁端口状态");
	eq(check.checks.runKey.state, "ok", "Run 键状态");
	eq(check.checks.shim.state, "ok", "shim 状态");
});
await check("checkAutostart：缺 Run 键 → run-key-missing（且不再报 shim 故障）", () => {
	const check = checkAutostart(BROKEN["run-key-missing"]);
	eq(reasonSet(check), ["run-key-missing"], "失败原因");
	eq(check.checks.shim.state, "skipped", "shim 应标 skipped");
});
await check("checkAutostart：.vbs 不存在 → shim-missing", () => {
	const check = checkAutostart(BROKEN["shim-missing"]);
	eq(reasonSet(check), ["shim-missing"], "失败原因");
});
await check("checkAutostart：.vbs 在但 open-boot.mjs 不存在 → open-boot-missing；解析不出 → shim-unresolvable", () => {
	eq(reasonSet(checkAutostart(BROKEN["open-boot-missing"])), ["open-boot-missing"], "open-boot 缺失");
	const unresolvable = checkAutostart({ ...HEALTHY, shimTarget: null });
	eq(reasonSet(unresolvable), ["shim-unresolvable"], "解析不出");
});
await check("checkAutostart：锁端口被外人持有 → lock-port-foreign；探测不可用(null) → 不算失败（读不到≠不是自己）", () => {
	eq(reasonSet(checkAutostart(BROKEN["lock-port-foreign"])), ["lock-port-foreign"], "外人持有");
	const unknown = checkAutostart({ ...HEALTHY, lockOwner: null });
	assert(unknown.ok === true, "lockOwner=null 时不应判失败");
	eq(unknown.checks.lockPort.state, "unknown", "锁端口应标 unknown");
});

// ── ③ 判定：墓碑 / 未安装 / 健康 / 防抖 ───────────────────────────────────────
const failuresOf = (key) => checkAutostart(BROKEN[key]).failures;
await check("decideHealAction：墓碑存在 → 即使有故障也 skip（tombstoned，不得复活）", () => {
	const decision = decideHealAction({ now: T0, state: emptyHealState(), failures: failuresOf("shim-missing"), tombstoned: true, installed: true });
	eq(decision.action, "skip", "action");
	eq(decision.reason, "tombstoned", "reason");
});
await check("decideHealAction：从没装过（installed=false）→ skip（不擅自替用户装自启）", () => {
	const decision = decideHealAction({ now: T0, state: emptyHealState(), failures: failuresOf("run-key-missing"), tombstoned: false, installed: false });
	eq(decision.action, "skip", "action");
	eq(decision.reason, "not-installed", "reason");
});
await check("decideHealAction：三项健康 → none；同因 30 分钟内 → debounced，30 分钟后 → repair", () => {
	eq(decideHealAction({ now: T0, state: emptyHealState(), failures: [], installed: true }).action, "none", "健康");
	const state = recordHealResult(emptyHealState(), { now: T0, reason: "shim-missing", ok: true, oldValue: "old", newValue: "new" });
	const soon = decideHealAction({ now: T0 + 10 * MIN, state, failures: failuresOf("shim-missing"), installed: true });
	eq(soon.action, "skip", "10 分钟");
	eq(soon.reason, "debounced", "10 分钟 reason");
	const later = decideHealAction({ now: T0 + 31 * MIN, state, failures: failuresOf("shim-missing"), installed: true });
	eq(later.action, "repair", "31 分钟");
	// 不同原因不被别的原因的防抖拖累
	const other = decideHealAction({ now: T0 + 1 * MIN, state, failures: failuresOf("lock-port-foreign"), installed: true });
	eq(other.action, "repair", "不同原因应立即可修");
});

// ── ④ 三种故障各 ≤1 个心跳恢复 ───────────────────────────────────────────────
for (const reason of ["run-key-missing", "shim-missing", "open-boot-missing", "lock-port-foreign"]) {
	await check(`runHealCycle：${reason} → 1 个心跳内 autostart-repaired（进程内 repair，不 spawn 外部进程）`, async () => {
		let repaired = 0;
		const first = await runHealCycle({
			now: T0, state: emptyHealState(), probes: BROKEN[reason], installed: true, tombstoned: false,
			repair: () => { repaired += 1; return { ok: true, newValue: "rebuilt" }; }
		});
		eq(first.action, "repair", "action");
		assert(first.repaired === true, "应修复成功");
		eq(repaired, 1, "repair 调用次数");
		assert(first.entries.length === 1 && first.entries[0].includes("autostart-repaired"), `health.log 行应含 autostart-repaired：${first.entries[0]}`);
		assert(first.entries[0].includes(`reason=${reason}`), "行里应含原因");
		assert(first.state.consecutiveFailures === 0, "成功后连续失败应清零");
		// 第二拍：探针恢复健康 → 不再修
		const second = await runHealCycle({ now: T0 + MIN, state: first.state, probes: HEALTHY, installed: true, repair: () => { repaired += 1; return { ok: true }; } });
		eq(second.action, "none", "第二拍 action");
		eq(repaired, 1, "第二拍不应再修");
	});
}

// ── ⑤ 连续失败 3 次 → stopped + gaveup ──────────────────────────────────────
await check("runHealCycle：连续失败 3 次 → stopped + autostart-heal-gaveup，之后不再重试（告警只一次）", async () => {
	let state = emptyHealState();
	let calls = 0;
	const entries = [];
	for (let i = 0; i < 3; i++) {
		const cycle = await runHealCycle({
			now: T0 + i * 31 * MIN, state, probes: BROKEN["shim-missing"], installed: true,
			repair: () => { calls += 1; return { ok: false, message: "reg add 被安全策略拦截" }; }
		});
		state = cycle.state;
		entries.push(...cycle.entries);
	}
	eq(calls, 3, "repair 调用次数");
	assert(state.stopped === true, "3 次失败后应 stopped");
	eq(state.consecutiveFailures, 3, "连续失败计数");
	assert(entries.some((line) => line.includes("autostart-heal-failed")), "应有失败行");
	assert(entries.some((line) => line.includes("autostart-heal-gaveup")), "应有放弃告警行");
	const after = await runHealCycle({ now: T0 + 10 * HOUR, state, probes: BROKEN["shim-missing"], installed: true, repair: () => { calls += 1; return { ok: true }; } });
	eq(after.action, "stopped", "停止后 action");
	eq(calls, 3, "停止后不得再调用 repair");
});

// ── ⑥ 墓碑不复活（自愈侧）+ 卸载后不再复活 ──────────────────────────────────
await check("runHealCycle：墓碑存在 → skip + repair 不被调用（--uninstall-autostart 后不被自愈复活）", async () => {
	let calls = 0;
	const cycle = await runHealCycle({
		now: T0, state: emptyHealState(), probes: BROKEN["shim-missing"], installed: true, tombstoned: true,
		repair: () => { calls += 1; return { ok: true }; }
	});
	eq(cycle.action, "skip", "action");
	eq(cycle.reason, "tombstoned", "reason");
	eq(calls, 0, "repair 调用次数");
	eq(cycle.entries, [], "墓碑场景不写 health.log");
	// 卸载后墓碑仍在 + 没有安装标记（installed=false）→ 也不复活
	const both = await runHealCycle({ now: T0, state: emptyHealState(), probes: BROKEN["run-key-missing"], installed: false, tombstoned: true, repair: () => { calls += 1; return { ok: true }; } });
	eq(both.action, "skip", "双保险 action");
	eq(calls, 0, "双保险 repair 调用次数");
});

// ── ⑦ 状态收敛 / 日志行 / 只读摘要 ──────────────────────────────────────────
await check("normalizeHealState：坏数据/旧字段 → 安全缺省；attempts 只保留末尾 N 条", () => {
	const empty = normalizeHealState(null);
	eq(empty, emptyHealState(), "null → empty");
	const dirty = normalizeHealState({
		consecutiveFailures: -2, stopped: "yes", gaveUpAt: "x", lastAttemptAt: "y",
		attempts: [{ at: 1, ok: true, reason: "shim-missing" }, { at: 2, ok: "no" }, { at: 3, ok: false, reason: "" }, "junk"]
	});
	eq(dirty.consecutiveFailures, 0, "consecutiveFailures");
	eq(dirty.stopped, false, "stopped");
	eq(dirty.gaveUpAt, null, "gaveUpAt");
	eq(dirty.attempts.length, 1, "attempts 只留合法项");
	eq(dirty.attempts[0].reason, "shim-missing", "attempts 内容");
	const capped = normalizeHealState({ attempts: Array.from({ length: 25 }, (_, i) => ({ at: i, ok: i % 2 === 0, reason: "x" })) }, { maxAttempts: 20 });
	eq(capped.attempts.length, 20, "上限");
	eq(capped.attempts[0].at, 5, "保留末尾");
});
await check("recordHealResult：成功清零连续失败；失败累加且不改入参（纯函数）", () => {
	const before = normalizeHealState({ consecutiveFailures: 2 });
	const failed = recordHealResult(before, { now: T0, reason: "shim-missing", ok: false, error: "EPERM" });
	eq(failed.consecutiveFailures, 3, "失败后计数");
	assert(failed.stopped === true, "达到 3 次应 stopped");
	eq(before.consecutiveFailures, 2, "入参不该被改");
	const ok = recordHealResult(failed, { now: T0 + 1, reason: "shim-missing", ok: true, newValue: "x" });
	eq(ok.consecutiveFailures, 0, "成功后清零");
});
await check("formatHealEntry：三种行都带 ISO 时间戳与关键字（health.log 7 天轮转依赖行首时间）", () => {
	const repaired = formatHealEntry({ at: T0, kind: "repaired", reason: "shim-missing", oldValue: "\"a.vbs\"", newValue: "\"b.vbs\"" });
	assert(new RegExp(`^${new Date(T0).toISOString()} autostart-repaired reason=shim-missing old=`).test(repaired), `repaired 行格式：${repaired}`);
	const failed = formatHealEntry({ at: T0, kind: "failed", reason: "run-key-missing", oldValue: null, error: "reg add exit 1" });
	assert(failed.includes("autostart-heal-failed") && failed.includes("error=reg add exit 1") && failed.includes("old=-"), `failed 行格式：${failed}`);
	const gaveup = formatHealEntry({ at: T0, kind: "gaveup", reason: "shim-missing", attempts: 3 });
	assert(gaveup.includes("autostart-heal-gaveup") && gaveup.includes("attempts=3"), `gaveup 行格式：${gaveup}`);
	// 单行：不把换行/制表符带进 health.log
	const dirty = formatHealEntry({ at: T0, kind: "failed", reason: "shim-missing", error: "a\nb\tc" });
	assert(!/[\r\n\t]/.test(dirty), "日志行不得含换行/制表符");
});
await check("healStatus：只读摘要（stopped / 连续失败 / 最近一次原因），不改状态", () => {
	const state = recordHealResult(emptyHealState(), { now: T0, reason: "open-boot-missing", ok: false, error: "x" });
	const summary = healStatus(state, { now: T0 + 1000 });
	eq(summary.stopped, false, "stopped");
	eq(summary.consecutiveFailures, 1, "consecutiveFailures");
	eq(summary.lastReason, "open-boot-missing", "lastReason");
	eq(summary.attempts, 1, "attempts");
	eq(AUTOSTART_HEAL_DEFAULTS.debounceMs, 30 * MIN, "默认防抖 30 分钟");
	eq(AUTOSTART_HEAL_DEFAULTS.maxConsecutiveFailures, 3, "默认连续失败上限 3");
});

// ── 汇总 ────────────────────────────────────────────────────────────────────
const failed = results.filter((item) => !item.ok);
for (const item of results) {
	console.log(`${item.ok ? "✔" : "✘"} ${item.name}${item.detail && !item.ok ? `\n     ${String(item.detail).slice(0, 400)}` : ""}`);
}
console.log(`\n${results.length - failed.length}/${results.length} 通过${failed.length > 0 ? `，${failed.length} 个失败` : ""}`);
process.exitCode = failed.length === 0 ? 0 : 1;
