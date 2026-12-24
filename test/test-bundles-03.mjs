#!/usr/bin/env node
/**
 * test-bundles-03.mjs — 0.3 官方清单跟随（W5）。
 *
 * 钉住四件事：
 *   ① 静态回落副本与 0.3.0-rc.2 官方导出逐字一致（16 protected / 11 hidden / 7 模板 / 4 retired + 新集合）；
 *   ② 0.2.2-rc.5 与 0.3.0-rc.2 两份 fixture 的分类差异：保护集、隐藏集、模板、新集合怎么变；
 *   ③ “退役包”与“移出保护表但仍在发布”的区分：
 *        - dsh-client-ui-settings-plugin-inventory：0.2.2 保护集（core）→ 0.3 起整包不再发布（本地退役记录，
 *          0.3 数据下 classifyBundle(..., { retiredSet }) 判 retired；生产路径不传 retiredSet 仍按三分区）；
 *        - dsh-experimental-terminal-bundle：0.2.2 HIDDEN（builtin）→ 0.3 移出 HIDDEN、仍在 OPTIONAL/
 *          EXPERIMENTAL/MORE（“移出保护表”但 non-retired）；
 *   ④ 动态 import 首选不变、0.2.2 官方模块（无新集合导出）仍走 official 分支（新集合按可选校验）。
 *
 * 用法：node test/test-bundles-03.mjs
 * 退出码：0 = 全绿；1 = 有 FAIL。
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import * as M from "../lib/bundles-official.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const loadFixture = (name) => JSON.parse(readFileSync(join(HERE, "fixtures", "bundles-official", name), "utf8"));
const fixture022 = loadFixture("0.2.2-rc.5.json");
const fixture030 = loadFixture("0.3.0-rc.2.json");

const failures = [];
const fail = (message) => failures.push(message);
const eq = (actual, expected, label) => {
	const a = JSON.stringify(actual);
	const b = JSON.stringify(expected);
	if (a !== b) fail(`${label}：期望 ${b}，实际 ${a}`);
};
const ok = (condition, label) => {
	if (!condition) fail(label);
};

/** 把 fixture（数组）转成官方模块的导出形状（Set + 模板对象），供 officialCatalog/validateOfficialModule 用。 */
const toModule = (fixture) => {
	const mod = {
		PROTECTED_PLUGINS: new Set(fixture.PROTECTED_PLUGINS),
		HIDDEN_BUNDLES: new Set(fixture.HIDDEN_BUNDLES),
		PROFILE_TEMPLATES: JSON.parse(JSON.stringify(fixture.PROFILE_TEMPLATES)),
		DEFAULT_PROFILE_BUNDLES: [...fixture.DEFAULT_PROFILE_BUNDLES]
	};
	for (const key of [
		"RETIRED_BUNDLES",
		"DESKTOP_ONLY_BUNDLES",
		"CONNECTOR_BUNDLES",
		"ON_DEMAND_BUNDLES",
		"OPTIONAL_BUNDLES",
		"EXTENSION_BUNDLES",
		"EXPERIMENTAL_BUNDLES",
		"MORE_BUNDLES"
	]) {
		if (Array.isArray(fixture[key])) mod[key] = new Set(fixture[key]);
	}
	if (fixture.INSTALLATION_OWNED_PROFILE_TUPLES !== void 0) {
		mod.INSTALLATION_OWNED_PROFILE_TUPLES = JSON.parse(JSON.stringify(fixture.INSTALLATION_OWNED_PROFILE_TUPLES));
	}
	return mod;
};

const sets = (fixture) => ({
	coreSet: M.DRYDOCK_LOCKED_CORE_PACKAGES,
	protectedSet: new Set(fixture.PROTECTED_PLUGINS),
	hiddenSet: new Set(fixture.HIDDEN_BUNDLES)
});

