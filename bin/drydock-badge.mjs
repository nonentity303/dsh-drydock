#!/usr/bin/env node
/**
 * drydock-badge.mjs — 从 `evidence/` 里挑**最新未过期**的证据，输出徽章 JSON 或中文 Markdown（T4 阶段二）。
 *
 * 口径：
 *   - 只认未过期证据（默认 30 天，过期即失效），同一插件有多份时按 `testedAt` 取最新；
 *   - `evidenceUrl` 默认指向**仓库**（GitHub raw），因为 `evidence/` 不进 npm 包；
 *   - 输出的是「某宿主、某时间点测过」的事实记录，不构成永久兼容背书（渲染文本里写明到期日）。
 *
 * 用法：
 *   node bin/drydock-badge.mjs <plugin|plugin@version> [--json|--markdown] [--evidence-dir <dir>] [--evidence-url <url>]
 *
 * 退出码：0 = 输出成功；2 = 用法错误 / 证据目录不可读 / 挑不到未过期证据。
 */
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildBadge, renderBadgeMarkdown } from "../lib/badge.mjs";
import { EVIDENCE_URL_BASE, evidenceFileUrl, isExpired } from "../lib/evidence.mjs";
import { readEvidenceDir } from "../lib/matrix.mjs";

const SELF = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(SELF), "..");
/** 证据目录默认位置（仓库根 evidence/）。 */
export const DEFAULT_EVIDENCE_DIR = join(REPO_ROOT, "evidence");

const HELP_TEXT = `dsh-drydock 证据徽章（drydock-badge）

用法：
  node bin/drydock-badge.mjs <plugin> [选项]
  node bin/drydock-badge.mjs <plugin>@<version> [选项]

参数：
  <plugin>                插件名（如 dsh-drydock）；也可写 name@version 只看某个版本

选项：
  --markdown              输出一段中文 Markdown（默认）
  --json                  输出 badge-v1 JSON 片段
  --evidence-dir <dir>    证据目录（默认仓库根 evidence/）
  --evidence-url <url>    证据地址的目录前缀（默认 GitHub raw 的 evidence/；以 / 结尾自动拼文件名）
  --help, -h              显示本帮助

口径：
  · 只挑**未过期**证据（默认 30 天）；同一插件多份时取 testedAt 最新的一份；
  · 证据地址指向仓库（evidence/ 不进 npm 包）；
  · 输出不构成永久兼容背书：Markdown 里写明到期日，过期即失效。

退出码：
  0 = 输出成功
  2 = 用法错误 / 证据目录不可读 / 没有该插件的未过期证据
`;

/** 归一化 argv；错误进 `errors`，由 main 转成退出码 2。 */
export function parseArgs(argv) {
	const args = { plugin: null, mode: "markdown", evidenceDir: null, evidenceUrl: null, help: false, errors: [] };
	const wantValue = (option, index) => {
		const value = argv[index + 1];
		if (value === void 0 || value === "" || value.startsWith("-")) {
			args.errors.push(`选项 ${option} 缺少取值`);
			return null;
		}
		return value;
	};
	let sawJson = false;
	let sawMarkdown = false;
	for (let index = 0; index < argv.length; index += 1) {
		const argument = argv[index];
		switch (argument) {
			case "--help":
			case "-h":
				args.help = true;
				break;
			case "--json":
				sawJson = true;
				break;
			case "--markdown":
				sawMarkdown = true;
				break;
			case "--evidence-dir": {
				const value = wantValue(argument, index);
				if (value !== null) {
					args.evidenceDir = value;
					index += 1;
				}
				break;
			}
			case "--evidence-url": {
				const value = wantValue(argument, index);
				if (value !== null) {
					args.evidenceUrl = value;
					index += 1;
				}
				break;
			}
			default:
				if (argument.startsWith("-")) args.errors.push(`无法识别的参数 ${argument}`);
				else if (args.plugin === null) args.plugin = argument;
				else args.errors.push(`多余的位置参数 ${argument}`);
				break;
		}
	}
	if (sawJson && sawMarkdown) args.errors.push("--json 与 --markdown 互斥，只能选一个");
	if (sawJson) args.mode = "json";
	if (sawMarkdown) args.mode = "markdown";
	if (args.help !== true && args.plugin === null) args.errors.push("缺少 <plugin>（插件名，或 name@version）");
	return args;
}

