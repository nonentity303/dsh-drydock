#!/usr/bin/env node
/**
 * workflow-check.mjs — `.github/workflows/*.yml` 的结构自检（离线、纯静态；不联网、不跑 Actions）。
 *
 * 为什么要有它：本仓库的发布门禁全在 workflow 里，而 workflow 一旦写坏（少 job、TAB 缩进、
 * 权限放成 write-all、`run:` 空块、发布腿不是 OIDC、测试腿缺 node 24）不会在本地报错 ——
 * 只有"推上去才发现红"，代价是发布被卡住。这个脚本把**结构层面的红线**变成一条可本地跑的断言，
 * CI 里也跑同一份（test.yml 的「门禁 · 工作流结构自检」步骤）。
 *
 * 检查项（每个文件）：
 *   1. YAML 可解析（有语法错误直接 FAIL，并打印报错）
 *   2. 顶层键 name / on / jobs 都存在且非空
 *   3. 无 TAB 缩进（YAML 禁止用 TAB 缩进；block scalar 的脚本文本内部不算）
 *   4. permissions 存在，且不是 `write-all`（过度授权的发布工作流必须显式列权限）
 *   5. jobs 非空；每个 job 有 runs-on（或用 `uses:` 复用工作流）；步骤非空；
 *      每个 step 至少有一个非空的 run 或 uses（空 `run:` 会让 GitHub 静默跳过，是最阴的假门禁）
 *   6. release 工作流（release.yml）：
 *      · `npm publish … --provenance`；顶层 permissions 不得含 `id-token: write`；
 *        发布 job 必须持有 job 级 `id-token: write`；跑 `npm ci` / `npm test` 的 job 不得持有 id-token，
 *        发布 job 也不得跑 `npm ci` / `npm test`（C-05：测试腿与 OIDC 权限隔离）；
 *      · 所有 `uses:` 必须钉到 40 位 commit SHA（不能是浮动 tag / 分支）；
 *      · 发布 job 必须 `npm audit signatures` 真实验签，并解码 provenance 的 DSSE payload 比对
 *        subject digest 与证书身份（不能只查字段存在）
 *   7. test 工作流（test.yml）：必须包含 node 24 腿 与 `tools/dev/gate-check.mjs` 门禁步骤；
 *      必须含 C-07 运行时依赖门禁（`npm audit --omit=dev --json`，解析 high/critical，网络不可用重试后放行）
 *
 * 用法：
 *   node tools/dev/workflow-check.mjs                    # 检查 .github/workflows/ 下全部 *.yml
 *   node tools/dev/workflow-check.mjs --file <path>      # 只检查指定文件（可重复；负控验证用）
 *   node tools/dev/workflow-check.mjs --json             # 机读 JSON
 *   node tools/dev/workflow-check.mjs --help
 *
 * 退出码：0 = 全过；1 = 有 FAIL；2 = 用法错误。
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMap, isScalar, isSeq, parseDocument } from "yaml";

const SELF = fileURLToPath(import.meta.url);
const ROOT = resolve(dirname(SELF), "..", "..");
const WORKFLOW_DIR = join(ROOT, ".github", "workflows");

const USAGE = `drydock workflow 结构自检（tools/dev/workflow-check.mjs）

用法：
  node tools/dev/workflow-check.mjs [--json] [--file <path>]... [--help]

选项：
  --file <path>   只检查指定文件（可重复；相对路径按当前目录解析）
  --json          只输出机读 JSON
  --help, -h      显示本帮助

检查项：
  · YAML 可解析 / 顶层 name·on·jobs 齐全 / 无 TAB 缩进 / permissions 存在且非 write-all
  · 每个 job 有 runs-on 或 uses；每个 step 有非空的 run 或 uses
  · release.yml：npm publish --provenance；顶层无 id-token: write；仅发布 job 有 job 级 id-token: write；
    测试 job 不持有 id-token、发布 job 不跑 npm ci/npm test；所有 uses 钉 40 位 commit SHA；
    发布 job 用 npm audit signatures 真实验签并比对 provenance subject digest / 证书身份
  · test.yml 必须包含 node 24 腿、tools/dev/gate-check.mjs 步骤，以及 C-07 运行时依赖门禁
    （npm audit --omit=dev --json，解析 high/critical，网络不可用重试后放行）

退出码：0 = 全过；1 = 有 FAIL；2 = 用法错误
`;

// ──────────────────────────────────────────────────────────────
// 小工具
// ──────────────────────────────────────────────────────────────

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

/** 标量节点的值（非标量返回 null）。 */
function scalarValueOf(node) {
	return isScalar(node) ? node.value : null;
}

