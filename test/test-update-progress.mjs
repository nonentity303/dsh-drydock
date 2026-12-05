#!/usr/bin/env node
/**
 * test-update-progress.mjs — 更新进度状态机（`lib/update-progress.mjs`）的离线契约测试。
 *
 * 钉住的契约（全部用注入的假 now 时钟驱动，**不依赖真实时间、不起网络**）：
 *   ① 全生命周期 idle→running→advance×n→done：snapshot 各字段（total/done/current/时间戳/summary）正确；
 *   ② 同一包重复 advance 只留最新一条记录（顺序不变、done 不涨）；
 *   ③ begin 重开一轮：清空上一轮全部痕迹（items/summary/reason/finishedAt），startedAt 换新；
 *   ④ 非 running 状态下 advance 返回 false 且不改状态（idle 前、done 后、failed 后各验一遍）；
 *   ⑤ fail 路径：state=failed + reason + finishedAt，已收到的 items 保留、current 清空；
 *   ⑥ reset 从任何状态回 idle 并清空一切；
 *   ⑦ 空更新 begin(0, []) → finish() 不炸（total=0、done=0、summary=null）；
 *   ⑧ snapshot 防御性拷贝：改 items 数组 / 元素字段 / 顶层字段不影响后续 snapshot；
 *   ⑨ 时间戳来自注入的 now（ISO 字符串、逐毫秒可断言）；
 *   ⑩ finish/fail 非 running 返回 false；advance 成功返回 true；status/message 非字符串归一化。
 *
 * 用法：node test/test-update-progress.mjs
 * 退出码：0 = 全绿；1 = 有 FAIL。
 */
import { createUpdateProgress } from "../lib/update-progress.mjs";

// ---------------------------------------------------------------- 测试脚手架

const results = [];
async function check(name, fn) {
	try {
		await fn();
		results.push({ name, ok: true });
	} catch (error) {
		results.push({ name, ok: false, detail: error instanceof Error ? error.message : String(error) });
	}
}
const assert = (condition, message) => {
	if (!condition) throw new Error(message);
};
const eq = (actual, expected, label) => {
	const a = JSON.stringify(actual);
	const b = JSON.stringify(expected);
	if (a !== b) throw new Error(label + "：期望 " + b + "，实际 " + a);
};

/**
 * 假时钟：从固定起点（2026-12-05T03:00:00.000Z）开始，每次 advance() 前进一格（默认 1s）。
 * `tick()` 只看表不拨针，`next()` 拨针后返回当前 ISO —— 测试里时间完全可控。
 */
function createClock({ startIso = "2026-12-05T03:00:00.000Z", stepMs = 1000 } = {}) {
	const start = Date.parse(startIso);
	let tick = 0;
	const now = () => new Date(start + tick * stepMs);
	now.tickIso = () => now().toISOString();
	now.nextIso = () => {
		tick += 1;
		return now().toISOString();
	};
	return now;
}

/** 新建一个「挂好假时钟」的状态机。 */
function makeProgress(clockOptions) {
	const now = createClock(clockOptions);
	const progress = createUpdateProgress({ now });
	return { progress, now };
}

// ---------------------------------------------------------------- ① 全生命周期

