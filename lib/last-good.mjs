/**
 * lib/last-good.mjs — **last-good 判据与回滚点**（1.2.0 A1）。
 *
 * 要回答两个问题，且答案有证据：
 *   ① 「上一次真正跑通的配置是哪一份」——只看**启动是否真的成功 + 是否稳定 + 是否命中崩溃签名**，
 *      不看「进程还活着」（进程活着但界面起不来是 3080 最常见的故障形态）；
 *   ② 「现在回滚到它会发生什么」——文件级 added / removed / changed + cordis.patch.yml 行级差异。
 *
 * 数据结构（快照槽，全部落在 `<DSH_HOME>/.drydock/last-good/<profileKey>/`，绝不进 profile）：
 *   state.json                          # { schema, phase, currentId, snapshots:[...], candidate, lastGoodSkip }
 *   snapshots/
 *     <seq>-<ISO 时间>/                  # 认证快照（保留最近 5 份）
 *       manifest.json                   # 见 buildManifest（方案 §3.1.4 的 JSON 形状）
 *       files/                          # **只**白名单文件的字节副本，相对路径保持 <profile>/ 结构
 *     pre-rollback-<ts>/                 # 回滚前的现场快照（保留最近 10 份）
 *
 * 白名单（只允许这些；**绝不含** `node_modules/`、`.env`、`.credentials.yaml`、`sessions/`）：
 *   package.json / cordis.patch.yml / cordis.yml / pnpm-lock.yaml / pnpm-workspace.yaml /
 *   plugin-manager.json（sidecar）/ .plugin-manager/boot-snapshot.json
 *
 * 判定规则（四条全过才认证；任一不过都**不刷新**，只记 `lastGoodSkip`）：
 *   R1 健康      engineHealth(port) HTTP 握手成功且身份指纹为 dsh（复用 lib/enginectl.mjs 的口径）
 *   R2 稳定      通过 R1 后稳定窗口（默认 20s）内没有重启、没有新增失败记录
 *   R3 无崩溃签名  本次启动的 stdout/stderr 不命中 A3 的签名表（`signatures` 参数注入）
 *   R4 快照可写   白名单文件 ≥ 4 个、每个可读可哈希、快照目录可写
 *
 * 三条「不认账」规则（对齐同行 dsh-guard-boot，本地化）：
 *   1. 引擎进程数为 0 → 不刷新（坏配置不能被认证成好配置）；
 *   2. 进程活着但 120s 内没通过 R1 → 不刷新（卡死的配置不算跑通）；
 *   3. 快照得到 0 个文件 → fail-open，只记一行日志退出，不碰用户任何文件。
 *
 * 状态机：
 *   none ─启动成功→ candidate ─稳定窗口通过→ certified（写新快照，保留最近 5 份）
 *                      └失败/签名命中→ none（保留证据行）
 *   certified ─人确认回滚→ rollback-pending ─写盘+健康检查通过→ rollback-applied
 *                                          └写盘失败/健康失败→ rollback-failed（保留 pre-rollback 快照与路径）
 *
 * 硬约束（沿用本包一贯原则）：
 *   - **快照/回滚动作永不拦启动**：写不进只记日志（fail-open），绝不因为快照失败让引擎起不来；
 *   - 回滚**必须先停引擎**（否则 exit 2 且不动任何文件）、必须两步确认（--yes）、回滚前自动 pre-rollback；
 *   - 全部 IO 可注入（`fsx` / `now` / `health` / `pidAlive` / `signatures` / `startEngine` / `waitForEngine`），
 *     因此离线可测（`test/test-last-good.mjs` 零网络、零真实引擎、零真实 ~/.dsh）；
 *   - 零新依赖、纯文件 sidecar、原子写（tmp + rename）。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { engineHealth, isAlive, readPidInfo, startEngine, waitForEngine } from "./enginectl.mjs";
import { enginePortFromEnv } from "./ports.mjs";

// ---------------------------------------------------------------- 常量

/** 快照/状态的 schema 标识（manifest 与 state.json 共用）。 */
export const LAST_GOOD_SCHEMA = "drydock-last-good/1";
/** 快照槽相对 DSH_HOME 的路径（`.drydock/last-good`）。 */
export const LAST_GOOD_DIR = ".drydock/last-good";
/**
 * 白名单（唯一允许进快照的 profile 文件；相对 profile 根，`/` 分隔）。
 * **不要往里加**任何凭据/会话/依赖目录：`node_modules/`、`.env`、`.credentials.yaml`、`sessions/` 永远不在表里。
 */
export const WHITELIST_RELS = Object.freeze([
	"package.json",
	"cordis.patch.yml",
	"cordis.yml",
	"pnpm-lock.yaml",
	"pnpm-workspace.yaml",
	"plugin-manager.json",
	".plugin-manager/boot-snapshot.json"
]);
/** R4 的下限：白名单文件少于这个数就 fail-open（方案 §3.1.4：白名单文件 ≥ 4 个）。 */
export const MIN_WHITELIST_FILES = 4;
/** 认证快照保留份数。 */
export const KEEP_SNAPSHOTS = 5;
/** pre-rollback 现场快照保留份数。 */
export const KEEP_PRE_ROLLBACK = 10;
/** R2 默认稳定窗口（毫秒）。 */
export const DEFAULT_STABLE_MS = 20_000;
/** 「进程活着但一直没通过 R1」的判定上限（毫秒，方案 §3.1.4 不认账规则 2）。 */
export const HEALTH_TIMEOUT_MS = 120_000;
/** 回滚后等引擎起来的默认超时（毫秒）。 */
export const ROLLBACK_WAIT_MS = 45_000;
/** 状态机阶段（enum；`rollback-pending` 是不可中断的中间态）。 */
export const PHASES = Object.freeze(["none", "candidate", "certified", "rollback-pending", "rollback-applied", "rollback-failed"]);
/** A3 的崩溃签名模块未接线时的标记（写进 manifest 的 `signatures` 字段，便于事后核对）。 */
export const SIGNATURES_NOT_WIRED = "not-wired";
/** pre-rollback 快照的 kind 标记。 */
export const KIND_PRE_ROLLBACK = "pre-rollback";
/** 认证快照的 kind 标记。 */
export const KIND_CERTIFIED = "certified";

/**
 * C-06（路径越槽防护）：
 * 快照相对目录只允许 `snapshots/<name>`，name 字符集 `[A-Za-z0-9._-]` 且不得是 `.`/`..`；
 * 绝不允许 `..`、路径分隔符、盘符或绝对路径（state.json 与 manifest 都可被本机进程改写，必须防御）。
 */
const SNAPSHOT_DIR_RE = /^snapshots\/(?!\.{1,2}$)[\w.-]+$/;
/** C-06：快照 ID 字符集（state 条目 id、`--to` 参数）。 */
const SNAPSHOT_ID_RE = /^(?!\.{1,2}$)[\w.-]+$/;

/** C-06：规整/校验快照相对目录（`snapshots/<name>`）；不合法返回 null。 */
export function safeSnapshotDir(dir) {
	if (typeof dir !== "string") return null;
	return SNAPSHOT_DIR_RE.test(dir) ? dir : null;
}

/** C-06：规整/校验快照 ID；不合法返回 null。 */
export function safeSnapshotId(id) {
	if (typeof id !== "string") return null;
	return SNAPSHOT_ID_RE.test(id) ? id : null;
}

/**
 * C-06：把快照相对目录解析进槽位。形态不合法、或 resolve 后不在 `slotDir` 内 → 返回 null；
 * 调用方拿到 null 必须丢弃/拒绝，绝不能拿它做 rmSync / readFileSync。
 */
export function safeSnapshotAbsDir(slotDir, dir) {
	const normalized = safeSnapshotDir(dir);
	if (normalized === null || typeof slotDir !== "string" || slotDir === "") return null;
	const base = resolve(slotDir);
	const abs = resolve(base, ...normalized.split("/"));
	if (abs === base || !abs.startsWith(base + sep)) return null;
	return abs;
}

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const errorText = (error) => (error instanceof Error ? error.message : String(error));
const toBuffer = (data) => (Buffer.isBuffer(data) ? data : data instanceof Uint8Array ? Buffer.from(data) : Buffer.from(String(data ?? ""), "utf8"));
const sha256Hex = (data) => createHash("sha256").update(toBuffer(data)).digest("hex");
const nowIso = (now) => new Date(nowMsOf(now)).toISOString();

