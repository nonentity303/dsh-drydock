/**
 * lib/autostart-heal.mjs — 自启自愈（E2）的判定与编排（纯函数 + 注入式，无 fs、无注册表、无进程）。
 *
 * 背景（2026-12-07 事故，见 `dev-docs/drydock-1.2-施工方案.md` §3.7.1 ②③）：
 * `~/.dsh` 被破坏时，`profiles/web/open-boot-autostart.vbs` 与它一起消失，而
 * `HKCU\...\Run\DSHWebFront` 仍指向那个不存在的脚本 → 重启后 3081 起不来；
 * 旧实现 `--autostart-status` 只报「✘ 不存在（自启会失败）」，**只报不修**，必须人工介入。
 *
 * 本模块把「要不要自愈 / 怎么防抖 / 什么时候停手」全部抽成可注入的纯逻辑：
 *   - `checkAutostart(probes)`：三项校验（Run 键 / shim 与 open-boot.mjs / 锁端口归属）；
 *   - `decideHealAction(...)`：墓碑、未安装、健康、防抖（30 分钟同因只修一次）、放弃（连续失败 3 次）；
 *   - `recordHealResult(...)`：把一次修复结果折进状态（连续失败计数 / stopped / attempts）；
 *   - `formatHealEntry(...)`：health.log 的一行（`autostart-repaired` / `autostart-heal-failed` / `autostart-heal-gaveup`）；
 *   - `runHealCycle(...)`：一次心跳的完整编排（校验 → 判定 → 调注入的 repair → 落状态与日志行）。
 *
 * 设计红线：
 *   1. **绝不 spawn 外部进程**：repair 由调用方（bin/open-boot.mjs）注入，内部只调用同一进程里的
 *      `installAutostart()` 核心逻辑；本模块自己不做任何 IO。
 *   2. 墓碑（`<profile>/autostart.disabled`）存在 → 永不复活（用户显式卸载过）。
 *   3. 防抖：同一原因 30 分钟内只修一次（避免注册表/杀软持续失败时把日志打爆）。
 *   4. 连续失败 3 次 → stopped（停止自愈并告警），不再无限重试。
 *   5. 全部判定可注入 `now` 与探针结果 → 测试全部用假注册表/假 fs/假时钟。
 */

/** 自愈默认参数（可被调用方覆盖，测试直接传 options）。 */
export const AUTOSTART_HEAL_DEFAULTS = Object.freeze({
	/** 同一原因的最小修复间隔：30 分钟。 */
	debounceMs: 30 * 60 * 1000,
	/** 连续失败多少次后停止自愈并告警。 */
	maxConsecutiveFailures: 3,
	/** 状态里保留的尝试记录条数（防止状态文件无限增长）。 */
	maxAttempts: 20
});

/** 三项校验的固定 id（日志与断言都按它对齐）。 */
export const HEAL_CHECK_IDS = Object.freeze(["run-key", "shim", "lock-port"]);

/** 空状态。所有字段都可 JSON 序列化。 */
export function emptyHealState() {
	return {
		consecutiveFailures: 0,
		stopped: false,
		gaveUpAt: null,
		gaveUpReason: null,
		lastAttemptAt: null,
		lastAttemptOk: null,
		lastReason: null,
		attempts: []
	};
}

const isNum = (value) => typeof value === "number" && Number.isFinite(value);
const isStr = (value) => typeof value === "string" && value !== "";

