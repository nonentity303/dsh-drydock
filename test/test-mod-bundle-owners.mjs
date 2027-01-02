#!/usr/bin/env node
/**
 * test-mod-bundle-owners.mjs — 1.3.2：mod 卡片「按用户安装 bundle 归属」的**宿主层**回归护栏。
 *
 * 与 test-mod-cards.mjs（纯函数夹具）不同：这里用真实 PluginManagerPro + 临时 profile
 * （package.json / node_modules/<bundle>/package.json / cordis.patch.yml / loader entries），
 * 只让 host 自己投影 origin / managed / section / bundleName，再喂给客户端卡片聚合。
 *
 * 钉住的契约：
 *   ① 归属只认 `dependencies ∩ dsh.profile.bundles`；缺失任一边、嵌套 insert、before/after 行都不认；
 *   ② bundle patch 的路径只能落在 bundle 目录内（../、绝对路径、符号链接越界都拒绝）；
 *   ③ 缓存签名包含 patch 文件自身的 mtime+size —— 原地改 patch（package.json 不变）也失效；
 *   ④ snapshot() / list() / project(entry) 的 bundleName 同源；origin / managed / section 仍按真实
 *      profile 依赖计算（子包 origin=builtin、managed=false 不变）；
 *   ⑤ 客户端：bundle 卡按 bundleName 聚合（不同 packageName 的子包同一张卡），主条目 = 主包本身，
 *      originCounts 按卡计；originFilter / 搜索 / 仅可更新不把卡挪区、不丢子条目；
 *   ⑥ 仅可更新裁剪后主包不在可见子集时，bundle 卡的 primary / section / 来源仍取 canonical 主包
 *      （否则只剩一个命中子包时卡会改叫子包、被挪到 builtin 区、originFilter=user 时消失）；
 *   ⑦ 同 id 同 name 命中多个 bundle → 不猜（null）；单 bundle 内重复声明仍可归属。
 *
 * 用法: node test/test-mod-bundle-owners.mjs
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { PluginManagerPro } from "../lib/index.js";
import {
	bundleOwnerRowsFromDirectory,
	bundlePatchPaths,
	insertRowsFromBundlePatch,
	ownerBundleOfEntry,
	resolveBundlePatchFile
} from "../lib/bundle-owner-rows.mjs";
import { buildModSections, groupModCards } from "../src/mod-cards.mjs";

const TMP = realpathSync.native(tmpdir());
const BASE = mkdtempSync(join(TMP, "drydock-bundle-owners-"));
after(() => rmSync(BASE, { recursive: true, force: true }));

const TAG = `${process.pid.toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const pkg = (label) => `drydock-bo-${TAG}-${label}`;

// ── 夹具小工具（全部只写 BASE 下的临时 profile）──────────────────────────────
function writeJson(file, value) {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}
function pkgDir(profileDir, name) {
	return join(profileDir, "node_modules", ...name.split("/"));
}
function installPackage(profileDir, name, manifest = {}) {
	writeJson(join(pkgDir(profileDir, name), "package.json"), { name, version: "1.0.0", ...manifest });
}
/** 生成一个顶层为数组、含 `insert` 行的 bundle patch 文本。 */
function insertPatch(rows) {
	return ["- insert:", ...rows.flatMap((row) => [`    - id: ${JSON.stringify(row.id)}`, `      name: ${JSON.stringify(row.name)}`])].join("\n") + "\n";
}
function addBundle(profileDir, name, rows, { patch = "./cordis.patch.yml", version = "1.0.0" } = {}) {
	installPackage(profileDir, name, { version, dsh: { bundle: { patch } } });
	if (typeof patch === "string") writeFileSync(join(pkgDir(profileDir, name), patch), insertPatch(rows), "utf8");
}
function makeProfile(tag, manifest) {
	const dir = join(BASE, "profiles", tag);
	mkdirSync(dir, { recursive: true });
	writeJson(join(dir, "package.json"), manifest);
	return dir;
}
function loaderEntry(entryId, configId, moduleName) {
	return { id: entryId, options: { id: configId, name: moduleName }, fiber: { state: 2 }, disabled: false };
}
function makeCtx(profileDir, entries) {
	return {
		loader: {
			ctx: { baseUrl: pathToFileURL(join(profileDir, "package.json")).href.replace(/package\.json$/, "") },
			entries: () => entries,
			resolve: (id) => entries.find((entry) => entry.id === id)
		},
		on: () => {},
		inject: () => {},
		logger: { info: () => {} },
		reflect: { provide: () => {} }
	};
}
function makeSvc(profileDir, entries) {
	return new PluginManagerPro(makeCtx(profileDir, entries), { protectedEntries: [], settleTimeoutMs: 40, preheat: false });
}
const byEntryId = (snapshot) => new Map(snapshot.entries.map((entry) => [entry.entryId, entry]));
const bName = (value) => value ?? null;

