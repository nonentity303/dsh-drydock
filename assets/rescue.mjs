#!/usr/bin/env node
/**
 * rescue.mjs — 备份包自带的零依赖救援控制台（B1，schema drydock-backup/1）。
 *
 * 为什么存在：DSH 彻底起不来、插件目录被毁、甚至 drydock 自己已被卸载时，
 * 用户手里这份备份仍然要能恢复出一个可启动的 profile。所以本文件：
 *   1. 只用 Node 内置模块（零第三方依赖），要求 Node >= 20；
 *   2. 不 import 任何 drydock 模块（自成一体：插件树坏了也照跑）；
 *   3. 只写 manifest 白名单里的文件，绝不删 node_modules、绝不碰凭据与会话数据；
 *   4. 恢复前强制先看 `--dry-run`；`--apply` 会先写 `.pre-restore-<ts>` 副本再写回。
 *
 * 用法：
 *   node rescue/rescue.mjs --list
 *   node rescue/rescue.mjs --check
 *   node rescue/rescue.mjs --restore --target <profileDir> --dry-run
 *   node rescue/rescue.mjs --restore --target <profileDir> --apply
 *   node rescue/rescue.mjs --help
 *
 * 退出码：0 = 成功；1 = 校验或恢复失败；2 = 用法错误 / Node 低于 20。
 *
 * 测试约定：导出 `main(argv, io)`，io 可注入 fs / 输出 / 时钟 / Node 版本；
 * 只有直接 `node rescue.mjs`（process.argv[1] 指向本文件）时才真的执行。
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** manifest 的 schema 字面量（与 lib/backup-bundle.mjs 的 BACKUP_SCHEMA 同值；本文件不 import 它）。 */
export const RESCUE_SCHEMA = "drydock-backup/1";
/** 本脚本要求的最低 Node 主版本。 */
export const MIN_NODE_MAJOR = 20;
/**
 * 恢复白名单（C-08）：只允许恢复/写入这些相对 profile 根的文件，**与 lib/backup-bundle.mjs 的 BACKUP_FILES 同值**。
 * rescue.mjs 是独立零依赖脚本（不 import 任何 drydock 模块），所以这里必须硬编码；改清单需两处同步。
 */
export const RESTORE_WHITELIST = Object.freeze([
	"package.json",
	"cordis.patch.yml",
	"pnpm-lock.yaml",
	"pnpm-workspace.yaml",
	"plugin-manager.json"
]);

const USAGE = [
	"备份包救援控制台（零依赖，Node >= 20）",
	"",
	"用法：",
	"  node rescue/rescue.mjs --list",
	"      列出本备份包的摘要（创建时间、类型、文件数、引擎版本）。",
	"  node rescue/rescue.mjs --check",
	"      逐个文件核对 sha256；任一不一致即 exit 1。",
	"  node rescue/rescue.mjs --restore --target <profileDir> --dry-run",
	"      只预览：将恢复 / 跳过 / 冲突 的文件，不写任何文件。",
	"  node rescue/rescue.mjs --restore --target <profileDir> --apply",
	"      先写 .pre-restore-<ts> 副本，再按 manifest 写回并逐个校验 sha256。",
	"  node rescue/rescue.mjs --help",
	"      显示本帮助。",
	"",
	"可选：--bundle <备份包目录>（默认取本脚本所在目录的上一级）。",
	"退出码：0 成功 / 1 校验或恢复失败 / 2 用法错误或 Node 低于 20。"
].join("\n");

/** 默认文件系统面（测试可注入同名函数替换）。 */
const defaultFs = { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync };

/** 本文件所在位置：bundle/rescue/rescue.mjs → bundle 根。 */
function defaultBundleDir() {
	try {
		return dirname(dirname(fileURLToPath(import.meta.url)));
	} catch {
		return process.cwd();
	}
}

function defaultIo() {
	return {
		fs: defaultFs,
		out: (line) => console.log(line),
		err: (line) => console.error(line),
		now: () => new Date(),
		nodeVersion: process.versions?.node ?? "0.0.0",
		bundleDir: defaultBundleDir()
	};
}

/** Node 主版本号；解析不出返回 0（= 不支持）。 */
function majorOf(version) {
	const major = Number.parseInt(String(version ?? "").split(".")[0] ?? "", 10);
	return Number.isFinite(major) ? major : 0;
}

