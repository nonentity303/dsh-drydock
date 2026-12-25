#!/usr/bin/env node
/**
 * ci-report.mjs — 把 CI 各 lane 的 smoke evidence JSON 汇总成一份中文 Markdown 报告。
 *
 * 用法：
 *   node tools/dev/ci-report.mjs --dir <artifacts dir> --out <report.md> [--title <标题>] [--strict]
 *
 * 行为：
 *  - 递归扫描 --dir 下所有 *.json；只把 schema 以 `drydock-engine-smoke/` 开头的对象当 evidence
 *    （verify-isolated-engine.mjs --evidence 的产物；其它 JSON 计入 ignored，不静默丢弃）。
 *  - JSON 解析失败 / 像 evidence 但结构不完整（缺 checks、checks 为空、result 非 pass/fail）→ 计入 invalid，
 *    在报告的「证据完整性」一节逐条列出（不静默 drop）。
 *  - 证据按 平台（Windows → macOS → Linux → 其它）→ DSH 版本 → drydock 版本 → Node 排序。
 *  - 输出：全局判定（有任何 FAIL / 无效证据 / 无证据都醒目）、平台汇总、逐 lane 矩阵（环境/DSH/Node/drydock/
 *    结果/失败 id+名称/证据文件）、失败详情、按失败类别归并的排查建议（dsh-auth-contract、entry-missing、
 *    policy-not-local、install-failed、version-mismatch、lifecycle…；优先用 failures[].category，否则按
 *    id/name 推断）。
 *  - 退出码：0 = 报告已生成且所有 evidence 有效（即使 evidence 是 FAIL —— 本报告不替代各 job 的门禁）；
 *    1 = 没有任何有效 evidence / 目录不存在 / 存在 invalid evidence / 写文件失败 / --strict 且存在 FAIL；
 *    2 = 参数用法错误。
 *  - 若环境变量 GITHUB_STEP_SUMMARY 存在，则把同一份 Markdown **追加**到该文件（不覆盖已有内容）。
 *
 * 说明：报告只能汇总 --dir 里实际存在的证据；某个矩阵 lane 根本没上传产物时本脚本无法知道「应有几份」——
 * CI 请确保 download-artifact 的 pattern 覆盖全部 lane，并保留本报告的 invalid/ignored 计数用于发现漏传。
 * 「缺证据」在这里体现为：一份有效证据都没有（直接非 0），或 evidence 存在但被判定 invalid。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCHEMA_PREFIX = "drydock-engine-smoke/";
const DEFAULT_TITLE = "drydock × DSH smoke 矩阵报告";
const OS_ORDER = { win32: 0, win64: 0, darwin: 1, linux: 2 };

const HELP = [
	"usage: node tools/dev/ci-report.mjs --dir <artifacts dir> --out <report.md> [options]",
	"",
	"  --dir <dir>       directory (recursively) containing verify-isolated-engine --evidence JSON files",
	"  --out <file>      Markdown report to write (overwritten)",
	"  --title <text>    report title (default: " + DEFAULT_TITLE + ")",
	"  --strict          also exit 1 when any evidence reports FAIL (default: report only; exit 1 only for",
	"                    no-evidence / invalid evidence)",
	"  -h, --help        show this help",
	"",
	"exit: 0 = report generated with valid evidence; 1 = no evidence / invalid evidence / write failure / --strict fail; 2 = usage",
	"If GITHUB_STEP_SUMMARY is set, the same Markdown is appended to it (existing content is preserved)."
].join("\n") + "\n";

// ---------------------------------------------------------------- 失败归类

/** 先按失败 id 前缀/关键词归类（稳定 id 来自 verify-isolated-engine.mjs）；再退回 id+name 文本规则。 */
const ID_RULES = [
	["dsh-auth-contract", /(unauth|dsh-auth|login|token-exchange)/i],
	["policy-not-local", /^(?:rpc-|policy-)|policy/i],
	["entry-missing", /^(?:entry-|home-token|client-js)/i],
	["runtime-missing", /(dsh-cli|dsh-version|runtime)/i],
	["version-mismatch", /(version|expected-dsh)/i],
	["tgz-input", /^(?:tgz-|tarball)/i],
	["install-failed", /(install|plugin-add|profile-init|profile-web-template|profile-backup|profile-bundles|home-prepared)/i],
	["lifecycle", /(port|engine|stop|cleanup|profile-removed|profile-kept|lifecycle|spawn)/i],
	["usage", /^usage$/i],
	["unexpected", /(unexpected|crash)/i]
];

