/**
 * active-turn.mjs — 活跃 turn 探测（drydock 1.2.0 · B2 phase 0）。
 *
 * 为什么需要它：自更新要**停引擎再装包**，而引擎里可能正有 agent 在跑 turn。
 * 停下去 = 直接打断用户正在等的那次回答（同行 ankh-guard / phoenix 的共同教训：
 * 重启前先确认「当前没人正在干活」，或者至少让人**明确知道**会被打断）。
 *
 * 探测策略（fail-closed：拿不准就 `unknown`，**绝不**把读不到当成 idle）：
 *   ① 官方只读接口：本模块接受注入的 `provider`（宿主若有「列会话 / 查 turn 投影」的只读 RPC，
 *      接线方把它包一层传进来即可）。没有 provider 时**跳过**，不算失败。
 *   ② 会话存储：`<DSH_HOME>/sessions/<projectKey>/<sessionId>/session.vN.jsonl[.zstd]`。
 *      zstd 是**逐帧追加**的容器（一个文件里很多帧）；`zlib.zstdDecompressSync` 只解第一帧，
 *      所以这里自己扫帧（读 zstd 帧头/块头算帧边界）再逐帧解压，拼成 JSONL 文本。
 *      然后按引擎 `turnBoundary` 投影的同一口径重算：`turn/start` → `openTurnStartSeq = seq`，
 *      `turn/end` → `null`。事件行形如 `{ type, seq, time, data }`（第一条是会话头，带 `version`/`id`）。
 *   ③ 读不到 / 解不开 / 文件末尾有半帧未写完 → `unknown` 并**写明原因**（`available:false` 或带 `problems`）。
 *
 * 全部外部依赖可注入（`fsx` / `zstdDecompress` / `zstdAvailable` / `now` / `provider` / `sessionsRoot`），
 * 所以 `test/test-active-turn.mjs` 能用 fixture 事件流跑完，不需要真实 `~/.dsh`、不需要真 zstd。
 *
 * 安全：本模块只读——不写文件、不起子进程、不联网；返回的 `reason` 里路径一律收敛成
 * `<profile>` / `~` 形式（不带绝对家目录）。
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import zlib from "node:zlib";

/** 探测结果形状版本（字段有变时 +1）。 */
export const ACTIVE_TURN_SCHEMA = 1;
/** 三种状态：active / idle / unknown。`unknown` 不能当 `idle` 用（见文件头）。 */
export const TURN_STATES = Object.freeze(["active", "idle", "unknown"]);
/** 会话日志后缀（新版 `.jsonl.zstd` 与旧版明文 `.jsonl` 都认）。 */
export const SESSION_LOG_SUFFIXES = Object.freeze([".jsonl.zstd", ".jsonl"]);
/** 会话目录的最大递归深度（sessions/<project>/<session>/<file> 只需 3 层，留余量）。 */
const MAX_SCAN_DEPTH = 5;
/** 一次探测最多读多少个会话日志（防御：sessions 目录被塞爆时别把 worker 拖死）。 */
const MAX_SCAN_LOGS = 500;
/** zstd 帧魔数（小端 0xFD2FB528）。 */
const ZSTD_MAGIC = 4247762216;
/**
 * 「最近活跃」窗口（默认 60 分钟）。
 *
 * 为什么需要：真实 `~/.dsh/sessions` 里有大量**被放弃的**会话（进程被杀/断电/直接关页面），
 * 它们的日志停在 `turn/start` 之后、永远没有 `turn/end`（本机实测 23 份日志里 17 份如此，
 * 最早的停在 10 月）。若只按 `openTurnStartSeq !== null` 判定，自更新将**永久被拒绝**。
 * 所以：只有「最后一条事件在窗口内」的未闭合 turn 才算活跃；更旧的一律列入 `staleSessions`
 * 并在 `reason` 里说明「按非活跃处理」。窗口可用 `activeWindowMs` 覆盖。
 * 注意：**读不到**（坏日志/缺 zstd）仍然是 `unknown`，不受本窗口影响。
 */
export const DEFAULT_ACTIVE_WINDOW_MS = 60 * 60 * 1000;

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const strOrNull = (v) => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);
const msgOf = (error) => (error instanceof Error ? error.message : String(error));

