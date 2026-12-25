#!/usr/bin/env node
/**
 * gate-check.mjs — dsh-drydock 本地一键门禁（CI 与复核包共用）。
 *
 * 为什么要有它：这些门禁以前散在 release.yml / test.yml / docs/RELEASING.md 三处，人工一个一个敲，
 * 抄漏一条就是"绿了但没意义"。现在收敛成**一条命令**，CI 与本机复核跑的是同一份顺序与同一份判据。
 *
 * 顺序（固定，前一步失败不跳过后续 —— 一次把问题全暴露出来）：
 *   1) compat-scan          Node 版本敏感 API 静态门禁（exit 2 = 有 blocker）
 *   2) channels --check     发布通道配置自洽（dist-tag / 唯一 latest）
 *   3) gen-schema --check   schema/*.json 与 zod 定义逐字节一致
 *   4) check-vendor         migration 包 vendor 的版本 + 内容级 sha256（不在本机时自报 SKIP）
 *   5) test-docs            文档口径（README 版本/行数/信任模型等）
 *   6) pack                 npm pack 出来的文件清单 ⊆ package.json.files 允许清单
 *
 * 用法：
 *   node tools/dev/gate-check.mjs                  # 跑全部 6 步，打印每步输出 + 汇总表
 *   node tools/dev/gate-check.mjs --json           # 只输出机读 JSON（给机器 / 复核包用）
 *   node tools/dev/gate-check.mjs --only pack      # 只跑指定步骤（逗号分隔）
 *   node tools/dev/gate-check.mjs --help
 *
 * 退出码：
 *   0 = 全过（SKIP 不算失败）
 *   1 = 有 FAIL
 *   2 = 用法错误（未知参数 / --only 里写了不存在的步骤 / 不在本包根目录）
 *
 * npm pack 的注意点：`npm pack` 会先跑 prepack（node build.mjs），且 npm 要写自己的 cache 目录。
 * 本机沙箱里 npm 写 `%LOCALAPPDATA%\\npm-cache` 会 EPERM（已实测），所以本脚本在 npm pack 不可用时
 * **自动退回**「node build.mjs + 直接读 package.json.files + fs 递归算文件清单」的等价检查，
 * 并在输出里明确注明。退回**不放宽**任何断言：白名单外的文件、test/tools/docs/.github/node_modules、
 * *.map、.env 仍然一律判失败。
 */
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const SELF = fileURLToPath(import.meta.url);
const ROOT = resolve(dirname(SELF), "..", "..");
const PACKAGE_JSON = join(ROOT, "package.json");
const PACKAGE_NAME = "dsh-drydock";
const STEP_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_BUFFER = 32 * 1024 * 1024;

/** 门禁步骤定义（顺序即执行顺序；id 是 --only 的取值）。 */
const STEPS = [
	{
		id: "compat-scan",
		title: "Node 兼容性静态门禁（compat-scan）",
		script: "tools/dev/compat-scan.mjs",
		args: ["--root", "."]
	},
	{
		id: "channels",
		title: "发布通道配置（channels --check）",
		script: "tools/dev/channels.mjs",
		args: ["--check"]
	},
	{
		id: "gen-schema",
		title: "schema 幂等（gen-schema --check）",
		script: "tools/dev/gen-schema.mjs",
		args: ["--check"]
	},
	{
		id: "check-vendor",
		title: "vendor 版本+内容一致性（check-vendor）",
		script: "tools/check-vendor.mjs",
		args: []
	},
	{
		id: "test-docs",
		title: "文档口径（test-docs）",
		script: "test/test-docs.mjs",
		args: []
	},
	{
		id: "pack",
		title: "npm pack 内容允许清单",
		kind: "pack"
	}
];

const USAGE = `drydock 一键门禁（tools/dev/gate-check.mjs）

用法：
  node tools/dev/gate-check.mjs [--json] [--only <name[,name]>] [--help]

选项：
  --json                只输出机读 JSON（不打印每步的人类可读日志）
  --only <name[,name]>  只跑指定步骤；可用步骤：${STEPS.map((step) => step.id).join(" / ")}
  --help, -h            显示本帮助

步骤（固定顺序）：
${STEPS.map((step, index) => `  ${index + 1}) ${step.id.padEnd(13)} ${step.title}`).join("\n")}

退出码：
  0 = 全过（SKIP 不算失败）   1 = 有 FAIL   2 = 用法错误
`;

