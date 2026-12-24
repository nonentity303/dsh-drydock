import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseDocument, isSeq, isMap } from "yaml";
import { npmGlobalRootsFor } from "./platform.js";
import { desktopRuntimeInfo } from "./host-descriptor.mjs";
// 1.3.0 B1：桌面 resources 的 bundle 扫描抽到 lib/bundle-scan.mjs（host 与 preflight 共用，避免两份判定漂移）；
// 这里 re-export 保持既有调用方（test-preflight-desktop 等）的导入路径不变。
import {
	BUNDLE_MANIFEST_MAX_BYTES,
	desktopBundleCandidates,
	isResolvableBundleManifest,
	resolveBundleFromDesktop
} from "./bundle-scan.mjs";
export { BUNDLE_MANIFEST_MAX_BYTES, desktopBundleCandidates, isResolvableBundleManifest, resolveBundleFromDesktop };

const PATCH_FILENAME = "cordis.patch.yml";
const OWNER_MARKER = "Managed by dsh-drydock. Remove this row to return control to higher-level configuration.";

/**
 * 验证 profile：检查 bundles 可解析性 + patch 可解析性
 * @param {string} profileDir - Profile 目录路径，如 C:\Users\<u>\.dsh\profiles\web
 * @returns {{ok: boolean, issues: Array<{name: string, reason: string}>}} 验证结果
 */
export function verifyProfile(profileDir) {
	const issues = [];
	const manifestPath = join(profileDir, "package.json");
	let manifest;
	
	try {
		manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	} catch (error) {
		return { 
			ok: false, 
			issues: [{ 
				name: "package.json", 
				reason: `无法解析: ${error instanceof Error ? error.message : String(error)}` 
			}] 
		};
	}
	
	const bundles = manifest?.dsh?.profile?.bundles ?? [];

	// 已被 patch 隔离（disabled: true）的 bundle 不算问题：loader 会跳过它们，引擎仍可启动
	const quarantined = new Set();
	const patchPath = join(profileDir, PATCH_FILENAME);
	if (existsSync(patchPath)) {
		try {
			const patchDoc = parseDocument(readFileSync(patchPath, "utf8"));
			const patchSeq = patchDoc.toJS?.();
			if (Array.isArray(patchSeq)) {
				for (const item of patchSeq) {
					if (item !== null && typeof item === "object" && item.disabled === true && typeof item.name === "string") {
						quarantined.add(item.name);
					}
				}
			}
		} catch { /* patch 解析失败由下方统一报告 */ }
	}

	for (const bundle of bundles) {
		if (quarantined.has(bundle)) continue;
		if (!resolveBundleExportsPatch(bundle, profileDir)) {
			issues.push({ 
				name: bundle, 
				reason: "bundle 不可解析（包未安装或未声明 dsh.bundle），引擎将无法启动。" 
			});
		}
	}
	
	if (existsSync(patchPath)) {
		const doc = parseDocument(readFileSync(patchPath, "utf8"));
		if (doc.errors.length > 0) {
			issues.push({ 
				name: PATCH_FILENAME, 
				reason: `YAML 解析失败: ${doc.errors.map((e) => e.message).join("; ")}` 
			});
		} else if (!Array.isArray(doc.toJS())) {
			issues.push({ 
				name: PATCH_FILENAME, 
				reason: "不是顶层数组（boot 会失败）。" 
			});
		}
	}
	
	return { ok: issues.length === 0, issues };
}

/**
 * 修复 profile：隔离坏 bundle 并修复损坏的 patch
 *
 * 1.2.0 A2（3081 `/preview` 演习模式）：新增 `dryRun` 分支 —— 只计算「如果真修会做什么」
 * 并在返回里给出 `plan`（动作序列），**任何 writeFileSync/renameSync 都不会执行**。
 * 默认 `dryRun=false`，既有调用方（3081 `/rescue`、3082 `/api/fix`）行为逐字节不变。
 *
 * 计划（plan）与执行共用同一份判定：因此「演习看到的动作」与「真修做的动作」不会漂移
 * （test-preview.mjs 用同一 profile 副本对比两次 plan 的 action 序列）。
 *
 * @param {string} profileDir - Profile 目录路径
 * @param {{dryRun?: boolean, now?: () => number}} [options]
 * @returns {{ok: boolean, dryRun: boolean, applied: boolean, quarantined: string[], plan: object[], message: string}}
 */
