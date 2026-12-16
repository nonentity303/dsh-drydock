// test-evidence-cli.mjs — T4 阶段二（verify / matrix / badge 三个 CLI + 检查实现）自测。
// 用法: node test-evidence-cli.mjs        （退出码 0 = 全绿；1 = 有失败）
//
// 覆盖方案 §7.4 的 8/9/10 + 幂等 + 退出码，全部**进程内**调用（本机 spawn 受限，测试不 spawn）：
//   8. drydock-verify：合法本地 tgz → exit 0、证据落盘、hash 可复算；坏 tgz → exit 1 且证据 fail；
//   9. drydock-matrix --write 生成矩阵、--check 在过期/陈旧时 exit 1；
//  10. drydock-badge 输出 JSON 可解析、Markdown 含关键字段；
//  幂等：同 spec 连跑两次 checks 一致（除 testedAt/hash 外）；同 now 两次证据逐字节一致；
//  泄露扫描：样例证据/矩阵/徽章不含用户名、家目录、绝对路径、凭据模式。
//
// 另外覆盖 lib/verify-checks.mjs 的 tar 解析与各检查项（合法/缺 patch/坏名字/坏 gzip/缺 manifest）。
// 红线：离线、不 spawn、临时目录用 os.tmpdir() 并清理、样例里不出现本机用户目录。
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { composeEvidence, evidenceHash, validateEvidence } from "../lib/evidence.mjs";
import { BadgeV1, MatrixV1 } from "../lib/evidence-schema.mjs";
import {
	checkHostRequirements,
	checkLoadableDeclaration,
	checkPackageName,
	checkSpecParse,
	inspectTarball,
	listTarballPaths,
	readTgzManifest
} from "../lib/verify-checks.mjs";
import { main as verifyMain } from "../bin/drydock-verify.mjs";
import { main as matrixMain } from "../bin/drydock-matrix.mjs";
import { main as badgeMain } from "../bin/drydock-badge.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const NOW = new Date("2026-11-30T12:00:00.000Z");
const HOST_FACTS = { form: "web", version: "0.2.2-rc.5" };
const HOST = { form: "web", version: "0.2.2-rc.5", kernel: "0.2.2-rc.5", shell: null };
/** 门禁（lib/compat.mjs）要的宿主形状：`kernel.version` 是嵌套对象，注意与证据 host 形状不同。 */
const GATE_HOST = { form: "web", kernel: { version: "0.2.2-rc.5" }, shell: null };
const TOOL = { name: "dsh-drydock", version: "1.1.0" };
const CJK = /[\u4e00-\u9fff]/;
const DEV_RAW = "https://raw.githubusercontent.com/nonentity303/dsh-drydock/master/evidence";
const TABLE_WEB = {
	schema: "drydock-reviewed-hosts/1",
	defaultTtlDays: 30,
	hosts: [
		{
			id: "test-web-0.2.2-rc.5",
			form: "web",
			kernelRange: ">=0.2.2-rc.5 <0.3.0-0",
			shellRange: null,
			reviewedAt: "2026-11-30T00:00:00Z",
			expiresAt: "2026-12-30T00:00:00Z",
			notes: "测试用合成表（不读真实 reviewed-hosts，避免测试随表更新翻车）"
		}
	]
};
const tmpRoots = [];

function tmpRoot(tag) {
	const dir = mkdtempSync(join(tmpdir(), `drydock-evidence-cli-${tag}-`));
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

/** 异步组（A4 --install 走 async 入口；断言/计数与 group 同口径）。 */
async function groupAsync(name, fn) {
	try {
		await fn();
		passed++;
		console.log(`RESULT: PASS - ${name}`);
	} catch (error) {
		failed++;
		console.error(`RESULT: FAIL - ${name}\n   ${error && error.stack ? error.stack.split("\n").slice(0, 5).join("\n   ") : error}`);
	}
}

function capture() {
	const chunks = [];
	return { write: (text) => chunks.push(String(text)), text: () => chunks.join("") };
}

// ---------------------------------------------------------------- tar 构造工具（不引第三方依赖）

function writeOctal(header, offset, length, value) {
	const text = Math.max(0, value).toString(8).padStart(length - 1, "0").slice(-(length - 1));
	header.write(text, offset, text.length, "ascii");
	header.write("\0", offset + text.length, 1, "ascii");
}

function tarHeader(name, size, type = "0") {
	const header = Buffer.alloc(512, 0);
	header.write(name, 0, 100, "utf8");
	writeOctal(header, 100, 8, 0o644);
	writeOctal(header, 108, 8, 0);
	writeOctal(header, 116, 8, 0);
	writeOctal(header, 124, 12, size);
	writeOctal(header, 136, 12, 0);
	header.write("        ", 148, 8, "ascii");
	header.write(type, 156, 1, "ascii");
	header.write("ustar\0", 257, 6, "ascii");
	header.write("00", 263, 2, "ascii");
	let sum = 0;
	for (const byte of header) sum += byte;
	header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
	return header;
}

/** 用 tar + gzip 拼一个 npm pack 形态的 tarball（包根目录 package/）。 */
function tgzBuffer(entries) {
	const blocks = [];
	for (const [name, content] of entries) {
		const data = Buffer.isBuffer(content) ? content : Buffer.from(String(content), "utf8");
		blocks.push(tarHeader(name, data.length));
		blocks.push(data);
		const pad = (512 - (data.length % 512)) % 512;
		if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
	}
	blocks.push(Buffer.alloc(1024, 0));
	return gzipSync(Buffer.concat(blocks), { level: 9 });
}

function writeTgz(file, entries) {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, tgzBuffer(entries));
	return file;
}