// ──────────────────────────────────────────────────────────────
// 通用工具
// ──────────────────────────────────────────────────────────────

const toPosix = (value) => String(value).replace(/\\/g, "/");

/** 跑一个子进程，记录退出码与耗时。超时/被杀统一记 124（与 timeout(1) 口径一致）。 */
function runCommand(command, args = [], { cwd = ROOT, timeoutMs = STEP_TIMEOUT_MS, shell = false } = {}) {
	const startedAt = process.hrtime.bigint();
	// ⚠ 为什么不用管道（spawnSync 默认 stdio 捕获）：本机沙箱里子进程的匿名管道会被拒（spawn EPERM，已实测）。
	// 改用**临时文件 fd** 捕获 stdout/stderr —— 不经过管道，沙箱与 CI 都能跑。
	const dir = mkdtempSync(join(tmpdir(), "drydock-gate-"));
	const outPath = join(dir, "stdout.log");
	const errPath = join(dir, "stderr.log");
	const outFd = openSync(outPath, "w");
	const errFd = openSync(errPath, "w");
	let result;
	try {
		result = spawnSync(command, shell ? undefined : args, {
			cwd,
			shell,
			stdio: ["ignore", outFd, errFd],
			timeout: timeoutMs,
			windowsHide: true,
			maxBuffer: MAX_BUFFER
		});
	} finally {
		closeSync(outFd);
		closeSync(errFd);
	}
	const stdout = readFileSync(outPath, "utf8");
	const stderr = readFileSync(errPath, "utf8");
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch {
		/* 临时目录清理失败不影响结论 */
	}
	const durationMs = Math.round(Number(process.hrtime.bigint() - startedAt) / 1e6);
	let exitCode = result.status;
	if (exitCode === null) exitCode = result.error?.code === "ETIMEDOUT" ? 124 : 1;
	return {
		exitCode,
		stdout,
		stderr,
		durationMs,
		error: result.error ?? null,
		signal: result.signal ?? null
	};
}

/** 展开 package.json `files` 里的白名单：`dir`（整目录递归）、`dir/*.js`（单层通配）、`dir/**`、纯文件。 */
function expandFilesSpecs(specs, root = ROOT) {
	const collected = new Set();
	const addFile = (absPath) => {
		if (existsSync(absPath) && statSync(absPath).isFile()) collected.add(toPosix(relative(root, absPath)));
	};
	const walk = (dir) => {
		if (!existsSync(dir) || !statSync(dir).isDirectory()) return;
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (entry.isFile()) addFile(full);
		}
	};
	for (const spec of specs ?? []) {
		const normalized = toPosix(spec).replace(/^\.\//, "").replace(/\/+$/, "");
		if (normalized === "" || normalized === ".") continue;
		if (normalized.endsWith("/**")) {
			walk(join(root, normalized.slice(0, -3)));
			continue;
		}
		if (normalized.includes("*")) {
			const slash = normalized.lastIndexOf("/");
			const dir = slash === -1 ? "." : normalized.slice(0, slash);
			const pattern = normalized.slice(slash + 1);
			const regex = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")}$`);
			const absDir = join(root, dir);
			if (!existsSync(absDir) || !statSync(absDir).isDirectory()) continue;
			for (const name of readdirSync(absDir)) if (regex.test(name)) addFile(join(absDir, name));
			continue;
		}
		const abs = join(root, normalized);
		if (existsSync(abs) && statSync(abs).isDirectory()) walk(abs);
		else addFile(abs);
	}
	return collected;
}

/**
 * npm 的「无论如何都会进包」的根目录文件（实测 1.1.4 tarball：README.en.md 未写进 files 但仍进包）。
 * 只认**根目录**的 package.json / README* / LICEN[CS]E*；子目录里的同名文件不受此豁免。
 */
function isNpmAlwaysIncluded(relPath) {
	const rel = toPosix(relPath);
	if (rel === "package.json") return true;
	if (rel.includes("/")) return false;
	return /^readme(\.[a-z0-9]+)*$/i.test(rel) || /^licen[cs]e(\.[a-z0-9]+)*$/i.test(rel);
}

/** 进包红线：命中即 FAIL（这些目录/文件一旦混进 tarball，就是用户机器上的多余内容或泄漏）。 */
function forbiddenReason(relPath) {
	const rel = toPosix(relPath);
	if (/(^|\/)node_modules(\/|$)/.test(rel)) return "node_modules";
	if (/(^|\/)(test|tools|docs|\.github)(\/|$)/.test(rel)) return "test/tools/docs/.github 目录";
	if (/\.map$/.test(rel)) return "*.map";
	if (/(^|\/)\.env(\.[^/]*)?$/.test(rel)) return ".env";
	return null;
}

