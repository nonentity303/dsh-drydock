// test-patch-inventory.mjs — T3（lib/patch-inventory.mjs + bin/drydock-upgrade.mjs）逐条自测。
// 用法: node test-patch-inventory.mjs        （退出码 0 = 全绿；1 = 有失败）
//
// 覆盖方案 §6.4 的 11 组（离线、零网络、零子进程；fixture 只用 os.tmpdir() 下的临时目录）：
//   1. 归属分类 + summary（drydock / legacy / foreign / flow-style / insert 块）
//   2. BOM patch 正常解析并记录 bomStripped
//   3. 坏 YAML → ok:false + 中文 issue，不崩；空 patch / 只有注释是合法空清点
//   4. anchorsFor：单命中 1 / 重复 2 / 行被删 0
//   5. countAnchorHits：`dsh-vision-router` 不误命中 `dsh-vision-router-pro`（前缀陷阱）
//   6. planReplay 无基线：只给当前清点，manual 为空或只含异常行
//   7. planReplay 有基线：丢失 → reapply + suggestedYaml 可解析；漂移 / 标记丢失 / 重复 → manual
//   8. 幂等：同一输入两次 planReplay digest 相同；两次 CLI 调用前后 profile 字节不变、digest 相同
//   9. .rescue-bak-* 备份被清点（stamp 解析、排序、官方 .bak-* 不计入）
//  10. CLI：--json 可解析且含 schema/inventory/plan；--help 0；不存在的 profile → 2；有失效 → 1
//  11. 只读断言：CLI / lib 源码里没有写盘调用，也不 import T1 的 host-descriptor
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { LEGACY_OWNER_MARKERS, OWNER_MARKER } from "../lib/rescue-profile.mjs";
import {
	PATCH_INVENTORY_SCHEMA,
	anchorsFor,
	countAnchorHits,
	inventoryPatches,
	parsePatchDocument,
	planReplay,
	replayDigest
} from "../lib/patch-inventory.mjs";
import { HELP_TEXT, main as upgradeMain } from "../bin/drydock-upgrade.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CJK = /[\u4e00-\u9fff]/;
const tmpRoots = [];

function tmpRoot(tag) {
	const dir = mkdtempSync(join(tmpdir(), `drydock-pi-${tag}-`));
	tmpRoots.push(dir);
	return dir;
}

function assert(cond, msg) {
	if (!cond) throw new Error(msg);
}
function assertEq(actual, expected, msg) {
	if (!Object.is(actual, expected)) throw new Error(`${msg}（期望 ${JSON.stringify(expected)}，实测 ${JSON.stringify(actual)}）`);
}
function assertDeepEq(actual, expected, msg) {
	const a = JSON.stringify(actual);
	const b = JSON.stringify(expected);
	if (a !== b) throw new Error(`${msg}（期望 ${b}，实测 ${a}）`);
}
function assertIncludes(haystack, needle, msg) {
	if (typeof haystack !== "string" || !haystack.includes(needle)) {
		throw new Error(`${msg}（未找到 ${JSON.stringify(needle)}，实测 ${JSON.stringify(haystack).slice(0, 400)}）`);
	}
}
function assertCn(text, label) {
	assert(typeof text === "string" && text.trim() !== "", `${label}：文本为空`);
	assert(CJK.test(text), `${label}：不是中文（${text}）`);
	assert(text.length >= 8, `${label}：过短（${text}）`);
}

// ---------------------------------------------------------------- fixture 文本

/** 带当前归属标记的行（不含末尾换行）。 */
function ownedRow(id, name, disabled = false) {
	return `# ${OWNER_MARKER}\n- id: ${JSON.stringify(id)}\n  name: ${JSON.stringify(name)}\n  disabled: ${disabled}`;
}
/** 带旧包名标记的行（不含末尾换行）。 */
function legacyRow(id, name) {
	return `# ${LEGACY_OWNER_MARKERS[0]}\n- id: ${JSON.stringify(id)}\n  name: ${JSON.stringify(name)}\n  disabled: false`;
}
/** 用户/第三方行（无归属标记，不含末尾换行）。 */
function foreignRow(id, name) {
	const lines = [];
	if (id !== undefined) lines.push(`- id: ${JSON.stringify(id)}`);
	if (name !== undefined) lines.push(`  name: ${JSON.stringify(name)}`);
	lines.push("  disabled: false");
	return lines.join("\n");
}
/** flow-style 行（YAML JSON 风格，不含末尾换行）。 */
function flowRow(id, name) {
	return `- {id: ${JSON.stringify(id)}, name: ${JSON.stringify(name)}, disabled: false}`;
}
/** 把多个行块拼成 patch 文本。 */
function patchOf(...chunks) {
	return `${chunks.join("\n")}\n`;
}