/** 取 map 节点里某个键对应的值节点（没有返回 undefined）。 */
function mapEntryNode(node, key) {
	if (!isMap(node)) return undefined;
	return node.items.find((pair) => scalarValueOf(pair.key) === key)?.value;
}

/** 去掉空行与纯注释行后是否还有内容（`run: |` 的空块在这里被抓到）。 */
function hasEffectiveContent(text) {
	if (typeof text !== "string") return false;
	return text
		.split("\n")
		.map((line) => line.trim())
		.some((line) => line !== "" && !line.startsWith("#"));
}

/** 收集 block scalar（`run: |` / `run: >`）的内容区间，TAB 检查要跳过它们（脚本文本里允许 TAB）。 */
function blockScalarRanges(doc) {
	const ranges = [];
	const visit = (node) => {
		if (node === null || typeof node !== "object") return;
		if ((node.type === "BLOCK_LITERAL" || node.type === "BLOCK_FOLDED") && Array.isArray(node.range)) {
			ranges.push([node.range[0], node.range[1]]);
			return;
		}
		if (isMap(node)) {
			for (const pair of node.items) {
				visit(pair.key);
				visit(pair.value);
			}
			return;
		}
		if (isSeq(node)) for (const item of node.items) visit(item);
	};
	visit(doc.contents);
	return ranges;
}

/** 找出「用 TAB 当缩进」的行号（1 起）。block scalar 内容里的 TAB 不算。 */
function findTabIndentedLines(raw, ranges) {
	const bad = [];
	let offset = 0;
	raw.split("\n").forEach((line, index) => {
		const insideBlockScalar = ranges.some(([start, end]) => offset >= start && offset <= end);
		if (!insideBlockScalar && /^[ ]*\t/.test(line)) bad.push(index + 1);
		offset += line.length + 1; // +1 = 被 split 掉的 \n
	});
	return bad;
}

/** 在整棵 JS 树里找「键名 ∈ keys 且值 == wanted」的路径（用于 node 24 腿的判定）。 */
function findKeyValues(value, keys, wanted) {
	const hits = [];
	const visit = (current, trail) => {
		if (Array.isArray(current)) {
			// 矩阵简写 `node: [22, 24]` 是常见写法：数组元素本身也要参与匹配，
			// 且要在路径里带上父键（否则 log 里只看到 `.strategy.matrix.[1]`，没人知道那是 node）。
			current.forEach((item, index) => {
				const nodeTrail = trail.length > 0 ? [...trail, `[${index}]`] : [`[${index}]`];
				if (keys.includes(trail[trail.length - 1]) && String(item) === String(wanted)) {
					const parent = trail.slice(0, -1).join(".");
					hits.push(`${parent}.${trail[trail.length - 1]}[${index}]=${String(item)}`);
				}
				visit(item, nodeTrail);
			});
			return;
		}
		if (current === null || typeof current !== "object") return;
		for (const [key, child] of Object.entries(current)) {
			const nextTrail = [...trail, key];
			if (keys.includes(key) && String(child) === String(wanted)) hits.push(nextTrail.join("."));
			visit(child, nextTrail);
		}
	};
	visit(value, []);
	return hits;
}

// ──────────────────────────────────────────────────────────────
// 单个 workflow 的检查
// ──────────────────────────────────────────────────────────────