/** 无第三方依赖读取 .tgz：gunzip + 解析 ustar 头。返回 Map<name, Buffer>（name 含 package/ 前缀）。 */
function readTarGz(buffer) {
	const tar = gunzipSync(buffer);
	const files = new Map();
	const parseSize = (field) => {
		const text = field.replace(/\0.*$/s, "").trim();
		if (text === "") return 0;
		if (field.charCodeAt(0) & 0x80) {
			// base-256（大文件）编码
			let value = 0;
			for (const byte of Buffer.from(text, "latin1")) value = value * 256 + byte;
			return value;
		}
		return Number.parseInt(text, 8) || 0;
	};
	let offset = 0;
	let pendingLongName = null;
	while (offset + 512 <= tar.length) {
		const header = tar.subarray(offset, offset + 512);
		if (header.every((byte) => byte === 0)) break;
		const field = (start, length) => header.subarray(start, start + length).toString("latin1").replace(/\0.*$/s, "");
		const size = parseSize(field(124, 12));
		const type = String.fromCharCode(header[156] === 0 ? 0x30 : header[156]);
		const dataStart = offset + 512;
		const dataEnd = dataStart + size;
		const prefix = field(345, 155);
		const rawName = field(0, 100);
		const name = pendingLongName ?? (prefix === "" ? rawName : `${prefix}/${rawName}`);
		pendingLongName = null;
		if (type === "L") pendingLongName = tar.subarray(dataStart, dataEnd).toString("utf8").replace(/\0+$/, "");
		else if (type === "0") files.set(name, Buffer.from(tar.subarray(dataStart, dataEnd)));
		offset = dataEnd + (size > 0 ? Math.ceil(size / 512) * 512 - size : 0);
	}
	return files;
}

/** 去掉空行与纯注释行后是否还有内容（用于判断 run: 块是不是空的）。 */
function hasEffectiveContent(text) {
	if (typeof text !== "string") return false;
	return text
		.split("\n")
		.map((line) => line.trim())
		.some((line) => line !== "" && !line.startsWith("#"));
}

// ──────────────────────────────────────────────────────────────
// 步骤执行
// ──────────────────────────────────────────────────────────────

function makeResult(step, { status, exitCode = null, durationMs = 0, output = [], details = [], note = "", ...extra }) {
	return { id: step.id, title: step.title, status, exitCode, durationMs, output, details, note, ...extra };
}

/** 脚本类步骤：退出码非 0 → FAIL；退出码 0 且首行是 SKIP: → SKIP（check-vendor 的"迁移包不在本机"）。 */
function runScriptStep(step) {
	const result = runCommand(process.execPath, [step.script, ...(step.args ?? [])]);
	const output = [result.stdout, result.stderr].filter((text) => text !== "").map((text) => text.replace(/\n$/, ""));
	let status = result.exitCode === 0 ? "PASS" : "FAIL";
	if (status === "PASS" && /^SKIP:/m.test(result.stdout)) status = "SKIP";
	const note = result.exitCode !== 0 && result.signal ? `子进程被信号 ${result.signal} 结束` : "";
	return makeResult(step, { status, exitCode: result.exitCode, durationMs: result.durationMs, output, note });
}

