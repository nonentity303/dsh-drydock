// test-host-descriptor.mjs — T1（lib/host-descriptor.mjs）逐条自测：官方桌面 / 社区客户端 / web / unknown 四路判定。
// 用法: node test-host-descriptor.mjs        （退出码 0 = 全绿；1 = 有失败）
//
// 全部离线：fixture 用 mkdtempSync 造 `profiles/desktop/{package.json,lock,desktop-runtime.json}`、
// 造社区客户端 userData 目录、假 execPath；不联网、不 spawn、不枚举真实进程。
// 覆盖方案 §4.5 的 10 组：
//   ① 官方桌面 → form=desktop / product=desktop-official / shell 版本来自 desktop-runtime.json；
//   ② 官方桌面缺 desktop-runtime.json → shell=null + shell-version-unavailable（不编版本）；
//   ③ 社区客户端 → product=desktop-community / form=unknown / readOnly=true / 不启用桌面能力；
//   ④ 官方 + 社区信号并存 → 仍判官方，社区信号记「命中但不采用」；
//   ⑤ 纯 web → form=web / product=web；
//   ⑥ profiles/desktop 未初始化 → unknown（不当 web 也不当 desktop）；
//   ⑦ DSH_DRYDOCK_HOST 覆盖（合法 / 非法 / 大小写）；
//   ⑧ probe 抛错 → unknown 兜底 + 中文警告；
//   ⑨ formatHostLine 中文摘要（空版本给「未知」，不出 null）；
//   ⑩ evidence 覆盖：所有信号都有 {signal, matched, message}，message 中文。
//   ⑪ 内核同源兜底：probeHostVersion 读不到时从 @deepseek-ai/dsh-app-boot（次选 @deepseek-ai/dsh）取版本；
//      假包（manifest.name 不匹配）不采信、没有同源包仍为 null（第 ⑥ 组口径不变）。
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HOST_DESCRIPTOR_SCHEMA, HOST_PRODUCTS, communityClientSignals, describeHost, desktopRuntimeInfo, formatHostLine } from "../lib/host-descriptor.mjs";
import { CAPABILITIES, capabilitiesFor } from "../lib/capabilities.mjs";
import { HOST_OVERRIDE_ENV } from "../lib/host-profile.mjs";

const CJK = /[\u4e00-\u9fff]/;
const tmpRoots = [];

function tmpRoot(tag) {
	const dir = mkdtempSync(join(tmpdir(), `drydock-hostdesc-${tag}-`));
	tmpRoots.push(dir);
	return dir;
}

function assert(cond, msg) {
	if (!cond) throw new Error(msg);
}
function assertEq(actual, expected, msg) {
	if (!Object.is(actual, expected)) throw new Error(`${msg}（期望 ${JSON.stringify(expected)}，实测 ${JSON.stringify(actual)}）`);
}
function assertDeepEq(actual, expected, msg) {
	const a = JSON.stringify(actual);
	const b = JSON.stringify(expected);
	if (a !== b) throw new Error(`${msg}（期望 ${b}，实测 ${a}）`);
}
function assertIncludes(haystack, needle, msg) {
	if (typeof haystack !== "string" || !haystack.includes(needle)) {
		throw new Error(`${msg}（未找到 ${JSON.stringify(needle)}，实测 ${JSON.stringify(haystack)}）`);
	}
}
function assertCnReason(text, label) {
	assert(typeof text === "string" && text.trim() !== "", `${label}：文案为空`);
	assert(CJK.test(text), `${label}：文案不是中文（${text}）`);
	assert(text.length >= 10, `${label}：文案过短（${text}）`);
}

const FIXED_NOW = new Date("2026-11-30T12:00:00.000Z");

/**
 * 造 fixture。
 *  - official=true：`profiles/desktop/{package.json,lock[,desktop-runtime.json]}`
 *  - uninitializedDesktop=true：只有空的 `profiles/desktop` 目录
 *  - community=true：`%APPDATA%/dsh-desktop` 目录 + 假 execPath（路径含 dsh-desktop）
 */
