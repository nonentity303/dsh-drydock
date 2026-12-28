/**
 * desktop-runtime.mjs — 只读解析桌面宿主的 `desktop-runtime.json`（桌面壳版本的唯一事实来源）。
 *
 * 为什么单独成模块：
 *   ① 官方 0.2.2-rc.5 把它放在 **`app.asar` 归档内部**（`app.getAppPath()/dsh/desktop-runtime.json`），
 *      普通 Node 进程读不到归档内部路径 —— 必须自己按 asar 归档头解析；
 *   ② 社区改造版（如 anywhere-labs 的 DSH NEXT）会把它放在**归档根**（`app.asar/desktop-runtime.json`），
 *      且 `release` 里多一个 `dshVersion` 字段 —— 两个位置都要认，两个形态（字符串 / 对象）都要收；
 *   ③ 该文件约 4.7 MB（含 2 万余条 `files`），**绝不整读**：归档头有上限，内容只取前 128 KiB，
 *      只解析 `release` 段。
 *
 * 只读承诺（与 `lib/diagnostics.mjs` 同口径，改代码时不许破）：
 *   只用 openSync + readSync + fstatSync + closeSync；不写、不改、不删、不 spawn、不联网。
 *   找不到 / 读不了 / 解析不了都返回结构化结果（`error` 写中文原因），绝不抛给调用方。
 *
 * 返回形状（`readResourcesRuntime()`）：
 *   null                                    —— 安装目录里没有任何 runtime 描述符
 *   { file, size, readBytes, release, error } —— release 为归一化对象（见 `normalizeRelease`），
 *                                              release 为 null 时 error 必有中文说明
 */

import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";

/** 归档内 / 松散文件的统一文件名。 */
export const DESKTOP_RUNTIME_FILE = "desktop-runtime.json";

/** asar 头 JSON 上限：正常只有几 MB 的条目索引；超过就当坏归档，避免恶意文件撑爆内存。 */
export const MAX_ARCHIVE_HEADER_BYTES = 16 * 1024 * 1024;

/** 描述符只读前部：release 段总在文件开头附近；官方 4.7 MB 文件也只读这 128 KiB。 */
export const MAX_RUNTIME_HEAD_BYTES = 128 * 1024;

/** `readSync` 读满 size 字节（readSync 可能只返回一部分）；提前 EOF 抛错。 */
function readExact(fd, size, position) {
	const bytes = Buffer.alloc(size);
	let count = 0;
	while (count < size) {
		const received = readSync(fd, bytes, count, size - count, position + count);
		if (received === 0) throw new Error("文件意外结束");
		count += received;
	}
	return bytes;
}

function isPlainObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Electron 的 fs 会把 `app.asar` 当虚拟目录拦截：`statSync` 报目录、`openSync("...app.asar")` 直接 ENOENT
 * （ELECTRON_RUN_AS_NODE 实测：`statSync` 返回 isDirectory()=true、size 0、openSync 报
 * `ENOENT, not found in ...app.asar`）。本模块要自己按归档头解析，必须先临时 `process.noAsar = true`
 * 拿到真实文件描述符；普通 Node 没有该属性，赋值 / delete 都无害，try/finally 保证恢复。
 *
 * 真机症状（0.3.0-rc.5 桌面）：drydock 把放在 app.asar 里的官方 bundle 误判成「不可解析（包未安装或
 * 未声明 dsh.bundle）」，并读不到 desktop-runtime.json；隔离探针读的是解包目录所以一直正常。
 */
function openArchiveFile(archive) {
	const hadNoAsar = Object.prototype.hasOwnProperty.call(process, "noAsar");
	const previous = process.noAsar;
	process.noAsar = true;
	try {
		return openSync(archive, "r");
	} finally {
		if (hadNoAsar) process.noAsar = previous;
		else delete process.noAsar;
	}
}