function sha256Of(buffer) {
	return createHash("sha256").update(buffer).digest("hex");
}

/** 读文件并算 sha256；读不到时返回 { error } 而不是抛异常。 */
function hashFile(fs, file) {
	try {
		return { sha256: sha256Of(fs.readFileSync(file)), error: null };
	} catch (error) {
		return { sha256: null, error: error instanceof Error ? error.message : String(error) };
	}
}

/** `--pre-restore-<ts>` 用的时间戳：UTC `YYYYMMDD-HHMMSS`。 */
function timestampOf(date) {
	const pad = (value) => String(value).padStart(2, "0");
	return [
		`${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}`,
		`${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`
	].join("-");
}

/**
 * manifest 里的相对路径只允许「普通相对路径」：拒绝绝对路径、盘符、`..`。
 * 返回规范化的 `a/b` 形式；不安全返回 null。
 */
function safeRel(rel) {
	if (typeof rel !== "string" || rel === "") return null;
	const normalized = rel.replace(/\\/g, "/");
	if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) return null;
	const parts = normalized.split("/");
	if (parts.length === 0) return null;
	for (const part of parts) {
		if (part === "" || part === "." || part === "..") return null;
	}
	return normalized;
}

/**
 * C-08：恢复路径白名单校验——必须先是通过 safeRel 的安全相对路径，再命中 RESTORE_WHITELIST。
 * 返回规范化的 `a/b` 路径；不安全或不在白名单内 → null（调用方必须拒绝，不能拿它拼目标路径）。
 */
export function safeRestoreRel(rel) {
	const normalized = safeRel(rel);
	if (normalized === null || !RESTORE_WHITELIST.includes(normalized)) return null;
	return normalized;
}

function parseArgs(argv) {
	const options = { command: null, target: null, dryRun: false, apply: false, bundle: null, help: false, error: null };
	const args = Array.isArray(argv) ? argv : [];
	const setCommand = (command) => {
		if (options.command !== null && options.command !== command) {
			options.error = `一次只能跑一个动作（已经指定 ${options.command}，又出现 ${command}）。`;
			return;
		}
		options.command = command;
	};
	for (let index = 0; index < args.length; index += 1) {
		const arg = String(args[index] ?? "");
		if (arg === "--help" || arg === "-h") {
			options.help = true;
		} else if (arg === "--list" || arg === "--check" || arg === "--restore") {
			setCommand(arg.slice(2));
		} else if (arg === "--dry-run") {
			options.dryRun = true;
		} else if (arg === "--apply") {
			options.apply = true;
		} else if (arg === "--target" || arg === "--bundle") {
			const value = args[index + 1];
			if (typeof value !== "string" || value === "" || value.startsWith("-")) {
				options.error = `${arg} 后面缺少目录路径。`;
				break;
			}
			if (arg === "--target") options.target = value;
			else options.bundle = value;
			index += 1;
		} else {
			options.error = `未知参数：${arg}`;
			break;
		}
	}
	if (options.error === null && options.dryRun && options.apply) {
		options.error = "--dry-run 与 --apply 不能同时给（先预览，再决定是否写入）。";
	}
	return options;
}

/** 读 manifest.json；失败返回 { error }。 */
function loadManifest(fs, bundleDir) {
	const manifestPath = join(bundleDir, "manifest.json");
	if (!fs.existsSync(manifestPath)) return { manifest: null, error: `找不到 manifest.json：${manifestPath}` };
	let manifest;
	try {
		manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
	} catch (error) {
		return { manifest: null, error: `manifest.json 无法解析：${error instanceof Error ? error.message : String(error)}` };
	}
	if (manifest?.schema !== RESCUE_SCHEMA) {
		return { manifest: null, error: `manifest schema 不是 ${RESCUE_SCHEMA}（实际 ${String(manifest?.schema)}），本脚本拒绝处理。` };
	}
	if (!Array.isArray(manifest.files)) return { manifest: null, error: "manifest.files 不是数组。" };
	// C-08：整份 manifest 先过白名单门禁（任何一条越界/白名单外路径 → 整包拒绝，fail-closed）
	for (const entry of manifest.files) {
		const rel = safeRel(entry?.rel);
		if (rel === null) {
			return { manifest: null, error: `manifest 里的路径不安全（绝对路径、盘符、空路径或含 ..）：${String(entry?.rel)}，拒绝处理。` };
		}
		if (!RESTORE_WHITELIST.includes(rel)) {
			return { manifest: null, error: `manifest 里的路径不在恢复白名单内：${rel}（白名单：${RESTORE_WHITELIST.join("、")}），拒绝处理。` };
		}
	}
	return { manifest, error: null };
}

