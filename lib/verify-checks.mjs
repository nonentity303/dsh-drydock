/**
 * verify-checks.mjs — `drydock-verify` 的**浅档检查实现**（T4 阶段二，全部纯函数 + 薄 IO）。
 *
 * 与 `lib/preflight.mjs` 的关系：preflight 判的是「**已装进 profile** 的 bundle 能否被宿主解析」，
 * 而 drydock-verify 拿到的是**未安装的 tarball**。因此这里不复刻 preflight 的
 * `resolveBundleExportsPatch`，也不 import `lib/index.js` 的解包实现，而是在内存里解
 * `package/package.json`（`node:zlib` 的 `gunzipSync` + 手写 tar 头解析），据此做**包内自证**：
 *
 *   - `spec-parse`：tarball 可读、gzip/tar 结构可解、`package/package.json` 可解析；
 *   - `package-name`：包名符合 npm 规则、版本是合法 semver（版本解析复用 `lib/compat.mjs` 的 `parseVersion`，
 *     不自写第二套）；
 *   - `loadable-declaration`：`dsh.bundle` / `dsh.client` 存在且结构可解析；`dsh.bundle.patch`
 *     **指向的文件必须真在包内**；`dsh.client` 的 `platform` / `inject` 做结构检查；
 *   - `host-requirements`：**必须**委托 `lib/compat.mjs` 的 `evaluateHostGate`（宿主口径唯一真源）；
 *   - `reproducible`：把 spec 文件名、sha512、宿主、工具版本、实测时间、命令记进 detail，恒 ok。
 *
 * 红线：不联网、不 spawn、不写盘（写盘在 `bin/drydock-verify.mjs`）；证据里只出现**文件名**，
 * 不出现绝对路径/家目录。
 */
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { probeEnv, probeHostVersion } from "./envprobe.mjs";
import { evaluateHostGate, parseVersion } from "./compat.mjs";
import { HOST_FORMS } from "./host-profile.mjs";

/** npm pack 产物的包内清单路径（tar 根目录固定是 `package/`）。 */
export const TARBALL_MANIFEST_PATH = "package/package.json";

/** npm 包名规则（小写；scoped 形如 `@scope/name`）。 */
const NPM_NAME = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** 归一化 fs 依赖（只读文件用）。 */
function resolveFsx(fsx) {
	if (isPlainObject(fsx) && typeof fsx.readFileSync === "function") {
		return { readFileSync: fsx.readFileSync.bind(fsx) };
	}
	return { readFileSync };
}

/** 读文本前剥 BOM（与 lib/envprobe.mjs 同口径）。 */
function stripBom(text) {
	const value = String(text ?? "");
	return value.charCodeAt(0) === 0xfeff ? value.slice(1) : value;
}

/** 从 tar 头里读 NUL 结尾字符串。 */
function readString(header, offset, length) {
	const slice = header.subarray(offset, offset + length);
	const end = slice.indexOf(0);
	return (end === -1 ? slice : slice.subarray(0, end)).toString("utf8");
}

/** 从 tar 头里读八进制数字（空字段按 0）。 */
function readOctal(header, offset, length) {
	const text = header
		.subarray(offset, offset + length)
		.toString("ascii")
		.replace(/[\0 ]+/g, "")
		.trim();
	if (text === "") return 0;
	if (/^[0-7]+$/.test(text) === false) throw new Error(`tar 头的数字字段不是八进制（实测 ${JSON.stringify(text)}）`);
	return parseInt(text, 8);
}

/** 解析 pax 扩展头（`LEN key=value\n` 记录），返回 `{path, size}` 里读到的值。 */
function parsePax(data) {
	const result = {};
	let offset = 0;
	while (offset < data.length) {
		const space = data.indexOf(0x20, offset);
		if (space === -1) break;
		const length = Number(data.subarray(offset, space).toString("ascii"));
		if (!Number.isFinite(length) || length <= 0) break;
		const record = data.subarray(space + 1, offset + length - 1).toString("utf8");
		const eq = record.indexOf("=");
		if (eq > 0) result[record.slice(0, eq)] = record.slice(eq + 1);
		offset += length;
	}
	return result;
}

