#!/usr/bin/env node
/**
 * test-official-cache.mjs — 官方清单缓存（lib/official-cache.mjs）的离线契约测试。
 *
 * 全部使用假 service + 可注入时钟（`now`），无网络、无引擎、无 fs。覆盖：
 *   ① 无 service / 缺方法：available()=false，read / setEnabled / revokeExemption / prefetch 一律不抛、给 ok:false；
 *   ② 新鲜命中：第二次 read 不触发 service、calls 不增加；bundles / exemptions 原样透传（顺序与字段不变）；
 *   ③ 防御性拷贝：调用方改返回值不会污染缓存；
 *   ④ TTL 过期：立刻返回旧数据（stale:true / fromCache:true），后台刷新完成后下一次 read 看到新数据；
 *   ⑤ force:true 绕过 TTL；⑥ 单飞：并发 3 次 force read 只触发 1 次真实调用；
 *   ⑦ 真实调用抛错：保留旧缓存 + ok:false + degraded:true（reason 带原始错误文本）；冷缓存失败给空列表；
 *   ⑧ invalidate 后重取；⑨ setEnabled / revokeExemption 成功与失败（参数原样透传）；
 *   ⑩ stats 计数（calls / hits / staleHits / errors / lastCallMs / cachedAt / ageMs）；
 *   ⑪ prefetch 不抛、并发单飞、预热后首次 read 命中缓存；⑫ read 入容错；⑬ log 回调与 log 抛错；
 *   ⑭ 写操作与后台刷新竞态（代际保护：旧结果不写缓存）；⑮ 后台刷新失败后仍能读到旧数据并最终恢复；
 *   ⑯ 未预料异常兜底（service 是会抛属性的代理 → read 也不抛）。
 *
 * 用法：node test/test-official-cache.mjs
 * 退出码：0 = 全绿；1 = 有 FAIL（末尾打印 PASS n / FAIL m）。
 */
import { createOfficialCache, OFFICIAL_UNAVAILABLE_REASON } from "../lib/official-cache.mjs";

let pass = 0;
let fail = 0;

/** 极简断言（仓库惯例：不用第三方库）：累计 PASS/FAIL，有 FAIL 时退出码 1。 */
function assert(cond, msg) {
	if (cond) {
		pass += 1;
		console.log(`[PASS] ${msg}`);
		return true;
	}
	fail += 1;
	console.error(`[FAIL] ${msg}`);
	return false;
}

function eq(actual, expected, label) {
	const a = JSON.stringify(actual);
	const b = JSON.stringify(expected);
	return assert(a === b, `${label}（期望 ${b}，实际 ${a}）`);
}

/** 可控时钟：所有 TTL 判定都用它，不依赖真实时间。 */
let clock = 1_000_000;
const now = () => clock;

/** 让后台刷新（几个已 resolve 的 await）跑完：两个宏任务足够覆盖 listBundles + listVersionExemptions 两跳。 */
const flush = async () => {
	await new Promise((resolve) => setTimeout(resolve, 0));
	await new Promise((resolve) => setTimeout(resolve, 0));
};

const clone = (value) => JSON.parse(JSON.stringify(value));

/** 假清单：带嵌套对象 / null / 非字符串字段，用来验证"原样透传"。 */
const BUNDLES = [
	{ name: "@deepseek-ai/dsh-base", version: "0.2.2", optional: false, enabled: true, update: null, extra: { order: ["a", 1] } },
	{ name: "dsh-alpha", version: "1.0.0", optional: true, enabled: false, update: { latest: "1.1.0" } }
];
const EXEMPTIONS = { "dsh-alpha@1.0.0": { runtime: ">=0.2", reason: "老插件先放行" } };
const makeBundles = () => clone(BUNDLES);

