#!/usr/bin/env node
/**
 * test-update-gate.mjs — 更新目标版本校验（`lib/update-gate.mjs`）的离线契约测试。
 *
 * 钉住的契约（fetch 全部用注入的假 fetchImpl，**不起网络**）：
 *   ① fetchVersionManifest：200 + name/version 一致 → ok:true，manifest 原样返回；
 *   ② 404 → "not-found"；非 2xx → "http-<code>"；fetch 抛错 → "network"；abort → "timeout"；
 *   ③ JSON 解析失败 → "invalid-json"；name/version 不符 → "mismatch"；scoped 包名 URL 含 %40/%2F；
 *   ④ classifyPeerRange：ok / below-min / above-max-explicit（<=、<、连字符上端点）/
 *      above-max-implicit（^ ~ 推导天花板）/ unknown-range（语法不认识、版本非法）/ 通配放行；
 *   ⑤ assessUpdateTarget：engines.dsh 不满足 → refusal requirements-unmet；
 *      kernelVersion 未知 → warning kernel-unknown（fail-open）；
 *   ⑥ DSH 系 peer（dsh / @deepseek-ai/）不满足 → refusal peer-range-unmet；
 *   ⑦ 第三方 peer below-min → refusal peer-below-min；显式上界超出 → refusal peer-above-max；
 *      隐式上界超出 → warning peer-above-max（提示放行）；
 *   ⑧ peer 未安装 → warning peer-missing（optional peer → 全部降级为 warning peer-optional）；
 *   ⑨ 清单取不到 → metadataKnown:false + warning metadata-unavailable（refusals 恒空）；
 *   ⑩ engines.dsh / peer range 非字符串 → refusal（清单异常硬拦）。
 *
 * 用法：node test/test-update-gate.mjs
 * 退出码：0 = 全绿；1 = 有 FAIL。
 */
import { fetchVersionManifest, classifyPeerRange, assessUpdateTarget } from "../lib/update-gate.mjs";

// ---------------------------------------------------------------- 测试脚手架

const results = [];
async function check(name, fn) {
	try {
		await fn();
		results.push({ name, ok: true });
	} catch (error) {
		results.push({ name, ok: false, detail: error instanceof Error ? error.message : String(error) });
	}
}
const assert = (condition, message) => {
	if (!condition) throw new Error(message);
};
const eq = (actual, expected, label) => {
	const a = JSON.stringify(actual);
	const b = JSON.stringify(expected);
	if (a !== b) throw new Error(label + "：期望 " + b + "，实际 " + a);
};

/** 假 fetch：按 URL 形状返回预置响应；记录每次调用供断言。 */
function makeFetch(handlers = {}) {
	const calls = [];
	const impl = async (url, init) => {
		calls.push({ url, init });
		const handler = handlers[url] ?? handlers["*"];
		if (typeof handler === "function") return handler(url, init);
		if (typeof handler === "object") return handler;
		if (handler === "throw") throw new Error("boom");
		if (handler === "abort") {
			const error = new Error("aborted");
			error.name = "AbortError";
			throw error;
		}
		return { status: 200, text: async () => JSON.stringify({ name: "unknown", version: "0.0.0" }) };
	};
	impl.calls = calls;
	return impl;
}

const json = (body, status = 200) => ({ status, text: async () => JSON.stringify(body) });
const REGISTRY = "https://registry.example.org/";
const MANIFEST = {
	name: "example-mod",
	version: "2.0.0",
	engines: { dsh: ">=0.2.0" },
	peerDependencies: { "some-lib": "^1.2.0" }
};

// ---------------------------------------------------------------- 用例

await check("① 200 + 包名/版本一致 → ok:true，manifest 原样", async () => {
	const fetchImpl = makeFetch({ [REGISTRY + "example-mod/2.0.0"]: json(MANIFEST) });
	const result = await fetchVersionManifest({ registryUrl: REGISTRY, packageName: "example-mod", version: "2.0.0", fetchImpl });
	assert(result.ok === true, "应 ok:true");
	eq(result.manifest, MANIFEST, "manifest");
	eq(result.reason, null, "reason");
});

