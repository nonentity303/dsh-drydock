#!/usr/bin/env node
/**
 * test-rescue-external.mjs — 救援层外部化（E1）契约测试（离线；**只写临时目录**，不碰 %LOCALAPPDATA%、
 * 不碰真实注册表、不 spawn 进程）。
 *
 * 背景：2026-12-07 事故（`dev-docs/drydock-1.2-施工方案.md` §3.7.1）——`~/.dsh` 被删后
 * `open-boot-autostart.vbs` 与 3081/3082 的启动链一起消失。E1（§3.7.3）把最小运行集复制到外置根，
 * Run 键指向外置 .vbs；启动时三方比对并在不一致时原子刷新；外置缺失回落 profile 内（1.1.7 行为）；
 * `--uninstall` 清理外置根。
 *
 * 本套件用临时目录 + 假注册表写入器 + 注入 fs 钉住：
 *   ① 外置根推导（Win/mac/Linux/--external-dir/非法版本）；
 *   ② profile 名 ↔ 路径（--profile-name 的运行时解析，外置 .vbs 正文保持纯 ASCII）；
 *   ③ 最小运行集清单（不复制 test/docs/构建物）、复制 + sha256 清单、逐字节一致；
 *   ④ external=ok|missing|stale（版本不一致 / 副本被改坏 / 坏 JSON）；
 *   ⑤ 原子刷新（首次创建、版本升级、rename 失败时旧副本保留）；
 *   ⑥ `--install-autostart` 接线（Run 值指向外置 .vbs、外置 .vbs 纯 ASCII、中文 DSH_HOME 也成立）；
 *   ⑦ `--uninstall-autostart` / `--uninstall` 清理外置根 + 写墓碑（卸载后自愈不复活）。
 *
 * 用法：node test/test-rescue-external.mjs
 * 退出码：0 = 全绿；1 = 有 FAIL。
 */
import { createHash } from "node:crypto";
import {
	copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	EXTERNAL_INSTALL_NAME, EXTERNAL_MANIFEST_NAME, MIN_RUNTIME_ENTRIES,
	cleanupExternal, collectSourceFiles, copyExternalTree, externalRootFor, externalShimPath, externalStatus,
	isSafeExternalRoot, profileNameOf, profilePathForName, readExternalManifest, readExternalMarker,
	refreshExternal, writeExternalMarker
} from "../lib/rescue-external.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REAL_FS = { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync };
const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");

const results = [];
async function check(name, fn) {
	let ok = false;
	let detail = "";
	try {
		detail = (await fn()) ?? "";
		ok = true;
	} catch (error) {
		detail = error instanceof Error ? error.message : String(error);
	}
	results.push({ name, ok, detail });
}
const eq = (actual, expected, label) => {
	const a = JSON.stringify(actual);
	const b = JSON.stringify(expected);
	if (a !== b) throw new Error(`${label}：期望 ${b}，实际 ${a}`);
};
const assert = (condition, label) => { if (!condition) throw new Error(label); };

const tempDirs = [];
function tempDir(prefix = "drydock-ext-") {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}
/** 造一个"像样的" profile（looksLikeProfileDir 的判据）。 */
function writeProfile(dir, extra = {}) {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "drydock-ext-test-profile", private: true, ...extra }) + "\n", "utf8");
	writeFileSync(join(dir, "cordis.patch.yml"), "[]\n", "utf8");
	return dir;
}
/** 造一个假的包源（最小运行集 + 不该被复制的东西）。 */
function writeFakeSource(root, { version = "1.2.0" } = {}) {
	mkdirSync(join(root, "bin"), { recursive: true });
	mkdirSync(join(root, "lib"), { recursive: true });
	mkdirSync(join(root, "node_modules", "yaml", "dist"), { recursive: true });
	mkdirSync(join(root, "test"), { recursive: true });
	mkdirSync(join(root, "docs"), { recursive: true });
	writeFileSync(join(root, "package.json"), JSON.stringify({ name: "dsh-drydock", version }) + "\n", "utf8");
	writeFileSync(join(root, "bin", "open-boot.mjs"), "// fake open-boot\n", "utf8");
	writeFileSync(join(root, "lib", "preflight.mjs"), "// fake preflight\n", "utf8");
	writeFileSync(join(root, "node_modules", "yaml", "package.json"), JSON.stringify({ name: "yaml", version: "2.9.1" }) + "\n", "utf8");
	writeFileSync(join(root, "node_modules", "yaml", "dist", "yaml.js"), "// fake yaml\n", "utf8");
	writeFileSync(join(root, "test", "test-launcher.mjs"), "// 不该被复制\n", "utf8");
	writeFileSync(join(root, "docs", "RESCUE.md"), "// 不该被复制\n", "utf8");
	writeFileSync(join(root, "build.mjs"), "// 不该被复制\n", "utf8");
	return root;
}
/** 假注册表写入器（记录值，永不碰真实注册表）。 */
function fakeRegAdd(store) {
	return (value) => { store.value = value; return { status: 0 }; };
}
const noopRemoveRun = () => ({
	ok: true, readable: true, removed: ["DSHWebFront"], deleted: [], kept: [], failed: [],
	backup: { ok: true, path: null, message: "（测试注入）无需备份" },
	message: "（测试注入）已删除（1）：DSHWebFront"
});

