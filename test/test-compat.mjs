// test-compat.mjs — T2 宿主兼容门禁（lib/compat.mjs + compat/reviewed-hosts.json）逐条自测。
// 用法: node test-compat.mjs        （退出码 0 = 全绿；1 = 有失败）
//
// 覆盖施工方案 §5.4 的 12 组（离线、不联网、不 spawn、临时目录用 os.tmpdir() 并清理）：
//   1) satisfiesRange 表驱动（正/负例、预发布、非法、空、||、^、~、x.y.x、*）；
//   2) 与宿主 @deepseek-ai/dsh-app-boot 的 evaluatePluginCompatibility 口径逐条对齐；
//   3) reviewed-hosts 表：真实文件可读、坏 JSON、缺字段、expiresAt 早于 reviewedAt；
//   4) 命中未过期规则 → pass + ruleId；
//   5) 未命中 → install/update refuse、repair warn；
//   6) 过期规则 → refuse + review-expired（message 含过期时间）；
//   7) engines.dsh 不满足 → refuse + requirements-unmet；满足 → pass；
//   8) 只有 @deepseek-ai/dsh-* peers：不满足 → refuse；workspace:^ 视为当前版本；peer 缺失只 warn；
//   9) force（env）→ allowed 但 forced=true + audit.shouldRecord；recordGateAudit 追加一行、坏路径不抛；
//  10) target 取不到 → warn 不拦；
//  11) hostFromDescriptor：字段转换正确；社区客户端（form=unknown / readOnly）不得走桌面规则；
//  12) 幂等：同一输入两次调用结果一致，且判定本身不写审计。
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	FORCE_ENV,
	GATE_VERDICTS,
	REVIEWED_HOSTS_SCHEMA,
	REVIEW_WARNING_DAYS,
	evaluateHostGate,
	hostFromDescriptor,
	loadReviewedHosts,
	parseVersion,
	recordGateAudit,
	reviewExpiry,
	satisfiesRange
} from "../lib/compat.mjs";

const CJK = /[\u4e00-\u9fff]/;
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
/** 工具版本动态读 package.json（版本号升级不该让这条断言变红）。 */
const PKG_VERSION = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
const NOW = new Date("2026-11-30T12:00:00.000Z");
const tmpRoots = [];

function tmpRoot(tag) {
	const dir = mkdtempSync(join(tmpdir(), `drydock-compat-${tag}-`));
	tmpRoots.push(dir);
	return dir;
}

function assert(cond, msg) {
	if (!cond) throw new Error(msg);
}
function assertEq(actual, expected, msg) {
	if (!Object.is(actual, expected)) throw new Error(`${msg}（期望 ${JSON.stringify(expected)}，实测 ${JSON.stringify(actual)}）`);
}
function assertIncludes(haystack, needle, msg) {
	if (typeof haystack !== "string" || haystack.includes(needle) === false) {
		throw new Error(`${msg}（未找到 ${JSON.stringify(needle)}，实测 ${JSON.stringify(haystack)}）`);
	}
}
function assertCn(text, label) {
	assert(typeof text === "string" && text.trim() !== "", `${label}：文案为空`);
	assert(CJK.test(text), `${label}：文案不是中文（${text}）`);
}
function assertDeepEq(actual, expected, msg) {
	const a = JSON.stringify(actual);
	const b = JSON.stringify(expected);
	if (a !== b) throw new Error(`${msg}（期望 ${b}，实测 ${a}）`);
}

// ---------------------------------------------------------------- fixtures

/** 表里的一条 web 规则（fixture 用；过期时间可覆盖）。 */
function webRule(overrides = {}) {
	return {
		id: "dsh-web-0.2.2-rc.5",
		form: "web",
		kernelRange: ">=0.2.2-rc.5 <0.3.0-0",
		shellRange: null,
		reviewedAt: "2026-11-30T00:00:00.000Z",
		expiresAt: "2026-12-30T00:00:00.000Z",
		notes: "fixture：本机 web 形态实测",
		...overrides
	};
}

function tableOf(hosts) {
	return { schema: REVIEWED_HOSTS_SCHEMA, updatedAt: "2026-11-30T00:00:00.000Z", defaultTtlDays: 30, hosts };
}

function hostWeb(version = "0.2.2-rc.5") {
	return { form: "web", kernel: { version }, shell: null, source: "fixture" };
}

function gate(options = {}) {
	return evaluateHostGate({
		host: hostWeb(),
		target: null,
		mode: "install",
		table: tableOf([webRule()]),
		now: NOW,
		env: {},
		...options
	});
}

let passed = 0;
let failed = 0;
function group(name, fn) {
	try {
		fn();
		passed += 1;
		console.log(`RESULT: PASS - ${name}`);
	} catch (error) {
		failed += 1;
		console.error(`RESULT: FAIL - ${name}\n   ${error && error.stack ? error.stack.split("\n").slice(0, 5).join("\n   ") : error}`);
	}
}
async function groupAsync(name, fn) {
	try {
		await fn();
		passed += 1;
		console.log(`RESULT: PASS - ${name}`);
	} catch (error) {
		failed += 1;
		console.error(`RESULT: FAIL - ${name}\n   ${error && error.stack ? error.stack.split("\n").slice(0, 5).join("\n   ") : error}`);
	}
}

// ---------------------------------------------------------------- 1. 导出契约 + satisfiesRange 表驱动

