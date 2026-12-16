/**
 * backup-bundle.mjs — B1「备份产物自带救援控制台」的备份包构造器（1.2.0）。
 *
 * 目标：每次事务化卸载前，在 `<profile>/.plugin-manager/backups/<id>/` 生成一份
 * **可独立恢复**的备份目录：manifest（sha256 清单）+ 白名单文件副本 + `rescue/`
 * 零依赖救援脚本 + 中文恢复说明 + README。用户在 DSH 完全起不来、插件树被毁时，
 * 只要手里有这份目录（+ 任意 Node ≥ 20），就能自己恢复出可启动的 profile。
 *
 * 硬约束（对应施工方案 §3.4.4 / 断言 B1-01…B1-09）：
 *   - 白名单只允许 `BACKUP_FILES`；**绝不**打包依赖树、凭据文件、会话数据；
 *   - schema 固定 `drydock-backup/1`，每个文件记 `rel` / `sha256` / `bytes`；
 *   - 保留最近 `BACKUP_KEEP_BUNDLES` 份，**只在新包成功之后**清理旧包（绝不删用户拷走的包）；
 *   - best-effort：任何失败都返回 `{ ok:false, bundlePath:null, message }`，**不抛异常**，
 *     调用方（`uninstallOne`）只记日志、不阻断卸载。
 *
 * 本模块只依赖 Node 内置模块（fs / crypto / path / url），不 import 任何 drydock 逻辑，
 * 保证即使插件树坏了，救援模板也已被复制进备份包。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** 备份包 manifest 的 schema 字面量（修改即不兼容；救援脚本按同值校验）。 */
export const BACKUP_SCHEMA = "drydock-backup/1";
/** 每个 profile 最多保留的备份包数量（清理只在新包成功后执行）。 */
export const BACKUP_KEEP_BUNDLES = 10;
/**
 * 白名单（相对 profile 根，存在才拷）。
 * 刻意**不含** `node_modules/`、凭据文件、会话目录、下载目录：
 * 依赖跨机不可复用（恢复后重建更可靠），凭据与会话属于隐私数据，永不入包。
 */
export const BACKUP_FILES = Object.freeze([
	"package.json",
	"cordis.patch.yml",
	"pnpm-lock.yaml",
	"pnpm-workspace.yaml",
	"plugin-manager.json"
]);

/** 救援模板来源目录（`assets/`；npm 包需把 `assets` 写进 package.json 的 files）。 */
const ASSETS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "assets");
/** 要复制进备份包的救援模板（source → 包内目标名；宿主文件名保持 ASCII，避免 CI tar 编码坑）。 */
const RESCUE_ASSETS = Object.freeze([
	{ source: "rescue.mjs", target: "rescue.mjs" },
	{ source: "rescue-readme.zh-CN.md", target: "如何恢复.md" }
]);

const defaultFs = { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync };

function sha256Of(buffer) {
	return createHash("sha256").update(buffer).digest("hex");
}

/** UTC `YYYYMMDD-HHMMSS`（备份包 id 的前缀，也是目录名排序依据）。 */
function stampOf(date) {
	const pad = (value) => String(value).padStart(2, "0");
	return [
		`${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}`,
		`${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`
	].join("-");
}

/** 把 `now` 参数（Date / 返回 Date 的函数 / 无）规整成一个有效 Date。 */
function normalizeNow(now) {
	let value;
	try {
		value = typeof now === "function" ? now() : now;
	} catch {
		value = null;
	}
	if (value instanceof Date && Number.isFinite(value.getTime())) return value;
	return new Date();
}

/** profile 名：优先 profile package.json 的 name，读不到回退目录名。 */
function profileNameOf(fs, profileDir) {
	try {
		const manifest = JSON.parse(fs.readFileSync(join(profileDir, "package.json"), "utf8"));
		if (typeof manifest?.name === "string" && manifest.name !== "") return manifest.name;
	} catch {
		/* 读不到就回退目录名 */
	}
	try {
		return basename(resolve(profileDir));
	} catch {
		return "profile";
	}
}

