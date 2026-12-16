#!/usr/bin/env node
/**
 * test-last-good.mjs — A1「last-good 判据 + 快照槽 + 回滚 CLI」的契约测试（离线）。
 *
 * 覆盖（对照 `dev-docs/drydock-1.2-施工方案.md` §3.1.5 的 A1-01…A1-11）：
 *   组 1 认证（A1-01）：健康 + 稳定 → 1 份快照、state.currentId 指向 manifest.id、manifest 形状与
 *        `signatures: "not-wired"`；--status --json 只读且指向同一快照。
 *   组 2 不刷新（A1-02 / A1-03 + 两条不认账规则）：R1 失败记 health；进程活着 120s 未过 R1 → health-timeout；
 *        进程数为 0 → no-process；稳定窗口未满 / 窗口内重启 → unstable；窗口满足 → 认证。
 *   组 3 崩溃签名（A1-04）：命中 → 不刷新且记 `crash-signature:<id>`；未命中 → 正常认证且 manifest 记 wired；
 *        检测器抛异常 → fail-open（不拦认证）。
 *   组 4 fail-open（A1-05）：0 个白名单文件 / 目录不可写 → 不抛、不写盘（state 也不写）、日志恰好一行；
 *        不覆盖已有快照。
 *   组 5 保留与回滚（A1-06 / A1-08 / A1-09）：第 6 次认证后只剩最近 5 份；回滚不带 --yes → 只打印差异、0 字节变化；
 *        带 --yes → 自动 pre-rollback 并恢复白名单文件；回滚后引擎起不来 → exit 1、pre-rollback 保留、打印路径与两条命令。
 *   组 6 差异 / 前置 / 脱敏（A1-07 / A1-10 / A1-11）：diff 三类差异 + patch 行差；引擎未停 → exit 2 且 0 字节变化；
 *        快照字节里 `sk-` / `.credentials` / `sessions/` 0 命中，node_modules/.env 不进快照。
 *
 * 设计约束（安全第一）：
 *   - 不联网、不 spawn 真引擎、不写真实 `~/.dsh`：全部落在 `os.tmpdir()` 的一次性目录；
 *   - 假时钟 / 假健康 / 假 PID / 假 startEngine 全部注入；CLI 直接调用导出的 `runCli`（**不** spawn 自己）；
 *   - 断言按方案表逐条可证伪，不放宽。
 *
 * 用法：node test/test-last-good.mjs
 * 退出码：0 = 全绿；1 = 有 FAIL。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_STABLE_MS,
	KEEP_SNAPSHOTS,
	LAST_GOOD_SCHEMA,
	WHITELIST_RELS,
	describeState,
	diffSnapshot,
	maybeCertify,
	readManifest,
	readState,
	slotDirOf
} from "../lib/last-good.mjs";
import { runCli } from "../bin/drydock-last-good.mjs";

// ---------------------------------------------------------------- 极简断言框架

let checks = 0;
const failures = [];
const tmpRoots = [];

function check(name, fn) {
	checks++;
	try {
		const detail = fn() ?? "";
		console.log(`OK: ${name}${detail ? ` — ${detail}` : ""}`);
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
		console.log(`OK: ${name}${detail ? ` — ${detail}` : ""}`);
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
const norm = (value) => String(value ?? "").replace(/\\/g, "/");

// ---------------------------------------------------------------- 夹具

/** 标准 profile：4 个白名单文件（R4 要求 ≥4）。 */
function writeStandardProfile(profileDir) {
	writeFileSync(join(profileDir, "package.json"), '{\n  "name": "web",\n  "dsh": { "profile": { "bundles": [] } }\n}\n', "utf8");
	writeFileSync(join(profileDir, "cordis.patch.yml"), "plugins:\n  - one\n  - two\n", "utf8");
	writeFileSync(join(profileDir, "pnpm-lock.yaml"), 'lockfileVersion: "9.0"\n', "utf8");
	writeFileSync(join(profileDir, "plugin-manager.json"), '{\n  "schema": 2,\n  "plugins": {}\n}\n', "utf8");
}

/** 诱饵：凭据 / 环境变量 / 会话 / 依赖目录 —— 一个都不许进快照（A1-11）。 */
function writeDecoys(profileDir) {
	writeFileSync(join(profileDir, ".credentials.yaml"), "refs:\n  OPENAI_API_KEY: sk-live-should-never-be-snapshotted\n", "utf8");
	writeFileSync(join(profileDir, ".env"), "DSH_SECRET=sk-env-secret\n", "utf8");
	mkdirSync(join(profileDir, "sessions"), { recursive: true });
	writeFileSync(join(profileDir, "sessions", "s1.json"), '{"token":"sk-session-token"}\n', "utf8");
	mkdirSync(join(profileDir, "node_modules", "dep"), { recursive: true });
	writeFileSync(join(profileDir, "node_modules", "dep", "index.js"), 'module.exports = "sk-nm-secret";\n', "utf8");
}

function makeFixture({ withFiles = true, withDecoys = false } = {}) {
	const root = mkdtempSync(join(tmpdir(), "drydock-last-good-"));
	tmpRoots.push(root);
	const home = join(root, "home");
	const profile = join(home, "profiles", "web");
	mkdirSync(profile, { recursive: true });
	if (withFiles) writeStandardProfile(profile);
	if (withDecoys) writeDecoys(profile);
	return { root, home, profile };
}

