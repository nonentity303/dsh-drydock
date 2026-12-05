#!/usr/bin/env node
/**
 * drydock-doctor.mjs — 离线只读诊断报告 CLI（1.1.0 桌面版支持 M4）。
 *
 * 设计目标（用户视角）：Electron 起不来的时候，普通用户不会开终端、不知道 DSH_HOME
 * 在哪、看不懂 cordis.patch.yml、连日志在哪也不知道。这条命令要能一条命令产出
 * **一份用户能直接粘贴给插件作者/官方**的诊断文本，且**零风险**：
 *   - 默认只把中文报告打到 stdout，**不落盘**；
 *   - 不写 profile、不启停进程、不解析日志取 token（详见 lib/diagnostics.mjs 的只读承诺）。
 *
 * 用法（对齐 bin/dsh-boot.mjs 的风格：--help / isDirectRun() 保护 / 退出码语义）：
 *   node bin/drydock-doctor.mjs               人读中文报告（stdout）
 *   node bin/drydock-doctor.mjs --json        机器可读 JSON（stdout）
 *   node bin/drydock-doctor.mjs --out <file>  同时落盘（默认不落盘；落盘路径打印到 stderr）
 *   node bin/drydock-doctor.mjs --profile web 聚焦某个 profile（名称或目录）
 *   node bin/drydock-doctor.mjs --home D:\x 覆盖 DSH_HOME
 *   node bin/drydock-doctor.mjs --include-logs / --no-logs  是否包含日志尾部（默认不含）
 *
 * 退出码：
 *   0 = 收集完成（**即使有 unavailable 段**也算成功：缺数据不等于失败）
 *   1 = 完全无法定位 DSH_HOME（或 --out 报告落盘失败）
 *   2 = 参数错误（未知参数 / 选项缺取值 / --include-logs 与 --no-logs 互斥）
 *
 * 注意：本文件**不注册进 package.json 的 bin**（那是共享文件，由 lead 统一改）；
 * 建议的 bin 行见交付说明。
 */
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { collectDiagnostics, defaultResourcesDirs, discoverDesktopInstalls, renderReport, SCHEMA } from "../lib/diagnostics.mjs";
import { hostProfilePath, readHostProfile, resolveHostForm } from "../lib/host-profile.mjs";
import { auditModules } from "../lib/host-registry.mjs";
import { describeHost, formatHostLine } from "../lib/host-descriptor.mjs";
import { evaluateHostGate, hostFromDescriptor, loadReviewedHosts, reviewExpiry } from "../lib/compat.mjs";
import { inventoryPatches } from "../lib/patch-inventory.mjs";

const SELF = fileURLToPath(import.meta.url);
/** 包根目录（`compat/reviewed-hosts.json` 的定位基点；`bin/` 的上一级）。 */
const PKG_ROOT = fileURLToPath(new URL("..", import.meta.url));

