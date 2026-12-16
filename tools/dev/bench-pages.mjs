#!/usr/bin/env node
/**
 * bench-pages.mjs — drydock 1.1.4 性能收口的「基准与证据」脚本（纯 Node，无第三方依赖；不改任何业务代码）。
 *
 * 一条命令产出可贴进复核包的证据表，覆盖：
 *   A1 自更新状态：同一份夹具（临时 DSH_HOME + pending 状态）下，`readSelfUpdateStatus()` 进程内 200 次的
 *      中位/P95，对比 `node bin/drydock-update.mjs --status --json` spawn 3–5 次的中位；并把两边
 *      state/prompt/canApply/channel/currentVersion 逐字段对拍（同源检查）。
 *   A3 snapshot 冷/热：用本仓库 node_modules 的真实包名造 120 个 loader 条目（与 test-bundle.mjs P-02 同款夹具），
 *      计时 `snapshot()` 冷（`__internals.resetReadmeIntroCache()` 后）与热（连续第二次），并用「给 node:fs 打计数补丁
 *      + `syncBuiltinESMExports()`」统计热路径的文件探测次数（P-02 的口径：existsSync + statSync）。
 *   A4 客户端渲染（jsdom）：用 test-render.mjs 的 bundle 加载方式（`__ModuleLoader__` 契约）构造 344 条目快照，
 *      量首帧（默认只展开 core）与点 `expandAll` 展开全部分区的 ms + DOM 节点数，并断言展开后**每个分区**
 *      最多渲染 bundle 导出的 `VISIBLE_ROWS_INITIAL` 行。
 *   末尾打印 `BENCH OK`（全部量测完成）或 `BENCH FAIL`（任一步骤抛错，exit 1）。
 *
 * 用法：
 *   node tools/dev/bench-pages.mjs          # 人读证据表
 *   node tools/dev/bench-pages.mjs --json   # 机器可读（stdout 只有 JSON；失败时 ok:false + exit 1）
 *
 * 前置：`lib/client.js` 是构建产物（不入库），缺了本脚本会提示先跑 `node build.mjs` 并 exit 1。
 *
 * 纪律：
 *   - 只输出**本次实测**，绝不写死「修复前」的数字来伪造对比；
 *   - 全程用 mkdtempSync 建临时 DSH_HOME 并显式传给被测代码 / CLI，**不触碰真实 ~/.dsh**；
 *   - 不做时间断言（墙钟会抖）——断言只保留可证伪的行为契约（A4 的每区行数上限），本脚本不进 `npm test`。
 *
 * 历史基线（**仅注释引用，不参与输出**）：
 *   来源：dev-docs/drydock-1.1.4-施工方案与性能收口.md §0「上一会话的实测基线」（2026-12-02，基线 HEAD c16fe44）：
 *   - selfUpdateStatus（每次开「全部插件」页都调）：113–243 ms/次（spawn 一个 node CLI）；
 *   - snapshot()：冷 ~271 ms（240 包 / 344 条目）；热 ~13 ms（P-02 已有结果级缓存）；
 *   - jsdom 渲染 344 行：全展开 556 ms / 7,355 DOM 节点；首帧（仅核心区展开）97 ms。
 *   复核包里引用历史基线时，请注明它出自上面这份文档，而不是本脚本的输出。
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { arch, cpus, platform, release, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { readSelfUpdateStatus, writeState } from "../../lib/self-update.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const require = createRequire(import.meta.url);
const JSON_MODE = process.argv.includes("--json");

const A1_ITERATIONS = 200;
const A1_CLI_RUNS = 5;
const A3_LOADER_ENTRIES = 120;
const A3_ROUNDS = 5;
const A4_ROUNDS = 3;
const A4_TOTAL_ENTRIES = 344;
const A4_DISTRIBUTION = { core: 2, builtin: 200, user: 142 };

// ────────────────────────────── 小工具 ──────────────────────────────
const round = (value, digits = 3) => {
	const base = 10 ** digits;
	return Math.round(value * base) / base;
};
function median(values) {
	const sorted = [...values].sort((a, b) => a - b);
	const n = sorted.length;
	if (n === 0) return null;
	return n % 2 === 1 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
}
/** 最近秩法 P95（n=200 → 第 190 个）。 */
function percentile(values, p) {
	const sorted = [...values].sort((a, b) => a - b);
	const rank = Math.ceil(p * sorted.length);
	return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))];
}
function summary(samples) {
	return {
		count: samples.length,
		samples: samples.map((v) => round(v)),
		median: round(median(samples)),
		p95: round(percentile(samples, 0.95)),
		min: round(Math.min(...samples)),
		max: round(Math.max(...samples))
	};
}
const fmtMs = (value) => (value >= 10 ? value.toFixed(1) : value.toFixed(3));
const fmtInt = (value) => Number(value).toLocaleString("en-US");