function printManualCopy(io, nodeVersion) {
	io.err(`请用 Node ≥20：当前 Node 版本 ${nodeVersion} 太低，救援脚本无法运行。`);
	io.err("没有 / 不能装 Node 时，可手动复制恢复（不需要任何脚本）：");
	io.err("  1) 打开本备份包的 files/ 目录；");
	io.err("  2) 把里面的每个文件复制到目标 profile 目录（例如 .../profiles/web/）的同名位置；");
	io.err("  3) 覆盖前先把目标处的原文件改名为 *.bak 自行留底；");
	io.err("  4) 恢复后重建依赖：dsh plugin --profile <名> install（或在该 profile 目录执行 pnpm install）。");
	io.err("说明：备份包不含 node_modules，依赖必须重建；凭据文件与会话数据从不入包。");
}

function commandList(io, manifest, bundleDir) {
	io.out(`备份包：${bundleDir}`);
	io.out(`schema：${manifest.schema}`);
	io.out(`id：${String(manifest.id)}`);
	io.out(`类型（kind）：${String(manifest.kind)}`);
	io.out(`创建时间：${String(manifest.createdAt)}`);
	const kernelVersion = manifest.engine?.kernelVersion === null || manifest.engine?.kernelVersion === undefined ? "未知" : String(manifest.engine.kernelVersion);
	io.out(`引擎：${String(manifest.engine?.form ?? "unknown")} / ${kernelVersion}`);
	const names = Array.isArray(manifest.packageNames) ? manifest.packageNames : [];
	io.out(`涉及插件：${names.length === 0 ? "（无）" : names.join(", ")}`);
	const totalBytes = manifest.files.reduce((sum, entry) => sum + (Number.isFinite(entry?.bytes) ? entry.bytes : 0), 0);
	io.out(`文件数：${manifest.files.length}（共 ${totalBytes} 字节）`);
	for (const entry of manifest.files) {
		io.out(`  - ${String(entry?.rel)}  ${String(entry?.sha256)}  ${String(entry?.bytes)} 字节`);
	}
	io.out(`恢复提示：${String(manifest.restoreHint ?? "node rescue/rescue.mjs --restore --target <profileDir> --dry-run")}`);
	return 0;
}

function commandCheck(io, manifest, bundleDir) {
	let failures = 0;
	for (const entry of manifest.files) {
		const rel = safeRel(entry?.rel);
		if (rel === null) {
			io.err(`失败：manifest 里的路径不安全：${String(entry?.rel)}`);
			failures += 1;
			continue;
		}
		// C-08：只校验恢复白名单内的文件（与 loadManifest/buildRestorePlan 同口径；纵深防御）
		if (!RESTORE_WHITELIST.includes(rel)) {
			io.err(`失败：manifest 里的路径不在恢复白名单内：${rel}`);
			failures += 1;
			continue;
		}
		const file = join(bundleDir, "files", ...rel.split("/"));
		const actual = hashFile(io.fs, file);
		if (actual.error !== null) {
			io.err(`失败：${rel} 读不到（${actual.error}）`);
			failures += 1;
			continue;
		}
		if (actual.sha256 !== entry.sha256) {
			io.err(`失败：${rel} sha256 不一致（manifest ${String(entry.sha256)}，实际 ${actual.sha256}）`);
			failures += 1;
			continue;
		}
		io.out(`OK：${rel}  sha256 ${actual.sha256}`);
	}
	if (failures > 0) {
		io.err(`校验失败：${failures}/${manifest.files.length} 个文件不一致或不可读。`);
		return 1;
	}
	io.out(`校验通过：${manifest.files.length} 个文件的 sha256 全部一致。`);
	return 0;
}

/**
 * 生成恢复计划（只读，不写盘）：
 *   restore = 目标缺失或内容不同（会写回）
 *   skip    = 目标已与 manifest 一致（幂等）
 *   conflict= 备份内文件损坏 / 路径不安全 / 目标同名是目录（--apply 会中止）
 */
