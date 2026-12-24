#!/usr/bin/env node
/**
 * test-fix-g3-last-good.mjs — C-06（路径越槽删除/读取 + --to 校验）回归测试（离线）。
 *
 * 覆盖：
 *   1. safeSnapshotDir / safeSnapshotId / safeSnapshotAbsDir 单元矩阵（`..`、分隔符、盘符、越槽）；
 *   2. normalizeState：state.json 被改 `dir:"../../../../.."`、`dir` 与 `id` 不一致、id 含 `../` → 整条丢弃；
 *   3. 集成：state.json 被篡改的越槽 dir 指向槽外哨兵目录，再触发认证（会走 pruneSnapshots）→
 *      哨兵目录与哨兵文件必须仍在（旧代码 rmSync 会越槽删除）；
 *   4. 集成：state.json 的快照 dir 指向槽外伪造快照（带 manifest + 白名单文件）→ rollback 必须拒绝
 *      （manifest-unreadable），profile 字节不变、伪造内容不得写入；
 *   5. readManifest / diffSnapshot / rollback 的 `--to` 与 dir 校验（`../`、`snapshots/../x`、`a/b` 等）。
 *
 * 约束：只用 os.tmpdir() 临时目录、零网络、零真实引擎、不碰真实 ~/.dsh。
 * 用法：node test/test-fix-g3-last-good.mjs（exit 0 = 全绿）
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
	DEFAULT_STABLE_MS,
	LAST_GOOD_SCHEMA,
	diffSnapshot,
	maybeCertify,
	normalizeState,
	readManifest,
	readState,
	rollback,
	safeSnapshotAbsDir,
	safeSnapshotDir,
	safeSnapshotId,
	slotDirOf,
	statePathOf
} from "../lib/last-good.mjs";

// ---------------------------------------------------------------- 极简断言框架

let checks = 0;
const failures = [];
const tmpRoots = [];

function check(name, fn) {
	checks++;
	try {
		const detail = fn() ?? "";
		console.log(`ok   ${name}${detail ? ` — ${detail}` : ""}`);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		failures.push(`${name} — ${message}`);
		console.error(`FAIL: ${name} — ${message}`);
	}
}

async function checkAsync(name, fn) {
	checks++;
	try {
		const detail = (await fn()) ?? "";
		console.log(`ok   ${name}${detail ? ` — ${detail}` : ""}`);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		failures.push(`${name} — ${message}`);
		console.error(`FAIL: ${name} — ${message}`);
	}
}

const assert = (cond, label) => {
	if (!cond) throw new Error(label);
};
const eq = (actual, expected, label) => {
	const a = JSON.stringify(actual);
	const b = JSON.stringify(expected);
	if (a !== b) throw new Error(`${label}：期望 ${b}，实际 ${a}`);
};

// ---------------------------------------------------------------- 夹具

/** 标准 profile：4 个白名单文件（R4 要求 ≥4）。 */
function writeStandardProfile(profileDir) {
	writeFileSync(join(profileDir, "package.json"), '{\n  "name": "web",\n  "dsh": { "profile": { "bundles": [] } }\n}\n', "utf8");
	writeFileSync(join(profileDir, "cordis.patch.yml"), "plugins:\n  - one\n  - two\n", "utf8");
	writeFileSync(join(profileDir, "pnpm-lock.yaml"), 'lockfileVersion: "9.0"\n', "utf8");
	writeFileSync(join(profileDir, "plugin-manager.json"), '{\n  "schema": 2,\n  "plugins": {}\n}\n', "utf8");
}

function makeFixture() {
	const root = mkdtempSync(join(tmpdir(), "drydock-g3-last-good-"));
	tmpRoots.push(root);
	const home = join(root, "home");
	const profile = join(home, "profiles", "web");
	mkdirSync(profile, { recursive: true });
	writeStandardProfile(profile);
	return { root, home, profile };
}

function makeClock(startMs = Date.parse("2026-12-05T10:22:31Z")) {
	let ms = startMs;
	return {
		now: () => ms,
		advance: (deltaMs) => {
			ms += deltaMs;
			return ms;
		}
	};
}

const healthy = () => ({ ok: true, status: 200, marker: "dsh-api-gateway", sample: "__DSH_BOOT__" });

