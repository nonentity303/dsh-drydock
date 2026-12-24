/**
 * probe.mjs — 「隔离试跑」（L2 probe）：把插件的「装得上、起得来」从开发设施变成**可被安装门禁消费的证据**。
 *
 * 干什么：
 *   1. `probeSpec()`：在**隔离 DSH_HOME + 临时端口**里把目标插件真装一次、起一次、验一次，跑完清干净；
 *      返回 `{ ok, code, verdict, steps, evidence }`，证据沿用 evidence-v1（不升 schema，30 天 TTL）。
 *   2. `detectDuplicateCore()`：检查 `<profile>/node_modules/<包>/node_modules/@deepseek-ai/*` 是否带核心包副本，
 *      用 realpath 与宿主侧对比，判定 `duplicate-core`（默认 warn；**不自动删**，副本是包作者/用户的事）。
 *   3. `probeRefusals()`：安装门禁的 probe 层（`hostGateRefusals` 之后可选的第二层）。**默认关**：
 *      只有 `DSH_DRYDOCK_PROBE=1` 或显式 `probe:true` 才启用；probe 失败才拒绝安装，超时/不可用一律放行 + warn。
 *   4. `resolveSpecSource()`：把 spec 解析成「可安装目标」（本地 tgz / registry 下载件 / github 钉 commit），
 *      网络与下载器全部可注入，测试不联网、不真装包。
 *
 * ⚠ 安全边界（必须与 README / SECURITY / UI 三处口径一致，不要含糊）：
 *    **probe 会以当前用户权限执行第三方插件代码，不是沙箱，不做恶意代码判定。**
 *    它能回答的只有「这个包在这台机器的隔离 profile 里装不装得上、能不能拉起引擎」；
 *    它**不能**回答「这个包安不安全」。要求沙箱隔离/恶意代码扫描的，本模块不提供，也不要暗示提供。
 *
 * 红线：
 *   · 不碰用户真实 `~/.dsh`（baseHome 位于/等于它时直接拒绝）；不碰 3080/3081/33080；
 *   · 隔离 home 只用 `<baseHome>/probe/<时间戳>-<pid>`，收尾**成功/失败都删**；
 *   · 端口默认 bind 0 取空闲；显式端口过禁用列表检查；
 *   · 子进程一律 `stdio:'ignore'` + 文件重定向（受限沙箱会拒管道 stdio）；
 *   · 证据里只出现文件名/相对路径/版本号，不出现家目录、绝对路径、凭据（日志尾部只留在回执里）。
 *
 * 可注入依赖（测试全部走注入，不 spawn、不联网）：
 *   deps.run           一条短命令（init / plugin add），返回 {ok, code, timedOut, spawnError, stdout, stderr}
 *   deps.boot          启动冒烟（拉起 → 就绪 → 停止），返回 {ok, status, stopped, timedOut, reason}
 *   deps.allocatePort  bind 0 取空闲端口，返回 {port, release} 或数字
 *   deps.isPortFree    端口空闲探测
 *   deps.fsx           文件操作子集（existsSync/mkdirSync/readFileSync/writeFileSync/renameSync/rmSync/realpathSync）
 *   deps.clock         时间源（默认 Date.now）
 *   deps.sigs          崩溃签名表（数组 / 带 classifyLine 的对象 / 函数）；显式传 null = 强制「签名表不可用」
 *   deps.detectDuplicates  是否在装完后跑双实例检测（默认 true）
 */

import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import {
	appendFileSync,
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync
} from "node:fs";
import { connect, createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, join, resolve } from "node:path";
import { DEFAULT_TTL_DAYS } from "./evidence-schema.mjs";
import { composeEvidence, readToolInfo, validateEvidence } from "./evidence.mjs";
import { HOST_FORMS } from "./host-profile.mjs";
import { redactUserPaths } from "./shadow-boot.mjs";

// ---------------------------------------------------------------- 常量

/** 证据 schema 不升版：probe 证据仍是 `drydock-evidence/1`。 */
export const PROBE_EVIDENCE_SCHEMA = "drydock-evidence/1";
/** probe 的隔离 profile 名（固定；证据里只记名字，不记路径）。 */
export const PROBE_PROFILE_NAME = "drydock-probe";
/** 默认总预算：90s（装包 + 起引擎；足够慢机器，又不至于把安装流程拖死）。 */
export const DEFAULT_PROBE_TIMEOUT_MS = 90000;
/** 绝对禁用端口：3080/3081 是用户的正式环境，33080 是既有隔离测试引擎。 */
export const RESERVED_PORTS = Object.freeze([3080, 3081, 33080]);
/** 开启 probe 的环境变量名（默认关，绝不因为"能测"就默认测）。 */
export const PROBE_ENV_NAME = "DSH_DRYDOCK_PROBE";
/** 隔离工作目录默认根（系统临时目录；调用方可用 baseHome 覆盖）。 */
export const DEFAULT_BASE_HOME = join(tmpdir(), "dsh-drydock-probe");
/** probe 的机器码（拒绝/放行判定只认这四个，不新造模糊结论）。 */
export const PROBE_CODES = Object.freeze({
	ok: "install-probe-ok",
	failed: "install-probe-failed",
	timeout: "probe-timeout",
	unavailable: "probe-unavailable"
});
/** probe 的两个固定检查 id（证据 checks 里固定出现；额外检查由调用方以 extraChecks 传入）。 */
export const PROBE_CHECK_IDS = Object.freeze({ install: "install-probe", boot: "boot-smoke" });
/** 被检查的核心包（双实例会让 Symbol 身份错位：`Cannot read properties of undefined (reading 'prepare')`）。 */
export const CORE_PACKAGES = Object.freeze([
	"@deepseek-ai/cordis",
	"@deepseek-ai/schemastery",
	"@deepseek-ai/cosmokit"
]);
/** 安全边界口径（代码注释 / --help / 文档三处共用同一句话，避免措辞漂移）。 */
export const SAFETY_NOTE = "probe 会以当前用户权限执行第三方插件代码，不是沙箱，不做恶意代码判定。";

// ---------------------------------------------------------------- 小工具

const messageOf = (error) => (error instanceof Error ? error.message : String(error ?? "未知错误"));
const truthyOk = (value) => value !== null && typeof value === "object" && value.ok === true;

function positiveInt(value, fallback) {
	const n = Number(value);
	return Number.isInteger(n) && n > 0 ? n : fallback;
}

function normalizePortOption(value) {
	if (value === undefined || value === null || value === "") return null;
	const n = Number(value);
	return Number.isInteger(n) ? n : Number.NaN;
}