// ── ① 纯函数：顶层 insert 解析 / name 校验 / 路径安全 / 歧义 ──────────────────
test("insertRowsFromBundlePatch：只收顶层 {id,name} 的 insert 行；嵌套 insert、before/after、坏 YAML、非法行忽略", () => {
	const text = [
		"- id: some-row",
		"  name: some-module",
		"  before:",
		"    - id: before-id",
		"      name: some-before",
		"  after:",
		"    - id: after-id",
		"      name: some-after",
		"- insert:",
		"    - id: main-id",
		"      name: probe-main",
		"    - id: has-config",
		"      name: probe-group",
		"      config:",
		"        insert:",
		"          - id: nested-id",
		"            name: probe-nested",
		"    - id: no-name",
		"    - name: no-id",
		"    - id: number-name",
		"      name: 42",
		"    - id: \"   \"",
		"      name: blank-id",
		"    - id: blank-name",
		"      name: \"   \""
	].join("\n");
	assert.deepEqual(insertRowsFromBundlePatch(text), [
		{ id: "main-id", name: "probe-main" },
		{ id: "has-config", name: "probe-group" }
	]);
	assert.deepEqual(insertRowsFromBundlePatch("- insert: [unterminated"), []);
	assert.deepEqual(insertRowsFromBundlePatch(""), []);
	assert.deepEqual(insertRowsFromBundlePatch("null"), []);
	assert.deepEqual(insertRowsFromBundlePatch("- insert:\n    - id: a\n      name: a\n"), [{ id: "a", name: "a" }]);
	assert.deepEqual(bundlePatchPaths({ dsh: { bundle: { patch: "./cordis.patch.yml" } } }), ["./cordis.patch.yml"]);
	assert.deepEqual(bundlePatchPaths({ dsh: { bundle: { patch: ["./a.yml", 3, " ", "./b.yml"] } } }), ["./a.yml", "./b.yml"]);
	assert.deepEqual(bundlePatchPaths({}), []);
});

test("路径安全：resolveBundlePatchFile 只放行 bundle 目录内的相对文件（拒绝 ..、绝对路径、符号链接越界）", () => {
	const root = join(BASE, "path-root");
	const dir = join(root, "pkg");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "cordis.patch.yml"), insertPatch([]), "utf8");
	writeFileSync(join(root, "outside.yml"), insertPatch([]), "utf8");
	assert.equal(resolveBundlePatchFile(dir, "./cordis.patch.yml"), resolve(dir, "cordis.patch.yml"));
	assert.equal(resolveBundlePatchFile(dir, "sub/../cordis.patch.yml"), resolve(dir, "cordis.patch.yml"), "目录内 .. 归一后仍在根内 → 放行");
	assert.equal(resolveBundlePatchFile(dir, "../outside.yml"), null);
	assert.equal(resolveBundlePatchFile(dir, "../../outside.yml"), null);
	assert.equal(resolveBundlePatchFile(dir, join(root, "outside.yml")), null, "绝对路径拒绝");
	assert.equal(resolveBundlePatchFile(dir, "missing.yml"), null, "不存在 → null");
	// 用注入的 realpath 模拟“文件在包目录内、但符号链接指向包外”
	const real = (p) => (p === resolve(dir) ? resolve(dir) : resolve(root, "outside.yml"));
	assert.equal(resolveBundlePatchFile(dir, "cordis.patch.yml", { realpathSync: real }), null);
	// 真符号链接（Windows 无权限时跳过）
	try {
		symlinkSync(join(root, "outside.yml"), join(dir, "link.yml"));
		assert.equal(resolveBundlePatchFile(dir, "link.yml"), null, "符号链接指向包外 → 拒绝");
	} catch (error) {
		if (error.code !== "EPERM" && error.code !== "EACCES") throw error;
	}
});