// ── ① 外置根推导 ─────────────────────────────────────────────────────────────
await check("externalRootFor：Windows 默认 %LOCALAPPDATA%\\dsh-drydock\\<version>", () => {
	// 纯函数内部用宿主 path.resolve：Windows 盘符/反斜杠路径只在 Windows 宿主上有意义。
	// 非 Windows 宿主用 POSIX 形态的 %LOCALAPPDATA% 基座，仍真实断言 win32 分支的推导公式（不是跳过）。
	const base = process.platform === "win32" ? "C:\\Users\\u\\AppData\\Local" : "/data/local";
	const home = process.platform === "win32" ? "C:\\Users\\u" : "/home/u";
	const root = externalRootFor({ version: "1.2.0", platform: "win32", env: { LOCALAPPDATA: base }, home });
	eq(root, join(base, "dsh-drydock", "1.2.0"), "Windows 路径");
});
await check("externalRootFor：macOS = ~/Library/Application Support/dsh-drydock/<version>；Linux 认 XDG_DATA_HOME", () => {
	eq(externalRootFor({ version: "1.2.0", platform: "darwin", env: {}, home: "/Users/u" }), join("/Users/u", "Library", "Application Support", "dsh-drydock", "1.2.0"), "macOS");
	// Linux 腿的 XDG 基座会走 resolve()（在 Windows 上跑本套件时盘符由执行环境决定）——断言同一套推导
	eq(externalRootFor({ version: "1.2.0", platform: "linux", env: { XDG_DATA_HOME: "/data" }, home: "/home/u" }), join(resolve("/data"), "dsh-drydock", "1.2.0"), "Linux XDG");
	eq(externalRootFor({ version: "1.2.0", platform: "linux", env: {}, home: "/home/u" }), join("/home/u", ".local", "share", "dsh-drydock", "1.2.0"), "Linux 默认");
});
await check("externalRootFor：--external-dir 覆盖优先；版本目录做安全归一（不接受路径片段）", () => {
	eq(externalRootFor({ version: "1.2.0", externalDir: "D:\\rescue", platform: "win32", env: {}, home: "C:\\u" }), resolve("D:\\rescue"), "覆盖");
	const weird = externalRootFor({ version: "../evil", platform: "win32", env: { LOCALAPPDATA: "C:\\L" }, home: "C:\\u" });
	eq(basename(weird), "unknown", "非法版本归一为 unknown");
});

// ── ② profile 名 ↔ 路径（--profile-name 的运行时解析）────────────────────────
await check("profilePathForName：DSH_HOME 优先，否则 ~/.dsh；profileNameOf 只认规范的 ASCII 名", () => {
	// 路径输入按宿主平台给（profilePathForName 对 DSH_HOME 做 resolve）：Windows 用盘符路径，POSIX 用 /data、/home。
	const win = process.platform === "win32";
	const home = win ? "C:\\Users\\u" : "/home/u";
	const dshHome = win ? "E:\\h\\.dsh" : "/data/h/.dsh";
	const zhHome = win ? "C:\\Users\\张三" : "/home/张三";
	eq(profilePathForName("web", { env: { DSH_HOME: dshHome }, home }), join(dshHome, "profiles", "web"), "DSH_HOME");
	eq(profilePathForName("web", { env: {}, home }), join(home, ".dsh", "profiles", "web"), "默认 home");
	eq(profileNameOf(join(home, ".dsh", "profiles", "web"), { env: {}, home }), "web", "规范名");
	assert(profileNameOf(win ? "D:\\other\\profile" : "/other/profile", { env: {}, home }) === null, "非规范路径必须返回 null");
	assert(profileNameOf(join(zhHome, ".dsh", "profiles", "web"), { env: {}, home: zhHome }) === "web", "中文 home 下的 web 仍是规范名（名字本身 ASCII）");
	assert(profileNameOf(join(home, ".dsh", "profiles", "工作"), { env: {}, home }) === null, "非 ASCII profile 名不可当外置 profile 名");
});

