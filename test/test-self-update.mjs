#!/usr/bin/env node
/**
 * test-self-update.mjs — 自更新流程的契约测试（离线：无网络、无 pnpm、无真实进程）。
 *
 * 覆盖的"红线"（每条都对应一个真实事故可能性）：
 *   ① 只认 https + SRI 摘要；名字不符 / 无摘要 / http 一律拒（CWE-494 同族）
 *   ② 不做降级（除显式 allowDowngrade）；同版本判 up-to-date，不重复下载
 *   ③ 通道靠 dist-tag 选：1.3.x 起 web 与 desktop 都跟核心 latest（desktop 通道是 1.2.x 旧件；形态未知也按 latest）
 *   ④ 本地 tgz 必须显式确认；确认后状态标 source=local-file（明写"未经权威源比对"）
 *   ⑤ 桌面形态**不自己装**（profile 由 Electron 独占）→ 只提示，不给 --now
 *   ⑥ worker 顺序固定：停引擎 → 装 → 健康检查 → 重启；任一步失败必须回滚并落 failed
 *   ⑦ 状态文件原子写 + 坏数据自愈（不沿用半截状态）
 *
 * 用法：node test-self-update.mjs
 * 退出码：0 = 全绿；1 = 有 FAIL。
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_SHADOW_TIMEOUT_MS,
	NPM_REGISTRY,
	PHASES,
	RECEIPT_KEEP,
	RECEIPT_SCHEMA,
	SELF_UPDATE_LOCK_TTL_MS,
	SELF_UPDATE_SCHEMA,
	acquireSelfUpdateLock,
	canSelfApply,
	checkForUpdate,
	decide,
	distTagForForm,
	engineDeps,
	evaluateCandidate,
	handoffSelfUpdateLock,
	isStaleState,
	localCandidate,
	lockPath,
	nowPreflight,
	profileNameOf,
	promptText,
	readLatestReceipt,
	readReceipts,
	readSelfUpdateLock,
	readSelfUpdateStatus,
	readState,
	receiptId,
	receiptSummary,
	receiptsDir,
	releaseSelfUpdateLock,
	runWorker,
	scrubReceipt,
	selfUpdateTestSpec,
	spawnDetachedWorker,
	stageCandidate,
	statePath,
	statusText,
	testResultReusable,
	writeReceipt,
	writeState
} from "../lib/self-update.mjs";
import { parseEngineProcessFacts } from "../lib/enginectl.mjs";
import { parseArgs } from "../bin/drydock-update.mjs";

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

const TMP = mkdtempSync(join(tmpdir(), "drydock-self-update-"));
const DSH_HOME = join(TMP, ".dsh");
mkdirSync(DSH_HOME, { recursive: true });
process.on("exit", () => {
	try {
		rmSync(TMP, { recursive: true, force: true });
	} catch {
		/* 清理失败不影响结论 */
	}
});

const NAME = "dsh-drydock";
const INTEGRITY = "sha512-abc123";
const packument = (versions, tags) => ({
	name: NAME,
	"dist-tags": tags,
	versions: Object.fromEntries(
		Object.entries(versions).map(([v, tarball]) => [v, { dist: { tarball, integrity: INTEGRITY, shasum: "a".repeat(40) } }])
	)
});
const goodPackument = packument(
	{ "1.2.0": `https://registry.npmjs.org/${NAME}/-/${NAME}-1.2.0.tgz`, "1.1.0-desktop.3": `https://registry.npmjs.org/${NAME}/-/${NAME}-1.1.0-desktop.3.tgz` },
	{ latest: "1.2.0", next: "1.2.1-rc.1", desktop: "1.1.0-desktop.3" }
);

// ── ① 通道与能力 ──────────────────────────────────────────
await verify("通道 → dist-tag：1.3.x 起 web=latest / desktop=latest / unknown=latest（desktop 通道是旧件）", () => {
	eq([distTagForForm("web"), distTagForForm("desktop"), distTagForForm("unknown"), distTagForForm("x")], ["latest", "latest", "latest", "latest"], "映射");
});

await verify("只有 web 形态允许自己装（桌面 profile 由 Electron 独占）", () => {
	eq([canSelfApply("web"), canSelfApply("desktop"), canSelfApply("unknown")], [true, false, false], "canSelfApply");
});

// ── ② 候选门禁 ────────────────────────────────────────────
await verify("名字不符 → name-mismatch（防同名镜像/拼写劫持）", () => {
	const r = evaluateCandidate({ name: "drx", currentVersion: "1.0.0", form: "web", packument: goodPackument });
	eq(r.code, "name-mismatch", "code");
});

await verify("通道没有对应 dist-tag → no-channel-version（不猜版本）", () => {
	const p = packument({ "1.2.0": "https://x/y.tgz" }, { next: "1.2.0" });
	const r = evaluateCandidate({ name: NAME, currentVersion: "1.0.0", form: "desktop", packument: p });
	eq(r.code, "no-channel-version", "code");
});

await verify("tarball 是 http → tarball-not-https", () => {
	const p = packument({ "1.2.0": `http://registry.npmjs.org/${NAME}/-/${NAME}-1.2.0.tgz` }, { latest: "1.2.0" });
	eq(evaluateCandidate({ name: NAME, currentVersion: "1.0.0", form: "web", packument: p }).code, "tarball-not-https", "code");
});

await verify("缺 dist.integrity → no-integrity（没有摘要就无法发现替换）", () => {
	const p = { name: NAME, "dist-tags": { latest: "1.2.0" }, versions: { "1.2.0": { dist: { tarball: `https://r/${NAME}-1.2.0.tgz` } } } };
	eq(evaluateCandidate({ name: NAME, currentVersion: "1.0.0", form: "web", packument: p }).code, "no-integrity", "code");
});

await verify("同版本 → up-to-date（不重复下载）", () => {
	const r = evaluateCandidate({ name: NAME, currentVersion: "1.2.0", form: "web", packument: goodPackument });
	eq(r.code, "up-to-date", "code");
});

await verify("降级默认拒绝；allowDowngrade 才放行", () => {
	const refused = evaluateCandidate({ name: NAME, currentVersion: "2.0.0", form: "web", packument: goodPackument });
	eq(refused.code, "downgrade-refused", "code");
	const allowed = evaluateCandidate({ name: NAME, currentVersion: "2.0.0", form: "web", packument: goodPackument, allowDowngrade: true });
	eq(allowed.ok, true, "ok");
	eq(allowed.target.version, "1.2.0", "target");
});

await verify("正常更新：1.3.x 起 web 与 desktop 都取 latest 通道", () => {
	const web = evaluateCandidate({ name: NAME, currentVersion: "1.1.0-desktop.1", form: "web", packument: goodPackument });
	eq([web.ok, web.target.version, web.channel], [true, "1.2.0", "latest"], "web");
	const desk = evaluateCandidate({ name: NAME, currentVersion: "1.1.0-desktop.1", form: "desktop", packument: goodPackument });
	eq([desk.ok, desk.target.version, desk.channel], [true, "1.2.0", "latest"], "desktop");
});

// ── ③ 查源（注入 getJson，断言只走 https + 名字编码）─────
await verify("checkForUpdate 只请求 https 权威源且对包名编码", async () => {
	const seen = [];
	const r = await checkForUpdate({
		name: NAME,
		currentVersion: "1.0.0",
		form: "web",
		getJson: async (url) => {
			seen.push(url);
			return goodPackument;
		}
	});
	eq(seen.length, 1, "请求次数");
	if (!seen[0].startsWith(`${NPM_REGISTRY}/${NAME}`)) throw new Error(`URL 不对：${seen[0]}`);
	eq(r.target.version, "1.2.0", "target");
});

// ── ④ 状态文件 ────────────────────────────────────────────
await verify("状态原子写 + 读回一致（不留 .tmp）", () => {
	const state = { phase: "pending", targetVersion: "1.2.0", currentVersion: "1.0.0" };
	const w = writeState(state, { dshHome: DSH_HOME });
	eq(w.ok, true, "write.ok");
	const back = readState({ dshHome: DSH_HOME });
	eq([back.schema, back.phase, back.targetVersion], [SELF_UPDATE_SCHEMA, "pending", "1.2.0"], "读回");
	const leftovers = ["self-update.json.tmp-1"].filter((f) => existsSync(join(DSH_HOME, ".drydock", f)));
	eq(leftovers, [], "无 tmp 残留");
});

