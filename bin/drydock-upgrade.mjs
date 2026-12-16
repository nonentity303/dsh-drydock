#!/usr/bin/env node
/**
 * drydock-upgrade.mjs — T3：宿主升级前后的「本地补丁清点 + 重放建议」CLI（**只读**）。
 *
 * 一条命令回答三件事（不写任何文件、不重启引擎、不碰网络）：
 *   1. 目标 profile 的 `cordis.patch.yml` 里现在有哪些**归属行**（drydock / legacy / foreign / unknown）；
 *   2. 每条归属行的**锚点命中次数**（缺失 = 0、正常 = 1、重复 > 1）；
 *   3. 和一份历史基线（上次的 `--json` 输出）对比：哪些行**丢失可重放**、哪些**锚点漂移/重复/标记丢失**只能人工处理。
 *
 * 用法：
 *   node bin/drydock-upgrade.mjs --profile web
 *   node bin/drydock-upgrade.mjs --profile C:\Users\me\.dsh\profiles\web --json
 *   node bin/drydock-upgrade.mjs --profile web --baseline before.json
 *   node bin/drydock-upgrade.mjs --profile web --host-version 0.2.2-rc.5
 *
 * 只读承诺（硬性）：本文件只 import `readFileSync` / `existsSync` / `realpathSync` 这类读取函数，
 * 不调用任何写盘 / 改名 / 删除 / 子进程 API；`test-patch-inventory.mjs` 用源码正则扫描钉死这一条。
 *
 * 宿主版本：用 `lib/envprobe.mjs` 的 `probeHostVersion`（只读 app 侧产物），**不 import** T1 的
 * 宿主描述模块（并行施工，可能还不存在）。探测不到时给中文原因，不拿 npm 全局版本冒充；
 * 可以用 `--host-version` 显式指定（会标注为未经探测的覆盖值）。
 *
 * 退出码：
 *   0 = 全部完好（没有 reapply / manual）
 *   1 = 有归属行丢失（reapply）或有需人工处理的项（manual）
 *   2 = 用法错误，或环境不可读（profile 不存在 / patch 读不了 / 基线文件不是合法 JSON 等）
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { probeHostVersion } from "../lib/envprobe.mjs";
import { resolveDshHome } from "../lib/rescue-profile.mjs";
import {
	PATCH_INVENTORY_SCHEMA,
	anchorsFor,
	inventoryPatches,
	planReplay,
	replayDigest
} from "../lib/patch-inventory.mjs";

const SELF = fileURLToPath(import.meta.url);

const HELP_TEXT = `drydock 补丁清点与重放建议（dsh-drydock-upgrade，只读）

用法：
  node bin/drydock-upgrade.mjs --profile <目录|名字> [选项]

选项：
  --profile <目录|名字>  目标 profile：给名字（如 web / desktop）按 <DSH_HOME>/profiles/<名字> 解析，
                        给含路径分隔符的绝对/相对路径则原样使用。默认 web。
  --json                 输出机器可读 JSON：{ schema, host, inventory, anchors, plan, digest }
  --baseline <文件>      读一份历史清点 JSON（上次的 --json 输出或清点对象），逐条对比出
                         reapply（可重放）/ manual（需人工）
  --host-version <版本>  显式指定宿主版本（probeHostVersion 探测不到时用；会标注为未经探测的覆盖值）
  --help, -h             显示本帮助

退出码：
  0 = 全部完好（没有 reapply、没有 manual）
  1 = 有归属行丢失（reapply）或有需人工处理的项（manual）
  2 = 用法错误，或环境不可读（profile 不存在 / patch 读不了 / 基线文件不是合法 JSON 等）

只读承诺：
  本命令不写任何文件、不改 patch、不备份、不重启引擎、不联网。重放片段只打印，
  必须由你人工确认后自行粘贴；写盘/自愈属于救援路径（见 docs/补丁清点与升级.md）。

典型用法：
  # 升级前：保存基线
  node bin/drydock-upgrade.mjs --profile web --json > before.json
  # 升级后：对比（退出码 1 表示有丢失或需人工）
  node bin/drydock-upgrade.mjs --profile web --baseline before.json

说明：
  · 只清点 cordis.patch.yml 的**顶层行**；insert 等块内条目会进人工清单（不递归、不猜测）。
  · 备份清点只认 drydock 自己的写前备份 cordis.patch.yml.rescue-bak-*；
    官方恢复留下的 cordis.patch.yml.bak-* 属于救援路径（rescue-profile）的职责。
  · --json 里的 inventory.rows[].raw 是 patch 行原文（可能含插件配置），分享前请自行脱敏。
`;

/** 解析 argv；错误进 `errors`，由 main 转成退出码 2（不在此直接退出）。 */
function parseArgs(argv) {
	const args = { help: false, json: false, profile: "web", baseline: null, hostVersion: null, errors: [] };
	const wantValue = (option, index) => {
		const value = argv[index + 1];
		if (value === undefined || value === "" || (value.startsWith("-") && value !== "-")) {
			args.errors.push(`选项 ${option} 缺少取值`);
			return null;
		}
		return value;
	};
	for (let index = 0; index < argv.length; index += 1) {
		const argument = argv[index];
		switch (argument) {
			case "--help":
			case "-h":
				args.help = true;
				break;
			case "--json":
				args.json = true;
				break;
			case "--profile": {
				const value = wantValue(argument, index);
				if (value !== null) {
					args.profile = value;
					index += 1;
				}
				break;
			}
			case "--baseline": {
				const value = wantValue(argument, index);
				if (value !== null) {
					args.baseline = value;
					index += 1;
				}
				break;
			}
			case "--host-version": {
				const value = wantValue(argument, index);
				if (value !== null) {
					args.hostVersion = value;
					index += 1;
				}
				break;
			}
			default:
				if (argument.startsWith("-")) args.errors.push(`无法识别的参数 ${argument}`);
				else args.errors.push(`多余的位置参数 ${argument}`);
				break;
		}
	}
	return args;
}

