/**
 * patch-inventory.mjs — T3：本地补丁清点 + 锚点命中计数 + 幂等重放计划（**只读**）。
 *
 * 背景（方案 §6.1，来源 `后续更新方案-1.1.1与1.2.md` §8.4 的 T3）：
 * drydock 真正"落进"目标 profile 的东西，是 `cordis.patch.yml` 里带归属标记的行
 * （`OWNER_MARKER` / `LEGACY_OWNER_MARKERS`）。宿主升级、官方恢复（F6：patch 改名
 * `cordis.patch.yml.bak-<ts>`、下次启动建空 patch）、或第三方改写 patch 之后，会出现三类故障：
 *
 *   1. **归属行丢失**：行被覆盖 / patch 被清空 → drydock 的配置整条消失；
 *   2. **锚点漂移**：行还在，但 id/name/内容/缩进变了 → 按锚点找不到原来的行；
 *   3. **重复行**：同一锚点命中 > 1 次 → 不知道该保留哪条、重放哪条。
 *
 * 本模块只回答"现在是什么、和基线差什么、建议怎么补"，**一行都不写**：
 *   - 所有函数都是纯函数 / 只读 IO（`fsx` 可注入），没有 write/rename/rm；
 *   - 写盘动作（备份、重建、自愈）属于 `lib/rescue-profile.mjs` 的救援路径（见 docs/补丁清点与升级.md）；
 *   - 失败路径给中文 `issues`，不抛异常。
 *
 * 与既有实现的分工（复用，不重造）：
 *   - `OWNER_MARKER` / `LEGACY_OWNER_MARKERS` / `PATCH_FILENAME` / `parseBackupTimestamp` /
 *     `stripBom` / `classifyRow` 全部复用 `lib/rescue-profile.mjs` 的同一份字面量与口径；
 *   - `classifyRow` 是「core / builtin / third-party」三分区（引擎视角），本模块的归属是
 *     「drydock / legacy / foreign / unknown」四态（所有权视角）。两个维度正交：行上额外带
 *     `partition` 字段保留三分区结论，`owner` 仍以**归属标记**为唯一权威。
 *
 * 锚点（anchor）口径：一条可重放的行用 `id:<id>|name:<name>` 标识；只有 id 或只有 name 时
 * 用对应的单段。命中计数按**行级精确相等**（不按子串），所以 `dsh-vision-router` 不会误命中
 * `dsh-vision-router-pro`（前缀陷阱已在 `countAnchorHits` 里按整值相等处理）。
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { isMap, isSeq, parseDocument } from "yaml";
import {
	LEGACY_OWNER_MARKERS,
	OWNER_MARKER,
	PATCH_FILENAME,
	classifyRow,
	parseBackupTimestamp,
	stripBom
} from "./rescue-profile.mjs";

/** 清点结果的 schema 标识（字段改名等于破坏机读契约）。 */
export const PATCH_INVENTORY_SCHEMA = "drydock-patch-inventory/1";
/** 重放计划的 schema 标识（不额外导出常量：方案 §6.2 只要求 PATCH_INVENTORY_SCHEMA 一个常量）。 */
const PATCH_REPLAY_SCHEMA = "drydock-patch-replay/1";

/** drydock 自己的写前备份：`cordis.patch.yml.rescue-bak-<timestamp>`（与 rescue-profile 同一约定）。 */
const BACKUP_RE = /^cordis\.patch\.yml\.rescue-bak-(.+)$/i;
/** 有资格被重放的归属态（legacy = 旧包名时期留下的行，仍然算我们的）。 */
const OWNED_OWNERS = new Set(["drydock", "legacy"]);
const NODE_FS = { existsSync, readFileSync, readdirSync };

//#region 基础工具（fs 可注入 / 行号 / 空清点）
function fsAdapter(fsx) {
	const f = { ...NODE_FS };
	if (fsx !== null && typeof fsx === "object") {
		for (const [key, value] of Object.entries(fsx)) if (typeof value === "function") f[key] = value;
	}
	return f;
}

/** 读文本文件（BOM 剥离并报告；失败给机器可读 code，不抛）。 */
function readText(f, path) {
	try {
		const raw = String(f.readFileSync(path, "utf8"));
		const { text, hadBom } = stripBom(raw);
		return { ok: true, text, raw, bomStripped: hadBom, bytes: Buffer.byteLength(raw, "utf8") };
	} catch (error) {
		return {
			ok: false,
			text: "",
			raw: "",
			bomStripped: false,
			bytes: 0,
			code: error?.code ?? null,
			message: error instanceof Error ? error.message : String(error)
		};
	}
}