/** 每条 loader 条目只要 `{id, options:{id,name}, fiber}` 形状（与 test-bundle P-02 相同）。 */
function makeLoaderEntries(names, count) {
	const entries = [];
	for (let i = 0; i < count; i += 1) {
		const name = names[i % names.length];
		entries.push({ id: `bench-e${i}`, options: { id: `bench-cfg-${i}`, name }, fiber: undefined, _initTask: undefined });
	}
	return entries;
}

function makeCtx(entries, baseUrl) {
	return {
		loader: {
			ctx: { baseUrl },
			entries: () => entries,
			resolve: (id) => entries.find((entry) => entry.id === id)
		},
		on: () => {},
		inject: (services, okCb, failCb) => {
			if (typeof failCb === "function") failCb();
		},
		logger: { info: () => {}, warn: () => {}, error: () => {} },
		reflect: { provide: () => {} }
	};
}

// ────────────────────────────── A1：自更新状态 ──────────────────────────────
/**
 * 夹具：临时 DSH_HOME + pending 状态（1.1.3 → 1.1.4，form=web），与 CLI 共用同一份 self-update.json。
 * `--form web` / `form:"web"` 显式钉住形态，避免「CLI 在没装引擎的临时 HOME 里靠机器画像猜形态」造成对拍噪音。
 */
function benchA1({ home, profileDir }) {
	const profileModules = join(profileDir, "node_modules", "dsh-drydock");
	mkdirSync(profileModules, { recursive: true });
	writeFileSync(
		join(profileDir, "package.json"),
		JSON.stringify({ name: "dsh-profile-bench", private: true, dependencies: { "dsh-drydock": "file:x" } }, null, 2)
	);
	writeFileSync(join(profileModules, "package.json"), JSON.stringify({ name: "dsh-drydock", version: "1.1.3" }, null, 2));

	const fixtureState = {
		phase: "pending",
		name: "dsh-drydock",
		form: "web",
		channel: "latest",
		currentVersion: "1.1.3",
		targetVersion: "1.1.4",
		stagedFile: join(home, ".drydock", "self-update", "dsh-drydock-1.1.4.tgz"),
		integrity: "sha512-abcdefAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
		registry: "https://registry.npmjs.org",
		source: "registry",
		fetchedAt: new Date().toISOString(),
		dshHome: home,
		profileDir
	};
	const written = writeState(fixtureState, { dshHome: home });
	if (written.ok !== true) throw new Error(`A1 夹具状态写入失败：${written.error}`);
	const readOpts = { dshHome: home, currentVersion: "1.1.3", form: "web" };

	// 先取一份结果用于「与 CLI 同源」对拍，再做 200 次计时（每次调用都会重新读盘 + 重建文案）。
	const inProcessStatus = readSelfUpdateStatus(readOpts);
	readSelfUpdateStatus(readOpts); // 预热（模块/首次读盘），不计入样本
	const samples = [];
	for (let i = 0; i < A1_ITERATIONS; i += 1) {
		const started = performance.now();
		readSelfUpdateStatus(readOpts);
		samples.push(performance.now() - started);
	}
	const inProcess = summary(samples);

	// CLI spawn：计时覆盖「起进程 + 读状态 + 打印 JSON」全过程（这正是 A1 要消掉的那笔开销）。
	const cliSamples = [];
	let cliStatus = null;
	for (let i = 0; i < A1_CLI_RUNS; i += 1) {
		const started = performance.now();
		const stdout = execFileSync(
			process.execPath,
			[join(ROOT, "bin", "drydock-update.mjs"), "--status", "--json", "--home", home, "--profile", "t", "--form", "web"],
			{ cwd: ROOT, encoding: "utf8", env: { ...process.env, DSH_HOME: home }, windowsHide: true, timeout: 60000 }
		);
		cliSamples.push(performance.now() - started);
		try {
			cliStatus = JSON.parse(String(stdout).trim());
		} catch {
			throw new Error(`A1：CLI --status --json 输出不是 JSON（前 200 字符）：${String(stdout).slice(0, 200)}`);
		}
	}
	const cli = summary(cliSamples);

	const fields = ["currentVersion", "channel", "canApply", "state", "prompt"];
	const pick = (value) => Object.fromEntries(fields.map((key) => [key, value?.[key] ?? null]));
	const mismatchFields = fields.filter(
		(key) => JSON.stringify(inProcessStatus?.[key] ?? null) !== JSON.stringify(cliStatus?.[key] ?? null)
	);
	const speedup = inProcess.median > 0 ? round(cli.median / inProcess.median, 0) : null;

	return {
		fixture: { dshHome: home, profileDir, phase: "pending", from: "1.1.3", to: "1.1.4", form: "web" },
		inProcess,
		cli,
		consistent: mismatchFields.length === 0,
		mismatchFields,
		comparedFields: fields,
		speedup,
		inProcessProbe: pick(inProcessStatus),
		cliProbe: pick(cliStatus)
	};
}