/** 假时钟（固定起点 + 可前进）。 */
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
const unhealthy = () => ({ ok: false, status: 0, error: "ECONNREFUSED" });

/** profile 目录的确定性哈希（相对路径 + 字节；不含 mtime）——用来证伪"回滚/预览有没有动文件"。 */
function hashTree(dir) {
	const hash = createHash("sha256");
	const walk = (base, rel) => {
		const entries = readdirSync(base, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			const entryRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
			if (entry.isDirectory()) {
				hash.update(`D:${entryRel}\n`);
				walk(join(base, entry.name), entryRel);
			} else {
				hash.update(`F:${entryRel}\n`);
				hash.update(readFileSync(join(base, entry.name)));
				hash.update("\n");
			}
		}
	};
	walk(dir, "");
	return hash.digest("hex");
}

/** 槽位里全部快照目录名（排除临时目录；含 pre-rollback）。 */
function snapshotIds({ home, profile }) {
	const dir = join(slotDirOf({ dshHome: home, profileDir: profile }), "snapshots");
	if (!existsSync(dir)) return [];
	return readdirSync(dir).filter((name) => !name.startsWith(".")).sort();
}

/** 递归列出目录下所有文件（相对路径，`/` 分隔）。 */
function listFilesRel(dir) {
	if (!existsSync(dir)) return [];
	const out = [];
	const walk = (base, rel) => {
		for (const entry of readdirSync(base, { withFileTypes: true })) {
			const entryRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
			if (entry.isDirectory()) walk(join(base, entry.name), entryRel);
			else out.push(entryRel);
		}
	};
	walk(dir, "");
	return out.sort();
}

/** 槽位里所有文件的文本内容（脱敏断言用）。 */
function slotTexts({ home, profile }) {
	const slot = slotDirOf({ dshHome: home, profileDir: profile });
	return listFilesRel(slot).map((rel) => ({ rel, text: readFileSync(join(slot, ...rel.split("/")), "utf8") }));
}

/** 默认认证参数：健康 + 稳定窗口已过 + 进程存活 + 无签名。 */
function certifyOptions({ home, profile, clock, overrides = {}, deps = {} }) {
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
		...overrides,
		...deps
	};
}

/** CLI 依赖：把 stdout/stderr 收进数组（不 spawn、不写真实终端）。 */
function cliDeps(extra = {}) {
	const out = [];
	const err = [];
	const deps = {
		stdout: (text) => out.push(String(text)),
		stderr: (text) => err.push(String(text)),
		env: {},
		output: () => out.join(""),
		errorOutput: () => err.join(""),
		...extra
	};
	return deps;
}

const CLI = (...args) => ["--profile", "web", ...args];

// ---------------------------------------------------------------- 组 1 · 认证（A1-01）

console.log("\n── 组 1 · 认证与 manifest（A1-01）──────────────────────────────");

await checkAsync("A1-01 健康 + 稳定窗口满足 → 认证成功且只有 1 份快照", async () => {
	const fx = makeFixture();
	const clock = makeClock();
	const result = await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock }));
	assert(result.certified === true, `应认证成功，实际 status=${result.status} reason=${result.reason}`);
	eq(result.status, "certified", "status");
	eq(snapshotIds(fx).length, 1, "快照目录数");
	return result.snapshotId;
});

await checkAsync("A1-01 state.currentId === manifest.id，phase = certified", async () => {
	const fx = makeFixture();
	const clock = makeClock();
	const result = await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock }));
	const state = readState({ dshHome: fx.home, profileDir: fx.profile });
	eq(state.currentId, result.snapshotId, "state.currentId");
	eq(state.phase, "certified", "state.phase");
	eq(state.snapshots.length, 1, "state.snapshots 长度");
	const manifest = readManifest({ slotDir: slotDirOf({ dshHome: fx.home, profileDir: fx.profile }), id: state.currentId });
	assert(manifest !== null, "manifest 应可读");
	eq(manifest.id, state.currentId, "manifest.id");
	return state.currentId;
});

await checkAsync("A1-01 manifest 形状（schema/端口/文件/totalBytes）+ signatures: not-wired", async () => {
	const fx = makeFixture();
	const clock = makeClock();
	const result = await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock, overrides: { port: 33080 } }));
	const manifest = readManifest({ slotDir: slotDirOf({ dshHome: fx.home, profileDir: fx.profile }), id: result.snapshotId });
	eq(manifest.schema, LAST_GOOD_SCHEMA, "schema");
	eq(manifest.profile.enginePort, 33080, "enginePort");
	eq(manifest.profile.name, "web", "profile.name");
	eq(manifest.verdict.stabilityMs, DEFAULT_STABLE_MS, "verdict.stabilityMs");
	eq(manifest.verdict.healthHttp.ok, true, "verdict.healthHttp.ok");
	eq(manifest.verdict.crashSignatures, [], "verdict.crashSignatures");
	eq(manifest.signatures, "not-wired", "未注入签名表 → not-wired");
	eq(manifest.files.length, 4, "白名单文件数");
	assert(manifest.totalBytes > 0, "totalBytes 应 > 0");
	const rels = manifest.files.map((file) => file.rel).sort();
	eq(rels, [...WHITELIST_RELS].filter((rel) => rel !== "cordis.yml" && rel !== "pnpm-workspace.yaml" && rel !== ".plugin-manager/boot-snapshot.json").sort(), "manifest 文件清单 = 实际存在的白名单文件");
});

