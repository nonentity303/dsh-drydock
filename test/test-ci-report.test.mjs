// test-ci-report.test.mjs — tools/dev/ci-report.mjs（CI smoke evidence 汇总报告）自测。
// 用法: node test/test-ci-report.test.mjs      （退出码 0 = 全绿；1 = 有失败）
//
// 覆盖：
//  - 失败归类：categorizeFailure 对 dsh-auth-contract / entry-missing / policy-not-local / install-failed /
//    version-mismatch / lifecycle / tgz-input / runtime-missing / other 与 evidence 自带 category 的优先级；
//  - 排序：平台（Windows → macOS → Linux）→ DSH → drydock → Node；
//  - 矩阵行：环境 / DSH / Node / drydock / 结果 / PFS / 失败 id+名称 / 证据文件；Lane 列（有 lane 时）；
//  - 失败归类与建议、失败详情、无效 JSON（invalid，非静默 drop）、非 evidence JSON（ignored 计数+列表）；
//  - 有效 evidence 为空 / 目录不存在 / 只有 ignored / 只有 invalid → 非 0 且报告写明；
//  - 全 PASS 时 exit 0；GITHUB_STEP_SUMMARY 追加（保留已有内容、不覆盖），且 --out 不落空；
//  - --strict 对 FAIL evidence 才改变退出码；参数用法错误 exit 2；--help exit 0；
//  - 真实子进程调用 CLI（node tools/dev/ci-report.mjs ...）确认入口守卫有效。
//
// 红线：临时目录用 os.tmpdir() + mkdtempSync，结束清理；不写仓库根；不联网。

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CATEGORY_INFO, categorizeFailure, compareVersions, main } from "../tools/dev/ci-report.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPORT_SCRIPT = join(REPO_ROOT, "tools", "dev", "ci-report.mjs");
const ROOT = mkdtempSync(join(tmpdir(), "drydock-ci-report-"));

let passed = 0;
let failed = 0;
function assert(condition, name) {
	if (condition) { passed++; return; }
	failed++;
	console.error("FAIL  " + name);
}
function assertEq(actual, expected, name) {
	if (actual === expected) { passed++; return; }
	failed++;
	console.error("FAIL  " + name + " — expected " + JSON.stringify(expected) + ", got " + JSON.stringify(actual));
}
function capture() {
	let text = "";
	return { write: (chunk) => { text += String(chunk); }, text: () => text };
}

// ---------------------------------------------------------------- fixtures

function makeEvidence(overrides = {}) {
	const checks = overrides.checks !== undefined ? overrides.checks : [{ id: "tgz-exists", status: "pass", name: "tgz exists", detail: "" }];
	const failures = overrides.failures !== undefined ? overrides.failures : [];
	const rest = { ...overrides };
	delete rest.checks;
	delete rest.failures;
	return {
		schema: "drydock-engine-smoke/1",
		generatedAt: "2026-12-25T00:00:00.000Z",
		result: failures.length > 0 ? "fail" : "pass",
		platform: { os: "win32", release: "10.0.19045", arch: "x64" },
		node: "v24.22.3",
		dshVersion: "0.3.0-rc.5",
		drydockVersion: "1.3.1-rc.1",
		tgz: { path: "dsh-drydock-1.3.1-rc.1.tgz", sha256: "0".repeat(64), bytes: 1 },
		profile: "web",
		port: 33080,
		checks,
		failures,
		...rest
	};
}

function writeEvidence(dir, rel, obj) {
	const file = join(dir, ...rel.split("/"));
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, typeof obj === "string" ? obj : JSON.stringify(obj, null, 2), "utf8");
	return file;
}

function runReport(args, opts = {}) {
	const out = capture();
	const err = capture();
	const code = main(args, { stdout: out.write, stderr: err.write, env: opts.env || {}, now: new Date("2026-12-25T12:00:00.000Z") });
	return { code, out: out.text(), err: err.text() };
}

function section(markdown, heading) {
	const start = markdown.indexOf("## " + heading);
	if (start === -1) return "";
	const next = markdown.indexOf("\n## ", start + 3);
	return next === -1 ? markdown.slice(start) : markdown.slice(start, next);
}