/** 生成 README.txt 正文（中文；不含任何凭据字样，B1-07 要求包内 0 命中）。 */
function readmeText(manifest) {
	const files = manifest.files.map((entry) => `  - ${entry.rel}（${entry.bytes} 字节，sha256 ${entry.sha256}）`).join("\n");
	return [
		`drydock 备份包 ${manifest.id}`,
		"",
		`类型：${manifest.kind}`,
		`创建时间：${manifest.createdAt}`,
		`引擎：${manifest.engine?.form ?? "unknown"} / ${manifest.engine?.kernelVersion ?? "未知"}`,
		"",
		"这份备份自带零依赖救援控制台，不需要 DSH、不需要 drydock：",
		"",
		"  1) 先看：      node rescue/rescue.mjs --list",
		"  2) 再校验：    node rescue/rescue.mjs --check",
		"  3) 预览恢复：  node rescue/rescue.mjs --restore --target <profileDir> --dry-run",
		"  4) 确认后写入：node rescue/rescue.mjs --restore --target <profileDir> --apply",
		"",
		"详细步骤（含没有 Node 时的手动复制方法）见 rescue/如何恢复.md。",
		"恢复后必须重建依赖：dsh plugin --profile <名> install（或 pnpm install）。",
		"",
		"包含的文件（白名单）：",
		files === "" ? "  （无）" : files,
		"",
		"说明：包内不含依赖树、凭据文件与会话数据；恢复只写上面这些白名单文件。",
		""
	].join("\n");
}

/**
 * 清理旧备份包：只处理「名字像本模块产物」且 manifest schema 匹配的目录，
 * 按目录名（时间戳前缀）从新到旧保留 `keep` 份。调用方保证它只在新包成功后调用。
 */
function pruneOldBundles(fs, backupsRoot, keep, keepId) {
	const pruned = [];
	let entries;
	try {
		entries = fs.readdirSync(backupsRoot, { withFileTypes: true });
	} catch {
		return pruned;
	}
	const candidates = entries
		.filter((entry) => entry.isDirectory() && /^\d{8}-\d{6}-/.test(entry.name))
		.map((entry) => entry.name)
		.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
	for (const name of candidates.slice(keep)) {
		if (name === keepId) continue;
		const dir = join(backupsRoot, name);
		let manifest = null;
		try {
			manifest = JSON.parse(fs.readFileSync(join(dir, "manifest.json"), "utf8"));
		} catch {
			continue;
		}
		if (manifest?.schema !== BACKUP_SCHEMA) continue;
		try {
			fs.rmSync(dir, { recursive: true, force: true });
			pruned.push(name);
		} catch {
			/* 删不掉就留着：清理失败不影响新包与卸载 */
		}
	}
	return pruned;
}

/**
 * 创建一份备份包。同步、best-effort、绝不抛异常。
 *
 * @param {object} options
 * @param {string} options.profileDir 目标 profile 目录（绝对路径优先）
 * @param {string} [options.kind] 备份类型（默认 "uninstall"）
 * @param {string[]} [options.packageNames] 本次卸载涉及的包名
 * @param {string|null} [options.engineVersion] DSH 内核版本（取不到给 null，不编版本号）
 * @param {string|null} [options.form] 宿主形态（web / desktop / unknown）
 * @param {(() => Date) | Date} [options.now] 时钟（测试注入）
 * @param {object} [options.fsx] 文件系统面覆盖（测试注入失败场景）
 * @returns {{ ok: boolean, bundlePath: string|null, message: string, pruned?: string[] }}
 */
