/**
 * dshmarket 公共目录搜索（1.3.1 / 1.3.0 B）—— 纯 ESM、无第三方依赖，便于离线单测。
 *
 * 数据源：https://dshmarket.com/index.json（format 1，约 7.7MB / ~8979 个插件）。
 * 这里只负责「取目录 → 规范化 → 本地搜索 + 分页」；打不开/零命中时由宿主（lib/index.js 的
 * marketSearch）降级回原来的 npm registry 搜索，不在这里发别的网络请求。
 */
import { readFile, writeFile, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { marketSearchText, marketRelevance } from "./market-search.mjs";

export const DSHMARKET_INDEX_URL = "https://dshmarket.com/index.json";
export const DSHMARKET_TTL_MS = 60 * 60 * 1000; // 目录成功结果：进程内缓存 1 小时
export const DSHMARKET_FAILURE_TTL_MS = 30 * 1000; // 失败只记 30 秒，避免每次搜索都再等一轮超时
export const DSHMARKET_TIMEOUT_MS = 8000; // 默认单次抓取超时（实测 7.7MB 约 4.6s）

/**
 * 模块加载时的 globalThis.fetch。
 * 测试（test/test-integration.mjs）在 import 之后把 globalThis.fetch 换成桩；此时如果还去抓
 * dshmarket 就会绕过桩走真网络（挂起/超时）。宿主用 dshmarketFetchWasReplaced() 识别这种
 * 「加载后被替换」的环境并跳过 dshmarket，走原 npm 路径。真实宿主若在加载插件之后包装了
 * fetch，也只会退化成 npm 搜索，不影响可用性。
 */
const FETCH_AT_LOAD = globalThis.fetch;

/** 加载之后 globalThis.fetch 是否被替换过（测试桩化 / 宿主包装）。 */
export function dshmarketFetchWasReplaced() {
	return globalThis.fetch !== FETCH_AT_LOAD;
}

// ---------------------------------------------------------------- 规范化

const textOrNull = (value) => {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return trimmed === "" ? null : trimmed;
};

/** description/title 这类 {en, zh} 多语言字段：先取 lang（默认 zh），再 en，最后任意字符串。 */
function pickLocalized(value, lang) {
	if (typeof value === "string") return textOrNull(value);
	if (value === null || typeof value !== "object") return null;
	const primary = typeof lang === "string" && lang.trim() !== "" ? lang.trim().toLowerCase() : "zh";
	for (const key of [...new Set([primary, "zh", "en"])]) {
		const candidate = textOrNull(value[key]);
		if (candidate !== null) return candidate;
	}
	return null;
}

/** versions[].publishTimestamp（秒）→ UTC 'YYYY-MM-DD'。 */
function dateFromSeconds(seconds) {
	if (!Number.isFinite(seconds)) return null;
	const date = new Date(seconds * 1000);
	if (Number.isNaN(date.getTime())) return null;
	return date.toISOString().slice(0, 10);
}

/** 最新版本：publishTimestamp 最大的那条；都没有时间戳时退回数组最后一条（目录惯例是升序）。 */
function latestVersion(versions) {
	const list = Array.isArray(versions) ? versions.filter((v) => v !== null && typeof v === "object") : [];
	let latest = list.length > 0 ? list[list.length - 1] : null;
	let bestTimestamp = -Infinity;
	for (const version of list) {
		const timestamp = version.publishTimestamp;
		if (Number.isFinite(timestamp) && timestamp > bestTimestamp) {
			bestTimestamp = timestamp;
			latest = version;
		}
	}
	return { version: textOrNull(latest?.version), updatedAt: dateFromSeconds(bestTimestamp) };
}

/** publisher：title 的 owner 前缀（"owner/name"）；title 无斜杠时退回 name 的 npm scope（@scope）或 null。 */
function publisherOf(name, title) {
	const repo = textOrNull(title);
	if (repo !== null) {
		const slash = repo.indexOf("/");
		if (slash > 0) {
			const owner = repo.slice(0, slash).trim();
			if (owner !== "") return owner;
		}
	}
	if (name.startsWith("@")) {
		const slash = name.indexOf("/");
		if (slash > 1) return name.slice(0, slash);
	}
	return null;
}

/**
 * 解析 dshmarket index（JSON 文本或已解析对象）→ { items, meta }。
 * items 条目与 npm/GitHub 搜索条目同形（客户端只认这一种形状）：
 * { name, version, description, updatedAt, publisher, npm, repository, homepage, keywords, stars, title }。
 *  - description 一定是字符串（按 lang 取 zh/en），不是 {zh,en} 对象；
 *  - title 是搜索用的附加字段（GitHub owner/repo，可能是与 npm 名不同的别名），客户端可忽略；
 *  - 无法解析/format 不为 1/没有 plugins 数组 → 抛 Error（由 fetchDshmarketCatalog 转成 ok:false）。
 */
export function parseDshmarketIndex(textOrObject, options = {}) {
	const lang = typeof options?.lang === "string" && options.lang.trim() !== "" ? options.lang.trim().toLowerCase() : "zh";
	let doc = textOrObject;
	if (typeof textOrObject === "string") {
		try {
			doc = JSON.parse(textOrObject);
		} catch (error) {
			throw new Error(`dshmarket index 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
		}
	}
	if (doc === null || typeof doc !== "object" || Array.isArray(doc)) throw new Error("dshmarket index 不是对象");
	if (doc.format !== 1) throw new Error(`dshmarket index 格式不受支持（format=${String(doc.format)}，只支持 1）`);
	if (!Array.isArray(doc.plugins)) throw new Error("dshmarket index 缺少 plugins 数组");

	const items = [];
	const seen = new Set();
	for (const plugin of doc.plugins) {
		if (plugin === null || typeof plugin !== "object") continue;
		const name = textOrNull(plugin.name);
		if (name === null || seen.has(name)) continue;
		seen.add(name);
		const title = textOrNull(plugin.title);
		const { version, updatedAt } = latestVersion(plugin.versions);
		const metadata = plugin.metadata !== null && typeof plugin.metadata === "object" ? plugin.metadata : {};
		const rawStars = metadata.sortKeys?.github_stars;
		const rawRepository = typeof plugin.repository === "string" ? plugin.repository : plugin.repository?.url;
		items.push({
			name,
			version,
			description: pickLocalized(plugin.description, lang),
			updatedAt,
			publisher: publisherOf(name, title),
			npm: name,
			repository: textOrNull(rawRepository),
			homepage: textOrNull(plugin.homepage),
			keywords: Array.isArray(metadata.keywords) ? metadata.keywords.filter((k) => typeof k === "string" && k.trim() !== "") : [],
			stars: typeof rawStars === "number" && Number.isFinite(rawStars) ? rawStars : null,
			title
		});
	}
	return {
		items,
		meta: {
			format: 1,
			total: items.length,
			lang,
			title: pickLocalized(doc.title, lang),
			description: pickLocalized(doc.description, lang)
		}
	};
}

// ---------------------------------------------------------------- 本地搜索

/**
 * 在规范化条目里搜索（大小写不敏感；NFKC/中英边界归一见 lib/market-search.mjs）。
 * 首层按 name / title / publisher / description / keywords 做「多 token AND 子串」过滤，
 * 再叠 marketRelevance 的同义词召回（如「壁纸」↔ wallpaper）；相关度降序，同分保留目录原顺序。
 *
 * @returns {{items: object[], hasMore: boolean, total: number}}
 *   total 是全部匹配数（不是本页数）：调用方用它判断「目录零命中 → 降级 npm」还是「翻页翻到头」。
 */
export function searchDshmarket(items, query, options = {}) {
	const q = typeof query === "string" ? query.trim() : "";
	const list = Array.isArray(items) ? items : [];
	const size = Math.min(Math.max(Math.floor(Number(options?.size) || 20), 1), 100);
	const from = Math.max(Math.floor(Number(options?.from) || 0), 0);
	const normalized = marketSearchText(q);
	const tokens = normalized.split(" ").filter(Boolean);
	if (tokens.length === 0) return { items: [], hasMore: false, total: 0 };

	const rows = [];
	for (let index = 0; index < list.length; index += 1) {
		const item = list[index];
		if (item === null || typeof item !== "object") continue;
		const haystack = marketSearchText([
			item.name ?? "",
			item.title ?? "",
			item.publisher ?? "",
			item.description ?? "",
			(item.keywords ?? []).join(" ")
		].join(" "));
		const literal = tokens.every((token) => haystack.includes(token));
		// title 不是 marketRelevance 的既有字段：把她并进 owner 槽（权重 400）参与打分。
		const view = item.title ? { ...item, publisher: `${item.publisher ?? ""} ${item.title}`.trim() } : item;
		const score = marketRelevance(view, q);
		if (!literal && score === 0) continue;
		rows.push({ item, index, score });
	}
	rows.sort((a, b) => (b.score - a.score) || (a.index - b.index));
	const page = rows.slice(from, from + size).map((row) => row.item);
	return { items: page, hasMore: from + page.length < rows.length, total: rows.length };
}

/**
 * 把 npm 精确直查（marketExactHit）合并进 dshmarket 的结果（仅首页调用）：
 *  - 已有同名条目：保留 dshmarket 的星级/中文描述，只把 version（和 updatedAt）对齐 npm 最新版本
 *    （目录快照可能滞后；客户端可能拿展示的 version 做判断）；
 *  - 没有同名条目：把 npm 直查条目放首位并截到 size（保证「搜完整包名必中」）。
 * @returns {{items: object[], added: boolean}} added=是否新增了一条（调用方据此修正 hasMore）。
 */
export function mergeDshmarketExactHit(items, exact, size = 20) {
	if (exact === null || typeof exact !== "object" || typeof exact.name !== "string") return { items, added: false };
	const limit = Math.min(Math.max(Math.floor(Number(size) || 20), 1), 100);
	const index = items.findIndex((item) => item?.name === exact.name);
	if (index >= 0) {
		const current = items[index];
		if (typeof exact.version === "string" && exact.version !== "" && exact.version !== current.version) {
			const next = items.slice();
			next[index] = { ...current, version: exact.version, updatedAt: exact.updatedAt ?? current.updatedAt };
			return { items: next, added: false };
		}
		return { items, added: false };
	}
	return { items: [exact, ...items].slice(0, limit), added: true };
}

// ---------------------------------------------------------------- 拉取 + 缓存

const memoryCache = new Map(); // key -> { items, meta, fetchedAt }
const failureCache = new Map(); // key -> { at, error }
const inflight = new Map(); // key -> Promise<result>

/** 测试用：清空进程内目录缓存/失败缓存/inflight（磁盘缓存由 cachePath 决定，不在清理范围）。 */
export function resetDshmarketCache() {
	memoryCache.clear();
	failureCache.clear();
	inflight.clear();
}

function defaultCachePath() {
	return join(tmpdir(), "dsh-drydock-dshmarket-cache.json");
}

/** 磁盘缓存：{ v:1, lang, fetchedAt, text }（存原始文本，读出时按 lang 重新 parse）。坏文件/过期一律视为没有。 */
async function readDiskCache(cachePath, lang, ttlMs) {
	try {
		const data = JSON.parse(await readFile(cachePath, "utf8"));
		if (data?.v !== 1 || data.lang !== lang || typeof data.text !== "string") return null;
		if (!Number.isFinite(data.fetchedAt) || Date.now() - data.fetchedAt >= ttlMs) return null;
		const parsed = parseDshmarketIndex(data.text, { lang });
		return { items: parsed.items, meta: parsed.meta, fetchedAt: data.fetchedAt };
	} catch {
		return null;
	}
}

async function writeDiskCache(cachePath, payload) {
	try {
		const tempPath = `${cachePath}.${process.pid}.${randomUUID()}.tmp`;
		await writeFile(tempPath, JSON.stringify(payload), "utf8");
		await rename(tempPath, cachePath);
	} catch {
		/* tmp 缓存写不进去也不影响本次内存结果，忽略。 */
	}
}

function fail(key, error) {
	failureCache.set(key, { at: Date.now(), error });
	return { ok: false, error };
}

async function loadCatalog(context) {
	const { key, fetchImpl, timeoutMs, diskPath, lang, url, ttlMs } = context;
	// ① 磁盘缓存（仅进程内无内存缓存时才会走到这里）
	if (typeof diskPath === "string" && diskPath !== "") {
		const disk = await readDiskCache(diskPath, lang, ttlMs);
		if (disk !== null) {
			memoryCache.set(key, disk);
			return { ok: true, items: disk.items, meta: disk.meta, fetchedAt: disk.fetchedAt, fromCache: "disk" };
		}
	}
	// ② 网络：超时/HTTP 错误/坏 JSON/格式不对，一律 ok:false 不抛
	const doFetch = typeof fetchImpl === "function" ? fetchImpl : globalThis.fetch;
	if (typeof doFetch !== "function") return fail(key, "当前环境没有可用的 fetch");
	let response;
	try {
		response = await doFetch(url, {
			signal: AbortSignal.timeout(timeoutMs),
			headers: { accept: "application/json", "user-agent": "dsh-drydock" }
		});
	} catch (error) {
		if (error?.name === "TimeoutError" || error?.name === "AbortError") return fail(key, `dshmarket 目录请求超时（${timeoutMs}ms）`);
		return fail(key, `dshmarket 目录请求失败：${error instanceof Error ? error.message : String(error)}`);
	}
	if (response === null || typeof response !== "object" || response.ok !== true) {
		return fail(key, `dshmarket 目录返回 HTTP ${response?.status ?? "无响应"}`);
	}
	let text;
	try {
		text = await response.text();
	} catch (error) {
		if (error?.name === "TimeoutError" || error?.name === "AbortError") return fail(key, `dshmarket 目录请求超时（${timeoutMs}ms）`);
		return fail(key, `dshmarket 目录读取响应失败：${error instanceof Error ? error.message : String(error)}`);
	}
	let parsed;
	try {
		parsed = parseDshmarketIndex(text, { lang });
	} catch (error) {
		return fail(key, `dshmarket 目录解析失败：${error instanceof Error ? error.message : String(error)}`);
	}
	const fetchedAt = Date.now();
	const entry = { items: parsed.items, meta: parsed.meta, fetchedAt };
	memoryCache.set(key, entry);
	failureCache.delete(key);
	if (typeof diskPath === "string" && diskPath !== "") {
		await writeDiskCache(diskPath, { v: 1, lang, fetchedAt, text });
	}
	return { ok: true, items: entry.items, meta: entry.meta, fetchedAt, fromCache: false };
}

/**
 * 拉取 dshmarket 目录（成功 = { ok:true, items, meta, fetchedAt, fromCache }；失败 = { ok:false, error }，永不抛）。
 *  - 进程内内存缓存 TTL 1h；同 key 并发请求共享同一个 inflight promise（只打一次网络）；
 *  - 失败只缓存 30s（之后重新尝试；或 resetDshmarketCache() 立刻清掉）；
 *  - cachePath 缺省 = os.tmpdir()/dsh-drydock-dshmarket-cache.json；传 null/"" 可关闭磁盘缓存（测试注入自己的路径）；
 *  - fetchImpl 可注入（离线测试）；未传时用当前 globalThis.fetch（不缓存原生引用，桩化环境由宿主决定是否跳过）。
 */
export async function fetchDshmarketCatalog(options = {}) {
	const opts = options !== null && typeof options === "object" ? options : {};
	const url = typeof opts.url === "string" && opts.url !== "" ? opts.url : DSHMARKET_INDEX_URL;
	const lang = typeof opts.lang === "string" && opts.lang.trim() !== "" ? opts.lang.trim().toLowerCase() : "zh";
	const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : DSHMARKET_TIMEOUT_MS;
	const ttlMs = Number.isFinite(opts.ttlMs) && opts.ttlMs > 0 ? opts.ttlMs : DSHMARKET_TTL_MS;
	const failureTtlMs = Number.isFinite(opts.failureTtlMs) && opts.failureTtlMs >= 0 ? opts.failureTtlMs : DSHMARKET_FAILURE_TTL_MS;
	const diskPath = opts.cachePath === undefined ? defaultCachePath() : opts.cachePath;
	const key = `${url}|${lang}|${diskPath === null || diskPath === "" ? "-" : diskPath}`;
	const now = Date.now();

	const cached = memoryCache.get(key);
	if (cached !== undefined && now - cached.fetchedAt < ttlMs) {
		return { ok: true, items: cached.items, meta: cached.meta, fetchedAt: cached.fetchedAt, fromCache: "memory" };
	}
	const failed = failureCache.get(key);
	if (failed !== undefined && now - failed.at < failureTtlMs) return { ok: false, error: failed.error };
	if (inflight.has(key)) return inflight.get(key);

	const task = loadCatalog({ key, fetchImpl: opts.fetchImpl, timeoutMs, diskPath, lang, url, ttlMs }).finally(() => {
		inflight.delete(key);
	});
	inflight.set(key, task);
	return task;
}
