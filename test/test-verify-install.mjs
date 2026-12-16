#!/usr/bin/env node
/**
 * test-verify-install.mjs — A4「registry/github spec + 隔离试跑（probe）+ 安装门禁」离线契约测试。
 *
 * 钉住的契约（全部用注入的假下载器 / 假探针依赖驱动，**不联网、不真装包、不起真实引擎**）：
 *   ① spec 形态：本地 tgz / registry（name、name@version、@scope/name）/ github（github:owner/repo[#ref]）；
 *   ② registry spec 成功产证据（A4-01）：exit 0、证据落盘、schema 不升版、checks 含 install-probe/boot-smoke、TTL 30 天；
 *   ③ 已知坏包失败归类（A4-02）：install-probe-failed + phase/action，证据照常落盘；
 *   ④ 签名表不可用 → 降级为通用归类并标注（degraded）；
 *   ⑤ probe 超时（A4-04）→ warn、code=probe-timeout、**不产 fail 证据**；
 *   ⑥ probe 不可用（无 dsh/pnpm）→ warn、不产证据、不拒绝；
 *   ⑦ 收尾清理（A4-03）：临时 home 删除、端口释放、证据不含绝对路径；
 *   ⑧ github 同 ref 两次解析 → 同 commit（A4-05a）；分支前进 → 来源变化提示（A4-05b）；
 *   ⑨ 安装门禁（A4-06/A4-07）：失败 refuse（message 带证据路径）、超时/不可用放行 + warn、默认关、env 开启；
 *   ⑩ 双实例检测（A4-08/A4-09）：嵌套核心包副本 → warn + copies；无副本 → pass；
 *   ⑪ 安全边界文案在 --help 与代码注释里一致（「不是沙箱」/「不做恶意代码判定」）；
 *   ⑫ 参数错误与旧语义：registry 不给 --install 仍 exit 2（spec-unavailable / T5）、非法 --timeout/--port exit 2。
 *
 * 用法：node test/test-verify-install.mjs
 * 退出码：0 = 全绿；1 = 有 FAIL。
 */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { composeEvidence, validateEvidence } from "../lib/evidence.mjs";
import { PROBE_CODES, SAFETY_NOTE, detectDuplicateCore, probeRefusals, resolveSpecSource, writeProbeEvidence } from "../lib/probe.mjs";
import { HELP_TEXT, classifySpec, main as verifyMain } from "../bin/drydock-verify.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const NOW = new Date("2026-12-07T12:00:00.000Z");
const HOST_FACTS = { form: "web", version: "0.2.2-rc.5" };
const HOST = { form: "web", version: "0.2.2-rc.5", kernel: "0.2.2-rc.5", shell: null };
const TOOL = { name: "dsh-drydock", version: "1.2.0" };
const DAY_MS = 24 * 60 * 60 * 1000;
/** 门禁（lib/compat.mjs）要的宿主形状：`kernel.version` 是嵌套对象。 */
const GATE_HOST = { form: "web", kernel: { version: "0.2.2-rc.5" }, shell: null };
const TABLE_WEB = {
	schema: "drydock-reviewed-hosts/1",
	defaultTtlDays: 30,
	hosts: [
		{
			id: "test-web-0.2.2-rc.5",
			form: "web",
			kernelRange: ">=0.2.2-rc.5 <0.3.0-0",
			shellRange: null,
			reviewedAt: "2026-12-01T00:00:00Z",
			expiresAt: "2027-01-01T00:00:00Z",
			notes: "测试用合成表（不读真实 reviewed-hosts）"
		}
	]
};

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