/** 建临时 profile 目录；patch 为 null 时不写文件。 */
function makeProfile(tag, { patch = null, files = {} } = {}) {
	const dir = tmpRoot(tag);
	if (patch !== null) writeFileSync(join(dir, "cordis.patch.yml"), patch, "utf8");
	for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text, "utf8");
	return dir;
}

/** 进程内抓 CLI 的 stdout/stderr（不 spawn 子进程）。 */
function capture() {
	const stdoutChunks = [];
	const stderrChunks = [];
	return {
		io: { out: (text) => stdoutChunks.push(text), err: (text) => stderrChunks.push(text) },
		stdout: () => stdoutChunks.join(""),
		stderr: () => stderrChunks.join("")
	};
}

function readBytes(file) {
	return readFileSync(file);
}

// ---------------------------------------------------------------- 组定义

const groups = [];
function group(name, fn) {
	groups.push({ name, fn });
}

// ---------------------------------------------------------------- 1. 归属分类 + summary
group("1) 归属分类：drydock / legacy / foreign / flow-style / insert 块 + summary 正确", () => {
	const patch = patchOf(
		"# 顶部说明：不是归属标记",
		ownedRow("drydock", "dsh-drydock"),
		legacyRow("old-free-search", "dsh-free-search"),
		foreignRow("user-own", "dsh-user-own"),
		flowRow("flow-style", "dsh-flow"),
		'- insert:\n    - id: "nested"\n      name: "dsh-nested"'
	);
	const parsed = parsePatchDocument(patch);
	assertEq(parsed.ok, true, "合法 patch 应解析成功");
	assertEq(parsed.rows.length, 5, "顶层 5 条（4 行 + 1 个 insert 块）");
	assertEq(parsed.bomStripped, false, "无 BOM");

	const [dock, legacy, foreign, flow, block] = parsed.rows;
	assertEq(dock.owner, "drydock", "带 OWNER_MARKER 的行归 drydock");
	assertEq(dock.ownerMarker, OWNER_MARKER, "ownerMarker 记录命中的标记原文");
	assertEq(dock.id, "drydock", "id");
	assertEq(dock.name, "dsh-drydock", "name");
	assertEq(dock.disabled, false, "disabled");
	assertEq(dock.kind, "row", "kind");
	assert(dock.lineStart > 0 && dock.lineEnd >= dock.lineStart, "行号有效");
	assertIncludes(dock.raw, '- id: "drydock"', "raw 是整行原文（含顶层 -）");
	assertEq(dock.partition, "core", "partition 复用 classifyRow 口径（drydock 是核心 configId）");

	assertEq(legacy.owner, "legacy", "旧标记归 legacy");
	assertEq(legacy.ownerMarker, LEGACY_OWNER_MARKERS[0], "legacy ownerMarker");

	assertEq(foreign.owner, "foreign", "无标记的普通行归 foreign");
	assertEq(foreign.ownerMarker, null, "foreign 没有标记");
	assertEq(foreign.partition, "third-party", "partition 三分区");

	assertEq(flow.owner, "foreign", "flow-style 行也能解析并归 foreign");
	assertEq(flow.name, "dsh-flow", "flow-style 的 name");
	assertEq(flow.kind, "row", "flow-style 是 row");

	assertEq(block.kind, "block", "insert 块是 block");
	assertEq(block.owner, "unknown", "无法归属到具体包的块是 unknown");
	assertIncludes(block.raw, "insert", "block raw 含 insert");

	const dir = makeProfile("classify", { patch });
	const inventory = inventoryPatches({ profileDir: dir });
	assertEq(inventory.ok, true, "清点成功");
	assertEq(inventory.schema, PATCH_INVENTORY_SCHEMA, "schema");
	assertEq(inventory.file, join(dir, "cordis.patch.yml"), "file 是绝对路径");
	assertDeepEq(inventory.summary, { total: 5, own: 1, legacy: 1, foreign: 2, unknown: 1, disabled: 0 }, "summary 计数");
	assertEq(inventory.backups.length, 0, "没有备份");
	const nested = inventory.issues.find((issue) => issue.code === "nested-block-rows");
	assert(Boolean(nested), "insert 块里的 id/name 条目必须有告警");
	assertCn(nested.message, "nested-block-rows.message");
});