/** 现在（毫秒）：支持 `now()` / `now` 为数字 / Date；任何异常都回落系统时钟（旁路记录不炸主流程）。 */
function nowMsOf(now) {
	try {
		const value = typeof now === "function" ? now() : now;
		if (value instanceof Date) return value.getTime();
		if (value === null || value === undefined) return Date.now();
		const n = Number(value);
		return Number.isFinite(n) ? n : Date.now();
	} catch {
		return Date.now();
	}
}

/** ISO 时间 → 快照目录名用的时间戳（`2026-12-05T10:22:31Z` → `2026-12-05T10-22-31Z`）。 */
export function stampOf(iso) {
	return String(iso).replace(/\.\d+Z$/, "Z").replace(/:/g, "-");
}

/** 数字或 null（排除 NaN / Infinity / 负数之外的脏值）。 */
function numberOrNull(value) {
	if (value === null || value === undefined || value === "") return null;
	const n = Number(value);
	return Number.isFinite(n) ? n : null;
}

// ---------------------------------------------------------------- 注入式 IO

/**
 * 统一 fs 适配层：只取本模块用到的方法；注入对象缺哪个就用真实实现兜底。
 * 测试可以只覆盖 `writeFileSync` 来模拟「目录不可写」而其余路径仍走真实临时目录。
 */
function resolveFsx(fsx) {
	if (isPlainObject(fsx)) {
		const pick = (key, fallback) => (typeof fsx[key] === "function" ? fsx[key].bind(fsx) : fallback);
		return {
			existsSync: pick("existsSync", existsSync),
			readFileSync: pick("readFileSync", readFileSync),
			writeFileSync: pick("writeFileSync", writeFileSync),
			mkdirSync: pick("mkdirSync", mkdirSync),
			renameSync: pick("renameSync", renameSync),
			rmSync: pick("rmSync", rmSync),
			readdirSync: pick("readdirSync", readdirSync),
			statSync: pick("statSync", statSync),
			realpathSync: pick("realpathSync", realpathSync)
		};
	}
	return { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, rmSync, readdirSync, statSync, realpathSync };
}

function safeRealpath(path, f) {
	try {
		return String(f.realpathSync(path));
	} catch {
		try {
			return resolve(String(path));
		} catch {
			return String(path);
		}
	}
}