// ---------------------------------------------------------------- 1) 失败归类

{
	const cases = [
		[{ id: "entry-plugins-unauth", name: "GET /plugins-launcher (no token) -> 401 + generic unauthorized" }, "dsh-auth-contract"],
		[{ id: "login-token-exchange", name: "token login issues an auth cookie" }, "dsh-auth-contract"],
		[{ id: "entry-rescue-unauth", name: "GET /rescue (no token) -> 401 + drydock zh text" }, "dsh-auth-contract"],
		[{ id: "rpc-policy-status", name: "RPC pluginManagerPro/policyStatus -> ok, form=web, adapter=official-web, mode=local" }, "policy-not-local"],
		[{ id: "rpc-list", name: "RPC pluginManagerPro/list -> ok" }, "policy-not-local"],
		[{ id: "entry-client-js", name: "GET drydock client.js -> 200 JavaScript" }, "entry-missing"],
		[{ id: "home-token-marker", name: "GET / with token -> 200 + contains dsh-drydock/client.js" }, "entry-missing"],
		[{ id: "entry-nope-404", name: "GET /nope-xyz -> 404" }, "entry-missing"],
		[{ id: "entry-rescue-auth", name: "GET /rescue (with cookie) -> 200 HTML" }, "entry-missing"],
		[{ id: "plugin-add", name: "dsh plugin add (exit 1)" }, "install-failed"],
		[{ id: "profile-init", name: "initialize profile from web template" }, "install-failed"],
		[{ id: "installed-version-matches", name: "installed version matches tgz" }, "version-mismatch"],
		[{ id: "dsh-expected-version", name: "DSH version matches --expected-dsh" }, "version-mismatch"],
		[{ id: "tgz-exists", name: "tgz exists and is a file" }, "tgz-input"],
		[{ id: "dsh-cli-resolved", name: "locate DSH CLI" }, "runtime-missing"],
		[{ id: "engine-ready", name: "engine ready within 180s" }, "lifecycle"],
		[{ id: "port-released", name: "port 33080 is free after cleanup" }, "lifecycle"],
		[{ id: "usage", name: "valid command line / options" }, "usage"],
		[{ id: "unexpected-error", name: "unexpected error" }, "unexpected"],
		[{ id: "mystery", name: "something nobody classified" }, "other"]
	];
	for (const [failure, expected] of cases) {
		assertEq(categorizeFailure(failure), expected, "categorizeFailure(" + failure.id + ") -> " + expected);
	}
	assertEq(categorizeFailure({ id: "x", name: "y", category: "custom-cat" }), "custom-cat", "explicit evidence category wins");
	assertEq(categorizeFailure({ id: "entry-client-js", name: "GET drydock client.js", category: "other" }), "entry-missing", "category 'other' falls back to id/name inference");
	for (const category of ["dsh-auth-contract", "entry-missing", "policy-not-local", "install-failed", "version-mismatch", "tgz-input", "runtime-missing", "lifecycle", "usage", "unexpected", "other"]) {
		assert(CATEGORY_INFO[category] && typeof CATEGORY_INFO[category].hint === "string" && CATEGORY_INFO[category].hint.length > 10, "CATEGORY_INFO has a hint for " + category);
	}
}

// ---------------------------------------------------------------- 2) 版本比较

{
	assert(compareVersions("0.2.2-rc.5", "0.3.0-rc.4") < 0, "0.2.2-rc.5 < 0.3.0-rc.4");
	assert(compareVersions("0.3.0-rc.4", "0.3.0-rc.5") < 0, "0.3.0-rc.4 < 0.3.0-rc.5");
	assert(compareVersions("0.3.0-rc.5", "0.3.0") < 0, "prerelease < release");
	assertEq(compareVersions("v24.22.3", "24.22.3"), 0, "v-prefix ignored");
	assert(compareVersions("v22.12.0", "v24.22.3") < 0, "node version order");
}

// ---------------------------------------------------------------- 3) 混合场景：排序 / 失败归类 / invalid / ignored

