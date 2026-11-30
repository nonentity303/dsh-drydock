/**
 * matrix.mjs — 证据汇总矩阵（`matrix-v1.json`）的聚合与落盘（T4）。
 *
 * 职责很窄：
 *   - `aggregateMatrix`：把多份证据汇总成条目，**跳过已过期**并计数 `skippedExpired`，排序稳定；
 *   - `writeMatrix`：原子写（tmp + rename）；
 *   - `matrixUpToDate`：判断磁盘上的矩阵是否与期望内容逐字节一致（给 `--check` 用）。
 *
 * 口径：
 *   - 过期判定复用 `lib/evidence.mjs` 的 `isExpired`（30 天默认、`now >= expiresAt`）；
 *   - 证据里缺必填字段时**明确报错**（中文、带第几项），不静默丢掉一条证据；
 *   - 条目里的 `evidencePath` 一律是相对路径（`defaultEvidencePath` 兜底），不写绝对路径/家目录。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DEFAULT_TTL_DAYS, MATRIX_SCHEMA } from "./evidence-schema.mjs";
import { defaultEvidencePath, isExpired, validateEvidence } from "./evidence.mjs";

/** 剥 BOM（读证据文件用，与 lib/envprobe.mjs 同口径）。 */
function stripBom(text) {
	const value = String(text ?? "");
	return value.charCodeAt(0) === 0xfeff ? value.slice(1) : value;
}

/** 归一化 fs 依赖（注入的 fsx 只提供需要的函数即可）。 */
function resolveFsx(fsx) {
	if (fsx !== null && typeof fsx === "object") {
		return {
			existsSync: typeof fsx.existsSync === "function" ? fsx.existsSync.bind(fsx) : existsSync,
			readFileSync: typeof fsx.readFileSync === "function" ? fsx.readFileSync.bind(fsx) : readFileSync,
			readdirSync: typeof fsx.readdirSync === "function" ? fsx.readdirSync.bind(fsx) : readdirSync,
			mkdirSync: typeof fsx.mkdirSync === "function" ? fsx.mkdirSync.bind(fsx) : mkdirSync,
			writeFileSync: typeof fsx.writeFileSync === "function" ? fsx.writeFileSync.bind(fsx) : writeFileSync,
			renameSync: typeof fsx.renameSync === "function" ? fsx.renameSync.bind(fsx) : renameSync,
			rmSync: typeof fsx.rmSync === "function" ? fsx.rmSync.bind(fsx) : rmSync
		};
	}
	return { existsSync, readFileSync, readdirSync, mkdirSync, writeFileSync, renameSync, rmSync };
}

/** 稳定比较：字符串比较（不依赖 locale，避免机器差异）。 */
function cmp(a, b) {
	if (a === b) return 0;
	return a < b ? -1 : 1;
}

/**
 * 条目排序：插件名 -> 插件版本 -> 宿主形态 -> 宿主版本 -> 实测时间（新的在前）-> 证据路径。
 * 最后一级是路径（基本唯一），保证同输入任何时候输出顺序一致。
 */
function compareEntries(a, b) {
	return (
		cmp(a.plugin.name, b.plugin.name) ||
		cmp(a.plugin.version, b.plugin.version) ||
		cmp(a.host.form, b.host.form) ||
		cmp(a.host.version ?? "", b.host.version ?? "") ||
		cmp(b.testedAt, a.testedAt) ||
		cmp(a.evidencePath, b.evidencePath)
	);
}

/** 校验一条证据够不够格进矩阵；不够就抛中文错误（带第几项 + 缺什么）。 */
function assertUsableEvidence(evidence, index) {
	const label = `第 ${index + 1} 项证据`;
	if (evidence === null || typeof evidence !== "object" || Array.isArray(evidence)) {
		throw new Error(`aggregateMatrix 失败：${label} 不是对象`);
	}
	const missing = [];
	if (typeof evidence.plugin?.name !== "string" || evidence.plugin.name === "") missing.push("plugin.name");
	if (typeof evidence.plugin?.version !== "string" || evidence.plugin.version === "") missing.push("plugin.version");
	if (typeof evidence.host?.form !== "string" || evidence.host.form === "") missing.push("host.form");
	if (!["pass", "warn", "fail"].includes(evidence.verdict)) missing.push("verdict（pass/warn/fail）");
	if (typeof evidence.testedAt !== "string" || evidence.testedAt === "") missing.push("testedAt");
	if (typeof evidence.expiresAt !== "string" || evidence.expiresAt === "") missing.push("expiresAt");
	if (typeof evidence.evidenceHash !== "string" || evidence.evidenceHash === "") missing.push("evidenceHash");
	if (missing.length > 0) throw new Error(`aggregateMatrix 失败：${label} 字段不完整（缺 ${missing.join("、")}）`);
}

