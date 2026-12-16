#!/usr/bin/env node
/**
 * drydock-last-good.mjs — last-good 快照的只读查看 / 差异预览 / 两步确认回滚（1.2.0 A1）。
 *
 * 为什么是独立 CLI（而不是塞进 3.4k 行的 bin/open-boot.mjs）：
 *   ① 避免与 1.1.5 的 open-boot 改动冲突（方案 §3.1.4 第 4 条）；
 *   ② 回滚是**事故现场**才用的命令，必须能单独跑、单独测（不依赖启动器进程状态）；
 *   ③ 主体实现成可注入的 `runCli(argv, deps)`，测试直接调用（**不**用 child_process spawn 自己，
 *      受限沙箱里管道会被 EPERM 拒）。
 *
 * 用法：
 *   node bin/drydock-last-good.mjs --status [--json]
 *   node bin/drydock-last-good.mjs --diff   [--to <id>] [--json]
 *   node bin/drydock-last-good.mjs --rollback [--to <id>] [--yes]
 *
 * 公共选项：
 *   --home <dir>       覆盖 DSH_HOME（默认 $DSH_HOME > ~/.dsh；快照槽落在 <DSH_HOME>/.drydock/last-good/）
 *   --profile <name|dir>  指定 profile（默认 web；也可直接给目录）
 *   --port <n>         引擎端口（回滚前置的"引擎是否已停"判定；默认 DSH_ENGINE_PORT > 3080）
 *
 * 退出码：
 *   0 = 成功（--status/--diff 正常输出；--rollback 不带 --yes 的预览；--rollback --yes 回滚并起来）
 *   1 = 操作失败（快照不可读/损坏、pre-rollback 写不出来、恢复文件失败、回滚后引擎起不来）
 *   2 = 用法错误，或**引擎仍在运行**（回滚前置：未停 → exit 2，且不动任何文件）
 *
 * 安全语义（与 lib/last-good.mjs 一致）：
 *   - --status / --diff 只读，不写盘、不启停进程；
 *   - 回滚必须两步确认：不带 --yes 只打印差异并要求重跑；
 *   - 回滚前自动写 pre-rollback-<ts> 现场快照（保留 10 份）；写不出来就中止，不拿现场冒险；
 *   - 只恢复白名单文件（绝不碰 node_modules / 凭据 / 会话）。
 */
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateCliValue, validatePortValue } from "../lib/enginectl.mjs";
import { KEEP_PRE_ROLLBACK, KEEP_SNAPSHOTS, describeState, diffSnapshot, rollback } from "../lib/last-good.mjs";

const SELF = fileURLToPath(import.meta.url);

export const HELP_TEXT = `dsh-drydock last-good 快照（drydock-last-good）

用法：
  node bin/drydock-last-good.mjs --status [--json]
  node bin/drydock-last-good.mjs --diff   [--to <id>] [--json]
  node bin/drydock-last-good.mjs --rollback [--to <id>] [--yes]

选项：
  --status            只读：当前 last-good 快照 / 快照数 / 最近跳过原因
  --diff              只读：当前 profile 与目标快照的文件级差异（added/removed/changed + patch 行差）
  --rollback          回滚到目标快照（缺省 = 当前 last-good）。不带 --yes 时只打印差异，不写盘
  --to <id>           指定快照 id（--diff / --rollback）
  --yes               回滚的第二步确认（只有带上它才真的写盘）
  --json              机器可读 JSON（--status / --diff / --rollback）
  --home <dir>        覆盖 DSH_HOME（默认 $DSH_HOME > ~/.dsh）
  --profile <name|dir>  profile 名（默认 web）或直接给目录
  --port <n>          引擎端口（回滚前置判定用；默认 DSH_ENGINE_PORT > 3080）
  --help, -h          显示本帮助

安全语义：
  · 回滚前置：引擎必须已停（HTTP 健康握手 + PID 都查）；未停 → exit 2，不动任何文件。
  · 回滚前自动写 pre-rollback-<ts> 现场快照（同槽位，最多保留 ${KEEP_PRE_ROLLBACK} 份）；写不出来就中止。
  · 只恢复白名单文件（package.json / cordis.patch.yml / cordis.yml / pnpm-lock.yaml /
    pnpm-workspace.yaml / plugin-manager.json / .plugin-manager/boot-snapshot.json）；
    node_modules、凭据、会话数据永远不在快照与回滚范围内。
  · 认证快照最多保留 ${KEEP_SNAPSHOTS} 份；回滚后自动 startEngine + waitForEngine，失败 exit 1 并保留现场。

退出码：0 = 成功；1 = 操作失败；2 = 用法错误或引擎未停。`;

