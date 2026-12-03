/**
 * lib/official-cache.mjs — 官方内置插件清单的宿主侧缓存（1.1.5：把 ~650ms 的 listBundles 挡在 UI 之外）。
 *
 * 为什么需要它
 * ───────────
 * 引擎自带包 `@deepseek-ai/dsh-plugin-manager` 的宿主类 `PluginManager extends TypertRemoteService`
 * 是一个 Cordis 服务（服务键 `pluginManager`），宿主侧可以用 `ctx.inject(["pluginManager"], …)`
 * 直接拿到实例、直接调用它的普通 async 方法（不是 RPC）。它的 `listBundles()` **每次调用都会
 * 同步重建 100+ 个包的清单**（读 profile 清单 / 版本豁免 / 安装锚点 package.json，逐包读 package.json
 * 再跑 semver），本机实测约 650ms，且**没有任何缓存**。
 *
 * drydock 的「官方内置」页原来在浏览器侧直接调引擎的 `remote.pluginManager.listBundles()`，
 * 于是每次切到该 tab（客户端卸载 → 重挂载）都要重新付这 0.7s。1.1.5 的解法是把清单**搬到宿主侧缓存**：
 * UI 只读 drydock 自己的快 RPC（毫秒级），真实调用由本模块在预取/后台刷新时做。
 *
 * 缓存策略（stale-while-revalidate）
 * ─────────────────────────────
 *   - 新鲜（`age < ttlMs`）且 `force=false` → 立刻返回缓存（`fromCache:true`），**不触发 service 调用**；
 *   - 过期且 `force=false` → **立刻返回旧缓存**（`stale:true`），同时后台发起一次刷新（单飞去重），
 *     刷新完成后下一次 `read()` 就能看到新数据；
 *   - 无缓存 / `force=true` → 等一次真实调用（并发来的 read 共用同一个 in-flight promise）；
 *   - 真实调用失败 → 有旧缓存就降级返回旧缓存（`ok:false` + `degraded:true` + `reason`），无旧缓存就返回
 *     空列表 + `reason`；**任何路径都不抛异常**。
 *
 * 集成点（给主线）
 * ───────────
 *   const cache = createOfficialCache({ service, profileName, ttlMs: 60000,
 *                                       log: (action, detail) => this.log(action, detail) });
 *   cache.prefetch();                        // 宿主启动时预热，调用方不用 await
 *   const snap = await cache.read();         // { ok, bundles, exemptions, cachedAt, ageMs, stale, fromCache, degraded, reason, ms, calls, refreshing, available }
 *   await cache.setEnabled(name, enabled);   // 写成功后自动 invalidate
 *   await cache.revokeExemption(pkg, runtime);
 *
 * 设计红线
 * ───────
 *   1. 本文件**不写盘、不发网络**，只在内存里缓存 + 单飞；
 *   2. `bundles` / `exemptions` **原样透传**（不裁剪字段、不重排、不补默认值），但内部缓存持有
 *      自己的深拷贝，调用方随便改都改不到缓存；返回给调用方的也是新拷贝；
 *   3. `service` 可以整体为 null，也可以缺任意方法（本机老版本引擎没有豁免相关方法），一律降级不抛；
 *   4. `profileName` 是缓存键的一部分：实例被跨 profile 复用时，旧缓存会被丢弃而不是串数据。
 */

/** 「官方服务不可用」统一文案（客户端直接展示，不要在别处再拼一遍）。 */
export const OFFICIAL_UNAVAILABLE_REASON = "官方服务不可用";

/** 默认 TTL：60 秒。官方清单变化不频繁，而 650ms 的代价太高。 */
const DEFAULT_TTL_MS = 60_000;

/** 错误 → 一行可读文案（带上 code，便于用户原样复制给作者）。 */
function errorText(error) {
	const message = error instanceof Error ? error.message : String(error);
	const code = error instanceof Error && typeof error.code === "string" && error.code !== "" ? `（${error.code}）` : "";
	const text = `${message}${code}`.trim();
	return text === "" ? "未知错误" : text;
}