await verify("坏 JSON / schema 不符 → 自愈为 null（不沿用半截状态）", () => {
	writeFileSync(statePath(DSH_HOME), "{ 坏掉");
	eq(readState({ dshHome: DSH_HOME }), null, "坏 JSON");
	writeFileSync(statePath(DSH_HOME), JSON.stringify({ schema: 999, phase: "pending", targetVersion: "9.9.9" }));
	eq(readState({ dshHome: DSH_HOME }), null, "schema 不符");
	writeFileSync(statePath(DSH_HOME), JSON.stringify({ schema: SELF_UPDATE_SCHEMA, phase: "nonsense", targetVersion: "9.9.9" }));
	eq(readState({ dshHome: DSH_HOME }), null, "阶段非法");
});

// ── ⑤ 决策与提示文案 ──────────────────────────────────────
await verify("决策：later 放行；web 上 now 放行；桌面 now 拒绝", () => {
	const web = { form: "web", targetVersion: "1.2.0", currentVersion: "1.0.0" };
	eq(decide(web, "later").ok, true, "later");
	eq(decide(web, "now").state.decision, "now", "now");
	const desk = { form: "desktop", targetVersion: "1.2.0", currentVersion: "1.0.0" };
	const d = decide(desk, "now");
	eq([d.ok, d.code], [false, "desktop-delegated"], "桌面拒绝");
	eq(decide(web, "tomorrow").code, "bad-decision", "非法决策");
});

await verify("提示文案：web 给「现在/稍后」+ 重启影响；桌面明说不自动装", () => {
	const web = promptText({ form: "web", targetVersion: "1.2.0", currentVersion: "1.0.0", channel: "latest", registry: NPM_REGISTRY, integrity: INTEGRITY });
	if (!/\[现在\].*--now/.test(web) || !/\[稍后\].*--later/.test(web)) throw new Error(`web 文案缺现在/稍后：${web}`);
	if (!/3080/.test(web)) throw new Error("web 文案没写重启影响");
	const desk = promptText({ form: "desktop", targetVersion: "1.1.0-desktop.3", currentVersion: "1.1.0-desktop.1", channel: "desktop", registry: NPM_REGISTRY, integrity: INTEGRITY });
	if (!/桌面形态/.test(desk) || !/不会自己装|不会自己/.test(desk)) throw new Error(`桌面文案不对：${desk}`);
	if (/\[现在\]/.test(desk)) throw new Error("桌面文案不该出现「现在」按钮");
	return "两套文案正确";
});

await verify("本地 tgz：不给 --accept-local 就拒；给了标 source=local-file", async () => {
	const file = join(TMP, "dsh-drydock-1.2.0.tgz");
	writeFileSync(file, "not-a-real-tgz");
	const no = await localCandidate({ file, name: NAME, currentVersion: "1.0.0", form: "web", dshHome: DSH_HOME });
	eq([no.ok, no.code], [false, "local-needs-ack"], "未确认");
	const yes = await localCandidate({ file, name: NAME, currentVersion: "1.0.0", form: "web", acceptLocal: true, dshHome: DSH_HOME });
	eq([yes.ok, yes.target.local], [true, true], "已确认");
	// 版本号从文件名解析（否则 UI 会显示 "1.2.0 → local:C:\..." 这种没法看的东西）
	eq([yes.target.version, yes.target.versionFromFilename], ["1.2.0", true], "文件名解析版本");
	const missing = await localCandidate({ file: join(TMP, "nope.tgz"), name: NAME, currentVersion: "1.0.0", form: "web", acceptLocal: true, dshHome: DSH_HOME });
	eq(missing.code, "local-missing", "文件不存在");
});

await verify("本地 tgz 文件名带通道后缀也能解出完整版本；解析不出就退回 local:<文件名>（不假装知道）", async () => {
	const desk = join(TMP, "dsh-drydock-1.1.0-desktop.2.tgz");
	writeFileSync(desk, "x");
	const a = await localCandidate({ file: desk, name: NAME, currentVersion: "1.1.0-desktop.1", form: "desktop", acceptLocal: true, dshHome: DSH_HOME });
	eq([a.target.version, a.target.versionFromFilename], ["1.1.0-desktop.2", true], "通道后缀");
	const weird = join(TMP, "some-build.tgz");
	writeFileSync(weird, "x");
	const b = await localCandidate({ file: weird, name: NAME, currentVersion: "1.0.0", form: "web", acceptLocal: true, dshHome: DSH_HOME });
	eq([b.target.version, b.target.versionFromFilename], ["local:some-build.tgz", false], "退回文件名");
});

// ── ⑥ worker 状态机 ───────────────────────────────────────
/**
 * 1.2.0（B2）：runWorker 新增 phase 0（活跃 turn 探测）与 phase 1（shadow boot），
 * 两者默认都走真实实现（读会话目录 / 起隔离引擎）。单测一律注入，保证：
 *   · 不 spawn 真引擎、不联网、不读真实 ~/.dsh；
 *   · 顺序断言里能看到 `turn` / `shadow` 调用（shadow 必须在 stop 之前）。
 */
const idleTurn = () => ({ state: "idle", sessions: [], staleSessions: [], reason: null, available: true, source: "sessions" });
const okShadow = (over = {}) => ({ ok: true, phase: "done", ms: 120, port: 33091, cleanup: { ok: true, leftovers: [], kept: false }, reason: null, ...over });
function makeRecorder({ failInstall = false, unhealthy = false, startThrows = false, turn = idleTurn(), shadowResult = null, shadowThrows = false } = {}) {
	const calls = [];
	const run = async (cmd, args) => {
		calls.push({ kind: "run", cmd, args: [...args] });
		// failInstall：**只让第一次安装失败**，之后的回滚照常成功 —— 这是现实里最常见的形态
		// （新版本装不上，旧版本还能装回去）。全失败的极端情况由下一条断言覆盖。
		if (failInstall && calls.filter((c) => c.kind === "run").length === 1) return { ok: false, code: 1 };
		return { ok: true, code: 0 };
	};
	const deps = {
		run,
		detectActiveTurns: async () => {
			calls.push({ kind: "turn" });
			return turn;
		},
		shadowBoot: async () => {
			calls.push({ kind: "shadow" });
			if (shadowThrows) throw new Error("预演炸了");
			return shadowResult ?? okShadow();
		},
		stopEngine: async () => {
			calls.push({ kind: "stop" });
			return { ok: true, message: "已停" };
		},
		startEngine: async () => {
			calls.push({ kind: "start" });
			// startThrows：模拟 1.1.2 的真实缺陷 —— startEngine 收到错误参数形状直接抛错
			if (startThrows) throw new Error('The "path" argument must be of type string. Received undefined');
			// 1.2.5（W-9）：startEngine 自己等端口就绪（enginectl 内部 waitForEngine，最多 20s），
			// runWorker 不再调第二层 waitForEngine；不健康由 startEngine 返回 ok:false 表达。
			return unhealthy ? { ok: false, message: "引擎未能就绪" } : { ok: true, message: "已起" };
		},
		waitForEngine: async () => {
			calls.push({ kind: "wait" });
			return unhealthy ? false : true;
		},
		health: async () => {
			calls.push({ kind: "health" });
			return { ok: true };
		}
	};
	return { calls, deps };
}

const baseState = (over = {}) => ({
	phase: "pending",
	form: "web",
	channel: "latest",
	currentVersion: "1.1.0-desktop.1",
	targetVersion: "1.2.0",
	stagedFile: join(TMP, "dsh-drydock-1.2.0.tgz"),
	...over
});

await verify("worker 顺序：停引擎 → 装新包 → 重启 → 等健康；安装参数含暂存 tgz 与最小发布年龄豁免", async () => {
	writeState(baseState(), { dshHome: DSH_HOME });
	const { calls, deps } = makeRecorder();
	const r = await runWorker({ state: readState({ dshHome: DSH_HOME }), dshHome: DSH_HOME, profileDir: join(DSH_HOME, "profiles", "web"), deps });
	eq(r.ok, true, "ok");
	const order = calls.map((c) => c.kind);
	const iStop = order.indexOf("stop");
	const iRun = order.indexOf("run");
	const iStart = order.indexOf("start");
	if (!(iStop >= 0 && iRun > iStop && iStart > iRun)) throw new Error(`顺序不对：${order.join(" → ")}`);
	const install = calls.find((c) => c.kind === "run");
	if (!install.args.includes("--config.minimumReleaseAge=0")) throw new Error(`安装参数缺最小发布年龄豁免：${install.args.join(" ")}`);
	if (!install.args.includes(baseState().stagedFile)) throw new Error("安装参数里没有暂存 tgz");
	// 2026-11-29 回归：`dsh plugin --profile` 只认 profile **名**，传绝对路径会被 dsh 拒（invalid profile name）
	const profileIndex = install.args.indexOf("--profile");
	if (profileIndex < 0) throw new Error("安装命令缺 --profile");
	const profileArg = install.args[profileIndex + 1];
	eq(profileArg, "web", "--profile 必须是 profile 名（web），不能是绝对路径");
	if (String(profileArg).includes("profiles") || String(profileArg).includes(":\\")) throw new Error(`--profile 收到了路径：${profileArg}`);
	eq(readState({ dshHome: DSH_HOME }).phase, "applied", "落 applied");
	return order.join(" → ");
});