/**
 * 解析命令行（纯函数，便于单测）。
 * 所有取值开关都过 `validateCliValue`（缺值 / 空白 / 以 `-` 开头一律判用法错误，不静默回落默认值）。
 */
export function parseArgs(argv = []) {
	const args = { mode: null, json: false, to: null, yes: false, home: null, profile: null, port: null, help: false, errors: [] };
	const setMode = (mode) => {
		if (args.mode !== null && args.mode !== mode) args.errors.push(`--${args.mode} 与 --${mode} 不能同时使用（一次只做一件事）`);
		else args.mode = mode;
	};
	const takeValue = (index, flag) => {
		const raw = argv[index + 1];
		const problem = validateCliValue(raw, { flag, hint: `写法：${flag} <值>` });
		if (problem) {
			args.errors.push(problem);
			return index;
		}
		return index + 1;
	};
	for (let i = 0; i < argv.length; i++) {
		const token = String(argv[i]);
		if (token === "--status") { setMode("status"); continue; }
		if (token === "--diff") { setMode("diff"); continue; }
		if (token === "--rollback") { setMode("rollback"); continue; }
		if (token === "--json") { args.json = true; continue; }
		if (token === "--yes") { args.yes = true; continue; }
		if (token === "--help" || token === "-h") { args.help = true; continue; }
		if (token === "--to" || token === "--home" || token === "--profile" || token === "--port") {
			const next = takeValue(i, token);
			if (next !== i) {
				const value = String(argv[next]);
				if (token === "--to") args.to = value.trim();
				else if (token === "--home") args.home = value.trim();
				else if (token === "--profile") args.profile = value.trim();
				else if (token === "--port") {
					const problem = validatePortValue(value, { flag: token });
					if (problem) args.errors.push(problem);
					else args.port = Number(value);
				}
				i = next;
			}
			continue;
		}
		args.errors.push(`未知参数：${token}`);
	}
	if (!args.help) {
		if (args.mode === null && args.errors.length === 0) args.errors.push("必须指定一个动作：--status / --diff / --rollback");
		if (args.yes && args.mode !== "rollback") args.errors.push("--yes 只能与 --rollback 一起用（它只用于回滚的第二步确认）");
		if (args.to !== null && args.mode === "status") args.errors.push("--to 不能与 --status 一起用");
	}
	return args;
}

/** DSH_HOME：--home > $DSH_HOME（空白视为未设置）> ~/.dsh（与 lib/diagnostics.mjs 同口径）。 */
function resolveHome({ requested, env = {}, homedirFn = homedir }) {
	if (typeof requested === "string" && requested.trim() !== "") return resolve(requested.trim());
	const fromEnv = typeof env.DSH_HOME === "string" && env.DSH_HOME.trim() !== "" ? env.DSH_HOME.trim() : "";
	if (fromEnv !== "") return resolve(fromEnv);
	return join(homedirFn(), ".dsh");
}

/** profile：`--profile <目录>`（含分隔符/绝对路径）或 `<home>/profiles/<name>`；默认 web。 */
function resolveProfileDir({ requested, home }) {
	const raw = typeof requested === "string" && requested.trim() !== "" ? requested.trim() : "web";
	const looksPath = isAbsolute(raw) || /[\\/]/.test(raw);
	const candidates = looksPath ? [resolve(raw)] : [join(home, "profiles", raw), resolve(raw)];
	for (const candidate of candidates) {
		try {
			if (existsSync(candidate) && statSync(candidate).isDirectory()) return candidate;
		} catch {
			/* 继续试下一个候选 */
		}
	}
	return null;
}

function formatBytes(bytes) {
	const n = Number(bytes);
	if (!Number.isFinite(n) || n < 0) return "?";
	if (n < 1024) return `${n} B`;
	if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
	return `${(n / 1024 / 1024).toFixed(1)} MiB`;
}