function resolveFsx(fsx) {
	if (isPlainObject(fsx)) {
		const pick = (k, fallback) => (typeof fsx[k] === "function" ? fsx[k].bind(fsx) : fallback);
		return {
			existsSync: pick("existsSync", existsSync),
			readdirSync: pick("readdirSync", readdirSync),
			readFileSync: pick("readFileSync", readFileSync),
			statSync: pick("statSync", statSync)
		};
	}
	return { existsSync, readdirSync, readFileSync, statSync };
}

/** 路径脱敏：DSH_HOME → `<profile>`，用户家目录 → `~`（返回值会进 UI / 回执，绝不带绝对家目录）。 */
export function shortPath(path, { dshHome = null, homeDir = null } = {}) {
	let out = String(path ?? "");
	const home = typeof homeDir === "string" && homeDir !== "" ? homeDir : (() => {
		try {
			return homedir();
		} catch {
			return "";
		}
	})();
	// 先替换更长的前缀（DSH_HOME 通常在家目录下），避免被家目录替换抢先
	if (typeof dshHome === "string" && dshHome !== "") {
		out = out.split(dshHome).join("<profile>");
	}
	if (home !== "") out = out.split(home).join("~");
	return out;
}

/**
 * 解析一行 JSON 事件（坏行返回 null，不抛）。
 * 会话头也走这里：新版头的 `type` 是 `"session"`，同时带 `version`/`id`。
 */
export function parseEventLine(line) {
	const text = String(line ?? "").trim();
	if (text === "") return null;
	try {
		const parsed = JSON.parse(text);
		return isPlainObject(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

/**
 * 逐行解析会话日志文本 → `{ header, events }`。
 * 头识别：第一条能解析的对象里带 `version` 或 `type === "session"`（后续行按事件处理）。
 */
export function parseSessionLogText(text) {
	const lines = String(text ?? "").split(/\r?\n/);
	const events = [];
	let header = null;
	for (const line of lines) {
		const parsed = parseEventLine(line);
		if (parsed === null) continue;
		if (header === null && events.length === 0 && (typeof parsed.version === "number" || parsed.type === "session") && !Number.isInteger(parsed.seq)) {
			header = parsed;
			continue;
		}
		if (Number.isInteger(parsed.seq)) events.push(parsed);
	}
	return { header, events };
}

/**
 * 用**引擎 turnBoundary 投影的同一口径**折叠事件（纯函数，可单测）：
 * `turn/start` → openTurnStartSeq = event.seq；`turn/end` → null。
 * 额外给出 `lastTurn`（最近 turn 序号）、`lastEventAt`（最大 `time`，epoch ms）与事件数。
 */
export function foldTurnEvents(events) {
	const list = Array.isArray(events) ? events : [];
	let openTurnStartSeq = null;
	let lastTurn = 0;
	let lastEventAt = null;
	let count = 0;
	for (const event of list) {
		if (!isPlainObject(event)) continue;
		count += 1;
		const time = Number.isFinite(event.time) ? event.time : null;
		if (time !== null && (lastEventAt === null || time > lastEventAt)) lastEventAt = time;
		if (event.type === "turn/start") {
			openTurnStartSeq = Number.isInteger(event.seq) ? event.seq : null;
			const turn = isPlainObject(event.data) ? event.data.turn : null;
			if (Number.isInteger(turn)) lastTurn = turn;
		} else if (event.type === "turn/end") {
			openTurnStartSeq = null;
		}
	}
	return { openTurnStartSeq, lastTurn, lastEventAt, count };
}

/**
 * 扫一遍 zstd 容器里的**完整帧**（不解压块，只按帧头/块头算边界）。
 * 为什么需要：会话日志是「每批事件一帧」追加的；`zstdDecompressSync` 只解第一帧，
 * 直接喂整个文件只能拿到会话头，后面的 turn 事件全丢。
 * @returns {{frames: Array<{start:number,end:number}>, tornStart?: number}}
 */
export function scanZstdFrames(buffer) {
	const frames = [];
	let offset = 0;
	while (offset < buffer.length) {
		const start = offset;
		if (buffer.length - offset < 4) return { frames, tornStart: start };
		if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) throw new Error(`zstd 帧头非法（偏移 ${offset}）`);
		offset += 4;
		const descriptor = buffer.readUInt8(offset);
		offset += 1;
		if ((descriptor & 24) !== 0) throw new Error(`zstd 帧头带了保留位（偏移 ${offset - 1}）`);
		const contentSizeFlag = descriptor >>> 6;
		const singleSegment = (descriptor & 32) !== 0;
		const checksum = (descriptor & 4) !== 0;
		const dictionaryFlag = descriptor & 3;
		const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
		const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
		const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
		if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start };
		offset += remainingHeaderBytes;
		for (;;) {
			if (buffer.length - offset < 3) return { frames, tornStart: start };
			const blockHeader = buffer.readUIntLE(offset, 3);
			offset += 3;
			const lastBlock = (blockHeader & 1) !== 0;
			const blockType = (blockHeader >>> 1) & 3;
			const blockSize = blockHeader >>> 3;
			if (blockType === 3) throw new Error(`zstd 块类型非法（偏移 ${offset - 3}）`);
			const payloadBytes = blockType === 1 ? 1 : blockSize;
			if (buffer.length - offset < payloadBytes) return { frames, tornStart: start };
			offset += payloadBytes;
			if (lastBlock) break;
		}
		if (checksum) {
			if (buffer.length - offset < 4) return { frames, tornStart: start };
			offset += 4;
		}
		frames.push({ start, end: offset });
	}
	return { frames };
}

/**
 * 解出会话日志的 JSONL 文本。
 * - `.jsonl`：直接 utf8；
 * - `.jsonl.zstd`：扫帧后逐帧解压拼接（末尾半帧忽略，但把 `torn` 标出来交给调用方 fail-closed）。
 * @returns {{text: string, torn: boolean, frames: number}}
 */
export function decodeSessionLog(buffer, { suffix, zstdDecompress }) {
	const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer ?? ""), "utf8");
	if (suffix !== ".jsonl.zstd") return { text: bytes.toString("utf8"), torn: false, frames: 0 };
	const scanned = scanZstdFrames(bytes);
	// 帧与帧之间补一个换行再拼：真实日志每帧自带行尾换行，但「帧被单独构造/迁移过」时不一定有；
	// 不补的话最后一帧的第一行会和上一帧粘成一行 JSON → 整批事件被当成坏行丢掉（active 会被误判成 idle）。
	const parts = [];
	for (const frame of scanned.frames) {
		if (parts.length > 0) parts.push(Buffer.from("\n"));
		parts.push(zstdDecompress(bytes.subarray(frame.start, frame.end)));
	}
	return {
		text: Buffer.concat(parts).toString("utf8"),
		torn: Number.isInteger(scanned.tornStart),
		frames: scanned.frames.length
	};
}