/** 没有稳定 id 可识别时，按 id+name 关键词归类的兜底规则（顺序即优先级）。 */
const CATEGORY_RULES = [
	["dsh-auth-contract", /(unauth|unauthorized|dsh-auth|cookie|login|401|authentication)/i],
	["policy-not-local", /(policy|rpc|adapter|capabilit|read-only|readonly)/i],
	["runtime-missing", /(dsh-cli|dsh-version|runtime|cli-resolved)/i],
	["version-mismatch", /(version|expected-dsh)/i],
	["tgz-input", /(tgz|tarball)/i],
	["install-failed", /(install|plugin-add|profile-init|profile-web-template|profile-backup|profile-bundles|bundles|manifest|home-prepared)/i],
	["entry-missing", /(entry|client-js|client\.js|home-token|nope|launcher|rescue|404)/i],
	["lifecycle", /(port|engine|stop|cleanup|profile-removed|profile-kept|lifecycle|spawn)/i],
	["usage", /(usage|command line|options)/i],
	["unexpected", /(unexpected|crash)/i]
];

/** 已知类别的中文说明与「常见更新包问题」排查提示。 */
export const CATEGORY_INFO = Object.freeze({
	"dsh-auth-contract": {
		label: "DSH 认证契约",
		hint: "0.3+ 的 webserver 先鉴权：无 token 返回 401 + 通用 unauthorized，带登录 cookie 才放行 /plugins-launcher、/rescue；0.2.x 则要求 drydock 自己的中文 401 文案。这里失败通常是候选包没有按运行时 DSH 版本切换认证语义、入口路由被 webserver 提前拦截，或 token→cookie 登录链路变了。对照对应 DSH 版本的 evidence 与引擎日志。"
	},
	"entry-missing": {
		label: "入口 / 前端产物缺失",
		hint: "首页未注入 dsh-drydock/client.js、client.js 不是 200 的 JavaScript、带 cookie 的 /plugins-launcher 不是 200 JSON、/rescue 不是 200 HTML，或未知路径不是 404。常见于更新包漏带/漏构建 client.js、profile 未登记 drydock bundle，或新版 DSH 的插槽/路由/静态资源规则变化。"
	},
	"policy-not-local": {
		label: "策略不是本地 web / RPC 不符",
		hint: "只读 RPC policyStatus/list 的 result.ok、form、adapter、mode、probe.phase 或 entries 不符合预期。注意：drydock 1.3.1 只对内置 profile 名 web 授予本地 web 策略；用自定 profile 名（或 ci-<id>）时按设计得到 unknown/safe/read-only 回退。要覆盖 form=web/adapter=official-web/mode=local，请在隔离 home 里用 --profile web 重跑；若 --profile web 仍失败，检查候选包的策略门禁/探测是否被新 DSH 降级。"
	},
	"install-failed": {
		label: "安装 / profile 失败",
		hint: "profile 初始化、dsh plugin add、bundles 登记、安装清单或启动前准备失败。常见于候选 tgz 的 package.json / engines.dsh 与新 DSH 不兼容、依赖安装被 runner 网络阻断、构建产物不完整，或隔离 home 没有写权限。"
	},
	"version-mismatch": {
		label: "版本不一致",
		hint: "tgz 内版本与安装后的版本不一致，或 --expected-dsh 与运行时 @deepseek-ai/dsh/package.json 不一致。检查 artifact 是否下错/下旧（缓存）、路径写错或镜像延迟。"
	},
	"tgz-input": {
		label: "tgz 输入无效",
		hint: "候选 tgz 不存在、为空、读不出 package/package.json，或包名不是 dsh-drydock。检查 pack 产物与 artifact 下载路径。"
	},
	"runtime-missing": {
		label: "DSH 运行时缺失 / 不可识别",
		hint: "找不到 DSH CLI 或读不到版本：检查 --dsh-prefix 指向的 node_modules/@deepseek-ai/dsh/package.json 的 bin（字符串或 bin.dsh）是否可解析、DSH_VERIFY_DSH_BIN/PATH 是否有效；package.json 没版本时用 --expected-dsh 兜底。"
	},
	"lifecycle": {
		label: "引擎生命周期 / 清理",
		hint: "端口占用、引擎提前退出或未在预算内就绪、停止/端口释放/清理失败。检查 runner 的 33080 是否被占用、evidence 的 home/logs/verify-<profile>.log 引擎日志、启动时延与权限。"
	},
	"usage": {
		label: "参数用法错误",
		hint: "传给 verify-isolated-engine.mjs 的参数不合法（未知参数、3080/3081 端口、非法 profile 名、--home 指向真实 ~/.dsh 等）。对照 --help。"
	},
	"unexpected": {
		label: "未预期异常",
		hint: "脚本自身抛异常；看 evidence 的 failures[].detail 与 smoke 日志堆栈。"
	},
	"other": {
		label: "其它",
		hint: "未归类的失败；查看 evidence 的 failures[].detail 与该 lane 的引擎日志。"
	}
});

