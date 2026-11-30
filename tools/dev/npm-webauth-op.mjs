#!/usr/bin/env node
/**
 * tools/dev/npm-webauth-op.mjs — 用「安全密钥 / Windows Hello」完成**任意 npm 写操作**的 2FA。
 *
 * 为什么需要它：npm 11 在账号开启 auth-and-writes 时，`npm unpublish` 等写操作会返回 EOTP，
 * 但 CLI 把认证链接打码成 `https://www.npmjs.com/auth/cli/***`，复制不出来。
 * 本脚本复刻 publish-webauth 的做法：先发一个**无害探测**（PUT 不存在版本，必然被拒），
 * 从响应头 `npm-notice` 取**未打码**的认证链接 → 打开浏览器 → 轮询重试目标命令直到成功/超时。
 *
 * 用法：
 *   node tools/dev/npm-webauth-op.mjs -- unpublish dsh-drydock@1.1.0 --force
 *   node tools/dev/npm-webauth-op.mjs --wait 240 -- publish --tag latest
 *
 * 退出码：0 = 目标命令成功；1 = 失败/超时；2 = 用法错误或找不到可发布 token。
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const argv = process.argv.slice(2);
const sep = argv.indexOf("--");
if (sep < 0 || sep === argv.length - 1) {
	console.error("用法：node tools/dev/npm-webauth-op.mjs -- <npm 子命令与参数>");
	process.exit(2);
}
const npmArgs = argv.slice(sep + 1);
const waitIdx = argv.indexOf("--wait");
const WAIT_S = waitIdx >= 0 && waitIdx < sep ? Number(argv[waitIdx + 1] || 240) : 240;
const NO_OPEN = argv.includes("--no-open");

const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const REG = "https://registry.npmjs.org";
const UA = `npm/11.19.0 node/${process.versions.node} win32 x64`;

const grabToken = (file) => {
	if (!existsSync(file)) return null;
	const m = readFileSync(file, "utf8").match(/_authToken\s*=\s*(\S+)/);
	return m ? m[1] : null;
};
const token = grabToken(join(ROOT, ".npmrc")) ?? grabToken(join(homedir(), ".npmrc"));
if (!token) {
	console.error("✘ 找不到 _authToken（项目或用户 .npmrc）");
	process.exit(2);
}

const PROBE_BODY = JSON.stringify({
	_id: `${pkg.name}@0.0.0-probe`,
	name: pkg.name,
	version: "0.0.0-probe",
	description: "auth probe",
	"dist-tags": { latest: "0.0.0-probe" },
	versions: { "0.0.0-probe": { name: pkg.name, version: "0.0.0-probe" } },
	_attachments: {}
});

const probe = async () => {
	const res = await fetch(`${REG}/${pkg.name}`, {
		method: "PUT",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "npm-command": "publish", "user-agent": UA },
		body: PROBE_BODY
	});
	return { status: res.status, notice: res.headers.get("npm-notice") };
};

const openBrowser = (url) => {
	if (NO_OPEN) return;
	try {
		spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" }).unref();
		console.log("   （已尝试用默认浏览器打开；没弹出请手动复制上面的网址）");
	} catch {
		console.log("   ✘ 自动打开失败，请手动复制上面的网址");
	}
};

/**
 * Windows 的 `shell:true` 会把参数**直接拼进命令行**：`>=` / `<` 会被 cmd 当成重定向
 * （实测：`npm deprecate "dsh-drydock@>=1.1.1 <1.1.3" "..."` → `The system cannot find the file specified.`），
 * 带空格的参数也会被拆开。这里按 cmd 规则给需要的参数加引号。
 */
const quoteForShell = (arg) => {
	const text = String(arg);
	if (text === "") return '""';
	return /[\s"'<>&|^()]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

const runNpm = () => {
	const env = { ...process.env, npm_config_cache: join(ROOT, ".npm-cache") };
	const r =
		process.platform === "win32"
			? spawnSync(["npm", ...npmArgs].map(quoteForShell).join(" "), { cwd: ROOT, encoding: "utf8", shell: true, env })
			: spawnSync("npm", npmArgs, { cwd: ROOT, encoding: "utf8", env });
	return { code: r.status, out: `${r.stdout || ""}${r.stderr || ""}` };
};

console.log(`目标命令：npm ${npmArgs.join(" ")}`);
console.log(`包：${pkg.name}@${pkg.version}`);

const p = await probe();
if (p.status === 401 && !p.notice) {
	console.log("  该 token 已通过认证（无 2FA 挑战），直接执行目标命令…");
} else if (p.status === 401 && p.notice) {
	const url = p.notice.replace(/^Open\s+/, "").replace(/\s+to use your security key.*$/, "").trim();
	console.log("用安全密钥（Windows Hello）完成认证：");
	console.log("  " + url + "\n");
	writeFileSync(join(ROOT, "auth-url-last.txt"), url + "\n", "utf8");
	openBrowser(url);
} else {
	console.error(`✘ 探测未得到 2FA 挑战（HTTP ${p.status}）。token 可能无效/无写权限。`);
	process.exit(2);
}

const deadline = Date.now() + WAIT_S * 1000;
let attempt = 0;
for (;;) {
	attempt++;
	const r = runNpm();
	if (r.code === 0) {
		console.log(`✅ 第 ${attempt} 次尝试成功：npm ${npmArgs.join(" ")}`);
		process.exit(0);
	}
	const blob = r.out;
	if (/EOTP|one-time password|auth\/cli/i.test(blob)) {
		if (Date.now() >= deadline) {
			console.error(`\n✘ 等待认证超时（${WAIT_S}s），最后一次输出：\n${blob.slice(-800)}`);
			process.exit(1);
		}
		const wait = 20000;
		console.log(`  …第 ${attempt} 次仍待认证，${wait / 1000}s 后重试`);
		await new Promise((resolveWait) => setTimeout(resolveWait, wait));
		continue;
	}
	console.error(`\n✘ 目标命令失败（exit ${r.code}）：\n${blob.slice(-1200)}`);
	process.exit(1);
}