group("导出契约：schema / 三态 / FORCE_ENV / parseVersion", () => {
	assertEq(REVIEWED_HOSTS_SCHEMA, "drydock-reviewed-hosts/1", "REVIEWED_HOSTS_SCHEMA");
	assertDeepEq([...GATE_VERDICTS], ["pass", "warn", "refuse"], "GATE_VERDICTS 必须恰好是三态且顺序固定");
	assertEq(FORCE_ENV, "DSH_DRYDOCK_FORCE_HOST", "FORCE_ENV");
	assertDeepEq(parseVersion("0.2.2-rc.5"), { core: [0, 2, 2], pre: ["rc", "5"] }, "parseVersion 预发布");
	assertDeepEq(parseVersion("0.3.0-0"), { core: [0, 3, 0], pre: ["0"] }, "parseVersion -0");
	assertDeepEq(parseVersion("v1.2.3+build.7"), { core: [1, 2, 3], pre: null }, "parseVersion 容忍 v 前缀与 build");
	for (const bad of ["", "1.2", "1.2.3.4", "x.y.z", null, void 0, 12, "1.2.3-"]) {
		assertEq(parseVersion(bad), null, `parseVersion(${JSON.stringify(bad)}) 应为 null`);
	}
});

group("satisfiesRange 表驱动（≥20 条，含预发布 / 非法 / 空 / || / ^ / ~ / x.y.x / *）", () => {
	const cases = [
		["1.2.3", "1.2.3", true],
		["1.2.4", "1.2.3", false],
		["1.2.3-rc.1", "1.2.3", false],
		["1.2.3-rc.1", ">=1.2.3-rc.0", true],
		["1.2.3-rc.1", ">=1.2.3", false],
		["0.2.2-rc.5", ">=0.1.7-rc.2 <0.3.0-0", true],
		["0.1.7-rc.1", ">=0.1.7-rc.2 <0.3.0-0", false],
		["0.3.0-0", ">=0.1.7-rc.2 <0.3.0-0", false],
		["0.3.0", ">=0.1.7-rc.2 <0.3.0-0", false],
		["1.5.0", "^1.2.3", true],
		["2.0.0", "^1.2.3", false],
		["1.2.2", "^1.2.3", false],
		["0.0.3", "^0.0.3", true],
		["0.0.4", "^0.0.3", false],
		["0.2.9", "^0.2.0", true],
		["0.3.0", "^0.2.0", false],
		["0.2.2-rc.5", "^0.2.2", false],
		["1.2.9", "~1.2.3", true],
		["1.3.0", "~1.2.3", false],
		["2.0.0-rc.1", "~2.0.0", false],
		["2.0.0-rc.1", "~2.0", true],
		["1.4.9", "1.4.x", true],
		["1.5.0", "1.4.x", false],
		["3.1.0", "1.x || >=3.0.0", true],
		["0.5.0", ">=0.1.7 <0.3.0-0 || 0.5.x", true],
		["9.9.9", "*", true],
		["1.2.3", "", false],
		["1.2.3", "   ", false],
		["1.2.3", "workspace:*", false],
		["1.2.3", "not-a-range", false],
		["1.2.3", ">=1.0.0 <", false],
		["1.2.3", ">=1.0.0 || garbage", false],
		["abc", "*", false],
		[null, "*", false],
		["1.2.3 - 2.3.4", "1.2.3 - 2.3.4", false],
		["1.2.3", "1.2.3 - 2.3.4", true],
		["2.3.5", "1.2.3 - 2.3.4", false],
		["1.9.9", "1.2.3 - 2", true]
	];
	let checked = 0;
	for (const [version, range, expected] of cases) {
		assertEq(satisfiesRange(version, range), expected, `satisfiesRange(${JSON.stringify(version)}, ${JSON.stringify(range)})`);
		checked += 1;
	}
	assert(checked >= 20, `表驱动用例数应为 ≥20，实测 ${checked}`);
	// 不抛是硬要求：一堆怪输入都必须安静返回 false
	for (const [version, range] of [["1.2.3", null], ["1.2.3", void 0], ["1.2.3", 42], ["1.2.3", "~> "], ["1.2.3", "^"], ["1.2.3", ">*"], ["1.2.3", "<*"]]) {
		assertEq(satisfiesRange(version, range), false, `satisfiesRange(${JSON.stringify(version)}, ${JSON.stringify(range)}) 必须安静返回 false`);
	}
	assertEq(satisfiesRange("1.2.3", ">*"), false, ">* 在 semver 里恒不满足");
});

// ---------------------------------------------------------------- 2. 宿主口径对齐

group("与宿主 evaluatePluginCompatibility 口径对齐", () => {
	// 宿主源码：satisfies = (v, range) => range.trim() !== "" && semver.satisfies(v, range, { includePrerelease: true })
	const RANGE = ">=0.1.7-rc.2 <0.3.0-0";
	assertEq(satisfiesRange("0.2.2-rc.5", RANGE), true, "0.2.2-rc.5 在 >=0.1.7-rc.2 <0.3.0-0 内");
	assertEq(satisfiesRange("0.3.0-0", RANGE), false, "0.3.0-0 不在 <0.3.0-0 内（上界 -0 语义）");
	assertEq(satisfiesRange("0.3.0", RANGE), false, "0.3.0 不在 <0.3.0-0 内");
	assertEq(satisfiesRange("0.1.7-rc.1", RANGE), false, "0.1.7-rc.1 低于下界 rc.2");
	assertEq(satisfiesRange("0.1.7-rc.2", RANGE), true, "下界本身包含");
	assertEq(satisfiesRange("0.2.2", RANGE), true, "正式版 0.2.2 也在内");
	// includePrerelease 的关键差异：默认 semver 会「不带预发布比较器就排除预发布」，这里不排除
	assertEq(satisfiesRange("1.2.3-rc.1", ">=1.0.0", true), true, "includePrerelease：预发布也能落在普通范围里");
});