test("bundleOwnerRowsFromDirectory：只读包内 patch；包名不符不认；越界 patch 被跳过而合法 patch 仍生效", () => {
	const root = join(BASE, "rows-root");
	const dir = join(root, "node_modules", "owner-bundle");
	mkdirSync(dir, { recursive: true });
	writeJson(join(dir, "package.json"), {
		name: "owner-bundle",
		version: "1.0.0",
		dsh: { bundle: { patch: ["../../outside.yml", "./cordis.patch.yml"] } }
	});
	writeFileSync(join(dir, "cordis.patch.yml"), insertPatch([{ id: "in-id", name: "in-mod" }]), "utf8");
	writeFileSync(join(root, "outside.yml"), insertPatch([{ id: "leak-id", name: "leak-mod" }]), "utf8");
	assert.deepEqual(bundleOwnerRowsFromDirectory("owner-bundle", dir), [
		{ id: "in-id", name: "in-mod", bundleName: "owner-bundle" }
	]);
	// 清单 name 与所在目录不符（别名/错目录）→ 不认
	writeJson(join(dir, "package.json"), { name: "someone-else", dsh: { bundle: { patch: "./cordis.patch.yml" } } });
	assert.deepEqual(bundleOwnerRowsFromDirectory("owner-bundle", dir), []);
});

test("ownerBundleOfEntry：同 id 时先按 name 精确；同名同 id 跨 bundle 歧义 → null；单 bundle 内重复仍归属", () => {
	const rows = [
		{ id: "dup", name: "dup-mod", bundleName: "bundle-a" },
		{ id: "dup", name: "dup-mod", bundleName: "bundle-b" },
		{ id: "shared", name: "shared-a", bundleName: "bundle-a" },
		{ id: "shared", name: "shared-b", bundleName: "bundle-b" },
		{ id: "same", name: "same-mod", bundleName: "bundle-a" },
		{ id: "same", name: "same-mod", bundleName: "bundle-a" },
		{ id: "one", name: "one-mod", bundleName: "bundle-a" }
	];
	assert.equal(ownerBundleOfEntry(rows, { configId: "dup", moduleName: "dup-mod" }), null, "同名同 id 两个 bundle → 歧义不猜");
	assert.equal(ownerBundleOfEntry(rows, { configId: "shared", moduleName: "shared-b" }), "bundle-b", "name 精确匹配");
	assert.equal(ownerBundleOfEntry(rows, { configId: "shared", moduleName: "neither" }), null, "多 bundle 且 name 不匹配 → 不猜");
	assert.equal(ownerBundleOfEntry(rows, { configId: "same", moduleName: "same-mod" }), "bundle-a");
	assert.equal(ownerBundleOfEntry(rows, { configId: "one", moduleName: "other-name" }), "bundle-a", "同 id 仅一个 bundle → 按 id 归属");
	assert.equal(ownerBundleOfEntry(rows, { configId: "missing", moduleName: "x" }), null);
});

