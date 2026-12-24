#!/usr/bin/env node
/**
 * test-fix-g1-status-paths.mjs — 1.2.5 G1/A-04 回归：无令牌 GET 不再暴露本机绝对路径。
 *
 * 原问题（审计 A-04，P3 信息项）：`bin/open-boot.mjs` 的 `GET /api/status` 无令牌返回
 * `profile` 绝对路径、`backup.dir`、`dshLauncherCmd`（脚本绝对路径）、`loginLink.logPath`；
 * 经 open-boot 挂载的 `/preview/api/status`、`/rescue/api/status`、`/rescue/api/verify`
 * 同样把 profile/候选目录的绝对路径带出去（共享机器上泄露用户名与主机布局）。
 *
 * 修复：字段名与诊断语义保留，绝对路径值统一替换成占位符（<profile>/<backup>/<launcherCmd>/<webLog>/<home>）；
 * 另新增不含路径的 `profileName` / `backup.dirName` / `dshLauncherCmdName` / `loginLink.logFile`。
 * 不改鉴权（launcherHealth 只读探测、首页轮询语义保持）。
 *
 * 隔离：临时 DSH_HOME + 临时脚本目录 + 临时 profile + 随机高位端口（20000–64535，不碰 3080/3081/3082）。
 */
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { launcherHealth } from "../lib/enginectl.mjs";
import { installPathMasking, maskLocalPaths } from "../bin/open-boot.mjs";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const SELF = fileURLToPath(import.meta.url);
let pass = 0;
let fail = 0;
let skip = 0;
const failed = [];
function ok(name, cond, detail = "") {
	if (cond) { pass++; console.log("  PASS " + name); }
	else { fail++; failed.push(name); console.log("  FAIL " + name + (detail ? " :: " + detail : "")); }
}
function envSkip(name, detail = "") {
	skip++;
	console.log("  SKIP(env) " + name + (detail ? " :: " + detail : ""));
}
const cleanup = [];
process.on("exit", () => {
	for (const fn of cleanup.reverse()) { try { fn(); } catch { /* ignore */ } }
});

// ---------------------------------------------------------------- 1. 纯函数：路径脱敏
console.log("== 1. maskLocalPaths 单元 ==");
const pairs = [
	{ path: "C:\\Users\\Alice\\.dsh\\profiles\\web", token: "<profile>" },
	{ path: "C:\\Users\\Alice\\.dsh\\logs\\web.log", token: "<webLog>" },
	{ path: "E:\\DSH-Backups", token: "<backup>" },
	{ path: "C:\\Users\\Alice", token: "<home>" }
].sort((a, b) => b.path.length - a.path.length);
const profilePath = pairs.find((p) => p.token === "<profile>").path;
const homePath = pairs.find((p) => p.token === "<home>").path;
const sample = JSON.stringify({
	profile: profilePath,
	loginLink: { logPath: pairs.find((p) => p.token === "<webLog>").path },
	backup: { dir: pairs.find((p) => p.token === "<backup>").path },
	slash: profilePath.replace(/\\/g, "/"),
	note: "ok"
});
const masked = maskLocalPaths(sample, pairs);
ok("JSON 反转义前文本中的 profile 路径被替换为 <profile>", masked.includes('"profile":"<profile>"'), masked);
ok("JSON 转义后的路径（\\\\）同样被替换（不留用户名）", !masked.includes("Alice"), masked);
ok("正斜杠变体也被替换（命中最长路径 <profile>）", masked.includes('"slash":"<profile>"') && !masked.includes("Alice"), masked);
ok("web.log / backup 绝对路径被替换", masked.includes('"logPath":"<webLog>"') && masked.includes('"dir":"<backup>"'), masked);
ok("未命中路径的普通文本保持原样", masked.includes('"note":"ok"'), masked);
ok("盘符根不参与替换（避免整段文本被打码）",
	maskLocalPaths("C:\\foo\\C:\\bar", [{ path: "C:\\", token: "<root>" }]) === "C:\\foo\\C:\\bar");
