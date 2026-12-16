#!/usr/bin/env node
/**
 * test-backup-bundle.mjs — B1「备份产物自带救援控制台」离线契约测试（1.2.0）。
 *
 * 覆盖施工方案 §3.4.5 的 B1-01…B1-09：
 *   组 1：备份包结构 + manifest 与 files 逐字节一致（B1-01/02）——含白名单外文件不进包；
 *   组 2：`--check` 被改 1 字节后 exit 1；`--dry-run` 不写目标（B1-03/04）；
 *   组 3：`--apply` 恢复一致 + 留 `.pre-restore-<ts>`；重复 apply → noop exit 0（B1-05/06）；
 *   组 4：包内凭据字样 0 命中；Node < 20 → exit 2 且给手动说明；保留 10 份（B1-07/08）；
 *   组 5：路径含空格/中文可用；fsx 注入失败时 best-effort 不抛（B1-09）。
 *
 * 全部进程内调用（import main / createBackupBundle），**不 spawn 子进程**、不联网、不碰 3080/3081/~/.dsh。
 * 用法：node test/test-backup-bundle.mjs；退出码 0 = 全绿，1 = 有 FAIL。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { BACKUP_KEEP_BUNDLES, BACKUP_SCHEMA, createBackupBundle, listBackupBundles } from "../lib/backup-bundle.mjs";
import { main as rescueMain } from "../assets/rescue.mjs";

const failures = [];
const ok = (condition, label) => {
	if (condition) console.log("OK:", label);
	else {
		failures.push(label);
		console.error("FAIL:", label);
	}
};

const scratchDirs = [];
const makeScratch = (prefix) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	scratchDirs.push(dir);
	return dir;
};

/** 目录全量快照（相对路径 + 内容 sha256 前 16 位），用于证明「dry-run 只读」。 */
const dirSnapshot = (dir) => {
	const lines = [];
	const walk = (current) => {
		for (const entry of readdirSync(current, { withFileTypes: true })) {
			const full = join(current, entry.name);
			const label = relative(dir, full).replace(/\\/g, "/");
			if (entry.isDirectory()) walk(full);
			else if (entry.isFile()) lines.push(`${label}=${createHash("sha256").update(readFileSync(full)).digest("hex").slice(0, 16)}`);
			else lines.push(`${label}=<other>`);
		}
	};
	walk(dir);
	return lines.sort().join("\n");
};

const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

/** 收集 main 的 stdout/stderr 行（注入 io，不 spawn）。 */
const makeIo = (bundleDir, extra = {}) => {
	const lines = [];
	return {
		lines,
		io: {
			bundleDir,
			nodeVersion: "24.20.0",
			out: (line) => lines.push(String(line)),
			err: (line) => lines.push(String(line)),
			...extra
		}
	};
};

/** 递归扫描目录内所有文件字节，统计给定字面量的命中次数（B1-07）。 */
const scanBytes = (dir, literal) => {
	let hits = 0;
	const walk = (current) => {
		for (const entry of readdirSync(current, { withFileTypes: true })) {
			const full = join(current, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (entry.isFile()) {
				const text = readFileSync(full).toString("utf8");
				hits += text.split(literal).length - 1;
			}
		}
	};
	walk(dir);
	return hits;
};

/** 新建一个典型 profile 夹具（白名单文件 + 不该进包的敏感文件）。 */
const makeProfile = (dir) => {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "package.json"), JSON.stringify({
		name: "dsh-profile-backup-fixture",
		private: true,
		dsh: { profile: { bundles: ["dsh-fixture-a"] } },
		dependencies: { "dsh-fixture-a": "^1.0.0" }
	}, null, 2) + "\n", "utf8");
	writeFileSync(join(dir, "cordis.patch.yml"), "# 夹具 patch\n[]\n", "utf8");
	writeFileSync(join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");
	writeFileSync(join(dir, "pnpm-workspace.yaml"), ["packages:", "  - .", ""].join("\n"), "utf8");
	writeFileSync(join(dir, "plugin-manager.json"), JSON.stringify({ version: 2, history: [] }, null, 2) + "\n", "utf8");
	// 以下文件**绝不**应该进包（凭据 / 会话 / 依赖树）
	writeFileSync(join(dir, ".env"), "API_KEY=sk-fixture-secret\n", "utf8");
	writeFileSync(join(dir, ".credentials.yaml"), "refs:\n  - sk-fixture-ref\n", "utf8");
	mkdirSync(join(dir, "sessions", "ws", "s1"), { recursive: true });
	writeFileSync(join(dir, "sessions", "ws", "s1", "log.bin"), "session-bytes", "utf8");
	mkdirSync(join(dir, "node_modules", "dsh-fixture-a"), { recursive: true });
	writeFileSync(join(dir, "node_modules", "dsh-fixture-a", "package.json"), "{}", "utf8");
};