// ── ③ 最小运行集 + 复制 + sha256 清单 ───────────────────────────────────────
await check("collectSourceFiles：只收最小运行集（package.json/bin/lib/node_modules/yaml），不复制 test/docs/构建物", () => {
	const src = writeFakeSource(tempDir());
	const collected = collectSourceFiles({ sourceRoot: src });
	eq(collected.requiredMissing, [], "必需条目");
	assert(collected.files.includes("package.json"), "缺 package.json");
	assert(collected.files.includes("bin/open-boot.mjs"), "缺 bin");
	assert(collected.files.includes("lib/preflight.mjs"), "缺 lib");
	assert(collected.files.includes("node_modules/yaml/dist/yaml.js"), "缺 yaml 依赖");
	assert(!collected.files.some((rel) => rel.startsWith("test/") || rel.startsWith("docs/") || rel === "build.mjs"), `不该复制：${collected.files.join(",")}`);
});
await check("collectSourceFiles：缺必需条目 → requiredMissing 列出（调用方据此拒绝复制成半坏救援层）", () => {
	const src = tempDir();
	writeFileSync(join(src, "package.json"), "{}", "utf8");
	const collected = collectSourceFiles({ sourceRoot: src });
	assert(collected.requiredMissing.includes("bin") && collected.requiredMissing.includes("lib"), `requiredMissing=${JSON.stringify(collected.requiredMissing)}`);
	const copy = copyExternalTree({ sourceRoot: src, destRoot: join(tempDir(), "ext"), deps: { fs: REAL_FS } });
	eq(copy.ok, false, "缺必需条目时复制必须失败");
	eq(copy.stage, "collect", "失败阶段");
});
await check("copyExternalTree：逐字节复制 + 写 sha256 清单（清单里的哈希 = 源文件哈希）", () => {
	const src = writeFakeSource(tempDir());
	const dest = join(tempDir(), "ext");
	const copy = copyExternalTree({ sourceRoot: src, destRoot: dest, version: "1.2.0", now: Date.UTC(2026, 11, 7), deps: { fs: REAL_FS } });
	assert(copy.ok === true, `复制失败：${copy.stage} ${copy.error}`);
	const manifest = readExternalManifest({ externalRoot: dest, deps: { fs: REAL_FS } });
	assert(manifest !== null, "缺清单");
	for (const [rel, hash] of Object.entries(manifest.files)) {
		assert(readFileSync(join(src, rel)).equals(readFileSync(join(dest, rel))), `内容不一致：${rel}`);
		eq(hash, sha256(readFileSync(join(src, rel))), `清单哈希 ${rel}`);
	}
	eq(manifest.version, "1.2.0", "清单版本");
	assert(existsSync(join(dest, EXTERNAL_MANIFEST_NAME)), "清单文件应落盘");
	assert(!existsSync(join(dest, "test")), "不该复制 test/");
});

// ── ④ external=ok|missing|stale 三方比对 ────────────────────────────────────
await check("externalStatus：复制后 → ok（版本一致 + 逐文件 sha256 与源副本一致）", () => {
	const src = writeFakeSource(tempDir());
	const dest = join(tempDir(), "ext");
	copyExternalTree({ sourceRoot: src, destRoot: dest, version: "1.2.0", deps: { fs: REAL_FS } });
	const status = externalStatus({ externalRoot: dest, selfVersion: "1.2.0", sourceRoot: src, deps: { fs: REAL_FS } });
	eq(status.state, "ok", "state");
	eq(status.version, "1.2.0", "version");
	assert(status.files > 0, "文件数");
});
await check("externalStatus：外置缺失 → missing；版本不一致 → stale（带原因）；副本被改坏 → stale", () => {
	const missing = externalStatus({ externalRoot: join(tempDir(), "nope"), selfVersion: "1.2.0", deps: { fs: REAL_FS } });
	eq(missing.state, "missing", "缺失");
	const src = writeFakeSource(tempDir());
	const dest = join(tempDir(), "ext");
	copyExternalTree({ sourceRoot: src, destRoot: dest, version: "1.2.0", deps: { fs: REAL_FS } });
	const staleVersion = externalStatus({ externalRoot: dest, selfVersion: "9.9.9", sourceRoot: src, deps: { fs: REAL_FS } });
	eq(staleVersion.state, "stale", "版本不一致");
	assert(/版本不一致/.test(staleVersion.reason), `原因应含版本不一致：${staleVersion.reason}`);
	writeFileSync(join(dest, "bin", "open-boot.mjs"), "// tampered\n", "utf8");
	const tampered = externalStatus({ externalRoot: dest, selfVersion: "1.2.0", sourceRoot: src, deps: { fs: REAL_FS } });
	eq(tampered.state, "stale", "被改坏");
	assert(/不一致/.test(tampered.reason), `原因应含不一致：${tampered.reason}`);
});
await check("externalStatus：坏 package.json / 缺清单 → stale（坏副本可被识别，不会当成 ok）", () => {
	const src = writeFakeSource(tempDir());
	const dest = join(tempDir(), "ext");
	copyExternalTree({ sourceRoot: src, destRoot: dest, version: "1.2.0", deps: { fs: REAL_FS } });
	writeFileSync(join(dest, "package.json"), "{ 坏 JSON", "utf8");
	eq(externalStatus({ externalRoot: dest, selfVersion: "1.2.0", deps: { fs: REAL_FS } }).state, "stale", "坏 package.json");
	const dest2 = join(tempDir(), "ext2");
	copyExternalTree({ sourceRoot: src, destRoot: dest2, version: "1.2.0", deps: { fs: REAL_FS } });
	unlinkSync(join(dest2, EXTERNAL_MANIFEST_NAME));
	eq(externalStatus({ externalRoot: dest2, selfVersion: "1.2.0", deps: { fs: REAL_FS } }).state, "stale", "缺清单");
});