function listDir(f, dir) {
	try { return f.readdirSync(dir); }
	catch { return []; }
}

/** offset（字符下标）之前出现过多少个换行 → 0-based 行号。 */
function lineIndexOf(text, offset) {
	const limit = Math.max(0, Math.min(offset, text.length));
	let line = 0;
	for (let i = 0; i < limit; i += 1) if (text.charCodeAt(i) === 10) line += 1;
	return line;
}

/**
 * 从 YAML 节点的 range 求行块：`lineStart` / `lineEnd` 为 **1-based** 行号，
 * `raw` 为整行切片的原文（含顶层 `- `，不含行前的归属注释 —— 标记单独在 `ownerMarker`）。
 * yaml 的 range[0] 指向 `- ` 之后的值起点，所以必须按**整行**取，不能按字节切。
 */
function rowBounds(text, node) {
	const range = Array.isArray(node?.range) ? node.range : null;
	if (range === null) return { lineStart: null, lineEnd: null, raw: null };
	const start = range[0];
	const end = Number.isFinite(range[2]) ? range[2] : (Number.isFinite(range[1]) ? range[1] : start);
	const lines = text.split(/\r?\n/);
	const startLine = lineIndexOf(text, start);
	let endLine = lineIndexOf(text, Math.max(start, end - 1));
	while (endLine > startLine && (lines[endLine] ?? "").trim() === "") endLine -= 1;
	return { lineStart: startLine + 1, lineEnd: endLine + 1, raw: lines.slice(startLine, endLine + 1).join("\n") };
}

/** 从节点上挂的注释里找归属标记（drydock > legacy > 无）。 */
function ownerFromComments(node) {
	const chunks = [];
	if (typeof node?.commentBefore === "string") chunks.push(node.commentBefore);
	if (typeof node?.comment === "string") chunks.push(node.comment);
	const comments = chunks.join("\n");
	if (comments.includes(OWNER_MARKER)) return { owner: "drydock", marker: OWNER_MARKER };
	for (const marker of LEGACY_OWNER_MARKERS) {
		if (comments.includes(marker)) return { owner: "legacy", marker };
	}
	return { owner: null, marker: null };
}

function emptySummary() {
	return { total: 0, own: 0, legacy: 0, foreign: 0, unknown: 0, disabled: 0 };
}

/** 行清点汇总：total 含全部行（含无法归属的块），foreign/unknown 单列。 */
function summariseRows(rows) {
	const summary = emptySummary();
	for (const row of rows) {
		summary.total += 1;
		if (row.owner === "drydock") summary.own += 1;
		else if (row.owner === "legacy") summary.legacy += 1;
		else if (row.owner === "foreign") summary.foreign += 1;
		else summary.unknown += 1;
		if (row.disabled === true) summary.disabled += 1;
	}
	return summary;
}
//#endregion

//#region 1) 解析 patch 文档（BOM 容忍 / 空 patch 合法 / 逐行归属）
/**
 * 解析 `cordis.patch.yml` 文本。
 *
 * @param {string} text patch 文本（可带 UTF-8 BOM）
 * @param {string[]} [ownPackageNames] drydock 自身包名（用于标 `self`，默认 ["dsh-drydock"]）
 * @returns {{
 *   ok: boolean,
 *   rows: Array<{
 *     index: number,
 *     kind: "row"|"block"|"scalar",
 *     id: string|null,
 *     name: string|null,
 *     disabled: boolean|null,
 *     owner: "drydock"|"legacy"|"foreign"|"unknown",
 *     ownerMarker: string|null,
 *     lineStart: number|null,
 *     lineEnd: number|null,
 *     raw: string|null,
 *     partition: "core"|"builtin"|"third-party"|null,
 *     self: boolean
 *   }>,
 *   errors: string[],
 *   raw: string,
 *   bomStripped: boolean,
 *   empty: boolean,
 *   lineCount: number
 * }}
 */
