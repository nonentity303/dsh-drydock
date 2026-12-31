/**
 * lib/watchdog.mjs — 引擎"外灾"看门狗。
 *
 * 判定部分是**纯函数**（无进程、无网络；`now` 可注入）；文件读写只出现在 `readEngineIntentFile` /
 * `writeEngineIntentFile` / `releaseEngineIntentFile`（自更新维护意图，`fsx` 可注入便于测试）。
 *
 * 背景（2026-11-28 事故）：用户走开后，3080 引擎掉线；3081 启动器的常驻守护只保证
 * "3081 自己有服务"，引擎是否在线只在 10 分钟心跳里被**报告**，从不自动拉起；
 * 而 `/api/boot` 的可见窗口路径失败后也不回退到"重启引擎"使用的直达启动。
 * 结果：用户回来必须手动点「重启引擎」。本模块把"要不要自动拉起"的判定抽成纯函数，
 * 供 `bin/open-boot.mjs --supervise` 调用，并由 `test-watchdog.mjs` 用假时钟覆盖。
 * 1.3.2：新增 `maintenance` 维护意图（自更新停引擎→装→起）与读写助手，供 `self-update.mjs` 与
 * `open-boot.mjs` 共用同一份文件格式（`<profile>/.drydock/engine-intent.json`）。
 *
 * 设计红线（与 drydock 契约一致）：
 *   1. 只在**连续 N 次**引擎不健康后才动手（单次握手抖动/引擎启动窗口不误杀）；
 *   2. 用户显式"停止引擎"后（intent=stop）绝不自动拉起；"重启进行中"的短窗口内也让路；
 *      自更新维护窗口（intent=maintenance）内也让路，但**有上限**：超过 maintenanceInflightMs
 *      视为陈旧意图（worker 崩了/卡死），由看门狗接管拉起；
 *   3. 有退避与每小时上限，拉不起来就停手并留证据，不无限重启打爆现场；
 *   4. 全部判定可注入时间（`now`），不读系统时钟之外的任何外部状态。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** 默认参数（可用 `--watchdog-*` 参数覆盖，或测试直接传 options）。 */
export const WATCHDOG_DEFAULTS = Object.freeze({
	/** 连续多少次"引擎不健康"才自动拉起（巡检间隔默认 60s → 2 次≈2 分钟）。 */
	downThreshold: 2,
	/** 每小时最多自动拉起次数。 */
	maxPerHour: 6,
	hourMs: 60 * 60 * 1000,
	/** 失败退避：第 1/2/3/4+ 次失败的等待时间（毫秒）。 */
	backoffMs: Object.freeze([30 * 1000, 60 * 1000, 120 * 1000, 300 * 1000]),
	/** 两次自动拉起之间至少间隔（毫秒）。 */
	minAttemptGapMs: 60 * 1000,
	/** `intent=restart`（重启进行中）的让路窗口：超过这个时间就视为陈旧意图，不再让路。 */
	restartInflightMs: 2 * 60 * 1000,
	/**
	 * `intent=maintenance`（自更新停引擎→装→起）的让路窗口：默认 10 分钟。
	 * 正常一次自更新停机 13–45 s（预演不计入），300 s 超时 + 回滚最多 ~10 分钟；超过窗口
	 * 视为自更新 worker 已消失（被杀/卡死）→ 不再让路，看门狗按正常阈值/退避接管拉起。
	 */
	maintenanceInflightMs: 10 * 60 * 1000,
	/** 状态里保留的尝试记录条数（防止状态文件无限增长）。 */
	maxAttempts: 20
});

/** 空状态。所有字段都是可 JSON 序列化的原始值。 */
export function emptyWatchdogState() {
	return {
		consecutiveFailures: 0,
		downSince: null,
		lastCheckAt: null,
		lastOkAt: null,
		lastAttemptAt: null,
		lastAttemptOk: null,
		autoRestarts: 0,
		lastRestartAt: null,
		lastError: null,
		attempts: []
	};
}

