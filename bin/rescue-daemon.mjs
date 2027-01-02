#!/usr/bin/env node
/**
 * rescue-daemon.mjs — 独立救援守护服务（不依赖 DSH 主进程）。
 *
 * 用途：主引擎启动失败时，/rescue 救援页（由主引擎 webServer 注册）会随之瘫痪。
 * 本守护进程独立于 DSH 主进程运行在备用端口（**默认 3082**），提供：
 *   GET  /              → 自包含中文救援页（诊断/修复/启动/重启）
 *   GET  /api/verify    → verifyProfile()（standalone 自检）
 *   POST /api/fix       → fixProfile()（隔离坏 bundle / 恢复损坏补丁）
 *   POST /api/start     → 拉起 `dsh web`（detached，日志+PID 文件）
 *   POST /api/stop      → 按 PID 结束引擎（多重校验；拒绝时可用 {"force":true} 强制）
 *   GET  /api/status    → { app, engineUp, port, pid, ... }（app 字段供身份校验）
 *
 * v1.0.4（攻击测试残留收口）：
 *  - 请求入口加 Host 白名单（`127.0.0.1:<port>` / `localhost:<port>` / `[::1]:<port>`，
 *    大小写不敏感、必须带端口；不匹配 → 421 JSON），放在路由之前（防 DNS rebinding）。
 *  - 所有响应（页面 / API / 421 / 写接口 401/403）统一附加安全头（CSP / XFO / nosniff / Referrer）。
 *  - 既有 Origin + 一次性令牌写接口判定保持不变。
 *
 * v0.9.1（审计③ R7 端口分工 + L11 写接口防护）：
 *  - **默认端口 3081 → 3082**：3081 由 `bin/open-boot.mjs` 独家占用（唯一网页入口，且它已内建
 *    完整救援能力：`/rescue` 页面 + `/rescue/api/*`）。本守护退化为**独立备份入口**，
 *    启动时打印迁移提示；两者可同时运行、互不占用，端口被占仍明确报错退出（不静默漂移）。
 *  - 写接口（POST /api/fix|start|stop）加 Origin + 一次性令牌（`<meta name="dsh-pm-token">` +
 *    `X-DSH-PM-Token`），`/api/start` 另加单飞（并发第二个 → 409）。读取接口不加防护。
 *  - `handleApi(pathname, method, req, res, url, ctx)`：ctx 显式传 profile/dsh/cwd/port/flight，
 *    因此 open-boot 可以把它挂到 `/rescue/api/*` 前缀下复用（不再依赖模块级 args）。
 *
 * v0.9.0-2（审计③ 修复 L2/L4/L5）：
 *  - 引擎健康判定 = **HTTP 握手 + dsh 身份指纹**（裸 TCP 不算就绪）；
 *    端口被非 dsh 进程占用时明确报错，不做"假健康"。
 *  - `/api/stop` 先做多重校验（pid 存活 / 进程镜像 / 端口占用者一致），校验不过一律拒绝，
 *    页面会提示并允许显式"强制停止"，避免 PID 复用误杀无关进程树。
 *  - 端口被占用时**直接报错退出**（旧行为是静默 +1，会让救援页落到意料之外的端口）。
 *  - 显式使用稳定 cwd + 崩溃/心跳日志（rescue-daemon-server.log）。
 *
 * 用法：node bin/rescue-daemon.mjs [--profile <dir>] [--port <n>] [--dsh <cmd>] [--cwd <dir>] [--help]
 *   默认 profile: ~/.dsh/profiles/web；默认端口 3082。
 * 零新依赖：node:http / node:net / node:fs / node:path / node:os / node:child_process + yaml（项目已有）。
 */
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { basename, isAbsolute, join, parse, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { verifyProfile, fixProfile, isolateFailedEntries } from "../lib/preflight.mjs";
import { detectBackupCapability } from "../lib/backup-detect.mjs";
// 桌面版（profiles/desktop）控制台安全策略：引擎由桌面应用托管 + 持锁禁写（与 3081 同源）。
import { desktopConsoleStatus, engineManagementBlock, isDesktopLocked, profileWriteBlock } from "../lib/desktop-console.mjs";
// 1.3.1（P2/P3）：INI 策略门禁与端口配置（env / --port 仍优先）。
import {configuredPort, consolePolicy} from "../lib/dd13-runtime.mjs";
import { entryUrlOf, launcherPortFromEnv, rescuePortFromEnv } from "../lib/ports.mjs";
import {
	ENGINE_PORT, RESCUE_APP, chdirStable, corsPreflightResponse, corsResponseHeaders, createSingleFlight, engineHealth, guardWriteRequest, isAlive,
	launcherHealth, newApiToken, portOwner, probe, readPidInfo, startEngineWithQuarantine, stopEngine, validatePortValue,
	writeOriginPolicyFromEnv
} from "../lib/enginectl.mjs";

const SELF = fileURLToPath(import.meta.url);
const PROFILE_DEFAULT = join(homedir(), ".dsh", "profiles", "web");
const SERVER_LOG = "rescue-daemon-server.log";
/**
 * 救援入口安全响应头（1.2.5 A-02 收口）。
 *
 * 3082 是独立进程，不导入插件模块（也不应依赖 @deepseek-ai/* 运行时依赖），因此在本地定义；
 * 引擎侧 lib/index.js 的 RESCUE_SECURITY_HEADERS 是另一份副本（不在 3082 进程范围内）。
 *  - HTML 页面：每请求随机 nonce，HTTP 头 CSP 与页面 `<meta>` CSP 为**同一策略**
 *    （`script-src 'nonce-...'`，不再有 `'unsafe-inline'`）；页面脚本只用内联块 + nonce，
 *    没有任何 onclick 属性（D-01：统一 textContent + addEventListener）。
 *  - 非 HTML 响应（API JSON / 421 / 401 / 403 / 204）：静态严格 CSP（脚本/样式/连接全禁）。
 *  - XFO / nosniff / Referrer-Policy 同引擎侧救援路由。
 */
const RESCUE_BASE_HEADERS = Object.freeze({
	"x-frame-options": "DENY",
	"x-content-type-options": "nosniff",
	"referrer-policy": "no-referrer"
});
/** 非 HTML 响应的静态 CSP（不给脚本/样式/连接任何来源）。 */
const RESCUE_API_CSP = "default-src 'none'; script-src 'none'; style-src 'none'; img-src 'none'; connect-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
/** HTML 救援页 CSP（HTTP 头与 `<meta>` 共用；nonce 每请求随机）。 */
function rescuePageCsp(nonce) {
	return `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; require-trusted-types-for 'script'`;
}
/** 把安全头预设到响应上；Node 会在后续 writeHead 时合并（writeHead 同名头优先）。 */
function applySecurityHeaders(res, csp = RESCUE_API_CSP) {
	res.setHeader("content-security-policy", csp);
	for (const [name, value] of Object.entries(RESCUE_BASE_HEADERS)) res.setHeader(name, value);
}
/**
 * Host 白名单：只接受回环地址 + **本守护端口**，大小写不敏感、必须带端口。
 * 覆盖 `127.0.0.1:<port>` / `localhost:<port>` / `[::1]:<port>`；
 * 其余（含无端口、外部域名、DNS rebinding 形式）一律 421。
 */
function isAllowedHost(hostHeader, port) {
	if (typeof hostHeader !== "string") return false;
	const value = hostHeader.trim().toLowerCase();
	const expected = String(port);
	return value === `127.0.0.1:${expected}` || value === `localhost:${expected}` || value === `[::1]:${expected}`;
}
/**
 * v0.9.1：3081 归 open-boot（唯一网页入口），本守护退到 3082。
 * 端口可用 `DSH_RESCUE_PORT` 覆盖（默认 3082）；`--port` 优先。
 */
const PORT_DEFAULT = rescuePortFromEnv();

// ---------------------------------------------------------------- drydock 品牌内联素材
// 素材源：docs/images/logo-mark.svg（主题自适应 mark）/ docs/images/logo.svg（徽章）。
// 三个页面（启动页 / /plugins / /rescue）与 open-boot import 本文件时共用同一套内联 SVG 常量：
// 鲸形与货箱全部 currentColor（内联进页面时跟随文字色，深浅主题自适应；眼睛是路径镂空）；
// favicon 用徽章版（蓝底白鲸货箱）——currentColor 在 favicon 里会解析成黑色，不可用于 favicon。
const DRYDOCK_LOGO_PATH = `M23.748 4.651c-.254-.124-.364.113-.512.233-.051.04-.094.09-.137.137-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.155-.708-.311-.955-.65-.172-.24-.219-.509-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.094.172.187.129.323-.082.28-.18.553-.266.833-.055.179-.137.218-.328.14a5.5 5.5 0 0 1-1.737-1.179c-.857-.828-1.631-1.743-2.597-2.46a12 12 0 0 0-.689-.47c-.985-.957.13-1.743.387-1.836.27-.098.094-.433-.778-.428-.872.003-1.67.295-2.687.685a3 3 0 0 1-.465.136 9.6 9.6 0 0 0-2.883-.101c-1.885.21-3.39 1.1-4.497 2.622C.082 8.776-.231 10.854.152 13.02c.403 2.284 1.568 4.175 3.36 5.653 1.857 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.132-.284 4.994-1.86.47.234.962.328 1.78.398.629.058 1.235-.031 1.705-.129.735-.155.684-.836.418-.961-2.155-1.004-1.682-.595-2.112-.926 1.095-1.295 2.768-3.598 3.284-6.733.05-.346.115-.834.108-1.114-.004-.171.035-.238.23-.257a4.2 4.2 0 0 0 1.545-.475c1.397-.763 1.96-2.016 2.093-3.517.02-.23-.004-.467-.247-.588M11.58 18.168c-2.088-1.642-3.101-2.183-3.52-2.16-.39.024-.32.472-.234.763.09.288.207.487.371.74.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.168-1.361-.801-2.5-1.86-3.301-3.306-.775-1.393-1.225-2.888-1.299-4.482-.02-.385.094-.522.477-.592a4.7 4.7 0 0 1 1.53-.038c2.131.311 3.946 1.264 5.467 2.774.868.86 1.525 1.887 2.202 2.89.72 1.066 1.494 2.082 2.48 2.915.348.291.626.513.892.677-.802.09-2.14.109-3.055-.615zm1.001-6.44a.306.306 0 0 1 .415-.287.3.3 0 0 1 .113.074.3.3 0 0 1 .086.214c0 .17-.136.307-.308.307a.303.303 0 0 1-.306-.307m3.11 1.596c-.2.081-.4.151-.591.16a1.25 1.25 0 0 1-.798-.254c-.274-.23-.47-.358-.551-.758a1.7 1.7 0 0 1 .015-.588c.07-.327-.007-.537-.238-.727-.188-.156-.426-.199-.689-.199a.6.6 0 0 1-.254-.078.253.253 0 0 1-.114-.358 1 1 0 0 1 .192-.21c.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.392.451.462.576.685.915.176.264.336.536.446.848.066.194-.02.353-.25.45`;
/** 主题自适应 mark（内联 SVG，全 currentColor，尺寸可指定，默认 20px）。 */
const drydockLogoMarkSvg = (size = 20) => `<svg class="drydock-logo-mark" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="${size}" height="${size}" fill="currentColor" role="img" aria-label="drydock logo" style="flex:none;vertical-align:-.15em"><g transform="translate(9.5,14) scale(1.85)"><path d="${DRYDOCK_LOGO_PATH}"/></g><g><rect x="19" y="16.5" width="6.2" height="5.5" rx="0.5"/><rect x="26.4" y="16.5" width="6.2" height="5.5" rx="0.5"/><rect x="19" y="9.8" width="6.2" height="5.5" rx="0.5"/></g></svg>`;
/** 徽章版（#4D6BFE 圆角方底 + 白鲸货箱），专供 favicon：currentColor 在 favicon 里会解析成黑色。 */
const DRYDOCK_FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect x="1" y="1" width="62" height="62" rx="15" fill="#4D6BFE"/><g transform="translate(9.5,14) scale(1.85)" fill="#FFFFFF"><path d="${DRYDOCK_LOGO_PATH}"/></g><g fill="#FFFFFF"><rect x="19" y="16.5" width="6.2" height="5.5" rx="0.5"/><rect x="26.4" y="16.5" width="6.2" height="5.5" rx="0.5"/><rect x="19" y="9.8" width="6.2" height="5.5" rx="0.5"/></g></svg>`;
/** data: URI favicon <link>，注入各页面 <head>。 */
const DRYDOCK_FAVICON_LINK = `<link class="drydock-logo-favicon" rel="icon" type="image/svg+xml" href="data:image/svg+xml,${encodeURIComponent(DRYDOCK_FAVICON_SVG)}">`;

const HELP_TEXT = `DSH 独立救援守护（默认 3082 = 备用救援入口）

用法：
  node bin/rescue-daemon.mjs [选项]

选项：
  --profile <dir>   profile 目录（默认 ~/.dsh/profiles/web）
  --port <n>        监听端口（默认 3082；被其他进程占用时直接报错退出，不漂移）
                    也可用环境变量 DSH_RESCUE_PORT 覆盖（--port 优先）
  --dsh <cmd>       启动引擎的命令（默认 dsh；含空格的路径也可用）
  --cwd <dir>       引擎/守护工作目录（默认用户主目录）
  --help            显示本帮助

备份恢复脚本信任（C-03，仅本机 CLI；不启动服务）：
  --trust-backup <dir>    人工确认后 pin <dir>/rescue.mjs 的 SHA-256 进 <profile>/.drydock/backup-trust.json
  --untrust-backup <dir>  移除该备份目录的 pin
  --list-backup-trust     列出已 pin 的备份恢复脚本
  说明：救援页「运行备份里的恢复程序」只执行已 pin 且哈希完全一致、非符号链接的 <dir>/rescue.mjs；
  哈希不符/未 pin/.bat 一律拒绝。脚本内容变化后哈希失效，需重新在终端确认并 --trust-backup。
  本守护不通过任何 HTTP 接口写入信任，避免一键自我授权。

环境变量：
  DSH_DRYDOCK_ALLOW_DESKTOP_ORIGIN=1  允许桌面版页面来源 dsh-app://app 的写请求（默认关；网页版不要开）
  DSH_DRYDOCK_DESKTOP_TOKEN=<48hex>   桌面版令牌（宿主用 mintDesktopToken() 生成，同时交给本服务与桌面页面）
  DSH_DRYDOCK_ALLOW_NULL_ORIGIN=1     桌面页面确实发 Origin: null 时再开（需同时开上面第一项；只认桌面令牌）

端口分工（v0.9.1 起）：
  3080 = dsh 引擎；3081 = open-boot（唯一网页入口，已含 /rescue 页面 + /rescue/api/* 完整救援能力）；
  3082 = 本守护（独立备份入口）。浏览器主页/桌面快捷方式请指向 3081。
  以上端口均可覆盖：DSH_ENGINE_PORT / DSH_LAUNCHER_PORT / DSH_RESCUE_PORT。

页面按钮：启动引擎并打开主界面 / 运行检查 / 修复引擎配置 / 状态 / 停止引擎（带校验，可强制）

写接口防护：POST /api/fix|start|stop 需要同源 Origin + 一次性令牌（页面会自动带上）；
桌面版（1.1.0）页面来源是 dsh-app://app，需显式 DSH_DRYDOCK_ALLOW_DESKTOP_ORIGIN=1 才放行（令牌照旧校验）。
CORS 预检（1.1.0 M6）：桌面页带 X-DSH-PM-Token 跨源 fetch 时浏览器先发 OPTIONS —— 本守护直接应答
  204 + Access-Control-Allow-Origin/Methods/Headers/Max-Age（只回显被允许的那个 Origin，绝不 *）；
  来源不被允许的 OPTIONS → 403 且不回任何 Allow 头；预检排在令牌校验之前（规范要求，预检不带令牌）。
读取接口 GET /api/status|verify 保持开放，供本地工具探测。
`;

function parseArgs(argv) {
	const args = {
		profile: PROFILE_DEFAULT, port: rescuePortFromEnv(), dsh: "dsh", cwd: null, help: false,
		waitMs: 90000,
		unknown: [], usageError: null,
		trustBackup: null, untrustBackup: null, listBackupTrust: false
	};
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "--profile" && argv[i + 1]) { args.profile = resolve(argv[++i]); }
		else if (argv[i] === "--port" || argv[i].startsWith("--port=")) {
			const raw = argv[i].startsWith("--port=") ? argv[i].slice("--port=".length) : argv[i + 1];
			const error = validatePortValue(raw);
			if (error) { args.usageError = error; return args; }
			args.port = Number(String(raw).trim());
			if (!argv[i].startsWith("--port=")) i++;
		}
		else if (argv[i] === "--dsh" && argv[i + 1]) { args.dsh = argv[++i]; }
		else if (argv[i] === "--cwd" && argv[i + 1]) { args.cwd = resolve(argv[++i]); }
		else if (argv[i] === "--trust-backup" || argv[i].startsWith("--trust-backup=")) {
			const raw = argv[i].startsWith("--trust-backup=") ? argv[i].slice("--trust-backup=".length) : argv[i + 1];
			if (!raw || raw.startsWith("--")) { args.usageError = "缺少 --trust-backup 的备份目录"; return args; }
			args.trustBackup = raw;
			if (!argv[i].startsWith("--trust-backup=")) i++;
		}
		else if (argv[i] === "--untrust-backup" || argv[i].startsWith("--untrust-backup=")) {
			const raw = argv[i].startsWith("--untrust-backup=") ? argv[i].slice("--untrust-backup=".length) : argv[i + 1];
			if (!raw || raw.startsWith("--")) { args.usageError = "缺少 --untrust-backup 的备份目录"; return args; }
			args.untrustBackup = raw;
			if (!argv[i].startsWith("--untrust-backup=")) i++;
		}
		else if (argv[i] === "--list-backup-trust") { args.listBackupTrust = true; }
		else if (argv[i] === "--help" || argv[i] === "-h") { args.help = true; }
		else if (argv[i].startsWith("-")) { args.unknown.push(argv[i]); }
	}
	if (!process.env.DSH_RESCUE_PORT && !argv.some(v=>/^--port(?:=|$)/.test(v))) args.port = configuredPort(args.profile,"rescuePort",args.port);
	return args;
}

let args = null; // 由 main() 赋值：被 import 时保持 null，任何地方都不会启动服务/写日志

function serverLog(message) {
	if (args === null) return;
	// 1.3.0 P5：desktop profile 持锁期间只读，不写 rescue-daemon-server.log（启动/心跳/退出日志都不落盘）。
	if (isDesktopLocked(args.profile)) return;
	try { appendFileSync(join(args.profile, SERVER_LOG), `[${new Date().toISOString()}] ${message}\n`, "utf8"); } catch { /* ignore */ }
}

