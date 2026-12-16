#!/usr/bin/env node
/**
 * gen-schema.mjs — 从 `lib/evidence-schema.mjs` 的 zod 单一真源生成 `schema/*.json`（T4）。
 *
 * 生成口径（`--write` 与 `--check` 完全同一路径，所以 `--check` 等价于「重跑一次再逐字节比对」）：
 *   - `z.toJSONSchema(schema, { target: "draft-2020-12" })`；
 *   - 对象键**递归按字母序**排序（`JSON.stringify` 的键序会随 zod 内部实现变化，排一下才真正稳定）；
 *   - 2 空格缩进 + 末尾换行；`$id` 用 `lib/evidence-schema.mjs` 里的 `.invalid` 保留域名。
 *
 * 用法：
 *   node tools/dev/gen-schema.mjs --write    生成/覆盖 schema/*.json
 *   node tools/dev/gen-schema.mjs --check    重新生成并与磁盘逐字节比对（一致 0，差异 1）
 *   node tools/dev/gen-schema.mjs --help
 *
 * 退出码：
 *   0 = 成功（`--write` 已写盘；`--check` 全部一致）
 *   1 = `--check` 发现差异（磁盘缺失 / 内容不同 / 无法读取）
 *   2 = 用法错误（未知参数、选项缺取值、`--write` 与 `--check` 同时给）
 *
 * 只做本地文件 IO：不联网、不 spawn、不安装任何东西。`fsx` / 输出流可注入，方便测试在 tmp 目录里跑。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { JSON_SCHEMA_FILES } from "../../lib/evidence-schema.mjs";

const SELF = fileURLToPath(import.meta.url);
/** 默认输出目录：仓库根的 `schema/`（本文件在 tools/dev/ 下）。 */
export const DEFAULT_SCHEMA_DIR = resolve(dirname(SELF), "..", "..", "schema");

const HELP_TEXT = `drydock schema 生成器（tools/dev/gen-schema.mjs）

用法：
  node tools/dev/gen-schema.mjs --write [--dir <dir>]
  node tools/dev/gen-schema.mjs --check [--dir <dir>]
  node tools/dev/gen-schema.mjs --help

选项：
  --write           按 zod 定义重新生成 schema/*.json（原子写：tmp + rename）
  --check           重新生成并与磁盘上的文件逐字节比对（不写盘）
  --dir <dir>       覆盖输出目录（默认仓库根 schema/；主要是给测试用 tmp 副本）
  --help, -h        显示本帮助

生成的文件：
  schema/evidence-v1.json   单插件单宿主一次实测的证据
  schema/matrix-v1.json     全部未过期证据的汇总矩阵
  schema/badge-v1.json      索引/详情页最小徽章字段

退出码：
  0 = 成功（--write 已写盘 / --check 全部一致）
  1 = --check 发现差异（磁盘缺失、内容不同、无法读取）
  2 = 用法错误

说明：
  · schema 由 zod 生成，**不要手改**生成物；改字段请改 lib/evidence-schema.mjs 后重跑 --write。
  · 键按字母序排序、缩进 2 空格、末尾换行，因此同一份 zod 定义生成的结果逐字节稳定。
  · $id 使用 .invalid 保留域名，故意不可解析（不联网取用）。
`;

/** 归一化 fs 依赖（注入的 fsx 只提供需要的函数即可，缺的用 node:fs 兜底）。 */
function resolveFsx(fsx) {
	if (fsx !== null && typeof fsx === "object") {
		return {
			readFileSync: typeof fsx.readFileSync === "function" ? fsx.readFileSync.bind(fsx) : readFileSync,
			existsSync: typeof fsx.existsSync === "function" ? fsx.existsSync.bind(fsx) : existsSync,
			mkdirSync: typeof fsx.mkdirSync === "function" ? fsx.mkdirSync.bind(fsx) : mkdirSync,
			writeFileSync: typeof fsx.writeFileSync === "function" ? fsx.writeFileSync.bind(fsx) : writeFileSync,
			renameSync: typeof fsx.renameSync === "function" ? fsx.renameSync.bind(fsx) : renameSync,
			rmSync: typeof fsx.rmSync === "function" ? fsx.rmSync.bind(fsx) : rmSync
		};
	}
	return { readFileSync, existsSync, mkdirSync, writeFileSync, renameSync, rmSync };
}

