// test-preflight-desktop.mjs — B1：桌面宿主 resources 的 bundle 扫描（1.3.0）
//
// 背景（1.3.0-rc.3 真机实测，待修 → 本文件验收）：
//   官方桌面 0.2.2-rc.5 把 `@deepseek-ai/dsh-experimental-plugin-market-bundle` 与
//   `@deepseek-ai/dsh-experimental-forge-bundle` 放在 `resources/app.asar/dsh/node_modules`。
//   旧 preflight 只查 profile / 全局 npm 根 → 误报「bundle 不可解析」，
//   而且 `fixProfile`（preflight 与 lib/index.js 两份实现）会把它们当坏包隔离/移除。
//
// 本测试全程离线、只用临时目录与 `DSH_DESKTOP_RESOURCES_DIR` fixture：
//   §1 loose 形态（`dsh/node_modules`、`app.asar.unpacked/dsh/node_modules`、`node_modules`）→ 命中；
//   §2 app.asar 归档（`dsh/node_modules/...` 官方形态 + `node_modules/...` 社区形态）→ 命中；
//   §3 真缺失的 bundle 仍报 issue；`fixProfile` 不写 cordis.patch.yml 隔离官方 bundle、真坏包仍被隔离；
//   §4 lib/index.js 那份 `resolveBundleExportsPatch`（verifyProfileNow / fixProfile 用的同一实现）也命中；
//   §5 web 行为不变：没有 resources 候选时仍按原样报缺失；
//   §6 归档损坏不抛错，按未解析继续；readArchiveEntry 的命中 / 缺失 / 上限。
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	BUNDLE_MANIFEST_MAX_BYTES,
	desktopBundleCandidates,
	fixProfile,
	resolveBundleFromDesktop,
	verifyProfile
} from "../lib/preflight.mjs";
import { defaultResourcesDirs } from "../lib/diagnostics.mjs";
import { readArchiveEntry, statArchiveFile } from "../lib/desktop-runtime.mjs";

const MARKET = "@deepseek-ai/dsh-experimental-plugin-market-bundle";
const FORGE = "@deepseek-ai/dsh-experimental-forge-bundle";
const COMMUNITY = "@community/dsh-root-layout-bundle";
const MISSING = "@deepseek-ai/dsh-experimental-actually-missing-bundle";

let passed = 0;
let failed = 0;
function assert(cond, msg) {
	if (cond) {
		passed += 1;
		console.log(`PASS  ${msg}`);
	} else {
		failed += 1;
		console.error(`FAIL  ${msg}`);
	}
}

const roots = [];
function tempRoot(prefix) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	roots.push(dir);
	return dir;
}

/** 一个最小可被 preflight 认作 bundle 的 package.json（name + dsh.bundle.patch）。 */
function bundleManifest(name) {
	return JSON.stringify({ name, version: "0.2.2-rc.5", dsh: { bundle: { patch: "./cordis.patch.yml" } } }, null, 2) + "\n";
}

function makeProfile(bundles) {
	const dir = tempRoot("drydock-preflight-desktop-profile-");
	writeFileSync(join(dir, "package.json"), JSON.stringify({
		name: "fixture-profile",
		dependencies: {},
		dsh: { profile: { bundles } }
	}, null, 2));
	writeFileSync(join(dir, "cordis.patch.yml"), "[]\n");
	return dir;
}

/** loose 形态：把 bundle 的 package.json 写到 `<resources>/<segments...>/package.json`。 */
function writeLooseBundle(resources, segments, name) {
	const dir = join(resources, ...segments, ...name.split("/"));
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "package.json"), bundleManifest(name));
}

/**
 * 造一个真实 asar 归档（归档头 + 多个条目），格式与 electron asar 一致：
 * `[4][headerSize][headerSize-4][jsonSize][json...padding][data]`。
 * 参考 test-compat.mjs / test-diagnostics.mjs 的同款构造函数。
 * @param {string} resources
 * @param {Array<{path: string, payload: string}>} entries
 */
