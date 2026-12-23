#!/usr/bin/env node
/**
 * test-fix-g3-rescue-whitelist.mjs — C-08（恢复路径白名单）回归测试（离线，只写临时目录）。
 *
 * 覆盖：
 *   1. safeRestoreRel / RESTORE_WHITELIST 与 lib/backup-bundle.mjs 的 BACKUP_FILES 同值，且拒绝
 *      白名单外路径、`..`、绝对路径、盘符、多级路径；
 *   2. 篡改 bundle 的 manifest：追加白名单外文件（如 `extra.txt`、`node_modules/x.js`、`.credentials.yaml`）
 *      或越界路径（`../outside.txt`、`package.json/../../evil.txt`）→
 *      --restore --dry-run / --apply / --check 全部 exit 1；目标目录与外部哨兵零写入；
 *   3. 对照：纯净白名单 manifest 的 --restore --apply 仍能恢复（不误伤正常路径）。
 *
 * 用法：node test/test-fix-g3-rescue-whitelist.mjs（exit 0 = 全绿）
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { main as rescueMain, RESTORE_WHITELIST, RESCUE_SCHEMA, safeRestoreRel } from "../assets/rescue.mjs";
import { BACKUP_FILES } from "../lib/backup-bundle.mjs";

// ---------------------------------------------------------------- 极简断言框架

let checks = 0;
const failures = [];
const tmpRoots = [];

function check(name, fn) {
	checks++;
	try {
		const detail = fn() ?? "";
		console.log(`ok   ${name}${detail ? ` — ${detail}` : ""}`);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		failures.push(`${name} — ${message}`);
		console.error(`FAIL: ${name} — ${message}`);
	}
}

const assert = (cond, label) => {
	if (!cond) throw new Error(label);
};
const eq = (actual, expected, label) => {
	const a = JSON.stringify(actual);
	const b = JSON.stringify(expected);
	if (a !== b) throw new Error(`${label}：期望 ${b}，实际 ${a}`);
};
const sha256Hex = (buffer) => createHash("sha256").update(buffer).digest("hex");

function scratch(prefix) {
	const dir = mkdtempSync(join(tmpdir(), `drydock-g3-rescue-${prefix}-`));
	tmpRoots.push(dir);
	return dir;
}

// ---------------------------------------------------------------- 夹具

const WHITELIST_FILES = {
	"package.json": '{\n  "name": "web",\n  "dsh": { "profile": { "bundles": [] } }\n}\n',
	"cordis.patch.yml": "plugins:\n  - one\n  - two\n",
	"pnpm-lock.yaml": 'lockfileVersion: "9.0"\n',
	"pnpm-workspace.yaml": "packages:\n  - .\n",
	"plugin-manager.json": '{\n  "schema": 2,\n  "plugins": {}\n}\n'
};

/** 建一个合法备份包：files/ 下白名单文件 + manifest.json（sha256 自洽）。 */
function makeBundle({ entries = null, extraFiles = {} } = {}) {
	const root = scratch("bundle");
	const bundleDir = join(root, "bundle");
	mkdirSync(join(bundleDir, "files"), { recursive: true });
	const files = [];
	for (const [rel, text] of Object.entries(WHITELIST_FILES)) {
		if (Array.isArray(entries) && !entries.some((entry) => entry.rel === rel)) continue;
		writeFileSync(join(bundleDir, "files", rel), text, "utf8");
		files.push({ rel, sha256: sha256Hex(Buffer.from(text, "utf8")), bytes: Buffer.byteLength(text, "utf8") });
	}
	for (const [rel, text] of Object.entries(extraFiles)) {
		const file = join(bundleDir, "files", ...rel.split("/"));
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, text, "utf8");
		files.push({ rel, sha256: sha256Hex(Buffer.from(text, "utf8")), bytes: Buffer.byteLength(text, "utf8") });
	}
	const manifest = {
		schema: RESCUE_SCHEMA,
		id: "bundle-g3-test",
		kind: "manual",
		createdAt: "2026-12-05T10:22:31.000Z",
		engine: { form: "source", kernelVersion: "1.2.5" },
		files: Array.isArray(entries) ? entries : files,
		restoreHint: "node rescue/rescue.mjs --restore --target <profileDir> --dry-run"
	};
	writeFileSync(join(bundleDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
	return { root, bundleDir, files };
}

/** 调用 rescue 的 main，收集输出。 */
function runRescue(argv, bundleDir) {
	const out = [];
	const err = [];
	const code = rescueMain(argv, {
		bundleDir,
		out: (line) => out.push(String(line)),
		err: (line) => err.push(String(line)),
		now: () => new Date("2026-12-05T10:22:31.000Z")
	});
	return { code, out, err, text: `${out.join("\n")}\n${err.join("\n")}` };
}

const listFiles = (dir) => {
	const out = [];
	if (!existsSync(dir)) return out;
	const walk = (base, rel) => {
		for (const name of readdirSyncSafe(base)) {
			const entry = `${rel === "" ? "" : `${rel}/`}${name}`;
			const full = join(base, name);
			if (existsSync(full) && statIsDir(full)) walk(full, entry);
			else out.push(entry);
		}
	};
	walk(dir, "");
	return out.sort();
};
const readdirSyncSafe = (dir) => readdirSync(dir, { withFileTypes: true }).filter((entry) => !entry.name.startsWith(".")).map((entry) => entry.name);
const statIsDir = (file) => statSync(file).isDirectory();

// ---------------------------------------------------------------- 1 · 白名单单元

console.log("── 1 · RESTORE_WHITELIST 与 safeRestoreRel ─────────────────────────────");

check("RESTORE_WHITELIST 与 lib/backup-bundle.mjs 的 BACKUP_FILES 同值（硬编码同步）", () => {
	eq([...RESTORE_WHITELIST], [...BACKUP_FILES], "两份白名单必须一致");
	eq(RESTORE_WHITELIST.length, 5, "5 个文件");
});

check("safeRestoreRel 接受白名单 5 个文件（含反斜杠写法归一到 /）", () => {
	for (const rel of RESTORE_WHITELIST) {
		eq(safeRestoreRel(rel), rel, `应接受 ${rel}`);
	}
	eq(safeRestoreRel("package.json"), "package.json", "普通路径");
	eq(safeRestoreRel("cordis\\patch.yml"), null, "反斜杠归一后不是白名单 → 拒绝");
});

check("safeRestoreRel 拒绝白名单外 / 越界 / 绝对 / 盘符 / 多级路径", () => {
	for (const bad of [
		"extra.txt",
		"README.md",
		"node_modules/dep/index.js",
		".credentials.yaml",
		".env",
		"sessions/s1.json",
		"package.json.bak",
		"plugin-manager.json/../package.json",
		"package.json/../../evil.txt",
		"../package.json",
		"../../outside.txt",
		"/etc/passwd",
		"C:\\evil.txt",
		"C:package.json",
		"files/package.json",
		"package.json/",
		"",
		null,
		undefined,
		123
	]) {
		eq(safeRestoreRel(bad), null, `应拒绝 ${JSON.stringify(bad)}`);
	}
});

// ---------------------------------------------------------------- 2 · 篡改 bundle 被拒

console.log("\n── 2 · 篡改 bundle（白名单外/越界路径）→ 拒绝恢复 ─────────────────────");

check("manifest 追加白名单外文件 extra.txt → dry-run/apply/check 全 exit 1、目标与哨兵零写入", () => {
	const bundle = makeBundle({ extraFiles: { "extra.txt": "evil\n" } });
	const root = scratch("target");
	const target = join(root, "profile");
	const sentinel = join(root, "outside-sentinel.txt");
	writeFileSync(sentinel, "SENTINEL-DO-NOT-TOUCH\n", "utf8");
	writeFileSync(join(root, "existing.txt"), "KEEP\n", "utf8");

	const dry = runRescue(["--restore", "--target", target, "--dry-run"], bundle.bundleDir);
	eq(dry.code, 1, "dry-run exit 1");
	assert(dry.text.includes("白名单"), `输出应点明白名单，实际：${dry.text}`);
	eq(existsSync(target), false, "dry-run 不得创建目标目录");

	const apply = runRescue(["--restore", "--target", target, "--apply"], bundle.bundleDir);
	eq(apply.code, 1, "apply exit 1");
	assert(apply.text.includes("白名单"), `输出应点明白名单，实际：${apply.text}`);
	eq(existsSync(target), false, "apply 不得创建/写入目标目录");
	assert(existsSync(join(root, "existing.txt")), "同目录兄弟文件不得被删");
	eq(readFileSync(join(root, "existing.txt"), "utf8"), "KEEP\n", "同目录兄弟文件内容不变");
	assert(existsSync(sentinel), "外部哨兵不得被删");
	eq(readFileSync(sentinel, "utf8"), "SENTINEL-DO-NOT-TOUCH\n", "外部哨兵内容不变");

	const checkResult = runRescue(["--check"], bundle.bundleDir);
	eq(checkResult.code, 1, "--check exit 1（manifest 白名单门禁）");
	assert(checkResult.text.includes("白名单"), "--check 应点明白名单");
});

check("manifest 含 node_modules / .credentials / sessions 路径 → exit 1、不写入", () => {
	for (const rel of ["node_modules/dep/index.js", ".credentials.yaml", "sessions/s1.json"]) {
		const bundle = makeBundle({ entries: [{ rel, sha256: "0".repeat(64), bytes: 1 }] });
		const target = join(scratch("target"), "profile");
		const result = runRescue(["--restore", "--target", target, "--apply"], bundle.bundleDir);
		eq(result.code, 1, `${rel} 应 exit 1`);
		eq(existsSync(target), false, `${rel}：目标目录不得创建`);
	}
});

check("manifest 含越界路径 ../outside.txt / package.json/../../evil.txt / 盘符 → exit 1，外部文件不动", () => {
	for (const rel of ["../outside.txt", "../../outside.txt", "package.json/../../evil.txt", "C:\\evil.txt", "/etc/passwd"]) {
		const bundle = makeBundle({ entries: [{ rel, sha256: "0".repeat(64), bytes: 1 }] });
		const root = scratch("target");
		const target = join(root, "profile");
		const sentinel = join(root, "outside.txt");
		writeFileSync(sentinel, "OUTSIDE\n", "utf8");
		const result = runRescue(["--restore", "--target", target, "--apply"], bundle.bundleDir);
		eq(result.code, 1, `${rel} 应 exit 1`);
		eq(existsSync(target), false, `${rel}：目标目录不得创建`);
		assert(existsSync(sentinel), `${rel}：外部文件不得被删`);
		eq(readFileSync(sentinel, "utf8"), "OUTSIDE\n", `${rel}：外部文件内容不变`);
	}
});

check("篡改 bundle 把白名单文件内容改成非白名单目标路径（manifest rel=evil.txt 且 files/evil.txt 存在）→ 拒", () => {
	const bundle = makeBundle();
	const manifestPath = join(bundle.bundleDir, "manifest.json");
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	const evilText = "plugins:\n  - evil\n";
	const evilRel = "evil.txt";
	writeFileSync(join(bundle.bundleDir, "files", evilRel), evilText, "utf8");
	manifest.files.push({ rel: evilRel, sha256: sha256Hex(Buffer.from(evilText, "utf8")), bytes: Buffer.byteLength(evilText, "utf8") });
	writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

	const root = scratch("target");
	const target = join(root, "profile");
	mkdirSync(target, { recursive: true });
	const result = runRescue(["--restore", "--target", target, "--apply"], bundle.bundleDir);
	eq(result.code, 1, "exit 1");
	eq(listFiles(target), [], "目标目录不得写入任何文件（连白名单文件也不写——整包拒绝）");
	assert(!existsSync(join(target, "evil.txt")), "evil.txt 不得写入");
});

// ---------------------------------------------------------------- 3 · 正常白名单包仍可恢复

console.log("\n── 3 · 对照：纯净白名单 manifest 仍可恢复 ─────────────────────────────");

check("合法备份包 --restore --dry-run 0 且 --apply 0、5 个白名单文件全部恢复", () => {
	const bundle = makeBundle();
	const target = join(scratch("target"), "profile");
	const dry = runRescue(["--restore", "--target", target, "--dry-run"], bundle.bundleDir);
	eq(dry.code, 0, `dry-run exit 0；输出：${dry.text}`);
	assert(dry.text.includes("将恢复 5 个"), `应列出 5 个将恢复文件：${dry.text}`);

	const apply = runRescue(["--restore", "--target", target, "--apply"], bundle.bundleDir);
	eq(apply.code, 0, `apply exit 0；输出：${apply.text}`);
	for (const [rel, text] of Object.entries(WHITELIST_FILES)) {
		assert(existsSync(join(target, rel)), `${rel} 应被恢复`);
		eq(readFileSync(join(target, rel), "utf8"), text, `${rel} 内容应与备份一致`);
	}
	eq(listFiles(target).length, 5, "目标目录只有 5 个白名单文件");
});

// ---------------------------------------------------------------- 收尾

for (const root of tmpRoots) {
	try {
		rmSync(root, { recursive: true, force: true });
	} catch {
		/* 清理失败不影响结论 */
	}
}

console.log(`\nchecks=${checks} failures=${failures.length}`);
if (failures.length > 0) {
	for (const failure of failures) console.error(`FAILED: ${failure}`);
	process.exit(1);
}
console.log("RESULT: PASS");