{
	const dir = join(ROOT, "case-mixed");
	writeEvidence(dir, "win-02.json", makeEvidence({
		platform: { os: "win32", release: "10.0.19045", arch: "x64" },
		dshVersion: "0.2.2-rc.5", node: "v24.22.3", lane: "windows|0.2.2-rc.5", profile: "ci-win02",
		checks: [{ id: "tgz-exists", status: "pass", name: "tgz exists", detail: "" }, { id: "entry-plugins-auth", status: "skip", name: "with cookie", detail: "legacy" }]
	}));
	writeEvidence(dir, "win-03.json", makeEvidence({
		dshVersion: "0.3.0-rc.5", node: "v24.22.3", lane: "windows|0.3.0-rc.5", profile: "web"
	}));
	writeEvidence(dir, "nested/linux.json", makeEvidence({
		platform: { os: "linux", release: "6.8.0", arch: "x64" }, dshVersion: "0.3.0-rc.5", node: "v24.22.3",
		lane: "ubuntu|0.3.0-rc.5", profile: "web", result: "fail",
		checks: [
			{ id: "entry-client-js", status: "fail", name: "GET drydock client.js -> 200 JavaScript", detail: "status=404" },
			{ id: "entry-plugins-unauth", status: "fail", name: "GET /plugins-launcher (no token) -> 401 + generic unauthorized", detail: "status=500|bad" },
			{ id: "engine-ready", status: "pass", name: "engine ready", detail: "" }
		],
		failures: [
			{ id: "entry-client-js", name: "GET drydock client.js -> 200 JavaScript", detail: "status=404", category: "entry-missing" },
			{ id: "entry-plugins-unauth", name: "GET /plugins-launcher (no token) -> 401 + generic unauthorized", detail: "status=500|bad", category: "dsh-auth-contract" }
		]
	}));
	writeEvidence(dir, "darwin.json", makeEvidence({
		platform: { os: "darwin", release: "24.6.0", arch: "arm64" }, dshVersion: "0.3.0-rc.4", node: "v26.15.0",
		lane: "macos-26|0.3.0-rc.4", profile: "web", result: "fail",
		checks: [{ id: "rpc-policy-status", status: "fail", name: "RPC pluginManagerPro/policyStatus -> ok", detail: "mode=read-only" }],
		failures: [{ id: "rpc-policy-status", name: "RPC pluginManagerPro/policyStatus -> ok", detail: "form=unknown adapter=safe mode=read-only probe.phase=unknown" }]
	}));
	writeEvidence(dir, "extra/not-evidence.json", { schema: "someone-else/1", hello: "world" });
	writeEvidence(dir, "extra/plain.json", { hello: "no schema" });
	writeEvidence(dir, "broken/bad.json", "{ this is not json ");
	writeEvidence(dir, "empty/empty-evidence.json", makeEvidence({ checks: [], failures: [] }));

	const outFile = join(dir, "report.md");
	const result = runReport(["--dir", dir, "--out", outFile, "--title", "矩阵测试报告"]);
	assertEq(result.code, 1, "mixed case exit 1 (invalid evidence present)");
	assert(existsSync(outFile), "report written");
	const md = readFileSync(outFile, "utf8");
	assert(md.startsWith("# 矩阵测试报告"), "title used");
	assert(md.includes("❌ 存在失败，且证据不完整"), "global verdict is loud about both failures and invalid evidence");
	assert(md.includes("| 有效 evidence | 4 |"), "4 valid evidence");
	assert(md.includes("| PASS | 2 |"), "2 pass evidence");
	assert(md.includes("| FAIL | 2 |"), "2 fail evidence");
	assert(md.includes("| invalid（坏 JSON / 空证据 / 结构不完整） | 2 |"), "2 invalid evidence");
	assert(md.includes("ignored（schema 不匹配的非 evidence JSON） | 2 |"), "2 ignored non-evidence JSON");
	assert(md.includes("`broken/bad.json`"), "invalid JSON listed by path");
	assert(md.includes("JSON 解析失败"), "invalid JSON reason shown");
	assert(md.includes("`empty/empty-evidence.json`"), "empty evidence (checks=[]) counted invalid and listed");
	assert(md.includes("checks 为空"), "empty evidence reason shown");
	assert(md.includes("`extra/not-evidence.json`") && md.includes("`extra/plain.json`"), "ignored files listed");
	assert(md.includes("schema=someone-else/1"), "ignored schema shown");

	// 排序：平台 Windows → macOS → Linux；同平台 DSH 升序
	const matrix = section(md, "证据矩阵");
	assert(matrix.length > 0, "matrix section exists");
	const iWin = matrix.indexOf("Windows x64");
	const iMac = matrix.indexOf("macOS arm64");
	const iLinux = matrix.indexOf("Linux x64");
	assert(iWin > 0 && iMac > iWin && iLinux > iMac, "platform order Windows -> macOS -> Linux");
	const iWin02 = matrix.indexOf("0.2.2-rc.5");
	const iWin03 = matrix.indexOf("0.3.0-rc.5");
	assert(iWin02 > 0 && iWin03 > iWin02, "DSH versions ascending inside same platform");
	assert(matrix.includes("| Lane |"), "Lane column present when any evidence has lane");
	assert(matrix.includes("windows\\|0.2.2-rc.5") || matrix.includes("windows|0.2.2-rc.5"), "lane value shown (pipes escaped or raw handled)");
	assert(matrix.includes("`entry-client-js` GET drydock client.js -&gt; 200 JavaScript"), "failure id + name in matrix row");
	assert(matrix.includes("`rpc-policy-status`"), "second failure id in matrix row");
	assert(matrix.includes("✅ PASS") && matrix.includes("❌ FAIL"), "PASS/FAIL cells shown");
	assert(matrix.includes("2 / 0 / 0") || matrix.includes("1 / 0 / 1"), "P/F/S counts shown");
	assert(matrix.includes("`win-02.json`") && matrix.includes("`nested/linux.json`"), "evidence files shown (relative posix paths)");
	assert(matrix.includes("Windows x64<br>10.0.19045"), "environment cell shows arch + release");

	// 失败归类
	const grouping = section(md, "失败归类与排查建议");
	assert(grouping.includes("`dsh-auth-contract`"), "grouped dsh-auth-contract");
	assert(grouping.includes("`entry-missing`"), "grouped entry-missing");
	assert(grouping.includes("`policy-not-local`"), "grouped policy-not-local");
	assert(grouping.includes("| `dsh-auth-contract`（DSH 认证契约） | 1 |"), "category count for dsh-auth-contract");
	assert(grouping.includes("`entry-plugins-unauth` ×1"), "typical failure id listed");
	assert(grouping.includes("macOS arm64 · DSH 0.3.0-rc.4"), "group env includes platform + DSH version");
	assert(grouping.includes("web") || grouping.includes("本地 web"), "hint text included");

	// 失败详情
	const detail = section(md, "失败详情");
	assert(detail.includes("`nested/linux.json`"), "failure detail references linux evidence");
	assert(detail.includes("status=404"), "failure detail includes detail text");
	assert(detail.includes("status=500\\|bad"), "pipes in detail escaped for table/list safety");

	// stdout / stderr
	assert(result.out.includes("ci-report: evidence=4 pass=2 fail=2 invalid=2 ignored=2"), "stdout summary counts");
	assert(result.err.includes("invalid evidence"), "stderr warns about invalid evidence");
	assert(result.out.includes("GITHUB_STEP_SUMMARY") === false, "no step summary mention when env not set");
}

