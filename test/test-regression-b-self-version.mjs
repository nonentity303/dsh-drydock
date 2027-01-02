#!/usr/bin/env node
/**
 * test-regression-b-self-version.mjs — 1.3.2 B（P1）：管理器自身版本必须只有一个权威来源。
 *
 * 背景（2027-01-01 隔离 Web 验收）：profile 里实际安装 dsh-drydock@1.3.2（engines 含
 * `>=0.3.0-rc.1 <0.4.0-0`），宿主 0.3.0-rc.5；但刷新后「管理器自身」显示 1.1.7-desktop.1，
 * 「预演当前版本」也用 dsh-drydock@1.1.7-desktop.1 的旧 engines 被拦下。
 *
 * 根因：`selfInstalledVersion()` → `packageInfoOf(SELF_MODULE, baseUrl)` 在 DSH 0.3 运行时解析到
 * 引擎根目录遗留的旧清单（顶层 package.json，name=dsh-drydock，1.1.7-desktop.1），并进入
 * 进程内 PACKAGE_CACHE —— 所以清缓存没用；普通离线 Node 直接调用 findPackageJSON 并不复现
 * 该解析结果（线下实测返回的是 profile 的 1.3.2），因此本回归用「覆盖生产解析器 resolve」
 * 注入主线在真实 DSH 插桩观测到的返回值，而不是假装 Node 线下能复现。
 *
 * 钉住的契约：
 *   A. 解析器返回旧清单（并进入 PACKAGE_CACHE）时，selfInstalledVersion() 仍取当前模块的
 *      package.json（1.3.2），连续两次、清缓存后都不变；
 *   B. selfUpdateStatus() 两次 + 清缓存后 currentVersion 都是 1.3.2；
 *   C. 两个投影（selfUpdateProject / selfUpdateProjectStatus）也不回落到旧值；
 *   D. selfUpdateTest 默认目标 = dsh-drydock@1.3.2（用 1.3.2 的新 engines 过前置）；
 *   E. 同一 gate 对 1.3.2 不拒绝，对显式 dsh-drydock@1.1.7-desktop.1 仍按旧范围拒绝。
 *
 * 夹具用真实模块：把当前 package.json + lib/ 拷进临时 profile 的 node_modules/dsh-drydock，
 * 动态 import 该副本；宿主内核用 profile 里假的 @deepseek-ai/dsh-app-boot@0.3.0-rc.5，
 * registry 用注入的 globalThis.fetch（不联网）。engine root 的 package.json 是旧清单副本。
 *
 * 用法：node test/test-regression-b-self-version.mjs
 * 红证：DRYDOCK_B_TEST_SOURCE=<修复前的 dsh-drydock 包目录> node test/test-regression-b-self-version.mjs
 * 退出码：0 = 全绿；1 = 有 FAIL。
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SOURCE_ROOT = (process.env.DRYDOCK_B_TEST_SOURCE ?? "").trim() !== "" ? resolvePath(process.env.DRYDOCK_B_TEST_SOURCE.trim()) : REPO_ROOT;

const NEW_VERSION = "1.3.2";
const OLD_VERSION = "1.1.7-desktop.1";
const KERNEL = "0.3.0-rc.5";
const OLD_DSH_RANGE = ">=0.1.7-rc.2 <0.3.0-0";

const failures = [];
let checks = 0;
const ok = (cond, label, detail = "") => {
	checks += 1;
	if (cond) console.log(`[OK  ] ${label}`);
	else {
		failures.push(label);
		console.error(`[FAIL] ${label}${detail !== "" ? ` — ${detail}` : ""}`);
	}
};

let ROOT = null;
const savedHome = process.env.DSH_HOME;
const savedSelfTestSpec = process.env.DSH_DRYDOCK_SELFTEST_SPEC;
let realResolve = null;
let resolver = null;
let realFetch = null;

try {
	const sourceManifest = JSON.parse(readFileSync(join(SOURCE_ROOT, "package.json"), "utf8"));
	if (sourceManifest.name !== "dsh-drydock" || sourceManifest.version !== NEW_VERSION) {
		throw new Error(`测试源包必须是 dsh-drydock@${NEW_VERSION}（当前 ${sourceManifest.name}@${sourceManifest.version}，SOURCE_ROOT=${SOURCE_ROOT}）`);
	}

	// ── 夹具：engine root（遗留旧清单） / home（DSH_HOME） / profiles/web ──────────────
	ROOT = mkdtempSync(join(realpathSync.native(tmpdir()), "drydock-b-self-version-"));
	const HOME = join(ROOT, "home");
	const PROFILE = join(HOME, "profiles", "web");
	const PKG_DIR = join(PROFILE, "node_modules", "dsh-drydock");
	mkdirSync(join(PROFILE, "node_modules"), { recursive: true });
	mkdirSync(join(HOME, ".drydock"), { recursive: true });

	// 引擎根遗留的旧 dsh-drydock 清单（实测文件：E:\harness\.dsh-test-engine\package.json，8216 B）。
	const OLD_MANIFEST = {
		name: "dsh-drydock",
		version: OLD_VERSION,
		engines: { node: ">=22.12.0", dsh: OLD_DSH_RANGE },
		peerDependencies: { "@deepseek-ai/dsh-home-paths": OLD_DSH_RANGE, "@deepseek-ai/dsh-typert-protocol": OLD_DSH_RANGE },
		exports: { ".": { default: "./lib/index.js" }, "./package.json": "./package.json" }
	};
	writeFileSync(join(ROOT, "package.json"), JSON.stringify(OLD_MANIFEST, null, 2) + "\n", "utf8");
	writeFileSync(join(HOME, ".drydock", "host-profile.json"), JSON.stringify({ form: "web" }), "utf8");

	// profile 清单：dsh-drydock 是依赖 + bundle。
	writeFileSync(
		join(PROFILE, "package.json"),
		JSON.stringify(
			{
				name: "dsh-profile-web",
				private: true,
				dependencies: { "dsh-drydock": "file:./dsh-drydock" },
				dsh: { profile: { bundles: ["dsh-drydock"] } }
			},
			null,
			2
		) + "\n",
		"utf8"
	);

	// 当前（修复后）真实模块副本：package.json 1.3.2 + lib/。
	mkdirSync(PKG_DIR, { recursive: true });
	cpSync(join(SOURCE_ROOT, "lib"), join(PKG_DIR, "lib"), { recursive: true });
	cpSync(join(SOURCE_ROOT, "package.json"), join(PKG_DIR, "package.json"));
	// 副本在 tmp 下没有自己的 node_modules；依赖（zod/yaml/@deepseek-ai/dsh-typert-protocol…）借仓库的。
	if (existsSync(join(REPO_ROOT, "node_modules"))) {
		try {
			symlinkSync(join(REPO_ROOT, "node_modules"), join(PKG_DIR, "node_modules"), "junction");
		} catch {
			/* 无 junction 权限时依赖已从上级解析也够；解析失败会由下面的断言暴露 */
		}
	}
	// 宿主内核 0.3.0-rc.5（离线）：detectHostKernelVersion(fromDirectory=profileDir) 从 profile 的
	// node_modules 找到它（@deepseek-ai/dsh-app-boot 的 package.json 就是宿主判据）。
	const APP_BOOT_DIR = join(PROFILE, "node_modules", "@deepseek-ai", "dsh-app-boot");
	mkdirSync(APP_BOOT_DIR, { recursive: true });
	writeFileSync(join(APP_BOOT_DIR, "package.json"), JSON.stringify({ name: "@deepseek-ai/dsh-app-boot", version: KERNEL }), "utf8");
	// 官方宿主安装锚点（profileContext.installAnchor）＝ 可信宿主证据：真实环境是 AppData 里
	// @deepseek-ai/dsh 的 package.json，这里用临时 host-install/package.json 代替（name + 合法版本）。
	mkdirSync(join(ROOT, "host-install"), { recursive: true });
	writeFileSync(join(ROOT, "host-install", "package.json"), JSON.stringify({ name: "@deepseek-ai/dsh", version: KERNEL }), "utf8");

	process.env.DSH_HOME = HOME;
	delete process.env.DSH_DRYDOCK_SELFTEST_SPEC;

	const mod = await import(pathToFileURL(join(PKG_DIR, "lib", "index.js")).href);
	const { PluginManagerPro, __internals } = mod;

	function makeCtx(profileDir) {
		const baseUrl = baseUrlOf(profileDir);
		const ctx = {
			loader: { ctx: { baseUrl }, entries: () => [], resolve: () => undefined },
			on: () => {},
			inject: (services, okCb, failCb) => {
				if (typeof failCb === "function") failCb();
			},
			logger: { info: () => {} },
			reflect: { provide: () => {} }
		};
		// 与真实 profileContext 同形（dd13 写前能力门禁依赖它做可信宿主探测）。
		ctx.profileContext = {
			name: "web",
			dir: profileDir,
			home: HOME,
			installAnchor: join(ROOT, "host-install", "package.json"),
			startedBundles: ["dsh-drydock"],
			patchPath: join(profileDir, "cordis.patch.yml")
		};
		ctx.get = (key) => (key === "profileContext" ? ctx.profileContext : undefined);
		return ctx;
	}
	function baseUrlOf(dir) {
		const href = pathToFileURL(dir).href;
		return href.endsWith("/") ? href : href + "/";
	}

	const svc = new PluginManagerPro(makeCtx(PROFILE), { protectedEntries: [], settleTimeoutMs: 50 });

	// ── 0. 解析器注入：让 packageInfoOf 走 DSH 运行时实测的那条错路 → 旧清单 ────────────
	resolver = __internals.packageJsonResolver;
	realResolve = resolver.resolve.bind(resolver);
	let injectedHits = 0;
	resolver.resolve = (spec, base) => {
		if (spec === "dsh-drydock") {
			injectedHits += 1;
			return join(ROOT, "package.json");
		}
		return realResolve(spec, base);
	};

	// 软证据：普通 Node 在 baseUrl 带斜杠时并不返回旧清单（所以线下裸 Node 复现不了）；
	// baseUrl 去斜杠时才会沿包作用域冒泡到引擎根旧清单 —— 作为「这份旧清单确实会被 findPackageJSON 选中」的旁证。
	if (typeof nodeModule.findPackageJSON === "function") {
		const withSlash = nodeModule.findPackageJSON("dsh-drydock", pathToFileURL(PROFILE).href + "/");
		ok(resolvePath(withSlash) === resolvePath(join(PKG_DIR, "package.json")), "对照：普通 Node + 带斜杠 baseUrl 解析到 profile 的 1.3.2（线下不复现）", String(withSlash));
		let noSlash = null;
		try {
			noSlash = nodeModule.findPackageJSON("dsh-drydock", pathToFileURL(PROFILE).href);
		} catch {
			/* ignore */
		}
		ok(typeof noSlash === "string" && resolvePath(String(noSlash).replace(/^\\\\\?\\/, "")) === resolvePath(join(ROOT, "package.json")), "旁证：无斜杠 baseUrl 会冒泡选中 engine root 的旧 dsh-drydock 清单（1.1.7-desktop.1）", String(noSlash));
	}

	console.log("== A. selfInstalledVersion：解析器/缓存给旧值，自身版本仍是 1.3.2 ==");
	__internals.resetPackageCache();
	const oldInfo = __internals.packageInfoOf("dsh-drydock", svc.baseUrl);
	ok(oldInfo.installedVersion === OLD_VERSION, "注入后 packageInfoOf 真返回旧 1.1.7-desktop.1（复现旧元数据来源；普通插件解析器语义未改）", JSON.stringify(oldInfo));
	ok(svc.selfInstalledVersion() === NEW_VERSION, `selfInstalledVersion() === ${NEW_VERSION}（不跟 packageInfoOf 旧值走）`, String(svc.selfInstalledVersion()));
	ok(svc.selfInstalledVersion() === NEW_VERSION, "连续第二次调用仍为 1.3.2");
	__internals.resetPackageCache();
	const oldAgain = __internals.packageInfoOf("dsh-drydock", svc.baseUrl);
	ok(oldAgain.installedVersion === OLD_VERSION, "清 PACKAGE_CACHE 后 packageInfoOf 又读到旧值（证明「清缓存」不是修法）", JSON.stringify(oldAgain));
	ok(svc.selfInstalledVersion() === NEW_VERSION, "清缓存后 selfInstalledVersion 仍为 1.3.2");
	ok(injectedHits > 0, "注入的旧解析路径确实被走到过（不是假注入）");

	console.log("== B. selfUpdateStatus：两次 + 清缓存后 currentVersion 一致 ==");
	const s1 = await svc.selfUpdateStatus();
	ok(s1?.ok === true && s1?.currentVersion === NEW_VERSION, `selfUpdateStatus #1 currentVersion === ${NEW_VERSION}`, `ok=${s1?.ok} current=${s1?.currentVersion} msg=${s1?.message}`);
	const s2 = await svc.selfUpdateStatus();
	ok(s2?.currentVersion === NEW_VERSION, `selfUpdateStatus #2 currentVersion === ${NEW_VERSION}（不漂移）`, String(s2?.currentVersion));
	__internals.resetPackageCache();
	const s3 = await svc.selfUpdateStatus();
	ok(s3?.currentVersion === NEW_VERSION, `清 PACKAGE_CACHE 后 selfUpdateStatus 仍 === ${NEW_VERSION}`, String(s3?.currentVersion));

	console.log("== C. 两个投影也不回落旧值（CLI 失败缺字段 / CLI JSON 旧值 / 进程内 status 旧值）==");
	const pFail = svc.selfUpdateProject({ ok: false, code: 1, stderr: "boom", json: null });
	ok(pFail.currentVersion === NEW_VERSION, `selfUpdateProject（CLI 失败、无 json）currentVersion === ${NEW_VERSION}`, String(pFail.currentVersion));
	const pStale = svc.selfUpdateProject({ ok: true, json: { currentVersion: OLD_VERSION, channel: "latest", form: "web", canApply: true, state: null, prompt: "" } });
	ok(pStale.currentVersion === NEW_VERSION, `selfUpdateProject 不采信 json 里的旧 ${OLD_VERSION} → ${NEW_VERSION}`, String(pStale.currentVersion));
	const psStale = svc.selfUpdateProjectStatus({ currentVersion: OLD_VERSION, channel: "latest", form: "web", canApply: true, state: null, prompt: "" });
	ok(psStale.currentVersion === NEW_VERSION, `selfUpdateProjectStatus 不采信 status 里的旧 ${OLD_VERSION} → ${NEW_VERSION}`, String(psStale.currentVersion));

	console.log("== D. selfUpdateTest 默认目标 = dsh-drydock@1.3.2（截获前置 pairs）==");
	let capturedPairs = null;
	svc.shadowPreflightRefusals = async (pairs) => {
		capturedPairs = pairs;
		return { refusals: [{ code: "test-stop", message: "TEST-STOP：默认目标已捕获，不进入隔离安装" }], warnings: [] };
	};
	const rDefault = await svc.selfUpdateTest();
	ok(
		Array.isArray(capturedPairs) && capturedPairs.length === 1 && capturedPairs[0].name === "dsh-drydock" && capturedPairs[0].version === NEW_VERSION,
		`selfUpdateTest 默认目标 pairs = dsh-drydock@${NEW_VERSION}（不是旧 ${OLD_VERSION}）`,
		JSON.stringify(capturedPairs)
	);
	ok(rDefault?.spec === `dsh-drydock@${NEW_VERSION}`, `selfUpdateTest 投影 spec === dsh-drydock@${NEW_VERSION}`, String(rDefault?.spec));
	ok(rDefault?.state === "fail" && /TEST-STOP/.test(String(rDefault?.reason ?? "")), "前置拒绝 → state=fail（未启动隔离安装）", String(rDefault?.reason).slice(0, 120));
	delete svc.shadowPreflightRefusals;

	console.log("== E. 真实 update-gate（离线 fetch）：1.3.2 通过新范围，显式 1.1.7-desktop.1 仍被旧范围拒 ==");
	const preflight = await import(pathToFileURL(join(PKG_DIR, "lib", "preflight.mjs")).href);
	const kernel = preflight.detectHostKernelVersion(PROFILE);
	ok(kernel?.version === KERNEL, `夹具宿主内核探测 === ${KERNEL}（离线；不依赖本机真实宿主）`, JSON.stringify(kernel));

	const gateCalls = [];
	realFetch = globalThis.fetch;
	globalThis.fetch = async (url) => {
		const u = String(url);
		gateCalls.push(u);
		let body = null;
		if (u === `https://registry.npmjs.org/dsh-drydock/${encodeURIComponent(NEW_VERSION)}`) body = sourceManifest;
		else if (u === `https://registry.npmjs.org/dsh-drydock/${encodeURIComponent(OLD_VERSION)}`) body = OLD_MANIFEST;
		if (body === null) return { status: 404, ok: false, text: async () => JSON.stringify({ error: "not found" }) };
		return { status: 200, ok: true, text: async () => JSON.stringify(body), json: async () => body };
	};

	const newGate = await svc.shadowPreflightRefusals([{ name: "dsh-drydock", version: NEW_VERSION }]);
	ok((newGate?.refusals ?? []).length === 0, `${NEW_VERSION} 的 engines/peer 对宿主 ${KERNEL} 通过（不被旧范围拒绝）`, JSON.stringify(newGate?.refusals));
	const oldGate = await svc.shadowPreflightRefusals([{ name: "dsh-drydock", version: OLD_VERSION }]);
	ok(
		(oldGate?.refusals ?? []).length > 0 && oldGate.refusals.some((refusal) => /engines\.dsh/.test(String(refusal.message))),
		`显式 ${OLD_VERSION} 仍按旧 engines 范围被拒`,
		JSON.stringify(oldGate?.refusals ?? []).slice(0, 400)
	);
	const rExplicit = await svc.selfUpdateTest({ spec: `dsh-drydock@${OLD_VERSION}` });
	ok(rExplicit?.spec === `dsh-drydock@${OLD_VERSION}`, "显式旧 spec 原样作为预演目标（不被当前版本覆盖）", String(rExplicit?.spec));
	ok(
		rExplicit?.state === "fail" && rExplicit?.ok === false && /版本范围不匹配/.test(String(rExplicit?.reason ?? "")) && String(rExplicit?.reason ?? "").includes(OLD_VERSION),
		`显式 ${OLD_VERSION} 在预演前被旧范围拦下（fail，未进隔离安装）`,
		String(rExplicit?.reason ?? "").slice(0, 200)
	);
	ok(gateCalls.length > 0 && gateCalls.every((url) => url.includes("dsh-drydock") && url.startsWith("https://registry.npmjs.org/")), `gate 只经由注入 fetch（未联网）；调用 ${gateCalls.length} 次`, JSON.stringify(gateCalls));
	globalThis.fetch = realFetch;
	realFetch = null;
} catch (error) {
	failures.push(`未捕获异常：${error?.stack ?? error}`);
	console.error(failures[failures.length - 1]);
} finally {
	// 还原全局环境（无论断言成败）
	if (resolver !== null && realResolve !== null) resolver.resolve = realResolve;
	if (realFetch !== null) globalThis.fetch = realFetch;
	if (savedHome === undefined) delete process.env.DSH_HOME;
	else process.env.DSH_HOME = savedHome;
	if (savedSelfTestSpec === undefined) delete process.env.DSH_DRYDOCK_SELFTEST_SPEC;
	else process.env.DSH_DRYDOCK_SELFTEST_SPEC = savedSelfTestSpec;
	if (ROOT !== null) {
		try {
			rmSync(ROOT, { recursive: true, force: true });
		} catch {
			/* 清理失败不影响结论 */
		}
	}
}

console.log(`\n共有 ${checks} 条断言，${failures.length} 条失败。`);
if (failures.length > 0) {
	console.error("FAILED:\n" + failures.map((line) => " - " + line).join("\n"));
	process.exit(1);
}
console.log("PASS test-regression-b-self-version");