/** 默认认证参数：健康 + 稳定窗口已过 + 进程存活 + 无签名（与 test-last-good.mjs 同口径）。 */
function certifyOptions({ home, profile, clock, overrides = {} }) {
	return {
		dshHome: home,
		profileDir: profile,
		now: clock.now,
		health: healthy,
		bootStartedAt: clock.now() - 25_000,
		stableMs: DEFAULT_STABLE_MS,
		pid: 4242,
		pidAlive: () => true,
		bootAttempt: { source: "open-boot", waitedMs: 4_000, exitCode: null },
		bootLogTail: "",
		...overrides
	};
}

/** 槽外哨兵：目录 + 文件；返回槽位到哨兵的 posix 相对路径（给恶意 entry.dir 用）。 */
function makeOutsideSentinel(fx, slot) {
	const sentinelDir = join(fx.root, "outside-sentinel");
	mkdirSync(sentinelDir, { recursive: true });
	writeFileSync(join(sentinelDir, "keep.txt"), "SENTINEL-DO-NOT-DELETE\n", "utf8");
	return { sentinelDir, keep: join(sentinelDir, "keep.txt"), rel: relative(slot, sentinelDir).replaceAll("\\", "/") };
}

const snapshotIds = ({ home, profile }) => {
	const dir = join(slotDirOf({ dshHome: home, profileDir: profile }), "snapshots");
	return existsSync(dir) ? readdirSync(dir).filter((name) => !name.startsWith(".")).sort() : [];
};

const sha256Hex = (text) => createHash("sha256").update(text, "utf8").digest("hex");

function tamperStateJson(slot, mutate) {
	const file = statePathOf(slot);
	const raw = JSON.parse(readFileSync(file, "utf8"));
	const next = mutate(raw) ?? raw;
	writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, "utf8");
}

// ---------------------------------------------------------------- 1 · 单元矩阵

console.log("── 1 · safeSnapshotDir / safeSnapshotId / safeSnapshotAbsDir ──────────");

check("safeSnapshotDir 接受合法形态（认证快照 / pre-rollback / 临时目录名）", () => {
	for (const good of [
		"snapshots/1-2026-12-05T10-22-31Z",
		"snapshots/pre-rollback-2026-12-05T10-22-31Z",
		"snapshots/.tmp-1-abc-1234",
		"snapshots/a_b.c"
	]) {
		eq(safeSnapshotDir(good), good, `应接受 ${good}`);
	}
});

check("safeSnapshotDir 拒绝越槽/非法形态", () => {
	for (const bad of [
		"../../../../..",
		"../outside",
		"snapshots/../../x",
		"snapshots/../x",
		"snapshots/..",
		"snapshots/.",
		"snapshots/a/b",
		"snapshots/x\\y",
		"snapshots/",
		"snapshots",
		"/snapshots/x",
		"C:\\evil",
		"C:snapshots/x",
		"",
		null,
		undefined,
		123
	]) {
		eq(safeSnapshotDir(bad), null, `应拒绝 ${JSON.stringify(bad)}`);
	}
});

check("safeSnapshotId 接受合法 ID、拒绝分隔符/`..`/盘符/空白", () => {
	for (const good of ["1-2026-12-05T10-22-31Z", "pre-rollback-2026-12-05T10-22-31Z", "a", "a_b.c-1"]) {
		eq(safeSnapshotId(good), good, `应接受 ${good}`);
	}
	for (const bad of ["../evil", "..", ".", "a/b", "a\\b", "snapshots/../x", "C:evil", "a b", "", " x", null, undefined]) {
		eq(safeSnapshotId(bad), null, `应拒绝 ${JSON.stringify(bad)}`);
	}
});

check("safeSnapshotAbsDir：槽内解析通过，越槽与非法形态返回 null", () => {
	const fx = makeFixture();
	const slot = slotDirOf({ dshHome: fx.home, profileDir: fx.profile });
	const inside = safeSnapshotAbsDir(slot, "snapshots/1-foo");
	assert(inside !== null && inside.startsWith(slot), `槽内应解析成功：${inside}`);
	for (const bad of ["../../../../..", "snapshots/../../x", "snapshots/../x", "snapshots", "", null]) {
		eq(safeSnapshotAbsDir(slot, bad), null, `应拒绝 ${JSON.stringify(bad)}`);
	}
	eq(safeSnapshotAbsDir("", "snapshots/x"), null, "空 slotDir 应拒绝");
});

