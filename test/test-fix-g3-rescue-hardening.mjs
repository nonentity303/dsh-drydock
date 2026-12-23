#!/usr/bin/env node
/**
 * test-fix-g3-rescue-hardening.mjs — 1.2.5 G3/task-13 回归：
 *   A-02：3082 救援页 HTTP 头 CSP 改为每请求随机 nonce（无 script-src 'unsafe-inline'），
 *         与页面 `<meta>` CSP 同一策略；非 HTML 响应（API/421/401/403）改为静态严格 CSP。
 *   A-04：/api/status 不回 profile 绝对路径（`"<profile>"` + profileName），/api/verify 的
 *         issues[].reason 本机绝对路径脱敏为占位符；HTML 页面仍保留真实路径（C-03 需要）。
 *   C-03：备份恢复脚本信任 pin 的本机 CLI（--trust-backup / --untrust-backup / --list-backup-trust），
 *         不启动服务；未 pin / 哈希不符 /.bat 一律拒绝。
 *
 * 隔离要求：临时 profile + 临时 DSH_HOME + 随机空闲端口 + 临时备份目录；结束杀子进程并清理。
 * 子进程一律 `stdio: "ignore"`（沙箱不允许管道 stdio → spawn EPERM；断言走退出码与文件/HTTP 结果）。
 * 用法：node test/test-fix-g3-rescue-hardening.mjs
 * 退出码：0 = 全绿；1 = 有 FAIL。
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	HELP_TEXT, RESCUE_API_CSP, launchBackupRestore, listBackupRestoreTrust, rescuePageCsp, rescuePageHtml,
	trustBackupRestoreScript, untrustBackupRestoreScript
} from "../bin/rescue-daemon.mjs";
import { verifyProfile } from "../lib/preflight.mjs";

const HERE = join(dirname(fileURLToPath(import.meta.url)), "..");
const DAEMON = join(HERE, "bin", "rescue-daemon.mjs");

const failures = [];
let checks = 0;
const ok = (name, cond, detail = "") => {
	checks++;
	if (cond) { console.log(`[OK  ] ${name}${detail ? ` — ${detail}` : ""}`); return; }
	failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
	console.error(`[FAIL] ${name}${detail ? ` — ${detail}` : ""}`);
};
const envSkip = (name, reason) => {
	checks++;
	console.log(`[SKIP env] ${name} — ${reason}`);
};
/** CLI 退出码断言；沙箱 spawn EPERM（环境限制）记 SKIP 而非 FAIL（交 lead 提权复跑）。 */
const expectCliExit = (name, result, expected) => {
	if (result?.skip) { envSkip(name, `spawn ${result.skip}（沙箱限制，需提权/沙箱外复跑）`); return; }
	ok(name, result?.status === expected, JSON.stringify(result));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolvePort, reject) => {
	const srv = createServer();
	srv.on("error", reject);
	srv.listen(0, "127.0.0.1", () => { const { port } = srv.address(); srv.close(() => resolvePort(port)); });
});
function httpGet(port, { path = "/", headers = {} } = {}) {
	return new Promise((resolve, reject) => {
		const req = request({ host: "127.0.0.1", port, method: "GET", path, headers: { host: `127.0.0.1:${port}`, ...headers }, timeout: 5000 }, (res) => {
			let body = "";
			res.setEncoding("utf8");
			res.on("data", (c) => { body += c; });
			res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
		});
		req.on("timeout", () => req.destroy(new Error("timeout")));
		req.on("error", reject);
		req.end();
	});
}
/** 启动 CLI 子进程并只取退出码（stdio: "ignore" 避开沙箱管道 EPERM）。 */
function runCli(argvArgs, envVars) {
	return new Promise((resolve) => {
		let done = false;
		const finish = (result) => { if (!done) { done = true; resolve(result); } };
		let child;
		try {
			child = spawn(process.execPath, [DAEMON, ...argvArgs], { env: envVars, stdio: "ignore", windowsHide: true });
		} catch (error) {
			finish({ status: null, error: error?.code || String(error) });
			return;
		}
		child.on("error", (error) => finish(error?.code === "EPERM" ? { status: null, skip: "EPERM" } : { status: null, error: error?.code || String(error) }));
		child.on("exit", (code, signal) => finish({ status: code, signal }));
		setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* 已退出 */ } finish({ status: null, timeout: true }); }, 20000);
	});
}