// ── ② 宿主层：归属口径（dependencies ∩ dsh.profile.bundles）与投影一致性 ──────
test("宿主层：只认 deps∩bundles 顶层 insert；snapshot/list/project 的 bundleName 一致，origin/managed 不漂移", () => {
	const BUNDLE = pkg("bundle");
	const FX = pkg("bundle-fx");
	const fullDescription = "壁纸引擎主包完整摘要：把 Windows 壁纸渲染到聊天背景，支持视频、静态壁纸、透明效果与性能节流；展开摘要后必须能读到这段超过八十字的完整说明，而不是停在宿主列表里带省略号的短简介。";
	const DIRECT = pkg("direct");
	const UNDECLARED = pkg("undeclared");
	const DECLARED_ONLY = pkg("declared-only");
	const NESTED = pkg("nested");
	const profileDir = makeProfile("main", {
		name: pkg("profile"),
		private: true,
		dependencies: { [BUNDLE]: "1.0.0", [DIRECT]: "1.0.0", [UNDECLARED]: "1.0.0" },
		dsh: { profile: { bundles: [BUNDLE, DECLARED_ONLY] } }
	});
	// 主 bundle：顶层 insert 两条（主包 + 异名子包），另有顶层 before 改行与嵌套 insert（都不算 bundle 组件）
	installPackage(profileDir, BUNDLE, { version: "1.5.6", description: fullDescription, dsh: { bundle: { patch: "./cordis.patch.yml" } } });
	writeFileSync(join(pkgDir(profileDir, BUNDLE), "cordis.patch.yml"), [
		"- id: unrelated-row",
		"  name: elsewhere",
		"  before:",
		"    - id: before-id",
		"      name: some-before",
		"- insert:",
		`    - id: main-id`,
		`      name: ${JSON.stringify(BUNDLE)}`,
		`    - id: fx-id`,
		`      name: ${JSON.stringify(FX)}`,
		"    - id: nested-parent",
		"      name: something",
		"      config:",
		"        insert:",
		"          - id: nested-id",
		`            name: ${JSON.stringify(NESTED)}`
	].join("\n") + "\n", "utf8");
	installPackage(profileDir, FX, { version: "2.0.0" });
	installPackage(profileDir, DIRECT);
	installPackage(profileDir, NESTED);
	addBundle(profileDir, UNDECLARED, [{ id: "undeclared-id", name: UNDECLARED }]); // deps 里但不在 bundles
	addBundle(profileDir, DECLARED_ONLY, [{ id: "declared-id", name: DECLARED_ONLY }]); // bundles 里但不在 deps

	const entries = [
		loaderEntry("e-main", "main-id", BUNDLE),
		loaderEntry("e-fx", "fx-id", FX),
		loaderEntry("e-direct", "direct-id", DIRECT),
		loaderEntry("e-undeclared", "undeclared-id", UNDECLARED),
		loaderEntry("e-declared", "declared-id", DECLARED_ONLY),
		loaderEntry("e-nested", "nested-id", NESTED)
	];
	const svc = makeSvc(profileDir, entries);
	const snapshot = svc.snapshot();
	const map = byEntryId(snapshot);

	assert.equal(map.get("e-main").bundleName, BUNDLE);
	assert.equal(map.get("e-fx").bundleName, BUNDLE, "异名子包按所属 bundle 归属");
	assert.equal(bName(map.get("e-nested")?.bundleName), null, "嵌套 insert 不是 bundle 顶层组件");
	assert.equal(bName(map.get("e-direct")?.bundleName), null, "普通依赖不属于任何 bundle");
	assert.equal(bName(map.get("e-undeclared")?.bundleName), null, "deps 里但未在 profile.bundles 声明 → 不认");
	assert.equal(bName(map.get("e-declared")?.bundleName), null, "bundles 里但不在 deps → 不认");

	// 安装/更新/启用语义仍按真实依赖：子包 origin=builtin, managed=false；主包 user/managed
	const fx = map.get("e-fx");
	assert.equal(fx.origin, "builtin");
	assert.equal(fx.section, "builtin");
	assert.equal(fx.managed, false);
	const main = map.get("e-main");
	assert.equal(main.origin, "user");
	assert.equal(main.section, "user");
	assert.equal(main.managed, true);
	assert.equal(main.bundleName, BUNDLE);
	assert.equal(main.description, `${fullDescription.slice(0, 80)}…`, "紧凑 description 仍是 80 字短简介 + 省略号");
	assert.equal(main.descriptionFull, fullDescription, "宿主同时投影不截断的 descriptionFull，展开摘要不再只能展开同一个短串");
	assert.equal(svc.project(entries[0]).descriptionFull, fullDescription, "project 入口同样带 descriptionFull");

	// project(entry) 走独立入口（不带 ownerRows 参数）→ 与 snapshot 一致；list() 同 snapshot
	assert.equal(svc.project(entries[1]).bundleName, BUNDLE);
	assert.equal(svc.project(entries[0]).bundleName, BUNDLE);
	assert.equal(bName(svc.project(entries[2]).bundleName), null);
	const listed = svc.list();
	assert.deepEqual(
		listed.entries.map((entry) => [entry.entryId, bName(entry.bundleName)]).sort(),
		snapshot.entries.map((entry) => [entry.entryId, bName(entry.bundleName)]).sort()
	);

	// 客户端：按 bundleName 聚合、主条目 = 主包（即便子条目排在前）、source/origin 仍按主包
	const cards = groupModCards(snapshot.entries);
	const bundleCard = cards.find((card) => card.key === BUNDLE);
	assert.ok(bundleCard !== undefined, "bundle 卡按 bundle 名存在");
	assert.equal(bundleCard.primary.entryId, "e-main");
	assert.equal(bundleCard.primary.packageName, BUNDLE);
	assert.equal(bundleCard.section, "user");
	assert.equal(bundleCard.total, 2);
	assert.equal(bundleCard.summary, fullDescription, "卡片摘要优先采用 descriptionFull（真实数据 >80 字）");
	assert.ok(bundleCard.summary.length > 80 && !bundleCard.summary.endsWith("…"), "卡片摘要不是宿主短简介");
	assert.deepEqual(bundleCard.entries.map((entry) => entry.entryId).sort(), ["e-fx", "e-main"]);
	assert.equal(cards.some((card) => card.key === FX), false, "子包不单独成卡");

	// originCounts（客户端按卡计，与 buildModSections 同一 groupModCards）
	let all = 0, user = 0, builtin = 0;
	for (const card of cards) {
		all += 1;
		if (card.primary?.origin === "user") user += 1; else builtin += 1;
	}
	assert.deepEqual({ all, user, builtin }, { all: 5, user: 3, builtin: 2 }, "bundle 的异名子包只算一张用户卡，不再按子包重复计 builtin");

	// originFilter：user 里保留整卡；builtin 筛选不含用户 bundle 卡
	const onlyUser = buildModSections(snapshot.entries, { originFilter: "user" });
	assert.deepEqual(onlyUser.map((section) => section.key), ["user"]);
	assert.equal(onlyUser[0].cards.find((card) => card.key === BUNDLE)?.total, 2);
	const onlyBuiltin = buildModSections(snapshot.entries, { originFilter: "builtin" });
	assert.equal(onlyBuiltin.flatMap((section) => section.cards).some((card) => card.key === BUNDLE), false);

	// 搜索命中任一子条目（异名 packageName / moduleName 或 bundleName）→ 整卡保留
	for (const query of [FX.toUpperCase(), `fx-id`, BUNDLE]) {
		const hit = buildModSections(snapshot.entries, { query });
		const hitCards = hit.flatMap((section) => section.cards);
		const hitBundle = hitCards.find((card) => card.key === BUNDLE);
		assert.ok(hitBundle !== undefined, `query=${query} 应命中 bundle 卡`);
		assert.equal(hitBundle.total, 2, `query=${query} 命中后保留卡内全部条目`);
	}
	assert.equal(buildModSections(snapshot.entries, { query: "no-such-entry-xyz" }).length, 0);

	// 卸载 / 启停目标：卡片主条目 = 主包（packageName 在 deps 内 → 卸载目标合法）；
	// 子包不可独立卸载/更新（managed=false），不会因为聚合而变成操作目标
	assert.equal(bundleCard.primary.packageName, BUNDLE);
	assert.equal(bundleCard.primary.managed, true, "主包在 profile deps 中 → 是合法的卸载/更新目标");
	assert.equal(fx.managed, false);
	assert.equal(bundleCard.primary.configId, "main-id", "启停使用主条目的 entryId/configId");
});