function readBody(req, limit = 8192) {
	return new Promise((resolveBody) => {
		let data = "";
		req.on("data", (chunk) => { if (data.length < limit) data += chunk; });
		req.on("end", () => resolveBody(data));
		req.on("error", () => resolveBody(""));
	});
}

/**
 * 救援 API 路由。
 * @param {string} pathname 形如 "/api/verify"（open-boot 挂载时会先剥掉 "/rescue" 前缀）
 * @param {object} ctx {profile, dsh, cwd, port, flight?} —— **显式传入**，不再依赖模块级 args，
 *   这样 open-boot 可以直接把它挂在 `/rescue/api/*` 下复用（审计③ R7）。
 *   写接口的 Origin/令牌检查由调用方在进入本函数前完成（两道服务器共用 enginectl 的 guard）。
 */
/** 最小 HTML 转义（页面里出现的路径/原因都过一遍；服务端探测结果也不当信任边界）。 */
export function escapeHtmlBasic(value) {
	return String(value).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

/**
 * 1.2.0 E4：3081/3082「从备份恢复」入口 —— 只负责**拉起外部程序**，
 * 不代理、不解析、不读取归档内容；目录只能来自服务端 E3 探测结果（绝不从请求体取）。
 * @returns {{ok:boolean, command?:string, pid?:number, message?:string}}
 */
/**
 * C-03（1.2.6 F-01）：校验并解析一个“可信的备份目录”。
 * - Windows 的 NTFS junction 在 `lstatSync().isSymbolicLink()` 里是 false，且 `realpathSync()`
 *   不展开它（实测 Node 26 / Windows）；必须用 `realpathSync.native`（uv_fs_realpath）才能发现。
 * - 因此 pin 与拉起两处都走同一校验；任何符号链接/junction/重解析点都会在这里被拒绝。
 * @returns {{ok:true, realDir:string} | {ok:false, code:string, message:string}}
 */
function resolveTrustedBackupDir(rawDir) {
	if (typeof rawDir !== "string" || rawDir.trim() === "") {
		return { ok: false, code: "backup-no-dir", message: "没有已探测到的备份目录" };
	}
	const raw = rawDir.trim();
	// C-03：只接受本机盘符绝对路径；拒绝 UNC / 相对路径（目录只来自服务端探测，绝不从请求体取）。
	if (!isAbsolute(raw) || /^[\\/]{2}/.test(raw)) {
		return { ok: false, code: "backup-untrusted-dir", message: `备份目录必须是本机绝对路径（拒绝相对路径/UNC）：${raw}` };
	}
	const resolved = resolve(raw);
	let realDir;
	try {
		realDir = typeof realpathSync.native === "function" ? realpathSync.native(resolved) : realpathSync(resolved);
	} catch {
		return { ok: false, code: "backup-missing", message: `备份目录不存在或不可读：${raw}` };
	}
	// 逐级比较 lstat(前缀) 与 lstat(realpath.native(前缀)) 的 dev/ino：Windows 下 8.3 短路径
	// （CI 的 RUNNER~1）经 realpath 会变成长名，但指向同一目录（inode 相同）；而 junction 自身
	// 与其目标的 inode 不同，且沿途每一级都会在到达该级时被这条比较发现。不能只比较字符串，
	// 否则 CI 临时目录的短路径会被误判为“经过重解析点”。
	const parsedRoot = parse(resolved).root;
	const segments = resolved.slice(parsedRoot.length).split(/[\\/]+/).filter(Boolean);
	let prefix = parsedRoot;
	let reparse = false;
	for (const segment of [...[""], ...segments]) {
		if (segment !== "") prefix = join(prefix, segment);
		let realPrefix;
		try {
			realPrefix = typeof realpathSync.native === "function" ? realpathSync.native(prefix) : realpathSync(prefix);
		} catch {
			reparse = true;
			break;
		}
		let here;
		let there;
		try {
			here = lstatSync(prefix);
			there = lstatSync(realPrefix);
		} catch {
			reparse = true;
			break;
		}
		if (here.isSymbolicLink() || !here.isDirectory() || !there.isDirectory() || here.dev !== there.dev || here.ino !== there.ino) {
			reparse = true;
			break;
		}
	}
	if (reparse) {
		return { ok: false, code: "backup-untrusted-dir", message: `备份目录经过符号链接/junction/重解析点，拒绝执行：${raw} -> ${realDir}` };
	}
	if (parse(realDir).root === realDir) {
		return { ok: false, code: "backup-untrusted-dir", message: `拒绝把盘符根目录当作备份目录：${realDir}` };
	}
	try {
		if (!statSync(realDir).isDirectory()) return { ok: false, code: "backup-untrusted-dir", message: `备份目录不是目录：${realDir}` };
	} catch { return { ok: false, code: "backup-missing", message: `备份目录不可读：${realDir}` }; }
	return { ok: true, realDir };
}

function launchBackupRestore({ dir, profile, spawnImpl = spawn } = {}) {
	const resolvedDir = resolveTrustedBackupDir(dir);
	if (!resolvedDir.ok) return resolvedDir;
	const realDir = resolvedDir.realDir;
	const rescue = join(realDir, "rescue.mjs");
	const bat = join(realDir, "点我恢复.bat");
	let rescueUsable = false;
	if (existsSync(rescue)) {
		try {
			const st = lstatSync(rescue);
			rescueUsable = st.isFile() && !st.isSymbolicLink();
		} catch { rescueUsable = false; }
	}
	if (!rescueUsable) {
		// .bat 永不自动执行（cmd start 会执行同目录可被替换的脚本）；只返回绝对路径让用户手动确认运行。
		if (existsSync(bat)) {
			return {
				ok: false, code: "backup-manual-bat",
				message: `只发现「点我恢复.bat」：守护不会自动通过 cmd start 执行 .bat（目录内容可被替换）。请在确认路径后手动运行：${bat}`
			};
		}
		return { ok: false, code: "backup-no-script", message: `备份目录没有可用的 rescue.mjs：${realDir}` };
	}
	if (typeof profile !== "string" || profile.trim() === "") {
		return { ok: false, code: "backup-untrusted", message: `缺少 profile 上下文，无法校验备份脚本的哈希 pin（拒绝执行）：${realDir}` };
	}
	const trustFile = backupTrustPath(profile);
	const trust = readBackupTrust(profile);
	if (trust.grants.length === 0) {
		return {
			ok: false, code: "backup-untrusted",
			message: `备份脚本尚未被信任（${trust.error ?? "无有效 pin"}）：拒绝执行 ${rescue}。请先在本机 profile 的 ${trustFile} 中登记它的 SHA-256（或用 trustBackupRestoreScript pin）。`
		};
	}
	const grant = trust.grants.find((g) => g.file === "rescue.mjs" && normalizeDir(g.dir) === normalizeDir(realDir));
	if (!grant) {
		return { ok: false, code: "backup-untrusted", message: `备份目录未在 ${trustFile} 中登记，拒绝执行：${rescue}` };
	}
	let actual;
	try { actual = sha256OfFile(rescue); }
	catch (error) { return { ok: false, code: "backup-unreadable", message: `读取备份脚本失败：${error instanceof Error ? error.message : String(error)}` }; }
	if (actual.toLowerCase() !== grant.sha256.toLowerCase()) {
		return { ok: false, code: "backup-hash-mismatch", message: `备份脚本哈希与 pin 不一致（可能被替换），拒绝执行：${rescue}（实际 ${actual}，pin ${grant.sha256}）` };
	}
	try {
		const child = spawnImpl(process.execPath, [rescue], { detached: true, stdio: "ignore", windowsHide: false });
		child.unref();
		return { ok: true, command: `"${process.execPath}" "${rescue}"`, pid: child.pid ?? null, script: rescue, sha256: actual, dir: realDir };
	} catch (error) {
		return { ok: false, message: `拉起外部恢复程序失败：${error instanceof Error ? error.message : String(error)}` };
	}
}

// ---------------------------------------------------------------- C-03：备份脚本可信 pin
// 不再自动 `cmd /c start "" <dir>\点我恢复.bat`（同步盘/低权限写入者可替换同目录脚本 → 直接执行任意命令）。
// 恢复只在「profile 内显式 pin 的 SHA-256」校验通过后由 node 拉起 rescue.mjs；.bat 永不自动执行。
const BACKUP_TRUST_DIR = ".drydock";
const BACKUP_TRUST_FILE = "backup-trust.json";
const sha256OfFile = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const normalizeDir = (dir) => {
	const resolved = resolve(dir);
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
};
const backupTrustPath = (profile) => join(profile, BACKUP_TRUST_DIR, BACKUP_TRUST_FILE);

/** 读取 `<profile>/.drydock/backup-trust.json`；任何格式问题按「无可用 pin」处理（fail-closed）。 */
function readBackupTrust(profile) {
	try {
		const parsed = JSON.parse(readFileSync(backupTrustPath(profile), "utf8"));
		if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.grants)) {
			return { grants: [], error: "格式不符（需要 version:1 与 grants 数组）" };
		}
		const grants = parsed.grants.filter((g) => g && typeof g.dir === "string" && typeof g.file === "string" && typeof g.sha256 === "string" && /^[0-9a-f]{64}$/i.test(g.sha256));
		return { grants, error: grants.length ? null : "没有有效的 grant 条目" };
	} catch (error) {
		if (error && error.code === "ENOENT") return { grants: [], error: "尚未 pin（缺少 trust 文件）" };
		return { grants: [], error: `读取失败：${error instanceof Error ? error.message : String(error)}` };
	}
}