const tempRoot = mkdtempSync(join(tmpdir(), "pm-g3-hardening-"));
const profileDir = join(tempRoot, "profile");
const dshHome = join(tempRoot, "dsh-home");
const backupDir = join(tempRoot, "backup");
const workDir = join(tempRoot, "work");
mkdirSync(profileDir, { recursive: true });
mkdirSync(join(dshHome, "profiles"), { recursive: true });
mkdirSync(backupDir, { recursive: true });
mkdirSync(workDir, { recursive: true });
const env = { ...process.env, DSH_HOME: dshHome, DSH_ENGINE_PORT: String(await freePort()), DSH_LAUNCHER_PORT: String(await freePort()) };

// ---------------------------------------------------------------- 1. A-02 函数级：CSP 策略一致
console.log("== 1. A-02：页面 CSP / <meta> CSP 同一 nonce，非 HTML 静态严格 CSP ==");
{
	const expectedApi = "default-src 'none'; script-src 'none'; style-src 'none'; img-src 'none'; connect-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
	ok("非 HTML 静态 CSP 精确值", RESCUE_API_CSP === expectedApi, RESCUE_API_CSP);
	const nonce = "fixedNonceForTest_1234567890";
	const csp = rescuePageCsp(nonce);
	ok("页面 CSP 用 nonce 且不含 script-src 'unsafe-inline'", csp.includes(`script-src 'nonce-${nonce}'`) && !csp.includes("script-src 'unsafe-inline'"), csp);
	const html = rescuePageHtml({ apiPrefix: "/rescue", enginePort: 3180, token: "t", nonce });
	ok("rescuePageHtml 的 <meta> CSP 与 rescuePageCsp(nonce) 完全一致", html.includes(`<meta http-equiv="Content-Security-Policy" content="${csp}">`));
	const html2 = rescuePageHtml({ apiPrefix: "/rescue", enginePort: 3180, token: "t" });
	const n2 = (html2.match(/script-src 'nonce-([^']+)'/) || [])[1] || "";
	ok("未传 nonce 时每次随机生成（≥16 字符）", n2.length >= 16 && n2 !== nonce);
}