// ── ⑤ 原子刷新（含失败注入）────────────────────────────────────────────────
await check("refreshExternal：首次创建 + 版本升级刷新（旧内容被整体替换，临时/备份目录不残留）", () => {
	const parent = tempDir();
	const src = writeFakeSource(tempDir(), { version: "1.2.0" });
	const dest = join(parent, "ext");
	const created = refreshExternal({ sourceRoot: src, externalRoot: dest, version: "1.2.0", deps: { fs: REAL_FS } });
	assert(created.ok === true, `首次创建失败：${created.stage} ${created.error}`);
	eq(created.stage, "created", "首次阶段");
	eq(externalStatus({ externalRoot: dest, selfVersion: "1.2.0", sourceRoot: src, deps: { fs: REAL_FS } }).state, "ok", "创建后状态");
	const src2 = writeFakeSource(tempDir(), { version: "1.2.1" });
	const refreshed = refreshExternal({ sourceRoot: src2, externalRoot: dest, version: "1.2.1", deps: { fs: REAL_FS } });
	assert(refreshed.ok === true, `刷新失败：${refreshed.stage} ${refreshed.error}`);
	eq(refreshed.stage, "refreshed", "刷新阶段");
	eq(externalStatus({ externalRoot: dest, selfVersion: "1.2.1", sourceRoot: src2, deps: { fs: REAL_FS } }).state, "ok", "刷新后状态");
	const leftovers = readdirSync(parent).filter((name) => name.startsWith(`${basename(dest)}.tmp-`) || name.startsWith(`${basename(dest)}.bak-`));
	eq(leftovers, [], "不该残留临时/备份目录");
});
await check("refreshExternal：rename 失败（注入 EBUSY）→ ok=false 且**旧副本原样保留**（只告警不阻断）", () => {
	const parent = tempDir();
	const src = writeFakeSource(tempDir(), { version: "1.2.0" });
	const dest = join(parent, "ext");
	refreshExternal({ sourceRoot: src, externalRoot: dest, version: "1.2.0", deps: { fs: REAL_FS } });
	const before = readFileSync(join(dest, "package.json"), "utf8");
	const badFs = {
		...REAL_FS,
		// 只让"原子切换"的那一步失败（清单 tmp→rename 仍走真实 rename），从而断言旧副本保留 + 临时目录被清
		renameSync: (from, to) => {
			if (String(to).includes(".bak-")) throw new Error("EBUSY（注入）");
			return renameSync(from, to);
		}
	};
	const src2 = writeFakeSource(tempDir(), { version: "1.2.1" });
	const failed = refreshExternal({ sourceRoot: src2, externalRoot: dest, version: "1.2.1", deps: { fs: badFs } });
	eq(failed.ok, false, "失败标记");
	eq(failed.stage, "rename-old", "失败阶段");
	eq(readFileSync(join(dest, "package.json"), "utf8"), before, "旧副本必须原样保留");
	const leftovers = readdirSync(parent).filter((name) => name.startsWith(`${basename(dest)}.tmp-`));
	eq(leftovers, [], "临时目录应被清掉");
});

