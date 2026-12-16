#!/usr/bin/env node
/**
 * test-active-turn.mjs — 活跃 turn 探测（`lib/active-turn.mjs`，drydock 1.2.0 · B2）的契约测试。
 *
 * 为什么要单测：这是**停引擎前唯一的刹车**。判错了两个方向都致命：
 *   · 把「有人在跑 turn」判成 idle → 自更新打断用户正在等的结果（ankh-guard 明令拦截的事故）；
 *   · 读不到就猜 idle → 同样是打断；所以 `unknown` 必须**不等于** idle（fail-closed）。
 *
 * 覆盖：
 *   ① foldTurnEvents：与引擎 turnBoundary 投影同口径（turn/start 开、turn/end 关）
 *   ② fixture 会话日志（真实 zstd 多帧，`session.v4.jsonl.zstd`）→ active / idle
 *   ③ 目录不存在 → unknown（不是 idle）
 *   ④ 缺 zstd 解压能力 → unknown（不是 idle）
 *   ⑤ 坏帧 / 读失败 → unknown（fail-closed）
 *   ⑥ 注入的只读 provider 优先；provider 抛错时回落到会话流
 *   ⑦ 过期未闭合 turn（本机真实数据里大量存在）→ 非活跃，但 reason 写明窗口
 *   ⑧ formatTurnState 人话：active / unknown 都给 --force-restart 出路
 *
 * 每个用例用**独立的 sessionsRoot**（`<TMP>/<用例名>`），互不污染。
 * 用法：node test/test-active-turn.mjs
 * 退出码：0 = 全绿；1 = 有 FAIL。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import zlib from "node:zlib";
import { formatTurnState, decodeSessionLog, detectActiveTurns, foldTurnEvents, parseSessionLogText, scanZstdFrames } from "../lib/active-turn.mjs";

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
function eq(actual, expected, label) {
	if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${label}：期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
}

const TMP = mkdtempSync(join(tmpdir(), "drydock-active-turn-"));
process.on("exit", () => {
	try {
		rmSync(TMP, { recursive: true, force: true });
	} catch {
		/* 清理失败不影响结论 */
	}
});

/** 一帧：把一行或多行事件压成一个独立 zstd 帧（真实日志就是「每批一帧」追加的）。 */
function frame(lines) {
	const text = lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n");
	return zlib.zstdCompressSync(Buffer.from(text, "utf8"));
}

/**
 * 建一个隔离的 sessions 根：`<TMP>/<name>/<project>/<sessionId>/session.v4.jsonl.zstd`。
 * @returns {{root: string, sessionDir: string}}
 */
function makeSession({ name, project = "--E-harness--", id = "session-fixture-1", batches = [], rawBuffer = null, tailBytes = null }) {
	const root = join(TMP, name);
	const sessionDir = join(root, project, id);
	mkdirSync(sessionDir, { recursive: true });
	const file = join(sessionDir, "session.v4.jsonl.zstd");
	if (rawBuffer !== null) {
		writeFileSync(file, rawBuffer);
		return { root, sessionDir };
	}
	const chunks = [frame([{ type: "session", version: 4, id, createdAt: "2026-12-06T00:00:00.000Z", cwd: "E:\\harness" }])];
	for (const batch of batches) chunks.push(frame(batch));
	if (tailBytes !== null) chunks.push(tailBytes);
	writeFileSync(file, Buffer.concat(chunks));
	return { root, sessionDir };
}
const turnStart = (seq, turn, time) => ({ type: "turn/start", seq, time, data: { turn } });
const turnEnd = (seq, time) => ({ type: "turn/end", seq, time, data: {} });
const stepStart = (seq, time) => ({ type: "step/start", seq, time, data: {} });

// ── ① 事件折叠（纯函数）───────────────────────────────────
await verify("foldTurnEvents：turn/start → openTurnStartSeq=seq；turn/end → null（与引擎投影同口径）", () => {
	const open = foldTurnEvents([turnStart(2, 1, 1000), stepStart(3, 1100), stepStart(4, 1200)]);
	eq([open.openTurnStartSeq, open.lastTurn, open.lastEventAt, open.count], [2, 1, 1200, 3], "未闭合");
	const closed = foldTurnEvents([turnStart(2, 1, 1000), stepStart(3, 1100), turnEnd(4, 1200), turnStart(5, 2, 1300), turnEnd(6, 1400)]);
	eq([closed.openTurnStartSeq, closed.lastTurn, closed.lastEventAt], [null, 2, 1400], "已闭合");
	eq(foldTurnEvents(null).openTurnStartSeq, null, "null 输入不炸");
});

