/**
 * host-descriptor.mjs — 宿主描述（T1）：一份可审计的「当前跑在什么宿主上」查询视图，
 * 并解决两个同名产品的消歧：**DeepSeek 官方 Electron 桌面版** vs **anywhere-labs 社区客户端（dsh-desktop）**。
 *
 * 判定优先级（方案 §4.3，硬性，不许调换）：
 *   1. 显式覆盖 `DSH_DRYDOCK_HOST`（合法值复用 host-profile 的 HOST_FORMS）→ 直接按其值，**不做实测**；
 *   2. `probeEnv()` 判 desktop（profiles/desktop 已初始化 + lock）→ form=desktop / product=desktop-official / vendor=deepseek；
 *   3. 官方桌面之外的社区客户端信号（execPath / userData / 方案点名的显式环境变量）→ product=desktop-community、
 *      **form=unknown**（绝不启用桌面专属行为）、readOnly=true、warning `community-client-readonly`；
 *   4. `probeEnv()` 判 web → form=web / product=web；
 *   5. 其余（unknown / 探测抛错）→ form=unknown / product=unknown，warning 写明具体原因，**绝不回落到 desktop**。
 *
 * 边界（写清，避免"看起来做了更多"）：
 *   - 本模块是**查询视图**：不改 `lib/host-profile.mjs` 的画像缓存、不改 `lib/capabilities.mjs` 的能力表、不写盘；
 *   - 不接管、不启停社区客户端，也不读它的 profile（readOnly=true 就是这条边界的机器可读形式）；
 *   - 不联网、不 spawn 子进程；`headless` 是 HOST_PRODUCTS 的保留取值，T1 不做推断（无可靠信号 → unknown）。
 *
 * 全部外部依赖可注入（env / fsx / homeDir / platform / execPath / probe / now），因此 test-host-descriptor.mjs 能离线断言。
 */