/**
 * 以真实文件身份 stat 一个 asar 归档：Electron 的 fs 会把 `*.asar` 当虚拟目录（statSync 报
 * isDirectory()=true、size=0），diagnostics 的 collectDesktopHost 因此把「存在」的 app.asar 判成不存在。
 * 与 openArchiveFile 同口径：临时 process.noAsar=true，try/finally 恢复；普通 Node 里等价于 statSync。
 * 只读；不存在/无权限照常抛错，由调用方 catch。
 */
export function statArchiveFile(archive) {
	const hadNoAsar = Object.prototype.hasOwnProperty.call(process, "noAsar");
	const previous = process.noAsar;
	process.noAsar = true;
	try {
		return statSync(archive);
	} finally {
		if (hadNoAsar) process.noAsar = previous;
		else delete process.noAsar;
	}
}

function firstString(value) {
	return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/**
 * 打开 asar 归档并解析头部索引，返回 `{ fd, stat, files, dataStart }`。
 * 非普通文件返回 `null`；归档头无效/过大或 JSON 坏了抛错（与原 `readArchiveRuntime` 同口径）。
 * 调用方负责在自己 finally 里 `closeSync(fd)`；这里只在没能交出 fd 时关闭。
 */
function openArchiveIndex(archive) {
	const fd = openArchiveFile(archive);
	let handedOff = false;
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile()) return null;
		const prefix = readExact(fd, 16, 0);
		const headerSize = prefix.readUInt32LE(4);
		const jsonSize = prefix.readUInt32LE(12);
		const dataStart = 8 + headerSize;
		if (
			prefix.readUInt32LE(0) !== 4 ||
			headerSize > MAX_ARCHIVE_HEADER_BYTES ||
			jsonSize > headerSize - 8 ||
			dataStart > stat.size
		) {
			throw new Error("app.asar 归档头无效或过大");
		}
		const { files } = JSON.parse(readExact(fd, jsonSize, 16).toString("utf8"));
		handedOff = true;
		return { fd, stat, files, dataStart };
	} finally {
		if (!handedOff) closeSync(fd);
	}
}

/**
 * 读 asar 归档里 `desktop-runtime.json` 的内容前部。
 * 位置优先级：归档根（社区改造版）→ `dsh/` 子目录（官方 0.2.2-rc.5）。
 * 返回 `{ file, size, readBytes, head }`；归档里没有该条目时返回 `null`，归档本身坏了才抛错。
 */
function readArchiveRuntime(archive) {
	const index = openArchiveIndex(archive);
	if (index === null) return null;
	const { fd, stat, files, dataStart } = index;
	try {
		for (const entryName of [DESKTOP_RUNTIME_FILE, `dsh/${DESKTOP_RUNTIME_FILE}`]) {
			const entry =
				entryName === DESKTOP_RUNTIME_FILE ? files?.[DESKTOP_RUNTIME_FILE] : files?.dsh?.files?.[DESKTOP_RUNTIME_FILE];
			if (!entry || entry.unpacked === true) continue;
			const offset = Number(entry.offset);
			const size = entry.size;
			if (
				typeof entry.offset !== "string" ||
				!/^\d+$/u.test(entry.offset) ||
				!Number.isSafeInteger(offset) ||
				!Number.isSafeInteger(size) ||
				size <= 0 ||
				offset > stat.size - dataStart - size
			) {
				throw new Error("app.asar 内桌面运行时条目越界");
			}
			const readBytesCount = Math.min(size, MAX_RUNTIME_HEAD_BYTES);
			const head = readExact(fd, readBytesCount, dataStart + offset).toString("utf8");
			return { file: join(archive, ...entryName.split("/")), size, readBytes: readBytesCount, head };
		}
		return null;
	} finally {
		closeSync(fd);
	}
}

/** 归档内条目（package.json 等）的默认读取上限：1 MiB（正常 manifest 只有几 KiB）。 */
export const MAX_ARCHIVE_ENTRY_BYTES = 1024 * 1024;