await check("② 404 → not-found；500 → http-500；抛错 → network；abort → timeout", async () => {
	eq((await fetchVersionManifest({ registryUrl: REGISTRY, packageName: "a", version: "1.0.0", fetchImpl: makeFetch({ "*": json({}, 404) }) })).reason, "not-found", "404");
	eq((await fetchVersionManifest({ registryUrl: REGISTRY, packageName: "a", version: "1.0.0", fetchImpl: makeFetch({ "*": json({}, 500) }) })).reason, "http-500", "500");
	eq((await fetchVersionManifest({ registryUrl: REGISTRY, packageName: "a", version: "1.0.0", fetchImpl: makeFetch({ "*": "throw" }) })).reason, "network", "throw");
	eq((await fetchVersionManifest({ registryUrl: REGISTRY, packageName: "a", version: "1.0.0", fetchImpl: makeFetch({ "*": "abort" }) })).reason, "timeout", "abort");
});

await check("③ invalid-json / mismatch / scoped 包名 URL 编码", async () => {
	eq((await fetchVersionManifest({ registryUrl: REGISTRY, packageName: "a", version: "1.0.0", fetchImpl: makeFetch({ "*": { status: 200, text: async () => "not-json{" } }) })).reason, "invalid-json", "bad json");
	const result = await fetchVersionManifest({ registryUrl: REGISTRY, packageName: "a", version: "1.0.0", fetchImpl: makeFetch({ "*": json({ name: "b", version: "1.0.0" }) }) });
	eq(result.reason, "mismatch", "name 不符");
	const scoped = makeFetch({ [REGISTRY + "%40scope%2Fpkg/1.0.0"]: json({ name: "@scope/pkg", version: "1.0.0" }) });
	const ok = await fetchVersionManifest({ registryUrl: REGISTRY, packageName: "@scope/pkg", version: "1.0.0", fetchImpl: scoped });
	assert(ok.ok === true, "scoped 应成功");
	assert(scoped.calls[0].url.includes("%40") && scoped.calls[0].url.includes("%2F"), "scoped URL 应含 %40/%2F：" + scoped.calls[0].url);
});

await check("④ classifyPeerRange 五类裁决", async () => {
	eq(classifyPeerRange("^1.2.0", "1.3.0"), "ok", "^ 内 ok");
	eq(classifyPeerRange(">=1.2.0", "1.0.0"), "below-min", "低于下界");
	eq(classifyPeerRange("<=1.9.0", "2.0.0"), "above-max-explicit", "显式上界");
	eq(classifyPeerRange("1.2.3 - 1.9.0", "2.0.0"), "above-max-explicit", "连字符上端点");
	eq(classifyPeerRange("^1.2.0", "2.0.0"), "above-max-implicit", "^ 隐式天花板");
	eq(classifyPeerRange("~1.2.0", "1.3.0"), "above-max-implicit", "~ 隐式天花板");
	eq(classifyPeerRange("latest-?", "1.0.0"), "unknown-range", "语法不认识");
	eq(classifyPeerRange("*", "9.9.9"), "ok", "通配放行");
	eq(classifyPeerRange(null, "1.0.0"), "ok", "null 放行");
});

await check("⑤ engines.dsh：不满足 → refusal；内核未知 → warning", async () => {
	const refused = await assessUpdateTarget({ registryUrl: REGISTRY, packageName: "example-mod", version: "2.0.0", kernelVersion: "0.1.0", fetchImpl: makeFetch({ "*": json(MANIFEST) }) });
	assert(refused.metadataKnown === true, "metadataKnown");
	eq(refused.refusals.length, 1, "refusals 数量");
	eq(refused.refusals[0].code, "requirements-unmet", "refusal code");
	const unknown = await assessUpdateTarget({ registryUrl: REGISTRY, packageName: "example-mod", version: "2.0.0", kernelVersion: null, fetchImpl: makeFetch({ "*": json(MANIFEST) }) });
	eq(unknown.refusals.length, 0, "内核未知不拦");
	eq(unknown.warnings[0].code, "kernel-unknown", "warning code");
});