export function parsePatchDocument(text, ownPackageNames = ["dsh-drydock"]) {
	const input = typeof text === "string" ? text : "";
	const { text: stripped, hadBom } = stripBom(input);
	const lines = stripped === "" ? [] : stripped.split(/\r?\n/);
	const lineCount = stripped === "" ? 0 : lines.length - (stripped.endsWith("\n") ? 1 : 0);
	const result = {
		ok: true,
		rows: [],
		errors: [],
		raw: stripped,
		bomStripped: hadBom,
		empty: false,
		lineCount
	};
	const ownNames = new Set(
		(Array.isArray(ownPackageNames) ? ownPackageNames : []).filter((name) => typeof name === "string" && name !== "")
	);
	ownNames.add("dsh-drydock");

	if (stripped.trim() === "") {
		result.empty = true;
		return result;
	}
	let doc;
	try {
		doc = parseDocument(stripped);
	} catch (error) {
		result.ok = false;
		result.errors = [`YAML 解析异常：${error instanceof Error ? error.message : String(error)}`];
		return result;
	}
	if (doc.errors.length > 0) {
		result.ok = false;
		result.errors = doc.errors.map((error) => `YAML 解析失败：${error.message}`);
		return result;
	}
	if (doc.contents === null || doc.contents === undefined) {
		// 只有注释（含空白）的 patch 是合法形态：引擎按空 patch 处理
		result.empty = true;
		return result;
	}
	if (!isSeq(doc.contents)) {
		result.ok = false;
		result.errors = ["顶层不是 YAML 数组：`cordis.patch.yml` 必须是序列，否则引擎 boot 会失败。"];
		return result;
	}
	const items = Array.isArray(doc.contents.items) ? doc.contents.items : [];
	items.forEach((item, index) => {
		const bounds = rowBounds(stripped, item);
		const detected = ownerFromComments(item);
		if (!isMap(item)) {
			// 标量条目：无法归属、也无法锚定（例：`- null`）
			result.rows.push({
				index,
				kind: "scalar",
				id: null,
				name: null,
				disabled: null,
				owner: "unknown",
				ownerMarker: detected.marker,
				lineStart: bounds.lineStart,
				lineEnd: bounds.lineEnd,
				raw: bounds.raw,
				partition: null,
				self: false
			});
			return;
		}
		const idValue = item.get("id");
		const nameValue = item.get("name");
		const id = typeof idValue === "string" && idValue !== "" ? idValue : null;
		const name = typeof nameValue === "string" && nameValue !== "" ? nameValue : null;
		if (id === null && name === null) {
			// 没有 id/name 的块（典型：`- insert:` 补丁操作）——T3 只清点顶层行，块内条目需人工核对
			result.rows.push({
				index,
				kind: "block",
				id: null,
				name: null,
				disabled: null,
				owner: "unknown",
				ownerMarker: detected.marker,
				lineStart: bounds.lineStart,
				lineEnd: bounds.lineEnd,
				raw: bounds.raw,
				partition: null,
				self: false
			});
			return;
		}
		result.rows.push({
			index,
			kind: "row",
			id,
			name,
			disabled: item.get("disabled") === true,
			owner: detected.owner ?? "foreign",
			ownerMarker: detected.marker,
			lineStart: bounds.lineStart,
			lineEnd: bounds.lineEnd,
			raw: bounds.raw,
			// classifyRow 是引擎视角的三分区；放在行上留档，归属判定仍只看标记（见文件头）
			partition: classifyRow({ id, name }),
			self: (name !== null && ownNames.has(name)) || (id !== null && ownNames.has(id))
		});
	});
	return result;
}
//#endregion

//#region 2) profile 清点（当前 patch + .rescue-bak-* 备份）
/**
 * 清点一个 profile 的本地补丁。
 *
 * @param {object} [options]
 * @param {string} options.profileDir 目标 profile 绝对目录（必填）
 * @param {object|null} [options.fsx] 注入 fs（测试用；默认 node:fs 的只读三件套）
 * @param {string[]} [options.ownPackageNames] drydock 自身包名（默认 ["dsh-drydock"]）
 * @returns {{
 *   ok: boolean,
 *   schema: string,
 *   file: string|null,
 *   rows: Array<object>,
 *   summary: {total:number, own:number, legacy:number, foreign:number, unknown:number, disabled:number},
 *   backups: Array<object>,
 *   issues: Array<{code:string, message:string}>,
 *   bomStripped: boolean
 * }}
 */