function checkWorkflow(absPath, label) {
	const checks = [];
	const add = (id, title, ok, detail = "") => checks.push({ id, title, ok, detail });
	const role = basename(absPath) === "release.yml" ? "release" : basename(absPath) === "test.yml" ? "test" : "generic";

	let raw;
	try {
		raw = readFileSync(absPath, "utf8").replace(/^\uFEFF/, "");
	} catch (error) {
		add("readable", "文件可读", false, error instanceof Error ? error.message : String(error));
		return { file: label, role, checks };
	}
	add("readable", "文件可读", true);

	const doc = parseDocument(raw);
	if (doc.errors.length > 0) {
		add(
			"yaml-parse",
			"YAML 可解析",
			false,
			doc.errors.map((error) => error.message).join("；")
		);
		return { file: label, role, checks };
	}
	add("yaml-parse", "YAML 可解析", true);

	// 2) 顶层键
	const nameNode = doc.get("name", true);
	const onNode = doc.get("on", true);
	const jobsNode = doc.get("jobs", true);
	const nameValue = scalarValueOf(nameNode);
	add("top-key-name", "顶层键 name 存在且非空", typeof nameValue === "string" && nameValue.trim() !== "", typeof nameValue === "string" ? nameValue : "(缺失/非标量)");
	const onPresent = onNode !== undefined && (isMap(onNode) ? onNode.items.length > 0 : isSeq(onNode) ? onNode.items.length > 0 : isScalar(onNode) ? String(onNode.value).trim() !== "" : true);
	add("top-key-on", "顶层键 on 存在且非空", onPresent, onPresent ? "" : "缺少触发条件");
	add("top-key-jobs", "顶层键 jobs 存在", isMap(jobsNode), isMap(jobsNode) ? "" : "jobs 必须是 map");

	// 3) TAB 缩进
	const tabLines = findTabIndentedLines(raw, blockScalarRanges(doc));
	add("no-tab-indent", "无 TAB 缩进", tabLines.length === 0, tabLines.length === 0 ? "" : `第 ${tabLines.slice(0, 8).join(", ")} 行用 TAB 缩进`);

	// 4) permissions
	const permissionsNode = doc.get("permissions", true);
	let permissionsOk = false;
	let permissionsDetail = "缺少 permissions";
	if (isScalar(permissionsNode)) {
		const value = String(permissionsNode.value).trim();
		permissionsOk = value !== "write-all";
		permissionsDetail = value === "write-all" ? "permissions: write-all（禁止全局写权限）" : `permissions: ${value}`;
	} else if (isMap(permissionsNode)) {
		const values = permissionsNode.items.map((pair) => [scalarValueOf(pair.key) ?? "(非标量键)", scalarValueOf(pair.value)]);
		const writeAll = values.filter(([, value]) => String(value).trim() === "write-all");
		permissionsOk = writeAll.length === 0;
		permissionsDetail = writeAll.length === 0 ? values.map(([key, value]) => `${key}: ${value}`).join(", ") || "(空)" : `含 write-all：${writeAll.map(([key]) => key).join(", ")}`;
	}
	add("permissions", "permissions 存在且不是 write-all", permissionsOk, permissionsDetail);

	// 5) jobs / steps 结构
	const js = doc.toJS() ?? {};
	const jobs = js.jobs;
	const jobEntries = jobs !== null && typeof jobs === "object" && !Array.isArray(jobs) ? Object.entries(jobs) : [];
	add("jobs-nonempty", "jobs 非空", jobEntries.length > 0, `${jobEntries.length} 个 job`);

	const stepRecords = [];
	const structureProblems = [];
	for (const [jobId, job] of jobEntries) {
		if (job === null || typeof job !== "object" || Array.isArray(job)) {
			structureProblems.push(`job ${jobId} 不是对象`);
			continue;
		}
		const reusable = typeof job.uses === "string" && job.uses.trim() !== "";
		const runsOn = job["runs-on"];
		const runsOnOk = typeof runsOn === "string" ? runsOn.trim() !== "" : Array.isArray(runsOn) || (runsOn !== null && typeof runsOn === "object");
		if (!reusable && !runsOnOk) structureProblems.push(`job ${jobId} 缺 runs-on（也没有 uses）`);
		if (reusable) continue;
		if (!Array.isArray(job.steps) || job.steps.length === 0) {
			structureProblems.push(`job ${jobId} 没有 steps`);
			continue;
		}
		job.steps.forEach((step, index) => {
			if (step === null || typeof step !== "object") {
				structureProblems.push(`job ${jobId} 第 ${index + 1} 个 step 不是对象`);
				return;
			}
			stepRecords.push({ jobId, index, step });
			if (hasOwn(step, "run")) {
				if (!hasEffectiveContent(step.run)) structureProblems.push(`job ${jobId} 第 ${index + 1} 个 step 的 run 为空`);
			} else if (!(typeof step.uses === "string" && step.uses.trim() !== "")) {
				structureProblems.push(`job ${jobId} 第 ${index + 1} 个 step 既没有 run 也没有 uses`);
			}
		});
	}
	add("jobs-structure", "每个 job 有 runs-on/uses，每个 step 有非空 run 或 uses", structureProblems.length === 0, structureProblems.join("；"));

	// 6) release 专项
	if (role === "release") {
		const permissionsOf = (job) =>
			job !== null && typeof job === "object" && job.permissions !== null && typeof job.permissions === "object" && !Array.isArray(job.permissions)
				? job.permissions
				: {};
		const topPermissions =
			js.permissions !== null && typeof js.permissions === "object" && !Array.isArray(js.permissions) ? js.permissions : {};
		const topIdToken = topPermissions["id-token"];
		const stepRunsOf = (job) =>
			Array.isArray(job?.steps) ? job.steps.map((step) => (typeof step?.run === "string" ? step.run : "")) : [];
		const runsNpmPublish = (job) => stepRunsOf(job).some((text) => /\bnpm\s+publish\b/.test(text));
		const runsNpmInstallOrTest = (job) => stepRunsOf(job).some((text) => /\bnpm\s+(ci|test)\b/.test(text));

		// 6a) OIDC 权限只给发布 job：顶层不得有 id-token: write；所有跑 npm publish 的 job 必须有 job 级 id-token: write
		const publishingJobs = jobEntries.filter(([, job]) => runsNpmPublish(job));
		const publishingJobIds = publishingJobs.map(([jobId]) => jobId);
		const publishingWithIdToken = publishingJobs.filter(([, job]) => permissionsOf(job)["id-token"] === "write").map(([jobId]) => jobId);
		const topLeak = topIdToken === "write";
		const idTokenOk = !topLeak && publishingJobs.length > 0 && publishingWithIdToken.length === publishingJobs.length;
		add(
			"release-id-token",
			"release 工作流：仅 npm publish 的 job 持有 job 级 id-token: write（顶层不给）",
			idTokenOk,
			`顶层 id-token: ${topIdToken ?? "(无)"}；发布 job：${publishingJobIds.join(", ") || "(无)"}；其中 job 级 id-token: write：${publishingWithIdToken.join(", ") || "(无)"}`
		);

		// 6b) 测试腿与发布腿隔离：跑 npm ci / npm test 的 job 不得有 id-token，发布 job 不得跑 npm ci / npm test
		const testJobsWithIdToken = jobEntries
			.filter(([, job]) => runsNpmInstallOrTest(job) && permissionsOf(job)["id-token"] === "write")
			.map(([jobId]) => jobId);
		const publishJobsRunningTests = publishingJobs.filter(([, job]) => runsNpmInstallOrTest(job)).map(([jobId]) => jobId);
		const isolationProblems = [];
		if (testJobsWithIdToken.length > 0) isolationProblems.push(`跑 npm ci/npm test 的 job 也有 id-token: write：${testJobsWithIdToken.join(", ")}`);
		if (publishJobsRunningTests.length > 0) isolationProblems.push(`发布 job 还在跑 npm ci/npm test：${publishJobsRunningTests.join(", ")}`);
		add(
			"release-id-token-isolation",
			"release 工作流：测试 job 不持有 id-token，发布 job 不跑 npm ci/npm test",
			isolationProblems.length === 0,
			isolationProblems.join("；") || "verify / publish 已隔离"
		);

		// 6c) actions 钉 commit SHA：step 级与 job 级 uses 都要检查；本地 `./` 复用动作除外
		const usesList = [];
		for (const [jobId, job] of jobEntries) {
			if (typeof job?.uses === "string") usesList.push({ where: `job ${jobId}`, value: job.uses });
			if (!Array.isArray(job?.steps)) continue;
			job.steps.forEach((step, index) => {
				if (typeof step?.uses === "string") usesList.push({ where: `job ${jobId} step ${index + 1}`, value: step.uses });
			});
		}
		const isPinnedUse = (value) => {
			const ref = value.trim();
			if (ref.startsWith("./")) return true;
			return /^[^@\s]+@[0-9a-f]{40}$/.test(ref);
		};
		const unpinnedUses = usesList.filter((item) => !isPinnedUse(item.value));
		add(
			"release-actions-pinned",
			"release 工作流：所有 actions 钉到 40 位 commit SHA",
			unpinnedUses.length === 0,
			unpinnedUses.length === 0
				? `${usesList.length} 个 uses 均已钉 SHA`
				: `未钉 SHA：${unpinnedUses.map((item) => `${item.where}=${item.value}`).join("；")}`
		);

		// 6d) npm publish 必须带 --provenance
		const runTexts = stepRecords.map(({ step }) => (typeof step.run === "string" ? step.run : ""));
		const publishes = runTexts.filter((text) => /\bnpm\s+publish\b/.test(text));
		const provenance = publishes.some((text) => /--provenance\b/.test(text));
		add(
			"release-provenance",
			"release 工作流：npm publish 带 --provenance",
			provenance,
			provenance ? "在" : publishes.length === 0 ? "整个工作流没有 npm publish" : "有 npm publish 但没有 --provenance（会发出无 attestation 的包）"
		);

		// 6e) 发布后必须真实验签 + 比对 provenance subject digest 与证书身份（只看字段存在不算）
		const publishingRuns = stepRecords
			.filter(({ jobId }) => publishingJobIds.includes(jobId))
			.map(({ step }) => (typeof step.run === "string" ? step.run : ""));
		const auditSignatureHits = publishingRuns.filter((text) => /\bnpm\s+audit\s+signatures\b/.test(text));
		add(
			"release-attestation-signature",
			"release 工作流：发布 job 用 npm audit signatures 对 registry 签名/attestation 做真实验签",
			auditSignatureHits.length > 0,
			auditSignatureHits.length > 0
				? `${auditSignatureHits.length} 个 step`
				: "发布 job 没有跑 npm audit signatures（只查 dist.attestations 字段存在不算验签）"
		);
		// in-toto / SLSA 的 subject.digest 是十六进制；npm 的 dist.integrity 才是 sha512-<base64>。
		// 必须真的对本地 tgz 算 SHA512 十六进制（Get-FileHash -Algorithm SHA512），否则会拿 base64 去比、永远失败。
		const digestHits = publishingRuns.filter(
			(text) =>
				/dsseEnvelope/.test(text) &&
				/sha512/.test(text) &&
				/subjectAltName/.test(text) &&
				/Get-FileHash[^\n]*-Algorithm\s+SHA512/.test(text)
		);
		add(
			"release-attestation-subject",
			"release 工作流：解码 provenance DSSE payload 比对 subject digest（sha512 十六进制）与证书 subjectAltName 身份",
			digestHits.length > 0,
			digestHits.length > 0
				? `${digestHits.length} 个 step`
				: "没有 step 解码 dsseEnvelope 用十六进制 sha512（Get-FileHash -Algorithm SHA512）比对 subject digest，并核对证书 subjectAltName（digest 与身份必须先绑定）"
		);
	}

	// 7) test 专项
	if (role === "test") {
		const node24Hits = findKeyValues(js, ["node", "node-version"], 24);
		add("test-node24", "test 工作流：包含 node 24 腿", node24Hits.length > 0, node24Hits.length > 0 ? node24Hits.join(", ") : "矩阵/步骤里没有 node 24");

		const gateHits = stepRecords.filter(({ step }) => typeof step.run === "string" && /tools\/dev\/gate-check\.mjs/.test(step.run));
		add("test-gate-check", "test 工作流：包含 gate-check 门禁步骤", gateHits.length > 0, gateHits.length > 0 ? gateHits.map(({ jobId }) => jobId).join(", ") : "没有任何 step 跑 tools/dev/gate-check.mjs");

		// C-07 运行时依赖门禁：--omit=dev 只审 prod；解析 high/critical；网络不可用时重试后放行（避免误杀）；
		// 且必须位于会阻塞的实验性 job 之外（continue-on-error 的 job 里的门禁等于没有门禁）。
		const auditSteps = stepRecords.filter(
			({ step }) => typeof step.run === "string" && /\bnpm\s+audit\s+--omit=dev\b/.test(step.run)
		);
		const auditProblems = [];
		if (auditSteps.length === 0) auditProblems.push("没有任何 step 跑 npm audit --omit=dev（C-07 运行时依赖门禁缺失）");
		for (const { jobId, step } of auditSteps) {
			const run = step.run;
			if (!/\bnpm\s+audit\s+--omit=dev\b[^\n]*--json\b/.test(run)) auditProblems.push(`job ${jobId} 的 audit 未用 --json 解析报告`);
			if (!/metadata\.vulnerabilities/.test(run)) auditProblems.push(`job ${jobId} 的 audit 未解析 metadata.vulnerabilities`);
			if (!/for\s+attempt\s+in\b/.test(run)) auditProblems.push(`job ${jobId} 的 audit 缺网络重试（for attempt in）`);
			if (!/UNAVAILABLE/.test(run) || !/exit\s+0\b/.test(run)) auditProblems.push(`job ${jobId} 的 audit 缺网络不可用时放行（避免误杀）`);
			const job = jobEntries.find(([id]) => id === jobId)?.[1];
			if (job && job["continue-on-error"] === true) auditProblems.push(`job ${jobId} 的 audit 门禁位于 continue-on-error 的实验性 job（不阻塞）`);
		}
		add(
			"test-prod-audit",
			"test 工作流：C-07 运行时依赖门禁（npm audit --omit=dev，仅 prod，网络波动不误杀）",
			auditProblems.length === 0,
			auditProblems.join("；") || `job ${auditSteps.map(({ jobId }) => jobId).join(", ")} 已配置`
		);
	}

	return { file: label, role, checks };
}