function assert(condition, message) {
	if (!condition) throw new Error(message);
}
function assertEq(actual, expected, label) {
	if (!Object.is(actual, expected)) throw new Error(`${label}：期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
}
function assertDeepEq(actual, expected, label) {
	const a = JSON.stringify(actual);
	const b = JSON.stringify(expected);
	if (a !== b) throw new Error(`${label}\n   期望 ${b}\n   实际 ${a}`);
}
function assertIncludes(haystack, needle, label) {
	if (typeof haystack !== "string" || !haystack.includes(needle)) throw new Error(`${label}（未找到 ${JSON.stringify(needle)}，实际 ${JSON.stringify(haystack)}）`);
}

const tmpRoots = [];
function tmpRoot(tag) {
	const dir = mkdtempSync(join(tmpdir(), `drydock-verify-install-${tag}-`));
	tmpRoots.push(dir);
	return dir;
}
function capture() {
	const chunks = [];
	return { write: (text) => chunks.push(String(text)), text: () => chunks.join("") };
}

// ---------------------------------------------------------------- tar 构造（npm pack 形态，不引第三方依赖）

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
function pluginEntries(name, version, { bundle = true, engines = { dsh: ">=0.1.7-rc.2 <0.3.0-0" } } = {}) {
	const manifest = { name, version };
	if (engines !== null) manifest.engines = engines;
	if (bundle) manifest.dsh = { bundle: { patch: "./cordis.patch.yml" } };
	const entries = [["package/package.json", `${JSON.stringify(manifest, null, 2)}\n`]];
	if (bundle) entries.push(["package/cordis.patch.yml", "- id: fixture\n  name: fixture\n"]);
	return entries;
}

// ---------------------------------------------------------------- 注入：假下载 / 假网络 / 假探针

function appendLog(logFile, text) {
	if (typeof logFile !== "string" || logFile === "") return;
	try {
		mkdirSync(dirname(logFile), { recursive: true });
		appendFileSync(logFile, text, "utf8");
	} catch {
		/* 日志写不进去不影响判定 */
	}
}

function failureOf(mode, output) {
	if (mode === "fail") return { ok: false, code: 1, output: output || "ERR_PNPM 模拟失败" };
	if (mode === "timedout") return { ok: false, timedOut: true, output: output || "" };
	if (mode === "spawn-error") return { ok: false, spawnError: "spawn dsh ENOENT", output: "" };
	return { ok: true, code: 0, output: "" };
}

/** 假探针依赖：run（init/add）、boot（起引擎）、bind 0 端口（记账 release）。 */
function probeDeps({ init = "ok", add = "ok", addOutput = "", bootMode = "ok", port = 34111 } = {}) {
	const calls = { run: [], boot: [] };
	const portState = { released: 0, port };
	let tick = NOW.getTime();
	const deps = {
		run: async (command, args, options = {}) => {
			calls.run.push({ command: String(command), args: args.map(String), label: options.label ?? null });
			appendLog(options.logFile, `$ ${options.label ?? "run"}: ${args.map(String).join(" ")}\n`);
			return args.includes("--dump-config") ? failureOf(init, addOutput) : failureOf(add, addOutput);
		},
		boot: async (options = {}) => {
			calls.boot.push(options);
			appendLog(options.logFile, "engine boot\n");
			if (bootMode === "timedout") return { ok: false, timedOut: true, stopped: false, status: null, output: "", reason: "引擎未就绪" };
			if (bootMode === "fail") return { ok: false, timedOut: false, stopped: true, status: null, output: "command \"rules\" is already registered", reason: "提前退出" };
			return { ok: true, timedOut: false, stopped: true, status: 200, output: "" };
		},
		allocatePort: async () => {
			const assigned = portState.port;
			return {
				port: assigned,
				release: async () => {
					portState.released += 1;
					return true;
				}
			};
		},
		isPortFree: async () => true,
		clock: () => (tick += 7)
	};
	return { deps, calls, portState };
}

/** registry 单版本 manifest（dist 摘要是假的：下载器被注入，不会执行真实校验）。 */
function registryManifest(name, version, tarball) {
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
function registryJson(manifest) {
	return async (url) => {
		const single = `https://registry.npmjs.org/${manifest.name}/${manifest.version}`;
		const packument = `https://registry.npmjs.org/${manifest.name}`;
		if (url === single) return manifest;
		if (url === packument) return { name: manifest.name, "dist-tags": { latest: manifest.version }, versions: { [manifest.version]: manifest } };
		throw new Error(`registry 注入器收到未预期 URL：${url}`);
	};
}
function downloadTo(file, content) {
	return async () => {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, content);
		return { status: "downloaded", file, code: "ok", message: "注入下载" };
	};
}
function githubJson(sha, { name = "dsh-gh-fixture", version = "0.0.2" } = {}) {
	return async (url) => {
		if (url === "https://api.github.com/repos/acme/dsh-gh") return { default_branch: "main" };
		if (url === "https://api.github.com/repos/acme/dsh-gh/commits/main") return { sha };
		if (url === `https://raw.githubusercontent.com/acme/dsh-gh/${sha}/package.json`) {
			return { name, version, dsh: { bundle: { patch: "./cordis.patch.yml" } } };
		}
		throw new Error(`github 注入器收到未预期 URL：${url}`);
	};
}

/** 进程内跑一次 --install；所有外部依赖都注入。 */
async function runInstallCli(args, { deps, extra = {} } = {}) {
	const out = capture();
	const err = capture();
	const code = await verifyMain(args, {
		out,
		err,
		now: NOW,
		hostFacts: HOST_FACTS,
		table: TABLE_WEB,
		tool: TOOL,
		probeDeps: deps,
		...extra
	});
	let payload = null;
	try {
		payload = JSON.parse(out.text());
	} catch {
		payload = null;
	}
	return { code, out, err, payload };
}

/** 造一份用于门禁测试的 probe 证据（checks 固定两个 id）。 */
function probeEvidenceOf(name, version, { ok = false, detail = "隔离试跑未通过" } = {}) {
	return composeEvidence({
		tool: TOOL,
		host: HOST,
		profile: { name: "drydock-probe" },
		plugin: { name, version, spec: `${name}@${version}`, tarballSha512: null },
		checks: [
			{ id: "install-probe", ok, detail },
			{ id: "boot-smoke", ok: false, skipped: true, detail: "安装未通过，未执行启动冒烟（skipped）" }
		],
		verdict: ok ? "pass" : "fail",
		now: NOW
	});
}

// ---------------------------------------------------------------- 组 1：spec 形态

await check("classifySpec：本地 tgz / registry / github / 不存在 / 不支持（不联网）", async () => {
	const root = tmpRoot("spec");
	const tgz = writeTgz(join(root, "dsh-fixture-0.0.1.tgz"), pluginEntries("dsh-fixture", "0.0.1"));
	assertEq(classifySpec(tgz).kind, "local", "本地 tgz");
	assertEq(classifySpec(join(root, "nope-0.0.1.tgz")).kind, "missing", "不存在的 tgz");
	assertEq(classifySpec("dsh-fixture@0.0.1").kind, "registry", "name@version");
	assertEq(classifySpec("dsh-fixture").kind, "registry", "裸 name 也是 registry spec");
	assertEq(classifySpec("@scope/pkg@1.2.3").kind, "registry", "scoped name@version");
	assertEq(classifySpec("@scope/pkg").kind, "registry", "scoped 裸 name");
	const gh = classifySpec("github:acme/dsh-gh#main");
	assertEq(gh.kind, "github", "github spec");
	assertEq(classifySpec("github:acme/dsh-gh").kind, "github", "github spec 无 ref");
	assertEq(classifySpec("not a spec").kind, "unsupported", "含空格的写法不支持");
	assertEq(classifySpec("https://example.invalid/x").kind, "unsupported", "URL 不是 spec");
});

// ---------------------------------------------------------------- 组 2：registry spec 成功产证据（A4-01）