export function inventoryPatches({ profileDir, fsx = null, ownPackageNames = ["dsh-drydock"] } = {}) {
	const f = fsAdapter(fsx);
	const issues = [];
	const inventory = {
		ok: false,
		schema: PATCH_INVENTORY_SCHEMA,
		file: null,
		rows: [],
		summary: emptySummary(),
		backups: [],
		issues,
		bomStripped: false
	};
	if (typeof profileDir !== "string" || profileDir.trim() === "") {
		issues.push({ code: "missing-profile-dir", message: "缺少 profileDir（目标 profile 目录），无法清点补丁。" });
		return inventory;
	}
	const dir = resolve(profileDir.trim());
	const file = join(dir, PATCH_FILENAME);
	inventory.file = file;
	if (!f.existsSync(dir)) {
		issues.push({ code: "profile-dir-missing", message: `profile 目录不存在：${dir}。请检查 --profile 或 DSH_HOME。` });
		return inventory;
	}

	let ok = true;
	if (!f.existsSync(file)) {
		issues.push({
			code: "patch-missing",
			message: `profile 里没有 ${PATCH_FILENAME}（首次启动会是空 patch）：当前没有 drydock 归属行可清点。`
		});
	} else {
		const read = readText(f, file);
		if (!read.ok) {
			ok = false;
			issues.push({
				code: "patch-unreadable",
				message: `读取 ${PATCH_FILENAME} 失败（${read.code ?? "未知错误"}：${read.message}）。请检查文件权限或路径是否指向目录。`
			});
		} else {
			inventory.bomStripped = read.bomStripped;
			if (read.bomStripped) {
				issues.push({
					code: "patch-bom",
					message: `${PATCH_FILENAME} 带 UTF-8 BOM，已剥离后解析；引擎重写或 drydock 写回时应保持无 BOM。`
				});
			}
			const parsed = parsePatchDocument(read.text, ownPackageNames);
			inventory.bomStripped = inventory.bomStripped || parsed.bomStripped;
			if (!parsed.ok) {
				ok = false;
				for (const error of parsed.errors) issues.push({ code: "patch-parse-error", message: error });
			} else {
				inventory.rows = parsed.rows;
				inventory.summary = summariseRows(parsed.rows);
				for (const row of parsed.rows) {
					const raw = typeof row.raw === "string" ? row.raw : "";
					if (row.kind === "block" && /\b(id|name)\s*:/.test(raw)) {
						issues.push({
							code: "nested-block-rows",
							message: `第 ${row.lineStart ?? "?"} 行是没有 id/name 的块（可能是 insert 补丁操作），里面还有 id/name 条目；T3 只清点顶层行，块内条目不参与锚点与重放，需人工核对。`
						});
					}
					if (row.kind === "scalar") {
						issues.push({
							code: "non-map-row",
							message: `第 ${row.lineStart ?? "?"} 行的条目不是映射（不是 \`- id: ...\` 形态），引擎可能忽略或报错；已计入 unknown，不参与重放。`
						});
					}
					if (row.self === true && row.owner === "foreign") {
						issues.push({
							code: "self-row-unmarked",
							message: `第 ${row.lineStart ?? "?"} 行是 drydock 自身包（${row.name ?? row.id}）的配置，但没有归属标记：可能被外力改写，建议人工确认是否加回标记。`
						});
					}
				}
			}
		}
	}

	// ---- 备份清点：只认 drydock 自己的写前备份 `.rescue-bak-*`
	// 官方恢复备份 `cordis.patch.yml.bak-*` 属于救援路径（rescue-profile 的 detectOfficialRecoveryTraces），这里不抢。
	const backups = [];
	for (const name of listDir(f, dir)) {
		const match = BACKUP_RE.exec(name);
		if (match === null) continue;
		const stamp = match[1];
		const time = parseBackupTimestamp(stamp);
		const path = join(dir, name);
		const item = {
			path,
			name,
			stamp,
			stampIso: time.iso,
			stampValue: time.value,
			bytes: null,
			lines: 0,
			bomStripped: false,
			ok: false,
			rows: [],
			summary: emptySummary(),
			errors: []
		};
		const read = readText(f, path);
		if (!read.ok) {
			item.errors = [`读取失败（${read.code ?? "未知错误"}：${read.message}）`];
			issues.push({
				code: "backup-unreadable",
				message: `备份 ${name} 读取失败（${read.code ?? "未知错误"}：${read.message}），已跳过行清点；文件仍在，可人工打开检查。`
			});
		} else {
			item.bytes = read.bytes;
			item.bomStripped = read.bomStripped;
			item.lines = read.text === "" ? 0 : read.text.split(/\r?\n/).length - (read.text.endsWith("\n") ? 1 : 0);
			const parsed = parsePatchDocument(read.text, ownPackageNames);
			if (!parsed.ok) {
				item.errors = parsed.errors;
				issues.push({
					code: "backup-parse-error",
					message: `备份 ${name} 无法解析为 patch（${parsed.errors[0] ?? "未知原因"}），已跳过行清点；文件仍在，可人工打开检查。`
				});
			} else {
				item.ok = true;
				item.rows = parsed.rows;
				item.summary = summariseRows(parsed.rows);
			}
		}
		backups.push(item);
	}
	backups.sort((left, right) => {
		const a = Number.isFinite(left.stampValue) ? left.stampValue : -1;
		const b = Number.isFinite(right.stampValue) ? right.stampValue : -1;
		if (a !== b) return b - a;
		return left.name < right.name ? 1 : -1;
	});
	inventory.backups = backups;
	inventory.ok = ok;
	return inventory;
}
//#endregion