function renderStatus(summary) {
	const lines = [`last-good 快照槽：${summary.slotDir ?? "（未知）"}`, `状态：${summary.phase}${summary.phase === "certified" ? "（已认证）" : ""}`];
	if (summary.phase === "rollback-pending") {
		lines.push(`⚠ 上一次回滚没有走完（进程中断？）：现场快照 ${summary.preRollbackId ?? "（未知）"} 可用于撤销——`
			+ `node bin/drydock-last-good.mjs --rollback --yes --to ${summary.preRollbackId ?? "<pre-rollback id>"}；`
			+ "或确认无误后重跑本次回滚。");
	}
	if (summary.phase === "rollback-failed") {
		lines.push(`⚠ 上一次回滚失败：现场快照 ${summary.preRollbackId ?? "（未知）"} 保留未删；撤销/重试命令见当时的回滚输出（引擎日志 <profile>/rescue-daemon.log）。`);
	}
	if (summary.current) {
		const current = summary.current;
		lines.push(`当前快照：${current.id}（认证于 ${current.createdAt ?? "?"}，稳定窗口 ${current.stableMs ?? "?"}ms，${current.files ?? "?"} 个文件，${formatBytes(current.totalBytes)}）`);
	} else if (summary.phase === "none") {
		lines.push("当前快照：无——引擎还没有在 drydock 监督下稳定跑过一次（或快照槽被清空）。");
	} else {
		lines.push(`当前快照：state.currentId=${summary.currentId ?? "null"} 指向的快照目录不存在（可能被手工删除）。`);
	}
	lines.push(`快照：认证 ${summary.snapshotCount} 份（最多保留 ${KEEP_SNAPSHOTS} 份）/ 回滚前现场 ${summary.preRollbackCount} 份（最多保留 ${KEEP_PRE_ROLLBACK} 份）`);
	if (summary.lastSkip) lines.push(`最近跳过原因：${summary.lastSkip.reason}${summary.lastSkip.detail ? ` — ${summary.lastSkip.detail}` : ""}${summary.lastSkip.at ? `（${summary.lastSkip.at}）` : ""}`);
	if (summary.lastRollback) lines.push(`最近回滚：${summary.lastRollback.to ?? "?"}（${summary.lastRollback.phase ?? "?"}，${summary.lastRollback.at ?? "?"}）`);
	if (summary.updatedAt) lines.push(`state.json 更新时间：${summary.updatedAt}`);
	if (summary.orphanDirs.length > 0) lines.push(`⚠ 槽里有 ${summary.orphanDirs.length} 个未被 state 引用的快照目录：${summary.orphanDirs.join(", ")}（只报告，不自动删）`);
	return `${lines.join("\n")}\n`;
}

function renderChanges(diff) {
	const lines = [`目标快照：${diff.id ?? "（无）"}${diff.createdAt ? `（认证于 ${diff.createdAt}）` : ""}`, `差异：${diff.summary}`];
	for (const change of diff.changes) {
		const label = change.kind === "added" ? "仅当前有" : change.kind === "removed" ? "仅快照有" : "内容不同";
		lines.push(`  [${change.kind}] ${change.rel} — ${label}（快照 ${change.fromSha256 ? change.fromSha256.slice(0, 12) : "无"} → 当前 ${change.toSha256 ? change.toSha256.slice(0, 12) : "无"}）`);
	}
	if (diff.patchLines && diff.patchLines.addedCount + diff.patchLines.removedCount > 0) {
		lines.push(`patch 行级差异（${diff.patchLines.rel}）：+${diff.patchLines.addedCount} / -${diff.patchLines.removedCount}`);
		for (const line of diff.patchLines.added) lines.push(`  + ${line}`);
		for (const line of diff.patchLines.removed) lines.push(`  - ${line}`);
	}
	return lines;
}

function renderRollback(result) {
	const lines = [];
	if (result.dryRun) {
		if (result.diff && result.diff.ok) lines.push(...renderChanges(result.diff));
		else lines.push(`差异不可用：${result.diff ? result.diff.reason : "无数据"}`);
		lines.push("");
	}
	lines.push(result.message ?? "");
	return `${lines.join("\n")}\n`;
}

function jsonOf(result) {
	// logs 是给人看的行文本，JSON 里保留（便于诊断），但不要把 logs 当成结果字段重复输出
	return `${JSON.stringify(result, null, 2)}\n`;
}

/** `--status`：只读摘要。 */
function runStatus({ args, options, writeOut }) {
	const summary = describeState(options);
	if (args.json) writeOut(jsonOf({ ok: true, ...summary }));
	else writeOut(renderStatus(summary));
	return 0;
}

