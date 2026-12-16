#!/usr/bin/env node
/**
 * verify-isolated-engine.mjs — 一条命令验收「隔离测试引擎」（drydock 1.1.4 收口口径）。
 *
 * 流程：本地 tgz → 隔离 DSH_HOME 里建全新 web 模板 profile → 装包 → 起引擎 → 断言 → 停引擎 /
 * 清端口 / 清 profile（除非 --keep）。纯 Node，无第三方依赖；不碰用户 3080/3081 与 ~/.dsh。
 *
 * 用法：
 *   node tools/dev/verify-isolated-engine.mjs --tgz <路径> [--profile t114] [--port 33080]
 *        [--home E:\harness\.dsh-test-engine] [--keep]
 *
 * 实测结论（2026-12-02，dsh 0.2.2-rc.5 / pnpm 11.21.0；口径来源：施工方案 §3、
 * T1-T4 交付包 §3.3）——脚本据此选型：
 *
 *  1) `dsh --profile <p> --port <port>` **不会**自动建 profile。实测直接报
 *     `dsh: profile "<p>" does not exist; create it with 'dsh plugin --profile <p> add <package>'`，
 *     进程立刻退出、端口不监听。
 *
 *  2) `dsh plugin --profile <p> add <tgz>` 首次使用**会自动初始化** profile，但走的是
 *     dsh-plugin-manager `runPluginCommand()` 分支：profile 名不是 shipped 模板名时用
 *     `DEFAULT_PROFILE_BUNDLES = ['@deepseek-ai/dsh-base']`（**只有 base，没有
 *     @deepseek-ai/dsh-web-app**）。实测这种 profile 能启动，但既不监听端口也不打印
 *     token URL（无 web 应用），**不能**当 web 引擎验证用。
 *
 *  3) 可靠做法（本脚本采用）：`dsh --profile <p> --from-default-profile web --dump-config`。
 *     它调 `initializeProfileFromDefault()` 把同名 profile 替换成 web 模板
 *     （base + web-app）后立刻 dump 退出——不起引擎、不开浏览器，初始化结果与
 *     `dsh web` 的 profile 一致。
 *
 *  4) token 入口 URL 只打在引擎 stdout，第一行形如：
 *     `dsh web: http://127.0.0.1:<port>/?token=<base64url>`（每进程随机）。本脚本把它
 *     落盘到 `<home>\logs\verify-<profile>.log` 再解析。
 *
 *  5) `GET /?token=…` 的实际响应是 **303 + Set-Cookie: dsh-auth-…**（不是 200）；带该
 *     cookie 再 `GET /` 才 200。上一轮记录「/ = 200」是浏览器跟随后看到的结果；本脚本
 *     按「303 → cookie → 200」两步校验。
 *
 *  6) 未认证访问 `/plugins-launcher`、`/rescue` 返回 **401**，正文是 drydock 自己的中文
 *     文案（见 DRYDOCK_401_* 常量），与引擎自身的
 *     `dsh web authentication required; reopen the URL printed by dsh web.` 不同。
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { homedir } from "node:os";
import { gunzipSync } from "node:zlib";

const DEFAULT_HOME = "E:\\harness\\.dsh-test-engine";
const DEFAULT_PROFILE = "t114";
const DEFAULT_PORT = 33080;
/** dsh 的 shipped 模板名（见 dsh-official-bundles PROFILE_TEMPLATES）；它们不能再被 --from-default-profile 当成自定义 profile。 */
const SHIPPED_PROFILE_NAMES = new Set(["acp", "web", "headless", "sdk", "sdk-minimal"]);
const DRYDOCK_PKG = "dsh-drydock";
const CLIENT_MARKER = "dsh-drydock/client.js";
/** 实测 401 正文（/plugins-launcher 与 /rescue 同一段，2026-12-02 dsh 0.2.2-rc.5）：
 *  "未认证：请先在本浏览器打开 DSH 应用（完成 ?token= 登录），再访问 /rescue。\n"
 *  "Unauthorized: open the DSH app in this browser first so it can issue your session cookie.\n" */