/**
 * 推断/规范化一条失败的类别：优先 failures[].category（已知或自定义非空）、其次按 id+name 关键词。
 * @param {{id?:string,name?:string,category?:string}} failure
 * @returns {string}
 */
export function categorizeFailure(failure) {
	const explicit = failure && typeof failure.category === "string" ? failure.category.trim() : "";
	if (explicit && explicit !== "other") return explicit;
	const id = String((failure && failure.id) || "");
	for (const [category, pattern] of ID_RULES) {
		if (pattern.test(id)) return category;
	}
	const text = id + " " + String((failure && failure.name) || "");
	for (const [category, pattern] of CATEGORY_RULES) {
		if (pattern.test(text)) return category;
	}
	return "other";
}

// ---------------------------------------------------------------- 版本 / 排序 / 展示

function parseVersion(value) {
	const matched = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(value || "").trim());
	if (!matched) return null;
	return { nums: [Number(matched[1]), Number(matched[2]), Number(matched[3])], pre: matched[4] || null };
}

function comparePrerelease(a, b) {
	const pa = String(a).split(".");
	const pb = String(b).split(".");
	for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
		const x = pa[i];
		const y = pb[i];
		if (x === undefined) return -1;
		if (y === undefined) return 1;
		const xn = /^\d+$/.test(x);
		const yn = /^\d+$/.test(y);
		if (xn && yn) { const d = Number(x) - Number(y); if (d !== 0) return d; }
		else if (xn !== yn) return xn ? -1 : 1;
		else { const c = x.localeCompare(y); if (c !== 0) return c; }
	}
	return 0;
}

export function compareVersions(a, b) {
	const pa = parseVersion(a);
	const pb = parseVersion(b);
	if (!pa && !pb) return String(a || "").localeCompare(String(b || ""));
	if (!pa) return 1;
	if (!pb) return -1;
	for (let i = 0; i < 3; i++) if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] - pb.nums[i];
	if (!pa.pre && pb.pre) return 1;
	if (pa.pre && !pb.pre) return -1;
	if (pa.pre && pb.pre) return comparePrerelease(pa.pre, pb.pre);
	return 0;
}

function platformOrder(evidence) {
	const os = evidence && evidence.platform && typeof evidence.platform.os === "string" ? evidence.platform.os : "";
	return os in OS_ORDER ? OS_ORDER[os] : 3;
}

function compareEvidence(a, b) {
	const byOs = platformOrder(a.evidence) - platformOrder(b.evidence);
	if (byOs !== 0) return byOs;
	const byDsh = compareVersions(a.evidence.dshVersion, b.evidence.dshVersion);
	if (byDsh !== 0) return byDsh;
	const byDrydock = compareVersions(a.evidence.drydockVersion, b.evidence.drydockVersion);
	if (byDrydock !== 0) return byDrydock;
	const byNode = compareVersions(a.evidence.node, b.evidence.node);
	if (byNode !== 0) return byNode;
	const byLane = String(a.evidence.lane || "").localeCompare(String(b.evidence.lane || ""));
	if (byLane !== 0) return byLane;
	return a.relPath.localeCompare(b.relPath);
}

const PLATFORM_NAMES = { win32: "Windows", win64: "Windows", darwin: "macOS", linux: "Linux" };