/** `--diff`：只读差异。 */
function runDiff({ args, options, writeOut }) {
	const diff = diffSnapshot({ ...options, toId: args.to });
	if (args.json) {
		writeOut(jsonOf(diff));
		return diff.ok ? 0 : 1;
	}
	if (!diff.ok) {
		writeOut(`无法生成差异：${diff.reason}${diff.id ? `（快照 ${diff.id}）` : ""}\n`);
		return 1;
	}
	writeOut(`${renderChanges(diff).join("\n")}\n`);
	return 0;
}

/** `--rollback`：两步确认回滚（未停引擎 exit 2；不带 --yes 只预览）。 */
async function runRollback({ args, options, deps, writeOut }) {
	const result = await rollback({
		...options,
		toId: args.to,
		yes: args.yes,
		health: deps.health,
		healthCheck: deps.healthCheck,
		startEngine: deps.startEngine,
		waitForEngine: deps.waitForEngine,
		pid: deps.pid,
		pidAlive: deps.pidAlive,
		readPidInfo: deps.readPidInfo,
		engineRunning: deps.engineRunning,
		waitMs: deps.waitMs,
		log: deps.log
	});
	if (args.json) writeOut(jsonOf(result));
	else {
		// 未带 --yes 的预览里，先给人看差异再给"未写盘"的提示；失败消息本身已含路径与两条命令
		if (result.dryRun && result.diff && result.diff.ok) writeOut(`${renderChanges(result.diff).join("\n")}\n\n`);
		writeOut(`${result.message ?? ""}\n`);
	}
	return result.code ?? (result.ok ? 0 : 1);
}

/**
 * CLI 主体（可注入，测试直接调用）。`deps` 支持：
 * `fsx` / `now` / `health` / `healthCheck` / `startEngine` / `waitForEngine` / `pid` / `pidAlive` /
 * `readPidInfo` / `engineRunning` / `waitMs` / `log` / `env` / `homedir` / `stdout` / `stderr`。
 * @returns {Promise<number>} 进程退出码
 */
export async function runCli(argv = [], deps = {}) {
	const writeOut = typeof deps.stdout === "function" ? deps.stdout : (text) => process.stdout.write(text);
	const writeErr = typeof deps.stderr === "function" ? deps.stderr : (text) => process.stderr.write(text);
	const args = parseArgs(argv);
	if (args.help) {
		writeOut(`${HELP_TEXT}\n`);
		return 0;
	}
	if (args.errors.length > 0) {
		writeErr(`[drydock-last-good] 参数错误：${args.errors.join("；")}\n`);
		writeErr("[drydock-last-good] 用 --help 查看用法。\n");
		return 2;
	}
	const env = deps.env ?? process.env;
	const home = resolveHome({ requested: args.home, env, homedirFn: typeof deps.homedir === "function" ? deps.homedir : homedir });
	const profileDir = resolveProfileDir({ requested: args.profile, home });
	if (profileDir === null) {
		writeErr(`[drydock-last-good] 找不到 profile：${args.profile ?? "web"}（在 ${home} 下解析；可用 --profile <名称|目录> 指定）。退出码 2\n`);
		return 2;
	}
	const options = {
		dshHome: home,
		profileDir,
		profileName: basename(profileDir),
		fsx: deps.fsx ?? null,
		now: typeof deps.now === "function" ? deps.now : () => Date.now(),
		port: args.port ?? void 0
	};
	if (args.mode === "status") return runStatus({ args, options, writeOut });
	if (args.mode === "diff") return runDiff({ args, options, writeOut });
	return runRollback({ args, options, deps, writeOut });
}

/**
 * 只在"直接运行本文件"时执行入口（被 import 时不执行，便于测试）。
 * 语义与 bin/drydock-doctor.mjs 的 isDirectRun 完全对齐（同一判定，不另写一套）。
 */
function isDirectRun() {
	if (process.env.DSH_LAUNCHER_IMPORT_ONLY === "1") return false;
	const entry = process.argv[1];
	if (!entry) return false;
	const norm = (path) => {
		try {
			return realpathSync(path).replace(/\\/g, "/").toLowerCase();
		} catch {
			try {
				return resolve(path).replace(/\\/g, "/").toLowerCase();
			} catch {
				return path;
			}
		}
	};
	return norm(entry) === norm(SELF);
}

if (isDirectRun()) {
	process.exit(await runCli(process.argv.slice(2)));
}
