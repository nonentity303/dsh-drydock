// test-release-body.mjs — 发布说明公开正文格式与生成器断言（离线、零依赖、无网络）
// 用法: node test/test-release-body.mjs
//
// 为什么需要它：2026-12-16 用户反馈 GitHub Release 正文里带着「待复核」「测试证据」「复核记录」等
// 内部状态信息；手工删一次不算修复。这里钉住 tools/dev/release-body.mjs 的拆分 / 生成 / 检查行为，
// 并校验当前版本（package.json version）的发布说明文档符合公开正文格式。
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { INTERNAL_MARKER, PUBLIC_FORBIDDEN, extractReleaseBody, releaseDocPath, splitReleaseDoc } from "../tools/dev/release-body.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(ROOT, "tools", "dev", "release-body.mjs");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const version = String(pkg.version ?? "");

let passed = 0;
const failures = [];
function check(name, fn) {
	try {
		const detail = fn() ?? "";
		passed += 1;
		console.log(`PASS ${name}${detail ? ` — ${detail}` : ""}`);
	} catch (error) {
		failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
		console.error(`FAIL ${name}\n     原因：${error instanceof Error ? error.message : String(error)}`);
	}
}
function assert(cond, message) {
	if (!cond) throw new Error(message);
}

const GOOD = [
	"# dsh-drydock 9.9.9（2026-12-16）",
	"",
	"> 通道：`next`；引擎范围：`0.3`。",
	"",
	"## 定位",
	"",
	"这是公开说明。",
	"",
	"## 安装",
	"",
	"```sh",
	"dsh plugin --profile web add dsh-drydock@9.9.9",
	"```",
	"",
	INTERNAL_MARKER,
	"",
	"## 测试证据",
	"",
	"| 套件 | 结果 |",
	"| --- | --- |",
	"| `node test/test-docs.mjs` | PASS |",
	"",
	"## 复核记录",
	"- 用户复核通过",
	"",
	"## 发布记录",
	"- tag 已推",
	""
].join("\n");

check("公开区与内部状态区按标记拆分", () => {
	const { publicBody, internalBody } = splitReleaseDoc(GOOD, { version: "9.9.9" });
	assert(publicBody.startsWith("# dsh-drydock 9.9.9"), "公开区应包含 H1 标题");
	assert(publicBody.includes("## 定位") && publicBody.includes("## 安装"), "公开区应保留定位与安装节");
	assert(!publicBody.includes("测试证据") && !publicBody.includes("复核记录") && !publicBody.includes("发布记录"), "内部节不应出现在公开区");
	assert(!publicBody.includes(INTERNAL_MARKER), "分隔标记不应留在公开区内容里");
	assert(internalBody.includes("## 测试证据") && internalBody.includes("## 复核记录"), "内部区应保留内部节");
	return "public 区干净、internal 区完整";
});

check("extractReleaseBody 只输出公开正文并以换行结尾", () => {
	const body = extractReleaseBody(GOOD, { version: "9.9.9" });
	assert(body.trimEnd().endsWith("```"), "公开正文应在内部标记之前结束");
	assert(!body.includes(INTERNAL_MARKER), "分隔标记不应进入正文");
	assert(!body.includes("测试证据"), "测试证据不应进入正文");
	assert(body.endsWith("\n"), "正文应以换行结尾");
	return `${body.length} 字符`;
});

check("缺分隔标记 → 拒绝（不会把整份文档当正文外发）", () => {
	let message = "";
	try {
		splitReleaseDoc(GOOD.replace(`\n${INTERNAL_MARKER}\n`, "\n"));
	} catch (error) {
		message = error instanceof Error ? error.message : String(error);
	}
	assert(message.includes("缺少内部分隔标记"), `应报缺少标记，实际：${message || "（未抛错）"}`);
	return message.slice(0, 40);
});

