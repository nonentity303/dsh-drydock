#!/usr/bin/env node
/**
 * drydock-verify.mjs — 对**本地 tarball** 跑浅档检查并产出证据（T4 阶段二）。
 *
 * 设计目标：证据要能拿给别人复核，所以每条结论都必须写清「测了什么、凭什么」：
 *   - 只做**浅档**（不安装、不建 profile、不联网）：spec-parse / package-name /
 *     loadable-declaration / host-requirements / reproducible 五项；
 *   - `--deep` 只**登记** T5 的两项（deps-resolvable / boot-smoke）为 `skipped:true`，不假装跑过；
 *   - **失败也产证据**（verdict=fail 同样落盘），不静默；
 *   - 证据里只出现文件名、sha512、宿主版本、工具版本，不出现绝对路径/家目录/凭据。
 *
 * 用法：
 *   node bin/drydock-verify.mjs <spec.tgz> [选项]
 *
 * 选项：
 *   --emit evidence   落盘证据到 --out 目录并打印人读摘要（默认）
 *   --emit json       不落盘，把证据 JSON 打到 stdout
 *   --out <dir>       证据落盘目录（默认仓库根 evidence/）
 *   --json            stdout 输出机读对象 { ok, code, verdict, evidenceFile, evidenceUrl, evidence }
 *   --deep            追加 T5 未实现的两项（skipped:true，结论降为 warn）
 *   --evidence-url <url> 证据地址的目录前缀（默认 GitHub raw 的 evidence/）
 *   --help, -h        显示本帮助
 *
 * 退出码：
 *   0 = verdict=pass；1 = verdict=warn|fail（证据照常落盘）；2 = 用法/环境错误
 *       （spec 不可读、registry spec、宿主不可判、证据自校失败、落盘失败）
 *
 * 边界：本命令**不安装、不启停引擎、不写 profile、不联网**；`--deep` 的安装实测属 T5。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";import { fileURLToPath } from "node:url";
import { composeEvidence, EVIDENCE_URL_BASE, evidenceFileUrl, readToolInfo, summarizeEvidence, validateEvidence } from "../lib/evidence.mjs";
import { verdictLabel } from "../lib/evidence-schema.mjs";
import {
	checkHostRequirements,
	checkLoadableDeclaration,
	checkPackageName,
	checkReproducible,
	checkSpecParse,
	inspectTarball,
	resolveHostFacts
} from "../lib/verify-checks.mjs";

const SELF = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(SELF), "..");
/** 证据默认落盘目录（仓库根 evidence/；不进 npm 包，跟仓库走）。 */
export const DEFAULT_OUT_DIR = join(REPO_ROOT, "evidence");
/** 浅档不装、不建 profile；用固定名字说明「这不是真实运行 profile」。 */
export const SHALLOW_PROFILE_NAME = "shallow-static";

const HELP_TEXT = `dsh-drydock 本地 tarball 浅档验证（drydock-verify）

用法：
  node bin/drydock-verify.mjs <spec.tgz> [选项]

参数：
  <spec.tgz>        本地 tarball 路径（npm pack 产物，包根目录 package/）
                    只支持本地 .tgz；"包名@版本" 这类 registry spec 会明确失败（code=spec-unavailable）

选项：
  --emit evidence   落盘证据到 --out 目录并打印人读摘要（默认）
  --emit json       不落盘，把证据 JSON 打到 stdout
  --out <dir>       证据落盘目录（默认仓库根 evidence/）
  --json            stdout 输出机读对象 { ok, code, verdict, evidenceFile, evidenceUrl, evidence }
  --deep            追加 T5 未实现的两项（deps-resolvable / boot-smoke，skipped:true，结论降为 warn）
  --evidence-url <url>
                    证据地址的目录前缀（默认 GitHub raw 的 evidence/；以 / 结尾自动拼文件名）
  --help, -h        显示本帮助

检查项（浅档，id 固定）：
  spec-parse            tarball 可读、gzip/tar 可解、package/package.json 可解析
  package-name          包名符合 npm 规则、版本是合法 semver
  loadable-declaration  dsh.bundle / dsh.client 存在且可解析；dsh.bundle.patch 指向的文件必须在包内
  host-requirements     复用宿主门禁 lib/compat.mjs 的 evaluateHostGate（不自写 semver）
  reproducible          记录 spec 文件名 / sha512 / 宿主 / 工具版本 / 实测时间 / 命令

宿主版本来源（只读、不联网、不写盘）：
  1) probeHostVersion 的 app 侧产物；2) @deepseek-ai/dsh-app-boot 的 package.json（npm 全局，
  宿主 evaluatePluginCompatibility 用的 runtimeVersion）；都取不到 → 宿主不可判，退出码 2。

退出码：
  0 = pass；1 = warn|fail（失败也产证据）；2 = 用法/环境错误

说明：本命令不安装、不建 profile、不碰 3080/3081；证据只含文件名与版本，不含绝对路径。
      证据默认 30 天过期，过期即失效，不构成永久兼容背书。
`;