// ---------------------------------------------------------------- 3. reviewed-hosts 表

group("reviewed-hosts：真实表可读、结构诚实、坏输入只报 issue 不崩", () => {
	const real = loadReviewedHosts({});
	assertEq(real.ok, true, `真实表应可读（issues=${JSON.stringify(real.issues)}）`);
	assertEq(real.table.schema, REVIEWED_HOSTS_SCHEMA, "真实表 schema");
	assert(real.table.hosts.length >= 1, "真实表至少要有一条实测宿主");
	for (const rule of real.table.hosts) {
		assert(typeof rule.id === "string" && rule.id !== "", "每条规则都要有 id");
		assert(rule.kernelRange.trim() !== "", `规则 ${rule.id} 必须有 kernelRange`);
		assert(typeof rule.notes === "string" && rule.notes.length >= 10, `规则 ${rule.id} 必须写清 notes（不许只写个名字就声称复核过）`);
		if (rule.form === "web") assertEq(rule.shellRange, null, `web 规则 ${rule.id} 的 shellRange 必须是 null`);
		assert(rule.reviewedAt !== null && rule.expiresAt !== null, `规则 ${rule.id} 必须有 reviewedAt / expiresAt`);
		assert(Date.parse(rule.expiresAt) > Date.parse(rule.reviewedAt), `规则 ${rule.id} 的 expiresAt 必须晚于 reviewedAt`);
	}
	const web = real.table.hosts.find((rule) => rule.form === "web");
	assert(web !== void 0, "真实表里必须有 web 形态实测条目");
	assertEq(satisfiesRange("0.2.2-rc.5", web.kernelRange), true, "本机 0.2.2-rc.5 应命中真实表规则");

	const dir = tmpRoot("table");
	const badJson = join(dir, "bad.json");
	writeFileSync(badJson, "{ 这不是 JSON", "utf8");
	const badResult = loadReviewedHosts({ file: badJson });
	assertEq(badResult.ok, false, "坏 JSON 应 ok:false");
	assert(badResult.issues.some((issue) => issue.code === "table-invalid-json"), "坏 JSON 要报 table-invalid-json");
	assertCn(badResult.issues[0].message, "坏 JSON 的 issue");
	assertEq(badResult.table.hosts.length, 0, "坏 JSON 不应带出任一规则");

	const missing = loadReviewedHosts({ file: join(dir, "nope.json") });
	assertEq(missing.ok, false, "缺表应 ok:false");
	assert(missing.issues.some((issue) => issue.code === "table-missing"), "缺表要报 table-missing");

	const partial = join(dir, "partial.json");
	writeFileSync(partial, JSON.stringify({
		schema: REVIEWED_HOSTS_SCHEMA,
		defaultTtlDays: 30,
		hosts: [
			{ id: "no-range", form: "web", reviewedAt: "2026-11-01T00:00:00Z", expiresAt: "2026-12-01T00:00:00Z" },
			{ id: "bad-form", form: "tablet", kernelRange: "*", reviewedAt: "2026-11-01T00:00:00Z", expiresAt: "2026-12-01T00:00:00Z" },
			{ id: "backwards", form: "web", kernelRange: "*", reviewedAt: "2026-11-20T00:00:00Z", expiresAt: "2026-11-01T00:00:00Z" },
			{ id: "ok", form: "web", kernelRange: ">=0.2.0 <0.3.0-0", reviewedAt: "2026-11-20T00:00:00Z", expiresAt: "2026-12-20T00:00:00Z" }
		]
	}), "utf8");
	const partialResult = loadReviewedHosts({ file: partial, now: NOW });
	const codes = partialResult.issues.map((issue) => issue.code);
	assert(codes.includes("host-kernel-range-missing"), `缺 kernelRange 要报 issue（实测 ${codes.join(",")}）`);
	assert(codes.includes("host-form-invalid"), `非法 form 要报 issue（实测 ${codes.join(",")}）`);
	assert(codes.includes("host-expiry-before-review"), `expiresAt 早于 reviewedAt 要报 issue（实测 ${codes.join(",")}）`);
	assertEq(partialResult.table.hosts.length, 2, "只有缺字段那条被跳过（backwards/ok 仍可用）");
	for (const issue of partialResult.issues) assertCn(issue.message, `issue ${issue.code}`);
});

// ---------------------------------------------------------------- 4/5/6. 三态

group("命中未过期规则 → pass + ruleId", () => {
	const result = gate({ target: { name: "dsh-vision-router", version: "1.2.0", engines: {}, peerDependencies: {} } });
	assertEq(result.verdict, "pass", "命中规则应 pass");
	assertEq(result.allowed, true, "pass 必须 allowed");
	assertEq(result.code, "gate-pass", "code 应为 gate-pass");
	assertEq(result.ruleId, "dsh-web-0.2.2-rc.5", "ruleId 应命中规则 id");
	assertEq(result.forced, false, "未强制");
	assertEq(result.audit.shouldRecord, false, "未强制不写审计");
	assertEq(result.host.kernel.version, "0.2.2-rc.5", "回带宿主内核版本");
	for (const reason of result.reasons) assertCn(reason.message, `reason ${reason.code}`);
});