function platformLabel(evidence) {
	const platform = evidence && evidence.platform && typeof evidence.platform === "object" ? evidence.platform : {};
	const name = PLATFORM_NAMES[platform.os] || (platform.os ? String(platform.os) : "未知平台");
	const arch = platform.arch ? " " + platform.arch : "";
	return name + arch;
}

function platformCell(evidence) {
	const platform = evidence && evidence.platform && typeof evidence.platform === "object" ? evidence.platform : {};
	const release = platform.release ? String(platform.release) : "";
	return platformLabel(evidence) + (release ? "<br>" + escapeCell(release, 60) : "");
}

// ---------------------------------------------------------------- Markdown 转义

function escapeCell(value, max = Infinity) {
	let text = String(value === null || value === undefined ? "" : value);
	if (text.length > max) text = text.slice(0, max) + "…";
	return text
		.replace(/\\/g, "\\\\")
		.replace(/\|/g, "\\|")
		.replace(/\r?\n/g, " ")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
}

function codeCell(value, max = Infinity) {
	// 行内代码里反斜杠不转义（Windows 路径保持单反斜杠），仍需处理表格管道/换行/尖括号/反引号
	let text = String(value === null || value === undefined ? "" : value);
	if (text.length > max) text = text.slice(0, max) + "…";
	return "`" + text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/`/g, "'") + "`";
}

// ---------------------------------------------------------------- 扫描

function toPosix(value) {
	return String(value).split(sep).join("/").replace(/\\/g, "/");
}

function walkJsonFiles(root) {
	const files = [];
	const stack = [root];
	while (stack.length > 0) {
		const dir = stack.pop();
		let entries = [];
		try { entries = readdirSync(dir, { withFileTypes: true }); }
		catch (error) { files.push({ dir, error }); continue; }
		entries.sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) stack.push(full);
			else if (entry.isFile() && /\.json$/i.test(entry.name)) files.push({ file: full });
			// 符号链接等不跟随，避免环/越界
		}
	}
	return files;
}

function validateEvidenceShape(obj) {
	const problems = [];
	if (!Array.isArray(obj.checks)) problems.push("checks 缺失或不是数组");
	else if (obj.checks.length === 0) problems.push("checks 为空");
	if (obj.result !== "pass" && obj.result !== "fail") problems.push("result 不是 pass/fail");
	if (obj.failures !== undefined && !Array.isArray(obj.failures)) problems.push("failures 不是数组");
	return problems;
}

/** 返回 {evidence:[{relPath,file,evidence}], invalid:[{relPath,error}], ignored:[{relPath}], dirMissing, dirError} */
function scanDir(dir) {
	const result = { evidence: [], invalid: [], ignored: [], dirMissing: false, dirError: null };
	let rootStat = null;
	try { rootStat = statSync(dir); } catch { result.dirMissing = true; return result; }
	if (!rootStat.isDirectory()) { result.dirMissing = true; result.dirError = "not a directory: " + dir; return result; }
	const files = walkJsonFiles(dir);
	for (const item of files) {
		if (item.error) {
			result.invalid.push({ relPath: toPosix(relative(dir, item.dir)) || ".", error: "目录不可读: " + String(item.error.message || item.error) });
			continue;
		}
		const relPath = toPosix(relative(dir, item.file)) || item.file;
		let text = "";
		try { text = readFileSync(item.file, "utf8"); }
		catch (error) { result.invalid.push({ relPath, error: "读取失败: " + String(error.message || error) }); continue; }
		let obj = null;
		try { obj = JSON.parse(text); }
		catch (error) { result.invalid.push({ relPath, error: "JSON 解析失败: " + String(error.message || error) }); continue; }
		if (!obj || typeof obj !== "object" || Array.isArray(obj) || typeof obj.schema !== "string" || !obj.schema.startsWith(SCHEMA_PREFIX)) {
			result.ignored.push({ relPath, schema: obj && typeof obj === "object" && typeof obj.schema === "string" ? obj.schema : null });
			continue;
		}
		const problems = validateEvidenceShape(obj);
		if (problems.length > 0) { result.invalid.push({ relPath, error: "evidence 结构不完整（schema=" + obj.schema + "）: " + problems.join("; ") }); continue; }
		result.evidence.push({ relPath, file: item.file, evidence: obj });
	}
	result.evidence.sort(compareEvidence);
	return result;
}

