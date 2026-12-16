// test-uninstall-parity.mjs —— 1.2.0 体验同步：3080（host）与 3081（open-boot）卸载口径共用一套后置条件。
// 背景：2026-12-07 实测 3080 卸载两个插件都回滚、3081 能卸载（一个警告）。
// 用法：node test/test-uninstall-parity.mjs
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countPatchEntriesFor, removePatchEntriesFor } from "../lib/patch-clean.mjs";
import {
	collectUninstallBaseline,
	evaluateUninstall,
	formatUninstallOutcome,
	pnpmRemoveArgs
} from "../lib/uninstall-verify.mjs";
import { verifyProfile } from "../lib/preflight.mjs";

const root = mkdtempSync(join(tmpdir(), "drydock-uninstall-parity-"));
let failed = 0;
let total = 0;
function check(name, fn) {
	total += 1;
	try {
		const detail = fn();
		console.log(`PASS ${name}${detail ? ` — ${detail}` : ""}`);
	} catch (error) {
		failed += 1;
		console.error(`FAIL ${name}\n     原因：${error instanceof Error ? error.message : String(error)}`);
	}
}
function assert(cond, message) { if (!cond) throw new Error(message); }

/** 造一个最小可用 profile：bundles 里每个包都在 node_modules 里有 dsh.bundle.patch。 */
function makeProfile(name, { bundles = [], deps = {}, patch = "[]\n", materialize = null } = {}) {
	const dir = join(root, name);
	mkdirSync(join(dir, "node_modules"), { recursive: true });
	writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fixture", dependencies: deps, dsh: { profile: { bundles } } }, null, 2) + "\n");
	writeFileSync(join(dir, "cordis.patch.yml"), patch);
	for (const bundle of (materialize ?? bundles)) {
		const rel = bundle.startsWith("@") ? bundle.split("/").slice(0, 2).join("/") : bundle;
		mkdirSync(join(dir, "node_modules", rel), { recursive: true });
		writeFileSync(join(dir, "node_modules", rel, "package.json"), JSON.stringify({ name: bundle, dsh: { bundle: { patch: "./p.json" } } }) + "\n");
	}
	return dir;
}
function readManifest(dir) { return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")); }
function writeManifest(dir, manifest) { writeFileSync(join(dir, "package.json"), JSON.stringify(manifest, null, 2) + "\n"); }
/** 模拟一次成功的目标卸载（pnpm remove 的净效果：摘 dependency + bundle；node_modules 由调用方决定是否删）。 */
function simulateRemoval(dir, pkg, { removeNodeModules = true } = {}) {
	const manifest = readManifest(dir);
	delete manifest.dependencies?.[pkg];
	manifest.dsh.profile.bundles = (manifest.dsh.profile.bundles ?? []).filter((b) => b !== pkg);
	writeManifest(dir, manifest);
	if (removeNodeModules) rmSync(join(dir, "node_modules", pkg), { recursive: true, force: true });
}

try {
	check("P-01 pnpmRemoveArgs：卸载带 --config.minimumReleaseAge=0（不再被 24h 冷静期挡住）", () => {
		const args = pnpmRemoveArgs("some-plugin");
		assert(args[0] === "remove" && args[1] === "some-plugin", `参数不对：${JSON.stringify(args)}`);
		assert(args.includes("--config.minimumReleaseAge=0"), "缺冷静期排除参数");
		return args.join(" ");
	});

	check("P-02 目标条件全满足 → ok:true，无 warning", () => {
		const dir = makeProfile("p02", { bundles: ["fix-a", "fix-b"], deps: { "fix-a": "1.0.0", "fix-b": "1.0.0" } });
		const baseline = collectUninstallBaseline(dir);
		assert(baseline.healthy === true, "基线应健康");
		simulateRemoval(dir, "fix-a");
		removePatchEntriesFor(dir, "fix-a");
		const outcome = evaluateUninstall({ profileDir: dir, packageName: "fix-a", baselineIssueNames: baseline.issueNames, pnpmListed: false });
		assert(outcome.ok === true, `应 ok，实得 ${JSON.stringify(outcome.failures)}`);
		assert(outcome.warnings.length === 0, `不应有 warning：${JSON.stringify(outcome.warnings)}`);
		return formatUninstallOutcome(outcome);
	});

	check("P-03 卸载前就存在的无关问题（ghost bundle）不再导致 3080 回滚", () => {
		const dir = makeProfile("p03", { bundles: ["fix-a", "ghost-bundle"], deps: { "fix-a": "1.0.0" }, materialize: ["fix-a"] });
		const baseline = collectUninstallBaseline(dir);
		assert(baseline.healthy === false && baseline.issueNames.includes("ghost-bundle"), `基线应含 ghost-bundle：${JSON.stringify(baseline)}`);
		simulateRemoval(dir, "fix-a");
		removePatchEntriesFor(dir, "fix-a");
		const outcome = evaluateUninstall({ profileDir: dir, packageName: "fix-a", baselineIssueNames: baseline.issueNames, pnpmListed: false });
		assert(outcome.ok === true, `无关问题不应触发失败：${formatUninstallOutcome(outcome)}`);
		assert(outcome.newIssues.length === 0, "新问题应为 0");
		return formatUninstallOutcome(outcome);
	});

	check("P-04 卸载导致新 bundle 问题 → ok:false（带具体 issue）", () => {
		const dir = makeProfile("p04", { bundles: ["fix-a", "fix-b"], deps: { "fix-a": "1.0.0", "fix-b": "1.0.0" } });
		const baseline = collectUninstallBaseline(dir);
		simulateRemoval(dir, "fix-a");
		removePatchEntriesFor(dir, "fix-a");
		rmSync(join(dir, "node_modules", "fix-b"), { recursive: true, force: true }); // 模拟 pnpm 误删/剪枝另一个 bundle
		const outcome = evaluateUninstall({ profileDir: dir, packageName: "fix-a", baselineIssueNames: baseline.issueNames, pnpmListed: false });
		assert(outcome.ok === false, "引入新问题必须失败");
		assert(outcome.newIssues.some((issue) => issue.name === "fix-b"), `应指出 fix-b：${JSON.stringify(outcome.newIssues)}`);
		return formatUninstallOutcome(outcome);
	});

	check("P-05 目标依赖仍在 → ok:false（dependencies）", () => {
		const dir = makeProfile("p05", { bundles: ["fix-a"], deps: { "fix-a": "1.0.0" } });
		const baseline = collectUninstallBaseline(dir);
		// 只删 node_modules，不摘 dependency
		rmSync(join(dir, "node_modules", "fix-a"), { recursive: true, force: true });
		const outcome = evaluateUninstall({ profileDir: dir, packageName: "fix-a", baselineIssueNames: baseline.issueNames, pnpmListed: true });
		assert(outcome.ok === false, "依赖仍在必须失败");
		assert(outcome.failures.some((item) => item.id === "dependencies"), "应指出 dependencies");
		return formatUninstallOutcome(outcome);
	});

	check("P-06 patch 残留 / pnpm ls 残留 → warning（不阻断，与 3081 一致）", () => {
		const dir = makeProfile("p06", {
			bundles: ["fix-a", "fix-b"],
			deps: { "fix-a": "1.0.0", "fix-b": "1.0.0" },
			patch: '- id: fix-a\n  name: "fix-a"\n'
		});
		const baseline = collectUninstallBaseline(dir);
		simulateRemoval(dir, "fix-a");
		// 故意不删 patch 行
		const outcome = evaluateUninstall({ profileDir: dir, packageName: "fix-a", baselineIssueNames: baseline.issueNames, pnpmListed: true });
		assert(outcome.ok === true, `warning 不应阻断：${JSON.stringify(outcome.failures)}`);
		assert(outcome.warnings.some((item) => item.id === "patch"), "应有 patch warning");
		assert(outcome.warnings.some((item) => item.id === "pnpm-ls"), "应有 pnpm-ls warning");
		return formatUninstallOutcome(outcome);
	});

	check("P-07 countPatchEntriesFor：id-only / 引号 name / flow-style 三种都算", () => {
		const dir = makeProfile("p07", { bundles: [], deps: {} });
		writeFileSync(join(dir, "cordis.patch.yml"), [
			"- id: fix-a",
			"  disabled: true",
			"- name: \"fix-a\"",
			"  enabled: false",
			"- {id: \"fix-a\", enabled: false}",
			"- id: other",
			""
		].join("\n"));
		const count = countPatchEntriesFor(dir, "fix-a");
		assert(count === 3, `应计 3 个条目，实得 ${count}`);
		const removed = removePatchEntriesFor(dir, "fix-a");
		assert(removed.removed === 3, `应移除 3 个条目，实得 ${JSON.stringify(removed)}`);
		assert(countPatchEntriesFor(dir, "fix-a") === 0, "清理后应为 0");
		return "3 → 0";
	});

	check("P-08 3080 / 3081 源码都接入同一模块与同一 pnpm 参数", () => {
		const host = readFileSync(new URL("../lib/index.js", import.meta.url), "utf8");
		const launcher = readFileSync(new URL("../bin/open-boot.mjs", import.meta.url), "utf8");
		for (const [label, text] of [["lib/index.js", host], ["bin/open-boot.mjs", launcher]]) {
			assert(text.includes("uninstall-verify.mjs"), `${label} 未接入 uninstall-verify.mjs`);
			assert(text.includes("evaluateUninstall") || text.includes("collectUninstallBaseline"), `${label} 未调用共用判定`);
			assert(text.includes("minimumReleaseAge=0"), `${label} 的 remove 未排除冷静期`);
		}
		assert(host.includes("removePatchEntriesFor"), "host 应改用按包名正则清 patch（与 3081 同源）");
		return "两处同源";
	});
} finally {
	try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(`\n${failed === 0 ? "全部通过" : "测试失败"}：${total - failed}/${total} 项通过`);
process.exit(failed === 0 ? 0 : 1);