// ---------------------------------------------------------------- 4) 全 PASS + GITHUB_STEP_SUMMARY 追加 + out 父目录自动创建

{
	const dir = join(ROOT, "case-pass");
	writeEvidence(dir, "a/win.json", makeEvidence({ dshVersion: "0.3.0-rc.5", lane: "windows|rc.5", profile: "web" }));
	writeEvidence(dir, "b/linux.json", makeEvidence({ platform: { os: "linux", release: "6.8.0", arch: "x64" }, dshVersion: "0.3.0-rc.5", node: "v24.22.3", lane: "ubuntu|rc.5", profile: "web" }));
	writeEvidence(dir, "c/darwin.json", makeEvidence({ platform: { os: "darwin", release: "24.6.0", arch: "arm64" }, dshVersion: "0.3.0-rc.5", node: "v26.15.0", lane: "macos|rc.5", profile: "web" }));

	const outFile = join(dir, "deep", "nested", "report.md");
	const summaryFile = join(dir, "step-summary.md");
	writeFileSync(summaryFile, "PRE-EXISTING LINE", "utf8");

	const result = runReport(["--dir", dir, "--out", outFile], { env: { GITHUB_STEP_SUMMARY: summaryFile } });
	assertEq(result.code, 0, "all-pass report exits 0");
	assert(existsSync(outFile), "out parent directories auto-created and report written");
	const md = readFileSync(outFile, "utf8");
	assert(md.includes("✅ 全部通过"), "global verdict all pass");
	assert(!md.includes("## 失败详情"), "no failure detail section when all pass");
	assert(!md.includes("## 失败归类"), "no failure grouping when all pass");
	assert(result.out.includes("(+ GITHUB_STEP_SUMMARY)"), "stdout notes step summary appended");

	const summary = readFileSync(summaryFile, "utf8");
	assert(summary.startsWith("PRE-EXISTING LINE\n"), "GITHUB_STEP_SUMMARY existing content preserved (not overwritten)");
	assertEq(summary, "PRE-EXISTING LINE\n" + md, "GITHUB_STEP_SUMMARY gets exactly the same Markdown appended");
	assert(result.out.includes("evidence=3 pass=3 fail=0 invalid=0 ignored=0"), "stdout counts for pass case");
}