/** 把任意读回来的状态收敛成可安全使用的形状（坏数据/旧字段一律当缺省）。 */
export function normalizeHealState(value, options = {}) {
	const max = Number.isInteger(options.maxAttempts) ? options.maxAttempts : AUTOSTART_HEAL_DEFAULTS.maxAttempts;
	const source = value !== null && typeof value === "object" ? value : {};
	const attempts = Array.isArray(source.attempts)
		? source.attempts
			.filter((item) => item !== null && typeof item === "object" && isNum(item.at) && isStr(item.reason))
			.slice(-max)
			.map((item) => ({
				at: item.at,
				ok: item.ok === true,
				reason: String(item.reason),
				oldValue: isStr(item.oldValue) ? String(item.oldValue).slice(0, 500) : null,
				newValue: isStr(item.newValue) ? String(item.newValue).slice(0, 500) : null,
				error: isStr(item.error) ? String(item.error).slice(0, 500) : null
			}))
		: [];
	return {
		consecutiveFailures: Number.isInteger(source.consecutiveFailures) && source.consecutiveFailures > 0 ? source.consecutiveFailures : 0,
		stopped: source.stopped === true,
		gaveUpAt: isNum(source.gaveUpAt) ? source.gaveUpAt : null,
		gaveUpReason: isStr(source.gaveUpReason) ? String(source.gaveUpReason) : null,
		lastAttemptAt: isNum(source.lastAttemptAt) ? source.lastAttemptAt : null,
		lastAttemptOk: typeof source.lastAttemptOk === "boolean" ? source.lastAttemptOk : null,
		lastReason: isStr(source.lastReason) ? String(source.lastReason) : null,
		attempts
	};
}

/**
 * 从包装 .vbs 的**正文**里解析出 `open-boot.mjs` 目标（审计③ L8 的两种形态都支持）：
 *   - profile 内 shim（1.1.7 形态）：`script = base & "\node_modules\dsh-drydock\bin\open-boot.mjs"`
 *   - 外置 shim（1.2.0 E1 形态）：`script = base & "\bin\open-boot.mjs"`
 *   - 绝对路径（容错）：`script = "C:\...\bin\open-boot.mjs"`
 * 只认以 `open-boot.mjs` 结尾的目标；解析不出返回 null（调用方据此判「包装脚本不可用」）。
 * @param {string} text .vbs 正文（ASCII 或已解码的 UTF-16）
 * @returns {{kind:"relative"|"absolute", value:string}|null}
 */
export function parseShimTarget(text) {
	if (typeof text !== "string" || text.trim() === "") return null;
	const relative = /script\s*=\s*base\s*&\s*"([^"]+)"/i.exec(text);
	if (relative && /open-boot\.mjs$/i.test(relative[1])) return { kind: "relative", value: relative[1] };
	const absolute = /script\s*=\s*"([^"]+)"/i.exec(text);
	if (absolute && /open-boot\.mjs$/i.test(absolute[1])) return { kind: "absolute", value: absolute[1] };
	return null;
}

/**
 * 三项校验（纯函数；所有事实由探针注入）。
 *
 * ① Run 键存在且是字符串值；
 * ② 它指向的 .vbs 存在，且能解析出可用的 open-boot.mjs（existsSync 结果由探针给出）；
 * ③ 锁端口（port+1000）持有者是自己。锁端口探测不可用（null）时**不算失败**（读不到 ≠ 不是自己），
 *    只在 checks 里标 `unknown`，避免把「探测被拦」误判成「故障」然后反复修。
 *
 * @param {object} probes
 * @param {string|null} probes.runValue Run 值原始数据（null = 键/值不存在）
 * @param {string|null} probes.shimPath 解析出的 .vbs 路径
 * @param {boolean} probes.shimExists .vbs 是否存在
 * @param {{kind:string,value:string}|null} probes.shimTarget parseShimTarget 的结果
 * @param {string|null} probes.openBootPath 由 shim 目标推导出的 open-boot.mjs 绝对路径
 * @param {boolean} probes.openBootExists 该路径是否存在
 * @param {number|null} probes.lockPort 锁端口（null = 无法推导）
 * @param {number|null} probes.lockOwner 锁端口占用者 pid（null = 探测不可用）
 * @param {number|null} probes.selfPid 当前进程 pid
 * @returns {{ok:boolean, failures:Array<{reason:string,detail:string}>, checks:object, runValue:string|null, shimPath:string|null, openBootPath:string|null}}
 */