/** zstd 解码能力：注入优先；未注入时看当前 Node 的 `zlib.zstdDecompressSync`（Node < 22.15/24 没有）。 */
function resolveZstd({ zstdDecompress = null, zstdAvailable = null } = {}) {
	if (typeof zstdDecompress === "function") return { decode: (buf) => Buffer.from(zstdDecompress(buf)), available: true, why: null };
	const supported = typeof zlib.zstdDecompressSync === "function";
	const available = zstdAvailable === null ? supported : zstdAvailable === true;
	if (available && supported) return { decode: (buf) => zlib.zstdDecompressSync(buf), available: true, why: null };
	return {
		decode: null,
		available: false,
		why: zstdAvailable === false
			? "调用方声明当前环境不支持 zstd 解压（测试/旧 Node）"
			: `当前 Node ${process.version} 的 zlib 没有 zstdDecompressSync（需要带 zstd 的 Node）`
	};
}

/** 日志文件名里的格式代次（`session.v4.jsonl.zstd` → 4）；解析不出来返回 -1。 */
function logGeneration(name) {
	const m = /^session\.v(\d+)\.jsonl(?:\.zstd)?$/.exec(String(name ?? ""));
	return m === null ? -1 : Number(m[1]);
}

/**
 * 遍历 sessions 目录，挑出**每个会话目录里最新的一代日志**。
 * 布局：`<root>/<projectKey>/<sessionDir>/session.vN.jsonl[.zstd]`（目录名就是会话 id 的编码形式）。
 */