function makeFixture(tag, opts = {}) {
	const { official = false, runtime = null, community = false, uninitializedDesktop = false } = opts;
	const base = tmpRoot(tag);
	const home = join(base, "dsh-home");
	const appData = join(base, "appdata");
	const localAppData = join(base, "localappdata");
	mkdirSync(appData, { recursive: true });
	mkdirSync(localAppData, { recursive: true });
	mkdirSync(home, { recursive: true });
	mkdirSync(join(home, "profiles", "web"), { recursive: true });
	const desktopDir = join(home, "profiles", "desktop");
	if (official) {
		mkdirSync(desktopDir, { recursive: true });
		writeFileSync(
			join(desktopDir, "package.json"),
			JSON.stringify({ name: "dsh-profile-desktop", version: "0.0.0", dependencies: { "@deepseek-ai/dsh": "0.2.2-rc.5" } }, null, "\t") + "\n",
			"utf8"
		);
		writeFileSync(join(desktopDir, "lock"), "pid=4242\nstarted=2026-11-26T10:00:00Z\n", "utf8");
		if (runtime !== null) writeFileSync(join(desktopDir, "desktop-runtime.json"), JSON.stringify(runtime, null, "\t") + "\n", "utf8");
	} else if (uninitializedDesktop) {
		mkdirSync(desktopDir, { recursive: true });
	}
	let execPath = join(base, "node.exe");
	if (community) {
		mkdirSync(join(appData, "dsh-desktop"), { recursive: true });
		execPath = join(base, "programs", "dsh-desktop", "dsh-desktop.exe");
	}
	const env = { DSH_HOME: home, APPDATA: appData, LOCALAPPDATA: localAppData };
	return { base, home, appData, localAppData, env, execPath };
}

function describeOn(fixture, extra = {}) {
	return describeHost({ env: fixture.env, homeDir: fixture.base, platform: "win32", execPath: fixture.execPath, now: () => FIXED_NOW, ...extra });
}

/**
 * 造「宿主运行时同源包」目录：`<resolveBase>/node_modules/<spec>/package.json`。
 * 返回的 `resolveBase` 指向独立目录（不在 profile 的祖先链上），用来证明兜底走的是注入基点。
 * @param {{spec: string, version: string, manifestName?: string}[]} packages
 */
function makeKernelRuntime(tag, packages) {
	const base = tmpRoot(tag);
	const home = join(base, "dsh-home");
	mkdirSync(join(home, "profiles", "web"), { recursive: true });
	const resolveBase = join(base, "kernel-env");
	const appData = join(base, "appdata");
	const localAppData = join(base, "localappdata");
	mkdirSync(appData, { recursive: true });
	mkdirSync(localAppData, { recursive: true });
	for (const { spec, version, manifestName = spec } of packages) {
		const dir = join(resolveBase, "node_modules", spec);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "package.json"), JSON.stringify({ name: manifestName, version }, null, "\t") + "\n", "utf8");
	}
	const env = { DSH_HOME: home, APPDATA: appData, LOCALAPPDATA: localAppData };
	return { base, home, resolveBase, env, execPath: join(base, "node.exe") };
}

let passed = 0;
let failed = 0;

function group(name, fn) {
	try {
		fn();
		passed++;
		console.log(`RESULT: PASS - ${name}`);
	} catch (error) {
		failed++;
		console.error(`RESULT: FAIL - ${name}\n   ${error && error.stack ? error.stack.split("\n").slice(0, 4).join("\n   ") : error}`);
	}
}

// ---------------------------------------------------------------- ① 官方桌面