export function checkAutostart(probes = {}) {
	const failures = [];
	const checks = {};

	// ① Run 键
	if (!isStr(probes.runValue)) {
		failures.push({ reason: "run-key-missing", detail: "HKCU\\...\\Run\\DSHWebFront 不存在或没有可用的 .vbs 路径" });
		checks.runKey = { id: "run-key", ok: false, state: "missing" };
	} else {
		checks.runKey = { id: "run-key", ok: true, state: "ok" };
	}

	// ② .vbs + open-boot.mjs
	if (isStr(probes.runValue)) {
		if (!isStr(probes.shimPath)) {
			failures.push({ reason: "shim-path-unresolved", detail: "Run 值里解析不出 .vbs 路径（不是本工具的形态）" });
			checks.shim = { id: "shim", ok: false, state: "unresolved" };
		} else if (probes.shimExists !== true) {
			failures.push({ reason: "shim-missing", detail: `包装脚本不存在：${probes.shimPath}` });
			checks.shim = { id: "shim", ok: false, state: "missing" };
		} else if (probes.shimTarget === null || probes.shimTarget === undefined) {
			failures.push({ reason: "shim-unresolvable", detail: `包装脚本里解析不出 open-boot.mjs：${probes.shimPath}` });
			checks.shim = { id: "shim", ok: false, state: "unresolvable" };
		} else if (!isStr(probes.openBootPath)) {
			failures.push({ reason: "open-boot-unresolved", detail: `无法由 shim 目标推导 open-boot.mjs 路径：${probes.shimPath}` });
			checks.shim = { id: "shim", ok: false, state: "open-boot-unresolved" };
		} else if (probes.openBootExists !== true) {
			failures.push({ reason: "open-boot-missing", detail: `open-boot.mjs 不存在：${probes.openBootPath}` });
			checks.shim = { id: "shim", ok: false, state: "open-boot-missing" };
		} else {
			checks.shim = { id: "shim", ok: true, state: "ok" };
		}
	} else {
		checks.shim = { id: "shim", ok: false, state: "skipped" };
	}

	// ③ 锁端口归属
	if (!Number.isInteger(probes.lockPort) || probes.lockPort <= 0) {
		checks.lockPort = { id: "lock-port", ok: false, state: "unknown", detail: "无法推导锁端口" };
	} else if (!Number.isInteger(probes.lockOwner) || probes.lockOwner <= 0) {
		// 探测不可用：读不到 ≠ 不是自己 → 不触发修复（否则每次心跳都会重建一遍）
		checks.lockPort = { id: "lock-port", ok: true, state: "unknown", detail: "锁端口归属探测不可用（netstat 被拦/无输出），本次不据此判定" };
	} else if (Number.isInteger(probes.selfPid) && probes.selfPid > 0 && probes.lockOwner !== probes.selfPid) {
		failures.push({ reason: "lock-port-foreign", detail: `锁端口 ${probes.lockPort} 被 pid ${probes.lockOwner} 持有（本进程 pid ${probes.selfPid}）` });
		checks.lockPort = { id: "lock-port", ok: false, state: "foreign", owner: probes.lockOwner };
	} else {
		checks.lockPort = { id: "lock-port", ok: true, state: "self", owner: probes.lockOwner };
	}

	return {
		ok: failures.length === 0,
		failures,
		checks,
		runValue: isStr(probes.runValue) ? probes.runValue : null,
		shimPath: isStr(probes.shimPath) ? probes.shimPath : null,
		openBootPath: isStr(probes.openBootPath) ? probes.openBootPath : null
	};
}

/**
 * 这一刻要不要修自启（纯函数）。
 *
 * 优先级：墓碑 → 未安装过自启（没有 marker，用户从没要求过，绝不擅自装）→ 健康 → 已停止（连续失败 3 次）
 *        → 防抖（同因 30 分钟内只修一次）→ 修。
 *
 * @param {object} input
 * @param {number} input.now 当前时间（毫秒）
 * @param {object} [input.state] 自愈状态（normalize 之前也行）
 * @param {Array<{reason:string,detail:string}>} input.failures checkAutostart 的失败项
 * @param {boolean} [input.tombstoned] `<profile>/autostart.disabled` 是否存在
 * @param {boolean} [input.installed] 是否曾经安装过自启（marker 存在）
 * @param {object} [input.options] 覆盖 AUTOSTART_HEAL_DEFAULTS
 * @returns {{action:"none"|"skip"|"stopped"|"repair", reason:string, detail:string, failures:Array, waitUntil?:number}}
 */