check("分隔标记出现两次 → 拒绝", () => {
	let message = "";
	try {
		splitReleaseDoc(`${GOOD}\n${INTERNAL_MARKER}\n`);
	} catch (error) {
		message = error instanceof Error ? error.message : String(error);
	}
	assert(message.includes("出现 2 次"), `应报重复标记，实际：${message || "（未抛错）"}`);
	return message.slice(0, 40);
});

for (const rule of PUBLIC_FORBIDDEN) {
	check(`公开区含内部状态词「${rule.label}」→ 拒绝`, () => {
		const bad = GOOD.replace("这是公开说明。", `这是公开说明。${rule.label.includes("状态行") ? "\n\n> **状态：待复核**" : rule.label.includes("收口") ? "（由队长在收口时填写）" : rule.label.includes("证据路径") ? " evidence/dsh-drydock@9.9.9.json" : rule.label}`);
		let message = "";
		try {
			splitReleaseDoc(bad, { version: "9.9.9" });
		} catch (error) {
			message = error instanceof Error ? error.message : String(error);
		}
		assert(message.includes("公开区含内部状态信息"), `应拒绝含「${rule.label}」的公开区，实际：${message || "（未抛错）"}`);
		return "已拦截";
	});
}

check("公开区缺一级标题 → 拒绝", () => {
	let message = "";
	try {
		splitReleaseDoc(`只有正文\n\n${INTERNAL_MARKER}\n`, {});
	} catch (error) {
		message = error instanceof Error ? error.message : String(error);
	}
	assert(message.includes("一级标题"), `应报缺一级标题，实际：${message || "（未抛错）"}`);
	return "已拦截";
});

check("公开区没有出现指定版本号 → 拒绝", () => {
	let message = "";
	try {
		splitReleaseDoc(GOOD, { version: "8.8.8" });
	} catch (error) {
		message = error instanceof Error ? error.message : String(error);
	}
	assert(message.includes("没有出现版本号 8.8.8"), `应报版本号缺失，实际：${message || "（未抛错）"}`);
	return "已拦截";
});

check(`当前版本发布说明 docs/releases/${version}.md 公开正文格式合格`, () => {
	const file = releaseDocPath(version, ROOT);
	const body = extractReleaseBody(readFileSync(file, "utf8"), { version });
	assert(body.includes(version), "公开正文应包含当前版本号");
	for (const rule of PUBLIC_FORBIDDEN) assert(!rule.test(body), `公开正文不应命中 ${rule.label}`);
	return `${file} → ${body.length} 字符公开正文`;
});

check("CLI --check 合格 exit 0、--out 写出公开正文、不合格 exit 1", () => {
	const dir = mkdtempSync(join(tmpdir(), "drydock-release-body-"));
	try {
		const good = join(dir, "good.md");
		writeFileSync(good, GOOD, "utf8");
		const out = join(dir, "body.md");
		execFileSync(process.execPath, [SCRIPT, good, "--out", out], { encoding: "utf8" });
		const body = readFileSync(out, "utf8");
		assert(body.startsWith("# dsh-drydock 9.9.9") && !body.includes("测试证据"), "写出的正文应只含公开区");
		execFileSync(process.execPath, [SCRIPT, version, "--check"], { cwd: ROOT, encoding: "utf8" });
		const bad = join(dir, "bad.md");
		writeFileSync(bad, "# dsh-drydock 8.8.8\n\n待复核\n", "utf8");
		let exitCode = 0;
		try {
			execFileSync(process.execPath, [SCRIPT, bad, "--check"], { encoding: "utf8", stdio: "pipe" });
		} catch (error) {
			exitCode = error.status ?? 1;
		}
		assert(exitCode === 1, `不合格文档应 exit 1，实际 ${exitCode}`);
		return "CLI 三条路径均符合预期";
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

console.log("");
if (failures.length > 0) {
	console.error(`测试失败：${failures.length}/${passed + failures.length} 项未通过`);
	for (const line of failures) console.error(`  - ${line}`);
	process.exit(1);
}
console.log(`全部通过：${passed}/${passed} 项（Release 公开正文格式，package.json version=${version}）`);
process.exit(0);
