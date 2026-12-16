/**
 * profile-snapshot.mjs —— 1.2.0 E5（可选 P2）· profile 级最小快照。
 *
 * 背景：B1 的备份包是**卸载时**的救援产物；日常改 profile（启停插件 / 更新 / 重置开关）
 * 仍可能把配置改坏。E5 在任何写 `package.json` / `cordis.patch.yml` / lock / sidecar 的动作
 * **之前**留一份最小快照，落 `<profile>/.plugin-manager/snapshots/<时间戳>/`，保留 20 份，
 * 内容相同则**不重复产快照**（同一配置反复启停不会刷满配额）。
 *
 * 边界（与 A1 last-good / B1 备份包分工）：
 *   · 只覆盖 4 个配置面文件：`package.json`、`cordis.patch.yml`、`pnpm-lock.yaml`、`plugin-manager.json`；
 *   · **绝不**碰 `node_modules`、`.credentials.yaml`、`.env`、`sessions/`、`downloads/`；
 *   · 不写 `.rescue-bak-*`（那是事务备份，由调用方自己写）；
 *   · fail-open：读/写失败只返回 ok:false，绝不阻断主流程。
 *
 * 本模块 fs/时钟可注入，离线可测。
 */

import { existsSync as fsExistsSync, mkdirSync as fsMkdirSync, readFileSync as fsReadFileSync, readdirSync as fsReaddirSync, renameSync as fsRenameSync, rmSync as fsRmSync, statSync as fsStatSync, writeFileSync as fsWriteFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";

export const PROFILE_SNAPSHOT_SCHEMA = "drydock-profile-snapshot/1";
export const SNAPSHOTS_REL = join(".plugin-manager", "snapshots");
/** 只覆盖这 4 个文件（存在才拷）。 */
export const SNAPSHOT_FILES = Object.freeze(["package.json", "cordis.patch.yml", "pnpm-lock.yaml", "plugin-manager.json"]);
export const SNAPSHOT_KEEP = 20;

function defaultFs() {
	return { existsSync: fsExistsSync, mkdirSync: fsMkdirSync, readFileSync: fsReadFileSync, readdirSync: fsReaddirSync, renameSync: fsRenameSync, rmSync: fsRmSync, statSync: fsStatSync, writeFileSync: fsWriteFileSync };
}

/** 时间戳目录名：`YYYYMMDD-HHmmss-SSS`（可排序；同毫秒碰撞时后缀由调用方去重）。 */
export function stampOf(now = Date.now) {
	const d = new Date(now());
	const p = (n, w = 2) => String(n).padStart(w, "0");
	return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`;
}

/** 当前 profile 的 4 文件内容摘要（缺文件以 `missing` 占位；顺序固定保证可比）。 */
export function digestOfProfile(profileDir, { fsx = defaultFs() } = {}) {
	const hash = createHash("sha256");
	for (const rel of SNAPSHOT_FILES) {
		const file = join(profileDir, rel);
		hash.update(`${rel}\n`);
		if (!fsx.existsSync(file)) { hash.update("missing\n"); continue; }
		hash.update(fsx.readFileSync(file));
		hash.update("\n");
	}
	return hash.digest("hex");
}

/** 列出已有快照（旧→新）；坏目录/无 manifest 的目录忽略。 */
export function listProfileSnapshots({ profileDir, fsx = defaultFs() } = {}) {
	const dir = join(profileDir, SNAPSHOTS_REL);
	if (!fsx.existsSync(dir)) return [];
	try {
		return fsx.readdirSync(dir)
			.filter((name) => fsx.existsSync(join(dir, name)))
			.map((name) => {
				try {
					const manifest = JSON.parse(String(fsx.readFileSync(join(dir, name, "manifest.json"), "utf8")));
					return { name, path: join(dir, name), createdAt: manifest.createdAt, digest: manifest.digest, files: manifest.files ?? [] };
				} catch { return null; }
			})
			.filter(Boolean)
			.sort((a, b) => String(a.name).localeCompare(String(b.name)));
	} catch {
		return [];
	}
}

/**
 * 在写 profile 之前留一份最小快照。
 * @param {{profileDir:string, now?:Function, fsx?:object, keep?:number, label?:string}} options
 * @returns {{ok:boolean, created:boolean, snapshotPath:string|null, digest:string|null, files:string[], pruned:string[], message:string}}
 */
export function snapshotProfile({ profileDir, now = Date.now, fsx = defaultFs(), keep = SNAPSHOT_KEEP, label = null } = {}) {
	const result = { ok: false, created: false, snapshotPath: null, digest: null, files: [], pruned: [], message: "" };
	if (typeof profileDir !== "string" || profileDir === "") return { ...result, message: "缺少 profileDir" };
	let digest;
	try {
		digest = digestOfProfile(profileDir, { fsx });
	} catch (error) {
		return { ...result, message: `读取 profile 失败（不阻断）：${error instanceof Error ? error.message : String(error)}` };
	}
	const existing = listProfileSnapshots({ profileDir, fsx });
	const latest = existing.length > 0 ? existing[existing.length - 1] : null;
	// 去重：与最新快照内容相同 → 不重复产（同一配置反复启停不刷配额）
	if (latest !== null && latest.digest === digest) {
		return { ...result, ok: true, digest, message: `内容与最新快照相同（${latest.name}），跳过` };
	}
	const base = stampOf(now);
	let name = base;
	let n = 1;
	while (existing.some((item) => item.name === name)) name = `${base}-${++n}`;
	const dir = join(profileDir, SNAPSHOTS_REL, name);
	const files = [];
	try {
		fsx.mkdirSync(dir, { recursive: true });
		for (const rel of SNAPSHOT_FILES) {
			const src = join(profileDir, rel);
			if (!fsx.existsSync(src)) continue;
			const bytes = fsx.readFileSync(src);
			fsx.writeFileSync(join(dir, rel), bytes);
			files.push(rel);
		}
		const manifest = {
			schema: PROFILE_SNAPSHOT_SCHEMA,
			name,
			createdAt: new Date(now()).toISOString(),
			label,
			digest,
			files: files.map((rel) => ({ rel, bytes: fsx.statSync(join(dir, rel)).size, sha256: createHash("sha256").update(fsx.readFileSync(join(dir, rel))).digest("hex") }))
		};
		const tmp = join(dir, "manifest.json.tmp");
		fsx.writeFileSync(tmp, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
		fsx.renameSync(tmp, join(dir, "manifest.json"));
	} catch (error) {
		try { fsx.rmSync(dir, { recursive: true, force: true }); } catch { /* 半截快照清理失败也不抛 */ }
		return { ...result, digest, message: `写快照失败（不阻断）：${error instanceof Error ? error.message : String(error)}` };
	}
	// 保留最近 keep 份（只在成功创建新快照后清理；绝不删除 profile 之外的东西）
	const all = listProfileSnapshots({ profileDir, fsx });
	const pruned = [];
	for (const item of all.slice(0, Math.max(0, all.length - keep))) {
		try { fsx.rmSync(item.path, { recursive: true, force: true }); pruned.push(item.name); } catch { /* 清理失败只跳过 */ }
	}
	return { ok: true, created: true, snapshotPath: dir, digest, files, pruned, message: `已留 profile 快照 ${name}（${files.length} 个文件）` };
}

/** 把一份快照的 4 个文件逐字节写回 profile（只给测试/人工救援用；调用方须自行确认）。 */
export function restoreProfileFromSnapshot({ profileDir, snapshotPath, fsx = defaultFs() } = {}) {
	const restored = [];
	for (const rel of SNAPSHOT_FILES) {
		const src = join(snapshotPath, rel);
		if (!fsx.existsSync(src)) continue;
		fsx.writeFileSync(join(profileDir, rel), fsx.readFileSync(src));
		restored.push(rel);
	}
	return { ok: true, restored };
}