/** 造一个插件的包内文件清单。 */
function pluginEntries(name, version, { bundle = true, includePatch = true, patch = "./cordis.patch.yml", client = null, engines = { dsh: ">=0.1.7-rc.2 <0.3.0-0" } } = {}) {
	const manifest = { name, version };
	if (engines !== null) manifest.engines = engines;
	const dsh = {};
	if (bundle) dsh.bundle = { patch };
	if (client !== null) dsh.client = client;
	if (Object.keys(dsh).length > 0) manifest.dsh = dsh;
	const entries = [["package/package.json", `${JSON.stringify(manifest, null, 2)}\n`]];
	if (bundle && includePatch) entries.push(["package/cordis.patch.yml", "- id: drydock-fixture\n  name: drydock-fixture\n"]);
	if (bundle && includePatch !== true) entries.push(["package/README.md", "fixture\n"]);
	return entries;
}

// ---------------------------------------------------------------- A4 --install 注入件（registry 下载/探针，不联网）

/** registry 单版本 manifest（摘要是假的：下载器被注入，不执行真实校验）。 */
function installManifest(name, version, tarball) {
	return {
		name,
		version,
		dist: {
			tarball: tarball ?? `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`,
			integrity: "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
			shasum: "a".repeat(40)
		}
	};
}

/** 假 registry JSON：单版本端点 + packument 端点。 */
function installRegistryJson(manifest) {
	return async (url) => {
		const single = `https://registry.npmjs.org/${manifest.name}/${manifest.version}`;
		const packument = `https://registry.npmjs.org/${manifest.name}`;
		if (url === single) return manifest;
		if (url === packument) return { name: manifest.name, "dist-tags": { latest: manifest.version }, versions: { [manifest.version]: manifest } };
		throw new Error(`registry 注入器收到未预期 URL：${url}`);
	};
}

/** 假下载器：把预置 tgz 原样返回（sha512 在 probe 侧真算）。 */
function installDownload(file, content) {
	return async () => {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, content);
		return { status: "downloaded", file, code: "ok", message: "注入下载" };
	};
}

/** 假探针依赖：init/add/起引擎全成功、bind 0 端口、时钟递增。 */
function installProbeDeps(port = 34133) {
	let tick = NOW.getTime();
	return {
		run: async () => ({ ok: true, code: 0 }),
		boot: async () => ({ ok: true, status: 200, stopped: true, timedOut: false }),
		allocatePort: async () => ({ port, release: async () => true }),
		isPortFree: async () => true,
		clock: () => (tick += 5)
	};
}

/** 进程内跑一次 registry --install，返回 { code, payload, err }。 */
async function runRegistryInstall(root, name = "drydock-install-fixture", version = "0.0.1") {
	const outDir = join(root, "evidence");
	const tgz = writeTgz(join(root, `${name}-${version}.tgz`), pluginEntries(name, version));
	const out = capture();
	const err = capture();
	const code = await verifyMain([`${name}@${version}`, "--install", "--json", "--out", outDir, "--base-home", join(root, "probe-home")], {
		out,
		err,
		now: NOW,
		hostFacts: HOST_FACTS,
		table: TABLE_WEB,
		tool: TOOL,
		fetchJson: installRegistryJson(installManifest(name, version, tgz)),
		download: installDownload(tgz, readFileSync(tgz)),
		probeDeps: installProbeDeps()
	});
	return { code, out, err, outDir, name, version };
}

