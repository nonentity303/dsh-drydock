/**
 * lib/rescue-external.mjs — 救援层外部化（E1）的复制 / 比对 / 原子刷新 / 清理（可注入 fs，纯路径推导）。
 *
 * 背景（2026-12-07 事故，见 `dev-docs/drydock-1.2-施工方案.md` §3.7.1）：
 * `dsh-drydock` 装在 `~/.dsh/profiles/web/node_modules/dsh-drydock`，包装 .vbs 也在 profile 里。
 * **`~/.dsh` 一被删，3081/3082 与自启同时失效** —— 「引擎起不来的时候，它还在」这条定位出现漏洞。
 *
 * 做法（§3.7.3）：
 *   - 外置根：Windows `%LOCALAPPDATA%\dsh-drydock\<version>\`；macOS `~/Library/Application Support/dsh-drydock/<version>/`；
 *     Linux `${XDG_DATA_HOME:-~/.local/share}/dsh-drydock/<version>/`；`--external-dir` 可整体覆盖。
 *   - `--install-autostart` 时把「最小运行集」（`package.json` + `bin/` + `lib/` + 运行期 `node_modules/yaml`）
 *     复制到外置根，包装 .vbs 也写在外置根，Run 键指向外置 .vbs。
 *   - 启动时三方比对（外置副本 / profile 内 / 自身 package.json）：版本或逐文件 sha256 不一致 → 原子刷新
 *     （同盘临时目录 + rename），失败只告警不阻断；外置副本缺失 → 回落 profile 内路径（保持 1.1.7 行为）。
 *
 * 本模块**不做注册表/进程操作**，也不 spawn 任何进程；fs 与时钟全部可注入（默认真实 fs / Date.now），
 * 因此 `test-rescue-external.mjs` 全程用临时目录 + 假 fs 跑，不写 `%LOCALAPPDATA%` 真目录。
 */
import { createHash } from "node:crypto";
import {
	copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync
} from "node:fs";
import { homedir as osHomedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

/** 外置副本的清单文件名（放在外置根里；不进 Run 键、不参与「最小运行集」）。 */
export const EXTERNAL_MANIFEST_NAME = ".external-manifest.json";
/** 外置安装标记（记录这份副本属于哪个 profile，供 `--uninstall` 判定能否清理）。 */
export const EXTERNAL_INSTALL_NAME = "external-install.json";
/** 外置根里的包装脚本名（与 profile 内的同名，便于人眼辨认）。 */
export const EXTERNAL_SHIM_NAMES = Object.freeze({ autostart: "open-boot-autostart.vbs", ui: "open-boot-ui.vbs" });
/** 最小运行集（相对包根）：测试/文档/构建物一律不复制。 */
export const MIN_RUNTIME_ENTRIES = Object.freeze(["package.json", "bin", "lib", "node_modules/yaml"]);
/** 其中必须存在的条目（缺一个就不能当救援层用）；`node_modules/yaml` 是可选运行期依赖。 */
export const REQUIRED_RUNTIME_ENTRIES = Object.freeze(["package.json", "bin", "lib"]);

/** 默认真实依赖（测试可整体替换）。 */
const REAL_DEPS = Object.freeze({
	fs: { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, copyFileSync },
	sha256: (buffer) => createHash("sha256").update(buffer).digest("hex"),
	now: () => Date.now(),
	pid: () => process.pid
});

function depsOf(deps = {}) {
	return {
		fs: deps.fs ?? REAL_DEPS.fs,
		sha256: deps.sha256 ?? REAL_DEPS.sha256,
		now: deps.now ?? REAL_DEPS.now,
		pid: deps.pid ?? REAL_DEPS.pid,
		platform: deps.platform ?? process.platform,
		env: deps.env ?? process.env,
		home: deps.home ?? osHomedir()
	};
}

/** 相对路径归一：`\` → `/`、去掉 `./` 与前导分隔符、拒绝 `..`。 */
function normalizeRel(entry) {
	const text = String(entry ?? "").trim().replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/^\/+/, "").replace(/\/+$/, "");
	if (text === "" || text.split("/").some((part) => part === "" || part === "." || part === "..")) return null;
	return text;
}