// ---------------------------------------------------------------- 2. BOM
group("2) BOM patch：正常解析并记录 bomStripped", () => {
	const text = `\uFEFF${patchOf(ownedRow("drydock", "dsh-drydock"))}`;
	const parsed = parsePatchDocument(text);
	assertEq(parsed.ok, true, "带 BOM 也要解析成功");
	assertEq(parsed.bomStripped, true, "parsePatchDocument.bomStripped");
	assertEq(parsed.rows.length, 1, "行数");
	assertEq(parsed.rows[0].owner, "drydock", "归属判定不受 BOM 影响");

	const dir = makeProfile("bom", { patch: text });
	const inventory = inventoryPatches({ profileDir: dir });
	assertEq(inventory.ok, true, "清点成功");
	assertEq(inventory.bomStripped, true, "inventory.bomStripped");
	assert(inventory.issues.some((issue) => issue.code === "patch-bom"), "BOM 必须进告警（不静默）");
});

// ---------------------------------------------------------------- 3. 坏 YAML / 空 patch
group("3) 坏 YAML → ok:false + 中文 issue，不崩；空 patch / 只有注释视为合法空清点", () => {
	const notSequence = parsePatchDocument("plugins:\n  dsh-x:\n    enabled: true\n");
	assertEq(notSequence.ok, false, "顶层是映射时必须失败");
	assert(notSequence.errors.length > 0, "要有错误");
	assertCn(notSequence.errors[0], "顶层不是数组的报错");

	const broken = parsePatchDocument("- id: a\n  name: [unclosed\n");
	assertEq(broken.ok, false, "语法错必须失败");
	assert(broken.errors.length > 0, "语法错要有错误");
	assertCn(broken.errors[0], "语法错报错");

	const dir = makeProfile("bad-yaml", { patch: "plugins:\n  dsh-x:\n    enabled: true\n" });
	const inventory = inventoryPatches({ profileDir: dir });
	assertEq(inventory.ok, false, "坏 patch 的清点 ok:false");
	assert(inventory.issues.some((issue) => issue.code === "patch-parse-error"), "要有 patch-parse-error");
	assert(inventory.issues.every((issue) => typeof issue.message === "string" && CJK.test(issue.message)), "issue 全中文");
	assertEq(inventory.rows.length, 0, "坏 patch 不产出半截行");

	const empty = parsePatchDocument("");
	assertEq(empty.ok, true, "空 patch 合法");
	assertEq(empty.empty, true, "empty 标记");
	assertEq(empty.rows.length, 0, "空 patch 没有行");

	const commentsOnly = parsePatchDocument("# 只有注释\n# 没有条目\n");
	assertEq(commentsOnly.ok, true, "只有注释合法");
	assertEq(commentsOnly.empty, true, "只有注释 = 空 patch");

	const emptyDir = makeProfile("empty-patch", { patch: "" });
	const emptyInventory = inventoryPatches({ profileDir: emptyDir });
	assertEq(emptyInventory.ok, true, "空 patch 的清点 ok:true");
	assertEq(emptyInventory.summary.total, 0, "0 条");

	const missingDir = makeProfile("missing-patch");
	const missingInventory = inventoryPatches({ profileDir: missingDir });
	assertEq(missingInventory.ok, true, "没有 patch 文件不是清点失败");
	assert(missingInventory.issues.some((issue) => issue.code === "patch-missing"), "要报 patch-missing");
});

// ---------------------------------------------------------------- 4. anchorsFor
group("4) anchorsFor：单命中 1 / 重复行 2 / 行被删 0", () => {
	const singleText = patchOf(ownedRow("a", "pkg-a"), foreignRow("b", "pkg-b"));
	const singleRows = parsePatchDocument(singleText).rows;
	const single = anchorsFor(singleRows);
	const rowA = single.find((item) => item.row.id === "a");
	assertEq(rowA.anchor, "id:a|name:pkg-a", "锚点格式");
	assertEq(rowA.hits, 1, "行集合内单命中 1");
	assertEq(rowA.matched, true, "matched");
	assertEq(rowA.withinRows, 1, "withinRows");
	assertEq(rowA.parts.length, 2, "两段锚点");

	const dupText = patchOf(ownedRow("a", "pkg-a"), ownedRow("a", "pkg-a"));
	const dup = anchorsFor(parsePatchDocument(dupText).rows);
	assertEq(dup.length, 2, "两条重复行都在");
	assertEq(dup[0].hits, 2, "重复行命中 2");
	assertEq(dup[1].hits, 2, "重复行命中 2");

	// 行被删：拿一行当锚点去数"没有它"的文本 → 0
	const without = patchOf(foreignRow("b", "pkg-b"));
	const deleted = anchorsFor([{ id: "a", name: "pkg-a" }], without);
	assertEq(deleted[0].hits, 0, "行被删 = 0");
	assertEq(deleted[0].matched, false, "被删行 matched false");

	// 文本里也重复时，按文本计 2（覆盖 countAnchorHits 路径）
	const textDup = anchorsFor([{ id: "a", name: "pkg-a" }], dupText);
	assertEq(textDup[0].hits, 2, "文本内重复 = 2");
});

