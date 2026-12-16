#!/usr/bin/env node
/**
 * drydock-matrix.mjs — 汇总 `evidence/` 里的证据、生成/校验收仓库根的 `matrix.json`（T4 阶段二）。
 *
 * 口径：
 *   - 汇总只收**未过期**证据，过期条数进 `skippedExpired`（跳过要计数，不静默）；
 *   - `--write` 原子写矩阵；`--check` 只读：按磁盘矩阵里记录的 `generatedAt` 重算再逐字节比对，
 *     同时**按当前时间**统计已过期证据（过期即失效 → 退出码 1，需要重测）；
 *   - 证据文件坏了/不符合 evidence-v1 → 明确报错（退出码 2），绝不把坏数据静默汇总进矩阵；
 *   - `tool` 显式取本包 `package.json` 的 name/version（不写死版本号）。
 *
 * 用法：
 *   node bin/drydock-matrix.mjs --write [--evidence-dir <dir>] [--out <file>] [--json]
 *   node bin/drydock-matrix.mjs --check [--evidence-dir <dir>] [--out <file>] [--json]
 *
 * 退出码：0 = 成功/最新；1 = 陈旧或有过期证据（--check）；2 = 用法或数据/环境错误。
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { aggregateMatrix, matrixUpToDate, readEvidenceDir, writeMatrix } from "../lib/matrix.mjs";
import { isExpired, readToolInfo } from "../lib/evidence.mjs";

const SELF = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(SELF), "..");
/** 证据目录默认位置（仓库根 evidence/）。 */
export const DEFAULT_EVIDENCE_DIR = join(REPO_ROOT, "evidence");
/** 矩阵默认落盘位置（仓库根 matrix.json）。 */
export const DEFAULT_MATRIX_FILE = join(REPO_ROOT, "matrix.json");

const HELP_TEXT = `dsh-drydock 证据矩阵（drydock-matrix）

用法：
  node bin/drydock-matrix.mjs --write [选项]
  node bin/drydock-matrix.mjs --check [选项]

选项：
  --write                 读证据目录并原子写矩阵文件（仓库根 matrix.json）
  --check                 只读校验：矩阵是否最新 + 是否有证据过期（陈旧/过期 → 退出码 1）
  --evidence-dir <dir>    证据目录（默认仓库根 evidence/）
  --out <file>            矩阵文件（默认仓库根 matrix.json）
  --json                  stdout 输出机读对象（含完整 matrix）
  --help, -h              显示本帮助

口径：
  · 只收未过期证据（默认 30 天）；过期条数记在 skippedExpired，并让 --check 退出码 1；
  · --check 用磁盘矩阵里的 generatedAt 重算再逐字节比对，避免「时间在走导致永远陈旧」；
  · 证据文件坏掉 / 不符合 evidence-v1 → 退出码 2，不静默汇总；
  · 证据在仓库内时记相对仓库根的路径；证据在仓库外（临时目录）只记文件名，避免把用户目录写进矩阵。

退出码：
  0 = 成功（--write 已落盘 / --check 最新且无过期）
  1 = --check 发现矩阵陈旧、缺失，或有证据已过期
  2 = 用法错误或数据/环境错误（证据目录不可读、证据坏、矩阵写不进）
`;

/** 归一化 argv；错误进 `errors`，由 main 转成退出码 2。 */
export function parseArgs(argv) {
	const args = { action: null, json: false, evidenceDir: null, out: null, help: false, errors: [] };
	const wantValue = (option, index) => {
		const value = argv[index + 1];
		if (value === void 0 || value === "" || value.startsWith("-")) {
			args.errors.push(`选项 ${option} 缺少取值`);
			return null;
		}
		return value;
	};
	for (let index = 0; index < argv.length; index += 1) {
		const argument = argv[index];
		switch (argument) {
			case "--help":
			case "-h":
				args.help = true;
				break;
			case "--json":
				args.json = true;
				break;
			case "--write":
				if (args.action === "check") args.errors.push("--write 与 --check 互斥，只能选一个");
				args.action = "write";
				break;
			case "--check":
				if (args.action === "write") args.errors.push("--write 与 --check 互斥，只能选一个");
				args.action = "check";
				break;
			case "--evidence-dir": {
				const value = wantValue(argument, index);
				if (value !== null) {
					args.evidenceDir = value;
					index += 1;
				}
				break;
			}
			case "--out": {
				const value = wantValue(argument, index);
				if (value !== null) {
					args.out = value;
					index += 1;
				}
				break;
			}
			default:
				if (argument.startsWith("-")) args.errors.push(`无法识别的参数 ${argument}`);
				else args.errors.push(`多余的位置参数 ${argument}`);
				break;
		}
	}
	return args;
}

