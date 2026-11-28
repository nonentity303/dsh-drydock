/**
 * lib/sources.mjs — 更新源的纯函数工具（无 fs、无网络、可单测）。
 *
 * 1.1.0 收口 1.0.2 审查的两条性能/安全建议：
 *   ① **源级 semaphore**：`refresh()` 的 8 并发是"包级"，每个包还会并行打所有源；
 *      未认证 GitHub API 只有 60 次/小时，165 包两轮就打爆 → 403 + 10 分钟冷却。
 *      这里给每个源（按 type+url）一个并发上限（GitHub 2、其它 8）。
 *   ② **codeload 固定 commit SHA**：源码归档兜底原来用可移动的 `refs/tags/v<version>`；
 *      先经 GitHub API 把 tag 解析成 commit SHA，再取 `codeload.../tar.gz/<sha>`。
 *      本模块只负责"URL 怎么拼"与"API 响应怎么读"，解析失败由调用方决定 fail-closed/降级文案。
 *
 * 另含批量更新用的 `groupRegistryInstalls()`：把"同一 registry 源的多包更新"合并成一次
 * `pnpm add a@v1 b@v2 ...`（失败由调用方按包拆分重试）。
 */

/** 源级并发上限（按 source.type）。registry 源多为 CDN，8 并发足够；GitHub 严格限流。 */
export const SOURCE_LIMITS = Object.freeze({ github: 2, registry: 8 });

const SLOTS = new Map();

/** 测试用：清空所有源槽位。 */
export function resetSourceSlots() {
	SLOTS.clear();
}

/** 诊断用：当前各源槽位占用。 */
export function sourceSlotStats() {
	const out = [];
	for (const [key, slot] of SLOTS) out.push({ key, active: slot.active, queued: slot.queue.length });
	return out;
}

/** 槽位键：同 type 同 url 共用一个上限（大小写/尾斜杠归一）。 */
export function sourceSlotKey(source) {
	const type = source?.type === "github" ? "github" : "registry";
	const url = String(source?.url ?? "").trim().replace(/\/+$/g, "").toLowerCase();
	return `${type}\0${url}`;
}

function limitOf(source) {
	return source?.type === "github" ? SOURCE_LIMITS.github : SOURCE_LIMITS.registry;
}

function acquire(slot, limit) {
	if (slot.active < limit) {
		slot.active += 1;
		return Promise.resolve();
	}
	return new Promise((resolveSlot) => slot.queue.push(resolveSlot));
}

function release(slot, limit) {
	slot.active = Math.max(0, slot.active - 1);
	while (slot.active < limit && slot.queue.length > 0) {
		const next = slot.queue.shift();
		slot.active += 1;
		next();
	}
}

/**
 * 在"源槽位"里执行一次网络任务：超出上限排队，任务结束（成功/失败）都释放。
 * @template T
 * @param {{type?: string, url?: string}} source
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
export async function withSourceSlot(source, task) {
	const limit = limitOf(source);
	const key = sourceSlotKey(source);
	let slot = SLOTS.get(key);
	if (slot === undefined) {
		slot = { active: 0, queue: [] };
		SLOTS.set(key, slot);
	}
	await acquire(slot, limit);
	try {
		return await task();
	} finally {
		release(slot, limit);
	}
}

/**
 * 非内置源被升为「权威」时的高影响动作判定（1.0.2 审查 S3）。
 * 权威源会决定版本裁决与 `pnpm add --registry` 的安装来源，因此保存前必须由人二次确认。
 * @param {Array<{url?:string, authoritative?:boolean, allowInsecure?:boolean, name?:string}>} sources
 * @param {(url:string)=>boolean} isBuiltin 内置权威源判定（由 host 传入，保持本模块无业务常量）
 * @returns {Array<object>} 需要确认的源（空数组 = 无需确认）
 */