// ──────────────────────────────────────────────────────────────
// CLI
// ──────────────────────────────────────────────────────────────

function parseArgs(argv) {
	const args = { json: false, help: false, files: [], errors: [] };
	for (let index = 0; index < argv.length; index += 1) {
		const argument = argv[index];
		if (argument === "--json") {
			args.json = true;
		} else if (argument === "--help" || argument === "-h") {
			args.help = true;
		} else if (argument === "--file" || argument.startsWith("--file=")) {
			let value;
			if (argument.startsWith("--file=")) value = argument.slice("--file=".length);
			else {
				value = argv[index + 1];
				index += 1;
			}
			if (value === void 0 || value === "" || value.startsWith("-")) args.errors.push("选项 --file 缺少取值");
			else args.files.push(value);
		} else if (argument.startsWith("-")) {
			args.errors.push(`无法识别的参数 ${argument}`);
		} else {
			args.errors.push(`多余的位置参数 ${argument}`);
		}
	}
	return args;
}

/** 收集要检查的文件：默认 .github/workflows/*.yml；显式 --file 按当前目录解析。 */
function collectTargets(explicitFiles) {
	if (explicitFiles.length > 0) {
		return explicitFiles.map((file) => {
			const abs = resolve(process.cwd(), file);
			return { abs, label: file };
		});
	}
	if (!existsSync(WORKFLOW_DIR)) return [];
	return readdirSync(WORKFLOW_DIR)
		.filter((name) => /\.ya?ml$/i.test(name))
		.sort()
		.map((name) => ({ abs: join(WORKFLOW_DIR, name), label: `.github/workflows/${name}` }));
}

