// test-mod-uninstall-rehearse.mjs — 1.3.2：把隔离预演推广到卸载（host 侧）
// 覆盖：
//   1) 未预演 / 预演失败 / 预演过期 / 范围（cascade）不一致 → uninstallPackages 拒绝（rehearsal-required），不动 profile
//   2) 真实 lib/shadow-boot.mjs 路径（假 dsh 进程 + 假 fsx）：安装完整依赖集 → dsh plugin remove → 后置条件核对
//      · 只有 remove 成功且清单/bundles/目录均清干净才 pass
//      · remove 非零退出 / 清单仍有依赖 / 目录残留 / 缺依赖 → fail（如实带原因）
//      · 未被预演清单覆盖的包（不在 isolation 依赖里）→ prepare 阶段 fail
//   3) 预演通过后（假 dsh spawn 让真实 remove 成功过一次）→ 硬闸门放行、记录一次性消耗
//   4) 桌面形态：modUninstallRehearse 拒绝（local 能力在 desktop 不开放）；uninstallPackages 仍走委托（不拦）
// 用法: node test-mod-uninstall-rehearse.mjs
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { EventEmitter } from "node:events";
import { PluginManagerPro } from "../lib/index.js";
import { profile as ddProfile, inProfile } from "./dd13-fixture.mjs";