/** 原子写一个文件（tmp + rename）；失败抛异常，由调用方决定 fail-open 还是中止。 */
function writeFileAtomic(f, absPath, data) {
	const tmp = `${absPath}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
	f.mkdirSync(dirname(absPath), { recursive: true });
	try {
		f.writeFileSync(tmp, data);
		f.renameSync(tmp, absPath);
	} catch (error) {
		try {
			f.rmSync(tmp, { force: true });
		} catch {
			/* 清理失败不影响主结论 */
		}
		throw error;
	}
}

// ---------------------------------------------------------------- 槽位与路径

/**
 * profileKey = sha256(realpath(profileDir)) 前 12 位（方案 §3.1.4）。
 * 用 realpath 而不是字符串路径：同一 profile 经符号链接/不同大小写进入时槽位仍是同一个。
 */
export function profileKeyOf(profileDir, { fsx = null } = {}) {
	const f = resolveFsx(fsx);
	const real = safeRealpath(profileDir, f);
	return sha256Hex(Buffer.from(real, "utf8")).slice(0, 12);
}

/** 快照槽目录：`<DSH_HOME>/.drydock/last-good/<profileKey>`。 */
export function slotDirOf({ dshHome, profileDir, fsx = null } = {}) {
	const f = resolveFsx(fsx);
	return join(String(dshHome), ".drydock", "last-good", profileKeyOf(profileDir, { fsx: f }));
}

/** state.json 路径。 */
export function statePathOf(slotDir) {
	return join(String(slotDir), "state.json");
}

/** 空状态（phase=none）。 */
export function emptyState() {
	return {
		schema: LAST_GOOD_SCHEMA,
		phase: "none",
		currentId: null,
		snapshots: [],
		candidate: null,
		lastGoodSkip: null,
		preRollbackId: null,
		lastRollback: null,
		certifiedAt: null,
		certifiedBootStartedAt: null,
		updatedAt: null
	};
}

/** 把读回来的状态收敛成可安全使用的形状（坏数据/旧版本字段一律当缺省，绝不沿用半截状态）。 */
export function normalizeState(value) {
	if (!isPlainObject(value) || value.schema !== LAST_GOOD_SCHEMA) return emptyState();
	const snapshots = Array.isArray(value.snapshots)
		? value.snapshots
			.map((entry) => {
				if (!isPlainObject(entry)) return null;
				const id = safeSnapshotId(entry.id);
				if (id === null) return null;
				const rawDir = typeof entry.dir === "string" && entry.dir !== "" ? entry.dir : `snapshots/${id}`;
				// C-06：dir 必须恰为 `snapshots/<id>`（字符集安全、不得含 `..`/分隔符/盘符）；否则整条丢弃，
				// 不让越槽路径进入 pruneSnapshots/readSnapshotFile/readManifest。
				const dir = safeSnapshotDir(rawDir);
				if (dir === null || dir !== `snapshots/${id}`) return null;
				return {
					id,
					dir,
					createdAt: typeof entry.createdAt === "string" ? entry.createdAt : null,
					stableMs: numberOrNull(entry.stableMs),
					ok: entry.ok !== false,
					kind: entry.kind === KIND_PRE_ROLLBACK ? KIND_PRE_ROLLBACK : KIND_CERTIFIED,
					files: Number.isInteger(entry.files) ? entry.files : null,
					totalBytes: numberOrNull(entry.totalBytes)
				};
			})
			.filter((entry) => entry !== null)
		: [];
	snapshots.sort(compareSnapshots);
	const phase = PHASES.includes(value.phase) ? value.phase : snapshots.some((entry) => entry.id === value.currentId) ? "certified" : "none";
	return {
		schema: LAST_GOOD_SCHEMA,
		phase,
		currentId: safeSnapshotId(value.currentId),
		snapshots,
		candidate: isPlainObject(value.candidate) ? {
			at: numberOrNull(value.candidate.at),
			port: numberOrNull(value.candidate.port),
			bootStartedAt: numberOrNull(value.candidate.bootStartedAt),
			stableMs: numberOrNull(value.candidate.stableMs)
		} : null,
		lastGoodSkip: isPlainObject(value.lastGoodSkip) && typeof value.lastGoodSkip.reason === "string"
			? { at: typeof value.lastGoodSkip.at === "string" ? value.lastGoodSkip.at : null, reason: value.lastGoodSkip.reason, detail: typeof value.lastGoodSkip.detail === "string" ? value.lastGoodSkip.detail : null }
			: null,
		preRollbackId: typeof value.preRollbackId === "string" && value.preRollbackId !== "" ? value.preRollbackId : null,
		lastRollback: isPlainObject(value.lastRollback) ? value.lastRollback : null,
		certifiedAt: typeof value.certifiedAt === "string" ? value.certifiedAt : null,
		certifiedBootStartedAt: numberOrNull(value.certifiedBootStartedAt),
		updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : null
	};
}

/** 读状态：不存在 / 坏 JSON / schema 不符 → 空状态（自愈，不抛）。 */
export function readState({ dshHome, profileDir, fsx = null } = {}) {
	const f = resolveFsx(fsx);
	if (typeof dshHome !== "string" || dshHome.trim() === "" || typeof profileDir !== "string" || profileDir.trim() === "") return emptyState();
	try {
		const slot = slotDirOf({ dshHome, profileDir, fsx: f });
		const file = statePathOf(slot);
		if (!f.existsSync(file)) return emptyState();
		return normalizeState(JSON.parse(String(f.readFileSync(file, "utf8"))));
	} catch {
		return emptyState();
	}
}

/** 原子写状态；失败返回 `{ok:false,error}`（不抛：状态写不进去不该炸掉启动/回滚主流程）。 */
export function writeState(state, { dshHome, profileDir, fsx = null, now = Date.now } = {}) {
	const f = resolveFsx(fsx);
	if (typeof dshHome !== "string" || dshHome.trim() === "") return { ok: false, error: "缺少 dshHome" };
	if (typeof profileDir !== "string" || profileDir.trim() === "") return { ok: false, error: "缺少 profileDir" };
	const slot = slotDirOf({ dshHome, profileDir, fsx: f });
	const file = statePathOf(slot);
	try {
		const payload = { ...state, schema: LAST_GOOD_SCHEMA, updatedAt: nowIso(now) };
		writeFileAtomic(f, file, `${JSON.stringify(payload, null, 2)}\n`);
		return { ok: true, file };
	} catch (error) {
		return { ok: false, error: errorText(error), file };
	}
}

// ---------------------------------------------------------------- 白名单采集

/**
 * 采集白名单文件的字节 + sha256 + 大小 + mtime（纯读，不写任何东西）。
 * 不存在的白名单文件直接跳过（多数 profile 没有 cordis.yml）；读不了记进 `skipped`（R4 会据此 fail-open）。
 * @returns {{files: Array<{rel:string,sha256:string,bytes:number,mtimeMs:number}>, skipped: Array<{rel:string,reason:string}>, payload: Map<string, Buffer>, totalBytes: number}}
 */
export function collectWhitelistFiles({ profileDir, fsx = null } = {}) {
	const f = resolveFsx(fsx);
	const files = [];
	const skipped = [];
	const payload = new Map();
	if (typeof profileDir !== "string" || profileDir.trim() === "") return { files, skipped, payload, totalBytes: 0 };
	for (const rel of WHITELIST_RELS) {
		const abs = join(profileDir, ...rel.split("/"));
		let data;
		try {
			if (typeof f.existsSync === "function" && !f.existsSync(abs)) continue;
			data = toBuffer(f.readFileSync(abs));
		} catch (error) {
			// 不存在（ENOENT）不算"跳过"，只有存在但读不了才记 skipped —— 否则 R4 会被"没文件的 profile"误判成"读不了"
			if (error && (error.code === "ENOENT" || error.code === "ENOTDIR")) continue;
			skipped.push({ rel, reason: errorText(error) });
			continue;
		}
		let mtimeMs = 0;
		try {
			mtimeMs = Number(f.statSync(abs).mtimeMs) || 0;
		} catch {
			mtimeMs = 0;
		}
		files.push({ rel, sha256: sha256Hex(data), bytes: data.length, mtimeMs });
		payload.set(rel, data);
	}
	return { files, skipped, payload, totalBytes: files.reduce((sum, file) => sum + file.bytes, 0) };
}

// ---------------------------------------------------------------- 崩溃签名（R3，可注入）

/** 注入的 signatures 是不是一个可用的检测器（A3 的 lib/crash-signatures.mjs 由主线接线）。 */
export function signaturesWired(signatures) {
	if (typeof signatures === "function") return true;
	return isPlainObject(signatures) && (typeof signatures.detect === "function" || typeof signatures.match === "function");
}

/** 把签名模块各种返回形态（字符串 / 数组 / {id} / {hit} / {hits}）收敛成 `{id, title}` 数组。 */
function normalizeSignatureHits(raw) {
	if (raw === null || raw === undefined || raw === false) return [];
	if (typeof raw === "string") return raw === "" ? [] : [{ id: raw }];
	if (Array.isArray(raw)) return raw.flatMap((item) => normalizeSignatureHits(item));
	if (!isPlainObject(raw)) return [];
	if (raw.hit === false || raw.matched === false) return [];
	if (Array.isArray(raw.hits)) return normalizeSignatureHits(raw.hits);
	// A3 `lib/crash-signatures.mjs` 的 `matchSignatures()` 返回 `{matches:[{id,phase,line}], unknownLines:[]}`
	if (Array.isArray(raw.matches)) return normalizeSignatureHits(raw.matches);
	const id = typeof raw.id === "string" && raw.id !== "" ? raw.id : typeof raw.name === "string" && raw.name !== "" ? raw.name : typeof raw.signatureId === "string" ? raw.signatureId : null;
	if (id !== null) return [{ id, title: typeof raw.title === "string" ? raw.title : null }];
	if (raw.hit === true || raw.matched === true) return [{ id: "unknown", title: typeof raw.title === "string" ? raw.title : null }];
	return [];
}

/**
 * 用注入的签名表检测启动日志文本。
 * **未注入 = fail-open（视为无签名）**，并在 manifest 里记 `signatures: "not-wired"`；注入后抛异常也 fail-open
 * （签名判定不该成为新的启动单点故障）。
 * @returns {{wired:boolean, hits:Array<{id:string,title:string|null}>, error:string|null}}
 */
export function detectSignatures(signatures, text) {
	if (!signaturesWired(signatures)) return { wired: false, hits: [], error: null };
	try {
		const detector = typeof signatures === "function" ? signatures : signatures.detect ?? signatures.match;
		const raw = detector.call(typeof signatures === "function" ? null : signatures, String(text ?? ""));
		return { wired: true, hits: normalizeSignatureHits(raw), error: null };
	} catch (error) {
		return { wired: true, hits: [], error: errorText(error) };
	}
}

// ---------------------------------------------------------------- manifest

/**
 * 构造 manifest（方案 §3.1.4 的 JSON 形状；可增字段不改语义）。
 * 注意：`profile.dir` 是绝对路径（仅本机使用，方案里明确如此），**不要**把凭据写进来。
 */
function buildManifest({
	id,
	kind,
	profileDir,
	profileName = null,
	enginePort,
	createdAt,
	stableMs = null,
	healthHttp = null,
	crashSignatures = [],
	bootAttempt = null,
	kernelVersion = null,
	form = null,
	signaturesMode = SIGNATURES_NOT_WIRED,
	files = [],
	totalBytes = 0,
	preRollbackOf = null
}) {
	return {
		schema: LAST_GOOD_SCHEMA,
		id,
		kind,
		profile: { dir: profileDir, name: profileName ?? basename(String(profileDir)), enginePort },
		engine: { kernelVersion, form },
		createdAt,
		verdict: {
			stabilityMs: stableMs,
			healthHttp: {
				ok: healthHttp ? healthHttp.ok === true : false,
				status: healthHttp ? healthHttp.status ?? null : null,
				identity: healthHttp ? healthHttp.marker ?? healthHttp.identity ?? null : null
			},
			crashSignatures: [...crashSignatures],
			bootAttempt: {
				source: bootAttempt && typeof bootAttempt.source === "string" ? bootAttempt.source : "open-boot",
				exitCode: bootAttempt && Number.isInteger(bootAttempt.exitCode) ? bootAttempt.exitCode : null,
				waitedMs: bootAttempt ? numberOrNull(bootAttempt.waitedMs) : null
			}
		},
		// 可增字段：签名模块是否已接线（A3 未接线时 = "not-wired"，事后核对用）
		signatures: signaturesMode,
		preRollbackOf,
		files: files.map((file) => ({ rel: file.rel, sha256: file.sha256, bytes: file.bytes, mtimeMs: file.mtimeMs })),
		totalBytes
	};
}

/** 读一份 manifest（坏 JSON / schema 不符 → null；调用方当"无此快照"处理）。 */
export function readManifest({ slotDir, id, dir = null, fsx = null } = {}) {
	const f = resolveFsx(fsx);
	// C-06：id 字符集安全；dir 必须恰为 `snapshots/<id>` 且解析后仍在槽位内（防 manifest 越槽读）
	const safeId = safeSnapshotId(id);
	if (safeId === null) return null;
	const rawDir = typeof dir === "string" && dir !== "" ? dir : `snapshots/${safeId}`;
	const snapDir = safeSnapshotDir(rawDir);
	if (snapDir === null || snapDir !== `snapshots/${safeId}`) return null;
	const snapAbs = safeSnapshotAbsDir(slotDir, snapDir);
	if (snapAbs === null) return null;
	try {
		const file = join(snapAbs, "manifest.json");
		if (!f.existsSync(file)) return null;
		const parsed = JSON.parse(String(f.readFileSync(file, "utf8")));
		if (!isPlainObject(parsed) || parsed.schema !== LAST_GOOD_SCHEMA) return null;
		if (!Array.isArray(parsed.files)) return null;
		return parsed;
	} catch {
		return null;
	}
}

// ---------------------------------------------------------------- 快照写入 / 保留

/** 快照排序键：createdAt（ISO）× seq（目录名里的数字前缀）。 */
function compareSnapshots(a, b) {
	const at = String(a.createdAt ?? "");
	const bt = String(b.createdAt ?? "");
	if (at !== bt) return at < bt ? -1 : 1;
	return seqOf(a.id) - seqOf(b.id);
}

function seqOf(id) {
	const m = /^(\d+)-/.exec(String(id ?? ""));
	return m ? Number(m[1]) : 0;
}

/** 下一个认证快照序号（state + 磁盘孤儿目录取最大后再 +1，避免复用已存在目录名）。 */
function nextSeqOf({ state, slotDir, fsx }) {
	const f = fsx;
	let max = 0;
	for (const entry of state.snapshots ?? []) max = Math.max(max, seqOf(entry.id));
	try {
		const dir = join(slotDir, "snapshots");
		if (f.existsSync(dir)) {
			for (const name of f.readdirSync(dir)) max = Math.max(max, seqOf(name));
		}
	} catch {
		/* 读不到目录就当没有孤儿 */
	}
	return max + 1;
}

/** 目录名冲突时追加 `-2` / `-3`（只可能发生在同一秒内的两次 pre-rollback）。 */
function uniqueSnapshotId(baseId, { state, slotDir, fsx }) {
	const taken = new Set((state.snapshots ?? []).map((entry) => entry.id));
	const exists = (id) => {
		if (taken.has(id)) return true;
		try {
			return fsx.existsSync(join(slotDir, "snapshots", id));
		} catch {
			return false;
		}
	};
	if (!exists(baseId)) return baseId;
	for (let i = 2; i < 100; i++) {
		const candidate = `${baseId}-${i}`;
		if (!exists(candidate)) return candidate;
	}
	return `${baseId}-${Date.now()}`;
}

/**
 * 把一份快照写进槽位：先写临时目录 `snapshots/.tmp-<id>`，逐个文件回读校验 sha256，最后 rename 成正式目录。
 * 任何一步失败 → 清掉临时目录并返回 `{ok:false}`（调用方 fail-open：只记日志，不碰用户文件）。
 */
function writeSnapshotDir({ slotDir, id, kind, files, payload, manifestBase, fsx }) {
	const f = fsx;
	const snapshotsDir = join(slotDir, "snapshots");
	const relDir = `snapshots/${id}`;
	const finalDir = join(snapshotsDir, id);
	const tmpDir = join(snapshotsDir, `.tmp-${id}-${process.pid}`);
	try {
		f.mkdirSync(join(tmpDir, "files"), { recursive: true });
		for (const file of files) {
			const dest = join(tmpDir, "files", ...file.rel.split("/"));
			f.mkdirSync(dirname(dest), { recursive: true });
			const data = payload.get(file.rel);
			if (data === undefined) throw new Error(`缺少文件字节：${file.rel}`);
			f.writeFileSync(dest, data);
			// 回读校验：快照里的字节必须真的等于 manifest 记录的 sha256（防写到一半/编码坑）
			if (sha256Hex(f.readFileSync(dest)) !== file.sha256) throw new Error(`快照回读校验失败：${file.rel}`);
		}
		const manifest = buildManifest({ ...manifestBase, id, kind, files });
		f.writeFileSync(join(tmpDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
		f.mkdirSync(snapshotsDir, { recursive: true });
		f.renameSync(tmpDir, finalDir);
		return { ok: true, id, dir: relDir, abs: finalDir, manifest };
	} catch (error) {
		try {
			f.rmSync(tmpDir, { recursive: true, force: true });
		} catch {
			/* 清理失败不影响主结论 */
		}
		return { ok: false, error: errorText(error) };
	}
}

/**
 * 保留策略：认证快照留最近 `KEEP_SNAPSHOTS` 份、pre-rollback 留最近 `KEEP_PRE_ROLLBACK` 份（两桶独立计算，
 * 否则回滚前快照会把"上一次真正跑通"挤掉）。删不掉的条目留在状态里（宁可状态多一点，也不要状态与磁盘不一致）。
 */
function pruneSnapshots(entries, { slotDir, fsx }) {
	const f = fsx;
	const sorted = [...entries].sort(compareSnapshots);
	const certified = sorted.filter((entry) => entry.kind !== KIND_PRE_ROLLBACK);
	const pre = sorted.filter((entry) => entry.kind === KIND_PRE_ROLLBACK);
	const drop = [
		...certified.slice(0, Math.max(0, certified.length - KEEP_SNAPSHOTS)),
		...pre.slice(0, Math.max(0, pre.length - KEEP_PRE_ROLLBACK))
	];
	const dropped = [];
	for (const entry of drop) {
		// C-06：只允许删除槽位内 `snapshots/<name>`；非法/越槽 dir 直接跳过（不 rmSync、不算 dropped）
		const abs = safeSnapshotAbsDir(slotDir, entry.dir ?? `snapshots/${entry.id}`);
		if (abs === null) continue;
		try {
			f.rmSync(abs, { recursive: true, force: true });
			dropped.push(entry.id);
		} catch {
			/* 删不掉就留着（状态也留着） */
		}
	}
	const droppedSet = new Set(dropped);
	return { entries: sorted.filter((entry) => !droppedSet.has(entry.id)), dropped };
}

// ---------------------------------------------------------------- 判定（R1–R4）

/** 健康结果的布尔口径：`true` / `{ok:true}` 都算健康；其它一律不健康。 */
function healthyOf(result) {
	return result === true || (isPlainObject(result) && result.ok === true);
}

/** 解析健康结果：`options.health` 可以是函数（engineHealth 口径）也可以是结果对象；都没给就走真实 engineHealth。 */
async function resolveHealthResult(options, port) {
	const injected = options.health;
	try {
		if (typeof injected === "function") return await injected(port);
		if (isPlainObject(injected)) return injected;
		if (typeof options.healthCheck === "function") return await options.healthCheck(port);
		return await engineHealth(port);
	} catch (error) {
		// 健康探测本身炸了 = 不健康（不是"未知"）：R1 不通过就不该认证
		return { ok: false, error: errorText(error) };
	}
}

/** 解析 PID 存活：显式 `processAlive` > `pidAlive(pid)` > 默认 `isAlive`；拿不到判定返回 null（不据此拦截）。 */
function resolveProcessAlive(options, pid) {
	if (typeof options.processAlive === "boolean") return options.processAlive;
	if (typeof options.pidAlive === "function" && Number.isInteger(pid) && pid > 0) {
		try {
			const value = options.pidAlive(pid);
			return typeof value === "boolean" ? value : null;
		} catch {
			return null;
		}
	}
	if (Number.isInteger(pid) && pid > 0) {
		try {
			return isAlive(pid);
		} catch {
			return null;
		}
	}
	return null;
}

/** 引擎端口：显式 port > DSH_ENGINE_PORT > 3080。 */
function resolvePort(port) {
	const n = numberOrNull(port);
	return n !== null && n > 0 ? n : enginePortFromEnv();
}

function recordSkip(state, at, reason, detail = null) {
	state.lastGoodSkip = { at: new Date(at).toISOString(), reason, detail };
}

/**
 * **核心判定**：这次启动能不能认证成 last-good？能就写一份新快照并刷新 `state.currentId`。
 *
 * @param {object} options
 * @param {string} options.dshHome                DSH_HOME（槽位根；测试用临时目录）
 * @param {string} options.profileDir             profile 目录（白名单文件的来源）
 * @param {string} [options.profileName]          profile 名（manifest 用；缺省取目录名）
 * @param {number} [options.port]                 引擎端口（健康判定用）
 * @param {string} [options.bootLogTail]          本次启动的 stdout/stderr 尾部（R3 的输入）
 * @param {string} [options.crashText]            另一路崩溃文本（与 bootLogTail 拼起来喂签名表）
 * @param {number} [options.bootStartedAt]        本次启动开始时间（毫秒；缺省用候选窗口起点/现在）
 * @param {object} [options.bootAttempt]          `{source, startedAt, waitedMs, exitCode}`（方案 manifest 形状）
 * @param {number} [options.stableMs]             覆盖 R2 稳定窗口（默认 20000）
 * @param {number} [options.failuresSinceBoot]    本次启动后新增失败记录数（>0 → unstable）
 * @param {number} [options.pid]                  引擎进程 pid（不认账规则 1：进程数为 0 不刷新）
 * @param {boolean} [options.processAlive]        显式进程存活（覆盖 pidAlive）
 * @param {object} [options.health]               健康结果对象或健康函数（注入）
 * @param {object|Function|null} [options.signatures] A3 签名模块（未注入 = fail-open「无签名」）
 * @param {Function} [options.fsx]                fs 适配层（注入）
 * @param {Function} [options.now]                假时钟（注入）
 * @param {Function} [options.pidAlive]           pid 存活判定（注入）
 * @param {Function} [options.log]                日志回调（fail-open 时恰好一行）
 * @returns {Promise<object>} `{ok, certified, status, reason, snapshotId, logs, ...}`
 */
export async function maybeCertify(options = {}) {
	const f = resolveFsx(options.fsx);
	const log = typeof options.log === "function" ? options.log : null;
	const logs = [];
	const emit = (line) => {
		logs.push(line);
		if (log !== null) {
			try {
				log(line);
			} catch {
				/* 日志回调自己炸了也不影响主流程 */
			}
		}
	};
	const base = { ok: true, certified: false, status: "skipped", reason: null, snapshotId: null, logs };
	const dshHome = typeof options.dshHome === "string" ? options.dshHome.trim() : "";
	const profileDir = typeof options.profileDir === "string" ? options.profileDir.trim() : "";
	if (dshHome === "" || profileDir === "") return { ...base, ok: false, reason: "bad-home" };

	const at = nowMsOf(options.now);
	const isoNow = new Date(at).toISOString();
	const port = resolvePort(options.port);
	const slotDir = slotDirOf({ dshHome, profileDir, fsx: f });
	const state = readState({ dshHome, profileDir, fsx: f });

	// ---------- R1 健康（含不认账规则 1/2）
	const healthResult = await resolveHealthResult(options, port);
	const healthy = healthyOf(healthResult);
	const pid = Number.isInteger(options.pid) && options.pid > 0 ? options.pid : null;
	const processAlive = resolveProcessAlive(options, pid);
	if (processAlive === false) {
		const reason = "no-process";
		recordSkip(state, at, reason, "引擎进程数为 0（不认账规则 1：坏配置不能被认证成好配置）");
		writeState(state, { dshHome, profileDir, fsx: f, now: () => at });
		return { ...base, status: "skipped", reason, health: healthResult, processAlive };
	}
	if (!healthy) {
		const waitedMs = numberOrNull(options.bootAttempt && options.bootAttempt.waitedMs) ?? numberOrNull(options.waitedMs);
		const timedOut = waitedMs !== null && waitedMs >= HEALTH_TIMEOUT_MS;
		const reason = timedOut ? "health-timeout" : "health";
		state.phase = "candidate";
		state.candidate = {
			at: state.candidate && numberOrNull(state.candidate.at) !== null ? state.candidate.at : at,
			port,
			bootStartedAt: numberOrNull(options.bootStartedAt) ?? (state.candidate ? state.candidate.bootStartedAt : null),
			stableMs: numberOrNull(options.stableMs) ?? DEFAULT_STABLE_MS
		};
		recordSkip(state, at, reason, timedOut
			? `进程活着但 ${Math.round(HEALTH_TIMEOUT_MS / 1000)}s 内未通过 R1（卡死的配置不算跑通）`
			: `R1 未通过：HTTP 握手失败（${errorTextOr(healthResult)}）`);
		writeState(state, { dshHome, profileDir, fsx: f, now: () => at });
		return { ...base, status: timedOut ? "skipped" : "pending", reason, health: healthResult, processAlive };
	}

	// ---------- R3 无崩溃签名（没注入 = fail-open「无签名」，manifest 记 not-wired）
	const crashText = [options.bootLogTail, options.crashText, options.logTail].filter((value) => typeof value === "string" && value !== "").join("\n");
	const signature = detectSignatures(options.signatures ?? null, crashText);
	const signaturesMode = signature.wired ? "wired" : SIGNATURES_NOT_WIRED;
	if (signature.hits.length > 0) {
		const first = signature.hits[0];
		const reason = `crash-signature:${first.id}`;
		state.phase = "none";
		state.candidate = null;
		recordSkip(state, at, reason, signature.error ? `签名表命中且检测器报错：${signature.error}` : `R3 命中崩溃签名 ${signature.hits.map((hit) => hit.id).join(", ")}`);
		writeState(state, { dshHome, profileDir, fsx: f, now: () => at });
		return { ...base, status: "skipped", reason, signatureId: first.id, signatureHits: signature.hits.map((hit) => hit.id), signatures: signaturesMode, health: healthResult };
	}

	// ---------- R2 稳定窗口（窗口内重启 / 新增失败 → unstable，不刷新）
	const stableMs = numberOrNull(options.stableMs) ?? (state.candidate ? numberOrNull(state.candidate.stableMs) : null) ?? DEFAULT_STABLE_MS;
	const bootStartedAt = numberOrNull(options.bootStartedAt) ?? numberOrNull(options.bootAttempt && options.bootAttempt.startedAt);
	const windowStart = bootStartedAt !== null
		? bootStartedAt
		: state.candidate && numberOrNull(state.candidate.at) !== null ? state.candidate.at : at;
	const candidateBoot = state.candidate ? numberOrNull(state.candidate.bootStartedAt) : null;
	const restartDetected = options.restarted === true || (bootStartedAt !== null && candidateBoot !== null && candidateBoot !== bootStartedAt);
	const failuresSinceBoot = numberOrNull(options.failuresSinceBoot) ?? 0;
	const elapsedMs = at - windowStart;

	// ---------- 幂等：同一次启动已经认证过 → 不重复产快照（否则 supervise 每个心跳都会刷新一次，5 份配额被同一配置刷满）。
	// 没有 bootStartedAt 时靠调用方传 restarted=true（不健康→健康 的跳变）来标识"这是一次新启动"。
	const sameBoot = bootStartedAt !== null
		? numberOrNull(state.certifiedBootStartedAt) === bootStartedAt
		: true;
	if (state.phase === "certified" && state.currentId !== null && restartDetected !== true && failuresSinceBoot === 0 && sameBoot) {
		return { ...base, certified: false, status: "certified", reason: "already-certified", snapshotId: state.currentId, stableMs, signatures: signaturesMode, health: healthResult };
	}

	if (failuresSinceBoot > 0 || elapsedMs < stableMs) {
		state.phase = "candidate";
		state.candidate = {
			at: restartDetected ? at : state.candidate && numberOrNull(state.candidate.at) !== null ? state.candidate.at : at,
			port,
			bootStartedAt: bootStartedAt !== null ? bootStartedAt : candidateBoot,
			stableMs
		};
		recordSkip(state, at, "unstable", failuresSinceBoot > 0
			? `稳定窗口内新增 ${failuresSinceBoot} 条失败记录`
			: restartDetected
				? `稳定窗口内检测到重启（新启动仅 ${Math.max(0, elapsedMs)}ms，窗口 ${stableMs}ms）`
				: `稳定窗口未满（${Math.max(0, elapsedMs)}ms / ${stableMs}ms）`);
		writeState(state, { dshHome, profileDir, fsx: f, now: () => at });
		return { ...base, status: "pending", reason: "unstable", stableMs, elapsedMs, health: healthResult, signatures: signaturesMode };
	}

	// ---------- R4 快照可写（白名单 ≥4 个、可读可哈希、目录可写；失败 fail-open：只记一行日志）
	const collected = collectWhitelistFiles({ profileDir, fsx: f });
	if (collected.files.length === 0) {
		emit(`last-good：R4 未通过——快照得到 0 个白名单文件，按 fail-open 跳过（不写任何文件；profile ${profileDir}）`);
		return { ...base, status: "fail-open", reason: "snapshot-unwritable", detail: "no-files", files: 0 };
	}
	if (collected.files.length < MIN_WHITELIST_FILES) {
		emit(`last-good：R4 未通过——白名单文件 ${collected.files.length} 个 < ${MIN_WHITELIST_FILES}，按 fail-open 跳过（不写任何文件；profile ${profileDir}）`);
		return { ...base, status: "fail-open", reason: "snapshot-unwritable", detail: "too-few-files", files: collected.files.length };
	}
	const seq = nextSeqOf({ state, slotDir, fsx: f });
	const id = uniqueSnapshotId(`${String(seq).padStart(4, "0")}-${stampOf(isoNow)}`, { state, slotDir, fsx: f });
	const written = writeSnapshotDir({
		slotDir,
		id,
		kind: KIND_CERTIFIED,
		files: collected.files,
		payload: collected.payload,
		fsx: f,
		manifestBase: {
			profileDir,
			profileName: options.profileName ?? null,
			enginePort: port,
			createdAt: isoNow,
			stableMs,
			healthHttp: healthResult,
			crashSignatures: [],
			bootAttempt: options.bootAttempt ?? null,
			kernelVersion: options.kernelVersion ?? null,
			form: options.form ?? null,
			signaturesMode,
			totalBytes: collected.totalBytes
		}
	});
	if (!written.ok) {
		emit(`last-good：R4 未通过——快照写入失败（fail-open，不影响启动）：${written.error}`);
		return { ...base, status: "fail-open", reason: "snapshot-unwritable", detail: written.error, files: collected.files.length };
	}

	// ---------- 认证：刷新 currentId + 保留最近 5 份
	const entry = {
		id,
		dir: written.dir,
		createdAt: isoNow,
		stableMs,
		ok: true,
		kind: KIND_CERTIFIED,
		files: collected.files.length,
		totalBytes: collected.totalBytes
	};
	const pruned = pruneSnapshots([...state.snapshots, entry], { slotDir, fsx: f });
	state.snapshots = pruned.entries;
	state.currentId = id;
	state.phase = "certified";
	state.candidate = null;
	state.lastGoodSkip = null;
	state.certifiedAt = isoNow;
	state.certifiedBootStartedAt = bootStartedAt;
	const stateWrite = writeState(state, { dshHome, profileDir, fsx: f, now: () => at });
	if (!stateWrite.ok) emit(`last-good：快照已写出但 state.json 写入失败（fail-open）：${stateWrite.error}`);
	return {
		...base,
		certified: true,
		status: "certified",
		reason: "stable",
		snapshotId: id,
		snapshotDir: written.abs,
		signatures: signaturesMode,
		files: collected.files.length,
		totalBytes: collected.totalBytes,
		stableMs,
		elapsedMs,
		prunedSnapshots: pruned.dropped,
		stateWriteError: stateWrite.ok ? null : stateWrite.error,
		health: healthResult
	};
}

function errorTextOr(value) {
	if (isPlainObject(value)) return value.error ? String(value.error) : value.status ? `HTTP ${value.status}` : "无应答";
	return String(value);
}

// ---------------------------------------------------------------- 差异（--diff）

/** 按行拆分（保留空行，统一 LF）。 */
function splitLines(text) {
	return String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
}

/**
 * 行级差异（多重集合口径：按顺序报"这次多了哪些行 / 少了哪些行"）。
 * 只用于 cordis.patch.yml 这种小文件的人工核对，不追求 LCS 最小编辑距离；
 * 上限 `max` 行（防止异常大文件把输出打爆）。
 */
export function diffLines(before, after, { max = 200 } = {}) {
	const a = splitLines(before);
	const b = splitLines(after);
	const removed = [];
	const added = [];
	const inB = new Map();
	for (const line of b) inB.set(line, (inB.get(line) ?? 0) + 1);
	for (const line of a) {
		const n = inB.get(line) ?? 0;
		if (n > 0) inB.set(line, n - 1);
		else removed.push(line);
	}
	const inA = new Map();
	for (const line of a) inA.set(line, (inA.get(line) ?? 0) + 1);
	for (const line of b) {
		const n = inA.get(line) ?? 0;
		if (n > 0) inA.set(line, n - 1);
		else added.push(line);
	}
	return { added: added.slice(0, max), removed: removed.slice(0, max), addedCount: added.length, removedCount: removed.length };
}

/** 读快照里某个白名单文件的字节（不存在 → null）。 */
function readSnapshotFile({ slotDir, snapDir, rel, fsx }) {
	// C-06：只读白名单文件，且快照目录必须安全落在槽位内（防 state/manifest 篡改导致越槽读）
	if (!WHITELIST_RELS.includes(rel)) return null;
	const absSnapDir = safeSnapshotAbsDir(slotDir, snapDir);
	if (absSnapDir === null) return null;
	try {
		return toBuffer(fsx.readFileSync(join(absSnapDir, "files", ...String(rel).split("/"))));
	} catch {
		return null;
	}
}

/**
 * **只读差异**：当前 profile vs 指定快照（缺省 = 当前 last-good）。
 * 三类差异（对应 A1-10）：`added`（现在有、快照没有）、`removed`（快照有、现在没有）、`changed`（两边都有但字节不同）。
 * cordis.patch.yml 额外给行级差异（用户手改了哪几行）。
 */
export function diffSnapshot(options = {}) {
	const f = resolveFsx(options.fsx);
	const dshHome = typeof options.dshHome === "string" ? options.dshHome.trim() : "";
	const profileDir = typeof options.profileDir === "string" ? options.profileDir.trim() : "";
	if (dshHome === "" || profileDir === "") return { ok: false, reason: "bad-home", changes: [], added: [], removed: [], changed: [], patchLines: null };
	const slotDir = slotDirOf({ dshHome, profileDir, fsx: f });
	const state = readState({ dshHome, profileDir, fsx: f });
	const rawId = typeof options.toId === "string" && options.toId.trim() !== "" ? options.toId.trim() : state.currentId;
	if (!rawId) {
		return { ok: false, reason: "no-snapshot", id: null, currentId: state.currentId, slotDir, phase: state.phase, changes: [], added: [], removed: [], changed: [], patchLines: null };
	}
	// C-06：toId 必须是合法快照 ID 字符集（不允许路径分隔符/`..`/盘符）
	const id = safeSnapshotId(rawId);
	if (id === null) {
		return { ok: false, reason: "bad-snapshot-id", id: rawId, currentId: state.currentId, slotDir, phase: state.phase, changes: [], added: [], removed: [], changed: [], patchLines: null };
	}
	const entry = state.snapshots.find((item) => item.id === id) ?? { id, dir: `snapshots/${id}`, createdAt: null, kind: KIND_CERTIFIED };
	const manifest = readManifest({ slotDir, id, dir: entry.dir, fsx: f });
	if (!manifest) {
		return { ok: false, reason: "manifest-unreadable", id, currentId: state.currentId, slotDir, changes: [], added: [], removed: [], changed: [], patchLines: null };
	}
	const current = collectWhitelistFiles({ profileDir, fsx: f });
	const currentByRel = new Map(current.files.map((file) => [file.rel, file]));
	const snapByRel = new Map(manifest.files.map((file) => [file.rel, file]));
	const changes = [];
	for (const rel of WHITELIST_RELS) {
		const snap = snapByRel.get(rel);
		const cur = currentByRel.get(rel);
		if (snap && cur) {
			if (snap.sha256 !== cur.sha256) changes.push({ rel, kind: "changed", fromSha256: snap.sha256, toSha256: cur.sha256, fromBytes: snap.bytes ?? null, toBytes: cur.bytes });
		} else if (snap && !cur) {
			changes.push({ rel, kind: "removed", fromSha256: snap.sha256, toSha256: null, fromBytes: snap.bytes ?? null, toBytes: null });
		} else if (!snap && cur) {
			changes.push({ rel, kind: "added", fromSha256: null, toSha256: cur.sha256, fromBytes: null, toBytes: cur.bytes });
		}
	}
	let patchLines = null;
	const patchChange = changes.find((change) => change.rel === "cordis.patch.yml");
	if (patchChange) {
		const snapText = readSnapshotFile({ slotDir, snapDir: entry.dir, rel: "cordis.patch.yml", fsx: f });
		const curText = current.payload.get("cordis.patch.yml");
		if (snapText && curText) patchLines = { rel: "cordis.patch.yml", ...diffLines(snapText.toString("utf8"), curText.toString("utf8")) };
	}
	const added = changes.filter((change) => change.kind === "added").map((change) => change.rel);
	const removed = changes.filter((change) => change.kind === "removed").map((change) => change.rel);
	const changed = changes.filter((change) => change.kind === "changed").map((change) => change.rel);
	const parts = [];
	if (added.length > 0) parts.push(`新增 ${added.length} 个（${added.join(", ")}）`);
	if (removed.length > 0) parts.push(`少了 ${removed.length} 个（${removed.join(", ")}）`);
	if (changed.length > 0) parts.push(`改了 ${changed.length} 个（${changed.join(", ")}）`);
	if (patchLines && patchLines.addedCount + patchLines.removedCount > 0) parts.push(`patch 行差：+${patchLines.addedCount} / -${patchLines.removedCount}`);
	return {
		ok: true,
		id,
		currentId: state.currentId,
		slotDir,
		phase: state.phase,
		createdAt: entry.createdAt ?? manifest.createdAt ?? null,
		changes,
		added,
		removed,
		changed,
		unchanged: WHITELIST_RELS.filter((rel) => snapByRel.has(rel) && currentByRel.has(rel) && snapByRel.get(rel).sha256 === currentByRel.get(rel).sha256),
		unreadable: current.skipped,
		patchLines,
		summary: parts.length === 0 ? "当前 profile 与这份快照完全一致（没有差异）" : parts.join("；")
	};
}

// ---------------------------------------------------------------- 回滚（两步确认）

/** 引擎是否还在跑：健康握手 或 PID 存活（任一为真即视为"未停"）。探测炸了按"没停"处理（保守）。 */
async function engineRunning({ options, profileDir, port }) {
	if (typeof options.engineRunning === "boolean") return options.engineRunning;
	const healthResult = await resolveHealthResult(options, port);
	if (healthyOf(healthResult)) return true;
	let pid = Number.isInteger(options.pid) && options.pid > 0 ? options.pid : null;
	if (pid === null) {
		try {
			const info = typeof options.readPidInfo === "function" ? options.readPidInfo(profileDir) : readPidInfo(profileDir);
			pid = info && Number.isInteger(info.pid) ? info.pid : null;
		} catch {
			pid = null;
		}
	}
	if (pid === null) return false;
	try {
		if (typeof options.pidAlive === "function") return options.pidAlive(pid) === true;
		return isAlive(pid);
	} catch {
		// PID 判定不可用：不能据此断言"引擎已停"（避免回滚覆盖正在运行的配置）
		return true;
	}
}

/** 回滚后引擎起不来时给用户的两条命令（回滚前 = 撤销本次回滚；回滚后 = 重试）。 */
function rollbackCommands({ dshHome, profileDir, preRollbackId, targetId }) {
	const quote = (value) => `"${String(value).replace(/"/g, '\\"')}"`;
	const base = `node bin/drydock-last-good.mjs --home ${quote(dshHome)} --profile ${quote(profileDir)} --rollback`;
	return {
		undo: preRollbackId ? `${base} --to ${quote(preRollbackId)} --yes` : null,
		retry: targetId ? `${base} --to ${quote(targetId)} --yes` : null
	};
}