const fixedNow = () => new Date("2026-12-05T10:22:31Z");

// ================================================================ 组 1：备份包结构 + manifest 一致
console.log("\n=== 组 1：备份包结构 + manifest sha256（B1-01 / B1-02）===");
const profileA = join(makeScratch("pm-b1-profile-"), "profile 中文 目录");
makeProfile(profileA);
const bundleA = createBackupBundle({
	profileDir: profileA,
	kind: "uninstall",
	packageNames: ["dsh-fixture-a"],
	engineVersion: "0.2.2-rc.5",
	form: "web",
	now: fixedNow
});
ok(bundleA.ok === true && typeof bundleA.bundlePath === "string" && existsSync(bundleA.bundlePath),
	`B1-01: createBackupBundle 返回 ok 且目录存在（${bundleA.ok ? bundleA.bundlePath : bundleA.message}）`);
const bundleRootA = bundleA.bundlePath ?? "";
const manifestPathA = join(bundleRootA, "manifest.json");
const rescueScriptA = join(bundleRootA, "rescue", "rescue.mjs");
const rescueDocA = join(bundleRootA, "rescue", "如何恢复.md");
ok(existsSync(manifestPathA) && existsSync(join(bundleRootA, "files")) && existsSync(rescueScriptA) && existsSync(rescueDocA) && existsSync(join(bundleRootA, "README.txt")),
	"B1-01: manifest.json + files/ + rescue/rescue.mjs + rescue/如何恢复.md + README.txt 全部存在");
const manifestA = JSON.parse(readFileSync(manifestPathA, "utf8"));
ok(manifestA.schema === BACKUP_SCHEMA && manifestA.kind === "uninstall" && /^20261205-102231-uninstall-[0-9a-f]{6}$/.test(manifestA.id),
	`B1-01: manifest schema/kind/id 正确（schema=${manifestA.schema}，id=${manifestA.id}）`);
ok(manifestA.profile?.name === "dsh-profile-backup-fixture" && manifestA.engine?.kernelVersion === "0.2.2-rc.5" && manifestA.engine?.form === "web",
	`B1-01: profile.name / engine 字段正确（${JSON.stringify(manifestA.profile)} / ${JSON.stringify(manifestA.engine)}）`);
ok(JSON.stringify(manifestA.packageNames) === JSON.stringify(["dsh-fixture-a"]) && manifestA.credentials?.included === false,
	"B1-01: packageNames 记录本次卸载包，credentials.included=false");
const whitelistFiles = ["package.json", "cordis.patch.yml", "pnpm-lock.yaml", "pnpm-workspace.yaml", "plugin-manager.json"];
const copiedFiles = readdirSync(join(bundleRootA, "files")).sort();
ok(manifestA.files.length === whitelistFiles.length && JSON.stringify(copiedFiles) === JSON.stringify([...whitelistFiles].sort()),
	`B1-01/02: files/ 只含白名单 5 个文件（${copiedFiles.join(", ")}）`);
const hashMismatch = manifestA.files.filter((entry) => {
	const target = join(bundleRootA, "files", ...entry.rel.split("/"));
	return !existsSync(target) || sha256(target) !== entry.sha256 || statSync(target).size !== entry.bytes;
});
ok(manifestA.files.length > 0 && hashMismatch.length === 0,
	`B1-02: manifest 的 sha256/bytes 与 files 逐字节一致（${manifestA.files.length} 个文件）`);
ok(!existsSync(join(bundleRootA, "files", ".env")) && !existsSync(join(bundleRootA, "files", ".credentials.yaml")) && !existsSync(join(bundleRootA, "files", "sessions")) && !existsSync(join(bundleRootA, "files", "node_modules")),
	"B1-07 前置：敏感文件 / 会话 / 依赖树没有进包（白名单生效）");

// ================================================================ 组 2：--check 与 --dry-run
console.log("\n=== 组 2：--check 改 1 字节 exit 1；--dry-run 不写目标（B1-03 / B1-04）===");
const io2 = makeIo(bundleRootA);
const checkClean = rescueMain(["--check"], io2.io);
ok(checkClean === 0 && io2.lines.some((line) => line.includes("校验通过")),
	`B1-03: 完好包 --check exit 0（${checkClean}；${io2.lines.find((line) => line.includes("校验通过")) ?? ""}）`);