await verify("安装失败 → 自动回滚到 currentVersion，落 failed", async () => {
	writeState(baseState(), { dshHome: DSH_HOME });
	const { calls, deps } = makeRecorder({ failInstall: true });
	const r = await runWorker({ state: readState({ dshHome: DSH_HOME }), dshHome: DSH_HOME, profileDir: join(DSH_HOME, "profiles", "web"), deps });
	eq(r.ok, false, "ok=false");
	const rollbackCall = calls.filter((c) => c.kind === "run").at(-1);
	if (!rollbackCall.args.join(" ").includes("dsh-drydock@1.1.0-desktop.1")) throw new Error(`回滚命令不对：${rollbackCall.args.join(" ")}`);
	const state = readState({ dshHome: DSH_HOME });
	eq([state.phase, state.rollback?.ok], ["failed", true], "落 failed + 回滚成功");
});

await verify("回滚本身也失败 → 如实落 failed（不谎报已回滚），并写明错误", async () => {
	writeState(baseState(), { dshHome: DSH_HOME });
	const calls = [];
	const deps = {
		run: async (cmd, args) => {
			calls.push(args.join(" "));
			return { ok: false, code: 1 };
		},
		health: async () => ({ ok: true }),
		stopEngine: async () => ({ ok: true }),
		detectActiveTurns: async () => idleTurn(),
		shadowBoot: async () => okShadow()
	};
	const r = await runWorker({ state: readState({ dshHome: DSH_HOME }), dshHome: DSH_HOME, profileDir: join(DSH_HOME, "profiles", "web"), deps });
	eq([r.ok, r.code], [false, "install-failed"], "结论");
	const state = readState({ dshHome: DSH_HOME });
	eq([state.phase, state.rollback?.ok], ["failed", false], "回滚失败如实记录");
	if (!String(state.lastError ?? "").includes("安装失败")) throw new Error(`lastError 没写清：${state.lastError}`);
	return `${calls.length} 次子进程尝试均失败，状态如实`;
});

await verify("profileNameOf：profile 目录 → profile 名；非法值抛错（2026-11-29 真机 bug 的回归）", async () => {
	eq(profileNameOf(join(DSH_HOME, "profiles", "web")), "web", "web");
	// 反斜杠路径是 Windows 宿主的路径形态（lib 用宿主 path.basename）：Windows 上照旧钉死原样例；
	// POSIX 宿主上改用宿主路径 + 尾斜杠来验证同一条「尾分隔符可容忍」逻辑（不是跳过，是等价真实断言）。
	if (process.platform === "win32") {
		eq(profileNameOf("C:\\Users\\x\\.dsh\\profiles\\desktop\\"), "desktop", "反斜杠 + 尾斜杠");
	} else {
		eq(profileNameOf(`${join(DSH_HOME, "profiles", "desktop")}/`), "desktop", "POSIX 尾斜杠");
	}
	let threw = null;
	try {
		profileNameOf("");
	} catch (error) {
		threw = error;
	}
	if (!threw) throw new Error("空值应抛错");
	let bad = null;
	try {
		profileNameOf(join(DSH_HOME, "profiles"));
	} catch (error) {
		bad = error;
	}
	if (!bad) throw new Error("profiles 目录本身应被拒绝");
	return "web / desktop 正常，空值与 profiles 抛错";
});

await verify("安装失败时把子进程输出尾部写进步骤 detail（不再只有退出码）", async () => {
	writeState(baseState(), { dshHome: DSH_HOME });
	const deps = {
		run: async () => ({ ok: false, code: 1, output: 'dsh: invalid profile name "C:\\Users\\x\\profiles\\web"' }),
		health: async () => ({ ok: true }),
		stopEngine: async () => ({ ok: true }),
		detectActiveTurns: async () => idleTurn(),
		shadowBoot: async () => okShadow()
	};
	await runWorker({ state: readState({ dshHome: DSH_HOME }), dshHome: DSH_HOME, profileDir: join(DSH_HOME, "profiles", "web"), deps });
	const state = readState({ dshHome: DSH_HOME });
	const installStep = (state.steps ?? []).find((s) => s.name === "安装新版本");
	if (!String(installStep?.detail ?? "").includes("invalid profile name")) throw new Error(`detail 没带输出尾部：${installStep?.detail}`);
	return "输出尾部已落盘";
});

await verify("陈旧状态（目标 ≤ 已装版本）→ 不提示、状态文案显示无更新（2026-11-29 管理台误报回归）", async () => {
	const stale = { ...baseState(), phase: "failed", currentVersion: "1.1.0-desktop.3", targetVersion: "1.1.0" };
	if (!isStaleState(stale, "1.1.0")) throw new Error("应判定为陈旧");
	if (isStaleState(stale, "1.0.4")) throw new Error("当前更旧时不应判陈旧");
	if (isStaleState({ ...stale, phase: "pending" }, "1.1.0") !== true) throw new Error("pending 也要判陈旧");
	if (isStaleState(null, "1.1.0")) throw new Error("null 不判陈旧");
	// 1.1.3：running 且刚起步 → **不算陈旧**（否则「装完还没重启完」的窗口会被误报成 applied）
	const freshRunning = { ...baseState(), phase: "running", currentVersion: "1.1.0", targetVersion: "1.1.0", startedAt: new Date(1_000_000).toISOString() };
	if (isStaleState(freshRunning, "1.1.0", { now: 1_000_000 + 30_000 }) !== false) throw new Error("刚起步的 running 不该判陈旧");
	// 久拖不动的 running（worker 崩了）→ 仍按陈旧处理
	if (isStaleState(freshRunning, "1.1.0", { now: 1_000_000 + 30 * 60_000 }) !== true) throw new Error("久拖的 running 应判陈旧");
	eq(promptText({ ...stale, phase: "applied", stale: true }), "", "applied/stale 不弹提示");
	eq(promptText(stale).length > 0, true, "未标 stale 的 failed 仍按原逻辑（由调用方先判定）");
	eq(statusText({ ...stale, phase: "applied", stale: true }).includes("没有待处理"), true, "状态文案");
	return "陈旧状态不提示";
});

await verify("新版本重启后不健康 → 回滚并落 failed（不让用户卡在坏版本上）", async () => {
	writeState(baseState(), { dshHome: DSH_HOME });
	const { calls, deps } = makeRecorder({ unhealthy: true });
	const r = await runWorker({ state: readState({ dshHome: DSH_HOME }), dshHome: DSH_HOME, profileDir: join(DSH_HOME, "profiles", "web"), deps });
	eq([r.ok, r.code], [false, "unhealthy"], "结论");
	const rollbacks = calls.filter((c) => c.kind === "run").filter((c) => c.args.join(" ").includes("@1.1.0-desktop.1"));
	eq(rollbacks.length, 1, "回滚一次");
	eq(readState({ dshHome: DSH_HOME }).phase, "failed", "落 failed");
	// 1.2.5（W-9）：只等一层 —— 不再出现第二次 wait；start 两次（新版本失败一次 + 回滚后拉起旧版本一次）
	eq(calls.filter((c) => c.kind === "wait").length, 0, "无第二层 waitForEngine");
	eq(calls.filter((c) => c.kind === "start").length, 2, "start 两次");
});

await verify("桌面形态 worker 直接拒绝（不碰引擎、不装东西）", async () => {
	const { calls, deps } = makeRecorder();
	const r = await runWorker({ state: baseState({ form: "desktop" }), dshHome: DSH_HOME, profileDir: join(DSH_HOME, "profiles", "desktop"), deps });
	eq([r.ok, r.code], [false, "desktop-delegated"], "结论");
	eq(calls.length, 0, "零外部动作");
});

await verify("没有暂存包 → 直接 failed，不执行任何引擎操作", async () => {
	writeState(baseState({ stagedFile: null }), { dshHome: DSH_HOME });
	const { calls, deps } = makeRecorder();
	const r = await runWorker({ state: readState({ dshHome: DSH_HOME }), dshHome: DSH_HOME, profileDir: join(DSH_HOME, "profiles", "web"), deps });
	eq([r.ok, r.code], [false, "no-staged-file"], "结论");
	eq(calls.length, 0, "零外部动作");
});