function buildRestorePlan(io, manifest, bundleDir, targetDir) {
	const plan = [];
	for (const entry of manifest.files) {
		const row = { rel: entry?.rel, sha256: entry?.sha256, src: null, dst: null, status: "restore", reason: null };
		const rel = safeRel(entry?.rel);
		if (rel === null) {
			row.status = "conflict";
			row.reason = "manifest 里的相对路径不安全（绝对路径或含 ..）";
			plan.push(row);
			continue;
		}
		// C-08：恢复路径必须在 BACKUP_FILES 白名单内（白名单外 → 冲突，--apply 中止且不写任何文件）
		if (!RESTORE_WHITELIST.includes(rel)) {
			row.status = "conflict";
			row.reason = `路径不在恢复白名单内（只允许 ${RESTORE_WHITELIST.join("、")}）`;
			plan.push(row);
			continue;
		}
		row.src = join(bundleDir, "files", ...rel.split("/"));
		row.dst = join(targetDir, ...rel.split("/"));
		const source = hashFile(io.fs, row.src);
		if (source.error !== null) {
			row.status = "conflict";
			row.reason = `备份内文件读不到：${source.error}`;
			plan.push(row);
			continue;
		}
		if (source.sha256 !== entry.sha256) {
			row.status = "conflict";
			row.reason = "备份内文件 sha256 与 manifest 不一致（备份已损坏）";
			plan.push(row);
			continue;
		}
		if (!io.fs.existsSync(row.dst)) {
			row.status = "restore";
			row.reason = "目标缺失";
			plan.push(row);
			continue;
		}
		let stat;
		try {
			stat = io.fs.statSync(row.dst);
		} catch (error) {
			row.status = "conflict";
			row.reason = `目标文件读不到：${error instanceof Error ? error.message : String(error)}`;
			plan.push(row);
			continue;
		}
		if (stat.isDirectory()) {
			row.status = "conflict";
			row.reason = "目标同名路径是一个目录";
			plan.push(row);
			continue;
		}
		const target = hashFile(io.fs, row.dst);
		if (target.error !== null) {
			row.status = "conflict";
			row.reason = `目标文件读不到：${target.error}`;
			plan.push(row);
			continue;
		}
		row.status = target.sha256 === entry.sha256 ? "skip" : "restore";
		row.reason = target.sha256 === entry.sha256 ? "目标已一致" : "目标内容不同（会先写 .pre-restore 副本）";
		plan.push(row);
	}
	return plan;
}

function printPlan(io, plan, targetDir) {
	const label = { restore: "将恢复", skip: "跳过", conflict: "冲突" };
	io.out(`恢复预览 → ${targetDir}`);
	for (const row of plan) {
		const reason = row.reason === null ? "" : `（${row.reason}）`;
		io.out(`  [${label[row.status] ?? row.status}] ${String(row.rel)}${reason}`);
	}
	const count = (status) => plan.filter((row) => row.status === status).length;
	io.out(`合计：将恢复 ${count("restore")} 个 / 跳过 ${count("skip")} 个 / 冲突 ${count("conflict")} 个；本次没有写入任何文件。`);
}