const HELP_TEXT = `dsh-drydock 离线只读诊断报告（drydock-doctor）

用法：
  node bin/drydock-doctor.mjs [选项]

选项：
  --json            输出机器可读 JSON（默认输出人读中文报告）
  --out <file>      同时把报告写入文件（默认不落盘；落盘绝对路径打印到 stderr）
  --profile <name|dir>
                    只聚焦某个 profile（名称如 web / desktop，或直接给目录）
  --home <dir>      覆盖 DSH_HOME（默认按 $DSH_HOME > ~/.dsh 解析）
  --include-logs    包含引擎日志尾部（每 profile 最多 64 KiB，官方 stderr 口径）
  --no-logs         不包含引擎日志尾部（默认行为；与 --include-logs 互斥）
  --help, -h        显示本帮助

报告内容（数据源按官方桌面版诊断文档 + 真包静态分析）：
  · 环境 / DSH_HOME 与全部候选（解析优先级：--home > $DSH_HOME > ~/.dsh）
  · profile 清单：package.json、cordis.patch.yml（大小/BOM/是否空 patch/条目数）、
    lock、.open-boot.pid、drydock 侧车 plugin-manager.json、.dsh-market/state.json
  · 桌面 profile 状态：是否初始化、lock 内容（截断 200 字符）、dsh.profile.bundles
  · 桌面宿主：安装目录 resources/app.asar/dsh/desktop-runtime.json 的 release
    （version / hostProtocolVersion / nodeVersion / pnpmVersion，只读前部、不整读 4.7 MB）、
    resources/runtime/versions.json、桌面自带 CLI（不是 npm 的 dsh）
  · 官方恢复痕迹检测（空 patch + cordis.patch.yml.bak-<时间戳> → 建议"恢复后自愈"）
  · 崩溃报告 <userData>/logs/crash-<UTC>-<source>.log（最新 3 份，每份只读前 4 KiB）
  · 插件操作记录 <userData>/plugin-operations（最多 100 条 / 64 KiB）
  · 端口事实：候选端口清单 + 每个端口是否有监听（**不**据此断言引擎健康）
  · 宿主描述（T1）：形态 / 产品（网页版 / 官方桌面版 / 社区客户端只读识别）/ 内核与桌面壳版本 +
    逐条判定证据（命中与未命中都列）；desktop 只指 DeepSeek 官方 Electron 桌面版
  · 兼容门禁（T2）：compat/reviewed-hosts.json 复核表（内核 × 桌面壳双维度、30 天过期）+
    当前宿主在「安装/更新」与「修复」两种语义下的结论（未验证宿主对 install/update 默认拒绝，
    强制用 DSH_DRYDOCK_FORCE_HOST=1，会写 <DSH_HOME>/.drydock/compat-audit.jsonl）
  · 补丁清点（T3）：cordis.patch.yml 归属行统计（drydock / 旧标记 / 第三方 / 未识别 / 停用）+
    .rescue-bak-* 历史备份 + 告警；只读，重放建议见 drydock-upgrade（同样只提示不自动写）

退出码：
  0 = 收集完成（即使有"不可用"段）
  1 = 完全无法定位 DSH_HOME（或报告落盘失败）
  2 = 参数错误（含 --out 指向桌面安装目录：那里只读，拒绝写入）

示例：
  node bin/drydock-doctor.mjs --profile desktop --json --out .\\doctor.json
  node bin/drydock-doctor.mjs --home "D:\\dsh-home" --include-logs
  DSH_DESKTOP_RESOURCES_DIR="C:\\...\\resources" node bin/drydock-doctor.mjs   # 已解包的安装目录

说明：报告已脱敏（令牌/密钥/邮箱/绝对路径里的用户名）；含"不可用"段属正常，
      表示那一项在你这台机器上不存在（例如没装桌面版就没有崩溃报告）。
      桌面安装目录里的 app.asar / desktop-runtime.json 只读，不会写；--out 默认不落盘，
      显式落盘时写到用户指定路径（落在桌面安装目录会被拒绝）。
`;

/**
 * 解析 argv。错误进 `errors`（由 main 转成退出码 2），不在解析阶段直接退出。
 */