// ---------------------------------------------------------------- 5. 前缀陷阱
group("5) countAnchorHits：dsh-vision-router 不误命中 dsh-vision-router-pro（前缀陷阱）", () => {
	const proText = patchOf(foreignRow("vision-router-pro", "dsh-vision-router-pro"));
	const exactText = patchOf(foreignRow("vision-router", "dsh-vision-router"));
	assertEq(countAnchorHits(proText, "name:dsh-vision-router"), 0, "name 前缀不得误命中");
	assertEq(countAnchorHits(exactText, "name:dsh-vision-router"), 1, "整值相等命中 1");
	assertEq(countAnchorHits(proText, "id:vision-router"), 0, "id 前缀不得误命中");
	assertEq(countAnchorHits(patchOf(foreignRow("vision-router", "dsh-vision-router")), "id:vision-router"), 1, "id 整值命中");

	// 复合锚点要求**全部段**都命中；只对一半算 0（那是漂移，交给人工）
	assertEq(countAnchorHits(patchOf(foreignRow("a", "pkg-other")), "id:a|name:pkg-a"), 0, "复合锚点部分命中 = 0");
	assertEq(countAnchorHits(patchOf(ownedRow("a", "pkg-a")), "id:a|name:pkg-a"), 1, "复合锚点全中 = 1");

	// 非法输入不抛
	assertEq(countAnchorHits("", "id:a"), 0, "空文本 = 0");
	assertEq(countAnchorHits("not: [a", "id:a"), 0, "坏 YAML = 0");
	assertEq(countAnchorHits(patchOf(foreignRow("a")), ""), 0, "空锚点 = 0");
	assertEq(countAnchorHits(123, "id:a"), 0, "非字符串文本 = 0");
});

// ---------------------------------------------------------------- 6. planReplay 无基线
group("6) planReplay 无基线：只给当前清点，manual 为空或只含异常行", () => {
	const dir = makeProfile("plan-nobase", { patch: patchOf(ownedRow("a", "pkg-a"), legacyRow("b", "pkg-b")) });
	const inventory = inventoryPatches({ profileDir: dir });
	const plan = planReplay({ inventory });
	assertEq(plan.schema, "drydock-patch-replay/1", "重放计划 schema");
	assertEq(plan.idempotent, true, "idempotent 恒 true（只读）");
	assertEq(plan.baseline.provided, false, "未提供基线");
	assertEq(plan.summary.reapply, 0, "无基线不产生 reapply");
	assertEq(plan.summary.manual, 0, "没有异常行时 manual 为空");
	assertEq(plan.manual.length, 0, "manual 数组为空");
	assert(plan.plan.every((entry) => entry.action === "keep"), "全部 keep");
	assertEq(plan.summary.keep, 2, "两条归属行");

	// 重复归属行是异常 → 只能在人工清单里提示
	const dupDir = makeProfile("plan-nobase-dup", { patch: patchOf(ownedRow("a", "pkg-a"), ownedRow("a", "pkg-a")) });
	const dupPlan = planReplay({ inventory: inventoryPatches({ profileDir: dupDir }) });
	assertEq(dupPlan.summary.manual, 1, "重复行 → 1 条 manual");
	assertIncludes(dupPlan.manual[0].reason, "重复行", "manual 理由点明重复行");
	assertCn(dupPlan.manual[0].reason, "重复行理由");

	// 同一输入两次 → digest 相同
	assertEq(replayDigest(plan), replayDigest(planReplay({ inventory })), "同输入 digest 稳定");
	assertEq(replayDigest(dupPlan), replayDigest(planReplay({ inventory: inventoryPatches({ profileDir: dupDir }) })), "重复行计划 digest 也稳定");
});

