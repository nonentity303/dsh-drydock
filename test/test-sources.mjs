#!/usr/bin/env node
/**
 * test-sources.mjs — 更新源纯函数契约（离线；无网络、无 fs、无引擎）。
 *
 * 收口 1.0.2 审查的两条建议 + 批量更新：
 *   ① 源级 semaphore：GitHub 源最多 2 并发、其它源 8；排队任务在槽位释放后逐个补位；
 *   ② codeload 固定 commit SHA：只有 40 位 SHA 才算不可移动引用；没有 SHA 才退回 tag；
 *   ③ 批量更新分组：同一 registry 源 ≥2 个包才合并，URL 归一（大小写/尾斜杠）后同一组；
 *   ④ GitHub ref 响应解析：lightweight tag 直接用，annotated tag 需要解引用。
 *
 * 用法：node test-sources.mjs
 * 退出码：0 = 全绿；1 = 有 FAIL。
 */
import {
	SOURCE_LIMITS,
	codeloadArchiveUrl,
	groupRegistryInstalls,
	isImmutableRef,
	readAnnotatedTagTarget,
	readGitRefObject,
	resetSourceSlots,
	sourceSlotKey,
	sourceSlotStats,
	sourcesConfirmDigest,
	sourcesNeedingConfirm,
	withSourceSlot
} from "../lib/sources.mjs";

const queued = [];
function check(name, fn) {
	queued.push({ name, fn });
}
const results = [];
const eq = (actual, expected, label) => {
	const a = JSON.stringify(actual);
	const b = JSON.stringify(expected);
	if (a !== b) throw new Error(`${label}：期望 ${b}，实际 ${a}`);
};
const assert = (cond, label) => { if (!cond) throw new Error(label); };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const GITHUB = { type: "github", url: "https://github.com/acme/plugin" };
const REGISTRY = { type: "registry", url: "https://registry.npmjs.org" };

// ── ① 源级 semaphore ─────────────────────────────────────────────────────────
check("SOURCE_LIMITS：GitHub 2 / 其它 8", () => {
	eq(SOURCE_LIMITS.github, 2, "github 上限");
	eq(SOURCE_LIMITS.registry, 8, "registry 上限");
});

check("sourceSlotKey：同 type 同 URL（大小写/尾斜杠归一）共用一个槽位", () => {
	eq(sourceSlotKey({ type: "github", url: "https://GitHub.com/acme/x/" }), sourceSlotKey({ type: "github", url: "https://github.com/acme/x" }), "归一键");
	assert(sourceSlotKey(GITHUB) !== sourceSlotKey(REGISTRY), "不同 type 不同键");
});

check("withSourceSlot：GitHub 源同时最多 2 个任务在跑，其余排队后补位", async () => {
	resetSourceSlots();
	let active = 0;
	let peak = 0;
	const order = [];
	const task = (id) => withSourceSlot(GITHUB, async () => {
		active += 1;
		peak = Math.max(peak, active);
		order.push(`start${id}`);
		await sleep(20);
		order.push(`end${id}`);
		active -= 1;
		return id;
	});
	const results = await Promise.all([0, 1, 2, 3, 4].map(task));
	eq(peak, 2, "峰值并发");
	eq(results, [0, 1, 2, 3, 4], "返回值保持顺序");
	eq(active, 0, "全部释放");
	eq(sourceSlotStats().find((s) => s.key === sourceSlotKey(GITHUB)).queued, 0, "队列清空");
});

check("withSourceSlot：任务抛异常也会释放槽位（不会永久占位）", async () => {
	resetSourceSlots();
	await withSourceSlot(REGISTRY, async () => { throw new Error("boom"); }).catch(() => {});
	const stats = sourceSlotStats().find((s) => s.key === sourceSlotKey(REGISTRY));
	eq(stats.active, 0, "异常后 active=0");
	// 之后仍可正常并发
	const out = await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map((i) => withSourceSlot(REGISTRY, async () => i)));
	eq(out.length, 8, "8 个任务全部完成");
});

// ── ② codeload commit SHA ────────────────────────────────────────────────────
const SHA = "0123456789abcdef0123456789abcdef01234567";

check("isImmutableRef：只认 40 位十六进制", () => {
	eq(isImmutableRef(SHA), true, "40 位");
	eq(isImmutableRef(SHA.toUpperCase()), true, "大写也认");
	eq(isImmutableRef("v1.2.3"), false, "tag 不算");
	eq(isImmutableRef(""), false, "空串");
	eq(isImmutableRef(null), false, "null");
});

check("codeloadArchiveUrl：有 SHA → /tar.gz/<sha>（不可移动）", () => {
	eq(codeloadArchiveUrl("acme", "plugin", { sha: SHA, version: "1.2.3" }), `https://codeload.github.com/acme/plugin/tar.gz/${SHA}`, "SHA 优先");
});

check("codeloadArchiveUrl：无 SHA → refs/tags/v<version>（可移动，调用方须在 note 说明）", () => {
	eq(codeloadArchiveUrl("acme", "plugin", { version: "1.2.3" }), "https://codeload.github.com/acme/plugin/tar.gz/refs/tags/v1.2.3", "tag 回退");
	eq(codeloadArchiveUrl("acme", "plugin", {}), null, "两者都没有 → null");
	eq(codeloadArchiveUrl("", "plugin", { version: "1.2.3" }), null, "缺 owner → null");
});