/** 规范化包内路径：去掉 `./` 前缀与末尾 `/`，反斜杠统一成 `/`。 */
function normalizeEntryName(name) {
	return String(name ?? "")
		.replace(/\\/g, "/")
		.replace(/^\.\//, "")
		.replace(/\/+$/, "");
}

/**
 * 手写 tar 解析：只收普通文件，返回 `Map<包内路径, Buffer>`。目录/元数据块跳过。
 * 支持 ustar 的 prefix 字段、pax 的 `path=` 扩展头、GNU 长文件名（`L`）。
 * @param {Buffer} raw
 * @returns {Map<string, Buffer>}
 */
function parseTar(raw) {
	const files = new Map();
	let offset = 0;
	let longName = null;
	let paxPath = null;
	while (offset + 512 <= raw.length) {
		const header = raw.subarray(offset, offset + 512);
		let allZero = true;
		for (const byte of header) {
			if (byte !== 0) {
				allZero = false;
				break;
			}
		}
		if (allZero) break;
		const magic = header.subarray(257, 262).toString("ascii");
		if (magic !== "ustar") throw new Error("tar 头缺少 ustar 魔数，可能是损坏或非 npm pack 产物");
		let name = readString(header, 0, 100);
		const prefix = readString(header, 345, 155);
		if (prefix !== "") name = `${prefix}/${name}`;
		const size = readOctal(header, 124, 12);
		const type = String.fromCharCode(header[156] === 0 ? 48 : header[156]);
		const dataStart = offset + 512;
		if (dataStart + size > raw.length) throw new Error(`tar 数据块越界（文件 ${JSON.stringify(name)} 声明 ${size} 字节）`);
		const data = raw.subarray(dataStart, dataStart + size);
		offset = dataStart + Math.ceil(size / 512) * 512;

		if (type === "x" || type === "X") {
			const pax = parsePax(data);
			if (typeof pax.path === "string" && pax.path !== "") paxPath = pax.path;
			continue;
		}
		if (type === "g") continue;
		if (type === "L") {
			longName = data.toString("utf8").replace(/\0+$/, "");
			continue;
		}
		if (longName !== null) {
			name = longName;
			longName = null;
		}
		if (paxPath !== null) {
			name = paxPath;
			paxPath = null;
		}
		const normalized = normalizeEntryName(name);
		if (normalized === "") continue;
		// "0"/"\0" = 普通文件；"5" = 目录；其余（符号链接等）不收
		if (type === "0") files.set(normalized, Buffer.from(data));
	}
	return files;
}

/**
 * 读 tarball 并解析出包内全部文件。
 * @param {string} file
 * @param {{fsx?: object}} [options]
 * @returns {{ok: true, entries: Map<string, Buffer>, file: string} | {ok: false, code: string, message: string}}
 */
export function readTarballEntries(file, { fsx = null } = {}) {
	const f = resolveFsx(fsx);
	const name = basename(String(file ?? ""));
	let bytes;
	try {
		bytes = f.readFileSync(file);
	} catch (error) {
		return {
			ok: false,
			code: "spec-unreadable",
			message: `本地 tarball 读不动：${name}（${error?.code ?? "读取失败"}）：请确认路径存在且是 npm pack 生成的 .tgz。`
		};
	}
	let raw;
	try {
		raw = gunzipSync(bytes);
	} catch (error) {
		return {
			ok: false,
			code: "tgz-invalid",
			message: `不是 gzip 压缩的 tarball：${name}（${error?.code ?? "解压失败"}）：请确认它是 npm pack 生成的 .tgz，而不是普通文件或损坏的下载。`
		};
	}
	let entries;
	try {
		entries = parseTar(raw);
	} catch (error) {
		return {
			ok: false,
			code: "tar-invalid",
			message: `tar 结构解析失败：${name}（${error instanceof Error ? error.message : String(error)}）。`
		};
	}
	return { ok: true, entries, file };
}

/**
 * 从 tarball 里读 `package/package.json`。
 * @param {string} file
 * @param {{fsx?: object}} [options]
 * @returns {{ok: true, manifest: object, manifestPath: string, entries: Map<string, Buffer>, file: string} | {ok: false, code: string, message: string}}
 */
export function readTgzManifest(file, { fsx = null } = {}) {
	const listed = readTarballEntries(file, { fsx });
	if (!listed.ok) return listed;
	const name = basename(String(file ?? ""));
	const buffer = listed.entries.get(TARBALL_MANIFEST_PATH);
	if (buffer === void 0) {
		return {
			ok: false,
			code: "manifest-missing",
			message: `tarball 里没有 ${TARBALL_MANIFEST_PATH}：${name} 不是 npm pack 产物（包根目录应为 package/）。包内共 ${listed.entries.size} 个文件。`
		};
	}
	let manifest;
	try {
		manifest = JSON.parse(stripBom(buffer.toString("utf8")));
	} catch (error) {
		return {
			ok: false,
			code: "manifest-invalid",
			message: `${TARBALL_MANIFEST_PATH} 不是合法 JSON：${name}（${error instanceof Error ? error.message : String(error)}）。`
		};
	}
	if (!isPlainObject(manifest)) {
		return { ok: false, code: "manifest-invalid", message: `${TARBALL_MANIFEST_PATH} 的顶层必须是对象：${name}。` };
	}
	return { ok: true, manifest, manifestPath: TARBALL_MANIFEST_PATH, entries: listed.entries, file: listed.file };
}

/**
 * 列出 tarball 包内路径（排序后稳定）。
 * @param {string} file
 * @param {{fsx?: object, entries?: Map<string, Buffer>|null}} [options] 传 `entries` 可复用已解好的内容
 * @returns {{ok: true, paths: string[], entries: Map<string, Buffer>} | {ok: false, code: string, message: string}}
 */
export function listTarballPaths(file, { fsx = null, entries = null } = {}) {
	if (entries instanceof Map) return { ok: true, paths: [...entries.keys()].sort(), entries };
	const listed = readTarballEntries(file, { fsx });
	if (!listed.ok) return listed;
	return { ok: true, paths: [...listed.entries.keys()].sort(), entries: listed.entries };
}

/**
 * 一次性检查上下文：解 tarball + 读 manifest + 列路径（后续各项检查共用，避免重复解包）。
 * `specName` 只保留文件名，**证据里只用它**（不落绝对路径）。
 * @param {string} spec
 * @param {{fsx?: object}} [options]
 * @returns {{ok: boolean, specName: string, file: string, entries: Map<string, Buffer>|null, paths: string[], manifest: object|null, issues: Array<{code: string, message: string}>}}
 */
export function inspectTarball(spec, { fsx = null } = {}) {
	const specName = basename(String(spec ?? ""));
	const entriesResult = readTarballEntries(spec, { fsx });
	if (!entriesResult.ok) {
		return { ok: false, specName, file: String(spec ?? ""), entries: null, paths: [], manifest: null, issues: [{ code: entriesResult.code, message: entriesResult.message }] };
	}
	const entries = entriesResult.entries;
	const issues = [];
	let manifest = null;
	const buffer = entries.get(TARBALL_MANIFEST_PATH);
	if (buffer === void 0) {
		issues.push({
			code: "manifest-missing",
			message: `tarball 里没有 ${TARBALL_MANIFEST_PATH}（包内共 ${entries.size} 个文件），无法判断它是什么插件。`
		});
	} else {
		try {
			manifest = JSON.parse(stripBom(buffer.toString("utf8")));
			if (!isPlainObject(manifest)) {
				manifest = null;
				issues.push({ code: "manifest-invalid", message: `${TARBALL_MANIFEST_PATH} 的顶层必须是对象。` });
			}
		} catch (error) {
			issues.push({ code: "manifest-invalid", message: `${TARBALL_MANIFEST_PATH} 不是合法 JSON（${error instanceof Error ? error.message : String(error)}）。` });
		}
	}
	return { ok: issues.length === 0, specName, file: String(spec ?? ""), entries, paths: [...entries.keys()].sort(), manifest, issues };
}

/** 检查项构造（证据里的 `checks[]` 项）。 */
function checkItem(id, ok, detail) {
	return { id, ok: ok === true, detail: String(detail) };
}

/**
 * `spec-parse`：tarball 可读 + gzip/tar 可解 + `package/package.json` 可解析。
 * @param {ReturnType<typeof inspectTarball>} ctx
 * @returns {{id: string, ok: boolean, detail: string}}
 */
export function checkSpecParse(ctx) {
	if (ctx.ok === true && isPlainObject(ctx.manifest)) {
		return checkItem("spec-parse", true, `已解析本地 tarball：${ctx.specName} → ${ctx.paths.length} 个文件，${TARBALL_MANIFEST_PATH} 可解析。`);
	}
	const detail = Array.isArray(ctx.issues) && ctx.issues.length > 0 ? ctx.issues.map((issue) => issue.message).join("；") : `tarball 无法解析：${ctx.specName}。`;
	return checkItem("spec-parse", false, detail);
}

/**
 * `package-name`：包名符合 npm 规则、版本是合法 semver；给了 `expectedName` 时还要求一致。
 * @param {ReturnType<typeof inspectTarball>} ctx
 * @param {{expectedName?: string|null}} [options]
 * @returns {{id: string, ok: boolean, detail: string}}
 */
export function checkPackageName(ctx, { expectedName = null } = {}) {
	if (!isPlainObject(ctx.manifest)) {
		return checkItem("package-name", false, `没有可解析的 ${TARBALL_MANIFEST_PATH}，无法校验包名与版本。`);
	}
	const name = typeof ctx.manifest.name === "string" ? ctx.manifest.name.trim() : "";
	const version = typeof ctx.manifest.version === "string" ? ctx.manifest.version.trim() : "";
	const issues = [];
	if (name === "" || NPM_NAME.test(name) === false) {
		issues.push(`包名 ${JSON.stringify(ctx.manifest.name)} 不符合 npm 包名规则（小写字母/数字/- . _ ~，scoped 形如 @scope/name）`);
	}
	if (parseVersion(version) === null) issues.push(`版本 ${JSON.stringify(ctx.manifest.version)} 不是合法 semver（宿主与 npm 都不会接受）`);
	if (typeof expectedName === "string" && expectedName !== "" && name !== expectedName) {
		issues.push(`包名 ${JSON.stringify(name)} 与请求的 ${JSON.stringify(expectedName)} 不一致`);
	}
	if (issues.length > 0) return checkItem("package-name", false, issues.join("；"));
	return checkItem("package-name", true, `包名 ${name}@${version} 合法${typeof expectedName === "string" && expectedName !== "" ? "，且与请求一致" : "（本地 tgz 没有外部请求名，本项按包内自述校验命名合法性）"}。`);
}

/**
 * `loadable-declaration`：`dsh.bundle` / `dsh.client` 存在且结构可解析；
 * `dsh.bundle.patch` 指向的文件必须真在包内（等价于 preflight 关心的「宿主能否据此找到 patch」）。
 * @param {ReturnType<typeof inspectTarball>} ctx
 * @returns {{id: string, ok: boolean, detail: string}}
 */
export function checkLoadableDeclaration(ctx) {
	if (!isPlainObject(ctx.manifest)) {
		return checkItem("loadable-declaration", false, `没有可解析的 ${TARBALL_MANIFEST_PATH}，无法判断 dsh.bundle / dsh.client 声明。`);
	}
	const dsh = isPlainObject(ctx.manifest.dsh) ? ctx.manifest.dsh : null;
	if (dsh === null) {
		return checkItem("loadable-declaration", false, "package.json 没有 dsh 段：既没有 dsh.bundle 也没有 dsh.client，宿主不会把它当插件/客户端加载。");
	}
	const hasBundleKey = Object.hasOwn(dsh, "bundle");
	const hasClientKey = Object.hasOwn(dsh, "client");
	const bundle = isPlainObject(dsh.bundle) ? dsh.bundle : null;
	const client = isPlainObject(dsh.client) ? dsh.client : null;
	const issues = [];
	const notes = [];

	if (hasBundleKey && bundle === null) issues.push("dsh.bundle 不是对象");
	if (hasClientKey && client === null) issues.push("dsh.client 不是对象");

	if (bundle !== null) {
		const patch = bundle.patch;
		if (typeof patch !== "string" || patch.trim() === "") {
			issues.push("dsh.bundle 存在，但 dsh.bundle.patch 不是非空字符串（宿主据此定位 cordis patch 文件）");
		} else {
			const normalized = normalizeEntryName(patch.trim());
			const expected = normalized === "" ? TARBALL_MANIFEST_PATH : `package/${normalized}`;
			if (ctx.entries === null || ctx.entries.has(expected) !== true) {
				issues.push(`dsh.bundle.patch = ${JSON.stringify(patch)} 指向的文件不在包内（期望 ${expected}）`);
			} else {
				notes.push(`dsh.bundle.patch=${JSON.stringify(patch)}（包内存在）`);
			}
		}
	}

	if (client !== null) {
		if (client.platform !== void 0 && typeof client.platform !== "string") issues.push("dsh.client.platform 不是字符串");
		if (client.inject !== void 0) {
			if (!Array.isArray(client.inject) || client.inject.some((entry) => typeof entry !== "string" || entry === "")) {
				issues.push("dsh.client.inject 必须是非空字符串数组");
			}
		}
		const platform = typeof client.platform === "string" && client.platform !== "" ? `platform=${client.platform}` : "platform 未声明";
		const inject = Array.isArray(client.inject) ? `inject ${client.inject.length} 项` : "inject 未声明";
		notes.push(`dsh.client（${platform}、${inject}）`);
	}

	if (issues.length === 0 && notes.length === 0) {
		return checkItem("loadable-declaration", false, "dsh 段里既没有可解析的 dsh.bundle，也没有可解析的 dsh.client：宿主没有加载入口。");
	}
	if (issues.length > 0) return checkItem("loadable-declaration", false, issues.join("；"));
	return checkItem("loadable-declaration", true, `声明可解析：${notes.join("；")}。`);
}

/**
 * `host-requirements`：**委托** `lib/compat.mjs` 的 `evaluateHostGate`（宿主口径唯一真源）。
 * 门禁放行但带 warn 时本项仍算 ok（warn 详情写进 detail）；门禁拒绝时 ok:false。
 * @param {ReturnType<typeof inspectTarball>} ctx
 * @param {{host: object, table?: object|null, now?: Date, mode?: string, force?: boolean, peerInstalled?: Function|null}} options
 * @returns {{id: string, ok: boolean, detail: string}}
 */
export function checkHostRequirements(ctx, { host, table = null, now = new Date(), mode = "install", force = false, peerInstalled = null } = {}) {
	if (!isPlainObject(ctx.manifest)) {
		return checkItem("host-requirements", false, `没有可解析的 ${TARBALL_MANIFEST_PATH}，无法判断宿主兼容性。`);
	}
	const target = {
		name: typeof ctx.manifest.name === "string" ? ctx.manifest.name : null,
		version: typeof ctx.manifest.version === "string" ? ctx.manifest.version : null,
		engines: isPlainObject(ctx.manifest.engines) ? ctx.manifest.engines : null,
		peerDependencies: isPlainObject(ctx.manifest.peerDependencies) ? ctx.manifest.peerDependencies : null
	};
	const gate = evaluateHostGate({
		host,
		target,
		mode,
		table: table ?? void 0,
		now,
		force: force === true,
		peerInstalled: typeof peerInstalled === "function" ? peerInstalled : void 0,
		env: {}
	});
	const hostLabel = `${host?.form ?? "unknown"}/${host?.kernel?.version ?? "未知版本"}`;
	const reasons = Array.isArray(gate.reasons) ? gate.reasons : [];
	/** 把门禁的中文原因拼成一句（去掉每条结尾的句号，避免出现「。。」）。 */
	const joinReasons = (list) => list.map((reason) => String(reason).replace(/。+$/, "")).join("；");
	if (gate.verdict === "refuse") {
		const refused = reasons.filter((reason) => reason.severity === "refuse").map((reason) => reason.message);
		return checkItem("host-requirements", false, `宿主门禁拒绝（${gate.code}，宿主 ${hostLabel}）：${joinReasons(refused) || "未给出原因（不应发生）"}。`);
	}
	if (gate.verdict === "warn") {
		const warns = reasons.filter((reason) => reason.severity === "warn").map((reason) => reason.message);
		return checkItem("host-requirements", true, `宿主门禁放行但有待确认项（${gate.code}，宿主 ${hostLabel}，规则 ${gate.ruleId ?? "未命中"}）：${joinReasons(warns) || "无 warn 详情"}。`);
	}
	return checkItem("host-requirements", true, `宿主门禁通过（规则 ${gate.ruleId ?? "未命中"}，宿主 ${hostLabel}）：${joinReasons(reasons.map((reason) => reason.message)) || "无可读原因"}。`);
}

/**
 * `reproducible`：把 spec 文件名、sha512、宿主、工具版本、命令记进 detail（恒 ok，只做记录）。
 * 实测时间不写进 detail（它已在证据的 `testedAt` 字段里），这样同一 spec 反复跑本项逐字一致，
 * 不会被「时间在走」破坏幂等。
 * @param {{specName: string, tarballSha512: string|null, host: object, tool: object, command: string}} input
 * @returns {{id: string, ok: boolean, detail: string}}
 */
export function checkReproducible({ specName, tarballSha512, host, tool, command } = {}) {
	const sha = typeof tarballSha512 === "string" && /^[a-f0-9]{128}$/.test(tarballSha512) ? `${tarballSha512.slice(0, 16)}…（sha512，完整值见 plugin.tarballSha512）` : "未取得（文件不可读）";
	const hostLabel = `${host?.form ?? "unknown"}/${host?.version ?? "未知版本"}`;
	const toolLabel = `${tool?.name ?? "dsh-drydock"}@${tool?.version ?? "unknown"}`;
	return checkItem("reproducible", true, `可复现记录：spec=${basename(String(specName ?? "unknown"))}；tarball sha512=${sha}；宿主 ${hostLabel}；工具 ${toolLabel}；实测时间见 testedAt；命令 ${command ?? "未记录"}。`);
}

//#region 宿主事实（verify CLI 用；只读探测 + 只读兜底）

/** 默认的 `@deepseek-ai/dsh-app-boot` 候选位置（宿主 `runtimeVersion` 的权威产物，T2 口径）。 */
function defaultAppBootCandidates(env) {
	const roots = [
		typeof env?.APPDATA === "string" && env.APPDATA !== "" ? join(env.APPDATA, "npm", "node_modules") : null,
		typeof env?.LOCALAPPDATA === "string" && env.LOCALAPPDATA !== "" ? join(env.LOCALAPPDATA, "npm", "node_modules") : null,
		"/usr/local/lib/node_modules",
		"/usr/lib/node_modules",
		"/opt/homebrew/lib/node_modules"
	].filter((root) => root !== null);
	const candidates = [];
	for (const root of roots) {
		candidates.push(join(root, "@deepseek-ai", "dsh-app-boot", "package.json"));
		candidates.push(join(root, "@deepseek-ai", "dsh", "node_modules", "@deepseek-ai", "dsh-app-boot", "package.json"));
	}
	return candidates;
}

/**
 * 解析宿主事实（形态 + 内核版本），返回给证据与门禁用。
 *
 * 版本来源优先级（**都不联网、不写盘**）：
 *   1. `probeHostVersion`（app 侧产物：desktop-runtime.json / profile package.json / node_modules）；
 *   2. `@deepseek-ai/dsh-app-boot` 的 `package.json`（npm 全局只读；宿主 `evaluatePluginCompatibility`
 *      用的 runtimeVersion 就是它，见 compat/reviewed-hosts.json 的 notes）；
 *   3. 都取不到 → `ok:false`（调用方按「宿主不可判」退出 2，**绝不编版本**）。
 *
 * 形态来源：`probeEnv().kind`（`web` / `desktop` / `unknown`）；`unknown` 视为宿主不可判。
 *
 * @param {{env?: object, dshHome?: string|null, homeDir?: string|null, fsx?: object, probeEnvFn?: Function, probeHostVersionFn?: Function, appBootCandidates?: string[]}} [options]
 * @returns {{ok: boolean, form: string, version: string|null, source: string|null, issues: Array<{code: string, message: string}>}}
 */
export function resolveHostFacts({ env = process.env, dshHome = null, homeDir = null, fsx = null, probeEnvFn = probeEnv, probeHostVersionFn = probeHostVersion, appBootCandidates = null } = {}) {
	const f = resolveFsx(fsx);
	const issues = [];
	let form = "unknown";
	try {
		const probed = typeof probeEnvFn === "function" ? probeEnvFn({ env, homeDir, fsx: f }) : null;
		if (probed !== null && typeof probed === "object" && HOST_FORMS.includes(probed.kind)) form = probed.kind;
		else issues.push({ code: "host-form-unknown", message: "宿主形态探测没有给出可用结论（probeEnv 未返回 web / desktop / unknown）。" });
	} catch (error) {
		issues.push({ code: "host-form-probe-failed", message: `宿主形态探测抛错（${error?.code ?? "未知错误"}）。` });
	}

	let version = null;
	let source = null;
	if (typeof probeHostVersionFn === "function") {
		try {
			const probed = probeHostVersionFn({ dshHome, fsx: f });
			if (probed !== null && typeof probed === "object" && typeof probed.version === "string" && probed.version.trim() !== "") {
				version = probed.version.trim();
				source = probed.source ?? "probeHostVersion";
			}
		} catch (error) {
			issues.push({ code: "host-version-probe-failed", message: `宿主版本探测抛错（${error?.code ?? "未知错误"}）。` });
		}
	}
	if (version === null) {
		const candidates = Array.isArray(appBootCandidates) ? appBootCandidates : defaultAppBootCandidates(env);
		for (const file of candidates) {
			let text;
			try {
				text = f.readFileSync(file, "utf8");
			} catch {
				continue;
			}
			try {
				const manifest = JSON.parse(stripBom(text));
				const candidate = typeof manifest?.version === "string" ? manifest.version.trim() : "";
				if (candidate !== "" && parseVersion(candidate) !== null) {
					version = candidate;
					source = "dsh-app-boot/package.json（npm 全局只读）";
					break;
				}
			} catch {
				/* 坏 JSON 继续找下一个候选 */
			}
		}
	}

	if (form === "unknown" || version === null) {
		const missing = [];
		if (form === "unknown") missing.push("宿主形态");
		if (version === null) missing.push("宿主内核版本");
		return {
			ok: false,
			form,
			version,
			source,
			issues: [
				...issues,
				{
					code: "host-unavailable",
					message: `宿主不可判：取不到${missing.join("与")}（形态 ${form}，版本 ${version ?? "null"}）。浅档证据必须有宿主事实才可信，请先确认本机 DSH 安装产物完整（或在一个已安装 DSH 的机器上重跑）。`
				}
			]
		};
	}
	return { ok: true, form, version, source, issues };
}

//#endregion
