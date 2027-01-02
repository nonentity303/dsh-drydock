// test-bundle.mjs — 模拟浏览器端 DSH 客户端模块加载器，验证 bundle 契约
// 用法: node test-bundle.mjs [path-to-client.js]
//
// 参数处理（t13）：只认**位置参数** <path-to-client.js>。`-` 开头的开关一律忽略并提示一行 ——
// 旧写法 `process.argv[2] ?? "lib/client.js"` 会把 `--strict`（test-launcher.mjs 的开关）当成文件路径，
// 于是 `node test-bundle.mjs --strict` → ENOENT → exit 1，把下游（CI/人肉复核）带沟里。
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";

const require = createRequire(import.meta.url);
const argv = process.argv.slice(2);
const unknownFlags = argv.filter((a) => a.startsWith("-"));
if (unknownFlags.includes("--help") || unknownFlags.includes("-h")) {
	console.log("用法: node test-bundle.mjs [path-to-client.js]（默认 lib/client.js）");
	process.exit(0);
}
if (unknownFlags.length > 0) {
	console.warn(`提示：test-bundle 不认该参数（${unknownFlags.join(" ")}；\`--strict\` 是 test-launcher.mjs 的开关），已按默认模式运行。`);
	console.warn("用法: node test-bundle.mjs [path-to-client.js]（默认 lib/client.js）");
}
const file = argv.find((a) => !a.startsWith("-")) ?? "lib/client.js";
// lib/client.js 是**构建产物，从 1.0.5 起不入库**（.gitignore）：新克隆的仓库直接单跑本文件会缺产物。
if (file === "lib/client.js" && !existsSync(file)) {
	console.error("[错误] 缺 lib/client.js：它是构建产物、已不入库。先跑 `node build.mjs`（或直接 `npm test`，会先构建）。");
	process.exit(1);
}
const code = readFileSync(file, "utf8");

let handoff = null;
const sandbox = {
	window: {
		__ModuleLoader__: {
			load: (h) => {
				handoff = h;
			}
		}
	},
	require: (id) => ({ __stub: id }),
	console,
	setTimeout,
	clearTimeout,
	URL
};
vm.createContext(sandbox);

try {
	vm.runInContext(code, sandbox, { filename: file });
} catch (error) {
	console.error("SYNTAX/EVAL ERROR:", error.message);
	process.exit(1);
}

if (!handoff) {
	console.error("FAIL: bundle did not call window.__ModuleLoader__.load");
	process.exit(1);
}
if (handoff.id !== "dsh-drydock") {
	console.error(`FAIL: registered id ${handoff.id}, expected dsh-drydock`);
	process.exit(1);
}
if (typeof handoff.factory !== "function") {
	console.error("FAIL: handoff.factory is not a function");
	process.exit(1);
}

// 用真实模块解析执行 factory（react 等 external 由宿主模块表提供，本地用 node_modules 模拟）
const exported = handoff.factory((id) => {
	try {
		return require(id);
	} catch {
		return { __stub: id };
	}
});

if (typeof exported?.apply !== "function") {
	console.error("FAIL: bundle exports no apply() — got", Object.keys(exported ?? {}));
	process.exit(1);
}
if (!Array.isArray(exported.inject)) {
	console.error("FAIL: bundle exports no inject[]");
	process.exit(1);
}
console.log("CONTRACT OK:");
console.log("  id      =", handoff.id);
console.log("  inject  =", JSON.stringify(exported.inject));
console.log("  exports =", Object.keys(exported).join(", "));

// ---- 远端契约（TYPERT_REMOTE）：marketSearch / marketInstall（1.1.6：目录 → 搜索）
const { TYPERT_REMOTE } = await import("../lib/remote.js");
const methods = new Map(TYPERT_REMOTE.descriptors.map((d) => [d.method, d]));

// ---- W3（1.2.4）：客户端线格式描述符（lib/remote-wire.mjs，无 zod）必须与宿主 zod 描述符逐项一致；
// client.js 产物不得再含 zod（这是 W3 去 zod 的核心目标，防回退）。
{
	const { TYPERT_REMOTE: LIGHT_REMOTE } = await import("../lib/remote-wire.mjs");
	const light = LIGHT_REMOTE.descriptors;
	const host = TYPERT_REMOTE.descriptors;
	const w3Failures = [];
	if (LIGHT_REMOTE.package !== TYPERT_REMOTE.package) w3Failures.push(`package 不一致：${LIGHT_REMOTE.package} vs ${TYPERT_REMOTE.package}`);
	if (light.length !== host.length) w3Failures.push(`描述符数量不一致：light=${light.length} host=${host.length}`);
	const minCount = Math.min(light.length, host.length);
	for (let i = 0; i < minCount; i += 1) {
		const a = light[i];
		const b = host[i];
		if (a.method !== b.method || a.id !== b.id || a.service !== b.service || a.namespace !== b.namespace) {
			w3Failures.push(`#${i} 标识不一致：${a.method}/${a.id} vs ${b.method}/${b.id}`);
			continue;
		}
		if (JSON.stringify(a.invocation) !== JSON.stringify(b.invocation)) w3Failures.push(`${a.method} invocation 不一致`);
		const wireOf = (d) => d.parameters.map((p) => [p.name, p.wire, p.source, p.codec.mode, p.codec.typeSymbol]);
		if (JSON.stringify(wireOf(a)) !== JSON.stringify(wireOf(b))) w3Failures.push(`${a.method} 参数不一致：${JSON.stringify(wireOf(a))} vs ${JSON.stringify(wireOf(b))}`);
		if (a.result.mode !== b.result.mode || a.result.typeSymbol !== b.result.typeSymbol) w3Failures.push(`${a.method} 结果不一致：${a.result.typeSymbol} vs ${b.result.typeSymbol}`);
		// 0.2.2 的 typert registry（validateCodec）要求 strict codec 有 create() 工厂，否则
		// ctx.remote.$mount() 抛 "strict codec has no create() factory"，整个客户端 apply 中断
		// （2026-12-16 真机回归：3080 上管理器页面消失）。create() 必须存在但必须是无 zod 的轻量实现。
		if (typeof a.result.create !== "function") w3Failures.push(`${a.method} result 缺 create() 工厂（0.2.2 typert registry 会拒绝 $mount）`);
		for (const p of a.parameters) {
			if (typeof p.codec.create !== "function") w3Failures.push(`${a.method} 参数 ${p.name} 缺 create() 工厂（0.2.2 typert registry 会拒绝 $mount）`);
		}
		// 确保 create() 不依赖 zod：返回对象不应带 zod 内部标记
		const probe = a.result.create();
		if (!probe || typeof probe.parse !== "function" || probe._def !== undefined || probe._zod !== undefined) {
			w3Failures.push(`${a.method} result.create() 不是轻量透传 schema（可能引入了 zod）`);
		}
	}
	const decodedWire = code.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
	const zodHits = (decodedWire.match(/ZodType|ZodError|zod\/v4|zod-core/g) ?? []).length;
	if (zodHits > 0) w3Failures.push(`client.js 仍含 zod 痕迹 ${zodHits} 处`);
	if (!decodedWire.includes("marketInstall")) w3Failures.push("client.js 缺 marketInstall（线格式描述符未进包？）");
	if (w3Failures.length > 0) {
		console.error("W3 WIRE FAIL:\n - " + w3Failures.join("\n - "));
		process.exit(1);
	}
	console.log(`W3 WIRE OK: 客户端线格式描述符 ${light.length} 个与宿主 zod 描述符一致；client.js 无 zod 痕迹`);
}
// ---- W13（1.2.4）：市场页 README/仓库入口与自荐提示条进包（纯函数模块被 client.js 引用）
{
	const w13Failures = [];
	const decoded = code.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
	for (const needle of ["dsh-drydock.marketPromo.v1", "data-market-promo", "https://github.com/nonentity303/dsh-drydock", "https://www.npmjs.com/package/", "noopener noreferrer"]) {
		if (!decoded.includes(needle)) w13Failures.push(`client.js 缺 ${needle}（W13 市场入口/提示条未进包？）`);
	}
	for (const key of ["marketReadme", "marketPromoText", "marketPromoDismissForever", "marketPromoDismissSession"]) {
		const occurrences = decoded.split(`${key}:`).length - 1;
		if (occurrences < 2) w13Failures.push(`client.js 的 zh/en 字典缺 ${key}（出现 ${occurrences} 次）`);
	}
	if (!decoded.includes("DSH 引擎船坞") || !decoded.includes("DSH engine drydock")) w13Failures.push("client.js 缺 zh/en 自荐提示文案");
	if (w13Failures.length > 0) {
		console.error("W13 BUNDLE FAIL:\n - " + w13Failures.join("\n - "));
		process.exit(1);
	}
	console.log("W13 BUNDLE OK: 市场 README/仓库入口与自荐提示条（含 zh/en 文案与 localStorage 键）已进包");
}
// ---- W14（1.2.4）：市场安装预演 RPC 契约（marketRehearse / marketRehearseStatus / marketCommitInstall）与进包
{
	const w14Failures = [];
	for (const name of ["marketRehearse", "marketRehearseStatus", "marketCommitInstall"]) {
		if (!methods.has(name)) w14Failures.push(`no ${name} descriptor`);
	}
	const rehearse = methods.get("marketRehearse");
	if (rehearse) {
		if (rehearse.parameters.length !== 1 || rehearse.parameters[0].name !== "target") w14Failures.push("marketRehearse should take (target)");
		try {
			rehearse.parameters[0].codec.schema.parse({ name: "dsh-market", npm: "dshmarket", url: "https://github.com/dsh-market/dsh-market", version: "1.2.1" });
		} catch (error) {
			w14Failures.push("marketRehearse target schema rejects version fixture: " + error.message);
		}
		const passFixture = {
			key: "mkt-1", state: "pass", ok: true, phase: "cleanup", ms: 1200, port: 33111, profile: "p",
			spec: "dshmarket@1.2.1", reason: null, logTail: null, startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:00:01.000Z",
			steps: [{ phase: "prepare", ok: true, ms: 5, detail: "" }], packageName: "dshmarket", method: "npm", version: "1.2.1", code: null, expiresAt: "2099-01-01T00:00:00.000Z"
		};
		try {
			rehearse.result.schema.parse(passFixture);
		} catch (error) {
			w14Failures.push("marketRehearse result schema rejects pass fixture: " + error.message);
		}
		for (const state of ["idle", "running", "pass", "fail"]) {
			try {
				rehearse.result.schema.parse({ ...passFixture, state });
			} catch (error) {
				w14Failures.push(`marketRehearse result schema rejects state ${state}: ` + error.message);
			}
		}
		try {
			rehearse.result.schema.parse({ ...passFixture, state: "bogus" });
			w14Failures.push("marketRehearse result schema should reject an unknown state (\"bogus\")");
		} catch { /* expected rejection */ }
	}
	const status = methods.get("marketRehearseStatus");
	if (status && (status.parameters.length !== 1 || status.parameters[0].name !== "key")) w14Failures.push("marketRehearseStatus should take (key)");
	const commit = methods.get("marketCommitInstall");
	if (commit) {
		if (commit.parameters.length !== 1 || commit.parameters[0].name !== "key") w14Failures.push("marketCommitInstall should take (key)");
		try {
			commit.result.schema.parse({ status: "installed", packageName: "dshmarket", url: "https://registry.npmjs.org/dshmarket", method: "npm", message: "ok", code: null });
		} catch (error) {
			w14Failures.push("marketCommitInstall result schema rejects installed fixture: " + error.message);
		}
		try {
			commit.result.schema.parse({ status: "failed", packageName: "dshmarket", url: null, method: "npm", message: "x", code: "commit-failed" });
		} catch (error) {
			w14Failures.push("marketCommitInstall result schema rejects failed+code fixture: " + error.message);
		}
	}
	const decodedW14 = code.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
	if (!decodedW14.includes("marketRehearse")) w14Failures.push("client.js 缺 marketRehearse（预演 RPC 未进包）");
	for (const key of ["marketRehearseDialogTitle", "marketRehearseUnavailable", "marketRehearsePassHint", "marketRehearseInstallNow"]) {
		const occurrences = decodedW14.split(`${key}:`).length - 1;
		if (occurrences < 2) w14Failures.push(`client.js 的 zh/en 字典缺 ${key}（出现 ${occurrences} 次）`);
	}
	if (!decodedW14.includes("预演并安装") || !decodedW14.includes("Rehearse & install")) w14Failures.push("client.js 缺 zh/en 安装预演文案");
	if (w14Failures.length > 0) {
		console.error("W14 BUNDLE FAIL:\n - " + w14Failures.join("\n - "));
		process.exit(1);
	}
	console.log("W14 BUNDLE OK: marketRehearse/marketRehearseStatus/marketCommitInstall 契约与 zh/en 安装预演文案已进包");
}
const failures = [];
if (methods.has("marketCatalog")) failures.push("legacy marketCatalog descriptor still present");

