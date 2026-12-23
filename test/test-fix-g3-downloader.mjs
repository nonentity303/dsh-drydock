// test-fix-g3-downloader.mjs — C-02 SSRF 防护回归（下载目标 host 白名单 + 私网/回环/链路本地/元数据地址拒绝）
// 用法: node test-fix-g3-downloader.mjs
//
// 不访问网络：DNS 用注入的假 resolver；HTTP 用桩 fetch（记录被请求的 URL，断言被拒的那一跳没有被请求）。
// 覆盖：checkDownloadHost 的 IP 字面量/IPv6/IPv4 变体/域名白名单/DNS 解析结果矩阵，
//       以及 downloadUrl 经假 fetch 的重定向链：私网/回环/链路本地/元数据/非白名单/协议降级/DNS rebinding/合法 CDN 放行。
import { createHash } from "node:crypto";
import { readFileSync, unlinkSync } from "node:fs";
import { checkDownloadHost, downloadUrl, ALLOWED_DOWNLOAD_HOSTS } from "../lib/downloader.js";

const checks = [];
const record = (name, ok, detail) => {
	checks.push({ name, ok: Boolean(ok), detail });
	console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === undefined ? "" : ` — ${detail}`}`);
};

const PUBLIC_V4 = "140.82.112.3";
const PUBLIC_V4_CDN = "185.199.108.154";
const PUBLIC_V6 = "2606:4700:4700::1111";

/** 假 resolver：只有给定 host 能解析，其余 NXDOMAIN。 */
function makeResolver(table) {
	const lookups = [];
	const resolver = async (host) => {
		lookups.push(host);
		const entry = table[host];
		if (entry === undefined) {
			const error = new Error(`getaddrinfo ENOTFOUND ${host}`);
			error.code = "ENOTFOUND";
			throw error;
		}
		return entry;
	};
	return { resolver, lookups };
}

const GITHUB_TABLE = {
	"github.com": [{ address: PUBLIC_V4, family: 4 }],
	"release-assets.githubusercontent.com": [{ address: PUBLIC_V4_CDN, family: 4 }],
	"objects.githubusercontent.com": [{ address: PUBLIC_V4_CDN, family: 4 }],
	"codeload.github.com": [{ address: PUBLIC_V4, family: 4 }],
	"registry.npmjs.org": [{ address: PUBLIC_V6, family: 6 }],
	"registry.npmmirror.com": [{ address: PUBLIC_V4_CDN, family: 4 }],
	"evil.example": [{ address: PUBLIC_V4, family: 4 }]
};

/** 单测一条 host 校验：默认允不允许。 */
async function expectHost(name, url, { allowInsecure = false, expectOk, reason }) {
	const { resolver } = makeResolver(GITHUB_TABLE);
	const verdict = await checkDownloadHost(url, { allowInsecure, resolver });
	if (expectOk) {
		record(name, verdict.ok === true, `期望放行，实际否决：${verdict.reason ?? ""}`);
	} else {
		record(name, verdict.ok === false && (reason === undefined || verdict.reason === reason), `期望拒绝（${reason ?? "任意原因"}），实际：${verdict.ok ? "放行" : verdict.reason}`);
	}
}

// ---------- 1) checkDownloadHost 单元矩阵 ----------
await expectHost("白名单 GitHub 主域 + 公网解析 → 放行", "https://github.com/owner/repo/releases/download/v1/x.tgz", { expectOk: true });
await expectHost("白名单 CDN 子域（release-assets.githubusercontent.com）→ 放行", "https://release-assets.githubusercontent.com/a/x.tgz?sig=1", { expectOk: true });
await expectHost("白名单 objects.githubusercontent.com → 放行", "https://objects.githubusercontent.com/a/x.tgz", { expectOk: true });
await expectHost("白名单 codeload.github.com → 放行", "https://codeload.github.com/o/r/tar.gz/main", { expectOk: true });
await expectHost("白名单 npm registry（IPv6 公网解析）→ 放行", "https://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz", { expectOk: true });
await expectHost("白名单 registry.npmmirror.com → 放行", "https://registry.npmmirror.com/pkg/-/pkg-1.0.0.tgz", { expectOk: true });
// DNS 解析结果矩阵（白名单域名被污染/解析到内网时必须拒绝）
{
	const { resolver } = makeResolver({ "github.com": [{ address: "127.0.0.1", family: 4 }] });
	const v = await checkDownloadHost("https://github.com/x.tgz", { resolver });
	record("白名单域名解析到 127.0.0.1 → 拒绝（DNS rebinding/loopback）", v.ok === false && v.reason === "loopback", v.reason ?? "放行");
}
{
	const { resolver } = makeResolver({ "github.com": [{ address: "169.254.169.254", family: 4 }] });
	const v = await checkDownloadHost("https://github.com/x.tgz", { resolver });
	record("白名单域名解析到 169.254.169.254 → 拒绝（link-local）", v.ok === false && v.reason === "link-local", v.reason ?? "放行");
}
{
	const { resolver } = makeResolver({ "github.com": [{ address: "10.0.0.1", family: 4 }] });
	const v = await checkDownloadHost("https://github.com/x.tgz", { resolver });
	record("白名单域名解析到 10.0.0.1 → 拒绝（private）", v.ok === false && v.reason === "private", v.reason ?? "放行");
}
{
	const { resolver } = makeResolver({ "github.com": [{ address: "::1", family: 6 }] });
	const v = await checkDownloadHost("https://github.com/x.tgz", { resolver });
	record("白名单域名解析到 ::1 → 拒绝（loopback）", v.ok === false && v.reason === "loopback", v.reason ?? "放行");
}
{
	const { resolver } = makeResolver({ "github.com": [{ address: "::ffff:192.168.1.10", family: 6 }] });
	const v = await checkDownloadHost("https://github.com/x.tgz", { resolver });
	record("白名单域名解析到 ::ffff:192.168.1.10 → 拒绝（IPv4 映射私网）", v.ok === false && v.reason === "private", v.reason ?? "放行");
}
{
	const { resolver } = makeResolver({ "github.com": [{ address: PUBLIC_V4, family: 4 }, { address: "10.1.2.3", family: 4 }] });
	const v = await checkDownloadHost("https://github.com/x.tgz", { resolver });
	record("白名单域名多 A 记录含一个私网 → 拒绝（任一非公网即拒）", v.ok === false && v.reason === "private", v.reason ?? "放行");
}
{
	const { resolver } = makeResolver({});
	const v = await checkDownloadHost("https://github.com/x.tgz", { resolver });
	record("白名单域名解析失败 → 拒绝（unresolvable，fail-closed）", v.ok === false && v.reason === "unresolvable", v.reason ?? "放行");
}
{
	const { resolver } = makeResolver({});
	const v = await checkDownloadHost("https://origin.invalid/x.tgz", { resolver });
	record("非白名单域名解析失败 → 拒绝（not-in-allowlist，fail-closed）", v.ok === false && v.reason === "not-in-allowlist", v.reason ?? "放行");
}
await expectHost("非白名单域名解析到公网 → 拒绝（not-in-allowlist）", "https://evil.example/x.tgz", { reason: "not-in-allowlist" });

// IP 字面量
await expectHost("127.0.0.1 默认 → 拒绝（loopback）", "https://127.0.0.1/x.tgz", { reason: "loopback" });
await expectHost("127.0.0.1 + allowInsecure → 放行（本地自建源/测试）", "https://127.0.0.1/x.tgz", { allowInsecure: true, expectOk: true });
await expectHost("10.0.0.5 + allowInsecure → 拒绝（private 不放行）", "https://10.0.0.5/x.tgz", { allowInsecure: true, reason: "private" });
await expectHost("172.16.0.1 + allowInsecure → 拒绝（private）", "https://172.16.0.1/x.tgz", { allowInsecure: true, reason: "private" });
await expectHost("192.168.1.1 + allowInsecure → 拒绝（private）", "https://192.168.1.1/x.tgz", { allowInsecure: true, reason: "private" });
await expectHost("169.254.169.254 默认 → 拒绝（link-local 云元数据）", "https://169.254.169.254/latest/meta-data/", { reason: "link-local" });
await expectHost("169.254.169.254 + allowInsecure → 仍拒绝（元数据一律拒绝）", "http://169.254.169.254/latest/meta-data/", { allowInsecure: true, reason: "link-local" });
await expectHost("0.0.0.0 → 拒绝（unspecified）", "https://0.0.0.0/x", { reason: "unspecified" });
await expectHost("224.0.0.1 → 拒绝（reserved 组播）", "https://224.0.0.1/x", { reason: "reserved" });
await expectHost("100.64.0.1 → 拒绝（CGNAT 私网）", "https://100.64.0.1/x", { reason: "private" });
await expectHost("198.18.0.1 → 拒绝（reserved 基准测试段）", "https://198.18.0.1/x", { reason: "reserved" });
await expectHost("公网 IP 字面量 → 拒绝（不在域名白名单）", "https://93.184.216.34/x.tgz", { reason: "ip-literal" });
await expectHost("[::1] 默认 → 拒绝（loopback）", "https://[::1]/x.tgz", { reason: "loopback" });
await expectHost("[::1] + allowInsecure → 放行", "https://[::1]/x.tgz", { allowInsecure: true, expectOk: true });
await expectHost("[::] → 拒绝（unspecified）", "https://[::]/x", { reason: "unspecified" });
await expectHost("[fe80::1] → 拒绝（link-local）", "https://[fe80::1]/x", { reason: "link-local" });
await expectHost("[fc00::1] → 拒绝（private 唯一本地）", "https://[fc00::1]/x", { reason: "private" });
await expectHost("[ff02::1] → 拒绝（reserved 组播）", "https://[ff02::1]/x", { reason: "reserved" });
await expectHost("localhost 默认 → 拒绝（loopback）", "https://localhost/x.tgz", { reason: "loopback" });
await expectHost("localhost + allowInsecure → 放行", "https://localhost/x.tgz", { allowInsecure: true, expectOk: true });
await expectHost("foo.local + allowInsecure → 拒绝（内网专用域名不放行）", "https://foo.local/x.tgz", { allowInsecure: true, reason: "loopback" });
await expectHost("x.internal + allowInsecure → 拒绝", "https://x.internal/x.tgz", { allowInsecure: true, reason: "loopback" });
await expectHost("十进制 IP（https://2130706433/）默认 → 拒绝", "https://2130706433/x.tgz", {});
await expectHost("十六进制 IP（https://0x7f000001/）默认 → 拒绝", "https://0x7f000001/x.tgz", {});
await expectHost("八进制 IP（https://0177.0.0.1/）默认 → 拒绝", "https://0177.0.0.1/x.tgz", {});

// ---------- 2) downloadUrl 经假 fetch 的重定向矩阵 ----------
const realFetch = globalThis.fetch;
const PAYLOAD = Buffer.from("g3-ssrf-regression-payload-0123456789");
const INTEGRITY = `sha256-${createHash("sha256").update(PAYLOAD).digest("base64")}`;
const createdFiles = [];

/** 假 fetch：按 URL 脚本返回 302 或 200；记录实际发起的请求。 */
function installFetch(script) {
	const calls = [];
	globalThis.fetch = async (url) => {
		calls.push(String(url));
		const handler = script[String(url)];
		if (handler === undefined) throw new Error(`unexpected fetch: ${url}`);
		if (handler.redirect) {
			return new Response(null, { status: handler.status ?? 302, headers: { location: handler.redirect } });
		}
		return new Response(handler.body ?? PAYLOAD, { status: handler.status ?? 200 });
	};
	return calls;
}

async function runDownload(url, options = {}) {
	const log = [];
	const result = await downloadUrl(url, (line) => log.push(line), { expect: { integrity: INTEGRITY }, ...options });
	if (result.file !== null) createdFiles.push(result.file);
	return { result, log };
}

const START = "https://github.com/owner/repo/releases/download/v1.0.0/pkg.tgz";
try {
	// A) 合法链：github.com → release-assets.githubusercontent.com（白名单 CDN）→ 200
	{
		const { resolver } = makeResolver(GITHUB_TABLE);
		const calls = installFetch({
			[START]: { redirect: "https://release-assets.githubusercontent.com/assets/pkg.tgz" },
			"https://release-assets.githubusercontent.com/assets/pkg.tgz": { body: PAYLOAD }
		});
		const { result } = await runDownload(START, { resolver });
		record("合法重定向链（GitHub → release-assets CDN）→ downloaded", result.status === "downloaded" && result.code === "ok", `${result.status}/${result.code}`);
		record("合法链两跳都被请求", calls.length === 2, `calls=${calls.length}`);
	}
	// B) 302 → 回环地址（https）→ blocked-host，且该跳未请求
	{
		const { resolver } = makeResolver(GITHUB_TABLE);
		const calls = installFetch({ [START]: { redirect: "https://127.0.0.1/a.tgz" } });
		const { result } = await runDownload(START, { resolver });
		record("302 → https://127.0.0.1 → blocked/blocked-host", result.status === "blocked" && result.code === "blocked-host", `${result.status}/${result.code}`);
		record("…文案指明第 2 跳重定向目标与回环拒绝", typeof result.message === "string" && result.message.includes("第 2 跳") && result.message.includes("回环"), result.message);
		record("…被拒的回环跳没有被请求", calls.length === 1, `calls=${JSON.stringify(calls)}`);
	}
	// C) 302 → 云元数据 169.254.169.254 → blocked-host，未请求
	{
		const { resolver } = makeResolver(GITHUB_TABLE);
		const calls = installFetch({ [START]: { redirect: "https://169.254.169.254/latest/meta-data/" } });
		const { result } = await runDownload(START, { resolver });
		record("302 → https://169.254.169.254 → blocked-host（云元数据）", result.status === "blocked" && result.code === "blocked-host", `${result.status}/${result.code}`);
		record("…文案含 169.254.169.254 与链路本地", typeof result.message === "string" && result.message.includes("169.254.169.254") && result.message.includes("链路本地"), result.message);
		record("…被拒的元数据跳没有被请求", calls.length === 1, `calls=${calls.length}`);
	}
	// D) 302 → 私网 10.0.0.9 → blocked-host
	{
		const { resolver } = makeResolver(GITHUB_TABLE);
		const calls = installFetch({ [START]: { redirect: "https://10.0.0.9/x.tgz" } });
		const { result } = await runDownload(START, { resolver });
		record("302 → https://10.0.0.9 → blocked-host（私网）", result.status === "blocked" && result.code === "blocked-host", `${result.status}/${result.code}`);
		record("…被拒的私网跳没有被请求", calls.length === 1, `calls=${calls.length}`);
	}
	// E) 302 → 非白名单公网主机 → blocked-host（not-in-allowlist）
	{
		const { resolver } = makeResolver(GITHUB_TABLE);
		const calls = installFetch({ [START]: { redirect: "https://evil.example/x.tgz" } });
		const { result } = await runDownload(START, { resolver });
		record("302 → 非白名单主机 evil.example → blocked-host", result.status === "blocked" && result.code === "blocked-host", `${result.status}/${result.code}`);
		record("…文案说明不在下载源白名单", typeof result.message === "string" && result.message.includes("白名单"), result.message);
		record("…非白名单跳没有被请求", calls.length === 1, `calls=${calls.length}`);
	}
	// F) 302 → http://127.0.0.1（无 allowInsecure）：协议门禁先于主机门禁 → blocked/insecure-url，未请求
	{
		const { resolver } = makeResolver(GITHUB_TABLE);
		const calls = installFetch({ [START]: { redirect: "http://127.0.0.1/a.tgz" } });
		const { result } = await runDownload(START, { resolver });
		record("302 → http://127.0.0.1（默认）→ blocked/insecure-url（协议降级优先）", result.status === "blocked" && result.code === "insecure-url", `${result.status}/${result.code}`);
		record("…降级跳没有被请求", calls.length === 1, `calls=${calls.length}`);
	}
	// G) allowInsecure:true 时 302 → http://169.254.169.254：协议放行但主机仍拒（元数据不放行）
	{
		const { resolver } = makeResolver(GITHUB_TABLE);
		const calls = installFetch({ [START]: { redirect: "http://169.254.169.254/latest/meta-data/" } });
		const { result } = await runDownload(START, { resolver, allowInsecure: true });
		record("allowInsecure:true 302 → http://169.254.169.254 → 仍 blocked-host", result.status === "blocked" && result.code === "blocked-host", `${result.status}/${result.code}`);
		record("…allowInsecure 下元数据跳没有被请求", calls.length === 1, `calls=${calls.length}`);
	}
	// H) DNS rebinding：首跳白名单域名解析到 127.0.0.1 → blocked-host，且根本没有 fetch
	{
		const { resolver } = makeResolver({ "github.com": [{ address: "127.0.0.1", family: 4 }] });
		const calls = installFetch({ [START]: { body: PAYLOAD } });
		const { result } = await runDownload(START, { resolver });
		record("首跳 github.com 解析到 127.0.0.1（DNS rebinding）→ blocked-host", result.status === "blocked" && result.code === "blocked-host", `${result.status}/${result.code}`);
		record("…被拒的首跳没有发起 fetch", calls.length === 0, `calls=${JSON.stringify(calls)}`);
	}
	// I) 重定向到白名单域名但 DNS 解析失败 → blocked-host（unresolvable，fail-closed）
	{
		const { resolver } = makeResolver({ "github.com": [{ address: PUBLIC_V4, family: 4 }] });
		const calls = installFetch({ [START]: { redirect: "https://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz" } });
		const { result } = await runDownload(START, { resolver });
		record("302 → 白名单域名但解析失败 → blocked-host（fail-closed）", result.status === "blocked" && result.code === "blocked-host", `${result.status}/${result.code}`);
		record("…解析失败的重定向跳没有被请求", calls.length === 1, `calls=${calls.length}`);
	}
	// J) 非白名单、不可解析的首跳一律拒绝（fail-closed，不给 fetch 二次解析机会）
	{
		const { resolver } = makeResolver(GITHUB_TABLE);
		const calls = installFetch({ "https://origin.invalid/start": { body: PAYLOAD } });
		const { result } = await runDownload("https://origin.invalid/start", { resolver });
		record("非白名单且解析失败的首跳 → blocked-host", result.status === "blocked" && result.code === "blocked-host", `${result.status}/${result.code}`);
		record("…被拒的首跳没有被请求", calls.length === 0, `calls=${calls.length}`);
	}
	// K) magnet 不经过 HTTP 主机门禁（仍按门禁 2 拒绝未校验 P2P）
	{
		const result = await downloadUrl("magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567", () => {});
		record("magnet 仍按门禁 2 拒绝（blocked/unverified，非 blocked-host）", result.status === "blocked" && result.code === "unverified", `${result.status}/${result.code}`);
	}
	// L) 静态断言：白名单与门禁接线在源码里
	const src = readFileSync(new URL("../lib/downloader.js", import.meta.url), "utf8");
	record("源码导出 ALLOWED_DOWNLOAD_HOSTS 并含 github.com / registry.npmjs.org / *.githubusercontent.com",
		src.includes("export const ALLOWED_DOWNLOAD_HOSTS") && ALLOWED_DOWNLOAD_HOSTS.includes("github.com") && ALLOWED_DOWNLOAD_HOSTS.includes("registry.npmjs.org") && src.includes('".githubusercontent.com"'));
	record("downloadHttp 每跳在 fetch 前调用 checkDownloadHost", /checkDownloadHost\(current,\s*\{\s*allowInsecure,\s*resolver\s*\}\)/.test(src) && /if \(!verdict\.ok\) throw hostBlockedError/.test(src));
	record("blocked-host 已列入返回值 code 文档", src.includes('"blocked-host"'));
} finally {
	globalThis.fetch = realFetch;
	for (const file of createdFiles) {
		try {
			unlinkSync(file);
		} catch {
			// 已删除/不存在
		}
	}
}

const failed = checks.filter((c) => !c.ok);
console.log(`\nRESULT: ${failed.length === 0 ? "PASS" : "FAIL"}`);
if (failed.length > 0) {
	console.log(`${failed.length}/${checks.length} 项失败：`);
	for (const f of failed) console.log(` - ${f.name}${f.detail === undefined ? "" : ` — ${f.detail}`}`);
	process.exitCode = 1;
}