/** 输出通道（可注入，便于测试在进程内抓 stdout/stderr；默认真 stdout/stderr）。 */
function makeIO(io) {
	const out = io !== null && typeof io?.out === "function" ? io.out : (text) => process.stdout.write(text);
	const err = io !== null && typeof io?.err === "function" ? io.err : (text) => process.stderr.write(text);
	return { out, err };
}

/** 读 patch 文本（只读；失败给空文本由调用方处理）。 */
function readPatchText(file) {
	try {
		if (!existsSync(file)) return { ok: false, text: "", message: "patch 文件不存在" };
		return { ok: true, text: readFileSync(file, "utf8"), message: null };
	} catch (error) {
		return { ok: false, text: "", message: error instanceof Error ? error.message : String(error) };
	}
}

/** 读基线 JSON（只读；失败返回中文原因，由 main 转成退出码 2）。 */
function readBaselineFile(file) {
	const target = resolve(file);
	if (!existsSync(target)) return { ok: false, message: `基线文件不存在：${target}` };
	let text;
	try {
		text = readFileSync(target, "utf8");
	} catch (error) {
		return { ok: false, message: `读取基线文件失败：${target}（${error instanceof Error ? error.message : String(error)}）` };
	}
	try {
		return { ok: true, value: JSON.parse(text.replace(/^\uFEFF/, "")), file: target };
	} catch (error) {
		return { ok: false, message: `基线文件不是合法 JSON：${target}（${error instanceof Error ? error.message : String(error)}）` };
	}
}

function rowLabel(row) {
	if (row === null || typeof row !== "object") return "（未知行）";
	return `id=${row.id ?? "（无）"} name=${row.name ?? "（无）"}`;
}

