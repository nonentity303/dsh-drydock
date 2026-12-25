#!/usr/bin/env node
import {profile as ddProfile, inProfile} from "./dd13-fixture.mjs";
/**
 * test-fix-g2-download.mjs — 1.2.5 G2 安全修复回归（C-01 未验证下载绕过 / C-04 归档解压上限）。
 *
 * 钉住的契约：
 *   C-01 默认 deny（security.unverifiedDownloads === "deny"）：
 *     - 源只给得出无法校验的下载地址（GitHub release 资产没有 digest）→
 *       updateBrowser 返回 status=failed、url=null；resolveDownloadUrl 返回 url=null；
 *       sidecar.pendingDownloads 不写入任何记录（不给可下载 URL、不入 pending）；
 *     - 仅有 size、没有 integrity/shasum 的 pending 记录被 checkDownloads 拒绝；
 *     - 记录标了 unverified 但配置仍是 deny → 仍拒绝（记录不能自证）；
 *     - 显式 allow + 记录 unverified → 允许安装（放行口径），且记录不再被默认流程当作已校验；
 *     - 有摘要（sha256）→ 正常给 URL、写 pending（unverified 非 true）、摘要一致才安装。
 *   C-04 压缩炸弹：
 *     - 解压输出超过 64MiB 的 .tgz 在 checkDownloads 里被当作"不是有效的 npm 包归档"拒绝，
 *       不崩溃、不调用安装（gunzipSync maxOutputLength 生效）。
 *
 * 全部用注入 fake fetch / 临时 profile 夹具，不联网、不跑 pnpm。
 * 用法：node test/test-fix-g2-download.mjs   （PASS 退出码 0，FAIL 退出码 1）
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { PluginManagerPro, __internals } from "../lib/index.js";

const net = __internals.network;

const failures = [];
let checks = 0;
const ok = (cond, label) => {
	checks += 1;
	if (cond) console.log(`[OK  ] ${label}`);
	else {
		failures.push(label);
		console.error(`[FAIL] ${label}`);
	}
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const makeCtx = (dir) => ({
	loader: { ctx: { baseUrl: pathToFileURL(dir + "/").href }, entries: () => [], resolve: () => void 0 },
	on: () => {},
	inject: (servs, okCb, failCb) => { if (typeof failCb === "function") failCb(); },
	logger: { info: () => {} },
	reflect: { provide: () => {} }
});

/** 造一个 512 字节 tar 头（ustar，普通文件）。 */
function tarHeader(name, size) {
	const header = Buffer.alloc(512, 0);
	header.write(name, 0, 100, "utf8");
	header.write("0000644", 100, 7, "ascii");
	header.write("0000000", 108, 7, "ascii");
	header.write("0000000", 116, 7, "ascii");
	header.write(size.toString(8).padStart(11, "0"), 124, 11, "ascii");
	header.write("00000000000", 136, 11, "ascii");
	header.write("        ", 148, 8, "ascii");
	header.write("0", 156, 1, "ascii");
	header.write("ustar", 257, 5, "ascii");
	header.write("00", 263, 2, "ascii");
	let checksum = 0;
	for (const byte of header) checksum += byte;
	header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
	return header;
}
/** 最小 npm 包归档：只含 package/package.json（name/version 可自定）。 */
function makePackageTgz(name, version) {
	const body = Buffer.from(JSON.stringify({ name, version, dsh: { bundle: "./cordis.patch.yml" } }), "utf8");
	const padding = Buffer.alloc((512 - (body.length % 512)) % 512, 0);
	return gzipSync(Buffer.concat([tarHeader("package/package.json", body.length), body, padding, Buffer.alloc(1024, 0)]));
}