function collectSessionLogs(root, fsx, { dshHome }) {
	const logs = [];
	let truncated = false;
	const walk = (dir, depth) => {
		if (depth > MAX_SCAN_DEPTH || logs.length >= MAX_SCAN_LOGS) return;
		let names;
		try {
			names = fsx.readdirSync(dir);
		} catch (error) {
			throw new Error(`读会话目录失败（${shortPath(dir, { dshHome })}）：${msgOf(error)}`);
		}
		const filesHere = [];
		for (const name of names) {
			const full = join(dir, name);
			let stat;
			try {
				stat = fsx.statSync(full);
			} catch {
				continue;
			}
			if (typeof stat?.isDirectory === "function" && stat.isDirectory()) {
				walk(full, depth + 1);
				continue;
			}
			const suffix = SESSION_LOG_SUFFIXES.find((s) => name.endsWith(s));
			if (suffix !== void 0) filesHere.push({ file: full, name, suffix, mtimeMs: Number(stat?.mtimeMs) || 0 });
		}
		if (filesHere.length === 0) return;
		// 同一个会话可能同时留着旧代次（迁移中间态）：代次高者优先，平手用 mtime
		filesHere.sort((a, b) => logGeneration(b.name) - logGeneration(a.name) || b.mtimeMs - a.mtimeMs);
		if (logs.length >= MAX_SCAN_LOGS) {
			truncated = true;
			return;
		}
		logs.push({ ...filesHere[0], sessionDir: dir, sessionId: basename(dir) });
	};
	walk(root, 0);
	return { logs, truncated };
}

function normalizeSessions(raw) {
	if (!Array.isArray(raw)) return [];
	return raw
		.filter((s) => isPlainObject(s))
		.map((s) => ({
			id: typeof s.id === "string" ? s.id : String(s.sessionId ?? "unknown"),
			openTurnStartSeq: Number.isInteger(s.openTurnStartSeq) ? s.openTurnStartSeq : null,
			lastEventAt: typeof s.lastEventAt === "string" ? s.lastEventAt : null
		}));
}

/**
 * 探测「当前有没有活跃 turn」。
 *
 * @param {object} [options]
 * @param {string} [options.dshHome]        DSH_HOME（会话存储在 `<dshHome>/sessions`）
 * @param {string} [options.sessionsRoot]   显式覆盖会话根目录（测试用）
 * @param {object} [options.fsx]            注入 fs 子集（existsSync/readdirSync/readFileSync/statSync）
 * @param {Function} [options.zstdDecompress] 注入 zstd 单帧解压（默认用 zlib.zstdDecompressSync）
 * @param {boolean|null} [options.zstdAvailable] 显式声明 zstd 是否可用（测试「缺 zstd」分支）
 * @param {Function} [options.provider]     注入只读接口（返回 `{state, sessions?, reason?}`）
 * @param {Function|number} [options.now]   时间源
 * @returns {{schema:number,state:string,sessions:Array,reason:string|null,available:boolean,source:string,scanned:number,checkedAt:string}}
 */