function writeAsar(resources, entries) {
	const payloads = entries.map((entry) => Buffer.from(entry.payload, "utf8"));
	const manifest = { files: {} };
	let offset = 0;
	for (const [index, entry] of entries.entries()) {
		const parts = entry.path.split("/").filter(Boolean);
		let node = manifest;
		for (let i = 0; i < parts.length - 1; i += 1) {
			if (node.files[parts[i]] === undefined) node.files[parts[i]] = { files: {} };
			node = node.files[parts[i]];
		}
		node.files[parts[parts.length - 1]] = { size: payloads[index].length, offset: String(offset) };
		offset += payloads[index].length;
	}
	const json = Buffer.from(JSON.stringify(manifest), "utf8");
	const padded = Buffer.alloc(Math.ceil(json.length / 4) * 4);
	json.copy(padded);
	const headerSize = 8 + padded.length;
	const header = Buffer.alloc(16 + padded.length);
	header.writeUInt32LE(4, 0);
	header.writeUInt32LE(headerSize, 4);
	header.writeUInt32LE(headerSize - 4, 8);
	header.writeUInt32LE(json.length, 12);
	padded.copy(header, 16);
	mkdirSync(resources, { recursive: true });
	writeFileSync(join(resources, "app.asar"), Buffer.concat([header, ...payloads]));
}

const savedResourcesEnv = process.env.DSH_DESKTOP_RESOURCES_DIR;
const savedAppData = process.env.APPDATA;
const savedLocalAppData = process.env.LOCALAPPDATA;

