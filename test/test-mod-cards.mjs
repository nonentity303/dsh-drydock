// test-mod-cards.mjs — 1.3.2：「全部插件」页 mod 卡片聚合 / 折叠菜单纯函数（node --test 或直接 node 运行）
// 覆盖：用户 bundle 按 bundleName 聚合（真实子包 packageName 各不相同）、无归属时按 packageName 回退、
//       主条目/摘要/状态统计、来源按主条目、搜索命中任一子条目保留整卡、
//       过滤（来源/仅可更新）、手风琴折叠状态、仓库链接（http(s) 白名单 + git+ 归一 + npm 兜底）、卡片分组键。
// 1.3.2 追加：官方 locale meta.description 按界面语言解析（zh/en/ja→en 兜底）、无 locale 回退、
//             bundle 主条目 / onlyUpdatable 摘要不漂移、搜索与语言无关（zh / en 关键词都能找）。
// 用法: node test/test-mod-cards.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	MOD_SECTION_ORDER,
	sectionKeyOfEntry,
	sectionRank,
	modCardKey,
	nextExpandedCard,
	entryStatusOf,
	cardStatusOf,
	cardSummaryOf,
	groupModCards,
	buildModSections,
	safeExternalUrl,
	npmPackageUrl,
	repositoryLinkFor,
	repositoryLinkForCard
} from "../src/mod-cards.mjs";
import { bundlePatchPaths, insertRowsFromBundlePatch, ownerBundleOfEntry } from "../lib/bundle-owner-rows.mjs";
import { readmeIntro, readmeIntroInfo } from "../lib/readme-intro.js";

const entry = (over = {}) => ({
	entryId: "id",
	configId: "cfg",
	moduleName: "pkg",
	packageName: "pkg",
	origin: "user",
	section: "user",
	enabled: true,
	needsUpdate: false,
	managed: true,
	description: "desc",
	...over
});

test("sectionKeyOfEntry：优先 host 投影的 section；缺字段按 CORE + origin 回退", () => {
	assert.equal(sectionKeyOfEntry({ section: "core", origin: "user" }), "core");
	assert.equal(sectionKeyOfEntry({ section: "builtin", origin: "builtin", packageName: "x" }), "builtin");
	assert.equal(sectionKeyOfEntry({ origin: "user", packageName: "x" }), "user");
	assert.equal(sectionKeyOfEntry({ origin: "builtin", packageName: "@deepseek-ai/dsh-base" }), "core");
	assert.equal(sectionKeyOfEntry({ origin: "builtin", packageName: "other" }), "builtin");
	assert.equal(sectionRank("core"), 0);
	assert.equal(sectionRank("builtin"), 1);
	assert.equal(sectionRank("user"), 2);
	assert.equal(sectionRank("nope"), 99);
});

test("modCardKey：bundleName 优先，其次 packageName，再回退 moduleName/configId/entryId", () => {
	assert.equal(modCardKey({ bundleName: "dsh-plugin-wallpaper-engine", packageName: "dsh-plugin-wallpaper-engine-fx" }), "dsh-plugin-wallpaper-engine", "用户 bundle 的子包用真实 packageName 会各成一张卡，必须先看 bundleName");
	assert.equal(modCardKey({ packageName: "dsh-plugin-wallpaper-engine" }), "dsh-plugin-wallpaper-engine");
	assert.equal(modCardKey({ packageName: "   ", moduleName: "m" }), "m");
	assert.equal(modCardKey({ moduleName: "", configId: "c" }), "c");
	assert.equal(modCardKey({ configId: "", entryId: "e" }), "e");
	assert.equal(modCardKey(null), "");
});