// ---------------------------------------------------------------- evidence 派生

function checksOf(evidence) {
	return Array.isArray(evidence.checks) ? evidence.checks.filter((c) => c && typeof c === "object") : [];
}

function countStatuses(evidence) {
	const counts = { pass: 0, fail: 0, skip: 0 };
	for (const check of checksOf(evidence)) {
		if (check.status === "pass") counts.pass++;
		else if (check.status === "fail") counts.fail++;
		else if (check.status === "skip") counts.skip++;
	}
	return counts;
}

/** evidence 的失败列表：优先 failures[]；缺失时回退到 checks 里 status=fail；结果=fail 却无明细时合成一条。 */
function failuresOf(evidence) {
	const declared = Array.isArray(evidence.failures) ? evidence.failures.filter((f) => f && typeof f === "object") : [];
	if (declared.length > 0) {
		return declared.map((failure) => ({
			id: typeof failure.id === "string" && failure.id ? failure.id : "unknown-failure",
			name: typeof failure.name === "string" ? failure.name : "",
			detail: typeof failure.detail === "string" ? failure.detail : "",
			category: typeof failure.category === "string" ? failure.category : undefined
		}));
	}
	const fromChecks = checksOf(evidence).filter((c) => c.status === "fail").map((check) => ({
		id: typeof check.id === "string" && check.id ? check.id : "unknown-failure",
		name: typeof check.name === "string" ? check.name : "",
		detail: typeof check.detail === "string" ? check.detail : "",
		category: undefined
	}));
	if (fromChecks.length > 0) return fromChecks;
	if (evidence.result === "fail") return [{ id: "evidence-result", name: "证据标记 result=fail 但 failures/checks 无失败明细", detail: "", category: "other" }];
	return [];
}

function isFail(evidence) {
	return evidence.result === "fail" || failuresOf(evidence).length > 0;
}

// ---------------------------------------------------------------- 报告