function normalizePath(value) {
	const absolute = resolve(String(value));
	return process.platform === "win32" ? absolute.replace(/\//g, "\\") : absolute;
}
const samePath = (a, b) => normalizePath(a).toLowerCase() === normalizePath(b).toLowerCase();
const insidePath = (child, parent) => {
	const c = normalizePath(child).toLowerCase();
	const p = normalizePath(parent).toLowerCase().replace(/[\\/]+$/, "");
	return c !== p && (c.startsWith(p + "\\") || c.startsWith(p + "/"));
};

/** 用户真实 `~/.dsh`（按 USERPROFILE 推导；probe 绝不写这里）。 */
function realDshHome() {
	return join(process.env.USERPROFILE || homedir(), ".dsh");
}

/** 读文件尾部（日志很大时只留尾巴；读不到就空串，绝不抛）。 */
function readTail(file, max = 12000) {
	try {
		const text = readFileSync(file, "utf8");
		return text.length > max ? text.slice(-max) : text;
	} catch {
		return "";
	}
}

/** 脱敏 + 去掉绝对路径（证据 detail 里不许出现家目录/盘符路径/凭据）。 */
export function safeProbeText(text, max = 400) {
	let out = redactUserPaths(String(text ?? ""));
	out = out.replace(/[A-Za-z]:[\\/][^\s"'）)]*/g, "<路径>");
	out = out.replace(/(?:^|[\s("'=])\/(?:[^\s"'）)]+\/)+[^\s"'）)]*/g, (matched) => `${matched[0] === "/" ? "" : matched[0]}<路径>`);
	out = out.replace(/Bearer\s+[^\s"']+/gi, "Bearer <redacted>");
	out = out.replace(/\b(token|password|api[_-]?key)\b\s*[=:]\s*[^\s"',;]+/gi, "$1=<redacted>");
	out = out.replace(/\s+/g, " ").trim();
	return out.length > max ? `${out.slice(0, max)}…` : out;
}

/** 输出摘要：只取第一行，命中敏感词就整体省略（证据里也不留）。 */
function outputSnippet(text) {
	const body = String(text ?? "");
	if (/token|Bearer|password|api[_-]?key/i.test(body)) return "（输出含敏感字段，已省略；完整日志见收尾保留的日志文件）";
	const line = body.trim().split(/\r?\n/).find((row) => row.trim() !== "") ?? "";
	return safeProbeText(line, 240);
}

/** 文件名片段净化（证据文件名用；scoped 包名里的 `/` 换成 `_`）。 */
function sanitizeSegment(value) {
	return String(value ?? "unknown").replace(/[^A-Za-z0-9@._+-]+/g, "_");
}

/** 证据文件名：`<name>@<version>.json`（与 drydock-verify 浅档同一口径）。 */
export function probeEvidenceFileName(plugin) {
	return `${sanitizeSegment(plugin?.name)}@${sanitizeSegment(plugin?.version)}.json`;
}

// ---------------------------------------------------------------- 默认依赖

const defaultFsx = {
	existsSync: (path) => existsSync(path),
	mkdirSync: (path, options) => mkdirSync(path, options),
	readFileSync: (path, encoding) => readFileSync(path, encoding),
	writeFileSync: (path, data, encoding) => writeFileSync(path, data, encoding),
	renameSync: (from, to) => renameSync(from, to),
	rmSync: (path, options) => rmSync(path, options),
	realpathSync: (path) => realpathSync(path)
};

function normalizeFsx(raw) {
	const source = raw !== null && typeof raw === "object" ? raw : {};
	const pick = (name) => (typeof source[name] === "function" ? source[name] : defaultFsx[name]);
	const fsx = {};
	for (const name of Object.keys(defaultFsx)) fsx[name] = pick(name);
	return fsx;
}

/** 端口空闲探测：127.0.0.1 上能连上 = 有监听者。 */
function portFree(port, timeoutMs = 400) {
	return new Promise((done) => {
		let settled = false;
		const finish = (free) => {
			if (settled) return;
			settled = true;
			done(free);
		};
		const socket = connect({ host: "127.0.0.1", port });
		socket.setTimeout(timeoutMs);
		socket.once("connect", () => { socket.destroy(); finish(false); });
		socket.once("timeout", () => { socket.destroy(); finish(true); });
		socket.once("error", () => finish(true));
	});
}

/** bind 0 取空闲端口（release 由调用方在收尾调用；失败也要能收尾）。 */
export function allocateProbePort() {
	return new Promise((done) => {
		const server = createServer();
		server.unref();
		server.once("error", (error) => done({ port: null, release: () => {}, error: messageOf(error) }));
		server.listen(0, "127.0.0.1", () => {
			let address = null;
			try {
				address = server.address();
			} catch {
				address = null;
			}
			const port = address !== null && typeof address === "object" ? address.port : null;
			done({
				port,
				release: () => new Promise((released) => {
					try {
						server.close(() => released(true));
					} catch {
						released(true);
					}
				})
			});
		});
	});
}

/**
 * 找 dsh 的 `lib/bin.js`（与 `lib/shadow-boot.mjs` 同一口径：环境变量覆盖 > PATH 扫描 npm 全局布局）。
 * 直接 spawn `dsh` 在 Windows 上会被 `.cmd` shim 挡住（Node 不经 shell 不认 PATHEXT），所以优先走 `node bin.js`。
 */
function resolveDshBinary() {
	const explicit = process.env.DSH_PROBE_DSH_BIN || process.env.DSH_SHADOW_DSH_BIN || process.env.DSH_VERIFY_DSH_BIN;
	if (typeof explicit === "string" && explicit.trim() !== "" && existsSync(explicit.trim())) return { path: resolve(explicit.trim()), how: "环境变量" };
	// 1.3.0（2026-12-24）：优先用**当前运行的引擎**的 dsh —— drydock 宿主在 dsh 引擎进程里跑时 process.argv[1] 就是
	// …/@deepseek-ai/dsh/lib/bin.js。与 shadow-boot 预演同一口径，避免 PATH 里还有旧版时试跑/预演悄悄用了别的版本。
	const argvBin = process.argv[1];
	if (typeof argvBin === "string" && /[\\/](?:@deepseek-ai[\\/]dsh|dsh)[\\/]lib[\\/]bin\.js$/i.test(argvBin) && existsSync(argvBin)) return { path: resolve(argvBin), how: "当前运行引擎" };
	const dirs = String(process.env.PATH || "").split(delimiter).filter((dir) => dir !== "");
	for (const dir of dirs) {
		const candidate = join(dir, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
		if (existsSync(candidate)) return { path: resolve(candidate), how: "PATH 查找" };
	}
	return null;
}

/**
 * 默认 `run`：跑一条**有限时长**的短命令（init / plugin add）。
 * 受限沙箱会拒管道 stdio（`spawn EPERM`），所以一律 `stdio:['ignore', fd, fd]` 把输出重定向到日志文件。
 */
async function defaultRun(command, args = [], options = {}) {
	const {
		env = process.env,
		cwd = process.cwd(),
		timeoutMs = 60000,
		logFile = null,
		label = "run",
		shell = false
	} = options;
	return await new Promise((done) => {
		let fd = null;
		let child = null;
		let settled = false;
		let timer = null;
		const finish = (payload) => {
			if (settled) return;
			settled = true;
			if (timer !== null) clearTimeout(timer);
			done({ stdout: "", stderr: "", code: null, timedOut: false, spawnError: null, output: readTail(logFile), ...payload });
		};
		try {
			if (logFile !== null) {
				try {
					appendFileSync(logFile, `\n$ ${label}: ${command} ${args.join(" ")}\n`, "utf8");
				} catch {
					/* 日志写不进去不影响执行 */
				}
				fd = openSync(logFile, "a");
			}
			child = spawn(command, args, {
				env,
				cwd,
				shell,
				windowsHide: true,
				stdio: ["ignore", fd === null ? "ignore" : fd, fd === null ? "ignore" : fd]
			});
		} catch (error) {
			finish({ ok: false, spawnError: messageOf(error), error: messageOf(error) });
			return;
		} finally {
			if (fd !== null) {
				try {
					closeSync(fd);
				} catch {
					/* 子进程已继承 fd */
				}
				fd = null;
			}
		}
		const budget = Number(timeoutMs);
		if (Number.isFinite(budget) && budget > 0) {
			timer = setTimeout(() => {
				try {
					child.kill?.("SIGKILL");
				} catch {
					/* 已退出 */
				}
				finish({ ok: false, timedOut: true, signal: "timeout", error: `超过 ${Math.round(budget / 1000)}s` });
			}, budget);
		}
		child.once?.("error", (error) => finish({ ok: false, spawnError: messageOf(error), error: messageOf(error) }));
		child.once?.("close", (code, signal) => finish({ ok: code === 0, code, signal }));
	});
}

/** 结束进程树：Windows 用 taskkill /T /F（被拒时退回子进程句柄），其它平台 SIGTERM→SIGKILL。 */
async function killTree(child, pid) {
	if (!Number.isInteger(pid) || pid <= 0) return "没有有效 pid";
	if (process.platform === "win32") {
		try {
			const result = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { encoding: "utf8", windowsHide: true, timeout: 20000 });
			if (result.status === 0) return "taskkill /T /F";
		} catch {
			/* 退回句柄 */
		}
	}
	try {
		child?.kill?.("SIGTERM");
		await new Promise((done) => setTimeout(done, 300));
		child?.kill?.("SIGKILL");
		return "SIGTERM/SIGKILL";
	} catch (error) {
		return `结束进程失败：${messageOf(error)}`;
	}
}

/**
 * 默认 `boot`：拉起引擎 → 从日志里解析入口地址 → HTTP 探活 → 停止并等端口释放。
 * 只在真机路径使用；单测一律注入假 boot（不 spawn 真引擎）。
 */
async function defaultBoot(options = {}) {
	const {
		command,
		commandArgs = [],
		env = process.env,
		cwd = process.cwd(),
		port,
		timeoutMs = 60000,
		logFile = null,
		shell = false
	} = options;
	const startedAt = Date.now();
	return await new Promise((done) => {
		let fd = null;
		let child = null;
		let settled = false;
		let earlyExit = null;
		const finish = async (payload) => {
			if (settled) return;
			settled = true;
			for (const stream of [child?.stdout, child?.stderr]) {
				try {
					stream?.destroy?.();
				} catch {
					/* 忽略 */
				}
			}
			done({ output: readTail(logFile), status: null, stopped: false, timedOut: false, reason: null, ...payload });
		};
		try {
			if (logFile !== null) fd = openSync(logFile, "a");
			child = spawn(command, commandArgs, {
				env,
				cwd,
				detached: true,
				shell,
				windowsHide: true,
				stdio: ["ignore", fd === null ? "ignore" : fd, fd === null ? "ignore" : fd]
			});
		} catch (error) {
			finish({ ok: false, spawnError: messageOf(error), reason: `无法启动探针引擎：${messageOf(error)}` });
			return;
		} finally {
			if (fd !== null) {
				try {
					closeSync(fd);
				} catch {
					/* 子进程已继承 */
				}
				fd = null;
			}
		}
		const pid = Number(child.pid);
		child.once?.("exit", (code, signal) => {
			if (earlyExit === null) earlyExit = { code, signal };
		});
		child.once?.("error", (error) => {
			if (earlyExit === null) earlyExit = { error: messageOf(error) };
		});
		const tokenUrlOf = () => {
			const matched = /dsh web:\s*(https?:\/\/\S+)/.exec(readTail(logFile));
			return matched === null ? null : matched[1].trim();
		};
		const loop = async () => {
			for (;;) {
				if (settled) return;
				if (earlyExit !== null) {
					const how = earlyExit.error ? earlyExit.error : `exit ${String(earlyExit.code)}${earlyExit.signal ? ` / ${earlyExit.signal}` : ""}`;
					try {
						child.kill?.("SIGKILL");
					} catch {
						/* 已退出 */
					}
					await finish({ ok: false, code: earlyExit.code, reason: `探针引擎提前退出（${how}）` });
					return;
				}
				if (Date.now() - startedAt >= timeoutMs) {
					const killed = await killTree(child, pid);
					await finish({ ok: false, timedOut: true, reason: `探针引擎在 ${Math.round(timeoutMs / 1000)}s 内未就绪（已停止：${killed}）` });
					return;
				}
				const url = tokenUrlOf();
				if (url !== null) {
					try {
						const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(Math.min(3000, timeoutMs)) });
						try {
							if (response.body) await response.body.cancel();
						} catch {
							/* 不读正文 */
						}
						const status = Number(response.status);
						if (status === 200 || (status >= 300 && status < 400)) {
							const killed = await killTree(child, pid);
							let free = await portFree(port);
							const until = Date.now() + 8000;
							while (!free && Date.now() < until) {
								await new Promise((wait) => setTimeout(wait, 200));
								free = await portFree(port);
							}
							await finish({ ok: true, status, stopped: free, reason: free ? null : `引擎已停止但端口 ${port} 仍被占用（${killed}）` });
							return;
						}
					} catch {
						/* 继续轮询 */
					}
				}
				await new Promise((wait) => setTimeout(wait, 250));
			}
		};
		void loop();
	});
}

function normalizeDeps(raw) {
	const deps = raw !== null && typeof raw === "object" ? raw : {};
	return {
		run: typeof deps.run === "function" ? deps.run : defaultRun,
		boot: typeof deps.boot === "function" ? deps.boot : defaultBoot,
		allocatePort: typeof deps.allocatePort === "function" ? deps.allocatePort : allocateProbePort,
		isPortFree: typeof deps.isPortFree === "function" ? deps.isPortFree : portFree,
		fsx: normalizeFsx(deps.fsx),
		clock: typeof deps.clock === "function" ? deps.clock : Date.now,
		detectDuplicates: deps.detectDuplicates !== false,
		sigs: deps.sigs
	};
}

// ---------------------------------------------------------------- spec 解析（registry / github / 本地）

const REGISTRY_NAME_RE = /^(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** 解析 registry spec：`name` / `name@version` / `@scope/name[@version]`；不合法返回 ok:false。 */
export function parseRegistrySpec(spec) {
	const raw = String(spec ?? "").trim();
	if (raw === "") return { ok: false, name: null, version: null };
	const at = raw.lastIndexOf("@");
	let name = raw;
	let version = null;
	if (at > 0) {
		name = raw.slice(0, at);
		version = raw.slice(at + 1).trim();
		if (version === "") version = null;
	}
	if (!REGISTRY_NAME_RE.test(name)) return { ok: false, name: raw, version };
	return { ok: true, name, version };
}

/** 解析 github spec：`github:owner/repo[#ref]`；不合法返回 ok:false。 */
export function parseGithubSpec(spec) {
	const raw = String(spec ?? "").trim();
	if (!/^github:/i.test(raw)) return { ok: false };
	const rest = raw.slice("github:".length);
	const hash = rest.indexOf("#");
	const repoPart = hash === -1 ? rest : rest.slice(0, hash);
	const ref = hash === -1 ? null : rest.slice(hash + 1).trim() || null;
	const matched = /^([A-Za-z0-9][A-Za-z0-9._-]*)\/([A-Za-z0-9._-]+)$/.exec(repoPart.trim());
	if (matched === null) return { ok: false };
	return { ok: true, owner: matched[1], repo: matched[2], ref };
}

/** spec 形态判定（不联网、不读盘）：local / registry / github / unsupported。 */
export function classifySpecShape(spec, { fsx = null } = {}) {
	const raw = String(spec ?? "").trim();
	const exists = typeof fsx?.existsSync === "function" ? fsx.existsSync : existsSync;
	if (raw === "") return { kind: "unsupported", value: raw };
	const lower = raw.toLowerCase();
	if (lower.endsWith(".tgz") || lower.endsWith(".tar.gz")) {
		const path = resolve(raw);
		return exists(path) ? { kind: "local", value: raw, path } : { kind: "missing", value: raw, path };
	}
	if (/^github:/i.test(raw)) {
		return parseGithubSpec(raw).ok ? { kind: "github", value: raw } : { kind: "unsupported", value: raw };
	}
	return parseRegistrySpec(raw).ok ? { kind: "registry", value: raw } : { kind: "unsupported", value: raw };
}

function sha512OfFile(file) {
	try {
		return createHash("sha512").update(readFileSync(file)).digest("hex");
	} catch {
		return null;
	}
}

/** 默认网络 JSON（懒加载，避免 probe.mjs 静态拖入自更新模块的全部依赖）。 */
async function defaultGetJson(url) {
	const { httpsGetJson } = await import("./self-update.mjs");
	return await httpsGetJson(url);
}

/** 默认下载器（懒加载 lib/downloader.js；SRI 门禁在下载器内）。 */
async function defaultDownload(url, log, options) {
	const { downloadUrl } = await import("./downloader.js");
	return await downloadUrl(url, log, options);
}

function pickLatestManifest(packument) {
	if (packument === null || typeof packument !== "object") return null;
	const tags = packument["dist-tags"];
	const latest = tags !== null && typeof tags === "object" && typeof tags.latest === "string" ? tags.latest : null;
	const versions = packument.versions;
	if (latest !== null && versions !== null && typeof versions === "object" && versions[latest] !== undefined) return versions[latest];
	return null;
}

function registryUrl(name, version) {
	const encoded = encodeURIComponent(name).replace(/%2F/gi, "/");
	return version === null ? `https://registry.npmjs.org/${encoded}` : `https://registry.npmjs.org/${encoded}/${encodeURIComponent(version)}`;
}

/**
 * 把 spec 解析成「可安装目标」。
 * @returns {Promise<{ok: boolean, code: string, kind?: string, spec?: string, name?: string|null, version?: string|null,
 *   installTarget?: string, tarballFile?: string|null, temporary?: boolean, tarballSha512?: string|null,
 *   manifest?: object|null, commit?: string, ref?: string, sourceDrift?: object|null, message?: string}>}
 */
export async function resolveSpecSource(options = {}) {
	const spec = String(options.spec ?? "").trim();
	if (spec === "") return { ok: false, code: "spec-invalid", message: "spec 为空" };
	const getJson = typeof options.getJson === "function" ? options.getJson : defaultGetJson;
	const download = typeof options.download === "function" ? options.download : defaultDownload;
	const log = typeof options.log === "function" ? options.log : () => {};
	const kind = typeof options.kind === "string" && options.kind !== "" ? options.kind : classifySpecShape(spec).kind;
	const cacheDir = resolve(typeof options.cacheDir === "string" && options.cacheDir !== "" ? options.cacheDir : join(tmpdir(), "dsh-drydock-probe-cache"));

	if (kind === "local" || kind === "missing") {
		const path = resolve(spec);
		if (!existsSync(path)) return { ok: false, code: "spec-unreadable", message: `本地 tarball 不存在：${basename(path)}` };
		return {
			ok: true,
			code: "spec-resolved",
			kind: "local",
			spec: basename(path),
			name: null,
			version: null,
			installTarget: path,
			tarballFile: path,
			temporary: false,
			tarballSha512: sha512OfFile(path),
			manifest: null
		};
	}

	if (kind === "registry") {
		const parsed = parseRegistrySpec(spec);
		if (!parsed.ok) return { ok: false, code: "spec-invalid", message: `不是合法的 registry spec：${spec}` };
		let body;
		try {
			body = await getJson(registryUrl(parsed.name, parsed.version));
		} catch (error) {
			return { ok: false, code: "spec-unavailable", message: `无法从 registry 取包信息（${messageOf(error)}）` };
		}
		const manifest = parsed.version === null ? pickLatestManifest(body) : body;
		if (manifest === null || typeof manifest !== "object") return { ok: false, code: "spec-unavailable", message: "registry 返回的包信息里没有可用版本（dist-tags.latest 缺失）" };
		if (manifest.name !== parsed.name) return { ok: false, code: "spec-invalid", message: `registry 返回的包名 ${String(manifest.name)} 与请求 ${parsed.name} 不一致（可能被镜像/写法劫持）` };
		const version = typeof manifest.version === "string" && manifest.version !== "" ? manifest.version : parsed.version;
		const dist = manifest.dist !== null && typeof manifest.dist === "object" ? manifest.dist : {};
		if (typeof dist.tarball !== "string" || dist.tarball === "") return { ok: false, code: "spec-invalid", message: `${parsed.name}@${String(version)} 的包信息没有 dist.tarball` };
		const expect = {};
		if (typeof dist.integrity === "string" && dist.integrity !== "") expect.integrity = dist.integrity;
		if (typeof dist.shasum === "string" && dist.shasum !== "") expect.shasum = dist.shasum;
		let downloaded;
		try {
			downloaded = await download(dist.tarball, log, Object.keys(expect).length > 0 ? { expect } : { allowUnverified: true });
		} catch (error) {
			return { ok: false, code: "spec-download-failed", message: `下载失败（${messageOf(error)}）` };
		}
		if (!downloaded || downloaded.status !== "downloaded" || !downloaded.file) {
			const code = downloaded?.code === "blocked" ? "spec-integrity-failed" : "spec-download-failed";
			return { ok: false, code, message: downloaded?.message ?? "下载失败（未返回文件）" };
		}
		return {
			ok: true,
			code: "spec-resolved",
			kind: "registry",
			spec: `${parsed.name}@${String(version)}`,
			name: parsed.name,
			version: typeof version === "string" ? version : null,
			installTarget: resolve(downloaded.file),
			tarballFile: resolve(downloaded.file),
			temporary: true,
			tarballSha512: sha512OfFile(downloaded.file),
			manifest,
			cacheDir
		};
	}

	if (kind === "github") {
		const parsed = parseGithubSpec(spec);
		if (!parsed.ok) return { ok: false, code: "spec-invalid", message: `不是合法的 github spec（应形如 github:owner/repo[#ref]）：${spec}` };
		const { owner, repo } = parsed;
		try {
			const meta = await getJson(`https://api.github.com/repos/${owner}/${repo}`);
			const ref = parsed.ref ?? (meta !== null && typeof meta === "object" && typeof meta.default_branch === "string" && meta.default_branch !== "" ? meta.default_branch : "main");
			const commitBody = await getJson(`https://api.github.com/repos/${owner}/${repo}/commits/${encodeURIComponent(ref)}`);
			const sha = commitBody !== null && typeof commitBody === "object" && typeof commitBody.sha === "string" ? commitBody.sha.trim().toLowerCase() : "";
			if (!/^[a-f0-9]{40}$/.test(sha)) return { ok: false, code: "spec-unavailable", message: "api.github.com 没有返回可用的 commit SHA（拒绝在无钉住 commit 的情况下继续）" };
			const manifest = await getJson(`https://raw.githubusercontent.com/${owner}/${repo}/${sha}/package.json`);
			if (manifest === null || typeof manifest !== "object" || typeof manifest.name !== "string" || manifest.name.trim() === "") {
				return { ok: false, code: "spec-invalid", message: "GitHub 仓库根目录的 package.json 不可解析（可能不是 npm 包）" };
			}
			const downloaded = await download(`https://codeload.github.com/${owner}/${repo}/tar.gz/${sha}`, log, { allowUnverified: true });
			if (!downloaded || downloaded.status !== "downloaded" || !downloaded.file) {
				return { ok: false, code: "spec-download-failed", message: downloaded?.message ?? "codeload 下载失败（未返回文件）" };
			}
			const previousCommit = typeof options.previousCommit === "string" && /^[a-f0-9]{40}$/i.test(options.previousCommit.trim()) ? options.previousCommit.trim().toLowerCase() : null;
			const sourceDrift = previousCommit !== null && previousCommit !== sha ? { changed: true, previousCommit, currentCommit: sha } : null;
			return {
				ok: true,
				code: "spec-resolved",
				kind: "github",
				spec: `github:${owner}/${repo}#${ref}`,
				name: manifest.name.trim(),
				version: typeof manifest.version === "string" && manifest.version !== "" ? manifest.version : "0.0.0-unknown",
				commit: sha,
				ref,
				sourceDrift,
				installTarget: `github:${owner}/${repo}#${sha}`,
				tarballFile: resolve(downloaded.file),
				temporary: true,
				tarballSha512: sha512OfFile(downloaded.file),
				manifest,
				cacheDir
			};
		} catch (error) {
			return { ok: false, code: "spec-unavailable", message: `GitHub 解析失败（${messageOf(error)}）` };
		}
	}

	return { ok: false, code: "spec-invalid", message: `不支持的 spec 形态：${spec}` };
}

/** 清理 resolveSpecSource 下载的临时件（本地 tgz 绝不删）。 */
export function cleanupSpecSource(source, { fsx = null } = {}) {
	if (source === null || typeof source !== "object" || source.temporary !== true || typeof source.tarballFile !== "string") return { ok: true, removed: false };
	const fs = normalizeFsx(fsx);
	try {
		fs.rmSync(source.tarballFile, { force: true });
		return { ok: true, removed: true };
	} catch (error) {
		return { ok: false, removed: false, message: `清理临时下载件失败：${messageOf(error)}` };
	}
}

// ---------------------------------------------------------------- 失败归类（复用崩溃签名表，可注入降级）

/** 一条签名是否命中：支持 match=RegExp/string，或 pattern=string。 */
function matchSignature(sig, body) {
	if (sig === null || typeof sig !== "object") return false;
	const match = sig.match;
	if (match instanceof RegExp) return match.test(body);
	if (typeof match === "string" && match !== "") return body.includes(match);
	if (typeof sig.pattern === "string" && sig.pattern !== "") {
		try {
			return new RegExp(sig.pattern, "i").test(body);
		} catch {
			return false;
		}
	}
	return false;
}

/** 归一签名源：数组 / {CRASH_SIGNATURES} / {classifyLine} / 函数。 */
function normalizeSigs(sigs) {
	if (Array.isArray(sigs)) return { kind: "list", list: sigs };
	if (typeof sigs === "function") return { kind: "fn", fn: sigs };
	if (sigs !== null && typeof sigs === "object") {
		if (Array.isArray(sigs.CRASH_SIGNATURES)) return { kind: "list", list: sigs.CRASH_SIGNATURES };
		if (typeof sigs.classifyLine === "function") return { kind: "classifyLine", fn: sigs.classifyLine };
		if (typeof sigs.classify === "function") return { kind: "fn", fn: sigs.classify };
	}
	return { kind: "none" };
}

/** 通用归类（签名表不可用/未命中时的降级；标注 matchedBy:"fallback" 与 degraded）。 */
export function fallbackClassify(phase, text) {
	const body = String(text ?? "");
	const hit = (pattern) => pattern.test(body);
	if (phase === "install") {
		if (hit(/ERR_PNPM_FETCH_404|No matching version|notarget|ETARGET|404 Not Found/i)) {
			return { phase: "install", rootCause: "registry 上找不到该版本（可能尚未发布）", action: "确认该版本已发布并可见；未发布时这是预期失败，不是安装器的问题" };
		}
		if (hit(/ENOENT|Cannot find module|ERR_MODULE_NOT_FOUND/i)) {
			return { phase: "plugin-load", rootCause: "插件构造期读文件/解析包失败（包不完整或被移动）", action: "先 3081 /plugins 禁用该插件观察；必要时重装或换版本" };
		}
		if (hit(/EACCES|EPERM|EBUSY/i)) {
			return { phase: "install", rootCause: "目标目录不可写或文件被占用", action: "关闭占用进程/换可写目录后重试；不要把权限问题当坏包" };
		}
		if (hit(/peer|ERESOLVE/i)) {
			return { phase: "install", rootCause: "依赖/peer 解析冲突", action: "核对 peerDependencies 与宿主版本；必要时让包作者放宽 peer 范围" };
		}
		return { phase: "install", rootCause: "安装命令未成功（原因见日志）", action: "查看收尾保留的 probe 日志；先禁用该插件观察" };
	}
	if (phase === "boot" || phase === "ready") {
		if (hit(/already registered|did not activate|Cannot read properties of undefined|without inject/i)) {
			return { phase: "plugin-load", rootCause: "插件加载期失败（注册冲突/服务注入时机不对）", action: "先 3081 /plugins 禁用该插件观察；必要时重装" };
		}
		if (hit(/EADDRINUSE|address already in use/i)) {
			return { phase: "boot", rootCause: "探针端口被占用", action: "换端口或释放占用后重试（本项可能是环境问题，不是坏包）" };
		}
		return { phase: "boot", rootCause: "引擎启动后未能在预算内就绪", action: "查看探针日志尾部；先禁用该插件观察是否是它拖垮启动" };
	}
	return { phase: phase ?? "unknown", rootCause: "未预期的失败阶段", action: "保留现场日志并交 doctor 报告" };
}

/**
 * 失败归类：优先签名表，其次通用归类（标注 degraded）。
 * @param {{phase?: string, text?: string, sigs?: unknown, degraded?: boolean}} input
 * @returns {{matchedBy: "signature"|"fallback", id: string|null, phase: string, rootCause: string, action: string, degraded: boolean}}
 */
export function classifyProbeFailure({ phase = "install", text = "", sigs = null, degraded = false } = {}) {
	const body = String(text ?? "");
	const source = normalizeSigs(sigs);
	if (source.kind === "list") {
		for (const sig of source.list) {
			if (!matchSignature(sig, body)) continue;
			return {
				matchedBy: "signature",
				id: String(sig.id ?? "unknown"),
				phase: typeof sig.phase === "string" && sig.phase !== "" ? sig.phase : phase,
				rootCause: String(sig.rootCause ?? "签名命中（签名表未给 rootCause）"),
				action: String(sig.action ?? "按签名表处置"),
				degraded
			};
		}
	} else if (source.kind === "fn") {
		let hit = null;
		try {
			hit = source.fn(body, phase);
		} catch {
			hit = null;
		}
		if (hit !== null && typeof hit === "object") {
			return {
				matchedBy: "signature",
				id: String(hit.id ?? "unknown"),
				phase: typeof hit.phase === "string" && hit.phase !== "" ? hit.phase : phase,
				rootCause: String(hit.rootCause ?? "签名命中（签名函数未给 rootCause）"),
				action: String(hit.action ?? "按签名表处置"),
				degraded
			};
		}
	} else if (source.kind === "classifyLine") {
		for (const line of body.split(/\r?\n/)) {
			if (line.trim() === "") continue;
			let hit = null;
			try {
				hit = source.fn(line);
			} catch {
				hit = null;
			}
			if (hit !== null && typeof hit === "object") {
				return {
					matchedBy: "signature",
					id: String(hit.id ?? "unknown"),
					phase: typeof hit.phase === "string" && hit.phase !== "" ? hit.phase : phase,
					rootCause: String(hit.rootCause ?? "签名命中（签名表未给 rootCause）"),
					action: String(hit.action ?? "按签名表处置"),
					degraded
				};
			}
		}
	}
	const fallback = fallbackClassify(phase, body);
	return { matchedBy: "fallback", id: null, ...fallback, degraded };
}

/** 环境不可用（无 dsh/pnpm、无网络）——这类结果只 warn，绝不拒绝安装。 */
export function looksUnavailable(text, { spawnError = null } = {}) {
	if (typeof spawnError === "string" && spawnError !== "") return true;
	const body = String(text ?? "");
	return /ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|getaddrinfo|network/i.test(body);
}

/** 尝试加载项目里 A3 的崩溃签名表（模块不存在/导出不认识 → 降级并标注）。 */
async function loadCrashSignatures() {
	try {
		const mod = await import("./crash-signatures.mjs");
		const usable = mod !== null && typeof mod === "object"
			&& (Array.isArray(mod.CRASH_SIGNATURES) || typeof mod.classifyLine === "function" || typeof mod.classify === "function");
		if (usable) return { sigs: mod, degraded: false, source: "lib/crash-signatures.mjs" };
		return { sigs: null, degraded: true, source: "missing", reason: "lib/crash-signatures.mjs 存在但没有可识别的导出" };
	} catch (error) {
		const code = error !== null && typeof error === "object" && typeof error.code === "string" ? error.code : messageOf(error);
		return { sigs: null, degraded: true, source: "missing", reason: `lib/crash-signatures.mjs 不可用（${code}）` };
	}
}

// ---------------------------------------------------------------- 双实例检测

function readPackageVersion(fsx, dir) {
	try {
		const text = fsx.readFileSync(join(dir, "package.json"), "utf8");
		const manifest = JSON.parse(String(text).replace(/^\uFEFF/, ""));
		return manifest !== null && typeof manifest === "object" && typeof manifest.version === "string" ? manifest.version : null;
	} catch {
		return null;
	}
}

function realpathOf(fsx, path) {
	try {
		return fsx.realpathSync(path);
	} catch {
		return path;
	}
}

/**
 * 模块双实例检测（`link:` / `file:` 依赖最容易踩）：插件自己的 `node_modules` 里若带一份
 * `@deepseek-ai/{cordis,schemastery,cosmokit}` 副本，宿主与插件各持一份核心包 → **Symbol 身份错位**
 * （典型症状 `Cannot read properties of undefined (reading 'prepare')`）。
 *
 * 语义：默认 `warn`（配置层修复建议）；`escalate:"fail"` 只在 probe 开启且 boot smoke 失败时由调用方使用。
 * **不自动删副本**：那是用户/包作者的事。
 *
 * @param {{profileDir: string, packageName: string, fsx?: object, corePackages?: string[],
 *   hostRealpath?: string|null, hostRoot?: string|null, escalate?: "warn"|"fail"}} input
 * @returns {{verdict: "pass"|"warn"|"fail", packages: string[], copies: object[], duplicates: object[],
 *   hostRealpath: string|null, hostRealpaths: object, profileDir: string|null, packageName: string, reason: string}}
 */
export function detectDuplicateCore(input = {}) {
	const fsx = normalizeFsx(input.fsx);
	const packageName = typeof input.packageName === "string" ? input.packageName.trim() : "";
	const profileDir = typeof input.profileDir === "string" && input.profileDir.trim() !== "" ? resolve(input.profileDir.trim()) : null;
	const packages = Array.isArray(input.corePackages) && input.corePackages.length > 0
		? input.corePackages.map((item) => String(item)).filter((item) => item !== "")
		: [...CORE_PACKAGES];
	const hostRealpaths = {};
	const copies = [];
	const empty = { verdict: "pass", packages, copies, duplicates: [], hostRealpaths, hostRealpath: null, profileDir, packageName, reason: "缺少 profileDir 或 packageName，未做双实例检测" };
	if (profileDir === null || packageName === "") return empty;

	for (const core of packages) {
		const hostCandidates = [];
		if (typeof input.hostRoot === "string" && input.hostRoot.trim() !== "") hostCandidates.push(join(resolve(input.hostRoot.trim()), "node_modules", core));
		hostCandidates.push(join(profileDir, "node_modules", core));
		let host = typeof input.hostRealpath === "string" && input.hostRealpath.trim() !== "" ? resolve(input.hostRealpath.trim()) : null;
		if (host === null) {
			for (const candidate of hostCandidates) {
				try {
					if (fsx.existsSync(candidate) === true) {
						host = realpathOf(fsx, candidate);
						break;
					}
				} catch {
					/* 换下一个候选 */
				}
			}
		}
		hostRealpaths[core] = host;

		const pluginDir = join(profileDir, "node_modules", packageName, "node_modules", core);
		let exists = false;
		try {
			exists = fsx.existsSync(pluginDir) === true;
		} catch {
			exists = false;
		}
		if (!exists) continue;
		copies.push({
			package: core,
			path: pluginDir,
			realpath: realpathOf(fsx, pluginDir),
			version: readPackageVersion(fsx, pluginDir)
		});
	}

	const duplicates = copies.filter((copy) => {
		const host = hostRealpaths[copy.package] ?? null;
		// 宿主侧解析不到 → 保守按副本处理（插件自带核心包就是风险来源）
		return host === null || normalizePath(copy.realpath).toLowerCase() !== normalizePath(host).toLowerCase();
	});
	const verdict = duplicates.length === 0 ? "pass" : input.escalate === "fail" ? "fail" : "warn";
	const reason = duplicates.length === 0
		? copies.length === 0
			? "插件 node_modules 里没有核心包副本"
			: "副本 realpath 与宿主侧一致（同一份文件），不构成双实例"
		: `检出 ${duplicates.length} 个核心包副本（${duplicates.map((copy) => copy.package).join("、")}）：双实例可能让 Symbol 身份错位；建议让包作者改 peerDependencies 由宿主任一提供，本工具不自动删`;
	return {
		verdict,
		packages,
		copies,
		duplicates,
		hostRealpaths,
		hostRealpath: duplicates.length > 0 ? hostRealpaths[duplicates[0].package] ?? null : null,
		profileDir,
		packageName,
		reason
	};
}

// ---------------------------------------------------------------- 证据落盘

/**
 * 写 probe 证据（原子写：tmp + rename）。失败返回中文 message，不抛。
 * @param {object} evidence evidence-v1 对象
 * @param {{dir?: string, fsx?: object, fileName?: string}} [options]
 * @returns {{ok: boolean, file: string|null, message?: string}}
 */
export function writeProbeEvidence(evidence, { dir = null, fsx = null, fileName = null } = {}) {
	const fs = normalizeFsx(fsx);
	const target = resolve(typeof dir === "string" && dir.trim() !== "" ? dir.trim() : join(tmpdir(), "dsh-drydock-probe-evidence"));
	const name = typeof fileName === "string" && fileName.trim() !== "" ? fileName.trim() : probeEvidenceFileName(evidence?.plugin);
	const file = join(target, name);
	const tmp = `${file}.tmp-${process.pid}`;
	try {
		const text = `${JSON.stringify(evidence, null, 2)}\n`;
		fs.mkdirSync(target, { recursive: true });
		fs.writeFileSync(tmp, text, "utf8");
		fs.renameSync(tmp, file);
		return { ok: true, file };
	} catch (error) {
		try {
			fs.rmSync(tmp, { force: true });
		} catch {
			/* 清理失败不影响主结论 */
		}
		return { ok: false, file: null, message: `probe 证据落盘失败：${basename(file)}（${messageOf(error)}）` };
	}
}

// ---------------------------------------------------------------- 主流程：probeSpec

function normalizeCheck(item) {
	if (item === null || typeof item !== "object") return null;
	const id = typeof item.id === "string" ? item.id.trim() : "";
	const detail = typeof item.detail === "string" ? item.detail.trim() : "";
	if (id === "" || detail === "") return null;
	const check = { id, ok: item.ok === true, detail };
	if (item.skipped === true) check.skipped = true;
	return check;
}

function normalizeEvidenceHost(raw) {
	const host = raw !== null && typeof raw === "object" ? raw : {};
	const form = typeof host.form === "string" && HOST_FORMS.includes(host.form) ? host.form : "unknown";
	const version = typeof host.version === "string" && host.version !== "" ? host.version : null;
	const kernel = typeof host.kernel === "string" && host.kernel !== "" ? host.kernel : version;
	const shell = typeof host.shell === "string" && host.shell !== "" ? host.shell : null;
	return { form, version, kernel, shell };
}

function normalizeTool(raw) {
	if (raw !== null && typeof raw === "object" && typeof raw.name === "string" && raw.name !== "") {
		return { name: raw.name, version: typeof raw.version === "string" && raw.version !== "" ? raw.version : "unknown" };
	}
	return readToolInfo();
}

/**
 * 跑一次隔离试跑（L2 probe）。**不抛异常**：任何结果都收敛为对象。
 *
 * @param {{
 *   spec: string, kind?: string, installTarget?: string,
 *   plugin?: {name: string, version: string}, name?: string, version?: string,
 *   tarballSha512?: string|null, host?: object, tool?: object,
 *   timeoutMs?: number, dshCmd?: string, dshBin?: string, baseHome?: string, port?: number|null,
 *   keepLogs?: boolean, keep?: boolean, extraChecks?: object[], sigs?: unknown,
 *   hostRealpath?: string|null, hostRoot?: string|null, cwd?: string, deps?: object
 * }} options
 * @returns {Promise<{ok: boolean, code: string, verdict: "pass"|"warn"|"fail", phase: string,
 *   steps: object[], evidence: object|null, classification: object|null, duplicates: object|null,
 *   cleanup: object, logPath: string|null, logRelative: string|null, logTail: string,
 *   reason: string|null, spec: string, kind: string, profile: string, port: number|null,
 *   timeoutMs: number, ms: number}>}
 */
export async function probeSpec(options = {}) {
	const deps = normalizeDeps(options.deps);
	const clock = deps.clock;
	const startedAt = clock();
	const timeoutMs = positiveInt(options.timeoutMs, DEFAULT_PROBE_TIMEOUT_MS);
	const baseHome = resolve(typeof options.baseHome === "string" && options.baseHome.trim() !== "" ? options.baseHome.trim() : DEFAULT_BASE_HOME);
	const spec = typeof options.spec === "string" && options.spec.trim() !== "" ? options.spec.trim() : "unknown";
	const kind = typeof options.kind === "string" && options.kind !== "" ? options.kind : "local";
	const installTarget = typeof options.installTarget === "string" && options.installTarget.trim() !== "" ? options.installTarget.trim() : spec;
	const profile = PROBE_PROFILE_NAME;
	const keep = options.keep === true;
	const keepLogs = options.keepLogs !== false;
	const portOption = normalizePortOption(options.port);
	const plugin = {
		name: sanitizeSegment(typeof options.plugin?.name === "string" && options.plugin.name.trim() !== "" ? options.plugin.name.trim() : typeof options.name === "string" && options.name.trim() !== "" ? options.name.trim() : "unknown"),
		version: sanitizeSegment(typeof options.plugin?.version === "string" && options.plugin.version.trim() !== "" ? options.plugin.version.trim() : typeof options.version === "string" && options.version.trim() !== "" ? options.version.trim() : "unknown")
	};
	const host = normalizeEvidenceHost(options.host);
	const tool = normalizeTool(options.tool);
	const extraChecks = Array.isArray(options.extraChecks) ? options.extraChecks.map(normalizeCheck).filter((item) => item !== null).slice(0, 90) : [];
	const tarballSha512 = typeof options.tarballSha512 === "string" && /^[a-f0-9]{128}$/.test(options.tarballSha512) ? options.tarballSha512 : null;
	const cwd = typeof options.cwd === "string" && options.cwd.trim() !== "" ? options.cwd.trim() : process.cwd();
	const dshCmd = typeof options.dshCmd === "string" && options.dshCmd.trim() !== "" ? options.dshCmd.trim() : "dsh";
	const explicitBin = typeof options.dshBin === "string" && options.dshBin.trim() !== "" ? resolve(options.dshBin.trim()) : null;
	const detectedBin = explicitBin === null ? resolveDshBinary() : null;
	const dshBin = explicitBin ?? detectedBin?.path ?? null;
	const command = dshBin !== null ? process.execPath : dshCmd;
	const wrap = (args) => (dshBin !== null ? [dshBin, ...args] : args);
	/** 找不到 bin.js 时，Windows 上让 shell 去解析 `dsh.cmd`（否则 spawn ENOENT → 误判「不可用」）。 */
	const shell = dshBin === null && process.platform === "win32";

	const stamp = new Date(clock()).toISOString().replace(/[:.]/g, "-");
	const probeHome = join(baseHome, "probe", `${stamp}-${process.pid}`);
	const logsDir = join(probeHome, "logs");
	const logFile = join(logsDir, `probe-${stamp}-${process.pid}.log`);

	const result = {
		ok: false,
		code: PROBE_CODES.unavailable,
		verdict: "warn",
		phase: "prepare",
		steps: [],
		evidence: null,
		classification: null,
		duplicates: null,
		cleanup: { ok: true, homeRemoved: false, portReleased: false, kept: keep, logKept: false, leftovers: [], detail: null },
		logPath: null,
		logRelative: null,
		logTail: "",
		reason: null,
		spec,
		kind,
		profile,
		port: null,
		timeoutMs,
		ms: 0
	};

	let port = null;
	let release = null;
	let homeCreated = false;
	let installCheck = null;
	let bootCheck = null;
	let decided = false;
	let sigsInfo = null;

	const record = (phase, ok, mark, detail) => {
		result.steps.push({ phase, ok, ms: Math.max(0, Math.round(clock() - mark)), detail: String(detail ?? "") });
	};
	const remaining = () => startedAt + timeoutMs - clock();
	const done = (code, verdict, phase, reason) => {
		result.code = code;
		result.verdict = verdict;
		result.phase = phase;
		result.reason = reason === undefined ? result.reason : reason;
	};
	const textOf = (captured) => {
		if (captured === null || typeof captured !== "object") return "";
		return `${captured.output ?? ""}\n${captured.stdout ?? ""}\n${captured.stderr ?? ""}`;
	};
	const clsLabel = (cls) => {
		if (cls === null || typeof cls !== "object") return "未归类";
		const where = cls.matchedBy === "signature" ? `签名 ${String(cls.id)}` : "通用归类";
		const degraded = cls.degraded === true ? "；签名表不可用，已降级" : "";
		return `${where}（phase=${cls.phase}${degraded}）`;
	};

	// ── 准备：守卫 + 隔离目录 + 端口（这里失败一律 probe-unavailable，只 warn）──
	const prepare = async () => {
		const mark = clock();
		const realHome = realDshHome();
		if (samePath(baseHome, realHome) || insidePath(baseHome, realHome)) {
			done(PROBE_CODES.unavailable, "warn", "prepare", `baseHome 不能是/位于用户真实 ~/.dsh（${basename(realHome)}）：拒绝在正式环境上试跑`);
			record("prepare", false, mark, result.reason);
			return false;
		}
		const fsRoot = normalizePath(resolve(baseHome, "/"));
		if (normalizePath(baseHome).toLowerCase() === fsRoot.toLowerCase()) {
			done(PROBE_CODES.unavailable, "warn", "prepare", "baseHome 不能是文件系统根目录：拒绝清理整盘");
			record("prepare", false, mark, result.reason);
			return false;
		}
		if (!insidePath(probeHome, join(baseHome, "probe"))) {
			done(PROBE_CODES.unavailable, "warn", "prepare", "隔离目录不在 baseHome/probe 下：拒绝继续（防误删）");
			record("prepare", false, mark, result.reason);
			return false;
		}
		if (installTarget === "") {
			done(PROBE_CODES.unavailable, "warn", "prepare", "没有可安装目标（installTarget 为空）");
			record("prepare", false, mark, result.reason);
			return false;
		}
		try {
			deps.fsx.mkdirSync(logsDir, { recursive: true });
			homeCreated = true;
		} catch (error) {
			done(PROBE_CODES.unavailable, "warn", "prepare", `无法创建隔离目录（${messageOf(error)}）`);
			record("prepare", false, mark, result.reason);
			return false;
		}
		if (portOption !== null) {
			if (!Number.isInteger(portOption) || portOption < 1 || portOption > 65535) {
				done(PROBE_CODES.unavailable, "warn", "prepare", `端口非法：${String(portOption)}（允许 1..65535）`);
				record("prepare", false, mark, result.reason);
				return false;
			}
			if (RESERVED_PORTS.includes(portOption)) {
				done(PROBE_CODES.unavailable, "warn", "prepare", `端口 ${portOption} 在禁用列表（${RESERVED_PORTS.join("/")}）内：那是用户正式环境/既有隔离引擎`);
				record("prepare", false, mark, result.reason);
				return false;
			}
			port = portOption;
		} else {
			let allocated;
			try {
				allocated = await deps.allocatePort();
			} catch (error) {
				allocated = { port: null, error: messageOf(error) };
			}
			if (typeof allocated === "number") {
				port = allocated;
			} else if (allocated !== null && typeof allocated === "object") {
				port = allocated.port;
				release = typeof allocated.release === "function" ? allocated.release : null;
			}
			if (!Number.isInteger(port) || port < 1 || port > 65535) {
				done(PROBE_CODES.unavailable, "warn", "prepare", `无法取得空闲端口（${String(allocated?.error ?? "bind 0 失败")}）`);
				record("prepare", false, mark, result.reason);
				return false;
			}
			if (RESERVED_PORTS.includes(port)) {
				done(PROBE_CODES.unavailable, "warn", "prepare", `bind 0 落到禁用端口 ${port}：拒绝`);
				record("prepare", false, mark, result.reason);
				return false;
			}
		}
		result.port = port;
		record("prepare", true, mark, `隔离 profile ${profile}、端口 ${port}（baseHome 已就绪；临时目录收尾删除）`);
		return true;
	};

	// ── 安装：建 web 模板 profile + pnpm 装目标包（隔离 pnpm store）──
	const runStep = async (label, args) => {
		const budget = Math.max(1000, Math.min(remaining(), 300000));
		const env = { ...process.env, DSH_HOME: probeHome, DSH_ENGINE_PORT: String(port ?? "") };
		let captured;
		try {
			captured = await deps.run(command, wrap(args), { env, cwd, timeoutMs: budget, logFile, label, shell });
		} catch (error) {
			captured = { ok: false, spawnError: messageOf(error), timedOut: false };
		}
		return captured;
	};

	const finishInstallFailure = (captured, phase) => {
		const text = textOf(captured);
		if (truthyOk(captured) !== true && looksUnavailable(text, { spawnError: captured?.spawnError ?? null })) {
			done(PROBE_CODES.unavailable, "warn", phase, `环境不可用（无 dsh/pnpm 或网络不可达），未执行完隔离试跑：${safeProbeText(text || captured?.spawnError || "未知原因")}`);
			return;
		}
		const cls = classifyProbeFailure({ phase, text, sigs: sigsInfo?.sigs ?? null, degraded: sigsInfo?.degraded === true });
		result.classification = cls;
		done(PROBE_CODES.failed, "fail", phase, `安装失败（阶段 ${phase}；归类：${clsLabel(cls)}；根因：${cls.rootCause}；处置：${cls.action}）`);
		installCheck = normalizeCheck({
			id: PROBE_CHECK_IDS.install,
			ok: false,
			detail: `安装失败（阶段 ${phase}；归类：${clsLabel(cls)}；根因：${cls.rootCause}；处置：${cls.action}）${outputSnippet(text) === "" ? "" : `。输出摘要：${outputSnippet(text)}`}`
		});
	};

	const install = async () => {
		const mark = clock();
		const init = await runStep("init-profile", ["--profile", profile, "--from-default-profile", "web", "--dump-config"]);
		if (truthyOk(init) !== true) {
			finishInstallFailure(init, "install");
			record("install", false, mark, result.reason);
			return false;
		}
		const add = await runStep("add-package", [
			"plugin",
			"--profile",
			profile,
			"add",
			installTarget,
			`--config.store-dir=${join(probeHome, "pnpm-store")}`,
			"--config.minimumReleaseAge=0"
		]);
		if (truthyOk(add) !== true) {
			if (add?.timedOut === true) {
				done(PROBE_CODES.timeout, "warn", "install", `安装步骤超过预算（${Math.round(timeoutMs / 1000)}s），未测完不等于坏包：按 warn 处理`);
				record("install", false, mark, result.reason);
				return false;
			}
			finishInstallFailure(add, "install");
			record("install", false, mark, result.reason);
			return false;
		}
		const ms = Math.max(0, Math.round(clock() - mark));
		let duplicateSuffix = "";
		if (deps.detectDuplicates) {
			try {
				const duplicates = detectDuplicateCore({
					profileDir: join(probeHome, "profiles", profile),
					packageName: plugin.name,
					fsx: deps.fsx,
					hostRealpath: typeof options.hostRealpath === "string" ? options.hostRealpath : null,
					hostRoot: typeof options.hostRoot === "string" ? options.hostRoot : null
				});
				result.duplicates = duplicates;
				if (duplicates.duplicates.length > 0) {
					const labels = duplicates.duplicates.map((copy) => `${copy.package}@${copy.version ?? "?"}`).join("、");
					duplicateSuffix = `；另检出核心包副本（warn：双实例可能让 Symbol 身份错位，本工具不自动删）：${labels}`;
				}
			} catch {
				/* 双实例检测是附加信息，失败不影响试跑结论 */
			}
		}
		installCheck = normalizeCheck({
			id: PROBE_CHECK_IDS.install,
			ok: true,
			detail: `已装入 ${spec}（隔离 profile ${profile}，用时 ${ms}ms；临时目录与端口在收尾阶段清理）${duplicateSuffix}`
		});
		record("install", true, mark, installCheck.detail);
		return true;
	};

	// ── 启动冒烟：拉起 → 就绪 → 停止 ──
	const boot = async () => {
		const mark = clock();
		const budget = Math.max(1000, remaining());
		const env = { ...process.env, DSH_HOME: probeHome, DSH_ENGINE_PORT: String(port) };
		const engineArgs = ["--profile", profile, "--port", String(port), "--no-open"];
		let captured;
		try {
			captured = await deps.boot({
				command,
				commandArgs: wrap(engineArgs),
				env,
				cwd,
				port,
				timeoutMs: budget,
				logFile,
				shell,
				dshHome: probeHome
			});
		} catch (error) {
			captured = { ok: false, spawnError: messageOf(error), timedOut: false, stopped: false };
		}
		if (captured?.timedOut === true) {
			done(PROBE_CODES.timeout, "warn", "boot", `引擎启动冒烟超过预算（${Math.round(timeoutMs / 1000)}s），未测完不等于坏包：按 warn 处理`);
			record("boot", false, mark, result.reason);
			return false;
		}
		if (truthyOk(captured) !== true) {
			const text = textOf(captured);
			if (looksUnavailable(text, { spawnError: captured?.spawnError ?? null })) {
				done(PROBE_CODES.unavailable, "warn", "boot", `环境不可用，无法拉起探针引擎：${safeProbeText(text || captured?.spawnError || "未知原因")}`);
				record("boot", false, mark, result.reason);
				return false;
			}
			const cls = classifyProbeFailure({ phase: "boot", text, sigs: sigsInfo?.sigs ?? null, degraded: sigsInfo?.degraded === true });
			result.classification = cls;
			done(PROBE_CODES.failed, "fail", "boot", `启动冒烟失败（阶段 boot；归类：${clsLabel(cls)}；根因：${cls.rootCause}；处置：${cls.action}）`);
			bootCheck = normalizeCheck({ id: PROBE_CHECK_IDS.boot, ok: false, detail: `引擎未能就绪：${cls.rootCause}；处置：${cls.action}（归类 ${clsLabel(cls)}）` });
			record("boot", false, mark, result.reason);
			return false;
		}
		const ms = Math.max(0, Math.round(clock() - mark));
		const status = captured.status ?? null;
		const stopped = captured.stopped !== false;
		bootCheck = normalizeCheck({
			id: PROBE_CHECK_IDS.boot,
			ok: true,
			detail: `引擎已拉起并就绪（端口 ${port}${status === null ? "" : `，HTTP ${status}`}，用时 ${ms}ms）${stopped ? "；已停止引擎" : "；引擎停止未确认（收尾已尝试释放端口）"}`
		});
		record("boot", true, mark, bootCheck.detail);
		record("stop", stopped, clock(), stopped ? "端口已释放（引擎已停止）" : "端口释放未确认：收尾阶段会再尝试释放");
		return true;
	};

	// ── 收尾：停引擎（boot 内已做）/ 释放端口 / 保留失败日志 / 删临时 home / 组证据 ──
	const finalize = async () => {
		// 1) 端口释放（绑定方自己关；引擎停止由 boot 负责）
		let portReleased = false;
		try {
			if (release !== null) {
				await release();
				portReleased = true;
			} else {
				portReleased = (await deps.isPortFree(port)) === true;
			}
		} catch {
			portReleased = false;
		}
		// 2) 失败/超时保留日志（成功不保留，避免堆垃圾）；相对路径只写进失败证据 detail（不落绝对路径）
		let keptLog = null;
		const keepThisLog = keepLogs && (result.code === PROBE_CODES.failed || result.code === PROBE_CODES.timeout);
		if (keepThisLog && homeCreated) {
			try {
				const text = readTail(logFile, 200000);
				if (text !== "") {
					const keepDir = join(baseHome, "logs");
					deps.fsx.mkdirSync(keepDir, { recursive: true });
					keptLog = join(keepDir, basename(logFile));
					deps.fsx.writeFileSync(keptLog, text, "utf8");
				}
			} catch {
				keptLog = null;
			}
		}
		const logHint = keptLog === null ? null : `logs/${basename(keptLog)}`;
		// 3) 判定已得出 → 组证据（超时/不可用不算结论，不产证据）
		if (decided) {
			if (logHint !== null) {
				for (const check of [installCheck, bootCheck]) {
					if (check === null || check.ok === true) continue;
					check.detail = `${check.detail}；失败日志：${logHint}（相对隔离工作目录；证据不落绝对路径）`;
				}
			}
			const checks = [];
			if (installCheck !== null) checks.push(installCheck);
			if (bootCheck !== null) checks.push(bootCheck);
			const allChecks = [...extraChecks, ...checks];
			const hasFail = allChecks.some((check) => check.ok === false && check.skipped !== true);
			const hasSkip = allChecks.some((check) => check.skipped === true);
			let verdict = hasFail ? "fail" : hasSkip ? "warn" : "pass";
			if (verdict === "pass" && result.duplicates !== null && Array.isArray(result.duplicates.duplicates) && result.duplicates.duplicates.length > 0) verdict = "warn";
			let evidence = null;
			try {
				evidence = composeEvidence({
					tool,
					host,
					profile: { name: profile },
					plugin: { name: plugin.name, version: plugin.version, spec, tarballSha512 },
					checks: allChecks.length > 0 ? allChecks : [{ id: PROBE_CHECK_IDS.install, ok: false, detail: "隔离试跑未产出检查项（不应发生）", skipped: true }],
					verdict,
					now: new Date(clock()),
					ttlDays: DEFAULT_TTL_DAYS
				});
				const selfCheck = validateEvidence(evidence);
				if (selfCheck.ok !== true) throw new Error(selfCheck.issues.map((issue) => issue.message).join("；"));
			} catch (error) {
				evidence = null;
				result.verdict = "warn";
				result.reason = `${result.reason ?? "隔离试跑已判定"}；证据组装失败：${messageOf(error)}`;
			}
			if (evidence !== null) {
				result.evidence = evidence;
				result.verdict = verdict;
			}
		}
		// 4) 删临时 home（成功/失败/超时都删；keep=true 才保留现场）
		let homeRemoved = false;
		const leftovers = [];
		if (homeCreated && keep !== true) {
			try {
				deps.fsx.rmSync(probeHome, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
				homeRemoved = deps.fsx.existsSync(probeHome) !== true;
				if (!homeRemoved) leftovers.push(probeHome);
			} catch {
				homeRemoved = false;
				leftovers.push(probeHome);
			}
		}
		result.logPath = keptLog ?? (homeCreated && keep ? logFile : null);
		result.logRelative = keptLog === null ? null : `logs/${basename(keptLog)}`;
		result.logTail = safeProbeText(readTail(keptLog ?? (keep ? logFile : ""), 600), 600);
		result.cleanup = {
			ok: (keep === true || (homeCreated ? homeRemoved : true)) && leftovers.length === 0 && (portReleased || port === null),
			homeRemoved,
			portReleased,
			kept: keep === true,
			logKept: keptLog !== null,
			leftovers,
			detail: `${keep === true ? "已保留隔离目录（keep=true）" : homeRemoved ? "临时 home 已删除" : "临时 home 未删除（见 leftovers）"}；端口 ${port ?? "无"}${portReleased ? " 已释放" : " 释放未确认"}${keptLog === null ? "" : `；失败日志保留在 logs/${basename(keptLog)}`}`
		};
		record("cleanup", result.cleanup.ok, clock(), result.cleanup.detail);
	};

	// 签名表：显式注入优先；显式 null = 强制「签名表不可用」（测试用）；未注入才尝试加载 A3 的签名表
	const injectedSigsProvided = Object.hasOwn(options, "sigs") || (options.deps !== null && typeof options.deps === "object" && Object.hasOwn(options.deps, "sigs"));
	const injectedSigs = Object.hasOwn(options, "sigs") ? options.sigs : deps.sigs;
	if (injectedSigsProvided) {
		sigsInfo = injectedSigs === null
			? { sigs: null, degraded: true, source: "missing", reason: "调用方显式关闭签名表" }
			: { sigs: injectedSigs, degraded: false, source: "injected" };
	} else {
		sigsInfo = await loadCrashSignatures();
	}

	try {
		const prepared = await prepare();
		if (prepared) {
			const installed = await install();
			if (installed) {
				const booted = await boot();
				if (booted) {
					decided = true;
					done(PROBE_CODES.ok, "pass", "done", null);
				} else if (result.code === PROBE_CODES.failed) {
					decided = true;
					if (bootCheck === null) bootCheck = normalizeCheck({ id: PROBE_CHECK_IDS.boot, ok: false, detail: "引擎未能就绪（原因见 install/boot 检查项）" });
				}
			} else if (result.code === PROBE_CODES.failed) {
				decided = true;
				bootCheck = normalizeCheck({ id: PROBE_CHECK_IDS.boot, ok: false, skipped: true, detail: "安装未通过，未执行启动冒烟（skipped）" });
			}
		}
	} catch (error) {
		decided = false;
		done(PROBE_CODES.failed, "fail", result.phase, `隔离试跑遇到未预期错误：${safeProbeText(messageOf(error))}`);
		result.classification = { matchedBy: "fallback", id: null, ...fallbackClassify(result.phase, messageOf(error)), degraded: true };
	}

	await finalize();
	result.ok = result.code === PROBE_CODES.ok;
	result.ms = Math.max(0, Math.round(clock() - startedAt));
	if (result.reason === null && result.ok !== true) result.reason = `隔离试跑未通过（code=${result.code}）`;
	return result;
}

// ---------------------------------------------------------------- 安装门禁层：probeRefusals

function defaultProbeEvidenceDir(env) {
	const home = typeof env?.DSH_HOME === "string" && env.DSH_HOME.trim() !== "" ? env.DSH_HOME.trim() : join(homedir(), ".dsh");
	return join(home, ".drydock", "probe-evidence");
}

/** target → spec：优先 target.spec（本地 tgz 等），否则 `name@version` / `name`。 */
function specOfTarget(target) {
	if (target === null || typeof target !== "object") return null;
	if (typeof target.spec === "string" && target.spec.trim() !== "") return target.spec.trim();
	const name = typeof target.name === "string" && target.name.trim() !== "" ? target.name.trim() : null;
	if (name === null) return null;
	const version = typeof target.version === "string" && target.version.trim() !== "" ? target.version.trim() : null;
	return version === null ? name : `${name}@${version}`;
}

/**
 * 安装门禁的 probe 层（纯函数式编排：解析器/探针/落盘全部可注入，不读全局状态）。
 *
 * 语义（方案 §3.6.4）：
 *   · 默认关：只有 `DSH_DRYDOCK_PROBE=1` 或 `options.probe/enabled === true` 才启用；
 *   · probe 失败 → 拒绝（`install-probe-failed`，message 带证据路径）；
 *   · probe 超时 → **放行 + warn**（`probe-timeout`，绝不把"没测完"当"坏"）；
 *   · probe 不可用（无 pnpm / 无网络 / 解析不到）→ 放行 + warn（`probe-unavailable`）；
 *   · 双实例副本 → 放行 + warn（`duplicate-core`；只在 probe 失败时才升级为拒绝语义）。
 *
 * @param {string} mode "install" | "update"（仅用于文案；本层不区分）
 * @param {Array<{name?: string, version?: string|null, spec?: string}>} targets
 * @param {{env?: object, probe?: boolean, enabled?: boolean, probeFn?: Function, resolveFn?: Function,
 *   writeEvidence?: Function|false, evidenceDir?: string, timeoutMs?: number, baseHome?: string,
 *   host?: object, tool?: object, deps?: object, sigs?: unknown, getJson?: Function, download?: Function,
 *   cacheDir?: string, fsx?: object, log?: Function}} [options]
 * @returns {Promise<{enabled: boolean, refused: Array<{name: string|null, code: string, message: string, evidencePath: string|null}>,
 *   warnings: Array<{name: string|null, code: string, message: string}>, results: object[]}>}
 */
export async function probeRefusals(mode, targets, options = {}) {
	const env = options.env !== null && typeof options.env === "object" ? options.env : process.env;
	const enabled = options.probe === true || options.enabled === true || String(env?.[PROBE_ENV_NAME] ?? "").trim() === "1";
	const refused = [];
	const warnings = [];
	const results = [];
	if (!enabled) return { enabled: false, refused, warnings, results };
	const log = typeof options.log === "function" ? options.log : () => {};
	const probeFn = typeof options.probeFn === "function" ? options.probeFn : probeSpec;
	const resolveFn = typeof options.resolveFn === "function" ? options.resolveFn : resolveSpecSource;
	const writeFn = options.writeEvidence === false ? null : typeof options.writeEvidence === "function" ? options.writeEvidence : writeProbeEvidence;
	const evidenceDir = typeof options.evidenceDir === "string" && options.evidenceDir !== "" ? options.evidenceDir : defaultProbeEvidenceDir(env);
	const list = Array.isArray(targets) ? targets : [];
	for (const target of list) {
		const name = target !== null && typeof target === "object" && typeof target.name === "string" ? target.name : null;
		const requestedSpec = specOfTarget(target);
		if (requestedSpec === null) {
			warnings.push({ name, code: "probe-skipped", message: "目标没有可解析的 spec，跳过隔离试跑（不阻断安装）。" });
			continue;
		}
		let source;
		try {
			source = await resolveFn({
				spec: requestedSpec,
				getJson: options.getJson,
				download: options.download,
				cacheDir: options.cacheDir,
				previousCommit: typeof options.previousCommit === "string" ? options.previousCommit : null,
				log
			});
		} catch (error) {
			source = { ok: false, code: "spec-unavailable", message: messageOf(error) };
		}
		if (source === null || typeof source !== "object" || source.ok !== true) {
			warnings.push({
				name,
				code: "probe-unavailable",
				message: `${mode} ${requestedSpec}：隔离试跑未执行（code=probe-unavailable）——无法解析/下载（${source?.message ?? "原因未知"}）。未测完不等于坏包，按放行处理。`
			});
			continue;
		}
		let probeResult;
		try {
			probeResult = await probeFn({
				spec: source.spec ?? requestedSpec,
				kind: source.kind,
				installTarget: source.installTarget,
				plugin: { name: source.name ?? name ?? "unknown", version: source.version ?? target?.version ?? "unknown" },
				tarballSha512: source.tarballSha512 ?? null,
				timeoutMs: options.timeoutMs,
				baseHome: options.baseHome,
				port: options.port,
				host: options.host,
				tool: options.tool,
				deps: options.deps,
				sigs: options.sigs,
				extraChecks: options.extraChecks,
				keepLogs: options.keepLogs
			});
		} catch (error) {
			probeResult = { ok: false, code: PROBE_CODES.unavailable, verdict: "warn", reason: `隔离试跑不可用：${messageOf(error)}`, evidence: null };
		}
		results.push(probeResult);
		cleanupSpecSource(source, { fsx: options.fsx });
		let evidencePath = null;
		if (probeResult.evidence !== null && probeResult.evidence !== undefined && writeFn !== null) {
			let written;
			try {
				written = await writeFn(probeResult.evidence, { dir: evidenceDir, fsx: options.fsx });
			} catch (error) {
				written = { ok: false, message: messageOf(error) };
			}
			if (written !== null && typeof written === "object" && written.ok === true) evidencePath = written.file;
			else warnings.push({ name, code: "probe-evidence-unwritten", message: `隔离试跑证据落盘失败（${written?.message ?? "未知原因"}），结论仍按 probe 结果处理。` });
		}
		const code = String(probeResult.code ?? "");
		if (code === PROBE_CODES.ok) {
			const duplicates = probeResult.duplicates;
			if (duplicates !== null && typeof duplicates === "object" && Array.isArray(duplicates.duplicates) && duplicates.duplicates.length > 0) {
				warnings.push({ name, code: "duplicate-core", message: `${requestedSpec}：检出核心包副本（${duplicates.duplicates.map((copy) => copy.package).join("、")}），双实例可能让 Symbol 身份错位；建议让包作者改 peerDependencies 由宿主任一提供（本工具不自动删）。` });
			}
			continue;
		}
		if (code === PROBE_CODES.timeout) {
			warnings.push({
				name,
				code: "probe-timeout",
				message: `${mode} ${requestedSpec}：隔离试跑超时（code=probe-timeout，${Math.round((probeResult.timeoutMs ?? 0) / 1000)}s）——未测完不等于坏包，按放行处理。证据：${evidencePath ?? "未落盘（超时不算结论）"}。`
			});
			continue;
		}
		if (code === PROBE_CODES.unavailable) {
			warnings.push({
				name,
				code: "probe-unavailable",
				message: `${mode} ${requestedSpec}：隔离试跑不可用（code=probe-unavailable）——${probeResult.reason ?? "无 pnpm / 无网络 / 环境受限"}；未测完不等于坏包，按放行处理。`
			});
			continue;
		}
		const cls = probeResult.classification !== null && typeof probeResult.classification === "object" ? probeResult.classification : null;
		const clsText = cls === null
			? ""
			: cls.matchedBy === "signature"
				? ` / 签名 ${String(cls.id)}`
				: ` / 通用归类（phase=${String(cls.phase)}${cls.degraded === true ? "；签名表不可用" : ""}）`;
		const evidenceText = evidencePath ?? "证据未落盘（--emit json 或落盘失败）";
		refused.push({
			name,
			code: PROBE_CODES.failed,
			evidencePath,
			message: `${mode} ${requestedSpec}：隔离试跑未通过（code=${PROBE_CODES.failed}${clsText}）——${probeResult.reason ?? "插件在隔离引擎里装不上/起不来"}${cls?.action ? `；处置：${cls.action}` : ""}。证据：${evidenceText}。确定要在未通过隔离试跑的情况下继续，请设置 ${PROBE_ENV_NAME}=0 后重试。`
		});
		log(`${mode} ${requestedSpec}：隔离试跑未通过（${PROBE_CODES.failed}），已拒绝安装/更新`);
	}
	return { enabled: true, refused, warnings, results };
}