test("bundle-owner-rows：只把 bundle patch 的顶层 insert 当归属；嵌套分组 / 改行 / 坏 YAML 不算", () => {
	assert.deepEqual(bundlePatchPaths({ dsh: { bundle: { patch: "./cordis.patch.yml" } } }), ["./cordis.patch.yml"]);
	assert.deepEqual(bundlePatchPaths({ dsh: { bundle: { patch: ["./a.yml", 3, " ", "./b.yml"] } } }), ["./a.yml", "./b.yml"]);
	assert.deepEqual(bundlePatchPaths({}), []);
	const text = [
		"- insert:",
		"    - id: wallpaper-engine",
		"      name: dsh-plugin-wallpaper-engine",
		"    - id: wallpaper-engine-fx",
		"      name: dsh-plugin-wallpaper-engine-fx",
		"    - id: group",
		"      name: group-pkg",
		"      group:",
		"        - id: nested",
		"          name: nested-pkg",
		"- before: some-id",
		"  name: not-an-insert"
	].join("\n");
	assert.deepEqual(insertRowsFromBundlePatch(text), [
		{ id: "wallpaper-engine", name: "dsh-plugin-wallpaper-engine" },
		{ id: "wallpaper-engine-fx", name: "dsh-plugin-wallpaper-engine-fx" },
		{ id: "group", name: "group-pkg" }
	], "group 自己是顶层行；嵌套的 nested 不算");
	assert.deepEqual(insertRowsFromBundlePatch("- insert: [unterminated"), []);
	const rows = [
		{ id: "wallpaper-engine", name: "dsh-plugin-wallpaper-engine", bundleName: "dsh-plugin-wallpaper-engine" },
		{ id: "shared", name: "a", bundleName: "bundle-a" },
		{ id: "shared", name: "b", bundleName: "bundle-b" }
	];
	assert.equal(ownerBundleOfEntry(rows, { configId: "wallpaper-engine", moduleName: "dsh-plugin-wallpaper-engine" }), "dsh-plugin-wallpaper-engine");
	assert.equal(ownerBundleOfEntry(rows, { configId: "shared", moduleName: "b" }), "bundle-b", "同 id 时按 moduleName 精确匹配");
	assert.equal(ownerBundleOfEntry(rows, { configId: "shared", moduleName: "c" }), null, "同 id 多候选且名称不匹配 → 不猜");
	assert.equal(ownerBundleOfEntry(rows, { configId: "unknown", moduleName: "x" }), null);
});

test("groupModCards：同一用户 bundle 的多个不同包名子包聚合成一张卡；主条目=主包，分区跟随主条目", () => {
	const WALL = "dsh-plugin-wallpaper-engine";
	const entries = [
		// 主包是 profile 直接依赖（user）；子包真实 packageName 不同、不是独立 profile 依赖（host 标 builtin）
		entry({ entryId: "a2", configId: "wallpaper-engine-fx", moduleName: `${WALL}-fx`, packageName: `${WALL}-fx`, bundleName: WALL, section: "builtin", origin: "builtin", managed: false, description: "拖尾效果" }),
		entry({ entryId: "a1", configId: "wallpaper-engine", moduleName: WALL, packageName: WALL, bundleName: WALL, section: "user", origin: "user", description: "壁纸主包" }),
		entry({ entryId: "a3", configId: "wallpaper-engine-parallax", moduleName: `${WALL}-parallax`, packageName: `${WALL}-parallax`, bundleName: WALL, section: "builtin", origin: "builtin", managed: false, enabled: false }),
		entry({ entryId: "b1", configId: "solo", packageName: "solo", section: "user", origin: "user" })
	];
	const cards = groupModCards(entries);
	assert.equal(cards.length, 2, "三个不同包名的 wallpaper 行只成一张卡，加 solo → 两张卡（不是 4 行）");
	const wall = cards.find((c) => c.key === WALL);
	assert.equal(wall.total, 3, "三个子条目进同一张卡");
	assert.equal(wall.section, "user", "bundle 卡分区跟随主包，不因子包 host.section=builtin 被挪走");
	assert.deepEqual(wall.sections.sort(), ["builtin", "user"]);
	assert.equal(wall.primary.entryId, "a1", "主条目 = packageName === bundleName 的主包，即使它不在数组第一位");
	assert.equal(wall.enabledCount, 2);
	assert.equal(wall.hasUserEntry, true);
	assert.equal(wall.hasBuiltinEntry, true);
	assert.equal(wall.summary, "壁纸主包");
	assert.equal(cards[0].key, "dsh-plugin-wallpaper-engine", "卡片顺序按首次出现（稳定）");
	const solo = cards.find((c) => c.key === "solo");
	assert.equal(solo.total, 1);
	assert.equal(solo.section, "user");
	assert.deepEqual(solo.sections, ["user"]);
});