// ── ⑥ 清理 / 安全闸门 / 外置安装标记 ────────────────────────────────────────
await check("cleanupExternal：删除外置根（不存在=幂等成功）；盘根/主目录拒绝", () => {
	const ext = join(tempDir(), "ext");
	mkdirSync(join(ext, "bin"), { recursive: true });
	writeFileSync(join(ext, "package.json"), "{}", "utf8");
	const removed = cleanupExternal({ externalRoot: ext, deps: { fs: REAL_FS } });
	eq(removed.ok, true, "删除");
	eq(removed.removed, true, "removed");
	assert(!existsSync(ext), "目录应被删除");
	const again = cleanupExternal({ externalRoot: ext, deps: { fs: REAL_FS } });
	eq(again.ok, true, "幂等");
	eq(again.removed, false, "幂等 removed");
	// 盘根 / 主目录的「绝对路径」形态随宿主：Windows = C:\ 与 C:\Users\u；POSIX = / 与 /home/u
	const win = process.platform === "win32";
	const rootGuard = win ? "C:\\" : "/";
	const userHome = win ? "C:\\Users\\u" : "/home/u";
	eq(isSafeExternalRoot(rootGuard, { home: userHome }).ok, false, "盘根");
	eq(isSafeExternalRoot(userHome, { home: userHome }).ok, false, "主目录");
	eq(cleanupExternal({ externalRoot: rootGuard, deps: { fs: REAL_FS }, home: userHome }).ok, false, "盘根删除必须拒绝");
});
await check("外置安装标记：写入/读回/坏 JSON → null；profile 归属字段可判定", () => {
	const ext = tempDir();
	const written = writeExternalMarker({ externalRoot: ext, marker: { profile: "C:\\p", port: 3081, version: "1.2.0" }, deps: { fs: REAL_FS } });
	eq(written.ok, true, "写入");
	assert(existsSync(join(ext, EXTERNAL_INSTALL_NAME)), "标记文件");
	const read = readExternalMarker({ externalRoot: ext, deps: { fs: REAL_FS } });
	eq(read.profile, "C:\\p", "profile");
	eq(read.port, 3081, "port");
	writeFileSync(join(ext, EXTERNAL_INSTALL_NAME), "{ 坏", "utf8");
	eq(readExternalMarker({ externalRoot: ext, deps: { fs: REAL_FS } }), null, "坏 JSON");
});

// ── ⑦ open-boot 接线：parseArgs / 外置 .vbs / install / uninstall ───────────
let openBoot = null;
await check("bin/open-boot.mjs 可被 import（DSH_LAUNCHER_IMPORT_ONLY=1，不就地起服务）", async () => {
	process.env.DSH_LAUNCHER_IMPORT_ONLY = "1";
	try { openBoot = await import("../bin/open-boot.mjs"); }
	finally { delete process.env.DSH_LAUNCHER_IMPORT_ONLY; }
	assert(openBoot !== null && typeof openBoot.parseArgs === "function", "import 失败");
});
await check("parseArgs：--external-dir 绝对化；--profile-name 按 DSH_HOME 解析 profile；互斥/非法名 → 用法错误", () => {
	const prev = process.env.DSH_HOME;
	try {
		// DSH_HOME 与相对路径解析都用宿主 path：Windows 盘符路径只在 Windows 上有意义，POSIX 用 /data 形态。
		const win = process.platform === "win32";
		const dshHome = win ? "E:\\h\\.dsh" : "/data/h/.dsh";
		const sep = win ? "\\" : "/";
		process.env.DSH_HOME = dshHome;
		const parsed = openBoot.parseArgs(["--external-dir", "rel/ext", "--install-autostart", "--profile-name", "web"]);
		assert(parsed.usageError === null, `用法错误：${parsed.usageError}`);
		assert(resolve(parsed.externalDir) === parsed.externalDir && parsed.externalDir.endsWith(`rel${sep}ext`), `externalDir=${parsed.externalDir}`);
		eq(parsed.profileName, "web", "profileName");
		eq(parsed.profile, join(dshHome, "profiles", "web"), "profile");
		assert(typeof openBoot.parseArgs(["--profile", "C:\\p", "--profile-name", "web"]).usageError === "string", "--profile 与 --profile-name 必须互斥");
		assert(typeof openBoot.parseArgs(["--profile-name", "a/b"]).usageError === "string", "带路径分隔符的 profile 名必须拒绝");
		assert(typeof openBoot.parseArgs(["--profile-name", "../web"]).usageError === "string", ".. 必须拒绝");
	} finally {
		if (prev === void 0) delete process.env.DSH_HOME; else process.env.DSH_HOME = prev;
	}
});
await check("buildShimLines：外置形态 → 脚本在 base\\bin\\open-boot.mjs、profile 用 --profile-name（正文纯 ASCII）", () => {
	const lines = openBoot.buildShimLines({ port: 3081 }, "supervise", { scriptRel: "\\bin\\open-boot.mjs", profileToken: "--profile-name web" });
	assert(lines.every((line) => /^[\x00-\x7F]*$/.test(line)), `正文必须纯 ASCII：${lines.join(" | ")}`);
	assert(lines.some((line) => line.includes("script = base & \"\\bin\\open-boot.mjs\"")), "脚本相对路径");
	assert(lines.some((line) => line.includes("--profile-name web") && line.includes("--port 3081")), "命令行");
	// node 行合法内嵌 process.execPath（macOS runner 为 /Users/runner/...）；其余行不得含用户/profile 绝对路径。
	const withoutNodeLine = lines.filter((line) => !/^\s*node\s*=/.test(line));
	assert(!withoutNodeLine.some((line) => /Users[\\/]|AppData[\\/]/.test(line)), "不得内嵌绝对路径");
});

