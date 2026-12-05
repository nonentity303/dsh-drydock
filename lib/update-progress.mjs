#!/usr/bin/env node
/**
 * update-progress.mjs — 更新进度状态机（纯内存、纯状态、无 IO、**不抛异常**）。
 *
 * 背景（1.1.6「更新进度」）：`lib/index.js` 的 update()/updateOne() 一次可能更新多个包、
 * 耗时数分钟，客户端目前只有一个 30 秒超时的一次性 RPC，中途完全没有进度感。
 * 主线会加一个 `updateProgress` RPC 让客户端 1.5 秒轮询；本模块把进度状态做成
 * **纯状态机**，主线随后接入 —— 主线只做三件事：
 *
 *   · update 开始时        → `begin(total, names)`（total = 本轮要更新的包数）
 *   · 每个包出结果时        → `advance(packageName, { status, message })`
 *   · 整轮结束时           → 成功 `finish(summary)` / 失败 `fail(reason)`
 *
 * 状态机（单线一轮）：
 *
 *   idle ──begin──▶ running ──finish──▶ done
 *                     │  ▲
 *                     └──┴── advance×n（每个包一条最新记录）
 *                     │
 *                     └──fail──▶ failed
 *
 *   · `begin` 可在**任何**状态下调用：语义是「重开一轮」，清空上一轮全部痕迹
 *     （items/summary/reason/finishedAt），重新记 startedAt。
 *   · `advance` 只在 running 状态有效，其它状态一律返回 false（**不抛异常**），
 *     同一个包重复 advance 只保留最新一条记录（Map 按首次出现顺序）。
 *   · `finish` / `fail` 只在 running 状态有效，其它状态一律返回 false、不改状态。
 *   · `reset` 任何状态都可调：回到 idle 并清空一切。
 *   · `current` = 最近一次 advance 的包名；进入 done/failed 后置 null（轮询方用它区分
 *     「正在处理哪个包」和「已经收尾」）。
 *
 * snapshot 契约（字段与类型钉死，供 remote.js 的 zod 校验与客户端消费）：
 *
 *   {
 *     state:      "idle" | "running" | "done" | "failed",
 *     total:      number,            // 本轮包数
 *     done:       number,            // items 里已有结果的包数（去重后）
 *     current:    string | null,     // 最近一次 advance 的包名
 *     items:      [{ packageName: string, status: string|null, message: string|null }],
 *     summary:    string | null,     // finish() 时传入的摘要
 *     reason:     string | null,     // fail() 时传入的原因
 *     startedAt:  string | null,     // ISO 字符串（来自注入的 now）
 *     finishedAt: string | null      // ISO 字符串（来自注入的 now）
 *   }
 *
 * status 的取值（"updated" | "failed" | "up-to-date" | "need-download" |
 * "network-error" | …）由调用方原样传入，本模块**只记录不翻译**，非字符串会被
 * 归一化为 string|null 以保证 snapshot 类型稳定。
 *
 * 可注入依赖（便于单测，全部可选）：
 *   options.now   时间源（默认 () => new Date()）；返回 Date 或可被 Date() 解析的值，
 *                 时间戳一律转成 ISO 字符串放进 snapshot。
 *
 * snapshot() 返回**防御性拷贝**：改返回值（数组、元素字段）不影响内部状态。
 */

/**
 * 把时间源的返回值归一化为 ISO 字符串；拿不到合法时间时返回 null（不抛异常）。
 * @param {unknown} value Date / 数字时间戳 / 其它
 * @returns {string|null}
 */
function isoOf(value) {
	try {
		const date = value instanceof Date ? value : new Date(value);
		const time = date.getTime();
		return Number.isFinite(time) ? date.toISOString() : null;
	} catch {
		return null;
	}
}

/**
 * 创建一个更新进度状态机实例。
 * @param {object} [options] { now?: () => Date|number }
 * @returns {object} 带 begin/advance/finish/fail/reset/snapshot 方法的状态机
 */
export function createUpdateProgress(options = {}) {
	const source = options && typeof options === "object" ? options : {};
	const now = typeof source.now === "function" ? source.now : (() => new Date());

	// 内部状态（唯一真源；snapshot 是它的防御性拷贝）
	let state = "idle"; // "idle" | "running" | "done" | "failed"
	let total = 0;
	let current = null;
	let summary = null;
	let reason = null;
	let startedAt = null;
	let finishedAt = null;
	// 包名 → 最新结果；用 Map 保持「首次出现的顺序」，重复 advance 只覆盖值
	const items = new Map();

	/**
	 * 开始（或重开）一轮更新：任何状态下都可调用，清空上一轮并记 startedAt。
	 * @param {number} total 本轮包数（非法时退回 names.length，再退 0）
	 * @param {string[]} [names] 本轮包名数组（可为空；仅用于 total 兜底，snapshot 不回传）
	 * @returns {boolean} 恒为 true（begin 不会失败；返回值只为调用方书写方便）
	 */
	const begin = (total_, names) => {
		const count = Number(total_);
		const fallback = Array.isArray(names) ? names.length : 0;
		total = Number.isInteger(count) && count >= 0 ? count : fallback;
		state = "running";
		current = null;
		summary = null;
		reason = null;
		finishedAt = null;
		startedAt = isoOf(now());
		items.clear();
		return true;
	};

	/**
	 * 记录一个包的最新结果（只在 running 状态有效）。
	 * @param {string} packageName 包名
	 * @param {{status?: string, message?: string}} result 结果对象，原样归一化记录
	 * @returns {boolean} running 下 true；其它状态 false 且不改任何状态
	 */
	const advance = (packageName, result) => {
		if (state !== "running") return false;
		const name = String(packageName ?? "");
		const raw = result && typeof result === "object" ? result : {};
		const status = raw.status == null ? null : String(raw.status);
		const message = raw.message == null ? null : String(raw.message);
		items.set(name, { packageName: name, status, message });
		current = name;
		return true;
	};

	/**
	 * 整轮成功收尾：running → done，记 finishedAt 与可选 summary，current 置 null。
	 * @param {string} [summary] 摘要文案（可选）
	 * @returns {boolean} running 下 true；其它状态 false 且不改状态
	 */
	const finish = (text) => {
		if (state !== "running") return false;
		summary = text == null ? null : String(text);
		state = "done";
		current = null;
		finishedAt = isoOf(now());
		return true;
	};

	/**
	 * 整轮失败收尾：running → failed，记 finishedAt 与 reason，current 置 null。
	 * @param {string} [reason] 失败原因（可选）
	 * @returns {boolean} running 下 true；其它状态 false 且不改状态
	 */
	const fail = (text) => {
		if (state !== "running") return false;
		reason = text == null ? null : String(text);
		state = "failed";
		current = null;
		finishedAt = isoOf(now());
		return true;
	};

	/**
	 * 任何状态 → idle，清空一切（items/summary/reason/时间戳/total）。
	 * @returns {boolean} 恒为 true
	 */
	const reset = () => {
		state = "idle";
		total = 0;
		current = null;
		summary = null;
		reason = null;
		startedAt = null;
		finishedAt = null;
		items.clear();
		return true;
	};

	/**
	 * 当前状态的防御性拷贝（字段与类型见文件头契约）。
	 * 改返回值（push items、改元素字段、改顶层字段）不影响内部状态。
	 * @returns {object}
	 */
	const snapshot = () => ({
		state,
		total,
		done: items.size,
		current,
		items: [...items.values()].map((item) => ({ ...item })),
		summary,
		reason,
		startedAt,
		finishedAt
	});

	return { begin, advance, finish, fail, reset, snapshot };
}