function commandRestore(io, options) {
	if (typeof options.target !== "string" || options.target === "") {
		io.err("--restore 需要 --target <profileDir>（恢复到哪里）。");
		return 2;
	}
	const targetDir = resolve(options.target);
	const bundleDir = resolve(options.bundle ?? io.bundleDir);
	const loaded = loadManifest(io.fs, bundleDir);
	if (loaded.error !== null) {
		io.err(`无法恢复：${loaded.error}`);
		return 1;
	}
	const plan = buildRestorePlan(io, loaded.manifest, bundleDir, targetDir);
	const conflicts = plan.filter((row) => row.status === "conflict");
	const todo = plan.filter((row) => row.status === "restore");
	if (!options.apply) {
		printPlan(io, plan, targetDir);
		if (conflicts.length > 0) io.out("注意：存在冲突，--apply 会中止且不写任何文件；请先处理上面的冲突。");
		return 0;
	}
	if (conflicts.length > 0) {
		for (const row of conflicts) io.err(`冲突：${String(row.rel)}（${row.reason}）`);
		io.err("恢复中止：存在冲突，未写入任何文件。");
		return 1;
	}
	if (todo.length === 0) {
		io.out(`noop：目标已与备份一致（${plan.length} 个文件全部跳过），未写入任何文件。`);
		return 0;
	}
	let failures = 0;
	const preRestored = [];
	const stamp = timestampOf(io.now());
	for (const row of todo) {
		try {
			// C-08 纵深防御：写盘前再校验 rel 命中白名单、dst 解析后仍在 targetDir 内（防 plan 被篡改/未来回归）
			const rel = safeRestoreRel(row.rel);
			const dstAbs = typeof row.dst === "string" && row.dst !== "" ? resolve(row.dst) : null;
			if (rel === null || dstAbs === null || !dstAbs.startsWith(targetDir + sep)) {
				io.err(`失败：${String(row.rel)} 不在恢复白名单内或目标路径越界，拒绝写入。`);
				failures += 1;
				continue;
			}
			io.fs.mkdirSync(dirname(row.dst), { recursive: true });
			if (io.fs.existsSync(row.dst)) {
				const copyPath = `${row.dst}.pre-restore-${stamp}`;
				io.fs.copyFileSync(row.dst, copyPath);
				preRestored.push(copyPath);
			}
			io.fs.writeFileSync(row.dst, io.fs.readFileSync(row.src));
			const after = hashFile(io.fs, row.dst);
			if (after.error !== null || after.sha256 !== row.sha256) {
				io.err(`失败：${String(row.rel)} 写回后 sha256 校验不一致。`);
				failures += 1;
				continue;
			}
			io.out(`已恢复：${String(row.rel)}`);
		} catch (error) {
			io.err(`失败：${String(row.rel)} 写回异常（${error instanceof Error ? error.message : String(error)}）`);
			failures += 1;
		}
	}
	if (failures > 0) {
		io.err(`恢复未完成：${failures}/${todo.length} 个文件失败；已写入的文件保留（可重跑 --apply 续做）。`);
		return 1;
	}
	io.out(`已恢复 ${todo.length} 个文件 → ${targetDir}`);
	if (preRestored.length > 0) {
		io.out(`恢复前副本 ${preRestored.length} 个（同目录 *.pre-restore-${stamp}），确认无误后可自行删除。`);
	}
	io.out("下一步：重建依赖 —— dsh plugin --profile <名> install（或在该 profile 目录执行 pnpm install）。");
	return 0;
}

/**
 * 入口：可注入 io 以便测试（fs / out / err / now / nodeVersion / bundleDir）。
 * @param {string[]} argv 不含 node 与脚本路径的参数
 * @param {object} [io]
 * @returns {number} 退出码
 */
export function main(argv, io) {
	const merged = { ...defaultIo(), ...(io ?? {}) };
	const options = parseArgs(argv);
	if (options.help) {
		merged.out(USAGE);
		return 0;
	}
	if (options.error !== null) {
		merged.err(options.error);
		merged.err(USAGE);
		return 2;
	}
	const nodeVersion = merged.nodeVersion;
	if (majorOf(nodeVersion) < MIN_NODE_MAJOR) {
		printManualCopy(merged, nodeVersion);
		return 2;
	}
	if (options.command === null) {
		merged.err("缺少动作：--list / --check / --restore / --help 之一。");
		merged.err(USAGE);
		return 2;
	}
	try {
		if (options.command === "restore") return commandRestore(merged, options);
		const bundleDir = resolve(options.bundle ?? merged.bundleDir);
		const loaded = loadManifest(merged.fs, bundleDir);
		if (loaded.error !== null) {
			merged.err(`无法处理：${loaded.error}`);
			return 1;
		}
		if (options.command === "list") return commandList(merged, loaded.manifest, bundleDir);
		return commandCheck(merged, loaded.manifest, bundleDir);
	} catch (error) {
		merged.err(`救援脚本异常：${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}
}

/** 直接运行（`node rescue.mjs`）才执行；被 import 时只导出 main。 */
function isDirectRun() {
	const entry = process.argv?.[1];
	if (typeof entry !== "string" || entry === "") return false;
	try {
		const self = fileURLToPath(import.meta.url);
		const a = resolve(entry);
		const b = resolve(self);
		return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
	} catch {
		return false;
	}
}

if (isDirectRun()) {
	process.exitCode = main(process.argv.slice(2));
}
