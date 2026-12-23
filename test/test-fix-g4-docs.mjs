// test-fix-g4-docs.mjs — G4（1.2.5 安全修复：文档口径 + 发布链 CI）回归断言（离线、零依赖、无网络）
// 用法: node test-fix-g4-docs.mjs
//
// 为什么需要它：1.2.5 安全审计复核发现 SECURITY.md 有四处与实现不符/过时（发布状态、会话日志只读扫描、
// engines 版本、外部恢复脚本执行边界），README 的隔离预演免责也不够准确；同时 release.yml 把
// id-token: write 给整个 job（测试腿也持有发布凭据）、actions 用浮动 tag、attestation 只查字段存在。
// 这里把「文档说准」「权限只给发布 job」「actions 钉 SHA」「真实验签 + digest/身份比对」都钉成断言，
// 防止后续改工作流/改文档时悄悄退回旧口径。
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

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

function assert(condition, message) {
	if (!condition) throw new Error(message);
}

function readText(relPath) {
	const file = join(ROOT, relPath);
	return readFileSync(file, "utf8");
}

const security = readText("docs/SECURITY.md");
const readme = readText("README.md");
const pkg = JSON.parse(readText("package.json"));
const faq = readText("docs/FAQ.md");
const launcher = readText("docs/LAUNCHER.md");
const rescue = readText("docs/RESCUE.md");
const releaseText = readText(".github/workflows/release.yml");
const testText = readText(".github/workflows/test.yml");
const workflowCheckText = readText("tools/dev/workflow-check.mjs");
const releaseYaml = parse(releaseText);
const testYaml = parse(testText);

check("SECURITY 不再写死过时的 1.2.5 发布状态", () => {
	assert(security.includes("1.2.x"), "缺少「1.2.x」适用版本口径");
	for (const stale of ["待复核发布", "线上 `latest` 仍为 1.2.4"]) {
		assert(!security.includes(stale), `仍出现过时表述：${stale}`);
	}
	assert(security.includes("dist-tag") && security.includes("npm 页面为准"), "缺少「dist-tag 状态以 npm 页面为准」的指路");
});

check("README 版本口径跟随 package.json（不写死旧版本 / 待复核发布 / latest=1.2.4）", () => {
	for (const stale of ["待复核发布", "`latest` = **1.2.4**", "1.2.5 待发布"]) {
		assert(!readme.includes(stale), `README 仍出现过时表述：${stale}`);
	}
	assert(readme.includes(`本页对应版本：${pkg.version}`), `README 缺少本页对应版本 ${pkg.version}`);
	assert(readme.includes("以三个实时徽章为准"), "README 缺少 dist-tag 以实时徽章为准的指路");
});

check("SECURITY 活跃 turn 只读扫描口径准确（不读正文 / 不写入 / 不外传 / fail-closed unknown）", () => {
	assert(security.includes("lib/active-turn.mjs"), "缺少 lib/active-turn.mjs 说明");
	for (const token of ["turn/start", "turn/end", "`seq`", "`time`", "只读", "不保留 / 不记录 / 不导出消息正文", "不写入文件", "不外传", "fail-closed"]) {
		assert(security.includes(token), `缺少口径要素：${token}`);
	}
	assert(security.includes("`unknown`"), "缺少 unknown（fail-closed）说明");
	assert(!security.includes("不会碰的东西**：会话内容"), "仍保留旧的「不会碰的东西：会话内容」绝对化表述");
});

check("SECURITY 数据表登记只读扫描入口", () => {
	const row = security
		.split("\n")
		.find((line) => line.includes("`$DSH_HOME/sessions/**/session.vN.jsonl[.zstd]`") && line.startsWith("|"));
	assert(row, "数据表缺少 $DSH_HOME/sessions/** 会话日志行");
	assert(row.includes("只读"), "会话日志行未标只读");
	assert(row.includes("否（不写入、不外传）"), "会话日志行未在「写入 / 外传」列标明不写入、不外传");
});

check("SECURITY 令牌口径：每进程一枚（不是「一次性」）", () => {
	assert(!security.includes("一次性令牌"), "SECURITY.md 仍写「一次性令牌」");
	assert(security.includes("每进程一枚令牌"), "缺少「每进程一枚令牌」说明");
	assert(security.includes("进程存活期间可重复使用"), "缺少「进程存活期间可重复使用」说明");
	assert(security.includes("每次启动轮换"), "缺少重启轮换说明");
});