// ---------------------------------------------------------------- 2. 起 3082 隔离实例：头 + 脱敏
console.log("== 2. A-02/A-04：隔离 rescue-daemon 实测（随机端口，不碰 3082） ==");
let child = null;
try {
	const port = await freePort();
	let spawnError = null;
	try {
		child = spawn(process.execPath, [
			DAEMON, "--profile", profileDir, "--port", String(port),
			"--dsh", "definitely-not-a-real-dsh-binary", "--cwd", workDir
		], { env, stdio: "ignore", windowsHide: true });
		child.on("error", (error) => { spawnError = error?.code || String(error); });
	} catch (error) {
		spawnError = error?.code || String(error);
	}
	const deadline = Date.now() + 15000;
	let up = false;
	while (child && Date.now() < deadline) {
		if (spawnError || child.exitCode !== null) break;
		try { const r = await httpGet(port, { path: "/api/status" }); if (r.status === 200) { up = true; break; } } catch { /* 未就绪 */ }
		await sleep(80);
	}
	if (spawnError === "EPERM") {
		envSkip("隔离 rescue-daemon 实测（A-02/A-04 HTTP）", "spawn EPERM（沙箱限制，需提权/沙箱外复跑）");
	} else {
		ok("隔离 rescue-daemon 已就绪", up, up ? `port=${port}` : `端口未就绪/子进程提前退出${spawnError ? `（${spawnError}）` : ""}`);
	}
	if (up) {
		// 2a) 页面：HTTP 头 CSP 是 nonce 策略，与 <meta>、<script nonce> 一致
		const page = await httpGet(port, { path: "/" });
		ok("GET / → 200 HTML", page.status === 200 && String(page.headers["content-type"]).includes("text/html"));
		const pageCsp = String(page.headers["content-security-policy"] ?? "");
		const m = pageCsp.match(/^default-src 'none'; script-src 'nonce-([A-Za-z0-9+/=]{16,})'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; require-trusted-types-for 'script'$/);
		ok("页面 HTTP 头 CSP = nonce 策略（无 script-src 'unsafe-inline'）", Boolean(m), pageCsp);
		if (m) {
			const meta = page.body.match(/<meta http-equiv="Content-Security-Policy" content="([^"]*)">/)?.[1] ?? "";
			ok("<meta> CSP 与 HTTP 头 CSP 完全一致", meta === pageCsp);
			const scriptNonce = page.body.match(/<script nonce="([^"]+)">/)?.[1] ?? "";
			ok("页面 <script nonce> 与 CSP nonce 一致", scriptNonce === m[1]);
			const page2 = await httpGet(port, { path: "/rescue" });
			const page2Nonce = String(page2.headers["content-security-policy"] ?? "").match(/script-src 'nonce-([^']+)'/)?.[1] ?? "";
			ok("两次页面请求 nonce 不同（每请求随机）", page2Nonce.length >= 16 && page2Nonce !== m[1]);
		}
		ok("页面保留 x-frame-options/nosniff/referrer-policy", page.headers["x-frame-options"] === "DENY" && page.headers["x-content-type-options"] === "nosniff" && page.headers["referrer-policy"] === "no-referrer");
		ok("页面保留真实 backup/目录信息语义（C-03 页面显示真实路径，不在 API 脱敏范围）", page.body.includes("<meta name=\"dsh-pm-token\""));

		// 2b) 非 HTML：静态严格 CSP（含 421）
		const st = await httpGet(port, { path: "/api/status" });
		ok("GET /api/status 的 CSP = 静态严格策略", st.headers["content-security-policy"] === RESCUE_API_CSP, String(st.headers["content-security-policy"]));
		const badHost = await httpGet(port, { path: "/api/status", headers: { host: `evil.example.com:${port}` } });
		ok("Host 伪造 421 也带静态严格 CSP", badHost.status === 421 && badHost.headers["content-security-policy"] === RESCUE_API_CSP);

		// 2c) A-04 status：不泄漏 profile / home 绝对路径；profileName 保留
		const statusBody = st.body;
		const stJson = JSON.parse(statusBody);
		ok("status.profile = \"<profile>\"", stJson.profile === "<profile>", String(stJson.profile));
		ok("status.profileName = 目录名", stJson.profileName === basename(profileDir), String(stJson.profileName));
		ok("status.pid 是本守护进程 pid（归属判定可用）", stJson.pid === child.pid, `${stJson.pid} vs ${child.pid}`);
		ok("status 明文不含 profile 绝对路径", !statusBody.includes(profileDir) && !statusBody.includes(JSON.stringify(profileDir).slice(1, -1)));
		ok("status 明文不含 homedir 绝对路径", !statusBody.includes(homedir()));
		ok("status.engineProcess 仍为 null（无 pid 文件）", stJson.engineProcess === null);

		// 2d) A-04 verify：issues[].reason 里的绝对路径被占位符替换
		const rawIssue = verifyProfile(profileDir).issues[0]?.reason ?? "";
		ok("前置：verifyProfile 原始 reason 含 profile 绝对路径（ENOENT）", rawIssue.includes(profileDir), rawIssue.slice(0, 120));
		const vr = await httpGet(port, { path: "/api/verify" });
		const vJson = JSON.parse(vr.body);
		const vIssue = vJson.issues?.[0]?.reason ?? "";
		ok("GET /api/verify → 200 且 healthy=false", vr.status === 200 && vJson.ok === true && vJson.healthy === false);
		ok("verify 的 issues[0].reason 保留「无法解析」语义并含 <profile>", vIssue.includes("无法解析") && vIssue.includes("<profile>"), vIssue.slice(0, 160));
		ok("verify 明文不含 profile 绝对路径（原始/JSON 转义）", !vr.body.includes(profileDir) && !vr.body.includes(JSON.stringify(profileDir).slice(1, -1)));
		ok("verify 明文不含 homedir 绝对路径", !vr.body.includes(homedir()));
		ok("verify JSON 不含任何盘符绝对路径（C:\\\\ 形式）", !/[A-Za-z]:\\\\/.test(vr.body));
	}
} catch (error) {
	ok("隔离实例测试未抛异常", false, error instanceof Error ? error.message : String(error));
} finally {
	if (child && child.exitCode === null && child.signalCode === null) {
		try { child.kill("SIGKILL"); } catch { /* 已退出 */ }
		await new Promise((resolveExit) => {
			if (child.exitCode !== null) resolveExit();
			else { child.once("exit", resolveExit); setTimeout(resolveExit, 3000); }
		});
	}
}