group("未命中（未验证宿主）→ install/update refuse，repair warn", () => {
	const unreviewed = gate({ host: hostWeb("0.4.0"), target: null });
	assertEq(unreviewed.verdict, "refuse", "未验证宿主在 install 下应 refuse");
	assertEq(unreviewed.allowed, false, "refuse 必须 allowed=false");
	assertEq(unreviewed.code, "unreviewed-host", "code 应为 unreviewed-host");
	assertEq(unreviewed.ruleId, null, "未命中不应有 ruleId");
	const reason = unreviewed.reasons.find((item) => item.code === "unreviewed-host");
	assertCn(reason.message, "unreviewed-host 文案");
	assertIncludes(reason.message, "0.4.0", "文案要点名宿主版本");

	assertEq(gate({ host: hostWeb("0.4.0"), mode: "update" }).verdict, "refuse", "update 同样 refuse");
	for (const mode of ["repair", "fix"]) {
		const repaired = gate({ host: hostWeb("0.4.0"), mode });
		assertEq(repaired.verdict, "warn", `${mode} 模式应降级为 warn`);
		assertEq(repaired.allowed, true, `${mode} 模式必须 allowed（救援优先，不能堵门）`);
	}
	// 形态 unknown（社区客户端等）不拿任何规则放行
	const unknownForm = gate({ host: { form: "unknown", kernel: { version: "0.2.2-rc.5" }, shell: null } });
	assertEq(unknownForm.verdict, "refuse", "form=unknown 不得命中 web 规则");
	assertEq(unknownForm.code, "unreviewed-host", "form=unknown 的 code");

	// 取不到宿主内核版本：不拿 null 去和 requirements 比较（否则会误报「要求不满足」），结论停在未验证宿主
	const noKernel = gate({
		host: { form: "web", kernel: { version: null }, shell: null },
		target: { name: "dsh-x", version: "1.0.0", engines: { dsh: ">=0.1.7-rc.2 <0.3.0-0" }, peerDependencies: null }
	});
	assertEq(noKernel.code, "unreviewed-host", "内核版本未知时不得误报 requirements-unmet");
	assertEq(noKernel.allowed, false, "install 下取不到宿主版本 → 按未验证宿主拒绝");
	assert(noKernel.reasons.some((item) => item.code === "host-version-unavailable"), "应给出 host-version-unavailable 理由");
	assertEq(gate({ host: { form: "web", kernel: { version: null }, shell: null }, mode: "repair" }).allowed, true, "repair 下取不到宿主版本只 warn");
});

group("过期规则 → refuse + review-expired（message 含过期时间）", () => {
	const expired = gate({
		table: tableOf([webRule({ expiresAt: "2026-11-29T00:00:00.000Z", reviewedAt: "2026-10-30T00:00:00.000Z" })]),
		target: { name: "dsh-x", version: "1.0.0", engines: {}, peerDependencies: {} }
	});
	assertEq(expired.verdict, "refuse", "过期应 refuse");
	assertEq(expired.allowed, false, "过期必须 allowed=false");
	assertEq(expired.code, "review-expired", "code 应为 review-expired");
	assertEq(expired.ruleId, "dsh-web-0.2.2-rc.5", "过期也要带上规则 id");
	const reason = expired.reasons.find((item) => item.code === "review-expired");
	assertIncludes(reason.message, "2026-11-29T00:00:00.000Z", "文案要点名过期时间");
	assertCn(reason.message, "review-expired 文案");
	const repaired = gate({
		mode: "repair",
		table: tableOf([webRule({ expiresAt: "2026-11-29T00:00:00.000Z" })])
	});
	assertEq(repaired.verdict, "warn", "repair 下过期只 warn");
	assertEq(repaired.allowed, true, "repair 下过期不拦");
});

// ---------------------------------------------------------------- 7/8. requirements

group("engines.dsh 不满足 → refuse + requirements-unmet；满足 → pass", () => {
	const unmet = gate({ target: { name: "dsh-old", version: "2.0.0", engines: { dsh: ">=0.4.0 <0.5.0" }, peerDependencies: null } });
	assertEq(unmet.verdict, "refuse", "engines 不满足应 refuse");
	assertEq(unmet.code, "requirements-unmet", "code 应为 requirements-unmet");
	const reason = unmet.reasons.find((item) => item.code === "requirements-unmet");
	assertIncludes(reason.message, "engines.dsh", "文案要点名 engines.dsh 字段");
	assertIncludes(reason.message, "0.2.2-rc.5", "文案要点名本机宿主版本");
	assertIncludes(reason.message, "宿主", "文案要说明宿主会拒绝加载");
	assertCn(reason.message, "requirements-unmet 文案");
	// repair 模式也不放宽（硬事实）
	assertEq(gate({ mode: "repair", target: { name: "dsh-old", version: "2.0.0", engines: { dsh: ">=0.4.0" }, peerDependencies: null } }).verdict, "refuse", "repair 下 requirements 不满足同样 refuse");

	const met = gate({ target: { name: "dsh-new", version: "1.0.0", engines: { dsh: ">=0.1.7-rc.2 <0.3.0-0" }, peerDependencies: null } });
	assertEq(met.verdict, "pass", "engines 满足应 pass");
	// 空 / 非法 range 视为不满足（与宿主 satisfies 的 range.trim()!=="" 口径一致）
	assertEq(gate({ target: { name: "dsh-empty", version: "1.0.0", engines: { dsh: "  " }, peerDependencies: null } }).code, "requirements-unmet", "空 engines.dsh 视为不满足");
	assertEq(gate({ target: { name: "dsh-bad", version: "1.0.0", engines: { dsh: "workspace:*" }, peerDependencies: null } }).code, "requirements-unmet", "engines.dsh 里的 workspace: 视为不满足");
});