export async function detectActiveTurns(options = {}) {
	const fsx = resolveFsx(options.fsx);
	const now = typeof options.now === "function" ? options.now : () => Date.now();
	const dshHome = typeof options.dshHome === "string" && options.dshHome !== "" ? options.dshHome : null;
	const sessionsRoot = typeof options.sessionsRoot === "string" && options.sessionsRoot !== "" ? options.sessionsRoot : dshHome === null ? null : join(dshHome, "sessions");
	const base = {
		schema: ACTIVE_TURN_SCHEMA,
		state: "unknown",
		sessions: [],
		staleSessions: [],
		reason: null,
		available: false,
		source: "none",
		scanned: 0,
		windowMs: DEFAULT_ACTIVE_WINDOW_MS,
		checkedAt: new Date(now()).toISOString()
	};

	// ① 官方只读接口（有就优先用；它最懂当前 turn 的真实状态）
	let providerNote = null;
	if (typeof options.provider === "function") {
		try {
			const provided = await options.provider({ dshHome, now });
			if (isPlainObject(provided) && (provided.state === "active" || provided.state === "idle")) {
				return {
					...base,
					state: provided.state,
					sessions: normalizeSessions(provided.sessions),
					reason: strOrNull(provided.reason),
					available: true,
					source: "provider"
				};
			}
			providerNote = `只读接口没有给出可用的 turn 状态（${isPlainObject(provided) ? `state=${JSON.stringify(provided.state ?? null)}` : typeof provided}）`;
		} catch (error) {
			providerNote = `只读接口抛错：${msgOf(error)}`;
		}
	}

	// ② 会话目录（zstd 事件流重算 turn 边界）
	if (sessionsRoot === null) {
		return { ...base, reason: "没有 DSH_HOME / sessionsRoot，无法定位会话存储", available: false };
	}
	let rootExists = false;
	try {
		rootExists = fsx.existsSync(sessionsRoot) === true;
	} catch {
		rootExists = false;
	}
	if (!rootExists) {
		return {
			...base,
			reason: `会话目录不存在：${shortPath(sessionsRoot, { dshHome })}（读不到 → 按 unknown 处理，绝不当 idle）${providerNote === null ? "" : `；${providerNote}`}`,
			available: false
		};
	}
	const zstd = resolveZstd({ zstdDecompress: options.zstdDecompress ?? null, zstdAvailable: options.zstdAvailable ?? null });
	const windowMs = Number.isFinite(options.activeWindowMs) && options.activeWindowMs > 0 ? options.activeWindowMs : DEFAULT_ACTIVE_WINDOW_MS;
	const checkedAtMs = now();
	let collected;
	try {
		collected = collectSessionLogs(sessionsRoot, fsx, { dshHome });
	} catch (error) {
		return { ...base, reason: `${msgOf(error)}（读不到 → 按 unknown 处理）`, available: false };
	}
	const problems = [];
	const activeSessions = [];
	const staleSessions = [];
	let scanned = 0;
	for (const log of collected.logs) {
		scanned += 1;
		// 快速判旧：文件 mtime 早于「活跃窗口」→ 里面不可能有窗口内的事件（mtime ≥ 最后事件写入时间）。
		// 大量被放弃的会话能整份跳过解码（本机 23 份日志里 10+ 份是几个月前的），探测从秒级降到毫秒级。
		const stamp = Number(log.mtimeMs);
		if (Number.isFinite(stamp) && stamp > 0 && checkedAtMs - stamp > windowMs) {
			staleSessions.push({ id: log.sessionId, openTurnStartSeq: null, lastEventAt: new Date(stamp).toISOString() });
			continue;
		}
		if (log.suffix === ".jsonl.zstd" && zstd.available !== true) {
			problems.push(`${log.sessionId}：${zstd.why ?? "缺 zstd 解压能力"}`);
			continue;
		}
		let bytes;
		try {
			bytes = fsx.readFileSync(log.file);
		} catch (error) {
			problems.push(`${log.sessionId}：读日志失败（${msgOf(error)}）`);
			continue;
		}
		let decoded;
		try {
			decoded = decodeSessionLog(bytes, { suffix: log.suffix, zstdDecompress: zstd.decode });
		} catch (error) {
			problems.push(`${log.sessionId}：解会话日志失败（${msgOf(error)}）`);
			continue;
		}
		const { header, events } = parseSessionLogText(decoded.text);
		const folded = foldTurnEvents(events);
		const sessionId = typeof header?.id === "string" && header.id !== "" ? header.id : log.sessionId;
		const lastEventMs = folded.lastEventAt ?? (Number(log.mtimeMs) > 0 ? Number(log.mtimeMs) : null);
		const lastEventAt = lastEventMs === null ? null : new Date(lastEventMs).toISOString();
		if (folded.openTurnStartSeq !== null) {
			if (lastEventMs === null) {
				// 有未闭合 turn 但完全读不出时间：不猜新旧 → fail-closed
				problems.push(`${sessionId}：未闭合 turn 但日志没有任何时间字段（无法判断新旧）`);
			} else if (checkedAtMs - lastEventMs <= windowMs) {
				activeSessions.push({ id: sessionId, openTurnStartSeq: folded.openTurnStartSeq, lastEventAt });
			} else {
				staleSessions.push({ id: sessionId, openTurnStartSeq: folded.openTurnStartSeq, lastEventAt });
			}
		}
		// 末尾半帧 = 有事件正在写；没看到 active 时不能当 idle（fail-closed）
		if (decoded.torn === true && activeSessions.length === 0) {
			problems.push(`${log.sessionId}：日志末尾有未写完的 zstd 帧（最新事件不可读）`);
		}
	}
	if (collected.truncated === true) problems.push(`会话日志超过 ${MAX_SCAN_LOGS} 个，只扫描了前 ${MAX_SCAN_LOGS} 个`);
	const staleNote = staleSessions.length === 0
		? ""
		: `另有 ${staleSessions.length} 个会话的最后活动早于 ${Math.round(windowMs / 60000)} 分钟窗口（按非活跃处理，不影响升级）`;
	if (activeSessions.length > 0) {
		return {
			...base,
			state: "active",
			sessions: activeSessions,
			staleSessions,
			reason: [providerNote, staleNote].filter((v) => v !== null && v !== "").join("；") || null,
			available: true,
			source: "sessions",
			scanned,
			windowMs
		};
	}
	if (problems.length > 0) {
		const detail = problems.slice(0, 3).join("；");
		return {
			...base,
			state: "unknown",
			staleSessions,
			reason: `${problems.length} 个会话日志无法确认状态：${detail}${problems.length > 3 ? " 等" : ""}${providerNote === null ? "" : `；${providerNote}`}`,
			available: false,
			source: "sessions",
			scanned,
			windowMs
		};
	}
	return {
		...base,
		state: "idle",
		sessions: [],
		staleSessions,
		reason: [
			scanned === 0 ? "会话目录里没有可读的会话日志（无活跃 turn）" : `已检查 ${scanned} 个会话日志，没有进行中的 turn`,
			staleNote,
			providerNote
		].filter((v) => v !== null && v !== "").join("；"),
		available: true,
		source: "sessions",
		scanned,
		windowMs
	};
}