const DRYDOCK_401_ZH = "请先在本浏览器打开 DSH 应用";
const DRYDOCK_401_EN = "open the DSH app in this browser first";
const BOOT_TIMEOUT_MS = 60000;

const state = {
	tgz: null,
	profile: DEFAULT_PROFILE,
	port: DEFAULT_PORT,
	home: DEFAULT_HOME,
	keep: false,
	help: false,
	dshBin: null,
	logsDir: null,
	profileDir: null,
	backupDir: null,
	engine: null,
	createdProfile: false,
	workCwd: process.cwd(),
	startedAt: Date.now()
};
const results = [];

// ---------------------------------------------------------------- 输出（PS 5.1 控制台是 GBK，日志保持 ASCII）

const ascii = (value) => String(value).replace(/[^\x20-\x7E]/g, (ch) => "\\u" + ch.codePointAt(0).toString(16).padStart(4, "0"));
const line = (text = "") => process.stdout.write(ascii(text) + "\n");
const pass = (label) => { results.push({ ok: true, label }); line("PASS  " + label); return true; };
const fail = (label, detail = "") => {
	results.push({ ok: false, label });
	line("FAIL  " + label + (detail ? "  |  " + detail : ""));
	return false;
};
const sleepSync = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* 不支持就跳过等待 */ } };
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const readText = (file) => { try { return readFileSync(file, "utf8"); } catch { return ""; } };

// ---------------------------------------------------------------- 参数

function abort(message, code = 2) {
	line("ERROR " + message);
	process.exit(code);
}