check("readGitRefObject：lightweight tag 直接给 sha；annotated tag 标 annotated", () => {
	eq(readGitRefObject({ object: { sha: SHA, type: "commit" } }), { sha: SHA, annotated: false }, "lightweight");
	eq(readGitRefObject({ object: { sha: SHA, type: "tag" } }), { sha: SHA, annotated: true }, "annotated");
	eq(readGitRefObject({ object: { sha: "short", type: "commit" } }), null, "非 40 位拒绝");
	eq(readGitRefObject(null), null, "空响应");
});

check("readAnnotatedTagTarget：解引用到 commit SHA；非法响应返回 null", () => {
	eq(readAnnotatedTagTarget({ object: { sha: SHA, type: "commit" } }), { sha: SHA, type: "commit" }, "标准");
	eq(readAnnotatedTagTarget({ object: { sha: "nope" } }), null, "非 SHA");
	eq(readAnnotatedTagTarget({}), null, "缺 object");
});

// ── ③ 批量更新分组 ───────────────────────────────────────────────────────────
check("groupRegistryInstalls：同一 registry 的 ≥2 包合并成一组", () => {
	const groups = groupRegistryInstalls([
		{ name: "a", version: "1.0.0", registry: "https://registry.npmjs.org", index: 0 },
		{ name: "b", version: "2.0.0", registry: "https://registry.npmjs.org/", index: 1 },
		{ name: "c", version: "3.0.0", registry: "https://registry.npmmirror.com", index: 2 }
	]);
	eq(groups.length, 1, "只有一组（另一个 registry 只有 1 个包）");
	eq(groups[0].items.map((it) => it.name), ["a", "b"], "组内成员");
	eq(groups[0].items.map((it) => it.index), [0, 1], "保留调用方顺序");
});

check("groupRegistryInstalls：单包不合并（交回单包路径）", () => {
	eq(groupRegistryInstalls([{ name: "a", version: "1", registry: "https://r" }]), [], "单包 → 无组");
	eq(groupRegistryInstalls([]), [], "空输入");
});

check("groupRegistryInstalls：非法条目被忽略（缺 name/version/registry）", () => {
	const groups = groupRegistryInstalls([
		{ name: "", version: "1", registry: "https://r" },
		{ name: "a", version: "", registry: "https://r" },
		{ name: "b", version: "1", registry: "" },
		{ name: "c", version: "1", registry: "https://R" },
		{ name: "d", version: "2", registry: "https://r/" }
	]);
	eq(groups.length, 1, "只剩 c/d 能成组");
	eq(groups[0].items.map((it) => it.name), ["c", "d"], "大小写/尾斜杠归一后同组");
});

// ── ④ 3080 RPC 二次确认：非内置权威源 ─────────────────────────────────────────
check("sourcesNeedingConfirm：只挑「非内置 + authoritative」的源", () => {
	const isBuiltin = (url) => /registry\.npmjs\.org/.test(url);
	const list = [
		{ name: "npm", url: "https://registry.npmjs.org", authoritative: true, allowInsecure: false },
		{ name: "内网", url: "https://mirror.intra", authoritative: true, allowInsecure: false },
		{ name: "普通", url: "https://other.example", authoritative: false, allowInsecure: false }
	];
	eq(sourcesNeedingConfirm(list, isBuiltin).map((s) => s.name), ["内网"], "只有内网权威源需要确认");
	eq(sourcesNeedingConfirm([], isBuiltin), [], "空输入");
	eq(sourcesNeedingConfirm(null, isBuiltin), [], "null 输入");
	eq(sourcesNeedingConfirm(list, null), [], "缺判定函数时不误报");
	eq(sourcesNeedingConfirm([{ url: "https://a", authoritative: true }], isBuiltin).length, 1, "http 源同样要确认");
});

check("sourcesConfirmDigest：稳定摘要（与顺序无关）", () => {
	const a = [{ url: "https://b", authoritative: true }, { url: "https://a", authoritative: true, allowInsecure: true }];
	const b = [{ url: "https://a", authoritative: true, allowInsecure: true }, { url: "https://b", authoritative: true }];
	eq(sourcesConfirmDigest(a), sourcesConfirmDigest(b), "顺序无关");
	eq(sourcesConfirmDigest(a).includes("https://a|authoritative|true"), true, "包含明文标记");
});

// ── 汇总（异步串行执行：限流测试需要真等排队补位）─────────────────────────────
for (const { name, fn } of queued) {
	try {
		const detail = await fn();
		results.push({ name, ok: true, detail: detail === undefined || detail === null ? "" : String(detail) });
	} catch (error) {
		results.push({ name, ok: false, detail: error instanceof Error ? error.message : String(error) });
	}
}
const failed = results.filter((r) => !r.ok);
for (const r of results) {
	console.log(`[${r.ok ? "ok  " : "FAIL"}] ${r.name}${r.ok && r.detail ? `（${r.detail}）` : ""}${r.ok ? "" : `\n        ${r.detail}`}`);
}
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exitCode = failed.length === 0 ? 0 : 1;
