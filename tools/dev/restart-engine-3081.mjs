#!/usr/bin/env node
/**
 * restart-engine-3081.mjs —— 通过 3081 官方 API 重启 3080 引擎（1.1.5 起收录为开发工具）。
 *
 * 为什么不用 `dsh web` 重开：3080 由 3081 启动器托管（单一所有者 + 看门狗），
 * 从外面 kill 再起会和看门狗的 `intent` 打架；官方 API 会先写 `intent=restart` 再走正规重启链。
 *
 * 鉴权（两道，缺一不可）：
 *   · 令牌：从 `GET http://127.0.0.1:<3081>/plugins` 页面里的 `<meta name="dsh-pm-token">` 取（每次启动都不同，不落盘）；
 *   · Origin：必须是同源 `http://127.0.0.1:<3081>`（strict 策略）。
 *
 * 用法：
 *   node tools/dev/restart-engine-3081.mjs [--port 3081] [--timeout 180] [--dry-run] [--json]
 * 退出码：0 就绪 / 1 失败或超时 / 2 用法错误
 *
 * ⚠ 这会**真的重启**用户正在用的引擎（约 10–12s 停机，见 docs/bench/停机预算基线）。只在明确要做时运行。
 */
const args = process.argv.slice(2);
const opts = { port: 3081, timeout: 180, dryRun: false, json: false };
for (let i = 0; i < args.length; i += 1) {
	const a = args[i];
	if (a === "--port") {
		const v = Number(args[++i]);
		if (!Number.isInteger(v) || v <= 0 || v > 65535) {
			console.error("用法错误：--port 需要 1-65535 的整数");
			process.exit(2);
		}
		opts.port = v;
	} else if (a === "--timeout") {
		const v = Number(args[++i]);
		if (!Number.isFinite(v) || v <= 0) {
			console.error("用法错误：--timeout 需要正数（秒）");
			process.exit(2);
		}
		opts.timeout = v;
	} else if (a === "--dry-run") opts.dryRun = true;
	else if (a === "--json") opts.json = true;
	else if (a === "--help" || a === "-h") {
		console.log("用法：node tools/dev/restart-engine-3081.mjs [--port 3081] [--timeout 180] [--dry-run] [--json]");
		process.exit(0);
	} else {
		console.error(`用法错误：未知参数 ${a}`);
		process.exit(2);
	}
}

const BASE = `http://127.0.0.1:${opts.port}`;
const origin = BASE;

async function readToken() {
	const res = await fetch(`${BASE}/plugins`, { headers: { accept: "text/html" }, signal: AbortSignal.timeout(15000) });
	const html = await res.text();
	const token = (html.match(/name="dsh-pm-token" content="([0-9a-f]+)"/) ?? [])[1];
	if (!token) throw new Error(`取不到 3081 页面令牌（HTTP ${res.status}，页面 ${html.length} 字节）`);
	return token;
}

async function status() {
	const res = await fetch(`${BASE}/api/status`, { signal: AbortSignal.timeout(15000) });
	return await res.json();
}

const report = (payload) => {
	if (opts.json) console.log(JSON.stringify(payload, null, 2));
	else {
		for (const line of payload.lines ?? []) console.log(line);
	}
};

try {
	const before = await status();
	if (opts.dryRun) {
		const token = await readToken();
		report({
			ok: true,
			dryRun: true,
			lines: [
				`3081 可读：app=${before.app} version=${before.version} engineUp=${before.engineUp} enginePort=${before.enginePort}`,
				`页面令牌可取得（长度 ${token.length}）—— 实际重启未执行（--dry-run）`,
				`真要重启：去掉 --dry-run`
			]
		});
		process.exit(0);
	}

	const token = await readToken();
	const startedAt = Date.now();
	const res = await fetch(`${BASE}/plugins/api/engine/restart`, {
		method: "POST",
		headers: { "content-type": "application/json", "X-DSH-PM-Token": token, origin },
		body: "{}",
		signal: AbortSignal.timeout(60000)
	});
	const text = (await res.text()).slice(0, 400);
	if (!res.ok) {
		report({ ok: false, phase: "restart", status: res.status, body: text, lines: [`✖ 重启请求被拒：HTTP ${res.status} ${text}`] });
		process.exit(1);
	}

	let last = null;
	const deadline = Date.now() + opts.timeout * 1000;
	while (Date.now() < deadline) {
		await new Promise((r) => setTimeout(r, 2000));
		try {
			last = await status();
		} catch {
			continue;
		}
		if (last.engineUp === true) break;
	}
	const ms = Date.now() - startedAt;
	const ok = last?.engineUp === true;
	report({
		ok,
		phase: ok ? "ready" : "timeout",
		ms,
		status: last,
		lines: ok
			? [`✔ 引擎已就绪（约 ${Math.round(ms / 1000)}s）：version=${last.version} enginePort=${last.enginePort} engineHttpStatus=${last.engineHttpStatus}`]
			: [`✖ ${opts.timeout}s 内未就绪；最后一次 /api/status = ${JSON.stringify(last).slice(0, 300)}`]
	});
	process.exit(ok ? 0 : 1);
} catch (error) {
	report({ ok: false, phase: "error", reason: error instanceof Error ? error.message : String(error), lines: [`✖ 失败：${error instanceof Error ? error.message : String(error)}`] });
	process.exit(1);
}