check("SECURITY engines / zstd 版本口径已更新", () => {
	assert(security.includes(">=22.12.0"), "缺少 engines.node >=22.12.0");
	assert(security.includes(">=0.1.7-rc.2 <0.3.0-0"), "缺少 engines.dsh 范围");
	assert(security.includes("22.15+"), "缺少 zstd 需要 Node 22.15+ / 24 的说明");
	assert(!security.includes("仍 `>=18.0.0`"), "仍写「engines.node 仍 >=18.0.0」");
	assert(!security.includes("`engines.node` 未收紧"), "仍写 engines.node 未收紧");
});

check("SECURITY E3/E4 补明探测目录脚本以当前用户权限执行、pin 校验与恢复前确认", () => {
	const section = security.split("## 五、威胁模型与已知限制")[0];
	const line = section.split("\n").find((text) => text.includes("E3/E4 外部备份探测与恢复入口"));
	assert(line, "缺少 E3/E4 条目");
	for (const token of ["rescue.mjs", "点我恢复.bat", "当前用户权限", "用户确认", "SHA-256", "backup-trust.json", "永不自动执行"]) {
		assert(line.includes(token), `E3/E4 条目缺少：${token}`);
	}
});

check("README 隔离预演 / probe 免责写准（不是沙箱、当前用户权限、不写未定细节）", () => {
	assert(readme.includes("预演不是沙箱：候选代码以当前用户权限运行"), "「更新前预演」行缺少非沙箱免责");
	const probeLine = readme.split("\n").find((line) => line.includes("隔离试跑 `probe`"));
	assert(probeLine, "缺少隔离试跑 probe 行");
	for (const token of ["**不是沙箱**", "候选代码以当前用户权限运行", "不做恶意代码判定", "不隔离文件系统与进程权限"]) {
		assert(probeLine.includes(token), `probe 行缺少：${token}`);
	}
});

check("README 数据边界与活跃 turn 只读探测一致", () => {
	const line = readme.split("\n").find((text) => text.includes("只动本机 profile"));
	assert(line, "缺少数据边界行");
	assert(line.includes("不碰凭据与会话正文"), "未区分「会话正文」");
	assert(line.includes("只读活跃 turn 探测"), "未说明只读活跃 turn 探测例外");
	assert(line.includes("不保留正文、不写入、不外传"), "未写清只读扫描边界");
});

check("release.yml：顶层仅 contents: read，无 id-token: write", () => {
	const permissions = releaseYaml.permissions;
	assert(permissions && typeof permissions === "object", "缺少顶层 permissions");
	assert(permissions.contents === "read", "顶层 contents 不是 read");
	assert(permissions["id-token"] !== "write", "顶层仍含 id-token: write（会泄漏给测试腿）");
	assert(!("attestations" in permissions), "顶层不应给 attestations 权限");
});

check("release.yml：测试/构建 job 仅 contents: read 且无 id-token；发布 job 才持有 id-token: write", () => {
	const jobs = Object.entries(releaseYaml.jobs ?? {});
	assert(jobs.length >= 2, "应将 verify 与 publish 拆成至少两个 job");
	const runsOf = (job) =>
		(job.steps ?? [])
			.map((step) => (typeof step?.run === "string" ? step.run : ""))
			.join("\n");
	const publishing = jobs.filter(([, job]) => /\bnpm\s+publish\b/.test(runsOf(job)));
	const building = jobs.filter(([, job]) => /\bnpm\s+(ci|test)\b/.test(runsOf(job)));
	assert(publishing.length >= 1, "没有找到跑 npm publish 的 job");
	assert(building.length >= 1, "没有找到跑 npm ci / npm test 的 job");
	for (const [jobId, job] of publishing) {
		assert(job.permissions && typeof job.permissions === "object", `发布 job ${jobId} 缺 job 级 permissions`);
		assert(job.permissions.contents === "read", `发布 job ${jobId} 的 contents 不是 read`);
		assert(job.permissions["id-token"] === "write", `发布 job ${jobId} 缺 job 级 id-token: write`);
		assert(!/\bnpm\s+(ci|test)\b/.test(runsOf(job)), `发布 job ${jobId} 仍跑 npm ci / npm test（测试代码可触达发布凭据）`);
	}
	for (const [jobId, job] of building) {
		assert(job.permissions && typeof job.permissions === "object", `测试/构建 job ${jobId} 缺 job 级 permissions`);
		assert(job.permissions.contents === "read", `测试/构建 job ${jobId} 的 contents 不是 read`);
		assert(job.permissions["id-token"] !== "write", `测试/构建 job ${jobId} 持有 id-token: write`);
	}
});