await check("全生命周期 idle→running→advance×2→done：字段与类型正确", async () => {
	const { progress, now } = makeProgress();
	const idle = progress.snapshot();
	eq(idle.state, "idle", "初始 state");
	eq(idle, {
		state: "idle", total: 0, done: 0, current: null, items: [],
		summary: null, reason: null, startedAt: null, finishedAt: null
	}, "初始 snapshot 应为全空契约形状");

	eq(progress.begin(2, ["pkg-a", "pkg-b"]), true, "begin 返回 true");
	const running = progress.snapshot();
	eq(running.state, "running", "begin 后 state");
	eq(running.total, 2, "total");
	eq(running.done, 0, "begin 后 done=0");
	eq(running.current, null, "begin 后 current=null");
	eq(running.startedAt, now.tickIso(), "startedAt = begin 时刻");
	eq(running.finishedAt, null, "finishedAt=null");
	eq(running.items, [], "begin 后 items 空");
	assert(running.summary === null && running.reason === null, "summary/reason 应为 null");

	eq(progress.advance("pkg-a", { status: "updated", message: "已装 1.1.6" }), true, "advance 返回 true");
	const mid = progress.snapshot();
	eq(mid.done, 1, "第一个包后 done=1");
	eq(mid.current, "pkg-a", "current=最近 advance 的包名");
	eq(mid.items, [{ packageName: "pkg-a", status: "updated", message: "已装 1.1.6" }], "items 记录");
	eq(mid.state, "running", "仍是 running");

	now.nextIso(); // 拨一格钟再 advance 第二个包
	eq(progress.advance("pkg-b", { status: "up-to-date", message: "无需更新" }), true, "advance 返回 true");

	eq(progress.finish("2 个包处理完毕"), true, "finish 返回 true");
	const done = progress.snapshot();
	eq(done.state, "done", "finish 后 state");
	eq(done.total, 2, "total");
	eq(done.done, 2, "done=2");
	eq(done.current, null, "done 后 current 应为 null");
	eq(done.summary, "2 个包处理完毕", "summary");
	eq(done.reason, null, "reason 应为 null");
	eq(done.startedAt, "2026-12-05T03:00:00.000Z", "startedAt 保持 begin 时刻");
	eq(done.finishedAt, now.tickIso(), "finishedAt = finish 时刻");
	eq(done.items.map((item) => item.packageName), ["pkg-a", "pkg-b"], "items 按首次出现顺序");
});

// ---------------------------------------------------------------- ② 重复 advance

await check("同一包重复 advance 只留最新状态", async () => {
	const { progress } = makeProgress();
	progress.begin(2, ["pkg-a", "pkg-b"]);
	eq(progress.advance("pkg-a", { status: "failed", message: "第一次失败了" }), true, "第一次 advance");
	eq(progress.advance("pkg-a", { status: "updated", message: "重试成功" }), true, "第二次 advance");
	const snap = progress.snapshot();
	eq(snap.done, 1, "去重后 done=1");
	eq(snap.items, [{ packageName: "pkg-a", status: "updated", message: "重试成功" }], "只留最新一条");
	eq(snap.current, "pkg-a", "current 仍指向该包");
});

// ---------------------------------------------------------------- ③ begin 重开

await check("begin 重开一轮：清空上一轮全部痕迹", async () => {
	const { progress, now } = makeProgress();
	progress.begin(2, ["pkg-a"]);
	progress.advance("pkg-a", { status: "updated", message: "旧一轮" });
	progress.finish("旧一轮完成");
	assert(progress.snapshot().state === "done", "前置：上一轮应为 done");

	now.nextIso(); // 拨钟，让新一轮的 startedAt 可区分
	eq(progress.begin(1, ["pkg-c"]), true, "done 状态下重开");
	const fresh = progress.snapshot();
	eq(fresh.state, "running", "重开后 state=running");
	eq(fresh.total, 1, "total 换新");
	eq(fresh.items, [], "items 清空");
	eq(fresh.summary, null, "summary 清空");
	eq(fresh.reason, null, "reason 清空");
	eq(fresh.finishedAt, null, "finishedAt 清空");
	eq(fresh.startedAt, now.tickIso(), "startedAt = 重开时刻");
	eq(fresh.done, 0, "done=0");

	// running 状态下重复 begin 同样是「重开」
	progress.advance("pkg-c", { status: "need-download", message: "需要下载" });
	progress.begin(3, ["x", "y", "z"]);
	const again = progress.snapshot();
	eq(again.state, "running", "running 下重复 begin 仍 running");
	eq(again.items, [], "running 下重复 begin 也清空 items");
	eq(again.total, 3, "total 换新");
});

// ---------------------------------------------------------------- ④ 非 running 下 advance