test("groupModCards：没有 bundleName 的旧/内置条目仍按 packageName 聚合，并取最高优先级分区 core>builtin>user", () => {
	const cards = groupModCards([
		entry({ entryId: "c1", packageName: "pkg", section: "user", origin: "user" }),
		entry({ entryId: "c2", packageName: "pkg", section: "builtin", origin: "builtin" })
	]);
	assert.equal(cards.length, 1);
	assert.equal(cards[0].section, "builtin");
	assert.equal(cards[0].primary.entryId, "c2");
});

test("cardStatusOf / entryStatusOf：错误 > 更新 > 启用 > 未启用；卡片级任一错误即错误", () => {
	assert.equal(entryStatusOf({ error: "boom", needsUpdate: true, enabled: true }), "error");
	assert.equal(entryStatusOf({ phase: "failed" }), "error");
	assert.equal(entryStatusOf({ needsUpdate: true, enabled: true }), "update");
	assert.equal(entryStatusOf({ enabled: true }), "enabled");
	assert.equal(entryStatusOf({ enabled: false }), "disabled");
	assert.equal(cardStatusOf([{ enabled: true }, { error: "x" }]), "error");
	assert.equal(cardStatusOf([{ enabled: true }, { needsUpdate: true }]), "update");
	assert.equal(cardStatusOf([{ enabled: true }, { enabled: false }]), "enabled");
	assert.equal(cardStatusOf([{ enabled: false }]), "disabled");
	assert.equal(cardStatusOf([]), "disabled");
});

test("cardSummaryOf：descriptionFull 优先于被截断的 description；无完整字段时回退短简介；全空返回空串", () => {
	const full = "完整摘要：支持展开后看到超过八十字的全文，而不是停在宿主短简介的省略号。";
	assert.equal(cardSummaryOf([entry({ description: "短…", descriptionFull: full })], entry({ description: "短…", descriptionFull: full })), full);
	const primaryWithShortOnly = entry({ description: "只有短简介" });
	assert.equal(cardSummaryOf([primaryWithShortOnly, entry({ description: "", descriptionFull: full })], primaryWithShortOnly), "只有短简介", "主条目只有短简介仍优先，不抢子条目摘要");
	const primaryEmpty = entry({ description: "" });
	assert.equal(cardSummaryOf([primaryEmpty, entry({ description: "", descriptionFull: full })], primaryEmpty), full, "主条目为空时退回组内第一条完整摘要");
	assert.equal(cardSummaryOf([entry({ description: "主" }), entry({ description: "子" })], entry({ description: "主" })), "主");
	const primary = entry({ description: "  " });
	assert.equal(cardSummaryOf([primary, entry({ description: "子" })], primary), "子");
	assert.equal(cardSummaryOf([entry({ description: "" })], entry({ description: "" })), "");
});