/** 仓库内相对路径（正斜杠）；证据在仓库外（临时目录 / 别的盘）时只写文件名，绝不把用户目录带进矩阵。 */
function repoRelative(file) {
	const rel = relative(REPO_ROOT, file).split(sep).join("/");
	// 跨盘时 path.relative 返回绝对路径，这时也退化成文件名
	return isAbsolute(rel) || rel.startsWith("../") ? basename(file) : rel;
}

/** 读磁盘矩阵（只为拿 generatedAt；坏文件不抛出，交给 matrixUpToDate 判陈旧）。 */
function readMatrixMeta(file, { fsx = { existsSync, readFileSync } } = {}) {
	if (fsx.existsSync(file) !== true) return { ok: false, code: "matrix-missing", message: `矩阵文件不存在：${file}` };
	let text;
	try {
		text = String(fsx.readFileSync(file, "utf8")).replace(/^\uFEFF/, "");
	} catch (error) {
		return { ok: false, code: "matrix-unreadable", message: `矩阵文件读不动：${file}（${error?.code ?? "读取失败"}）` };
	}
	try {
		const parsed = JSON.parse(text);
		const generatedAt = typeof parsed?.generatedAt === "string" ? new Date(parsed.generatedAt) : null;
		const usable = generatedAt !== null && Number.isFinite(generatedAt.getTime());
		return { ok: true, matrix: parsed, generatedAt: usable ? generatedAt : null };
	} catch (error) {
		return { ok: false, code: "matrix-invalid-json", message: `矩阵文件不是合法 JSON：${file}（${error instanceof Error ? error.message : String(error)}）` };
	}
}

/**
 * 入口（进程内可测）。
 * @param {string[]} argv
 * @param {{out?: object, err?: object, now?: Date, tool?: object, fsx?: object}} [io]
 * @returns {number}
 */