// ---------------------------------------------------------------- 7. planReplay 有基线
group("7) planReplay 有基线：丢失 → reapply + suggestedYaml 可解析；漂移 / 标记丢失 / 重复 → manual", () => {
	const beforeDir = makeProfile("plan-before", {
		patch: patchOf(ownedRow("a", "pkg-a"), ownedRow("b", "pkg-b"), ownedRow("c", "pkg-c"))
	});
	const baseline = inventoryPatches({ profileDir: beforeDir });
	assertEq(baseline.summary.own, 3, "基线 3 条归属行");

	// c 被删；b 的 name 被改写（id 还在 → 漂移）；a 完好；d 是新增
	const afterDir = makeProfile("plan-after", {
		patch: patchOf(ownedRow("a", "pkg-a"), ownedRow("b", "pkg-b-renamed"), ownedRow("d", "pkg-d"))
	});
	const after = inventoryPatches({ profileDir: afterDir });
	const plan = planReplay({ inventory: after, baseline });
	assertEq(plan.summary.keep, 2, "a + 新增的 d");
	assertEq(plan.summary.reapply, 1, "c 丢失 → reapply");
	assertEq(plan.summary.manual, 1, "b 漂移 → manual");

	const reapply = plan.plan.find((entry) => entry.action === "reapply");
	assertEq(reapply.row.id, "c", "reapply 的是 c");
	assertIncludes(reapply.reason, "归属行丢失", "reapply 理由");
	assertIncludes(reapply.suggestedYaml, OWNER_MARKER, "建议片段带当前归属标记");
	const yamlParsed = parsePatchDocument(reapply.suggestedYaml);
	assertEq(yamlParsed.ok, true, "suggestedYaml 必须是可解析 YAML");
	assertEq(yamlParsed.rows.length, 1, "建议片段一条");
	assertEq(yamlParsed.rows[0].id, "c", "建议片段 id 正确");
	assertEq(yamlParsed.rows[0].name, "pkg-c", "建议片段 name 正确");
	assertEq(yamlParsed.rows[0].owner, "drydock", "建议片段带标记 → 归属 drydock");

	const manual = plan.manual.find((entry) => entry.row.id === "b");
	assertIncludes(manual.reason, "锚点漂移", "漂移理由");
	assertIncludes(manual.suggestedYaml, OWNER_MARKER, "人工清单也给可读片段");

	// 归属标记被抹掉：行还在但 owner=foreign → manual（不得算 keep）
	const strippedDir = makeProfile("plan-stripped", {
		patch: patchOf(ownedRow("a", "pkg-a"), ownedRow("b", "pkg-b"), foreignRow("c", "pkg-c"))
	});
	const strippedPlan = planReplay({ inventory: inventoryPatches({ profileDir: strippedDir }), baseline });
	const lost = strippedPlan.manual.find((entry) => entry.row.id === "c");
	assert(Boolean(lost), "标记丢失必须进人工清单");
	assertIncludes(lost.reason, "归属标记丢失", "标记丢失理由");
	assertEq(strippedPlan.summary.reapply, 0, "标记丢失不应被当成可自动重放");

	// 重复行：同一锚点命中 2 次 → manual
	const dupDir = makeProfile("plan-dup", {
		patch: patchOf(ownedRow("a", "pkg-a"), ownedRow("c", "pkg-c"), ownedRow("c", "pkg-c"))
	});
	const dupPlan = planReplay({ inventory: inventoryPatches({ profileDir: dupDir }), baseline });
	const dupManual = dupPlan.manual.find((entry) => entry.row.id === "c");
	assert(Boolean(dupManual), "重复行必须进人工清单");
	assertIncludes(dupManual.reason, "重复行", "重复行理由");

	// 基线也接受 CLI --json 的信封形态
	const envelope = JSON.parse(JSON.stringify({ schema: PATCH_INVENTORY_SCHEMA, host: {}, inventory: baseline, plan: {} }));
	const envelopePlan = planReplay({ inventory: after, baseline: envelope });
	assertEq(envelopePlan.summary.reapply, 1, "信封形态的基线可用");

	// 状态变化不是丢失：keep + 理由说明
	const toggledDir = makeProfile("plan-toggle", { patch: patchOf(ownedRow("a", "pkg-a", true), ownedRow("b", "pkg-b"), ownedRow("c", "pkg-c")) });
	const toggledPlan = planReplay({ inventory: inventoryPatches({ profileDir: toggledDir }), baseline });
	assert(toggledPlan.plan.some((entry) => entry.row.id === "a" && entry.action === "keep" && entry.reason.includes("开关状态")), "状态变化走 keep 且理由说明");

	// 基线不可用 → 明确报 issue（CLI 会转退出码 2）
	const unusable = planReplay({ inventory: after, baseline: { hello: "world" } });
	assertEq(unusable.baseline.usable, false, "坏基线不可用");
	assert(unusable.issues.some((issue) => issue.code === "baseline-unusable"), "baseline-unusable issue");
});

