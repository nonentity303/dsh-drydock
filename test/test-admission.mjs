// test-admission.mjs — 救援路由的宿主准入（ctx.connection.requestRejection）单元测试。
// 覆盖：无 Connection 服务时保留旧行为；401/403 拒绝；放行；判定抛错 fail-closed；
//      headers 原样透传给宿主判定；方法检查在准入之后（先认证再 405）。
// 1.0.4 追加：/rescue 200/401/403 与 /plugins-launcher 200 必须携带救援安全响应头
//      （CSP / X-Frame-Options / X-Content-Type-Options / Referrer-Policy）。
// 用法: node test-admission.mjs
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PluginManagerPro, RESCUE_SECURITY_HEADERS } from "../lib/index.js";
import { detectDuplicateCore, probeRefusals } from "../lib/probe.mjs";

const failures = [];
const ok = (cond, label) => { if (cond) console.log("OK:", label); else { failures.push(label); console.error("FAIL:", label); } };

const SECURITY_HEADER_NAMES = Object.keys(RESCUE_SECURITY_HEADERS);
/** 断言响应头包含四项救援安全头，且值与 lib/index.js 的常量一致。 */
function checkSecurityHeaders(res, label) {
	const headers = res.headers || {};
	for (const name of SECURITY_HEADER_NAMES) {
		ok(headers[name] === RESCUE_SECURITY_HEADERS[name], `${label}: header ${name} = ${JSON.stringify(RESCUE_SECURITY_HEADERS[name])}`);
	}
}

const profileDir = mkdtempSync(join(tmpdir(), "pm-admission-"));
mkdirSync(join(profileDir, "node_modules"), { recursive: true });
writeFileSync(join(profileDir, "package.json"), JSON.stringify({
	name: "dsh-profile-test",
	private: true,
	dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"] } },
	dependencies: { "@deepseek-ai/dsh-base": "0.2.2-rc.5", "@deepseek-ai/dsh-web-app": "0.2.2-rc.5" }
}, null, 2), "utf8");

/** 记录 writeHead / end 的最小响应替身。 */
function makeRes() {
	return {
		status: 0,
		headers: null,
		body: "",
		writeHead(status, headers) { this.status = status; this.headers = headers ?? null; return this; },
		end(body) { this.body = body === undefined ? "" : String(body); return this; }
	};
}

/** 最小宿主 ctx：get("connection") 返回注入的 Connection 替身（undefined 表示无该服务）。 */
function makeCtx(connectionFactory) {
	return {
		loader: {
			ctx: { baseUrl: pathToFileURL(profileDir + "/").href },
			entries: () => [],
			resolve: () => undefined
		},
		on: () => {},
		inject: (_servs, _okCb, failCb) => { if (typeof failCb === "function") failCb(); },
		logger: { info: () => {} },
		reflect: { provide: () => {} },
		get: (name) => (name === "connection" ? connectionFactory() : undefined)
	};
}

const req = (method = "GET", headers = { host: "127.0.0.1:33080" }) => ({ method, headers });

// 1) 没有 Connection 服务（headless / 更早引擎）：保留旧行为，放行。
{
	const svc = new PluginManagerPro(makeCtx(() => undefined));
	ok(svc.hostAdmissionRejection(req()) === null, "no connection service → admitted (legacy fallback)");
	const res = makeRes();
	svc.serveRescue(req(), res);
	ok(res.status === 200 && /text\/html/.test(String(res.headers?.["content-type"])), "no connection → /rescue 200 html");
	checkSecurityHeaders(res, "/rescue 200");
	const res2 = makeRes();
	svc.serveLauncherInfo(req(), res2);
	ok(res2.status === 200 && /json/.test(String(res2.headers?.["content-type"])), "no connection → /plugins-launcher 200 json");
	checkSecurityHeaders(res2, "/plugins-launcher 200");
}