await checkAsync("A1-01 白名单之外的文件不进快照（凭据/会话/node_modules）", async () => {
	const fx = makeFixture({ withDecoys: true });
	const clock = makeClock();
	const result = await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock }));
	const slot = slotDirOf({ dshHome: fx.home, profileDir: fx.profile });
	const files = listFilesRel(join(slot, "snapshots", result.snapshotId, "files"));
	assert(files.every((rel) => WHITELIST_RELS.includes(rel)), `出现非白名单文件：${files.join(", ")}`);
	assert(!files.some((rel) => rel.startsWith("node_modules/") || rel === ".env" || rel === ".credentials.yaml" || rel.startsWith("sessions/")), "快照里不应有 node_modules/.env/.credentials/sessions");
	eq(files.length, 4, "文件数");
	return files.join(", ");
});

await checkAsync("A1-01 --status --json 只读且指向同一快照（不动任何文件）", async () => {
	const fx = makeFixture();
	const clock = makeClock();
	const result = await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock }));
	const before = hashTree(fx.profile);
	const deps = cliDeps({ now: clock.now });
	const code = await runCli(["--status", "--json", "--home", fx.home, "--profile", "web"], deps);
	eq(code, 0, "--status 退出码");
	const parsed = JSON.parse(deps.output());
	eq(parsed.currentId, result.snapshotId, "status.currentId");
	eq(parsed.phase, "certified", "status.phase");
	eq(parsed.snapshotCount, 1, "status.snapshotCount");
	eq(hashTree(fx.profile), before, "只读命令不应改 profile");
});

await checkAsync("A1-01 --status 人读文本只读（含当前快照与保留策略）", async () => {
	const fx = makeFixture();
	const clock = makeClock();
	const result = await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock }));
	const before = hashTree(fx.profile);
	const deps = cliDeps({ now: clock.now });
	const code = await runCli(["--status", "--home", fx.home, ...CLI()], deps);
	eq(code, 0, "--status 退出码");
	assert(deps.output().includes(result.snapshotId), "输出应含当前快照 id");
	assert(deps.output().includes("已认证"), "输出应说明已认证");
	assert(deps.output().includes(String(KEEP_SNAPSHOTS)), "输出应写保留份数");
	eq(hashTree(fx.profile), before, "只读命令不应改 profile");
});

await checkAsync("A1-01 同一次启动重复调用 → already-certified，不重复产快照", async () => {
	const fx = makeFixture();
	const clock = makeClock();
	const bootStartedAt = clock.now() - 25_000;
	const first = await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock, overrides: { bootStartedAt } }));
	assert(first.certified === true, "首次应认证");
	const second = await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock, overrides: { bootStartedAt } }));
	eq(second.certified, false, "重复调用不应再认证");
	eq(second.reason, "already-certified", "reason");
	eq(snapshotIds(fx).length, 1, "快照数不变");
});

// ---------------------------------------------------------------- 组 2 · 不刷新（A1-02 / A1-03 + 不认账规则）

console.log("\n── 组 2 · 不刷新判定（A1-02 / A1-03 + 不认账规则）────────────────");

await checkAsync("A1-02 R1 失败 → 不产生新快照，lastGoodSkip = health", async () => {
	const fx = makeFixture();
	const clock = makeClock();
	const first = await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock }));
	clock.advance(60_000);
	const stateBefore = readState({ dshHome: fx.home, profileDir: fx.profile });
	const result = await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock, overrides: { health: unhealthy } }));
	assert(result.certified === false, "R1 失败不应认证");
	eq(snapshotIds(fx), [first.snapshotId], "快照数不变");
	const state = readState({ dshHome: fx.home, profileDir: fx.profile });
	eq(state.currentId, stateBefore.currentId, "currentId 不变");
	assert(state.lastGoodSkip && state.lastGoodSkip.reason.includes("health"), `lastGoodSkip 应含 health，实际 ${JSON.stringify(state.lastGoodSkip)}`);
	return state.lastGoodSkip.reason;
});

await checkAsync("不认账规则 2：进程活着但 120s 未通过 R1 → health-timeout，不刷新", async () => {
	const fx = makeFixture();
	const clock = makeClock();
	const result = await maybeCertify(certifyOptions({
		home: fx.home,
		profile: fx.profile,
		clock,
		overrides: { health: unhealthy, bootAttempt: { source: "open-boot", waitedMs: 130_000 } }
	}));
	assert(result.certified === false, "不应认证");
	eq(snapshotIds(fx), [], "不应产生快照");
	const state = readState({ dshHome: fx.home, profileDir: fx.profile });
	eq(state.lastGoodSkip.reason, "health-timeout", "skip.reason");
});

await checkAsync("不认账规则 1：引擎进程数为 0 → no-process，不刷新", async () => {
	const fx = makeFixture();
	const clock = makeClock();
	const result = await maybeCertify(certifyOptions({
		home: fx.home,
		profile: fx.profile,
		clock,
		overrides: { health: unhealthy, pid: 999, pidAlive: () => false }
	}));
	assert(result.certified === false, "不应认证");
	eq(snapshotIds(fx), [], "不应产生快照");
	const state = readState({ dshHome: fx.home, profileDir: fx.profile });
	eq(state.lastGoodSkip.reason, "no-process", "skip.reason");
});