// ── ③ 宿主层：patch 原地变更 / 缺失→补上 的缓存失效 ────────────────────────────
test("缓存失效：只改 bundle patch（package.json 不变）或 patch 缺失→补上，snapshot/project 都立刻给新归属", () => {
	const BUNDLE = pkg("cache-bundle");
	const EXTRA = pkg("cache-extra");
	const profileDir = makeProfile("cache", {
		name: pkg("cache-profile"),
		private: true,
		dependencies: { [BUNDLE]: "1.0.0" },
		dsh: { profile: { bundles: [BUNDLE] } }
	});
	installPackage(profileDir, BUNDLE, { dsh: { bundle: { patch: "./cordis.patch.yml" } } });
	installPackage(profileDir, EXTRA, { version: "3.0.0" });
	const patchPath = join(pkgDir(profileDir, BUNDLE), "cordis.patch.yml");
	const pkgJsonPath = join(pkgDir(profileDir, BUNDLE), "package.json");
	const v1 = insertPatch([{ id: "cache-main", name: BUNDLE }]);
	const v2 = insertPatch([{ id: "cache-main", name: BUNDLE }, { id: "cache-extra", name: EXTRA }]);
	writeFileSync(patchPath, v1, "utf8");
	const entries = [loaderEntry("c-main", "cache-main", BUNDLE), loaderEntry("c-extra", "cache-extra", EXTRA)];
	const svc = makeSvc(profileDir, entries);
	const beforePkg = statSync(pkgJsonPath);

	let snap = svc.snapshot();
	assert.equal(bName(byEntryId(snap).get("c-extra").bundleName), null, "patch 未声明 extra → 无归属");
	// 原地改 patch，package.json 一个字节都不动（只动 patch 的 mtime/size）
	writeFileSync(patchPath, v2, "utf8");
	utimesSync(patchPath, new Date(), new Date(Date.now() + 2000));
	snap = svc.snapshot();
	assert.equal(byEntryId(snap).get("c-extra").bundleName, BUNDLE, "只改 patch 也必须失效缓存");
	assert.equal(svc.project(entries[1]).bundleName, BUNDLE, "project() 独立入口读到同一份新归属");
	const afterPkg = statSync(pkgJsonPath);
	assert.equal(afterPkg.mtimeMs, beforePkg.mtimeMs, "本用例中 package.json 未变（证明失效来自 patch stat）");
	assert.equal(afterPkg.size, beforePkg.size);

	// 去掉行 → 归属回到 null
	writeFileSync(patchPath, v1, "utf8");
	utimesSync(patchPath, new Date(), new Date(Date.now() + 4000));
	snap = svc.snapshot();
	assert.equal(bName(byEntryId(snap).get("c-extra").bundleName), null, "patch 删除行 → 归属失效");

	// patch 文件整个消失 → 无归属；补回（package.json 不变）→ 恢复归属
	unlinkSync(patchPath);
	snap = svc.snapshot();
	assert.equal(bName(byEntryId(snap).get("c-main").bundleName), null, "patch 不存在 → 不归属");
	writeFileSync(patchPath, v2, "utf8");
	utimesSync(patchPath, new Date(), new Date(Date.now() + 6000));
	snap = svc.snapshot();
	assert.equal(byEntryId(snap).get("c-extra").bundleName, BUNDLE, "patch 补齐 → 缓存立刻失效并归属");
	const afterPkg2 = statSync(pkgJsonPath);
	assert.equal(afterPkg2.mtimeMs, beforePkg.mtimeMs);
});