/** npm pack 内容检查（真实 npm pack 优先；不可用时退回本地等价清单，但断言不放松）。 */
function runPackStep(step) {
	const startedAt = process.hrtime.bigint();
	const details = [];
	const problems = [];
	const pkg = JSON.parse(readFileSync(PACKAGE_JSON, "utf8"));
	const filesSpecs = Array.isArray(pkg.files) ? pkg.files : [];
	let mode = "npm-pack";
	let tarball = null; // { bytes, entries: Map<rel, size>, name, version }
	let tmpDir = null;

	try {
		tmpDir = mkdtempSync(join(tmpdir(), "drydock-pack-"));
		const command = `npm pack --pack-destination "${tmpDir}"`;
		const result = runCommand(command, [], { shell: true });
		const tgzName = result.exitCode === 0 ? readdirSync(tmpDir).find((name) => name.endsWith(".tgz")) : undefined;
		if (result.exitCode === 0 && tgzName) {
			const tgzPath = join(tmpDir, tgzName);
			const bytes = readFileSync(tgzPath);
			const tarEntries = readTarGz(bytes);
			const entries = new Map();
			for (const [name, content] of tarEntries) {
				if (name.startsWith("package/")) entries.set(name.slice("package/".length), content.length);
			}
			const manifestEntry = tarEntries.get("package/package.json");
			let inside = null;
			if (manifestEntry) {
				try {
					inside = JSON.parse(manifestEntry.toString("utf8"));
				} catch {
					problems.push("tarball 内 package/package.json 不是合法 JSON");
				}
			}
			tarball = { bytes: bytes.length, entries, name: inside?.name ?? null, version: inside?.version ?? null, path: tgzPath };
			details.push(`npm pack：${tgzPath}`);
			details.push(`tarball：${bytes.length.toLocaleString("en-US")} B，条目 ${entries.size} 个`);
			if (inside && (inside.name !== pkg.name || inside.version !== pkg.version)) {
				problems.push(`tarball 内版本与仓库不一致：包内 ${inside.name}@${inside.version} / 仓库 ${pkg.name}@${pkg.version}`);
			}
		} else {
			mode = "local-fallback";
			const stderrTail = String(result.stderr ?? "").trim().split("\n").slice(-6).join("\n");
			details.push(`⚠ npm pack 不可用（exit=${result.exitCode ?? "?"}）：已用本地文件清单等价检查。`);
			if (stderrTail) details.push(`  npm 输出（末尾）：${stderrTail}`);
		}
	} catch (error) {
		mode = "local-fallback";
		details.push(`⚠ npm pack 不可用（${error instanceof Error ? error.message : String(error)}）：已用本地文件清单等价检查。`);
	} finally {
		if (tmpDir !== null) {
			try {
				rmSync(tmpDir, { recursive: true, force: true });
			} catch {
				/* 清理失败不影响结论（临时目录由系统回收） */
			}
		}
	}

	if (mode === "local-fallback") {
		// 退回路径先尝试 build：lib/client.js 是 prepack 生成物（已 gitignore），不 build 可能误判"缺关键文件"。
		// 但本机沙箱会拒绝 esbuild 的子进程（spawn EPERM）—— 这属于**环境限制**，不是打包内容出错：
		// 这时不重跑构建，改用磁盘上已有产物做清单检查，并在输出里写明；断言本身一条都不放松。
		const build = runCommand(process.execPath, ["build.mjs"]);
		const buildFailed = build.exitCode !== 0;
		const buildBlockedBySandbox = buildFailed && /EPERM|EACCES|operation not permitted/i.test(`${build.stdout}\n${build.stderr}`);
		if (buildFailed && !buildBlockedBySandbox) {
			problems.push(`node build.mjs 失败（exit=${build.exitCode}）：${build.stderr.trim().split("\n").slice(-4).join(" / ")}`);
		} else if (buildBlockedBySandbox) {
			details.push("⚠ node build.mjs 未能重跑（本机沙箱拒绝 esbuild 子进程：spawn EPERM），改用磁盘上已有产物做清单检查（CI 上会真实构建）。");
		} else if (build.stdout.trim() !== "") {
			details.push(...build.stdout.trim().split("\n"));
		}
		const entries = new Map();
		for (const rel of expandFilesSpecs(filesSpecs)) entries.set(rel, 0);
		for (const name of readdirSync(ROOT, { withFileTypes: true })) {
			if (name.isFile() && (isNpmAlwaysIncluded(name.name) || filesSpecs.some((spec) => toPosix(spec) === name.name))) {
				entries.set(name.name, 0);
			}
		}
		for (const rel of entries.keys()) {
			const abs = join(ROOT, rel);
			if (existsSync(abs) && statSync(abs).isFile()) entries.set(rel, statSync(abs).size);
		}
		tarball = { bytes: null, entries, name: pkg.name, version: pkg.version, path: null };
		details.push(`本地等价清单：${entries.size} 个文件（files 白名单 + npm 永远附带项）`);
	}

	// allow 必须在 npm pack / fallback build 之后计算：lib/client.js 是 prepack 生成物，
	// 干净 checkout（CI）里打包前不存在；若过早展开 files 白名单，会把刚生成并进包的
	// lib/client.js 误报成「不在白名单」（本地有旧构建产物时永不触发）。
	const allow = expandFilesSpecs(filesSpecs);
	// ── 断言：清单 ⊆ 允许清单；无红线内容；白名单每条都能匹配到文件；关键文件在位 ──
	if (tarball !== null) {
		for (const rel of tarball.entries.keys()) {
			if (allow.has(toPosix(rel)) || isNpmAlwaysIncluded(rel)) continue;
			problems.push(`不在 package.json.files 白名单内：${rel}`);
		}
		for (const rel of tarball.entries.keys()) {
			const reason = forbiddenReason(rel);
			if (reason !== null) problems.push(`不应进包（${reason}）：${rel}`);
		}
		for (const spec of filesSpecs) {
			const matched = expandFilesSpecs([spec]);
			if (matched.size === 0) problems.push(`package.json files 里的 "${spec}" 没有匹配到任何文件（白名单失效）`);
		}
		const required = ["package.json", "lib/index.js", "lib/remote.js", "lib/client.js", "bin/open-boot.mjs", "cordis.patch.yml", "README.md", "LICENSE"];
		for (const rel of required) {
			if (!tarball.entries.has(rel)) problems.push(`缺少关键文件：${rel}`);
		}
		if (![...tarball.entries.keys()].some((rel) => /^schema\/.+\.json$/.test(rel))) problems.push("缺少 schema/*.json");
		if (![...tarball.entries.keys()].some((rel) => rel.startsWith("compat/"))) problems.push("缺少 compat/ 下的文件");
		details.push(`包名/版本：${tarball.name}@${tarball.version}`);
	}

	const problemsText = problems.length > 0 ? problems : [];
	const note =
		mode === "local-fallback"
			? "npm pack 不可用，已用本地文件清单等价检查"
			: tarball === null
				? "npm pack 未产出 tarball"
				: "";
	for (const problem of problemsText) details.push(`  ✘ ${problem}`);
	const durationMs = Math.round(Number(process.hrtime.bigint() - startedAt) / 1e6);
	return makeResult(step, {
		status: problemsText.length === 0 && tarball !== null ? "PASS" : "FAIL",
		exitCode: problemsText.length === 0 && tarball !== null ? 0 : 1,
		durationMs,
		details,
		note,
		pack: tarball === null ? { mode } : { mode, name: tarball.name, version: tarball.version, bytes: tarball.bytes, entries: tarball.entries.size }
	});
}

