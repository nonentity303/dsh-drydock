// test-crash-signatures.mjs — A3 崩溃签名表质量自检（离线、零依赖、无网络）。
// 用法: node test/test-crash-signatures.mjs
//
// 覆盖方案 §3.3.5 的 A3-01…A3-04 与 §3.3.6 的「表质量 / 负例 / unknown」：
//   · A3-01 正式签名表每条都有 evidence，且样例文件存在、sha256 逐字节一致（0 条缺 evidence）
//   · A3-01 每条正式签名都能在它自己的脱敏样例里命中（只收录能被真实日志验证的条目）
//   · A3-02 裸 ENOENT 不命中任何签名（方案 §7.6-1：不把 ENOENT 泛化归因）
//   · A3-03 `ENOENT … package.json` 命中 plugin-load-enoent（phase=plugin-load）
//   · A3-04 PROVISIONAL 候选**不进**默认输出；喂二手签名文本也只能落 unknown 桶
//   · 结构：id 唯一 / match 是正则 / 阶段合法 / 中文根因与处置 / 零 IO
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SIGNATURES_PATH = join(ROOT, "lib", "crash-signatures.mjs");
const FIXTURE_DIR = join(ROOT, "test", "fixtures", "crash");

const { CRASH_PHASES, CRASH_SIGNATURES, PROVISIONAL_SIGNATURES, UNKNOWN_CLASSIFICATION, classifyLine, matchSignatures, signatureById } = await import(
	"../lib/crash-signatures.mjs"
);
const { attributeCrashes } = await import("../lib/diagnostics.mjs");

let checks = 0;
let failures = 0;
const fail = (name, message) => {
	failures += 1;
	console.error(`FAIL  ${name}\n      ${message}`);
};
const check = async (name, fn) => {
	checks += 1;
	try {
		const detail = await fn();
		console.log(`PASS  ${name}${detail ? ` — ${detail}` : ""}`);
	} catch (error) {
		fail(name, error && error.message ? error.message : String(error));
	}
};
const ok = (condition, message) => {
	if (!condition) throw new Error(message);
};
const eq = (actual, expected, message) => {
	if (actual !== expected) throw new Error(`${message}（实际 ${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}）`);
};

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const fixturePath = (rel) => join(ROOT, ...String(rel).split("/"));
const allFixtureFiles = () =>
	[
		"crash-2026-12-01T08-12-44-512Z-host.log",
		"crash-2026-12-01T08-13-10-220Z-host.log",
		"crash-2026-12-01T08-14-02-388Z-web-boot.log",
		"crash-2026-12-01T08-15-30-900Z-web-boot.log",
		"crash-2026-12-01T08-20-10-004Z-renderer.log",
		"crash-2026-12-01T08-22-45-120Z-host.log",
		"crash-2026-12-01T08-30-00-000Z-web-boot.log",
		"crash-2026-12-01T08-31-00-000Z-host.log"
	].map((name) => ({ name, file: join(FIXTURE_DIR, name) }));

// ------------------------------------------------------------------ A3-01 表质量

await check("A3-01a 正式签名表每条都有 evidence，且 samples 文件存在", () => {
	ok(Array.isArray(CRASH_SIGNATURES) && CRASH_SIGNATURES.length > 0, "CRASH_SIGNATURES 不能为空");
	const missing = [];
	for (const signature of CRASH_SIGNATURES) {
		const evidence = signature.evidence;
		if (!Array.isArray(evidence) || evidence.length === 0) {
			missing.push(`${signature.id}（无 evidence）`);
			continue;
		}
		for (const item of evidence) {
			if (item?.kind !== "log" || typeof item.file !== "string" || typeof item.sha256 !== "string") {
				missing.push(`${signature.id}（evidence 字段不全）`);
				continue;
			}
			if (!existsSync(fixturePath(item.file))) missing.push(`${signature.id}（样例不存在：${item.file}）`);
		}
	}
	eq(missing.length, 0, `有 ${missing.length} 条正式签名缺 evidence 或样例不存在：${missing.join("、")}`);
	return `${CRASH_SIGNATURES.length} 条全部有 evidence 且样例存在`;
});

await check("A3-01b evidence.sha256 与样例文件逐字节一致（只收录真实日志）", () => {
	const mismatched = [];
	for (const signature of CRASH_SIGNATURES) {
		for (const item of signature.evidence) {
			const bytes = readFileSync(fixturePath(item.file));
			const actual = sha256(bytes);
			if (actual !== item.sha256) mismatched.push(`${signature.id}: ${item.file}（期望 ${item.sha256}，实际 ${actual}）`);
		}
	}
	eq(mismatched.length, 0, `样例哈希不一致（样例被改过？）：${mismatched.join("；")}`);
	return "全部逐字节一致";
});

