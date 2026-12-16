/**
 * uninstall-verify.mjs —— 1.2.0 体验同步：卸载的「后置条件」在 3080（host）与 3081（open-boot）共用同一套判定。
 *
 * 背景（2026-12-07 用户实测）：
 *   同一个 profile，3080 卸载两个插件都**回滚**（且报错不同），3081 两个都能卸载（其中一个只警告）。
 *   根因是两套算法口径不同：
 *     · 3080：pnpm remove 之后跑 `verifyProfileNow()`（**全 profile** 的 bundle 可解析 + patch 可解析），
 *       任一 issue 就整单回滚 —— 包括**卸载前就存在**的无关问题，也包括 patch 里残留的无关行；
 *     · 3081：只验「目标包的 4 项后置条件」，不满足只 **warn**，不回滚。
 *   本模块把后置条件抽成纯函数，两边都用：
 *     · 目标维度（依赖 / bundles / patch 残留）与「**新增**的 bundle/patch 问题」决定 ok；
 *     · pnpm ls 残留、patch 行残留 → warning（与 3081 一致）；
 *     · 卸载前已存在的问题（baseline）不算本次卸载的错，不触发回滚。
 *
 * 纯函数 + 注入式 fs/verify，离线可测。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { countPatchEntriesFor } from "./patch-clean.mjs";
import { verifyProfile } from "./preflight.mjs";

/** pnpm remove 统一参数：卸载不应被 pnpm 的 24h 冷静期/供应链策略挡住（policy 只对安装有意义）。 */
export function pnpmRemoveArgs(packageNames) {
	const names = Array.isArray(packageNames) ? packageNames : [packageNames];
	return ["remove", ...names, "--config.minimumReleaseAge=0"];
}

/** 卸载前基线：当前 verify 的问题名（用于区分「本次卸载导致的新问题」）。 */
export function collectUninstallBaseline(profileDir, { verify = verifyProfile } = {}) {
	try {
		const result = verify(profileDir);
		return { issueNames: (result?.issues ?? []).map((issue) => issue.name), healthy: result?.ok === true };
	} catch {
		return { issueNames: [], healthy: false };
	}
}

/**
 * 统一卸载后置条件判定（host `uninstallOne` 与 open-boot `uninstallPackageTransactional` 共用）。
 *
 * @param {object} options
 * @param {string} options.profileDir
 * @param {string} options.packageName
 * @param {string[]} [options.baselineIssueNames] 卸载前 verify 的问题名（不计入本次失败）
 * @param {boolean|null} [options.pnpmListed] pnpm ls 是否仍列出该包（null=未测，按 warning 处理）
 * @param {Function} [options.verify]
 * @returns {{ok:boolean, checks:object[], failures:object[], warnings:object[], newIssues:object[]}}
 */
export function evaluateUninstall({ profileDir, packageName, baselineIssueNames = [], pnpmListed = null, verify = verifyProfile } = {}) {
	const checks = [];
	const failures = [];
	const warnings = [];
	const record = (id, label, ok, level, detail) => {
		const item = { id, label, ok, level, detail };
		checks.push(item);
		if (!ok) (level === "fail" ? failures : warnings).push(item);
		return item;
	};

	let manifest = null;
	try { manifest = JSON.parse(readFileSync(join(profileDir, "package.json"), "utf8")); } catch { /* 交给下面判定 */ }
	const depGone = manifest !== null && !(packageName in (manifest.dependencies ?? {}));
	record("dependencies", "dependencies 已无该包", depGone, "fail", depGone ? "package.json 已不含该依赖" : "package.json 仍含该依赖（pnpm remove 未生效或被回滚）");

	const bundleGone = manifest === null || !((manifest?.dsh?.profile?.bundles ?? []).includes(packageName));
	record("bundles", "dsh.profile.bundles 已无该包", bundleGone, "fail", bundleGone ? "bundles 已摘除" : "bundles 仍含该包");

	let patchCount = 0;
	try { patchCount = countPatchEntriesFor(profileDir, packageName); } catch { patchCount = 0; }
	record("patch", "cordis.patch.yml 无该包条目", patchCount === 0, "warn", patchCount === 0 ? "patch 已无归属条目" : `patch 仍残留 ${patchCount} 个条目块（不影响启动，但建议手工清理）`);

	if (pnpmListed !== null) {
		record("pnpm-ls", "pnpm ls 不再列出该包", pnpmListed === false, "warn", pnpmListed === false ? "pnpm ls 已无该包" : "pnpm ls 仍列出该包（可能是残留/链接）");
	}

	let after = { ok: true, issues: [] };
	try { after = verify(profileDir) ?? after; } catch { after = { ok: false, issues: [] }; }
	const baseline = new Set(Array.isArray(baselineIssueNames) ? baselineIssueNames : []);
	const newIssues = (after.issues ?? []).filter((issue) => !baseline.has(issue.name));
	record(
		"new-issues",
		"未引入新的 bundle/patch 问题",
		newIssues.length === 0,
		"fail",
		newIssues.length === 0
			? (after.ok === true ? "verify 通过" : "只有卸载前已存在的问题（不计本次失败）")
			: newIssues.map((issue) => `${issue.name}: ${issue.reason}`).join("；")
	);

	return { ok: failures.length === 0, checks, failures, warnings, newIssues };
}

/** 人话摘要（host message / 3081 step detail 共用，避免两处措辞漂移）。 */
export function formatUninstallOutcome(result) {
	if (!result || typeof result !== "object") return "卸载校验结果不可用";
	if (result.ok === true) {
		return result.warnings.length === 0
			? "后置条件全部满足"
			: `已卸载；有 ${result.warnings.length} 项提示：${result.warnings.map((item) => item.detail).join("；")}`;
	}
	return result.failures.map((item) => item.detail).join("；");
}