/** 把任意读回来的状态收敛成可安全使用的形状（坏数据/旧版本字段一律当缺省）。 */
export function normalizeWatchdogState(value, options = {}) {
	const max = Number.isInteger(options.maxAttempts) ? options.maxAttempts : WATCHDOG_DEFAULTS.maxAttempts;
	const source = value !== null && typeof value === "object" ? value : {};
	const num = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
	const str = (v) => (typeof v === "string" && v !== "" ? v : null);
	const attempts = Array.isArray(source.attempts)
		? source.attempts
			.filter((a) => a !== null && typeof a === "object" && typeof a.at === "number" && Number.isFinite(a.at))
			.slice(-max)
			.map((a) => ({ at: a.at, ok: a.ok === true, error: str(a.error), trigger: str(a.trigger) }))
		: [];
	return {
		consecutiveFailures: Number.isInteger(source.consecutiveFailures) && source.consecutiveFailures > 0 ? source.consecutiveFailures : 0,
		downSince: num(source.downSince),
		lastCheckAt: num(source.lastCheckAt),
		lastOkAt: num(source.lastOkAt),
		lastAttemptAt: num(source.lastAttemptAt),
		lastAttemptOk: typeof source.lastAttemptOk === "boolean" ? source.lastAttemptOk : null,
		autoRestarts: Number.isInteger(source.autoRestarts) && source.autoRestarts > 0 ? source.autoRestarts : 0,
		lastRestartAt: num(source.lastRestartAt),
		lastError: str(source.lastError),
		attempts
	};
}

/**
 * 记录一次健康巡检结果，返回新状态（不修改入参）。
 * 引擎健康 → 清空连续失败并记录 lastOkAt；不健康 → 递增并记录 downSince。
 */
export function applyHealthCheck(state, { now, engineOk }) {
	const base = normalizeWatchdogState(state);
	const next = { ...base, lastCheckAt: now, attempts: [...base.attempts] };
	if (engineOk) {
		next.consecutiveFailures = 0;
		next.downSince = null;
		next.lastOkAt = now;
		return next;
	}
	next.consecutiveFailures = base.consecutiveFailures + 1;
	if (next.downSince === null) next.downSince = now;
	return next;
}

/**
 * 记录一次"自动拉起"的结果，返回新状态（不修改入参）。
 * 成功 → autoRestarts+1、lastRestartAt；失败 → lastError；两侧都记 attempts（有上限）。
 */
export function applyStartAttempt(state, { now, ok, error = null, trigger = "watchdog" }, options = {}) {
	const base = normalizeWatchdogState(state);
	const max = Number.isInteger(options.maxAttempts) ? options.maxAttempts : WATCHDOG_DEFAULTS.maxAttempts;
	const attempt = { at: now, ok: ok === true, error: error === null || error === undefined ? null : String(error).slice(0, 500), trigger };
	const next = {
		...base,
		lastAttemptAt: now,
		lastAttemptOk: ok === true,
		attempts: [...base.attempts, attempt].slice(-max)
	};
	if (ok) {
		next.autoRestarts = base.autoRestarts + 1;
		next.lastRestartAt = now;
		next.lastError = null;
		next.consecutiveFailures = 0;
		next.downSince = null;
	} else {
		next.lastError = attempt.error;
	}
	return next;
}

/** 最近 1 小时内成功/尝试的次数（用于每小时上限）。 */
export function attemptsInWindow(state, { now, windowMs = WATCHDOG_DEFAULTS.hourMs }) {
	const base = normalizeWatchdogState(state);
	return base.attempts.filter((a) => now - a.at < windowMs).length;
}

/**
 * 连续失败尝试的次数：从 attempts 末尾向前数，直到遇到一次成功。
 * 用于选择退避档位（失败越久退避越长）。
 */
export function consecutiveAttemptFailures(state) {
	const base = normalizeWatchdogState(state);
	let count = 0;
	for (let i = base.attempts.length - 1; i >= 0; i--) {
		if (base.attempts[i].ok) break;
		count++;
	}
	return count;
}

/**
 * 意图时间戳归一：number（ms）直接用，字符串走 Date.parse；缺失/非法 → NaN。
 * （maintenance / restart 的让路窗口都靠它判断「是不是还在窗口内」。）
 */
function parseIntentAt(intent) {
	if (!intent || typeof intent !== "object") return NaN;
	const raw = intent.at;
	if (typeof raw === "number") return raw;
	if (typeof raw === "string" && raw !== "") return Date.parse(raw);
	return NaN;
}