// ── ④ 宿主层：恶意/越界 patch 路径 ────────────────────────────────────────────
test("宿主层路径安全：dsh.bundle.patch 用 ../ 越界读外部 YAML 不产生归属；同 bundle 内合法 patch 仍生效", () => {
	const EVIL = pkg("evil");
	const EVIL_OWN = pkg("evil-own");
	const LEAK = pkg("leak");
	const profileDir = makeProfile("evil", {
		name: pkg("evil-profile"),
		private: true,
		dependencies: { [EVIL]: "1.0.0" },
		dsh: { profile: { bundles: [EVIL] } }
	});
	installPackage(profileDir, EVIL, {
		dsh: { bundle: { patch: ["../../outside.yml", "./cordis.patch.yml"] } }
	});
	writeFileSync(join(pkgDir(profileDir, EVIL), "cordis.patch.yml"), insertPatch([{ id: "evil-own", name: EVIL_OWN }]), "utf8");
	installPackage(profileDir, EVIL_OWN);
	installPackage(profileDir, LEAK);
	// node_modules/<EVIL>/../../outside.yml == profileDir/outside.yml
	const outsidePath = resolve(pkgDir(profileDir, EVIL), "../../outside.yml");
	assert.equal(outsidePath, join(profileDir, "outside.yml"));
	writeFileSync(outsidePath, insertPatch([{ id: "leak-id", name: LEAK }]), "utf8");

	const entries = [
		loaderEntry("evil-own-entry", "evil-own", EVIL_OWN),
		loaderEntry("leak-entry", "leak-id", LEAK)
	];
	const svc = makeSvc(profileDir, entries);
	const snap = svc.snapshot();
	const map = byEntryId(snap);
	assert.equal(map.get("evil-own-entry").bundleName, EVIL, "包内合法 patch 仍归属");
	assert.equal(bName(map.get("leak-entry")?.bundleName), null, "越界 YAML 的行不得被当作归属依据");
	assert.deepEqual(bundleOwnerRowsFromDirectory(EVIL, pkgDir(profileDir, EVIL)).map((row) => row.id), ["evil-own"]);
});

// ── ⑤ 宿主层：同 id 同名跨 bundle 歧义 ────────────────────────────────────────
test("宿主层歧义：两个用户 bundle 都 insert 同一 id+name → 该 entry 的 bundleName 为 null，其它行仍各归其主", () => {
	const A = pkg("amb-a");
	const B = pkg("amb-b");
	const DUP = pkg("amb-dup");
	const A_ONLY = pkg("amb-a-only");
	const B_ONLY = pkg("amb-b-only");
	const profileDir = makeProfile("amb", {
		name: pkg("amb-profile"),
		private: true,
		dependencies: { [A]: "1.0.0", [B]: "1.0.0" },
		dsh: { profile: { bundles: [A, B] } }
	});
	addBundle(profileDir, A, [{ id: "dup-id", name: DUP }, { id: "a-only-id", name: A_ONLY }]);
	addBundle(profileDir, B, [{ id: "dup-id", name: DUP }, { id: "b-only-id", name: B_ONLY }]);
	for (const name of [DUP, A_ONLY, B_ONLY]) installPackage(profileDir, name);
	const entries = [
		loaderEntry("e-dup", "dup-id", DUP),
		loaderEntry("e-a", "a-only-id", A_ONLY),
		loaderEntry("e-b", "b-only-id", B_ONLY)
	];
	const map = byEntryId(makeSvc(profileDir, entries).snapshot());
	assert.equal(bName(map.get("e-dup")?.bundleName), null, "同名同 id 多候选 → 不猜");
	assert.equal(map.get("e-a").bundleName, A);
	assert.equal(map.get("e-b").bundleName, B);
});