await checkAsync("A1-03 R2 稳定窗口未满 → unstable，不刷新", async () => {
	const fx = makeFixture();
	const clock = makeClock();
	const result = await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock, overrides: { bootStartedAt: clock.now() } }));
	assert(result.certified === false, "窗口未满不应认证");
	eq(result.status, "pending", "status");
	eq(snapshotIds(fx), [], "不应产生快照");
	const state = readState({ dshHome: fx.home, profileDir: fx.profile });
	eq(state.lastGoodSkip.reason, "unstable", "skip.reason");
	eq(state.phase, "candidate", "phase");
});

await checkAsync("A1-03 稳定窗口内重启 → unstable（不认账），不刷新", async () => {
	const fx = makeFixture();
	const clock = makeClock();
	await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock, overrides: { bootStartedAt: clock.now() - 5_000 } }));
	const firstState = readState({ dshHome: fx.home, profileDir: fx.profile });
	const result = await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock, overrides: { bootStartedAt: clock.now() - 1_000 } }));
	assert(result.certified === false, "重启后窗口未满不应认证");
	eq(snapshotIds(fx), [], "不应产生快照");
	const state = readState({ dshHome: fx.home, profileDir: fx.profile });
	eq(state.lastGoodSkip.reason, "unstable", "skip.reason");
	assert(state.lastGoodSkip.detail.includes("重启"), `detail 应说明重启，实际 ${state.lastGoodSkip.detail}`);
	assert(firstState.candidate !== null, "第一次调用应留下 candidate");
	return state.lastGoodSkip.detail;
});

await checkAsync("A1-03 正控：窗口满足后（同一候选窗口）→ 认证", async () => {
	const fx = makeFixture();
	const clock = makeClock();
	const bootStartedAt = clock.now();
	await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock, overrides: { bootStartedAt } }));
	clock.advance(DEFAULT_STABLE_MS + 1_000);
	const result = await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock, overrides: { bootStartedAt } }));
	assert(result.certified === true, `窗口满足后应认证，实际 ${result.status}/${result.reason}`);
	eq(snapshotIds(fx).length, 1, "快照数");
});

await checkAsync("A1-03 稳定窗口内新增失败记录 → unstable，不刷新", async () => {
	const fx = makeFixture();
	const clock = makeClock();
	const result = await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock, overrides: { failuresSinceBoot: 1 } }));
	assert(result.certified === false, "有失败记录不应认证");
	eq(snapshotIds(fx), [], "不应产生快照");
	const state = readState({ dshHome: fx.home, profileDir: fx.profile });
	eq(state.lastGoodSkip.reason, "unstable", "skip.reason");
	assert(state.lastGoodSkip.detail.includes("失败记录"), `detail 应说明失败记录，实际 ${state.lastGoodSkip.detail}`);
});

await checkAsync("A1-03 模拟 supervise 心跳（不传 bootStartedAt，靠 restarted 标识新启动）：窗口后认证一次、不 churn、重启后重新候选", async () => {
	const fx = makeFixture();
	const clock = makeClock();
	const heartbeat = (restarted) => maybeCertify(certifyOptions({
		home: fx.home,
		profile: fx.profile,
		clock,
		overrides: { bootStartedAt: undefined, restarted }
	}));
	// 1) 首次健康（restarted=true：从不健康回到健康）→ 候选
	let result = await heartbeat(true);
	eq(result.status, "pending", "首次心跳应是候选");
	// 2) 窗口后（+30s）→ 认证
	clock.advance(30_000);
	result = await heartbeat(false);
	assert(result.certified === true, `窗口后应认证，实际 ${result.status}/${result.reason}`);
	eq(snapshotIds(fx).length, 1, "快照数");
	// 3) 继续心跳（+60s）→ already-certified，不重复产快照
	clock.advance(60_000);
	result = await heartbeat(false);
	eq(result.reason, "already-certified", "心跳不得重复刷新");
	eq(snapshotIds(fx).length, 1, "快照数不变");
	// 4) 引擎重启（restarted=true）→ 回到候选，不拿旧窗口认证
	clock.advance(60_000);
	result = await heartbeat(true);
	eq(result.certified, false, "重启后不应立刻认证");
	eq(result.reason, "unstable", "重启后 reason");
	// 5) 新启动的窗口满足（+30s）→ 认证第二份
	clock.advance(30_000);
	result = await heartbeat(false);
	assert(result.certified === true, "新启动窗口满足后应认证第二份");
	eq(snapshotIds(fx).length, 2, "快照数");
});

// ---------------------------------------------------------------- 组 3 · 崩溃签名（A1-04）

console.log("\n── 组 3 · 崩溃签名（A1-04，可注入 signatures）────────────────────");

await checkAsync("A1-04 命中签名 → 不刷新，lastGoodSkip = crash-signature:<id>", async () => {
	const fx = makeFixture();
	const clock = makeClock();
	const signatures = { detect: (text) => (text.includes("Cannot find module") ? [{ id: "missing-module" }] : []) };
	const result = await maybeCertify(certifyOptions({
		home: fx.home,
		profile: fx.profile,
		clock,
		overrides: { signatures, bootLogTail: "Error: Cannot find module 'left-pad'" }
	}));
	assert(result.certified === false, "命中签名不应认证");
	eq(snapshotIds(fx), [], "不应产生快照");
	const state = readState({ dshHome: fx.home, profileDir: fx.profile });
	eq(state.lastGoodSkip.reason, "crash-signature:missing-module", "skip.reason");
	eq(state.lastGoodSkip.reason, `crash-signature:${"missing-module"}`, "含签名 id");
});