await check("A3-01c 正式签名结构完整：id 唯一 / match 是正则 / 阶段合法 / 中文根因与处置", () => {
	const ids = new Set();
	const problems = [];
	for (const signature of CRASH_SIGNATURES) {
		if (typeof signature.id !== "string" || signature.id === "") problems.push("存在空 id");
		if (ids.has(signature.id)) problems.push(`id 重复：${signature.id}`);
		ids.add(signature.id);
		if (!(signature.match instanceof RegExp)) problems.push(`${signature.id} 的 match 不是正则`);
		if (signature.match.flags.includes("g")) problems.push(`${signature.id} 的 match 带 g 标志（有状态会漏匹配）`);
		if (!CRASH_PHASES.includes(signature.phase)) problems.push(`${signature.id} 的 phase 非法：${signature.phase}`);
		for (const field of ["rootCause", "action", "capability"]) {
			if (typeof signature[field] !== "string" || !/[\u4e00-\u9fff]/.test(signature[field])) problems.push(`${signature.id} 的 ${field} 必须是中文文案`);
		}
		if (!Array.isArray(signature.evidence) || signature.evidence.length === 0) problems.push(`${signature.id} 缺 evidence`);
	}
	eq(problems.length, 0, problems.join("；"));
	return `${ids.size} 条结构完整`;
});

await check("A3-01d 每条正式签名都能在自己的样例里命中（不许有无样例支撑的正式条目）", () => {
	const misses = [];
	for (const signature of CRASH_SIGNATURES) {
		const texts = signature.evidence.map((item) => readFileSync(fixturePath(item.file), "utf8"));
		if (!texts.some((text) => matchSignatures(text).matches.some((match) => match.id === signature.id))) {
			misses.push(signature.id);
		}
	}
	eq(misses.length, 0, `以下正式签名在自己的样例里一次都没命中：${misses.join("、")}`);
	return "全部可被样例验证";
});

await check("A3-01e 样例覆盖四类：plugin-load / boot-handshake / runtime 有正式签名，unknown 有未匹配样例", () => {
	const phases = new Set(CRASH_SIGNATURES.map((signature) => signature.phase));
	for (const phase of ["plugin-load", "boot-handshake", "runtime"]) ok(phases.has(phase), `正式签名表缺少 ${phase} 阶段的条目`);
	ok(!phases.has("unknown"), "unknown 是「未匹配」桶，不应有正式签名把未知当结论");
	const unknownSample = readFileSync(join(FIXTURE_DIR, "crash-2026-12-01T08-30-00-000Z-web-boot.log"), "utf8");
	const result = matchSignatures(unknownSample);
	eq(result.matches.length, 0, "unknown 样例不该命中任何正式签名");
	ok(result.unknownLines.length >= 3, `unknown 样例应留下未匹配行：${result.unknownLines.length}`);
	return `正式阶段 ${[...phases].join(" / ")}；unknown 样例 ${result.unknownLines.length} 行`;
});

// ------------------------------------------------------------------ A3-02 裸 ENOENT 负例

await check("A3-02 裸 ENOENT 不命中任何签名（方案 §7.6-1：不泛化）", () => {
	const bareLines = [
		"ENOENT: no such file or directory",
		"ENOENT: no such file or directory, open 'C:\\Users\\demo-user\\AppData\\Local\\Temp\\dsh-cache.tmp'",
		"Error: ENOENT",
		"[plugin-loader] ENOENT while reading cache; continuing",
		"  at ENOENT (node:fs:1:1)"
	];
	for (const line of bareLines) {
		const result = classifyLine(line);
		eq(result.id, UNKNOWN_CLASSIFICATION.id, `裸 ENOENT 被误归因：${line}`);
		eq(result.phase, "unknown", `裸 ENOENT 的 phase 必须是 unknown：${line}`);
	}
	// 真实样例里的裸 ENOENT 文件同样整段不命中
	const text = readFileSync(join(FIXTURE_DIR, "crash-2026-12-01T08-31-00-000Z-host.log"), "utf8");
	eq(matchSignatures(text).matches.length, 0, "含裸 ENOENT 的样例不该命中任何正式签名");
	return `${bareLines.length} 种裸 ENOENT 均为 unknown`;
});

// ------------------------------------------------------------------ A3-03 带上下文命中