// ---------------------------------------------------------------- 2 · normalizeState 丢弃恶意条目

console.log("\n── 2 · normalizeState 丢弃越槽/非法快照条目 ───────────────────────────");

check("state.json 的 dir:\"../../../../..\" / dir 与 id 不一致 / id 含 ../ → 整条丢弃", () => {
	const validEntry = { id: "1-2026-12-05T10-22-31Z", dir: "snapshots/1-2026-12-05T10-22-31Z", createdAt: "2026-12-05T10:22:31.000Z", kind: "certified" };
	const state = normalizeState({
		schema: LAST_GOOD_SCHEMA,
		phase: "certified",
		currentId: "1-2026-12-05T10-22-31Z",
		snapshots: [
			validEntry,
			{ id: "0-evil-dotdot", dir: "../../../../..", createdAt: "2000-01-01T00:00:00.000Z" },
			{ id: "0-evil-nested", dir: "snapshots/../../outside", createdAt: "2000-01-01T00:00:00.000Z" },
			{ id: "0-dir-mismatch", dir: "snapshots/someone-else", createdAt: "2000-01-01T00:00:00.000Z" },
			{ id: "../evil-id", dir: "snapshots/..", createdAt: "2000-01-01T00:00:00.000Z" },
			{ id: "0-abs", dir: "C:\\Windows", createdAt: "2000-01-01T00:00:00.000Z" }
		]
	});
	eq(state.snapshots.map((entry) => entry.id), [validEntry.id], "只应保留合法条目");
	eq(state.currentId, validEntry.id, "合法 currentId 保留");
});

check("currentId 含路径/`..` → 收敛为 null（不会被 --to 缺省值沿用）", () => {
	const state = normalizeState({ schema: LAST_GOOD_SCHEMA, phase: "none", currentId: "../../outside", snapshots: [] });
	eq(state.currentId, null, "currentId 应被拒绝");
});

check("合法 pre-rollback 条目原样保留（dir === snapshots/<id>）", () => {
	const entry = { id: "pre-rollback-2026-12-05T10-22-31Z", dir: "snapshots/pre-rollback-2026-12-05T10-22-31Z", createdAt: "2026-12-05T10:22:31.000Z", kind: "pre-rollback" };
	const state = normalizeState({ schema: LAST_GOOD_SCHEMA, phase: "none", snapshots: [entry] });
	eq(state.snapshots.length, 1, "应保留");
	eq(state.snapshots[0].kind, "pre-rollback", "kind");
});

// ---------------------------------------------------------------- 3 · state.json 被改 dir → 认证/prune 不越槽删除

console.log("\n── 3 · state.json 被篡改 dir → pruneSnapshots 不越槽删除 ──────────────");