/**
 * 把某个备份目录的恢复脚本（默认 rescue.mjs）显式 pin 进 `<profile>/.drydock/backup-trust.json`。
 * 供 CLI / 文档流程在用户确认脚本后调用；不在救援页写接口里暴露（避免一键自我授权）。
 * @returns {{ok:boolean, dir?:string, file?:string, sha256?:string, trustFile?:string, message?:string}}
 */
function trustBackupRestoreScript({ profile, dir, file = "rescue.mjs" } = {}) {
	if (typeof profile !== "string" || profile.trim() === "") return { ok: false, message: "缺少 profile 目录" };
	if (typeof dir !== "string" || dir.trim() === "" || !isAbsolute(dir)) return { ok: false, message: "备份目录必须是绝对路径" };
	if (file !== "rescue.mjs") return { ok: false, message: "只支持 pin rescue.mjs（.bat 不会被自动执行）" };
	try {
		const resolvedDir = resolveTrustedBackupDir(dir);
		if (!resolvedDir.ok) return resolvedDir;
		const realDir = resolvedDir.realDir;
		const script = join(realDir, file);
		const st = lstatSync(script);
		if (!st.isFile() || st.isSymbolicLink()) return { ok: false, message: `不是普通文件（拒绝符号链接）：${script}` };
		const sha256 = sha256OfFile(script);
		let grants = [];
		try {
			const existing = JSON.parse(readFileSync(backupTrustPath(profile), "utf8"));
			if (existing && Array.isArray(existing.grants)) grants = existing.grants;
		} catch { /* 无既有 trust 文件：新建 */ }
		grants = grants.filter((g) => !(g && typeof g.dir === "string" && normalizeDir(g.dir) === normalizeDir(realDir)));
		grants.push({ dir: realDir, file, sha256 });
		mkdirSync(join(profile, BACKUP_TRUST_DIR), { recursive: true });
		writeFileSync(backupTrustPath(profile), JSON.stringify({ version: 1, grants }, null, 2) + "\n", "utf8");
		return { ok: true, dir: realDir, file, sha256, trustFile: backupTrustPath(profile) };
	} catch (error) {
		return { ok: false, message: `pin 失败：${error instanceof Error ? error.message : String(error)}` };
	}
}