// ────────────────────────────── A3：snapshot 冷/热 ──────────────────────────────
/**
 * 与 test-bundle.mjs P-02 完全一致的探测计数手法：
 *   给 `require("node:fs")` 上的 existsSync / statSync / readFileSync 打计数补丁，再 `syncBuiltinESMExports()`
 *   —— lib/index.js 里**已经绑定**的 ESM 具名导入也会走补丁（实测：不 sync 则一次都统计不到）。
 */
async function benchA3() {
	const fsCount = require("node:fs");
	const fsKeys = ["existsSync", "statSync", "readFileSync"];
	const fsCounts = Object.fromEntries(fsKeys.map((key) => [key, 0]));
	const fsOriginals = {};
	for (const name of fsKeys) {
		fsOriginals[name] = fsCount[name];
		fsCount[name] = function (...args) {
			fsCounts[name] += 1;
			return fsOriginals[name].apply(this, args);
		};
	}
	syncBuiltinESMExports(); // 双保险：先打补丁再加载被测模块，sync 让已绑定的具名导入指向补丁
	const resetFsCounts = () => {
		for (const key of fsKeys) fsCounts[key] = 0;
	};

	try {
		const { PluginManagerPro, __internals } = await import(pathToFileURL(join(ROOT, "lib", "index.js")).href);

		// 真实包名夹具：本仓库 node_modules 的顶层包（含 @scope/name），与 test-bundle P-02 相同。
		const names = [];
		for (const dir of readdirSync(join(ROOT, "node_modules"), { withFileTypes: true })) {
			if (dir.name.startsWith(".")) continue;
			if (dir.name.startsWith("@")) {
				for (const sub of readdirSync(join(ROOT, "node_modules", dir.name), { withFileTypes: true })) names.push(`${dir.name}/${sub.name}`);
			} else {
				names.push(dir.name);
			}
		}
		names.sort();
		const entries = makeLoaderEntries(names, A3_LOADER_ENTRIES);
		const baseUrl = pathToFileURL(join(ROOT, "package.json")).href;
		const svc = new PluginManagerPro(makeCtx(entries, baseUrl), {
			protectedEntries: [],
			settleTimeoutMs: 200,
			preheat: false // 预热会在后台再打一次 snapshot()，污染量测 → 显式关闭
		});

		const coldSamples = [];
		const hotSamples = [];
		const coldProbes = [];
		const hotProbes = [];
		const coldStats = [];
		const hotStats = [];
		let coldSnapshot = null;
		let hotSnapshot = null;

		for (let roundIndex = 0; roundIndex < A3_ROUNDS; roundIndex += 1) {
			// 冷：清简介结果级缓存（P-02 的失效入口），但包信息缓存（PACKAGE_CACHE）保持热——与真实「安装/卸载后重算」同口径。
			resetFsCounts();
			__internals.resetReadmeIntroCache();
			const coldStarted = performance.now();
			coldSnapshot = svc.snapshot();
			coldSamples.push(performance.now() - coldStarted);
			coldProbes.push({ ...fsCounts });
			coldStats.push(__internals.readmeIntroStats());

			// 热：紧接着第二次（结果级缓存命中 → 零简介探测）。
			resetFsCounts();
			const hotStarted = performance.now();
			hotSnapshot = svc.snapshot();
			hotSamples.push(performance.now() - hotStarted);
			hotProbes.push({ ...fsCounts });
			hotStats.push(__internals.readmeIntroStats());
		}

		const cold = summary(coldSamples);
		const hot = summary(hotSamples);
		const probeSum = (probe) => probe.existsSync + probe.statSync;
		const probeMedian = (probeList, key) => median(probeList.map((probe) => probe[key]));
		// 首轮冷路径包含「npm 全局根报告 + package.json 解析」等一次性 IO；后续轮只含简介探测（P-02 要盯的那部分）。
		const coldFirst = {
			...coldProbes[0],
			probeTotal: probeSum(coldProbes[0])
		};
		const coldTypical = {
			existsSync: probeMedian(coldProbes.slice(1), "existsSync"),
			statSync: probeMedian(coldProbes.slice(1), "statSync"),
			readFileSync: probeMedian(coldProbes.slice(1), "readFileSync")
		};
		coldTypical.probeTotal = coldTypical.existsSync + coldTypical.statSync;
		const hotMedianProbe = {
			existsSync: probeMedian(hotProbes, "existsSync"),
			statSync: probeMedian(hotProbes, "statSync"),
			readFileSync: probeMedian(hotProbes, "readFileSync")
		};
		hotMedianProbe.probeTotal = hotMedianProbe.existsSync + hotMedianProbe.statSync;

		return {
			loaderEntries: entries.length,
			uniquePackages: new Set(entries.map((entry) => entry.options.name)).size,
			snapshotRows: coldSnapshot?.entries?.length ?? null,
			contentStable: JSON.stringify(coldSnapshot) === JSON.stringify(hotSnapshot),
			cold: {
				...cold,
				firstRoundMs: round(coldSamples[0]),
				probes: { firstRound: coldFirst, typicalAfterFirst: coldTypical, perRound: coldProbes.map((probe) => ({ ...probe })) }
			},
			hot: {
				...hot,
				probes: { median: hotMedianProbe, perRound: hotProbes.map((probe) => ({ ...probe })) }
			},
			readmeIntro: {
				coldCalls: coldStats[0]?.calls ?? null,
				coldHits: coldStats[0]?.hits ?? null,
				hotCalls: hotStats[0]?.calls ?? null,
				hotHits: hotStats[0]?.hits ?? null,
				hotDeltaCalls: (hotStats[0]?.calls ?? 0) - (coldStats[0]?.calls ?? 0),
				hotDeltaHits: (hotStats[0]?.hits ?? 0) - (coldStats[0]?.hits ?? 0)
			}
		};
	} finally {
		for (const key of fsKeys) fsCount[key] = fsOriginals[key];
		syncBuiltinESMExports();
	}
}