/** 假官方服务：每个方法都记调用次数，并可通过 state 上的开关制造失败。 */
function makeService() {
	const state = {
		calls: 0,
		exemptionCalls: 0,
		enabledCalls: [],
		exemptionSetCalls: [],
		data: { bundles: makeBundles(), exemptions: clone(EXEMPTIONS) },
		failBundles: false,
		failExemptions: false,
		failSetEnabled: false,
		failSetExemption: false
	};
	const service = {
		listBundles: async () => {
			state.calls += 1;
			if (state.failBundles) throw new Error("引擎清单读取炸了");
			return state.data.bundles;
		},
		listVersionExemptions: async () => {
			state.exemptionCalls += 1;
			if (state.failExemptions) throw new Error("豁免表读取炸了");
			return { exemptions: state.data.exemptions };
		},
		setBundleEnabled: async (name, enabled) => {
			state.enabledCalls.push([name, enabled]);
			if (state.failSetEnabled) throw new Error("cordis.patch.yml 写不进去");
		},
		setVersionExemption: async (...args) => {
			state.exemptionSetCalls.push(args);
			if (state.failSetExemption) throw new Error("版本豁免写不进去");
		}
	};
	return { service, state };
}

try {
	// ── ① 无 service / 缺方法 ────────────────────────────────
	{
		const cache = createOfficialCache({ service: null });
		assert(cache.available() === false, "无 service：available() = false");
		const r = await cache.read();
		assert(
			r.ok === false && r.available === false && r.reason === OFFICIAL_UNAVAILABLE_REASON,
			"无 service：read() = ok:false + available:false +「官方服务不可用」"
		);
		assert(
			Array.isArray(r.bundles) && r.bundles.length === 0 && r.degraded === false,
			"无 service：read() 给空数组且不标 degraded（不是「降级」，是「没有服务」）"
		);
		const s = await cache.setEnabled("x", true);
		assert(s.ok === false && /官方服务不可用/.test(s.message), "无 service：setEnabled 返回 ok:false 且 message 含原因");
		const rv = await cache.revokeExemption("x@1.0.0", "0.2.2");
		assert(rv.ok === false && /官方服务不可用/.test(rv.message), "无 service：revokeExemption 返回 ok:false 且 message 含原因");
		const p = cache.prefetch();
		assert(typeof p?.then === "function", "无 service：prefetch 仍返回 promise");
		const pr = await p;
		assert(pr.ok === false, "无 service：prefetch resolve 为 ok:false（不抛、不 reject）");
		eq(cache.stats().calls, 0, "无 service：stats().calls = 0");
	}

	// ── ①b 缺方法（老版本引擎） ──────────────────────────────
	{
		const noBundles = createOfficialCache({ service: { listVersionExemptions: async () => ({ exemptions: {} }) } });
		assert(noBundles.available() === false, "缺 listBundles：available() = false");

		const { service } = makeService();
		const partial = createOfficialCache({ service: { listBundles: service.listBundles } });
		assert(partial.available() === true, "只有 listBundles：available() = true");
		const r = await partial.read();
		assert(r.ok === true && JSON.stringify(r.exemptions) === "{}", "只有 listBundles：read() 正常，exemptions 回落空对象");
		const s = await partial.setEnabled("a", true);
		assert(s.ok === false && /setBundleEnabled/.test(s.message), "缺 setBundleEnabled：setEnabled 明确说明缺少哪个方法");
		const rv = await partial.revokeExemption("a@1", "0.2");
		assert(rv.ok === false && /setVersionExemption/.test(rv.message), "缺 setVersionExemption：revokeExemption 明确说明缺少哪个方法");
	}

	// ── ② 新鲜命中 + 原样透传 ────────────────────────────────
	const { service, state } = makeService();
	const cache = createOfficialCache({ service, profileName: "web", ttlMs: 60_000, now, log: () => {} });
	const first = await cache.read();
	assert(first.ok === true && first.fromCache === false && first.stale === false && first.degraded === false, "首次 read：ok:true / fromCache:false / stale:false / degraded:false");
	eq(first.bundles, BUNDLES, "首次 read：bundles 原样透传（字段、顺序、嵌套对象都不变）");
	eq(first.exemptions, EXEMPTIONS, "首次 read：exemptions 原样透传（剥掉 service 的 { exemptions } 外壳）");
	assert(state.calls === 1, "首次 read：只触发 1 次 listBundles");
	const second = await cache.read();
	assert(second.ok === true && second.fromCache === true && second.stale === false, "第二次 read（TTL 内）：直接命中缓存");
	assert(state.calls === 1, "TTL 内命中：不重复调用 service");
	assert(second.calls === first.calls, "TTL 内命中：返回的 calls 计数不增加");

	// ── ③ 防御性拷贝（缓存不能被调用方改坏） ─────────────────
	second.bundles[0].version = "被调用方改坏了";
	second.bundles.push({ name: "dsh-injected" });
	second.exemptions["dsh-alpha@1.0.0"].reason = "被调用方改坏了";
	const third = await cache.read();
	eq(third.bundles, BUNDLES, "调用方改返回值不会污染缓存 bundles");
	eq(third.exemptions, EXEMPTIONS, "调用方改返回值不会污染缓存 exemptions");

	// ── ④ TTL 过期：立刻 stale + 后台刷新 ────────────────────
	const NEW_BUNDLES = [...makeBundles(), { name: "dsh-new", version: "2.0.0", optional: false, enabled: true }];
	state.data.bundles = NEW_BUNDLES;
	clock += 60_001;
	const stale = await cache.read();
	assert(stale.ok === true && stale.stale === true && stale.fromCache === true, "TTL 过期：立刻返回旧缓存（stale:true / fromCache:true / ok:true）");
	eq(stale.bundles, BUNDLES, "TTL 过期：先给旧数据，不等待真实调用");
	assert(state.calls === 2, "TTL 过期：后台发起 1 次真实刷新");
	await flush();
	const refreshed = await cache.read();
	eq(refreshed.bundles, NEW_BUNDLES, "后台刷新完成后：下一次 read 看到新数据");
	assert(refreshed.fromCache === true && refreshed.stale === false, "刷新完成后：重新变成新鲜命中");
	assert(state.calls === 2, "刷新落地后：没有多余的重复调用");

	// ── ⑤ force 绕过 TTL ─────────────────────────────────────
	state.data.bundles = [...NEW_BUNDLES, { name: "dsh-forced", version: "3.0.0" }];
	const forced = await cache.read({ force: true });
	assert(forced.ok === true && forced.fromCache === false && forced.stale === false, "force:true：绕过 TTL、走真实调用");
	eq(forced.bundles, state.data.bundles, "force:true：拿到最新数据");
	assert(state.calls === 3, "force:true：真实调用 1 次");

	// ── ⑥ 单飞 ───────────────────────────────────────────────
	const beforeSingleFlight = state.calls;
	const [a, b, c] = await Promise.all([cache.read({ force: true }), cache.read({ force: true }), cache.read({ force: true })]);
	assert(state.calls === beforeSingleFlight + 1, "单飞：并发 3 次 force read 只触发 1 次 service 调用");
	assert(a.ok === true && b.ok === true && c.ok === true, "单飞：并发 read 全部 ok:true");
	eq(a.bundles, b.bundles, "单飞：并发 read 拿到同一份数据（a = b）");
	eq(b.bundles, c.bundles, "单飞：并发 read 拿到同一份数据（b = c）");

	// ── ⑦ 真实调用失败：保留旧缓存 ───────────────────────────
	state.failBundles = true;
	const degraded = await cache.read({ force: true });
	assert(degraded.ok === false && degraded.degraded === true, "调用失败：ok:false + degraded:true（不抛）");
	eq(degraded.bundles, state.data.bundles, "调用失败：返回旧缓存，不丢数据");
	assert(/引擎清单读取炸了/.test(degraded.reason ?? ""), "调用失败：reason 带原始错误文本");
	assert(degraded.fromCache === true, "调用失败：标明数据来自缓存");
	assert(cache.stats().errors >= 1, "调用失败：stats().errors 计数 >= 1");

	// 冷缓存失败 → 空列表
	{
		const failed = makeService();
		failed.state.failBundles = true;
		const cold = createOfficialCache({ service: failed.service, now });
		const r = await cold.read();
		assert(r.ok === false && r.degraded === true && r.cachedAt === null, "冷缓存 + 调用失败：ok:false / degraded:true / cachedAt:null");
		assert(Array.isArray(r.bundles) && r.bundles.length === 0, "冷缓存 + 调用失败：bundles 是空数组");
		assert(/引擎清单读取炸了/.test(r.reason ?? ""), "冷缓存 + 调用失败：reason 带原始错误文本");
	}

	// 豁免表读取失败也算整次刷新失败
	{
		const fx = makeService();
		fx.state.failExemptions = true;
		const exemptionOnly = createOfficialCache({ service: fx.service, now });
		const r = await exemptionOnly.read();
		assert(r.ok === false && r.degraded === true && /豁免表读取炸了/.test(r.reason ?? ""), "豁免表读取失败：整次刷新判失败，reason 指向豁免表");
	}

	// ── ⑧ invalidate 后重取 ──────────────────────────────────
	state.failBundles = false;
	const callsBeforeInvalidate = state.calls;
	cache.invalidate("测试手动失效");
	const afterInvalidate = await cache.read();
	assert(afterInvalidate.ok === true && afterInvalidate.fromCache === false, "invalidate 后：read 重新走真实调用");
	assert(state.calls === callsBeforeInvalidate + 1, "invalidate 后：真实调用次数 +1");

	// ── ⑨ setEnabled ─────────────────────────────────────────
	const callsBeforeEnable = state.calls;
	const enabled = await cache.setEnabled("dsh-alpha", false);
	assert(enabled.ok === true && typeof enabled.message === "string" && enabled.message !== "", "setEnabled 成功：ok:true + 中文 message");
	eq(state.enabledCalls[0], ["dsh-alpha", false], "setEnabled：参数原样传给 service");
	const afterEnable = await cache.read();
	assert(afterEnable.fromCache === false && state.calls === callsBeforeEnable + 1, "setEnabled 成功后：缓存被清，下一次 read 真实调用");

	state.failSetEnabled = true;
	const enableFailed = await cache.setEnabled("dsh-alpha", true);
	assert(enableFailed.ok === false && /cordis\.patch\.yml 写不进去/.test(enableFailed.message), "setEnabled 失败：ok:false 且 message 带原始错误文本");

	// ── ⑩ revokeExemption ────────────────────────────────────
	state.failSetEnabled = false;
	const callsBeforeRevoke = state.calls;
	const revoked = await cache.revokeExemption("@deepseek-ai/dsh-base", "0.2.2");
	assert(revoked.ok === true && /已撤销版本豁免/.test(revoked.message), "revokeExemption 成功：ok:true + 中文 message");
	eq(state.exemptionSetCalls[0], ["@deepseek-ai/dsh-base", "0.2.2", false, false], "revokeExemption：setVersionExemption(pkg, runtime, false, false)");
	const afterRevoke = await cache.read();
	assert(afterRevoke.fromCache === false && state.calls === callsBeforeRevoke + 1, "revokeExemption 成功后：缓存被清，下一次 read 真实调用");

	state.failSetExemption = true;
	const revokeFailed = await cache.revokeExemption("dsh-x@1.0.0", "0.2.2");
	assert(revokeFailed.ok === false && /版本豁免写不进去/.test(revokeFailed.message), "revokeExemption 失败：ok:false 且 message 带原始错误文本");

	// ── ⑪ stats 计数 ─────────────────────────────────────────
	clock += 10;
	const stats = cache.stats();
	assert(stats.available === true && stats.ttlMs === 60_000, "stats：available / ttlMs 正确");
	assert(stats.calls === state.calls, "stats().calls 与真实 service 调用次数一致");
	assert(stats.hits >= 1 && stats.staleHits >= 1 && stats.errors >= 1, "stats：hits / staleHits / errors 都计数过");
	assert(typeof stats.lastCallMs === "number" && typeof stats.lastCallAt === "number", "stats：lastCallMs / lastCallAt 是数字");
	assert(typeof stats.cachedAt === "number" && typeof stats.ageMs === "number", "stats：cachedAt / ageMs 反映当前缓存");
	assert(stats.lastError !== null && /失败/.test(stats.lastError), "stats：lastError 保留最近一次失败文案（invalidate 不清）");

	// ── ⑫ prefetch ───────────────────────────────────────────
	{
		const good = makeService();
		const c = createOfficialCache({ service: good.service, now });
		const p1 = c.prefetch();
		const p2 = c.prefetch();
		const [r1, r2] = await Promise.all([p1, p2]);
		assert(r1.ok === true && r2.ok === true, "prefetch：返回 ok:true（不抛）");
		assert(good.state.calls === 1, "prefetch：并发两次只发起 1 次真实调用（单飞）");
		const warmed = await c.read();
		assert(warmed.ok === true && warmed.fromCache === true, "prefetch 预热后：首次 read 直接命中缓存");
		assert(good.state.calls === 1, "prefetch 预热后：read 不再调用 service");

		good.state.failBundles = true;
		const failedPrefetch = await c.prefetch();
		assert(failedPrefetch.ok === false, "prefetch：真实调用失败时 resolve 为 ok:false（不 reject）");
	}

	// ── ⑬ read 入参容错 ─────────────────────────────────────
	{
		const c = createOfficialCache({ service: makeService().service, now });
		const r1 = await c.read(null);
		assert(r1.ok === true, "read(null)：不抛，按默认参数处理");
		const r2 = await c.read({ force: "yes" });
		assert(r2.fromCache === true, "read({ force:'yes' })：非布尔 force 不被当 true（严格 === true）");
	}

	// ── ⑭ log 回调 ──────────────────────────────────────────
	{
		const logs = [];
		const good = makeService();
		const c = createOfficialCache({ service: good.service, now, log: (action, detail) => logs.push([action, detail]) });
		await c.read();
		assert(logs.length >= 1 && logs[0][0] === "officialCache" && typeof logs[0][1] === "string", "log：以 (action, detail) 回调，action 固定为 officialCache");

		const throwing = createOfficialCache({
			service: makeService().service,
			now,
			log: () => {
				throw new Error("日志炸了");
			}
		});
		const r = await throwing.read();
		assert(r.ok === true, "log 抛错不影响 read（日志绝不阻断主流程）");
	}

	// ── ⑮ 写操作与后台刷新竞态：旧代际结果不写缓存 ───────────
	{
		const race = makeService();
		const c = createOfficialCache({ service: race.service, now });
		const pending = c.read({ force: true });
		c.invalidate("竞态测试");
		const r = await pending;
		assert(r.ok === true, "刷新进行中被 invalidate：await 方仍拿到 ok:true（结果不被吞）");
		assert(c.stats().cachedAt === null, "刷新进行中被 invalidate：旧代际结果不写缓存（代际保护）");
		const afterRace = await c.read();
		assert(race.state.calls === 2 && afterRace.fromCache === false, "竞态后：下一次 read 重新真实调用并落缓存");
	}

	// ── ⑯ 后台刷新失败：旧数据照常可读，恢复后回到新鲜命中 ────
	{
		const bg = makeService();
		const c = createOfficialCache({ service: bg.service, now, ttlMs: 1_000 });
		await c.read({ force: true });
		bg.state.failBundles = true;
		clock += 1_001;
		const s1 = await c.read();
		assert(s1.ok === true && s1.stale === true, "后台刷新失败：过期 read 仍返回 ok:true 的 stale 旧数据");
		await flush();
		assert(c.stats().errors >= 1, "后台刷新失败：errors 计数");
		const s2 = await c.read();
		assert(s2.ok === true && s2.stale === true, "后台刷新失败后：每次过期 read 仍立刻拿到旧数据（不阻塞 UI）");
		await flush();
		bg.state.failBundles = false;
		clock += 1_001;
		const s3 = await c.read();
		assert(s3.ok === true && s3.stale === true, "恢复后：先给旧数据，同时后台刷新");
		await flush();
		const s4 = await c.read();
		assert(s4.ok === true && s4.fromCache === true && s4.stale === false, "恢复后：刷新落地，下一次 read 回到新鲜命中");
	}

	// ── ⑰ 未预料异常兜底 ─────────────────────────────────────
	{
		const evil = new Proxy({}, {
			get() {
				throw new Error("属性访问炸了");
			}
		});
		const c = createOfficialCache({ service: evil, now });
		const r = await c.read();
		assert(r.ok === false && r.degraded === true && /属性访问炸了/.test(r.reason ?? ""), "未预料异常（service 属性访问抛错）：read 兜底 ok:false + reason，不冒泡");
		assert(c.stats().errors >= 1, "未预料异常：计入 errors（诊断可见）");
		const p = await c.prefetch();
		assert(p.ok === false, "未预料异常：prefetch 同样 resolve 为 ok:false（不 reject）");
	}
} catch (error) {
	assert(false, `测试执行中抛出未预期异常：${error instanceof Error ? error.stack ?? error.message : String(error)}`);
}

console.log(`\nPASS ${pass} / FAIL ${fail}`);
if (fail > 0) process.exitCode = 1;