/** 人读文本（中文；机读请用 --json）。 */
function renderText({ host, inventory, anchors, plan, digest }) {
	const lines = [];
	lines.push("drydock 补丁清点与重放建议（只读：本命令不写任何文件）");
	lines.push("=".repeat(64));
	const versionText = host.version === null || host.version === undefined ? "未知" : host.version;
	const sourceText = host.override
		? "（--host-version 覆盖，未经探测）"
		: host.source
			? `（来源：${host.source}）`
			: "（未能探测到 app 侧产物）";
	lines.push(`宿主版本：${versionText}${sourceText}`);
	if (!host.override && (host.version === null || host.version === undefined)) lines.push(`  · ${host.probe.message}`);
	lines.push(`profile ：${host.profile.name}（${host.profile.dir}）`);
	const patchMissing = Array.isArray(inventory.issues) && inventory.issues.some((issue) => issue.code === "patch-missing");
	lines.push(`补丁文件：${inventory.file ?? "（未定位）"}${patchMissing ? "（不存在）" : ""}`);
	lines.push(`DSH_HOME：${host.dshHome}（${host.dshHomeSource}）`);
	lines.push("");

	const summary = inventory.summary;
	lines.push(`一、当前清点（${PATCH_INVENTORY_SCHEMA}）`);
	lines.push(`  条目 ${summary.total}：drydock ${summary.own} / legacy ${summary.legacy} / foreign ${summary.foreign} / unknown ${summary.unknown}；停用 ${summary.disabled}`);
	if (anchors.length > 0) {
		lines.push(`  锚点命中（${anchors.length} 条归属行）：`);
		for (const item of anchors) {
			const suffix = item.hits > 1 ? `（重复 ${item.hits} 次，需人工）` : item.hits === 0 ? "（缺失）" : "";
			lines.push(`    · ${item.anchor} → ${item.hits} 次${suffix}`);
		}
	} else {
		lines.push("  锚点命中：没有 drydock / legacy 归属行。");
	}
	lines.push(`  备份（.rescue-bak-*）：${inventory.backups.length} 份`);
	for (const backup of inventory.backups) {
		const when = backup.stampIso ?? "时间戳无法解析";
		const b = backup.summary;
		const detail = backup.ok
			? `drydock ${b.own} / legacy ${b.legacy} / foreign ${b.foreign} / unknown ${b.unknown}`
			: "无法解析（跳过行清点）";
		lines.push(`    · ${backup.name} — ${when}；${detail}`);
	}
	lines.push("");

	lines.push(`二、告警（${inventory.issues.length}）`);
	if (inventory.issues.length === 0) {
		lines.push("  无。");
	} else {
		for (const issue of inventory.issues) lines.push(`  · [${issue.code}] ${issue.message}`);
	}
	lines.push("");

	lines.push(`三、重放计划（只提示，不写入；digest ${digest.slice(0, 16)}…）`);
	const planSummary = plan.summary;
	lines.push(`  keep ${planSummary.keep} / reapply ${planSummary.reapply} / manual ${planSummary.manual}`);
	lines.push(`  基线：${plan.baseline.provided ? plan.baseline.message : "未提供（只做当前清点；下次可加 --baseline 对比）"}`);
	const keeps = plan.plan.filter((entry) => entry.action === "keep");
	const shownKeeps = keeps.slice(0, 10);
	for (const entry of shownKeeps) lines.push(`  · [keep] ${rowLabel(entry.row)} — ${entry.reason}`);
	if (keeps.length > shownKeeps.length) lines.push(`  · …另有 ${keeps.length - shownKeeps.length} 条 keep（见 --json）`);
	for (const entry of plan.plan) {
		if (entry.action === "keep") continue;
		const label = entry.action === "reapply" ? "[reapply]" : "[manual]";
		const location = Number.isFinite(entry.row?.lineStart) ? `（第 ${entry.row.lineStart} 行）` : "";
		lines.push("");
		lines.push(`  ${label} ${rowLabel(entry.row)}${location}`);
		lines.push(`    理由：${entry.reason}`);
		if (typeof entry.suggestedYaml === "string" && entry.suggestedYaml !== "") {
			lines.push("    建议片段（人工确认后自行粘贴，本命令不会写）：");
			for (const line of entry.suggestedYaml.replace(/\n$/, "").split("\n")) lines.push(`      ${line}`);
		}
	}
	lines.push("");

	const need = planSummary.reapply + planSummary.manual;
	if (need > 0) {
		lines.push(`结论：有 ${planSummary.manual} 条需人工、${planSummary.reapply} 条可重放（退出码 1）；本命令不会自动写入。`);
		lines.push("      处理前建议保留本次 --json 输出，作为下一次对比的基线。");
	} else {
		lines.push("结论：全部完好（退出码 0）。");
	}
	return lines.join("\n");
}

