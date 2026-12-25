#!/usr/bin/env node
/**
 * test-fix-g1-rescue-xss.mjs — 1.2.5 G1/A-02、D-01、C-03 回归：
 *   ① 救援页 XSS：show() 改用 textContent，任何服务端文本（issues.reason / 路径 / 状态）里的
 *      `<img src=x onerror=...>` 都只显示为文本，不生成 DOM 元素、不执行脚本；
 *   ② CSP：救援页 `<script>` 带每请求随机 nonce，`<meta>` CSP 收紧 script-src（无 'unsafe-inline'），
 *      内联事件处理器（onclick）全部改为 addEventListener；
 *   ③ C-03：备份恢复不再自动 `cmd start <dir>\\点我恢复.bat`；只在 profile 内显式 pin 的 SHA-256
 *      与 rescue.mjs 一致时才用 node 拉起，.bat 只返回手动路径；确认 UI 显示绝对路径与来源。
 *
 * 用法：node test/test-fix-g1-rescue-xss.mjs
 * 退出码：0 = 全绿；1 = 有 FAIL。
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import {
	escapeHtmlBasic, launchBackupRestore, rescuePageHtml, trustBackupRestoreScript
} from "../bin/rescue-daemon.mjs";

const failures = [];
let checks = 0;
const ok = (name, cond, detail = "") => {
	checks++;
	if (cond) { console.log(`[OK  ] ${name}${detail ? ` — ${detail}` : ""}`); return; }
	failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
	console.error(`[FAIL] ${name}${detail ? ` — ${detail}` : ""}`);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// CI 临时目录可能以 8.3 短路径（RUNNER~1）传入；守护返回 realpathSync.native 的长路径，
// 断言也按 native 规范化后再比较（本地长路径下两者相同）。
const canonical = (p) => (typeof realpathSync.native === "function" ? realpathSync.native(p) : realpathSync(p));

// ---------------------------------------------------------------- 1. 页面结构：无内联事件、nonce CSP、无 innerHTML
console.log("== 1. 救援页 HTML：无 onclick、脚本带 nonce、meta CSP 收紧 ==");
const html = rescuePageHtml({ apiPrefix: "/rescue", enginePort: 3180, token: "t0ken" });
ok("不再有 onclick 内联事件处理器", !html.includes("onclick="));
ok("脚本不再使用 out.innerHTML", !html.includes("out.innerHTML"));
ok("页面里有 <meta http-equiv=\"Content-Security-Policy\">", html.includes('<meta http-equiv="Content-Security-Policy" content="'));
const metaMatch = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)"/);
const metaCsp = metaMatch ? metaMatch[1] : "";
ok("meta CSP 的 script-src 是 nonce（不含 'unsafe-inline'）", /script-src 'nonce-/.test(metaCsp) && !/script-src[^;]*'unsafe-inline'/.test(metaCsp), metaCsp);
ok("meta CSP 含 require-trusted-types-for 'script'", metaCsp.includes("require-trusted-types-for 'script'"));
const nonceMatch = metaCsp.match(/script-src 'nonce-([^']+)'/);
const nonce1 = nonceMatch ? nonceMatch[1] : "";
ok("nonce 长度 ≥ 16（随机，非固定占位）", nonce1.length >= 16, `${nonce1.length} chars`);
const scriptTags = html.match(/<script nonce="([^"]+)">/g) ?? [];
ok("所有 <script> 都带同一个 nonce（2 段脚本）", scriptTags.length === 2 && scriptTags.every((tag) => tag === `<script nonce="${nonce1}">`), scriptTags.join(" | "));
ok("meta CSP 的 nonce 与 <script nonce> 一致", html.includes(`content="default-src 'none'; script-src 'nonce-${nonce1}'`));
const html2 = rescuePageHtml({ apiPrefix: "/rescue", enginePort: 3180, token: "t0ken" });
const nonce2 = (html2.match(/<meta http-equiv="Content-Security-Policy" content="[^"]*script-src 'nonce-([^']+)'/) || [])[1] || "";
ok("两次生成页面用不同 nonce（每请求随机）", nonce1 !== nonce2 && nonce2.length >= 16);
ok("按钮改为 id + addEventListener 绑定", ["btnStart", "btnVerify", "btnFix", "btnStatus", "btnStop"].every((id) => html.includes(`id="${id}"`)) && html.includes('addEventListener("click"'));
ok("保留 (this) 调用形式（test-ux 的 ≥5 断言不回归）", (html.match(/\(this\)/g) ?? []).length >= 5, `${(html.match(/\(this\)/g) ?? []).length} 处`);

// ---------------------------------------------------------------- 2. jsdom 真实执行：XSS 载荷不变成元素
console.log("== 2. jsdom 执行页面脚本：issues.reason 里的 <img onerror> 不生成元素、不执行 ==");
const XSS_PAYLOAD = '<img src=x onerror="window.__xss=1"><script>window.__xssScript=1</script>';
const dom = new JSDOM(html, {
	runScripts: "dangerously",
	url: "http://127.0.0.1:3081/rescue",
	beforeParse(window) {
		window.fetch = async (input) => ({
			json: async () => String(input).includes("/api/verify")
				? { ok: true, issues: [{ name: 'evil|bundle', reason: XSS_PAYLOAD }] }
				: { ok: true }
		});
		window.confirm = () => true;
	}
});
try {
	await sleep(80); // 让内联脚本执行并挂好监听
	const doc = dom.window.document;
	const out = doc.getElementById("out");
	ok("页面脚本执行成功（按钮已挂监听、#out 存在）", out !== null && typeof dom.window.show === "function");
	doc.getElementById("btnVerify").click();
	await sleep(150);
	ok("点「运行检查」后 #out 内不生成 <img> 元素（onerror 无法触发）", out.querySelectorAll("img").length === 0);
	ok("点「运行检查」后 #out 内不生成 <script> 元素", out.querySelectorAll("script").length === 0);
	ok("载荷按字面文本显示（textContent 含 <img src=x onerror=...>）", out.textContent.includes("<img src=x onerror="), out.textContent.slice(0, 160));
	ok("载荷里的内联脚本未执行（window.__xssScript 未定义）", dom.window.__xssScript === undefined);
	ok("onerror 未执行（window.__xss 未定义）", dom.window.__xss === undefined);
	ok("#out 的 innerHTML 不含未转义的 <img", !out.innerHTML.includes("<img"));
	ok("#out 仍保留文本换行结构（plain text 以 \\n 分隔）", out.textContent.includes("evil|bundle") && out.textContent.includes("img src=x"));

	// show() 直接调用同样只能产生文本
	dom.window.show('<img src=y onerror="window.__xss2=1">', "bad");
	ok("show() 直接调用也不生成元素（textContent）", out.querySelectorAll("img").length === 0 && dom.window.__xss2 === undefined);
	ok("show() 后的文本是字面 <img src=y ...>", out.textContent.includes('<img src=y onerror="window.__xss2=1">'));
} finally {
	dom.window.close();
}

// ---------------------------------------------------------------- 3. C-03：备份恢复信任链
console.log("== 3. C-03：备份恢复只在 SHA-256 pin 匹配时用 node 拉起 rescue.mjs；.bat 不自动执行 ==");
// macOS /var→/private/var 会被备份恢复的 symlink 防护拒绝；临时根取规范真实路径。
const TMP_BASE = (() => { try { return realpathSync.native(tmpdir()); } catch { return tmpdir(); } })();
const base = mkdtempSync(join(TMP_BASE, "dsh-g1-backup-"));
const profile = join(base, "profile");
const backupDir = join(base, "backup-space & unicode-备份");
const batOnlyDir = join(base, "bat-only");
mkdirSync(profile, { recursive: true });
mkdirSync(backupDir, { recursive: true });
mkdirSync(batOnlyDir, { recursive: true });
const rescuePath = join(backupDir, "rescue.mjs");
const RESCUE_SRC = "// fake rescue script\nconsole.log('restore ok');\n";
writeFileSync(rescuePath, RESCUE_SRC, "utf8");
writeFileSync(join(batOnlyDir, "点我恢复.bat"), "@echo off\r\necho fake bat\r\n", "utf8");

const fakeSpawn = () => {
	const calls = [];
	const fn = (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { pid: 4321, unref() {} }; };
	fn.calls = calls;
	return fn;
};

try {
	// 3.1 未 pin → 拒绝，不 spawn
	const spawn1 = fakeSpawn();
	const unpinned = launchBackupRestore({ dir: backupDir, profile, spawnImpl: spawn1 });
	ok("未 pin：拒绝执行（code=backup-untrusted）", unpinned.ok === false && unpinned.code === "backup-untrusted", JSON.stringify(unpinned));
	ok("未 pin：没有 spawn 任何程序", spawn1.calls.length === 0);
	ok("未 pin：提示包含 profile 内 trust 文件路径", String(unpinned.message).includes("backup-trust.json"), String(unpinned.message));

	// 3.2 pin（trustBackupRestoreScript）后 → 允许，用 node 拉起 rescue.mjs
	const pinned = trustBackupRestoreScript({ profile, dir: backupDir });
	ok("trustBackupRestoreScript 生成 SHA-256 pin", pinned.ok === true && /^[0-9a-f]{64}$/.test(pinned.sha256 || ""), JSON.stringify(pinned));
	const spawn2 = fakeSpawn();
	const allowed = launchBackupRestore({ dir: backupDir, profile, spawnImpl: spawn2 });
	ok("已 pin 且哈希匹配：ok=true", allowed.ok === true, JSON.stringify(allowed));
	ok("用 node（process.execPath）直接运行 rescue.mjs（不走 cmd /c start / .bat）",
		spawn2.calls.length === 1 && spawn2.calls[0].cmd === process.execPath && spawn2.calls[0].args[0] === canonical(rescuePath),
		JSON.stringify(spawn2.calls));
	ok("spawn 选项 detached + stdio ignore", spawn2.calls[0].opts.detached === true && spawn2.calls[0].opts.stdio === "ignore");
	ok("返回 command 含绝对 rescue.mjs 路径与哈希", allowed.command.includes(canonical(rescuePath)) && allowed.sha256 === pinned.sha256, allowed.command);

	// 3.3 脚本被篡改 → 哈希不符拒绝
	writeFileSync(rescuePath, RESCUE_SRC + "require('child_process').execSync('calc');\n", "utf8");
	const spawn3 = fakeSpawn();
	const tampered = launchBackupRestore({ dir: backupDir, profile, spawnImpl: spawn3 });
	ok("脚本被篡改：拒绝执行（code=backup-hash-mismatch）", tampered.ok === false && tampered.code === "backup-hash-mismatch", JSON.stringify(tampered));
	ok("篡改后没有 spawn", spawn3.calls.length === 0);

	// 3.4 只有 .bat → 不自动执行，只给手动路径
	const spawn4 = fakeSpawn();
	const batOnly = launchBackupRestore({ dir: batOnlyDir, profile, spawnImpl: spawn4 });
	ok("只有 .bat：不自动执行（code=backup-manual-bat）", batOnly.ok === false && batOnly.code === "backup-manual-bat", JSON.stringify(batOnly));
	ok("没有 spawn cmd / start / bat", spawn4.calls.length === 0);
	ok("返回的提示包含 .bat 绝对路径（由用户手动确认运行）", String(batOnly.message).includes(join(canonical(batOnlyDir), "点我恢复.bat")), String(batOnly.message));

	// 3.5 非法/不存在的目录
	const spawn5 = fakeSpawn();
	const relative = launchBackupRestore({ dir: "relative\\backup", profile, spawnImpl: spawn5 });
	ok("相对路径：拒绝（code=backup-untrusted-dir）", relative.ok === false && relative.code === "backup-untrusted-dir", JSON.stringify(relative));
	const unc = launchBackupRestore({ dir: "\\\\server\\share\\backup", profile, spawnImpl: spawn5 });
	ok("UNC 路径：拒绝（code=backup-untrusted-dir）", unc.ok === false && unc.code === "backup-untrusted-dir", JSON.stringify(unc));
	const missing = launchBackupRestore({ dir: join(base, "does-not-exist"), profile, spawnImpl: spawn5 });
	ok("不存在的目录：拒绝（code=backup-missing）", missing.ok === false && missing.code === "backup-missing", JSON.stringify(missing));
	const empty = launchBackupRestore({ dir: "", profile, spawnImpl: spawn5 });
	ok("空目录：拒绝（code=backup-no-dir）", empty.ok === false && empty.code === "backup-no-dir", JSON.stringify(empty));
	ok("错误输入全程没有 spawn", spawn5.calls.length === 0);

	// 3.6 缺少 profile 上下文 → fail-closed
	writeFileSync(rescuePath, RESCUE_SRC, "utf8");
	const spawn6 = fakeSpawn();
	const noProfile = launchBackupRestore({ dir: backupDir, spawnImpl: spawn6 });
	ok("缺 profile 上下文：拒绝（无法校验 pin，fail-closed）", noProfile.ok === false && noProfile.code === "backup-untrusted" && spawn6.calls.length === 0, JSON.stringify(noProfile));
} finally {
	rmSync(base, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 4. 确认 UI：显示绝对路径与来源
console.log("== 4. 救援页恢复区块：显示目录、将执行的绝对路径、来源与 pin 说明 ==");
const backupInfo = { detected: true, dir: backupDir, lastArchiveAt: null, ageHours: null, scheduleHours: null };
const backupHtml = rescuePageHtml({ apiPrefix: "", enginePort: 3080, token: "t", backup: backupInfo });
ok("恢复区块显示备份目录（HTML 转义）", backupHtml.includes(escapeHtmlBasic(backupInfo.dir)));
ok("恢复区块显示将执行的绝对路径 rescue.mjs", backupHtml.includes(escapeHtmlBasic(join(backupInfo.dir, "rescue.mjs"))));
ok("恢复区块显示来源（服务器启动时只读探测）", backupHtml.includes("来源：服务器启动时只读探测（DSH_BACKUP_DIR 环境变量或默认候选目录）"));
ok("恢复区块显示 pin 文件路径与拒绝语义", backupHtml.includes("backup-trust.json") && backupHtml.includes("未 pin 或哈希不符一律拒绝"));
ok("恢复区块说明 .bat 不会被自动拉起", backupHtml.includes("「点我恢复.bat」不会被自动拉起"));
ok("确认文案（脚本内）包含目录/将执行/来源三项", backupHtml.includes("确认启动外部恢复程序？") && backupHtml.includes("备份目录：") && backupHtml.includes("将执行：") && backupHtml.includes("来源："));
ok("恢复按钮不再有内联 onclick（改 id=btnRestore）", backupHtml.includes('id="btnRestore"') && !backupHtml.includes('onclick="runBackupRestore'));
ok("演习模式下恢复按钮仍 disabled（E4-03 契约不回归）", rescuePageHtml({ apiPrefix: "/preview", enginePort: 3180, token: "t", preview: true, backup: backupInfo }).includes('disabled title="演习模式不拉起外部程序"'));
const escapedDir = escapeHtmlBasic(backupInfo.dir);
ok("backup.dir 中的 & 被转义进 HTML（不是裸 &）", backupHtml.includes(escapedDir) && !backupHtml.includes(`<code>${backupInfo.dir}</code>`), escapedDir);
const xssDir = "C:\\x\\</script><script>alert(1)</script>";
const xssBackupHtml = rescuePageHtml({ apiPrefix: "/rescue", enginePort: 3180, token: "t", backup: { detected: true, dir: xssDir } });
ok("backup.dir 含 </script> 时页面不被闭合（inlineJson 把 < 转成 \\u003c）",
	!xssBackupHtml.includes("</script><script>alert(1)</script>") && xssBackupHtml.includes("\\u003c/script>"),
	"注入片段未出现在原始 HTML 中");

console.log(failures.length === 0 ? `\nALL G1 RESCUE-XSS/C-03 TESTS PASSED (${checks} checks)` : `\n${failures.length}/${checks} FAILED:\n  - ${failures.join("\n  - ")}`);
process.exit(failures.length === 0 ? 0 : 1);
