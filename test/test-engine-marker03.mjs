// test-engine-marker03.mjs — 0.3 引擎 HTTP 身份指纹（2026-12-24 真机回归）
//
// 背景：DSH 0.3.0-rc.5 未登录时 GET / 返回 401 + 登录/设备配对页（<title>Connect to this Host</title>、
// <dsh-device-pairing> 自定义元素），不含 0.2.x 的四个旧指纹。engineHealth 因此判活着的 0.3 引擎
// 为「不是 dsh 引擎（HTTP 握手失败）」→ 3081 engineUp=false，watchdog 反复尝试重启。
// 本测试用本地 HTTP 夹具锁住两侧口径：0.2 旧页 / 0.3 新页都认，陌生页不认。
import { createServer } from "node:http";
import { engineHealth, httpProbe } from "../lib/enginectl.mjs";

let passed = 0;
let failed = 0;
function ok(name, cond, detail = "") {
	if (cond) { passed++; console.log(`PASS  ${name}`); }
	else { failed++; console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`); }
}

const OLD_AUTH = "dsh web authentication required";
const OLD_200 = '<!doctype html><html><head><title>DeepSeek Harness</title></head><body><script>window.__DSH_BOOT__={}</script></body></html>';
const NEW_401_03 = '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Connect to this Host</title><style>body{font-family:system-ui}</style></head><body><section><form id="token-form"><button id="token-submit" type="submit">Continue</button></form><dsh-device-pairing><noscript><p>JavaScript is required to request device pairing.</p></noscript></dsh-device-pairing></section></body></html>';
const UNRELATED = '<!doctype html><html><head><title>hello</title></head><body><h1>some other app</h1></body></html>';

async function serve(handler) {
	const server = createServer(handler);
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { port: server.address().port, close: () => new Promise((resolve) => server.close(resolve)) };
}

const srv = await serve((req, res) => {
	if (req.url === "/old401") { res.writeHead(401, { "Content-Type": "text/html" }); res.end(`<h1>401</h1><p>${OLD_AUTH}</p>`); return; }
	if (req.url === "/old200") { res.writeHead(200, { "Content-Type": "text/html" }); res.end(OLD_200); return; }
	if (req.url === "/new401") { res.writeHead(401, { "Content-Type": "text/html; charset=utf-8" }); res.end(NEW_401_03); return; }
	if (req.url === "/unrelated") { res.writeHead(200, { "Content-Type": "text/html" }); res.end(UNRELATED); return; }
	res.writeHead(404); res.end("nope");
});
try {
	// httpProbe 的 path 可指定；engineHealth 固定测 "/"。用一个按 path 分流的服务器不行 ——
	// 用多个端口/服务器分别夹具（下面每个用例单开一个 server）。
	ok("0.2 401 旧指纹页：engineHealth 认（既有行为不变）", (await (async () => { const s = await serve((q, r) => { r.writeHead(401); r.end(`<p>${OLD_AUTH}</p>`); }); try { const h = await engineHealth(s.port, 2000); return h.ok === true && h.status === 401 && h.marker === OLD_AUTH; } finally { await s.close(); } })()));
	ok("0.2 200 登录页（__DSH_BOOT__）：engineHealth 认（既有行为不变）", (await (async () => { const s = await serve((q, r) => { r.writeHead(200); r.end(OLD_200); }); try { return (await engineHealth(s.port, 2000)).ok === true; } finally { await s.close(); } })()));
	ok("0.3 401 登录/配对页：engineHealth 认（本次修复）", (await (async () => { const s = await serve((q, r) => { r.writeHead(401, { "Content-Type": "text/html; charset=utf-8" }); r.end(NEW_401_03); }); try { const h = await engineHealth(s.port, 2000); return h.ok === true && h.status === 401 && h.marker === "<dsh-device-pairing>"; } finally { await s.close(); } })()));
	ok("0.3 401 页仅含标题 Connect to this Host：也认（第二指纹）", (await (async () => { const s = await serve((q, r) => { r.writeHead(401); r.end('<title>Connect to this Host</title><p>login</p>'); }); try { const h = await engineHealth(s.port, 2000); return h.ok === true && h.marker === "Connect to this Host"; } finally { await s.close(); } })()));
	ok("无关 200 页面（无任何 dsh 指纹）：engineHealth 不认", (await (async () => { const s = await serve((q, r) => { r.writeHead(200); r.end(UNRELATED); }); try { return (await engineHealth(s.port, 2000)).ok === false; } finally { await s.close(); } })()));
	ok("裸 401 无指纹：不认（不把任意 401 当引擎）", (await (async () => { const s = await serve((q, r) => { r.writeHead(401); r.end("<p>Unauthorized</p>"); }); try { return (await engineHealth(s.port, 2000)).ok === false; } finally { await s.close(); } })()));
	ok("0.3 指纹页返回 500：不认（httpProbe 只收 200–499）", (await (async () => { const s = await serve((q, r) => { r.writeHead(500); r.end(NEW_401_03); }); try { return (await engineHealth(s.port, 2000)).ok === false; } finally { await s.close(); } })()));
	ok("httpProbe 无 markers 时只要求 HTTP 应答（既有语义不变）", (await (async () => { const s = await serve((q, r) => { r.writeHead(401); r.end("x"); }); try { return (await httpProbe(s.port, { timeoutMs: 2000 })).ok === true; } finally { await s.close(); } })()));
} finally {
	await srv.close();
}

console.log(`\n${failed === 0 ? "PASS" : "FAIL"} ${passed} / ${passed + failed}`);
process.exit(failed === 0 ? 0 : 1);