export function main(argv = process.argv.slice(2), io = {}) {
	const out = io.out ?? process.stdout;
	const err = io.err ?? process.stderr;
	const writeOut = (text) => out.write(text);
	const fail = (message) => {
		err.write(`${message}\n`);
		return 2;
	};

	const args = parseArgs(argv);
	if (args.help) {
		writeOut(HELP_TEXT);
		return 0;
	}
	if (args.errors.length > 0) {
		err.write(`[drydock-matrix] 参数错误：${args.errors.join("；")}\n[drydock-matrix] 用 --help 查看用法。\n`);
		return 2;
	}
	if (args.action === null) {
		err.write("[drydock-matrix] 必须给 --write（生成）或 --check（校验），用 --help 查看用法。\n");
		return 2;
	}

	const now = io.now instanceof Date ? io.now : new Date();
	const tool = io.tool ?? readToolInfo();
	const evidenceDir = resolve(args.evidenceDir ?? DEFAULT_EVIDENCE_DIR);
	const matrixFile = resolve(args.out ?? DEFAULT_MATRIX_FILE);

	// 矩阵文件若正好写在证据目录里（例如 `--out evidence/matrix.json`），它不能被当成证据读进来。
	const read = readEvidenceDir({ dir: evidenceDir, fsx: io.fsx ?? null, exclude: [matrixFile] });
	if (read.ok !== true) return fail(`[drydock-matrix] ${read.message}`);
	if (read.issues.length > 0) {
		const lines = read.issues.slice(0, 5).map((issue) => `  · ${basename(issue.file)}：${issue.code} — ${issue.message}`);
		return fail(`[drydock-matrix] 证据数据有问题（${read.issues.length} 个文件），不做汇总：\n${lines.join("\n")}\n[drydock-matrix] 请先修好或移走坏文件；矩阵不允许把坏数据静默汇总。`);
	}
	if (read.files.length === 0) return fail(`[drydock-matrix] ${read.message}；无法汇总。请先跑 bin/drydock-verify.mjs 产出证据。`);

	const evidenceList = read.files.map(({ file, evidence }) => ({ evidence, path: repoRelative(file) }));

	if (args.action === "write") {
		const matrix = aggregateMatrix({ evidenceList, now, tool });
		const written = writeMatrix({ file: matrixFile, matrix });
		if (written.ok !== true) return fail(`[drydock-matrix] ${written.message}`);
		if (args.json === true) {
			const payload = { ok: true, code: "matrix-write", matrixFile: written.file, entries: matrix.entries.length, skippedExpired: matrix.skippedExpired, matrix };
			writeOut(`${JSON.stringify(payload, null, 2)}\n`);
		} else {
			writeOut(
				[
					`drydock-matrix 已生成：${written.file}`,
					`证据目录：${evidenceDir}（${read.files.length} 份）`,
					`条目：${matrix.entries.length} 条；跳过过期：${matrix.skippedExpired} 份`,
					`工具：${tool.name}@${tool.version}`
				].join("\n") + "\n"
			);
		}
		return 0;
	}

	// --check：按磁盘矩阵的 generatedAt 重算（避免时间在走导致永远陈旧），再按当前时间算过期
	const disk = readMatrixMeta(matrixFile);
	const compareNow = disk.ok === true && disk.generatedAt !== null ? disk.generatedAt : now;
	const expected = aggregateMatrix({ evidenceList, now: compareNow, tool });
	const upToDate = matrixUpToDate({ file: matrixFile, matrix: expected });
	const current = aggregateMatrix({ evidenceList, now, tool });
	const expiredNames = read.files.filter(({ evidence }) => isExpired(evidence, { now })).map(({ file }) => basename(file));
	const expiredCount = current.skippedExpired;
	const ok = upToDate.ok === true && upToDate.upToDate === true && expiredCount === 0;
	const code = upToDate.ok !== true ? upToDate.code ?? "matrix-unreadable" : upToDate.upToDate !== true ? upToDate.code ?? "matrix-stale" : expiredCount > 0 ? "matrix-expired" : "matrix-ok";

	if (args.json === true) {
		const payload = {
			ok,
			code,
			matrixFile,
			evidenceDir,
			evidenceCount: read.files.length,
			upToDate: upToDate.upToDate === true,
			expiredEvidence: expiredNames,
			skippedExpired: expiredCount,
			matrix: current
		};
		writeOut(`${JSON.stringify(payload, null, 2)}\n`);
	} else {
		const state = upToDate.ok !== true ? `不可读（${upToDate.message}）` : upToDate.upToDate === true ? "最新" : `陈旧（${upToDate.message}）`;
		const lines = [
			`drydock-matrix 校验：${matrixFile}`,
			`证据目录：${evidenceDir}（${read.files.length} 份）`,
			`当前已过期：${expiredCount} 份${expiredCount > 0 ? `（${expiredNames.join("、")}）` : ""}；过期证据不进入矩阵，需要重新实测`,
			`矩阵状态：${state}`,
			`结论：${ok ? "通过" : "需要处理（用 --write 重新生成矩阵，或对过期证据重跑 drydock-verify）"}`
		];
		writeOut(`${lines.join("\n")}\n`);
	}
	return ok ? 0 : 1;
}

/** 只在「直接运行本文件」时跑入口（被 import 时不执行）。 */
function isDirectRun() {
	if (process.env.DSH_LAUNCHER_IMPORT_ONLY === "1") return false;
	const entry = process.argv[1];
	if (!entry) return false;
	const norm = (path) => {
		try {
			return resolve(path).replace(/\\/g, "/").toLowerCase();
		} catch {
			return path;
		}
	};
	return norm(entry) === norm(SELF);
}

if (isDirectRun()) process.exitCode = main();

export { HELP_TEXT };