/**
 * 核心判定：这一刻要不要自动拉起引擎？
 *
 * @param {object} input
 * @param {number} input.now 当前时间（毫秒）
 * @param {boolean} input.engineOk 本次巡检的引擎健康结果
 * @param {object} [input.state] 看门狗状态（normalizeWatchdogState 之前也行）
 * @param {{action?:string,at?:string|number,source?:string|null,releasedAt?:string|number|null,reason?:string|null}|null} [input.intent] 引擎意图（start/stop/restart/maintenance）
 * @param {object} [input.options] 覆盖 WATCHDOG_DEFAULTS 的字段
 * @returns {{action:"recovered"|"observe"|"skip"|"wait"|"rate-limited"|"start", reason:string, consecutiveFailures:number, retryAt:number|null}}
 */
export function decideWatchdogAction(input) {
	const options = { ...WATCHDOG_DEFAULTS, ...(input && input.options) };
	const now = input.now;
	const state = normalizeWatchdogState(input.state, options);
	const intent = input.intent !== null && typeof input.intent === "object" ? input.intent : null;
	const failures = state.consecutiveFailures;
	const base = { consecutiveFailures: failures, retryAt: null };

	if (input.engineOk) return { action: "recovered", reason: "引擎健康，无需动作", ...base };

	if (intent && intent.action === "stop") {
		return { action: "skip", reason: "用户显式停止过引擎（intent=stop），看门狗不自动拉起", ...base };
	}
	if (intent && intent.action === "restart") {
		const at = parseIntentAt(intent);
		if (Number.isFinite(at) && now - at < options.restartInflightMs) {
			return { action: "wait", reason: "「重启引擎」进行中，让路", ...base };
		}
	}
	if (intent && intent.action === "maintenance") {
		// 自更新维护窗口：自更新在停引擎前写 maintenance。窗口内让路（不抢拉新引擎，避免和正在装包/回滚打架）；
		// 窗口外（worker 已消失/卡死）视为陈旧意图 → 落回正常阈值/退避判定，由看门狗接管拉起。
		// 若 worker 已写 releasedAt（正常完成/失败收尾），立刻不再让路。
		const at = parseIntentAt(intent);
		const released = intent.releasedAt !== null && intent.releasedAt !== undefined;
		const stillInWindow = !released && Number.isFinite(at) && now - at < options.maintenanceInflightMs;
		if (stillInWindow) {
			return { action: "wait", reason: `自更新维护中（intent=maintenance，${Math.round((options.maintenanceInflightMs - (now - at)) / 1000)}s 后过期），让路`, ...base };
		}
		// 窗口外 / 已释放：不提前让路，落回下面的正常阈值 + 退避判定（看门狗接管拉起）
	}

	if (failures < options.downThreshold) {
		return { action: "observe", reason: `连续不健康 ${failures}/${options.downThreshold} 次，继续观察`, ...base };
	}

	const recent = attemptsInWindow(state, { now, windowMs: options.hourMs });
	if (recent >= options.maxPerHour) {
		return { action: "rate-limited", reason: `最近 1 小时已自动拉起 ${recent} 次（上限 ${options.maxPerHour}），暂停自动拉起`, ...base };
	}

	if (state.lastAttemptAt !== null) {
		const since = now - state.lastAttemptAt;
		if (since < options.minAttemptGapMs) {
			return { action: "wait", reason: `距上次自动拉起仅 ${Math.round(since / 1000)}s，等待最小间隔`, ...base };
		}
		if (state.lastAttemptOk === false) {
			const streak = consecutiveAttemptFailures(state);
			const idx = Math.min(Math.max(streak, 1), options.backoffMs.length) - 1;
			const wait = options.backoffMs[idx];
			if (since < wait) {
				return { action: "wait", reason: `上次拉起失败（第 ${streak} 次），退避 ${Math.round(wait / 1000)}s`, ...base, retryAt: state.lastAttemptAt + wait };
			}
		}
	}

	return {
		action: "start",
		reason: `连续 ${failures} 次不健康${state.downSince !== null ? `（自 ${new Date(state.downSince).toISOString()} 起）` : ""}，自动拉起引擎`,
		...base
	};
}