// ── ⑥ 宿主层 + 客户端：onlyUpdatable 不得让 bundle 卡换区/丢失 ────────────────
test("onlyUpdatable：主包不可更新、唯一可更新的是被 host 判 builtin 的隐藏名子包时，卡仍留在 user、primary 仍是主包", () => {
	const BUNDLE = pkg("upd-bundle");
	const FX = pkg("upd-fx");
	const HIDDEN = "@deepseek-ai/dsh-headless"; // 官方 hidden 集 → classifyBundle(user) 仍判 builtin
	const profileDir = makeProfile("upd", {
		name: pkg("upd-profile"),
		private: true,
		dependencies: { [BUNDLE]: "1.0.0", [FX]: "1.0.0", [HIDDEN]: "1.0.0" },
		dsh: { profile: { bundles: [BUNDLE] } }
	});
	addBundle(profileDir, BUNDLE, [
		{ id: "upd-main", name: BUNDLE },
		{ id: "upd-fx", name: FX },
		{ id: "upd-hidden", name: HIDDEN }
	]);
	installPackage(profileDir, FX);
	installPackage(profileDir, HIDDEN);
	const entries = [
		loaderEntry("u-main", "upd-main", BUNDLE),
		loaderEntry("u-fx", "upd-fx", FX),
		loaderEntry("u-hidden", "upd-hidden", HIDDEN)
	];
	const snapshot = makeSvc(profileDir, entries).snapshot();
	const map = byEntryId(snapshot);
	assert.equal(map.get("u-main").section, "user");
	assert.equal(map.get("u-hidden").origin, "user");
	assert.equal(map.get("u-hidden").managed, true);
	assert.equal(map.get("u-hidden").section, "builtin", "官方 hidden 名子包被 host 判 builtin（夹具前提）");

	const full = buildModSections(snapshot.entries);
	assert.deepEqual(full.map((section) => section.key), ["user"]);
	const fullCard = full[0].cards.find((card) => card.key === BUNDLE);
	assert.equal(fullCard.primary.entryId, "u-main");
	assert.equal(fullCard.total, 3);
	assert.deepEqual(fullCard.sections.includes("builtin"), true);

	// 只把隐藏名子包标成需更新（主包 / fx 都不 needsUpdate）→ 旧实现会把 primary 翻成 u-hidden、section 变 builtin
	const updatable = snapshot.entries.map((entry) => ({ ...entry, needsUpdate: entry.entryId === "u-hidden" }));
	const only = buildModSections(updatable, { onlyUpdatable: true });
	assert.deepEqual(only.map((section) => section.key), ["user"], "过滤后仍留在 user 区（不挪去 builtin）");
	const card = only[0].cards[0];
	assert.equal(card.key, BUNDLE);
	assert.equal(card.primary.entryId, "u-main", "canonical 主包仍是 primary（标题/版本/启停目标不漂移）");
	assert.equal(card.primary.packageName, BUNDLE);
	assert.equal(card.section, "user");
	assert.deepEqual(card.entries.map((entry) => entry.entryId), ["u-hidden"], "成员仍只显示可更新的条目");
	assert.equal(card.total, 1);
	assert.equal(card.updatableCount, 1);
	assert.deepEqual(card.sections, ["builtin"], "sections 记录的是可见成员自己的分区（只用于合并徽章），卡片落区看 card.section");

	// 来源筛选：user 能看到这张卡，builtin 看不到（旧实现会在 user 里消失、跑到 builtin）
	assert.equal(buildModSections(updatable, { onlyUpdatable: true, originFilter: "user" }).length, 1);
	assert.equal(buildModSections(updatable, { onlyUpdatable: true, originFilter: "builtin" }).length, 0);
	// 无可更新条目 → 空；全量视图的原行为不变
	assert.equal(buildModSections(snapshot.entries, { onlyUpdatable: true }).length, 0);
	assert.equal(buildModSections(snapshot.entries).flatMap((section) => section.cards).find((card) => card.key === BUNDLE).total, 3);
});

