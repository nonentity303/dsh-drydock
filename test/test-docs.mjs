// test-docs.mjs — 文档/发布件口径断言（离线、零依赖、无网络）
// 用法: node test-docs.mjs
//
// 为什么需要它（A 报告 S9）：README 曾停留在 1.0.1 的安全模型上（还写着 dshfind、公平取最高版本、
// "npm 包名将在下个版本迁移"），与代码直接矛盾，会误导读者对安全边界的判断。
// 1.0.4 起根 README 拆成「第一屏：特色 + 安装 + 升级自查」的入口页，细节进 docs/；
// 这里把「版本号动态一致」「行数上限」「第一屏必须出现什么」「信任模型事实不得丢」「拆分文件齐全」
// 都钉成断言，防止再次漂移。
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { extractReleaseBody } from "../tools/dev/release-body.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const results = [];
/** 记录一条断言；不抛异常，最后统一汇总（一次跑出所有问题比逐条修快）。 */
function check(name, fn) {
	let detail = "";
	let ok = false;
	try {
		detail = fn() ?? "";
		ok = true;
	} catch (error) {
		detail = error instanceof Error ? error.message : String(error);
	}
	results.push({ name, ok, detail });
}

function readText(relPath, label) {
	const file = join(ROOT, relPath);
	if (!existsSync(file)) throw new Error(`${label} 不存在：${relPath}`);
	return readFileSync(file, "utf8");
}

function lineCount(text) {
	return text.replace(/\n$/, "").split("\n").length;
}

function firstLines(text, n) {
	return text.replace(/\n$/, "").split("\n").slice(0, n).join("\n");
}

const pkg = JSON.parse(readText("package.json", "package.json"));
const version = String(pkg.version ?? "");

// ── (a) README / README.en 里的版本号必须等于 package.json 的 version（动态，不写死）──────
// 2026-11-27：版本号可能带**通道后缀**（如 `1.1.0-desktop.1`），所以下面的正则认完整 semver 预发布段，
// 不能只认 `x.y.z` —— 否则新通道一上线，"版本一致"这条断言就永久红（属于断言本身过时，不是文档错）。
const readme = readText("README.md", "README.md");
const readmeEn = readText("README.en.md", "README.en.md");

function versionFrom(text, re, label) {
	const m = re.exec(text);
	if (m === null) throw new Error(`${label} 找不到版本标注行（正则 ${re}）`);
	return m[1];
}

check("README.md 版本号 == package.json version", () => {
	const got = versionFrom(readme, /本页对应版本[：:]\s*(\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?)/, "README.md");
	if (got !== version) throw new Error(`README.md 写的是 ${got}，package.json 是 ${version}`);
	return `package.json ${version} → README.md ${got}`;
});

check("README.en.md 版本号 == package.json version", () => {
	const got = versionFrom(readmeEn, /Current version[：:]\s*(\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?)/i, "README.en.md");
	if (got !== version) throw new Error(`README.en.md 写的是 ${got}，package.json 是 ${version}`);
	return `package.json ${version} → README.en.md ${got}`;
});

// ── (b) 行数上限：根 README 是入口页，不是手册 ───────────────────────────────────
// 2026-12-05：Home 页二次修剪（1.1.7 发布前）：旧版本更新历史移入 docs/releases/ + CHANGELOG，
// 能力细节移入 docs/能力总览.md；上限从 180/140 收紧到 120/120，防止首页再膨胀。
const README_MAX_LINES = 120;
const README_EN_MAX_LINES = 120;
check(`README.md ≤ ${README_MAX_LINES} 行`, () => {
	const n = lineCount(readme);
	if (n > README_MAX_LINES) throw new Error(`README.md 现有 ${n} 行，超过 ${README_MAX_LINES} 行上限（细节应移入 docs/）`);
	return `${n} 行`;
});
check(`README.en.md ≤ ${README_EN_MAX_LINES} 行`, () => {
	const n = lineCount(readmeEn);
	if (n > README_EN_MAX_LINES) throw new Error(`README.en.md 现有 ${n} 行，超过 ${README_EN_MAX_LINES} 行上限`);
	return `${n} 行`;
});

