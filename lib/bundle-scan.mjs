/**
 * bundle-scan.mjs — bundle 可解析性判定的共享实现（1.3.0 B1）。
 *
 * 为什么单独成文件：`lib/preflight.mjs`（启动器/自检）与 `lib/index.js`（host 的
 * verifyProfileNow / fixProfile）各有一份 `resolveBundleExportsPatch`；桌面宿主把官方
 * experimental bundle 放在 `app.asar/dsh/node_modules`（或 loose resources）里，两处都必须
 * 追加同一套桌面 resources 扫描，否则会出现「一边正常、一边误隔离」的漂移。
 * host 侧只允许白名单内的本地依赖（`test/test-isolation.mjs`），而 preflight.mjs 自身会引入
 * 桌面探测模块（host-descriptor / diagnostics），因此把共享的只读扫描抽到这里：
 *   - `desktopResourcesDirs` / `desktopBundleCandidates` 是纯路径计算，不做 IO；
 *   - `resolveBundleFromDesktop` 只读 `package.json` 与 asar 归档条目（1 MiB 上限），
 *     无网络、无进程、无写盘；普通 Node / web 进程没有 resources 候选时恒返回 false。
 *
 * 规则与 `lib/diagnostics.mjs` 的 `defaultResourcesDirs()` 保持一致：
 * `DSH_DESKTOP_RESOURCES_DIR` > `process.resourcesPath` > 桌面壳可执行文件旁的 `resources`。
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { readArchiveEntry } from "./desktop-runtime.mjs";

/** 归档内 bundle 的 package.json 读取上限：1 MiB（正常 manifest 只有几 KiB）。 */
export const BUNDLE_MANIFEST_MAX_BYTES = 1024 * 1024;

/** bundle 判定（preflight 与 lib/index.js 共用，避免两份实现漂移）。 */
export function isResolvableBundleManifest(manifest, bundle) {
	return manifest?.name === bundle && manifest?.dsh?.bundle?.patch !== void 0;
}

/** `~` / `~/x` / `~\x` 展开；其余原样返回。 */
function expandTilde(value, homeDir) {
	const raw = String(value ?? "").trim();
	if (raw === "") return "";
	if (raw === "~") return homeDir;
	if (raw.startsWith("~/") || raw.startsWith("~\\")) return join(homeDir, raw.slice(2));
	return raw;
}

/** `execPath` 是否像桌面壳（而不是 node.exe）；与 diagnostics.looksLikeDesktopExecutable 同口径。 */
function looksLikeDesktopExecutable(execPath) {
	if (typeof execPath !== "string" || execPath === "") return false;
	const base = basename(execPath).toLowerCase();
	if (base === "node" || base === "node.exe" || base === "nodejs" || base === "nodejs.exe") return false;
	return /(?:dsh|deepseek|harness|electron)/.test(base);
}

/**
 * 桌面宿主 resources 候选目录（纯函数，不做 IO；普通 Node 进程通常为空）。
 * @returns {string[]}
 */
export function desktopResourcesDirs({
	env = process.env,
	homeDir = homedir(),
	platform = process.platform,
	execPath = process.execPath,
	resourcesPath = process.resourcesPath
} = {}) {
	const out = [];
	const push = (dir) => {
		if (!dir) return;
		const expanded = expandTilde(dir, homeDir);
		if (expanded === "") return;
		const absolute = resolve(expanded);
		if (!out.some((existing) => existing.toLowerCase() === absolute.toLowerCase())) out.push(absolute);
	};
	push(env.DSH_DESKTOP_RESOURCES_DIR);
	if (typeof resourcesPath === "string") push(resourcesPath);
	if (looksLikeDesktopExecutable(execPath)) {
		const exeDir = dirname(execPath);
		push(join(exeDir, "resources"));
		if (platform === "darwin") push(join(dirname(exeDir), "Resources"));
		if (platform === "linux") push(join(exeDir, "resources"));
	}
	return out;
}

/**
 * 桌面宿主 resources 的 bundle 候选：先 loose 目录，再 app.asar 归档内条目。
 *
 * 官方桌面 0.2.2-rc.5 把 `@deepseek-ai/dsh-experimental-plugin-market-bundle` 与
 * `@deepseek-ai/dsh-experimental-forge-bundle` 放在 `app.asar/dsh/node_modules`（归档内），
 * 社区改造版可能放在归档根 `node_modules` 或直接 loose 目录里。
 * 没有 resources 候选时返回空数组 —— web / 普通 Node 行为原样。
 *
 * @param {string} bundle - Bundle 名称
 * @param {{env?: object}} [options]
 * @returns {Array<{kind: "loose", dir: string} | {kind: "archive", archive: string, entryPath: string}>}
 */
export function desktopBundleCandidates(bundle, { env = process.env, ...rest } = {}) {
	const rel = bundle.startsWith("@") ? bundle.split("/").slice(0, 2).join("/") : bundle.split("/")[0];
	const out = [];
	for (const resources of desktopResourcesDirs({ env, ...rest })) {
		out.push({ kind: "loose", dir: join(resources, "app.asar.unpacked", "dsh", "node_modules", rel) });
		out.push({ kind: "loose", dir: join(resources, "dsh", "node_modules", rel) });
		out.push({ kind: "loose", dir: join(resources, "node_modules", rel) });
		const archive = join(resources, "app.asar");
		out.push({ kind: "archive", archive, entryPath: `dsh/node_modules/${rel}/package.json` });
		out.push({ kind: "archive", archive, entryPath: `node_modules/${rel}/package.json` });
	}
	return out;
}

/**
 * 从桌面宿主 resources（loose / app.asar 归档）解析 bundle。
 * 归档损坏、条目越界/超限、读不到：一律继续下一个候选；全部不中返回 `false`（绝不抛错）。
 * @param {string} bundle - Bundle 名称
 * @param {{env?: object}} [options]
 * @returns {boolean}
 */
export function resolveBundleFromDesktop(bundle, { env = process.env, ...rest } = {}) {
	for (const candidate of desktopBundleCandidates(bundle, { env, ...rest })) {
		try {
			if (candidate.kind === "archive") {
				const entry = readArchiveEntry(candidate.archive, candidate.entryPath, BUNDLE_MANIFEST_MAX_BYTES);
				if (entry === null) continue;
				if (isResolvableBundleManifest(JSON.parse(entry.head), bundle)) return true;
			} else {
				const manifest = JSON.parse(readFileSync(join(candidate.dir, "package.json"), "utf8"));
				if (isResolvableBundleManifest(manifest, bundle)) return true;
			}
		} catch { /* 归档损坏 / 包不可读 → 按未解析继续 */ }
	}
	return false;
}
