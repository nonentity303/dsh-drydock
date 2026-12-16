#!/usr/bin/env node
/**
 * bench-downtime.mjs — 「停机预算」基线测量工具（隔离测试引擎，不碰用户 3080/3081）。
 *
 * 流程（复用 tools/dev/verify-isolated-engine.mjs 的命令序列与就绪判据）：
 *   1) 在隔离 DSH_HOME 里用 web 模板重建一个全新 profile，装入 dsh-drydock tgz；
 *   2) 起引擎 → 等就绪（解析 stdout 里带 ?token= 的入口 URL，再走 token/cookie 两步 GET / 得 200）；
 *   3) 每一轮：t0 → 停止引擎 → t1（进程真死 + 端口释放）→ 重新拉起 → 等就绪 → t2，
 *      记 stopMs=t1-t0、startMs=t2-t1、downMs=t2-t0；
 *   4) 人读表格（每轮 + 中位/最小/最大/均值）或 --json 机读；
 *   5) 收尾：停引擎、确认端口空闲、删临时 profile（--keep 除外），失败如实 exit 1。
 *
 * 用法：
 *   node tools/dev/bench-downtime.mjs [--cycles 3] [--port 33083] [--profile bench-downtime]
 *        [--tgz <path>] [--home <dir>] [--json] [--keep]
 *
 * 口径与局限见 docs/bench/停机预算基线-2026-12-03.md。
 *
 * 关键环境事实（本机实测，2026-12）：
 *  - 沙箱里 spawnSync/execFile 用 'pipe' 抓子进程输出会 EPERM，所以外部命令一律
 *    stdio: ['ignore', fd, fd] 重定向到日志文件，再读文件。
 *  - 引擎入口 URL 只打在引擎 stdout 第一行 `dsh web: http://127.0.0.1:<port>/?token=...`；
 *    本脚本把每轮 stdout 落到 <DSH_HOME>/logs/bench-<profile>-<label>.log，
 *    若 <DSH_HOME>/logs/web.log 在该轮启动后被写过，也会一并尝试解析（兼容启动器写法）。
 *  - `GET /?token=…` 实际是 303 + Set-Cookie，带 cookie 再 GET / 才是 200（与
 *    verify-isolated-engine.mjs 的 8a 断言一致）。
 *  - 停止：先 `taskkill /PID <pid> /T`（优雅请求，不带 /F），10s 内没死再终止。
 *    本机实测（2026-12，agent 沙箱内）taskkill 对子进程返回 `ERROR: Access denied`，
 *    因此实际停止走父进程 `child.kill`（Windows = TerminateProcess）；每轮记录 stopMode
 *    与 taskkill 原文，非沙箱环境复跑时若优雅路径可用会自动走 graceful。
 *  - 判死活只看 child 的 exit 事件（exitInfo），不用 process.kill(pid, 0)：Windows 上
 *    进程已终止但父进程句柄未回收时它会误报「活着」。
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync,
	statSync
} from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import os from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DEFAULT_HOME = "E:\\harness\\.dsh-test-engine";
const DEFAULT_PROFILE = "bench-downtime";
const DEFAULT_PORT = 33083;
const DEFAULT_CYCLES = 3;
/** 用户正式环境端口：任何情况下不得占用/触碰。 */
const FORBIDDEN_PORTS = new Set([3080, 3081]);
/** dsh 的 shipped 模板名，自定义 profile 不能与它们同名。 */
const SHIPPED_PROFILE_NAMES = new Set(["acp", "web", "headless", "sdk", "sdk-minimal"]);
const DRYDOCK_PKG = "dsh-drydock";
const CLIENT_MARKER = "dsh-drydock/client.js";
const GRACEFUL_STOP_TIMEOUT_MS = 10000;
const FORCE_STOP_TIMEOUT_MS = 10000;
const READY_TIMEOUT_MS = 60000;
const POLL_INTERVAL_MS = 50;
const PORT_FREE_TIMEOUT_MS = 15000;

const state = {
	cycles: DEFAULT_CYCLES,
	port: DEFAULT_PORT,
	profile: DEFAULT_PROFILE,
	home: DEFAULT_HOME,
	tgz: null,
	json: false,
	keep: false,
	help: false,
	dshBin: null,
	dshVersion: "",
	drydockVersion: "",
	logsDir: "",
	profileDir: "",
	backupDir: null,
	createdProfile: false,
	workCwd: process.cwd(),
	startedAt: Date.now(),
	runStamp: new Date().toISOString(),
	currentEngine: null,
	cleanupStatus: null,
	exitCode: 0
};
const results = [];
const cycleRows = [];

// ---------------------------------------------------------------- 输出
// 控制台可能是 GBK（PowerShell 5.1），人读输出一律先转 ASCII 转义，避免中文/路径写坏。