/**
 * 递归按键名排序（数组保持原顺序）。纯函数，不修改入参。
 * @param {unknown} value
 * @returns {unknown}
 */
export function stableSortKeys(value) {
	if (Array.isArray(value)) return value.map((item) => stableSortKeys(item));
	if (value === null || typeof value !== "object") return value;
	const sorted = {};
	for (const key of Object.keys(value).sort()) sorted[key] = stableSortKeys(value[key]);
	return sorted;
}

/**
 * 把一份 zod schema 生成 JSON Schema 文本（含 `$id`、排序键、末尾换行）。
 * @param {import("zod").ZodType} schema
 * @param {{id: string}} options
 * @returns {string} 待写盘的完整文本
 */
export function buildSchemaJson(schema, { id } = {}) {
	if (typeof id !== "string" || id === "") throw new Error("buildSchemaJson 需要 JSON Schema $id（字符串）");
	const generated = z.toJSONSchema(schema, { target: "draft-2020-12" });
	const withId = { ...generated, $id: id };
	return `${JSON.stringify(stableSortKeys(withId), null, 2)}\n`;
}

/**
 * 生成全部 schema 文本（纯计算，不碰磁盘）。
 * @returns {Array<{file: string, text: string}>}
 */
export function generateAll() {
	return JSON_SCHEMA_FILES.map((entry) => ({ file: entry.file, text: buildSchemaJson(entry.schema, { id: entry.id }) }));
}

/**
 * 逐字节比对磁盘与重新生成的结果。
 * @param {{dir?: string, fsx?: object}} [options]
 * @returns {{ok: boolean, dir: string, results: Array<{file: string, ok: boolean, reason: string|null, detail: string|null}>}}
 */
export function checkSchemas({ dir = DEFAULT_SCHEMA_DIR, fsx = null } = {}) {
	const f = resolveFsx(fsx);
	const targetDir = resolve(dir);
	const results = generateAll().map(({ file, text }) => {
		const path = join(targetDir, file);
		if (!f.existsSync(path)) {
			return { file, ok: false, reason: "missing", detail: `磁盘缺失：${path}（先跑 --write 生成）` };
		}
		let actual;
		try {
			actual = String(f.readFileSync(path, "utf8"));
		} catch (error) {
			return { file, ok: false, reason: "unreadable", detail: `无法读取：${error instanceof Error ? error.message : String(error)}` };
		}
		if (actual === text) return { file, ok: true, reason: null, detail: null };
		return { file, ok: false, reason: "mismatch", detail: diffSummary(actual, text) };
	});
	return { ok: results.every((r) => r.ok), dir: targetDir, results };
}

/** 差异摘要：首个不同的行号 + 两侧内容（截断，避免把整份 schema 倒进终端）。 */
function diffSummary(actual, expected) {
	const a = actual.replace(/^\uFEFF/, "").split("\n");
	const b = expected.split("\n");
	const limit = Math.max(a.length, b.length);
	for (let index = 0; index < limit; index += 1) {
		if (a[index] !== b[index]) {
			return `首次差异在第 ${index + 1} 行（磁盘 ${a.length} 行 / 期望 ${b.length} 行）\n      磁盘：${snippet(a[index])}\n      期望：${snippet(b[index])}`;
		}
	}
	return `内容不同但逐行比较未定位（磁盘 ${actual.length} 字节 / 期望 ${expected.length} 字节）`;
}

function snippet(line) {
	const text = line === void 0 ? "（无此行）" : line;
	return text.length > 160 ? `${text.slice(0, 160)}…` : text;
}

/**
 * 原子写全部 schema（tmp + rename），返回写成功的文件清单。
 * @param {{dir?: string, fsx?: object}} [options]
 * @returns {{ok: boolean, dir: string, files: string[], message: string}}
 */