/** 跑一遍完整 install（假注册表 + 临时外置根 + 假包源），返回现场。 */
function runInstall({ profile, externalDir, sourceRoot, version = "1.2.0", env = {}, home = tempDir(), extra = {} }) {
	const store = { value: null };
	const args = openBoot.parseArgs(["--install-autostart", "--port", "34081"]);
	args.profile = profile;
	args.profileName = null;
	const result = openBoot.installAutostart(args, {
		platform: "win32", externalDir, sourceRoot, version, env, home,
		allowTestScope: true, regAdd: fakeRegAdd(store), ...extra
	});
	return { result, store, args };
}
await check("installAutostart（E1 接线）：Run 值指向外置 .vbs；最小运行集复制到外置根；外置 .vbs 纯 ASCII 且用 --profile-name", () => {
	const home = tempDir();
	const profile = writeProfile(join(home, "profiles", "web"));
	const src = writeFakeSource(tempDir(), { version: "1.2.0" });
	const ext = join(tempDir(), "ext");
	const { result, store } = runInstall({ profile, externalDir: ext, sourceRoot: src, env: { DSH_HOME: home }, home });
	assert(result.ok === true, `安装失败：${result.message}`);
	assert(result.external?.ok === true, `外置副本应就绪：${result.external?.reason}`);
	assert(store.value.includes(externalShimPath(ext, "autostart")), `Run 值应指向外置 .vbs：${store.value}`);
	assert(existsSync(join(ext, "package.json")) && existsSync(join(ext, "bin", "open-boot.mjs")), "外置副本应含最小运行集");
	assert(existsSync(externalShimPath(ext, "autostart")) && existsSync(externalShimPath(ext, "ui")), "外置 .vbs 应落盘");
	const bytes = readFileSync(externalShimPath(ext, "autostart"));
	assert(bytes.every((byte) => byte < 0x80), "外置 .vbs 必须纯 ASCII（WSH 按 ANSI 读）");
	const text = bytes.toString("ascii");
	assert(text.includes("--profile-name web"), `外置 .vbs 应用 --profile-name：${text.split("\r\n").find((line) => line.includes("sh.Run"))}`);
	assert(existsSync(join(profile, "open-boot-autostart.vbs")), "profile 内 shim 仍保留（回落用）");
	const marker = openBoot.readAutostartMarker(profile);
	assert(marker !== null && marker.externalRoot === ext, `安装标记应记录外置根：${JSON.stringify(marker)}`);
	const extMarker = readExternalMarker({ externalRoot: ext, deps: { fs: REAL_FS } });
	assert(extMarker !== null && extMarker.profile === profile, "外置根标记应记录 profile");
});
await check("installAutostart（E1）：非规范但纯 ASCII 的 profile → 外置 .vbs 内嵌绝对路径（仍纯 ASCII）；中文 DSH_HOME 的规范 profile 仍用 --profile-name", () => {
	const src = writeFakeSource(tempDir());
	// ① 非规范 ASCII 路径
	const profileA = writeProfile(join(tempDir(), "custom-profile"));
	const extA = join(tempDir(), "extA");
	const a = runInstall({ profile: profileA, externalDir: extA, sourceRoot: src, env: {}, home: tempDir() });
	assert(a.result.ok === true, `安装失败：${a.result.message}`);
	const textA = readFileSync(externalShimPath(extA, "autostart")).toString("ascii");
	assert(textA.includes(`--profile ""${profileA}""`), `应内嵌绝对路径：${textA.split("\r\n").find((line) => line.includes("sh.Run"))}`);
	// ② 中文 DSH_HOME 下的规范 profile（名字 web 是 ASCII）
	const zhHome = join(tempDir(), "用户", "ds云");
	mkdirSync(zhHome, { recursive: true });
	const profileB = writeProfile(join(zhHome, "profiles", "web"));
	const extB = join(tempDir(), "extB");
	const b = runInstall({ profile: profileB, externalDir: extB, sourceRoot: src, env: { DSH_HOME: zhHome }, home: zhHome });
	assert(b.result.ok === true, `安装失败：${b.result.message}`);
	const bytes = readFileSync(externalShimPath(extB, "autostart"));
	assert(bytes.every((byte) => byte < 0x80), "中文 home 下外置 .vbs 仍必须纯 ASCII");
	assert(bytes.toString("ascii").includes("--profile-name web"), "应改用 --profile-name 而不是写中文绝对路径");
});
await check("installAutostart（E1）：已有墓碑时安装 → 墓碑被清除（显式安装 = 重新允许自启）", () => {
	const home = tempDir();
	const profile = writeProfile(join(home, "profiles", "web"));
	writeFileSync(join(profile, "autostart.disabled"), "# 旧墓碑\n", "utf8");
	const ext = join(tempDir(), "ext");
	const { result } = runInstall({ profile, externalDir: ext, sourceRoot: writeFakeSource(tempDir()), env: { DSH_HOME: home }, home });
	assert(result.ok === true, `安装失败：${result.message}`);
	assert(!existsSync(join(profile, "autostart.disabled")), "安装成功后墓碑应被清除");
});
await check("uninstallAutostart（E1/E2）：删除外置根 + 写墓碑 + 清安装标记 + 删 profile 内 shim（假注册表注入）", () => {
	const home = tempDir();
	const profile = writeProfile(join(home, "profiles", "web"));
	const ext = join(tempDir(), "ext");
	const installed = runInstall({ profile, externalDir: ext, sourceRoot: writeFakeSource(tempDir()), env: { DSH_HOME: home }, home });
	assert(installed.result.ok === true && existsSync(ext), "前置：安装成功");
	const args = openBoot.parseArgs(["--uninstall-autostart", "--port", "34081"]);
	args.profile = profile;
	const removed = openBoot.uninstallAutostart(args, { removeRunValues: noopRemoveRun });
	assert(removed.ok === true, `卸载失败：${removed.message}`);
	assert(!existsSync(ext), "外置根应被清理");
	assert(existsSync(join(profile, "autostart.disabled")), "应写墓碑（自愈不得复活）");
	assert(!existsSync(join(profile, ".drydock", "autostart-installed.json")), "安装标记应被清除");
	assert(!existsSync(join(profile, "open-boot-autostart.vbs")) && !existsSync(join(profile, "open-boot-ui.vbs")), "profile 内 shim 应删除");
	const again = openBoot.uninstallAutostart(args, { removeRunValues: noopRemoveRun });
	assert(again.ok === true, "幂等：重复卸载仍 exit 0");
});
await check("uninstallLauncher（--uninstall 接线）：清理本 profile 的外置根 + 装过自启时写墓碑（归属校验注入，不碰真实进程/注册表）", async () => {
	const home = tempDir();
	const profile = writeProfile(join(home, "profiles", "web"));
	const ext = join(tempDir(), "ext");
	const installed = runInstall({ profile, externalDir: ext, sourceRoot: writeFakeSource(tempDir()), env: { DSH_HOME: home }, home });
	assert(installed.result.ok === true && existsSync(ext), "前置：安装成功");
	const args = openBoot.parseArgs(["--uninstall", "--port", "34081"]);
	args.profile = profile;
	const probes = { portOwner: () => ({ ok: true, pid: null, reason: null }), processImage: () => ({ ok: true, image: null, reason: null }), isAlive: () => false };
	const result = await openBoot.uninstallLauncher(args, probes, { removeRunValues: noopRemoveRun });
	eq(result.exitCode, 0, `exitCode（消息：${result.message.replace(/\n/g, " | ").slice(0, 300)}）`);
	assert(!existsSync(ext), "外置根应被 --uninstall 清理");
	assert(existsSync(join(profile, "autostart.disabled")), "装过自启的 profile 在 --uninstall 后应留墓碑");
	assert(result.externalCleanups.some((item) => item.removed === true), "结果里应报告外置清理");
});
await check("uninstallLauncher：从没装过自启的 profile → 只做清理，**不新建任何文件**（t20 冻结契约）", async () => {
	const profile = writeProfile(join(tempDir(), "never-installed"));
	const before = readdirSync(profile).sort();
	const args = openBoot.parseArgs(["--uninstall", "--port", "34081"]);
	args.profile = profile;
	const probes = { portOwner: () => ({ ok: true, pid: null, reason: null }), processImage: () => ({ ok: true, image: null, reason: null }), isAlive: () => false };
	const result = await openBoot.uninstallLauncher(args, probes, { removeRunValues: noopRemoveRun });
	eq(result.exitCode, 0, "exitCode");
	eq(readdirSync(profile).sort(), before, `不该新建文件（实际：${readdirSync(profile).join(",")}）`);
	assert(!existsSync(join(profile, ".drydock")), "不该新建 .drydock/");
});
await check("自愈接线（E2 真实 repair）：删掉 .vbs 后 1 个心跳内重建（重建动作 = installAutostart，注册表注入）", async () => {
	if (process.platform !== "win32") return "[SKIP] E2 自愈依赖 Windows .vbs/注册表语义（开机自启仅 Windows；POSIX 使用 --supervise）";
	const home = tempDir();
	const profile = writeProfile(join(home, "profiles", "web"));
	const ext = join(tempDir(), "ext");
	const src = writeFakeSource(tempDir(), { version: "1.2.0" });
	const env = { DSH_HOME: home };
	const store = { value: null };
	const args = openBoot.parseArgs(["--supervise", "--port", "34081"]);
	args.profile = profile;
	const installed = runInstall({ profile, externalDir: ext, sourceRoot: src, env, home });
	assert(installed.result.ok === true && installed.store.value !== null, "前置：安装成功");
	store.value = installed.store.value;
	// 故障现场：外置 .vbs + profile 内 .vbs 都被删（2026-12-07 事故形态）
	unlinkSync(externalShimPath(ext, "autostart"));
	unlinkSync(join(profile, "open-boot-autostart.vbs"));
	const probesFor = () => openBoot.probeAutostartForHeal(args, {
		regQuery: () => ({ status: 0, value: store.value }),
		fileExists: existsSync,
		readShimText: (path) => readFileSync(path, "ascii"),
		portOwner: () => process.pid,
		selfPid: process.pid
	});
	assert(probesFor().shimExists === false || probesFor().openBootExists === false, "前置：探针应看到缺失");
	const first = await openBoot.maybeHealAutostart(args, {
		now: Date.UTC(2026, 11, 7), installed: true, appendHealth: () => true, writeState: false,
		probes: probesFor(),
		installDeps: { platform: "win32", env, home, externalDir: ext, sourceRoot: src, version: "1.2.0", allowTestScope: true, regAdd: (value) => { store.value = value; return { status: 0 }; } }
	});
	eq(first.action, "repair", "action");
	assert(first.repaired === true, "应重建成功");
	assert(existsSync(join(profile, "open-boot-autostart.vbs")) && existsSync(join(profile, "open-boot-ui.vbs")), "profile 内 shim 应重建");
	assert(existsSync(externalShimPath(ext, "autostart")), "外置 .vbs 应重建");
	assert(store.value.includes(externalShimPath(ext, "autostart")), `Run 值应重建为外置 .vbs：${store.value}`);
	const second = await openBoot.maybeHealAutostart(args, {
		now: Date.UTC(2026, 11, 7) + 60 * 1000, installed: true, appendHealth: () => true, writeState: false, probes: probesFor()
	});
	eq(second.action, "none", "修复后下一拍应健康（不重复修）");
});

