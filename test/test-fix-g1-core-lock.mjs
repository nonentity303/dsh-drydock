#!/usr/bin/env node
/**
 * test-fix-g1-core-lock.mjs — 1.2.5 G1/A-01 回归：核心包锁不得因缺参/空名旁路。
 *
 * 原问题（审计 A-01，P1）：bin/open-boot.mjs 有三处 isCoreBundle() 漏传 name，而
 * classifyBundle(undefined) 会落到 "builtin"（非 core）→ 核心包锁整体失效：
 *   - bin/open-boot.mjs 的 uninstallPackageTransactional / updatePackage 不拒绝核心包；
 *   - userBundleNames 把所有核心包当用户包列出来。
 * 修复后：isCoreBundle(name) 对非字符串/空白 fail-closed（返回 true = 按核心包处理），
 * 三处调用点都传 name。
 *
 * 用法：node test/test-fix-g1-core-lock.mjs
 * 退出码：0 = 全绿；1 = 有 FAIL。
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SELF_DIR = fileURLToPath(new URL("..", import.meta.url));
const openBootSource = readFileSync(join(SELF_DIR, "bin", "open-boot.mjs"), "utf8");
const openBoot = await import("../bin/open-boot.mjs");
const { isCoreBundle, uninstallPackageTransactional, updatePackage } = openBoot;

const failures = [];
let checks = 0;
const ok = (name, cond, detail = "") => {
	checks++;
	if (cond) { console.log(`[OK  ] ${name}${detail ? ` — ${detail}` : ""}`); return; }
	failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
	console.error(`[FAIL] ${name}${detail ? ` — ${detail}` : ""}`);
};
const eq = (actual, expected, label) => ok(label, JSON.stringify(actual) === JSON.stringify(expected),
	`期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);

// ---------------------------------------------------------------- 1. isCoreBundle fail-closed
console.log("== 1. isCoreBundle：缺参/空名 fail-closed，核心名仍判 core，用户包仍判非 core ==");
for (const bad of [undefined, null, "", "   ", "\t\n"]) {
	ok(`isCoreBundle(${JSON.stringify(bad)}) === true（缺参/空名按核心包处理，fail-closed）`, isCoreBundle(bad) === true);
}
ok("isCoreBundle(非字符串 123) === true", isCoreBundle(123) === true);
ok("isCoreBundle(对象 {}) === true", isCoreBundle({}) === true);
ok("isCoreBundle('@deepseek-ai/dsh-base') === true（真核心包仍锁定）", isCoreBundle("@deepseek-ai/dsh-base") === true);
ok("isCoreBundle('@deepseek-ai/dsh-web-app') === true", isCoreBundle("@deepseek-ai/dsh-web-app") === true);
ok("isCoreBundle('dsh-user-alpha') === false（普通用户包不被误锁）", isCoreBundle("dsh-user-alpha") === false);

// ---------------------------------------------------------------- 2. 三处调用点都传了 name
console.log("== 2. 调用点源码：三处 isCoreBundle 调用都带 name，不存在空参调用 ==");
ok("open-boot.mjs 不存在 isCoreBundle() 空参调用", !/isCoreBundle\(\s*\)/.test(openBootSource));
const bareCalls = openBootSource.match(/isCoreBundle\([^)]*\)/g) ?? [];
ok("isCoreBundle 的调用/定义全部显式传 name 或 pkgName（不存在裸 isCoreBundle()）",
	bareCalls.length >= 4 && bareCalls.every((call) => call === "isCoreBundle(name)" || call === "isCoreBundle(pkgName)"),
	`实际 ${JSON.stringify(bareCalls)}`);
ok("userBundleNames 过滤时传 name（不是 !isCoreBundle()）", openBootSource.includes("filter((name) => !isCoreBundle(name))"));
ok("uninstallPackageTransactional 用 isCoreBundle(pkgName) 拒绝核心包", openBootSource.includes("if (isCoreBundle(pkgName)) return { ok: false, error: `${pkgName} 是引擎必需的核心组件，不允许卸载。`"));
ok("updatePackage 用 isCoreBundle(pkgName) 拒绝核心包", openBootSource.includes("if (isCoreBundle(pkgName)) return { ok: false, error: `${pkgName} 是引擎必需的核心组件，更新请走引擎侧（主界面 → 插件管理）。`"));

// ---------------------------------------------------------------- 3. 调用点行为回归：核心包被拒
console.log("== 3. 卸载/更新核心包被拒（调用点行为，不 spawn pnpm、不改 profile） ==");
const TMP_BASE = (() => { try { return realpathSync.native(tmpdir()); } catch { return tmpdir(); } })();
const base = mkdtempSync(join(TMP_BASE, "dsh-g1-corelock-"));
// 1.3.1：console 写入口先过 INI 策略，需要 <home>/profiles/web 才判为官方 web（否则 unverified 先于 core-lock 拒绝）。
const profile = join(base, "profiles", "web");
try {
	mkdirSync(profile, { recursive: true });
	const manifest = {
		name: "web",
		version: "0.0.0",
		dependencies: {
			"@deepseek-ai/dsh-base": "1.0.0",
			"@deepseek-ai/dsh-web-app": "1.0.0",
			"dsh-user-alpha": "1.0.0"
		},
		dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-user-alpha"] } }
	};
	const manifestPath = join(profile, "package.json");
	writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
	const before = readFileSync(manifestPath, "utf8");

	const uninstallBase = await uninstallPackageTransactional({ profile }, "@deepseek-ai/dsh-base");
	ok("uninstallPackageTransactional('@deepseek-ai/dsh-base') 被拒", uninstallBase.ok === false, JSON.stringify(uninstallBase));
	ok("拒绝原因说明是核心组件", String(uninstallBase.error || "").includes("是引擎必需的核心组件，不允许卸载"), String(uninstallBase.error || ""));
	ok("拒绝发生在任何步骤之前（steps 为空）", Array.isArray(uninstallBase.steps) && uninstallBase.steps.length === 0, JSON.stringify(uninstallBase.steps || null));

	const uninstallApp = await uninstallPackageTransactional({ profile }, "@deepseek-ai/dsh-web-app");
	ok("uninstallPackageTransactional('@deepseek-ai/dsh-web-app') 也被拒", uninstallApp.ok === false && String(uninstallApp.error || "").includes("核心组件"));

	const updateBase = await updatePackage({ profile }, "@deepseek-ai/dsh-base");
	ok("updatePackage('@deepseek-ai/dsh-base') 被拒", updateBase.ok === false, JSON.stringify(updateBase));
	ok("更新拒绝原因说明是核心组件", String(updateBase.error || "").includes("是引擎必需的核心组件，更新请走引擎侧"), String(updateBase.error || ""));

	ok("profile/package.json 未被改动（没有走 pnpm/删依赖）", readFileSync(manifestPath, "utf8") === before);

	// 反向对照：用户包不会被核心锁误拒（走到"profile 里没有安装"或后续 gate，而不是核心组件错误）
	const unknown = await uninstallPackageTransactional({ profile }, "dsh-not-installed");
	ok("普通未安装包不被核心锁误拒（错误是'没有安装'而非'核心组件'）",
		unknown.ok === false && !String(unknown.error || "").includes("核心组件"),
		String(unknown.error || ""));
} finally {
	rmSync(base, { recursive: true, force: true });
}

console.log(failures.length === 0 ? `\nALL G1 CORE-LOCK TESTS PASSED (${checks} checks)` : `\n${failures.length}/${checks} FAILED:\n  - ${failures.join("\n  - ")}`);
process.exit(failures.length === 0 ? 0 : 1);