// ────────────────────────────── A4：客户端渐进渲染（jsdom） ──────────────────────────────
function makeClientEntry(index, section) {
	const coreNames = ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"];
	const packageName = section === "core" ? coreNames[index % coreNames.length] : `bench-mod-${index}`;
	return {
		entryId: `a4-${section}-${index}`,
		configId: section === "core" ? (index === 0 ? "web-runtime" : "core-shell") : `bench-mod-${index}`,
		moduleName: packageName,
		packageName,
		description: `基准条目 ${section}-${index}`,
		necessity: section === "core" ? "core" : section === "builtin" ? "recommended" : "optional",
		enabled: true,
		phase: "active",
		error: null,
		protected: false,
		protectionReason: null,
		archived: false,
		origin: section === "user" ? "user" : "builtin",
		section,
		source: section === "user" ? "user" : "builtin",
		sourceOverride: null,
		installedVersion: "1.0.0",
		latestVersion: "1.0.0",
		updateSource: null,
		updateSourceTrust: null,
		updateDegraded: false,
		updateReason: null,
		needsUpdate: false,
		managed: section === "user"
	};
}

function buildA4Entries() {
	const entries = [];
	for (let i = 0; i < A4_DISTRIBUTION.core; i += 1) entries.push(makeClientEntry(i, "core"));
	for (let i = 0; i < A4_DISTRIBUTION.builtin; i += 1) entries.push(makeClientEntry(i, "builtin"));
	for (let i = 0; i < A4_DISTRIBUTION.user; i += 1) entries.push(makeClientEntry(i, "user"));
	return entries;
}