await check("registry spec --install 成功产证据：exit 0、schema 不升版、install-probe/boot-smoke、TTL 30 天（A4-01）", async () => {
	const root = tmpRoot("reg-ok");
	const outDir = join(root, "evidence");
	const baseHome = join(root, "probe-home");
	const tgz = join(root, "dsh-fixture-0.0.1.tgz");
	writeTgz(tgz, pluginEntries("dsh-fixture", "0.0.1"));
	const manifest = registryManifest("dsh-fixture", "0.0.1", tgz);
	const fake = probeDeps();
	const run = await runInstallCli(["dsh-fixture@0.0.1", "--install", "--json", "--out", outDir, "--base-home", baseHome], {
		deps: fake.deps,
		extra: { fetchJson: registryJson(manifest), download: downloadTo(tgz, readFileSync(tgz)) }
	});
	assertEq(run.code, 0, `registry spec 成功必须 exit 0（stderr=${run.err.text()}）`);
	assert(run.payload !== null, "--json 必须输出可解析 JSON");
	assertEq(run.payload.code, PROBE_CODES.ok, "机读码 install-probe-ok");
	assertEq(run.payload.verdict, "pass", "结论 pass");
	assert(typeof run.payload.evidenceFile === "string" && existsSync(run.payload.evidenceFile), "证据必须落盘");
	const evidence = JSON.parse(readFileSync(run.payload.evidenceFile, "utf8"));
	assertEq(evidence.schema, "drydock-evidence/1", "证据 schema 不升版");
	assertEq(validateEvidence(evidence).ok, true, "证据必须通过 evidence-v1 自校");
	assertDeepEq(
		evidence.checks.map((item) => item.id),
		["spec-parse", "package-name", "loadable-declaration", "host-requirements", "reproducible", "install-probe", "boot-smoke"],
		"浅档 5 项 + probe 2 项，id 固定且顺序固定"
	);
	assertEq(evidence.checks.find((item) => item.id === "install-probe").ok, true, "install-probe 通过");
	assertEq(evidence.checks.find((item) => item.id === "boot-smoke").ok, true, "boot-smoke 通过");
	assertEq(evidence.profile.name, "drydock-probe", "证据只记隔离 profile 名");
	assertEq(evidence.plugin.name, "dsh-fixture", "包名来自下载件 manifest");
	assertEq(evidence.plugin.version, "0.0.1", "版本来自下载件 manifest");
	assertEq(evidence.plugin.tarballSha512.length, 128, "sha512 是 128 位 hex");
	assertEq(Date.parse(evidence.expiresAt) - Date.parse(evidence.testedAt), 30 * DAY_MS, "证据 TTL 30 天");
	assertEq(fake.portState.released, 1, "收尾必须释放端口");
	assertDeepEq(run.payload.probe.steps.map((step) => step.phase), ["prepare", "install", "boot", "stop", "cleanup"], "步骤顺序固定");

	// 裸 name（不带版本）→ dist-tags.latest，解析后 spec 写死版本
	const latestFile = join(root, "latest.tgz");
	writeTgz(latestFile, pluginEntries("dsh-fixture", "0.0.1"));
	const latest = await resolveSpecSource({ spec: "dsh-fixture", getJson: registryJson(manifest), download: downloadTo(latestFile, readFileSync(latestFile)) });
	assertEq(latest.ok, true, "裸 name 可解析");
	assertEq(latest.version, "0.0.1", "裸 name 取 dist-tags.latest");
	assertEq(latest.spec, "dsh-fixture@0.0.1", "解析后 spec 写死版本（不再带 tag）");
});

// ---------------------------------------------------------------- 组 3：已知坏包失败归类（A4-02）

const NOENT_OUTPUT = "Error: ENOENT: no such file or directory, open 'package.json'";
const SIGS = [
	{
		id: "plugin-load-enoent",
		match: /ENOENT[^\n]*package\.json/i,
		phase: "plugin-load",
		rootCause: "插件构造期读文件/解析包失败（包不完整或被移动）",
		action: "先 3081 /plugins 禁用该插件观察；必要时重装",
		capability: "preflight.fixProfile / 3081 /plugins"
	}
];

await check("已知坏包 --install → install-probe-failed、含归类 phase/action、证据照常落盘（A4-02）", async () => {
	const root = tmpRoot("reg-bad");
	const outDir = join(root, "evidence");
	const tgz = join(root, "dsh-broken-0.0.1.tgz");
	writeTgz(tgz, pluginEntries("dsh-broken", "0.0.1"));
	const manifest = registryManifest("dsh-broken", "0.0.1", tgz);
	const fake = probeDeps({ add: "fail", addOutput: NOENT_OUTPUT });
	const run = await runInstallCli(["dsh-broken@0.0.1", "--install", "--json", "--out", outDir, "--base-home", join(root, "probe-home")], {
		deps: fake.deps,
		extra: { fetchJson: registryJson(manifest), download: downloadTo(tgz, readFileSync(tgz)), sigs: SIGS }
	});
	assertEq(run.code, 1, "失败必须 exit 1（但证据照常落盘）");
	assertEq(run.payload.code, PROBE_CODES.failed, "机读码 install-probe-failed");
	assertEq(run.payload.verdict, "fail", "结论 fail");
	const cls = run.payload.probe.classification;
	assertEq(cls.matchedBy, "signature", "归类来源=崩溃签名表");
	assertEq(cls.id, "plugin-load-enoent", "命中的签名 id");
	assertEq(cls.phase, "plugin-load", "归类 phase");
	assert(typeof cls.action === "string" && cls.action !== "", "归类必须给 action");
	assert(typeof run.payload.evidenceFile === "string" && existsSync(run.payload.evidenceFile), "失败证据必须落盘");
	const evidence = JSON.parse(readFileSync(run.payload.evidenceFile, "utf8"));
	assertEq(evidence.verdict, "fail", "证据 verdict=fail");
	const installCheck = evidence.checks.find((item) => item.id === "install-probe");
	assertEq(installCheck.ok, false, "install-probe 失败");
	assertIncludes(installCheck.detail, "归类", "证据 detail 写归类");
	assertIncludes(installCheck.detail, "处置", "证据 detail 写处置");
	assertIncludes(installCheck.detail, cls.action, "证据 detail 带上 action 原文");
	assertIncludes(installCheck.detail, "失败日志：logs/", "失败证据 detail 带失败日志相对路径（不落绝对路径）");
	const bootCheck = evidence.checks.find((item) => item.id === "boot-smoke");
	assertEq(bootCheck.skipped, true, "装不上时 boot-smoke 必须 skipped（不假装跑过）");
	assertEq(bootCheck.ok, false, "skipped 项不得 ok:true");
	assertEq(evidence.profile.name, "drydock-probe", "profile 名");
	assertEq(validateEvidence(evidence).ok, true, "失败证据也要自洽");
});