const profileDir = ddProfile("dsh-g2-download-");
const dlDir = join(profileDir, "downloads");
mkdirSync(dlDir, { recursive: true });
writeFileSync(join(profileDir, "package.json"), JSON.stringify({
	name: "g2-download-profile",
	private: true,
	dependencies: { "victim-plugin": "1.0.0", "digest-plugin": "1.0.0", "verify-plugin": "1.0.0" }
}, null, 2) + "\n", "utf8");
writeFileSync(join(profileDir, "plugin-manager.json"), JSON.stringify({
	version: 2,
	sources: [
		{ name: "官方源 (npm)", url: "https://registry.npmjs.org", enabled: true, official: true, type: "registry" },
		{ name: "GitHub 官方仓库", url: "https://github.com/good/victim-plugin", enabled: true, official: true, type: "github" },
		{ name: "GitHub 官方仓库2", url: "https://github.com/good/digest-plugin", enabled: true, official: true, type: "github" },
		{ name: "GitHub 官方仓库3", url: "https://github.com/good/verify-plugin", enabled: true, official: true, type: "github" }
	],
	pendingDownloads: []
}, null, 2) + "\n", "utf8");
const svc = new PluginManagerPro(inProfile(makeCtx(profileDir)), { protectedEntries: [], settleTimeoutMs: 200 });
svc.downloadDir = () => dlDir;
let installCalls = [];
svc.installDownloadedArchive = async (file) => {
	installCalls.push(file);
	return { ok: true, message: null, added: [] };
};
const pendingOnDisk = () => JSON.parse(readFileSync(join(profileDir, "plugin-manager.json"), "utf8")).pendingDownloads;

// ================================================================ C-01：默认 deny 不得给 URL / 不得入 pending
console.log("== C-01：默认 deny 下 updateBrowser / resolveDownloadUrl / checkDownloads ==");
ok(svc.security.unverifiedDownloads === "deny", "默认 security.unverifiedDownloads === deny");

globalThis.fetch = async (input) => {
	const url = typeof input === "string" ? input : input?.url ?? String(input);
	if (url.startsWith("https://raw.githubusercontent.com/good/victim-plugin/")) return json({ name: "victim-plugin", version: "2.0.0" });
	if (url.startsWith("https://api.github.com/repos/good/victim-plugin/releases/latest")) {
		// 资产只有 size（或什么都没有），没有 digest → 无法校验
		return json({ tag_name: "v2.0.0", assets: [{ name: "victim-plugin-2.0.0.tgz", browser_download_url: "https://example.com/victim-plugin-2.0.0.tgz", size: 1234 }] });
	}
	if (url.startsWith("https://registry.npmjs.org/")) return json({}, 404);
	return json({}, 404);
};
net.resetNetworkState();
const c1 = await svc.updateBrowser(["victim-plugin"]);
const c1Item = c1.items[0];
ok(c1Item.status === "failed", `C1 默认 deny：updateBrowser 不给 need-download（status=${c1Item.status}）`);
ok(c1Item.url === null || c1Item.url === void 0, `C1 默认 deny：updateBrowser 不返回可下载 URL（url=${JSON.stringify(c1Item.url)}）`);
ok(typeof c1Item.message === "string" && c1Item.message.includes("摘要") && c1Item.message.includes("拒绝"), `C1 默认 deny：message 说明缺少摘要且已拒绝（${String(c1Item.message).slice(0, 50)}…）`);
ok(!svc.sidecar.pendingDownloads.some((item) => item.packageName === "victim-plugin"), "C1 默认 deny：sidecar.pendingDownloads 无记录");
ok(!pendingOnDisk().some((item) => item.packageName === "victim-plugin"), "C1 默认 deny：pending 未落盘");

const c2 = await svc.resolveDownloadUrl("victim-plugin");
ok(c2.url === null || c2.url === void 0, `C2 默认 deny：resolveDownloadUrl 不给 URL（url=${JSON.stringify(c2.url)}）`);
ok(typeof c2.message === "string" && c2.message.length > 0, "C2 默认 deny：resolveDownloadUrl 带拒绝说明");
ok(!svc.sidecar.pendingDownloads.some((item) => item.packageName === "victim-plugin"), "C2 默认 deny：resolveDownloadUrl 不写 pending 记录");