/**
 * 深拷贝：优先 `structuredClone`（Node ≥ 17），失败退回 JSON，再失败退回原值。
 * 为什么要拷贝：官方 `listBundles()` 的返回对象可能被引擎内部复用，调用方也可能就地改；
 * 缓存必须持有自己的一份，否则"缓存被调用方改坏"这种问题极难查。
 */
function safeClone(value) {
	if (value === null || value === void 0) return value;
	try {
		if (typeof structuredClone === "function") return structuredClone(value);
	} catch {
		/* 含函数 / 不可克隆的值 → 退回 JSON */
	}
	try {
		return JSON.parse(JSON.stringify(value));
	} catch {
		return value;
	}
}

/**
 * `listVersionExemptions()` 的返回形状是 `{ exemptions: {...} }`；也容忍直接返回豁免表本身
 * （不同版本引擎可能不带外层包装）。无法识别时给空对象，绝不抛。
 */
function unwrapExemptions(raw) {
	if (raw === null || raw === void 0) return {};
	if (typeof raw !== "object") return {};
	if (raw.exemptions !== null && raw.exemptions !== void 0 && typeof raw.exemptions === "object") return raw.exemptions;
	return raw;
}

/**
 * 创建官方清单缓存。
 *
 * @param {object} [options]
 * @param {object|null} [options.service] 引擎 `pluginManager` 服务实例（可为 null / 缺方法）
 * @param {string|null} [options.profileName] profile 名（缓存键的一部分，防跨 profile 串数据）
 * @param {number} [options.ttlMs=60000] 新鲜期（毫秒）
 * @param {() => number} [options.now] 可注入时钟（测试用；默认 `Date.now`）
 * @param {(action: string, detail: string) => void} [options.log] 可注入日志（默认静默；与 host 的 `log(action, detail)` 同签名）
 */