/** 读「引擎意图」：可注入文件系统（测试用），默认读 `<profileDir>/.drydock/engine-intent.json`。 */
export function readEngineIntentFile(profileDir, { fsx = null } = {}) {
	if (typeof profileDir !== "string" || profileDir === "") return null;
	const file = join(profileDir, ".drydock", "engine-intent.json");
	try {
		const read = fsx && typeof fsx.readFileSync === "function" ? fsx.readFileSync : readFileSync;
		const raw = JSON.parse(String(read(file, "utf8")));
		return normalizeEngineIntent(raw);
	} catch {
		return null;
	}
}

/**
 * 把读回来的意图对象收敛成安全形状（坏数据/缺字段 → null）。
 * 保留 `at`（ISO 或 ms 数值皆可）、`source`、`reason`、`releasedAt`（维护窗口结束标记）。
 */
export function normalizeEngineIntent(raw) {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
	if (typeof raw.action !== "string" || raw.action === "") return null;
	return {
		action: raw.action,
		at: raw.at ?? null,
		source: typeof raw.source === "string" ? raw.source : null,
		reason: typeof raw.reason === "string" ? raw.reason : null,
		releasedAt: raw.releasedAt ?? null
	};
}

/** 原子写「引擎意图」：写 `<dir>/.drydock/engine-intent.json`（tmp → rename）。成功返回 true。 */
export function writeEngineIntentFile(profileDir, { action, source = null, reason = null, at = new Date().toISOString(), releasedAt = null, extra = {} } = {}) {
	if (typeof profileDir !== "string" || profileDir === "") return false;
	const dir = join(profileDir, ".drydock");
	const file = join(dir, "engine-intent.json");
	try {
		mkdirSync(dir, { recursive: true });
		const tmp = `${file}.tmp-${process.pid}`;
		const payload = { action, at, source, reason, ...extra };
		if (releasedAt !== null && releasedAt !== undefined) payload.releasedAt = releasedAt;
		writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", "utf8");
		renameSync(tmp, file);
		return true;
	} catch {
		return false;
	}
}

/**
 * 清掉自更新写的维护意图：仅当当前 intent 还是 `maintenance` 且属于这个 source 时才写 `releasedAt`
 * （或 action=start）。若用户在这期间改成了 stop，绝不覆盖 —— 用户意图优先。
 * 返回是否动过文件。
 */
export function releaseEngineIntentFile(profileDir, { source = "self-update", fsx = null } = {}) {
	const current = readEngineIntentFile(profileDir, { fsx });
	if (current === null || current.action !== "maintenance") return false;
	if (source !== null && current.source !== null && current.source !== source) return false;
	return writeEngineIntentFile(profileDir, {
		action: "maintenance", source: current.source ?? source, reason: current.reason ?? null,
		at: current.at ?? new Date().toISOString(), releasedAt: new Date().toISOString()
	});
}

/**
 * 给 `/api/status` / 3081 页面用的只读摘要。
 * 只暴露"可公开"的事实：不包含路径与命令行。
 */
export function watchdogStatus(state, { now = Date.now(), intent = null, options = WATCHDOG_DEFAULTS } = {}) {
	const base = normalizeWatchdogState(state);
	const decision = decideWatchdogAction({ now, engineOk: false, state: base, intent, options });
	const nextRetryAt = decision.action === "wait" || decision.action === "rate-limited"
		? (decision.retryAt ?? (base.lastAttemptAt === null ? null : base.lastAttemptAt + options.backoffMs[0]))
		: null;
	return {
		enabled: true,
		intent: intent && typeof intent.action === "string" ? intent.action : null,
		intentAt: intent && (intent.at ?? null) || null,
		intentSource: intent && typeof intent.source === "string" ? intent.source : null,
		maintenance: intent && intent.action === "maintenance" && !(intent.releasedAt !== null && intent.releasedAt !== undefined)
			? { inflightMs: options.maintenanceInflightMs ?? WATCHDOG_DEFAULTS.maintenanceInflightMs, releasedAt: null }
			: null,
		downSince: base.downSince,
		lastCheckAt: base.lastCheckAt,
		lastOkAt: base.lastOkAt,
		consecutiveFailures: base.consecutiveFailures,
		autoRestarts: base.autoRestarts,
		lastRestartAt: base.lastRestartAt,
		lastError: base.lastError,
		nextRetryAt,
		lastDecision: decision.action,
		lastDecisionReason: decision.reason
	};
}