check("release.yml：所有 actions 钉到 40 位 commit SHA（无浮动 tag）", () => {
	const uses = [];
	for (const [jobId, job] of Object.entries(releaseYaml.jobs ?? {})) {
		if (typeof job?.uses === "string") uses.push(`job ${jobId}: ${job.uses}`);
		for (const step of job?.steps ?? []) {
			if (typeof step?.uses === "string") uses.push(`job ${jobId}: ${step.uses}`);
		}
	}
	assert(uses.length >= 6, `uses 数量异常（${uses.length}）`);
	for (const entry of uses) {
		const ref = entry.slice(entry.indexOf(": ") + 2).trim();
		if (ref.startsWith("./")) continue;
		assert(/^[^@\s]+@[0-9a-f]{40}$/.test(ref), `未钉 SHA：${entry}`);
	}
});

check("release.yml：attestation 校验做真实验签 + subject digest / 证书身份比对（不只查字段存在）", () => {
	const auditCheck = workflowCheckText.includes("release-attestation-signature") && workflowCheckText.includes("release-attestation-subject");
	assert(auditCheck, "workflow-check 缺少 attestation 真实验签 / digest 断言");
	for (const token of ["npm audit signatures", "--include-attestations", "dsseEnvelope", "subjectAltName", "issuer", "sha512"]) {
		assert(releaseText.includes(token), `release.yml 缺少验签要素：${token}`);
	}
	// in-toto / SLSA 的 subject.digest.sha512 是十六进制；npm dist.integrity 才是 sha512-<base64>。
	// 1.2.5 复核按 registry 真实 attestation 回放时发现旧写法拿 base64 比 subject 会永远失败，这里钉死。
	assert(releaseText.includes("Get-FileHash $local -Algorithm SHA512"), "subject digest 未用十六进制 sha512 计算（Get-FileHash -Algorithm SHA512）");
	assert(!releaseText.includes("$localSha512 = [Convert]::ToBase64String"), "仍用 base64 的 $localSha512 去比 subject digest（必失败）");
	// 负控：这些校验不能只在 verify job 里跑，必须在发布 job 的步骤文本中
	const jobs = Object.entries(releaseYaml.jobs ?? {});
	const runsOf = (job) =>
		(job.steps ?? [])
			.map((step) => (typeof step?.run === "string" ? step.run : ""))
			.join("\n");
	const publishingRuns = jobs
		.filter(([, job]) => /\bnpm\s+publish\b/.test(runsOf(job)))
		.map(([, job]) => runsOf(job))
		.join("\n");
	for (const token of ["npm audit signatures", "dsseEnvelope", "subjectAltName"]) {
		assert(publishingRuns.includes(token), `发布 job 内缺少验签步骤要素：${token}`);
	}
});

check("workflow-check 已纳入新断言（权限隔离 / 钉 SHA / 验签）", () => {
	for (const id of ["release-id-token", "release-id-token-isolation", "release-actions-pinned", "release-attestation-signature", "release-attestation-subject"]) {
		assert(workflowCheckText.includes(`"${id}"`), `workflow-check 缺少检查项 ${id}`);
	}
});

check("SECURITY A-02 CSP 最终口径（救援页/演习页 HTTP+meta 同一 nonce 策略；/ 与 /plugins 保留 unsafe-inline；3080 页列残余）", () => {
	assert(security.includes("HTTP 响应头 CSP 与页面 `<meta>` CSP 是同一策略"), "缺少「HTTP 头与 meta CSP 同一策略」口径");
	assert(security.includes("script-src 'nonce-<随机>'"), "缺少救援页 nonce CSP");
	assert(!security.includes("响应头保留 `unsafe-inline` 以兼容 3081 `/plugins`"), "仍写旧的「响应头保留 unsafe-inline」口径");
	assert(security.includes("3081 `/` 启动页、`/plugins` 兜底页"), "缺少 / 与 /plugins 保留 unsafe-inline 的说明");
	assert(security.includes("静态严格 CSP（`default-src 'none'; script-src 'none'"), "缺少非 HTML 响应静态严格 CSP");
	assert(security.includes("引擎内 3080 `/rescue`") && security.includes("本轮未改"), "缺少引擎内 3080 救援页 CSP 残余说明");
});