// ---- ① 静态回落副本 = 0.3.0-rc.2 逐字副本
{
	eq(M.FALLBACK_SNAPSHOT_VERSION, "0.3.0-rc.2", "FALLBACK_SNAPSHOT_VERSION");
	eq(M.FALLBACK_PROTECTED_PLUGINS, fixture030.PROTECTED_PLUGINS, "FALLBACK_PROTECTED_PLUGINS 应与 0.3 fixture 一致");
	eq(M.FALLBACK_HIDDEN_BUNDLES, fixture030.HIDDEN_BUNDLES, "FALLBACK_HIDDEN_BUNDLES 应与 0.3 fixture 一致");
	eq(M.FALLBACK_PROFILE_TEMPLATES, fixture030.PROFILE_TEMPLATES, "FALLBACK_PROFILE_TEMPLATES 应与 0.3 fixture 一致");
	eq(M.FALLBACK_DEFAULT_PROFILE_BUNDLES, fixture030.DEFAULT_PROFILE_BUNDLES, "FALLBACK_DEFAULT_PROFILE_BUNDLES 应与 0.3 fixture 一致");
	eq(M.FALLBACK_RETIRED_BUNDLES, fixture030.RETIRED_BUNDLES, "FALLBACK_RETIRED_BUNDLES 应与 0.3 fixture 一致");
	eq(M.FALLBACK_DESKTOP_ONLY_BUNDLES, fixture030.DESKTOP_ONLY_BUNDLES, "FALLBACK_DESKTOP_ONLY_BUNDLES 应与 0.3 fixture 一致");
	eq(M.FALLBACK_CONNECTOR_BUNDLES, fixture030.CONNECTOR_BUNDLES, "FALLBACK_CONNECTOR_BUNDLES 应与 0.3 fixture 一致");
	eq(M.FALLBACK_ON_DEMAND_BUNDLES, fixture030.ON_DEMAND_BUNDLES, "FALLBACK_ON_DEMAND_BUNDLES 应与 0.3 fixture 一致");
	eq(M.FALLBACK_OPTIONAL_BUNDLES, fixture030.OPTIONAL_BUNDLES, "FALLBACK_OPTIONAL_BUNDLES 应与 0.3 fixture 一致");
	eq(M.FALLBACK_EXTENSION_BUNDLES, fixture030.EXTENSION_BUNDLES, "FALLBACK_EXTENSION_BUNDLES 应与 0.3 fixture 一致");
	eq(M.FALLBACK_EXPERIMENTAL_BUNDLES, fixture030.EXPERIMENTAL_BUNDLES, "FALLBACK_EXPERIMENTAL_BUNDLES 应与 0.3 fixture 一致");
	eq(M.FALLBACK_MORE_BUNDLES, fixture030.MORE_BUNDLES, "FALLBACK_MORE_BUNDLES 应与 0.3 fixture 一致");
	eq(M.FALLBACK_INSTALLATION_OWNED_PROFILE_TUPLES, fixture030.INSTALLATION_OWNED_PROFILE_TUPLES, "FALLBACK_INSTALLATION_OWNED_PROFILE_TUPLES 应与 0.3 fixture 一致");
	eq(
		M.FALLBACK_RETIRED_BUNDLES,
		["@deepseek-ai/dsh-experimental-schedule-bundle", "@deepseek-ai/dsh-experimental-agent-team-profile", "@deepseek-ai/dsh-personalized-recommendations", "@deepseek-ai/dsh-deepseek-chat-import"],
		"0.3 RETIRED_BUNDLES 4 项"
	);
	ok(M.DRYDOCK_RETIRED_PACKAGES.includes("@deepseek-ai/dsh-client-ui-settings-plugin-inventory"), "drydock 本地退役记录应含 dsh-client-ui-settings-plugin-inventory");
	ok(!fixture030.PROTECTED_PLUGINS.includes("@deepseek-ai/dsh-client-ui-settings-plugin-inventory"), "0.3 保护集不应含 dsh-client-ui-settings-plugin-inventory");
	ok(fixture022.PROTECTED_PLUGINS.includes("@deepseek-ai/dsh-client-ui-settings-plugin-inventory"), "0.2.2 保护集应含 dsh-client-ui-settings-plugin-inventory");
	ok(!fixture030.HIDDEN_BUNDLES.includes("@deepseek-ai/dsh-experimental-terminal-bundle"), "0.3 隐藏集不应含 dsh-experimental-terminal-bundle");
	ok(fixture022.HIDDEN_BUNDLES.includes("@deepseek-ai/dsh-experimental-terminal-bundle"), "0.2.2 隐藏集应含 dsh-experimental-terminal-bundle");
}