// ---------------------------------------------------------------- 5) --strict：只汇总时 exit 0，strict 时 FAIL evidence -> exit 1

{
	const dir = join(ROOT, "case-strict");
	writeEvidence(dir, "fail.json", makeEvidence({
		result: "fail",
		checks: [{ id: "entry-rescue-auth", status: "fail", name: "GET /rescue (with cookie) -> 200 HTML", detail: "status=404" }],
		failures: [{ id: "entry-rescue-auth", name: "GET /rescue (with cookie) -> 200 HTML", detail: "status=404", category: "entry-missing" }]
	}));
	const out1 = join(dir, "report-default.md");
	const r1 = runReport(["--dir", dir, "--out", out1]);
	assertEq(r1.code, 0, "valid FAIL evidence: default report exits 0 (does not replace job gates)");
	const md1 = readFileSync(out1, "utf8");
	assert(md1.includes("❌ 存在失败（1 份 FAIL）"), "FAIL evidence makes verdict loud even though exit is 0");
	const out2 = join(dir, "report-strict.md");
	const r2 = runReport(["--dir", dir, "--out", out2, "--strict"]);
	assertEq(r2.code, 1, "--strict turns FAIL evidence into exit 1");
	assert(existsSync(out2), "--strict still writes the report");
}

// ---------------------------------------------------------------- 6) 无证据 / 目录缺失 / 只有 ignored / 只有 invalid