const searchDesc = methods.get("marketSearch");
if (!searchDesc) {
	failures.push("no marketSearch descriptor");
} else {
	// 夹具按宿主真实产物形状写（GitHub 兜底条目也必须是 searchItem 同形：description 字符串、给 repository）
	const searchFixture = {
		query: "wallpaper",
		source: "npm-search",
		hasMore: true,
		notice: null,
		items: [
			{ name: "dsh-wallpaper", version: "0.1.3", npm: "dsh-wallpaper", repository: "git+https://github.com/x/dsh-wallpaper", homepage: null, publisher: "someone", updatedAt: "2026-12-01", description: "Wallpaper engine integration", keywords: ["dsh-plugin", "wallpaper"], stars: null },
			{ name: "owner/repo", version: null, npm: null, repository: "https://github.com/owner/repo", homepage: null, publisher: "owner", updatedAt: "2026-11-30", description: "github fallback entry", keywords: [], stars: 7 }
		]
	};
	try {
		searchDesc.result.schema.parse(searchFixture);
	} catch (error) {
		failures.push("marketSearch schema rejects fixture: " + error.message);
	}
	try {
		searchDesc.parameters[1].codec.schema.parse({ size: 20, from: 0 });
	} catch (error) {
		failures.push("marketSearch options schema rejects fixture: " + error.message);
	}
}

const installDesc = methods.get("marketInstall");if (!installDesc) {
	failures.push("no marketInstall descriptor");
} else {
	const targetFixture = { name: "dsh-market", npm: "dshmarket", url: "https://github.com/dsh-market/dsh-market" };
	try {
		installDesc.parameters[0].codec.schema.parse(targetFixture);
	} catch (error) {
		failures.push("marketInstall target schema rejects fixture: " + error.message);
	}
	const resultFixture = { status: "dry-run", packageName: "dshmarket", url: "https://registry.npmjs.org/dshmarket", method: "npm", message: "ok" };
	try {
		installDesc.result.schema.parse(resultFixture);
	} catch (error) {
		failures.push("marketInstall result schema rejects fixture: " + error.message);
	}
}
if (failures.length > 0) {
	console.error("MARKET CONTRACT FAIL:\n - " + failures.join("\n - "));
	process.exit(1);
}
console.log("MARKET CONTRACT OK: marketSearch/marketInstall schemas accept fixtures");

// ---- 1.1.7 远端契约：更新预演策略（get/setUpdateConfig）+ modShadowTest 的 full 模式参数
{
	const v17 = [];
	const getCfg = methods.get("getUpdateConfig");
	const setCfg = methods.get("setUpdateConfig");
	const modTest = methods.get("modShadowTest");
	if (!getCfg) v17.push("no getUpdateConfig descriptor");
	if (!setCfg) v17.push("no setUpdateConfig descriptor");
	if (!modTest) v17.push("no modShadowTest descriptor");
	else {
		if (!modTest.parameters[1]) v17.push("modShadowTest should accept an options parameter (full mode)");
		else {
			try { modTest.parameters[1].codec.schema.parse({ mode: "full" }); } catch (error) { v17.push("modShadowTest options should accept mode=full: " + error.message); }
			try { modTest.parameters[1].codec.schema.parse(null); } catch (error) { v17.push("modShadowTest options should accept null (old callers): " + error.message); }
			let rejected = false;
			try { modTest.parameters[1].codec.schema.parse({ mode: "off" }); } catch { rejected = true; }
			if (!rejected) v17.push("modShadowTest options must reject unknown modes");
		}
	}
	if (getCfg) {
		try { getCfg.result.schema.parse({ rehearsal: "combined" }); } catch (error) { v17.push("getUpdateConfig result rejects combined: " + error.message); }
		try { getCfg.result.schema.parse({ rehearsal: "full" }); } catch (error) { v17.push("getUpdateConfig result rejects full: " + error.message); }
		let rejected = false;
		try { getCfg.result.schema.parse({ rehearsal: "off" }); } catch { rejected = true; }
		if (!rejected) v17.push("update config schema must reject unknown rehearsal modes (no silent skip)");
	}
	if (setCfg) {
		try { setCfg.parameters[0].codec.schema.parse({ rehearsal: "single" }); } catch (error) { v17.push("setUpdateConfig param rejects single: " + error.message); }
	}
	if (v17.length > 0) {
		console.error("1.1.7 CONTRACT FAIL:\n - " + v17.join("\n - "));
		process.exit(1);
	}
	console.log("1.1.7 CONTRACT OK: update rehearsal config + modShadowTest full mode schema");
}

// ---- entry.origin 契约：快照条目必须携带来源（builtin=架构自带 / user=用户安装）
const listDesc = methods.get("list");
if (!listDesc) {
	console.error("FAIL: no list descriptor");
	process.exit(1);
}
const originFixture = {
	profileName: "web",
	entries: [
		{
			entryId: "e1", configId: "agent", moduleName: "@deepseek-ai/dsh-agent", packageName: "@deepseek-ai/dsh-agent",
			description: "Agent", necessity: "core", enabled: true, phase: "active", error: null,
			protected: true, protectionReason: "x", archived: false, origin: "builtin", source: "npm", sourceOverride: null,
			installedVersion: "1.0.0", latestVersion: null, updateSource: null, needsUpdate: null, managed: false
		},
		{
			entryId: "e2", configId: "community-mod", moduleName: "community-mod", packageName: "community-mod",
			description: "M", necessity: "optional", enabled: false, phase: null, error: null,
			protected: false, protectionReason: null, archived: false, origin: "user", source: "github", sourceOverride: "github",
			installedVersion: null, latestVersion: null, updateSource: null, needsUpdate: null, managed: true
		}
	],
	sources: []
};
try {
	listDesc.result.schema.parse(originFixture);
} catch (error) {
	console.error("FAIL: entry schema rejects origin fixture: " + error.message);
	process.exit(1);
}
const withoutOrigin = { ...originFixture, entries: [originFixture.entries[0]] };
delete withoutOrigin.entries[0].origin;
try {
	listDesc.result.schema.parse(withoutOrigin);
	console.error("FAIL: entry schema accepts an entry WITHOUT origin (contract should require it)");
	process.exit(1);
} catch { /* expected rejection */ }
console.log("ORIGIN CONTRACT OK: entry.origin required (builtin|user)");