export function fixProfile(profileDir, { dryRun = false, now = () => Date.now() } = {}) {
	const actions = [];
	const plan = [];
	const quarantined = [];
	const manifestPath = join(profileDir, "package.json");
	let manifest;
	
	try {
		manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	} catch (error) {
		return { 
			ok: false, 
			dryRun,
			applied: false,
			quarantined,
			plan,
			message: `package.json 无法解析: ${error instanceof Error ? error.message : String(error)}` 
		};
	}
	
	const bundles = manifest?.dsh?.profile?.bundles ?? [];
	const broken = bundles.filter((bundle) => !resolveBundleExportsPatch(bundle, profileDir));

	// 隔离方式：往 cordis.patch.yml 写 {id, name, disabled: true}（带归属标记，可逆），
	// 不改动 package.json 的 bundles 列表（与插件管理器一贯的 patch 开关机制一致）。
	const patchPath = join(profileDir, PATCH_FILENAME);
	let patchDoc;
	let rebuiltPatch = false;
	let patchBackupPath = null;

	if (existsSync(patchPath)) {
		patchDoc = parseDocument(readFileSync(patchPath, "utf8"));
		if (patchDoc.errors.length > 0 || !isSeq(patchDoc.contents)) {
			patchBackupPath = `${patchPath}.rescue-bak-${now()}`;
			plan.push({ action: "backup-patch", file: PATCH_FILENAME, reason: "cordis.patch.yml 损坏，重建前备份" });
			patchDoc = parseDocument("[]\n");
			rebuiltPatch = true;
			actions.push(`cordis.patch.yml 损坏，已备份 ${patchBackupPath} 并重建`);
		}
	} else {
		patchDoc = parseDocument("[]\n");
	}
	const sequence = patchDoc.contents;

	if (broken.length > 0 && !rebuiltPatch && existsSync(patchPath)) {
		patchBackupPath = `${patchPath}.rescue-bak-${now()}`;
		plan.push({ action: "backup-patch", file: PATCH_FILENAME, reason: "隔离坏 bundle 前备份" });
		actions.push(`隔离前已备份 ${patchBackupPath}`);
	}
	for (const bundle of broken) {
		plan.push({ action: "quarantine-bundle", bundle });
		let existing = null;
		for (const item of sequence.items) {
			if (isMap(item) && item.get("name") === bundle) { existing = item; break; }
		}
		if (existing !== null) {
			existing.set("disabled", true);
		} else {
			const node = patchDoc.createNode({ id: bundle, name: bundle, disabled: true });
			node.commentBefore = OWNER_MARKER;
			sequence.add(node);
		}
		actions.push(`已隔离坏 bundle: ${bundle}`);
		quarantined.push(bundle);
	}
	if (broken.length > 0 || rebuiltPatch) {
		plan.push({ action: "write-patch", file: PATCH_FILENAME });
	}

	// A2：演习模式 —— 只返回计划，绝不落盘（plan 在写盘之前就全部算完）。
	if (dryRun) {
		return {
			ok: true,
			dryRun: true,
			applied: false,
			quarantined,
			plan,
			message: actions.length > 0
				? `演习模式：不会写入任何配置。将执行：${actions.join("；")}`
				: "演习模式：无需修复（只读检查通过，未写入任何配置）"
		};
	}

	if (patchBackupPath !== null) {
		writeFileSync(patchBackupPath, readFileSync(patchPath, "utf8"), "utf8");
	}
	if (broken.length > 0 || rebuiltPatch) {
		const serialized = String(patchDoc);
		const temporary = `${patchPath}.${process.pid}.${Date.now()}.tmp`;
		writeFileSync(temporary, serialized.endsWith("\n") ? serialized : `${serialized}\n`, "utf8");
		renameSync(temporary, patchPath);
	}
	
	return { 
		ok: true, 
		dryRun: false,
		applied: true,
		quarantined,
		plan,
		message: actions.length > 0 ? actions.join("；") : "无需修复" 
	};
}

/**
 * 运行期失败条目自动隔离（v0.8.1）：静态自检无法发现「能解析但启动即抛错」的
 * 插件（如插件与引擎版本不兼容，loader 报 failed to apply loader entry <id> (<name>)），
 * 从引擎启动日志提取失败条目并写入 patch 隔离行（disabled: true，带归属标记，可逆），
 * 下次启动时 loader 会跳过它们 —— 引擎即可恢复启动（替换/更新该插件后可手动移除隔离行）。
 * @param {string} profileDir - Profile 目录路径
 * @param {string} logText - 引擎启动日志文本
 * @returns {{isolated: string[], message: string}}
 */