await verify("scanZstdFrames / parseSessionLogText：多帧拼接（zstdDecompressSync 只解第一帧的坑）", () => {
	const buffer = Buffer.concat([
		frame([{ type: "session", version: 4, id: "s-1" }]),
		frame([turnStart(1, 1, 900)]),
		frame([stepStart(2, 1000)])
	]);
	const scanned = scanZstdFrames(buffer);
	eq(scanned.frames.length, 3, "应扫出 3 个完整帧");
	eq(scanned.tornStart, undefined, "没有半帧");
	const decoded = decodeSessionLog(buffer, { suffix: ".jsonl.zstd", zstdDecompress: zlib.zstdDecompressSync });
	eq(decoded.frames, 3, "decodeSessionLog 帧数");
	const { header, events } = parseSessionLogText(decoded.text);
	eq(header?.id, "s-1", "会话头 id");
	eq(events.map((event) => event.seq), [1, 2], "后续帧的事件没丢");
});

// ── ② fixture 会话日志 → active / idle ────────────────────
await verify("fixture 事件流（真实多帧 zstd）：turn 未闭合 → active，带会话 id / 起点 seq / 最近事件时间", async () => {
	const { root } = makeSession({
		name: "active-case",
		id: "session-active",
		batches: [[turnStart(5, 1, 1_000_000)], [stepStart(6, 1_000_100), stepStart(7, 1_000_200)]]
	});
	const now = 1_000_200 + 60_000; // 窗口内
	const result = await detectActiveTurns({ sessionsRoot: root, now: () => now });
	eq([result.state, result.source, result.available], ["active", "sessions", true], "状态");
	eq(result.sessions.length, 1, "活跃会话数");
	eq([result.sessions[0].id, result.sessions[0].openTurnStartSeq, result.sessions[0].lastEventAt], ["session-active", 5, new Date(1_000_200).toISOString()], "会话字段");
	return JSON.stringify(result.sessions[0]);
});

await verify("fixture 事件流：turn/end 之后 → idle（没有进行中的 turn）", async () => {
	const { root } = makeSession({ name: "idle-case", id: "session-idle", batches: [[turnStart(4, 1, 2_000_000)], [turnEnd(5, 2_000_500)]] });
	const result = await detectActiveTurns({ sessionsRoot: root, now: () => 2_000_500 + 30_000 });
	eq([result.state, result.sessions.length, result.available], ["idle", 0, true], "状态");
	if (!String(result.reason ?? "").includes("没有进行中的 turn")) throw new Error(`idle 原因不清楚：${result.reason}`);
});

// ── ③ fail-closed：读不到一律 unknown，绝不 idle ─────────
await verify("sessions 目录不存在 → unknown（available=false，原因写明目录读不到）", async () => {
	const result = await detectActiveTurns({ sessionsRoot: join(TMP, "no-such-sessions"), now: () => 1 });
	eq([result.state, result.available], ["unknown", false], "状态");
	if (!String(result.reason ?? "").includes("会话目录不存在")) throw new Error(`原因不清：${result.reason}`);
});

await verify("缺 zstd 解压能力（旧 Node / 显式声明）→ unknown，不当 idle", async () => {
	const { root } = makeSession({ name: "no-zstd-case", id: "session-nostd", batches: [[turnStart(1, 1, 3_000_000)]] });
	const result = await detectActiveTurns({ sessionsRoot: root, zstdAvailable: false, now: () => 3_000_000 + 1000 });
	eq([result.state, result.available], ["unknown", false], "状态");
	if (!/zstd/i.test(String(result.reason ?? ""))) throw new Error(`原因应提到 zstd：${result.reason}`);
});

await verify("坏帧 / 读失败 → unknown（fail-closed；坏的那个不等于没人用）", async () => {
	const { root } = makeSession({ name: "corrupt-case", project: "--E-harness--", id: "session-corrupt", rawBuffer: Buffer.from("not-a-zstd-frame") });
	const result = await detectActiveTurns({ sessionsRoot: root, now: () => 1 });
	eq([result.state, result.available], ["unknown", false], "坏帧 → unknown");
	if (!/无法确认|解会话日志失败/.test(String(result.reason ?? ""))) throw new Error(`原因不清：${result.reason}`);
});

