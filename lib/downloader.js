import { createRequire } from "node:module";
import { createReadStream, createWriteStream, mkdirSync, unlinkSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

const require = createRequire(import.meta.url);

/**
 * 通用下载器：适配主流下载链接方式。
 *  - http(s) 直链 -> fetch 流式下载（边写盘边算摘要，不整体读进内存）
 *  - magnet / .torrent -> P2P（优先本机 aria2c 外部进程，否则内置 webtorrent）
 *  - 外部下载器检测：aria2c（HTTP/magnet/torrent 全支持）、比特彗星等（无 CLI 时提示用户手动导入）
 *
 * 安全模型（CWE-494，配合 GitHub PR #4 的供应链加固；本文件负责「下载物完整性」这一环）：
 *  门禁 1 `allowInsecure`（默认 false）：明文 `http://` 默认拒绝 —— 连接不加密，内容可在传输中被篡改/劫持。
 *          重定向按 `redirect:"manual"` 逐跳校验（最多 5 跳）：任何一跳降级成明文都立刻拒绝，
 *          而不是只看跟随重定向后的最终 URL —— `https→http→https` 这种中间降级以前会漏掉（B 报告 S4-2）。
 *  门禁 2 `allowUnverified`（默认 false）：没有**内容摘要**（integrity/shasum）的下载默认拒绝 ——
 *          只给 `size` 不算校验：字节数不是内容摘要，控制内容的一方补齐长度即可通过（B 报告 S4-1）；
 *          显式 allowUnverified 放行时，回执只写「仅核对大小，未校验内容摘要」。
 *          P2P（magnet/.torrent）没有可比的摘要，同样默认拒绝。
 *  门禁 2b SSRF（C-02）：HTTP(S) 每一跳（首跳 + 重定向目标）都校验 host —— 必须在下载源白名单内
 *          （GitHub 资产/仓库与 npm registry 等，见 ALLOWED_DOWNLOAD_HOSTS），且 IP 字面量与 DNS 解析结果
 *          不得落在回环/私网/链路本地（含 169.254.169.254 元数据）/保留段；IP 字面量直接按地址段判，
 *          域名先解析再判（防 DNS rebinding）。`allowInsecure` 只放开 https→http 降级与回环地址（本地自建源/测试），
 *          私网/链路本地/元数据地址即便 allowInsecure 也一律拒绝。
 *  门禁 3 校验执行（只要给了期望就是强制）：下载完成即校验；摘要或大小不匹配 -> 删除已下载文件 + 失败。
 *
 * 返回值恒为 `{ status, file, message, code }`：
 *  - status: "downloaded" | "blocked" | "failed"
 *  - code:   "ok" | "insecure-url" | "unverified" | "invalid-expect" | "integrity-mismatch" |
 *            "size-mismatch" | "download-failed" | "p2p-unavailable" | "p2p-timeout" | "p2p-failed" |
 *            "unsupported-url" | "blocked-host"（SSRF 主机校验拒绝）| null（历史路径未标注时）
 */

/** 下载结果（保持 {status,file,message} 三字段兼容，额外附加 code 供机器判别）。 */
function makeResult(status, file, message, code = null) {
	return { status, file: file ?? null, message: message ?? null, code };
}

/** 摘要算法参数（长度以字节计）。 */
const DIGEST_BYTES = { sha512: 64, sha384: 48, sha256: 32, sha1: 20 };
/** 算法强度排序：SRI 多个算法并存时取最强可用者。 */
const ALGO_STRENGTH = { sha512: 4, sha384: 3, sha256: 2, sha1: 1 };

const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const P2P_TIMEOUT_MS = 10 * 60 * 1000;

/** 判断链接类型。 */
export function classifyUrl(url) {
	if (typeof url !== "string" || url === "") return "unknown";
	if (url.startsWith("magnet:")) return "magnet";
	const lower = url.toLowerCase();
	if (lower.startsWith("http://") || lower.startsWith("https://")) {
		return lower.endsWith(".torrent") ? "torrent" : "http";
	}
	if (lower.endsWith(".torrent")) return "torrent";
	return "unknown";
}

/** 日志/消息里截断超长 URL。 */
function shortenUrl(url) {
	const text = String(url ?? "");
	return text.length > 160 ? `${text.slice(0, 157)}…` : text;
}

/** 超时时长的中文展示。 */
function humanMs(ms) {
	if (ms >= 60000 && ms % 60000 === 0) return `${ms / 60000} 分钟`;
	if (ms >= 1000) return `${ms / 1000} 秒`;
	return `${ms} 毫秒`;
}

/** 删除文件（失败忽略）。 */
function safeUnlink(file) {
	try {
		unlinkSync(file);
	} catch {
		// ignore
	}
}

/** 门禁拒绝（在下载过程中发现，需要回传 code）。 */
class BlockedError extends Error {
	constructor(code, message) {
		super(message);
		this.name = "BlockedError";
		this.code = code;
	}
}

// ---------- 摘要解析：npm SRI / shasum ----------

/** 去掉 SRI 选项后缀（`sha512-xxx?foo` 里的 `?foo`）。 */
function stripSriOptions(payload) {
	const text = String(payload ?? "");
	const q = text.indexOf("?");
	return q === -1 ? text : text.slice(0, q);
}

/** 宽松 base64 解码（容忍缺省 padding 与 base64url 字符）；不是 base64 形态返回 null。 */
function decodeBase64Loose(text) {
	let body = String(text ?? "").trim().replace(/-/g, "+").replace(/_/g, "/");
	if (body === "" || !/^[A-Za-z0-9+/]+={0,2}$/.test(body)) return null;
	if (body.length % 4 !== 0) body += "=".repeat(4 - (body.length % 4));
	try {
		return Buffer.from(body, "base64");
	} catch {
		return null;
	}
}

/**
 * 把「某算法 + 摘要载荷」归一成 `{algo, hex}`；载荷既可以是十六进制，也可以是 base64。
 * 无法归一（长度/字符集/算法不支持）返回 null。
 */
function normalizeDigest(algo, payload) {
	const bytes = DIGEST_BYTES[algo];
	if (bytes === undefined) return null;
	const body = stripSriOptions(payload).trim();
	if (body === "") return null;
	// 1) 十六进制：长度正好等于 2*bytes 且全为 hex 字符
	if (body.length === bytes * 2 && /^[0-9a-fA-F]+$/.test(body)) return { algo, hex: body.toLowerCase() };
	// 2) base64 族：解出来正好 bytes 字节
	const decoded = decodeBase64Loose(body);
	if (decoded !== null && decoded.length === bytes) return { algo, hex: decoded.toString("hex") };
	return null;
}

/**
 * 解析 npm 风格 SRI 字符串：`sha512-<base64>`、`sha1-<base64>`，多个算法用空格分隔。
 * 返回全部可解析的条目（未排序，由调用方取最强）。
 */
function parseIntegrity(integrity) {
	if (typeof integrity !== "string" || integrity.trim() === "") return [];
	const entries = [];
	for (const token of integrity.trim().split(/\s+/)) {
		const match = /^(sha512|sha384|sha256|sha1)-(.+)$/i.exec(token);
		if (match === null) continue;
		const normalized = normalizeDigest(match[1].toLowerCase(), match[2]);
		if (normalized !== null) entries.push(normalized);
	}
	return entries;
}

/** 取最强算法（SRI 语义：支持的算法里最强的一个说了算）。 */
function pickStrongest(entries) {
	let best = null;
	for (const entry of entries) {
		if (best === null || ALGO_STRENGTH[entry.algo] > ALGO_STRENGTH[best.algo]) best = entry;
	}
	return best;
}

/**
 * 把调用方给的 `expect` 变成可执行的校验计划。
 * 返回 `{ size, hashes, problems, provided }`：
 *  - `provided:false` 表示调用方没给任何期望（门禁 2 会拒绝）
 *  - `problems` 非空表示期望本身不可用（如 integrity 拼错）—— 失败关闭，绝不当成「没给」
 */
function buildVerificationPlan(expect) {
	const plan = { size: null, hashes: [], problems: [], provided: false };
	if (expect === undefined || expect === null) return plan;
	if (typeof expect !== "object") {
		plan.provided = true;
		plan.problems.push("expect 必须是对象（{ integrity, shasum, size }）");
		return plan;
	}
	const given = (name) => expect[name] !== undefined && expect[name] !== null;
	if (!given("integrity") && !given("shasum") && !given("size")) return plan;
	plan.provided = true;
	if (given("size")) {
		const n = Number(expect.size);
		if (!Number.isInteger(n) || n < 0) plan.problems.push(`expect.size 不是非负整数（收到 ${JSON.stringify(expect.size)}）`);
		else plan.size = n;
	}
	if (given("shasum")) {
		const normalized = normalizeDigest("sha1", expect.shasum);
		if (normalized === null) plan.problems.push("expect.shasum 无法解析（应为 sha1 的 40 位十六进制，或等价的 base64）");
		else plan.hashes.push({ ...normalized, source: "expect.shasum" });
	}
	if (given("integrity")) {
		const parsed = parseIntegrity(expect.integrity);
		const strongest = pickStrongest(parsed);
		if (strongest === null) {
			plan.problems.push("expect.integrity 无法解析（应为 npm 风格 SRI，如 sha512-<base64> 或 sha1-<base64>，多算法空格分隔，取最强者）");
		} else {
			plan.hashes.push({ ...strongest, source: `expect.integrity(${strongest.algo})` });
		}
	}
	return plan;
}

/**
 * 校验下载结果。
 * @returns `{ok, code, message, verifiedAlgos}`；不匹配时 message 已说明「文件已删除」。
 */
function verifyDownload(outcome, plan) {
	const verifiedAlgos = [];
	if (plan.size !== null && outcome.bytes !== plan.size) {
		return {
			ok: false,
			code: "size-mismatch",
			verifiedAlgos,
			message: `校验失败：文件大小不匹配（期望 ${plan.size} 字节，实际 ${outcome.bytes} 字节）。已删除下载文件，未安装。`
		};
	}
	for (const entry of plan.hashes) {
		const actual = outcome.digests[entry.algo];
		if (typeof actual !== "string") {
			return {
				ok: false,
				code: "integrity-mismatch",
				verifiedAlgos,
				message: `校验失败：运行时无法计算 ${entry.algo} 摘要。已删除下载文件，未安装。`
			};
		}
		if (actual !== entry.hex) {
			return {
				ok: false,
				code: "integrity-mismatch",
				verifiedAlgos,
				message: `校验失败：${entry.algo} 摘要不匹配（期望 ${entry.hex.slice(0, 16)}…（来自 ${entry.source}），实际 ${actual.slice(0, 16)}…）。已删除下载文件，未安装。`
			};
		}
		verifiedAlgos.push(entry.algo);
	}
	return { ok: true, code: "ok", verifiedAlgos, message: null };
}

/** 在结果 message 后追加说明（不改 status/file/code）。 */
function decorate(result, suffix) {
	if (suffix === "" || result.message === null || result.message === undefined) return result;
	return { ...result, message: result.message + suffix };
}

// ---------- 外部下载器探测 / P2P ----------

/** 检测外部下载器（返回可执行名）。跨平台：Windows `where`，Linux/macOS `which`。 */
function detectExternal() {
	const lookup = process.platform === "win32" ? "where" : "which";
	const candidates = process.platform === "win32" ? ["aria2c.exe", "aria2c"] : ["aria2c"];
	for (const name of candidates) {
		try {
			const { spawnSync } = require("node:child_process");
			const result = spawnSync(lookup, [name], { encoding: "utf8", windowsHide: true });
			if (result.status === 0 && result.stdout.trim() !== "") return name;
		} catch {
			// 继续探测
		}
	}
	return null;
}

// ---------- 下载实现 ----------

/** 重定向跳数上限（含相对 Location）。 */
const MAX_REDIRECTS = 5;

/** HTTP 3xx 才算重定向（其余交给下面的状态码判定）。 */
function isRedirectStatus(status) {
	return status >= 300 && status < 400;
}

// ---------- SSRF 防护（C-02）：下载目标 host 白名单 + 私网/回环/链路本地地址拒绝 ----------

/**
 * 允许作为 HTTP(S) 下载源（首跳与重定向目标）的 host 白名单。
 * 与生产调用方实际使用的下载源保持一致：GitHub Release 资产（browser_download_url / codeload）、
 * GitHub 内容 CDN（*.githubusercontent.com，含 release-assets / objects / raw）与 npm registry。
 * 重定向到白名单之外的主机（例如攻击者控制的回显服务器或内网地址）一律拒绝。
 */
export const ALLOWED_DOWNLOAD_HOSTS = Object.freeze([
	"github.com",
	"api.github.com",
	"codeload.github.com",
	"raw.githubusercontent.com",
	"objects.githubusercontent.com",
	"release-assets.githubusercontent.com",
	"registry.npmjs.org",
	"registry.npmmirror.com"
]);

/** GitHub 内容 CDN 的子域（raw/objects/release-assets/gist 等都由 githubusercontent.com 承载）。 */
const ALLOWED_DOWNLOAD_HOST_SUFFIXES = Object.freeze([".githubusercontent.com"]);

/** 域名是否落在内置下载源白名单内。 */
function isAllowedDownloadHost(hostname) {
	const host = hostname.toLowerCase();
	return ALLOWED_DOWNLOAD_HOSTS.includes(host) || ALLOWED_DOWNLOAD_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

/** IPv4 点分字符串 -> 32 位无符号整数（非法返回 null）。 */
function ipv4ToUint(text) {
	const parts = String(text).split(".");
	if (parts.length !== 4) return null;
	let value = 0;
	for (const part of parts) {
		if (!/^\d{1,3}$/.test(part)) return null;
		const n = Number(part);
		if (n > 255) return null;
		value = value * 256 + n;
	}
	return value >>> 0;
}

/** IPv4（32 位整数）地址段分类：public | loopback | private | link-local | unspecified | reserved。 */
function classifyIpv4Uint(value) {
	const a = (value >>> 24) & 0xff;
	const b = (value >>> 16) & 0xff;
	const c = (value >>> 8) & 0xff;
	if (a === 0) return "unspecified"; // 0.0.0.0/8
	if (a === 10) return "private"; // 10/8
	if (a === 100 && b >= 64 && b <= 127) return "private"; // 100.64/10 CGNAT
	if (a === 127) return "loopback"; // 127/8
	if (a === 169 && b === 254) return "link-local"; // 169.254/16（含 169.254.169.254 云元数据）
	if (a === 172 && b >= 16 && b <= 31) return "private"; // 172.16/12
	if (a === 192 && b === 0 && c === 0) return "reserved"; // 192.0.0.0/24
	if (a === 192 && b === 0 && c === 2) return "reserved"; // 192.0.2.0/24 文档
	if (a === 192 && b === 168) return "private"; // 192.168/16
	if (a === 198 && (b === 18 || b === 19)) return "reserved"; // 198.18/15 基准测试
	if (a === 198 && b === 51 && c === 100) return "reserved"; // 198.51.100/24 文档
	if (a === 203 && b === 0 && c === 113) return "reserved"; // 203.0.113/24 文档
	if (a >= 224) return "reserved"; // 224/4 组播 + 240/4 保留 + 广播
	return "public";
}

/** IPv6 文本 -> 128 位 BigInt（非法返回 null；支持 :: 压缩与尾部内嵌 IPv4）。 */
function ipv6ToBigInt(text) {
	let s = String(text).toLowerCase();
	if (!s.includes(":")) return null;
	if (s.includes(".")) {
		const idx = s.lastIndexOf(":");
		if (idx < 0) return null;
		const v4 = ipv4ToUint(s.slice(idx + 1));
		if (v4 === null) return null;
		const hi = ((v4 >>> 16) & 0xffff).toString(16);
		const lo = (v4 & 0xffff).toString(16);
		s = `${s.slice(0, idx + 1)}${hi}:${lo}`;
	}
	const halves = s.split("::");
	if (halves.length > 2) return null;
	const parseGroups = (part) => (part === "" ? [] : part.split(":").map((group) => (/^[0-9a-f]{1,4}$/.test(group) ? parseInt(group, 16) : null)));
	const head = parseGroups(halves[0]);
	const tail = halves.length === 2 ? parseGroups(halves[1]) : [];
	if (head.includes(null) || tail.includes(null)) return null;
	let groups;
	if (halves.length === 2) {
		const fill = 8 - head.length - tail.length;
		if (fill < 0) return null;
		groups = [...head, ...new Array(fill).fill(0), ...tail];
	} else {
		if (head.length !== 8) return null;
		groups = head;
	}
	if (groups.length !== 8) return null;
	let value = 0n;
	for (const group of groups) value = (value << 16n) | BigInt(group);
	return value;
}

/** IPv6（128 位 BigInt）地址段分类。 */
function classifyIpv6BigInt(value) {
	if (value === 0n) return "unspecified"; // ::
	if (value === 1n) return "loopback"; // ::1
	const top96 = value >> 32n;
	// IPv4 映射（::ffff:a.b.c.d）与 NAT64（64:ff9b::/96）、旧式 IPv4-compatible（::a.b.c.d）
	if (top96 === 0xffffn || top96 === 0x0064ff9b0000000000000000n || (top96 === 0n && value > 1n && value <= 0xffffffffn)) {
		return classifyIpv4Uint(Number(value & 0xffffffffn));
	}
	const top16 = Number(value >> 112n);
	if ((top16 & 0xff00) === 0xff00) return "reserved"; // ff00::/8 组播
	if ((top16 & 0xfe00) === 0xfc00) return "private"; // fc00::/7 唯一本地
	if ((top16 & 0xffc0) === 0xfe80) return "link-local"; // fe80::/10 链路本地
	if (top16 === 0x2001 && Number(value >> 96n) === 0x20010db8) return "reserved"; // 2001:db8::/32 文档
	if ((value >> 64n) === 0x0100000000000000n) return "reserved"; // 100::/64 丢弃前缀
	return "public";
}

/**
 * 主机名（URL.hostname，已去掉方括号）如果是 IP 字面量则返回地址段分类，是域名则返回 null。
 * 带 `:` 或 `%`（IPv6 zone id）但不是合法 IP 的按 "invalid" 处理（拒绝）。
 */
function ipScopeOfHost(hostname) {
	const host = String(hostname).replace(/^\[|\]$/g, "");
	if (host.includes("%")) return "invalid";
	const kind = isIP(host);
	if (kind === 4) {
		const value = ipv4ToUint(host);
		return value === null ? "invalid" : classifyIpv4Uint(value);
	}
	if (kind === 6) {
		const value = ipv6ToBigInt(host);
		return value === null ? "invalid" : classifyIpv6BigInt(value);
	}
	if (host.includes(":")) return "invalid"; // 形如 IPv6 却解析失败
	return null; // 域名
}

/** 本机/内网专用域名（不应出现在公网下载链接里）。 */
function isLocalHostname(hostname) {
	const host = hostname.toLowerCase().replace(/\.$/, "");
	if (host === "localhost" || host.endsWith(".localhost")) return true;
	if (host === "local" || host.endsWith(".local")) return true;
	if (host.endsWith(".internal") || host.endsWith(".lan") || host.endsWith(".home.arpa")) return true;
	return false;
}

/** 地址段 -> 文案。 */
function scopeLabel(scope) {
	switch (scope) {
		case "loopback":
			return "回环";
		case "private":
			return "私网/内网";
		case "link-local":
			return "链路本地（含 169.254.169.254 云元数据）";
		case "unspecified":
			return "未指定";
		case "reserved":
			return "保留/组播";
		default:
			return "非公网";
	}
}

/** 默认 DNS 解析器：返回 `{address, family}[]`（解析失败 throw）。测试可注入 options.resolver 避免真实网络。 */
async function defaultResolveHosts(hostname) {
	return dnsLookup(hostname, { all: true, verbatim: true });
}

/** 归一 resolver 返回值（对象数组或字符串数组）为地址字符串数组；无法解析/为空返回 null。 */
function normalizeResolvedAddresses(value) {
	if (!Array.isArray(value)) return null;
	const addresses = [];
	for (const item of value) {
		if (typeof item === "string" && item !== "") addresses.push(item);
		else if (item !== null && typeof item === "object" && typeof item.address === "string" && item.address !== "") addresses.push(item.address);
		else return null;
	}
	return addresses.length > 0 ? addresses : null;
}

/**
 * 校验一次 HTTP(S) 下载请求的目标 host（SSRF 防护，C-02）。
 *
 * 规则：
 *  1. IP 字面量：回环地址仅在 `allowInsecure: true`（显式降级，本地自建源/测试）时放行；
 *     私网 / 链路本地（含 169.254.169.254）/ 未指定 / 保留段一律拒绝；公网 IP 字面量不在白名单内，拒绝。
 *  2. 域名：必须是内置下载源白名单（GitHub 资产/内容 CDN、npm registry 等）；不在白名单的域名一律拒绝
 *     （含解析失败/为空的情况，fail-closed，不给 fetch 留二次解析机会）。
 *  3. 白名单域名与其余可解析域名：解析后的任一 IP 属于非公网段 -> 拒绝（防 DNS rebinding 到内网）。
 *  4. `*.localhost` / `localhost`：仅 `allowInsecure: true` 时放行（本地测试服务器），默认拒绝。
 *
 * @param {string} url - 待请求（或重定向目标）的 URL。
 * @param {{allowInsecure?: boolean, resolver?: (host:string)=>Promise<unknown>, hopNo?: number}} [options]
 * @returns {Promise<{ok: true} | {ok: false, reason: string}>}（失败时 message 由调用方生成，见 formatHostDenial）
 */
export async function checkDownloadHost(url, options = {}) {
	const allowLoopback = options.allowInsecure === true;
	const resolver = typeof options.resolver === "function" ? options.resolver : defaultResolveHosts;
	let hostname;
	try {
		hostname = new URL(url).hostname;
	} catch {
		return { ok: false, reason: "bad-url" };
	}
	const host = hostname.toLowerCase().replace(/\.$/, "").replace(/^\[|\]$/g, "");
	if (host === "") return { ok: false, reason: "bad-url" };

	// 1) IP 字面量
	const literalScope = ipScopeOfHost(host);
	if (literalScope !== null) {
		if (literalScope === "public") return { ok: false, reason: "ip-literal", detail: host };
		if (literalScope === "loopback" && allowLoopback) return { ok: true };
		return { ok: false, reason: literalScope, detail: host };
	}

	// 2) 内网专用域名
	if (isLocalHostname(host)) {
		if (allowLoopback && (host === "localhost" || host.endsWith(".localhost"))) return { ok: true };
		return { ok: false, reason: "loopback", detail: host };
	}
	if (!isAllowedDownloadHost(host)) return { ok: false, reason: "not-in-allowlist", detail: host };

	// 3) DNS 解析（失败/为空按"解析失败"处理，fail-closed）
	let addresses = null;
	try {
		addresses = normalizeResolvedAddresses(await resolver(host));
	} catch {
		addresses = null;
	}
	if (addresses === null) return { ok: false, reason: "unresolvable", detail: host };
	for (const address of addresses) {
		const scope = ipScopeOfHost(address);
		if (scope !== "public") return { ok: false, reason: scope === null ? "invalid" : scope, detail: `${host} -> ${address}` };
	}
	return { ok: true };
}

/** 主机校验失败 -> BlockedError（code=blocked-host）。 */
function hostBlockedError(verdict, hopNo, url) {
	const hopTag = Number.isInteger(hopNo) && hopNo > 0 ? `第 ${hopNo} 跳${hopNo === 1 ? "" : "重定向"}目标主机` : "目标主机";
	const detail = verdict.detail ? `${verdict.detail}` : shortenUrl(url);
	let reasonText;
	switch (verdict.reason) {
		case "not-in-allowlist":
		case "ip-literal":
			reasonText = "不在允许的下载源白名单内（仅允许 GitHub 资产/内容 CDN 与 npm registry）";
			break;
		case "unresolvable":
			reasonText = "无法解析 DNS（下载源白名单内的主机必须可解析）";
			break;
		case "loopback":
			reasonText = "是回环地址或内网专用域名（默认拒绝）";
			break;
		case "private":
			reasonText = "是私网/内网地址（SSRF 防护，allowInsecure 也不放行）";
			break;
		case "link-local":
			reasonText = "是链路本地地址（含 169.254.169.254 云元数据端点，SSRF 防护，一律拒绝）";
			break;
		case "unspecified":
		case "reserved":
			reasonText = "是未指定/保留地址（SSRF 防护）";
			break;
		default:
			reasonText = "无法通过主机安全校验";
	}
	return new BlockedError(
		"blocked-host",
		`已拒绝下载：${hopTag} ${detail} ${reasonText}（${shortenUrl(url)}）。地址安全校验失败，未发起该跳请求。`
	);
}

/**
 * HTTP(S) 直链下载：fetch 流式写盘，同时**边写边算**摘要（不把响应体整体读进内存）。
 *
 * 重定向用 `redirect:"manual"` 自己逐跳跟随：原生 `redirect:"follow"` 会把
 * `https→http→https` 这样的中间降级直接抹平，只能看到最终 URL，降级就漏检了（B 报告 S4-2）。
 * 每一跳（首跳 + 重定向目标）都要过协议门禁（门禁 1）与主机白名单/私网地址门禁（门禁 2b）；
 * 最终落盘仍按调用方给的摘要/大小校验。
 * @returns `{bytes, digests}`：实际字节数与各算法摘要（hex）。
 */
async function downloadHttp(url, destFile, log, hashes, allowInsecure, options = {}) {
	let current = url; // 第 1 跳 = 调用方给的 URL
	let redirects = 0;
	let response = null;
	const resolver = typeof options.resolver === "function" ? options.resolver : defaultResolveHosts;
	// 所有跳共用同一个超时信号：总预算仍是 10 分钟，不会因为多跳变成 N 倍
	const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
	for (;;) {
		// 逐跳门禁 2b：本跳目标 host 必须是白名单下载源，且不得是回环/私网/链路本地/元数据地址
		const currentHop = redirects + 1;
		const verdict = await checkDownloadHost(current, { allowInsecure, resolver });
		if (!verdict.ok) throw hostBlockedError(verdict, currentHop, current);
		response = await fetch(current, { signal, redirect: "manual" });
		if (!isRedirectStatus(response.status)) break;
		const location = response.headers.get("location");
		// 本跳的响应体不读，显式 cancel，避免连接/流悬挂
		try {
			await response.body?.cancel();
		} catch {
			// ignore
		}
		if (location === null || location === "") throw new Error(`HTTP ${response.status} 重定向缺少 Location`);
		if (redirects >= MAX_REDIRECTS) {
			throw new Error(`重定向次数超过上限（${MAX_REDIRECTS} 跳），已中止（下一跳：${shortenUrl(location)}）`);
		}
		let next;
		try {
			// 相对 Location 必须按当前跳解析（RFC 7231 语义），不能字符串拼接
			next = new URL(location, current);
		} catch {
			throw new Error(`重定向目标无法解析：${shortenUrl(location)}`);
		}
		if (next.protocol !== "http:" && next.protocol !== "https:") {
			throw new Error(`重定向到不支持的协议 ${next.protocol}（${shortenUrl(next.href)}）`);
		}
		redirects += 1;
		const hopNo = redirects + 1; // 即将请求的那一跳（第 1 跳是调用方给的 URL）
		// 逐跳门禁 1：任何一跳降级成明文都立刻拒绝，并说明是第几跳
		if (!allowInsecure && next.protocol === "http:") {
			throw new BlockedError(
				"insecure-url",
				`已拒绝下载：第 ${hopNo} 跳重定向降级为明文 HTTP（${shortenUrl(next.href)}），连接未加密，内容可能被篡改。如确需下载请显式传入 allowInsecure: true。`
			);
		}
		log(`跟随重定向（第 ${hopNo} 跳）：${shortenUrl(next.href)}`);
		current = next.href;
	}
	if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
	if (response.body === null) throw new Error("空响应体");
	const hashStates = new Map(hashes.map((entry) => [entry.algo, createHash(entry.algo)]));
	const writer = createWriteStream(destFile);
	let bytes = 0;
	try {
		for await (const chunk of response.body) {
			const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			bytes += buf.length;
			for (const hash of hashStates.values()) hash.update(buf);
			if (!writer.write(buf)) await once(writer, "drain");
		}
		await new Promise((resolve, reject) => {
			writer.end((error) => (error ? reject(error) : resolve()));
		});
	} catch (error) {
		writer.destroy();
		throw error;
	}
	const digests = {};
	for (const [algo, hash] of hashStates) digests[algo] = hash.digest("hex");
	log(`HTTP 下载完成：${bytes} 字节${hashStates.size > 0 ? `，已流式计算 ${[...hashStates.keys()].join("/")}` : ""}`);
	return { bytes, digests };
}

/** 对已落盘文件做流式摘要（P2P 路径在调用方给了期望时用）。 */
async function hashFile(file, hashes) {
	const hashStates = new Map(hashes.map((entry) => [entry.algo, createHash(entry.algo)]));
	let bytes = 0;
	for await (const chunk of createReadStream(file)) {
		bytes += chunk.length;
		for (const hash of hashStates.values()) hash.update(chunk);
	}
	const digests = {};
	for (const [algo, hash] of hashStates) digests[algo] = hash.digest("hex");
	return { bytes, digests };
}

/** 通过外部下载器（aria2c）下载 http/magnet/torrent。 */
function downloadExternal(tool, url, destDir, log, timeoutMs) {
	return new Promise((resolve) => {
		const args = ["--dir", destDir, "--out", "p2p-download.bin", "--max-connection-per-server=16", "--seed-time=0", url];
		const child = spawn(tool, args, { windowsHide: true });
		let stderrTail = "";
		child.stderr?.on("data", (d) => {
			stderrTail = (stderrTail + String(d)).slice(-800);
		});
		const timer = setTimeout(() => {
			try {
				child.kill();
			} catch {
				// ignore
			}
			resolve(makeResult("failed", null, `外部下载器超时（${humanMs(timeoutMs)}）`, "p2p-timeout"));
		}, timeoutMs);
		child.on("error", (error) => {
			clearTimeout(timer);
			resolve(makeResult("failed", null, `无法启动 ${tool}: ${error.message}`, "p2p-failed"));
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			const file = join(destDir, "p2p-download.bin");
			if (code === 0) {
				resolve(makeResult("downloaded", file, `已通过 ${tool} 下载`, "ok"));
			} else {
				resolve(makeResult("failed", null, `${tool} 退出码 ${code}${stderrTail ? `：${stderrTail}` : ""}`, "p2p-failed"));
			}
		});
	});
}

/** 通过内置 webtorrent 下载 magnet/.torrent。 */
function downloadWebTorrent(url, destDir, log, timeoutMs) {
	return new Promise((resolve) => {
		let WebTorrent;
		try {
			WebTorrent = require("webtorrent");
		} catch {
			resolve(makeResult("failed", null, `未安装内置 P2P 客户端。请任选其一：\n1) 安装 aria2c 后重试（支持 HTTP/磁力/种子）\n2) 用比特彗星(BitComet)等下载工具手动导入：${url}\n3) 在插件目录执行 npm install webtorrent 启用内置 P2P`, "p2p-unavailable"));
			return;
		}
		const client = new WebTorrent({ dht: false });
		const timer = setTimeout(() => {
			try {
				client.destroy();
			} catch {
				// ignore
			}
			resolve(makeResult("failed", null, `P2P 下载超时（${humanMs(timeoutMs)}，可能无做种者）`, "p2p-timeout"));
		}, timeoutMs);
		client.on("error", (error) => {
			clearTimeout(timer);
			try {
				client.destroy();
			} catch {
				// ignore
			}
			resolve(makeResult("failed", null, `P2P 客户端错误: ${error.message}`, "p2p-failed"));
		});
		try {
			client.add(url, { path: destDir }, (torrent) => {
				torrent.on("done", () => {
					clearTimeout(timer);
					const file = torrent.files.length === 1
						? join(destDir, torrent.files[0].path)
						: join(destDir, torrent.name, torrent.files.find((f) => /\.(tgz|zip|tar\.gz)$/i.test(f.path))?.path ?? torrent.files[0].path);
					try {
						client.destroy();
					} catch {
						// ignore
					}
					resolve(makeResult("downloaded", file, "已通过内置 P2P 下载", "ok"));
				});
				torrent.on("error", (error) => {
					clearTimeout(timer);
					resolve(makeResult("failed", null, `P2P 种子错误: ${error.message}`, "p2p-failed"));
				});
			});
		} catch (error) {
			clearTimeout(timer);
			try {
				client.destroy();
			} catch {
				// ignore
			}
			resolve(makeResult("failed", null, `P2P 添加种子失败: ${error.message}`, "p2p-failed"));
		}
	});
}

// ---------- 统一入口 ----------

/** 创建本次下载的临时目录（门禁拒绝时不会创建，便于证明「没有碰网络/文件」）。 */
function makeDestDir() {
	const destDir = join(tmpdir(), `dsh-dl-${process.pid}-${randomUUID()}`);
	mkdirSync(destDir, { recursive: true });
	return destDir;
}

/** 归一超时参数（非法值回落默认）。 */
function normalizeTimeoutMs(value, fallback) {
	const n = Number(value);
	if (!Number.isFinite(n) || n <= 0) return fallback;
	return Math.min(Math.max(Math.floor(n), 100), 60 * 60 * 1000);
}

/**
 * 下载一个链接到临时目录（带完整性门禁）。
 *
 * @param {string} url - http(s) / magnet / .torrent 链接。
 * @param {(line: string) => void} [log] - 日志函数。
 * @param {object} [options] - 安全选项（全部可选，缺省即最严格）：
 * @param {{integrity?: string, shasum?: string, size?: number}} [options.expect]
 *        npm 风格内容期望：`integrity` 为 SRI（如 `sha512-<base64>`，可多算法空格分隔，取最强可解析者）；
 *        `shasum` 为 npm 的 `dist.shasum`（sha1，十六进制或等价 base64）；`size` 为字节数（给了就校验）。
 *        注意：**只有 integrity/shasum 才算「已校验」**，单独给 size 仍按未校验走门禁 2（大小不是内容摘要）。
 * @param {boolean} [options.allowInsecure=false] - 允许明文 `http://`（放行后 message 会标注「未经加密，内容可能被篡改」）。
 *        同时允许回环地址（127.0.0.0/8、::1、localhost）与 http 逐跳降级；私网/链路本地/云元数据地址不因它放行。
 * @param {boolean} [options.allowUnverified=false] - 允许「没有内容摘要」的下载（message 会标注「未校验来源」或「仅核对大小」）。
 * @param {number} [options.p2pTimeoutMs] - P2P 下载超时（默认 10 分钟；主要给测试/快速探测用）。
 * @param {(hostname: string) => Promise<Array<{address: string, family?: number}|string>>} [options.resolver]
 *        主机名 DNS 解析注入（C-02：默认 node:dns/promises lookup；测试用假 resolver，不访问网络）。
 * @returns {Promise<{status: "downloaded"|"blocked"|"failed", file: string|null, message: string|null, code: string|null}>}
 */
export async function downloadUrl(url, log = () => {}, options = {}) {
	const opts = options !== null && typeof options === "object" ? options : {};
	const kind = classifyUrl(url);
	if (kind === "unknown") return makeResult("failed", null, `不支持的下载链接：${shortenUrl(url)}`, "unsupported-url");

	const allowInsecure = opts.allowInsecure === true;
	const allowUnverified = opts.allowUnverified === true;
	const p2pTimeoutMs = normalizeTimeoutMs(opts.p2pTimeoutMs, P2P_TIMEOUT_MS);

	// 门禁 1：明文 HTTP（连接未加密 -> 内容可在传输中被篡改）
	if (/^http:\/\//i.test(url) && !allowInsecure) {
		const message = `已拒绝明文 HTTP 链接：${shortenUrl(url)}。连接未加密，下载内容可能在传输中被篡改或劫持，无法证明与发布者声明一致。如确需下载，请显式传入 allowInsecure: true；该链接未经加密，内容可能被篡改。`;
		log(message);
		return makeResult("blocked", null, message, "insecure-url");
	}

	// 期望解析：给了期望就必须能执行；期望本身坏了就失败关闭（绝不当成「没给」）
	const plan = buildVerificationPlan(opts.expect);
	if (plan.problems.length > 0) {
		const message = `未开始下载：期望的校验信息无法使用（${plan.problems.join("；")}）。已中止，未下载任何文件。`;
		log(message);
		return makeResult("failed", null, message, "invalid-expect");
	}
	const usable = plan.hashes.length > 0; // 「可用校验」只认内容摘要：size 不是摘要（见门禁 2）
	const sizeOnly = !usable && plan.size !== null;
	const isP2P = kind === "magnet" || kind === "torrent";

	// 门禁 2：无从校验（没有内容摘要）
	if (!usable && !allowUnverified) {
		let message;
		if (isP2P) {
			message = `已拒绝未校验的 P2P 下载（${kind}）：P2P 内容无法校验 —— 没有可与发布者声明比对的摘要，无法发现投毒或替换。放行方式：显式传入 allowUnverified: true（接受未校验来源），或改用能提供摘要的 HTTPS 直链并在 expect.integrity/expect.shasum 里给出摘要。`;
		} else if (sizeOnly) {
			// 只给 size：字节数不是内容摘要，控制内容的一方可轻易补齐相同长度 -> 等同于未校验
			message = `已拒绝未校验的下载：${shortenUrl(url)} 只给了大小（${plan.size} 字节），大小不是内容摘要 —— 控制内容的一方补齐相同长度即可通过，无法证明下载物与发布者声明一致（CWE-494）。放行方式：改用 npm 的 dist.integrity（SRI，如 sha512-<base64>）或 dist.shasum（sha1）作为 expect.integrity / expect.shasum；确实拿不到摘要时，显式传入 allowUnverified: true（回执只标注「仅核对大小，未校验内容摘要」）。`;
		} else {
			message = `已拒绝未校验的下载：${shortenUrl(url)} 未提供任何内容期望（expect.integrity / expect.shasum / expect.size），无法确认下载物与发布者声明一致，存在供应链投毒（CWE-494）风险。放行方式：调用方传入 npm 的 dist.integrity（SRI，如 sha512-<base64>）或 dist.shasum（sha1）作为 expect.integrity / expect.shasum；确实拿不到摘要时，显式传入 allowUnverified: true（接受未校验来源）。`;
		}
		log(message);
		return makeResult("blocked", null, message, "unverified");
	}

	const destDir = makeDestDir();

	if (kind === "http") {
		const destFile = join(destDir, "package.tgz");
		log(`${usable ? "校验下载" : sizeOnly ? "下载（仅核对大小，不校验内容摘要）" : "下载"}：${shortenUrl(url)}`);
		let outcome;
		try {
			outcome = await downloadHttp(url, destFile, log, plan.hashes, allowInsecure, { resolver: opts.resolver });
		} catch (error) {
			safeUnlink(destFile);
			if (error instanceof BlockedError) {
				log(error.message);
				return makeResult("blocked", null, error.message, error.code);
			}
			return makeResult("failed", null, `HTTP 下载失败: ${error instanceof Error ? error.message : String(error)}`, "download-failed");
		}
		const verified = verifyDownload(outcome, plan);
		if (!verified.ok) {
			// 校验失败必须删掉已下载文件，避免未校验内容留在磁盘上被误用
			safeUnlink(destFile);
			log(verified.message);
			return makeResult("failed", null, verified.message, verified.code);
		}
		const notes = [];
		if (verified.verifiedAlgos.length > 0) notes.push(`已通过 ${verified.verifiedAlgos.join("/")} 摘要校验`);
		// 有摘要时 size 是第二重校验；只有 size 时不能写成「校验通过」，只能如实写「仅核对大小」
		if (plan.size !== null) {
			notes.push(verified.verifiedAlgos.length > 0
				? `大小 ${outcome.bytes} 字节符合期望`
				: `仅核对大小 ${outcome.bytes} 字节，未校验内容摘要（调用方显式放行 allowUnverified）`);
		} else if (!usable) {
			notes.push("未校验来源（调用方显式放行 allowUnverified）");
		}
		if (allowInsecure && /^http:\/\//i.test(url)) notes.push("明文 HTTP 未经加密，内容可能被篡改");
		const message = `已通过 HTTP 直链下载${notes.length > 0 ? `（${notes.join("；")}）` : ""}`;
		return makeResult("downloaded", destFile, message, "ok");
	}

	// magnet / torrent：优先外部下载器（aria2c），否则内置 webtorrent
	const external = detectExternal();
	let result;
	if (external !== null) {
		log(`使用外部下载器 ${external} 下载 P2P 链接`);
		result = await downloadExternal(external, url, destDir, log, p2pTimeoutMs);
	} else {
		log("未检测到外部下载器（aria2c），使用内置 webtorrent 下载 P2P 链接");
		result = await downloadWebTorrent(url, destDir, log, p2pTimeoutMs);
	}
	if (result.status !== "downloaded" || result.file === null) return result;
	// 给了期望就照样校验 P2P 产物（比门禁放行更严格）
	if (plan.hashes.length > 0 || plan.size !== null) {
		let outcome;
		try {
			outcome = await hashFile(result.file, plan.hashes);
		} catch (error) {
			safeUnlink(result.file);
			return makeResult("failed", null, `P2P 产物校验失败: ${error instanceof Error ? error.message : String(error)}`, "integrity-mismatch");
		}
		const verified = verifyDownload(outcome, plan);
		if (!verified.ok) {
			safeUnlink(result.file);
			log(verified.message);
			return makeResult("failed", null, verified.message, verified.code);
		}
		const notes = [];
		if (verified.verifiedAlgos.length > 0) notes.push(`已通过 ${verified.verifiedAlgos.join("/")} 摘要校验`);
		if (plan.size !== null) {
			notes.push(verified.verifiedAlgos.length > 0
				? `大小 ${outcome.bytes} 字节符合期望`
				: `仅核对大小 ${outcome.bytes} 字节，未校验内容摘要（调用方显式放行 allowUnverified）`);
		}
		return decorate(result, `（${notes.join("；")}）`);
	}
	return decorate(result, "（未校验来源：调用方显式放行 allowUnverified；P2P 内容无法校验）");
}

/** 下载完成后清理临时文件。 */
export function cleanupDownload(file) {
	try {
		unlinkSync(file);
	} catch {
		// ignore
	}
}