await checkAsync("篡改 state.json 最旧条目 dir 指向槽外哨兵目录，再认证（触发 prune）→ 哨兵仍在", async () => {
	const fx = makeFixture();
	const clock = makeClock();
	const first = await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock }));
	assert(first.certified === true, `首次认证失败：${first.status}/${first.reason}`);
	clock.advance(60_000);

	const slot = slotDirOf({ dshHome: fx.home, profileDir: fx.profile });
	const sentinel = makeOutsideSentinel(fx, slot);
	assert(sentinel.rel.startsWith(".."), `哨兵应在槽外，实际相对路径：${sentinel.rel}`);

	// 6 条 certified 快照：最旧一条 dir 越槽指向哨兵目录（旧代码 prune 会 rmSync(slot/../../sentinel)）；其余 5 条合法但磁盘上不存在
	const tampered = [];
	tampered.push({ id: "0-evil-oldest", dir: sentinel.rel, createdAt: "2000-01-01T00:00:00.000Z", kind: "certified", ok: true });
	for (let i = 1; i <= 5; i++) {
		tampered.push({
			id: `20-fake-${i}`,
			dir: `snapshots/20-fake-${i}`,
			createdAt: `2020-01-0${i}T00:00:00.000Z`,
			kind: "certified",
			ok: true
		});
	}
	tamperStateJson(slot, (state) => ({ ...state, snapshots: tampered }));

	// 篡改后读状态：恶意条目已被 normalizeState 丢弃
	const afterRead = readState({ dshHome: fx.home, profileDir: fx.profile });
	assert(!afterRead.snapshots.some((entry) => entry.id === "0-evil-oldest"), "越槽条目不应进入内存状态");
	assert(existsSync(sentinel.keep), "读状态本身不得删哨兵");

	// 再认证一次：state 里 5 条合法（磁盘不存在但 dir 合法）+ 新快照 = 6 → prune 淘汰最旧合法条目；
	// 哨兵目录绝不能因为是“被篡改的最旧条目”而被删除。
	const second = await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock }));
	eq(second.certified, true, `第二次认证失败：${second.status}/${second.reason}`);

	assert(existsSync(join(fx.root, "outside-sentinel")), "哨兵目录应存在");
	assert(existsSync(sentinel.keep), "哨兵文件必须仍在（越槽删除回归）");
	eq(readFileSync(sentinel.keep, "utf8"), "SENTINEL-DO-NOT-DELETE\n", "哨兵内容不变");

	const stateAfter = readState({ dshHome: fx.home, profileDir: fx.profile });
	assert(!stateAfter.snapshots.some((entry) => entry.id === "0-evil-oldest"), "恶意条目不应留在状态里");
	eq(stateAfter.snapshots.length, 5, "state.snapshots 收敛为 5 份（KEEP_SNAPSHOTS）");
	assert(existsSync(slot), "槽位目录仍存在");
	return `sentinel=${sentinel.rel}；快照=${snapshotIds(fx).length} 个目录`;
});

// ---------------------------------------------------------------- 4 · 槽外伪造快照不得被回滚读取

console.log("\n── 4 · 篡改 dir 指向槽外伪造快照 → rollback 拒绝读取 ───────────────────");

await checkAsync("state.json 条目 dir 指向槽外伪造快照（manifest 合法）→ rollback 报 manifest-unreadable、profile 不变", async () => {
	const fx = makeFixture();
	const clock = makeClock();
	const first = await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock }));
	assert(first.certified === true, "首次认证失败");
	const slot = slotDirOf({ dshHome: fx.home, profileDir: fx.profile });

	// 槽外伪造快照：带 schema 正确的 manifest + files/cordis.patch.yml（sha256 自洽）
	const forgedDir = join(fx.root, "forged-snapshot");
	mkdirSync(join(forgedDir, "files"), { recursive: true });
	const forgedContent = "plugins:\n  - forged\n";
	writeFileSync(join(forgedDir, "files", "cordis.patch.yml"), forgedContent, "utf8");
	writeFileSync(
		join(forgedDir, "manifest.json"),
		JSON.stringify({
			schema: LAST_GOOD_SCHEMA,
			id: "1-forged",
			kind: "certified",
			createdAt: "2026-12-05T10:22:31.000Z",
			files: [{ rel: "cordis.patch.yml", sha256: sha256Hex(forgedContent), bytes: forgedContent.length, mtimeMs: 0 }]
		}),
		"utf8"
	);
	const forgedRel = relative(slot, forgedDir).replaceAll("\\", "/");

	// 篡改 state：把已存在的合法快照条目的 id 改成 1-forged、dir 指向槽外伪造快照（dir !== snapshots/<id>，应被丢弃）
	tamperStateJson(slot, (state) => ({
		...state,
		snapshots: [...state.snapshots, { id: "1-forged", dir: forgedRel, createdAt: "2030-01-01T00:00:00.000Z", kind: "certified", ok: true }]
	}));

	const before = readFileSync(join(fx.profile, "cordis.patch.yml"), "utf8");
	const result = await rollback({
		dshHome: fx.home,
		profileDir: fx.profile,
		toId: "1-forged",
		yes: true,
		engineRunning: false
	});
	eq(result.ok, false, "伪造快照必须被拒绝");
	eq(result.code, 1, "exit code");
	eq(result.reason, "manifest-unreadable", "reason 应为 manifest-unreadable（而不是去读槽外目录）");
	eq(readFileSync(join(fx.profile, "cordis.patch.yml"), "utf8"), before, "profile 字节不变，伪造内容不得写入");
	assert(existsSync(join(forgedDir, "manifest.json")), "伪造目录不得被删除");
});