group("只有 @deepseek-ai/dsh-* peers：不满足 → refuse；workspace:^ 视为当前版本；peer 缺失只 warn", () => {
	const unmetPeers = gate({
		target: { name: "dsh-peer", version: "1.0.0", engines: null, peerDependencies: { "@deepseek-ai/dsh-client-ui-renderer": ">=0.4.0 <0.5.0" } }
	});
	assertEq(unmetPeers.verdict, "refuse", "DSH peer 不满足应 refuse");
	assertEq(unmetPeers.code, "requirements-unmet", "peer 不满足的 code");
	assertIncludes(unmetPeers.reasons.find((item) => item.code === "requirements-unmet").message, "dsh-client-ui-renderer", "文案要点名 peer");

	const workspace = gate({
		target: { name: "dsh-peer", version: "1.0.0", engines: null, peerDependencies: { "@deepseek-ai/dsh": "workspace:^", "@deepseek-ai/dsh-home-paths": "workspace:*" } }
	});
	assertEq(workspace.verdict, "pass", "workspace:^ / workspace:* 应视为当前版本（满足）");

	const nonDshPeer = gate({
		target: { name: "dsh-peer", version: "1.0.0", engines: null, peerDependencies: { "react-dom": ">=99.0.0" } }
	});
	assertEq(nonDshPeer.verdict, "pass", "非 @deepseek-ai/dsh* 的 peer 不参与宿主判定（与宿主 unmetRequirements 一致）");

	const peerMissing = gate({
		target: { name: "dsh-peer", version: "1.0.0", engines: null, peerDependencies: { "@deepseek-ai/dsh-api-gateway": ">=0.1.7-rc.2 <0.3.0-0" } },
		peerInstalled: (name) => name !== "@deepseek-ai/dsh-api-gateway"
	});
	assertEq(peerMissing.verdict, "warn", "peer 缺失只 warn");
	assertEq(peerMissing.allowed, true, "peer 缺失不得拦截安装");
	assert(peerMissing.reasons.some((item) => item.code === "peer-missing"), "应报 peer-missing");
});

// ---------------------------------------------------------------- 9. force + 审计

group("force（env / 参数）→ allowed + forced + 审计；recordGateAudit 追加一行且坏路径不抛", () => {
	const forced = gate({ host: hostWeb("0.4.0"), env: { [FORCE_ENV]: "1" } });
	assertEq(forced.verdict, "warn", "强制放行后 verdict 应为 warn");
	assertEq(forced.allowed, true, "强制放行必须 allowed");
	assertEq(forced.forced, true, "forced 应为 true");
	assertEq(forced.forceRequired, true, "forceRequired 应为 true（这条结论本来需要强制）");
	assertEq(forced.audit.shouldRecord, true, "强制必须写审计");
	assertEq(forced.audit.entry.force.env, true, "审计条目要记 force 来自 env");
	assertEq(forced.audit.entry.host.kernel, "0.4.0", "审计条目要记宿主版本");
	assert(forced.reasons.some((item) => item.code === "force-applied"), "应有 force-applied 理由");
	assert(typeof forced.audit.entry.tool.name === "string" && forced.audit.entry.tool.name !== "", "审计条目里的工具名不能为空");
	assertEq(forced.audit.entry.tool.version, PKG_VERSION, "审计条目要带工具版本（读自 package.json）");
	assertEq(gate({ host: hostWeb("0.4.0"), force: true, env: {} }).forced, true, "调用方 --force 参数同样生效");
	assertEq(gate({ host: hostWeb("0.4.0"), force: false, env: { [FORCE_ENV]: "0" } }).allowed, false, "FORCE=0 不算强制");
	// requirements 不满足也能被强制放行（但要留 warn + 审计）
	const forcedUnmet = gate({ force: true, env: {}, target: { name: "dsh-old", version: "2.0.0", engines: { dsh: ">=0.4.0" }, peerDependencies: null } });
	assertEq(forcedUnmet.allowed, true, "force 也能放行 requirements-unmet");
	assertEq(forcedUnmet.forced, true, "requirements 被强制时 forced=true");

	const dir = tmpRoot("audit");
	const file = join(dir, ".drydock", "compat-audit.jsonl");
	const written = recordGateAudit({ entry: forced.audit.entry, file, fsx: null, now: NOW });
	assertEq(written.ok, true, `审计应写成功（${written.message}）`);
	const lines = readFileSync(file, "utf8").trim().split("\n");
	assertEq(lines.length, 1, "应追加 1 行");
	const record = JSON.parse(lines[0]);
	assertEq(record.verdict, "warn", "审计行要含 verdict");
	assertEq(record.forced, true, "审计行要含 forced");
	assertEq(record.at, NOW.toISOString(), "审计行要含时间");
	assert(typeof record.tool.name === "string" && record.tool.name !== "", "审计行要含工具名");

	// 坏路径：父级是普通文件 → 必须安静返回 ok:false，不抛
	const blocker = join(dir, "blocker.txt");
	writeFileSync(blocker, "x", "utf8");
	const badPath = join(blocker, "sub", "compat-audit.jsonl");
	const bad = recordGateAudit({ entry: forced.audit.entry, file: badPath, now: NOW });
	assertEq(bad.ok, false, "坏路径应 ok:false");
	assertCn(bad.message, "坏路径的提示");
});

// ---------------------------------------------------------------- 10. target 缺失

group("target 取不到（engines/peers 都是 null 或整个缺失）→ warn 不拦，code 可读", () => {
	const noTarget = gate({ target: null });
	assertEq(noTarget.verdict, "warn", "没有目标清单应 warn");
	assertEq(noTarget.allowed, true, "取不到证据绝不拒绝安装");
	assertEq(noTarget.code, "target-metadata-unavailable", "code 应可读");
	assert(noTarget.reasons.some((item) => item.code === "target-metadata-unavailable"), "应有 target-metadata-unavailable 理由");
	const unknownMeta = gate({ target: { name: "dsh-x", version: "1.0.0", engines: null, peerDependencies: null } });
	assertEq(unknownMeta.verdict, "warn", "engines/peers 都为 null 视为取不到清单");
	assertEq(unknownMeta.allowed, true, "同样不拦");
	assertEq(unknownMeta.target.name, "dsh-x", "仍回带包名");
	for (const reason of unknownMeta.reasons) assertCn(reason.message, `reason ${reason.code}`);
});

