#!/usr/bin/env node
/**
 * renew-reviewed-hosts.mjs —— 复核表（compat/reviewed-hosts.json）续期工具（1.1.5）。
 *
 * 为什么需要它：门禁是「30 天过期即失效」，过期后 install/update 会对**所有宿主**默认拒绝。
 * 手工改 JSON 容易漏字段（reviewedAt / expiresAt / notes / kernelRange 的上界），
 * 而 notes 是"凭什么说复核过"的唯一凭据（test-compat 会断言 notes 至少 10 字）。
 *
 * 默认 **dry-run**：只打印候选条目与将要写入的完整表，不改文件。
 * 真正写入需要显式 `--write`，且会先把旧表备份成 `reviewed-hosts.json.bak-<时间戳>`。
 *
 * 用法：
 *   node tools/dev/renew-reviewed-hosts.mjs                  # 探测本机宿主 + 打印候选条目
 *   node tools/dev/renew-reviewed-hosts.mjs --json           # 机读输出
 *   node tools/dev/renew-reviewed-hosts.mjs --write --notes "1.1.5 续期：隔离引擎 15 PASS"
 *   node tools/dev/renew-reviewed-hosts.mjs --days 45        # 自定义有效期（默认 30）
 *
 * 退出码：0 成功 / 1 探测失败或写盘失败 / 2 用法错误。
 */
import { copyFileSync, mkdirSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = join(HERE, "..", "..");
const TABLE = join(PKG_ROOT, "compat", "reviewed-hosts.json");
const DAY = 86400000;

function usage(code) {
	const text = [
		"用法：node tools/dev/renew-reviewed-hosts.mjs [--write] [--days N] [--notes 文本] [--json] [--table 路径]",
		"",
		"  --write        真正写入 compat/reviewed-hosts.json（默认 dry-run 只打印）",
		"  --days N       有效期天数（默认 30；不要写超过 90，过期即失效是设计）",
		"  --notes 文本   复核凭据（必填于 --write；至少 10 字，写清「在哪个宿主跑过什么」）",
		"  --json         机读输出",
		"  --table 路径   指定表文件（默认 compat/reviewed-hosts.json）",
		"",
		"说明：本工具只写 reviewedAt / expiresAt / updatedAt / notes，不动 kernelRange（范围由人判断）。",
		"退出码：0 成功 / 1 探测或写盘失败 / 2 用法错误。"
	].join("\n");
	console.log(text);
	process.exit(code);
}

const args = process.argv.slice(2);
const opts = { write: false, days: 30, notes: "", json: false, table: TABLE };
for (let i = 0; i < args.length; i += 1) {
	const a = args[i];
	if (a === "--help" || a === "-h") usage(0);
	else if (a === "--write") opts.write = true;
	else if (a === "--json") opts.json = true;
	else if (a === "--days") {
		const v = Number(args[++i]);
		if (!Number.isFinite(v) || v <= 0 || v > 90) usage(2);
		opts.days = v;
	} else if (a === "--notes") {
		opts.notes = String(args[++i] ?? "").trim();
		if (opts.notes === "") usage(2);
	} else if (a === "--table") {
		const v = String(args[++i] ?? "").trim();
		if (v === "") usage(2);
		opts.table = v;
	} else usage(2);
}
if (opts.write && opts.notes.length < 10) {
	console.error("✖ --write 必须配 --notes，且至少 10 个字：notes 是「凭什么说复核过」的唯一凭据。");
	process.exit(2);
}

const { resolveHostFacts } = await import("../../lib/verify-checks.mjs");
const facts = resolveHostFacts({});
if (facts.ok !== true) {
	console.error(`✖ 宿主探测失败：${facts.issues.map((issue) => issue.message).join("；")}`);
	process.exit(1);
}

let table;
try {
	table = JSON.parse(readFileSync(opts.table, "utf8"));
} catch (error) {
	console.error(`✖ 读不到复核表 ${opts.table}：${error instanceof Error ? error.message : String(error)}`);
	process.exit(1);
}
if (!Array.isArray(table.hosts)) {
	console.error("✖ 复核表缺少 hosts 数组，拒绝猜测结构。");
	process.exit(1);
}

const now = new Date();
const reviewedAt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
const expiresAt = new Date(Date.parse(reviewedAt) + opts.days * DAY).toISOString();
const hostForm = facts.form === "desktop" ? "desktop" : "web";
const id = `dsh-${hostForm}-${facts.version}`;
const notes =
	opts.notes !== ""
		? opts.notes
		: `${hostForm} 形态宿主 ${facts.version} 的续期草案（未写 notes 时是 dry-run 占位，不能直接 --write）。`;

const existing = table.hosts.find((rule) => rule?.id === id) ?? table.hosts.find((rule) => rule?.form === hostForm) ?? null;
const candidate = {
	id,
	form: hostForm,
	// 范围由人判断：保留已有规则的 kernelRange（通常是宿主自己的兼容线），没有则按当前版本起
	kernelRange: existing?.kernelRange ?? `>=${facts.version} <0.3.0-0`,
	shellRange: hostForm === "web" ? null : (existing?.shellRange ?? null),
	reviewedAt,
	expiresAt,
	notes
};

const next = {
	...table,
	updatedAt: reviewedAt,
	hosts: [
		...(existing === null ? table.hosts : table.hosts.filter((rule) => rule !== existing)),
		candidate
	]
};

const result = {
	ok: true,
	dryRun: opts.write !== true,
	host: { form: facts.form, version: facts.version, source: facts.source },
	table: opts.table,
	candidate,
	days: opts.days,
	notesProvided: opts.notes !== "",
	previous: existing === null ? null : { id: existing.id, reviewedAt: existing.reviewedAt ?? null, expiresAt: existing.expiresAt ?? null }
};

if (opts.write) {
	try {
		if (existsSync(opts.table)) {
			const stamp = new Date().toISOString().replace(/[:.]/g, "-");
			// 备份必须放在**放包目录之外**：compat/ 会随 npm 包发布（package.json 的 files 含 compat），
			// 把 .bak 写进去会被一起打包（1.1.5 第一次打包踩到：56 文件 vs 55）。
			const backupDir = join(PKG_ROOT, ".drydock-backups");
			mkdirSync(backupDir, { recursive: true });
			copyFileSync(opts.table, join(backupDir, `reviewed-hosts.json.bak-${stamp}`));
		}
		writeFileSync(opts.table, `${JSON.stringify(next, null, "\t")}\n`, "utf8");
		result.written = true;
	} catch (error) {
		console.error(`✖ 写盘失败：${error instanceof Error ? error.message : String(error)}`);
		process.exit(1);
	}
}

if (opts.json) {
	console.log(JSON.stringify(result, null, 2));
	process.exit(0);
}

console.log(`宿主：${facts.form} ${facts.version}（来源：${facts.source}）`);
console.log(`表：${opts.table}`);
console.log(
	result.previous === null
		? "… 表里没有同形态条目，将新增一条"
		: `… 命中已有条目 ${result.previous.id}（reviewedAt=${result.previous.reviewedAt} / expiresAt=${result.previous.expiresAt}）`
);
console.log(`\n候选条目：\n${JSON.stringify(candidate, null, "\t")}`);
console.log(
	result.dryRun
		? "\n（dry-run：未写盘。确认无误后加 --write --notes \"<复核凭据>\"）"
		: "\n✔ 已写入（旧表已备份为 .bak-<时间戳>）。下一步：npm run test:compat && node bin/drydock-doctor.mjs 复核门禁段。"
);
process.exit(0);