/**
 * 读 asar 归档里任意一个文件条目的**完整**内容（UTF-8 文本，≤ `maxBytes`）。
 * 返回 `{ file, size, readBytes, head }`；条目不存在 / 是目录 / `unpacked: true` / 是链接 → `null`。
 * 归档头无效、条目越界或超过 `maxBytes` 抛错 —— 调用方（如 preflight 的 bundle 扫描）须 catch 并按未解析继续。
 * 只读（openSync + readSync + fstatSync + closeSync），不写、不改、不删。
 * @param {string} archive asar 归档文件路径
 * @param {string} entryPath 归档内 POSIX 相对路径，如 `dsh/node_modules/@scope/pkg/package.json`
 * @param {number} [maxBytes=MAX_ARCHIVE_ENTRY_BYTES]
 */
export function readArchiveEntry(archive, entryPath, maxBytes = MAX_ARCHIVE_ENTRY_BYTES) {
	if (typeof archive !== "string" || archive === "" || typeof entryPath !== "string" || entryPath === "") return null;
	const index = openArchiveIndex(archive);
	if (index === null) return null;
	const { fd, stat, files, dataStart } = index;
	try {
		const segments = entryPath.split("/").filter((segment) => segment !== "");
		if (segments.length === 0) return null;
		let entry = { files };
		for (const segment of segments) {
			entry = entry?.files?.[segment];
			if (!entry) return null;
		}
		if (entry.unpacked === true || entry.files !== undefined || entry.link !== undefined) return null;
		const offset = Number(entry.offset);
		const size = entry.size;
		if (
			typeof entry.offset !== "string" ||
			!/^\d+$/u.test(entry.offset) ||
			!Number.isSafeInteger(offset) ||
			!Number.isSafeInteger(size) ||
			size <= 0 ||
			offset > stat.size - dataStart - size
		) {
			throw new Error(`app.asar 内条目越界：${segments.join("/")}`);
		}
		if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || size > maxBytes) {
			throw new Error(`app.asar 内条目超过读取上限（${size} > ${maxBytes}）：${segments.join("/")}`);
		}
		const head = readExact(fd, size, dataStart + offset).toString("utf8");
		return { file: join(archive, ...segments), size, readBytes: size, head };
	} finally {
		closeSync(fd);
	}
}

/** 读松散文件（已解包 / `app.asar.unpacked` / 目录形态的测试 fixture）的前部。 */
function readLooseRuntime(file) {
	const fd = openSync(file, "r");
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile()) return null;
		const readBytesCount = Math.min(stat.size, MAX_RUNTIME_HEAD_BYTES);
		return { file, size: stat.size, readBytes: readBytesCount, head: readExact(fd, readBytesCount, 0).toString("utf8") };
	} finally {
		closeSync(fd);
	}
}

/** 从 `{` 开始做括号配平，切出完整 JSON 对象（字符串内的括号不计）。 */
function extractJsonObject(text, start) {
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let index = start; index < text.length; index += 1) {
		const char = text[index];
		if (inString) {
			if (escaped) escaped = false;
			else if (char === "\\") escaped = true;
			else if (char === '"') inString = false;
			continue;
		}
		if (char === '"') inString = true;
		else if (char === "{") depth += 1;
		else if (char === "}") {
			depth -= 1;
			if (depth === 0) return text.slice(start, index + 1);
		}
	}
	return null;
}

/**
 * 把 `release` 归一化成统一字段。官方新版是对象
 * （`version` / `hostProtocolVersion` / `nodeVersion` / `pnpmVersion`），
 * 社区改造版可能另带 `dshVersion`（内置 dsh 版本）；旧格式是字符串。
 * 不认识 → null（不猜、不编版本号）。
 */
export function normalizeRelease(release) {
	if (typeof release === "string") {
		const version = release.trim();
		if (version === "") return null;
		return { version, dshVersion: null, hostProtocolVersion: null, nodeVersion: null, pnpmVersion: null, schemaVersion: null };
	}
	if (!isPlainObject(release)) return null;
	const version = firstString(release.version);
	if (version === null) return null;
	return {
		version,
		dshVersion: firstString(release.dshVersion),
		hostProtocolVersion: Number.isInteger(release.hostProtocolVersion) ? release.hostProtocolVersion : null,
		nodeVersion: firstString(release.nodeVersion),
		pnpmVersion: firstString(release.pnpmVersion),
		schemaVersion: Number.isInteger(release.schemaVersion) ? release.schemaVersion : null
	};
}