const ascii = (value) => String(value).replace(/[^\x20-\x7E]/g, (ch) => "\\u" + ch.codePointAt(0).toString(16).padStart(4, "0"));
// JSON 里只转义非 ASCII 字符；结构性换行/缩进保持原样（否则整个文档会变成非法 JSON）。
const asciiJson = (value) => JSON.stringify(value, null, 2).replace(/[^\x00-\x7F]/g, (ch) => "\\u" + ch.codePointAt(0).toString(16).padStart(4, "0"));
const human = (text = "") => (state.json ? process.stderr : process.stdout).write(ascii(text) + "\n");
const pass = (label) => { results.push({ ok: true, label }); human("PASS  " + label); return true; };
const fail = (label, detail = "") => {
	results.push({ ok: false, label, detail: detail || null });
	state.exitCode = 1;
	human("FAIL  " + label + (detail ? "  |  " + detail : ""));
	return false;
};
const now = () => performance.now();
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const readText = (file) => { try { return readFileSync(file, "utf8"); } catch { return ""; } };

// ---------------------------------------------------------------- 参数

function abort(message, code = 2) {
	human("ERROR " + message);
	state.exitCode = code;
	process.exit(code);
}

function parseArgs(argv) {
	for (let i = 0; i < argv.length; i++) {
		const argument = argv[i];
		const value = (flag) => {
			if (i + 1 >= argv.length) abort("missing value for " + flag);
			return argv[++i];
		};
		if (argument === "--cycles") state.cycles = Number(value("--cycles"));
		else if (argument === "--port") state.port = Number(value("--port"));
		else if (argument === "--profile") state.profile = value("--profile");
		else if (argument === "--tgz") state.tgz = value("--tgz");
		else if (argument === "--home") state.home = value("--home");
		else if (argument === "--json") state.json = true;
		else if (argument === "--keep") state.keep = true;
		else if (argument === "--help" || argument === "-h") state.help = true;
		else abort("unknown argument: " + argument);
	}
}