// ---------------------------------------------------------------- 11. hostFromDescriptor

group("hostFromDescriptor：T1 描述转换正确；社区客户端不得走桌面规则", () => {
	const official = hostFromDescriptor({
		schema: "drydock-host-descriptor/1",
		form: "desktop",
		product: "desktop-official",
		vendor: "deepseek",
		kernel: { version: "0.2.2-rc.5", source: "desktop-runtime.json" },
		shell: { version: "35.0.0", name: "electron", source: "desktop-runtime.json" },
		profile: { name: "desktop", dir: "x", locked: true },
		readOnly: false,
		evidence: [],
		warnings: [],
		detectedAt: "2026-11-30T00:00:00Z"
	});
	assertDeepEq(official, { form: "desktop", kernel: { version: "0.2.2-rc.5" }, shell: { version: "35.0.0" } }, "官方桌面 descriptor 转换");

	const community = hostFromDescriptor({
		schema: "drydock-host-descriptor/1",
		form: "unknown",
		product: "desktop-community",
		vendor: "anywhere-labs",
		kernel: { version: "0.2.2-rc.5", source: null },
		shell: null,
		profile: { name: null, dir: null, locked: false },
		readOnly: true,
		evidence: [],
		warnings: [{ code: "community-client-readonly", message: "只读识别" }],
		detectedAt: "2026-11-30T00:00:00Z"
	});
	assertEq(community.form, "unknown", "社区客户端 form 必须 unknown");
	const desktopTable = tableOf([webRule({ id: "dsh-desktop-0.2.2-rc.5", form: "desktop", shellRange: "*" })]);
	const communityGate = gate({ host: community, table: desktopTable, target: { name: "dsh-x", version: "1.0.0", engines: {}, peerDependencies: {} } });
	assertEq(communityGate.verdict, "refuse", "社区客户端不能走桌面规则（只读识别不接管）");
	assertEq(communityGate.code, "unreviewed-host", "社区客户端的 code");

	const readonlyDesktop = hostFromDescriptor({ form: "desktop", product: "desktop-official", readOnly: true, kernel: { version: "0.2.2-rc.5" }, shell: { version: "35.0.0" } });
	assertEq(readonlyDesktop.form, "unknown", "readOnly=true 的形态一律按 unknown（不给桌面规则放行）");
	assertDeepEq(hostFromDescriptor(null), { form: "unknown", kernel: { version: null }, shell: null }, "空 descriptor 兜底");
});

// ---------------------------------------------------------------- 12. 幂等

group("幂等：同一输入两次结果一致，判定本身不写审计", () => {
	const options = {
		host: hostWeb(),
		target: { name: "dsh-x", version: "1.2.0", engines: { dsh: ">=0.1.7-rc.2 <0.3.0-0" }, peerDependencies: { "@deepseek-ai/dsh": "workspace:^" } },
		mode: "update",
		table: tableOf([webRule()]),
		now: NOW,
		env: {}
	};
	const first = evaluateHostGate(options);
	const second = evaluateHostGate(options);
	assertEq(JSON.stringify(first), JSON.stringify(second), "同输入两次调用必须完全一致");
	assertEq(first.evaluatedAt, second.evaluatedAt, "evaluatedAt 由注入的 now 决定");

	// 判定路径不得写盘：拿会抛错的 fsx 做哨兵，evaluateHostGate 不应触碰 append
	let appends = 0;
	const sentinel = {
		appendFileSync: () => {
			appends += 1;
			throw new Error("门禁判定不该写审计");
		},
		existsSync: () => true,
		readFileSync: () => readFileSync(join(ROOT, "compat", "reviewed-hosts.json"), "utf8")
	};
	const third = evaluateHostGate({ ...options, table: void 0, fsx: sentinel });
	assertEq(appends, 0, "evaluateHostGate 不得写审计（审计由调用方显式 recordGateAudit）");
	assertEq(third.allowed, true, "哨兵注入下表仍然可读（走 loadReviewedHosts）");
	assertEq(recordGateAudit({ entry: third.audit.entry, file: join(tmpRoot("idem"), "a.jsonl"), now: NOW }).ok, true, "recordGateAudit 单次调用写一行");
});

// ---------------------------------------------------------------- 13. 复核有效期体检（1.1.5）
// 背景：门禁 30 天过期即失效，过期后 install/update 对**所有宿主**默认拒绝。
// reviewExpiry 是只读体检（不进 loadReviewedHosts().issues、不改任何门禁判定），
// 用于 doctor 提前 REVIEW_WARNING_DAYS 天预警"该续期了"。