/**
 * **回滚**：把当前 profile 的白名单文件恢复成指定快照（缺省 = 当前 last-good）。
 *
 * 前置与安全语义（方案 §3.1.4 第 4 条）：
 *   - 引擎必须已停：未停 → `code:2`，**不动任何文件**（只做只读判定）；
 *   - 两步确认：不带 `yes:true` → 只返回 diff（`code:0, dryRun:true`），不写盘；
 *   - 回滚前自动写 `pre-rollback-<ts>` 现场快照（保留最近 10 份）；写不出来 → 中止（不拿现场冒险）；
 *   - 只恢复白名单文件；`node_modules` 不动；快照里没有、当前多出来的白名单文件**不删**（列进 `leftAlone` 提示）；
 *   - 回滚后 `startEngine` + `waitForEngine`；失败 → `code:1`、保留 pre-rollback、返回路径与两条命令。
 *
 * @returns {Promise<object>} `{ok, code, dryRun?, reason, phase, restored, leftAlone, paths, commands, ...}`
 */
export async function rollback(options = {}) {
	const f = resolveFsx(options.fsx);
	const log = typeof options.log === "function" ? options.log : null;
	const logs = [];
	const emit = (line) => {
		logs.push(line);
		if (log !== null) {
			try {
				log(line);
			} catch {
				/* 日志回调异常不影响回滚 */
			}
		}
	};
	const at = nowMsOf(options.now);
	const dshHome = typeof options.dshHome === "string" ? options.dshHome.trim() : "";
	const profileDir = typeof options.profileDir === "string" ? options.profileDir.trim() : "";
	if (dshHome === "" || profileDir === "") return { ok: false, code: 1, reason: "bad-home", logs };
	const port = resolvePort(options.port);
	const slotDir = slotDirOf({ dshHome, profileDir, fsx: f });
	const profileName = typeof options.profileName === "string" && options.profileName !== "" ? options.profileName : basename(String(profileDir));
	const state = readState({ dshHome, profileDir, fsx: f });
	const paths = { slot: slotDir, state: statePathOf(slotDir), log: join(profileDir, "rescue-daemon.log") };

	// ---------- 前置 1：引擎必须已停（未停 → exit 2，一个字节都不动）
	if (await engineRunning({ options, profileDir, port })) {
		return {
			ok: false,
			code: 2,
			reason: "engine-running",
			phase: state.phase,
			paths,
			logs,
			message: `引擎（端口 ${port}）仍在运行，拒绝回滚。请先停止引擎再重跑（也可用 3081 页面的「停止引擎」）。本命令没有改动任何文件。`
		};
	}

	// ---------- 前置 2：目标快照必须存在且可读
	const rawTargetId = typeof options.toId === "string" && options.toId.trim() !== "" ? options.toId.trim() : state.currentId;
	if (!rawTargetId) {
		return { ok: false, code: 1, reason: "no-snapshot", phase: state.phase, paths, logs, message: "还没有可回滚的 last-good 快照（引擎从未在 drydock 监督下稳定跑过）。" };
	}
	// C-06：`--to` 只允许快照 ID 字符集（字母数字、.、_、-；不含路径分隔符/`..`/盘符）
	const targetId = safeSnapshotId(rawTargetId);
	if (targetId === null) {
		return { ok: false, code: 1, reason: "bad-snapshot-id", phase: state.phase, paths, logs, message: `快照 ID 不合法（只允许字母数字、.、_、-，不能含路径分隔符或 ..）：${String(rawTargetId).slice(0, 80)}。未改动任何文件。` };
	}
	const entry = state.snapshots.find((item) => item.id === targetId) ?? { id: targetId, dir: `snapshots/${targetId}`, createdAt: null, kind: KIND_CERTIFIED };
	// C-06：entry.dir 必须安全落在槽位内；非法则当 manifest 不可读处理
	const entryAbsDir = safeSnapshotAbsDir(slotDir, entry.dir);
	const manifest = entryAbsDir === null ? null : readManifest({ slotDir, id: targetId, dir: entry.dir, fsx: f });
	if (!manifest) {
		return { ok: false, code: 1, reason: "manifest-unreadable", targetId, phase: state.phase, paths, logs, message: `快照 ${targetId} 的 manifest 读不出来或 schema 不符，拒绝回滚。` };
	}
	const diff = diffSnapshot({ dshHome, profileDir, toId: targetId, fsx: f });
	const summary = { id: targetId, dir: entryAbsDir, createdAt: entry.createdAt ?? manifest.createdAt ?? null, diff };

	// ---------- 前置 3：两步确认（没有 --yes 只给 diff，不写盘）
	if (options.yes !== true) {
		return {
			ok: false,
			code: 0,
			dryRun: true,
			reason: "needs-yes",
			phase: state.phase,
			paths,
			target: summary,
			diff,
			logs,
			message: `未写盘：这是回滚预览（目标快照 ${targetId}）。确认无误后加 --yes 重跑同一条命令。`
		};
	}

	// ---------- 回滚前现场快照（写不出来就中止：不拿现场冒险）
	const preBaseId = `${KIND_PRE_ROLLBACK}-${stampOf(new Date(at).toISOString())}`;
	const preId = uniqueSnapshotId(preBaseId, { state, slotDir, fsx: f });
	const current = collectWhitelistFiles({ profileDir, fsx: f });
	const preWritten = writeSnapshotDir({
		slotDir,
		id: preId,
		kind: KIND_PRE_ROLLBACK,
		files: current.files,
		payload: current.payload,
		fsx: f,
		manifestBase: {
			profileDir,
			profileName,
			enginePort: port,
			createdAt: new Date(at).toISOString(),
			stableMs: null,
			healthHttp: null,
			crashSignatures: [],
			bootAttempt: null,
			signaturesMode: SIGNATURES_NOT_WIRED,
			totalBytes: current.totalBytes,
			preRollbackOf: targetId
		}
	});
	if (!preWritten.ok) {
		return {
			ok: false,
			code: 1,
			reason: "pre-rollback-failed",
			targetId,
			phase: state.phase,
			paths,
			diff,
			logs,
			message: `回滚前现场快照（pre-rollback）写入失败，已中止回滚、未改动 profile：${preWritten.error}`
		};
	}
	const prePaths = { id: preId, dir: preWritten.abs };
	emit(`last-good：已写回滚前现场快照 ${preId}（${current.files.length} 个文件）`);
	const preEntry = {
		id: preId,
		dir: preWritten.dir,
		createdAt: new Date(at).toISOString(),
		stableMs: null,
		ok: true,
		kind: KIND_PRE_ROLLBACK,
		files: current.files.length,
		totalBytes: current.totalBytes
	};
	// pre-rollback 与认证快照同槽不同桶：留最近 10 份（认证快照的 5 份配额不受影响）
	const prunedPre = pruneSnapshots([...state.snapshots, preEntry], { slotDir, fsx: f });
	state.snapshots = prunedPre.entries;

	// ---------- 状态机：rollback-pending
	state.phase = "rollback-pending";
	state.preRollbackId = preId;
	state.lastRollback = { at: new Date(at).toISOString(), from: preId, to: targetId, phase: "rollback-pending" };
	const pendingWrite = writeState(state, { dshHome, profileDir, fsx: f, now: () => at });
	if (!pendingWrite.ok) emit(`last-good：rollback-pending 状态写入失败（继续回滚，pre-rollback 已在磁盘）：${pendingWrite.error}`);

	// ---------- 只恢复白名单文件（逐文件原子写；恢复前校验快照字节的 sha256）
	const restored = [];
	const failed = [];
	let corrupt = null;
	for (const file of manifest.files) {
		if (!WHITELIST_RELS.includes(file.rel)) {
			failed.push({ rel: file.rel, reason: "不在白名单（快照被篡改？）" });
			continue;
		}
		const data = readSnapshotFile({ slotDir, snapDir: entry.dir, rel: file.rel, fsx: f });
		if (data === null) {
			failed.push({ rel: file.rel, reason: "快照文件缺失" });
			continue;
		}
		if (sha256Hex(data) !== file.sha256) {
			corrupt = { rel: file.rel, expected: file.sha256, actual: sha256Hex(data) };
			break;
		}
		try {
			writeFileAtomic(f, join(profileDir, ...String(file.rel).split("/")), data);
			restored.push(file.rel);
		} catch (error) {
			failed.push({ rel: file.rel, reason: errorText(error) });
		}
	}
	const snapRels = new Set(manifest.files.map((file) => file.rel));
	const leftAlone = WHITELIST_RELS.filter((rel) => !snapRels.has(rel) && current.files.some((file) => file.rel === rel));
	if (corrupt !== null || failed.length > 0) {
		state.phase = "rollback-failed";
		state.lastRollback = { at: new Date(at).toISOString(), from: preId, to: targetId, phase: "rollback-failed", restored, failed: failed.length, corrupt };
		writeState(state, { dshHome, profileDir, fsx: f, now: () => at });
		return {
			ok: false,
			code: 1,
			reason: corrupt !== null ? "snapshot-corrupt" : "restore-failed",
			phase: "rollback-failed",
			targetId,
			restored,
			failed,
			corrupt,
			leftAlone,
			paths: { ...paths, preRollback: preWritten.abs },
			preRollback: prePaths,
			diff,
			logs,
			message: corrupt !== null
				? `快照文件 ${corrupt.rel} 的 sha256 与 manifest 不符（快照可能被改动），已中止恢复；pre-rollback 快照保留在 ${preWritten.abs}。`
				: `恢复白名单文件时失败 ${failed.length} 个（${failed.map((item) => item.rel).join(", ")}）；pre-rollback 快照保留在 ${preWritten.abs}。`
		};
	}

	// ---------- 回滚后：startEngine + waitForEngine
	const startFn = typeof options.startEngine === "function" ? options.startEngine : startEngine;
	const waitFn = typeof options.waitForEngine === "function" ? options.waitForEngine : waitForEngine;
	const healthFn = typeof options.health === "function" ? options.health : typeof options.healthCheck === "function" ? options.healthCheck : engineHealth;
	const waitMs = numberOrNull(options.waitMs) ?? ROLLBACK_WAIT_MS;
	let startInfo = null;
	let startOk = false;
	try {
		startInfo = await startFn({ profileDir, port, waitMs });
		startOk = startInfo === true || (isPlainObject(startInfo) && startInfo.ok === true);
	} catch (error) {
		startInfo = { ok: false, message: errorText(error) };
		startOk = false;
	}
	let up = false;
	if (startOk) {
		try {
			const waited = await waitFn(port, waitMs, 300, healthFn);
			up = waited === true || (isPlainObject(waited) && waited.ok === true);
		} catch {
			up = false;
		}
	}
	if (!up) {
		state.phase = "rollback-failed";
		state.lastRollback = { at: new Date(at).toISOString(), from: preId, to: targetId, phase: "rollback-failed", restored, up: false };
		writeState(state, { dshHome, profileDir, fsx: f, now: () => at });
		const commands = rollbackCommands({ dshHome, profileDir, preRollbackId: preId, targetId });
		return {
			ok: false,
			code: 1,
			reason: "engine-unhealthy",
			phase: "rollback-failed",
			targetId,
			restored,
			leftAlone,
			start: startInfo,
			paths: { ...paths, preRollback: preWritten.abs },
			preRollback: prePaths,
			commands,
			diff,
			logs,
			message: `配置已恢复，但引擎没有起来（${startOk ? `${Math.round(waitMs / 1000)}s 内未通过健康检查` : "启动失败"}）。\n`
				+ `pre-rollback 现场快照保留：${preWritten.abs}\n`
				+ `引擎日志：${paths.log}\n`
				+ `撤销本次回滚（回到回滚前现场）：${commands.undo ?? "（无）"}\n`
				+ `修好后重试本次回滚：${commands.retry ?? "（无）"}`
		};
	}

	// ---------- 成功：rollback-applied
	state.phase = "rollback-applied";
	state.lastRollback = { at: new Date(at).toISOString(), from: preId, to: targetId, phase: "rollback-applied", restored };
	writeState(state, { dshHome, profileDir, fsx: f, now: () => at });
	return {
		ok: true,
		code: 0,
		reason: "applied",
		phase: "rollback-applied",
		targetId,
		restored,
		leftAlone,
		start: startInfo,
		paths: { ...paths, preRollback: preWritten.abs },
		preRollback: prePaths,
		diff,
		logs,
		message: `已回滚到 ${targetId}（恢复 ${restored.length} 个文件），引擎已起来。回滚前现场快照：${preWritten.abs}`
			+ (leftAlone.length > 0 ? `\n注意：这些白名单文件在快照里没有、本次未删除（如需一致请手工处理）：${leftAlone.join(", ")}` : "")
	};
}

