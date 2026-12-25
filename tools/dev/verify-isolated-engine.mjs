#!/usr/bin/env node
/**
 * verify-isolated-engine.mjs — 隔离测试引擎一条命令验收（drydock 1.3.1 CI 口径）。
 *
 * 流程：本地 tgz → 隔离 DSH_HOME 里建全新 web 模板 profile → 装包 → 起引擎 → 断言 → 停引擎 /
 * 清端口 / 清 profile（除非 --keep）。纯 Node（>=22，内置 fetch）无第三方依赖；不碰用户 3080/3081 与 ~/.dsh。
 *
 * 用法：
 *   node tools/dev/verify-isolated-engine.mjs --tgz <路径> [--profile t114] [--port 33080]
 *        [--home <隔离 DSH_HOME>] [--dsh-prefix <runtime 目录>] [--expected-dsh <版本>]
 *        [--evidence <json 路径>] [--keep] [--reap-leftover]
 *
 * 跨平台（Windows / Linux / macOS）：
 *  - DSH 入口：--dsh-prefix <dir> 解析 <dir>/node_modules/@deepseek-ai/dsh/package.json 的 bin
 *    （字符串或 bin.dsh）；否则 DSH_VERIFY_DSH_BIN；否则纯 Node 扫 PATH（Windows 的 .cmd/.ps1 与
 *    POSIX 的 symlink 都会沿真实路径找到包目录）。找不到 CLI 或版本即 FAIL，不会静默回退。
 *  - 端口：用 Node net 绑定探测是否空闲（不再依赖 netstat）；仅在 --reap-leftover 时才尝试识别并
 *    停止同 profile/同端口的残留 dsh 引擎（Windows netstat/tasklist/PowerShell、Linux /proc、macOS lsof/ps）。
 *  - 进程：只停本次 spawn 的子进程；child.kill(SIGTERM) + 超时 SIGKILL（POSIX，detached 进程组），
 *    Windows 用 taskkill /PID /T /F。PID 存活判断用 process.kill(pid, 0)。
 *
 * 版本感知（读 --dsh-prefix / DSH_VERIFY_DSH_BIN / PATH 解析到的 @deepseek-ai/dsh/package.json 的
 * version；读不到时允许 --expected-dsh 兜底；两者都没有即 FAIL）：
 *  - DSH 0.2.x（旧语义，保留旧断言）：无 token 访问 /plugins-launcher、/rescue → 401 + drydock 自己的
 *    中文文案（DRYDOCK_401_ZH）。带 cookie 的路由尝试后若 200 记 PASS，否则记 SKIP（不伪造 PASS）。
 *  - DSH 0.3.x：webserver 认证先拦截，无 token → 401 + 通用 "unauthorized"；带登录 cookie 后
 *    /plugins-launcher → 200 可解析 JSON、/rescue → 200 HTML。另对真实网关做只读 RPC：
 *    pluginManagerPro/policyStatus（resultType=DrydockPolicy，result.value 即 policy 对象）与
 *    pluginManagerPro/list（result.value.policy），要求 result.ok 且 form=web/adapter=official-web/
 *    mode=local/probe.phase=ok/entries>0。这些断言都不会被伪造。
 *  - 0.2.x 上 RPC 若不可用/结构不同 → 记 SKIP 并带原因（附实际 status/result.ok/error），不会写 PASS。
 *  - profile 名：DSH 内置 web 模板名 "web" 在隔离 DSH_HOME 里是允许的（由 `dsh plugin add` 初始化；
 *    `--from-default-profile` 不接受 shipped 名）。drydock 1.3.1 只对 profile 名 "web" 授予本地 web 策略
 *    （form=web/adapter=official-web/mode=local/probe.phase=ok）；其它自定名（含默认 t114）按设计得到
 *    unknown/safe/read-only 的安全回退。RPC 期望值随 profile 名切换，自定名额外记一条 SKIP
 *    （policy-local-web-profile）说明本地 web 策略未覆盖——CI 要真正断言本地策略请传 --profile web。
 *
 * 证据：--evidence <file> 在运行结束（含失败、含参数/启动前错误）写 JSON，schema=drydock-engine-smoke/1；
 * 字段：generatedAt/result/platform{os,release,arch}/node/dshVersion/drydockVersion/tgz{path,sha256,bytes}/
 * profile/lane/port/authSemantics/checks[{id,status,name,detail}]/failures[{id,name,detail,category}]/skipped。
 * token 一律脱敏；cookie 不落盘。--lane 可选（矩阵 lane 标签，CI 用于区分同名 profile 的多个 lane）。
 * 退出码：0 = 全 PASS（允许 SKIP）；1 = 有 FAIL / 未捕获异常 / 证据写失败；2 = 参数用法错误；130 = SIGINT。
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync,
	realpathSync, renameSync, rmSync, statSync, writeFileSync
} from "node:fs";
import { arch as osArch, homedir, release as osRelease, tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import net from "node:net";

const SCHEMA = "drydock-engine-smoke/1";
const IS_WIN = process.platform === "win32";
const DEFAULT_HOME = IS_WIN ? "E:\\harness\\.dsh-test-engine" : join(tmpdir(), "dsh-test-engine");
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
/** 引擎冷启动预算：0.3 在繁忙 runner 上实测可接近 60s（宿主加载 + 插件探测），参考探针用 180s。 */
const BOOT_TIMEOUT_MS = 180000;

const state = {
	tgz: null,
	profile: DEFAULT_PROFILE,
	port: DEFAULT_PORT,
	home: DEFAULT_HOME,
	keep: false,
	help: false,
	dshPrefix: null,
	expectedDsh: null,
	lane: null,
	reapLeftover: false,
	evidencePath: null,
	evidenceWritten: false,
	dshBin: null,
	dshVersion: null,
	dshVersionSource: null,
	authMode: null,
	drydockVersion: null,
	tgzSha256: null,
	tgzBytes: null,
	logsDir: null,
	profileDir: null,
	backupDir: null,
	engine: null,
	effectivePort: null,
	tokenOrigin: null,
	portKnownFree: false,
	createdProfile: false,
	cleaned: false,
	exitCode: 0,
	workCwd: process.cwd(),
	startedAt: Date.now()
};
/** @type {{id:string,status:"pass"|"fail"|"skip",name:string,detail:string,category?:string}[]} */
const checks = [];

class UsageError extends Error {
	constructor(message, code = 2) { super(message); this.name = "UsageError"; this.code = code; }
}

// ---------------------------------------------------------------- 输出（PS 5.1 控制台可能是 GBK，stdout 保持 ASCII；JSON 证据写 UTF-8 原文）