group("reviewExpiry：ok / warning / expired / unknown 四态与边界", () => {
	assertEq(REVIEW_WARNING_DAYS, 14, "预警阈值是 14 天（改动要同步 docs/兼容门禁-reviewed-hosts.md）");
	const base = { id: "dsh-web-x", form: "web", kernelRange: ">=0.2.0 <0.3.0-0", shellRange: null };
	const at = (expiresAt) => reviewExpiry({ ...base, reviewedAt: "2026-12-03T00:00:00Z", expiresAt }, new Date("2026-12-03T00:00:00Z"));

	const ok = at("2027-01-02T00:00:00Z"); // 30 天后
	assertEq(ok.state, "ok", "30 天后到期应是 ok");
	assertEq(ok.daysLeft, 30, "daysLeft 应为 30");
	assertEq(ok.expiresAt, "2027-01-02T00:00:00.000Z", "expiresAt 原样回读为 ISO");
	assertCn(ok.message, "ok 文案");

	const boundary = at("2026-12-17T00:00:00Z"); // 恰好 14 天后
	assertEq(boundary.state, "ok", "恰好 14 天仍算 ok（阈值是「少于 14 天」才预警）");
	const soon = at("2026-12-16T00:00:00Z"); // 13 天后
	assertEq(soon.state, "warning", "13 天后应是 warning");
	assertEq(soon.daysLeft, 13, "warning 的 daysLeft 应为 13");
	assertCn(soon.message, "warning 文案");
	assertIncludes(soon.message, "14", "warning 文案要写出续期窗口的可操作含义");

	const expiredSameDay = at("2026-12-03T00:00:00Z"); // 到期时刻 = 现在
	assertEq(expiredSameDay.state, "expired", "到期时刻即视为已过期（<= now）");
	const expiredLong = reviewExpiry({ ...base, reviewedAt: "2026-11-01T00:00:00Z", expiresAt: "2026-11-15T00:00:00Z" }, new Date("2026-12-03T00:00:00Z"));
	assertEq(expiredLong.state, "expired", "早已过期应是 expired");
	assertEq(expiredLong.daysLeft, -18, "过期天数要如实为负");
	assertCn(expiredLong.message, "expired 文案");

	const unknown = reviewExpiry({ ...base, reviewedAt: "2026-12-03T00:00:00Z" }, new Date("2026-12-03T00:00:00Z"));
	assertEq(unknown.state, "unknown", "缺 expiresAt 应是 unknown（不给假结论）");
	assertEq(unknown.daysLeft, null, "unknown 的 daysLeft 必须是 null");
	assertCn(unknown.message, "unknown 文案");

	// 不改门禁判定：真实表里即使规则将到期，evaluateHostGate 仍按原语义给 pass
	const webRule = {
		id: "dsh-web-soon",
		form: "web",
		kernelRange: ">=0.2.2-rc.5 <0.3.0-0",
		shellRange: null,
		reviewedAt: new Date(NOW.getTime() - 20 * 86400000).toISOString(),
		expiresAt: new Date(NOW.getTime() + 10 * 86400000).toISOString()
	};
	const table = { schema: REVIEWED_HOSTS_SCHEMA, updatedAt: NOW.toISOString(), defaultTtlDays: 30, hosts: [webRule] };
	const gate = evaluateHostGate({
		host: { form: "web", kernel: { version: "0.2.2-rc.5" }, shell: null },
		mode: "install",
		table,
		now: NOW,
		env: {}
	});
	assertEq(gate.allowed, true, "临近到期但未过期 → 仍然放行（预警不改门禁语义）");
	// 这条用例没有 target 元数据，evaluateHostGate 会附带 target-metadata-unavailable(warn)，
	// 所以这里只断言"不是 refuse"——重点是预警不改变拒绝/放行语义。
	assert(gate.verdict !== "refuse", `临近到期不应被拒绝（实测 verdict=${gate.verdict}）`);
});

// ---------------------------------------------------------------- 14. preflight 宿主事实（W1）
// 口径：门禁宿主形态与 snapshot.hostForm 同源（引擎事实优先、首启画像缓存兜底）；
// 桌面壳版本接 desktop-runtime.json 的 release.version（复用 host-descriptor 的 asar 只读解析），
// 读不到 = shell null，不命中桌面行。

/** 造一个真实 asar 归档（归档头 + 单条目），格式与 electron asar 一致。 */
function writeAsar(resources, entryName, payload) {
	const payloadBytes = Buffer.from(payload, "utf8");
	const manifest =
		entryName === "desktop-runtime.json"
			? { files: { "desktop-runtime.json": { size: payloadBytes.length, offset: "0" } } }
			: { files: { dsh: { files: { "desktop-runtime.json": { size: payloadBytes.length, offset: "0" } } } } };
	const json = Buffer.from(JSON.stringify(manifest), "utf8");
	const padded = Buffer.alloc(Math.ceil(json.length / 4) * 4);
	json.copy(padded);
	const headerSize = 8 + padded.length;
	const header = Buffer.alloc(16 + padded.length);
	header.writeUInt32LE(4, 0);
	header.writeUInt32LE(headerSize, 4);
	header.writeUInt32LE(headerSize - 4, 8);
	header.writeUInt32LE(json.length, 12);
	padded.copy(header, 16);
	mkdirSync(resources, { recursive: true });
	writeFileSync(join(resources, "app.asar"), Buffer.concat([header, payloadBytes]));
}

function desktopRule() {
	return webRule({
		id: "dsh-desktop-0.2.2-rc.5",
		form: "desktop",
		kernelRange: ">=0.2.2-rc.5 <0.3.0-0",
		shellRange: ">=0.2.2-rc.5 <0.3.0-0",
		notes: "fixture：桌面形态实测"
	});
}