/**
 * 移除某个备份目录的恢复脚本 pin（C-03 本机 CLI：终端可收回信任）。
 * @returns {{ok:boolean, removed?:number, dir?:string, trustFile?:string, message?:string}}
 */
function untrustBackupRestoreScript({ profile, dir } = {}) {
	if (typeof profile !== "string" || profile.trim() === "") return { ok: false, message: "缺少 profile 目录" };
	if (typeof dir !== "string" || dir.trim() === "" || !isAbsolute(dir.trim())) return { ok: false, message: "备份目录必须是绝对路径" };
	const trustFile = backupTrustPath(profile);
	if (!existsSync(trustFile)) return { ok: false, message: `尚未 pin 任何备份脚本（${trustFile} 不存在）` };
	let parsed;
	try { parsed = JSON.parse(readFileSync(trustFile, "utf8")); }
	catch (error) { return { ok: false, message: `读取 pin 文件失败：${error instanceof Error ? error.message : String(error)}` }; }
	if (!parsed || !Array.isArray(parsed.grants)) return { ok: false, message: "pin 文件格式不符（需要 version:1 与 grants 数组）" };
	let realDir = resolve(dir.trim());
	try { realDir = typeof realpathSync.native === "function" ? realpathSync.native(realDir) : realpathSync(realDir); } catch { /* 目录可能已删除：按规范化路径移除 */ }
	const target = normalizeDir(realDir);
	const kept = parsed.grants.filter((g) => !(g && typeof g.dir === "string" && normalizeDir(g.dir) === target));
	const removed = parsed.grants.length - kept.length;
	if (removed === 0) return { ok: false, message: `没有找到该目录的 pin：${realDir}` };
	try {
		mkdirSync(join(profile, BACKUP_TRUST_DIR), { recursive: true });
		writeFileSync(trustFile, JSON.stringify({ version: 1, grants: kept }, null, 2) + "\n", "utf8");
	} catch (error) {
		return { ok: false, message: `写入 pin 文件失败：${error instanceof Error ? error.message : String(error)}` };
	}
	return { ok: true, removed, dir: realDir, trustFile };
}

/** 列出已 pin 的备份恢复脚本（只读；供 `--list-backup-trust`）。 */
function listBackupRestoreTrust({ profile } = {}) {
	if (typeof profile !== "string" || profile.trim() === "") return { ok: false, grants: [], trustFile: null, message: "缺少 profile 目录" };
	const trustFile = backupTrustPath(profile);
	const trust = readBackupTrust(profile);
	// 空 pin（文件不存在 / grants 为空）是正常状态，不是错误；格式损坏才算读取失败。
	const empty = trust.error === "尚未 pin（缺少 trust 文件）" || trust.error === "没有有效的 grant 条目";
	return {
		ok: trust.error === null || empty,
		trustFile,
		grants: trust.grants.map((g) => ({ dir: g.dir, file: g.file, sha256: g.sha256 })),
		message: empty ? "尚无已信任的备份恢复脚本（未 pin → 救援页的备份恢复一律拒绝）" : (trust.error || null)
	};
}

/**
 * C-03 本机 CLI：`--trust-backup <dir>` / `--untrust-backup <dir>` / `--list-backup-trust`。
 * 只读写本机 `<profile>/.drydock/backup-trust.json`，不启动服务、不占端口、不写日志；
 * 不通过任何 HTTP 接口暴露（救援页无法自我授权）。
 * @returns {number} 退出码（0 成功 / 1 失败）
 */
function runBackupTrustCli(argvArgs) {
	if (argvArgs.listBackupTrust) {
		const result = listBackupRestoreTrust({ profile: argvArgs.profile });
		if (!result.ok) { console.error(`[rescue-daemon] ✘ ${result.message}`); return 1; }
		console.log(`[rescue-daemon] pin 文件：${result.trustFile}`);
		if (result.grants.length === 0) console.log("[rescue-daemon] 尚无已信任的备份恢复脚本（未 pin → 救援页的备份恢复一律拒绝）。");
		else for (const g of result.grants) console.log(`- ${join(g.dir, g.file)}  sha256=${g.sha256}`);
		if (result.message) console.log(`[rescue-daemon] ${result.message}`);
		return 0;
	}
	if (argvArgs.trustBackup !== null) {
		const result = trustBackupRestoreScript({ profile: argvArgs.profile, dir: argvArgs.trustBackup });
		if (!result.ok) { console.error(`[rescue-daemon] ✘ ${result.message}`); return 1; }
		console.log("[rescue-daemon] ✓ 已 pin 备份恢复脚本");
		console.log(`  dir: ${result.dir}`);
		console.log(`  file: ${result.file}`);
		console.log(`  sha256: ${result.sha256}`);
		console.log(`  trustFile: ${result.trustFile}`);
		console.log("提示：脚本内容变化后哈希失效、恢复会被拒绝；重新确认后在终端再次 --trust-backup。");
		return 0;
	}
	if (argvArgs.untrustBackup !== null) {
		const result = untrustBackupRestoreScript({ profile: argvArgs.profile, dir: argvArgs.untrustBackup });
		if (!result.ok) { console.error(`[rescue-daemon] ✘ ${result.message}`); return 1; }
		console.log(`[rescue-daemon] ✓ 已移除 pin：${result.dir}（移除 ${result.removed} 条；trustFile: ${result.trustFile}）`);
		return 0;
	}
	return 0;
}