// ---- ② validateOfficialModule：0.3 全形状 ok；0.2.2 老形状（无新集合）也 ok（可选）；坏类型整包失败
{
	const v030 = M.validateOfficialModule(toModule(fixture030));
	ok(v030.ok, `0.3 fixture 应校验通过：${v030.ok ? "" : v030.reason}`);
	if (v030.ok) {
		eq(v030.protected.size, 16, "0.3 protected 16");
		eq(v030.hidden.size, 11, "0.3 hidden 11");
		eq(Object.keys(v030.templates).length, 7, "0.3 模板 7");
		eq(v030.retired.size, 4, "0.3 retired 4");
		eq(v030.desktopOnly.size, 1, "0.3 desktopOnly 1");
		eq(v030.connector.size, 7, "0.3 connector 7");
		eq(v030.onDemand.size, 2, "0.3 onDemand 2");
		eq(v030.optional.size, 19, "0.3 optional 19");
		eq(v030.extension.size, 4, "0.3 extension 4");
		eq(v030.experimental.size, 19, "0.3 experimental 19");
		eq(v030.more.size, 12, "0.3 more 12");
		eq(v030.installationOwnedProfileTuples, fixture030.INSTALLATION_OWNED_PROFILE_TUPLES, "0.3 installationOwnedProfileTuples");
	}
	const v022 = M.validateOfficialModule(toModule(fixture022));
	ok(v022.ok, `0.2.2 fixture 应校验通过（新集合可选）：${v022.ok ? "" : v022.reason}`);
	if (v022.ok) {
		eq(v022.protected.size, 17, "0.2.2 protected 17");
		eq(v022.hidden.size, 8, "0.2.2 hidden 8");
		eq(Object.keys(v022.templates).length, 5, "0.2.2 模板 5");
		eq(v022.retired.size, 2, "0.2.2 导出 RETIRED_BUNDLES 2 项");
		eq(v022.optional.size, 16, "0.2.2 导出 OPTIONAL_BUNDLES 16 项");
		eq(v022.desktopOnly.size, 0, "0.2.2 无 DESKTOP_ONLY_BUNDLES 导出 → 空集");
		eq(v022.connector.size, 0, "0.2.2 无 CONNECTOR_BUNDLES 导出 → 空集");
		eq(v022.installationOwnedProfileTuples, fixture022.INSTALLATION_OWNED_PROFILE_TUPLES, "0.2.2 installationOwnedProfileTuples");
	}
	const badRetired = toModule(fixture030);
	badRetired.RETIRED_BUNDLES = "not-a-set";
	ok(M.validateOfficialModule(badRetired).ok === false, "坏 RETIRED_BUNDLES 类型应整包失败");
	const badTuples = toModule(fixture030);
	badTuples.INSTALLATION_OWNED_PROFILE_TUPLES = { headless: "not-a-list" };
	ok(M.validateOfficialModule(badTuples).ok === false, "坏 INSTALLATION_OWNED_PROFILE_TUPLES 应整包失败");
}

// ---- ③ officialCatalog：注入 loader 走 official；失败回落 0.3 静态副本；0.2.2 官方沿用旧四表
{
	const official030 = await M.officialCatalog({ loader: async () => toModule(fixture030) });
	eq(official030.source, "official", "0.3 模块应走 official");
	eq(official030.retired.size, 4, "0.3 catalog retired 4");
	eq(official030.optional.size, 19, "0.3 catalog optional 19");
	eq([...official030.discontinued], ["@deepseek-ai/dsh-client-ui-settings-plugin-inventory"], "catalog.discontinued 固定为 drydock 本地退役记录");

	const official022 = await M.officialCatalog({ loader: async () => toModule(fixture022) });
	eq(official022.source, "official", "0.2.2 模块应仍走 official");
	eq(official022.protected.size, 17, "0.2.2 official protected 17");
	eq(official022.retired.size, 2, "0.2.2 official retired 2");
	eq(official022.optional.size, 16, "0.2.2 official optional 16");
	eq(official022.desktopOnly.size, 0, "0.2.2 official desktopOnly 0");
	eq(official022.connector.size, 0, "0.2.2 official connector 0");

	const fallback = await M.officialCatalog({ loader: async () => { throw new Error("模拟：解析不到官方包"); } });
	eq(fallback.source, "fallback", "loader 抛错应回落");
	eq(fallback.snapshotVersion, "0.3.0-rc.2", "回落副本版本 0.3.0-rc.2");
	eq(fallback.protected.size, 16, "回落 protected 16");
	eq(fallback.hidden.size, 11, "回落 hidden 11");
	eq(Object.keys(fallback.templates).length, 7, "回落模板 7");
	eq(fallback.retired.size, 4, "回落 retired 4");
	eq(fallback.optional.size, 19, "回落 optional 19");
	eq(fallback.more.size, 12, "回落 more 12");
	eq(fallback.installationOwnedProfileTuples, fixture030.INSTALLATION_OWNED_PROFILE_TUPLES, "回落 installationOwnedProfileTuples");
	ok(typeof fallback.reason === "string" && fallback.reason.includes("模拟：解析不到官方包"), "回落 reason 应带可读原因");
}