// ---- v0.8 契约：事务化卸载 / 影响预览 / 操作历史/撤销 / 来源覆盖 / 场景方案 ----
const v08Checks = [];
// 独立快照：避免复用上方被负向用例 mutate 过的 originFixture
const v08Snapshot = {
	profileName: "web",
	entries: [{
		entryId: "e1", configId: "agent", moduleName: "@deepseek-ai/dsh-agent", packageName: "@deepseek-ai/dsh-agent",
		description: "A", necessity: "core", enabled: true, phase: "active", error: null,
		protected: true, protectionReason: "x", archived: false, origin: "builtin", source: "npm", sourceOverride: null,
		installedVersion: "1.0.0", latestVersion: null, updateSource: null, needsUpdate: null, managed: false
	}],
	sources: []
};

// uninstallPackages：options 参数 + 新结果形态
const uninstallDesc = methods.get("uninstallPackages");
if (!uninstallDesc) {
	v08Checks.push("no uninstallPackages descriptor");
} else {
	if (uninstallDesc.parameters.length !== 2) v08Checks.push("uninstallPackages should take (packageNames, options)");
	try {
		uninstallDesc.parameters[1].codec.schema.parse({ cascade: true });
	} catch (error) {
		v08Checks.push("uninstallPackages options schema rejects {cascade}: " + error.message);
	}
	const itemFixture = {
		packageName: "community-mod", status: "removed", message: "ok",
		affectedEntries: ["community-mod"], removedPatchRows: 2, dependentPackages: [], verifyOk: true, residuals: [], backupPath: null,
		isSelf: false, autostartCleanup: null
	};
	try {
		uninstallDesc.result.schema.parse({ items: [itemFixture], snapshot: v08Snapshot });
	} catch (error) {
		v08Checks.push("uninstallPackages result schema rejects transactional item: " + error.message);
	}
	const rolledBack = { ...itemFixture, status: "rolled-back", verifyOk: false, backupPath: "/x" };
	try {
		uninstallDesc.result.schema.parse({ items: [rolledBack], snapshot: v08Snapshot });
	} catch (error) {
		v08Checks.push("uninstallPackages result schema rejects rolled-back item: " + error.message);
	}
	// L9：自我卸载 + 自启清理三种结果（cleaned/skipped/failed/timeout）都必须能过契约
	for (const cleanup of [
		{ status: "cleaned", exitCode: 0, message: "开机自启已清理（exit 0）", command: "node open-boot.mjs --uninstall --profile /p" },
		{ status: "skipped", exitCode: null, message: "包内启动器不支持 --uninstall（旧版本）", command: null },
		{ status: "failed", exitCode: 1, message: "清理未成功（exit 1，不影响卸载）", command: "node open-boot.mjs --uninstall" },
		{ status: "timeout", exitCode: null, message: "超过 20000ms 未返回，已终止", command: "node open-boot.mjs --uninstall" }
	]) {
		const selfItem = { ...itemFixture, packageName: "dsh-drydock", isSelf: true, autostartCleanup: cleanup };
		try {
			uninstallDesc.result.schema.parse({ items: [selfItem], snapshot: v08Snapshot });
		} catch (error) {
			v08Checks.push(`L9 autostartCleanup(${cleanup.status}) rejected by schema: ` + error.message);
		}
	}
	// 负向：自启清理状态是封闭枚举，拼错的状态必须被拒
	try {
		uninstallDesc.result.schema.parse({ items: [{ ...itemFixture, isSelf: true, autostartCleanup: { status: "done", exitCode: 0, message: "x", command: null } }], snapshot: v08Snapshot });
		v08Checks.push("L9 autostartCleanup should reject an unknown status (\"done\")");
	} catch { /* 期望：schema 拒绝 */ }
}

// uninstallPreview
const previewDesc = methods.get("uninstallPreview");
if (!previewDesc) {
	v08Checks.push("no uninstallPreview descriptor");
} else {
	const previewFixture = {
		packages: [{
			packageName: "community-mod", spec: "^1.0.0", inBundles: true, patchRows: 2,
			affectedEntries: [{ configId: "community-mod", moduleName: "community-mod", enabled: true }],
			dependents: [{ packageName: "dep-mod", type: "dependencies", spec: "^1.0.0" }],
			isSelf: false,
			checks: [
				{ id: "dependency-break", severity: "high", title: "dep-mod 依赖 community-mod", detail: "dep-mod 在 dependencies 里声明了 community-mod@^1.0.0。" },
				{ id: "patch-residue", severity: "warning", title: "patch 残留：insert: id=x", detail: "cordis.patch.yml 里仍有与 community-mod 关联的条目。" },
				{ id: "duplicate-service", severity: "info", title: "重复 service：chat", detail: "卸载后仍有 other-mod 声明同一 service。" }
			],
			verdict: "risky",
			verdictReason: "体检发现 1 项高风险、1 项提示、1 项信息：dep-mod 依赖 community-mod。",
			canUninstall: true
		}]
	};
	try {
		previewDesc.result.schema.parse(previewFixture);
	} catch (error) {
		v08Checks.push("uninstallPreview schema rejects fixture: " + error.message);
	}
	// 三种结论都必须能过契约（safe/caution/risky）
	for (const verdict of ["safe", "caution", "risky"]) {
		try {
			previewDesc.result.schema.parse({ packages: [{ ...previewFixture.packages[0], verdict, checks: [] }] });
		} catch (error) {
			v08Checks.push(`uninstallPreview schema rejects verdict "${verdict}": ` + error.message);
		}
	}
	// 负向：结论是封闭枚举；体检分级也是封闭枚举（拼错的级别必须被拒）
	try {
		previewDesc.result.schema.parse({ packages: [{ ...previewFixture.packages[0], verdict: "danger" }] });
		v08Checks.push("uninstallPreview should reject an unknown verdict (\"danger\")");
	} catch { /* 期望：schema 拒绝 */ }
	try {
		previewDesc.result.schema.parse({ packages: [{ ...previewFixture.packages[0], checks: [{ id: "x", severity: "blocker", title: "t", detail: "d" }] }] });
		v08Checks.push("uninstallPreview should reject an unknown check severity (\"blocker\")");
	} catch { /* 期望：schema 拒绝 */ }
}

// operationHistory + undoOperation
const historyDesc = methods.get("operationHistory");
if (!historyDesc) {
	v08Checks.push("no operationHistory descriptor");
} else {
	const historyFixture = {
		operations: [{
			id: "h1", at: "2026-08-01T00:00:00.000Z", action: "uninstall", label: "卸载 community-mod", detail: null,
			result: "ok", undone: false,
			undo: { type: "restore-files", manifest: "/b.json", patch: "/p.yml", packageName: "community-mod", spec: "^1.0.0", changes: [] }
		}, {
			id: "h2", at: "2026-08-02T00:00:00.000Z", action: "setEnabled", label: "x → 停用", detail: "运行期未收敛，重启后生效",
			result: "ok", undone: true,
			undo: { type: "patch-state", manifest: null, patch: null, packageName: null, spec: null, changes: [{ configId: "c", moduleName: "m", enabled: true }] }
		}]
	};
	try {
		historyDesc.result.schema.parse(historyFixture);
	} catch (error) {
		v08Checks.push("operationHistory schema rejects fixture: " + error.message);
	}
}
const undoDesc = methods.get("undoOperation");
if (!undoDesc) {
	v08Checks.push("no undoOperation descriptor");
} else {
	const undoFixture = { ok: true, message: "已撤销「卸载 community-mod」。", snapshot: v08Snapshot };
	try {
		undoDesc.result.schema.parse(undoFixture);
	} catch (error) {
		v08Checks.push("undoOperation schema rejects fixture: " + error.message);
	}
}

// setSourceOverride 返回快照
const sourceDesc = methods.get("setSourceOverride");
if (!sourceDesc) v08Checks.push("no setSourceOverride descriptor");

// 场景方案
for (const name of ["scenarioList", "scenarioSave", "scenarioUpdate", "scenarioDelete", "scenarioApply"]) {
	if (!methods.has(name)) v08Checks.push(`no ${name} descriptor`);
}
const scenarioDesc = methods.get("scenarioList");
if (scenarioDesc) {
	const scenarioFixture = {
		scenarios: [{
			id: "s1", name: "写作", createdAt: "2026-08-01T00:00:00.000Z", updatedAt: "2026-08-01T00:00:00.000Z",
			states: { "web": true, "verbose": false }, counts: { enabled: 1, disabled: 1 }
		}]
	};
	try {
		scenarioDesc.result.schema.parse(scenarioFixture);
	} catch (error) {
		v08Checks.push("scenarioList schema rejects fixture: " + error.message);
	}
}
const applyDesc = methods.get("scenarioApply");
if (applyDesc) {
	const applyFixture = {
		items: [{ configId: "web", moduleName: "web", enabled: true, current: false, changed: true, protected: false, reason: null, status: "changed" }],
		scenarios: [],
		snapshot: v08Snapshot
	};
	try {
		applyDesc.result.schema.parse(applyFixture);
	} catch (error) {
		v08Checks.push("scenarioApply schema rejects fixture: " + error.message);
	}
}
if (v08Checks.length > 0) {
	console.error("V0.8 CONTRACT FAIL:\n - " + v08Checks.join("\n - "));
	process.exit(1);
}
console.log("V0.8 CONTRACT OK: uninstall-preview/transaction/undo/source-override/scenarios");

