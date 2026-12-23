#!/usr/bin/env node
/**
 * test-fix-g3-junction.mjs — 1.2.6 F-01 回归：
 *   Windows NTFS junction 在 Node 下 `lstatSync().isSymbolicLink()` 为 false、普通
 *   `realpathSync()` 也不展开；备份目录校验必须用 `realpathSync.native`，pin 与拉起
 *   两处都要拒绝经过 junction/符号链接的目录，且绝不能 spawn。
 *
 * 隔离要求：只用临时目录，不碰真实 profile / 3080 / 3081 / 3082。
 * 用法：node test/test-fix-g3-junction.mjs
 * 退出码：0 = 全绿；1 = 有 FAIL（非 Windows 跳过时也返回 0）。
 */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchBackupRestore, trustBackupRestoreScript } from "../bin/rescue-daemon.mjs";

const failures = [];
let checks = 0;
const ok = (name, cond, detail = "") => {
	checks += 1;
	if (!cond) failures.push({ name, detail });
	console.log(`${cond ? "PASS" : "FAIL"}  ${name}${!cond && detail ? ` — ${detail}` : ""}`);
};

if (process.platform !== "win32") {
	console.log("SKIP  junction 回归只在 Windows 有意义（非 win32 退出 0）");
	process.exit(0);
}

const canonical = (p) => (typeof realpathSync.native === "function" ? realpathSync.native(p) : realpathSync(p));
const root = mkdtempSync(join(tmpdir(), "dsh-drydock-junction-"));
const profile = join(root, "profile");
const backup = join(root, "backup");
const link = join(root, "backup-link");
let spawnCalls = 0;
try {
	mkdirSync(profile, { recursive: true });
	mkdirSync(backup, { recursive: true });
	writeFileSync(join(backup, "rescue.mjs"), "console.log('should not run');\n", "utf8");
	symlinkSync(backup, link, "junction");

	// 1) pin 必须拒绝 junction，且不能留下 trust 文件
	const pin = trustBackupRestoreScript({ profile, dir: link });
	ok("trustBackupRestoreScript 拒绝 junction 目录", pin.ok === false && /junction|重解析点|符号链接/.test(String(pin.message)), JSON.stringify(pin));
	ok("拒绝后不创建 backup-trust.json", !existsSync(join(profile, ".drydock", "backup-trust.json")));

	// 2) launch 也必须拒绝 junction，且绝不调用 spawnImpl
	const launchLink = launchBackupRestore({
		profile,
		dir: link,
		spawnImpl: () => { spawnCalls += 1; return { pid: 1, unref() {} }; }
	});
	ok("launchBackupRestore 拒绝 junction 目录", launchLink.ok === false && launchLink.code === "backup-untrusted-dir", JSON.stringify(launchLink));
	ok("被拒绝时没有 spawn", spawnCalls === 0, `spawnCalls=${spawnCalls}`);

	// 3) 正常真实目录仍可 pin + 拉起（用假 spawnImpl 避免真的执行脚本）
	const pinReal = trustBackupRestoreScript({ profile, dir: backup });
	ok("真实目录可正常 pin", pinReal.ok === true && pinReal.dir === canonical(backup), JSON.stringify(pinReal));
	const launchReal = launchBackupRestore({
		profile,
		dir: backup,
		spawnImpl: (_cmd, args) => { spawnCalls += 1; ok("spawn 参数指向 rescue.mjs", Array.isArray(args) && args[0] === join(canonical(backup), "rescue.mjs")); return { pid: 1, unref() {} }; }
	});
	ok("真实目录 pin 后可拉起", launchReal.ok === true && spawnCalls === 1, JSON.stringify(launchReal));
} catch (error) {
	failures.push({ name: "测试执行异常", detail: error instanceof Error ? error.stack : String(error) });
	console.log(`FAIL  测试执行异常 — ${error instanceof Error ? error.message : String(error)}`);
} finally {
	try { unlinkSync(link); } catch { /* 可能未创建/已删 */ }
	try { rmSync(root, { recursive: true, force: true }); } catch { /* 临时目录清理失败不影响结论 */ }
}

console.log(`\n${checks} checks, ${failures.length} failed`);
if (failures.length) {
	for (const f of failures) console.log(`  - ${f.name}: ${f.detail}`);
	process.exit(1);
}