test("buildModSections：来源按主条目、搜索命中任一子条目保留整卡、仅可更新按 entry 裁剪", () => {
	const WALL = "dsh-plugin-wallpaper-engine";
	const entries = [
		entry({ entryId: "a1", configId: "wallpaper-engine", moduleName: WALL, packageName: WALL, bundleName: WALL, section: "user", origin: "user", description: "壁纸主包", descriptionFull: "壁纸主包完整摘要，末尾唯一关键词 FULL-TAIL-QQQ", needsUpdate: true, managed: true }),
		entry({ entryId: "a2", configId: "wallpaper-engine-fx", moduleName: `${WALL}-fx`, packageName: `${WALL}-fx`, bundleName: WALL, section: "builtin", origin: "builtin", description: "拖尾效果", needsUpdate: false, managed: false }),
		entry({ entryId: "b1", configId: "free-search", packageName: "dsh-free-search", section: "user", origin: "user", description: "联网搜索", needsUpdate: false })
	];
	const all = buildModSections(entries);
	assert.deepEqual(all.map((s) => s.key), ["user"], "主包是 user → 整张 bundle 卡只在 user 分区出现一次");
	assert.equal(all[0].cards.length, 2, "wallpaper + free-search 两张卡");
	assert.equal(all[0].cards[0].key, WALL);
	assert.equal(all[0].cards[0].total, 2, "主包 + fx 子包");
	assert.equal(all[0].cards[0].updatableCount, 1);
	assert.deepEqual(MOD_SECTION_ORDER, ["core", "builtin", "user"]);

	// 搜索命中「子条目」的描述：整张卡保留（两个子条目都在）——不把主包漏掉
	const hitSub = buildModSections(entries, { query: "拖尾" });
	assert.equal(hitSub.length, 1);
	assert.equal(hitSub[0].key, "user");
	assert.equal(hitSub[0].cards[0].total, 2, "搜索命中子条目 → 同卡全部子条目保留");
	// 搜索大小写不敏感 + 命中 moduleName
	assert.equal(buildModSections(entries, { query: "WALLPAPER-ENGINE-FX" })[0].cards[0].total, 2);
	// 搜索命中的是仅出现在 descriptionFull 尾部的词 → 也能找到整卡（不能只看被截断的 description）
	const hitFull = buildModSections(entries, { query: "FULL-TAIL-QQQ" });
	assert.equal(hitFull.length, 1);
	assert.equal(hitFull[0].cards[0].key, WALL);
	assert.equal(hitFull[0].cards[0].total, 2);
	// 搜索无命中
	assert.equal(buildModSections(entries, { query: "zzz-nothing" }).length, 0);
	// origin 过滤按主条目：子包 origin=builtin 不会让整张用户 bundle 卡混进内置筛选
	const onlyBuiltin = buildModSections(entries, { originFilter: "builtin" });
	assert.equal(onlyBuiltin.length, 0);
	const onlyUser = buildModSections(entries, { originFilter: "user" });
	assert.equal(onlyUser.length, 1);
	assert.equal(onlyUser[0].cards.length, 2, "user 筛选保留完整 wallpaper 卡（total 仍为 2，不丢子包）");
	assert.equal(onlyUser[0].cards.find((c) => c.key === WALL).total, 2);
	// 仅可更新：只有 managed 的主包可更新 → 卡片被裁到 1 条（子包 managed=false 不可独立更新）
	const onlyUp = buildModSections(entries, { onlyUpdatable: true });
	assert.equal(onlyUp.length, 1);
	assert.equal(onlyUp[0].cards[0].key, WALL);
	assert.equal(onlyUp[0].cards[0].total, 1, "仅可更新过滤后只剩命中条目");
	assert.equal(onlyUp[0].cards[0].updatableCount, 1);
});

test("nextExpandedCard：手风琴 —— 点同一张 toggle 收起、点另一张收起原张展开新张、null 全收", () => {
	assert.equal(nextExpandedCard(null, "a"), "a");
	assert.equal(nextExpandedCard("a", "a"), null, "点同一张 = 收起");
	assert.equal(nextExpandedCard("a", "b"), "b", "点另一张 = 原卡自动收起、新卡展开（同一时刻最多一张）");
	assert.equal(nextExpandedCard("a", null), null);
	assert.equal(nextExpandedCard("a", undefined), null);
	assert.equal(nextExpandedCard("a", ""), null);
});