/**
 * 1.2.5 A-04：API JSON 响应里的本机绝对路径脱敏。
 * 占位符命名与 open-boot 侧一致（`<profile>` / `<home>` / `<cwd>` / `<backup>` / `<dsh>` / `<node>`）；
 * 只用于 JSON/文本 API 正文，不用于 HTML 页面（救援页按 C-03 需显示将执行的恢复脚本绝对路径）。
 */
function maskPairsFor(ctx) {
	const pairs = [];
	const add = (value, token) => {
		if (typeof value !== "string" || value.trim() === "") return;
		const forms = new Set([value.trim()]);
		if (isAbsolute(value.trim())) {
			forms.add(resolve(value.trim()));
			try { forms.add(typeof realpathSync.native === "function" ? realpathSync.native(value.trim()) : realpathSync(value.trim())); } catch { /* 路径可能不存在 */ }
		}
		const all = new Set();
		for (const form of forms) {
			all.add(form);
			all.add(form.replace(/\\/g, "/"));
			all.add(JSON.stringify(form).slice(1, -1));
			all.add(JSON.stringify(form.replace(/\\/g, "/")).slice(1, -1));
		}
		for (const form of all) {
			if (form.length >= 4 && !/^[A-Za-z]:[\\/]?$/.test(form)) pairs.push({ path: form, token });
		}
	};
	add(ctx?.profile, "<profile>");
	add(homedir(), "<home>");
	add(ctx?.cwd, "<cwd>");
	add(ctx?.backup?.dir, "<backup>");
	add(ctx?.dsh, "<dsh>");
	add(process.execPath, "<node>");
	return pairs.sort((a, b) => b.path.length - a.path.length);
}
function maskApiPaths(text, pairs) {
	let out = String(text);
	for (const { path: localPath, token } of pairs) {
		if (out.includes(localPath)) out = out.split(localPath).join(token);
	}
	return out;
}

async function handleApi(pathname, method, req, res, url, ctx = args) {
	// 1.2.5 A-04：API JSON 明文里不出现本机绝对路径（profile/home/cwd/backup/dsh/node → 占位符）；
	// 字段名与健康诊断语义不变。HTML 页面（见 rescuePageHtml / main 的页面分支）不走这里。
	const pairs = maskPairsFor(ctx);
	const json = (code, body) => {
		// v1.1.0 M6（S6）：正式响应补 CORS 头（预检过了、正式响应没带 Access-Control-Allow-Origin 浏览器照样拦）。
		// 头由调用方（本守护/挂载它的 open-boot）在 handler 入口按同一套 Origin 白名单算好，只回显被允许的 Origin，绝不 *
		res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", ...(res.dshCorsHeaders || {}) });
		res.end(maskApiPaths(JSON.stringify(body), pairs));
	};
	if (!ctx || typeof ctx !== "object" || !ctx.profile) {
		json(503, { ok: false, error: "救援 API 未初始化（缺少 profile/port 上下文）" });
		return;
	}
	const flight = ctx.flight || null;
	// 1.2.0 A2（3081 `/preview` 演习模式）：previewOnly 是**服务端事实**（由路由层写进 ctx），
	// 不从 URL/header 读取；任何写分支都必须先看它，前端 disabled 只是体验层。
	const previewOnly = ctx.previewOnly === true;
	if (pathname === "/api/verify" && method === "GET") {
		try {
			const result = verifyProfile(ctx.profile);
			// API 语义：ok 表示"检查请求完成"；profile 是否健康看 healthy（避免救援页把"不健康"
			// 误读成"检查失败：未知错误"，那样坏 bundle 列表反而显示不出来）。
			json(200, { ok: true, healthy: result.ok, issues: result.issues });
		} catch (error) {
			json(500, { ok: false, error: error instanceof Error ? error.message : String(error) });
		}
		return;
	}
	if (pathname === "/api/fix" && method === "POST") {
		// 桌面版持锁时拒绝真写（演习 dryRun 仍可用，只读预览不落盘）。
		const writeBlock = previewOnly ? null : profileWriteBlock(ctx.profile, "修复引擎配置") ?? consolePolicy(ctx.profile,"repair");
		if (writeBlock !== null) {
			json(writeBlock.status, writeBlock);
			return;
		}
		try {
			const result = fixProfile(ctx.profile, previewOnly ? { dryRun: true } : undefined);
			if (previewOnly) {
				json(200, { ok: true, preview: true, applied: false, ...result });
			} else {
				json(200, { ok: true, ...result });
			}
		} catch (error) {
			json(500, { ok: false, error: error instanceof Error ? error.message : String(error) });
		}
		return;
	}
	if (pathname === "/api/start" && method === "POST") {
		// 1.3.1：演习优先于策略门禁 —— preview 永远不写盘，未知/只读 profile 上也必须如实返回 preview-noop。
		if (previewOnly) {
			json(409, { ok: false, code: "preview-noop", preview: true, error: "演习模式不启动引擎（未做任何改动）" });
			return;
		}
		// 桌面版：引擎由桌面应用托管，无论持锁与否一律拒绝（不 spawn / 不写 engine-intent）。
		const managed = engineManagementBlock(ctx.profile, "启动引擎") ?? consolePolicy(ctx.profile,"engine");
		if (managed !== null) {
			json(managed.status, managed);
			return;
		}
		// 写接口防护③：单飞 —— 并发第二次 start 直接 409，不会重复拉起引擎
		const entered = flight ? flight.tryEnter("rescue:/api/start") : { ok: true, entry: null };
		if (!entered.ok) {
			json(409, {
				ok: false, code: 409, busy: true,
				error: `已有启动流程在执行中（已进行 ${Math.round(entered.waited / 1000)}s）：本次请求被拒，不会重复拉起引擎。请等待当前流程结束后重试。`
			});
			return;
		}
		try {
			// 带运行期失败条目自动隔离：启动失败 → 解析日志隔离坏条目 → 重试一次
			// 1.3.2 修：ctx.waitMs 未给时用 startEngineWithQuarantine 的默认值；open-boot 挂载时会传
			// args.waitMs（与首页 boot / 插件页 restart 同一口径，90s），不再让救援口只有 45s。
			const result = await startEngineWithQuarantine({ profileDir: ctx.profile, dshCmd: ctx.dsh, isolateFailedEntries, cwd: ctx.cwd, waitMs: ctx.waitMs });
			serverLog(result.ok ? `引擎启动成功：${result.message}` : `引擎启动失败：${result.message}`);
			json(200, result);
		} catch (error) {
			json(500, { ok: false, error: error instanceof Error ? error.message : String(error) });
		} finally {
			if (flight) flight.leave(entered.entry);
		}
		return;
	}
	if (pathname === "/api/stop" && method === "POST") {
		// 1.3.1：同 start，演习只模拟，不进入策略门禁。
		if (previewOnly) {
			json(409, { ok: false, code: "preview-noop", preview: true, error: "演习模式不停止引擎（未做任何改动）" });
			return;
		}
		// 桌面版：绝不代停桌面应用托管的引擎（不 kill 进程）。
		const managed = engineManagementBlock(ctx.profile, "停止引擎") ?? consolePolicy(ctx.profile,"engine");
		if (managed !== null) {
			json(managed.status, managed);
			return;
		}
		let force = url.searchParams.get("force") === "1";
		try {
			const body = JSON.parse((await readBody(req)) || "{}");
			if (body && body.force === true) force = true;
		} catch { /* 无 body / 非 JSON：按非强制处理 */ }
		try {
			const result = await stopEngine(ctx.profile, { force, port: ENGINE_PORT });
			serverLog(result.ok ? `停止引擎成功：${result.message}` : `停止引擎被拒/失败：${result.message}`);
			json(200, result);
		} catch (error) {
			json(500, { ok: false, error: error instanceof Error ? error.message : String(error) });
		}
		return;
	}
	if (pathname === "/api/backup-restore" && method === "POST") {
		if (previewOnly) {
			json(409, { ok: false, code: "preview-noop", preview: true, error: "演习模式不拉起外部恢复程序" });
			return;
		}
		// 桌面版持锁时不允许拉起外部恢复程序（恢复会写 profile）。
		const restoreBlock = profileWriteBlock(ctx.profile, "从外部备份恢复数据") ?? consolePolicy(ctx.profile,"repair");
		if (restoreBlock !== null) {
			json(restoreBlock.status, restoreBlock);
			return;
		}
		const backup = ctx.backup ?? null;
		if (backup === null || backup.detected !== true) {
			json(409, { ok: false, code: "backup-not-detected", error: "未探测到外部备份能力（不会读取任何目录，也不会拉起任何程序）" });
			return;
		}
		const launch = typeof ctx.launchBackupRestore === "function" ? ctx.launchBackupRestore : launchBackupRestore;
		let result;
		try { result = launch({ dir: backup.dir, profile: ctx.profile }); }
		catch (error) { result = { ok: false, message: `拉起外部恢复程序失败：${error instanceof Error ? error.message : String(error)}` }; }
		json(result.ok ? 200 : 500, result);
		return;
	}
	if (pathname === "/api/status" && method === "GET") {
		const engine = await engineHealth(ENGINE_PORT);
		const engineTcp = engine.ok ? true : await probe(ENGINE_PORT);
		const pidInfo = readPidInfo(ctx.profile);
		// 1.3.0 合并修复：3082 自身 handleApi 的 ctx.port 是本守护端口，直接 launcherHealth(ctx.port)
		// 会探测自己 → 每层 /api/status 递归再发一次 /api/status（每次 ~1.5s 超时、请求无限增殖，
		// test-escape-hatch 的 30s 等待因此超时）。启动器端口由 ctx.launcherPort 显式给出；
		// open-boot 复用本 handleApi 时 ctx.port 就是启动器自身端口，保持沿用。
		const launcher = await launcherHealth(ctx.launcherPort ?? ctx.port);
		// A-04：只回 profile 名称，不回绝对路径；engineProcess 里的 cwd / dshCmd 同样不明文回传。
		const engineProcess = pidInfo ? (() => {
			const entry = { ...pidInfo, alive: isAlive(pidInfo.pid) };
			if (typeof entry.cwd === "string" && isAbsolute(entry.cwd)) entry.cwd = "<cwd>";
			if (typeof entry.dshCmd === "string" && isAbsolute(entry.dshCmd)) entry.dshCmd = basename(entry.dshCmd);
			return entry;
		})() : null;
		json(200, {
			app: RESCUE_APP, identity: RESCUE_APP, pid: process.pid, port: ctx.port,
			profile: "<profile>", profileName: basename(ctx.profile), startedAt: startedAt, version: null,
			engineUp: engine.ok, enginePort: ENGINE_PORT,
			engineMarker: engine.marker || null, engineHttpStatus: engine.status ?? null,
			engineOccupiedByOther: !engine.ok && engineTcp ? portOwner(ENGINE_PORT) : null,
			engineProcess,
			launcherPortIdentity: launcher.ok ? launcher.identity : null,
			// 1.3.0 P5 修正：桌面应用运行/持锁/探测失败的诊断快照（含 appRunning/lockPresent/probeError 等）
			desktop: desktopConsoleStatus(ctx.profile)
		});
		return;
	}
	json(404, { ok: false, error: "not found" });
}