async function main(argv = process.argv.slice(2), io = null) {
	const channel = makeIO(io);
	const args = parseArgs(argv);
	if (args.help) {
		channel.out(HELP_TEXT);
		return 0;
	}
	if (args.errors.length > 0) {
		channel.err(`[drydock-upgrade] 参数错误：${args.errors.join("；")}\n[drydock-upgrade] 用 --help 查看用法。\n`);
		return 2;
	}

	const profileIsPath = /[\\/]/.test(args.profile);
	let dshHomeInfo;
	let profileDir;
	if (profileIsPath) {
		profileDir = resolve(args.profile);
		// 显式给了 profile 路径时，优先由它推导 DSH_HOME（`.../profiles/<名字>` 的上一级），
		// 这样宿主版本探测读的是同一套 home 的 app 侧产物，而不是环境变量里另一套 home。
		const parent = dirname(profileDir);
		const derived = basename(parent).toLowerCase() === "profiles" ? dirname(parent) : null;
		dshHomeInfo = derived === null ? resolveDshHome({ profileDir }) : resolveDshHome({ dshHome: derived });
		if (derived !== null) dshHomeInfo = { ...dshHomeInfo, source: "由 --profile 路径推导" };
	} else {
		dshHomeInfo = resolveDshHome();
		profileDir = join(dshHomeInfo.home, "profiles", args.profile);
	}
	const profileName = profileIsPath ? basename(profileDir) : args.profile;
	if (!existsSync(profileDir)) {
		channel.err(
			`[drydock-upgrade] profile 目录不存在：${profileDir}\n` +
				`[drydock-upgrade] 用 --profile <名字>（默认 web）或直接给 profile 绝对路径；DSH_HOME 可用 $DSH_HOME 覆盖。\n`
		);
		return 2;
	}

	const inventory = inventoryPatches({ profileDir });
	if (!inventory.ok) {
		const first = inventory.issues.find((issue) => issue.code === "patch-unreadable" || issue.code === "patch-parse-error");
		channel.err(`[drydock-upgrade] 无法清点 patch：${first?.message ?? inventory.issues[0]?.message ?? "未知原因"}\n`);
		return 2;
	}

	let baseline = null;
	if (typeof args.baseline === "string") {
		const read = readBaselineFile(args.baseline);
		if (!read.ok) {
			channel.err(`[drydock-upgrade] ${read.message}\n`);
			return 2;
		}
		baseline = read.value;
	}
	const plan = planReplay({ inventory, baseline });
	if (plan.baseline.provided && !plan.baseline.usable) {
		channel.err(`[drydock-upgrade] 基线不可用：${plan.baseline.message}\n`);
		return 2;
	}

	const probed = probeHostVersion({ dshHome: dshHomeInfo.home });
	const override = typeof args.hostVersion === "string" && args.hostVersion.trim() !== "";
	const host = {
		version: override ? args.hostVersion.trim() : probed.version,
		source: override ? "--host-version 覆盖" : probed.source,
		override,
		dshHome: dshHomeInfo.home,
		dshHomeSource: dshHomeInfo.source,
		profile: { name: profileName, dir: profileDir },
		probe: { code: probed.code, message: probed.message, file: probed.file, field: probed.field }
	};

	const patchRead = typeof inventory.file === "string" ? readPatchText(inventory.file) : { ok: false, text: "" };
	const ownedRows = inventory.rows.filter((row) => row.kind === "row" && (row.owner === "drydock" || row.owner === "legacy"));
	const anchors = anchorsFor(ownedRows, patchRead.ok ? patchRead.text : null);
	const digest = replayDigest(plan);
	const payload = { schema: PATCH_INVENTORY_SCHEMA, host, inventory, anchors, plan, digest };

	if (args.json) {
		channel.out(`${JSON.stringify(payload, null, 2)}\n`);
	} else {
		channel.out(`${renderText(payload)}\n`);
	}
	return plan.summary.reapply + plan.summary.manual > 0 ? 1 : 0;
}

/** 只在"直接运行本文件"时执行入口（被 import 时不执行，便于测试在进程内调用 main）。 */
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
	process.exit(await main());
}

export { HELP_TEXT, main, parseArgs };
