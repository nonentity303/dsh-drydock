#!/usr/bin/env node
/**
 * test-boot-spawn.mjs — W12（FIX-1）：Windows `.cmd/.bat` shim 分支的 stdout 落盘回归测试。
 *
 * 钉住的契约（FIX-1 方案 A：`.cmd/.bat` 分支去掉 detached，保留 windowsVerbatimArguments/windowsHide/stdio fd）：
 *   ① 经 `spawnEngineProcess` 启动的 `.cmd` shim（内含外部 node 进程）能把 stdout/stderr 写进传入的文件 fd
 *      —— 启动器正是靠这个 fd 把引擎 stdout 追加进 `<DSH_HOME>/logs/web.log`，token 行才拿得到。
 *      修复前：shim 分支 detached:true + windowsVerbatimArguments:true + 自定义 stdio fd 时，
 *      外部 node 的 stdout 丢失（web.log 收不到 token 行）→ 红。
 *   ② 含空格与中文的 shim 路径/参数同样可用（cmd /d /s /c 引号处理 + quoteForCmd）。
 *   ③ `.exe` 直接 spawn 分支仍落盘（回归保护：修复只动 shim 分支）。
 *   ④ 非 detached 下 child.unref() 后父进程立即退出，shim 拉起的引擎仍继续跑并写完输出
 *      （对应用户关掉启动器/终端窗口后引擎仍存活；真机行为仍建议在正常 Windows 终端复核）。
 *
 * 用法：node test/test-boot-spawn.mjs
 * 退出码：0 = 全绿（或非 Windows 平台跳过）；1 = 有 FAIL。
 */
import { spawnSync } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnEngineProcess } from "../lib/enginectl.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (process.platform !== "win32") {
	console.log("SKIP: test-boot-spawn.mjs 只在 Windows 上验证 .cmd/.bat 的 cmd.exe 包装路径");
	process.exit(0);
}

// ── 探针模式（W12-4）：模拟"启动器拉起引擎、引擎起来后启动器退出"（真实时序：拉起→等输出/握手→退出）──
if (process.argv[2] === "--alive-helper") {
	const shim = process.argv[3];
	const outPath = process.argv[4];
	const errPath = process.argv[5];
	const o = openSync(outPath, "a");
	const e = openSync(errPath, "a");
	const child = spawnEngineProcess({ dshCmd: shim, args: [], cwd: dirname(shim), logFd: [o, e] });
	closeSync(o);
	closeSync(e);
	// 等引擎真正跑起来（写出第一个标记）再退出。注意：spawn 刚返回就立刻 exit 会让 cmd 来不及拉起
	// 内部 node（Windows 上的启动竞态），真实启动器不会这样——它在拉起后要等引擎握手/日志。
	const deadline = Date.now() + 6000;
	let started = false;
	while (Date.now() < deadline) {
		try { if (readFileSync(outPath, "utf8").includes("ENGINE_STARTED")) { started = true; break; } } catch { /* 还没写 */ }
		await sleep(100);
	}
	child.unref();
	process.exit(started ? 0 : 3);
}

const results = [];
function record(name, ok, detail = "") { results.push({ name, ok, detail }); }

async function poll(file, needles, timeoutMs = 8000) {
	const deadline = Date.now() + timeoutMs;
	let text = "";
	while (Date.now() < deadline) {
		try { text = readFileSync(file, "utf8"); } catch { text = ""; }
		if (needles.every((n) => text.includes(n))) return { ok: true, text };
		await sleep(150);
	}
	return { ok: false, text };
}

function writeShim(dir, name, lines) {
	const shim = join(dir, name);
	writeFileSync(shim, ["@echo off", ...lines, ""].join("\r\n"), "utf8");
	return shim;
}
// 生成一行"外部 node 进程"的 cmd 调用（路径加引号；js 里只用单引号，避免破坏 cmd 双引号）
function nodeLine(js, extra = "") {
	return `"${process.execPath}" -e "${js}"${extra ? " " + extra : ""}`;
}