await check("非 running 状态 advance 返回 false 且不改状态", async () => {
	const { progress } = makeProgress();
	// ④-a idle 下
	eq(progress.advance("pkg-a", { status: "updated", message: "不该记上" }), false, "idle 下 advance=false");
	eq(progress.snapshot().items, [], "idle 下不应记录");
	// ④-b done 后
	progress.begin(1, ["pkg-a"]);
	progress.advance("pkg-a", { status: "updated", message: "ok" });
	progress.finish("完成");
	const doneSnap = progress.snapshot();
	eq(progress.advance("pkg-b", { status: "updated", message: "不该记上" }), false, "done 后 advance=false");
	eq(progress.snapshot(), doneSnap, "done 后 snapshot 不变");
	// ④-c failed 后
	progress.begin(1, ["pkg-a"]);
	progress.fail("炸了");
	const failedSnap = progress.snapshot();
	eq(progress.advance("pkg-b", { status: "updated", message: "不该记上" }), false, "failed 后 advance=false");
	eq(progress.snapshot(), failedSnap, "failed 后 snapshot 不变");
});

// ---------------------------------------------------------------- ⑤ fail 路径

await check("fail 路径：state=failed + reason + finishedAt，items 保留", async () => {
	const { progress, now } = makeProgress();
	progress.begin(2, ["pkg-a", "pkg-b"]);
	progress.advance("pkg-a", { status: "network-error", message: "registry 不可达" });
	now.nextIso();
	eq(progress.fail("第 1/2 个包失败，整轮中止"), true, "fail 返回 true");
	const snap = progress.snapshot();
	eq(snap.state, "failed", "state=failed");
	eq(snap.reason, "第 1/2 个包失败，整轮中止", "reason");
	eq(snap.finishedAt, now.tickIso(), "finishedAt = fail 时刻");
	eq(snap.startedAt, "2026-12-05T03:00:00.000Z", "startedAt 保持 begin 时刻");
	eq(snap.current, null, "failed 后 current=null");
	eq(snap.summary, null, "summary 应为 null");
	eq(snap.items, [{ packageName: "pkg-a", status: "network-error", message: "registry 不可达" }], "已收到的 items 保留");
	eq(snap.done, 1, "done 保留已出结果数");
	eq(snap.total, 2, "total 不变");
});

// ---------------------------------------------------------------- ⑥ reset

await check("reset 从任何状态回 idle 并清空一切", async () => {
	for (const stage of ["running", "done", "failed"]) {
		const { progress } = makeProgress();
		progress.begin(2, ["pkg-a", "pkg-b"]);
		progress.advance("pkg-a", { status: "updated", message: "ok" });
		if (stage === "done") progress.finish("完成");
		if (stage === "failed") progress.fail("炸了");
		eq(progress.reset(), true, stage + " 下 reset 返回 true");
		eq(progress.snapshot(), {
			state: "idle", total: 0, done: 0, current: null, items: [],
			summary: null, reason: null, startedAt: null, finishedAt: null
		}, stage + " 下 reset 后应为全空 idle");
	}
});

// ---------------------------------------------------------------- ⑦ 空更新

await check("空更新 begin(0, []) → finish() 不炸", async () => {
	const { progress } = makeProgress();
	eq(progress.begin(0, []), true, "begin(0,[])");
	const running = progress.snapshot();
	eq(running.state, "running", "state=running");
	eq(running.total, 0, "total=0");
	eq(running.done, 0, "done=0");
	eq(progress.finish(), true, "finish() 无参");
	const done = progress.snapshot();
	eq(done.state, "done", "state=done");
	eq(done.summary, null, "无 summary 时为 null");
	eq(done.done, 0, "done=0");
	eq(done.finishedAt !== null, true, "finishedAt 已记录");
	// total 非法时退回 names.length / 0
	const p2 = createUpdateProgress();
	p2.begin(Number.NaN, ["a", "b"]);
	eq(p2.snapshot().total, 2, "total 非法时退回 names.length");
	p2.reset();
	p2.begin("不是数字");
	eq(p2.snapshot().total, 0, "无 names 兜底时 total=0");
});

// ---------------------------------------------------------------- ⑧ 防御性拷贝

