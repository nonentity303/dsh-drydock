#!/usr/bin/env node
/**
 * release-body.mjs — 从 docs/releases/<版本>.md 提取 GitHub Release 公开正文（离线、零依赖、无副作用）。
 *
 * 为什么需要它：2026-12-16 用户反馈 GitHub Release 正文里带着「待复核」「测试证据」「复核记录」等
 * 内部状态信息（1.3.0-rc.1 就是这样）。手工删一次不算修复 —— 这里把格式固化成三件事：
 *   1. **文档格式**：`docs/releases/<版本>.md` 分成两区，公开区写在前面，内部状态区之前单独一行写
 *      `<!-- drydock:internal -->`（分隔标记）。公开区 = 给用户看的发布说明；内部状态区 = 测试证据 /
 *      复核记录 / 发布记录等只留在仓库里的内容。
 *   2. **生成器**：本脚本从文档里拆出公开正文；`tools/dev/publish-all.mjs` 建 GitHub Release 时
 *      用它作为 `--notes`，人工建 Release 也用它导出正文。
 *   3. **检查器**：`test/test-docs.mjs`（当前版本）与 `tools/dev/release-ready.mjs`（发布前）校验
 *      分隔标记存在且唯一、公开区不含内部状态词（待复核 / 测试证据 / 复核记录 / 发布记录 / 状态行 /
 *      证据路径等）。
 *
 * 用法：
 *   node tools/dev/release-body.mjs <版本 | docs/releases/<版本>.md>            # 打印公开正文
 *   node tools/dev/release-body.mjs <版本> --out <file>                        # 写出公开正文
 *   node tools/dev/release-body.mjs <版本> --check                            # 只校验格式（合格 exit 0）
 *
 * 退出码：0 = 合格；1 = 格式不合格；2 = 用法 / 读文件错误。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, "..", "..");

/** 内部分隔标记：公开区与内部状态区之间单独一行（原样出现在文档里）。 */
export const INTERNAL_MARKER = "<!-- drydock:internal -->";
const MARKER_LINE = /^<!--\s*drydock:internal\s*-->$/gm;

/**
 * 公开区禁止出现的内部状态信息（标签 + 检测方式）。
 * 注意只禁「内部状态词」，不禁「已复核」「已验证」这类对用户有意义的事实表述。
 */
export const PUBLIC_FORBIDDEN = [
	{ id: "pending-review", label: "待复核", test: (text) => /待复核/.test(text) },
	{ id: "test-evidence", label: "测试证据", test: (text) => /测试证据/.test(text) },
	{ id: "review-record", label: "复核记录", test: (text) => /复核记录/.test(text) },
	{ id: "release-record", label: "发布记录", test: (text) => /发布记录/.test(text) },
	{ id: "status-line", label: "状态行（> **状态：…**）", test: (text) => /^\s*>\s*\*\*状态[：:]/m.test(text) },
	{ id: "captain-placeholder", label: "收口占位（由队长在收口时填写）", test: (text) => /（由队长在收口时填写）/.test(text) },
	{ id: "evidence-path", label: "证据路径（evidence/dsh-drydock@…）", test: (text) => /evidence\/dsh-drydock@/.test(text) }
];

/** 版本号或路径 → 发布说明文件路径。 */
export function releaseDocPath(versionOrPath, root = REPO_ROOT) {
	if (typeof versionOrPath !== "string" || versionOrPath.trim() === "") throw new Error("缺少版本号或发布说明路径");
	const value = versionOrPath.trim();
	if (/\.md$/i.test(value) || existsSync(resolve(value))) return resolve(value);
	return join(root, "docs", "releases", `${value}.md`);
}

/**
 * 拆分发布说明：返回公开区与内部状态区。
 * 标记必须出现且只出现一次；公开区必须有 H1，且不含 PUBLIC_FORBIDDEN 里的内部状态信息。
 * @returns {{publicBody: string, internalBody: string}}
 */