// ---------------------------------------------------------------- 5 · readManifest / diffSnapshot / --to 校验

console.log("\n── 5 · readManifest / diffSnapshot / rollback 的 --to 与 dir 校验 ──────");

await checkAsync("readManifest 拒绝越槽 dir / 非法 id；合法调用仍可读", async () => {
	const fx = makeFixture();
	const clock = makeClock();
	const first = await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock }));
	assert(first.certified === true, "认证失败");
	const slot = slotDirOf({ dshHome: fx.home, profileDir: fx.profile });
	const id = first.snapshotId;
	const good = readManifest({ slotDir: slot, id });
	assert(good !== null && good.id === id, "合法 manifest 应可读");
	eq(readManifest({ slotDir: slot, id, dir: "../../../../.." }), null, "越槽 dir 应拒绝");
	eq(readManifest({ slotDir: slot, id, dir: "snapshots/../../outside" }), null, "嵌套越槽 dir 应拒绝");
	eq(readManifest({ slotDir: slot, id, dir: "snapshots/someone-else" }), null, "dir 与 id 不一致应拒绝");
	eq(readManifest({ slotDir: slot, id: "../evil" }), null, "非法 id 应拒绝");
	eq(readManifest({ slotDir: slot, id: "a/b", dir: "snapshots/a/b" }), null, "含 / 的 id/dir 应拒绝");
});

await checkAsync("diffSnapshot 的 toId 非法 → ok:false / bad-snapshot-id", async () => {
	const fx = makeFixture();
	const clock = makeClock();
	await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock }));
	for (const bad of ["../outside", "../../../../..", "snapshots/../x", "a/b", "a\\b", "C:evil"]) {
		const result = diffSnapshot({ dshHome: fx.home, profileDir: fx.profile, toId: bad });
		eq(result.ok, false, `toId=${bad} 应失败`);
		eq(result.reason, "bad-snapshot-id", `toId=${bad} 的 reason`);
	}
});

await checkAsync("rollback --to 非法（`../` / 路径分隔 / 盘符）→ code 1 / bad-snapshot-id、零写入、无 pre-rollback", async () => {
	const fx = makeFixture();
	const clock = makeClock();
	await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock }));
	const slot = slotDirOf({ dshHome: fx.home, profileDir: fx.profile });
	const sentinel = makeOutsideSentinel(fx, slot);
	const before = readFileSync(join(fx.profile, "cordis.patch.yml"), "utf8");
	const beforeIds = snapshotIds(fx);

	for (const bad of [sentinel.rel, "../../../../..", "snapshots/../x", "a/b", "a\\b", "C:evil"]) {
		const result = await rollback({
			dshHome: fx.home,
			profileDir: fx.profile,
			toId: bad,
			yes: true,
			engineRunning: false
		});
		eq(result.ok, false, `toId=${bad} 应失败`);
		eq(result.code, 1, `toId=${bad} 的 code`);
		eq(result.reason, "bad-snapshot-id", `toId=${bad} 的 reason`);
	}
	eq(readFileSync(join(fx.profile, "cordis.patch.yml"), "utf8"), before, "profile 字节不变");
	eq(snapshotIds(fx), beforeIds, "不得产生 pre-rollback 或其他快照目录");
	assert(existsSync(sentinel.keep), "哨兵文件仍在");
	eq(readFileSync(sentinel.keep, "utf8"), "SENTINEL-DO-NOT-DELETE\n", "哨兵内容不变");
});

// ---------------------------------------------------------------- 收尾

for (const root of tmpRoots) {
	try {
		rmSync(root, { recursive: true, force: true });
	} catch {
		/* 清理失败不影响结论 */
	}
}

console.log(`\nchecks=${checks} failures=${failures.length}`);
if (failures.length > 0) {
	for (const failure of failures) console.error(`FAILED: ${failure}`);
	process.exit(1);
}
console.log("RESULT: PASS");
