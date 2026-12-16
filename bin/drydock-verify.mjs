#!/usr/bin/env node
/**
 * drydock-verify.mjs — 对**本地 tarball** 跑浅档检查、对 spec 跑**安装实测（隔离试跑）**并产出证据。
 *
 * 设计目标：证据要能拿给别人复核，所以每条结论都必须写清「测了什么、凭什么」：
 *   - 默认（不给 --install）：只做**浅档**（不安装、不建 profile、不联网）：spec-parse / package-name /
 *     loadable-declaration / host-requirements / reproducible 五项；
 *   - `--install`：先解析 spec（本地 tgz / registry `name@version` / `github:owner/repo[#ref]`），
 *     再在**隔离 DSH_HOME + 临时空闲端口**里真装一次、起一次（`lib/probe.mjs`），
 *     证据里追加固定 id 的 `install-probe` / `boot-smoke` 两项；
 *   - `--deep` 只**登记** T5 的两项占位（skipped:true），不假装跑过；`--install` 时不再登记（真跑了）；
 *   - **失败也产证据**（verdict=fail 同样落盘），不静默；超时/不可用**不产证据**（没测完不算结论）；
 *   - 证据里只出现文件名、sha512、宿主版本、工具版本、commit，不出现绝对路径/家目录/凭据。
 *
 * 用法：
 *   node bin/drydock-verify.mjs <spec.tgz> [选项]
 *   node bin/drydock-verify.mjs <name>[@<version>] --install [选项]
 *   node bin/drydock-verify.mjs github:<owner>/<repo>[#<ref>] --install [选项]
 *
 * 选项：
 *   --install         真装一次（隔离 home + 临时端口 + 默认 90s 超时）；产出 install-probe / boot-smoke
 *   --timeout <秒>    --install 的总预算（默认 90）
 *   --port <n>        --install 的探针端口（默认 bind 0 取空闲；3080/3081/33080 一律拒绝）
 *   --base-home <dir> --install 的隔离工作目录根（默认系统临时目录下的 dsh-drydock-probe）
 *   --emit evidence   落盘证据到 --out 目录并打印人读摘要（默认）
 *   --emit json       不落盘，把证据 JSON 打到 stdout
 *   --out <dir>       证据落盘目录（默认仓库根 evidence/）
 *   --json            stdout 输出机读对象 { ok, code, verdict, evidenceFile, evidenceUrl, evidence, probe, sourceDrift }
 *   --deep            追加 T5 未实现的两项（skipped:true，结论降为 warn）
 *   --evidence-url <url> 证据地址的目录前缀（默认 GitHub raw 的 evidence/）
 *   --help, -h        显示本帮助
 *
 * 退出码：
 *   0 = verdict=pass；1 = verdict=warn|fail（证据照常落盘；超时/不可用只有 warn、无证据）；2 = 用法/环境错误
 *       （spec 不可读、解析/下载失败、宿主不可判、证据自校失败、落盘失败）
 *
 * 安全边界（与 README / SECURITY / UI 三处口径一致）：
 *   **probe 会以当前用户权限执行第三方插件代码，不是沙箱，不做恶意代码判定。**
 *   本命令不碰用户真实 ~/.dsh、不碰 3080/3081/33080；隔离目录与端口在收尾阶段清理。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_TTL_DAYS, verdictLabel } from "../lib/evidence-schema.mjs";
import { composeEvidence, EVIDENCE_URL_BASE, evidenceFileUrl, readToolInfo, summarizeEvidence, validateEvidence } from "../lib/evidence.mjs";
import {
	DEFAULT_BASE_HOME,
	DEFAULT_PROBE_TIMEOUT_MS,
	PROBE_CODES,
	RESERVED_PORTS,
	SAFETY_NOTE,
	classifySpecShape,
	cleanupSpecSource,
	probeEvidenceFileName,
	probeSpec,
	resolveSpecSource
} from "../lib/probe.mjs";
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

const HELP_TEXT = `dsh-drydock 实测验证（drydock-verify）

用法：
  node bin/drydock-verify.mjs <spec> [选项]
  node bin/drydock-verify.mjs <name>[@<version>] --install [选项]
  node bin/drydock-verify.mjs github:<owner>/<repo>[#<ref>] --install [选项]

参数（<spec> 形态）：
  本地 .tgz / .tar.gz   始终支持（浅档 5 项检查）
  name / name@version   registry spec；**必须配 --install** 才会联网解析与下载（否则明确失败 code=spec-unavailable）
  github:owner/repo[#ref]
                        GitHub spec；**必须配 --install**（api.github.com 钉 commit → codeload 取 tarball，
                        再在隔离环境里按 github:owner/repo#<commit> 真装一次；同 ref 两次解析得同 commit）

选项：
  --install         真装一次（隔离 home + 临时空闲端口 + 默认 90s 超时），产出 install-probe / boot-smoke
  --timeout <秒>    --install 的总预算（默认 90；超时 → warn，不产 fail 证据）
  --port <n>        --install 的探针端口（默认 bind 0 取空闲；${RESERVED_PORTS.join("/")} 一律拒绝）
  --base-home <dir> --install 的隔离工作目录根（默认系统临时目录下的 dsh-drydock-probe）
  --emit evidence   落盘证据到 --out 目录并打印人读摘要（默认）
  --emit json       不落盘，把证据 JSON 打到 stdout
  --out <dir>       证据落盘目录（默认仓库根 evidence/）
  --json            stdout 输出机读对象 { ok, code, verdict, evidenceFile, evidenceUrl, evidence, probe, sourceDrift }
  --deep            追加 T5 未实现的两项（deps-resolvable / boot-smoke，skipped:true，结论降为 warn）；
                    与 --install 同时给出时以 --install 为准（真跑，不再登记占位）
  --evidence-url <url>
                    证据地址的目录前缀（默认 GitHub raw 的 evidence/；以 / 结尾自动拼文件名）
  --help, -h        显示本帮助

检查项（id 固定）：
  spec-parse            tarball 可读、gzip/tar 可解、package/package.json 可解析
  package-name          包名符合 npm 规则、版本是合法 semver
  loadable-declaration  dsh.bundle / dsh.client 存在且可解析；dsh.bundle.patch 指向的文件必须在包内
  host-requirements     复用宿主门禁 lib/compat.mjs 的 evaluateHostGate（不自写 semver）
  reproducible          记录 spec / sha512 / 宿主 / 工具版本 / 命令
  install-probe         （--install）隔离 profile 里装一次：装得上？
  boot-smoke            （--install）隔离端口上起一次：起得来、能应答？

宿主版本来源（只读、不联网、不写盘）：
  1) probeHostVersion 的 app 侧产物；2) @deepseek-ai/dsh-app-boot 的 package.json（npm 全局）；
  都取不到 → 宿主不可判，退出码 2。

退出码：
  0 = pass；1 = warn|fail（失败也产证据；超时/不可用只有 warn、不产证据）；2 = 用法/环境错误

安全边界（重要，不要误读）：
  ${SAFETY_NOTE}
  它能回答的只有「这个包在隔离 profile 里装不装得上、能不能拉起引擎」；不能回答「这个包安不安全」。
  隔离目录与端口在收尾阶段清理；不碰用户真实 ~/.dsh、不碰 3080/3081/33080。
  证据默认 30 天过期，过期即失效，不构成永久兼容背书。
`;

/** 归一化 argv 错误到 `errors`，由 main 转成退出码 2。 */
export function parseArgs(argv) {
	const args = {
		help: false,
		spec: null,
		emit: "evidence",
		out: null,
		json: false,
		deep: false,
		evidenceUrl: null,
		install: false,
		timeout: null,
		port: null,
		baseHome: null,
		errors: []
	};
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
			case "--install":
				args.install = true;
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
			case "--timeout": {
				const value = wantValue(argument, index);
				if (value !== null) {
					const seconds = Number(value);
					const ms = Math.round(seconds * 1000);
					if (!Number.isFinite(seconds) || seconds <= 0 || ms < 1000) args.errors.push(`--timeout 必须是正数秒（实测 ${JSON.stringify(value)}）`);
					else args.timeout = ms;
					index += 1;
				}
				break;
			}
			case "--port": {
				const value = wantValue(argument, index);
				if (value !== null) {
					const port = Number(value);
					if (!Number.isInteger(port)) args.errors.push(`--port 必须是整数（实测 ${JSON.stringify(value)}）`);
					else args.port = port;
					index += 1;
				}
				break;
			}
			case "--base-home": {
				const value = wantValue(argument, index);
				if (value !== null) {
					args.baseHome = value;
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
	if (args.help !== true && args.spec === null) args.errors.push("缺少 <spec>（本地 .tgz；或配 --install 的 name@version / github:owner/repo[#ref]）");
	return args;
}

/**
 * 判断 spec 形态：本地 tarball / registry spec / github spec / 不存在 / 不支持（都不联网）。
 * @returns {{kind: "local"|"registry"|"github"|"missing"|"unsupported", value: string, path?: string}}
 */
export function classifySpec(specArg, { fsx = { existsSync } } = {}) {
	return classifySpecShape(String(specArg ?? "").trim(), { fsx });
}

/** 证据文件名：`<name>@<version>.json`（与 probe 证据同一口径，避免两处文件名漂移）。 */
export function evidenceFileName(plugin) {
	return probeEvidenceFileName(plugin);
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

// ---------------------------------------------------------------- 共用：宿主事实 / 浅档检查

/** 解析宿主事实（注入优先；不联网、不写盘）。 */
function hostFactsFromIo(io) {
	if (io.hostFacts !== void 0 && io.hostFacts !== null) {
		return { ok: true, form: "unknown", version: null, source: "注入（测试）", issues: [], ...io.hostFacts };
	}
	const hostOptions = { env: io.env ?? process.env, dshHome: io.dshHome ?? null, homeDir: io.homeDir ?? null };
	if (typeof io.probeEnv === "function") hostOptions.probeEnvFn = io.probeEnv;
	if (typeof io.probeHostVersion === "function") hostOptions.probeHostVersionFn = io.probeHostVersion;
	if (Array.isArray(io.appBootCandidates)) hostOptions.appBootCandidates = io.appBootCandidates;
	return resolveHostFacts(hostOptions);
}

/** 宿主事实可用（形态已知 + 版本非空）；不可用时绝不出证据。 */
function hostUsable(hostFacts) {
	return hostFacts.ok === true && hostFacts.form !== "unknown" && typeof hostFacts.version === "string" && hostFacts.version !== "";
}

/** 宿主不可判的统一中文说明（两条路径共用，避免文案漂移）。 */
function hostUnavailableMessage(hostFacts) {
	if (hostFacts.ok !== true) {
		const issues = Array.isArray(hostFacts.issues) ? hostFacts.issues.map((issue) => issue.message) : [];
		return `[drydock-verify] 宿主不可判（code=host-unavailable），不产出证据：\n  · ${issues.join("\n  · ") || "未给出原因"}\n[drydock-verify] 证据必须有宿主事实才可信；请先确认本机 DSH 安装产物完整。`;
	}
	return `[drydock-verify] 宿主不可判（code=host-unavailable）：形态 ${hostFacts.form}、内核 ${hostFacts.version ?? "null"}；不产出证据。`;
}

/** 组装浅档 5 项检查（本地 tgz / registry 下载件共用；github 源码包不是 npm pack 形态，不适用）。 */
function buildShallowChecks({ specPath, specDisplay, expectedName, hostFacts, host, now, tool, table, io }) {
	const tarballSha512 = sha512Of(specPath);
	const ctx = inspectTarball(specPath);
	const checks = [
		checkSpecParse(ctx),
		checkPackageName(ctx, { expectedName: expectedName ?? null }),
		checkLoadableDeclaration(ctx),
		checkHostRequirements(ctx, { host, table: table ?? null, now, mode: "install", force: false, peerInstalled: io.peerInstalled ?? null }),
		checkReproducible({
			specName: ctx.specName,
			tarballSha512,
			host: { form: hostFacts.form, version: hostFacts.version },
			tool,
			command: `node bin/drydock-verify.mjs ${specDisplay}`
		})
	];
	return { ctx, tarballSha512, checks };
}

/** 读 JSON 文件（读不到/坏 JSON 返回 null；不抛）。 */
function readJsonSafe(file, fsx) {
	const read = fsx !== null && typeof fsx === "object" && typeof fsx.readFileSync === "function" ? fsx.readFileSync : readFileSync;
	try {
		return JSON.parse(String(read(file, "utf8")).replace(/^\uFEFF/, ""));
	} catch {
		return null;
	}
}

/** 从旧证据的 plugin.spec 里取钉住的 GitHub commit（`… (commit <sha>)`）。 */
function commitFromEvidenceSpec(specText) {
	const matched = /commit\s+([a-f0-9]{40})/i.exec(String(specText ?? ""));
	return matched === null ? null : matched[1].toLowerCase();
}

// ---------------------------------------------------------------- 浅档路径（同步，兼容既有调用）

function runShallow(args, specClass, io) {
	const out = io.out ?? process.stdout;
	const err = io.err ?? process.stderr;
	const writeOut = (text) => out.write(text);
	const writeErr = (text) => err.write(text);
	const fail = (message) => {
		writeErr(`${message}\n`);
		return 2;
	};

	const now = io.now instanceof Date ? io.now : new Date();
	const tool = io.tool ?? readToolInfo();
	const hostFacts = hostFactsFromIo(io);
	if (!hostUsable(hostFacts)) return fail(hostUnavailableMessage(hostFacts));

	const specPath = specClass.path;
	const host = { form: hostFacts.form, kernel: { version: hostFacts.version }, shell: null };
	const shallow = buildShallowChecks({
		specPath,
		specDisplay: basename(specPath),
		expectedName: io.expectedName ?? null,
		hostFacts,
		host,
		now,
		tool,
		table: io.table ?? null,
		io
	});
	const checks = [...shallow.checks];
	if (args.deep === true) checks.push(...deepSkippedChecks());

	const hasFail = checks.some((item) => item.ok === false && item.skipped !== true);
	const hasSkipped = checks.some((item) => item.skipped === true);
	const verdict = hasFail ? "fail" : hasSkipped ? "warn" : "pass";

	const fallback = fallbackNameVersion(shallow.ctx.specName);
	const pluginName = typeof shallow.ctx.manifest?.name === "string" && shallow.ctx.manifest.name.trim() !== "" ? shallow.ctx.manifest.name.trim() : fallback.name;
	const pluginVersion = typeof shallow.ctx.manifest?.version === "string" && shallow.ctx.manifest.version.trim() !== "" ? shallow.ctx.manifest.version.trim() : fallback.version;

	let evidence;
	try {
		evidence = composeEvidence({
			tool,
			host: { form: hostFacts.form, version: hostFacts.version, kernel: hostFacts.version, shell: null },
			profile: { name: SHALLOW_PROFILE_NAME },
			plugin: { name: pluginName, version: pluginVersion, spec: shallow.ctx.specName, tarballSha512: shallow.tarballSha512 },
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
		lines.push(`drydock-verify 浅档：${pluginName}@${pluginVersion}（本地 tarball ${shallow.ctx.specName}）`);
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

// ---------------------------------------------------------------- 安装实测路径（异步：--install）

/**
 * `--install` 路径：解析 spec → 浅档（适用时）→ 隔离试跑 → 证据落盘。
 * 返回 Promise<number>（需要 await）。既有浅档路径保持同步返回 number，兼容进程内测试。
 */
async function runInstall(args, specClass, io) {
	const out = io.out ?? process.stdout;
	const err = io.err ?? process.stderr;
	const writeOut = (text) => out.write(text);
	const writeErr = (text) => err.write(text);
	const fail = (message) => {
		writeErr(`${message}\n`);
		return 2;
	};

	if (args.port !== null && (!Number.isInteger(args.port) || args.port < 1 || args.port > 65535 || RESERVED_PORTS.includes(args.port))) {
		return fail(`[drydock-verify] --port 非法：${String(args.port)}（允许 1..65535，且不能是 ${RESERVED_PORTS.join("/")}）；code=usage-error。`);
	}

	const now = io.now instanceof Date ? io.now : new Date();
	const tool = io.tool ?? readToolInfo();
	const hostFacts = hostFactsFromIo(io);
	if (!hostUsable(hostFacts)) return fail(hostUnavailableMessage(hostFacts));
	const host = { form: hostFacts.form, kernel: { version: hostFacts.version }, shell: null };
	const evidenceHost = { form: hostFacts.form, version: hostFacts.version, kernel: hostFacts.version, shell: null };
	const baseHome = resolve(args.baseHome ?? DEFAULT_BASE_HOME);
	const outDir = resolve(args.out ?? DEFAULT_OUT_DIR);
	const timeoutMs = args.timeout ?? DEFAULT_PROBE_TIMEOUT_MS;

	// ① 解析 spec → 可安装目标（网络/下载可注入；失败不产证据）
	let source;
	try {
		source = await resolveSpecSource({
			spec: args.spec,
			kind: specClass.kind,
			getJson: io.fetchJson,
			download: io.download,
			cacheDir: join(baseHome, "cache"),
			log: (line) => writeErr(`[drydock-verify] ${line}\n`)
		});
	} catch (error) {
		source = { ok: false, code: "spec-unavailable", message: error instanceof Error ? error.message : String(error) };
	}
	if (source.ok !== true) {
		return fail(`[drydock-verify] 无法解析 spec「${args.spec}」：code=${source.code ?? "spec-unavailable"} — ${source.message ?? "未知原因"}\n[drydock-verify] 未联网解析/下载成功时不产出证据；本地 tgz 可直接给路径（浅档）。`);
	}

	// ② 浅档检查：本地 tgz / registry 下载件都是 npm pack 形态；github 源码包不适用
	let shallow = null;
	if (source.kind !== "github") {
		shallow = buildShallowChecks({
			specPath: source.tarballFile,
			specDisplay: source.spec,
			expectedName: source.name,
			hostFacts,
			host,
			now,
			tool,
			table: io.table ?? null,
			io
		});
	}
	const shallowChecks = shallow === null ? [] : shallow.checks;
	const fallback = shallow === null ? { name: "unknown", version: "unknown" } : fallbackNameVersion(shallow.ctx.specName);
	const pluginName = source.name ?? (typeof shallow?.ctx.manifest?.name === "string" && shallow.ctx.manifest.name.trim() !== "" ? shallow.ctx.manifest.name.trim() : fallback.name);
	const pluginVersion = source.version ?? (typeof shallow?.ctx.manifest?.version === "string" && shallow.ctx.manifest.version.trim() !== "" ? shallow.ctx.manifest.version.trim() : fallback.version);
	const tarballSha512 = source.tarballSha512 ?? (shallow === null ? null : shallow.tarballSha512) ?? null;
	const displaySpec = source.kind === "github" ? `${source.spec} (commit ${source.commit})` : source.spec;

	// ③ 来源漂移检测（github 分支前进）：与同 name@version 的旧证据比钉住的 commit
	let sourceDrift = source.sourceDrift ?? null;
	if (source.kind === "github") {
		const previous = readJsonSafe(join(outDir, evidenceFileName({ name: pluginName, version: pluginVersion })), io.fsx);
		const previousCommit = previous === null ? null : commitFromEvidenceSpec(previous?.plugin?.spec);
		if (previousCommit !== null && previousCommit !== source.commit) {
			sourceDrift = {
				changed: true,
				previousCommit,
				currentCommit: source.commit,
				previousTestedAt: typeof previous?.testedAt === "string" ? previous.testedAt : null
			};
		}
	}

	// ④ 隔离试跑（probe：装一次 + 起一次；清理在 probe 内保证）
	const probeArgs = {
		spec: displaySpec,
		kind: source.kind,
		installTarget: source.installTarget,
		plugin: { name: pluginName, version: pluginVersion },
		tarballSha512,
		host: evidenceHost,
		tool,
		timeoutMs,
		baseHome,
		port: args.port,
		extraChecks: shallowChecks,
		deps: io.probeDeps
	};
	if (Object.hasOwn(io, "sigs")) probeArgs.sigs = io.sigs;
	let probe;
	try {
		probe = typeof io.probeFn === "function" ? await io.probeFn(probeArgs) : await probeSpec(probeArgs);
	} catch (error) {
		probe = {
			ok: false,
			code: PROBE_CODES.unavailable,
			verdict: "warn",
			phase: "unknown",
			steps: [],
			evidence: null,
			classification: null,
			duplicates: null,
			cleanup: { ok: true, leftovers: [] },
			logPath: null,
			logRelative: null,
			reason: `隔离试跑不可用：${error instanceof Error ? error.message : String(error)}`,
			timeoutMs
		};
	} finally {
		cleanupSpecSource(source, { fsx: io.fsx });
	}

	// ⑤ 证据落盘（超时/不可用没有结论 → 不落盘）
	const verdict = probe.verdict === "pass" || probe.verdict === "warn" || probe.verdict === "fail" ? probe.verdict : "warn";
	const evidence = probe.evidence ?? null;
	const fileName = evidence === null ? null : evidenceFileName(evidence.plugin);
	let evidenceFile = null;
	if (evidence !== null && args.emit !== "json") {
		const written = writeJsonAtomic(join(outDir, fileName), evidence);
		if (written.ok !== true) return fail(`[drydock-verify] ${written.message}`);
		evidenceFile = written.file;
	}
	const evidenceUrl = evidenceFileUrl(fileName ?? evidenceFileName({ name: pluginName, version: pluginVersion }), { base: args.evidenceUrl ?? EVIDENCE_URL_BASE });

	// ⑥ 输出
	const lines = [];
	const codeText = String(probe.code ?? "unknown");
	lines.push(`drydock-verify 安装实测：${pluginName}@${pluginVersion}（spec ${displaySpec}）`);
	lines.push(`宿主：${hostFacts.form} / 内核 ${hostFacts.version}（来源：${hostFacts.source ?? "未记录"}）`);
	lines.push(`结论：${verdictLabel(verdict)}（${verdict}）；隔离试跑 code=${codeText}，阶段=${String(probe.phase ?? "unknown")}`);
	for (const item of shallowChecks) {
		const state = item.ok === true ? "通过" : "失败";
		lines.push(`  · ${item.id}：${state} — ${item.detail}`);
	}
	for (const item of evidence?.checks ?? []) {
		if (shallowChecks.some((check) => check.id === item.id)) continue;
		const state = item.skipped === true ? "未执行（skipped）" : item.ok === true ? "通过" : "失败";
		lines.push(`  · ${item.id}：${state} — ${item.detail}`);
	}
	if (probe.classification !== null && typeof probe.classification === "object") {
		lines.push(`归类：${probe.classification.matchedBy === "signature" ? `签名 ${probe.classification.id}` : "通用归类"}（phase=${probe.classification.phase}${probe.classification.degraded === true ? "；签名表不可用，已降级" : ""}）；根因：${probe.classification.rootCause}；处置：${probe.classification.action}`);
	}
	if (sourceDrift !== null && sourceDrift.changed === true) {
		lines.push(`⚠ 来源已变化：旧 commit ${String(sourceDrift.previousCommit).slice(0, 12)}… → 新 commit ${String(sourceDrift.currentCommit).slice(0, 12)}…（同一 ref 的分支已前进；旧证据不再代表当前分支）`);
	}
	lines.push(`隔离试跑：${String(probe.reason ?? "通过")}`);
	lines.push(`清理：${probe.cleanup?.detail ?? "未记录"}${probe.logRelative === null || probe.logRelative === undefined ? "" : `；失败日志：${probe.logRelative}`}`);
	lines.push(`证据：${evidenceFile ?? (evidence === null ? "（本次无结论，未落盘）" : "（--emit json 未落盘）")}`);
	lines.push(`证据地址：${evidenceUrl}`);
	if (evidence !== null) lines.push(`摘要：${summarizeEvidence(evidence)}`);

	if (args.json === true || args.emit === "json") {
		const payload = {
			ok: verdict === "pass",
			code: codeText,
			verdict,
			evidenceFile,
			evidenceUrl,
			evidence,
			source: source.kind === "github"
				? { kind: "github", name: source.name, version: source.version, ref: source.ref, commit: source.commit }
				: { kind: source.kind, name: source.name, version: source.version },
			sourceDrift,
			probe: {
				code: codeText,
				verdict: probe.verdict ?? null,
				phase: probe.phase ?? null,
				reason: probe.reason ?? null,
				classification: probe.classification ?? null,
				duplicates: probe.duplicates ?? null,
				steps: Array.isArray(probe.steps) ? probe.steps : [],
				timeoutMs: probe.timeoutMs ?? timeoutMs,
				logPath: probe.logPath ?? null,
				logRelative: probe.logRelative ?? null,
				cleanup: probe.cleanup ?? null
			}
		};
		writeOut(`${JSON.stringify(payload, null, 2)}\n`);
	} else {
		writeOut(`${lines.join("\n")}\n`);
	}

	return verdict === "pass" ? 0 : 1;
}

// ---------------------------------------------------------------- 入口

/**
 * 入口（可注入 io 以便进程内测试：out/err/now/env/探针/证据表/网络/下载/probe 依赖）。
 *
 * 返回：未给 `--install` 时同步返回退出码（number）；给了 `--install` 时返回 Promise<number>（需要 await）。
 *
 * @param {string[]} argv
 * @param {{
 *   out?: {write: Function}, err?: {write: Function}, now?: Date,
 *   env?: object, dshHome?: string|null, homeDir?: string|null,
 *   probeEnv?: Function, probeHostVersion?: Function, appBootCandidates?: string[],
 *   hostFacts?: object, table?: object|null, tool?: object, expectedName?: string|null,
 *   fetchJson?: Function, download?: Function, probeDeps?: object, probeFn?: Function,
 *   sigs?: unknown, fsx?: object
 * }} [io]
 * @returns {number|Promise<number>} 退出码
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

	const specClass = classifySpec(args.spec, { fsx: io.fsx ?? { existsSync } });
	if (specClass.kind === "unsupported") {
		return fail(`[drydock-verify] 无法识别的 spec「${specClass.value}」：只接受本地 .tgz（或 .tar.gz）路径、name[@version]（需 --install）与 github:owner/repo[#ref]（需 --install）；code=spec-unreadable。`);
	}
	if (specClass.kind === "missing") {
		return fail(`[drydock-verify] 本地 tarball 不存在：${specClass.value}（code=spec-unreadable）；请检查路径，或用 --help 查看用法。`);
	}
	if (specClass.kind !== "local" && args.install !== true) {
		return fail(
			`[drydock-verify] 不支持直接验证 registry/github spec「${specClass.value}」：code=spec-unavailable — 浅档只做本地 tgz；` +
				"安装实测（T5/A4）需要显式 --install（会联网解析/下载并在隔离环境里真装一次）。\n" +
				"[drydock-verify] 请加 --install 重跑，或先 `npm pack` / 下载 .tgz 再本地验证。"
		);
	}

	return args.install === true ? runInstall(args, specClass, io) : runShallow(args, specClass, io);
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

if (isDirectRun()) {
	const outcome = main();
	if (outcome !== null && typeof outcome === "object" && typeof outcome.then === "function") {
		outcome.then((code) => {
			process.exitCode = code;
		}, (error) => {
			process.stderr.write(`[drydock-verify] 未预期错误：${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
			process.exitCode = 2;
		});
	} else {
		process.exitCode = outcome;
	}
}

export { HELP_TEXT };