// ---------------------------------------------------------------- 只读摘要（--status / diagnostics 用）

/**
 * 只读状态摘要：给 CLI `--status` 与 `lib/diagnostics.mjs` 的 `lastGood` 段共用。
 * **只读**：不写盘、不启停进程、不读日志内容（快照清单与跳过原因都来自 state.json）。
 */
export function describeState({ dshHome, profileDir, fsx = null } = {}) {
	const f = resolveFsx(fsx);
	const dshHomeText = typeof dshHome === "string" ? dshHome.trim() : "";
	const profileDirText = typeof profileDir === "string" ? profileDir.trim() : "";
	if (dshHomeText === "" || profileDirText === "") {
		return { available: false, reason: "bad-home", slotDir: null, phase: "none", currentId: null, snapshots: [], snapshotCount: 0, preRollbackCount: 0, current: null, lastSkip: null, lastRollback: null, orphanDirs: [] };
	}
	const slotDir = slotDirOf({ dshHome: dshHomeText, profileDir: profileDirText, fsx: f });
	const state = readState({ dshHome: dshHomeText, profileDir: profileDirText, fsx: f });
	const snapshots = state.snapshots;
	const current = snapshots.find((entry) => entry.id === state.currentId) ?? null;
	const known = new Set(snapshots.map((entry) => entry.id));
	let orphanDirs = [];
	try {
		const dir = join(slotDir, "snapshots");
		if (f.existsSync(dir)) orphanDirs = f.readdirSync(dir).filter((name) => !name.startsWith(".") && !known.has(name));
	} catch {
		orphanDirs = [];
	}
	return {
		available: state.snapshots.length > 0 || state.phase !== "none",
		slotDir,
		statePath: statePathOf(slotDir),
		phase: state.phase,
		currentId: state.currentId,
		current,
		snapshots,
		snapshotCount: snapshots.filter((entry) => entry.kind !== KIND_PRE_ROLLBACK).length,
		preRollbackCount: snapshots.filter((entry) => entry.kind === KIND_PRE_ROLLBACK).length,
		lastSkip: state.lastGoodSkip,
		lastRollback: state.lastRollback,
		preRollbackId: state.preRollbackId,
		updatedAt: state.updatedAt,
		orphanDirs,
		reason: null
	};
}
