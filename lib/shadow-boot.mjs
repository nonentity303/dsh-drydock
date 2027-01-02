/**
 * shadow-boot.mjs — 自更新预演（shadow boot）：在**隔离 DSH_HOME + 临时端口**里把「目标版本」
 * 完整装一次、起一次、验一次，跑完立刻清掉；全程不碰用户正在运行的引擎（3080/3081），
 * 也不写用户真实 `~/.dsh`。
 *
 * 为什么需要它（1.1.5「自更新栏 → 测试按钮」）：
 *   现状 `bin/drydock-update.mjs` 是「停引擎 → 装 → 健康检查 → 重启 → 失败回滚」——
 *   真刀真枪在**正式 profile** 上动手。一个坏包可能让引擎起不来（回滚能救，但用户已经中断）。
 *   预演把同一套「装 + 起 + 就绪」判据搬到一次性沙盒，先证明「这个版本装得上、起得来」。
 *
 * 命令序列与判据直接复用 `tools/dev/verify-isolated-engine.mjs` 的实测结论：
 *   ① `dsh --profile <p> --from-default-profile web --dump-config`
 *      建 web 模板 profile（base + web-app），不起引擎、不开浏览器；
 *   ② `dsh plugin --profile <p> add <spec>` 装目标包（spec 可以是 `name@version`，也可以是本地 .tgz）；
 *   ③ `dsh --profile <p> --port <port> --no-open` 起引擎，stdout 第一行形如
 *      `dsh web: http://127.0.0.1:<port>/?token=…`；
 *   ④ 带 token 访问 `/` 的实测响应是 **303 + Set-Cookie**（浏览器跟随后才是 200），
 *      因此 200 与 3xx 都算「引擎在应答」；本模块按「有应答」判就绪（细节记在 step detail 里）；
 *   ⑤ 停引擎：Windows `taskkill /PID <pid> /T /F`，其它平台 SIGTERM，然后**等端口真正释放**。
 *
 * 安全边界（本模块的硬约束）：
 *   · 禁用端口 3080/3081/33080（用户正式环境 + 既有隔离测试引擎）一律拒绝，且先探是否已被监听；
 *   · `dshHome` 归一化后等于/位于用户真实 `~/.dsh`（按 `USERPROFILE` 推导）一律拒绝；
 *   · 只用临时 profile 名（默认 `shadow-<时间戳>`），不碰既有 profile；
 *   · 所有子进程显式注入 `DSH_HOME=<隔离目录>`，不读凭据文件、不写真实 DSH_HOME。
 *
 * 1.1.7 硬约束（真机 bug 修复）：**pnpm store 必须隔离**（`<dshHome>/pnpm-store`）。
 *   只隔离 DSH_HOME 不够：pnpm 的全局 store 是内容寻址的，同一版本在两个 profile 里会**硬链接到同一个 inode**；
 *   往隔离 profile 里装同名同版本包时 pnpm 会 link/unlink 这个共享 inode，**ctime 随之改变**。
 *   DSH 客户端的 HMR 用 `mtimeMs + ctimeMs + size` 算 bundle rev（`dsh-client-modules`），ctime 一变就：
 *   发 reload 帧 → 拆掉 dsh-drydock 客户端 fiber 再重新 apply → 布局的 `retainMainPanels` 发现 `main/plugins`
 *   暂时不存在 → `activePanelId = null` → **界面莫名切回会话**（自更新「预演当前版本」实测）。
 *   用 `--config.store-dir=<隔离 store>` 后隔离 profile 的硬链接指向自己 store 里的新 inode，真实 profile 的
 *   `node_modules` 一个字节、一个 ctime 都不会动（实测：预演前后 `lib/client.js` 的 mtime/ctime/size 完全一致）。
 *   同时补 `--config.minimumReleaseAge=0`：模板 profile 的 pnpm-workspace.yaml 没有这条，而真机 profile 有；
 *   不带的话「刚发布的新版本」在预演里会被 pnpm 的 24h 最小发布年龄拦住（预演假失败）。
 *
 * 1.1.7 新增「全环境」预演：`options.fullDeps`（名字 → 版本）——把**整份 profile 的依赖集**一次装进
 * 同一个隔离 profile 再起一次（不是只装待更新的那几个）。刻意**不复制真实 profile 的 `cordis.patch.yml`**：
 * 那会把用户真实环境里的服务端口/凭据配置（如浏览器桥 9777）搬进预演引擎，和正在跑的 3080 抢端口——
 * 预演必须没有真实副作用。依赖集本身（含未更新的插件）足以暴露装包/peer/组合启动层面的冲突。
 *
 * 1.2.1 新增「宿主端口隔离」：不复制真实 patch 还不够——插件**自带的 bundle patch** 也会把监听带进来
 * （首个案例：@angelky7/dsh-browser-control 的 `cordis.patch.yml` 默认 insert `browser-bridge`
 * 且 `enabled: true / port: 9777`，与 3080 的浏览器桥冲突 → 预演引擎 `fatal load failure` exit 1，issue #21）。
 * 安装完成后 dump 一次补丁分层，找出带固定 `port` 的条目；端口已被宿主监听（或属保留端口/预演自身端口）时，
 * 给隔离 profile 追加 `- id: <id> disabled: true`：预演只验证「装得上、组合能起」，不必真的把桥/服务监听起来。
 *
 * 返回值**不抛异常**：任何失败都收敛为 `{ ok:false, phase, reason }`；失败路径同样会
 * 停进程、清目录（清理失败如实写进 `cleanup.leftovers`，但不改变 `ok`，只写进 `reason`）。
 *
 * 可注入依赖（便于单测，全部可选；默认用真实实现）：
 *   deps.spawn      子进程启动器（默认 node:child_process.spawn）
 *   deps.fsx        文件操作子集（existsSync/mkdirSync/readFileSync/writeFileSync/rmSync）
 *   deps.now        时间源（默认 Date.now）
 *   deps.isPortFree 端口空闲探测（默认 net.connect 探 127.0.0.1）
 *   deps.isPidAlive pid 存活探测（默认 process.kill(pid, 0)）
 *   deps.httpGet    HTTP 就绪探测（默认 fetch，redirect: manual）
 *   deps.dshBin     dsh 的 lib/bin.js 路径（默认沿 PATH 找 npm 全局布局）
 *
 * 返回结构：
 *   { ok, phase, ms, port, profile, dshHome, spec, steps:[{phase,ok,ms,detail}],
 *     logTail, cleanup:{ok,leftovers,kept}, reason, logFile }
 *   `phase` 成功时为 `done`，失败时为失败所在阶段（prepare/install/start/ready/stop/cleanup）。
 */
import { execFile, spawn as nodeSpawn } from "node:child_process";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SHADOW_CLEANUP_RESERVE_MS, SHADOW_DEFAULT_TIMEOUT_MS, SHADOW_MIN_START_MS } from "./shadow-budget.mjs";
// 1.3.2（issue #28）：超时结束整棵进程树（Windows taskkill /T /F、POSIX 进程组 kill）。self-update 只动态 import 本模块，无静态循环。
import { reapProcessTree } from "./self-update.mjs";

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PKG_NAME = "dsh-drydock";

/** 预演结果的 schema 版本（形状有变时 +1，供 host / 客户端判断）。 */
export const SHADOW_BOOT_SCHEMA = 1;
/** 预演阶段（顺序即 steps 的期望顺序；`done` 只出现在结果对象的 phase 上）。 */
export const SHADOW_BOOT_PHASES = Object.freeze(["prepare", "install", "start", "ready", "stop", "cleanup"]);
/** 阶段中文名（CLI / host / 客户端共用）。 */
export const SHADOW_PHASE_LABELS = Object.freeze({
	prepare: "准备",
	install: "安装",
	uninstall: "卸载",
	start: "启动",
	ready: "就绪",
	stop: "停止",
	cleanup: "清理",
	done: "完成"
});
/** 绝对禁用端口：3080/3081 是用户的正式环境，33080 是既有隔离测试引擎。 */
export const RESERVED_PORTS = Object.freeze([3080, 3081, 33080]);
/** 自动挑端口的起点（避开 33080 之后尽量往高处走，减少碰撞）。 */
export const DEFAULT_PORT_START = 33090;
/**
 * 整体预算默认 3 分钟（装包是主要耗时；首次装 web 模板 profile 可能要几十秒）。
 * 1.2.5（P1-5）：默认值和最低启动预留/收尾预留统一来自 `lib/shadow-budget.mjs`，
 * 避免 UI / CLI / worker 各写一个数（worker 旧默认 90 s，见 shadow-budget 注释）。
 */
export const DEFAULT_TIMEOUT_MS = SHADOW_DEFAULT_TIMEOUT_MS;
/**
 * 隔离 DSH_HOME 默认位置（调用方可用 dshHome 覆盖）。
 *
 * **必须在系统临时目录里，且不能落在用户真实 `~/.dsh` 下**：
 * 1.1.5 首次装机时 host 传的是 `<DSH_HOME>/.drydock/shadow`，被本模块的守卫正确拦下
 * （"dshHome 不能是 / 位于用户真实 ~/.dsh"），预演按钮 0s 失败。默认值改为 `os.tmpdir()` 下的固定目录：
 * 与正式环境物理隔离、又不依赖本机工作区路径（旧默认写死了 `E:\harness\...`，换机就废）。
 */
export const DEFAULT_SHADOW_HOME = join(tmpdir(), "dsh-drydock-shadow");
/**
 * 1.1.7：隔离 pnpm store 的子目录名（相对 `dshHome`）。
 * 为什么必须隔离：见文件头「1.1.7 硬约束」——共享 store 的硬链接会让真实 profile 里同名包的 ctime 变动，
 * 触发 DSH 客户端 HMR 重载，把管理台页面踢回会话。store 放在隔离目录里可跨多次预演复用（少下载）。
 */
export const STORE_SUBDIR = "pnpm-store";
/** 全环境预演一次最多装多少个依赖（防御：profile 被手改/异常时别把预演变成无界安装）。 */
const FULL_ENV_MAX_DEPS = 200;
/**
 * 一条 `dsh plugin add` 最多带多少个 spec（1.2.5 HS-02/HS-05）。
 * 全环境与组合预演统一按此值分批：组合预演以前逐个 add（20 包 = 20 次 CLI + 20 次整图解析），
 * 全环境以前 60/批；合并成一次 pnpm 解析能省掉重复的依赖图求解与重复 spawn。
 * 120 个普通包名约 3–4 KB 参数，低于 Windows 32K 命令行上限（且优先走 `node bin.js` 直传、不经 shell）。
 */
const PLUGIN_ADD_BATCH_SIZE = 120;
/** 宿主日志清理：只清 `shadow-boot-*.log`，保留最近 7 天且最多 100 份（1.2.5 HS-08/17）。 */
const SHADOW_LOG_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const SHADOW_LOG_KEEP_COUNT = 100;
/** 隔离 store 占用统计的缓存时长（避免每场都递归 stat 几千个文件）。 */
const STORE_USAGE_TTL_MS = 30 * 1000;
/** 端口探测并发度（1.2.5 HS-04）：并行探活，减少 200 × 500 ms 的串行尾延迟。 */
const PORT_SCAN_CONCURRENCY = 8;
/** 引擎日志尾部最多回传 4000 字符（脱敏后）。 */
export const LOG_TAIL_LIMIT = 4000;

/** dsh 的 shipped 模板名：不能被当成自定义 profile（`--from-default-profile` 只建自定义名）。 */
const SHIPPED_PROFILE_NAMES = new Set(["acp", "web", "headless", "sdk", "sdk-minimal"]);
/** 内存里保留的引擎日志上限（只留尾部，防止长时间轮询吃内存）。 */
const ENGINE_LOG_LIMIT = 128 * 1024;
/** 轮询节拍：就绪探测 / 端口释放等待。 */
const READY_POLL_MS = 200;
const STOP_WAIT_MS = 10000;
/** 1.2.5 HS-01：同进程内已预留的预演端口（并发两场预演不得选中同一个端口）。 */
const INFLIGHT_PORTS = new Set();
/** 1.2.5 HS-11：dsh 入口探测结果缓存（按平台 + PATH/APPDATA 分键，避免每场同步 where.exe）。 */
const DSH_BIN_CACHE = new Map();
/** 1.2.5 HS-17：隔离 store 占用统计缓存（目录 → { at, value }）。 */
const STORE_USAGE_CACHE = new Map();

