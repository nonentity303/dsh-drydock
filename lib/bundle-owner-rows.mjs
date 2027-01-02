/**
 * bundle-owner-rows.mjs — 从**用户安装的 bundle** 自己的 patch 里读它声明的顶层 insert 行。
 *
 * 为什么需要：一个 bundle 的子包通常是不同的包名与 configId（例如 dsh-plugin-wallpaper-engine
 * 下的 wallpaper-engine-fx / wallpaper-engine-glass 各是独立包），按 packageName 聚合只能
 * 得到一张张零散卡片。DSH 的托管管理器以 bundle 为单位列卡片，所以「全部插件」也要按 bundle
 * 归组；归属必须来自该 bundle 的 patch，而不是猜包名前缀。
 *
 * 范围：只读 `dsh.profile.bundles ∩ profile.dependencies` 中的用户安装 bundle；核心/内置
 * 组件不是 mod 卡片，保持原有按条目的展示与开关粒度。
 *
 * 只读无副作用；解析失败按「没有归属」处理，客户端自动退回按 packageName 聚合。
 */
import { readFileSync as fsReadFileSync, realpathSync as fsRealpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseDocument } from "yaml";

/** 读取 bundle 包清单声明的 patch 文件列表（字符串或字符串数组；其余形态忽略）。 */
export function bundlePatchPaths(manifest) {
	const raw = manifest?.dsh?.bundle?.patch;
	const list = typeof raw === "string" ? [raw] : (Array.isArray(raw) ? raw : []);
	return list.filter((value) => typeof value === "string" && value.trim() !== "");
}

/**
 * 把声明的相对 patch 路径限制在 bundle 目录内：拒绝绝对路径、`..` 越界与指向目录外的符号链接。
 * 读不到（含文件不存在）返回 null，调用方跳过即可。bundle 的 patch 本应随包分发，越界路径
 * （如 `../../../x.yml`）不是合法声明——不读、也不拿来当归属证据。
 */
export function resolveBundlePatchFile(bundleDir, rel, { realpathSync = fsRealpathSync } = {}) {
	if (typeof rel !== "string" || rel.trim() === "" || isAbsolute(rel)) return null;
	const escapes = (value) => value === "" || value === ".." || value.startsWith(`..${sep}`) || isAbsolute(value);
	const root = resolve(bundleDir);
	const full = resolve(root, rel);
	if (escapes(relative(root, full))) return null;
	try {
		if (escapes(relative(realpathSync(root), realpathSync(full)))) return null;
	} catch {
		return null;
	}
	return full;
}

/**
 * 解析一个 bundle patch 文件里的顶层 insert 行。
 * 只收 { id, name }；分组内部（如 presets 的嵌套 insert）与 before/after 改行都不是 bundle 的顶层组件。
 * YAML 解析失败或带语法错误 → 返回 []（不拿半份坏清单影响分组）。
 */
export function insertRowsFromBundlePatch(text) {
	let doc;
	try {
		doc = parseDocument(text);
	} catch {
		return [];
	}
	if (doc.errors?.length > 0) return [];
	let value;
	try {
		value = doc.toJS();
	} catch {
		return [];
	}
	const patches = Array.isArray(value) ? value : [value];
	const rows = [];
	for (const patch of patches) {
		if (!patch || typeof patch !== "object" || Array.isArray(patch) || !Array.isArray(patch.insert)) continue;
		for (const row of patch.insert) {
			if (!row || typeof row !== "object" || typeof row.id !== "string" || row.id.trim() === "") continue;
			if (typeof row.name !== "string" || row.name.trim() === "") continue;
			rows.push({ id: row.id, name: row.name });
		}
	}
	return rows;
}

/**
 * 读取一个已定位的 bundle 目录，返回带 bundleName 的顶层 insert 行。
 * 包名与 bundleName 不一致（别名/错目录）时不认归属，避免把别的包误并进卡片。
 */
export function bundleOwnerRowsFromDirectory(bundleName, bundleDir, { readFileSync = fsReadFileSync } = {}) {
	let manifest;
	try {
		manifest = JSON.parse(readFileSync(join(bundleDir, "package.json"), "utf8"));
	} catch {
		return [];
	}
	if (manifest?.name !== bundleName) return [];
	const rows = [];
	for (const rel of bundlePatchPaths(manifest)) {
		const file = resolveBundlePatchFile(bundleDir, rel);
		if (file === null) continue;
		let text;
		try {
			text = readFileSync(file, "utf8");
		} catch {
			continue;
		}
		for (const row of insertRowsFromBundlePatch(text)) rows.push({ ...row, bundleName });
	}
	return rows;
}

/** 在 bundle 行集合里找某条 loader entry 的所属用户 bundle；同 id 时优先 moduleName 精确一致者。 */
export function ownerBundleOfEntry(ownerRows, entry) {
	if (!Array.isArray(ownerRows) || !entry) return null;
	const byId = ownerRows.filter((row) => row?.id === entry.configId && typeof row.bundleName === "string");
	if (byId.length === 0) return null;
	const exact = byId.filter((row) => row.name === entry.moduleName);
	if (exact.length > 0) {
		const exactBundles = new Set(exact.map((row) => row.bundleName));
		return exactBundles.size === 1 ? [...exactBundles][0] : null; // 同名同 id 命中多个 bundle → 不猜
	}
	// 官方也是按 entryId 匹配行；name 不同但 id 只出现一次时仍可安全归属。
	const bundles = new Set(byId.map((row) => row.bundleName));
	return bundles.size === 1 ? [...bundles][0] : null;
}