export function main(argv = process.argv.slice(2), { out = process.stdout, err = process.stderr } = {}) {
	const args = parseArgs(argv);
	if (args.help) {
		out.write(USAGE);
		return 0;
	}
	if (args.errors.length > 0) {
		err.write(`[workflow-check] 参数错误：${args.errors.join("；")}\n\n`);
		err.write(USAGE);
		return 2;
	}

	const targets = collectTargets(args.files);
	if (targets.length === 0) {
		err.write(`[workflow-check] 没有找到要检查的 workflow：${WORKFLOW_DIR}\n`);
		return 1;
	}
	const missing = targets.filter((target) => !existsSync(target.abs));
	if (missing.length > 0) {
		for (const target of missing) err.write(`[workflow-check] 文件不存在：${target.abs}\n`);
		return 1;
	}

	const results = targets.map((target) => checkWorkflow(target.abs, target.label));
	const failedChecks = results.flatMap((result) => result.checks.filter((check) => !check.ok).map((check) => ({ file: result.file, ...check })));
	const ok = failedChecks.length === 0;

	if (args.json) {
		out.write(
			`${JSON.stringify(
				{
					ok,
					root: ROOT,
					files: results,
					summary: {
						files: results.length,
						checks: results.reduce((sum, result) => sum + result.checks.length, 0),
						failed: failedChecks.length
					}
				},
				null,
				2
			)}\n`
		);
		return ok ? 0 : 1;
	}

	for (const result of results) {
		const failed = result.checks.filter((check) => !check.ok);
		out.write(`${failed.length === 0 ? "[OK  ]" : "[FAIL]"} ${result.file}（${result.role}）\n`);
		for (const check of result.checks) {
			out.write(`        ${check.ok ? "·" : "✘"} ${check.title}${check.detail ? ` — ${check.detail}` : ""}\n`);
		}
	}
	if (!ok) {
		out.write(`\nWORKFLOW CHECK FAILED：${failedChecks.length} 项失败 / ${results.length} 个文件\n`);
		return 1;
	}
	out.write(`\nALL WORKFLOW CHECKS PASSED（${results.length} 个文件，${results.reduce((sum, result) => sum + result.checks.length, 0)} 项断言）\n`);
	return 0;
}

function isDirectRun() {
	const entry = process.argv[1];
	if (!entry) return false;
	const normalize = (path) => {
		try {
			return resolve(path).replace(/\\/g, "/").toLowerCase();
		} catch {
			return path;
		}
	};
	return normalize(entry) === normalize(SELF);
}

if (isDirectRun()) process.exitCode = main();