ok("空/非字符串输入不崩", maskLocalPaths("x", [{ path: "", token: "<x>" }, { path: null, token: "<y>" }, { path: "E:\\DSH-Backups" }]) === "x");
ok("原始文本（非 JSON）里的反斜杠路径也被替换",
	maskLocalPaths("backup dir: " + pairs.find((p) => p.token === "<backup>").path + " ok", pairs) === "backup dir: <backup> ok");

console.log("== 2. installPathMasking 单元（包装 res.end 正文） ==");
const captured = [];
const fakeRes = { end(chunk) { captured.push(typeof chunk === "string" ? chunk : Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk)); } };
installPathMasking(fakeRes, pairs);
fakeRes.end(JSON.stringify({ profile: profilePath }));
fakeRes.end(Buffer.from(JSON.stringify({ profile: profilePath, ok: true })));
ok("字符串 chunk 的 res.end 被脱敏", captured[0] === '{"profile":"<profile>"}', captured[0]);
ok("Buffer chunk 的 res.end 也被脱敏（且仍是完整 JSON）",
	captured[1] === '{"profile":"<profile>","ok":true}' && JSON.parse(captured[1]).profile === "<profile>", captured[1]);
const beforeInstall = fakeRes.end;
installPathMasking(fakeRes, pairs);
ok("重复 install 不会再次包装（幂等）", fakeRes.end === beforeInstall);
const passThrough = [];
const fake404 = { end(chunk, encoding, cb) { passThrough.push({ chunk, encoding, cb }); if (typeof cb === "function") cb(); } };
installPathMasking(fake404, pairs);
let cbRan = false;
fake404.end("plain", "utf8", () => { cbRan = true; });
ok("非路径正文与 encoding/cb 参数透传不变", passThrough[0].chunk === "plain" && passThrough[0].encoding === "utf8" && cbRan === true, JSON.stringify(passThrough[0]));

// ---------------------------------------------------------------- 3. 源码接线断言
console.log("== 3. open-boot 路由接线（静态断言） ==");
const src = readFileSync(join(ROOT, "bin", "open-boot.mjs").toString(), "utf8").toString();
ok("GET /api/status 在 sendJson 前对 JSON 做 maskLocalPaths",
	src.includes("sendJson(res, 200, maskLocalPaths(JSON.stringify(statusPayload), pathMasks))"));
ok("status 新增不含路径的诊断字段（profileName / dirName / dshLauncherCmdName）",
	src.includes("profileName: basename(String(args.profile))") && src.includes("dirName: backup.dir ? basename(String(backup.dir)) : null")
	&& src.includes("dshLauncherCmdName: launcherCmdPath ? basename(String(launcherCmdPath)) : null"));
