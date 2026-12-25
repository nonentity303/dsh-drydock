// test-profile-snapshot.mjs —— 1.2.0 E5：profile 级最小快照（只 4 文件 / 去重 / 保留 20 / fail-open）
// 用法：node test/test-profile-snapshot.mjs
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	PROFILE_SNAPSHOT_SCHEMA,
	SNAPSHOT_FILES,
	SNAPSHOT_KEEP,
	SNAPSHOTS_REL,
	digestOfProfile,
	listProfileSnapshots,
	restoreProfileFromSnapshot,
	snapshotProfile
} from "../lib/profile-snapshot.mjs";
import { setBundleEnabled } from "../bin/open-boot.mjs";

const TMP_BASE = (() => { try { return realpathSync.native(tmpdir()); } catch { return tmpdir(); } })();
const root = mkdtempSync(join(TMP_BASE, "drydock-profile-snapshot-"));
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
function makeProfile(name) {
	const dir = join(root, name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "demo", version: "1.2.0", dsh: { profile: { bundles: ["@deepseek-ai/dsh-base"] } } }, null, 2) + "\n");
	writeFileSync(join(dir, "cordis.patch.yml"), "- id: drydock\n  name: drydock\n");
	writeFileSync(join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
	writeFileSync(join(dir, "plugin-manager.json"), JSON.stringify({ schema: "drydock-sidecar/1" }) + "\n");
	// 不应进快照的东西
	writeFileSync(join(dir, ".credentials.yaml"), "apiKey: sk-should-not-be-copied\n");
	writeFileSync(join(dir, "package.json.rescue-bak-20261207"), "{}\n");
	mkdirSync(join(dir, "node_modules", "foo"), { recursive: true });
	writeFileSync(join(dir, "node_modules", "foo", "index.js"), "x\n");
	writeFileSync(join(dir, ".env"), "SECRET=1\n");
	return dir;
}
function hashDirExceptSnapshots(dir) {
	const hash = createHash("sha256");
	const walk = (current) => {
		for (const name of readdirSync(current).sort()) {
			if (name === ".plugin-manager") continue;
			const full = join(current, name);
			const stat = statSync(full);
			if (stat.isDirectory()) walk(full);
			else { hash.update(full.slice(dir.length)); hash.update(readFileSync(full)); }
		}
	};
	walk(dir);
	return hash.digest("hex");
}