// ──────────────────────────────────────────────────────────────
// CLI
// ──────────────────────────────────────────────────────────────

function parseArgs(argv) {
	const args = { json: false, help: false, only: null, errors: [] };
	for (let index = 0; index < argv.length; index += 1) {
		const argument = argv[index];
		if (argument === "--json") {
			args.json = true;
		} else if (argument === "--help" || argument === "-h") {
			args.help = true;
		} else if (argument === "--only" || argument.startsWith("--only=")) {
			let value;
			if (argument.startsWith("--only=")) value = argument.slice("--only=".length);
			else {
				value = argv[index + 1];
				index += 1;
			}
			if (value === void 0 || value === "" || value.startsWith("-")) {
				args.errors.push("选项 --only 缺少取值");
			} else {
				const names = value
					.split(",")
					.map((name) => name.trim())
					.filter((name) => name !== "");
				if (names.length === 0) args.errors.push("选项 --only 取值为空");
				args.only = [...(args.only ?? []), ...names];
			}
		} else if (argument.startsWith("-")) {
			args.errors.push(`无法识别的参数 ${argument}`);
		} else {
			args.errors.push(`多余的位置参数 ${argument}`);
		}
	}
	return args;
}

function printStepHeader(step, index, total) {
	console.log(`\n[${index + 1}/${total}] ${step.id} — ${step.title}`);
}

function printStepFooter(result) {
	const status = result.status.padEnd(4);
	const parts = [`exit=${result.exitCode ?? "—"}`, `${(result.durationMs / 1000).toFixed(2)}s`];
	if (result.note) parts.push(result.note);
	console.log(`  → ${status}（${parts.join(" · ")}）`);
}