{
	const emptyDir = join(ROOT, "case-empty");
	mkdirSync(emptyDir, { recursive: true });
	const outEmpty = join(emptyDir, "report.md");
	const rEmpty = runReport(["--dir", emptyDir, "--out", outEmpty]);
	assertEq(rEmpty.code, 1, "empty dir exit 1");
	assert(rEmpty.err.includes("no evidence"), "empty dir explains no evidence on stderr");
	const mdEmpty = readFileSync(outEmpty, "utf8");
	assert(mdEmpty.includes("❌ 没有有效证据"), "empty dir report has loud no-evidence verdict");
	assert(mdEmpty.includes("没有找到任何 schema"), "empty dir report explains why");

	const missingDir = join(ROOT, "case-does-not-exist");
	const outMissing = join(ROOT, "report-missing.md");
	const rMissing = runReport(["--dir", missingDir, "--out", outMissing]);
	assertEq(rMissing.code, 1, "missing dir exit 1");
	assert(rMissing.err.includes("missing or not a directory"), "missing dir stderr message");
	const mdMissing = readFileSync(outMissing, "utf8");
	assert(mdMissing.includes("❌ 没有有效证据") && mdMissing.includes("证据目录不存在或不是目录"), "missing dir report explains");

	const ignoredDir = join(ROOT, "case-only-ignored");
	writeEvidence(ignoredDir, "only.json", { schema: "other/1" });
	const outIgnored = join(ignoredDir, "report.md");
	const rIgnored = runReport(["--dir", ignoredDir, "--out", outIgnored]);
	assertEq(rIgnored.code, 1, "only ignored JSON -> no evidence -> exit 1");
	assert(rIgnored.out.includes("ignored=1"), "ignored counted in stdout");
	const mdIgnored = readFileSync(outIgnored, "utf8");
	assert(mdIgnored.includes("ignored（非 evidence 的 .json）：1"), "ignored listed in report");
	assert(mdIgnored.includes("`only.json`"), "ignored file name shown");

	const invalidDir = join(ROOT, "case-only-invalid");
	writeEvidence(invalidDir, "bad.json", "not json at all");
	const outInvalid = join(invalidDir, "report.md");
	const rInvalid = runReport(["--dir", invalidDir, "--out", outInvalid]);
	assertEq(rInvalid.code, 1, "only invalid JSON -> exit 1");
	const mdInvalid = readFileSync(outInvalid, "utf8");
	assert(mdInvalid.includes("invalid：1") && mdInvalid.includes("`bad.json`"), "invalid counted and listed");
}

// ---------------------------------------------------------------- 7) 用法错误 / --help

{
	const out = join(ROOT, "usage.md");
	const r1 = runReport(["--out", out]);
	assertEq(r1.code, 2, "missing --dir -> exit 2");
	assert(r1.err.includes("--dir and --out are required"), "usage error explains required args");
	const r2 = runReport(["--dir", ROOT, "--out", out, "--bogus"]);
	assertEq(r2.code, 2, "unknown arg -> exit 2");
	assert(r2.err.includes("unknown argument: --bogus"), "unknown arg named");
	const r3 = runReport(["--help"]);
	assertEq(r3.code, 0, "--help -> exit 0");
	assert(r3.out.includes("usage: node tools/dev/ci-report.mjs"), "help text printed");
	assert(r3.out.includes("GITHUB_STEP_SUMMARY"), "help documents step summary");
	const r4 = runReport(["--dir"]);
	assertEq(r4.code, 2, "missing value -> exit 2");
}

// ---------------------------------------------------------------- 8) 真实子进程入口

{
	const dir = join(ROOT, "case-pass");
	const cliOut = join(ROOT, "cli-report.md");
	const env = { ...process.env, GITHUB_STEP_SUMMARY: "" };
	const r = spawnSync(process.execPath, [REPORT_SCRIPT, "--dir", dir, "--out", cliOut, "--title", "CLI 入口"], { encoding: "utf8", env, cwd: REPO_ROOT, timeout: 60000 });
	assertEq(r.status, 0, "CLI subprocess all-pass exits 0");
	assert(existsSync(cliOut), "CLI subprocess writes report");
	if (existsSync(cliOut)) {
		const md = readFileSync(cliOut, "utf8");
		assert(md.startsWith("# CLI 入口") && md.includes("✅ 全部通过"), "CLI report content");
	}
	assert(String(r.stdout || "").includes("evidence=3 pass=3 fail=0"), "CLI stdout summary");

	const emptyDir = join(ROOT, "case-empty");
	const r2 = spawnSync(process.execPath, [REPORT_SCRIPT, "--dir", emptyDir, "--out", join(ROOT, "cli-empty.md")], { encoding: "utf8", env, cwd: REPO_ROOT, timeout: 60000 });
	assertEq(r2.status, 1, "CLI subprocess empty dir exits 1");
	assert(String(r2.stderr || "").includes("no evidence"), "CLI subprocess stderr for empty dir");
}

// ---------------------------------------------------------------- 汇总 / 清理

try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* 临时目录清理失败不影响结论 */ }

if (failed > 0) {
	console.error("\nRESULT: FAIL — ci-report： " + failed + " 项失败 / " + (passed + failed) + " 项断言");
	process.exit(1);
}
console.log("\nRESULT: PASS — ci-report（" + passed + " 项断言全部通过）");
process.exit(0);