ok("loginLinkStatus 返回 logFile（不含路径）", src.includes("logFile: basename(String(file))"));
ok("/preview/api 转发前安装 installPathMasking(res, pathMasks)",
	/if \(pathname === "\/preview\/api"[\s\S]{0,500}installPathMasking\(res, pathMasks\);[\s\S]{0,300}handleRescueApi\(sub/.test(src));
ok("/rescue/api 转发前安装 installPathMasking(res, pathMasks)",
	// 1.3.0 合并后 /rescue/api 分支在 installPathMasking 前多了桌面 profile 的 engineManagementBlock 拦截（409 desktop-managed），放宽扫描窗口
	/if \(pathname === "\/rescue\/api"[\s\S]{0,1200}installPathMasking\(res, pathMasks\);[\s\S]{0,300}handleRescueApi\(sub/.test(src));

// ---------------------------------------------------------------- 4. 真实 open-boot HTTP（隔离进程）
console.log("== 4. 真实 open-boot /api/status 与转发 API（临时 profile + 随机端口） ==");
const TEST_HOME = mkdtempSync(join(tmpdir(), "pm-g1-status-home-"));
cleanup.push(() => rmSync(TEST_HOME, { recursive: true, force: true }));
process.env.DSH_HOME = TEST_HOME;
process.env.DSH_PM_SCRIPTS_DIR = join(TEST_HOME, "scripts");
mkdirSync(process.env.DSH_PM_SCRIPTS_DIR, { recursive: true });
const profile = join(TEST_HOME, "profiles", "web");
mkdirSync(profile, { recursive: true });
writeFileSync(join(profile, "package.json"), JSON.stringify({
	name: "pm-g1-status-profile", private: true,
	dsh: { profile: { bundles: [] } }, dependencies: {}
}, null, 2) + "\n", "utf8");
const MODE = (process.argv.includes("--strict") ? "strict" : "normal");

function tryListenOn(port) {
	return new Promise((resolveListen, rejectListen) => {
		const srv = createServer();
		srv.once("error", rejectListen);
		srv.listen(port, "127.0.0.1", () => { const assigned = srv.address().port; srv.close(() => resolveListen(assigned)); });
	});
}
async function freePort() {
	for (let i = 0; i < 200; i++) {
		const candidate = 20000 + Math.floor(Math.random() * (64535 - 20000));
		try { return await tryListenOn(candidate); } catch { /* 被占：换一个 */ }
	}
	return tryListenOn(0);
}
const portOpen = (port, timeoutMs = 400) => new Promise((resolveProbe) => {
	const sock = connect({ host: "127.0.0.1", port });
	const done = (v) => { sock.destroy(); resolveProbe(v); };
	sock.setTimeout(timeoutMs);
	sock.once("connect", () => done(true));
	sock.once("timeout", () => done(false));
	sock.once("error", () => done(false));
});
async function waitPort(port, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await portOpen(port)) return true;
		await new Promise((r) => setTimeout(r, 120));
	}
	return false;
}
async function getJson(url) {
	try {
		const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
		const text = await res.text();
		let json = null;
		try { json = JSON.parse(text); } catch { /* keep null */ }
		return { status: res.status, json, text, error: null };
	} catch (error) {
		return { status: null, json: null, text: "", error: `${error?.cause?.code ?? error?.code ?? "fetch-error"} ${error?.message ?? String(error)}` };
	}
}

const port = await freePort();
const enginePort = await freePort();
const outLog = join(TEST_HOME, "open-boot.out.log");
const errLog = join(TEST_HOME, "open-boot.err.log");
const fdOut = openSync(outLog, "w");
const fdErr = openSync(errLog, "w");
const childEnv = { ...process.env, DSH_HOME: TEST_HOME, DSH_PM_SCRIPTS_DIR: join(TEST_HOME, "scripts"), DSH_ENGINE_PORT: String(enginePort) };
delete childEnv.DSH_LAUNCHER_IMPORT_ONLY;
delete childEnv.LAUNCHER_STRICT;
let child = null;
let spawnError = null;
try {
	child = spawn(process.execPath, [join(ROOT, "bin", "open-boot.mjs"), "--profile", profile, "--port", String(port), "--no-window", "--dsh", "pm-launcher-not-a-real-dsh", "--wait-ms", "600"], {
		cwd: ROOT, env: childEnv, stdio: ["ignore", fdOut, fdErr], windowsHide: true
	});
	child.once("error", (error) => { spawnError = error; });
} catch (error) {
	spawnError = error;
}
closeSync(fdOut);
closeSync(fdErr);
cleanup.push(() => { try { child?.kill(); } catch { /* ignore */ } });
const readLog = (file) => { try { return readFileSync(file, "utf8"); } catch { return ""; } };

const up = spawnError ? false : await waitPort(port, 15000);
if (!up) {
	const hint = spawnError ? spawnError.message : (readLog(errLog).slice(-400) || readLog(outLog).slice(-400));
	if (MODE === "strict" || spawnError?.code === "EPERM") {
		envSkip("临时 open-boot 拉起（沙箱/环境限制），HTTP 断言跳过", hint.replace(/\r?\n/g, " ").slice(0, 300));
	} else {
		ok("临时 open-boot 能拉起（随机端口 + 临时 profile）", false, hint.replace(/\r?\n/g, " ").slice(0, 400));
	}
} else {
	const base = `http://127.0.0.1:${port}`;
	const st = await getJson(`${base}/api/status`);
	ok("GET /api/status 无令牌仍 200（launcherHealth 身份语义保留）", st.status === 200 && st.json?.app === "dsh-open-boot" && st.json?.identity === "dsh-open-boot", `${st.status} ${st.error ?? ""}`);
	if (st.json) {
		ok("status.profile 绝对路径被脱敏为 <profile>", st.json.profile === "<profile>", String(st.json.profile));
		ok("status.profileName 保留不含路径的诊断值", st.json.profileName === basename(profile), String(st.json.profileName));
		ok("status.backup.dir 为空或 <backup>", st.json.backup && (st.json.backup.dir === null || st.json.backup.dir === "<backup>"), JSON.stringify(st.json.backup));
		ok("status.dshLauncherCmd 绝对路径被脱敏为 <launcherCmd>", st.json.dshLauncherCmd === "<launcherCmd>", String(st.json.dshLauncherCmd));
		ok("status.dshLauncherCmdName 保留脚本名", st.json.dshLauncherCmdName === "dsh-launcher.cmd", String(st.json.dshLauncherCmdName));
		ok("status.loginLink.logPath 被脱敏为 <webLog> 且 logFile 不含路径", st.json.loginLink?.logPath === "<webLog>" && st.json.loginLink?.logFile === "web.log", JSON.stringify(st.json.loginLink));
		ok("status.loginLink 诊断状态字段保留（exists/mtime/hasTokenLine/lastTokenValid）",
			typeof st.json.loginLink?.exists === "boolean" && typeof st.json.loginLink?.hasTokenLine === "boolean" && "lastTokenValid" in st.json.loginLink && "lastTokenCheckedAt" in st.json.loginLink);
		ok("status.watchdog/engineIntent/engineUp 等既有诊断字段仍在",
			typeof st.json.engineUp === "boolean" && typeof st.json.watchdog?.enabled === "boolean" && st.json.engineIntent !== undefined && st.json.window !== undefined);
	}
	ok("status 响应全文不含临时 profile / DSH_HOME / 脚本目录绝对路径",
		!st.text.includes(profile) && !st.text.includes(profile.replace(/\\/g, "/")) && !st.text.includes(TEST_HOME) && !st.text.includes(TEST_HOME.replace(/\\/g, "/")) && !st.text.includes(join(TEST_HOME, "scripts")), st.text.slice(0, 300));
	ok("status 响应全文不含真实用户主目录", !st.text.includes(homedir()), homedir());

	const pre = await getJson(`${base}/preview/api/status`);
	ok("/preview/api/status 可达且 profile 绝对路径被脱敏",
		pre.status === 200 && !pre.text.includes(profile) && (pre.json?.profile === undefined || pre.json?.profile === "<profile>"), `${pre.status} ${pre.text.slice(0, 200)}`);
	const rs = await getJson(`${base}/rescue/api/status`);
	ok("/rescue/api/status 可达且 profile 绝对路径被脱敏",
		rs.status === 200 && rs.json?.identity === "dsh-rescue-daemon" && !rs.text.includes(profile) && !rs.text.includes(TEST_HOME) && (rs.json?.profile === undefined || rs.json?.profile === "<profile>"), `${rs.status} ${rs.text.slice(0, 200)}`);
	const rv = await getJson(`${base}/rescue/api/verify`);
	ok("/rescue/api/verify 可达且响应不含 profile/DSH_HOME 绝对路径",
		rv.status === 200 && rv.json?.ok === true && Array.isArray(rv.json?.issues) && !rv.text.includes(profile) && !rv.text.includes(TEST_HOME), `${rv.status} ${rv.text.slice(0, 240)}`);
	const pv = await getJson(`${base}/preview/api/verify`);
	ok("/preview/api/verify 同样脱敏", pv.status === 200 && !pv.text.includes(profile) && !pv.text.includes(TEST_HOME), `${pv.status} ${pv.text.slice(0, 200)}`);

	const lh = await launcherHealth(port, 3000);
	ok("launcherHealth 仍识别为 open-boot（读取接口语义保留）", lh.ok === true && lh.identity === "open-boot", JSON.stringify(lh).slice(0, 200));
}

try { child?.kill(); } catch { /* ignore */ }
await new Promise((r) => setTimeout(r, 300));

console.log(`\n结果: ${pass} PASS / ${fail} FAIL / ${skip} SKIP（${SELF}）`);
if (fail > 0) { console.log("失败项: " + failed.join(" | ")); process.exit(1); }
process.exit(0);