group("① 官方桌面 fixture → form=desktop / product=desktop-official / shell 版本来自 desktop-runtime.json", () => {
	const fx = makeFixture("official", { official: true, runtime: { release: "1.1.0-desktop.3" } });
	const d = describeOn(fx);
	assertEq(d.schema, HOST_DESCRIPTOR_SCHEMA, "schema");
	assertDeepEq(
		Object.keys(d).sort(),
		["detectedAt", "evidence", "form", "kernel", "product", "profile", "readOnly", "schema", "shell", "vendor", "warnings"],
		"descriptor 字段必须与方案 §4.2 完全一致（一个字段名都不许改）"
	);
	assertDeepEq(Object.keys(d.kernel).sort(), ["source", "version"], "kernel 字段");
	assertDeepEq(Object.keys(d.shell).sort(), ["name", "source", "version"], "shell 字段");
	assertDeepEq(Object.keys(d.profile).sort(), ["dir", "locked", "name"], "profile 字段");
	assertEq(d.form, "desktop", "form");
	assertEq(d.product, "desktop-official", "product");
	assertEq(d.vendor, "deepseek", "vendor");
	assertEq(d.readOnly, false, "readOnly");
	assertEq(d.detectedAt, FIXED_NOW.toISOString(), "detectedAt 取自注入的 now");
	assertEq(d.shell.version, "1.1.0-desktop.3", "shell.version 必须来自 desktop-runtime.json 的 release");
	assertEq(d.shell.source, "desktop-runtime.json", "shell.source");
	assertEq(d.kernel.version, "0.2.2-rc.5", "kernel.version 来自 profile package.json 依赖");
	assertEq(d.kernel.source, "package.json", "kernel.source");
	assertEq(d.profile.name, "desktop", "profile.name");
	assertEq(d.profile.dir, join(fx.home, "profiles", "desktop"), "profile.dir");
	assertEq(d.profile.locked, true, "profile.locked");
	assert(!d.warnings.some((w) => w.code === "shell-version-unavailable"), "拿到壳版本时不许报 shell-version-unavailable");
	assert(d.evidence.some((e) => e.signal === "desktop-runtime.json" && e.matched === true), "必须记一条命中的 desktop-runtime.json 证据");

	// 直接调用 desktopRuntimeInfo 也要给出同样事实 + evidence
	const info = desktopRuntimeInfo({ dshHome: fx.home, homeDir: fx.base, env: fx.env });
	assert(info !== null, "desktopRuntimeInfo 应返回对象");
	assertDeepEq(Object.keys(info).sort(), ["appVersion", "evidence", "release", "source"], "desktopRuntimeInfo 字段按方案 §4.1 固定");
	assertEq(info.release, "1.1.0-desktop.3", "desktopRuntimeInfo.release");
	assertEq(info.appVersion, null, "fixture 没写 appVersion → null（不编造）");
	assertEq(info.source, "desktop-runtime.json", "desktopRuntimeInfo.source");
	assert(Array.isArray(info.evidence) && info.evidence.some((e) => e.matched === true), "desktopRuntimeInfo 要带命中证据");
});

// ---------------------------------------------------------------- ② 缺 desktop-runtime.json

group("② 官方桌面但缺 desktop-runtime.json → shell=null + shell-version-unavailable（不编版本）", () => {
	const fx = makeFixture("official-no-runtime", { official: true, runtime: null });
	const d = describeOn(fx);
	assertEq(d.form, "desktop", "form");
	assertEq(d.product, "desktop-official", "product");
	assertEq(d.shell, null, "读不到 desktop-runtime.json 时 shell 必须 null（不许编版本）");
	assertEq(d.kernel.version, "0.2.2-rc.5", "kernel 仍可从 profile package.json 读到");
	const warning = d.warnings.find((w) => w.code === "shell-version-unavailable");
	assert(Boolean(warning), "必须有 shell-version-unavailable warning");
	assertCnReason(warning.message, "shell-version-unavailable.message");
	assertIncludes(warning.message, "不编造", "warning 必须说明「不编造版本号」");
	assertEq(desktopRuntimeInfo({ dshHome: fx.home, homeDir: fx.base, env: fx.env }), null, "文件缺失时 desktopRuntimeInfo 返回 null");
	const line = formatHostLine(d);
	assertIncludes(line, "未知", "空壳版本必须显示「未知」");
	assert(!line.includes("null"), "中文摘要里不许出现 null");
});

// ---------------------------------------------------------------- ③ 社区客户端

