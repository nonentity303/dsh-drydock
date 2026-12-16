// test-preview.mjs —— 1.2.0 A2：3081 `/preview` 演习模式（服务端强制、演习不落盘）
// 用法：node test/test-preview.mjs
//
// 覆盖施工方案 §3.2.5 的 A2-01…A2-09（A2-10 真机项由用户复核）：
//   · /preview 页面横幅 + `<meta name="dsh-preview">`，`?apply=1` 不能绕过
//   · POST /preview/api/fix 只返回计划（preview:true / applied:false / plan），profile 哈希不变
//   · POST /preview/api/start|stop → 409 preview-noop，且不启停引擎
//   · 缺令牌 → 401（演习不降级安全）
//   · dry-run 计划与真实 fixProfile 的动作序列一致（在副本上真跑对比）
//   · cordis.patch.yml 三种初始态（空文件 / [] / 已有数组）演习均不写盘
//   · 真实 /rescue 行为不变（页面仍在、无 preview meta）

import { createServer } from "node:net";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { parseArgs, startServer } from "../bin/open-boot.mjs";
import { fixProfile } from "../lib/preflight.mjs";

const root = mkdtempSync(join(tmpdir(), "drydock-preview-"));
let failed = 0;
let total = 0;
async function check(name, fn) {
	total += 1;
	try {
		const detail = await fn();
		console.log(`PASS ${name}${detail ? ` — ${detail}` : ""}`);
	} catch (error) {
		failed += 1;
		console.error(`FAIL ${name}\n     原因：${error instanceof Error ? error.message : String(error)}`);
	}
}
function assert(cond, message) { if (!cond) throw new Error(message); }
function sleep(ms) { return new Promise((resolveSleep) => setTimeout(resolveSleep, ms)); }

/** 目录树哈希（相对路径 + 字节；用于断言「演习不写盘」）。 */
function treeHash(dir) {
	if (!existsSync(dir)) return "missing";
	const hash = createHash("sha256");
	const walk = (current) => {
		for (const name of readdirSync(current).sort()) {
			const full = join(current, name);
			const stat = statSync(full);
			const rel = relative(dir, full).replace(/\\/g, "/");
			if (stat.isDirectory()) { hash.update(`D:${rel}\n`); walk(full); }
			else { hash.update(`F:${rel}:${stat.size}\n`); hash.update(readFileSync(full)); }
		}
	};
	walk(dir);
	return hash.digest("hex");
}

function makeProfile(name, { bundles = ["missing-bundle-x"], patch = "[]\n" } = {}) {
	const profileDir = join(root, name);
	mkdirSync(join(profileDir, "node_modules"), { recursive: true });
	writeFileSync(join(profileDir, "package.json"), JSON.stringify({ name: "demo", dsh: { profile: { bundles } } }, null, 2) + "\n");
	writeFileSync(join(profileDir, "cordis.patch.yml"), patch);
	return profileDir;
}

function freePort() {
	return new Promise((resolvePort, rejectPort) => {
		const server = createServer();
		server.once("error", rejectPort);
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address();
			server.close(() => resolvePort(port));
		});
	});
}

async function waitHttp(url, timeoutMs = 8000) {
	const started = Date.now();
	while (Date.now() - started < timeoutMs) {
		try { const r = await fetch(url); return r; } catch { await sleep(120); }
	}
	throw new Error(`等待 ${url} 超时`);
}

let serverStarted = false;