await checkAsync("A1-04 未命中签名 → 正常认证，manifest.signatures = wired", async () => {
	const fx = makeFixture();
	const clock = makeClock();
	const signatures = { detect: () => [] };
	const result = await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock, overrides: { signatures, bootLogTail: "启动正常" } }));
	assert(result.certified === true, "未命中应正常认证");
	const manifest = readManifest({ slotDir: slotDirOf({ dshHome: fx.home, profileDir: fx.profile }), id: result.snapshotId });
	eq(manifest.signatures, "wired", "signatures 标记");
	eq(manifest.verdict.crashSignatures, [], "crashSignatures");
});

await checkAsync("A1-04 签名检测器抛异常 → fail-open（不拦认证）", async () => {
	const fx = makeFixture();
	const clock = makeClock();
	const signatures = { detect: () => { throw new Error("签名表坏了"); } };
	const result = await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock, overrides: { signatures, bootLogTail: "任意" } }));
	assert(result.certified === true, "检测器异常应 fail-open 而不是拦住认证");
	const manifest = readManifest({ slotDir: slotDirOf({ dshHome: fx.home, profileDir: fx.profile }), id: result.snapshotId });
	eq(manifest.signatures, "wired", "仍记录 wired（注入过）");
});

await checkAsync("A1-04 签名模块以函数形式注入（A3 可能导出 detect 函数）→ 命中并记录", async () => {
	const fx = makeFixture();
	const clock = makeClock();
	const detect = (text) => (text.includes("EADDRINUSE") ? [{ id: "port-conflict" }] : []);
	const result = await maybeCertify(certifyOptions({
		home: fx.home,
		profile: fx.profile,
		clock,
		overrides: { signatures: detect, bootLogTail: "Error: listen EADDRINUSE: address already in use :::3080" }
	}));
	assert(result.certified === false, "命中签名不应认证");
	const state = readState({ dshHome: fx.home, profileDir: fx.profile });
	eq(state.lastGoodSkip.reason, "crash-signature:port-conflict", "skip.reason");
});

await checkAsync("A1-04 A3 matchSignatures 形状 {matches:[{id}]} → 命中并记录", async () => {
	const fx = makeFixture();
	const clock = makeClock();
	// 不 import A3 的模块（并行施工中）：只按它声明的返回形状喂一个假实现
	const matchSignatures = (text) => (text.includes("Cannot find module")
		? { matches: [{ id: "plugin-load-missing-dep", phase: "plugin-load", line: "Error: Cannot find module 'x'" }], unknownLines: [] }
		: { matches: [], unknownLines: [] });
	const result = await maybeCertify(certifyOptions({
		home: fx.home,
		profile: fx.profile,
		clock,
		overrides: { signatures: matchSignatures, bootLogTail: "Error: Cannot find module 'x'" }
	}));
	assert(result.certified === false, "命中签名不应认证");
	const state = readState({ dshHome: fx.home, profileDir: fx.profile });
	eq(state.lastGoodSkip.reason, "crash-signature:plugin-load-missing-dep", "skip.reason");
	assert(result.signatureHits.includes("plugin-load-missing-dep"), "signatureHits");
});

// ---------------------------------------------------------------- 组 4 · fail-open（A1-05）

console.log("\n── 组 4 · R4 fail-open（A1-05）──────────────────────────────");

await checkAsync("A1-05 R4：0 个白名单文件 → 不抛、不写盘、日志恰好一行", async () => {
	const fx = makeFixture({ withFiles: false });
	const clock = makeClock();
	const before = hashTree(fx.profile);
	const logs = [];
	const result = await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock, deps: { log: (line) => logs.push(line) } }));
	eq(result.status, "fail-open", "status");
	eq(result.reason, "snapshot-unwritable", "reason");
	eq(logs.length, 1, "fail-open 只记一行日志");
	eq(snapshotIds(fx), [], "不应产生快照目录");
	const slot = slotDirOf({ dshHome: fx.home, profileDir: fx.profile });
	assert(!existsSync(join(slot, "state.json")), "fail-open 不应写 state.json");
	eq(hashTree(fx.profile), before, "profile 字节不变");
	return logs[0];
});

await checkAsync("A1-05 R4：快照目录不可写 → fail-open、不抛、不写盘", async () => {
	const fx = makeFixture();
	const clock = makeClock();
	const before = hashTree(fx.profile);
	const logs = [];
	const blockedFsx = {
		existsSync,
		readFileSync,
		statSync,
		readdirSync,
		realpathSync: (path) => path,
		mkdirSync() { throw new Error("EACCES: 快照目录不可写"); },
		writeFileSync() { throw new Error("EACCES: 快照目录不可写"); },
		renameSync() { throw new Error("EACCES: 快照目录不可写"); },
		rmSync
	};
	const result = await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock, deps: { fsx: blockedFsx, log: (line) => logs.push(line) } }));
	eq(result.status, "fail-open", "status");
	eq(logs.length, 1, "fail-open 只记一行日志");
	eq(snapshotIds(fx), [], "不应产生快照目录");
	assert(!existsSync(join(slotDirOf({ dshHome: fx.home, profileDir: fx.profile }), "state.json")), "fail-open 不应写 state.json");
	eq(hashTree(fx.profile), before, "profile 字节不变");
	return logs[0];
});