// ── ⑦ status 文案 ─────────────────────────────────────────
await verify("statusText：无状态 / pending / running 三种形态可读", () => {
	eq(statusText(null), "没有待处理的自更新（self-update.json 不存在或已失效）", "无状态");
	const pending = statusText({ phase: "pending", currentVersion: "1.0.0", targetVersion: "1.2.0", channel: "latest", form: "web", fetchedAt: new Date().toISOString(), stagedFile: "/x/y.tgz" });
	if (!pending.includes("1.0.0 → 1.2.0") || !pending.includes("未决定")) throw new Error(`pending 文案不对：${pending}`);
	const running = statusText({ phase: "running", currentVersion: "1.0.0", targetVersion: "1.2.0", channel: "latest", form: "web", fetchedAt: new Date().toISOString() });
	if (!running.includes("手动回滚")) throw new Error(`running 文案缺回滚提示：${running}`);
});

// ── ⑧ stageCandidate：下载器真实 status 词表（1.1.2 修 --fetch 假失败）─────────
await verify("stageCandidate：downloader 返回 status=downloaded 按成功处理 + 落到暂存目录（1.1.2/1.1.3 回归）", async () => {
	const downloaded = join(TMP, "download-temp-package.tgz");
	writeFileSync(downloaded, "tgz-bytes", "utf8");
	const candidate = { name: "dsh-drydock", target: { version: "1.2.0", tarball: "https://registry.npmjs.org/x/-/x-1.2.0.tgz", integrity: INTEGRITY } };
	// 下载器（lib/downloader.js）成功时返回的是 status:"downloaded"；1.1.0/1.1.1 只认 ok/success → 假失败
	const ok = await stageCandidate({ candidate, dshHome: DSH_HOME, download: async () => ({ status: "downloaded", file: downloaded, message: "已通过 HTTP 直链下载（已通过 sha512 摘要校验）", bytes: 9 }) });
	eq(ok.ok, true, "status=downloaded 必须算成功");
	if (!String(ok.message).includes("已校验并暂存")) throw new Error(`成功文案不对：${ok.message}`);
	// 1.1.3：暂存文件必须落在 <DSH_HOME>/.drydock/self-update/（不再留在会被系统清理的临时目录）
	const staging = join(DSH_HOME, ".drydock", "self-update");
	if (!ok.file.startsWith(staging)) throw new Error(`暂存文件应落在 ${staging}，实际 ${ok.file}`);
	if (!existsSync(ok.file)) throw new Error("暂存文件不存在");
	eq(existsSync(downloaded), false, "临时目录里的源文件应已移走（或删除）");

	// 旧词表仍兼容（注入式 download 可能返回 ok/success）
	const legacyFile = join(TMP, "legacy.tgz");
	writeFileSync(legacyFile, "legacy-bytes", "utf8");
	const legacy = await stageCandidate({ candidate, dshHome: DSH_HOME, download: async () => ({ status: "success", file: legacyFile }) });
	eq(legacy.ok, true, "status=success 兼容");
	const legacyFile2 = join(TMP, "legacy2.tgz");
	writeFileSync(legacyFile2, "legacy-bytes-2", "utf8");
	const legacyOk = await stageCandidate({ candidate, dshHome: DSH_HOME, download: async () => ({ ok: true, file: legacyFile2 }) });
	eq(legacyOk.ok, true, "无 status 但 ok:true 兼容");

	// 失败状态必须仍然失败，且带机器可读 code
	const blocked = await stageCandidate({ candidate, dshHome: DSH_HOME, download: async () => ({ status: "blocked", message: "未校验被拒" }) });
	eq([blocked.ok, blocked.code], [false, "download-blocked"], "status=blocked 仍失败");
	const noFile = await stageCandidate({ candidate, dshHome: DSH_HOME, download: async () => ({ status: "downloaded" }) });
	eq([noFile.ok, noFile.code], [false, "download-no-file"], "成功但无文件路径 → 明确报错");
	return "downloaded/ok/success 三词表 + 暂存落盘 + 失败路径";
});

// ── ⑨ engineDeps：启停函数签名适配（1.1.3 修「装完重启抛错」）────────────────
await verify("engineDeps：位置 profileDir → 引擎启动的选项对象；端口透传；noRestart 去掉重启", async () => {
	const seen = [];
	const deps = engineDeps({
		startEngine: async (options) => {
			seen.push(["start", options]);
			return { ok: true };
		},
		stopEngine: async (profileDir, options) => {
			seen.push(["stop", profileDir, options]);
			return { ok: true };
		},
		waitForEngine: async (port) => {
			seen.push(["wait", port]);
			return true;
		},
		engineHealth: async (port) => {
			seen.push(["health", port]);
			return { ok: true };
		},
		port: 33123
	});
	const profileDir = join(DSH_HOME, "profiles", "web");
	await deps.startEngine(profileDir);
	await deps.stopEngine(profileDir);
	await deps.waitForEngine();
	await deps.health();
	eq(seen[0], ["start", { profileDir, port: 33123 }], "startEngine 必须收到选项对象（旧实现收到字符串 → path undefined 抛错）");
	eq(seen[1], ["stop", profileDir, { port: 33123 }], "stopEngine 保持位置 profileDir + 端口选项");
	eq(seen[2], ["wait", 33123], "waitForEngine 端口透传");
	eq(seen[3], ["health", 33123], "engineHealth 端口透传");

	const noRestart = engineDeps({ startEngine: async () => {}, stopEngine: async () => {}, waitForEngine: async () => {}, engineHealth: async () => {}, noRestart: true });
	eq([typeof noRestart.startEngine, typeof noRestart.waitForEngine, typeof noRestart.stopEngine], ["undefined", "undefined", "function"], "noRestart 只保留停引擎");
	return "签名适配 + 端口透传 + noRestart";
});

// ── ⑩ B2（1.2.0）：活跃 turn 探测 → shadow boot → 停/装/起 → 回执 ─────────────
// 约定：本组断言全部注入（turn / shadow / now / writeReceipt），不 spawn 真引擎、不联网、不读真实 ~/.dsh。
const RECEIPT_FIELDS = ["schema", "id", "from", "to", "channel", "form", "startedAt", "finishedAt", "downtimeMs", "activeTurn", "bypass", "shadow", "steps", "rollback", "evidence", "exitCode"];
const clearReceipts = () => {
	try {
		rmSync(receiptsDir(DSH_HOME), { recursive: true, force: true });
	} catch {
		/* 不存在即可 */
	}
};
const receiptFiles = () => {
	try {
		return readdirSync(receiptsDir(DSH_HOME)).filter((name) => name.endsWith(".json"));
	} catch {
		return [];
	}
};
const runWithState = async (deps, stateOver = {}) => {
	writeState(baseState(stateOver), { dshHome: DSH_HOME });
	return await runWorker({ state: readState({ dshHome: DSH_HOME }), dshHome: DSH_HOME, profileDir: join(DSH_HOME, "profiles", "web"), deps });
};

await verify("B2-02：shadow 成功前不调用 stopEngine（调用顺序 turn → health → shadow → stop → install → start）", async () => {
	clearReceipts();
	const { calls, deps } = makeRecorder();
	const r = await runWithState(deps);
	eq(r.ok, true, "ok");
	const order = calls.map((c) => c.kind);
	const iTurn = order.indexOf("turn");
	const iShadow = order.indexOf("shadow");
	const iStop = order.indexOf("stop");
	const iRun = order.indexOf("run");
	const iStart = order.indexOf("start");
	if (!(iTurn >= 0 && iTurn < iShadow && iShadow < iStop && iStop < iRun && iRun < iStart)) {
		throw new Error(`顺序不对：${order.join(" → ")}`);
	}
	return order.join(" → ");
});

await verify("B2-01：shadow 失败 → 正式引擎未被碰（无 stop/install/start），状态 failed，回执记 shadow.ok=false", async () => {
	clearReceipts();
	const { calls, deps } = makeRecorder({ shadowResult: { ok: false, phase: "install", reason: "装包失败（退出码 1）", ms: 8000, port: 33090, cleanup: { ok: true, leftovers: [], kept: false } } });
	const r = await runWithState(deps);
	eq([r.ok, r.code], [false, "shadow-failed"], "结论");
	const kinds = calls.map((c) => c.kind);
	if (kinds.includes("stop") || kinds.includes("run") || kinds.includes("start")) throw new Error(`预演失败后不应碰正式引擎：${kinds.join(" → ")}`);
	const state = readState({ dshHome: DSH_HOME });
	eq([state.phase, typeof state.lastError], ["failed", "string"], "状态 failed + 有原因");
	eq([r.receipt.shadow.ok, r.receipt.exitCode], [false, 1], "回执");
});