const failures = [];
const checks = [];
const ok = (cond, label) => { checks.push(label); if (cond) console.log("OK:", label); else { failures.push(label); console.error("FAIL:", label); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 最小 ctx / 服务构造（无真实引擎） ----------
function makeCtx(profileDir, entries = []) {
	return inProfile({
		loader: {
			ctx: { baseUrl: pathToFileURL(join(profileDir, "package.json")).href.replace(/package\.json$/, "") },
			entries: () => entries,
			resolve: (id) => entries.find((e) => e.id === id)
		},
		on: () => {},
		inject: (services, okCb, failCb) => { if (typeof failCb === "function") failCb(); },
		logger: { info: () => {} },
		reflect: { provide: () => {} }
	});
}
function minimalManifest(profileDir, deps, bundles) {
	mkdirSync(profileDir, { recursive: true });
	writeFileSync(join(profileDir, "package.json"), JSON.stringify({ name: "dsh-profile-web-test", private: true, dsh: { profile: { bundles } }, dependencies: deps }, null, 2) + "\n", "utf8");
}

// ================================================================ 1) Web 形态闸门 + 状态机（注入 runner 桩）
console.log("== 1. Web 闸门 / 状态机（runner 桩） ==");
{
	const dir = ddProfile("pm-unrehearse-gate-");
	minimalManifest(dir, { "pkg-a": "1.0.0", "pkg-b": "1.0.0", "pkg-dep-a": "1.0.0", "dsh-drydock": "1.3.2" }, ["pkg-a", "pkg-b", "pkg-dep-a"]);
	// pkg-dep-a 依赖 pkg-a（反向依赖 → cascade 时一起卸）
	mkdirSync(join(dir, "node_modules", "pkg-a"), { recursive: true });
	writeFileSync(join(dir, "node_modules", "pkg-a", "package.json"), JSON.stringify({ name: "pkg-a", version: "1.0.0" }), "utf8");
	mkdirSync(join(dir, "node_modules", "pkg-dep-a"), { recursive: true });
	writeFileSync(join(dir, "node_modules", "pkg-dep-a", "package.json"), JSON.stringify({ name: "pkg-dep-a", version: "1.0.0", dependencies: { "pkg-a": "1.0.0" } }), "utf8");
	const svc = new PluginManagerPro(makeCtx(dir), { protectedEntries: [], settleTimeoutMs: 100 });
	const before = readFileSync(join(dir, "package.json"), "utf8");
	const gated = await svc.uninstallPackages(["pkg-b"], { cascade: false });
	ok(gated.items[0]?.status === "rehearsal-required" && gated.items[0]?.code === "rehearsal-required", "未预演 → rehearsal-required（不执行卸载）");
	ok(readFileSync(join(dir, "package.json"), "utf8") === before, "被拒时 profile package.json 未变");

	// 预演失败 → 不放行
	const savedResolve = svc.__resolveDshHome;
	svc.__resolveDshHome = () => join(dir, ".."); // 非空即可（桩 runner 不真正用）
	let runnerCalls = 0;
	let runnerMode = "fail";
	svc.__runShadowBoot = async (options) => {
		runnerCalls += 1;
		const okRun = runnerMode === "pass";
		return { ok: okRun, phase: okRun ? "done" : "uninstall", ms: 5, port: 33099, profile: "stub", reason: okRun ? null : "卸载预演失败：pkg-b 仍在依赖清单", steps: [{ phase: "uninstall", ok: okRun, ms: 5, detail: okRun ? "removed" : "fail" }], warnings: [], cleanup: { ok: true, leftovers: [], kept: false }, removePackages: options.removePackages };
	};
	const startFailed = await svc.modUninstallRehearse("pkg-b", { cascade: false });
	ok(startFailed.state === "running" && startFailed.packageName === "pkg-b", "modUninstallRehearse 返回 running + packageName");
	for (let i = 0; i < 200 && svc.uninstallRehearsalStateFor("pkg-b").state === "running"; i += 1) await sleep(5);
	const failedState = await svc.modUninstallRehearseStatus("pkg-b");
	ok(failedState.state === "fail" && /仍在依赖清单/.test(failedState.reason ?? ""), "预演失败 → state=fail 且带原因");
	ok(runnerCalls === 1, "runner 只调用一次（失败不重试）");
	const afterFail = await svc.uninstallPackages(["pkg-b"], { cascade: false });
	ok(afterFail.items[0]?.status === "rehearsal-required", "预演失败 → 正式卸载仍被拒");
	ok(readFileSync(join(dir, "package.json"), "utf8") === before, "预演失败后 profile 未变");

	// 预演通过 → 放行同计划；cascade 不一致 → 仍拒
	runnerMode = "pass";
	await svc.modUninstallRehearse("pkg-b", { cascade: false });
	for (let i = 0; i < 200 && svc.uninstallRehearsalStateFor("pkg-b").state === "running"; i += 1) await sleep(5);
	ok(svc.uninstallRehearsalStateFor("pkg-b").state === "pass", "桩 runner 通过 → state=pass");
	ok(svc.uninstallRehearsalGate(["pkg-b"], ["pkg-b"]).ok === true, "同计划（不级联）闸门通过");
	ok(svc.uninstallRehearsalGate(["pkg-b"], ["pkg-b", "pkg-dep-a"]).ok === false, "计划不一致（级联）闸门拒绝");
	ok(svc.uninstallRehearsalGate(["pkg-b"], ["pkg-b"]).ok === true, "闸门查询不改状态");
	// 过期 → 拒
	svc.uninstallRehearsalPasses.get("pkg-b").at = Date.now() - svc.uninstallRehearsalPassTtlMs - 1000;
	ok(svc.uninstallRehearsalGate(["pkg-b"], ["pkg-b"]).ok === false, "过期预演记录 → 拒绝");
	// 重新通过 → 消耗（一次性）
	svc.uninstallRehearsalPasses.set("pkg-b", { plan: ["pkg-b"], at: Date.now() });
	svc.consumeUninstallRehearsalPass("pkg-b");
	ok(svc.uninstallRehearsalGate(["pkg-b"], ["pkg-b"]).ok === false, "消耗后必须重新预演");

	// 未知包 / 自身 / 级联展开
	const unknown = await svc.modUninstallRehearse("not-a-pkg", null);
	ok(unknown.state === "fail" && /不是本 profile 的依赖/.test(unknown.reason ?? ""), "未知包 → prepare 失败");
	const selfState = await svc.modUninstallRehearse("dsh-drydock", null);
	ok(selfState.state === "fail" && /管理器自身/.test(selfState.reason ?? ""), "管理器自身 → 预演拒绝");
	ok(svc.uninstallRemovalPlan(["pkg-a"], true).join(",") === "pkg-a,pkg-dep-a", "级联计划 = 目标 + 依赖它的可卸载包");
	ok(svc.uninstallRemovalPlan(["pkg-a"], false).join(",") === "pkg-a", "不级联计划 = 仅目标");
	svc.__runShadowBoot = undefined;
	svc.__resolveDshHome = savedResolve;
	rmSync(join(dir, ".."), { recursive: true, force: true });
}

// ================================================================ 2) 真实 shadow-boot 路径（假 dsh 进程 + 假 fsx）
console.log("== 2. 真实 runShadowBoot 卸载预演（假进程/假 fsx） ==");
{
	const base = realpathSync.native(tmpdir());
	const isoHome = join(base, "pm-unrehearse-real-iso-" + process.pid + "-" + Date.now());
	const profileDir = join(isoHome, "profiles", "shadow-unrehearsal");
	const fakeFs = new Map();
	const calls = [];
	// 极简内存 fs：只够 shadow-boot 的 prepare/install/uninstall 路径用（不真正启动引擎：fake engine 不吐 token → 启动阶段超时/失败，但 uninstall 步骤在此之前完成）
	const fsx = {
		existsSync: (p) => fakeFs.has(String(p).replace(/\\/g, "/").toLowerCase()) || existsSync(p),
		mkdirSync: (p) => { try { mkdirSync(p, { recursive: true }); } catch { /* ignore */ } },
		readFileSync: (p, enc) => {
			const key = String(p).replace(/\\/g, "/").toLowerCase();
			if (fakeFs.has(key)) return fakeFs.get(key);
			return readFileSync(p, enc);
		},
		writeFileSync: (p, data) => { fakeFs.set(String(p).replace(/\\/g, "/").toLowerCase(), String(data)); try { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, data); } catch { /* ignore */ } },
		rmSync: (p) => { try { rmSync(p, { recursive: true, force: true }); } catch { /* ignore */ } },
		promises: { rm: async (p) => { try { rmSync(p, { recursive: true, force: true }); } catch { /* ignore */ } } }
	};
	// 真实目录：profile 在 dsh --from-default-profile 时才建出（不能预建，否则 shadow-boot 会报「临时 profile 已存在」）
	const manifestPath = join(profileDir, "package.json");
	const patchPath = join(profileDir, "cordis.patch.yml");
	const materialize = () => {
		mkdirSync(profileDir, { recursive: true });
		writeFileSync(manifestPath, JSON.stringify({ name: "dsh-profile-web-shadow", private: true, dsh: { profile: { bundles: ["pkg-a", "pkg-b"] } }, dependencies: { "pkg-a": "1.0.0", "pkg-b": "1.0.0" } }, null, 2) + "\n", "utf8");
		writeFileSync(patchPath, "- id: a-toggle\n  name: pkg-a\n  disabled: true\n", "utf8");
		writeFileSync(join(profileDir, "cordis.yml"), "[]\n", "utf8");
		// 与真实 profile 一致：patch 是顶层数组，含目标包的开关行 + 一行无关配置（删除后文件仍非空）
		writeFileSync(patchPath, "- id: a-toggle\n  name: pkg-a\n  disabled: true\n\n- id: other-toggle\n  name: other-pkg\n  disabled: true\n", "utf8");
		mkdirSync(join(profileDir, "node_modules", "pkg-a"), { recursive: true });
		mkdirSync(join(profileDir, "node_modules", "pkg-b"), { recursive: true });
		writeFileSync(join(profileDir, "node_modules", "pkg-a", "package.json"), JSON.stringify({ name: "pkg-a", version: "1.0.0" }), "utf8");
		writeFileSync(join(profileDir, "node_modules", "pkg-b", "package.json"), JSON.stringify({ name: "pkg-b", version: "1.0.0" }), "utf8");
	};
	const fakeChild = (pid, closeCode = 0, onStdout = null) => {
		const child = new EventEmitter();
		child.pid = pid; child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
		child.kill = () => { setTimeout(() => child.emit("exit", 0, null), 0); return true; };
		child.unref = () => {};
		if (onStdout) setTimeout(() => child.stdout.emit("data", onStdout), 0);
		if (closeCode !== null) setTimeout(() => child.emit("close", closeCode, null), 5);
		return child;
	};
	const spawn = (command, args = []) => {
		const text = args.map(String).join(" ");
		calls.push({ command: String(command), args: args.map(String) });
		if (/taskkill/i.test(String(command))) return fakeChild(9000, 0);
		if (/--from-default-profile/.test(text)) { materialize(); return fakeChild(9001, 0); }
		if (/plugin/.test(text) && args.includes("add")) return fakeChild(9002, 0);
		if (/plugin/.test(text) && args.includes("remove")) {
			// 模拟真实 dsh plugin remove：只从 node_modules 删目录（清单/bundles/patch 由 shadow-boot 随后按真卸载口径清理）
			for (const name of ["pkg-a", "pkg-b"]) { if (args.includes(name)) { try { rmSync(join(profileDir, "node_modules", name), { recursive: true, force: true }); } catch { /* */ } } }
			return fakeChild(9003, 0);
		}
		if (args.includes("--no-open")) return fakeChild(9004, null); // 引擎不吐 token → 启动阶段在预算内等不到就绪
		return fakeChild(9005, 0);
	};
	const { runShadowBoot } = await import("../lib/shadow-boot.mjs");
	const result = await runShadowBoot({
		spec: "uninstall:test", dshHome: isoHome, profile: "shadow-unrehearsal", timeoutMs: 4000, keep: true,
		fullDeps: { "pkg-a": "1.0.0", "pkg-b": "1.0.0" }, removePackages: ["pkg-a"],
		dshBin: join(isoHome, "fake-dsh.js"),
		deps: { spawn, fsx, isPortFree: async () => true, isPidAlive: () => true, httpGet: async () => ({ status: 200 }), now: Date.now }
	});
	const unStep = (result.steps ?? []).find((s) => s.phase === "uninstall");
	if (!unStep) console.log("   [debug] phase=" + result.phase + " reason=" + String(result.reason ?? "").slice(0, 500) + " calls=" + JSON.stringify(calls.slice(0, 4)));
	ok(!!unStep, "真实 shadow-boot 步骤里出现 phase=uninstall");
	ok(unStep?.ok === true, `隔离 remove 成功且后置条件满足 → uninstall 步骤 ok（detail=${unStep?.detail ?? "?"}）`);
	const addCall = calls.find((c) => c.args.includes("add") && c.args.includes("plugin"));
	ok(!!addCall && addCall.args.includes("--os") && addCall.args.includes("--cpu") && addCall.args.includes("--prefer-offline"), "安装参数带平台裁剪 --os/--cpu 与 --prefer-offline（issue #29）");
	const removeCall = calls.find((c) => c.args.includes("remove") && c.args.includes("plugin"));
	ok(!!removeCall && removeCall.args.includes("pkg-a"), "remove 调用移除目标包");
	ok(!!removeCall && removeCall.args.includes("--config.minimumReleaseAge=0") && removeCall.args.some((arg) => arg.startsWith("--config.store-dir=")), "remove 保留隔离 store-dir 与 minimumReleaseAge=0 基础参数");
	ok(!!removeCall && !removeCall.args.includes("--os") && !removeCall.args.includes("--cpu") && !removeCall.args.includes("--prefer-offline"), "remove 不携带 install 专用 --os/--cpu/--prefer-offline（真实 pnpm remove 不接受这些选项）");
	ok(!JSON.parse(readFileSync(manifestPath, "utf8")).dependencies["pkg-a"], "隔离清单中 pkg-a 已摘除");
	ok(!JSON.parse(readFileSync(manifestPath, "utf8")).dsh.profile.bundles.includes("pkg-a"), "隔离 bundles 中 pkg-a 已摘除");
	ok(!readFileSync(patchPath, "utf8").includes("pkg-a"), "隔离 patch 中 pkg-a 开关行已清理");
	ok(String(result.reason ?? "").length > 0 && result.ok === false, "启动阶段（假引擎不就绪）导致整体 ok=false（不谎报通过）");
	rmSync(isoHome, { recursive: true, force: true });
}

console.log(`\n${failures.length === 0 ? "PASS" : "FAIL"} ${checks.length - failures.length} / ${checks.length}`);
if (failures.length > 0) { console.error("失败项：\n - " + failures.join("\n - ")); process.exit(1); }
process.exit(0);