/**
 * 救援页 HTML（自包含，无外部资源）。
 * @param {object} opts
 *   - apiPrefix：API 前缀（rescue-daemon 自身为 ""；open-boot 挂载时为 "/rescue"）
 *   - enginePort：引擎端口（页面跳转目标）
 *   - entryUrl：启动器入口地址（来自 DSH_LAUNCHER_PORT，默认 http://127.0.0.1:3081/，仅作提示）
 *   - token：一次性令牌，注入 `<meta name="dsh-pm-token">`（**只进页面与请求头，不落盘、不落日志**）
 * 导出给 open-boot 复用（审计③ R7：3081 一个入口提供完整救援能力）。
 */
/** 内联脚本里安全嵌入 JSON：把 `<` 转成 \u003c，避免 `</script>` 提前闭合（A-02/D-01）。 */
const inlineJson = (value) => JSON.stringify(value).replace(/</g, "\\u003c");
function rescuePageHtml({ apiPrefix = "", enginePort = ENGINE_PORT, entryUrl = entryUrlOf(launcherPortFromEnv()), token = "__DSH_PM_TOKEN__", preview = false, backup = null, nonce = null } = {}) {
	// A-02/D-01：每份页面都给内联脚本发一次性 nonce，并用 `<meta>` CSP 收紧 script-src；
	// HTTP 头 CSP 由调用方（rescue-daemon main / open-boot 页面路由）用同一个 rescuePageCsp(nonce) 下发，
	// 两边策略一致且都不含 `'unsafe-inline'`；页面脚本已全部改为 addEventListener + textContent。
	const scriptNonce = typeof nonce === "string" && nonce.length >= 16 ? nonce : randomBytes(18).toString("base64");
	return `<!doctype html>
<html lang="zh"><head><meta charset="utf-8"><title>${preview ? "DSH 救援演习（只读）" : "DSH 独立救援中心"}</title>${DRYDOCK_FAVICON_LINK}
<meta http-equiv="Content-Security-Policy" content="${rescuePageCsp(scriptNonce)}">
<meta name="dsh-pm-token" content="${token}">
${preview ? '<meta name="dsh-preview" content="1">' : ""}
<style>
body{font-family:system-ui,sans-serif;background:#0f1115;color:#e6e6e6;margin:0;padding:24px;display:flex;justify-content:center}
.card{max-width:640px;width:100%;background:#1a1d24;border:1px solid #2a2e38;border-radius:12px;padding:24px}
h1{font-size:20px;margin:0 0 4px;color:#fff}.sub{color:#8b93a3;font-size:13px;margin-bottom:20px}
.row{display:flex;gap:10px;flex-wrap:wrap;margin-bottom:14px}
button{padding:9px 16px;border-radius:8px;border:1px solid #3a4050;background:#242a36;color:#e6e6e6;cursor:pointer;font-size:14px}
button:hover{background:#2d3544}button.danger{background:#7f1d1d;border-color:#a03030}
button:disabled{opacity:.55;cursor:progress}button.done{animation:doneflash .9s ease-out}
@keyframes doneflash{0%{box-shadow:0 0 0 0 rgba(96,165,250,0)}30%{box-shadow:0 0 0 3px #2563eb}100%{box-shadow:0 0 0 0 rgba(96,165,250,0)}}
button.primary{background:#1d4ed8;border-color:#2563eb}
pre{background:#0b0d11;border:1px solid #2a2e38;border-radius:8px;padding:12px;font-size:12px;white-space:pre-wrap;max-height:320px;overflow:auto}
.result{font-size:13px;white-space:pre-wrap}.ok{color:#4ade80}.bad{color:#f87171}.warn{color:#fbbf24}
a{color:#60a5fa}
.preview-banner{background:#422006;border:1px solid #a16207;color:#fde68a;border-radius:8px;padding:10px 12px;font-size:13px;margin-bottom:16px;font-weight:600}
.backup{border:1px solid #2a2e38;border-radius:8px;padding:12px;margin-bottom:16px;background:#151821}
.backup-title{font-size:14px;font-weight:600;margin-bottom:6px}
.backup-line{font-size:12px;color:#a7aebb;margin:2px 0}
.backup code{color:#e6e6e6;word-break:break-all}
</style></head><body><div class="card">
<h1>${drydockLogoMarkSvg(22)} ${preview ? "🧪 DSH 救援演习（只读）" : "🛟 DSH 独立救援中心"}</h1>
<div class="sub">${preview ? "演习模式：与真实救援页共用同一套只读检查与修复计划，但任何写操作都不会落盘（服务端强制）" : "独立于主引擎的救援入口 · 引擎挂了这里依然可用 · 停止引擎前会校验 pid 与端口归属 · 写操作需同源 + 一次性令牌"}</div>
${preview ? '<div class="preview-banner">演习模式 · 不会写入任何配置 · 启动/停止引擎被服务端拒绝</div>' : ""}
${backup && backup.detected === true ? `<div class="backup">
<div class="backup-title">💾 数据恢复（外部备份）</div>
<div class="backup-line">目录：<code>${escapeHtmlBasic(backup.dir)}</code></div>
<div class="backup-line">来源：服务器启动时只读探测（DSH_BACKUP_DIR 环境变量或默认候选目录）</div>
<div class="backup-line">将执行：<code>${escapeHtmlBasic(join(String(backup.dir || ""), "rescue.mjs"))}</code>（由 node 运行；仅当 SHA-256 与服务端 pin 一致时执行，「点我恢复.bat」不会被自动拉起）</div>
<div class="backup-line">可信 pin：<code>&lt;profile&gt;\\.drydock\\backup-trust.json</code>（未 pin 或哈希不符一律拒绝）</div>
<div class="backup-line">最近备份：${backup.lastArchiveAt ? escapeHtmlBasic(backup.lastArchiveAt) : "未知"}${typeof backup.ageHours === "number" ? `（${backup.ageHours} 小时前）` : ""}${typeof backup.scheduleHours === "number" ? ` · 每 ${backup.scheduleHours} 小时自动` : ""}</div>
<button class="danger" id="btnRestore"${preview ? ' disabled title="演习模式不拉起外部程序"' : ""}>启动外部恢复程序</button>
<div class="backup-line">页面只负责拉起外部程序，不读取备份内容、不接触任何凭据；恢复由外部插件完成。</div>
</div>` : ""}
<div class="row">
<button class="primary" id="btnStart"${preview ? ' disabled title="演习模式不启动引擎"' : ""}>启动引擎并打开主界面</button>
<button id="btnVerify">运行检查</button>
<button class="danger" id="btnFix">${preview ? "预览修复计划（不写入）" : "修复引擎配置"}</button>
<button id="btnStatus">状态</button>
<button class="danger" id="btnStop"${preview ? ' disabled title="演习模式不停止引擎"' : ""}>停止引擎</button>
</div>
<div class="result" id="out">就绪。${preview ? "演习模式：先点「运行检查」看真实检查结果；「预览修复计划」只返回计划，不会写入任何文件。" : '先点"运行检查"看 profile 是否健康。'}</div>
<script nonce="${scriptNonce}">
const API = ${JSON.stringify(apiPrefix)};
const PREVIEW = ${preview ? "true" : "false"};
const TOKEN = (document.querySelector('meta[name="dsh-pm-token"]') || {}).content || "";
const BACKUP = ${inlineJson(backup && backup.detected === true ? { dir: backup.dir, script: join(String(backup.dir || ""), "rescue.mjs"), source: "服务器启动时只读探测（DSH_BACKUP_DIR 环境变量或默认候选目录）" } : null)};
const out = document.getElementById("out");
// A-02/D-01：一律 textContent（绝不再走 innerHTML）——服务端返回的 reason/路径/日志即使带标签也只显示为文本。
function show(text, cls){ out.textContent = String(text == null ? "" : text); out.className = "result " + (cls||""); }
// U1：每次点击先让按钮进入 loading 态（禁用 + 文案），结束还原并闪一下 —— 用户能看出"点到了/还在跑"
function busy(btn, label){
	if (!btn) return function(){};
	const old = btn.textContent;
	btn.disabled = true;
	btn.textContent = label || "处理中…";
	return function(){ btn.disabled = false; btn.textContent = old; };
}
async function withBusy(btn, label, fn){
	const done = busy(btn, label);
	let result;
	try { result = await fn(); } finally { done(); }
	if (btn) {
		btn.classList.remove("done");
		void btn.offsetWidth;
		btn.classList.add("done");
		setTimeout(function(){ btn.classList.remove("done"); }, 1000);
	}
	return result;
}
async function api(path, method, body){
	const r = await fetch(API + path, { method: method || "GET", headers: { "Content-Type": "application/json", "X-DSH-PM-Token": TOKEN }, body: body ? JSON.stringify(body) : undefined });
	return r.json();
}
async function runVerify(btn){
	return withBusy(btn, "检查中…", async function(){
		show("检查中…（读取 profile 与 bundle 可解析性）");
		try {
			const r = await api("/api/verify");
			if (r.ok === true && Array.isArray(r.issues) && r.issues.length === 0) show("✓ profile 配置正常，引擎可以正常启动。", "ok");
			else if (r.ok === true) show("⚠ 发现 " + r.issues.length + " 个问题：\\n" + r.issues.map(i=>"• "+i.name+": "+i.reason).join("\\n"), "bad");
			else show("检查失败：" + (r.error||"服务端未返回原因"), "bad");
		} catch(e){ show("请求失败：" + e.message, "bad"); }
	});
}
async function runFix(btn){
	return withBusy(btn, PREVIEW ? "生成计划…" : "修复中…", async function(){
		if(!PREVIEW && !confirm("确认执行修复？将隔离损坏的 bundle 并还原损坏的补丁文件（均带备份）。")) { show("已取消修复（未改动任何文件）。", "warn"); return; }
		show(PREVIEW ? "演习中…（只计算修复计划，不会写入任何配置）" : "修复中…（隔离损坏 bundle → 还原补丁 → 逐项验证，均带备份）");
		try {
			const r = await api("/api/fix", "POST");
			if (r.preview === true) {
				const plan = Array.isArray(r.plan) ? r.plan : [];
				show("✓ 演习完成（服务端未写入任何配置）\\n计划：" + (plan.length > 0 ? "\\n" + plan.map(function(p){ return "• " + (p.bundle ? ("隔离 " + p.bundle) : (p.action === "write-patch" ? "重写 cordis.patch.yml" : ("备份 " + (p.file || "?"))) ) + (p.reason ? "（" + p.reason + "）" : ""); }).join("\\n") : "\\n（无需修复，只读检查通过）") + "\\n\\n" + (r.message || ""), "warn");
			} else if (r.ok === true) show("✓ 修复完成\\n" + (r.message||""), "ok");
			else show("修复失败：" + (r.error || JSON.stringify(r)), "bad");
		} catch(e){ show("请求失败：" + e.message, "bad"); }
	});
}
async function runStatus(btn){
	return withBusy(btn, "读取中…", async function(){
		show("正在读取引擎 / 守护 / 端口状态…");
		try {
			const r = await api("/api/status");
			let text = "引擎：" + (r.engineUp ? "运行中（HTTP 握手正常，端口 " + r.enginePort + "）" : "未运行");
			if (r.engineOccupiedByOther) text += "\\n⚠ 端口 " + r.enginePort + " 被 pid " + r.engineOccupiedByOther + " 占用，但它不是 dsh 引擎";
			if (r.engineProcess) text += "\\n引擎 PID 文件：" + JSON.stringify(r.engineProcess);
			text += "\\n救援守护 PID：" + r.pid + "（端口 " + r.port + "）";
			show(text, r.engineUp ? "ok" : "warn");
		} catch(e){ show("请求失败：" + e.message, "bad"); }
	});
}
async function startAndOpen(btn){
	if (PREVIEW) { show("演习模式：不会启动引擎，也不会写入任何配置。", "warn"); return; }
	return withBusy(btn, "启动中…", async function(){
		show("正在启动引擎（自检→启动→等待就绪）…启动期间本按钮保持禁用，避免重复拉起。");
		try {
			const r = await api("/api/start", "POST");
			show((r.alreadyRunning ? "引擎已在运行。" : (r.message||"已请求启动。")), r.ok ? "ok" : "bad");
			if (r.ok) setTimeout(() => location.href = "http://127.0.0.1:${enginePort}/", 800);
		} catch(e){ show("请求失败：" + e.message, "bad"); }
	});
}
async function runStop(btn){
	if (PREVIEW) { show("演习模式：不会停止引擎，也不会写入任何配置。", "warn"); return; }
	return withBusy(btn, "停止中…", async function(){
		if(!confirm("确认停止引擎？会先校验 PID 与端口归属，校验不过会被拒绝。")) { show("已取消停止（引擎未被动过）。", "warn"); return; }
		show("正在停止引擎（先校验 PID 与端口归属）…");
		try {
			let r = await api("/api/stop", "POST", {});
			if (r.refused) {
				if (!confirm("已拒绝结束：\\n" + r.message + "\\n\\n确认强制结束该进程树？（仅在确认 pid 就是本机的 dsh 引擎时使用）")) { show(r.message, "warn"); return; }
				show("正在强制结束进程树（已确认 pid 归属）…");
				r = await api("/api/stop", "POST", { force: true });
			}
			show(r.message || JSON.stringify(r), r.ok ? "ok" : "bad");
		} catch(e){ show("请求失败：" + e.message, "bad"); }
	});
}
async function runBackupRestore(btn){
	if (PREVIEW) { show("演习模式：不会拉起外部恢复程序，也不会写入任何配置。", "warn"); return; }
	return withBusy(btn, "拉起中…", async function(){
		const info = BACKUP || {};
		if(!confirm("确认启动外部恢复程序？\\n备份目录：" + (info.dir || "（未知）") + "\\n将执行：" + (info.script || "（未知）") + "\\n来源：" + (info.source || "（未知）") + "\\n\\n仅当该脚本的 SHA-256 与服务端 pin 一致时才会执行；「点我恢复.bat」不会被自动拉起（请手动确认后运行）。")) { show("已取消（未拉起任何程序）。", "warn"); return; }
		try {
			const r = await api("/api/backup-restore", "POST", {});
			show(r.ok ? ("✓ 已拉起外部恢复程序：" + (r.command || "（无命令信息）")) : ("拉起失败：" + (r.error || r.message || JSON.stringify(r))), r.ok ? "ok" : "bad");
		} catch(e){ show("请求失败：" + e.message, "bad"); }
	});
}
</script>
<script nonce="${scriptNonce}">
// A-02/D-01：内联事件处理器属性在 nonce CSP 下会被拦，统一改成 addEventListener。
// 每个回调保留 (this) 的调用形式（按钮自身传给处理函数，busy()/withBusy() 依赖它做 loading 态）。
document.getElementById("btnStart").addEventListener("click", function () { startAndOpen((this)); });
document.getElementById("btnVerify").addEventListener("click", function () { runVerify((this)); });
document.getElementById("btnFix").addEventListener("click", function () { runFix((this)); });
document.getElementById("btnStatus").addEventListener("click", function () { runStatus((this)); });
document.getElementById("btnStop").addEventListener("click", function () { runStop((this)); });
var restoreBtn = document.getElementById("btnRestore");
if (restoreBtn) restoreBtn.addEventListener("click", function () { runBackupRestore((this)); });
</script>
<div class="sub" style="margin:14px 0 0">唯一网页入口（浏览器主页 / 桌面快捷方式）：<a href="${entryUrl}">${entryUrl}</a></div>
</div></body></html>`;
}