// ---------------------------------------------------------------- 8. 幂等（库 + CLI 真断言字节）
group("8) 幂等：两次 planReplay digest 相同；两次 CLI 调用前后 profile 字节不变、digest 相同", async () => {
	const base = tmpRoot("idem");
	const profile = join(base, "profiles", "web");
	mkdirSync(profile, { recursive: true });
	const patchPath = join(profile, "cordis.patch.yml");
	const patchText = patchOf(ownedRow("a", "pkg-a"), legacyRow("b", "pkg-b"), foreignRow("u", "pkg-u"));
	writeFileSync(patchPath, patchText, "utf8");
	const baselinePath = join(base, "before.json");
	const beforeInventory = inventoryPatches({ profileDir: profile });
	writeFileSync(baselinePath, JSON.stringify(beforeInventory, null, 2), "utf8");

	const bytesBefore = readBytes(patchPath);
	const mtimeBefore = statSync(patchPath).mtimeMs;

	const first = capture();
	const code1 = await upgradeMain(["--profile", profile, "--json", "--baseline", baselinePath], first.io);
	assertEq(code1, 0, "基线一致 → 退出码 0");
	const second = capture();
	const code2 = await upgradeMain(["--profile", profile, "--json", "--baseline", baselinePath], second.io);
	assertEq(code2, 0, "第二次退出码也 0");

	const bytesAfter = readBytes(patchPath);
	assertEq(bytesAfter.equals(bytesBefore), true, "两次 CLI 调用后 patch 字节必须完全不变");
	assertEq(statSync(patchPath).mtimeMs, mtimeBefore, "mtime 不变");
	assertEq(existsSync(baselinePath), true, "基线文件仍在（没有被改写）");

	const payload1 = JSON.parse(first.stdout());
	const payload2 = JSON.parse(second.stdout());
	assertEq(payload1.digest, payload2.digest, "两次运行的 plan digest 相同");
	assertDeepEq(payload1.plan, payload2.plan, "两次运行的 plan 结构一致");
	assertEq(payload1.digest.length, 64, "sha256 hex 长度");

	// 库层：同一输入两次 → digest 相同
	const inventory = inventoryPatches({ profileDir: profile });
	const digestA = replayDigest(planReplay({ inventory, baseline: beforeInventory }));
	const digestB = replayDigest(planReplay({ inventory, baseline: beforeInventory }));
	assertEq(digestA, digestB, "库层 digest 幂等");
});

// ---------------------------------------------------------------- 9. 备份清点
group("9) .rescue-bak-* 备份被清点（stamp 解析 / 排序 / 官方 .bak-* 不计入）", () => {
	const older = 1764000000000;
	const newer = 1764500000000;
	const dir = makeProfile("backups", {
		patch: patchOf(ownedRow("a", "pkg-a")),
		files: {
			[`cordis.patch.yml.rescue-bak-${older}`]: patchOf(ownedRow("a", "pkg-a"), legacyRow("b", "pkg-b")),
			[`cordis.patch.yml.rescue-bak-${newer}`]: patchOf(ownedRow("c", "pkg-c")),
			"cordis.patch.yml.rescue-bak-not-a-date": patchOf(ownedRow("d", "pkg-d")),
			[`cordis.patch.yml.bak-${older}`]: patchOf(ownedRow("x", "pkg-x")),
			"cordis.patch.yml.rescue-bak-broken": "plugins:\n  dsh-x:\n    enabled: true\n"
		}
	});
	const inventory = inventoryPatches({ profileDir: dir });
	assertEq(inventory.ok, true, "备份坏了不影响当前清点");
	assertEq(inventory.backups.length, 4, "只清点 4 个 rescue-bak（官方 .bak-* 不计入）");
	assert(inventory.backups.every((backup) => backup.name.includes(".rescue-bak-")), "名字都必须是写前备份");
	assertEq(inventory.backups[0].stampValue, newer, "新的备份排最前");
	assertEq(inventory.backups[0].stampIso, new Date(newer).toISOString(), "stamp 转 ISO");
	assertEq(inventory.backups[0].summary.own, 1, "备份行清点");
	assert(inventory.backups[0].rows.length, 1, "备份行数组");
	assert(inventory.backups[0].bytes > 0, "备份字节数");
	assert(inventory.backups[0].lines > 0, "备份行数");

	const olderItem = inventory.backups.find((backup) => backup.stampValue === older && backup.name.includes("rescue-bak"));
	assert(Boolean(olderItem), "旧备份也在");
	assertEq(olderItem.summary.own, 1, "旧备份 drydock 行");
	assertEq(olderItem.summary.legacy, 1, "旧备份 legacy 行");

	const unknownStamp = inventory.backups.find((backup) => backup.stamp === "not-a-date");
	assert(Boolean(unknownStamp), "无法解析的 stamp 也要列出");
	assertEq(unknownStamp.stampIso, null, "无法解析的 stamp → iso null（不编时间）");
	assertEq(unknownStamp.summary.own, 1, "它仍被行清点");

	const broken = inventory.backups.find((backup) => backup.name.endsWith("rescue-bak-broken"));
	assertEq(broken.ok, false, "坏备份 ok:false");
	assert(broken.errors.length > 0, "坏备份给错误");
	assert(inventory.issues.some((issue) => issue.code === "backup-parse-error"), "坏备份要进告警");

	const noBackup = makeProfile("backups-none", { patch: patchOf(ownedRow("a", "pkg-a")) });
	assertEq(inventoryPatches({ profileDir: noBackup }).backups.length, 0, "没有备份时为空数组");
});