check("SECURITY C-03 备份恢复脚本 pin CLI 与执行边界（本机 CLI、无 HTTP 一键授权、仅当前用户权限）", () => {
	const section = security.split("## 五、威胁模型与已知限制")[0];
	const line = section.split("\n").find((text) => text.includes("E3/E4 外部备份探测与恢复入口"));
	assert(line, "缺少 E3/E4 条目");
	for (const token of ["--trust-backup", "--untrust-backup", "--list-backup-trust", "1.2.6 新增本机 CLI", "不暴露 HTTP 一键授权", "当前用户权限"]) {
		assert(line.includes(token), `E3/E4 条目缺少：${token}`);
	}
	assert(security.includes("`点我恢复.bat` **永不自动执行**"), "缺少 .bat 永不自动执行");
	assert(rescue.includes("--trust-backup") && launcher.includes("--trust-backup"), "RESCUE.md / LAUNCHER.md 未同步 pin CLI");
});

check("SECURITY A-04 无令牌 GET JSON 脱敏 + HTML 保留真实路径", () => {
	assert(security.includes("无令牌 JSON 脱敏（A-04）"), "缺少 A-04 脱敏说明");
	for (const token of ["`<profile>`", "`<home>`", "`<cwd>`", "`<backup>`", "`profileName`", "`backup.dirName`", "HTML 救援页与确认弹窗仍显示真实备份目录"]) {
		assert(security.includes(token), `A-04 口径缺少：${token}`);
	}
	assert(launcher.includes("读接口不需要令牌，但不返回本机绝对路径（A-04）"), "LAUNCHER.md 缺少 GET 脱敏说明");
});

check("SECURITY B-08 破坏性 RPC 残余与理由写清", () => {
	assert(security.includes("（B-08，残余）"), "缺少 B-08 残余条目");
	for (const token of ["owner 会话 = 信任边界", "Typert 描述符", "拿不到请求来源", "remote-access", "客户端二次确认"]) {
		assert(security.includes(token), `B-08 条目缺少：${token}`);
	}
	assert(faq.includes("owner 会话 = 信任边界"), "FAQ 缺少 B-08 残余说明");
});

check("FAQ 覆盖新口径（路径脱敏 / CSP / 备份恢复 / 令牌）", () => {
	for (const token of ["GET 接口不校验令牌，会泄露本机路径吗？", "救援页会被注入脚本吗？", "备份恢复会自动运行外部脚本吗？", "每进程随机令牌"]) {
		assert(faq.includes(token), `FAQ 缺少：${token}`);
	}
});

check("test.yml C-07 运行时依赖审计门禁（high/critical 阻断，网络波动不误杀）", () => {
	const jobs = Object.entries(testYaml.jobs ?? {});
	const runs = jobs.map(([, job]) => (job.steps ?? []).map((step) => (typeof step?.run === "string" ? step.run : "")).join("\n")).join("\n");
	for (const token of ["npm audit --omit=dev --json", "audit-gate", "UNAVAILABLE", "for attempt in 1 2 3", "process.exit(2)", "exit 0"]) {
		assert(runs.includes(token), `test.yml 缺少 C-07 门禁要素：${token}`);
	}
	assert(!/npm audit[^\n]*--audit-level=moderate/.test(runs), "不要把 moderate 纳入阻断口径");
	assert(workflowCheckText.includes('"test-prod-audit"'), "workflow-check 缺少 test-prod-audit 检查");
});

let failed = 0;
for (const result of results) {
	if (result.ok) {
		console.log(`PASS ${result.name}${result.detail ? ` — ${result.detail}` : ""}`);
	} else {
		failed += 1;
		console.error(`FAIL ${result.name} — ${result.detail}`);
	}
}
console.log(`\n${failed === 0 ? "PASS" : "FAIL"} ${results.length - failed} / ${results.length}`);
if (failed > 0) process.exit(1);