//#region 3) 锚点与命中计数
function anchorPartsOf(row) {
	const parts = [];
	if (typeof row?.id === "string" && row.id !== "") parts.push({ kind: "id", value: row.id });
	if (typeof row?.name === "string" && row.name !== "") parts.push({ kind: "name", value: row.name });
	return parts;
}

function anchorOf(row) {
	const parts = anchorPartsOf(row);
	if (parts.length === 0) return null;
	return parts.map((part) => `${part.kind}:${part.value}`).join("|");
}

/** 解析锚点字符串 `id:<id>|name:<name>`（纯函数；非法返回空数组）。 */
function parseAnchor(anchor) {
	if (typeof anchor !== "string" || anchor.trim() === "") return [];
	const parts = [];
	for (const chunk of anchor.split("|")) {
		const index = chunk.indexOf(":");
		if (index <= 0) continue;
		const kind = chunk.slice(0, index);
		const value = chunk.slice(index + 1);
		if ((kind === "id" || kind === "name") && value !== "") parts.push({ kind, value });
	}
	return parts;
}

/** 一行是否满足锚点的**全部**段（整值相等，绝不做子串匹配 → 无前缀陷阱）。 */
function rowMatchesParts(row, parts) {
	if (row?.kind !== "row") return false;
	return parts.length > 0 && parts.every((part) => (part.kind === "id" ? row.id === part.value : row.name === part.value));
}

/**
 * 锚点文本在 patch 文本里的命中次数（**行级整值相等**）。
 *
 * `anchor` 形如 `id:drydock|name:dsh-drydock`；只有部分段命中时算 0（那是漂移，需要人工）。
 * 文本为空 / 非法 / 无法解析 → 0；块（insert）与标量条目不计（与清点口径一致）。
 */
export function countAnchorHits(text, anchor) {
	if (typeof text !== "string" || text === "") return 0;
	const parts = parseAnchor(anchor);
	if (parts.length === 0) return 0;
	const parsed = parsePatchDocument(text);
	if (!parsed.ok) return 0;
	return parsed.rows.filter((row) => rowMatchesParts(row, parts)).length;
}

/**
 * 给每一行算锚点与命中数。
 *
 * @param {Array<object>} rows 行数组（清点结果的行）
 * @param {string|null} [text] 可选：patch 全文。给了就按文本计数（能发现缺失/重复）；
 *                             不给就只在传入的行集合内计数（重复行 = hits 2）。
 * @returns {Array<{row:object, anchor:string|null, hits:number, matched:boolean, parts:Array<{kind:string,value:string}>, withinRows:number}>}
 */
export function anchorsFor(rows, text = null) {
	const list = Array.isArray(rows) ? rows : [];
	const within = new Map();
	const prepared = list.map((row) => {
		const anchor = anchorOf(row);
		if (anchor !== null) within.set(anchor, (within.get(anchor) ?? 0) + 1);
		return { row, anchor, parts: anchor === null ? [] : parseAnchor(anchor) };
	});
	const useText = typeof text === "string";
	return prepared.map(({ row, anchor, parts }) => {
		if (anchor === null) return { row, anchor: null, hits: 0, matched: false, parts: [], withinRows: 0 };
		const withinRows = within.get(anchor) ?? 0;
		const hits = useText ? countAnchorHits(text, anchor) : withinRows;
		return { row, anchor, hits, matched: hits > 0, parts, withinRows };
	});
}
//#endregion

//#region 4) 重放计划（只提示，绝不写）
function yamlScalar(value) {
	return JSON.stringify(String(value));
}