// ---------------------------------------------------------------- 10. CLI
group("10) CLI：--json 可解析 / --help 0 / 不存在 profile → 2 / 有失效行 → 1 / 用法错误 → 2", async () => {
	const base = tmpRoot("cli");
	const profile = join(base, "profiles", "web");
	mkdirSync(profile, { recursive: true });
	const patchPath = join(profile, "cordis.patch.yml");
	writeFileSync(patchPath, patchOf(ownedRow("a", "pkg-a"), legacyRow("b", "pkg-b")), "utf8");
	const baselinePath = join(base, "before.json");
	const baseline = inventoryPatches({ profileDir: profile });
	writeFileSync(baselinePath, JSON.stringify(baseline, null, 2), "utf8");

	// 完好 → 0 + 机读字段
	const okRun = capture();
	const okCode = await upgradeMain(["--profile", profile, "--json", "--host-version", "9.9.9-test"], okRun.io);
	assertEq(okCode, 0, "全部完好 → 退出码 0");
	const payload = JSON.parse(okRun.stdout());
	assertEq(payload.schema, PATCH_INVENTORY_SCHEMA, "输出信封 schema");
	for (const key of ["schema", "host", "inventory", "plan", "anchors", "digest"]) assert(key in payload, `缺少字段 ${key}`);
	assertEq(payload.host.version, "9.9.9-test", "--host-version 覆盖");
	assertEq(payload.host.override, true, "override 标记");
	assertEq(payload.inventory.schema, PATCH_INVENTORY_SCHEMA, "inventory.schema");
	assertEq(payload.plan.summary.reapply, 0, "没有重放项");
	assertEq(payload.anchors.length, 2, "两条归属行的锚点");

	// --help → 0
	const helpRun = capture();
	const helpCode = await upgradeMain(["--help"], helpRun.io);
	assertEq(helpCode, 0, "--help 退出码 0");
	assertIncludes(helpRun.stdout(), "退出码", "帮助里要有退出码说明");
	assertIncludes(helpRun.stdout(), "--baseline", "帮助里要有 --baseline");
	assertEq(HELP_TEXT, helpRun.stdout(), "导出的 HELP_TEXT 与实际输出一致");

	// profile 不存在 → 2 + 中文
	const missingRun = capture();
	const missingCode = await upgradeMain(["--profile", join(base, "nope")], missingRun.io);
	assertEq(missingCode, 2, "profile 不存在 → 退出码 2");
	assertCn(missingRun.stderr(), "profile 不存在的报错");
	assertIncludes(missingRun.stderr(), "profile 目录不存在", "具体原因");

	// 有失效行 → 1（c 在基线里有、当前没有）
	const beforeMore = makeProfile("cli-before", { patch: patchOf(ownedRow("a", "pkg-a"), ownedRow("c", "pkg-c")) });
	const beforePath = join(base, "before-more.json");
	writeFileSync(beforePath, JSON.stringify(inventoryPatches({ profileDir: beforeMore }), null, 2), "utf8");
	const lostRun = capture();
	const lostCode = await upgradeMain(["--profile", profile, "--baseline", beforePath], lostRun.io);
	assertEq(lostCode, 1, "有 reapply → 退出码 1");
	assertIncludes(lostRun.stdout(), "[reapply]", "文本输出含 reapply");
	assertIncludes(lostRun.stdout(), "建议片段", "文本输出含建议片段");
	assertIncludes(lostRun.stdout(), "退出码 1", "结论里写退出码");

	const lostJson = capture();
	const lostJsonCode = await upgradeMain(["--profile", profile, "--baseline", beforePath, "--json"], lostJson.io);
	assertEq(lostJsonCode, 1, "JSON 模式同样退出码 1");
	const lostPayload = JSON.parse(lostJson.stdout());
	assertEq(lostPayload.plan.summary.reapply, 1, "JSON 里能看到 reapply");

	// 用法错误 → 2
	for (const argv of [["--wat"], ["--profile"], ["--baseline"]]) {
		const run = capture();
		const code = await upgradeMain(argv, run.io);
		assertEq(code, 2, `用法错误 ${JSON.stringify(argv)} → 2`);
		assertCn(run.stderr(), `用法错误 ${JSON.stringify(argv)} 的中文报错`);
	}

	// 基线文件不可用 → 2
	const noBaselineFile = capture();
	assertEq(await upgradeMain(["--profile", profile, "--baseline", join(base, "no-such.json")], noBaselineFile.io), 2, "基线不存在 → 2");
	assertCn(noBaselineFile.stderr(), "基线不存在的报错");

	const badBaselinePath = join(base, "bad.json");
	writeFileSync(badBaselinePath, "{not json", "utf8");
	const badBaseline = capture();
	assertEq(await upgradeMain(["--profile", profile, "--baseline", badBaselinePath], badBaseline.io), 2, "坏基线 JSON → 2");
	assertCn(badBaseline.stderr(), "坏基线的报错");
	assertIncludes(badBaseline.stderr(), "不是合法 JSON", "具体原因");

	// patch 坏掉 → 2（环境不可读）
	const badPatch = makeProfile("cli-badpatch", { patch: "plugins:\n  x: true\n" });
	const badPatchRun = capture();
	assertEq(await upgradeMain(["--profile", badPatch], badPatchRun.io), 2, "坏 patch → 2");
	assertCn(badPatchRun.stderr(), "坏 patch 的报错");
});