export function splitReleaseDoc(markdown, { version = null } = {}) {
	if (typeof markdown !== "string" || markdown.trim() === "") throw new Error("发布说明为空");
	const matches = [...markdown.matchAll(MARKER_LINE)];
	if (matches.length === 0) {
		throw new Error(`缺少内部分隔标记 ${INTERNAL_MARKER}（公开区之后、测试证据/复核记录/发布记录等内部状态区之前单独一行）`);
	}
	if (matches.length > 1) throw new Error(`内部分隔标记 ${INTERNAL_MARKER} 出现 ${matches.length} 次，应只出现 1 次`);
	const index = matches[0].index;
	const markerLength = matches[0][0].length;
	const publicBody = markdown.slice(0, index).trimEnd();
	const internalBody = markdown.slice(index + markerLength).trim();
	if (!/^#\s+\S/m.test(publicBody)) throw new Error("公开区缺少一级标题（# …）");
	if (version !== null && version !== "" && !publicBody.includes(version)) {
		throw new Error(`公开区没有出现版本号 ${version}`);
	}
	const hits = PUBLIC_FORBIDDEN.filter((rule) => rule.test(publicBody)).map((rule) => rule.label);
	if (hits.length > 0) throw new Error(`公开区含内部状态信息：${hits.join("、")}（把它移到内部分隔标记之后）`);
	return { publicBody, internalBody };
}

/** 取 GitHub Release 公开正文（结尾带一个换行）。 */
export function extractReleaseBody(markdown, options = {}) {
	const { publicBody } = splitReleaseDoc(markdown, options);
	return `${publicBody}\n`;
}

/** 校验发布说明文件；通过返回公开正文（带结尾换行），失败抛错。 */
export function loadReleaseBody(file, options = {}) {
	if (!existsSync(file)) throw new Error(`发布说明文件不存在：${file}`);
	return extractReleaseBody(readFileSync(file, "utf8"), options);
}

function parseArgs(argv) {
	const opts = { target: null, out: null, check: false, help: false };
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--check") opts.check = true;
		else if (arg === "--out") {
			const value = argv[i + 1];
			if (value === undefined || value.startsWith("--")) throw new Error("--out 需要文件路径参数");
			opts.out = value;
			i += 1;
		} else if (arg === "--help" || arg === "-h") opts.help = true;
		else if (arg.startsWith("--")) throw new Error(`未知选项：${arg}`);
		else if (opts.target === null) opts.target = arg;
		else throw new Error(`多余的参数：${arg}`);
	}
	return opts;
}

export function main(argv = process.argv.slice(2), { log = console.log, error = console.error } = {}) {
	let opts;
	try {
		opts = parseArgs(argv);
	} catch (err) {
		error(`release-body: ${err instanceof Error ? err.message : String(err)}（用 --help 看用法）`);
		return 2;
	}
	if (opts.help) {
		log("用法：node tools/dev/release-body.mjs <版本 | docs/releases/<版本>.md> [--out <file>] [--check]");
		return 0;
	}
	if (opts.target === null) {
		error("release-body: 缺少版本号或发布说明路径（用 --help 看用法）");
		return 2;
	}
	let body;
	try {
		const file = releaseDocPath(opts.target);
		body = loadReleaseBody(file, { version: /\.md$/i.test(opts.target) ? null : opts.target });
		if (opts.out !== null && !opts.check) writeFileSync(resolve(opts.out), body, "utf8");
	} catch (err) {
		error(`release-body: ${err instanceof Error ? err.message : String(err)}`);
		return err?.code === "ENOENT" ? 2 : 1;
	}
	if (opts.check) log(`release-body: OK（公开正文格式合格）`);
	else if (opts.out !== null) log(`release-body: 已写出 ${resolve(opts.out)}`);
	else log(body);
	return 0;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	process.exit(main());
}