// ---- rescue 页 wire 格式回归：method 必须传完整命名空间端点且原样透传（勿拼接）
const { readFileSync: readRescue } = await import("node:fs");
const rescueSrc = readRescue(new URL("../lib/rescue.js", import.meta.url), "utf8");
const rescueChecks = [];
if (!/const BASE = "\/api";/.test(rescueSrc)) rescueChecks.push("rescue BASE should be /api");
if (!/fetch\(BASE \+ "\/" \+ method/.test(rescueSrc)) rescueChecks.push("rescue fetch must keep BASE + '/' + method");
const fullNameCalls = (rescueSrc.match(/rpc\("pluginManagerPro\//g) || []).length;
if (fullNameCalls < 10) rescueChecks.push(`rescue page should call methods with full namespace (found ${fullNameCalls})`);
if (rescueChecks.length > 0) {
	console.error("RESCUE WIRE REGRESSION:\n - " + rescueChecks.join("\n - "));
	process.exit(1);
}
console.log("RESCUE WIRE OK: full-namespace rpc calls, passthrough method");

// ---- readme-intro 提取：标题/徽章/空行/链接/代码/截断 + 缓存 + zh 优先
const { extractIntro, extractIntroFull, readmeIntro, readmeIntroFull } = await import("../lib/readme-intro.js");
const introChecks = [];
const sample = [
	"# dsh-market",
	"",
	"![logo](https://example.com/logo.png)",
	"",
	"Visual plugin market inside **DeepSeek Harness**: browse, search, and one-click install community plugins.",
	"",
	"## Features",
	"- list"
].join("\n");
const extracted = extractIntro(sample);
if (!extracted.startsWith("Visual plugin market inside DeepSeek Harness: browse, search, and one-click") || !extracted.endsWith("…")) {
	introChecks.push(`extractIntro picks first real paragraph (got: ${JSON.stringify(extracted)})`);
}
const truncated = extractIntro("x\n\n" + "字".repeat(200));
if (truncated.length > 84 || !truncated.endsWith("…")) introChecks.push(`extractIntro truncates to 80+ellipsis (got ${JSON.stringify(truncated)})`);
const fullSentence = "字".repeat(200);
if (extractIntroFull("x\n\n" + fullSentence) !== fullSentence) introChecks.push("extractIntroFull 不截断完整首句");
if (!extractIntroFull(sample).endsWith("community plugins.") || extractIntroFull(sample).endsWith("…")) introChecks.push("extractIntroFull 保留完整英文首句");
if (extractIntro("# only a title\n\n") !== null) introChecks.push("extractIntro returns null when only titles");
if (extractIntro("") !== null) introChecks.push("extractIntro returns null for empty");
const zhSample = "# demo\n\n中文简介：这是一个演示插件，用于测试。\n\n## Install";
const zhIntro = extractIntro(zhSample);
if (zhIntro !== "中文简介：这是一个演示插件，用于测试。") introChecks.push(`extractIntro keeps zh text (got ${JSON.stringify(zhIntro)})`);
if (introChecks.length > 0) {
	console.error("README-INTRO FAIL:\n - " + introChecks.join("\n - "));
	process.exit(1);
}
console.log("README-INTRO OK: extractIntro picks/truncates/zh");

// readmeIntro 端到端：临时目录 + README.zh.md / README.md / package.json 优先级
const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join: joinPath } = await import("node:path");
const tmp = mkdtempSync(joinPath(tmpdir(), "pm-intro-"));
const pkgDir = joinPath(tmp, "node_modules", "demo-mod");
mkdirSync(pkgDir, { recursive: true });
const longPkgDesc = "package desc fallback " + "很长的插件说明".repeat(20);
writeFileSync(joinPath(pkgDir, "package.json"), JSON.stringify({ name: "demo-mod", description: longPkgDesc }), "utf8");
const nmRoot = joinPath(tmp, "node_modules");
const viaPkg = readmeIntro("demo-mod", [nmRoot]);
if (viaPkg !== `${longPkgDesc.slice(0, 80)}…`) introChecks.push(`readmeIntro uses package.json description (truncated to 80+ellipsis) (got ${JSON.stringify(viaPkg)})`);
if (readmeIntroFull("demo-mod", [nmRoot]) !== longPkgDesc) introChecks.push("readmeIntroFull returns the untruncated package.json description");
writeFileSync(joinPath(pkgDir, "README.md"), "# demo\n\nEnglish first paragraph about the plugin.\n", "utf8");
writeFileSync(joinPath(pkgDir, "README.zh.md"), "# demo\n\n中文第一段简介。\n", "utf8");
const viaZh = readmeIntro("demo-mod", [nmRoot]);
if (viaZh !== "中文第一段简介。") introChecks.push(`readmeIntro prefers README.zh.md (got ${JSON.stringify(viaZh)})`);
if (readmeIntroFull("demo-mod", [nmRoot]) !== "中文第一段简介。") introChecks.push("readmeIntroFull shares the README.zh.md priority");
const missing = readmeIntro("no-such-pkg", [nmRoot]);
if (missing !== null) introChecks.push(`readmeIntro returns null for missing pkg (got ${JSON.stringify(missing)})`);
if (introChecks.length > 0) {
	console.error("README-INTRO FAIL:\n - " + introChecks.join("\n - "));
	process.exit(1);
}
console.log("README-INTRO OK: readmeIntro zh>description>readme priority + missing");

// ---- 跨平台：npm 全局根候选（win/linux/mac）+ host 无 require + 下载器平台分支
const { npmGlobalRootsFor } = await import("../lib/platform.js");
const platformChecks = [];
// join() 在 Windows 上输出 "\"，统一规范化为 "/" 再比较
const norm = (paths) => paths.map((p) => p.split(/[\\/]/).join("/"));
const winRoots = norm(npmGlobalRootsFor("win32", { APPDATA: "C:\\Users\\x\\AppData\\Roaming" }, "C:\\Users\\x", null, null));
if (JSON.stringify(winRoots) !== JSON.stringify(["C:/Users/x/AppData/Roaming/npm/node_modules"])) {
	platformChecks.push(`win32 roots wrong: ${JSON.stringify(winRoots)}`);
}
const linuxRoots = norm(npmGlobalRootsFor("linux", {}, "/home/u", "/probe/root", ["/home/u/.nvm/versions/node/v22.0.0"]));
const linuxExpect = [
	"/probe/root",
	"/home/u/.npm-global/node_modules",
	"/home/u/.local/lib/node_modules",
	"/usr/local/lib/node_modules",
	"/usr/lib/node_modules",
	"/home/u/.nvm/versions/node/v22.0.0/lib/node_modules"
];
if (JSON.stringify(linuxRoots) !== JSON.stringify(linuxExpect)) {
	platformChecks.push(`linux roots wrong: ${JSON.stringify(linuxRoots)}`);
}
const dedup = norm(npmGlobalRootsFor("linux", {}, "/home/u", "/probe", ["/probe"]));
if (new Set(dedup).size !== dedup.length) platformChecks.push(`linux roots must be deduped: ${JSON.stringify(dedup)}`);
if (norm(npmGlobalRootsFor("win32", {}, "C:\\h", null, null)).length !== 0) {
	platformChecks.push("win32 without APPDATA should be empty");
}
if (platformChecks.length > 0) {
	console.error("PLATFORM FAIL:\n - " + platformChecks.join("\n - "));
	process.exit(1);
}
console.log("PLATFORM OK: npm global roots win/linux/dedup");

// host bundle 是 ESM：方法体内不得再出现 require（除 restartHarness 桥接模板 1 处）
const indexSrc = readRescue(new URL("../lib/index.js", import.meta.url), "utf8");
const codeOnly = indexSrc.split("\n").filter((line) => !line.trim().startsWith("//")).join("\n");
const requireUses = (codeOnly.match(/require\(/g) || []).length;
if (requireUses !== 1) {
	console.error(`HOST-REQUIRE FAIL: expected exactly 1 require( (restart bridge), got ${requireUses}`);
	process.exit(1);
}
console.log("HOST-REQUIRE OK: no stray require() in host code");
// downloader 外部工具检测必须是跨平台分支
const dlSrc = readRescue(new URL("../lib/downloader.js", import.meta.url), "utf8");
if (!/process\.platform === "win32" \? "where" : "which"/.test(dlSrc)) {
	console.error("DOWNLOADER-PLATFORM FAIL: detectExternal must branch where/which by platform");
	process.exit(1);
}
console.log("DOWNLOADER-PLATFORM OK: aria2c detection branches where/which");

// ---- 更新源聚合：取最高版本 + 并列随机（官方源权重一致，不偏列表顺序）
const { aggregateLatest } = await import("../lib/aggregate.js");
const { compareVersions } = await import("../lib/compare-versions.js");
const aggregateChecks = [];
// 版本比较
if (compareVersions("1.2.0", "1.2.0-rc.1") !== 1) aggregateChecks.push("compareVersions: release > prerelease");
if (compareVersions("0.1.0-rc.9", "0.1.0-rc.6") !== 1) aggregateChecks.push("compareVersions: rc order");
if (compareVersions("1.0.0", "1.0.0") !== 0) aggregateChecks.push("compareVersions: equal");
// 取最高版本
const higher = aggregateLatest([
	{ version: "1.0.0", sourceName: "npm" },
	{ version: "1.2.0", sourceName: "github" },
	{ version: null, sourceName: "dshfind" }
]);
if (higher.version !== "1.2.0" || higher.sourceName !== "github") {
	aggregateChecks.push(`aggregate takes highest (got ${JSON.stringify(higher)})`);
}
// 全 null
const none = aggregateLatest([{ version: null, sourceName: "a" }, { version: null, sourceName: "b" }]);
if (none.version !== null) aggregateChecks.push("aggregate all-null -> null");
// 并列：多次调用应覆盖所有并列源（证明不偏 npm）
const tieEntries = [
	{ version: "1.2.0", sourceName: "npm" },
	{ version: "1.2.0", sourceName: "github" },
	{ version: "1.2.0", sourceName: "dshfind" }
];
const seenSources = new Set();
for (let i = 0; i < 120; i++) {
	const pick = aggregateLatest(tieEntries);
	if (pick.version !== "1.2.0") { aggregateChecks.push("tie pick wrong version"); break; }
	seenSources.add(pick.sourceName);
}
if (seenSources.size !== 3) {
	aggregateChecks.push(`tie should distribute across sources (saw ${[...seenSources].join(",")})`);
}
if (aggregateChecks.length > 0) {
	console.error("AGGREGATE FAIL:\n - " + aggregateChecks.join("\n - "));
	process.exit(1);
}
console.log("AGGREGATE OK: highest version + tie distribution across sources");

// ---- P-01：bundle 体积形态（可证伪：修复前 796,658 B / 18,529 行 / 未 minify；含 53 个 zod locale）
// 基线（audit/verify-090/rc2-perf-audit.md §P-01 实测）：796,658 B、gzip 123,064 B、18,529 行、
// zod 53 个 locale = 308,634 B；React 本就 external（勿回退）。
// 注意：esbuild 产物里非 ASCII 一律转义成 \uXXXX（大写十六进制），所以检查前先解码。
{
	const { gzipSync } = await import("node:zlib");
	const sizeChecks = [];
	const decoded = code.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
	const bytes = Buffer.byteLength(code);
	const gzip = gzipSync(Buffer.from(code)).length;
	const lines = code.split("\n").length;
	// 体积（1.1.4 校准）：zod 4.4.3 → 4.6.6（CVE-2023-54404 修复）后，客户端打包进来的 zod core 变大，
	// minify 后从 ~256 KB 涨到约 326 KB（gzip ~89 KB）。这是**安全修复的必要代价**：旧包里的客户端同样含漏洞版 zod。
	// 预算按「必须仍能区分是否 minify」设：体积 ≤ 360 KB、gzip ≤ 100 KB（未 minify 时为 796,658 B / 123,064 B）。
	// 2026-12-03（1.1.5）：自更新弹窗（阶段进度 + 通过才给安装按钮）把 gzip 从 92,617 B 推到 96,246 B，
	// 原 96,000 B 上限只差 246 B —— 属功能增长而非回退，上限提到 100,000 B；raw 仍压 360 KB。
	// 2026-12-05（1.1.6）：批量更新工具条 + 更新进度块 + 行内隔离预演 UI（6 条新 RPC/轮询）把
	// raw 推到 379,627 B、gzip 推到 101,572 B —— 属功能增长而非回退，raw 提到 380 KB、gzip 提到 105 KB；
	// 1.1.6 市场改搜索后回落到 376,585 B / gzip 100,688 B（删了目录面板，余量约 3.4 KB）。
	// 2026-12-05（1.1.7）：更新预演策略（逐个独立/组合/全环境）+ 批量「预演并更新全部」向导 + 面板回选兜底，
	// 实测 385,280 B / gzip 102,976 B —— 属功能增长而非回退，raw 提到 390 KB（gzip 仍在 105 KB 内）；
	// 后续若要回到 380 KB，按 dev-docs/drydock-1.1.4-性能优化方案.md 做 schema 懒加载/拆分。
	// 2026-12-10（1.2.2）：窄屏自适应（ResizeObserver 量面板宽度 + 宽/窄两套行布局常量，修半屏/小窗下行摘要
	// 被挤成一字一行、按键被 section 的 overflow:hidden 裁掉），实测量：1.2.1 = 389,692 B、1.2.2 = 391,027 B
	// （净增 1,335 B，其中两套行布局常量本身约 1.1 KB），gzip 104,493 B（仍在 105 KB 内）——
	// 属功能修复而非回退，raw 提到 393 KB；gzip 预算不再上调（余量约 500 B，下一个功能请优先做拆分/懒加载）。
	// 2026-12-16（1.2.4 / W3）：客户端不再动态 import `lib/remote.js`（zod）→ 改 import 无 zod 的线格式描述符
	// `lib/remote-wire.mjs`；体积从 392,002 B / gzip 104,766 B 降到 184,361 B / gzip 46,484 B（raw 预算仍 393 KB）。
	// gzip 预算按 1.2.4 验收口径收紧到 100,000 B（不抬预算）；client.js 不得再含 zod（见上方 W3 WIRE 断言）。
	// 2026-12-16（1.2.4 / W13）：市场页 README/仓库入口（lib/market-links.mjs）+ 自荐提示条 + zh/en 文案，
	// 体积 189,010 B / gzip 47,926 B / 17 行（仍在 raw 393 KB、gzip 100 KB 内）。
	// 2026-12-16（1.2.4 / W14）：市场安装预演对话框（复用 ShadowUpdateDialog mode="install"）+ 预演状态轮询 + zh/en 文案，
	// 体积 195,659 B / gzip 49,252 B / 19 行（仍在 raw 393 KB、gzip 100 KB 内）。
	if (bytes > 393000) sizeChecks.push(`client.js 仍偏大：${bytes} B（minify 后；当前预算 ≤ 393 KB）`);
	if (gzip > 100000) sizeChecks.push(`gzip 仍偏大：${gzip} B（minify 后；当前预算 ≤ 100 KB）`);
	// 未 minify 的产物是 1.8 万行；minify 后个位数~几十行
	if (lines > 400) sizeChecks.push(`client.js 未 minify：${lines} 行（minify 后应 ≤ 400）`);
	// React 必须仍在外部模块表（审计 P-01 确认 external 生效；本地构建不得回退成内联）
	if (/react-dom|react\.production|__SECRET_INTERNALS/.test(code)) sizeChecks.push("React 被打进 bundle（external 失效）");
	if (!/require\("react"\)/.test(code)) sizeChecks.push('bundle 里没有 require("react")，external 契约疑似被破坏');
	// 外部 sourcemap 仍生成（不进包，但调试需要）
	if (!/\/\/# sourceMappingURL=client\.js\.map/.test(code)) sizeChecks.push("外部 sourcemap 引用丢失（build.mjs 的 sourcemap: true 被关掉？）");
	// 历史：zod locale 裁剪（日文假名 / 希伯来文只可能来自被裁掉的 locale）。W3 起客户端已不含 zod，
	// 保留这两条防回归：任何日文/希伯来文 locale 若被重新打进包都会被抓出来。
	const kana = (decoded.match(/[\u3040-\u30ff]/g) ?? []).length;
	const hebrew = (decoded.match(/[\u0590-\u05ff]/g) ?? []).length;
	if (kana > 0) sizeChecks.push(`仍含日文假名 ${kana} 处（ja 等 locale 未裁掉）`);
	if (hebrew > 0) sizeChecks.push(`仍含希伯来文 ${hebrew} 处（he locale 未裁掉）`);
	// 保留的 zh 文案仍在（裁剪不能误伤 i18n：ctx.locale.register 用的 zh 表必须完整进包）
	if (!decoded.includes("检查更新")) sizeChecks.push("中文 i18n 文案丢失（locale 裁剪误伤？）");
	if (sizeChecks.length > 0) {
		console.error("P-01 SIZE FAIL:\n - " + sizeChecks.join("\n - "));
		process.exit(1);
	}
	console.log(`P-01 OK: ${bytes} B / gzip ${gzip} B / ${lines} 行（基线 796,658 B / 123,064 B / 18,529 行；React external 保持；1.2.4/W3 去 zod 后无 locale）`);
}

// ---- P-02：宿主 snapshot() 的文件探测负缓存（可证伪：修复前 hot 调用 812 existsSync + 204 statSync = 1,016 次）
// 手法：给 node:fs 打计数补丁后调 `syncBuiltinESMExports()` —— lib/index.js 里**已经绑定**的具名导入
// （existsSync/statSync）也会走补丁（实测：不 sync 则一次都统计不到）。夹具用本仓库自己的 node_modules
// （真实包名 → 简介探测真的落盘），不需要网络也不需要临时 profile。
{
	const { syncBuiltinESMExports, createRequire: createRequireForCount } = await import("node:module");
	const { pathToFileURL } = await import("node:url");
	const { readdirSync } = await import("node:fs");
	const { dirname, join } = await import("node:path");
	const { fileURLToPath } = await import("node:url");
	const HERE = join(dirname(fileURLToPath(import.meta.url)), "..");
	const fsCount = createRequireForCount(import.meta.url)("node:fs");
	const fsKeys = ["existsSync", "statSync", "readFileSync"];
	const fsCounts = Object.fromEntries(fsKeys.map((k) => [k, 0]));
	const fsOriginals = {};
	for (const name of fsKeys) {
		fsOriginals[name] = fsCount[name];
		fsCount[name] = function (...args) {
			fsCounts[name] += 1;
			return fsOriginals[name].apply(this, args);
		};
	}
	// 先打补丁再加载被测模块（双保险：即使某些绑定在 import 时快照，sync 之后也会刷新）
	syncBuiltinESMExports();
	const { PluginManagerPro, __internals } = await import("../lib/index.js");
	const resetFsCounts = () => { for (const k of fsKeys) fsCounts[k] = 0; };

	const perfNames = [];
	for (const d of readdirSync(join(HERE, "node_modules"), { withFileTypes: true })) {
		if (d.name.startsWith(".")) continue;
		if (d.name.startsWith("@")) {
			for (const s of readdirSync(join(HERE, "node_modules", d.name), { withFileTypes: true })) perfNames.push(`${d.name}/${s.name}`);
		} else perfNames.push(d.name);
	}
	perfNames.sort();
	const perfEntries = [];
	for (let i = 0; i < 120; i += 1) {
		perfEntries.push({ id: `perf-e${i}`, options: { id: `perf-cfg-${i}`, name: perfNames[i % perfNames.length] }, fiber: undefined, _initTask: undefined });
	}
	const perfCtx = {
		loader: {
			ctx: { baseUrl: pathToFileURL(join(HERE, "package.json")).href },
			entries: () => perfEntries,
			resolve: (id) => perfEntries.find((e) => e.id === id)
		},
		on: () => {}, inject: (s, okCb, failCb) => { if (typeof failCb === "function") failCb(); },
		logger: { info: () => {}, warn: () => {}, error: () => {} },
		reflect: { provide: () => {} }
	};
	const perfSvc = new PluginManagerPro(perfCtx, { protectedEntries: [], settleTimeoutMs: 200, preheat: false });
	__internals.resetReadmeIntroCache();

	resetFsCounts();
	const perfCold = perfSvc.snapshot();
	const coldFs = { ...fsCounts };
	const coldStats = __internals.readmeIntroStats();

	resetFsCounts();
	const perfHot = perfSvc.snapshot();
	const hotFs = { ...fsCounts };
	const hotStats = __internals.readmeIntroStats();

	__internals.resetReadmeIntroCache();
	resetFsCounts();
	const perfAfterReset = perfSvc.snapshot();

	for (const name of fsKeys) fsCount[name] = fsOriginals[name];
	syncBuiltinESMExports();

	const perfChecks = [];
	if (perfCold.entries.length !== perfEntries.length) perfChecks.push(`夹具条目数异常：${perfCold.entries.length}`);
	if (!(coldFs.existsSync > 0 && coldFs.statSync > 0)) perfChecks.push("冷快照没有探测磁盘（缓存误伤了首次探测？）");
	if (hotFs.existsSync !== 0 || hotFs.statSync !== 0) perfChecks.push(`热快照仍在探测：existsSync ${hotFs.existsSync} + statSync ${hotFs.statSync}（应为 0）`);
	if (!(hotStats.calls === coldStats.calls)) perfChecks.push(`热调用仍进了 readmeIntro：calls ${coldStats.calls} → ${hotStats.calls}`);
	if (!(hotStats.hits > coldStats.hits)) perfChecks.push("热调用没有命中缓存");
	if (!(coldStats.hits > 0)) perfChecks.push(`同一份快照内没有去重命中（${perfEntries.length} 条目 / ${perfNames.length} 包）`);
	if (JSON.stringify(perfCold) !== JSON.stringify(perfHot)) perfChecks.push("冷/热快照内容不同 → 缓存改变了输出语义");
	if (JSON.stringify(perfAfterReset) !== JSON.stringify(perfCold)) perfChecks.push("清空缓存后重算与冷快照不同 → 存在隐藏状态");
	// 1.2.3-desktop.1：snapshot 必须带 hostForm（web 夹具 → web），桌面 profile → desktop
	if (perfCold.hostForm !== "web") perfChecks.push(`snapshot.hostForm 应为 web（夹具 profile），实际 ${JSON.stringify(perfCold.hostForm)}`);
	const originalProfileName = perfSvc.location.profileName;
	perfSvc.location.profileName = "desktop";
	const desktopSnap = perfSvc.snapshot();
	perfSvc.location.profileName = originalProfileName;
	if (desktopSnap.hostForm !== "desktop") perfChecks.push(`desktop profile 的 snapshot.hostForm 应为 desktop，实际 ${JSON.stringify(desktopSnap.hostForm)}`);
	if (perfChecks.length > 0) {
		console.error("P-02 FAIL:\n - " + perfChecks.join("\n - "));
		process.exit(1);
	}
	console.log(`P-02 OK: 热 snapshot() 文件探测 ${hotFs.existsSync + hotFs.statSync} 次（修复前 812 existsSync + 204 statSync = 1,016 次）；冷快照 ${coldFs.existsSync} existsSync + ${coldFs.statSync} statSync，同快照内去重命中 ${coldStats.hits} 次；冷/热/清缓存后快照逐字段相同`);
}

// ---- P-05：搜索防抖（纯函数导出 + 产物形态；可证伪：修复前没有「输入值 ≠ 生效过滤值」这一概念，
//      产物里也不存在 120ms 防抖常量，过滤在每次 onChange 同步重建全表）
{
	const debounceChecks = [];
	const { shouldDebounceSearch, SEARCH_DEBOUNCE_MS } = exported ?? {};
	if (typeof shouldDebounceSearch !== "function") debounceChecks.push("bundle 未导出 shouldDebounceSearch（P-05 纯函数）");
	else {
		if (shouldDebounceSearch("theme", "") !== true) debounceChecks.push("shouldDebounceSearch(输入≠过滤) 应为 true");
		if (shouldDebounceSearch("theme", "theme") !== false) debounceChecks.push("shouldDebounceSearch(输入=过滤) 应为 false");
		if (shouldDebounceSearch("", "theme") !== true) debounceChecks.push("shouldDebounceSearch(清空搜索) 应为 true");
	}
	if (SEARCH_DEBOUNCE_MS !== 120) debounceChecks.push(`SEARCH_DEBOUNCE_MS 应为 120（实测 ${SEARCH_DEBOUNCE_MS}）`);
	// 形态：产物里必须有一个 120 的常量（minify 会把它提成变量并内联进 setTimeout 的延时位）
	if (!/(?:var|let|const) [A-Za-z_$][\w$]*=120[,;]/.test(code)) {
		debounceChecks.push("产物里找不到 =120 的防抖常量（SEARCH_DEBOUNCE_MS 未被编译进包？）");
	}
	if (debounceChecks.length > 0) {
		console.error("P-05 FAIL:\n - " + debounceChecks.join("\n - "));
		process.exit(1);
	}
	console.log(`P-05 OK: 搜索过滤防抖 ${SEARCH_DEBOUNCE_MS}ms（输入即时、列表重建延后；纯函数 + 产物常量双断言）`);
}

// ---- M3（1.1.0 桌面版移植）：官方保护集 + 三分区（lib/bundles-official.mjs 与 lib/index.js 的集成）
// 可证伪点：
//  ① 1.0.x 的三分区是 client 里的硬编码白名单（CORE_PACKAGE_NAMES = dsh-base / dsh-web-app），
//     官方 PROTECTED_PLUGINS / HIDDEN_BUNDLES 一个都没用上；→ 本块断言 host 侧已走官方目录。
//  ② 官方包解析不到时必须用静态回落副本，且**集合仍完整**（不许静默返回空集）。
//  ③ web 侧现有分区必须零回归：以**改前 client 的真实实现**（lib/client.js 导出的 sectionKeyOfEntry）
//     为参照，逐条目对照 host 的新判定。
// 静态回落副本自 1.3.0 起是 0.3.0-rc.2 的逐字副本（PROTECTED 16 / HIDDEN 11 / 模板 7）；0.2.2-rc.5
// 宿主上真官方 import 成功时仍是 0.2.2 的四张表（新集合缺省为空集），二者只在“真官方”对照处按版本区分。
{
	const m3Checks = [];
	const M = await import("../lib/bundles-official.mjs");
	const H = await import("../lib/index.js");
	const internals = H.__internals;

	// 0.3.0-rc.2 的逐字期望值（与 lib/bundles-official.mjs 的静态回落副本互相钉死：
	// 写错一个字符，要么回落断言失败，要么真官方对照失败）
	const EXPECTED_PROTECTED = M.FALLBACK_PROTECTED_PLUGINS;
	const EXPECTED_HIDDEN = M.FALLBACK_HIDDEN_BUNDLES;
	const EXPECTED_TEMPLATE_NAMES = ["acp", "web", "headless", "sdk", "sdk-preset", "sdk-minimal", "cua-mcp"];
	const sameSet = (actual, expected) =>
		actual.length === expected.length && expected.every((name) => actual.includes(name));
	const sorted = (list) => [...list].sort();

	// ---- 3a. 静态回落副本本身必须是官方 0.3.0-rc.2 的逐字副本（16 / 11 / 7 / 1）
	if (M.FALLBACK_PROTECTED_PLUGINS.length !== 16) m3Checks.push(`静态回落 PROTECTED 应为 16 项，实为 ${M.FALLBACK_PROTECTED_PLUGINS.length}`);
	if (M.FALLBACK_HIDDEN_BUNDLES.length !== 11) m3Checks.push(`静态回落 HIDDEN 应为 11 项，实为 ${M.FALLBACK_HIDDEN_BUNDLES.length}`);
	if (sorted(Object.keys(M.FALLBACK_PROFILE_TEMPLATES)).join(",") !== sorted(EXPECTED_TEMPLATE_NAMES).join(",")) {
		m3Checks.push(`静态回落模板应为 ${EXPECTED_TEMPLATE_NAMES.join("/")}，实为 ${Object.keys(M.FALLBACK_PROFILE_TEMPLATES).join("/")}`);
	}
	if (JSON.stringify(M.FALLBACK_DEFAULT_PROFILE_BUNDLES) !== JSON.stringify(["@deepseek-ai/dsh-base"])) {
		m3Checks.push(`静态回落 DEFAULT_PROFILE_BUNDLES 应为 ["@deepseek-ai/dsh-base"]，实为 ${JSON.stringify(M.FALLBACK_DEFAULT_PROFILE_BUNDLES)}`);
	}
	// 任务点名的 3 个 protected 名字 + 3 个 hidden 名字（逐字比对，不许简写）
	for (const name of ["@deepseek-ai/dsh-client-ui-plugin-manager", "@deepseek-ai/dsh-plugin-manager", "@deepseek-ai/dsh-api-gateway"]) {
		if (!M.FALLBACK_PROTECTED_PLUGINS.includes(name)) m3Checks.push(`PROTECTED_PLUGINS 缺 ${name}`);
	}
	for (const name of ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "@deepseek-ai/dsh-headless"]) {
		if (!M.FALLBACK_HIDDEN_BUNDLES.includes(name)) m3Checks.push(`HIDDEN_BUNDLES 缺 ${name}`);
	}

	// ---- 3b. 坏 loader（抛异常）→ 必须回落，且三项集合完整
	const badThrow = await M.officialCatalog({ loader: async () => { throw new Error("模拟：官方包没装"); } });
	if (badThrow.source !== "fallback") m3Checks.push(`注入抛错 loader 应回落（source=${badThrow.source}）`);
	if (badThrow.protected.size !== 16 || badThrow.hidden.size !== 11) {
		m3Checks.push(`回落集合不完整（protected=${badThrow.protected.size} hidden=${badThrow.hidden.size}）`);
	}
	if (Object.keys(badThrow.templates).length !== 7) m3Checks.push(`回落模板不完整（${Object.keys(badThrow.templates).length} 个）`);
	if (typeof badThrow.reason !== "string" || !badThrow.reason.includes("模拟：官方包没装")) {
		m3Checks.push(`回落必须带可读原因（reason=${JSON.stringify(badThrow.reason)}）`);
	}

	// ---- 3c. 官方包"在但导出是空集"→ 也不许静默采信空集
	const badEmpty = await M.officialCatalog({
		loader: async () => ({
			PROTECTED_PLUGINS: new Set(),
			HIDDEN_BUNDLES: new Set(),
			PROFILE_TEMPLATES: {},
			DEFAULT_PROFILE_BUNDLES: []
		})
	});
	if (badEmpty.source !== "fallback") m3Checks.push(`空集导出应回落（source=${badEmpty.source}）`);
	if (badEmpty.protected.size !== 16 || badEmpty.hidden.size !== 11) {
		m3Checks.push(`空集导出触发的回落集合不完整（protected=${badEmpty.protected.size} hidden=${badEmpty.hidden.size}）`);
	}

	// ---- 3d. 官方包"缺导出"（老版本形状）→ 整包回落（不许半官方半回落让 source 说谎）
	const badPartial = await M.officialCatalog({ loader: async () => ({ PROTECTED_PLUGINS: new Set(EXPECTED_PROTECTED) }) });
	if (badPartial.source !== "fallback") m3Checks.push(`缺导出应整包回落（source=${badPartial.source}）`);
	if (typeof badPartial.reason !== "string" || !/HIDDEN_BUNDLES/.test(badPartial.reason)) {
		m3Checks.push(`缺导出的 reason 应点名缺哪项（reason=${JSON.stringify(badPartial.reason)}）`);
	}

	// ---- 3e. 注入"完整官方模块"→ source === "official"（可注入 loader 的契约）
	const fakeOfficial = {
		PROTECTED_PLUGINS: new Set(EXPECTED_PROTECTED),
		HIDDEN_BUNDLES: new Set(EXPECTED_HIDDEN),
		PROFILE_TEMPLATES: JSON.parse(JSON.stringify(M.FALLBACK_PROFILE_TEMPLATES)),
		DEFAULT_PROFILE_BUNDLES: [...M.FALLBACK_DEFAULT_PROFILE_BUNDLES]
	};
	const injectedOk = await M.officialCatalog({ loader: async () => fakeOfficial });
	if (injectedOk.source !== "official") m3Checks.push(`完整官方模块应判 official（source=${injectedOk.source}）`);
	if (!sameSet([...injectedOk.protected], EXPECTED_PROTECTED)) m3Checks.push("official 分支的 PROTECTED_PLUGINS 与静态副本不一致");
	if (!sameSet([...injectedOk.hidden], EXPECTED_HIDDEN)) m3Checks.push("official 分支的 HIDDEN_BUNDLES 与静态副本不一致");
	const wireInjected = M.wireOfficialCatalog(injectedOk);
	if (wireInjected.source !== "official" || !Array.isArray(wireInjected.protected) || wireInjected.templates.headless === void 0) {
		m3Checks.push("wireOfficialCatalog 形状不对（source/protected/模板）");
	}

	// ---- 3f. 真·官方 import（解析不到时明确标注，不静默）
	// 静态副本已对齐 0.3.0-rc.2：真官方若来自 0.2.2-rc.5（无新集合导出），与副本不同是预期，不判失败；
	// 真官方为 0.3+（带 RETIRED_BUNDLES 等新集合）时必须与静态副本逐字一致，防止漂移。
	const realCatalog = await M.officialCatalog();
	if (realCatalog.source === "official") {
		if (realCatalog.reason !== null) m3Checks.push("official 分支的 reason 应为 null");
		// 0.2.2-rc.5 官方也导出 RETIRED/OPTIONAL 等子集（2/16 项），用 0.3 独有的 DESKTOP_ONLY_BUNDLES
		// 判定版本（0.2.2 无该导出 → 空集；0.3 = office-frame-forwarding-bundle 1 项）。
		const isZero3Official = realCatalog.desktopOnly instanceof Set && realCatalog.desktopOnly.size > 0;
		if (isZero3Official) {
			if (!sameSet([...realCatalog.protected], EXPECTED_PROTECTED)) {
				m3Checks.push(`真·官方 PROTECTED_PLUGINS 与静态副本不一致：${[...realCatalog.protected].join(",")}`);
			}
			if (!sameSet([...realCatalog.hidden], EXPECTED_HIDDEN)) {
				m3Checks.push(`真·官方 HIDDEN_BUNDLES 与静态副本不一致：${[...realCatalog.hidden].join(",")}`);
			}
			if (sorted(Object.keys(realCatalog.templates)).join(",") !== sorted(EXPECTED_TEMPLATE_NAMES).join(",")) {
				m3Checks.push(`真·官方 PROFILE_TEMPLATES 与静态副本不一致：${Object.keys(realCatalog.templates).join(",")}`);
			}
			console.log(`M3 OK: 真·官方 import 成功 source=official（origin=${realCatalog.origin}；0.3+ 清单：16 protected / 11 hidden / 7 模板，与静态副本逐字一致）`);
		} else {
			console.log(`M3 OK: 真·官方 import 成功 source=official（origin=${realCatalog.origin}；旧版清单：${realCatalog.protected.size} protected / ${realCatalog.hidden.size} hidden / ${Object.keys(realCatalog.templates).length} 模板，无 DESKTOP_ONLY 等 0.3 独有导出；静态副本为 0.3.0-rc.2，二者不一致属版本差异）`);
		}
	} else {
		console.log(`M3 SKIP: 本机解析不到 ${M.OFFICIAL_BUNDLES_PACKAGE} → source=fallback（静态副本完整性已由 3a/3b 断言）。reason=${realCatalog.reason}`);
	}

	// ---- 3g. 三个便捷函数（officialProtectedPlugins / officialHiddenBundles / officialProfileTemplates）
	const p3 = await M.officialProtectedPlugins({ loader: async () => fakeOfficial });
	const h3 = await M.officialHiddenBundles({ loader: async () => fakeOfficial });
	const t3 = await M.officialProfileTemplates({ loader: async () => fakeOfficial });
	if (p3.source !== "official" || !sameSet(p3.items, EXPECTED_PROTECTED)) m3Checks.push("officialProtectedPlugins() 结果不符");
	if (h3.source !== "official" || !sameSet(h3.items, EXPECTED_HIDDEN)) m3Checks.push("officialHiddenBundles() 结果不符");
	if (t3.source !== "official" || Object.keys(t3.templates).length !== 7 || t3.defaultProfileBundles.length !== 1) {
		m3Checks.push("officialProfileTemplates() 结果不符");
	}

	// ---- 3h. 纯函数三分区：官方视角下 base / web-app / headless 都是"引擎内置组件"
	const officialHidden = realCatalog.hidden;
	const officialProtected = realCatalog.protected;
	for (const name of ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "@deepseek-ai/dsh-headless", "@deepseek-ai/dsh-sdk-app", "@deepseek-ai/dsh-acp-app"]) {
		const got = M.classifyBundle(name, { protectedSet: officialProtected, hiddenSet: officialHidden });
		if (got !== "builtin") m3Checks.push(`官方向量：${name} 应判 builtin（实为 ${got}）`);
	}
	for (const name of ["@deepseek-ai/dsh-plugin-manager", "@deepseek-ai/dsh-api-gateway", "@deepseek-ai/dsh-client-ui-plugin-manager"]) {
		const got = M.classifyBundle(name, { protectedSet: officialProtected, hiddenSet: officialHidden });
		if (got !== "core") m3Checks.push(`官方向量：${name} 应判 core（实为 ${got}）`);
	}
	const userThirdParty = M.classifyBundle("@angelky7/dsh-browser-control", { protectedSet: officialProtected, hiddenSet: officialHidden, origin: "user" });
	if (userThirdParty !== "user") m3Checks.push(`官方向量：第三方用户插件应判 user（实为 ${userThirdParty}）`);

	// ---- 3i. 生产路径（lib/index.js 的 sectionOfEntry）：web 现有分区零回归
	// 参照物 = 改前 client 的真实实现（打包产物 lib/client.js 导出的 sectionKeyOfEntry）。
	if (typeof exported?.sectionKeyOfEntry !== "function") {
		m3Checks.push("client bundle 未导出 sectionKeyOfEntry，无法做分区回归对照");
	} else {
		// 真实 web profile 会出现的行：dsh-base / dsh-web-app 的成员包（旧 17 项 + 0.3 的 16 项保护集并集）
		// + 两个 bundle 根 + 用户装的第三方件（package.json dependencies 里的真实包名）
		const webEntries = [
			["@deepseek-ai/dsh-base", "builtin"],
			["@deepseek-ai/dsh-web-app", "builtin"],
			["@deepseek-ai/dsh-plugin-manager", "builtin"],
			["@deepseek-ai/dsh-plugin-manager/tools", "builtin"],
			["@deepseek-ai/cordis-plugin-loader", "builtin"],
			["@deepseek-ai/cordis-plugin-include", "builtin"],
			["@deepseek-ai/dsh-api-gateway", "builtin"],
			["@deepseek-ai/dsh-host-webserver", "builtin"],
			["@deepseek-ai/dsh-client-modules", "builtin"],
			["@deepseek-ai/dsh-client-ui-settings-plugin-inventory", "builtin"],
			["@deepseek-ai/dsh-client-ui-plugin-manager", "builtin"],
			["@deepseek-ai/dsh-host-plugin-inventory", "builtin"],
			["@deepseek-ai/dsh-typert-registry", "builtin"],
			["@deepseek-ai/dsh-api-remotes", "builtin"],
			["@deepseek-ai/dsh-api-remote-access", "builtin"],
			["@deepseek-ai/cordis-plugin-timer", "builtin"],
			["@deepseek-ai/dsh-client-connection", "builtin"],
			["@deepseek-ai/dsh-host-frontend-static", "builtin"],
			["@deepseek-ai/dsh-tools", "builtin"],
			["@deepseek-ai/dsh-hmr", "builtin"],
			["@deepseek-ai/dsh-agent", "builtin"],
			["@deepseek-ai/dsh-client-ui-theme", "builtin"],
			["dsh-drydock", "user"],
			["dsh-free-search", "user"],
			["dsh-office-tools", "user"],
			["dsh-vision-router", "user"],
			["dsh-whale-widget", "user"],
			["dshmarket", "user"],
			["@angelky7/dsh-browser-control", "user"],
			["@linxin666/dsh-client-ui-skill-explorer", "user"],
			["@delthin/dsh-agent-roles", "user"]
		];
		let mismatched = 0;
		for (const [packageName, origin] of webEntries) {
			const before = exported.sectionKeyOfEntry({ packageName, origin });
			const after = internals.sectionOfEntry(packageName, origin);
			if (before !== after) {
				mismatched += 1;
				m3Checks.push(`web 分区回归：${packageName}（origin=${origin}）改前=${before} 改后=${after}`);
			}
		}
		if (mismatched === 0) {
			console.log(`M3 OK: web 现有分区零回归 —— ${webEntries.length} 个条目逐个与改前 client 实现（sectionKeyOfEntry）一致（核心区仍是 dsh-base/dsh-web-app）`);
		}

		// 现有语义等价：host 的生产路径仍然把 dsh-base / dsh-web-app 判 core（drydock 自用锁定项，
		// 不是官方保护集——官方把这两个放在 HIDDEN_BUNDLES，纯官方视角是 builtin，见 3h）。
		for (const name of ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"]) {
			if (internals.sectionOfEntry(name, "builtin") !== "core") {
				m3Checks.push(`生产路径：${name} 应保持 core（drydock 自用锁定项，1.0.x 语义）`);
			}
		}

		// 本模块的冲突修正：dsh-headless 一旦被写进 profile 依赖（origin=user），旧实现会把它当"用户插件"，
		// 新实现必须归"引擎内置组件"（= 改前漏判点）。
		const headlessBefore = exported.sectionKeyOfEntry({ packageName: "@deepseek-ai/dsh-headless", origin: "user" });
		const headlessAfter = internals.sectionOfEntry("@deepseek-ai/dsh-headless", "user");
		if (headlessBefore !== "user") m3Checks.push(`回归对照前提不成立：改前 client 应把 headless+user 判 user（实为 ${headlessBefore}）`);
		if (headlessAfter !== "builtin") m3Checks.push(`漏判修复失败：headless 作为 profile 依赖应判 builtin（实为 ${headlessAfter}）`);
		if (internals.sectionOfEntry("@deepseek-ai/dsh-headless", "builtin") !== "builtin") {
			m3Checks.push("漏判修复失败：headless（origin=builtin）应判 builtin");
		}
	}

	// ---- 3j. 远程快照暴露：snapshot().official 四项齐全 + entry.section 落在条目上
	{
		const { pathToFileURL, fileURLToPath } = await import("node:url");
		const { dirname, join } = await import("node:path");
		const HERE = join(dirname(fileURLToPath(import.meta.url)), "..");
		const m3Entries = [
			{ id: "m3-e1", options: { id: "m3-cfg-base", name: "@deepseek-ai/dsh-base" }, fiber: void 0, _initTask: void 0 },
			{ id: "m3-e2", options: { id: "m3-cfg-headless", name: "@deepseek-ai/dsh-headless" }, fiber: void 0, _initTask: void 0 },
			{ id: "m3-e3", options: { id: "m3-cfg-gw", name: "@deepseek-ai/dsh-api-gateway" }, fiber: void 0, _initTask: void 0 }
		];
		const m3Ctx = {
			loader: {
				ctx: { baseUrl: pathToFileURL(join(HERE, "package.json")).href },
				entries: () => m3Entries,
				resolve: (id) => m3Entries.find((e) => e.id === id)
			},
			on: () => {}, inject: (s, okCb, failCb) => { if (typeof failCb === "function") failCb(); },
			logger: { info: () => {}, warn: () => {}, error: () => {} },
			reflect: { provide: () => {} }
		};
		const m3Svc = new H.PluginManagerPro(m3Ctx, { protectedEntries: [], settleTimeoutMs: 200 });
		const m3Snap = m3Svc.snapshot();
		const officialWire = m3Snap.official;
		if (officialWire === void 0 || officialWire === null) {
			m3Checks.push("snapshot() 未暴露 official 目录（client 后续拿不到保护集/隐藏集）");
		} else {
			if (officialWire.source !== "official" && officialWire.source !== "fallback") m3Checks.push(`official.source 非法：${officialWire.source}`);
			// 目录实源可能是 0.2.2 官方（旧四表）或 0.3 回落（新四表+新集合）：断言快照与实源一致，
			// 回落时再钉死 0.3.0-rc.2 的数字。
			const sourceCatalog = internals.officialCatalog;
			if (officialWire.protected.length !== sourceCatalog.protected.size) m3Checks.push(`snapshot().official.protected 与实源不一致（${officialWire.protected.length} vs ${sourceCatalog.protected.size}）`);
			if (officialWire.hidden.length !== sourceCatalog.hidden.size) m3Checks.push(`snapshot().official.hidden 与实源不一致（${officialWire.hidden.length} vs ${sourceCatalog.hidden.size}）`);
			if (Object.keys(officialWire.templates).length !== Object.keys(sourceCatalog.templates).length) {
				m3Checks.push(`snapshot().official.templates 与实源不一致（${Object.keys(officialWire.templates).length} vs ${Object.keys(sourceCatalog.templates).length}）`);
			}
			if (officialWire.source === "fallback") {
				if (officialWire.protected.length !== 16) m3Checks.push(`快照回落 protected 应为 16 项（实为 ${officialWire.protected.length}）`);
				if (officialWire.hidden.length !== 11) m3Checks.push(`快照回落 hidden 应为 11 项（实为 ${officialWire.hidden.length}）`);
				if (Object.keys(officialWire.templates).length !== 7) m3Checks.push(`快照回落 templates 应为 7 个（实为 ${Object.keys(officialWire.templates).length}）`);
			}
			if (officialWire.source === "fallback" && (typeof officialWire.reason !== "string" || officialWire.reason === "")) {
				m3Checks.push("official.source=fallback 时必须带 reason");
			}
		}
		const sectionOf = (configId) => m3Snap.entries.find((e) => e.configId === configId)?.section;
		if (sectionOf("m3-cfg-base") !== "core") m3Checks.push(`snapshot 条目 section（dsh-base）应为 core（实为 ${sectionOf("m3-cfg-base")}）`);
		if (sectionOf("m3-cfg-headless") !== "builtin") m3Checks.push(`snapshot 条目 section（dsh-headless）应为 builtin（实为 ${sectionOf("m3-cfg-headless")}）`);
		if (sectionOf("m3-cfg-gw") !== "builtin") m3Checks.push(`snapshot 条目 section（api-gateway，origin=builtin）应为 builtin（实为 ${sectionOf("m3-cfg-gw")}）`);
		// 只读快照：official 目录是 JSON 安全的（远程传输不炸），且不得把 Set 直接塞进快照
		try {
			JSON.stringify(m3Snap);
		} catch (error) {
			m3Checks.push("snapshot() 不是 JSON 安全的：" + (error instanceof Error ? error.message : String(error)));
		}
	}

	if (m3Checks.length > 0) {
		console.error("M3 FAIL:\n - " + m3Checks.join("\n - "));
		process.exit(1);
	}
	console.log("M3 OK: 官方目录（静态副本 16 protected / 11 hidden / 7 模板）动态 import + 静态回落 + 三分区纯函数全部通过");
}

// ---- 1.1.4 安全加固：对外批处理入参必须有上界（Dependabot #1 / GHSA-mrhx-c7xc-m3w5 / CVE-2023-54404）----
// zod < 4.6.6 的 `$ZodArray` 会为每个失败元素累积 issue → 超大数组可耗尽内存。
// 依赖已升到 ≥4.6.6；这里再断言「业务上界」真的生效（即使将来换实现也不会变成无界输入）。
{
	const arrayParams = [
		["update", "packageNames"],
		["quarantine", "entryIds"],
		["uninstallPackages", "packageNames"],
		["uninstallPreview", "packageNames"],
		["updateBrowser", "packageNames"]
	];
	const bounds = [];
	for (const [method, paramName] of arrayParams) {
		const desc = methods.get(method);
		const param = desc?.parameters?.find((item) => item.name === paramName);
		if (!param) {
			bounds.push(`${method}.${paramName} 参数不存在`);
			continue;
		}
		const schema = param.codec.schema;
		const normal = Array.from({ length: 500 }, (_, i) => `pkg-${i}`);
		const huge = Array.from({ length: 10001 }, (_, i) => `pkg-${i}`);
		if (!schema.safeParse(normal).success) bounds.push(`${method}.${paramName} 应该接受 500 项（正常批量）`);
		if (schema.safeParse(huge).success) bounds.push(`${method}.${paramName} 未拒绝超大数组（内存耗尽风险）`);
	}
	if (bounds.length > 0) {
		console.error("安全上界 FAIL:\n - " + bounds.join("\n - "));
		process.exit(1);
	}
	console.log("安全上界 OK: 5 个批处理入参均接受 500 项、拒绝 10001 项");
}