// ---------------------------------------------------------------- 11. 只读源码断言
group("11) 只读断言：CLI / lib 源码没有写盘调用，也不 import T1 的 host-descriptor", () => {
	const cliSource = readFileSync(join(ROOT, "bin", "drydock-upgrade.mjs"), "utf8");
	const libSource = readFileSync(join(ROOT, "lib", "patch-inventory.mjs"), "utf8");
	const writeCall = /\b(writeFileSync|appendFileSync|renameSync|rmSync|rmdirSync|unlinkSync|copyFileSync|mkdirSync|openSync|writeSync|createWriteStream|truncateSync|chmodSync)\b/;
	const writeCallFound = writeCall.exec(cliSource);
	assertEq(writeCallFound, null, `CLI 源码不得出现写盘 API${writeCallFound ? `（命中 ${writeCallFound[1]}）` : ""}`);
	const libWriteFound = writeCall.exec(libSource);
	assertEq(libWriteFound, null, `lib 源码不得出现写盘 API${libWriteFound ? `（命中 ${libWriteFound[1]}）` : ""}`);

	const fsImport = /import\s*\{([^}]+)\}\s*from\s*"node:fs"/.exec(cliSource);
	assert(Boolean(fsImport), "CLI 应从 node:fs 显式 import");
	const imported = fsImport[1].split(",").map((name) => name.trim()).filter(Boolean);
	for (const name of imported) assert(["readFileSync", "existsSync", "realpathSync"].includes(name), `node:fs 只允许读取函数，实测包含 ${name}`);

	assert(!cliSource.includes("host-descriptor"), "CLI 不得 import T1 的 lib/host-descriptor.mjs");
	assert(!/\bchild_process\b|\bspawn\s*\(|\bexecSync\b|\bfork\s*\(/.test(cliSource), "CLI 不得 spawn 子进程");
	assert(!/\bfetch\s*\(|node:https?|require\("https?"\)/.test(cliSource), "CLI 不得联网");
	assertIncludes(cliSource, "probeHostVersion", "宿主版本必须走 probeHostVersion");
	assertIncludes(cliSource, "planReplay", "CLI 必须复用 lib/patch-inventory.mjs");
});

// ---------------------------------------------------------------- 汇总

let passed = 0;
let failed = 0;
for (const { name, fn } of groups) {
	try {
		await fn();
		passed += 1;
		console.log(`RESULT: PASS - ${name}`);
	} catch (error) {
		failed += 1;
		console.error(`RESULT: FAIL - ${name}\n   ${error && error.stack ? error.stack.split("\n").slice(0, 5).join("\n   ") : error}`);
	}
}

try {
	for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true });
} catch {
	/* 临时目录清理失败不影响结论 */
}

if (failed > 0) {
	console.error(`\nRESULT: FAIL — T3 补丁清点 + 重放计划：${failed} 组失败 / ${passed + failed} 组`);
	process.exit(1);
}
console.log(`\nRESULT: PASS — T3 补丁清点 + 重放计划（${passed} 组断言全部通过）`);
process.exit(0);