/**
 * 汇总矩阵。
 *
 * @param {{
 *   evidenceList?: Array<object | {evidence: object, path?: string}>,
 *   now?: Date, tool?: {name: string, version: string}, ttlDays?: number
 * }} [options]
 * @returns {object} 符合 `matrix-v1.json` 的矩阵对象
 */
export function aggregateMatrix({ evidenceList = [], now = new Date(), tool = null, ttlDays = DEFAULT_TTL_DAYS } = {}) {
	const nowDate = now instanceof Date ? now : new Date(now);
	if (!Number.isFinite(nowDate.getTime())) throw new Error("aggregateMatrix 失败：now 不是合法时间");
	if (!Array.isArray(evidenceList)) throw new Error("aggregateMatrix 失败：evidenceList 必须是数组");

	const entries = [];
	let skippedExpired = 0;
	evidenceList.forEach((item, index) => {
		const wrapped = item !== null && typeof item === "object" && item.evidence !== void 0;
		const evidence = wrapped ? item.evidence : item;
		assertUsableEvidence(evidence, index);
		if (isExpired(evidence, { now: nowDate, ttlDays })) {
			skippedExpired += 1;
			return;
		}
		const explicitPath = wrapped && typeof item.path === "string" && item.path !== "" ? item.path : null;
		// plugin.spec 缺失时写 "unknown"（占位、不编造）；正常路径下证据已经过 validateEvidence。
		entries.push({
			host: {
				form: evidence.host.form,
				version: evidence.host.version ?? null,
				kernel: evidence.host.kernel ?? null,
				shell: evidence.host.shell ?? null
			},
			plugin: {
				name: evidence.plugin.name,
				version: evidence.plugin.version,
				spec: typeof evidence.plugin.spec === "string" && evidence.plugin.spec !== "" ? evidence.plugin.spec : "unknown",
				tarballSha512: typeof evidence.plugin.tarballSha512 === "string" ? evidence.plugin.tarballSha512 : null
			},
			verdict: evidence.verdict,
			testedAt: evidence.testedAt,
			expiresAt: evidence.expiresAt,
			evidencePath: explicitPath ?? defaultEvidencePath(evidence),
			evidenceHash: evidence.evidenceHash
		});
	});
	entries.sort(compareEntries);

	return {
		schema: MATRIX_SCHEMA,
		generatedAt: nowDate.toISOString(),
		tool: tool ?? { name: "dsh-drydock", version: "unknown" },
		entries,
		skippedExpired
	};
}

/** 矩阵的稳定文本（2 空格缩进 + 末尾换行）。`writeMatrix` 与 `matrixUpToDate` 共用同一口径。 */
export function serializeMatrix(matrix) {
	return `${JSON.stringify(matrix, null, 2)}\n`;
}

/**
 * 原子写矩阵（tmp + rename）；目录会自动创建。
 * @param {{file: string, matrix: object, fsx?: object}} options
 * @returns {{ok: boolean, file: string, bytes: number, code: string|null, message: string}}
 */
export function writeMatrix({ file, matrix, fsx = null } = {}) {
	if (typeof file !== "string" || file === "") {
		return { ok: false, file: "", bytes: 0, code: "matrix-file-missing", message: "writeMatrix 失败：没有给矩阵输出路径（file）" };
	}
	if (matrix === null || typeof matrix !== "object" || Array.isArray(matrix)) {
		return { ok: false, file, bytes: 0, code: "matrix-invalid", message: "writeMatrix 失败：matrix 必须是对象（aggregateMatrix 的返回值）" };
	}
	const f = resolveFsx(fsx);
	const path = resolve(file);
	const text = serializeMatrix(matrix);
	const tmp = `${path}.tmp-${process.pid}`;
	try {
		f.mkdirSync(dirname(path), { recursive: true });
		f.writeFileSync(tmp, text, "utf8");
		f.renameSync(tmp, path);
		return { ok: true, file: path, bytes: Buffer.byteLength(text, "utf8"), code: null, message: `矩阵已写入：${path}（${text.split("\n").length - 1} 行）` };
	} catch (error) {
		try {
			f.rmSync(tmp, { force: true });
		} catch {
			/* 清理失败不影响主结论 */
		}
		return {
			ok: false,
			file: path,
			bytes: 0,
			code: "matrix-write-failed",
			message: `矩阵写入失败：${path}（${error instanceof Error ? error.message : String(error)}）`
		};
	}
}

/**
 * 磁盘矩阵是否与期望内容逐字节一致（BOM 容忍）。
 * @param {{file: string, matrix: object, fsx?: object}} options
 * @returns {{ok: boolean, upToDate: boolean, code: string|null, message: string}}
 */