export function decideHealAction(input = {}) {
	const options = { ...AUTOSTART_HEAL_DEFAULTS, ...(input.options || {}) };
	const now = input.now;
	const state = normalizeHealState(input.state, options);
	const failures = Array.isArray(input.failures) ? input.failures : [];
	const base = { failures, detail: "" };

	if (input.tombstoned === true) {
		return { action: "skip", reason: "tombstoned", detail: "存在墓碑 autostart.disabled（用户显式卸载过自启），**不得复活**", ...base };
	}
	if (input.installed !== true) {
		return { action: "skip", reason: "not-installed", detail: "没有自启安装标记（用户从没装过自启），不自作主张安装", ...base };
	}
	if (failures.length === 0) {
		return { action: "none", reason: "healthy", detail: "三项校验全部通过", ...base };
	}
	if (state.stopped === true) {
		return { action: "stopped", reason: "gave-up", detail: `连续修复失败 ${state.consecutiveFailures} 次后已停止自愈（${state.gaveUpReason ?? "原因未知"}）；重装自启用 --install-autostart`, ...base };
	}
	const reason = failures[0].reason;
	const last = [...state.attempts].reverse().find((item) => item.reason === reason) ?? null;
	if (last !== null && now - last.at < options.debounceMs) {
		return {
			action: "skip",
			reason: "debounced",
			detail: `原因 ${reason} 在 ${Math.round(options.debounceMs / 60000)} 分钟内已修过（上次 ${new Date(last.at).toISOString()}），本次不重复`,
			...base,
			waitUntil: last.at + options.debounceMs
		};
	}
	return { action: "repair", reason, detail: failures[0].detail, ...base };
}

/**
 * 把一次修复结果折进状态（不修改入参）。
 * 成功 → 清空连续失败；失败 → 连续失败 +1，达到上限则 stopped 并记录放弃时刻。
 */
export function recordHealResult(state, { now, reason, ok, oldValue = null, newValue = null, error = null } = {}, options = {}) {
	const max = Number.isInteger(options.maxConsecutiveFailures) ? options.maxConsecutiveFailures : AUTOSTART_HEAL_DEFAULTS.maxConsecutiveFailures;
	const cap = Number.isInteger(options.maxAttempts) ? options.maxAttempts : AUTOSTART_HEAL_DEFAULTS.maxAttempts;
	const base = normalizeHealState(state, { maxAttempts: cap });
	const attempt = {
		at: now,
		ok: ok === true,
		reason: String(reason ?? "unknown"),
		oldValue: isStr(oldValue) ? String(oldValue).slice(0, 500) : null,
		newValue: isStr(newValue) ? String(newValue).slice(0, 500) : null,
		error: isStr(error) ? String(error).slice(0, 500) : null
	};
	const next = {
		...base,
		lastAttemptAt: now,
		lastAttemptOk: attempt.ok,
		lastReason: attempt.reason,
		attempts: [...base.attempts, attempt].slice(-cap)
	};
	if (attempt.ok) {
		next.consecutiveFailures = 0;
	} else {
		next.consecutiveFailures = base.consecutiveFailures + 1;
		if (next.consecutiveFailures >= max && !next.stopped) {
			next.stopped = true;
			next.gaveUpAt = now;
			next.gaveUpReason = attempt.reason;
		}
	}
	return next;
}

/** 单行字段清洗（health.log 里不出现换行/制表符，长度有上限）。 */
function field(value, max = 300) {
	if (value === null || value === undefined || value === "") return "-";
	const text = String(value).replace(/[\r\n\t]+/g, " ").slice(0, max);
	return text === "" ? "-" : text;
}

/**
 * 生成 health.log 的一行（行首是 ISO 时间，`pruneHealthEntries` 才能按 7 天轮转）。
 * kind：repaired → `autostart-repaired`；failed → `autostart-heal-failed`；gaveup → `autostart-heal-gaveup`。
 */