await groupAsync("preflight 宿主事实（W1）：引擎事实优先 + 缓存兜底 + shell 接 desktop-runtime.json", async () => {
	const { preflightHostGate } = await import("../lib/preflight.mjs");

	const preflightForm = async ({ profileName, suffix, cache, home = null, envExtra = {} } = {}) => {
		const dshHome = home ?? tmpRoot("pf-home");
		if (cache !== undefined) {
			mkdirSync(join(dshHome, ".drydock"), { recursive: true });
			writeFileSync(join(dshHome, ".drydock", "host-profile.json"), JSON.stringify({ form: cache }), "utf8");
		}
		const env = { ...envExtra };
		if (suffix !== undefined) env.DSH_USER_AGENT_SUFFIX = suffix;
		const result = await preflightHostGate({ target: null, mode: "install", env, dshHome, profileName, table: tableOf([]), now: NOW });
		return result.host.form;
	};

	// 事实=desktop + 缓存=web 冲突：引擎事实赢（缓存只在引擎没给 profile 事实时兜底）
	assertEq(await preflightForm({ profileName: "desktop", cache: "web" }), "desktop", "profileName=desktop + 缓存 web → desktop");
	assertEq(await preflightForm({ profileName: "web", suffix: "dsh-profile/desktop", cache: "web" }), "desktop", "引擎 suffix=desktop + 缓存 web → desktop");
	assertEq(await preflightForm({ profileName: "web", cache: "desktop" }), "web", "profileName=web + 缓存 desktop → web（克隆 profile 不能自证桌面）");
	assertEq(await preflightForm({ profileName: "desktop-verify", cache: "desktop" }), "web", "desktop-verify 克隆 profile → web");
	// 引擎没给 profile 事实时才用缓存
	assertEq(await preflightForm({ profileName: "", cache: "desktop" }), "desktop", "缺 profile 名 → 缓存 desktop 兜底");
	assertEq(await preflightForm({ profileName: "", cache: "web" }), "web", "缺 profile 名 → 缓存 web 兜底");
	// 都没有 → unknown，不猜 web
	assertEq(await preflightForm({ profileName: "" }), "unknown", "无 profile 名、无 suffix、无缓存 → unknown");
	// DSH_DRYDOCK_HOST 覆盖不得改变门禁形态
	assertEq(await preflightForm({ profileName: "web", envExtra: { DSH_DRYDOCK_HOST: "desktop" } }), "web", "DSH_DRYDOCK_HOST 覆盖不得改变 preflight 形态（web）");
	assertEq(await preflightForm({ profileName: "desktop", envExtra: { DSH_DRYDOCK_HOST: "web" } }), "desktop", "DSH_DRYDOCK_HOST 覆盖不得改变 preflight 形态（desktop）");

	// 内核 fixture（profileDir 下放假的 dsh-app-boot manifest）
	const profileDir = tmpRoot("pf-profile");
	mkdirSync(join(profileDir, "node_modules", "@deepseek-ai", "dsh-app-boot"), { recursive: true });
	writeFileSync(join(profileDir, "node_modules", "@deepseek-ai", "dsh-app-boot", "package.json"), JSON.stringify({ name: "@deepseek-ai/dsh-app-boot", version: "0.2.2-rc.5" }), "utf8");

	// fixture asar/desktop-runtime → shell 非空，命中桌面行
	const homeA = tmpRoot("pf-home-asar");
	const resourcesA = join(tmpRoot("pf-res-asar"), "resources");
	writeAsar(resourcesA, "dsh/desktop-runtime.json", JSON.stringify({ schemaVersion: 1, release: { version: "0.2.2-rc.5", dshVersion: "0.2.2-rc.5" } }));
	const withShell = await preflightHostGate({
		target: { name: "dsh-x", version: "1.2.0", engines: { dsh: ">=0.1.7-rc.2 <0.3.0-0" }, peerDependencies: {} },
		mode: "install",
		table: tableOf([desktopRule()]),
		now: NOW,
		env: { DSH_DESKTOP_RESOURCES_DIR: resourcesA },
		dshHome: homeA,
		profileDir,
		profileName: "desktop"
	});
	assertDeepEq(withShell.host.shell, { version: "0.2.2-rc.5" }, "fixture asar/desktop-runtime.json → shell 版本 = release.version");
	assertEq(withShell.verdict, "pass", "desktop + shell 命中桌面复核行 → pass");
	assertEq(withShell.ruleId, "dsh-desktop-0.2.2-rc.5", "命中的桌面规则 id");

	// 读不到 → shell=null，不命中桌面行
	const homeB = tmpRoot("pf-home-missing");
	const noShell = await preflightHostGate({
		target: null,
		mode: "install",
		table: tableOf([desktopRule()]),
		now: NOW,
		env: {},
		dshHome: homeB,
		profileDir,
		profileName: "desktop"
	});
	assertEq(noShell.host.shell, null, "读不到 desktop-runtime.json 时 shell=null");
	assertEq(noShell.verdict, "refuse", "shell 缺失不得命中桌面行（refuse）");
	assertEq(noShell.code, "unreviewed-host", "shell 缺失按 unreviewed-host 拒绝");

	// web 形态即使有桌面 runtime 资源也不填 shell
	const webWithRes = await preflightHostGate({
		target: null,
		mode: "install",
		table: tableOf([desktopRule()]),
		now: NOW,
		env: { DSH_DESKTOP_RESOURCES_DIR: resourcesA },
		dshHome: homeA,
		profileDir,
		profileName: "web"
	});
	assertEq(webWithRes.host.form, "web", "profileName=web → form=web");
	assertEq(webWithRes.host.shell, null, "web 形态不读桌面壳版本（shell=null）");
});

// ---------------------------------------------------------------- 汇总

try {
	for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true });
} catch {
	/* 临时目录清理失败不影响结论 */
}

if (failed > 0) {
	console.error(`\nRESULT: FAIL — T2 宿主兼容门禁：${failed} 组失败 / ${passed + failed} 组`);
	process.exit(1);
}
console.log(`\nRESULT: PASS — T2 宿主兼容门禁（${passed} 组断言全部通过）`);
process.exit(0);
