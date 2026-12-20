/**
 * desktop-console.mjs — 桌面版（profiles/desktop）下 3081/3082 控制台的统一安全策略。
 *
 * 背景：DSH 官方桌面版（Electron）独占 profiles/desktop：
 *   - 引擎由桌面应用托管，drydock 的启动 / 停止 / 重启一律不得 spawn / kill 引擎；
 *   - 桌面应用运行期间，任何对 profile 的修改都必须拒绝（只读）；
 *   - 官方桌面应用正常运行时**并不常驻** profiles/desktop/lock —— 该 lock 只是写 profile 时的
 *     瞬态互斥锁（写前 open 'wx'，写完释放）。因此「运行中」不能只看 lock，还要探测桌面应用进程；
 *   - 应用完全退出（无 lock 且无桌面进程）后允许离线修改 profile（修复 / 插件增删改），但引擎生命周期仍不代管。
 *
 * 判定（仅 desktop profile 探测进程）：locked = lock 存在 || 探测到桌面应用运行中 || 探测失败（fail-closed）。
 * 进程探测同步执行（Windows tasklist / macOS·Linux ps），无第三方依赖，结果短缓存 1 秒；
 * 测试可用环境变量 DSH_DRYDOCK_TEST_DESKTOP_RUNNING=0|1 覆盖探测结果。
 * 3081（open-boot）与 3082（rescue-daemon）共用同一套判定与响应体，避免两页口径漂移。
 */
import { spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

export const DESKTOP_PROFILE_NAME = "desktop";
export const DESKTOP_LOCK_FILE = "lock";
/** 引擎生命周期被桌面应用接管：启动 / 停止 / 重启被拒绝。 */
export const DESKTOP_MANAGED_CODE = "desktop-managed";
/** 桌面应用运行中 / 持锁 / 探测失败（保守只读）：profile 写操作被拒绝。 */
export const DESKTOP_LOCKED_CODE = "desktop-locked";
/** 测试专用：覆盖桌面进程探测（"0"=未运行，"1"=运行中；其它值或缺省=真实探测）。 */
export const TEST_DESKTOP_RUNNING_ENV = "DSH_DRYDOCK_TEST_DESKTOP_RUNNING";
/** 进程探测结果缓存时长（毫秒）：避免每个请求都 spawn 一次 tasklist/ps。 */
export const DESKTOP_PROBE_CACHE_MS = 1000;
const PROBE_COMMAND_TIMEOUT_MS = 5000;
const WINDOWS_DESKTOP_IMAGES = new Set(["deepseek harness.exe", "deepseek-harness.exe", "dsh-desktop-host.exe"]);
const POSIX_DESKTOP_PATTERNS = ["deepseek harness", "deepseek-harness", "dsh-desktop-host"];
// 解释器/外壳/文本工具即使命令行里出现 desktop 路径（如 drydock 自身、pwsh 里跑的命令、grep 查询）也不算桌面应用。
const INTERPRETER_COMMS = new Set([
	"node", "node.exe", "nodejs", "dsh", "dsh.exe", "sh", "bash", "zsh", "fish", "dash", "ksh",
	"cmd", "cmd.exe", "powershell", "powershell.exe", "pwsh", "pwsh.exe",
	"python", "python3", "python.exe", "ruby", "perl", "wscript", "cscript",
	"grep", "rg", "sed", "awk", "cat", "less", "more", "tail", "head", "find", "git", "curl", "wget", "ssh", "scp", "tar", "zip", "unzip"
]);
// 3081/3082 自身/辅助脚本标记：命令行含这些标记的进程绝不算桌面应用。
const DRYDOCK_SCRIPT_MARKERS = ["open-boot.mjs", "rescue-daemon.mjs", "dsh-boot.mjs", "desktop-console.mjs"];

/** profile 目录规范化为绝对路径；非字符串或空串返回 null。 */
export function normalizeProfileDir(profileDir) {
	if (typeof profileDir !== "string" || profileDir.trim() === "") return null;
	return resolve(profileDir);
}

/** 是否官方桌面 profile（目录名 desktop，大小写不敏感；克隆 profile 如 desktop-verify 不算）。 */
export function isDesktopProfile(profileDir) {
	const dir = normalizeProfileDir(profileDir);
	return dir !== null && basename(dir).toLowerCase() === DESKTOP_PROFILE_NAME;
}

/** 桌面 profile 的单实例锁路径；非桌面返回 null。 */
export function desktopLockPath(profileDir) {
	const dir = normalizeProfileDir(profileDir);
	if (dir === null || basename(dir).toLowerCase() !== DESKTOP_PROFILE_NAME) return null;
	return join(dir, DESKTOP_LOCK_FILE);
}

// ---------------------------------------------------------------- 桌面进程探测

/**
 * 同步执行探测命令，stdout/stderr 落临时文件再读回：
 * 不用管道，避免受限沙箱 / 无管道句柄环境下 Node 管道子进程 EPERM；临时目录不在 profile 内，不写 profile。
 */
function captureCommand(command, args) {
	let dir = null;
	let outFd = null;
	let errFd = null;
	try {
		dir = mkdtempSync(join(tmpdir(), "drydock-desktop-probe-"));
		const outPath = join(dir, "out.txt");
		const errPath = join(dir, "err.txt");
		outFd = openSync(outPath, "w");
		errFd = openSync(errPath, "w");
		const result = spawnSync(command, args, {
			stdio: ["ignore", outFd, errFd],
			timeout: PROBE_COMMAND_TIMEOUT_MS,
			windowsHide: true
		});
		closeSync(outFd); outFd = null;
		closeSync(errFd); errFd = null;
		const stdout = readFileSync(outPath, "utf8");
		const stderr = readFileSync(errPath, "utf8");
		if (result.error) {
			const code = typeof result.error.code === "string" ? result.error.code : null;
			return { ok: false, code, error: result.error.message || String(result.error), stdout, stderr };
		}
		if (result.status !== 0) {
			const detail = stderr.trim().slice(0, 300);
			return { ok: false, code: null, error: `${command} 退出码 ${result.status ?? "null"}${detail ? `：${detail}` : ""}`, stdout, stderr };
		}
		return { ok: true, code: 0, error: null, stdout, stderr };
	} catch (error) {
		const code = error && typeof error === "object" && typeof error.code === "string" ? error.code : null;
		return { ok: false, code, error: error instanceof Error ? error.message : String(error), stdout: "", stderr: "" };
	} finally {
		if (outFd !== null) { try { closeSync(outFd); } catch { /* ignore */ } }
		if (errFd !== null) { try { closeSync(errFd); } catch { /* ignore */ } }
		if (dir !== null) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
	}
}

/** 解析 tasklist /FO CSV /NH 的一行（图像名可能含引号/逗号，按 CSV 解）。 */
function parseCsvLine(line) {
	const fields = [];
	let current = "";
	let quoted = false;
	for (let i = 0; i < line.length; i += 1) {
		const ch = line[i];
		if (quoted) {
			if (ch === '"') {
				if (line[i + 1] === '"') { current += '"'; i += 1; } else quoted = false;
			} else current += ch;
		} else if (ch === '"') quoted = true;
		else if (ch === ",") { fields.push(current); current = ""; }
		else current += ch;
	}
	fields.push(current);
	return fields;
}

/** tasklist 输出里是否有桌面应用进程（DeepSeek Harness.exe 等）。 */
export function detectWindowsDesktopProcess(stdout) {
	for (const raw of String(stdout ?? "").split(/\r?\n/)) {
		const line = raw.trim();
		if (line === "") continue;
		const fields = parseCsvLine(line);
		const image = String(fields[0] ?? "").trim().toLowerCase();
		if (WINDOWS_DESKTOP_IMAGES.has(image)) return true;
	}
	return false;
}

/** ps 输出（pid + 单列内容）→ Map<pid, 内容>；内容可含空格（comm/args 均如此）。 */
function parsePsColumn(stdout) {
	const rows = new Map();
	for (const raw of String(stdout ?? "").split(/\r?\n/)) {
		if (raw.trim() === "") continue;
		const match = /^\s*(\d+)\s+(.*)$/.exec(raw);
		if (!match) continue;
		rows.set(match[1], match[2].replace(/\s+$/, ""));
	}
	return rows;
}

/** 取 args 的可执行文件 token（支持带引号的路径）。 */
function executableToken(args) {
	const trimmed = args.trim();
	if (trimmed === "") return "";
	if (trimmed.startsWith('"')) {
		const end = trimmed.indexOf('"', 1);
		return end === -1 ? trimmed.slice(1) : trimmed.slice(1, end);
	}
	return trimmed.split(/\s+/, 1)[0];
}

/** comm 列是否命中桌面应用名（含 Linux /proc/comm 15 字节截断的前缀情形）。 */
function commMatchesDesktop(commLower) {
	if (POSIX_DESKTOP_PATTERNS.some((pattern) => commLower.includes(pattern))) return true;
	const base = commLower.replace(/\s+\(deleted\)$/i, "").trim();
	for (const pattern of POSIX_DESKTOP_PATTERNS) {
		if (base.length >= 12 && pattern.startsWith(base)) return true;
	}
	return false;
}

/** ps 的 comm/args 两列里是否命中桌面应用进程（排除自身/父进程/解释器/drydock 脚本）。 */
export function detectPosixDesktopProcess(comms, argsRows) {
	const selfPids = new Set([String(process.pid), String(process.ppid)]);
	const pids = new Set([...comms.keys(), ...argsRows.keys()]);
	for (const pid of pids) {
		if (selfPids.has(pid)) continue;
		const comm = String(comms.get(pid) ?? "").trim();
		const args = String(argsRows.get(pid) ?? "").trim();
		const commLower = comm.toLowerCase();
		const argsLower = args.toLowerCase();
		if (commLower === "" && argsLower === "") continue;
		if (DRYDOCK_SCRIPT_MARKERS.some((marker) => argsLower.includes(marker))) continue;
		if (commMatchesDesktop(commLower)) return true;
		const commBase = basename(commLower.replace(/\s+\(deleted\)$/i, "")).trim();
		const exe = executableToken(args);
		const exeBase = basename(exe.replace(/\\/g, "/")).toLowerCase();
		// 桌面宿主脚本/二进制名出现在参数里也算（即使 comm 是解释器，如 node .../dsh-desktop-host.js）。
		if (argsLower.includes("dsh-desktop-host")) return true;
		if (INTERPRETER_COMMS.has(commBase)) continue;
		// 可执行文件本身命中（如 DeepSeek Harness Helper / deepseek-harness / dsh-desktop-host）。
		if (POSIX_DESKTOP_PATTERNS.some((pattern) => exeBase.includes(pattern) || (exeBase.length >= 12 && pattern.startsWith(exeBase)))) return true;
		// Electron 壳 / 打包应用：参数里的应用 bundle 路径。
		if (argsLower.includes("deepseek harness.app/") || argsLower.includes("deepseek-harness.app/")) return true;
		if (commBase === "electron" || commBase === "electron.exe") {
			if (POSIX_DESKTOP_PATTERNS.some((pattern) => argsLower.includes(pattern))) return true;
		}
	}
	return false;
}

function probeWindowsDesktop() {
	const commands = ["tasklist"];
	const systemRoot = process.env.SystemRoot || process.env.windir;
	if (typeof systemRoot === "string" && systemRoot !== "") commands.push(join(systemRoot, "System32", "tasklist.exe"));
	let lastError = "tasklist 探测失败";
	for (const command of commands) {
		const res = captureCommand(command, ["/FO", "CSV", "/NH"]);
		if (res.ok) {
			if (res.stdout.trim() === "") {
				return { running: null, source: "windows-tasklist", error: "tasklist 输出为空（无法判断桌面应用是否运行）" };
			}
			return { running: detectWindowsDesktopProcess(res.stdout), source: "windows-tasklist", error: null };
		}
		lastError = res.error ?? `tasklist 探测失败（${res.code ?? "unknown"}）`;
		if (res.code !== "ENOENT") break;
	}
	return { running: null, source: "windows-tasklist", error: lastError };
}

function probePosixDesktop() {
	// 分两次取 comm 与 args（都带 pid 列）：等价于 pid=,comm=,args=，但不会因 comm/args 含空格而错列。
	const comm = captureCommand("ps", ["-axo", "pid=,comm="]);
	if (!comm.ok) return { running: null, source: "posix-ps", error: comm.error ?? "ps 探测失败" };
	const args = captureCommand("ps", ["-axo", "pid=,args="]);
	if (!args.ok) return { running: null, source: "posix-ps", error: args.error ?? "ps 探测失败" };
	if (comm.stdout.trim() === "" || args.stdout.trim() === "") {
		return { running: null, source: "posix-ps", error: "ps 输出为空（无法判断桌面应用是否运行）" };
	}
	return { running: detectPosixDesktopProcess(parsePsColumn(comm.stdout), parsePsColumn(args.stdout)), source: "posix-ps", error: null };
}

let runtimeProbeCache = { key: null, at: 0, value: null };

/** 清空进程探测短缓存（测试/诊断用）。 */
export function resetDesktopProbeCache() {
	runtimeProbeCache = { key: null, at: 0, value: null };
}

/**
 * 桌面应用进程探测（同步）。
 * 返回 { running: true|false|null, source, error, checkedAt }；running=null 表示探测失败（调用方须 fail-closed）。
 * 测试环境变量 DSH_DRYDOCK_TEST_DESKTOP_RUNNING=0|1 直接覆盖且绕过缓存；其它值/缺省走真实探测。
 */
export function probeDesktopApp({ env = process.env, platform = process.platform, now = Date.now, cache = true } = {}) {
	const override = env[TEST_DESKTOP_RUNNING_ENV];
	if (override === "0") return { running: false, source: "test-env", error: null, checkedAt: now() };
	if (override === "1") return { running: true, source: "test-env", error: null, checkedAt: now() };
	const key = String(platform);
	if (cache && runtimeProbeCache.key === key && runtimeProbeCache.value !== null && now() - runtimeProbeCache.at < DESKTOP_PROBE_CACHE_MS) {
		return runtimeProbeCache.value;
	}
	const result = platform === "win32" ? probeWindowsDesktop() : probePosixDesktop();
	const value = { ...result, checkedAt: now() };
	if (cache) runtimeProbeCache = { key, at: now(), value };
	return value;
}

// ---------------------------------------------------------------- 判定与响应体

/** lock 文件状态：不存在 → false；存在 → true；其它错误（权限等）→ fail-closed 当作存在并记录 lockError。 */
function lockFileState(lockPath) {
	if (lockPath === null) return { lockPresent: false, lockError: null };
	try {
		statSync(lockPath);
		return { lockPresent: true, lockError: null };
	} catch (error) {
		if (error && typeof error === "object" && error.code === "ENOENT") return { lockPresent: false, lockError: null };
		return { lockPresent: true, lockError: error instanceof Error ? error.message : String(error) };
	}
}

/**
 * 桌面应用运行中判断（保留导出名）：桌面 profile 且（lock 存在 或 探测到桌面应用运行 或 探测失败 fail-closed）。
 * 非桌面 profile 永不探测进程（web 行为不变）。
 */
export function isDesktopLocked(profileDir, opts = {}) {
	return desktopConsoleStatus(profileDir, opts).locked;
}

/**
 * 只读状态快照：供启动器状态展示与测试使用（保留原有字段，新增进程探测诊断字段）。
 * opts 透传给 probeDesktopApp（env/platform/now/cache）；opts.probe 可注入自定义探测函数（单测/诊断用）。
 */
export function desktopConsoleStatus(profileDir, opts = {}) {
	const dir = normalizeProfileDir(profileDir);
	const desktop = isDesktopProfile(profileDir);
	if (!desktop) {
		return {
			desktop: false, managed: false, locked: false, readOnly: false,
			profileDir: dir, lockPath: null,
			appRunning: false, lockPresent: false, lockError: null,
			probeSource: "not-desktop", probeError: null, probeFailed: false, failClosed: false,
			checkedAt: null
		};
	}
	const lockPath = join(dir, DESKTOP_LOCK_FILE);
	const { lockPresent, lockError } = lockFileState(lockPath);
	// opts.probe 仅供诊断/单测注入（如模拟探测失败）；生产调用不传，走真实进程探测。
	const probe = typeof opts.probe === "function" ? opts.probe(opts) : probeDesktopApp(opts);
	const appRunning = probe.running === true ? true : probe.running === false ? false : null;
	const probeFailed = appRunning === null;
	const probeError = probeFailed ? (probe.error ?? "进程探测失败（未知原因）") : null;
	const locked = lockPresent || appRunning === true || probeFailed;
	return {
		desktop: true, managed: true, locked, readOnly: locked, profileDir: dir, lockPath,
		appRunning, lockPresent, lockError,
		probeSource: probe.source, probeError, probeFailed, failClosed: probeFailed,
		checkedAt: probe.checkedAt ?? null
	};
}

function engineManagedMessage(action) {
	return `桌面版由 DeepSeek Harness 桌面应用托管，drydock 不代管引擎（${action}）：未启动、未停止、未重启任何进程。请在桌面应用中操作：需要重启引擎时请关闭并重新启动桌面应用。`;
}

function profileLockedMessage(action, state) {
	const reasons = [];
	if (state.appRunning === true) reasons.push("检测到 DeepSeek Harness 桌面应用进程正在运行");
	if (state.lockPresent) reasons.push("profiles/desktop 正被应用持锁");
	if (state.probeFailed) reasons.push(`进程探测失败，无法确认桌面应用是否已退出（${state.probeError ?? "未知原因"}），已按只读保守处理`);
	const why = reasons.length > 0 ? `（${reasons.join("；")}）` : "";
	return `桌面版正在运行或无法确认已退出${why}，拒绝写入（${action}）。请先从系统托盘完全退出 DeepSeek Harness 桌面应用，确认进程列表中已无该应用后再重试。`;
}

/**
 * 引擎生命周期拦截：桌面 profile → 返回 409 desktop-managed 响应体；非桌面 → null。
 * 调用方拿到非 null 直接返回（且不得 spawn / kill / 写 engine-intent）。
 */
export function engineManagementBlock(profileDir, action = "管理引擎", opts = {}) {
	if (!isDesktopProfile(profileDir)) return null;
	const state = desktopConsoleStatus(profileDir, opts);
	const message = engineManagedMessage(action);
	return {
		ok: false,
		code: DESKTOP_MANAGED_CODE,
		status: 409,
		desktop: true,
		locked: state.locked,
		managedBy: DESKTOP_PROFILE_NAME,
		appRunning: state.appRunning,
		lockPresent: state.lockPresent,
		probeSource: state.probeSource,
		probeError: state.probeError,
		failClosed: state.failClosed,
		error: message,
		message
	};
}

/**
 * profile 写操作拦截：桌面 profile 且（运行中 / 持锁 / 探测失败）→ 返回 409 desktop-locked 响应体；否则 null。
 * 应用完全退出（无 lock 且探测确认无桌面进程）后放行离线写操作。
 */
export function profileWriteBlock(profileDir, action = "修改 profile", opts = {}) {
	const state = desktopConsoleStatus(profileDir, opts);
	if (!state.locked) return null;
	const message = profileLockedMessage(action, state);
	return {
		ok: false,
		code: DESKTOP_LOCKED_CODE,
		status: 409,
		desktop: true,
		locked: true,
		readOnly: true,
		appRunning: state.appRunning,
		lockPresent: state.lockPresent,
		probeSource: state.probeSource,
		probeError: state.probeError,
		failClosed: state.failClosed,
		error: message,
		message
	};
}
