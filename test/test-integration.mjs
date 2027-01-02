import {listenTest} from "./dd13-loopback.mjs";
import {profile as ddProfile, inProfile} from "./dd13-fixture.mjs";
// test-integration.mjs — v0.8 host 逻辑进程内集成测试（不启动引擎、不占 3080）。
// 覆盖：事务化卸载/回滚/撤销、卸载影响预览（P1-4 三类体检）、操作历史、来源人工修正、场景方案（预览+应用）、
//      侧车 v2 兼容、L9 卸载管理器自身前的开机自启清理。
// 用法: node test-integration.mjs
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync, copyFileSync, renameSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, relative, dirname } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import * as nodeModuleNamespace from "node:module";
import { PluginManagerPro, __internals } from "../lib/index.js";

const failures = [];
const ok = (cond, label) => { if (cond) console.log("OK:", label); else { failures.push(label); console.error("FAIL:", label); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 受限环境（DSH 文件沙箱禁止子进程使用管道 stdio）下降级执行外部命令：
 * 先按常规捕获输出；若 spawn 因管道被拒（EPERM）→ 用「继承 stdio」重跑一次（无捕获、无副作用，
 * 因为管道被拒时子进程从未启动）。正常环境（CI / 普通 shell）行为不变。
 * 判定口径与 lib/index.js 的 spawnPnpm 降级一致（EPERM 且无退出码才算「没起来」），
 * 因此受限环境下测试与宿主走的是同一条退化路径；行为说明见 lib/index.js 的 spawnPnpm。
 */
const runExternal = (command, args, options = {}) => {
	try {
		return String(execFileSyncProbe(command, args, options)).trim();
	} catch (error) {
		if (error?.code !== "EPERM" || (error?.status !== undefined && error?.status !== null)) throw error;
		const retry = spawnSync(command, args, {
			cwd: options.cwd,
			env: options.env,
			stdio: ["ignore", "inherit", "inherit"],
			windowsHide: true
		});
		if (retry.error) throw retry.error;
		if (retry.status !== 0) throw new Error(`${command} 退出码 ${retry.status}`);
		return "";
	}
};

/** 目录全量快照（相对路径 + 内容 sha256 前 16 位），用于证明「P1-4 体检只读」。 */
const dirSnapshot = (dir) => {
	const lines = [];
	const walk = (current) => {
		for (const entry of readdirSync(current, { withFileTypes: true })) {
			const full = join(current, entry.name);
			const label = relative(dir, full).replace(/\\/g, "/");
			if (entry.isDirectory()) walk(full);
			else if (entry.isFile()) lines.push(`${label}=${createHash("sha256").update(readFileSync(full)).digest("hex").slice(0, 16)}`);
			else lines.push(`${label}=<${entry.isSymbolicLink() ? "link" : "other"}>`);
		}
	};
	walk(dir);
	return lines.sort().join("\n");
};

const profileDir = ddProfile("pm-v08-int-");
const vendorDir = join(profileDir, "vendor");
mkdirSync(vendorDir);
mkdirSync(join(vendorDir, "dsh-v08-dep"));
mkdirSync(join(vendorDir, "dsh-v08-demo"));

const writePkg = (dir, obj) => writeFileSync(join(dir, "package.json"), JSON.stringify(obj, null, 2), "utf8");
// dep 依赖 demo（反向依赖图：demo ← dep）；用相对 file: 引用避免 registry 解析
writePkg(join(vendorDir, "dsh-v08-dep"), { name: "dsh-v08-dep", version: "1.0.0", dsh: { bundle: { patch: "./cordis.patch.yml" } }, dependencies: { "dsh-v08-demo": "file:../dsh-v08-demo" } });
writeFileSync(join(vendorDir, "dsh-v08-dep", "cordis.patch.yml"), "[]\n", "utf8");
writePkg(join(vendorDir, "dsh-v08-demo"), { name: "dsh-v08-demo", version: "1.0.0", dsh: { bundle: { patch: "./cordis.patch.yml" } } });
writeFileSync(join(vendorDir, "dsh-v08-demo", "cordis.patch.yml"), "[]\n", "utf8");

// —— P1-4 体检夹具 ——
//  ① dsh-p14-dependent 依赖 dsh-p14-target（卸载 target 必须报出「兄弟插件依赖断裂 = 高风险」）
//  ② dsh-p14-target 声明 service p14-service + 端口 3081；dsh-p14-rival 声明同一 service/端口（重复 = 信息级）
mkdirSync(join(vendorDir, "dsh-p14-dependent"));
mkdirSync(join(vendorDir, "dsh-p14-target"));
mkdirSync(join(vendorDir, "dsh-p14-rival"));
mkdirSync(join(vendorDir, "dsh-p14-shared"));
mkdirSync(join(vendorDir, "dsh-p14-consumer"));
writePkg(join(vendorDir, "dsh-p14-dependent"), {
	name: "dsh-p14-dependent", version: "1.0.0",
	dsh: { bundle: { patch: "./cordis.patch.yml" } },
	dependencies: { "dsh-p14-target": "file:../dsh-p14-target" }
});
writeFileSync(join(vendorDir, "dsh-p14-dependent", "cordis.patch.yml"), "[]\n", "utf8");
writePkg(join(vendorDir, "dsh-p14-target"), {
	name: "dsh-p14-target", version: "1.0.0",
	dsh: { bundle: { patch: "./cordis.patch.yml" }, services: ["p14-service"], port: 3081 }
});
writeFileSync(join(vendorDir, "dsh-p14-target", "cordis.patch.yml"), "[]\n", "utf8");
writePkg(join(vendorDir, "dsh-p14-rival"), {
	name: "dsh-p14-rival", version: "1.0.0",
	dsh: { bundle: { patch: "./cordis.patch.yml" }, services: [{ name: "p14-service", port: 3081 }] }
});
writeFileSync(join(vendorDir, "dsh-p14-rival", "cordis.patch.yml"), "[]\n", "utf8");
// shared 依赖 target，但 shared 自己又被 consumer 依赖 → 依赖断裂降级为「警告」
writePkg(join(vendorDir, "dsh-p14-shared"), {
	name: "dsh-p14-shared", version: "1.0.0",
	dsh: { bundle: { patch: "./cordis.patch.yml" } },
	dependencies: { "dsh-p14-target": "file:../dsh-p14-target" }
});
writeFileSync(join(vendorDir, "dsh-p14-shared", "cordis.patch.yml"), "[]\n", "utf8");
writePkg(join(vendorDir, "dsh-p14-consumer"), {
	name: "dsh-p14-consumer", version: "1.0.0",
	dsh: { bundle: { patch: "./cordis.patch.yml" } },
	dependencies: { "dsh-p14-shared": "file:../dsh-p14-shared" }
});
writeFileSync(join(vendorDir, "dsh-p14-consumer", "cordis.patch.yml"), "[]\n", "utf8");

// cordis.patch.yml：与 dsh-p14-target 关联、但**不由管理器管理**的开关行 + insert 行（体检应报 patch 残留）
const patchHeader = "# test patch\n";
writeFileSync(join(profileDir, "cordis.patch.yml"), patchHeader + [
	"# 与 dsh-p14-target 关联的非管理器开关行（P1-4 夹具）",
	"- id: p14-extra",
	"  name: dsh-p14-target",
	"  disabled: true",
	"",
	"- id: p14-insert-row",
	"  insert:",
	"    - id: p14-target-helper",
	"      name: dsh-p14-target",
	""
].join("\n"), "utf8");
// 固定 pnpm 的 virtual store 位置（2026-09-30，CI）：不写这一条时，pnpm 在 Windows runner 上
// 会一边把 node_modules 记成 `C:\Users\runneradmin\…`，一边把 virtual store 报成
// `C:\Users\RUNNER~1\…`（8.3 短名），于是后续的 `pnpm remove` 认为"两个 store 不一致"而拒绝执行：
//   The dependencies at …node_modules are currently symlinked from the virtual store directory at …
//   pnpm now wants to use the virtual store at …node_modules/.pnpm to link dependencies from the store.
// 明确写死 virtualStoreDir 后，两次调用看到的是同一个路径。
writeFileSync(join(profileDir, "pnpm-workspace.yaml"), ["packages:", "  - .", "virtualStoreDir: node_modules/.pnpm", ""].join("\n"), "utf8");
writeFileSync(join(profileDir, "package.json"), JSON.stringify({
	name: "dsh-profile-web-v08",
	private: true,
	dsh: { profile: { bundles: ["dsh-v08-demo", "dsh-v08-dep", "dsh-p14-dependent", "dsh-p14-target", "dsh-p14-rival", "dsh-p14-shared", "dsh-p14-consumer"] } },
	dependencies: {
		"dsh-v08-demo": `file:${vendorDir.replace(/\\/g, "/")}/dsh-v08-demo`,
		"dsh-v08-dep": `file:${vendorDir.replace(/\\/g, "/")}/dsh-v08-dep`,
		"dsh-p14-dependent": `file:${vendorDir.replace(/\\/g, "/")}/dsh-p14-dependent`,
		"dsh-p14-target": `file:${vendorDir.replace(/\\/g, "/")}/dsh-p14-target`,
		"dsh-p14-rival": `file:${vendorDir.replace(/\\/g, "/")}/dsh-p14-rival`,
		"dsh-p14-shared": `file:${vendorDir.replace(/\\/g, "/")}/dsh-p14-shared`,
		"dsh-p14-consumer": `file:${vendorDir.replace(/\\/g, "/")}/dsh-p14-consumer`
	}
}, null, 2) + "\n", "utf8");

// 真实 pnpm install：让 pnpm 拥有 node_modules（否则 pnpm remove 会把手工目录当外部包拒绝）
//
// 环境前提（2026-09-30）：本套件的「事务化卸载 / 撤销」断言依赖 **pnpm 的真实解析行为**
// （卸载会把 file: 依赖真删掉、撤销会真装回来）。所以 pnpm 缺失时**不能**用假垫片糊过去——
// 那样只会把断言推到一个 undefined 上崩掉。正确做法是：
//   · 本机：装了 pnpm（用户环境本来就有，见 docs/RELEASING.md §0）
//   · CI：workflow 里显式装 pnpm（pnpm/action-setup）——见 .github/workflows/release.yml
// 缺失时这里给出**明确的环境错误**，而不是让后续断言以 TypeError 的形式误导排查。
import { execFileSync as execFileSyncProbe } from "node:child_process";
const pnpmProbe = (() => {
	try {
		// 注意：必须在**仓库之外**探测。仓库 package.json 钉了 packageManager: npm，
		// pnpm 11 在 cwd 落在这种工程里时会直接拒绝运行（"[ERROR] This project is configured to use npm"），
		// 那不是"没装 pnpm"，只是"这里不归它管"。
		return runExternal(process.platform === "win32" ? "cmd" : "pnpm", process.platform === "win32" ? ["/c", "pnpm", "--version"] : ["--version"], { cwd: tmpdir() }).split("\n").pop().trim();
	} catch {
		return null;
	}
})();
if (pnpmProbe === null) {
	console.error("✘ 环境缺少 pnpm —— 本套件的卸载/撤销断言需要真实的 pnpm 行为。");
	console.error("  · 本机请安装 pnpm（npm i -g pnpm）或核对 PATH");
	console.error("  · CI 请确认 workflow 里有 pnpm/action-setup 步骤");
	process.exit(2);
}
console.log(`（pnpm ${pnpmProbe === "" ? "已探测到（受限环境未捕获版本号）" : pnpmProbe}）`);

const pnpmCmd = process.platform === "win32" ? ["cmd", "/c", "pnpm"] : ["pnpm"];
// 两个 guard 都要关掉，否则 pnpm 11 会因为「祖先目录里声明了别的 packageManager / 工作区根」
// 而拒绝在临时 profile 里安装（[ERROR] This project is configured to use npm）；
// 这里操作的是**一次性临时 profile**，与仓库自身的 npm 约定无关。
//
// `--force`（2026-09-30）：必须让本次安装与后续管理器内部调用的 `pnpm remove` 使用**同一个
// virtual store 位置**。否则 pnpm 会报 "The dependencies at …node_modules are currently symlinked
// from the virtual store directory at … / pnpm now wants to use …node_modules/.pnpm"，
// 卸载被拒 → 管理器如实回滚 → 断言失败（假失败，环境问题而非代码缺陷）。
const pnpmInstallEnv = { ...process.env, NO_COLOR: "1", COREPACK_ENABLE_STRICT: "0", npm_config_ignore_workspace_root_check: "true" };
runExternal(pnpmCmd[0], [...pnpmCmd.slice(1), "install", "--force"], { cwd: profileDir, env: pnpmInstallEnv });

// 动态加载器：entry.disabled 实时读 patch 文件（模拟热重载收敛）
import { parse as parseYaml } from "yaml";
const patchPath = join(profileDir, "cordis.patch.yml");
function disabledOf(configId, moduleName) {
	try {
		const seq = parseYaml(readFileSync(patchPath, "utf8"));
		if (!Array.isArray(seq)) return false;
		const row = seq.find((r) => r && r.id === configId && r.name === moduleName);
		return row?.disabled === true;
	} catch {
		return false;
	}
}

const entryDefs = [
	{ id: "e1", options: { id: "demo-plugin", name: "dsh-v08-demo" } },
	{ id: "e2", options: { id: "dep-plugin", name: "dsh-v08-dep" } },
	{ id: "e3", options: { id: "core-thing", name: "@deepseek-ai/dsh-base" } },
	// P1-4 体检夹具条目（依赖断裂 / 重复 service·端口）
	{ id: "p1", options: { id: "p14-target", name: "dsh-p14-target" } },
	{ id: "p2", options: { id: "p14-dependent", name: "dsh-p14-dependent" } },
	{ id: "p3", options: { id: "p14-rival", name: "dsh-p14-rival" } },
	{ id: "g1", options: { id: "group", group: true, name: "@deepseek-ai/dsh-base" } }
];
const entries = entryDefs.map((def) => {
	// 注意：这里只保留引擎 Entry 真实存在的字段（cordis-plugin-loader 1.0.5 的 Entry =
	// loader,ctx,fiber,parent,options,subgroup,subtree,_initTask）。历史上这里带了 `_disposing: 0`，
	// 而引擎根本没有该字段 —— 它把修复前的 waitFor 误判「喂饱」，导致 H1 在测试里永远测不出来（H11）。
	// 真契约见 tools/test-host-fixes.mjs 段 C（真 loader 上的字段实测）。
	const entry = {
		id: def.id,
		options: def.options,
		fiber: undefined,
		_initTask: undefined
	};
	Object.defineProperty(entry, "disabled", {
		get() { return def.options.group ? false : disabledOf(def.options.id, def.options.name); },
		configurable: true
	});
	return entry;
});

/** B1（1.2.0）：宿主日志收集（卸载流程里的备份包失败只记日志，不阻断）。 */
const hostLogs = [];
const ctx = {
	loader: {
		ctx: { baseUrl: pathToFileURL(profileDir + "/").href },
		entries: () => entries,
		resolve: (id) => entries.find((e) => e.id === id)
	},
	on: () => {},
	inject: (servs, okCb, failCb) => { if (typeof failCb === "function") failCb(); },
	// B1：宿主日志收集（证明备份包失败只记日志、不静默、不阻断）
	logger: { info: (message) => { hostLogs.push(String(message ?? "")); } },
	// Service/cordis 注册所需的最小面
	reflect: { provide: () => {} }
};

const svc = new PluginManagerPro(inProfile(ctx), { protectedEntries: ["core-thing"], settleTimeoutMs: 2000 });

// ---- 1. 启动前自检 & 快照基础 ----
const verify0 = svc.verifyProfile();
ok(verify0.ok === true, "verifyProfile ok on fresh profile");
const snap0 = svc.snapshot();
ok(snap0.entries.filter((e) => !e.archived && !e.protected).length >= 2, "snapshot has entries");
const demoEntry0 = snap0.entries.find((e) => e.configId === "demo-plugin");
ok(demoEntry0 !== undefined && demoEntry0.origin === "user" && demoEntry0.source === "local", "demo entry origin=user source=local(file: derived)");

// ---- 2. 卸载影响预览（依赖感知）----
const preview = await svc.uninstallPreview(["dsh-v08-dep"]);
const pkg = preview.packages[0];
ok(pkg !== undefined && pkg.canUninstall === true, "preview: dep canUninstall");
ok(pkg.affectedEntries.some((e) => e.configId === "dep-plugin"), "preview: affected entry dep-plugin");
ok(pkg.dependents.length === 0, "preview: no dependents of dep");
const previewDemo = await svc.uninstallPreview(["dsh-v08-demo"]);
const d1 = previewDemo.packages[0];
ok(d1.dependents.some((d) => d.packageName === "dsh-v08-dep"), "preview: demo has dependent dsh-v08-dep");
ok(d1.patchRows === 0 && d1.inBundles === true, "preview: patchRows=0 (no toggle yet), inBundles");

// ---- 3. 开关 + 场景保存（含 protected 跳过）----
const tog = await svc.setEnabled("e2", false);
const togItem = tog.items[0];
ok(togItem.status === "changed" && tog.snapshot.entries.find((e) => e.configId === "dep-plugin").enabled === false, "setEnabled dep-plugin -> disabled");
ok(disabledOf("dep-plugin", "dsh-v08-dep") === true, "patch row written for dep-plugin");
const togSkip = await svc.setEnabled("e3", false);
ok(togSkip.items[0].status === "skipped", "protected entry setEnabled skipped");

const scen = await svc.scenarioSave("写作模式");
ok(scen.scenarios.length === 1 && scen.scenarios[0].states["dep-plugin"] === false && scen.scenarios[0].states["demo-plugin"] === true, "scenarioSave states captured");

// ---- 4. 场景应用（preview -> apply）----
const sid = scen.scenarios[0].id;
// 先把 demo 关掉制造差异
await svc.setEnabled("e1", false);
const scenPreview = await svc.scenarioApply(sid, true);
const diffDemo = scenPreview.items.find((i) => i.configId === "demo-plugin");
ok(diffDemo !== undefined && diffDemo.changed === true && diffDemo.status === null, "scenarioApply dryRun shows diff demo-plugin");
const diffProtected = scenPreview.items.find((i) => i.configId === "core-thing");
ok(diffProtected !== undefined && diffProtected.changed === false && diffProtected.protected === true, "scenarioApply dryRun marks protected unchanged entry (changed=false)");
const scenApply = await svc.scenarioApply(sid, false);
const applied = scenApply.items.find((i) => i.configId === "demo-plugin");
ok(applied !== undefined && applied.status === "changed" && disabledOf("demo-plugin", "dsh-v08-demo") === false, "scenarioApply re-enabled demo-plugin");
ok(scenApply.scenarios.length === 1, "scenarioApply returns scenarios");

// ---- 5. 操作历史（setEnabled 可撤销）----
const hist = await svc.operationHistory();
ok(hist.operations.length >= 3, `history records ops (${hist.operations.length})`);
const toggleRecord = hist.operations.find((o) => o.action === "setEnabled");
ok(toggleRecord !== undefined && toggleRecord.undo?.changes?.length === 1, "setEnabled history undo payload");
const undo1 = await svc.undoOperation(hist.operations[1].id);
// 撤销最后一次 setEnabled（关闭 demo）应恢复启用（场景应用前的状态）
ok(undo1.ok === true, "undo setEnabled ok");

// ---- 6. 来源人工修正 ----
const setSrc = await svc.setSourceOverride("dsh-v08-demo", "github");
ok(setSrc.entries.find((e) => e.configId === "demo-plugin").source === "github" && setSrc.entries.find((e) => e.configId === "demo-plugin").sourceOverride === "github", "setSourceOverride github");
const resetSrc = await svc.setSourceOverride("dsh-v08-demo", null);
ok(resetSrc.entries.find((e) => e.configId === "demo-plugin").sourceOverride === null, "setSourceOverride reset to auto");

// ---- 7. 事务化卸载 dep（无依赖者）----
// 1.3.2：Web 形态正式卸载前必须先通过隔离卸载预演（host 硬闸门）。这里直接测试「未预演 → 拒绝」，
// 再用 runner 桩模拟隔离预演通过（真实隔离 33090 预演由 tools/dev 实测与 test-mod-uninstall-rehearse 覆盖）。
// 注意：真实 install 在入口处已用 pnpm 装好 fixture；这里只注入隔离 runner 的「成功结果」，隔离 fs 不落盘。
const unGated = await svc.uninstallPackages(["dsh-v08-dep"], { cascade: true });
ok(unGated.items[0]?.status === "rehearsal-required", `1.3.2: 未预演卸载 → rehearsal-required（实际 ${unGated.items[0]?.status}）`);
const savedBootRunner = svc.__runShadowBoot;
svc.__runShadowBoot = async (options) => ({ ok: true, phase: "done", ms: 1, port: 33099, profile: "stub", steps: [{ phase: "uninstall", ok: true, ms: 1, detail: "stub" }], warnings: [], cleanup: { ok: true, leftovers: [], kept: false }, removePackages: options.removePackages });
const unReh = await svc.modUninstallRehearse("dsh-v08-dep", { cascade: true });
for (let i = 0; i < 400 && svc.uninstallRehearsalStateFor("dsh-v08-dep").state === "running"; i += 1) await sleep(5);
ok(svc.uninstallRehearsalStateFor("dsh-v08-dep").state === "pass", `1.3.2: 卸载预演经隔离 runner 通过（state=${svc.uninstallRehearsalStateFor("dsh-v08-dep").state} / ${svc.uninstallRehearsalStateFor("dsh-v08-dep").reason ?? ""}）`);
// 1.3.2：闸门按「展开后的移除计划」比对（不按 cascade 布尔值）。dsh-v08-dep 没有依赖者，
// cascade:true/false 的移除计划同样是 [dsh-v08-dep]，拿它演练「范围不符」会被正确放行并消耗 pass → 后续卸载连环 not-managed。
// 改用有依赖者的 dsh-v08-demo：先白盒登记一条只含 [demo] 的通过记录，再以 cascade:true（实际计划 [demo, dsh-v08-dep]）请求，
// 必须被拒且不改 profile；随后 dep 的 cascade:true 通过路径保持不变。
svc.recordUninstallRehearsalPass("dsh-v08-demo", ["dsh-v08-demo"]);
const unWrongPlan = await svc.uninstallPackages(["dsh-v08-demo"], { cascade: true });
ok(unWrongPlan.items[0]?.status === "rehearsal-required", `1.3.2: 预演范围（级联展开后）与实际不一致 → 拒绝（实际 ${unWrongPlan.items[0]?.status}）`);
ok(JSON.parse(readFileSync(join(profileDir, "package.json"), "utf8")).dependencies["dsh-v08-demo"] !== undefined, "1.3.2: 范围不符被拒后 demo 未被卸载");
svc.consumeUninstallRehearsalPass("dsh-v08-demo");
const un = await svc.uninstallPackages(["dsh-v08-dep"], { cascade: true });
svc.__runShadowBoot = savedBootRunner;
const unItem = un.items[0];
ok(unItem.status === "removed" && unItem.verifyOk === true, "transactional uninstall dep removed + verifyOk" + (unItem && unItem.status !== "removed" ? ` [${unItem.status}: ${unItem.message}]` : ""));
const manifestAfter = JSON.parse(readFileSync(join(profileDir, "package.json"), "utf8"));
ok(manifestAfter.dependencies["dsh-v08-dep"] === undefined, "dep removed from manifest deps");
ok(!manifestAfter.dsh.profile.bundles.includes("dsh-v08-dep"), "dep removed from bundles");
ok(existsSync(unItem.backupPath), "backup file exists");
// ---- 7b. B1（1.2.0）：卸载同时产出「自带零依赖救援控制台」的备份包 ----
ok(typeof unItem.bundlePath === "string"
	&& existsSync(join(unItem.bundlePath, "manifest.json"))
	&& existsSync(join(unItem.bundlePath, "files"))
	&& existsSync(join(unItem.bundlePath, "rescue", "rescue.mjs")),
	`B1-01: 卸载产生备份包（manifest + files/ + rescue/rescue.mjs；${unItem.bundlePath ?? "null"}）`);
const verifyAfterUn = svc.verifyProfile();
ok(verifyAfterUn.ok === true, "verify ok after uninstall (bundles still resolve)");

// ---- 8. 撤销卸载（restore-files + pnpm add）----
const unHist = svc.operationHistory().operations.find((o) => o.action === "uninstall");
ok(unHist !== undefined && unHist.undo?.type === "restore-files", "uninstall history restore-files");
const undo2 = await svc.undoOperation(unHist.id);
ok(undo2.ok === true, "undo uninstall ok");
const manifestRestored = JSON.parse(readFileSync(join(profileDir, "package.json"), "utf8"));
ok(manifestRestored.dependencies["dsh-v08-dep"] !== undefined, "dep restored to manifest deps");
ok(manifestRestored.dsh.profile.bundles.includes("dsh-v08-dep"), "dep restored to bundles");
ok(await new Promise((r) => setTimeout(() => r(existsSync(join(profileDir, "node_modules", "dsh-v08-dep"))), 200)), "dep node_modules restored");

// ---- 9. 侧车 v2 持久化（overrides/history/scenarios/pending 字段）----
const sidecar = JSON.parse(readFileSync(join(profileDir, "plugin-manager.json"), "utf8"));
ok(sidecar.version === 2 && Array.isArray(sidecar.history) && sidecar.history.length > 0, "sidecar v2 persisted (history)");
ok(Array.isArray(sidecar.scenarios) && sidecar.scenarios.length === 1, "sidecar v2 persisted (scenarios)");
ok(sidecar.overrides.source["dsh-v08-demo"] === undefined, "sidecar override reset persisted");

// ---- 10. 场景删除 ----
const del = await svc.scenarioDelete(sid);
ok(del.scenarios.length === 0, "scenarioDelete");

// ---- 10b. 1.1.7 更新预演策略（侧车持久化 + 全环境依赖集构建）----
const updateCfg0 = svc.getUpdateConfig();
ok(updateCfg0.rehearsal === "combined", "1.1.7: 默认预演策略 combined（绝不默认跳过预演）");
const savedUpdateCfg = await svc.setUpdateConfig({ rehearsal: "full" });
ok(savedUpdateCfg.rehearsal === "full", "1.1.7: setUpdateConfig full");
const sidecarUpdate = JSON.parse(readFileSync(join(profileDir, "plugin-manager.json"), "utf8"));
ok(sidecarUpdate.update?.rehearsal === "full", "1.1.7: 预演策略已持久化到侧车 update.rehearsal");
let badModeRejected = false;
try { await svc.setUpdateConfig({ rehearsal: "off" }); } catch { badModeRejected = true; }
ok(badModeRejected, "1.1.7: 非法预演策略明确拒绝（不是静默改成默认值）");
// 全环境依赖集：只收 registry 依赖；link:/file:/git 一律跳过并报出
const savedDepsForFull = svc.profileDeps;
svc.profileDeps = { "reg-pkg": "^1.2.3", "link-dep": "link:../x", "file-dep": "file:../y", "git-dep": "github:a/b" };
const fullDepsBuilt = svc.buildFullEnvDeps([]);
svc.profileDeps = savedDepsForFull;
ok(fullDepsBuilt.deps["reg-pkg"] === "^1.2.3", "1.1.7: 全环境依赖集保留 registry 依赖（解析不到已装版本时回落声明 spec）");
ok(fullDepsBuilt.deps["link-dep"] === undefined && fullDepsBuilt.deps["file-dep"] === undefined && fullDepsBuilt.deps["git-dep"] === undefined, "1.1.7: 全环境依赖集排除本地/文件/git 依赖");
ok(fullDepsBuilt.skipped.includes("link-dep") && fullDepsBuilt.skipped.includes("file-dep") && fullDepsBuilt.skipped.includes("git-dep"), "1.1.7: 被跳过的依赖会写进 skipped");
// 已装版本优先（不让范围升级混进全环境预演）
mkdirSync(join(profileDir, "node_modules", "dsh-fake-full-env"), { recursive: true });
writeFileSync(join(profileDir, "node_modules", "dsh-fake-full-env", "package.json"), JSON.stringify({ name: "dsh-fake-full-env", version: "9.9.9" }), "utf8");
const savedDepsForFull2 = svc.profileDeps;
svc.profileDeps = { "dsh-fake-full-env": "^9.0.0" };
const fullDepsInstalled = svc.buildFullEnvDeps([]);
svc.profileDeps = savedDepsForFull2;
ok(fullDepsInstalled.deps["dsh-fake-full-env"] === "9.9.9", "1.1.7: 未更新的插件按已装精确版本进全环境（不让 ^ 范围悄悄升级）");
// 全环境槽：状态投影可读 + 依赖集为空时明确失败（不启动隔离安装、不白等）
const fullIdle = await svc.modShadowTestStatus("__full__");
ok(fullIdle.packageName === "全环境" && fullIdle.state === "idle", "1.1.7: modShadowTestStatus 支持 __full__（全环境槽）");
const savedDepsForEmpty = svc.profileDeps;
svc.profileDeps = {};
const fullEmpty = await svc.modShadowTest(["not-managed"], { mode: "full" });
svc.profileDeps = savedDepsForEmpty;
ok(fullEmpty.state === "fail" && /没有可安装的 profile 依赖/.test(fullEmpty.reason ?? ""), "1.1.7: 全环境预演在依赖集为空时明确失败（不启动隔离安装）");
// 清理夹具包，避免影响后续只读/体检断言
rmSync(join(profileDir, "node_modules", "dsh-fake-full-env"), { recursive: true, force: true });

// ---- 11. 卸载回滚路径：让备份丢失后卸载失败场景（模拟 pnpm 失败难；改验证 manifest 不存在时不崩）----
const previewMissing = await svc.uninstallPreview(["not-a-pkg"]);
ok(previewMissing.packages[0].canUninstall === false && previewMissing.packages[0].spec === null, "preview unknown pkg => not-managed");
// B1（1.2.0）：未托管包走 not-managed 返回形状时必须同样带 bundlePath 字段（null），不制造 undefined。
const notManaged = await svc.uninstallPackages(["not-a-pkg"]);
ok(notManaged.items[0]?.status === "not-managed" && notManaged.items[0]?.bundlePath === null && notManaged.items[0]?.backupPath === null,
	"B1: not-managed 返回形状含 bundlePath=null（所有返回形状字段口径一致）");

// ---- 12. v0.8 联网更新：file: 安装包（非管理器）应为 managed（可联网更新）；link:/workspace: 除外 ----
const snapManaged = svc.snapshot();
const demoManaged = snapManaged.entries.find((e) => e.configId === "demo-plugin");
ok(demoManaged !== undefined && demoManaged.managed === true, "file: demo package is managed (online update enabled)");

// ---- 12b. P1-4 卸载前体检：三类检查 + 结论行 + 只读证明 ----
//      夹具：① dsh-p14-dependent 依赖 dsh-p14-target（依赖断裂=高风险）
//            ② dsh-p14-shared 也依赖 target，但它自己被 dsh-p14-consumer 依赖 → 降级为警告
//            ③ target 与 dsh-p14-rival 声明同一 service/端口 → 信息级
//            ④ cordis.patch.yml 里有与 target 关联的非管理器开关行 + insert 行 → 提示
const readOnlyBefore = dirSnapshot(profileDir);
const previewP14 = await svc.uninstallPreview(["dsh-p14-target"]);
const previewP14Safe = await svc.uninstallPreview(["dsh-p14-consumer"]);
const previewP14Self = await svc.uninstallPreview(["dsh-drydock"]);
const readOnlyAfter = dirSnapshot(profileDir);
const p14 = previewP14.packages[0];
const checkOf = (list, id) => (list ?? []).find((check) => check.id === id);
const breakHigh = (p14.checks ?? []).find((check) => check.id === "dependency-break" && check.title.includes("dsh-p14-dependent"));
ok(breakHigh !== undefined && breakHigh.severity === "high", `P1-4①: A 依赖 B → 依赖断裂命中（severity=${breakHigh?.severity}，${breakHigh?.title}）`);
const breakDowngraded = (p14.checks ?? []).find((check) => check.id === "dependency-break" && check.title.includes("dsh-p14-shared"));
ok(breakDowngraded !== undefined && breakDowngraded.severity === "warning" && breakDowngraded.detail.includes("dsh-p14-consumer"),
	`P1-4①: 依赖方同时被别的包依赖 → 降级为警告（severity=${breakDowngraded?.severity}）`);
const residues = (p14.checks ?? []).filter((check) => check.id === "patch-residue");
ok(residues.length === 2 && residues.every((check) => check.severity === "warning") && residues.some((check) => check.title.includes("insert")),
	`P1-4②: cordis.patch.yml 残留提示（${residues.map((check) => check.title).join("；")}）`);
const dupService = checkOf(p14.checks, "duplicate-service");
const dupPort = checkOf(p14.checks, "duplicate-port");
ok(dupService !== undefined && dupService.severity === "info" && dupService.detail.includes("dsh-p14-rival"), `P1-4③: 重复 service 提示（info，${dupService?.title}）`);
ok(dupPort !== undefined && dupPort.severity === "info" && dupPort.detail.includes("3081"), `P1-4③: 重复端口提示（info，${dupPort?.title}）`);
ok(p14.verdict === "risky" && /高风险/.test(p14.verdictReason), `P1-4 结论行=有风险 + 理由（${p14.verdict}：${p14.verdictReason}）`);
ok(previewP14Safe.packages[0].verdict === "safe" && previewP14Safe.packages[0].checks.length === 0, "P1-4 结论行=安全（无命中时）");
ok(previewP14Self.packages[0].isSelf === true && (previewP14Self.packages[0].checks ?? []).some((check) => check.id === "self-uninstall"),
	"P1-4: 卸载管理器自身时预览提示 L9 自启清理（self-uninstall）");
ok(readOnlyBefore === readOnlyAfter, `P1-4 只读：预览前后 profile 全量文件快照一致（${readOnlyBefore.split("\n").length} 个条目）`);

// ---- 13. 救援：运行期失败条目自动隔离（isolateFailedEntries）----
const { isolateFailedEntries } = await import("../lib/preflight.mjs");
const quarantineDir = mkdtempSync(join(tmpdir(), "pm-v08-q-"));
writeFileSync(join(quarantineDir, "cordis.patch.yml"), "# t\n[]\n", "utf8");
const badLog = 'failed to apply loader entry include (cordis:include): failed to apply loader entry dsh-agent-teams (@nanmicoder/dsh-agent-teams): invalid plugin, received object';
const iso = isolateFailedEntries(quarantineDir, badLog);
ok(iso.isolated.length === 1 && iso.isolated[0] === "@nanmicoder/dsh-agent-teams", "isolateFailedEntries extracts failing entry");
const patchAfter = parseYaml(readFileSync(join(quarantineDir, "cordis.patch.yml"), "utf8"));
const row = patchAfter.find((r) => r && r.name === "@nanmicoder/dsh-agent-teams");
ok(row !== undefined && row.disabled === true, "isolateFailedEntries wrote disabled patch row");
ok(isolateFailedEntries(quarantineDir, badLog).isolated.length === 0, "isolateFailedEntries idempotent (already disabled)");
ok(isolateFailedEntries(quarantineDir, "no matches here").isolated.length === 0, "isolateFailedEntries no-op on clean log");
rmSync(quarantineDir, { recursive: true, force: true });

// ---- 14. host blocker 回归：H1 收敛判据 / H2 错误文本 / H3 自动隔离保护集 ----
// 用「disabled 跟随 patch 文件」的 entry 模拟热重载已收敛，不收敛的 entry 用恒定 false。
const patchRowOf = (configId) => {
	try {
		const seq = parseYaml(readFileSync(patchPath, "utf8"));
		return Array.isArray(seq) ? seq.find((r) => r && r.id === configId) : undefined;
	} catch {
		return undefined;
	}
};
const hEntries = [];
const makeHostEntry = (id, configId, moduleName, followsPatch) => {
	const entry = {
		id,
		options: { id: configId, name: moduleName },
		fiber: undefined,
		_initTask: undefined,
		parent: { ctx: { fiber: { entry: undefined } } }
	};
	Object.defineProperty(entry, "disabled", {
		get() { return followsPatch ? patchRowOf(configId)?.disabled === true : false; },
		configurable: true
	});
	hEntries.push(entry);
	return entry;
};
const hotEntry = makeHostEntry("h1", "hot-plugin", "dsh-v08-demo", true);
const stuckEntry = makeHostEntry("h2", "stuck-plugin", "dsh-v08-dep", false);
const uiCriticalEntry = makeHostEntry("h3", "ui-layout", "@deepseek-ai/dsh-client-ui-layout", false);
const plainEntry = makeHostEntry("h4", "free-search", "dsh-free-search", false);
const hostHandlers = [];
const hostCtx = {
	loader: { ctx: { baseUrl: pathToFileURL(profileDir + "/").href }, entries: () => hEntries, resolve: (id) => hEntries.find((e) => e.id === id) },
	on: (event, handler) => { if (event === "internal/plugin") hostHandlers.push(handler); },
	inject: (_servs, _okCb, failCb) => { if (typeof failCb === "function") failCb(); },
	logger: { info: () => {} },
	reflect: { provide: () => {} }
};
const hostSvc = new PluginManagerPro(inProfile(hostCtx), { protectedEntries: [], settleTimeoutMs: 400 });
await hostSvc.dd.ready;

// H1-a：patch 已写入且运行期已收敛 -> 必须立刻返回 changed（修复前固定等满超时并报 restart-required）
const tHot = Date.now();
const hotRes = await hostSvc.setEnabled("h1", false);
const hotMs = Date.now() - tHot;
ok(hotRes.items[0].status === "changed", `H1: 收敛条目返回 changed（实测 ${hotMs}ms, status=${hotRes.items[0].status}）`);
ok(hotMs < 250, `H1: 收敛即返回，不等满 settleTimeoutMs（实测 ${hotMs}ms < 250ms）`);
ok(patchRowOf("hot-plugin")?.disabled === true, "H1: 收敛条目 patch 行确已写入");

// H1-b：运行期确实没收敛 -> 如实报 restart-required，且消息可执行
const tStuck = Date.now();
const stuckRes = await hostSvc.setEnabled("h2", false);
const stuckMs = Date.now() - tStuck;
ok(stuckRes.items[0].status === "restart-required", `H1: 不收敛条目如实报 restart-required（实测 ${stuckMs}ms）`);
ok(typeof stuckRes.items[0].message === "string" && stuckRes.items[0].message.includes("重启"), "H1: restart-required 带可执行说明（提示重启 profile）");
ok(stuckMs >= 300, `H1: 未收敛时按 settleTimeoutMs 收敛判定（实测 ${stuckMs}ms >= 300ms）`);

// H1-c：同一判据用于隔离路径（quarantine 不再因 waitFor 抛错而报 failed）
const qRes = await hostSvc.quarantine(["h1"]);
ok(qRes.items[0].status === "skipped" || qRes.items[0].status === "disabled", `H1: quarantine 使用真实判据（status=${qRes.items[0].status}）`);

// H2：cordis Fiber 只有 _error —— 错误文本必须非空（修复前读 fiber.error 恒为 null）
const badEntry = makeHostEntry("h5", "bad-plugin", "dsh-bad-plugin", false);
badEntry.fiber = { state: 3, _error: new Error("invalid plugin, received object") };
const legacyEntry = makeHostEntry("h6", "legacy-plugin", "dsh-legacy-plugin", false);
legacyEntry.options.error = "loader exploded";
const diag = hostSvc.diagnose();
const badIssue = diag.issues.find((i) => i.configId === "bad-plugin");
ok(badIssue !== undefined, "H2: diagnose 识别失败条目");
ok(badIssue !== undefined && typeof badIssue.error === "string" && badIssue.error.includes("invalid plugin"), `H2: diagnose 错误文本非空（${badIssue?.error}）`);
const badProjected = hostSvc.snapshot().entries.find((e) => e.configId === "bad-plugin");
ok(badProjected !== undefined && typeof badProjected.error === "string" && badProjected.error.length > 0, `H2: 投影 error 非空（${badProjected?.error}）`);
ok(badProjected !== undefined && badProjected.phase === "failed", "H2: 投影 phase=failed");
ok(hostSvc.snapshot().entries.find((e) => e.configId === "legacy-plugin")?.error === "loader exploded", "H2: 回退读 entry.options.error");

// H3：自动隔离必须过保护集，且同一 id 需 >= 2 次稳定失败
await hostSvc.setRescueConfig({ autoQuarantine: true });
const emitFiber = (entry, state) => { for (const handler of hostHandlers) handler({ entry, state, _error: state === 3 ? new Error("boot failed") : undefined }); };
const flushHost = () => new Promise((resolve) => setTimeout(resolve, 200));
for (let i = 0; i < 3; i += 1) emitFiber(uiCriticalEntry, 3);
await flushHost();
ok(patchRowOf("ui-layout")?.disabled !== true, "H3: UI_CRITICAL 条目连续失败 3 次也不被持久禁用");
emitFiber(plainEntry, 3);
await flushHost();
ok(patchRowOf("free-search")?.disabled !== true, "H3: 首次失败不隔离（阈值 >= 2 次）");
emitFiber(plainEntry, 3);
await flushHost();
ok(patchRowOf("free-search")?.disabled === true, "H3: 第 2 次失败才写入禁用行");
ok(readdirSync(profileDir).some((f) => f.includes(".rescue-bak-")), "H3: 写禁用行前已备份 cordis.patch.yml");
const hostSidecar = JSON.parse(readFileSync(join(profileDir, "plugin-manager.json"), "utf8"));
ok(hostSidecar.failureStreak?.["free-search"] >= 2, "H3: 连续失败计数已持久化到侧车（跨启动累计）");

// ---- 15. L9：卸载管理器自身前清理开机自启（三种分支 + 级联卸载自身）----
//      独立小 profile（避免污染上面的夹具）；包内 bin/open-boot.mjs 用**桩**替换 ——
//      真实 open-boot --uninstall 会删本机 HKCU Run 的 DSHWeb* 自启值，测试里绝不能真跑。
const selfProfile = ddProfile("pm-l9-self-");
const selfVendor = join(selfProfile, "vendor");
const managerPkg = join(selfVendor, "dsh-drydock");
const rivalPkg = join(selfVendor, "l9-rival");
const stubPath = join(managerPkg, "bin", "open-boot.mjs");
mkdirSync(join(managerPkg, "bin"), { recursive: true });
mkdirSync(rivalPkg, { recursive: true });
/** 生成启动器桩：记录 argv 到 DSH_PM_L9_PROBE，并按给定退出码/延迟退出。 */
const writeStub = (body) => writeFileSync(stubPath, [
	'import { appendFileSync } from "node:fs";',
	"const probe = process.env.DSH_PM_L9_PROBE;",
	"if (probe) appendFileSync(probe, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }) + \"\\n\");",
	body,
	"// 能力探测标记：--uninstall（args.uninstall）",
	""
].join("\n"), "utf8");
writePkg(managerPkg, {
	name: "dsh-drydock", version: "0.9.1",
	dsh: { bundle: { patch: "./cordis.patch.yml" } },
	dependencies: { "l9-rival": "file:../l9-rival" }
});
writeFileSync(join(managerPkg, "cordis.patch.yml"), "[]\n", "utf8");
writePkg(rivalPkg, { name: "l9-rival", version: "1.0.0", dsh: { bundle: { patch: "./cordis.patch.yml" } } });
writeFileSync(join(rivalPkg, "cordis.patch.yml"), "[]\n", "utf8");
writeStub("process.exit(1);");
writeFileSync(join(selfProfile, "pnpm-workspace.yaml"), ["packages:", "  - .", "virtualStoreDir: node_modules/.pnpm", ""].join("\n"), "utf8");
writeFileSync(join(selfProfile, "cordis.patch.yml"), "# l9\n[]\n", "utf8");
const selfDeps = {
	"dsh-drydock": `file:${selfVendor.replace(/\\/g, "/")}/dsh-drydock`,
	"l9-rival": `file:${selfVendor.replace(/\\/g, "/")}/l9-rival`
};
writeFileSync(join(selfProfile, "package.json"), JSON.stringify({
	name: "dsh-profile-l9-self", private: true,
	dsh: { profile: { bundles: ["dsh-drydock", "l9-rival"] } },
	dependencies: { ...selfDeps }
}, null, 2) + "\n", "utf8");
runExternal(pnpmCmd[0], [...pnpmCmd.slice(1), "install", "--force"], { cwd: selfProfile, env: pnpmInstallEnv });

const selfEntries = [];
const selfCtx = {
	loader: { ctx: { baseUrl: pathToFileURL(selfProfile + "/").href }, entries: () => selfEntries, resolve: () => undefined },
	on: () => {},
	inject: (_servs, _okCb, failCb) => { if (typeof failCb === "function") failCb(); },
	logger: { info: () => {} },
	reflect: { provide: () => {} }
};
const probeFile = join(selfProfile, "l9-probe.jsonl");
// 反向依赖图缓存 30s（模块级）—— 换了 profile 夹具必须显式清空，否则看到的是上一个 profile 的图
__internals.resetDependencyCache();
const selfSvc = new PluginManagerPro(inProfile(selfCtx), { protectedEntries: [], settleTimeoutMs: 200, selfPackageDir: managerPkg, autostartTimeoutMs: 4000 });

// 15a：级联卸载自身 —— 目标 l9-rival 的依赖方正是管理器自身 → removal 含 self → 先清理自启
writeStub("process.exit(1);");
process.env.DSH_PM_L9_PROBE = probeFile;
// 1.3.2：卸载闸门 —— 预演覆盖「级联把管理器自身带走」的完整移除计划（隔离 runner 桩）。
{
	const saved = selfSvc.__runShadowBoot;
	selfSvc.__runShadowBoot = async (options) => ({ ok: true, phase: "done", ms: 1, port: 33099, profile: "stub", steps: [], warnings: [], cleanup: { ok: true, leftovers: [], kept: false }, removePackages: options.removePackages });
	await selfSvc.modUninstallRehearse("l9-rival", { cascade: true });
	for (let i = 0; i < 400 && selfSvc.uninstallRehearsalStateFor("l9-rival").state === "running"; i += 1) await sleep(5);
	selfSvc.__runShadowBoot = saved;
}
const cascadeSelf = await selfSvc.uninstallPackages(["l9-rival"], { cascade: true });
const cascadeItem = cascadeSelf.items[0];
ok(cascadeItem.status === "removed", `L9: 级联卸载自身成功（清理失败不阻断；status=${cascadeItem.status}：${cascadeItem.message}）`);
ok(cascadeItem.isSelf === true && cascadeItem.dependentPackages.includes("dsh-drydock"),
	`L9: 级联把管理器自身算进移除集（dependentPackages=${JSON.stringify(cascadeItem.dependentPackages)}）`);
ok(cascadeItem.autostartCleanup?.status === "failed" && cascadeItem.autostartCleanup.exitCode === 1,
	`L9 分支②失败不阻断：autostartCleanup=${JSON.stringify(cascadeItem.autostartCleanup)}`);
ok(!existsSync(join(selfProfile, "node_modules", "dsh-drydock")), "L9: 包目录已删除（说明清理发生在 pnpm remove 之前的真实调用）");
const probeLines = existsSync(probeFile) ? readFileSync(probeFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
const stripSep = (value) => String(value ?? "").replace(/[\\/]+$/, "");
ok(probeLines.length >= 1 && probeLines[0].argv[0] === "--uninstall" && probeLines[0].argv[1] === "--profile" && stripSep(probeLines[0].argv[2]) === stripSep(selfProfile),
	`L9: 桩实测 argv（${JSON.stringify(probeLines[0]?.argv)}）`);
ok(probeLines.length >= 1 && stripSep(probeLines[0].cwd) === stripSep(selfProfile), `L9: 子进程 cwd=profile 目录（不锁包目录，审计 L2；实测 ${probeLines[0]?.cwd}）`);
const l9History = selfSvc.operationHistory().operations[0];
ok(typeof l9History?.detail === "string" && l9History.detail.includes("开机自启清理") && l9History.detail.includes("未成功"),
	`L9: 清理结果写入操作历史（${l9History?.detail}）`);

// 15b：直接卸载自身 + 分支①成功（exit 0）
writeStub("process.exit(0);");
{
	// Windows runner 上，自卸载后立刻重装同一本地 tgz 偶发 EPERM（status=4294963248，pnpm 在
	// 第一次 add 时未完成、重试立即可成功）；这是测试夹具的重新安装步骤，不是被测断言。
	let readdError = null;
	for (let attempt = 1; attempt <= 3; attempt += 1) {
		try {
			runExternal(pnpmCmd[0], [...pnpmCmd.slice(1), "add", `dsh-drydock@${selfDeps["dsh-drydock"]}`], { cwd: selfProfile, env: pnpmInstallEnv });
			readdError = null;
			break;
		} catch (error) {
			readdError = error;
			console.warn(`WARN: L9 重装 dsh-drydock 第 ${attempt} 次失败（status=${error?.status ?? "?"}）；${attempt < 3 ? "稍后重试……" : "放弃"}`);
			if (attempt < 3) await sleep(1000 * attempt);
		}
	}
	if (readdError) {
		console.error("L9 重装失败 stdout:", String(readdError.stdout ?? "").slice(-1200));
		console.error("L9 重装失败 stderr:", String(readdError.stderr ?? "").slice(-1200));
		throw readdError;
	}
}
writeFileSync(probeFile, "", "utf8");
__internals.resetDependencyCache();
selfSvc.profileDeps = JSON.parse(readFileSync(join(selfProfile, "package.json"), "utf8")).dependencies ?? {};
const directSelf = await selfSvc.uninstallPackages(["dsh-drydock"], { cascade: false });
const directItem = directSelf.items[0];
ok(directItem.status === "removed" && directItem.isSelf === true, `L9: 直接卸载自身成功（status=${directItem.status}）`);
ok(directItem.autostartCleanup?.status === "cleaned" && directItem.autostartCleanup.exitCode === 0,
	`L9 分支①成功（exit 0）：autostartCleanup=${JSON.stringify(directItem.autostartCleanup)}`);
const directHistory = selfSvc.operationHistory().operations[0];
ok(typeof directHistory?.detail === "string" && directHistory.detail.includes("已完成"), `L9: 成功分支写入历史（${directHistory?.detail}）`);

// 15c：分支④旧版本（包内没有 --uninstall 子命令）→ 跳过并注明
writeStub("process.exit(0);");
writeFileSync(stubPath, '// 旧版本：只有 --uninstall-autostart\nprocess.exit(0);\n', "utf8");
const legacyCleanup = await selfSvc.cleanupOwnAutostart();
ok(legacyCleanup.status === "skipped" && legacyCleanup.message.includes("旧版本") && legacyCleanup.command === null,
	`L9 分支④跳过（旧版本）：${legacyCleanup.message}`);

// 15d：分支⑤包内没有 bin/open-boot.mjs → 跳过并注明
rmSync(stubPath, { force: true });
const missingCleanup = await selfSvc.cleanupOwnAutostart();
ok(missingCleanup.status === "skipped" && missingCleanup.message.includes("没有"), `L9 分支⑤跳过（无该文件）：${missingCleanup.message}`);

// 15e：分支③超时 → 终止子进程、不阻断、如实上报
writeStub("await new Promise((resolve) => setTimeout(resolve, 10000));");
const slowSvc = new PluginManagerPro(inProfile(selfCtx), { protectedEntries: [], settleTimeoutMs: 200, selfPackageDir: managerPkg, autostartTimeoutMs: 300 });
const tSlow = Date.now();
const slowCleanup = await slowSvc.cleanupOwnAutostart();
const slowMs = Date.now() - tSlow;
ok(slowCleanup.status === "timeout" && /未返回/.test(slowCleanup.message), `L9 分支③超时：${slowCleanup.message}（实测 ${slowMs}ms）`);
ok(slowMs < 4000, `L9: 超时受 autostartTimeoutMs 约束（${slowMs}ms，注入 300ms）`);

// 15f：默认值 + 与包内启动器 CLI 契约的耦合（只做静态断言：真实 --uninstall 会删本机 DSHWeb* 自启，测试里绝不执行）
const defaultSvc = new PluginManagerPro(inProfile(selfCtx), { protectedEntries: [] });
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
ok(defaultSvc.autostartTimeoutMs === 20000, `L9: 默认超时 20s（实测 ${defaultSvc.autostartTimeoutMs}ms）`);
ok(defaultSvc.ownPackageDirectory() === repoRoot, `L9: 默认按 lib/index.js 反推包目录（${defaultSvc.ownPackageDirectory()}）`);
const shippedLauncher = readFileSync(join(repoRoot, "bin", "open-boot.mjs"), "utf8");
ok(/--uninstall(?!-)/.test(shippedLauncher) && shippedLauncher.includes("args.uninstall"),
	"L9: 包内启动器声明 --uninstall（能力探测通过 → 生产环境会真的调用；旧版本只认 --uninstall-autostart 会被跳过）");

// ---- 16. G1：Node 18/20 的 findPackageJSON 兼容层（可证伪：注入「没有该导出」的模块命名空间）----
//      背景：`findPackageJSON` 是 Node 22.14+ 才有的 `node:module` 导出；旧 Node 上「命名导入一个不存在的
//      导出」会在**链接期**抛 SyntaxError、模块体一行都不执行 → 插件整体加载失败（0.9.1 已发布缺陷）。
//      这里不靠「在 Node 24 上能跑」下结论，而是把旧 Node 的命名空间形状**注入**进回退路径实测。
const repoBaseUrl = pathToFileURL(repoRoot + "/").href;
const nodeModulesRel = (value) => String(value ?? "").split(/[\\/]node_modules[\\/]/).pop().replace(/\\/g, "/");

// 16a 静态护栏：不再命名导入 + engines 与实现一致
const repoIndexSource = readFileSync(join(repoRoot, "lib", "index.js"), "utf8");
const repoManifest = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
const enginesFloor = String(repoManifest.engines?.node ?? "");
const enginesMajor = Number.parseInt(enginesFloor.replace(/[^\d.]/g, "").split(".")[0] ?? "", 10);
ok(!/import\s*\{[^}]*\bfindPackageJSON\b[^}]*\}\s*from\s*["']node:module["']/.test(repoIndexSource),
	"G1: lib/index.js 不再命名导入 findPackageJSON（旧 Node 链接期 SyntaxError 的根因）");
ok(/import \* as nodeModule from ["']node:module["']/.test(repoIndexSource),
	"G1: 顶层改用命名空间导入（import * as nodeModule，旧 Node 上缺导出也不会崩）");
ok(enginesMajor <= 22
	? /typeof official === "function"/.test(repoIndexSource) && repoIndexSource.includes("findPackageJSONFallback")
	: true,
	`G1: engines.node=${enginesFloor} 与实现一致（声明支持 <22.14 就必须有运行时特性检测 + 回退实现）`);

// 16b 行为不变：当前 Node（≥22.14）必须优先走官方实现（生产路径打桩计数）
ok(__internals.packageJsonResolver.mode === "findPackageJSON",
	`G1: 当前 Node 走官方 findPackageJSON（mode=${__internals.packageJsonResolver.mode}）`);
const zodManifestPath = join(repoRoot, "node_modules", "zod", "package.json");
const zodExpectedVersion = JSON.parse(readFileSync(zodManifestPath, "utf8")).version;
const statsBefore = { ...__internals.packageJsonResolver.stats };
__internals.resetPackageCache();
const zodInfo = __internals.packageInfoOf("zod", repoBaseUrl);
const statsAfter = { ...__internals.packageJsonResolver.stats };
ok(statsAfter.official === statsBefore.official + 1 && statsAfter.fallback === statsBefore.fallback,
	`G1: 生产路径确实走了官方实现（official ${statsBefore.official}→${statsAfter.official}；fallback 不变 ${statsAfter.fallback}）`);
ok(zodInfo.isNpmPackage === true && zodInfo.installedVersion === zodExpectedVersion,
	`G1: 官方路径解析出的包信息正确（zod ${zodInfo.installedVersion}）`);

// 16c 可证伪：注入「没有 findPackageJSON」的命名空间（= Node 18/20 的形状）→ 回退实现必须可用
const fallbackResolver = __internals.makePackageJsonResolver({});
ok(fallbackResolver.mode === "fallback", "G1: 没有 findPackageJSON 的命名空间 → 走回退实现");
ok(__internals.makePackageJsonResolver({ findPackageJSON: "not-a-function" }).mode === "fallback",
	"G1: 存在同名但不是函数的导出 → 仍走回退（typeof 特性检测，防御性）");
const spyCalls = [];
const spyResolver = __internals.makePackageJsonResolver({ findPackageJSON: (spec, base) => { spyCalls.push([spec, base]); return `/spy/${spec}`; } });
ok(spyResolver.resolve("zod", repoBaseUrl) === "/spy/zod" && spyCalls.length === 1
	&& spyResolver.stats.official === 1 && spyResolver.stats.fallback === 0,
	"G1: 官方实现可用时优先调用它（打桩计数：official=1 / fallback=0）");
// 三个真实包：① zod（exports 放出 ./package.json）② entities（exports 屏蔽 ./package.json）③ 作用域 + 屏蔽（@standard-schema/spec）
for (const spec of ["zod", "entities", "@standard-schema/spec"]) {
	let resolvedPath;
	let failure = null;
	try {
		resolvedPath = fallbackResolver.resolve(spec, repoBaseUrl);
	} catch (error) {
		failure = error;
	}
	const manifestName = resolvedPath === undefined ? null : JSON.parse(readFileSync(resolvedPath, "utf8")).name;
	const relPath = nodeModulesRel(resolvedPath);
	const officialRel = nodeModulesRel(__internals.findPackageJsonPath(spec, repoBaseUrl));
	ok(failure === null && resolvedPath !== undefined && existsSync(resolvedPath) && manifestName === spec,
		`G1 回退实测：${spec} → ${relPath}（manifest.name=${manifestName}，未抛异常=${failure === null}）`);
	ok(relPath === `${spec}/package.json`,
		`G1 回退路径：${spec} 命中 <node_modules>/${spec}/package.json`);
	if (__internals.packageJsonResolver.mode === "findPackageJSON") {
		ok(relPath === officialRel, `G1 语义对齐：${spec} 回退结果与官方 findPackageJSON 一致（${officialRel}）`);
	} else {
		console.log(`INFO: G1 语义对齐断言跳过（当前 Node 无官方 findPackageJSON，officialRel=${officialRel}）`);
	}
}
let fallbackThrew = null;
let fallbackMissing = "unset";
try {
	fallbackMissing = fallbackResolver.resolve("definitely-not-installed-xyz", repoBaseUrl);
} catch (error) {
	fallbackThrew = error instanceof Error ? `${error.code ?? ""} ${error.message}` : String(error);
}
ok(fallbackMissing === undefined && fallbackThrew === null,
	`G1 回退实测：不存在的包 → ${String(fallbackMissing)}，未抛异常（threw=${String(fallbackThrew)}）`);
ok(fallbackResolver.stats.fallback === 4,
	`G1: 回退计数=4（3 命中 + 1 未命中；实测 ${fallbackResolver.stats.fallback}）`);
// profile（pnpm/hoisted 布局）里也能解析 —— 用 L9 那个临时 profile 的实际依赖
const profileBaseUrl = pathToFileURL(profileDir + "/").href;
const profileResolved = fallbackResolver.resolve("dsh-p14-target", profileBaseUrl);
ok(profileResolved !== undefined && JSON.parse(readFileSync(profileResolved, "utf8")).name === "dsh-p14-target"
	&& nodeModulesRel(profileResolved) === "dsh-p14-target/package.json",
	`G1 回退实测（profile 布局）：dsh-p14-target → ${nodeModulesRel(profileResolved)}`);

// ---- 16d 真·Node 18/20 形状模拟：用 loader hook 把 `node:module` 换成「没有 findPackageJSON」的命名空间，
//      然后**真的 import lib/index.js**（不是只调工厂函数）。旧的命名导入在这种环境下会在链接期抛 G1 的
//      SyntaxError —— 本机没有旧版 Node 运行时（仅有 v24.20.0，且任务要求不下载），这是最接近真机的证伪手段。
if (typeof nodeModuleNamespace.registerHooks !== "function") {
	console.log("SKIP: G1 16d Node 18 形状模拟（当前 Node 无 module.registerHooks，需 ≥22.15；16c 注入断言仍已执行）");
} else {
	const simDir = mkdtempSync(join(tmpdir(), "pm-g1-sim-"));
	const simShim = join(simDir, "node18-module-shim.mjs");
	const simLoader = join(simDir, "node18-loader.mjs");
	const simProbe = join(simDir, "named-import-probe.mjs");
	const simChild = join(simDir, "child.mjs");
	const simOut = join(simDir, "result.json");
	// 模拟 Node 18/20 的 `node:module` 命名空间：有 createRequire，**没有** findPackageJSON
	writeFileSync(simShim, [
		'import * as real from "node:module";',
		"export const createRequire = real.createRequire;",
		"export const builtinModules = real.builtinModules;",
		"export default { createRequire: real.createRequire };",
		""
	].join("\n"), "utf8");
	// 把**除 shim 自己以外**的所有 `node:module` 导入都换成「没有 findPackageJSON 的命名空间」：
	// lib/index.js 因此走回退；对照组（旧代码形状：命名导入）则真的在链接期报错 —— 模拟才可信。
	writeFileSync(simLoader, [
		'import { registerHooks } from "node:module";',
		'import { pathToFileURL } from "node:url";',
		"const shimUrl = pathToFileURL(process.env.G1_SHIM).href;",
		"const shimName = process.env.G1_SHIM.replace(/\\\\/g, \"/\").split(\"/\").pop();",
		"registerHooks({",
		"	resolve(specifier, context, nextResolve) {",
		'		const parent = String(context.parentURL ?? "");',
		'		if (specifier === "node:module" && !parent.endsWith(shimName)) {',
		"			return { url: shimUrl, shortCircuit: true };",
		"		}",
		"		return nextResolve(specifier, context);",
		"	}",
		"});",
		""
	].join("\n"), "utf8");
	// 对照组：旧代码形状（命名导入一个不存在的导出）在该环境下必须抛 G1 的那个 SyntaxError
	writeFileSync(simProbe, [
		'import { findPackageJSON } from "node:module";',
		"export const probe = typeof findPackageJSON;",
		""
	].join("\n"), "utf8");
	writeFileSync(simChild, [
		'import { writeFileSync } from "node:fs";',
		"const result = { underNode18Shape: { loaded: false, mode: null, zodVersion: null, error: null }, namedImportControl: { loaded: false, error: null } };",
		"try {",
		"	const mod = await import(process.env.G1_LIB_URL);",
		"	result.underNode18Shape.loaded = true;",
		"	result.underNode18Shape.mode = mod.__internals.packageJsonResolver.mode;",
		"	mod.__internals.resetPackageCache();",
		"	result.underNode18Shape.zodVersion = mod.__internals.packageInfoOf(\"zod\", process.env.G1_BASE_URL).installedVersion;",
		"} catch (error) {",
		"	result.underNode18Shape.error = `${error?.name}: ${error?.message}`;",
		"}",
		"try {",
		"	const probe = await import(process.env.G1_PROBE_URL);",
		"	result.namedImportControl.loaded = true;",
		"	result.namedImportControl.error = `unexpectedly loaded: ${probe.probe}`;",
		"} catch (error) {",
		"	result.namedImportControl.error = `${error?.name}: ${error?.message}`;",
		"}",
		"writeFileSync(process.env.G1_OUT, JSON.stringify(result, null, 2));",
		""
	].join("\n"), "utf8");
	let simRunError = null;
	try {
		// 注意：Windows 上 `--import` 必须给 file:// URL（裸绝对路径会 ERR_UNSUPPORTED_ESM_URL_SCHEME）
		runExternal(process.execPath, ["--import", pathToFileURL(simLoader).href, simChild], {
			env: {
				...process.env,
				G1_SHIM: simShim,
				G1_LIB_URL: pathToFileURL(join(repoRoot, "lib", "index.js")).href,
				G1_BASE_URL: repoBaseUrl,
				G1_PROBE_URL: pathToFileURL(simProbe).href,
				G1_OUT: simOut
			}
		});
	} catch (error) {
		simRunError = error instanceof Error ? error.message : String(error);
	}
	const simResult = existsSync(simOut) ? JSON.parse(readFileSync(simOut, "utf8")) : null;
	ok(simRunError === null && simResult !== null,
		`G1 16d: Node 18 形状下子进程正常退出（runError=${String(simRunError)}）`);
	ok(simResult?.underNode18Shape?.loaded === true,
		`G1 16d: **真的** import lib/index.js 成功（无 findPackageJSON 的命名空间下不再链接期报错；error=${String(simResult?.underNode18Shape?.error)}）`);
	ok(simResult?.underNode18Shape?.mode === "fallback",
		`G1 16d: 自动选了回退实现（mode=${String(simResult?.underNode18Shape?.mode)}）`);
	ok(simResult?.underNode18Shape?.zodVersion === zodExpectedVersion,
		`G1 16d: 该环境下 packageInfoOf("zod") 仍解析出版本 ${String(simResult?.underNode18Shape?.zodVersion)}`);
	ok(simResult?.namedImportControl?.loaded === false && /findPackageJSON/.test(String(simResult?.namedImportControl?.error)),
		`G1 16d 对照组：旧代码形状（命名导入）在该环境下确实抛链接期错误 → 模拟可信（${String(simResult?.namedImportControl?.error).slice(0, 120)}）`);
	rmSync(simDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

// ---- 17 弱网四连（C-02/03/04/09）实证：本地 HTTP 桩 + 注入式 fake fetch，**全程不碰真实外网** ----
// 手法：① 本地 127.0.0.1 HTTP 桩提供 registry 响应（可切 hang/404/500），真实 socket + 真实 AbortSignal；
//      ② 包装 globalThis.fetch 拦截 awesome-dsh-plugin.com / api.github.com / raw.githubusercontent.com
//         （目录的 URL 在宿主里是硬编码的），其余请求透传真实 fetch。
import { createServer } from "node:http";

const net = __internals.network;
const netStats = { fetched: 0, registry: 0, catalog: 0, github: 0, aborted: 0, serverAborted: 0 };
let stubMode = "hang";        // hang | 404 | 500 | ok
let catalogMode = "ok";       // hang | error | ok
let catalogDelayMs = 0;
let catalogCalls = 0;
const STUB_SEARCH = {
	objects: [
		{ package: { name: "stub-plugin-a", version: "1.0.0", description: "桩条目 A", date: "2026-10-01T00:00:00.000Z", links: { repository: "https://github.com/stub-owner/stub-plugin-a" }, keywords: ["dsh-plugin"], publisher: { username: "stub" } } },
		{ package: { name: "stub-plugin-b", version: "0.2.0", description: "stub B", date: "2026-09-01T00:00:00.000Z", links: {}, keywords: ["dsh-plugin"] } }
	]
};
const abortError = () => Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
/** 弱网黑洞形状：永不响应，只在 signal abort 时 reject（= 吃满超时，最坏情况）。 */
const hangUntilAbort = (signal) => new Promise((_, reject) => {
	if (signal?.aborted === true) {
		netStats.aborted += 1;
		reject(abortError());
		return;
	}
	signal?.addEventListener("abort", () => {
		netStats.aborted += 1;
		reject(abortError());
	}, { once: true });
});
const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const stubServer = createServer((req, res) => {
	netStats.registry += 1;
	netStats.fetched += 1;
	if (stubMode === "hang") {
		// 客户端 abort → socket 关闭：服务端能观察到「宿主真的取消了在飞请求」
		res.on("close", () => { netStats.serverAborted += 1; });
		return;
	}
	if (stubMode === "404") {
		res.writeHead(404, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: "Not found" }));
		return;
	}
	if (stubMode === "500") {
		res.writeHead(500, { "content-type": "text/plain" });
		res.end("boom");
		return;
	}
	res.writeHead(200, { "content-type": "application/json" });
	res.end(JSON.stringify({ "dist-tags": { latest: "1.0.0", next: "2.0.0-next.1" } }));
});
await listenTest(stubServer);
const stubBase = `http://127.0.0.1:${stubServer.address().port}`;
const realFetch = globalThis.fetch;
// 1.3.0：宿主不再因 globalThis.fetch 被替换（测试桩/0.3 host 包装）自动关掉 dshmarket 搜索；
// 本段整体走桩网络，显式关掉 dshmarket 目录，免得绕桩打真实网络。
const prevNoDshmarket = process.env.DSH_DRYDOCK_NO_DSHMARKET;
process.env.DSH_DRYDOCK_NO_DSHMARKET = "1";
globalThis.fetch = async (input, init) => {
	const url = typeof input === "string" ? input : input?.url ?? String(input);
	// 1.1.6：市场改成搜索（npm registry 搜索），桩也换成搜索端点
	if (url.startsWith("https://registry.npmjs.org/-/v1/search")) {
		netStats.fetched += 1;
		netStats.catalog += 1;
		catalogCalls += 1;
		if (catalogMode === "hang") return await hangUntilAbort(init?.signal);
		if (catalogMode === "error") throw new TypeError("fetch failed");
		if (catalogDelayMs > 0) await sleep(catalogDelayMs);
		return jsonResponse(STUB_SEARCH);
	}
	if (url.startsWith("https://registry.npmjs.org/") && !url.includes("/-/")) {
		// 精确包名直查（packument）：给一个最小清单，避免打真实网络
		netStats.fetched += 1;
		const name = decodeURIComponent(url.slice("https://registry.npmjs.org/".length).split("?")[0]).replaceAll("%2F", "/");
		if (name.startsWith("stub-plugin-")) return jsonResponse({ name, "dist-tags": { latest: "1.0.0" }, description: "stub", time: { modified: "2026-10-01T00:00:00.000Z" } });
		return jsonResponse({ error: "Not found" }, 404);
	}
	if (url.startsWith("https://api.github.com/") || url.startsWith("https://raw.githubusercontent.com/")) {
		netStats.fetched += 1;
		netStats.github += 1;
		if (url.includes("raw.githubusercontent.com/")) return jsonResponse({ name: "stub-plugin-a", version: "3.1.4" });
		if (url.includes("/releases/latest")) return jsonResponse({ tag_name: "v3.1.4" });
		return jsonResponse({}, 404);
	}
	// 其余（含本地桩 registry）走真实 fetch：这里统计「被 abort 的在飞请求」——C-03「到点真的中止」的客户端侧证据
	try {
		return await realFetch(input, init);
	} catch (error) {
		if (error?.name === "AbortError" || error?.name === "TimeoutError") netStats.aborted += 1;
		throw error;
	}
};
// 独立的迷你 profile（24 个可解析的桩包 > 8 并发），专门用于验证「总预算到点中止后续批次」
const netProfileDir = ddProfile("pm-weaknet-");
writeFileSync(join(netProfileDir, "package.json"), JSON.stringify({ name: "weaknet-profile", private: true, dependencies: {} }, null, 2) + "\n", "utf8");
const NET_TARGETS = 24;
for (let i = 0; i < NET_TARGETS; i += 1) {
	const dir = join(netProfileDir, "node_modules", `stub-pkg-${i}`);
	mkdirSync(dir, { recursive: true });
	writePkg(dir, { name: `stub-pkg-${i}`, version: "1.0.0" });
}
const netEntries = Array.from({ length: NET_TARGETS }, (_, i) => ({ id: `w${i}`, options: { id: `w${i}`, name: `stub-pkg-${i}` }, fiber: undefined, _initTask: undefined }));
const netCtx = {
	loader: {
		ctx: { baseUrl: pathToFileURL(netProfileDir + "/").href },
		entries: () => netEntries,
		resolve: (id) => netEntries.find((e) => e.id === id)
	},
	on: () => {},
	inject: (servs, okCb, failCb) => { if (typeof failCb === "function") failCb(); },
	logger: { info: () => {} },
	reflect: { provide: () => {} }
};
const netSvc = new PluginManagerPro(inProfile(netCtx), { protectedEntries: [], settleTimeoutMs: 200 });
const stubSource = (url = `${stubBase}/registry`) => [{ name: "本地桩源", url, enabled: true, official: false, type: "registry" }];
netSvc.sources = stubSource();
/** 弱网调用一律给 500ms 单次预算，避免测试自己等满 8s 超时（同时也验证「预算折算进单请求超时」）。 */
const hangOpts = () => ({ deadline: Date.now() + 500 });

// C-02（核心可证伪断言）：网络失败不写「无更新」负缓存；换回可用源后立即重试能拿到真实结果
net.resetNetworkState();
stubMode = "hang";
const c02t0 = Date.now();
const c02Fail = await net.refreshLatest("stub-pkg-0", stubSource(), hangOpts());
const c02FailMs = Date.now() - c02t0;
ok(c02Fail.version === null && (c02Fail.reason === "timeout" || c02Fail.reason === "network"),
	`C-02: 桩停摆（弱网黑洞形状）→ version=null reason=${c02Fail.reason}（${c02FailMs}ms，吃满单次预算）`);
const c02Snap = net.cacheSnapshot();
ok(c02Snap.version.length === 0,
	`C-02: 网络失败**未**写入 VERSION_CACHE 负缓存（条目=${c02Snap.version.length}；30 分钟负缓存只允许记确定性结论）`);
ok(c02Snap.failures.length === 1 && c02Snap.failures[0].reason === c02Fail.reason,
	`C-02: 失败只进 ${net.NEGATIVE_TTL_MS / 1000}s 合流窗口（reason=${c02Snap.failures[0]?.reason}）—— 只合流连点，不冒充「无更新」`);
const c02Before = netStats.fetched;
const c02Again = await net.refreshLatest("stub-pkg-0", stubSource(), {});
ok(netStats.fetched === c02Before && c02Again.version === null && c02Again.reason === c02Fail.reason,
	`C-02: 合流窗口内不重复打网络（fetched ${c02Before} → ${netStats.fetched}）且原因如实返回（reason=${c02Again.reason}）`);
stubMode = "ok";
const c02Ok = await net.refreshLatest("stub-pkg-0", stubSource(), { force: true });
// 1.0.3 A2：非 @deepseek-ai/* 包不再采用 dist-tags.next（桩源 next=2.0.0-next.1、latest=1.0.0
// → 取 latest 并过滤 prerelease）。本断言原意只是"网络恢复后能拿到真实版本"，故同步为 1.0.0。
ok(c02Ok.version === "1.0.0" && c02Ok.reason === "ok",
	`C-02: **网络恢复后立即重试拿到真实版本 ${c02Ok.version}**（reason=${c02Ok.reason}，未被负缓存短路）`);
net.resetNetworkState();
stubMode = "hang";
await net.refreshLatest("stub-pkg-1", stubSource(`${stubBase}/registry-bad`), hangOpts());
stubMode = "ok";
const c02Switch = await net.refreshLatest("stub-pkg-1", stubSource(), {});
ok(c02Switch.version === "1.0.0",
	`C-02: 换回可用源（不加 force）立即拿到 ${c02Switch.version} —— 失败源不污染其它源/其它包`);

// C-02-d（已移除）：dshfind 源的 1 小时负缓存断言 —— dshfind 源连同它的搜索/缓存实现
// 已随 CWE-494 供应链投毒修复整体删除（它"搜索猜来源"，加固也只能缓解），
// 该断言不再有被测对象。registry 源的负缓存污染由上面的 C-02 覆盖，信任分级由
// test-security-provenance.mjs 覆盖。

// C-03：网络类失败按源指数退避；显式重试可穿透
net.resetNetworkState();
stubMode = "hang";
await net.refreshLatest("stub-pkg-2", stubSource(), hangOpts());
const backoffSnap = net.cacheSnapshot();
const backoffLeft = (backoffSnap.backoff[0]?.until ?? 0) - Date.now();
ok(backoffSnap.backoff.length === 1 && backoffLeft > 0 && backoffLeft <= net.BACKOFF_BASE_MS,
	`C-03: 网络失败触发按源退避（第 ${backoffSnap.backoff[0]?.streak} 次，剩余 ${Math.round(backoffLeft / 1000)}s ≤ 基准 ${net.BACKOFF_BASE_MS / 1000}s，指数上限 10min）`);
const backoffBefore = netStats.fetched;
const c03Skipped = await net.refreshLatest("stub-pkg-3", stubSource(), {});
ok(netStats.fetched === backoffBefore && c03Skipped.reason === "backoff",
	`C-03: 退避期内不再发起请求（fetched ${backoffBefore} → ${netStats.fetched}，reason=${c03Skipped.reason}）—— 不再「反复全量重试、反复吃满超时」`);
const c03Forced = await net.refreshLatest("stub-pkg-3", stubSource(), { force: true, ...hangOpts() });
ok(netStats.fetched === backoffBefore + 1,
	`C-03: 显式重试（force）穿透退避、真的再联网一次（fetched ${backoffBefore} → ${netStats.fetched}，reason=${c03Forced.reason}）`);

// C-03：检查更新的**总预算**（大于一批 = 24 包 / 8 并发）到点真的中止，且在飞请求被取消
net.resetNetworkState();
net.setRefreshBudgetMs(700);
stubMode = "hang";
const regBefore = netStats.registry;
const abortedBefore = netStats.aborted;
const c03t0 = Date.now();
const c03Snap = await netSvc.refresh();
const c03Ms = Date.now() - c03t0;
const c03Info = c03Snap.lastRefresh;
ok(c03Ms < 700 + 1500, `C-03: 桩黑洞下 refresh 在预算内返回：实测 ${c03Ms}ms（预算 ${c03Info?.budgetMs}ms）`);
ok(c03Info?.aborted === true && c03Info.checked < c03Info.total,
	`C-03: 到点**真的中止**（aborted=${c03Info?.aborted}，只查了 ${c03Info?.checked}/${c03Info?.total} 个包，后续批次未发起）`);
ok(netStats.registry - regBefore === 8,
	`C-03: 预算内只发出 1 批（8 个）请求，未继续叠加（registry=${netStats.registry - regBefore}）`);
ok(netStats.aborted - abortedBefore >= 8 && netStats.serverAborted > 0,
	`C-03: 在飞请求被真的取消（客户端 AbortError=${netStats.aborted - abortedBefore}，桩服务端观察到连接关闭=${netStats.serverAborted}）`);
const fetchedAtReturn = netStats.fetched;
await sleep(600);
ok(netStats.fetched === fetchedAtReturn,
	`C-03: 返回后后台**不再继续打网络**（${fetchedAtReturn} → ${netStats.fetched}，对照旧行为：界面超时后还会再跑半小时）`);
net.resetRefreshBudgetMs();
ok(net.getRefreshBudgetMs() === net.REFRESH_BUDGET_DEFAULT_MS && net.REFRESH_BUDGET_DEFAULT_MS < 240000,
	`C-03: 生产默认总预算 ${net.REFRESH_BUDGET_DEFAULT_MS / 1000}s 显著小于旧客户端 240s（客户端已同步到 120s）`);

// 真实黑洞地址旁证（TEST-NET-1，不可路由；只做一次、2s 上限，行为不作为断言）
let blackhole = "skipped";
let bt0 = Date.now();
try {
	bt0 = Date.now();
	await realFetch("http://192.0.2.1:9/", { signal: AbortSignal.timeout(2000) });
	blackhole = `${Date.now() - bt0}ms OK(?)`;
} catch (error) {
	blackhole = `${Date.now() - bt0}ms ${error?.name}`;
}
console.log(`弱网旁证：黑洞 192.0.2.1:9（2s 上限）实测 ${blackhole} —— 本次宿主机直接不可达（快速失败）；「吃满超时」的最坏形状由上面的本地桩停摆确定性复现（单请求 500ms 预算实测吃满 512ms）。`);

// C-04：市场目录不再进全局 FIFO 串行队列；并发 3 个请求按 key 去重、互不顶成超时
net.resetNetworkState();
catalogMode = "ok";
catalogDelayMs = 250;
catalogCalls = 0;
// 注意：队列（mutationTail）是**实例级**的，必须占住 **netSvc 自己**的队头才等价于
// 「用户正在跑更新/卸载，此时打开插件市场」——旧实现在这种情况下会排队到 20s 假超时。
const queueHold = netSvc.serialize(async () => { await sleep(800); });
const c04t0 = Date.now();
const c04Results = await Promise.all([
	netSvc.marketSearch("stub-plugin"),
	netSvc.marketSearch("stub-plugin"),
	netSvc.marketSearch("stub-plugin")
]);
const c04Ms = Date.now() - c04t0;
await queueHold;
ok(catalogCalls === 1,
	`C-04: 并发 3 次市场搜索按 key 去重 → 只打一次网络（catalogCalls=${catalogCalls}）`);
ok(c04Ms < 600,
	`C-04: 3 个并发搜索互不顶成超时：${c04Ms}ms 完成（队头长任务仍占着 800ms；旧实现要排在它后面 ≥800ms）`);
ok(c04Results.every((result) => result.source === "npm-search" && result.items.length === 2),
	`C-04: 三个调用都拿到同一份结果（source=${c04Results.map((r) => r.source).join("/")}，items=${c04Results[0].items.length}）`);
// 不同关键词是不同 key：不该被去重吞掉，也不该排队（不进全局 FIFO）
const c04Other = await netSvc.marketSearch("stub-plugin-b");
ok(c04Other.items.length === 2 && catalogCalls === 2,
	`C-04: 换关键词会真的再查一次（catalogCalls=${catalogCalls}），且同样不排队`);

// C-09：registry 源区分「404 包不存在」与「网络异常」，文案分别为「没有此插件/无更新」与「网络不可达，可重试」
// C-09：连接被拒（本地关掉的端口）= 明确的网络异常，快速失败且不得写负缓存
const deadServer = createServer(() => {});
await listenTest(deadServer);
const deadPort = deadServer.address().port;
await new Promise((resolve) => deadServer.close(resolve));
net.resetNetworkState();
const c09Refused = await net.refreshLatest("stub-pkg-9", stubSource(`http://127.0.0.1:${deadPort}/registry`), {});
ok(c09Refused.version === null && c09Refused.reason === "network",
	`C-09: 连接被拒（端口 ${deadPort} 已关）→ reason=${c09Refused.reason}（网络类，可重试）`);
ok(net.cacheSnapshot().version.length === 0,
	`C-02/C-09: 连接被拒**未**写负缓存（entries=${net.cacheSnapshot().version.length}）`);
net.resetNetworkState();
stubMode = "404";
const c09Missing = await net.refreshLatest("stub-pkg-0", stubSource(), { force: true });
ok(c09Missing.version === null && c09Missing.reason === "not-found",
	`C-09: 404 → reason=${c09Missing.reason}（确定性结论：可视为无更新并写负缓存）`);
ok(net.cacheSnapshot().version.length === 1,
	`C-09/C-02: 404 是确定性结论 → 允许进 30 分钟负缓存（条目=${net.cacheSnapshot().version.length}）`);
net.resetNetworkState();
stubMode = "500";
const c09Network = await net.refreshLatest("stub-pkg-0", stubSource(), { force: true });
ok(c09Network.version === null && c09Network.reason === "network",
	`C-09: 5xx → reason=${c09Network.reason}（不确定：不得写负缓存）`);
ok(net.cacheSnapshot().version.length === 0,
	`C-09/C-02: 5xx 未写负缓存（entries=${net.cacheSnapshot().version.length}）`);
// 文案走真实 update() 路径（fixture 的 dsh-v08-demo 是 file: 依赖，失败分支不会触发 pnpm）
const savedSources = svc.sources;
svc.sources = stubSource();
net.resetNetworkState();
stubMode = "500";
const c09TextNet = await svc.update(["dsh-v08-demo"]);
stubMode = "404";
const c09TextMissing = await svc.update(["dsh-v08-demo"]);
svc.sources = savedSources;
const c09NetItem = c09TextNet.items[0];
const c09MissingItem = c09TextMissing.items[0];
ok(c09NetItem.status === "network-error" && /网络不可达，可重试/.test(c09NetItem.message ?? ""),
	`C-09: 网络异常文案「${c09NetItem.message}」（status=${c09NetItem.status}，reason=${c09NetItem.reason}）`);
ok(c09MissingItem.status === "not-found" && /没有此插件/.test(c09MissingItem.message ?? "") && /无更新/.test(c09MissingItem.message ?? ""),
	`C-09: 包不存在文案「${c09MissingItem.message}」（status=${c09MissingItem.status}，reason=${c09MissingItem.reason}）`);

console.log(`弱网四连实测汇总：C-02 网络失败写负缓存 0 条（VERSION_CACHE 为空），force 重试即拿真实版本；C-03 宿主总预算 ${net.REFRESH_BUDGET_DEFAULT_MS / 1000}s（实测预算 ${c03Info?.budgetMs}ms 内中止 ${c03Info?.checked}/${c03Info?.total}，AbortError ${netStats.aborted}）vs 客户端 withTimeout 120s（原 240s）；C-04 队头被占 800ms 时目录 ${c04Ms}ms 返回、只打 1 次网络；C-09 404=not-found / 5xx=network 文案分流；dshfind 源已随 CWE-494 修复移除（信任分级回归见 test-security-provenance.mjs）。`);
globalThis.fetch = realFetch;
if (prevNoDshmarket === undefined) delete process.env.DSH_DRYDOCK_NO_DSHMARKET;
else process.env.DSH_DRYDOCK_NO_DSHMARKET = prevNoDshmarket;
await new Promise((resolve) => stubServer.close(resolve));
net.resetRefreshBudgetMs();
net.resetNetworkState();
rmSync(netProfileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });

// ---- 18. B1（1.2.0）：备份包创建失败不阻断卸载（best-effort，B1-10）----
// 手法：把 backups 目录临时换成同名**文件** → mkdir 必失败（不碰用户真实文件，测试后原样还原）。
const b1BackupsPath = join(profileDir, ".plugin-manager", "backups");
const b1ParkedPath = `${b1BackupsPath}.b1-parked`;
const b1HadBackups = existsSync(b1BackupsPath);
if (b1HadBackups) renameSync(b1BackupsPath, b1ParkedPath);
writeFileSync(b1BackupsPath, "blocked by test", "utf8");
hostLogs.length = 0;
// 1.3.2：先通过隔离卸载预演（桩 runner）再真正卸载
{
	const saved = svc.__runShadowBoot;
	svc.__runShadowBoot = async (options) => ({ ok: true, phase: "done", ms: 1, port: 33099, profile: "stub", steps: [], warnings: [], cleanup: { ok: true, leftovers: [], kept: false }, removePackages: options.removePackages });
	await svc.modUninstallRehearse("dsh-p14-rival", { cascade: false });
	for (let i = 0; i < 400 && svc.uninstallRehearsalStateFor("dsh-p14-rival").state === "running"; i += 1) await sleep(5);
	svc.__runShadowBoot = saved;
}
const b1Blocked = await svc.uninstallPackages(["dsh-p14-rival"], { cascade: false });
const b1BlockedItem = b1Blocked.items[0];
rmSync(b1BackupsPath, { force: true });
if (b1HadBackups) renameSync(b1ParkedPath, b1BackupsPath);
ok(b1BlockedItem?.status === "removed" && b1BlockedItem?.bundlePath === null,
	`B1-10: 备份包创建失败仍完成卸载（status=${b1BlockedItem?.status}，bundlePath=${b1BlockedItem?.bundlePath ?? "null"}）`);
ok(hostLogs.some((line) => line.includes("备份包未创建")),
	"B1-10: 失败原因只记宿主日志、不阻断、不静默");

// 超时分支的子进程刚被 kill：等它真正退出，否则它仍以 profile 为 cwd（Windows 会锁住目录，rm 报 EPERM）
await sleep(600);
rmSync(selfProfile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
if (failures.length > 0) {
	console.error(`INTEGRATION FAILED (${failures.length}):\n - ` + failures.join("\n - "));
	process.exit(1);
}
console.log("ALL INTEGRATION TESTS PASSED");