// 2) 401 未认证：两条路由都拒绝，且 headers 原样透传给宿主判定。
{
	let seen = null;
	const svc = new PluginManagerPro(makeCtx(() => ({ requestRejection(payload) { seen = payload; return 401; } })));
	const headers = { host: "127.0.0.1:33080", cookie: "dsh-browser-x=abc" };
	const res = makeRes();
	svc.serveRescue(req("GET", headers), res);
	ok(res.status === 401, "401 → /rescue refused with 401");
	ok(res.body.includes("未认证"), "401 body explains authentication (zh)");
	checkSecurityHeaders(res, "/rescue 401");
	ok(seen?.headers === headers, "request headers passed through to requestRejection");
	const res2 = makeRes();
	svc.serveLauncherInfo(req("GET", headers), res2);
	ok(res2.status === 401, "401 → /plugins-launcher refused with 401");
	checkSecurityHeaders(res2, "/plugins-launcher 401");
}

// 3) 403 Host/Origin 校验失败。
{
	const svc = new PluginManagerPro(makeCtx(() => ({ requestRejection: () => 403 })));
	const res = makeRes();
	svc.serveRescue(req(), res);
	ok(res.status === 403, "403 → /rescue refused with 403");
	ok(res.body.includes("已拒绝"), "403 body explains the refusal (zh)");
	checkSecurityHeaders(res, "/rescue 403");
}

// 3b) CSP 内容本身必须包含关键指令（防"空头"或误删 unsafe-inline 导致救援页脚本失效）。
{
	const csp = RESCUE_SECURITY_HEADERS["content-security-policy"];
	for (const directive of ["default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'", "img-src 'self' data:", "connect-src 'self'", "frame-ancestors 'none'", "base-uri 'none'"]) {
		ok(csp.includes(directive), `CSP includes ${directive}`);
	}
	ok(SECURITY_HEADER_NAMES.length === 4, "exactly 4 rescue security headers");
}

// 4) 放行（undefined）。
{
	const svc = new PluginManagerPro(makeCtx(() => ({ requestRejection: () => undefined })));
	const res = makeRes();
	svc.serveRescue(req(), res);
	ok(res.status === 200, "admitted → /rescue 200");
	checkSecurityHeaders(res, "/rescue 200 (admitted)");
	const res2 = makeRes();
	svc.serveLauncherInfo(req(), res2);
	ok(res2.status === 200, "admitted → /plugins-launcher 200");
	checkSecurityHeaders(res2, "/plugins-launcher 200 (admitted)");
}

// 5) 宿主判定自身抛错：fail-closed（403），不能因为校验坏了就敞开。
{
	const svc = new PluginManagerPro(makeCtx(() => ({ requestRejection() { throw new Error("boom"); } })));
	const res = makeRes();
	svc.serveRescue(req(), res);
	ok(res.status === 403, "requestRejection throws → fail-closed 403");
}

// 6) 先准入后方法检查：已认证但方法不对 → 405（行为不变）。
{
	const svc = new PluginManagerPro(makeCtx(() => ({ requestRejection: () => undefined })));
	const res = makeRes();
	svc.serveRescue(req("POST"), res);
	ok(res.status === 405, "admitted POST → 405 (method check still runs after admission)");
	const res2 = makeRes();
	svc.serveLauncherInfo(req("POST"), res2);
	ok(res2.status === 405, "admitted POST → 405 for /plugins-launcher");
}

// 7) 只记一次「宿主无准入」日志（避免每请求刷屏）。
{
	const infos = [];
	const ctx = makeCtx(() => undefined);
	ctx.logger = { info: (m) => infos.push(String(m)) };
	const svc = new PluginManagerPro(ctx);
	svc.serveRescue(req(), makeRes());
	svc.serveRescue(req(), makeRes());
	svc.serveLauncherInfo(req(), makeRes());
	ok(infos.filter((m) => m.includes("host admission unavailable")).length === 1, "admission-unavailable warning logged once");
}