group("③ 社区客户端 fixture → product=desktop-community / form=unknown / readOnly=true / 不启用桌面能力", () => {
	const fx = makeFixture("community", { community: true });
	const d = describeOn(fx);
	assertEq(d.form, "unknown", "社区客户端 form 必须 unknown（绝不启用桌面专属行为）");
	assertEq(d.product, "desktop-community", "product");
	assertEq(d.vendor, "anywhere-labs", "vendor");
	assertEq(d.readOnly, true, "readOnly");
	assertEq(d.kernel.version, null, "不借用官方产物的内核版本");
	assertEq(d.shell, null, "不借用官方产物的壳版本");
	assertEq(d.profile.name, null, "不读取社区客户端 profile");
	assertEq(d.profile.locked, false, "不检查社区客户端锁");
	const warning = d.warnings.find((w) => w.code === "community-client-readonly");
	assert(Boolean(warning), "必须有 community-client-readonly warning");
	assertIncludes(warning.message, "只读识别", "warning 必须说明只读识别");
	assertIncludes(warning.message, "不接管", "warning 必须说明不接管");
	assertEq(capabilitiesFor(d.form), CAPABILITIES.web, "社区客户端必须拿到 web 能力表（没有桌面专属能力被启用）");
	const line = formatHostLine(d);
	assertIncludes(line, "社区客户端", "摘要须含社区客户端");
	assertIncludes(line, "只读", "摘要须含只读标记");

	// 信号函数本身：命中与未命中都要进 evidence
	const signals = communityClientSignals({ env: fx.env, homeDir: fx.base, platform: "win32", execPath: fx.execPath });
	assertEq(signals.detected, true, "detected");
	assertEq(signals.readOnly, true, "readOnly 恒 true");
	assert(signals.evidence.some((e) => e.signal === "execPath" && e.matched === true), "execPath 应命中");
	assert(signals.evidence.some((e) => e.signal === "userData-appdata" && e.matched === true), "userData-appdata 应命中");
	assert(signals.evidence.some((e) => e.signal === "userData-localappdata" && e.matched === false), "未命中的 userData-localappdata 也要记录");
	assert(signals.evidence.some((e) => e.signal === "env:DSH_DESKTOP_APP" && e.matched === false), "未设置的显式 env 标记也要记录");
});

// ---------------------------------------------------------------- ④ 官方 + 社区信号并存

group("④ 官方桌面 + 社区信号并存 → 仍判官方，社区信号记「命中但不采用」", () => {
	const fx = makeFixture("official-plus-community", { official: true, runtime: { release: "1.1.0-desktop.3" }, community: true });
	const d = describeOn(fx, { env: { ...fx.env, DSH_COMMUNITY_CLIENT: "1" } });
	assertEq(d.form, "desktop", "官方优先级更高：仍判 desktop");
	assertEq(d.product, "desktop-official", "product 必须仍是官方桌面版");
	assertEq(d.vendor, "deepseek", "vendor");
	assertEq(d.readOnly, false, "官方桌面可写（readOnly=false）");
	assert(!d.warnings.some((w) => w.code === "community-client-readonly"), "官方被识别时不能报社区只读警告（不许把官方降级）");
	assert(d.evidence.some((e) => e.signal === "env:DSH_COMMUNITY_CLIENT" && e.matched === true), "命中的社区信号也必须记录");
	const notAdopted = d.evidence.find((e) => e.signal === "community-detection");
	assert(Boolean(notAdopted), "必须有一条「社区信号命中但不采用」的证据");
	assertEq(notAdopted.matched, false, "不采用的社区信号 matched=false");
	assertIncludes(notAdopted.message, "不采用", "证据文案须写明「不采用」");
	assertIncludes(notAdopted.message, "官方优先", "证据文案须写明官方优先");
});

// ---------------------------------------------------------------- ⑤ 纯 web

group("⑤ 纯 web fixture → form=web / product=web", () => {
	const fx = makeFixture("web", {});
	const d = describeOn(fx);
	assertEq(d.form, "web", "form");
	assertEq(d.product, "web", "product");
	assertEq(d.vendor, "deepseek", "vendor");
	assertEq(d.readOnly, false, "web 可写");
	assertEq(d.shell, null, "web 没有 Electron 桌面壳");
	assertEq(d.kernel.version, null, "无 app 侧产物时内核版本为 null（不拿 npm 版本冒充）");
	assertEq(d.profile.name, "web", "profile.name");
	assert(d.evidence.some((e) => e.signal === "probeEnv" && e.matched === true), "web 判定要记 probeEnv 命中证据");
	assertEq(capabilitiesFor(d.form), CAPABILITIES.web, "web 能力表（零回归）");
	const line = formatHostLine(d);
	assertIncludes(line, "网页版", "摘要须含网页版");
	assertIncludes(line, "未知", "内核未知时显示「未知」");
	assert(!line.includes("null"), "中文摘要里不许出现 null");
});

// ---------------------------------------------------------------- ⑥ profiles/desktop 未初始化