try {
	check("E5-01 首次快照：只拷 4 个白名单文件 + manifest（schema/digest）", () => {
		const dir = makeProfile("p1");
		const result = snapshotProfile({ profileDir: dir, now: () => Date.parse("2026-12-07T12:00:00Z") });
		assert(result.ok === true && result.created === true, `应创建，实得 ${JSON.stringify(result)}`);
		assert(SNAPSHOT_FILES.every((rel) => existsSync(join(result.snapshotPath, rel))), "4 个白名单文件都应在快照里");
		const manifest = JSON.parse(readFileSync(join(result.snapshotPath, "manifest.json"), "utf8"));
		assert(manifest.schema === PROFILE_SNAPSHOT_SCHEMA, `schema 应为 ${PROFILE_SNAPSHOT_SCHEMA}`);
		assert(manifest.digest === digestOfProfile(dir), "manifest.digest 应等于当前 profile 摘要");
		assert(manifest.files.length === 4, `manifest.files 应为 4，实得 ${manifest.files.length}`);
		return `${manifest.name}（${manifest.files.length} 文件）`;
	});

	check("E5-02 凭据 / node_modules / .env / .rescue-bak 不进快照", () => {
		const dir = makeProfile("p2");
		const result = snapshotProfile({ profileDir: dir });
		const names = readdirSync(result.snapshotPath);
		assert(!names.includes(".credentials.yaml"), "不得拷 .credentials.yaml");
		assert(!names.includes(".env"), "不得拷 .env");
		assert(!names.some((name) => name.includes("rescue-bak")), "不得拷 .rescue-bak-*");
		assert(!names.includes("node_modules"), "不得拷 node_modules");
		const text = readdirSync(result.snapshotPath).map((name) => String(readFileSync(join(result.snapshotPath, name)))).join("\n");
		assert(!text.includes("sk-should-not-be-copied"), "快照里不得出现凭据值");
		return "0 敏感字节";
	});

	check("E5-03 同一内容重复调用 → created:false（不刷配额）", () => {
		const dir = makeProfile("p3");
		const first = snapshotProfile({ profileDir: dir, now: () => 1000 });
		const second = snapshotProfile({ profileDir: dir, now: () => 2000 });
		assert(first.created === true, "第一次应创建");
		assert(second.created === false && second.ok === true, `第二次应跳过，实得 ${JSON.stringify(second)}`);
		assert(listProfileSnapshots({ profileDir: dir }).length === 1, "快照数应仍为 1");
		return second.message;
	});

	check("E5-04 内容变化 → 新建；连续 3 次启停不产生重复快照", () => {
		const dir = makeProfile("p4");
		const a = snapshotProfile({ profileDir: dir });
		// 模拟「启停」：patch 内容变化 → 快照；再变回 → 内容又不同（不是去重目标）
		writeFileSync(join(dir, "cordis.patch.yml"), "- id: drydock\n  name: drydock\n  disabled: true\n");
		const b = snapshotProfile({ profileDir: dir });
		const c = snapshotProfile({ profileDir: dir });
		assert(a.created && b.created, "两次内容变化都应创建");
		assert(c.created === false, "同内容再调应跳过");
		assert(listProfileSnapshots({ profileDir: dir }).length === 2, "快照数应为 2");
		return "2 份（第 3 次跳过）";
	});

	check("E5-05 保留 20 份：第 21 次创建后最旧一份被清理", () => {
		const dir = makeProfile("p5");
		for (let i = 0; i < 25; i += 1) {
			writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "demo", version: `1.2.${i}` }) + "\n");
			const result = snapshotProfile({ profileDir: dir });
			assert(result.ok, `第 ${i + 1} 次快照应成功：${result.message}`);
		}
		const list = listProfileSnapshots({ profileDir: dir });
		assert(list.length === SNAPSHOT_KEEP, `应保留 ${SNAPSHOT_KEEP} 份，实得 ${list.length}`);
		return `保留 ${list.length} 份`;
	});

	check("E5-06 快照不改变 profile 的非 .plugin-manager 字节", () => {
		const dir = makeProfile("p6");
		const before = hashDirExceptSnapshots(dir);
		snapshotProfile({ profileDir: dir });
		assert(hashDirExceptSnapshots(dir) === before, "快照不得改 profile 配置文件");
		return "0 变化";
	});

	check("E5-07 目录结构与 listProfileSnapshots 排序", () => {
		const dir = makeProfile("p7");
		snapshotProfile({ profileDir: dir, now: () => Date.parse("2026-12-07T12:00:00Z") });
		writeFileSync(join(dir, "package.json"), "{}\n");
		snapshotProfile({ profileDir: dir, now: () => Date.parse("2026-12-07T12:00:01Z") });
		const list = listProfileSnapshots({ profileDir: dir });
		assert(list.length === 2, "应有 2 份");
		assert(list[0].name < list[1].name, "应按目录名（时间）排序");
		assert(existsSync(join(dir, SNAPSHOTS_REL, list[0].name, "manifest.json")), "路径应在 .plugin-manager/snapshots 下");
		return list.map((item) => item.name).join(" < ");
	});

	check("E5-08 缺文件（只有 package.json）也能快照；文件清单如实", () => {
		const dir = join(root, "p8");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "package.json"), "{}\n");
		const result = snapshotProfile({ profileDir: dir });
		assert(result.ok && result.files.length === 1 && result.files[0] === "package.json", `应只快照 package.json，实得 ${JSON.stringify(result.files)}`);
		return "1 文件";
	});

	check("E5-09 fail-open：读取抛错只返回 ok:false，不向上抛", () => {
		const dir = makeProfile("p9");
		const fsx = {
			existsSync: () => true,
			readFileSync: () => { throw new Error("EACCES"); },
			readdirSync: () => [],
			statSync: () => ({ size: 0 }),
			mkdirSync: () => {},
			writeFileSync: () => {},
			renameSync: () => {},
			rmSync: () => {}
		};
		const result = snapshotProfile({ profileDir: dir, fsx });
		assert(result.ok === false && /EACCES/.test(result.message), `应 fail-open，实得 ${JSON.stringify(result)}`);
		return result.message;
	});

	check("E5-10 从快照逐字节还原 4 文件", () => {
		const dir = makeProfile("p10");
		const result = snapshotProfile({ profileDir: dir });
		writeFileSync(join(dir, "package.json"), "{ broken: true }\n");
		writeFileSync(join(dir, "cordis.patch.yml"), "broken\n");
		const restored = restoreProfileFromSnapshot({ profileDir: dir, snapshotPath: result.snapshotPath });
		assert(restored.restored.length === 4, `应还原 4 文件，实得 ${restored.restored.length}`);
		assert(digestOfProfile(dir) === result.digest, "还原后摘要应与快照摘要一致");
		return `${restored.restored.length} 文件`;
	});

	check("E5-11 3081 兜底页 setBundleEnabled 写前确实留快照（同配置重复启停不新增）", () => {
		// 1.3.1：3081 写入口按 INI 策略判形态，临时 profile 需为 <home>/profiles/web。
		const dir = join(root, "p11-home", "profiles", "web");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "package.json"), JSON.stringify({
			name: "demo",
			dependencies: { "some-plugin": "1.0.0" },
			dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "some-plugin"] } }
		}, null, 2) + "\n");
		writeFileSync(join(dir, "cordis.patch.yml"), "[]\n");
		const first = setBundleEnabled(dir, "some-plugin", false);
		assert(first.ok === true && first.changed === true, `禁用应成功：${JSON.stringify(first)}`);
		const snapshots = () => listProfileSnapshots({ profileDir: dir }).length;
		assert(snapshots() === 1, `写前应留 1 份快照，实得 ${snapshots()}`);
		// 再启用 → 内容变了，再留一份；再禁用 → 又变，再留一份
		assert(setBundleEnabled(dir, "some-plugin", true).ok === true, "启用应成功");
		assert(setBundleEnabled(dir, "some-plugin", false).ok === true, "再禁用应成功");
		assert(snapshots() === 3, `三次内容变化应 3 份，实得 ${snapshots()}`);
		// 状态相同直接返回（不再留快照）
		const noop = setBundleEnabled(dir, "some-plugin", false);
		assert(noop.ok === true && noop.changed === false, "同状态应 changed:false");
		assert(snapshots() === 3, `noop 不应新增快照，实得 ${snapshots()}`);
		return "1→3→3";
	});
} finally {
	try { rmSync(root, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
}

console.log(`\n${failed === 0 ? "全部通过" : "测试失败"}：${total - failed}/${total} 项通过`);
process.exit(failed === 0 ? 0 : 1);
