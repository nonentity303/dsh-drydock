#!/usr/bin/env node
/**
 * test-launcher-identity.mjs — 1.3.2：启动器 pid 归属必须验命令行（防 PID 复用把 dsh web 当卡死启动器结束）。
 *
 * 背景：`.open-boot.pid` 只有 pid + app 标记；ensureServer 的"卡死启动器回收"原先只验
 *       存活 + 映像是 node。Windows 把旧 pid 复用给 3080 的 dsh web（同样是 node）后，
 *       回收会杀到引擎。修法：必须同时看到 open-boot 脚本名 + 本端口 + 本 profile。
 *
 * 覆盖：
 *   ① 纯函数 isOwnLauncherCommandLine：真启动器（绝对 profile / --profile-name）→ true；
 *      **node 但非 open-boot（dsh web，即便端口相同）→ false**；换端口 / 换 profile → false。
 *   ② readLivePid：.open-boot.pid 指向一个活着的普通 node 进程 → 必须返回 null（不认领）。
 *   ③ 端到端：--ensure 遇到"node 占着启动器端口、pid 文件指向它" → 报 foreign 并退出，
 *      那个进程**仍然活着**（1.3.2 之前会被 process.kill 掉）。
 *
 * 用法：node test/test-launcher-identity.mjs（只碰临时目录与系统分配的随机端口，不碰 3080/3081）。
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const openBootPath = join(here, "..", "bin", "open-boot.mjs");
const openBoot = await import("../bin/open-boot.mjs");

const results = [];
function check(name, fn) {
	let detail = "";
	let ok = false;
	try { detail = fn() ?? ""; ok = true; }
	catch (error) { detail = error instanceof Error ? error.message : String(error); }
	results.push({ name, ok, detail });
}
const eq = (actual, expected, label) => {
	if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${label}：期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
function freePort() {
	return new Promise((resolvePort, reject) => {
		const s = createServer();
		s.once("error", reject);
		s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolvePort(p)); });
	});
}
function portOpen(port) {
	return new Promise((resolveOpen) => {
		const socket = connect(port, "127.0.0.1");
		socket.once("connect", () => { socket.destroy(); resolveOpen(true); });
		socket.once("error", () => resolveOpen(false));
	});
}

// ── ① 纯函数：命令行身份 ──────────────────────────────────────────────────────
const WINDOWS = process.platform === "win32";
// 身份函数用宿主 path 规则解析真实 profile；POSIX CI 上不能拿 Windows 反斜杠串充当本机路径。
const PROFILE = WINDOWS ? "C:\\Users\\demo\\.dsh\\profiles\\web" : "/home/runner/.dsh/profiles/web";
const A = { profile: PROFILE, port: 3081 };
const NODE = WINDOWS ? '"C:\\Program Files\\nodejs\\node.exe"' : '"/usr/bin/node"';
const LAUNCHER = WINDOWS
	? `${NODE} "C:\\Users\\demo\\.dsh\\profiles\\web\\node_modules\\dsh-drydock\\bin\\open-boot.mjs"`
	: `${NODE} "${PROFILE}/node_modules/dsh-drydock/bin/open-boot.mjs"`;

check("isOwnLauncherCommandLine：真启动器（完整 --profile）→ true", () => {
	eq(openBoot.isOwnLauncherCommandLine(`${LAUNCHER} --profile "${PROFILE}" --port 3081 --dsh dsh`, A), true, "launcher");
});
check("isOwnLauncherCommandLine：真启动器（--profile-name web 简写）→ true", () => {
	eq(openBoot.isOwnLauncherCommandLine(`${LAUNCHER} --profile-name web --port 3081`, A), true, "profile-name");
});
check("isOwnLauncherCommandLine：--port=3081 写法 → true", () => {
	eq(openBoot.isOwnLauncherCommandLine(`${LAUNCHER} --profile "${PROFILE}" --port=3081`, A), true, "port=");
});
check("isOwnLauncherCommandLine：**node 但非 open-boot（dsh web，同端口）→ false**", () => {
	const web = `${NODE} "C:\\Users\\demo\\AppData\\Roaming\\npm\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js" web --port 3081 --no-open`;
	eq(openBoot.isOwnLauncherCommandLine(web, A), false, "dsh web");
});
check("isOwnLauncherCommandLine：open-boot 但换了端口 → false", () => {
	eq(openBoot.isOwnLauncherCommandLine(`${LAUNCHER} --profile "${PROFILE}" --port 3080`, A), false, "other port");
});
check("isOwnLauncherCommandLine：端口前缀碰撞（30811 不是 3081）→ false", () => {
	eq(openBoot.isOwnLauncherCommandLine(`${LAUNCHER} --profile "${PROFILE}" --port 30811`, A), false, "30811");
});
check("isOwnLauncherCommandLine：open-boot 但是别的 profile → false", () => {
	eq(openBoot.isOwnLauncherCommandLine(`${LAUNCHER} --profile "C:\\Users\\demo\\.dsh\\profiles\\desktop" --port 3081`, A), false, "other profile");
});
check("isOwnLauncherCommandLine：空/缺参 → false（不抛）", () => {
	eq(openBoot.isOwnLauncherCommandLine(null, A), false, "null");
	eq(openBoot.isOwnLauncherCommandLine("", A), false, "empty");
	eq(openBoot.isOwnLauncherCommandLine(`${LAUNCHER} --profile "${PROFILE}" --port 3081`, {}), false, "no args");
});
check("isOwnLauncherCommandLine：只是别的路径里带 open-boot 字样 → false", () => {
	eq(openBoot.isOwnLauncherCommandLine(`${NODE} "${PROFILE}\\not-open-boot.mjs" --profile "${PROFILE}" --port 3081`, A), false, "not-open-boot");
});

// ── ② readLivePid：活着的 node 但不是 open-boot → null ────────────────────────
const TMP = mkdtempSync(join(tmpdir(), "drydock-launcher-identity-"));
const HOME = join(TMP, ".dsh");
const PROF = join(HOME, "profiles", "web");
mkdirSync(PROF, { recursive: true });
let dummy = null;
try {
	const port = await freePort();
	dummy = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
	await wait(300);
	writeFileSync(join(PROF, ".open-boot.pid"), JSON.stringify({
		app: "dsh-open-boot", pid: dummy.pid, port, profile: PROF, startedAt: new Date().toISOString()
	}) + "\n", "utf8");
	check("readLivePid：记录指向活着但命令行不是 open-boot 的 node → null（不认领）", () => {
		eq(openBoot.readLivePid({ profile: PROF, port }), null, "readLivePid");
	});
	dummy.kill();
	await wait(300);
} catch (error) {
	check("readLivePid 夹具", () => { throw error; });
}
if (dummy !== null) { try { dummy.kill(); } catch { /* 已退出 */ } }

