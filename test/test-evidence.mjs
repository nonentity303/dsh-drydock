// test-evidence.mjs — T4 阶段一（schema + evidence/matrix/badge + 生成器）逐条自测，不依赖 T2。
// 用法: node test-evidence.mjs        （退出码 0 = 全绿；1 = 有失败）
//
// 覆盖方案 §7.4 的 1–7、11、12 组（CLI 相关的 8–10 组在 test-evidence-cli.mjs，阶段二补）：
//   1. 三份 schema JSON 可解析、$schema/$id 正确、required 与 zod 定义一致；
//   2. gen-schema --check 通过；连续生成逐字节一致（键排序稳定）；
//   3. tmp 副本改一个字符 → --check 退出码 1 并打印差异摘要；缺失同样失败；
//   4. canonicalJson 键序无关、evidenceHash 稳定、改字段即变；
//   5. validateEvidence 缺字段/错类型/非法 verdict/多余字段 → 中文 issue；
//   6. composeEvidence 补 schema/时间/hash、默认 30 天、非法输入明确报错；
//   7. 过期判定 29/30/31 天边界（now >= expiresAt 即过期，毫秒级不向下取整）；
//   8. aggregateMatrix 跳过过期 + skippedExpired 计数 + 排序稳定；
//   9. writeMatrix 原子写 / matrixUpToDate 逐字节判定；
//  10. buildBadge 字段齐全、renderBadgeMarkdown 含插件/verdict/过期日期；
//  11. 泄露扫描：schema 与样例证据/矩阵/徽章不含用户名、家目录、凭据模式；
//  12. 幂等：同输入两次 checks 一致（除 testedAt/hash 外），同一时间两次结果完全相同。
//
// 红线：离线、不 spawn、只用 os.tmpdir() 临时目录并清理；样例里不出现用户名/家目录/凭据。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	BADGE_JSON_SCHEMA_ID,
	BADGE_SCHEMA,
	BadgeV1,
	DEFAULT_TTL_DAYS,
	EVIDENCE_JSON_SCHEMA_ID,
	EVIDENCE_SCHEMA,
	EvidenceV1,
	JSON_SCHEMA_FILES,
	MATRIX_JSON_SCHEMA_ID,
	MATRIX_SCHEMA,
	MatrixV1,
	VERDICTS
} from "../lib/evidence-schema.mjs";
import { HOST_FORMS } from "../lib/host-profile.mjs";
import {
	canonicalJson,
	composeEvidence,
	defaultEvidencePath,
	EVIDENCE_SCHEMA_ID,
	evidenceHash,
	isExpired,
	summarizeEvidence,
	validateEvidence
} from "../lib/evidence.mjs";
import { aggregateMatrix, matrixUpToDate, serializeMatrix, writeMatrix } from "../lib/matrix.mjs";
import { buildBadge, renderBadgeMarkdown } from "../lib/badge.mjs";
import { checkSchemas, DEFAULT_SCHEMA_DIR, generateAll, main as genMain, stableSortKeys } from "../tools/dev/gen-schema.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCHEMA_DIR = join(REPO_ROOT, "schema");
const BASE = new Date("2026-11-30T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const CJK = /[\u4e00-\u9fff]/;
const tmpRoots = [];

function tmpRoot(tag) {
	const dir = mkdtempSync(join(tmpdir(), `drydock-evidence-${tag}-`));
	tmpRoots.push(dir);
	return dir;
}

function assert(cond, msg) {
	if (!cond) throw new Error(msg);
}
function assertEq(actual, expected, msg) {
	if (!Object.is(actual, expected)) throw new Error(`${msg}（期望 ${JSON.stringify(expected)}，实测 ${JSON.stringify(actual)}）`);
}
function assertDeepEq(actual, expected, msg) {
	const a = JSON.stringify(actual);
	const b = JSON.stringify(expected);
	if (a !== b) throw new Error(`${msg}\n   期望 ${b}\n   实测 ${a}`);
}
function assertIncludes(haystack, needle, msg) {
	if (typeof haystack !== "string" || !haystack.includes(needle)) {
		throw new Error(`${msg}（未找到 ${JSON.stringify(needle)}，实测 ${JSON.stringify(haystack)}）`);
	}
}
function assertCn(text, label) {
	assert(typeof text === "string" && text.trim() !== "", `${label}：文本为空`);
	assert(CJK.test(text), `${label}：不是中文（${text}）`);
}
function assertThrows(fn, label, needle) {
	let error = null;
	try {
		fn();
	} catch (caught) {
		error = caught;
	}
	assert(error !== null, `${label}：应当抛错但没有`);
	const text = error instanceof Error ? error.message : String(error);
	assertCn(text, label);
	if (needle !== void 0) assertIncludes(text, needle, label);
}

// ---------------------------------------------------------------- fixtures

const HOST_WEB = Object.freeze({ form: "web", version: "0.2.2-rc.5", kernel: "0.2.2-rc.5", shell: null });
const PLUGIN_MAIN = Object.freeze({
	name: "dsh-drydock",
	version: "1.1.0-rc.2",
	spec: "file:dsh-drydock-1.1.0-rc.2.tgz",
	tarballSha512: "a".repeat(128)
});
const CHECKS_PASS = Object.freeze([
	Object.freeze({ id: "spec-parse", ok: true, detail: "本地 tgz 可读，manifest 解析成功" }),
	Object.freeze({ id: "package-name", ok: true, detail: "manifest name 与请求一致" }),
	Object.freeze({ id: "loadable-declaration", ok: true, detail: "dsh.bundle.patch 存在且可解析" }),
	Object.freeze({ id: "host-requirements", ok: true, detail: "宿主门禁判定通过" }),
	Object.freeze({ id: "reproducible", ok: true, detail: "记录了 spec、sha512、宿主、工具版本、时间与命令" })
]);

/** 组装一份合法证据；over 可覆盖任意字段（now/ttlDays 单独处理）。 */
function makeEvidence(over = {}) {
	const { now = BASE, ttlDays, ...rest } = over;
	const input = {
		tool: { name: "dsh-drydock", version: "1.1.0" },
		host: HOST_WEB,
		profile: { name: "isolated-verify" },
		plugin: PLUGIN_MAIN,
		checks: CHECKS_PASS,
		verdict: "pass",
		now,
		...rest
	};
	if (ttlDays !== void 0) input.ttlDays = ttlDays;
	return composeEvidence(input);
}

let passed = 0;
let failed = 0;

function group(name, fn) {
	try {
		fn();
		passed++;
		console.log(`RESULT: PASS - ${name}`);
	} catch (error) {
		failed++;
		console.error(`RESULT: FAIL - ${name}\n   ${error && error.stack ? error.stack.split("\n").slice(0, 5).join("\n   ") : error}`);
	}
}

// ---------------------------------------------------------------- 1. schema 文件与契约

group("schema 文件：三份 JSON 可解析、$schema/$id 正确、数据字面量正确、required 固定", () => {
	const expected = [
		{ file: "evidence-v1.json", id: EVIDENCE_JSON_SCHEMA_ID, literal: EVIDENCE_SCHEMA, required: ["schema", "tool", "host", "profile", "plugin", "checks", "verdict", "testedAt", "expiresAt", "evidenceHash"], zod: EvidenceV1 },
		{ file: "matrix-v1.json", id: MATRIX_JSON_SCHEMA_ID, literal: MATRIX_SCHEMA, required: ["schema", "generatedAt", "tool", "entries", "skippedExpired"], zod: MatrixV1 },
		{ file: "badge-v1.json", id: BADGE_JSON_SCHEMA_ID, literal: BADGE_SCHEMA, required: ["schema", "plugin", "hostRange", "verdict", "testedAt", "expiresAt", "evidenceUrl"], zod: BadgeV1 }
	];
	assertEq(SCHEMA_DIR, DEFAULT_SCHEMA_DIR, "生成器默认目录必须就是仓库 schema/（否则 --check 校验的不是真文件）");
	for (const item of expected) {
		const path = join(SCHEMA_DIR, item.file);
		assert(existsSync(path), `${item.file} 必须存在（先跑 --write 生成）`);
		const text = readFileSync(path, "utf8");
		assert(text.endsWith("\n"), `${item.file} 末尾必须有换行`);
		const parsed = JSON.parse(text);
		assertEq(parsed.$schema, "https://json-schema.org/draft/2020-12/schema", `${item.file} 的 $schema`);
		assertEq(parsed.$id, item.id, `${item.file} 的 $id`);
		assertEq(parsed.type, "object", `${item.file} 顶层必须是 object`);
		assertEq(parsed.additionalProperties, false, `${item.file} 必须禁止未定义字段`);
		assertEq(parsed.properties.schema.const, item.literal, `${item.file} 的数据 schema 字面量`);
		assertDeepEq(parsed.required, item.required, `${item.file} 的 required 必须与契约一致（缺字段不许静默）`);
		assertDeepEq(Object.keys(parsed.properties).sort(), Object.keys(item.zod.shape).sort(), `${item.file} 的 properties 必须与 zod 定义一致`);
	}
	// 关键枚举与可选项
	const evidenceSchema = JSON.parse(readFileSync(join(SCHEMA_DIR, "evidence-v1.json"), "utf8"));
	assertDeepEq(evidenceSchema.properties.verdict.enum, VERDICTS, "verdict 枚举必须与 VERDICTS 一致");
	assertDeepEq(evidenceSchema.properties.host.properties.form.enum, HOST_FORMS, "host.form 枚举必须与 host-profile 的 HOST_FORMS 同口径");
	assertDeepEq(evidenceSchema.properties.checks.items.required, ["id", "ok", "detail"], "checks 项必填只有 id/ok/detail");
	assertEq(evidenceSchema.properties.checks.items.properties.skipped.const, true, "skipped 只允许 true（未实现不许假装跑过）");
	const matrixSchema = JSON.parse(readFileSync(join(SCHEMA_DIR, "matrix-v1.json"), "utf8"));
	assertEq(matrixSchema.properties.skippedExpired.minimum, 0, "skippedExpired 最小值 0");
	assertEq(EVIDENCE_SCHEMA_ID, EVIDENCE_SCHEMA, "EVIDENCE_SCHEMA_ID 必须等于数据字面量");
	assertEq(DEFAULT_TTL_DAYS, 30, "默认有效期必须 30 天");
});

// ---------------------------------------------------------------- 2. 生成器 --check 与幂等

group("gen-schema：--check 通过、连续生成逐字节一致（键排序稳定）", () => {
	const result = checkSchemas({ dir: SCHEMA_DIR });
	assertEq(result.results.length, 3, "必须检查三份文件");
	assertEq(result.ok, true, `--check 应全部一致：${result.results.filter((item) => !item.ok).map((item) => `${item.file}（${item.detail}）`).join("；")}`);

	const first = generateAll();
	const second = generateAll();
	assertDeepEq(second.map((item) => item.text), first.map((item) => item.text), "两次生成必须逐字节一致");
	assertDeepEq(Object.keys(first[0]).sort(), ["file", "text"], "生成项结构固定");
	for (const item of first) assert(item.text.includes('"$id": "'), `${item.file} 必须带 $id`);

	// 键排序是递归的、数组顺序不动
	const sorted = stableSortKeys({ b: 1, a: { d: 1, c: [3, { z: 1, y: 2 }] } });
	assertDeepEq(Object.keys(sorted), ["a", "b"], "顶层键排序");
	assertDeepEq(Object.keys(sorted.a), ["c", "d"], "嵌套键排序");
	assertDeepEq(sorted.a.c[1], { y: 2, z: 1 }, "数组元素里的对象也排序");
	assertDeepEq(sorted.a.c, [3, { y: 2, z: 1 }], "数组顺序保持原样");
});

// ---------------------------------------------------------------- 3. 生成器 --check 差异与退出码

group("gen-schema：tmp 副本改一个字符 → --check 退出码 1 并打印差异摘要；缺失/用法错误也明确", () => {
	const root = tmpRoot("schema-check");
	const dir = join(root, "schema");
	mkdirSync(dir, { recursive: true });
	for (const { file, text } of generateAll()) writeFileSync(join(dir, file), text, "utf8");
	assertEq(checkSchemas({ dir }).ok, true, "干净副本应通过（证明上面改的只是 tmp 副本，没碰真文件）");

	const target = join(dir, "evidence-v1.json");
	const original = readFileSync(target, "utf8");
	writeFileSync(target, original.replace("drydock-evidence/1", "drydock-evidence/9"), "utf8");
	const broken = checkSchemas({ dir });
	assertEq(broken.ok, false, "改一个字符后必须判不一致");
	const brokenItem = broken.results.find((item) => item.file === "evidence-v1.json");
	assertEq(brokenItem.reason, "mismatch", "差异原因");
	assertIncludes(brokenItem.detail, "首次差异在第", "差异摘要必须给出行号");
	assertIncludes(brokenItem.detail, "磁盘：", "差异摘要必须给出两侧内容");

	const outChunks = [];
	const errChunks = [];
	const code = genMain(["--check", "--dir", dir], {
		out: { write: (chunk) => outChunks.push(String(chunk)) },
		err: { write: (chunk) => errChunks.push(String(chunk)) }
	});
	assertEq(code, 1, "有差异时 --check 退出码必须是 1");
	const errText = errChunks.join("");
	assertIncludes(errText, "evidence-v1.json", "差异时 stderr 必须点名文件");
	assertCn(errText, "差异摘要");

	rmSync(target, { force: true });
	assertEq(checkSchemas({ dir }).results.find((item) => item.file === "evidence-v1.json").reason, "missing", "缺失时 reason=missing");

	writeFileSync(target, original, "utf8");
	const okOut = [];
	assertEq(
		genMain(["--check", "--dir", dir], { out: { write: (chunk) => okOut.push(String(chunk)) }, err: { write: () => {} } }),
		0,
		"一致时 --check 退出码必须是 0"
	);
	assertIncludes(okOut.join(""), "校验通过", "一致时给出中文结论");

	assertEq(genMain([], { out: { write: () => {} }, err: { write: () => {} } }), 2, "不给 --write/--check 应退出 2");
	assertEq(genMain(["--write", "--check"], { out: { write: () => {} }, err: { write: () => {} } }), 2, "--write 与 --check 互斥应退出 2");
	assertEq(genMain(["--bogus"], { out: { write: () => {} }, err: { write: () => {} } }), 2, "未知参数应退出 2");
	assertEq(genMain(["--help"], { out: { write: () => {} }, err: { write: () => {} } }), 0, "--help 退出码 0");
});

// ---------------------------------------------------------------- 4. canonicalJson / hash

group("canonicalJson / evidenceHash：键序无关、数组顺序保留、undefined 丢弃、改字段 hash 变", () => {
	assertEq(canonicalJson({ b: 1, a: 2 }), canonicalJson({ a: 2, b: 1 }), "键序不同的两份对象必须序列化一致");
	assertEq(canonicalJson({ a: [2, 1] }), '{"a":[2,1]}', "数组顺序必须保留");
	assertEq(canonicalJson({ a: void 0, b: null }), '{"b":null}', "undefined 属性必须丢弃");
	assertEq(canonicalJson({ n: NaN, i: Infinity }), '{"i":null,"n":null}', "NaN/Infinity 规范为 null（JSON 不支持）");
	assertEq(canonicalJson(null), "null", "null");
	assertEq(canonicalJson("中文"), '"中文"', "字符串");

	const evidence = makeEvidence();
	assertEq(evidenceHash(evidence), evidence.evidenceHash, "evidenceHash 必须等于 composeEvidence 写入的值");
	assertEq(evidenceHash({ ...evidence }), evidence.evidenceHash, "浅拷贝后哈希不变");
	assertEq(evidenceHash(Object.fromEntries(Object.entries(evidence).reverse())), evidence.evidenceHash, "键序打乱后哈希不变");

	const changed = { ...evidence, verdict: "warn" };
	assert(evidenceHash(changed) !== evidence.evidenceHash, "改 verdict 后哈希必须变");
	assert(evidenceHash({ ...evidence, evidenceHash: "f".repeat(64) }) === evidence.evidenceHash, "evidenceHash 自身不参与哈希");
	assertThrows(() => evidenceHash(null), "非对象取哈希", "证据对象");
});

// ---------------------------------------------------------------- 5. validateEvidence

group("validateEvidence：完整对象 ok；缺字段/错类型/非法 verdict/多余字段/空 checks → 中文 issue", () => {
	const evidence = makeEvidence();
	const ok = validateEvidence(evidence);
	assertEq(ok.ok, true, "完整证据必须通过");
	assert(ok.value !== null, "通过时给出解析值");
	assertEq(ok.issues.length, 0, "通过时没有 issue");

	const noVerdict = { ...evidence };
	delete noVerdict.verdict;
	const missing = validateEvidence(noVerdict);
	assertEq(missing.ok, false, "缺 verdict 必须失败");
	assertEq(missing.value, null, "失败时没有解析值");
	assert(missing.issues.some((issue) => issue.path === "verdict"), "issue 必须点名字段 verdict");
	assert(missing.issues.every((issue) => CJK.test(issue.message)), "所有 issue 必须是中文");
	assertIncludes(missing.issues.find((issue) => issue.path === "verdict").message, "缺失", "缺失要说「缺失」");

	const wrongType = validateEvidence({ ...evidence, checks: "不是数组" });
	assertEq(wrongType.ok, false, "checks 类型错误必须失败");
	assertIncludes(wrongType.issues[0].message, "类型不对", "类型错误要说「类型不对」");

	const badVerdict = validateEvidence({ ...evidence, verdict: "great" });
	assertEq(badVerdict.ok, false, "非法 verdict 必须失败");
	assertIncludes(badVerdict.issues[0].message, "只能是", "枚举错误要列出允许值");

	const emptyChecks = validateEvidence({ ...evidence, checks: [] });
	assertEq(emptyChecks.ok, false, "checks 不能为空");
	assertIncludes(emptyChecks.issues[0].message, "太小", "空数组要说「太小/至少一项」");

	// 1.1.4 安全加固（CVE-2023-54404 同类）：证据文件数组必须有上界，
	// 否则一个超大 checks 数组就能在 zod 校验期把内存吃光。
	const tooManyChecks = validateEvidence({ ...evidence, checks: Array.from({ length: 101 }, () => CHECKS_PASS[0]) });
	assertEq(tooManyChecks.ok, false, "checks 超过 100 项必须被拒绝（数组上界）");

	const extra = validateEvidence({ ...evidence, 家目录: "x" });
	assertEq(extra.ok, false, "多余字段必须失败（证据里不许混进未定义信息）");
	assertIncludes(extra.issues[0].message, "未定义字段", "多余字段要说「未定义字段」");

	const root = validateEvidence(42);
	assertEq(root.ok, false, "非对象必须失败");
	assertEq(root.issues[0].path, "", "根对象 issue 的 path 为空");
	assertIncludes(root.issues[0].message, "根对象", "根对象 issue 要有可读前缀");

	// skipped 只允许 true：未实现要显式标出来，但也不能写 false 蒙混
	const skippedCheck = { id: "deps-resolvable", ok: false, skipped: true, detail: "T5 未实现" };
	const withSkipped = makeEvidence({ checks: [...CHECKS_PASS, skippedCheck] });
	assertEq(validateEvidence(withSkipped).ok, true, "skipped: true 必须合法");
	const skippedFalse = { ...withSkipped, checks: [...CHECKS_PASS, { ...skippedCheck, skipped: false }] };
	const skippedResult = validateEvidence(skippedFalse);
	assertEq(skippedResult.ok, false, "skipped: false 不合法（缺省即已执行）");
	assert(skippedResult.issues.some((issue) => CJK.test(issue.message)), "skipped 错误也必须是中文");
});

// ---------------------------------------------------------------- 6. composeEvidence

group("composeEvidence：补 schema/时间/30 天失效/hash；显式时间与 ttlDays 生效；非法输入明确报错", () => {
	const evidence = makeEvidence();
	assertEq(evidence.schema, "drydock-evidence/1", "schema 由 compose 补齐");
	assertEq(evidence.testedAt, BASE.toISOString(), "testedAt 默认取 now");
	assertEq(evidence.expiresAt, new Date(BASE.getTime() + 30 * DAY).toISOString(), "expiresAt = testedAt + 30 天");
	assertEq(evidence.evidenceHash.length, 64, "evidenceHash 是 64 位 hex");
	assert(/^[a-f0-9]{64}$/.test(evidence.evidenceHash), "evidenceHash 只允许小写 hex");
	assertEq(validateEvidence(evidence).ok, true, "组装结果必须自洽");

	const custom = makeEvidence({ ttlDays: 7 });
	assertEq(custom.expiresAt, new Date(BASE.getTime() + 7 * DAY).toISOString(), "ttlDays 可配");

	const explicit = makeEvidence({ expiresAt: "2027-01-01T00:00:00.000Z" });
	assertEq(explicit.expiresAt, "2027-01-01T00:00:00.000Z", "显式 expiresAt 优先");

	assertThrows(() => makeEvidence({ testedAt: "2026年11月30日" }), "非法 testedAt", "testedAt");
	assertThrows(() => makeEvidence({ ttlDays: 0 }), "非法 ttlDays", "ttlDays");
	assertThrows(() => makeEvidence({ ttlDays: "30" }), "字符串 ttlDays", "ttlDays");
	const noTool = { ...evidence };
	delete noTool.tool;
	assertThrows(() => composeEvidence({ ...noTool }), "缺 tool", "tool");
	assertThrows(() => composeEvidence(null), "非对象入参", "对象");
});

// ---------------------------------------------------------------- 7. 过期判定

group("isExpired：29 天有效 / 恰好 30 天过期 / 31 天过期（毫秒级，不向下取整）", () => {
	const evidence = makeEvidence();
	const at = (days) => new Date(BASE.getTime() + days * DAY);

	assertEq(isExpired(evidence, { now: at(29) }), false, "29 天必须有效");
	assertEq(isExpired(evidence, { now: new Date(at(30).getTime() - 1) }), false, "30 天差 1 毫秒仍有效");
	assertEq(isExpired(evidence, { now: at(30) }), true, "恰好 30 天（now >= expiresAt）即过期");
	assertEq(isExpired(evidence, { now: at(31) }), true, "31 天必须过期");

	// 显式 expiresAt 优先于 testedAt + ttlDays
	assertEq(isExpired({ ...evidence, expiresAt: new Date(BASE.getTime() + 10 * DAY).toISOString() }, { now: at(11), ttlDays: 60 }), true, "显式 expiresAt 优先");
	assertEq(isExpired({ ...evidence, expiresAt: new Date(BASE.getTime() + 100 * DAY).toISOString() }, { now: at(40) }), false, "显式 expiresAt 未到不算过期");

	// 只有 testedAt 时按 ttlDays 现场推算
	const noExpiry = { ...evidence };
	delete noExpiry.expiresAt;
	assertEq(isExpired(noExpiry, { now: at(40), ttlDays: 60 }), false, "缺 expiresAt 时按 ttlDays 推算");
	assertEq(isExpired(noExpiry, { now: at(40) }), true, "缺 expiresAt 时默认 30 天");

	// 时间不可解析 → 按过期处理（宁可不背书）
	assertEq(isExpired({ ...evidence, expiresAt: "不是时间" }, { now: BASE }), true, "expiresAt 不可解析按过期");
	assertEq(isExpired({ testedAt: "也不是" }, { now: BASE }), true, "testedAt 不可解析按过期");
	assertEq(isExpired(null), true, "null 证据按过期");
});

// ---------------------------------------------------------------- 8. aggregateMatrix

group("aggregateMatrix：跳过过期、skippedExpired 计数、多插件多宿主排序稳定、坏证据明确报错", () => {
	const now = new Date("2026-12-05T00:00:00.000Z");
	const tool = { name: "dsh-drydock", version: "1.1.0" };
	const freshB = makeEvidence({ now: new Date("2026-12-01T00:00:00.000Z"), plugin: { ...PLUGIN_MAIN, name: "b-plugin", version: "0.1.0" } });
	const freshA = makeEvidence({
		now: new Date("2026-12-02T00:00:00.000Z"),
		host: { form: "web", version: "0.2.2-rc.4", kernel: "0.2.2-rc.4", shell: null },
		plugin: { ...PLUGIN_MAIN, name: "a-plugin", version: "1.0.0" }
	});
	const expired = makeEvidence({ now: new Date("2026-10-01T00:00:00.000Z") });

	const matrix = aggregateMatrix({ evidenceList: [freshB, expired, freshA], now, tool });
	assertEq(matrix.schema, "drydock-matrix/1", "schema");
	assertEq(matrix.generatedAt, now.toISOString(), "generatedAt 取注入的 now");
	assertEq(matrix.skippedExpired, 1, "过期证据必须计入 skippedExpired");
	assertEq(matrix.entries.length, 2, "过期证据不进 entries");
	assertDeepEq(matrix.entries.map((entry) => entry.plugin.name), ["a-plugin", "b-plugin"], "排序：插件名升序");
	assertDeepEq(matrix.entries.map((entry) => entry.host.version), ["0.2.2-rc.4", "0.2.2-rc.5"], "同插件多宿主按宿主版本升序");
	assert(matrix.entries.every((entry) => entry.evidencePath.startsWith("evidence/")), "evidencePath 默认是仓库内相对路径");
	assert(matrix.entries.every((entry) => !/[A-Za-z]:[\\/]/.test(entry.evidencePath)), "evidencePath 不许出现盘符绝对路径");
	assertEq(MatrixV1.safeParse(matrix).success, true, "矩阵必须符合 matrix-v1");

	const reordered = aggregateMatrix({ evidenceList: [freshA, freshB, expired], now, tool });
	assertDeepEq(reordered, matrix, "同输入不同顺序，结果必须完全一致（排序稳定）");

	const withPath = aggregateMatrix({ evidenceList: [{ evidence: freshA, path: "evidence/custom.json" }], now, tool });
	assertEq(withPath.entries[0].evidencePath, "evidence/custom.json", "显式 path 优先");
	const empty = aggregateMatrix({ evidenceList: [], now, tool });
	assertEq(empty.entries.length, 0, "空列表");
	assertEq(empty.skippedExpired, 0, "空列表没有跳过项");

	assertThrows(() => aggregateMatrix({ evidenceList: [{ plugin: {} }], now }), "坏证据（缺字段）", "字段不完整");
	assertThrows(() => aggregateMatrix({ evidenceList: [null], now }), "坏证据（null）", "不是对象");
	assertThrows(() => aggregateMatrix({ evidenceList: [], now: "不是时间" }), "坏 now", "now");
	assertThrows(() => aggregateMatrix({ evidenceList: "x", now }), "坏 evidenceList", "数组");
});

// ---------------------------------------------------------------- 9. writeMatrix / matrixUpToDate

group("writeMatrix / matrixUpToDate：原子写、缺失/一致/不一致/坏路径都有明确结论", () => {
	const root = tmpRoot("matrix");
	const file = join(root, "matrix.json");
	const matrix = aggregateMatrix({ evidenceList: [makeEvidence()], now: BASE, tool: { name: "dsh-drydock", version: "1.1.0" } });

	const missing = matrixUpToDate({ file, matrix });
	assertEq(missing.ok, true, "文件不存在不是错误（只是陈旧）");
	assertEq(missing.upToDate, false, "文件不存在时视为陈旧");
	assertEq(missing.code, "matrix-missing", "缺失的机器码");
	assertCn(missing.message, "缺失说明");

	const wrote = writeMatrix({ file, matrix });
	assertEq(wrote.ok, true, `写矩阵应成功：${wrote.message}`);
	assert(wrote.bytes > 0, "写入了字节");
	assertEq(readFileSync(file, "utf8"), serializeMatrix(matrix), "落盘内容必须与序列化口径一致（末尾换行）");
	assertEq(matrixUpToDate({ file, matrix }).upToDate, true, "写完后判定为最新");

	writeFileSync(file, readFileSync(file, "utf8").replace("drydock-matrix/1", "drydock-matrix/2"), "utf8");
	const stale = matrixUpToDate({ file, matrix });
	assertEq(stale.ok, true, "内容不一致不是读失败");
	assertEq(stale.upToDate, false, "改过一个字符就必须判不一致");
	assertEq(stale.code, "matrix-stale", "陈旧的机器码");
	assertCn(stale.message, "陈旧说明");

	const badPath = writeMatrix({ file: root, matrix });
	assertEq(badPath.ok, false, "把目录当文件写必须失败（不抛）");
	assertCn(badPath.message, "写入失败说明");
	assertEq(writeMatrix({ file: "", matrix }).code, "matrix-file-missing", "缺 file 的机器码");
	assertEq(writeMatrix({ file, matrix: null }).code, "matrix-invalid", "坏的 matrix 机器码");
	assertEq(matrixUpToDate({ file: "", matrix }).ok, false, "matrixUpToDate 缺 file 必须失败");
});

// ---------------------------------------------------------------- 10. badge

group("buildBadge / renderBadgeMarkdown：字段齐全、中文一句 + verdict + 过期日期", () => {
	const evidence = makeEvidence();
	const badge = buildBadge(evidence);
	assertEq(badge.schema, "drydock-badge/1", "schema");
	assertDeepEq(badge.plugin, { name: "dsh-drydock", version: "1.1.0-rc.2" }, "plugin 最小字段");
	assertEq(badge.hostRange, "web/0.2.2-rc.5", "hostRange 是实测宿主标识");
	assertEq(badge.verdict, "pass", "verdict");
	assertEq(badge.testedAt, evidence.testedAt, "testedAt 来自证据");
	assertEq(badge.expiresAt, evidence.expiresAt, "expiresAt 来自证据");
	assertIncludes(badge.evidenceUrl, "evidence/", "evidenceUrl 默认是仓库内相对路径");
	assertEq(BadgeV1.safeParse(badge).success, true, "徽章必须符合 badge-v1");

	const markdown = renderBadgeMarkdown(badge);
	assertEq(markdown.includes("\n"), false, "渲染结果是一句话（不换行）");
	assertCn(markdown, "徽章 Markdown");
	assertIncludes(markdown, "dsh-drydock@1.1.0-rc.2", "必须含插件名+版本");
	assertIncludes(markdown, "pass", "必须含 verdict 机器值");
	assertIncludes(markdown, "通过", "必须含 verdict 中文");
	assertIncludes(markdown, "2026-12-30", "必须含过期日期");
	assertIncludes(markdown, "到期", "必须说明会到期");
	assertIncludes(markdown, "不构成永久兼容背书", "必须带不永久背书口径");

	const linked = renderBadgeMarkdown(buildBadge(evidence, { evidenceUrl: "https://example.invalid/e.json" }));
	assertIncludes(linked, "](https://example.invalid/e.json)", "http(s) 证据地址渲染成 Markdown 链接");

	const unknownHost = buildBadge(makeEvidence({ host: { form: "unknown", version: null, kernel: null, shell: null } }));
	assertEq(unknownHost.hostRange, "unknown/unknown", "宿主版本取不到时写 unknown，不编版本号");
	assertEq(defaultEvidencePath(evidence), "evidence/dsh-drydock@1.1.0-rc.2.web.json", "默认证据路径");

	assertThrows(() => buildBadge({ plugin: {}, verdict: "pass" }), "缺插件标识", "plugin.name");
	assertThrows(() => buildBadge(makeEvidence({ verdict: "great" })), "证据里非法 verdict", "verdict");
	assertThrows(() => buildBadge({ ...evidence, testedAt: "不是时间" }), "坏 testedAt", "testedAt");
	assertThrows(() => renderBadgeMarkdown({ schema: "drydock-badge/1" }), "坏徽章对象", "徽章");
	assertThrows(() => buildBadge(null), "非对象证据", "证据对象");
});

// ---------------------------------------------------------------- 11. summarizeEvidence

group("summarizeEvidence：一行中文摘要含插件/宿主/结论/有效期与过期状态", () => {
	const evidence = makeEvidence();
	const summary = summarizeEvidence(evidence);
	assertEq(summary.includes("\n"), false, "摘要是一行");
	assertCn(summary, "证据摘要");
	assertIncludes(summary, "dsh-drydock@1.1.0-rc.2", "插件名+版本");
	assertIncludes(summary, "web/0.2.2-rc.5", "宿主形态+版本");
	assertIncludes(summary, "通过（pass）", "结论中英并列");
	assertIncludes(summary, "5 项", "检查项数");
	assertIncludes(summary, "2026-12-30", "有效期");
	assertIncludes(summary, "有效", "未过期状态（用远未来时间保证不随真实时间翻车）");

	const expired = makeEvidence({ expiresAt: "2000-01-01T00:00:00.000Z" });
	assertIncludes(summarizeEvidence(expired), "已过期", "过期证据必须标出");
	const warnWithSkip = makeEvidence({
		verdict: "warn",
		checks: [...CHECKS_PASS.slice(0, 3), { id: "deps-resolvable", ok: false, skipped: true, detail: "T5 未实现" }]
	});
	const skippedSummary = summarizeEvidence(warnWithSkip);
	assertIncludes(skippedSummary, "有待确认（warn）", "warn 的中文说法");
	assertIncludes(skippedSummary, "未实现 1 项", "未实现项要计数");
	assertCn(summarizeEvidence(null), "非对象摘要");
});

// ---------------------------------------------------------------- 12. 泄露扫描

group("泄露扫描：schema 与样例证据/矩阵/徽章不含用户名、家目录、凭据模式", () => {
	const patterns = [
		{ re: /C:\\Users\\/i, label: "C:\\Users\\" },
		{ re: /\/Users\//i, label: "/Users/" },
		{ re: /\/home\//i, label: "/home/" },
		{ re: /\btoken\b/i, label: "token" },
		{ re: /\bBearer\b/, label: "Bearer" },
		{ re: /\bpassword\b/i, label: "password" },
		{ re: /\bapi[_-]?key\b/i, label: "api key" }
	];
	const samples = [];
	for (const item of JSON_SCHEMA_FILES) {
		samples.push({ name: item.file, text: readFileSync(join(SCHEMA_DIR, item.file), "utf8") });
	}
	samples.push({ name: "schema/README.md", text: readFileSync(join(SCHEMA_DIR, "README.md"), "utf8") });

	const evidence = makeEvidence();
	const matrix = aggregateMatrix({ evidenceList: [evidence], now: BASE, tool: { name: "dsh-drydock", version: "1.1.0" } });
	const badge = buildBadge(evidence);
	const sampleDir = tmpRoot("leak");
	const sampleFiles = {
		"evidence.json": `${JSON.stringify(evidence, null, 2)}\n`,
		"matrix.json": serializeMatrix(matrix),
		"badge.md": renderBadgeMarkdown(badge),
		"badge.json": `${JSON.stringify(badge, null, 2)}\n`
	};
	for (const [file, text] of Object.entries(sampleFiles)) {
		writeFileSync(join(sampleDir, file), text, "utf8");
		samples.push({ name: file, text });
	}
	assert(samples.length >= 7, `扫描样本至少 7 份（实测 ${samples.length}）`);
	for (const sample of samples) {
		for (const pattern of patterns) {
			assert(!pattern.re.test(sample.text), `${sample.name} 命中泄露模式「${pattern.label}」`);
		}
	}
});

// ---------------------------------------------------------------- 13. 幂等

group("幂等：同输入两次 checks 一致（除 testedAt/hash 外）；同一时间两次结果完全相同", () => {
	const tool = { name: "dsh-drydock", version: "1.1.0" };
	const first = makeEvidence({ now: BASE, tool });
	const later = makeEvidence({ now: new Date(BASE.getTime() + 60 * 60 * 1000), tool });
	assertDeepEq(later.checks, first.checks, "同输入两次的 checks 必须逐项一致");
	assertDeepEq({ ...later, testedAt: null, expiresAt: null, evidenceHash: null }, { ...first, testedAt: null, expiresAt: null, evidenceHash: null }, "除 testedAt/expiresAt/hash 外业务字段一致");
	assert(first.testedAt !== later.testedAt, "testedAt 应随 now 变化");
	assert(first.evidenceHash !== later.evidenceHash, "hash 应随 testedAt 变化");

	const same = makeEvidence({ now: BASE, tool });
	assertDeepEq(same, first, "同一时间两次 compose 结果完全相同");
	assertEq(evidenceHash(same), first.evidenceHash, "同输入哈希稳定");

	const matrix1 = aggregateMatrix({ evidenceList: [first, later], now: BASE, tool });
	const matrix2 = aggregateMatrix({ evidenceList: [later, first], now: BASE, tool });
	assertDeepEq(matrix2, matrix1, "同证据集合两次汇总结果完全相同（generatedAt 由注入 now 固定）");
});

// ---------------------------------------------------------------- 汇总

try {
	for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true });
} catch {
	/* 临时目录清理失败不影响结论 */
}

if (failed > 0) {
	console.error(`\nRESULT: FAIL — T4 证据 schema 与库：${failed} 组失败 / ${passed + failed} 组`);
	process.exit(1);
}
console.log(`\nRESULT: PASS — T4 证据 schema 与库（${passed} 组断言全部通过）`);
process.exit(0);