/** 给矩阵/徽章测试直接落一份合法证据。 */
function writeEvidenceFile(dir, over = {}) {
	const { name = "dsh-drydock", version = "1.1.0", testedAt = NOW, verdict = "pass", checks = CHECKS, host = HOST } = over;
	const evidence = composeEvidence({
		tool: TOOL,
		host,
		profile: { name: "isolated-verify" },
		plugin: { name, version, spec: `${name}-${version}.tgz`, tarballSha512: "a".repeat(128) },
		checks,
		verdict,
		now: new Date(testedAt)
	});
	const file = join(dir, `${name}@${version}.json`);
	mkdirSync(dir, { recursive: true });
	writeFileSync(file, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
	return { file, evidence };
}

const CHECKS = [
	{ id: "spec-parse", ok: true, detail: "已解析本地 tarball：fixture-0.0.1.tgz → 2 个文件，package/package.json 可解析。" },
	{ id: "package-name", ok: true, detail: "包名 dsh-drydock@1.1.0 合法。命中的中文说明。" },
	{ id: "loadable-declaration", ok: true, detail: "声明可解析：dsh.bundle.patch=\"./cordis.patch.yml\"（包内存在）。" },
	{ id: "host-requirements", ok: true, detail: "宿主门禁通过（规则 test-web-0.2.2-rc.5，宿主 web/0.2.2-rc.5）。" },
	{ id: "reproducible", ok: true, detail: "可复现记录：spec=fixture-0.0.1.tgz；tarball sha512=aaaaaaaaaaaaaaaa…；宿主 web/0.2.2-rc.5。" }
];

// ---------------------------------------------------------------- 1. verify-checks 单元

group("verify-checks：tar 解析、manifest、路径清单（npm pack 形态）", () => {
	const root = tmpRoot("checks");
	const good = writeTgz(join(root, "drydock-fixture-0.0.1.tgz"), pluginEntries("drydock-fixture", "0.0.1"));
	const manifest = readTgzManifest(good);
	assertEq(manifest.ok, true, "合法 tgz 的 manifest 必须可读");
	assertEq(manifest.manifest.name, "drydock-fixture", "包名");
	assertEq(manifest.manifest.version, "0.0.1", "版本");
	const paths = listTarballPaths(good);
	assertEq(paths.ok, true, "路径清单");
	assertDeepEq(paths.paths, ["package/cordis.patch.yml", "package/package.json"], "包内路径排序稳定且不含目录项");
	const ctx = inspectTarball(good);
	assertEq(ctx.ok, true, "检查上下文 ok");
	assertEq(ctx.specName, "drydock-fixture-0.0.1.tgz", "specName 只保留文件名");

	const noManifest = writeTgz(join(root, "drydock-nomanifest-0.0.1.tgz"), [["package/index.js", "x"]]);
	const missing = readTgzManifest(noManifest);
	assertEq(missing.ok, false, "缺 package/package.json 必须失败");
	assertEq(missing.code, "manifest-missing", "缺 manifest 的机器码");
	assertCn(missing.message, "缺 manifest 说明");
	assertIncludes(missing.message, "package/package.json", "缺 manifest 要说明期望路径");

	const notGzip = join(root, "drydock-broken-0.0.1.tgz");
	writeFileSync(notGzip, "这不是 gzip\n", "utf8");
	const broken = readTgzManifest(notGzip);
	assertEq(broken.ok, false, "非 gzip 必须失败");
	assertEq(broken.code, "tgz-invalid", "坏 gzip 的机器码");
	assertCn(broken.message, "坏 gzip 说明");
});

group("verify-checks：五项检查（合法 / 缺 patch / 坏名字 / 坏 engines / dsh 段缺失 / dsh.client 结构）", () => {
	const root = tmpRoot("checks2");
	const good = writeTgz(join(root, "drydock-fixture-0.0.1.tgz"), pluginEntries("drydock-fixture", "0.0.1", { client: { platform: "web", inject: ["@deepseek-ai/dsh-client-ui-x"] } }));
	const ctx = inspectTarball(good);
	const specParse = checkSpecParse(ctx);
	assertEq(specParse.id, "spec-parse", "检查项 id");
	assertEq(specParse.ok, true, "spec-parse 通过");
	assertCn(specParse.detail, "spec-parse detail");
	const nameCheck = checkPackageName(ctx);
	assertEq(nameCheck.ok, true, "package-name 通过");
	const decl = checkLoadableDeclaration(ctx);
	assertEq(decl.ok, true, "loadable-declaration 通过");
	assertIncludes(decl.detail, "dsh.bundle.patch", "detail 要写出 patch 声明");
	assertIncludes(decl.detail, "dsh.client", "detail 要写出 client 声明");

	const gateOk = checkHostRequirements(ctx, { host: GATE_HOST, table: TABLE_WEB, now: NOW });
	assertEq(gateOk.ok, true, "宿主门禁命中规则 → 通过");
	assertIncludes(gateOk.detail, "test-web-0.2.2-rc.5", "detail 要写出命中的规则 id");
	const gateRefuse = checkHostRequirements(ctx, { host: GATE_HOST, table: { schema: "drydock-reviewed-hosts/1", hosts: [] }, now: NOW });
	assertEq(gateRefuse.ok, false, "未验证宿主 → 检查失败（复用 T2 门禁）");
	assertIncludes(gateRefuse.detail, "拒绝", "拒绝要说明");
	assertCn(gateRefuse.detail, "拒绝原因");

	const badEngine = writeTgz(join(root, "drydock-badengine-0.0.1.tgz"), pluginEntries("drydock-badengine", "0.0.1", { engines: { dsh: ">=1.0.0" } }));
	const badEngineGate = checkHostRequirements(inspectTarball(badEngine), { host: GATE_HOST, table: TABLE_WEB, now: NOW });
	assertEq(badEngineGate.ok, false, "engines.dsh 不满足必须失败（宿主会拒绝加载）");
	assertIncludes(badEngineGate.detail, "engines.dsh", "要指出是 engines.dsh 不满足");

	const noPatch = writeTgz(join(root, "drydock-nopatch-0.0.1.tgz"), pluginEntries("drydock-nopatch", "0.0.1", { includePatch: false }));
	const noPatchDecl = checkLoadableDeclaration(inspectTarball(noPatch));
	assertEq(noPatchDecl.ok, false, "patch 文件不在包内必须失败");
	assertIncludes(noPatchDecl.detail, "不在包内", "要说明 patch 文件缺失");

	const badName = writeTgz(join(root, "drydock-badname-0.0.1.tgz"), pluginEntries("Bad Name!", "0.0.1"));
	assertEq(checkPackageName(inspectTarball(badName)).ok, false, "非法包名必须失败");
	const badVersion = writeTgz(join(root, "drydock-badver-0.0.1.tgz"), pluginEntries("drydock-badver", "1.0"));
	assertEq(checkPackageName(inspectTarball(badVersion)).ok, false, "非 semver 版本必须失败");

	const noDsh = writeTgz(join(root, "drydock-nodsh-0.0.1.tgz"), pluginEntries("drydock-nodsh", "0.0.1", { bundle: false }));
	assertEq(checkLoadableDeclaration(inspectTarball(noDsh)).ok, false, "既无 dsh.bundle 也无 dsh.client 必须失败");

	const clientOnly = writeTgz(join(root, "drydock-clientonly-0.0.1.tgz"), pluginEntries("drydock-clientonly", "0.0.1", { bundle: false, client: { platform: "web", inject: ["@deepseek-ai/x"] } }));
	assertEq(checkLoadableDeclaration(inspectTarball(clientOnly)).ok, true, "只有 dsh.client 也应通过");
	const badClient = writeTgz(join(root, "drydock-badclient-0.0.1.tgz"), pluginEntries("drydock-badclient", "0.0.1", { bundle: false, client: { platform: 1, inject: "x" } }));
	const badClientDecl = checkLoadableDeclaration(inspectTarball(badClient));
	assertEq(badClientDecl.ok, false, "dsh.client 结构不对必须失败");
	assertIncludes(badClientDecl.detail, "platform", "要指出 platform");
	assertIncludes(badClientDecl.detail, "inject", "要指出 inject");

	const badGzip = join(root, "drydock-notgz-0.0.1.tgz");
	writeFileSync(badGzip, "不是压缩包", "utf8");
	const badCtx = inspectTarball(badGzip);
	assertEq(badCtx.ok, false, "坏 tgz 的上下文 ok=false");
	assertEq(checkSpecParse(badCtx).ok, false, "坏 tgz 的 spec-parse 失败");
	assertEq(checkPackageName(badCtx).ok, false, "坏 tgz 的 package-name 失败");
	assertEq(checkLoadableDeclaration(badCtx).ok, false, "坏 tgz 的 loadable-declaration 失败");
});

// ---------------------------------------------------------------- 2. verify CLI 主流程

group("drydock-verify：合法本地 tgz → exit 0、证据落盘、hash 可复算、检查项 id 固定", () => {
	const root = tmpRoot("verify-pass");
	const outDir = join(root, "evidence");
	const tgz = writeTgz(join(root, "drydock-fixture-0.0.1.tgz"), pluginEntries("drydock-fixture", "0.0.1"));
	const out = capture();
	const err = capture();
	const code = verifyMain([tgz, "--out", outDir], { out, err, now: NOW, hostFacts: HOST_FACTS, table: TABLE_WEB });
	assertEq(code, 0, `pass 必须 exit 0（stderr=${err.text()}）`);
	const evidenceFile = join(outDir, "drydock-fixture@0.0.1.json");
	assert(existsSync(evidenceFile), `证据必须落盘：${evidenceFile}`);
	const evidence = JSON.parse(readFileSync(evidenceFile, "utf8"));
	assertDeepEq(evidence.checks.map((item) => item.id), ["spec-parse", "package-name", "loadable-declaration", "host-requirements", "reproducible"], "检查项 id 固定且顺序固定");
	assertEq(evidence.verdict, "pass", "结论");
	assertEq(evidence.plugin.spec, "drydock-fixture-0.0.1.tgz", "spec 只记文件名（不落绝对路径）");
	assertEq(evidence.plugin.tarballSha512.length, 128, "sha512 是 128 位 hex");
	assertEq(evidence.profile.name, "shallow-static", "profile 名说明是浅档");
	assertDeepEq(evidence.host, { form: "web", version: "0.2.2-rc.5", kernel: "0.2.2-rc.5", shell: null }, "宿主字段");
	assertEq(evidence.tool.name, "dsh-drydock", "工具名");
	assert(/^\d+\.\d+\.\d+/.test(evidence.tool.version), `工具版本来自 package.json（实测 ${evidence.tool.version}）`);
	assertEq(evidenceHash(evidence), evidence.evidenceHash, "证据哈希可复算");
	assertEq(validateEvidence(evidence).ok, true, "落盘证据必须通过 evidence-v1 自校");
	const text = out.text();
	assertCn(text, "人读摘要");
	assertIncludes(text, "结论：通过（pass）", "摘要写结论");
	assertIncludes(text, `证据地址：${DEV_RAW}/drydock-fixture@0.0.1.json`, "默认证据地址是 GitHub raw");
	const rawText = readFileSync(evidenceFile, "utf8");
	assert(!/C:\\Users\\/i.test(rawText), "证据里不许出现本机用户目录");
	assert(!rawText.includes(root.replace(/\\/g, "/")), "证据里不许出现临时目录绝对路径");
});

group("drydock-verify --deep：追加两条 skipped → verdict=warn、exit 1；仍落盘（不假装跑过）", () => {
	const root = tmpRoot("verify-deep");
	const outDir = join(root, "evidence");
	const tgz = writeTgz(join(root, "drydock-fixture-0.0.1.tgz"), pluginEntries("drydock-fixture", "0.0.1"));
	const out = capture();
	const code = verifyMain([tgz, "--out", outDir, "--deep"], { out, err: capture(), now: NOW, hostFacts: HOST_FACTS, table: TABLE_WEB });
	assertEq(code, 1, "warn 必须 exit 1");
	const evidence = JSON.parse(readFileSync(join(outDir, "drydock-fixture@0.0.1.json"), "utf8"));
	assertEq(evidence.verdict, "warn", "有 skipped 无失败 → warn");
	assertEq(evidence.checks.length, 7, "5 项浅档 + 2 项 T5 占位");
	const skipped = evidence.checks.filter((item) => item.skipped === true);
	assertDeepEq(skipped.map((item) => item.id), ["deps-resolvable", "boot-smoke"], "两条占位检查 id");
	assert(skipped.every((item) => item.ok === false && item.detail.includes("T5 未实现")), "skipped 项必须 ok:false + 写明 T5 未实现");
	assertIncludes(out.text(), "未执行（skipped，T5）", "人读摘要要标出未执行");
});

group("drydock-verify：坏 tgz → exit 1、verdict=fail、证据照常落盘（失败不静默）", () => {
	const root = tmpRoot("verify-fail");
	const outDir = join(root, "evidence");
	const bad = join(root, "broken-sample-0.0.1.tgz");
	writeFileSync(bad, "这不是 gzip，是一段坏文件\n", "utf8");
	const out = capture();
	const code = verifyMain([bad, "--out", outDir], { out, err: capture(), now: NOW, hostFacts: HOST_FACTS, table: TABLE_WEB });
	assertEq(code, 1, "fail 必须 exit 1");
	const file = join(outDir, "broken-sample@0.0.1.json");
	assert(existsSync(file), "失败也必须落盘证据");
	const evidence = JSON.parse(readFileSync(file, "utf8"));
	assertEq(evidence.verdict, "fail", "verdict=fail");
	assertEq(evidence.checks[0].id, "spec-parse", "第一项仍是 spec-parse");
	assertEq(evidence.checks[0].ok, false, "spec-parse 失败");
	assertCn(evidence.checks[0].detail, "失败详情");
	assertEq(validateEvidence(evidence).ok, true, "失败证据也必须自洽");
	assertIncludes(out.text(), "结论：未通过（fail）", "人读摘要要写 fail");
});

group("drydock-verify：spec 错误码 —— registry spec / 不存在 / 参数错误 / 宿主不可判 都是 exit 2", () => {
	const root = tmpRoot("verify-errors");
	const tgz = writeTgz(join(root, "drydock-fixture-0.0.1.tgz"), pluginEntries("drydock-fixture", "0.0.1"));

	const registryErr = capture();
	assertEq(verifyMain(["dsh-drydock@1.1.0"], { out: capture(), err: registryErr, now: NOW, hostFacts: HOST_FACTS, table: TABLE_WEB }), 2, "registry spec 必须 exit 2");
	assertIncludes(registryErr.text(), "spec-unavailable", "registry spec 的机器码");
	assertIncludes(registryErr.text(), "T5", "要说明 registry 实测属 T5");
	assertCn(registryErr.text(), "registry spec 说明");

	const missingErr = capture();
	assertEq(verifyMain([join(root, "nope-0.0.1.tgz")], { out: capture(), err: missingErr, now: NOW, hostFacts: HOST_FACTS }), 2, "不存在的 tgz 必须 exit 2");
	assertIncludes(missingErr.text(), "不存在", "要说明文件不存在");

	const usageErr = capture();
	assertEq(verifyMain([], { out: capture(), err: usageErr }), 2, "缺 spec 必须 exit 2");
	assertCn(usageErr.text(), "用法错误说明");
	assertEq(verifyMain(["--bogus", tgz], { out: capture(), err: capture(), now: NOW, hostFacts: HOST_FACTS }), 2, "未知参数 exit 2");
	assertEq(verifyMain([tgz, "--emit", "weird"], { out: capture(), err: capture(), now: NOW, hostFacts: HOST_FACTS }), 2, "--emit 非法值 exit 2");
	assertEq(verifyMain(["--help"], { out: capture(), err: capture() }), 0, "--help exit 0");

	const hostErr = capture();
	const hostCode = verifyMain([tgz], {
		out: capture(),
		err: hostErr,
		now: NOW,
		probeEnv: () => ({ kind: "web" }),
		probeHostVersion: () => ({ version: null }),
		appBootCandidates: [],
		env: {}
	});
	assertEq(hostCode, 2, "宿主不可判必须 exit 2");
	assertIncludes(hostErr.text(), "host-unavailable", "宿主不可判的机器码");
	assertCn(hostErr.text(), "宿主不可判说明");
});

group("drydock-verify --json / --emit json / --evidence-url：机读可解析、emit json 不落盘", () => {
	const root = tmpRoot("verify-json");
	const outDir = join(root, "evidence");
	const tgz = writeTgz(join(root, "drydock-fixture-0.0.1.tgz"), pluginEntries("drydock-fixture", "0.0.1"));

	const out = capture();
	const code = verifyMain([tgz, "--json", "--out", outDir, "--evidence-url", "https://example.invalid/ev/"], {
		out,
		err: capture(),
		now: NOW,
		hostFacts: HOST_FACTS,
		table: TABLE_WEB
	});
	assertEq(code, 0, "--json 时 pass 仍 exit 0");
	const payload = JSON.parse(out.text());
	assertEq(payload.ok, true, "wrapper.ok");
	assertEq(payload.code, "verify-pass", "wrapper.code");
	assertEq(payload.verdict, "pass", "wrapper.verdict");
	assertIncludes(payload.evidenceUrl, "https://example.invalid/ev/", "--evidence-url 覆盖前缀");
	assertIncludes(payload.evidenceUrl, "drydock-fixture@0.0.1.json", "地址以文件名结尾");
	assertEq(existsSync(payload.evidenceFile), true, "wrapper.evidenceFile 是真实路径");
	assertEq(payload.evidence.evidenceHash, evidenceHash(payload.evidence), "wrapper 内证据 hash 可复算");

	const noDiskOut = capture();
	const noDiskDir = join(root, "not-written");
	const jsonCode = verifyMain([tgz, "--emit", "json", "--out", noDiskDir], { out: noDiskOut, err: capture(), now: NOW, hostFacts: HOST_FACTS, table: TABLE_WEB });
	assertEq(jsonCode, 0, "--emit json exit 0");
	const emitted = JSON.parse(noDiskOut.text());
	assertEq(emitted.evidenceFile, null, "--emit json 不落盘");
	assertEq(emitted.evidence.verdict, "pass", "--emit json 里带完整证据");
	assertEq(existsSync(noDiskDir), false, "--emit json 不应创建输出目录");
});

group("drydock-verify 幂等：同 spec 两次 checks 一致；同 now 两次证据逐字节一致", () => {
	const root = tmpRoot("verify-idem");
	const tgz = writeTgz(join(root, "drydock-fixture-0.0.1.tgz"), pluginEntries("drydock-fixture", "0.0.1"));
	const outDir = join(root, "evidence");
	const file = join(outDir, "drydock-fixture@0.0.1.json");

	assertEq(verifyMain([tgz, "--out", outDir], { out: capture(), err: capture(), now: NOW, hostFacts: HOST_FACTS, table: TABLE_WEB }), 0, "第一次");
	const first = readFileSync(file, "utf8");
	assertEq(verifyMain([tgz, "--out", outDir], { out: capture(), err: capture(), now: NOW, hostFacts: HOST_FACTS, table: TABLE_WEB }), 0, "第二次");
	const second = readFileSync(file, "utf8");
	assertEq(second, first, "同 now 两次证据必须逐字节一致");

	const later = new Date(NOW.getTime() + 3600 * 1000);
	assertEq(verifyMain([tgz, "--out", outDir], { out: capture(), err: capture(), now: later, hostFacts: HOST_FACTS, table: TABLE_WEB }), 0, "换时间第三次");
	const third = JSON.parse(readFileSync(file, "utf8"));
	const firstEvidence = JSON.parse(first);
	assertDeepEq(third.checks, firstEvidence.checks, "换时间后 checks 仍逐项一致");
	assert(third.testedAt !== firstEvidence.testedAt, "testedAt 应变化");
	assert(third.evidenceHash !== firstEvidence.evidenceHash, "hash 应随 testedAt 变化");
});

// ---------------------------------------------------------------- 2bis. --install（registry spec 证据）

await groupAsync("drydock-verify --install（registry spec，注入下载/探针）：证据含 install-probe/boot-smoke、30 天 TTL", async () => {
	const root = tmpRoot("verify-install");
	const run = await runRegistryInstall(root);
	assertEq(run.code, 0, `registry --install 成功必须 exit 0（stderr=${run.err.text()}）`);
	const payload = JSON.parse(run.out.text());
	assertEq(payload.code, "install-probe-ok", "机读码 install-probe-ok");
	assertEq(payload.verdict, "pass", "结论 pass");
	assert(existsSync(payload.evidenceFile), "证据必须落盘");
	const evidence = JSON.parse(readFileSync(payload.evidenceFile, "utf8"));
	assertEq(evidence.profile.name, "drydock-probe", "真跑隔离 profile");
	assertDeepEq(
		evidence.checks.map((item) => item.id),
		["spec-parse", "package-name", "loadable-declaration", "host-requirements", "reproducible", "install-probe", "boot-smoke"],
		"浅档 5 项 + probe 2 项 id 固定"
	);
	assertEq(evidence.checks.find((item) => item.id === "install-probe").ok, true, "install-probe 通过");
	assertEq(evidence.checks.find((item) => item.id === "boot-smoke").ok, true, "boot-smoke 通过");
	assertEq(Date.parse(evidence.expiresAt) - Date.parse(evidence.testedAt), 30 * 24 * 60 * 60 * 1000, "证据 TTL 30 天");
	assertEq(validateEvidence(evidence).ok, true, "落盘证据必须通过 evidence-v1 自校");
});

await groupAsync("registry --install 产出的证据可被 drydock-matrix 与 drydock-badge 消费", async () => {
	const root = tmpRoot("verify-install-consume");
	const run = await runRegistryInstall(root);
	assertEq(run.code, 0, "先产出一份 registry 证据");
	const matrixFile = join(root, "matrix.json");
	assertEq(matrixMain(["--write", "--evidence-dir", run.outDir, "--out", matrixFile], { out: capture(), err: capture(), now: NOW }), 0, "matrix --write 可消费");
	const matrix = JSON.parse(readFileSync(matrixFile, "utf8"));
	assertEq(matrix.entries.length, 1, "矩阵收录 1 条 registry 证据");
	assertEq(matrix.entries[0].plugin.name, "drydock-install-fixture", "矩阵插件名");
	assertEq(matrix.entries[0].verdict, "pass", "矩阵结论来自证据");
	const badgeOut = capture();
	assertEq(badgeMain(["drydock-install-fixture", "--json", "--evidence-dir", run.outDir], { out: badgeOut, err: capture(), now: NOW }), 0, "badge --json 可消费");
	const badge = JSON.parse(badgeOut.text());
	assertEq(badge.schema, "drydock-badge/1", "badge schema");
	assertDeepEq(badge.plugin, { name: "drydock-install-fixture", version: "0.0.1" }, "badge 插件标识");
	assertEq(badge.verdict, "pass", "badge verdict 来自证据");
	assertEq(badge.hostRange, "web/0.2.2-rc.5", "badge hostRange 是实测宿主标识");
});

// ---------------------------------------------------------------- 3. matrix CLI

group("drydock-matrix --write/--check：生成、最新判定、过期/陈旧 exit 1、坏证据 exit 2", () => {
	const root = tmpRoot("matrix-cli");
	const evidenceDir = join(root, "evidence");
	const outFile = join(root, "matrix.json");
	writeEvidenceFile(evidenceDir, { name: "plugin-b", version: "1.0.0", testedAt: new Date("2026-12-01T00:00:00Z") });
	writeEvidenceFile(evidenceDir, { name: "plugin-a", version: "2.0.0", testedAt: new Date("2026-12-02T00:00:00Z") });

	const writeOut = capture();
	const writeCode = matrixMain(["--write", "--evidence-dir", evidenceDir, "--out", outFile], { out: writeOut, err: capture(), now: NOW });
	assertEq(writeCode, 0, "--write 必须 exit 0");
	assert(existsSync(outFile), "矩阵文件必须落盘");
	const matrix = JSON.parse(readFileSync(outFile, "utf8"));
	assertEq(matrix.schema, "drydock-matrix/1", "矩阵 schema");
	assertDeepEq(matrix.entries.map((entry) => entry.plugin.name), ["plugin-a", "plugin-b"], "矩阵条目排序稳定");
	assertEq(matrix.skippedExpired, 0, "无过期证据");
	assertEq(matrix.tool.name, "dsh-drydock", "矩阵 tool 显式取 package.json");
	assert(/^\d+\.\d+\.\d+/.test(matrix.tool.version), "矩阵 tool 版本来自 package.json");
	assertEq(MatrixV1.safeParse(matrix).success, true, "矩阵必须符合 matrix-v1");

	// 刚写完立刻 --check：必须通过（用磁盘 generatedAt 重算，时间在走也不会永远陈旧）
	const checkOut = capture();
	assertEq(matrixMain(["--check", "--evidence-dir", evidenceDir, "--out", outFile], { out: checkOut, err: capture(), now: new Date(NOW.getTime() + 60000) }), 0, "刚写完 --check 必须 exit 0");
	assertIncludes(checkOut.text(), "结论：通过", "check 人读结论");

	// 把 plugin-b 改成过期 → --check exit 1（过期即失效）
	const expired = composeEvidence({
		tool: TOOL,
		host: HOST,
		profile: { name: "isolated-verify" },
		plugin: { name: "plugin-b", version: "1.0.0", spec: "plugin-b-1.0.0.tgz", tarballSha512: "b".repeat(128) },
		checks: CHECKS,
		verdict: "pass",
		now: new Date("2020-01-01T00:00:00Z")
	});
	writeFileSync(join(evidenceDir, "plugin-b@1.0.0.json"), `${JSON.stringify(expired, null, 2)}\n`, "utf8");
	const expiredOut = capture();
	const expiredCode = matrixMain(["--check", "--evidence-dir", evidenceDir, "--out", outFile], { out: expiredOut, err: capture(), now: NOW });
	assertEq(expiredCode, 1, "有过期证据必须 exit 1");
	assertIncludes(expiredOut.text(), "过期", "要说明过期");
	assertIncludes(expiredOut.text(), "plugin-b@1.0.0.json", "要点名过期证据");

	// 删矩阵文件 → --check exit 1（陈旧/缺失）
	rmSync(outFile, { force: true });
	const missingOut = capture();
	assertEq(matrixMain(["--check", "--evidence-dir", evidenceDir, "--out", outFile], { out: missingOut, err: capture(), now: NOW }), 1, "矩阵缺失必须 exit 1");

	// 坏证据 JSON → --write exit 2（不静默汇总坏数据）
	const brokenDir = join(root, "bad-evidence");
	mkdirSync(brokenDir, { recursive: true });
	writeFileSync(join(brokenDir, "broken.json"), "{ 这不是 JSON", "utf8");
	writeFileSync(join(brokenDir, "plugin-c@1.0.0.json"), `${JSON.stringify(composeEvidence({ tool: TOOL, host: HOST, profile: { name: "isolated-verify" }, plugin: { name: "plugin-c", version: "1.0.0", spec: "plugin-c-1.0.0.tgz", tarballSha512: "c".repeat(128) }, checks: CHECKS, verdict: "pass", now: NOW }), null, 2)}\n`, "utf8");
	const brokenErr = capture();
	assertEq(matrixMain(["--write", "--evidence-dir", brokenDir, "--out", outFile], { out: capture(), err: brokenErr, now: NOW }), 2, "坏证据必须 exit 2");
	assertIncludes(brokenErr.text(), "evidence-invalid-json", "坏证据的机器码");

	// 用法错误
	assertEq(matrixMain([], { out: capture(), err: capture() }), 2, "无 --write/--check exit 2");
	assertEq(matrixMain(["--write", "--check"], { out: capture(), err: capture() }), 2, "--write/--check 互斥");
	assertEq(matrixMain(["--help"], { out: capture(), err: capture() }), 0, "--help exit 0");

	// --json 可解析
	const jsonOut = capture();
	assertEq(matrixMain(["--write", "--evidence-dir", evidenceDir, "--out", outFile, "--json"], { out: jsonOut, err: capture(), now: NOW }), 0, "--json --write exit 0");
	const payload = JSON.parse(jsonOut.text());
	assertEq(payload.code, "matrix-write", "--json wrapper.code");
	assertEq(payload.matrix.schema, "drydock-matrix/1", "--json 里带完整矩阵");
});

// ---------------------------------------------------------------- 4. badge CLI

group("drydock-badge：挑最新未过期证据 → JSON 可解析、Markdown 含关键字段、过期/无匹配 exit 2", () => {
	const root = tmpRoot("badge-cli");
	const evidenceDir = join(root, "evidence");
	writeEvidenceFile(evidenceDir, { name: "dsh-drydock", version: "1.0.0", testedAt: new Date("2026-12-01T00:00:00Z") });
	writeEvidenceFile(evidenceDir, { name: "dsh-drydock", version: "1.1.0", testedAt: new Date("2026-12-02T00:00:00Z"), verdict: "warn" });
	writeEvidenceFile(evidenceDir, { name: "other-plugin", version: "9.9.9", testedAt: new Date("2026-12-03T00:00:00Z") });

	const jsonOut = capture();
	assertEq(badgeMain(["dsh-drydock", "--json", "--evidence-dir", evidenceDir], { out: jsonOut, err: capture(), now: NOW }), 0, "badge --json exit 0");
	const badge = JSON.parse(jsonOut.text());
	assertEq(badge.schema, "drydock-badge/1", "badge schema");
	assertDeepEq(badge.plugin, { name: "dsh-drydock", version: "1.1.0" }, "必须挑 testedAt 最新的版本");
	assertEq(badge.verdict, "warn", "verdict 来自所选证据");
	assertEq(badge.hostRange, "web/0.2.2-rc.5", "hostRange 是实测宿主标识");
	assertEq(badge.evidenceUrl, `${DEV_RAW}/dsh-drydock@1.1.0.json`, "evidenceUrl 默认 GitHub raw");
	assertIncludes(badge.expiresAt, "T", "expiresAt 是 ISO 时间");
	assertEq(BadgeV1.safeParse(badge).success, true, "徽章必须符合 badge-v1");

	const mdOut = capture();
	assertEq(badgeMain(["dsh-drydock", "--markdown", "--evidence-dir", evidenceDir], { out: mdOut, err: capture(), now: NOW }), 0, "badge --markdown exit 0");
	const markdown = mdOut.text();
	assertCn(markdown, "badge markdown");
	assertIncludes(markdown, "dsh-drydock@1.1.0", "Markdown 含插件名+版本");
	assertIncludes(markdown, "有待确认（warn）", "Markdown 含 verdict 中文与机器值");
	assertIncludes(markdown, "到期", "Markdown 说明会到期");
	assertIncludes(markdown, "不构成永久兼容背书", "Markdown 带不永久背书口径");

	const selectorOut = capture();
	assertEq(badgeMain(["dsh-drydock@1.0.0", "--json", "--evidence-dir", evidenceDir], { out: selectorOut, err: capture(), now: NOW }), 0, "name@version 选择器");
	assertEq(JSON.parse(selectorOut.text()).plugin.version, "1.0.0", "按版本挑");

	const urlOut = capture();
	assertEq(badgeMain(["dsh-drydock", "--json", "--evidence-dir", evidenceDir, "--evidence-url", "https://example.invalid/e/"], { out: urlOut, err: capture(), now: NOW }), 0, "--evidence-url 覆盖");
	assertEq(JSON.parse(urlOut.text()).evidenceUrl, "https://example.invalid/e/dsh-drydock@1.1.0.json", "自定义证据地址前缀");

	// 全部过期 → exit 2
	const expiredDir = join(root, "expired");
	writeEvidenceFile(expiredDir, { name: "dsh-drydock", version: "1.1.0", testedAt: new Date("2020-01-01T00:00:00Z") });
	const expiredErr = capture();
	assertEq(badgeMain(["dsh-drydock", "--evidence-dir", expiredDir], { out: capture(), err: expiredErr, now: NOW }), 2, "全部过期 exit 2");
	assertIncludes(expiredErr.text(), "过期", "要说明过期");

	const noMatchErr = capture();
	assertEq(badgeMain(["nope-plugin", "--evidence-dir", evidenceDir], { out: capture(), err: noMatchErr, now: NOW }), 2, "没有该插件 exit 2");
	assertIncludes(noMatchErr.text(), "没有插件", "要说明没有该插件的证据");

	// 用法错误 / 坏证据目录
	assertEq(badgeMain([], { out: capture(), err: capture() }), 2, "缺 plugin exit 2");
	assertEq(badgeMain(["dsh-drydock", "--json", "--markdown"], { out: capture(), err: capture() }), 2, "--json/--markdown 互斥");
	assertEq(badgeMain(["--help"], { out: capture(), err: capture() }), 0, "--help exit 0");
	const noDirErr = capture();
	assertEq(badgeMain(["dsh-drydock", "--evidence-dir", join(root, "nope-dir")], { out: capture(), err: noDirErr, now: NOW }), 2, "证据目录不存在 exit 2");
	assertIncludes(noDirErr.text(), "不存在", "要说明目录不存在");
});

// ---------------------------------------------------------------- 5. 泄露扫描

group("泄露扫描：仓库样例证据/矩阵 + 临时输出不含用户名、家目录、绝对路径、凭据", () => {
	const patterns = [
		{ re: /C:\\Users\\/i, label: "C:\\Users\\" },
		{ re: /\/Users\//i, label: "/Users/" },
		{ re: /\/home\//i, label: "/home/" },
		{ re: /AppData[\\/]/i, label: "AppData/" },
		{ re: /\btoken\b/i, label: "token" },
		{ re: /\bBearer\b/, label: "Bearer" },
		{ re: /\bpassword\b/i, label: "password" },
		{ re: /\bapi[_-]?key\b/i, label: "api key" }
	];
	const samples = [];
	const repoEvidenceDir = join(REPO_ROOT, "evidence");
	if (existsSync(repoEvidenceDir)) {
		for (const name of readdirSync(repoEvidenceDir)) {
			if (name.endsWith(".json") === false) continue;
			samples.push({ name: `evidence/${name}`, text: readFileSync(join(repoEvidenceDir, name), "utf8") });
		}
	}
	const repoMatrix = join(REPO_ROOT, "matrix.json");
	if (existsSync(repoMatrix)) samples.push({ name: "matrix.json", text: readFileSync(repoMatrix, "utf8") });

	// 现场跑一遍并扫描临时输出（不依赖仓库里已有样例）
	const root = tmpRoot("leak");
	const tgz = writeTgz(join(root, "drydock-fixture-0.0.1.tgz"), pluginEntries("drydock-fixture", "0.0.1"));
	const evidenceDir = join(root, "evidence");
	assertEq(verifyMain([tgz, "--out", evidenceDir], { out: capture(), err: capture(), now: NOW, hostFacts: HOST_FACTS, table: TABLE_WEB }), 0, "临时 verify");
	for (const name of readdirSync(evidenceDir)) samples.push({ name: `tmp/evidence/${name}`, text: readFileSync(join(evidenceDir, name), "utf8") });
	const matrixFile = join(root, "matrix.json");
	assertEq(matrixMain(["--write", "--evidence-dir", evidenceDir, "--out", matrixFile], { out: capture(), err: capture(), now: NOW }), 0, "临时 matrix");
	samples.push({ name: "tmp/matrix.json", text: readFileSync(matrixFile, "utf8") });
	const badgeOut = capture();
	assertEq(badgeMain(["drydock-fixture", "--json", "--evidence-dir", evidenceDir], { out: badgeOut, err: capture(), now: NOW }), 0, "临时 badge");
	samples.push({ name: "tmp/badge.json", text: badgeOut.text() });

	assert(samples.length >= 3, `扫描样本至少 3 份（实测 ${samples.length}）`);
	for (const sample of samples) {
		for (const pattern of patterns) {
			assert(!pattern.re.test(sample.text), `${sample.name} 命中泄露模式「${pattern.label}」`);
		}
		assert(!/\b[A-Za-z]:[\\/]/.test(sample.text), `${sample.name} 出现盘符绝对路径`);
	}
});

// ---------------------------------------------------------------- 汇总

try {
	for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true });
} catch {
	/* 临时目录清理失败不影响结论 */
}

if (failed > 0) {
	console.error(`\nRESULT: FAIL — T4 证据 CLI：${failed} 组失败 / ${passed + failed} 组`);
	process.exit(1);
}
console.log(`\nRESULT: PASS — T4 证据 CLI（${passed} 组断言全部通过）`);
process.exit(0);