// 8) A4（独立纯函数断言，不依赖 lib/index.js 的门禁接线）：probe 门禁的放行/拒绝语义 + 双实例检测。
//    全部注入（不联网、不装包、不起引擎）；lib/index.js 尚未接线时这些断言也必须成立。
{
	let probeCalls = 0;
	const probeStub = async () => {
		probeCalls += 1;
		return { code: "install-probe-ok", verdict: "pass", phase: "done", evidence: null, duplicates: null };
	};
	const gateOff = await probeRefusals("install", [{ name: "dsh-x", version: "1.0.0" }], { env: {}, probeFn: probeStub });
	ok(gateOff.enabled === false && gateOff.refused.length === 0 && gateOff.warnings.length === 0, "A4: probe 门禁默认关（不执行 probe、不拒绝）");
	ok(probeCalls === 0, "A4: 默认关时 probe 一次都不跑（不花用户时间/网络）");

	const evDir = mkdtempSync(join(tmpdir(), "pm-probe-evidence-"));
	const evidencePath = join(evDir, "dsh-bad@1.0.0.json");
	const failure = await probeRefusals("install", [{ name: "dsh-bad", version: "1.0.0" }], {
		probe: true,
		env: {},
		probeFn: async () => ({
			code: "install-probe-failed",
			verdict: "fail",
			phase: "plugin-load",
			reason: "隔离试跑未通过",
			classification: { matchedBy: "signature", id: "plugin-load-enoent", phase: "plugin-load", rootCause: "ENOENT", action: "先 3081 /plugins 禁用该插件观察", degraded: false },
			evidence: { plugin: { name: "dsh-bad", version: "1.0.0" } }
		}),
		resolveFn: async () => ({ ok: true, kind: "registry", spec: "dsh-bad@1.0.0", installTarget: "dsh-bad@1.0.0", name: "dsh-bad", version: "1.0.0" }),
		evidenceDir: evDir,
		writeEvidence: (_evidence, { dir }) => ({ ok: true, file: join(dir, "dsh-bad@1.0.0.json") })
	});
	ok(failure.enabled === true && failure.refused.length === 1, "A4: probe 失败 → 拒绝 1 条");
	ok(failure.refused[0].code === "install-probe-failed", "A4: 拒绝码 install-probe-failed");
	ok(failure.refused[0].evidencePath === evidencePath, "A4: 拒绝结果带证据路径");
	ok(String(failure.refused[0].message).includes(evidencePath), "A4: 拒绝 message 带证据路径");
	ok(String(failure.refused[0].message).includes("先 3081 /plugins"), "A4: 拒绝 message 带归类处置");
	rmSync(evDir, { recursive: true, force: true });

	const timeout = await probeRefusals("install", [{ name: "dsh-slow", version: "1.0.0" }], {
		probe: true,
		env: {},
		probeFn: async () => ({ code: "probe-timeout", verdict: "warn", phase: "boot", timeoutMs: 90000, evidence: null }),
		resolveFn: async () => ({ ok: true, kind: "registry", spec: "dsh-slow@1.0.0", installTarget: "dsh-slow@1.0.0", name: "dsh-slow", version: "1.0.0" })
	});
	ok(timeout.refused.length === 0, "A4: probe 超时 → 放行（绝不把没测完当坏包）");
	ok(timeout.warnings.length === 1 && timeout.warnings[0].code === "probe-timeout", "A4: probe 超时 → 只 warn（码 probe-timeout）");

	const dupRoot = mkdtempSync(join(tmpdir(), "pm-duplicate-core-"));
	const dupProfile = join(dupRoot, "profiles", "p1");
	const vendored = join(dupProfile, "node_modules", "dsh-vendored", "node_modules", "@deepseek-ai", "cordis");
	mkdirSync(vendored, { recursive: true });
	writeFileSync(join(vendored, "package.json"), JSON.stringify({ name: "@deepseek-ai/cordis", version: "0.2.2-rc.5" }), "utf8");
	const duplicated = detectDuplicateCore({ profileDir: dupProfile, packageName: "dsh-vendored" });
	ok(duplicated.verdict === "warn", "A4: 嵌套核心包副本 → duplicate-core warn（不自动删）");
	ok(duplicated.copies.length === 1 && duplicated.copies[0].package === "@deepseek-ai/cordis", "A4: copies 列出副本包名");
	const cleanProfile = join(dupRoot, "profiles", "p2");
	mkdirSync(join(cleanProfile, "node_modules", "dsh-clean"), { recursive: true });
	writeFileSync(join(cleanProfile, "node_modules", "dsh-clean", "package.json"), JSON.stringify({ name: "dsh-clean", version: "1.0.0" }), "utf8");
	ok(detectDuplicateCore({ profileDir: cleanProfile, packageName: "dsh-clean" }).verdict === "pass", "A4: 无副本 → 双实例检测 pass");
	rmSync(dupRoot, { recursive: true, force: true });
}

rmSync(profileDir, { recursive: true, force: true });

if (failures.length > 0) {
	console.error(`\n${failures.length} 项失败`);
	process.exit(1);
}
console.log("\n全部通过");