const relToAbs = (root, rel) => join(root, ...rel.split("/"));

/**
 * 外置根推导（纯函数）。
 * @param {object} [opts]
 * @param {string} [opts.version] 自身 package.json 的 version（版本目录）
 * @param {string|null} [opts.externalDir] `--external-dir` 覆盖（逃生口；企业环境禁止写 %LOCALAPPDATA%）
 * @param {string} [opts.platform]
 * @param {object} [opts.env] 默认 process.env
 * @param {string} [opts.home] 默认 os.homedir()
 * @returns {string}
 */
export function externalRootFor(opts = {}) {
	const { version = "0.0.0", externalDir = null, platform, env, home } = opts;
	if (typeof externalDir === "string" && externalDir.trim() !== "") return resolve(externalDir.trim());
	const safeVersion = /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(String(version)) ? String(version) : "unknown";
	const base = platform === "darwin"
		? join(home, "Library", "Application Support")
		: platform === "win32"
			? (typeof env.LOCALAPPDATA === "string" && env.LOCALAPPDATA.trim() !== "" ? resolve(env.LOCALAPPDATA.trim()) : join(home, "AppData", "Local"))
			: (typeof env.XDG_DATA_HOME === "string" && env.XDG_DATA_HOME.trim() !== "" ? resolve(env.XDG_DATA_HOME.trim()) : join(home, ".local", "share"));
	return join(base, "dsh-drydock", safeVersion);
}

/** 由 profile 名推导 profile 绝对路径（运行时解析：外置 .vbs 只写 ASCII 的 profile 名）。 */
export function profilePathForName(name, opts = {}) {
	const env = opts.env ?? process.env;
	const home = opts.home ?? osHomedir();
	const dshHome = typeof env.DSH_HOME === "string" && env.DSH_HOME.trim() !== ""
		? resolve(env.DSH_HOME.trim())
		: join(home, ".dsh");
	return join(dshHome, "profiles", name);
}

/**
 * profile 的「规范名」：仅当路径就是 `<DSH_HOME>/profiles/<name>` 且 name 是 ASCII 安全片段时返回 name。
 * 外置 .vbs 用 `--profile-name <name>`，从而正文不写任何非 ASCII 绝对路径（中文用户名不会乱码）。
 * @returns {string|null}
 */
export function profileNameOf(profileDir, opts = {}) {
	if (typeof profileDir !== "string" || profileDir.trim() === "") return null;
	const name = basename(resolve(profileDir));
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) return null;
	try {
		return resolve(profilePathForName(name, opts)) === resolve(profileDir) ? name : null;
	} catch {
		return null;
	}
}

/**
 * 收集最小运行集（相对包根的文件清单；**不复制** test/、docs/、构建物、`.github` 等）。
 * @returns {{files:string[], missing:string[], requiredMissing:string[]}}
 */
export function collectSourceFiles(opts = {}) {
	const { fs, } = depsOf(opts.deps);
	const sourceRoot = opts.sourceRoot;
	const entries = opts.entries ?? MIN_RUNTIME_ENTRIES;
	const files = [];
	const missing = [];
	const walk = (abs, rel) => {
		let stat;
		try { stat = fs.statSync(abs); } catch { missing.push(rel); return; }
		if (stat.isDirectory()) {
			let children = [];
			try { children = fs.readdirSync(abs); } catch { missing.push(rel); return; }
			for (const child of [...children].sort()) {
				if (child === ".bin" || child === ".cache") continue;
				walk(join(abs, child), `${rel}/${child}`);
			}
			return;
		}
		if (stat.isFile()) files.push(rel);
	};
	for (const entry of entries) {
		const rel = normalizeRel(entry);
		if (rel === null) continue;
		const abs = relToAbs(sourceRoot, rel);
		if (!fs.existsSync(abs)) { missing.push(rel); continue; }
		walk(abs, rel);
	}
	const required = REQUIRED_RUNTIME_ENTRIES.map((entry) => normalizeRel(entry));
	const requiredMissing = required.filter((rel) => missing.some((item) => item === rel || item.startsWith(`${rel}/`)));
	return { files, missing, requiredMissing };
}