await verify("shadow 抛错也按失败收尾（不把异常漏出去、不停引擎）", async () => {
	const { calls, deps } = makeRecorder({ shadowThrows: true });
	const r = await runWithState(deps);
	eq([r.ok, r.code], [false, "shadow-failed"], "结论");
	if (calls.some((c) => c.kind === "stop")) throw new Error("抛错也不该停引擎");
});

await verify("B2-09：shadow 超时（假时钟）→ code shadow-timeout、状态 failed、正式引擎未停", async () => {
	clearReceipts();
	let clock = 1_000_000;
	const now = () => (clock += 50);
	const { calls, deps } = makeRecorder({ shadowResult: { ok: false, timedOut: true, reason: "预演预算已用尽", ms: 90_000, port: null, cleanup: { ok: true, leftovers: [], kept: false } } });
	const r = await runWithState({ ...deps, now });
	eq([r.ok, r.code], [false, "shadow-timeout"], "结论");
	if (calls.some((c) => c.kind === "stop")) throw new Error("预演超时也不能停正式引擎");
	const state = readState({ dshHome: DSH_HOME });
	eq(state.phase, "failed", "状态 failed");
	if (!String(state.lastError ?? "").includes("预演超时")) throw new Error(`lastError 要写明超时：${state.lastError}`);
	if (!(DEFAULT_SHADOW_TIMEOUT_MS >= 90_000 && DEFAULT_SHADOW_TIMEOUT_MS <= 180_000)) throw new Error(`shadow 默认预算不合理：${DEFAULT_SHADOW_TIMEOUT_MS}`);
});

await verify("B2-10：预演清理结果进回执（removed / kept / leftover）；成功预演默认清理", async () => {
	const clean = await runWithState(makeRecorder({ shadowResult: okShadow({ cleanup: { ok: true, leftovers: [], kept: false } }) }).deps);
	eq(clean.receipt.shadow.cleanup, "removed", "成功 → removed");
	const kept = await runWithState(makeRecorder({ shadowResult: { ok: false, reason: "起不来", cleanup: { ok: true, leftovers: ["<profile>"], kept: true } } }).deps);
	eq(kept.receipt.shadow.cleanup, "kept", "失败保留 → kept");
	const leftover = await runWithState(makeRecorder({ shadowResult: { ok: false, reason: "起不来", cleanup: { ok: false, leftovers: ["<profile>"], kept: false } } }).deps);
	eq(leftover.receipt.shadow.cleanup, "leftover", "清不掉 → leftover");
});

await verify("--skip-shadow：显式跳过预演（不调 shadow），回执记 cleanup=skipped，升级照常完成", async () => {
	clearReceipts();
	let shadowCalls = 0;
	const { calls, deps } = makeRecorder();
	deps.shadowBoot = async () => {
		shadowCalls += 1;
		throw new Error("跳过了不该被调用");
	};
	const r = await runWithState({ ...deps, skipShadow: true });
	eq([r.ok, shadowCalls], [true, 0], "跳过后仍成功且没调预演");
	eq([r.receipt.shadow.cleanup, r.receipt.shadow.ok], ["skipped", null], "回执记 skipped");
	if (!calls.some((c) => c.kind === "stop")) throw new Error("跳过后应继续停引擎安装");
});

await verify("B2-03：active + 无 --force-restart → 拒绝（active-turn），不接受任何引擎动作，状态 failed", async () => {
	clearReceipts();
	const activeTurn = { state: "active", sessions: [{ id: "s-1", openTurnStartSeq: 7, lastEventAt: "2026-12-07T12:00:00.000Z" }], reason: null };
	const { calls, deps } = makeRecorder({ turn: activeTurn });
	const r = await runWithState(deps);
	eq([r.ok, r.code], [false, "active-turn"], "结论");
	const kinds = calls.map((c) => c.kind);
	if (kinds.includes("stop") || kinds.includes("run") || kinds.includes("start") || kinds.includes("shadow")) throw new Error(`拒绝时不该有引擎动作：${kinds.join(" → ")}`);
	eq(readState({ dshHome: DSH_HOME }).phase, "failed", "状态");
	eq([r.receipt.activeTurn.state, r.receipt.bypass, r.receipt.exitCode], ["active", null, 1], "回执记录 turn 状态");
	// --now 的前置判定（纯函数）：拒绝时没有任何「要写进状态的东西」
	eq(nowPreflight({ turn: activeTurn }), { ok: false, code: "active-turn", bypass: null }, "nowPreflight");
});

await verify("B2-04：turn 未知（缺 zstd / 读不到）→ 拒绝（turn-unknown），绝不按 idle 继续", async () => {
	const unknownTurn = { state: "unknown", sessions: [], reason: "会话目录不存在：<profile>/sessions（读不到 → 按 unknown 处理）" };
	const { calls, deps } = makeRecorder({ turn: unknownTurn });
	const r = await runWithState(deps);
	eq([r.ok, r.code], [false, "turn-unknown"], "结论");
	if (calls.some((c) => c.kind === "stop")) throw new Error("unknown 不能继续到停引擎");
	eq(nowPreflight({ turn: unknownTurn }).code, "turn-unknown", "nowPreflight");
	eq(nowPreflight({ turn: undefined }).code, "turn-unknown", "没有探测结果也必须按 unknown 拒绝");
});

await verify("B2-05：--force-restart + active → 继续升级，回执写 bypass=active-turn", async () => {
	clearReceipts();
	const { calls, deps } = makeRecorder({ turn: { state: "active", sessions: [{ id: "s-1", openTurnStartSeq: 3, lastEventAt: null }], reason: null } });
	const r = await runWithState({ ...deps, forceRestart: true });
	eq([r.ok, r.receipt.bypass], [true, "active-turn"], "继续 + bypass");
	if (!calls.some((c) => c.kind === "stop")) throw new Error("强制后应继续停引擎");
	eq(nowPreflight({ turn: { state: "active" }, forceRestart: true }), { ok: true, code: "forced", bypass: "active-turn" }, "nowPreflight forced");
});

await verify("--force-restart + unknown → 继续并写 bypass=turn-unknown", async () => {
	const { deps } = makeRecorder({ turn: { state: "unknown", sessions: [], reason: "读不到" } });
	const r = await runWithState({ ...deps, forceRestart: true });
	eq([r.ok, r.receipt.bypass], [true, "turn-unknown"], "继续 + bypass");
});

await verify("B2-06：成功回执字段集合与方案一致（from/to/downtimeMs/shadow/steps/rollback…）", async () => {
	clearReceipts();
	let clock = 5_000_000;
	const now = () => (clock += 100);
	const { deps } = makeRecorder();
	const r = await runWithState({ ...deps, now });
	const receipt = r.receipt;
	eq(Object.keys(receipt).sort(), [...RECEIPT_FIELDS].sort(), "回执字段集合");
	eq([receipt.schema, receipt.from, receipt.to, receipt.channel, receipt.form], [RECEIPT_SCHEMA, "1.1.0-desktop.1", "1.2.0", "latest", "web"], "基本字段");
	if (!Number.isInteger(receipt.downtimeMs) || receipt.downtimeMs <= 0) throw new Error(`停机时长应为正数：${receipt.downtimeMs}`);
	eq([receipt.shadow.ok, receipt.shadow.cleanup], [true, "removed"], "shadow");
	if (!Array.isArray(receipt.steps) || receipt.steps.length < 5) throw new Error(`steps 太少：${JSON.stringify(receipt.steps)}`);
	for (const step of receipt.steps) {
		eq(Object.keys(step).sort(), ["at", "name", "ok"], `步骤字段：${JSON.stringify(step)}`);
	}
	eq(receipt.rollback, { applied: false, to: null, ok: null }, "未回滚");
	eq([receipt.evidence, receipt.exitCode], [null, 0], "evidence/exitCode");
	// 磁盘上的那份与内存一致（原子写）
	const latest = readLatestReceipt({ dshHome: DSH_HOME });
	eq(latest.id, receipt.id, "落盘回执 id");
});

await verify("B2-07：失败回滚时回执 rollback.applied=true 且 to=当前版本", async () => {
	clearReceipts();
	const { deps } = makeRecorder({ failInstall: true });
	const r = await runWithState(deps);
	eq([r.ok, r.receipt.exitCode], [false, 1], "失败");
	eq(r.receipt.rollback, { applied: true, to: "1.1.0-desktop.1", ok: true }, "回执回滚点");
	eq(readState({ dshHome: DSH_HOME }).rollback?.ok, true, "状态里也记了回滚成功");
});