// ---------------------------------------------------------------- 组 4：签名表不可用 → 降级归类

await check("签名表不可用（显式 sigs:null）→ 降级通用归类并标注 degraded", async () => {
	const root = tmpRoot("reg-degraded");
	const outDir = join(root, "evidence");
	const tgz = join(root, "dsh-broken-0.0.1.tgz");
	writeTgz(tgz, pluginEntries("dsh-broken", "0.0.1"));
	const manifest = registryManifest("dsh-broken", "0.0.1", tgz);
	const fake = probeDeps({ add: "fail", addOutput: NOENT_OUTPUT });
	const run = await runInstallCli(["dsh-broken@0.0.1", "--install", "--json", "--out", outDir, "--base-home", join(root, "probe-home")], {
		deps: fake.deps,
		extra: { fetchJson: registryJson(manifest), download: downloadTo(tgz, readFileSync(tgz)), sigs: null }
	});
	assertEq(run.code, 1, "仍然 exit 1");
	const cls = run.payload.probe.classification;
	assertEq(cls.matchedBy, "fallback", "降级为通用归类");
	assertEq(cls.degraded, true, "必须标注 degraded");
	assertIncludes(cls.rootCause, "插件构造期", "通用归类也把 ENOENT 归到 plugin-load");
	const evidence = JSON.parse(readFileSync(run.payload.evidenceFile, "utf8"));
	const installCheck = evidence.checks.find((item) => item.id === "install-probe");
	assertIncludes(installCheck.detail, "签名表不可用", "证据 detail 明说签名表不可用");
});

// ---------------------------------------------------------------- 组 5：超时 warn、不产 fail 证据（A4-04）

await check("probe 超时 → warn、code=probe-timeout、不产 fail 证据（A4-04）", async () => {
	const root = tmpRoot("reg-timeout");
	const outDir = join(root, "evidence");
	const tgz = join(root, "dsh-slow-0.0.1.tgz");
	writeTgz(tgz, pluginEntries("dsh-slow", "0.0.1"));
	const manifest = registryManifest("dsh-slow", "0.0.1", tgz);
	const fake = probeDeps({ bootMode: "timedout" });
	const run = await runInstallCli(["dsh-slow@0.0.1", "--install", "--json", "--out", outDir, "--base-home", join(root, "probe-home"), "--timeout", "2"], {
		deps: fake.deps,
		extra: { fetchJson: registryJson(manifest), download: downloadTo(tgz, readFileSync(tgz)) }
	});
	assertEq(run.code, 1, "warn 必须 exit 1");
	assertEq(run.payload.code, PROBE_CODES.timeout, "机读码 probe-timeout");
	assertEq(run.payload.verdict, "warn", "超时结论是 warn（不是 fail）");
	assertEq(run.payload.evidence, null, "超时不算结论：不带证据");
	assertEq(run.payload.evidenceFile, null, "超时不算结论：不落盘");
	assertEq(existsSync(join(outDir, "dsh-slow@0.0.1.json")), false, "磁盘上不得出现 fail 证据");
	assertEq(run.payload.probe.steps.some((step) => step.phase === "boot" && step.ok === false && step.detail.includes("预算")), true, "步骤里写明超预算");
	assertEq(run.payload.probe.cleanup.homeRemoved, true, "超时也要清理临时 home");
	assertEq(fake.portState.released, 1, "超时也要释放端口");
});

// ---------------------------------------------------------------- 组 6：不可用 → warn、不产证据

await check("probe 不可用（无 dsh / spawn ENOENT）→ warn、不产证据、不拒绝", async () => {
	const root = tmpRoot("reg-unavailable");
	const outDir = join(root, "evidence");
	const tgz = join(root, "dsh-x-0.0.1.tgz");
	writeTgz(tgz, pluginEntries("dsh-x", "0.0.1"));
	const manifest = registryManifest("dsh-x", "0.0.1", tgz);
	const fake = probeDeps({ init: "spawn-error" });
	const run = await runInstallCli(["dsh-x@0.0.1", "--install", "--json", "--out", outDir, "--base-home", join(root, "probe-home")], {
		deps: fake.deps,
		extra: { fetchJson: registryJson(manifest), download: downloadTo(tgz, readFileSync(tgz)) }
	});
	assertEq(run.code, 1, "warn 必须 exit 1");
	assertEq(run.payload.code, PROBE_CODES.unavailable, "机读码 probe-unavailable");
	assertEq(run.payload.verdict, "warn", "不可用只 warn");
	assertEq(run.payload.evidence, null, "不可用不产证据");
	assertIncludes(run.payload.probe.reason, "不可用", "原因说明");
});

// ---------------------------------------------------------------- 组 7：收尾清理（A4-03）