/** 从文件前部解析 `release`：先按完整 JSON 尝试，截断时只切 `"release"` 那一段。 */
function releaseFromHead(head) {
	const text = head.replace(/^\uFEFF/u, "");
	try {
		const value = JSON.parse(text);
		if (isPlainObject(value) && "release" in value) return normalizeRelease(value.release);
	} catch {
		// 前部被截断 → 走下面的定位解析
	}
	const match = /"release"\s*:\s*/u.exec(text);
	if (match === null) return null;
	const rest = text.slice(match.index + match[0].length);
	if (rest.startsWith("{")) {
		const slice = extractJsonObject(rest, 0);
		if (slice === null) return null;
		try {
			return normalizeRelease(JSON.parse(slice));
		} catch {
			return null;
		}
	}
	if (rest.startsWith('"')) {
		const quoted = /^"(?:[^"\\]|\\[\s\S])*"/u.exec(rest);
		if (quoted === null) return null;
		try {
			return normalizeRelease(JSON.parse(quoted[0]));
		} catch {
			return null;
		}
	}
	return null;
}

/** 归档 / 松散文件的候选顺序：先归档（官方与大多数打包态），再松散/解包副本，最后目录形态。 */
function looseCandidates(resources) {
	const archive = join(resources, "app.asar");
	return [
		join(archive, DESKTOP_RUNTIME_FILE),
		join(archive, "dsh", DESKTOP_RUNTIME_FILE),
		join(resources, "app.asar.unpacked", DESKTOP_RUNTIME_FILE),
		join(resources, "app.asar.unpacked", "dsh", DESKTOP_RUNTIME_FILE),
		join(resources, DESKTOP_RUNTIME_FILE),
		join(resources, "dsh", DESKTOP_RUNTIME_FILE)
	];
}

/**
 * 只读解析一个桌面安装目录的 `resources` 下的桌面运行时描述符。
 * @param {string} resources `<安装目录>/resources`
 * @returns {null | { file: string, size: number, readBytes: number, release: object|null, error: string|null }}
 */
export function readResourcesRuntime(resources) {
	if (typeof resources !== "string" || resources === "") return null;
	const archive = join(resources, "app.asar");
	let failure = null;

	try {
		const entry = readArchiveRuntime(archive);
		if (entry !== null) {
			const release = releaseFromHead(entry.head);
			if (release !== null) return { file: entry.file, size: entry.size, readBytes: entry.readBytes, release, error: null };
			failure = {
				file: entry.file,
				size: entry.size,
				readBytes: entry.readBytes,
				release: null,
				error: "归档内 desktop-runtime.json 前部找不到可解析的 release 字段"
			};
		}
	} catch (error) {
		const code = error?.code ?? "";
		// 不是归档（目录 / 不存在）：继续试松散候选；其它错误记为候选失败证据
		if (!["ENOENT", "ENOTDIR", "EISDIR", "EACCES", "EPERM"].includes(code)) {
			failure = { file: archive, size: 0, readBytes: 0, release: null, error: `app.asar 归档无法解析：${error instanceof Error ? error.message : String(error)}` };
		}
	}

	for (const file of looseCandidates(resources)) {
		try {
			const entry = readLooseRuntime(file);
			if (entry === null) continue;
			const release = releaseFromHead(entry.head);
			if (release !== null) return { file: entry.file, size: entry.size, readBytes: entry.readBytes, release, error: null };
			failure ??= {
				file: entry.file,
				size: entry.size,
				readBytes: entry.readBytes,
				release: null,
				error: "文件前部找不到可解析的 release 字段"
			};
		} catch (error) {
			if (["ENOENT", "ENOTDIR", "EISDIR"].includes(error?.code ?? "")) continue;
			failure ??= { file, size: 0, readBytes: 0, release: null, error: `无法读取桌面运行时元数据：${error instanceof Error ? error.message : String(error)}` };
		}
	}
	return failure;
}