const pkgCopyA = join(bundleRootA, "files", "package.json");
const originalPkgBytes = readFileSync(pkgCopyA);
writeFileSync(pkgCopyA, Buffer.concat([originalPkgBytes, Buffer.from(" ")]), "utf8");
const io2b = makeIo(bundleRootA);
const checkBad = rescueMain(["--check"], io2b.io);
ok(checkBad === 1 && io2b.lines.some((line) => line.includes("失败") && line.includes("package.json")),
	`B1-03: 改 1 字节后 --check exit 1 且指明文件（exit=${checkBad}）`);
writeFileSync(pkgCopyA, originalPkgBytes);
// dry-run 目标：已存在且内容不同；前后哈希必须一致
const targetA = join(makeScratch("pm-b1-target-"), "目标 目录");
mkdirSync(targetA, { recursive: true });
writeFileSync(join(targetA, "package.json"), "{\"name\":\"old\"}\n", "utf8");
const targetBefore = dirSnapshot(targetA);
const io2c = makeIo(bundleRootA);
const dryRun = rescueMain(["--restore", "--target", targetA, "--dry-run"], io2c.io);
ok(dryRun === 0 && io2c.lines.some((line) => line.includes("[将恢复] package.json")),
	`B1-04: dry-run exit 0 并列出将恢复文件（exit=${dryRun}）`);
ok(dirSnapshot(targetA) === targetBefore && !existsSync(join(targetA, "cordis.patch.yml")),
	"B1-04: dry-run 前后目标目录哈希不变（没有写任何文件）");
const missingTarget = join(makeScratch("pm-b1-missing-"), "never-created");
rescueMain(["--restore", "--target", missingTarget, "--dry-run"], makeIo(bundleRootA).io);
ok(!existsSync(missingTarget), "B1-04: dry-run 不会创建尚不存在的目标目录");

// ================================================================ 组 3：--apply 恢复 + 幂等
console.log("\n=== 组 3：--apply 恢复一致 + .pre-restore；重复 apply → noop（B1-05 / B1-06）===");
const io3 = makeIo(bundleRootA);
const applyCode = rescueMain(["--restore", "--target", targetA, "--apply"], io3.io);
const restoredAllMatch = manifestA.files.every((entry) => {
	const target = join(targetA, ...entry.rel.split("/"));
	return existsSync(target) && sha256(target) === entry.sha256;
});
ok(applyCode === 0 && restoredAllMatch,
	`B1-05: --apply exit 0，目标 profile 与 manifest 全部一致（exit=${applyCode}）`);
const preRestoreFiles = readdirSync(targetA).filter((name) => name.includes(".pre-restore-"));
ok(preRestoreFiles.length >= 1 && existsSync(join(targetA, preRestoreFiles[0])),
	`B1-05: 覆盖前留下 .pre-restore-<ts> 副本（${preRestoreFiles.join(", ")}）`);
const preRestoreCountBeforeReapply = readdirSync(targetA).filter((name) => name.includes(".pre-restore-")).length;
const io3b = makeIo(bundleRootA);
const reapplyCode = rescueMain(["--restore", "--target", targetA, "--apply"], io3b.io);
const preRestoreCountAfterReapply = readdirSync(targetA).filter((name) => name.includes(".pre-restore-")).length;
ok(reapplyCode === 0 && io3b.lines.some((line) => line.includes("noop")),
	`B1-06: 重复 --apply exit 0 且输出含 noop（exit=${reapplyCode}）`);
ok(preRestoreCountAfterReapply === preRestoreCountBeforeReapply,
	`B1-06: noop 路径不写盘、不新增 pre-restore 副本（${preRestoreCountBeforeReapply} → ${preRestoreCountAfterReapply}）`);

// ================================================================ 组 4：凭据 0 命中 / Node 语义 / 保留期
console.log("\n=== 组 4：包内无凭据；Node 版本语义；保留 10 份（B1-07 / B1-08）===");
ok(scanBytes(bundleRootA, "sk-") === 0, "B1-07: 备份包全部字节中 `sk-` 0 命中");
ok(scanBytes(bundleRootA, "API_KEY=") === 0, "B1-07: 备份包全部字节中 `API_KEY=` 0 命中");
ok(scanBytes(bundleRootA, ".credentials") === 0, "B1-07: 备份包全部字节中 `.credentials` 0 命中");
const ioOld = makeIo(bundleRootA, { nodeVersion: "18.19.0" });
const oldCode = rescueMain(["--list"], ioOld.io);
const oldText = ioOld.lines.join("\n");
ok(oldCode === 2 && oldText.includes("Node ≥20") && oldText.includes("手动复制"),
	`B1-08: Node 18 → exit 2 + 「请用 Node ≥20」+ 手动复制说明（exit=${oldCode}）`);