function parseArgs(argv) {
	for (let i = 0; i < argv.length; i++) {
		const argument = argv[i];
		const value = (flag) => {
			if (i + 1 >= argv.length) abort("missing value for " + flag);
			return argv[++i];
		};
		if (argument === "--tgz") state.tgz = value("--tgz");
		else if (argument === "--profile") state.profile = value("--profile");
		else if (argument === "--port") state.port = Number(value("--port"));
		else if (argument === "--home") state.home = value("--home");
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

/** 找 dsh 安装的 lib/bin.js：优先环境变量，其次沿 PATH 找 npm 全局布局。纯 Node，不经 .cmd shim。 */
function resolveDshBin() {
	const explicit = process.env.DSH_VERIFY_DSH_BIN;
	if (explicit && existsSync(explicit)) return { path: resolve(explicit), how: "DSH_VERIFY_DSH_BIN" };
	const dirs = (process.env.PATH || "").split(delimiter).filter(Boolean);
	const candidates = [];
	for (const dir of dirs) {
		candidates.push(join(dir, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"));
		candidates.push(join(dir, "..", "lib", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"));
	}
	for (const candidate of candidates) {
		if (existsSync(candidate)) return { path: resolve(candidate), how: "PATH walk" };
	}
	const where = spawnSync("where.exe", ["dsh"], { encoding: "utf8", windowsHide: true, timeout: 10000 });
	for (const raw of String(where.stdout || "").split(/\r?\n/)) {
		const shim = raw.trim();
		if (!shim) continue;
		const dir = shim.replace(/[\\/][^\\/]+$/, "");
		const candidate = join(dir, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
		if (existsSync(candidate)) return { path: resolve(candidate), how: "where.exe dsh" };
	}
	return null;
}

function dshEnv() {
	return { ...process.env, DSH_HOME: state.home, DSH_ENGINE_PORT: String(state.port) };
}

function runDshSync(args, { logFile = null, timeoutMs = 300000 } = {}) {
	let result;
	if (state.dshBin) {
		result = spawnSync(process.execPath, [state.dshBin.path, ...args], {
			env: dshEnv(), cwd: state.workCwd, encoding: "utf8", timeout: timeoutMs,
			windowsHide: true, maxBuffer: 64 * 1024 * 1024
		});
	} else {
		result = spawnSync("dsh", args, {
			env: dshEnv(), cwd: state.workCwd, encoding: "utf8", timeout: timeoutMs,
			windowsHide: true, shell: true, maxBuffer: 64 * 1024 * 1024
		});
	}
	const stdout = String(result.stdout || "");
	const stderr = String(result.stderr || "");
	if (logFile) {
		try { writeFileSync(logFile, "$ dsh " + args.join(" ") + "\nexit=" + result.status + "\n\n" + stdout + stderr, "utf8"); }
		catch { /* 日志写不进去不影响主流程 */ }
	}
	return { status: result.status, signal: result.signal, error: result.error, stdout, stderr };
}

// ---------------------------------------------------------------- 进程 / 端口

function isAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try { process.kill(pid, 0); return true; }
	catch (error) { return error.code === "EPERM"; }
}

/** 读进程映像名 + 命令行（CIM；失败退回 tasklist，此时没有命令行）。 */
function processInfo(pid) {
	const command = "$p = Get-CimInstance Win32_Process -Filter 'ProcessId = " + Number(pid) + "'; "
		+ "if ($null -ne $p) { $p | Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress }";
	const ps = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", command], {
		encoding: "utf8", windowsHide: true, timeout: 20000
	});
	const text = String(ps.stdout || "").trim();
	if (ps.status === 0 && text) {
		try {
			const row = JSON.parse(text);
			return { pid: Number(row.ProcessId), name: String(row.Name || ""), commandLine: String(row.CommandLine || "") };
		} catch { /* 落到 tasklist */ }
	}
	const tl = spawnSync("tasklist", ["/FI", "PID eq " + Number(pid), "/FO", "CSV", "/NH"], {
		encoding: "utf8", windowsHide: true, timeout: 10000
	});
	const matched = String(tl.stdout || "").match(/^"([^"]+)","(\d+)"/m);
	if (matched) return { pid: Number(matched[2]), name: matched[1], commandLine: "" };
	return null;
}

/** 监听指定端口的 pid 列表；netstat 不可用返回 null（读不到 ≠ 空闲）。 */
function findListeners(port) {
	const ns = spawnSync("netstat", ["-ano"], { encoding: "utf8", windowsHide: true, timeout: 30000 });
	if (ns.status !== 0) return null;
	const pids = new Set();
	for (const raw of String(ns.stdout || "").split(/\r?\n/)) {
		const text = raw.trim();
		if (!/^TCP/i.test(text)) continue;
		const cols = text.split(/\s+/);
		if (cols.length < 5) continue;
		if (!/^LISTENING$/i.test(cols[3])) continue;
		if (Number(cols[1].slice(cols[1].lastIndexOf(":") + 1)) !== Number(port)) continue;
		if (Number.isInteger(Number(cols[4]))) pids.add(Number(cols[4]));
	}
	return [...pids];
}

/** 身份校验：映像 node + 命令行确实是 `dsh … --profile <p> … --port <port>`。 */
function engineIdentity(pid) {
	const info = processInfo(pid);
	if (!info) return { ok: false, reason: "cannot read process info for pid " + pid };
	const name = info.name;
	const commandLine = info.commandLine;
	if (!/^node(\.exe)?$/i.test(name)) return { ok: false, reason: "image is " + (name || "?") + ", not node", info };
	if (!commandLine) return { ok: false, reason: "command line unreadable (tasklist fallback), refusing to kill", info };
	const profilePattern = new RegExp("--profile[\\s\"']+" + state.profile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?=\\s|\"|'|$)");
	const portPattern = new RegExp("--port[\\s\"']+" + state.port + "(?=\\s|\"|'|$)");
	const isDsh = /dsh[\\/](lib[\\/])?bin\.js|dsh\.mjs|dsh\.cjs/i.test(commandLine) || /[\\/]dsh(\.cmd|\.ps1)?(\s|$)/i.test(commandLine);
	if (!isDsh) return { ok: false, reason: "command line does not look like dsh", info };
	if (!profilePattern.test(commandLine)) return { ok: false, reason: "command line lacks --profile " + state.profile, info };
	if (!portPattern.test(commandLine)) return { ok: false, reason: "command line lacks --port " + state.port, info };
	return { ok: true, reason: null, info, summary: "node, --profile " + state.profile + ", --port " + state.port };
}

function taskkillTree(pid) {
	const r = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { encoding: "utf8", windowsHide: true, timeout: 30000 });
	return { ok: r.status === 0, detail: String(r.stderr || r.stdout || "").trim() };
}

// ---------------------------------------------------------------- tgz（无第三方依赖的纯 Node 读法）

function cstring(buffer) {
	const end = buffer.indexOf(0);
	return (end === -1 ? buffer : buffer.subarray(0, end)).toString("utf8");
}

/** 从 .tgz 里读一个条目（tar 格式；npm pack 的条目名是 package/...）。找不到返回 null。 */
function readTgzEntry(tgzPath, entryName) {
	const tar = gunzipSync(readFileSync(tgzPath));
	let offset = 0;
	while (offset + 512 <= tar.length) {
		const header = tar.subarray(offset, offset + 512);
		if (header.every((byte) => byte === 0)) return null;
		const name = cstring(header.subarray(0, 100));
		const size = Number.parseInt(cstring(header.subarray(124, 136)).trim() || "0", 8);
		const type = String.fromCharCode(header[156] || 0x30);
		const dataStart = offset + 512;
		if (name === entryName && (type === "0" || type === "\u0000")) {
			return tar.subarray(dataStart, dataStart + size).toString("utf8");
		}
		offset = dataStart + Math.ceil(size / 512) * 512;
	}
	return null;
}

const sha256Of = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const formatBytes = (bytes) => String(bytes) + " B (" + (bytes / 1024 / 1024).toFixed(2) + " MiB)";

// ---------------------------------------------------------------- HTTP

async function httpGet(url, { cookie = null, timeoutMs = 5000 } = {}) {
	const headers = {};
	if (cookie) headers.cookie = cookie;
	const response = await fetch(url, { headers, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
	const body = await response.text();
	return { status: response.status, headers: response.headers, body };
}

function setCookieOf(response) {
	let raw = [];
	if (typeof response.headers.getSetCookie === "function") raw = response.headers.getSetCookie();
	if (raw.length === 0) {
		const single = response.headers.get("set-cookie");
		if (single) raw = [single];
	}
	return raw.filter(Boolean).map((value) => value.split(";")[0].trim()).filter(Boolean).join("; ");
}

// ---------------------------------------------------------------- 主流程

function printHelp() {
	line("usage: node tools/dev/verify-isolated-engine.mjs --tgz <path> [options]");
	line("");
	line("  --tgz <path>      local .tgz to install (required)");
	line("  --profile <name>  profile under the isolated DSH_HOME (default: " + DEFAULT_PROFILE + ")");
	line("  --port <port>     engine port (default: " + DEFAULT_PORT + "; 3080/3081 refused)");
	line("  --home <dir>      isolated DSH_HOME (default: " + DEFAULT_HOME + ")");
	line("  --keep            keep the freshly created profile after the run");
	line("  -h, --help        show this help");
}

function validateOptions() {
	if (state.help) return;
	if (!state.tgz) abort("--tgz is required (see --help)", 2);
	state.tgz = resolve(state.tgz);
	if (!existsSync(state.tgz)) abort("tgz not found: " + state.tgz, 2);
	const stat = statSync(state.tgz);
	if (!stat.isFile()) abort("--tgz is not a file: " + state.tgz, 2);
	if (stat.size <= 0) abort("tgz is empty: " + state.tgz, 2);
	if (!Number.isInteger(state.port) || state.port < 1 || state.port > 65535) abort("invalid --port: " + state.port, 2);
	if (state.port === 3080 || state.port === 3081) abort("refusing to use the user's 3080/3081 port", 2);
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(state.profile)) abort("invalid --profile name: " + state.profile, 2);
	if (SHIPPED_PROFILE_NAMES.has(state.profile.toLowerCase())) {
		abort("--profile must not be a shipped template name (" + [...SHIPPED_PROFILE_NAMES].join(", ") + ")", 2);
	}
	state.home = resolve(state.home);
	const realHome = join(homedir(), ".dsh");
	if (samePath(state.home, realHome) || insidePath(state.home, realHome)) {
		abort("--home must not be the user's real ~/.dsh (got " + state.home + ")", 2);
	}
	state.logsDir = join(state.home, "logs");
	state.profileDir = join(state.home, "profiles", state.profile);
}

async function main() {
	parseArgs(process.argv.slice(2));
	if (state.help) { printHelp(); process.exit(0); }
	validateOptions();

	line("=== verify-isolated-engine (dsh-drydock isolated acceptance) ===");
	line("home    : " + state.home);
	line("profile : " + state.profile + "  ->  " + state.profileDir);
	line("port    : " + state.port);
	line("keep    : " + (state.keep ? "yes (profile kept)" : "no (profile removed at the end)"));
	line("");

	// 1) tgz 存在性 + 字节数 + sha256 + 包内 version
	if (!existsSync(state.tgz)) { fail("tgz exists", state.tgz); return; }
	const size = statSync(state.tgz).size;
	const sha256 = sha256Of(state.tgz);
	pass("tgz exists: " + state.tgz);
	line("      bytes : " + formatBytes(size));
	line("      sha256: " + sha256);
	let tgzPkg = null;
	try {
		const raw = readTgzEntry(state.tgz, "package/package.json");
		if (raw) tgzPkg = JSON.parse(raw);
	} catch (error) {
		fail("read package/package.json from tgz", error.message);
	}
	if (!tgzPkg) fail("tgz contains package/package.json");
	else if (tgzPkg.name !== DRYDOCK_PKG) fail("tgz package name is " + DRYDOCK_PKG, "got " + String(tgzPkg.name));
	else pass("tgz package " + tgzPkg.name + "@" + tgzPkg.version);

	// 2) 隔离环境准备
	mkdirSync(join(state.home, "profiles"), { recursive: true });
	mkdirSync(state.logsDir, { recursive: true });
	state.dshBin = resolveDshBin();
	if (state.dshBin) line("dsh bin : " + state.dshBin.path + "  (" + state.dshBin.how + ")");
	else line("dsh bin : not found on PATH (will call the 'dsh' shim through the shell)");

	// 3) 端口预检：残留的「本脚本上一轮」引擎才允许清掉，其它占用一律不杀
	const listenersBefore = findListeners(state.port);
	if (listenersBefore === null) { fail("port scan available (netstat)"); return; }
	if (listenersBefore.length > 0) {
		line("[pre] port " + state.port + " already listening: pid " + listenersBefore.join(", "));
		let leftover = false;
		for (const pid of listenersBefore) {
			const identity = engineIdentity(pid);
			if (!identity.ok) {
				fail("port " + state.port + " free at start", "pid " + pid + " is not this profile's engine (" + identity.reason + "); refusing to kill");
				return;
			}
			line("[pre] verified leftover engine pid " + pid + " (" + identity.summary + ") -> stopping it");
			const killed = taskkillTree(pid);
			if (!killed.ok) { fail("stop leftover engine pid " + pid, killed.detail); return; }
			leftover = true;
		}
		for (let i = 0; i < 60 && leftover; i++) {
			if ((findListeners(state.port) || []).length === 0) break;
			sleepSync(200);
		}
		if ((findListeners(state.port) || []).length > 0) { fail("port " + state.port + " free after stopping leftover"); return; }
		pass("leftover engine from a previous run stopped, port " + state.port + " free");
	} else {
		pass("port " + state.port + " free at start");
	}

	// 4) 同名 profile 先移开（隔离环境里也保守处理，日志写清备份路径）
	if (existsSync(state.profileDir)) {
		const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+$/, "");
		state.backupDir = join(state.home, "profiles", ".verify-backup-" + state.profile + "-" + stamp);
		try {
			renameSync(state.profileDir, state.backupDir);
			line("[init] existing profile moved aside -> " + state.backupDir);
		} catch (error) {
			fail("move existing profile aside", error.message);
			return;
		}
	}

	// 5) 建全新 web 模板 profile：--from-default-profile web --dump-config（不起引擎）
	const initLog = join(state.logsDir, "verify-" + state.profile + "-init.log");
	const init = runDshSync(["--profile", state.profile, "--from-default-profile", "web", "--dump-config"], {
		logFile: initLog, timeoutMs: 180000
	});
	if (init.error) {
		fail("initialize profile (" + init.error.code + ")", "log: " + initLog);
		return;
	}
	if (init.status !== 0) {
		fail("initialize profile from web template (exit " + init.status + ")", "log: " + initLog + " :: " + ascii((init.stderr || init.stdout).slice(-400)));
		return;
	}
	state.createdProfile = true;
	const profileManifestPath = join(state.profileDir, "package.json");
	let manifest = null;
	try { manifest = JSON.parse(readText(profileManifestPath)); } catch { /* 下面断言会报 */ }
	if (!manifest) {
		fail("fresh profile has package.json", profileManifestPath);
		return;
	}
	const bundles = (manifest.dsh && manifest.dsh.profile && Array.isArray(manifest.dsh.profile.bundles)) ? manifest.dsh.profile.bundles : [];
	if (!bundles.includes("@deepseek-ai/dsh-web-app")) {
		fail("fresh profile uses the web template", "bundles=" + JSON.stringify(bundles) + " log: " + initLog);
		return;
	}
	pass("fresh profile initialized from web template (bundles: " + bundles.join(" + ") + ")");

	// 6) 装 tgz
	const addLog = join(state.logsDir, "verify-" + state.profile + "-add.log");
	const added = runDshSync(["plugin", "--profile", state.profile, "add", state.tgz], { logFile: addLog, timeoutMs: 300000 });
	if (added.error) {
		fail("dsh plugin add (" + added.error.code + ")", "log: " + addLog);
		return;
	}
	if (added.status !== 0) {
		fail("dsh plugin add (exit " + added.status + ")", "log: " + addLog + " :: " + ascii((added.stderr || added.stdout).slice(-400)));
		return;
	}
	pass("dsh plugin add " + state.tgz + " (exit 0)");

	// 6b) profile 里确实登记了 drydock（dependencies + bundles 两层）
	manifest = JSON.parse(readText(profileManifestPath));
	const bundlesAfter = manifest && manifest.dsh && manifest.dsh.profile && Array.isArray(manifest.dsh.profile.bundles) ? manifest.dsh.profile.bundles : [];
	if (!bundlesAfter.includes(DRYDOCK_PKG)) fail("profile bundles include " + DRYDOCK_PKG, "bundles=" + JSON.stringify(bundlesAfter));
	else pass("profile bundles include " + DRYDOCK_PKG);
	const installedManifestPath = join(state.profileDir, "node_modules", DRYDOCK_PKG, "package.json");
	let installedPkg = null;
	try { installedPkg = JSON.parse(readText(installedManifestPath)); } catch { /* 下面断言 */ }
	if (!installedPkg) { fail("installed " + DRYDOCK_PKG + "/package.json exists", installedManifestPath); return; }
	if (tgzPkg && installedPkg.version === tgzPkg.version) {
		pass("installed version matches tgz (" + DRYDOCK_PKG + "@" + installedPkg.version + ")");
	} else {
		fail("installed version matches tgz", "tgz=" + (tgzPkg && tgzPkg.version) + " installed=" + installedPkg.version);
	}

	// 7) 起引擎（后台，stdout/stderr 落 <home>\logs\verify-<profile>.log）
	const engineLog = join(state.logsDir, "verify-" + state.profile + ".log");
	const fd = openSync(engineLog, "w");
	let child;
	try {
		const args = ["--profile", state.profile, "--port", String(state.port), "--no-open"];
		const options = { cwd: state.workCwd, env: dshEnv(), detached: true, windowsHide: true, stdio: ["ignore", fd, fd] };
		child = state.dshBin
			? spawn(process.execPath, [state.dshBin.path, ...args], options)
			: spawn("dsh", args, { ...options, shell: true });
		child.unref();
		state.engine = { child, pid: child.pid, logPath: engineLog };
	} catch (error) {
		fail("spawn engine", error.message);
		return;
	} finally {
		try { closeSync(fd); } catch { /* 子进程已继承 fd */ }
	}
	line("[boot] engine spawned pid " + state.engine.pid + ", log: " + engineLog);
	let earlyExit = null;
	child.once("exit", (code, signal) => { if (!earlyExit) earlyExit = { code, signal }; });

	// 7b) 轮询就绪（最多 60s）：日志里解析带 token 的入口 URL + 端口开始应答
	const base = "http://127.0.0.1:" + state.port;
	let tokenUrl = null;
	let responding = false;
	const deadline = Date.now() + BOOT_TIMEOUT_MS;
	while (Date.now() < deadline) {
		if (!tokenUrl) {
			const logText = readText(engineLog);
			const matched = logText.match(/dsh web:\s*(https?:\/\/\S+)/);
			if (matched) tokenUrl = matched[1].trim();
		}
		if (!responding) {
			try { await httpGet(base + "/", { timeoutMs: 2500 }); responding = true; } catch { /* 还没起来 */ }
		}
		if (tokenUrl && responding) break;
		if (earlyExit) break;
		await sleep(400);
	}
	const logTail = readText(engineLog).trim().split(/\r?\n/).slice(-8).join("\n");
	if (earlyExit) {
		fail("engine stayed up (exited early)", "code=" + earlyExit.code + " signal=" + earlyExit.signal + " log tail: " + ascii(logTail));
		return;
	}
	if (!tokenUrl || !responding) {
		fail("engine ready within " + (BOOT_TIMEOUT_MS / 1000) + "s (token URL parsed + HTTP answering)", "token=" + (tokenUrl ? "yes" : "no") + " responding=" + String(responding) + " log tail: " + ascii(logTail));
		return;
	}
	pass("engine ready, token URL parsed from log: " + tokenUrl.replace(/\?token=.*$/, "?token=<redacted>"));
	line("      " + engineLog + " first line: " + ascii((readText(engineLog).split(/\r?\n/).find((row) => row.trim() !== "") || "").replace(/(token=)[^\s&]+/, "$1<redacted>")));

	// 8) 断言
	// 8a) GET /?token → 303 + Set-Cookie → GET / 带 cookie → 200 且含 drydock 客户端 bundle
	let rootStatus = null;
	let rootHtml = "";
	let chain = "";
	try {
		const first = await httpGet(tokenUrl);
		chain = "GET /?token -> " + first.status;
		if (first.status === 200) {
			rootStatus = first.status;
			rootHtml = first.body;
		} else if (first.status >= 300 && first.status < 400) {
			const cookie = setCookieOf(first);
			chain += " + cookie" + (cookie ? "" : " MISSING");
			const second = await httpGet(base + "/", { cookie });
			chain += " -> " + second.status;
			rootStatus = second.status;
			rootHtml = second.body;
		} else {
			rootStatus = first.status;
		}
	} catch (error) {
		chain = "fetch error: " + error.message;
	}
	if (rootStatus === 200 && rootHtml.includes(CLIENT_MARKER)) {
		pass("GET / with token -> 200, " + rootHtml.length + " B, contains " + CLIENT_MARKER + "  [" + chain + "]");
	} else {
		fail("GET / with token -> 200 + contains " + CLIENT_MARKER, "status=" + rootStatus + " bytes=" + rootHtml.length + " [" + chain + "]");
	}

	// 8b/8c) /plugins-launcher、/rescue 无 token → 401 + drydock 自己的中文文案
	for (const path of ["/plugins-launcher", "/rescue"]) {
		let response = null;
		try { response = await httpGet(base + path); } catch (error) { fail("GET " + path + " (no token) -> 401 with drydock text", error.message); continue; }
		const hasZh = response.body.includes(DRYDOCK_401_ZH);
		const hasEn = response.body.includes(DRYDOCK_401_EN);
		if (response.status === 401 && hasZh) {
			pass("GET " + path + " (no token) -> 401 + drydock zh text  [body " + response.body.length + " B, en-twin=" + hasEn + ": " + ascii(response.body.slice(0, 120)) + "…]");
		} else {
			fail("GET " + path + " (no token) -> 401 + drydock zh text", "status=" + response.status + " zh=" + hasZh + " en=" + hasEn + " body=" + ascii(response.body.slice(0, 200)));
		}
	}

	// 8d) 未知路径 → 404
	try {
		const response = await httpGet(base + "/nope-xyz");
		if (response.status === 404) pass("GET /nope-xyz -> 404");
		else fail("GET /nope-xyz -> 404", "status=" + response.status);
	} catch (error) {
		fail("GET /nope-xyz -> 404", error.message);
	}
}

// ---------------------------------------------------------------- 收尾（无论成败）

function cleanup() {
	line("");
	line("[cleanup] stopping engine / freeing port " + state.port + " / profile removal");
	const pids = new Set();
	const listeners = findListeners(state.port);
	if (listeners === null) fail("port scan (netstat) available during cleanup");
	else for (const pid of listeners) pids.add(pid);
	if (state.engine && Number.isInteger(state.engine.pid) && isAlive(state.engine.pid)) pids.add(state.engine.pid);
	if (pids.size === 0) {
		pass("engine not running / already stopped (no listener on port " + state.port + ")");
	} else {
		for (const pid of pids) {
			const identity = engineIdentity(pid);
			if (!identity.ok) {
				if (state.engine && pid === state.engine.pid) fail("stop spawned pid " + pid + ": identity check failed, NOT killed", identity.reason);
				else line("[cleanup] listener pid " + pid + " is not our engine (" + identity.reason + "); not touched");
				continue;
			}
			line("[stop] pid " + pid + " verified as node + --profile " + state.profile + " + --port " + state.port);
			const killed = taskkillTree(pid);
			if (killed.ok) pass("engine stopped (pid " + pid + ", node, --profile " + state.profile + ")");
			else fail("taskkill pid " + pid, killed.detail);
		}
	}
	let free = false;
	for (let i = 0; i < 100; i++) {
		const now = findListeners(state.port);
		if (now !== null && now.length === 0) { free = true; break; }
		sleepSync(150);
	}
	if (free) pass("port " + state.port + " is free after cleanup");
	else fail("port " + state.port + " is free after cleanup", "listeners: " + JSON.stringify(findListeners(state.port)));
	if (!free) {
		if (state.createdProfile) line("[cleanup] port still busy -> profile kept at " + state.profileDir);
		else line("[cleanup] port still busy -> nothing was created in this run");
		return;
	}
	if (state.engine && Number.isInteger(state.engine.pid) && isAlive(state.engine.pid)) {
		line("[cleanup] warning: spawned pid " + state.engine.pid + " still alive after cleanup");
	}
	if (state.keep && state.createdProfile && existsSync(state.profileDir)) {
		pass("profile kept (--keep): " + state.profileDir);
	} else if (state.keep && !state.createdProfile) {
		line("[cleanup] --keep given but no profile was created in this run");
	} else if (state.createdProfile && existsSync(state.profileDir)) {
		const profilesRoot = join(state.home, "profiles");
		const expected = samePath(state.profileDir, join(profilesRoot, state.profile));
		if (!expected || !insidePath(state.profileDir, profilesRoot)) {
			fail("profile removal path check", "refusing to remove " + state.profileDir);
			return;
		}
		try {
			rmSync(state.profileDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
			pass("profile removed: " + state.profileDir);
		} catch (error) {
			fail("profile removed", error.message + " (" + state.profileDir + ")");
		}
	} else if (!state.createdProfile) {
		pass("no profile created by this run (nothing to remove)");
	}
	if (state.backupDir && existsSync(state.backupDir)) {
		line("[cleanup] previous profile backup kept: " + state.backupDir);
	}
}

function summary() {
	const passed = results.filter((item) => item.ok).length;
	const failed = results.length - passed;
	line("");
	line("=== RESULT: " + passed + " PASS / " + failed + " FAIL  (" + ((Date.now() - state.startedAt) / 1000).toFixed(1) + "s) ===");
	if (failed > 0) {
		line("failed checks:");
		for (const item of results.filter((entry) => !entry.ok)) line("  - " + item.label);
	}
	return failed === 0;
}

process.once("SIGINT", () => {
	line("");
	line("[abort] SIGINT received -> best-effort cleanup");
	try { cleanup(); } catch (error) { line("[abort] cleanup failed: " + error.message); }
	process.exit(130);
});

let exitCode = 0;
try {
	await main();
} catch (error) {
	fail("unexpected error", error && error.stack ? error.stack.split(/\r?\n/)[0] : String(error));
	line(ascii(error && error.stack ? error.stack : String(error)));
} finally {
	try { cleanup(); } catch (error) { fail("cleanup crashed", error.message); }
	exitCode = summary() ? 0 : 1;
}
process.exit(exitCode);