await check("⑥ DSH 系 peer 不满足内核 → refusal", async () => {
	const manifest = { name: "example-mod", version: "2.0.0", peerDependencies: { "@deepseek-ai/dsh-web": ">=0.3.0" } };
	const result = await assessUpdateTarget({ registryUrl: REGISTRY, packageName: "example-mod", version: "2.0.0", kernelVersion: "0.2.0", fetchImpl: makeFetch({ "*": json(manifest) }) });
	eq(result.refusals.length, 1, "refusals");
	eq(result.refusals[0].code, "peer-range-unmet", "code");
	const pass = await assessUpdateTarget({ registryUrl: REGISTRY, packageName: "example-mod", version: "2.0.0", kernelVersion: "0.3.1", fetchImpl: makeFetch({ "*": json(manifest) }) });
	eq(pass.refusals.length, 0, "满足则放行");
});

await check("⑦ 第三方 peer：below-min 拦 / 显式上界拦 / 隐式上界只警告", async () => {
	const below = await assessUpdateTarget({ registryUrl: REGISTRY, packageName: "example-mod", version: "2.0.0", peersInstalled: () => "1.0.0", fetchImpl: makeFetch({ "*": json(MANIFEST) }) });
	eq(below.refusals[0].code, "peer-below-min", "below-min");
	const above = await assessUpdateTarget({ registryUrl: REGISTRY, packageName: "example-mod", version: "2.0.0", peersInstalled: () => "2.0.0", fetchImpl: makeFetch({ "*": json({ ...MANIFEST, peerDependencies: { "some-lib": "<=1.9.0" } }) }) });
	eq(above.refusals[0].code, "peer-above-max", "显式上界");
	const implicit = await assessUpdateTarget({ registryUrl: REGISTRY, packageName: "example-mod", version: "2.0.0", peersInstalled: () => "2.0.0", fetchImpl: makeFetch({ "*": json(MANIFEST) }) });
	eq(implicit.refusals.length, 0, "隐式上界不拦");
	assert(implicit.warnings.some((w) => w.code === "peer-above-max"), "隐式上界应有警告");
});

await check("⑧ peer 未装 → warning；optional peer 全部降级 warning", async () => {
	const missing = await assessUpdateTarget({ registryUrl: REGISTRY, packageName: "example-mod", version: "2.0.0", peersInstalled: () => null, fetchImpl: makeFetch({ "*": json(MANIFEST) }) });
	eq(missing.refusals.length, 0, "未装不拦");
	assert(missing.warnings.some((w) => w.code === "peer-missing"), "应有 peer-missing 警告");
	const optional = await assessUpdateTarget({
		registryUrl: REGISTRY, packageName: "example-mod", version: "2.0.0", peersInstalled: () => "1.0.0",
		fetchImpl: makeFetch({ "*": json({ ...MANIFEST, peerDependenciesMeta: { "some-lib": { optional: true } } }) })
	});
	eq(optional.refusals.length, 0, "optional 不拦");
	assert(optional.warnings.some((w) => w.code === "peer-optional"), "应有 peer-optional 警告");
});

await check("⑨ 清单取不到 → fail-open（metadata-unavailable，refusals 恒空）", async () => {
	const result = await assessUpdateTarget({ registryUrl: REGISTRY, packageName: "example-mod", version: "2.0.0", fetchImpl: makeFetch({ "*": json({}, 404) }) });
	assert(result.metadataKnown === false, "metadataKnown:false");
	eq(result.refusals.length, 0, "refusals 空");
	eq(result.warnings[0].code, "metadata-unavailable", "warning code");
});