// ---------------------------------------------------------------- 小工具

const messageOf = (error) => (error instanceof Error ? error.message : String(error));
const sleep = (ms) => new Promise((done) => setTimeout(done, Math.max(0, Math.min(ms, 2147483647))));
const tailText = (text, maxChars) => {
	const value = String(text ?? "");
	return value.length > maxChars ? value.slice(-maxChars) : value;
};
const firstLine = (text, max = 200) => {
	const line = String(text ?? "").trim().split(/\r?\n/).find((row) => row.trim() !== "") ?? "";
	return line.slice(0, max);
};
/**
 * 失败输出取「多行摘要」（1.1.6 装机反馈：预演弹窗里的原因看不全）。
 *
 * 安装器/`dsh plugin add` 的报错常把关键信息分散在前几行（第一行往往只是
 * `dsh: installation rejected: …` 的开头，真正的原因 `requirements {...}` 在后面，
 * 甚至是一整行长 JSON）。此前只取第一行并截到 200 字符，导致弹窗里停在半个包名上。
 * 这里保留前 8 行非空输出、放宽到 1200 字符，并显式标注截断，完整输出仍在预演日志里。
 */
const failureDetail = (text, max = 1200) => {
	const lines = String(text ?? "").split(/\r?\n/).filter((row) => row.trim() !== "");
	const joined = lines.slice(0, 8).join("\n").trim();
	return joined.length > max ? joined.slice(0, max) + "…（完整输出见预演日志）" : joined;
};