await check("probe 收尾：临时 home 删除、端口释放、证据不含绝对路径（A4-03）", async () => {
	const root = tmpRoot("cleanup");
	const outDir = join(root, "evidence");
	const baseHome = join(root, "probe-home");
	const tgz = join(root, "dsh-clean-0.0.1.tgz");
	writeTgz(tgz, pluginEntries("dsh-clean", "0.0.1"));
	const manifest = registryManifest("dsh-clean", "0.0.1", tgz);
	const fake = probeDeps({ port: 34222 });
	const run = await runInstallCli(["dsh-clean@0.0.1", "--install", "--json", "--out", outDir, "--base-home", baseHome], {
		deps: fake.deps,
		extra: { fetchJson: registryJson(manifest), download: downloadTo(tgz, readFileSync(tgz)) }
	});
	assertEq(run.code, 0, "成功路径 exit 0");
	assertEq(run.payload.probe.cleanup.homeRemoved, true, "临时 home 必须删除");
	assertEq(run.payload.probe.cleanup.portReleased, true, "端口必须释放");
	assertEq(fake.portState.released, 1, "release 只调一次（不重复释放）");
	const probeDir = join(baseHome, "probe");
	assertEq(existsSync(probeDir) ? readdirSync(probeDir).length : 0, 0, "baseHome/probe 下不得留任何隔离目录");
	const raw = readFileSync(run.payload.evidenceFile, "utf8");
	assert(!raw.includes(baseHome.replace(/\\/g, "/")), "证据里不得出现 baseHome 绝对路径");
	assert(!/\b[A-Za-z]:[\\/]/.test(raw), "证据里不得出现盘符绝对路径");
	assert(!/\btoken\b/i.test(raw), "证据里不得出现 token 字样");
	assert(!/\bpassword\b/i.test(raw), "证据里不得出现 password 字样");
});

// ---------------------------------------------------------------- 组 8：github 同 ref 同 commit（A4-05a）

await check("github spec：同 ref 两次解析 → 同 commit、钉住 commit 安装（A4-05a）", async () => {
	const root = tmpRoot("github-same");
	const sha = "1".repeat(40);
	const fileA = join(root, "codeload-a.tar.gz");
	const fileB = join(root, "codeload-b.tar.gz");
	const first = await resolveSpecSource({ spec: "github:acme/dsh-gh#main", getJson: githubJson(sha), download: downloadTo(fileA, "tarball-a") });
	const second = await resolveSpecSource({ spec: "github:acme/dsh-gh#main", getJson: githubJson(sha), download: downloadTo(fileB, "tarball-a") });
	assertEq(first.ok, true, "第一次解析成功");
	assertEq(second.ok, true, "第二次解析成功");
	assertEq(first.commit, sha, "commit 钉住");
	assertEq(second.commit, first.commit, "同 ref 两次解析必须得同 commit");
	assertEq(first.installTarget, `github:acme/dsh-gh#${sha}`, "安装目标钉到 commit（不是分支名）");
	assertEq(first.ref, "main", "ref 记录");
	assertEq(first.spec, "github:acme/dsh-gh#main", "spec 保留请求形态");
	assertEq(first.name, "dsh-gh-fixture", "包名来自仓库 package.json");
	assertEq(first.tarballSha512.length, 128, "codeload 件记录 sha512");
});

await check("github spec --install 成功 → 证据只有 probe 两项（源码包不是 npm pack 形态，不跑浅档）", async () => {
	const root = tmpRoot("github-cli");
	const outDir = join(root, "evidence");
	const sha = "2".repeat(40);
	const codeload = join(root, "dsh-gh.tar.gz");
	const fake = probeDeps();
	const run = await runInstallCli(["github:acme/dsh-gh#main", "--install", "--json", "--out", outDir, "--base-home", join(root, "probe-home")], {
		deps: fake.deps,
		extra: { fetchJson: githubJson(sha), download: downloadTo(codeload, "codeload-bytes") }
	});
	assertEq(run.code, 0, "github spec 成功 exit 0");
	assertEq(run.payload.source.kind, "github", "source.kind");
	assertEq(run.payload.source.commit, sha, "source.commit");
	const evidence = JSON.parse(readFileSync(run.payload.evidenceFile, "utf8"));
	assertDeepEq(evidence.checks.map((item) => item.id), ["install-probe", "boot-smoke"], "github 证据只有 probe 两项");
	assertEq(evidence.plugin.name, "dsh-gh-fixture", "包名");
	assertEq(evidence.plugin.version, "0.0.2", "版本");
	assertIncludes(evidence.plugin.spec, "commit", "证据里写明钉住的 commit");
	assertIncludes(evidence.plugin.spec, sha, "证据里带完整 commit");
});

// ---------------------------------------------------------------- 组 9：github 分支前进 → 来源变化提示（A4-05b）

await check("github 分支前进 → 来源已变化提示（A4-05b）", async () => {
	const root = tmpRoot("github-drift");
	const outDir = join(root, "evidence");
	const OLD = "3".repeat(40);
	const NEW = "4".repeat(40);
	const NEWER = "5".repeat(40);
	// 先落一份旧证据（同 name@version，plugin.spec 里钉着旧 commit）
	const oldEvidence = composeEvidence({
		tool: TOOL,
		host: HOST,
		profile: { name: "drydock-probe" },
		plugin: { name: "dsh-gh-fixture", version: "0.0.2", spec: `github:acme/dsh-gh#main (commit ${OLD})`, tarballSha512: null },
		checks: [{ id: "install-probe", ok: true, detail: "旧证据" }],
		verdict: "pass",
		now: new Date(NOW.getTime() - DAY_MS)
	});
	mkdirSync(outDir, { recursive: true });
	writeFileSync(join(outDir, "dsh-gh-fixture@0.0.2.json"), `${JSON.stringify(oldEvidence, null, 2)}\n`, "utf8");
	const fake = probeDeps();
	const first = await runInstallCli(["github:acme/dsh-gh#main", "--install", "--json", "--out", outDir, "--base-home", join(root, "probe-home-1")], {
		deps: fake.deps,
		extra: { fetchJson: githubJson(NEW), download: downloadTo(join(root, "c1.tar.gz"), "c1") }
	});
	assertEq(first.code, 0, "第一次 exit 0");
	assertEq(first.payload.sourceDrift?.changed, true, "检测到来源变化");
	assertEq(first.payload.sourceDrift?.previousCommit, OLD, "旧 commit");
	assertEq(first.payload.sourceDrift?.currentCommit, NEW, "新 commit");
	// 再跑一次（换成人读输出）：分支又前进了 → 提示「来源已变化」
	const secondOut = capture();
	const secondCode = await verifyMain(["github:acme/dsh-gh#main", "--install", "--out", outDir, "--base-home", join(root, "probe-home-2")], {
		out: secondOut,
		err: capture(),
		now: NOW,
		hostFacts: HOST_FACTS,
		table: TABLE_WEB,
		tool: TOOL,
		probeDeps: fake.deps,
		fetchJson: githubJson(NEWER),
		download: downloadTo(join(root, "c2.tar.gz"), "c2")
	});
	assertEq(secondCode, 0, "第二次 exit 0");
	assertIncludes(secondOut.text(), "来源已变化", "人读输出必须提示来源变化");
	assertIncludes(secondOut.text(), NEW.slice(0, 12), "提示里带旧 commit 前缀");
});