/**
 * 端口被占但身份握手失败时：占用者是不是**本工具自己的启动器**（pid 文件对得上 + 映像是 node）。
 * 是 → 可以像"卡死的启动器"一样回收；否 → 保持"只报告、不动手"。
 */
export function isOwnLauncherOwner({ owner, recordedPid, image }) {
	if (!Number.isInteger(owner) || owner <= 0) return false;
	if (!Number.isInteger(recordedPid) || recordedPid <= 0) return false;
	if (owner !== recordedPid) return false;
	if (typeof image !== "string" || image === "") return false;
	return /^node(\.exe)?$/i.test(image);
}

/**
 * 引擎被"非本工具路径"替换后，PID 文件会陈旧。判断能否直接收养端口主人：
 *   - 端口主人存在且不是记录 pid；
 *   - 记录 pid 已死；
 *   - 端口主人映像是 node；
 *   - 命令行确实是 `dsh … web`（且带这个端口）。
 * 四条全过才收养（后续仍会走 stopEngine 的其它校验）。
 */
export function isAdoptableEngineTarget({ owner, recordedPid, recordedPidAlive, image, commandLine, port }) {
	if (!Number.isInteger(owner) || owner <= 0) return false;
	if (!Number.isInteger(recordedPid) || recordedPid <= 0) return false;
	if (owner === recordedPid) return false;
	if (recordedPidAlive !== false) return false;
	if (typeof image !== "string" || !/^node(\.exe)?$/i.test(image)) return false;
	return isDshWebCommandLine(commandLine, port);
}

/**
 * 端口主人的命令行是否确实像 `dsh … web` 且带这个端口（1.3.0 2026-12-24 抽出）。
 *
 * 两条真机实测形状都要认：
 *   - `node …\@deepseek-ai\dsh\lib\bin.js web --port 3080 --no-open`（0.2.x / 0.3.x 直跑）
 *   - `node …\@deepseek-ai\dsh\lib\bin.js web --port 3080`、`dsh web --port 3080`
 * 0.3.0-rc.5 下引擎由 `dsh.cmd` 包装启动（cmd.exe → node），端口主人是 node 子进程，命令行仍是
 * `…\dsh\lib\bin.js web --port 3080 --no-open`；本函数不做「必须已有 PID 文件」的限制，
 * 供 `refreshEnginePid` / `stopEngine` 在 **没有 PID 文件** 时也敢凭「node 映像 + 这条命令行 + 端口」
 * 认领端口主人（0.3 首启时旧握手超时会让 startEngine 删掉 pid 文件，不能因此永远不认）。
 */
export function isDshWebCommandLine(commandLine, port) {
	const line = typeof commandLine === "string" ? commandLine : "";
	if (line === "") return false;
	// `node …\@deepseek-ai\dsh\lib\bin.js web --port 3080` 或 `dsh web --port 3080`
	const runsWeb = /\bdsh(?:[\\/]lib[\\/]bin\.js)?["']?\s+web\b/i.test(line) || /[\\/]bin\.js["']?\s+web\b/i.test(line);
	if (!runsWeb) return false;
	if (!Number.isInteger(port) || port <= 0) return false;
	// 1.3.0 真机（2026-12-24 16:40）：用户手动 `dsh web` 默认端口 3080、**没带 --port**，命令行是
	// `"node" "…\\@deepseek-ai\\dsh\\lib\\bin.js" web`。调用方（refreshEnginePid / stopEngine 收养分支）
	// 已用 portOwnerProbe(port) 证实「这个 pid 就是 port 的监听者」；命令行只要看起来是 dsh web
	// 且没有显式标了**别的**端口，就该认（此前要求命令行必须带 --port，导致 17468 一直认不成、
	// PID 文件停留在旧的 1456，重启被身份校验拒绝）。
	const explicitPort = /--port(?:=|\s+)(\d+)\b/i.exec(line);
	if (explicitPort) return Number(explicitPort[1]) === port;
	return true;
}