group("⑥ profiles/desktop 未初始化 → form=unknown + 具体 warning（不当 web 也不当 desktop）", () => {
	const fx = makeFixture("uninit", { uninitializedDesktop: true });
	const d = describeOn(fx);
	assertEq(d.form, "unknown", "未初始化目录不能判 desktop，也不能静默判 web");
	assertEq(d.product, "unknown", "product 必须 unknown");
	assertEq(d.readOnly, true, "未识别形态只读识别");
	const warning = d.warnings.find((w) => w.code === "host-form-unknown");
	assert(Boolean(warning), "必须有 host-form-unknown warning");
	assertCnReason(warning.message, "host-form-unknown.message");
	assert(d.evidence.some((e) => e.signal === "profiles/desktop" && e.matched === false), "未命中的 profiles/desktop 证据也要记录");
	assertEq(capabilitiesFor(d.form), CAPABILITIES.web, "unknown → web 能力表兜底");
	assertIncludes(formatHostLine(d), "未识别宿主", "摘要须含未识别宿主");
});

// ---------------------------------------------------------------- ⑦ 显式覆盖

group("⑦ DSH_DRYDOCK_HOST 覆盖：合法值优先且不实测；非法值被忽略并留证据", () => {
	const official = makeFixture("override-desktop", { official: true, runtime: { release: "1.1.0-desktop.3" } });
	const dDesktop = describeOn(official, { env: { ...official.env, [HOST_OVERRIDE_ENV]: "desktop" } });
	assertEq(dDesktop.form, "desktop", "覆盖 desktop → form=desktop");
	assertEq(dDesktop.product, "desktop-official", "覆盖 desktop → product=desktop-official");
	assertEq(dDesktop.readOnly, false, "覆盖 desktop → 可写");
	assertEq(dDesktop.shell, null, "覆盖模式不实测：不读 desktop-runtime.json 的壳版本");
	assertEq(dDesktop.kernel.version, null, "覆盖模式不实测：kernel 留空");
	assert(dDesktop.warnings.some((w) => w.code === "override-no-shell-probe"), "覆盖 desktop 时须说明未实测");
	const overrideEvidence = dDesktop.evidence.find((e) => e.signal === HOST_OVERRIDE_ENV);
	assertEq(overrideEvidence.matched, true, "覆盖证据 matched=true");
	assertIncludes(overrideEvidence.message, "不实测", "覆盖证据须写明「不实测」");

	const web = makeFixture("override-web", {});
	const dWeb = describeOn(web, { env: { ...web.env, [HOST_OVERRIDE_ENV]: "WEB" } });
	assertEq(dWeb.form, "web", "覆盖值大小写归一化后合法");
	assertEq(dWeb.product, "web", "覆盖 web → product=web");

	const dBad = describeOn(web, { env: { ...web.env, [HOST_OVERRIDE_ENV]: "windows" } });
	assertEq(dBad.form, "web", "非法覆盖值被忽略，按实测 web 判定");
	const badEvidence = dBad.evidence.find((e) => e.signal === HOST_OVERRIDE_ENV);
	assertEq(badEvidence.matched, false, "非法覆盖值证据 matched=false");
	assertIncludes(badEvidence.message, "不合法", "非法覆盖值必须说明「不合法」");

	const dUnknown = describeOn(web, { env: { ...web.env, [HOST_OVERRIDE_ENV]: "unknown" } });
	assertEq(dUnknown.form, "unknown", "覆盖 unknown → form=unknown");
	assertEq(dUnknown.product, "unknown", "覆盖 unknown → product=unknown");
	assertEq(dUnknown.readOnly, true, "覆盖 unknown → 只读识别");
});

// ---------------------------------------------------------------- ⑧ probe 抛错

group("⑧ probe 抛错 → form=unknown 兜底 + 中文警告，不崩", () => {
	const fx = makeFixture("probe-throw", {});
	const d = describeHost({
		env: fx.env,
		homeDir: fx.base,
		platform: "win32",
		execPath: fx.execPath,
		probe: () => {
			throw new Error("模拟探测失败");
		}
	});
	assertEq(d.form, "unknown", "探测抛错必须兜底 unknown");
	assertEq(d.product, "unknown", "探测抛错不能猜产品");
	assertEq(d.readOnly, true, "探测抛错 → 只读识别");
	const warning = d.warnings.find((w) => w.code === "probe-failed");
	assert(Boolean(warning), "必须有 probe-failed warning");
	assertCnReason(warning.message, "probe-failed.message");
	assertIncludes(warning.message, "模拟探测失败", "warning 必须带原始错误信息");
	assert(d.evidence.some((e) => e.signal === "probeEnv" && e.matched === false), "probe 不可用也要留证据");
	assertIncludes(formatHostLine(d), "未识别宿主", "摘要须含未识别宿主");

	const dNonObject = describeHost({ env: fx.env, homeDir: fx.base, platform: "win32", execPath: fx.execPath, probe: () => "nope" });
	assertEq(dNonObject.form, "unknown", "probe 返回非对象也兜底 unknown");
	assert(dNonObject.warnings.some((w) => w.code === "probe-failed"), "非对象返回值也要报 probe-failed");
});