await check("A3-03 `ENOENT … package.json` 命中 plugin-load-enoent（phase=plugin-load）", () => {
	const line = "Error: ENOENT: no such file or directory, open 'C:\\Users\\demo-user\\.dsh\\profiles\\web\\node_modules\\dsh-example\\package.json'";
	const result = classifyLine(line);
	eq(result.id, "plugin-load-enoent", "应命中 plugin-load-enoent");
	eq(result.phase, "plugin-load", "阶段应为 plugin-load");
	ok(/package\.json/.test(result.rootCause) || /插件/.test(result.rootCause), "根因应说明插件包/package.json");
	ok(typeof result.action === "string" && result.action !== "", "必须给处置动作");
	return "plugin-load-enoent / plugin-load";
});

await check("A3-03b `Cannot find module` 命中 plugin-load-missing-module（依赖缺失）", () => {
	const result = classifyLine("[plugin-load] dsh-example: Cannot find module '@deepseek-ai/cordis'");
	eq(result.id, "plugin-load-missing-module", "应命中依赖缺失签名");
	eq(result.phase, "plugin-load", "阶段应为 plugin-load");
	eq(classifyLine("Cannot find module 'left-pad'").id, "unknown", "不带 DSH/cordis 上下文的 Cannot find module 不应归因到 DSH 插件");
	return "依赖缺失命中 / 通用模块缺失不归因";
});

// ------------------------------------------------------------------ A3-04 PROVISIONAL 不外泄

await check("A3-04a PROVISIONAL 候选不进默认输出：id 与正式表不相交、喂文本只落 unknown", () => {
	ok(PROVISIONAL_SIGNATURES.length > 0, "候选表不能为空（方案 §3.3.4 候选表）");
	const officialIds = new Set(CRASH_SIGNATURES.map((signature) => signature.id));
	const overlap = PROVISIONAL_SIGNATURES.filter((signature) => officialIds.has(signature.id)).map((signature) => signature.id);
	eq(overlap.length, 0, `候选 id 不得混进正式表：${overlap.join("、")}`);
	for (const signature of PROVISIONAL_SIGNATURES) {
		eq(signature.status, "待核验", `${signature.id} 必须标「待核验」`);
		ok(typeof signature.source === "string" && signature.source !== "", `${signature.id} 必须注明二手来源`);
	}
	const provisionalText = [
		"duplicate loader entry id: dsh-example",
		'command "rules" is already registered',
		"1 entry did not activate",
		"Cannot read properties of undefined (reading 'prepare')",
		"ERR_PNPM_IGNORED_BUILDS",
		"desktop welcome: Web authentication failed",
		"renderer exited: killed"
	].join("\n");
	const result = matchSignatures(provisionalText);
	eq(result.matches.length, 0, `候选签名文本不得命中正式表：${result.matches.map((match) => match.id).join("、")}`);
	ok(result.unknownLines.length === 7, `候选文本应全部进 unknown：${result.unknownLines.length}`);
	const attribution = attributeCrashes({ reports: [{ file: "provisional.log", text: provisionalText }], homeDir: join(ROOT, "test", "fixtures", "crash") });
	eq(attribution.entries.length, 0, "doctor 归因 entries 不得出现候选 id");
	ok(attribution.unknown === 7 && attribution.unknownLines.length === 3, "候选文本应进 unknown 桶并保留前 3 条");
	return `${PROVISIONAL_SIGNATURES.length} 条候选均未进输出`;
});

// ------------------------------------------------------------------ 纯函数行为

await check("classifyLine 对 null / undefined / 非字符串安静返回 unknown；空行不归因", () => {
	for (const value of [null, undefined, 0, {}, [], "   ", "\n\t"]) {
		const result = classifyLine(value);
		eq(result.id, "unknown", `非日志内容不应归因：${JSON.stringify(value)}`);
	}
	return "全部 unknown";
});

await check("matchSignatures 保序：命中行顺序与原文一致，unmatched 不丢", () => {
	const text = [
		"[engine] starting",
		"Error: listen EADDRINUSE: address already in use 127.0.0.1:3080",
		"Uncaught Exception: boom",
		"[engine] handshake timed out after 30000ms",
		"unknown tail line"
	].join("\n");
	const result = matchSignatures(text);
	eq(result.matches.map((match) => match.id).join(","), "boot-port-in-use,runtime-uncaught,boot-handshake-timeout", "命中顺序不对");
	eq(result.unknownLines.length, 2, "未匹配行数不对");
	eq(result.unknownLines[0], "[engine] starting", "未匹配行动顺序不对");
	return "3 命中 + 2 未匹配";
});