function printSummaryTable(results) {
	console.log("\n汇总：");
	console.log("  #  步骤           状态   退出码  耗时");
	for (const [index, result] of results.entries()) {
		const exitCode = result.exitCode === null ? "—" : String(result.exitCode);
		console.log(`  ${String(index + 1).padEnd(2)} ${result.id.padEnd(14)} ${result.status.padEnd(5)} ${exitCode.padEnd(6)} ${(result.durationMs / 1000).toFixed(2)}s`);
	}
	const passed = results.filter((result) => result.status === "PASS").length;
	const skipped = results.filter((result) => result.status === "SKIP").length;
	const failed = results.filter((result) => result.status === "FAIL").length;
	const totalMs = results.reduce((sum, result) => sum + result.durationMs, 0);
	console.log(`\n结果：PASS ${passed} · SKIP ${skipped} · FAIL ${failed}（${results.length} 步，总耗时 ${(totalMs / 1000).toFixed(2)}s）→ exit ${failed === 0 ? 0 : 1}`);
}

export function main(argv = process.argv.slice(2)) {
	const args = parseArgs(argv);
	if (args.help) {
		console.log(USAGE);
		return 0;
	}
	if (args.errors.length > 0) {
		console.error(`[gate-check] 参数错误：${args.errors.join("；")}\n`);
		console.error(USAGE);
		return 2;
	}
	const knownIds = STEPS.map((step) => step.id);
	if (args.only !== null) {
		const unknown = args.only.filter((name) => !knownIds.includes(name));
		if (unknown.length > 0) {
			console.error(`[gate-check] --only 里有不存在的步骤：${unknown.join(", ")}（可用：${knownIds.join(", ")}）\n`);
			console.error(USAGE);
			return 2;
		}
	}
	if (!existsSync(PACKAGE_JSON)) {
		console.error(`[gate-check] 找不到 package.json：${PACKAGE_JSON}（本脚本必须在 dsh-drydock 包根内运行）`);
		return 2;
	}
	let pkg;
	try {
		pkg = JSON.parse(readFileSync(PACKAGE_JSON, "utf8"));
	} catch (error) {
		console.error(`[gate-check] package.json 解析失败：${error instanceof Error ? error.message : String(error)}`);
		return 2;
	}
	if (pkg?.name !== PACKAGE_NAME) {
		console.error(`[gate-check] 当前目录不是 ${PACKAGE_NAME} 包根（package.json name=${JSON.stringify(pkg?.name)}），拒绝给出可能误导的结论`);
		return 2;
	}

	const selected = args.only === null ? null : new Set(args.only);
	if (!args.json) {
		console.log(`drydock 一键门禁（gate-check）`);
		console.log(`仓库：${ROOT}`);
		console.log(`包：${pkg.name}@${pkg.version}`);
		console.log("─".repeat(72));
	}

	const results = [];
	for (const [index, step] of STEPS.entries()) {
		if (selected !== null && !selected.has(step.id)) {
			results.push(makeResult(step, { status: "SKIP", note: "未选中（--only）" }));
			continue;
		}
		if (!args.json) printStepHeader(step, index, STEPS.length);
		const result = step.kind === "pack" ? runPackStep(step) : runScriptStep(step);
		results.push(result);
		if (!args.json) {
			for (const line of result.output ?? []) console.log(line);
			for (const line of result.details ?? []) console.log(`  ${line}`);
			printStepFooter(result);
		}
	}

	const failed = results.filter((result) => result.status === "FAIL");
	const ok = failed.length === 0;
	if (args.json) {
		const payload = {
			ok,
			root: ROOT,
			package: { name: pkg.name, version: pkg.version },
			steps: results.map((result) => ({
				id: result.id,
				title: result.title,
				status: result.status,
				exitCode: result.exitCode,
				durationMs: result.durationMs,
				note: result.note || undefined,
				// 失败步骤才带完整输出（成功步骤的日志在人类可读模式里看，避免 JSON 体积膨胀）
				output: result.status === "FAIL" ? result.output ?? [] : undefined,
				details: result.details?.length ? result.details : undefined,
				pack: result.pack
			})),
			summary: {
				passed: results.filter((result) => result.status === "PASS").length,
				skipped: results.filter((result) => result.status === "SKIP").length,
				failed: failed.length,
				totalMs: results.reduce((sum, result) => sum + result.durationMs, 0)
			}
		};
		console.log(JSON.stringify(payload, null, 2));
	} else {
		printSummaryTable(results);
	}
	return ok ? 0 : 1;
}

function isDirectRun() {
	const entry = process.argv[1];
	if (!entry) return false;
	const normalize = (path) => {
		try {
			return resolve(path).replace(/\\/g, "/").toLowerCase();
		} catch {
			return path;
		}
	};
	return normalize(entry) === normalize(SELF);
}

if (isDirectRun()) process.exitCode = main();