async function benchA4() {
	const clientPath = join(ROOT, "lib", "client.js");
	const clientCode = readFileSync(clientPath, "utf8");

	// —— jsdom 环境（与 test-render.mjs 相同）——
	const dom = new JSDOM("<!doctype html><html><body><div id='bench-root'></div></body></html>", { url: "http://127.0.0.1:3080/" });
	global.window = dom.window;
	global.document = dom.window.document;
	Object.defineProperty(global, "navigator", { value: dom.window.navigator, configurable: true });
	global.HTMLElement = dom.window.HTMLElement;
	global.Node = dom.window.Node;
	global.getComputedStyle = dom.window.getComputedStyle;
	global.CSS = dom.window.CSS;
	global.IS_REACT_ACT_ENVIRONMENT = true; // 让 React 的 act() 处于「测试环境」语义（否则每次渲染刷一条 stderr 警告）

	// —— 通过 __ModuleLoader__ 契约加载构建产物 ——
	let handoff = null;
	const sandbox = {
		window: { __ModuleLoader__: { load: (h) => { handoff = h; } }, navigator: { language: "en-US" } },
		console,
		URL,
		setTimeout,
		clearTimeout
	};
	vm.createContext(sandbox);
	vm.runInContext(clientCode, sandbox, { filename: "lib/client.js" });
	if (!handoff) throw new Error("A4：bundle 未注册（__ModuleLoader__.load 未回调）");
	const exportsObj = handoff.factory((id) => require(id));
	const { PluginManagerTab } = exportsObj;
	if (typeof PluginManagerTab !== "function") throw new Error("A4：bundle 没有导出 PluginManagerTab");

	// 常量从构建产物读（避免与实现各写一份魔法数字）；导出名不是 VISIBLE_ROWS_INITIAL 时按实际导出名并在报告里写明。
	const rowsKey = typeof exportsObj.VISIBLE_ROWS_INITIAL === "number"
		? "VISIBLE_ROWS_INITIAL"
		: Object.keys(exportsObj).find((key) => /^VISIBLE_ROWS/i.test(key));
	const visibleRowsInitial = exportsObj[rowsKey];
	if (!Number.isInteger(visibleRowsInitial) || visibleRowsInitial <= 0) {
		throw new Error(`A4：bundle 未导出可用的行窗口常量（期望 VISIBLE_ROWS_INITIAL，实得 ${String(rowsKey)}=${String(visibleRowsInitial)}）`);
	}
	const stepKey = typeof exportsObj.VISIBLE_ROWS_STEP === "number"
		? "VISIBLE_ROWS_STEP"
		: Object.keys(exportsObj).find((key) => /^VISIBLE_ROWS_STEP/i.test(key));
	const visibleRowsStep = stepKey === undefined ? null : exportsObj[stepKey];

	const entries = buildA4Entries();
	if (entries.length !== A4_TOTAL_ENTRIES) throw new Error(`A4：夹具条目数 ${entries.length} ≠ ${A4_TOTAL_ENTRIES}`);
	const snapshot = {
		profileName: "bench",
		entries,
		sources: [{ name: "官方源 (npm)", url: "https://registry.npmjs.org", enabled: true, official: true, type: "registry" }],
		official: null,
		lastRefresh: null
	};
	const t = (key) => key;
	const api = {
		list: async () => snapshot,
		refresh: async () => snapshot,
		setEnabled: async () => ({ items: [], snapshot }),
		update: async () => ({ items: [], snapshot }),
		setSources: async () => snapshot,
		getSources: async () => snapshot
	};

	/** 单轮量测：新容器 → 首帧 → 点 expandAll → 断言每区行数上限。 */
	const measureOnce = async () => {
		const container = document.createElement("div");
		document.body.appendChild(container);
		const root = createRoot(container);

		const firstStarted = performance.now();
		await act(async () => {
			root.render(React.createElement(PluginManagerTab, { ...api, t }));
		});
		await act(async () => {}); // flush list() 的 Promise（快照就绪）
		const firstPaintMs = performance.now() - firstStarted;
		const firstNodes = container.querySelectorAll("*").length;
		const firstRows = container.querySelectorAll("li[data-entry-row]").length;

		const expandButton = Array.from(container.querySelectorAll("button")).find((button) => button.textContent.trim() === "expandAll");
		if (expandButton === undefined) throw new Error("A4：找不到 expandAll 按钮（快照分区数需 > 1）");
		const expandStarted = performance.now();
		await act(async () => {
			expandButton.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
		});
		await act(async () => {});
		const expandMs = performance.now() - expandStarted;

		const expandedNodes = container.querySelectorAll("*").length;
		const expandedRows = container.querySelectorAll("li[data-entry-row]").length;
		// 分区 = 不含嵌套 <section>、且 header 以 necessity* 开头的 section（顶层容器本身也是一个 section）。
		const perSection = Array.from(container.querySelectorAll("section"))
			.filter((section) => section.querySelector("section") === null)
			.map((section) => {
				const header = section.querySelector("header");
				const label = header === null ? "?" : header.textContent.trim();
				const key = label.startsWith("necessityCore") ? "core" : label.startsWith("necessityBuiltin") ? "builtin" : label.startsWith("necessityUser") ? "user" : null;
				return key === null ? null : { key, rows: section.querySelectorAll("li[data-entry-row]").length };
			})
			.filter(Boolean);
		for (const item of perSection) {
			if (item.rows > visibleRowsInitial) {
				throw new Error(`A4：展开后分区 ${item.key} 渲染了 ${item.rows} 行，超过上限 ${visibleRowsInitial}（渐进渲染未生效？）`);
			}
		}

		await act(async () => {
			root.unmount();
		});
		container.remove();
		return { firstPaintMs, firstNodes, firstRows, expandMs, expandedNodes, expandedRows, perSection };
	};

	// 预热一轮：把首次 require / bundle 模块初始化 / jsdom 样式引擎等一次性开销排除在样本之外（否则首轮样本会明显虚高）。
	await measureOnce();

	const firstPaintSamples = [];
	const expandSamples = [];
	let lastRound = null;
	for (let roundIndex = 0; roundIndex < A4_ROUNDS; roundIndex += 1) {
		const measured = await measureOnce();
		firstPaintSamples.push(measured.firstPaintMs);
		expandSamples.push(measured.expandMs);
		lastRound = measured;
	}

	const entryCounts = Object.fromEntries(
		lastRound.perSection.map((item) => [item.key, entries.filter((entry) => entry.section === item.key).length])
	);
	return {
		bundle: "lib/client.js",
		fixtureEntries: entries.length,
		distribution: A4_DISTRIBUTION,
		sectionEntryCounts: entryCounts,
		rowsExportName: rowsKey,
		visibleRowsInitial,
		visibleRowsStep,
		firstPaint: { ...summary(firstPaintSamples), domNodes: lastRound.firstNodes, rows: lastRound.firstRows },
		expandAll: { ...summary(expandSamples), domNodes: lastRound.expandedNodes, rows: lastRound.expandedRows },
		perSection: lastRound.perSection.map((item) => ({ ...item, entries: entryCounts[item.key] ?? null, capped: item.rows <= visibleRowsInitial })),
		capOk: lastRound.perSection.every((item) => item.rows <= visibleRowsInitial)
	};
}