await checkAsync("A1-05 fail-open 不覆盖已有快照（旧 currentId 原样保留）", async () => {
	const fx = makeFixture();
	const clock = makeClock();
	const first = await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock }));
	clock.advance(60_000);
	writeFileSync(join(fx.profile, "cordis.yml"), "plugins:\n  - three\n", "utf8");
	const blockedFsx = {
		existsSync,
		readFileSync,
		statSync,
		readdirSync,
		realpathSync: (path) => path,
		mkdirSync() { throw new Error("EACCES"); },
		writeFileSync() { throw new Error("EACCES"); },
		renameSync() { throw new Error("EACCES"); },
		rmSync
	};
	const result = await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock, deps: { fsx: blockedFsx, log: () => {} } }));
	eq(result.status, "fail-open", "status");
	const state = readState({ dshHome: fx.home, profileDir: fx.profile });
	eq(state.currentId, first.snapshotId, "currentId 不变");
	eq(snapshotIds(fx), [first.snapshotId], "旧快照目录仍在");
});

await checkAsync("A1-05 R4：白名单文件不足 4 个 → fail-open（日志一行、不写盘）", async () => {
	const fx = makeFixture({ withFiles: false });
	writeFileSync(join(fx.profile, "package.json"), "{}\n", "utf8");
	writeFileSync(join(fx.profile, "cordis.patch.yml"), "plugins: []\n", "utf8");
	const clock = makeClock();
	const logs = [];
	const before = hashTree(fx.profile);
	const result = await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock, deps: { log: (line) => logs.push(line) } }));
	eq(result.status, "fail-open", "status");
	eq(result.detail, "too-few-files", "detail");
	eq(logs.length, 1, "fail-open 只记一行日志");
	eq(snapshotIds(fx), [], "不应产生快照目录");
	eq(hashTree(fx.profile), before, "profile 字节不变");
});

// ---------------------------------------------------------------- 组 5 · 保留 5 份 / 回滚两步确认

console.log("\n── 组 5 · 保留与回滚（A1-06 / A1-08 / A1-09）────────────────────");

await checkAsync("A1-06 保留最近 5 份：第 6 次认证后最旧一份被清", async () => {
	const fx = makeFixture();
	const clock = makeClock();
	const ids = [];
	for (let i = 0; i < 6; i++) {
		const result = await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock }));
		assert(result.certified === true, `第 ${i + 1} 次认证失败：${result.status}/${result.reason}`);
		ids.push(result.snapshotId);
		clock.advance(60_000);
	}
	const remaining = snapshotIds(fx);
	eq(remaining.length, KEEP_SNAPSHOTS, "快照目录数 = 5");
	assert(!remaining.includes(ids[0]), `最旧一份 ${ids[0]} 应被清掉`);
	assert(remaining.includes(ids[5]), "最新一份应保留");
	const state = readState({ dshHome: fx.home, profileDir: fx.profile });
	eq(state.snapshots.length, KEEP_SNAPSHOTS, "state.snapshots 长度");
	eq(state.currentId, ids[5], "currentId = 最新");
	return remaining.join(", ");
});

await checkAsync("A1-08 回滚不带 --yes → 只打印差异，profile 0 字节变化、无 pre-rollback", async () => {
	const fx = makeFixture();
	const clock = makeClock();
	await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock }));
	clock.advance(60_000);
	writeFileSync(join(fx.profile, "cordis.patch.yml"), "plugins:\n  - one\n  - two\n  - hand-edited\n", "utf8");
	const before = hashTree(fx.profile);
	const deps = cliDeps({ now: clock.now, health: unhealthy, startEngine: async () => ({ ok: true }), waitForEngine: async () => true });
	const code = await runCli(["--rollback", "--home", fx.home, ...CLI()], deps);
	eq(code, 0, "未带 --yes 应 exit 0（预览成功）");
	assert(deps.output().includes("未写盘"), `输出应明确说明未写盘，实际：${deps.output()}`);
	assert(deps.output().includes("hand-edited"), "预览应列出用户手改的行");
	eq(hashTree(fx.profile), before, "profile 0 字节变化");
	eq(snapshotIds(fx).filter((id) => id.startsWith("pre-rollback-")), [], "不应有 pre-rollback 目录");
});

await checkAsync("A1-08 回滚带 --yes → 恢复白名单文件 + 自动 pre-rollback 快照", async () => {
	const fx = makeFixture();
	const clock = makeClock();
	const original = readFileSync(join(fx.profile, "cordis.patch.yml"), "utf8");
	await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock }));
	clock.advance(60_000);
	writeFileSync(join(fx.profile, "cordis.patch.yml"), "plugins:\n  - one\n  - two\n  - hand-edited\n", "utf8");
	const deps = cliDeps({ now: clock.now, health: unhealthy, startEngine: async () => ({ ok: true, message: "已启动" }), waitForEngine: async () => true });
	const code = await runCli(["--rollback", "--yes", "--home", fx.home, ...CLI()], deps);
	eq(code, 0, `带 --yes 应成功，输出：${deps.output()}`);
	eq(readFileSync(join(fx.profile, "cordis.patch.yml"), "utf8"), original, "白名单文件应恢复成快照内容");
	const pre = snapshotIds(fx).filter((id) => id.startsWith("pre-rollback-"));
	eq(pre.length, 1, "应自动写 1 份 pre-rollback");
	const state = readState({ dshHome: fx.home, profileDir: fx.profile });
	eq(state.phase, "rollback-applied", "phase");
	return pre[0];
});