function buildReport({ title, dir, scan, generatedAt }) {
	const lines = [];
	const evidence = scan.evidence;
	const passCount = evidence.filter((item) => !isFail(item.evidence)).length;
	const failCount = evidence.length - passCount;
	const invalidCount = scan.invalid.length;
	const ignoredCount = scan.ignored.length;

	lines.push("# " + title, "");
	lines.push("生成时间：" + generatedAt + " ｜ 证据目录：" + codeCell(dir) + " ｜ schema 前缀：" + codeCell(SCHEMA_PREFIX + "*"), "");

	// ---- 全局判定
	let verdict;
	if (evidence.length === 0) verdict = "❌ 没有有效证据";
	else if (failCount > 0 && invalidCount > 0) verdict = "❌ 存在失败，且证据不完整";
	else if (failCount > 0) verdict = "❌ 存在失败（" + failCount + " 份 FAIL）";
	else if (invalidCount > 0) verdict = "⚠️ 证据不完整（存在 invalid evidence）";
	else verdict = "✅ 全部通过";
	lines.push("> **总体判定：" + verdict + "**", "");
	if (evidence.length === 0) {
		lines.push("> 没有找到任何 schema 以 " + codeCell(SCHEMA_PREFIX) + " 开头的有效 evidence。请检查 artifact 下载、--dir 路径以及 smoke 是否写了 --evidence。", "");
	}
	if (failCount > 0 || invalidCount > 0) {
		lines.push("> ⚠️ 报告不替代各 job 的门禁：任何一份 evidence 为 FAIL 或出现 invalid，都说明对应 lane 需要排查（见下方失败归类与证据完整性）。", "");
	}

	lines.push("## 总览", "");
	lines.push("| 项目 | 数量 |", "|---|---|");
	lines.push("| 有效 evidence | " + evidence.length + " |");
	lines.push("| PASS | " + passCount + " |");
	lines.push("| FAIL | " + failCount + " |");
	lines.push("| invalid（坏 JSON / 空证据 / 结构不完整） | " + invalidCount + " |");
	lines.push("| ignored（schema 不匹配的非 evidence JSON） | " + ignoredCount + " |");
	lines.push("");

	// ---- 平台汇总
	if (evidence.length > 0) {
		const groups = new Map();
		for (const item of evidence) {
			const os = item.evidence.platform && typeof item.evidence.platform.os === "string" ? item.evidence.platform.os : "unknown";
			if (!groups.has(os)) groups.set(os, { total: 0, pass: 0, fail: 0 });
			const group = groups.get(os);
			group.total++;
			if (isFail(item.evidence)) group.fail++;
			else group.pass++;
		}
		const order = [...groups.keys()].sort((a, b) => (a in OS_ORDER ? OS_ORDER[a] : 9) - (b in OS_ORDER ? OS_ORDER[b] : 9) || String(a).localeCompare(String(b)));
		lines.push("### 平台汇总", "", "| 平台 | 证据数 | PASS | FAIL | 结论 |", "|---|---|---|---|---|");
		for (const os of order) {
			const group = groups.get(os);
			const label = PLATFORM_NAMES[os] || os;
			const ok = group.fail === 0 ? "✅" : "❌";
			lines.push("| " + escapeCell(label) + " | " + group.total + " | " + group.pass + " | " + group.fail + " | " + ok + " |");
		}
		lines.push("");
	}

	// ---- 逐 lane 矩阵
	lines.push("## 证据矩阵（按 平台 → DSH → drydock → Node 排序）", "");
	if (evidence.length === 0) {
		lines.push("_没有可展示的 evidence。_", "");
	} else {
		const hasLane = evidence.some((item) => item.evidence.lane !== null && item.evidence.lane !== undefined && String(item.evidence.lane).trim() !== "");
		const header = [];
		if (hasLane) header.push("Lane");
		header.push("环境", "DSH", "Node", "drydock", "结果", "P / F / S", "失败项（id + 名称）", "证据文件");
		lines.push("| " + header.join(" | ") + " |");
		lines.push("|" + header.map(() => "---").join("|") + "|");
		for (const item of evidence) {
			const ev = item.evidence;
			const failures = failuresOf(ev);
			const counts = countStatuses(ev);
			const failed = isFail(ev);
			const resultCell = failed ? "❌ FAIL" : "✅ PASS";
			const failureCell = failures.length === 0
				? "—"
				: failures.map((failure) => codeCell(failure.id, 60) + (failure.name ? " " + escapeCell(failure.name, 140) : "")).join("<br>");
			const row = [];
			if (hasLane) row.push(ev.lane ? escapeCell(ev.lane, 80) : "—");
			row.push(platformCell(ev));
			row.push(ev.dshVersion ? escapeCell(ev.dshVersion, 40) : "—");
			row.push(ev.node ? escapeCell(ev.node, 30) : "—");
			row.push(ev.drydockVersion ? escapeCell(ev.drydockVersion, 40) : "—");
			row.push(resultCell);
			row.push(counts.pass + " / " + counts.fail + " / " + counts.skip);
			row.push(failureCell);
			row.push(codeCell(item.relPath, 120));
			lines.push("| " + row.join(" | ") + " |");
		}
		lines.push("");
		if (evidence.some((item) => item.evidence.profile === "web")) {
			lines.push("> 注：`--profile web` 是 DSH 内置 web 模板（隔离 home 内），也是 drydock 1.3.1 授予本地 web 策略（form=web / adapter=official-web / mode=local）的 profile 名；自定 profile 名只得到 unknown/safe/read-only 的安全回退（对应 evidence 会带 `policy-local-web-profile` SKIP）。", "");
		}
	}

	// ---- 失败详情
	const failing = evidence.filter((item) => isFail(item.evidence));
	if (failing.length > 0) {
		lines.push("## 失败详情", "");
		for (const item of failing) {
			const ev = item.evidence;
			const failures = failuresOf(ev);
			lines.push("### " + codeCell(item.relPath) + " — " + platformLabel(ev) + " · DSH " + (ev.dshVersion || "?") + " · drydock " + (ev.drydockVersion || "?") + " · Node " + (ev.node || "?") + (ev.profile ? " · profile " + ev.profile : ""), "");
			if (failures.length === 0) lines.push("- （result=fail 但没有失败明细）");
			for (const failure of failures) {
				lines.push("- **" + codeCell(failure.id) + "** " + escapeCell(failure.name || "(无名称)") + (failure.detail ? "：`" + escapeCell(failure.detail, 320).replace(/`/g, "'") + "`" : ""));
			}
			lines.push("");
		}
	}

	// ---- 失败归类
	if (failing.length > 0) {
		const groups = new Map();
		for (const item of failing) {
			const ev = item.evidence;
			for (const failure of failuresOf(ev)) {
				const category = categorizeFailure(failure);
				if (!groups.has(category)) groups.set(category, { count: 0, envs: new Set(), ids: new Map() });
				const group = groups.get(category);
				group.count++;
				group.envs.add(platformLabel(ev) + " · DSH " + (ev.dshVersion || "?"));
				group.ids.set(failure.id, (group.ids.get(failure.id) || 0) + 1);
			}
		}
		const ordered = [...groups.entries()].sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]));
		lines.push("## 失败归类与排查建议", "");
		lines.push("| 类别 | 次数 | 涉及环境（平台 · DSH） | 典型失败 id |", "|---|---|---|---|");
		for (const [category, group] of ordered) {
			const info = CATEGORY_INFO[category] || { label: "其它 / 自定义类别", hint: "" };
			const ids = [...group.ids.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([id, n]) => codeCell(id, 60) + " ×" + n).join("、");
			lines.push("| " + codeCell(category, 60) + "（" + escapeCell(info.label) + "） | " + group.count + " | " + escapeCell([...group.envs].join("；"), 160) + " | " + ids + " |");
		}
		lines.push("");
		for (const [category] of ordered) {
			const info = CATEGORY_INFO[category] || {
				label: "其它 / 自定义类别",
				hint: "evidence 提供了未知/自定义 category；查看失败详情与对应 lane 的引擎日志。"
			};
			lines.push("- **" + codeCell(category, 60) + "（" + escapeCell(info.label) + "）**：" + escapeCell(info.hint));
		}
		lines.push("");
	}

	// ---- 证据完整性
	lines.push("## 证据完整性", "");
	lines.push("- 有效 evidence：" + evidence.length);
	lines.push("- invalid：" + invalidCount);
	lines.push("- ignored（非 evidence 的 .json）：" + ignoredCount);
	lines.push("");
	if (scan.dirMissing) {
		lines.push("> ❌ 证据目录不存在或不是目录：" + codeCell(String(dir), 200) + (scan.dirError ? "（" + escapeCell(scan.dirError) + "）" : ""));
		lines.push("");
	}
	if (invalidCount > 0) {
		lines.push("### invalid（不会被当作有效证据）", "");
		for (const item of scan.invalid) lines.push("- " + codeCell(item.relPath, 160) + "：" + escapeCell(item.error, 300));
		lines.push("");
	}
	if (ignoredCount > 0) {
		lines.push("### ignored（schema 不是 " + codeCell(SCHEMA_PREFIX + "*") + " 的 JSON）", "");
		const shown = scan.ignored.slice(0, 30);
		for (const item of shown) lines.push("- " + codeCell(item.relPath, 160) + (item.schema ? "（schema=" + escapeCell(item.schema, 60) + "）" : "（无 schema 字段）"));
		if (scan.ignored.length > shown.length) lines.push("- …… 另有 " + (scan.ignored.length - shown.length) + " 个");
		lines.push("");
	}
	if (invalidCount === 0 && !scan.dirMissing) lines.push("未发现无效或结构不完整的 evidence。", "");
	lines.push("> 说明：本报告只汇总 `--dir` 内实际存在的 evidence；若某个矩阵 lane 根本没上传产物，脚本无法自动知道「应有几份」，不会在表中凭空出现——请核对 CI 的 artifact pattern 与 smoke 是否写了 `--evidence`。", "");

	return lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

// ---------------------------------------------------------------- 入口

function parseCli(argv) {
	const opts = { dir: null, out: null, title: DEFAULT_TITLE, strict: false, help: false };
	for (let i = 0; i < argv.length; i++) {
		let arg = argv[i];
		let inline = null;
		if (arg.startsWith("--") && arg.includes("=")) {
			const eq = arg.indexOf("=");
			inline = arg.slice(eq + 1);
			arg = arg.slice(0, eq);
		}
		const value = (flag) => {
			if (inline !== null) return inline;
			if (i + 1 >= argv.length) throw new Error("missing value for " + flag);
			return argv[++i];
		};
		if (arg === "--dir") opts.dir = value("--dir");
		else if (arg === "--out") opts.out = value("--out");
		else if (arg === "--title") opts.title = value("--title");
		else if (arg === "--strict") opts.strict = true;
		else if (arg === "--help" || arg === "-h") opts.help = true;
		else throw new Error("unknown argument: " + arg);
	}
	return opts;
}

function appendStepSummary(env, markdown) {
	const file = env && typeof env.GITHUB_STEP_SUMMARY === "string" ? env.GITHUB_STEP_SUMMARY.trim() : "";
	if (!file) return false;
	let prefix = "";
	try {
		const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
		if (existing && !existing.endsWith("\n")) prefix = "\n";
	} catch { /* treat as empty/missing; appendFileSync will create it or fail */ }
	appendFileSync(file, prefix + markdown, "utf8");
	return true;
}

/**
 * 报告入口（可被测试进程内调用）。
 * @param {string[]} argv
 * @param {{stdout?:(s:string)=>void, stderr?:(s:string)=>void, env?:object, now?:Date}} [io]
 * @returns {number} 退出码
 */
export function main(argv = process.argv.slice(2), io = {}) {
	const stdout = io.stdout || ((s) => process.stdout.write(s));
	const stderr = io.stderr || ((s) => process.stderr.write(s));
	const env = io.env === undefined ? process.env : io.env;
	let opts;
	try { opts = parseCli(argv); }
	catch (error) { stderr("ci-report: " + error.message + "\n" + HELP); return 2; }
	if (opts.help) { stdout(HELP); return 0; }
	if (!opts.dir || !opts.out) { stderr("ci-report: --dir and --out are required\n" + HELP); return 2; }

	const dir = resolve(opts.dir);
	const outFile = resolve(opts.out);
	const scan = scanDir(dir);
	const generatedAt = (io.now instanceof Date ? io.now : new Date()).toISOString();
	const markdown = buildReport({ title: opts.title || DEFAULT_TITLE, dir, scan, generatedAt });

	let exitCode = 0;
	try {
		mkdirSync(dirname(outFile), { recursive: true });
		writeFileSync(outFile, markdown, "utf8");
	} catch (error) {
		stderr("ci-report: failed to write " + outFile + ": " + (error && error.message ? error.message : String(error)) + "\n");
		return 1;
	}
	if (scan.dirMissing) {
		stderr("ci-report: evidence directory missing or not a directory: " + dir + "\n");
		exitCode = 1;
	}
	if (scan.evidence.length === 0) {
		stderr("ci-report: no evidence JSON with schema " + SCHEMA_PREFIX + "* found under " + dir + "\n");
		exitCode = 1;
	}
	if (scan.invalid.length > 0) {
		stderr("ci-report: " + scan.invalid.length + " invalid evidence file(s); see the report's 证据完整性 section\n");
		exitCode = 1;
	}
	if (opts.strict && scan.evidence.some((item) => isFail(item.evidence))) exitCode = 1;

	let stepSummaryWritten = false;
	try { stepSummaryWritten = appendStepSummary(env, markdown); }
	catch (error) {
		stderr("ci-report: failed to append GITHUB_STEP_SUMMARY: " + (error && error.message ? error.message : String(error)) + "\n");
		exitCode = 1;
	}

	const passCount = scan.evidence.filter((item) => !isFail(item.evidence)).length;
	const failCount = scan.evidence.length - passCount;
	stdout("ci-report: evidence=" + scan.evidence.length + " pass=" + passCount + " fail=" + failCount
		+ " invalid=" + scan.invalid.length + " ignored=" + scan.ignored.length
		+ " → " + outFile + (stepSummaryWritten ? " (+ GITHUB_STEP_SUMMARY)" : "") + " [exit " + exitCode + "]\n");
	return exitCode;
}

// 只有作为脚本直接执行时才跑 main（测试可 import { main, categorizeFailure, compareVersions }）。
const invokedDirectly = (() => {
	if (!process.argv[1]) return false;
	try { return pathToFileURL(realpathSync(resolve(process.argv[1]))).href === pathToFileURL(realpathSync(fileURLToPath(import.meta.url))).href; }
	catch { return resolve(process.argv[1]) === fileURLToPath(import.meta.url); }
})();
if (invokedDirectly) process.exit(main());