function normalizePath(value) {
	const absolute = resolve(value);
	return process.platform === "win32" ? absolute.replace(/\//g, "\\") : absolute;
}
const samePath = (a, b) => normalizePath(a).toLowerCase() === normalizePath(b).toLowerCase();
const insidePath = (child, parent) => {
	const c = samePath(child, parent) ? "" : normalizePath(child).toLowerCase();
	const p = normalizePath(parent).toLowerCase().replace(/\\+$/, "");
	return c.startsWith(p + "\\") || c.startsWith(p + "/");
};

// ---------------------------------------------------------------- dsh 入口定位

/** 沿 PATH 找 dsh 的 lib/bin.js（与 verify-isolated-engine.mjs 同一套做法，避开 .cmd shim）。 */
function resolveDshBin() {
	const explicit = process.env.BENCH_DSH_BIN;
	if (explicit && existsSync(explicit)) return { path: resolve(explicit), how: "BENCH_DSH_BIN" };
	const dirs = (process.env.PATH || "").split(delimiter).filter(Boolean);
	const candidates = [];
	for (const dir of dirs) {
		candidates.push(join(dir, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"));
		candidates.push(join(dir, "..", "lib", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"));
	}
	for (const candidate of candidates) {
		if (existsSync(candidate)) return { path: resolve(candidate), how: "PATH walk" };
	}
	// where.exe 的输出无法 pipe 读取（沙箱 EPERM），改为从 npm 全局目录直接推导。
	const npmRoot = join(process.env.APPDATA || "", "npm", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
	if (existsSync(npmRoot)) return { path: npmRoot, how: "APPDATA/npm layout" };
	return null;
}

function dshEnv() {
	return { ...process.env, DSH_HOME: state.home, DSH_ENGINE_PORT: String(state.port) };
}

/**
 * 同步跑 dsh 子命令：stdout/stderr 落到 logPath（沙箱禁 pipe）。
 * 返回 { status, error, logPath }。
 */
function runDshSync(args, logPath, timeoutMs = 300000) {
	let fd = -1;
	try {
		fd = openSync(logPath, "w");
		const options = {
			env: dshEnv(), cwd: state.workCwd, stdio: ["ignore", fd, fd],
			windowsHide: true, timeout: timeoutMs
		};
		const result = state.dshBin
			? spawnSync(process.execPath, [state.dshBin.path, ...args], options)
			: spawnSync("dsh", args, { ...options, shell: true });
		return { status: result.status, signal: result.signal, error: result.error, logPath };
	} finally {
		if (fd >= 0) { try { closeSync(fd); } catch { /* 已关闭 */ } }
	}
}

function logTail(logPath, lines = 8) {
	return readText(logPath).trim().split(/\r?\n/).slice(-lines).join("\n");
}

// ---------------------------------------------------------------- 端口 / 进程

/** TCP 连接探测：端口有人在听（accept）返回 true。 */
function probePort(port, host = "127.0.0.1", timeoutMs = 400) {
	return new Promise((done) => {
		const socket = net.connect({ host, port });
		const timer = setTimeout(() => { socket.destroy(); done(false); }, timeoutMs);
		socket.once("connect", () => { clearTimeout(timer); socket.destroy(); done(true); });
		socket.once("error", () => { clearTimeout(timer); socket.destroy(); done(false); });
	});
}

/** 真正试绑一次端口：能绑定 = 空闲（比 TCP 探测更可靠地发现任何监听者）。 */
function canBind(port, host = "127.0.0.1") {
	return new Promise((done) => {
		const server = net.createServer();
		let settled = false;
		const finish = (ok) => { if (!settled) { settled = true; done(ok); } };
		server.once("error", () => finish(false));
		server.listen(port, host, () => {
			server.close(() => finish(true));
		});
	});
}

/** 端口空闲 = 两个回环地址都没人在听，且本机可以绑定。 */
async function isPortFree(port) {
	if (await probePort(port, "127.0.0.1")) return false;
	if (await probePort(port, "::1")) return false;
	return await canBind(port);
}

async function waitPortFree(port, timeoutMs = PORT_FREE_TIMEOUT_MS) {
	const deadline = now() + timeoutMs;
	while (now() < deadline) {
		if (await isPortFree(port)) return true;
		await sleep(100);
	}
	return await isPortFree(port);
}

// ---------------------------------------------------------------- 停止（优雅 → 强杀）

function taskkill(pid, force, logPath) {
	let fd = -1;
	try {
		fd = openSync(logPath, "w");
		const args = force ? ["/PID", String(pid), "/T", "/F"] : ["/PID", String(pid), "/T"];
		const result = spawnSync("taskkill", args, { stdio: ["ignore", fd, fd], windowsHide: true, timeout: 30000 });
		return { status: result.status, error: result.error, detail: readText(logPath).trim() };
	} finally {
		if (fd >= 0) { try { closeSync(fd); } catch { /* 已关闭 */ } }
	}
}

async function waitEngineDeadAndPortFree(engine, timeoutMs) {
	const deadline = now() + timeoutMs;
	while (now() < deadline) {
		if (engine.exitInfo !== null && await isPortFree(state.port)) return true;
		await sleep(POLL_INTERVAL_MS);
	}
	return engine.exitInfo !== null && await isPortFree(state.port);
}

/**
 * 停引擎：先发优雅请求（taskkill 不带 /F），10s 内没死再终止。
 *
 * 本机实测（2026-12，agent 沙箱内）：taskkill 对子进程一律返回 `ERROR: Access denied`
 * （沙箱不允许 OpenProcess(PROCESS_TERMINATE)），所以优雅路径在这里**不可用**；
 * 退回到父进程直接终止子进程（child.kill，Windows 上即 TerminateProcess）。
 * 两个尝试的原文都落盘，退出码/原文进 JSON，便于在非沙箱环境复跑时区分。
 *
 * 注意：不能用 process.kill(pid, 0) 判死活 —— Windows 上进程已终止但父进程句柄未回收时
 * 它仍返回「存在」；这里以 child 的 exit 事件（exitInfo）为准。
 *
 * t0 在发第一个信号之前取，t1 取「进程真死（exit 事件）+ 端口释放」确认之后。
 */
async function stopEngine(engine, label) {
	const pid = engine.pid;
	const t0 = now();
	const gracefulLog = join(state.logsDir, "bench-" + state.profile + "-" + label + "-stop-graceful.log");
	const t0Wall = Date.now();

	const graceful = taskkill(pid, false, gracefulLog);
	const gracefulAccepted = graceful.status === 0;
	let dead = false;
	let mode = null;

	if (gracefulAccepted) {
		dead = await waitEngineDeadAndPortFree(engine, GRACEFUL_STOP_TIMEOUT_MS);
		if (dead) mode = "graceful";
	}
	if (!dead) {
		try { engine.child.kill("SIGKILL"); } catch { /* 已经退出 */ }
		dead = await waitEngineDeadAndPortFree(engine, FORCE_STOP_TIMEOUT_MS);
		if (dead) mode = "terminated (child.kill SIGKILL; taskkill unavailable)";
	}
	const t1 = now();
	if (!dead) {
		throw new Error("engine pid " + pid + " did not die and/or port " + state.port + " still busy after child.kill");
	}
	return {
		stopMs: t1 - t0,
		t0,
		t1Wall: Date.now(),
		pid,
		port: state.port,
		mode,
		gracefulAccepted,
		gracefulDetail: graceDetail(graceful.detail)
	};
}

function graceDetail(detail) {
	return detail ? String(detail).split(/\r?\n/)[0].slice(0, 200) : null;
}

// ---------------------------------------------------------------- 引擎启动 / 就绪

function startEngine(label) {
	const logPath = join(state.logsDir, "bench-" + state.profile + "-" + label + ".log");
	const fd = openSync(logPath, "w");
	let child;
	try {
		const args = ["--profile", state.profile, "--port", String(state.port), "--no-open"];
		const options = {
			cwd: state.workCwd, env: dshEnv(), detached: true, windowsHide: true,
			stdio: ["ignore", fd, fd]
		};
		child = state.dshBin
			? spawn(process.execPath, [state.dshBin.path, ...args], options)
			: spawn("dsh", args, { ...options, shell: true });
		child.unref();
	} finally {
		try { closeSync(fd); } catch { /* 子进程已继承句柄 */ }
	}
	const engine = { child, pid: child.pid, label, logPath, spawnedAt: now(), exitInfo: null };
	child.once("exit", (code, signal) => { engine.exitInfo = { code, signal }; });
	state.currentEngine = engine;
	return engine;
}

const baseUrl = () => "http://127.0.0.1:" + state.port;

function setCookieOf(response) {
	let raw = [];
	if (typeof response.headers.getSetCookie === "function") raw = response.headers.getSetCookie();
	if (raw.length === 0) {
		const single = response.headers.get("set-cookie");
		if (single) raw = [single];
	}
	return raw.filter(Boolean).map((value) => value.split(";")[0].trim()).filter(Boolean).join("; ");
}

async function httpGet(url, timeoutMs = 3000, cookie = null) {
	const headers = {};
	if (cookie) headers.cookie = cookie;
	const response = await fetch(url, { headers, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
	const body = await response.text();
	return { status: response.status, headers: response.headers, body };
}

/** 从某轮日志里解析入口 URL；本脚本自己的 stdout 日志优先，再尝试 <home>/logs/web.log。 */
function parseTokenUrl(engine) {
	const candidates = [engine.logPath, join(state.logsDir, "web.log")];
	for (const file of candidates) {
		if (!existsSync(file)) continue;
		try {
			const stat = statSync(file);
			// web.log 只在启动之后被写过才认（避免读到上一轮的旧 token）。
			if (!samePath(file, engine.logPath) && stat.mtimeMs + 2000 < state.startedAt) continue;
		} catch { /* stat 失败按可读处理 */ }
		const matched = readText(file).match(/dsh web:\s*(https?:\/\/\S+)/);
		if (matched) return matched[1].trim();
	}
	return null;
}

/**
 * 等就绪：入口 URL 出现 + 带 token 的 GET / 走到 200（303 → Set-Cookie → 200 两步）。
 * 返回 { readyAt, tokenUrl, attempts }。
 */
async function waitReady(engine, label) {
	const deadline = now() + READY_TIMEOUT_MS;
	let tokenUrl = null;
	let attempts = 0;
	let lastError = "";
	while (now() < deadline) {
		if (engine.exitInfo) {
			throw new Error("engine exited early (code " + engine.exitInfo.code + ", signal " + engine.exitInfo.signal + "); log: " + engine.logPath);
		}
		if (!tokenUrl) tokenUrl = parseTokenUrl(engine);
		if (tokenUrl) {
			attempts++;
			try {
				const first = await httpGet(tokenUrl, 3000);
				if (first.status === 200) return { readyAt: now(), tokenUrl, attempts };
				if (first.status >= 300 && first.status < 400) {
					const cookie = setCookieOf(first);
					if (cookie) {
						const second = await httpGet(baseUrl() + "/", 3000, cookie);
						if (second.status === 200) return { readyAt: now(), tokenUrl, attempts };
						lastError = "GET / with cookie -> " + second.status;
					} else {
						lastError = "303 without set-cookie";
					}
				} else {
					lastError = "GET /?token -> " + first.status;
				}
			} catch (error) {
				lastError = error && error.message ? error.message : String(error);
			}
		}
		await sleep(POLL_INTERVAL_MS);
	}
	throw new Error("engine not ready within " + (READY_TIMEOUT_MS / 1000) + "s (tokenUrl=" + Boolean(tokenUrl) + ", attempts=" + attempts + ", last=" + lastError + "); log: " + engine.logPath);
}

// ---------------------------------------------------------------- tgz 选择 / 版本

function cstring(buffer) {
	const end = buffer.indexOf(0);
	return (end === -1 ? buffer : buffer.subarray(0, end)).toString("utf8");
}

/** 从 .tgz 里读 package/package.json（纯 Node，无第三方依赖）。 */
function readTgzPackage(tgzPath) {
	const tar = gunzipSync(readFileSync(tgzPath));
	let offset = 0;
	while (offset + 512 <= tar.length) {
		const header = tar.subarray(offset, offset + 512);
		if (header.every((byte) => byte === 0)) return null;
		const name = cstring(header.subarray(0, 100));
		const size = Number.parseInt(cstring(header.subarray(124, 136)).trim() || "0", 8);
		const type = String.fromCharCode(header[156] || 0x30);
		const dataStart = offset + 512;
		if (name === "package/package.json") {
			try { return JSON.parse(tar.subarray(dataStart, dataStart + size).toString("utf8")); }
			catch { return null; }
		}
		offset = dataStart + Math.ceil(size / 512) * 512;
	}
	return null;
}

function newestTgzIn(dir) {
	if (!existsSync(dir)) return null;
	const files = readdirSync(dir).filter((name) => /^dsh-drydock-\d+\.\d+\.\d+.*\.tgz$/i.test(name));
	if (files.length === 0) return null;
	const sorted = files.map((name) => join(dir, name)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
	return sorted[0];
}

/** 选 tgz：--tgz → 仓库根 → <home>/pack-1.1.4 → <home>/pack-*（取最新）。 */
function resolveTgz() {
	if (state.tgz) {
		const explicit = resolve(state.tgz);
		if (!existsSync(explicit)) abort("--tgz not found: " + explicit);
		return explicit;
	}
	const fromRepo = newestTgzIn(REPO_ROOT);
	if (fromRepo) return fromRepo;
	const fromPack = newestTgzIn(join(state.home, "pack-1.1.4"));
	if (fromPack) return fromPack;
	if (existsSync(join(state.home, "pack-1.1.4"))) {
		const nested = readdirSync(join(state.home, "pack-1.1.4")).filter((name) => /\.tgz$/i.test(name));
		if (nested.length > 0) return join(state.home, "pack-1.1.4", nested[0]);
	}
	const packDirs = existsSync(state.home)
		? readdirSync(state.home).filter((name) => /^pack-/.test(name)).map((name) => join(state.home, name))
		: [];
	for (const dir of packDirs) {
		const found = newestTgzIn(dir);
		if (found) return found;
	}
	abort("no dsh-drydock tgz found (looked in " + REPO_ROOT + " and " + state.home + "\\pack-*); pass --tgz");
}

const sha256Of = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

// ---------------------------------------------------------------- 环境信息

function collectEnv() {
	const cpus = os.cpus();
	return {
		platform: process.platform,
		os: os.version ? os.version() : os.type() + " " + os.release(),
		release: os.release(),
		arch: process.arch,
		node: process.version,
		cpu: cpus.length > 0 ? cpus[0].model.trim() : "unknown",
		cpuCount: cpus.length,
		memoryGiB: Number((os.totalmem() / 1024 / 1024 / 1024).toFixed(1)),
		diskType: "unknown (Get-PhysicalDisk returned nothing in this session)"
	};
}

// ---------------------------------------------------------------- 统计

function statsOf(values) {
	const n = values.length;
	if (n === 0) return { n: 0, median: null, min: null, max: null, mean: null };
	const sorted = [...values].sort((a, b) => a - b);
	const mean = sorted.reduce((sum, value) => sum + value, 0) / n;
	const median = n % 2 === 1
		? sorted[(n - 1) / 2]
		: (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
	return { n, median: round1(median), min: round1(sorted[0]), max: round1(sorted[n - 1]), mean: round1(mean) };
}

const round1 = (value) => Math.round(value * 10) / 10;

function formatStats(metric, stats) {
	const cell = (value) => (value === null ? "n/a" : String(value).padStart(9));
	return metric.padEnd(8) + cell(stats.median) + cell(stats.min) + cell(stats.max) + cell(stats.mean);
}

// ---------------------------------------------------------------- 主流程

function printHelp() {
	human("usage: node tools/dev/bench-downtime.mjs [options]");
	human("");
	human("  --cycles <n>       measure cycles (default: " + DEFAULT_CYCLES + ")");
	human("  --port <port>      isolated engine port (default: " + DEFAULT_PORT + "; 3080/3081 refused)");
	human("  --profile <name>   profile to create under the isolated DSH_HOME (default: " + DEFAULT_PROFILE + ")");
	human("  --tgz <path>       dsh-drydock tgz (default: repo root, then <home>/pack-1.1.4)");
	human("  --home <dir>       isolated DSH_HOME (default: " + DEFAULT_HOME + ")");
	human("  --json             print one JSON document to stdout (human log goes to stderr)");
	human("  --keep             keep the created profile after the run");
	human("  -h, --help         show this help");
}

function validateOptions() {
	if (state.help) return;
	if (!Number.isInteger(state.cycles) || state.cycles < 1 || state.cycles > 20) abort("invalid --cycles: " + state.cycles);
	if (!Number.isInteger(state.port) || state.port < 1 || state.port > 65535) abort("invalid --port: " + state.port);
	if (FORBIDDEN_PORTS.has(state.port)) abort("refusing to use the user's production port " + state.port + " (3080/3081 are off-limits)");
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(state.profile)) abort("invalid --profile name: " + state.profile);
	if (SHIPPED_PROFILE_NAMES.has(state.profile.toLowerCase())) abort("--profile must not be a shipped template name (" + [...SHIPPED_PROFILE_NAMES].join(", ") + ")");
	state.home = resolve(state.home);
	const realHome = join(homedir(), ".dsh");
	if (samePath(state.home, realHome) || insidePath(state.home, realHome)) abort("--home must not be the user's real ~/.dsh (got " + state.home + ")");
	state.logsDir = join(state.home, "logs");
	state.profileDir = join(state.home, "profiles", state.profile);
}

async function prepareProfile(tgzPath) {
	mkdirSync(join(state.home, "profiles"), { recursive: true });
	mkdirSync(state.logsDir, { recursive: true });

	// 同名 profile 先移开（避免上次 --keep 或残留影响），收尾时一并删除。
	if (existsSync(state.profileDir)) {
		const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+$/, "");
		state.backupDir = join(state.home, "profiles", ".bench-backup-" + state.profile + "-" + stamp);
		try { renameSync(state.profileDir, state.backupDir); }
		catch (error) { fail("move existing profile aside", error.message); return false; }
		human("[init] existing profile moved aside -> " + state.backupDir);
	}

	// 1) 全新 web 模板 profile（--dump-config 只初始化，不起引擎）。
	const initLog = join(state.logsDir, "bench-" + state.profile + "-init.log");
	const init = runDshSync(["--profile", state.profile, "--from-default-profile", "web", "--dump-config"], initLog, 180000);
	if (init.error) { fail("initialize profile (" + (init.error.code || init.error.message) + ")", initLog); return false; }
	if (init.status !== 0) {
		fail("initialize profile from web template (exit " + init.status + ")", initLog + " :: " + logTail(initLog, 4));
		return false;
	}
	const manifestPath = join(state.profileDir, "package.json");
	let manifest = null;
	try { manifest = JSON.parse(readText(manifestPath)); } catch { /* 下面断言 */ }
	if (!manifest) { fail("fresh profile has package.json", manifestPath); return false; }
	const bundles = (manifest.dsh && manifest.dsh.profile && Array.isArray(manifest.dsh.profile.bundles)) ? manifest.dsh.profile.bundles : [];
	if (!bundles.includes("@deepseek-ai/dsh-web-app")) {
		fail("fresh profile uses the web template", "bundles=" + JSON.stringify(bundles) + " log: " + initLog);
		return false;
	}
	pass("fresh profile initialized from web template (bundles: " + bundles.join(" + ") + ")");

	// 2) 装 drydock tgz。
	const addLog = join(state.logsDir, "bench-" + state.profile + "-add.log");
	const added = runDshSync(["plugin", "--profile", state.profile, "add", tgzPath], addLog, 300000);
	if (added.error) { fail("dsh plugin add (" + (added.error.code || added.error.message) + ")", addLog); return false; }
	if (added.status !== 0) {
		fail("dsh plugin add (exit " + added.status + ")", addLog + " :: " + logTail(addLog, 6));
		return false;
	}
	pass("dsh plugin add " + tgzPath + " (exit 0)");

	manifest = JSON.parse(readText(manifestPath));
	const bundlesAfter = (manifest && manifest.dsh && manifest.dsh.profile && Array.isArray(manifest.dsh.profile.bundles)) ? manifest.dsh.profile.bundles : [];
	if (!bundlesAfter.includes(DRYDOCK_PKG)) { fail("profile bundles include " + DRYDOCK_PKG, "bundles=" + JSON.stringify(bundlesAfter)); return false; }
	pass("profile bundles include " + DRYDOCK_PKG);

	const installedPath = join(state.profileDir, "node_modules", DRYDOCK_PKG, "package.json");
	let installed = null;
	try { installed = JSON.parse(readText(installedPath)); } catch { /* 下面断言 */ }
	if (!installed) { fail("installed " + DRYDOCK_PKG + "/package.json exists", installedPath); return false; }
	state.drydockVersion = String(installed.version || "");
	pass("installed " + DRYDOCK_PKG + "@" + state.drydockVersion);
	state.createdProfile = true;
	return true;
}

async function main() {
	parseArgs(process.argv.slice(2));
	if (state.help) { printHelp(); process.exit(0); }
	validateOptions();

	human("=== bench-downtime: downtime baseline on an isolated engine ===");
	human("home    : " + state.home);
	human("profile : " + state.profile + "  ->  " + state.profileDir);
	human("port    : " + state.port + "  (forbidden: 3080/3081)");
	human("cycles  : " + state.cycles);
	human("keep    : " + (state.keep ? "yes (profile kept)" : "no (profile removed at the end)"));
	human("");

	// 0) 端口守卫：被占用直接报错退出，不静默 +1。
	if (!(await isPortFree(state.port))) {
		fail("port " + state.port + " is free before start", "already in use; refusing to start (no silent port bump). pick another --port");
		throw new Error("port " + state.port + " already in use");
	}
	pass("port " + state.port + " is free before start");

	// 1) tgz + 版本。
	const tgz = resolveTgz();
	if (!existsSync(tgz) || !statSync(tgz).isFile() || statSync(tgz).size <= 0) { fail("tgz exists and is not empty", tgz); throw new Error("bad tgz"); }
	const sha256 = sha256Of(tgz);
	const tgzPkg = readTgzPackage(tgz);
	if (!tgzPkg) { fail("tgz contains package/package.json", tgz); throw new Error("bad tgz"); }
	if (tgzPkg.name !== DRYDOCK_PKG) { fail("tgz package name is " + DRYDOCK_PKG, "got " + String(tgzPkg.name)); throw new Error("wrong tgz"); }
	pass("tgz: " + tgz + "  (" + tgzPkg.name + "@" + tgzPkg.version + ", " + statSync(tgz).size + " B)");
	human("      sha256: " + sha256);

	state.dshBin = resolveDshBin();
	if (state.dshBin) human("dsh bin : " + state.dshBin.path + "  (" + state.dshBin.how + ")");
	else human("dsh bin : not found on PATH (will call the 'dsh' shim through the shell)");

	// 2) 引擎版本。
	const versionLog = join(state.logsDir, "bench-" + state.profile + "-version.log");
	const versionRun = runDshSync(["--version"], versionLog, 30000);
	state.dshVersion = (readText(versionLog).match(/^\s*v?(\d+\.\d+\.\d+[^\s]*)\s*$/m) || [])[1] || "";
	if (!state.dshVersion) {
		// 退路：直接从 dsh 包的 package.json 读。
		try {
			const pkgPath = join(dirname(state.dshBin ? state.dshBin.path : ""), "..", "package.json");
			state.dshVersion = JSON.parse(readText(resolve(pkgPath))).version || "";
		} catch { state.dshVersion = "unknown"; }
	}
	if (versionRun.status !== 0) fail("dsh --version", versionLog);
	else pass("engine dsh " + state.dshVersion);
	human("");

	// 3) 建隔离 profile 并装 tgz。
	const prepared = await prepareProfile(tgz);
	if (!prepared) throw new Error("profile preparation failed");
	human("");
	// 记录环境信息（打印到人读输出，JSON 里也有）。
	const env = collectEnv();
	human("os      : " + env.os + "  (" + env.platform + " " + env.release + " " + env.arch + ")");
	human("node    : " + env.node);
	human("cpu     : " + env.cpu + " x" + env.cpuCount);
	human("memory  : " + env.memoryGiB + " GiB");
	human("");

	// 4) 预热起引擎（不计入轮次）。
	human("[boot] starting engine for warm-up ...");
	let engine = startEngine("boot");
	const bootEngine = engine;
	let bootReady = await waitReady(engine, "boot");
	pass("warm-up engine ready in " + round1(bootReady.readyAt - bootEngine.spawnedAt) + " ms");

	// 5) 正式轮次。
	for (let index = 1; index <= state.cycles; index++) {
		const label = "cycle-" + index;
		const t0 = now();
		const t0Timestamp = new Date().toISOString();
		human("");
		human("[cycle " + index + "/" + state.cycles + "] stopping engine pid " + engine.pid + " ...");

		const stopped = await stopEngine(engine, label);
		const t1 = stopped.t0 + stopped.stopMs;
		human("  stopped in " + round1(stopped.stopMs) + " ms (mode=" + stopped.mode + ", gracefulAccepted=" + stopped.gracefulAccepted + ")");

		human("  restarting engine ...");
		engine = startEngine(label);
		const ready = await waitReady(engine, label);
		const t2 = ready.readyAt;

		// t1 与新一轮 spawn 之间只差毫秒级调用开销；按「进程死 + 端口释放」= t1 记。
		const row = {
			index,
			t0Timestamp,
			t1Timestamp: new Date(stopped.t1Wall).toISOString(),
			t2Timestamp: new Date(Date.now()).toISOString(),
			spawnPid: engine.pid,
			stopMs: round1(stopped.stopMs),
			startMs: round1(t2 - t1),
			downMs: round1(t2 - stopped.t0),
			stopMode: stopped.mode,
			gracefulAccepted: stopped.gracefulAccepted,
			gracefulDetail: stopped.gracefulDetail,
			readyTokenUrlRedacted: ready.tokenUrl.replace(/\?token=.*$/, "?token=<redacted>")
		};
		cycleRows.push(row);
		human("  restart ready in " + row.startMs + " ms  ->  stop=" + row.stopMs + " start=" + row.startMs + " down=" + row.downMs + " ms");
	}

	// 6) 统计 + 输出（--json 时人读表格走 stderr，stdout 只留纯 JSON）。
	const stopStats = statsOf(cycleRows.map((row) => row.stopMs));
	const startStats = statsOf(cycleRows.map((row) => row.startMs));
	const downStats = statsOf(cycleRows.map((row) => row.downMs));

	human("");
	human("=== raw cycles ===");
	human("cycle".padEnd(7) + "stopMs".padStart(9) + "startMs".padStart(9) + "downMs".padStart(9) + "  stopMode");
	for (const row of cycleRows) {
		human(String(row.index).padEnd(7) + String(row.stopMs).padStart(9) + String(row.startMs).padStart(9) + String(row.downMs).padStart(9) + "  " + row.stopMode);
	}
	human("");
	human("=== stats (ms) ===");
	human("metric".padEnd(8) + "median".padStart(9) + "min".padStart(9) + "max".padStart(9) + "mean".padStart(9));
	human(formatStats("stopMs", stopStats));
	human(formatStats("startMs", startStats));
	human(formatStats("downMs", downStats));
	if (cycleRows.length < 20) {
		human("");
		human("note: n=" + cycleRows.length + " -> percentile (e.g. P95) is not statistically meaningful; use median + max.");
	}

	// 7) 收尾。
	const cleanup = await cleanupRun();

	// 8) 汇总。
	const passed = results.filter((item) => item.ok).length;
	const failed = results.length - passed;
	human("");
	human("=== RESULT: " + passed + " PASS / " + failed + " FAIL  (" + ((Date.now() - state.startedAt) / 1000).toFixed(1) + "s) ===");
	if (failed > 0) {
		human("failed checks:");
		for (const item of results.filter((entry) => !entry.ok)) human("  - " + item.label + (item.detail ? "  |  " + item.detail : ""));
	}
	if (failed > 0) state.exitCode = 1;

	if (state.json) {
		const payload = {
			tool: "bench-downtime",
			version: 1,
			generatedAt: new Date().toISOString(),
			ok: failed === 0,
			engine: { dsh: state.dshVersion, drydock: state.drydockVersion, tgz,
				tgzSha256: sha256, tgzVersion: tgzPkg.version },
			env,
			target: { port: state.port, profile: state.profile, home: state.home, profileDir: state.profileDir },
			warmUpBootMs: round1(bootReady.readyAt - bootEngine.spawnedAt),
			cycles: cycleRows,
			stats: { stopMs: stopStats, startMs: startStats, downMs: downStats },
			note: cycleRows.length < 20 ? "n<20: percentiles not meaningful; report median and max." : null,
			cleanup,
			checks: results
		};
		process.stdout.write(asciiJson(payload) + "\n");
	}
}

// ---------------------------------------------------------------- 收尾

async function cleanupRun() {
	if (state.cleanupStatus) return state.cleanupStatus;
	const status = {
		engineStopped: false, portFree: false, profileRemoved: false,
		backupRemoved: false, profileDir: state.profileDir, port: state.port
	};
	state.cleanupStatus = status;
	human("");
	human("[cleanup] stop engine / free port " + state.port + " / remove temp profile");

	// 1) 停引擎：只处理本脚本自己 spawn 的子进程（先优雅请求，沙箱下退回 child.kill）。
	if (state.currentEngine && state.currentEngine.exitInfo === null) {
		const pid = state.currentEngine.pid;
		try {
			const stopped = await stopEngine(state.currentEngine, "cleanup");
			status.engineStopped = true;
			human("[stop] engine pid " + pid + " stopped (" + stopped.mode + ")");
		} catch (error) {
			status.engineStopped = false;
			fail("cleanup: engine pid " + pid + " stopped", error.message);
		}
	} else {
		status.engineStopped = true;
		human("[stop] no engine of this run is running");
	}

	// 2) 端口必须空闲。
	status.portFree = await waitPortFree(state.port);
	if (status.portFree) pass("port " + state.port + " is free after cleanup");
	else fail("port " + state.port + " is free after cleanup", "still in use");

	// 3) 删临时 profile（--keep 除外）。
	if (state.keep) {
		human("[cleanup] --keep given -> profile kept at " + state.profileDir);
		status.profileRemoved = false;
	} else if (state.createdProfile && existsSync(state.profileDir)) {
		try {
			rmSync(state.profileDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
			status.profileRemoved = !existsSync(state.profileDir);
			if (status.profileRemoved) pass("profile removed: " + state.profileDir);
			else fail("profile removed", state.profileDir);
		} catch (error) {
			status.profileRemoved = false;
			fail("profile removed", error.message);
		}
	} else if (!state.createdProfile) {
		human("[cleanup] no profile was created in this run (nothing to remove)");
		status.profileRemoved = true;
	} else {
		status.profileRemoved = true;
		human("[cleanup] profile already absent: " + state.profileDir);
	}

	// 4) 本次 run 移开的旧 profile 也一并删掉（它在隔离 home 内、带 .bench-backup- 前缀）。
	if (state.backupDir) {
		if (state.keep) {
			human("[cleanup] --keep given -> backup kept at " + state.backupDir);
		} else if (existsSync(state.backupDir) && insidePath(state.backupDir, join(state.home, "profiles"))) {
			try {
				rmSync(state.backupDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
				status.backupRemoved = !existsSync(state.backupDir);
				human("[cleanup] previous profile backup removed: " + state.backupDir);
			} catch (error) {
				human("[cleanup] previous profile backup kept: " + state.backupDir + " (" + error.message + ")");
			}
		}
	}
	return status;
}

// ---------------------------------------------------------------- 入口

process.once("SIGINT", () => {
	human("");
	human("[abort] SIGINT received -> best-effort cleanup");
	cleanupRun().catch(() => {}).finally(() => process.exit(130));
});

try {
	await main();
} catch (error) {
	fail("bench run failed", error && error.message ? error.message : String(error));
	human(ascii(error && error.stack ? error.stack : String(error)));
	try { await cleanupRun(); } catch (cleanupError) {
		fail("cleanup crashed", cleanupError.message);
	}
	human("");
	human("=== RESULT: aborted, exit 1 ===");
	state.exitCode = 1;
}
// 不调用 process.exit()：stdout 可能是管道，硬退出会截断未 flush 的 JSON。
process.exitCode = state.exitCode;