// ---------------------------------------------------------------- ⑨ formatHostLine

group("⑨ formatHostLine：产品中文名 + 内核/壳版本 + 只读标记；空版本给「未知」不给 null", () => {
	const official = describeOn(makeFixture("line-official", { official: true, runtime: { release: "1.1.0-desktop.3" } }));
	const line = formatHostLine(official);
	assertIncludes(line, "官方桌面版", "摘要须含产品中文名");
	assertIncludes(line, "0.2.2-rc.5", "摘要须含内核版本");
	assertIncludes(line, "1.1.0-desktop.3", "摘要须含壳版本");
	assertIncludes(line, "可写", "官方桌面须标可写");
	assert(!line.includes("null"), "中文摘要里不许出现 null");

	const community = describeOn(makeFixture("line-community", { community: true }));
	const communityLine = formatHostLine(community);
	assertIncludes(communityLine, "社区客户端", "摘要须含社区客户端");
	assertIncludes(communityLine, "只读", "摘要须含只读标记");
	assertIncludes(communityLine, "未知", "空版本须显示「未知」");
	assert(!communityLine.includes("null"), "中文摘要里不许出现 null");

	const fake = {
		schema: HOST_DESCRIPTOR_SCHEMA,
		form: "unknown",
		product: "desktop-community",
		vendor: "anywhere-labs",
		kernel: { version: null, source: null },
		shell: null,
		profile: { name: null, dir: null, locked: false },
		readOnly: true,
		evidence: [],
		warnings: [],
		detectedAt: FIXED_NOW.toISOString()
	};
	const fakeLine = formatHostLine(fake);
	assertIncludes(fakeLine, "未知", "空版本 descriptor 也要显示「未知」");
	assert(!fakeLine.includes("null"), "不许把 null 漏进中文摘要");
	assertIncludes(formatHostLine(null), "未识别宿主", "descriptor 缺失时也不能崩");
});

// ---------------------------------------------------------------- ⑩ evidence 覆盖

group("⑩ evidence 覆盖：所有信号（命中/未命中）都有 {signal, matched, message} 且 message 中文", () => {
	assertEq(HOST_DESCRIPTOR_SCHEMA, "drydock-host-descriptor/1", "schema 常量");
	assert(Object.isFrozen(HOST_PRODUCTS), "HOST_PRODUCTS 必须冻结");
	assertDeepEq([...HOST_PRODUCTS], ["web", "desktop-official", "desktop-community", "headless", "unknown"], "HOST_PRODUCTS 取值与顺序");

	const fx = makeFixture("evidence", { official: true, runtime: { release: "1.1.0-desktop.3" }, community: true });
	const d = describeOn(fx, { env: { ...fx.env, [HOST_OVERRIDE_ENV]: "windows" } });
	const requiredSignals = [
		HOST_OVERRIDE_ENV,
		"probeEnv",
		"profiles/desktop",
		"profiles/desktop/lock",
		"desktop-runtime.json",
		"execPath",
		"userData-appdata",
		"userData-localappdata",
		"env:DSH_DESKTOP_APP",
		"env:DSH_COMMUNITY_CLIENT",
		"hostVersion",
		"community-detection"
	];
	for (const signal of requiredSignals) {
		assert(d.evidence.some((entry) => entry.signal === signal), `缺证据：${signal}（命中与未命中都必须记录）`);
	}
	for (const entry of d.evidence) {
		assert(typeof entry.signal === "string" && entry.signal.trim() !== "", `evidence.signal 非法：${JSON.stringify(entry)}`);
		assertEq(typeof entry.matched, "boolean", `evidence(${entry.signal}).matched 必须是布尔`);
		assertCnReason(entry.message, `evidence(${entry.signal}).message`);
	}
	for (const warning of d.warnings) {
		assert(typeof warning.code === "string" && warning.code.trim() !== "", `warning.code 非法：${JSON.stringify(warning)}`);
		assertCnReason(warning.message, `warning(${warning.code}).message`);
	}

	// macOS / Linux / 未知平台 的 userData 口径（直接调信号函数，离线）
	const macHome = tmpRoot("sig-mac");
	mkdirSync(join(macHome, "Library", "Application Support", "dsh-desktop"), { recursive: true });
	const mac = communityClientSignals({ env: {}, homeDir: macHome, platform: "darwin", execPath: "/usr/local/bin/node" });
	assertEq(mac.detected, true, "macOS userData 命中");
	assert(mac.evidence.some((e) => e.signal === "userData-macos" && e.matched === true), "userData-macos 证据应命中");

	const linuxHome = tmpRoot("sig-linux");
	mkdirSync(join(linuxHome, ".config", "dsh-desktop"), { recursive: true });
	const linux = communityClientSignals({ env: {}, homeDir: linuxHome, platform: "linux", execPath: "/usr/local/bin/node" });
	assertEq(linux.detected, true, "Linux userData 命中");
	assert(linux.evidence.some((e) => e.signal === "userData-linux" && e.matched === true), "userData-linux 证据应命中");

	const odd = communityClientSignals({ env: {}, homeDir: tmpRoot("sig-odd"), platform: "aix", execPath: "/usr/bin/node" });
	assertEq(odd.detected, false, "未登记平台不得靠猜判定");
	assert(odd.evidence.some((e) => e.signal === "userData-unsupported-platform" && e.matched === false), "未登记平台要记录未命中说明");
});