await check("自愈联动：卸载（墓碑存在）后即使自启故障，maybeHealAutostart 也不复活（repair 零调用）", async () => {
	const home = tempDir();
	const profile = writeProfile(join(home, "profiles", "web"));
	const ext = join(tempDir(), "ext");
	runInstall({ profile, externalDir: ext, sourceRoot: writeFakeSource(tempDir()), env: { DSH_HOME: home }, home });
	const args = openBoot.parseArgs(["--uninstall-autostart", "--port", "34081"]);
	args.profile = profile;
	openBoot.uninstallAutostart(args, { removeRunValues: noopRemoveRun });
	let repairs = 0;
	const cycle = await openBoot.maybeHealAutostart(args, {
		now: Date.UTC(2026, 11, 7), installed: true, appendHealth: () => true, writeState: false,
		probes: { runValue: null, shimPath: null, shimExists: false, shimTarget: null, openBootPath: null, openBootExists: false, lockPort: 34981, lockOwner: 1, selfPid: 1 },
		repair: () => { repairs += 1; return { ok: true, newValue: "rebuilt" }; }
	});
	eq(cycle.action, "skip", "action");
	eq(cycle.reason, "tombstoned", "reason");
	eq(repairs, 0, "repair 调用次数");
});

// ── 汇总 ────────────────────────────────────────────────────────────────────
for (const dir of tempDirs) {
	try { rmSync(dir, { recursive: true, force: true }); } catch { /* 临时目录清理尽力而为 */ }
}
const failed = results.filter((item) => !item.ok);
for (const item of results) {
	console.log(`${item.ok ? "✔" : "✘"} ${item.name}${item.detail && !item.ok ? `\n     ${String(item.detail).slice(0, 500)}` : ""}`);
}
console.log(`\n${results.length - failed.length}/${results.length} 通过${failed.length > 0 ? `，${failed.length} 个失败` : ""}`);
process.exitCode = failed.length === 0 ? 0 : 1;