// ────────────────────────────── 人读表 ──────────────────────────────
function printHuman(result) {
	const { env, a1, a3, a4 } = result;
	const lines = [];
	lines.push("# drydock 1.1.4 性能基准（tools/dev/bench-pages.mjs）");
	lines.push("");
	lines.push(`- 环境：Node ${env.node} · ${env.platform} · ${env.arch} · ${env.cpuCount} vCPU`);
	lines.push(`- 日期：${env.date}`);
	lines.push(`- 仓库：${env.packageName}@${env.packageVersion}（${env.repo}）`);
	lines.push(`- 夹具 DSH_HOME：${env.fixtureHome}（临时目录，未触碰真实 ~/.dsh）`);
	lines.push("");
	lines.push("## A1 自更新状态（readSelfUpdateStatus 进程内 vs CLI spawn）");
	lines.push("");
	lines.push("夹具：pending 状态（1.1.3 → 1.1.4，form=web），进程内与 CLI 读同一份 self-update.json。");
	lines.push("");
	lines.push("| 指标 | 实测 |");
	lines.push("| --- | --- |");
	lines.push(`| 进程内 readSelfUpdateStatus ×${a1.inProcess.count} 中位 | ${fmtMs(a1.inProcess.median)} ms |`);
	lines.push(`| 进程内 P95 / 最小 / 最大 | ${fmtMs(a1.inProcess.p95)} / ${fmtMs(a1.inProcess.min)} / ${fmtMs(a1.inProcess.max)} ms |`);
	lines.push(`| CLI \`--status --json\` spawn ×${a1.cli.count} 中位 | ${fmtMs(a1.cli.median)} ms |`);
	lines.push(`| CLI 样本 | ${a1.cli.samples.map((v) => fmtMs(v)).join(" / ")} ms |`);
	lines.push(`| 对拍（${a1.comparedFields.join(" / ")}） | ${a1.consistent ? "一致" : `不一致（字段：${a1.mismatchFields.join("、")}）`} |`);
	if (a1.speedup !== null) lines.push(`| 进程内相对 CLI 快 | 约 ${fmtInt(a1.speedup)}×（按中位） |`);
	lines.push("");
	lines.push("## A3 snapshot() 冷/热（120 个 loader 条目）");
	lines.push("");
	lines.push(`夹具：${a3.loaderEntries} 个 loader 条目 / ${a3.uniquePackages} 个不同包（本仓库 node_modules 真实包名）；快照 ${a3.snapshotRows} 行。`);
	lines.push("");
	lines.push("| 指标 | 实测 |");
	lines.push("| --- | --- |");
	lines.push(`| 冷（\`resetReadmeIntroCache()\` 后）×${a3.cold.count} 中位 | ${fmtMs(a3.cold.median)} ms |`);
	lines.push(`| 冷样本（第 1 轮含包信息/npm 根解析） | ${a3.cold.samples.map((v) => fmtMs(v)).join(" / ")} ms |`);
	lines.push(`| 热（连续第二次）×${a3.hot.count} 中位 | ${fmtMs(a3.hot.median)} ms |`);
	lines.push(`| 热样本 | ${a3.hot.samples.map((v) => fmtMs(v)).join(" / ")} ms |`);
	lines.push(`| 热路径文件探测（existsSync + statSync） | ${fmtInt(a3.hot.probes.median.probeTotal)} 次（existsSync ${fmtInt(a3.hot.probes.median.existsSync)} / statSync ${fmtInt(a3.hot.probes.median.statSync)}；另有 readFileSync ${fmtInt(a3.hot.probes.median.readFileSync)} 次读 profile package.json） |`);
	lines.push(`| 冷路径探测（首轮 / 后续轮中位） | ${fmtInt(a3.cold.probes.firstRound.probeTotal)} / ${fmtInt(a3.cold.probes.typicalAfterFirst.probeTotal)} 次 |`);
	lines.push(`| 简介缓存（冷 calls/hits → 热 calls/hits） | ${a3.readmeIntro.coldCalls}/${a3.readmeIntro.coldHits} → ${a3.readmeIntro.hotCalls}/${a3.readmeIntro.hotHits}（热调用 +${a3.readmeIntro.hotDeltaCalls} 次，多命中 ${a3.readmeIntro.hotDeltaHits} 次） |`);
	lines.push(`| 冷/热快照内容 | ${a3.contentStable ? "逐字段相同" : "不同"} |`);
	lines.push("");
	lines.push("## A4 客户端渲染（jsdom，344 条目）");
	lines.push("");
	lines.push(`夹具：${a4.fixtureEntries} 条目（core ${a4.distribution.core} / builtin ${a4.distribution.builtin} / user ${a4.distribution.user}）；bundle 导出 ${a4.rowsExportName}=${a4.visibleRowsInitial}、VISIBLE_ROWS_STEP=${String(a4.visibleRowsStep)}；jsdom 无 IntersectionObserver → 走「显示更多」按钮路径。`);
	lines.push("");
	lines.push(`量测前先跑 1 轮未计入样本的预热（排除首次 require / bundle 模块初始化 / jsdom 样式引擎等一次性开销），下表是其后 ${a4.firstPaint.count} 轮的中位。`);
	lines.push("");
	lines.push("| 指标 | 实测 |");
	lines.push("| --- | --- |");
	lines.push(`| 首帧（默认只展开 core）×${a4.firstPaint.count} 中位 | ${fmtMs(a4.firstPaint.median)} ms |`);
	lines.push(`| 首帧样本 | ${a4.firstPaint.samples.map((v) => fmtMs(v)).join(" / ")} ms |`);
	lines.push(`| 首帧 DOM 节点 / 渲染行 | ${fmtInt(a4.firstPaint.domNodes)} / ${a4.firstPaint.rows} |`);
	lines.push(`| 点 expandAll 展开全部分区 ×${a4.expandAll.count} 中位 | ${fmtMs(a4.expandAll.median)} ms |`);
	lines.push(`| 展开样本 | ${a4.expandAll.samples.map((v) => fmtMs(v)).join(" / ")} ms |`);
	lines.push(`| 展开后 DOM 节点 / 渲染行 / 总条目 | ${fmtInt(a4.expandAll.domNodes)} / ${a4.expandAll.rows} / ${a4.fixtureEntries} |`);
	lines.push(`| 每分区渲染行数（上限 ${a4.visibleRowsInitial}） | ${a4.perSection.map((item) => `${item.key} ${item.rows}/${item.entries}`).join(" · ")} ${a4.capOk ? "✓" : "✗"} |`);
	lines.push("");
	lines.push("历史基线（113–243 ms / 271 ms / 556 ms / 7,355 节点等）见脚本头注释，来源 dev-docs/drydock-1.1.4-施工方案与性能收口.md §0；本表只含本次实测。");
	lines.push("");
	lines.push("BENCH OK");
	console.log(lines.join("\n"));
}