// ---------------------------------------------------------------- ⑪ 内核同源兜底

group("⑪ 内核同源兜底：probeHostVersion 读不到时从 @deepseek-ai/dsh-app-boot 取版本（假包不采信、无包仍 null）", () => {
	// 主通道：宿主运行时同源包 app-boot
	const fx = makeKernelRuntime("kernel-appboot", [{ spec: "@deepseek-ai/dsh-app-boot", version: "0.2.2-rc.5" }]);
	const d = describeHost({ env: fx.env, homeDir: fx.base, platform: "win32", execPath: fx.execPath, resolveBase: fx.resolveBase, now: () => FIXED_NOW });
	assertEq(d.form, "web", "形态判定不变（仍判 web）");
	assertEq(d.product, "web", "产品判定不变");
	assertEq(d.shell, null, "shell 仍为 null（兜底只补 kernel）");
	assertEq(d.readOnly, false, "readOnly 不变");
	assertEq(d.profile.name, "web", "profile 不变");
	assertEq(d.kernel.version, "0.2.2-rc.5", "内核版本来自宿主运行时同源包（原样返回）");
	assertEq(d.kernel.source, "@deepseek-ai/dsh-app-boot", "kernel.source 指向可核对的包名");
	const hostVersion = d.evidence.filter((e) => e.signal === "hostVersion");
	assertEq(hostVersion.length, 1, "内核证据只应有一条（找到版本后不再留未命中）");
	assertEq(hostVersion[0].matched, true, "hostVersion 证据必须命中");
	assertIncludes(hostVersion[0].message, "同源", "证据须写明「同源」口径");
	assertIncludes(hostVersion[0].message, "@deepseek-ai/dsh-app-boot", "证据须说明读的是哪个包");
	assertIncludes(hostVersion[0].message, "getDshRuntimeVersion", "证据须点明与宿主运行时同源");
	assert(!hostVersion[0].message.includes("冒充"), "成功证据不许含「冒充」这种误导表述");
	const line = formatHostLine(d);
	assertIncludes(line, "0.2.2-rc.5", "中文摘要须显示兜底拿到的内核版本");
	assertIncludes(line, "@deepseek-ai/dsh-app-boot", "中文摘要须显示来源包");

	// 次选：@deepseek-ai/dsh
	const fxDsh = makeKernelRuntime("kernel-dsh", [{ spec: "@deepseek-ai/dsh", version: "0.2.2-rc.6" }]);
	const dDsh = describeHost({ env: fxDsh.env, homeDir: fxDsh.base, platform: "win32", execPath: fxDsh.execPath, resolveBase: fxDsh.resolveBase, now: () => FIXED_NOW });
	assertEq(dDsh.kernel.version, "0.2.2-rc.6", "app-boot 缺失时退回 @deepseek-ai/dsh");
	assertEq(dDsh.kernel.source, "@deepseek-ai/dsh", "kernel.source 指向 @deepseek-ai/dsh");

	// 假包：manifest.name 与 spec 不一致 → 不采信
	const fxFake = makeKernelRuntime("kernel-fake", [{ spec: "@deepseek-ai/dsh-app-boot", version: "9.9.9", manifestName: "dsh-app-boot-fake" }]);
	const dFake = describeHost({ env: fxFake.env, homeDir: fxFake.base, platform: "win32", execPath: fxFake.execPath, resolveBase: fxFake.resolveBase, now: () => FIXED_NOW });
	assertEq(dFake.kernel.version, null, "manifest.name 与包名不一致 → 不采信（宁可 null 不编版本）");
	const hvFake = dFake.evidence.find((e) => e.signal === "hostVersion");
	assertEq(hvFake.matched, false, "未采信也要留未命中证据");
	assertIncludes(hvFake.message, "置 null", "未命中证据须说明 kernel.version 置 null");

	// 没有同源包：与第 ⑥ 组同款场景，内核仍为 null（既有口径不受影响）
	const noPkg = makeFixture("kernel-none", { uninitializedDesktop: true });
	const dNone = describeHost({
		env: noPkg.env,
		homeDir: noPkg.base,
		platform: "win32",
		execPath: noPkg.execPath,
		resolveBase: tmpRoot("kernel-empty"),
		now: () => FIXED_NOW
	});
	assertEq(dNone.form, "unknown", "没有同源包时形态仍按第 ⑥ 组口径判 unknown");
	assertEq(dNone.kernel.version, null, "没有同源包时内核仍为 null（第 ⑥ 组既有断言不变）");
});