export function isolateFailedEntries(profileDir, logText) {
	const seen = new Map();
	if (typeof logText === "string") {
		const re = /failed to apply loader entry ([^\s(]+) \(([^)]+)\)/g;
		let m;
		while ((m = re.exec(logText)) !== null) {
			const id = m[1];
			const name = m[2];
			if (name.startsWith("cordis:")) continue;
			seen.set(name, id);
		}
	}
	if (seen.size === 0) return { isolated: [], message: "日志中未识别到加载失败条目。" };

	const patchPath = join(profileDir, PATCH_FILENAME);
	let patchDoc;
	try {
		patchDoc = existsSync(patchPath) ? parseDocument(readFileSync(patchPath, "utf8")) : parseDocument("[]\n");
		if (patchDoc.errors.length > 0 || !isSeq(patchDoc.contents)) {
			const backup = `${patchPath}.rescue-bak-${Date.now()}`;
			if (existsSync(patchPath)) writeFileSync(backup, readFileSync(patchPath, "utf8"), "utf8");
			patchDoc = parseDocument("[]\n");
		}
	} catch {
		patchDoc = parseDocument("[]\n");
	}
	const sequence = patchDoc.contents;
	const isolated = [];
	for (const [name, id] of seen) {
		let existing = null;
		for (const item of sequence.items) {
			if (isMap(item) && item.get("name") === name) { existing = item; break; }
		}
		if (existing !== null) {
			if (existing.get("disabled") !== true) {
				existing.set("disabled", true);
				isolated.push(name);
			}
		} else {
			const node = patchDoc.createNode({ id, name, disabled: true });
			node.commentBefore = OWNER_MARKER;
			sequence.add(node);
			isolated.push(name);
		}
	}
	if (isolated.length === 0) return { isolated, message: "失败条目已在隔离状态。" };
	let backup = null;
	if (existsSync(patchPath)) {
		backup = `${patchPath}.rescue-bak-${Date.now()}`;
		writeFileSync(backup, readFileSync(patchPath, "utf8"), "utf8");
	}
	const serialized = String(patchDoc);
	const temporary = `${patchPath}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(temporary, serialized.endsWith("\n") ? serialized : `${serialized}\n`, "utf8");
	renameSync(temporary, patchPath);
	return { isolated, message: `已隔离运行期失败条目：${isolated.join(", ")}${backup ? `（备份 ${backup}）` : ""}` };
}

/**
 * 检查一个 bundle 是否可解析且声明 dsh.bundle
 * @param {string} bundle - Bundle 名称
 * @param {string} profileDir - Profile 目录路径
 * @returns {boolean} 是否可解析
 */
function resolveBundleExportsPatch(bundle, profileDir) {
	const rel = bundle.startsWith("@") ? bundle.split("/").slice(0, 2).join("/") : bundle.split("/")[0];
	const candidates = [];

	if (profileDir) candidates.push(join(profileDir, "node_modules", rel));

	// 全局 npm 根目录查找。
	//
	// 2026-12-03 修（CI 在 Linux 上必现 ERR_INVALID_ARG_TYPE）：旧代码写
	// `join(process.env.LOCALAPPDATA || process.env.APPDATA, "npm", "node_modules")`，
	// 在 Linux 上两个变量都不存在 → `join(undefined, …)` 直接抛错，**`.filter(Boolean)` 来不及生效**，
	// 整个 `verifyProfile` 崩掉（test-launcher 在 ubuntu 腿因此红）。现在复用 platform.js 里
	// 已被 test-bundle 钉死候选表顺序的 `npmGlobalRootsFor()`，Windows 的 LOCALAPPDATA 变体也只在该平台追加。
	const globalRoots = new Set(npmGlobalRootsFor(process.platform, process.env, homedir()));
	if (process.platform === "win32" && typeof process.env.LOCALAPPDATA === "string" && process.env.LOCALAPPDATA !== "") {
		globalRoots.add(join(process.env.LOCALAPPDATA, "npm", "node_modules"));
	}

	for (const npmRoot of globalRoots) {
		candidates.push(join(npmRoot, rel));
		candidates.push(join(npmRoot, "@deepseek-ai", "dsh", "node_modules", rel));
	}

	for (const dir of candidates) {
		try {
			const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
			if (isResolvableBundleManifest(manifest, bundle)) return true;
		} catch { /* continue */ }
	}

	// 桌面宿主 resources（loose / app.asar）追加在原有候选之后；
	// 无 resources 候选时这一步为空，web 行为与合并前完全一致。
	return resolveBundleFromDesktop(bundle);
}

/**
 * 宿主兼容门禁薄壳（T2，1.1.1）：组装「宿主事实 + 目标包清单」后交给 `lib/compat.mjs` 判定。
 *
 * 边界（刻意写死，避免这个薄壳悄悄改变既有自检行为）：
 *  - **不改** `verifyProfile` / `fixProfile` / `isolateFailedEntries` 的任何行为；下面两个 detect* 只被
 *    门禁使用，只在调用 `preflightHostGate` 时才跑（不扫盘库、不跑其它探测）。
 *  - 宿主形态按**引擎事实优先**、与 `lib/index.js` 的 `hostFormForSnapshot` 同源：`DSH_USER_AGENT_SUFFIX =
 *    dsh-profile/desktop` 或 profile 名为 `desktop` → desktop；其它非空 profile 名 → web；引擎没给 profile
 *    事实时才回落到 `<DSH_HOME>/.drydock/host-profile.json` 首启画像缓存，仍没有 → unknown（不猜 web）。
 *    `DSH_DRYDOCK_HOST` 覆盖不参与形态判定（它只服务诊断/画像，否则会与 snapshot.hostForm、patch 的
 *    profileContext 门控打架）。内核版本以 `@deepseek-ai/dsh-app-boot` 的 package.json 为准（宿主
 *    `evaluatePluginCompatibility` 用的就是它）；壳版本只在形态为 desktop 时复用 `lib/host-descriptor.mjs`
 *    的 asar 只读解析（`desktop-runtime.json` 的 `release.version`，失败为 null，不编造）。调用方也可以直接
 *    注入 `host` 跳过探测。
 *  - `lib/compat.mjs` 用**动态 import** 加载：它只在真的要判定时才进内存。
 *  - 门禁模块缺失/加载失败 → 按 **warn 放行** 返回 `code:"gate-unavailable"` 并说明原因：
 *    那属于打包事故，不能因此把用户的 preflight/安装路径堵死。
 *  - 本函数**不写审计**（只读判定）。确需留痕时由调用方拿 `audit.entry` 调 compat 的 `recordGateAudit`
 *    （默认落 `<DSH_HOME>/.drydock/compat-audit.jsonl`）。
 *
 * @param {{host?: object|null, target?: object|null, mode?: "install"|"update"|"repair"|"fix",
 *   table?: object|null, force?: boolean, now?: Date|null, peerInstalled?: Function|null, env?: object|null,
 *   dshHome?: string|null, profileDir?: string|null, profileName?: string|null}} [options]
 * @returns {Promise<object>} `lib/compat.mjs` 的 `evaluateHostGate` 结果（加载失败时为 warn 兜底结构）
 */
export async function preflightHostGate({
	host = null,
	target = null,
	mode = "install",
	table = null,
	force,
	now = null,
	peerInstalled = null,
	env = process.env,
	dshHome = null,
	profileDir = null,
	profileName = null
} = {}) {
	let compat;
	try {
		compat = await import("./compat.mjs");
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		return {
			verdict: "warn",
			allowed: true,
			forceRequired: false,
			forced: false,
			code: "gate-unavailable",
			ruleId: null,
			reasons: [{ code: "gate-unavailable", severity: "warn", message: `兼容门禁模块（lib/compat.mjs）加载失败：${reason}；本次按放行处理，请检查包内 lib/compat.mjs 与 compat/reviewed-hosts.json 是否齐全。` }],
			host: host === null ? { form: "unknown", kernel: { version: null }, shell: null } : host,
			target,
			evaluatedAt: new Date().toISOString(),
			audit: { shouldRecord: false, entry: null }
		};
	}
	return compat.evaluateHostGate({
		host: host ?? assembleHostFacts({ env, dshHome, profileDir, profileName }),
		target,
		mode,
		table: table ?? void 0,
		force: force === void 0 ? void 0 : force === true,
		now: now === null ? new Date() : now,
		peerInstalled: typeof peerInstalled === "function" ? peerInstalled : void 0,
		env: env === null ? void 0 : env
	});
}

/** `DSH_HOME` 口径（与宿主一致）：非空 `$DSH_HOME` > `~/.dsh`。 */
function resolveHomeForGate({ env, dshHome }) {
	if (typeof dshHome === "string" && dshHome.trim() !== "") return dshHome.trim();
	const raw = typeof env?.DSH_HOME === "string" ? env.DSH_HOME.trim() : "";
	return raw !== "" ? raw : join(homedir(), ".dsh");
}

/** 解析某包 package.json 的绝对路径（Node ≥22.14 用官方 findPackageJSON，旧版退回 createRequire）。 */
function resolveManifestPath(spec, fromDirectory) {
	for (const base of [import.meta.url, fromDirectory]) {
		if (typeof base !== "string" || base === "") continue;
		try {
			const found = nodeModule.findPackageJSON(spec, base);
			if (typeof found === "string") return found;
		} catch { /* 换下一种解析方式 */ }
		try {
			return nodeModule.createRequire(base.startsWith("file:") ? base : join(base, "noop.js")).resolve(`${spec}/package.json`);
		} catch { /* 换下一个基点 */ }
	}
	return null;
}

/**
 * 宿主内核版本：`@deepseek-ai/dsh-app-boot` 的 package.json（宿主 evaluatePluginCompatibility 同源）。
 * 1.1.6 起导出：update-gate（registry 目标版本范围校验）与宿主门禁必须用**同一个**内核版本判定，
 * 否则两处结论会打架。
 */
export function detectHostKernelVersion(fromDirectory) {
	for (const spec of ["@deepseek-ai/dsh-app-boot", "@deepseek-ai/dsh"]) {
		try {
			const file = resolveManifestPath(spec, fromDirectory);
			const manifest = file === null ? null : JSON.parse(readFileSync(file, "utf8"));
			if (manifest?.name === spec && typeof manifest.version === "string" && manifest.version.trim() !== "") return { version: manifest.version.trim(), source: spec };
		} catch { /* 下一个候选 */ }
	}
	return { version: null, source: null };
}

/**
 * 宿主形态（轻量不扫盘）：引擎事实优先，与 `lib/index.js` 的 `hostFormForSnapshot` 同源。
 * 只有官方桌面独占的 `desktop` profile（或引擎明确给了 desktop suffix）算 desktop；其它 profile 一律 web
 * —— 不拿机器级画像覆盖同机另一个 profile。读不到 profile 名时才回落首启画像缓存，仍没有 → unknown。
 * 不读 `DSH_DRYDOCK_HOST` 覆盖（覆盖只服务诊断/画像，不能改门禁形态）。
 */
function detectHostForm(dshHome, profileName, env) {
	const FORMS = new Set(["web", "desktop", "unknown"]);
	const read = (key) => (typeof env?.[key] === "string" ? env[key].trim() : "");
	const suffix = read("DSH_USER_AGENT_SUFFIX");
	if (suffix === "dsh-profile/desktop") return { form: "desktop", source: "engine:DSH_USER_AGENT_SUFFIX" };
	const profile = typeof profileName === "string" ? profileName.trim().toLowerCase() : "";
	if (profile === "desktop") return { form: "desktop", source: "engine:profile-name" };
	if (profile !== "") return { form: "web", source: "engine:profile-name" };
	try {
		const cached = JSON.parse(readFileSync(join(dshHome, ".drydock", "host-profile.json"), "utf8"));
		if (FORMS.has(cached?.form)) return { form: cached.form, source: "host-profile.json" };
	} catch { /* 没有画像就是 unknown（不猜 web） */ }
	return { form: "unknown", source: "fallback-unknown" };
}

/**
 * 桌面壳版本：复用 `lib/host-descriptor.mjs` 的 asar 只读解析（`desktop-runtime.json` 的 `release.version`，
 * 兼容旧格式 `release` / `appVersion`；**不是** Electron 版本）。读不到返回 null —— 不编版本，桌面规则
 * 因此不会误放行。
 */
function detectDesktopShellVersion(dshHome, env) {
	try {
		const info = desktopRuntimeInfo({ dshHome, env });
		const version = info?.release ?? info?.appVersion ?? null;
		if (typeof version !== "string" || version.trim() === "") return null;
		return { version: version.trim(), source: info.source };
	} catch {
		return null;
	}
}

/** 组装门禁要的宿主事实（形态 / 内核版本 / 壳版本；壳版本只在 desktop 形态读取，失败为 null）。 */
function assembleHostFacts({ env = process.env, dshHome = null, profileDir = null, profileName = null } = {}) {
	const home = resolveHomeForGate({ env, dshHome });
	const form = detectHostForm(home, typeof profileName === "string" ? profileName : "", env);
	const kernel = detectHostKernelVersion(typeof profileDir === "string" && profileDir !== "" ? profileDir : process.cwd());
	const shell = form.form === "desktop" ? detectDesktopShellVersion(home, env) : null;
	return { form: form.form, kernel: { version: kernel.version }, shell, source: `${form.source}/${kernel.source ?? "kernel-missing"}` };
}