await check("⑩ engines.dsh / peer range 非字符串 → 硬拦", async () => {
	const badEngines = await assessUpdateTarget({ registryUrl: REGISTRY, packageName: "example-mod", version: "2.0.0", kernelVersion: "0.2.2", fetchImpl: makeFetch({ "*": json({ name: "example-mod", version: "2.0.0", engines: { dsh: 42 } }) }) });
	eq(badEngines.refusals[0].code, "requirements-unmet", "engines 非串");
	const badPeer = await assessUpdateTarget({ registryUrl: REGISTRY, packageName: "example-mod", version: "2.0.0", fetchImpl: makeFetch({ "*": json({ name: "example-mod", version: "2.0.0", peerDependencies: { "some-lib": 42 } }) }) });
	eq(badPeer.refusals[0].code, "peer-range-invalid", "peer range 非串");
});

await check("⑪ 官方包但独立版本线（@deepseek-ai/cordis）→ 按已装版本裁决，不拿内核比", async () => {
	// 真机回归：dsh-thinking-levels@4.13.6 声明 peer @deepseek-ai/cordis ^4.0.1，
	// 已装 cordis 4.1.0 完全满足；内核 0.2.2-rc.5 与这条 peer 无关，判它不满足会把能装的更新拦死。
	const manifest = { name: "example-mod", version: "2.0.0", peerDependencies: { "@deepseek-ai/cordis": "^4.0.1" } };
	const satisfied = await assessUpdateTarget({
		registryUrl: REGISTRY, packageName: "example-mod", version: "2.0.0",
		kernelVersion: "0.2.2-rc.5", peersInstalled: (name) => (name === "@deepseek-ai/cordis" ? "4.1.0" : null),
		fetchImpl: makeFetch({ "*": json(manifest) })
	});
	eq(satisfied.refusals.length, 0, "已装 4.1.0 满足 ^4.0.1，不得拦");
	const tooOld = await assessUpdateTarget({
		registryUrl: REGISTRY, packageName: "example-mod", version: "2.0.0",
		kernelVersion: "0.2.2-rc.5", peersInstalled: () => "3.9.0",
		fetchImpl: makeFetch({ "*": json(manifest) })
	});
	eq(tooOld.refusals[0].code, "peer-below-min", "已装 3.9.0 低于下界 → 拦");
	const notInstalled = await assessUpdateTarget({
		registryUrl: REGISTRY, packageName: "example-mod", version: "2.0.0",
		kernelVersion: "0.2.2-rc.5", peersInstalled: () => null,
		fetchImpl: makeFetch({ "*": json(manifest) })
	});
	eq(notInstalled.refusals.length, 0, "未装只提示不拦");
	assert(notInstalled.warnings.some((w) => w.code === "peer-missing"), "应有 peer-missing 警告");
	// 内核系 peer 仍然拿内核版本裁决（@deepseek-ai/dsh-* 与 dsh 本体）
	const kernel = { name: "example-mod", version: "2.0.0", peerDependencies: { "@deepseek-ai/dsh-tools": ">=0.3.0", dsh: ">=0.3.0" } };
	const kernelRefused = await assessUpdateTarget({
		registryUrl: REGISTRY, packageName: "example-mod", version: "2.0.0",
		kernelVersion: "0.2.2-rc.5", peersInstalled: () => "9.9.9",
		fetchImpl: makeFetch({ "*": json(kernel) })
	});
	eq(kernelRefused.refusals.length, 2, "内核系 peer 两条都要拦");
	assert(kernelRefused.refusals.every((r) => r.code === "peer-range-unmet"), "code 均为 peer-range-unmet");
});

// ---------------------------------------------------------------- 收尾

const failed = results.filter((entry) => entry.ok === false);
for (const entry of results) console.log((entry.ok ? "PASS" : "FAIL") + " " + entry.name + (entry.ok ? "" : " — " + entry.detail));
console.log(`共 ${results.length} 项：${results.length - failed.length} 绿，${failed.length} 红`);
process.exitCode = failed.length > 0 ? 1 : 0;