/**
 * 解析插件选择器：`dsh-drydock` / `@scope/pkg` / `@scope/pkg@1.2.3` / `name@1.2.3`。
 * scoped 包名的第一个 `@` 是名字的一部分，所以从下标 1 之后找版本分隔符。
 * @param {string} raw
 * @returns {{name: string, version: string|null}}
 */
export function parseSelector(raw) {
	const text = String(raw ?? "").trim();
	if (text === "") return { name: "", version: null };
	const from = text.startsWith("@") ? 1 : 0;
	const at = text.indexOf("@", from);
	if (at <= 0) return { name: text, version: null };
	return { name: text.slice(0, at), version: text.slice(at + 1) };
}

/** 该证据是否命中选择器。 */
function matchesSelector(evidence, selector) {
	const plugin = evidence?.plugin;
	if (plugin === null || typeof plugin !== "object" || typeof plugin.name !== "string") return false;
	if (plugin.name !== selector.name) return false;
	if (selector.version !== null && plugin.version !== selector.version) return false;
	return true;
}

/**
 * 入口（进程内可测）。
 * @param {string[]} argv
 * @param {{out?: object, err?: object, now?: Date, fsx?: object}} [io]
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
		err.write(`[drydock-badge] 参数错误：${args.errors.join("；")}\n[drydock-badge] 用 --help 查看用法。\n`);
		return 2;
	}

	const now = io.now instanceof Date ? io.now : new Date();
	const selector = parseSelector(args.plugin);
	const evidenceDir = resolve(args.evidenceDir ?? DEFAULT_EVIDENCE_DIR);
	const read = readEvidenceDir({ dir: evidenceDir, fsx: io.fsx ?? null });
	if (read.ok !== true) return fail(`[drydock-badge] ${read.message}`);
	if (read.issues.length > 0) {
		const lines = read.issues.slice(0, 5).map((issue) => `  · ${basename(issue.file)}：${issue.message}`);
		err.write(`[drydock-badge] 警告：跳过 ${read.issues.length} 个有问题的证据文件（不影响挑选可用证据）：\n${lines.join("\n")}\n`);
	}

	const matching = read.files.filter(({ evidence }) => matchesSelector(evidence, selector));
	const usable = matching.filter(({ evidence }) => isExpired(evidence, { now }) !== true);
	if (usable.length === 0) {
		const hint = matching.length === 0
			? `证据目录 ${evidenceDir} 里没有插件 ${selector.name}${selector.version === null ? "" : `@${selector.version}`} 的证据（共 ${read.files.length} 份可用证据）。`
			: `插件 ${selector.name} 的 ${matching.length} 份证据全部已过期（默认 30 天有效期，过期即失效）。`;
		return fail(`[drydock-badge] 挑不到未过期证据：${hint}请重跑 bin/drydock-verify.mjs 或指定 --evidence-dir。`);
	}

	usable.sort((a, b) => {
		const byTime = a.evidence.testedAt < b.evidence.testedAt ? 1 : a.evidence.testedAt > b.evidence.testedAt ? -1 : 0;
		if (byTime !== 0) return byTime;
		return a.file < b.file ? -1 : a.file > b.file ? 1 : 0;
	});
	const picked = usable[0];

	let badge;
	try {
		badge = buildBadge(picked.evidence, {
			evidenceUrl: evidenceFileUrl(basename(picked.file), { base: args.evidenceUrl ?? EVIDENCE_URL_BASE })
		});
	} catch (error) {
		return fail(`[drydock-badge] 生成徽章失败：${error instanceof Error ? error.message : String(error)}`);
	}

	if (args.mode === "json") writeOut(`${JSON.stringify(badge, null, 2)}\n`);
	else writeOut(`${renderBadgeMarkdown(badge)}\n`);
	return 0;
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