await checkAsync("A1-09 回滚后引擎起不来 → exit 1、pre-rollback 保留、打印路径与两条命令", async () => {
	const fx = makeFixture();
	const clock = makeClock();
	await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock }));
	clock.advance(60_000);
	writeFileSync(join(fx.profile, "cordis.patch.yml"), "plugins:\n  - broken\n", "utf8");
	const deps = cliDeps({ now: clock.now, health: unhealthy, startEngine: async () => ({ ok: false, message: "启动失败" }), waitForEngine: async () => false });
	const code = await runCli(["--rollback", "--yes", "--home", fx.home, ...CLI()], deps);
	eq(code, 1, "引擎起不来应 exit 1");
	const pre = snapshotIds(fx).filter((id) => id.startsWith("pre-rollback-"));
	eq(pre.length, 1, "pre-rollback 必须保留");
	const output = norm(deps.output());
	assert(output.includes(`pre-rollback-`), "输出应打印 pre-rollback 路径");
	assert(output.includes("--to"), "输出应打印两条可复制的命令");
	assert(output.includes("rescue-daemon.log"), "输出应打印引擎日志路径");
	const state = readState({ dshHome: fx.home, profileDir: fx.profile });
	eq(state.phase, "rollback-failed", "phase");
	// 恢复本身已经完成（失败的是启动），pre-rollback 快照能撤销它
	eq(readFileSync(join(fx.profile, "cordis.patch.yml"), "utf8"), "plugins:\n  - one\n  - two\n", "白名单文件已恢复");
});

await checkAsync("A1-08 --rollback --to <较早 id> → 恢复到指定快照而不是 currentId", async () => {
	const fx = makeFixture();
	const clock = makeClock();
	const first = await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock }));
	clock.advance(60_000);
	writeFileSync(join(fx.profile, "cordis.patch.yml"), "plugins:\n  - one\n  - two\n  - three\n", "utf8");
	const second = await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock }));
	assert(first.snapshotId !== second.snapshotId, "两次认证应产生不同快照");
	writeFileSync(join(fx.profile, "cordis.patch.yml"), "plugins:\n  - broken\n", "utf8");
	const deps = cliDeps({ now: clock.now, health: unhealthy, startEngine: async () => ({ ok: true }), waitForEngine: async () => true });
	const code = await runCli(["--rollback", "--yes", "--to", first.snapshotId, "--home", fx.home, ...CLI()], deps);
	eq(code, 0, `--to 指定旧快照应成功：${deps.output()}`);
	eq(readFileSync(join(fx.profile, "cordis.patch.yml"), "utf8"), "plugins:\n  - one\n  - two\n", "应恢复成较早快照的内容");
});

await checkAsync("回滚前现场快照保留 10 份（第 11 次回滚后最旧一份被清）", async () => {
	const fx = makeFixture();
	const clock = makeClock();
	await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock }));
	const preIds = [];
	for (let i = 0; i < 11; i++) {
		clock.advance(1_000);
		const deps = cliDeps({ now: clock.now, health: unhealthy, startEngine: async () => ({ ok: true }), waitForEngine: async () => true });
		const code = await runCli(["--rollback", "--yes", "--home", fx.home, ...CLI()], deps);
		assert(code === 0, `第 ${i + 1} 次回滚失败：${deps.output()}`);
		const state = readState({ dshHome: fx.home, profileDir: fx.profile });
		eq(state.phase, "rollback-applied", `第 ${i + 1} 次 phase`);
		preIds.push(state.preRollbackId);
	}
	const dirs = snapshotIds(fx).filter((id) => id.startsWith("pre-rollback-"));
	eq(dirs.length, 10, "pre-rollback 目录数 = 10");
	assert(!dirs.includes(preIds[0]), `最旧一份 ${preIds[0]} 应被清掉`);
	const state = readState({ dshHome: fx.home, profileDir: fx.profile });
	eq(state.snapshots.filter((entry) => entry.kind === "pre-rollback").length, 10, "state 里 pre-rollback 10 份");
});

// ---------------------------------------------------------------- 组 6 · 差异 / 回滚前置 / 脱敏

console.log("\n── 组 6 · 差异 / 回滚前置 / 脱敏（A1-07 / A1-10 / A1-11）────────");

await checkAsync("A1-10 --diff 三类差异：added / removed / changed + patch 行差", async () => {
	const fx = makeFixture();
	const clock = makeClock();
	const result = await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock }));
	writeFileSync(join(fx.profile, "cordis.yml"), "plugins:\n  - extra\n", "utf8"); // added
	rmSync(join(fx.profile, "pnpm-lock.yaml")); // removed
	writeFileSync(join(fx.profile, "cordis.patch.yml"), "plugins:\n  - one\n  - two\n  - three\n", "utf8"); // changed
	const diff = diffSnapshot({ dshHome: fx.home, profileDir: fx.profile, toId: result.snapshotId });
	assert(diff.ok === true, `diff 应成功：${diff.reason}`);
	eq(diff.changes.length, 3, "changes 长度");
	eq(diff.added, ["cordis.yml"], "added");
	eq(diff.removed, ["pnpm-lock.yaml"], "removed");
	eq(diff.changed, ["cordis.patch.yml"], "changed");
	assert(diff.patchLines !== null, "应有 patch 行差");
	assert(diff.patchLines.added.includes("  - three"), `patch 新增行应含 "  - three"，实际 ${JSON.stringify(diff.patchLines.added)}`);
	// CLI 也走同一份数据
	const deps = cliDeps({ now: clock.now });
	const code = await runCli(["--diff", "--json", "--home", fx.home, ...CLI()], deps);
	eq(code, 0, "--diff 退出码");
	eq(JSON.parse(deps.output()).changes.length, 3, "--diff --json changes 长度");
});