const io20 = makeIo(bundleRootA, { nodeVersion: "20.11.1" });
const node20Code = rescueMain(["--list"], io20.io);
ok(node20Code === 0 && io20.lines.some((line) => line.includes("恢复提示")),
	`B1-08: Node 20 语义下 --list 可跑（exit=${node20Code}）`);
const usageNoTarget = makeIo(bundleRootA);
ok(rescueMain(["--restore"], usageNoTarget.io) === 2 && rescueMain(["--bogus"], makeIo(bundleRootA).io) === 2 && rescueMain(["--help"], makeIo(bundleRootA).io) === 0,
	"B1-08: 用法错误 exit 2（缺 --target / 未知参数），--help exit 0");
// 保留期：独立 profile 连续 11 次成功备份 → 只留 10 份，最旧的被清理
const profileRetention = join(makeScratch("pm-b1-retention-"), "profile");
makeProfile(profileRetention);
const retentionBundles = [];
for (let index = 0; index < 11; index += 1) {
	const result = createBackupBundle({ profileDir: profileRetention, packageNames: [`fixture-${index}`], now: new Date(Date.UTC(2026, 11, 5, 10, 0, index)) });
	retentionBundles.push(result);
}
const keptDirs = readdirSync(join(profileRetention, ".plugin-manager", "backups")).filter((name) => /^\d{8}-\d{6}-/.test(name));
ok(retentionBundles.every((result) => result.ok === true) && keptDirs.length === BACKUP_KEEP_BUNDLES && !existsSync(retentionBundles[0].bundlePath),
	`B1-06/§3.4.4: 成功备份 11 次后只保留 ${BACKUP_KEEP_BUNDLES} 份，最旧一份被清理（实测 ${keptDirs.length} 份）`);
const listed = listBackupBundles(profileRetention);
ok(listed.length === BACKUP_KEEP_BUNDLES && listed[0].id >= listed[listed.length - 1].id,
	`§3.4.4: listBackupBundles 只读列出 ${listed.length} 份（新→旧）`);

// ================================================================ 组 5：Windows 路径 + best-effort
console.log("\n=== 组 5：路径含空格/中文；注入失败不抛（B1-09）===");
const profileC = join(makeScratch("pm b1 备份 空格 "), "profile 目录 中文");
makeProfile(profileC);
const bundleC = createBackupBundle({ profileDir: profileC, packageNames: ["dsh-fixture-a"], now: fixedNow });
const targetC = join(makeScratch("pm b1 目标 空格 "), "目标 目录 中文");
const ioC = makeIo(bundleC.bundlePath ?? "");
const applyC = rescueMain(["--restore", "--target", targetC, "--apply"], ioC.io);
ok(bundleC.ok === true && applyC === 0 && sha256(join(targetC, "package.json")) === sha256(join(profileC, "package.json")),
	`B1-09: 路径含空格/中文时备份与恢复均可用（apply exit=${applyC}）`);
const ioC2 = makeIo(bundleC.bundlePath ?? "");
ok(rescueMain(["--check"], ioC2.io) === 0, "B1-09: 中文路径下 --check 同样可用");
// best-effort：注入 mkdirSync 失败（模拟沙箱拒绝）→ 返回 ok:false，不抛
let threw = null;
let failedResult = null;
try {
	failedResult = createBackupBundle({
		profileDir: profileC,
		packageNames: ["dsh-fixture-a"],
		now: fixedNow,
		fsx: { mkdirSync: () => { throw new Error("沙箱拒绝写入"); } }
	});
} catch (error) {
	threw = error;
}
ok(threw === null && failedResult?.ok === false && failedResult?.bundlePath === null && /沙箱拒绝写入/.test(failedResult?.message ?? ""),
	`B1-10 前置（best-effort）: 文件系统失败只返回 ok:false 不抛（${failedResult?.message}）`);
const emptyProfile = join(makeScratch("pm-b1-empty-"), "profile");
mkdirSync(emptyProfile, { recursive: true });
const emptyResult = createBackupBundle({ profileDir: emptyProfile, now: fixedNow });
ok(emptyResult.ok === false && /白名单/.test(emptyResult.message),
	`§3.4.4: 白名单文件一个都没有时明确失败、不生成半截包（${emptyResult.message}）`);

// ================================================================ 收尾
for (const dir of scratchDirs.reverse()) {
	try {
		rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	} catch {
		/* 临时目录清理失败不影响断言结论 */
	}
}
if (failures.length > 0) {
	console.error(`BACKUP BUNDLE TEST FAILED (${failures.length}):\n - ` + failures.join("\n - "));
	process.exit(1);
}
console.log("\nALL BACKUP BUNDLE TESTS PASSED");