export function createBackupBundle(options = {}) {
	const fs = { ...defaultFs, ...(options?.fsx ?? {}) };
	const { profileDir } = options ?? {};
	const kind = typeof options?.kind === "string" && options.kind !== "" ? options.kind : "uninstall";
	const packageNames = Array.isArray(options?.packageNames) ? options.packageNames.filter((name) => typeof name === "string" && name !== "") : [];
	const engineVersion = typeof options?.engineVersion === "string" && options.engineVersion !== "" ? options.engineVersion : null;
	const form = typeof options?.form === "string" && options.form !== "" ? options.form : "unknown";
	try {
		if (typeof profileDir !== "string" || profileDir === "") {
			return { ok: false, bundlePath: null, message: "未提供 profile 目录，跳过备份包创建。" };
		}
		const profile = resolve(profileDir);
		if (!fs.existsSync(profile)) {
			return { ok: false, bundlePath: null, message: `profile 目录不存在，跳过备份包创建：${profile}` };
		}
		const date = normalizeNow(options?.now);
		const id = `${stampOf(date)}-${kind}-${randomBytes(3).toString("hex")}`;
		const backupsRoot = join(profile, ".plugin-manager", "backups");
		const bundleDir = join(backupsRoot, id);
		fs.mkdirSync(join(bundleDir, "files"), { recursive: true });
		fs.mkdirSync(join(bundleDir, "rescue"), { recursive: true });
		// 1) 白名单文件字节副本 + sha256 清单
		const files = [];
		for (const rel of BACKUP_FILES) {
			const source = join(profile, ...rel.split("/"));
			if (!fs.existsSync(source)) continue;
			const bytes = fs.readFileSync(source);
			const destination = join(bundleDir, "files", ...rel.split("/"));
			fs.mkdirSync(dirname(destination), { recursive: true });
			fs.writeFileSync(destination, bytes);
			files.push({ rel, sha256: sha256Of(bytes), bytes: bytes.length });
		}
		if (files.length === 0) {
			throw new Error("白名单文件一个都没找到（profile 目录可能不完整），已放弃本次备份包");
		}
		// 2) 救援模板（复制到包内：插件树以后坏了也不影响已生成的备份）
		for (const asset of RESCUE_ASSETS) {
			const source = join(ASSETS_DIR, asset.source);
			if (!fs.existsSync(source)) {
				throw new Error(`缺少救援模板 assets/${asset.source}（npm 包的 files 是否漏了 assets/？）`);
			}
			fs.copyFileSync(source, join(bundleDir, "rescue", asset.target));
		}
		// 3) manifest（schema 固定；凭据明确标注未入包）
		const manifest = {
			schema: BACKUP_SCHEMA,
			id,
			kind,
			createdAt: date.toISOString(),
			// enginePort 取不到就写 null：本模块不读宿主端口，宁可空着也不编数字。
			profile: { name: profileNameOf(fs, profile), enginePort: null },
			engine: { kernelVersion: engineVersion, form },
			packageNames,
			files,
			credentials: {
				included: false,
				policy: `白名单：${BACKUP_FILES.join("、")}；凭据文件与会话数据永不入包。`
			},
			restoreHint: "node rescue/rescue.mjs --restore --target <profileDir> --dry-run"
		};
		fs.writeFileSync(join(bundleDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
		fs.writeFileSync(join(bundleDir, "README.txt"), readmeText(manifest), "utf8");
		// 4) 写后自检：逐个 sha256 校验（manifest 写错就立刻暴露，别留给未来的用户）
		for (const entry of files) {
			const actual = sha256Of(fs.readFileSync(join(bundleDir, "files", ...entry.rel.split("/"))));
			if (actual !== entry.sha256) throw new Error(`备份包自检失败：${entry.rel} 的 sha256 与 manifest 不一致`);
		}
		// 5) 只在新包成功后清理旧包
		const pruned = pruneOldBundles(fs, backupsRoot, BACKUP_KEEP_BUNDLES, id);
		return {
			ok: true,
			bundlePath: bundleDir,
			message: `备份包已创建：${id}（${files.length} 个文件${packageNames.length > 0 ? `，涉及 ${packageNames.join(", ")}` : ""}）${pruned.length > 0 ? `；清理旧包 ${pruned.length} 个` : ""}`,
			pruned
		};
	} catch (error) {
		return { ok: false, bundlePath: null, message: `备份包创建失败（不阻断卸载）：${error instanceof Error ? error.message : String(error)}` };
	}
}

/**
 * 只读：列出某 profile 下已生成的备份包摘要（按时间从新到旧）。
 * 供排查/未来 UI 使用；不写盘、不清理。
 */
export function listBackupBundles(profileDir) {
	try {
		const backupsRoot = join(resolve(profileDir), ".plugin-manager", "backups");
		if (!existsSync(backupsRoot)) return [];
		return readdirSync(backupsRoot, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => {
				try {
					const manifest = JSON.parse(readFileSync(join(backupsRoot, entry.name, "manifest.json"), "utf8"));
					if (manifest?.schema !== BACKUP_SCHEMA) return null;
					return {
						id: entry.name,
						kind: manifest.kind,
						createdAt: manifest.createdAt,
						files: Array.isArray(manifest.files) ? manifest.files.length : 0,
						bundlePath: join(backupsRoot, entry.name)
					};
				} catch {
					return null;
				}
			})
			.filter((item) => item !== null)
			.sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
	} catch {
		return [];
	}
}