// ---------------------------------------------------------------- ⑫ 安装目录资源优先

group("⑫ 安装目录 resources 优先：归档根/解包副本可读，release.dshVersion 作为内核证据（社区改造版）", () => {
	// ① 只有安装目录里的描述符（社区改造版形态：release 对象 + dshVersion），profile 里没有
	const fx = makeFixture("resources-root", { official: true, runtime: null });
	const resources = join(fx.base, "resources");
	mkdirSync(resources, { recursive: true });
	writeFileSync(
		join(resources, "desktop-runtime.json"),
		JSON.stringify({ schemaVersion: 1, release: { version: "2.0.24-next", dshVersion: "0.2.2-rc.5", hostProtocolVersion: 4 }, platform: "win32", archs: ["x64"], sharedPackages: [], files: [] }),
		"utf8"
	);
	const d = describeOn(fx, { resourcesDirs: [resources] });
	assertEq(d.form, "desktop", "form");
	assertEq(d.shell.version, "2.0.24-next", "shell 版本来自安装目录里的 desktop-runtime.json");
	assertEq(d.kernel.version, "0.2.2-rc.5", "有 release.dshVersion 时内核取它，不用本机依赖树兜底");
	assertEq(d.kernel.source, "desktop-runtime.json", "kernel.source 指向桌面运行时元数据");
	assert(d.evidence.some((e) => e.signal === "hostVersion" && e.matched === true), "必须记一条命中的 hostVersion 证据");
	assert(!d.warnings.some((w) => w.code === "shell-version-unavailable"), "拿到壳版本时不许报 shell-version-unavailable");
	assertEq(desktopRuntimeInfo({ dshHome: fx.home, homeDir: fx.base, env: fx.env, resourcesDirs: [resources] })?.release, "2.0.24-next", "desktopRuntimeInfo 也要走安装目录");

	// ② 安装目录与 profile 同时有：安装目录优先（profile 的旧值不得覆盖真实壳版本）
	const fx2 = makeFixture("resources-vs-profile", { official: true, runtime: { release: "0.2.2-rc.5" } });
	const resources2 = join(fx2.base, "resources");
	mkdirSync(resources2, { recursive: true });
	writeFileSync(join(resources2, "desktop-runtime.json"), JSON.stringify({ release: "2.0.24-next" }), "utf8");
	const d2 = describeOn(fx2, { resourcesDirs: [resources2] });
	assertEq(d2.shell.version, "2.0.24-next", "安装目录优先于 profile 旧格式");
});


try {
	for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true });
} catch {
	/* 临时目录清理失败不影响结论 */
}

if (failed > 0) {
	console.error(`\nRESULT: FAIL — T1 宿主描述与桌面消歧：${failed} 组失败 / ${passed + failed} 组`);
	process.exit(1);
}
console.log(`\nRESULT: PASS — T1 宿主描述与桌面消歧（${passed} 组断言全部通过）`);
process.exit(0);