/** 归一化 argv 错误到 `errors`，由 main 转成退出码 2。 */
export function parseArgs(argv) {
	const args = { help: false, spec: null, emit: "evidence", out: null, json: false, deep: false, evidenceUrl: null, errors: [] };
	const wantValue = (option, index) => {
		const value = argv[index + 1];
		if (value === void 0 || value === "" || value.startsWith("-")) {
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
			case "--deep":
				args.deep = true;
				break;
			case "--emit": {
				const value = wantValue(argument, index);
				if (value !== null) {
					if (value !== "evidence" && value !== "json") args.errors.push(`--emit 只接受 evidence 或 json（实测 ${JSON.stringify(value)}）`);
					else args.emit = value;
					index += 1;
				}
				break;
			}
			case "--out": {
				const value = wantValue(argument, index);
				if (value !== null) {
					args.out = value;
					index += 1;
				}
				break;
			}
			case "--evidence-url": {
				const value = wantValue(argument, index);
				if (value !== null) {
					args.evidenceUrl = value;
					index += 1;
				}
				break;
			}
			default:
				if (argument.startsWith("-")) args.errors.push(`无法识别的参数 ${argument}`);
				else if (args.spec === null) args.spec = argument;
				else args.errors.push(`多余的位置参数 ${argument}`);
				break;
		}
	}
	if (args.help !== true && args.spec === null) args.errors.push("缺少 <spec.tgz>（只支持本地 tarball）");
	return args;
}

/** 判断 spec 形态：本地 tarball / registry spec / 不支持 / 不存在（都不联网）。 */
export function classifySpec(specArg, { fsx = { existsSync } } = {}) {
	const raw = String(specArg ?? "").trim();
	const lower = raw.toLowerCase();
	const isTarball = lower.endsWith(".tgz") || lower.endsWith(".tar.gz");
	if (!isTarball) {
		if (/^(@[^/\s]+\/)?[^@\s/]+@[^@\s]+$/.test(raw)) return { kind: "registry", value: raw };
		return { kind: "unsupported", value: raw };
	}
	const path = resolve(raw);
	if (!fsx.existsSync(path)) return { kind: "missing", value: raw, path };
	return { kind: "local", value: raw, path };
}

/** 证据文件名：`<name>@<version>.json`，把不能进文件名的字符换成 `_`（scoped 包名等）。 */
export function evidenceFileName(plugin) {
	const clean = (value) => String(value ?? "unknown").replace(/[^A-Za-z0-9@._+-]+/g, "_");
	return `${clean(plugin?.name)}@${clean(plugin?.version)}.json`;
}

/** 从 tarball 文件名兜底解析 `name-version.tgz`（manifest 读不到时也要能落一份证据）。 */
function fallbackNameVersion(specName) {
	const raw = String(specName ?? "").replace(/\.(tgz|tar\.gz)$/i, "");
	const match = /^(.*?)-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(raw);
	if (match !== null) return { name: match[1], version: match[2] };
	return { name: raw === "" ? "unknown" : raw, version: "unknown" };
}

/** 原子写 JSON（tmp + rename）。失败返回中文 message，不抛。 */
export function writeJsonAtomic(file, value, { fsx = { mkdirSync, writeFileSync, renameSync, rmSync } } = {}) {
	const text = `${JSON.stringify(value, null, 2)}\n`;
	const tmp = `${file}.tmp-${process.pid}`;
	try {
		fsx.mkdirSync(dirname(file), { recursive: true });
		fsx.writeFileSync(tmp, text, "utf8");
		fsx.renameSync(tmp, file);
		return { ok: true, file, bytes: Buffer.byteLength(text, "utf8") };
	} catch (error) {
		try {
			fsx.rmSync(tmp, { force: true });
		} catch {
			/* 清理失败不影响主结论 */
		}
		return { ok: false, file, message: `证据落盘失败：${file}（${error?.code ?? error?.message ?? "未知错误"}）` };
	}
}