function positiveInteger(value, fallback) {
	const n = Number(value);
	return Number.isInteger(n) && n > 0 ? n : fallback;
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

/** 用户真实 `~/.dsh`（按 USERPROFILE 推导；方案要求不得写这里）。 */
function realDshHome() {
	return join(process.env.USERPROFILE || homedir(), ".dsh");
}

/**
 * 脱敏：把绝对路径里的用户名段换成 `~`，并把 `?token=…` 的值打码。
 * 预演日志会回传给 UI / 上层，绝不能把凭据或本机用户名带出去。
 */
export function redactUserPaths(text) {
	let out = String(text ?? "");
	const candidates = [];
	if (process.env.USERPROFILE) candidates.push(process.env.USERPROFILE);
	try { candidates.push(homedir()); } catch { /* 拿不到就只做泛化 */ }
	for (const candidate of candidates) {
		if (!candidate) continue;
		const escaped = candidate.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		out = out.replace(new RegExp(escaped, "gi"), "~");
	}
	out = out.replace(/[A-Za-z]:\\Users\\[^\\\s"']+/g, "~");
	out = out.replace(/\/(?:home|Users)\/[^/\s"']+/g, "~");
	out = out.replace(/(token=)[^\s&"']+/g, "$1<redacted>");
	return out;
}

// ---------------------------------------------------------------- 默认依赖

const defaultFsx = {
	existsSync: (path) => existsSync(path),
	mkdirSync: (path, options) => mkdirSync(path, options),
	readFileSync: (path, encoding) => readFileSync(path, encoding),
	writeFileSync: (path, data, encoding) => writeFileSync(path, data, encoding),
	rmSync: (path, options) => rmSync(path, options)
};

/** 端口空闲探测：127.0.0.1 上能连上 = 有监听者。 */
function probePortFree(port, timeoutMs = 500) {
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

function isPidAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return Boolean(error) && error.code === "EPERM";
	}
}

/** 带 token 访问 `/`：只看 HTTP 状态码（不读正文，避免把登录页塞进内存）。 */
async function defaultHttpGet(url, { timeoutMs = 3000 } = {}) {
	const response = await fetch(url, {
		redirect: "manual",
		signal: AbortSignal.timeout(Math.max(300, Math.round(timeoutMs)))
	});
	try {
		if (response.body) await response.body.cancel();
	} catch {
		/* 不读正文 */
	}
	return { status: response.status };
}

function normalizeFsx(raw) {
	const source = raw && typeof raw === "object" ? raw : {};
	const pick = (name) => (typeof source[name] === "function" ? source[name] : defaultFsx[name]);
	return {
		existsSync: pick("existsSync"),
		mkdirSync: pick("mkdirSync"),
		readFileSync: pick("readFileSync"),
		writeFileSync: pick("writeFileSync"),
		rmSync: pick("rmSync")
	};
}

/**
 * 1.2.5 B-04：预演候选进程（dsh CLI / 临时引擎）的最小环境白名单。
 * 绝不 `{...process.env}` 继承宿主环境：宿主凭据（`*_KEY` / `*_TOKEN` / `*SECRET*` / `NODE_OPTIONS` 等）
 * 一律不进候选包与临时引擎；HOME/TEMP/APPDATA 等全部指到隔离 dshHome 内部，pnpm/npm 缓存也不落宿主家目录。
 * 只透传非凭据的运行必需项（PATH/SystemRoot/ComSpec 等）与"不带 userinfo"的代理/registry 变量。
 */
// [子进程里的规范键名, 在宿主 env 里查找的名字]（Windows 键名大小写不敏感，但子进程拿到的是规范大小写）
const SHADOW_ENV_PASSTHROUGH = [
	["PATH", "PATH"], ["PATHEXT", "PATHEXT"], ["SystemRoot", "SYSTEMROOT"], ["windir", "WINDIR"], ["ComSpec", "COMSPEC"],
	["NUMBER_OF_PROCESSORS", "NUMBER_OF_PROCESSORS"], ["PROCESSOR_ARCHITECTURE", "PROCESSOR_ARCHITECTURE"],
	["OS", "OS"], ["LANG", "LANG"], ["LC_ALL", "LC_ALL"]
];
const SHADOW_ENV_OPTIONAL = [
	"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
	"http_proxy", "https_proxy", "all_proxy", "no_proxy",
	"npm_config_proxy", "npm_config_https_proxy", "npm_config_noproxy",
	"npm_config_registry", "NPM_CONFIG_REGISTRY"
];
/** Windows 环境变量名大小写不敏感；在任意平台上按名字（忽略大小写）取宿主值。 */
function pickHostEnv(env, name) {
	if (env === null || typeof env !== "object") return undefined;
	if (Object.prototype.hasOwnProperty.call(env, name)) return env[name];
	const lower = name.toLowerCase();
	for (const key of Object.keys(env)) {
		if (key.toLowerCase() === lower) return env[key];
	}
	return undefined;
}
/** 代理/registry URL 里带 `user:pass@` 视为凭据，不透传（丢了凭据只会让网络失败，不会泄露）。 */
const hasUrlCredentials = (value) => /:\/\/[^/\s@]+@/.test(String(value));

export function buildShadowEnv({ dshHome, port = null, baseEnv = process.env } = {}) {
	const home = String(dshHome ?? "");
	const env = {};
	for (const [target, hostName] of SHADOW_ENV_PASSTHROUGH) {
		const value = pickHostEnv(baseEnv, hostName);
		if (typeof value === "string" && value !== "") env[target] = value;
	}
	if (!env.SystemRoot && env.windir) env.SystemRoot = env.windir;
	for (const key of SHADOW_ENV_OPTIONAL) {
		const value = pickHostEnv(baseEnv, key);
		if (typeof value !== "string" || value === "" || hasUrlCredentials(value)) continue;
		env[key] = value;
	}
	env.DSH_HOME = home;
	env.DSH_ENGINE_PORT = String(port ?? "");
	// 1.3.2-rc.2（桌面 delegated 预演）：桌面宿主以 Electron-as-node 运行（ELECTRON_RUN_AS_NODE=1）。
	// 预演子进程由 process.execPath（DeepSeek Harness.exe）执行 app.asar 内的 dsh 入口，必须继续带这个开关，
	// 否则会当成 Electron 应用再起一个窗口而不是跑 CLI。普通 Node 运行时该变量无副作用；只透传字面量 "1"。
	if (pickHostEnv(baseEnv, "ELECTRON_RUN_AS_NODE") === "1") env.ELECTRON_RUN_AS_NODE = "1";
	// 候选进程的"家"与临时目录全部落在隔离目录内
	env.TEMP = join(home, "tmp");
	env.TMP = join(home, "tmp");
	env.TMPDIR = join(home, "tmp");
	env.HOME = join(home, "home");
	env.USERPROFILE = join(home, "home");
	env.APPDATA = join(home, "appdata", "roaming");
	env.LOCALAPPDATA = join(home, "appdata", "local");
	return env;
}

/**
 * 1.2.5 B-05：Windows 上经 `cmd.exe /d /s /c` 启动 `dsh` 时必须逐参数引用（不再 `shell:true` 裸拼）。
 * `%` 在 cmd 中即使位于引号内也会展开、`"` 无法安全表达——一律拒绝而不是静默改写。
 */
function quoteCmdArg(value) {
	const text = String(value);
	if (text === "") return '""';
	if (/[\r\n]/.test(text)) throw new Error("预演参数包含换行，拒绝传给 cmd.exe: " + JSON.stringify(text));
	if (text.includes("%")) throw new Error("预演参数包含 cmd.exe 会展开的 \"%\"，拒绝执行: " + text);
	if (text.includes('"')) throw new Error("预演参数包含双引号，拒绝传给 cmd.exe: " + JSON.stringify(text));
	return /[\s&|<>^()]/.test(text) ? '"' + text + '"' : text;
}

/** 把 `dsh` 命令包装成安全 spawn 规格（shell 始终 false）。win32 下走 cmd.exe /d /s /c + 逐参数引用。 */
function dshSpawnSpec(dshCmd, args, env) {
	const list = (args ?? []).map((arg) => String(arg));
	if (process.platform !== "win32") return { command: dshCmd, args: list, shell: false, windowsVerbatimArguments: false };
	const comspec = (env && (env.ComSpec || env.COMSPEC)) || "cmd.exe";
	const line = [quoteCmdArg(dshCmd), ...list.map(quoteCmdArg)].join(" ");
	// B-05 复核修复：与 self-update 的 windowsCmdSpawnSpec 同一口径 —— 整条命令外层再包一层引号
	// （cmd.exe /s 会剥掉最外层），并启用 windowsVerbatimArguments，避免 Node 把内层引号转义成
	// `\"`（cmd.exe 不认），参数/路径含空格时也能正确启动。
	return { command: comspec, args: ["/d", "/s", "/c", `"${line}"`], shell: false, windowsVerbatimArguments: true };
}

function normalizeDeps(raw) {
	const deps = raw && typeof raw === "object" ? raw : {};
	return {
		spawn: typeof deps.spawn === "function" ? deps.spawn : nodeSpawn,
		fsx: normalizeFsx(deps.fsx),
		now: typeof deps.now === "function" ? deps.now : Date.now,
		isPortFree: typeof deps.isPortFree === "function" ? deps.isPortFree : probePortFree,
		isPidAlive: typeof deps.isPidAlive === "function" ? deps.isPidAlive : isPidAlive,
		httpGet: typeof deps.httpGet === "function" ? deps.httpGet : defaultHttpGet,
		dshBin: deps.dshBin,
		// 1.3.2：超时杀树等待上限与进程存活探测（测试可注入；默认真实实现）
		graceMs: Number.isFinite(deps.graceMs) && deps.graceMs >= 0 ? deps.graceMs : 5000,
		isAlive: typeof deps.isAlive === "function" ? deps.isAlive : null
	};
}

// ---------------------------------------------------------------- 参数归一化

function normalizeHome(raw) {
	if (typeof raw === "string" && raw.trim() !== "") return resolve(raw.trim());
	return resolve(DEFAULT_SHADOW_HOME);
}

function normalizeProfileName(raw, now) {
	if (typeof raw === "string" && raw.trim() !== "") return raw.trim();
	const stamp = new Date(now()).toISOString().replace(/[-:]/g, "").replace(/\..+$/, "");
	// 1.2.5 HS-14：时间戳只精确到秒，同一秒内两场预演会撞同名 profile（第二场被守卫拒绝）。
	// 追加 pid + 4 位随机尾，仍匹配 prepare 的名称校验 `^[A-Za-z0-9][A-Za-z0-9._-]*$`。
	const suffix = process.pid + "-" + Math.random().toString(36).slice(2, 6);
	return "shadow-" + stamp + "-" + suffix;
}

function normalizePortOption(value) {
	if (value === undefined || value === null || value === "") return null;
	const n = Number(value);
	// 非整数交给校验阶段报错（不静默回落默认端口：那可能落到用户的 3080 上）
	return Number.isInteger(n) ? n : Number.NaN;
}

function readOwnVersion(fsx) {
	for (const reader of [() => fsx.readFileSync(join(PKG_ROOT, "package.json"), "utf8"), () => readFileSync(join(PKG_ROOT, "package.json"), "utf8")]) {
		try {
			const parsed = JSON.parse(reader());
			if (parsed && typeof parsed.version === "string" && parsed.version !== "") return parsed.version;
		} catch {
			/* 换下一个来源 */
		}
	}
	return "latest";
}

function normalizeSpecOption(raw, fsx) {
	if (typeof raw === "string" && raw.trim() !== "") return raw.trim();
	return PKG_NAME + "@" + readOwnVersion(fsx);
}

/** 组合预演（1.1.6）：`options.specs` 数组 → 归一化后的 spec 列表（1~20 个；空/全是非法值返回 null）。 */
function normalizeSpecsOption(raw, fsx) {
	if (Array.isArray(raw) === false) return null;
	const specs = raw.map((item) => (typeof item === "string" && item.trim() !== "" ? item.trim() : null)).filter((item) => item !== null).slice(0, 20);
	if (specs.length === 0) return null;
	void fsx;
	return specs;
}

/**
 * 全环境预演（1.1.7）：`options.fullDeps`（名字 → 版本/范围）→ 归一化的 `{ name: version }`。
 * 非法名字/空版本直接丢弃；全空返回 null（调用方按「没东西可预演」失败）。
 */
function normalizeFullDeps(raw) {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
	const deps = {};
	let count = 0;
	for (const [name, version] of Object.entries(raw)) {
		if (count >= FULL_ENV_MAX_DEPS) break;
		if (typeof name !== "string" || !/^(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) continue;
		if (typeof version !== "string" || version.trim() === "") continue;
		deps[name] = version.trim();
		count += 1;
	}
	return count === 0 ? null : deps;
}

/**
 * 1.3.2：卸载预演 —— `options.removePackages`（要在隔离 profile 里移除的包名列表）。
 * 只接受合法包名（拒绝路径/控制字符/`%`），最多 100 个；空/非法返回空数组（不做卸载步骤）。
 */
function normalizeRemovePackages(raw) {
	if (!Array.isArray(raw)) return [];
	const seen = new Set();
	const names = [];
	for (const item of raw) {
		if (typeof item !== "string") continue;
		const name = item.trim();
		if (!/^(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) continue;
		if (seen.has(name)) continue;
		seen.add(name);
		names.push(name);
		if (names.length >= 100) break;
	}
	return names;
}

/** 1.3.2：fullDeps 的 value 可以是精确版本/范围（name@version），也可以是本地 tgz 绝对路径（直接作为 spec）。 */
function specOfFullDep(name, version) {
	const value = String(version);
	if (/^(?:file:|link:|workspace:|git\+|git:|github:|https?:)/i.test(value) || /\.(tgz|tar\.gz)$/i.test(value) || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("/") || value.startsWith("./") || value.startsWith("../")) {
		return value.replace(/^file:/i, "");
	}
	return name + "@" + value;
}

/**
 * 把常见安装失败翻译成一句人话（1.1.5 装机实测补充）。
 *
 * 典型场景：用户点「预演当前版本」，而当前版本**还没发布到 registry** → pnpm 抛
 * `ERR_PNPM_FETCH_404 / No matching version found for dsh-drydock@1.1.5`。
 * 这不是 bug，是发布前自测的预期失败；不翻译的话用户只看到一屏 pnpm 原始报错。
 */
function installFailureHint(detail) {
	const raw = typeof detail === "string" ? detail : "";
	if (/ERR_PNPM_FETCH_404|No matching version|notarget|ETARGET|is not in this registry|404 Not Found/i.test(raw)) {
		return "（registry 上还没有这个版本：若它尚未发布，这是**预期失败**；发布后重试即可）";
	}
	if (/EACCES|EPERM|EBUSY/i.test(raw)) return "（权限/占用：目标目录不可写或文件被占用）";
	if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|network/i.test(raw)) return "（网络不可达：检查代理 / registry 连通性）";
	return "";
}

/**
 * spec 是不是本地 tgz 路径。
 * 注意区分 scoped 包名（`@scope/name`，含 `/` 但不是路径）：只有"确实存在"或"明显像路径"的才当文件；
 * 不存在的路径要在 prepare 阶段明确报"tgz 不存在"，而不是让 `dsh plugin add` 去瞎试。
 */
function resolveSpecTarget(spec, fsx) {
	if (!/[\\/]/.test(spec) && !/\.(tgz|tar\.gz)$/i.test(spec)) return { ok: true, spec };
	const absolute = resolve(spec);
	let exists = false;
	try { exists = fsx.existsSync(absolute) === true; } catch { exists = false; }
	if (exists) return { ok: true, spec: absolute };
	const looksLikePath = /^[A-Za-z]:[\\/]|^\\\\|^\//.test(spec) || /\\/.test(spec) || /\.(tgz|tar\.gz)$/i.test(spec);
	if (!looksLikePath) return { ok: true, spec };
	return { ok: false, reason: "本地 tgz 不存在：" + absolute };
}

// ---------------------------------------------------------------- dsh 入口定位

/** 1.2.5 HS-11：找 dsh 入口前先看的常见全局布局（PATH 没列 node_modules 所在目录时也能命中）。 */
function dshBinCandidate(dir) {
	return join(dir, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
}

/** 异步执行 `where.exe dsh`（1.2.5 HS-11：以前是 spawnSync，PATH 未命中时同步卡住宿主事件循环最长 10 s）。 */
function execFileText(command, args, { timeout = 10000 } = {}) {
	return new Promise((done) => {
		try {
			execFile(command, args, { encoding: "utf8", windowsHide: true, timeout, maxBuffer: 1024 * 1024 }, (error, stdout) => {
				done({ ok: error === null || error === undefined, stdout: String(stdout ?? "") });
			});
		} catch {
			done({ ok: false, stdout: "" });
		}
	});
}

/**
 * 找 dsh 的 `lib/bin.js`（优先环境变量，其次沿 PATH/常见 npm 全局布局找，最后异步 where.exe）。
 * 纯 Node、不经 `.cmd` shim —— 与 verify 脚本同一口径，避免 Windows shell 转义坑。
 * 1.2.5 HS-11：结果按（平台 + PATH + APPDATA）缓存；缓存命中不再探测，也不阻塞事件循环。
 */
async function resolveDshBinary() {
	const explicit = process.env.DSH_SHADOW_DSH_BIN || process.env.DSH_VERIFY_DSH_BIN;
	if (explicit && existsSync(explicit)) return { path: resolve(explicit), how: "环境变量" };
	// 1.3.2-rc.2（桌面 delegated 预演）：桌面宿主（Electron-as-node）的 argv[1] 是 dsh-desktop-host 入口，
	// 不是 @deepseek-ai/dsh/lib/bin.js，PATH 里也常常没有 `dsh` —— 必须认桌面自己内置的引擎：
	//   · DSH_INSTALL_DIR：桌面写给它子进程的 @deepseek-ai/dsh 包目录（官方在 app.asar 内）；
	//   · 同进程 process.execPath = DeepSeek Harness.exe（Electron），配合 ELECTRON_RUN_AS_NODE=1 即可运行 asar 里的 JS。
	const desktopInstall = process.env.DSH_INSTALL_DIR;
	if (typeof desktopInstall === "string" && desktopInstall.trim() !== "") {
		const candidate = join(resolve(desktopInstall.trim()), "lib", "bin.js");
		if (existsSync(candidate)) return { path: candidate, how: "桌面内置引擎（DSH_INSTALL_DIR）" };
	}
	if (typeof process.versions?.electron === "string") {
		// 兜底：没有 DSH_INSTALL_DIR 的老/改造版桌面 —— 从 resources 或 desktop-host 入口反推 dsh 包根。
		const embedded = [];
		if (typeof process.resourcesPath === "string" && process.resourcesPath !== "") {
			embedded.push(join(process.resourcesPath, "app.asar", "dsh", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"));
		}
		const hostScript = typeof process.argv[1] === "string" ? process.argv[1] : "";
		const marker = hostScript.search(/[\\/]app\.asar[\\/]dsh[\\/]node_modules[\\/]/i);
		if (marker > 0) {
			embedded.push(join(hostScript.slice(0, marker), "app.asar", "dsh", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"));
		}
		for (const candidate of embedded) {
			if (existsSync(candidate)) return { path: resolve(candidate), how: "桌面内置引擎" };
		}
	}
	// 1.3.0（用户 2026-12-24 要求：隔离预演至少跟着本地已安装引擎走）：drydock 宿主跑在 dsh 引擎进程里，
	// process.argv[1] 就是**当前正在用的那个** dsh 的 lib/bin.js（如 …\@deepseek-ai\dsh\lib\bin.js）。
	// 优先用它，不靠 PATH 搜索碰运气（PATH 里可能还留着旧版 dsh / 别的全局安装 / 桌面内置 CLI）。
	const argvBin = process.argv[1];
	if (typeof argvBin === "string" && /[\\/](?:@deepseek-ai[\\/]dsh|dsh)[\\/]lib[\\/]bin\.js$/i.test(argvBin) && existsSync(argvBin)) {
		return { path: resolve(argvBin), how: "当前运行引擎" };
	}
	const cacheKey = process.platform + "|" + (process.env.PATH || "") + "|" + (process.env.APPDATA || "");
	const cached = DSH_BIN_CACHE.get(cacheKey);
	if (cached && existsSync(cached.path)) return cached;
	const dirs = (process.env.PATH || "").split(delimiter).filter(Boolean);
	if (process.env.APPDATA) dirs.push(join(process.env.APPDATA, "npm"));
	if (process.env.LOCALAPPDATA) {
		dirs.push(join(process.env.LOCALAPPDATA, "pnpm", "global", "5"), join(process.env.LOCALAPPDATA, "pnpm", "global", "4"));
	}
	for (const dir of dirs) {
		const candidate = dshBinCandidate(dir);
		if (existsSync(candidate)) {
			const found = { path: resolve(candidate), how: "PATH 查找" };
			DSH_BIN_CACHE.set(cacheKey, found);
			return found;
		}
	}
	const where = await execFileText("where.exe", ["dsh"]);
	for (const raw of where.stdout.split(/\r?\n/)) {
		const shim = raw.trim();
		if (!shim) continue;
		const candidate = dshBinCandidate(shim.replace(/[\\/][^\\/]+$/, ""));
		if (existsSync(candidate)) {
			const found = { path: resolve(candidate), how: "where.exe dsh" };
			DSH_BIN_CACHE.set(cacheKey, found);
			return found;
		}
	}
	return null;
}

// ---------------------------------------------------------------- 子进程

/** 受限环境（沙箱 / Job Object）会拒绝管道 stdio（`spawn EPERM`）：此时改用文件 fd 收 stdout/stderr。 */
let spawnSeq = 0;

/**
 * 启动一个子进程并按指定 stdio 模式收输出。
 * `stdioMode: "pipe"` 直接读管道；`"file"` 把 stdout/stderr 写进临时文件再读（绕开管道限制）。
 * 结果：{ ok, code, signal, timedOut, stdout, stderr, error, spawnError }
 *   `spawnError` 非空 = 进程根本没起来（调用方据此决定是否换 stdio 模式重试）。
 */
function spawnAndCollect(spawnFn, command, args, { env = process.env, cwd = process.cwd(), shell = false, timeoutMs = 120000, stdioMode = "pipe", captureDir = null, windowsVerbatimArguments = false, graceMs = 5000, isAlive = null } = {}) {
	return new Promise((done) => {
		let child = null;
		let filePath = null;
		let fileFd = null;
		let stdout = "";
		let stderr = "";
		let settled = false;
		let timer = null;
		const finish = (payload) => {
			if (settled) return;
			settled = true;
			if (timer !== null) clearTimeout(timer);
			if (fileFd !== null) {
				try { closeSync(fileFd); } catch { /* 子进程已继承 fd */ }
				fileFd = null;
			}
			if (filePath !== null) {
				try { stdout = readFileSync(filePath, "utf8"); } catch { /* 读不到就当空输出 */ }
				try { unlinkSync(filePath); } catch { /* 删不掉不影响结论 */ }
			}
			done({ stdout, stderr, spawnError: null, ...payload });
		};
		// ── 启动 ──
		try {
			if (stdioMode === "file") {
				filePath = join(captureDir ?? homedir(), "shadow-boot-spawn-" + process.pid + "-" + (++spawnSeq) + ".log");
				fileFd = openSync(filePath, "w");
				// POSIX：detached 自成进程组，超时可进程组整组结束（Windows 保持 detached:false，taskkill /T 结束子树）。
				child = spawnFn(command, args, { env, cwd, shell, windowsHide: true, detached: process.platform !== "win32", windowsVerbatimArguments, stdio: ["ignore", fileFd, fileFd] });
			} else {
				child = spawnFn(command, args, { env, cwd, shell, windowsHide: true, detached: process.platform !== "win32", windowsVerbatimArguments });
			}
		} catch (error) {
			finish({ ok: false, code: null, signal: null, timedOut: false, spawnError: messageOf(error), error: messageOf(error) });
			return;
		} finally {
			if (fileFd !== null) {
				try { closeSync(fileFd); } catch { /* 忽略 */ }
				fileFd = null;
			}
		}
		// ── 收输出 / 等退出 ──
		const budget = Number(timeoutMs);
		if (Number.isFinite(budget) && budget > 0) {
			timer = setTimeout(() => {
				// 1.2.5 HS-14：先拆管道（避免孙进程持有句柄把父挂住）；
				// 1.3.2（issue #28）：超时后结束整棵进程树并等其死亡（有上限）再判超时失败 —— 旧实现只 child.kill() 杀 shell。
				try { child.stdout?.destroy?.(); child.stderr?.destroy?.(); } catch { /* 忽略 */ }
				const payload = { ok: false, code: null, signal: "timeout", timedOut: true, error: "超过 " + Math.round(budget / 1000) + "s" };
				const pid = child?.pid;
				if (!Number.isInteger(pid) || pid <= 0) {
					try { child.kill?.("SIGKILL"); } catch { /* 已退出 */ }
					finish(payload);
					return;
				}
				void reapProcessTree(pid, { graceMs: Number.isFinite(graceMs) ? graceMs : 5000, ...(typeof isAlive === "function" ? { isAlive } : {}) }).finally(() => finish(payload));
			}, budget);
		}
		if (stdioMode === "pipe") {
			if (child.stdout && typeof child.stdout.on === "function") {
				child.stdout.on("data", (chunk) => { if (stdout.length < 2 * 1024 * 1024) stdout += String(chunk); });
			}
			if (child.stderr && typeof child.stderr.on === "function") {
				child.stderr.on("data", (chunk) => { if (stderr.length < 2 * 1024 * 1024) stderr += String(chunk); });
			}
		}
		child.once?.("error", (error) => finish({ ok: false, code: null, signal: null, timedOut: false, spawnError: messageOf(error), error: messageOf(error) }));
		child.once?.("close", (code, signal) => finish({ ok: code === 0, code, signal, timedOut: false, error: null }));
		// 注入的假进程可能只发 exit：给 stdout/stderr 一个 tick 收尾时间
		child.once?.("exit", (code, signal) => {
			setTimeout(() => finish({ ok: code === 0, code, signal, timedOut: false, error: null }), 30);
		});
	});
}

/**
 * 跑一个**有限时长**的子进程并收 stdout/stderr（注入的假 spawn 同样适用）。
 * 管道 stdio 被环境拒绝（沙箱/受限终端）时自动退回文件捕获，保证预演在受限环境里也能跑。
 */
async function runProcess(spawnFn, command, args, options = {}) {
	const first = await spawnAndCollect(spawnFn, command, args, { ...options, stdioMode: "pipe" });
	if (first.spawnError === null) return first;
	const captureDir = typeof options.captureDir === "string" && options.captureDir !== "" ? options.captureDir : null;
	if (captureDir === null) return first;
	const second = await spawnAndCollect(spawnFn, command, args, { ...options, stdioMode: "file", captureDir });
	return second.spawnError === null ? second : first;
}

// ---------------------------------------------------------------- 端口挑选

async function portIsFree(deps, port) {
	try {
		return (await deps.isPortFree(Number(port))) === true;
	} catch {
		return false; // 探测失败按"不空闲"处理（保守：绝不在可能被占的端口上预演）
	}
}

/**
 * 校验/挑选临时端口：
 *   · 显式端口 → 禁用列表直接拒，再确认未被监听；
 *   · 未指定 → 从 33090 起向上找第一个空闲端口（跳过禁用端口）。
 */
async function pickPort({ portOption, portStart, deps, deadlineAt = null }) {
	if (portOption !== null) {
		if (!Number.isInteger(portOption)) return { ok: false, reason: "端口非法：" + String(portOption) };
		if (portOption < 1 || portOption > 65535) return { ok: false, reason: "端口越界（1..65535）：" + portOption };
		if (RESERVED_PORTS.includes(portOption)) {
			return { ok: false, reason: "端口 " + portOption + " 在禁用列表（" + RESERVED_PORTS.join("/") + "）内：那是用户正在用的引擎/既有隔离引擎端口" };
		}
		if (INFLIGHT_PORTS.has(portOption)) return { ok: false, reason: "端口 " + portOption + " 已被另一场进行中的预演占用（请换端口）" };
		if (!(await portIsFree(deps, portOption))) return { ok: false, reason: "端口 " + portOption + " 已被监听（拒绝在该端口上预演）" };
		INFLIGHT_PORTS.add(portOption);
		return { ok: true, port: portOption };
	}
	const start = Number.isInteger(portStart) && portStart > 0 ? portStart : DEFAULT_PORT_START;
	// 1.2.5 HS-04/HS-01：从 start 起按批并行探活（每批 PORT_SCAN_CONCURRENCY 个，取批内最小空闲端口），
	// 并跳过同进程内其他进行中预演已预留的端口；截止时间优先，避免 200 个串行探活把 prepare 拖过预算。
	const candidates = [];
	for (let port = start; port < start + 200 && port <= 65535; port++) {
		if (!RESERVED_PORTS.includes(port) && !INFLIGHT_PORTS.has(port)) candidates.push(port);
	}
	for (let offset = 0; offset < candidates.length; offset += PORT_SCAN_CONCURRENCY) {
		if (deadlineAt !== null && deps.now() >= deadlineAt) {
			return { ok: false, reason: "从 " + start + " 起找空闲端口超预算（已探 " + offset + " 个）" };
		}
		const batch = candidates.slice(offset, offset + PORT_SCAN_CONCURRENCY);
		const results = await Promise.all(batch.map((port) => portIsFree(deps, port)));
		let chosen = null;
		for (let index = 0; index < batch.length; index++) {
			// 极端情况：探活与另一场预演同时命中同一端口 → 继续看批内下一个
			if (results[index] && !INFLIGHT_PORTS.has(batch[index])) {
				chosen = batch[index];
				break;
			}
		}
		if (chosen !== null) {
			INFLIGHT_PORTS.add(chosen);
			return { ok: true, port: chosen };
		}
	}
	return { ok: false, reason: "从 " + start + " 起找不到空闲端口（已试 " + candidates.length + " 个）" };
}

/** 1.2.5 HS-01：释放预留端口（由 finalize 在任一结束路径调用）。 */
export function releaseInflightPorts(ports = []) {
	for (const item of ports) {
		INFLIGHT_PORTS.delete(item);
	}
}

// ---------------------------------------------------------------- 宿主端口隔离（1.2.1）

/** dump 里最多挑多少个候选端口去探活（防御：异常 dump 别把预演拖成端口扫描）。 */
const PORT_ISOLATION_MAX_ENTRIES = 50;

/**
 * 从 `dsh --profile <p> --dump-config` 的分层补丁文本里找「带固定端口的条目」。
 *
 * dump 输出是**补丁层**（bundle patch / profile patch / home patch / --patch 的原文），
 * 不是求值后的配置，里面混着 `!!js` 标签与嵌套结构；这里只做够用的行扫描：
 * 跟踪最近的 `- id: <id>`，把同一块配置里的 `port: <n>` 归到该 id。
 * 返回去重后的 `{ id, port }` 列表（1~65535；同一条目多个端口都保留）。
 */
export function parseDumpPortEntries(text) {
	const entries = [];
	const seen = new Set();
	let current = null;
	for (const raw of String(text ?? "").split(/\r?\n/)) {
		const idMatch = /^\s*-\s+id:\s+(?:'([^']+)'|"([^"]+)"|([^\s#]+))\s*$/.exec(raw);
		if (idMatch !== null) {
			const id = idMatch[1] ?? idMatch[2] ?? idMatch[3];
			current = id.startsWith("!!") ? null : id;
			continue;
		}
		const portMatch = /^\s+port:\s*(\d{1,5})\s*(?:#.*)?$/.exec(raw);
		if (portMatch === null || current === null) continue;
		const port = Number(portMatch[1]);
		if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
		const key = current + "\u0000" + String(port);
		if (seen.has(key)) continue;
		seen.add(key);
		entries.push({ id: current, port });
		if (entries.length >= PORT_ISOLATION_MAX_ENTRIES) break;
	}
	return entries;
}

/**
 * 把「宿主端口冲突的条目」渲染成隔离 profile 的 patch 追加段。
 *
 * 只写 `- id: … disabled: true`：DSH loader 的补丁按 id 覆盖字段（见 dsh-app-boot 的
 * `applyPatches`），能压过 bundle patch 里的 insert/config；不解值、不依赖插件名。
 */
export function renderPortIsolationPatch(entries) {
	const header = "# 预演：宿主端口隔离——以下条目会监听本机已占用/保留的端口，预演中禁用（安装/组合仍会被验证）";
	const rows = entries.map(({ id }) => "- id: " + id + "\n  disabled: true");
	return [header, ...rows].join("\n") + "\n";
}

/**
 * 1.2.5 HS-08/HS-17：清掉宿主 logs 目录里过期的 `shadow-boot-*.log`（宿主日志以前只增不删）。
 * 只动以 `shadow-boot-` 开头且以 `.log` 结尾的文件；保留最近 keepMs 且最多 keepCount 份。
 * 返回 { removed, kept }。失败（权限等）不抛，返回 removed=0。
 */
export function pruneShadowLogs(logsDir, { keepCount = SHADOW_LOG_KEEP_COUNT, keepMs = SHADOW_LOG_KEEP_MS, nowMs = Date.now() } = {}) {
	let removed = 0;
	let kept = 0;
	try {
		const rows = [];
		for (const name of readdirSync(logsDir)) {
			if (!name.startsWith("shadow-boot-") || !name.endsWith(".log")) continue;
			const full = join(logsDir, name);
			let stat = null;
			try { stat = statSync(full); } catch { continue; }
			if (!stat || !stat.isFile()) continue;
			rows.push({ full, mtimeMs: stat.mtimeMs });
		}
		rows.sort((a, b) => b.mtimeMs - a.mtimeMs);
		for (let i = 0; i < rows.length; i++) {
			const stale = nowMs - rows[i].mtimeMs > keepMs;
			if (i >= keepCount || stale) {
				try { unlinkSync(rows[i].full); removed++; } catch { /* 忽略单文件失败 */ }
			} else {
				kept++;
			}
		}
	} catch {
		/* 目录不存在/不可读时什么都不做 */
	}
	return { removed, kept };
}

/** 递归统计一个目录的字节数（限制条目数，最多 20000 个，遇符号链接不跟随）。 */
function directoryBytesSync(dir, { maxEntries = 20000 } = {}) {
	let bytes = 0;
	let entries = 0;
	const stack = [dir];
	while (stack.length > 0 && entries < maxEntries) {
		const current = stack.pop();
		let names = [];
		try { names = readdirSync(current, { withFileTypes: true }); } catch { continue; }
		for (const entry of names) {
			entries++;
			if (entries >= maxEntries) break;
			const full = join(current, entry.name);
			if (entry.isDirectory()) {
				stack.push(full);
			} else if (entry.isFile()) {
				try { bytes += statSync(full).size; } catch { /* 忽略单文件 */ }
			}
		}
	}
	return bytes;
}

/**
 * 1.2.5 HS-17：统计隔离 pnpm store 占用（带 STORE_USAGE_TTL_MS 缓存，避免每场递归 stat 几千个文件）。
 * 返回 { bytes, truncated }；目录不存在时为 { bytes: 0, truncated: false }。
 */
export function measureShadowStoreUsage(storeDir, { nowMs = Date.now() } = {}) {
	if (!existsSync(storeDir)) return { bytes: 0, truncated: false };
	const cached = STORE_USAGE_CACHE.get(storeDir);
	if (cached && nowMs - cached.at < STORE_USAGE_TTL_MS) return cached.value;
	const value = { bytes: directoryBytesSync(storeDir), truncated: false };
	STORE_USAGE_CACHE.set(storeDir, { at: nowMs, value });
	return value;
}

/** 从打开的文件 fd 的 offset 处读新增内容（1.2.5 HS-10：引擎日志尾部增量读取，不再每次整文件重读）。 */
function readFileFromFd(fd, offset) {
	const size = fstatSync(fd).size;
	if (size <= offset) return "";
	const chunk = Buffer.alloc(Math.min(size - offset, 64 * 1024));
	const read = readSync(fd, chunk, 0, chunk.length, offset);
	return read > 0 ? chunk.subarray(0, read).toString("utf8") : "";
}

// ---------------------------------------------------------------- 主流程

/**
 * 跑一次自更新预演。任何情况下都返回对象、不抛异常。
 * @param {object} [options] 见文件头注释
 * @returns {Promise<object>}
 */
export async function runShadowBoot(options = {}) {
	const deps = normalizeDeps(options.deps);
	const fsx = deps.fsx;
	const now = deps.now;
	const startedAt = now();
	const timeoutMs = positiveInteger(options.timeoutMs, DEFAULT_TIMEOUT_MS);
	const keep = options.keep === true;
	const dshHome = normalizeHome(options.dshHome);
	const profile = normalizeProfileName(options.profile, now);
	const specOption = normalizeSpecOption(options.spec, fsx);
	const specsOption = normalizeSpecsOption(options.specs, fsx);
	// 1.3.0（2026-12-24 18:15 真机）：0.3 的 plugin add 会按 engines.dsh 拒绝不兼容插件；本机 qoder 1.27.1
	// 靠**当前 profile** 的 compatibility.json 精确豁免才能在 0.3 上跑。隔离预演是全新临时 profile，
	// 必须把源 profile 的这本豁免带过来，否则全环境/组合预演在安装阶段被 0.3 门禁拒绝（已实测）。
	const compatibilityFrom = typeof options.compatibilityFrom === "string" && options.compatibilityFrom.trim() !== ""
		? resolve(options.compatibilityFrom.trim())
		: null;
	// 1.1.7：全环境预演（整份 profile 依赖）。与单包/组合互斥；传了非空 fullDeps 就以它为准。
	const fullDeps = normalizeFullDeps(options.fullDeps);
	// 1.3.2（卸载预演）：在隔离 profile 里装上依赖集之后，再移除这些包并校验（不碰真实 profile）。
	const removePackages = normalizeRemovePackages(options.removePackages);
	const portOption = normalizePortOption(options.port);
	const portStart = positiveInteger(options.portStart, DEFAULT_PORT_START);
	const onPhase = typeof options.onPhase === "function" ? options.onPhase : null;
	const cwdExplicit = typeof options.cwd === "string" && options.cwd.trim() !== "";
	// 1.2.5 B-04：候选进程的 cwd 默认指向隔离目录内部，不再落宿主家目录。
	const cwd = cwdExplicit ? options.cwd : join(dshHome, "cwd");
	const dshCmd = typeof options.dsh === "string" && options.dsh.trim() !== "" ? options.dsh.trim() : "dsh";
	/** 1.1.7：隔离 pnpm store（不共享真实 profile 的硬链接 inode；见文件头）。 */
	const storeDir = join(dshHome, STORE_SUBDIR);
	/** 1.2.5 B-04：隔离目录里的"家"/临时/AppData（最小环境白名单引用）。 */
	const isolatedDirs = {
		tmp: join(dshHome, "tmp"),
		home: join(dshHome, "home"),
		roaming: join(dshHome, "appdata", "roaming"),
		local: join(dshHome, "appdata", "local")
	};
	/** 候选进程环境：每次按当前端口生成，绝不继承宿主 env。 */
	const childEnv = () => buildShadowEnv({ dshHome, port, baseEnv: process.env });

	const result = {
		schema: SHADOW_BOOT_SCHEMA,
		ok: false,
		phase: "prepare",
		ms: 0,
		port: null,
		profile,
		dshHome,
		spec: fullDeps === null ? specOption : "full-env:" + String(Object.keys(fullDeps).length),
		storeDir,
		steps: [],
		logTail: "",
		cleanup: { ok: true, leftovers: [], kept: false },
		budget: { timeoutMs, minStartMs: 0, cleanupReserveMs: 0 },
		reason: null
	};

	let port = null;
	let spec = specOption;
	let specs = specsOption;
	let engine = null;
	let engineStopped = false;
	let engineExit = null;
	let profileCreated = false;
	let homeReady = false;
	let engineLog = "";
	let engineLogFile = null;
	let engineLogOffset = 0;
	let bin = null;
	/** 1.2.5 HS-12：init dump 的原始输出，端口隔离时与装后 dump 合并（也可在装后 dump 失败时兜底）。 */
	let initDumpText = "";
	const profileDir = () => join(dshHome, "profiles", profile);
	const logsDir = () => join(dshHome, "logs");

	// 记录一个阶段步骤（ms 由时间源算出）
	const record = (phase, ok, mark, detail) => {
		result.steps.push({
			phase,
			ok,
			ms: Math.max(0, Math.round(now() - mark)),
			detail: detail === undefined ? null : detail
		});
	};
	// 进入阶段：更新结果 phase（失败后就**不再**改，cleanup 只走回调）
	const enter = (phase, detail) => {
		result.phase = phase;
		if (onPhase === null) return;
		try { onPhase(phase, detail); } catch { /* 回调抛错不影响预演 */ }
	};
	const notify = (phase, detail) => {
		if (onPhase === null) return;
		try { onPhase(phase, detail); } catch { /* 忽略 */ }
	};
	const remaining = () => startedAt + timeoutMs - now();
	/**
	 * 1.2.5 HS-05：总预算切成两段——工作段（prepare/install/start/ready）与收尾段（stop/cleanup）。
	 * 默认预算 180s 时收尾预留 15s、最低启动预留 15s；小预算（测试/调用方显式给 3–10s）按比例收缩，
	 * 避免预留本身超过总预算把所有调用都判成 budget-exhausted。
	 */
	const cleanupReserveMs = Math.min(SHADOW_CLEANUP_RESERVE_MS, Math.floor(timeoutMs * 0.2));
	const minStartMs = Math.min(SHADOW_MIN_START_MS, Math.floor(timeoutMs * 0.3));
	const workDeadlineAt = startedAt + timeoutMs - cleanupReserveMs;
	const stopDeadlineAt = startedAt + timeoutMs;
	result.budget = { timeoutMs, minStartMs, cleanupReserveMs };
	/** 装包/init/port dump 的命令上限：给启动阶段至少留 minStartMs，再留 1s 调度余量。 */
	const beforeStartCap = () => Math.max(1000, workDeadlineAt - now() - minStartMs - 1000);

	/**
	 * 1.1.7：给隔离 profile 的 pnpm 命令追加的基础参数（install / remove 都支持）。
	 * - `--config.store-dir`：隔离 store，避免共享硬链接的 ctime 变动触发 HMR（见文件头）；
	 * - `--config.minimumReleaseAge=0`：模板 profile 的 pnpm-workspace.yaml 没有这条，
	 *   而真实 profile 普遍配了 0；不补的话“刚发布的新版本”会在预演里被 pnpm 24h 门禁拦住（假失败）。
	 */
	const isolatedPnpmFlags = [
		"--config.store-dir=" + storeDir,
		"--config.minimumReleaseAge=0"
	];
	/**
	 * 1.3.2（issue #29）：这些是 pnpm install 专用参数，只装本平台可选包（sharp 等原生模块的
	 * 外平台包不再下载/解析），并跳过缓存时效检查（不跳过完整性校验，不用 --offline）。
	 * 真实 pnpm remove 不接受 --os/--cpu/--prefer-offline（会报 Unknown options），卸载预演只能传基础参数。
	 */
	const isolatedPnpmInstallFlags = [
		...isolatedPnpmFlags,
		"--os", process.platform, "--cpu", process.arch,
		"--prefer-offline"
	];

	// ── 隔离目录里的 dsh 调用（安装阶段用；日志落 <隔离目录>/logs）──
	const runDsh = async (args, { logName = "shadow-boot-dsh", timeoutCap = 300000 } = {}) => {
		// 1.2.5 HS-05：安装类命令只允许用「总预算 - 收尾预留 - 启动最低预留」，不再把预算吃光。
		const left = beforeStartCap();
		if (left <= 0) {
			return { ok: false, code: null, signal: "timeout", timedOut: true, stdout: "", stderr: "", error: "预演预算已用尽（未留出引擎启动最低预留）" };
		}
		const budget = Math.max(1000, Math.min(timeoutCap, left));
		const env = childEnv();
		let captured;
		try {
			const spec = bin
				? { command: process.execPath, args: [bin.path, ...args], shell: false }
				: dshSpawnSpec(dshCmd, args, env);
			captured = await runProcess(deps.spawn, spec.command, spec.args, { env, cwd, shell: spec.shell, windowsVerbatimArguments: spec.windowsVerbatimArguments === true, timeoutMs: budget, captureDir: logsDir(), graceMs: deps.graceMs, ...(typeof deps.isAlive === "function" ? { isAlive: deps.isAlive } : {}) });
		} catch (error) {
			captured = { ok: false, code: null, signal: null, timedOut: false, spawnError: messageOf(error), error: messageOf(error), stdout: "", stderr: "" };
		}
		try {
			const body = "$ " + dshCmd + " " + args.join(" ") + "\nexit=" + String(captured.code)
				+ (captured.timedOut ? " (timeout)" : "") + "\n\n" + captured.stdout + captured.stderr;
			fsx.writeFileSync(join(logsDir(), logName + ".log"), body, "utf8");
		} catch {
			/* 日志写不进去不影响主流程 */
		}
		return captured;
	};

	// ── 宿主端口隔离（1.2.1）：装完后从补丁分层里找固定端口条目，和宿主冲突的禁掉再启动 ──
	// 只动隔离 profile 自己的 cordis.patch.yml；不碰真实 profile、不改插件包。
	const isolateHostPorts = async () => {
		const dump = await runDsh(["--profile", profile, "--dump-config"], { logName: "shadow-boot-" + profile + "-ports", timeoutCap: 60000 });
		const initCandidates = parseDumpPortEntries(initDumpText);
		if (!dump.ok) {
			const detail = firstLine(dump.stderr || dump.stdout || dump.error || "");
			if (initCandidates.length === 0) {
				return { detail: "宿主端口隔离跳过：dump-config 失败" + (detail ? "（" + detail + "）" : "") };
			}
		}
		// 1.2.5 HS-12：把 init dump 的候选并进来（模板里的固定端口插件同样要禁），
		// 并且 dump 失败时仍用 init dump 做兜底隔离，而不是直接放弃。
		const merged = new Map();
		for (const item of [...initCandidates, ...(dump.ok ? parseDumpPortEntries(dump.stdout) : [])]) {
			const key = item.id + "\u0000" + String(item.port);
			if (!merged.has(key)) merged.set(key, item);
		}
		const candidates = [...merged.values()].slice(0, PORT_ISOLATION_MAX_ENTRIES);
		if (candidates.length === 0) return { detail: "" };
		const conflicts = [];
		const uniquePorts = [...new Set(candidates.map((item) => item.port))];
		// 1.2.5 HS-04：候选端口并行探活，取代逐个 await（以前最多 50 次串行 connect，每次最长 500 ms）。
		const freeByPort = new Map();
		for (let i = 0; i < uniquePorts.length; i += PORT_SCAN_CONCURRENCY) {
			const batch = uniquePorts.slice(i, i + PORT_SCAN_CONCURRENCY);
			const results = await Promise.all(batch.map((candidatePort) => portIsFree(deps, candidatePort)));
			for (let j = 0; j < batch.length; j++) freeByPort.set(batch[j], results[j]);
		}
		for (const { id, port: candidatePort } of candidates) {
			// 保留端口（3080/3081/33080）与预演自己的端口一律禁：前者是用户正式环境，后者会挡住预演引擎
			let collides = RESERVED_PORTS.includes(candidatePort) || candidatePort === port;
			if (!collides) collides = !freeByPort.get(candidatePort);
			if (collides) conflicts.push({ id, port: candidatePort });
		}
		if (conflicts.length === 0) return { detail: "" };
		const patchPath = join(profileDir(), "cordis.patch.yml");
		try {
			const current = fsx.readFileSync(patchPath, "utf8");
			if (!/\[\s*\]\s*$/.test(current)) throw new Error("不是空数组");
			fsx.writeFileSync(patchPath, current.replace(/\[\s*\]\s*$/, renderPortIsolationPatch(conflicts)), "utf8");
		} catch (error) {
			return { detail: "宿主端口隔离未生效：" + messageOf(error) };
		}
		return { detail: "宿主端口隔离：已禁用 " + conflicts.map((item) => item.id + "(" + item.port + ")").join("、") };
	};

	// ── 引擎日志收集（stdout + stderr，只留尾部）──
	const appendEngineLog = (chunk) => {
		engineLog += String(chunk);
		if (engineLog.length > ENGINE_LOG_LIMIT) engineLog = engineLog.slice(-ENGINE_LOG_LIMIT);
	};
	// 受限环境里引擎 stdout 落在文件里（管道被拒时的退路）：轮询时把文件内容灌回内存
	const refreshEngineLog = () => {
		if (engineLogFile === null) return;
		// 1.2.5 HS-10：文件模式引擎日志按 offset 增量读（每 200ms 轮询只读新增字节），不再整文件重读。
		let fd = null;
		try {
			fd = openSync(engineLogFile, "r");
			const delta = readFileFromFd(fd, engineLogOffset);
			if (delta.length > 0) {
				engineLogOffset += Buffer.byteLength(delta, "utf8");
				engineLog = (engineLog + delta).slice(-ENGINE_LOG_LIMIT);
			}
		} catch {
			/* 文件还没写出来 */
		} finally {
			if (fd !== null) {
				try { closeSync(fd); } catch { /* 忽略 */ }
			}
		}
	};
	const engineLogTail = (maxChars = 600) => {
		const lines = engineLog.trim().split(/\r?\n/).filter((row) => row.trim() !== "");
		return redactUserPaths(tailText(lines.join("\n"), maxChars));
	};
	const tokenUrlOf = () => {
		const matched = /dsh web:\s*(https?:\/\/\S+)/.exec(engineLog);
		return matched ? matched[1].trim() : null;
	};

	// ── 停止：Windows 杀进程树；其它平台 SIGTERM；都要等端口真正释放 ──
	// 兜底：taskkill / SIGTERM 被环境拒绝（沙箱、杀软、受限令牌）时，用**自己持有的子进程句柄** SIGKILL。
	const stopEngineTree = async () => {
		const startedMark = now();
		if (engine === null) return { ok: true, detail: "引擎未启动（无需停止）" };
		const { child, pid } = engine;
		const parts = [];
		const aliveOf = () => {
			try { return deps.isPidAlive(pid) === true; } catch { return true; }
		};
		const waitPortFree = async (waitMs) => {
			// 1.2.5 HS-05：等待端口释放不得超过总预算（stop 用收尾段），避免超预算后还陪睡最多 20s。
			const until = Math.min(now() + waitMs, stopDeadlineAt);
			let free = await portIsFree(deps, port);
			while (!free && now() < until) {
				await sleep(Math.min(READY_POLL_MS, Math.max(0, until - now())));
				free = await portIsFree(deps, port);
			}
			return free;
		};
		let killOk = true;
		let needFallback = false;
		if (aliveOf()) {
			if (process.platform === "win32") {
				// 1.2.5 B-04：taskkill 也用最小环境（只需 SystemRoot/PATH/ComSpec，不把宿主凭据塞给子进程）。
		const killed = await runProcess(deps.spawn, "taskkill", ["/PID", String(pid), "/T", "/F"], { env: childEnv(), cwd, timeoutMs: 30000, captureDir: logsDir() });
				const output = firstLine(killed.stdout || killed.stderr || "");
				if (killed.ok) {
					parts.push("taskkill /PID " + pid + " /T /F → exit 0");
				} else if (!aliveOf()) {
					parts.push("taskkill /PID " + pid + " /T /F → 进程已自行退出");
				} else {
					parts.push("taskkill /PID " + pid + " /T /F → " + (killed.timedOut ? "超时" : "失败") + (output ? "：" + output : ""));
					needFallback = true;
				}
			} else {
				try {
					child.kill?.("SIGTERM");
					parts.push("SIGTERM → pid " + pid);
				} catch (error) {
					parts.push("SIGTERM 失败：" + messageOf(error));
					needFallback = true;
				}
			}
		} else {
			parts.push("pid " + pid + " 已不在（继续确认端口释放）");
		}
		// 等端口释放：进程退出与端口解绑之间有时间差
		let free = await waitPortFree(needFallback ? 0 : STOP_WAIT_MS);
		if (needFallback || !free) {
			let killedByUs = false;
			try { killedByUs = child.kill?.("SIGKILL") === true; } catch { killedByUs = false; }
			parts.push(killedByUs ? "SIGKILL（子进程句柄）→ pid " + pid : "SIGKILL 兜底失败（已无法结束 pid " + pid + "）");
			const until = Math.min(now() + 5000, stopDeadlineAt);
			while (aliveOf() && now() < until) await sleep(100);
			free = await waitPortFree(5000);
		}
		if (!free) {
			killOk = false;
			parts.push("端口 " + port + " 仍被占用");
		} else {
			parts.push("端口 " + port + " 已释放");
		}
		return { ok: killOk && free, ms: now() - startedMark, detail: parts.join("；") };
	};

	// ── 就绪轮询：日志里出现 token 入口 + 带 token 访问 / 有应答 ──
	const waitForReady = async (deadline) => {
		let token = null;
		let lastHttp = null;
		while (now() < deadline) {
			if (engineExit !== null) {
				refreshEngineLog();
				const how = engineExit.error ? engineExit.error : "exit " + String(engineExit.code) + (engineExit.signal ? " / " + engineExit.signal : "");
				// 端口写在插件代码里（配置层禁不掉）时预演仍会撞端口：给一句可行动的归因，不再只回显 stderr
				const clash = /EADDRINUSE/i.test(engineLog)
					? "（宿主端口冲突：插件的监听端口已被本机运行中的服务占用，且无法从配置层禁用——可在预演前手动关闭该插件）"
					: "";
				return { ok: false, reason: "预演引擎提前退出（" + how + "）" + clash + "：" + engineLogTail(600) };
			}
			refreshEngineLog();
			if (token === null) token = tokenUrlOf();
			if (token !== null) {
				try {
					const response = await deps.httpGet(token, { timeoutMs: Math.min(3000, Math.max(300, deadline - now())) });
					const status = Number(response?.status);
					if (status === 200) return { ok: true, status, via: "带 token 访问 / 返回 200" };
					if (status >= 300 && status < 400) return { ok: true, status, via: "带 token 访问 / 返回 " + status + "（需 cookie 再跳，按就绪处理）" };
					lastHttp = "HTTP " + String(status);
				} catch (error) {
					lastHttp = messageOf(error);
				}
			}
			const left = deadline - now();
			if (left <= 0) break;
			await sleep(Math.min(READY_POLL_MS, left));
		}
		refreshEngineLog();
		return {
			ok: false,
			reason: "预演引擎在预算内未就绪（端口 " + port + "；" + (token !== null ? "已解析到 token 入口" : "日志里没有 token 入口")
				+ "；最后一次 HTTP：" + (lastHttp ?? "无应答") + "）：" + engineLogTail(600)
		};
	};

	// ── 清理：只删本模块自己建的那个 profile 目录；keep 时保留 ──
	const cleanupProfile = async () => {
		if (!profileCreated) return { ok: true, leftovers: [], kept: false, detail: "未创建临时 profile（无需清理）" };
		const dir = profileDir();
		if (keep) {
			notify("cleanup", { kept: true, profileDir: dir });
			return { ok: true, leftovers: [], kept: true, detail: "已保留隔离目录（keep=true）：" + dir };
		}
		notify("cleanup", { profileDir: dir });
		const expected = join(dshHome, "profiles", profile);
		if (!samePath(dir, expected) || !insidePath(dir, join(dshHome, "profiles"))) {
			return { ok: false, leftovers: [dir], kept: false, detail: "拒绝删除非预期路径：" + dir };
		}
		try {
			// 1.2.5 HS-09：优先走异步删除（node_modules 几千个文件时别同步卡住宿主事件循环/3080 UI）；
			// 注入的假 fsx 没有 promises 时退回同步删除（测试兼容）。
			const asyncRm = fsx.promises && typeof fsx.promises.rm === "function" ? fsx.promises.rm : null;
			if (asyncRm !== null) {
				await asyncRm.call(fsx.promises, dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
			} else {
				fsx.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
			}
		} catch (error) {
			return { ok: false, leftovers: [dir], kept: false, detail: "删除临时 profile 失败：" + messageOf(error) + "（目录保留：" + dir + "）" };
		}
		let stillThere = false;
		try { stillThere = fsx.existsSync(dir) === true; } catch { stillThere = true; }
		if (stillThere) return { ok: false, leftovers: [dir], kept: false, detail: "临时 profile 仍存在：" + dir };
		return { ok: true, leftovers: [], kept: false, detail: "已清理临时 profile：" + dir };
	};

	const buildLogFile = () => {
		const rows = [
			"# drydock shadow boot " + new Date(now()).toISOString(),
			"spec: " + spec,
			"dshHome: " + dshHome,
			"store: " + storeDir,
			"fullEnv: " + String(fullDeps === null ? 0 : Object.keys(fullDeps).length),
			"profile: " + profile,
			"port: " + String(port ?? "?"),
			"ok: " + String(result.ok),
			"phase: " + result.phase,
			"reason: " + String(result.reason ?? ""),
			"",
			"## steps",
			...result.steps.map((step) => (step.ok ? "OK   " : "FAIL ") + step.phase + " (" + step.ms + "ms) " + String(step.detail ?? "")),
			"",
			"## engine log",
			engineLog
		];
		return redactUserPaths(rows.join("\n"));
	};

	// 收尾：任何路径都执行 —— 兜底停引擎、清目录、写日志、算总耗时
	const finalize = async () => {
		try {
			if (engine !== null && !engineStopped) {
				const fallbackMark = now();
				notify("stop", { fallback: true, pid: engine.pid, port });
				const stoppedNow = await stopEngineTree();
				engineStopped = stoppedNow.ok;
				record("stop", stoppedNow.ok, fallbackMark, "兜底停止：" + stoppedNow.detail);
				if (!stoppedNow.ok && result.ok) {
					result.ok = false;
					result.phase = "stop";
					result.reason = result.reason ?? "停止预演引擎失败：" + stoppedNow.detail;
				}
			}
			const cleanupMark = now();
			const cleanup = await cleanupProfile();
			result.cleanup = { ok: cleanup.ok, leftovers: cleanup.leftovers, kept: cleanup.kept === true };
			record("cleanup", cleanup.ok, cleanupMark, cleanup.detail);
			refreshEngineLog();
			result.logTail = redactUserPaths(tailText(engineLog, LOG_TAIL_LIMIT));
			if (homeReady) {
				const logFile = join(logsDir(), "shadow-boot-" + profile + ".log");
				try {
					fsx.writeFileSync(logFile, buildLogFile(), "utf8");
					result.logFile = logFile;
				} catch {
					/* 日志写不进去不影响结论 */
				}
			}
			result.ms = Math.max(0, Math.round(now() - startedAt));
			try { result.storeUsageBytes = measureShadowStoreUsage(storeDir, { nowMs: now() }).bytes; } catch { /* 统计失败不影响结论 */ }
			if (result.ok && cleanup.ok === false && cleanup.leftovers.length > 0) {
				result.reason = "预演通过，但清理有残留：" + cleanup.leftovers.join("，") + "（可手动删除，或用 keep=true 保留现场排查）";
			}
		} catch (error) {
			result.ok = false;
			result.reason = result.reason ?? "收尾失败：" + messageOf(error);
		} finally {
			// 1.2.5 HS-01：任何结束路径都释放本场预演预留的端口，避免后续预演被 ghost 占用挡住。
			if (port !== null) releaseInflightPorts([port]);
			// 引擎若仍活着（停止失败），把管道关掉，避免 CLI 挂在打开的 stdio 上
			if (engine !== null && !engineStopped) {
				for (const stream of [engine.child?.stdout, engine.child?.stderr]) {
					try { stream?.destroy?.(); } catch { /* 忽略 */ }
				}
			}
		}
		return result;
	};

	// ── 主流程（失败只 return，不抛）──
	const flow = async () => {
		// ① 准备：纯校验，不满足立即 ok:false
		let mark = now();
		enter("prepare", { dshHome, profile, spec });
		const realHome = realDshHome();
		if (samePath(dshHome, realHome) || insidePath(dshHome, realHome)) {
			result.reason = "dshHome 不能是 / 位于用户真实 ~/.dsh：" + dshHome + "（拒绝在正式环境上预演）";
			record("prepare", false, mark, result.reason);
			return;
		}
		if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(profile)) {
			result.reason = "临时 profile 名非法：" + profile;
			record("prepare", false, mark, result.reason);
			return;
		}
		if (SHIPPED_PROFILE_NAMES.has(profile.toLowerCase())) {
			result.reason = "临时 profile 名不能是 dsh 模板名（" + [...SHIPPED_PROFILE_NAMES].join("/") + "）：" + profile;
			record("prepare", false, mark, result.reason);
			return;
		}
		const specTarget = resolveSpecTarget(spec, fsx);
		if (!specTarget.ok) {
			result.reason = specTarget.reason;
			record("prepare", false, mark, result.reason);
			return;
		}
		spec = specTarget.spec;
		if (fullDeps === null) {
			result.spec = spec;
		} else {
			// 全环境预演：spec 只是展示标签（真正装的是 fullDeps 整份依赖集）
			spec = "full-env:" + String(Object.keys(fullDeps).length);
			result.spec = spec;
		}
		const picked = await pickPort({ portOption, portStart, deps, deadlineAt: workDeadlineAt });
		if (!picked.ok) {
			result.reason = picked.reason;
			record("prepare", false, mark, result.reason);
			return;
		}
		port = picked.port;
		result.port = port;
		// 建隔离目录（只在这里动盘；失败即中止）
		try {
			fsx.mkdirSync(join(dshHome, "profiles"), { recursive: true });
			fsx.mkdirSync(logsDir(), { recursive: true });
			// 1.2.5 B-04：隔离的 home/tmp/AppData/cwd 目录必须存在（子进程的 USERPROFILE/TEMP/cwd 指向它们）。
			for (const dir of [isolatedDirs.tmp, isolatedDirs.home, isolatedDirs.roaming, isolatedDirs.local, ...(cwdExplicit ? [] : [cwd])]) {
				fsx.mkdirSync(dir, { recursive: true });
			}
			homeReady = true;
			// 1.2.5 HS-08：顺手清掉宿主 logs 里过期的 shadow-boot-*.log（限 7 天 / 100 份），
			// 避免宿主日志只增不删；只动 shadow-boot- 前缀的 .log 文件。
			pruneShadowLogs(logsDir());
		} catch (error) {
			result.reason = "无法创建隔离目录 " + dshHome + "：" + messageOf(error);
			record("prepare", false, mark, result.reason);
			return;
		}
		// 同名临时 profile 已存在 → 拒绝（绝不删别人的目录）
		let profileExists = false;
		try { profileExists = fsx.existsSync(profileDir()) === true; } catch { profileExists = false; }
		if (profileExists) {
			result.reason = "临时 profile 已存在：" + profileDir() + "（请换 profile 名，或先手动清理）";
			record("prepare", false, mark, result.reason);
			return;
		}
		const binOverride = typeof options.dshBin === "string" ? options.dshBin : (typeof deps.dshBin === "string" ? deps.dshBin : null);
		if (binOverride !== null) {
			bin = /\.(c|m)?js$/i.test(binOverride) ? { path: resolve(binOverride), how: "显式指定" } : null;
		} else {
			bin = await resolveDshBinary();
		}
		// 1.3.0：把「用的是哪个 dsh」写进 prepare 步骤的 detail（用户要求：隔离预演要跟着本地已安装引擎走，不能悄悄用 0.2.2）。
		let dshVersionNote = "";
		if (bin !== null) {
			try {
				const dshPkg = JSON.parse(fsx.readFileSync(join(dirname(bin.path), "..", "package.json"), "utf8"));
				if (dshPkg && typeof dshPkg.version === "string" && dshPkg.version !== "") dshVersionNote = "；引擎 dsh " + dshPkg.version + "（" + bin.how + "）";
			} catch { /* 读不到版本不影响预演 */ }
		}
		record("prepare", true, mark, "隔离 DSH_HOME=" + dshHome + "，端口 " + port + "，profile=" + profile + dshVersionNote);

		// ② 安装：建 web 模板 profile + 装 spec
		enter("install", { spec, profile, fullEnv: fullDeps === null ? null : Object.keys(fullDeps).length });
		mark = now();
		const init = await runDsh(["--profile", profile, "--from-default-profile", "web", "--dump-config"], { logName: "shadow-boot-" + profile + "-init" });
		if (!init.ok) {
			result.reason = "初始化临时 web 模板 profile 失败（" + (init.timedOut ? "超时" : "退出码 " + String(init.code)) + "）："
				+ failureDetail(init.stderr || init.stdout || init.error || "");
			record("install", false, mark, result.reason);
			return;
		}
		profileCreated = true;
		initDumpText = init.stdout || "";
		// 1.3.0：把源 profile 的 compatibility.json 抄进临时 profile（只读源、只写临时目录；不复制 cordis.patch/凭据）。
		// 格式 = { "<包名>@<精确版本>": ["<精确 DSH 版本>", ...] }（DSH 0.3 的 dsh-app-boot 定义）。
		if (compatibilityFrom !== null) {
			try {
				const compatSource = join(compatibilityFrom, "compatibility.json");
				if (fsx.existsSync(compatSource)) {
					const compatText = fsx.readFileSync(compatSource, "utf8");
					const compatParsed = JSON.parse(compatText);
					if (compatParsed !== null && typeof compatParsed === "object" && !Array.isArray(compatParsed)) {
						fsx.writeFileSync(join(profileDir(), "compatibility.json"), compatText, "utf8");
						record("prepare", true, now(), `已复制源 profile 的 compatibility.json 兼容豁免（${Object.keys(compatParsed).length} 条，0.3 安装门禁）`);
					} else {
						record("prepare", false, now(), "源 profile 的 compatibility.json 不是对象，未复制（不影响其余步骤）");
					}
				}
			} catch (error) {
				record("prepare", false, now(), "复制 compatibility.json 失败（不影响预演其余步骤）：" + messageOf(error));
			}
		}
		// 1.1.7：全环境预演 —— 一次装完整份依赖集（不是只装待更新的包）。命令行按 PLUGIN_ADD_BATCH_SIZE（120）个一批分块，
		// 任何一批失败即整体失败（原因里带原始输出）；1.2.5 HS-02：60 → 120，200 包 profile 从 4 次 spawn 降到 2 次。
		const fullSpecs = fullDeps === null ? null : Object.entries(fullDeps).map(([name, version]) => specOfFullDep(name, version));
		if (fullSpecs !== null) {
			const chunkSize = PLUGIN_ADD_BATCH_SIZE;
			let installedCount = 0;
			let batchCount = 0;
			for (let i = 0; i < fullSpecs.length; i += chunkSize) {
				const chunk = fullSpecs.slice(i, i + chunkSize);
				const added = await runDsh(["plugin", "--profile", profile, "add", ...chunk, ...isolatedPnpmInstallFlags], { logName: "shadow-boot-" + profile + "-full-add-" + (Math.floor(i / chunkSize) + 1), timeoutCap: 600000 });
				if (!added.ok) {
					const detail = failureDetail(added.stderr || added.stdout || added.error || "");
					result.reason = "全环境预演安装失败（第 " + (Math.floor(i / chunkSize) + 1) + " 批，共 " + fullSpecs.length + " 个包，本批 " + chunk.length + " 个，"
						+ (added.timedOut ? "超时" : "退出码 " + String(added.code)) + "）：" + detail + installFailureHint(detail);
					record("install", false, mark, result.reason);
					return;
				}
				installedCount += chunk.length;
				batchCount++;
			}
			result.batches = batchCount;
			const isolation = await isolateHostPorts();
			record("install", true, mark, "全环境预演已装入 " + installedCount + " 个包（" + batchCount + " 批；整份 profile 依赖集，含未更新插件；隔离 pnpm store：" + storeDir + "）" + (isolation.detail ? "；" + isolation.detail : ""));
		} else if (specs !== null) {
			// 组合预演（1.1.6）：同一隔离 profile 装完所有 spec，任一个失败即整体失败。
			// 1.2.5 HS-05：先一次性预解析全部 spec（避免第 N 个失败时前 N-1 个已安装的浪费），
			// 再按 PLUGIN_ADD_BATCH_SIZE（120）合并成一次 `dsh plugin add`；以前逐个 add（20 包 = 20 次 CLI + 20 次整图解析）。
			const installed = [];
			const resolved = [];
			for (let i = 0; i < specs.length; i += 1) {
				const target = resolveSpecTarget(specs[i], fsx);
				if (!target.ok) {
					result.reason = target.reason;
					record("install", false, mark, result.reason);
					return;
				}
				specs[i] = target.spec;
				resolved.push(target.spec);
			}
			for (let offset = 0; offset < resolved.length; offset += PLUGIN_ADD_BATCH_SIZE) {
				const chunk = resolved.slice(offset, offset + PLUGIN_ADD_BATCH_SIZE);
				const added = await runDsh(["plugin", "--profile", profile, "add", ...chunk, ...isolatedPnpmInstallFlags], { logName: "shadow-boot-" + profile + "-add-" + (Math.floor(offset / PLUGIN_ADD_BATCH_SIZE) + 1), timeoutCap: 600000 });
				if (!added.ok) {
					const detail = failureDetail(added.stderr || added.stdout || added.error || "");
					result.reason = "组合预演安装失败（第 " + (Math.floor(offset / PLUGIN_ADD_BATCH_SIZE) + 1) + " 批：" + chunk.join("、") + "，"
						+ (added.timedOut ? "超时" : "退出码 " + String(added.code)) + "）：" + detail + installFailureHint(detail);
					record("install", false, mark, result.reason);
					return;
				}
				installed.push(...chunk);
			}
			result.batches = Math.max(1, Math.ceil(resolved.length / PLUGIN_ADD_BATCH_SIZE));
			const isolation = await isolateHostPorts();
			record("install", true, mark, "组合预演已装入 " + installed.length + " 个包（" + result.batches + " 批）：" + installed.join("、") + (isolation.detail ? "；" + isolation.detail : ""));
		} else {
			const added = await runDsh(["plugin", "--profile", profile, "add", spec, ...isolatedPnpmInstallFlags], { logName: "shadow-boot-" + profile + "-add" });
			if (!added.ok) {
				const detail = failureDetail(added.stderr || added.stdout || added.error || "");
				result.reason = "安装 " + spec + " 失败（" + (added.timedOut ? "超时" : "退出码 " + String(added.code)) + "）："
					+ detail + installFailureHint(detail);
				record("install", false, mark, result.reason);
				return;
			}
			const isolation = await isolateHostPorts();
			record("install", true, mark, "已装入 " + spec + "（临时 profile：" + profileDir() + "；隔离 pnpm store：" + storeDir + "）" + (isolation.detail ? "；" + isolation.detail : ""));
		}

		// ②.5 卸载预演（1.3.2）：隔离 profile 已完成安装（或裸模板）后，移除目标包并核对卸载后置条件。
		// 只动隔离目录；不写真实 profile、不杀当前引擎。失败即 ok:false（如实给出失败项）。
		if (removePackages.length > 0) {
			enter("uninstall", { packages: removePackages });
			mark = now();
			// 清单里是否真的装着目标（隔离模板也可能不带它）；没装的直接失败，不假称通过
			let isoManifest = null;
			try {
				isoManifest = JSON.parse(fsx.readFileSync(join(profileDir(), "package.json"), "utf8"));
			} catch { isoManifest = null; }
			const isoDeps = isoManifest?.dependencies ?? {};
			const missing = removePackages.filter((name) => isoDeps[name] === undefined);
			if (missing.length > 0) {
				result.reason = "卸载预演失败：隔离 profile 没有这些依赖，无法验证卸载（" + missing.join("、") + "）";
				record("uninstall", false, mark, result.reason);
				return;
			}
			// 基线 verify 问题（隔离 profile 里安装阶段可能已有问题，不算卸载引入的）
			let baselineNames = [];
			try {
				const { verifyProfile } = await import("./preflight.mjs");
				baselineNames = (verifyProfile(profileDir())?.issues ?? []).map((issue) => issue.name);
			} catch { baselineNames = []; }
			const removed = await runDsh(["plugin", "--profile", profile, "remove", ...removePackages, ...isolatedPnpmFlags], { logName: "shadow-boot-" + profile + "-remove" });
			if (!removed.ok) {
				const detail = failureDetail(removed.stderr || removed.stdout || removed.error || "");
				result.reason = "卸载预演失败（隔离 pnpm remove " + (removed.timedOut ? "超时" : "退出码 " + String(removed.code)) + "）：" + detail;
				record("uninstall", false, mark, result.reason);
				return;
			}
			// 与真实卸载（lib/index.js uninstallOne）同口径：pnpm remove 之后从清单的 dependencies 与
			// dsh.profile.bundles 摘除目标、清理管理器自己写的 patch 行（只动隔离 profile）。
			let afterManifest = null;
			try {
				afterManifest = JSON.parse(fsx.readFileSync(join(profileDir(), "package.json"), "utf8"));
			} catch { afterManifest = null; }
			if (afterManifest !== null) {
				let changed = false;
				const bundles = afterManifest?.dsh?.profile?.bundles ?? [];
				const nextBundles = bundles.filter((b) => !removePackages.includes(b));
				if (nextBundles.length !== bundles.length) {
					afterManifest.dsh = { ...(afterManifest.dsh ?? {}), profile: { ...(afterManifest.dsh?.profile ?? {}), bundles: nextBundles } };
					changed = true;
				}
				for (const name of removePackages) {
					if (afterManifest.dependencies?.[name] !== undefined) {
						delete afterManifest.dependencies[name];
						changed = true;
					}
				}
				if (changed) try { fsx.writeFileSync(join(profileDir(), "package.json"), JSON.stringify(afterManifest, null, 2) + "\n", "utf8"); } catch { /* 写失败由下面后置条件判失败 */ }
			}
			try {
				const { removePatchEntriesFor } = await import("./patch-clean.mjs");
				for (const name of removePackages) removePatchEntriesFor(profileDir(), name);
			} catch { /* patch 清理失败由下面后置条件给出提示/失败 */ }
			// 重新读取最终清单再核对
			try {
				afterManifest = JSON.parse(fsx.readFileSync(join(profileDir(), "package.json"), "utf8"));
			} catch { afterManifest = null; }
			const failures = [];
			if (afterManifest === null) failures.push("卸载后隔离 package.json 无法解析");
			else {
				for (const name of removePackages) {
					if (afterManifest.dependencies?.[name] !== undefined) failures.push(`${name} 仍在依赖清单`);
					if ((afterManifest.dsh?.profile?.bundles ?? []).includes(name)) failures.push(`${name} 仍在 dsh.profile.bundles`);
				}
			}
			// 目标包目录是否真的没了（pnpm remove 后应不存在；目录不存在才算移除成功）
			for (const name of removePackages) {
				let stillThere = false;
				try { stillThere = fsx.existsSync(join(profileDir(), "node_modules", name)) === true; } catch { stillThere = true; }
				if (stillThere) failures.push(`${name} 目录仍在 node_modules`);
			}
			// 卸载后置条件 + 新增 verify 问题（用与真实卸载同一套判定）
			let outcome = { ok: true, warnings: [], failures: [] };
			try {
				const uninstallTools = await import("./uninstall-verify.mjs");
				for (const name of removePackages) {
					const one = uninstallTools.evaluateUninstall({ profileDir: profileDir(), packageName: name, baselineIssueNames: baselineNames });
					outcome = { ok: outcome.ok && one.ok, warnings: [...outcome.warnings, ...one.warnings], failures: [...outcome.failures, ...one.failures] };
				}
				for (const fail of outcome.failures) failures.push(fail.label ? `${fail.label}：${fail.detail}` : String(fail.detail ?? fail));
				result.warnings = outcome.warnings.map((item) => item.label ? `${item.label}：${item.detail}` : String(item.detail ?? item));
			} catch (error) {
				failures.push("卸载后置条件校验异常：" + messageOf(error));
			}
			if (failures.length > 0) {
				result.reason = "卸载预演失败：" + failures.join("；");
				record("uninstall", false, mark, result.reason);
				return;
			}
			record("uninstall", true, mark, "已在隔离 profile 移除 " + removePackages.join("、") + " 并通过卸载后置条件（" + (outcome.warnings.length > 0 ? `提示 ${outcome.warnings.length} 条：${outcome.warnings.map((w) => w.label ?? w.detail).join("；")}；` : "") + "依赖/ bundles/ patch/ 目录 均无残留）");
		}

		// ③ 启动：--no-open；stdout/stderr 优先走管道，管道被拒（沙箱 / 受限终端）就转文件 fd
		enter("start", { port, pid: null });
		mark = now();
		const startLeft = workDeadlineAt - now();
		if (startLeft < minStartMs / 2) {
			// 1.2.5 HS-05：只剩不到最低启动预留时不再拉起引擎，直接以「预算不足」结束（省一轮必败的启动+停止）。
			result.reason = "预算不足：安装阶段用尽，未留出引擎启动时间（剩余 " + Math.max(0, Math.round(startLeft)) + "ms，最低预留 "
				+ minStartMs + "ms；可调高 timeoutMs 或减少依赖）";
			record("start", false, mark, result.reason);
			return;
		}
		const engineArgs = ["--profile", profile, "--port", String(port), "--no-open"];
		// 1.2.5 B-04/B-05：最小环境白名单 + 绝不 shell:true（win32 经 cmd.exe 时逐参数引用）。
		const engineEnv = childEnv();
		const baseSpawnOptions = { env: engineEnv, cwd, detached: true, windowsHide: true };
		const launch = (stdio) => {
			if (bin) return deps.spawn(process.execPath, [bin.path, ...engineArgs], { ...baseSpawnOptions, stdio });
			const spec = dshSpawnSpec(dshCmd, engineArgs, engineEnv);
			return deps.spawn(spec.command, spec.args, { ...baseSpawnOptions, stdio, shell: spec.shell, windowsVerbatimArguments: spec.windowsVerbatimArguments === true });
		};
		// 引擎的 exit/error 可能在启动后的 150ms 观察窗口内就发生：必须**立刻**挂监听，
		// 不能等 waitForReady（否则窗口内的快速失败会被当成"预算内未就绪"，原因也不准）
		const watchEngineExit = (value) => {
			if (!value || typeof value.once !== "function") return;
			value.once("exit", (code, signal) => { if (engineExit === null) engineExit = { code, signal }; });
			value.once("error", (error) => { if (engineExit === null) engineExit = { code: null, signal: null, error: messageOf(error) }; });
		};
		let child = null;
		let spawnError = null;
		try {
			child = launch(["ignore", "pipe", "pipe"]);
			watchEngineExit(child);
		} catch (error) {
			spawnError = messageOf(error);
			child = null;
		}
		if (child !== null) {
			// 立刻接上管道：别在下面的 150ms 观察窗口里丢掉引擎第一行的 token 入口
			for (const stream of [child.stdout, child.stderr]) {
				if (stream && typeof stream.on === "function") stream.on("data", appendEngineLog);
			}
			// spawn 失败（EPERM/ENOENT）是异步 error 事件：等一小会儿再决定是否换文件模式
			await new Promise((done) => {
				let settled = false;
				const finish = () => {
					if (settled) return;
					settled = true;
					done();
				};
				child.once?.("error", (error) => {
					spawnError = messageOf(error);
					finish();
				});
				setTimeout(finish, 150);
			});
			if (spawnError !== null) {
				try { child.kill?.(); } catch { /* 忽略 */ }
				child = null;
			}
		}
		if (child === null && spawnError !== null) {
			// 管道被拒 → stdout/stderr 落隔离目录里的文件，就绪轮询改读文件
			engineLogFile = join(logsDir(), "shadow-boot-" + profile + "-engine.log");
			try {
				const fd = openSync(engineLogFile, "w");
				try {
					engineExit = null;
					child = launch(["ignore", fd, fd]);
					watchEngineExit(child);
				} finally {
					closeSync(fd);
				}
				spawnError = null;
			} catch (error) {
				spawnError = messageOf(error);
				child = null;
			}
		}
		if (child === null) {
			result.reason = "无法启动预演引擎：" + (spawnError ?? "子进程未创建");
			record("start", false, mark, result.reason);
			return;
		}
		if (!Number.isInteger(child.pid) || child.pid <= 0) {
			result.reason = "无法启动预演引擎：子进程没有有效 pid";
			record("start", false, mark, result.reason);
			return;
		}
		engine = { child, pid: child.pid };
		try { child.unref?.(); } catch { /* 忽略 */ }
		const ready = await waitForReady(workDeadlineAt);
		if (!ready.ok) {
			result.reason = ready.reason;
			record("start", false, mark, result.reason);
			return;
		}
		record("start", true, mark, "引擎已拉起并就绪（pid " + child.pid + "）");
		enter("ready", { port, status: ready.status });
		mark = now();
		record("ready", true, mark, ready.via + "（" + redactUserPaths(engineLogTail(120)) + "）");

		// ④ 停止：确保端口释放
		enter("stop", { pid: child.pid, port });
		mark = now();
		const stopped = await stopEngineTree();
		engineStopped = stopped.ok;
		record("stop", stopped.ok, mark, stopped.detail);
		if (!stopped.ok) {
			result.reason = "停止预演引擎失败：" + stopped.detail;
			return;
		}
		result.ok = true;
		result.phase = "done";
	};

	try {
		await flow();
	} catch (error) {
		result.ok = false;
		result.reason = result.reason ?? "预演过程中未预期错误：" + messageOf(error);
		record(result.phase === "done" ? "start" : result.phase, false, now(), result.reason);
	}
	return await finalize();
}

/**
 * 结果 → 一句话摘要（CLI 与 host / 客户端共用，避免两处文案漂移）。
 * @param {object} result runShadowBoot 的返回值
 * @returns {{ok:boolean, text:string, note:string|null}}
 */
export function summarizeShadowBoot(result) {
	const value = result && typeof result === "object" ? result : {};
	const seconds = ((Number(value.ms) || 0) / 1000).toFixed(1);
	if (value.ok === true) {
		const kept = value.cleanup && value.cleanup.kept === true;
		const where = kept ? "隔离目录已保留：" + join(String(value.dshHome ?? ""), "profiles", String(value.profile ?? "")) : "隔离目录已清理";
		return {
			ok: true,
			text: "预演：通过（" + seconds + "s，端口 " + String(value.port ?? "?") + "，" + where + "）",
			note: typeof value.reason === "string" && value.reason !== "" ? value.reason : null
		};
	}
	const phase = SHADOW_PHASE_LABELS[value.phase] ?? String(value.phase ?? "未知");
	return { ok: false, text: "预演：失败（阶段=" + phase + "，原因=" + String(value.reason ?? "未知") + "）", note: null };
}