const startedAt = new Date().toISOString();

/**
 * 启动救援守护（常驻）。只在直接运行时调用；被 import 时不执行（便于测试）。
 * @returns {number|null} 退出码，或 null 表示常驻不退出。
 */
function main() {
	args = parseArgs(process.argv.slice(2));
	if (args.help) {
		console.log(HELP_TEXT);
		return 0;
	}
	if (args.usageError) {
		console.error(`[rescue-daemon] ✘ 用法错误：${args.usageError}`);
		console.error(HELP_TEXT);
		return 1;
	}
	// C-03 本机 CLI：备份恢复脚本信任 pin 管理 —— 只读写 trust 文件、立即返回，不启动服务/不占端口。
	if (args.trustBackup !== null || args.untrustBackup !== null || args.listBackupTrust) return runBackupTrustCli(args);
	if (args.unknown.length > 0) console.error(`[rescue-daemon] ⚠ 无法识别的参数（已忽略）：${args.unknown.join(" ")}`);
	mkdirSync(args.profile, { recursive: true });
	chdirStable(args.cwd); // 审计③ L2：不要把 profile/包目录当 cwd

	// L11：一次性令牌（每次启动随机生成）只注入页面 meta 与请求头，**不写日志、不落 profile 文件**
	const token = newApiToken();
	// v1.1.0 M2（契约 F1/F2）：桌面版渲染进程的页面来源是自定义协议 `dsh-app://app`，桌面页发来的写请求
	// Origin 会被同源白名单判成"跨站"→403。默认全关，只有 DSH_DRYDOCK_ALLOW_DESKTOP_ORIGIN=1 才多认这一个
	// 固定来源；令牌照旧校验（桌面令牌由宿主经 DSH_DRYDOCK_DESKTOP_TOKEN 同时交给服务与桌面页面）。
	const writeOriginPolicy = writeOriginPolicyFromEnv();
	const flight = createSingleFlight("rescue-write");
	// 1.2.0 E3/E4：启动时只读探测一次「外部备份能力」（缺目录是正常情况，不报错、不 spawn）。
	const backup = detectBackupCapability();
	const ctx = { profile: args.profile, dsh: args.dsh, cwd: args.cwd, port: args.port, launcherPort: launcherPortFromEnv(), flight, backup };
	const entryUrl = entryUrlOf(launcherPortFromEnv()) || "http://127.0.0.1:3081/";
	// A-02/D-01：页面按请求生成（每次随机 nonce），不再启动时生成一份复用。

	process.on("uncaughtException", (error) => {
		serverLog(`✗ 未捕获异常：${error && error.stack ? error.stack : String(error)}`);
		console.error(error);
		process.exit(1);
	});
	process.on("unhandledRejection", (reason) => serverLog(`✗ 未处理的 Promise 拒绝：${reason && reason.stack ? reason.stack : String(reason)}`));
	process.on("exit", (code) => serverLog(`进程退出：code ${code}（pid ${process.pid}，cwd ${process.cwd()}）`));

	const server = createServer(async (req, res) => {
		// 1.0.4：先预设安全头（页面/API/421/401/403 全部生效），再做 Host 校验，最后才路由。
		// 1.2.5 A-02：这里预设的是**非 HTML** 静态严格 CSP；HTML 页面分支会换成每请求 nonce 的页面 CSP。
		applySecurityHeaders(res);
		const url = new URL(req.url, "http://127.0.0.1");
		if (!isAllowedHost(req.headers.host, args.port)) {
			res.writeHead(421, { "Content-Type": "application/json; charset=utf-8" });
			res.end(JSON.stringify({ ok: false, code: 421, error: "Host 不被允许（仅接受回环地址）" }));
			return;
		}
		const pathname = url.pathname;
		// v1.1.0 M6（S6，P0 收尾）：CORS 预检分支 —— 必须排在路由与 `guardWriteRequest` **之前**
		// （预检请求按 CORS 规范不带令牌；桌面版页面来源 dsh-app://app 带 X-DSH-PM-Token 跨源 fetch 本端口时
		// 浏览器必定先发 OPTIONS）。来源被允许 → 204 + Allow-*（回显被允许的 Origin，绝不 *）；
		// 来源不被允许 → 403 且不回任何 Allow 头。既有 guardWriteRequest 判定一行未改。
		const allowDesktopApp = writeOriginPolicy.allowDesktopApp;
		const corsHeaders = corsResponseHeaders(req, { port: args.port, allowDesktopApp });
		if (corsHeaders) res.dshCorsHeaders = corsHeaders; // handleApi 的 json() 复用它给正式响应补 Allow-Origin + Vary
		const pre = corsPreflightResponse(req, { port: args.port, allowDesktopApp });
		if (pre) {
			res.writeHead(pre.status, pre.message ? { "Content-Type": "application/json; charset=utf-8", ...pre.headers } : { ...pre.headers });
			res.end(pre.message ? JSON.stringify({ ok: false, code: pre.status, error: pre.message }) : "");
			return;
		}
		if (pathname === "/" || pathname === "/rescue") {
			// A-02：页面响应头 CSP 与 <meta> CSP 用同一个每请求随机 nonce（覆盖入口预置的静态 CSP）。
			const pageNonce = randomBytes(18).toString("base64");
			res.setHeader("content-security-policy", rescuePageCsp(pageNonce));
			res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
			res.end(rescuePageHtml({ apiPrefix: "", enginePort: ENGINE_PORT, entryUrl, token, backup, nonce: pageNonce }));
			return;
		}
		// 写接口防护①②（L11）：Origin + 一次性令牌；读取接口（GET /api/status|verify）保持可被本地工具探测
		if (req.method === "POST") {
			const failure = guardWriteRequest(req, { port: args.port, token, ...writeOriginPolicy });
			if (failure) {
				res.writeHead(failure.status, { "Content-Type": "application/json; charset=utf-8", ...(res.dshCorsHeaders || {}) });
				res.end(JSON.stringify({ ok: false, code: failure.code, error: failure.message }));
				return;
			}
		}
		await handleApi(pathname, req.method, req, res, url, ctx);
	});

	server.on("error", (error) => {
		if (error.code === "EADDRINUSE") {
			// 审计③ L4/L12：不静默 +1 漂移端口（那会让救援页落到意料之外的端口）
			const owner = portOwner(args.port);
			const message = `[rescue-daemon] ✘ 端口 ${args.port} 已被占用（pid ${owner ?? "未知"}）。` +
				`为避免救援页落到意料之外的端口，本进程退出（exit 1）：请结束该进程，或 --port 指定其他端口。`;
			console.error(message);
			serverLog(message);
			process.exit(1);
		}
		console.error("daemon error:", error.message);
		serverLog(`daemon error: ${error.message}`);
		process.exit(1);
	});

	server.listen(args.port, "127.0.0.1", () => {
		console.log(`[rescue-daemon] 独立救援服务就绪：http://127.0.0.1:${args.port}/`);
		console.log(`[rescue-daemon] profile: ${args.profile}；cwd: ${process.cwd()}`);
		console.log(`[rescue-daemon] 引擎端口: ${ENGINE_PORT}（/api/start 会拉起 \`${args.dsh} web\`）`);
		console.log(`[rescue-daemon] 端口分工：启动器网页入口 = ${entryUrl}（已含 /rescue + /rescue/api/* 完整救援能力）；` +
			`本守护端口 ${args.port}（可用 --port / DSH_RESCUE_PORT 覆盖），仅作独立备份入口。浏览器主页请指向 ${entryUrl}`);
		serverLog(`服务就绪：http://127.0.0.1:${args.port}/（profile ${args.profile}，cwd ${process.cwd()}；启动器入口 ${entryUrl}）`);
	});

	// 心跳：让"守护是否还活着"有据可查（审计③ L3 同类问题）
	const heartbeat = setInterval(async () => {
		const engine = await engineHealth(ENGINE_PORT);
		serverLog(`心跳：${args.port} 救援页正常；引擎 ${ENGINE_PORT} ${engine.ok ? "正常" : "未就绪"}；pid ${process.pid}`);
	}, 10 * 60 * 1000);
	heartbeat.unref?.();

	return null; // 常驻
}