await checkAsync("A1-07 回滚时引擎未停 → exit 2 且 profile 0 字节变化", async () => {
	const fx = makeFixture();
	const clock = makeClock();
	await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock }));
	writeFileSync(join(fx.profile, "cordis.patch.yml"), "plugins:\n  - broken\n", "utf8");
	const before = hashTree(fx.profile);
	const deps = cliDeps({ now: clock.now, health: healthy });
	const code = await runCli(["--rollback", "--yes", "--home", fx.home, ...CLI()], deps);
	eq(code, 2, "引擎未停应 exit 2");
	assert(deps.output().includes("仍在运行"), `输出应说明引擎仍在运行，实际：${deps.output()}`);
	eq(hashTree(fx.profile), before, "profile 0 字节变化");
	eq(snapshotIds(fx).filter((id) => id.startsWith("pre-rollback-")), [], "不应有 pre-rollback 目录");
});

await checkAsync("A1-11 脱敏：快照字节里 sk- / .credentials / sessions/ 0 命中", async () => {
	const fx = makeFixture({ withDecoys: true });
	const clock = makeClock();
	const result = await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock }));
	assert(result.certified === true, "应认证成功");
	const texts = slotTexts(fx);
	const hits = [];
	for (const { rel, text } of texts) {
		if (text.includes("sk-")) hits.push(`${rel}:sk-`);
		if (text.includes(".credentials")) hits.push(`${rel}:.credentials`);
		if (text.includes("sessions/")) hits.push(`${rel}:sessions/`);
	}
	eq(hits, [], "快照里不应出现凭据/会话特征串");
	const describe = describeState({ dshHome: fx.home, profileDir: fx.profile });
	eq(describe.currentId, result.snapshotId, "describeState.currentId");
	return `${texts.length} 个快照文件全部干净`;
});

await checkAsync("A1-10 没有快照时 --diff 明确报 no-snapshot（不伪造差异）", async () => {
	const fx = makeFixture();
	const deps = cliDeps();
	const code = await runCli(["--diff", "--json", "--home", fx.home, ...CLI()], deps);
	eq(code, 1, "没有快照应 exit 1");
	eq(JSON.parse(deps.output()).reason, "no-snapshot", "reason");
});

await checkAsync("A1-10 --diff --to <id> 可对比任意历史快照", async () => {
	const fx = makeFixture();
	const clock = makeClock();
	const first = await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock }));
	clock.advance(60_000);
	writeFileSync(join(fx.profile, "cordis.patch.yml"), "plugins:\n  - one\n  - two\n  - three\n", "utf8");
	await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock }));
	writeFileSync(join(fx.profile, "cordis.patch.yml"), "plugins:\n  - one\n  - two\n  - three\n  - four\n", "utf8");
	const deps = cliDeps({ now: clock.now });
	const code = await runCli(["--diff", "--json", "--to", first.snapshotId, "--home", fx.home, ...CLI()], deps);
	eq(code, 0, "--diff --to 退出码");
	const parsed = JSON.parse(deps.output());
	eq(parsed.id, first.snapshotId, "diff.id");
	eq(parsed.changed, ["cordis.patch.yml"], "changed");
	assert(parsed.patchLines.added.includes("  - four"), "patch 行差应含 4 行版新增");
});

await checkAsync("A1-11 --status --json 输出同样不含凭据/会话特征串", async () => {
	const fx = makeFixture({ withDecoys: true });
	const clock = makeClock();
	await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock }));
	const deps = cliDeps({ now: clock.now });
	const code = await runCli(["--status", "--json", "--home", fx.home, ...CLI()], deps);
	eq(code, 0, "--status --json 退出码");
	const text = deps.output();
	assert(!text.includes("sk-"), "status JSON 不应含 sk-");
	assert(!text.includes(".credentials"), "status JSON 不应含 .credentials");
	assert(!text.includes("sessions/"), "status JSON 不应含 sessions/");
});

await checkAsync("A1-07 回滚前置优先于 --yes：引擎未停时不带 --yes 也 exit 2", async () => {
	const fx = makeFixture();
	const clock = makeClock();
	await maybeCertify(certifyOptions({ home: fx.home, profile: fx.profile, clock }));
	const before = hashTree(fx.profile);
	const deps = cliDeps({ now: clock.now, health: healthy });
	const code = await runCli(["--rollback", "--home", fx.home, ...CLI()], deps);
	eq(code, 2, "引擎未停应 exit 2");
	eq(hashTree(fx.profile), before, "profile 0 字节变化");
});

// ---------------------------------------------------------------- 收尾

for (const root of tmpRoots) {
	try {
		rmSync(root, { recursive: true, force: true });
	} catch {
		/* 清理失败不影响结论 */
	}
}

console.log(`\n断言 ${checks} 条，失败 ${failures.length} 条`);
if (failures.length > 0) {
	for (const failure of failures) console.error(`FAIL: ${failure}`);
	process.exit(1);
}
console.log("全部通过（0 FAIL）。");
process.exit(0);
