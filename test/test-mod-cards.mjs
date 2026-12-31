// test-mod-cards.mjs — 1.3.2：「全部插件」页 mod 卡片聚合 / 折叠菜单纯函数（node --test 或直接 node 运行）
// 覆盖：按 packageName 聚合（含跨分区 core>builtin>user）、主条目/摘要/状态统计、搜索命中任一子条目保留整卡、
//       过滤（来源/仅可更新）、手风琴折叠状态、仓库链接（http(s) 白名单 + git+ 归一 + npm 兜底）、卡片分组键。
// 用法: node test/test-mod-cards.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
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

test("modCardKey：packageName 优先，缺失回退 moduleName/configId/entryId", () => {
	assert.equal(modCardKey({ packageName: "dsh-plugin-wallpaper-engine" }), "dsh-plugin-wallpaper-engine");
	assert.equal(modCardKey({ packageName: "   ", moduleName: "m" }), "m");
	assert.equal(modCardKey({ moduleName: "", configId: "c" }), "c");
	assert.equal(modCardKey({ configId: "", entryId: "e" }), "e");
	assert.equal(modCardKey(null), "");
});

test("groupModCards：同一 packageName 的多个子包/条目聚合成一张卡；跨分区取最高优先级 core>builtin>user", () => {
	const entries = [
		// 主包：一个子条目被 host 标成 builtin（散落），一个标成 user → 聚合后应归 builtin（更高优先级）
		entry({ entryId: "a1", configId: "wallpaper", moduleName: "dsh-plugin-wallpaper-engine", packageName: "dsh-plugin-wallpaper-engine", section: "builtin", origin: "builtin", description: "壁纸主包" }),
		entry({ entryId: "a2", configId: "wallpaper-fx", moduleName: "dsh-plugin-wallpaper-engine-fx", packageName: "dsh-plugin-wallpaper-engine", section: "user", origin: "user", description: "拖尾效果" }),
		entry({ entryId: "a3", configId: "wallpaper-parallax", moduleName: "dsh-plugin-wallpaper-engine-parallax", packageName: "dsh-plugin-wallpaper-engine", section: "user", origin: "user", enabled: false }),
		entry({ entryId: "b1", configId: "solo", packageName: "solo", section: "user", origin: "user" })
	];
	const cards = groupModCards(entries);
	assert.equal(cards.length, 2, "两个不同 packageName → 两张卡（不是 4 行）");
	const wall = cards.find((c) => c.key === "dsh-plugin-wallpaper-engine");
	assert.equal(wall.total, 3, "三个子条目进同一张卡");
	assert.equal(wall.section, "builtin", "跨 builtin/user → 归 builtin");
	assert.deepEqual(wall.sections.sort(), ["builtin", "user"]);
	assert.equal(wall.primary.entryId, "a1", "主条目 = 归属分区里的第一个条目");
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

test("cardSummaryOf：主条目摘要优先，否则组内第一个非空；全空返回空串", () => {
	assert.equal(cardSummaryOf([entry({ description: "主" }), entry({ description: "子" })], entry({ description: "主" })), "主");
	const primary = entry({ description: "  " });
	assert.equal(cardSummaryOf([primary, entry({ description: "子" })], primary), "子");
	assert.equal(cardSummaryOf([entry({ description: "" })], entry({ description: "" })), "");
});

test("buildModSections：先按 entry 过滤再聚合；搜索命中任一子条目 → 保留整张卡；分区计数一致", () => {
	const entries = [
		entry({ entryId: "a1", configId: "wallpaper", moduleName: "dsh-plugin-wallpaper-engine", packageName: "dsh-plugin-wallpaper-engine", section: "builtin", origin: "builtin", description: "壁纸主包", needsUpdate: false }),
		entry({ entryId: "a2", configId: "wallpaper-fx", moduleName: "dsh-plugin-wallpaper-engine-fx", packageName: "dsh-plugin-wallpaper-engine", section: "user", origin: "user", description: "拖尾效果", needsUpdate: true, managed: true }),
		entry({ entryId: "b1", configId: "free-search", packageName: "dsh-free-search", section: "user", origin: "user", description: "联网搜索", needsUpdate: false })
	];
	const all = buildModSections(entries);
	assert.deepEqual(all.map((s) => s.key), ["builtin", "user"], "分区顺序 core→builtin→user，空分区剔除");
	assert.equal(all[0].cards.length, 1, "wallpaper 卡只在 builtin 出现一次（不因 user 子条目重复）");
	assert.equal(all[0].cards[0].total, 2);
	assert.equal(all[1].cards[0].key, "dsh-free-search");
	assert.deepEqual(MOD_SECTION_ORDER, ["core", "builtin", "user"]);

	// 搜索命中「子条目」的描述：整张卡保留（两个子条目都在）——不把主包漏掉
	const hitSub = buildModSections(entries, { query: "拖尾" });
	assert.equal(hitSub.length, 1);
	assert.equal(hitSub[0].key, "builtin");
	assert.equal(hitSub[0].cards[0].total, 2, "搜索命中子条目 → 同卡全部子条目保留");
	// 搜索大小写不敏感 + 命中 moduleName
	assert.equal(buildModSections(entries, { query: "WALLPAPER-ENGINE-FX" })[0].cards[0].total, 2);
	// 搜索无命中
	assert.equal(buildModSections(entries, { query: "zzz-nothing" }).length, 0);
	// origin 过滤：只看 builtin → wallpaper 卡仍在（主条目 builtin）
	const onlyBuiltin = buildModSections(entries, { originFilter: "builtin" });
	assert.equal(onlyBuiltin.length, 1);
	assert.equal(onlyBuiltin[0].cards[0].key, "dsh-plugin-wallpaper-engine");
	// 仅可更新：只保留可更新条目（wallpaper-fx）→ 仍保留它的卡
	const onlyUp = buildModSections(entries, { onlyUpdatable: true });
	assert.equal(onlyUp.length, 1);
	assert.equal(onlyUp[0].cards[0].key, "dsh-plugin-wallpaper-engine");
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