// ---------------------------------------------------------------- 组 10：安装门禁 refuse（A4-06）

await check("门禁：probe 失败 → refuse 1 条、码 install-probe-failed、message 带证据路径（A4-06）", async () => {
	const root = tmpRoot("gate-refuse");
	const evidenceDir = join(root, "probe-evidence");
	const probeFn = async () => ({
		ok: false,
		code: PROBE_CODES.failed,
		verdict: "fail",
		phase: "plugin-load",
		reason: "隔离试跑未通过（code=install-probe-failed）",
		classification: { matchedBy: "signature", id: "plugin-load-enoent", phase: "plugin-load", rootCause: "ENOENT", action: "先 3081 /plugins 禁用该插件观察", degraded: false },
		evidence: probeEvidenceOf("dsh-bad", "1.0.0")
	});
	const gate = await probeRefusals("install", [{ name: "dsh-bad", version: "1.0.0" }], {
		probe: true,
		env: {},
		probeFn,
		resolveFn: async () => ({ ok: true, kind: "registry", spec: "dsh-bad@1.0.0", installTarget: "dsh-bad@1.0.0", name: "dsh-bad", version: "1.0.0", tarballSha512: null }),
		evidenceDir,
		writeEvidence: writeProbeEvidence
	});
	assertEq(gate.enabled, true, "显式 probe:true → 启用");
	assertEq(gate.refused.length, 1, "probe 失败必须拒绝 1 条");
	assertEq(gate.refused[0].code, PROBE_CODES.failed, "拒绝码 install-probe-failed");
	assertIncludes(gate.refused[0].message, "dsh-bad@1.0.0", "message 点明目标");
	assertIncludes(gate.refused[0].message, "plugin-load-enoent", "message 带签名 id");
	assertIncludes(gate.refused[0].message, "先 3081 /plugins", "message 带处置");
	assert(typeof gate.refused[0].evidencePath === "string" && gate.refused[0].evidencePath !== null, "evidencePath 必须给出");
	assert(existsSync(gate.refused[0].evidencePath), "证据文件真的落盘了");
	assertIncludes(gate.refused[0].message, gate.refused[0].evidencePath, "message 必须带证据路径");
	assertEq(gate.warnings.length, 0, "拒绝时不再重复 warn");
});

// ---------------------------------------------------------------- 组 11：门禁超时/不可用放行（A4-07）

await check("门禁：probe 超时 → 放行 + warn probe-timeout（A4-07）；不可用 → 放行 + warn", async () => {
	const root = tmpRoot("gate-warn");
	const base = {
		probe: true,
		env: {},
		resolveFn: async () => ({ ok: true, kind: "registry", spec: "dsh-slow@1.0.0", installTarget: "dsh-slow@1.0.0", name: "dsh-slow", version: "1.0.0", tarballSha512: null }),
		evidenceDir: join(root, "ev"),
		writeEvidence: writeProbeEvidence
	};
	const timedOut = await probeRefusals("install", [{ name: "dsh-slow", version: "1.0.0" }], {
		...base,
		probeFn: async () => ({ ok: false, code: PROBE_CODES.timeout, verdict: "warn", phase: "boot", timeoutMs: 90000, reason: "超时", evidence: null })
	});
	assertEq(timedOut.refused.length, 0, "超时绝不拦");
	assertEq(timedOut.warnings.length, 1, "超时要给 warn");
	assertEq(timedOut.warnings[0].code, "probe-timeout", "warn 码 probe-timeout");
	assertIncludes(timedOut.warnings[0].message, "未测完不等于坏包", "warn 文案说明口径");

	const unavailable = await probeRefusals("install", [{ name: "dsh-x", version: "1.0.0" }], {
		...base,
		probeFn: async () => ({ ok: false, code: PROBE_CODES.unavailable, verdict: "warn", phase: "install", reason: "没有 dsh", evidence: null })
	});
	assertEq(unavailable.refused.length, 0, "不可用绝不拦");
	assertEq(unavailable.warnings[0].code, "probe-unavailable", "warn 码 probe-unavailable");

	const unresolved = await probeRefusals("install", [{ name: "dsh-y", version: "1.0.0" }], {
		...base,
		resolveFn: async () => ({ ok: false, code: "spec-unavailable", message: "网络不可达" })
	});
	assertEq(unresolved.refused.length, 0, "解析失败也不拦");
	assertEq(unresolved.warnings[0].code, "probe-unavailable", "解析失败归为不可用");
	assertIncludes(unresolved.warnings[0].message, "按放行处理", "文案说明放行");
});

// ---------------------------------------------------------------- 组 12：门禁默认关 / env 开启