const ascii = (value) => String(value).replace(/[^\x20-\x7E]/g, (ch) => "\\u" + ch.codePointAt(0).toString(16).padStart(4, "0"));
const line = (text = "") => process.stdout.write(ascii(text) + "\n");
const redact = (value) => String(value ?? "").replace(/([?&]token=)[^&\s]+/gi, "$1<redacted>").replace(/(token["']?\s*[:=]\s*["']?)[A-Za-z0-9_%-]+/gi, "$1<redacted>");
const preview = (value, max = 240) => redact(String(value ?? "").replace(/\s+/g, " ").trim()).slice(0, max);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const readText = (file) => { try { return readFileSync(file, "utf8"); } catch { return ""; } };
const readJson = (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };

function record(status, id, name, detail = "", category = null) {
	const entry = { id, status, name, detail: redact(detail) };
	if (status === "fail") entry.category = category || "other";
	checks.push(entry);
	if (status === "fail") {
		line("FAIL  " + name + (detail ? "  |  " + detail : "") + "  [" + id + "]");
		if (!state.exitCode) state.exitCode = 1;
	} else if (status === "skip") {
		line("SKIP  " + name + (detail ? "  |  " + detail : "") + "  [" + id + "]");
	} else {
		line("PASS  " + name + (detail ? "  |  " + detail : ""));
	}
	return status !== "fail";
}
const pass = (id, name, detail = "") => record("pass", id, name, detail);
const fail = (id, name, detail = "", category = "other") => record("fail", id, name, detail, category);
const skip = (id, name, detail = "") => record("skip", id, name, detail);

// ---------------------------------------------------------------- 路径比较（Windows 不区分大小写，POSIX 区分）

const normCompare = (value) => { const absolute = resolve(value); return IS_WIN ? absolute.toLowerCase() : absolute; };
const samePath = (a, b) => normCompare(a) === normCompare(b);
function insidePath(child, parent) {
	const rel = relative(normCompare(parent), normCompare(child));
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

// ---------------------------------------------------------------- 参数

function printHelp() {
	line("usage: node tools/dev/verify-isolated-engine.mjs --tgz <path> [options]");
	line("");
	line("  --tgz <path>          local drydock .tgz to install (required)");
	line("  --profile <name>      profile under the isolated DSH_HOME (default: " + DEFAULT_PROFILE + "); 'web' = shipped web template,");
	line("                        the only profile name drydock grants the local web policy (form=web/official-web/local)");
	line("  --port <port>         engine port (default: " + DEFAULT_PORT + "; 3080/3081 refused)");
	line("  --home <dir>          isolated DSH_HOME (default: " + DEFAULT_HOME + ")");
	line("  --dsh-prefix <dir>    directory containing node_modules/@deepseek-ai/dsh (CI runtime prefix)");
	line("  --expected-dsh <ver>  assert the runtime version and use it if package.json has no version");
	line("  --lane <label>        optional matrix lane label (e.g. windows-2025|0.3.0-rc.5|node24), stored in evidence");
	line("  --evidence <file>     write JSON evidence (schema " + SCHEMA + ") even on failure");
	line("  --keep                keep the freshly created profile after the run");
	line("  --reap-leftover       allow stopping a verified leftover engine of the SAME profile+port");
	line("  -h, --help            show this help");
	line("");
	line("exit: 0 = all checks pass (skips allowed); 1 = failures; 2 = usage error; 130 = SIGINT");
}

function prescanEvidence(argv) {
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "--evidence" && i + 1 < argv.length) return argv[i + 1];
		if (argv[i].startsWith("--evidence=")) return argv[i].slice("--evidence=".length);
	}
	return null;
}

function parseArgs(argv) {
	for (let i = 0; i < argv.length; i++) {
		let argument = argv[i];
		let inline = null;
		if (argument.startsWith("--") && argument.includes("=")) {
			const eq = argument.indexOf("=");
			inline = argument.slice(eq + 1);
			argument = argument.slice(0, eq);
		}
		const value = (flag) => {
			if (inline !== null) return inline;
			if (i + 1 >= argv.length) throw new UsageError("missing value for " + flag);
			return argv[++i];
		};
		if (argument === "--tgz") state.tgz = value("--tgz");
		else if (argument === "--profile") state.profile = value("--profile");
		else if (argument === "--port") state.port = Number(value("--port"));
		else if (argument === "--home") state.home = value("--home");
		else if (argument === "--dsh-prefix") state.dshPrefix = value("--dsh-prefix");
		else if (argument === "--expected-dsh") state.expectedDsh = value("--expected-dsh");
		else if (argument === "--lane") state.lane = value("--lane");
		else if (argument === "--evidence") state.evidencePath = resolve(value("--evidence"));
		else if (argument === "--keep") state.keep = true;
		else if (argument === "--reap-leftover") state.reapLeftover = true;
		else if (argument === "--help" || argument === "-h") state.help = true;
		else throw new UsageError("unknown argument: " + argument);
	}
}

function validateOptions() {
	if (state.help) return;
	if (!state.tgz) throw new UsageError("--tgz is required (see --help)");
	state.tgz = resolve(state.tgz);
	if (!existsSync(state.tgz)) throw new UsageError("tgz not found: " + state.tgz);
	const stat = statSync(state.tgz);
	if (!stat.isFile()) throw new UsageError("--tgz is not a file: " + state.tgz);
	if (stat.size <= 0) throw new UsageError("tgz is empty: " + state.tgz);
	if (!Number.isInteger(state.port) || state.port < 1 || state.port > 65535) throw new UsageError("invalid --port: " + state.port);
	if (state.port === 3080 || state.port === 3081) throw new UsageError("refusing to use the user's 3080/3081 port");
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(state.profile)) throw new UsageError("invalid --profile name: " + state.profile);
	// drydock 1.3.1 的本地 web 策略只授予内置 profile 名 "web"（desktop 只读）；自定 profile 名按设计得到
	// unknown/safe/read-only 回退。因此允许 --profile web（隔离 DSH_HOME 下由 dsh plugin add 初始化 shipped web 模板），
	// 其它 shipped 模板名（acp/headless/sdk/sdk-minimal）仍拒绝。
	const shippedLower = state.profile.toLowerCase();
	if (SHIPPED_PROFILE_NAMES.has(shippedLower) && state.profile !== "web") {
		throw new UsageError("--profile must not be a shipped template name (" + [...SHIPPED_PROFILE_NAMES].join(", ") + "); only 'web' is allowed as the built-in web profile");
	}
	if (state.expectedDsh !== null && !/^v?\d+\.\d+\.\d+/.test(state.expectedDsh)) throw new UsageError("invalid --expected-dsh version: " + state.expectedDsh);
	if (state.lane !== null) {
		state.lane = String(state.lane).trim();
		if (!state.lane || state.lane.length > 120 || /[\r\n\t]/.test(state.lane)) throw new UsageError("invalid --lane label (1-120 chars, no control chars)");
	}
	state.home = resolve(state.home);
	const realHome = join(homedir(), ".dsh");
	if (samePath(state.home, realHome) || insidePath(state.home, realHome)) {
		throw new UsageError("--home must not be the user's real ~/.dsh (got " + state.home + ")");
	}
	state.logsDir = join(state.home, "logs");
	state.profileDir = join(state.home, "profiles", state.profile);
}

// ---------------------------------------------------------------- dsh 入口定位（纯 Node；不调用 where.exe）

/** 校验一个 @deepseek-ai/dsh 包目录，解析其 bin（字符串或 bin.dsh）为 JS 入口。 */
function dshFromPackageDir(pkgDir, how) {
	const pkg = readJson(join(pkgDir, "package.json"));
	if (!pkg || pkg.name !== "@deepseek-ai/dsh") return null;
	const binField = typeof pkg.bin === "string" ? pkg.bin : (pkg.bin && typeof pkg.bin === "object" ? pkg.bin.dsh : null);
	if (typeof binField !== "string" || !binField) return null;
	const binPath = resolve(pkgDir, binField);
	if (!existsSync(binPath)) return null;
	return { path: binPath, version: typeof pkg.version === "string" ? pkg.version : null, how };
}

/** 从入口文件所在目录向上找最近的 package.json（name=@deepseek-ai/dsh），给 DSH_VERIFY_DSH_BIN / symlink 用。 */
function walkUpDshPackage(startDir, how) {
	let dir = resolve(startDir);
	for (let i = 0; i < 8; i++) {
		const found = dshFromPackageDir(dir, how);
		if (found) return found;
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return null;
}

const realOrSame = (file) => { try { return realpathSync(file); } catch { return file; } };

/** .cmd/.ps1/sh shim 的文本兜底：抓出其中写死的 ...@deepseek-ai/dsh/...js 路径（npm/pnpm 全局布局）。 */
function dshFromShimText(text, dir, how) {
	const matches = String(text || "").match(/[^\s"'=]*@deepseek-ai[\\/]dsh[\\/][^\s"'}]*?\.(?:m?js|cjs)/g) || [];
	for (const raw of matches) {
		let rel = raw.replace(/^"|"$/g, "");
		rel = rel.replace(/^%~dp0[\\/]?/i, "").replace(/^%dp0%[\\/]?/i, "").replace(/^\$basedir[\\/]?/, "").replace(/^\$\{basedir\}[\\/]?/, "");
		if (!rel || /%[^%]+%|\$[A-Za-z_{]/.test(rel)) continue;
		let candidate = isAbsolute(rel) ? rel : join(dir, rel);
		if (!existsSync(candidate)) candidate = join(dir, rel.replace(/[\\/]/g, "/"));
		if (!existsSync(candidate)) continue;
		const pkg = walkUpDshPackage(dirname(candidate), how);
		if (pkg) return pkg;
		return { path: resolve(candidate), version: null, how };
	}
	return null;
}

function resolveDsh() {
	// 1) --dsh-prefix：CI 传入的 runtime 前缀（node_modules 安装布局）
	if (state.dshPrefix !== null) {
		const root = resolve(state.dshPrefix);
		const found = dshFromPackageDir(join(root, "node_modules", "@deepseek-ai", "dsh"), "--dsh-prefix")
			|| dshFromPackageDir(root, "--dsh-prefix");
		if (found) return found;
		return { error: "no @deepseek-ai/dsh with a resolvable bin under --dsh-prefix " + root + " (expected node_modules/@deepseek-ai/dsh/package.json)" };
	}
	// 2) DSH_VERIFY_DSH_BIN：显式 JS 入口（沿目录向上找包版本）
	const explicit = (process.env.DSH_VERIFY_DSH_BIN || "").trim();
	if (explicit) {
		const bin = resolve(explicit);
		if (!existsSync(bin)) return { error: "DSH_VERIFY_DSH_BIN points to a missing file: " + bin };
		const pkg = walkUpDshPackage(dirname(bin), "DSH_VERIFY_DSH_BIN");
		if (pkg) return pkg;
		return { path: bin, version: null, how: "DSH_VERIFY_DSH_BIN" };
	}
	// 3) PATH（纯 Node 扫描：npm 全局 sibling / lib/node_modules / symlink realpath / shim 文本）
	const dirs = (process.env.PATH || "").split(delimiter).map((entry) => entry.replace(/^"|"$/g, "")).filter(Boolean);
	const shimNames = IS_WIN ? ["dsh.cmd", "dsh.ps1", "dsh"] : ["dsh"];
	for (const dir of dirs) {
		const direct = dshFromPackageDir(join(dir, "node_modules", "@deepseek-ai", "dsh"), "PATH walk")
			|| dshFromPackageDir(join(dir, "..", "lib", "node_modules", "@deepseek-ai", "dsh"), "PATH walk")
			|| dshFromPackageDir(join(dir, "global", "5", "node_modules", "@deepseek-ai", "dsh"), "PATH walk");
		if (direct) return direct;
		for (const name of shimNames) {
			const shim = join(dir, name);
			let stat = null;
			try { stat = statSync(shim); } catch { /* absent */ }
			if (!stat || !stat.isFile()) continue;
			const real = realOrSame(shim);
			if (/\.(?:m?js|cjs)$/i.test(real)) {
				const pkg = walkUpDshPackage(dirname(real), "PATH walk");
				if (pkg) return pkg;
				return { path: resolve(real), version: null, how: "PATH walk (" + name + ")" };
			}
			if (IS_WIN && /\.(?:cmd|ps1|bat)$/i.test(name)) {
				const fromShim = dshFromShimText(readText(shim), dir, "PATH walk (" + name + " shim)");
				if (fromShim) return fromShim;
			}
			// POSIX 上非 symlink 的 shell shim 常写 basedir + node .../dsh/...js
			if (!IS_WIN && name === "dsh") {
				const fromShim = dshFromShimText(readText(shim), dir, "PATH walk (shim)");
				if (fromShim) return fromShim;
			}
		}
	}
	return { error: "cannot locate the DSH CLI; pass --dsh-prefix <runtime dir>, set DSH_VERIFY_DSH_BIN, or put dsh on PATH" };
}

function dshEnv() {
	return { ...process.env, DSH_HOME: state.home, DSH_ENGINE_PORT: String(state.port) };
}

function runDshSync(args, { logFile = null, timeoutMs = 300000 } = {}) {
	const result = spawnSync(process.execPath, [state.dshBin.path, ...args], {
		env: dshEnv(), cwd: state.workCwd, encoding: "utf8", timeout: timeoutMs,
		windowsHide: true, maxBuffer: 64 * 1024 * 1024
	});
	const stdout = String(result.stdout || "");
	const stderr = String(result.stderr || "");
	if (logFile) {
		try { writeFileSync(logFile, "$ dsh " + args.join(" ") + "\nexit=" + result.status + "\n\n" + stdout + stderr, "utf8"); }
		catch { /* 日志写不进去不影响主流程 */ }
	}
	return { status: result.status, signal: result.signal, error: result.error, stdout, stderr };
}

// ---------------------------------------------------------------- 进程 / 端口（Node 原生，跨平台）

function isAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try { process.kill(pid, 0); return true; }
	catch (error) { return error.code === "EPERM"; }
}

async function waitFor(predicate, timeoutMs, intervalMs = 150) {
	const until = Date.now() + timeoutMs;
	for (;;) {
		let value = false;
		try { value = await predicate(); } catch { value = false; }
		if (value) return true;
		if (Date.now() >= until) return false;
		await sleep(intervalMs);
	}
}

/** 尝试在 127.0.0.1:<port> 上 listen；EADDRINUSE 即被占用。不杀任何东西。 */
function canBind(port) {
	return new Promise((done) => {
		const server = net.createServer();
		let finished = false;
		const finish = (result) => { if (finished) return; finished = true; try { server.close(); } catch { /* ignore */ } done(result); };
		server.once("error", (error) => finish({ free: false, code: error.code || String(error) }));
		try {
			server.listen({ port, host: "127.0.0.1", exclusive: true }, () => finish({ free: true, code: null }));
		} catch (error) { finish({ free: false, code: error.code || String(error) }); }
	});
}

/** 读进程映像名 + 命令行（仅 --reap-leftover 需要）。Windows 用 CIM/tasklist，Linux 用 /proc，macOS 用 ps。 */
function processInfo(pid) {
	if (IS_WIN) {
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
	if (process.platform === "linux" && existsSync("/proc/" + pid + "/cmdline")) {
		let raw = "";
		try { raw = readFileSync("/proc/" + pid + "/cmdline", "utf8"); } catch { return null; }
		const args = raw.split("\0").filter((part) => part.length > 0);
		if (args.length === 0) return null;
		let name = "node";
		try { name = basename(args[0]); } catch { /* keep default */ }
		return { pid, name, commandLine: args.join(" ") };
	}
	const ps = spawnSync("ps", ["-p", String(pid), "-o", "args="], { encoding: "utf8", timeout: 10000 });
	const commandLine = String(ps.stdout || "").trim();
	if (ps.status !== 0 || !commandLine) return null;
	const comm = spawnSync("ps", ["-p", String(pid), "-o", "comm="], { encoding: "utf8", timeout: 10000 });
	let name = String(comm.stdout || "").trim() || commandLine.split(/\s+/)[0];
	return { pid, name, commandLine };
}

/** 监听指定端口的 pid 列表（诊断 / --reap-leftover 用）。读不到返回 null（读不到 ≠ 空闲）。 */
function findListeners(port) {
	if (IS_WIN) {
		const ns = spawnSync("netstat", ["-ano"], { encoding: "utf8", windowsHide: true, timeout: 30000 });
		if (ns.error || ns.status !== 0) return null;
		const pids = new Set();
		for (const raw of String(ns.stdout || "").split(/\r?\n/)) {
			const text = raw.trim();
			if (!/^TCP/i.test(text)) continue;
			const cols = text.split(/\s+/);
			if (cols.length < 5 || !/^LISTENING$/i.test(cols[3])) continue;
			if (Number(cols[1].slice(cols[1].lastIndexOf(":") + 1)) !== Number(port)) continue;
			if (Number.isInteger(Number(cols[4]))) pids.add(Number(cols[4]));
		}
		return [...pids];
	}
	if (process.platform === "linux") {
		const inodes = new Set();
		for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
			let text = "";
			try { text = readFileSync(file, "utf8"); } catch { continue; }
			for (const row of text.split("\n").slice(1)) {
				const cols = row.trim().split(/\s+/);
				if (cols.length < 10 || cols[3] !== "0A") continue;
				const local = cols[1];
				const portHex = local.slice(local.lastIndexOf(":") + 1);
				if (Number.parseInt(portHex, 16) !== Number(port)) continue;
				if (/^\d+$/.test(cols[9])) inodes.add(cols[9]);
			}
		}
		if (inodes.size === 0) return [];
		const pids = new Set();
		let entries = [];
		try { entries = readdirSync("/proc"); } catch { return [...pids]; }
		for (const entry of entries) {
			if (!/^\d+$/.test(entry)) continue;
			let fds = [];
			try { fds = readdirSync("/proc/" + entry + "/fd"); } catch { continue; }
			for (const fd of fds) {
				let target = "";
				try { target = readlinkSync("/proc/" + entry + "/fd/" + fd); } catch { continue; }
				const matched = /^socket:\[(\d+)\]$/.exec(target);
				if (matched && inodes.has(matched[1])) { pids.add(Number(entry)); break; }
			}
		}
		return [...pids];
	}
	// darwin 及其它 POSIX：lsof（macOS 自带；没有就返回 null，主流程只用 net 绑定探测，不依赖它）
	const r = spawnSync("lsof", ["-nP", "-iTCP:" + port, "-sTCP:LISTEN", "-t"], { encoding: "utf8", timeout: 15000 });
	if (r.error) return null;
	if (r.status !== 0 && !String(r.stdout || "").trim()) return [];
	return [...new Set(String(r.stdout || "").split(/\r?\n/).map((row) => Number(row.trim())).filter((n) => Number.isInteger(n) && n > 0))];
}

/** 身份校验：映像是 node + 命令行确实是 `dsh … --profile <p> … --port <port>`（仅 --reap-leftover 用）。 */
function engineIdentity(pid) {
	const info = processInfo(pid);
	if (!info) return { ok: false, reason: "cannot read process info for pid " + pid };
	const name = String(info.name || "").split(/[\\/]/).pop();
	const commandLine = info.commandLine;
	if (!/^node([0-9.]*)?(\.exe)?$/i.test(name) && !/^nodejs(\.exe)?$/i.test(name)) return { ok: false, reason: "image is " + (name || "?") + ", not node", info };
	if (!commandLine) return { ok: false, reason: "command line unreadable, refusing to kill", info };
	const profilePattern = new RegExp("--profile[\\s\"']+" + state.profile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?=\\s|\"|'|$)");
	const portPattern = new RegExp("--port[\\s\"']+" + state.port + "(?=\\s|\"|'|$)");
	const isDsh = /dsh[\\/](lib[\\/])?bin\.js|dsh\.mjs|dsh\.cjs|@deepseek-ai[\\/]dsh/i.test(commandLine) || /[\\/]dsh(\.cmd|\.ps1)?(\s|$)/i.test(commandLine);
	if (!isDsh) return { ok: false, reason: "command line does not look like dsh", info };
	if (!profilePattern.test(commandLine)) return { ok: false, reason: "command line lacks --profile " + state.profile, info };
	if (!portPattern.test(commandLine)) return { ok: false, reason: "command line lacks --port " + state.port, info };
	return { ok: true, reason: null, info, summary: "node, --profile " + state.profile + ", --port " + state.port };
}

function taskkillTree(pid) {
	const r = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { encoding: "utf8", windowsHide: true, timeout: 30000 });
	return { ok: r.status === 0, detail: String(r.stderr || r.stdout || "").trim() };
}

/** 只停本次 spawn 的子进程：POSIX SIGTERM → 超时 SIGKILL（detached 进程组），Windows taskkill /T /F。 */
async function stopOwnEngine() {
	const engine = state.engine;
	if (!engine || !Number.isInteger(engine.pid)) return { status: "not-spawned" };
	const pid = engine.pid;
	if (!isAlive(pid)) return { status: "already-stopped" };
	if (IS_WIN) {
		const killed = taskkillTree(pid);
		const gone = await waitFor(() => !isAlive(pid), 12000, 200);
		// taskkill 的本地化输出在非 UTF-8 控制台下会是乱码，只在失败时带 detail（成功不带）
		return { status: gone ? "stopped" : "still-alive", detail: gone ? "" : killed.detail, forced: true };
	}
	try { process.kill(pid, "SIGTERM"); } catch (error) { if (error.code === "ESRCH") return { status: "already-stopped" }; }
	await waitFor(() => !isAlive(pid), 8000, 150);
	let forced = false;
	if (isAlive(pid)) {
		forced = true;
		try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
		await waitFor(() => !isAlive(pid), 6000, 150);
	}
	return { status: isAlive(pid) ? "still-alive" : "stopped", forced };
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

// ---------------------------------------------------------------- HTTP（内置 fetch）

async function httpGet(url, { cookie = null, timeoutMs = 8000 } = {}) {
	const headers = {};
	if (cookie) headers.cookie = cookie;
	const response = await fetch(url, { headers, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
	const body = await response.text();
	return { status: response.status, headers: response.headers, body };
}

/** 登录 / 首个请求可能撞上引擎冷启动（实测 --profile web 首登偶发 >8s），有限重试；持续失败照常 FAIL。 */
async function httpGetRetry(url, options = {}, attempts = 3) {
	let lastError = null;
	for (let attempt = 1; attempt <= attempts; attempt++) {
		try { return await httpGet(url, options); }
		catch (error) { lastError = error; if (attempt < attempts) await sleep(1200); }
	}
	throw lastError;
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

/** 从首页 HTML 里找 drydock client.js 的 URL（0.3 实测形如 plugins/??dsh-drydock/client.js&rev=...）。 */
function clientJsCandidates(html) {
	const out = [];
	const seen = new Set();
	const add = (value) => {
		if (!value) return;
		const v = String(value).replace(/&amp;/g, "&").replace(/^["']|["']$/g, "");
		if (v && !seen.has(v)) { seen.add(v); out.push(v); }
	};
	const combo = html.match(/[\w./-]*plugins\/\?\?dsh-drydock\/client\.js(?:&amp;|&)rev=[0-9a-f]+/i);
	if (combo) add(combo[0]);
	const tag = html.match(/(?:src|href)="([^"]*dsh-drydock[^"]*client\.js[^"]*)"/i);
	if (tag) add(tag[1]);
	const rev = html.match(/[?&](?:amp;)?rev=([0-9a-f]{6,})/i);
	if (rev) add("plugins/??dsh-drydock/client.js&rev=" + rev[1]);
	add("plugins/??dsh-drydock/client.js");
	add("plugins/dsh-drydock/client.js");
	return out;
}

// ---------------------------------------------------------------- 版本语义

function parseDshVersion(version) {
	const matched = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(version || "").trim());
	if (!matched) return null;
	return { major: Number(matched[1]), minor: Number(matched[2]), patch: Number(matched[3]), pre: matched[4] || null };
}

// ---------------------------------------------------------------- RPC（只读；真实调用网关）

function errText(error) {
	if (!error) return "";
	if (typeof error === "string") return error;
	return String(error.code || "") + (error.message ? " " + error.message : "");
}

async function rpcCall(base, cookie, method, args = {}) {
	const rpcId = "smoke-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8);
	const t0 = Date.now();
	let response = null;
	let text = "";
	try {
		response = await fetch(base.replace(/\/+$/, "") + "/api/" + method, {
			method: "POST",
			headers: { "content-type": "application/json", cookie },
			body: JSON.stringify({ type: "client-request", rpcId, method, payload: { args } }),
			redirect: "manual",
			signal: AbortSignal.timeout(15000)
		});
		text = await response.text();
	} catch (error) {
		return { httpStatus: 0, ms: Date.now() - t0, ok: null, value: null, error: { message: error.message }, transportError: error.message, bodyPreview: "" };
	}
	let json = null;
	try { json = JSON.parse(text); } catch { /* leave null */ }
	const result = json && typeof json === "object" ? json.result : null;
	return {
		httpStatus: response.status,
		ms: Date.now() - t0,
		ok: result && result.ok !== undefined ? result.ok : null,
		value: result ? result.value : null,
		error: result ? result.error : null,
		bodyPreview: text.slice(0, 300)
	};
}

function policyFields(policy) {
	if (!policy || typeof policy !== "object") return "policy=(none)";
	return "form=" + policy.form + " adapter=" + policy.adapter + " mode=" + policy.mode + " code=" + policy.code + " probe.phase=" + (policy.probe && policy.probe.phase);
}

function failureSuffix(rpc) {
	return (rpc.transportError ? " transport=" + rpc.transportError : "")
		+ (rpc.error ? " error=" + errText(rpc.error) : "")
		+ (rpc.bodyPreview ? " body=" + preview(rpc.bodyPreview, 160) : "");
}

/**
 * 0.3 只读 RPC 验证；0.2 只尝试、不可用/结构不同时 SKIP（带原因）。
 *
 * 期望值按 profile 名区分（drydock 1.3.1 的设计）：只有内置 `web` profile 得到
 * form=web / adapter=official-web / mode=local / code=ok / probe.phase=ok 的本地策略；
 * 其它自定 profile 名（含默认 t114）按设计得到 unknown/safe/read-only/unverified 的安全回退。
 * 两种情形都真调网关、真断言，不伪造：自定 profile 额外记一条 SKIP 说明「本地 web 策略未在本 profile 上覆盖」。
 */
async function checkPolicyRpc(base, cookie, newAuth) {
	const webProfile = state.profile === "web";

	// pluginManagerPro/policyStatus：resultType 是 DrydockPolicy → result.value 直接是 policy 对象（不是 {policy}）
	const status = await rpcCall(base, cookie, "pluginManagerPro/policyStatus");
	const statusPolicy = status.value && typeof status.value === "object" ? status.value : null;
	const statusName = webProfile
		? "RPC pluginManagerPro/policyStatus -> ok, form=web, adapter=official-web, mode=local, probe.phase=ok"
		: "RPC pluginManagerPro/policyStatus -> ok, safe read-only fallback for non-web profile '" + state.profile + "'";
	const statusLocalGood = status.httpStatus === 200 && status.ok === true && statusPolicy !== null
		&& statusPolicy.form === "web" && statusPolicy.adapter === "official-web" && statusPolicy.mode === "local"
		&& Boolean(statusPolicy.probe) && statusPolicy.probe.phase === "ok";
	const statusSafeGood = status.httpStatus === 200 && status.ok === true && statusPolicy !== null
		&& statusPolicy.form === "unknown" && statusPolicy.adapter === "safe" && statusPolicy.mode === "read-only"
		&& statusPolicy.code === "unverified" && Boolean(statusPolicy.probe) && statusPolicy.probe.phase === "unknown";
	const statusExpected = webProfile ? statusLocalGood : statusSafeGood;
	const statusLegacyGood = status.httpStatus === 200 && status.ok === true && statusPolicy !== null
		&& statusPolicy.form === "web" && statusPolicy.mode === "local";
	// RPC 可用且返回了可识别的策略对象（form+mode）时，0.2 也不能把「不是 local」当 SKIP：
	// 2026-12-25 macOS-15-Intel + DSH 0.2.2-rc.5 实测返回 web/safe/read-only/probe-failed，
	// 那是真实的环境差异（本应报 policy-not-local），不是旧版 RPC 不可用/形状不同。
	const statusUsableShape = statusPolicy !== null && typeof statusPolicy === "object"
		&& typeof statusPolicy.form === "string" && typeof statusPolicy.mode === "string";
	if (statusExpected) {
		pass("rpc-policy-status", statusName, "http=200 result.ok=true " + policyFields(statusPolicy) + " (" + status.ms + "ms)");
	} else if (newAuth || statusLegacyGood || statusUsableShape) {
		fail("rpc-policy-status", statusName, "http=" + status.httpStatus + " result.ok=" + status.ok + " " + policyFields(statusPolicy)
			+ " capabilities.local.allow=" + (statusPolicy && statusPolicy.capabilities && statusPolicy.capabilities.local ? statusPolicy.capabilities.local.allow : "(none)")
			+ failureSuffix(status), "policy-not-local");
	} else {
		skip("rpc-policy-status", statusName, "DSH " + state.dshVersion + " (legacy line): RPC not usable/shape differs — http=" + status.httpStatus + " result.ok=" + status.ok + " " + policyFields(statusPolicy) + failureSuffix(status));
	}

	// pluginManagerPro/list：policy 嵌在整份 snapshot 的 value.policy 里，value.entries 是数组
	const list = await rpcCall(base, cookie, "pluginManagerPro/list");
	const listValue = list.value && typeof list.value === "object" ? list.value : null;
	const listPolicy = listValue && listValue.policy && typeof listValue.policy === "object" ? listValue.policy : null;
	const entries = listValue && Array.isArray(listValue.entries) ? listValue.entries.length : null;
	const listName = webProfile
		? "RPC pluginManagerPro/list -> ok, value.policy local web, entries > 0"
		: "RPC pluginManagerPro/list -> ok, value.policy safe read-only fallback, entries > 0";
	const listLocalGood = list.httpStatus === 200 && list.ok === true && listPolicy !== null
		&& listPolicy.form === "web" && listPolicy.adapter === "official-web" && listPolicy.mode === "local"
		&& typeof entries === "number" && entries > 0;
	const listSafeGood = list.httpStatus === 200 && list.ok === true && listPolicy !== null
		&& listPolicy.form === "unknown" && listPolicy.adapter === "safe" && listPolicy.mode === "read-only"
		&& typeof entries === "number" && entries > 0;
	const listExpected = webProfile ? listLocalGood : listSafeGood;
	const listLegacyGood = list.httpStatus === 200 && list.ok === true && listPolicy !== null
		&& listPolicy.form === "web" && listPolicy.mode === "local";
	const listUsableShape = listPolicy !== null && typeof listPolicy === "object"
		&& typeof listPolicy.form === "string" && typeof listPolicy.mode === "string"
		&& typeof entries === "number";
	const listDetail = "http=" + list.httpStatus + " result.ok=" + list.ok + " " + policyFields(listPolicy) + " entries=" + (entries === null ? "(not-an-array)" : entries) + failureSuffix(list);
	if (listExpected) {
		pass("rpc-list", listName, "http=200 result.ok=true " + policyFields(listPolicy) + " entries=" + entries + " (" + list.ms + "ms)");
	} else if (newAuth || listLegacyGood || listUsableShape) {
		fail("rpc-list", listName, listDetail, "policy-not-local");
	} else {
		skip("rpc-list", listName, "DSH " + state.dshVersion + " (legacy line): RPC not usable/shape differs — " + listDetail);
	}

	if (newAuth && !webProfile) {
		skip("policy-local-web-profile", "local web policy exercised via RPC (form=web, adapter=official-web, mode=local, probe.phase=ok)",
			"profile '" + state.profile + "' is not DSH's built-in web profile, so drydock 1.3.1 intentionally returns the safe read-only policy; pass --profile web inside an isolated DSH_HOME to assert the local web policy");
	}
}

// ---------------------------------------------------------------- 主流程

async function main() {
	parseArgs(process.argv.slice(2));
	if (state.help) { printHelp(); return; }
	validateOptions();

	line("=== verify-isolated-engine (dsh-drydock isolated acceptance) ===");
	line("home    : " + state.home);
	line("profile : " + state.profile + "  ->  " + state.profileDir);
	line("port    : " + state.port);
	line("keep    : " + (state.keep ? "yes (profile kept)" : "no (profile removed at the end)"));
	if (state.dshPrefix !== null) line("dshPrefix: " + resolve(state.dshPrefix));
	if (state.expectedDsh !== null) line("expectedDsh: " + state.expectedDsh);
	if (state.lane !== null) line("lane    : " + state.lane);
	line("evidence: " + (state.evidencePath || "(not requested)"));
	line("");

	// 1) tgz 存在性 + 字节数 + sha256 + 包内 version
	let tgzStat = null;
	try { tgzStat = statSync(state.tgz); } catch { /* below */ }
	if (!tgzStat || !tgzStat.isFile()) { fail("tgz-exists", "tgz exists and is a file", state.tgz, "tgz-input"); return; }
	if (tgzStat.size <= 0) { fail("tgz-exists", "tgz is non-empty", state.tgz, "tgz-input"); return; }
	state.tgzBytes = tgzStat.size;
	try { state.tgzSha256 = sha256Of(state.tgz); } catch (error) { fail("tgz-exists", "tgz readable", error.message, "tgz-input"); return; }
	pass("tgz-exists", "tgz exists: " + state.tgz);
	line("      bytes : " + formatBytes(state.tgzBytes));
	line("      sha256: " + state.tgzSha256);
	let tgzPkg = null;
	try {
		const raw = readTgzEntry(state.tgz, "package/package.json");
		if (raw) tgzPkg = JSON.parse(raw);
	} catch (error) {
		fail("tgz-package-json", "tgz contains readable package/package.json", error.message, "tgz-input");
		return;
	}
	if (!tgzPkg) { fail("tgz-package-json", "tgz contains readable package/package.json", "package/package.json not found in tarball", "tgz-input"); return; }
	if (tgzPkg.name !== DRYDOCK_PKG) { fail("tgz-package-name", "tgz package name is " + DRYDOCK_PKG, "got " + String(tgzPkg.name), "tgz-input"); return; }
	state.drydockVersion = typeof tgzPkg.version === "string" ? tgzPkg.version : null;
	pass("tgz-package-name", "tgz package " + tgzPkg.name + "@" + tgzPkg.version);

	// 2) 隔离环境准备
	try {
		mkdirSync(join(state.home, "profiles"), { recursive: true });
		mkdirSync(state.logsDir, { recursive: true });
	} catch (error) {
		fail("home-prepared", "isolated DSH_HOME prepared", error.message + " (" + state.home + ")", "install-failed");
		return;
	}

	// 3) DSH CLI + 版本（决定认证语义；读不到就 FAIL，不默认 0.2）
	const resolved = resolveDsh();
	if (!resolved || resolved.error) {
		fail("dsh-cli-resolved", "locate DSH CLI (--dsh-prefix / DSH_VERIFY_DSH_BIN / PATH)", (resolved && resolved.error) || "not found", "runtime-missing");
		return;
	}
	state.dshBin = resolved;
	line("dsh bin : " + resolved.path + "  (" + resolved.how + ")");
	pass("dsh-cli-resolved", "DSH CLI located", resolved.path + " (" + resolved.how + ")");
	const detectedVersion = resolved.version || null;
	state.dshVersion = detectedVersion || state.expectedDsh || null;
	state.dshVersionSource = detectedVersion ? "@deepseek-ai/dsh/package.json" : (state.expectedDsh ? "--expected-dsh" : null);
	const parsedVersion = parseDshVersion(state.dshVersion);
	if (!state.dshVersion || !parsedVersion) {
		fail("dsh-version-detected", "DSH version detected", state.dshVersion ? "unparseable DSH version: " + state.dshVersion : "no version in @deepseek-ai/dsh/package.json and no --expected-dsh; cannot choose 0.2/0.3 auth semantics", "runtime-missing");
		return;
	}
	state.authMode = (parsedVersion.major > 0 || parsedVersion.minor >= 3) ? "new" : "legacy";
	pass("dsh-version-detected", "DSH version " + state.dshVersion + " (source: " + state.dshVersionSource + "; auth semantics: " + (state.authMode === "new" ? "0.3+ webserver auth + token cookie" : "0.2.x legacy drydock 401 text") + ")");
	if (state.expectedDsh !== null) {
		if (detectedVersion && detectedVersion !== state.expectedDsh) {
			fail("dsh-expected-version", "DSH version matches --expected-dsh", "expected " + state.expectedDsh + ", runtime package.json is " + detectedVersion, "version-mismatch");
		} else {
			pass("dsh-expected-version", "DSH version matches --expected-dsh (" + state.expectedDsh + ")");
		}
	}

	// 4) 端口预检（Node net 绑定；默认绝不杀非本次启动的进程）
	let bindAtStart = await canBind(state.port);
	if (bindAtStart.free) {
		state.portKnownFree = true;
		pass("port-free", "port " + state.port + " free at start");
	} else {
		const listeners = findListeners(state.port);
		const detail = "port " + state.port + " is already in use (" + (bindAtStart.code || "EADDRINUSE") + ")"
			+ (listeners && listeners.length ? ", listener pid(s): " + listeners.join(", ") : ", listener pid unknown");
		if (!state.reapLeftover) {
			fail("port-free", "port " + state.port + " free at start", detail + "; refusing to kill a process this run did not start (see --reap-leftover)", "lifecycle");
			return;
		}
		const targets = Array.isArray(listeners) ? listeners : [];
		const verified = [];
		for (const pid of targets) {
			const identity = engineIdentity(pid);
			if (!identity.ok) {
				fail("port-free", "port " + state.port + " free at start", detail + "; pid " + pid + " is not a verifiable leftover engine of this profile/port (" + identity.reason + ")", "lifecycle");
				return;
			}
			verified.push(pid);
		}
		if (verified.length === 0) { fail("port-free", "port " + state.port + " free at start", detail + "; cannot identify the listener pid, refusing to kill", "lifecycle"); return; }
		for (const pid of verified) {
			line("[pre] verified leftover engine pid " + pid + " (--reap-leftover) -> stopping it");
			if (IS_WIN) {
				const killed = taskkillTree(pid);
				if (!killed.ok) { fail("port-free", "port " + state.port + " free at start", "taskkill failed for pid " + pid + ": " + killed.detail, "lifecycle"); return; }
			} else {
				try { process.kill(pid, "SIGTERM"); } catch { /* gone or not permitted */ }
				await waitFor(() => !isAlive(pid), 8000, 150);
				if (isAlive(pid)) { try { process.kill(pid, "SIGKILL"); } catch { /* gone or not permitted */ } }
			}
		}
		bindAtStart = await waitFor(async () => (await canBind(state.port)).free, 15000, 200).then(async () => canBind(state.port));
		if (!bindAtStart.free) { fail("port-free", "port " + state.port + " free at start", detail + "; still in use after --reap-leftover", "lifecycle"); return; }
		state.portKnownFree = true;
		pass("port-reaped", "verified leftover engine stopped and port " + state.port + " freed");
		pass("port-free", "port " + state.port + " free at start");
	}

	// 5) 同名 profile 先移开（隔离环境里也保守处理，日志写清备份路径）
	if (existsSync(state.profileDir)) {
		const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+$/, "");
		state.backupDir = join(state.home, "profiles", ".verify-backup-" + state.profile + "-" + stamp);
		try {
			renameSync(state.profileDir, state.backupDir);
			line("[init] existing profile moved aside -> " + state.backupDir);
		} catch (error) {
			fail("profile-backup", "move existing profile aside", error.message, "install-failed");
			return;
		}
	}

	// 6) 建全新 web 模板 profile：自定名走 `--from-default-profile web --dump-config`（不起引擎）。
	//    `--profile web` 是 DSH 内置 shipped web 模板，不能作为 --from-default-profile 目标（实测报
	//    "names shipped profile ... cannot be a custom profile target"），改由下一步 `dsh plugin add` 初始化；
	//    隔离 DSH_HOME 里用内置 web 名是安全的，也是唯一能让 drydock 授予本地 web 策略（form=web）的 profile 名。
	const webProfile = state.profile === "web";
	const initLog = join(state.logsDir, "verify-" + state.profile + "-init.log");
	const profileManifestPath = join(state.profileDir, "package.json");
	if (!webProfile) {
		const init = runDshSync(["--profile", state.profile, "--from-default-profile", "web", "--dump-config"], {
			logFile: initLog, timeoutMs: 180000
		});
		if (init.error) {
			fail("profile-init", "initialize profile from web template", "spawn error " + (init.error.code || init.error.message) + "; log: " + initLog, "install-failed");
			return;
		}
		if (init.status !== 0) {
			fail("profile-init", "initialize profile from web template (exit " + init.status + ")", "log: " + initLog + " :: " + preview((init.stderr || "") + " " + (init.stdout || ""), 500), "install-failed");
			return;
		}
		state.createdProfile = true;
		const manifest = readJson(profileManifestPath);
		if (!manifest) { fail("profile-init", "fresh profile has package.json", profileManifestPath, "install-failed"); return; }
		const bundles = (manifest.dsh && manifest.dsh.profile && Array.isArray(manifest.dsh.profile.bundles)) ? manifest.dsh.profile.bundles : [];
		if (!bundles.includes("@deepseek-ai/dsh-web-app")) {
			fail("profile-web-template", "fresh profile uses the web template", "bundles=" + JSON.stringify(bundles) + " log: " + initLog, "install-failed");
			return;
		}
		pass("profile-web-template", "fresh profile initialized from web template (bundles: " + bundles.join(" + ") + ")");
	} else {
		// 同名旧 profile 已在上面移开（备份）；接下来 plugin add 失败时 cleanup 会删掉这次产生的半成品
		state.createdProfile = true;
		line("[init] profile \"web\" is DSH's shipped web template; `dsh plugin add` initializes it (no --from-default-profile)");
	}

	// 7) 装 tgz
	const addLog = join(state.logsDir, "verify-" + state.profile + "-add.log");
	const added = runDshSync(["plugin", "--profile", state.profile, "add", state.tgz], { logFile: addLog, timeoutMs: 300000 });
	if (added.error) {
		fail("plugin-add", "dsh plugin add", "spawn error " + (added.error.code || added.error.message) + "; log: " + addLog, "install-failed");
		return;
	}
	if (added.status !== 0) {
		fail("plugin-add", "dsh plugin add (exit " + added.status + ")", "log: " + addLog + " :: " + preview((added.stderr || "") + " " + (added.stdout || ""), 500), "install-failed");
		return;
	}
	pass("plugin-add", "dsh plugin add " + state.tgz + " (exit 0)");

	// 7b) profile 里确实登记了 drydock（bundles）+ 安装版本一致
	const manifestAfter = readJson(profileManifestPath) || {};
	const bundlesAfter = manifestAfter.dsh && manifestAfter.dsh.profile && Array.isArray(manifestAfter.dsh.profile.bundles) ? manifestAfter.dsh.profile.bundles : [];
	if (webProfile) {
		if (!bundlesAfter.includes("@deepseek-ai/dsh-web-app")) fail("profile-web-template", "shipped web profile uses the web template", "bundles=" + JSON.stringify(bundlesAfter), "install-failed");
		else pass("profile-web-template", "shipped web profile bundles: " + bundlesAfter.join(" + "));
	}
	if (!bundlesAfter.includes(DRYDOCK_PKG)) fail("profile-bundles-include-drydock", "profile bundles include " + DRYDOCK_PKG, "bundles=" + JSON.stringify(bundlesAfter), "install-failed");
	else pass("profile-bundles-include-drydock", "profile bundles include " + DRYDOCK_PKG);
	const installedManifestPath = join(state.profileDir, "node_modules", DRYDOCK_PKG, "package.json");
	const installedPkg = readJson(installedManifestPath);
	if (!installedPkg) { fail("installed-manifest", "installed " + DRYDOCK_PKG + "/package.json exists", installedManifestPath, "install-failed"); return; }
	if (!state.drydockVersion && typeof installedPkg.version === "string") state.drydockVersion = installedPkg.version;
	if (state.drydockVersion && installedPkg.version === state.drydockVersion) {
		pass("installed-version-matches", "installed version matches tgz (" + DRYDOCK_PKG + "@" + installedPkg.version + ")");
	} else {
		fail("installed-version-matches", "installed version matches tgz", "tgz=" + state.drydockVersion + " installed=" + installedPkg.version, "version-mismatch");
	}

	// 8) 起引擎（后台，stdout/stderr 落 <home>/logs/verify-<profile>.log）
	const engineLog = join(state.logsDir, "verify-" + state.profile + ".log");
	let fd = null;
	try { fd = openSync(engineLog, "w"); } catch (error) { fail("engine-spawn", "spawn engine", "cannot open log " + engineLog + ": " + error.message, "lifecycle"); return; }
	let child = null;
	try {
		const args = ["--profile", state.profile, "--port", String(state.port), "--no-open"];
		child = spawn(process.execPath, [resolved.path, ...args], { cwd: state.workCwd, env: dshEnv(), detached: true, windowsHide: true, stdio: ["ignore", fd, fd] });
	} catch (error) {
		fail("engine-spawn", "spawn engine", error.message, "lifecycle");
		return;
	} finally {
		try { closeSync(fd); } catch { /* 子进程已继承 fd */ }
	}
	const early = { value: null };
	child.once("exit", (code, signal) => { if (!early.value) early.value = { code, signal }; });
	child.once("error", (error) => { if (!early.value) early.value = { code: null, signal: null, error: error.message }; });
	if (!Number.isInteger(child.pid)) {
		await sleep(400);
		fail("engine-spawn", "spawn engine", "no pid returned; " + JSON.stringify(early.value || {}), "lifecycle");
		return;
	}
	state.engine = { child, pid: child.pid, logPath: engineLog };
	pass("engine-spawn", "engine spawned (pid " + child.pid + ", log: " + engineLog + ")");
	line("[boot] engine pid " + child.pid + ", log: " + engineLog);

	// 8b) 轮询就绪（最多 60s）：日志里解析带 token 的入口 URL（端口以 URL 为准）+ HTTP 开始应答
	let base = "http://127.0.0.1:" + state.port;
	let tokenUrl = null;
	let responding = false;
	const deadline = Date.now() + BOOT_TIMEOUT_MS;
	while (Date.now() < deadline) {
		if (!tokenUrl) {
			const matched = readText(engineLog).match(/dsh web:\s*(https?:\/\/\S+)/);
			if (matched) {
				const raw = matched[1].trim();
				try {
					const url = new URL(raw);
					if (url.protocol === "http:" || url.protocol === "https:") {
						tokenUrl = raw;
						state.tokenOrigin = url.origin;
						base = url.origin;
						state.effectivePort = Number(url.port || (url.protocol === "https:" ? 443 : 80));
					}
				} catch { /* retry next tick */ }
			}
		}
		if (!responding) {
			try { await httpGet(base + "/", { timeoutMs: 2500 }); responding = true; } catch { /* 还没起来 */ }
		}
		if (tokenUrl && responding) break;
		if (early.value) break;
		await sleep(400);
	}
	const logTail = readText(engineLog).trim().split(/\r?\n/).slice(-8).join(" | ");
	if (early.value) {
		fail("engine-ready", "engine stayed up (exited early)", "code=" + early.value.code + " signal=" + early.value.signal + (early.value.error ? " error=" + early.value.error : "") + " log tail: " + preview(logTail, 800), "lifecycle");
		return;
	}
	if (!tokenUrl || !responding) {
		fail("engine-ready", "engine ready within " + (BOOT_TIMEOUT_MS / 1000) + "s (token URL parsed + HTTP answering)", "token=" + (tokenUrl ? "yes" : "no") + " responding=" + String(responding) + " log tail: " + preview(logTail, 800), "lifecycle");
		return;
	}
	let loopback = false;
	try {
		const url = new URL(tokenUrl);
		loopback = ["127.0.0.1", "localhost", "[::1]", "::1"].includes(url.hostname);
	} catch { /* not loopback */ }
	if (!loopback) { fail("engine-token-origin", "token URL points at a loopback origin", "refusing to talk to non-loopback origin: " + redact(tokenUrl), "lifecycle"); return; }
	if (state.effectivePort !== state.port) {
		fail("engine-port-honored", "engine listens on --port " + state.port, "token URL port is " + state.effectivePort + " (continuing against the token URL origin)", "lifecycle");
	} else {
		pass("engine-port-honored", "engine listens on --port " + state.port);
	}
	pass("engine-ready", "engine ready, token URL parsed from log: " + redact(tokenUrl));
	line("      " + engineLog + " first line: " + ascii((readText(engineLog).split(/\r?\n/).find((row) => row.trim() !== "") || "").replace(/(token=)[^\s&]+/, "$1<redacted>")));

	// 8c) 登录：GET /?token → 303 + Set-Cookie（或直接 200 + 首页）→ 带 cookie GET / → 200 且含 drydock 客户端 bundle
	let rootStatus = null;
	let rootHtml = "";
	let chain = "";
	let cookie = "";
	let loginError = null;
	let directOk = false;
	try {
		const first = await httpGetRetry(tokenUrl, { timeoutMs: 15000 });
		chain = "GET /?token -> " + first.status;
		if (first.status === 200) {
			directOk = true;
			rootStatus = first.status;
			rootHtml = first.body;
			cookie = setCookieOf(first);
		} else if (first.status >= 300 && first.status < 400) {
			cookie = setCookieOf(first);
			chain += " + cookie " + (cookie ? "ok" : "MISSING");
			const second = await httpGetRetry(base + "/", { cookie, timeoutMs: 15000 });
			chain += " -> " + second.status;
			rootStatus = second.status;
			rootHtml = second.body;
		} else {
			rootStatus = first.status;
		}
	} catch (error) {
		loginError = error.message;
		chain = "fetch error: " + error.message;
	}
	if (loginError) {
		fail("login-token-exchange", "token login issues an auth cookie (or serves / directly)", loginError, "dsh-auth-contract");
	} else if (directOk) {
		pass("login-token-exchange", "GET /?token -> 200 directly" + (cookie ? " + cookie" : ""), chain);
	} else if (cookie) {
		pass("login-token-exchange", "GET /?token -> 3xx + dsh-auth cookie", chain);
	} else {
		fail("login-token-exchange", "token login issues an auth cookie (or serves / directly)", chain + " (no Set-Cookie; status=" + rootStatus + ")", "dsh-auth-contract");
	}
	if (rootStatus === 200 && rootHtml.includes(CLIENT_MARKER)) {
		pass("home-token-marker", "GET / with token -> 200, " + rootHtml.length + " B, contains " + CLIENT_MARKER + "  [" + chain + "]");
	} else {
		fail("home-token-marker", "GET / with token -> 200 + contains " + CLIENT_MARKER, "status=" + rootStatus + " bytes=" + rootHtml.length + " [" + chain + "]", "entry-missing");
	}

	// 8d) drydock client.js → 200 且是 JavaScript（URL 从首页 HTML 里取；取不到时用同类 rev 兜底尝试）
	const candidates = clientJsCandidates(rootHtml);
	let clientLast = null;
	let clientOk = false;
	for (const candidate of candidates) {
		let url = null;
		try { url = new URL(candidate, base + "/").href; } catch { continue; }
		try {
			const response = await httpGet(url, { cookie, timeoutMs: 8000 });
			const contentType = String(response.headers.get("content-type") || "");
			const looksJs = contentType.includes("javascript") || response.body.includes("__ModuleLoader__");
			clientLast = { url: candidate, status: response.status, bytes: response.body.length, contentType, looksJs };
			if (response.status === 200 && response.body.length > 0 && looksJs) { clientOk = true; break; }
		} catch (error) {
			clientLast = { url: candidate, error: error.message };
		}
	}
	if (clientOk) {
		pass("entry-client-js", "GET drydock client.js -> 200 JavaScript", "url=" + clientLast.url + " status=200 " + clientLast.bytes + " B content-type=" + clientLast.contentType);
	} else {
		fail("entry-client-js", "GET drydock client.js -> 200 JavaScript", "no usable client.js (HTML bytes=" + rootHtml.length + ", candidates=" + candidates.length + "): " + preview(JSON.stringify(clientLast), 240), "entry-missing");
	}

	// 8e) 无 token 的 /plugins-launcher、/rescue：按 DSH 版本分支断言
	const newAuth = state.authMode === "new";
	for (const [path, id] of [["/plugins-launcher", "entry-plugins-unauth"], ["/rescue", "entry-rescue-unauth"]]) {
		let response = null;
		try { response = await httpGet(base + path); }
		catch (error) { fail(id, "GET " + path + " (no token)", error.message, "dsh-auth-contract"); continue; }
		if (newAuth) {
			const generic = response.status === 401 && /unauthorized/i.test(response.body) && !response.body.includes(DRYDOCK_401_ZH);
			if (generic) pass(id, "GET " + path + " (no token) -> 401 + generic unauthorized", "body=" + preview(response.body, 80));
			else fail(id, "GET " + path + " (no token) -> 401 + generic unauthorized", "status=" + response.status + " body=" + preview(response.body, 200), "dsh-auth-contract");
		} else {
			const hasZh = response.body.includes(DRYDOCK_401_ZH);
			const hasEn = response.body.includes(DRYDOCK_401_EN);
			if (response.status === 401 && hasZh) {
				pass(id, "GET " + path + " (no token) -> 401 + drydock zh text", "body " + response.body.length + " B, en-twin=" + hasEn + ": " + preview(response.body, 80));
			} else {
				fail(id, "GET " + path + " (no token) -> 401 + drydock zh text", "status=" + response.status + " zh=" + hasZh + " en=" + hasEn + " body=" + preview(response.body, 200), "dsh-auth-contract");
			}
		}
	}

	// 8f) 带登录 cookie 的入口：0.3 必须 200（JSON / HTML）；0.2 尝试后不符合旧口径也不伪造 PASS（记 SKIP 带原因）
	for (const [path, id] of [["/plugins-launcher", "entry-plugins-auth"], ["/rescue", "entry-rescue-auth"]]) {
		if (!cookie) {
			const message = "no login cookie from the token exchange";
			if (newAuth) fail(id, "GET " + path + " (with cookie)", message, "dsh-auth-contract");
			else skip(id, "GET " + path + " (with cookie)", message + " (0.2.x legacy: not asserted)");
			continue;
		}
		let response = null;
		try { response = await httpGet(base + path, { cookie }); }
		catch (error) {
			if (newAuth) fail(id, "GET " + path + " (with cookie)", error.message, "entry-missing");
			else skip(id, "GET " + path + " (with cookie)", error.message + " (0.2.x legacy: not asserted)");
			continue;
		}
		if (path === "/plugins-launcher") {
			let parsed = null;
			try { parsed = JSON.parse(response.body); } catch { /* null */ }
			const good = response.status === 200 && parsed !== null && typeof parsed === "object";
			const name = "GET /plugins-launcher (with cookie) -> 200 parsable JSON";
			if (good) pass(id, name, "status=200 " + response.body.length + " B keys=" + Object.keys(parsed).slice(0, 8).join(","));
			else if (newAuth) fail(id, name, "status=" + response.status + " body=" + preview(response.body, 200), "entry-missing");
			else skip(id, name, "0.2.x legacy: status=" + response.status + " content-type=" + (response.headers.get("content-type") || "?") + " (not asserted); body=" + preview(response.body, 120));
		} else {
			const contentType = String(response.headers.get("content-type") || "");
			const htmlOk = /<!doctype html/i.test(response.body) || /<html[\s>]/i.test(response.body);
			const good = response.status === 200 && contentType.includes("text/html") && htmlOk && response.body.length > 0;
			const name = "GET /rescue (with cookie) -> 200 HTML";
			if (good) pass(id, name, "status=200 " + response.body.length + " B content-type=" + contentType);
			else if (newAuth) fail(id, name, "status=" + response.status + " content-type=" + contentType + " html=" + htmlOk + " body=" + preview(response.body, 160), "entry-missing");
			else skip(id, name, "0.2.x legacy: status=" + response.status + " content-type=" + contentType + " (not asserted)");
		}
	}

	// 8g) 未知路径 → 404
	try {
		const response = await httpGet(base + "/nope-xyz");
		if (response.status === 404) pass("entry-nope-404", "GET /nope-xyz -> 404");
		else fail("entry-nope-404", "GET /nope-xyz -> 404", "status=" + response.status + " body=" + preview(response.body, 120), "entry-missing");
	} catch (error) {
		fail("entry-nope-404", "GET /nope-xyz -> 404", error.message, "entry-missing");
	}

	// 8h) 只读 RPC：policyStatus / list（0.3 必须通过；0.2 不可用/结构不同记 SKIP）
	if (!cookie) {
		for (const [id, name] of [["rpc-policy-status", "RPC pluginManagerPro/policyStatus -> ok, form=web, adapter=official-web, mode=local, probe.phase=ok"], ["rpc-list", "RPC pluginManagerPro/list -> ok, value.policy local web, entries > 0"]]) {
			if (newAuth) fail(id, name, "no login cookie from the token exchange", "dsh-auth-contract");
			else skip(id, name, "no login cookie (0.2.x legacy RPC not asserted)");
		}
	} else {
		await checkPolicyRpc(base, cookie, newAuth);
	}
}

// ---------------------------------------------------------------- 收尾（无论成败）

async function cleanup() {
	if (state.cleaned) return;
	state.cleaned = true;
	line("");
	line("[cleanup] stopping own engine / freeing port / profile removal");

	// 只停本次 spawn 的子进程（--reap-leftover 的残留已在启动前单独处理）
	if (!state.engine) {
		skip("engine-stopped", "engine stopped (cleanup)", "no engine was spawned by this run");
	} else {
		const result = await stopOwnEngine();
		if (result.status === "stopped" || result.status === "already-stopped") {
			const how = result.status === "already-stopped" ? ", already exited" : (result.forced ? (IS_WIN ? ", taskkill /T /F" : ", forced SIGKILL after timeout") : ", SIGTERM");
			pass("engine-stopped", "engine stopped (pid " + state.engine.pid + how + ")" + (result.detail ? " " + result.detail : ""));
		} else {
			fail("engine-stopped", "engine stopped (pid " + state.engine.pid + ")", "still alive after stop timeout" + (result.detail ? ": " + result.detail : ""), "lifecycle");
		}
	}

	// 端口释放（Node net 绑定探测；只检查自己用过的端口，不杀任何其它进程）
	const checkPort = state.effectivePort !== null ? state.effectivePort : state.port;
	if (!state.engine && !state.portKnownFree) {
		skip("port-released", "port " + checkPort + " is free after cleanup", "no engine was started by this run and the port was not probed");
	} else {
		let free = false;
		let lastBind = null;
		const until = Date.now() + 15000;
		for (;;) {
			lastBind = await canBind(checkPort);
			if (lastBind.free) { free = true; break; }
			if (Date.now() >= until) break;
			await sleep(150);
		}
		if (free) pass("port-released", "port " + checkPort + " is free after cleanup");
		else {
			const listeners = findListeners(checkPort);
			fail("port-released", "port " + checkPort + " is free after cleanup", "bind failed (" + (lastBind && lastBind.code || "?") + ")" + (listeners && listeners.length ? ", listener pid(s): " + listeners.join(", ") : ", listener pid unknown"), "lifecycle");
		}
	}

	// profile 清理
	if (state.keep && state.createdProfile && state.profileDir) {
		pass("profile-kept", "profile kept (--keep): " + state.profileDir);
	} else if (state.keep && !state.createdProfile) {
		skip("profile-kept", "profile kept (--keep)", "no profile was created by this run");
	} else if (state.createdProfile && state.profileDir && existsSync(state.profileDir)) {
		const profilesRoot = join(state.home, "profiles");
		if (!samePath(state.profileDir, join(profilesRoot, state.profile)) || !insidePath(state.profileDir, profilesRoot)) {
			fail("profile-removed", "profile removed", "refusing to remove " + state.profileDir, "lifecycle");
		} else {
			try {
				rmSync(state.profileDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
				pass("profile-removed", "profile removed: " + state.profileDir);
			} catch (error) {
				fail("profile-removed", "profile removed", error.message + " (" + state.profileDir + ")", "lifecycle");
			}
		}
	} else if (state.createdProfile) {
		skip("profile-removed", "profile removed", "profile directory already absent: " + state.profileDir);
	} else {
		skip("profile-removed", "profile removed", "no profile was created by this run");
	}
	if (state.backupDir && existsSync(state.backupDir)) line("[cleanup] previous profile backup kept: " + state.backupDir);
}

// ---------------------------------------------------------------- 证据与汇总

function writeEvidence() {
	if (!state.evidencePath || state.evidenceWritten) return;
	state.evidenceWritten = true;
	const failed = checks.filter((item) => item.status === "fail");
	const skipped = checks.filter((item) => item.status === "skip");
	const evidence = {
		schema: SCHEMA,
		generatedAt: new Date().toISOString(),
		durationMs: Date.now() - state.startedAt,
		result: failed.length === 0 && state.exitCode !== 2 ? "pass" : "fail",
		platform: { os: process.platform, release: osRelease(), arch: osArch() },
		node: process.version,
		dshVersion: state.dshVersion,
		drydockVersion: state.drydockVersion,
		tgz: { path: state.tgz, sha256: state.tgzSha256, bytes: state.tgzBytes },
		profile: state.profile,
		lane: state.lane,
		port: state.port,
		authSemantics: state.authMode === "new" ? "dsh-0.3+" : (state.authMode === "legacy" ? "dsh-0.2" : null),
		dshBin: state.dshBin && state.dshBin.path ? state.dshBin.path : null,
		home: state.home,
		checks: checks.map((item) => ({ id: item.id, status: item.status, name: item.name, detail: item.detail })),
		failures: failed.map((item) => ({ id: item.id, name: item.name, detail: item.detail, category: item.category || "other" })),
		skipped: skipped.map((item) => ({ id: item.id, name: item.name, detail: item.detail }))
	};
	try {
		mkdirSync(dirname(state.evidencePath), { recursive: true });
		writeFileSync(state.evidencePath, JSON.stringify(evidence, null, 2) + "\n", "utf8");
	} catch (error) {
		state.evidenceWritten = false;
		fail("evidence-write", "evidence JSON written", error.message + " (" + state.evidencePath + ")", "lifecycle");
	}
}

function summary() {
	const passed = checks.filter((item) => item.status === "pass").length;
	const failed = checks.filter((item) => item.status === "fail");
	const skipped = checks.filter((item) => item.status === "skip").length;
	line("");
	line("=== RESULT: " + (failed.length === 0 ? "PASS" : "FAIL") + " — " + passed + " PASS / " + failed.length + " FAIL / " + skipped + " SKIP  (" + ((Date.now() - state.startedAt) / 1000).toFixed(1) + "s) ===");
	if (failed.length > 0) {
		line("failed checks:");
		for (const item of failed) line("  - [" + item.id + "] " + item.name + (item.detail ? " :: " + item.detail : ""));
	}
	if (state.evidencePath && state.evidenceWritten) line("evidence: " + state.evidencePath);
	return failed.length === 0;
}

// ---------------------------------------------------------------- 入口

state.evidencePath = prescanEvidence(process.argv.slice(2)) !== null ? resolve(prescanEvidence(process.argv.slice(2))) : null;

process.once("SIGINT", () => {
	line("");
	line("[abort] SIGINT received -> best-effort cleanup");
	void (async () => {
		try { await cleanup(); } catch (error) { fail("cleanup-crashed", "cleanup crashed during SIGINT", error && error.message ? error.message : String(error), "lifecycle"); }
		state.exitCode = 130;
		writeEvidence();
		summary();
		process.exit(130);
	})();
});

try {
	await main();
} catch (error) {
	if (error instanceof UsageError) {
		line("ERROR " + error.message);
		fail("usage", "valid command line / options", error.message, "usage");
		state.exitCode = error.code || 2;
	} else {
		fail("unexpected-error", "unexpected error", error && error.stack ? String(error.stack).split(/\r?\n/)[0] : String(error), "unexpected");
		line(ascii(error && error.stack ? error.stack : String(error)));
		state.exitCode = 1;
	}
}

if (state.help && state.exitCode === 0) process.exit(0);

try { await cleanup(); } catch (error) { fail("cleanup-crashed", "cleanup crashed", error && error.message ? error.message : String(error), "lifecycle"); }

writeEvidence();
const allPassed = summary();
if (!allPassed && state.exitCode === 0) state.exitCode = 1;
process.exit(state.exitCode || (allPassed ? 0 : 1));