/** 逐文件 sha256（`files` 为相对包根的路径）。 */
export function hashFiles({ root, files, deps = {} }) {
	const { fs, sha256 } = depsOf(deps);
	const hashes = {};
	const errors = [];
	for (const rel of files) {
		try { hashes[rel] = sha256(fs.readFileSync(relToAbs(root, rel))); }
		catch (error) { errors.push({ rel, error: error instanceof Error ? error.message : String(error) }); }
	}
	return { hashes, errors };
}

/** 读 package.json 的 version；坏 JSON/缺失 → null。 */
export function readPackageVersion({ root, rel = "package.json", deps = {} } = {}) {
	const { fs } = depsOf(deps);
	try {
		const parsed = JSON.parse(fs.readFileSync(relToAbs(root, rel), "utf8"));
		return typeof parsed?.version === "string" && parsed.version !== "" ? parsed.version : null;
	} catch { return null; }
}

/** 读外置清单；坏 JSON/缺失 → null。 */
export function readExternalManifest({ externalRoot, deps = {} } = {}) {
	const { fs } = depsOf(deps);
	try {
		const parsed = JSON.parse(fs.readFileSync(join(externalRoot, EXTERNAL_MANIFEST_NAME), "utf8"));
		if (parsed === null || typeof parsed !== "object" || typeof parsed.files !== "object" || parsed.files === null) return null;
		return parsed;
	} catch { return null; }
}

/**
 * 外置副本状态（`--autostart-status` 的 `external=ok|missing|stale`）。
 * 三方比对：外置副本版本 vs 自身版本；给了 `sourceRoot` 时再逐文件 sha256 对源副本比对
 * （=「外置副本与 pack 产物逐文件一致」的可证伪判据）。
 * @returns {{state:"ok"|"missing"|"stale", version:string|null, reason:string, root:string, files:number}}
 */
export function externalStatus({ externalRoot, selfVersion = null, sourceRoot = null, deps = {} } = {}) {
	const { fs, sha256 } = depsOf(deps);
	const result = { state: "missing", version: null, reason: "", root: externalRoot, files: 0 };
	if (typeof externalRoot !== "string" || externalRoot === "" || !fs.existsSync(join(externalRoot, "package.json"))) {
		result.reason = `外置副本不存在：${externalRoot}`;
		return result;
	}
	const version = readPackageVersion({ root: externalRoot, deps });
	if (version === null) {
		result.state = "stale";
		result.reason = `外置副本的 package.json 无法解析：${join(externalRoot, "package.json")}`;
		return result;
	}
	result.version = version;
	const manifest = readExternalManifest({ externalRoot, deps });
	if (manifest === null) {
		result.state = "stale";
		result.reason = "外置副本缺少/损坏清单 .external-manifest.json";
		return result;
	}
	result.files = Object.keys(manifest.files).length;
	if (typeof selfVersion === "string" && selfVersion !== "" && version !== selfVersion) {
		result.state = "stale";
		result.reason = `版本不一致（外置 ${version} / 自身 ${selfVersion}）`;
		return result;
	}
	if (sourceRoot !== null && typeof sourceRoot === "string") {
		for (const [rel, expected] of Object.entries(manifest.files)) {
			let actual = null;
			try { actual = sha256(fs.readFileSync(relToAbs(externalRoot, rel))); }
			catch { result.state = "stale"; result.reason = `外置副本缺文件：${rel}`; return result; }
			if (actual !== expected) {
				result.state = "stale";
				result.reason = `外置副本与清单不一致：${rel}（sha256 不同，副本被改坏）`;
				return result;
			}
			let sourceHash = null;
			try { sourceHash = sha256(fs.readFileSync(relToAbs(sourceRoot, rel))); }
			catch { result.state = "stale"; result.reason = `源副本缺文件：${rel}`; return result; }
			if (sourceHash !== expected) {
				result.state = "stale";
				result.reason = `外置副本与源副本不一致：${rel}（sha256 不同）`;
				return result;
			}
		}
	}
	result.state = "ok";
	result.reason = `外置副本就绪（v${version}，${result.files} 个文件）`;
	return result;
}