await verify("B2-08：回执原子写（不产生半截 JSON / 不留 .tmp）", () => {
	clearReceipts();
	writeReceipt({ schema: RECEIPT_SCHEMA, id: "20261206T000000Z-1", from: "1.0.0", to: "1.1.0" }, { dshHome: DSH_HOME });
	const names = readdirSync(receiptsDir(DSH_HOME));
	if (names.some((name) => name.includes(".tmp"))) throw new Error(`不应留 .tmp：${names.join(",")}`);
	const parsed = JSON.parse(readFileSync(join(receiptsDir(DSH_HOME), "20261206T000000Z-1.json"), "utf8"));
	eq([parsed.schema, parsed.from, parsed.to], [RECEIPT_SCHEMA, "1.0.0", "1.1.0"], "内容完整");
	// 半截/坏文件不影响「最新一份」的读取
	writeFileSync(join(receiptsDir(DSH_HOME), "99991231T000000Z-9.json"), "{ 坏掉");
	eq(readLatestReceipt({ dshHome: DSH_HOME }).id, "20261206T000000Z-1", "坏文件被跳过");
});

await verify("B2-11：回执不含凭据与绝对家目录（路径用 <profile>，token 打码）", () => {
	clearReceipts();
	const home = join(TMP, "user-home");
	const dshHome = join(home, ".dsh");
	const tokenText = `token=${"a".repeat(24)}`;
	const receipt = {
		schema: RECEIPT_SCHEMA,
		id: "20261206T000001Z-2",
		from: "1.0.0",
		to: "1.1.0",
		activeTurn: { state: "unknown", reason: `读 ${join(dshHome, "sessions")} 失败 ${tokenText}` },
		steps: [{ name: `安装（${join(dshHome, "profiles", "web")}）`, ok: true, at: "2026-12-06T00:00:00.000Z" }]
	};
	const written = writeReceipt(receipt, { dshHome });
	eq(written.ok, true, "写入");
	const raw = readFileSync(written.file, "utf8");
	if (raw.includes(dshHome) || raw.includes(home)) throw new Error("回执里出现了绝对家目录");
	if (raw.includes("aaaaaaaaaaaaaaaaaaaaaaaa")) throw new Error("回执里出现了 token 原文");
	if (!raw.includes("<profile>")) throw new Error("路径应写成 <profile> 形式");
	if (!raw.includes("<redacted>")) throw new Error("token 应打码");
	const scrubbed = scrubReceipt({ path: join(dshHome, "x") }, { dshHome });
	if (!scrubbed.path.startsWith("<profile>") || scrubbed.path.includes(dshHome)) throw new Error(`scrubReceipt 前缀替换失败：${scrubbed.path}`);
});

await verify(`回执只保留最近 ${RECEIPT_KEEP} 份（多写的旧回执被删）`, () => {
	clearReceipts();
	for (let i = 0; i < RECEIPT_KEEP + 5; i += 1) {
		const stamp = String(i).padStart(2, "0");
		writeReceipt({ schema: RECEIPT_SCHEMA, id: `20261206T0000${stamp}Z-1`, from: "1.0.0", to: "1.1.0" }, { dshHome: DSH_HOME });
	}
	eq(receiptFiles().length, RECEIPT_KEEP, "保留份数");
	const all = readReceipts({ dshHome: DSH_HOME });
	if (all.length !== RECEIPT_KEEP) throw new Error(`readReceipts 数量 ${all.length}`);
	if (all[0].id !== `20261206T0000${String(RECEIPT_KEEP + 4).padStart(2, "0")}Z-1`) throw new Error(`最新一份应是 ${all[0].id}`);
	return `${RECEIPT_KEEP} 份，旧的最先被删`;
});

await verify("readLatestReceipt / readSelfUpdateStatus().receipt：3080 自更新栏与 --status 读到同一份回执", () => {
	clearReceipts();
	const written = writeReceipt({ schema: RECEIPT_SCHEMA, id: "20261206T010000Z-77", from: "1.1.4", to: "1.2.0", channel: "latest", form: "web", downtimeMs: 12400, shadow: { ok: true, ms: 41300, port: 33093, cleanup: "removed" }, steps: [], rollback: { applied: false, to: null, ok: null }, activeTurn: { state: "idle", reason: null }, bypass: null, evidence: null, exitCode: 0 }, { dshHome: DSH_HOME });
	eq(written.ok, true, "写入");
	writeState({ ...baseState(), phase: "applied", targetVersion: "1.2.0" }, { dshHome: DSH_HOME });
	const status = readSelfUpdateStatus({ dshHome: DSH_HOME, currentVersion: "1.2.0", form: "web" });
	eq(status.receipt.id, "20261206T010000Z-77", "状态里带回执");
	if (!receiptSummary(status.receipt).includes("1.1.4 → 1.2.0") || !receiptSummary(status.receipt).includes("停机 12.4s")) {
		throw new Error(`回执摘要不对：${receiptSummary(status.receipt)}`);
	}
	if (!statusText(status.state, { receipt: status.receipt }).includes("上次升级")) throw new Error("--status 人读文案缺回执行");
});

await verify("schema v1 兼容：旧 running 无 shadow → 迁移 + --status 显示「旧版流程，无预演记录」（不误判）", () => {
	const legacy = { schema: 1, phase: "running", form: "web", currentVersion: "1.1.4", targetVersion: "1.2.0", channel: "latest", stagedFile: join(TMP, "x.tgz"), startedAt: new Date().toISOString() };
	writeFileSync(statePath(DSH_HOME), JSON.stringify(legacy));
	const migrated = readState({ dshHome: DSH_HOME });
	eq([migrated.schema, migrated.phase, migrated.legacyProcess], [SELF_UPDATE_SCHEMA, "running", true], "迁移结果");
	eq(migrated.shadow, null, "v1 迁移为无 shadow 字段");
	if (!statusText(migrated).includes("旧版流程，无预演记录")) throw new Error(`--status 没提示旧流程：${statusText(migrated)}`);
	// v1 的 pending 也要能读（不能因为 schema 升版把 1.1.4 留下的 pending 弄丢）
	writeFileSync(statePath(DSH_HOME), JSON.stringify({ ...legacy, phase: "pending" }));
	eq(readState({ dshHome: DSH_HOME }).phase, "pending", "v1 pending 可读");
	// schema 2 的 shadowing 阶段必须被接受（否则 UI 会卡在中间态）
	writeState({ ...baseState(), phase: "shadowing" }, { dshHome: DSH_HOME });
	eq(readState({ dshHome: DSH_HOME }).phase, "shadowing", "shadowing 可读");
	if (!PHASES.includes("shadowing")) throw new Error("PHASES 缺 shadowing");
	// 不认识的 schema 仍然自愈为 null
	writeFileSync(statePath(DSH_HOME), JSON.stringify({ schema: 99, phase: "pending", targetVersion: "9.9.9" }));
	eq(readState({ dshHome: DSH_HOME }), null, "未知 schema 自愈");
});

await verify("B2 前置判定纯函数：idle 放行 / active 与 unknown 拒绝 / force 放行并给 bypass", () => {
	eq(nowPreflight({ turn: { state: "idle" } }), { ok: true, code: "idle", bypass: null }, "idle");
	eq(nowPreflight({ turn: { state: "active" } }), { ok: false, code: "active-turn", bypass: null }, "active");
	eq(nowPreflight({ turn: { state: "unknown" } }), { ok: false, code: "turn-unknown", bypass: null }, "unknown");
	eq(nowPreflight({ turn: { state: "unknown" }, forceRestart: true }), { ok: true, code: "forced", bypass: "turn-unknown" }, "unknown + force");
	eq(nowPreflight({ turn: null }), { ok: false, code: "turn-unknown", bypass: null }, "null 按 unknown");
});

await verify("bin 参数：--skip-shadow / --force-restart 被识别（且不落进 unknown）", () => {
	const parsed = parseArgs(["--now", "--skip-shadow", "--force-restart", "--home", "C:\\tmp\\h"]);
	eq([parsed.now, parsed.skipShadow, parsed.forceRestart, parsed.home, parsed.unknown], [true, true, true, "C:\\tmp\\h", []], "新开关");
	eq(parseArgs(["--now"]).skipShadow, false, "默认不跳过");
	const bad = parseArgs(["--now", "--nope"]);
	eq(bad.unknown, ["--nope"], "未知参数仍被抓");
});

await verify("回执写失败只记日志，不影响升级结论（方案 §3.5.4 阶段 5）", async () => {
	const { deps } = makeRecorder();
	const lines = [];
	const r = await runWorker({
		state: baseState(),
		dshHome: DSH_HOME,
		profileDir: join(DSH_HOME, "profiles", "web"),
		deps: { ...deps, writeReceipt: async () => ({ ok: false, error: "磁盘满" }) },
		log: (line) => lines.push(String(line))
	});
	eq([r.ok, readState({ dshHome: DSH_HOME }).phase], [true, "applied"], "回执失败不改变 applied");
	if (!lines.some((line) => line.includes("回执写失败"))) throw new Error(`应记一条回执写失败日志：${lines.join(" | ")}`);
});