// ── ③ 端到端：--ensure 对"非启动器的 node 占着端口"必须是 foreign，不 kill ─────
let holder = null;
try {
	const port = await freePort();
	const enginePort = await freePort();
	const rescuePort = await freePort();
	const script = [
		'const http = require("http");',
		'const port = Number(process.argv[1]);',
		'http.createServer((req, res) => { res.writeHead(200, { "Content-Type": "text/html" }); res.end("<html>dsh web --port " + port + "</html>"); }).listen(port, "127.0.0.1");',
		'setInterval(() => {}, 1000);'
	].join(" ");
	holder = spawn(process.execPath, ["-e", script, String(port)], { stdio: "ignore", windowsHide: true });
	for (let i = 0; i < 40; i++) {
		if (await portOpen(port)) break;
		await wait(150);
	}
	writeFileSync(join(PROF, ".open-boot.pid"), JSON.stringify({
		app: "dsh-open-boot", pid: holder.pid, port, profile: PROF, startedAt: new Date().toISOString()
	}) + "\n", "utf8");
	const run = spawnSync(process.execPath, [openBootPath, "--ensure", "--profile", PROF, "--port", String(port), "--dsh", "noop-dsh", "--no-window"], {
		encoding: "utf8", timeout: 60000,
		env: { ...process.env, DSH_HOME: HOME, DSH_ENGINE_PORT: String(enginePort), DSH_RESCUE_PORT: String(rescuePort), DSH_PM_NO_SCRIPTS: "1" }
	});
	const out = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;
	check("端到端 --ensure：node 占端口且 .open-boot.pid 指向它 → 报「非本工具进程占用」而非回收", () => {
		if (!/非本工具进程占用/.test(out)) throw new Error(`未报 foreign：${out.replace(/\s+/g, " ").slice(0, 400)}`);
	});
	check("端到端 --ensure：那个非启动器的 node 进程仍然活着（未被 kill）", () => {
		eq(alive(holder.pid), true, `pid ${holder.pid}`);
	});
} catch (error) {
	check("端到端 --ensure 夹具", () => { throw error; });
} finally {
	if (holder !== null) { try { holder.kill(); } catch { /* 已退出 */ } }
}

// ── 汇总 ─────────────────────────────────────────────────────────────────────
for (const r of results) {
	const mark = r.ok ? "ok  " : "FAIL";
	console.log(`[${mark}] ${r.name}${r.ok && r.detail ? `（${r.detail}）` : ""}${r.ok ? "" : `\n        ${r.detail}`}`);
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
try { rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
process.exitCode = failed.length === 0 ? 0 : 1;