/**
 * 把最小运行集复制到**目标目录**（不做原子切换；调用方决定目标）。
 * 复制后逐文件回读校验 sha256，不一致即失败（宁可不刷新，也不留半坏副本）。
 */
export function copyExternalTree({ sourceRoot, destRoot, files = null, version = null, now = null, deps = {} } = {}) {
	const { fs, sha256 } = depsOf(deps);
	const collected = files === null ? collectSourceFiles({ sourceRoot, deps }) : { files, missing: [], requiredMissing: [] };
	if (collected.requiredMissing.length > 0) {
		return { ok: false, stage: "collect", error: `源副本缺少必需条目：${collected.requiredMissing.join(", ")}`, files: [], bytes: 0 };
	}
	const manifestFiles = {};
	let bytes = 0;
	try {
		fs.mkdirSync(destRoot, { recursive: true });
		for (const rel of collected.files) {
			const from = relToAbs(sourceRoot, rel);
			const to = relToAbs(destRoot, rel);
			fs.mkdirSync(dirname(to), { recursive: true });
			fs.copyFileSync(from, to);
			const buffer = fs.readFileSync(to);
			bytes += buffer.length;
			const hash = sha256(buffer);
			const sourceHash = sha256(fs.readFileSync(from));
			if (hash !== sourceHash) return { ok: false, stage: "verify", error: `回读校验失败：${rel}`, files: Object.keys(manifestFiles), bytes };
			manifestFiles[rel] = hash;
		}
		const manifest = {
			schema: "drydock-external/1",
			version: typeof version === "string" && version !== "" ? version : null,
			createdAt: new Date(now ?? depsOf(deps).now()).toISOString(),
			files: manifestFiles
		};
		const manifestPath = join(destRoot, EXTERNAL_MANIFEST_NAME);
		fs.writeFileSync(`${manifestPath}.tmp`, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
		fs.renameSync(`${manifestPath}.tmp`, manifestPath);
		return { ok: true, stage: "copied", files: Object.keys(manifestFiles), bytes, manifest };
	} catch (error) {
		return { ok: false, stage: "copy", error: error instanceof Error ? error.message : String(error), files: Object.keys(manifestFiles), bytes };
	}
}

/**
 * 原子刷新外置副本：临时目录（同盘兄弟目录）→ rename 切换。
 * 失败时尽量恢复旧副本，返回 `{ok:false, stage, error}`（调用方只告警，不阻断启动）。
 */
export function refreshExternal({ sourceRoot, externalRoot, version = null, now = null, deps = {} } = {}) {
	const d = depsOf(deps);
	const at = now ?? d.now();
	const collected = collectSourceFiles({ sourceRoot, deps: d });
	if (collected.requiredMissing.length > 0) {
		return { ok: false, stage: "collect", error: `源副本缺少必需条目：${collected.requiredMissing.join(", ")}` };
	}
	const tmpRoot = `${externalRoot}.tmp-${d.pid()}-${at}`;
	const backupRoot = `${externalRoot}.bak-${d.pid()}-${at}`;
	const cleanupDir = (dir) => { try { d.fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 尽力而为 */ } };
	cleanupDir(tmpRoot);
	const copied = copyExternalTree({ sourceRoot, destRoot: tmpRoot, files: collected.files, version, now: at, deps: d });
	if (!copied.ok) { cleanupDir(tmpRoot); return { ...copied, externalRoot }; }

	const existed = d.fs.existsSync(externalRoot);
	if (existed) {
		try { d.fs.renameSync(externalRoot, backupRoot); }
		catch (error) {
			cleanupDir(tmpRoot);
			return { ok: false, stage: "rename-old", error: `旧副本无法让位（可能被占用）：${error instanceof Error ? error.message : String(error)}`, externalRoot };
		}
	}
	try {
		d.fs.renameSync(tmpRoot, externalRoot);
	} catch (error) {
		// 恢复旧副本（尽力而为：恢复失败也只是“外置副本不可用”，启动仍走 profile 内路径）
		if (existed) { try { d.fs.renameSync(backupRoot, externalRoot); } catch { /* ignore */ } }
		cleanupDir(tmpRoot);
		return { ok: false, stage: "rename-new", error: `临时目录改名失败：${error instanceof Error ? error.message : String(error)}`, externalRoot };
	}
	if (existed) cleanupDir(backupRoot);
	return { ok: true, stage: existed ? "refreshed" : "created", externalRoot, files: copied.files.length, bytes: copied.bytes, version };
}

/** 外置根是否可安全删除（拒绝盘根/家目录/空路径；防止一个拼错的参数把整盘删掉）。 */
export function isSafeExternalRoot(root, { home = osHomedir() } = {}) {
	if (typeof root !== "string" || root.trim() === "") return { ok: false, reason: "外置根为空" };
	const abs = resolve(root);
	if (!isAbsolute(abs)) return { ok: false, reason: `外置根不是绝对路径：${abs}` };
	if (abs.length <= 3 || /^[A-Za-z]:[\\/]?$/.test(abs)) return { ok: false, reason: `拒绝删除盘根：${abs}` };
	if (resolve(home) === abs) return { ok: false, reason: `拒绝删除用户主目录：${abs}` };
	return { ok: true, reason: null, root: abs };
}

/** 删除外置根（`--uninstall` / `--uninstall-autostart`）。不存在视为成功（幂等）。 */
export function cleanupExternal({ externalRoot, deps = {}, home = osHomedir() } = {}) {
	const guard = isSafeExternalRoot(externalRoot, { home });
	if (!guard.ok) return { ok: false, removed: false, root: externalRoot, reason: guard.reason };
	const { fs } = depsOf(deps);
	if (!fs.existsSync(guard.root)) return { ok: true, removed: false, root: guard.root, reason: "外置副本不存在（无需清理）" };
	try {
		fs.rmSync(guard.root, { recursive: true, force: true });
		if (fs.existsSync(guard.root)) return { ok: false, removed: false, root: guard.root, reason: `删除后仍存在：${guard.root}` };
		return { ok: true, removed: true, root: guard.root, reason: `已删除外置副本：${guard.root}` };
	} catch (error) {
		return { ok: false, removed: false, root: guard.root, reason: `删除失败：${error instanceof Error ? error.message : String(error)}` };
	}
}

/** 读外置安装标记（记录这份副本属于哪个 profile）。坏 JSON/缺失 → null。 */
export function readExternalMarker({ externalRoot, deps = {} } = {}) {
	const { fs } = depsOf(deps);
	try {
		const parsed = JSON.parse(fs.readFileSync(join(externalRoot, EXTERNAL_INSTALL_NAME), "utf8"));
		if (parsed === null || typeof parsed !== "object" || typeof parsed.profile !== "string") return null;
		return parsed;
	} catch { return null; }
}

/** 写外置安装标记（原子写：tmp → rename）。 */
export function writeExternalMarker({ externalRoot, marker, deps = {} } = {}) {
	const { fs } = depsOf(deps);
	try {
		fs.mkdirSync(externalRoot, { recursive: true });
		const path = join(externalRoot, EXTERNAL_INSTALL_NAME);
		const payload = { schema: "drydock-external-install/1", ...marker };
		fs.writeFileSync(`${path}.tmp`, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
		fs.renameSync(`${path}.tmp`, path);
		return { ok: true, path, marker: payload };
	} catch (error) {
		return { ok: false, path: join(externalRoot, EXTERNAL_INSTALL_NAME), error: error instanceof Error ? error.message : String(error) };
	}
}

/** 外置包装脚本的绝对路径。 */
export function externalShimPath(externalRoot, kind = "autostart") {
	return join(externalRoot, EXTERNAL_SHIM_NAMES[kind] ?? EXTERNAL_SHIM_NAMES.autostart);
}

/** 测试/诊断用：把默认依赖也导出（调用方可原样传回）。 */
export const RESCUE_EXTERNAL_DEFAULTS = REAL_DEPS;