await check("snapshot 防御性拷贝：改返回值不影响内部状态", async () => {
	const { progress } = makeProgress();
	progress.begin(2, ["pkg-a", "pkg-b"]);
	progress.advance("pkg-a", { status: "updated", message: "ok" });
	const snap = progress.snapshot();
	// 改 items 数组本体
	snap.items.push({ packageName: "pkg-b", status: "failed", message: "伪造" });
	snap.items[0].status = "network-error";
	snap.items[0].message = "伪造";
	snap.items[0].packageName = "pkg-X";
	// 改顶层字段
	snap.state = "failed";
	snap.done = 99;
	snap.total = 99;
	snap.current = "pkg-Z";
	snap.summary = "伪造";
	const again = progress.snapshot();
	eq(again.items, [{ packageName: "pkg-a", status: "updated", message: "ok" }], "items 未被污染");
	eq(again.state, "running", "state 未被污染");
	eq(again.done, 1, "done 未被污染");
	eq(again.total, 2, "total 未被污染");
	eq(again.current, "pkg-a", "current 未被污染");
	eq(again.summary, null, "summary 未被污染");
	// 内部继续推进仍正常（Map 真源没坏）
	progress.advance("pkg-b", { status: "updated", message: "后续正常" });
	progress.finish("收尾");
	const final = progress.snapshot();
	eq(final.state, "done", "内部推进不受外部改动影响");
	eq(final.done, 2, "内部推进正常");
});

// ---------------------------------------------------------------- ⑨ 注入时钟

await check("时间戳来自注入的 now（ISO 字符串、逐毫秒可断言）", async () => {
	const { progress, now } = makeProgress({ startIso: "2027-01-15T08:30:45.123Z", stepMs: 2500 });
	progress.begin(1, ["pkg-a"]);
	eq(progress.snapshot().startedAt, "2027-01-15T08:30:45.123Z", "startedAt = 起点");
	now.nextIso(); // +2500ms
	progress.advance("pkg-a", { status: "updated", message: "ok" });
	now.nextIso(); // 再 +2500ms
	progress.finish("完成");
	const snap = progress.snapshot();
	eq(snap.startedAt, "2027-01-15T08:30:45.123Z", "startedAt 不随后续操作漂移");
	eq(snap.finishedAt, "2027-01-15T08:30:50.123Z", "finishedAt = 两格后");
	// 缺省 now 也能给出可解析的 ISO（不炸即可，具体时刻不断言 —— 不依赖真实时间）
	const bare = createUpdateProgress();
	bare.begin(1, []);
	assert(typeof bare.snapshot().startedAt === "string" && !Number.isNaN(Date.parse(bare.snapshot().startedAt)), "缺省 now 产出合法 ISO");
});

// ---------------------------------------------------------------- ⑩ 返回值与归一化

await check("finish/fail 非 running 返回 false；status/message 非字符串归一化", async () => {
	const { progress } = makeProgress();
	eq(progress.finish(" prematurely"), false, "idle 下 finish=false");
	eq(progress.fail("prematurely"), false, "idle 下 fail=false");
	progress.begin(1, ["pkg-a"]);
	progress.finish("完成");
	eq(progress.finish("again"), false, "done 下 finish=false");
	eq(progress.fail("again"), false, "done 下 fail=false");

	// 非字符串/缺字段归一化为 null（保证 snapshot 类型稳定）
	const p2 = createUpdateProgress();
	p2.begin(2, []);
	eq(p2.advance("pkg-a", null), true, "result=null 不炸");
	eq(p2.advance("pkg-b", { status: 42, message: undefined }), true, "非字符串 status 归一化");
	eq(p2.snapshot().items, [
		{ packageName: "pkg-a", status: null, message: null },
		{ packageName: "pkg-b", status: "42", message: null }
	], "归一化后的 items");
});

// ---------------------------------------------------------------- 汇总

let passed = 0;
let failed = 0;
for (const item of results) {
	if (item.ok) {
		passed++;
		console.log("PASS  " + item.name);
	} else {
		failed++;
		console.log("FAIL  " + item.name + "  |  " + item.detail);
	}
}
console.log("");
console.log("PASS " + passed + " / FAIL " + failed);
if (failed > 0) process.exit(1);