// ── (c) 第一屏（前 80 行）必须让读者看到「能力总览 + 安装 + 文档导航里的旧包升级入口」──
const INSTALL_CMD = "dsh plugin --profile web add dsh-drydock";
check("README.md 前 80 行含安装命令", () => {
	const head = firstLines(readme, 80);
	if (!head.includes(INSTALL_CMD)) throw new Error(`前 80 行没有安装命令 "${INSTALL_CMD}"`);
	return `含 "${INSTALL_CMD}"`;
});
check("README.md 把升级自查移入文档导航，旧包升级指引归 INSTALL", () => {
	const head = firstLines(readme, 80);
	if (/^##\s*升级自查/m.test(readme)) throw new Error("README 不应再有独立「升级自查」小节：旧包升级指引应放在 docs/INSTALL.md，并由文档导航链接");
	if (!head.includes("从旧包升级") || !head.includes("docs/INSTALL.md#legacy-upgrade")) {
		throw new Error("前 80 行的文档导航没有「从旧包升级」入口（0.9.1 之前老用户仍要能找到）");
	}
	const installDoc = readText("docs/INSTALL.md", "INSTALL 文档");
	if (!installDoc.includes('<a id="legacy-upgrade"></a>')) throw new Error("docs/INSTALL.md 缺少 legacy-upgrade 锚点");
	if (!installDoc.includes("dsh-plugin-manager-pro") || !installDoc.includes("0.9.1")) {
		throw new Error("docs/INSTALL.md 缺少旧包淘汰 / 0.9.1 之前的升级指引");
	}
	return "升级自查不在首页；文档导航直达 INSTALL 旧包升级节";
});
check("README.md 含 hero 定位句「引擎的备用船坞」", () => {
	if (!readme.includes("引擎的备用船坞")) throw new Error("缺少 hero 定位句");
	if (!readme.includes("熄火时能靠岸，坏了能修，改错了能退")) throw new Error("hero 句缺少人话解释");
	return "hero 句在位";
});
check("README.md 把「能力总览」放在安装之前，且核心能力齐全", () => {
	// 2026-12-30：能力总览提前到第一屏；升级自查移到文档导航后的 INSTALL 锚点。
	const capAt = readme.search(/##\s*能力总览/);
	const installAt = readme.search(/##\s*安装/);
	if (capAt < 0) throw new Error("缺「能力总览」小节");
	if (installAt < 0 || capAt > installAt) throw new Error("「能力总览」应位于「安装」之前");
	const needed = {
		"独立救援工具链": /独立救援工具链/,
		"更新前预演": /更新前预演/,
		"事务化卸载": /事务化卸载/,
		"更新源信任模型": /更新源信任模型/,
		"3081 兜底页": /3081\s*兜底页/,
		"运维内核": /运维内核/,
	};
	const missing = Object.entries(needed).filter(([, re]) => !re.test(readme)).map(([label]) => label);
	if (missing.length > 0) throw new Error(`能力总览缺：${missing.join("、")}`);
	return "能力总览在安装之前，6 类能力均在位";
});
check("README.md 前 80 行含「安装」小节，且首页不再有「升级自查」小节", () => {
	const head = firstLines(readme, 80);
	if (!/##\s*安装/.test(head)) throw new Error("前 80 行没有「安装」小节");
	if (/^##\s*升级自查/m.test(readme)) throw new Error("「升级自查」应已移入 INSTALL 文档并由导航链接");
	return "安装在前 80 行；升级自查已摘出首页";
});
check("README.en.md 前 80 行含安装命令与旧包升级入口", () => {
	const head = firstLines(readmeEn, 80);
	if (!head.includes(INSTALL_CMD)) throw new Error(`前 80 行没有安装命令 "${INSTALL_CMD}"`);
	if (!/upgrade/i.test(head)) throw new Error("前 80 行没有 upgrade / deprecation 引导");
	if (!head.includes("docs/INSTALL.md#legacy-upgrade")) throw new Error("前 80 行的文档导航没有旧包升级入口");
	return "英文第一屏含安装 + 旧包升级入口";
});

// ── (d) 过时表述必须删干净（S9 的四条：dshfind / 取最高版本 / 下个版本迁移 / 正式发布版 1.0.0）──
const README_STALE = {
	"dshfind（插件超市源已整体移除）": "dshfind",
	"取最高版本（已改为 registry 权威）": "取最高版本",
	"下个版本迁移（包名已迁移完成）": "下个版本迁移",
	"正式发布版 1.0.0（版本号必须动态跟 package.json）": "正式发布版 1.0.0",
};
check("README.md 不含过时表述", () => {
	const hits = [];
	for (const [label, needle] of Object.entries(README_STALE)) {
		if (readme.includes(needle)) hits.push(label);
	}
	if (hits.length > 0) throw new Error(`仍有 ${hits.length} 处：${hits.join("；")}`);
	return `${Object.keys(README_STALE).length} 个模式均未命中`;
});

const README_EN_STALE = {
	dshfind: "dshfind",
	"highest version wins（已改为权威层比较）": "highest version wins",
	"Published release 1.0.0（已改为 Current version）": "Published release 1.0.0",
	"will be marked deprecated（弃用提示已挂）": "will be marked deprecated",
};
check("README.en.md 不含过时表述", () => {
	const hits = [];
	for (const [label, needle] of Object.entries(README_EN_STALE)) {
		if (readmeEn.includes(needle)) hits.push(label);
	}
	if (hits.length > 0) throw new Error(`仍有 ${hits.length} 处：${hits.join("；")}`);
	return `${Object.keys(README_EN_STALE).length} 个模式均未命中`;
});

// ── (e) 新口径的关键事实不得在拆分中丢失（README 或 docs/SECURITY.md 任一处写到即可）─────
const securityPath = "docs/SECURITY.md";
const security = existsSync(join(ROOT, securityPath)) ? readFileSync(join(ROOT, securityPath), "utf8") : "";
const installForFacts = existsSync(join(ROOT, "docs/INSTALL.md")) ? readFileSync(join(ROOT, "docs/INSTALL.md"), "utf8") : "";
const zhCorpus = `${readme}\n${security}\n${installForFacts}`;

const README_FACTS = {
	"默认源含 npm 官方": "registry.npmjs.org",
	"默认源含 npmmirror": "npmmirror",
	"显式权威字段 authoritative": "authoritative",
	"明文源开关 allowInsecure": "allowInsecure",
	"明文仅兜底口径": "明文 · 仅兜底",
	"next 只在 @deepseek-ai/*": "@deepseek-ai/*",
	"下载目录 provenance": "provenance",
	"旧包已挂弃用提示": "已挂弃用提示",
};
check("信任模型 / 弃用口径事实在 README、docs/SECURITY.md 或 docs/INSTALL.md", () => {
	const missing = Object.entries(README_FACTS).filter(([, needle]) => !zhCorpus.includes(needle)).map(([label]) => label);
	if (missing.length > 0) throw new Error(`README、docs/SECURITY.md 与 docs/INSTALL.md 都缺少：${missing.join("；")}`);
	return `${Object.keys(README_FACTS).length} 条事实均在位`;
});

const README_EN_FACTS = {
	authoritative: "authoritative",
	allowInsecure: "allowInsecure",
	npmmirror: "npmmirror",
	"next track": "next",
	provenance: "provenance",
	"plaintext fallback label": "plaintext · fallback only",
};
check("README.en.md 覆盖 1.0.3 信任模型口径", () => {
	const missing = Object.entries(README_EN_FACTS).filter(([, needle]) => !readmeEn.includes(needle)).map(([label]) => label);
	if (missing.length > 0) throw new Error(`缺少：${missing.join("；")}`);
	return `${Object.keys(README_EN_FACTS).length} 条事实均在位`;
});

// ── (f) 拆分后的 docs 必须齐全，且 docs/README.md 索引指向它们 ──────────────────────
const NEW_DOCS = ["INSTALL.md", "USAGE.md", "SECURITY.md", "RESCUE.md", "COMPATIBILITY.md", "FAQ.md"];
check("docs/ 下 6 个新文档存在且非空", () => {
	const bad = [];
	for (const name of NEW_DOCS) {
		const rel = `docs/${name}`;
		const file = join(ROOT, rel);
		if (!existsSync(file)) {
			bad.push(`${rel} 不存在`);
			continue;
		}
		const text = readFileSync(file, "utf8");
		if (text.length < 500) bad.push(`${rel} 过短（${text.length} 字符）`);
		if (!/^#\s/m.test(text)) bad.push(`${rel} 缺一级标题`);
	}
	if (bad.length > 0) throw new Error(bad.join("；"));
	return `${NEW_DOCS.length} 个文件均存在`;
});

check("docs/README.md 索引包含 6 个新文档", () => {
	const index = readText("docs/README.md", "docs/README.md");
	const missing = NEW_DOCS.filter((name) => !index.includes(name));
	if (missing.length > 0) throw new Error(`索引里缺少：${missing.join("、")}`);
	return "6 个新文档均已入索引";
});

check("docs/archive/README-v0.9.1-full.md 标注为 0.9.1 存档、非当前手册", () => {
	const text = readText("docs/archive/README-v0.9.1-full.md", "存档全文");
	if (!/0\.9\.1/.test(text)) throw new Error("没写 0.9.1 存档");
	if (!/存档|归档/.test(text)) throw new Error("没写「存档 / 归档」");
	if (!/不是当前版本手册|非当前手册|不是当前手册/.test(text)) throw new Error("没说明「不是当前版本手册」");
	return "0.9.1 存档标注在位";
});

// ── (g) README / docs 相对链接不得断（拆分最容易留下的坑）──────────────────────────
check("README 与 docs 的相对链接可达（不含 0.9.1 存档全文）", () => {
	const files = ["README.md", "README.en.md", "docs/README.md", ...NEW_DOCS.map((n) => `docs/${n}`)];
	const broken = [];
	for (const rel of files) {
		const text = readText(rel, rel);
		const base = dirname(join(ROOT, rel));
		for (const raw of text.match(/\]\(([^)\s]+)\)/g) ?? []) {
			const target = raw.slice(2, -1).split("#")[0];
			if (target === "" || /^(https?:|mailto:)/i.test(target)) continue;
			if (!existsSync(resolve(base, decodeURI(target)))) broken.push(`${rel} → ${target}`);
		}
	}
	if (broken.length > 0) throw new Error(`断链 ${broken.length} 处：${broken.join("；")}`);
	return `${files.length} 个文档相对链接全部可达`;
});

// ── (h) docs/releases/<version>.md 必须存在，且写明本版内容 ──────────────────────
// 2026-12-05：删掉「必须提到 c955b9d」这条断言 —— 该提交（dshfind → ADP 文案）早在 v1.0.3
// 就已随正式版发布，之前每个发布说明都照抄一句「本地待发的文案修正 c955b9d 仍在本版内」，
// 造成跨版本的事实漂移。历史发布说明保持原样，后续版本不再要求复述它。
const releasePath = `docs/releases/${version}.md`;
check(`${releasePath} 存在且含版本号`, () => {
	const text = readText(releasePath, "发布说明");
	if (!text.includes(version)) throw new Error(`文件里没有出现 ${version}`);
	return `${releasePath}（${text.length} 字符）`;
});

check(`${releasePath} 的测试证据表已由队长收口填写`, () => {
	const text = readText(releasePath, "发布说明");
	if (text.includes("（由队长在收口时填写）")) throw new Error("发布说明里仍有「（由队长在收口时填写）」占位：未跑过的测试不能写成全绿");
	// 证据表必须覆盖本版新增/修改的测试套件（名字出现即可，不校验具体数字，避免每次跑测试都要改文档）
	for (const name of ["test-security-provenance.mjs", "test-downloader.mjs", "test-ux.mjs", "test-launcher.mjs", "test-docs.mjs"]) {
		if (!text.includes(name)) throw new Error(`证据表缺少 ${name} 的结果行`);
	}
	return "无占位且覆盖 5 个关键套件";
});

check(`${releasePath} 符合公开发布正文格式（公开区不含内部状态信息）`, () => {
	// 2026-12-16 起：公开区与内部状态区用 <!-- drydock:internal --> 分隔，GitHub Release 只取公开区；
	// 公开区不得出现「待复核 / 测试证据 / 复核记录 / 发布记录 / 状态行 / 证据路径」等内部状态信息。
	const text = readText(releasePath, "发布说明");
	const body = extractReleaseBody(text, { version });
	return `分隔标记在位，公开正文 ${body.length} 字符`;
});

// ── (i) CHANGELOG 必须有本版条目 ──────────────────────────────────────────────
check("CHANGELOG.md 含本版条目", () => {
	const text = readText("CHANGELOG.md", "CHANGELOG.md");
	if (!text.includes(version)) throw new Error(`CHANGELOG.md 里没有 ${version}`);
	if (!text.includes(`## [${version}]`)) throw new Error(`缺少 "## [${version}]" 条目标题（跑 node tools/dev/gen-changelog.mjs 生成）`);
	return `含 ## [${version}]`;
});

// ── (j) 发布件一致性：scripts.test 末尾挂上本测试 ────────────────────────────────
check("package.json scripts.test 末尾挂了 test-docs.mjs", () => {
	const test = String(pkg.scripts?.test ?? "");
	if (!/&& node test\/test-docs\.mjs$/.test(test)) throw new Error(`scripts.test 末尾不是 "&& node test/test-docs.mjs"：${test.slice(-60)}`);
	return "已挂载";
});

// ── (k) docs 索引覆盖：docs/ 顶层每个 .md 都必须登记在 docs/README.md ────────────
// 为什么：2026-12-03 写《仓库与文档规范》时发现 18 个顶层文档里有 2 个（审查报告、桌面版移植设计）
// 根本没进索引 —— 等于"加了文档没人找得到"。这条守住"一类文档一个去处"的最低要求。
check("docs/ 顶层 .md 全部登记在 docs/README.md 索引", () => {
	const dir = join(ROOT, "docs");
	const all = readdirSync(dir).filter((name) => name.endsWith(".md") && name !== "README.md");
	const index = readText("docs/README.md", "docs/README.md");
	const missing = all.filter((name) => !index.includes(name));
	if (missing.length > 0) throw new Error(`未登记到 docs/README.md：${missing.join("、")}（新增文档必须在索引表里加一行）`);
	return `${all.length} 个顶层文档均已登记`;
});

// ── 汇总输出 ────────────────────────────────────────────────────────────────
let failed = 0;
for (const { name, ok, detail } of results) {
	if (ok) {
		console.log(`PASS ${name} — ${detail}`);
	} else {
		failed += 1;
		console.error(`FAIL ${name}\n     原因：${detail}`);
	}
}

if (failed > 0) {
	console.error(`\n测试失败：${failed}/${results.length} 项未通过（文档与 package.json version=${version} 口径不一致）`);
	process.exit(1);
}
console.log(`\n全部通过：${results.length}/${results.length} 项（package.json version=${version}）`);
process.exit(0);