await check("门禁默认关（不读 env 时 probe 不执行）；DSH_DRYDOCK_PROBE=1 才启用", async () => {
	let calls = 0;
	const probeFn = async () => {
		calls += 1;
		return { ok: true, code: PROBE_CODES.ok, verdict: "pass", phase: "done", evidence: null, duplicates: null };
	};
	const resolveFn = async () => ({ ok: true, kind: "registry", spec: "dsh-z@1.0.0", installTarget: "dsh-z@1.0.0", name: "dsh-z", version: "1.0.0" });
	const off = await probeRefusals("install", [{ name: "dsh-z", version: "1.0.0" }], { env: {}, probeFn, resolveFn });
	assertEq(off.enabled, false, "默认关");
	assertEq(off.refused.length, 0, "默认关不拒绝");
	assertEq(off.warnings.length, 0, "默认关不 warn");
	assertEq(calls, 0, "默认关不执行 probe（不花用户时间/网络）");
	const on = await probeRefusals("install", [{ name: "dsh-z", version: "1.0.0" }], { env: { DSH_DRYDOCK_PROBE: "1" }, probeFn, resolveFn });
	assertEq(on.enabled, true, "DSH_DRYDOCK_PROBE=1 → 启用");
	assertEq(calls, 1, "启用后执行一次 probe");
	assertEq(on.results.length, 1, "results 记录一次");
	assertEq(on.refused.length, 0, "通过时放行");
});

// ---------------------------------------------------------------- 组 13：双实例 warn（A4-08）

await check("双实例 fixture（嵌套 cordis 副本）→ duplicate-core warn、列出 copies（A4-08）", async () => {
	const root = tmpRoot("dup");
	const profileDir = join(root, "profiles", "p1");
	const vendored = join(profileDir, "node_modules", "dsh-vendored", "node_modules", "@deepseek-ai", "cordis");
	mkdirSync(vendored, { recursive: true });
	writeFileSync(join(vendored, "package.json"), JSON.stringify({ name: "@deepseek-ai/cordis", version: "0.2.2-rc.5" }, null, 2), "utf8");
	const detected = detectDuplicateCore({ profileDir, packageName: "dsh-vendored" });
	assertEq(detected.verdict, "warn", "有副本必须 warn（不自动删、不 fail）");
	assertEq(detected.packages.includes("@deepseek-ai/cordis"), true, "检测的包清单包含 cordis");
	assertEq(detected.copies.length, 1, "列出 1 个副本");
	assertEq(detected.copies[0].package, "@deepseek-ai/cordis", "副本包名");
	assertEq(detected.copies[0].version, "0.2.2-rc.5", "副本版本");
	assertIncludes(detected.copies[0].path, "dsh-vendored", "副本路径指向插件自己的 node_modules");
	assertEq(detected.duplicates.length, 1, "宿主侧解析不到 → 按重复处理");
	assertIncludes(detected.reason, "Symbol", "原因写明 Symbol 身份错位");
	assertEq(detected.hostRealpath, null, "宿主侧无基准时如实写 null（不编造）");
});

// ---------------------------------------------------------------- 组 14：无副本 pass（A4-09）

await check("正常 link: 插件（无副本）→ 双实例检测 pass（A4-09）", async () => {
	const root = tmpRoot("dup-clean");
	const profileDir = join(root, "profiles", "p2");
	const pluginDir = join(profileDir, "node_modules", "dsh-clean");
	mkdirSync(pluginDir, { recursive: true });
	writeFileSync(join(pluginDir, "package.json"), JSON.stringify({ name: "dsh-clean", version: "1.0.0" }, null, 2), "utf8");
	const detected = detectDuplicateCore({ profileDir, packageName: "dsh-clean" });
	assertEq(detected.verdict, "pass", "无副本 pass（不制造 warn 噪音）");
	assertEq(detected.copies.length, 0, "copies 为空");
	assertEq(detected.duplicates.length, 0, "duplicates 为空");
	assertIncludes(detected.reason, "没有核心包副本", "原因说明");
});

// ---------------------------------------------------------------- 组 15：安全边界文案

await check("安全边界文案一致：--help 与代码注释都写清「不是沙箱」/「不做恶意代码判定」", async () => {
	assertIncludes(SAFETY_NOTE, "以当前用户权限执行第三方插件代码", "SAFETY_NOTE 口径");
	assertIncludes(SAFETY_NOTE, "不是沙箱", "SAFETY_NOTE 明确不是沙箱");
	assertIncludes(SAFETY_NOTE, "恶意代码判定", "SAFETY_NOTE 明确不做恶意代码判定");
	assertIncludes(HELP_TEXT, "不是沙箱", "--help 带「不是沙箱」");
	assertIncludes(HELP_TEXT, "恶意代码判定", "--help 带「恶意代码判定」");
	const helpOut = capture();
	assertEq(verifyMain(["--help"], { out: helpOut, err: capture() }), 0, "--help exit 0");
	assertIncludes(helpOut.text(), "不是沙箱", "实际 --help 输出命中");
	assertIncludes(helpOut.text(), "恶意代码判定", "实际 --help 输出命中恶意代码判定");
	const probeSource = readFileSync(join(ROOT, "lib", "probe.mjs"), "utf8");
	assertIncludes(probeSource, "不是沙箱", "probe.mjs 注释写清安全边界");
	assertIncludes(probeSource, "恶意代码判定", "probe.mjs 注释写清不做恶意代码判定");
});

// ---------------------------------------------------------------- 组 16：本地 tgz --install（浅档 + probe）