// 没有 pending 记录的 tgz 到 downloads → checkDownloads 拒绝，不安装
writeFileSync(join(dlDir, "victim-plugin-2.0.0.tgz"), makePackageTgz("victim-plugin", "2.0.0"));
installCalls = [];
const c3 = await svc.checkDownloads();
const c3Failed = c3.failed.find((item) => item.name === "victim-plugin-2.0.0.tgz");
ok(installCalls.length === 0 && c3Failed !== void 0 && c3Failed.message.includes("未找到来源记录"),
	`C3 默认 deny 且无 pending 记录 → 拒绝安装（calls=${installCalls.length}）`);

// ================================================================ C-01：显式 allow + 记录 unverified → 放行；deny 恢复后拒绝
console.log("== C-01：allow + unverified 的放行口径 ==");
svc.security.unverifiedDownloads = "allow";
// 清掉已缓存的 victim-plugin 结果，强制重新走一次下载解析（否则会沿用 deny 时缓存的 best）
net.resetNetworkState();
const c4 = await svc.updateBrowser(["victim-plugin"]);
const c4Item = c4.items[0];
ok(c4Item.status === "need-download" && c4Item.url === "https://example.com/victim-plugin-2.0.0.tgz",
	`C4 显式 allow：updateBrowser 返回 need-download + URL（status=${c4Item.status}）`);
// C3 拒绝时写过 .failed stamp（删它才是显式确认重试）；这里先清掉，验证 allow 路径真正放行
rmSync(join(dlDir, ".victim-plugin-2.0.0.tgz.failed"), { force: true });
const c4Rec = svc.sidecar.pendingDownloads.find((item) => item.packageName === "victim-plugin");
ok(c4Rec !== void 0 && c4Rec.unverified === true, `C4 显式 allow：pending 记录标 unverified=true（${String(c4Rec?.unverified)}）`);
ok(pendingOnDisk().some((item) => item.packageName === "victim-plugin" && item.unverified === true), "C4 unverified 标记已落盘（重启后仍能据此判定）");
installCalls = [];
const c5 = await svc.checkDownloads();
ok(installCalls.length === 1 && c5.installed.includes("victim-plugin-2.0.0.tgz"),
	`C5 显式 allow + 记录 unverified → 放行安装（calls=${JSON.stringify(installCalls)}）`);

// 恢复 deny：同样的无摘要记录（重置 .failed 后再放一个）→ 拒绝
svc.security.unverifiedDownloads = "deny";
writeFileSync(join(dlDir, "verify-plugin-1.0.0.tgz"), makePackageTgz("verify-plugin", "1.0.0"));
rmSync(join(dlDir, ".verify-plugin-1.0.0.tgz.failed"), { force: true });
svc.rememberPendingDownload({ url: "https://example.com/verify-plugin-1.0.0.tgz", packageName: "verify-plugin", version: "1.0.0", sourceName: "GitHub 官方仓库3", expect: { size: 1 }, unverified: true });
installCalls = [];
const c6 = await svc.checkDownloads();
const c6Failed = c6.failed.find((item) => item.name === "verify-plugin-1.0.0.tgz");
ok(installCalls.length === 0 && c6Failed !== void 0 && c6Failed.message.includes("没有可校验的完整性摘要"),
	`C6 deny 下即使记录标了 unverified 也拒绝（记录不能自证；calls=${installCalls.length}）`);

// ================================================================ C-01：有摘要的正常流程
console.log("== C-01：有摘要（sha256）的正常流程 ==");
const digestTgz = makePackageTgz("digest-plugin", "3.0.0");
const digestSha = createHash("sha256").update(digestTgz).digest("hex");
const digestSize = digestTgz.length;
globalThis.fetch = async (input) => {
	const url = typeof input === "string" ? input : input?.url ?? String(input);
	if (url.startsWith("https://raw.githubusercontent.com/good/digest-plugin/")) return json({ name: "digest-plugin", version: "3.0.0" });
	if (url.startsWith("https://api.github.com/repos/good/digest-plugin/releases/latest")) {
		return json({
			tag_name: "v3.0.0",
			assets: [{ name: "digest-plugin-3.0.0.tgz", browser_download_url: "https://example.com/digest-plugin-3.0.0.tgz", digest: `sha256:${digestSha}`, size: digestSize }]
		});
	}
	if (url.startsWith("https://registry.npmjs.org/")) return json({}, 404);
	return json({}, 404);
};
net.resetNetworkState();
const c7 = await svc.updateBrowser(["digest-plugin"]);
const c7Item = c7.items[0];
ok(c7Item.status === "need-download" && c7Item.url === "https://example.com/digest-plugin-3.0.0.tgz",
	`C7 有摘要：updateBrowser 正常给 URL（status=${c7Item.status}）`);