import { existsSync, readFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { readResourcesRuntime } from "./desktop-runtime.mjs";
import { DESKTOP_PROFILE_NAME, probeEnv, readTextStrippingBom } from "./envprobe.mjs";
import { HOST_FORMS, HOST_OVERRIDE_ENV, resolveDshHome } from "./host-profile.mjs";

/** 描述对象的 schema 标识（字段改名即破坏下游，方案 §4.2 钉死）。 */
export const HOST_DESCRIPTOR_SCHEMA = "drydock-host-descriptor/1";

/**
 * 产品维度取值。`headless` 是保留值：T1 **不主动产出**（无可靠信号；宁可 unknown，也不猜）。
 * 顺序固定：web → desktop-official → desktop-community → headless → unknown。
 */
export const HOST_PRODUCTS = Object.freeze(["web", "desktop-official", "desktop-community", "headless", "unknown"]);

/** 产品中文名（formatHostLine / doctor 用；未知产品回落 unknown）。 */
const PRODUCT_LABELS = Object.freeze({
	web: "网页版",
	"desktop-official": "官方桌面版",
	"desktop-community": "社区客户端",
	headless: "无头引擎",
	unknown: "未识别宿主"
});

/**
 * 社区客户端的显式环境变量标记：**只认方案 §4.3 点名的这两个**，不自造更多
 * （社区项目未公开文档口径；多认一个变量就多一分把官方桌面误判成社区客户端的风险）。
 */
const COMMUNITY_MARKER_ENVS = Object.freeze(["DSH_DESKTOP_APP", "DSH_COMMUNITY_CLIENT"]);

/** 社区客户端只读告警：code 与文案由方案 §4.3 钉死，调用方（doctor / UI）按 code 识别。 */
const COMMUNITY_WARNING_CODE = "community-client-readonly";
const COMMUNITY_WARNING_MESSAGE = "检测到社区客户端（只读识别，不接管其 profile）";

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

const firstString = (value) => (typeof value === "string" && value.trim() !== "" ? value.trim() : null);

/** 归一化 fs 依赖（注入的 fs 缺哪个函数就用 node:fs 的同名函数兜底；与 host-profile.mjs 口径一致）。 */
function resolveFsx(fsx) {
	if (isPlainObject(fsx)) {
		return {
			readFileSync: typeof fsx.readFileSync === "function" ? fsx.readFileSync.bind(fsx) : readFileSync,
			existsSync: typeof fsx.existsSync === "function" ? fsx.existsSync.bind(fsx) : existsSync
		};
	}
	return { readFileSync, existsSync };
}

/** 存在性探测：异常一律视为不存在（不把读盘错误当"存在"）。 */
function fsExists(fsx, path) {
	try {
		return Boolean(fsx.existsSync(path));
	} catch {
		return false;
	}
}

/** 版本号只做"像版本号"的粗校验：4 段测试版号（0.1.7-rc.1.20260924.1）必须原样通过，不做 semver 解析。 */
function looksLikeVersion(value) {
	return typeof value === "string" && value.trim() !== "" && value.trim().length <= 200 && /^\d[\w.+-]*$/.test(value.trim());
}

function safeJson(text) {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

/** detectedAt 归一化为 ISO；now 抛错 / 返回值非法时用当前时间兜底（描述对象不能因此崩）。 */
function isoNow(now) {
	try {
		const value = now();
		const date = value instanceof Date ? value : new Date(value);
		if (Number.isFinite(date.getTime())) return date.toISOString();
	} catch {
		/* 兜底见下 */
	}
	return new Date().toISOString();
}

/** 从 probeEnv 结果里取 profile 三字段（缺失一律 null / false，不猜）。 */
function profileOf(probeResult) {
	const result = isPlainObject(probeResult) ? probeResult : null;
	return {
		name: firstString(result?.profileName),
		dir: firstString(result?.profileDir),
		locked: result?.desktopLockPresent === true
	};
}

/**
 * 内核版本的**同源兜底**候选包（按优先级）：
 *   - `@deepseek-ai/dsh-app-boot`：宿主自身 `getDshRuntimeVersion()` 读的就是它（与 T2 兼容门禁同口径）；
 *   - `@deepseek-ai/dsh`：次选（有些安装布局只留下元包）。
 */
const KERNEL_RUNTIME_PACKAGES = Object.freeze(["@deepseek-ai/dsh-app-boot", "@deepseek-ai/dsh"]);

/**
 * 把解析基点统一成 file: URL。约定：`file:` 开头原样用；其余字符串一律当作**目录**，
 * 在目录下取一个占位文件名再转 URL（Node 的包解析只看目录，不要求该文件真实存在）。
 */
function baseUrlOf(base) {
	const raw = firstString(base);
	if (raw === null) return null;
	if (/^file:/i.test(raw)) return raw;
	try {
		return pathToFileURL(join(raw, "__drydock_host_resolve__.js")).href;
	} catch {
		return null;
	}
}

/**
 * 解析 `<spec>/package.json` 的绝对路径（只读、不联网）：
 *   主通道：`node:module` 的 `findPackageJSON(spec, base)`（Node ≥22.14；用命名空间导入做特性检测，
 *          旧 Node 上缺这个导出也不会崩）；
 *   退回：`createRequire(base).resolve("<spec>/package.json")`。
 * 找不到返回 null。
 */
function resolveManifestPath(spec, base) {
	const baseUrl = baseUrlOf(base);
	if (baseUrl === null) return null;
	const find = nodeModule.findPackageJSON;
	if (typeof find === "function") {
		try {
			const found = find(spec, baseUrl);
			if (typeof found === "string" && found !== "") return found;
		} catch {
			/* 退回 createRequire */
		}
	}
	try {
		const resolver = nodeModule.createRequire(baseUrl);
		const found = resolver.resolve(`${spec}/package.json`);
		if (typeof found === "string" && found !== "") return found;
	} catch {
		/* 换下一个基点 */
	}
	return null;
}

/**
 * 从宿主运行时同源包读内核版本（只在 `probeHostVersion` 读不到时兜底）。
 * 基点顺序：`probeResult.profileDir` → 注入的 `resolveBase`（默认 `process.cwd()`）→ `import.meta.url`；
 * 包顺序：`@deepseek-ai/dsh-app-boot` → `@deepseek-ai/dsh`。
 * 采信条件：manifest 的 `name` 与 spec 完全一致、`version` 为非空字符串（原样返回，不做 semver 解析）。
 * @returns {{version: string|null, source: string|null, file: string|null}}
 */
function detectKernelFromRuntime({ profileDir, resolveBase, fsx }) {
	const f = resolveFsx(fsx);
	const bases = [];
	const addBase = (base) => {
		const url = baseUrlOf(base);
		if (url !== null && !bases.includes(url)) bases.push(url);
	};
	addBase(profileDir);
	addBase(firstString(resolveBase) ?? process.cwd());
	addBase(import.meta.url);
	for (const spec of KERNEL_RUNTIME_PACKAGES) {
		for (const base of bases) {
			const file = resolveManifestPath(spec, base);
			if (file === null) continue;
			const read = readTextStrippingBom(f, file);
			if (!read.ok) continue;
			const manifest = safeJson(read.text);
			if (!isPlainObject(manifest)) continue;
			if (manifest.name !== spec) continue; // 假包 / 目录名对不上 → 不采信
			const version = firstString(manifest.version);
			if (version === null) continue;
			return { version, source: spec, file };
		}
	}
	return { version: null, source: null, file: null };
}

/**
 * 记录内核版本证据并返回 kernel 字段。
 * 主口径仍是 `probeHostVersion` 的 app 侧产物；只有它读不到（`null`）时才走同源兜底
 * （`@deepseek-ai/dsh-app-boot` / `@deepseek-ai/dsh` 的 package.json），绝不拿 npm 全局 dsh 的版本顶替。
 */
function recordKernel(probeResult, evidence, { resolveBase = null, fsx = null } = {}) {
	const version = firstString(probeResult?.hostVersion);
	const source = firstString(probeResult?.hostVersionSource);
	if (version !== null) {
		evidence.push({
			signal: "hostVersion",
			matched: true,
			message: `内核版本 ${version}（来源：${source ?? "未标注"}；原样返回，未做 semver 解析）。`
		});
		return { version, source };
	}
	const runtime = detectKernelFromRuntime({ profileDir: firstString(probeResult?.profileDir), resolveBase, fsx });
	if (runtime.version !== null) {
		evidence.push({
			signal: "hostVersion",
			matched: true,
			message: `内核版本 ${runtime.version}（来源：${runtime.source} 的 package.json${runtime.file === null ? "" : `：${runtime.file}`}）。这是宿主运行时同源口径——宿主自己的 getDshRuntimeVersion() 读的就是这个包（与 T2 兼容门禁同源），不是拿 npm 全局 dsh 的版本顶替主机版本；原样返回，未做 semver 解析。`
		});
		return { version: runtime.version, source: runtime.source };
	}
	evidence.push({
		signal: "hostVersion",
		matched: false,
		message: `未能从 app 侧产物或宿主运行时同源包（${KERNEL_RUNTIME_PACKAGES.join(" / ")}）读到 DSH 内核版本：kernel.version 置 null；不拿 npm 全局 dsh 的版本冒充主机版本。`
	});
	return { version: null, source: null };
}

/**
 * 读桌面壳的版本（**唯一事实来源**是安装目录 `resources` 下的 `desktop-runtime.json`）。
 * 顺序：安装目录的归档（根 / `dsh/`）→ 解包副本 → profile 里的旧格式。
 * 返回 `{ info, evidence, file }`：info 为 null 时 evidence 里必有未命中说明，调用方据此给 warning，绝不编造版本号。
 */
function readDesktopRuntime({ fsx, dshHome, homeDir, env, resourcesDirs = [] }) {
	const f = resolveFsx(fsx);
	const safeEnv = isPlainObject(env) ? env : process.env;
	const home = firstString(dshHome) ?? resolveDshHome({ env: safeEnv, homeDir });
	const file = join(home, "profiles", DESKTOP_PROFILE_NAME, "desktop-runtime.json");
	const evidence = [];

	// ① 安装目录资源（官方与社区改造版都在这里，位置/字段差异由 desktop-runtime.mjs 收口）
	const candidates = new Set();
	for (const value of [firstString(safeEnv.DSH_DESKTOP_RESOURCES_DIR), firstString(process.resourcesPath), ...(Array.isArray(resourcesDirs) ? resourcesDirs : [])]) {
		if (value !== null) candidates.add(value);
	}
	for (const resources of candidates) {
		const metadata = readResourcesRuntime(resources);
		const version = firstString(metadata?.release?.version);
		if (version === null) {
			if (metadata?.error) {
				evidence.push({
					signal: "desktop-runtime.json",
					matched: false,
					message: `从 ${resources} 读不到桌面壳版本：${metadata.error}。`
				});
			}
			continue;
		}
		const kernelVersion = firstString(metadata.release.dshVersion);
		evidence.push({
			signal: "desktop-runtime.json",
			matched: true,
			message: `从 ${metadata.file} 读到桌面壳版本 ${version}${kernelVersion === null ? "" : `（release.dshVersion = ${kernelVersion}）`}。`
		});
		return {
			info: { release: version, appVersion: null, kernelVersion, source: "desktop-runtime.json", version, file: metadata.file, evidence },
			evidence,
			file: metadata.file
		};
	}

	// ② 旧口径：profile 里的 desktop-runtime.json（字符串或对象 release，可能带 appVersion）
	const read = readTextStrippingBom(f, file);
	if (!read.ok) {
		evidence.push({
			signal: "desktop-runtime.json",
			matched: false,
			message: `桌面壳版本不可用：安装目录里没有可读的 desktop-runtime.json，且 profile 内 ${file} 读取失败（${read.code}）——${read.message}；shell 置 null，不编造版本号。`
		});
		return { info: null, evidence, file };
	}
	const json = safeJson(read.text);
	if (!isPlainObject(json)) {
		evidence.push({
			signal: "desktop-runtime.json",
			matched: false,
			message: `桌面壳版本不可用：profile 内 ${file} 不是可解析的 JSON 对象；shell 置 null，不编造版本号。`
		});
		return { info: null, evidence, file };
	}
	const rawRelease = isPlainObject(json.release) ? firstString(json.release.version) : firstString(json.release);
	const release = looksLikeVersion(rawRelease) ? rawRelease.trim() : null;
	const appVersion = looksLikeVersion(json.appVersion) ? json.appVersion.trim() : null;
	const version = release ?? appVersion;
	if (version === null) {
		evidence.push({
			signal: "desktop-runtime.json",
			matched: false,
			message: `桌面壳版本不可用：profile 内 ${file} 里没有可识别的 release / appVersion 版本字段；shell 置 null，不编造版本号。`
		});
		return { info: null, evidence, file };
	}
	const field = release !== null ? "release" : "appVersion";
	evidence.push({
		signal: "desktop-runtime.json",
		matched: true,
		message: `从 ${file} 读到桌面壳版本 ${version}（字段 ${field}${read.bomStripped ? "；文件带 UTF-8 BOM，已剥离后读取" : ""}；原样返回，未做 semver 解析）。`
	});
	return { info: { release, appVersion, kernelVersion: null, source: "desktop-runtime.json", version, file, evidence }, evidence, file };
}

/**
 * 官方桌面壳版本（`profiles/desktop/desktop-runtime.json` 的 `release` / `appVersion`）。
 * 读不到返回 `null`：调用方必须自己给 `shell-version-unavailable` warning，**不许编版本**。
 * @returns {{release: string|null, appVersion: string|null, source: string, version: string, file: string, evidence: object[]} | null}
 */
export function desktopRuntimeInfo({ fsx = null, dshHome = null, homeDir = null, env = process.env, resourcesDirs = [] } = {}) {
	const { info } = readDesktopRuntime({ fsx, dshHome, homeDir, env, resourcesDirs });
	if (info === null) return null;
	// 对外只给方案 §4.1 约定的四个字段（version / file 是内部组装用的中间值，不外泄）。
	return { release: info.release, appVersion: info.appVersion, source: info.source, evidence: info.evidence };
}

/**
 * 社区客户端（anywhere-labs dsh-desktop）信号。**只识别、不接管**：`readOnly` 恒为 true。
 * 每个信号（命中与未命中）都进 evidence，message 中文；不许"看起来像就下结论"。
 *
 * 已登记信号（只认有文档依据的，不自造）：
 *   - `execPath`：可执行文件路径含 `dsh-desktop`；
 *   - `userData-appdata` / `userData-localappdata`（Windows）、`userData-macos`、`userData-linux`：Electron userData 目录存在；
 *   - `env:DSH_DESKTOP_APP` / `env:DSH_COMMUNITY_CLIENT`：方案点名的显式标记（值为真）。
 *
 * @returns {{detected: boolean, readOnly: true, evidence: Array<{signal: string, matched: boolean, message: string}>}}
 */
export function communityClientSignals({ env = process.env, fsx = null, homeDir = null, platform = process.platform, execPath = process.execPath } = {}) {
	const f = resolveFsx(fsx);
	const safeEnv = isPlainObject(env) ? env : {};
	const home = firstString(homeDir) ?? homedir();
	const evidence = [];
	const matched = [];
	const record = (signal, hit, message) => {
		evidence.push({ signal, matched: hit, message });
		if (hit) matched.push(signal);
	};

	// ① 可执行文件路径（官方桌面版的可执行文件名是 DeepSeek Harness，不是 dsh-desktop）
	const exec = firstString(execPath) ?? "";
	const execHit = /dsh[-_. ]?desktop/i.test(exec);
	record(
		"execPath",
		execHit,
		execHit
			? `可执行文件路径含 dsh-desktop：${exec} → 社区客户端特征（官方桌面版的可执行文件名是 DeepSeek Harness，不是 dsh-desktop）。`
			: `可执行文件路径不含 dsh-desktop：${exec || "（空）"}（官方桌面版的可执行文件名是 DeepSeek Harness）。`
	);

	// ② Electron userData 目录（平台口径固定，不靠枚举猜测）
	const candidates = [];
	if (platform === "win32") {
		const appData = firstString(safeEnv.APPDATA);
		const localAppData = firstString(safeEnv.LOCALAPPDATA);
		candidates.push({ signal: "userData-appdata", display: "%APPDATA%\\dsh-desktop", path: appData === null ? null : join(appData, "dsh-desktop") });
		candidates.push({
			signal: "userData-localappdata",
			display: "%LOCALAPPDATA%\\dsh-desktop",
			path: localAppData === null ? null : join(localAppData, "dsh-desktop")
		});
	} else if (platform === "darwin") {
		candidates.push({ signal: "userData-macos", display: "~/Library/Application Support/dsh-desktop", path: join(home, "Library", "Application Support", "dsh-desktop") });
	} else if (platform === "linux") {
		candidates.push({ signal: "userData-linux", display: "~/.config/dsh-desktop", path: join(home, ".config", "dsh-desktop") });
	} else {
		record(
			"userData-unsupported-platform",
			false,
			`平台「${platform}」没有已登记的社区客户端 userData 路径（只认 Windows / macOS / Linux 的文档口径）：该信号不参与判定。`
		);
	}
	for (const candidate of candidates) {
		if (candidate.path === null) {
			record(candidate.signal, false, `${candidate.display} 无法检查：环境变量未提供，该信号不参与判定（不会当成命中）。`);
			continue;
		}
		const exists = fsExists(f, candidate.path);
		record(
			candidate.signal,
			exists,
			exists ? `${candidate.display} 存在（${candidate.path}）→ 社区客户端 userData 特征。` : `${candidate.display} 不存在（${candidate.path}）→ 无社区客户端 userData 特征。`
		);
	}

	// ③ 方案点名的显式环境变量标记
	for (const name of COMMUNITY_MARKER_ENVS) {
		const raw = firstString(safeEnv[name]) ?? "";
		const hit = raw !== "" && !/^(0|false|no|off)$/i.test(raw);
		record(
			`env:${name}`,
			hit,
			hit
				? `环境变量 ${name}=${raw} 已设置：按方案点名的显式标记视为社区客户端信号（社区项目未公开文档口径，只认这两个变量，不自造其它标记）。`
				: `环境变量 ${name} 未设置或为假值（${raw === "" ? "未设置" : raw}）：无该显式标记。`
		);
	}

	return { detected: matched.length > 0, readOnly: true, evidence };
}

/**
 * 宿主描述主入口（纯查询，不写盘、不改缓存、不改能力表）。
 * @param {{env?: object, fsx?: object|null, homeDir?: string|null, platform?: string, execPath?: string, probe?: Function, now?: Function, resolveBase?: string|null}} [options]
 *   `resolveBase` 是内核版本**同源兜底**的第二个解析基点（目录；默认 `process.cwd()`），
 *   第一个基点始终是 `probeResult.profileDir`，最后是 `import.meta.url`。现有调用方不传也照常工作。
 * @returns {{schema: string, form: "web"|"desktop"|"unknown", product: string, vendor: string, kernel: {version: string|null, source: string|null}, shell: {version: string|null, name: string|null, source: string|null}|null, profile: {name: string|null, dir: string|null, locked: boolean}, readOnly: boolean, evidence: object[], warnings: object[], detectedAt: string}}
 */
export function describeHost(options = {}) {
	const opts = isPlainObject(options) ? options : {};
	const env = isPlainObject(opts.env) ? opts.env : process.env;
	const f = resolveFsx(opts.fsx ?? null);
	const homeDir = firstString(opts.homeDir) ?? homedir();
	const platform = firstString(opts.platform) ?? process.platform;
	const execPath = firstString(opts.execPath) ?? process.execPath;
	const probe = typeof opts.probe === "function" ? opts.probe : probeEnv;
	const now = typeof opts.now === "function" ? opts.now : () => new Date();
	const detectedAt = isoNow(now);
	// 内核同源兜底的注入基点：默认 process.cwd()（解析顺序见 detectKernelFromRuntime）。
	const resolveBase = firstString(opts.resolveBase) ?? process.cwd();

	const evidence = [];
	const warnings = [];

	// ── ① 显式覆盖（DSH_DRYDOCK_HOST）：优先且不做实测 ─────────────────────────
	const rawOverride = typeof env?.[HOST_OVERRIDE_ENV] === "string" ? env[HOST_OVERRIDE_ENV].trim().toLowerCase() : "";
	const overrideValid = HOST_FORMS.includes(rawOverride);
	if (rawOverride === "") {
		evidence.push({
			signal: HOST_OVERRIDE_ENV,
			matched: false,
			message: `未设置 ${HOST_OVERRIDE_ENV}：按实测判定，不按覆盖。`
		});
	} else if (overrideValid) {
		evidence.push({
			signal: HOST_OVERRIDE_ENV,
			matched: true,
			message: `显式覆盖：按 ${rawOverride} 处理（覆盖优先，不实测；合法值只认 ${HOST_FORMS.join(" / ")}）。`
		});
	} else {
		evidence.push({
			signal: HOST_OVERRIDE_ENV,
			matched: false,
			message: `覆盖值「${rawOverride}」不合法（合法值只认 ${HOST_FORMS.join(" / ")}）：已忽略，改走实测。`
		});
	}

	if (overrideValid) {
		evidence.push({
			signal: "probeEnv",
			matched: false,
			message: `覆盖生效（${HOST_OVERRIDE_ENV}=${rawOverride}）：本次不跑 probeEnv 实测（不实测，避免与覆盖值互相矛盾）；kernel / shell / profile 字段留空。`
		});
		const product = rawOverride === "desktop" ? "desktop-official" : rawOverride === "web" ? "web" : "unknown";
		const vendor = product === "unknown" ? "unknown" : "deepseek";
		if (product === "desktop-official") {
			warnings.push({
				code: "override-no-shell-probe",
				message: `覆盖为 desktop 时不做实测：shell 与 profile 字段留空、kernel.version 未知，结论来自人工覆盖而非本机产物；去掉 ${HOST_OVERRIDE_ENV} 重跑可得到实测值。`
			});
		}
		return {
			schema: HOST_DESCRIPTOR_SCHEMA,
			form: rawOverride,
			product,
			vendor,
			kernel: { version: null, source: null },
			shell: null,
			profile: { name: null, dir: null, locked: false },
			readOnly: product === "unknown",
			evidence,
			warnings,
			detectedAt
		};
	}

	// ── ② 实测：probeEnv（抛错按最保守口径兜底，不崩） ──────────────────────
	let probed = null;
	let probeFailure = null;
	try {
		probed = probe({ env, fsx: f, homeDir, platform });
	} catch (error) {
		probeFailure = error instanceof Error ? error.message : String(error);
	}
	if (probeFailure === null && !isPlainObject(probed)) probeFailure = `探测函数返回值不是对象（实测 ${typeof probed}）`;
	const probeResult = isPlainObject(probed) ? probed : null;
	if (probeFailure !== null) {
		warnings.push({
			code: "probe-failed",
			message: `环境探测失败，已按最保守口径继续（不把未知当 web，也不当 desktop）：${probeFailure}`
		});
	}

	const baseHome = resolveDshHome({ env, homeDir });
	const dshHome = firstString(probeResult?.dshHome) ?? baseHome;
	const probeKind = firstString(probeResult?.kind) ?? "unknown";
	const officialProfile = isPlainObject(probeResult?.desktopProfile) ? probeResult.desktopProfile : null;
	const desktopInitialized = officialProfile?.initialized === true;
	const desktopLocked = officialProfile?.locked === true;
	const officialDesktop = probeResult !== null && probeKind === "desktop";
	const community = communityClientSignals({ env, fsx: f, homeDir, platform, execPath });

	// probe 与官方桌面独占 profile 的证据（命中与未命中都记）
	if (probeResult !== null) {
		evidence.push({
			signal: "probeEnv",
			matched: probeKind === "desktop" || probeKind === "web",
			message:
				`probeEnv 判定 kind=${probeKind}：${firstString(probeResult.reason) ?? "探测未给出可读理由"}` +
				(probeKind === "unknown" || (probeKind !== "desktop" && probeKind !== "web")
					? "（未识别形态按 unknown 处理，不启用任何桌面专属行为）"
					: "。")
		});
		evidence.push({
			signal: "profiles/desktop",
			matched: desktopInitialized,
			message: desktopInitialized
				? `profiles/desktop 已初始化（package.json=${officialProfile?.hasPackageJson === true ? "有" : "无"}，lock=${desktopLocked ? "有" : "无"}）：存在官方桌面版独占 profile。`
				: `profiles/desktop 不存在或未初始化（${firstString(officialProfile?.dir) ?? "路径未知"}；缺 package.json 与 lock）：不按官方桌面版处理。`
		});
		evidence.push({
			signal: "profiles/desktop/lock",
			matched: desktopLocked,
			message: desktopLocked
				? `profiles/desktop/lock 存在：官方桌面版单实例锁在位（内容前 60 字符：${firstString(probeResult.desktopLockText)?.slice(0, 60) ?? "未读到"}）。`
				: "profiles/desktop/lock 不存在：没有官方桌面版单实例锁。"
		});
	} else {
		evidence.push({
			signal: "probeEnv",
			matched: false,
			message: `probeEnv 不可用：${probeFailure ?? "未提供可调用的探测函数"}；无法核实宿主形态，按最保守口径处理（不猜 web / desktop）。`
		});
		evidence.push({ signal: "profiles/desktop", matched: false, message: "未执行探测：无法核实 profiles/desktop 是否存在 / 已初始化。" });
		evidence.push({ signal: "profiles/desktop/lock", matched: false, message: "未执行探测：无法核实 profiles/desktop/lock 是否存在。" });
	}

	// ── ③ 官方桌面（优先级最高：只有 product=desktop-official 才允许 form=desktop） ──
	if (officialDesktop) {
		const runtime = readDesktopRuntime({ fsx: f, dshHome, homeDir, env, resourcesDirs: Array.isArray(opts.resourcesDirs) ? opts.resourcesDirs : [] });
		evidence.push(...runtime.evidence);
		evidence.push(...community.evidence);
		if (runtime.info === null) {
			warnings.push({
				code: "shell-version-unavailable",
				message: `已判定桌面宿主，但读不到桌面壳版本（安装目录 resources 的 desktop-runtime.json，或 profile 内的旧格式）：shell 置 null，不编造版本号；若桌面版首次启动尚未生成该文件，重启一次后再试。`
			});
		}
		if (community.detected) {
			const hits = community.evidence.filter((entry) => entry.matched).map((entry) => entry.signal);
			evidence.push({
				signal: "community-detection",
				matched: false,
				message: `社区客户端信号命中 ${hits.length} 项（${hits.join("、")}），但官方桌面形态优先级更高：这些信号只记录、不采用（官方优先，避免把官方桌面降级成只读社区客户端）。`
			});
		}
		const packagedKernel = firstString(runtime.info?.kernelVersion);
		if (packagedKernel !== null) {
			evidence.push({
				signal: "hostVersion",
				matched: true,
				message: `内核版本 ${packagedKernel} 来自 ${runtime.info?.file ?? runtime.file} 的 release.dshVersion；这是宿主自带运行时的事实，不用本机 web profile 的依赖树兜底。`
			});
		}
		return {
			schema: HOST_DESCRIPTOR_SCHEMA,
			form: "desktop",
			product: "desktop-official",
			vendor: "deepseek",
			kernel: packagedKernel !== null ? { version: packagedKernel, source: "desktop-runtime.json" } : recordKernel(probeResult, evidence, { resolveBase, fsx: f }),
			shell: runtime.info === null ? null : { version: runtime.info.version, name: "DeepSeek Harness Desktop", source: runtime.info.source },
			profile: profileOf(probeResult),
			readOnly: false,
			evidence,
			warnings,
			detectedAt
		};
	}

	// ── ④ 社区客户端（只读识别：form 恒为 unknown，绝不启用桌面专属行为） ──────────
	if (community.detected) {
		const hits = community.evidence.filter((entry) => entry.matched).map((entry) => entry.signal);
		evidence.push(...community.evidence);
		evidence.push({
			signal: "community-decision",
			matched: true,
			message: `按社区客户端（anywhere-labs dsh-desktop）只读识别处理：form 保持 unknown（绝不启用桌面专属行为）、不读取也不写入其 profile、不启停其进程。命中信号：${hits.join("、")}。`
		});
		evidence.push({
			signal: "hostVersion",
			matched: false,
			message: "社区客户端的内核 / 壳版本不从官方 desktop profile 或 npm 全局 dsh 推断（那是另一个产品的产物）：kernel.version 与 shell 置空，不猜。"
		});
		warnings.push({ code: COMMUNITY_WARNING_CODE, message: COMMUNITY_WARNING_MESSAGE });
		return {
			schema: HOST_DESCRIPTOR_SCHEMA,
			form: "unknown",
			product: "desktop-community",
			vendor: "anywhere-labs",
			kernel: { version: null, source: null },
			shell: null,
			profile: { name: null, dir: null, locked: false },
			readOnly: true,
			evidence,
			warnings,
			detectedAt
		};
	}

	// ── ⑤ 网页版 ───────────────────────────────────────────────────────────
	if (probeResult !== null && probeKind === "web") {
		evidence.push(...community.evidence);
		return {
			schema: HOST_DESCRIPTOR_SCHEMA,
			form: "web",
			product: "web",
			vendor: "deepseek",
			kernel: recordKernel(probeResult, evidence, { resolveBase, fsx: f }),
			shell: null,
			profile: profileOf(probeResult),
			readOnly: false,
			evidence,
			warnings,
			detectedAt
		};
	}

	// ── ⑥ 其余一律 unknown（绝不回落 desktop） ────────────────────────────────
	evidence.push(...community.evidence);
	if (probeFailure === null) {
		warnings.push({
			code: "host-form-unknown",
			message: `宿主形态未识别（probeEnv kind=${probeKind}）：${firstString(probeResult?.reason) ?? "探测未给出可读理由"}；按 unknown 处理，不启用任何桌面专属行为，也不会回落到 desktop。`
		});
	}
	return {
		schema: HOST_DESCRIPTOR_SCHEMA,
		form: "unknown",
		product: "unknown",
		vendor: "unknown",
		kernel: recordKernel(probeResult, evidence, { resolveBase, fsx: f }),
		shell: null,
		profile: profileOf(probeResult),
		readOnly: true,
		evidence,
		warnings,
		detectedAt
	};
}

/**
 * 一行中文摘要（给 doctor / CLI 直接用）。
 * 空版本一律显示「未知」而不是 null；桌面壳为 null 时说明「无桌面壳证据」，不假装有壳。
 * @param {object|null|undefined} descriptor
 * @returns {string}
 */
export function formatHostLine(descriptor) {
	if (!isPlainObject(descriptor)) {
		return "宿主：未识别宿主（unknown）· 形态 unknown · 内核 未知 · 桌面壳 未知（无桌面壳证据）· 只读识别（不接管）· descriptor 缺失或非法，不做任何猜测";
	}
	const product = HOST_PRODUCTS.includes(descriptor.product) ? descriptor.product : "unknown";
	const label = PRODUCT_LABELS[product];
	const form = HOST_FORMS.includes(descriptor.form) ? descriptor.form : "unknown";
	const kernelVersion = firstString(descriptor.kernel?.version) ?? "未知";
	const kernelSource = firstString(descriptor.kernel?.source);
	const kernelPart = kernelSource === null ? kernelVersion : `${kernelVersion}（${kernelSource}）`;
	const shell = isPlainObject(descriptor.shell) ? descriptor.shell : null;
	const shellVersion = firstString(shell?.version) ?? "未知";
	const shellName = firstString(shell?.name);
	const shellPart = shell === null ? `${shellVersion}（无桌面壳证据）` : `${shellVersion}${shellName === null ? "" : `（${shellName}）`}`;
	const mode = descriptor.readOnly === true ? "只读识别（不接管）" : "可写（drydock 负责）";
	const warningCount = Array.isArray(descriptor.warnings) ? descriptor.warnings.length : 0;
	const warningPart = warningCount > 0 ? ` · ${warningCount} 条警告` : "";
	return `宿主：${label}（${product}）· 形态 ${form} · 内核 ${kernelPart} · 桌面壳 ${shellPart} · ${mode}${warningPart}`;
}