// ────────────────────────────── 主流程 ──────────────────────────────
async function run() {
	const clientPath = join(ROOT, "lib", "client.js");
	if (!existsSync(clientPath)) {
		const message = "缺 lib/client.js（构建产物、不入库）：先运行 `node build.mjs`，再重跑 node tools/dev/bench-pages.mjs。";
		if (JSON_MODE) console.log(JSON.stringify({ ok: false, tool: "bench-pages", status: "BENCH FAIL", error: message }, null, 2));
		else console.error(message);
		process.exitCode = 1;
		return;
	}

	const t0 = performance.now();
	const tmpRoot = mkdtempSync(join(tmpdir(), "drydock-bench-"));
	const home = join(tmpRoot, ".dsh");
	const profileDir = join(home, "profiles", "t");
	mkdirSync(profileDir, { recursive: true });
	// 全程把 DSH_HOME 指向临时目录：A3 的 readmeRoots()/profile 路径探测也不会落到真实 ~/.dsh。
	const previousHome = process.env.DSH_HOME;
	process.env.DSH_HOME = home;

	try {
		const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
		const env = {
			node: process.version,
			platform: `${platform()} ${release()}`,
			arch: arch(),
			cpu: cpus()[0]?.model ?? null,
			cpuCount: cpus().length,
			date: new Date().toISOString(),
			repo: ROOT,
			packageName: pkg.name ?? null,
			packageVersion: pkg.version ?? null,
			fixtureHome: home
		};

		const a1 = benchA1({ home, profileDir });
		const a3 = await benchA3();
		const a4 = await benchA4();

		const result = {
			tool: "bench-pages",
			ok: true,
			status: "BENCH OK",
			elapsedMs: round(performance.now() - t0),
			env,
			a1,
			a3,
			a4
		};
		if (JSON_MODE) console.log(JSON.stringify(result, null, 2));
		else printHuman(result);
	} finally {
		if (previousHome === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = previousHome;
		rmSync(tmpRoot, { recursive: true, force: true });
	}
}

try {
	await run();
} catch (error) {
	const message = error instanceof Error ? error.message : String(error);
	console.error(`BENCH FAIL: ${message}`);
	console.error(error instanceof Error && error.stack ? error.stack : "");
	if (JSON_MODE) {
		console.log(JSON.stringify({ ok: false, tool: "bench-pages", status: "BENCH FAIL", error: message }, null, 2));
	}
	process.exitCode = 1;
}