const c7Rec = svc.sidecar.pendingDownloads.find((item) => item.packageName === "digest-plugin");
ok(c7Rec !== void 0 && c7Rec.expect?.integrity === `sha256-${digestSha}` && c7Rec.unverified !== true,
	`C7 有摘要：pending 记录带 integrity 且未标 unverified（${JSON.stringify(c7Rec?.expect)}）`);
writeFileSync(join(dlDir, "digest-plugin-3.0.0.tgz"), digestTgz);
installCalls = [];
const c8 = await svc.checkDownloads();
ok(installCalls.length === 1 && c8.installed.includes("digest-plugin-3.0.0.tgz"),
	`C8 有摘要且一致 → 允许安装（calls=${JSON.stringify(installCalls)}）`);

// ================================================================ C-04：压缩炸弹
console.log("== C-04：归档解压上限（压缩炸弹） ==");
// 65 MiB 的零 → gzip 后只有几十 KB；解压输出超过 64MiB 上限，必须被当作无效归档拒绝且不崩
const bombBody = Buffer.alloc(70 * 1024 * 1024, 0);
const bomb = gzipSync(bombBody, { level: 1 });
bombBody.fill(0);
writeFileSync(join(dlDir, "bomb-plugin-1.0.0.tgz"), bomb);
ok(existsSync(join(dlDir, "bomb-plugin-1.0.0.tgz")) && bomb.length < 1024 * 1024, `C9 夹具：压缩炸弹 tgz ${bomb.length} 字节（解压后 70MiB）`);
installCalls = [];
let bombThrew = null;
let c9;
try {
	c9 = await svc.checkDownloads();
} catch (error) {
	bombThrew = error;
}
ok(bombThrew === null, `C9 压缩炸弹不抛异常炸穿 checkDownloads（${bombThrew ? String(bombThrew) : "ok"}）`);
const c9Failed = c9?.failed.find((item) => item.name === "bomb-plugin-1.0.0.tgz");
ok(installCalls.length === 0 && c9Failed !== void 0 && c9Failed.message.includes("不是有效的 npm 包归档"),
	`C9 压缩炸弹被视为无效归档拒绝（calls=${installCalls.length}，message=${String(c9Failed?.message)?.slice(0, 30)}…）`);
ok(existsSync(join(dlDir, ".bomb-plugin-1.0.0.tgz.failed")), "C9 写 .failed stamp");

// 头部声明 size 超出解压缓冲的畸形 tar 也返回 null/被拒绝，不越界读取
rmSync(join(dlDir, ".bomb-plugin-1.0.0.tgz.failed"), { force: true });
const truncated = gzipSync(Buffer.concat([tarHeader("package/package.json", 4096), Buffer.alloc(100, 0)]));
writeFileSync(join(dlDir, "truncated-plugin-1.0.0.tgz"), truncated);
installCalls = [];
const c10 = await svc.checkDownloads();
const c10Failed = c10.failed.find((item) => item.name === "truncated-plugin-1.0.0.tgz");
ok(installCalls.length === 0 && c10Failed !== void 0 && c10Failed.message.includes("不是有效的 npm 包归档"),
	`C10 头部声明大小超出实际数据的畸形 tar → 拒绝（calls=${installCalls.length}）`);

rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });

console.log(`\n${failures.length === 0 ? "PASS" : "FAIL"} ${checks - failures.length} / ${checks}`);
if (failures.length > 0) {
	console.error("失败项：\n - " + failures.join("\n - "));
	process.exit(1);
}
console.log("RESULT: PASS — C-01 默认 deny 不给可下载 URL / 不入 pending / 无摘要拒绝；allow+unverified 放行；有摘要正常；C-04 压缩炸弹与畸形 tar 被拒绝");
process.exit(0);