// ---------------------------------------------------------------- 3. C-03 CLI + launchBackupRestore
console.log("== 3. C-03：--trust-backup / --list-backup-trust / --untrust-backup 与哈希校验 ==");
const SCRIPT_CONTENT = "// backup restore script (g3 test)\nconsole.log('restore');\n";
writeFileSync(join(backupDir, "rescue.mjs"), SCRIPT_CONTENT, "utf8");
// CI 的临时目录可能以 8.3 短路径传入；守护返回 realpathSync.native 的规范路径。
const realBackupDir = typeof realpathSync.native === "function" ? realpathSync.native(backupDir) : realpathSync(backupDir);
const sha = createHash("sha256").update(SCRIPT_CONTENT).digest("hex");
const trustFile = join(profileDir, ".drydock", "backup-trust.json");
const readTrust = () => { try { return JSON.parse(readFileSync(trustFile, "utf8")); } catch { return null; } };
{
	// 3a) 未 pin → 拒绝执行
	const spawnCalls = [];
	const fakeSpawn = (cmd, argv, opts) => { spawnCalls.push({ cmd, argv, opts }); return { unref() {}, pid: 4242 }; };
	const before = launchBackupRestore({ dir: realBackupDir, profile: profileDir, spawnImpl: fakeSpawn });
	ok("未 pin 时 launchBackupRestore 拒绝（backup-untrusted）", before.ok === false && before.code === "backup-untrusted", before.code ?? before.message);
	ok("未 pin 时没有 spawn", spawnCalls.length === 0);
	ok("未 pin 时 trust 文件不存在", !existsSync(trustFile));

	const list0 = await runCli(["--list-backup-trust", "--profile", profileDir], env);
	expectCliExit("--list-backup-trust（空）退出 0 且不启动服务", list0, 0);

	// 3b) pin
	const trust = await runCli(["--trust-backup", realBackupDir, "--profile", profileDir], env);
	expectCliExit("--trust-backup 退出 0（不启动服务）", trust, 0);
	const parsed = readTrust();
	ok("trust 文件 version:1 + 一条 grant（dir/file/sha256 正确）",
		parsed?.version === 1 && parsed?.grants?.length === 1 && parsed.grants[0].file === "rescue.mjs" && parsed.grants[0].sha256 === sha && parsed.grants[0].dir === realBackupDir,
		JSON.stringify(parsed).slice(0, 220));

	const list1 = await runCli(["--list-backup-trust", "--profile", profileDir], env);
	expectCliExit("--list-backup-trust（有 pin）退出 0", list1, 0);
	const listed = listBackupRestoreTrust({ profile: profileDir });
	ok("listBackupRestoreTrust 列出已 pin 脚本与 sha256", listed.ok === true && listed.grants.length === 1 && listed.grants[0].dir === realBackupDir && listed.grants[0].sha256 === sha);

	// 3c) pin 后 + 内容未变 → 允许，并返回 node + 绝对脚本路径
	const allowed = launchBackupRestore({ dir: realBackupDir, profile: profileDir, spawnImpl: fakeSpawn });
	ok("pin 且哈希一致 → launchBackupRestore ok", allowed.ok === true && allowed.pid === 4242 && allowed.sha256 === sha, allowed.message ?? "");
	ok("spawn 用当前 node 执行 <dir>/rescue.mjs", spawnCalls.length === 1 && spawnCalls[0].cmd === process.execPath && spawnCalls[0].argv[0] === join(realBackupDir, "rescue.mjs"));
	ok("返回的 command 含 node 与 rescue.mjs 绝对路径", String(allowed.command).includes(process.execPath) && String(allowed.command).includes(join(realBackupDir, "rescue.mjs")));

	// 3d) 脚本被改 → 哈希不符拒绝
	writeFileSync(join(backupDir, "rescue.mjs"), SCRIPT_CONTENT + "// tampered\n", "utf8");
	const tampered = launchBackupRestore({ dir: realBackupDir, profile: profileDir, spawnImpl: fakeSpawn });
	ok("脚本内容变化 → backup-hash-mismatch 且不 spawn", tampered.ok === false && tampered.code === "backup-hash-mismatch" && spawnCalls.length === 1, tampered.code ?? tampered.message);
	writeFileSync(join(backupDir, "rescue.mjs"), SCRIPT_CONTENT, "utf8");

	// 3e) .bat 永不自动执行/信任
	const batTrust = trustBackupRestoreScript({ profile: profileDir, dir: realBackupDir, file: "rescue.bat" });
	ok("trustBackupRestoreScript 拒绝 pin .bat", batTrust.ok === false, batTrust.message ?? "");

	// 3f) untrust
	const untrust = await runCli(["--untrust-backup", realBackupDir, "--profile", profileDir], env);
	expectCliExit("--untrust-backup 退出 0", untrust, 0);
	ok("untrust 后 trust 文件 grants 为空", readTrust()?.grants?.length === 0, JSON.stringify(readTrust()).slice(0, 120));
	const list2 = await runCli(["--list-backup-trust", "--profile", profileDir], env);
	expectCliExit("untrust 后 --list-backup-trust 仍退出 0", list2, 0);
	const after = launchBackupRestore({ dir: realBackupDir, profile: profileDir, spawnImpl: fakeSpawn });
	ok("untrust 后再次拒绝（backup-untrusted）", after.ok === false && after.code === "backup-untrusted" && spawnCalls.length === 1);

	// 3g) 参数/边界错误
	const rel = await runCli(["--trust-backup", "relative/backup", "--profile", profileDir], env);
	expectCliExit("--trust-backup 相对路径 → 退出 1（只接受绝对路径）", rel, 1);
	const missing = await runCli(["--trust-backup"], env);
	expectCliExit("--trust-backup 缺目录参数 → 退出 1 用法错误", missing, 1);
	const emptyDir = join(tempRoot, "empty-backup");
	mkdirSync(emptyDir, { recursive: true });
	const noScript = await runCli(["--trust-backup", emptyDir, "--profile", profileDir], env);
	expectCliExit("--trust-backup 无 rescue.mjs 目录 → 退出 1", noScript, 1);
	const untrustMissing = await runCli(["--untrust-backup", realBackupDir, "--profile", profileDir], env);
	expectCliExit("--untrust-backup 无 pin 可移除 → 退出 1", untrustMissing, 1);
	const help = await runCli(["--help"], env);
	expectCliExit("--help 退出 0", help, 0);
	ok("--help 写明三项 trust CLI", ["--trust-backup", "--untrust-backup", "--list-backup-trust"].every((f) => HELP_TEXT.includes(f)));

	// 3h) 导出函数与 CLI 一致（不经 HTTP：无自我授权入口）
	const p = trustBackupRestoreScript({ profile: profileDir, dir: realBackupDir });
	ok("trustBackupRestoreScript 返回 dir/file/sha256/trustFile", p.ok === true && p.sha256 === sha && p.file === "rescue.mjs" && p.dir === realBackupDir);
	const l = listBackupRestoreTrust({ profile: profileDir });
	ok("listBackupRestoreTrust 返回 1 条 grant", l.ok === true && l.grants.length === 1 && l.grants[0].sha256 === sha);
	const u = untrustBackupRestoreScript({ profile: profileDir, dir: realBackupDir });
	ok("untrustBackupRestoreScript 移除 1 条", u.ok === true && u.removed === 1 && u.trustFile === trustFile);
}

rmSync(tempRoot, { recursive: true, force: true });

console.log("");
if (failures.length > 0) {
	console.error(`${failures.length}/${checks} 项失败：`);
	for (const f of failures) console.error(` - ${f}`);
	process.exit(1);
}
console.log(`全部通过（${checks} 项断言）`);