await verify("receiptMode=none（--rollback 救援路径）不写回执文件，但内存结果仍带 receipt", async () => {
	clearReceipts();
	const { deps } = makeRecorder();
	const r = await runWorker({
		state: baseState(),
		dshHome: DSH_HOME,
		profileDir: join(DSH_HOME, "profiles", "web"),
		deps: { ...deps, receiptMode: "none" }
	});
	eq(r.ok, true, "ok");
	eq(receiptFiles().length, 0, "不落回执文件");
	if (!r.receipt || r.receipt.schema !== RECEIPT_SCHEMA) throw new Error("内存里仍应有回执对象");
});

await verify("回执摘要人话：版本 / 停机 / 回滚点；已回滚时说明回滚目标", () => {
	const line = receiptSummary({ from: "1.1.4", to: "1.2.0", downtimeMs: 12400, rollback: { applied: false }, shadow: { ok: true } });
	if (!line.includes("1.1.4 → 1.2.0") || !line.includes("停机 12.4s") || !line.includes("回滚点 1.1.4") || !line.includes("预演通过")) {
		throw new Error(`摘要不对：${line}`);
	}
	const rolled = receiptSummary({ from: "1.1.4", to: "1.2.0", downtimeMs: 0, rollback: { applied: true, to: "1.1.4" }, shadow: { ok: false }, bypass: "turn-unknown" });
	if (!rolled.includes("已回滚到 1.1.4") || !rolled.includes("预演未通过") || !rolled.includes("bypass=turn-unknown")) throw new Error(`回滚摘要不对：${rolled}`);
	eq(receiptSummary(null), null, "null 回执");
});

await verify("临时 home 清理：所有测试产物都在 mkdtemp 目录下（回执/状态与 DSH_HOME 同源，退出时整树删除）", () => {
	const inside = (p) => p.toLowerCase().startsWith(TMP.toLowerCase());
	if (!inside(DSH_HOME) || !inside(statePath(DSH_HOME)) || !inside(receiptsDir(DSH_HOME))) throw new Error("产物必须落在临时 DSH_HOME 下");
	eq(receiptId(0).endsWith(`-${process.pid}`), true, "回执 id 带 pid");
	// 写一份回执后删掉目录，证明清理路径可复用（进程退出时 process.on('exit') 也走 rmSync 整树）
	writeReceipt({ schema: RECEIPT_SCHEMA, id: "20261206T020000Z-3", from: "1.0.0", to: "1.1.0" }, { dshHome: DSH_HOME });
	const dir = receiptsDir(DSH_HOME);
	rmSync(dir, { recursive: true, force: true });
	eq(existsSync(dir), false, "目录已清理");
});

// ── 1.2.4：Windows 脱离 Job Object 拉起 worker（WMI）+ worker --log 回归 ──
await verify("1.2.4：spawnDetachedWorker 注入 spawn 时走 detached spawn，并把 --log 传进 worker 参数", () => {
	let captured = null;
	const fakeSpawn = (cmd, args, opts) => {
		captured = { cmd, args, opts, unref: false };
		return { pid: 4242, unref() { captured.unref = true; } };
	};
	const logFile = join(TMP, "worker-spawn", "worker.log");
	const r = spawnDetachedWorker({ selfPath: "C:/x/bin/drydock-update.mjs", dshHome: DSH_HOME, spawn: fakeSpawn, logFile, platform: "win32" });
	eq(r.ok, true, "ok");
	eq(r.via, "spawn", "via");
	eq(r.pid, 4242, "pid");
	if (!captured || captured.cmd !== process.execPath) throw new Error("应以 process.execPath 启动 worker");
	eq(captured.args, ["C:/x/bin/drydock-update.mjs", "--worker", "--home", DSH_HOME, "--log", logFile], "args");
	eq(captured.opts.detached, true, "detached");
	eq(captured.opts.windowsHide, true, "windowsHide");
	if (captured.unref !== true) throw new Error("子进程必须 unref，父引擎退出时不能等它");
});

await verify("1.2.4：spawnDetachedWorker 启动失败返回 { ok:false, error } 而不是抛异常", () => {
	const fakeSpawn = () => { throw new Error("spawn EPERM"); };
	const r = spawnDetachedWorker({ selfPath: "x.mjs", dshHome: DSH_HOME, spawn: fakeSpawn, platform: "win32" });
	eq(r.ok, false, "ok=false");
	if (!String(r.error).includes("spawn EPERM")) throw new Error(`error 丢失：${r.error}`);
});

await verify("1.2.4：--worker/--log 被 parseArgs 识别（--log 取值，不进 unknown）", () => {
	const a = parseArgs(["--worker", "--home", DSH_HOME, "--log", "C:/tmp/w.log"]);
	eq(a.worker, true, "worker");
	eq(a.log, "C:/tmp/w.log", "log");
	eq(a.unknown, [], "unknown");
});

await verify("1.2.4：worker --log 把「没有待处理更新」写进日志文件（WMI 无 stdout 也能留痕）", () => {
	const home = join(TMP, "worker-log-home");
	const logFile = join(TMP, "worker-log", "self-update-worker.log");
	// 沙箱里 node 的管道 stdio 会被拒（spawn EPERM）；这里只关心退出码与日志文件，用 ignore 即可。
	const r = spawnSync(process.execPath, ["bin/drydock-update.mjs", "--worker", "--home", home, "--log", logFile], { timeout: 30000, stdio: "ignore" });
	eq(r.status, 1, `exit code（${r.error ?? "ok"}）`);
	if (!existsSync(logFile)) throw new Error("--log 文件未创建");
	const text = readFileSync(logFile, "utf8");
	if (!text.includes("没有待处理更新")) throw new Error(`日志内容缺失：${JSON.stringify(text)}`);
});

// ── 1.2.5：预演结果复用（P1-1/W-1）+ 更新锁（P1-7/W-3）+ 单层等待（P1-6/W-9）──
await verify("1.2.5：selfUpdateTestSpec / testResultReusable（B-02：仅进程内 proven 才可复用，持久化 state 不自证）", () => {
	const s = baseState({ targetVersion: "1.2.5" });
	eq(selfUpdateTestSpec(s), "dsh-drydock@1.2.5", "spec");
	eq(selfUpdateTestSpec({ ...s, targetVersion: "" }), null, "空版本");
	const now = 10_000_000;
	const fresh = { ...s, testResult: { ok: true, spec: "dsh-drydock@1.2.5", at: now - 60_000 } };
	eq(testResultReusable(fresh, { now, proven: true }), true, "进程内 proven 且新鲜可复用");
	eq(testResultReusable(fresh, { now }), false, "只有持久化 state（无 proven）不可复用");
	eq(testResultReusable(fresh, { now: now + 11 * 60_000, proven: true }), false, "超 TTL");
	eq(testResultReusable({ ...fresh, targetVersion: "1.2.6" }, { now, proven: true }), false, "spec 不符");
	eq(testResultReusable({ ...fresh, testResult: { ...fresh.testResult, ok: false } }, { now, proven: true }), false, "ok=false");
	eq(testResultReusable({ ...fresh, testResult: { ...fresh.testResult, at: now + 60_000 } }, { now, proven: true }), false, "未来时间");
	eq(testResultReusable(null, { now, proven: true }), false, "null");
	return "spec + 10 分钟 TTL（proven 门槛）";
});

await verify("1.2.5（B-02）：--already-tested + 伪造的新鲜同 spec testResult → 不再跳过 shadow（照常重跑）", async () => {
	const now = Date.now();
	const state = baseState({ testResult: { ok: true, spec: "dsh-drydock@1.2.0", at: now - 5000 } });
	writeState(state, { dshHome: DSH_HOME });
	const { calls, deps } = makeRecorder();
	const r = await runWorker({
		state: readState({ dshHome: DSH_HOME }),
		dshHome: DSH_HOME,
		profileDir: join(DSH_HOME, "profiles", "web"),
		deps: { ...deps, alreadyTested: true }
	});
	eq(r.ok, true, "升级成功");
	eq(calls.filter((c) => c.kind === "shadow").length, 1, "shadow 必须重跑（持久化 testResult 不可信）");
	eq(r.receipt.shadow.cleanup, "removed", "shadow 回执");
	if (!calls.some((c) => c.kind === "stop")) throw new Error("仍应停引擎安装");
	return "重跑 shadow";
});