export function writeSchemas({ dir = DEFAULT_SCHEMA_DIR, fsx = null } = {}) {
	const f = resolveFsx(fsx);
	const targetDir = resolve(dir);
	const files = [];
	try {
		f.mkdirSync(targetDir, { recursive: true });
		for (const { file, text } of generateAll()) {
			const path = join(targetDir, file);
			const tmp = `${path}.tmp-${process.pid}`;
			try {
				f.writeFileSync(tmp, text, "utf8");
				f.renameSync(tmp, path);
			} catch (error) {
				try {
					f.rmSync(tmp, { force: true });
				} catch {
					/* 清理失败不影响主结论 */
				}
				throw error;
			}
			files.push(path);
		}
		return { ok: true, dir: targetDir, files, message: `已生成 ${files.length} 份 schema：${files.map((p) => p.split(/[\\/]/).pop()).join("、")}` };
	} catch (error) {
		return { ok: false, dir: targetDir, files, message: `schema 生成失败（已写入 ${files.length} 份后中断）：${error instanceof Error ? error.message : String(error)}` };
	}
}

/** 解析 argv；错误进 `errors`，由 main 转成退出码 2（不在解析阶段直接退出）。 */
export function parseArgs(argv) {
	const args = { write: false, check: false, help: false, dir: null, errors: [] };
	for (let index = 0; index < argv.length; index += 1) {
		const argument = argv[index];
		switch (argument) {
			case "--help":
			case "-h":
				args.help = true;
				break;
			case "--write":
				args.write = true;
				break;
			case "--check":
				args.check = true;
				break;
			case "--dir": {
				const value = argv[index + 1];
				if (value === void 0 || value === "" || value.startsWith("-")) {
					args.errors.push("选项 --dir 缺少取值");
				} else {
					args.dir = value;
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
	if (args.write && args.check) args.errors.push("--write 与 --check 互斥，只能选一个");
	return args;
}

/**
 * CLI 入口（可注入输出流与目录，测试直接调用，不 spawn）。
 * @param {string[]} argv
 * @param {{dir?: string, fsx?: object, out?: {write: Function}, err?: {write: Function}}} [hooks]
 * @returns {number} 退出码
 */
export function main(argv = process.argv.slice(2), { dir = DEFAULT_SCHEMA_DIR, fsx = null, out = process.stdout, err = process.stderr } = {}) {
	const args = parseArgs(argv);
	if (args.help) {
		out.write(HELP_TEXT);
		return 0;
	}
	if (args.errors.length > 0) {
		err.write(`[gen-schema] 参数错误：${args.errors.join("；")}\n`);
		err.write("[gen-schema] 用 --help 查看用法。\n");
		return 2;
	}
	if (!args.write && !args.check) {
		err.write("[gen-schema] 必须给 --write（生成）或 --check（校验），用 --help 查看用法。\n");
		return 2;
	}
	const targetDir = args.dir === null ? dir : resolve(args.dir);

	if (args.write) {
		const result = writeSchemas({ dir: targetDir, fsx });
		if (!result.ok) {
			err.write(`[gen-schema] ${result.message}\n`);
			return 1;
		}
		out.write(`[gen-schema] ${result.message}\n`);
		return 0;
	}

	const result = checkSchemas({ dir: targetDir, fsx });
	if (result.ok) {
		out.write(`[gen-schema] 校验通过：${result.results.length} 份 schema 与重新生成的结果逐字节一致（${result.dir}）\n`);
		return 0;
	}
	const failures = result.results.filter((r) => !r.ok);
	err.write(`[gen-schema] 校验失败：${failures.length} / ${result.results.length} 份 schema 与 zod 定义不一致（${result.dir}）\n`);
	for (const failure of failures) err.write(`  · ${failure.file}：${failure.detail ?? failure.reason}\n`);
	err.write("[gen-schema] 用 --write 重新生成；若确认是手改的生成物，请还原或重跑生成。\n");
	return 1;
}

/** 只在「直接运行本文件」时跑入口（被 import 时只导出函数，测试不 spawn 子进程）。 */
function isDirectRun() {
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