function parseArgs(argv) {
	const args = {
		help: false,
		json: false,
		out: null,
		profile: null,
		home: null,
		includeLogs: false,
		errors: []
	};
	const wantValue = (option, index) => {
		const value = argv[index + 1];
		if (value === undefined || value === "" || (value.startsWith("-") && value !== "-")) {
			args.errors.push(`选项 ${option} 缺少取值`);
			return null;
		}
		return value;
	};
	let sawInclude = false;
	let sawNoLogs = false;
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
			case "--include-logs":
				sawInclude = true;
				break;
			case "--no-logs":
				sawNoLogs = true;
				break;
			case "--out": {
				const value = wantValue(argument, index);
				if (value !== null) {
					args.out = value;
					index += 1;
				}
				break;
			}
			case "--profile": {
				const value = wantValue(argument, index);
				if (value !== null) {
					args.profile = value;
					index += 1;
				}
				break;
			}
			case "--home": {
				const value = wantValue(argument, index);
				if (value !== null) {
					args.home = value;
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
	if (sawInclude && sawNoLogs) args.errors.push("--include-logs 与 --no-logs 互斥，只能选一个");
	args.includeLogs = sawInclude;
	return args;
}

/**
 * 桌面安装目录只读：`--out` 落在 `<安装目录>/resources` 里一律拒绝（app.asar / desktop-runtime.json
 * 只读）。返回"包含该目标的安装目录"或 null。
 */
function installDirContaining(target) {
	const normalized = target.replace(/\//g, "\\").toLowerCase();
	for (const dir of defaultResourcesDirs({})) {
		const base = dir.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
		if (normalized === base || normalized.startsWith(`${base}\\`)) return dir;
	}
	return null;
}

/**
 * 环境剥离审计段（**只读**：不写 host-profile、不 import 任何环境专属模块）。
 *
 * 与 `bin/drydock-modules.mjs` 的分工：那条命令会**写**首启画像（它是"首次启动探测"的执行者），
 * 而本命令的只读承诺不能被打破（`test-diagnostics.mjs` 有"跑完 fixture 一字节不变"的断言）。
 * 所以这里只做两件事：读已有画像（没有就干跑一次探测、不落盘）+ 算剥离清单。
 */
function collectHostStrip({ dshHome }) {
	const home = typeof dshHome === "string" && dshHome !== "" ? dshHome : null;
	const cached = home === null ? null : readHostProfile({ dshHome: home });
	let form = null;
	let source = "cache";
	let reason = "";
	let confidence = null;
	if (cached !== null) {
		form = cached.form;
		reason = cached.reason;
		confidence = cached.confidence ?? null;
	} else {
		// 没有画像 → 干跑一次探测（`resolveHostForm` 只读盘，不写任何文件）；标记"尚未落盘"。
		const resolved = resolveHostForm();
		form = resolved.form;
		source = "probe（尚未落盘，首次启动会写入）";
		reason = resolved.reason;
		confidence = resolved.confidence ?? null;
	}
	const audit = auditModules(form);
	return {
		profileFile: home === null ? null : hostProfilePath(home),
		persisted: cached !== null,
		form,
		source,
		reason,
		confidence,
		profiledAt: cached?.profiledAt ?? null,
		loadable: audit.loadable.map((m) => ({ id: m.id, file: m.file, lines: m.lines, capability: m.capability })),
		stripped: audit.stripped.map((m) => ({ id: m.id, file: m.file, lines: m.lines, capability: m.capability, value: m.value, reason: m.reason })),
		totalLoadableLines: audit.totalLoadableLines,
		totalStrippedLines: audit.totalStrippedLines
	};
}

function renderHostStrip(strip) {
	if (!strip) return "";
	const lines = [];
	lines.push("");
	lines.push("## 环境剥离（哪些代码在当前宿主上不会执行）");
	lines.push(`- 宿主形态：${strip.form}（${strip.source}${strip.persisted ? `，画像已落盘：${strip.profileFile}` : "，画像尚未落盘"}）`);
	if (strip.reason) lines.push(`- 判定理由（截断）：${String(strip.reason).slice(0, 200)}`);
	lines.push(`- 装载：${strip.loadable.map((m) => m.id).join(", ") || "（无）"}（${strip.totalLoadableLines} 行）`);
	if (strip.stripped.length === 0) {
		lines.push("- 剥离：无（所有登记模块都适用）");
	} else {
		lines.push(`- 剥离（连 import 都不发生，共 ${strip.totalStrippedLines} 行）：`);
		for (const item of strip.stripped) {
			lines.push(`  · ${item.id} — ${item.lines ?? "?"} 行 [${item.capability}=${JSON.stringify(item.value)}]`);
			lines.push(`    理由：${item.reason}`);
		}
	}
	lines.push("- 完整清单 / 强制重探测：`npx dsh-drydock-modules`（`--audit` 只看剥离，`--refresh` 重探测）");
	return `${lines.join("\n")}\n`;
}

/**
 * 路径打码：报告里绝不出现绝对路径（用户名会跟着泄漏）。
 * 只做两件事：Windows 盘符路径、macOS/Linux 家目录路径 → `<路径>`；宁可多打码，不多带字。
 */
export function maskPaths(text) {
	if (typeof text !== "string" || text === "") return text;
	// 允许路径里带空格（`C:\Program Files\...`）：只在换行、引号、竖线、中文标点处收尾。
	return text
		.replace(/[A-Za-z]:\\[^\n"'`<>|，。；：）]*/g, "<路径>")
		.replace(/\/(?:Users|home|root)\/[^\n"'`<>|，。；：）]*/g, "<路径>");
}

/** descriptor 打码后给报告用：profile.dir 置空，evidence / warnings 的 message 过一遍 maskPaths。 */
function sanitizeDescriptor(descriptor) {
	if (descriptor === null || typeof descriptor !== "object") return descriptor;
	const profile = descriptor.profile !== null && typeof descriptor.profile === "object" ? { ...descriptor.profile, dir: null } : descriptor.profile;
	return {
		...descriptor,
		profile,
		evidence: Array.isArray(descriptor.evidence) ? descriptor.evidence.map((entry) => ({ ...entry, message: maskPaths(entry.message) })) : [],
		warnings: Array.isArray(descriptor.warnings) ? descriptor.warnings.map((warning) => ({ ...warning, message: maskPaths(warning.message) })) : []
	};
}

/**
 * 宿主描述段（T1，只读）：`describeHost()` 是纯查询视图，不写首启画像、不改能力表、不接管社区客户端。
 * `--home` 已给时把 `DSH_HOME` 注入探测（与报告其它段落同一个 home 口径），绝不写任何文件。
 */
function collectHostDescriptor({ dshHome, resolveBase = null, resourcesDirs = [] }) {
	const home = typeof dshHome === "string" && dshHome !== "" ? dshHome : null;
	const env = home === null ? process.env : { ...process.env, DSH_HOME: home };
	try {
		// resolveBase 显式给 profile 目录：内核版本的同源兜底只从「这个 profile」的依赖树解析，
		// 不用 process.cwd()（否则从别的 DSH 检出目录启动时可能读到另一份 app-boot）。
		const options = { env, resourcesDirs };
		if (typeof resolveBase === "string" && resolveBase !== "") options.resolveBase = resolveBase;
		const descriptor = describeHost(options);
		return { ok: true, line: formatHostLine(descriptor), descriptor: sanitizeDescriptor(descriptor), message: null };
	} catch (error) {
		return {
			ok: false,
			line: null,
			descriptor: null,
			message: `宿主描述收集失败（已跳过本段，不影响其它段落）：${maskPaths(error instanceof Error ? error.message : String(error))}`
		};
	}
}

/** 门禁结论摘要（只保留可读字段，不带 audit.entry 这种内部结构）。 */
function gateSummary(result) {
	if (result === null || typeof result !== "object") return null;
	return {
		verdict: result.verdict ?? null,
		allowed: result.allowed === true,
		code: result.code ?? null,
		ruleId: result.ruleId ?? null,
		forced: result.forced === true,
		reasons: Array.isArray(result.reasons) ? result.reasons.map((reason) => ({ code: reason.code, severity: reason.severity, message: maskPaths(reason.message) })) : []
	};
}

/**
 * 兼容门禁段（T2，只读）：复核表本身 + 当前宿主的两种语义结论。
 * 用 `repair` 语义看"诊断视角"（不会把 doctor 变成拦路虎），用 `install` 语义看"真装会怎样"。
 * **不写审计**：`evaluateHostGate` 只返回 `audit.entry`，落盘由真正的安装路径做。
 */
function collectCompatGate({ descriptorSection }) {
	const file = join(PKG_ROOT, "compat", "reviewed-hosts.json");
	try {
		const loaded = loadReviewedHosts({ file });
		const table = loaded.table ?? null;
		const rules = Array.isArray(table?.hosts)
			? table.hosts.map((rule) => ({
					id: rule.id,
					form: rule.form,
					kernelRange: rule.kernelRange,
					shellRange: rule.shellRange,
					expiresAt: rule.expiresAt,
					expired: typeof rule.expiresAt === "string" ? Date.parse(rule.expiresAt) <= Date.now() : null,
					// 1.1.5：有效期体检（只读）—— 提前 14 天预警，避免"昨天能装、今天拒绝"的断崖
					expiry: reviewExpiry(rule)
				}))
			: [];
		const descriptor = descriptorSection?.ok === true ? descriptorSection.descriptor : null;
		const host = hostFromDescriptor(descriptor);
		const install = gateSummary(evaluateHostGate({ host, mode: "install", table }));
		const repair = gateSummary(evaluateHostGate({ host, mode: "repair", table }));
		return {
			ok: loaded.ok === true,
			file: maskPaths(file),
			table: {
				schema: table?.schema ?? null,
				updatedAt: table?.updatedAt ?? null,
				defaultTtlDays: table?.defaultTtlDays ?? null,
				rules
			},
			host: { form: host.form, kernel: host.kernel, shell: host.shell },
			install,
			repair,
			issues: Array.isArray(loaded.issues) ? loaded.issues.map((issue) => ({ code: issue.code, message: maskPaths(issue.message) })) : [],
			message: null
		};
	} catch (error) {
		return {
			ok: false,
			file: maskPaths(file),
			table: null,
			host: null,
			install: null,
			repair: null,
			issues: [],
			message: `兼容门禁收集失败（已跳过本段）：${maskPaths(error instanceof Error ? error.message : String(error))}`
		};
	}
}

/** 补丁清点段要看的 profile 目录：`--profile` 给的目录 > `<DSH_HOME>/profiles/<名称>` > `profiles/web`。 */
function pickInventoryProfileDir({ dshHome, requested }) {
	const wanted = typeof requested === "string" && requested.trim() !== "" ? requested.trim() : "web";
	if (/[\\/]/.test(wanted) || existsSync(wanted)) return existsSync(wanted) ? wanted : null;
	const home = typeof dshHome === "string" && dshHome !== "" ? dshHome : null;
	if (home === null) return null;
	const candidate = join(home, "profiles", wanted);
	return existsSync(candidate) ? candidate : null;
}

/** 真实 DSH_HOME（报告的其它段落返回的是打码路径，不能拿去读盘）：--home > $DSH_HOME > ~/.dsh。 */
function resolveRealHome({ requested }) {
	if (typeof requested === "string" && requested.trim() !== "") return resolve(requested.trim());
	const raw = typeof process.env.DSH_HOME === "string" ? process.env.DSH_HOME.trim() : "";
	return raw !== "" ? resolve(raw) : join(homedir(), ".dsh");
}

/**
 * 补丁清点段（T3，只读）：只报计数与告警，**不报 `rows[].raw`**（可能含插件 config 里的凭据）、
 * 不报绝对路径；重放计划留给 `drydock-upgrade`（它同样只提示、不自动写）。
 */
function collectPatchInventory({ dshHome, requested }) {
	const dir = pickInventoryProfileDir({ dshHome, requested });
	if (dir === null) {
		return { ok: false, profile: null, file: null, summary: null, backups: [], issues: [], message: "没有可聚焦的 profile（用 --profile <名称|目录> 指定一个再跑）。" };
	}
	try {
		const inventory = inventoryPatches({ profileDir: dir });
		return {
			ok: inventory.ok === true,
			profile: basename(dir),
			file: inventory.file ? basename(inventory.file) : null,
			summary: inventory.summary ?? null,
			backups: Array.isArray(inventory.backups) ? inventory.backups.map((backup) => ({ name: backup.name, stampIso: backup.stampIso ?? null, summary: backup.summary ?? null })) : [],
			issues: Array.isArray(inventory.issues) ? inventory.issues.map((issue) => ({ code: issue.code, message: maskPaths(issue.message) })) : [],
			message: null
		};
	} catch (error) {
		return { ok: false, profile: basename(dir), file: null, summary: null, backups: [], issues: [], message: `补丁清点失败（已跳过本段）：${maskPaths(error instanceof Error ? error.message : String(error))}` };
	}
}

function renderHostDescriptor(section) {
	const lines = ["", "## 宿主描述（只读查询视图；不写首启画像、不改能力表、不接管社区客户端）"];
	if (section?.ok !== true) {
		lines.push(`- 收集失败：${section?.message ?? "未知原因"}`);
		return `${lines.join("\n")}\n`;
	}
	lines.push(`- ${section.line}`);
	for (const entry of section.descriptor.evidence) {
		lines.push(`  · [${entry.matched === true ? "命中" : "未命中"}] ${entry.signal}：${entry.message}`);
	}
	for (const warning of section.descriptor.warnings) lines.push(`  ⚠ [${warning.code}] ${warning.message}`);
	lines.push("- 消歧口径：`desktop` 只指 DeepSeek 官方 Electron 桌面版；「DSH Desktop」（anywhere-labs）是社区客户端，只读识别、不写其 profile、不启停其进程。");
	return `${lines.join("\n")}\n`;
}

function renderCompatGate(section) {
	const lines = ["", "## 兼容门禁（reviewed-hosts：内核 × 桌面壳双维度，30 天过期即失效）"];
	if (section === null || typeof section !== "object") {
		lines.push("- 收集失败：无数据");
		return `${lines.join("\n")}\n`;
	}
	if (section.message) lines.push(`- 收集失败：${section.message}`);
	const table = section.table;
	if (table !== null && typeof table === "object") {
		lines.push(`- 复核表：${section.file}；schema=${table.schema}；updatedAt=${table.updatedAt ?? "未写"}；默认有效期 ${table.defaultTtlDays ?? "?"} 天；规则 ${table.rules.length} 条`);
		for (const rule of table.rules) {
			const expired = rule.expired === true ? "已过期" : rule.expired === false ? "有效" : "有效期未写";
			lines.push(`  · ${rule.id}（${rule.form}）：内核 ${rule.kernelRange}${rule.shellRange === null ? "" : `，壳 ${rule.shellRange}`} → ${rule.expiresAt ?? "无到期时间"}（${expired}）`);
			if (rule.expiry?.state === "warning") lines.push(`    ⚠ ${rule.expiry.message}`);
			if (rule.expiry?.state === "expired") lines.push(`    ✖ ${rule.expiry.message}`);
			if (rule.expiry?.state === "unknown") lines.push(`    ⚠ ${rule.expiry.message}`);
		}
	} else {
		lines.push(`- 复核表：${section.file ?? "未知"}（不可用）`);
	}
	if (section.host) lines.push(`- 当前宿主（门禁视角）：形态 ${section.host.form} · 内核 ${section.host.kernel?.version ?? "未知"} · 桌面壳 ${section.host.shell?.version ?? "未知"}`);
	const fmt = (label, gate) => {
		if (gate === null) return;
		const reasons = gate.reasons.map((reason) => `[${reason.code}/${reason.severity}] ${reason.message}`).join("；");
		lines.push(`- ${label}：${gate.verdict}（${gate.code}${gate.ruleId === null ? "" : `，命中规则 ${gate.ruleId}`}${gate.forced ? "，强制放行" : ""}）${reasons === "" ? "" : `；${reasons}`}`);
	};
	fmt("安装/更新会怎样", section.install);
	fmt("修复路径（doctor 视角）", section.repair);
	for (const issue of section.issues ?? []) lines.push(`  ⚠ [${issue.code}] ${issue.message}`);
	lines.push("- 未验证宿主对 install/update 默认拒绝；确需强制：`DSH_DRYDOCK_FORCE_HOST=1`（会写审计 `<DSH_HOME>/.drydock/compat-audit.jsonl`）。");
	return `${lines.join("\n")}\n`;
}

function renderPatchInventory(section) {
	const lines = ["", "## 补丁清点（只读；不写 patch、不自动重放）"];
	if (section === null || typeof section !== "object") {
		lines.push("- 收集失败：无数据");
		return `${lines.join("\n")}\n`;
	}
	if (section.message) {
		lines.push(`- ${section.message}`);
		return `${lines.join("\n")}\n`;
	}
	const summary = section.summary ?? {};
	lines.push(`- profile：${section.profile ?? "未知"}；补丁文件：${section.file ?? "不存在"}`);
	lines.push(`- 条目 ${summary.total ?? 0}：drydock ${summary.own ?? 0} / 旧标记 ${summary.legacy ?? 0} / 第三方 ${summary.foreign ?? 0} / 未识别 ${summary.unknown ?? 0}；停用 ${summary.disabled ?? 0}`);
	lines.push(`- 历史备份（.rescue-bak-*）：${section.backups.length} 份`);
	for (const backup of section.backups) {
		const s = backup.summary ?? {};
		lines.push(`  · ${backup.name} — ${backup.stampIso ?? "时间戳无法解析"}；drydock ${s.own ?? 0} / 旧标记 ${s.legacy ?? 0}`);
	}
	for (const issue of section.issues ?? []) lines.push(`  ⚠ [${issue.code}] ${issue.message}`);
	lines.push("- 重放建议（只提示、不自动写）：`node bin/drydock-upgrade.mjs --profile <名称|目录>`（`--json` 机读）。");
	return `${lines.join("\n")}\n`;
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	if (args.help) {
		process.stdout.write(HELP_TEXT);
		return 0;
	}
	if (args.errors.length > 0) {
		console.error(`[drydock-doctor] 参数错误：${args.errors.join("；")}`);
		console.error("[drydock-doctor] 用 --help 查看用法。");
		return 2;
	}
	const outTarget = args.out ? resolve(args.out) : null;
	if (outTarget) {
		const blocked = installDirContaining(outTarget);
		if (blocked) {
			console.error(`[drydock-doctor] 拒绝把报告写进桌面安装目录：${outTarget}`);
			console.error(`[drydock-doctor] 安装目录（${blocked}）里的 app.asar / desktop-runtime.json 只读；请换一个输出路径。退出码 2`);
			return 2;
		}
	}

	// 安装目录候选：默认（DSH_DESKTOP_RESOURCES_DIR / resourcesPath / execPath 反推）+ 自定义安装根扫描。
	// 「桌面宿主」段与「宿主描述」段必须吃同一份候选 —— 否则同一台机器上会出现一段有版本、一段 shell=null。
	const resourcesDirs = [...new Set([...defaultResourcesDirs({}), ...discoverDesktopInstalls({ env: process.env })])];
	const diagnostics = await collectDiagnostics({
		dshHome: args.home,
		profile: args.profile,
		includeLogs: args.includeLogs,
		resourcesDirs
	});
	// 注意：diagnostics 里的路径已被脱敏（`~`），不能拿去读盘；这三段用真实 home 重新解析。
	const realHome = resolveRealHome({ requested: args.home });
	const profileDirForSections = pickInventoryProfileDir({ dshHome: realHome, requested: args.profile });
	const hostStrip = collectHostStrip({ dshHome: realHome });
	const hostDescriptor = collectHostDescriptor({ dshHome: realHome, resolveBase: profileDirForSections, resourcesDirs });
	const compatGate = collectCompatGate({ descriptorSection: hostDescriptor });
	const patchInventory = collectPatchInventory({ dshHome: realHome, requested: args.profile });
	const text = args.json
		? JSON.stringify({ ...diagnostics, hostStrip, hostDescriptor, compatGate, patchInventory }, null, 2)
		: `${renderReport(diagnostics)}${renderHostStrip(hostStrip)}${renderHostDescriptor(hostDescriptor)}${renderCompatGate(compatGate)}${renderPatchInventory(patchInventory)}`;
	process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);

	if (args.out) {
		const target = outTarget ?? resolve(args.out);
		try {
			writeFileSync(target, text.endsWith("\n") ? text : `${text}\n`, "utf8");
		} catch (error) {
			// 落盘失败不影响已经打到 stdout 的报告；但明确报错 + 非 0 退出，绝不静默
			console.error(`[drydock-doctor] 报告落盘失败：${target}（${error.code ?? error.message}）；上面的报告仍已输出到 stdout。`);
			return 1;
		}
		console.error(`[drydock-doctor] 报告已写入：${target}（未使用 --out 时默认不落盘）`);
	}

	if (!diagnostics.home.resolved) {
		console.error(`[drydock-doctor] 无法定位 DSH_HOME（见报告「DSH_HOME」段）：可用 --home <dir> 指定。退出码 1`);
		return 1;
	}
	return 0;
}

/**
 * 只在"直接运行本文件"时执行入口（被 import 时不执行，便于测试）。
 * 语义与 bin/dsh-boot.mjs:151-162 完全对齐（同一判定，不另写一套）。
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
	process.exit(await main());
}

export { HELP_TEXT, SCHEMA, main, parseArgs };
