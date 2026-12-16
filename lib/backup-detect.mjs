/**
 * backup-detect.mjs —— 1.2.0 E3「备份能力探测与联动」。
 *
 * 背景（2026-12-07 事故）：`~/.dsh` 被破坏时本机没有任何数据备份，用户只能从 NTFS
 * `$Extend` 里捞会话。1.2.0 把「备份」交给外部插件（drydock 边界见 `docs/SECURITY.md`
 * 的「不做备份本体」口径），本模块**只做探测与外部进程联动**：
 *
 *   · 探测（只读）：候选目录 → marker 契约（`rescue.mjs` + `auto.json` 或 `*.tar.gz.sha256`）
 *     → 新鲜度/周期；
 *   · 联动（外部进程）：坞修 / 升级 / `--uninstall` 之前尽力触发一次外部快照，
 *     **失败不阻断主流程**，只把原因与退出码交回调用方写进回执；
 *   · 硬边界：不 import 对方代码、不解析归档内容、不依赖对方版本、不把对方目录纳入
 *     drydock 的事务回滚。
 *
 * 本模块纯函数 + 注入式 IO（fsx/now/run），离线可测。
 */

import { existsSync as fsExistsSync, readFileSync as fsReadFileSync, readdirSync as fsReaddirSync, statSync as fsStatSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** 探测结果 schema（doctor JSON 的 `backup` 段；只读、无凭据）。 */
export const BACKUP_DETECT_SCHEMA = "drydock-backup-detect/1";

/** 常见默认目录（相对 home 展开；仅 Windows 额外给盘符候选）。 */
export function defaultBackupDirCandidates({ homeDir = homedir(), platform = process.platform } = {}) {
	const dirs = [join(homeDir, "dsh-backups"), join(homeDir, "Desktop", "DSH Backups"), join(homeDir, "Desktop", "DSH-Backups")];
	if (platform === "win32") dirs.push("E:\\DSH-Backups", "D:\\DSH-Backups");
	return dirs;
}

/** 候选目录（去重；`DSH_BACKUP_DIR` 优先）。 */
export function backupDirCandidates({ env = process.env, homeDir = homedir(), platform = process.platform, extraDirs = [] } = {}) {
	const out = [];
	const push = (dir) => {
		if (typeof dir !== "string" || dir.trim() === "") return;
		const normalized = dir.trim();
		if (!out.includes(normalized)) out.push(normalized);
	};
	push(env.DSH_BACKUP_DIR);
	for (const dir of extraDirs) push(dir);
	for (const dir of defaultBackupDirCandidates({ homeDir, platform })) push(dir);
	return out;
}

/** 只读探测一个目录是否符合 marker 契约。 */
export function probeBackupDir(dir, { fsx = {}, now = () => Date.now() } = {}) {
	const exists = fsx.existsSync ?? fsExistsSync;
	const readdir = fsx.readdirSync ?? fsReaddirSync;
	const readFile = fsx.readFileSync ?? fsReadFileSync;
	const stat = fsx.statSync ?? fsStatSync;
	const result = { dir, detected: false, rescue: false, auto: false, archives: 0, lastArchiveAt: null, ageHours: null, scheduleHours: null, reason: null };
	if (!exists(dir)) {
		result.reason = "目录不存在";
		return result;
	}
	let entries;
	try {
		entries = readdir(dir);
	} catch (error) {
		result.reason = `目录不可读（${error?.code ?? error?.message ?? "未知"}）`;
		return result;
	}
	const names = new Set(entries.map((name) => String(name)));
	result.rescue = names.has("rescue.mjs");
	result.auto = names.has("auto.json");
	result.archives = entries.filter((name) => /\.tar\.gz\.sha256$/i.test(String(name))).length;
	if (!result.rescue) {
		result.reason = "缺 rescue.mjs（没有自带恢复能力）";
		return result;
	}
	if (!result.auto && result.archives === 0) {
		result.reason = "缺 auto.json 且无 *.tar.gz.sha256（无法判定备份周期）";
		return result;
	}
	result.detected = true;
	// auto.json：只读已知字段（lastAutoAt / hours），**不解析任意 schema、不读归档内容**
	if (result.auto) {
		try {
			const parsed = JSON.parse(String(readFile(join(dir, "auto.json"), "utf8")));
			const last = parsed?.lastAutoAt ?? parsed?.lastAt ?? null;
			const when = typeof last === "string" ? Date.parse(last) : Number.isFinite(last) ? last : NaN;
			if (Number.isFinite(when)) {
				result.lastArchiveAt = new Date(when).toISOString();
				result.ageHours = Math.max(0, Math.round(((now() - when) / 3_600_000) * 10) / 10);
			}
			const hours = Number(parsed?.hours);
			if (Number.isFinite(hours) && hours > 0) result.scheduleHours = hours;
		} catch {
			result.reason = "auto.json 不可解析（按已探测处理，新鲜度未知）";
		}
	}
	// 没有 auto.json 时退化为「最新一份归档清单」的 mtime（仍不读内容）
	if (result.lastArchiveAt === null && result.archives > 0) {
		try {
			const stamps = entries
				.filter((name) => /\.tar\.gz\.sha256$/i.test(String(name)))
				.map((name) => stat(join(dir, String(name))).mtimeMs)
				.filter((ms) => Number.isFinite(ms));
			if (stamps.length > 0) {
				const latest = Math.max(...stamps);
				result.lastArchiveAt = new Date(latest).toISOString();
				result.ageHours = Math.max(0, Math.round(((now() - latest) / 3_600_000) * 10) / 10);
			}
		} catch { /* 保留未知 */ }
	}
	return result;
}

/**
 * 探测整台机器的「备份能力」。
 * @returns {{schema, detected, dir, lastArchiveAt, ageHours, scheduleHours, candidates: object[], reason}}
 */
export function detectBackupCapability({ env = process.env, homeDir = homedir(), platform = process.platform, extraDirs = [], fsx = {}, now = () => Date.now() } = {}) {
	const candidates = backupDirCandidates({ env, homeDir, platform, extraDirs }).map((dir) => probeBackupDir(dir, { fsx, now }));
	const hit = candidates.find((item) => item.detected) ?? null;
	return {
		schema: BACKUP_DETECT_SCHEMA,
		detected: hit !== null,
		dir: hit?.dir ?? null,
		lastArchiveAt: hit?.lastArchiveAt ?? null,
		ageHours: hit?.ageHours ?? null,
		scheduleHours: hit?.scheduleHours ?? null,
		candidates,
		reason: hit ? null : "未发现带 rescue.mjs + auto.json 的备份目录（未安装外部备份插件属正常）"
	};
}

/**
 * 外部快照命令（**只给命令形态，不执行、不 import**）。
 * 约定：备份目录里自带 `rescue.mjs` 且支持 `--snapshot`（本机 `@xiaoyuyu6420/dsh-backup` 0.14.4
 * 的 `rescue.mjs` 就是这个形状，`点我恢复.bat` 是恢复入口，不作为快照命令）。
 * @returns {{cmd:string, args:string[]}|null}
 */
export function externalSnapshotCommand({ dir, rescueFile = "rescue.mjs", fsx = {} } = {}) {
	const exists = fsx.existsSync ?? fsExistsSync;
	if (typeof dir !== "string" || dir.trim() === "") return null;
	if (!exists(join(dir, rescueFile))) return null;
	return { cmd: process.execPath, args: [join(dir, rescueFile), "--snapshot"] };
}

/**
 * 联动：在写 profile 的动作之前尽力触发一次外部快照。
 * **失败绝不阻断**：返回 `{ok, skipped, code, message, exitCode}`，由调用方写日志/回执。
 */
export function runExternalSnapshot({ detect, run, now = () => Date.now(), timeoutMs = 120_000, fsx = {} } = {}) {
	const base = { ok: false, skipped: false, code: null, message: "", exitCode: null, at: new Date(now()).toISOString(), dir: null };
	if (!detect || detect.detected !== true) return { ...base, skipped: true, code: "not-detected", message: "未探测到备份能力（跳过外部快照，不阻断）" };
	const command = externalSnapshotCommand({ dir: detect.dir, fsx });
	if (command === null) return { ...base, skipped: true, code: "no-command", dir: detect.dir, message: "备份目录缺 rescue.mjs（跳过外部快照，不阻断）" };
	if (typeof run !== "function") {
		return { ...base, skipped: true, code: "no-runner", dir: detect.dir, message: "没有可用的执行器（跳过外部快照，不阻断）" };
	}
	let out;
	try {
		out = run(command.cmd, command.args, { timeoutMs });
	} catch (error) {
		return { ...base, code: "spawn-error", dir: detect.dir, message: `外部快照命令抛错（不阻断）：${error instanceof Error ? error.message : String(error)}` };
	}
	const exitCode = typeof out?.status === "number" ? out.status : out?.code ?? null;
	const tail = String(out?.stderr ?? out?.stdout ?? "").trim().split(/\r?\n/).filter(Boolean).slice(-3).join("；");
	const ok = exitCode === 0;
	return {
		...base,
		ok,
		code: ok ? "snapshot-ok" : "snapshot-failed",
		exitCode,
		dir: detect.dir,
		message: ok ? "外部快照已完成" : `外部快照失败（不阻断主流程）：退出码 ${exitCode ?? "未知"}${tail ? `：${tail}` : ""}`
	};
}