/**
 * 把探测结果翻译成人话（CLI `--now` 拒绝、状态栏提示共用；代码与文案只此一处）。
 * `forceRestart` 只影响语气：已经显式 --force-restart 时说明「会被打断」而不是「请等」。
 */
export function formatTurnState(turn, { forceRestart = false } = {}) {
	const state = isPlainObject(turn) && typeof turn.state === "string" ? turn.state : "unknown";
	if (state === "idle") return { code: "idle", message: "没有进行中的 turn。" };
	if (state === "active") {
		const lines = ["当前有正在进行的 turn：现在升级要停引擎，会直接打断正在进行的回答。"];
		const sessions = Array.isArray(turn.sessions) ? turn.sessions : [];
		for (const session of sessions.slice(0, 3)) {
			if (!isPlainObject(session)) continue;
			const at = typeof session.lastEventAt === "string" ? `，最近事件 ${session.lastEventAt}` : "";
			lines.push(`  · 会话 ${String(session.id ?? "unknown")}（turn 起点 seq=${String(session.openTurnStartSeq ?? "?")}${at}）`);
		}
		if (sessions.length > 3) lines.push(`  · 另有 ${sessions.length - 3} 个会话同样在进行 turn`);
		if (forceRestart) {
			lines.push("已带 --force-restart：继续升级，回执会记录 bypass=active-turn（这次回答会被打断）。");
		} else {
			lines.push("请等它结束后再试；确认要打断请加 --force-restart（回执会记录 bypass=active-turn）。");
			lines.push("命令：dsh-drydock-update --now --force-restart");
		}
		return { code: "active-turn", message: lines.join("\n") };
	}
	const reason = isPlainObject(turn) && typeof turn.reason === "string" && turn.reason !== "" ? turn.reason : "无法读取会话状态";
	const lines = [
		`无法确认当前是否有活跃 turn：${reason}`,
		"按 fail-closed 不自动升级（正式引擎未动）。"
	];
	if (forceRestart) {
		lines.push("已带 --force-restart：继续升级，回执会记录 bypass=turn-unknown。");
	} else {
		lines.push("确认当前没有正在跑的任务时加 --force-restart 继续（回执会记录 bypass=turn-unknown）：");
		lines.push("命令：dsh-drydock-update --now --force-restart");
	}
	return { code: "turn-unknown", message: lines.join("\n") };
}