try {
	// 隔离全局 npm 根：本机可能已装 @deepseek-ai/dsh（其嵌套 node_modules 内有官方 bundle），
	// 不隔离的话「无 resources 时仍报缺失」会被真实全局安装干扰。Windows 的 npm 根候选来自
	// APPDATA / LOCALAPPDATA（见 lib/platform.js npmGlobalRootsFor）；Linux 的固定系统前缀在 CI 无这两个包。
	const npmRootSandbox = tempRoot("drydock-preflight-desktop-npmroot-");
	mkdirSync(join(npmRootSandbox, "Roaming"), { recursive: true });
	mkdirSync(join(npmRootSandbox, "Local"), { recursive: true });
	process.env.APPDATA = join(npmRootSandbox, "Roaming");
	process.env.LOCALAPPDATA = join(npmRootSandbox, "Local");

	// ---------------------------------------------------------------- §1 loose 形态
	const looseResources = tempRoot("drydock-preflight-desktop-loose-");
	writeLooseBundle(looseResources, ["dsh", "node_modules"], MARKET);
	writeLooseBundle(looseResources, ["app.asar.unpacked", "dsh", "node_modules"], FORGE);
	writeLooseBundle(looseResources, ["node_modules"], COMMUNITY);
	process.env.DSH_DESKTOP_RESOURCES_DIR = looseResources;

	// 候选顺序：原有候选（profile/全局 npm 根）在前，桌面 resources 追加在后；
	// resources 内先 loose（app.asar.unpacked/dsh → dsh → 根），再归档（dsh/node_modules → node_modules）。
	const candidates = desktopBundleCandidates(MARKET);
	const looseDirs = candidates.filter((c) => c.kind === "loose").map((c) => c.dir);
	const archives = candidates.filter((c) => c.kind === "archive").map((c) => `${c.archive}|${c.entryPath}`);
	assert(
		looseDirs[0] === join(looseResources, "app.asar.unpacked", "dsh", "node_modules", ...MARKET.split("/"))
			&& looseDirs[1] === join(looseResources, "dsh", "node_modules", ...MARKET.split("/"))
			&& looseDirs[2] === join(looseResources, "node_modules", ...MARKET.split("/")),
		"桌面 resources 的 loose 候选顺序为 app.asar.unpacked/dsh → dsh → 根 node_modules"
	);
	assert(
		archives[0] === `${join(looseResources, "app.asar")}|dsh/node_modules/${MARKET}/package.json`
			&& archives[1] === `${join(looseResources, "app.asar")}|node_modules/${MARKET}/package.json`,
		"桌面 resources 的归档候选为 app.asar 内 dsh/node_modules 与根 node_modules 两种形态"
	);
	assert(
		defaultResourcesDirs({ env: {} }).length > 0 || desktopBundleCandidates(MARKET, { env: {} }).length === 0,
		"env 无 DSH_DESKTOP_RESOURCES_DIR 且进程无其它 resources 候选时，桌面候选为空 —— web 原样"
	);

	const looseProfile = makeProfile([MARKET, FORGE, COMMUNITY, MISSING]);
	const looseResult = verifyProfile(looseProfile);
	assert(looseResult.ok === false, "loose fixture：verifyProfile 仍因真缺失 bundle 报 not ok");
	const looseIssueNames = looseResult.issues.map((issue) => issue.name);
	assert(!looseIssueNames.includes(MARKET), "loose fixture：官方 market bundle 不再被误报");
	assert(!looseIssueNames.includes(FORGE), "loose fixture：官方 forge bundle（app.asar.unpacked/dsh）不再被误报");
	assert(!looseIssueNames.includes(COMMUNITY), "loose fixture：根 node_modules 社区形态不再被误报");
	assert(looseIssueNames.includes(MISSING), "loose fixture：真缺失的 bundle 仍报 issue");
	assert(resolveBundleFromDesktop(MARKET) === true && resolveBundleFromDesktop(FORGE) === true, "resolveBundleFromDesktop 在 loose 形态命中两个官方 bundle");
	assert(resolveBundleFromDesktop(MISSING) === false, "resolveBundleFromDesktop 对真缺失 bundle 返回 false");

	// ---------------------------------------------------------------- §2 asar 归档
	const asarResources = tempRoot("drydock-preflight-desktop-asar-");
	writeAsar(asarResources, [
		{ path: `dsh/node_modules/${MARKET}/package.json`, payload: bundleManifest(MARKET) },
		{ path: `dsh/node_modules/${FORGE}/package.json`, payload: bundleManifest(FORGE) },
		{ path: `node_modules/${COMMUNITY}/package.json`, payload: bundleManifest(COMMUNITY) }
	]);
	process.env.DSH_DESKTOP_RESOURCES_DIR = asarResources;
	const asarProfile = makeProfile([MARKET, FORGE, COMMUNITY]);
	const asarResult = verifyProfile(asarProfile);
	assert(asarResult.ok === true && asarResult.issues.length === 0, `asar fixture：三个 bundle 都在 app.asar 内 → verifyProfile 通过（issues=${JSON.stringify(asarResult.issues)}）`);
	assert(resolveBundleFromDesktop(MARKET) === true, "resolveBundleFromDesktop 命中 app.asar/dsh/node_modules 官方形态");
	assert(resolveBundleFromDesktop(COMMUNITY) === true, "resolveBundleFromDesktop 命中 app.asar 根 node_modules 社区形态");

	// ---------------------------------------------------------------- §3 fixProfile 不隔离官方 bundle
	const fixCleanProfile = makeProfile([MARKET, FORGE]);
	const fixCleanResult = fixProfile(fixCleanProfile, { now: () => 1234567890 });
	assert(fixCleanResult.ok === true && fixCleanResult.quarantined.length === 0, "fixProfile（asar fixture）：无坏包 → quarantined 为空（不隔离官方 bundle）");
	const fixCleanPatch = readFileSync(join(fixCleanProfile, "cordis.patch.yml"), "utf8");
	assert(fixCleanPatch === "[]\n", `fixProfile（asar fixture）：cordis.patch.yml 原样未写（实际 ${JSON.stringify(fixCleanPatch)}）`);
	assert(
		readdirSync(fixCleanProfile).filter((name) => name.includes("rescue-bak")).length === 0,
		"fixProfile（asar fixture）：没有产生 cordis.patch.yml 备份（未写隔离行）"
	);

	const fixBrokenProfile = makeProfile([MARKET, MISSING]);
	const fixBrokenResult = fixProfile(fixBrokenProfile, { now: () => 1234567890 });
	assert(fixBrokenResult.ok === true, "fixProfile（真坏包）：正常返回 ok");
	assert(
		JSON.stringify(fixBrokenResult.quarantined) === JSON.stringify([MISSING]),
		`fixProfile（真坏包）：只隔离真缺失 bundle（实际 ${JSON.stringify(fixBrokenResult.quarantined)}）`
	);
	const fixBrokenPatch = readFileSync(join(fixBrokenProfile, "cordis.patch.yml"), "utf8");
	assert(fixBrokenPatch.includes(MISSING) && fixBrokenPatch.includes("disabled: true"), "fixProfile（真坏包）：cordis.patch.yml 写入 MISSING 的 disabled 行");
	assert(!fixBrokenPatch.includes(MARKET) && !fixBrokenPatch.includes(FORGE), "fixProfile（真坏包）：cordis.patch.yml 不出现官方 bundle 名");
	const fixBrokenVerify = verifyProfile(fixBrokenProfile);
	assert(fixBrokenVerify.ok === true, "fixProfile 后 verifyProfile 干净（官方 bundle 仍可解析，真坏包被隔离跳过）");

	// ---------------------------------------------------------------- §4 lib/index.js 那份实现
	const { __internals } = await import("../lib/index.js");
	assert(typeof __internals.resolveBundleExportsPatch === "function", "lib/index.js 暴露 __internals.resolveBundleExportsPatch 供测试");
	const resolveIndex = __internals.resolveBundleExportsPatch;
	process.env.DSH_DESKTOP_RESOURCES_DIR = asarResources;
	assert(resolveIndex(MARKET, import.meta.url, asarProfile) === true, "lib/index.js 的 resolveBundleExportsPatch：asar 内官方 market bundle 命中");
	assert(resolveIndex(FORGE, import.meta.url, asarProfile) === true, "lib/index.js 的 resolveBundleExportsPatch：asar 内官方 forge bundle 命中");
	assert(resolveIndex(MISSING, import.meta.url, asarProfile) === false, "lib/index.js 的 resolveBundleExportsPatch：真缺失 bundle 返回 false");
	process.env.DSH_DESKTOP_RESOURCES_DIR = looseResources;
	assert(resolveIndex(MARKET, import.meta.url, looseProfile) === true, "lib/index.js 的 resolveBundleExportsPatch：loose 形态官方 market bundle 命中");
	const indexSource = readFileSync(new URL("../lib/index.js", import.meta.url), "utf8");
	assert(indexSource.includes("return resolveBundleFromDesktop(bundle);"), "lib/index.js 的 resolveBundleExportsPatch 走共享生成的 resolveBundleFromDesktop（防第三次漂移）");

	// ---------------------------------------------------------------- §5 web 行为不变（无 resources）
	const webProfile = makeProfile([MARKET, FORGE]);
	if (savedResourcesEnv === undefined) delete process.env.DSH_DESKTOP_RESOURCES_DIR;
	else process.env.DSH_DESKTOP_RESOURCES_DIR = savedResourcesEnv;
	const otherResources = defaultResourcesDirs();
	if (otherResources.length === 0) {
		const webResult = verifyProfile(webProfile);
		const webNames = webResult.issues.map((issue) => issue.name);
		assert(webResult.ok === false && webNames.includes(MARKET) && webNames.includes(FORGE), "无 resources 时官方 bundle 仍按原样报不可解析（web 行为不变）");
		assert(resolveBundleFromDesktop(MARKET) === false, "无 resources 时 resolveBundleFromDesktop 返回 false");
	} else {
		console.log(`SKIP  当前进程存在非环境变量 resources 候选（${otherResources.join(", ")}），跳过无 resources 断言`);
	}

	// ---------------------------------------------------------------- §6 坏归档 / readArchiveEntry
	const badResources = tempRoot("drydock-preflight-desktop-bad-");
	mkdirSync(badResources, { recursive: true });
	writeFileSync(join(badResources, "app.asar"), "not an asar archive\n", "utf8");
	process.env.DSH_DESKTOP_RESOURCES_DIR = badResources;
	const badProfile = makeProfile([MARKET, MISSING]);
	let badError = null;
	let badResult = null;
	try {
		badResult = verifyProfile(badProfile);
	} catch (error) {
		badError = error;
	}
	assert(badError === null, `坏归档下 verifyProfile 不抛错${badError ? `（实际 ${badError.message}）` : ""}`);
	const badNames = badResult?.issues?.map((issue) => issue.name) ?? [];
	assert(badNames.includes(MARKET) && badNames.includes(MISSING), "坏归档按未解析继续：官方 bundle 仍报 issue，不误放行");

	const asarPath = join(asarResources, "app.asar");
	// Electron 下 statSync(app.asar) 报虚拟目录 → diagnostics 的 collectDesktopHost 靠 statArchiveFile 拿真实文件身份。
	const asarStat = statArchiveFile(asarPath);
	assert(asarStat.isFile() && asarStat.size > 0, "statArchiveFile 把 app.asar 当真实归档文件 stat（Electron 虚拟目录陷阱）");
	const savedNoAsarStat = process.noAsar;
	process.noAsar = "drydock-sentinel-stat";
	try {
		const viaStat = statArchiveFile(asarPath);
		assert(viaStat.isFile() === true, "存在 process.noAsar 时 statArchiveFile 仍返回真实文件 stat");
		assert(process.noAsar === "drydock-sentinel-stat", "statArchiveFile 读完恢复调用方原有 process.noAsar");
	} finally {
		if (savedNoAsarStat === undefined) delete process.noAsar;
		else process.noAsar = savedNoAsarStat;
	}
	const marketEntry = readArchiveEntry(asarPath, `dsh/node_modules/${MARKET}/package.json`);
	assert(marketEntry !== null && JSON.parse(marketEntry.head).name === MARKET, "readArchiveEntry 读出 asar 内 bundle package.json");
	// Electron 真机回归：Electron 的 fs 会把 *.asar 当虚拟目录（openSync 直接 ENOENT），openArchiveFile 必须临时
	// process.noAsar=true 才拿得到真实归档 fd；普通 Node 里用哨兵值验证「读完恢复调用方原值」。真 Electron 下
	// 由 run-as-node 冒烟另行验证（见 docs/releases/1.3.2-rc.2.md 复核记录）。
	const savedNoAsar = process.noAsar;
	process.noAsar = "drydock-sentinel";
	const viaNoAsar = readArchiveEntry(asarPath, `dsh/node_modules/${MARKET}/package.json`);
	assert(viaNoAsar !== null && JSON.parse(viaNoAsar.head).name === MARKET, "存在 process.noAsar 时 readArchiveEntry 仍能读归档");
	assert(process.noAsar === "drydock-sentinel", "readArchiveEntry 读完恢复调用方原有 process.noAsar");
	if (savedNoAsar === undefined) delete process.noAsar;
	else process.noAsar = savedNoAsar;
	assert(readArchiveEntry(asarPath, `dsh/node_modules/${MISSING}/package.json`) === null, "readArchiveEntry 对不存在的条目返回 null");
	let tooLargeThrew = false;
	try {
		readArchiveEntry(asarPath, `dsh/node_modules/${MARKET}/package.json`, 16);
	} catch {
		tooLargeThrew = true;
	}
	assert(tooLargeThrew, "readArchiveEntry 超过 maxBytes 时抛错（由调用方 catch 按未解析）");
	assert(BUNDLE_MANIFEST_MAX_BYTES === 1024 * 1024, "bundle package.json 读取上限为 1 MiB");
} finally {
	if (savedResourcesEnv === undefined) delete process.env.DSH_DESKTOP_RESOURCES_DIR;
	else process.env.DSH_DESKTOP_RESOURCES_DIR = savedResourcesEnv;
	if (savedAppData === undefined) delete process.env.APPDATA;
	else process.env.APPDATA = savedAppData;
	if (savedLocalAppData === undefined) delete process.env.LOCALAPPDATA;
	else process.env.LOCALAPPDATA = savedLocalAppData;
	for (const dir of roots) rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${failed === 0 ? "PASS" : "FAIL"} ${passed} / ${passed + failed}`);
if (failed > 0) process.exit(1);