export function matrixUpToDate({ file, matrix, fsx = null } = {}) {
	if (typeof file !== "string" || file === "") {
		return { ok: false, upToDate: false, code: "matrix-file-missing", message: "matrixUpToDate 失败：没有给矩阵文件路径（file）" };
	}
	if (matrix === null || typeof matrix !== "object" || Array.isArray(matrix)) {
		return { ok: false, upToDate: false, code: "matrix-invalid", message: "matrixUpToDate 失败：matrix 必须是对象" };
	}
	const f = resolveFsx(fsx);
	const path = resolve(file);
	if (!f.existsSync(path)) {
		return { ok: true, upToDate: false, code: "matrix-missing", message: `矩阵文件不存在：${path}（视为陈旧，需要 --write 重新生成）` };
	}
	let raw;
	try {
		raw = String(f.readFileSync(path, "utf8"));
	} catch (error) {
		return {
			ok: false,
			upToDate: false,
			code: "matrix-unreadable",
			message: `矩阵文件无法读取：${path}（${error instanceof Error ? error.message : String(error)}）`
		};
	}
	if (raw.replace(/^\uFEFF/, "") === serializeMatrix(matrix)) {
		return { ok: true, upToDate: true, code: null, message: `矩阵文件与期望内容一致：${path}` };
	}
	return { ok: true, upToDate: false, code: "matrix-stale", message: `矩阵文件与期望内容不一致：${path}（证据有更新或文件被手改，需要 --write 重新生成）` };
}

/**
 * 读证据目录（`<dir>/*.json`，跳过点文件与非 .json）：逐份解析 + `validateEvidence` 严格自校。
 *
 * 返回**可用**证据与**问题**两栏：矩阵 CLI 把问题当错误（数据坏了不能静默汇总），
 * 徽章 CLI 可以只告警并跳过坏文件（挑不到就用中文说明为什么挑不到）。
 *
 * `exclude`：要跳过的绝对路径（矩阵自己写出来的 `matrix.json` 若落在证据目录里，不能被当成证据）。
 *
 * @param {{dir: string, fsx?: object, exclude?: string[]|string|null}} options
 * @returns {{ok: boolean, dir: string, files: Array<{file: string, evidence: object}>, issues: Array<{file: string, code: string, message: string}>, code: string|null, message: string}}
 */
export function readEvidenceDir({ dir, fsx = null, exclude = null } = {}) {
	const f = resolveFsx(fsx);
	const targetDir = resolve(String(dir ?? ""));
	const excluded = new Set(
		(Array.isArray(exclude) ? exclude : exclude === null || exclude === void 0 ? [] : [exclude])
			.filter((entry) => typeof entry === "string" && entry.trim() !== "")
			.map((entry) => resolve(entry).toLowerCase())
	);
	let entries;
	try {
		entries = f.readdirSync(targetDir, { withFileTypes: true });
	} catch (error) {
		const missing = error?.code === "ENOENT";
		return {
			ok: false,
			dir: targetDir,
			files: [],
			issues: [],
			code: missing ? "evidence-dir-missing" : "evidence-dir-unreadable",
			message: missing
				? `证据目录不存在：${targetDir}（先跑 bin/drydock-verify.mjs 产出证据，或用 --evidence-dir 指定目录）`
				: `证据目录读不动：${targetDir}（${error?.code ?? "读取失败"}）`
		};
	}
	const names = entries
		.filter((entry) => entry.isFile() && entry.name.endsWith(".json") && entry.name.startsWith(".") === false)
		.map((entry) => entry.name)
		.filter((name) => excluded.has(resolve(join(targetDir, name)).toLowerCase()) === false)
		.sort();
	const files = [];
	const issues = [];
	for (const name of names) {
		const file = join(targetDir, name);
		let parsed;
		try {
			parsed = JSON.parse(stripBom(f.readFileSync(file, "utf8")));
		} catch (error) {
			issues.push({ file, code: "evidence-invalid-json", message: `证据不是合法 JSON：${name}（${error instanceof Error ? error.message : String(error)}）` });
			continue;
		}
		const checked = validateEvidence(parsed);
		if (checked.ok !== true) {
			issues.push({
				file,
				code: "evidence-schema-invalid",
				message: `证据不符合 evidence-v1：${name}（${checked.issues.slice(0, 3).map((issue) => issue.message).join("；")}）`
			});
			continue;
		}
		files.push({ file, evidence: checked.value });
	}
	return { ok: true, dir: targetDir, files, issues, code: null, message: names.length === 0 ? `证据目录里没有 .json 证据文件：${targetDir}` : `读取到 ${files.length} 份可用证据（另有 ${issues.length} 个问题文件）` };
}