const base = mkdtempSync(join(tmpdir(), "drydock-w12-"));
try {
	// W12-1：shim 启动的外部 node 的 stdout/stderr 写进传入的文件 fd（双 fd，与 startEngine 同参数）
	{
		const dir = join(base, "plain");
		mkdirSync(dir);
		const shim = writeShim(dir, "fake-dsh.cmd", [nodeLine("console.log('TOKEN_READY'); console.error('ERR_READY')", "%*")]);
		const out = join(dir, "out.log"), err = join(dir, "err.log");
		const o = openSync(out, "a"), e = openSync(err, "a");
		const child = spawnEngineProcess({ dshCmd: shim, args: ["web"], cwd: dir, logFd: [o, e] });
		closeSync(o); closeSync(e);
		child.unref();
		const rOut = await poll(out, ["TOKEN_READY"]);
		const rErr = await poll(err, ["ERR_READY"], 4000);
		record("W12-1 .cmd 分支：外部 node 的 stdout 写入 logFd（web.log 收得到 token 行）",
			rOut.ok, rOut.ok ? `stdout 收到 ${JSON.stringify(rOut.text.trim())}` : `stdout 未收到 TOKEN_READY（实际：${JSON.stringify(rOut.text.trim())}）`);
		record("W12-1b .cmd 分支：外部 node 的 stderr 写入 stderr logFd",
			rErr.ok, rErr.ok ? `stderr 收到 ${JSON.stringify(rErr.text.trim())}` : `stderr 未收到 ERR_READY（实际：${JSON.stringify(rErr.text.trim())}）`);
	}

	// W12-2：shim 路径与参数含空格/中文
	{
		const dir = join(base, "中文 目录 with spaces");
		mkdirSync(dir, { recursive: true });
		const profileArg = join(dir, "配置 目录");
		const shim = writeShim(dir, "假 引擎 shim.cmd", [nodeLine("console.log('SPACE_CN_READY ' + process.argv.slice(1).join('|'))", "%*")]);
		const out = join(dir, "out.log"), err = join(dir, "err.log");
		const o = openSync(out, "a"), e = openSync(err, "a");
		const child = spawnEngineProcess({ dshCmd: shim, args: ["web", "--profile", profileArg], cwd: dir, logFd: [o, e] });
		closeSync(o); closeSync(e);
		child.unref();
		const r = await poll(out, ["SPACE_CN_READY", "web|--profile|", "配置 目录"]);
		record("W12-2 .cmd 路径/参数含空格与中文：stdout 落盘且参数原样到达外部 node",
			r.ok, r.ok ? `收到 ${JSON.stringify(r.text.trim())}` : `实际：${JSON.stringify(r.text.trim())}`);
	}

	// W12-3：.exe 直接 spawn 分支回归（修复只动 shim 分支）
	{
		const dir = join(base, "exe");
		mkdirSync(dir);
		const out = join(dir, "out.log"), err = join(dir, "err.log");
		const o = openSync(out, "a"), e = openSync(err, "a");
		const child = spawnEngineProcess({ dshCmd: process.execPath, args: ["-e", "console.log('EXE_READY')"], cwd: dir, logFd: [o, e] });
		closeSync(o); closeSync(e);
		child.unref();
		const r = await poll(out, ["EXE_READY"], 6000);
		record("W12-3 .exe 直接 spawn 分支回归：stdout 仍落盘",
			r.ok, r.ok ? `收到 ${JSON.stringify(r.text.trim())}` : `实际：${JSON.stringify(r.text.trim())}`);
	}

	// W12-4：启动器父进程退出后（非 detached + unref），shim 拉起的引擎仍存活并写完输出
	{
		const dir = join(base, "alive");
		mkdirSync(dir);
		const shim = writeShim(dir, "slow-dsh.cmd", [nodeLine("console.log('ENGINE_STARTED'); setTimeout(function(){ console.log('ALIVE_MARK') }, 1500)")]);
		const out = join(dir, "out.log"), err = join(dir, "err.log");
		writeFileSync(out, ""); writeFileSync(err, "");
		const helper = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--alive-helper", shim, out, err], { encoding: "utf8", timeout: 10000, windowsHide: true });
		// helper（模拟启动器）退出后轮询：子引擎仍应写输出
		const r = await poll(out, ["ALIVE_MARK"], 8000);
		record("W12-4 启动器父进程退出后，.cmd 引擎仍存活并写完输出",
			r.ok && helper.status === 0,
			`helper exit=${helper.status}；${r.ok ? "stdout 收到 ALIVE_MARK" : `未收到 ALIVE_MARK（实际：${JSON.stringify(r.text)}；helper stderr=${(helper.stderr || "").trim()}）`}`);
	}
} finally {
	try { rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* 目录被仍在退出的子进程占着时忽略，不影响判定 */ }
}

// ── 汇总 ─────────────────────────────────────────────────────────────────────
const failed = results.filter((r) => !r.ok);
for (const r of results) {
	const mark = r.ok ? "OK  " : "FAIL";
	console.log(`[${mark}] ${r.name}${r.detail ? ` — ${r.detail}` : ""}`);
}
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length > 0) {
	console.error(`${failed.length} 项失败`);
	process.exitCode = 1;
} else {
	console.log("ALL BOOT-SPAWN TESTS PASSED");
}