export function formatHealEntry({ at = Date.now(), kind = "repaired", reason = "unknown", oldValue = null, newValue = null, error = null, attempts = 0 } = {}) {
	const iso = new Date(at).toISOString();
	const reasonText = field(reason, 120);
	if (kind === "failed") {
		return `${iso} autostart-heal-failed reason=${reasonText} old=${field(oldValue)} error=${field(error)}`;
	}
	if (kind === "gaveup") {
		return `${iso} autostart-heal-gaveup reason=${reasonText} attempts=${Number.isInteger(attempts) ? attempts : 0}（连续修复失败，已停止自愈；重装自启用 --install-autostart）`;
	}
	return `${iso} autostart-repaired reason=${reasonText} old=${field(oldValue)} new=${field(newValue)}`;
}

/**
 * 一次心跳的完整自愈编排（纯逻辑 + 注入 repair，可 await）。
 *
 * @param {object} input
 * @param {number} input.now 假时钟
 * @param {object} [input.state] 自愈状态
 * @param {object} input.probes checkAutostart 的探针输入
 * @param {boolean} [input.tombstoned] 墓碑存在
 * @param {boolean} [input.installed] 自启安装标记存在
 * @param {(ctx:object)=>Promise<{ok:boolean,newValue?:string,message?:string}>|{ok:boolean,newValue?:string,message?:string}} [input.repair]
 * @param {object} [input.options] 覆盖 AUTOSTART_HEAL_DEFAULTS
 * @returns {Promise<{action:string, reason:string, repaired:boolean, check:object, entries:string[], state:object, result:object|null, gaveUp:boolean}>}
 */
export async function runHealCycle(input = {}) {
	const options = { ...AUTOSTART_HEAL_DEFAULTS, ...(input.options || {}) };
	const check = checkAutostart(input.probes || {});
	const decision = decideHealAction({
		now: input.now,
		state: input.state,
		failures: check.failures,
		tombstoned: input.tombstoned === true,
		installed: input.installed === true,
		options
	});
	const state = normalizeHealState(input.state, options);
	const outcome = { action: decision.action, reason: decision.reason, detail: decision.detail, repaired: false, check, entries: [], state, result: null, gaveUp: false };
	if (decision.action !== "repair") return outcome;
	if (typeof input.repair !== "function") {
		return { ...outcome, action: "skip", reason: "no-repairer", detail: "调用方没有注入 repair（只读检查模式）" };
	}

	let result;
	try {
		result = await input.repair({ now: input.now, reason: decision.reason, failures: decision.failures, check });
	} catch (error) {
		result = { ok: false, message: error instanceof Error ? error.message : String(error) };
	}
	const ok = result !== null && typeof result === "object" && result.ok === true;
	const next = recordHealResult(state, {
		now: input.now,
		reason: decision.reason,
		ok,
		oldValue: check.runValue,
		newValue: ok ? (result.newValue ?? null) : null,
		error: ok ? null : (result?.message ?? "未知错误")
	}, options);
	const entries = [formatHealEntry({
		at: input.now,
		kind: ok ? "repaired" : "failed",
		reason: decision.reason,
		oldValue: check.runValue,
		newValue: ok ? (result.newValue ?? null) : null,
		error: ok ? null : (result?.message ?? "未知错误")
	})];
	const justGaveUp = next.stopped === true && state.stopped !== true;
	if (justGaveUp) {
		entries.push(formatHealEntry({ at: input.now, kind: "gaveup", reason: decision.reason, attempts: next.consecutiveFailures }));
	}
	return { ...outcome, action: "repair", repaired: ok, entries, state: next, result: result ?? null, gaveUp: justGaveUp };
}

/** 只读摘要（`--autostart-status` / 3081 页面用；不含命令行与绝对路径之外的可执行细节）。 */
export function healStatus(state, { now = Date.now(), options = AUTOSTART_HEAL_DEFAULTS } = {}) {
	const base = normalizeHealState(state, options);
	return {
		stopped: base.stopped,
		consecutiveFailures: base.consecutiveFailures,
		lastAttemptAt: base.lastAttemptAt,
		lastAttemptOk: base.lastAttemptOk,
		lastReason: base.lastReason,
		gaveUpAt: base.gaveUpAt,
		attempts: base.attempts.length,
		debounceMs: options.debounceMs
	};
}