await check("本地 tgz --install：浅档 5 项 + probe 2 项 = 7，pass、profile=drydock-probe", async () => {
	const root = tmpRoot("local-install");
	const outDir = join(root, "evidence");
	const tgz = writeTgz(join(root, "dsh-local-0.0.1.tgz"), pluginEntries("dsh-local", "0.0.1"));
	const fake = probeDeps();
	const run = await runInstallCli([tgz, "--install", "--json", "--out", outDir, "--base-home", join(root, "probe-home")], { deps: fake.deps });
	assertEq(run.code, 0, `本地 tgz --install 成功 exit 0（stderr=${run.err.text()}）`);
	const evidence = JSON.parse(readFileSync(run.payload.evidenceFile, "utf8"));
	assertDeepEq(
		evidence.checks.map((item) => item.id),
		["spec-parse", "package-name", "loadable-declaration", "host-requirements", "reproducible", "install-probe", "boot-smoke"],
		"浅档 5 + probe 2"
	);
	assertEq(evidence.verdict, "pass", "结论 pass");
	assertEq(evidence.profile.name, "drydock-probe", "profile 名说明是真跑隔离 profile");
	assertEq(evidence.plugin.spec, "dsh-local-0.0.1.tgz", "spec 只记文件名（不落绝对路径）");
	assertEq(fake.calls.run.length >= 2, true, "至少跑 init + add 两条命令");
	assertEq(fake.calls.boot.length, 1, "启动冒烟只跑一次");
});

// ---------------------------------------------------------------- 组 17：参数/旧语义

await check("参数与旧语义：registry/github 不给 --install 仍 exit 2；非法 --timeout/--port exit 2", async () => {
	const root = tmpRoot("args");
	const tgz = writeTgz(join(root, "dsh-local-0.0.1.tgz"), pluginEntries("dsh-local", "0.0.1"));
	const regErr = capture();
	assertEq(await verifyMain(["dsh-fixture@0.0.1"], { out: capture(), err: regErr, now: NOW, hostFacts: HOST_FACTS, table: TABLE_WEB }), 2, "registry 无 --install exit 2");
	assertIncludes(regErr.text(), "spec-unavailable", "机器码 spec-unavailable");
	assertIncludes(regErr.text(), "T5", "说明安装实测属 T5/A4");
	const ghErr = capture();
	assertEq(await verifyMain(["github:acme/dsh-gh#main"], { out: capture(), err: ghErr, now: NOW, hostFacts: HOST_FACTS, table: TABLE_WEB }), 2, "github 无 --install exit 2");
	assertIncludes(ghErr.text(), "spec-unavailable", "github 也是 spec-unavailable");
	const fake = probeDeps();
	assertEq(await verifyMain([tgz, "--install", "--timeout", "0"], { out: capture(), err: capture(), now: NOW, hostFacts: HOST_FACTS, probeDeps: fake.deps }), 2, "--timeout 0 exit 2");
	assertEq(await verifyMain([tgz, "--install", "--timeout", "abc"], { out: capture(), err: capture(), now: NOW, hostFacts: HOST_FACTS, probeDeps: fake.deps }), 2, "--timeout 非数字 exit 2");
	assertEq(await verifyMain([tgz, "--install", "--port", "3080"], { out: capture(), err: capture(), now: NOW, hostFacts: HOST_FACTS, probeDeps: fake.deps }), 2, "--port 3080 禁用");
	assertEq(await verifyMain([tgz, "--install", "--port", "abc"], { out: capture(), err: capture(), now: NOW, hostFacts: HOST_FACTS, probeDeps: fake.deps }), 2, "--port 非整数 exit 2");
	assertEq(await verifyMain([join(root, "nope-0.0.1.tgz")], { out: capture(), err: capture(), now: NOW, hostFacts: HOST_FACTS }), 2, "不存在的 tgz exit 2");
	assertEq(await verifyMain(["--bogus", tgz], { out: capture(), err: capture(), now: NOW, hostFacts: HOST_FACTS }), 2, "未知参数 exit 2");
	assertEq(await verifyMain(["--help"], { out: capture(), err: capture() }), 0, "--help exit 0");
});

// ---------------------------------------------------------------- 组 18：失败证据也不泄露

await check("失败证据泄露扫描：不含家目录/绝对路径/凭据（失败时也守口径）", async () => {
	const root = tmpRoot("leak");
	const outDir = join(root, "evidence");
	const tgz = join(root, "dsh-broken-0.0.1.tgz");
	writeTgz(tgz, pluginEntries("dsh-broken", "0.0.1"));
	const manifest = registryManifest("dsh-broken", "0.0.1", tgz);
	const fake = probeDeps({ add: "fail", addOutput: `${NOENT_OUTPUT}\ntoken=super-secret-value\nC:\\Users\\someone\\AppData\\Local\\x` });
	const run = await runInstallCli(["dsh-broken@0.0.1", "--install", "--json", "--out", outDir, "--base-home", join(root, "probe-home")], {
		deps: fake.deps,
		extra: { fetchJson: registryJson(manifest), download: downloadTo(tgz, readFileSync(tgz)), sigs: SIGS }
	});
	assertEq(run.code, 1, "失败 exit 1");
	const raw = readFileSync(run.payload.evidenceFile, "utf8");
	for (const pattern of [/C:\\Users\\/i, /AppData[\\/]/i, /\b[A-Za-z]:[\\/]/, /\btoken\b/i, /\bBearer\b/, /\bpassword\b/i, /\bapi[_-]?key\b/i]) {
		assert(!pattern.test(raw), `证据命中泄露模式 ${pattern}`);
	}
	assert(!raw.includes(root.replace(/\\/g, "/")), "证据不得出现临时目录绝对路径");
});

// ---------------------------------------------------------------- 汇总

try {
	for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true });
} catch {
	/* 临时目录清理失败不影响结论 */
}

const failed = results.filter((item) => item.ok !== true);
for (const item of results) {
	if (item.ok === true) console.log(`OK: ${item.name}`);
	else console.error(`FAIL: ${item.name}\n   ${item.detail}`);
}
if (failed.length > 0) {
	console.error(`\nRESULT: FAIL — A4 安装实测：${failed.length} 组失败 / ${results.length} 组`);
	process.exit(1);
}
console.log(`\nRESULT: PASS — A4 安装实测（${results.length} 组断言全部通过）`);
process.exit(0);