test("safeExternalUrl：只接受 http(s)，git+ 归一，拒 javascript:/data:/file:/协议相对/带账号", () => {
	assert.equal(safeExternalUrl("https://github.com/elysia395/dsh-wallpaper-engine"), "https://github.com/elysia395/dsh-wallpaper-engine");
	assert.equal(safeExternalUrl("git+https://github.com/elysia395/dsh-wallpaper-engine.git"), "https://github.com/elysia395/dsh-wallpaper-engine.git");
	assert.equal(safeExternalUrl("git@github.com:owner/repo.git"), "https://github.com/owner/repo");
	assert.equal(safeExternalUrl("http://example.com/x"), "http://example.com/x");
	for (const bad of ["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "ftp://x/y", "//evil.com/x", "https://user:pass@example.com", "https://example.com/a b", "", null, 42, "not a url"]) {
		assert.equal(safeExternalUrl(bad), null, `应拒绝 ${JSON.stringify(bad)}`);
	}
});

test("npmPackageUrl / repositoryLinkFor / repositoryLinkForCard：仓库优先，缺仓库退回 npm 包页（仅合法包名）", () => {
	assert.equal(npmPackageUrl("dsh-plugin-wallpaper-engine"), "https://www.npmjs.com/package/dsh-plugin-wallpaper-engine");
	assert.equal(npmPackageUrl("@scope/pkg"), "https://www.npmjs.com/package/@scope/pkg");
	assert.equal(npmPackageUrl("@scope/pkg/x"), null);
	assert.equal(npmPackageUrl(""), null);
	assert.equal(npmPackageUrl(null), null);
	// host 新字段 repositoryUrl 优先
	assert.deepEqual(repositoryLinkFor(entry({ repositoryUrl: "git+https://github.com/a/b.git" }), "pkg"), { href: "https://github.com/a/b.git", kind: "repository" });
	// repository 对象 {url}
	assert.deepEqual(repositoryLinkFor(entry({ repository: { url: "https://github.com/a/b" } }), "pkg"), { href: "https://github.com/a/b", kind: "repository" });
	// 非法协议被跳过 → npm 兜底
	assert.deepEqual(repositoryLinkFor(entry({ repositoryUrl: "javascript:alert(1)", repository: "file:///x" }), "pkg"), { href: "https://www.npmjs.com/package/pkg", kind: "npm" });
	// 完全没有仓库信息 → npm 兜底
	assert.deepEqual(repositoryLinkFor(entry({}), "pkg"), { href: "https://www.npmjs.com/package/pkg", kind: "npm" });
	// 卡片级：组内任一子条目带仓库链接即用
	const card = groupModCards([
		entry({ entryId: "s1", packageName: "wall", repositoryUrl: null }),
		entry({ entryId: "s2", packageName: "wall", repositoryUrl: "https://github.com/elysia395/dsh-wallpaper-engine" })
	])[0];
	assert.deepEqual(repositoryLinkForCard(card), { href: "https://github.com/elysia395/dsh-wallpaper-engine", kind: "repository" });
	// 非法包名 + 无仓库 → null（不渲染坏链接）
	assert.equal(repositoryLinkFor({ repositoryUrl: "javascript:x" }, "bad name!"), null);
});

// ---------- 1.3.2：摘要跟随 DSH 界面语言（官方 locale meta.description）----------
const WALL = "dsh-plugin-wallpaper-engine";
const WALL_ZH = "把本机 Wallpaper Engine 壁纸带进 DSH 对话界面：Scene / Web 实时渲染、Video 直接播放，还能直接从 Steam 创意工坊下载壁纸，配合液态玻璃、字体、吉祥物与外观预设。";
const WALL_EN = "Bring your local Wallpaper Engine wallpapers into the DSH chat UI: real-time Scene and Web rendering, direct video playback, plus Steam Workshop downloads — with liquid glass, typography, a mascot and shareable presets.";
const shortOf = (text) => (text.length > 80 ? `${text.slice(0, 80)}…` : text);
const writeJsonFile = (file, value) => {
	mkdirSync(join(file, ".."), { recursive: true });
	writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
};

test("readmeIntroInfo：官方 locale meta.description 逐语言读取；有 locale 时优先于 README/package 旧来源", () => {
	const tmp = mkdtempSync(join(tmpdir(), "drydock-mod-locale-"));
	try {
		const root = join(tmp, "node_modules");
		const dir = join(root, WALL);
		writeJsonFile(join(dir, "package.json"), {
			name: WALL,
			version: "1.5.6",
			description: "Wallpaper Engine backgrounds for the DSH web GUI: a 585-char English package description that must not win over locale metadata."
		});
		writeJsonFile(join(dir, "locale", "zh.json"), { meta: { title: "壁纸引擎", description: WALL_ZH } });
		writeJsonFile(join(dir, "locale", "en.json"), { meta: { title: "Wallpaper Engine", description: WALL_EN } });
		// 旧兜底存在时必须让位给官方 locale 元数据
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "README.zh.md"), "# 壁纸引擎\n\n旧 README 中文简介不应该抢占官方 locale 文案。\n", "utf8");
		const info = readmeIntroInfo(WALL, [root]);
		assert.ok(info, "应读出 info");
		assert.equal(info.locales.full.zh, WALL_ZH, "zh 取 locale/zh.json 的 meta.description");
		assert.equal(info.locales.full.en, WALL_EN, "en 取 locale/en.json 的 meta.description");
		assert.equal(info.short, shortOf(WALL_ZH), "默认短简介取 zh（旧中文优先口径），不超过 80 字 + …");
		assert.equal(info.full, WALL_ZH, "默认完整摘要取 zh locale 全文");
		assert.equal(info.locales.short.en, shortOf(WALL_EN), "en 短简介按同一 80 字规则截断");
		assert.equal(readmeIntro(WALL, [root]), shortOf(WALL_ZH), "旧 readmeIntro 同步改为官方 locale 中文摘要");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("readmeIntroInfo：官方 locale 兜底语义 —— /locale/en.json 是发现入口、en 缺省用 package.description、只收非空 string、坏文件跳过", () => {
	const tmp = mkdtempSync(join(tmpdir(), "drydock-mod-locale-fallback-"));
	try {
		const root = join(tmp, "node_modules");
		const put = (name, manifest, files) => {
			const dir = join(root, name);
			writeJsonFile(join(dir, "package.json"), { name, version: "1.0.0", ...manifest });
			for (const [rel, content] of Object.entries(files ?? {})) {
				const file = join(dir, rel);
				mkdirSync(join(file, ".."), { recursive: true });
				writeFileSync(file, typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`, "utf8");
			}
		};
		// 没写 en.json → 不启用字典（官方以 en.json 为入口）；仍走旧的 manifest 摘要。
		put("zh-meta-no-entry", { description: "Manifest fallback for package without en entry." }, {
			"locale/zh.json": { meta: { description: "不该被启用的中文元数据" } },
			"README.md": "# demo\n\nREADME fallback paragraph for legacy chain.\n"
		});
		put("en-missing-description", { description: "English manifest fallback for empty en description." }, {
			"locale/en.json": { meta: { title: "Demo" } },
			"locale/zh.json": { meta: { description: "照常读取的中文元数据。" } }
		});
		put("bad-files-skipped", { description: "manifest must not win when valid en locale exists" }, {
			"locale/en.json": { meta: { description: "Valid English locale description." } },
			"locale/zh.json": "{ this is not json",
			"locale/bad_name.json": { meta: { description: "非法文件名不应读取" } },
			"locale/fr.json": { meta: { description: 123 } }
		});
		put("all-empty-descriptions", { description: "Manifest fallback when every locale description is invalid." }, {
			"locale/en.json": { meta: { description: "   " } },
			"locale/zh.json": { meta: { title: "没有 description" } }
		});
		const noEntry = readmeIntroInfo("zh-meta-no-entry", [root]);
		assert.equal(noEntry?.locales, undefined, "没有 locale/en.json → 不启用 locale 元数据");
		assert.equal(noEntry?.full, "Manifest fallback for package without en entry.");

		const missingEn = readmeIntroInfo("en-missing-description", [root]);
		assert.equal(missingEn.locales.full.zh, "照常读取的中文元数据。");
		assert.equal(missingEn.locales.full.en, "English manifest fallback for empty en description.", "官方 localizedText：en 字典缺 description 时由 package.json.description 兜底");
		assert.equal(missingEn.full, "照常读取的中文元数据。", "默认仍取 zh");

		const bad = readmeIntroInfo("bad-files-skipped", [root]);
		assert.equal(bad.locales.full.en, "Valid English locale description.");
		assert.equal(bad.locales.full.zh, undefined, "坏 JSON 被跳过，不影响有效 en");
		assert.equal(bad.locales.full.bad_name, undefined, "非 BCP-47 样式文件名被跳过");
		assert.equal(bad.locales.full.fr, undefined, "非 string 的 meta.description 被跳过");

		const empty = readmeIntroInfo("all-empty-descriptions", [root]);
		assert.equal(empty.locales, undefined, "没有任何非空 locale description → 不产生 map，回退旧摘要");
		assert.equal(empty.full, "Manifest fallback when every locale description is invalid.");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

const localizedEntries = () => {
	const main = entry({
		entryId: "w-main", configId: "wallpaper-engine", moduleName: WALL, packageName: WALL, bundleName: WALL,
		description: "旧默认短摘要", descriptionFull: "旧默认完整摘要（不包含本地化关键词）",
		descriptionByLocale: { zh: shortOf(WALL_ZH), en: shortOf(WALL_EN) },
		descriptionFullByLocale: { zh: WALL_ZH, en: WALL_EN }
	});
	return {
		main,
		child: entry({
			entryId: "w-fx", configId: "wallpaper-engine-fx", moduleName: `${WALL}-fx`, packageName: `${WALL}-fx`, bundleName: WALL,
			description: "子包中文摘要", descriptionFull: "子包完整摘要",
			descriptionByLocale: { zh: "子包中文摘要（本地化）", en: "Child English summary (localized)" },
			descriptionFullByLocale: { zh: "子包中文摘要（本地化）", en: "Child English summary (localized)" }
		}),
		legacy: entry({
			entryId: "legacy", configId: "legacy-plugin", moduleName: "legacy-plugin", packageName: "legacy-plugin",
			description: "旧短简介", descriptionFull: "旧宿主只有 descriptionFull：FULL-LEGACY-TERM"
		})
	};
};

test("groupModCards：卡片摘要按 locale 解析（zh / en / ja→en）；无 locale 或旧快照保持旧 descriptionFull 语义；始终是字符串", () => {
	const { main } = localizedEntries();
	const zhCard = groupModCards([main], { locale: "zh" })[0];
	assert.equal(zhCard.summary, WALL_ZH, "zh 界面取 zh locale 全文");
	assert.equal(zhCard.summaryShort, shortOf(WALL_ZH), "summaryShort 使用同语言短简介");
	assert.equal(typeof zhCard.summary, "string");
	assert.equal(zhCard.summary.includes("[object Object]"), false, "不能把 map 对象当摘要文本");
	assert.notEqual(zhCard.summary, zhCard.summaryShort, "超过 80 字 → summaryHasMore 为 true（可展开）");

	const enCard = groupModCards([main], { locale: "en" })[0];
	assert.equal(enCard.summary, WALL_EN, "en 界面取 en locale 全文");
	assert.equal(enCard.summaryShort, shortOf(WALL_EN));
	assert.notEqual(enCard.summary, WALL_ZH, "切英文后不再是中文摘要");

	const jaCard = groupModCards([main], { locale: "ja" })[0];
	assert.equal(jaCard.summary, WALL_EN, "未提供 ja 字典 → 回退 en（官方 fallback 链最后是 en）");

	const neutral = groupModCards([main])[0];
	assert.equal(neutral.summary, "旧默认完整摘要（不包含本地化关键词）", "没有界面 locale 上下文时保持旧 descriptionFull 语义（兼容旧调用）");
	assert.equal(neutral.summaryShort, "旧默认短摘要");

	const legacy = groupModCards([localizedEntries().legacy], { locale: "en" })[0];
	assert.equal(legacy.summary, "旧宿主只有 descriptionFull：FULL-LEGACY-TERM", "旧快照无 locale map → 回退 descriptionFull");
	assert.equal(legacy.summaryShort, "旧短简介");

	// 传入官方 LocaleRuntime.resolveText 时以 resolver 为准（这样自定义 fallback 链 / 第三方语言也正确）。
	const resolved = groupModCards([main], { locale: "en", resolveText: (map) => map.zh })[0];
	assert.equal(resolved.summary, WALL_ZH, "resolveText 成功解析时优先使用它，不被内部候选链覆盖");
	const brokenResolver = groupModCards([main], { locale: "en", resolveText: () => { throw new Error("bad runtime"); } })[0];
	assert.equal(brokenResolver.summary, WALL_EN, "resolver 坏掉时退回内置 en 候选，不影响卡片");
	assert.equal(cardSummaryOf([main], main, { locale: "zh" }), WALL_ZH, "cardSummaryOf 也接受 locale options");
});

test("bundle 卡：主条目 / 子条目各有多语言摘要时，卡片只取主包的当前语言；onlyUpdatable 的 canonical primary 摘要也不漂移", () => {
	const { main, child } = localizedEntries();
	const cards = groupModCards([child, main], { locale: "en" });
	assert.equal(cards.length, 1);
	const card = cards[0];
	assert.equal(card.primary.entryId, "w-main");
	assert.equal(card.summary, WALL_EN, "bundle 卡摘要取主条目（主包）的 en 摘要，不被先入列表的子包摘要抢走");
	assert.equal(card.summaryShort, shortOf(WALL_EN));

	// 仅可更新：只有具备 bundleName 的子包命中（managed + needsUpdate），主包不在可见集合 →
	// canonical primary 仍是主包，summary / summaryShort 也必须保持主包的当前语言。
	const updatableChild = { ...child, needsUpdate: true, managed: true };
	const mainNotUpdatable = { ...main, needsUpdate: false, managed: true };
	const up = buildModSections([child, mainNotUpdatable, updatableChild], { onlyUpdatable: true, locale: "zh" });
	assert.equal(up.length, 1);
	const upCard = up[0].cards[0];
	assert.equal(upCard.key, WALL);
	assert.equal(upCard.primary.entryId, "w-main", "canonical primary 不被裁剪成子包");
	assert.equal(upCard.summary, WALL_ZH, "onlyUpdatable 下摘要仍是 canonical 主包的 zh 全文");
	assert.equal(upCard.summaryShort, shortOf(WALL_ZH));
});

test("buildModSections 搜索与界面语言无关：zh / en locale map 的关键词都能搜到；旧 descriptionFull 仍可搜", () => {
	const { main, legacy } = localizedEntries();
	const entries = [main, legacy];
	const zhTerm = "液态玻璃";
	const enTerm = "shareable presets";
	const hitZh = buildModSections(entries, { query: zhTerm, locale: "en" });
	assert.equal(hitZh.length, 1);
	assert.equal(hitZh[0].cards.length, 1, "英文界面搜索中文 locale 摘要 → 仍命中文壁纸卡");
	assert.equal(hitZh[0].cards[0].key, WALL);
	const hitEn = buildModSections(entries, { query: enTerm.toUpperCase(), locale: "zh" });
	assert.equal(hitEn.length, 1);
	assert.equal(hitEn[0].cards[0].key, WALL, "中文界面搜索英文 locale 摘要（大小写不敏感）→ 仍命中");
	const hitFull = buildModSections(entries, { query: "FULL-LEGACY-TERM", locale: "zh" });
	assert.equal(hitFull.length, 1);
	assert.equal(hitFull[0].cards[0].key, "legacy-plugin", "旧 descriptionFull 搜索不回归");
});