export function sourcesNeedingConfirm(sources, isBuiltin) {
	if (!Array.isArray(sources) || typeof isBuiltin !== "function") return [];
	return sources.filter((source) => source !== null && typeof source === "object"
		&& source.authoritative === true
		&& !isBuiltin(String(source.url ?? "")));
}

/** 需确认源的稳定摘要（写进错误信息与操作历史，便于对账）。 */
export function sourcesConfirmDigest(sources) {
	return (Array.isArray(sources) ? sources : [])
		.map((source) => `${source.url}|authoritative|${source.allowInsecure === true}`)
		.sort()
		.join("\n");
}

/**
 * 把待更新的 registry 包按"同一个 registry 源"分组（每组 ≥ minSize 才值得合并）。
 * @param {Array<{name:string, version:string, registry:string, index?:number}>} items
 * @param {{minSize?: number}} [options]
 * @returns {Array<{registry: string, items: Array<{name:string, version:string, registry:string, index:number}>}>}
 */
export function groupRegistryInstalls(items, { minSize = 2 } = {}) {
	const groups = new Map();
	for (const raw of Array.isArray(items) ? items : []) {
		if (raw === null || typeof raw !== "object") continue;
		const name = typeof raw.name === "string" ? raw.name.trim() : "";
		const version = typeof raw.version === "string" ? raw.version.trim() : "";
		const registry = typeof raw.registry === "string" ? raw.registry.trim() : "";
		if (name === "" || version === "" || registry === "") continue;
		const key = registry.replace(/\/+$/g, "").toLowerCase();
		let group = groups.get(key);
		if (group === undefined) {
			group = { registry, items: [] };
			groups.set(key, group);
		}
		group.items.push({ name, version, registry, index: Number.isInteger(raw.index) ? raw.index : -1 });
	}
	const out = [];
	for (const group of groups.values()) {
		if (group.items.length >= Math.max(2, minSize)) out.push(group);
	}
	return out;
}

const SHA_RE = /^[0-9a-f]{40}$/i;

/** 是否是 40 位 commit SHA（codeload 只认这个才叫"不可移动引用"）。 */
export function isImmutableRef(ref) {
	return typeof ref === "string" && SHA_RE.test(ref);
}

/**
 * 拼 codeload 源码归档 URL：
 *   - 有合法 commit SHA → `/tar.gz/<sha>`（不可移动）；
 *   - 没有 → 退回 `refs/tags/v<version>`（可移动，调用方必须在 note 里说清）。
 * @returns {string|null}
 */
export function codeloadArchiveUrl(owner, repo, { sha = null, version = null } = {}) {
	const o = String(owner ?? "").trim();
	const r = String(repo ?? "").trim();
	if (o === "" || r === "") return null;
	if (isImmutableRef(sha)) return `https://codeload.github.com/${o}/${r}/tar.gz/${sha.toLowerCase()}`;
	if (typeof version === "string" && version.trim() !== "") {
		return `https://codeload.github.com/${o}/${r}/tar.gz/refs/tags/v${encodeURIComponent(version.trim())}`;
	}
	return null;
}

/**
 * 读 GitHub `git/ref/*` 响应里的对象：
 *   `{ object: { sha, type } }`；type=tag 表示 annotated tag，还需要再查一次 `git/tags/<sha>`。
 * @returns {{sha: string, annotated: boolean}|null}
 */
export function readGitRefObject(json) {
	const object = json?.object;
	if (object === null || typeof object !== "object") return null;
	const sha = typeof object.sha === "string" ? object.sha.toLowerCase() : "";
	if (!isImmutableRef(sha)) return null;
	return { sha, annotated: object.type === "tag" };
}

/** 读 `git/tags/<sha>` 响应里被指向的 commit SHA（annotated tag 解引用）。 */
export function readAnnotatedTagTarget(json) {
	const object = json?.object;
	if (object === null || typeof object !== "object") return null;
	const sha = typeof object.sha === "string" ? object.sha.toLowerCase() : "";
	if (!isImmutableRef(sha)) return null;
	return { sha, type: typeof object.type === "string" ? object.type : null };
}