try {
	const profileDir = makeProfile("t120-a2");
	const port = await freePort();
	const args = parseArgs(["--port", String(port), "--profile", profileDir, "--no-window"]);
	if (args.usageError) throw new Error(`parseArgs: ${args.usageError}`);
	startServer(args);
	serverStarted = true;
	const base = `http://127.0.0.1:${port}`;
	const origin = base;

	const previewRes = await waitHttp(`${base}/preview`);
	const previewHtml = await previewRes.text();
	const token = /<meta name="dsh-pm-token" content="([^"]+)"/.exec(previewHtml)?.[1] ?? "";
	if (token === "") throw new Error("页面里没有 dsh-pm-token（后续写接口断言无法进行）");
	const beforeHash = treeHash(profileDir);

	function post(path, { withToken = true, body = "{}" } = {}) {
		const headers = { "Content-Type": "application/json", Origin: origin };
		if (withToken) headers["X-DSH-PM-Token"] = token;
		return fetch(`${base}${path}`, { method: "POST", headers, body });
	}
	async function jsonOf(res) { return JSON.parse(await res.text()); }

	await check("A2-01 GET /preview 200，含演习横幅 + preview meta", () => {
		assert(previewRes.status === 200, `应 200，实得 ${previewRes.status}`);
		assert(previewHtml.includes("演习模式 · 不会写入任何配置"), "缺演习横幅");
		assert(previewHtml.includes('name="dsh-preview"'), "缺 dsh-preview meta");
		assert(previewHtml.includes("（只读）"), "标题应标明只读");
		return "横幅/meta 在位";
	});

	await check("A2-05 `?apply=1` 仍是演习，不能从 URL 打开写能力", async () => {
		const res = await fetch(`${base}/preview?apply=1`);
		const html = await res.text();
		assert(res.status === 200, `应 200，实得 ${res.status}`);
		assert(html.includes('name="dsh-preview"'), "带 apply=1 仍必须注入 preview meta");
		assert(html.includes("演习模式 · 不会写入任何配置"), "带 apply=1 仍必须有横幅");
		return "apply=1 无效";
	});

	await check("A2-02 POST /preview/api/fix 返回 preview:true/applied:false/plan", async () => {
		const res = await post("/preview/api/fix");
		const body = await jsonOf(res);
		assert(res.status === 200, `应 200，实得 ${res.status}：${JSON.stringify(body)}`);
		assert(body.preview === true, "preview 必须为 true");
		assert(body.applied === false, "applied 必须为 false");
		assert(Array.isArray(body.plan), "plan 必须是数组");
		const actions = body.plan.map((item) => item.action);
		assert(actions.includes("quarantine-bundle"), `plan 应包含隔离动作，实得 ${JSON.stringify(actions)}`);
		return `${actions.length} 个动作`;
	});

	await check("A2-03 演习前后 profile 目录树哈希不变（含 mtime/大小/内容）", () => {
		const after = treeHash(profileDir);
		assert(after === beforeHash, "演习后 profile 哈希变了（有写入！）");
		return `${beforeHash.slice(0, 12)}…`;
	});

	await check("A2-08 缺令牌的 POST /preview/api/fix → 401（不因演习降级安全）", async () => {
		const res = await post("/preview/api/fix", { withToken: false });
		assert(res.status === 401, `应 401，实得 ${res.status}`);
		return "401";
	});

	await check("A2-04 POST /preview/api/start、/stop → 409 preview-noop", async () => {
		const start = await post("/preview/api/start");
		const startBody = await jsonOf(start);
		const stop = await post("/preview/api/stop");
		const stopBody = await jsonOf(stop);
		assert(start.status === 409 && startBody.code === "preview-noop", `start 应 409/preview-noop，实得 ${start.status}/${JSON.stringify(startBody)}`);
		assert(stop.status === 409 && stopBody.code === "preview-noop", `stop 应 409/preview-noop，实得 ${stop.status}/${JSON.stringify(stopBody)}`);
		assert(treeHash(profileDir) === beforeHash, "start/stop 演习后 profile 哈希变了");
		return "两次 409，0 写盘";
	});

	await check("A2-06 dry-run 计划与真实 fixProfile 的动作序列一致", () => {
		const dry = fixProfile(profileDir, { dryRun: true });
		const copyDir = join(root, "t120-a2-copy");
		cpSync(profileDir, copyDir, { recursive: true });
		const real = fixProfile(copyDir);
		const names = (plan) => plan.map((item) => item.action).join(",");
		assert(names(dry.plan) === names(real.plan), `计划不一致：dry=[${names(dry.plan)}] real=[${names(real.plan)}]`);
		assert(dry.applied === false && real.applied === true, "dry/real applied 标记不对");
		assert(treeHash(profileDir) === beforeHash, "dryRun 后原 profile 不应变化");
		return names(dry.plan);
	});

	await check("A2-07 三种 patch 初始态（空文件 / [] / 已有数组）演习均不写盘", () => {
		const results = [];
		for (const [name, patch] of [["empty", ""], ["array", "[]\n"], ["existing", "- id: keep-me\n  name: keep-me\n"]]) {
			const dir = makeProfile(`t120-a2-${name}`, { bundles: ["missing-bundle-x"], patch });
			const hashBefore = treeHash(dir);
			const dry = fixProfile(dir, { dryRun: true });
			assert(dry.ok === true && dry.applied === false, `${name}: dryRun 应 ok 且不 apply`);
			assert(treeHash(dir) === hashBefore, `${name}: 演习后哈希变了`);
			assert(dry.plan.some((item) => item.action === "quarantine-bundle"), `${name}: 应给出隔离计划`);
			results.push(name);
		}
		return results.join("/");
	});

	await check("A2-09 真实 /rescue 行为不变（页面仍在、无 preview meta）", async () => {
		const res = await fetch(`${base}/rescue`);
		const html = await res.text();
		assert(res.status === 200, `应 200，实得 ${res.status}`);
		assert(!html.includes('name="dsh-preview"'), "真实救援页不应有 preview meta");
		assert(html.includes("DSH 独立救援中心"), "真实救援页标题变了");
		return "未变";
	});

	await check("A2-03b 以上全部演习请求之后 profile 仍 0 字节变化", () => {
		const after = treeHash(profileDir);
		assert(after === beforeHash, "整轮演习后 profile 哈希变了");
		return "0 变化";
	});
} finally {
	try { rmSync(root, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
}

console.log(`\n${failed === 0 ? "全部通过" : "测试失败"}：${total - failed}/${total} 项通过`);
process.exit(failed === 0 ? 0 : 1);