// ── ④ provider 注入 ──────────────────────────────────────
await verify("注入只读 provider：active 直接采用（source=provider）；provider 抛错时回落到会话流", async () => {
	const { root } = makeSession({ name: "provider-case", id: "session-provider", batches: [[turnEnd(1, 4000)]] });
	const viaProvider = await detectActiveTurns({
		sessionsRoot: root,
		provider: async () => ({ state: "active", sessions: [{ id: "from-rpc", openTurnStartSeq: 9, lastEventAt: null }] }),
		now: () => 1
	});
	eq([viaProvider.state, viaProvider.source, viaProvider.sessions[0]?.id], ["active", "provider", "from-rpc"], "provider 优先");
	const fallback = await detectActiveTurns({
		sessionsRoot: root,
		provider: async () => {
			throw new Error("RPC 未实现");
		},
		now: () => 10_000
	});
	eq([fallback.state, fallback.source], ["idle", "sessions"], "provider 不可用时回落");
	if (!String(fallback.reason ?? "").includes("只读接口抛错")) throw new Error(`应记录 provider 失败原因：${fallback.reason}`);
});

// ── ⑤ 过期未闭合 turn（本机真实数据里大量存在）───────────
await verify("过期未闭合 turn（最后事件早于窗口）→ 非活跃且 reason 说明；窗口内的会话仍判 active", async () => {
	const now = 5_000_000 + 3 * 60 * 60 * 1000; // 3 小时后
	const { root } = makeSession({ name: "stale-case", project: "--E-harness--", id: "session-abandoned", batches: [[turnStart(3, 1, 5_000_000)]] });
	const abandoned = await detectActiveTurns({ sessionsRoot: root, now: () => now });
	eq([abandoned.state, abandoned.sessions.length, abandoned.staleSessions.length], ["idle", 0, 1], "过期按非活跃");
	if (!String(abandoned.reason ?? "").includes("早于")) throw new Error(`reason 应说明过期窗口：${abandoned.reason}`);
	// 同一个 sessions 根下再放一份「窗口内」的活跃会话 → active，且过期的那份单独统计
	makeSession({ name: "stale-case", project: "--E-harness--", id: "session-live", batches: [[turnStart(8, 2, now - 1000), stepStart(9, now - 500)]] });
	const mixed = await detectActiveTurns({ sessionsRoot: root, now: () => now });
	eq([mixed.state, mixed.sessions.length, mixed.staleSessions.length], ["active", 1, 1], "窗口内优先");
});

// ── ⑥ 人话文案 ───────────────────────────────────────────
await verify("formatTurnState：active/unknown 都给 --force-restart 出路；idle 直接放行；force 语气不同", () => {
	const active = formatTurnState({ state: "active", sessions: [{ id: "s-1", openTurnStartSeq: 7, lastEventAt: "2026-12-07T12:00:00.000Z" }] });
	eq(active.code, "active-turn", "active code");
	if (!active.message.includes("s-1") || !active.message.includes("--force-restart")) throw new Error(`active 文案缺会话/出路：${active.message}`);
	const unknown = formatTurnState({ state: "unknown", reason: "会话目录不存在" });
	eq(unknown.code, "turn-unknown", "unknown code");
	if (!unknown.message.includes("fail-closed") || !unknown.message.includes("--force-restart")) throw new Error(`unknown 文案不清：${unknown.message}`);
	eq(formatTurnState({ state: "idle" }).code, "idle", "idle code");
	const forced = formatTurnState({ state: "active", sessions: [] }, { forceRestart: true });
	if (!forced.message.includes("bypass=active-turn") || forced.message.includes("命令：")) throw new Error(`force 语气不对：${forced.message}`);
	return "active / unknown / idle / force 四套文案";
});

// ── 汇总 ──────────────────────────────────────────────────
const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`[${r.ok ? "OK  " : "FAIL"}] ${r.name}${r.detail ? ` — ${r.detail}` : ""}`);
if (failed.length > 0) {
	console.error(`\n${failed.length} 项失败`);
	process.exit(1);
}
console.log(`\nALL ACTIVE-TURN TESTS PASSED (${results.length} checks)`);