/** sha512 hex；读不到返回 null（证据里写 null，由 checks 说明）。 */
function sha512Of(file) {
	try {
		return createHash("sha512").update(readFileSync(file)).digest("hex");
	} catch {
		return null;
	}
}

/** `--deep` 的两条占位检查（T5 未实现，绝不产出假 pass）。 */
export function deepSkippedChecks() {
	return [
		{ id: "deps-resolvable", ok: false, skipped: true, detail: "T5 未实现（--deep 安装实测）" },
		{ id: "boot-smoke", ok: false, skipped: true, detail: "T5 未实现（--deep 安装实测）" }
	];
}

/**
 * 入口（可注入 io 以便进程内测试：out/err/now/env/探针/证据表）。
 * @param {string[]} argv
 * @param {{
 *   out?: {write: Function}, err?: {write: Function}, now?: Date,
 *   env?: object, dshHome?: string|null, homeDir?: string|null,
 *   probeEnv?: Function, probeHostVersion?: Function, appBootCandidates?: string[],
 *   hostFacts?: object, table?: object|null, tool?: object, expectedName?: string|null
 * }} [io]
 * @returns {number} 退出码
 */
export function main(argv = process.argv.slice(2), io = {}) {
	const out = io.out ?? process.stdout;
	const err = io.err ?? process.stderr;
	const writeOut = (text) => out.write(text);
	const writeErr = (text) => err.write(text);
	const fail = (message) => {
		writeErr(`${message}\n`);
		return 2;
	};

	const args = parseArgs(argv);
	if (args.help) {
		writeOut(HELP_TEXT);
		return 0;
	}
	if (args.errors.length > 0) {
		writeErr(`[drydock-verify] 参数错误：${args.errors.join("；")}\n[drydock-verify] 用 --help 查看用法。\n`);
		return 2;
	}

	const specClass = classifySpec(args.spec);
	if (specClass.kind === "registry") {
		return fail(
			`[drydock-verify] 不支持 registry spec「${specClass.value}」：code=spec-unavailable — T4 浅档只做本地 tgz；registry 安装实测属 T5（当前不联网、不下载）。\n` +
				"[drydock-verify] 请先 `npm pack` 或使用已有的本地 .tgz，再重跑本命令。"
		);
	}
	if (specClass.kind === "unsupported") {
		return fail(`[drydock-verify] 无法识别的 spec「${specClass.value}」：只接受本地 .tgz（或 .tar.gz）路径；code=spec-unreadable。`);
	}
	if (specClass.kind === "missing") {
		return fail(`[drydock-verify] 本地 tarball 不存在：${specClass.value}（code=spec-unreadable）；请检查路径，或用 --help 查看用法。`);
	}

	const now = io.now instanceof Date ? io.now : new Date();
	const tool = io.tool ?? readToolInfo();

	let hostFacts;
	if (io.hostFacts !== void 0 && io.hostFacts !== null) {
		hostFacts = { ok: true, form: "unknown", version: null, source: "注入（测试）", issues: [], ...io.hostFacts };
	} else {
		const hostOptions = { env: io.env ?? process.env, dshHome: io.dshHome ?? null, homeDir: io.homeDir ?? null };
		if (typeof io.probeEnv === "function") hostOptions.probeEnvFn = io.probeEnv;
		if (typeof io.probeHostVersion === "function") hostOptions.probeHostVersionFn = io.probeHostVersion;
		if (Array.isArray(io.appBootCandidates)) hostOptions.appBootCandidates = io.appBootCandidates;
		hostFacts = resolveHostFacts(hostOptions);
	}
	if (hostFacts.ok !== true) {
		const issues = Array.isArray(hostFacts.issues) ? hostFacts.issues.map((issue) => issue.message) : [];
		return fail(`[drydock-verify] 宿主不可判（code=host-unavailable），不产出证据：\n  · ${issues.join("\n  · ") || "未给出原因"}\n[drydock-verify] 证据必须有宿主事实才可信；请先确认本机 DSH 安装产物完整。`);
	}
	if (hostFacts.form === "unknown" || typeof hostFacts.version !== "string" || hostFacts.version === "") {
		return fail(`[drydock-verify] 宿主不可判（code=host-unavailable）：形态 ${hostFacts.form}、内核 ${hostFacts.version ?? "null"}；不产出证据。`);
	}

	const specPath = specClass.path;
	const tarballSha512 = sha512Of(specPath);
	const ctx = inspectTarball(specPath);
	const host = { form: hostFacts.form, kernel: { version: hostFacts.version }, shell: null };

	const checks = [
		checkSpecParse(ctx),
		checkPackageName(ctx, { expectedName: io.expectedName ?? null }),
		checkLoadableDeclaration(ctx),
		checkHostRequirements(ctx, { host, table: io.table ?? null, now, mode: "install", force: false, peerInstalled: io.peerInstalled ?? null }),
		checkReproducible({
			specName: ctx.specName,
			tarballSha512,
			host: { form: hostFacts.form, version: hostFacts.version },
			tool,
			command: `node bin/drydock-verify.mjs ${ctx.specName}`
		})
	];
	if (args.deep === true) checks.push(...deepSkippedChecks());

	const hasFail = checks.some((item) => item.ok === false && item.skipped !== true);
	const hasSkipped = checks.some((item) => item.skipped === true);
	const verdict = hasFail ? "fail" : hasSkipped ? "warn" : "pass";

	const fallback = fallbackNameVersion(ctx.specName);
	const pluginName = typeof ctx.manifest?.name === "string" && ctx.manifest.name.trim() !== "" ? ctx.manifest.name.trim() : fallback.name;
	const pluginVersion = typeof ctx.manifest?.version === "string" && ctx.manifest.version.trim() !== "" ? ctx.manifest.version.trim() : fallback.version;

	let evidence;
	try {
		evidence = composeEvidence({
			tool,
			host: { form: hostFacts.form, version: hostFacts.version, kernel: hostFacts.version, shell: null },
			profile: { name: SHALLOW_PROFILE_NAME },
			plugin: { name: pluginName, version: pluginVersion, spec: ctx.specName, tarballSha512 },
			checks,
			verdict,
			now
		});
	} catch (error) {
		return fail(`[drydock-verify] 证据组装失败（不落盘）：${error instanceof Error ? error.message : String(error)}`);
	}

	const selfCheck = validateEvidence(evidence);
	if (selfCheck.ok !== true) {
		return fail(`[drydock-verify] 证据自校失败（不落盘）：${selfCheck.issues.map((issue) => issue.message).join("；")}`);
	}

	const fileName = evidenceFileName(evidence.plugin);
	const outDir = resolve(args.out ?? DEFAULT_OUT_DIR);
	let evidenceFile = null;
	if (args.emit !== "json") {
		const written = writeJsonAtomic(join(outDir, fileName), evidence);
		if (written.ok !== true) return fail(`[drydock-verify] ${written.message}`);
		evidenceFile = written.file;
	}
	const evidenceUrl = evidenceFileUrl(fileName, { base: args.evidenceUrl ?? EVIDENCE_URL_BASE });

	if (args.json === true || args.emit === "json") {
		const payload = { ok: verdict === "pass", code: `verify-${verdict}`, verdict, evidenceFile, evidenceUrl, evidence };
		writeOut(`${JSON.stringify(payload, null, 2)}\n`);
	} else {
		const lines = [];
		lines.push(`drydock-verify 浅档：${pluginName}@${pluginVersion}（本地 tarball ${ctx.specName}）`);
		lines.push(`宿主：${hostFacts.form} / 内核 ${hostFacts.version}（来源：${hostFacts.source ?? "未记录"}）`);
		lines.push(`结论：${verdictLabel(verdict)}（${verdict}）`);
		for (const item of checks) {
			const state = item.skipped === true ? "未执行（skipped，T5）" : item.ok === true ? "通过" : "失败";
			lines.push(`  · ${item.id}：${state} — ${item.detail}`);
		}
		lines.push(`证据：${evidenceFile ?? "（--emit json 未落盘）"}`);
		lines.push(`证据地址：${evidenceUrl}`);
		lines.push(`摘要：${summarizeEvidence(evidence)}`);
		writeOut(`${lines.join("\n")}\n`);
	}

	return verdict === "pass" ? 0 : 1;
}

/** 只在「直接运行本文件」时跑入口（被 import 时不执行，便于测试进程内调用 main）。 */
function isDirectRun() {
	if (process.env.DSH_LAUNCHER_IMPORT_ONLY === "1") return false;
	const entry = process.argv[1];
	if (!entry) return false;
	const norm = (path) => {
		try {
			return resolve(path).replace(/\\/g, "/").toLowerCase();
		} catch {
			return path;
		}
	};
	return norm(entry) === norm(SELF);
}

if (isDirectRun()) process.exitCode = main();

export { HELP_TEXT };