/**
 * 把一行的重放片段写成**可读 YAML**：优先用基线里保存的 `raw`（能保住 config 块），
 * `raw` 缺失时退化成最小行（id/name/disabled）。片段不带缩进，调用方自行排版。
 */
function suggestedYamlFor(row) {
	const raw = typeof row?.raw === "string" ? row.raw.replace(/\r\n/g, "\n").trimEnd() : "";
	let body = raw;
	if (body === "") {
		const lines = [];
		if (typeof row?.id === "string" && row.id !== "") lines.push(`- id: ${yamlScalar(row.id)}`);
		if (typeof row?.name === "string" && row.name !== "") {
			lines.push(`${lines.length === 0 ? "- " : "  "}name: ${yamlScalar(row.name)}`);
		}
		lines.push(`  disabled: ${row?.disabled === true ? "true" : "false"}`);
		body = lines.join("\n");
	}
	// yaml 的 range 不含行首的 "- "，但按整行切片后 raw 已带它；这里只做防御性补齐（flow 块除外）
	if (!/^\s*-\s/.test(body) && !/^[[{]/.test(body)) body = `- ${body.replace(/^\s+/, "")}`;
	const hasMarker = body.includes(OWNER_MARKER) || LEGACY_OWNER_MARKERS.some((marker) => body.includes(marker));
	return `${hasMarker ? "" : `# ${OWNER_MARKER}\n`}${body}\n`;
}

function keepReason(row) {
	if (row?.owner === "legacy") {
		return `当前行仍在，但仍是旧归属标记（legacy：${row.ownerMarker}）；drydock 仍认得它，建议改写成当前标记（这次不自动改）。`;
	}
	return `当前行仍在（${row?.disabled === true ? "停用" : "启用"}），无需重放。`;
}

function normaliseBaselineRow(row) {
	return {
		...row,
		id: typeof row.id === "string" && row.id !== "" ? row.id : null,
		name: typeof row.name === "string" && row.name !== "" ? row.name : null,
		disabled: row.disabled === true,
		owner: row.owner === "legacy" ? "legacy" : "drydock",
		kind: row.kind ?? "row"
	};
}

/** 基线归一化：接受清点对象、CLI `--json` 信封（.inventory），或直接 `{rows}`。 */
function normaliseBaseline(baseline) {
	if (baseline === null || baseline === undefined) {
		return { provided: false, usable: false, rows: [], message: "未提供基线：只输出当前清点与异常行。" };
	}
	if (typeof baseline !== "object" || Array.isArray(baseline)) {
		return { provided: true, usable: false, rows: [], message: "基线不是对象：应为清点 JSON 或命令行 --json 的输出。" };
	}
	const container = baseline.inventory !== null && typeof baseline.inventory === "object" ? baseline.inventory : baseline;
	const sourceRows = Array.isArray(container.rows) ? container.rows : (Array.isArray(baseline.rows) ? baseline.rows : null);
	if (sourceRows === null) {
		return { provided: true, usable: false, rows: [], message: "基线里找不到 rows 数组：应为清点 JSON 或命令行 --json 的输出。" };
	}
	const rows = [];
	for (const row of sourceRows) {
		if (row === null || typeof row !== "object") continue;
		// 基线里如果有 foreign/unknown 行，不是"本地补丁"，跳过；没有 owner 的行按归属行处理（手写基线）
		if (typeof row.owner === "string" && row.owner !== "" && !OWNED_OWNERS.has(row.owner)) continue;
		rows.push(normaliseBaselineRow(row));
	}
	return { provided: true, usable: true, rows, message: `基线共 ${rows.length} 条归属行。` };
}

function currentOwnedRows(inventory) {
	const rows = Array.isArray(inventory?.rows) ? inventory.rows : [];
	return rows.filter((row) => row?.kind === "row" && OWNED_OWNERS.has(row.owner));
}

/**
 * 当前清点里的"异常行"（与基线无关）：块内条目、无标记的自身行、归属行重复。
 * 这些都必须进人工清单 —— 只提示，不猜。
 */
function anomalyEntries(inventory, { skipAnchors = new Set() } = {}) {
	const entries = [];
	const rows = Array.isArray(inventory?.rows) ? inventory.rows : [];
	for (const row of rows) {
		if (row?.kind !== "row") {
			const raw = typeof row?.raw === "string" ? row.raw : "";
			if (/\b(id|name)\s*:/.test(raw)) {
				entries.push({
					action: "manual",
					row,
					reason: `第 ${row.lineStart ?? "?"} 行是没有 id/name 的块（可能是 insert 补丁操作），里面有 id/name 条目；T3 只清点顶层行，无法安全重放，请人工核对。`,
					suggestedYaml: null
				});
			}
			continue;
		}
		if (row.self === true && row.owner === "foreign") {
			entries.push({
				action: "manual",
				row,
				reason: `drydock 自身包（${row.name ?? row.id}）的配置行没有归属标记：可能被外力改写，drydock 不再把它当自己的行；请人工确认是否加回标记。`,
				suggestedYaml: suggestedYamlFor(row)
			});
		}
	}
	const owned = rows.filter((row) => row?.kind === "row" && OWNED_OWNERS.has(row.owner));
	const seen = new Set();
	for (const item of anchorsFor(owned)) {
		if (item.anchor === null || item.hits <= 1 || seen.has(item.anchor) || skipAnchors.has(item.anchor)) continue;
		seen.add(item.anchor);
		entries.push({
			action: "manual",
			row: item.row,
			reason: `重复行：锚点 ${item.anchor} 在 patch 里出现 ${item.hits} 次，无法判断应保留/重放哪一条（只提示，不改写）。`,
			suggestedYaml: suggestedYamlFor(item.row)
		});
	}
	return entries;
}

/**
 * 重放计划（**纯建议**）。
 *
 * - 无基线：给出当前清点（keep）+ 异常行（manual），不产生 reapply；
 * - 有基线：逐条对比基线归属行与当前 patch：
 *   · 当前仍在且归属未丢 → keep（开关状态变化只在 reason 里说明）；
 *   · 归属标记被抹掉 / 锚点只命中一部分 / 同一锚点重复 → manual；
 *   · 完整缺失 → reapply（附可读 `suggestedYaml`）。
 *
 * 返回结构里的 `idempotent` 恒为 true：本函数不写盘，同一输入的输出逐字节相同。
 *
 * @param {object} [options]
 * @param {object} options.inventory inventoryPatches 的返回值
 * @param {object|null} [options.baseline] 历史清点（清点对象 / CLI --json 信封 / {rows}）
 * @returns {{
 *   schema: string,
 *   plan: Array<{action:"keep"|"reapply"|"manual", row:object, reason:string, suggestedYaml?:string}>,
 *   manual: Array<{row:object, reason:string, suggestedYaml:string|null}>,
 *   summary: {keep:number, reapply:number, manual:number},
 *   idempotent: true,
 *   baseline: {provided:boolean, usable:boolean, message:string},
 *   issues: Array<{code:string, message:string}>
 * }}
 */
export function planReplay({ inventory, baseline } = {}) {
	const inv = inventory !== null && typeof inventory === "object" ? inventory : { rows: [] };
	const base = normaliseBaseline(baseline);
	const currentRows = currentOwnedRows(inv);
	// 匹配范围用"全部顶层行"：归属标记被抹掉的行仍是同一条 patch 行，必须能被发现（foreign 也要看）
	const allRowKind = (Array.isArray(inv.rows) ? inv.rows : []).filter((row) => row?.kind === "row");
	const issues = [];
	const plan = [];

	if (!base.usable) {
		if (base.provided) {
			issues.push({ code: "baseline-unusable", message: `基线不可用：${base.message}` });
			return {
				schema: PATCH_REPLAY_SCHEMA,
				plan: [],
				manual: [],
				summary: { keep: 0, reapply: 0, manual: 0 },
				idempotent: true,
				baseline: { provided: true, usable: false, message: base.message },
				issues
			};
		}
		for (const row of currentRows) {
			plan.push({ action: "keep", row, reason: keepReason(row) });
		}
		plan.push(...anomalyEntries(inv));
	} else {
		const matchedCurrentRows = new Set();
		const baselineAnchors = new Set();

		for (const baseRow of base.rows) {
			const parts = anchorPartsOf(baseRow);
			const anchor = anchorOf(baseRow);
			if (parts.length === 0) {
				plan.push({
					action: "manual",
					row: baseRow,
					reason: "基线行既没有 id 也没有 name，无法生成锚点；请人工对照备份补回。",
					suggestedYaml: suggestedYamlFor(baseRow)
				});
				continue;
			}
			if (anchor !== null) baselineAnchors.add(anchor);

			const matches = allRowKind.filter((row) => rowMatchesParts(row, parts));
			if (matches.length > 1) {
				for (const row of matches) matchedCurrentRows.add(row);
				plan.push({
					action: "manual",
					row: baseRow,
					reason: `重复行：锚点 ${anchor} 在当前 patch 里命中 ${matches.length} 次，无法判断应保留哪一条（只提示，不改写）。`,
					suggestedYaml: suggestedYamlFor(baseRow)
				});
				continue;
			}
			if (matches.length === 1) {
				const matched = matches[0];
				matchedCurrentRows.add(matched);
				if (matched.owner === "foreign") {
					plan.push({
						action: "manual",
						row: matched,
						reason: `归属标记丢失：行（${anchor}）还在，但归属标记已被抹掉（或改成了别的标记），drydock 不再把它当自己的行；请人工确认是否加回标记。`,
						suggestedYaml: suggestedYamlFor(baseRow)
					});
				} else if (baseRow.disabled !== matched.disabled) {
					plan.push({
						action: "keep",
						row: matched,
						reason: `当前行仍在，但开关状态从「${baseRow.disabled ? "停用" : "启用"}」变成「${matched.disabled ? "停用" : "启用"}」；这是状态变化，不是丢失，无需重放。`
					});
				} else {
					plan.push({ action: "keep", row: matched, reason: keepReason(matched) });
				}
				continue;
			}
			// 完全没命中：再看是否"只命中一部分"（锚点漂移）
			const partial = allRowKind.filter((row) => parts.some((part) => (part.kind === "id" ? row.id === part.value : row.name === part.value)));
			if (parts.length > 1 && partial.length > 0) {
				// 漂移的那几行已经由这条基线行认领，不能再被当成"基线里没有的新行"重复 keep
				for (const row of partial) matchedCurrentRows.add(row);
				plan.push({
					action: "manual",
					row: baseRow,
					reason: `锚点漂移：锚点 ${anchor} 在当前 patch 里只命中一部分（id/name 只对一个），内容或键很可能被改写；无法安全重放，请人工核对后补回。`,
					suggestedYaml: suggestedYamlFor(baseRow)
				});
			} else {
				plan.push({
					action: "reapply",
					row: baseRow,
					reason: `归属行丢失：升级后当前 patch 里找不到锚点 ${anchor}；下面给出建议片段（**不会自动写入**，请人工确认后粘贴）。`,
					suggestedYaml: suggestedYamlFor(baseRow)
				});
			}
		}

		// 当前有、基线没有的归属行：记录为 keep（新增/人工行），不当作丢失
		for (const row of currentRows) {
			if (matchedCurrentRows.has(row)) continue;
			plan.push({
				action: "keep",
				row,
				reason: `当前存在（基线里没有对应锚点，可能是升级后新增或人工加的行），无需重放。`
			});
		}
		plan.push(...anomalyEntries(inv, { skipAnchors: baselineAnchors }));
	}

	const summary = { keep: 0, reapply: 0, manual: 0 };
	for (const entry of plan) summary[entry.action] += 1;
	const manual = plan
		.filter((entry) => entry.action === "manual")
		.map((entry) => ({ row: entry.row, reason: entry.reason, suggestedYaml: entry.suggestedYaml ?? null }));
	return {
		schema: PATCH_REPLAY_SCHEMA,
		plan,
		manual,
		summary,
		idempotent: true,
		baseline: { provided: base.provided, usable: base.usable, message: base.message },
		issues
	};
}

/** 规范化 JSON：键排序、数组保序（只为稳定摘要）。 */
function canonicalJson(value) {
	if (value === null || typeof value !== "object") {
		if (typeof value === "number" && !Number.isFinite(value)) return "null";
		return JSON.stringify(value) ?? "null";
	}
	if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
	const keys = Object.keys(value).sort();
	const parts = [];
	for (const key of keys) {
		const item = value[key];
		if (item === undefined) continue;
		parts.push(`${JSON.stringify(key)}:${canonicalJson(item)}`);
	}
	return `{${parts.join(",")}}`;
}

/**
 * 稳定摘要（sha256 hex）：同一 plan 两次调用逐字符相同，供幂等断言与"升级前后是否同一份计划"。
 * 只摘要 plan 本身（含顺序），不含时间戳等易变字段 → 输入不变则摘要不变。
 */
export function replayDigest(plan) {
	const text = canonicalJson(plan ?? null);
	return createHash("sha256").update(text, "utf8").digest("hex");
}
//#endregion