// ── ⑦ 宿主层：locale meta.description 按界面语言投影；无 locale 时旧摘要链不退化 ──────────────
test("宿主层 locale 摘要：snapshot/list/project 同源 descriptionByLocale / descriptionFullByLocale；官方 locale 优先于 README/package；无 locale 仍走旧 README", () => {
	const BUNDLE = pkg("loc-bundle");
	const PLAIN = pkg("loc-plain");
	const ZH = "把本机 Wallpaper Engine 壁纸带进 DSH 对话界面：Scene / Web 实时渲染、Video 直接播放，还能直接从 Steam 创意工坊下载壁纸，配合液态玻璃、字体、吉祥物与外观预设。";
	const EN = "Bring your local Wallpaper Engine wallpapers into the DSH chat UI: real-time Scene and Web rendering, direct video playback, plus Steam Workshop downloads — with liquid glass, typography, a mascot and shareable presets.";
	const profileDir = makeProfile("locale", {
		name: pkg("locale-profile"),
		private: true,
		dependencies: { [BUNDLE]: "1.0.0", [PLAIN]: "1.0.0" },
		dsh: { profile: { bundles: [BUNDLE] } }
	});
	addBundle(profileDir, BUNDLE, [{ id: "loc-main", name: BUNDLE }]);
	installPackage(profileDir, BUNDLE, {
		version: "1.5.6",
		description: "Wallpaper Engine backgrounds for the DSH web GUI: a very long English package.json.description that must not win over official locale metadata."
	});
	writeJson(join(pkgDir(profileDir, BUNDLE), "locale", "zh.json"), { meta: { title: "壁纸引擎", description: ZH } });
	writeJson(join(pkgDir(profileDir, BUNDLE), "locale", "en.json"), { meta: { title: "Wallpaper Engine", description: EN } });
	writeFileSync(join(pkgDir(profileDir, BUNDLE), "README.zh.md"), "# 壁纸引擎\n\n旧 README 中文简介必须让位给官方 locale 元数据。\n", "utf8");
	installPackage(profileDir, PLAIN, { version: "1.0.0", description: "Plain package description fallback." });
	writeFileSync(join(pkgDir(profileDir, PLAIN), "README.zh.md"), "# 纯旧包\n\n旧 README 中文第一段：没有 locale 元数据时仍应保留这一摘要。\n", "utf8");
	const entries = [
		loaderEntry("e-loc-main", "loc-main", BUNDLE),
		loaderEntry("e-loc-plain", "loc-plain", PLAIN)
	];
	const svc = makeSvc(profileDir, entries);
	const snapshot = svc.snapshot();
	const map = byEntryId(snapshot);
	const main = map.get("e-loc-main");
	assert.equal(main.descriptionFull, ZH, "descriptionFull 默认（无界面 locale）= zh locale meta.description 全文，不再取英文 package desc");
	assert.equal(main.description, `${ZH.slice(0, 80)}…`, "description 仍是 80 字短简介 + 省略号");
	assert.equal(main.descriptionByLocale.zh, `${ZH.slice(0, 80)}…`, "descriptionByLocale 短 map");
	assert.equal(main.descriptionByLocale.en, `${EN.slice(0, 80)}…`);
	assert.equal(main.descriptionFullByLocale.zh, ZH, "descriptionFullByLocale 完整 map");
	assert.equal(main.descriptionFullByLocale.en, EN);
	const projected = svc.project(entries[0]);
	assert.deepEqual(projected.descriptionFullByLocale, main.descriptionFullByLocale, "project 入口与 snapshot 同源");
	assert.deepEqual(projected.descriptionByLocale, main.descriptionByLocale);
	assert.equal(svc.list().entries.find((entry) => entry.entryId === "e-loc-main").descriptionFull, ZH, "list() 也走 snapshot 投影");

	// 客户端：同一份快照按界面语言解析（中文 / 英文），bundle 卡取主包当前语言摘要。
	const zhCard = groupModCards(snapshot.entries, { locale: "zh" }).find((card) => card.key === BUNDLE);
	const enCard = groupModCards(snapshot.entries, { locale: "en" }).find((card) => card.key === BUNDLE);
	assert.equal(zhCard.summary, ZH);
	assert.equal(enCard.summary, EN);
	assert.equal(zhCard.primary.entryId, "e-loc-main");
	assert.equal(buildModSections(snapshot.entries, { locale: "en", query: "shareable presets" }).flatMap((section) => section.cards).some((card) => card.key === BUNDLE), true, "英文 locale 摘要可搜");
	assert.equal(buildModSections(snapshot.entries, { locale: "zh", query: "液态玻璃" }).flatMap((section) => section.cards).some((card) => card.key === BUNDLE), true, "中文 locale 摘要可搜");

	// 没有 locale 元数据的包：不带新字段，description/descriptionFull 与旧 README 实际结果完全一致（不退化）。
	const plain = map.get("e-loc-plain");
	assert.equal("descriptionByLocale" in plain, false, "无 locale 元数据时不投影空 map（旧快照字段形状保持）");
	assert.equal("descriptionFullByLocale" in plain, false);
	assert.equal(plain.description, "旧 README 中文第一段：没有 locale 元数据时仍应保留这一摘要。", "旧 README.zh 第一段仍然生效");
	assert.equal(plain.descriptionFull, "旧 README 中文第一段：没有 locale 元数据时仍应保留这一摘要。");
	assert.equal(groupModCards(snapshot.entries, { locale: "en" }).find((card) => card.key === PLAIN).summary, plain.descriptionFull, "无 locale snapshot 在任意界面语言下都回退旧摘要");
});