// ---- ④ 两份 fixture 的分类：核心/隐藏/模板/新集合的版本差异
{
	const s022 = sets(fixture022);
	const s030 = sets(fixture030);
	eq(M.classifyBundle("@deepseek-ai/dsh-client-ui-settings-plugin-inventory", s022), "core", "0.2.2：settings-plugin-inventory 仍在保护集 → core");
	eq(M.classifyBundle("@deepseek-ai/dsh-client-ui-settings-plugin-inventory", s030), "builtin", "0.3：settings-plugin-inventory 不在保护/隐藏集 → builtin（生产路径不传 retiredSet）");
	eq(M.classifyBundle("@deepseek-ai/dsh-experimental-terminal-bundle", s022), "builtin", "0.2.2：terminal-bundle 在隐藏集 → builtin");
	eq(M.classifyBundle("@deepseek-ai/dsh-experimental-terminal-bundle", s030), "builtin", "0.3：terminal-bundle 不在隐藏集、origin=builtin → builtin");
	for (const name of ["@deepseek-ai/dsh-desktop-host", "@deepseek-ai/dsh-sdk-preset", "@deepseek-ai/dsh-cua-mcp", "@deepseek-ai/dsh-client-ui-exec-host"]) {
		eq(M.classifyBundle(name, s030), "builtin", `0.3 新 HIDDEN：${name} → builtin`);
	}
	eq(Object.keys(fixture022.PROFILE_TEMPLATES).sort().join(","), "acp,headless,sdk,sdk-minimal,web", "0.2.2 模板 5 键");
	eq(Object.keys(fixture030.PROFILE_TEMPLATES).sort().join(","), "acp,cua-mcp,headless,sdk,sdk-minimal,sdk-preset,web", "0.3 模板 7 键");
	eq(fixture030.PROFILE_TEMPLATES["sdk-preset"].bundles, ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-sdk-app", "@deepseek-ai/dsh-sdk-preset"], "0.3 sdk-preset 模板");
	eq(fixture030.PROFILE_TEMPLATES["cua-mcp"].bundles, ["@deepseek-ai/dsh-cua-mcp"], "0.3 cua-mcp 模板");
}

// ---- ⑤ “退役包” vs “移出保护表但仍在发布”
{
	const s030 = sets(fixture030);
	const retiredUnion = new Set([...fixture030.RETIRED_BUNDLES, ...M.DRYDOCK_RETIRED_PACKAGES]);
	const retiredNames = {
		retiredSet: new Set(fixture030.RETIRED_BUNDLES),
		discontinuedSet: new Set(M.DRYDOCK_RETIRED_PACKAGES)
	};
	// 0.3 数据下：退役包在显式 retiredSet 下判 retired（排在 protected/hidden 之后）
	eq(
		M.classifyBundle("@deepseek-ai/dsh-client-ui-settings-plugin-inventory", { ...s030, retiredSet: retiredUnion }),
		"retired",
		"settings-plugin-inventory（本地退役记录）在 0.3 数据 + retiredSet 下 → retired"
	);
	for (const name of fixture030.RETIRED_BUNDLES) {
		eq(M.classifyBundle(name, { ...s030, retiredSet: retiredUnion }), "retired", `官方 RETIRED：${name} → retired`);
		ok(M.isRetiredBundle(name, retiredNames), `官方 RETIRED：${name} isRetiredBundle=true`);
	}
	ok(M.isRetiredBundle("@deepseek-ai/dsh-client-ui-settings-plugin-inventory", retiredNames), "settings-plugin-inventory isRetiredBundle=true（drydock 本地退役记录）");
	// 0.2.2 数据下：仍在保护集的退役记录类包分类仍 core（旧宿主不能被改判）
	const retained = M.classifyBundle("@deepseek-ai/dsh-client-ui-settings-plugin-inventory", { ...sets(fixture022), retiredSet: retiredUnion });
	eq(retained, "core", "0.2.2 数据 + retiredSet：settings-plugin-inventory 仍受保护 → core（不倒退）");
	// terminal-bundle：移出保护表但仍在发布 → 不退役，出现在 OPTIONAL/EXPERIMENTAL/MORE
	ok(!M.isRetiredBundle("@deepseek-ai/dsh-experimental-terminal-bundle", retiredNames), "terminal-bundle 不是退役包");
	ok(fixture030.OPTIONAL_BUNDLES.includes("@deepseek-ai/dsh-experimental-terminal-bundle"), "terminal-bundle 在 0.3 OPTIONAL");
	ok(fixture030.EXPERIMENTAL_BUNDLES.includes("@deepseek-ai/dsh-experimental-terminal-bundle"), "terminal-bundle 在 0.3 EXPERIMENTAL");
	ok(fixture030.MORE_BUNDLES.includes("@deepseek-ai/dsh-experimental-terminal-bundle"), "terminal-bundle 在 0.3 MORE");
	eq(M.classifyBundle("@deepseek-ai/dsh-experimental-terminal-bundle", { ...s030, retiredSet: retiredUnion }), "builtin", "terminal-bundle（0.3 + retiredSet）仍非 retired → builtin");
	// 新集合的并集关系（0.3 官方各分组不是互斥的）
	for (const name of fixture030.EXTENSION_BUNDLES) ok(fixture030.OPTIONAL_BUNDLES.includes(name), `EXTENSION 应包含在 OPTIONAL：${name}`);
	for (const name of fixture030.DESKTOP_ONLY_BUNDLES) ok(fixture030.OPTIONAL_BUNDLES.includes(name), `DESKTOP_ONLY 应包含在 OPTIONAL：${name}`);
}

// ---- ⑥ wireOfficialCatalog：新集合 JSON 安全、旧对象缺字段时为空数组
{
	const wire = M.wireOfficialCatalog(M.fallbackOfficialCatalog());
	ok(Array.isArray(wire.retired) && wire.retired.length === 4, "wire.retired 4 项数组");
	ok(Array.isArray(wire.discontinued) && wire.discontinued.length === 1, "wire.discontinued 1 项数组");
	ok(Array.isArray(wire.optional) && wire.optional.length === 19, "wire.optional 19 项数组");
	eq(wire.templates["sdk-preset"].bundles, ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-sdk-app", "@deepseek-ai/dsh-sdk-preset"], "wire.templates sdk-preset");
	eq(wire.installationOwnedProfileTuples, fixture030.INSTALLATION_OWNED_PROFILE_TUPLES, "wire.installationOwnedProfileTuples");
	let jsonSafe = true;
	try {
		JSON.stringify(wire);
	} catch {
		jsonSafe = false;
	}
	ok(jsonSafe, "wireOfficialCatalog 结果应 JSON 安全");
	const oldWire = M.wireOfficialCatalog({ protected: new Set(["@deepseek-ai/dsh-a"]), hidden: new Set(), templates: {}, defaultProfileBundles: [], source: "official" });
	eq(oldWire.retired, [], "旧形状 wire.retired 空数组");
	eq(oldWire.optional, [], "旧形状 wire.optional 空数组");
	eq(oldWire.installationOwnedProfileTuples, {}, "旧形状 tuples 空对象");
	ok(oldWire.source === "official", "旧形状 source 保留");
}

// ---- ⑦ 1.0.x 核心区语义不变（drydock 自用锁定项）
{
	eq(M.DRYDOCK_LOCKED_CORE_PACKAGES, ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"], "DRYDOCK_LOCKED_CORE_PACKAGES 不变");
	for (const name of ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"]) {
		eq(M.classifyBundle(name, sets(fixture030)), "core", `核心区：${name} → core`);
	}
}

if (failures.length > 0) {
	console.error("test-bundles-03 FAIL:\n - " + failures.join("\n - "));
	process.exit(1);
}
console.log("test-bundles-03 OK: 0.3.0-rc.2 fallback（16/11/7/4 + 新集合）、0.2.2 fixture、退役 vs 移出保护表、official 动态 import 兼容全部通过");