await check("signatureById：存在返回条目，未知/非字符串返回 null", () => {
	const entry = signatureById("plugin-load-enoent");
	ok(entry !== null && entry.phase === "plugin-load", "应取到 plugin-load-enoent");
	eq(signatureById("no-such-id"), null, "未知 id 应返回 null");
	eq(signatureById(null), null, "非字符串应返回 null");
	return "查找语义正常";
});

await check("attributeCrashes：字段集合固定，unknown = scanned - matched，byPhase 四键齐全", () => {
	const reports = allFixtureFiles().map(({ name, file }) => ({ file: name, text: readFileSync(file, "utf8") }));
	const attribution = attributeCrashes({ reports, homeDir: join(ROOT, "test", "fixtures", "crash") });
	eq(
		Object.keys(attribution).sort().join(","),
		["available", "byPhase", "entries", "matched", "reason", "scanned", "unknown", "unknownLines"].join(","),
		"crashAttribution 字段集合必须固定"
	);
	eq(attribution.scanned, attribution.matched + attribution.unknown, "unknown 必须等于 scanned - matched");
	eq(attribution.scanned, 35, `全部样例应扫出 35 行非空文本（实际 ${attribution.scanned}）`);
	eq(attribution.matched, 6, `应命中 6 行（实际 ${attribution.matched}）`);
	eq(attribution.unknown, 29, `未匹配应为 29 行（实际 ${attribution.unknown}）`);
	eq(Object.keys(attribution.byPhase).sort().join(","), "boot-handshake,plugin-load,runtime,unknown", "byPhase 必须四键齐全");
	eq(attribution.byPhase["plugin-load"], 2, "plugin-load 阶段命中数不对");
	eq(attribution.byPhase["boot-handshake"], 2, "boot-handshake 阶段命中数不对");
	eq(attribution.byPhase.runtime, 2, "runtime 阶段命中数不对");
	eq(attribution.byPhase.unknown, 29, "byPhase.unknown 应等于未匹配行数");
	const ids = attribution.entries.map((entry) => entry.id).sort();
	eq(ids.join(","), ["boot-handshake-timeout", "boot-port-in-use", "plugin-load-enoent", "plugin-load-missing-module", "runtime-heap-oom", "runtime-uncaught"].join(","), "entries 的 id 集合不对");
	return "35 行 / 6 命中 / 29 unknown / 四阶段";
});

await check("attributeCrashes：没有崩溃文本 → available=false + 中文原因（不猜）", () => {
	const attribution = attributeCrashes({ reports: [], homeDir: ROOT });
	eq(attribution.available, false, "空输入应 unavailable");
	ok(typeof attribution.reason === "string" && /[\u4e00-\u9fff]/.test(attribution.reason), "必须有中文原因");
	eq(attribution.scanned, 0, "scanned 应为 0");
	eq(attribution.entries.length, 0, "entries 应为空");
	return "unavailable + 原因";
});

await check("attributeCrashes：也接受已收集的文件列表（{path} 有界只读），结果与文本输入一致", () => {
	const pathReports = allFixtureFiles().map(({ file }) => ({ path: file }));
	const attribution = attributeCrashes({ reports: pathReports, homeDir: join(ROOT, "test", "fixtures", "crash") });
	eq(attribution.scanned, 35, `按文件路径输入也应扫出 35 行（实际 ${attribution.scanned}）`);
	eq(attribution.matched, 6, "按文件路径输入应命中 6 行");
	eq(attribution.unknown, 29, "按文件路径输入应有 29 行 unknown");
	return "文件列表输入与文本输入一致";
});

await check("零 IO 红线：签名表模块不 import fs / child_process / fetch / 不 spawn", () => {
	const source = readFileSync(SIGNATURES_PATH, "utf8");
	const forbidden = ["node:fs", "node:child_process", "fetch(", "spawn(", "execFile", "writeFile", "readFile"];
	const hits = forbidden.filter((needle) => source.includes(needle));
	eq(hits.length, 0, `lib/crash-signatures.mjs 应为纯函数、零 IO，命中了：${hits.join("、")}`);
	return "零 IO";
});

// ------------------------------------------------------------------ 汇总

if (failures > 0) {
	console.error(`\nRESULT: FAIL（${failures} / ${checks} 项失败）`);
	process.exit(1);
}
console.log(`\nRESULT: PASS（${checks} 项断言全绿）`);
process.exit(0);