await verify("1.2.5（W-1）：无 --already-tested / spec 不符 / 过期 / ok:false → 照常重跑 shadow（fail-closed）", async () => {
	const now = Date.now();
	const cases = [
		["无标志", false, { ok: true, spec: "dsh-drydock@1.2.0", at: now - 5000 }],
		["spec 不符", true, { ok: true, spec: "dsh-drydock@9.9.9", at: now - 5000 }],
		["过期", true, { ok: true, spec: "dsh-drydock@1.2.0", at: now - 11 * 60_000 }],
		["ok:false", true, { ok: false, spec: "dsh-drydock@1.2.0", at: now - 5000 }]
	];
	for (const [label, flag, testResult] of cases) {
		writeState(baseState({ testResult }), { dshHome: DSH_HOME });
		const { calls, deps } = makeRecorder();
		const r = await runWorker({
			state: readState({ dshHome: DSH_HOME }),
			dshHome: DSH_HOME,
			profileDir: join(DSH_HOME, "profiles", "web"),
			deps: { ...deps, alreadyTested: flag }
		});
		eq(r.ok, true, label);
		eq(calls.filter((c) => c.kind === "shadow").length, 1, `${label} 应重跑`);
		eq(r.receipt.shadow.cleanup, "removed", `${label} cleanup`);
	}
	return "4 种情形都重跑";
});

await verify("1.2.5（W-3）：更新锁 CLI 互斥 + worker 接管 CLI + 活 worker 互斥 + 死 pid/超租约可接管", () => {
	const home = join(TMP, "lock-home");
	mkdirSync(home, { recursive: true });
	const first = acquireSelfUpdateLock({ dshHome: home, role: "cli", pid: process.pid, target: "1.2.0" });
	eq(first.ok, true, "首次加锁");
	const reentrant = acquireSelfUpdateLock({ dshHome: home, role: "cli", pid: process.pid });
	eq([reentrant.ok, reentrant.alreadyHeld], [true, true], "同 pid 幂等");
	const other = acquireSelfUpdateLock({ dshHome: home, role: "cli", pid: process.ppid });
	eq([other.ok, other.code], [false, "lock-active"], "另一个 CLI 被拒");
	eq(lockPath(home), join(home, ".drydock", "self-update.lock"), "锁路径");
	const handoff = handoffSelfUpdateLock({ dshHome: home, fromPid: process.pid, toPid: process.ppid, target: "1.2.0" });
	eq(handoff.ok, true, "交接给 worker");
	eq([readSelfUpdateLock({ dshHome: home }).role, readSelfUpdateLock({ dshHome: home }).pid], ["worker", process.ppid], "锁角色/pid");
	const rival = acquireSelfUpdateLock({ dshHome: home, role: "worker", pid: process.pid });
	eq([rival.ok, rival.code], [false, "lock-active"], "另一个 worker 被拒");
	eq(releaseSelfUpdateLock({ dshHome: home, pid: process.pid }).ok, false, "非持有者不删锁");
	eq(releaseSelfUpdateLock({ dshHome: home, pid: process.ppid }).ok, true, "持有者释放");
	eq(readSelfUpdateLock({ dshHome: home }), null, "释放后无锁");
	writeFileSync(lockPath(home), JSON.stringify({ schema: "drydock-self-update-lock/1", role: "worker", pid: 99999999, startedAt: new Date().toISOString(), startedAtMs: Date.now() }));
	const dead = acquireSelfUpdateLock({ dshHome: home, role: "cli", pid: process.pid });
	eq([dead.ok, dead.takenOver], [true, true], "死 pid 锁可接管");
	releaseSelfUpdateLock({ dshHome: home, pid: process.pid });
	writeFileSync(lockPath(home), JSON.stringify({ schema: "drydock-self-update-lock/1", role: "worker", pid: process.ppid, startedAt: new Date(0).toISOString(), startedAtMs: 0 }));
	const expired = acquireSelfUpdateLock({ dshHome: home, role: "worker", pid: process.pid, now: () => SELF_UPDATE_LOCK_TTL_MS + 1 });
	eq([expired.ok, expired.takenOver], [true, true], "超租约可接管");
	releaseSelfUpdateLock({ dshHome: home, pid: process.pid });
	return "锁语义";
});

await verify("1.2.5：parseArgs 认 --already-tested（不落 unknown）；预演预算默认 180s", () => {
	const a = parseArgs(["--worker", "--already-tested"]);
	eq(a.alreadyTested, true, "alreadyTested");
	eq(a.unknown, [], "unknown 空");
	eq(parseArgs(["--now"]).alreadyTested, false, "默认 false");
	eq(DEFAULT_SHADOW_TIMEOUT_MS, 180000, "默认预算");
	return "--already-tested + 180s";
});

await verify("1.2.5：alreadyTested 时 worker 参数追加 --already-tested（注入 spawn 路径）", () => {
	let captured = null;
	const fakeSpawn = (cmd, args, opts) => {
		captured = { args };
		return { pid: 1, unref() {} };
	};
	spawnDetachedWorker({ selfPath: "x.mjs", dshHome: DSH_HOME, spawn: fakeSpawn, platform: "win32", alreadyTested: true });
	eq(captured.args, ["x.mjs", "--worker", "--home", DSH_HOME, "--already-tested"], "args");
});

await verify("1.2.5（W-8）：预演后、停引擎前再确认活跃 turn → 新 active 拦下（正式引擎未停）", async () => {
	writeState(baseState(), { dshHome: DSH_HOME });
	const { calls, deps } = makeRecorder();
	let probes = 0;
	deps.detectActiveTurns = async () => {
		calls.push({ kind: "turn" });
		probes += 1;
		return probes === 1
			? idleTurn()
			: { state: "active", sessions: ["s1"], staleSessions: [], reason: null, available: true, source: "sessions" };
	};
	const r = await runWorker({ state: readState({ dshHome: DSH_HOME }), dshHome: DSH_HOME, profileDir: join(DSH_HOME, "profiles", "web"), deps });
	eq([r.ok, r.code], [false, "active-turn"], "结论");
	eq(calls.filter((c) => c.kind === "shadow").length, 1, "预演跑过");
	eq(calls.filter((c) => c.kind === "stop").length, 0, "正式引擎未停");
	eq(calls.filter((c) => c.kind === "turn").length, 2, "停引擎前二次探测");
	return "二次探测拦截";
});

await verify("1.2.5（W-7）：传入 state.phase=running 时 worker 不再重复写 running（`--now` 已写过）", async () => {
	const writes = [];
	const { deps } = makeRecorder();
	const state = { ...baseState(), phase: "running" };
	const r = await runWorker({
		state,
		dshHome: DSH_HOME,
		profileDir: join(DSH_HOME, "profiles", "web"),
		deps: { ...deps, writeState: (s) => writes.push({ ...s }) }
	});
	eq(r.ok, true, "成功");
	// 旧行为首写会再落一次 running（`--now` 刚写过同样的 running）；现在首写直接是 shadowing/终态。
	if (writes.length === 0 || writes[0].phase === "running") throw new Error(`首写不应是 running，实际 ${JSON.stringify(writes.map((w) => w.phase))}`);
	eq(writes.filter((w) => w.phase === "running").length, 1, "running 只写一次（shadow 结束后恢复）");
	return writes.map((w) => w.phase).join("→");
});

await verify("1.2.5（W-4）：engineProcessFacts 解析（CreationDate + 子进程，一次 PowerShell）", () => {
	const one = parseEngineProcessFacts(JSON.stringify({ CreationDate: "2026-12-22T18:00:00.0000000+08:00", Children: [{ ProcessId: 11, Name: "node.exe", CommandLine: "x" }] }));
	eq([one.creation.ok, one.children.length], [true, 1], "数组子进程");
	const single = parseEngineProcessFacts(JSON.stringify({ CreationDate: "2026-12-22T18:00:00.0000000+08:00", Children: { ProcessId: 12, Name: "node.exe", CommandLine: "y" } }));
	eq(single.children.length, 1, "单子进程归一");
	const none = parseEngineProcessFacts(JSON.stringify({ CreationDate: null, Children: [] }));
	eq([none.creation.ok, none.children.length], [false, 0], "无 CreationDate");
	const bad = parseEngineProcessFacts("not json");
	eq([bad.creation.ok, bad.children], [false, null], "坏输出");
	return "解析";
});

// ── 汇总 ──────────────────────────────────────────────────
const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`[${r.ok ? "OK  " : "FAIL"}] ${r.name}${r.detail ? ` — ${r.detail}` : ""}`);
if (failed.length > 0) {
	console.error(`\n${failed.length} 项失败`);
	process.exit(1);
}
console.log(`\nALL SELF-UPDATE TESTS PASSED (${results.length} checks)`);