export function createOfficialCache({
	service = null,
	profileName = null,
	ttlMs = DEFAULT_TTL_MS,
	now = () => Date.now(),
	log = () => {}
} = {}) {
	/** 读时钟：注入的 now 抛错 / 返回非数字时退回系统时钟，保证缓存判定永远有值。 */
	const clock = () => {
		let value;
		try {
			value = typeof now === "function" ? now() : Date.now();
		} catch {
			return Date.now();
		}
		return typeof value === "number" && Number.isFinite(value) ? value : Date.now();
	};
	const ttl = typeof ttlMs === "number" && Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_TTL_MS;
	const profileKey = typeof profileName === "string" && profileName.trim() !== "" ? profileName.trim() : null;
	const emit = (detail) => {
		if (typeof log !== "function") return;
		try {
			log("officialCache", detail);
		} catch {
			/* 日志失败绝不影响主流程 */
		}
	};

	// ── 状态 ────────────────────────────────────────────────
	/** 当前缓存：`{ bundles, exemptions, cachedAt, profileName }`；null = 还没有任何数据。 */
	let cache = null;
	/** 单飞中的刷新 promise（永不 reject）；null = 没有正在进行的真实调用。 */
	let inFlight = null;
	/** invalidate 代际：写操作把代际 +1，代际变化后旧刷新结果不写缓存（防写后读回旧数据）。 */
	let generation = 0;
	let calls = 0;
	let hits = 0;
	let staleHits = 0;
	let errors = 0;
	let lastCallMs = null;
	let lastCallAt = null;
	/** 最近一次失败文案；`invalidate()` 故意不清它（供诊断）。 */
	let lastError = null;

	// ── 内部工具 ────────────────────────────────────────────
	function available() {
		return service !== null && service !== void 0 && typeof service.listBundles === "function";
	}

	/** 取当前缓存；profile 对不上（实例被跨 profile 复用）时丢弃旧缓存并返回 null。 */
	function snapshot() {
		if (cache === null) return null;
		if (cache.profileName !== profileKey) {
			emit(`profile 已从「${cache.profileName ?? "默认"}」变为「${profileKey ?? "默认"}」，丢弃旧缓存（防跨 profile 串数据）`);
			cache = null;
			return null;
		}
		return cache;
	}

	function ageOf(entry) {
		return entry === null ? null : Math.max(0, clock() - entry.cachedAt);
	}

	/** `snapshot()` 的兜底版本：异常路径里也不能再抛一次。 */
	function safeSnapshot() {
		try {
			return snapshot();
		} catch {
			return null;
		}
	}

	/** `available()` 的兜底版本（service 可能是会抛属性的代理对象）。 */
	function safeAvailable() {
		try {
			return available();
		} catch {
			return false;
		}
	}

	// ── 真实调用（单飞 + 永不 reject） ──────────────────────
	/**
	 * 发起一次真实调用；已有 in-flight 时直接复用它（**单飞**）。
	 * 返回的 promise 解析为 `{ ok, available, bundles, exemptions, cachedAt, callMs, committed, reason }`，**永不 reject**。
	 */
	function startRefresh() {
		if (inFlight !== null) return inFlight;
		if (!available()) {
			return Promise.resolve({
				ok: false,
				available: false,
				bundles: null,
				exemptions: null,
				cachedAt: null,
				callMs: 0,
				committed: false,
				reason: OFFICIAL_UNAVAILABLE_REASON
			});
		}
		const myGeneration = generation;
		const startedAt = clock();
		calls += 1;
		let settle;
		const promise = new Promise((resolve) => {
			settle = resolve;
		});
		// 先登记 inFlight 再发真实调用：即使 service 方法同步重入 read()，也不会重复起调用。
		inFlight = promise;
		void (async () => {
			let result;
			try {
				const rawBundles = await service.listBundles();
				const bundles = safeClone(Array.isArray(rawBundles) ? rawBundles : []);
				let exemptions = {};
				if (typeof service.listVersionExemptions === "function") {
					exemptions = safeClone(unwrapExemptions(await service.listVersionExemptions()));
				}
				const callMs = Math.max(0, clock() - startedAt);
				lastCallMs = callMs;
				lastCallAt = clock();
				lastError = null;
				const committed = myGeneration === generation;
				if (committed) {
					cache = { bundles, exemptions, cachedAt: clock(), profileName: profileKey };
				}
				emit(
					`刷新成功：${bundles.length} 个 bundle，耗时 ${callMs}ms` +
						(committed ? "" : "（期间发生写操作，本次结果不写缓存）")
				);
				result = {
					ok: true,
					available: true,
					bundles: safeClone(bundles),
					exemptions: safeClone(exemptions),
					cachedAt: committed ? cache.cachedAt : null,
					callMs,
					committed,
					reason: null
				};
			} catch (error) {
				errors += 1;
				const callMs = Math.max(0, clock() - startedAt);
				lastCallMs = callMs;
				lastCallAt = clock();
				lastError = `读取官方清单失败：${errorText(error)}`;
				emit(lastError);
				result = {
					ok: false,
					available: true,
					bundles: null,
					exemptions: null,
					cachedAt: null,
					callMs,
					committed: false,
					reason: lastError
				};
			}
			// 先清 in-flight 再 resolve：回调里立刻发起的 read() 不会被"已完成的 promise"挡住。
			if (inFlight === promise) inFlight = null;
			settle(result);
		})();
		return promise;
	}

	/** 统一的失败形状（无缓存时）。 */
	function emptyFailure(reason, { degraded = true, available: isAvailable = available(), startedAt = clock() } = {}) {
		return {
			ok: false,
			available: isAvailable,
			bundles: [],
			exemptions: {},
			cachedAt: null,
			ageMs: null,
			stale: false,
			fromCache: false,
			degraded,
			reason,
			ms: Math.max(0, clock() - startedAt),
			calls,
			refreshing: inFlight !== null
		};
	}

	// ── 公开 API ────────────────────────────────────────────
	/** 官方服务是否可用（service 存在且 listBundles 是函数；service 是会抛属性的代理时按 false 处理）。 */
	function availableNow() {
		return safeAvailable();
	}

	/**
	 * 读清单（stale-while-revalidate，见文件头）。
	 * @param {{ force?: boolean }} [options]
	 * @returns {Promise<{ok:boolean, available:boolean, bundles:any[], exemptions:object, cachedAt:number|null, ageMs:number|null, stale:boolean, fromCache:boolean, degraded:boolean, reason:string|null, ms:number, calls:number, refreshing:boolean}>}
	 */
	async function read(options = {}) {
		const force = options !== null && typeof options === "object" && options.force === true;
		const startedAt = clock();
		try {
			return await readInner(force, startedAt);
		} catch (error) {
			// 兜底：连"没预料到的异常"也不许冒泡到 UI（契约：read 永不抛）。
			const text = `读取官方清单异常：${errorText(error)}`;
			errors += 1;
			lastError = text;
			emit(text);
			const fallback = safeSnapshot();
			if (fallback !== null) {
				const fallbackAge = ageOf(fallback);
				return {
					ok: false,
					available: safeAvailable(),
					bundles: safeClone(fallback.bundles),
					exemptions: safeClone(fallback.exemptions),
					cachedAt: fallback.cachedAt,
					ageMs: fallbackAge,
					stale: fallbackAge >= ttl,
					fromCache: true,
					degraded: true,
					reason: text,
					ms: Math.max(0, clock() - startedAt),
					calls,
					refreshing: inFlight !== null
				};
			}
			return emptyFailure(text, { degraded: true, available: safeAvailable(), startedAt });
		}
	}

	/** read 主体（拆出来只为给外层统一兜底）。 */
	async function readInner(force, startedAt) {
		if (!available()) {
			return emptyFailure(OFFICIAL_UNAVAILABLE_REASON, { degraded: false, available: false, startedAt });
		}
		const current = snapshot();
		const age = ageOf(current);
		// ① 新鲜命中：一次真实调用都不发生
		if (current !== null && !force && age < ttl) {
			hits += 1;
			return {
				ok: true,
				available: true,
				bundles: safeClone(current.bundles),
				exemptions: safeClone(current.exemptions),
				cachedAt: current.cachedAt,
				ageMs: age,
				stale: false,
				fromCache: true,
				degraded: false,
				reason: null,
				ms: Math.max(0, clock() - startedAt),
				calls,
				refreshing: inFlight !== null
			};
		}
		// ② 过期：立刻给旧数据，后台刷新（去重由 startRefresh 的 in-flight 保证）
		if (current !== null && !force) {
			staleHits += 1;
			void startRefresh();
			return {
				ok: true,
				available: true,
				bundles: safeClone(current.bundles),
				exemptions: safeClone(current.exemptions),
				cachedAt: current.cachedAt,
				ageMs: age,
				stale: true,
				fromCache: true,
				degraded: false,
				reason: null,
				ms: Math.max(0, clock() - startedAt),
				calls,
				refreshing: true
			};
		}
		// ③ 无缓存 / force：等一次真实调用（并发 read 共用同一个 in-flight）
		const fresh = await startRefresh();
		if (fresh.ok !== true) {
			const fallback = snapshot();
			if (fallback !== null) {
				const fallbackAge = ageOf(fallback);
				return {
					ok: false,
					available: true,
					bundles: safeClone(fallback.bundles),
					exemptions: safeClone(fallback.exemptions),
					cachedAt: fallback.cachedAt,
					ageMs: fallbackAge,
					stale: fallbackAge >= ttl,
					fromCache: true,
					degraded: true,
					reason: fresh.reason ?? "读取官方清单失败",
					ms: Math.max(0, clock() - startedAt),
					calls,
					refreshing: inFlight !== null
				};
			}
			return {
				ok: false,
				available: true,
				bundles: [],
				exemptions: {},
				cachedAt: null,
				ageMs: null,
				stale: false,
				fromCache: false,
				degraded: true,
				reason: fresh.reason ?? "读取官方清单失败",
				ms: Math.max(0, clock() - startedAt),
				calls,
				refreshing: inFlight !== null
			};
		}
		const after = snapshot();
		return {
			ok: true,
			available: true,
			bundles: after !== null ? safeClone(after.bundles) : safeClone(fresh.bundles ?? []),
			exemptions: after !== null ? safeClone(after.exemptions) : safeClone(fresh.exemptions ?? {}),
			cachedAt: after !== null ? after.cachedAt : fresh.cachedAt,
			ageMs: after !== null ? ageOf(after) : 0,
			stale: false,
			fromCache: false,
			degraded: false,
			reason: null,
			ms: Math.max(0, clock() - startedAt),
			calls,
			refreshing: inFlight !== null
		};
	}

	/** 清缓存（保留 lastError 供诊断）；写操作成功后由本模块自己调用。 */
	function invalidate(reason = "") {
		generation += 1;
		const cleared = cache !== null;
		cache = null;
		emit(`缓存已失效（${cleared ? "旧缓存已丢弃" : "原本为空"}）${reason === "" ? "" : `：${reason}`}`);
		return { ok: true, cleared, lastError };
	}

	/** 计数与耗时快照（诊断面板用）。 */
	function stats() {
		const entry = cache;
		return {
			calls,
			hits,
			staleHits,
			errors,
			lastCallMs,
			lastCallAt,
			cachedAt: entry === null ? null : entry.cachedAt,
			ageMs: entry === null ? null : ageOf(entry),
			ttlMs: ttl,
			available: safeAvailable(),
			// —— 下面两项是规格之外的诊断补充（不影响上面字段的含义）——
			profile: entry === null ? profileKey : entry.profileName,
			lastError
		};
	}

	/**
	 * 官方 bundle 启停。成功后 invalidate（下一次 read 重新取清单）。
	 * @param {string} name 包名
	 * @param {boolean} enabled
	 * @returns {Promise<{ok:boolean, message:string}>}
	 */
	async function setEnabled(name, enabled) {
		const label = typeof name === "string" && name !== "" ? name : String(name ?? "");
		const wanted = enabled === true;
		try {
			if (!available() || typeof service.setBundleEnabled !== "function") {
				return { ok: false, message: `${OFFICIAL_UNAVAILABLE_REASON}（缺少 setBundleEnabled，无法切换开关）` };
			}
			await service.setBundleEnabled(name, wanted);
			invalidate(`setEnabled ${label} -> ${wanted ? "启用" : "停用"}`);
			emit(`已${wanted ? "启用" : "停用"} ${label}（缓存已失效）`);
			return { ok: true, message: `已${wanted ? "启用" : "停用"} ${label}，下次读取将重新取官方清单` };
		} catch (error) {
			const text = `切换 ${label} 开关失败：${errorText(error)}`;
			lastError = text;
			emit(text);
			return { ok: false, message: text };
		}
	}

	/**
	 * 撤销一条版本豁免（等价于 `setVersionExemption(packageVersion, runtimeVersion, false, false)`）。
	 * 成功后 invalidate。
	 * @param {string} packageVersion 包版本（如 `dsh-drydock@1.1.4`）
	 * @param {string} runtimeVersion 运行时版本
	 * @returns {Promise<{ok:boolean, message:string}>}
	 */
	async function revokeExemption(packageVersion, runtimeVersion) {
		const label = `${packageVersion ?? "?"} @ ${runtimeVersion ?? "?"}`;
		try {
			if (!available() || typeof service.setVersionExemption !== "function") {
				return { ok: false, message: `${OFFICIAL_UNAVAILABLE_REASON}（缺少 setVersionExemption，无法撤销版本豁免）` };
			}
			await service.setVersionExemption(packageVersion, runtimeVersion, false, false);
			invalidate(`revokeExemption ${label}`);
			emit(`已撤销版本豁免 ${label}（缓存已失效）`);
			return { ok: true, message: `已撤销版本豁免 ${label}，下次读取将重新取官方清单` };
		} catch (error) {
			const text = `撤销版本豁免 ${label} 失败：${errorText(error)}`;
			lastError = text;
			emit(text);
			return { ok: false, message: text };
		}
	}

	/**
	 * 预热：立即发起一次真实调用（不等待）。返回的 promise **永不 reject**，调用方可以不 await。
	 * 已有 in-flight 时复用同一次调用（不会为预热重复付 650ms）。
	 * @returns {Promise<{ok:boolean, available:boolean, reason?:string|null}>}
	 */
	function prefetch() {
		let promise;
		try {
			promise = startRefresh();
		} catch (error) {
			return Promise.resolve({ ok: false, available: safeAvailable(), reason: `预取官方清单失败：${errorText(error)}` });
		}
		// 双层防御：startRefresh 本身不 reject，这里再挂一次 catch，杜绝未捕获拒绝。
		return promise.catch((error) => ({
			ok: false,
			available: safeAvailable(),
			reason: `预取官方清单失败：${errorText(error)}`
		}));
	}

	return {
		available: availableNow,
		read,
		invalidate,
		stats,
		setEnabled,
		revokeExemption,
		prefetch
	};
}