/** 只在"直接运行本文件"时执行入口（被 import 时不执行，便于测试）。语义与 bin/open-boot.mjs:776-792 完全对齐。 */
function isDirectRun() {
	if (process.env.DSH_LAUNCHER_IMPORT_ONLY === "1") return false;
	const entry = process.argv[1];
	// argv[1] 缺失（`node -e "import(...)"` / `--input-type=module -e`）说明不是"运行脚本"：
	// 此时若判成直接运行，会在 import 时就 bind 3081 / 写 profile 日志 / 占用事件循环。→ 一律不执行入口。
	if (!entry) return false;
	const norm = (p) => {
		try { return realpathSync(p).replace(/\\/g, "/").toLowerCase(); }
		catch { try { return resolve(p).replace(/\\/g, "/").toLowerCase(); } catch { return p; } }
	};
	return norm(entry) === norm(SELF);
}

if (isDirectRun()) {
	const code = main();
	if (code !== null) process.exit(code);
}

export { HELP_TEXT, PORT_DEFAULT, DRYDOCK_FAVICON_LINK, RESCUE_API_CSP, drydockLogoMarkSvg, handleApi, launchBackupRestore, listBackupRestoreTrust, main, parseArgs, rescuePageCsp, rescuePageHtml, trustBackupRestoreScript, untrustBackupRestoreScript };
